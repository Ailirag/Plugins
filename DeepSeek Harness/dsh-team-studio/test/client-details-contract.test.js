import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as projections from '../studio-view-model.js';

const source = readFileSync(new URL('../client-next.js', import.meta.url), 'utf8');
const all = node => !node || typeof node !== 'object' ? [] : [node, ...(node.children ?? []).flat(Infinity).flatMap(all)];
let instance = 0;
function details(record, extra = {}) {
  const states = []; let cursor = 0; const instanceId = `fixture-${++instance}`;
  const React = { Fragment: 'fragment', useId: () => instanceId, useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], next => { states[index] = typeof next === 'function' ? next(states[index]) : next; }]; }, useEffect() {} };
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const calls = [];
  const context = { React, h, ...projections, t: key => key, status: value => value, bounded: JSON.stringify, pretty: JSON.stringify,
    ACTIVE: ['running', 'waiting_input', 'paused', 'recovery_required'], window: { confirm: () => true },
    call: async (action, input) => { calls.push({ action, input }); },
    button: (label, onClick, options = {}) => h('button', { onClick, ...options }, label),
    field: (label, value, onChange) => h('input', { label, value, onChange }), area: (label, value, onChange) => h('textarea', { label, value, onChange }), choose: () => null };
  vm.createContext(context);
  vm.runInContext(`${source.slice(source.indexOf('      function RunViewer('), source.indexOf('      function Assistant('))}\nthis.View = RunViewer;`, context);
  const props = { record, artifacts: [], messages: [], executions: [], pendingCommands: [], busy: false, work: fn => fn(), refresh: async () => {}, onClose() {}, ...extra };
  return { calls, render() { cursor = 0; return context.View(props); }, async click(tree, label) { const found = all(tree).find(node => node.type === 'button' && node.children.flat(Infinity).includes(label)); assert.ok(found, `button ${label}`); await found.props.onClick(); } };
}
const run = () => ({ id: 'run', revision: 7, status: 'waiting_input', inputHash: 'run-input', snapshot: { item: { cwd: 'C:/fixture' }, workflow: { nodes: [{ id: 'gate', type: 'approval', label: 'Gate', config: { prompt: 'Review exact result' } }] } }, nodes: { gate: { status: 'waiting_input', attempt: 2, attemptId: 'a2', inputHash: 'i2' } }, events: [] });

test('client imports shipped pure view model and keeps the same details component on board and chat', () => {
  assert.match(source, /import\s+\{[^}]*buildDefinitionView[^}]*\}\s+from\s+['"]\.\/studio-view-model\.js['"]/s);
  assert.equal((source.match(/h\(RunViewer, /g) ?? []).length, 2);
});

test('definition version selection uses only matching server records and never fabricates a hash', () => {
  let selection = ''; let choice;
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const context = { ...projections, h, React: { useState: () => [selection, value => { selection = value; }] }, t: key => key,
    revisions: (data, kind) => kind === 'team' ? data.teamRevisions : data.workflowRevisions, bounded: JSON.stringify,
    choose: (label, value, options, onChange) => { choice = { value, options, onChange }; return h('select', { value }); } };
  vm.createContext(context);
  vm.runInContext(`${source.slice(source.indexOf('      function DefinitionLifecycle('), source.indexOf('      function freshItem('))}\nthis.View = DefinitionLifecycle;`, context);
  const data = { teamRevisions: [{ id: 'd-r1', draftId: 'd', revision: 1, contentHash: 'server-hash', team: { name: 'Original' } }, { id: 'd-r2', draftId: 'd', revision: 2, team: { name: 'Second' } }, { id: 'other-r9', draftId: 'other', revision: 9, team: {} }] };
  const props = { data, kind: 'team', record: { id: 'd', revision: 4, team: { name: 'Draft' } } };
  let tree = context.View(props);
  assert.equal(choice.value, 'd-r2'); assert.equal(choice.options.length, 2);
  assert.ok(all(tree).some(node => node.children.includes('draftRevision4')));
  assert.ok(all(tree).some(node => node.children.includes('hashUnavailable')));
  choice.onChange('d-r1'); tree = context.View(props);
  assert.ok(all(tree).some(node => node.children.includes('server-hash')));
  assert.equal(props.record.revision, 4);
  assert.equal(data.teamRevisions[0].id, 'd-r1');
});

test('shared details exposes five tabs without launching backend work on render or navigation', async () => {
  const view = details(run()); let tree = view.render();
  for (const tab of ['overview', 'tasks', 'messages', 'artifacts', 'history']) {
    assert.ok(all(tree).some(node => node.props.role === 'tab' && node.children.includes(tab)), tab);
    await view.click(tree, tab); tree = view.render();
    assert.ok(all(tree).some(node => node.props.role === 'tabpanel' && node.props['data-details-tab'] === tab));
  }
  assert.deepEqual(view.calls, []);
});

test('same run in board and chat has independent accessible tab identities', () => {
  const board = all(details(run()).render()).map(node => node.props.id).filter(Boolean);
  const chat = all(details(run()).render()).map(node => node.props.id).filter(Boolean);
  assert.ok(board.length > 0);
  assert.deepEqual(board.filter(id => chat.includes(id)), []);
});

test('overview shows frozen item criteria and pinned revision identity before a result exists', () => {
  const record = run();
  record.snapshot.item = { title: 'Frozen task', criteria: 'Check the exact input', teamRevisionId: 'team-r2', workflowRevisionId: 'flow-r3' };
  const tree = details(record).render();
  for (const value of ['Frozen task', 'Check the exact input', 'team-r2', 'flow-r3', 'run-input']) {
    assert.ok(all(tree).some(node => node.children.includes(value)), value);
  }
});

test('overview awaiting-you retains exact existing gate decision binding', async () => {
  const view = details(run()); const tree = view.render();
  assert.ok(all(tree).some(node => node.type === 'h3' && node.children.includes('awaitingYou')));
  await view.click(tree, 'approve');
  assert.equal(view.calls[0].action, 'decide');
  assert.deepEqual(JSON.parse(JSON.stringify(view.calls[0].input)), { runId: 'run', nodeId: 'gate', attemptId: 'a2', inputHash: 'i2', approved: true });
});

test('existing command approval remains user-clicked with exact server command ID', async () => {
  const record = run(); record.status = 'running'; record.snapshot.workflow.nodes = []; record.nodes = {};
  const view = details(record, { pendingCommands: [{ id: 'command-7', runId: record.id, nodeId: 'work', attemptId: 'a1', inputHash: 'i1', status: 'pending', cwd: 'C:/fixture', command: 'test-script' }] });
  const tree = view.render(); assert.deepEqual(view.calls, []);
  await view.click(tree, 'approve');
  assert.deepEqual(JSON.parse(JSON.stringify(view.calls[0])), { action: 'approve_command', input: { id: 'command-7', approved: true } });
});

test('legacy pause/resume retains revision CAS and stop controls', async () => {
  const record = run(); record.status = 'paused';
  const view = details(record); const tree = view.render();
  await view.click(tree, 'resume');
  assert.deepEqual(JSON.parse(JSON.stringify(view.calls[0])), { action: 'resume_run', input: { id: 'run', expectedRevision: 7 } });
  await view.click(tree, 'stop');
  assert.deepEqual(JSON.parse(JSON.stringify(view.calls[1])), { action: 'stop_run', input: { id: 'run', expectedRevision: 7 } });
});

test('task tab renders projected inner identity without creating editable outer tasks', async () => {
  const view = details(run(), { executions: [{ id: 'inner', runId: 'run', nodeId: 'gate', attemptId: 'a2', tasks: [{ id: 'native-task', status: 'running' }] }] });
  let tree = view.render(); await view.click(tree, 'tasks'); tree = view.render();
  assert.ok(all(tree).some(node => node.children.includes('native-task')));
  assert.deepEqual(view.calls, []);
  assert.ok(!all(tree).some(node => node.type === 'button' && node.children.includes('start')));
});

test('uncertain effects retain explicit reconciliation evidence and revision CAS', async () => {
  const record = run(); record.status = 'recovery_required'; record.error = 'UNCERTAIN_EFFECT';
  const view = details(record); let tree = view.render();
  const action = all(tree).find(node => node.type === 'button' && node.children.includes('reconcileAction'));
  assert.equal(action.props.disabled, true); assert.deepEqual(view.calls, []);
  all(tree).find(node => node.type === 'textarea' && node.props.label === 'reconcileEvidence').props.onChange('Inspected effects');
  all(tree).find(node => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  tree = view.render(); await view.click(tree, 'reconcileAction');
  assert.deepEqual(JSON.parse(JSON.stringify(view.calls[0])), { action: 'reconcile_run', input: { id: 'run', expectedRevision: 7, reconciled: true, evidence: 'Inspected effects', mode: 'retry' } });
});

test('messages projection keeps transport-only evidence and exact run ownership payload', async () => {
  const record = run(); record.status = 'running';
  const view = details(record, { messages: [{ id: 'receipt', status: 'accepted', from: 'lead', target: 'worker', content: 'hello', readAt: 123 }] });
  let tree = view.render(); await view.click(tree, 'messages'); tree = view.render();
  assert.ok(all(tree).some(node => node.children.includes('deliveryAccepted')));
  assert.ok(!all(tree).some(node => node.children.includes('read')));
  const input = all(tree).find(node => node.type === 'textarea' && node.props.label === 'message');
  input.props.onChange('question'); tree = view.render(); await view.click(tree, 'send');
  assert.deepEqual(JSON.parse(JSON.stringify(view.calls[0])), { action: 'send_run_message', input: { runId: 'run', target: 'lead', kind: 'question', content: 'question' } });
});
