import test from 'node:test';
import assert from 'node:assert/strict';
import { StudioStore, initialState } from '../store.js';
import { StudioService, basicWorkflow } from '../studio-service.js';
import { runInputHash, contentHash } from '../definitions.js';

const backend = { id: 'agent-teams-studio-v1', version: 1 };
const team = mode => ({ name: 'Native service fixture', coordinator: { name: 'lead', provider: 'fixture', model: 'fixed', prompt: 'Coordinate fixture', tools: [] }, roles: [{ name: 'analyst', provider: 'fixture', model: 'fixed', prompt: 'Analyse fixture', tools: [] }], policy: { mode }, limits: { maxSteps: 40, timeoutSeconds: 30, maxMessages: 10, maxParallel: 2, maxAttempts: 1, maxTokens: 2048, maxTotalTokens: 50000 } });
const plan = request => ({ kind: 'team-plan', planHash: 'a'.repeat(64), planRevision: 1, plan: { version: 1, members: [], tasks: [] }, binding: { version: 1, runId: request.run.id, nodeId: request.node.id, attemptId: request.attemptId, inputHash: request.inputHash, teamRevisionId: request.run.snapshot.item.teamRevisionId, workflowRevisionId: request.run.snapshot.item.workflowRevisionId ?? 'builtin-analysis-v1', projectRoot: request.run.snapshot.contextManifest.projectRoot, ownerId: request.run.snapshot.item.originSessionId ?? 'local-profile-owner', generation: 'fixture-generation' } });
async function fixture(t, options = {}) {
  let persisted = initialState(); let failWrite = false, loseNativeAck = false, writes = 0;
  const domain = { global: { get: () => structuredClone(persisted), set: async value => {
    writes++;
    if (failWrite) throw Object.assign(Error('Unknown storage write'), { code: 'unknown-state' });
    persisted = structuredClone(value);
    if (loseNativeAck && Object.values(value.tables.runs).some(run => run.nativeAdmissions?.length)) { loseNativeAck = false; throw Error('Native admission committed but ACK lost'); }
  } } };
  const store = new StudioStore(domain); const calls = []; const legacyCalls = []; const effects = [];
  const hooks = new Map();
  const ctx = { root: {}, on: (name, handler) => { if (!hooks.has(name)) hooks.set(name, new Set()); hooks.get(name).add(handler); return () => hooks.get(name).delete(handler); }, get: () => undefined, agentPresets: { composedPreset: () => undefined }, workingDirectory: { defaultDirectory: process.cwd() }, llm: { listProviders: () => [{ id: 'fixture' }], listModels: async () => [{ id: 'fixed' }], resolveModelInfo: async () => ({}), resolveCallConfig: async value => value }, logger: { warn() {}, error() {} } };
  const native = { executions: new Map(), initializations: 0, async initialize() { this.initializations++; return this; }, async execute(request) {
    calls.push(request); this.executions.set(request.attemptId, { run: request.run });
    try { const decision = await request.waitForInput(plan(request)); effects.push(decision); return { output: { pass: true, result: 'native' } }; }
    finally { this.executions.delete(request.attemptId); }
  }, async send(...args) { return { args }; }, async close() {} };
  const service = await new StudioService(ctx, { store, trace: null, nativeDriver: options.useFactory ? null : native,
    ...(options.useFactory ? { nativeDriverFactory: (_ctx, callbacks) => { native.callbacks = callbacks; return native; } } : {}), ...options }).initialize();
  service.driver.execute = async request => { legacyCalls.push(request); return { output: { pass: true, result: 'legacy' } }; };
  t.after(() => service.close());
  const definition = team(options.mode ?? 'analysis'); if (options.noBudget) delete definition.limits.maxTotalTokens;
  const draft = await store.saveTeam({ expectedRevision: 0, team: definition });
  const published = await service.operate('publish', { id: draft.id, expectedRevision: draft.revision }, 'user');
  const flowDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: basicWorkflow() });
  const flow = await store.publishWorkflow({ id: flowDraft.id, expectedRevision: flowDraft.revision });
  const item = extra => store.saveItem({ expectedRevision: 0, item: { title: 'Fixture task', description: 'Analyse selected input', criteria: 'Evidence', cwd: process.cwd(), teamRevisionId: published.id, workflowRevisionId: flow.id, context: { text: '', files: [] }, ...extra } });
  const wait = (id, predicate) => new Promise((resolve, reject) => { const unsubscribe = service.subscribe(() => check()); const timer = setTimeout(() => { unsubscribe(); reject(Error('Wait timeout: ' + JSON.stringify(store.get('runs', id)))); }, 2000); function check() { const run = store.get('runs', id); if (predicate(run)) { clearTimeout(timer); unsubscribe(); resolve(run); } } check(); });
  const decide = run => service.operate('decide', { runId: run.id, nodeId: 'work', attemptId: run.nodes.work.attemptId, inputHash: run.nodes.work.inputHash, planHash: run.nodes.work.waitingInput.planHash, planRevision: run.nodes.work.waitingInput.planRevision, approved: true }, 'user');
  return { ctx, service, store, native, calls, legacyCalls, effects, draft, published, flow, item, wait, decide, hooks,
    failWrites() { failWrite = true; }, loseNativeAck() { loseNativeAck = true; }, durable: () => structuredClone(persisted), writes: () => writes };

}

test('new analysis snapshot pins native backend before hashing and team node waits for existing user decide', async t => {
  const f = await fixture(t); const item = await f.item();
  const started = await f.service.startItem({ id: item.id, expectedRevision: item.revision });
  assert.deepEqual(started.snapshot.executionBackend, backend);
  assert.equal(started.inputHash, runInputHash(started.snapshot));
  const waiting = await f.wait(started.id, run => run.status === 'waiting_input');
  assert.equal(f.calls.length, 1); assert.equal(f.legacyCalls.length, 0); assert.equal(f.effects.length, 0);
  await assert.rejects(f.service.operate('decide', { ...waiting.nodes.work, runId: waiting.id, nodeId: 'work', approved: true, actor: 'user' }, 'agent'), /USER_ONLY/);
  await f.decide(waiting); const done = await f.wait(started.id, run => run.status === 'succeeded');
  assert.equal(done.nodes.work.output.result, 'native'); assert.equal(f.effects.length, 1);
  assert.equal(f.store.get('items', item.id).status, 'review');
});

test('simultaneous different WorkItems cannot admit two native root families', async t => {
  const f = await fixture(t); const a = await f.item(); const b = await f.item();
  const results = await Promise.allSettled([a, b].map(item => f.service.startItem({ id: item.id, expectedRevision: item.revision })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /NATIVE_HOST_RUN_ACTIVE/);
  assert.equal(f.store.list('runs').length, 1);
});

test('same native root workflow cannot execute parallel managed team scopes', async t => {
  const f = await fixture(t);
  const graph = basicWorkflow(); graph.nodes.splice(2, 0, { ...structuredClone(graph.nodes[1]), id: 'peer' }); graph.edges = [{ id: 's-w', source: 'start', target: 'work' }, { id: 's-p', source: 'start', target: 'peer' }, { id: 'w-e', source: 'work', target: 'end' }, { id: 'p-e', source: 'peer', target: 'end' }];
  const d = await f.store.saveWorkflow({ expectedRevision: 0, workflow: graph }); const r = await f.store.publishWorkflow({ id: d.id, expectedRevision: d.revision });
  const item = await f.item({ workflowRevisionId: r.id }); const started = await f.service.startItem({ id: item.id, expectedRevision: item.revision });
  const done = await f.wait(started.id, run => run.status === 'failed');
  assert.match(done.error, /NATIVE_HOST_SCOPE_ACTIVE/); assert.equal(f.calls.length, 1); assert.equal(f.effects.length, 0);
});

test('existing missing-backend run remains legacy and retains its original immutable input hash', async t => {
  const f = await fixture(t); const item = await f.item(); const snapshot = { item, team: f.published.team, workflow: f.flow.workflow };
  const run = await f.store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: runInputHash(snapshot) }); const before = contentHash(run.snapshot);
  await f.service.engine.start(run.id); const done = await f.wait(run.id, value => value.status === 'succeeded');
  assert.equal(done.snapshot.executionBackend, undefined); assert.equal(done.inputHash, run.inputHash); assert.equal(contentHash(done.snapshot), before);
  assert.equal(f.calls.length, 0); assert.equal(f.legacyCalls.length, 1);
});

test('project-edit work explicitly stays legacy while analysis has no unsupported-native fallback', async t => {
  const legacy = await fixture(t, { mode: 'project-edit' }); const item = await legacy.item(); const run = await legacy.service.startItem({ id: item.id, expectedRevision: item.revision });
  await legacy.wait(run.id, value => value.status === 'succeeded'); assert.equal(legacy.calls.length, 0); assert.equal(legacy.legacyCalls.length, 1);
  const native = await fixture(t, { nativeDriver: null, nativeDriverFactory: () => { throw Error('NATIVE_BACKEND_UNAVAILABLE: fixture'); } }); const next = await native.item();
  await assert.rejects(native.service.startItem({ id: next.id, expectedRevision: next.revision }), /NATIVE_BACKEND_UNAVAILABLE/);
  assert.equal(native.store.list('runs').length, 0); assert.equal(native.legacyCalls.length, 0);
});

test('caller JSON cannot select legacy backend or bypass the native plan decision', async t => {
  const f = await fixture(t); const item = await f.item();
  await assert.rejects(f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, executionBackend: { id: 'legacy' } }, 'user'), /BACKEND.*SERVER|BACKEND.*OWNED/);
  assert.equal(f.store.list('runs').length, 0);
});

test('changed normalized published effort requires republish instead of silently changing run plan', async t => {
  const f = await fixture(t); const item = await f.item(); f.ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'low' }], defaultEffort: 'low' } });
  await assert.rejects(f.service.startItem({ id: item.id, expectedRevision: item.revision }), /NATIVE_PUBLISHED_ROUTE_DRIFT/);
  assert.equal(f.store.list('runs').length, 0);
});

test('native idempotency returns pinned admission without choosing backend or recapturing input', async t => {
  const f = await fixture(t); const item = await f.item(); const input = { id: item.id, expectedRevision: item.revision, idempotencyKey: 'retry-key' };
  const first = await f.service.startItem(input); const second = await f.service.startItem(input);
  assert.equal(second.id, first.id); assert.deepEqual(second.snapshot.executionBackend, backend); assert.equal(second.inputHash, first.inputHash);
  assert.equal(f.store.list('runs').length, 1);
});

test('paused or recovery root family keeps its reservation until explicit cancellation', async t => {
  const f = await fixture(t); const a = await f.item(); const first = await f.service.startItem({ id: a.id, expectedRevision: a.revision });
  await f.wait(first.id, run => run.status === 'waiting_input'); await f.service.engine.pause(first.id);
  const b = await f.item(); await assert.rejects(f.service.startItem({ id: b.id, expectedRevision: b.revision }), /NATIVE_HOST_RUN_ACTIVE/);
  await f.service.engine.stop(first.id); const second = await f.service.startItem({ id: b.id, expectedRevision: b.revision });
  assert.notEqual(second.id, first.id); await f.wait(second.id, run => run.status === 'waiting_input');
});

test('native dispatch accounting records metadata only, unknown reasons and no invented message ID', async t => {
  const f = await fixture(t); const item = await f.item(); const started = await f.service.startItem({ id: item.id, expectedRevision: item.revision });
  const waiting = await f.wait(started.id, run => run.status === 'waiting_input'); const binding = plan(f.calls[0]).binding;
  await f.service.recordNativeDispatch({ binding, team: { id: 'inner-team', messages: ['private task text'] }, outcome: { outcome: 'unknown', kind: 'worker-dispatch', error: 'Lost native ACK', content: 'private task text', messageId: 'not-a-message-receipt' } });
  const status = f.service.status(waiting.id); const event = status.run.events.find(event => event.type === 'native_dispatch');
  assert.equal(status.nativeDispatch.unknownOutcomes, 1); assert.deepEqual(status.nativeDispatch.unknownReasons, ['Lost native ACK']);
  assert.equal(status.run.deliveryReceipts, undefined); assert.ok(!JSON.stringify(event).includes('private task text')); assert.ok(!JSON.stringify(event).includes('not-a-message-receipt'));
  await assert.rejects(f.service.recordNativeDispatch({ binding: { ...binding, attemptId: 'stale' }, outcome: { outcome: 'accepted' } }), /NATIVE_DISPATCH_BINDING_STALE/);
});

test('new native admission requires an explicitly published total token quota without deriving it', async t => {
  const f = await fixture(t, { noBudget: true }); const item = await f.item();
  await assert.rejects(f.service.startItem({ id: item.id, expectedRevision: item.revision }), /NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED/);
  assert.equal(f.store.list('runs').length, 0); assert.equal(f.calls.length, 0); assert.equal(f.published.team.limits.maxTotalTokens, undefined); assert.equal(f.native.initializations, 0);
});

test('overlapping canonical Host state/project roots reject before admission with unavailable metadata', async t => {
  const f = await fixture(t, { nativeStateRoot: process.cwd() }); const item = await f.item();
  await assert.rejects(f.service.startItem({ id: item.id, expectedRevision: item.revision }), /roots must not overlap/);
  assert.equal(f.store.list('runs').length, 0); assert.equal(f.service.backendMetadata().availability, 'unavailable');
});

test('an existing native driver state root is rechecked against every newly selected project', async t => {
  const f = await fixture(t); f.native.stateRoot = process.cwd(); const item = await f.item();
  await assert.rejects(f.service.startItem({ id: item.id, expectedRevision: item.revision }), /roots must not overlap/);
  assert.equal(f.store.list('runs').length, 0);
});

test('pure role workflow remains direct SDK path and skips native team capability loading', async t => {
  const f = await fixture(t, { nativeDriver: null, nativeDriverFactory: () => { throw Error('should not load a team backend for a role'); } });
  const graph = basicWorkflow(); graph.nodes[1] = { ...graph.nodes[1], type: 'role', config: { role: 'analyst', prompt: 'One direct role' } };
  const draft = await f.store.saveWorkflow({ expectedRevision: 0, workflow: graph }); const flow = await f.store.publishWorkflow({ id: draft.id, expectedRevision: draft.revision });
  const item = await f.item({ workflowRevisionId: flow.id }); const run = await f.service.startItem({ id: item.id, expectedRevision: item.revision });
  const done = await f.wait(run.id, value => value.status === 'succeeded'); assert.deepEqual(done.snapshot.executionBackend, backend); assert.equal(f.legacyCalls.length, 1);
});

test('native-pinned direct role messages follow the actual role handle, not a nonexistent inner team', async t => {
  const f = await fixture(t); const graph = basicWorkflow(); graph.nodes[1] = { ...graph.nodes[1], type: 'role', config: { role: 'analyst', prompt: 'Hold a direct role' } };
  const draft = await f.store.saveWorkflow({ expectedRevision: 0, workflow: graph }); const flow = await f.store.publishWorkflow({ id: draft.id, expectedRevision: draft.revision });
  f.service.driver.close = async () => {};
  let entered; const roleEntered = new Promise(resolve => { entered = resolve; });
  f.service.driver.execute = async request => {
    f.service.driver.executions.set('direct-role', { runId: request.run.id, run: request.run, node: request.node, closing: false, finished: false, allowTeam: false });
    entered();
    try { await new Promise((_, reject) => { if (request.signal.aborted) reject(request.signal.reason); else request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }); }); }
    finally { f.service.driver.executions.delete('direct-role'); }
  };
  const sent = []; f.service.driver.send = async (...args) => { sent.push(args); return { path: 'direct-role' }; };
  const item = await f.item({ workflowRevisionId: flow.id }); const run = await f.service.startItem({ id: item.id, expectedRevision: item.revision });
  await f.wait(run.id, value => value.nodes.work.status === 'running'); await roleEntered;
  const result = await f.service.sendRunMessage(run.id, 'Clarify', 'lead', { kind: 'user' });
  assert.deepEqual(result, { path: 'direct-role' }); assert.deepEqual(sent[0], [run.id, 'Clarify', 'lead', { kind: 'user' }]);
});

test('MCP caller cannot self-approve a native team plan through forged actor fields', async t => {
  const f = await fixture(t); const caller = { id: 'chat', model: { current: () => ({ provider: 'fixture', model: 'fixed' }) } }; f.ctx.agents = { get: id => id === caller.id ? caller : undefined };
  const item = await f.item({ originSessionId: caller.id }); const run = await f.service.startItem({ id: item.id, expectedRevision: item.revision }); const waiting = await f.wait(run.id, value => value.status === 'waiting_input');
  await assert.rejects(f.service.agentOperate('decide', { runId: waiting.id, nodeId: 'work', attemptId: waiting.nodes.work.attemptId, inputHash: waiting.nodes.work.inputHash, approved: true, actor: 'user' }, caller), /USER_ONLY/);
  assert.equal(f.effects.length, 0);
});

test('same-root subworkflow inherits native pin and can wait/decide without holding a parent managed scope', async t => {
  const f = await fixture(t); const graph = basicWorkflow(); graph.nodes[1] = { ...graph.nodes[1], type: 'subflow', config: { workflowRevisionId: f.flow.id } };
  const draft = await f.store.saveWorkflow({ expectedRevision: 0, workflow: graph }); const flow = await f.store.publishWorkflow({ id: draft.id, expectedRevision: draft.revision });
  const item = await f.item({ workflowRevisionId: flow.id }); const root = await f.service.startItem({ id: item.id, expectedRevision: item.revision });
  const child = await new Promise((resolve, reject) => {
    const check = () => { const run = f.store.list('runs').find(value => value.lineage?.rootRunId === root.id && value.status === 'waiting_input'); if (run) { clearTimeout(timer); unsubscribe(); resolve(run); } };
    const unsubscribe = f.service.subscribe(check); const timer = setTimeout(() => { unsubscribe(); reject(Error('Native child did not reach plan wait')); }, 2000); check();
  });
  assert.deepEqual(child.snapshot.executionBackend, backend); assert.equal(child.lineage.parentRunId, root.id); assert.equal(f.calls.length, 1);
  await f.decide(child); const done = await f.wait(root.id, value => value.status === 'succeeded'); assert.equal(done.nodes.work.output.childRunId, child.id);
});

test('default native factory wiring installs synchronous budget guards before optional hooks and audits peer budget before native I/O', async t => {
  const order = []; const guards = [];
  const f = await fixture(t, { useFactory: true, onNativeActor: () => { order.push(guards.length); } });
  const item = await f.item(); const run = await f.service.startItem({ id: item.id, expectedRevision: item.revision }); const waiting = await f.wait(run.id, value => value.status === 'waiting_input');
  const actor = { id: 'native-actor', ctx: { tools: { guard: fn => { guards.push(fn); return () => {}; } } } };
  f.ctx.agents = { get: id => id === actor.id ? actor : undefined };
  const metadata = { runId: waiting.id, budgetRootId: waiting.id, rootSessionId: 'native-root', nodeId: 'work', attemptId: waiting.nodes.work.attemptId, inputHash: waiting.nodes.work.inputHash, member: 'lead', limits: f.published.team.limits, signal: new AbortController().signal, deferBudgetActivation: true };
  const prepared = f.native.callbacks.onActor(actor, metadata); assert.equal(guards.length, 1); await prepared; assert.deepEqual(order, [1]);
  assert.equal(f.service.nativeBudgetOwner.snapshot().groups[0].activated, false);
  await f.native.callbacks.onAdmitted(metadata); assert.equal(f.service.nativeBudgetOwner.snapshot().groups[0].activated, true);
  await f.native.callbacks.beforeMessage(actor, metadata);
  const current = f.store.get('runs', waiting.id); assert.equal(current.budget.messages, 1); assert.ok(current.events.some(event => event.type === 'native_budget_usage'));
  let admission; f.store.commitNativeAdmission = async request => { admission = request; return { commitId: 'trusted-store-ack' }; };
  const ack = await f.native.callbacks.commitAdmission({ fixture: 'exact passthrough' }); assert.deepEqual(ack, { commitId: 'trusted-store-ack' }); assert.deepEqual(admission, { fixture: 'exact passthrough' });
  await f.service.close(); assert.match(guards[0](), /budget closed/);
});

test('real native commit-then-throw closes in-memory resources after driver cleanup without changing quarantine or consumed evidence', async t => {
  const f = await fixture(t, { useFactory: true }); const guards = [], actors = new Map();
  f.ctx.agents = { get: id => actors.get(id) };
  const actor = { id: 'quarantine-native-root', ctx: { tools: { guard: guard => { guards.push(guard); return () => {}; } } } }; actors.set(actor.id, actor);
  let finished; const pipelineFinished = new Promise(resolve => { finished = resolve; });
  const executeNative = f.service.executeNative.bind(f.service);
  f.service.executeNative = async request => { try { return await executeNative(request); } finally { finished(); } };
  const close = f.service.close.bind(f.service);
  f.service.close = async () => { try { await close(); } catch (error) {
    const describe = value => String(value?.message ?? value) + (value?.errors ?? []).map(describe).join(' ');
    assert.match(describe(error), /STORE_RECOVERY_REQUIRED/); // No fake persisted terminal state is available to engine.close.
  } };
  f.native.execute = async request => {
    f.calls.push(request); f.native.executions.set(request.attemptId, { run: request.run });
    const metadata = plan(request);
    try {
      await f.native.callbacks.onActor(actor, { runId: request.run.id, budgetRootId: request.run.id, rootSessionId: actor.id, nodeId: request.node.id, attemptId: request.attemptId, inputHash: request.inputHash, member: 'lead', limits: request.run.snapshot.team.limits, signal: request.signal, deferBudgetActivation: true });
      await request.waitForInput(metadata); await f.native.callbacks.onAdmitted({ runId: request.run.id });
      const { version: _version, ...binding } = metadata.binding;
      f.loseNativeAck();
      await f.native.callbacks.commitAdmission({ ...binding, planHash: metadata.planHash, planRevision: metadata.planRevision, grantId: 'lost-grant', expiresAt: Date.now() + 60000 });
      f.effects.push('MUST_NOT_EXECUTE'); return { output: 'forbidden' };
    } finally { f.native.executions.delete(request.attemptId); actors.delete(actor.id); }
  };
  const item = await f.item(); const started = await f.service.startItem({ id: item.id, expectedRevision: item.revision }); const waiting = await f.wait(started.id, value => value.status === 'waiting_input');
  await f.decide(waiting); await pipelineFinished;
  assert.equal(f.store.safetyStatus().quarantined, true); const writeCount = f.writes(); const durable = f.durable().tables.runs[started.id];
  assert.equal(durable.nativeAdmissions.length, 1); assert.equal(durable.nativeAdmissions[0].status, 'consumed'); assert.equal(durable.status, 'running'); assert.equal(durable.nodes.work.output, undefined);
  assert.equal(f.native.executions.size, 0); assert.deepEqual(f.effects, []);
  const resources = f.service.nativeBudgetOwner.snapshot();
  assert.equal(resources.closed, true); assert.equal(resources.activeActors, 0); assert.equal(resources.retainedActorObjects, 0); assert.deepEqual(resources.groups, []);
  assert.match(guards[0](), /budget closed/);
  const stream = [...f.hooks.get('llm/stream')][0]; let providerCalls = 0;
  const consume = async iterator => { for await (const _chunk of iterator) {} };
  await assert.rejects(consume(stream({ sessionId: actor.id, maxTokens: 2048 }, async function* () { providerCalls++; })), /NATIVE_BUDGET_ACTOR_CLOSED/);
  await consume(stream({ sessionId: 'unrelated-legacy-session' }, async function* () { providerCalls++; yield { type: 'finish', reason: { kind: 'stop' } }; }));
  assert.equal(providerCalls, 1); assert.equal(f.writes(), writeCount); assert.equal(f.store.safetyStatus().quarantined, true);
  await assert.rejects(f.service.operate('start_item', { id: item.id, expectedRevision: item.revision }, 'user'), /STORE_RECOVERY_REQUIRED/);
  assert.equal(f.durable().tables.runs[started.id].nativeAdmissions.length, 1);
});

test('quarantined storage surfaces a read-only envelope without leaking stale runs or enabling writes', async t => {
  const f = await fixture(t); f.failWrites();
  await assert.rejects(f.store.saveTeam({ id: f.draft.id, expectedRevision: f.draft.revision, team: f.published.team }), /Unknown storage write/);
  const catalog = await f.service.operate('catalog', {}, 'user'); const status = f.service.status('any-id');
  assert.equal(catalog.readOnly, true); assert.equal(status.readOnly, true); assert.equal(status.run, undefined); assert.deepEqual(catalog.runs, []);
  assert.equal(catalog.storageSafety.quarantined, true);
  await assert.rejects(f.service.operate('save_draft', { team: team('analysis'), expectedRevision: 0 }, 'user'), /STORE_RECOVERY_REQUIRED/);
});
