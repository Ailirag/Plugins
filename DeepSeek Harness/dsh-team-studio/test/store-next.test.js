import test from 'node:test';
import assert from 'node:assert/strict';
import { StudioStore, domainSpec, aggregateSchema, initialState, TABLE_LIMITS } from '../store.js';
import {
  validateTeamNext, validateWorkflow, validateItem, NODE_TYPES, contentHash, jsonClone, MAX_ARTIFACT_BYTES,
} from '../definitions.js';

const clone = value => JSON.parse(JSON.stringify(value));
const member = name => ({ name, provider: 'test-provider', model: 'test-model', prompt: `Act as ${name}`, tools: [] });
const team = extra => ({ name: 'Test team', coordinator: member('lead'), roles: [member('analyst')], limits: { maxSteps: 24, timeoutSeconds: 60, maxMessages: 24 }, ...extra });
const node = (id, type, config = {}) => ({ id, type, label: id, x: 0, y: 0, config });
const edge = (source, target, when = 'always') => ({ id: `${source}-${target}-${when}`, source, target, when });
const workflow = () => ({ name: 'Review process', nodes: [node('start', 'start'), node('analyse', 'role', { role: 'analyst', prompt: 'Analyse' }), node('end', 'end')], edges: [edge('start', 'analyse'), edge('analyse', 'end')] });

/** Native-shaped strict backend: only global.set is writable, durable before visible. */
function backend(seed = initialState()) {
  assert.match(domainSpec.name, /^[a-z][a-z0-9_]*$/);
  assert.equal(domainSpec.name, 'team_studio_next'); assert.equal(domainSpec.version, 1);
  let persisted = domainSpec.global.schema.parse(clone(seed));
  let writes = 0; let fail = null; let tableCalls = 0;
  const snapshots = [];
  const domain = {
    global: {
      get: () => clone(persisted),
      async set(candidate) {
        const value = domainSpec.global.schema.parse(clone(candidate));
        if (fail) { const error = fail; fail = null; throw error; }
        await Promise.resolve(); persisted = clone(value); writes++; snapshots.push(clone(value));
      },
    },
    table() { tableCalls++; throw new Error('No multi-record transactions supported'); },
  };
  return { domain, get persisted() { return clone(persisted); }, get writes() { return writes; }, get tableCalls() { return tableCalls; }, snapshots, failNext: error => { fail = error; } };
}
async function fixture() {
  const db = backend(); const store = new StudioStore(db.domain);
  const draft = await store.saveTeam({ expectedRevision: 0, team: team() });
  const published = await store.publishTeam({ id: draft.id, expectedRevision: draft.revision });
  const flowDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: workflow() });
  const flow = await store.publishWorkflow({ id: flowDraft.id, expectedRevision: 1 });
  const createItem = async (overrides = {}) => store.saveItem({ expectedRevision: 0, item: { title: 'A task', description: 'Perform analysis', criteria: 'Verified answer', cwd: 'C:\\project', teamRevisionId: published.id, workflowRevisionId: flow.id, context: { text: 'User context', files: [] }, ...overrides } });
  const start = async (item, key = 'request-1') => store.admitRun({ itemId: item.id, expectedRevision: item.revision, idempotencyKey: key, inputHash: 'input-hash', snapshot: { team: published.team, workflow: flow.workflow, item } });
  return { db, store, draft, published, flow, createItem, start };
}
async function completeRun(store, run) {
  const complete = await store.updateRun(run.id, run.revision, value => ({ ...value, status: 'running', nodes: Object.fromEntries(Object.entries(value.nodes).map(([id, state]) => [id, { ...state, status: 'succeeded', attempt: 1, attemptId: `${id}-attempt-1`, inputHash: 'input-hash', output: { verified: true } }])) }));
  return store.finishRun(complete.id, 'succeeded', { answer: 'Verified result' });
}

test('exports stable bounded node types and rejects unknown permissions/privilege fields', () => {
  assert.deepEqual(NODE_TYPES, ['start', 'role', 'team', 'artifact', 'condition', 'parallel', 'join', 'approval', 'subflow', 'end']);
  for (const permission of ['bash', 'shell', 'MCP', 'subagent', 'unknown']) {
    const value = team(); value.roles[0].tools = [permission]; assert.throws(() => validateTeamNext(value));
  }
  assert.throws(() => validateTeamNext(team({ policy: { mode: 'analysis', allowAll: true } })));
  assert.throws(() => validateTeamNext(team({ permissions: ['write'] })));
  const analysis = team(); analysis.roles[0].tools = ['write']; assert.throws(() => validateTeamNext(analysis), /Analysis/);
  const editing = team({ policy: { mode: 'project-edit' } }); editing.roles[0].tools = ['pwsh']; assert.throws(() => validateTeamNext(editing), /Project-edit/);
  const trusted = team({ policy: { mode: 'trusted-exec' } }); trusted.roles[0].tools = ['pwsh', 'write']; assert.equal(validateTeamNext(trusted).policy.mode, 'trusted-exec');
});
test('workflow validates graph ownership, references, DAG, unknown configs and bounded retries', () => {
  assert.equal(validateWorkflow(workflow()).nodes.length, 3);
  const cycle = workflow(); cycle.edges.push(edge('analyse', 'start')); assert.throws(() => validateWorkflow(cycle), /DAG|incoming/);
  const unknown = workflow(); unknown.edges[0].target = 'not-present'; assert.throws(() => validateWorkflow(unknown), /unknown/);
  const fields = workflow(); fields.nodes[1].config.tools = ['pwsh']; assert.throws(() => validateWorkflow(fields));
  const attempts = workflow(); attempts.nodes[1].config.maxAttempts = 6; assert.throws(() => validateWorkflow(attempts));
  const orphan = workflow(); orphan.nodes.push(node('orphan', 'end')); assert.throws(() => validateWorkflow(orphan), /reachable/);
  const oversized = workflow(); oversized.nodes = Array.from({ length: 65 }, (_, i) => node(`n${i}`, 'end')); assert.throws(() => validateWorkflow(oversized));
});
test('condition uses an upstream allowlisted field and explicit branches; no eval or prototype paths', () => {
  const value = { name: 'Branch', nodes: [node('start', 'start'), node('check', 'condition', { sourceNodeId: 'start', field: 'output.pass', operator: 'truthy' }), node('yes', 'end'), node('no', 'end')], edges: [edge('start', 'check'), edge('check', 'yes', 'pass'), edge('check', 'no', 'fail')] };
  assert.equal(validateWorkflow(value).nodes[1].config.field, 'output.pass');
  value.nodes[1].config.field = '__proto__.polluted'; assert.throws(() => validateWorkflow(value));
  value.nodes[1].config.field = 'pass'; value.nodes[1].config.sourceNodeId = 'yes'; assert.throws(() => validateWorkflow(value), /upstream/);
});
test('explicit failed end is valid but cannot be accepted as successful evidence', async () => {
  const { store, published, createItem } = await fixture();
  const failed = workflow(); failed.nodes.at(-1).config = { verdict: 'failed', message: 'Review rejected' };
  assert.equal(validateWorkflow(failed).nodes.at(-1).config.verdict, 'failed');
  const draft = await store.saveWorkflow({ expectedRevision: 0, workflow: failed });
  const revision = await store.publishWorkflow({ id: draft.id, expectedRevision: 1 });
  const item = await createItem({ workflowRevisionId: revision.id });
  const run = await store.admitRun({ itemId: item.id, expectedRevision: item.revision, inputHash: 'h', snapshot: { item, team: published.team, workflow: revision.workflow } });
  await assert.rejects(completeRun(store, run), /Failed end verdict/);
});
test('role planning/review contracts support enforced readonly and typed required artifacts', () => {
  const flow = workflow(); flow.nodes[1].config = { ...flow.nodes[1].config, readOnly: true, requiredArtifacts: ['spec', 'design', 'tasks'] };
  const parsed = validateWorkflow(flow); assert.equal(parsed.nodes[1].config.readOnly, true); assert.deepEqual(parsed.nodes[1].config.requiredArtifacts, ['spec', 'design', 'tasks']);
  flow.nodes[1].config.requiredArtifacts = ['unknown']; assert.throws(() => validateWorkflow(flow));
  flow.nodes[1].config.requiredArtifacts = Array(9).fill('report'); assert.throws(() => validateWorkflow(flow));
  flow.nodes[1].config.requiredArtifacts = ['report']; flow.nodes[1].config.readOnly = 'yes'; assert.throws(() => validateWorkflow(flow));
});
test('lossless JSON rejects cycles, functions, unsafe keys and non-finite data', () => {
  const cycle = {}; cycle.self = cycle;
  for (const value of [cycle, { x: undefined }, { x: () => true }, { x: Infinity }, { x: new Date() }, JSON.parse('{"__proto__":{}}')]) assert.throws(() => jsonClone(value));
  assert.equal(contentHash({ a: 1, b: 2 }), contentHash({ b: 2, a: 1 }));
});
test('CAS saves and immutable published revisions use path-safe physical identities', async () => {
  const { store, draft, published, db } = await fixture();
  assert.match(published.id, /^[a-zA-Z0-9_-]+$/); assert.equal(published.id, `${draft.id}-r1`);
  const before = db.writes; assert.equal((await store.publishTeam({ id: draft.id, expectedRevision: 1 })).id, published.id); assert.equal(db.writes, before);
  const changed = team(); changed.name = 'Changed'; await store.saveTeam({ id: draft.id, expectedRevision: 1, team: changed });
  assert.equal(store.get('teamRevisions', published.id).team.name, 'Test team');
  await assert.rejects(store.saveTeam({ id: draft.id, expectedRevision: 1, team: team() }), /STALE_REVISION/);
  const detached = store.get('teamRevisions', published.id); detached.team.roles[0].tools.push('pwsh'); assert.deepEqual(store.get('teamRevisions', published.id).team.roles[0].tools, []);
  await assert.rejects(store.table('teamRevisions').put(published.id, detached), /READ_ONLY_FACADE/); assert.equal(db.tableCalls, 0);
});
test('serialized groups nested changes into one aggregate commit and rolls all changes back on error', async () => {
  const db = backend(); const store = new StudioStore(db.domain);
  await store.serialized(async () => {
    await store.saveTeam({ expectedRevision: 0, team: team() });
    await store.saveWorkflow({ expectedRevision: 0, workflow: workflow() });
    assert.equal(store.list('teamDrafts').length, 1);
  });
  assert.equal(db.writes, 1);
  const before = db.persisted;
  await assert.rejects(store.serialized(async () => { await store.saveTeam({ expectedRevision: 0, team: team() }); throw new Error('abort transaction'); }), /abort transaction/);
  assert.deepEqual(db.persisted, before); assert.equal(store.list('teamDrafts').length, 1);
});
test('durable write failure leaves memory and backend unchanged and does not poison the serial queue', async () => {
  const { db, store } = await fixture(); const before = db.persisted;
  db.failNext(new Error('disk failed before write'));
  await assert.rejects(store.saveTeam({ expectedRevision: 0, team: team() }), /disk failed/);
  assert.deepEqual(db.persisted, before); assert.equal(store.list('teamDrafts').length, 1);
  await store.saveTeam({ expectedRevision: 0, team: team() }); assert.equal(store.list('teamDrafts').length, 2);
});
test('unknown backend outcomes quarantine reads and future writes rather than claim rollback certainty', async () => {
  const db = backend(); const store = new StudioStore(db.domain);
  db.failNext(Object.assign(new Error('outcome unknown'), { code: 'unknown-state' }));
  await assert.rejects(store.saveTeam({ expectedRevision: 0, team: team() }), /outcome unknown/);
  assert.throws(() => store.list('teamDrafts'), /RECOVERY_REQUIRED/);
  await assert.rejects(store.saveTeam({ expectedRevision: 0, team: team() }), /RECOVERY_REQUIRED/);
});
test('one atomic admission writes both ownership link and run; never a half-admitted snapshot', async () => {
  const { db, store, createItem, start } = await fixture(); const item = await createItem(); const writes = db.writes;
  const run = await start(item); assert.equal(db.writes, writes + 1);
  assert.equal(store.get('items', item.id).activeRunId, run.id); assert.equal(store.get('runs', run.id).snapshot.item.revision, item.revision);
  for (const snapshot of db.snapshots) {
    for (const record of Object.values(snapshot.tables.items)) if (record.activeRunId) assert.equal(snapshot.tables.runs[record.activeRunId]?.itemId, record.id);
  }
});
test('failed admission commits neither run nor WorkItem owner; retry is safe', async () => {
  const { db, store, createItem, start } = await fixture(); const item = await createItem(); const before = db.persisted;
  db.failNext(new Error('admission write failed'));
  await assert.rejects(start(item), /admission write failed/);
  assert.deepEqual(db.persisted, before); assert.equal(store.get('items', item.id).activeRunId, null); assert.equal(store.list('runs').length, 0);
  assert.equal((await start(item)).status, 'queued');
});
test('concurrent duplicate request is idempotent; same key for another request is rejected', async () => {
  const { store, createItem, start } = await fixture(); const item = await createItem();
  const values = await Promise.all([start(item), start(item)]); assert.equal(values[0].id, values[1].id); assert.equal(store.list('runs').length, 1);
  const different = await createItem(); await assert.rejects(start(different), /IDEMPOTENCY_CONFLICT/);
});
test('concurrent starts with different keys admit exactly one item owner', async () => {
  const { store, createItem, start } = await fixture(); const item = await createItem();
  const results = await Promise.allSettled([start(item, 'request-a'), start(item, 'request-b')]);
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1); assert.equal(store.list('runs').length, 1);
});
test('different items in the same origin session cannot concurrently own runs', async () => {
  const { store, createItem, start } = await fixture();
  const a = await createItem({ originSessionId: 'chat-1' }); const b = await createItem({ originSessionId: 'chat-1' });
  const results = await Promise.allSettled([start(a, 'a'), start(b, 'b')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /SESSION_HAS_ACTIVE_RUN/);
  assert.equal(store.list('runs').length, 1);
});
test('two store instances sharing one domain also share atomic admission serialization', async () => {
  const { db, store, createItem, published, flow } = await fixture(); const other = new StudioStore(db.domain); const item = await createItem();
  const request = key => ({ itemId: item.id, expectedRevision: item.revision, idempotencyKey: key, inputHash: 'h', snapshot: { item, team: published.team, workflow: flow.workflow } });
  const results = await Promise.allSettled([store.admitRun(request('one')), other.admitRun(request('two'))]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1); assert.equal(other.list('runs').length, 1);
});
test('board moves never start/cancel or forge running/review/done; live item edits are rejected', async () => {
  const { store, createItem, start } = await fixture(); const item = await createItem();
  for (const status of ['running', 'review', 'done']) await assert.rejects(store.moveItem({ id: item.id, expectedRevision: item.revision, status }), /REQUIRES_EVIDENCE/);
  const ready = await store.moveItem({ id: item.id, expectedRevision: item.revision, status: 'ready' }); assert.equal(store.list('runs').length, 0);
  const run = await start(ready); const current = store.get('items', item.id);
  await assert.rejects(store.moveItem({ id: item.id, expectedRevision: current.revision, status: 'backlog' }), /ACTIVE_RUN/);
  await assert.rejects(store.saveItem({ id: item.id, expectedRevision: current.revision, item: { title: 'Different', description: 'Changed', criteria: 'Changed', cwd: current.cwd, teamRevisionId: current.teamRevisionId } }), /ACTIVE_RUN/);
  assert.equal(store.get('items', item.id).activeRunId, run.id);
});
test('stale or forged snapshots and unavailable roles are rejected before admission', async () => {
  const { store, createItem, published, flow } = await fixture(); const item = await createItem();
  const snapshot = { team: published.team, workflow: flow.workflow, item: { ...item, title: 'forged' } };
  await assert.rejects(store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: 'h' }), /STALE_SNAPSHOT/);
  snapshot.item = item; snapshot.team = { ...published.team, policy: { mode: 'trusted-exec' } };
  await assert.rejects(store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: 'h' }), /TEAM_SNAPSHOT_MISMATCH/);
  assert.equal(store.list('runs').length, 0);
});
test('run CAS pins identity/snapshots and attempts cannot roll back or change identity at the same generation', async () => {
  const { store, createItem, start } = await fixture(); const run = await start(await createItem());
  await assert.rejects(store.updateRun(run.id, run.revision + 1, value => value), /STALE_REVISION/);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, snapshot: { ...value.snapshot, team: { ...value.snapshot.team, name: 'tampered' } } })), /IMMUTABLE/);
  const started = await store.updateRun(run.id, run.revision, value => ({ ...value, status: 'running', nodes: { ...value.nodes, analyse: { status: 'running', attempt: 1, attemptId: 'attempt-1', inputHash: 'node-hash' } } }));
  await assert.rejects(store.updateRun(started.id, started.revision, value => ({ ...value, nodes: { ...value.nodes, analyse: { ...value.nodes.analyse, attemptId: 'forged-attempt' } } })), /GENERATION/);
  await assert.rejects(store.updateRun(started.id, started.revision, async value => value), /synchronous/);
});
test('success requires persisted output and end-node evidence; technical completion is review, not done', async () => {
  const { store, createItem, start } = await fixture(); const item = await createItem(); const run = await start(item);
  await assert.rejects(store.finishRun(run.id, 'succeeded', { result: 'model said PASS' }), /unfinished|end-node/);
  const finished = await completeRun(store, run); const review = store.get('items', item.id);
  assert.equal(finished.status, 'succeeded'); assert.equal(review.status, 'review'); assert.equal(review.activeRunId, null);
  const done = await store.acceptItem({ id: item.id, expectedRevision: review.revision, runId: run.id }); assert.equal(done.status, 'done');
  await assert.rejects(store.updateRun(run.id, finished.revision, value => ({ ...value, result: 'rewrite history' })), /TERMINAL/);
});
test('acceptance rejects unrelated/older successful evidence and baseline changes', async () => {
  const { store, createItem, start } = await fixture(); const a = await createItem(); const b = await createItem();
  const runA = await start(a, 'a'); const finishedA = await completeRun(store, runA);
  const runB = await start(b, 'b'); await completeRun(store, runB);
  let current = store.get('items', a.id);
  await assert.rejects(store.acceptItem({ id: a.id, expectedRevision: current.revision, runId: runB.id }), /CURRENT_SUCCESSFUL|UNRELATED/);
  const nextRun = await start(current, 'new-attempt'); await store.finishRun(nextRun.id, 'failed', undefined, 'failed check');
  current = store.get('items', a.id); assert.equal(current.status, 'blocked');
  await assert.rejects(store.acceptItem({ id: a.id, expectedRevision: current.revision, runId: finishedA.id }), /CURRENT_SUCCESSFUL/);
});
test('late repeated completion never clears the exact owner of a newer run', async () => {
  const { store, createItem, start } = await fixture(); const item = await createItem(); const first = await start(item, 'first');
  await store.finishRun(first.id, 'cancelled'); const current = store.get('items', item.id); const second = await start(current, 'second');
  await store.finishRun(first.id, 'cancelled'); assert.equal(store.get('items', item.id).activeRunId, second.id);
  await assert.rejects(store.finishRun(first.id, 'succeeded', { fake: true }), /TERMINAL/);
});
test('artifacts bind exact attempt and input hash, compute content hash, remain immutable and bounded', async () => {
  const { store, createItem, start } = await fixture(); const run = await start(await createItem());
  const started = await store.updateRun(run.id, run.revision, value => ({ ...value, status: 'running', nodes: { ...value.nodes, analyse: { status: 'running', attempt: 1, attemptId: 'attempt-1', inputHash: 'node-hash' } } }));
  const payload = { runId: started.id, nodeId: 'analyse', attemptId: 'attempt-1', inputHash: 'node-hash', type: 'report', title: 'Report', content: 'Actual result', author: 'analyst' };
  const artifact = await store.putArtifact(payload); assert.equal(artifact.contentHash, contentHash(payload.content)); assert.equal(store.listArtifacts(run.id).length, 1);
  await assert.rejects(store.putArtifact({ ...artifact, content: 'overwritten', contentHash: contentHash('overwritten') }), /IMMUTABLE/);
  await assert.rejects(store.putArtifact({ ...payload, attemptId: 'old-attempt' }), /ATTEMPT/);
  await assert.rejects(store.putArtifact({ ...payload, content: 'я'.repeat(MAX_ARTIFACT_BYTES) }), /100 KiB|bytes/);
  await assert.rejects(store.putArtifact({ ...payload, accepted: true }), /false|Invalid/);
  const detached = store.getArtifact(artifact.id); detached.content = 'local only'; assert.equal(store.getArtifact(artifact.id).content, payload.content);
});
test('findAdmission returns authoritative original run after ownership/card revision changes, including terminal runs', async () => {
  const { store, createItem, start } = await fixture(); const item = await createItem();
  assert.equal(store.findAdmission({ itemId: item.id, expectedRevision: item.revision, idempotencyKey: 'not-yet-admitted' }), null);
  const run = await start(item, 'http-retry');
  assert.equal(store.findAdmission({ itemId: item.id, expectedRevision: item.revision, idempotencyKey: 'http-retry' }).id, run.id);
  assert.throws(() => store.findAdmission({ itemId: item.id, expectedRevision: store.get('items', item.id).revision, idempotencyKey: 'http-retry' }), /IDEMPOTENCY_CONFLICT/);
  await store.finishRun(run.id, 'cancelled');
  assert.equal(store.findAdmission({ itemId: item.id, expectedRevision: item.revision, idempotencyKey: 'http-retry' }).status, 'cancelled');
  const other = await createItem();
  assert.throws(() => store.findAdmission({ itemId: other.id, expectedRevision: other.revision, idempotencyKey: 'http-retry' }), /IDEMPOTENCY_CONFLICT/);
});
test('lineage admission pins exact live parent attempt and immutable root/depth; persisted history survives parent cancellation', async () => {
  const { db, store, createItem, start, published, flow } = await fixture();
  const root = await start(await createItem(), 'root');
  const parent = await store.updateRun(root.id, root.revision, run => ({ ...run, status: 'running', nodes: { ...run.nodes, analyse: { status: 'running', attempt: 1, attemptId: 'parent-attempt', inputHash: 'parent-input' } } }));
  const item = await createItem(); const lineage = { parentRunId: parent.id, rootRunId: parent.id, depth: 1, parentNodeId: 'analyse', parentAttemptId: 'parent-attempt', parentInputHash: 'parent-input' };
  const request = extra => ({ itemId: item.id, expectedRevision: item.revision, idempotencyKey: 'child', inputHash: 'child-input', snapshot: { item, team: published.team, workflow: flow.workflow }, lineage: { ...lineage, ...extra } });
  await assert.rejects(store.admitRun(request({ rootRunId: 'forged-root' })), /LINEAGE_ROOT/);
  await assert.rejects(store.admitRun(request({ depth: 2 })), /LINEAGE_ROOT_OR_DEPTH/);
  await assert.rejects(store.admitRun(request({ parentNodeId: 'start' })), /LINEAGE_PARENT_NOT_RUNNING/);
  await assert.rejects(store.admitRun(request({ parentAttemptId: 'stale-attempt' })), /LINEAGE_PARENT_ATTEMPT/);
  await assert.rejects(store.admitRun(request({ parentInputHash: 'stale-input' })), /LINEAGE_PARENT_ATTEMPT/);
  const child = await store.admitRun(request({})); assert.deepEqual(child.lineage, lineage);
  await assert.rejects(store.updateRun(child.id, child.revision, run => ({ ...run, lineage: { ...run.lineage, parentInputHash: 'replacement' } })), /IMMUTABLE/);
  await assert.rejects(store.updateRun(child.id, child.revision, run => { delete run.lineage; return run; }), /IMMUTABLE/);
  await assert.rejects(store.admitRun(request({ parentInputHash: 'different-retry' })), /IDEMPOTENCY_CONFLICT/);
  await store.finishRun(parent.id, 'cancelled');
  assert.deepEqual(aggregateSchema.parse(db.persisted).tables.runs[child.id].lineage, lineage);
  assert.equal(store.get('runs', child.id).status, 'queued');
});
test('lineage denies missing/nonrunning parents and policy escalation, and caps nesting at depth three', async () => {
  const { store, createItem, start, published, flow } = await fixture();
  const root = await start(await createItem(), 'root-depth');
  let parent = root;
  const startChild = async (parentRun, depth, extra = {}) => {
    const current = store.get('runs', parentRun.id);
    const running = current.status === 'queued' ? await store.updateRun(current.id, current.revision, run => ({ ...run, status: 'running', nodes: { ...run.nodes, analyse: { status: 'running', attempt: 1, attemptId: `attempt-depth-${depth}`, inputHash: `input-depth-${depth}` } } })) : current;
    const item = await createItem();
    return store.admitRun({ itemId: item.id, expectedRevision: item.revision, inputHash: 'child-hash', snapshot: { item, team: published.team, workflow: flow.workflow }, lineage: { parentRunId: running.id, rootRunId: root.id, depth, parentNodeId: 'analyse', parentAttemptId: running.nodes.analyse.attemptId, parentInputHash: running.nodes.analyse.inputHash, ...extra } });
  };
  parent = await startChild(parent, 1); parent = await startChild(parent, 2); parent = await startChild(parent, 3);
  await assert.rejects(startChild(parent, 4), /<=3|Too big|maximum|at most/);
  const badItem = await createItem();
  await assert.rejects(store.admitRun({ itemId: badItem.id, expectedRevision: badItem.revision, inputHash: 'h', snapshot: { item: badItem, team: published.team, workflow: flow.workflow }, lineage: { parentRunId: 'missing-parent', rootRunId: root.id, depth: 1, parentNodeId: 'analyse', parentAttemptId: 'a', parentInputHash: 'h' } }), /not found/);
  const trustedDraft = await store.saveTeam({ expectedRevision: 0, team: team({ policy: { mode: 'trusted-exec' } }) }); const trusted = await store.publishTeam({ id: trustedDraft.id, expectedRevision: 1 });
  const privilegedItem = await createItem({ teamRevisionId: trusted.id }); const liveRoot = store.get('runs', root.id);
  await assert.rejects(store.admitRun({ itemId: privilegedItem.id, expectedRevision: privilegedItem.revision, inputHash: 'h', snapshot: { item: privilegedItem, team: trusted.team, workflow: flow.workflow }, lineage: { parentRunId: root.id, rootRunId: root.id, depth: 1, parentNodeId: 'analyse', parentAttemptId: liveRoot.nodes.analyse.attemptId, parentInputHash: liveRoot.nodes.analyse.inputHash } }), /POLICY_ESCALATION/);
  await store.finishRun(root.id, 'cancelled');
  await assert.rejects(store.admitRun({ itemId: badItem.id, expectedRevision: badItem.revision, inputHash: 'h', snapshot: { item: badItem, team: published.team, workflow: flow.workflow }, lineage: { parentRunId: root.id, rootRunId: root.id, depth: 1, parentNodeId: 'analyse', parentAttemptId: liveRoot.nodes.analyse.attemptId, parentInputHash: liveRoot.nodes.analyse.inputHash } }), /PARENT_NOT_RUNNING/);
});
test('durable run budget survives bounded event truncation and reload without relying on usage events', async () => {
  const { db, store, createItem, start } = await fixture(); const run = await start(await createItem());
  assert.equal(run.budget, undefined);
  const metered = await store.updateRun(run.id, run.revision, value => ({ ...value, status: 'running', budget: { modelSteps: 41, messages: 7 }, events: Array.from({ length: 512 }, (_, at) => ({ type: 'node_changed', at })) }));
  const compacted = await store.updateRun(run.id, metered.revision, value => ({ ...value, events: [] }));
  assert.deepEqual(compacted.budget, { modelSteps: 41, messages: 7 });
  assert.deepEqual(db.persisted.tables.runs[run.id].budget, compacted.budget);
  const reopened = new StudioStore(backend(db.persisted).domain);
  assert.deepEqual(reopened.get('runs', run.id).budget, { modelSteps: 41, messages: 7 });
});
test('run budget counters only increase, remain bounded integers, and cannot be deleted after use', async () => {
  const { store, createItem, start } = await fixture(); const run = await start(await createItem());
  const metered = await store.updateRun(run.id, run.revision, value => ({ ...value, budget: { modelSteps: 10, messages: 4 } }));
  for (const budget of [{ modelSteps: 9, messages: 4 }, { modelSteps: 10, messages: 3 }]) {
    await assert.rejects(store.updateRun(run.id, metered.revision, value => ({ ...value, budget })), /BUDGET_CANNOT_DECREASE/);
  }
  await assert.rejects(store.updateRun(run.id, metered.revision, value => { delete value.budget; return value; }), /BUDGET_CANNOT_DECREASE/);
  for (const budget of [{ modelSteps: -1, messages: 4 }, { modelSteps: 1.5, messages: 4 }, { modelSteps: 1000001, messages: 4 }, { modelSteps: 10, messages: 4, unlimited: true }]) {
    await assert.rejects(store.updateRun(run.id, metered.revision, value => ({ ...value, budget })));
  }
  const increased = await store.updateRun(run.id, metered.revision, value => ({ ...value, budget: { modelSteps: 11, messages: 5 } }));
  assert.deepEqual(increased.budget, { modelSteps: 11, messages: 5 });
});
test('ordinary task payloads cannot set driver budget; admission does not copy arbitrary budget input', async () => {
  const { store, createItem, published, flow } = await fixture();
  await assert.rejects(createItem({ budget: { modelSteps: 0, messages: 0 } }));
  const item = await createItem();
  const run = await store.admitRun({ itemId: item.id, expectedRevision: item.revision, inputHash: 'h', snapshot: { item, team: published.team, workflow: flow.workflow }, budget: { modelSteps: 999, messages: 999 } });
  assert.equal(run.budget, undefined);
  assert.equal(store.get('runs', run.id).budget, undefined);
});
test('native execution session evidence survives event pruning and reload and cannot be rewritten or dropped', async () => {
  const { db, store, createItem, start } = await fixture(); const admitted = await start(await createItem());
  let run = await store.updateRun(admitted.id, admitted.revision, value => {
    value.status = 'running'; value.nodes.analyse = { status: 'running', attempt: 1, attemptId: 'attempt-native', inputHash: 'native-input' }; return value;
  });
  const binding = { sessionId: 'native-session', rootSessionId: 'native-session', nodeId: 'analyse', attemptId: 'attempt-native', inputHash: 'native-input', member: 'lead', role: 'analyst', provider: 'test-provider', model: 'test-model', boundAt: 1 };
  run = await store.updateRun(run.id, run.revision, value => ({ ...value, executionSessions: [binding], events: [] }));
  const reopened = new StudioStore(backend(db.persisted).domain);
  assert.deepEqual(reopened.get('runs', run.id).executionSessions, [binding]);
  for (const replacement of [[], [{ ...binding, sessionId: 'forged-session' }], [{ ...binding, model: 'forged-model' }]]) await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, executionSessions: replacement })), /HISTORY_IMMUTABLE/);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, executionSessions: [binding, { ...binding, sessionId: 'second', attemptId: 'stale-attempt' }] })), /BINDING_STALE/);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, executionSessions: [binding, binding] })), /duplicate execution/);
  run = await store.updateRun(run.id, run.revision, value => { value.nodes.analyse = { status: 'running', attempt: 2, attemptId: 'attempt-second', inputHash: 'second-input' }; return value; });
  const second = { ...binding, sessionId: 'second-session', rootSessionId: 'second-session', attemptId: 'attempt-second', inputHash: 'second-input', boundAt: 2 };
  run = await store.updateRun(run.id, run.revision, value => ({ ...value, executionSessions: [...value.executionSessions, second] }));
  assert.deepEqual(run.executionSessions, [binding, second]);
  assert.deepEqual(new StudioStore(backend(db.persisted).domain).get('runs', run.id).executionSessions, [binding, second]);
});
test('delivery receipts bind immutable native identity, survive reload, and settle after a pause fence', async () => {
  const { db, store, createItem, start } = await fixture(); let run = await start(await createItem());
  const binding = { sessionId: 'native-sender', rootSessionId: 'native-sender', nodeId: 'analyse', attemptId: 'delivery-attempt', inputHash: 'delivery-input', member: 'lead', role: 'analyst', provider: 'test-provider', model: 'test-model', boundAt: 1 };
  run = await store.updateRun(run.id, run.revision, value => { value.status = 'running'; value.nodes.analyse = { status: 'running', attempt: 1, attemptId: binding.attemptId, inputHash: binding.inputHash }; return value; });
  run = await store.updateRun(run.id, run.revision, value => ({ ...value, executionSessions: [binding] }));
  const receipt = { id: 'delivery-one', nodeId: 'analyse', attemptId: binding.attemptId, inputHash: binding.inputHash, senderSessionId: binding.sessionId, from: 'lead', target: 'analyst', kind: 'question', content: 'Verify exact delivery', contentHash: contentHash('Verify exact delivery'), at: 2, status: 'pending' };
  run = await store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [receipt] }));
  assert.deepEqual(new StudioStore(backend(db.persisted).domain).get('runs', run.id).deliveryReceipts, [receipt]);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [] })), /HISTORY_IMMUTABLE/);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [{ ...receipt, target: 'different' }] })), /IDENTITY_IMMUTABLE/);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [receipt, receipt] })), /duplicate delivery/);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [receipt, { ...receipt, id: 'forged', senderSessionId: 'foreign-session' }] })), /delivery receipt binding/);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [{ ...receipt, contentHash: '0'.repeat(64) }] })), /hash mismatch/);
  run = await store.updateRun(run.id, run.revision, value => { value.status = 'paused'; value.nodes.analyse.status = 'cancelled'; value.events = []; return value; });
  const accepted = { ...receipt, status: 'accepted', settledAt: 3, messageId: 'native-message-one' };
  run = await store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [accepted] }));
  assert.deepEqual(new StudioStore(backend(db.persisted).domain).get('runs', run.id).deliveryReceipts, [accepted]);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [receipt] })), /SETTLEMENT_IMMUTABLE/);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [accepted, { ...receipt, id: 'late' }] })), /INTENT_BINDING_STALE/);
  await assert.rejects(store.updateRun(run.id, run.revision, value => ({ ...value, deliveryReceipts: [accepted, { ...accepted, id: 'preaccepted' }] })), /INTENT_BINDING_STALE/);
  const oversized = db.persisted;
  oversized.tables.runs[run.id].deliveryReceipts = Array.from({ length: 257 }, (_, index) => ({ ...receipt, id: `delivery-${index}` }));
  assert.throws(() => aggregateSchema.parse(oversized), /256/);
});
test('aggregate and constructor reject malformed stored permissions, cross-record owners and excessive capacities', async () => {
  const { db, published } = await fixture();
  const invalid = db.persisted; invalid.tables.teamRevisions[published.id].team.roles[0].tools = ['unknown']; assert.throws(() => new StudioStore(backend(invalid).domain));
  const excessive = initialState();
  for (let i = 0; i <= TABLE_LIMITS.teamDrafts; i++) excessive.tables.teamDrafts[`draft-${i}`] = { id: `draft-${i}`, revision: 1, team: validateTeamNext(team()), updatedAt: 1 };
  assert.throws(() => aggregateSchema.parse(excessive), /capacity/);
  const unsafe = initialState(); unsafe.tables.teamDrafts['draft:1'] = { id: 'draft:1', revision: 1, team: validateTeamNext(team()), updatedAt: 1 }; assert.throws(() => aggregateSchema.parse(unsafe));
});
