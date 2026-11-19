import test from 'node:test';
import assert from 'node:assert/strict';
import { StudioStore, initialState } from '../store.js';
import { StudioService, basicWorkflow } from '../studio-service.js';
import { validateTeamNext, runInputHash } from '../definitions.js';
import { callRunControl } from '../studio-view-model.js';

async function fixture(t) {
  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => structuredClone(persisted), set: async value => { persisted = structuredClone(value); } } });
  const ctx = { on: () => () => {}, get: () => undefined, agentPresets: { composedPreset: () => undefined }, workingDirectory: { defaultDirectory: process.cwd() }, llm: { listProviders: () => [] }, logger: { error() {}, warn() {} } };
  const service = new StudioService(ctx, { store, legacyAnalysisForTests: true });
  t.after(() => service.close());
  const team = validateTeamNext({ name: 'UI contract', coordinator: { name: 'lead', provider: 'test', model: 'test', prompt: 'Coordinate', tools: [] }, roles: [{ name: 'reviewer', provider: 'test', model: 'test', prompt: 'Review', tools: [] }], policy: { mode: 'analysis' }, limits: { maxTotalTokens: 4096 } });
  const draft = await store.saveTeam({ expectedRevision: 0, team });
  const revision = await store.publishTeam({ id: draft.id, expectedRevision: draft.revision });
  const item = await store.saveItem({ expectedRevision: 0, item: { title: 'Task', description: 'Do task', criteria: 'Evidence', cwd: process.cwd(), teamRevisionId: revision.id, context: { text: '', files: [] } } });
  const admit = async () => { const snapshot = { item, team: revision.team, workflow: basicWorkflow() }; return store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: runInputHash(snapshot) }); };
  return { store, service, item, admit, persisted: () => structuredClone(persisted) };
}

test('catalog projects exact card CAS and permitted moves without writes or admissions', async t => {
  const f = await fixture(t); const before = f.persisted();
  const catalog = await f.service.operate('catalog', {}, 'user');
  const actions = catalog.itemActions[f.item.id];
  assert.equal(actions.expectedRevision, f.item.revision);
  assert.deepEqual(actions.move.targets, ['backlog', 'ready', 'blocked']);
  assert.equal(actions.move.allowed, true); assert.equal(actions.edit.allowed, true); assert.equal(actions.start.allowed, true);
  assert.equal(actions.accept.allowed, false); assert.ok(actions.accept.reason);
  assert.deepEqual(f.persisted(), before);
  assert.equal(catalog.items[0].id, f.item.id);
  const run = await f.admit(); const active = (await f.service.operate('catalog', {}, 'user')).itemActions[f.item.id];
  for (const action of ['move', 'edit', 'start', 'accept']) assert.equal(active[action].allowed, false);
  assert.deepEqual(active.move.targets, []);
  await assert.rejects(f.service.operate('move_item', { id: f.item.id, expectedRevision: active.expectedRevision, status: 'ready' }, 'user'), /ITEM_HAS_ACTIVE_RUN/);
  assert.equal(f.service.status(run.id).actions.pause.expectedRevision, run.revision);
});

test('run actions bind current revision and preserve legacy absence of native plan data', async t => {
  const f = await fixture(t); const run = await f.admit(); const before = f.persisted();
  const full = f.service.status(run.id); const summary = f.service.status(run.id, { summary: true });
  assert.deepEqual(full.actions, summary.actions);
  assert.equal(full.actions.stop.allowed, true); assert.equal(full.actions.resume.allowed, false);
  assert.deepEqual(full.actions.decisions, []); assert.equal(full.actions.stop.runId, run.id);
  assert.deepEqual(f.persisted(), before);
  await f.store.updateRun(run.id, run.revision, next => { next.status = 'recovery_required'; next.nodes.work.error = 'UNCERTAIN_EFFECT: unknown'; return next; });
  const recovery = f.service.status(run.id).actions;
  assert.equal(recovery.resume.allowed, false); assert.match(recovery.resume.reason, /RECONCILIATION/);
  assert.equal(recovery.reconcile.allowed, true); assert.equal(recovery.reconcile.userOnly, true);
});

test('pause and stop reject obsolete projected revisions before fencing a run', async t => {
  const f = await fixture(t); const run = await f.admit();
  for (const action of ['pause_run', 'stop_run']) await assert.rejects(f.service.operate(action, { id: run.id, expectedRevision: run.revision + 1 }, 'user'), /STALE_REVISION/);
  assert.equal(f.store.get('runs', run.id).status, 'queued');
});

test('quarantine returns only disabled run controls and empty card actions without reading rows', async t => {
  const f = await fixture(t);
  f.store.safetyStatus = () => ({ quarantined: true });
  f.store.list = f.store.get = () => { throw new Error('must not read cached rows'); };
  const catalog = await f.service.operate('catalog', {}, 'user');
  assert.deepEqual(catalog.itemActions, {});
  const status = f.service.status('unknown');
  for (const key of ['pause', 'stop', 'resume', 'reconcile']) assert.equal(status.actions[key].allowed, false);
  assert.deepEqual(status.actions.decisions, []);
  assert.equal(status.actions.recovery.allowed, false);
});

test('successful evidence enables acceptance, not implicit done or execution on reads', async t => {
  const f = await fixture(t); const run = await f.admit();
  f.service.engine.executeNode = async () => ({ output: { pass: true } });
  await f.service.engine.start(run.id); await f.service.waitFor(run.id, AbortSignal.timeout(2000));
  const catalog = await f.service.operate('catalog', {}, 'user'); const row = catalog.itemActions[f.item.id];
  assert.equal(row.accept.allowed, true); assert.equal(row.accept.runId, run.id); assert.equal(row.accept.userOnly, true);
  assert.equal(catalog.items[0].status, 'review');
  await f.service.operate('accept_item', row.accept, 'user');
  const accepted = (await f.service.operate('catalog', {}, 'user')).itemActions[f.item.id];
  assert.equal(accepted.start.allowed, false); assert.match(accepted.start.reason, /ACCEPTED_ITEM/);
});

test('live native plan actions expose exact review binding and no grants', async t => {
  const f = await fixture(t); const run = await f.admit();
  f.service.engine.executeNode = async request => {
    await request.waitForInput({ kind: 'team-plan', planHash: 'a'.repeat(64), planRevision: 1, plan: { version: 1, members: [], tasks: [] }, binding: { version: 1, runId: run.id, nodeId: 'work', attemptId: request.attemptId, inputHash: request.inputHash, teamRevisionId: f.item.teamRevisionId, workflowRevisionId: 'builtin-analysis-v1', projectRoot: process.cwd(), ownerId: 'owner', generation: 'generation' } });
    return { output: { pass: true } };
  };
  const waiting = new Promise(resolve => { const off = f.service.subscribe(() => { if (f.store.get('runs', run.id).status === 'waiting_input') { off(); resolve(); } }); });
  await f.service.engine.start(run.id); await waiting;
  const before = f.persisted(); const view = f.service.status(run.id); const decision = view.actions.decisions[0];
  assert.equal(decision.allowed, true); assert.equal(decision.userOnly, true); assert.equal(decision.runId, run.id); assert.equal(decision.planRevision, 1);
  assert.equal(decision.attemptId, view.run.nodes.work.attemptId); assert.equal(decision.inputHash, view.run.nodes.work.inputHash);
  assert.equal(decision.expectedRevision, view.run.revision); assert.equal(Object.hasOwn(decision, 'grant'), false); assert.deepEqual(f.persisted(), before);
  await f.service.operate('decide', { ...decision, approved: true }, 'user');
  await f.service.waitFor(run.id, AbortSignal.timeout(2000));
});

test('native plan service requires exact reviewed metadata, never forwards stale approval', async t => {
  const f = await fixture(t); const run = await f.admit();
  const live = f.store.get('runs', run.id);
  live.status = 'waiting_input'; live.nodes.work = { status: 'waiting_input', attemptId: 'attempt', inputHash: 'input', waitingInput: { kind: 'team-plan', planHash: 'plan-two', planRevision: 2 } };
  const get = f.store.get.bind(f.store); f.store.get = (table, id) => table === 'runs' && id === run.id ? structuredClone(live) : get(table, id);
  let calls = 0; f.service.engine.decide = async input => { calls++; return input; };
  const input = { runId: run.id, nodeId: 'work', attemptId: 'attempt', inputHash: 'input', approved: true };
  await assert.rejects(f.service.operate('decide', input, 'user'), /PLAN_REVIEW_REQUIRED/);
  await assert.rejects(f.service.operate('decide', { ...input, planHash: 'plan-one', planRevision: 1 }, 'user'), error => error.needsNewReview === true);
  assert.equal(calls, 0);
  await f.service.operate('decide', { ...input, planHash: 'plan-two', planRevision: 2 }, 'user');
  assert.equal(calls, 1);
  await assert.rejects(f.service.operate('decide', { ...input, planHash: 'plan-two', planRevision: 2 }, 'agent'), /USER_ONLY/);
});

test('BUG-10: pause_run/stop_run tolerate telemetry revision bumps while running, still reject lifecycle changes and future revisions, and callRunControl retries cleanly', async t => {
  const f = await fixture(t);
  let releaseNode;
  let markStarted;
  const nodeStarted = new Promise(resolve => { markStarted = resolve; });
  f.service.engine.executeNode = request => new Promise((resolve, reject) => {
    releaseNode = resolve;
    markStarted?.();
    request.signal?.addEventListener?.('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
  });
  t.after(() => releaseNode?.({ output: { pass: true } }));

  const run = await f.admit();
  await f.service.engine.start(run.id);
  await nodeStarted;
  const runningRev = f.store.get('runs', run.id).revision;
  assert.equal(f.store.get('runs', run.id).status, 'running');

  await f.service.record({ runId: run.id, type: 'driver_usage', detail: { steps: 1, messages: 0 } });
  await f.service.record({ runId: run.id, type: 'driver_usage', detail: { steps: 2, messages: 1 } });
  const bumped = f.store.get('runs', run.id);
  assert.equal(bumped.revision, runningRev + 2);

  // Stale future revision still rejected
  await assert.rejects(f.service.operate('pause_run', { id: run.id, expectedRevision: bumped.revision + 1 }, 'user'), /STALE_REVISION/);

  // Telemetry-lagged revision while still running succeeds
  await f.service.operate('pause_run', { id: run.id, expectedRevision: runningRev }, 'user');
  assert.equal(f.store.get('runs', run.id).status, 'paused');

  // Old runningRev across lifecycle change (running -> paused) must be rejected
  await assert.rejects(f.service.operate('stop_run', { id: run.id, expectedRevision: runningRev }, 'user'), /STALE_REVISION/);

  // Exact current revision stops cleanly
  const pausedRev = f.store.get('runs', run.id).revision;
  await f.service.operate('stop_run', { id: run.id, expectedRevision: pausedRev }, 'user');
  assert.equal(f.store.get('runs', run.id).status, 'cancelled');

  // Client helper callRunControl retries once on STALE_REVISION using fresh summary revision
  const calls = [];
  const res = await callRunControl(async (action, input) => {
    calls.push({ action, input });
    if (action === 'pause_run' && input.expectedRevision === 3) throw new Error('STALE_REVISION: review current run controls again');
    if (action === 'run_status') return { actions: { pause: { allowed: true } }, run: { id: 'r1', revision: 8 } };
    return { id: 'r1', revision: 9, status: 'paused' };
  }, 'pause_run', { id: 'r1', revision: 3 });
  assert.equal(res.revision, 9);
  assert.deepEqual(calls, [
    { action: 'pause_run', input: { id: 'r1', expectedRevision: 3 } },
    { action: 'run_status', input: { id: 'r1', summary: true } },
    { action: 'pause_run', input: { id: 'r1', expectedRevision: 8 } },
  ]);
});
