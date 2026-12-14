import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { apply } from '../index-next.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { validateTeamNext } from '../definitions.js';
import { createTaskBoard } from '../client-task-board.js';
import { createBoardSeats } from '../client-board-seats.js';

const h = (type, props, ...children) => ({
  type,
  props: props ?? {},
  children: children.flat(Infinity).filter(x => x !== null && x !== false && x !== undefined),
});
function all(tree, pred = () => true) {
  if (!tree || typeof tree !== 'object') return [];
  return [...(pred(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(c => all(c, pred))];
}
const find = (tree, pred) => all(tree, pred)[0];
const textOf = node => (!node || typeof node !== 'object') ? String(node ?? '') : node.children.map(textOf).join(' ');

test('StudioService exposes deduplicated Harness workspaces to UI only and adopts cwd on user save_item', async t => {
  let persisted = initialState();
  const createdWorkspaces = [];
  const workspaces = [
    { id: 'ws-old', title: 'older-repo', path: 'C:\\projects\\older-repo', updatedAt: '2026-10-01T10:00:00Z', sessionIds: [] },
    { id: 'ws-new', title: 'tracker-helper', path: 'H:\\1C\\xml\\GT\\prod\\yandex-tracker-helper', updatedAt: '2026-11-17T12:00:00Z', sessionIds: ['chat-1'] },
  ];
  const store = new StudioStore({
    global: { get: () => structuredClone(persisted), set: async v => { persisted = structuredClone(v); } },
  });
  const ctx = {
    on: () => () => {},
    get: name => name === 'workspaceRegistry'
      ? {
          list: () => workspaces,
          create: async (dirPath, title) => {
            createdWorkspaces.push({ dirPath, title });
            const ws = { id: `ws-${createdWorkspaces.length}`, path: dirPath, title, updatedAt: new Date().toISOString(), sessionIds: [] };
            workspaces.push(ws);
            return ws;
          },
        }
      : name === 'directoryPicker'
        ? { capability: () => ({ kind: 'native', pick: async () => 'C:\\picked' }) }
        : undefined,
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: { defaultDirectory: 'C:\\default-ws', ensure: async () => 'C:\\default-ws' },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    fs: { resolve: async p => path.resolve(p), processPath: p => p },
    logger: { error() {}, warn() {} },
  };
  const service = new StudioService(ctx, { store, sessionFirst: true });
  t.after(() => service.close());
  await service.initialize();

  const team = validateTeamNext({
    name: 'Test Team',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Coordinate', tools: ['read'] },
    roles: [{ name: 'analyst', provider: 'p', model: 'm', prompt: 'Analyze', tools: ['read'] }],
    policy: { mode: 'analysis' },
    limits: { maxTotalTokens: 16000 },
  });
  const draft = await store.saveTeam({ expectedRevision: 0, team });
  const rev = await store.publishTeam({ id: draft.id, expectedRevision: draft.revision });

  // Duplicate path formatting in item cwd should deduplicate against workspaceRegistry
  await store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Recent folder card',
      description: 'Inspect',
      criteria: 'Done',
      cwd: 'h:\\1c\\xml\\gt\\prod\\yandex-tracker-helper\\',
      originSessionId: 'agent-1',
      teamRevisionId: rev.id,
      context: { text: '', files: [] },
    },
  });
  await store.saveItem({
    expectedRevision: 0,
    item: {
      title: '[Self-test] should be skipped as recent',
      description: 'Service task',
      criteria: 'Done',
      cwd: 'C:\\service-only',
      teamRevisionId: rev.id,
      context: { text: '', files: [] },
    },
  });

  // Save a brand new item as user -> should call workspaceRegistry.create
  await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Custom folder task',
      description: 'Check custom folder',
      criteria: 'Ok',
      cwd: 'C:\\custom\\repo',
      teamRevisionId: rev.id,
      context: { text: '', files: [] },
    },
  }, 'user');
  assert.equal(createdWorkspaces.length, 1);
  assert.equal(createdWorkspaces[0].dirPath, 'C:\\custom\\repo');

  const userCatalog = await service.operate('catalog', {}, 'user');
  assert.equal(userCatalog.directoryPickerKind, 'native');
  assert.equal(userCatalog.workspaces[0].path, 'C:\\custom\\repo');
  assert.equal(userCatalog.workspaces[1].path, 'H:\\1C\\xml\\GT\\prod\\yandex-tracker-helper');
  assert.ok(userCatalog.workspaces.some(w => w.path === 'C:\\default-ws' && w.source === 'default'));
  assert.ok(!userCatalog.workspaces.some(w => w.path === 'C:\\service-only'));
  assert.equal(userCatalog.workspaces.filter(w => /yandex-tracker-helper/i.test(w.path)).length, 1);

  const caller = { id: 'agent-1', session: { id: 'agent-1' } };
  ctx.agents = { get: id => id === 'agent-1' ? caller : undefined };
  const agentCatalog = await service.agentOperate('catalog', {}, caller);
  assert.equal(Object.hasOwn(agentCatalog, 'workspaces'), false);
  assert.equal(Object.hasOwn(agentCatalog, 'directoryPickerKind'), false);
});

test('/team-studio/api supports session_workspace, pick_directory, and browse_directory', async t => {
  let pickerKind = 'native';
  const tables = new Map();
  const routes = new Map();
  const browserPeer = { principal: { kind: 'owner' } };
  const cleanups = [];
  const workspaces = [
    { id: 'ws-a', title: 'Alpha', path: 'C:\\alpha', updatedAt: '2026-11-17T08:00:00Z', sessionIds: ['sess-1'] },
  ];
  let persisted = initialState();
  const domain = {
    global: {
      get: () => structuredClone(persisted),
      set: async v => { persisted = structuredClone(v); },
    },
    table(name) {
      if (!tables.has(name)) tables.set(name, new Map());
      const tbl = tables.get(name);
      return {
        entries: () => tbl.entries(),
        keys: () => tbl.keys(),
        get size() { return tbl.size; },
        get: k => tbl.get(k),
        put: async (k, v) => { tbl.set(k, structuredClone(v)); },
        delete: async k => tbl.delete(k),
      };
    },
    close: async () => {},
  };
  const ctx = {
    storageDomain: { open: async () => domain },
    effect: fn => { cleanups.push(fn()); },
    sessionProjections: { register: async () => ({ stateOf: () => ({}), dispose: async () => {} }) },
    on: () => () => {},
    provide: () => {},
    logger: { error() {}, warn() {} },
    agentPresets: { register: async () => () => {} },
    tools: { register: () => () => {} },
    agentTeams: { list: () => [] },
    agents: { get: () => undefined },
    subagents: {},
    workingDirectory: { defaultDirectory: 'C:\\default' },
    fs: {},
    webServer: { register: def => { routes.set(def.path, def); return () => {}; } },
    connection: { browserPeer, admit: () => ({ peer: browserPeer }) },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    get(name) {
      if (name === 'workspaceRegistry') {
        return {
          list: () => workspaces,
          create: async (p, title) => {
            const w = { id: `ws-${workspaces.length + 1}`, path: p, title, updatedAt: '2026-11-17T12:00:00Z', sessionIds: [] };
            workspaces.push(w);
            return w;
          },
        };
      }
      if (name === 'directoryPicker') {
        return {
          capability: () => pickerKind === 'native'
            ? { kind: 'native', pick: async () => 'D:\\repos\\new-picked' }
            : { kind: 'browse', list: async p => ({ path: p || 'D:\\repos', home: 'C:\\Users\\u', crumbs: [{ name: 'repos', path: 'D:\\repos' }], entries: [{ name: 'sub', path: 'D:\\repos\\sub', hidden: false }], truncated: false }) },
        };
      }
      return undefined;
    },
  };
  await apply(ctx);
  t.after(async () => { for (const c of cleanups) await c; });

  const post = async (action, input = {}) => {
    const route = routes.get('/team-studio/api');
    const req = Readable.from([Buffer.from(JSON.stringify({ action, input }))]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json' };
    let code, body;
    const res = { writableEnded: false, writeHead: s => { code = s; }, end: txt => { res.writableEnded = true; body = JSON.parse(txt); } };
    await route.handler(req, res);
    return { code, body };
  };

  const wsRes = await post('session_workspace', { sessionId: 'sess-1' });
  assert.equal(wsRes.code, 200);
  assert.equal(wsRes.body.value.cwd, 'C:\\alpha');
  assert.equal(wsRes.body.value.directoryPickerKind, 'native');

  const pickRes = await post('pick_directory', {});
  assert.equal(pickRes.code, 200);
  assert.equal(pickRes.body.value.picked, 'D:\\repos\\new-picked');
  assert.ok(pickRes.body.value.workspaces.some(w => w.path === 'D:\\repos\\new-picked'));

  pickerKind = 'browse';
  const browseRes = await post('browse_directory', { path: 'D:\\repos' });
  assert.equal(browseRes.code, 200);
  assert.equal(browseRes.body.value.entries[0].name, 'sub');
});

test('TaskBoard renders Duplicate button without adding a second primary CTA', () => {
  const slots = [];
  let cursor = 0;
  const React = {
    useRef(init) { const i = cursor++; return slots[i] ??= { current: init }; },
    useState(init) { const i = cursor++; if (!(i in slots)) slots[i] = init; return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; },
  };
  const cloned = [];
  const Board = createTaskBoard({ React, h, t: k => k, status: v => v, humanError: e => e.message });
  const item = { id: 'card-42', revision: 3, title: 'Review task', description: 'Check modules', criteria: 'Paths valid', status: 'review', history: ['r1'], priority: 7, teamRevisionId: 't1', cwd: 'H:\\repo' };
  const tree = Board({
    items: [item],
    runs: [{ id: 'r1', status: 'succeeded' }],
    teamRevisions: [{ id: 't1', revision: 1, team: { name: 'Team A' } }],
    actionsByItem: { 'card-42': { expectedRevision: 3, move: { allowed: true, targets: ['done'] }, edit: { allowed: false }, start: { allowed: false }, accept: { allowed: true } } },
    onInspect() {},
    onAccept() {},
    onClone: it => cloned.push(it.id),
  });
  const card = find(tree, n => n.type === 'article' && n.props['data-item-id'] === 'card-42');
  assert.ok(card);
  const primaries = all(card, n => n.type === 'button' && /\bprimary\b/.test(n.props.className ?? ''));
  assert.equal(primaries.length, 1);
  const dupBtn = find(card, n => n.type === 'button' && n.props['data-clone-item'] === 'card-42');
  assert.ok(dupBtn);
  dupBtn.props.onClick();
  assert.deepEqual(cloned, ['card-42']);
});

test('Built client-next App & Dock support card prefill and Harness workspace selector', async () => {
  const built = readFileSync(new URL('../lib/client-next.js', import.meta.url), 'utf8');
  const slots = [];
  let cursor = 0;
  let descriptor;
  const storeMap = new Map([['teamStudio.view', 'board']]);
  const React = {
    Fragment: 'fragment',
    createElement: h,
    useId: () => 'id-pw',
    useState(init) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }];
    },
    useRef(init) { const i = cursor++; return slots[i] ??= { current: init }; },
    useEffect() {},
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  };
  const posted = [];
  const mockCatalog = {
    teams: [{ id: 't-draft', revision: 1, team: { name: 'Core Team', coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'p', tools: [] }, roles: [], policy: { mode: 'analysis' }, limits: {} } }],
    teamRevisions: [{ id: 't-rev-1', draftId: 't-draft', revision: 1, team: { name: 'Core Team', coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'p', tools: [] }, roles: [], policy: { mode: 'analysis' }, limits: {} } }],
    workflows: [{ id: 'w-draft', revision: 1, workflow: { name: 'Flow', nodes: [{ id: 's', type: 'start', config: {} }, { id: 'e', type: 'end', config: {} }], edges: [{ id: 'e1', source: 's', target: 'e', when: 'always' }] } }],
    workflowRevisions: [],
    items: [
      {
        id: 'existing-1',
        revision: 4,
        title: 'Existing Tracker Task',
        description: 'Inspect HttpConnector.bsl',
        criteria: 'Include exact line numbers',
        cwd: 'H:\\1C\\xml\\GT\\prod\\yandex-tracker-helper',
        teamRevisionId: 't-rev-1',
        status: 'review',
        priority: 8,
        activeRunId: null,
        history: ['run-old'],
        roleSessions: { lead: 'card-existing-1-lead' },
        reworkCount: 2,
        lastChatTurn: { sessionId: 'card-existing-1-lead', summary: 'old turn', at: 100 },
        context: { text: 'Extra note', files: ['src/HttpConnector.bsl'] },
        updatedAt: 500,
      },
    ],
    itemActions: { 'existing-1': { expectedRevision: 4, move: { allowed: true, targets: ['done'] }, edit: { allowed: true }, start: { allowed: true }, accept: { allowed: true } } },
    runs: [{ id: 'run-old', status: 'succeeded' }],
    workspaces: [
      { id: 'ws-tracker', title: 'yandex-tracker-helper', path: 'H:\\1C\\xml\\GT\\prod\\yandex-tracker-helper', source: 'workspace' },
      { id: 'ws-studio', title: 'dsh-team-studio', path: 'C:\\Users\\to101\\Documents\\deepseek-harness\\default-workspace\\dsh-team-studio', source: 'workspace' },
    ],
    directoryPickerKind: 'native',
    models: [],
  };

  const sandbox = {
    window: {
      __ModuleLoader__: { load(d) { descriptor = d; } },
      addEventListener() {},
      removeEventListener() {},
      localStorage: {
        getItem: k => storeMap.get(k) ?? null,
        setItem: (k, v) => storeMap.set(k, String(v)),
        removeItem: k => storeMap.delete(k),
      },
      dispatchEvent() {},
    },
    CustomEvent: class {},
    document: { activeElement: null, querySelectorAll: () => [] },
    fetch: async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      posted.push(payload);
      if (payload.action === 'catalog') return { ok: true, json: async () => ({ ok: true, value: mockCatalog }) };
      if (payload.action === 'session_workspace') return { ok: true, json: async () => ({ ok: true, value: { cwd: 'H:\\1C\\xml\\GT\\prod\\yandex-tracker-helper', title: 'yandex-tracker-helper', workspaces: mockCatalog.workspaces, directoryPickerKind: 'native' } }) };
      if (payload.action === 'pick_directory') return { ok: true, json: async () => ({ ok: true, value: { picked: 'C:\\Picked', title: 'Picked', workspaces: [...mockCatalog.workspaces, { id: 'w-picked', title: 'Picked', path: 'C:\\Picked', source: 'workspace' }] } }) };
      return { ok: true, json: async () => ({ ok: true, value: {} }) };
    },
  };
  runInNewContext(built, sandbox);
  const plugin = descriptor.factory(() => React);
  const registered = {};
  plugin.apply({
    effect() {},
    locale: { register() {}, bind: () => k => k, subscribe: () => () => {}, getSnapshot: () => 'ru' },
    get: () => undefined,
    slots: { register: (m, c) => ({ m, c }), inject: (n, f) => { const it = f(); registered[n] = it.c ?? it; } },
  });

  const renderFn = (fn, fnProps, slotArr) => {
    const prevState = React.useState;
    const prevRef = React.useRef;
    let c = 0;
    React.useState = init => {
      const i = c++;
      if (!(i in slotArr)) slotArr[i] = typeof init === 'function' ? init() : init;
      return [slotArr[i], v => { slotArr[i] = typeof v === 'function' ? v(slotArr[i]) : v; }];
    };
    React.useRef = init => { const i = c++; return slotArr[i] ??= { current: init }; };
    try { return fn(fnProps); }
    finally { React.useState = prevState; React.useRef = prevRef; }
  };

  // Render App and hydrate catalog via Refresh
  const App = registered.main;
  let tree = App({});
  const refreshBtn = find(tree, n => n.type === 'button' && textOf(n).includes('refresh'));
  assert.ok(refreshBtn);
  await refreshBtn.props.onClick();
  cursor = 0;
  tree = App({});

  const tbNode = find(tree, n => typeof n.type === 'function' && n.type.name === 'TaskBoard');
  assert.ok(tbNode, 'App on board tab must render TaskBoard');
  const tbSlots = [];
  const tbTree = renderFn(tbNode.type, tbNode.props, tbSlots);
  const cloneBtn = find(tbTree, n => n.type === 'button' && n.props['data-clone-item'] === 'existing-1');
  assert.ok(cloneBtn, 'TaskBoard inside App should expose data-clone-item');
  cloneBtn.props.onClick();
  cursor = 0;
  tree = App({});

  const ieNode = find(tree, n => typeof n.type === 'function' && n.type.name === 'ItemEditor');
  assert.ok(ieNode, 'Clicking Duplicate must open ItemEditor prefilled from source card');
  const ieSlots = [];
  const wpSlots = [];
  let ieTree = renderFn(ieNode.type, ieNode.props, ieSlots);
  assert.ok(find(ieTree, n => n.props['data-item-prefilled-banner'] === 'true'), 'ItemEditor must display prefilled source banner');
  const wpNode1 = find(ieTree, n => typeof n.type === 'function' && n.type.name === 'WorkspacePickerField');
  assert.ok(wpNode1, 'ItemEditor must render WorkspacePickerField');
  let wpTree = renderFn(wpNode1.type, wpNode1.props, wpSlots);

  const wsSelect = find(wpTree, n => n.type === 'select' && n.props['data-workspace-select'] === 'true');
  assert.ok(wsSelect, 'WorkspacePickerField must render Harness workspace dropdown');
  const wsValues = all(wsSelect, n => n.type === 'option').map(o => o.props.value);
  assert.ok(wsValues.includes('H:\\1C\\xml\\GT\\prod\\yandex-tracker-helper'));
  assert.ok(wsValues.includes('C:\\Users\\to101\\Documents\\deepseek-harness\\default-workspace\\dsh-team-studio'));
  assert.ok(wsValues.includes('__custom__'));
  assert.ok(find(wpTree, n => n.type === 'button' && n.props['data-workspace-browse'] === 'true'), 'Native picker browse button must appear');

  // Switch workspace in selector and save -> verify new card created without mutating old ID/run history
  wsSelect.props.onChange({ target: { value: 'C:\\Users\\to101\\Documents\\deepseek-harness\\default-workspace\\dsh-team-studio' } });
  cursor = 0;
  tree = App({});
  const ieNode2 = find(tree, n => typeof n.type === 'function' && n.type.name === 'ItemEditor');
  ieTree = renderFn(ieNode2.type, ieNode2.props, ieSlots);
  const saveBtn = find(ieTree, n => n.type === 'button' && textOf(n) === 'saveItem');
  assert.ok(saveBtn);
  await saveBtn.props.onClick();
  const saveCall = posted.find(p => p.action === 'save_item');
  assert.ok(saveCall);
  assert.equal(saveCall.input.expectedRevision, 0);
  assert.equal(saveCall.input.id, undefined);
  assert.equal(saveCall.input.item.title, 'Existing Tracker Task');
  assert.equal(saveCall.input.item.description, 'Inspect HttpConnector.bsl');
  assert.equal(saveCall.input.item.criteria, 'Include exact line numbers');
  assert.equal(saveCall.input.item.cwd, 'C:\\Users\\to101\\Documents\\deepseek-harness\\default-workspace\\dsh-team-studio');
  assert.equal(Object.hasOwn(saveCall.input.item, 'roleSessions'), false);
  assert.equal(Object.hasOwn(saveCall.input.item, 'reworkCount'), false);

  // Render Dock and verify prefill + workspace selector
  let dTree;
  const dockSlotsMap = [];
  const Dock = registered['conversation.composer.dock'];
  storeMap.set('teamStudio.dockDraft.sess-dock', JSON.stringify({ open: true }));
  dTree = renderFn(Dock, { sessionId: 'sess-dock' }, dockSlotsMap);
  const dockRefresh = find(dTree, n => n.type === 'button' && textOf(n) === 'refresh');
  await dockRefresh.props.onClick();
  dTree = renderFn(Dock, { sessionId: 'sess-dock' }, dockSlotsMap);

  const dockWsSelect = find(dTree, n => n.type === 'select' && n.props['data-dock-workspace-select'] === 'true');
  assert.ok(dockWsSelect, 'Dock must render Harness workspace selector');
  const dockPrefill = find(dTree, n => n.type === 'select' && n.props['data-dock-prefill-select'] === 'true');
  assert.ok(dockPrefill, 'Dock must render prefill-from-existing-task selector');
  dockPrefill.props.onChange({ target: { value: 'existing-1' } });
  dTree = renderFn(Dock, { sessionId: 'sess-dock' }, dockSlotsMap);
  assert.equal(find(dTree, n => n.type === 'textarea')?.props?.value, 'Inspect HttpConnector.bsl');
});

test('createBoardSeats DetailSection exposes card clone button into Backlog', async () => {
  const slots = [];
  let cursor = 0;
  const React = {
    useState(init) { const i = cursor++; if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init; return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; },
    useEffect() {},
  };
  const posted = [];
  const seats = createBoardSeats({
    React,
    h,
    t: k => k,
    call: async (action, input) => { posted.push({ action, input }); return { cardId: 'card-copy', title: input.title }; },
    getBoardService: () => ({
      snapshot: () => ({
        tasks: [{ id: 'c1', title: 'Parent card', description: 'Body', prompt: 'Do work', status: 'review', workspaceId: 'ws-1', integrations: { 'team-studio': { teamRevisionId: 'tr-1', pipelineId: 'preset:quick', criteria: 'Tests pass', cwd: 'H:\\repo', policy: 'review' } } }],
        extensions: { 'team-studio': { teams: [{ id: 'tr-1', name: 'Team A', roles: [] }], pipelines: [] } },
      }),
      subscribe: () => () => {},
    }),
  });
  const tree = seats.DetailSection({
    task: { id: 'c1', title: 'Parent card', description: 'Body', prompt: 'Do work', status: 'review', workspaceId: 'ws-1', integrations: { 'team-studio': { teamRevisionId: 'tr-1', pipelineId: 'preset:quick', criteria: 'Tests pass', cwd: 'H:\\repo', policy: 'review' } } },
    dispatch: async () => true,
  });
  const cloneBtn = find(tree, n => n.type === 'button' && n.props['data-ts-clone-card'] === 'true');
  assert.ok(cloneBtn);
  await cloneBtn.props.onClick();
  assert.equal(posted[0].action, 'card_create');
  assert.equal(posted[0].input.status, 'backlog');
  assert.equal(posted[0].input.cwd, 'H:\\repo');
  assert.equal(posted[0].input.criteria, 'Tests pass');
  assert.equal(posted[0].input.teamRevisionId, 'tr-1');
});
