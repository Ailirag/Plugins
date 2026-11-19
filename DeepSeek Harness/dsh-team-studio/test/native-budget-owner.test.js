import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeBudgetOwner } from '../native-budget-owner.js';
const limits = { maxSteps: 4, maxMessages: 2, maxParallel: 2, timeoutSeconds: 60, maxTokens: 100, maxTotalTokens: 1000 };
const usage = value => ({ type: 'usage', usage: { inputTokens: 10, outputTokens: 20, ...value } });
const consume = async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks; };
function fixture({ policy = limits, audit, now } = {}) {
  const agents = new Map(), hooks = new Map(), events = [], failures = [], guards = new Map();
  const ctx = { agents: { get: id => agents.get(id) }, on(name, hook) { hooks.set(name, hook); return () => hooks.delete(name); } };
  const owner = createNativeBudgetOwner({ ctx, now, onEvent: async event => { events.push(event); await audit?.(event); }, onLimit: value => failures.push(value) });
  const add = (sessionId, overrides = {}) => {
    const agent = { id: sessionId, ctx: { tools: { guard(fn) { guards.set(agent, fn); return () => {}; } } } }; agents.set(sessionId, agent);
    owner.prepare(agent, { runId: 'run', rootSessionId: 'root', nodeId: 'team', attemptId: 'attempt', inputHash: 'input', member: sessionId, limits: policy, ...overrides }); return agent;
  };
  const run = (sessionId, next = async function* () { yield usage(); }, extra = {}) => consume(hooks.get('llm/stream')({ sessionId, maxTokens: 100, ...extra }, next));
  return { owner, add, run, agents, events, failures, guards, hooks };
}

test('one SDK-shaped stream hook passes unrelated native requests unchanged', async () => {
  const f = fixture(); assert.equal(f.hooks.size, 1);
  assert.deepEqual(await f.run('unrelated', async function* () { yield { type: 'text', text: 'legacy' }; }), [{ type: 'text', text: 'legacy' }]);
  assert.equal(f.events.length, 0);
});
test('root and descendant actual requests share steps and usage with disjoint cached input counted', async () => {
  const f = fixture(); f.add('root'); f.add('worker'); await f.run('root');
  await f.run('worker', async function* () { yield usage({ cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 37 }); });
  const snapshot = f.owner.snapshot().groups[0]; assert.equal(snapshot.steps, 2); assert.equal(snapshot.inputTokens, 27); assert.equal(snapshot.outputTokens, 40);
  assert.ok(f.events.some(event => event.type === 'driver_usage' && event.detail.steps === 2));
  assert.ok(f.events.some(event => event.type === 'native_budget_usage' && event.detail.totalTokens === 67));
});
test('resource tool guard installs synchronously and closes before any downstream tool effect', () => {
  const f = fixture(); const root = f.add('root'); assert.equal(f.guards.get(root)(), undefined); f.owner.closeRun('run');
  assert.equal(f.guards.get(root)(), 'Native execution budget closed'); assert.equal(f.owner.snapshot().activeActors, 0);
});
test('actual provider gate rejects replaced native registry refs before next()', async () => {
  const f = fixture(); f.add('root'); f.agents.set('root', { id: 'root' }); let calls = 0;
  await assert.rejects(f.run('root', async function* () { calls++; yield usage(); }), /REPLACED/); assert.equal(calls, 0);
});
test('output cap must be present and at most approved native cap before actual provider call', async () => {
  for (const maxTokens of [undefined, 101, 0]) {
    const f = fixture(); f.add('root'); let calls = 0;
    await assert.rejects(f.run('root', async function* () { calls++; yield usage(); }, { maxTokens }), /OUTPUT_CAP/); assert.equal(calls, 0);
  }
});
test('missing explicit total quota refuses preparation without fallback or derived allowance', () => {
  const policy = { ...limits }; delete policy.maxTotalTokens; const f = fixture({ policy }); assert.throws(() => f.add('root'), /POLICY/);
});
test('shared budget refuses per-role policy expansion', () => {
  const f = fixture(); f.add('root'); assert.throws(() => f.add('worker', { limits: { ...limits, maxTotalTokens: 1000000 } }), /POLICY_DRIFT/);
});
test('missing and duplicate usage close unknown and release the in-flight slot', async () => {
  for (const next of [async function* () { yield { type: 'text', text: 'unknown' }; }, async function* () { yield usage(); yield usage(); }]) {
    const f = fixture(); f.add('root'); await assert.rejects(f.run('root', next), /USAGE_UNKNOWN/);
    const snapshot = f.owner.snapshot().groups[0]; assert.equal(snapshot.activeModels, 0); assert.equal(snapshot.unknownUsage, 1);
    await assert.rejects(f.run('root'), /CLOSED/); assert.ok(f.failures.length);
  }
});
test('inconsistent provider total is not accepted as zero or silently undercounted usage', async () => {
  const f = fixture(); f.add('root'); await assert.rejects(f.run('root', async function* () { yield usage({ totalTokens: 999 }); }), /USAGE_UNKNOWN/);
  assert.equal(f.owner.snapshot().groups[0].unknownUsage, 1);
});
test('provider throw after real usage still settles actual token counts and releases concurrency', async () => {
  const f = fixture(); f.add('root'); await assert.rejects(f.run('root', async function* () { yield usage(); throw Error('provider failed'); }), /provider failed/);
  const snapshot = f.owner.snapshot().groups[0]; assert.equal(snapshot.totalTokens, 30); assert.equal(snapshot.activeModels, 0); assert.equal(snapshot.closed, true);
});
test('actual requests reserve before async audit and audit failure cannot call provider', async () => {
  const f = fixture({ audit() { throw Error('audit lost ACK'); } }); f.add('root'); let calls = 0;
  await assert.rejects(f.run('root', async function* () { calls++; yield usage(); }), /UNKNOWN|audit/); assert.equal(calls, 0);
  assert.equal(f.owner.snapshot().groups[0].activeModels, 0);
});
test('messages are charged durably before transport and uncertain attempts never refund', async () => {
  const f = fixture({ policy: { ...limits, maxMessages: 1 } }); f.add('root'); f.add('worker');
  await f.owner.message('run', 'root'); assert.equal(f.owner.snapshot().groups[0].messages, 1);
  await assert.rejects(f.owner.message('run', 'worker'), /MESSAGES/); assert.ok(f.failures.length);
});
test('reported quota overshoot aborts shared signal and denies all subsequent peer/provider effects', async () => {
  const f = fixture({ policy: { ...limits, maxTotalTokens: 25 } }); const root = f.add('root'); f.add('worker');
  await f.run('root'); const snapshot = f.owner.snapshot().groups[0]; assert.equal(snapshot.totalTokens, 30); assert.equal(snapshot.closed, true);
  assert.equal(f.guards.get(root)(), 'Native execution budget closed'); await assert.rejects(f.owner.message('run', 'worker'), /CLOSED/);
});
test('closed actor IDs remain tombstoned while unrelated legacy delivery remains untouched', async () => {
  const f = fixture(); f.add('root'); f.owner.closeRun('run'); await assert.rejects(f.run('root'), /CLOSED/);
  assert.equal(f.owner.snapshot().groups.length, 0); await f.run('unrelated'); f.owner.close(); await f.run('legacy');
  assert.throws(() => f.add('new'), /CLOSED/);
});
test('parallel actual stream gate rejects busy without calling or queuing another provider', async () => {
  const f = fixture({ policy: { ...limits, maxParallel: 1 } }); f.add('root'); f.add('worker');
  let release, entered; const waiting = new Promise(resolve => { release = resolve; }); const started = new Promise(resolve => { entered = resolve; });
  const first = f.run('root', async function* () { entered(); await waiting; yield usage(); }); await started;
  let calls = 0; await assert.rejects(f.run('worker', async function* () { calls++; yield usage(); }), /BUSY/);
  assert.equal(calls, 0); assert.equal(f.failures.length, 0); release(); await first; await f.run('worker');
});

test('root close retains in-flight usage settlement then drops all strong actor/group references', async () => {
  const f = fixture(); f.add('root'); f.add('worker', { runId: 'child-run', budgetRootId: 'run' });
  let release, entered; const waiting = new Promise(resolve => { release = resolve; }); const started = new Promise(resolve => { entered = resolve; });
  const pending = f.run('worker', async function* () { entered(); await waiting; yield usage(); }); await started;
  f.owner.closeRun('run'); assert.equal(f.owner.snapshot().activeActors, 0); release(); await assert.rejects(pending, /CLOSED/);
  assert.equal(f.owner.snapshot().groups.length, 0); assert.equal(f.owner.snapshot().retiredActors, 2); assert.equal(f.owner.snapshot().retainedActorObjects, 0);
  assert.ok(f.events.some(event => event.type === 'native_budget_usage' && event.detail.totalTokens === 30));
  await assert.rejects(f.run('worker'), /CLOSED/); await f.run('legacy');
});

test('close during awaited audit retains only in-flight actor reference then compacts to tiny denial tombstone', async () => {
  let release, entered, first = true; const waiting = new Promise(resolve => { release = resolve; }); const started = new Promise(resolve => { entered = resolve; });
  const f = fixture({ audit: async () => { if (first) { first = false; entered(); await waiting; } } }); const agent = f.add('root'); let providerStarts = 0;
  const pending = f.run('root', async function* () { providerStarts++; yield usage(); }); await started;
  f.owner.closeRun('run'); assert.equal(f.owner.snapshot().activeActors, 0); assert.equal(f.owner.snapshot().retainedActorObjects, 1);
  release(); await assert.rejects(pending, /CLOSED|UNKNOWN/);
  assert.equal(providerStarts, 0); assert.equal(f.owner.snapshot().retainedActorObjects, 0);
  assert.equal(f.guards.get(agent)(), 'Native execution budget closed'); await assert.rejects(f.run('root'), /CLOSED/);
});

test('passive human plan review never starts the resource deadline or records unknown usage', async () => {
  let now = 0; const f = fixture({ now: () => now }); const root = f.add('root', { deferBudgetActivation: true });
  assert.equal(f.guards.get(root)(), 'Native execution budget closed');
  await assert.rejects(f.run('root'), /NOT_ACTIVATED/); await assert.rejects(f.owner.message('run', 'root'), /NOT_ACTIVATED/);
  assert.equal(f.failures.length, 0); assert.equal(f.events.length, 0); now = 1000000;
  f.owner.activateRun('run'); await f.run('root');
  const snapshot = f.owner.snapshot().groups[0]; assert.equal(snapshot.elapsedMs, 0); assert.equal(snapshot.steps, 1); assert.equal(snapshot.unknownUsage, 0);
});

test('activation is one-shot and an already executing root-family deadline and counters never reset', async () => {
  let now = 0; const f = fixture({ now: () => now }); f.add('root'); await f.run('root'); now = 50000;
  f.add('child', { runId: 'child-run', budgetRootId: 'run', deferBudgetActivation: true }); f.owner.activateRun('child-run');
  assert.equal(f.owner.snapshot().groups[0].elapsedMs, 50000); assert.equal(f.owner.snapshot().groups[0].steps, 1);
  now = 60000; f.owner.activateRun('run'); await assert.rejects(f.run('child'), /DEADLINE/);
});

test('shared budgetRootId aggregates descendant run requests without making a second ledger', async () => {
  const f = fixture(); f.add('root'); f.add('child-run-worker', { runId: 'child-run', budgetRootId: 'run' });
  await f.run('root'); await f.run('child-run-worker'); assert.equal(f.owner.snapshot().groups.length, 1); assert.equal(f.owner.snapshot().groups[0].steps, 2);
  f.owner.closeRun('child-run'); await f.run('root'); assert.equal(f.owner.snapshot().groups[0].steps, 3);
});
