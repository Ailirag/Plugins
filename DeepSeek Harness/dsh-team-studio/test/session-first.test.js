import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { SESSION_FIRST_BACKEND } from '../session-driver.js';
import { compileStagesToWorkflow } from '../pipeline-recipes.js';
import { createTaskBoard } from '../client-task-board.js';
import * as projections from '../studio-view-model.js';

const clone = value => JSON.parse(JSON.stringify(value));

async function createSessionHarness(t, options = {}) {
  const cwd = options.cwd ?? await mkdtemp(path.join(os.tmpdir(), 'ts-session-first-'));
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

  function applyProjections(session) {
    const events = sessionEvents.get(session.id) ?? [];
    for (const reg of projectionRegistrations) {
      let state = reg.init();
      for (const ev of events) {
        state = reg.apply(state, ev);
      }
      reg.states.set(session.id, state);
    }
  }

  function pushSessionEvent(session, type, data) {
    if (!sessionEvents.has(session.id)) sessionEvents.set(session.id, []);
    sessionEvents.get(session.id).push({ type, data, time: Date.now() });
    applyProjections(session);
  }

  const userQuestionsProjection = {
    states: new Map(),
    stateOf(session) { return this.states.get(session.id) ?? { active: [] }; },
  };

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
    pushSessionEvent(agent.session, 'turn/start', {});
    pushSessionEvent(agent.session, 'request/header', { header: { config: agent.model.current() } });
    agent.ctx.emit('agent/status', { agent, status: 'running' });

    const handler = options.onTurn ?? (async () => ({ text: 'Готовый отчёт без ошибок.' }));
    try {
      const outcome = await handler({
        agent,
        sessionId: agent.session.id,
        text,
        turnIdx,
        pushEvent: (type, data) => pushSessionEvent(agent.session, type, data),
        setUserQuestions: active => { userQuestionsProjection.states.set(agent.session.id, { active }); },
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
      assert.equal(typeof signal?.throwIfAborted, 'function', 'sessionController.prompt second argument must be an AbortSignal');
      signal.throwIfAborted();
      promptCalls.push(clone(req));
      const agent = liveAgents.get(req.sessionId);
      assert.ok(agent, `Missing agent ${req.sessionId}`);
      void runSimulatedTurn(agent, { content: req.content });
      return { accepted: true };
    },
  };

  const sessionTitle = {
    rename(session, title) {
      sessionTitles.set(session.id, title);
      return { title, seq: 1 };
    },
  };

  const permissionPresets = {
    names: ['read-only', 'workspace-write', 'danger-full-access'],
    set(session, preset) {
      permissionCalls.push({ sessionId: session.id, preset, via: 'presets' });
    },
  };

  const commands = {
    async execute(agent, line) {
      if (line.startsWith('/permission ')) {
        permissionCalls.push({ sessionId: agent.session.id, preset: line.slice('/permission '.length).trim(), via: 'command' });
        return { result: { kind: 'success' } };
      }
      return { result: { kind: 'success' } };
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
      if (name === 'sessionTitle') return sessionTitle;
      if (name === 'permissionPresets') return permissionPresets;
      if (name === 'commands') return commands;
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
      listModels: async () => [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'medium' }] } }),
      resolveCallConfig: async v => v,
    },
    logger: { warn() {}, error() {} },
  };

  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();
  if (service.sessionDriver) service.sessionDriver.pollIntervalMs = 5;
  t.after(() => service.close());

  return {
    cwd, store, service, ctx, liveAgents, createdSessions, promptCalls, permissionCalls,
    sessionTitles, workspacesByPath, archivedSessions, registeredTools,
    pushSessionEvent, applyProjections, makeAgent, runSimulatedTurn,
  };
}

test('single-stage card creates real workspace standard session, keeps it openable, and survives manual chat + archive', async t => {
  const f = await createSessionHarness(t, {
    onTurn: async ({ text }) => {
      assert.match(text, /Задача: Проверка 1С/);
      return { text: 'Проверили 42 метода Яндекс.Трекера.\nВсё корректно.' };
    },
  });

  const teamDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Аналитики 1С',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Лид', provider: 'test', model: 'm1', prompt: 'Координируй', tools: ['read', 'glob', 'grep'] },
      roles: [{ name: 'analyst', title: 'Аналитик 1С', provider: 'test', model: 'm1', prompt: 'Изучи файлы', tools: ['read', 'glob', 'grep'] }],
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 8, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'analysis' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');

  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Проверка 1С',
      description: 'Проверить методы',
      criteria: 'Есть отчёт',
      cwd: f.cwd,
      originSessionId: 'user-origin-chat',
      teamRevisionId: pubTeam.id,
      context: { text: '', files: [] },
    },
  });

  const started = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 's1' }, 'user');
  assert.deepEqual(started.snapshot.executionBackend, SESSION_FIRST_BACKEND);

  const done = await f.service.waitFor(started.id, AbortSignal.timeout(4000));
  assert.equal(done.status, 'review' === done.status ? 'succeeded' : 'succeeded');
  assert.equal(done.executionSessions.length, 1);

  const sid = done.executionSessions[0].sessionId;
  assert.match(sid, /^card-/);
  assert.equal(f.createdSessions.length, 1);
  assert.equal(f.createdSessions[0].agentPreset, 'standard');
  assert.equal(f.permissionCalls[0].preset, 'read-only');
  assert.match(f.sessionTitles.get(sid), /📋 Проверка 1С/);

  const ws = f.workspacesByPath.get(path.resolve(f.cwd));
  assert.ok(ws.sessionIds.includes(sid), 'session attached to project workspace');
  assert.equal(f.liveAgents.get(sid).disposed, false, 'session remains openable, never disposed');

  const itemInReview = f.store.get('items', item.id);
  assert.equal(itemInReview.status, 'review');
  assert.equal(itemInReview.roleSessions.primary, sid);

  const artifacts = f.store.listArtifacts(done.id);
  assert.equal(artifacts.length, 1);
  assert.match(artifacts[0].content, /Проверили 42 метода/);

  // Global tool scope only enables studio_* tools for card-* sessions (DSH 0.3.0+ runtime guard)
  const stageTool = f.registeredTools.get('studio_stage_result');
  const cardRes = await stageTool.definition.execute({}, { agent: { session: { id: sid } } });
  assert.equal(cardRes.ok, true);
  const nonCardRes = await stageTool.definition.execute({}, { agent: { session: { id: 'regular-user-chat' } } });
  assert.equal(nonCardRes.ok, false);
  assert.match(nonCardRes.error, /NOT_CARD_SESSION/);

  // Simulate user continuing a manual dialog directly in that card session
  const agent = f.liveAgents.get(sid);
  f.pushSessionEvent(agent.session, 'turn/start', {});
  agent.status = 'running';
  agent.ctx.emit('agent/status', { agent, status: 'running' });
  const catalogRunning = await f.service.operate('catalog', {}, 'user');
  assert.equal(catalogRunning.activeChatByItem[item.id]?.sessionId, sid);

  f.pushSessionEvent(agent.session, 'assistant/message', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Дополнение из ручного чата.' }] },
  });
  f.pushSessionEvent(agent.session, 'turn/end', { reason: { kind: 'completed' } });
  agent.status = 'idle';
  agent.ctx.emit('agent/status', { agent, status: 'idle' });
  await new Promise(r => setTimeout(r, 30));

  const updatedAfterChat = f.store.get('items', item.id);
  assert.match(updatedAfterChat.lastChatTurn.summary, /Дополнение из ручного чата/);

  // Acceptance still succeeds and archives card-* sessions (never touching originSessionId)
  await f.service.operate('accept_item', { id: item.id, expectedRevision: updatedAfterChat.revision, runId: done.id }, 'user');
  assert.equal(f.store.get('items', item.id).status, 'done');
  assert.ok(f.archivedSessions.has(sid));
  assert.equal(f.archivedSessions.has('user-origin-chat'), false);
});

test('multi-stage workflow creates per-role sessions, reuses reviewer session on rework, and supports consult + approval pause', async t => {
  let reviewRound = 0;
  let capturedPauseTrigger = null;
  const f = await createSessionHarness(t, {
    onTurn: async ({ agent, sessionId, text, pushEvent }) => {
      if (sessionId.includes('-developer-')) {
        if (capturedPauseTrigger) {
          pushEvent('approval/asked', { tool: 'pwsh', reason: 'Run tests' });
          await capturedPauseTrigger;
          pushEvent('approval/decided', { approved: true });
        }
        return { text: text.includes('Возврат на доработку') ? 'Исправили строку 42 и прогнали тест.' : 'Реализовали оптимизацию кэша.' };
      }
      if (sessionId.includes('-reviewer-')) {
        reviewRound += 1;
        if (reviewRound === 1) {
          await agent.callTool('studio_consult_teammate', { targetRole: 'developer', question: 'Точно ли покрыта строка 42?' });
          return { text: 'Найдена проблема в строке 42.\nVERDICT: REWORK' };
        }
        return { text: 'Все замечания устранены.\nVERDICT: PASS' };
      }
      if (sessionId.includes('-lead-')) {
        if (reviewRound === 1) {
          await agent.callTool('studio_stage_result', { pass: false, summary: 'Нужна правка строки 42.' });
          return { text: 'Отклоняем на доработку.\nVERDICT: REWORK' };
        }
        await agent.callTool('studio_stage_result', { pass: true, summary: 'Лид принял результат.' });
        return { text: 'Лид принял.\nVERDICT: PASS' };
      }
      return { text: 'Готово.' };
    },
  });

  const teamDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Фуллстек',
      coordinatorMode: 'orchestrator',
      coordinator: { name: 'lead', title: 'Лид', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read', 'glob', 'grep'] },
      roles: [
        { name: 'developer', title: 'Разработчик', provider: 'test', model: 'm1', prompt: 'Кодь', tools: ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'] },
        { name: 'reviewer', title: 'Ревьюер', provider: 'test', model: 'm2', prompt: 'Проверяй', tools: ['read', 'glob', 'grep'] },
      ],
      limits: { maxSteps: 30, timeoutSeconds: 60, maxMessages: 8, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'trusted-exec' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');

  const wf = compileStagesToWorkflow({ name: 'Код + ревью' }, [
    { id: 'code', title: 'Реализация', role: 'developer', readOnly: false, prompt: 'Напиши код', gate: 'none' },
    { id: 'review', title: 'Ревью', role: 'reviewer', readOnly: true, prompt: 'Проверь код', gate: 'lead' },
  ]);
  const wfDraft = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const pubWf = await f.service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Оптимизация кэша',
      description: 'Ускорить запросы',
      criteria: 'Без регрессий',
      cwd: f.cwd,
      teamRevisionId: pubTeam.id,
      workflowRevisionId: pubWf.id,
      context: { text: '', files: [] },
    },
  });

  // Hold developer turn momentarily on approval/asked so we verify waitingChatByItem
  let releaseApproval;
  capturedPauseTrigger = new Promise(r => { releaseApproval = r; });

  const run1 = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'r1' }, 'user');
  const waitStart = Date.now();
  while (Date.now() - waitStart < 2000) {
    const cat = await f.service.operate('catalog', {}, 'user');
    if (cat.waitingChatByItem[item.id]?.phase === 'waiting_approval') break;
    await new Promise(r => setTimeout(r, 10));
  }
  const catWaiting = await f.service.operate('catalog', {}, 'user');
  assert.equal(catWaiting.waitingChatByItem[item.id]?.phase, 'waiting_approval');
  assert.equal(catWaiting.waitingChatByItem[item.id]?.tool, 'pwsh');
  capturedPauseTrigger = null;
  releaseApproval();

  const settled1 = await f.service.waitFor(run1.id, AbortSignal.timeout(4000));
  assert.equal(settled1.status, 'failed'); // Reviewer rejected (VERDICT: REWORK via studio_stage_result)

  const blockedItem = f.store.get('items', item.id);
  assert.equal(blockedItem.status, 'blocked');
  const devSid1 = blockedItem.roleSessions.developer;
  const revSid1 = blockedItem.roleSessions.reviewer;
  assert.ok(devSid1 && revSid1 && devSid1 !== revSid1);

  // Send card to rework -> reuses exact same native sessions!
  const countBeforeRework = f.createdSessions.length;
  const run2 = await f.service.operate('rework_item', {
    id: blockedItem.id,
    expectedRevision: blockedItem.revision,
    instructions: 'Поправь строку 42',
    idempotencyKey: 'rework-1',
  }, 'user');
  const settled2 = await f.service.waitFor(run2.id, AbortSignal.timeout(4000));
  assert.equal(settled2.status, 'succeeded', settled2.error);
  assert.equal(f.createdSessions.length, countBeforeRework, 'rework reuses both developer and reviewer sessions without creating new ones');

  const reviewItem = f.store.get('items', item.id);
  assert.equal(reviewItem.status, 'review');
  assert.equal(reviewItem.reworkCount, 1);
  assert.equal(reviewItem.reworkInstructions, undefined);
  assert.ok(f.promptCalls.some(p => p.sessionId === devSid1 && /Поправь строку 42/.test(p.content[0].text)));
});

test('TaskBoard and RunViewer surface native session dialogs, waiting banners, and rework action while preserving contracts', () => {
  const slots = [];
  let cursor = 0;
  const React = {
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; },
  };
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x != null && x !== false) });
  const all = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...(tree.children ?? []).flatMap(all)];
  const opened = [];
  const Board = createTaskBoard({ React, h, t: k => k, status: v => v, humanError: e => String(e?.message ?? e) });

  const item = { id: 'card-1', revision: 2, title: 'Native Chat Card', description: 'desc', status: 'review', teamRevisionId: 't1', history: ['run-1'], reworkCount: 1, roleSessions: { primary: 'card-1-primary-abc' } };
  const run = { id: 'run-1', status: 'succeeded', executionSessions: [{ sessionId: 'card-1-primary-abc', role: 'analyst' }], snapshot: { team: { name: 'Team' }, workflow: { nodes: [] }, item } };
  const actionsByItem = { [item.id]: { expectedRevision: 2, move: { allowed: true, targets: ['backlog'] }, edit: { allowed: true }, start: { allowed: true }, accept: { allowed: true }, rework: { allowed: true } } };

  const tree = Board({
    items: [item],
    runs: [run],
    teamRevisions: [{ id: 't1', revision: 1, team: { name: 'Team' } }],
    actionsByItem,
    waitingChatByItem: { [item.id]: { sessionId: 'card-1-primary-abc', phase: 'waiting_approval', tool: 'pwsh' } },
    onInspect() {},
    onOpenSession: sid => opened.push(sid),
  });

  const nodes = all(tree);
  const openBtn = nodes.find(n => n.type === 'button' && n.props['data-open-session'] === 'card-1-primary-abc');
  assert.ok(openBtn, 'card renders open-session button');
  assert.equal(/\bprimary\b/.test(openBtn.props.className ?? ''), false, 'open-session button preserves single primary button contract on review cards');
  openBtn.props.onClick();
  assert.deepEqual(opened, ['card-1-primary-abc']);

  // Verify RunViewer slices cleanly under client-details-contract VM rules
  const source = readFileSync(new URL('../client-next.js', import.meta.url), 'utf8');
  const states = [];
  let vmCursor = 0;
  const vmReact = { Fragment: 'fragment', useId: () => 'v1', useState(init) { const i = vmCursor++; if (!(i in states)) states[i] = init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; }, useEffect() {} };
  const vmCalls = [];
  const vmOpened = [];
  const context = {
    React: vmReact, h, ...projections, t: k => k, status: v => v, bounded: JSON.stringify, pretty: JSON.stringify,
    ACTIVE: ['running', 'waiting_input', 'paused', 'recovery_required'], window: { confirm: () => true },
    call: async (action, input) => { vmCalls.push({ action, input }); },
    button: (label, onClick, options = {}) => h('button', { onClick, ...options }, label),
    field: (label, value, onChange) => h('input', { label, value, onChange }),
    area: (label, value, onChange) => h('textarea', { label, value, onChange }),
    choose: () => null,
  };
  vm.createContext(context);
  vm.runInContext(`${source.slice(source.indexOf('      function RunViewer('), source.indexOf('      function Assistant('))}\nthis.View = RunViewer;`, context);

  const rvRun = {
    id: 'run-1', revision: 1, itemId: item.id, status: 'succeeded', inputHash: 'h1',
    executionSessions: [{ sessionId: 'card-1-primary-abc', role: 'analyst' }],
    snapshot: { executionBackend: { id: 'session-first-v1', version: 1 }, item: { title: 'Task', description: 'desc', criteria: 'crit', cwd: 'C:/p', teamRevisionId: 't1' }, workflow: { nodes: [] }, team: { name: 'Team' } },
    nodes: {}, events: [],
  };
  let rvTree = context.View({
    record: rvRun, artifacts: [], messages: [], executions: [], pendingCommands: [],
    actions: {}, busy: false, work: fn => fn(), refresh: async () => {}, onClose() {},
    onOpenSession: sid => vmOpened.push(sid), item, itemActions: actionsByItem[item.id],
    waitingChat: { sessionId: 'card-1-primary-abc', phase: 'waiting_answer', question: 'Confirm?' },
  });
  const rvNodes = all(rvTree);
  assert.ok(rvNodes.some(n => n.children?.includes?.('sessionFirstBackend')));
  const rvOpen = rvNodes.find(n => n.type === 'button' && n.props['data-run-open-session'] === 'card-1-primary-abc');
  assert.ok(rvOpen);
  rvOpen.props.onClick();
  assert.deepEqual(vmOpened, ['card-1-primary-abc']);
  assert.ok(rvNodes.some(n => n.props?.['data-waiting-chat-banner'] === 'true'));
  assert.ok(rvNodes.some(n => n.props?.['data-review-actions'] === item.id));

  // Verify RunViewer renders continue-stage banner when continueStage action is available
  vmCursor = 0;
  const contItem = { ...item, status: 'blocked', activeRunId: null };
  const contRun = { ...rvRun, status: 'failed', error: 'Run execution time limit reached' };
  const contActions = {
    continueStage: { allowed: true, interruptedNodeId: 'analysis', interruptedLabel: 'Анализ', nextLabel: 'Реализация', hasChatTurn: true, sessionId: 'card-1-primary-abc' },
  };
  const contTree = context.View({
    record: contRun, artifacts: [], messages: [], executions: [], pendingCommands: [],
    actions: {}, busy: false, work: fn => fn(), refresh: async () => {}, onClose() {},
    onOpenSession: sid => vmOpened.push(sid), item: contItem, itemActions: contActions,
  });
  const contNodes = all(contTree);
  assert.ok(contNodes.some(n => n.props?.['data-continue-stage-banner'] === 'analysis'));
  const adoptBtn = contNodes.find(n => n.type === 'button' && n.props?.['data-run-continue-adopt'] === 'analysis');
  assert.ok(adoptBtn);
  const retryBtn = contNodes.find(n => n.type === 'button' && n.props?.['data-run-continue-retry'] === 'analysis');
  assert.ok(retryBtn);
});

test('session-first budget scales per stage and liveness events prevent premature timeout', async t => {
  const stageLog = [];
  const f = await createSessionHarness(t, {
    onTurn: async ({ sessionId, pushEvent }) => {
      stageLog.push(sessionId);
      if (sessionId.includes('-analyst-')) {
        // Total ~5.6s exceeds single-stage 5s timeout, kept alive by periodic message chunks
        for (const step of [1, 2, 3, 4]) {
          await new Promise(r => setTimeout(r, 1400));
          pushEvent('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `Промежуточный прогресс ${step}` }] } });
        }
        return { text: 'Полный анализ готов после активной работы.' };
      }
      return { text: 'Реализация завершена.' };
    },
  });

  const teamDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Бюджет и живость',
      coordinator: { name: 'lead', title: 'Лид', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [
        { name: 'analyst', title: 'Аналитик', provider: 'test', model: 'm1', prompt: 'Анализ', tools: ['read'] },
        { name: 'developer', title: 'Разработчик', provider: 'test', model: 'm1', prompt: 'Код', tools: ['read', 'write'] },
      ],
      limits: { maxSteps: 20, timeoutSeconds: 5, maxMessages: 4, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'project-edit' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');

  // Verify stage-scaled engine budget for production timeouts (>= 60s)
  const scaledBudget = f.service.engine._runBudgetMs({
    snapshot: {
      executionBackend: SESSION_FIRST_BACKEND,
      team: { ...pubTeam.team, limits: { ...pubTeam.team.limits, timeoutSeconds: 300 } },
      workflow: {
        nodes: [
          { id: 'analysis', type: 'role', config: { readOnly: true } },
          { id: 'implement', type: 'role', config: { readOnly: false } },
          { id: 'review', type: 'role', config: { readOnly: true } },
        ],
      },
    },
  });
  assert.equal(scaledBudget, (900 + 1800 + 900) * 1000);

  const wf = compileStagesToWorkflow({ name: 'Анализ + код' }, [
    { id: 'analysis', title: 'Анализ', role: 'analyst', readOnly: true, prompt: 'Проанализируй', gate: 'none' },
    { id: 'implement', title: 'Реализация', role: 'developer', readOnly: false, prompt: 'Реализуй', gate: 'none' },
  ]);
  const wfDraft = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const pubWf = await f.service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Живая долгая сессия',
      description: 'Не убивать пока идут ответы',
      criteria: 'Оба этапа завершились',
      cwd: f.cwd,
      teamRevisionId: pubTeam.id,
      workflowRevisionId: pubWf.id,
      context: { text: '', files: [] },
    },
  });

  const run = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'live-1' }, 'user');
  const settled = await f.service.waitFor(run.id, AbortSignal.timeout(10000));
  assert.equal(settled.status, 'succeeded', settled.error);
  assert.equal(stageLog.length, 2);
});

test('continue_item adopts manual chat output after blocked failure and resumes without rerunning finished stages', async t => {
  const executed = [];
  let failAnalysisOnce = true;
  let capturedDevPrompt = '';
  const f = await createSessionHarness(t, {
    onTurn: async ({ sessionId, text }) => {
      executed.push(sessionId);
      if (sessionId.includes('-analyst-') && failAnalysisOnce) {
        failAnalysisOnce = false;
        throw new Error('превышен лимит времени');
      }
      if (sessionId.includes('-developer-')) {
        capturedDevPrompt = text;
        return { text: 'Код написан строго по отчёту анализа.' };
      }
      if (sessionId.includes('-reviewer-')) {
        return { text: 'Всё отлично.\nVERDICT: PASS' };
      }
      return { text: 'Анализ готов.' };
    },
  });

  const teamDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Полный цикл',
      coordinator: { name: 'lead', title: 'Лид', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [
        { name: 'analyst', title: 'Аналитик', provider: 'test', model: 'm1', prompt: 'Анализ', tools: ['read'] },
        { name: 'developer', title: 'Разработчик', provider: 'test', model: 'm1', prompt: 'Код', tools: ['read', 'write'] },
        { name: 'reviewer', title: 'Ревьюер', provider: 'test', model: 'm2', prompt: 'Ревью', tools: ['read'] },
      ],
      limits: { maxSteps: 30, timeoutSeconds: 60, maxMessages: 6, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'project-edit' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');

  const wf = compileStagesToWorkflow({ name: 'Анализ -> код -> ревью' }, [
    { id: 'analysis', title: 'Анализ', role: 'analyst', readOnly: true, prompt: 'Проанализируй', gate: 'none' },
    { id: 'implement', title: 'Реализация', role: 'developer', readOnly: false, prompt: 'Реализуй', gate: 'none' },
    { id: 'review', title: 'Ревью', role: 'reviewer', readOnly: true, prompt: 'Проверь', gate: 'none' },
  ]);
  const wfDraft = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const pubWf = await f.service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Фича с доигровкой в чате',
      description: 'Сделать доработку',
      criteria: 'Тесты зелёные',
      cwd: f.cwd,
      teamRevisionId: pubTeam.id,
      workflowRevisionId: pubWf.id,
      context: { text: '', files: [] },
    },
  });

  const run1 = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'case-a-1' }, 'user');
  const failed1 = await f.service.waitFor(run1.id, AbortSignal.timeout(4000));
  assert.equal(failed1.status, 'failed');

  const blockedItem = f.store.get('items', item.id);
  assert.equal(blockedItem.status, 'blocked');
  const analystSid = blockedItem.roleSessions.analyst;
  assert.ok(analystSid);

  // User continues manually in the analyst chat session
  const analystAgent = f.liveAgents.get(analystSid);
  f.pushSessionEvent(analystAgent.session, 'turn/start', {});
  analystAgent.status = 'running';
  analystAgent.ctx.emit('agent/status', { agent: analystAgent, status: 'running' });

  const catWhileRunning = await f.service.operate('catalog', {}, 'user');
  assert.equal(catWhileRunning.activeChatByItem[item.id]?.sessionId, analystSid);
  assert.equal(catWhileRunning.itemActions[item.id]?.continueStage?.allowed, false);

  f.pushSessionEvent(analystAgent.session, 'assistant/message', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Итоговый анализ из ручного чата: нужно поправить Module.bsl.' }] },
  });
  f.pushSessionEvent(analystAgent.session, 'turn/end', { reason: { kind: 'completed' } });
  analystAgent.status = 'idle';
  analystAgent.ctx.emit('agent/status', { agent: analystAgent, status: 'idle' });
  await new Promise(r => setTimeout(r, 30));

  const catReady = await f.service.operate('catalog', {}, 'user');
  const contHint = catReady.itemActions[item.id]?.continueStage;
  assert.equal(contHint?.allowed, true);
  assert.equal(contHint?.interruptedNodeId, 'analysis');
  assert.equal(contHint?.nextNodeId, 'implement');
  assert.equal(contHint?.hasChatTurn, true);

  const countBeforeContinue = executed.length;
  const latestItem = f.store.get('items', item.id);
  const run2 = await f.service.operate('continue_item', {
    id: item.id,
    expectedRevision: latestItem.revision,
    adoptChatTurn: true,
    idempotencyKey: 'cont-a-1',
  }, 'user');
  const settled2 = await f.service.waitFor(run2.id, AbortSignal.timeout(4000));
  assert.equal(settled2.status, 'succeeded', settled2.error);
  assert.equal(executed.slice(countBeforeContinue).some(sid => sid === analystSid), false, 'analyst is not re-run when adopted');
  assert.match(capturedDevPrompt, /Итоговый анализ из ручного чата: нужно поправить Module\.bsl/);

  const reviewItem = f.store.get('items', item.id);
  assert.equal(reviewItem.status, 'review');
  await f.service.operate('accept_item', { id: item.id, expectedRevision: reviewItem.revision, runId: settled2.id }, 'user');
  assert.equal(f.store.get('items', item.id).status, 'done');
});

test('continue_item resumes recovery_required run directly to next stage after manual chat completion', async t => {
  const executed = [];
  let releaseDev;
  let capturedReviewPrompt = '';
  const f = await createSessionHarness(t, {
    onTurn: async ({ sessionId, text }) => {
      executed.push(sessionId);
      if (sessionId.includes('-analyst-')) {
        return { text: 'Анализ завершён автоматически.' };
      }
      if (sessionId.includes('-developer-')) {
        await new Promise(resolve => { releaseDev = resolve; });
        return { text: '[прервано]' };
      }
      if (sessionId.includes('-reviewer-')) {
        capturedReviewPrompt = text;
        return { text: 'Код из ручного чата проверен.\nVERDICT: PASS' };
      }
      return { text: 'Ок.' };
    },
  });

  const teamDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Recovery команда',
      coordinator: { name: 'lead', title: 'Лид', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [
        { name: 'analyst', title: 'Аналитик', provider: 'test', model: 'm1', prompt: 'Анализ', tools: ['read'] },
        { name: 'developer', title: 'Разработчик', provider: 'test', model: 'm1', prompt: 'Код', tools: ['read', 'write', 'edit'] },
        { name: 'reviewer', title: 'Ревьюер', provider: 'test', model: 'm2', prompt: 'Ревью', tools: ['read'] },
      ],
      limits: { maxSteps: 30, timeoutSeconds: 60, maxMessages: 6, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'project-edit' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');

  const wf = compileStagesToWorkflow({ name: 'Анализ -> реализация -> ревью' }, [
    { id: 'analysis', title: 'Анализ', role: 'analyst', readOnly: true, prompt: 'Анализ', gate: 'none' },
    { id: 'implement', title: 'Реализация', role: 'developer', readOnly: false, prompt: 'Реализация', gate: 'none' },
    { id: 'review', title: 'Ревью', role: 'reviewer', readOnly: true, prompt: 'Ревью', gate: 'none' },
  ]);
  const wfDraft = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const pubWf = await f.service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Восстановление после таймаута кода',
      description: 'Написать обработчик',
      criteria: 'Ревью PASS',
      cwd: f.cwd,
      teamRevisionId: pubTeam.id,
      workflowRevisionId: pubWf.id,
      context: { text: '', files: [] },
    },
  });

  const run1 = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'case-b-1' }, 'user');
  const waitDeadline = Date.now() + 3000;
  while (Date.now() < waitDeadline && !releaseDev) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(releaseDev, 'developer turn started');

  // Simulate workflow timeout hitting write-capable implement stage -> recovery_required
  const ctx1 = f.service.engine._context(run1.id);
  const failPromise = f.service.engine._fail(ctx1, 'Run execution time limit reached', 'failed');
  releaseDev();
  await failPromise;
  await ctx1.finalizePromise;

  const recRun = f.store.get('runs', run1.id);
  assert.equal(recRun.status, 'recovery_required');
  const devSid = f.store.get('items', item.id).roleSessions.developer;
  assert.ok(devSid);

  // User completes developer stage manually in developer's chat while run1 is recovery_required
  const devAgent = f.liveAgents.get(devSid);
  f.pushSessionEvent(devAgent.session, 'turn/start', {});
  devAgent.status = 'running';
  devAgent.ctx.emit('agent/status', { agent: devAgent, status: 'running' });

  const catChatRunning = await f.service.operate('catalog', {}, 'user');
  assert.equal(catChatRunning.activeChatByItem[item.id]?.sessionId, devSid);
  assert.equal(catChatRunning.itemActions[item.id]?.continueStage?.allowed, false);

  f.pushSessionEvent(devAgent.session, 'assistant/message', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Обработчик реализован вручную в чате разработчика.' }] },
  });
  f.pushSessionEvent(devAgent.session, 'turn/end', { reason: { kind: 'completed' } });
  devAgent.status = 'idle';
  devAgent.ctx.emit('agent/status', { agent: devAgent, status: 'idle' });
  await new Promise(r => setTimeout(r, 30));

  const catReady = await f.service.operate('catalog', {}, 'user');
  assert.equal(catReady.itemActions[item.id]?.continueStage?.allowed, false);
  assert.equal(catReady.itemActions[item.id]?.continueStage?.reason, 'RECOVERY_RECONCILIATION_REQUIRED');
  assert.equal(catReady.itemActions[item.id]?.continueStage?.interruptedNodeId, 'implement');
  assert.equal(catReady.itemActions[item.id]?.continueStage?.nextNodeId, 'review');
  assert.equal(catReady.itemActions[item.id]?.continueStage?.hasChatTurn, true);

  const countBefore = executed.length;
  const curItem = f.store.get('items', item.id);
  await assert.rejects(
    f.service.operate('continue_item', {
      id: item.id,
      expectedRevision: curItem.revision,
      adoptChatTurn: true,
    }, 'user'),
    /RECOVERY_RECONCILIATION_REQUIRED/,
  );

  const resumed = await f.service.operate('continue_item', {
    id: item.id,
    expectedRevision: curItem.revision,
    adoptChatTurn: true,
    reconciled: true,
    evidence: 'Verified developer chat edits manually',
  }, 'user');
  assert.equal(resumed.id, run1.id);

  const finished = await f.service.waitFor(run1.id, AbortSignal.timeout(4000));
  assert.equal(finished.status, 'succeeded', finished.error);
  const postContinue = executed.slice(countBefore);
  assert.equal(postContinue.length, 1);
  assert.match(postContinue[0], /-reviewer-/);
  assert.match(capturedReviewPrompt, /Обработчик реализован вручную в чате разработчика/);

  const finalItem = f.store.get('items', item.id);
  assert.equal(finalItem.status, 'review');
  await f.service.operate('accept_item', { id: item.id, expectedRevision: finalItem.revision, runId: finished.id }, 'user');
  assert.equal(f.store.get('items', item.id).status, 'done');
});

test('BUG-01: trusted-exec prompt omits chat-confirmation phrasing and readWaitingState tracks blocking tool/call + userQuestions schema', async t => {
  let capturedPrompt = '';
  let releaseWait;
  let turnControls = null;
  const f = await createSessionHarness(t, {
    onTurn: async controls => {
      capturedPrompt = controls.text;
      turnControls = controls;
      await new Promise(resolve => { releaseWait = resolve; });
      return { text: 'Выполнено автономно.' };
    },
  });
  t.after(() => releaseWait?.());

  const teamDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Trusted Авто',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Лид', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [{ name: 'developer', title: 'Разработчик', provider: 'test', model: 'm1', prompt: 'Кодируй', tools: ['read', 'write', 'pwsh'] }],
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'trusted-exec' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'BUG-01 probe', description: 'Fix bug and run test', criteria: '0 fail', cwd: f.cwd, teamRevisionId: pubTeam.id, context: { text: '', files: [] } },
  });

  const run = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'bug01-sf' }, 'user');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !releaseWait) await new Promise(r => setTimeout(r, 5));
  assert.ok(releaseWait);

  assert.doesNotMatch(capturedPrompt, /с подтверждением команд в чате/);
  assert.match(capturedPrompt, /Доверенное автономное выполнение команд и тестов/);

  // 1. Legacy blocking ask_user_question via tool/call -> detected in waitingChatByItem, cleared by tool/result
  turnControls.pushEvent('tool/call', {
    callId: 'call-q1',
    name: 'ask_user_question',
    arguments: JSON.stringify({ questions: [{ id: 'q1', question: 'Confirm deploying migration?' }] }),
  });
  const wDeadline = Date.now() + 1500;
  let waiting1 = null;
  while (Date.now() < wDeadline) {
    const cat = await f.service.operate('catalog', {}, 'user');
    if (cat.waitingChatByItem?.[item.id]) {
      waiting1 = cat.waitingChatByItem[item.id];
      break;
    }
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(waiting1?.phase, 'waiting_answer');
  assert.equal(waiting1?.question, 'Confirm deploying migration?');

  turnControls.pushEvent('tool/result', { message: { toolCallId: 'call-q1' } });
  const cDeadline = Date.now() + 1500;
  let cleared = false;
  while (Date.now() < cDeadline) {
    const cat = await f.service.operate('catalog', {}, 'user');
    if (!cat.waitingChatByItem?.[item.id]) {
      cleared = true;
      break;
    }
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(cleared, true);

  // 2. Timed userQuestions projection skips state==='continued' and extracts questions[0].question for active open
  turnControls.setUserQuestions([{ callId: 'call-old', state: 'continued', questions: [{ id: 'old', question: 'Expired pending' }] }]);
  await new Promise(r => setTimeout(r, 25));
  assert.equal((await f.service.operate('catalog', {}, 'user')).waitingChatByItem?.[item.id], undefined);

  turnControls.setUserQuestions([{ callId: 'call-open', state: 'open', questions: [{ id: 'env', question: 'Need exact env name' }] }]);
  const oDeadline = Date.now() + 1500;
  let openWait = null;
  while (Date.now() < oDeadline) {
    const cat = await f.service.operate('catalog', {}, 'user');
    if (cat.waitingChatByItem?.[item.id]) {
      openWait = cat.waitingChatByItem[item.id];
      break;
    }
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(openWait?.phase, 'waiting_answer');
  assert.equal(openWait?.question, 'Need exact env name');

  releaseWait();
  const settled = await f.service.waitFor(run.id, AbortSignal.timeout(3000));
  assert.equal(settled.status, 'succeeded');
});

test('BUG-02: Standalone rejects parallel write runs in same cwd without git worktree, allows analysis or git worktree', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-bug02-repo-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  await writeFile(path.join(repoDir, 'README.md'), '# init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });

  const gates = new Map();
  const f = await createSessionHarness(t, {
    cwd: repoDir,
    onTurn: async ({ text }) => {
      if (text.includes('BLOCKED_WRITE_1')) {
        await new Promise(resolve => gates.set('w1', resolve));
      } else if (text.includes('PARALLEL_WT')) {
        await new Promise(resolve => gates.set('wt', resolve));
      }
      return { text: 'Done.' };
    },
  });
  t.after(() => {
    for (const r of gates.values()) r();
  });

  const writeDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Writers',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'developer', title: 'Dev', provider: 'test', model: 'm1', prompt: 'Edit', tools: ['read', 'write', 'edit'] }],
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'project-edit' },
    },
  });
  const pubWrite = await f.service.operate('publish', { id: writeDraft.id, expectedRevision: writeDraft.revision }, 'user');

  const roDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Readers',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'analyst', title: 'Analyst', provider: 'test', model: 'm1', prompt: 'Analyze', tools: ['read'] }],
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'analysis' },
    },
  });
  const pubRo = await f.service.operate('publish', { id: roDraft.id, expectedRevision: roDraft.revision }, 'user');

  const w1 = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'Write 1', description: 'BLOCKED_WRITE_1', criteria: 'OK', cwd: repoDir, teamRevisionId: pubWrite.id, context: { text: '', files: [] } },
  });
  const w2 = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'Write 2 same cwd', description: 'SECOND_NO_WT', criteria: 'OK', cwd: repoDir, teamRevisionId: pubWrite.id, context: { text: '', files: [] } },
  });
  const roItem = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'Readonly same cwd', description: 'READ_OK', criteria: 'OK', cwd: repoDir, teamRevisionId: pubRo.id, context: { text: '', files: [] } },
  });
  const wtItem = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'Write worktree', description: 'PARALLEL_WT', criteria: 'OK', cwd: repoDir, teamRevisionId: pubWrite.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/bug02-wt' }, context: { text: '', files: [] } },
  });

  const run1 = await f.service.operate('start_item', { id: w1.id, expectedRevision: w1.revision, idempotencyKey: 'w1-run' }, 'user');
  const d1 = Date.now() + 2000;
  while (Date.now() < d1 && !gates.has('w1')) await new Promise(r => setTimeout(r, 5));
  assert.ok(gates.has('w1'));

  const cat = await f.service.operate('catalog', {}, 'user');
  assert.equal(cat.itemActions[w2.id].start.allowed, false);
  assert.match(cat.itemActions[w2.id].start.reason, /CWD_WRITE_CONFLICT/);
  await assert.rejects(
    f.service.operate('start_item', { id: w2.id, expectedRevision: w2.revision, idempotencyKey: 'w2-blocked' }, 'user'),
    /CWD_WRITE_CONFLICT/,
  );

  // Analysis team in same cwd succeeds concurrently
  const runRo = await f.service.operate('start_item', { id: roItem.id, expectedRevision: roItem.revision, idempotencyKey: 'ro-run' }, 'user');
  assert.equal((await f.service.waitFor(runRo.id, AbortSignal.timeout(3000))).status, 'succeeded');

  // Git worktree item on same repoRoot succeeds concurrently
  const runWt = await f.service.operate('start_item', { id: wtItem.id, expectedRevision: wtItem.revision, idempotencyKey: 'wt-run' }, 'user');
  const dwt = Date.now() + 2000;
  while (Date.now() < dwt && !gates.has('wt')) await new Promise(r => setTimeout(r, 5));
  assert.ok(gates.has('wt'));

  gates.get('w1')();
  gates.get('wt')();
  assert.equal((await f.service.waitFor(run1.id, AbortSignal.timeout(3000))).status, 'succeeded');
  const wtDone = await f.service.waitFor(runWt.id, AbortSignal.timeout(3000));
  assert.equal(wtDone.status, 'succeeded');
  const curWt = f.store.get('items', wtItem.id);
  await f.service.operate('accept_item', { id: curWt.id, expectedRevision: curWt.revision, runId: wtDone.id }, 'user');
});

test('BUG-03: errors before any write tool call settle trusted-exec stage to failed (retrySafe), while post-write errors keep recovery_required', async t => {
  const f = await createSessionHarness(t, {
    onTurn: async ({ text, pushEvent }) => {
      if (text.includes('FAIL_BEFORE_EFFECT')) {
        return { error: 'Provider auth expired before any tool' };
      }
      pushEvent('tool/call', { callId: 'w-edit-1', name: 'edit', arguments: { path: 'src/a.js' } });
      return { error: 'Crash after edit call' };
    },
  });

  const teamDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Retry Classifier',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'developer', title: 'Dev', provider: 'test', model: 'm1', prompt: 'Code', tools: ['read', 'write', 'edit', 'pwsh'] }],
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'trusted-exec' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');

  const preItem = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'Pre-effect error', description: 'FAIL_BEFORE_EFFECT', criteria: 'None', cwd: f.cwd, teamRevisionId: pubTeam.id, context: { text: '', files: [] } },
  });
  const preRun = await f.service.operate('start_item', { id: preItem.id, expectedRevision: preItem.revision, idempotencyKey: 'bug03-pre' }, 'user');
  const preSettled = await f.service.waitFor(preRun.id, AbortSignal.timeout(3000));
  assert.equal(preSettled.status, 'failed');
  assert.doesNotMatch(String(preSettled.error ?? ''), /UNCERTAIN_EFFECT/);
  assert.equal(f.store.get('items', preItem.id).activeRunId, null);

  const postItem = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'Post-effect error', description: 'FAIL_AFTER_EDIT', criteria: 'None', cwd: f.cwd, teamRevisionId: pubTeam.id, context: { text: '', files: [] } },
  });
  const postRun = await f.service.operate('start_item', { id: postItem.id, expectedRevision: postItem.revision, idempotencyKey: 'bug03-post' }, 'user');
  const postSettled = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('Timed out waiting for postRun recovery_required')); }, 3000);
    const check = () => {
      const cur = f.store.get('runs', postRun.id);
      if (['succeeded', 'failed', 'cancelled', 'recovery_required'].includes(cur.status)) {
        clearTimeout(timer);
        off();
        resolve(cur);
      }
    };
    const off = f.service.subscribe(check);
    check();
  });
  assert.equal(postSettled.status, 'recovery_required');
  assert.match(String(postSettled.error ?? ''), /UNCERTAIN_EFFECT/);
});
