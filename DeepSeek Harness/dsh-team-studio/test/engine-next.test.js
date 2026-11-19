import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { WorkflowEngine } from '../engine.js';

const copy = value => JSON.parse(JSON.stringify(value));
const digest = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const terminal = status => ['succeeded', 'failed', 'cancelled'].includes(status);
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const node = (id, type = 'role', config = {}) => ({ id, type, label: id, x: 0, y: 0, config });
const edge = (source, target, when = 'always') => ({ id: `${source}-${target}-${when}`, source, target, when });
function workflow(nodes, edges) { return { name: 'Test DAG', nodes, edges }; }
function linear(config = {}) { return workflow([node('start', 'start'), node('work', 'role', { role: 'analyst', prompt: 'Analyse', ...config }), node('end', 'end')], [edge('start', 'work'), edge('work', 'end')]); }
function run(id = 'run-1', graph = linear(), { mode = 'analysis', maxParallel = 3, maxAttempts = 1, maxSteps = 100 } = {}) {
  const member = { name: 'analyst', provider: 'test', model: 'small', prompt: 'Analyse', tools: [] };
  const team = { name: 'Test', coordinator: { ...member, name: 'lead' }, roles: [member], policy: { mode }, limits: { maxSteps, maxParallel, maxAttempts, timeoutSeconds: 180, maxMessages: 20, maxTokens: 8192 } };
  const item = { id: `item-${id}`, revision: 1, title: 'Task', description: 'Compute safely', criteria: 'Verified', cwd: 'C:\\test', teamRevisionId: 'team-r1', workflowRevisionId: 'flow-r1', context: { text: 'Given context', files: [] }, priority: 5, status: 'ready', activeRunId: null, history: [], createdAt: 1, updatedAt: 1 };
  return { id, revision: 1, itemId: item.id, status: 'queued', createdAt: Date.now(), updatedAt: Date.now(), inputHash: digest({ id }), snapshot: { team, workflow: graph, item }, nodes: Object.fromEntries(graph.nodes.map(item => [item.id, { status: 'pending', attempt: 0 }])), events: [] };
}

/** Exact contract mock: detached synchronous reads, serialized CAS writes,
 * immutable terminal runs, immutable bound artifacts, no table.put escape hatch. */
class MockStore {
  constructor(records = []) { this.runs = new Map(records.map(record => [record.id, copy(record)])); this.artifacts = new Map(); this.tail = Promise.resolve(); this.finishes = []; }
  serialized(fn) { const result = this.tail.then(fn); this.tail = result.catch(() => {}); return result; }
  get(table, id) { const value = (table === 'runs' ? this.runs : this.artifacts).get(id); if (!value) throw new Error(`Missing ${table}/${id}`); return copy(value); }
  list(table) { return [...(table === 'runs' ? this.runs : this.artifacts).values()].map(copy); }
  table(name) { return { get: id => this.get(name, id), entries: () => this.list(name).map(value => [value.id, value])[Symbol.iterator]() }; }
  updateRun(id, expectedRevision, change) { return this.serialized(() => {
    const old = this.get('runs', id); if (old.revision !== expectedRevision) throw new Error('STALE_REVISION'); if (terminal(old.status)) throw new Error('TERMINAL_RUN_IMMUTABLE');
    const next = change(copy(old)); if (next && typeof next.then === 'function') throw new Error('Async changeFn forbidden');
    assert.equal(next.id, old.id); assert.deepEqual(next.snapshot, old.snapshot); assert.equal(next.inputHash, old.inputHash);
    assert.ok(next.events.length <= 512); assert.doesNotThrow(() => JSON.stringify(next));
    for (const state of Object.values(next.nodes)) assert.ok(state.attempt <= 500);
    next.revision = old.revision + 1; next.updatedAt = Date.now(); this.runs.set(id, copy(next)); return copy(next);
  }); }
  finishRun(id, status, result, error) { return this.serialized(() => {
    const record = this.get('runs', id);
    if (terminal(record.status)) { assert.equal(record.status, status); return record; }
    assert.ok(terminal(status));
    if (status === 'succeeded') {
      assert.notEqual(result, undefined);
      assert.ok(Object.values(record.nodes).every(state => ['succeeded', 'skipped'].includes(state.status)));
      assert.ok(record.snapshot.workflow.nodes.some(item => item.type === 'end' && record.nodes[item.id].status === 'succeeded'));
    }
    record.status = status; if (result !== undefined) record.result = copy(result); if (error !== undefined) record.error = String(error);
    record.revision++; this.finishes.push({ id, status }); this.runs.set(id, record); return copy(record);
  }); }
  putArtifact(payload) { return this.serialized(() => {
    const current = this.get('runs', payload.runId); const state = current.nodes[payload.nodeId];
    assert.equal(payload.attemptId, state.attemptId); assert.equal(payload.inputHash, state.inputHash);
    if (terminal(current.status)) throw new Error('TERMINAL_RUN_IMMUTABLE');
    const value = { ...copy(payload), id: payload.id ?? `artifact-${randomUUID()}`, revision: payload.revision ?? 1, contentHash: digest(payload.content), createdAt: Date.now(), accepted: false };
    if (this.artifacts.has(value.id)) throw new Error('ARTIFACT_IMMUTABLE'); this.artifacts.set(value.id, value); return copy(value);
  }); }
  getArtifact(id) { return this.get('artifacts', id); }
  listArtifacts(id) { return this.list('artifacts').filter(value => value.runId === id); }
}
function harness(t, records = [run()], executeNode = async () => ({ output: 'ok' }), options = {}) {
  const listeners = new Set(); const store = new MockStore(records);
  const engine = new WorkflowEngine({ store, executeNode, ...options, onChange: value => { for (const fn of [...listeners]) fn(value); } });
  t.after(() => engine.close());
  const wait = (id, predicate, timeoutMs = 2500) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { listeners.delete(listener); reject(new Error(`Timed out: ${JSON.stringify(engine.get(id))}`)); }, timeoutMs);
    const listener = value => { if (value.id === id && predicate(value)) { clearTimeout(timer); listeners.delete(listener); resolve(value); } };
    listeners.add(listener); listener(engine.get(id));
  });
  return { engine, store, wait };
}
function abortable(signal, started, afterAbort = async () => {}) {
  return new Promise((resolve, reject) => {
    started?.resolve();
    const abort = () => { Promise.resolve(afterAbort()).then(() => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), reject); };
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
}

test('linear DAG executes typed callbacks and consolidates end output; double start is idempotent', async t => {
  const calls = [];
  const h = harness(t, [run()], async args => { calls.push(args); return { output: { result: 42 } }; });
  await Promise.all([h.engine.start('run-1'), h.engine.start('run-1'), h.engine.start('run-1')]);
  const done = await h.wait('run-1', value => value.status === 'succeeded');
  assert.equal(calls.length, 1); assert.equal(done.result.nodes.work.result, 42);
  assert.match(calls[0].attemptId, /^attempt-[a-zA-Z0-9_-]+$/); assert.match(calls[0].inputHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(calls[0].inputs.start.context, { text: 'Given context', files: [] });
  assert.equal(h.store.finishes.length, 1); await h.engine.start('run-1'); assert.equal(calls.length, 1);
});
test('stop racing the initial persisted start cannot resurrect admission', async t => {
  let calls = 0; const h = harness(t, [run('start-stop')], async () => { calls++; return { output: 'must not execute' }; });
  const committed = deferred(), release = deferred(); const update = h.store.updateRun.bind(h.store); let first = true;
  h.store.updateRun = async (...args) => { const value = await update(...args); if (first) { first = false; committed.resolve(); await release.promise; } return value; };
  const starting = h.engine.start('start-stop'); await committed.promise;
  const stopping = h.engine.stop('start-stop'); release.resolve(); await starting; const result = await stopping;
  assert.equal(result.status, 'cancelled'); assert.equal(calls, 0);
});
test('concurrent stop callers both await actual callback and descendant drain', async t => {
  const started = deferred(), drain = deferred();
  const h = harness(t, [run('double-stop')], async () => { started.resolve(); await drain.promise; return { output: 'late' }; });
  await h.engine.start('double-stop'); await started.promise;
  let secondFinished = false;
  const first = h.engine.stop('double-stop'); const second = h.engine.stop('double-stop').then(value => { secondFinished = true; return value; });
  await h.wait('double-stop', value => value.status === 'stopping'); assert.equal(secondFinished, false);
  drain.resolve(); const values = await Promise.all([first, second]); assert.ok(values.every(value => value.status === 'cancelled')); assert.equal(h.engine.activeCount, 0);
});
test('condition marks inactive branches skipped and join does not deadlock', async t => {
  const graph = workflow([node('start', 'start'), node('source'), node('choice', 'condition', { sourceNodeId: 'source', field: 'output.result', operator: 'equals', value: 42 }), node('yes'), node('no'), node('merge', 'join'), node('end', 'end')],
    [edge('start', 'source'), edge('source', 'choice'), edge('choice', 'yes', 'pass'), edge('choice', 'no', 'fail'), edge('yes', 'merge'), edge('no', 'merge'), edge('merge', 'end')]);
  const calls = [];
  const h = harness(t, [run('branch', graph)], async ({ node: current }) => { calls.push(current.id); return { output: current.id === 'source' ? { result: 42 } : current.id }; });
  await h.engine.start('branch'); const done = await h.wait('branch', value => value.status === 'succeeded');
  assert.deepEqual(calls, ['source', 'yes']); assert.equal(done.nodes.no.status, 'skipped'); assert.equal(done.nodes.merge.status, 'succeeded');
  assert.deepEqual(done.nodes.merge.output, { yes: 'yes' });
});
test('false condition chooses fail edge; bare status reads output not runtime state', async t => {
  const graph = workflow([node('start', 'start'), node('source'), node('choice', 'condition', { sourceNodeId: 'source', field: 'status', operator: 'equals', value: 'approved' }), node('yes'), node('no'), node('end', 'end')],
    [edge('start', 'source'), edge('source', 'choice'), edge('choice', 'yes', 'pass'), edge('choice', 'no', 'fail'), edge('yes', 'end'), edge('no', 'end')]);
  const h = harness(t, [run('false-branch', graph)], async ({ node: current }) => ({ output: current.id === 'source' ? { status: 'rejected' } : 1 }));
  await h.engine.start('false-branch'); const done = await h.wait('false-branch', value => value.status === 'succeeded');
  assert.equal(done.nodes.yes.status, 'skipped'); assert.equal(done.nodes.no.status, 'succeeded');
});
test('explicit failed end verdict fails the run without accepting rejected review output', async t => {
  const graph = workflow([node('start', 'start'), node('review'), node('check', 'condition', { sourceNodeId: 'review', field: 'pass', operator: 'truthy' }), node('accepted', 'end'), node('rejected', 'end', { verdict: 'failed', message: 'Review did not pass' })], [edge('start', 'review'), edge('review', 'check'), edge('check', 'accepted', 'pass'), edge('check', 'rejected', 'fail')]);
  const h = harness(t, [run('review-failed', graph)], async () => ({ output: { pass: false, result: 'Defects found' } }));
  await h.engine.start('review-failed'); const done = await h.wait('review-failed', value => value.status === 'failed');
  assert.match(done.error, /Review did not pass/); assert.equal(done.nodes.accepted.status, 'skipped'); assert.equal(done.result.nodes.review.pass, false);
});
test('global and per-run concurrency are shared, event driven and bounded', async t => {
  const graph = workflow([node('start', 'start'), node('fork', 'parallel'), node('a'), node('b'), node('join', 'join'), node('end', 'end')], [edge('start', 'fork'), edge('fork', 'a'), edge('fork', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'end')]);
  let active = 0, peak = 0; const perRun = new Map(); const perPeak = new Map(); const releases = new Map(); const entered = deferred();
  const h = harness(t, [run('one', graph, { maxParallel: 1 }), run('two', graph, { maxParallel: 1 })], async ({ run: current, node: currentNode, signal }) => {
    active++; peak = Math.max(peak, active); perRun.set(current.id, (perRun.get(current.id) ?? 0) + 1); perPeak.set(current.id, Math.max(perPeak.get(current.id) ?? 0, perRun.get(current.id)));
    const gate = deferred(); releases.set(`${current.id}-${currentNode.id}`, gate);
    signal.addEventListener('abort', () => gate.resolve(), { once: true }); if (active === 2) entered.resolve();
    await gate.promise; active--; perRun.set(current.id, perRun.get(current.id) - 1); return { output: currentNode.id };
  }, { maxParallel: 2 });
  await Promise.all([h.engine.start('one'), h.engine.start('two')]); await entered.promise;
  assert.equal(peak, 2); assert.equal(perPeak.get('one'), 1); assert.equal(perPeak.get('two'), 1);
  for (const gate of releases.values()) gate.resolve();
  await Promise.all([h.wait('one', value => value.nodes.b.status === 'running'), h.wait('two', value => value.nodes.b.status === 'running')]);
  // The remaining callbacks are resolved by cancellation cleanup: test the shared
  // budget and run stop together, not by repeatedly polling model state.
  await Promise.all([h.engine.stop('one'), h.engine.stop('two')]);
  assert.equal(h.engine.activeCount, 0); assert.equal(active, 0);
});
test('approval validates exact attempt AND recomputed input hash, rejects stale UI and is idempotent', async t => {
  const graph = workflow([node('start', 'start'), node('work'), node('gate', 'approval', { prompt: 'Accept?' }), node('end', 'end')], [edge('start', 'work'), edge('work', 'gate'), edge('gate', 'end')]);
  const h = harness(t, [run('approve', graph)]); await h.engine.start('approve');
  const waiting = await h.wait('approve', value => value.status === 'waiting_input'); const binding = waiting.nodes.gate;
  await assert.rejects(h.engine.decide({ runId: 'approve', nodeId: 'gate', attemptId: 'old-attempt', inputHash: binding.inputHash, approved: true }), /binding/);
  await assert.rejects(h.engine.decide({ runId: 'approve', nodeId: 'gate', attemptId: binding.attemptId, inputHash: 'wrong', approved: true }), /binding/);
  const decision = { runId: 'approve', nodeId: 'gate', attemptId: binding.attemptId, inputHash: binding.inputHash, approved: true, content: 'Reviewed exact version' };
  await h.engine.decide(decision); await h.engine.decide(decision);
  const done = await h.wait('approve', value => value.status === 'succeeded'); assert.equal(done.nodes.gate.decision.approved, true);
});
for (const approved of [true, false]) test(`branched approval ${approved ? 'accepts pass/always' : 'rejects to fail only'} with exact identity`, async t => {
  const graph = workflow([node('start', 'start'), node('gate', 'approval', { prompt: 'Implement?' }), node('implement'), node('side'), node('done', 'end'), node('rejected', 'end', { verdict: 'failed', message: 'User rejected this plan' })],
    [edge('start', 'gate'), edge('gate', 'implement', 'pass'), edge('gate', 'side'), edge('gate', 'rejected', 'fail'), edge('implement', 'done'), edge('side', 'done')]);
  const calls = [];
  const h = harness(t, [run('branched-gate', graph)], async ({ node: current }) => { calls.push(current.id); return { output: current.id }; });
  await h.engine.start('branched-gate'); const waiting = await h.wait('branched-gate', value => value.status === 'waiting_input'); const binding = waiting.nodes.gate;
  await assert.rejects(h.engine.decide({ runId: waiting.id, nodeId: 'gate', attemptId: binding.attemptId, inputHash: 'stale-version', approved }), /binding/);
  await h.engine.decide({ runId: waiting.id, nodeId: 'gate', attemptId: binding.attemptId, inputHash: binding.inputHash, approved });
  const done = await h.wait(waiting.id, value => terminal(value.status));
  assert.equal(done.status, approved ? 'succeeded' : 'failed');
  assert.equal(done.nodes.gate.status, 'succeeded'); assert.equal(done.nodes.gate.decision.approved, approved);
  if (approved) { assert.deepEqual(calls.sort(), ['implement', 'side']); assert.equal(done.nodes.rejected.status, 'skipped'); }
  else { assert.deepEqual(calls, []); assert.match(done.error, /User rejected/); assert.equal(done.result.nodes.gate.approved, false); }
});
test('partial approval branches are invalid instead of silently losing rejection', async t => {
  const graph = workflow([node('start', 'start'), node('gate', 'approval', { prompt: 'Accept?' }), node('end', 'end')], [edge('start', 'gate'), edge('gate', 'end', 'pass')]);
  const h = harness(t, [run('bad-gate', graph)]); const result = await h.engine.start('bad-gate'); assert.equal(result.status, 'failed'); assert.match(result.error, /both pass and fail/);
});
test('approval with changed predecessor output is rejected even if presented hash matches stored waiting state', async t => {
  const graph = workflow([node('start', 'start'), node('gate', 'approval', { prompt: 'Accept?' }), node('end', 'end')], [edge('start', 'gate'), edge('gate', 'end')]);
  const h = harness(t, [run('stale-approval', graph)]); await h.engine.start('stale-approval'); const waiting = await h.wait('stale-approval', value => value.status === 'waiting_input');
  await h.store.updateRun(waiting.id, waiting.revision, record => { record.nodes.start.output.task = 'Changed after approval presentation'; return record; });
  await assert.rejects(h.engine.decide({ runId: waiting.id, nodeId: 'gate', attemptId: waiting.nodes.gate.attemptId, inputHash: waiting.nodes.gate.inputHash, approved: true }), /inputs changed/);
});
test('independent work progresses while another branch waits for user; rejection fails and cleans up', async t => {
  const started = deferred(); let aborted = false;
  const graph = workflow([node('start', 'start'), node('gate', 'approval', { prompt: 'Approve?' }), node('worker'), node('end', 'end')], [edge('start', 'gate'), edge('start', 'worker'), edge('gate', 'end'), edge('worker', 'end')]);
  const h = harness(t, [run('reject', graph)], ({ signal }) => abortable(signal, started, async () => { aborted = true; }));
  await h.engine.start('reject'); await started.promise; const current = h.engine.get('reject'); assert.equal(current.nodes.gate.status, 'waiting_input');
  await h.engine.decide({ runId: current.id, nodeId: 'gate', attemptId: current.nodes.gate.attemptId, inputHash: current.nodes.gate.inputHash, approved: false });
  const done = await h.wait('reject', value => value.status === 'failed'); assert.equal(aborted, true); assert.equal(done.nodes.end.status, 'pending'); assert.equal(h.engine.activeCount, 0);
});
test('read-only retry is bounded and every actual attempt gets a new identity', async t => {
  const calls = [];
  const h = harness(t, [run('retry', linear({ maxAttempts: 3 }))], async args => { calls.push(args); if (calls.length < 3) throw new Error('Transient'); return { output: 'third attempt succeeded' }; });
  await h.engine.start('retry'); const done = await h.wait('retry', value => value.status === 'succeeded');
  assert.equal(calls.length, 3); assert.equal(new Set(calls.map(call => call.attemptId)).size, 3); assert.equal(new Set(calls.map(call => call.inputHash)).size, 1); assert.equal(done.nodes.work.attempt, 3);
});
test('exhausted retries fail; cancellation is NOT retried', async t => {
  let calls = 0;
  const h = harness(t, [run('exhausted', linear({ maxAttempts: 2 })), run('cancel', linear({ maxAttempts: 5 }))], async ({ run: current }) => { calls++; if (current.id === 'cancel') throw Object.assign(new Error('Cancelled by child'), { name: 'AbortError' }); throw new Error('Permanent'); });
  await h.engine.start('exhausted'); await h.wait('exhausted', value => value.status === 'failed'); assert.equal(calls, 2);
  await h.engine.start('cancel'); const done = await h.wait('cancel', value => value.status === 'cancelled'); assert.equal(calls, 3); assert.equal(done.nodes.work.attempt, 1);
});
test('pause fences before callback settles, keeps slot until descendants drain, resume creates new attempt', async t => {
  const started = deferred(), drain = deferred(); const calls = [];
  const h = harness(t, [run('pause')], async args => {
    calls.push(args);
    if (calls.length === 1) { started.resolve(); await drain.promise; return { output: 'stale output after pause' }; }
    return { output: 'fresh output' };
  });
  await h.engine.start('pause'); await started.promise; const first = calls[0];
  const pausing = h.engine.pause('pause'); assert.equal(first.signal.aborted, true); assert.equal(h.engine.activeCount, 1);
  drain.resolve(); const paused = await pausing; assert.equal(paused.status, 'paused'); assert.equal(paused.nodes.work.output, undefined); assert.equal(h.engine.activeCount, 0);
  await h.engine.resume('pause'); const done = await h.wait('pause', value => value.status === 'succeeded');
  assert.equal(calls.length, 2); assert.notEqual(calls[1].attemptId, first.attemptId); assert.equal(done.nodes.work.output, 'fresh output');
});
test('manual resume generations may exceed five while automatic retries remain independently bounded', async t => {
  const record = run('generation-six', linear({ maxAttempts: 2 })); record.status = 'paused';
  record.nodes.start = { status: 'succeeded', attempt: 1, attemptId: 'old-start', inputHash: digest('start'), output: { context: 'unchanged baseline' } };
  record.nodes.work = { status: 'cancelled', attempt: 5, attemptId: 'old-fifth', inputHash: digest('fifth'), error: 'Interrupted by pause' };
  let calls = 0;
  const h = harness(t, [record], async () => { if (++calls === 1) throw new Error('One transient failure after manual resume'); return { output: 'seventh generation succeeds' }; });
  await h.engine.resume(record.id); const done = await h.wait(record.id, value => value.status === 'succeeded');
  assert.equal(calls, 2); assert.equal(done.nodes.work.attempt, 7); assert.notEqual(done.nodes.work.attemptId, 'old-fifth');
});
test('stop during pause wins; late callback cannot change terminal state and no automatic retry occurs', async t => {
  const started = deferred(), drain = deferred(); let calls = 0;
  const h = harness(t, [run('race', linear({ maxAttempts: 5 }))], async () => { calls++; started.resolve(); await drain.promise; return { output: 'late' }; });
  await h.engine.start('race'); await started.promise;
  const pause = h.engine.pause('race'); const stop = h.engine.stop('race'); drain.resolve(); await Promise.all([pause, stop]);
  assert.equal(h.engine.get('race').status, 'cancelled'); assert.equal(h.engine.get('race').nodes.work.output, undefined); assert.equal(calls, 1);
});
test('explicit driver-enforced readOnly role is safe to pause inside a project-edit workflow', async t => {
  const started = deferred(); let calls = 0;
  const h = harness(t, [run('readonly-plan', linear({ readOnly: true }), { mode: 'project-edit' })], async ({ signal }) => {
    if (++calls === 1) return abortable(signal, started);
    return { output: 'Read-only plan resumed' };
  });
  await h.engine.start('readonly-plan'); await started.promise; const paused = await h.engine.pause('readonly-plan');
  assert.equal(paused.status, 'paused'); assert.doesNotMatch(paused.nodes.work.error, /UNCERTAIN_EFFECT/);
  await h.engine.resume('readonly-plan'); const done = await h.wait('readonly-plan', value => value.status === 'succeeded'); assert.equal(calls, 2); assert.equal(done.nodes.work.attempt, 2);
});
test('project-edit interrupted work requires manual reconciliation before resume', async t => {
  const started = deferred(); let calls = 0;
  const h = harness(t, [run('uncertain', linear(), { mode: 'project-edit' })], async ({ signal }) => { calls++; return abortable(signal, started); });
  await h.engine.start('uncertain'); await started.promise; const paused = await h.engine.pause('uncertain');
  assert.equal(paused.status, 'recovery_required'); assert.match(paused.nodes.work.error, /^UNCERTAIN_EFFECT:/);
  await assert.rejects(h.engine.resume('uncertain'), /Host must reconcile/); assert.equal(calls, 1);
  const current = h.engine.get('uncertain');
  await h.store.updateRun(current.id, current.revision, record => { record.nodes.work.status = 'succeeded'; record.nodes.work.output = 'Host confirmed effect already completed'; delete record.nodes.work.error; record.events.push({ type: 'host_reconciled', at: Date.now() }); return record; });
  await h.engine.resume('uncertain'); await h.wait('uncertain', value => value.status === 'succeeded'); assert.equal(calls, 1);
});
for (const operation of ['pause', 'stop']) test(`OpenSpec publication interrupted by ${operation} requires reconciliation, never automatic replay`, async t => {
  const started = deferred(); let calls = 0; const effects = [];
  const graph = workflow([node('start', 'start'), node('publish', 'artifact', { artifactType: 'design', title: 'Design', content: 'Approved design', openspec: true }), node('end', 'end')], [edge('start', 'publish'), edge('publish', 'end')]);
  const id = `openspec-${operation}`;
  const h = harness(t, [run(id, graph, { mode: 'project-edit' })], async ({ signal }) => {
    calls++; effects.push('first project file written');
    return abortable(signal, started, async () => { throw Object.assign(new Error('Partial publication'), { uncertain: true, code: 'EXTERNAL_EFFECT_UNCERTAIN' }); });
  });
  await h.engine.start(id); await started.promise;
  const interrupted = await h.engine[operation](id);
  assert.equal(interrupted.status, 'recovery_required');
  assert.match(interrupted.nodes.publish.error, /^UNCERTAIN_EFFECT:/);
  await assert.rejects(h.engine.resume(id), /Host must reconcile/);
  assert.equal(calls, 1); assert.equal(effects.length, 1);
  // The declaration remains effectful even under a malformed analysis snapshot.
  const analysis = run('analysis-export', graph);
  assert.equal(h.engine._safe(analysis, graph.nodes[1]), false);
});
for (const status of ['pending', 'unknown']) test(`analysis delivery with ${status} outcome cannot be blindly resumed after pause`, async t => {
  const started = deferred(); const id = `receipt-${status}`;
  const h = harness(t, [run(id)], async ({ attemptId, signal }) => {
    const current = h.engine.get(id);
    await h.store.updateRun(id, current.revision, value => ({ ...value, deliveryReceipts: [{ nodeId: 'work', attemptId, status }] }));
    return abortable(signal, started);
  });
  await h.engine.start(id); await started.promise;
  const paused = await h.engine.pause(id); assert.equal(paused.status, 'recovery_required');
  await assert.rejects(h.engine.resume(id), /Host must reconcile/);
});
test('explicit delivery uncertainty wins over read-only cancellation and disables automatic retries', async t => {
  let calls = 0;
  const h = harness(t, [run('uncertain-audit', linear({ maxAttempts: 3 }))], async () => { calls++; throw Object.assign(new Error('Acknowledgement commit lost'), { name: 'AbortError', uncertain: true }); });
  await h.engine.start('uncertain-audit');
  const failed = await h.wait('uncertain-audit', value => value.status === 'recovery_required');
  assert.equal(calls, 1); assert.match(failed.nodes.work.error, /^UNCERTAIN_EFFECT:/);
});
test('recover does not replay, fences old approval and allows explicit read-only resume', async t => {
  const graph = workflow([node('start', 'start'), node('gate', 'approval', { prompt: 'Accept?' }), node('work'), node('end', 'end')], [edge('start', 'gate'), edge('gate', 'work'), edge('work', 'end')]);
  let calls = 0;
  const h = harness(t, [run('recover', graph)], async () => { calls++; return { output: 'ok' }; });
  await h.engine.start('recover'); const waiting = await h.wait('recover', value => value.status === 'waiting_input'); const old = waiting.nodes.gate;
  const recovered = await h.engine.recover(); assert.equal(recovered[0].status, 'recovery_required'); assert.equal(calls, 0);
  await assert.rejects(h.engine.decide({ runId: 'recover', nodeId: 'gate', attemptId: old.attemptId, inputHash: old.inputHash, approved: true }), /NOT_WAITING|not waiting/i);
  await h.engine.resume('recover'); const fresh = await h.wait('recover', value => value.status === 'waiting_input'); assert.notEqual(fresh.nodes.gate.attemptId, old.attemptId);
  await assert.rejects(h.engine.decide({ runId: 'recover', nodeId: 'gate', attemptId: old.attemptId, inputHash: old.inputHash, approved: true }), /binding/);
  await h.engine.decide({ runId: 'recover', nodeId: 'gate', attemptId: fresh.nodes.gate.attemptId, inputHash: fresh.nodes.gate.inputHash, approved: true });
  await h.wait('recover', value => value.status === 'succeeded'); assert.equal(calls, 1);
});
test('unowned persisted running execution cannot be double started; explicit recovery is required', async t => {
  const record = run('foreign'); record.status = 'running'; let calls = 0;
  const h = harness(t, [record], async () => { calls++; return { output: 'ok' }; });
  await assert.rejects(h.engine.start('foreign'), /does not own/); assert.equal(calls, 0);
  await h.engine.recover(); await h.engine.resume('foreign'); await h.wait('foreign', value => value.status === 'succeeded'); assert.equal(calls, 1);
});
test('callback artifacts are immutable and bound to exact attempt/input; stale supplied binding fails', async t => {
  const h = harness(t, [run('artifact-ok'), run('artifact-bad')], async ({ run: current }) => ({ output: { report: 'ready' }, artifacts: [{ type: 'report', title: 'Report', content: 'Checked facts', author: 'analyst', ...(current.id === 'artifact-bad' ? { attemptId: 'forged-old-attempt' } : {}) }] }));
  await h.engine.start('artifact-ok'); const done = await h.wait('artifact-ok', value => value.status === 'succeeded'); const artifacts = h.store.listArtifacts(done.id);
  assert.equal(artifacts.length, 1); assert.equal(artifacts[0].attemptId, done.nodes.work.attemptId); assert.equal(artifacts[0].inputHash, done.nodes.work.inputHash); assert.equal(artifacts[0].accepted, false);
  await h.engine.start('artifact-bad'); await h.wait('artifact-bad', value => value.status === 'failed'); assert.equal(h.store.listArtifacts('artifact-bad').length, 0);
});
test('mutated predecessor invalidates an in-flight output instead of accepting stale data', async t => {
  const started = deferred(), finish = deferred();
  const h = harness(t, [run('stale-output')], async () => { started.resolve(); await finish.promise; return { output: 'old source result' }; });
  await h.engine.start('stale-output'); await started.promise; const current = h.engine.get('stale-output');
  await h.store.updateRun(current.id, current.revision, record => { record.nodes.start.output.task = 'New requirement'; return record; });
  finish.resolve(); const recovery = await h.wait(current.id, value => value.status === 'recovery_required'); assert.equal(recovery.nodes.work.output, undefined); assert.match(recovery.error, /STALE_INPUT/);
});
test('failure cancels siblings and awaits descendant cleanup before releasing execution slots', async t => {
  const siblingStarted = deferred(); const cleanupStarted = deferred(); const cleanupDone = deferred();
  const graph = workflow([node('start', 'start'), node('bad'), node('child', 'subflow', { workflowRevisionId: 'nested-r1' }), node('end', 'end')], [edge('start', 'bad'), edge('start', 'child'), edge('bad', 'end'), edge('child', 'end')]);
  const h = harness(t, [run('cleanup', graph)], async ({ node: current, signal }) => {
    if (current.id === 'bad') { await siblingStarted.promise; throw new Error('Failure with active child'); }
    return abortable(signal, siblingStarted, async () => { cleanupStarted.resolve(); await cleanupDone.promise; });
  });
  await h.engine.start('cleanup'); await cleanupStarted.promise; await h.wait('cleanup', value => value.status === 'stopping'); assert.ok(h.engine.activeCount > 0);
  cleanupDone.resolve(); const done = await h.wait('cleanup', value => value.status === 'failed'); assert.match(done.error, /Failure/); assert.equal(h.engine.activeCount, 0);
});
test('invalid DAG/unknown node/prototype path never calls executor', async t => {
  const bad = linear(); bad.edges.push(edge('work', 'start'));
  const unknown = linear(); unknown.nodes[1].type = 'arbitrary-code';
  const invalidPath = workflow([node('start', 'start'), node('choice', 'condition', { sourceNodeId: 'start', field: '__proto__.constructor', operator: 'truthy' }), node('end', 'end')], [edge('start', 'choice'), edge('choice', 'end')]);
  let calls = 0; const h = harness(t, [run('cycle', bad), run('unknown', unknown), run('prototype-run', invalidPath)], async () => { calls++; return { output: null }; });
  for (const id of ['cycle', 'unknown', 'prototype-run']) { const result = await h.engine.start(id); assert.equal(result.status, 'failed'); }
  assert.equal(calls, 0);
});
test('shared activation limit stops retries rather than silently exceeding maxSteps', async t => {
  let calls = 0;
  const h = harness(t, [run('steps', linear({ maxAttempts: 5 }), { maxSteps: 3 })], async () => { calls++; throw new Error('Try again'); });
  await h.engine.start('steps'); const done = await h.wait('steps', value => value.status === 'failed'); assert.equal(calls, 2); assert.match(done.error, /activation limit/);
});
test('non-JSON outputs fail cleanly; observer errors do not own execution', async t => {
  const h = harness(t, [run('bad-json')], async () => ({ output: { notJson: undefined } }));
  await h.engine.start('bad-json'); const done = await h.wait('bad-json', value => value.status === 'failed'); assert.match(done.error, /JSON/); assert.equal(h.engine.activeCount, 0);
});
test('close cancels only owned work and awaits abortable callbacks', async t => {
  const entered = deferred(); const h = harness(t, [run('owned'), run('not-started')], ({ signal }) => abortable(signal, entered));
  await h.engine.start('owned'); await entered.promise; await h.engine.close();
  assert.equal(h.engine.get('owned').status, 'cancelled'); assert.equal(h.engine.get('not-started').status, 'queued'); assert.equal(h.engine.activeCount, 0);
  await assert.rejects(h.engine.start('not-started'), /ENGINE_CLOSED/);
});

test('engine interoperates with strict StudioStore schemas and immutable published snapshots', async t => {
  const { StudioStore, domainSpec } = await import('../store.js');
  let aggregate = copy(domainSpec.global.initial);
  const domain = { global: { get: () => aggregate, set: async value => { aggregate = copy(value); } } };
  // StudioStore owns its initial aggregate shape and detached read API.
  const store = new StudioStore(domain);
  const sample = run('strict-fixture');
  const teamDraft = await store.saveTeam({ expectedRevision: 0, team: sample.snapshot.team });
  const teamRevision = await store.publishTeam({ id: teamDraft.id, expectedRevision: 1 });
  const flowDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: sample.snapshot.workflow });
  const flowRevision = await store.publishWorkflow({ id: flowDraft.id, expectedRevision: 1 });
  const { id: _id, revision: _revision, status: _status, activeRunId: _active, history: _history, createdAt: _created, updatedAt: _updated, ...payload } = sample.snapshot.item;
  const item = await store.saveItem({ expectedRevision: 0, item: { ...payload, teamRevisionId: teamRevision.id, workflowRevisionId: flowRevision.id } });
  const admitted = await store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot: { team: teamRevision.team, workflow: flowRevision.workflow, item }, inputHash: digest('strict input') });
  const changed = new Set(); const done = deferred();
  const engine = new WorkflowEngine({ store, executeNode: async () => ({ output: { result: 42 }, artifacts: [{ type: 'report', title: 'Evidence', content: 'Verified 42', author: 'analyst' }] }), onChange: value => { changed.add(value.status); if (terminal(value.status)) done.resolve(value); } });
  t.after(() => engine.close()); await engine.start(admitted.id);
  const result = await Promise.race([done.promise, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Strict store integration timeout')), 3000); timer.unref(); })]);
  assert.equal(result.status, 'succeeded'); assert.equal(store.get('items', item.id).status, 'review'); assert.equal(store.listArtifacts(admitted.id).length, 1); assert.equal(changed.has('running'), true);
});
