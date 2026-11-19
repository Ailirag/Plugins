import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDefinitionView, buildStageTaskTree, buildPendingActions, buildPlanReview, buildMessageView } from '../studio-view-model.js';

const header = { apiVersion: 1, backend: { supported: true } };
const stage = { runId: 'run', nodeId: 'work', attemptId: 'a2' };
const execution = (id, extra = {}) => ({ id, ...stage, tasks: [{ id: 'task', attemptId: 't1' }], ...extra });
const plan = () => ({ ...header, planId: 'p', planRevision: 1, planHash: 'h1', ready: true,
  availableActions: [{ id: 'start-p', type: 'start', available: true, userOnly: true, planId: 'p', planRevision: 1, planHash: 'h1' }],
  roster: [], tasks: [], routes: [], rights: [], gates: [] });
const action = (type, extra = {}) => ({ id: type, type, available: true, userOnly: true, ...extra });

test('definition labels distinguish draft from immutable published snapshot without mutation', () => {
  const draft = { id: 'd', revision: 3, team: { name: 'New' } };
  const published = { id: 'd-r1', revision: 1, contentHash: 'hash', team: { name: 'Original' } };
  const before = JSON.stringify({ draft, published });
  const view = buildDefinitionView(draft, published);
  assert.equal(view.draft.label, 'Draft r3');
  assert.equal(view.published.label, 'Published v1');
  assert.equal(view.published.hash, 'hash');
  assert.equal(view.published.immutable, true);
  assert.equal(view.published.name, 'Original');
  assert.equal(JSON.stringify({ draft, published }), before);
});

test('task IDs include execution and run identity and survive ordinary reorder', () => {
  const a = execution('e1', { tasks: [{ id: 'x' }, { id: 'y' }] });
  const b = execution('e2');
  const view = buildStageTaskTree([stage], [a, b]);
  const reordered = buildStageTaskTree([stage], [{ ...a, tasks: [...a.tasks].reverse() }, b]);
  assert.equal(view.stages[0].executions[0].tasks[0].id, reordered.stages[0].executions[0].tasks[1].id);
  assert.notEqual(view.stages[0].executions[0].tasks[0].id, view.stages[0].executions[1].tasks[0].id);
  const otherRun = buildStageTaskTree([{ ...stage, runId: 'other' }], [execution('e1', { runId: 'other', tasks: [{ id: 'x' }] })]);
  assert.notEqual(view.stages[0].executions[0].tasks[0].id, otherRun.stages[0].executions[0].tasks[0].id);
});

test('stale attempt remains visible and orphan execution is not hidden', () => {
  const view = buildStageTaskTree([stage], [execution('old', { attemptId: 'a1' }), execution('current'), execution('orphan', { nodeId: 'missing' })]);
  assert.equal(view.stages[0].executions[0].stale, true);
  assert.equal(view.stages[0].executions[1].stale, false);
  assert.equal(view.orphans.length, 1);
  assert.match(view.warnings[0], /orphan/);
});

test('cycles, missing dependencies, duplicate task IDs remain invalid visible rows', () => {
  const view = buildStageTaskTree([stage], [execution('e', { tasks: [
    { id: 'a', dependencyIds: ['b'] }, { id: 'b', dependencyIds: ['a'] },
    { id: 'c', dependencyIds: ['gone'] }, { id: 'dup' }, { id: 'dup' },
  ] })]);
  const tasks = view.stages[0].executions[0].tasks;
  assert.equal(tasks.length, 5);
  assert.ok(tasks.every(task => task.invalid));
  assert.ok(tasks[0].warnings.includes('dependency_cycle'));
  assert.ok(tasks[2].warnings.includes('missing_dependency:gone'));
  assert.equal(new Set(tasks.map(task => task.id)).size, 5);
});

test('legacy run projects outer stages without inventing execution success', () => {
  const view = buildStageTaskTree({ id: 'legacy', snapshot: { workflow: { nodes: [{ id: 'work', label: 'Work' }] } }, nodes: { work: { status: 'idle', attemptId: 'old' } } });
  assert.equal(view.stages[0].status, 'idle');
  assert.equal(view.stages[0].executions.length, 0);
});

test('pending actions prioritize user attention and exclude stale/unbound approval', () => {
  const view = buildPendingActions({ ...header, attemptId: 'a2', inputHash: 'i2', availableActions: [
    action('recovery'), action('question'), action('command', { attemptId: 'a2', inputHash: 'i2' }),
    action('gate', { id: 'old', attemptId: 'a1', inputHash: 'i2' }), action('gate'), action('plan'),
  ] });
  assert.deepEqual(view.actions.map(value => value.type), ['plan', 'command', 'question', 'recovery']);
  assert.ok(view.warnings.includes('stale_action_attempt'));
  assert.ok(view.warnings.includes('missing_action_binding'));
});

test('unknown schema/backend never enables authority-bearing actions', () => {
  assert.deepEqual(buildPendingActions({ ...header, apiVersion: 2, availableActions: [action('plan')] }).actions, []);
  assert.equal(buildPlanReview({ ...plan(), backend: { supported: false } }).ready, false);
  assert.equal(buildPlanReview({ ...plan(), apiVersion: 2 }).ready, false);
});

test('uncertain effects do not surface automatic retry', () => {
  const view = buildPendingActions({ ...header, uncertainEffects: true, availableActions: [
    action('recovery', { mode: 'retry' }), action('recovery', { id: 'auto', automatic: true }), action('recovery', { id: 'reconcile' }),
  ] });
  assert.deepEqual(view.actions.map(value => value.id), ['reconcile']);
});

test('exact server start binding alone enables readiness; no grant is minted', () => {
  const input = plan();
  const before = JSON.stringify(input);
  const view = buildPlanReview(input);
  assert.equal(view.ready, true);
  assert.equal(view.needsNewReview, true);
  assert.equal('grant' in view, false);
  assert.equal(JSON.stringify(input), before);
  assert.equal(buildPlanReview({ ...input, availableActions: [] }).ready, false);
  assert.equal(buildPlanReview({ ...input, availableActions: [{ ...input.availableActions[0], planHash: 'other' }] }).ready, false);
  assert.equal(buildPlanReview({ ...input, availableActions: [{ ...input.availableActions[0], userOnly: false }] }).ready, false);
});

test('plan fingerprint drift forces fresh review and rejects old action binding', () => {
  const previous = plan();
  const changed = { ...previous, planHash: 'h2' };
  const view = buildPlanReview(changed, previous);
  assert.equal(view.needsNewReview, true);
  assert.equal(view.ready, false);
  assert.ok(view.warnings.includes('plan_changed_review_again'));
  assert.equal(buildPlanReview(previous, previous).needsNewReview, false);
});

test('bounded projections expose truncation and disable incomplete plan review', () => {
  const input = plan();
  input.tasks = Array.from({ length: 257 }, (_, id) => ({ id: String(id) }));
  const view = buildPlanReview(input);
  assert.equal(view.sections.tasks.length, 256);
  assert.equal(view.ready, false);
  assert.ok(view.warnings.includes('truncated_tasks'));
  assert.equal(buildStageTaskTree(Array.from({ length: 257 }, () => stage)).stages.length, 256);
});

test('unverified and legacy receipts never invent read/delivered evidence', () => {
  const view = buildMessageView({ status: 'accepted', readAt: 100, deliveredAt: 50 });
  assert.equal(view.delivery, 'accepted');
  assert.equal(view.readAt, null);
  assert.equal(view.deliveredAt, null);
  assert.equal(view.transportOnly, true);
  assert.equal(view.processed, false);
  assert.equal(buildMessageView({ status: 'read' }).delivery, 'unknown');
});

test('native read/delivered/processed require explicit independent evidence capability', () => {
  const msg = { status: 'accepted', evidenceSource: 'native', deliveredAt: 1, readAt: 2, processedAt: 3 };
  assert.equal(buildMessageView(msg, { nativeReceipts: true }).delivery, 'accepted');
  assert.equal(buildMessageView(msg, { nativeReceipts: true, deliveryReceipts: true }).delivery, 'delivered');
  const view = buildMessageView(msg, { nativeReceipts: true, deliveryReceipts: true, readReceipts: true, processedReceipts: true });
  assert.equal(view.delivery, 'read');
  assert.equal(view.processed, true);
  const malformed = buildMessageView({ ...msg, readAt: {}, deliveredAt: '', processedAt: NaN }, { nativeReceipts: true, readReceipts: true, deliveryReceipts: true, processedReceipts: true });
  assert.equal(malformed.delivery, 'accepted');
  assert.equal(malformed.deliveredAt, null);
  assert.equal(malformed.processed, false);
});

test('non-object plan rows are flagged and cannot leave a prepared plan ready', () => {
  for (const section of ['tasks', 'roster', 'routes', 'rights', 'gates', 'availableActions']) {
    const input = plan();
    input[section] = [...input[section], null, 'unknown', []];
    const view = buildPlanReview(input);
    assert.equal(view.ready, false, section);
    assert.ok(view.warnings.includes(`invalid_${section === 'availableActions' ? 'actions' : section}_row`));
  }
});

test('stage ownership prefers exact attempt and preserves historical stale execution', () => {
  const old = { ...stage, attemptId: 'a1', current: false };
  const current = { ...stage, current: true };
  const view = buildStageTaskTree([old, current], [execution('now'), execution('then', { attemptId: 'a1' }), execution('lost', { attemptId: 'unlisted' })]);
  assert.deepEqual(view.stages[0].executions.map(value => value.executionId), ['then']);
  assert.equal(view.stages[0].executions[0].stale, true);
  assert.deepEqual(view.stages[1].executions.map(value => value.executionId), ['now', 'lost']);
  assert.equal(view.stages[1].executions[0].stale, false);
  assert.equal(view.stages[1].executions[1].stale, true);
  const reverse = buildStageTaskTree([current, old], [execution('now')]);
  assert.equal(reverse.stages[0].executions[0].stale, false);
});

test('duplicate stage binding remains separately visible invalid rather than merged', () => {
  const view = buildStageTaskTree([stage, { ...stage }], [execution('e')]);
  assert.equal(view.stages.length, 2);
  assert.ok(view.stages.every(value => value.invalid && value.warnings.includes('duplicate_stage_binding')));
  assert.notEqual(view.stages[0].id, view.stages[1].id);
  assert.equal(view.stages[0].bindingId, view.stages[1].bindingId);
  assert.ok(view.warnings.some(value => value.startsWith('duplicate_stage_binding:')));
  assert.equal(view.stages[0].executions[0].stale, true);
});

test('malformed dependency containers and entries produce explicit invalid task warnings', () => {
  const view = buildStageTaskTree([stage], [execution('e', { tasks: [
    { id: 'object', dependencyIds: {} }, { id: 'null', dependencyIds: null },
    { id: 'bad-row', dependencyIds: [null] }, { id: 'omitted' },
  ] })]);
  const result = view.stages[0].executions[0];
  assert.ok(result.warnings.includes('invalid_dependencies'));
  assert.ok(result.tasks[0].warnings.includes('invalid_dependencies'));
  assert.ok(result.tasks[1].invalid);
  assert.ok(result.tasks[2].warnings.includes('invalid_dependency_row'));
  assert.equal(result.tasks[3].invalid, false);
});

test('definition view never invents published hash when server only supplies revision identity', () => {
  const view = buildDefinitionView({ id: 'd', revision: 4 }, { id: 'd-r2', draftId: 'd', revision: 2 });
  assert.equal(view.published.hash, '');
  assert.equal(view.published.id, 'd-r2');
  assert.ok(view.warnings.includes('published_hash_unavailable'));
});

test('invalid or missing data yields explicit safe unknown/empty projections', () => {
  assert.equal(buildPlanReview(null).ready, false);
  assert.equal(buildMessageView(null).delivery, 'unknown');
  assert.deepEqual(buildStageTaskTree(null).stages, []);
  assert.ok(buildDefinitionView({}, {}).warnings.includes('published_hash_unavailable'));
});
