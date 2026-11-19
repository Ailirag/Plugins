import test from 'node:test';
import assert from 'node:assert/strict';
import { createTeamEditor, teamEditorText, teamEditorChanges } from '../client-team-editor.js';

const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== false && x != null) });
function all(tree, predicate) { return !tree || typeof tree !== 'object' ? [] : [...(predicate(tree) ? [tree] : []), ...tree.children.flatMap(child => all(child, predicate))]; }
const find = (tree, predicate) => all(tree, predicate)[0];
const text = tree => typeof tree === 'object' ? tree.children.map(text).join(' ') : String(tree);
const button = (tree, label) => find(tree, n => n.type === 'button' && text(n) === label);
const control = (tree, label) => find(find(tree, n => n.type === 'label' && n.children.includes(label)), n => ['input', 'select', 'textarea'].includes(n.type));
const change = (node, value) => node.props.onChange({ target: { value } });
function harness(options = {}) {
  const slots = []; let cursor = 0; const calls = [];
  const React = { useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], value => { slots[i] = value; }]; }, useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; } };
  const t = key => teamEditorText.en[key] ?? key;
  const helpers = {
    clone: structuredClone,
    routes: data => data.models,
    field: (label, value, callback, props = {}) => h('label', null, label, h('input', { value, ...props, onChange: event => callback(props.type === 'number' ? Number(event.target.value) : event.target.value) })),
    area: (label, value, callback, props = {}) => h('label', null, label, h('textarea', { value, ...props, onChange: event => callback(event.target.value) })),
    choose: (label, value, choices, callback) => h('label', null, label, h('select', { value, onChange: event => callback(event.target.value) }, ...choices.map(choice => h('option', { value: choice.value }, choice.label)))),
    button: (label, callback, props = {}) => h('button', { type: 'button', onClick: callback, ...props }, label),
  };
  const role = name => ({ name, provider: 'p1', model: 'm1', reasoningEffort: 'high', tools: ['read'], prompt: `Full instructions for ${name}\nSecond line` });
  const team = { name: 'Example', coordinatorMode: 'gatekeeper', coordinator: role('lead'), roles: [role('analyst'), role('reviewer')], policy: { mode: 'analysis', custom: 'preserve' }, limits: { maxSteps: 60, timeoutSeconds: 600, maxMessages: 40, maxParallel: 3, maxAttempts: 2, maxTokens: 8192 } };
  let props = {
    record: { id: 'draft-private', revision: 7, team }, dirty: false, busy: false,
    data: { models: [{ provider: 'p1', model: 'm1', label: 'Provider One: Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }, { provider: 'p2', model: 'm1', label: 'Provider Two: Model', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }], teamRevisions: [{ id: 'snapshot-private', draftId: 'draft-private', revision: 3, team: structuredClone(team) }] },
    setRecord: value => { props.record = value; }, setDirty: value => { props.dirty = value; },
    reload: async () => {}, work: task => task(), ...options,
  };
  const Component = createTeamEditor({ React, h, t, helpers, call: async (action, payload) => { calls.push({ action, payload }); return { id: payload.id ?? 'new-id', revision: payload.expectedRevision + 1, team: payload.team }; } });
  const render = changes => { props = { ...props, ...changes }; cursor = 0; return Component(props); };
  const select = index => { find(render(), n => n.props['data-member-index'] === index).props.onClick(); return render(); };
  return { render, select, calls, get props() { return props; } };
}

test('unified participant editor displays roster, inline model, tool pills and prompt in one panel; navigation calls nothing', () => {
  const editor = harness(); let tree = editor.render();
  assert.equal(all(tree, n => n.props['data-member-index'] !== undefined).length, 3);
  assert.equal(all(tree, n => n.type === 'textarea').length, 1);
  assert.equal(control(tree, 'roleName'), undefined);
  assert.equal(find(tree, n => n.props.className === 'team-save-bar row between').props.style.position, 'sticky');
  assert.equal(control(tree, 'prompt').props.value, editor.props.record.team.coordinator.prompt);
  tree = editor.select(1);
  assert.equal(control(tree, 'roleName').props.value, 'reviewer');
  assert.equal(control(tree, 'prompt').props.value, editor.props.record.team.roles[1].prompt);
  change(control(tree, 'Display title (optional)'), 'Independent Reviewer');
  assert.equal(editor.props.record.team.roles[1].title, 'Independent Reviewer');
  assert.equal(editor.calls.length, 0);
  assert.equal(editor.props.dirty, true);
});

test('coordinator mode switcher supports orchestrator, gatekeeper, and none cleanly', () => {
  const editor = harness();
  let tree = editor.render();
  find(tree, n => n.props['data-coord-mode'] === 'orchestrator').props.onClick();
  assert.equal(editor.props.record.team.coordinatorMode, 'orchestrator');
  tree = editor.render();
  assert.equal(all(tree, n => n.props['data-member-index'] !== undefined).length, 3);

  find(tree, n => n.props['data-coord-mode'] === 'none').props.onClick();
  assert.equal(editor.props.record.team.coordinatorMode, 'none');
  tree = editor.render();
  assert.equal(all(tree, n => n.props['data-member-index'] !== undefined).length, 2);
  assert.ok(find(tree, n => n.props['data-coord-disabled'] === 'true'));
  // Auto-moves selection from coordinator (-1) to first worker role (0)
  assert.equal(control(tree, 'roleName').props.value, 'analyst');
  // Coordinator object stays valid for schema safety
  assert.equal(editor.props.record.team.coordinator.name, 'lead');
});

test('model selection preserves exact provider/model pair and clears effort; effort auto deletes property', () => {
  const editor = harness(); let tree = editor.select(0);
  change(control(tree, 'model'), JSON.stringify(['p2', 'm1']));
  let member = editor.props.record.team.roles[0]; assert.equal(member.provider, 'p2'); assert.equal(member.model, 'm1'); assert.ok(!('reasoningEffort' in member));
  tree = editor.render(); change(control(tree, 'effort'), 'low'); assert.equal(editor.props.record.team.roles[0].reasoningEffort, 'low');
  change(control(editor.render(), 'effort'), ''); assert.ok(!('reasoningEffort' in editor.props.record.team.roles[0]));
  assert.equal(editor.props.record.team.coordinator.reasoningEffort, 'high'); assert.equal(editor.props.dirty, true);
});

test('quota is explicitly numeric, blank deletes it and never changes maxTokens', () => {
  const editor = harness(); let tree = editor.render(); assert.equal(control(tree, 'maxTotalTokens').props.value, '');
  change(control(tree, 'maxTotalTokens'), '120000'); assert.equal(editor.props.record.team.limits.maxTotalTokens, 120000);
  change(control(editor.render(), 'maxTotalTokens'), ''); assert.ok(!('maxTotalTokens' in editor.props.record.team.limits));
  assert.equal(editor.props.record.team.limits.maxTokens, 8192);
  assert.match(text(editor.render()), /not the total run budget/);
});

test('save is draft-only CAS; dirty publish is blocked; explicit publish uses current saved revision', async () => {
  const editor = harness(); change(control(editor.render(), 'name'), 'Updated'); let tree = editor.render();
  assert.equal(button(tree, 'publish').props.disabled, true);
  await button(tree, 'publish').props.onClick(); assert.equal(editor.calls.length, 0);
  assert.match(text(tree), /unsaved/); assert.match(text(tree), /Changes since latest publication: Name/);
  await button(tree, 'Save draft').props.onClick();
  assert.deepEqual(editor.calls[0], { action: 'save_draft', payload: { id: 'draft-private', expectedRevision: 7, team: editor.props.record.team } });
  assert.equal(editor.calls.length, 1); assert.equal(editor.props.dirty, false);
  tree = editor.render(); assert.match(text(tree), /Draft saved · not published/);
  await button(tree, 'publish').props.onClick(); assert.deepEqual(editor.calls[1], { action: 'publish', payload: { id: 'draft-private', expectedRevision: 8 } });
});

test('rights never silently widen tools, interactive tool pills toggle allowed tools cleanly, narrowing preserves policy metadata', () => {
  const editor = harness(); let tree = editor.render();
  const forbidden = find(tree, n => n.props['data-tool-toggle'] === 'write');
  assert.equal(forbidden.props.disabled, true);
  forbidden.props.onClick();
  assert.deepEqual(editor.props.record.team.coordinator.tools, ['read']);

  change(control(tree, 'policy'), 'trusted-exec');
  assert.deepEqual(editor.props.record.team.coordinator.tools, ['read']);
  tree = editor.render();
  const pwshToggle = find(tree, n => n.props['data-tool-toggle'] === 'pwsh');
  assert.equal(pwshToggle.props.disabled, false);
  pwshToggle.props.onClick();
  assert.deepEqual(editor.props.record.team.coordinator.tools, ['read', 'pwsh']);

  change(control(editor.render(), 'policy'), 'analysis');
  assert.deepEqual(editor.props.record.team.coordinator.tools, ['read']);
  assert.equal(editor.props.record.team.policy.custom, 'preserve');
  assert.equal(editor.calls.length, 0);
});

test('trusted publication requires existing confirmation, no authority is minted', async () => {
  const editor = harness(); editor.props.record.team.policy.mode = 'trusted-exec';
  const original = globalThis.window;
  try {
    globalThis.window = { confirm: () => false }; await button(editor.render(), 'publish').props.onClick(); assert.equal(editor.calls.length, 0);
    globalThis.window.confirm = () => true; await button(editor.render(), 'publish').props.onClick();
    assert.deepEqual(editor.calls, [{ action: 'publish', payload: { id: 'draft-private', expectedRevision: 7 } }]);
  } finally { globalThis.window = original; }
});

test('add clones selected permissions with max eight roles; remove maintains valid selection and lead name fixed', () => {
  const editor = harness(); editor.select(1);
  button(editor.render(), 'addRole').props.onClick(); assert.equal(editor.props.record.team.roles.length, 3);
  assert.equal(control(editor.render(), 'roleName').props.value, 'worker-3');
  assert.deepEqual(editor.props.record.team.roles[2].tools, ['read']);
  button(editor.render(), 'remove').props.onClick(); assert.equal(editor.props.record.team.roles.length, 2);
  assert.equal(control(editor.render(), 'roleName'), undefined);
  while (editor.props.record.team.roles.length < 8) button(editor.render(), 'addRole').props.onClick();
  assert.equal(button(editor.render(), 'addRole').props.disabled, true); button(editor.render(), 'addRole').props.onClick();
  assert.equal(editor.props.record.team.roles.length, 8);
});

test('change summary compares latest publication independently of historical snapshot selection', () => {
  const editor = harness(); const latest = structuredClone(editor.props.record.team); const old = structuredClone(latest); old.name = 'Old';
  editor.props.data.teamRevisions.push({ id: 'new-private', draftId: 'draft-private', revision: 4, team: latest });
  editor.props.data.teamRevisions[0].team = old;
  let tree = editor.render(); assert.match(text(tree), /Matches latest publication/);
  change(control(tree, 'publishedSnapshot'), 'snapshot-private');
  tree = editor.render(); assert.match(text(tree), /Changes since latest publication: No changes/);
  assert.deepEqual(teamEditorChanges(latest, { ...latest, limits: { ...latest.limits, maxTotalTokens: 1 } }), ['limitsChanged']);
  assert.equal(editor.calls.length, 0);
});

test('new record and busy guards prevent publication; both locales have matching text keys', async () => {
  const editor = harness(); editor.props.record.id = undefined; let tree = editor.render();
  assert.equal(button(tree, 'publish').props.disabled, true); await button(tree, 'publish').props.onClick();
  await button(tree, 'Save draft').props.onClick(); assert.equal(editor.calls[0].payload.expectedRevision, 7); assert.ok(!('id' in editor.calls[0].payload));
  tree = editor.render({ busy: true }); await button(tree, 'publish').props.onClick(); await button(tree, 'Save draft').props.onClick(); assert.equal(editor.calls.length, 1);
  assert.deepEqual(Object.keys(teamEditorText.en).sort(), Object.keys(teamEditorText.ru).sort());
});

test('Save & publish saves dirty draft then publishes in one click, respecting trusted confirm', async () => {
  const editor = harness();
  change(control(editor.render(), 'name'), 'One-click published');
  const tree = editor.render();
  await button(tree, 'Save & publish').props.onClick();
  assert.deepEqual(editor.calls.map((c) => c.action), ['save_draft', 'publish']);
  assert.equal(editor.calls[1].payload.expectedRevision, 8);
  assert.equal(editor.props.dirty, false);

  const trusted = harness();
  trusted.props.record.team.policy.mode = 'trusted-exec';
  change(control(trusted.render(), 'name'), 'Trusted edit');
  const original = globalThis.window;
  try {
    globalThis.window = { confirm: () => false };
    await button(trusted.render(), 'Save & publish').props.onClick();
    assert.equal(trusted.calls.length, 0);
  } finally {
    globalThis.window = original;
  }
});

test('2x2 role matrix renders color-coded tool pills, prompt preview and quota inputs', () => {
  const editor = harness();
  editor.props.record.team.roles[0].tools = ['read', 'write', 'pwsh'];
  editor.props.record.team.limits.maxTotalTokens = 120000;
  const tree = editor.render();
  assert.ok(find(tree, n => String(n.props.className || '').includes('tsn-role-matrix')));
  assert.ok(find(tree, n => String(n.props.className || '').includes('tsn-tool-pill warn') && text(n).includes('pwsh')));
  assert.ok(find(tree, n => String(n.props.className || '').includes('tsn-role-prompt-preview')));
  assert.equal(control(tree, 'maxTotalTokens').props.value, 120000);
});
