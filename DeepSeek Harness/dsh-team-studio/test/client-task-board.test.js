import test from 'node:test';
import assert from 'node:assert/strict';
import { boardText, createTaskBoard } from '../client-task-board.js';

function harness(overrides = {}) {
  const slots = []; let cursor = 0;
  const React = {
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
  };
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== null && x !== false && x !== undefined) });
  const Component = createTaskBoard({ React, h, t: key => key, status: value => value, humanError: error => `Readable: ${error.message}` });
  const calls = [];
  const item = { id: 'private-item-id', revision: 7, title: 'Ship accessible board', description: 'Keyboard and pointer', status: 'backlog', priority: 3, teamRevisionId: 'team-id' };
  let props = { items: [item], runs: [], teamRevisions: [{ id: 'team-id', revision: 2, team: { name: 'Product team' } }], actionsByItem: { [item.id]: { expectedRevision: 7, move: { allowed: true, targets: ['ready', 'blocked'] }, edit: { allowed: true }, start: { allowed: true }, accept: { allowed: false } } }, onMove: async dto => { calls.push(dto); }, ...overrides };
  const render = changes => { props = { ...props, ...changes }; cursor = 0; return Component(props); };
  return { render, calls, item, get props() { return props; } };
}
function all(tree, predicate) {
  if (!tree || typeof tree !== 'object') return [];
  return [...(predicate(tree) ? [tree] : []), ...tree.children.flatMap(child => all(child, predicate))];
}
const find = (tree, predicate) => all(tree, predicate)[0];
const select = tree => find(tree, node => node.type === 'select' && node.props['data-task-move']);
const handle = tree => find(tree, node => node.props.className === 'task-drag-handle');
const column = (tree, name) => find(tree, node => node.props['data-column'] === name);
const text = tree => typeof tree === 'object' ? tree.children.map(text).join(' ') : String(tree);
const chip = (tree, key) => find(tree, n => n.props['data-board-filter'] === key);
const cards = tree => all(tree, n => n.type === 'article');

test('overview counts use run state; service records are explained, recoverable and never mutated', () => {
  const board = harness();
  const items = ['waiting', 'working', 'result', 'problem', 'idle', 'service'].map((id, i) => ({ ...board.item, id, title: id === 'service' ? '[E5 smoke] keep me' : id, status: id === 'service' ? 'done' : 'backlog', history: id === 'service' ? ['service-history'] : [], activeRunId: i < 4 ? id : null }));
  const original = JSON.stringify(items);
  let tree = board.render({ items, runs: [{ id: 'waiting', status: 'waiting_input' }, { id: 'working', status: 'running' }, { id: 'result', status: 'succeeded' }, { id: 'problem', status: 'failed' }, { id: 'service-history', status: 'succeeded' }] });
  assert.equal(cards(tree).length, 5);
  assert.match(text(chip(tree, 'all')), /5/);
  for (const key of ['working', 'awaiting', 'results', 'problems']) assert.match(text(chip(tree, key)), /1/);
  assert.match(text(tree), /1.*service|service.*1/i);
  chip(tree, 'awaiting').props.onClick(); tree = board.render(); assert.equal(cards(tree).length, 1); assert.equal(cards(tree)[0].props['data-item-id'], 'waiting');
  chip(tree, 'all').props.onClick(); tree = board.render();
  find(tree, n => n.props.className === 'task-board-service-toggle').props.onClick(); tree = board.render();
  assert.equal(cards(tree).length, 6); assert.equal(JSON.stringify(items), original); assert.equal(board.calls.length, 0);
});

test('search and team filter narrow cards and chip counts, including historical snapshot team', () => {
  const board = harness();
  let tree = board.render({ items: [{ ...board.item, title: 'Find needle', teamRevisionId: 'old-team', history: ['old'] }, { ...board.item, id: 'other', title: 'Other' }], runs: [{ id: 'old', status: 'succeeded', snapshot: { team: { name: 'Historical builders' } } }] });
  assert.match(text(tree), /Historical builders.*Historical version/); assert.doesNotMatch(text(tree), /Published team unavailable/);
  find(tree, n => n.props.className === 'task-board-team-filter').props.onChange({ target: { value: 'old-team' } }); tree = board.render(); assert.equal(cards(tree).length, 1);
  find(tree, n => n.props.className === 'task-board-search').props.onChange({ target: { value: 'no match' } }); tree = board.render(); assert.equal(cards(tree).length, 0); assert.match(text(chip(tree, 'all')), /0/);
});

test('review has exactly one inspect-result primary; accept and edit stay in native details', () => {
  let accepted = 0; let inspected = 0;
  const board = harness({ onInspect: () => inspected++, onAccept: () => accepted++, onEdit() {}, onStart() {} });
  const run = { id: 'result', status: 'succeeded' };
  const tree = board.render({ items: [{ ...board.item, status: 'review', history: [run.id] }], runs: [run], actionsByItem: { [board.item.id]: { ...board.props.actionsByItem[board.item.id], accept: { allowed: true } } } });
  const primaries = all(cards(tree)[0], n => n.type === 'button' && /\bprimary\b/.test(n.props.className ?? ''));
  assert.equal(primaries.length, 1); assert.match(text(primaries[0]), /Review result/); primaries[0].props.onClick(); assert.equal(inspected, 1); assert.equal(accepted, 0);
  const details = find(tree, n => n.props.className === 'task-card-secondary'); assert.equal(details.type, 'details'); assert.match(text(details), /edit/);
  const cardAccept = find(cards(tree)[0], n => n.type === 'button' && n.props['data-card-accept'] === board.item.id);
  assert.ok(cardAccept); cardAccept.props.onClick(); assert.equal(accepted, 1);
  assert.equal(find(details, n => n.type === 'button' && text(n) === 'accept'), undefined);
});

test('errors have readable first line and raw technical details only under disclosure', () => {
  const board = harness(); const raw = 'LIMIT_REACHED\n    at hidden-stack';
  const tree = board.render({ items: [{ ...board.item, status: 'blocked', history: ['bad'] }], runs: [{ id: 'bad', status: 'failed', error: raw }] });
  const summary = find(tree, n => n.props.className === 'task-card-error error small'); assert.doesNotMatch(text(summary), /hidden-stack/);
  assert.match(text(find(tree, n => n.props.className === 'task-card-technical')), /hidden-stack/);
});

test('a fresh idle card does not inherit a past failed run as a current problem', () => {
  const board = harness();
  const tree = board.render({ items: [{ ...board.item, history: ['old'] }], runs: [{ id: 'old', status: 'failed', error: 'OLD_ERROR' }] });
  assert.match(text(chip(tree, 'problems')), /0/);
  assert.equal(find(tree, n => n.props.className === 'task-card-error error small'), undefined);
  assert.match(text(find(tree, n => n.props.className === 'task-card-technical')), /OLD_ERROR/);
});

test('service detection is anchored and case insensitive; ordinary descriptions are not hidden', () => {
  const board = harness(); const titles = ['[Self-test] diagnostics', '[Помощник] proposal', '  [e5 SMOKE] staging', 'Keep [Self-test] explanation', '[Self-testing] real work'];
  let tree = board.render({ items: titles.map((title, i) => ({ ...board.item, id: String(i), title, status: 'done', history: ['completed'] })), runs: [{ id: 'completed', status: 'succeeded' }] });
  assert.equal(cards(tree).length, 2);
  find(tree, n => n.props.className === 'task-board-service-toggle').props.onClick(); tree = board.render(); assert.equal(cards(tree).length, 5);
});

test('service default keeps E5 pending decisions visible and hides only confirmed terminal history', () => {
  const board = harness();
  const fixture = (id, status, runStatus, active = false) => ({ item: { ...board.item, id, title: `[E5 smoke] ${id}`, status, activeRunId: active ? id : null, history: [id] }, run: { id, status: runStatus } });
  const fixtures = [fixture('waiting', 'running', 'waiting_input', true), fixture('working', 'running', 'running', true), fixture('paused', 'blocked', 'paused'), fixture('recovery', 'blocked', 'recovery_required'), fixture('new', 'backlog', 'succeeded'), fixture('ready', 'ready', 'failed'), fixture('pending', 'running', 'pending'), fixture('review-history', 'review', 'succeeded'), fixture('done-history', 'done', 'succeeded'), fixture('blocked-history', 'blocked', 'failed'), fixture('cancelled-history', 'blocked', 'cancelled')];
  const items = [...fixtures.map(f => f.item), { ...board.item, id: 'unknown-active', title: '[Self-test] unknown active', activeRunId: 'unknown' }, { ...board.item, id: 'unknown-history', title: '[Помощник] unknown history', status: 'review', history: ['unknown'] }];
  const original = JSON.stringify(items);
  let tree = board.render({ items, runs: fixtures.map(f => f.run) });
  assert.match(text(chip(tree, 'awaiting')), /2$/);
  assert.equal(cards(tree).length, 9);
  assert.ok(cards(tree).some(card => card.props['data-item-id'] === 'waiting'));
  assert.match(text(find(tree, n => n.props.className?.split(' ').includes('task-board-service-note'))), /^4 /);
  const toggle = () => { find(tree, n => n.props.className === 'task-board-service-toggle').props.onClick(); tree = board.render(); };
  toggle(); assert.equal(cards(tree).length, 13);
  toggle(); assert.equal(cards(tree).length, 9); assert.match(text(chip(tree, 'awaiting')), /2$/);
  assert.equal(JSON.stringify(items), original); assert.equal(board.calls.length, 0);
});

test('hide-empty is optional and dragging restores allowed targets, Escape cancels private gesture', () => {
  const board = harness(); let tree = board.render();
  assert.equal(all(tree, n => !!n.props['data-column']).length, 1);
  assert.equal(find(tree, n => n.type === 'input' && n.props.type === 'checkbox').props.checked, true);
  const dt = start(board, tree); tree = board.render(); assert.equal(all(tree, n => !!n.props['data-column']).length, 6);
  cards(tree)[0].props.onKeyDown({ key: 'Escape' });
  column(tree, 'ready').props.onDrop(event(dt)); assert.equal(board.calls.length, 0);
});

test('empty board retains one Backlog target and completed run badge stays in details only', () => {
  const board = harness(); let tree = board.render({ items: [] });
  assert.equal(all(tree, n => !!n.props['data-column']).length, 1); assert.ok(column(tree, 'backlog'));
  tree = board.render({ items: [{ ...board.item, status: 'review', history: ['result'] }], runs: [{ id: 'result', status: 'succeeded' }] });
  assert.doesNotMatch(text(find(tree, n => n.props.className === 'task-card-summary')), /Run: succeeded/);
  assert.match(text(find(tree, n => n.props.className === 'task-card-secondary')), /Run: succeeded/);
  assert.equal(find(tree, n => n.props.className?.includes('task-board-empty-toggle')).props.className.includes('check'), true);
});

test('active running run takes precedence over historical failure and primary cannot start another run', () => {
  let started = 0; let inspected = 0; const board = harness({ onStart: () => started++, onInspect: () => inspected++ });
  const tree = board.render({ items: [{ ...board.item, activeRunId: 'new', history: ['old'] }], runs: [{ id: 'new', status: 'running' }, { id: 'old', status: 'failed', error: 'OLD' }] });
  assert.match(text(chip(tree, 'working')), /1/); assert.match(text(chip(tree, 'problems')), /0/);
  const primary = find(tree, n => n.props.className === 'primary task-card-primary'); assert.match(text(primary), /Inspect execution/); primary.props.onClick(); assert.equal(inspected, 1); assert.equal(started, 0); assert.doesNotMatch(text(tree), /OLD/);
});

test('English and Russian board dictionaries expose identical nonempty keys', () => {
  assert.deepEqual(Object.keys(boardText.en).sort(), Object.keys(boardText.ru).sort());
  assert.ok(Object.values(boardText.en).every(Boolean)); assert.ok(Object.values(boardText.ru).every(Boolean));
});

test('idle primary and secondary acceptance cannot bypass stale or missing server availability', () => {
  for (const metadata of [undefined, { expectedRevision: 6, start: { allowed: true }, accept: { allowed: true } }, { expectedRevision: 7, start: { allowed: false }, accept: { allowed: false } }]) {
    let calls = 0; const board = harness({ onStart: () => calls++, onAccept: () => calls++, actionsByItem: { 'private-item-id': metadata } });
    let tree = board.render(); const primary = find(tree, n => n.props.className === 'primary task-card-primary');
    assert.equal(primary.props.disabled, true); primary.props.onClick(); assert.equal(calls, 0);
    tree = board.render({ items: [{ ...board.item, status: 'review' }] }); const accept = find(tree, n => n.type === 'button' && n.props['data-card-accept'] === 'private-item-id');
    assert.equal(accept.props.disabled, true); accept.props.onClick(); assert.equal(calls, 0);
  }
});

function transfer() {
  const data = new Map();
  return { files: [], get types() { return [...data.keys()]; }, clearData() { data.clear(); }, setData(key, value) { data.set(key, value); }, getData(key) { return data.get(key) ?? ''; } };
}
const event = dataTransfer => ({ dataTransfer, prevented: false, preventDefault() { this.prevented = true; } });
function start(board, tree = board.render()) { const dt = transfer(); handle(tree).props.onDragStart(event(dt)); return dt; }

test('whole card can start a move from its heading or body, but not from controls', async () => {
  const board = harness(); const tree = board.render(); const article = find(tree, n => n.type === 'article');
  assert.equal(article.props.draggable, true);
  const body = { closest: () => null }; article.props.onPointerDown({ target: body });
  const dt = transfer(); article.props.onDragStart({ ...event(dt), target: body, stopPropagation() {} });
  await column(board.render(), 'ready').props.onDrop(event(dt));
  assert.equal(board.calls.length, 1);
  const control = { closest: () => ({ classList: { contains: () => false } }) };
  article.props.onPointerDown({ target: control }); const denied = { ...event(transfer()), target: control, stopPropagation() {} };
  article.props.onDragStart(denied); assert.equal(denied.prevented, true);
  assert.equal(board.calls.length, 1);
});

test('explicit show-empty exposes six columns, counts, published team name, priority, stable keys; no primary IDs', () => {
  const board = harness(); let tree = board.render();
  find(tree, n => n.type === 'input' && n.props.type === 'checkbox').props.onChange({ target: { checked: false } }); tree = board.render();
  assert.equal(all(tree, node => !!node.props['data-column']).length, 6);
  assert.match(text(column(tree, 'backlog')), /backlog · 1/);
  assert.match(text(tree), /Product team · Published v2/);
  assert.match(text(tree), /Priority: 3/);
  assert.doesNotMatch(text(tree), /private-item-id|team-id/);
  assert.equal(find(tree, node => node.type === 'article').props.key, board.item.id);
  assert.match(handle(tree).props['aria-label'], /Ship accessible board/);
});

test('internal drag highlights only server targets and passes exact CAS revision, never starts or accepts', async () => {
  let starts = 0; let accepts = 0;
  const board = harness({ onStart: () => starts++, onAccept: () => accepts++ });
  const dt = start(board); let tree = board.render();
  assert.match(column(tree, 'ready').props.className, /--allowed/);
  assert.match(column(tree, 'running').props.className, /--forbidden/);
  const over = event(dt); column(tree, 'ready').props.onDragOver(over);
  assert.equal(over.prevented, true); assert.equal(dt.dropEffect, 'move');
  await column(tree, 'ready').props.onDrop(event(dt));
  assert.deepEqual(board.calls, [{ id: board.item.id, expectedRevision: 7, status: 'ready' }]);
  assert.equal(starts + accepts, 0);
  tree = board.render(); assert.equal(all(column(tree, 'backlog'), n => n.type === 'article').length, 1);
  assert.equal(all(column(tree, 'ready'), n => n.type === 'article').length, 0);
  tree = board.render({ items: [{ ...board.item, revision: 8, status: 'ready' }] });
  assert.equal(all(column(tree, 'ready'), n => n.type === 'article').length, 1);
});

test('keyboard select uses same CAS move; ref lock prevents duplicate before rerender', async () => {
  let finish; const calls = [];
  const board = harness({ onMove: dto => { calls.push(dto); return new Promise(resolve => { finish = resolve; }); } });
  const tree = board.render(); const change = () => select(tree).props.onChange({ target: { value: 'ready' } });
  const first = change(); await change();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { id: board.item.id, expectedRevision: 7, status: 'ready' });
  assert.equal(handle(board.render()).props.disabled, true);
  assert.match(text(board.render()), /Saving move/);
  finish(); await first;
  assert.equal(handle(board.render()).props.disabled, false);
});

test('drop and select rapid duplicates share a lock', async () => {
  let finish; let count = 0;
  const board = harness({ onMove: () => { count++; return new Promise(resolve => { finish = resolve; }); } });
  const dt = start(board); const tree = board.render();
  const first = column(tree, 'ready').props.onDrop(event(dt));
  await column(tree, 'ready').props.onDrop(event(dt));
  await select(tree).props.onChange({ target: { value: 'blocked' } });
  assert.equal(count, 1); finish(); await first;
});

test('external text, files, forged internal payloads and mismatched revision are ignored', async () => {
  const board = harness(); let tree = board.render();
  find(tree, n => n.type === 'input' && n.props.type === 'checkbox').props.onChange({ target: { checked: false } }); tree = board.render();
  const external = transfer(); external.setData('text/plain', 'ready');
  await column(tree, 'ready').props.onDrop(event(external));
  external.setData('application/x-dsh-task-card', JSON.stringify({ id: board.item.id, expectedRevision: 7 }));
  await column(tree, 'ready').props.onDrop(event(external));
  let dt = start(board); tree = board.render(); dt.files = [{}];
  await column(tree, 'ready').props.onDrop(event(dt));
  dt = start(board); tree = board.render(); dt.setData('application/x-dsh-task-card', JSON.stringify({ id: board.item.id, expectedRevision: 99 }));
  await column(tree, 'ready').props.onDrop(event(dt));
  assert.equal(board.calls.length, 0);
});

test('forbidden drop is informative and cannot invoke callback even from forged select event', async () => {
  const board = harness(); const dt = start(board); let tree = board.render();
  await column(tree, 'running').props.onDrop(event(dt));
  assert.equal(board.calls.length, 0);
  assert.match(text(board.render()), /server does not allow/);
  await select(tree).props.onChange({ target: { value: 'done' } });
  assert.equal(board.calls.length, 0);
  assert.equal(find(tree, n => n.type === 'option' && n.props.value === 'done').props.disabled, true);
});

test('missing and stale metadata disable dragging and keyboard actions including unknown active run', async () => {
  for (const actionsByItem of [{}, { 'private-item-id': { expectedRevision: 6, move: { allowed: true, targets: ['ready'] }, start: { allowed: true } } }]) {
    const board = harness({ actionsByItem });
    const tree = board.render({ items: [{ ...board.item, activeRunId: 'unknown-run' }] });
    assert.equal(handle(tree).props.draggable, false); assert.equal(select(tree).props.disabled, true);
    assert.match(text(tree), /Refresh|refresh/);
    const drag = event(transfer()); handle(tree).props.onDragStart(drag); assert.equal(drag.prevented, true);
    await select(tree).props.onChange({ target: { value: 'ready' } }); assert.equal(board.calls.length, 0);
  }
});

test('server active lock remains authoritative without local run policy', () => {
  const board = harness({ actionsByItem: { 'private-item-id': { expectedRevision: 7, move: { allowed: false, targets: [], reason: 'active_run' } } } });
  const tree = board.render({ items: [{ ...board.item, activeRunId: 'unknown-run' }] });
  assert.equal(handle(tree).props.draggable, false);
  assert.match(text(tree), /active_run/);
});

test('onMove rejection and reload failure are readable aria-live and preserve old column', async () => {
  for (const message of ['CAS conflict; refresh', 'Reload failed after server ACK']) {
    const board = harness({ onMove: async () => { throw new Error(message); } });
    await select(board.render()).props.onChange({ target: { value: 'ready' } });
    const tree = board.render();
    assert.equal(text(find(tree, node => node.props['aria-live'] === 'polite')), `Readable: ${message}`);
    assert.equal(all(column(tree, 'backlog'), n => n.type === 'article').length, 1);
    assert.equal(handle(tree).props.disabled, false);
  }
});

test('rerender during drag invalidates old revision rather than rebinding to new authority', async () => {
  const board = harness(); const dt = start(board);
  const tree = board.render({ items: [{ ...board.item, revision: 8 }], actionsByItem: { [board.item.id]: { expectedRevision: 8, move: { allowed: true, targets: ['ready'] } } } });
  await column(tree, 'ready').props.onDrop(event(dt));
  assert.equal(board.calls.length, 0); assert.match(text(board.render()), /changed/);
});

test('native plan CTA inspects only and summary uses current published stage labels', () => {
  let inspected = 0;
  const run = { id: 'plan-run', status: 'waiting_input', nodes: { internal: { status: 'waiting_input', waitingInput: { kind: 'team-plan' } } }, snapshot: { workflow: { nodes: [{ id: 'internal', label: 'Prepare implementation' }] } } };
  const board = harness({ runs: [run], onInspect: () => inspected++ });
  const tree = board.render({ items: [{ ...board.item, activeRunId: run.id }] });
  const button = find(tree, n => !!n.props['data-task-inspect']);
  assert.match(text(button), /Review team plan/);
  assert.match(text(tree), /Prepare implementation/);
  button.props.onClick(); assert.equal(inspected, 1); assert.equal(board.calls.length, 0);
});

test('waiting input exposes separate inspection callback with original item and run', () => {
  let inspected; const run = { id: 'run-1', status: 'waiting_input' };
  const board = harness({ runs: [run], onInspect: (...args) => { inspected = args; } });
  const item = { ...board.item, activeRunId: run.id };
  const tree = board.render({ items: [item], selectedItemId: item.id });
  const button = find(tree, node => node.props['data-task-inspect'] === item.id);
  assert.match(text(button), /Awaiting you/); button.props.onClick(); assert.deepEqual(inspected, [item, run]);
  assert.match(find(tree, n => n.type === 'article').props.className, /--selected/);
});

test('activeChat overrides stale blocked failure status and suppresses stale error on card face', () => {
  const sid = 'card-private-item-id-analyst-1234';
  const run = { id: 'run-timeout', status: 'failed', error: 'Run execution time limit reached' };
  const item = { id: 'private-item-id', revision: 7, title: 'Live chat recovery card', description: 'desc', status: 'blocked', priority: 3, teamRevisionId: 'team-id', activeRunId: null, history: [run.id], roleSessions: { analyst: sid } };
  const continued = [];
  const board = harness({
    runs: [run],
    onInspect() {},
    onContinue: (it, opts) => continued.push({ id: it.id, opts }),
  });
  let tree = board.render({
    items: [item],
    activeChatByItem: { [item.id]: { sessionId: sid, at: Date.now() } },
  });
  assert.match(text(chip(tree, 'working')), /1$/);
  assert.match(text(chip(tree, 'problems')), /0$/);
  const pill = find(tree, n => n.props['data-card-status']);
  assert.equal(pill.props['data-card-status'], 'running');
  assert.match(text(pill), /Chat running/);
  assert.equal(find(tree, n => n.props.className === 'task-card-error error small'), undefined);
  assert.equal(all(cards(tree)[0], n => n.type === 'button' && /\bprimary\b/.test(n.props.className ?? '')).length, 1);

  // When active chat finishes, continueStage button renders without breaking single primary CTA contract
  tree = board.render({
    items: [item],
    activeChatByItem: {},
    actionsByItem: {
      [item.id]: {
        expectedRevision: 7,
        move: { allowed: true, targets: ['backlog', 'ready'] },
        edit: { allowed: true },
        start: { allowed: true },
        accept: { allowed: false },
        continueStage: { allowed: true, interruptedNodeId: 'analysis', interruptedLabel: 'Analysis', nextLabel: 'Implement', hasChatTurn: true },
      },
    },
  });
  assert.match(text(chip(tree, 'problems')), /1$/);
  const continueBtn = find(tree, n => n.type === 'button' && n.props['data-continue-adopt'] === item.id);
  assert.ok(continueBtn);
  assert.equal(/\bprimary\b/.test(continueBtn.props.className ?? ''), false);
  continueBtn.props.onClick();
  assert.deepEqual(continued, [{ id: item.id, opts: { adoptChatTurn: true } }]);
  assert.equal(all(cards(tree)[0], n => n.type === 'button' && /\bprimary\b/.test(n.props.className ?? '')).length, 1);
});

test('BUG-04: recovery_required cards group into blocked column matching problems pill, and activeChat blocked moves to running column', () => {
  const board = harness();
  const items = [
    { ...board.item, id: 'rec-1', title: 'Crashed after reboot', status: 'running', activeRunId: 'run-rec' },
    { ...board.item, id: 'blk-chat', title: 'Manual chat recovery', status: 'blocked', activeRunId: null, history: ['run-old'] },
  ];
  const tree = board.render({
    items,
    runs: [
      { id: 'run-rec', status: 'recovery_required', error: 'Host recovery requires manual resume' },
      { id: 'run-old', status: 'failed', error: 'Previous timeout' },
    ],
    activeChatByItem: { 'blk-chat': { sessionId: 'card-blk-chat-dev-1', at: Date.now() } },
  });
  assert.match(text(chip(tree, 'working')), /1$/);
  assert.match(text(chip(tree, 'problems')), /1$/);
  assert.equal(all(column(tree, 'blocked'), n => n.type === 'article' && n.props['data-item-id'] === 'rec-1').length, 1);
  assert.equal(all(column(tree, 'running'), n => n.type === 'article' && n.props['data-item-id'] === 'rec-1').length, 0);
  assert.equal(all(column(tree, 'running'), n => n.type === 'article' && n.props['data-item-id'] === 'blk-chat').length, 1);
});

test('board layout order renders; hidden column keeps a counted one-click reveal', async () => {
  const saved = [];
  const board = harness({
    boardLayouts: { default: { columnOrder: ['done', 'backlog', 'running', 'ready', 'review', 'blocked'], hiddenColumns: ['ready'], customTitles: { backlog: 'Входящие' } } },
    onSaveLayout: async payload => { saved.push(payload); },
  });
  const items = [
    { ...board.item, id: 'a', status: 'backlog' },
    { ...board.item, id: 'b', status: 'running', activeRunId: 'r1', history: ['r1'] },
    { ...board.item, id: 'c', status: 'review', history: ['r2'] },
    { ...board.item, id: 'd', status: 'done', history: ['r3'] },
    { ...board.item, id: 'e', status: 'ready' },
  ];
  let tree = board.render({ items, runs: [] });
  assert.deepEqual(all(tree, n => !!n.props['data-column']).map(n => n.props['data-column']), ['done', 'backlog', 'running', 'review']);
  assert.match(text(column(tree, 'backlog')), /Входящие · 1/);
  assert.equal(find(tree, n => n.props['data-column'] === 'ready'), undefined);
  assert.equal(find(tree, n => n.type === 'article' && n.props['data-item-id'] === 'e'), undefined);
  const reveal = find(tree, n => n.props['data-hidden-cards'] === '1');
  assert.ok(reveal, 'hidden-card counter button renders');
  await reveal.props.onClick();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].scope, 'default');
  assert.equal(saved[0].layout.hiddenColumns, undefined);
  assert.deepEqual(saved[0].layout.columnOrder, ['done', 'backlog', 'running', 'ready', 'review', 'blocked']);
  assert.equal(board.calls.length, 0);
});

test('column header drag-and-drop reorders through onSaveLayout with a dedicated MIME', async () => {
  const saved = [];
  const board = harness({ onSaveLayout: async payload => { saved.push(payload); } });
  let tree = board.render();
  find(tree, n => n.type === 'input' && n.props.type === 'checkbox').props.onChange({ target: { checked: false } });
  tree = board.render();
  const dt = transfer();
  const header = find(tree, n => n.props['data-column-title'] === 'backlog');
  assert.equal(header.props.draggable, true);
  header.props.onDragStart(event(dt));
  tree = board.render();
  const target = column(tree, 'review');
  const over = event(dt);
  target.props.onDragOver(over);
  assert.equal(over.prevented, true); assert.equal(dt.dropEffect, 'move');
  await target.props.onDrop(event(dt));
  assert.deepEqual(saved.at(-1).scope, 'default');
  assert.deepEqual(saved.at(-1).layout.columnOrder, ['ready', 'running', 'backlog', 'review', 'done', 'blocked']);
  assert.equal(saved.at(-1).layout.hideEmpty, false);
  assert.equal(board.calls.length, 0);
});

test('columns panel: visibility, custom titles, move buttons, presets and reset persist', async () => {
  const saved = [];
  const board = harness({ onSaveLayout: async payload => { saved.push(payload); } });
  let tree = board.render();
  find(tree, n => n.props['data-board-columns-toggle'] === 'true').props.onClick();
  tree = board.render();
  assert.equal(all(tree, n => !!n.props['data-layout-col-row']).length, 6);
  find(tree, n => n.props['data-layout-col-visible'] === 'ready').props.onChange({ target: { checked: false } });
  assert.deepEqual(saved.at(-1).layout.hiddenColumns, ['ready']);
  find(tree, n => n.props['data-layout-col-title'] === 'backlog').props.onChange({ target: { value: 'Входящие' } });
  tree = board.render();
  find(tree, n => n.props['data-layout-col-title'] === 'backlog').props.onBlur();
  assert.equal(saved.at(-1).layout.customTitles.backlog, 'Входящие');
  find(tree, n => n.props['data-layout-col-up'] === 'running').props.onClick();
  assert.deepEqual(saved.at(-1).layout.columnOrder, ['backlog', 'running', 'ready', 'review', 'done', 'blocked']);
  find(tree, n => n.props['data-layout-preset'] === 'kanban').props.onClick();
  assert.deepEqual(saved.at(-1).layout.hiddenColumns, ['ready', 'running']);
  find(tree, n => n.props['data-layout-reset'] === 'true').props.onClick();
  assert.equal(saved.at(-1).layout, null);
});

test('team filter switches layout scope to team:<draftId> with default-scope inheritance', async () => {
  const saved = [];
  const teamRev = { id: 'team-id', draftId: 'team-1', revision: 2, team: { name: 'Product team' } };
  const board = harness({
    teamRevisions: [teamRev],
    boardLayouts: { default: { hiddenColumns: ['ready'] }, 'team:team-1': { hideEmpty: false } },
    onSaveLayout: async payload => { saved.push(payload); },
  });
  let tree = board.render();
  find(tree, n => n.props.className === 'task-board-team-filter').props.onChange({ target: { value: 'team-id' } });
  tree = board.render();
  assert.deepEqual(all(tree, n => !!n.props['data-column']).map(n => n.props['data-column']), ['backlog', 'running', 'review', 'done', 'blocked']);
  find(tree, n => n.props['data-board-columns-toggle'] === 'true').props.onClick();
  tree = board.render();
  find(tree, n => n.props['data-layout-col-visible'] === 'backlog').props.onChange({ target: { checked: false } });
  assert.equal(saved.at(-1).scope, 'team:team-1');
  assert.deepEqual(saved.at(-1).layout.hiddenColumns, ['ready', 'backlog']);
});

test('cards show column-entry time and columns sort newest first', () => {
  const board = harness();
  const old = { ...board.item, id: 'old-card', status: 'backlog', statusChangedAt: Date.now() - 5 * 86400000 };
  const fresh = { ...board.item, id: 'fresh-card', status: 'backlog', statusChangedAt: Date.now() };
  const tree = board.render({ items: [old, fresh] });
  const badges = all(tree, n => n.props['data-card-time']);
  assert.equal(badges.length, 2);
  assert.match(text(badges.find(n => n.props['data-card-time'] === String(old.statusChangedAt))), /5 d/);
  assert.match(text(badges.find(n => n.props['data-card-time'] === String(fresh.statusChangedAt))), /now/);
  const order = all(column(tree, 'backlog'), n => n.type === 'article').map(n => n.props['data-item-id']);
  assert.deepEqual(order, ['fresh-card', 'old-card']);
});

test('archived cards leave the board, appear under Archive and restore via callback', async () => {
  const restored = [];
  const board = harness({ onRestoreArchive: async item => { restored.push(item.id); } });
  const archivedItem = { ...board.item, id: 'gone', status: 'done', archivedAt: Date.now() - 7200000, statusChangedAt: Date.now() - 3 * 86400000 };
  let tree = board.render({ items: [board.item, archivedItem] });
  assert.equal(find(tree, n => n.props['data-archived'] === 'true'), undefined);
  assert.equal(all(tree, n => n.type === 'article').length, 1);
  const toggle = find(tree, n => n.props['data-archive-toggle'] === 'true');
  assert.match(text(toggle), /1/);
  toggle.props.onClick();
  tree = board.render();
  assert.equal(find(tree, n => n.props['data-archived'] === 'true') != null, true);
  assert.equal(all(tree, n => n.type === 'article').length, 1);
  await find(tree, n => n.props['data-restore-archive'] === 'gone').props.onClick();
  assert.deepEqual(restored, ['gone']);
});

test('archive-days setting row persists through onSaveSettings', async () => {
  const saved = [];
  const board = harness({ boardSettings: { archiveAfterDays: 7 }, onSaveSettings: async s => { saved.push(s); } });
  let tree = board.render();
  find(tree, n => n.props['data-board-columns-toggle'] === 'true').props.onClick();
  tree = board.render();
  const input = find(tree, n => n.props['data-archive-days'] === 'true');
  assert.equal(input.props.value, '7');
  input.props.onChange({ target: { value: '14' } });
  tree = board.render();
  find(tree, n => n.props['data-archive-days'] === 'true').props.onBlur();
  assert.deepEqual(saved, [{ archiveAfterDays: 14 }]);
  find(tree, n => n.props['data-archive-days'] === 'true').props.onChange({ target: { value: '0' } });
  tree = board.render();
  find(tree, n => n.props['data-archive-days'] === 'true').props.onBlur();
  assert.deepEqual(saved.at(-1), {});
});


test('hide-empty hides empty role columns while populated ones stay', () => {
  const board = harness({
    teamRevisions: [{ id: 'team-id', draftId: 'team-1', revision: 1, team: { name: 'Kanban team', kanbanColumns: [
      { id: 'analysis', title: 'Анализ', role: 'analyst' },
      { id: 'develop', title: 'Разработка', role: 'developer' },
    ] } }],
  });
  const tree = board.render({ items: [{ ...board.item, status: 'col:analysis' }] });
  assert.deepEqual(all(tree, n => !!n.props['data-column']).map(n => n.props['data-column']), ['backlog', 'col:analysis']);
});