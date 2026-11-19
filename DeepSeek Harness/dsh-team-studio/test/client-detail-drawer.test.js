import test from 'node:test';
import assert from 'node:assert/strict';
import { createDetailDrawer, drawerText } from '../client-detail-drawer.js';

function harness(initial = {}) {
  const slots = [], effects = [], added = [], removed = [], listeners = new Map();
  let cursor = 0, tree, closes = 0;
  const doc = {
    activeElement: null,
    defaultView: { getComputedStyle: node => ({ visibility: node.visibility ?? 'visible' }) },
    addEventListener(...args) { added.push(args); listeners.set(args[0], args[1]); },
    removeEventListener(...args) { removed.push(args); assert.equal(listeners.get(args[0]), args[1]); listeners.delete(args[0]); },
  };
  function element(type, props = {}) {
    return { type, props, ownerDocument: doc, isConnected: true, tabIndex: props.tabIndex ?? (type === 'button' || type === 'input' ? 0 : -1), disabled: !!props.disabled,
      focus() { doc.activeElement = this; },
      getClientRects() { return this.hidden ? [] : [{}]; },
      closest() { return this.inert || this.hiddenAncestor ? {} : null; },
      matches() { return !!this.disabledFieldset; },
      querySelectorAll() { return all(this).slice(1).filter(n => n.tabIndex >= 0 || n.type === 'button' || n.type === 'input'); },
      children: [],
    };
  }
  const opener = element('button'); opener.focus();
  const React = {
    useRef(initialValue) { const i = cursor++; return slots[i] ??= { current: initialValue }; },
    useEffect(fn, deps) {
      const i = cursor++; const prior = slots[i];
      if (!prior || deps.some((v, j) => v !== prior.deps[j])) effects.push(() => {
        prior?.cleanup?.(); slots[i] = { deps, cleanup: fn() };
      });
    },
  };
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false) });
  const Component = createDetailDrawer({ React, h, t: key => key });
  let props = { open: true, title: 'Details', onClose: () => { closes++; return false; }, children: h('input', { id: 'editor' }), ...initial };
  function mount(v) {
    if (!v || typeof v !== 'object') return v;
    const node = element(v.type, v.props); node.children = v.children.map(mount);
    if (v.props.ref) v.props.ref.current = node;
    return node;
  }
  const render = changes => { props = { ...props, ...changes }; cursor = 0; tree = mount(Component(props)); while (effects.length) effects.shift()(); return tree; };
  const key = (key, options = {}) => {
    const event = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...options };
    listeners.get('keydown')?.(event); return event;
  };
  return { render, key, doc, opener, added, removed, listeners, h, get closes() { return closes; },
    unmount() { slots.forEach(slot => { slot?.cleanup?.(); if (slot?.cleanup) slot.cleanup = null; }); },
  };
}
function all(tree) { return !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(all)]; }
const find = (tree, type) => all(tree).find(n => n.type === type);

test('controlled accessible dialog labels heading and focuses it; closed renders nothing', () => {
  const app = harness(); const tree = app.render();
  const dialog = find(tree, 'section'), heading = find(tree, 'h2');
  assert.equal(dialog.props.role, 'dialog'); assert.equal(dialog.props['aria-modal'], true);
  assert.equal(dialog.props['aria-labelledby'], heading.props.id);
  assert.equal(app.doc.activeElement, heading); assert.equal(heading.tabIndex, -1);
  assert.equal(find(tree, 'button').props.type, 'button');
  assert.equal(find(tree, 'button').props['aria-label'], drawerText.en.drawerClose);
  assert.equal(app.render({ open: false }), null); assert.equal(app.doc.activeElement, app.opener);
});

test('Escape respects defaultPrevented; rejected parent close leaves dialog and focus intact', () => {
  const app = harness(); const tree = app.render(); const heading = app.doc.activeElement;
  app.key('Escape', { defaultPrevented: true }); assert.equal(app.closes, 0);
  app.key('Enter'); assert.equal(app.closes, 0);
  assert.equal(app.key('Escape').defaultPrevented, true); assert.equal(app.closes, 1);
  assert.equal(app.doc.activeElement, heading); assert.equal(app.removed.length, 0);
  find(tree, 'button').props.onClick(); assert.equal(app.closes, 2);
  assert.equal(app.listeners.size, 1); app.unmount();
});

test('backdrop closes only for exact target and never for dialog or child bubbling', () => {
  const app = harness(); const tree = app.render();
  tree.props.onClick({ target: find(tree, 'input'), currentTarget: tree });
  tree.props.onClick({ target: find(tree, 'section'), currentTarget: tree });
  assert.equal(app.closes, 0);
  tree.props.onClick({ target: tree, currentTarget: tree }); assert.equal(app.closes, 1); app.unmount();
});

test('Tab and Shift+Tab cycle actual dialog controls and recover escaped focus', () => {
  const app = harness(); const tree = app.render(); const close = find(tree, 'button'), input = find(tree, 'input');
  assert.equal(app.key('Tab').defaultPrevented, true); assert.equal(app.doc.activeElement, close);
  app.key('Tab'); assert.equal(app.doc.activeElement, input);
  app.key('Tab'); assert.equal(app.doc.activeElement, close);
  app.key('Tab', { shiftKey: true }); assert.equal(app.doc.activeElement, input);
  app.opener.focus(); app.key('Tab'); assert.equal(app.doc.activeElement, close);
  app.opener.focus(); app.key('Tab', { shiftKey: true }); assert.equal(app.doc.activeElement, input);
  app.key('Tab', { defaultPrevented: true }); assert.equal(app.doc.activeElement, input);
  app.unmount();
});

test('live tab stops exclude hidden, inert, disabled and negative tabindex controls', () => {
  const app = harness(); const tree = app.render(); const input = find(tree, 'input'), close = find(tree, 'button');
  for (const flag of ['hidden', 'inert', 'disabled', 'disabledFieldset', 'hiddenAncestor']) {
    input[flag] = true; close.focus(); app.key('Tab'); assert.equal(app.doc.activeElement, close, flag); input[flag] = false;
  }
  input.visibility = 'hidden'; close.focus(); app.key('Tab'); assert.equal(app.doc.activeElement, close);
  input.visibility = 'visible'; input.tabIndex = -1; app.key('Tab'); assert.equal(app.doc.activeElement, close);
  close.disabled = true; app.key('Tab'); assert.equal(app.doc.activeElement, find(tree, 'h2'));
  app.unmount();
});

test('positive tabindex order and dynamically removed descendants are respected', () => {
  const app = harness(); const tree = app.render(); const dialog = find(tree, 'section'), input = find(tree, 'input'), close = find(tree, 'button');
  input.tabIndex = 2; app.key('Tab'); assert.equal(app.doc.activeElement, input);
  app.key('Tab'); assert.equal(app.doc.activeElement, close);
  dialog.children[1].children = []; app.key('Tab'); assert.equal(app.doc.activeElement, close); app.unmount();
});

test('listener callback and capture flag are removed exactly; closed mounts install nothing', () => {
  const app = harness({ open: false }); app.render(); assert.equal(app.added.length, 0);
  app.render({ open: true }); assert.equal(app.added.length, 1);
  app.render({ title: 'New heading' }); assert.equal(app.added.length, 1); assert.equal(app.removed.length, 0);
  app.render({ open: false }); assert.deepEqual(app.removed[0], app.added[0]);
  assert.equal(app.added[0][2], false); app.unmount(); assert.equal(app.removed.length, 1);
  app.render({ open: true }); assert.equal(app.added.length, 2); app.unmount();
  assert.deepEqual(app.removed[1], app.added[1]); assert.equal(app.listeners.size, 0);
});

test('unmount restores connected opener; disconnected opener is not focused', () => {
  const app = harness(); app.render(); app.unmount(); assert.equal(app.doc.activeElement, app.opener);
  const other = harness(); other.render(); other.opener.isConnected = false;
  const active = other.doc.activeElement; other.unmount(); assert.equal(other.doc.activeElement, active);
});

test('latest parent callback resolves current DOM on close without effect churn', () => {
  let restored = 0, closed = 0;
  const app = harness({ returnFocus: () => { throw new Error('stale callback'); } }); app.render();
  app.render({ onClose: () => { closed++; return false; }, returnFocus: () => { restored++; } });
  app.key('Escape'); assert.equal(closed, 1); assert.equal(restored, 0);
  assert.equal(app.added.length, 1); app.render({ open: false }); assert.equal(restored, 1);
  app.unmount(); assert.equal(restored, 1);
});
