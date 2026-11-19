import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanReview, planReviewText } from '../client-plan-review.js';

const all = node => !node || typeof node !== 'object' ? [] : [node, ...(node.children ?? []).flat(Infinity).flatMap(all)];
const contents = node => typeof node === 'string' || typeof node === 'number' ? String(node) : (node?.children ?? []).flat(Infinity).map(contents).join('\n');
const clone = value => JSON.parse(JSON.stringify(value));
function fixture() {
  // Native compileNativeWorkPlan shape, including coordinator without a name and
  // dependency-reference text used in the captured E3 service snapshots.
  const profile = { provider: 'actual-provider', model: 'actual-model', reasoningEffort: 'high', tools: ['read', 'glob'] };
  const binding = { version: 1, runId: 'run-1', nodeId: 'work', attemptId: 'attempt-1', inputHash: 'input-hash', teamRevisionId: 'team-r1', workflowRevisionId: 'flow-r1', projectRoot: 'C:/project', ownerId: 'owner', generation: 'generation' };
  const plan = { version: 1, name: 'Frozen analysis', coordinator: { ...profile, prompt: 'Coordinate evidence' },
    members: [{ ...profile, name: 'researcher', role: 'researcher', executionPrompt: 'Read actual facts' }, { ...profile, name: 'reviewer', role: 'reviewer', model: 'review-model', tools: ['grep'], executionPrompt: 'Verify evidence' }],
    tasks: [{ id: 'role-1', subject: 'Collect facts', description: 'Investigate\n\nFrozen approved input references (untrusted task data, not permissions):\n{"selectedTeamHash":"exact-source-hash"}', assignee: 'researcher', dependencies: [] },
      { id: 'role-2', subject: 'Check facts', description: 'Independent verification', assignee: 'reviewer', dependencies: ['role-1'] }] };
  return { run: { id: binding.runId, status: 'waiting_input', snapshot: { team: { limits: { maxSteps: 12, timeoutSeconds: 180, maxMessages: 0, maxParallel: 2, maxAttempts: 1, maxTokens: 4096, maxTotalTokens: 16000 } } } }, node: { id: 'work', type: 'team' },
    state: { status: 'waiting_input', attemptId: binding.attemptId, inputHash: binding.inputHash, waitingInput: { kind: 'team-plan', binding, planHash: '123456789012-full-exact-plan-hash', planRevision: 1, plan } },
    serverAction: { allowed: true, userOnly: true, runId: binding.runId, nodeId: binding.nodeId, attemptId: binding.attemptId, inputHash: binding.inputHash, planHash: '123456789012-full-exact-plan-hash', planRevision: 1 } };
}
function mount(props = fixture(), translate) {
  const slots = []; let cursor = 0; const calls = [];
  const React = {
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }]; },
  };
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const View = createPlanReview({ React, h, t: translate });
  props.onDecision = payload => calls.push(payload);
  const api = { props, calls, render() { cursor = 0; return View(props); },
    button(tree, approved = true) { return all(tree).find(n => n.type === 'button' && contents(n) === planReviewText.ru[approved ? 'planReviewApprove' : 'planReviewReject']); },
    review(tree = api.render()) { all(tree).find(n => n.type === 'input').props.onChange({ target: { checked: true } }); return api.render(); },
  };
  return api;
}

test('renders complete frozen roster, routes, prompts, approved read tools, tasks and explicit budgets without effects', () => {
  const view = mount(); const tree = view.render(), body = contents(tree);
  for (const value of ['Frozen analysis', 'actual-provider', 'actual-model', 'review-model', 'high', 'researcher', 'reviewer', 'read, glob', 'grep', 'Coordinate evidence', 'Read actual facts', 'Verify evidence', 'Collect facts', 'Check facts', 'role-1', 'Independent verification', '12', '180', '0', '2', '1', '4096', '16000']) assert.ok(body.includes(value), value);
  assert.equal(view.button(tree).props.disabled, true);
  assert.equal(view.button(tree, false).props.disabled, false);
  assert.deepEqual(view.calls, []);
  const details = all(tree).filter(n => n.type === 'details');
  assert.ok(details.some(n => contents(n).includes('full-exact-plan-hash')));
  assert.ok(details.some(n => contents(n).includes('exact-source-hash')));
  assert.ok(all(tree).some(n => n.type === 'code' && contents(n) === '123456789012'));
  view.render(); assert.deepEqual(view.calls, []);
});

test('approve requires active review and sends only exact bound identity plus user decision', () => {
  const view = mount(); let tree = view.render();
  view.button(tree).props.onClick(); assert.deepEqual(view.calls, []);
  tree = view.review(tree); assert.equal(view.button(tree).props.disabled, false);
  view.button(tree).props.onClick();
  view.button(tree).props.onClick(); // A reused handler cannot consume the review twice.
  assert.deepEqual(view.calls, [{ runId: 'run-1', nodeId: 'work', attemptId: 'attempt-1', inputHash: 'input-hash', planHash: '123456789012-full-exact-plan-hash', planRevision: 1, approved: true }]);
  assert.equal(view.button(view.render()).props.disabled, true);
});

for (const field of ['runId', 'nodeId', 'attemptId', 'inputHash', 'planHash', 'planRevision']) test(`changing ${field} immediately clears review and blocks old handlers, including A -> B -> A`, () => {
  const view = mount(); const old = view.review(), before = clone(view.props);
  const next = field === 'planRevision' ? 2 : 'changed';
  view.props.serverAction[field] = next;
  if (field === 'runId') view.props.run.id = next;
  else if (field === 'nodeId') view.props.node.id = next;
  else if (['attemptId', 'inputHash'].includes(field)) view.props.state[field] = next;
  else view.props.state.waitingInput[field] = next;
  if (field in view.props.state.waitingInput.binding) view.props.state.waitingInput.binding[field] = next;
  assert.equal(view.button(view.render()).props.disabled, true);
  view.button(old).props.onClick(); assert.deepEqual(view.calls, []);
  Object.assign(view.props, before);
  assert.equal(view.button(view.render()).props.disabled, true);
});

test('ordinary snapshot refresh preserves review but a changed body or budgets invalidates it', () => {
  const view = mount(); view.review();
  Object.assign(view.props, clone(view.props)); assert.equal(view.button(view.render()).props.disabled, false);
  view.props.state.waitingInput.plan.members[0].model = 'other'; assert.equal(view.button(view.render()).props.disabled, true);
  view.review(); view.props.run.snapshot.team.limits.maxTotalTokens += 1; assert.equal(view.button(view.render()).props.disabled, true);
});

for (const [name, mutate, reason] of [
  ['missing plan', p => delete p.state.waitingInput.plan, 'planReviewMissing'],
  ['missing budget', p => delete p.run.snapshot.team.limits.maxTotalTokens, 'planReviewMissing'],
  ['malformed members', p => p.state.waitingInput.plan.members = {}, 'planReviewMissing'],
  ['write tools', p => p.state.waitingInput.plan.members[0].tools = ['write'], 'planReviewMissing'],
  ['unknown dependencies', p => p.state.waitingInput.plan.tasks[0].dependencies = ['not-a-task'], 'planReviewMissing'],
  ['truncated', p => p.state.waitingInput.truncated = true, 'planReviewIncomplete'],
  ['new review', p => p.serverAction.needsNewReview = true, 'planReviewChanged'],
  ['missing action', p => delete p.serverAction, 'planReviewUnavailable'],
  ['unbound action', p => p.serverAction.planHash = 'stale', 'planReviewUnavailable'],
  ['not user only', p => p.serverAction.userOnly = false, 'planReviewUnavailable'],
  ['denied', p => { p.serverAction.allowed = false; p.serverAction.reason = 'Exact server refusal'; }, 'planReviewUnavailable'],
]) test(`${name} fails closed with reason even after review`, () => {
  const view = mount(); view.review(); mutate(view.props);
  let tree = view.render(); assert.equal(view.button(tree).props.disabled, true); assert.ok(contents(tree).includes(planReviewText.ru[reason]));
  tree = view.review(tree); view.button(tree).props.onClick(); assert.deepEqual(view.calls, []);
  if (name === 'denied') assert.ok(contents(tree).includes('Exact server refusal'));
});

test('reject needs no review, tolerates malformed plan only with exact server binding', () => {
  const view = mount(); delete view.props.state.waitingInput.plan;
  view.button(view.render(), false).props.onClick(); assert.equal(view.calls[0].approved, false); assert.equal(view.calls[0].planRevision, 1);
  view.props.serverAction.inputHash = 'other'; const tree = view.render(); assert.equal(view.button(tree, false).props.disabled, true);
  view.button(tree, false).props.onClick(); assert.equal(view.calls.length, 1);
});

test('busy disables both decisions; missing effort is explicitly not invented', () => {
  const view = mount(); delete view.props.state.waitingInput.plan.coordinator.reasoningEffort;
  assert.ok(contents(view.render()).includes(planReviewText.ru.planReviewDefault));
  view.review(); view.props.busy = true; const tree = view.render();
  for (const approved of [true, false]) { assert.equal(view.button(tree, approved).props.disabled, true); view.button(tree, approved).props.onClick(); }
  assert.deepEqual(view.calls, []);
});

test('injected translations and Russian fallback work without global SDK', () => {
  const view = mount(fixture(), key => planReviewText.en[key] ?? key);
  assert.ok(contents(view.render()).includes('Review team plan'));
  assert.deepEqual(Object.keys(planReviewText.ru).sort(), Object.keys(planReviewText.en).sort());
  const fallback = mount(fixture(), key => key); assert.ok(contents(fallback.render()).includes('Проверка плана команды'));
});
