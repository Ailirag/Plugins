import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  hasActiveCwdWriteConflict,
  normalizeCwdKey,
  runInputHash,
  validateTeamNext,
  validateWorkflow,
} from '../definitions.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { parseVerdict, parseVerdictPass } from '../session-driver.js';
import { compileStagesToWorkflow } from '../pipeline-recipes.js';
import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { createBoardSeats, boardSeatsText } from '../client-board-seats.js';
import { createTaskBoard, boardText } from '../client-task-board.js';
import * as projections from '../studio-view-model.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

const clone = value => JSON.parse(JSON.stringify(value));
const allNodes = node => (!node || typeof node !== 'object' ? [] : [node, ...(node.children ?? []).flat(Infinity).flatMap(allNodes)]);

function createHookedReact() {
  const states = [];
  let cursor = 0;
  let instanceId = 0;
  return {
    react: {
      Fragment: 'fragment',
      useId: () => `m1-id-${++instanceId}`,
      useState(initial) {
        const index = cursor++;
        if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
        return [states[index], next => { states[index] = typeof next === 'function' ? next(states[index]) : next; }];
      },
      useEffect() {},
      useRef(initial) {
        const index = cursor++;
        if (!(index in states)) states[index] = { current: initial };
        return states[index];
      },
      useSyncExternalStore(_sub, getSnap) {
        return getSnap();
      },
    },
    resetCursor() {
      cursor = 0;
    },
  };
}

async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function createSessionHarness(t, options = {}) {
  const cwd = options.cwd ?? await mkdtemp(path.join(os.tmpdir(), 'ts-m1-sf-'));
  if (!options.cwd) t.after(() => rm(cwd, { recursive: true, force: true }));
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => clone(persisted),
      set: async value => { persisted = clone(value); },
    },
  });

  const liveAgents = new Map();
  const sessionEvents = new Map();
  const workspacesByPath = new Map();
  const promptCalls = [];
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

  function makeAgent({ sessionId, cwd: sessionCwd, agentPreset }) {
    const hooks = new Map();
    const session = { id: sessionId, header: { cwd: sessionCwd } };
    let selection = { provider: 'test', model: 'm1' };
    const agent = {
      id: sessionId,
      session,
      cwd: sessionCwd,
      meta: { cwd: sessionCwd, agentPreset },
      status: 'idle',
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
      followup(msg) {
        void runSimulatedTurn(agent, msg);
      },
      async dispose() {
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
    async archiveSession() {},
    async unarchiveSession() {},
  };

  const sessionController = {
    async create({ sessionId, workspaceId, cwd: createCwd, agentPreset }) {
      const ws = workspaceId ? workspaceRegistry.get(workspaceId) : null;
      const effCwd = ws?.path ?? createCwd ?? cwd;
      const agent = makeAgent({ sessionId, cwd: effCwd, agentPreset });
      if (ws) await ws.attachSession(sessionId);
      for (const fn of globalHooks.get('agent/created') ?? []) await fn({ agent });
      return { sessionId, agentPreset };
    },
    async resolveAgent(sessionId) {
      const agent = liveAgents.get(sessionId);
      if (!agent) return { error: { message: 'not found' } };
      return { agent };
    },
    async rename({ title }) { return { title, seq: 1 }; },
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
      if (name === 'permissionPresets') return { names: ['read-only', 'workspace-write', 'danger-full-access'], set() {} };
      if (name === 'commands') return { execute: async () => ({ result: { kind: 'success' } }) };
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
      resolveModelInfo: async () => ({ reasoning: null }),
      resolveCallConfig: async v => v,
    },
    logger: { warn() {}, error() {} },
  };

  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();
  if (service.sessionDriver) service.sessionDriver.pollIntervalMs = 5;
  t.after(() => service.close());

  return {
    cwd, store, service, ctx, liveAgents, promptCalls, pushSessionEvent,
  };
}

function createBoardHarness(t, { service, team, roleRunner, onAfterRecordOutcome } = {}) {
  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();
  const appliedActions = [];
  const catalogs = [];

  const emitStatus = (taskId, from, to) => {
    for (const cb of statusListeners) cb({ taskId, from, to });
  };
  const emitSettled = (taskId, status) => {
    for (const cb of settledListeners) cb({ taskId, status });
  };

  const host = {
    tasks: {
      list: () => [...tasks.values()].map(c => clone(c)),
      get: id => (tasks.has(id) ? clone(tasks.get(id)) : undefined),
      async setStatus(id, status) {
        const c = tasks.get(id);
        if (!c) return;
        const prev = c.status;
        c.status = status;
        if (prev !== status) emitStatus(id, prev, status);
      },
    },
    integration: {
      read: id => clone(integrations.get(id) ?? {}),
      write: (id, payload) => {
        const next = clone(payload);
        integrations.set(id, next);
        const c = tasks.get(id);
        if (c) c.integrations = { ...(c.integrations ?? {}), [EXTENSION_ID]: next };
        return next;
      },
    },
    events: {
      onStatusChanged: cb => { statusListeners.add(cb); return () => statusListeners.delete(cb); },
      onExecutionSettled: cb => { settledListeners.add(cb); return () => settledListeners.delete(cb); },
      onTaskDeleted: () => () => {},
    },
    publish(payload) {
      catalogs.push(clone(payload));
    },
  };

  const taskBoard = {
    async apply(_reqId, action) {
      appliedActions.push(clone(action));
      if (action.kind === 'record-external-outcome') {
        const c = tasks.get(action.taskId);
        if (c) {
          const prev = c.status;
          const nextStatus = action.result === 'succeeded' ? 'done' : 'failed';
          c.status = nextStatus;
          if (prev !== nextStatus) emitStatus(c.id, prev, nextStatus);
          emitSettled(c.id, nextStatus);
        }
        if (onAfterRecordOutcome) await onAfterRecordOutcome(action);
      }
      return { tasks: [...tasks.values()] };
    },
  };

  let svc = service;
  if (!svc || typeof svc.operate !== 'function') {
    if (service?.store) {
      const wrapCtx = {
        root: {},
        on: () => () => {},
        get: () => undefined,
        agentPresets: { composedPreset: () => undefined, mount: async () => {}, list: async () => [] },
        workingDirectory: { defaultDirectory: process.cwd() },
        llm: {
          listProviders: () => [{ id: 'p', name: 'P' }, { id: 'test', name: 'Test' }, { id: 'openai-codex', name: 'OpenAI Codex' }],
          listModels: async () => [{ id: 'm', name: 'M' }, { id: 'm1', name: 'M1' }, { id: 'small', name: 'Small' }],
          resolveModelInfo: async () => ({}),
          resolveCallConfig: async v => v,
        },
        logger: { warn() {}, error() {}, info() {} },
      };
      svc = new StudioService(wrapCtx, { store: service.store, sessionFirst: true, roleRunner });
      t.after(() => svc.close().catch(() => {}));
    } else {
      const teamRev = { id: 'team-r1', draftId: 'team', revision: 1, team };
      svc = createUnifiedService(t, { teams: [teamRev], roleRunner }).service;
    }
  }

  const ext = createBoardExtension({ service: svc, taskBoard, roleRunner, pollIntervalMs: 10 });
  t.after(() => ext.stop());

  return {
    ext,
    host,
    tasks,
    integrations,
    appliedActions,
    catalogs,
    addCard(task, integration) {
      tasks.set(task.id, clone(task));
      integrations.set(task.id, clone(integration));
    },
    getCard: id => tasks.get(id),
    getIntegration: id => integrations.get(id),
  };
}

test('RT-01: negative JSON and VERDICT:JSON lead verdicts fail gate and skip downstream stages', async t => {
  const cases = [
    { label: 'raw-json', reply: '{"pass": false, "result": "Критические ошибки безопасности"}' },
    { label: 'fenced-json', reply: 'Проверка завершена.\n```json\n{"pass":false,"result":"Отклонено"}\n```' },
    { label: 'verdict-json', reply: 'VERDICT: {"decision":"rework","reason":"Нужна доработка"}' },
  ];

  for (const c of cases) {
    let deployTurns = 0;
    const f = await createSessionHarness(t, {
      onTurn: async ({ sessionId }) => {
        if (sessionId.includes('-developer-')) return { text: 'Код написан.' };
        if (sessionId.includes('-lead-')) return { text: c.reply };
        if (sessionId.includes('-reviewer-')) {
          deployTurns += 1;
          return { text: 'Деплой выполнен.' };
        }
        return { text: 'Ок.' };
      },
    });

    const td = await f.store.saveTeam({
      expectedRevision: 0,
      team: validateTeamNext({
        name: `RT01 ${c.label}`,
        coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
        roles: [
          { name: 'developer', provider: 'test', model: 'm1', prompt: 'Разработчик', tools: ['read'] },
          { name: 'reviewer', provider: 'test', model: 'm1', prompt: 'Деплой/ревью', tools: ['read'] },
        ],
        policy: { mode: 'analysis' },
        limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
      }),
    });
    const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');
    const wf = compileStagesToWorkflow({ name: 'Impl -> Lead -> Deploy' }, [
      { id: 'implement', title: 'Реализация', role: 'developer', readOnly: true, prompt: 'Кодь', gate: 'lead' },
      { id: 'deploy', title: 'Деплой', role: 'reviewer', readOnly: true, prompt: 'Деплой', gate: 'none' },
    ]);
    const wd = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
    const pubWf = await f.service.operate('publish_workflow', { id: wd.id, expectedRevision: wd.revision }, 'user');
    const item = await f.store.saveItem({
      expectedRevision: 0,
      item: {
        title: `RT-01 ${c.label}`,
        description: 'Task',
        criteria: 'Pass lead',
        cwd: f.cwd,
        teamRevisionId: pubTeam.id,
        workflowRevisionId: pubWf.id,
        context: { text: '', files: [] },
      },
    });

    const run = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: `rt01-${c.label}` }, 'user');
    const settled = await f.service.waitFor(run.id, AbortSignal.timeout(4000));
    assert.equal(settled.status, 'failed', `${c.label} must fail`);
    assert.equal(deployTurns, 0, `${c.label} must not execute downstream deploy`);
    assert.ok(['pending', 'skipped'].includes(settled.nodes.deploy.status));
    assert.equal(settled.nodes['implement-lead-gate'].output.pass, false);
    assert.equal(f.store.get('items', item.id).status, 'blocked');
  }
});

test('RT-02: missing explicit verdict on verification stage fails with VERDICT_MISSING and opens neither pass nor fail branch', async t => {
  assert.equal(parseVerdictPass('Посмотрел код, есть пара мыслей.', null, { requireExplicit: true }), false);
  assert.equal(parseVerdict('Plain text', null, { requireExplicit: true }).verdictMissing, true);

  let deployTurns = 0;
  let autoReworkTurns = 0;
  const f = await createSessionHarness(t, {
    onTurn: async ({ sessionId }) => {
      if (sessionId.includes('-developer-')) {
        if (autoReworkTurns > 0 || sessionId.includes('rework')) autoReworkTurns += 1;
        return { text: 'Готово.' };
      }
      if (sessionId.includes('-lead-')) return { text: 'Посмотрел код, вроде нормально, но явного вердикта нет.' };
      if (sessionId.includes('-reviewer-')) {
        deployTurns += 1;
        return { text: 'Deploy' };
      }
      return { text: 'Ок.' };
    },
  });

  const td = await f.store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'RT02 Team',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [
        { name: 'developer', provider: 'test', model: 'm1', prompt: 'Разработчик', tools: ['read'] },
        { name: 'reviewer', provider: 'test', model: 'm1', prompt: 'Деплой', tools: ['read'] },
      ],
      policy: { mode: 'analysis' },
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
    }),
  });
  const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');

  // Test 1: standard compiled gate: 'lead'
  const wf = compileStagesToWorkflow({ name: 'RT02 Compiled' }, [
    { id: 'implement', title: 'Реализация', role: 'developer', readOnly: true, prompt: 'Кодь', gate: 'lead' },
    { id: 'deploy', title: 'Деплой', role: 'reviewer', readOnly: true, prompt: 'Деплой', gate: 'none' },
  ]);
  const wd = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const pubWf = await f.service.operate('publish_workflow', { id: wd.id, expectedRevision: wd.revision }, 'user');
  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'RT-02', description: 'T', criteria: 'C', cwd: f.cwd, teamRevisionId: pubTeam.id, workflowRevisionId: pubWf.id, context: { text: '', files: [] } },
  });
  const run = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision }, 'user');
  const settled = await f.service.waitFor(run.id, AbortSignal.timeout(4000));
  assert.equal(settled.status, 'failed');
  assert.match(settled.error, /explicit verdict|VERDICT_MISSING/i);
  assert.equal(deployTurns, 0);
  assert.notEqual(settled.nodes.deploy.status, 'succeeded');
  assert.equal(settled.nodes['implement-lead-gate'].output.pass, false);
  assert.equal(settled.nodes['implement-lead-gate'].output.verdictMissing, true);
  assert.ok(f.store.listArtifacts(settled.id).some(a => a.nodeId === 'implement-lead-gate'));

  // Test 2: custom DAG where fail edge points to an auto-rework node — missing verdict must NOT trigger fail auto-rework either
  let failBranchRan = false;
  const customWf = validateWorkflow({
    name: 'RT02 Custom Fail Branch',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'gate', type: 'role', label: 'Lead Gate', x: 100, y: 0, config: { role: 'lead', prompt: 'Check', readOnly: true } },
      { id: 'cond', type: 'condition', label: 'Cond', x: 200, y: 0, config: { sourceNodeId: 'gate', field: 'pass', operator: 'equals', value: true } },
      { id: 'pass-next', type: 'role', label: 'Deploy', x: 300, y: 0, config: { role: 'reviewer', prompt: 'Deploy', readOnly: true } },
      { id: 'fail-rework', type: 'role', label: 'Auto Rework', x: 300, y: 120, config: { role: 'reviewer', prompt: 'Auto rework', readOnly: true } },
      { id: 'end-ok', type: 'end', label: 'OK', x: 400, y: 0, config: {} },
      { id: 'end-fail', type: 'end', label: 'Fail', x: 400, y: 120, config: { verdict: 'failed' } },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'gate', when: 'always' },
      { id: 'e2', source: 'gate', target: 'cond', when: 'always' },
      { id: 'e3', source: 'cond', target: 'pass-next', when: 'pass' },
      { id: 'e4', source: 'pass-next', target: 'end-ok', when: 'always' },
      { id: 'e5', source: 'cond', target: 'fail-rework', when: 'fail' },
      { id: 'e6', source: 'fail-rework', target: 'end-fail', when: 'always' },
    ],
  });
  const wd2 = await f.store.saveWorkflow({ expectedRevision: 0, workflow: customWf });
  const pubWf2 = await f.service.operate('publish_workflow', { id: wd2.id, expectedRevision: wd2.revision }, 'user');
  const item2 = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'RT-02 Custom', description: 'T', criteria: 'C', cwd: f.cwd, teamRevisionId: pubTeam.id, workflowRevisionId: pubWf2.id, context: { text: '', files: [] } },
  });
  const run2 = await f.service.operate('start_item', { id: item2.id, expectedRevision: item2.revision }, 'user');
  const settled2 = await f.service.waitFor(run2.id, AbortSignal.timeout(4000));
  if (settled2.nodes['fail-rework'].status === 'succeeded') failBranchRan = true;
  assert.equal(settled2.status, 'failed');
  assert.equal(failBranchRan, false);
  assert.equal(deployTurns, 0);
});

test('RT-03a: concurrent resume_run on same CWD allows only one executor', async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt03a-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  let activeCount = 0;
  let maxConcurrent = 0;
  let releaseWinner = null;
  let winnerStarted = null;
  const winnerPromise = new Promise(resolve => { winnerStarted = resolve; });

  let persisted = initialState();
  const makeStorage = () => ({ global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } } });
  const store0 = new StudioStore(makeStorage());
  const team = validateTeamNext({
    name: 'Write Team',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write', 'edit'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });
  const td = await store0.saveTeam({ expectedRevision: 0, team });
  const tr = await store0.publishTeam({ id: td.id, expectedRevision: td.revision });
  const wf = validateWorkflow({
    name: 'Single write',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'work', type: 'role', label: 'Work', x: 100, y: 0, config: { role: 'developer', prompt: 'Write' } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'work', when: 'always' },
      { id: 'e2', source: 'work', target: 'end', when: 'always' },
    ],
  });
  const wd = await store0.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const wr = await store0.publishWorkflow({ id: wd.id, expectedRevision: wd.revision });

  const itemA = await store0.saveItem({ expectedRevision: 0, item: { title: 'A', description: 'A', criteria: 'C', cwd: tmpDir, teamRevisionId: tr.id, workflowRevisionId: wr.id, context: { text: '', files: [] } } });
  const itemB = await store0.saveItem({ expectedRevision: 0, item: { title: 'B', description: 'B', criteria: 'C', cwd: tmpDir, teamRevisionId: tr.id, workflowRevisionId: wr.id, context: { text: '', files: [] } } });

  const makeRecRun = async item => {
    const snap = { item, team: tr.team, workflow: wr.workflow, executionBackend: { id: 'session-first-v1', version: 1 } };
    const r = await store0.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot: snap, inputHash: runInputHash(snap) });
    return store0.updateRun(r.id, r.revision, rec => {
      rec.status = 'recovery_required';
      rec.error = 'Clean pause between stages';
      rec.nodes.start = { status: 'succeeded', attempt: 1, attemptId: 'a-s', inputHash: 'h-s', output: {} };
      rec.nodes.work = { status: 'cancelled', attempt: 1, attemptId: 'a-w', inputHash: 'h-w', error: 'Interrupted cleanly' };
      return rec;
    });
  };
  const runA = await makeRecRun(itemA);
  const runB = await makeRecRun(itemB);

  let holdFirst = true;
  const sessionDriver = {
    async initialize() {},
    async close() {},
    async execute() {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      if (holdFirst) {
        holdFirst = false;
        winnerStarted();
        await new Promise(resolve => { releaseWinner = resolve; });
      }
      activeCount -= 1;
      return { output: { result: 'ok', pass: true }, artifacts: [], effects: [], cost: 0 };
    },
    activeChatByItem: new Map(),
    waitingByItemSnapshot: () => ({}),
    activeChatSnapshot: () => ({}),
  };

  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agentPresets: { composedPreset: () => undefined, register: async () => () => {} },
    workingDirectory: { defaultDirectory: tmpDir },
    llm: { listProviders: () => [{ id: 'p', name: 'P' }], listModels: async () => [{ id: 'm', name: 'M' }], resolveModelInfo: async () => ({}), resolveCallConfig: async v => v },
    logger: { warn() {}, error() {} },
    sessionProjections: { register: async () => () => {}, stateOf: () => undefined },
  };
  const svc = await new StudioService(ctx, { store: new StudioStore(makeStorage()), sessionDriver }).initialize();
  t.after(async () => {
    if (releaseWinner) releaseWinner();
    await svc.close();
  });

  const liveA = svc.store.get('runs', runA.id);
  const liveB = svc.store.get('runs', runB.id);
  const results = await Promise.allSettled([
    svc.operate('resume_run', { id: liveA.id, expectedRevision: liveA.revision }, 'user'),
    svc.operate('resume_run', { id: liveB.id, expectedRevision: liveB.revision }, 'user'),
  ]);

  const fulfilled = results.filter(r => r.status === 'fulfilled');
  const rejected = results.filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0].reason?.message ?? rejected[0].reason), /CWD_WRITE_CONFLICT/);

  await winnerPromise;
  assert.equal(maxConcurrent, 1);

  const winnerId = fulfilled[0].value.id;
  const loserId = winnerId === runA.id ? runB.id : runA.id;
  releaseWinner();
  await svc.waitFor(winnerId, AbortSignal.timeout(3000));

  const loserAfter = svc.store.get('runs', loserId);
  const resumedLoser = await svc.operate('resume_run', { id: loserAfter.id, expectedRevision: loserAfter.revision }, 'user');
  const settledLoser = await svc.waitFor(resumedLoser.id, AbortSignal.timeout(3000));
  assert.equal(settledLoser.status, 'succeeded');
  assert.equal(maxConcurrent, 1);
});

test('RT-03b, RT-03c, RT-03d: cross-board CWD lock, force:true scoping, UI hint, approve_stage/rework check, and uncreated/shared git worktree guard', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt03bcd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Unit check: git.enabled: true without bound worktreePath does NOT exempt CWD conflict
  assert.equal(hasActiveCwdWriteConflict({
    items: [
      { id: 'it-git', activeRunId: 'run-git', cwd: dir, git: { enabled: true }, context: { text: '', files: [] } },
      { id: 'it-2', cwd: dir, context: { text: '', files: [] } },
    ],
    getRun: id => (id === 'run-git' ? { id: 'run-git', status: 'running', snapshot: { team: { policy: { mode: 'project-edit' } } }, nodes: {} } : undefined),
    itemId: 'it-2',
    targetCwd: dir,
  }), true);

  // 2. Cross-board StudioService <-> board-extension + force:true vs cwd_conflict + approve_stage/rework CWD checks
  let releaseBuiltIn = null;
  let notifyBuiltInStarted;
  const builtInWait = new Promise(resolve => { notifyBuiltInStarted = resolve; });
  let releaseExt = null;
  let notifyExtStarted;
  const extWait = new Promise(resolve => { notifyExtStarted = resolve; });

  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } } });
  const writeTeam = validateTeamNext({
    name: 'Write Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write', 'edit'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });
  const td = await store.saveTeam({ expectedRevision: 0, team: writeTeam });
  const tr = await store.publishTeam({ id: td.id, expectedRevision: td.revision });
  const wf = validateWorkflow({
    name: 'Write Flow',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'work', type: 'role', label: 'Work', x: 100, y: 0, config: { role: 'developer', prompt: 'Edit' } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [{ id: 'e1', source: 'start', target: 'work' }, { id: 'e2', source: 'work', target: 'end' }],
  });
  const wd = await store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const wr = await store.publishWorkflow({ id: wd.id, expectedRevision: wd.revision });
  const builtInItem = await store.saveItem({
    expectedRevision: 0,
    item: { title: 'BuiltIn Write', description: 'D', criteria: 'C', cwd: dir, teamRevisionId: tr.id, workflowRevisionId: wr.id, context: { text: '', files: [] } },
  });

  const sessionDriver = {
    async initialize() {},
    async close() {},
    async execute() {
      notifyBuiltInStarted();
      await new Promise(resolve => { releaseBuiltIn = resolve; });
      return { output: { result: 'done', pass: true }, artifacts: [], effects: [], cost: 0 };
    },
    activeChatByItem: new Map(),
    waitingByItemSnapshot: () => ({}),
    activeChatSnapshot: () => ({}),
  };
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agentPresets: { composedPreset: () => undefined, register: async () => () => {} },
    workingDirectory: { defaultDirectory: dir },
    llm: { listProviders: () => [{ id: 'p', name: 'P' }], listModels: async () => [{ id: 'm', name: 'M' }], resolveModelInfo: async () => ({}), resolveCallConfig: async v => v },
    logger: { warn() {}, error() {} },
    sessionProjections: { register: async () => () => {}, stateOf: () => undefined },
  };
  const svc = await new StudioService(ctx, { store, sessionDriver }).initialize();
  t.after(async () => {
    releaseBuiltIn?.();
    releaseExt?.();
    await svc.close();
  });

  const extHold = { hold: false };
  const board = createBoardHarness(t, {
    service: svc,
    roleRunner: async () => {
      if (extHold.hold) {
        notifyExtStarted();
        await new Promise(resolve => { releaseExt = resolve; });
      }
      return { status: 'succeeded', text: 'Ext done', usedTokens: 10 };
    },
  });
  await board.ext.start(board.host);

  // Start built-in StudioService run -> blocks external card even with force: true
  const builtInRun = await svc.operate('start_item', { id: builtInItem.id, expectedRevision: builtInItem.revision }, 'user');
  await builtInWait;

  board.addCard(
    { id: 'ext-1', title: 'Ext 1', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', cwd: dir },
  );
  const resStartFalse = await board.ext.handleAction({ action: 'start', taskId: 'ext-1', payload: { force: false } });
  assert.equal(resStartFalse, true);
  assert.equal(board.getIntegration('ext-1').run.phase, 'queued_wip');
  assert.equal(board.getIntegration('ext-1').run.wipKind, 'cwd_conflict');

  const resStartForce = await board.ext.handleAction({ action: 'start', taskId: 'ext-1', payload: { force: true } });
  assert.equal(resStartForce, false);
  assert.equal(board.getIntegration('ext-1').run.wipKind, 'cwd_conflict');
  assert.notEqual(board.getCard('ext-1').status, 'running');

  // Finish built-in run -> ext-1 can start when extHold.hold is true, and then blocks StudioService + approve_stage + rework!
  releaseBuiltIn();
  await svc.waitFor(builtInRun.id, AbortSignal.timeout(3000));
  await waitUntil(() => board.getCard('ext-1').status === 'done');

  extHold.hold = true;
  board.addCard(
    { id: 'ext-active', title: 'Ext Active', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', cwd: dir },
  );
  await board.ext.handleAction({ action: 'start', taskId: 'ext-active' });
  await extWait;

  const builtInItem2 = await svc.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'BuiltIn Blocked', description: 'D', criteria: 'C', cwd: dir, teamRevisionId: tr.id, workflowRevisionId: wr.id, context: { text: '', files: [] } },
  }, 'user');
  const cat = await svc.operate('catalog', {}, 'user');
  assert.equal(cat.itemActions[builtInItem2.id].start.allowed, false);
  assert.equal(cat.itemActions[builtInItem2.id].start.reason, 'CWD_WRITE_CONFLICT');
  await assert.rejects(
    svc.operate('start_item', { id: builtInItem2.id, expectedRevision: builtInItem2.revision }, 'user'),
    /CWD_WRITE_CONFLICT/,
  );

  // External card in waiting_stage_approval and waiting_review cannot bypass CWD conflict via approve_stage or rework
  const customWf = validateWorkflow({
    name: 'Approval Flow',
    stages: [
      { id: 's1', title: 'S1', role: 'developer', prompt: 'P1', gate: 'human' },
      { id: 's2', title: 'S2', role: 'developer', prompt: 'P2', gate: 'none' },
    ],
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 's1', type: 'role', label: 'S1', x: 100, y: 0, config: { role: 'developer', prompt: 'P1' } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [{ id: 'e1', source: 'start', target: 's1' }, { id: 'e2', source: 's1', target: 'end' }],
  });
  const cwdWfDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: customWf });
  const cwdWfRev = await store.publishWorkflow({ id: cwdWfDraft.id, expectedRevision: cwdWfDraft.revision });
  board.addCard(
    { id: 'ext-wait', title: 'Ext Wait', status: 'in_progress' },
    {
      teamRevisionId: tr.id,
      pipelineId: cwdWfRev.id,
      cwd: dir,
      run: { active: false, phase: 'waiting_stage_approval', stageIndex: 0 },
    },
  );
  const approveBlocked = await board.ext.handleAction({ action: 'approve_stage', taskId: 'ext-wait', payload: {} });
  assert.equal(approveBlocked, false);
  assert.equal(board.getIntegration('ext-wait').run.wipKind, 'cwd_conflict');

  const reworkBlocked = await board.ext.handleAction({ action: 'rework', taskId: 'ext-wait', payload: { instructions: 'Fix it' } });
  assert.equal(reworkBlocked, false);
  assert.equal(board.getIntegration('ext-wait').run.wipKind, 'cwd_conflict');

  extHold.hold = false;
  releaseExt();
  await waitUntil(() => board.getCard('ext-active').status === 'done');

  // 3. client-board-seats.js UI check: hides bsWipForceStart on cwd_conflict, shows it on team WIP
  const hooked = createHookedReact();
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const catalogSnap = {
    tasks: [],
    extensions: {
      'team-studio': {
        teams: [{ id: 'team-r1', name: 'Write Team', roles: [] }],
        pipelines: [],
      },
    },
  };
  const { DetailSection } = createBoardSeats({
    React: hooked.react,
    h,
    t: k => boardSeatsText.en[k] ?? k,
    getBoardService: () => ({ snapshot: () => catalogSnap }),
  });
  hooked.resetCursor();
  const cwdTree = DetailSection({
    task: {
      id: 'c1',
      status: 'todo',
      integrations: {
        'team-studio': { teamRevisionId: 'team-r1', run: { phase: 'queued_wip', wipKind: 'cwd_conflict', wipReason: 'Busy dir' } },
      },
    },
    dispatch: async () => true,
  });
  const cwdNodes = allNodes(cwdTree);
  assert.equal(cwdNodes.some(n => n.type === 'button' && n.children?.includes(boardSeatsText.en.bsWipForceStart)), false);
  assert.ok(cwdNodes.some(n => n.children?.includes(boardSeatsText.en.bsWipCwdConflictHint)));

  const hooked2 = createHookedReact();
  const { DetailSection: DetailSection2 } = createBoardSeats({
    React: hooked2.react,
    h,
    t: k => boardSeatsText.en[k] ?? k,
    getBoardService: () => ({ snapshot: () => catalogSnap }),
  });
  hooked2.resetCursor();
  const wipTree = DetailSection2({
    task: {
      id: 'c2',
      status: 'todo',
      integrations: {
        'team-studio': { teamRevisionId: 'team-r1', run: { phase: 'queued_wip', wipKind: 'team', wipReason: 'Team WIP' } },
      },
    },
    dispatch: async () => true,
  });
  const wipNodes = allNodes(wipTree);
  assert.equal(wipNodes.some(n => n.type === 'button' && n.children?.includes(boardSeatsText.en.bsWipForceStart)), true);

  // 4. Two external git.enabled cards requesting the exact same explicit branch cannot execute in same worktree simultaneously
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt03d-git-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  await writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });

  let wtActive = 0;
  let wtMax = 0;
  let releaseWt = null;
  let wtArrived;
  const wtFirstReady = new Promise(resolve => { wtArrived = resolve; });
  const gitBoard = createBoardHarness(t, {
    team: writeTeam,
    roleRunner: async ({ task }) => {
      wtActive += 1;
      wtMax = Math.max(wtMax, wtActive);
      if (task.id === 'git-1') {
        wtArrived();
        await new Promise(resolve => { releaseWt = resolve; });
      }
      wtActive -= 1;
      return { status: 'succeeded', text: 'Done', usedTokens: 5 };
    },
  });
  await gitBoard.ext.start(gitBoard.host);
  gitBoard.addCard(
    { id: 'git-1', title: 'Git 1', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/shared', cleanupOnDone: false } },
  );
  gitBoard.addCard(
    { id: 'git-2', title: 'Git 2', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/shared', cleanupOnDone: false } },
  );
  await gitBoard.ext.handleAction({ action: 'start', taskId: 'git-1' });
  await wtFirstReady;
  await gitBoard.ext.handleAction({ action: 'start', taskId: 'git-2' });
  await waitUntil(() => ['failed', 'queued_wip'].includes(gitBoard.getIntegration('git-2').run?.phase) || gitBoard.getCard('git-2').status === 'failed');
  assert.equal(wtMax, 1);
  releaseWt();
  await waitUntil(() => gitBoard.getCard('git-1').status === 'done');
});

test('RT-04: UNCERTAIN_EFFECT cannot be cleared by continue_item without reconciliation evidence, and client hides shortcuts', async t => {
  let releaseDev = null;
  const f = await createSessionHarness(t, {
    onTurn: async ({ sessionId }) => {
      if (sessionId.includes('-developer-')) {
        await new Promise(resolve => { releaseDev = resolve; });
        return { text: '[interrupted]' };
      }
      return { text: 'Ок.' };
    },
  });

  const td = await f.store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'RT04 Team',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [
        { name: 'developer', provider: 'test', model: 'm1', prompt: 'Разработчик', tools: ['read', 'write', 'edit'] },
        { name: 'reviewer', provider: 'test', model: 'm1', prompt: 'Ревьюер', tools: ['read'] },
      ],
      policy: { mode: 'project-edit' },
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
    }),
  });
  const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');
  const wf = compileStagesToWorkflow({ name: 'Dev -> Review' }, [
    { id: 'implement', title: 'Реализация', role: 'developer', readOnly: false, prompt: 'Кодь', gate: 'none' },
    { id: 'review', title: 'Ревью', role: 'reviewer', readOnly: true, prompt: 'Ревью', gate: 'none' },
  ]);
  const wd = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const pubWf = await f.service.operate('publish_workflow', { id: wd.id, expectedRevision: wd.revision }, 'user');
  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'RT-04', description: 'T', criteria: 'C', cwd: f.cwd, teamRevisionId: pubTeam.id, workflowRevisionId: pubWf.id, context: { text: '', files: [] } },
  });

  const run1 = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision }, 'user');
  await waitUntil(() => Boolean(releaseDev));

  const ctx1 = f.service.engine._context(run1.id);
  const failPromise = f.service.engine._fail(ctx1, 'Run execution time limit reached', 'failed');
  releaseDev();
  await failPromise;
  await ctx1.finalizePromise;

  const recRun = f.store.get('runs', run1.id);
  assert.equal(recRun.status, 'recovery_required');
  assert.match(recRun.nodes.implement.error, /^UNCERTAIN_EFFECT:/);

  // Simulate completed manual chat turn
  const devSid = f.store.get('items', item.id).roleSessions.developer;
  const devAgent = f.liveAgents.get(devSid);
  f.pushSessionEvent(devAgent.session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Manual fix done.' }] } });
  f.pushSessionEvent(devAgent.session, 'turn/end', { reason: { kind: 'completed' } });
  await new Promise(r => setTimeout(r, 20));

  const curItem = f.store.get('items', item.id);
  const inspected = f.service.inspectContinuation(curItem);
  assert.equal(inspected.allowed, false);
  assert.equal(inspected.reason, 'RECOVERY_RECONCILIATION_REQUIRED');

  await assert.rejects(
    f.service.operate('continue_item', { id: curItem.id, expectedRevision: curItem.revision, adoptChatTurn: false }, 'user'),
    /RECOVERY_RECONCILIATION_REQUIRED/,
  );
  await assert.rejects(
    f.service.operate('continue_item', { id: curItem.id, expectedRevision: curItem.revision, adoptChatTurn: true }, 'user'),
    /RECOVERY_RECONCILIATION_REQUIRED/,
  );

  // UNCERTAIN_EFFECT must still be intact
  const stillUncertain = f.store.get('runs', run1.id);
  assert.equal(stillUncertain.status, 'recovery_required');
  assert.match(stillUncertain.nodes.implement.error, /^UNCERTAIN_EFFECT:/);

  // Explicit reconcile_run succeeds
  releaseDev = null;
  await f.service.operate('reconcile_run', {
    id: stillUncertain.id,
    expectedRevision: stillUncertain.revision,
    reconciled: true,
    mode: 'retry',
    evidence: 'Verified working tree changes manually',
  }, 'user');
  await waitUntil(() => Boolean(releaseDev));
  releaseDev();
  const doneRun = await f.service.waitFor(run1.id, AbortSignal.timeout(4000));
  assert.equal(doneRun.status, 'succeeded');

  // Client RunViewer + TaskBoard guards
  const clientNextSource = readFileSync(new URL('../client-next.js', import.meta.url), 'utf8');
  const hooked = createHookedReact();
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const vmCtx = {
    React: hooked.react,
    h,
    ...projections,
    t: k => k,
    status: v => v,
    bounded: v => JSON.stringify(v),
    pretty: JSON.stringify,
    ACTIVE: ['running', 'waiting_input', 'paused', 'recovery_required'],
    window: { confirm: () => true },
    call: async () => {},
    button: (label, onClick, opts = {}) => h('button', { onClick, ...opts }, label),
    field: () => null,
    area: () => null,
    choose: () => null,
    buildClientMergePrompt: () => '',
    copyTextToClipboard: async () => true,
    PlanReview: () => null,
  };
  vm.createContext(vmCtx);
  vm.runInContext(`${clientNextSource.slice(clientNextSource.indexOf('      function RunViewer('), clientNextSource.indexOf('      function Assistant('))}\nthis.RunViewer = RunViewer;`, vmCtx);

  const uncertainRun = {
    id: 'run-unc-ui',
    revision: 1,
    status: 'recovery_required',
    error: 'UNCERTAIN_EFFECT: interrupted edit',
    effectReceipts: [],
    deliveryReceipts: [],
    events: [{ type: 'run_started', at: 1 }],
    snapshot: { item: { title: 'U', description: 'D', criteria: 'C', cwd: 'C:/repo', teamRevisionId: 'tr1' }, team: { name: 'T' }, workflow: { nodes: [] } },
    nodes: { work: { status: 'cancelled', error: 'UNCERTAIN_EFFECT: interrupted' } },
  };
  hooked.resetCursor();
  const rvTree = vmCtx.RunViewer({
    record: uncertainRun,
    artifacts: [],
    messages: [],
    executions: [],
    pendingCommands: [],
    actions: { pause: { allowed: false }, resume: { allowed: false }, stop: { allowed: true }, reconcile: { allowed: true }, decisions: [] },
    busy: false,
    work: fn => fn(),
    refresh: async () => {},
    onClose() {},
    item: { id: 'it-u', revision: 1, status: 'blocked' },
    itemActions: { continueStage: { allowed: true, interruptedNodeId: 'work', interruptedLabel: 'Work', hasChatTurn: true } },
  });
  const rvNodes = allNodes(rvTree);
  assert.equal(rvNodes.some(n => n.props?.['data-zero-effects-recovery']), false);
  assert.equal(rvNodes.some(n => n.children?.includes('quickRetryZeroEffects')), false);
  assert.equal(rvNodes.some(n => n.props?.['data-continue-stage-banner']), false);

  const tbHooked = createHookedReact();
  const TaskBoard = createTaskBoard({
    React: tbHooked.react,
    h,
    t: k => boardText.en[k] ?? k,
    status: s => s,
    humanError: e => String(e),
  });
  tbHooked.resetCursor();
  const tbTree = TaskBoard({
    items: [{ id: 'it-u', revision: 1, title: 'U', description: 'D', criteria: 'C', cwd: 'C:/repo', status: 'blocked', activeRunId: 'run-unc-ui', history: ['run-unc-ui'], context: { text: '', files: [] } }],
    runs: [uncertainRun],
    teamRevisions: [],
    workflowRevisions: [],
    actionsByItem: { 'it-u': { expectedRevision: 1, move: { allowed: false, targets: [] }, edit: { allowed: false }, start: { allowed: false }, accept: { allowed: false }, continueStage: { allowed: true, interruptedNodeId: 'work', interruptedLabel: 'Work', hasChatTurn: true } } },
    busy: false,
    onMove() {}, onEdit() {}, onStart() {}, onInspect() {}, onAccept() {}, onContinue() {},
  });
  const tbNodes = allNodes(tbTree);
  assert.equal(tbNodes.some(n => n.props?.['data-continue-adopt']), false);
  assert.equal(tbNodes.some(n => n.props?.['data-continue-stage']), false);
});

test('RT-05: board-extension settles timedOut/budgetExceeded/cancelled/failed roles and gates to failed (never done)', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt05-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const makeTeam = mode => validateTeamNext({
    name: `RT05 ${mode}`,
    coordinatorMode: mode,
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });

  // 1. Mock roleRunner: timedOut and budgetExceeded under coordinatorMode=none & policy=auto
  for (const outcomeCase of [
    { kind: 'timed_out', res: { timedOut: true, text: '[роль не завершилась за 10с]', usedTokens: 5 } },
    { kind: 'budget_exceeded', res: { budgetExceeded: true, text: '[превышен общий бюджет токенов]', usedTokens: 5000 } },
  ]) {
    const h = createBoardHarness(t, {
      team: makeTeam('none'),
      roleRunner: async () => outcomeCase.res,
    });
    await h.ext.start(h.host);
    h.addCard(
      { id: `c-${outcomeCase.kind}`, title: outcomeCase.kind, status: 'todo' },
      { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir },
    );
    await h.ext.handleAction({ action: 'start', taskId: `c-${outcomeCase.kind}` });
    await waitUntil(() => h.getIntegration(`c-${outcomeCase.kind}`).run?.active === false && h.getCard(`c-${outcomeCase.kind}`).status !== 'running');
    assert.equal(h.getCard(`c-${outcomeCase.kind}`).status, 'failed');
    assert.equal(h.getIntegration(`c-${outcomeCase.kind}`).run.phase, 'failed');
    assert.equal(h.getIntegration(`c-${outcomeCase.kind}`).run.failureKind, outcomeCase.kind);
    assert.equal(h.appliedActions.at(-1).result, 'failed');
  }

  // 2. Orchestrator / gatekeeper modes: lead-plan / lead-gate / lead-synthesis failure -> failed (never done / waiting_review)
  const orchH = createBoardHarness(t, {
    team: makeTeam('orchestrator'),
    roleRunner: async ({ stage }) => {
      if (stage.id === 'lead-plan') return { timedOut: true, text: '[timeout]', usedTokens: 10 };
      return { text: 'ok', usedTokens: 10 };
    },
  });
  await orchH.ext.start(orchH.host);
  orchH.addCard(
    { id: 'c-orch-plan', title: 'Orch plan timeout', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir },
  );
  await orchH.ext.handleAction({ action: 'start', taskId: 'c-orch-plan' });
  await waitUntil(() => orchH.getCard('c-orch-plan').status === 'failed');
  assert.equal(orchH.getIntegration('c-orch-plan').run.phase, 'failed');

  const gateH = createBoardHarness(t, {
    team: makeTeam('gatekeeper'),
    roleRunner: async ({ isLeadCheck }) => {
      if (isLeadCheck) return { budgetExceeded: true, text: '[budget]', usedTokens: 9999 };
      return { text: 'Work ok', usedTokens: 10 };
    },
  });
  await gateH.ext.start(gateH.host);
  gateH.addCard(
    { id: 'c-gate-budget', title: 'Gate budget', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir },
  );
  await gateH.ext.handleAction({ action: 'start', taskId: 'c-gate-budget' });
  await waitUntil(() => gateH.getCard('c-gate-budget').status === 'failed');
  assert.equal(gateH.getIntegration('c-gate-budget').run.phase, 'failed');

  // 3. Real defaultRoleRunner with timeoutSeconds=1 and maxTotalTokens=5 under coordinatorMode=none & policy=auto
  const makeRealCtx = ({ hang = false, tokenTotal = 100 }) => {
    const traceStates = new Map();
    const projRegs = [];
    const sessionEvents = new Map();
    const pushEv = (session, type, data) => {
      if (!sessionEvents.has(session.id)) sessionEvents.set(session.id, []);
      sessionEvents.get(session.id).push({ type, data, time: Date.now() });
      for (const reg of projRegs) {
        let state = reg.init();
        for (const ev of sessionEvents.get(session.id)) state = reg.apply(state, ev);
        traceStates.set(`${session.id}:${reg.key}`, state);
      }
    };
    return {
      workingDirectory: { defaultDirectory: dir },
      agentPresets: { async mount() {} },
      sessionProjections: {
        async register({ key, init, apply }) {
          const reg = { key, init, apply };
          projRegs.push(reg);
          return {
            stateOf: s => traceStates.get(`${s.id}:${key}`) ?? init(),
            dispose() {},
          };
        },
        stateOf: (_s, key) => (key === 'tokenUsage' ? { totals: { outputTokens: tokenTotal } } : undefined),
      },
      tools: { register: () => () => {} },
      agents: {
        async create({ sessionId, setup }) {
          const session = { id: sessionId };
          const agent = {
            session,
            followup() {
              pushEv(session, 'turn/start', {});
              if (!hang) {
                setTimeout(() => {
                  pushEv(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Late' }] } });
                  pushEv(session, 'turn/end', { reason: { kind: 'completed' } });
                }, 400);
              }
            },
            cancel() {},
          };
          await setup({ agent, tools: { view: () => ({ restrictableNames: new Set(['read', 'write']) }), restrict() {} } });
          return { agent };
        },
      },
    };
  };

  for (const [label, limits, hang] of [
    ['real-timeout', { timeoutSeconds: 5, maxTotalTokens: 10000 }, true],
    ['real-budget', { timeoutSeconds: 30, maxTotalTokens: 5 }, false],
  ]) {
    const teamRev = {
      id: 'team-r1',
      draftId: 'team',
      revision: 1,
      team: validateTeamNext({
        name: label,
        coordinatorMode: 'none',
        coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
        roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
        policy: { mode: 'project-edit' },
        limits,
      }),
    };
    const realCtx = makeRealCtx({ hang, tokenTotal: 100 });
    const { service: realSvc } = createUnifiedService(t, {
      ctx: realCtx,
      teams: [teamRev],
    });
    await realSvc.initialize();
    const tasks = new Map([['c-real', { id: 'c-real', title: label, status: 'todo' }]]);
    const integrations = new Map([['c-real', { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir }]]);
    const host = {
      tasks: {
        list: () => [...tasks.values()],
        get: id => tasks.get(id),
        setStatus: async (id, st) => { if (tasks.get(id)) tasks.get(id).status = st; },
      },
      integration: {
        read: id => clone(integrations.get(id) ?? {}),
        write: (id, p) => integrations.set(id, clone(p)),
      },
      events: { onStatusChanged: () => () => {}, onExecutionSettled: () => () => {}, onTaskDeleted: () => () => {} },
      publish() {},
    };
    const ext = createBoardExtension({
      ctx: realCtx,
      service: realSvc,
      taskBoard: {
        apply: async (_id, act) => {
          if (act.kind === 'record-external-outcome') tasks.get(act.taskId).status = act.result === 'succeeded' ? 'done' : 'failed';
          return { tasks: [...tasks.values()] };
        },
      },
      pollIntervalMs: 25,
    });
    await ext.start(host);
    t.after(() => ext.stop());
    await ext.handleAction({ action: 'start', taskId: 'c-real' });
    await waitUntil(() => tasks.get('c-real').status === 'failed', 8000);
    assert.equal(tasks.get('c-real').status, 'failed');
    assert.equal(integrations.get('c-real').run.phase, 'failed');
  }
});

test('RT-06: role column card cannot accept or move to review using prior column run', async t => {
  const f = await createSessionHarness(t, {
    onTurn: async ({ text }) => ({ text: `Выполнено: ${text.slice(0, 60)}` }),
  });

  const td = await f.store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'Kanban RT06',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [
        { name: 'analyst', title: 'Аналитик', provider: 'test', model: 'm1', prompt: 'Анализ', tools: ['read'] },
        { name: 'developer', title: 'Разработчик', provider: 'test', model: 'm1', prompt: 'Код', tools: ['read'] },
      ],
      kanbanColumns: [
        { id: 'alpha', title: 'Анализ', role: 'analyst', readOnly: true, autoStart: true },
        { id: 'beta', title: 'Разработка', role: 'developer', readOnly: true, autoStart: false },
      ],
      policy: { mode: 'analysis' },
    }),
  });
  const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');
  const item0 = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'RT-06 Card', description: 'T', criteria: 'C', cwd: f.cwd, teamRevisionId: pubTeam.id, context: { text: '', files: [] } },
  });

  const movedAlpha = await f.service.operate('move_item', { id: item0.id, expectedRevision: item0.revision, status: 'col:alpha' }, 'user');
  const run1 = await f.service.waitFor(movedAlpha.triggeredRunId, AbortSignal.timeout(3000));
  assert.equal(run1.status, 'succeeded');

  const afterAlpha = f.store.get('items', item0.id);
  const movedBeta = await f.service.operate('move_item', { id: afterAlpha.id, expectedRevision: afterAlpha.revision, status: 'col:beta' }, 'user');
  assert.equal(movedBeta.status, 'col:beta');
  assert.equal(movedBeta.history.at(-1), run1.id);

  const catBeta = await f.service.operate('catalog', {}, 'user');
  assert.equal(catBeta.itemActions[item0.id].accept.allowed, false);
  assert.equal(catBeta.itemActions[item0.id].move.targets.includes('review'), false);
  assert.equal(catBeta.itemActions[item0.id].nextColumn ?? null, null);

  await assert.rejects(
    f.service.operate('move_item', { id: movedBeta.id, expectedRevision: movedBeta.revision, status: 'review' }, 'user'),
    /ACCEPTANCE_REQUIRES_CURRENT_COLUMN_EXECUTION/,
  );
  await assert.rejects(
    f.service.operate('accept_item', { id: movedBeta.id, expectedRevision: movedBeta.revision, runId: run1.id }, 'user'),
    /ACCEPTANCE_REQUIRES_CURRENT_COLUMN_EXECUTION/,
  );

  // Now run col:beta explicitly -> accept succeeds
  const run2Start = await f.service.operate('start_item', { id: movedBeta.id, expectedRevision: movedBeta.revision }, 'user');
  const run2 = await f.service.waitFor(run2Start.id, AbortSignal.timeout(3000));
  assert.equal(run2.status, 'succeeded');

  const afterBeta = f.store.get('items', item0.id);
  const accepted = await f.service.operate('accept_item', { id: afterBeta.id, expectedRevision: afterBeta.revision, runId: run2.id }, 'user');
  assert.equal(accepted.status, 'done');
});

test('RT-07: rework in fresh sessionMode and fallback newly-created session both receive reworkInstructions', async t => {
  const promptsBySid = new Map();
  const f = await createSessionHarness(t, {
    onTurn: async ({ sessionId, text }) => {
      promptsBySid.set(sessionId, text);
      return { text: 'Выполнено.' };
    },
  });

  // 1. sessionMode: 'fresh'
  const tdFresh = await f.store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'RT07 Fresh',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [{ name: 'tester', title: 'Тестер', provider: 'test', model: 'm1', prompt: 'Тестируй', tools: ['read'] }],
      kanbanColumns: [{ id: 'qa', title: 'QA', role: 'tester', readOnly: true, sessionMode: 'fresh', autoStart: true }],
      policy: { mode: 'analysis' },
    }),
  });
  const pubFresh = await f.service.operate('publish', { id: tdFresh.id, expectedRevision: tdFresh.revision }, 'user');
  const itemFresh = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'RT-07 Fresh', description: 'T', criteria: 'C', cwd: f.cwd, teamRevisionId: pubFresh.id, context: { text: '', files: [] } },
  });
  const r1 = await f.service.operate('start_item', { id: itemFresh.id, expectedRevision: itemFresh.revision }, 'user');
  const s1 = await f.service.waitFor(r1.id, AbortSignal.timeout(3000));
  const initSid = s1.executionSessions[0].sessionId;

  const after1 = f.store.get('items', itemFresh.id);
  const r2 = await f.service.operate('rework_item', { id: after1.id, expectedRevision: after1.revision, instructions: 'FIX_EDGE_CASE_XYZ_42' }, 'user');
  const s2 = await f.service.waitFor(r2.id, AbortSignal.timeout(3000));
  const reworkSid = s2.executionSessions[0].sessionId;
  assert.notEqual(reworkSid, initSid);
  assert.match(promptsBySid.get(reworkSid), /FIX_EDGE_CASE_XYZ_42/);
  assert.equal(f.store.get('items', itemFresh.id).reworkInstructions, undefined);

  // 2. reuse_role with missing/disposed old session -> fallback creates new session -> still receives reworkInstructions
  const tdReuse = await f.store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'RT07 Fallback',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [{ name: 'tester', title: 'Тестер', provider: 'test', model: 'm1', prompt: 'Тестируй', tools: ['read'] }],
      kanbanColumns: [{ id: 'qa', title: 'QA', role: 'tester', readOnly: true, sessionMode: 'reuse_role', autoStart: true }],
      policy: { mode: 'analysis' },
    }),
  });
  const pubReuse = await f.service.operate('publish', { id: tdReuse.id, expectedRevision: tdReuse.revision }, 'user');
  const itemReuse = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'RT-07 Fallback', description: 'T', criteria: 'C', cwd: f.cwd, teamRevisionId: pubReuse.id, context: { text: '', files: [] } },
  });
  const r3 = await f.service.operate('start_item', { id: itemReuse.id, expectedRevision: itemReuse.revision }, 'user');
  const s3 = await f.service.waitFor(r3.id, AbortSignal.timeout(3000));
  const oldSid = s3.executionSessions[0].sessionId;
  await f.liveAgents.get(oldSid).dispose();

  const after3 = f.store.get('items', itemReuse.id);
  const r4 = await f.service.operate('rework_item', { id: after3.id, expectedRevision: after3.revision, instructions: 'FALLBACK_REWORK_INSTR_99' }, 'user');
  const s4 = await f.service.waitFor(r4.id, AbortSignal.timeout(3000));
  const fallbackSid = s4.executionSessions[0].sessionId;
  assert.notEqual(fallbackSid, oldSid);
  assert.match(promptsBySid.get(fallbackSid), /FALLBACK_REWORK_INSTR_99/);
});

test('RT-12: deleting completed or failed card cleans engine.contexts, progress, and service.close() succeeds cleanly', async t => {
  let failTurn = false;
  const f = await createSessionHarness(t, {
    onTurn: async () => (failTurn ? { error: 'Boom' } : { text: 'Done.' }),
  });

  const td = await f.store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'RT12 Team',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [{ name: 'analyst', provider: 'test', model: 'm1', prompt: 'Анализ', tools: ['read'] }],
      policy: { mode: 'analysis' },
    }),
  });
  const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');

  // 1. Succeeded run
  const item1 = await f.store.saveItem({ expectedRevision: 0, item: { title: 'RT-12 Ok', description: 'D', criteria: 'C', cwd: f.cwd, teamRevisionId: pubTeam.id, context: { text: '', files: [] } } });
  const run1 = await f.service.operate('start_item', { id: item1.id, expectedRevision: item1.revision }, 'user');
  await f.service.waitFor(run1.id, AbortSignal.timeout(3000));
  assert.ok([...f.service.progress.keys()].some(k => k.startsWith(`${run1.id}/`)));

  await f.service.operate('delete_item', { id: item1.id, expectedRevision: f.store.get('items', item1.id).revision }, 'user');
  assert.equal(f.service.engine.contexts.has(run1.id), false);
  assert.equal([...f.service.progress.keys()].some(k => k.startsWith(`${run1.id}/`)), false);
  assert.equal(f.service.waiters.has(run1.id), false);

  // 2. Failed run
  failTurn = true;
  const item2 = await f.store.saveItem({ expectedRevision: 0, item: { title: 'RT-12 Fail', description: 'D', criteria: 'C', cwd: f.cwd, teamRevisionId: pubTeam.id, context: { text: '', files: [] } } });
  const run2 = await f.service.operate('start_item', { id: item2.id, expectedRevision: item2.revision }, 'user');
  await f.service.waitFor(run2.id, AbortSignal.timeout(3000));
  await f.service.operate('delete_item', { id: item2.id, expectedRevision: f.store.get('items', item2.id).revision }, 'user');
  assert.equal(f.service.engine.contexts.has(run2.id), false);
  assert.equal([...f.service.progress.keys()].some(k => k.startsWith(`${run2.id}/`)), false);

  await f.service.close();
});

test('P1-10: executeCardPipeline policy failure releases inflight, activeRunsMeta, WIP, and CWD lock', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-p110-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const wfCheck = validateWorkflow({
    name: 'Check Flow',
    stages: [{ id: 's1', title: 'S1', role: 'developer', prompt: 'Run', checkCommand: 'echo ok', gate: 'none' }],
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 's1', type: 'role', label: 'S1', x: 100, y: 0, config: { role: 'developer', prompt: 'Run', checkCommand: 'echo ok' } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [{ id: 'e1', source: 'start', target: 's1' }, { id: 'e2', source: 's1', target: 'end' }],
  });
  const team = validateTeamNext({
    name: 'P1-10 Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxConcurrentTasks: 1 },
  });
  const teamRev = { id: 'team-r1', draftId: 'team', revision: 1, team };
  const wfRev = { id: 'wf-check-r1', draftId: 'wf-check', revision: 1, workflow: wfCheck };
  const { service: svcMock } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: dir } },
    teams: [teamRev],
    workflows: [wfRev],
  });

  const board = createBoardHarness(t, {
    service: svcMock,
    roleRunner: async () => ({ status: 'succeeded', text: 'Reconfigured OK', usedTokens: 10 }),
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'c-p110', title: 'Policy fail', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'wf-check-r1', policy: 'auto', cwd: dir },
  );
  await board.ext.handleAction({ action: 'start', taskId: 'c-p110' });
  await waitUntil(() => board.getIntegration('c-p110').run?.phase === 'failed');
  assert.match(board.getIntegration('c-p110').run.error, /HOST_CHECK_REQUIRES_TRUSTED_EXEC/);
  assert.deepEqual(board.catalogs.at(-1).wip.activeByTeam, {});
  assert.deepEqual(board.catalogs.at(-1).wip.activeByProject, {});

  // Reconfigure to valid pipeline and start -> succeeds (not wedged!)
  await board.ext.handleAction({ action: 'configure', taskId: 'c-p110', payload: { pipelineId: 'preset:quick' } });
  await board.ext.handleAction({ action: 'start', taskId: 'c-p110' });
  await waitUntil(() => board.getCard('c-p110').status === 'done');
  assert.equal(board.getCard('c-p110').status, 'done');
});

test('P1-17: keyed externalWaits stay idempotent across overlapping commands and host-check waits', async t => {
  const f = await createSessionHarness(t, {
    onTurn: async () => {
      await new Promise(r => setTimeout(r, 150));
      return { text: 'Ok.' };
    },
  });

  const td = await f.store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'P1-17 Team',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Лид', tools: ['read'] },
      roles: [{ name: 'analyst', provider: 'test', model: 'm1', prompt: 'Анализ', tools: ['read'] }],
      policy: { mode: 'analysis' },
      limits: { timeoutSeconds: 60 },
    }),
  });
  const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');
  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'P1-17', description: 'D', criteria: 'C', cwd: f.cwd, teamRevisionId: pubTeam.id, context: { text: '', files: [] } },
  });
  const run = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision }, 'user');

  const ctx1 = f.service.engine._context(run.id);
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = f.service.requestCommand({ runId: run.id, nodeId: 'work', attemptId: 'att-1', inputHash: 'h-1', command: 'echo 1', cwd: f.cwd, signal: ac1.signal });
  const p2 = f.service.requestCommand({ runId: run.id, nodeId: 'work', attemptId: 'att-1', inputHash: 'h-1', command: 'echo 2', cwd: f.cwd, signal: ac2.signal });

  assert.equal(ctx1.externalWait, true);
  assert.equal(ctx1.externalWaits.has('commands'), true);

  // Abort cmd1 while cmd2 stays pending -> externalWait must stay true
  ac1.abort(new Error('cancel 1'));
  await assert.rejects(p1, /cancel 1/);
  assert.equal(ctx1.externalWait, true);
  assert.equal(ctx1.externalWaits.has('commands'), true);

  // Interleave another wait key (host-check), then abort cmd2 -> host-check key still holds wait
  f.service.engine.setExternalWait(run.id, true, 'host-check:work:att-1');
  ac2.abort(new Error('cancel 2'));
  await assert.rejects(p2, /cancel 2/);
  assert.equal(ctx1.externalWaits.has('commands'), false);
  assert.equal(ctx1.externalWaits.has('host-check:work:att-1'), true);
  assert.equal(ctx1.externalWait, true);

  // Release host-check wait -> externalWait clears and timer re-arms if still active
  f.service.engine.setExternalWait(run.id, false, 'host-check:work:att-1');
  assert.equal(ctx1.externalWait, false);
  assert.equal(ctx1.externalWaits.size, 0);
  if (ctx1.intent === 'active') assert.ok(ctx1.timer !== null);

  await f.service.waitFor(run.id, AbortSignal.timeout(3000));
});

test('Iteration 2 P0-01-A/B: session-driver parseVerdict ignores VERDICT inside JSON strings and picks last signal by position', () => {
  // P0-01-A: \nVERDICT: PASS inside JSON string literal MUST NOT override "pass": false
  const multilineJson = '{\n  "pass": false,\n  "result": "bad\nVERDICT: PASS"\n}';
  const resA = parseVerdict(multilineJson, null, { requireExplicit: true });
  assert.equal(resA.pass, false);
  assert.equal(resA.explicit, true);
  assert.equal(resA.verdictMissing, false);
  assert.equal(resA.source, 'json');

  const fencedWithEmbeddedDirective = 'Report:\n```json\n{\n  "pass": false,\n  "note": "line1\nVERDICT: PASS"\n}\n```';
  const resA2 = parseVerdict(fencedWithEmbeddedDirective, null, { requireExplicit: true });
  assert.equal(resA2.pass, false);
  assert.equal(resA2.source, 'json');

  // P0-01-B: earlier prose VERDICT: PASS must NOT override later fenced JSON {"pass": false}
  const earlierProseThenFenced = 'Example format was:\nVERDICT: PASS\nActual result:\n```json\n{"pass": false, "result": "rejected"}\n```';
  const resB = parseVerdict(earlierProseThenFenced, null, { requireExplicit: true });
  assert.equal(resB.pass, false);
  assert.equal(resB.explicit, true);
  assert.equal(resB.source, 'json');

  // Conversely, earlier JSON {"pass": false} followed by later VERDICT: PASS -> last signal wins
  const earlierJsonThenDirective = 'Draft:\n```json\n{"pass": false}\n```\nFinal:\nVERDICT: PASS';
  const resB2 = parseVerdict(earlierJsonThenDirective, null, { requireExplicit: true });
  assert.equal(resB2.pass, true);
  assert.equal(resB2.source, 'directive');
});

test('Iteration 2 P0-01-C & normalizeRoleOutcome: board-extension picks last VERDICT and fails closed on unknown status', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-p001c-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const gateTeam = validateTeamNext({
    name: 'Gatekeeper Team',
    coordinatorMode: 'gatekeeper',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read'] }],
    policy: { mode: 'analysis' },
    limits: { maxTotalTokens: 4096 },
  });

  let runnerMode = 'double-verdict';
  const board = createBoardHarness(t, {
    team: gateTeam,
    roleRunner: async ({ isLeadCheck }) => {
      if (runnerMode === 'unknown-status') {
        return { status: 'aborted', text: 'partial output', usedTokens: 5 };
      }
      if (isLeadCheck) {
        return {
          status: 'succeeded',
          text: 'Earlier draft: VERDICT: {"decision":"accept","reason":"draft"}\nFinal decision:\nVERDICT: {"decision":"rework","reason":"actual critical bug"}',
          usedTokens: 10,
        };
      }
      return { status: 'succeeded', text: 'Work done', usedTokens: 10 };
    },
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'c-last-verdict', title: 'Last verdict', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', maxReworkRounds: 0, cwd: dir },
  );
  await board.ext.handleAction({ action: 'start', taskId: 'c-last-verdict' });
  await waitUntil(() => board.getIntegration('c-last-verdict').run?.active === false && board.getIntegration('c-last-verdict').run?.phase === 'waiting_review');
  const runVerdict = board.getIntegration('c-last-verdict').run;
  assert.notEqual(board.getCard('c-last-verdict').status, 'done');
  assert.equal(runVerdict.leadVerdict.decision, 'rework');
  assert.equal(runVerdict.leadVerdict.reason, 'actual critical bug');

  runnerMode = 'unknown-status';
  board.addCard(
    { id: 'c-unknown-status', title: 'Unknown status', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir },
  );
  await board.ext.handleAction({ action: 'start', taskId: 'c-unknown-status' });
  await waitUntil(() => board.getIntegration('c-unknown-status').run?.phase === 'failed');
  assert.equal(board.getCard('c-unknown-status').status, 'failed');
  assert.equal(board.getIntegration('c-unknown-status').run.phase, 'failed');
});

test('Iteration 2 P0-02-A/D: normalizeCwdKey resolves dot segments and serializes board-extension start on repo vs repo/.', async t => {
  assert.equal(normalizeCwdKey(''), '');
  assert.equal(normalizeCwdKey('   '), '');
  assert.equal(normalizeCwdKey('C:\\repo'), 'c:/repo');
  assert.equal(normalizeCwdKey('C:\\repo\\.'), 'c:/repo');
  assert.equal(normalizeCwdKey('C:\\repo\\sub\\..'), 'c:/repo');
  assert.equal(normalizeCwdKey('c:/Repo/sub/..'), 'c:/repo');
  assert.equal(normalizeCwdKey('/tmp/repo/.'), '/tmp/repo');
  assert.equal(normalizeCwdKey('/tmp/repo/sub/..'), '/tmp/repo');

  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-p002ad-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeTeam = validateTeamNext({
    name: 'Write Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });

  let active = 0;
  let maxConcurrent = 0;
  let releaseFirst = null;
  let notifyFirst;
  const firstRunning = new Promise(resolve => { notifyFirst = resolve; });
  const board = createBoardHarness(t, {
    team: writeTeam,
    roleRunner: async ({ task }) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      if (task.id === 'ext-dot-a') {
        notifyFirst();
        await new Promise(resolve => { releaseFirst = resolve; });
      }
      active -= 1;
      return { status: 'succeeded', text: 'Done', usedTokens: 5 };
    },
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'ext-dot-a', title: 'Dot A', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir },
  );
  board.addCard(
    { id: 'ext-dot-b', title: 'Dot B', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: path.join(dir, '.') },
  );

  const [resA, resB] = await Promise.all([
    board.ext.handleAction({ action: 'start', taskId: 'ext-dot-a' }),
    board.ext.handleAction({ action: 'start', taskId: 'ext-dot-b' }),
  ]);
  assert.deepEqual([resA, resB], [true, true]);
  await firstRunning;
  assert.equal(maxConcurrent, 1);
  assert.equal(board.getIntegration('ext-dot-b').run.phase, 'queued_wip');
  assert.equal(board.getIntegration('ext-dot-b').run.wipKind, 'cwd_conflict');

  releaseFirst();
  await waitUntil(() => board.getCard('ext-dot-a').status === 'done' && board.getCard('ext-dot-b').status === 'done');
  assert.equal(maxConcurrent, 1);
});

test('Iteration 2 P0-02-B/C: itemActions and inspectContinuation block git.enabled without bound worktreePath on CWD conflict', async t => {
  let releaseActive = null;
  let notifyActive;
  const activeReady = new Promise(resolve => { notifyActive = resolve; });
  const f = await createSessionHarness(t, {
    onTurn: async ({ text }) => {
      if (text.includes('Active Write Item')) {
        notifyActive();
        await new Promise(resolve => { releaseActive = resolve; });
      }
      return { text: 'Ok.' };
    },
  });

  let activeRun = null;
  try {

  const td = await f.store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'Write Team BC',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'developer', provider: 'test', model: 'm1', prompt: 'Dev', tools: ['read', 'write'] }],
      policy: { mode: 'project-edit' },
      limits: { maxTotalTokens: 4096 },
    }),
  });
  const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');
  const wf = compileStagesToWorkflow({ name: 'Dev Flow' }, [
    { id: 'dev', title: 'Dev', role: 'developer', readOnly: false, prompt: 'Do', gate: 'none' },
  ]);
  const wd = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const pubWf = await f.service.operate('publish_workflow', { id: wd.id, expectedRevision: wd.revision }, 'user');

  // Create a failed item with git.enabled: true and NO bound worktreePath before starting active item
  const failedGitItem = await f.store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Failed Git Item',
      description: 'D',
      criteria: 'C',
      cwd: f.cwd,
      git: { enabled: true, repoRoot: f.cwd, baseRef: 'main' },
      teamRevisionId: pubTeam.id,
      workflowRevisionId: pubWf.id,
      context: { text: '', files: [] },
    },
  });
  const failedSnap = { item: failedGitItem, team: pubTeam.team, workflow: pubWf.workflow, executionBackend: { id: 'session-first-v1', version: 1 } };
  const failedRun = await f.store.admitRun({
    itemId: failedGitItem.id,
    expectedRevision: failedGitItem.revision,
    snapshot: failedSnap,
    inputHash: runInputHash(failedSnap),
  });
  await f.store.updateRun(failedRun.id, failedRun.revision, record => {
    record.nodes.dev.status = 'failed';
    record.nodes.dev.error = 'Clean failure';
  });
  await f.store.finishRun(failedRun.id, 'failed', undefined, 'Clean failure');

  // Start an active write-capable item in the same cwd
  const activeItem = await f.store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Active Write Item',
      description: 'D',
      criteria: 'C',
      cwd: f.cwd,
      teamRevisionId: pubTeam.id,
      workflowRevisionId: pubWf.id,
      context: { text: '', files: [] },
    },
  });
  activeRun = await f.service.operate('start_item', { id: activeItem.id, expectedRevision: activeItem.revision }, 'user');
  await Promise.race([
    activeReady,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`activeReady timeout; run=${JSON.stringify(f.store.get('runs', activeRun.id))}`)), 1500)),
  ]);

  const secondGitItem = await f.store.saveItem({
    expectedRevision: 0,
    item: {
      title: 'Second Git No Worktree',
      description: 'D',
      criteria: 'C',
      cwd: f.cwd,
      git: { enabled: true, repoRoot: f.cwd, baseRef: 'main' },
      teamRevisionId: pubTeam.id,
      workflowRevisionId: pubWf.id,
      context: { text: '', files: [] },
    },
  });

  const cat = await f.service.operate('catalog', {}, 'user');
  assert.equal(cat.itemActions[secondGitItem.id].start.allowed, false);
  assert.equal(cat.itemActions[secondGitItem.id].start.reason, 'CWD_WRITE_CONFLICT');

  const cont = f.service.inspectContinuation(f.store.get('items', failedGitItem.id));
  assert.equal(cont.allowed, false);
  assert.equal(cont.reason, 'CWD_WRITE_CONFLICT');
  } finally {
    releaseActive?.();
  }
  if (activeRun) await f.service.waitFor(activeRun.id, AbortSignal.timeout(3000));
});

test('Iteration 2 P0-03-D: WorkflowEngine.pause marks run.error UNCERTAIN_EFFECT as recovery_required', async t => {
  const f = await createSessionHarness(t, {
    onTurn: async () => {
      await new Promise(r => setTimeout(r, 200));
      return { text: 'Ok.' };
    },
  });

  const td = await f.store.saveTeam({
    expectedRevision: 0,
    team: validateTeamNext({
      name: 'Pause Uncertain Team',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'analyst', provider: 'test', model: 'm1', prompt: 'Analyst', tools: ['read'] }],
      policy: { mode: 'analysis' },
    }),
  });
  const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');
  const wf = compileStagesToWorkflow({ name: 'Pause Flow' }, [
    { id: 'work', title: 'Work', role: 'analyst', readOnly: true, prompt: 'Check', gate: 'none' },
  ]);
  const wd = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const pubWf = await f.service.operate('publish_workflow', { id: wd.id, expectedRevision: wd.revision }, 'user');
  const item = await f.store.saveItem({
    expectedRevision: 0,
    item: { title: 'Pause Uncertain', description: 'D', criteria: 'C', cwd: f.cwd, teamRevisionId: pubTeam.id, workflowRevisionId: pubWf.id, context: { text: '', files: [] } },
  });

  const admitted = await f.store.admitRun({
    itemId: item.id,
    expectedRevision: item.revision,
    snapshot: { item, team: pubTeam.team, workflow: pubWf.workflow },
    inputHash: 'ih-pause-uncertain',
  });
  const running = await f.store.updateRun(admitted.id, admitted.revision, record => {
    record.status = 'running';
    record.error = 'UNCERTAIN_EFFECT: prior effect unknown';
    record.nodes.start.status = 'succeeded';
  });

  const paused = await f.service.engine.pause(running.id);
  assert.equal(paused.status, 'recovery_required');
});

test('Iteration 2 P1-10-A: immediate configure and start after missing-team failure does not wedge card', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-p110a-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const team = validateTeamNext({
    name: 'Valid Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read'] }],
    policy: { mode: 'analysis' },
    limits: { maxTotalTokens: 4096 },
  });

  const board = createBoardHarness(t, {
    team,
    roleRunner: async () => ({ status: 'succeeded', text: 'Recovered OK', usedTokens: 10 }),
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'early-missing-team', title: 'Early Missing Team', status: 'todo' },
    { teamRevisionId: 'nonexistent-team', pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: false, cwd: dir },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'early-missing-team' });
  const afterFirst = board.getIntegration('early-missing-team').run;
  assert.equal(afterFirst.active, false);
  assert.equal(afterFirst.phase, 'failed');

  // Immediately reconfigure and retry on the very same tick without awaiting macrotask drain
  await board.ext.handleAction({
    action: 'configure',
    taskId: 'early-missing-team',
    payload: { teamRevisionId: 'team-r1' },
  });
  const retryStartRes = await board.ext.handleAction({
    action: 'start',
    taskId: 'early-missing-team',
  });
  assert.equal(retryStartRes, true);
  await waitUntil(() => board.getCard('early-missing-team').status === 'done');
  assert.equal(board.getIntegration('early-missing-team').run.phase, 'done');
});

test('Iteration 3 P1-10-A async: immediate same-card retry on host.integration.write after settleAbortedOrFailed succeeds', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-r3-p110a-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeTeam = validateTeamNext({
    name: 'Async Retry Write Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });

  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } } });
  const td = await store.saveTeam({ expectedRevision: 0, team: writeTeam });
  const tr = await store.publishTeam({ id: td.id, expectedRevision: td.revision });

  let attempt = 0;
  const board = createBoardHarness(t, {
    service: { store, subscribe: () => () => {} },
    roleRunner: async () => {
      attempt += 1;
      if (attempt === 1) {
        return { status: 'failed', error: 'Role failed' };
      }
      return { status: 'succeeded', text: 'Recovered OK', usedTokens: 10 };
    },
  });

  let resolveSawFailed;
  const sawFailed = new Promise(resolve => { resolveSawFailed = resolve; });
  const origWrite = board.host.integration.write;
  board.host.integration.write = (id, payload) => {
    const res = origWrite(id, payload);
    if (id === 'async-fail-card' && res?.run?.active === false && res?.run?.phase === 'failed') {
      resolveSawFailed(res);
    }
    return res;
  };

  await board.ext.start(board.host);
  board.addCard(
    { id: 'async-fail-card', title: 'Async Fail Card', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: false, cwd: dir },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'async-fail-card' });
  await sawFailed;
  const retryRes = await board.ext.handleAction({ action: 'start', taskId: 'async-fail-card' });
  assert.equal(retryRes, true);

  await waitUntil(() => board.getCard('async-fail-card').status === 'done' && board.getIntegration('async-fail-card').run?.phase === 'done');
  assert.equal(attempt, 2);
  assert.equal(board.getCard('async-fail-card').status, 'done');
  assert.equal(store.listExternalCwdLocks().length, 0);
});

test('Iteration 3 cross-card microtask race: immediate rework and start on shared CWD after done/failed do not hit CWD_WRITE_CONFLICT', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-r3-cross-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeTeam = validateTeamNext({
    name: 'Cross Card Write Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });

  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } } });
  const td = await store.saveTeam({ expectedRevision: 0, team: writeTeam });
  const tr = await store.publishTeam({ id: td.id, expectedRevision: td.revision });

  let failC3Once = false;
  const executedCards = [];
  const board = createBoardHarness(t, {
    service: { store, subscribe: () => () => {} },
    roleRunner: async ({ task }) => {
      executedCards.push(task.id);
      if (task.id === 'c3-rev' && failC3Once) {
        failC3Once = false;
        return { status: 'failed', error: 'Second rework failed' };
      }
      return { status: 'succeeded', text: `Done ${task.id}`, usedTokens: 5 };
    },
  });

  let resolveSawC1Done;
  const sawC1Done = new Promise(resolve => { resolveSawC1Done = resolve; });
  let resolveSawC3Failed;
  const sawC3Failed = new Promise(resolve => { resolveSawC3Failed = resolve; });
  const phasesObserved = { c2: [] };
  const origWrite = board.host.integration.write;
  board.host.integration.write = (id, payload) => {
    const res = origWrite(id, payload);
    if (id === 'c1' && res?.run?.active === false && res?.run?.phase === 'done') {
      resolveSawC1Done(res);
    }
    if (id === 'c3-rev' && res?.run?.active === false && res?.run?.phase === 'failed') {
      resolveSawC3Failed(res);
    }
    if (id === 'c2-todo' && res?.run?.phase) {
      phasesObserved.c2.push(res.run.phase);
    }
    return res;
  };

  await board.ext.start(board.host);
  board.addCard(
    { id: 'c1', title: 'Card 1', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: false, cwd: dir },
  );
  board.addCard(
    { id: 'c3-rev', title: 'Card 3 Review', status: 'review' },
    {
      teamRevisionId: tr.id,
      pipelineId: 'preset:quick',
      policy: 'auto',
      autoStartOnTodo: false,
      cwd: path.join(dir, 'sub', '..'),
      run: { active: false, phase: 'waiting_review', reviewPending: true, stageIndex: 0 },
    },
  );
  board.addCard(
    { id: 'c2-todo', title: 'Card 2 Todo', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: false, cwd: path.join(dir, '.') },
  );

  // 1. Immediate cross-card rework on c3-rev right as c1 settles done
  await board.ext.handleAction({ action: 'start', taskId: 'c1' });
  await sawC1Done;
  const reworkRes = await board.ext.handleAction({
    action: 'rework',
    taskId: 'c3-rev',
    payload: { instructions: 'fix' },
  });
  assert.equal(reworkRes, true);
  assert.equal(String(board.getIntegration('c3-rev').run?.error ?? '').includes('CWD_WRITE_CONFLICT'), false);
  await waitUntil(() => board.getCard('c3-rev').status === 'done' && board.getIntegration('c3-rev').run?.phase === 'done');

  // 2. Immediate cross-card start on c2-todo right as c3-rev settles failed via settleAbortedOrFailed
  failC3Once = true;
  const reworkFailRes = await board.ext.handleAction({
    action: 'rework',
    taskId: 'c3-rev',
    payload: { instructions: 'trigger fail' },
  });
  assert.equal(reworkFailRes, true);
  await sawC3Failed;
  const startC2Res = await board.ext.handleAction({ action: 'start', taskId: 'c2-todo' });
  assert.equal(startC2Res, true);
  assert.equal(phasesObserved.c2.includes('queued_wip'), false);

  await waitUntil(() => board.getCard('c2-todo').status === 'done' && board.getIntegration('c2-todo').run?.phase === 'done');
  assert.deepEqual(executedCards, ['c1', 'c3-rev', 'c3-rev', 'c2-todo']);
  assert.equal(store.listExternalCwdLocks().length, 0);
});

test('Iteration 3 autoStartOnTodo: false queued_wip drain: manual-start queued card drains automatically when blocker clears', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-r3-queue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeTeam = validateTeamNext({
    name: 'Queue Drain Write Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });

  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } } });
  const td = await store.saveTeam({ expectedRevision: 0, team: writeTeam });
  const tr = await store.publishTeam({ id: td.id, expectedRevision: td.revision });

  let active = 0;
  let maxConcurrent = 0;
  let releaseT1 = null;
  let notifyT1Started;
  const t1Started = new Promise(resolve => { notifyT1Started = resolve; });

  const board = createBoardHarness(t, {
    service: { store, subscribe: () => () => {} },
    roleRunner: async ({ task }) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      if (task.id === 't1') {
        notifyT1Started();
        await new Promise(resolve => { releaseT1 = resolve; });
      }
      active -= 1;
      return { status: 'succeeded', text: `Done ${task.id}`, usedTokens: 5 };
    },
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 't1', title: 'Blocker Auto', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: true, cwd: dir },
  );
  board.addCard(
    { id: 't2', title: 'Manual Queued', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: false, cwd: path.join(dir, '.') },
  );
  board.addCard(
    { id: 't3-idle', title: 'Manual Idle', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: false, cwd: path.join(dir, 'sub', '..') },
  );

  await board.ext.handleAction({ action: 'start', taskId: 't1' });
  await t1Started;

  const t2StartRes = await board.ext.handleAction({ action: 'start', taskId: 't2' });
  assert.equal(t2StartRes, true);
  assert.equal(board.getIntegration('t2').run.phase, 'queued_wip');
  assert.equal(board.getIntegration('t2').run.wipKind, 'cwd_conflict');

  releaseT1();
  await waitUntil(() => board.getCard('t1').status === 'done' && board.getCard('t2').status === 'done');

  assert.equal(board.getIntegration('t2').run.phase, 'done');
  assert.equal(await board.ext.reconcileTask('t3-idle'), false);
  assert.equal(board.getCard('t3-idle').status, 'todo');
  assert.equal(board.getIntegration('t3-idle').run, undefined);
  assert.equal(maxConcurrent, 1);
  assert.equal(store.listExternalCwdLocks().length, 0);
});

test('Iteration 4: onStatusChanged retry into queued_wip is not clobbered by persistRun and drains to done', async t => {
  const sharedDir = await mkdtemp(path.join(os.tmpdir(), 'ts-r4-status-q-'));
  t.after(() => rm(sharedDir, { recursive: true, force: true }));

  const writeTeam = validateTeamNext({
    name: 'R4 Status Retry Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });

  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } } });
  const td = await store.saveTeam({ expectedRevision: 0, team: writeTeam });
  const tr = await store.publishTeam({ id: td.id, expectedRevision: td.revision });

  let c1Attempts = 0;
  let releaseC0 = null;
  let notifyC0Started;
  const c0Started = new Promise(resolve => { notifyC0Started = resolve; });

  const board = createBoardHarness(t, {
    service: { store, subscribe: () => () => {} },
    roleRunner: async ({ task }) => {
      if (task.id === 'c0') {
        notifyC0Started();
        await new Promise(resolve => { releaseC0 = resolve; });
        return { status: 'succeeded', text: 'c0 done', usedTokens: 5 };
      }
      c1Attempts += 1;
      if (c1Attempts === 1) {
        return { status: 'failed', error: 'c1-fail' };
      }
      return { status: 'succeeded', text: 'c1 done', usedTokens: 5 };
    },
  });

  let retried = false;
  let notifyQueued;
  const queuedPromise = new Promise(resolve => { notifyQueued = resolve; });
  board.host.events.onStatusChanged(async ev => {
    if (ev.taskId === 'c1' && ev.to === 'failed' && !retried) {
      retried = true;
      await board.ext.handleAction({ action: 'start', taskId: 'c0' });
      await board.ext.handleAction({ action: 'start', taskId: 'c1' });
      notifyQueued();
    }
  });

  await board.ext.start(board.host);
  board.addCard(
    { id: 'c0', title: 'Blocker C0', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: false, cwd: sharedDir },
  );
  board.addCard(
    { id: 'c1', title: 'Retry C1', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: false, cwd: sharedDir },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'c1' });
  await queuedPromise;
  await c0Started;
  await new Promise(r => setTimeout(r, 30));

  const c1MidRun = board.getIntegration('c1').run;
  assert.equal(c1MidRun.phase, 'queued_wip');
  assert.equal(c1MidRun.wipKind, 'cwd_conflict');
  assert.equal(c1MidRun.active, false);

  releaseC0();
  await waitUntil(() => board.getCard('c0').status === 'done' && board.getCard('c1').status === 'done');
  assert.equal(board.getIntegration('c1').run.phase, 'done');
  assert.equal(c1Attempts, 2);
  assert.equal(store.listExternalCwdLocks().length, 0);
});

test('Iteration 4: onExecutionSettled retry with async taskBoard.apply tail does not clobber active Run 2', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-r4-settled-tail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeTeam = validateTeamNext({
    name: 'R4 Settled Tail Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });

  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } } });
  const td = await store.saveTeam({ expectedRevision: 0, team: writeTeam });
  const tr = await store.publishTeam({ id: td.id, expectedRevision: td.revision });

  let attempt = 0;
  let releaseRun2 = null;
  let notifyRun2Entered;
  const run2Entered = new Promise(resolve => { notifyRun2Entered = resolve; });
  let notifyApplyTailResolved;
  const applyTailResolved = new Promise(resolve => { notifyApplyTailResolved = resolve; });

  const board = createBoardHarness(t, {
    service: { store, subscribe: () => () => {} },
    roleRunner: async () => {
      attempt += 1;
      if (attempt === 1) {
        return { status: 'failed', error: 'run1-fail' };
      }
      notifyRun2Entered();
      await new Promise(resolve => { releaseRun2 = resolve; });
      return { status: 'succeeded', text: 'run2 ok', usedTokens: 10 };
    },
    onAfterRecordOutcome: async action => {
      if (action.taskId === 'c1' && action.result === 'failed') {
        await new Promise(r => setTimeout(r, 40));
        notifyApplyTailResolved();
      }
    },
  });

  let retried = false;
  board.host.events.onExecutionSettled(ev => {
    if (ev.taskId === 'c1' && ev.status === 'failed' && !retried) {
      retried = true;
      void board.ext.handleAction({ action: 'start', taskId: 'c1' });
    }
  });

  await board.ext.start(board.host);
  board.addCard(
    { id: 'c1', title: 'Async Tail Card', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: false, cwd: dir },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'c1' });
  await run2Entered;
  await applyTailResolved;
  await new Promise(r => setTimeout(r, 20));

  assert.equal(attempt, 2);
  assert.equal(board.getCard('c1').status, 'running');
  const activeRun2 = board.getIntegration('c1').run;
  assert.equal(activeRun2.active, true);
  assert.equal(activeRun2.phase, 'running');
  assert.equal(activeRun2.error, null);

  releaseRun2();
  await waitUntil(() => board.getCard('c1').status === 'done' && board.getIntegration('c1').run?.phase === 'done');
  assert.equal(board.getIntegration('c1').run.active, false);
  assert.equal(board.getIntegration('c1').run.phase, 'done');
  assert.equal(store.listExternalCwdLocks().length, 0);
});

test('Iteration 4: stop({ toTodo: true }) on queued_wip card with autoStartOnTodo: true keeps card stopped after drainWipQueue', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-r4-stop-totodo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeTeam = validateTeamNext({
    name: 'R4 Stop ToTodo Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });

  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } } });
  const td = await store.saveTeam({ expectedRevision: 0, team: writeTeam });
  const tr = await store.publishTeam({ id: td.id, expectedRevision: td.revision });

  const executed = [];
  let releaseT1 = null;
  let notifyT1Started;
  const t1Started = new Promise(resolve => { notifyT1Started = resolve; });

  const board = createBoardHarness(t, {
    service: { store, subscribe: () => () => {} },
    roleRunner: async ({ task }) => {
      executed.push(task.id);
      if (task.id === 't1') {
        notifyT1Started();
        await new Promise(resolve => { releaseT1 = resolve; });
      }
      return { status: 'succeeded', text: `Done ${task.id}`, usedTokens: 5 };
    },
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 't1', title: 'Blocker T1', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: true, cwd: dir },
  );
  board.addCard(
    { id: 't2', title: 'Auto Queued T2', status: 'todo' },
    { teamRevisionId: tr.id, pipelineId: 'preset:quick', policy: 'auto', autoStartOnTodo: true, cwd: path.join(dir, '.') },
  );

  await board.ext.handleAction({ action: 'start', taskId: 't1' });
  await t1Started;

  const t2StartRes = await board.ext.handleAction({ action: 'start', taskId: 't2' });
  assert.equal(t2StartRes, true);
  assert.equal(board.getIntegration('t2').run.phase, 'queued_wip');

  const stopRes = await board.ext.handleAction({ action: 'stop', taskId: 't2', payload: { toTodo: true } });
  assert.equal(stopRes, true);
  assert.equal(board.getCard('t2').status, 'todo');
  assert.equal(board.getIntegration('t2').run.phase, 'stopped');
  assert.equal(board.getIntegration('t2').run.active, false);

  releaseT1();
  await waitUntil(() => board.getCard('t1').status === 'done' && board.getIntegration('t1').run?.phase === 'done');
  assert.equal(await board.ext.reconcileTask('t2'), false);
  await new Promise(r => setTimeout(r, 30));

  assert.equal(board.getCard('t2').status, 'todo');
  assert.equal(board.getIntegration('t2').run.phase, 'stopped');
  assert.equal(board.getIntegration('t2').run.active, false);
  assert.deepEqual(executed, ['t1']);
  assert.equal(store.listExternalCwdLocks().length, 0);
});
