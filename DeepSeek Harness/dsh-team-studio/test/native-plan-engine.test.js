import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowEngine } from '../engine.js';

const copy = value => structuredClone(value);
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const hash = 'a'.repeat(64);
const node = (id, type) => ({ id, type, label: id, x: 0, y: 0, config: {} });
function record(type = 'team') {
  const workflow = { name: 'Native gate', nodes: [node('start', 'start'), node('work', type), node('end', 'end')], edges: [{ id: 's-w', source: 'start', target: 'work' }, { id: 'w-e', source: 'work', target: 'end' }] };
  return { id: 'run', revision: 1, itemId: 'item', status: 'queued', createdAt: 1, updatedAt: 1, inputHash: hash, snapshot: { workflow, team: { limits: { maxSteps: 40, maxParallel: 2, maxAttempts: 1, timeoutSeconds: 180 }, policy: { mode: 'analysis' } }, item: { title: 'Native plan', teamRevisionId: 'team-r1', workflowRevisionId: 'flow-r1', cwd: 'C:/fixture', context: { text: '', files: [] } } }, nodes: Object.fromEntries(workflow.nodes.map(n => [n.id, { status: 'pending', attempt: 0 }])), events: [] };
}
function metadata(request, extra = {}) {
  return { kind: 'team-plan', planHash: hash, planRevision: 1, plan: { version: 1, members: [], tasks: [] }, binding: { version: 1, runId: request.run.id, nodeId: request.node.id, attemptId: request.attemptId, inputHash: request.inputHash, teamRevisionId: 'team-r1', workflowRevisionId: 'flow-r1', projectRoot: 'C:/fixture', ownerId: 'owner', generation: 'generation' }, ...extra };
}
/** Detached reads and serialized CAS, without a permissive table.put escape hatch. */
class Store {
  constructor(value) { this.value = copy(value); this.tail = Promise.resolve(); }
  get() { return copy(this.value); }
  list() { return [this.get()]; }
  serialized(fn) { const result = this.tail.then(fn); this.tail = result.catch(() => {}); return result; }
  updateRun(id, revision, change) { return this.serialized(async () => {
    const previous = this.get(); assert.equal(id, previous.id); if (previous.revision !== revision) throw Error('STALE_REVISION');
    const next = change(copy(previous)); assert.equal(next.inputHash, previous.inputHash); assert.deepEqual(next.snapshot, previous.snapshot);
    await this.beforeCommit?.(next, previous);
    next.revision = previous.revision + 1; this.value = copy(next);
    await this.afterCommit?.(next, previous);
    return this.get();
  }); }
  finishRun(id, status, result, error) { return this.updateRun(id, this.value.revision, run => ({ ...run, status, ...(result === undefined ? {} : { result }), ...(error === undefined ? {} : { error }) })); }
}
function harness(t, executeNode, type = 'team') {
  const store = new Store(record(type)); const listeners = new Set();
  const engine = new WorkflowEngine({ store, executeNode, onChange: value => { for (const fn of [...listeners]) fn(value); } });
  t.after(() => engine.close());
  const wait = predicate => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { listeners.delete(listener); reject(Error('Wait timeout: ' + JSON.stringify(engine.get('run')))); }, 2500);
    const listener = run => { if (predicate(run)) { clearTimeout(timer); listeners.delete(listener); resolve(run); } };
    listeners.add(listener); listener(engine.get('run'));
  });
  const decision = (run, approved = true) => ({ runId: run.id, nodeId: 'work', attemptId: run.nodes.work.attemptId, inputHash: run.nodes.work.inputHash, approved });
  return { engine, store, wait, decision };
}

test('queued native decision rechecks reviewed plan identity under engine lock', async t => {
  let effects = 0;
  const h = harness(t, async request => { await request.waitForInput(metadata(request)); effects++; return { output: 'done' }; });
  await h.engine.start('run'); const waiting = await h.wait(run => run.status === 'waiting_input');
  const gate = deferred(); const ctx = h.engine.contexts.get('run');
  const blocking = h.engine._lock(ctx, () => gate.promise);
  const deciding = h.engine.decide({ ...h.decision(waiting), planHash: hash, planRevision: 1 });
  h.store.value.nodes.work.waitingInput.planHash = 'b'.repeat(64);
  h.store.value.nodes.work.waitingInput.planRevision = 2;
  ctx.active.get('work').waiter.waitingInput = copy(h.store.value.nodes.work.waitingInput);
  gate.resolve(); await blocking;
  await assert.rejects(deciding, error => error.needsNewReview === true);
  assert.equal(effects, 0); assert.equal(h.engine.get('run').nodes.work.nativePlanDecision, undefined);
});

test('trusted callback can stage an exact team plan with zero effects until durable user decision', async t => {
  let request; let effects = 0; const finish = deferred(); const entered = deferred();
  const h = harness(t, async value => { request = value; entered.resolve(); const decision = await value.waitForInput(metadata(value)); effects++; await finish.promise; return { output: decision.approved }; });
  await h.engine.start('run'); await entered.promise;
  assert.equal(typeof request.waitForInput, 'function');
  const waiting = await h.wait(run => run.status === 'waiting_input');
  assert.equal(waiting.snapshot.workflow.nodes[1].type, 'team'); assert.equal(waiting.nodes.work.status, 'waiting_input'); assert.equal(effects, 0);
  assert.deepEqual(waiting.nodes.work.waitingInput, metadata(request));
  assert.equal(h.engine.contexts.get('run').timer, null);
  assert.equal(h.engine.activeCount, 1);
  await h.engine.decide(h.decision(waiting));
  assert.equal(h.engine.get('run').nodes.work.status, 'running'); assert.equal(h.engine.get('run').status, 'running');
  assert.equal(h.engine.get('run').nodes.work.nativePlanDecision.planHash, hash);
  finish.resolve(); const done = await h.wait(run => run.status === 'succeeded');
  assert.equal(done.nodes.work.output, true); assert.equal(effects, 1);
});

test('team plan decision denies wrong attempt/input, is idempotent, and does not finish executor early', async t => {
  const finish = deferred(); let effects = 0;
  const h = harness(t, async request => { await request.waitForInput(metadata(request)); effects++; await finish.promise; return { output: 'done' }; });
  await h.engine.start('run'); const waiting = await h.wait(run => run.status === 'waiting_input'); const exact = h.decision(waiting);
  await assert.rejects(h.engine.decide({ ...exact, attemptId: 'old' }), /binding|STALE/);
  await assert.rejects(h.engine.decide({ ...exact, inputHash: 'b'.repeat(64) }), /binding|STALE/);
  await h.engine.decide(exact); await h.engine.decide(exact);
  await assert.rejects(h.engine.decide({ ...exact, approved: false }), /RECORDED/);
  assert.equal(h.engine.get('run').nodes.work.status, 'running');
  finish.resolve(); await h.wait(run => run.status === 'succeeded'); assert.equal(effects, 1);
});

test('rejected team plan fails technically without executing post-gate effects or opening outgoing edges', async t => {
  let effects = 0;
  const h = harness(t, async request => { await request.waitForInput(metadata(request)); effects++; return { output: 'not allowed' }; });
  await h.engine.start('run'); const waiting = await h.wait(run => run.status === 'waiting_input');
  await h.engine.decide(h.decision(waiting, false)); const done = await h.wait(run => run.status === 'failed');
  assert.equal(effects, 0); assert.equal(done.nodes.work.status, 'failed'); assert.notEqual(done.nodes.end.status, 'succeeded');
  assert.equal(done.nodes.work.nativePlanDecision.approved, false);
});

test('stop while a team callback awaits human input aborts and drains without hanging', async t => {
  let effects = 0; let drained = false;
  const h = harness(t, async request => { try { await request.waitForInput(metadata(request)); effects++; return { output: 'late' }; } finally { drained = true; } });
  await h.engine.start('run'); const waiting = await h.wait(run => run.status === 'waiting_input');
  const stopped = await h.engine.stop('run'); assert.equal(stopped.status, 'cancelled'); assert.equal(drained, true); assert.equal(effects, 0); assert.equal(h.engine.activeCount, 0);
  await assert.rejects(h.engine.decide(h.decision(waiting)), /WAITING|STALE/);
});

test('pause resumes with a new plan attempt and rejects the old user decision', async t => {
  let effects = 0;
  const h = harness(t, async request => { await request.waitForInput(metadata(request)); effects++; return { output: 'new attempt' }; });
  await h.engine.start('run'); const old = await h.wait(run => run.status === 'waiting_input');
  assert.equal((await h.engine.pause('run')).status, 'paused');
  await h.engine.resume('run'); const current = await h.wait(run => run.status === 'waiting_input' && run.nodes.work.attemptId !== old.nodes.work.attemptId);
  assert.equal(current.nodes.work.nativePlanDecision, undefined);
  await assert.rejects(h.engine.decide(h.decision(old)), /binding|STALE/);
  await h.engine.decide(h.decision(current)); await h.wait(run => run.status === 'succeeded'); assert.equal(effects, 1);
});

test('native decision waits for durable ACK and a concurrent stop cannot release the gate', async t => {
  const committed = deferred(); const release = deferred(); let effects = 0;
  const h = harness(t, async request => { await request.waitForInput(metadata(request)); effects++; return { output: 'not after stop' }; });
  await h.engine.start('run'); const waiting = await h.wait(run => run.status === 'waiting_input');
  h.store.afterCommit = async (next, previous) => { if (next.nodes.work.nativePlanDecision && !previous.nodes.work.nativePlanDecision) { committed.resolve(); await release.promise; } };
  const deciding = h.engine.decide(h.decision(waiting)); const outcome = deciding.then(() => 'resolved', error => error);
  await committed.promise; assert.equal(effects, 0);
  const stopping = h.engine.stop('run'); release.resolve(); await outcome; const stopped = await stopping;
  assert.equal(stopped.status, 'cancelled'); assert.equal(effects, 0);
});

for (const phase of ['staging', 'decision']) test(`${phase} persistence ACK failure cannot authorize effects and enters recovery`, async t => {
  let effects = 0; let once = true;
  const h = harness(t, async request => { await request.waitForInput(metadata(request)); effects++; return { output: 'not authorized' }; });
  h.store.afterCommit = (next, previous) => {
    const matches = phase === 'staging' ? next.nodes.work.waitingInput && !previous.nodes.work.waitingInput : next.nodes.work.nativePlanDecision && !previous.nodes.work.nativePlanDecision;
    if (once && matches) { once = false; throw Error('Durable ACK lost'); }
  };
  await h.engine.start('run');
  if (phase === 'decision') { const waiting = await h.wait(run => run.status === 'waiting_input'); await assert.rejects(h.engine.decide(h.decision(waiting)), /ACK lost/); }
  const recovered = await h.wait(run => run.status === 'recovery_required');
  assert.match(recovered.error, /UNCERTAIN_EFFECT/); assert.equal(effects, 0);
});

test('native plan cannot be registered for a different run/attempt or an ordinary role callback', async t => {
  for (const type of ['team', 'role']) {
    const h = harness(t, async request => { const value = metadata(request); value.binding.attemptId = 'foreign'; await request.waitForInput(value); return { output: 'never' }; }, type);
    await h.engine.start('run'); const done = await h.wait(run => run.status === 'failed');
    assert.equal(done.nodes.work.waitingInput, undefined);
  }
});

test('changed stored plan during decision ACK cannot release the live callback', async t => {
  let effects = 0;
  const h = harness(t, async request => { await request.waitForInput(metadata(request)); effects++; return { output: 'must not run drifted plan' }; });
  await h.engine.start('run'); const waiting = await h.wait(run => run.status === 'waiting_input');
  h.store.afterCommit = (next, previous) => { if (next.nodes.work.nativePlanDecision && !previous.nodes.work.nativePlanDecision) h.store.value.nodes.work.waitingInput.planHash = 'b'.repeat(64); };
  await assert.rejects(h.engine.decide(h.decision(waiting)), /STALE/);
  await h.wait(run => run.status === 'recovery_required'); assert.equal(effects, 0);
});

test('uncertain callback failure while waiting is preserved and drains rather than disappearing', async t => {
  const failure = deferred();
  const h = harness(t, async request => { const waiting = request.waitForInput(metadata(request)); return Promise.race([waiting, failure.promise]); });
  await h.engine.start('run'); await h.wait(run => run.status === 'waiting_input');
  failure.reject(Object.assign(Error('Native staging audit outcome unknown'), { uncertain: true }));
  const recovered = await h.wait(run => run.status === 'recovery_required' && run.events.some(event => event.type === 'run_recovery_required'));
  assert.match(recovered.error, /Native staging audit outcome unknown/); assert.equal(h.engine.activeCount, 0);
});

test('team input wait does not suspend run timer while another active branch executes', async t => {
  const release = deferred();
  const h = harness(t, async request => request.node.id === 'work' ? { output: await request.waitForInput(metadata(request)) } : (await release.promise, { output: 'parallel branch done' }));
  const graph = h.store.value.snapshot.workflow;
  graph.nodes.splice(2, 0, node('peer', 'role')); graph.edges = [{ id: 's-w', source: 'start', target: 'work' }, { id: 's-p', source: 'start', target: 'peer' }, { id: 'w-e', source: 'work', target: 'end' }, { id: 'p-e', source: 'peer', target: 'end' }];
  h.store.value.nodes.peer = { status: 'pending', attempt: 0 };
  await h.engine.start('run'); await h.wait(run => run.nodes.work.status === 'waiting_input' && run.nodes.peer.status === 'running');
  assert.equal(h.engine.get('run').status, 'running'); assert.ok(h.engine.contexts.get('run').timer);
  release.resolve(); const waiting = await h.wait(run => run.status === 'waiting_input'); assert.equal(h.engine.contexts.get('run').timer, null);
  await h.engine.decide(h.decision(waiting)); await h.wait(run => run.status === 'succeeded');
});

test('existing approval node decision semantics are unchanged', async t => {
  let calls = 0; const h = harness(t, async () => { calls++; return { output: 'never' }; }, 'approval');
  await h.engine.start('run'); const waiting = await h.wait(run => run.status === 'waiting_input');
  await h.engine.decide(h.decision(waiting)); const done = await h.wait(run => run.status === 'succeeded');
  assert.equal(calls, 0); assert.equal(done.nodes.work.decision.approved, true); assert.equal(done.nodes.work.nativePlanDecision, undefined);
});
