import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { createBoardExtension } from '../board-extension.js';
import { compileStagesToWorkflow } from '../pipeline-recipes.js';
import { parseVerdict } from '../session-driver.js';
import { runInputHash, validateTeamNext, validateWorkflow } from '../definitions.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

const clone = (value) => JSON.parse(JSON.stringify(value));

async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 8));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeTeam(overrides = {}) {
  return validateTeamNext({
    name: 'T5 Team',
    policy: { mode: 'project-edit' },
    coordinatorMode: 'none',
    coordinator: {
      name: 'lead',
      title: 'lead',
      provider: 'test',
      model: 'm1',
      prompt: 'Coordinate task.',
      tools: ['read', 'glob', 'grep'],
    },
    roles: [
      {
        name: 'analyst',
        title: 'analyst',
        provider: 'test',
        model: 'm1',
        prompt: 'Analyze task.',
        tools: ['read', 'glob', 'grep'],
      },
      {
        name: 'developer',
        title: 'developer',
        provider: 'test',
        model: 'm1',
        prompt: 'Implement task.',
        tools: ['read', 'glob', 'grep', 'write', 'edit'],
      },
      {
        name: 'reviewer',
        title: 'reviewer',
        provider: 'test',
        model: 'm1',
        prompt: 'Review task.',
        tools: ['read', 'glob', 'grep'],
      },
    ],
    limits: {
      maxSteps: 60,
      timeoutSeconds: 30,
      maxMessages: 20,
      maxParallel: 3,
      maxAttempts: 1,
      maxTokens: 4096,
      maxTotalTokens: 50000,
    },
    ...overrides,
  });
}

function makeSimpleWorkflow(name = 'T5 Simple Flow') {
  return validateWorkflow({
    name,
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'work', type: 'role', label: 'Work', x: 180, y: 0, config: { role: 'developer', prompt: 'Do work' } },
      { id: 'end', type: 'end', label: 'End', x: 360, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'work', when: 'always' },
      { id: 'e2', source: 'work', target: 'end', when: 'always' },
    ],
  });
}

function makeBoardHarness(t, { cwd, teams = [], workflows = [], roleRunner } = {}) {
  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();
  const deletedListeners = new Set();

  const { store, service, ctx } = createUnifiedService(t, {
    teams,
    workflows,
    roleRunner,
    defaultCwd: cwd,
  });

  const emitStatus = (taskId, from, to) => {
    for (const cb of statusListeners) cb({ taskId, from, to });
  };
  const emitSettled = (taskId, status) => {
    for (const cb of settledListeners) cb({ taskId, status });
  };

  const taskBoard = {
    async apply(_reqId, action) {
      if (action.kind === 'record-external-outcome') {
        const cur = tasks.get(action.taskId);
        if (!cur) throw new Error(`Unknown task ${action.taskId}`);
        const prev = cur.status;
        const nextStatus = action.result === 'succeeded' ? 'done' : 'failed';
        cur.status = nextStatus;
        cur.updatedAt = Date.now();
        if (prev !== nextStatus) emitStatus(cur.id, prev, nextStatus);
        emitSettled(cur.id, nextStatus);
      }
      return { tasks: [...tasks.values()] };
    },
  };

  const host = {
    tasks: {
      list: () => [...tasks.values()].map(clone),
      get: (id) => (tasks.has(id) ? clone(tasks.get(id)) : null),
      async setStatus(id, status) {
        const cur = tasks.get(id);
        if (!cur) return;
        const prev = cur.status;
        cur.status = status;
        cur.updatedAt = Date.now();
        if (prev !== status) emitStatus(id, prev, status);
      },
    },
    integration: {
      read: (id) => (integrations.has(id) ? clone(integrations.get(id)) : {}),
      write: (id, data) => {
        integrations.set(id, clone(data));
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
    publish() {},
  };

  const ext = createBoardExtension({ ctx, service, taskBoard, roleRunner });
  t.after(() => ext.stop());

  return {
    ext,
    host,
    store,
    service,
    addCard(task, integration = {}) {
      tasks.set(task.id, clone({ status: 'backlog', createdAt: Date.now(), updatedAt: Date.now(), ...task }));
      integrations.set(task.id, clone(integration));
    },
    moveCard(taskId, status) {
      const cur = tasks.get(taskId);
      if (!cur) throw new Error(`Unknown card ${taskId}`);
      const prev = cur.status;
      cur.status = status;
      cur.updatedAt = Date.now();
      if (prev !== status) emitStatus(taskId, prev, status);
    },
    getCard: (id) => (tasks.has(id) ? clone(tasks.get(id)) : null),
    getExt: (id) => (integrations.has(id) ? clone(integrations.get(id)) : null),
  };
}

async function createSessionDriverHarness(t, { cwd, onTurn } = {}) {
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => clone(persisted),
      set: async (next) => { persisted = clone(next); },
    },
  });

  const liveAgents = new Map();
  const sessionEvents = new Map();
  const sessionTokenUsage = new Map();
  const projectionRegistrations = [];
  const registeredTools = new Map();
  const globalHooks = new Map();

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

  function addSessionTokens(sessionId, tokens) {
    const prev = sessionTokenUsage.get(sessionId) ?? 0;
    sessionTokenUsage.set(sessionId, prev + Math.max(0, Number(tokens) || 0));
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
        select: (val) => { selection = clone(val); },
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
    const text = (msg?.content ?? []).map((b) => b.text).join('\n');
    const turnIdx = (sessionEvents.get(agent.session.id) ?? []).filter((e) => e.type === 'turn/start').length + 1;
    agent.status = 'running';
    pushSessionEvent(agent.session, 'turn/start', {});
    pushSessionEvent(agent.session, 'request/header', { header: { config: agent.model.current() } });
    agent.ctx.emit('agent/status', { agent, status: 'running' });
    try {
      const outcome = await onTurn({
        agent,
        sessionId: agent.session.id,
        text,
        turnIdx,
        registeredTools,
        addTokens: (n) => addSessionTokens(agent.session.id, n),
        pushEvent: (type, data) => pushSessionEvent(agent.session, type, data),
      });
      if (outcome?.tokens) addSessionTokens(agent.session.id, outcome.tokens);
      if (outcome?.text) {
        pushSessionEvent(agent.session, 'assistant/message', {
          message: { role: 'assistant', content: [{ type: 'text', text: outcome.text }] },
        });
      }
      pushSessionEvent(agent.session, 'turn/end', {
        reason: outcome?.error ? { kind: 'error', message: outcome.error } : { kind: 'completed' },
      });
    } catch (err) {
      pushSessionEvent(agent.session, 'turn/end', { reason: { kind: 'error', message: String(err?.message ?? err) } });
    } finally {
      agent.status = 'idle';
      agent.ctx.emit('agent/status', { agent, status: 'idle' });
    }
  }

  const ctx = {
    on(name, fn) {
      if (!globalHooks.has(name)) globalHooks.set(name, new Set());
      globalHooks.get(name).add(fn);
      return () => globalHooks.get(name).delete(fn);
    },
    get(name) {
      if (name === 'permissionPresets') return { names: ['read-only', 'workspace-write', 'danger-full-access'], set() {} };
      if (name === 'sessionController') {
        return {
          async create({ sessionId, cwd: createCwd, agentPreset }) {
            const agent = makeAgent({ sessionId, cwd: createCwd ?? cwd, agentPreset });
            for (const fn of globalHooks.get('agent/created') ?? []) await fn({ agent });
            return { sessionId, agentPreset };
          },
          async resolveAgent(sessionId) {
            const agent = liveAgents.get(sessionId);
            return agent ? { agent } : { error: { message: 'not found' } };
          },
          async rename({ title }) { return { title, seq: 1 }; },
          async prompt(req, signal) {
            signal.throwIfAborted();
            const agent = liveAgents.get(req.sessionId);
            assert.ok(agent, `Missing agent ${req.sessionId}`);
            void runSimulatedTurn(agent, { content: req.content });
            return { accepted: true };
          },
        };
      }
      return undefined;
    },
    agents: {
      get: (id) => liveAgents.get(id),
      create: async (opts) => {
        const agent = makeAgent({ sessionId: opts.sessionId, cwd: opts.meta?.cwd ?? cwd, agentPreset: opts.meta?.agentPreset });
        return { agent, dispose: () => agent.dispose() };
      },
    },
    agentPresets: { composedPreset: () => undefined, mount: async () => {}, list: async () => [] },
    tools: {
      register(definition, opts = {}) {
        registeredTools.set(definition.name, { definition, opts });
        return () => registeredTools.delete(definition.name);
      },
      schemas: () => [...registeredTools.values()].map((v) => v.definition),
    },
    sessionProjections: {
      async register({ key, init, apply }) {
        const reg = { key, init, apply, states: new Map() };
        projectionRegistrations.push(reg);
        return {
          stateOf: (session) => reg.states.get(session.id) ?? init(),
          dispose: async () => {},
        };
      },
      stateOf(session, key) {
        if (key === 'tokenUsage') {
          return { totalTokens: sessionTokenUsage.get(session.id) ?? 0 };
        }
        const reg = projectionRegistrations.find((r) => r.key === key);
        return reg ? (reg.states.get(session.id) ?? reg.init()) : undefined;
      },
    },
    workingDirectory: {
      defaultDirectory: cwd,
      ensure: async (agent) => agent.cwd ?? cwd,
    },
    llm: {
      listProviders: () => [{ id: 'test', name: 'Test' }],
      listModels: async () => [{ id: 'm1', name: 'M1' }],
      resolveModelInfo: async () => ({ reasoning: null }),
      resolveCallConfig: async (v) => v,
    },
    logger: { warn() {}, error() {}, info() {} },
  };

  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();
  if (service.sessionDriver) service.sessionDriver.pollIntervalMs = 5;
  t.after(() => service.close());

  return { store, service, ctx };
}

test('T5-1 (P1): archived item remains cleanly restorable after delete_team and delete_workflow', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t5-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { store, service } = createUnifiedService(t, { defaultCwd: dir });
  const tDraft = await service.operate('save_draft', { expectedRevision: 0, team: makeTeam() }, 'user');
  const tRev = await service.operate('publish', { id: tDraft.id, expectedRevision: tDraft.revision }, 'user');
  const wDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: makeSimpleWorkflow() }, 'user');
  const wRev = await service.operate('publish_workflow', { id: wDraft.id, expectedRevision: wDraft.revision }, 'user');

  const item = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Archive safety',
      description: 'Check restore after team/workflow deletion',
      criteria: 'ok',
      cwd: dir,
      teamRevisionId: tRev.id,
      workflowRevisionId: wRev.id,
      context: { text: '', files: [] },
    },
  }, 'user');
  await store._write((state) => {
    state.tables.items[item.id].status = 'done';
    return state.tables.items[item.id];
  });
  const archived = await service.operate('archive_item', {
    id: item.id,
    expectedRevision: store.get('items', item.id).revision,
  }, 'user');

  // Also test partial workflow-only deletion restore, then full team+workflow deletion
  const wDraft2 = await service.operate('save_workflow', { expectedRevision: 0, workflow: makeSimpleWorkflow('Wf Partial') }, 'user');
  const wRev2 = await service.operate('publish_workflow', { id: wDraft2.id, expectedRevision: wDraft2.revision }, 'user');
  const itemPartial = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Archive partial',
      description: 'Only workflow deleted',
      criteria: 'ok',
      cwd: dir,
      teamRevisionId: tRev.id,
      workflowRevisionId: wRev2.id,
      context: { text: '', files: [] },
    },
  }, 'user');
  await store._write((state) => {
    state.tables.items[itemPartial.id].status = 'done';
    return state.tables.items[itemPartial.id];
  });
  const archPartial = await service.operate('archive_item', {
    id: itemPartial.id,
    expectedRevision: store.get('items', itemPartial.id).revision,
  }, 'user');
  await service.operate('delete_workflow', { id: wDraft2.id, expectedRevision: wDraft2.revision }, 'user');
  const restoredPartial = await service.operate('restore_item', { id: archPartial.id, expectedRevision: archPartial.revision }, 'user');
  assert.equal(restoredPartial.teamRevisionId, tRev.id);
  assert.equal(restoredPartial.workflowRevisionId, undefined);
  assert.equal(restoredPartial.status, 'done');

  // Re-archive partial so team can be deleted cleanly, then delete both team & workflow
  const archPartial2 = await service.operate('archive_item', { id: restoredPartial.id, expectedRevision: restoredPartial.revision }, 'user');
  await service.operate('delete_team', { id: tDraft.id, expectedRevision: store.get('teamDrafts', tDraft.id).revision }, 'user');
  await service.operate('delete_workflow', { id: wDraft.id, expectedRevision: store.get('workflowDrafts', wDraft.id).revision }, 'user');

  const restored = await service.operate('restore_item', { id: archived.id, expectedRevision: archived.revision }, 'user');
  assert.equal(restored.archivedAt, undefined);
  assert.equal(restored.teamRevisionId, null);
  assert.equal(restored.workflowRevisionId, undefined);
  assert.equal(restored.status, 'backlog');
  assert.equal(store.get('items', restored.id).status, 'backlog');
  assert.ok(archPartial2.archivedAt);
});

test('T5-2 (P1): rework hitting CWD_WRITE_CONFLICT leaves WorkItem unmutated and auto-wakes external card once blocker clears', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t5-rework-cwd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let releaseA;
  const blockerA = new Promise((res) => { releaseA = res; });
  let bStarts = 0;
  let lastBInstructions = '';

  const wf = compileStagesToWorkflow({ id: 'wf-rw', name: 'RW' }, [
    { id: 's1', title: 'S1', role: 'developer', prompt: 'Work', gate: 'none' },
  ]);
  const h = makeBoardHarness(t, {
    cwd: dir,
    teams: [{ id: 'team-r1', team: makeTeam() }],
    workflows: [{ id: 'wf-rw-r1', workflow: wf }],
    roleRunner: async ({ item }) => {
      if (item.title === 'Card A') await blockerA;
      if (item.title === 'Card B') {
        bStarts += 1;
        lastBInstructions = item.reworkInstructions || '';
      }
      return {
        text: 'VERDICT: PASS\nok',
        usedTokens: 10,
        submittedResult: { pass: true, summary: 'ok', changedFiles: [], testsRun: [], artifacts: [] },
      };
    },
  });
  await h.ext.start(h.host);

  // 1) Run Card B to waiting_review first
  h.addCard({ id: 'card-b', title: 'Card B', status: 'backlog' }, {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-rw-r1',
    policy: 'review',
    autoStartOnTodo: true,
    cwd: dir,
  });
  h.moveCard('card-b', 'todo');
  await waitUntil(() => h.getExt('card-b')?.run?.phase === 'waiting_review');
  const cardBItemBefore = h.store.list('items').find((i) => i.externalTaskId === 'card-b');
  assert.equal(bStarts, 1);

  // Also prepare an embedded Studio WorkItem in 'review' in the same dir
  let emb = await h.service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Embedded Review Item',
      description: 'Check rework guard',
      criteria: 'ok',
      cwd: dir,
      teamRevisionId: 'team-r1',
      workflowRevisionId: 'wf-rw-r1',
      context: { text: '', files: [] },
    },
  }, 'user');
  const embRun = await h.service.operate('start_item', { id: emb.id, expectedRevision: emb.revision }, 'user');
  await h.service.waitFor(embRun.id, AbortSignal.timeout(3000));
  emb = h.store.get('items', emb.id);
  assert.equal(emb.status, 'review');

  // 2) Start Card A in the same CWD so Card A holds the CWD write lock
  h.addCard({ id: 'card-a', title: 'Card A', status: 'backlog' }, {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-rw-r1',
    policy: 'auto',
    autoStartOnTodo: true,
    cwd: dir,
  });
  h.moveCard('card-a', 'todo');
  await waitUntil(() => h.store.list('items').some((i) => i.externalTaskId === 'card-a' && i.activeRunId));

  // 3a) Direct embedded rework_item must reject CWD_WRITE_CONFLICT BEFORE mutating WorkItem
  await assert.rejects(
    h.service.operate('rework_item', { id: emb.id, expectedRevision: emb.revision, instructions: 'Fix embedded' }, 'user'),
    /CWD_WRITE_CONFLICT/,
  );
  const embAfterReject = h.store.get('items', emb.id);
  assert.equal(embAfterReject.status, 'review');
  assert.equal(embAfterReject.reworkCount ?? 0, 0);
  assert.equal(embAfterReject.reworkInstructions, undefined);
  assert.equal(embAfterReject.revision, emb.revision);

  // 3b) External board rework hitting CWD_WRITE_CONFLICT must NOT mutate WorkItem prematurely,
  //     must enter non-stranding queued_wip/cwd_conflict state, and must auto-wake once Card A finishes.
  const reworkOk = await h.ext.handleAction({
    action: 'rework',
    taskId: 'card-b',
    payload: { instructions: 'Fix edge case' },
  });
  assert.equal(reworkOk, false);
  const extB = h.getExt('card-b');
  assert.equal(extB.run.wipKind, 'cwd_conflict');
  assert.equal(extB.run.phase, 'queued_wip');
  assert.equal(extB.run.reviewPending, false);
  const cardBItemDuringLock = h.store.get('items', cardBItemBefore.id);
  assert.equal(cardBItemDuringLock.status, cardBItemBefore.status);
  assert.equal(cardBItemDuringLock.reworkCount ?? 0, cardBItemBefore.reworkCount ?? 0);
  assert.equal(cardBItemDuringLock.reworkInstructions, undefined);

  releaseA();
  await waitUntil(() => h.getCard('card-a')?.status === 'done');
  await waitUntil(() => bStarts === 2 && h.getExt('card-b')?.run?.phase === 'waiting_review', 4000);
  assert.equal(bStarts, 2, 'Deferred rework must auto-start once CWD write lock clears');
  assert.equal(lastBInstructions, 'Fix edge case');
});

test('T5-3 (P1): built client ItemEditor.saveAndStartItem sends post-move revision to start_item when initial column has autoStart=false', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t5-client-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const kanbanTeam = makeTeam({
    name: 'Kanban Triage Team',
    kanbanColumns: [
      { id: 'triage', title: 'Triage', role: 'developer', prompt: 'Triage', autoStart: false, autoAdvance: false },
      { id: 'dev', title: 'Dev', role: 'developer', prompt: 'Dev', autoStart: true, autoAdvance: false },
    ],
  });
  const { store, service } = createUnifiedService(t, {
    defaultCwd: dir,
    teams: [{ id: 'team-k-r1', draftId: 'team-k', revision: 1, team: kanbanTeam }],
    roleRunner: async () => ({ text: 'Kanban stage done', usedTokens: 15 }),
  });

  const rpcCalls = [];
  const shipped = readFileSync(new URL('../lib/client-next.js', import.meta.url), 'utf8');
  let descriptor;
  const storage = new Map();
  const timers = new Set();
  const intervals = new Set();
  const sandbox = {
    window: {
      __ModuleLoader__: { load(val) { descriptor = val; } },
      localStorage: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      querySelectorAll: () => [],
      querySelector: () => null,
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
    },
    EventSource: class { close() {} },
    fetch: async (_url, opts) => {
      const { action, input } = JSON.parse(opts.body);
      rpcCalls.push({ action, input: clone(input) });
      try {
        const value = await service.operate(action, input, 'user');
        return { ok: true, status: 200, async json() { return { ok: true, value }; } };
      } catch (err) {
        return { ok: false, status: 400, async json() { return { ok: false, error: err.message }; } };
      }
    },
    setTimeout: (fn, ms, ...args) => {
      const id = setTimeout(fn, ms, ...args);
      id.unref?.();
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
      clearTimeout(id);
    },
    setInterval: (fn, ms, ...args) => {
      const id = setInterval(fn, ms, ...args);
      id.unref?.();
      intervals.add(id);
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
      clearInterval(id);
    },
    AbortController,
    URL,
  };
  t.after(() => {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  });
  vm.runInNewContext(shipped, sandbox);

  // Hooked React runtime to mount the real App + ItemEditor from lib/client-next.js
  const componentHooks = new Map();
  let activeCompKey = 'root';
  let hookCursor = 0;
  let idSeq = 0;
  const pendingEffects = [];
  const cleanupEffects = new Map();
  let rootTree = null;
  let rootComponent = null;

  function renderTree(node, keyPath = '0') {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map((c, idx) => renderTree(c, `${keyPath}.${idx}`));
    if (typeof node.type === 'function') {
      const compKey = `${keyPath}:${node.type.name || 'anon'}`;
      if (!componentHooks.has(compKey)) componentHooks.set(compKey, []);
      activeCompKey = compKey;
      hookCursor = 0;
      const out = node.type(node.props);
      return renderTree(out, compKey);
    }
    const nextChildren = (node.children ?? []).map((c, idx) => renderTree(c, `${keyPath}.c${idx}`));
    return { ...node, children: nextChildren };
  }

  function rerender() {
    if (!rootComponent) return;
    rootTree = renderTree({ type: rootComponent, props: {}, children: [] }, 'App');
    const batch = pendingEffects.splice(0, pendingEffects.length);
    for (const eff of batch) {
      const prev = cleanupEffects.get(eff.key);
      if (typeof prev === 'function') prev();
      const cleanup = eff.fn();
      if (typeof cleanup === 'function') cleanupEffects.set(eff.key, cleanup);
    }
  }
  t.after(() => {
    for (const cleanup of cleanupEffects.values()) {
      try { cleanup(); } catch {}
    }
  });

  const React = {
    Fragment: 'fragment',
    createElement(type, props, ...children) {
      const nextProps = { ...(props ?? {}) };
      if (children.length === 1) nextProps.children = children[0];
      else if (children.length > 1) nextProps.children = children;
      return { type, props: nextProps, children };
    },
    useId: () => `id-${++idSeq}`,
    useState(initial) {
      const key = activeCompKey;
      const idx = hookCursor++;
      const list = componentHooks.get(key);
      if (!(idx in list)) list[idx] = typeof initial === 'function' ? initial() : initial;
      const setState = (next) => {
        const cur = list[idx];
        const resolved = typeof next === 'function' ? next(cur) : next;
        if (!Object.is(cur, resolved)) {
          list[idx] = resolved;
          rerender();
        }
      };
      return [list[idx], setState];
    },
    useRef(initial) {
      const key = activeCompKey;
      const idx = hookCursor++;
      const list = componentHooks.get(key);
      if (!(idx in list)) list[idx] = { current: initial };
      return list[idx];
    },
    useEffect(fn, deps) {
      const key = activeCompKey;
      const idx = hookCursor++;
      const list = componentHooks.get(key);
      const prev = list[idx];
      const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        list[idx] = { deps };
        pendingEffects.push({ key: `${key}#${idx}`, fn });
      }
    },
    useSyncExternalStore(_sub, getSnap) {
      return getSnap();
    },
  };

  const slots = new Map();
  let localeStrings = {};
  const plugin = descriptor.factory((id) => (id === 'react' ? React : null));
  plugin.apply({
    effect(fn) { fn(); },
    locale: {
      register(_ns, lang, map) { if (lang === 'en') localeStrings = { ...localeStrings, ...map }; },
      bind: () => (k) => localeStrings[k] ?? k,
      subscribe: () => () => {},
      getSnapshot: () => 'en',
    },
    slots: {
      inject(_slot, fn) { fn(); },
      register(def, comp) { slots.set(def.name, comp); return () => {}; },
    },
  });

  rootComponent = slots.get('main');
  rerender();
  const findAll = (n, pred) => {
    if (!n || typeof n !== 'object') return [];
    if (Array.isArray(n)) return n.flatMap((c) => findAll(c, pred));
    const hits = pred(n) ? [n] : [];
    for (const c of n.children ?? []) hits.push(...findAll(c, pred));
    return hits;
  };
  await waitUntil(() => findAll(rootTree, (n) => n.type === 'button' && n.children?.includes('New task')).length > 0);

  // Open ItemEditor via the "New task" button on the board
  const newBtn = findAll(rootTree, (n) => n.type === 'button' && n.children?.includes('New task'))[0];
  newBtn.props.onClick();
  await waitUntil(() => findAll(rootTree, (n) => n.props?.['data-save-and-start-item'] === 'true').length > 0);

  // Fill title, description, criteria, select team, then select non-autoStart initial column col:triage
  const inputs = findAll(rootTree, (n) => n.type === 'input' && typeof n.props?.onChange === 'function' && !n.props?.type);
  const textareas = findAll(rootTree, (n) => n.type === 'textarea' && typeof n.props?.onChange === 'function');
  const teamSelect = findAll(rootTree, (n) => n.type === 'select' && findAll(n, (o) => o.props?.value === 'team-k-r1').length > 0)[0];
  assert.ok(teamSelect, 'Expected team revision selector in ItemEditor');

  inputs[0].props.onChange({ target: { value: 'Kanban Save+Start Card' } });
  textareas[0].props.onChange({ target: { value: 'Move to non-autostart column then start' } });
  textareas[1].props.onChange({ target: { value: 'No STALE_REVISION' } });
  teamSelect.props.onChange({ target: { value: 'team-k-r1' } });

  const initialColSelect = findAll(rootTree, (n) => n.type === 'select' && n.props?.['data-item-initial-column'] === 'true')[0];
  assert.ok(initialColSelect, 'Expected initial Kanban column selector');
  initialColSelect.props.onChange({ target: { value: 'col:triage' } });

  const saveAndStartBtn = findAll(rootTree, (n) => n.props?.['data-save-and-start-item'] === 'true')[0];
  assert.equal(Boolean(saveAndStartBtn.props.disabled), false);
  await saveAndStartBtn.props.onClick();

  const saveCall = rpcCalls.find((c) => c.action === 'save_item');
  const moveCall = rpcCalls.find((c) => c.action === 'move_item');
  const startCall = rpcCalls.find((c) => c.action === 'start_item');
  assert.ok(saveCall && moveCall && startCall, 'Expected save_item -> move_item -> start_item sequence');
  assert.equal(moveCall.input.status, 'col:triage');
  assert.equal(moveCall.input.expectedRevision, 1);
  assert.equal(startCall.input.expectedRevision, 2, 'start_item must receive post-move revision 2');

  const items = store.list('items');
  assert.equal(items.length, 1);
  await waitUntil(() => store.getRun(items[0].history.at(-1))?.status === 'succeeded');
  assert.equal(store.get('items', items[0].id).status, 'col:triage');
});

test('T5-4 (P1): maxTotalTokens caps parallel stages, studio_consult_teammate, and preserves failed-turn spend', async (t) => {
  // 4a: Parallel stage (2 roles x 700 tokens, maxTotalTokens=1000) must settle budget_exceeded
  const dirA = mkdtempSync(path.join(os.tmpdir(), 'dsh-t5-budget-a-'));
  t.after(() => rmSync(dirA, { recursive: true, force: true }));
  const hA = await createSessionDriverHarness(t, {
    cwd: dirA,
    onTurn: async ({ addTokens }) => {
      addTokens(700);
      await new Promise((r) => setTimeout(r, 25));
      return { text: 'Parallel part complete' };
    },
  });
  const parallelTeam = makeTeam({ limits: { maxSteps: 60, timeoutSeconds: 30, maxMessages: 20, maxParallel: 3, maxAttempts: 1, maxTokens: 4096, maxTotalTokens: 1000 } });
  const tdA = await hA.store.saveTeam({ expectedRevision: 0, team: parallelTeam });
  const trA = await hA.store.publishTeam({ id: tdA.id, expectedRevision: tdA.revision });
  const parallelWf = compileStagesToWorkflow({ id: 'wf-par', name: 'Parallel Budget' }, [
    { id: 'par', title: 'Parallel', mode: 'parallel', roles: ['analyst', 'developer'], gate: 'none', prompt: 'Work in parallel' },
  ]);
  const wdA = await hA.store.saveWorkflow({ expectedRevision: 0, workflow: parallelWf });
  const wrA = await hA.store.publishWorkflow({ id: wdA.id, expectedRevision: wdA.revision });
  const itemA = await hA.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Parallel budget', description: 'Check parallel budget', criteria: 'ok', cwd: dirA, teamRevisionId: trA.id, workflowRevisionId: wrA.id, context: { text: '', files: [] } },
  }, 'user');
  const runA = await hA.service.operate('start_item', { id: itemA.id, expectedRevision: itemA.revision }, 'user');
  const settledA = await hA.service.waitFor(runA.id, AbortSignal.timeout(4000));
  assert.equal(settledA.status, 'budget_exceeded', `Expected parallel run to settle budget_exceeded, got ${settledA.status} (${settledA.budget?.totalTokens})`);

  // 4b: consultTeammate burning 5000 tokens under maxTotalTokens=1000 must count toward run.budget and trigger budget_exceeded
  const dirB = mkdtempSync(path.join(os.tmpdir(), 'dsh-t5-budget-b-'));
  t.after(() => rmSync(dirB, { recursive: true, force: true }));
  const hB = await createSessionDriverHarness(t, {
    cwd: dirB,
    onTurn: async ({ agent, text, registeredTools, addTokens }) => {
      if (text.includes('консультацией')) {
        addTokens(5000);
        return { text: 'Consult answer' };
      }
      addTokens(200);
      const consultTool = registeredTools.get('studio_consult_teammate');
      assert.ok(consultTool, 'studio_consult_teammate tool must be registered');
      await consultTool.definition.execute({ targetRole: 'reviewer', question: 'Check plan?' }, { agent });
      return { text: 'Done after consult' };
    },
  });
  const tdB = await hB.store.saveTeam({ expectedRevision: 0, team: parallelTeam });
  const trB = await hB.store.publishTeam({ id: tdB.id, expectedRevision: tdB.revision });
  const wdB = await hB.store.saveWorkflow({ expectedRevision: 0, workflow: makeSimpleWorkflow('Consult Budget') });
  const wrB = await hB.store.publishWorkflow({ id: wdB.id, expectedRevision: wdB.revision });
  const itemB = await hB.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Consult budget', description: 'Check consult budget', criteria: 'ok', cwd: dirB, teamRevisionId: trB.id, workflowRevisionId: wrB.id, context: { text: '', files: [] } },
  }, 'user');
  const runB = await hB.service.operate('start_item', { id: itemB.id, expectedRevision: itemB.revision }, 'user');
  const settledB = await hB.service.waitFor(runB.id, AbortSignal.timeout(4000));
  assert.equal(settledB.status, 'budget_exceeded');
  assert.ok((settledB.budget?.totalTokens ?? 0) >= 5000);

  // 4c: Failed turn consuming 800 tokens before turn/end error must persist run.budget.totalTokens === 800
  const dirC = mkdtempSync(path.join(os.tmpdir(), 'dsh-t5-budget-c-'));
  t.after(() => rmSync(dirC, { recursive: true, force: true }));
  const hC = await createSessionDriverHarness(t, {
    cwd: dirC,
    onTurn: async ({ addTokens }) => {
      addTokens(800);
      return { error: 'TURN_BOOM' };
    },
  });
  const tdC = await hC.store.saveTeam({ expectedRevision: 0, team: parallelTeam });
  const trC = await hC.store.publishTeam({ id: tdC.id, expectedRevision: tdC.revision });
  const wdC = await hC.store.saveWorkflow({ expectedRevision: 0, workflow: makeSimpleWorkflow('Fail Budget') });
  const wrC = await hC.store.publishWorkflow({ id: wdC.id, expectedRevision: wdC.revision });
  const itemC = await hC.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Fail budget', description: 'Check failed turn spend', criteria: 'ok', cwd: dirC, teamRevisionId: trC.id, workflowRevisionId: wrC.id, context: { text: '', files: [] } },
  }, 'user');
  const runC = await hC.service.operate('start_item', { id: itemC.id, expectedRevision: itemC.revision }, 'user');
  const settledC = await hC.service.waitFor(runC.id, AbortSignal.timeout(4000));
  assert.equal(settledC.status, 'failed');
  assert.equal(settledC.budget?.totalTokens, 800);
});

test('T5-5 (P2): parseVerdict ignores VERDICT lines inside non-JSON fenced code blocks and inspects submittedResult.summary', () => {
  const fencedPlain = parseVerdict(
    'VERDICT: REWORK\nExample of passing output:\n```\nVERDICT: PASS\n```',
    null,
    { requireExplicit: true },
  );
  assert.equal(fencedPlain.pass, false);
  assert.equal(fencedPlain.explicit, true);
  assert.equal(fencedPlain.source, 'directive');

  const fencedTagged = parseVerdict(
    'VERDICT: REWORK\n```markdown\nVERDICT: PASS\n```',
    null,
    { requireExplicit: true },
  );
  assert.equal(fencedTagged.pass, false);
  assert.equal(fencedTagged.explicit, true);

  const fencedJson = parseVerdict(
    'VERDICT: PASS\n```json\n{"pass": false, "reason": "json wins"}\n```',
    null,
    { requireExplicit: true },
  );
  assert.equal(fencedJson.pass, false);
  assert.equal(fencedJson.source, 'json');

  const summaryRework = parseVerdict('', { summary: 'Review notes\nVERDICT: REWORK' }, { requireExplicit: true });
  assert.equal(summaryRework.pass, false);
  assert.equal(summaryRework.explicit, true);
  assert.equal(summaryRework.verdictMissing, false);

  const summaryPass = parseVerdict('', { summary: 'All checks passed\nVERDICT: PASS' }, { requireExplicit: true });
  assert.equal(summaryPass.pass, true);
  assert.equal(summaryPass.explicit, true);
});

test('T5-6 (Gap): git.enabled card queued by maxConcurrentTasks provisions valid worktree on drainWipQueue without -2 branch or stale manifest', async (t) => {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t5-git-wip-'));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  await mkdir(path.join(repoDir, 'src'), { recursive: true });
  await writeFile(path.join(repoDir, 'src', 'index.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });

  let releaseCard1;
  let notifyCard1;
  const card1Started = new Promise((res) => { notifyCard1 = res; });
  const observedCwds = new Map();

  const team = makeTeam({
    limits: { maxSteps: 60, timeoutSeconds: 30, maxMessages: 20, maxParallel: 2, maxAttempts: 1, maxTokens: 4096, maxTotalTokens: 50000, maxConcurrentTasks: 1 },
  });
  const wf = makeSimpleWorkflow('Git WIP Flow');
  const { store, service } = createUnifiedService(t, {
    defaultCwd: repoDir,
    teams: [{ id: 'team-gw-r1', draftId: 'team-gw', revision: 1, team }],
    workflows: [{ id: 'wf-gw-r1', draftId: 'wf-gw', revision: 1, workflow: wf }],
    roleRunner: async ({ item, cwd }) => {
      observedCwds.set(item.title, cwd);
      if (item.title === 'Card Alpha') {
        notifyCard1();
        await new Promise((res) => { releaseCard1 = res; });
      }
      return { text: `Done in ${cwd}`, usedTokens: 20 };
    },
  });

  const c1 = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Card Alpha',
      description: 'First git card',
      criteria: 'ok',
      cwd: repoDir,
      teamRevisionId: 'team-gw-r1',
      workflowRevisionId: 'wf-gw-r1',
      git: { enabled: true, repoRoot: repoDir, baseRef: 'main', cleanupOnDone: false },
      context: { text: 'Card 1 context', files: [] },
    },
  }, 'user');
  const c2 = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Card Beta',
      description: 'Second git card queued behind Card Alpha',
      criteria: 'ok',
      cwd: repoDir,
      teamRevisionId: 'team-gw-r1',
      workflowRevisionId: 'wf-gw-r1',
      git: { enabled: true, repoRoot: repoDir, baseRef: 'main', cleanupOnDone: false },
      context: { text: 'Card 2 context', files: [] },
    },
  }, 'user');

  const r1Initial = await service.operate('start_item', { id: c1.id, expectedRevision: c1.revision }, 'user');
  await card1Started;

  const r2Queued = await service.operate('start_item', { id: c2.id, expectedRevision: c2.revision }, 'user');
  assert.ok(r2Queued.wipWait, 'Card Beta must enter wipWait while Card Alpha holds maxConcurrentTasks=1');
  assert.equal(r2Queued.git, undefined, 'Queued run must not keep a deleted pre-queue worktree');

  releaseCard1();
  const r1Settled = await service.waitFor(r1Initial.id, AbortSignal.timeout(5000));
  assert.equal(r1Settled.status, 'succeeded');

  const r2Settled = await service.waitFor(r2Queued.id, AbortSignal.timeout(5000));
  assert.equal(r2Settled.status, 'succeeded');

  const item2After = store.get('items', c2.id);
  const wt2 = item2After.worktreeState;
  assert.ok(wt2?.worktreePath && existsSync(wt2.worktreePath), 'Promoted Card Beta worktree must exist on disk');
  assert.equal(/-2$/.test(wt2.branch), false, `Expected clean branch without -2 suffix, got ${wt2.branch}`);
  assert.equal(r2Settled.git?.worktreePath, wt2.worktreePath);
  assert.equal(r2Settled.snapshot.contextManifest.projectRoot, wt2.worktreePath);
  assert.equal(r2Settled.inputHash, runInputHash(r2Settled.snapshot, r2Settled.lineage));
  assert.equal(observedCwds.get('Card Beta'), wt2.worktreePath);
});
