import test from 'node:test';
import assert from 'node:assert/strict';
import { StudioStore, initialState, aggregateSchema } from '../store.js';
import { runInputHash, runSchema, contentHash, validateTeamNext } from '../definitions.js';
const clone = value => JSON.parse(JSON.stringify(value));
async function fixture({ native = true, totalBudget = true } = {}) {
  let durable = initialState(), writes = 0, loseACK = false;
  const domain = { global: { get: () => clone(durable), async set(value) {
    durable = aggregateSchema.parse(clone(value)); writes++;
    if (loseACK) { loseACK = false; throw Error('commit ACK lost'); }
  } } };
  const store = new StudioStore(domain);
  const role = name => ({ name, provider: 'test', model: 'model', prompt: 'analyse', tools: [] });
  const td = await store.saveTeam({ expectedRevision: 0, team: { name: 'team', coordinator: role('lead'), roles: [role('worker')], ...(native && totalBudget ? { limits: { maxTotalTokens: 120000 } } : {}) } });
  const team = await store.publishTeam({ id: td.id, expectedRevision: 1 });
  const wd = await store.saveWorkflow({ expectedRevision: 0, workflow: { name: 'flow', nodes: [
    { id: 'start', type: 'start', config: {} }, { id: 'team', type: 'team', config: { prompt: 'work' } }, { id: 'end', type: 'end', config: {} },
  ], edges: [{ id: 's-t', source: 'start', target: 'team' }, { id: 't-e', source: 'team', target: 'end' }] } });
  const workflow = await store.publishWorkflow({ id: wd.id, expectedRevision: 1 });
  const item = await store.saveItem({ expectedRevision: 0, item: { title: 'work', description: 'analysis', criteria: 'verified', cwd: 'C:\\project', teamRevisionId: team.id, workflowRevisionId: workflow.id } });
  const snapshot = { item, team: team.team, workflow: workflow.workflow, ...(native ? { executionBackend: { id: 'agent-teams-studio-v1', version: 1 } } : {}) };
  let run = await store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: runInputHash(snapshot) });
  const binding = { version: 1, runId: run.id, nodeId: 'team', attemptId: 'attempt-1', inputHash: 'node-input', teamRevisionId: team.id, workflowRevisionId: workflow.id, projectRoot: item.cwd, ownerId: 'local-profile-owner', generation: 'generation-1' };
  const waitingInput = { kind: 'team-plan', planHash: 'plan-hash', planRevision: 1, plan: { version: 1, members: [] }, binding };
  run = await store.updateRun(run.id, run.revision, value => { value.status = 'waiting_input'; value.nodes.team = { status: 'waiting_input', attempt: 1, attemptId: binding.attemptId, inputHash: binding.inputHash, waitingInput, nativePlanDecision: { approved: true, attemptId: binding.attemptId, inputHash: binding.inputHash, planHash: waitingInput.planHash, planRevision: 1, at: Date.now() } }; });
  const { version, ...fields } = binding;
  const request = { ...fields, planHash: waitingInput.planHash, planRevision: 1, grantId: 'grant-1', expiresAt: Date.now() + 60000 };
  return { store, request, run, domain, persisted: () => clone(durable), writes: () => writes, loseACK() { loseACK = true },
    reopenProvider() { return { global: { get: () => clone(durable), async set(value) { durable = aggregateSchema.parse(clone(value)); writes++; } } }; },
    async change(fn) { const current = store.get('runs', run.id); return store.updateRun(run.id, current.revision, fn); } };
}

test('published total-token quota is separate optional policy and never defaults into legacy snapshots', () => {
  const role = name => ({ name, provider: 'test', model: 'model', prompt: 'analyse', tools: [] });
  const input = { name: 'team', coordinator: role('lead'), roles: [role('worker')] };
  const legacy = validateTeamNext(input); const legacyHash = contentHash(legacy);
  assert.equal(Object.hasOwn(legacy.limits, 'maxTotalTokens'), false);
  assert.equal(contentHash(validateTeamNext(clone(legacy))), legacyHash);
  const published = validateTeamNext({ ...input, limits: { maxTokens: 1024, maxTotalTokens: 120000 } });
  assert.equal(published.limits.maxTokens, 1024); assert.equal(published.limits.maxTotalTokens, 120000);
  for (const invalid of [0, -1, 1.5, 32000001, '120000', null]) assert.throws(() => validateTeamNext({ ...input, limits: { maxTotalTokens: invalid } }));
});

test('new native run admission requires an explicitly published total-token quota before any run commit', async () => {
  await assert.rejects(fixture({ native: true, totalBudget: false }), /NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED/);
});

test('persisted native grant without a published quota is readable but cannot activate or consume a grant', async () => {
  const f = await fixture(); const seed = f.persisted();
  delete seed.tables.runs[f.run.id].snapshot.team.limits.maxTotalTokens;
  let writes = 0;
  const oldNative = new StudioStore({ global: { get: () => seed, async set() { writes++; } } });
  assert.equal(Object.hasOwn(oldNative.get('runs', f.run.id).snapshot.team.limits, 'maxTotalTokens'), false);
  await assert.rejects(oldNative.commitNativeAdmission(f.request), /NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED/);
  assert.equal(writes, 0);
});

test('native pending and consumed grant commit together in one authoritative transaction', async () => {
  const f = await fixture(); const before = f.writes(); const ack = await f.store.commitNativeAdmission(f.request);
  assert.match(ack.commitId, /^[a-f0-9-]{36}$/); assert.equal(f.writes(), before + 1);
  const saved = f.persisted().tables.runs[f.run.id];
  assert.equal(saved.nativeAdmissions.length, 1); assert.equal(saved.nativeAdmissions[0].commitId, ack.commitId);
  assert.deepEqual(saved.events.slice(-2).map(event => event.type), ['native_admission_pending', 'native_admission_consumed']);
});

test('legacy run stays without backend/default admissions and preserves immutable input hash', async () => {
  const f = await fixture({ native: false }); const before = f.store.get('runs', f.run.id);
  const hash = contentHash(before.snapshot); const parsed = runSchema.parse(before);
  assert.equal(Object.hasOwn(parsed.snapshot, 'executionBackend'), false); assert.equal(Object.hasOwn(parsed, 'nativeAdmissions'), false);
  assert.equal(contentHash(parsed.snapshot), hash); assert.equal(parsed.inputHash, before.inputHash);
  await assert.rejects(f.store.commitNativeAdmission(f.request), /BACKEND/);
});

test('consumed native grant cannot replay and generic updates cannot change history', async () => {
  const f = await fixture(); await f.store.commitNativeAdmission(f.request);
  const before = f.writes(); await assert.rejects(f.store.commitNativeAdmission(f.request), /ALREADY_CONSUMED/); assert.equal(f.writes(), before);
  await assert.rejects(f.change(value => { value.nativeAdmissions = []; }), /HISTORY_IMMUTABLE/);
  await assert.rejects(f.change(value => { value.events = []; }), /HISTORY_IMMUTABLE/);
});

for (const [field, value, error] of [
  ['attemptId', 'foreign-attempt', /ATTEMPT/], ['inputHash', 'foreign-input', /ATTEMPT/],
  ['planHash', 'foreign-plan', /PLAN/], ['planRevision', 2, /PLAN/], ['generation', 'foreign-generation', /PLAN/],
  ['ownerId', 'foreign-owner', /PLAN/], ['projectRoot', 'C:\\foreign', /PLAN|SNAPSHOT/],
  ['expiresAt', 1, /EXPIRED/],
]) test(`native admission rejects mismatched ${field}`, async () => {
  const f = await fixture(); const before = f.writes();
  await assert.rejects(f.store.commitNativeAdmission({ ...f.request, [field]: value }), error);
  assert.equal(f.writes(), before);
});

test('persisted explicit approval and active attempt are required', async () => {
  for (const mutate of [value => { value.nodes.team.nativePlanDecision.approved = false; }, value => { delete value.nodes.team.nativePlanDecision; }, value => { value.status = 'stopping'; }]) {
    const f = await fixture(); await f.change(mutate);
    await assert.rejects(f.store.commitNativeAdmission(f.request), /DECISION_REQUIRED|NOT_ACTIVE/);
  }
});

test('lost durable commit ACK quarantines store and cannot replay or publish an in-memory admission ACK', async () => {
  const f = await fixture(); const before = f.store.shared.state; f.loseACK();
  await assert.rejects(f.store.commitNativeAdmission(f.request), /ACK lost/);
  assert.equal(f.persisted().tables.runs[f.run.id].nativeAdmissions.length, 1);
  assert.equal(f.store.shared.state, before);
  await assert.rejects(f.store.commitNativeAdmission(f.request), /STORE_RECOVERY_REQUIRED/);
  assert.throws(() => f.store.get('runs', f.run.id), /STORE_RECOVERY_REQUIRED/);
});

test('quarantine diagnostic stays readable but cannot expose cached data as current truth or clear the fence', async () => {
  const f = await fixture(); const before = f.store.safetyStatus();
  assert.equal(before.quarantined, false); assert.equal(before.writesAllowed, true);
  const cachedRevision = before.cachedRevision; f.loseACK();
  await assert.rejects(f.store.commitNativeAdmission(f.request), /ACK lost/);
  assert.deepEqual(f.store.safetyStatus(), { quarantined: true, cachedRevision, recovery: 'reopen-storage-and-reconcile', writesAllowed: false });
  assert.ok(Object.isFrozen(f.store.safetyStatus()));
  assert.ok(f.persisted().revision > cachedRevision, 'cachedRevision is not advertised as durable current revision');
  assert.equal(f.store.safetyStatus().tables, undefined);
  const sameDomain = new StudioStore(f.domain);
  assert.equal(sameDomain.safetyStatus().quarantined, true);
  await assert.rejects(sameDomain.saveTeam({ expectedRevision: 0, team: {} }), /STORE_RECOVERY_REQUIRED/);
  await assert.rejects(sameDomain.commitNativeAdmission(f.request), /STORE_RECOVERY_REQUIRED/);
  assert.throws(() => sameDomain.get('runs', f.run.id), /STORE_RECOVERY_REQUIRED/);
});

test('fresh authoritative provider reopen retains committed grant and denies replay without restoring model authority', async () => {
  const f = await fixture(); f.loseACK(); await assert.rejects(f.store.commitNativeAdmission(f.request), /ACK lost/);
  // In production ALL scopes/actors/engine handles must first be revoked and
  // drained, and the provider reopened by the Host (or the Host restarted).
  // This fixture has no model owners; get() below rereads the durable map.
  const reopened = new StudioStore(f.reopenProvider());
  assert.equal(reopened.safetyStatus().quarantined, false);
  assert.equal(reopened.safetyStatus().cachedRevision, f.persisted().revision);
  const recovered = reopened.get('runs', f.run.id);
  assert.equal(recovered.nativeAdmissions.length, 1);
  assert.equal(recovered.nativeAdmissions[0].status, 'consumed');
  assert.equal(recovered.status, 'waiting_input', 'Store construction itself does not start/resume a model');
  const writes = f.writes(); await assert.rejects(reopened.commitNativeAdmission(f.request), /ALREADY_CONSUMED/); assert.equal(f.writes(), writes);
  await reopened.updateRun(recovered.id, recovered.revision, value => { value.status = 'recovery_required'; });
  assert.equal(reopened.get('runs', recovered.id).status, 'recovery_required');
  assert.equal(f.store.safetyStatus().quarantined, true, 'old provider reference stays fenced permanently');
  await assert.rejects(f.store.commitNativeAdmission(f.request), /STORE_RECOVERY_REQUIRED/);
});

test('ordinary native admission validation errors do not quarantine storage', async () => {
  const f = await fixture(); await assert.rejects(f.store.commitNativeAdmission({ ...f.request, expiresAt: 1 }), /EXPIRED/);
  assert.equal(f.store.safetyStatus().quarantined, false);
  assert.equal(f.store.safetyStatus().writesAllowed, true);
  assert.ok((await f.store.commitNativeAdmission(f.request)).commitId);
});

test('native admission journal is capped at 64 grants without pruning prior evidence', async () => {
  const f = await fixture(); await f.store.commitNativeAdmission(f.request);
  const seed = f.persisted(); const run = seed.tables.runs[f.run.id]; const record = run.nativeAdmissions[0];
  run.nativeAdmissions = Array.from({ length: 64 }, (_, index) => ({ ...record, grantId: `prior-grant-${index}`, generation: `prior-generation-${index}`, commitId: `prior-commit-${index}` }));
  let writes = 0;
  const reloaded = new StudioStore({ global: { get: () => seed, async set() { writes++; } } });
  await assert.rejects(reloaded.commitNativeAdmission(f.request), /CAPACITY/);
  assert.equal(reloaded.get('runs', run.id).nativeAdmissions.length, 64); assert.equal(writes, 0);
});

test('native plan metadata and requests reject unsafe unknown or oversized JSON', async () => {
  const f = await fixture();
  assert.throws(() => f.store.commitNativeAdmission({ ...f.request, commitId: 'forged' }));
  await assert.rejects(f.change(value => { value.nodes.team.waitingInput.plan = { huge: 'x'.repeat(128 * 1024) }; }), /128 KiB/);
  await assert.rejects(f.change(value => { value.nodes.team.waitingInput.extraPermission = true; }));
});
