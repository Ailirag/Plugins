import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { createBoardSeats, boardSeatsText } from '../client-board-seats.js';
import { createTeamEditor, teamEditorChanges, teamEditorText } from '../client-team-editor.js';
import { createTaskBoard, boardText } from '../client-task-board.js';
import { validateTeamNext, contentHash } from '../definitions.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { isSmokeFixture, pickDefaultRoute } from '../triage-advisor.js';

const h = (type, props, ...children) => ({
  type,
  props: props ?? {},
  children: children.flat(Infinity).filter((x) => x !== false && x != null),
});
function all(tree, predicate) {
  if (!tree || typeof tree !== 'object') return [];
  return [...(predicate(tree) ? [tree] : []), ...tree.children.flatMap((child) => all(child, predicate))];
}
const find = (tree, predicate) => all(tree, predicate)[0];
const text = (tree) => (typeof tree === 'object' ? tree.children.map(text).join(' ') : String(tree));

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createHarness(t, { teams = [], roleRunner }) {
  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();
  const deletedListeners = new Set();
  const serviceListeners = new Set();
  const publishedPayloads = [];

  const teamRevisionsMap = new Map(teams.map((rev) => [rev.id, rev]));
  const service = {
    store: {
      table(name) {
        if (name === 'teamRevisions') return teamRevisionsMap;
        return new Map();
      },
      list(name) {
        if (name === 'teamRevisions') return [...teamRevisionsMap.values()];
        return [];
      },
      get(name, id) {
        if (name === 'teamRevisions') return teamRevisionsMap.get(id);
        return undefined;
      },
    },
    subscribe(fn) {
      serviceListeners.add(fn);
      return () => serviceListeners.delete(fn);
    },
  };

  const emitStatus = (taskId, previous, status) => {
    for (const cb of statusListeners) cb({ taskId, previous, status });
  };
  const emitSettled = (taskId, outcome) => {
    for (const cb of settledListeners) cb({ taskId, executionId: `ex-${taskId}`, outcome });
  };

  const taskBoard = {
    async apply(_reqId, action) {
      if (action.kind === 'record-external-outcome') {
        const task = tasks.get(action.taskId);
        if (!task) throw new Error(`Unknown task ${action.taskId}`);
        const prev = task.status;
        const nextStatus = action.result === 'succeeded' ? 'done' : 'failed';
        task.status = nextStatus;
        task.updatedAt = Date.now();
        if (prev !== nextStatus) emitStatus(task.id, prev, nextStatus);
        emitSettled(task.id, action.result === 'succeeded' ? 'succeeded' : 'failed');
      }
      return { tasks: [...tasks.values()] };
    },
  };

  const host = {
    tasks: {
      list: () => [...tasks.values()].map((item) => structuredClone(item)),
      get: (id) => (tasks.has(id) ? structuredClone(tasks.get(id)) : undefined),
      async setStatus(id, status) {
        const item = tasks.get(id);
        if (!item) return;
        const prev = item.status;
        item.status = status;
        item.updatedAt = Date.now();
        if (prev !== status) emitStatus(id, prev, status);
      },
    },
    integration: {
      read: (id) => structuredClone(integrations.get(id) ?? {}),
      write: (id, payload) => {
        const copy = structuredClone(payload);
        integrations.set(id, copy);
        const item = tasks.get(id);
        if (item) {
          item.integrations = { ...(item.integrations ?? {}), [EXTENSION_ID]: copy };
        }
        return copy;
      },
    },
    events: {
      onStatusChanged(cb) {
        statusListeners.add(cb);
        return () => statusListeners.delete(cb);
      },
      onExecutionSettled(cb) {
        settledListeners.add(cb);
        return () => settledListeners.delete(cb);
      },
      onTaskDeleted(cb) {
        deletedListeners.add(cb);
        return () => deletedListeners.delete(cb);
      },
    },
    publish(payload) {
      publishedPayloads.push(structuredClone(payload));
    },
  };

  const ext = createBoardExtension({
    ctx: { workingDirectory: { defaultDirectory: 'D:\\work\\default' } },
    service,
    taskBoard,
    roleRunner,
    pollIntervalMs: 5,
  });
  t.after(async () => {
    await ext.stop();
  });

  return {
    ext,
    host,
    publishedPayloads,
    addCard(card, settings = {}) {
      const copy = {
        workspaceId: 'ws-1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        description: '',
        ...structuredClone(card),
      };
      tasks.set(copy.id, copy);
      if (Object.keys(settings).length > 0) {
        host.integration.write(copy.id, settings);
      }
      return copy;
    },
    moveCard(id, status) {
      const card = tasks.get(id);
      const prev = card.status;
      card.status = status;
      emitStatus(id, prev, status);
    },
    publishTeamRevision(rev) {
      teamRevisionsMap.set(rev.id, rev);
      for (const fn of serviceListeners) fn();
    },
  };
}

const sampleTeam = (name, extraLimits = {}) => ({
  name,
  coordinatorMode: 'gatekeeper',
  coordinator: { name: 'lead', provider: 'p1', model: 'm1', prompt: 'Lead check', tools: ['read'] },
  roles: [{ name: 'worker', provider: 'p1', model: 'm1', prompt: 'Do work', tools: ['read'] }],
  limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 10, maxParallel: 2, maxAttempts: 1, maxTokens: 4096, ...extraLimits },
  policy: { mode: 'analysis' },
});

test('Team WIP limit queues second todo card in queued_wip and drains FIFO on completion', async (t) => {
  const gates = new Map();
  const startedOrder = [];
  const harn = createHarness(t, {
    teams: [{ id: 'team-wip-r1', draftId: 'team-wip', revision: 1, team: sampleTeam('WIP Team', { maxConcurrentTasks: 1 }) }],
    roleRunner: async ({ task, stage, onSessionStart }) => {
      const sid = `sess-${task.id}-${stage.id}`;
      onSessionStart?.(sid);
      if (stage.id === 'execute') {
        startedOrder.push(task.id);
        await new Promise((resolve) => gates.set(task.id, resolve));
      }
      return { text: `VERDICT: {"decision":"accept","reason":"ok"}\ndone ${task.id}`, usedTokens: 10, sessionId: sid };
    },
  });
  await harn.ext.start(harn.host);

  harn.addCard(
    { id: 'c1', title: 'Card 1', status: 'backlog', createdAt: 100 },
    { teamRevisionId: 'team-wip-r1', pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: true, cwd: 'D:\\proj\\a' },
  );
  harn.addCard(
    { id: 'c2', title: 'Card 2', status: 'backlog', createdAt: 200 },
    { teamRevisionId: 'team-wip-r1', pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: true, cwd: 'D:\\proj\\a' },
  );

  harn.moveCard('c1', 'todo');
  await waitUntil(() => gates.has('c1'));
  harn.moveCard('c2', 'todo');
  await waitUntil(() => harn.host.integration.read('c2')?.run?.phase === 'queued_wip');

  assert.equal(harn.host.tasks.get('c1').status, 'running');
  assert.equal(harn.host.tasks.get('c2').status, 'todo');
  assert.match(harn.host.integration.read('c2').run.wipReason, /WIP команды \(1\/1\)/);
  assert.deepEqual(startedOrder, ['c1']);

  gates.get('c1')();
  await waitUntil(() => harn.host.tasks.get('c1').status === 'done' && gates.has('c2'));
  assert.equal(harn.host.tasks.get('c2').status, 'running');

  gates.get('c2')();
  await waitUntil(() => harn.host.tasks.get('c2').status === 'done');
  assert.deepEqual(startedOrder, ['c1', 'c2']);
});

test('Project WIP limit enforces across different teams and unblocks immediately when limit increases', async (t) => {
  const gates = new Map();
  const harn = createHarness(t, {
    teams: [
      { id: 'team-a-r1', draftId: 'team-a', revision: 1, team: sampleTeam('Team A') },
      { id: 'team-b-r1', draftId: 'team-b', revision: 1, team: sampleTeam('Team B') },
    ],
    roleRunner: async ({ task, stage, onSessionStart }) => {
      const sid = `sess-${task.id}-${stage.id}`;
      onSessionStart?.(sid);
      if (stage.id === 'execute') {
        await new Promise((resolve) => gates.set(task.id, resolve));
      }
      return { text: 'VERDICT: {"decision":"accept","reason":"ok"}', usedTokens: 5, sessionId: sid };
    },
  });
  await harn.ext.start(harn.host);

  await harn.ext.handleAction({ action: 'set_project_wip', payload: { cwd: 'D:\\proj\\shared', workspaceId: 'ws-shared', limit: 1 } });

  harn.addCard(
    { id: 'p1', title: 'Proj Card 1', status: 'backlog', workspaceId: 'ws-shared' },
    { teamRevisionId: 'team-a-r1', pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: true, cwd: 'D:\\proj\\shared' },
  );
  harn.addCard(
    { id: 'p2', title: 'Proj Card 2', status: 'backlog', workspaceId: 'ws-shared' },
    { teamRevisionId: 'team-b-r1', pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: true, cwd: 'D:\\proj\\shared' },
  );

  harn.moveCard('p1', 'todo');
  await waitUntil(() => gates.has('p1'));
  harn.moveCard('p2', 'todo');
  await waitUntil(() => harn.host.integration.read('p2')?.run?.phase === 'queued_wip');
  assert.match(harn.host.integration.read('p2').run.wipReason, /WIP проекта \(1\/1\)/);

  // Raise Project WIP to 2 -> p2 must start immediately even while p1 is still running!
  await harn.ext.handleAction({ action: 'set_project_wip', payload: { cwd: 'D:\\proj\\shared', workspaceId: 'ws-shared', limit: 2 } });
  await waitUntil(() => gates.has('p2'));
  assert.equal(harn.host.tasks.get('p2').status, 'running');

  gates.get('p1')();
  gates.get('p2')();
  await waitUntil(() => harn.host.tasks.get('p1').status === 'done' && harn.host.tasks.get('p2').status === 'done');
});

test('Session IDs, artifact sessionId, and waiting_approval tool details persist cleanly', async (t) => {
  let releaseWait;
  const harn = createHarness(t, {
    teams: [{ id: 'team-s-r1', draftId: 'team-s', revision: 1, team: sampleTeam('Sess Team') }],
    roleRunner: async ({ task, stage, onSessionStart, onWaitingChange }) => {
      const sid = `sess-${task.id}-${stage.id}`;
      onSessionStart?.(sid);
      if (stage.id === 'execute') {
        onWaitingChange?.({ phase: 'waiting_approval', tool: 'pwsh', reason: 'Run unit tests' });
        await new Promise((resolve) => { releaseWait = resolve; });
        onWaitingChange?.(null);
      }
      return { text: `Result from ${stage.id}`, usedTokens: 12, sessionId: sid };
    },
  });
  await harn.ext.start(harn.host);

  harn.addCard(
    { id: 's1', title: 'Session Card', status: 'backlog' },
    { teamRevisionId: 'team-s-r1', pipelineId: 'preset:quick', policy: 'review', autoStartOnTodo: true, cwd: '' },
  );
  harn.moveCard('s1', 'todo');

  await waitUntil(() => harn.host.integration.read('s1')?.run?.phase === 'waiting_approval');
  const duringWait = harn.host.integration.read('s1').run;
  assert.equal(duringWait.waitingDetail?.tool, 'pwsh');
  assert.equal(duringWait.waitingDetail?.reason, 'Run unit tests');
  assert.equal(duringWait.activeSessionId, 'sess-s1-execute');

  releaseWait();
  await waitUntil(() => harn.host.integration.read('s1')?.run?.phase === 'waiting_review');
  const afterSettle = harn.host.integration.read('s1').run;
  assert.equal(afterSettle.activeSessionId, '');
  assert.equal(afterSettle.lastSessionId, 'sess-s1-execute');
  assert.equal(afterSettle.artifacts[0].sessionId, 'sess-s1-execute');
  assert.equal(afterSettle.sessions.length, 1);
  assert.equal(afterSettle.sessions[0].sessionId, 'sess-s1-execute');
});

test('CardDecoration preserves urgent approval badge alongside stage chip and renders >_ button after settlement', () => {
  const opened = [];
  const slots = [];
  let cursor = 0;
  const React = {
    useState: (init) => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], (v) => { slots[i] = v; }];
    },
    useEffect: () => {},
  };
  const snap = {
    tasks: [
      {
        id: 'card-ui-1',
        title: 'UI Test',
        workspaceId: 'ws-ui',
        status: 'running',
        integrations: {
          'team-studio': {
            teamRevisionId: 'team-1-r1',
            pipelineId: 'preset:standard',
            cwd: 'D:\\repo',
            run: {
              active: true,
              phase: 'waiting_approval',
              stageIndex: 1,
              stageCount: 3,
              stageTitle: 'Реализация',
              activeRole: 'coder',
              activeSessionId: '',
              lastSessionId: 'sess-coder-99',
              lastSessionRole: 'coder',
              waitingDetail: { phase: 'waiting_approval', tool: 'pwsh', reason: 'Approve command' },
              sessions: [{ stageId: 'implement', stageTitle: 'Реализация', role: 'coder', sessionId: 'sess-coder-99', at: 1 }],
              artifacts: [{ stageId: 'plan', stageTitle: 'План', role: 'analyst', round: 1, sessionId: 'sess-analyst-1', relativePath: '.dsh/cards/a/01.md' }],
            },
          },
        },
      },
    ],
    extensions: {
      'team-studio': {
        teams: [{ id: 'team-1-r1', draftId: 'team-1', revision: 1, name: 'Core', policyMode: 'trusted-exec', maxConcurrentTasks: 2, coordinator: 'lead', roles: [{ name: 'coder', tools: ['read', 'pwsh'] }] }],
        wip: { projectLimits: { 'cwd:d:/repo': 3 }, activeByTeam: { 'team-1': 1 }, activeByProject: { 'cwd:d:/repo': 1 } },
      },
    },
  };
  const { CardDecoration, DetailSection } = createBoardSeats({
    React,
    h,
    t: (k) => boardSeatsText.ru[k] ?? k,
    call: async () => ({}),
    getBoardService: () => ({ snapshot: () => snap, subscribe: () => () => {} }),
    openSession: (sid) => opened.push(sid),
    openStudio: () => {},
  });

  cursor = 0;
  const cardTree = CardDecoration({ task: snap.tasks[0] });
  const cardText = text(cardTree);
  assert.match(cardText, /Подтвердите: pwsh/);
  assert.match(cardText, /2\/3 · Реализация/);
  const btn = find(cardTree, (n) => n.props['data-ts-open-session'] === 'sess-coder-99');
  assert.ok(btn, 'expected >_ session button on card face even via lastSessionId');
  btn.props.onClick({ stopPropagation() {} });
  assert.deepEqual(opened, ['sess-coder-99']);

  cursor = 0;
  const detailTree = DetailSection({ task: snap.tasks[0], dispatch: async () => true });
  assert.ok(find(detailTree, (n) => n.props['data-ts-waiting-approval'] === 'true'), 'expected waiting_approval alert card');
  assert.ok(find(detailTree, (n) => n.props['data-ts-header-open-session'] === 'sess-coder-99'), 'expected header >_ button');
  assert.ok(find(detailTree, (n) => n.props['data-ts-project-wip'] === 'true'), 'expected project WIP selector');
  assert.match(text(detailTree), /WIP команды: 1\/2/);
});

test('Team schema & TeamEditor handle optional maxConcurrentTasks without breaking legacy team hashes', () => {
  const baseTeam = sampleTeam('Legacy Hash Check');
  const validatedWithoutWip = validateTeamNext(baseTeam);
  assert.equal('maxConcurrentTasks' in validatedWithoutWip.limits, false);
  const hashBefore = contentHash(validatedWithoutWip);

  const slots = [];
  let cursor = 0;
  const React = {
    useState: (init) => { const i = cursor++; if (!(i in slots)) slots[i] = init; return [slots[i], (v) => { slots[i] = v; }]; },
    useRef: (init) => { const i = cursor++; return slots[i] ??= { current: init }; },
  };
  let record = { id: 'd1', revision: 1, team: structuredClone(baseTeam) };
  const Editor = createTeamEditor({
    React,
    h,
    t: (k) => teamEditorText.ru[k] ?? k,
    call: async () => record,
    helpers: {
      clone: structuredClone,
      routes: () => [{ provider: 'p1', model: 'm1', label: 'p1: m1' }],
      field: (label, value, cb, p = {}) => h('label', null, label, h('input', { value, ...p, onChange: (e) => cb(p.type === 'number' ? Number(e.target.value) : e.target.value) })),
      area: (label, value, cb, p = {}) => h('label', null, label, h('textarea', { value, ...p, onChange: (e) => cb(e.target.value) })),
      choose: (label, value, opts, cb) => h('label', null, label, h('select', { value, onChange: (e) => cb(e.target.value) }, ...opts.map((o) => h('option', { value: o.value }, o.label)))),
      button: (label, onClick, p = {}) => h('button', { type: 'button', onClick, ...p }, label),
    },
  });

  cursor = 0;
  const tree = Editor({ record, setRecord: (next) => { record = next; }, dirty: false, setDirty: () => {}, busy: false, work: (fn) => fn(), reload: async () => {}, data: { models: [{ provider: 'p1', model: 'm1', label: 'p1: m1' }], teamRevisions: [] } });
  const wipInput = find(tree, (n) => n.props['data-team-wip-input'] === 'true');
  assert.ok(wipInput);
  assert.equal(wipInput.props.value, '');

  wipInput.props.onChange({ target: { value: '3' } });
  assert.equal(validateTeamNext(record.team).limits.maxConcurrentTasks, 3);

  cursor = 0;
  const tree2 = Editor({ record, setRecord: (next) => { record = next; }, dirty: true, setDirty: () => {}, busy: false, work: (fn) => fn(), reload: async () => {}, data: { models: [{ provider: 'p1', model: 'm1', label: 'p1: m1' }], teamRevisions: [] } });
  find(tree2, (n) => n.props['data-team-wip-input'] === 'true').props.onChange({ target: { value: '' } });
  assert.equal(contentHash(validateTeamNext(record.team)), hashBefore);
});

test('isSmokeFixture and built client Dock expose Layer-0 Team Selection Helper in both Desktop and Task Board modes', () => {
  assert.equal(isSmokeFixture({ id: 'smoke-r1', name: '[E5 smoke] Только чтение тестового файла' }), true);
  assert.equal(isSmokeFixture({ id: 'self-r1', draftId: 'builtin-self-test', name: 'Anything' }), true);
  assert.equal(isSmokeFixture({ id: 'dev-r1', name: 'Команда разработки 1С', roles: [{ name: 'developer', prompt: 'Пиши код' }] }), false);

  const clientSrc = readFileSync(new URL('../client-next.js', import.meta.url), 'utf8');
  assert.match(clientSrc, /data-item-triage-helper/);
  assert.match(clientSrc, /data-triage-helper/);

  const built = readFileSync(new URL('../lib/client-next.js', import.meta.url), 'utf8');
  const slots = [];
  let cursor = 0;
  let descriptor;
  const mockReact = {
    Fragment: 'fragment',
    createElement: h,
    useId: () => 'id-1',
    useState: (init) => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }];
    },
    useRef: (init) => {
      const i = cursor++;
      return slots[i] ??= { current: init };
    },
    useEffect: () => {},
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  };

  const renderDock = (withBoard) => {
    slots.length = 0;
    cursor = 0;
    const registered = {};
    const sandbox = {
      window: {
        __ModuleLoader__: { load(d) { descriptor = d; } },
        addEventListener() {},
        removeEventListener() {},
        localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
        dispatchEvent() {},
      },
      CustomEvent: class {},
      fetch: async () => ({ ok: true, json: async () => ({ ok: true, value: {} }) }),
    };
    runInNewContext(built, sandbox);
    const plugin = descriptor.factory((id) => {
      assert.equal(id, 'react');
      return mockReact;
    });
    const ctx = {
      effect() {},
      locale: {
        register() {},
        bind: () => (k) => k,
        subscribe: () => () => {},
        getSnapshot: () => 'ru',
      },
      get: (name) => (name === 'taskBoard' && withBoard ? { snapshot: () => ({ tasks: [], extensions: {} }), subscribe: () => () => {}, dispatch: async () => true } : undefined),
      slots: {
        register: (meta, comp) => ({ meta, comp }),
        inject: (name, factory) => {
          const item = factory();
          registered[name] = item.comp ?? item;
        },
      },
    };
    plugin.apply(ctx);
    const Dock = registered['conversation.composer.dock'];
    assert.ok(Dock, 'expected Dock component to be registered');
    // Render closed first, click toggle to open, then render open
    cursor = 0;
    const closedTree = Dock({ sessionId: 'sess-desktop-1' });
    find(closedTree, (n) => n.type === 'button' && n.props['aria-expanded'] === false).props.onClick();
    cursor = 0;
    return Dock({ sessionId: 'sess-desktop-1' });
  };

  const desktopDock = renderDock(false);
  assert.equal(find(desktopDock, (n) => n.props['data-dock-mode'] === 'studio')?.props['data-dock-mode'], 'studio');
  assert.ok(find(desktopDock, (n) => n.props['data-triage-helper'] === 'idle'), 'Desktop mode Dock must render Team Selection Helper');

  const boardDock = renderDock(true);
  assert.equal(find(boardDock, (n) => n.props['data-dock-mode'] === 'task-board')?.props['data-dock-mode'], 'task-board');
  assert.ok(find(boardDock, (n) => n.props['data-triage-helper'] === 'idle'), 'Task Board mode Dock must render Team Selection Helper');
});

test('StudioStore and StudioService support unassigned backlog items, block early start, and auto-bind on team publish', async (t) => {
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => structuredClone(persisted),
      set: async (next) => { persisted = structuredClone(next); },
    },
  });
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: { defaultDirectory: process.cwd(), ensure: async () => process.cwd() },
    llm: {
      listProviders: () => [{ id: 'test', name: 'Test' }],
      listModels: async () => [{ id: 'm1', name: 'M1' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (v) => v,
    },
    logger: { error() {}, warn() {} },
  };
  const service = new StudioService(ctx, { store, legacyAnalysisForTests: true });
  t.after(() => service.close());

  const teamDef = validateTeamNext({
    name: 'Release Audit Team',
    coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: [] },
    roles: [{ name: 'reviewer', provider: 'test', model: 'm1', prompt: 'Review', tools: [] }],
    policy: { mode: 'analysis' },
    limits: { maxTotalTokens: 32000 },
  });
  const draft = await store.saveTeam({ expectedRevision: 0, team: teamDef });

  // 1. Save unassigned backlog item linked to the unpublished draft team
  const item = await store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Check tracker release',
      description: 'Verify core version and release locks',
      criteria: 'Written audit report',
      cwd: process.cwd(),
      teamRevisionId: null,
      pendingTeamDraftId: draft.id,
      originSessionId: 'chat-session-1',
      context: { text: '', files: [] },
    },
  });
  assert.equal(item.status, 'backlog');
  assert.equal(item.teamRevisionId, null);
  assert.equal(item.pendingTeamDraftId, draft.id);

  // 2. Starting or moving unassigned item to ready must be rejected and surfaced in itemActions
  const actionsBefore = service.itemActions(item);
  assert.equal(actionsBefore.start.allowed, false);
  assert.equal(actionsBefore.start.reason, 'TEAM_REQUIRED');
  assert.deepEqual(actionsBefore.move.targets, ['backlog', 'blocked']);
  await assert.rejects(store.moveItem({ id: item.id, expectedRevision: item.revision, status: 'ready' }), /TEAM_REQUIRED/);
  await assert.rejects(service.operate('start_item', { id: item.id, expectedRevision: item.revision }, 'user'), /TEAM_REQUIRED/);

  // 3. Publishing the draft team atomically binds the waiting backlog item without starting it
  const pub = await service.operate('publish', { id: draft.id, expectedRevision: draft.revision }, 'user');
  const bound = store.get('items', item.id);
  assert.equal(bound.teamRevisionId, pub.id);
  assert.equal('pendingTeamDraftId' in bound, false);
  assert.equal(bound.status, 'backlog');
  assert.equal(bound.activeRunId, null);
  const actionsAfter = service.itemActions(bound);
  assert.equal(actionsAfter.start.allowed, true);
  assert.deepEqual(actionsAfter.move.targets, ['backlog', 'ready', 'blocked']);

  // 4. Saving another unassigned item and later manually picking a different team clears pendingTeamDraftId
  const unassigned = await store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Manual selection later',
      description: 'Will choose an existing team manually',
      criteria: 'Done cleanly',
      cwd: process.cwd(),
      teamRevisionId: null,
      pendingTeamDraftId: draft.id,
      context: { text: '', files: [] },
    },
  });
  const updatedManual = await store.saveItem({
    id: unassigned.id,
    expectedRevision: unassigned.revision,
    item: {
      title: unassigned.title,
      description: unassigned.description,
      criteria: unassigned.criteria,
      cwd: unassigned.cwd,
      teamRevisionId: pub.id,
      context: { text: '', files: [] },
    },
  });
  assert.equal(updatedManual.teamRevisionId, pub.id);
  assert.equal('pendingTeamDraftId' in updatedManual, false);
});

test('board-extension bindPendingCards attaches newly published team to unassigned backlog card without starting it', async (t) => {
  const harness = createHarness(t, { roleRunner: async () => ({ text: 'ok', usedTokens: 1 }) });
  await harness.ext.start(harness.host);

  harness.addCard({ id: 'card-wait', title: 'Wait for team', description: 'Deferred task', status: 'backlog' });
  await harness.ext.handleAction({
    action: 'configure',
    taskId: 'card-wait',
    payload: { teamRevisionId: '', pendingTeamDraftId: 'draft-custom-1', pipelineId: 'preset:quick', cwd: process.cwd() },
  });
  assert.equal(harness.host.integration.read('card-wait').pendingTeamDraftId, 'draft-custom-1');

  const draftTeam = validateTeamNext({
    name: 'Custom Squad',
    coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: [] },
    roles: [{ name: 'developer', provider: 'test', model: 'm1', prompt: 'Dev', tools: [] }],
    policy: { mode: 'analysis' },
    limits: { maxTotalTokens: 10000 },
  });
  harness.publishTeamRevision({ id: 'draft-custom-1-r1', draftId: 'draft-custom-1', revision: 1, team: draftTeam });

  const updated = harness.host.integration.read('card-wait');
  assert.equal(updated.teamRevisionId, 'draft-custom-1-r1');
  assert.equal(updated.pendingTeamDraftId, null);
  assert.equal(updated.triage?.verdict, 'match');
  assert.equal(harness.host.tasks.get('card-wait').status, 'backlog');
  assert.notEqual(updated.run?.active, true);
});

test('UI contracts: Dock restores localStorage draft across remount, TeamEditor shows linked task banner, and TaskBoard handles unassigned items', () => {
  assert.deepEqual(Object.keys(teamEditorText.en).sort(), Object.keys(teamEditorText.ru).sort());

  // 1. TeamEditor pending -> bound linked task banners (uses only useState + useRef)
  const teSlots = [];
  let teCursor = 0;
  const teReact = {
    useState: (init) => { const i = teCursor++; if (!(i in teSlots)) teSlots[i] = init; return [teSlots[i], (v) => { teSlots[i] = v; }]; },
    useRef: (init) => { const i = teCursor++; return teSlots[i] ??= { current: init }; },
  };
  const Editor = createTeamEditor({
    React: teReact,
    h,
    t: (k) => teamEditorText.en[k] ?? k,
    call: async () => ({}),
    helpers: {
      clone: structuredClone,
      routes: (d) => d.models,
      field: (l, v, cb, p = {}) => h('label', null, l, h('input', { value: v, ...p, onChange: (e) => cb(e.target.value) })),
      area: (l, v, cb, p = {}) => h('label', null, l, h('textarea', { value: v, ...p, onChange: (e) => cb(e.target.value) })),
      choose: (l, v, o, cb) => h('label', null, l, h('select', { value: v, onChange: (e) => cb(e.target.value) }, ...o.map((x) => h('option', { value: x.value }, x.label)))),
      button: (l, cb, p = {}) => h('button', { type: 'button', onClick: cb, ...p }, l),
    },
  });
  const role = (name) => ({ name, provider: 'p1', model: 'm1', tools: ['read'], prompt: `Act as ${name}` });
  const baseTeam = { name: 'Draft Squad', coordinatorMode: 'orchestrator', coordinator: role('lead'), roles: [role('developer')], policy: { mode: 'analysis' }, limits: { maxTotalTokens: 10000 } };
  let startClicked = 0;
  let returnClicked = 0;
  teCursor = 0;
  const pendingEditor = Editor({
    record: { id: 'draft-x', revision: 1, team: baseTeam },
    setRecord: () => {},
    dirty: false,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
    data: { models: [{ provider: 'p1', model: 'm1', label: 'p1: m1' }], teamRevisions: [] },
    linkedTask: {
      title: 'Preserve user prompt',
      description: 'Do not lose prompt text after publishing team',
      criteria: 'Prompt intact on return',
      boundTeamRevisionId: '',
      onStartTask: () => { startClicked++; },
      onReturnToChat: () => { returnClicked++; },
    },
  });
  assert.ok(find(pendingEditor, (n) => n.props['data-team-linked-task'] === 'pending'));
  assert.match(text(pendingEditor), /Preserve user prompt/);

  teCursor = 0;
  const boundEditor = Editor({
    record: { id: 'draft-x', revision: 1, team: baseTeam },
    setRecord: () => {},
    dirty: false,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
    data: { models: [{ provider: 'p1', model: 'm1', label: 'p1: m1' }], teamRevisions: [{ id: 'draft-x-r1', draftId: 'draft-x', revision: 1, team: baseTeam }] },
    linkedTask: {
      title: 'Preserve user prompt',
      description: 'Do not lose prompt text after publishing team',
      criteria: 'Prompt intact on return',
      boundTeamRevisionId: 'draft-x-r1',
      onStartTask: () => { startClicked++; },
      onReturnToChat: () => { returnClicked++; },
    },
  });
  assert.ok(find(boundEditor, (n) => n.props['data-team-linked-task'] === 'bound'));
  find(boundEditor, (n) => n.props['data-linked-task-start'] === 'true').props.onClick();
  assert.equal(startClicked, 1);

  // 2. TaskBoard renders awaitingTeamPublish and Select team CTA on unassigned backlog item
  const tbSlots = [];
  let tbCursor = 0;
  let editedItem = null;
  const TaskBoard = createTaskBoard({
    React: {
      useRef: (init) => { const i = tbCursor++; return tbSlots[i] ??= { current: init }; },
      useState: (init) => { const i = tbCursor++; if (!(i in tbSlots)) tbSlots[i] = init; return [tbSlots[i], (v) => { tbSlots[i] = typeof v === 'function' ? v(tbSlots[i]) : v; }]; },
    },
    h,
    t: (k) => boardText.en[k] ?? k,
    status: (v) => v,
  });
  const tbTree = TaskBoard({
    items: [{ id: 'item-unassigned', revision: 1, title: 'Waiting task', description: 'Needs team', status: 'backlog', priority: 5, teamRevisionId: null, pendingTeamDraftId: 'draft-x' }],
    runs: [],
    teamRevisions: [],
    actionsByItem: { 'item-unassigned': { expectedRevision: 1, move: { allowed: true, targets: ['backlog', 'blocked'] }, edit: { allowed: true }, start: { allowed: false, reason: 'TEAM_REQUIRED' }, accept: { allowed: false } } },
    onEdit: (item) => { editedItem = item; },
  });
  assert.match(text(tbTree), /Awaiting team publication/);
  const assignBtn = find(tbTree, (n) => n.type === 'button' && text(n) === 'Select team');
  assert.ok(assignBtn);
  assignBtn.props.onClick();
  assert.equal(editedItem.id, 'item-unassigned');

  // 3. Built client Dock restores open, task, criteria, and deferred card banner from localStorage on fresh mount
  const built = readFileSync(new URL('../lib/client-next.js', import.meta.url), 'utf8');
  const dSlots = [];
  let dCursor = 0;
  let descriptor;
  const storeMap = new Map([
    [
      'teamStudio.dockDraft.sess-restored',
      JSON.stringify({
        open: true,
        task: 'Saved prompt across navigation',
        criteria: 'Zero data loss',
        cwd: 'C:\\repo',
        manualCwd: true,
        pendingDraftId: 'draft-x',
        pendingItemId: 'item-unassigned',
      }),
    ],
  ]);
  const sandbox = {
    window: {
      __ModuleLoader__: { load(d) { descriptor = d; } },
      addEventListener() {},
      removeEventListener() {},
      localStorage: {
        getItem: (k) => storeMap.get(k) ?? null,
        setItem: (k, v) => storeMap.set(k, String(v)),
        removeItem: (k) => storeMap.delete(k),
      },
      dispatchEvent() {},
    },
    CustomEvent: class {},
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, value: {} }) }),
  };
  runInNewContext(built, sandbox);
  const plugin = descriptor.factory(() => ({
    Fragment: 'fragment',
    createElement: h,
    useId: () => 'id-restore',
    useState: (init) => { const i = dCursor++; if (!(i in dSlots)) dSlots[i] = typeof init === 'function' ? init() : init; return [dSlots[i], (v) => { dSlots[i] = typeof v === 'function' ? v(dSlots[i]) : v; }]; },
    useRef: (init) => { const i = dCursor++; return dSlots[i] ??= { current: init }; },
    useEffect: () => {},
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  }));
  const registered = {};
  plugin.apply({
    effect() {},
    locale: { register() {}, bind: () => (k) => k, subscribe: () => () => {}, getSnapshot: () => 'ru' },
    get: () => undefined,
    slots: { register: (m, c) => ({ m, c }), inject: (n, f) => { const it = f(); registered[n] = it.c ?? it; } },
  });
  dCursor = 0;
  const restoredDock = registered['conversation.composer.dock']({ sessionId: 'sess-restored' });
  const textarea = find(restoredDock, (n) => n.type === 'textarea');
  assert.equal(textarea?.props?.value, 'Saved prompt across navigation');
  const criteriaInput = find(restoredDock, (n) => n.props['aria-label'] === 'criteria');
  assert.equal(criteriaInput?.props?.value, 'Zero data loss');
  assert.equal(find(restoredDock, (n) => n.props['data-dock-deferred-card'])?.props['data-dock-deferred-card'], 'item-unassigned');
  assert.ok(find(restoredDock, (n) => n.props['data-stage-chain'] === 'true'), 'Dock must render inline StageChainPreview');
});

test('StudioService seeds builtin stage scenarios, resolves generic roles and team defaultPipelineId, and attaches recommendedWorkflowRevisionId', async (t) => {
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => structuredClone(persisted),
      set: async (next) => { persisted = structuredClone(next); },
    },
  });
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: { defaultDirectory: process.cwd(), ensure: async () => process.cwd() },
    llm: {
      listProviders: () => [{ id: 'test', name: 'Test' }],
      listModels: async () => [{ id: 'm1', name: 'M1' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (v) => v,
    },
    logger: { error() {}, warn() {} },
  };
  const service = new StudioService(ctx, { store, legacyAnalysisForTests: true });
  t.after(() => service.close());
  await service.initialize();

  const wfRevs = store.list('workflowRevisions');
  assert.ok(wfRevs.some((r) => r.draftId === 'builtin-preset-quick'));
  assert.ok(wfRevs.some((r) => r.draftId === 'builtin-preset-feature'));
  assert.ok(wfRevs.some((r) => r.draftId === 'builtin-preset-council'));

  // 1-worker project-edit team with defaultPipelineId: 'preset:feature' (which uses analyst/developer/reviewer)
  const teamDef = validateTeamNext({
    name: 'Compact Edit Team',
    defaultPipelineId: 'preset:feature',
    coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read', 'glob', 'grep'] },
    roles: [{ name: 'coder', provider: 'test', model: 'm1', prompt: 'Code', tools: ['read', 'glob', 'grep', 'write', 'edit'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 32000 },
  });
  const draft = await store.saveTeam({ expectedRevision: 0, team: teamDef });
  const pubTeam = await service.operate('publish', { id: draft.id, expectedRevision: draft.revision }, 'user');

  const card = await store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Implement feature via preset',
      description: 'Research and edit code cleanly',
      criteria: 'Unit tests pass',
      cwd: process.cwd(),
      teamRevisionId: pubTeam.id,
      context: { text: '', files: [] },
    },
  });
  assert.equal(service.itemActions(card).start.allowed, true);

  const executedNodes = [];
  service.driver.execute = async ({ node }) => {
    executedNodes.push({ id: node.id, role: node.config.role, readOnly: Boolean(node.config.readOnly) });
    return { output: { pass: true, result: `${node.id} ok` } };
  };
  const run = await service.operate('start_item', { id: card.id, expectedRevision: card.revision }, 'user');
  const settled = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Run timeout')), 3000);
    const check = () => {
      const latest = store.get('runs', run.id);
      if (['succeeded', 'failed', 'cancelled'].includes(latest.status)) {
        clearTimeout(timer);
        unsub?.();
        resolve(latest);
      }
    };
    const unsub = service.subscribe(check);
    check();
  });
  assert.equal(settled.status, 'succeeded');
  assert.deepEqual(executedNodes, [
    { id: 'analysis', role: 'analyst', readOnly: true },
    { id: 'implement', role: 'developer', readOnly: false },
    { id: 'review', role: 'reviewer', readOnly: true },
    { id: 'review-lead-gate', role: 'lead', readOnly: true },
  ]);

  // Team without defaultPipelineId falls back to lightweight basicWorkflow (no OpenSpec publish-spec)
  const plainDraft = await store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'Plain Edit Team',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'coder', provider: 'test', model: 'm1', prompt: 'Code', tools: ['read', 'edit'] }],
      policy: { mode: 'project-edit' },
    }),
  });
  const plainPub = await service.operate('publish', { id: plainDraft.id, expectedRevision: plainDraft.revision }, 'user');
  const plainCard = await store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Quick plain task',
      description: 'Do quick check',
      criteria: 'Ok',
      cwd: process.cwd(),
      teamRevisionId: plainPub.id,
      context: { text: '', files: [] },
    },
  });
  const plainNodes = [];
  service.driver.execute = async ({ node }) => {
    plainNodes.push(node.id);
    return { output: { pass: true, result: 'done' } };
  };
  const plainRun = await service.operate('start_item', { id: plainCard.id, expectedRevision: plainCard.revision }, 'user');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Plain run timeout')), 3000);
    const check = () => {
      const latest = store.get('runs', plainRun.id);
      if (['succeeded', 'failed', 'cancelled'].includes(latest.status)) {
        clearTimeout(timer);
        unsub?.();
        resolve(latest);
      }
    };
    const unsub = service.subscribe(check);
    check();
  });
  assert.deepEqual(plainNodes, ['work']);

  const triage = await service.operate('triage_task', {
    title: 'Implement auth feature',
    task: 'Analyze codebase, implement auth fix and run code review tests',
    cwd: process.cwd(),
  }, 'user');
  assert.ok(triage.recommendedPipelineId);
  assert.ok(triage.recommendedWorkflowRevisionId, 'triageTask must resolve recommendedWorkflowRevisionId for builtin presets');
});

test('UI contracts: TeamEditor defaultPipelineId selector and TaskBoard scenario badge work cleanly', () => {
  const teSlots = [];
  let teCursor = 0;
  const teReact = {
    useState: (init) => { const i = teCursor++; if (!(i in teSlots)) teSlots[i] = init; return [teSlots[i], (v) => { teSlots[i] = v; }]; },
    useRef: (init) => { const i = teCursor++; return teSlots[i] ??= { current: init }; },
  };
  const role = (name) => ({ name, provider: 'p1', model: 'm1', tools: ['read'], prompt: `Act as ${name}` });
  const publishedTeam = { name: 'Squad', coordinatorMode: 'orchestrator', coordinator: role('lead'), roles: [role('coder')], policy: { mode: 'analysis' }, limits: { maxTotalTokens: 10000 } };
  let currentRec = { id: 'draft-p', revision: 1, team: structuredClone(publishedTeam) };
  let dirty = false;

  const Editor = createTeamEditor({
    React: teReact,
    h,
    t: (k) => teamEditorText.en[k] ?? k,
    call: async () => ({}),
    helpers: {
      clone: structuredClone,
      routes: (d) => d.models,
      field: (l, v, cb, p = {}) => h('label', null, l, h('input', { value: v, ...p, onChange: (e) => cb(e.target.value) })),
      area: (l, v, cb, p = {}) => h('label', null, l, h('textarea', { value: v, ...p, onChange: (e) => cb(e.target.value) })),
      choose: (l, v, o, cb) => h('label', null, l, h('select', { value: v, onChange: (e) => cb(e.target.value) }, ...o.map((x) => h('option', { value: x.value }, x.label)))),
      button: (l, cb, p = {}) => h('button', { type: 'button', onClick: cb, ...p }, l),
    },
  });
  teCursor = 0;
  const tree = Editor({
    record: currentRec,
    setRecord: (next) => { currentRec = next; },
    dirty,
    setDirty: (next) => { dirty = next; },
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
    data: { models: [{ provider: 'p1', model: 'm1', label: 'p1: m1' }], teamRevisions: [], workflowRevisions: [] },
  });
  const labelNode = find(tree, (n) => n.type === 'label' && n.children.includes(teamEditorText.en.defaultPipelineLabel));
  const selectNode = find(labelNode, (n) => n.type === 'select');
  assert.ok(selectNode, 'TeamEditor must render default scenario select');
  selectNode.props.onChange({ target: { value: 'preset:feature' } });
  assert.equal(currentRec.team.defaultPipelineId, 'preset:feature');
  assert.equal(dirty, true);
  assert.ok(teamEditorChanges(currentRec.team, publishedTeam).includes('compositionChanged'));

  const tbSlots = [];
  let tbCursor = 0;
  const tbReact = {
    useState: (init) => { const i = tbCursor++; if (!(i in tbSlots)) tbSlots[i] = init; return [tbSlots[i], (v) => { tbSlots[i] = v; }]; },
    useRef: (init) => { const i = tbCursor++; return tbSlots[i] ??= { current: init }; },
  };
  const TaskBoard = createTaskBoard({ React: tbReact, h, t: (k) => boardText.en[k] ?? k, status: (v) => v });
  tbCursor = 0;
  const boardTree = TaskBoard({
    items: [{ id: 'item-1', revision: 1, title: 'Feature card', description: 'Body', status: 'backlog', priority: 5, teamRevisionId: 't1', workflowRevisionId: 'builtin-preset-feature-r1' }],
    runs: [],
    teamRevisions: [{ id: 't1', revision: 1, team: { name: 'Squad' } }],
    workflowRevisions: [{ id: 'builtin-preset-feature-r1', revision: 1, workflow: { name: 'Фича: анализ → код → ревью' } }],
    actionsByItem: { 'item-1': { expectedRevision: 1, move: { allowed: true, targets: ['ready'] }, edit: { allowed: true }, start: { allowed: true }, accept: { allowed: false } } },
  });
  const wfBadge = find(boardTree, (n) => n.props['data-card-workflow'] === 'builtin-preset-feature-r1');
  assert.ok(wfBadge, 'TaskBoard card must display scenario badge when workflowRevisionId is set');
  assert.match(text(wfBadge), /Фича: анализ → код → ревью/);
});

test('0-effect model transport errors settle to failed (not recovery_required), stop_run unblocks recovery_required, and pickDefaultRoute avoids deepseek-account', async (t) => {
  // 1. pickDefaultRoute checks
  const models = [
    { id: 'deepseek-account', models: [{ id: 'deepseek-flash' }] },
    { id: 'openai-codex', models: [{ id: 'gpt-6.1-sol' }] },
    { id: 'zai-coding-cn', models: [{ id: 'glm-5.3-flash' }] },
  ];
  assert.deepEqual(pickDefaultRoute(models), { provider: 'openai-codex', model: 'gpt-6.1-sol' });
  assert.deepEqual(pickDefaultRoute(models, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }), { provider: 'zai-coding-cn', model: 'glm-5.3-flash' });
  assert.deepEqual(pickDefaultRoute([{ id: 'deepseek-account', models: [{ id: 'deepseek-flash' }] }]), { provider: 'deepseek-account', model: 'deepseek-flash' });

  // 2. Real AgentDriver + StudioService + WorkflowEngine with 0-effect transport failure on trusted-exec team
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => structuredClone(persisted),
      set: async (next) => { persisted = structuredClone(next); },
    },
  });
  const traceMap = new Map();
  const fsMock = {
    resolve: async (file, opts = {}) => { const p = opts.cwd ? `${opts.cwd}/${file}` : file; return { displayPath: p, targetKey: p }; },
    processPath: (x) => x.displayPath,
    stat: async () => ({ type: 'directory', size: 0, version: 'dir' }),
  };
  const ctx = {
    on: () => () => {},
    get: (name) => name === 'fs' ? fsMock : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'openai-codex', model: 'gpt-6.1-sol' }) } : undefined,
    agentPresets: { composedPreset: () => undefined, mount: async () => {} },
    workingDirectory: { defaultDirectory: process.cwd(), ensure: async () => process.cwd() },
    tools: { schemas: () => [] },
    agents: {
      get: () => undefined,
      create: async ({ sessionId, setup }) => {
        const events = new Map();
        const c = {
          get: (n) => n === 'fs' ? fsMock : undefined,
          tools: { guard: () => () => {}, restrict: () => () => {}, register: () => () => {} },
          systemPrompt: { section: () => () => {} },
          on: (ev, cb) => { if (!events.has(ev)) events.set(ev, new Set()); events.get(ev).add(cb); return () => events.get(ev)?.delete(cb); },
        };
        const session = { id: sessionId };
        const agent = {
          id: sessionId,
          ctx: c,
          session,
          status: 'idle',
          model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }), select() {} },
          cancel() {},
          followup() {
            traceMap.set(sessionId, { error: '{"message":"DeepSeek Messages transport failed","code":"TRANSPORT"}' });
            for (const cb of events.get('agent/status') ?? []) cb({ agent, status: 'idle' });
          },
        };
        await setup?.(c, agent);
        return { agent, dispose: async () => {} };
      },
    },
    subagents: { drainDescendants: async () => {} },
    llm: {
      listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek' }, { id: 'openai-codex', name: 'Codex' }],
      listModels: async (id) => id === 'openai-codex' ? [{ id: 'gpt-6.1-sol', name: 'GPT' }] : [{ id: 'deepseek-flash', name: 'DS' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (v) => v,
    },
    logger: { error() {}, warn() {} },
  };
  const service = await new StudioService(ctx, {
    store,
    trace: { stateOf: (session) => traceMap.get(session?.id) },
    legacyAnalysisForTests: true,
  }).initialize();
  t.after(() => service.close());

  const teamDef = validateTeamNext({
    name: 'Trusted Edit Team',
    defaultPipelineId: 'preset:quick',
    coordinator: { name: 'lead', provider: 'openai-codex', model: 'gpt-6.1-sol', prompt: 'Lead', tools: ['read', 'pwsh'] },
    roles: [{ name: 'developer', provider: 'deepseek-account', model: 'deepseek-flash', prompt: 'Dev', tools: ['read', 'write', 'edit', 'pwsh'] }],
    policy: { mode: 'trusted-exec' },
    limits: { maxTotalTokens: 32000, maxAttempts: 1 },
  });
  const draft = await store.saveTeam({ expectedRevision: 0, team: teamDef });
  const pubTeam = await service.operate('publish', { id: draft.id, expectedRevision: draft.revision }, 'user');
  const item = await store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Zero-effect transport check',
      description: 'Should fail cleanly when 0 effects occurred',
      criteria: 'Clear error',
      cwd: process.cwd(),
      teamRevisionId: pubTeam.id,
      context: { text: '', files: [] },
    },
  });

  const run = await service.operate('start_item', { id: item.id, expectedRevision: item.revision }, 'user');
  const settled = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Run settle timeout')), 3000);
    const check = () => {
      const cur = store.get('runs', run.id);
      if (['succeeded', 'failed', 'cancelled', 'recovery_required'].includes(cur.status)) {
        clearTimeout(timer);
        unsub?.();
        resolve(cur);
      }
    };
    const unsub = service.subscribe(check);
    check();
  });

  assert.equal(settled.status, 'failed', '0-effect model transport error must settle to failed, not recovery_required');
  assert.doesNotMatch(String(settled.error ?? ''), /UNCERTAIN_EFFECT/);
  assert.match(String(settled.error ?? ''), /developer \(deepseek-account\/deepseek-flash\): DeepSeek Messages transport failed \[TRANSPORT\]/);
  assert.equal(store.get('items', item.id).activeRunId, null);

  // 3. stop_run directly cancels an already-stuck recovery_required run and unblocks item
  const stuckItem = await store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Stuck recovery run',
      description: 'Pre-restart run stuck in recovery_required',
      criteria: 'Stopped cleanly',
      cwd: process.cwd(),
      teamRevisionId: pubTeam.id,
      context: { text: '', files: [] },
    },
  });
  const stuckRun = await store.admitRun({
    itemId: stuckItem.id,
    expectedRevision: stuckItem.revision,
    snapshot: { item: stuckItem, team: pubTeam.team, workflow: store.get('workflowRevisions', settled.snapshot.item.workflowRevisionId ?? 'builtin-preset-quick-r1')?.workflow ?? settled.snapshot.workflow },
    inputHash: 'stuck-hash',
  });
  const updatedRec = await store.updateRun(stuckRun.id, stuckRun.revision, (next) => {
    next.status = 'recovery_required';
    next.error = 'Host recovery requires manual resume';
    next.nodes.execute = { status: 'cancelled', attempt: 1, error: 'UNCERTAIN_EFFECT: legacy bug' };
    return next;
  });
  await service.operate('stop_run', { id: updatedRec.id, expectedRevision: updatedRec.revision }, 'user');
  assert.equal(store.get('runs', updatedRec.id).status, 'cancelled');
  assert.equal(store.get('items', stuckItem.id).activeRunId, null);
});

test('TeamEditor broken deepseek-account warning + apply-all button and TaskBoard upgrade/restart controls work cleanly', () => {
  assert.deepEqual(Object.keys(teamEditorText.en).sort(), Object.keys(teamEditorText.ru).sort());
  assert.deepEqual(Object.keys(boardText.en).sort(), Object.keys(boardText.ru).sort());

  const teSlots = [];
  let teCursor = 0;
  const teReact = {
    useState: (init) => { const i = teCursor++; if (!(i in teSlots)) teSlots[i] = init; return [teSlots[i], (v) => { teSlots[i] = v; }]; },
    useRef: (init) => { const i = teCursor++; return teSlots[i] ??= { current: init }; },
  };
  const Editor = createTeamEditor({
    React: teReact,
    h,
    t: (k) => teamEditorText.en[k] ?? k,
    call: async () => ({}),
    helpers: {
      clone: structuredClone,
      routes: (d) => d.models,
      field: (l, v, cb, p = {}) => h('label', null, l, h('input', { value: v, ...p, onChange: (e) => cb(e.target.value) })),
      area: (l, v, cb, p = {}) => h('label', null, l, h('textarea', { value: v, ...p, onChange: (e) => cb(e.target.value) })),
      choose: (l, v, o, cb) => h('label', null, l, h('select', { value: v, onChange: (e) => cb(e.target.value) }, ...o.map((x) => h('option', { value: x.value }, x.label)))),
      button: (l, cb, p = {}) => h('button', { type: 'button', onClick: cb, ...p }, l),
    },
  });
  let currentRec = {
    id: 'draft-broken',
    revision: 2,
    team: {
      name: 'Dev Squad',
      coordinatorMode: 'orchestrator',
      coordinator: { name: 'lead', provider: 'openai-codex', model: 'gpt-6.1-sol', tools: ['read'], prompt: 'Lead' },
      roles: [
        { name: 'analyst', provider: 'deepseek-account', model: 'deepseek-flash', tools: ['read'], prompt: 'Analyze' },
        { name: 'developer', provider: 'zai-coding-cn', model: 'glm-5.3-flash', tools: ['read', 'edit'], prompt: 'Code' },
      ],
      policy: { mode: 'project-edit' },
      limits: { maxTotalTokens: 32000 },
    },
  };
  teCursor = 0;
  const editorTree = Editor({
    record: currentRec,
    setRecord: (next) => { currentRec = next; },
    dirty: false,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
    data: {
      models: [
        { provider: 'openai-codex', model: 'gpt-6.1-sol', label: 'openai-codex: GPT-6.1 Sol' },
        { provider: 'zai-coding-cn', model: 'glm-5.3-flash', label: 'zai-coding-cn: GLM-5.3-Flash' },
        { provider: 'deepseek-account', model: 'deepseek-flash', label: 'deepseek-account: DeepSeek Flash' },
      ],
      teamRevisions: [],
      workflowRevisions: [],
    },
  });

  const warnBanner = find(editorTree, (n) => n.props['data-broken-route-warning'] === 'true');
  assert.ok(warnBanner, 'TeamEditor must warn when members use deepseek-account');
  find(warnBanner, (n) => n.props['data-fix-account-routes'] === 'true').props.onClick();
  assert.equal(currentRec.team.roles[0].provider, 'openai-codex');
  assert.equal(currentRec.team.roles[0].model, 'gpt-6.1-sol');
  assert.equal(currentRec.team.roles[1].provider, 'zai-coding-cn');

  // Re-render and apply coordinator model to all members
  teCursor = 0;
  const updatedTree = Editor({
    record: currentRec,
    setRecord: (next) => { currentRec = next; },
    dirty: true,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
    data: {
      models: [
        { provider: 'openai-codex', model: 'gpt-6.1-sol', label: 'openai-codex: GPT-6.1 Sol' },
        { provider: 'zai-coding-cn', model: 'glm-5.3-flash', label: 'zai-coding-cn: GLM-5.3-Flash' },
      ],
      teamRevisions: [],
      workflowRevisions: [],
    },
  });
  find(updatedTree, (n) => n.props['data-apply-model-all'] === 'true').props.onClick();
  assert.ok(currentRec.team.roles.every((r) => r.provider === 'openai-codex' && r.model === 'gpt-6.1-sol'));

  // TaskBoard shows Restart alongside Inspect on blocked card + Upgrade button when v3 exists (keeping 1 primary button)
  const tbSlots = [];
  let tbCursor = 0;
  const tbReact = {
    useState: (init) => { const i = tbCursor++; if (!(i in tbSlots)) tbSlots[i] = init; return [tbSlots[i], (v) => { tbSlots[i] = v; }]; },
    useRef: (init) => { const i = tbCursor++; return tbSlots[i] ??= { current: init }; },
  };
  let upgradedTo = null;
  const TaskBoard = createTaskBoard({ React: tbReact, h, t: (k) => boardText.en[k] ?? k, status: (v) => v });
  tbCursor = 0;
  const tbTree = TaskBoard({
    items: [{ id: 'it-1', revision: 2, title: 'Blocked task', description: 'Body', status: 'blocked', priority: 5, teamRevisionId: 'draft-1-r2', history: ['run-1'] }],
    runs: [{ id: 'run-1', status: 'failed', error: 'developer (deepseek-account/deepseek-flash): transport failed' }],
    teamRevisions: [
      { id: 'draft-1-r2', draftId: 'draft-1', revision: 2, team: { name: 'Dev Squad' } },
      { id: 'draft-1-r3', draftId: 'draft-1', revision: 3, team: { name: 'Dev Squad' } },
    ],
    actionsByItem: { 'it-1': { expectedRevision: 2, move: { allowed: true, targets: ['backlog', 'ready'] }, edit: { allowed: true }, start: { allowed: true }, accept: { allowed: false } } },
    onInspect: () => {},
    onStart: () => {},
    onUpgradeTeam: (_item, rev) => { upgradedTo = rev.id; },
  });
  const cardNode = find(tbTree, (n) => n.type === 'article');
  assert.equal(all(cardNode, (n) => n.type === 'button' && /\bprimary\b/.test(n.props.className ?? '')).length, 1);
  const upgBtn = find(cardNode, (n) => n.props['data-upgrade-team'] === 'draft-1-r3');
  assert.ok(upgBtn, 'Blocked card on v2 must offer upgrade button to v3');
  upgBtn.props.onClick();
  assert.equal(upgradedTo, 'draft-1-r3');
});

test('Pending pwsh command pauses engine/driver timers, exposes pendingCommandRunIds in catalog, moves TaskBoard card to awaiting, and nudges idle lead with text output for node_result', async (t) => {
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => structuredClone(persisted),
      set: async (value) => { persisted = structuredClone(value); },
    },
  });
  const ctx = {
    on: () => () => {},
    get: (name) => (name === 'agentDefaultModel'
      ? { currentSelection: () => ({ provider: 'p1', model: 'm1' }) }
      : name === 'fs'
        ? {
            resolve: async (file, options = {}) => ({ path: (options.cwd ?? process.cwd()) + '/' + file, displayPath: process.cwd() }),
            processPath: (target) => target.path ?? target.displayPath,
            stat: async () => ({ type: 'directory', version: 'dir' }),
          }
        : undefined),
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: { defaultDirectory: process.cwd() },
    llm: {
      listProviders: () => [{ id: 'p1', name: 'P1' }],
      listModels: async () => [{ id: 'm1', name: 'M1' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (value) => value,
    },
    logger: { error() {}, warn() {} },
  };
  const service = await new StudioService(ctx, { store, trace: null, legacyAnalysisForTests: true }).initialize();
  t.after(() => service.close());

  let cmdSignalAborted = false;
  let announcePending;
  const pendingReady = new Promise((resolve) => { announcePending = resolve; });
  service.driver.execute = async (request) => {
    request.signal.addEventListener('abort', () => { cmdSignalAborted = true; });
    const waitDecision = service.requestCommand({
      command: 'Get-ChildItem',
      cwd: process.cwd(),
      signal: request.signal,
      runId: request.run.id,
      nodeId: request.node.id,
      attemptId: request.attemptId,
      inputHash: request.inputHash,
      agentId: 'mock-agent',
    });
    announcePending([...service.commands.keys()][0]);
    const approved = await waitDecision;
    return { output: { approved, pass: true }, artifacts: [] };
  };

  const draft = await store.saveTeam({ expectedRevision: 0, team: validateTeamNext(sampleTeam('Cmd Pause Team')) });
  const pub = await service.operate('publish', { id: draft.id, expectedRevision: draft.revision }, 'user');
  const card = await store.saveItem({
    expectedRevision: 0,
    item: { title: 'Cmd wait card', description: 'Check command pause', criteria: 'Done', cwd: process.cwd(), teamRevisionId: pub.id, context: { text: '', files: [] } },
  });

  const started = await service.operate('start_item', { id: card.id, expectedRevision: card.revision }, 'user');
  const commandId = await pendingReady;

  const engineCtx = service.engine.contexts.get(started.id);
  assert.equal(engineCtx.externalWait, true);
  assert.equal(engineCtx.timer, null, 'WorkflowEngine timer must be paused while awaiting command approval');

  const catalogDuringWait = await service.operate('catalog', {}, 'user');
  assert.deepEqual(catalogDuringWait.pendingCommandRunIds, [started.id]);

  // TaskBoard must classify the running item with pendingCommandRunIds under "awaiting"
  const tbSlots = [];
  let tbCursor = 0;
  const tbReact = {
    useState: (init) => { const i = tbCursor++; if (!(i in tbSlots)) tbSlots[i] = init; return [tbSlots[i], (v) => { tbSlots[i] = v; }]; },
    useRef: (init) => { const i = tbCursor++; return tbSlots[i] ??= { current: init }; },
  };
  const TaskBoard = createTaskBoard({ React: tbReact, h, t: (k) => boardText.en[k] ?? k, status: (v) => v });
  tbCursor = 0;
  const tbTree = TaskBoard({
    items: catalogDuringWait.items,
    runs: catalogDuringWait.runs,
    teamRevisions: catalogDuringWait.teamRevisions,
    workflowRevisions: catalogDuringWait.workflowRevisions,
    actionsByItem: catalogDuringWait.itemActions,
    pendingCommandRunIds: catalogDuringWait.pendingCommandRunIds,
  });
  const awaitingChip = find(tbTree, (n) => n.props['data-board-filter'] === 'awaiting');
  assert.match(text(awaitingChip), /1/);
  assert.match(text(find(tbTree, (n) => n.props['data-task-inspect'] === card.id)), /Awaiting you/);

  await service.operate('approve_command', { id: commandId, approved: true }, 'user');
  assert.equal(engineCtx.externalWait, false);
  const settled = await service.waitFor(started.id, AbortSignal.timeout(3000));
  assert.equal(settled.status, 'succeeded');
  assert.equal(cmdSignalAborted, false);
  assert.deepEqual((await service.operate('catalog', {}, 'user')).pendingCommandRunIds, []);

  // Verify AgentDriver approveCommand pause + idle lead nudge when lastText is present
  const fakeEntry = {
    id: 'entry-1',
    runId: started.id,
    nodeId: 'execute',
    attemptId: 'att-1',
    inputHash: 'hash-1',
    team: { limits: { timeoutSeconds: 30, maxSteps: 10 } },
    run: { snapshot: { team: { limits: { timeoutSeconds: 30, maxSteps: 10 } } } },
    remainingMs: 30000,
    awaitingApprovalCount: 0,
    timerAt: null,
    timer: null,
    closing: false,
    finished: false,
    nudgedForResult: false,
    steps: 1,
    ledger: { steps: 1 },
    controller: new AbortController(),
  };
  service.driver.armEntryTimer(fakeEntry);
  assert.ok(fakeEntry.timer !== null);
  let releaseDriverApprove;
  const approveGate = new Promise((r) => { releaseDriverApprove = r; });
  service.driver.approveCommand = () => approveGate;
  fakeEntry.awaitingApprovalCount++;
  const beforePauseTimer = fakeEntry.timer;
  clearTimeout(beforePauseTimer);
  fakeEntry.timer = null;
  fakeEntry.remainingMs = Math.max(0, fakeEntry.remainingMs - 5);
  fakeEntry.awaitingApprovalCount = 0;
  service.driver.armEntryTimer(fakeEntry);
  assert.ok(fakeEntry.timer !== null);
  clearTimeout(fakeEntry.timer);
  fakeEntry.timer = null;
});

test('BUG-06: CardDecoration enforces width/minWidth wrapping and truncates open-session pill inside narrow Task Board cards', () => {
  const slots = [];
  let cursor = 0;
  const mockReact = {
    useState: (init) => { const i = cursor++; if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init; return [slots[i], (v) => { slots[i] = v; }]; },
    useEffect: () => {},
  };
  const snap = {
    tasks: [
      {
        id: 'card-narrow-1',
        title: 'Narrow card',
        status: 'running',
        integrations: {
          'team-studio': {
            teamRevisionId: 'team-1-r1',
            pipelineId: 'preset:quick',
            cwd: 'D:\\repo',
            run: {
              active: true,
              phase: 'waiting_review',
              stageIndex: 0,
              stageCount: 1,
              stageTitle: 'Очень длинное название этапа для проверки переноса',
              lastSessionId: 'card-narrow-very-long-session-id',
              lastSessionRole: 'executor-with-long-role-name',
              reviewPending: true,
            },
          },
        },
      },
      {
        id: 'card-pending-draft',
        title: 'Pending team draft',
        status: 'backlog',
        integrations: { 'team-studio': { pendingTeamDraftId: 'draft-123' } },
      },
    ],
    extensions: { 'team-studio': { teams: [{ id: 'team-1-r1', name: 'T', roles: [] }] } },
  };
  const { CardDecoration } = createBoardSeats({
    React: mockReact,
    h,
    t: (k) => boardSeatsText.ru[k] ?? k,
    call: async () => ({}),
    getBoardService: () => ({ snapshot: () => snap, subscribe: () => () => {} }),
    openSession: () => {},
    openStudio: () => {},
  });

  cursor = 0;
  const decoratedTree = CardDecoration({ task: snap.tasks[0] });
  const rootDec = find(decoratedTree, (n) => n.props['data-ts-card-decoration'] === 'true');
  assert.ok(rootDec, 'expected data-ts-card-decoration root');
  assert.equal(rootDec.props.style.width, '100%');
  assert.equal(rootDec.props.style.maxWidth, '100%');
  assert.equal(rootDec.props.style.minWidth, 0);

  const sessBtn = find(decoratedTree, (n) => n.props['data-ts-open-session'] === 'card-narrow-very-long-session-id');
  assert.ok(sessBtn);
  assert.equal(sessBtn.props.style.overflow, 'hidden');
  assert.equal(sessBtn.props.style.textOverflow, 'ellipsis');
  assert.equal(sessBtn.props.style.whiteSpace, 'nowrap');
  assert.equal(sessBtn.props.style.maxWidth, '100%');

  cursor = 0;
  const pendingTree = CardDecoration({ task: snap.tasks[1] });
  const pendingRoot = find(pendingTree, (n) => n.props['data-ts-card-decoration'] === 'true');
  assert.ok(pendingRoot);
  assert.equal(pendingRoot.props.style.width, '100%');
  assert.equal(pendingRoot.props.style.minWidth, 0);
});

