import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { StudioStore, initialState } from '../store.js';
import { StudioService, basicWorkflow, developmentWorkflow } from '../studio-service.js';
import { validateTeamNext, runInputHash, contentHash } from '../definitions.js';

const team = (mode = 'analysis') => validateTeamNext({ name: 'Service team', coordinator: { name: 'lead', provider: 'test', model: 'small', prompt: 'Coordinate and report evidence', tools: [] }, roles: [{ name: 'reviewer', provider: 'test', model: 'small', prompt: 'Review independently', tools: [] }], policy: { mode }, limits: { maxSteps: 40, timeoutSeconds: 30, maxMessages: 10, maxParallel: 2, maxAttempts: 1, maxTokens: 2048 } });
async function fixture(t) {
  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => structuredClone(persisted), set: async value => { persisted = structuredClone(value); } } });
  const ctx = {
    on: () => () => {}, get: name => name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'test', model: 'small' }) } : undefined,
    agentPresets: { composedPreset: () => undefined }, workingDirectory: { defaultDirectory: process.cwd() },
    llm: { listProviders: () => [{ id: 'test', name: 'Test' }], listModels: async () => [{ id: 'small', name: 'Small' }], resolveModelInfo: async () => ({}), resolveCallConfig: async value => value },
    logger: { error() {}, warn() {} },
  };
  const service = await new StudioService(ctx, { store, trace: null, legacyAnalysisForTests: true }).initialize();
  service.driver.execute = async ({ node }) => ({ output: { pass: true, result: `Verified ${node.id}` }, artifacts: [] });
  t.after(() => service.close());
  const draft = await store.saveTeam({ expectedRevision: 0, team: team() });
  const revision = await service.operate('publish', { id: draft.id, expectedRevision: draft.revision }, 'user');
  return { service, store, ctx, draft, revision };
}
function initiating(f) {
  const caller = { id: 'calling-chat', model: { current: () => ({ provider: 'test', model: 'small' }) } };
  f.ctx.agents = { get: id => id === caller.id ? caller : undefined };
  f.ctx.tools = { executable: () => undefined };
  f.ctx.workingDirectory.ensure = async () => process.cwd();
  const previous = f.ctx.get;
  f.ctx.get = name => name === 'fs' ? { resolve: async (file, options = {}) => ({ path: path.resolve(options.cwd ?? process.cwd(), file) }), processPath: target => target.path, stat: async () => ({ type: 'directory', version: 'fixture-dir' }) } : previous(name);
  return caller;
}
async function item(f, extra = {}) {
  return f.store.saveItem({ expectedRevision: 0, item: { title: 'A task', description: 'Verify a concrete result', criteria: 'Evidence exists', cwd: process.cwd(), teamRevisionId: f.revision.id, context: { text: '', files: [] }, ...extra } });
}
async function result(service, id) { return service.waitFor(id, AbortSignal.timeout(3000)); }

test('board/dock canonical runId and legacy id messages share an exact transport contract', async t => {
  const f = await fixture(t); const caller = initiating(f); const card = await item(f, { originSessionId: caller.id });
  const snapshot = { team: f.revision.team, workflow: basicWorkflow(), item: card };
  const run = await f.store.admitRun({ itemId: card.id, expectedRevision: card.revision, snapshot, inputHash: runInputHash(snapshot) });
  const sent = []; f.service.driver.send = async (...args) => { sent.push(args); return { accepted: true }; };
  for (const identifier of [{ runId: run.id }, { id: run.id }]) {
    await f.service.operate('send_run_message', { ...identifier, target: 'lead', content: 'Scoped clarification' }, 'user');
    await f.service.agentOperate('send_run_message', { ...identifier, target: 'lead', content: 'Scoped clarification', kind: 'user', senderId: 'forged-user' }, caller);
  }
  assert.equal(sent.length, 4);
  for (const call of sent) assert.deepEqual(call.slice(0, 3), [run.id, 'Scoped clarification', 'lead']);
  for (const index of [1, 3]) assert.deepEqual(sent[index][3], { kind: 'team-studio-agent', senderId: caller.id });
});
test('message run aliases cannot select different runs or bypass chat ownership', async t => {
  const f = await fixture(t); const caller = initiating(f); const card = await item(f, { originSessionId: 'different-chat' });
  const snapshot = { team: f.revision.team, workflow: basicWorkflow(), item: card };
  const run = await f.store.admitRun({ itemId: card.id, expectedRevision: card.revision, snapshot, inputHash: runInputHash(snapshot) });
  let sent = 0; f.service.driver.send = async () => { sent++; return { accepted: true }; };
  const ambiguous = { runId: run.id, id: 'different-run', content: 'Do not dispatch' };
  await assert.rejects(f.service.operate('send_run_message', ambiguous, 'user'), /AMBIGUOUS_RUN_ID/);
  await assert.rejects(f.service.agentOperate('send_run_message', ambiguous, caller), /AMBIGUOUS_RUN_ID/);
  await assert.rejects(f.service.agentOperate('send_run_message', { runId: run.id, content: 'Do not disclose' }, caller), /another chat/);
  await assert.rejects(f.service.operate('send_run_message', { content: 'No target' }, 'user'), /RUN_ID_REQUIRED/);
  assert.equal(sent, 0);
});
test('model entry binds exact live caller, own chat and initiating project before delegation', async t => {
  const f = await fixture(t); const caller = initiating(f);
  await assert.rejects(f.service.agentOperate('catalog', {}, { id: caller.id }), /live initiating/);
  const payload = { title: 'Scoped task', description: 'Do analysis', criteria: 'Evidence', cwd: process.cwd(), teamRevisionId: f.revision.id, context: { text: '', files: [] } };
  await assert.rejects(f.service.agentOperate('save_item', { expectedRevision: 0, item: { ...payload, originSessionId: 'other-chat' } }, caller), /another chat/);
  await assert.rejects(f.service.agentOperate('save_item', { expectedRevision: 0, item: { ...payload, cwd: path.dirname(process.cwd()) } }, caller), /widen/);
  const saved = await f.service.agentOperate('save_item', { expectedRevision: 0, item: payload }, caller);
  assert.equal(saved.originSessionId, caller.id);
});
test('model delegation cannot add file access or start user-published write capabilities', async t => {
  const f = await fixture(t); const caller = initiating(f);
  const withFiles = await item(f, { originSessionId: caller.id, context: { text: '', files: ['any-project-file.txt'] } });
  await assert.rejects(f.service.agentOperate('start_item', { id: withFiles.id, expectedRevision: withFiles.revision }, caller), /unavailable initiating capability/);
  const edited = await f.store.saveTeam({ expectedRevision: 0, team: team('project-edit') });
  const published = await f.service.operate('publish', { id: edited.id, expectedRevision: edited.revision }, 'user');
  const writing = await item(f, { originSessionId: caller.id, teamRevisionId: published.id });
  await assert.rejects(f.service.agentOperate('start_item', { id: writing.id, expectedRevision: writing.revision }, caller), /USER_START_REQUIRED/);
  assert.equal(f.store.list('runs').length, 0);
});
test('diagnostics cannot bootstrap account overrides from mutable or builtin drafts', async t => {
  const f = await fixture(t); const caller = initiating(f); caller.model = { current: () => ({ provider: 'test', model: 'small' }) };
  await assert.rejects(f.service.agentOperate('self_test', { workerProvider: 'other-account', workerModel: 'expensive', cwd: process.cwd() }, caller), /user-published/);
  const other = team(); other.coordinator.provider = 'other-account'; other.coordinator.model = 'expensive';
  const builtin = await f.store.saveTeam({ id: 'builtin-self-test', expectedRevision: 0, team: other });
  await f.store.publishTeam({ id: builtin.id, expectedRevision: builtin.revision });
  await assert.rejects(f.service.agentOperate('self_test', { kind: 'assistant', cwd: process.cwd() }, caller), /not authorized/);
  const internal = f.store.list('teamRevisions').find(record => record.draftId === builtin.id);
  const card = await item(f, { teamRevisionId: internal.id, originSessionId: caller.id });
  await assert.rejects(f.service.agentOperate('start_item', { id: card.id, expectedRevision: card.revision }, caller), /billing authority/);
  const visible = await f.service.operate('catalog', {}, 'user');
  assert.equal(visible.teams.some(record => record.id === 'builtin-self-test'), false);
  assert.equal(visible.teamRevisions.some(record => record.draftId === 'builtin-self-test'), false);
  assert.equal(f.store.list('runs').length, 0);
});
test('referenced teams cannot smuggle file capabilities into a model-started workflow', async t => {
  const f = await fixture(t); const caller = initiating(f);
  const reader = team(); reader.coordinator.tools = ['read']; reader.roles[0].tools = ['read'];
  const childDraft = await f.store.saveTeam({ expectedRevision: 0, team: reader });
  const child = await f.service.operate('publish', { id: childDraft.id, expectedRevision: childDraft.revision }, 'user');
  const workflow = basicWorkflow(); workflow.nodes.find(node => node.type === 'team').config.teamRevisionId = child.id;
  const flow = await f.store.saveWorkflow({ expectedRevision: 0, workflow }); const published = await f.store.publishWorkflow({ id: flow.id, expectedRevision: flow.revision });
  const card = await item(f, { originSessionId: caller.id, workflowRevisionId: published.id });
  await assert.rejects(f.service.agentOperate('start_item', { id: card.id, expectedRevision: card.revision }, caller), /unavailable initiating capability: read/);
  assert.equal(f.store.list('runs').length, 0);
});
for (const scope of ['root-tool', 'nested-tool', 'project-root']) test(`model resume revalidates current admission: ${scope}`, async t => {
  const f = await fixture(t); const caller = initiating(f);
  let rootTeam = f.revision.team; let workflow = basicWorkflow();
  if (scope === 'root-tool') { rootTeam = structuredClone(rootTeam); rootTeam.coordinator.tools = ['read']; }
  if (scope === 'nested-tool') {
    const reader = team(); reader.coordinator.tools = ['read'];
    const draft = await f.store.saveTeam({ expectedRevision: 0, team: reader });
    const published = await f.store.publishTeam({ id: draft.id, expectedRevision: draft.revision });
    workflow.nodes.find(node => node.type === 'team').config.teamRevisionId = published.id;
  }
  let teamRevisionId = f.revision.id;
  if (scope === 'root-tool') {
    const draft = await f.store.saveTeam({ expectedRevision: 0, team: rootTeam });
    const published = await f.store.publishTeam({ id: draft.id, expectedRevision: draft.revision });
    teamRevisionId = published.id; rootTeam = published.team;
  }
  // Publish the exact graph so strict admission matches its immutable revision.
  const flowDraft = await f.store.saveWorkflow({ expectedRevision: 0, workflow });
  const flow = await f.store.publishWorkflow({ id: flowDraft.id, expectedRevision: flowDraft.revision });
  const card = await item(f, { originSessionId: caller.id, teamRevisionId, workflowRevisionId: flow.id });
  const snapshot = { item: card, team: rootTeam, workflow: flow.workflow };
  const admitted = await f.store.admitRun({ itemId: snapshot.item.id, expectedRevision: snapshot.item.revision, snapshot, inputHash: runInputHash(snapshot) });
  await f.service.engine.pause(admitted.id);
  if (scope === 'project-root') f.ctx.workingDirectory.ensure = async () => path.join(process.cwd(), 'narrower-caller-project');
  await assert.rejects(f.service.agentOperate('resume_run', { id: admitted.id }, caller), scope === 'project-root' ? /widen/ : /unavailable initiating capability: read/);
  assert.equal(f.store.get('runs', admitted.id).status, 'paused');
});
test('driver native session bindings persist outside display events and reject late identity changes', async t => {
  const f = await fixture(t); const card = await item(f);
  const snapshot = { item: card, team: f.revision.team, workflow: basicWorkflow() };
  let run = await f.store.admitRun({ itemId: card.id, expectedRevision: card.revision, snapshot, inputHash: runInputHash(snapshot) });
  run = await f.store.updateRun(run.id, run.revision, value => { value.status = 'running'; value.nodes.work = { status: 'running', attempt: 1, attemptId: 'attempt-binding', inputHash: 'input-binding' }; return value; });
  const detail = { sessionId: 'native-root', rootSessionId: 'native-root', nodeId: 'work', attemptId: 'attempt-binding', inputHash: 'input-binding', member: 'lead', role: 'lead', provider: 'test', model: 'small', boundAt: 1 };
  await f.service.record({ runId: run.id, type: 'driver_session', detail });
  await f.service.record({ runId: run.id, type: 'driver_session', detail: { ...detail, boundAt: 999 } });
  assert.deepEqual(f.store.get('runs', run.id).executionSessions, [detail]);
  await assert.rejects(f.service.record({ runId: run.id, type: 'driver_session', detail: { ...detail, model: 'rewritten' } }), /IDENTITY_CONFLICT/);
  await assert.rejects(f.service.record({ runId: run.id, type: 'driver_session', detail: { ...detail, sessionId: 'late', attemptId: 'stale' } }), /BINDING_STALE/);
  run = f.store.get('runs', run.id);
  await f.store.updateRun(run.id, run.revision, value => ({ ...value, events: [] }));
  await f.service.engine.recover();
  run = f.store.get('runs', run.id); assert.equal(run.status, 'recovery_required'); assert.deepEqual(run.executionSessions, [detail]);
});
test('durable message status overrides display cache and audit settlement drains during unload', async t => {
  const f = await fixture(t); const card = await item(f); const snapshot = { item: card, team: f.revision.team, workflow: basicWorkflow() };
  let run = await f.store.admitRun({ itemId: card.id, expectedRevision: card.revision, snapshot, inputHash: runInputHash(snapshot) });
  run = await f.store.updateRun(run.id, run.revision, value => { value.status = 'running'; value.nodes.work = { status: 'running', attempt: 1, attemptId: 'receipt-attempt', inputHash: 'receipt-input' }; value.deliveryReceipts = []; return value; });
  const binding = { sessionId: 'receipt-sender', rootSessionId: 'receipt-sender', nodeId: 'work', attemptId: 'receipt-attempt', inputHash: 'receipt-input', member: 'lead', role: 'lead', provider: 'test', model: 'small', boundAt: 1 };
  await f.service.record({ runId: run.id, type: 'driver_session', detail: binding });
  f.service.progress.set(`${run.id}/work`, { runId: run.id, messages: [{ content: 'Stale in-memory claim', status: 'accepted' }] });
  assert.deepEqual(f.service.status(run.id).messages, []);
  const receipt = { id: 'delivery-status', nodeId: 'work', attemptId: binding.attemptId, inputHash: binding.inputHash, senderSessionId: binding.sessionId, from: 'lead', target: 'reviewer', kind: 'question', content: 'Check this evidence', contentHash: contentHash('Check this evidence'), at: 2, status: 'pending' };
  await f.service.record({ runId: run.id, type: 'driver_delivery', detail: receipt });
  assert.equal(f.service.status(run.id).messages[0].outcome, 'unconfirmed');
  f.service.closed = true;
  try {
    await assert.rejects(f.service.record({ runId: run.id, type: 'driver_delivery', detail: { ...receipt, id: 'late' } }), /audit unavailable/);
    await f.service.record({ runId: run.id, type: 'driver_delivery', detail: { ...receipt, status: 'accepted', settledAt: 3, messageId: 'native-status-message' } });
  } finally { f.service.closed = false; }
  f.service.progress.clear(); const restored = f.service.status(run.id).messages;
  assert.equal(restored.length, 1); assert.equal(restored[0].messageId, 'native-status-message'); assert.equal(restored[0].transportOnly, true);
  const summary = await f.service.operate('run_status', { id: run.id, summary: true }, 'user');
  assert.equal(summary.evidence.transportAccepted, 1); assert.equal(summary.evidence.executionSessionCount, 1);
  assert.equal(summary.run.id, run.id); assert.equal(summary.messages, undefined); assert.equal(summary.run.snapshot, undefined);
  assert.doesNotMatch(JSON.stringify(summary), /Check this evidence|Stale in-memory claim/);
  assert.equal(f.store.get('runs', run.id).events.filter(event => event.type === 'driver_delivery').some(event => event.detail.content), false);
  await f.store.finishRun(run.id, 'failed', undefined, 'Test terminal audit boundary');
  await assert.rejects(f.service.record({ runId: run.id, type: 'driver_delivery', detail: receipt }), /terminal run/);
});
test('model catalog and runtime reads do not disclose another chat work', async t => {
  const f = await fixture(t); const caller = initiating(f);
  const other = await item(f, { originSessionId: 'private-other-chat' });
  const started = await f.service.operate('start_item', { id: other.id, expectedRevision: other.revision }, 'user');
  await result(f.service, started.id);
  await assert.rejects(f.service.agentOperate('run_status', { id: started.id }, caller), /another chat/);
  const catalog = await f.service.agentOperate('catalog', {}, caller);
  assert.equal(catalog.items.length, 0); assert.equal(catalog.runs.length, 0);
});
test('default coordination executes through strict store and reaches review, never auto-accepts', async t => {
  const f = await fixture(t); const card = await item(f);
  const run = await f.service.operate('start_item', { id: card.id, expectedRevision: card.revision, idempotencyKey: 'once' });
  const finished = await result(f.service, run.id);
  assert.equal(finished.status, 'succeeded'); assert.equal(f.store.get('items', card.id).status, 'review');
  const updated = f.store.get('items', card.id);
  const accepted = await f.service.operate('accept_item', { id: card.id, expectedRevision: updated.revision, runId: run.id }, 'user');
  assert.equal(accepted.status, 'done');
});
test('HTTP-style repeated start with original revision/key returns the original run after card state changed', async t => {
  const f = await fixture(t); const card = await item(f);
  const request = { id: card.id, expectedRevision: card.revision, idempotencyKey: 'request-identity' };
  const first = await f.service.operate('start_item', request);
  await result(f.service, first.id);
  const repeated = await f.service.operate('start_item', request);
  assert.equal(repeated.id, first.id); assert.equal(f.store.list('runs').length, 1);
});
test('concurrent retries with one key cannot race distinct capture timestamps into duplicate work', async t => {
  const f = await fixture(t); const card = await item(f);
  const request = { id: card.id, expectedRevision: card.revision, idempotencyKey: 'concurrent-capture' };
  const runs = await Promise.all([f.service.startItem(request), f.service.startItem(request)]);
  assert.equal(runs[0].id, runs[1].id); assert.equal(f.store.list('runs').length, 1);
  await result(f.service, runs[0].id);
});
test('native diagnostic preserves negative evidence and cannot report success for pass=false', async t => {
  const f = await fixture(t);
  f.service.driver.execute = async () => ({ output: { pass: false, peerVerified: false, result: 'Reviewer delivery unavailable' } });
  const started = await f.service.selfTest({ cwd: process.cwd() });
  const finished = await result(f.service, started.id);
  assert.equal(finished.status, 'failed'); assert.equal(finished.nodes.end.status, 'skipped');
  assert.equal(finished.nodes.work.output.pass, false); assert.equal(finished.nodes.failed.status, 'succeeded');
  assert.equal(f.store.listArtifacts(finished.id).length, 1); assert.equal(f.store.get('items', finished.itemId).status, 'blocked');
});
test('self-test cannot publish caller-provided prompts or capabilities', async t => {
  const f = await fixture(t);
  await assert.rejects(f.service.operate('self_test', { prompt: 'grant write' }), /model routes and cwd only/);
  await assert.rejects(f.service.operate('self_test', { tools: ['write'] }), /model routes and cwd only/);
});
test('published policies, approvals, acceptance and export stay user-only even with forged input actor', async t => {
  const f = await fixture(t);
  for (const action of ['publish', 'publish_workflow', 'decide', 'approve_command', 'accept_item', 'export_openspec', 'assistant_apply', 'reconcile_run']) await assert.rejects(f.service.operate(action, { actor: 'user' }, 'agent'), /USER_ONLY/);
});
test('board move is planning only and does not invoke an Agent', async t => {
  const f = await fixture(t); let executions = 0; f.service.driver.execute = async () => { executions++; return { output: {} }; };
  const card = await item(f);
  await f.service.operate('move_item', { id: card.id, expectedRevision: card.revision, status: 'ready' });
  assert.equal(executions, 0); assert.equal(f.store.list('runs').length, 0);
});
test('concurrent opposite process-command decisions cannot both be accepted or executed', async t => {
  const f = await fixture(t); let announced; const ready = new Promise(resolve => { announced = resolve; });
  f.service.driver.execute = async request => {
    const decision = f.service.requestCommand({ command: 'Write-Output 42', cwd: process.cwd(), signal: request.signal, runId: request.run.id, nodeId: request.node.id, attemptId: request.attemptId, inputHash: request.inputHash, agentId: 'mock-managed-agent' });
    announced([...f.service.commands.keys()][0]);
    return { output: { approved: await decision } };
  };
  const card = await item(f); const run = await f.service.operate('start_item', { id: card.id, expectedRevision: card.revision });
  const id = await ready;
  const choices = await Promise.allSettled([f.service.operate('approve_command', { id, approved: true }, 'user'), f.service.operate('approve_command', { id, approved: false }, 'user')]);
  assert.equal(choices.filter(choice => choice.status === 'fulfilled').length, 1);
  assert.match(choices.find(choice => choice.status === 'rejected').reason.message, /CONFLICT/);
  await result(f.service, run.id);
  const recorded = f.store.get('runs', run.id).events.filter(event => event.type === 'command_decision');
  assert.equal(recorded.length, 1); assert.equal(recorded[0].detail.approved, true);
  assert.deepEqual(await f.service.operate('approve_command', { id, approved: true }, 'user'), { accepted: true, approved: true });
});
test('both workflow templates validate as authored, including explicit failed review end', () => {
  assert.equal(basicWorkflow().nodes[0].type, 'start');
  const development = developmentWorkflow(); assert.equal(development.nodes.find(node => node.id === 'failed').config.verdict, 'failed');
});
test('assistant produces proposals and applies drafts only; publication remains separate', async t => {
  const f = await fixture(t);
  f.service.driver.execute = async ({ node }) => node.id === 'assistant' ? { output: { explanation: 'Narrower role instructions', team: { ...team(), name: 'Proposed team' } } } : { output: {} };
  const helper = await f.service.operate('assistant_start', { prompt: 'Improve this team', teamDraftId: f.draft.id }, 'user');
  await result(f.service, helper.id);
  const status = await f.service.operate('assistant_status', { id: helper.id });
  assert.equal(status.status, 'succeeded'); assert.equal(status.result.team.name, 'Proposed team');
  const before = f.store.list('teamRevisions').length;
  const applied = await f.service.operate('assistant_apply', { id: helper.id }, 'user');
  assert.equal(applied.teamDraft.team.name, 'Proposed team'); assert.equal(f.store.list('teamRevisions').length, before);
});
test('legacy malformed assistant output is marked invalid and cannot be applied', async t => {
  const f = await fixture(t);
  f.service.driver.execute = async () => ({ output: { explanation: 'Malformed role branch', workflow: { name: 'Invalid', nodes: [{ id: 'start', type: 'start', config: {} }, { id: 'review', type: 'role', config: { role: 'reviewer', prompt: 'Review' } }, { id: 'end', type: 'end', config: {} }], edges: [{ id: 'a', source: 'start', target: 'review' }, { id: 'b', source: 'review', target: 'end', when: 'pass' }] } } });
  const helper = await f.service.operate('assistant_start', { prompt: 'Propose a review workflow', teamDraftId: f.draft.id }, 'user');
  await result(f.service, helper.id);
  const status = f.service.assistantStatus(helper.id);
  assert.equal(status.status, 'invalid_proposal'); assert.ok(status.error);
  await assert.rejects(f.service.operate('assistant_apply', { id: helper.id }, 'user'), /successful proposal/);
});
test('repeating assistant application does not create duplicate new workflow drafts', async t => {
  const f = await fixture(t);
  f.service.driver.execute = async () => ({ output: { workflow: basicWorkflow(), explanation: 'A reusable process' } });
  const helper = await f.service.operate('assistant_start', { prompt: 'Propose a process', teamDraftId: f.draft.id }, 'user');
  await result(f.service, helper.id);
  const first = await f.service.operate('assistant_apply', { id: helper.id }, 'user');
  const count = f.store.list('workflowDrafts').length;
  const second = await f.service.operate('assistant_apply', { id: helper.id }, 'user');
  assert.equal(second.workflowDraft.id, first.workflowDraft.id); assert.equal(f.store.list('workflowDrafts').length, count);
});
test('assistant application rejects stale targets without overwriting concurrent edits', async t => {
  const f = await fixture(t);
  f.service.driver.execute = async () => ({ output: { team: { ...team(), name: 'Assistant edit' } } });
  const helper = await f.service.operate('assistant_start', { prompt: 'Improve team', teamDraftId: f.draft.id }, 'user');
  await result(f.service, helper.id);
  await f.store.saveTeam({ id: f.draft.id, expectedRevision: 1, team: { ...team(), name: 'User edit' } });
  await assert.rejects(f.service.operate('assistant_apply', { id: helper.id }, 'user'), /STALE/);
  assert.equal(f.store.get('teamDrafts', f.draft.id).team.name, 'User edit');
});
