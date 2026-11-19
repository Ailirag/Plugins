import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { contentHash, validateTeamNext } from '../definitions.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { createTeamEditor } from '../client-team-editor.js';
import { createTaskBoard, boardText } from '../client-task-board.js';
import * as projections from '../studio-view-model.js';

const clone = value => JSON.parse(JSON.stringify(value));

function makeTeam(extra = {}) {
  const baseMember = (name, title, tools, prompt) => ({
    name,
    title,
    provider: 'test',
    model: 'm1',
    tools,
    prompt,
  });
  return {
    name: 'Канбан-команда',
    coordinatorMode: 'orchestrator',
    coordinator: baseMember('lead', 'Координатор', ['read', 'glob', 'grep'], 'Координируй работу стадий.'),
    roles: [
      baseMember('analyst', 'Аналитик', ['read', 'glob', 'grep'], 'Проведи анализ задачи.'),
      baseMember('developer', 'Разработчик', ['read', 'glob', 'grep', 'write', 'edit'], 'Реализуй решение.'),
      baseMember('tester', 'Тестировщик', ['read', 'glob', 'grep', 'pwsh'], 'Проверь тестами.'),
      baseMember('reviewer', 'Ревьюер', ['read', 'glob', 'grep'], 'Сделай ревью.'),
    ],
    policy: { mode: 'trusted-exec' },
    limits: { maxSteps: 24, timeoutSeconds: 120, maxMessages: 12, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
    ...extra,
  };
}

async function createKanbanHarness(t, options = {}) {
  const cwd = options.cwd ?? await mkdtemp(path.join(os.tmpdir(), 'ts-kanban-'));
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => clone(persisted),
      set: async value => { persisted = clone(value); },
    },
  });

  const liveAgents = new Map();
  const sessionEvents = new Map();
  const sessionTitles = new Map();
  const workspacesByPath = new Map();
  const archivedSessions = new Set();
  const createdSessions = [];
  const promptCalls = [];
  const permissionCalls = [];
  const projectionRegistrations = [];
  const globalHooks = new Map();
  const registeredTools = new Map();
  const userQuestionsProjection = {
    states: new Map(),
    stateOf(session) { return this.states.get(session.id) ?? { active: [] }; },
  };

  function applyProjections(session) {
    const events = sessionEvents.get(session.id) ?? [];
    for (const reg of projectionRegistrations) {
      let state = reg.init();
      for (const ev of events) state = reg.apply(state, ev);
      reg.states.set(session.id, state);
    }
  }

  function pushSessionEvent(session, type, data) {
    if (!sessionEvents.has(session.id)) sessionEvents.set(session.id, []);
    sessionEvents.get(session.id).push({ type, data, time: Date.now() });
    applyProjections(session);
  }

  function makeAgent({ sessionId, cwd: sessionCwd, agentPreset }) {
    const hooks = new Map();
    const session = { id: sessionId, header: { cwd: sessionCwd } };
    let selection = { provider: 'test', model: 'm1' };
    let disposed = false;
    const agent = {
      id: sessionId,
      session,
      cwd: sessionCwd,
      meta: { cwd: sessionCwd, agentPreset },
      status: 'idle',
      get disposed() { return disposed; },
      model: {
        current: () => clone(selection),
        select: value => { selection = clone(value); },
      },
      ctx: {
        on(name, fn) {
          if (!hooks.has(name)) hooks.set(name, new Set());
          hooks.get(name).add(fn);
          return () => hooks.get(name).delete(fn);
        },
        emit(name, payload) {
          for (const fn of [...(hooks.get(name) ?? [])]) fn(payload);
        },
      },
      cancel() {
        agent.status = 'idle';
        agent.ctx.emit('agent/status', { agent, status: 'idle' });
      },
      async callTool(name, args) {
        const entry = registeredTools.get(name);
        assert.ok(entry, `Tool ${name} not registered`);
        return entry.definition.execute(args, { agent });
      },
      followup(msg) {
        void runSimulatedTurn(agent, msg);
      },
      async dispose() {
        disposed = true;
        liveAgents.delete(sessionId);
      },
    };
    liveAgents.set(sessionId, agent);
    return agent;
  }

  async function runSimulatedTurn(agent, msg) {
    const text = (msg?.content ?? []).map(b => b.text).join('\n');
    const turnIdx = (sessionEvents.get(agent.session.id) ?? []).filter(e => e.type === 'turn/start').length + 1;
    agent.status = 'running';
    pushSessionEvent(agent.session.id ? agent.session : { id: agent.id }, 'turn/start', {});
    pushSessionEvent(agent.session, 'request/header', { header: { config: agent.model.current() } });
    agent.ctx.emit('agent/status', { agent, status: 'running' });

    const handler = options.onTurn ?? (async () => ({ text: 'Результат этапа готов.' }));
    try {
      const outcome = await handler({
        agent,
        sessionId: agent.session.id,
        text,
        turnIdx,
        pushEvent: (type, data) => pushSessionEvent(agent.session, type, data),
      });
      if (outcome?.text) {
        pushSessionEvent(agent.session, 'assistant/message', {
          message: { role: 'assistant', content: [{ type: 'text', text: outcome.text }] },
        });
      }
      pushSessionEvent(agent.session, 'turn/end', { reason: outcome?.error ? { kind: 'error', error: outcome.error } : { kind: 'completed' } });
    } catch (err) {
      pushSessionEvent(agent.session, 'turn/end', { reason: { kind: 'error', error: String(err?.message ?? err) } });
    } finally {
      agent.status = 'idle';
      agent.ctx.emit('agent/status', { agent, status: 'idle' });
    }
  }

  const workspaceRegistry = {
    async create(dirPath, title) {
      const key = path.resolve(dirPath);
      if (!workspacesByPath.has(key)) {
        workspacesByPath.set(key, {
          id: `ws-${workspacesByPath.size + 1}`,
          path: key,
          title: title || path.basename(key),
          sessionIds: [],
          async attachSession(sid) {
            if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid);
          },
        });
      }
      return workspacesByPath.get(key);
    },
    list: () => [...workspacesByPath.values()],
    get: id => [...workspacesByPath.values()].find(ws => ws.id === id),
    archivedSessionIds: [],
    async archiveSession(sid) {
      archivedSessions.add(sid);
      if (!this.archivedSessionIds.includes(sid)) this.archivedSessionIds.push(sid);
    },
    async unarchiveSession(sid) {
      archivedSessions.delete(sid);
      this.archivedSessionIds = this.archivedSessionIds.filter(id => id !== sid);
    },
  };

  const sessionController = {
    async create({ sessionId, workspaceId, cwd: createCwd, agentPreset }) {
      const ws = workspaceId ? workspaceRegistry.get(workspaceId) : null;
      const effCwd = ws?.path ?? createCwd ?? cwd;
      const agent = makeAgent({ sessionId, cwd: effCwd, agentPreset });
      createdSessions.push({ sessionId, workspaceId, cwd: effCwd, agentPreset });
      if (ws) await ws.attachSession(sessionId);
      for (const fn of globalHooks.get('agent/created') ?? []) await fn({ agent });
      return { sessionId, agentPreset };
    },
    async resolveAgent(sessionId) {
      const agent = liveAgents.get(sessionId);
      if (!agent) return { error: { message: 'not found' } };
      return { agent };
    },
    async rename({ sessionId, title }) {
      sessionTitles.set(sessionId, title);
      return { title, seq: 1 };
    },
    async prompt(req, signal) {
      signal.throwIfAborted();
      promptCalls.push(clone(req));
      const agent = liveAgents.get(req.sessionId);
      assert.ok(agent, `Missing agent ${req.sessionId}`);
      void runSimulatedTurn(agent, { content: req.content });
      return { accepted: true };
    },
  };

  const ctx = {
    on(name, fn) {
      if (!globalHooks.has(name)) globalHooks.set(name, new Set());
      globalHooks.get(name).add(fn);
      return () => globalHooks.get(name).delete(fn);
    },
    get(name) {
      if (name === 'workspaceRegistry') return workspaceRegistry;
      if (name === 'sessionController') return sessionController;
      if (name === 'sessionTitle') return { rename: (s, title) => { sessionTitles.set(s.id, title); return { title, seq: 1 }; } };
      if (name === 'permissionPresets') return { names: ['read-only', 'workspace-write', 'danger-full-access'], set: (s, preset) => permissionCalls.push({ sessionId: s.id, preset }) };
      if (name === 'fs') {
        return {
          resolve: async (file, opt = {}) => {
            const p = path.resolve(opt.cwd ?? cwd, file);
            return { displayPath: p, targetKey: p.toLowerCase() };
          },
          processPath: target => target.displayPath,
          stat: async () => ({ type: 'directory', version: 'dir' }),
        };
      }
      return undefined;
    },
    agents: {
      get: id => liveAgents.get(id),
      create: async opts => {
        const agent = makeAgent({ sessionId: opts.sessionId, cwd: opts.meta?.cwd ?? cwd, agentPreset: opts.meta?.agentPreset });
        return { agent, dispose: () => agent.dispose() };
      },
    },
    agentPresets: { composedPreset: () => undefined, mount: async () => {} },
    tools: {
      register(definition, opts = {}) {
        registeredTools.set(definition.name, { definition, opts });
        return () => registeredTools.delete(definition.name);
      },
      schemas: () => [...registeredTools.values()].map(v => v.definition),
      executable: () => undefined,
    },
    sessionProjections: {
      async register({ key, init, apply }) {
        const reg = { key, init, apply, states: new Map() };
        projectionRegistrations.push(reg);
        return {
          stateOf: session => reg.states.get(session.id) ?? init(),
          dispose: async () => {
            const idx = projectionRegistrations.indexOf(reg);
            if (idx >= 0) projectionRegistrations.splice(idx, 1);
          },
        };
      },
      stateOf(session, key) {
        if (key === 'userQuestions') return userQuestionsProjection.stateOf(session);
        const reg = projectionRegistrations.find(r => r.key === key);
        return reg ? (reg.states.get(session.id) ?? reg.init()) : undefined;
      },
    },
    workingDirectory: {
      defaultDirectory: cwd,
      ensure: async agent => agent.cwd ?? cwd,
    },
    llm: {
      listProviders: () => [{ id: 'test', name: 'Test' }],
      listModels: async () => [{ id: 'm1', name: 'M1' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'medium' }] } }),
      resolveCallConfig: async v => v,
    },
    logger: { warn() {}, error() {} },
  };

  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();
  if (service.sessionDriver) service.sessionDriver.pollIntervalMs = 5;
  t.after(() => service.close());

  return {
    cwd,
    store,
    service,
    workspaceRegistry,
    createdSessions,
    promptCalls,
    permissionCalls,
    archivedSessions,
  };
}

test('kanbanColumns schema preserves legacy hash when omitted and validates role/system constraints', () => {
  const legacyA = validateTeamNext(makeTeam());
  const legacyB = validateTeamNext(makeTeam());
  assert.equal(Object.hasOwn(legacyA, 'kanbanColumns'), false);
  assert.equal(contentHash(legacyA), contentHash(legacyB));

  const valid = validateTeamNext(makeTeam({
    kanbanColumns: [
      { id: 'analysis', title: 'Анализ', role: 'analyst', readOnly: true, sessionMode: 'reuse_role', autoStart: true },
      { id: 'develop', title: 'Разработка', role: 'developer', sessionMode: 'reuse_role', prompt: 'Пиши код по анализу.' },
      { id: 'testing', title: 'Тестирование', role: 'tester', sessionMode: 'fresh', autoAdvance: false },
      { id: 'code-review', title: 'Ревью', role: 'reviewer', readOnly: true, sessionMode: 'reuse_card', autoAdvance: false },
    ],
  }));
  assert.equal(valid.kanbanColumns.length, 4);
  assert.notEqual(contentHash(valid), contentHash(legacyA));

  assert.throws(() => validateTeamNext(makeTeam({
    kanbanColumns: [{ id: 'review', title: 'Bad shadow', role: 'reviewer' }],
  })), /shadow a system board status|Invalid/);

  assert.throws(() => validateTeamNext(makeTeam({
    kanbanColumns: [
      { id: 'stage1', title: 'Stage 1', role: 'analyst' },
      { id: 'stage1', title: 'Stage 1 dup', role: 'developer' },
    ],
  })), /Duplicate kanban column id/);

  assert.throws(() => validateTeamNext(makeTeam({
    kanbanColumns: [{ id: 'stage1', title: 'Missing role', role: 'ghost' }],
  })), /unknown team role|ghost/);

  assert.throws(() => validateTeamNext(makeTeam({
    kanbanColumns: [{ id: 'stage1', title: 'Bad mode', role: 'analyst', sessionMode: 'invalid_mode' }],
  })));
});

test('StudioService + SessionFirstDriver run role-bound kanban columns, preserve status, hand off prior outputs, honor sessionMode, rework & accept', async t => {
  const f = await createKanbanHarness(t, {
    onTurn: async ({ text }) => {
      if (text.includes('analysis-marker')) return { text: 'АНАЛИЗ-ИТОГ: найден файл foo.js, план готов.' };
      if (text.includes('Доработай кеширование')) return { text: 'РАЗРАБОТКА-ПРАВКА: кеширование доработано.' };
      if (text.includes('develop-marker')) return { text: 'РАЗРАБОТКА-ИТОГ: модуль foo.js изменён.' };
      if (text.includes('testing-marker')) return { text: 'ТЕСТ-ИТОГ: 12/12 тестов пройдено.' };
      return { text: 'РЕВЬЮ-ИТОГ: замечаний нет.' };
    },
  });

  const draft = await f.service.operate('save_draft', {
    expectedRevision: 0,
    team: validateTeamNext(makeTeam({
      kanbanColumns: [
        { id: 'analysis', title: 'Анализ', role: 'analyst', readOnly: true, sessionMode: 'reuse_role', autoStart: true, prompt: 'analysis-marker: исследуй.' },
        { id: 'develop', title: 'Разработка', role: 'developer', sessionMode: 'reuse_role', autoStart: true, prompt: 'develop-marker: разработай.' },
        { id: 'testing', title: 'Тестирование', role: 'tester', sessionMode: 'fresh', autoStart: true, prompt: 'testing-marker: протестируй.' },
        { id: 'code-review', title: 'Ревью', role: 'reviewer', readOnly: true, sessionMode: 'reuse_card', autoStart: true, prompt: 'review-marker: проверь.' },
      ],
    })),
  }, 'user');
  const published = await f.service.operate('publish', { id: draft.id, expectedRevision: draft.revision }, 'user');

  const item0 = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Проверить канбан-этапы',
      description: 'Пройти стадии от анализа до ревью.',
      criteria: 'Все 4 этапа пройдены.',
      cwd: f.cwd,
      teamRevisionId: published.id,
      context: { text: '', files: [] },
      priority: 3,
    },
  }, 'user');
  assert.equal(item0.status, 'backlog');

  // 1) Move backlog -> col:analysis: auto-starts analyst (readOnly), stays in col:analysis
  const movedAnalysis = await f.service.operate('move_item', {
    id: item0.id,
    expectedRevision: item0.revision,
    status: 'col:analysis',
  }, 'user');
  assert.ok(movedAnalysis.triggeredRunId, 'move into col:analysis should trigger run');
  const analysisRun = await f.service.waitFor(movedAnalysis.triggeredRunId);
  assert.equal(analysisRun.status, 'succeeded');

  const afterAnalysis = f.store.get('items', item0.id);
  assert.equal(afterAnalysis.status, 'col:analysis', 'card stays inside col:analysis after stage completes');
  const analystSid = afterAnalysis.roleSessions?.analyst;
  assert.ok(analystSid, 'analyst session recorded in roleSessions');
  assert.equal(f.permissionCalls.some(p => p.sessionId === analystSid && p.preset === 'read-only'), true);

  const actionsAfterAnalysis = (await f.service.operate('catalog', {}, 'user')).itemActions[item0.id];
  assert.deepEqual(actionsAfterAnalysis.nextColumn, { status: 'col:develop', title: 'Разработка', role: 'developer' });
  assert.equal(actionsAfterAnalysis.accept.allowed, true);

  // 2) Move col:analysis -> col:develop: auto-starts developer with prior analysis output in prompt
  const movedDev = await f.service.operate('move_item', {
    id: afterAnalysis.id,
    expectedRevision: afterAnalysis.revision,
    status: 'col:develop',
  }, 'user');
  const devRun = await f.service.waitFor(movedDev.triggeredRunId);
  assert.equal(devRun.status, 'succeeded');
  const afterDev = f.store.get('items', item0.id);
  assert.equal(afterDev.status, 'col:develop');
  const devSid = afterDev.roleSessions?.developer;
  assert.ok(devSid && devSid !== analystSid, 'developer runs in separate role session');

  const devPromptText = f.promptCalls.find(c => c.sessionId === devSid)?.content?.map(b => b.text).join('\n') ?? '';
  assert.match(devPromptText, /Результаты предыдущих стадий карточки:/);
  assert.match(devPromptText, /АНАЛИЗ-ИТОГ: найден файл foo\.js/);

  // 3) Rework directly in col:develop (sessionMode=reuse_role): reuses existing developer session
  const reworkRun0 = await f.service.operate('rework_item', {
    id: afterDev.id,
    expectedRevision: afterDev.revision,
    targetStatus: 'col:develop',
    instructions: 'Доработай кеширование',
  }, 'user');
  const reworkRun = await f.service.waitFor(reworkRun0.id);
  assert.equal(reworkRun.status, 'succeeded');
  assert.equal(reworkRun.executionSessions[0].sessionId, devSid, 'reuse_role reuses developer session on rework');
  const afterRework = f.store.get('items', item0.id);
  assert.equal(afterRework.status, 'col:develop');

  // 4) Move col:develop -> col:testing (sessionMode=fresh) twice -> two distinct sessions
  const movedTest = await f.service.operate('move_item', {
    id: afterRework.id,
    expectedRevision: afterRework.revision,
    status: 'col:testing',
  }, 'user');
  const testRun1 = await f.service.waitFor(movedTest.triggeredRunId);
  assert.equal(testRun1.status, 'succeeded');
  const afterTest1 = f.store.get('items', item0.id);
  const rerunTest0 = await f.service.operate('start_item', {
    id: afterTest1.id,
    expectedRevision: afterTest1.revision,
    idempotencyKey: 'rerun-testing-stage',
  }, 'user');
  const testRun2 = await f.service.waitFor(rerunTest0.id);
  assert.equal(testRun2.status, 'succeeded');
  assert.notEqual(
    testRun1.executionSessions[0].sessionId,
    testRun2.executionSessions[0].sessionId,
    'fresh sessionMode always creates a distinct session on re-entry',
  );

  // 5) Move col:testing -> col:code-review (sessionMode=reuse_card) -> uses primary session and can accept directly from col:*
  const afterTest2 = f.store.get('items', item0.id);
  const movedReview = await f.service.operate('move_item', {
    id: afterTest2.id,
    expectedRevision: afterTest2.revision,
    status: 'col:code-review',
  }, 'user');
  const reviewRun = await f.service.waitFor(movedReview.triggeredRunId);
  assert.equal(reviewRun.status, 'succeeded');
  const afterReview = f.store.get('items', item0.id);
  assert.equal(afterReview.status, 'col:code-review');
  assert.ok(afterReview.roleSessions?.primary, 'reuse_card binds primary card session');

  const accepted = await f.service.operate('accept_item', {
    id: afterReview.id,
    expectedRevision: afterReview.revision,
    runId: reviewRun.id,
  }, 'user');
  assert.equal(accepted.status, 'done');
  assert.equal(f.archivedSessions.has(analystSid), true);
  assert.equal(f.archivedSessions.has(devSid), true);
  assert.equal(f.archivedSessions.has(afterReview.roleSessions.primary), true);
});

test('autoAdvance automatically progresses card to next role column when enabled', async t => {
  const f = await createKanbanHarness(t, {
    onTurn: async ({ text }) => ({ text: text.includes('step1-prompt') ? 'Вывод первого шага.' : 'Вывод второго шага.' }),
  });

  const draft = await f.service.operate('save_draft', {
    expectedRevision: 0,
    team: validateTeamNext(makeTeam({
      kanbanColumns: [
        { id: 'step1', title: 'Шаг 1', role: 'analyst', readOnly: true, autoStart: true, autoAdvance: true, prompt: 'step1-prompt' },
        { id: 'step2', title: 'Шаг 2', role: 'developer', autoStart: true, autoAdvance: false, prompt: 'step2-prompt' },
      ],
    })),
  }, 'user');
  const published = await f.service.operate('publish', { id: draft.id, expectedRevision: draft.revision }, 'user');
  const item = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Автопродвижение',
      description: 'Проверить autoAdvance.',
      criteria: 'Обе колонки пройдены.',
      cwd: f.cwd,
      teamRevisionId: published.id,
      context: { text: '', files: [] },
      priority: 5,
    },
  }, 'user');

  const run1Start = await f.service.operate('start_item', {
    id: item.id,
    expectedRevision: item.revision,
    idempotencyKey: 'auto-adv-start',
  }, 'user');
  const run1 = await f.service.waitFor(run1Start.id);
  assert.equal(run1.status, 'succeeded');

  // Wait for queued microtask move_item -> start_item(step2) and run2 settlement
  const deadline = Date.now() + 3000;
  let finalItem = f.store.get('items', item.id);
  while (Date.now() < deadline && (finalItem.status !== 'col:step2' || finalItem.activeRunId || finalItem.history.length < 2)) {
    await new Promise(r => setTimeout(r, 15));
    finalItem = f.store.get('items', item.id);
  }
  if (finalItem.activeRunId) await f.service.waitFor(finalItem.activeRunId);
  finalItem = f.store.get('items', item.id);

  assert.equal(finalItem.status, 'col:step2');
  assert.equal(finalItem.activeRunId, null);
  assert.equal(finalItem.history.length, 2);
  const run2 = f.store.get('runs', finalItem.history[1]);
  assert.equal(run2.status, 'succeeded');
});

function mountTree(renderFn) {
  let state = [];
  let refs = [];
  let cursor = 0;
  let refCursor = 0;
  let tree = null;
  const h = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false && v !== true) },
  });
  const React = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in state)) state[idx] = typeof initial === 'function' ? initial() : initial;
      const set = val => {
        state[idx] = typeof val === 'function' ? val(state[idx]) : val;
        rerender();
      };
      return [state[idx], set];
    },
    useRef(initial) {
      const idx = refCursor++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
  };
  function resolve(node) {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return resolve(node.type(node.props));
    return { ...node, props: { ...node.props, children: (node.props.children ?? []).map(resolve) } };
  }
  function rerender() {
    cursor = 0;
    refCursor = 0;
    tree = resolve(renderFn({ React, h }));
  }
  rerender();
  const findAll = (pred, n = tree, acc = []) => {
    if (!n || typeof n !== 'object') return acc;
    if (pred(n)) acc.push(n);
    for (const ch of n.props?.children ?? []) findAll(pred, ch, acc);
    return acc;
  };
  const textOf = n => {
    if (typeof n === 'string' || typeof n === 'number') return String(n);
    if (!n || typeof n !== 'object') return '';
    return (n.props?.children ?? []).map(textOf).join('');
  };
  return { get tree() { return tree; }, findAll, textOf };
}

test('UI contracts: TeamEditor 4-stage kanban preset, TaskBoard dynamic role columns, and built client-next controls', async () => {
  // 1) TeamEditor preset
  let draftRecord = {
    id: 'team-draft-1',
    revision: 1,
    team: validateTeamNext(makeTeam()),
  };
  let isDirty = false;
  const teamMount = mountTree(({ React, h }) => {
    const t = k => ({ lead: 'Координатор', name: 'Название', draftRevision: 'Черновик r', publishedSnapshot: 'Опубликовано', unsaved: 'Есть изменения', trustConfirm: 'Confirm?' }[k] ?? k);
    const helpers = {
      routes: () => [{ provider: 'test', model: 'm1', label: 'test: m1' }],
      clone,
      field: (label, value, onChange) => h('label', null, label, h('input', { value, onChange: e => onChange(e.target.value) })),
      area: (label, value, onChange) => h('label', null, label, h('textarea', { value, onChange: e => onChange(e.target.value) })),
      choose: (label, value, options, onChange) => h('label', null, label, h('select', { value, onChange: e => onChange(e.target.value) }, ...(options ?? []).map(o => h('option', { value: o.value }, o.label)))),
      button: (label, onClick, props = {}) => h('button', { type: 'button', onClick, ...props }, label),
    };
    const TeamEditor = createTeamEditor({ React, h, t, call: async () => ({}), helpers });
    return h(TeamEditor, {
      data: { models: [], teamRevisions: [], workflowRevisions: [] },
      record: draftRecord,
      setRecord: next => { draftRecord = next; },
      dirty: isDirty,
      setDirty: next => { isDirty = next; },
      busy: false,
      work: fn => fn(),
      reload: async () => {},
    });
  });

  const presetBtn = teamMount.findAll(n => n.type === 'button' && n.props?.['data-kanban-preset-4'] === 'true')[0];
  assert.ok(presetBtn, 'TeamEditor renders 4-stage Kanban preset button');
  presetBtn.props.onClick();
  assert.equal(draftRecord.team.kanbanColumns.length, 4);
  assert.deepEqual(draftRecord.team.kanbanColumns.map(c => c.id), ['analysis', 'develop', 'testing', 'code-review']);
  assert.deepEqual(draftRecord.team.kanbanColumns.map(c => c.role), ['analyst', 'developer', 'tester', 'reviewer']);
  assert.equal(isDirty, true);

  // 2) TaskBoard dynamic columns & single primary invariant
  const team = validateTeamNext(makeTeam({
    kanbanColumns: [
      { id: 'analysis', title: 'Анализ', role: 'analyst', readOnly: true, sessionMode: 'reuse_role', autoStart: true },
      { id: 'develop', title: 'Разработка', role: 'developer', sessionMode: 'reuse_role', autoStart: true },
      { id: 'testing', title: 'Тестирование', role: 'tester', sessionMode: 'fresh', autoStart: true },
      { id: 'code-review', title: 'Ревью', role: 'reviewer', readOnly: true, sessionMode: 'reuse_card', autoStart: true },
    ],
  }));
  const teamRev = { id: 'team-rev-1', draftId: 'team-1', revision: 1, team };
  const item = {
    id: 'item-1',
    revision: 2,
    title: 'Задача на канбане',
    description: 'Проверка рендера.',
    status: 'col:analysis',
    priority: 4,
    teamRevisionId: teamRev.id,
    history: ['run-1'],
    roleSessions: { analyst: 'card-item-1-analyst' },
  };
  const run = {
    id: 'run-1',
    itemId: 'item-1',
    status: 'succeeded',
    executionSessions: [{ sessionId: 'card-item-1-analyst' }],
    snapshot: {
      team,
      workflow: {
        nodes: [
          { id: 'start', type: 'start', config: {} },
          { id: 'analysis', type: 'role', label: 'Анализ', config: { role: 'analyst', columnId: 'analysis' } },
          { id: 'end', type: 'end', config: {} },
        ],
      },
    },
    nodes: { analysis: { status: 'succeeded' } },
  };
  const actionsByItem = {
    'item-1': {
      id: 'item-1',
      expectedRevision: 2,
      move: { allowed: true, targets: ['backlog', 'ready', 'col:develop', 'col:testing', 'col:code-review', 'review', 'blocked'] },
      start: { allowed: true },
      accept: { allowed: true },
      edit: { allowed: true },
      rework: { allowed: true },
      nextColumn: { status: 'col:develop', title: 'Разработка', role: 'developer' },
    },
  };

  const boardMoves = [];
  const boardMount = mountTree(({ React, h }) => {
    const t = k => boardText.ru[k] ?? k;
    const status = s => `status_${s}`;
    const TaskBoard = createTaskBoard({ React, h, t, status, humanError: e => e.message });
    return h(TaskBoard, {
      items: [item],
      runs: [run],
      teamRevisions: [teamRev],
      workflowRevisions: [],
      actionsByItem,
      onMove: async dto => { boardMoves.push(dto); },
      onStart: async () => {},
      onInspect: () => {},
      onAccept: async () => {},
      onEdit: () => {},
      onClone: () => {},
      onOpenSession: () => {},
    });
  });

  const colSections = boardMount.findAll(n => n.type === 'section' && n.props?.['data-column']);
  assert.ok(colSections.some(s => s.props['data-column'] === 'col:analysis'), 'visible active col:analysis section renders');
  const analysisMeta = boardMount.findAll(n => n.props?.['data-column-role-meta'] === 'analysis')[0];
  assert.ok(analysisMeta, 'column header renders role metadata badge');
  assert.match(boardMount.textOf(analysisMeta), /Аналитик/);

  const cardNode = boardMount.findAll(n => n.type === 'article' && n.props?.['data-item-id'] === 'item-1')[0];
  assert.ok(cardNode);
  assert.match(cardNode.props.className, /\btask-card--tone-ok\b/);
  const statusPill = boardMount.findAll(n => n.props?.['data-card-status'] === 'ok', cardNode)[0];
  assert.ok(statusPill, 'card renders explicit status pill header');
  const primaries = boardMount.findAll(n => n.type === 'button' && /\bprimary\b/.test(n.props?.className ?? ''), cardNode);
  assert.equal(primaries.length, 1, 'card retains strictly 1 primary CTA');

  const advanceBtn = boardMount.findAll(n => n.type === 'button' && n.props?.['data-advance-column'] === 'col:develop', cardNode)[0];
  assert.ok(advanceBtn, 'advance-to-next-column non-primary pill renders');
  assert.equal(/\bprimary\b/.test(advanceBtn.props.className ?? ''), false);
  const rerunBtn = boardMount.findAll(n => n.type === 'button' && n.props?.['data-rerun-stage'] === 'item-1', cardNode)[0];
  assert.ok(rerunBtn, 're-run current stage pill renders');

  const returnBacklogBtn = boardMount.findAll(n => n.type === 'button' && n.props?.['data-return-backlog'] === 'item-1', cardNode)[0];
  assert.ok(returnBacklogBtn, '1-click return-to-backlog chip renders on card toolbar');
  await returnBacklogBtn.props.onClick();
  assert.deepEqual(boardMoves, [{ id: 'item-1', expectedRevision: 2, status: 'backlog' }]);

  const secondaryDetails = boardMount.findAll(n => n.type === 'details' && n.props?.className === 'task-card-secondary', cardNode)[0];
  assert.ok(secondaryDetails);
  assert.equal(boardMount.findAll(n => n.type === 'select' && n.props?.['data-task-move'] === 'item-1', secondaryDetails).length, 0, 'move select stays visible in main card toolbar outside details');
  assert.equal(boardMount.findAll(n => n.type === 'select' && n.props?.['data-task-move'] === 'item-1', cardNode).length, 1);

  const moveOptions = boardMount.findAll(n => n.type === 'option', cardNode).map(o => o.props.value);
  assert.equal(moveOptions.includes('col:develop'), true);
  assert.equal(moveOptions.includes('col:code-review'), true);
  assert.equal(moveOptions.includes('review'), true);

  // 3) RunViewer VM slice supports explicit return-to-backlog button
  const clientSrc = readFileSync(new URL('../client-next.js', import.meta.url), 'utf8');
  const rvStates = [];
  let rvCursor = 0;
  const rvMoves = [];
  const rvH = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== null && x !== false && x !== undefined) });
  const rvCtx = {
    React: { Fragment: 'fragment', useId: () => 'rv-k1', useState(init) { const i = rvCursor++; if (!(i in rvStates)) rvStates[i] = init; return [rvStates[i], v => { rvStates[i] = typeof v === 'function' ? v(rvStates[i]) : v; }]; }, useEffect() {} },
    h: rvH,
    ...projections,
    t: k => k,
    status: v => v,
    bounded: JSON.stringify,
    pretty: JSON.stringify,
    ACTIVE: ['running', 'waiting_input', 'paused', 'recovery_required'],
    window: { confirm: () => true },
    call: async () => {},
    button: (label, onClick, options = {}) => rvH('button', { onClick, ...options }, label),
    field: (label, value, onChange) => rvH('input', { label, value, onChange }),
    area: (label, value, onChange) => rvH('textarea', { label, value, onChange }),
    choose: () => null,
  };
  vm.createContext(rvCtx);
  vm.runInContext(`${clientSrc.slice(clientSrc.indexOf('      function RunViewer('), clientSrc.indexOf('      function Assistant('))}\nthis.View = RunViewer;`, rvCtx);
  const rvTree = rvCtx.View({
    record: { id: 'run-1', revision: 1, itemId: 'item-1', status: 'succeeded', inputHash: 'h1', executionSessions: [], snapshot: { item, team, workflow: { nodes: [] } }, nodes: {}, events: [] },
    artifacts: [],
    messages: [],
    executions: [],
    pendingCommands: [],
    actions: {},
    busy: false,
    work: fn => fn(),
    refresh: async () => {},
    onClose() {},
    onMoveItem: async target => { rvMoves.push(target); },
    item,
    itemActions: actionsByItem['item-1'],
  });
  const walkRv = (n, acc = []) => (!n || typeof n !== 'object' ? acc : (acc.push(n), (n.children ?? []).forEach(c => walkRv(c, acc)), acc));
  const rvReturnBtn = walkRv(rvTree).find(n => n.type === 'button' && n.props?.['data-run-return-backlog'] === 'item-1');
  assert.ok(rvReturnBtn, 'RunViewer exposes return-to-backlog action');
  await rvReturnBtn.props.onClick();
  assert.deepEqual(rvMoves, ['backlog']);

  // 4) Built lib/client-next.js bundle sanity + Kanban selectors present
  const builtSrc = readFileSync(new URL('../lib/client-next.js', import.meta.url), 'utf8');
  for (const marker of ['data-item-initial-column', 'data-rework-target-column', 'data-dock-kanban-column', 'data-kanban-preset-4', 'data-advance-column', 'data-return-backlog', 'data-run-return-backlog', 'task-status-pill']) {
    assert.ok(builtSrc.includes(marker), `Built client-next.js missing ${marker}`);
  }
  const script = new vm.Script(builtSrc, { filename: 'lib/client-next.js' });
  assert.ok(script, 'Built lib/client-next.js parses cleanly as classic script');
});
