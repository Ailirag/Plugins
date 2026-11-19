import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../client-next.js', import.meta.url), 'utf8');
const editorSource = await readFile(new URL('../client-team-editor.js', import.meta.url), 'utf8');
const drawerSource = await readFile(new URL('../client-detail-drawer.js', import.meta.url), 'utf8');
test('team editor exposes an explicit total quota separately from output cap', () => {
  assert.match(source, /maxTotalTokens/);
  assert.match(source, /Общий лимит токенов/);
  assert.match(editorSource, /limits\.maxTotalTokens/);
});
test('quarantine envelopes are handled before run/artifact rendering', () => {
  assert.match(source, /function StorageUnavailable/);
  assert.match(source, /value\.readOnly \|\| value\.recoveryRequired/);
  assert.match(source, /setRun\(null\)/);
});
test('board uses dedicated accessible move component and exact server action projections', () => {
  assert.match(source, /createTaskBoard/);
  assert.match(source, /actionsByItem: data\.itemActions/);
});
test('native team plan review uses exact reviewed decision payload', () => {
  assert.match(source, /createPlanReview/);
  assert.match(source, /state\?\.waitingInput\?\.kind === 'team-plan'/);
});
test('return navigation resolves the current card after a running-to-review remount', () => {
  const start = source.indexOf('function backToCard()');
  const end = source.indexOf('function openItemEditor', start);
  assert.ok(start >= 0 && end > start);
  const build = new Function('document', 'selectedItemId', 'returnFocus', `${source.slice(start, end)}; return backToCard;`);
  let focused = 0, scrolled = 0;
  const live = { dataset: { taskInspect: 'item' }, focus() { focused++; }, scrollIntoView() { scrolled++; } };
  const stale = { isConnected: false, focus() { throw Error('Disconnected button used'); } };
  build({ querySelectorAll: () => [live] }, 'item', { current: stale })();
  assert.equal(focused, 1); assert.equal(scrolled, 1);
  build({ querySelectorAll: () => [] }, 'item', { current: stale })();
});
test('details use a controlled drawer that does not refocus on background record refresh', () => {
  assert.ok(source.includes('h(DetailDrawer, { open: !!run'));
  assert.ok(source.includes('returnFocus: backToCard'));
  assert.ok(drawerSource.includes('}, [open])'));
  assert.ok(!source.includes('setDetailNavigation'));
});
