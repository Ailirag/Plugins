import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  KANBAN_RESERVED_COLUMN_IDS,
  validateTeamNext,
  validateWorkflow,
} from '../definitions.js';
import {
  compileStagesToWorkflow,
  extractStagesFromWorkflow,
  inspectWorkflowStageCompatibility,
} from '../pipeline-recipes.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { SessionFirstDriver } from '../session-driver.js';
import { ensureCardWorktree } from '../git-worktree.js';
import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { createBoardSeats } from '../client-board-seats.js';
import { createPipelineEditor } from '../client-pipeline-editor.js';
import { apply as applyPlugin } from '../index-next.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

const clone = value => JSON.parse(JSON.stringify(value));
const allNodes = node => {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flat(Infinity).flatMap(allNodes);
  return [node, ...(node.children ?? []).flat(Infinity).flatMap(allNodes)];
};

async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function initGitRepo(dir) {
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, env, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, env, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: dir, env, stdio: 'pipe' });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: dir, env, stdio: 'pipe' });
}

function createMiniReact() {
  const roots = [];
  let activeFiber = null;
  let hookCursor = 0;

  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
  });

  function renderTree(vnode, parentFiber) {
    if (!vnode || typeof vnode !== 'object') return vnode;
    if (typeof vnode.type === 'function' && vnode.type.prototype?.isReactComponent) {
      const childOut = vnode.props?.children ?? vnode.children;
      if (Array.isArray(childOut)) return childOut.map(c => renderTree(c, parentFiber));
      return renderTree(childOut, parentFiber);
    }
    if (typeof vnode.type === 'function') {
      const key = vnode.props?.key ?? vnode.type.name ?? 'anon';
      const fiberKey = `${parentFiber.path}/${vnode.type.name || 'fn'}:${String(key)}`;
      let fiber = parentFiber.childMap.get(fiberKey);
      if (!fiber) {
        fiber = { path: fiberKey, hooks: [], effects: [], childMap: new Map(), comp: vnode.type, props: null, tree: null };
        parentFiber.childMap.set(fiberKey, fiber);
      }
      fiber.props = { ...(vnode.props ?? {}), ...(vnode.children?.length ? { children: vnode.children } : {}) };
      const prevFiber = activeFiber;
      const prevCursor = hookCursor;
      activeFiber = fiber;
      hookCursor = 0;
      const rawOut = vnode.type(fiber.props);
      activeFiber = prevFiber;
      hookCursor = prevCursor;
      fiber.tree = renderTree(rawOut, fiber);
      return fiber.tree;
    }
    const renderedChildren = (vnode.children ?? []).map(c => renderTree(c, parentFiber));
    return { type: vnode.type, props: vnode.props ?? {}, children: renderedChildren };
  }

  function flushEffects(fiber) {
    for (const child of fiber.childMap.values()) flushEffects(child);
    for (const eff of fiber.effects) {
      if (eff.pending) {
        eff.pending = false;
        if (typeof eff.cleanup === 'function') {
          try { eff.cleanup(); } catch {}
          eff.cleanup = null;
        }
        const res = eff.fn();
        if (typeof res === 'function') eff.cleanup = res;
      }
    }
  }

  function unmountFiber(fiber) {
    for (const child of fiber.childMap.values()) unmountFiber(child);
    for (const eff of fiber.effects) {
      if (typeof eff.cleanup === 'function') {
        try { eff.cleanup(); } catch {}
        eff.cleanup = null;
      }
    }
    fiber.childMap.clear();
  }

  function depsChanged(prev, next) {
    if (!next) return true;
    if (!prev || prev.length !== next.length) return true;
    for (let i = 0; i < next.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  let idSeq = 0;
  const React = {
    Fragment: 'fragment',
    Component: class Component {
      constructor(props) { this.props = props; this.state = {}; }
      setState(patch) { this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) }; }
    },
    createElement: h,
    useId: () => `mr-${++idSeq}`,
    useState(initial) {
      const fiber = activeFiber;
      const idx = hookCursor++;
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (next) => {
        const val = typeof next === 'function' ? next(fiber.hooks[idx]) : next;
        if (!Object.is(val, fiber.hooks[idx])) {
          fiber.hooks[idx] = val;
          fiber.scheduleRoot?.();
        }
      };
      return [fiber.hooks[idx], setState];
    },
    useRef(initial) {
      const fiber = activeFiber;
      const idx = hookCursor++;
      if (!(idx in fiber.hooks)) fiber.hooks[idx] = { current: initial };
      return fiber.hooks[idx];
    },
    useEffect(fn, deps) {
      const fiber = activeFiber;
      const idx = hookCursor++;
      let eff = fiber.hooks[idx];
      if (!eff) {
        eff = { fn, deps: undefined, cleanup: null, pending: true };
        fiber.hooks[idx] = eff;
        fiber.effects.push(eff);
      } else if (depsChanged(eff.deps, deps)) {
        eff.fn = fn;
        eff.pending = true;
      }
      eff.deps = deps;
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, force] = React.useState(0);
      React.useEffect(() => subscribe(() => force(n => n + 1)), [subscribe]);
      return getSnapshot();
    },
  };
  React.Component.prototype.isReactComponent = true;

  function mount(Component, initialProps = {}) {
    const rootFiber = { path: 'root', hooks: [], effects: [], childMap: new Map(), scheduleRoot: null };
    let currentProps = initialProps;
    let latestTree = null;
    let unmounted = false;
    let rerenderQueued = false;

    const renderNow = () => {
      if (unmounted) return latestTree;
      const prevFiber = activeFiber;
      const prevCursor = hookCursor;
      rootFiber.scheduleRoot = schedule;
      latestTree = renderTree(h(Component, currentProps), rootFiber);
      activeFiber = prevFiber;
      hookCursor = prevCursor;
      flushEffects(rootFiber);
      return latestTree;
    };

    const attachAll = f => { f.scheduleRoot = schedule; for (const c of f.childMap.values()) attachAll(c); };

    const schedule = () => {
      if (unmounted || rerenderQueued) return;
      rerenderQueued = true;
      queueMicrotask(() => {
        rerenderQueued = false;
        if (!unmounted) {
          renderNow();
          attachAll(rootFiber);
        }
      });
    };
    rootFiber.scheduleRoot = schedule;

    const runRender = () => {
      const res = renderNow();
      attachAll(rootFiber);
      return res;
    };

    runRender();
    const handle = {
      tree: () => latestTree,
      rerender(nextProps = currentProps) {
        currentProps = nextProps;
        return runRender();
      },
      async settle() {
        await new Promise(r => setTimeout(r, 25));
        runRender();
      },
      unmount() {
        if (unmounted) return;
        unmounted = true;
        unmountFiber(rootFiber);
      },
    };
    roots.push(handle);
    return handle;
  }

  return {
    React,
    h,
    mount,
    unmountAll() {
      for (const r of [...roots]) r.unmount();
    },
  };
}

function loadBundledClientEnv({ t, apiHandler, eventSourceFactory, storageInitial = {}, confirmFn = () => true, boardService = null } = {}) {
  const builtSource = readFileSync(new URL('../lib/client-next.js', import.meta.url), 'utf8');
  const { React, h, mount, unmountAll } = createMiniReact();
  if (t && typeof t.after === 'function') t.after(() => unmountAll());
  const storage = new Map(Object.entries(storageInitial));
  const listeners = new Map();
  const slots = new Map();
  const registeredLocale = {};

  const win = {
    confirm: confirmFn,
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: k => { storage.delete(k); },
    },
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
    },
    EventSource: eventSourceFactory,
    __ModuleLoader__: { load(mod) { ctx._loaded = mod; } },
  };

  const fetchImpl = async (_url, opts = {}) => {
    const { action, input } = JSON.parse(opts.body || '{}');
    const result = await apiHandler(action, input, opts);
    if (result && result.__httpError) {
      return { ok: false, status: result.status || 400, json: async () => ({ ok: false, error: result.error }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: result }) };
  };

  const ctx = {
    window: win,
    globalThis: win,
    document: { activeElement: null, querySelectorAll: () => [] },
    fetch: fetchImpl,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  };
  win.globalThis = win;
  vm.createContext(ctx);
  vm.runInContext(builtSource, ctx);

  const plugin = ctx._loaded.factory(name => {
    if (name === 'react') return React;
    throw new Error(`Unexpected require: ${name}`);
  });
  const localeListeners = new Set();
  const pluginCtx = {
    effect: fn => fn(),
    locale: {
      register: (ns, lang, dict) => { registeredLocale[lang] = dict; },
      bind: () => key => key,
      subscribe: fn => { localeListeners.add(fn); return () => localeListeners.delete(fn); },
      getSnapshot: () => 'en',
    },
    slots: {
      inject(_name, fn) { fn(); },
      register(meta, component) { slots.set(meta.name, component); return () => slots.delete(meta.name); },
    },
    inject(deps, fn) {
      if (deps.includes('taskBoard') && boardService) {
        fn({ get: k => (k === 'taskBoard' ? boardService : null), effect: () => {} });
      }
      return () => {};
    },
    get: k => (k === 'taskBoard' ? boardService : null),
  };
  plugin.apply(pluginCtx);

  return {
    React,
    h,
    mount,
    unmountAll,
    slots,
    registeredLocale,
    storage,
    App: slots.get('main'),
    Dock: slots.get('conversation.composer.dock'),
  };
}

async function createSessionHarness(t, options = {}) {
  const cwd = options.cwd ?? await mkdtemp(path.join(os.tmpdir(), 'ts-m2-sf-'));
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
  const archivedSessions = new Set();
  const archiveFailures = new Set(options.failArchiveIds ?? []);
  const createdSessions = [];
  const promptCalls = [];
  const projectionRegistrations = [];
  const globalHooks = new Map();
  const registeredTools = new Map();
  const warnLogs = [];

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
    const agent = {
      id: sessionId,
      session,
      cwd: sessionCwd,
      meta: { cwd: sessionCwd, agentPreset },
      status: 'idle',
      model: { current: () => clone(selection), select: value => { selection = clone(value); } },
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
      cancel() { agent.status = 'idle'; agent.ctx.emit('agent/status', { agent, status: 'idle' }); },
      followup(msg) { void runSimulatedTurn(agent, msg); },
      async dispose() { liveAgents.delete(sessionId); },
    };
    liveAgents.set(sessionId, agent);
    return agent;
  }

  async function runSimulatedTurn(agent, msg) {
    const text = (msg?.content ?? []).map(b => b.text).join('\n');
    agent.status = 'running';
    pushSessionEvent(agent.session, 'turn/start', {});
    pushSessionEvent(agent.session, 'request/header', { header: { config: agent.model.current() } });
    agent.ctx.emit('agent/status', { agent, status: 'running' });
    const handler = options.onTurn ?? (async () => ({ text: 'Готовый результат.' }));
    try {
      const outcome = await handler({ agent, sessionId: agent.session.id, text });
      if (outcome?.text) {
        pushSessionEvent(agent.session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: outcome.text }] } });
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
          async attachSession(sid) { if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid); },
        });
      }
      return workspacesByPath.get(key);
    },
    list: () => [...workspacesByPath.values()],
    get: id => [...workspacesByPath.values()].find(ws => ws.id === id),
    async archiveSession(sid) {
      if (archiveFailures.has(sid)) throw new Error(`Simulated archive error for ${sid}`);
      archivedSessions.add(sid);
    },
    async unarchiveSession(sid) { archivedSessions.delete(sid); },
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
      return agent ? { agent } : { error: { message: 'not found' } };
    },
    async rename() { return { seq: 1 }; },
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
      if (name === 'fs') return { resolve: async (f, opt = {}) => ({ displayPath: path.resolve(opt.cwd ?? cwd, f) }), processPath: t2 => t2.displayPath, stat: async () => ({ type: 'directory', version: 'dir' }) };
      return undefined;
    },
    agents: { get: id => liveAgents.get(id), create: async o => ({ agent: makeAgent({ sessionId: o.sessionId, cwd: o.meta?.cwd ?? cwd, agentPreset: o.meta?.agentPreset }) }) },
    agentPresets: { composedPreset: () => undefined, mount: async () => {} },
    tools: {
      register(def) { registeredTools.set(def.name, def); return () => registeredTools.delete(def.name); },
      schemas: () => [...registeredTools.values()],
    },
    sessionProjections: {
      async register({ key, init, apply }) {
        const reg = { key, init, apply, states: new Map() };
        projectionRegistrations.push(reg);
        return { stateOf: s => reg.states.get(s.id) ?? init(), dispose: async () => {} };
      },
      stateOf(session, key) {
        if (key === 'userQuestions') return { active: [] };
        const reg = projectionRegistrations.find(r => r.key === key);
        return reg ? (reg.states.get(session.id) ?? reg.init()) : undefined;
      },
    },
    workingDirectory: {
      defaultDirectory: cwd,
      ensure: async agent => agent?.cwd ?? cwd,
      set: async (agent, nextPath) => { agent.cwd = nextPath; return nextPath; },
    },
    llm: {
      listProviders: () => [{ id: 'test', name: 'Test' }],
      listModels: async () => [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }],
      resolveModelInfo: async () => ({ reasoning: null }),
      resolveCallConfig: async () => ({}),
    },
    logger: { warn: m => warnLogs.push(String(m?.message ?? m)), error() {}, info() {} },
  };

  const trace = {
    stateOf(session) {
      const reg = projectionRegistrations.find(r => r.key === 'teamStudioNextTrace');
      return reg ? (reg.states.get(session.id) ?? reg.init()) : undefined;
    },
  };
  await ctx.sessionProjections.register({
    key: 'teamStudioNextTrace',
    init: () => ({ lastText: '', error: null, route: null }),
    apply(state, event) {
      if (event.type === 'request/header') return { ...state, route: event.data.header.config };
      if (event.type === 'assistant/message') return { ...state, lastText: event.data.message.content.map(b => b.text).join('') };
      if (event.type === 'turn/end' && event.data.reason.kind === 'error') return { ...state, error: event.data.reason.error };
      return state;
    },
  });

  const service = await new StudioService(ctx, { store, trace, sessionFirst: true }).initialize();
  service.sessionDriver.pollIntervalMs = 10;
  t.after(() => service.close());

  return { cwd, store, service, liveAgents, createdSessions, promptCalls, archivedSessions, warnLogs };
}

function createBoardHarness(t, { service = null, roleRunner, orchestratorRunner } = {}) {
  const tasks = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();
  const integrationListeners = new Set();
  const extData = {};
  const host = {
    tasks: {
      get: id => (tasks.has(id) ? clone(tasks.get(id)) : undefined),
      list: () => [...tasks.values()].map(clone),
      setStatus: async (id, status) => {
        const cur = tasks.get(id);
        if (!cur) return;
        const from = cur.status;
        cur.status = status;
        for (const fn of [...statusListeners]) fn({ taskId: id, from, to: status, status });
      },
    },
    integration: {
      read: id => clone(tasks.get(id)?.integrations?.[EXTENSION_ID] ?? {}),
      write: (id, patch) => {
        const cur = tasks.get(id);
        if (!cur) return;
        cur.integrations = cur.integrations ?? {};
        cur.integrations[EXTENSION_ID] = { ...(cur.integrations[EXTENSION_ID] ?? {}), ...clone(patch) };
        for (const fn of [...integrationListeners]) fn({ taskId: id });
      },
    },
    publish: (payload) => { extData.catalog = clone(payload); },
    events: {
      onStatusChanged: fn => { statusListeners.add(fn); return () => statusListeners.delete(fn); },
      onExecutionSettled: fn => { settledListeners.add(fn); return () => settledListeners.delete(fn); },
      onTaskDeleted: () => () => {},
    },
    emitSettled(ev) {
      for (const fn of [...settledListeners]) fn(ev);
    },
    async apply(_key, op) {
      if (op.kind === 'record-external-outcome') {
        const cur = tasks.get(op.taskId);
        if (cur) {
          cur.status = op.result === 'succeeded' ? 'done' : 'failed';
        }
      }
    },
  };
  const ctx = { get: () => null, logger: { warn() {}, error() {} } };
  const ext = createBoardExtension({
    ctx,
    tools: null,
    service,
    taskBoard: host,
    roleRunner,
    orchestratorRunner,
  });
  t.after(() => ext.stop());
  return {
    host,
    ext,
    addCard(card, integration = {}) {
      tasks.set(card.id, {
        id: card.id,
        title: card.title ?? card.id,
        description: card.description ?? 'Task description',
        status: card.status ?? 'backlog',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        integrations: { [EXTENSION_ID]: clone(integration) },
      });
    },
    getCard: id => clone(tasks.get(id)),
    getIntegration: id => clone(tasks.get(id)?.integrations?.[EXTENSION_ID]),
  };
}

// ---------------------------------------------------------------------------
// RT-08 (P1-04): Session-Project Compatibility
// ---------------------------------------------------------------------------
test('RT-08 (P1-04): invalidates roleSessions on cwd/team/task edits, validates live agent cwd, preserves rework/priority, and sends role prompt on reuse_card role switch', async t => {
  const dirA = await mkdtemp(path.join(os.tmpdir(), 'ts-rt08-a-'));
  const dirB = await mkdtemp(path.join(os.tmpdir(), 'ts-rt08-b-'));
  t.after(() => Promise.all([rm(dirA, { recursive: true, force: true }), rm(dirB, { recursive: true, force: true })]));

  const f = await createSessionHarness(t, { cwd: dirA });
  const teamA = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Team A',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead prompt A', tools: ['read'] },
      roles: [
        { name: 'developer', title: 'Developer', provider: 'test', model: 'm1', prompt: 'Developer role instructions', tools: ['read', 'write'] },
      ],
      policy: { mode: 'project-edit' },
    },
  });
  const pubTeamA = await f.service.operate('publish', { id: teamA.id, expectedRevision: teamA.revision }, 'user');

  const teamB = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Team B',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead prompt B', tools: ['read'] },
      roles: [{ name: 'developer', title: 'Dev B', provider: 'test', model: 'm2', prompt: 'NEW TEAM B PROMPT', tools: ['read', 'write'] }],
      policy: { mode: 'project-edit' },
    },
  });
  const pubTeamB = await f.service.operate('publish', { id: teamB.id, expectedRevision: teamB.revision }, 'user');

  let item = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Task 1', description: 'Original task desc', criteria: 'Original criteria', cwd: dirA, teamRevisionId: pubTeamA.id, context: { text: 'ctx-1', files: [] }, priority: 5 },
  }, 'user');

  // Run 1 in dirA
  const run1 = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'r1' }, 'user');
  await f.service.waitFor(run1.id, AbortSignal.timeout(4000));
  item = f.store.get('items', item.id);
  const sidA = item.roleSessions.primary;
  assert.ok(sidA);
  assert.equal(item.roleSessionMeta.primary.sessionId, sidA);

  await f.store.recordItemChatTurn({ itemId: item.id, sessionId: sidA, summary: 'old chat turn' });
  item = f.store.get('items', item.id);
  assert.equal(item.lastChatTurn.sessionId, sidA);

  // Priority-only save_item preserves roleSessions, roleSessionMeta & lastChatTurn
  item = await f.service.operate('save_item', {
    id: item.id,
    expectedRevision: item.revision,
    item: { title: item.title, description: item.description, criteria: item.criteria, cwd: dirA, teamRevisionId: pubTeamA.id, context: item.context, priority: 2 },
  }, 'user');
  assert.equal(item.roleSessions.primary, sidA);
  assert.equal(item.roleSessionMeta.primary.sessionId, sidA);
  assert.equal(item.lastChatTurn.sessionId, sidA);

  // Positive control: rework_item reuses sidA
  item = await f.service.operate('move_item', { id: item.id, expectedRevision: item.revision, status: 'blocked' }, 'user');
  const reworkRun = await f.service.operate('rework_item', { id: item.id, expectedRevision: item.revision, instructions: 'Fix minor typo' }, 'user');
  await f.service.waitFor(reworkRun.id, AbortSignal.timeout(4000));
  item = f.store.get('items', item.id);
  assert.equal(item.roleSessions.primary, sidA);

  // RT-08a: edit cwd dirA -> dirB clears roleSessions, roleSessionMeta, lastChatTurn and creates fresh session with full prompt
  item = await f.service.operate('save_item', {
    id: item.id,
    expectedRevision: item.revision,
    item: { title: item.title, description: item.description, criteria: item.criteria, cwd: dirB, teamRevisionId: pubTeamA.id, context: item.context, priority: 2 },
  }, 'user');
  assert.equal(item.roleSessions, undefined);
  assert.equal(item.roleSessionMeta, undefined);
  assert.equal(item.lastChatTurn, undefined);

  const promptsBeforeB = f.promptCalls.length;
  const runB = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'rb' }, 'user');
  await f.service.waitFor(runB.id, AbortSignal.timeout(4000));
  item = f.store.get('items', item.id);
  const sidB = item.roleSessions.primary;
  assert.ok(sidB && sidB !== sidA);
  const promptB = f.promptCalls[promptsBeforeB].content[0].text;
  assert.match(promptB, /Инструкция роли:/);
  assert.match(promptB, /Задача: Task 1/);
  assert.match(promptB, /Критерии приёмки:/);
  assert.ok(promptB.includes(dirB));

  // Direct SessionFirstDriver.ensureSession legacy check: item without roleSessionMeta whose agent has cwd=dirA must NOT reuse in dirB
  const legacyRes = await f.service.sessionDriver.ensureSession({
    item: { id: item.id, title: item.title, cwd: dirB, roleSessions: { primary: sidA } },
    projectRoot: dirB,
    sessionKey: 'primary',
    title: 'Legacy check',
  });
  assert.equal(legacyRes.reused, false);
  assert.notEqual(legacyRes.sessionId, sidA);

  // RT-08b: changing teamRevisionId invalidates session and uses new role instructions
  item = await f.service.operate('save_item', {
    id: item.id,
    expectedRevision: item.revision,
    item: { title: item.title, description: item.description, criteria: item.criteria, cwd: dirB, teamRevisionId: pubTeamB.id, context: item.context, priority: 2 },
  }, 'user');
  assert.equal(item.roleSessions, undefined);
  const promptsBeforeTeamB = f.promptCalls.length;
  const runTeamB = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'rtb' }, 'user');
  await f.service.waitFor(runTeamB.id, AbortSignal.timeout(4000));
  item = f.store.get('items', item.id);
  const sidTeamB = item.roleSessions.primary;
  assert.notEqual(sidTeamB, sidB);
  assert.match(f.promptCalls[promptsBeforeTeamB].content[0].text, /NEW TEAM B PROMPT/);

  // Direct ensureSession fingerprint mismatch check (even if roleSessions wasn't cleared)
  const fpRes = await f.service.sessionDriver.ensureSession({
    item: f.store.get('items', item.id),
    projectRoot: dirB,
    sessionKey: 'primary',
    title: 'FP check',
    teamRevisionId: pubTeamB.id,
    roleFingerprint: 'different-role-fingerprint',
  });
  assert.equal(fpRes.reused, false);
  assert.notEqual(fpRes.sessionId, sidTeamB);

  // RT-08c: changing description/criteria/context invalidates session
  item = f.store.get('items', item.id);
  item = await f.service.operate('save_item', {
    id: item.id,
    expectedRevision: item.revision,
    item: { title: item.title, description: 'Completely updated task description', criteria: 'Updated criteria', cwd: dirB, teamRevisionId: pubTeamB.id, context: { text: 'new ctx', files: [] }, priority: 2 },
  }, 'user');
  assert.equal(item.roleSessions, undefined);
  const promptsBeforeC = f.promptCalls.length;
  const runC = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'rtc' }, 'user');
  await f.service.waitFor(runC.id, AbortSignal.timeout(4000));
  const promptC = f.promptCalls[promptsBeforeC].content[0].text;
  assert.match(promptC, /Completely updated task description/);
  assert.match(promptC, /Updated criteria/);

  // reuse_card role switch includes Инструкция роли: for the newly entered role
  const kanbanTeam = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Kanban Reuse Card',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [
        { name: 'analyst', title: 'Analyst', provider: 'test', model: 'm1', prompt: 'ANALYST_CARD_INSTRUCTIONS', tools: ['read'] },
        { name: 'developer', title: 'Dev', provider: 'test', model: 'm1', prompt: 'DEVELOPER_CARD_INSTRUCTIONS', tools: ['read', 'write'] },
      ],
      kanbanColumns: [
        { id: 'c1', title: 'Analysis', role: 'analyst', sessionMode: 'reuse_card', autoAdvance: false },
        { id: 'c2', title: 'Dev', role: 'developer', sessionMode: 'reuse_card', autoAdvance: false },
      ],
      policy: { mode: 'project-edit' },
    },
  });
  const pubKanban = await f.service.operate('publish', { id: kanbanTeam.id, expectedRevision: kanbanTeam.revision }, 'user');
  let kItem = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Card Reuse', description: 'Desc', criteria: 'Crit', cwd: dirA, teamRevisionId: pubKanban.id, context: { text: '', files: [] }, priority: 5 },
  }, 'user');
  const kRun1 = await f.service.operate('start_item', { id: kItem.id, expectedRevision: kItem.revision }, 'user');
  await f.service.waitFor(kRun1.id, AbortSignal.timeout(4000));
  kItem = f.store.get('items', kItem.id);
  const sharedCardSid = kItem.roleSessions.primary;
  assert.ok(sharedCardSid);

  const promptsBeforeK2 = f.promptCalls.length;
  const kMove = await f.service.operate('move_item', { id: kItem.id, expectedRevision: kItem.revision, status: 'col:c2' }, 'user');
  await f.service.waitFor(kMove.triggeredRunId, AbortSignal.timeout(4000));
  kItem = f.store.get('items', kItem.id);
  assert.equal(kItem.roleSessions.primary, sharedCardSid);
  assert.match(f.promptCalls[promptsBeforeK2].content[0].text, /DEVELOPER_CARD_INSTRUCTIONS/);
});

// ---------------------------------------------------------------------------
// RT-11 (P1-11): Rehydrate Stage Outputs Across Manual Approval
// ---------------------------------------------------------------------------
test('RT-11 (P1-11): board-extension persists and rehydrates stageOutputs, lastStageText, and orchestratorPlan across approve_stage', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt11-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const prompts = [];
  const team = validateTeamNext({
    name: 'Orchestrator Team',
    coordinatorMode: 'orchestrator',
    coordinator: { name: 'lead', title: 'Lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'developer', title: 'Dev', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
  });
  const wf1 = compileStagesToWorkflow({ name: 'Human Gate Contains' }, [
    { id: 'plan', title: 'Plan', role: 'developer', prompt: 'Make plan', gate: 'human' },
    { id: 'impl', title: 'Impl', role: 'developer', prompt: 'Implement', when: { type: 'contains', value: 'MAGIC_TOKEN' }, gate: 'none' },
  ]);
  const wf2 = compileStagesToWorkflow({ name: 'Human Gate Not Contains' }, [
    { id: 'plan', title: 'Plan', role: 'developer', prompt: 'Make plan', gate: 'human' },
    { id: 'impl', title: 'Impl', role: 'developer', prompt: 'Implement', when: { type: 'not_contains', value: 'SKIP_NEXT' }, gate: 'none' },
  ]);

  const { service: svcMock } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: dir } },
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team }],
    workflows: [
      { id: 'wf-1', draftId: 'wf-1', revision: 1, workflow: wf1 },
      { id: 'wf-2', draftId: 'wf-2', revision: 1, workflow: wf2 },
    ],
  });

  let synthesisInputs = [];
  const board = createBoardHarness(t, {
    service: svcMock,
    roleRunner: async ({ stage, prompt, isLeadCheck }) => {
      prompts.push({ stageId: stage?.id ?? 'synth', prompt, isLeadCheck });
      if (isLeadCheck) {
        synthesisInputs.push(prompt);
        return { status: 'succeeded', text: 'VERDICT: PASS', verdict: { decision: 'accept', reason: 'Looks good' }, usedTokens: 10 };
      }
      if (stage?.id === 'lead-plan') {
        return {
          status: 'succeeded',
          text: 'ORCHESTRATOR_PLAN: {"brief":"ORCH_BRIEF_PLAN","roleDirectives":{"impl":"ORCH_DIRECTIVE_FOR_IMPL"},"skipStageIds":[]}',
          usedTokens: 10,
        };
      }
      if (stage?.id === 'plan') {
        return { status: 'succeeded', text: prompt.includes('Skip mode') ? 'Output has SKIP_NEXT marker' : 'Plan output with MAGIC_TOKEN ready', usedTokens: 10 };
      }
      return { status: 'succeeded', text: 'STAGE2_IMPL_DONE', usedTokens: 10 };
    },
  });
  await board.ext.start(board.host);

  // RT-11a: contains('MAGIC_TOKEN') + orchestratorPlan + userNote + synthesis all preserved after approve_stage
  board.addCard({ id: 'card-1', title: 'Approve Test', description: 'Run both stages', status: 'backlog' }, {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-1',
    policy: 'auto',
    cwd: dir,
  });
  await board.ext.handleAction({ action: 'start', taskId: 'card-1', payload: {} });
  await waitUntil(() => board.getIntegration('card-1')?.run?.phase === 'waiting_stage_approval');

  const pausedRun = board.getIntegration('card-1').run;
  assert.match(pausedRun.stageOutputs.plan, /MAGIC_TOKEN/);
  assert.match(pausedRun.lastStageText, /MAGIC_TOKEN/);
  assert.equal(pausedRun.orchestratorPlan.brief, 'ORCH_BRIEF_PLAN');

  await board.ext.handleAction({ action: 'approve_stage', taskId: 'card-1', payload: { note: 'Proceed carefully' } });
  await waitUntil(() => board.getCard('card-1')?.status === 'done');

  const implCall = prompts.find(p => p.stageId === 'impl');
  assert.ok(implCall, 'Stage 2 must execute because lastStageText MAGIC_TOKEN was rehydrated');
  assert.match(implCall.prompt, /MAGIC_TOKEN/);
  assert.match(implCall.prompt, /ORCH_BRIEF_PLAN/);
  assert.match(implCall.prompt, /ORCH_DIRECTIVE_FOR_IMPL/);
  assert.match(implCall.prompt, /Proceed carefully/);
  assert.ok(synthesisInputs.length >= 1);
  assert.match(synthesisInputs[0], /MAGIC_TOKEN/);
  assert.match(synthesisInputs[0], /STAGE2_IMPL_DONE/);

  // RT-11b: not_contains('SKIP_NEXT') skips Stage 2 after approve_stage
  prompts.length = 0;
  synthesisInputs = [];
  board.addCard({ id: 'card-2', title: 'Skip Test', description: 'Skip mode', status: 'backlog' }, {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-2',
    policy: 'auto',
    cwd: dir,
  });
  await board.ext.handleAction({ action: 'start', taskId: 'card-2', payload: {} });
  await waitUntil(() => board.getIntegration('card-2')?.run?.phase === 'waiting_stage_approval');
  await board.ext.handleAction({ action: 'approve_stage', taskId: 'card-2', payload: {} });
  await waitUntil(() => board.getCard('card-2')?.status === 'done');

  assert.equal(prompts.some(p => p.stageId === 'impl'), false, 'Stage 2 must be skipped when Stage 1 output had SKIP_NEXT');
});

// ---------------------------------------------------------------------------
// RT-16 (P1-15): Worktree Ownership & Lifecycle
// ---------------------------------------------------------------------------
test('RT-16 (P1-15): enforces single-card worktree ownership, CAS bindItemWorktree, branch edits, serialized autoAdvance, and archive/delete cleanup', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt16-repo-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  initGitRepo(repoDir);

  // RT-16a (driver-level): concurrent ensureCardWorktree with same branch grants to one card and rejects the other
  const results = await Promise.allSettled([
    ensureCardWorktree({ repoRoot: repoDir, baseRef: 'main', branch: 'feat/shared', cardId: 'card-A', title: 'A' }),
    ensureCardWorktree({ repoRoot: repoDir, baseRef: 'main', branch: 'feat/shared', cardId: 'card-B', title: 'B' }),
  ]);
  const fulfilled = results.filter(r => r.status === 'fulfilled');
  const rejected = results.filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0].reason?.message), /WORKTREE_OWNERSHIP_CONFLICT/);

  // Service-level harness for RT-16a..e
  const f = await createSessionHarness(t, {
    cwd: repoDir,
    onTurn: async ({ agent }) => {
      // Create a real file commit inside worktree during stage 1 so commitsAhead >= 1 after finalize
      const wtCwd = agent.cwd;
      if (wtCwd && path.resolve(wtCwd) !== path.resolve(repoDir)) {
        await writeFile(path.join(wtCwd, `work-${Date.now()}.txt`), 'changed\n', 'utf8');
      }
      return { text: 'Stage completed with changes.' };
    },
  });

  const teamDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Git Kanban Team',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'developer', title: 'Dev', provider: 'test', model: 'm1', prompt: 'Dev', tools: ['read', 'write'] }],
      kanbanColumns: [
        { id: 'c1', title: 'Code', role: 'developer', autoAdvance: true },
        { id: 'c2', title: 'Verify', role: 'developer', readOnly: true, autoAdvance: false },
      ],
      policy: { mode: 'project-edit' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');

  // Card 1 owns feat/one
  let c1 = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Card 1', description: 'Do 1', criteria: 'Done', cwd: repoDir, teamRevisionId: pubTeam.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/one' } },
  }, 'user');
  const r1 = await f.service.operate('start_item', { id: c1.id, expectedRevision: c1.revision }, 'user');
  // RT-16d: autoAdvance must await finalizeRunGitIfNeeded so Stage 1 commit is visible before Stage 2 runs
  await waitUntil(() => {
    const it = f.store.table('items').get(c1.id);
    return it && it.status === 'col:c2' && !it.activeRunId && it.history.length >= 2;
  }, 6000);
  const finishedR1 = f.store.get('runs', r1.id);
  assert.ok((finishedR1.git?.commitsAhead ?? 0) >= 1, 'Stage 1 git commit must finalize before autoAdvance starts Stage 2');

  // Card 2 tries to use the same branch 'feat/one' -> rejected with WORKTREE_OWNERSHIP_CONFLICT
  const c2 = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Card 2', description: 'Do 2', criteria: 'Done', cwd: repoDir, teamRevisionId: pubTeam.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/one' } },
  }, 'user');
  await assert.rejects(
    f.service.operate('start_item', { id: c2.id, expectedRevision: c2.revision }, 'user'),
    /WORKTREE_OWNERSHIP_CONFLICT/,
  );

  // RT-16b: bindItemWorktree CAS check + failed start_item does not mutate worktreeState or leave stray dir
  c1 = f.store.get('items', c1.id);
  await assert.rejects(
    f.store.bindItemWorktree({ itemId: c1.id, worktreeState: c1.worktreeState, expectedRevision: c1.revision + 99 }),
    /STALE_REVISION/,
  );
  const c3 = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Card 3', description: 'Stale rev start', criteria: 'Done', cwd: repoDir, teamRevisionId: pubTeam.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/stray-test' } },
  }, 'user');
  await assert.rejects(
    f.service.operate('start_item', { id: c3.id, expectedRevision: c3.revision + 5 }, 'user'),
    /STALE_REVISION/,
  );
  assert.equal(f.store.get('items', c3.id).worktreeState, undefined);
  const featWtEntries = await readdir(path.join(repoDir, '.agents', 'worktrees', 'feat')).catch(() => []);
  assert.equal(featWtEntries.includes('stray-test'), false);

  // RT-16c: editing git.branch on Card 3 from feat/v1 to feat/v2 updates worktree on next start
  let c3v1 = await f.service.operate('save_item', {
    id: c3.id,
    expectedRevision: c3.revision,
    item: { title: 'Card 3', description: 'v1', criteria: 'Done', cwd: repoDir, teamRevisionId: pubTeam.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/v1' } },
  }, 'user');
  const r3v1 = await f.service.operate('start_item', { id: c3v1.id, expectedRevision: c3v1.revision }, 'user');
  await waitUntil(() => {
    const it = f.store.table('items').get(c3v1.id);
    return it && it.status === 'col:c2' && !it.activeRunId;
  }, 6000);
  c3v1 = f.store.get('items', c3v1.id);
  assert.equal(c3v1.worktreeState.branch, 'feat/v1');

  const c3v2 = await f.service.operate('save_item', {
    id: c3v1.id,
    expectedRevision: c3v1.revision,
    item: { title: 'Card 3', description: 'v2', criteria: 'Done', cwd: repoDir, teamRevisionId: pubTeam.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/v2' } },
  }, 'user');
  const r3v2 = await f.service.operate('start_item', { id: c3v2.id, expectedRevision: c3v2.revision }, 'user');
  await waitUntil(() => {
    const it = f.store.table('items').get(c3v2.id);
    return it && it.status === 'col:c2' && !it.activeRunId;
  }, 6000);
  assert.equal(f.store.get('runs', r3v2.id).git.branch, 'feat/v2');

  // RT-16e: archive_item cleans up clean worktree and releases ownership so another card can use feat/one
  c1 = f.store.get('items', c1.id);
  const c1WtPath = c1.worktreeState.worktreePath;
  await f.service.operate('archive_item', { id: c1.id, expectedRevision: c1.revision }, 'user');
  await assert.rejects(() => access(c1WtPath));

  // Now Card 2 can acquire feat/one cleanly!
  const c2Fresh = f.store.get('items', c2.id);
  const r2Ok = await f.service.operate('start_item', { id: c2Fresh.id, expectedRevision: c2Fresh.revision }, 'user');
  await waitUntil(() => {
    const it = f.store.table('items').get(c2Fresh.id);
    return it && it.status === 'col:c2' && !it.activeRunId;
  }, 6000);
  assert.equal(f.store.get('runs', r2Ok.id).git.branch, 'feat/one');

  // delete_item also cleans up worktree & releases ownership
  const c2Done = f.store.get('items', c2Fresh.id);
  const c2WtPath = c2Done.worktreeState.worktreePath;
  await f.service.operate('delete_item', { id: c2Done.id, expectedRevision: c2Done.revision }, 'user');
  await assert.rejects(() => access(c2WtPath));
});

// ---------------------------------------------------------------------------
// RT-13 (P1-16): Archive Mutation Block & Session Cleanup
// ---------------------------------------------------------------------------
test('RT-13 (P1-16): blocks mutations/starts on archived cards until restore, archives all run sessions on delete & sweep, logs errors, and filters client runs', async t => {
  const f = await createSessionHarness(t);
  const teamDraft = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Archive Team',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'developer', title: 'Dev', provider: 'test', model: 'm1', prompt: 'Dev', tools: ['read'] }],
      kanbanColumns: [
        { id: 'c1', title: 'Step 1', role: 'developer', sessionMode: 'fresh', autoAdvance: false },
      ],
      policy: { mode: 'analysis' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');

  // Card 1: run twice in 'fresh' mode so run1 has sid1 only in run1.executionSessions, run2 has sid2 in roleSessions
  let item = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Card Delete Cleanup', description: 'Desc', criteria: 'Crit', cwd: f.cwd, teamRevisionId: pubTeam.id },
  }, 'user');
  const run1 = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision }, 'user');
  await f.service.waitFor(run1.id, AbortSignal.timeout(4000));
  const sid1 = f.store.get('runs', run1.id).executionSessions[0].sessionId;

  item = f.store.get('items', item.id);
  const run2 = await f.service.operate('rework_item', { id: item.id, expectedRevision: item.revision, instructions: 'Fresh retry' }, 'user');
  await f.service.waitFor(run2.id, AbortSignal.timeout(4000));
  const sid2 = f.store.get('runs', run2.id).executionSessions[0].sessionId;
  assert.notEqual(sid1, sid2);

  // Archive Card 1 -> blocks all mutations/starts and hides actions until restore
  item = f.store.get('items', item.id);
  const archived = await f.service.operate('archive_item', { id: item.id, expectedRevision: item.revision }, 'user');
  assert.ok(archived.archivedAt);

  const actions = f.service.itemActions(archived);
  assert.equal(actions.start.allowed, false);
  assert.equal(actions.start.reason, 'ITEM_ARCHIVED');
  assert.equal(actions.edit.allowed, false);
  assert.equal(actions.move.allowed, false);
  assert.deepEqual(actions.move.targets, []);
  assert.equal(actions.accept.allowed, false);
  assert.equal(actions.rework.allowed, false);
  assert.equal(actions.continueStage, undefined);
  assert.equal(actions.delete.allowed, true);

  await assert.rejects(f.service.operate('start_item', { id: archived.id, expectedRevision: archived.revision }, 'user'), /ITEM_ARCHIVED/);
  await assert.rejects(f.service.operate('move_item', { id: archived.id, expectedRevision: archived.revision, status: 'ready' }, 'user'), /ITEM_ARCHIVED/);
  await assert.rejects(f.service.operate('save_item', { id: archived.id, expectedRevision: archived.revision, item: { title: 'X', description: 'D', criteria: 'C', cwd: f.cwd, teamRevisionId: pubTeam.id } }, 'user'), /ITEM_ARCHIVED/);
  await assert.rejects(f.service.operate('rework_item', { id: archived.id, expectedRevision: archived.revision, instructions: 'Nope' }, 'user'), /ITEM_ARCHIVED/);
  await assert.rejects(f.service.operate('accept_item', { id: archived.id, expectedRevision: archived.revision, runId: run2.id }, 'user'), /ITEM_ARCHIVED/);

  // Restore -> allows rework/start again
  const restored = await f.service.operate('restore_item', { id: archived.id, expectedRevision: archived.revision }, 'user');
  assert.equal(restored.archivedAt, undefined);
  const run3 = await f.service.operate('rework_item', { id: restored.id, expectedRevision: restored.revision, instructions: 'After restore' }, 'user');
  await f.service.waitFor(run3.id, AbortSignal.timeout(4000));

  // Reset archivedSessions tracking and delete -> must archive BOTH sid1 (only in run1) and sid2 (and sid3)
  f.archivedSessions.clear();
  item = f.store.get('items', item.id);
  await f.service.operate('delete_item', { id: item.id, expectedRevision: item.revision }, 'user');
  assert.ok(f.archivedSessions.has(sid1), 'delete_item must archive session from older fresh run1');
  assert.ok(f.archivedSessions.has(sid2), 'delete_item must archive session from run2');

  // sweepBoardArchive calls archiveItemSessions & logs archiveSession failures
  let stale = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Sweep Card', description: 'Desc', criteria: 'Crit', cwd: f.cwd, teamRevisionId: pubTeam.id },
  }, 'user');
  const staleRun = await f.service.operate('start_item', { id: stale.id, expectedRevision: stale.revision }, 'user');
  await f.service.waitFor(staleRun.id, AbortSignal.timeout(4000));
  stale = f.store.get('items', stale.id);
  stale = await f.service.operate('accept_item', { id: stale.id, expectedRevision: stale.revision, runId: staleRun.id }, 'user');
  const staleSid = f.store.get('runs', staleRun.id).executionSessions[0].sessionId;
  // Backdate statusChangedAt directly in store state & configure archiveAfterDays
  await f.store._write(state => {
    state.tables.items[stale.id].statusChangedAt = Date.now() - 10 * 86400000;
  });
  await f.service.operate('save_board_settings', { settings: { archiveAfterDays: 3 } }, 'user');
  f.archivedSessions.clear();
  const swept = await f.service.operate('archive_sweep', {}, 'user');
  assert.equal(swept.length, 1);
  assert.ok(f.archivedSessions.has(staleSid), 'sweepBoardArchive must archive swept item sessions');

  // archiveSession failure logs warning instead of silent swallow
  const fErr = await createSessionHarness(t, { failArchiveIds: [] });
  const t2 = await fErr.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Err Team',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'developer', title: 'Dev', provider: 'test', model: 'm1', prompt: 'Dev', tools: ['read'] }],
      policy: { mode: 'analysis' },
    },
  });
  const pubT2 = await fErr.service.operate('publish', { id: t2.id, expectedRevision: t2.revision }, 'user');
  let errItem = await fErr.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Warn Log Card', description: 'Desc', criteria: 'Crit', cwd: fErr.cwd, teamRevisionId: pubT2.id },
  }, 'user');
  const errRun = await fErr.service.operate('start_item', { id: errItem.id, expectedRevision: errItem.revision }, 'user');
  await fErr.service.waitFor(errRun.id, AbortSignal.timeout(4000));
  errItem = fErr.store.get('items', errItem.id);
  const failSid = errItem.roleSessions.primary;
  // Inject failure for failSid
  const origArchive = fErr.service.ctx.get('workspaceRegistry').archiveSession;
  fErr.service.ctx.get('workspaceRegistry').archiveSession = async sid => {
    if (sid === failSid) throw new Error('BOOM_ARCHIVE');
    return origArchive(sid);
  };
  await fErr.service.operate('archive_item', { id: errItem.id, expectedRevision: errItem.revision }, 'user');
  assert.ok(fErr.warnLogs.some(msg => msg.includes('BOOM_ARCHIVE')), 'archiveItemSessions must log errors');

  // Client App default visibleRuns excludes archived items' runs
  const env = loadBundledClientEnv({
    t,
    storageInitial: { 'teamStudio.view': 'board' },
    apiHandler: async action => {
      if (action === 'catalog') {
        return {
          teams: [],
          workflows: [],
          teamRevisions: [],
          workflowRevisions: [],
          items: [
            { id: 'item-active', title: 'Active Card', status: 'review', revision: 1, history: ['run-active'] },
            { id: 'item-arch', title: 'Archived Card', status: 'done', revision: 2, archivedAt: 1000, history: ['run-arch'] },
          ],
          runs: [
            { id: 'run-active', itemId: 'item-active', status: 'succeeded', snapshot: { item: { title: 'Active Card' }, workflow: { nodes: [] } }, nodes: {}, events: [] },
            { id: 'run-arch', itemId: 'item-arch', status: 'succeeded', snapshot: { item: { title: 'Archived Card' }, workflow: { nodes: [] } }, nodes: {}, events: [] },
          ],
          itemActions: {},
          workspaces: [],
        };
      }
      return {};
    },
  });
  const app = env.mount(env.App, {});
  await app.settle();
  const runButtons = allNodes(app.tree()).filter(n => n.type === 'button' && n.props?.className === 'list-button');
  assert.equal(runButtons.length, 1);
  assert.ok(runButtons[0].children.flat(Infinity).join('').includes('Active Card'));
  app.unmount();
});

// ---------------------------------------------------------------------------
// RT-10 (P1-12): Halt Chained External Actions on Failure
// ---------------------------------------------------------------------------
test('RT-10 (P1-12): client-board-seats halts start when configure fails and preserves answerText when answer fails', async () => {
  const ReactHarness = (() => {
    const states = [];
    let cursor = 0;
    return {
      react: {
        Fragment: 'fragment',
        useState(init) {
          const i = cursor++;
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
          return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
        },
        useEffect() {},
        useRef(init) { const i = cursor++; if (!(i in states)) states[i] = { current: init }; return states[i]; },
      },
      reset() { cursor = 0; },
    };
  })();
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x != null && x !== false) });

  const dispatched = [];
  let failConfigure = true;
  let failAnswer = true;
  const boardSvc = {
    async dispatch(req) {
      dispatched.push(req);
      if (req.action === 'configure' && failConfigure) return false;
      if (req.action === 'answer' && failAnswer) throw new Error('ANSWER_FAILED');
      return true;
    },
    snapshot() {
      return {
        tasks: [],
        extensions: {
          'team-studio': {
            teams: [{ id: 'team-r1', name: 'Team 1', roles: [] }],
            pipelines: [{ id: 'preset:quick', name: 'Quick', stages: [{ id: 's1', title: 'S1', role: 'lead' }] }],
          },
        },
      };
    },
    subscribe: () => () => {},
  };

  const { DetailSection } = createBoardSeats({
    React: ReactHarness.react,
    h,
    t: k => k,
    call: async () => ({}),
    getBoardService: () => boardSvc,
    openSession: () => {},
    openStudio: () => {},
  });

  const baseTask = {
    id: 'card-rt10',
    title: 'Test Card',
    description: 'Desc',
    status: 'backlog',
    integrations: {
      'team-studio': {
        teamRevisionId: 'team-r1',
        pipelineId: 'preset:quick',
        cwd: '/tmp/proj',
        triage: { confirmedAt: 1000, signature: 'sig', verdict: 'match', summary: 'OK', source: 'auto' },
        run: { active: false, phase: 'idle' },
      },
    },
  };

  const render = (task = baseTask) => {
    ReactHarness.reset();
    return DetailSection({ task, dispatch: req => boardSvc.dispatch(req) });
  };

  // Dirty the config by toggling criteria or policy, then click bsStartPipeline -> configure fails -> start MUST NOT run
  let tree = render();
  const policySelect = allNodes(tree).find(n => n.type === 'select' && allNodes(n).some(o => o.props?.value === 'auto'));
  assert.ok(policySelect);
  policySelect.props.onChange({ target: { value: 'auto' } });
  tree = render();
  const startBtn = allNodes(tree).find(n => n.type === 'button' && n.children.includes('bsStartPipeline'));
  assert.ok(startBtn);
  await startBtn.props.onClick();
  tree = render();
  assert.deepEqual(dispatched.map(d => d.action), ['configure']);
  assert.ok(allNodes(tree).some(n => String(n.children?.join?.('') ?? '').includes('configure')), 'configure error must stay visible');

  // Now check bsTriageConfirmStart when requireTriage is true and configure rejects
  dispatched.length = 0;
  const triageTask = {
    ...baseTask,
    integrations: {
      'team-studio': {
        ...baseTask.integrations['team-studio'],
        requireTriage: true,
        triage: { signature: 'sig', verdict: 'match', summary: 'OK', source: 'auto' },
      },
    },
  };
  // Trigger dirty on triage card? Already dirty from policy change in same hook slots, or render fresh:
  tree = render(triageTask);
  const confirmStartBtn = allNodes(tree).find(n => n.type === 'button' && n.children.includes('bsTriageConfirmStart'));
  if (confirmStartBtn && !confirmStartBtn.props.disabled) {
    await confirmStartBtn.props.onClick();
    assert.deepEqual(dispatched.map(d => d.action), ['configure']);
  }

  // Waiting answer: failed answer preserves answerText; succeeding clears answerText
  const waitingTask = {
    ...baseTask,
    status: 'in_progress',
    integrations: {
      'team-studio': {
        ...baseTask.integrations['team-studio'],
        run: { active: true, phase: 'waiting_answer', activeSessionId: 's-1', waitingDetail: { question: 'Ready?' } },
      },
    },
  };
  tree = render(waitingTask);
  const ansInput = allNodes(tree).find(n => n.type === 'input' && n.props?.placeholder === 'bsAnswerPlaceholder');
  assert.ok(ansInput);
  ansInput.props.onChange({ target: { value: 'Yes, proceed' } });
  tree = render(waitingTask);
  const sendBtn = allNodes(tree).find(n => n.type === 'button' && n.children.includes('bsSendAnswer'));
  await sendBtn.props.onClick();
  tree = render(waitingTask);
  const ansAfterFail = allNodes(tree).find(n => n.type === 'input' && n.props?.placeholder === 'bsAnswerPlaceholder');
  assert.equal(ansAfterFail.props.value, 'Yes, proceed', 'answerText must be preserved when answer fails');

  failAnswer = false;
  await allNodes(tree).find(n => n.type === 'button' && n.children.includes('bsSendAnswer')).props.onClick();
  tree = render(waitingTask);
  const ansAfterOk = allNodes(tree).find(n => n.type === 'input' && n.props?.placeholder === 'bsAnswerPlaceholder');
  assert.equal(ansAfterOk.props.value, '', 'answerText clears on successful answer');
});

// ---------------------------------------------------------------------------
// RT-09 (P1-03): RunViewer / Dock Switch to New Run
// ---------------------------------------------------------------------------
test('RT-09 (P1-03): App and Dock immediately switch to new run on rework/continue/move while stale background refreshes never override', async t => {
  let resolveBgRun1 = null;
  const runStatusCalls = [];
  const runsById = {
    'run-1': { id: 'run-1', revision: 1, itemId: 'item-1', status: 'succeeded', inputHash: 'h1', snapshot: { item: { id: 'item-1', title: 'Task 1', criteria: 'C', cwd: '/p', teamRevisionId: 'tr-1' }, team: { name: 'T', kanbanColumns: [{ id: 'dev', title: 'Dev', role: 'developer' }] }, workflow: { nodes: [] } }, nodes: {}, events: [] },
    'run-2': { id: 'run-2', revision: 1, itemId: 'item-1', status: 'running', inputHash: 'h2', snapshot: { item: { id: 'item-1', title: 'Task 1', criteria: 'C', cwd: '/p', teamRevisionId: 'tr-1' }, team: { name: 'T', kanbanColumns: [{ id: 'dev', title: 'Dev', role: 'developer' }] }, workflow: { nodes: [] } }, nodes: {}, events: [] },
    'run-3': { id: 'run-3', revision: 1, itemId: 'item-1', status: 'queued', inputHash: 'h3', snapshot: { item: { id: 'item-1', title: 'Task 1', criteria: 'C', cwd: '/p', teamRevisionId: 'tr-1' }, team: { name: 'T', kanbanColumns: [{ id: 'dev', title: 'Dev', role: 'developer' }] }, workflow: { nodes: [] } }, nodes: {}, events: [] },
  };
  let esInstance = null;
  class MockEventSource {
    constructor() { esInstance = this; this.readyState = 1; this.listeners = new Map(); }
    addEventListener(n, fn) { if (!this.listeners.has(n)) this.listeners.set(n, new Set()); this.listeners.get(n).add(fn); }
    removeEventListener(n, fn) { this.listeners.get(n)?.delete(fn); }
    emit(n) { for (const fn of [...(this.listeners.get(n) ?? [])]) fn(); }
    close() { this.readyState = 2; }
  }

  let delayRun1OnSecondCall = false;
  let run1Count = 0;
  const env = loadBundledClientEnv({
    t,
    eventSourceFactory: MockEventSource,
    storageInitial: { 'teamStudio.view': 'board' },
    apiHandler: async (action, input) => {
      if (action === 'catalog') {
        return {
          teams: [], workflows: [], teamRevisions: [{ id: 'tr-1', draftId: 't1', revision: 1, team: { name: 'T', kanbanColumns: [{ id: 'dev', title: 'Dev', role: 'developer' }] } }],
          workflowRevisions: [],
          items: [{ id: 'item-1', title: 'Task 1', status: 'review', revision: 2, originSessionId: 'sess-1', history: ['run-1'] }],
          runs: [runsById['run-1']],
          itemActions: { 'item-1': { accept: { allowed: true }, move: { allowed: true, targets: ['backlog', 'col:dev'] }, rework: { allowed: true } } },
          workspaces: [{ id: 'ws1', path: '/p', title: 'p' }],
        };
      }
      if (action === 'run_status') {
        runStatusCalls.push(input.id);
        if (input.id === 'run-1') {
          run1Count += 1;
          if (delayRun1OnSecondCall && run1Count >= 2) {
            return await new Promise(resolve => { resolveBgRun1 = () => resolve({ run: runsById['run-1'], artifacts: [], messages: [], executions: [], pendingCommands: [] }); });
          }
        }
        return { run: runsById[input.id], artifacts: [], messages: [], executions: [], pendingCommands: [] };
      }
      if (action === 'rework_item') return { run: runsById['run-2'] };
      if (action === 'move_item') return { id: 'item-1', triggeredRunId: 'run-3' };
      if (action === 'session_workspace') return { cwd: '/p', title: 'p', workspaces: [] };
      return {};
    },
  });

  // App test
  const app = env.mount(env.App, {});
  await app.settle();
  const inspectBtn = allNodes(app.tree()).find(n => n.type === 'button' && n.props?.className === 'list-button');
  assert.ok(inspectBtn);
  await inspectBtn.props.onClick();
  await app.settle();
  assert.ok(allNodes(app.tree()).some(n => n.children?.includes?.('run-1')), 'RunViewer initially shows run-1');

  // Trigger background SSE change that hangs on run-1
  delayRun1OnSecondCall = true;
  esInstance.emit('studio-change');
  await new Promise(r => setTimeout(r, 20));

  // User submits rework -> App MUST switch immediately to run-2
  const reworkToggle = allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('reworkBtn'));
  reworkToggle.props.onClick();
  await app.settle();
  const ta = allNodes(app.tree()).find(n => n.type === 'textarea' && n.props?.onChange);
  ta.props.onChange({ target: { value: 'Fix bug' } });
  await app.settle();
  const reworkSubmit = allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('reworkSubmit'));
  await reworkSubmit.props.onClick();
  await app.settle();
  assert.ok(allNodes(app.tree()).some(n => n.children?.includes?.('run-2')), 'App RunViewer must switch to run-2 after rework');

  // Resolve stale background run-1 response -> must NOT revert RunViewer back to run-1!
  resolveBgRun1?.();
  await app.settle();
  assert.ok(allNodes(app.tree()).some(n => n.children?.includes?.('run-2')), 'Stale background run-1 response must not override run-2');
  assert.equal(allNodes(app.tree()).some(n => n.children?.includes?.('run-1')), false);

  // Trigger move_item returning triggeredRunId: 'run-3' via RunViewer.onMoveItem
  const rvNode = allNodes(app.tree()).find(n => n.props?.['data-run-advance-column'] || n.props?.['data-run-return-backlog']);
  // Click 'returnToBacklogBtn' won't switch to run-3; instead verify move_item with col:dev via RunViewer props or Dock:
  app.unmount();

  // Dock test: open run-1, trigger onRunUpdated -> switches to run-2
  run1Count = 0;
  delayRun1OnSecondCall = false;
  const dock = env.mount(env.Dock, { sessionId: 'sess-1', defaultOpen: true });
  await dock.settle();
  const dockRunBtn = allNodes(dock.tree()).find(n => n.type === 'button' && n.props?.className === 'list-button');
  assert.ok(dockRunBtn);
  await dockRunBtn.props.onClick();
  await dock.settle();
  assert.ok(allNodes(dock.tree()).some(n => n.children?.includes?.('run-1')));

  const dockReworkToggle = allNodes(dock.tree()).find(n => n.type === 'button' && n.children?.includes?.('reworkBtn'));
  dockReworkToggle.props.onClick();
  await dock.settle();
  const dockTa = allNodes(dock.tree()).find(n => n.type === 'textarea' && n.props?.onChange && !n.props?.placeholder);
  dockTa.props.onChange({ target: { value: 'Fix in dock' } });
  await dock.settle();
  await allNodes(dock.tree()).find(n => n.type === 'button' && n.children?.includes?.('reworkSubmit')).props.onClick();
  await dock.settle();
  assert.ok(allNodes(dock.tree()).some(n => n.children?.includes?.('run-2')), 'Dock RunViewer must switch to run-2 after rework');
  dock.unmount();
});

// ---------------------------------------------------------------------------
// RT-14 (P1-18): SSE Resync, Error Surfacing, Polling Fallback & Server Headers
// ---------------------------------------------------------------------------
test('RT-14 (P1-18): /team-studio/events emits retry/id/keepalive/cleanup and useStudioChanges resyncs on open/reconnect, surfaces errors, and falls back to polling', async t => {
  // 1. Server endpoint test via applyPlugin
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt14-srv-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let persisted = initialState();
  const routes = new Map();
  let capturedService = null;
  const ctx = {
    effect: fn => { t.after(fn()); },
    on: () => () => {},
    storageDomain: {
      open: async spec => {
        const tables = new Map();
        return {
          global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } },
          table: name => {
            if (!tables.has(name)) tables.set(name, new Map());
            const tbl = tables.get(name);
            return { get: k => tbl.get(k), list: () => [...tbl.values()], values: () => [...tbl.values()], entries: () => tbl.entries(), keys: () => tbl.keys(), get size() { return tbl.size; }, put: async (k, v) => { tbl.set(k, clone(v)); }, set: async (k, v) => { tbl.set(k, clone(v)); }, delete: async k => tbl.delete(k) };
          },
          close: async () => {},
        };
      },
    },
    agentPresets: { register: async () => () => {}, list: async () => [] },
    agents: { get: () => null },
    tools: { register: () => () => {} },
    systemPrompt: {},
    subagents: {},
    workingDirectory: { defaultDirectory: dir },
    llm: { listProviders: () => [], listModels: async () => [] },
    webServer: { register: r => { routes.set(r.path, r.handler); return () => routes.delete(r.path); }, getOrigin: () => 'http://localhost' },
    connection: { browserPeer: 'browser', admit: () => ({ peer: 'browser' }) },
    sessionProjections: { register: async () => ({ stateOf: () => ({}), dispose: async () => {} }) },
    fs: {},
    logger: { warn() {}, error() {}, info() {} },
    provide: (_name, api) => { capturedService = api; },
  };
  await applyPlugin(ctx);
  const sseHandler = routes.get('/team-studio/events');
  assert.ok(sseHandler);

  const written = [];
  let headStatus = 0;
  let headHeaders = null;
  const resListeners = new Map();
  const fakeRes = {
    destroyed: false,
    writableEnded: false,
    writeHead(status, headers) { headStatus = status; headHeaders = headers; },
    write(chunk) { written.push(chunk); return true; },
    on(ev, fn) { if (!resListeners.has(ev)) resListeners.set(ev, new Set()); resListeners.get(ev).add(fn); },
    removeListener(ev, fn) { resListeners.get(ev)?.delete(fn); },
    end() { this.writableEnded = true; },
  };
  await sseHandler({ method: 'GET', headers: {} }, fakeRes);
  assert.equal(headStatus, 200);
  assert.equal(headHeaders['x-accel-buffering'], 'no');
  assert.ok(written[0].includes('retry: 1500'));
  assert.equal(capturedService.diagnostics().eventSubscribers, 1);

  // Trigger an API save_draft to emit studio-change event with monotonic id:
  const apiHandler = routes.get('/team-studio/api');
  const teamBody = JSON.stringify({
    action: 'save_draft',
    input: {
      expectedRevision: 0,
      team: { name: 'SSE Team', coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'P', tools: [] }, roles: [{ name: 'dev', provider: 'p', model: 'm', prompt: 'P', tools: [] }] },
    },
  });
  await apiHandler({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(teamBody); },
    on() {},
  }, { writeHead() {}, end() {} });
  assert.ok(written.some(c => /^id: \d+\nevent: studio-change\n/.test(c)), 'SSE must emit monotonic id: field');

  // Error event cleans up subscriber
  for (const fn of resListeners.get('error') ?? []) fn(new Error('reset'));
  assert.equal(capturedService.diagnostics().eventSubscribers, 0);

  // 2. Client useStudioChanges / App test
  let catalogCount = 0;
  let failCatalog = false;
  const sources = [];
  class ControllableES {
    static CLOSED = 2;
    constructor() {
      this.readyState = 0;
      this.listeners = new Map();
      this.onopen = null;
      this.onerror = null;
      sources.push(this);
    }
    addEventListener(n, fn) { if (!this.listeners.has(n)) this.listeners.set(n, new Set()); this.listeners.get(n).add(fn); }
    removeEventListener(n, fn) { this.listeners.get(n)?.delete(fn); }
    open() { this.readyState = 1; this.onopen?.(); }
    failClosed() { this.readyState = 2; this.onerror?.(); }
    close() { this.readyState = 2; }
  }

  const env = loadBundledClientEnv({
    t,
    eventSourceFactory: ControllableES,
    storageInitial: { 'teamStudio.view': 'board' },
    apiHandler: async action => {
      if (action === 'catalog') {
        catalogCount += 1;
        if (failCatalog) return { __httpError: true, status: 500, error: 'CATALOG_DOWN' };
        return { teams: [], workflows: [], teamRevisions: [], workflowRevisions: [], items: [], runs: [], workspaces: [] };
      }
      return {};
    },
  });

  const app = env.mount(env.App, {});
  await app.settle();
  const afterMount = catalogCount;
  assert.ok(sources.length >= 1);

  // onopen triggers full resync + connected badge
  sources[0].open();
  await app.settle();
  assert.ok(catalogCount > afterMount, 'EventSource.onopen must resync catalog');
  const badgeConnected = allNodes(app.tree()).find(n => n.props?.['data-sse-status'] !== undefined);
  assert.equal(badgeConnected.props['data-sse-status'], 'connected');
  assert.ok(badgeConnected.props['data-last-synced']);

  // Background refresh failure surfaces status='error' instead of swallowing
  failCatalog = true;
  sources[0].open();
  await app.settle();
  const badgeErr = allNodes(app.tree()).find(n => n.props?.['data-sse-status'] !== undefined);
  assert.equal(badgeErr.props['data-sse-status'], 'error');
  assert.match(badgeErr.props.title, /CATALOG_DOWN/);

  // Reconnect after CLOSED triggers resync on new onopen
  failCatalog = false;
  const beforeReconnect = catalogCount;
  sources[0].failClosed();
  await app.settle();
  const badgeReconn = allNodes(app.tree()).find(n => n.props?.['data-sse-status'] !== undefined);
  assert.equal(badgeReconn.props['data-sse-status'], 'reconnecting');

  await waitUntil(() => sources.length >= 2, 2500);
  sources[1].open();
  await app.settle();
  assert.ok(catalogCount > beforeReconnect, 'Reconnect onopen must resync state');
  assert.equal(allNodes(app.tree()).find(n => n.props?.['data-sse-status'] !== undefined).props['data-sse-status'], 'connected');
  app.unmount();

  // Polling fallback when EventSource is unavailable
  let pollCatalogCount = 0;
  const pollEnv = loadBundledClientEnv({
    t,
    eventSourceFactory: undefined,
    storageInitial: { 'teamStudio.view': 'board' },
    apiHandler: async action => {
      if (action === 'catalog') {
        pollCatalogCount += 1;
        return { teams: [], workflows: [], teamRevisions: [], workflowRevisions: [], items: [], runs: [], workspaces: [] };
      }
      return {};
    },
  });
  const pollApp = pollEnv.mount(pollEnv.App, {});
  await pollApp.settle();
  assert.equal(allNodes(pollApp.tree()).find(n => n.props?.['data-sse-status'] !== undefined).props['data-sse-status'], 'polling');
  assert.ok(pollCatalogCount >= 1);
  pollApp.unmount();
});

// ---------------------------------------------------------------------------
// P1-06: Single Stage/DAG Truth & Kanban start/end ID Guard
// ---------------------------------------------------------------------------
test('P1-06: rejects start/end kanban column IDs, rejects diverged stages+nodes, detects lossy DAGs, and drops stale stages on FlowEditor edits', async t => {
  // 1. Kanban ID guard
  assert.ok(KANBAN_RESERVED_COLUMN_IDS.includes('start'));
  assert.ok(KANBAN_RESERVED_COLUMN_IDS.includes('end'));
  for (const badId of ['start', 'end']) {
    assert.throws(() => validateTeamNext({
      name: 'Bad Kanban',
      coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'L', tools: [] },
      roles: [{ name: 'dev', provider: 'p', model: 'm', prompt: 'D', tools: [] }],
      kanbanColumns: [{ id: badId, title: 'Col', role: 'dev' }],
    }), /reserved workflow node id/);
  }
  const builtDefensive = StudioService.prototype.buildKanbanColumnWorkflow.call(
    { collectPriorKanbanContext: () => '' },
    { history: [] },
    {},
    { id: 'start', title: 'Start Col', role: 'dev', prompt: 'Do it' },
  );
  assert.ok(builtDefensive.nodes.some(n => n.id === 'col-start' && n.config.columnId === 'start'));

  // 2. validateWorkflow rejects diverged nodes vs stages
  const compiled = compileStagesToWorkflow({ name: 'Synced' }, [
    { id: 's1', title: 'S1', role: 'developer', prompt: 'Stage prompt', readOnly: false, gate: 'lead' },
  ]);
  // Compiled workflow with lead gate is recognized as non-lossy when stages stripped
  const { stages: _drop, ...compiledNoStages } = compiled;
  assert.equal(inspectWorkflowStageCompatibility(compiledNoStages).lossy, false);

  const diverged = clone(compiled);
  diverged.nodes.find(n => n.id === 's1').config.prompt = 'MODIFIED_IN_DAG';
  assert.throws(() => validateWorkflow(diverged), /diverge from declared stages/);
  const { stages: _s, ...rawDagValid } = diverged;
  assert.doesNotThrow(() => validateWorkflow(rawDagValid));

  // 3. inspectWorkflowStageCompatibility flags lossy DAG patterns
  const lossyWf = {
    name: 'Lossy',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'r1', type: 'role', label: 'R1', x: 100, y: 0, config: { role: 'developer', prompt: 'P', maxAttempts: 2 } },
      { id: 'art1', type: 'artifact', label: 'Art', x: 200, y: 0, config: { artifactType: 'spec', title: 'Spec' } },
      { id: 'end', type: 'end', label: 'End', x: 300, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'r1', when: 'always' },
      { id: 'e2', source: 'r1', target: 'art1', when: 'always' },
      { id: 'e3', source: 'art1', target: 'end', when: 'always' },
    ],
  };
  const compat = inspectWorkflowStageCompatibility(lossyWf);
  assert.equal(compat.lossy, true);
  assert.ok(compat.reasons.includes('unsupported_node_config'));
  assert.ok(compat.reasons.includes('unsupported_node_type:artifact'));

  // 4. Client FlowEditor drops stale stages so PipelineEditor sees updated node prompt, and cancel on lossy DAG preserves DAG
  let currentWfRecord = { id: 'wf-edit', revision: 1, workflow: clone(compiled) };
  let confirmCalls = 0;
  let confirmResult = false;
  const env = loadBundledClientEnv({
    t,
    storageInitial: { 'teamStudio.view': 'workflows' },
    confirmFn: msg => { confirmCalls += 1; return confirmResult; },
    apiHandler: async action => {
      if (action === 'catalog') {
        return {
          teams: [{ id: 't1', revision: 1, team: { name: 'T', coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'L', tools: [] }, roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'D', tools: [] }], limits: {}, policy: { mode: 'analysis' } } }],
          workflows: [currentWfRecord],
          teamRevisions: [], workflowRevisions: [], items: [], runs: [], workspaces: [],
        };
      }
      return {};
    },
  });
  const app = env.mount(env.App, {});
  await app.settle();

  // Open raw DAG editor
  const openRawBtn = allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('peOpenRawDag'));
  assert.ok(openRawBtn);
  openRawBtn.props.onClick();
  await app.settle();
  assert.ok(allNodes(app.tree()).some(n => n.props?.['data-flow-stages-warn'] === 'true'));

  // Select node s1 and edit its prompt in FlowEditor -> stages must be dropped!
  const s1Btn = allNodes(app.tree()).find(n => n.type === 'button' && n.props?.className === 'node-head' && n.children?.includes?.('S1'));
  s1Btn.props.onClick();
  await app.settle();
  const promptTa = allNodes(app.tree()).find(n => n.type === 'textarea' && n.props?.value === 'Stage prompt');
  assert.ok(promptTa);
  promptTa.props.onChange({ target: { value: 'UPDATED_VIA_FLOW_EDITOR' } });
  await app.settle();

  // Switch back to PipelineEditor -> must display UPDATED_VIA_FLOW_EDITOR (not stale stage prompt!)
  const backBtn = allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('peBackToStages'));
  backBtn.props.onClick();
  await app.settle();
  assert.ok(allNodes(app.tree()).some(n => String(n.props?.value ?? '') === 'UPDATED_VIA_FLOW_EDITOR' || String(n.children?.join?.('') ?? '').includes('UPDATED_VIA_FLOW_EDITOR')));
  app.unmount();

  // Lossy DAG edit cancel in PipelineEditor preserves DAG
  const { React, h, mount } = createMiniReact();
  const Pe = createPipelineEditor({
    React, h, t: k => k, call: async () => ({}),
    helpers: {
      button: (l, onClick, opts = {}) => h('button', { onClick, ...opts }, l),
      field: (l, v, onChange) => h('input', { value: v, onChange: e => onChange(e.target.value) }),
      area: (l, v, onChange) => h('textarea', { value: v, onChange: e => onChange(e.target.value) }),
      choose: () => null,
    },
  });
  let setRecordCalls = 0;
  const origWin = globalThis.window;
  globalThis.window = { confirm: () => false };
  try {
    const peMount = mount(Pe, {
      data: { teamRevisions: [], workflowRevisions: [], teamDrafts: [] },
      record: { id: 'wf-lossy', revision: 1, workflow: clone(lossyWf) },
      setRecord: () => { setRecordCalls += 1; },
      dirty: false,
      setDirty: () => {},
      busy: false,
      work: fn => fn(),
      reload: async () => {},
      renderRawDag: () => null,
    });
    assert.ok(allNodes(peMount.tree()).some(n => n.props?.['data-pipeline-dag-lossy'] === 'true'));
    const addStageBtn = allNodes(peMount.tree()).find(n => n.type === 'button' && n.children?.includes?.('peAddStage'));
    addStageBtn.props.onClick();
    assert.equal(setRecordCalls, 0, 'Canceling lossy DAG conversion confirmation must preserve DAG');
    peMount.unmount();
  } finally {
    globalThis.window = origWin;
  }
});

// ---------------------------------------------------------------------------
// P1-07: Assistant Cross-Tab Dirty Guard & Scope Selector
// ---------------------------------------------------------------------------
test('P1-07: Assistant blocks off-tab dirty edits and StudioService.assistantApply respects explicit scope', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-p107-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => clone(persisted), set: async v => { persisted = clone(v); } } });
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agents: { get: () => null },
    workingDirectory: { defaultDirectory: dir },
    llm: { listProviders: () => [{ id: 'p', name: 'P' }], listModels: async () => [{ id: 'm', name: 'M' }], resolveModelInfo: async () => ({}), resolveCallConfig: async () => ({}) },
    logger: { warn() {}, error() {} },
  };
  const service = await new StudioService(ctx, { store, legacyAnalysisForTests: true }).initialize();
  t.after(() => service.close());

  const teamDraft = await store.saveTeam({
    expectedRevision: 0,
    team: { name: 'Orig Team', coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'L', tools: [] }, roles: [{ name: 'dev', provider: 'p', model: 'm', prompt: 'D', tools: [] }] },
  });
  const wfDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: compileStagesToWorkflow({ name: 'Orig Flow' }, [{ id: 's1', title: 'S1', role: 'dev', prompt: 'P' }]) });

  // Seed a succeeded assistant run manually in store
  const fakeAssistantItem = await store.saveItem({
    expectedRevision: 0,
    item: {
      title: '[Помощник] Test',
      description: 'Propose',
      criteria: 'Valid',
      cwd: dir,
      teamRevisionId: (await store.publishTeam({ id: teamDraft.id, expectedRevision: teamDraft.revision })).id,
      context: {
        text: JSON.stringify({
          assistantMeta: {
            kind: 'team-studio-assistant',
            teamDraftId: teamDraft.id,
            teamExpectedRevision: teamDraft.revision,
            workflowDraftId: wfDraft.id,
            workflowExpectedRevision: wfDraft.revision,
          },
          currentTeam: teamDraft.team,
          currentWorkflow: wfDraft.workflow,
        }),
        files: [],
      },
    },
  });
  const pubT = store.get('teamRevisions', fakeAssistantItem.teamRevisionId);
  const runWf = validateWorkflow({
    name: 'Asst',
    nodes: [
      { id: 'start', type: 'start', label: 'S', x: 0, y: 0, config: {} },
      { id: 'assistant', type: 'role', label: 'A', x: 100, y: 0, config: { role: 'lead', prompt: 'P' } },
      { id: 'end', type: 'end', label: 'E', x: 200, y: 0, config: {} },
    ],
    edges: [{ id: 'e1', source: 'start', target: 'assistant' }, { id: 'e2', source: 'assistant', target: 'end' }],
  });
  const snapshot = { item: fakeAssistantItem, team: pubT.team, workflow: runWf };
  const asstRun = await store.admitRun({ itemId: fakeAssistantItem.id, expectedRevision: fakeAssistantItem.revision, snapshot, inputHash: 'h' });
  const proposalOut = {
    explanation: 'Both updated',
    team: { ...teamDraft.team, name: 'Proposed Team' },
    workflow: compileStagesToWorkflow({ name: 'Proposed Flow' }, [{ id: 's1', title: 'S1', role: 'dev', prompt: 'P2' }]),
  };
  await store.updateRun(asstRun.id, asstRun.revision, next => {
    next.status = 'running';
    next.nodes.start.status = 'succeeded';
    next.nodes.assistant.status = 'succeeded';
    next.nodes.assistant.attempt = 1;
    next.nodes.assistant.attemptId = 'att-1';
    next.nodes.assistant.inputHash = 'ih-1';
    next.nodes.assistant.output = proposalOut;
    next.nodes.end.status = 'succeeded';
    return next;
  });
  await store.finishRun(asstRun.id, 'succeeded', proposalOut);

  // Scope 'team' applies only teamDraft and leaves wfDraft untouched
  const appliedTeamOnly = await service.operate('assistant_apply', { id: asstRun.id, scope: 'team' }, 'user');
  assert.ok(appliedTeamOnly.teamDraft);
  assert.equal(appliedTeamOnly.workflowDraft, undefined);
  assert.equal(store.get('teamDrafts', teamDraft.id).team.name, 'Proposed Team');
  assert.equal(store.get('workflowDrafts', wfDraft.id).workflow.name, 'Orig Flow');

  // Client test: flowDirty while on 'teams' tab blocks applying 'both', allows 'team' scope!
  let applyCalls = [];
  const env = loadBundledClientEnv({
    t,
    storageInitial: { 'teamStudio.view': 'teams' },
    apiHandler: async (action, input) => {
      if (action === 'catalog') {
        return {
          teams: [teamDraft],
          workflows: [wfDraft],
          teamRevisions: [], workflowRevisions: [], items: [], runs: [], workspaces: [],
        };
      }
      if (action === 'assistant_start') {
        return {
          id: asstRun.id,
          status: 'succeeded',
          result: {
            explanation: 'Both',
            team: { ...teamDraft.team, name: 'Proposed Team' },
            workflow: compileStagesToWorkflow({ name: 'Proposed Flow' }, [{ id: 's1', title: 'S1', role: 'dev', prompt: 'P2' }]),
          },
        };
      }
      if (action === 'assistant_apply') {
        applyCalls.push(input);
        return { teamDraft: { ...teamDraft, team: { ...teamDraft.team, name: 'Proposed Team' } } };
      }
      return {};
    },
  });
  const app = env.mount(env.App, {});
  await app.settle();

  // Switch to workflows, dirty the workflow name, switch back to teams
  allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('pipelinesTab')).props.onClick();
  await app.settle();
  const wfNameInput = allNodes(app.tree()).find(n => n.type === 'input' && n.props?.value === 'Orig Flow');
  wfNameInput.props.onChange({ target: { value: 'Unsaved Off-Tab Flow' } });
  await app.settle();
  allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('teams')).props.onClick();
  await app.settle();

  // Open Assistant while on Teams tab
  allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('helper')).props.onClick();
  await app.settle();

  // Scope defaults to 'both' -> flowDirty warning must show and Start must be disabled!
  assert.ok(allNodes(app.tree()).some(n => n.props?.['data-assistant-dirty-workflow'] === 'true'));
  const startBoth = allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('helperStart'));
  assert.equal(startBoth.props.disabled, true);

  // Switch scope to 'team' -> start becomes enabled, apply sends scope: 'team' and preserves unsaved workflow!
  const scopeSelect = allNodes(app.tree()).find(n => n.type === 'select' && n.props?.['data-assistant-scope'] === 'true');
  scopeSelect.props.onChange({ target: { value: 'team' } });
  await app.settle();
  const helperTa = allNodes(app.tree()).find(n => n.type === 'textarea' && !n.props?.disabled);
  // Find the Assistant textarea specifically (near helperPrompt)
  const asstAside = allNodes(app.tree()).find(n => n.type === 'aside' && String(n.props?.className ?? '').includes('helper'));
  const asstTa = allNodes(asstAside).find(n => n.type === 'textarea');
  asstTa.props.onChange({ target: { value: 'Rename team' } });
  await app.settle();
  await allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('helperStart')).props.onClick();
  await app.settle();
  await allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('helperApply')).props.onClick();
  await app.settle();

  assert.equal(applyCalls.length, 1);
  assert.equal(applyCalls[0].scope, 'team');

  // Verify off-tab workflow edit is still preserved!
  allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('pipelinesTab')).props.onClick();
  await app.settle();
  assert.ok(allNodes(app.tree()).some(n => n.type === 'input' && n.props?.value === 'Unsaved Off-Tab Flow'));
  app.unmount();
});

// ---------------------------------------------------------------------------
// P1-08 & P1-09: Triage Race / Session Guard & No Duplicate Cards on Save+Move/Start
// ---------------------------------------------------------------------------
test('P1-08 & P1-09: ItemEditor and Dock guard stale triage responses and persist item.id immediately after save_item to avoid duplicate cards', async t => {
  let resolveTriage = null;
  const savedCalls = [];
  let moveFailOnce = true;
  let startFailOnce = true;
  const createdServerItems = [];

  const env = loadBundledClientEnv({
    t,
    storageInitial: { 'teamStudio.view': 'board' },
    apiHandler: async (action, input) => {
      if (action === 'catalog') {
        return {
          teams: [], workflows: [],
          teamRevisions: [{ id: 'tr-1', draftId: 't1', revision: 1, team: { name: 'T1', kanbanColumns: [{ id: 'dev', title: 'Dev', role: 'dev' }] } }],
          workflowRevisions: [],
          items: clone(createdServerItems),
          runs: [],
          workspaces: [{ id: 'ws1', path: '/proj', title: 'proj' }],
        };
      }
      if (action === 'session_workspace') return { cwd: '/proj', title: 'proj', workspaces: [{ id: 'ws1', path: '/proj', title: 'proj' }] };
      if (action === 'triage_task') {
        return await new Promise(resolve => { resolveTriage = resolve; });
      }
      if (action === 'save_item') {
        savedCalls.push(clone(input));
        const rec = {
          ...input.item,
          id: input.id || `item-${createdServerItems.length + 1}`,
          revision: (input.expectedRevision ?? 0) + 1,
          status: 'backlog',
          activeRunId: null,
          history: [],
        };
        const idx = createdServerItems.findIndex(it => it.id === rec.id);
        if (idx >= 0) createdServerItems[idx] = rec;
        else createdServerItems.push(rec);
        return clone(rec);
      }
      if (action === 'move_item') {
        if (moveFailOnce) {
          moveFailOnce = false;
          return { __httpError: true, status: 400, error: 'MOVE_AUTOSTART_FAILED' };
        }
        return { id: input.id, status: input.status, revision: input.expectedRevision + 1 };
      }
      if (action === 'start_item') {
        if (startFailOnce) {
          startFailOnce = false;
          return { __httpError: true, status: 400, error: 'START_FAILED_CWD' };
        }
        return { run: { id: 'run-new', itemId: input.id, status: 'queued', snapshot: { item: { title: 'X' }, workflow: { nodes: [] } }, nodes: {}, events: [] } };
      }
      if (action === 'run_status') {
        return { run: { id: input.id, itemId: 'item-2', status: 'queued', snapshot: { item: { title: 'X' }, workflow: { nodes: [] } }, nodes: {}, events: [] }, artifacts: [], messages: [], executions: [], pendingCommands: [] };
      }
      return {};
    },
  });

  // 1. ItemEditor P1-08 & P1-09
  const app = env.mount(env.App, {});
  await app.settle();
  allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('createItem')).props.onClick();
  await app.settle();

  // Fill title, description, criteria
  const titleInput = allNodes(app.tree()).find(n => n.type === 'input' && n.props?.value === '');
  titleInput.props.onChange({ target: { value: 'My Task' } });
  await app.settle();
  const descTa = allNodes(app.tree()).find(n => n.type === 'textarea' && n.props?.value === '');
  descTa.props.onChange({ target: { value: 'Initial desc' } });
  await app.settle();

  // Trigger triage, then edit description while triage is in-flight -> stale response must NOT overwrite!
  allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('triageFindBtn')).props.onClick();
  await app.settle();
  const descWhileRunning = allNodes(app.tree()).find(n => n.type === 'textarea' && n.props?.value === 'Initial desc');
  descWhileRunning.props.onChange({ target: { value: 'Edited while triaging' } });
  await app.settle();
  resolveTriage?.({ suggestedCriteria: 'STALE_CRITERIA', verdict: 'match', summary: 'stale' });
  await app.settle();
  assert.equal(allNodes(app.tree()).some(n => n.props?.value === 'STALE_CRITERIA'), false, 'Stale triage response must not overwrite after user edit');

  // P1-09: Select initial column col:dev, save_item succeeds, move_item fails -> shows itemSavedMoveFailed; retry updates SAME item!
  const colSel = allNodes(app.tree()).find(n => n.type === 'select' && n.props?.['data-item-initial-column'] === 'true');
  colSel.props.onChange({ target: { value: 'col:dev' } });
  await app.settle();
  await allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('saveItem')).props.onClick();
  await app.settle();
  assert.equal(createdServerItems.length, 1);
  assert.ok(allNodes(app.tree()).some(n => String(n.children?.join?.('') ?? '').includes('itemSavedMoveFailed')));

  // Retry save -> must update item-1 (NOT create item-2!)
  await allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('saveItem')).props.onClick();
  await app.settle();
  assert.equal(createdServerItems.length, 1, 'Retry after failed move_item must update existing card without duplicates');
  assert.equal(savedCalls.length, 2);
  assert.equal(savedCalls[1].id, 'item-1');
  app.unmount();

  // 2. Dock P1-08 (sessionId switch) & P1-09 (failed start_item retry updates same card)
  savedCalls.length = 0;
  resolveTriage = null;
  const dock = env.mount(env.Dock, { sessionId: 'sess-A', defaultOpen: true });
  await dock.settle();
  const dockTa = allNodes(dock.tree()).find(n => n.type === 'textarea' && n.props?.placeholder === 'dockTask');
  dockTa.props.onChange({ target: { value: 'Dock Task A' } });
  await dock.settle();
  allNodes(dock.tree()).find(n => n.type === 'button' && n.children?.includes?.('triageFindBtn')).props.onClick();
  await dock.settle();

  // Switch sessionId to sess-B while triage is in-flight
  dock.rerender({ sessionId: 'sess-B', defaultOpen: true });
  await dock.settle();
  const reopenBtn = allNodes(dock.tree()).find(n => n.type === 'button' && n.props?.['aria-expanded'] === false);
  if (reopenBtn) {
    reopenBtn.props.onClick();
    await dock.settle();
  }
  resolveTriage?.({ suggestedCriteria: 'LEAKED_FROM_A', verdict: 'match', summary: 'stale A' });
  await dock.settle();
  assert.equal(allNodes(dock.tree()).some(n => n.props?.value === 'LEAKED_FROM_A'), false, 'Session A triage must not leak into Session B');

  // Submit in sess-B: save_item succeeds, start_item fails -> retry updates existing card without duplicate
  const dockTaB = allNodes(dock.tree()).find(n => n.type === 'textarea' && n.props?.placeholder === 'dockTask');
  dockTaB.props.onChange({ target: { value: 'Dock Task B' } });
  await dock.settle();
  await allNodes(dock.tree()).find(n => n.type === 'button' && n.children?.includes?.('dockSend')).props.onClick();
  await dock.settle();
  assert.equal(createdServerItems.length, 2);
  assert.ok(allNodes(dock.tree()).some(n => String(n.children?.join?.('') ?? '').includes('itemSavedStartFailed')));

  await allNodes(dock.tree()).find(n => n.type === 'button' && n.children?.includes?.('dockSend')).props.onClick();
  await dock.settle();
  assert.equal(createdServerItems.length, 2, 'Retry after failed start_item in Dock must update same item');
  assert.equal(savedCalls.length, 2);
  assert.equal(savedCalls[1].id, 'item-2');
  dock.unmount();
});

// ---------------------------------------------------------------------------
// M2 Iteration 2 Adversarial Remediation Regressions (All 7 Challenger Findings)
// ---------------------------------------------------------------------------
test('M2-R2 (P1-15): branch edit and git toggle-off release abandoned worktree ownership in StudioService and board-extension', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r2-wt-clean-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await writeFile(path.join(repoDir, 'README.md'), '# Clean\n', 'utf8');
  initGitRepo(repoDir);

  // Part A: StudioService save_item branch edit feat/v1 -> feat/v2 releases feat/v1 for Card B
  const f = await createSessionHarness(t, { cwd: repoDir });
  const td = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Git Branch Team',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'developer', title: 'Dev', provider: 'test', model: 'm1', prompt: 'Dev', tools: ['read', 'write'] }],
      kanbanColumns: [
        { id: 'c1', title: 'Code', role: 'developer', autoAdvance: true },
        { id: 'c2', title: 'Verify', role: 'developer', readOnly: true, autoAdvance: false },
      ],
      policy: { mode: 'project-edit' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');

  let cardA = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Card A', description: 'v1', criteria: 'Done', cwd: repoDir, teamRevisionId: pubTeam.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/v1' } },
  }, 'user');
  await f.service.operate('start_item', { id: cardA.id, expectedRevision: cardA.revision }, 'user');
  await waitUntil(() => {
    const it = f.store.table('items').get(cardA.id);
    return it && it.status === 'col:c2' && !it.activeRunId;
  }, 6000);

  // Card A switches feat/v1 -> feat/v2
  cardA = f.store.get('items', cardA.id);
  cardA = await f.service.operate('save_item', {
    id: cardA.id,
    expectedRevision: cardA.revision,
    item: { title: 'Card A', description: 'v2', criteria: 'Done', cwd: repoDir, teamRevisionId: pubTeam.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/v2' } },
  }, 'user');
  const rA2 = await f.service.operate('start_item', { id: cardA.id, expectedRevision: cardA.revision }, 'user');
  await waitUntil(() => {
    const it = f.store.table('items').get(cardA.id);
    return it && it.status === 'col:c2' && !it.activeRunId;
  }, 6000);
  assert.equal(f.store.get('runs', rA2.id).git.branch, 'feat/v2');

  // Card B can now claim abandoned feat/v1 cleanly!
  const cardB = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Card B', description: 'claim v1', criteria: 'Done', cwd: repoDir, teamRevisionId: pubTeam.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/v1' } },
  }, 'user');
  const rB = await f.service.operate('start_item', { id: cardB.id, expectedRevision: cardB.revision }, 'user');
  await waitUntil(() => {
    const it = f.store.table('items').get(cardB.id);
    return it && it.status === 'col:c2' && !it.activeRunId;
  }, 6000);
  assert.equal(f.store.get('runs', rB.id).git.branch, 'feat/v1');

  // Part B: board-extension configure feat/ext-1 -> feat/ext-2 releases feat/ext-1 for Card D
  const extTeam = validateTeamNext({
    name: 'Ext Git Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'executor', title: 'Exec', provider: 'p', model: 'm', prompt: 'Exec', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
  });
  const { service: extSvc } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: repoDir } },
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team: extTeam }],
  });
  const board = createBoardHarness(t, {
    service: extSvc,
    roleRunner: async () => ({ status: 'succeeded', text: 'Done', usedTokens: 5 }),
  });
  await board.ext.start(board.host);
  board.addCard(
    { id: 'be-a', title: 'BE A', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/ext-1', cleanupOnDone: false } },
  );
  await board.ext.handleAction({ action: 'start', taskId: 'be-a', payload: {} });
  await waitUntil(() => board.getCard('be-a')?.status === 'done', 6000);

  await board.ext.handleAction({
    action: 'configure',
    taskId: 'be-a',
    payload: { git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/ext-2', cleanupOnDone: false } },
  });

  board.addCard(
    { id: 'be-b', title: 'BE B', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/ext-1', cleanupOnDone: false } },
  );
  await board.ext.handleAction({ action: 'start', taskId: 'be-b', payload: {} });
  await waitUntil(() => board.getCard('be-b')?.status === 'done', 6000);
  assert.equal(board.getIntegration('be-b').run.git.branch, 'feat/ext-1');
});

test('M2-R2 (P1-15): finalizeRunGitIfNeeded respects CAS and never resurrects worktreeState after git disable/branch change', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r2-fin-race-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await writeFile(path.join(repoDir, 'README.md'), '# Race\n', 'utf8');
  initGitRepo(repoDir);

  const f = await createSessionHarness(t, { cwd: repoDir });
  const td = await f.store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Fin Race Team',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'developer', title: 'Dev', provider: 'test', model: 'm1', prompt: 'Dev', tools: ['read', 'write'] }],
      policy: { mode: 'project-edit' },
    },
  });
  const pubTeam = await f.service.operate('publish', { id: td.id, expectedRevision: td.revision }, 'user');
  const wf = compileStagesToWorkflow({ name: 'Dev' }, [{ id: 'dev', title: 'Dev', role: 'developer', prompt: 'Work', gate: 'none' }]);
  const wd = await f.store.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const pubWf = await f.service.operate('publish_workflow', { id: wd.id, expectedRevision: wd.revision }, 'user');

  let item = await f.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Race Card', description: 'D', criteria: 'C', cwd: repoDir, teamRevisionId: pubTeam.id, workflowRevisionId: pubWf.id, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/race' } },
  }, 'user');
  const run = await f.service.operate('start_item', { id: item.id, expectedRevision: item.revision }, 'user');
  await f.service.waitFor(run.id, AbortSignal.timeout(4000));

  // Trigger finalizeRunGitIfNeeded and immediately mutate store item via saveItem(git.enabled=false) while git finalization is in flight
  item = f.store.get('items', item.id);
  const finPromise = f.service.finalizeRunGitIfNeeded(f.store.get('runs', run.id));
  await f.store.saveItem({
    id: item.id,
    expectedRevision: item.revision,
    item: { title: 'Race Card', description: 'D', criteria: 'C', cwd: repoDir, teamRevisionId: pubTeam.id, workflowRevisionId: pubWf.id, git: { enabled: false } },
  });
  if (finPromise) await finPromise;

  const afterItem = f.store.get('items', item.id);
  assert.equal(afterItem.git?.enabled ?? false, false);
  assert.equal(afterItem.worktreeState, undefined, 'finalizeRunGitIfNeeded must not resurrect worktreeState after git was disabled');
});

test('M2-R2 (P1-15 / P0-02): board-extension git.enabled=true starts in parallel with active non-git write card in same repo', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r2-par-wt-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await writeFile(path.join(repoDir, 'README.md'), '# Parallel\n', 'utf8');
  initGitRepo(repoDir);

  let releaseNonGit = null;
  let nonGitArrived;
  const nonGitReady = new Promise(resolve => { nonGitArrived = resolve; });
  let gitCardRanWhileNonGitActive = false;

  const extTeam = validateTeamNext({
    name: 'Ext Par Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'executor', title: 'Exec', provider: 'p', model: 'm', prompt: 'Exec', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
  });
  const { service: extSvc } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: repoDir } },
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team: extTeam }],
  });

  const board = createBoardHarness(t, {
    service: extSvc,
    roleRunner: async ({ task, cwd }) => {
      if (task.id === 'non-git-1') {
        nonGitArrived();
        await new Promise(resolve => { releaseNonGit = resolve; });
        return { status: 'succeeded', text: 'Non-git done', usedTokens: 5 };
      }
      if (task.id === 'git-par-2') {
        gitCardRanWhileNonGitActive = path.resolve(cwd) !== path.resolve(repoDir);
        return { status: 'succeeded', text: 'Git worktree done', usedTokens: 5 };
      }
      return { status: 'succeeded', text: 'Ok', usedTokens: 5 };
    },
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'non-git-1', title: 'Non-Git Write', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir },
  );
  board.addCard(
    { id: 'git-par-2', title: 'Git Worktree Write', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/par-2', cleanupOnDone: false } },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'non-git-1', payload: {} });
  await nonGitReady;

  await board.ext.handleAction({ action: 'start', taskId: 'git-par-2', payload: {} });
  await waitUntil(() => board.getCard('git-par-2')?.status === 'done', 6000);
  assert.equal(gitCardRanWhileNonGitActive, true, 'git.enabled=true card must execute concurrently in isolated worktree while non-git card holds repoDir');
  assert.notEqual(board.getIntegration('git-par-2').run?.phase, 'queued_wip');

  releaseNonGit();
  await waitUntil(() => board.getCard('non-git-1')?.status === 'done', 6000);
});

test('M2-R2 (P1-11): boundedState enforces 48 KiB cap under large roleDirectives and preserves late when.contains/not_contains across approve_stage', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r2-48k-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stages = [];
  for (let i = 1; i <= 24; i += 1) {
    const id = `st-${String(i).padStart(2, '0')}`;
    if (i === 22) {
      stages.push({ id, title: id, role: 'developer', prompt: 'Do 22', gate: 'human' });
    } else if (i === 23) {
      stages.push({ id, title: id, role: 'developer', prompt: 'Do 23', gate: 'none', when: { type: 'contains', value: 'LATE_MAGIC_TOKEN' } });
    } else if (i === 24) {
      stages.push({ id, title: id, role: 'developer', prompt: 'Do 24', gate: 'none', when: { type: 'not_contains', value: 'SKIP_24_TOKEN' } });
    } else {
      stages.push({ id, title: id, role: 'developer', prompt: `Do ${i}`, gate: 'none' });
    }
  }
  const bigDirectives = Object.fromEntries(stages.map(s => [s.id, 'D'.repeat(1950)]));
  const ranStages = [];

  const bigTeam = validateTeamNext({
    name: 'Orch Big Team',
    coordinatorMode: 'orchestrator',
    coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'developer', provider: 'test', model: 'm1', prompt: 'Dev', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
  });
  const bigWf = compileStagesToWorkflow({ name: '24-Stage Flow' }, stages);
  const { service: bigSvc } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: dir } },
    teams: [{ id: 'team-big', draftId: 'team', revision: 1, team: bigTeam }],
    workflows: [{ id: 'wf-big', draftId: 'wf', revision: 1, workflow: bigWf }],
  });
  const board = createBoardHarness(t, {
    service: bigSvc,
    roleRunner: async ({ stage, isLeadCheck }) => {
      if (isLeadCheck) {
        return { status: 'succeeded', text: 'VERDICT: PASS', verdict: { decision: 'accept', reason: 'Ok' }, usedTokens: 5 };
      }
      if (stage?.id === 'lead-plan') {
        return {
          status: 'succeeded',
          text: `ORCHESTRATOR_PLAN: ${JSON.stringify({ brief: 'B'.repeat(2300), roleDirectives: bigDirectives, skipStageIds: [] })}`,
          usedTokens: 10,
        };
      }
      ranStages.push(stage.id);
      if (stage.id === 'st-22') return { status: 'succeeded', text: `${'X'.repeat(3000)} LATE_MAGIC_TOKEN`, usedTokens: 10 };
      if (stage.id === 'st-23') return { status: 'succeeded', text: `${'Y'.repeat(3000)} SKIP_24_TOKEN`, usedTokens: 10 };
      return { status: 'succeeded', text: `OK ${stage.id}`, usedTokens: 5 };
    },
  });
  await board.ext.start(board.host);
  board.addCard({ id: 'stress-1', title: 'Stress', status: 'todo' }, { teamRevisionId: 'team-big', pipelineId: 'wf-big', policy: 'auto', cwd: dir });

  await board.ext.handleAction({ action: 'start', taskId: 'stress-1', payload: {} });
  await waitUntil(() => board.getIntegration('stress-1')?.run?.phase === 'waiting_stage_approval', 6000);

  const persistedBytes = Buffer.byteLength(JSON.stringify(board.getIntegration('stress-1')), 'utf8');
  assert.ok(persistedBytes <= 48 * 1024, `Persisted state ${persistedBytes} exceeded 48 KiB limit`);

  await board.ext.handleAction({ action: 'approve_stage', taskId: 'stress-1', payload: {} });
  await waitUntil(() => board.getCard('stress-1')?.status === 'done', 6000);

  assert.ok(ranStages.includes('st-23'), 'st-23 (when.contains LATE_MAGIC_TOKEN at offset 3000) must execute after approve_stage');
  assert.equal(ranStages.includes('st-24'), false, 'st-24 (when.not_contains SKIP_24_TOKEN) must skip after st-23 ran');
});

test('M2-R2 (P1-04): SessionFirstDriver.ensureSession refuses agent stuck in repoRoot when workingDirectory.set is absent or fails', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r2-wdset-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wtDir = path.join(dir, '.agents', 'worktrees', 'feat-x');
  await mkdir(wtDir, { recursive: true });

  const makeMockCtx = (setFn) => {
    const agents = new Map();
    return {
      agents,
      ctx: {
        agents: {
          get: id => agents.get(id),
          create: async ({ sessionId, meta }) => {
            const ag = { session: { id: sessionId, identity: { cwd: meta?.cwd } }, cwd: meta?.cwd, meta: { cwd: meta?.cwd }, followup() {}, cancel() {} };
            agents.set(sessionId, ag);
            return { agent: ag };
          },
        },
        agentPresets: { mount: async () => {} },
        workingDirectory: setFn ? { defaultDirectory: dir, set: setFn } : { defaultDirectory: dir },
        tools: { register: () => () => {}, schemas: () => [] },
      },
    };
  };

  // Case 1: workingDirectory.set absent, existing agent stuck in repoRoot
  const m1 = makeMockCtx(null);
  m1.agents.set('sid-stuck', { session: { id: 'sid-stuck', identity: { cwd: dir } }, cwd: dir, meta: { cwd: dir }, followup() {}, cancel() {} });
  const drv1 = new SessionFirstDriver(m1.ctx, { trace: { stateOf: () => ({}) } });
  const res1 = await drv1.ensureSession({
    item: { id: 'it-1', title: 'T', description: 'D', criteria: 'C', cwd: dir, roleSessions: { dev: 'sid-stuck' } },
    team: { name: 'T', coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'L', tools: [] }, roles: [{ name: 'dev', provider: 'p', model: 'm', prompt: 'D', tools: ['read'] }], policy: { mode: 'analysis' } },
    role: { name: 'dev', provider: 'p', model: 'm', prompt: 'D', tools: ['read'] },
    roleKey: 'dev',
    projectRoot: dir,
    worktreeInfo: { repoRoot: dir, worktreePath: wtDir, branch: 'feat-x', baseSha: 'abc', inRepoPool: true },
  });
  assert.equal(res1.reused, false, 'Must not reuse agent stuck in repoRoot when workingDirectory.set is absent');
  assert.equal(path.resolve(res1.agent.cwd), path.resolve(wtDir));

  // Case 2: workingDirectory.set throws
  const m2 = makeMockCtx(async () => { throw new Error('SWITCH_FAILED'); });
  m2.agents.set('sid-throw', { session: { id: 'sid-throw', identity: { cwd: dir } }, cwd: dir, meta: { cwd: dir }, followup() {}, cancel() {} });
  const drv2 = new SessionFirstDriver(m2.ctx, { trace: { stateOf: () => ({}) } });
  const res2 = await drv2.ensureSession({
    item: { id: 'it-2', title: 'T', description: 'D', criteria: 'C', cwd: dir, roleSessions: { dev: 'sid-throw' } },
    team: { name: 'T', coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'L', tools: [] }, roles: [{ name: 'dev', provider: 'p', model: 'm', prompt: 'D', tools: ['read'] }], policy: { mode: 'analysis' } },
    role: { name: 'dev', provider: 'p', model: 'm', prompt: 'D', tools: ['read'] },
    roleKey: 'dev',
    projectRoot: dir,
    worktreeInfo: { repoRoot: dir, worktreePath: wtDir, branch: 'feat-x', baseSha: 'abc', inRepoPool: true },
  });
  assert.equal(res2.reused, false, 'Must not reuse agent when workingDirectory.set throws');
});

test('M2-R2 (P1-06): validateWorkflow rejects unrepresented rogue role/approval/parallel/join nodes when stages is non-empty', () => {
  const base = compileStagesToWorkflow({ name: 'Base' }, [
    { id: 's1', title: 'S1', role: 'developer', prompt: 'Do 1', gate: 'none' },
  ]);
  const withRogue = clone(base);
  withRogue.nodes.splice(2, 0, { id: 'rogue', type: 'role', label: 'Rogue', x: 180, y: 140, config: { role: 'developer', prompt: 'Sneaky' } });
  withRogue.edges = [
    { id: 'e1', source: 'start', target: 's1', when: 'always' },
    { id: 'e2', source: 's1', target: 'rogue', when: 'always' },
    { id: 'e3', source: 'rogue', target: 'end', when: 'always' },
  ];
  assert.throws(() => validateWorkflow(withRogue), /diverge from declared stages/);
});

test('M2-R2 (P1-09 & PipelineEditor): ItemEditor and Dock sync bumped revision when move_item fails during startItem, and PipelineEditor keeps draft on cancelled lossy convert', async t => {
  const serverItems = [];
  const savedCalls = [];
  let moveAttempt = 0;

  const env = loadBundledClientEnv({
    t,
    storageInitial: { 'teamStudio.view': 'board' },
    confirmFn: () => false,
    apiHandler: async (action, input) => {
      if (action === 'catalog') {
        return {
          teams: [], workflows: [],
          teamRevisions: [{ id: 'tr-1', draftId: 't1', revision: 1, team: { name: 'T1', kanbanColumns: [{ id: 'c1', title: 'Code', role: 'dev' }] } }],
          workflowRevisions: [],
          items: clone(serverItems),
          runs: [],
          workspaces: [{ id: 'ws1', path: '/proj', title: 'proj' }],
        };
      }
      if (action === 'session_workspace') return { cwd: '/proj', title: 'proj', workspaces: [{ id: 'ws1', path: '/proj', title: 'proj' }] };
      if (action === 'save_item') {
        savedCalls.push(clone(input));
        const existing = input.id ? serverItems.find(it => it.id === input.id) : null;
        if (existing && existing.revision !== input.expectedRevision) {
          return { __httpError: true, status: 409, error: 'STALE_REVISION: moveConflict' };
        }
        const rec = {
          ...input.item,
          id: existing?.id || `item-created-${serverItems.length + 1}`,
          revision: (existing?.revision ?? 0) + 1,
          status: existing?.status ?? 'backlog',
          activeRunId: null,
          history: [],
        };
        if (existing) Object.assign(existing, rec);
        else serverItems.push(rec);
        return clone(rec);
      }
      if (action === 'move_item') {
        moveAttempt += 1;
        const target = serverItems.find(it => it.id === input.id);
        if (!target || target.revision !== input.expectedRevision) {
          return { __httpError: true, status: 409, error: 'STALE_REVISION' };
        }
        // Simulate StudioService.move_item: store.moveItem commits revision+1 & status BEFORE startItem throws!
        target.revision += 1;
        target.status = input.status;
        if (moveAttempt === 1) {
          return { __httpError: true, status: 409, error: 'CWD_WRITE_CONFLICT' };
        }
        return clone(target);
      }
      return {};
    },
  });

  // 1. ItemEditor: move_item bumps revision 1 -> 2 before throwing CWD_WRITE_CONFLICT; retry Save sends expectedRevision: 2
  const app = env.mount(env.App, {});
  await app.settle();
  allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('createItem')).props.onClick();
  await app.settle();
  allNodes(app.tree()).find(n => n.type === 'input' && n.props?.value === '').props.onChange({ target: { value: 'Partial Move Task' } });
  await app.settle();
  allNodes(app.tree()).find(n => n.type === 'textarea' && n.props?.value === '').props.onChange({ target: { value: 'Desc' } });
  await app.settle();
  allNodes(app.tree()).find(n => n.type === 'select' && n.props?.['data-item-initial-column'] === 'true').props.onChange({ target: { value: 'col:c1' } });
  await app.settle();

  await allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('saveItem')).props.onClick();
  await app.settle();
  assert.equal(serverItems.length, 1);
  assert.equal(serverItems[0].revision, 2);

  // Retry Save: must succeed with expectedRevision: 2 and NO STALE_REVISION / duplicate!
  await allNodes(app.tree()).find(n => n.type === 'button' && n.children?.includes?.('saveItem')).props.onClick();
  await app.settle();
  assert.equal(serverItems.length, 1);
  assert.equal(savedCalls.length, 2);
  assert.equal(savedCalls[1].id, 'item-created-1');
  assert.equal(savedCalls[1].expectedRevision, 2);
  assert.equal(serverItems[0].revision, 3);
  app.unmount();

  // 2. Dock.saveToStudioBoard: move_item bumps revision 1 -> 2 before throwing; retry sends expectedRevision: 2
  const dock = env.mount(env.Dock, { sessionId: 'sess-r2', defaultOpen: true });
  await dock.settle();
  allNodes(dock.tree()).find(n => n.type === 'textarea' && n.props?.placeholder === 'dockTask').props.onChange({ target: { value: 'Dock Partial Move' } });
  await dock.settle();
  const dockColSel = allNodes(dock.tree()).find(n => n.type === 'select' && n.props?.['data-dock-kanban-column'] === 'true');
  assert.ok(dockColSel, 'Dock must render data-dock-kanban-column select when team has kanbanColumns');
  dockColSel.props.onChange({ target: { value: 'col:c1' } });
  await dock.settle();
  const toBoardBtn = allNodes(dock.tree()).find(n => n.type === 'button' && n.children?.includes?.('dockSaveStudioBoard'));
  assert.ok(toBoardBtn, 'Dock must render dockSaveStudioBoard button');
  moveAttempt = 0;
  await toBoardBtn.props.onClick();
  await dock.settle();
  assert.equal(serverItems.length, 2);
  assert.equal(serverItems[1].revision, 2);
  const retryToBoardBtn = allNodes(dock.tree()).find(n => n.type === 'button' && n.children?.includes?.('dockSaveStudioBoard'));
  assert.ok(retryToBoardBtn, 'Dock must still render dockSaveStudioBoard button on retry');
  await retryToBoardBtn.props.onClick();
  await dock.settle();
  assert.equal(serverItems.length, 2);
  assert.equal(savedCalls.at(-1).id, 'item-created-2');
  assert.equal(savedCalls.at(-1).expectedRevision, 2);
  dock.unmount();

  // 3. PipelineEditor: checkCmdDrafts preserved when lossy DAG convert confirm is cancelled
  const { h, mount, React, unmountAll } = createMiniReact();
  t.after(() => unmountAll());
  globalThis.window = { confirm: () => false };
  const PipelineEditor = createPipelineEditor({
    React,
    h,
    t: k => k,
    helpers: {
      button: (label, onClick, props = {}) => h('button', { ...props, onClick }, label),
      field: (label, value, onChange, props = {}) => h('input', { ...props, value, onChange: e => onChange(e.target.value) }),
      area: (label, value, onChange, props = {}) => h('textarea', { ...props, value, onChange: e => onChange(e.target.value) }),
      choose: () => null,
    },
    call: async () => ({}),
  });
  const lossyWf = {
    name: 'Lossy',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'r1', type: 'role', label: 'R1', x: 100, y: 0, config: { role: 'developer', prompt: 'P', maxAttempts: 2 } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [{ id: 'e1', source: 'start', target: 'r1', when: 'always' }, { id: 'e2', source: 'r1', target: 'end', when: 'always' }],
  };
  const peMount = mount(() => {
    const [rec, setRec] = React.useState({ id: 'wf-lossy', revision: 1, workflow: lossyWf });
    const [dirty, setDirty] = React.useState(false);
    return h(PipelineEditor, { data: { teams: [], teamRevisions: [], workflowRevisions: [] }, record: rec, setRecord: setRec, dirty, setDirty, busy: false, work: fn => fn(), reload: async () => {} });
  });
  await peMount.settle();
  const cmdInput = allNodes(peMount.tree()).find(n => n.type === 'input' && n.props?.['data-stage-check-command'] === 'r1');
  cmdInput.props.onChange({ target: { value: 'npm test' } });
  await peMount.settle();
  const cmdInput2 = allNodes(peMount.tree()).find(n => n.type === 'input' && n.props?.['data-stage-check-command'] === 'r1');
  cmdInput2.props.onBlur();
  await peMount.settle();
  const cmdInputAfterCancel = allNodes(peMount.tree()).find(n => n.type === 'input' && n.props?.['data-stage-check-command'] === 'r1');
  assert.equal(cmdInputAfterCancel.props.value, 'npm test', 'checkCmdDrafts must be preserved when lossy DAG convert confirm is cancelled');
});

test('M2-R3 (P1-15): board-extension executeCardPipeline rolls back newly created worktree and clears run.git without drainWipQueue spin when acquireExternalCwdLock fails', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r3-rb-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await writeFile(path.join(repoDir, 'README.md'), '# Rollback\n', 'utf8');
  initGitRepo(repoDir);

  let acquireCalls = 0;
  const locks = new Map();
  const extTeam = validateTeamNext({
    name: 'Ext Rollback Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'executor', title: 'Exec', provider: 'p', model: 'm', prompt: 'Exec', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
  });
  const { service: extSvc, store: extStore } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: repoDir } },
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team: extTeam }],
  });
  const origListLocks = extStore.listExternalCwdLocks.bind(extStore);
  const expectedWtDir = path.join(repoDir, '.agents', 'worktrees', 'feat', 'rollback-test');
  let holderReleased = false;
  extStore.listExternalCwdLocks = () => [
    ...origListLocks(),
    ...(!holderReleased ? [{ taskId: 'sim-holder', cwd: expectedWtDir, cwdKey: expectedWtDir.replace(/\\/g, '/').toLowerCase(), isWriteTeam: true }] : []),
  ];
  const origAdmit = extStore.admitRun.bind(extStore);
  extStore.admitRun = async (arg) => {
    if (arg?.snapshot?.item?.externalTaskId === 'rb-1') acquireCalls += 1;
    try {
      return await origAdmit(arg);
    } catch (err) {
      throw err;
    }
  };

  const board = createBoardHarness(t, {
    service: extSvc,
    roleRunner: async () => ({ status: 'succeeded', text: 'Done', usedTokens: 5 }),
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'rb-1', title: 'Rollback Card 1', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/rollback-test', cleanupOnDone: false } },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'rb-1', payload: {} });
  await waitUntil(() => board.getIntegration('rb-1')?.run?.phase === 'queued_wip', 5000);
  await new Promise(r => setTimeout(r, 150));

  assert.equal(acquireCalls, 1, 'drainWipQueue must not immediately re-enter the just-rolled-back taskId in an endless loop');
  assert.equal(existsSync(expectedWtDir), false, 'Newly created worktree directory must be removed on rollback');
  assert.equal(board.getIntegration('rb-1')?.run?.git, undefined, 'run.git must be cleared after worktree rollback');

  // Second card on the same branch must succeed without phantom WORKTREE_OWNERSHIP_CONFLICT
  holderReleased = true;
  board.addCard(
    { id: 'rb-2', title: 'Rollback Card 2', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/rollback-test', cleanupOnDone: false } },
  );
  await board.ext.handleAction({ action: 'start', taskId: 'rb-2', payload: {} });
  await waitUntil(() => board.getCard('rb-2')?.status === 'done', 6000);
  assert.equal(board.getIntegration('rb-2')?.run?.git?.branch, 'feat/rollback-test');
});

test('M2-R3 (P1-15): board-extension handleAction(configure) invalidates run.git and frees poolA worktree when worktreeBaseDir changes poolA -> poolB', async t => {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r3-pool-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const repoDir = path.join(baseDir, 'repo');
  const poolA = path.join(baseDir, 'poolA');
  const poolB = path.join(baseDir, 'poolB');
  await mkdir(repoDir, { recursive: true });
  await mkdir(poolA, { recursive: true });
  await mkdir(poolB, { recursive: true });
  await writeFile(path.join(repoDir, 'README.md'), '# Pool Switch\n', 'utf8');
  initGitRepo(repoDir);

  const extTeam = validateTeamNext({
    name: 'Ext Pool Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'executor', title: 'Exec', provider: 'p', model: 'm', prompt: 'Exec', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
  });
  const { service: extSvc } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: repoDir } },
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team: extTeam }],
  });

  const board = createBoardHarness(t, {
    service: extSvc,
    roleRunner: async () => ({ status: 'succeeded', text: 'Ok', usedTokens: 5 }),
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'pool-1', title: 'Pool Card', status: 'todo' },
    {
      teamRevisionId: 'team-r1',
      pipelineId: 'preset:quick',
      policy: 'review',
      cwd: repoDir,
      git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/pool', worktreeBaseDir: poolA, cleanupOnDone: false },
    },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'pool-1', payload: {} });
  await waitUntil(() => board.getIntegration('pool-1')?.run?.phase === 'waiting_review', 6000);

  const wtPoolA = board.getIntegration('pool-1')?.run?.git?.worktreePath;
  assert.ok(wtPoolA && wtPoolA.startsWith(poolA), `Expected worktree in poolA, got ${wtPoolA}`);
  assert.equal(existsSync(wtPoolA), true);

  await board.ext.handleAction({
    action: 'configure',
    taskId: 'pool-1',
    payload: {
      git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/pool', worktreeBaseDir: poolB, cleanupOnDone: false },
    },
  });

  assert.equal(board.getIntegration('pool-1')?.run?.git, undefined, 'run.git must be cleared when worktreeBaseDir changes poolA -> poolB');
  assert.equal(existsSync(wtPoolA), false, 'Old poolA worktree must be removed when worktreeBaseDir changes to poolB');

  await board.ext.handleAction({ action: 'start', taskId: 'pool-1', payload: {} });
  await waitUntil(() => board.getIntegration('pool-1')?.run?.phase === 'waiting_review' && Boolean(board.getIntegration('pool-1')?.run?.git?.worktreePath), 6000);
  const wtPoolB = board.getIntegration('pool-1')?.run?.git?.worktreePath;
  assert.ok(wtPoolB && wtPoolB.startsWith(poolB), `Expected new worktree in poolB, got ${wtPoolB}`);
  assert.equal(existsSync(wtPoolB), true);
});

test('M2-R4 (P1-15): two non-git cards on separate CWDs rejected by acquireExternalCwdLock settle into queued_wip without ping-pong and drain on release', async t => {
  const dir1 = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r4-ng1-'));
  const dir2 = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r4-ng2-'));
  t.after(() => Promise.all([rm(dir1, { recursive: true, force: true }), rm(dir2, { recursive: true, force: true })]));

  let lockHolderActive = true;
  const acquireSeq = [];
  const locks = new Map();
  const subListeners = new Set();

  const extTeam = validateTeamNext({
    name: 'NonGit PingPong Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'executor', title: 'Exec', provider: 'p', model: 'm', prompt: 'Exec', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
  });
  const { service: extSvc, store: extStore } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: dir1 } },
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team: extTeam }],
  });
  const origListLocks = extStore.listExternalCwdLocks.bind(extStore);
  extStore.listExternalCwdLocks = () => [
    ...origListLocks(),
    ...(lockHolderActive ? [
      { taskId: 'sim-holder-1', cwd: dir1, cwdKey: dir1.replace(/\\/g, '/').toLowerCase(), isWriteTeam: true },
      { taskId: 'sim-holder-2', cwd: dir2, cwdKey: dir2.replace(/\\/g, '/').toLowerCase(), isWriteTeam: true },
    ] : []),
  ];
  const origAdmit = extStore.admitRun.bind(extStore);
  extStore.admitRun = async (arg) => {
    const extId = arg?.snapshot?.item?.externalTaskId;
    if (extId) acquireSeq.push(extId);
    return origAdmit(arg);
  };

  const board = createBoardHarness(t, {
    service: extSvc,
    roleRunner: async () => ({ status: 'succeeded', text: 'Done', usedTokens: 5 }),
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'ng-1', title: 'NG 1', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir1 },
  );
  board.addCard(
    { id: 'ng-2', title: 'NG 2', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir2 },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'ng-1', payload: {} });
  await board.ext.handleAction({ action: 'start', taskId: 'ng-2', payload: {} });
  await waitUntil(
    () =>
      board.getIntegration('ng-1')?.run?.phase === 'queued_wip' &&
      board.getIntegration('ng-2')?.run?.phase === 'queued_wip',
    4000,
  );
  await new Promise(r => setTimeout(r, 250));

  assert.equal(acquireSeq.length, 2, `Expected exactly 2 acquire calls (no ping-pong), got ${acquireSeq.join(' -> ')}`);
  assert.deepEqual(acquireSeq, ['ng-1', 'ng-2']);
  assert.equal(board.getIntegration('ng-1')?.run?.wipKind, 'cwd_conflict');
  assert.equal(board.getIntegration('ng-2')?.run?.wipKind, 'cwd_conflict');

  lockHolderActive = false;
  extSvc.emit({});

  await waitUntil(
    () => board.getCard('ng-1')?.status === 'done' && board.getCard('ng-2')?.status === 'done',
    6000,
  );
  assert.equal(acquireSeq.length, 4);
});

test('M2-R4 (P1-15): two git worktree cards on separate branches rejected by acquireExternalCwdLock do not ping-pong and drain on settled', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r4-gitpp-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await writeFile(path.join(repoDir, 'README.md'), '# Git PingPong\n', 'utf8');
  initGitRepo(repoDir);

  let lockHolderActive = true;
  const acquireSeq = [];
  const locks = new Map();

  const extTeam = validateTeamNext({
    name: 'Git PingPong Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'executor', title: 'Exec', provider: 'p', model: 'm', prompt: 'Exec', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
  });
  const wt1 = path.join(repoDir, '.agents', 'worktrees', 'feat', 'pp-1');
  const wt2 = path.join(repoDir, '.agents', 'worktrees', 'feat', 'pp-2');
  const { service: extSvc, store: extStore } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: repoDir } },
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team: extTeam }],
  });
  const origListLocks = extStore.listExternalCwdLocks.bind(extStore);
  extStore.listExternalCwdLocks = () => [
    ...origListLocks(),
    ...(lockHolderActive ? [
      { taskId: 'sim-holder-1', cwd: wt1, cwdKey: wt1.replace(/\\/g, '/').toLowerCase(), isWriteTeam: true },
      { taskId: 'sim-holder-2', cwd: wt2, cwdKey: wt2.replace(/\\/g, '/').toLowerCase(), isWriteTeam: true },
    ] : []),
  ];
  const origAdmit = extStore.admitRun.bind(extStore);
  extStore.admitRun = async (arg) => {
    const extId = arg?.snapshot?.item?.externalTaskId;
    if (extId) acquireSeq.push(extId);
    return origAdmit(arg);
  };

  const board = createBoardHarness(t, {
    service: extSvc,
    roleRunner: async () => ({ status: 'succeeded', text: 'Done', usedTokens: 5 }),
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'pp-1', title: 'PP 1', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/pp-1', cleanupOnDone: false } },
  );
  board.addCard(
    { id: 'pp-2', title: 'PP 2', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/pp-2', cleanupOnDone: false } },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'pp-1', payload: {} });
  await board.ext.handleAction({ action: 'start', taskId: 'pp-2', payload: {} });
  await waitUntil(
    () =>
      acquireSeq.length >= 2 &&
      board.getIntegration('pp-1')?.run?.phase === 'queued_wip' &&
      board.getIntegration('pp-2')?.run?.phase === 'queued_wip',
    8000,
  );
  await new Promise(r => setTimeout(r, 1500));

  assert.equal(acquireSeq.length, 2, `Expected exactly 2 acquire calls (no git ping-pong), got ${acquireSeq.join(' -> ')}`);
  assert.deepEqual(acquireSeq, ['pp-1', 'pp-2']);
  assert.equal(existsSync(wt1), false);
  assert.equal(existsSync(wt2), false);
  assert.equal(board.getIntegration('pp-1')?.run?.git, undefined);
  assert.equal(board.getIntegration('pp-2')?.run?.git, undefined);

  lockHolderActive = false;
  board.host.emitSettled({ taskId: 'external-holder', outcome: 'succeeded' });

  await waitUntil(
    () => board.getCard('pp-1')?.status === 'done' && board.getCard('pp-2')?.status === 'done',
    10000,
  );
  assert.equal(acquireSeq.length, 4);
  assert.equal(board.getIntegration('pp-1')?.run?.git?.branch, 'feat/pp-1');
  assert.equal(board.getIntegration('pp-2')?.run?.git?.branch, 'feat/pp-2');
});

test('M2-R4 (P1-15): other-1 (review) draining during rb-1 finally does not re-trigger rb-1 prematurely while lock holder is active', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r4-2028-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await writeFile(path.join(repoDir, 'README.md'), '# Isolation 2028\n', 'utf8');
  initGitRepo(repoDir);

  let lockHolderActive = true;
  let rb1Calls = 0;
  const callLog = [];
  const locks = new Map();
  const subListeners = new Set();

  const extTeam = validateTeamNext({
    name: 'Isolation 2028 Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'executor', title: 'Exec', provider: 'p', model: 'm', prompt: 'Exec', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
  });
  const rb1Wt = path.join(repoDir, '.agents', 'worktrees', 'feat', 'rb-12b');
  const { service: extSvc, store: extStore } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: repoDir } },
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team: extTeam }],
  });
  const origListLocks = extStore.listExternalCwdLocks.bind(extStore);
  extStore.listExternalCwdLocks = () => [
    ...origListLocks(),
    ...(lockHolderActive ? [{ taskId: 'sim-holder-rb1', cwd: rb1Wt, cwdKey: rb1Wt.replace(/\\/g, '/').toLowerCase(), isWriteTeam: true }] : []),
  ];
  const origAdmit = extStore.admitRun.bind(extStore);
  extStore.admitRun = async (arg) => {
    const extId = arg?.snapshot?.item?.externalTaskId;
    if (extId) callLog.push(extId);
    if (extId === 'rb-1') rb1Calls += 1;
    return origAdmit(arg);
  };

  const board = createBoardHarness(t, {
    service: extSvc,
    roleRunner: async ({ task }) => {
      if (task.id === 'other-1') {
        await new Promise(r => setTimeout(r, 100));
      }
      return { status: 'succeeded', text: `Done ${task.id}`, usedTokens: 5 };
    },
  });
  await board.ext.start(board.host);

  board.addCard(
    { id: 'rb-1', title: 'RB 1', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir, git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/rb-12b', cleanupOnDone: false } },
  );
  board.addCard(
    { id: 'other-1', title: 'Other 1', status: 'todo' },
    {
      teamRevisionId: 'team-r1',
      pipelineId: 'preset:quick',
      policy: 'review',
      cwd: repoDir,
      git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/other-12b', cleanupOnDone: false },
      run: { active: false, phase: 'queued_wip', queuedAt: Date.now() + 100 },
    },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'rb-1', payload: {} });
  await board.ext.handleAction({ action: 'start', taskId: 'other-1', payload: {} });
  await waitUntil(
    () =>
      board.getIntegration('other-1')?.run?.phase === 'waiting_review' &&
      board.getIntegration('rb-1')?.run?.phase === 'queued_wip',
    8000,
  );
  await new Promise(r => setTimeout(r, 2000));

  assert.equal(rb1Calls, 1, `rb-1 must NOT re-trigger while lock holder active (log=${callLog.join(',')})`);
  assert.deepEqual(callLog, ['rb-1', 'other-1']);
  assert.equal(existsSync(rb1Wt), false);
  assert.equal(board.getIntegration('rb-1')?.run?.git, undefined);
  assert.equal(board.getIntegration('other-1')?.run?.reviewPending, true);

  lockHolderActive = false;
  extSvc.emit({});

  await waitUntil(() => board.getCard('rb-1')?.status === 'done', 8000);
  assert.equal(rb1Calls, 2);
});

test('M2-R5 (P1-15): board-extension does not strand git worktree card in queued_wip when external lock releases during async removeCardWorktree rollback', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r5-rb-race-'));
  const dirB = await mkdtemp(path.join(os.tmpdir(), 'ts-m2r5-ng-race-'));
  t.after(() => Promise.all([
    rm(repoDir, { recursive: true, force: true }),
    rm(dirB, { recursive: true, force: true }),
  ]));
  await writeFile(path.join(repoDir, 'README.md'), '# Rollback Race\n', 'utf8');
  initGitRepo(repoDir);

  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => clone(persisted),
      set: async v => { persisted = clone(v); },
    },
  });
  const td = await store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'Rollback Race Team',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', title: 'Lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
      roles: [{ name: 'executor', title: 'Exec', provider: 'p', model: 'm', prompt: 'Exec', tools: ['read', 'write'] }],
      policy: { mode: 'project-edit' },
    },
  });
  const pubTeam = await store.publishTeam({ id: td.id, expectedRevision: td.revision });

  const subListeners = new Set();
  const origAcquire = store.acquireExternalCwdLock.bind(store);
  const targetWtDir = path.join(repoDir, '.agents', 'worktrees', 'feat', 'rb-race');
  await store.acquireExternalCwdLock({ taskId: 'ext-holder-git', cwd: targetWtDir, isWriteTeam: true });

  let gitAcquireCount = 0;
  let ngAcquireCount = 0;
  let gitReleasedDuringRollback = false;
  let ngReleasedDuringAcquire = false;

  const origAdmit = store.admitRun.bind(store);
  const extSvc = new StudioService({
    root: {},
    on: () => () => {},
    get: () => undefined,
    agentPresets: { composedPreset: () => undefined, mount: async () => {}, list: async () => [] },
    workingDirectory: { defaultDirectory: repoDir },
    llm: { listProviders: () => [{ id: 'p', name: 'P' }], listModels: async () => [{ id: 'm', name: 'M' }], resolveModelInfo: async () => ({}), resolveCallConfig: async v => v },
    logger: { warn() {}, error() {} },
  }, { store, sessionFirst: true });
  t.after(() => extSvc.close());

  store.admitRun = async (arg) => {
    const extId = arg?.snapshot?.item?.externalTaskId;
    if (extId === 'rb-race') {
      gitAcquireCount += 1;
      try {
        return await origAdmit(arg);
      } catch (err) {
        if (gitAcquireCount === 1 && /CWD_WRITE_CONFLICT/.test(err.message)) {
          setTimeout(async () => {
            await store.releaseExternalCwdLock('ext-holder-git');
            gitReleasedDuringRollback = true;
            extSvc.emit({});
          }, 20);
        }
        throw err;
      }
    }
    if (extId === 'ng-race') {
      ngAcquireCount += 1;
      if (ngAcquireCount === 1) {
        await origAcquire({ taskId: 'ext-holder-ng', cwd: dirB, isWriteTeam: true });
      }
      try {
        return await origAdmit(arg);
      } catch (err) {
        if (ngAcquireCount === 1 && /CWD_WRITE_CONFLICT/.test(err.message)) {
          setTimeout(async () => {
            await store.releaseExternalCwdLock('ext-holder-ng');
            ngReleasedDuringAcquire = true;
            extSvc.emit({});
          }, 15);
          await new Promise(r => setTimeout(r, 45));
        }
        throw err;
      }
    }
    return origAdmit(arg);
  };

  const board = createBoardHarness(t, {
    service: extSvc,
    roleRunner: async ({ task }) => ({ status: 'succeeded', text: `Done ${task.id}`, usedTokens: 5 }),
  });
  await board.ext.start(board.host);

  // Part A: git worktree card whose external lock releases + emits subscribe() during removeCardWorktree rollback
  board.addCard(
    { id: 'rb-race', title: 'RB Race', status: 'todo' },
    {
      teamRevisionId: pubTeam.id,
      pipelineId: 'preset:quick',
      policy: 'auto',
      cwd: repoDir,
      git: { enabled: true, repoRoot: repoDir, baseRef: 'main', branch: 'feat/rb-race', cleanupOnDone: false },
    },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'rb-race', payload: {} });
  await waitUntil(() => board.getCard('rb-race')?.status === 'done', 10000);
  assert.equal(gitReleasedDuringRollback, true);
  assert.equal(gitAcquireCount, 2, `rb-race must retry once after rollback wake (got ${gitAcquireCount})`);
  assert.equal(board.getIntegration('rb-race')?.run?.phase, 'done');
  assert.equal(board.getIntegration('rb-race')?.run?.git?.branch, 'feat/rb-race');
  assert.equal(existsSync(targetWtDir), true);

  // Part B: non-git card whose external lock releases + emits subscribe() while acquireCwdLock is in flight
  board.addCard(
    { id: 'ng-race', title: 'NG Race', status: 'todo' },
    {
      teamRevisionId: pubTeam.id,
      pipelineId: 'preset:quick',
      policy: 'auto',
      cwd: dirB,
    },
  );

  await board.ext.handleAction({ action: 'start', taskId: 'ng-race', payload: {} });
  await waitUntil(() => board.getCard('ng-race')?.status === 'done', 8000);
  assert.equal(ngReleasedDuringAcquire, true);
  assert.equal(ngAcquireCount, 2, `ng-race must retry once after mid-acquire wake (got ${ngAcquireCount})`);
  assert.equal(board.getIntegration('ng-race')?.run?.phase, 'done');
  assert.deepEqual(store.listExternalCwdLocks(), []);
});
