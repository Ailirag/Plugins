import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createUnifiedService } from './helpers/unified-board-harness.js';
import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { compileStagesToWorkflow, compileWorkflowWithCoordinator } from '../pipeline-recipes.js';
import { resolveStageAgentPolicy, DELEGATION_TOOLS_DENY, isReadOnlyBlockedMcpTool } from '../policy-tools.js';
import { SessionFirstDriver, resolveCriteriaVisibility } from '../session-driver.js';
import { contentHash } from '../definitions.js';
import { createPipelineEditor } from '../client-pipeline-editor.js';
import { createTeamEditor } from '../client-team-editor.js';
import { createBoardSeats } from '../client-board-seats.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';

const clone = value => JSON.parse(JSON.stringify(value));

async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 8));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeRole(name, overrides = {}) {
  return {
    name,
    title: name,
    provider: 'openai-codex',
    model: 'gpt-6-astra',
    tools: ['read', 'glob', 'grep', 'write', 'edit'],
    prompt: `Role ${name} prompt.`,
    ...overrides,
  };
}

function makeTeam(overrides = {}) {
  return {
    name: 'M3 Team',
    policy: { mode: 'project-edit' },
    coordinatorMode: 'none',
    coordinator: makeRole('lead', { tools: ['read', 'glob', 'grep'] }),
    roles: [
      makeRole('analyst', { tools: ['read', 'glob', 'grep'] }),
      makeRole('developer', { tools: ['read', 'glob', 'grep', 'write', 'edit'] }),
      makeRole('reviewer', { tools: ['read', 'glob', 'grep'] }),
    ],
    limits: {
      maxSteps: 60,
      timeoutSeconds: 300,
      maxMessages: 20,
      maxParallel: 3,
      maxAttempts: 2,
      maxTokens: 4096,
      maxTotalTokens: 100000,
    },
    ...overrides,
  };
}

function makeBoardHarness(t, { teams = [], workflows = [], roleRunner, checkRunner, cwd } = {}) {
  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();
  const deletedListeners = new Set();

  const { store, service, ctx, publishTeamRevision, publishWorkflowRevision } = createUnifiedService(t, {
    teams,
    workflows,
    roleRunner,
    checkRunner,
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
      return { tasks: [...tasks.values()].map(clone) };
    },
  };

  const host = {
    tasks: {
      list: () => [...tasks.values()].map(clone),
      get: (id) => {
        const cur = tasks.get(id);
        return cur ? clone(cur) : undefined;
      },
      async setStatus(taskId, status) {
        const cur = tasks.get(taskId);
        if (!cur) return;
        const prev = cur.status;
        cur.status = status;
        cur.updatedAt = Date.now();
        if (prev !== status) emitStatus(taskId, prev, status);
      },
    },
    integration: {
      read: (taskId) => clone(integrations.get(taskId) ?? {}),
      write: (taskId, payload) => {
        const copy = clone(payload);
        integrations.set(taskId, copy);
        const cur = tasks.get(taskId);
        if (cur) cur.integrations = { ...(cur.integrations ?? {}), [EXTENSION_ID]: copy };
        return copy;
      },
    },
    events: {
      onStatusChanged(cb) { statusListeners.add(cb); return () => statusListeners.delete(cb); },
      onExecutionSettled(cb) { settledListeners.add(cb); return () => settledListeners.delete(cb); },
      onTaskDeleted(cb) { deletedListeners.add(cb); return () => deletedListeners.delete(cb); },
    },
    publish() {},
  };

  const ext = createBoardExtension({ ctx, service, taskBoard, roleRunner, pollIntervalMs: 5 });
  t.after(async () => { await ext.stop().catch(() => {}); });

  return {
    store,
    service,
    host,
    ext,
    publishTeamRevision,
    publishWorkflowRevision,
    addCard(task, extData) {
      const copy = {
        workspaceId: 'ws-1',
        id: task.id,
        title: task.title ?? task.id,
        description: task.description ?? 'Task description',
        status: task.status ?? 'backlog',
        updatedAt: Date.now(),
        integrations: extData ? { [EXTENSION_ID]: clone(extData) } : {},
        ...task,
      };
      tasks.set(copy.id, copy);
      if (extData) integrations.set(copy.id, clone(extData));
      return copy;
    },
    moveCard(taskId, status) {
      const cur = tasks.get(taskId);
      if (!cur) throw new Error(`Unknown card ${taskId}`);
      const prev = cur.status;
      cur.status = status;
      cur.updatedAt = Date.now();
      if (prev !== status) emitStatus(taskId, prev, status);
    },
    getCard(taskId) {
      return tasks.get(taskId);
    },
    getExt(taskId) {
      return integrations.get(taskId);
    },
  };
}

async function createSessionDriverHarness(t, dir, { onTurn } = {}) {
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => clone(persisted),
      set: async (val) => { persisted = clone(val); },
    },
  });
  const liveAgents = new Map();
  const sessionEvents = new Map();
  const createdSessions = [];
  const spawnedPresets = [];
  const permissionCalls = [];
  const projectionRegistrations = [];
  const globalHooks = new Map();
  const registeredTools = new Map();
  const workspacesByPath = new Map();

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
    let selection = { provider: 'openai-codex', model: 'gpt-6-astra' };
    const agent = {
      id: sessionId,
      session,
      cwd: sessionCwd,
      meta: { cwd: sessionCwd, agentPreset },
      status: 'idle',
      disposed: false,
      model: { current: () => clone(selection), select: (v) => { selection = clone(v); } },
      ctx: {
        on(name, fn) { if (!hooks.has(name)) hooks.set(name, new Set()); hooks.get(name).add(fn); return () => hooks.get(name).delete(fn); },
        emit(name, payload) { for (const fn of [...(hooks.get(name) ?? [])]) fn(payload); },
      },
      cancel() { agent.status = 'idle'; agent.ctx.emit('agent/status', { agent, status: 'idle' }); },
      async callTool(name, args) { return registeredTools.get(name).definition.execute(args, { agent }); },
      followup(msg) { void runSimulatedTurn(agent, msg); },
      async dispose() { agent.disposed = true; liveAgents.delete(sessionId); },
    };
    liveAgents.set(sessionId, agent);
    return agent;
  }
  async function runSimulatedTurn(agent, msg) {
    const text = (msg?.content ?? []).map((b) => b.text).join('\n');
    agent.status = 'running';
    pushSessionEvent(agent.session, 'turn/start', {});
    pushSessionEvent(agent.session, 'request/header', { header: { config: agent.model.current() } });
    agent.ctx.emit('agent/status', { agent, status: 'running' });
    try {
      const outcome = await onTurn({ agent, sessionId: agent.session.id, text, pushEvent: (tp, d) => pushSessionEvent(agent.session, tp, d) });
      if (outcome?.text) {
        pushSessionEvent(agent.session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: outcome.text }] } });
      }
      pushSessionEvent(agent.session, 'turn/end', { reason: { kind: 'completed' } });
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
        workspacesByPath.set(key, { id: `ws-${workspacesByPath.size + 1}`, path: key, title: title || path.basename(key), sessionIds: [], async attachSession(sid) { if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid); } });
      }
      return workspacesByPath.get(key);
    },
    list: () => [...workspacesByPath.values()],
    get: (id) => [...workspacesByPath.values()].find((ws) => ws.id === id),
    archivedSessionIds: [],
    async archiveSession(sid) { if (!this.archivedSessionIds.includes(sid)) this.archivedSessionIds.push(sid); },
  };
  const sessionController = {
    async create({ sessionId, workspaceId, cwd: createCwd, agentPreset }) {
      const ws = workspaceId ? workspaceRegistry.get(workspaceId) : null;
      const effCwd = ws?.path ?? createCwd ?? dir;
      const agent = makeAgent({ sessionId, cwd: effCwd, agentPreset });
      createdSessions.push({ sessionId, workspaceId, cwd: effCwd, agentPreset });
      if (ws) await ws.attachSession(sessionId);
      for (const fn of globalHooks.get('agent/created') ?? []) await fn({ agent });
      return { sessionId, agentPreset };
    },
    async resolveAgent(sessionId) { const agent = liveAgents.get(sessionId); return agent ? { agent } : { error: { message: 'not found' } }; },
    async rename({ title }) { return { title, seq: 1 }; },
    async prompt(req) {
      const agent = liveAgents.get(req.sessionId);
      void runSimulatedTurn(agent, { content: req.content });
      return { accepted: true };
    },
  };
  const ctx = {
    on(name, fn) { if (!globalHooks.has(name)) globalHooks.set(name, new Set()); globalHooks.get(name).add(fn); return () => globalHooks.get(name).delete(fn); },
    get(name) {
      if (name === 'workspaceRegistry') return workspaceRegistry;
      if (name === 'sessionController') return sessionController;
      if (name === 'sessionTitle') return { rename: (_s, title) => ({ title, seq: 1 }) };
      if (name === 'permissionPresets') return { names: ['read-only', 'workspace-write', 'danger-full-access'], set: (s, preset) => permissionCalls.push({ sessionId: s.id, preset }) };
      if (name === 'commands') return { async execute(a, line) { if (line.startsWith('/permission ')) permissionCalls.push({ sessionId: a.session.id, preset: line.slice(12).trim() }); return { result: { kind: 'success' } }; } };
      return undefined;
    },
    agents: {
      get: (id) => liveAgents.get(id),
      create: async (opts) => {
        spawnedPresets.push({ sessionId: opts.sessionId, agentPreset: opts.meta?.agentPreset });
        const agent = makeAgent({ sessionId: opts.sessionId, cwd: opts.meta?.cwd ?? dir, agentPreset: opts.meta?.agentPreset });
        return { agent, dispose: () => agent.dispose() };
      },
    },
    agentPresets: { composedPreset: (id) => ({ id, name: id }), mount: async () => {}, list: async () => [{ id: '1c-expert', name: '1C Expert' }] },
    tools: {
      register(def, opts = {}) { registeredTools.set(def.name, { definition: def, opts }); return () => registeredTools.delete(def.name); },
      schemas: () => [...registeredTools.values()].map((v) => v.definition),
      executable: () => undefined,
    },
    sessionProjections: {
      async register({ key, init, apply }) {
        const reg = { key, init, apply, states: new Map() };
        projectionRegistrations.push(reg);
        return { stateOf: (s) => reg.states.get(s.id) ?? init(), dispose: async () => {} };
      },
      stateOf: (s, key) => {
        const reg = projectionRegistrations.find((r) => r.key === key);
        return reg ? (reg.states.get(s.id) ?? reg.init()) : undefined;
      },
    },
    workingDirectory: { defaultDirectory: dir, ensure: async (a) => a.cwd ?? dir },
    llm: {
      listProviders: () => [{ id: 'openai-codex', name: 'OpenAI Codex' }],
      listModels: async () => [{ id: 'gpt-6-astra', name: 'GPT-6 Astra' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (v) => v,
    },
    logger: { warn() {}, error() {}, info() {} },
  };
  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();
  if (service.sessionDriver) service.sessionDriver.pollIntervalMs = 5;
  t.after(async () => { await service.close().catch(() => {}); });
  return { store, service, ctx, createdSessions, spawnedPresets, permissionCalls };
}

function collectNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  out.push(node);
  if (Array.isArray(node.children)) collectNodes(node.children, out);
  return out;
}

test('M3.1: unified stage `when` conditions (always, on_rework, contains, not_contains) work identically in embedded Studio and external Task Board', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-m3-when-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const stages = [
    { id: 'plan', title: 'Plan', mode: 'single', role: 'analyst', readOnly: true, gate: 'none', when: { type: 'always' }, prompt: 'Plan' },
    { id: 'fix', title: 'Rework Fix', mode: 'single', role: 'developer', gate: 'none', when: { type: 'on_rework' }, prompt: 'Fix' },
    { id: 'impl', title: 'Implement', mode: 'single', role: 'developer', gate: 'lead', reworkToStageId: 'plan', when: { type: 'contains', value: 'NEEDS_IMPL' }, prompt: 'Implement' },
    { id: 'skip-me', title: 'Skip Check', mode: 'single', role: 'analyst', readOnly: true, gate: 'none', when: { type: 'not_contains', value: 'IMPL_DONE' }, prompt: 'Should skip after IMPL_DONE' },
  ];
  const workflow = compileStagesToWorkflow({ id: 'wf-when', name: 'When Flow' }, stages);
  const team = makeTeam({ coordinatorMode: 'gatekeeper' });

  const stageLogEmbedded = [];
  const stageLogExternal = [];
  let activeLog = stageLogEmbedded;
  let implAttempts = 0;

  const harness = makeBoardHarness(t, {
    cwd: dir,
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team }],
    workflows: [{ id: 'wf-when-r1', draftId: 'wf-when', revision: 1, workflow }],
    roleRunner: async ({ run, stage, isLeadCheck }) => {
      const round = run?.reworkRound ?? 1;
      activeLog.push({ id: stage.id, isLeadCheck: Boolean(isLeadCheck), round });
      if (isLeadCheck) {
        if (stage.id === 'impl-gate' && round === 1) {
          return { text: 'VERDICT: {"decision":"rework","reason":"Verify rework round"}' };
        }
        return { text: 'VERDICT: {"decision":"accept","reason":"Verified"}' };
      }
      if (stage.id === 'plan') {
        return { text: `Plan round ${round} -> NEEDS_IMPL`, usedTokens: 12 };
      }
      if (stage.id === 'fix') {
        return { text: `Rework fix round ${round} -> NEEDS_IMPL`, usedTokens: 10 };
      }
      if (stage.id === 'impl') {
        implAttempts += 1;
        return { text: 'IMPL_DONE completely', usedTokens: 15 };
      }
      return { text: 'VERDICT: {"decision":"accept","reason":"Done"}', usedTokens: 8 };
    },
  });

  // 1) Embedded Studio item
  const embItem = await harness.service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Embedded when test',
      description: 'Exercise stage conditions',
      criteria: 'Secret criteria',
      cwd: dir,
      teamRevisionId: 'team-r1',
      workflowRevisionId: 'wf-when-r1',
      priority: 5,
    },
  });
  const started = await harness.service.operate('start_item', {
    id: embItem.id,
    expectedRevision: embItem.revision,
    idempotencyKey: 'emb-when-1',
  }, 'user');
  const embRun = await waitUntil(() => {
    const r = harness.store.get('runs', started.run?.id ?? started.id);
    return r && ['succeeded', 'failed'].includes(r.status) ? r : null;
  });
  assert.equal(embRun.status, 'succeeded');
  assert.deepEqual(
    stageLogEmbedded.map((e) => `${e.id}@r${e.round}`),
    ['plan@r1', 'impl@r1', 'impl-gate@r1', 'plan@r2', 'fix@r2', 'impl@r2', 'impl-gate@r2', 'final-gate@r2'],
  );
  assert.equal(embRun.nodes['fix']?.status, 'succeeded');
  assert.equal(embRun.nodes['skip-me']?.status, 'skipped');
  assert.equal(embRun.nodes['skip-me']?.output?.skippedByCondition, true);

  // 2) External Task Board card using exact same compiled stages & engine
  implAttempts = 0;
  activeLog = stageLogExternal;
  await harness.ext.start(harness.host);
  harness.addCard(
    { id: 'ext-when-1', title: 'External when card', status: 'backlog' },
    { teamRevisionId: 'team-r1', workflowRevisionId: 'wf-when-r1', policy: 'auto', autoStartOnTodo: true, cwd: dir, maxReworkRounds: 3 },
  );
  harness.moveCard('ext-when-1', 'todo');
  await waitUntil(() => harness.getCard('ext-when-1')?.status === 'done');
  assert.deepEqual(
    stageLogExternal.map((e) => `${e.id}@r${e.round}`),
    stageLogEmbedded.map((e) => `${e.id}@r${e.round}`),
  );
});

test('M3.2: bounded reworkToStageId on checkCommand & human rejection preserves monotonic attempt/attemptId and settles cleanly', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-m3-rework-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const stages = [
    { id: 'draft', title: 'Draft', mode: 'single', role: 'developer', gate: 'none', prompt: 'Draft code' },
    { id: 'verify', title: 'Verify', mode: 'single', role: 'reviewer', readOnly: true, gate: 'human', checkCommand: 'npm test', reworkToStageId: 'draft', prompt: 'Check & review' },
  ];
  const workflow = compileStagesToWorkflow({ id: 'wf-rw', name: 'Rework Target Flow' }, stages);
  const team = makeTeam({ policy: { mode: 'trusted-exec' }, coordinatorMode: 'none' });

  let checkCalls = 0;
  const stageHistory = [];

  const harness = makeBoardHarness(t, {
    cwd: dir,
    teams: [{ id: 'team-rw-r1', draftId: 'team-rw', revision: 1, team }],
    workflows: [{ id: 'wf-rw-r1', draftId: 'wf-rw', revision: 1, workflow }],
    roleRunner: async ({ run, stage }) => {
      const round = run?.reworkRound ?? 1;
      stageHistory.push(`${stage.id}@r${round}`);
      return { text: `Output ${stage.id} r${round}`, usedTokens: 10 };
    },
    checkRunner: async () => {
      checkCalls += 1;
      if (checkCalls === 1) {
        return { ok: false, exitCode: 1, durationMs: 5, command: 'npm test', stdout: '', stderr: '1 failing test' };
      }
      return { ok: true, exitCode: 0, durationMs: 5, command: 'npm test', stdout: 'All passed', stderr: '' };
    },
  });

  const item = await harness.service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Targeted rework item',
      description: 'Rework back to draft on check failure and human rejection',
      criteria: 'Tests pass and reviewer approves',
      cwd: dir,
      teamRevisionId: 'team-rw-r1',
      workflowRevisionId: 'wf-rw-r1',
      priority: 5,
    },
  });

  const started = await harness.service.operate('start_item', {
    id: item.id,
    expectedRevision: item.revision,
    idempotencyKey: 'rw-1',
  }, 'user');

  // First checkCommand fails -> jumps back to `draft` (round 2) -> passes check -> pauses at human approval!
  const waitingRun = await waitUntil(() => {
    const r = harness.store.get('runs', started.run?.id ?? started.id);
    if (r?.status === 'failed') throw new Error(`Run failed unexpectedly: ${r.error}`);
    return r?.status === 'waiting_input' ? r : null;
  });
  assert.deepEqual(stageHistory, ['draft@r1', 'verify@r1', 'draft@r2', 'verify@r2']);
  const verifyNodeR2 = waitingRun.nodes.verify;
  const attemptAtWaiting = verifyNodeR2.attempt;
  const attemptIdAtWaiting = verifyNodeR2.attemptId;
  assert.equal(waitingRun.reworkRound, 2);

  // Reject human approval -> should jump back to `draft` (round 3), maintaining monotonic attempt & new attemptId!
  const gateStateR2 = waitingRun.nodes['verify-gate'];
  assert.equal(gateStateR2?.status, 'waiting_input');
  await harness.service.operate('decide', {
    runId: waitingRun.id,
    nodeId: 'verify-gate',
    attemptId: gateStateR2.attemptId,
    inputHash: gateStateR2.inputHash,
    approved: false,
    content: 'Needs polish in draft',
  }, 'user');

  const waitingAgain = await waitUntil(() => {
    const r = harness.store.get('runs', waitingRun.id);
    if (r?.status === 'failed') throw new Error(`Run failed after rejection: ${r.error}`);
    return r?.status === 'waiting_input' && r.reworkRound === 3 ? r : null;
  });
  assert.deepEqual(stageHistory, ['draft@r1', 'verify@r1', 'draft@r2', 'verify@r2', 'draft@r3', 'verify@r3']);
  assert.ok(waitingAgain.nodes.verify.attempt > attemptAtWaiting);
  assert.notEqual(waitingAgain.nodes.verify.attemptId, attemptIdAtWaiting);

  // Approve now -> succeeds!
  const gateStateR3 = waitingAgain.nodes['verify-gate'];
  await harness.service.operate('decide', {
    runId: waitingAgain.id,
    nodeId: 'verify-gate',
    attemptId: gateStateR3.attemptId,
    inputHash: gateStateR3.inputHash,
    approved: true,
    content: 'LGTM',
  }, 'user');
  const doneRun = await waitUntil(() => {
    const r = harness.store.get('runs', waitingAgain.id);
    return r?.status === 'succeeded' ? r : null;
  });
  assert.equal(doneRun.status, 'succeeded');
});

test('M3.3: criteriaVisibility (lead_only vs all vs inherit) redacts criteria and upstream start summary for workers while preserving for lead', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-m3-criteria-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const promptsByStage = new Map();
  const { store, service, ctx: liveCtx, createdSessions } = await createSessionDriverHarness(t, dir, {
    onTurn: async ({ text }) => {
      if (text.includes('studio_stage_result') || text.includes('card_verdict')) {
        return { text: 'VERDICT: {"decision":"accept","reason":"ok"}\nCompleted turn.' };
      }
      return { text: 'VERDICT: {"decision":"accept","reason":"ok"}\nCompleted turn.' };
    },
  });

  const stages = [
    { id: 'worker-secret', title: 'Hidden Worker', mode: 'single', role: 'developer', criteriaVisibility: 'lead_only', gate: 'lead', prompt: 'Implement cleanly' },
    { id: 'worker-inherit', title: 'Inherited Worker', mode: 'single', role: 'analyst', readOnly: true, criteriaVisibility: 'inherit', gate: 'none', prompt: 'Analyze cleanly' },
  ];
  const wfBase = compileStagesToWorkflow({ id: 'wf-vis', name: 'Visibility Flow' }, stages);
  const team = makeTeam({
    coordinatorMode: 'orchestrator',
    roles: [
      makeRole('developer', { agentPreset: '1c-expert', tools: ['read', 'glob', 'grep', 'write', 'edit'] }),
      makeRole('analyst', { agentPreset: '1c-expert', tools: ['read', 'glob', 'grep'] }),
    ],
  });
  const workflow = compileWorkflowWithCoordinator(wfBase, team);

  await store._write((s) => {
    s.tables.teamRevisions['team-vis-r1'] = { id: 'team-vis-r1', draftId: 'team-vis', revision: 1, team, publishedAt: Date.now() };
    s.tables.workflowRevisions['wf-vis-r1'] = { id: 'wf-vis-r1', draftId: 'wf-vis', revision: 1, workflow, publishedAt: Date.now() };
  });

  // Spy on buildStagePrompt to assert exact criteria visibility & redaction of inputs.start.criteria
  const driver = service.sessionDriver;
  const origBuild = driver.buildStagePrompt.bind(driver);
  driver.buildStagePrompt = (args) => {
    const built = origBuild(args);
    promptsByStage.set(`${args.node?.id}:${args.phase ?? 'exec'}`, built);
    return built;
  };

  // Case A: externalTaskId item -> inherit resolves to 'lead_only'!
  const extItem = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Card with secret criteria',
      description: 'Public task text',
      criteria: 'TOP_SECRET_CRITERIA_999',
      cwd: dir,
      teamRevisionId: 'team-vis-r1',
      workflowRevisionId: 'wf-vis-r1',
      externalTaskId: 'board-card-999',
      priority: 5,
    },
  });
  const started = await service.operate('start_item', {
    id: extItem.id,
    expectedRevision: extItem.revision,
    idempotencyKey: 'vis-1',
  }, 'user');
  const settled = await waitUntil(() => {
    const r = store.get('runs', started.run?.id ?? started.id);
    return r && ['succeeded', 'failed'].includes(r.status) ? r : null;
  });
  assert.equal(settled.status, 'succeeded', settled.error ?? '');

  // Lead stages (`lead-plan`) receive full criteria on session turn 1; reused lead gate stages keep `'all'` visibility too
  assert.match(promptsByStage.get('lead-plan:exec') ?? '', /TOP_SECRET_CRITERIA_999/);
  assert.equal(resolveCriteriaVisibility({
    run: settled,
    node: { id: 'worker-secret-lead-gate', type: 'role', config: { role: 'lead', criteriaVisibility: 'lead_only' } },
    item: settled.snapshot.item,
    profile: team.coordinator,
  }), 'all');
  assert.equal(resolveCriteriaVisibility({
    run: settled,
    node: { id: 'lead-synthesis', type: 'role', config: { role: 'lead', criteriaVisibility: 'lead_only' } },
    item: settled.snapshot.item,
    profile: team.coordinator,
  }), 'all');

  // Non-lead workers (`lead_only` and external `inherit` -> `lead_only`) MUST NOT see criteria anywhere (including upstream summary)!
  assert.doesNotMatch(promptsByStage.get('worker-secret:exec') ?? '', /TOP_SECRET_CRITERIA_999/);
  assert.doesNotMatch(promptsByStage.get('worker-inherit:exec') ?? '', /TOP_SECRET_CRITERIA_999/);

  // Verify custom agentPreset wiring in SessionFirstDriver
  assert.ok(createdSessions.some((e) => e.agentPreset === '1c-expert'), 'role.agentPreset must be forwarded to sessionController.create');

  const devPolicy = resolveStageAgentPolicy(
    team.roles[0],
    { readOnly: false },
    'project-edit',
  );
  assert.equal(devPolicy.presetId, '1c-expert');
  assert.equal(devPolicy.isCustomPreset, true);
  assert.equal(devPolicy.isReadOnlyStage, false);
  assert.ok(DELEGATION_TOOLS_DENY.every((t) => devPolicy.deny.includes(t)));

  const roPolicy = resolveStageAgentPolicy(
    team.roles[1],
    { readOnly: true },
    'trusted-exec',
    { availableTools: ['mcp__tracker_write__create_issue', 'mcp__tracker_read__get_issue'] },
  );
  assert.equal(roPolicy.isReadOnlyStage, true);
  assert.ok(roPolicy.deny.includes('mcp__tracker_write__create_issue'));
  assert.ok(!roPolicy.deny.includes('mcp__tracker_read__get_issue'));
  assert.equal(isReadOnlyBlockedMcpTool('mcp__tracker_write__create_issue'), true);
  assert.equal(isReadOnlyBlockedMcpTool('mcp__tracker_read__get_issue'), false);

  // Verify reuse_card roleFingerprint separates different presets / readOnly settings via real SessionFirstDriver execution
  const reuseWf = {
    name: 'Reuse Card Policy Split',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 's-write', type: 'role', label: 'Write Step', x: 100, y: 0, config: { role: 'developer', readOnly: false, sessionMode: 'reuse_card', prompt: 'Write step' } },
      { id: 's-ro', type: 'role', label: 'RO Step', x: 200, y: 0, config: { role: 'analyst', readOnly: true, sessionMode: 'reuse_card', prompt: 'Read-only step' } },
      { id: 'end-ok', type: 'end', label: 'Done', x: 300, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 's-write', when: 'always' },
      { id: 'e2', source: 's-write', target: 's-ro', when: 'always' },
      { id: 'e3', source: 's-ro', target: 'end-ok', when: 'always' },
    ],
  };
  await store._write((s) => {
    s.tables.workflowRevisions['wf-reuse-r1'] = { id: 'wf-reuse-r1', draftId: 'wf-reuse', revision: 1, workflow: reuseWf, publishedAt: Date.now() };
  });
  const reuseItem = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Reuse card isolation check',
      description: 'Public task text',
      criteria: 'C',
      cwd: dir,
      teamRevisionId: 'team-vis-r1',
      workflowRevisionId: 'wf-reuse-r1',
      priority: 5,
    },
  });
  const beforeReuseSessions = createdSessions.length;
  const reuseStart = await service.operate('start_item', {
    id: reuseItem.id,
    expectedRevision: reuseItem.revision,
    idempotencyKey: 'vis-reuse-1',
  }, 'user');
  const reuseDone = await waitUntil(() => {
    const r = store.get('runs', reuseStart.run?.id ?? reuseStart.id);
    return r && ['succeeded', 'failed'].includes(r.status) ? r : null;
  });
  assert.equal(reuseDone.status, 'succeeded', reuseDone.error ?? '');
  assert.ok(driver instanceof SessionFirstDriver);
  const reuseCreated = createdSessions.slice(beforeReuseSessions);
  assert.equal(reuseCreated.length, 2, 'reuse_card must create a distinct session when readOnly changes between stages');

  // Verify embedded item without criteriaVisibility resolves inherit -> 'all' (RT-08a preservation)
  const visAll = resolveCriteriaVisibility({
    run: settled,
    node: { id: 'worker-inherit', type: 'role', config: { role: 'analyst', criteriaVisibility: 'inherit' } },
    item: { title: 'Embedded', description: 'D', criteria: 'C' },
    profile: team.roles[1],
  });
  assert.equal(visAll, 'all');
});

test('M3.4: live maxTotalTokens settles run as budget_exceeded and drains queued WIP tasks FIFO without CWD bypass', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-m3-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const stages = [
    { id: 'step1', title: 'Step 1', mode: 'single', role: 'developer', gate: 'none', prompt: 'Do step 1' },
    { id: 'step2', title: 'Step 2', mode: 'single', role: 'developer', gate: 'none', prompt: 'Do step 2' },
  ];
  const workflow = compileStagesToWorkflow({ id: 'wf-budget', name: 'Budget Flow' }, stages);
  const team = makeTeam({
    coordinatorMode: 'none',
    limits: {
      maxSteps: 60,
      timeoutSeconds: 300,
      maxMessages: 20,
      maxParallel: 3,
      maxAttempts: 2,
      maxTokens: 4096,
      maxTotalTokens: 100,
      maxConcurrentTasks: 1,
    },
  });

  const executedOrder = [];
  let releaseBudgetGate;
  const harness = makeBoardHarness(t, {
    cwd: dir,
    teams: [{ id: 'team-b-r1', draftId: 'team-b', revision: 1, team }],
    workflows: [{ id: 'wf-b-r1', draftId: 'wf-b', revision: 1, workflow }],
    roleRunner: async ({ task, stage }) => {
      executedOrder.push(`${task.id}:${stage.id}`);
      if (task.id === 'c-budget') {
        await new Promise((r) => { releaseBudgetGate = r; });
        return { text: 'Heavy turn', usedTokens: 150 };
      }
      return { text: 'Light turn', usedTokens: 20 };
    },
  });

  await harness.ext.start(harness.host);
  harness.addCard(
    { id: 'c-budget', title: 'Over budget card', status: 'backlog' },
    { teamRevisionId: 'team-b-r1', workflowRevisionId: 'wf-b-r1', policy: 'auto', autoStartOnTodo: true, cwd: dir },
  );
  harness.addCard(
    { id: 'c-next', title: 'Queued card', status: 'backlog' },
    { teamRevisionId: 'team-b-r1', workflowRevisionId: 'wf-b-r1', policy: 'auto', autoStartOnTodo: true, cwd: dir },
  );

  harness.moveCard('c-budget', 'todo');
  await waitUntil(() => Boolean(releaseBudgetGate));
  harness.moveCard('c-next', 'todo');
  await waitUntil(() => harness.getExt('c-next')?.run?.phase === 'queued_wip');
  releaseBudgetGate();

  await waitUntil(() => harness.getExt('c-budget')?.run?.failureKind === 'budget_exceeded');
  // Card exceeding budget must settle as failed/budget_exceeded without running step2 AND must drain FIFO queue for c-next!
  assert.equal(harness.getCard('c-budget')?.status, 'failed');
  assert.equal(harness.getExt('c-budget')?.run?.phase, 'failed');
  const budgetRun = harness.store.list('runs').find((r) => r.snapshot?.item?.externalTaskId === 'c-budget');
  assert.equal(budgetRun?.status, 'budget_exceeded');
  assert.ok(!executedOrder.includes('c-budget:step2'), 'step2 must not run after budget exceeded');

  await waitUntil(() => harness.getCard('c-next')?.status === 'done');
  assert.deepEqual(executedOrder, ['c-budget:step1', 'c-next:step1', 'c-next:step2']);

  // Also check force:true bypasses WIP ONLY, never CWD_WRITE_CONFLICT!
  const subDir = path.join(dir, 'sub-other');
  await fs.mkdir(subDir, { recursive: true });
  const teamNoWipBypass = makeTeam({
    coordinatorMode: 'none',
    limits: { maxSteps: 60, timeoutSeconds: 300, maxMessages: 20, maxParallel: 3, maxAttempts: 2, maxTokens: 4096, maxTotalTokens: 100000, maxConcurrentTasks: 1 },
  });
  let releaseGate;
  const conflictHarness = makeBoardHarness(t, {
    cwd: dir,
    teams: [{ id: 'team-wip-r1', draftId: 'team-wip', revision: 1, team: teamNoWipBypass }],
    workflows: [{ id: 'wf-b-r1', draftId: 'wf-b', revision: 1, workflow }],
    roleRunner: async ({ task }) => {
      if (task.title === 'Hold CWD') await new Promise((r) => { releaseGate = r; });
      return { text: 'OK', usedTokens: 10 };
    },
  });
  const i1 = await conflictHarness.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Hold CWD', description: 'D', criteria: 'C', cwd: dir, teamRevisionId: 'team-wip-r1', workflowRevisionId: 'wf-b-r1', priority: 5 },
  });
  const i2 = await conflictHarness.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Same CWD forced', description: 'D', criteria: 'C', cwd: dir, teamRevisionId: 'team-wip-r1', workflowRevisionId: 'wf-b-r1', priority: 5 },
  });
  await conflictHarness.service.operate('start_item', { id: i1.id, expectedRevision: i1.revision, idempotencyKey: 'hold-1' }, 'user');
  await waitUntil(() => Boolean(releaseGate));
  await assert.rejects(
    conflictHarness.service.operate('start_item', { id: i2.id, expectedRevision: i2.revision, force: true, idempotencyKey: 'force-same-cwd' }, 'user'),
    (err) => err?.code === 'CWD_WRITE_CONFLICT' || /CWD_WRITE_CONFLICT/.test(String(err?.message ?? '')),
  );
  releaseGate();
});

test('M3.5: orchestrator coordinator runs lead-plan round 1 only, injects directives & skipStageIds, and shares PROJECT_MEMORY.md via StudioService', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-m3-orch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const stages = [
    { id: 'prep', title: 'Prep', mode: 'single', role: 'analyst', readOnly: true, gate: 'none', prompt: 'Prep task' },
    { id: 'build', title: 'Build', mode: 'single', role: 'developer', gate: 'none', prompt: 'Build feature' },
  ];
  const baseWf = compileStagesToWorkflow({ id: 'wf-orch', name: 'Orchestrated Flow' }, stages);
  const team = makeTeam({ coordinatorMode: 'orchestrator' });
  const compiledWf = compileWorkflowWithCoordinator(baseWf, team);

  const seen = [];
  const prompts = new Map();
  const harness = makeBoardHarness(t, {
    cwd: dir,
    teams: [{ id: 'team-orch-r1', draftId: 'team-orch', revision: 1, team }],
    workflows: [{ id: 'wf-orch-r1', draftId: 'wf-orch', revision: 1, workflow: compiledWf }],
    roleRunner: async ({ stage, prompt }) => {
      seen.push(stage.id);
      prompts.set(stage.id, prompt ?? '');
      if (stage.id === 'lead-plan') {
        return {
          text: `ORCHESTRATOR_PLAN: ${JSON.stringify({
            brief: 'Skip prep and focus on build',
            skipStageIds: ['prep'],
            roleDirectives: { developer: 'DIRECTIVE_ALPHA_99' },
          })}`,
          usedTokens: 25,
        };
      }
      if (stage.id === 'lead-synthesis') {
        return { text: 'VERDICT: {"decision":"accept","reason":"Synthesized cleanly"}', usedTokens: 20 };
      }
      return { text: 'Built according to directive', usedTokens: 30 };
    },
  });

  await harness.ext.start(harness.host);
  harness.addCard(
    { id: 'orch-1', title: 'Orch Card', status: 'backlog' },
    { teamRevisionId: 'team-orch-r1', workflowRevisionId: 'wf-orch-r1', policy: 'auto', autoStartOnTodo: true, memoryMode: 'inject', cwd: dir },
  );
  harness.moveCard('orch-1', 'todo');
  await waitUntil(() => harness.getCard('orch-1')?.status === 'done');

  assert.deepEqual(seen, ['lead-plan', 'build', 'lead-synthesis']);
  const memText = await fs.readFile(path.join(dir, '.dsh', 'PROJECT_MEMORY.md'), 'utf8');
  assert.match(memText, /Orch Card/);

  const runs = harness.store.list('runs');
  const run = runs.find((r) => r.snapshot?.item?.externalTaskId === 'orch-1');
  assert.equal(run.nodes.prep?.status, 'skipped');
  assert.equal(run.orchestratorPlan?.skipStageIds?.[0], 'prep');
  assert.match(prompts.get('build') ?? '', /DIRECTIVE_ALPHA_99/);
});

test('M3.6 (§4.7): SessionFirstDriver never fabricates spec/design from plain text; external artifacts preserve >16 entries, unique rerun paths, writeError, and cache invalidation', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-m3-s47-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) SessionFirstDriver MUST fail with REQUIRED_ARTIFACTS_MISSING instead of synthesizing fake spec/design from plain text
  const { store, service: reqService } = await createSessionDriverHarness(t, dir, {
    onTurn: async () => ({ text: 'Plain text output without structured spec/design artifact' }),
  });

  const teamReq = makeTeam({ coordinatorMode: 'none' });
  const wfReq = {
    name: 'Required Artifacts',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'n1', type: 'role', label: 'Spec Role', x: 120, y: 0, config: { role: 'developer', prompt: 'Write spec', requiredArtifacts: ['spec', 'design'] } },
      { id: 'end-ok', type: 'end', label: 'Done', x: 240, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'n1', when: 'always' },
      { id: 'e2', source: 'n1', target: 'end-ok', when: 'always' },
    ],
  };
  await store._write((s) => {
    s.tables.teamRevisions['team-req-r1'] = { id: 'team-req-r1', draftId: 'team-req', revision: 1, team: teamReq, publishedAt: Date.now() };
    s.tables.workflowRevisions['wf-req-r1'] = { id: 'wf-req-r1', draftId: 'wf-req', revision: 1, workflow: wfReq, publishedAt: Date.now() };
  });
  const reqItem = await reqService.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Req artifacts', description: 'D', criteria: 'Spec + Design', cwd: dir, teamRevisionId: 'team-req-r1', workflowRevisionId: 'wf-req-r1', priority: 5 },
  });
  const reqStart = await reqService.operate('start_item', { id: reqItem.id, expectedRevision: reqItem.revision, idempotencyKey: 'req-art-1' }, 'user');
  const reqDone = await waitUntil(() => {
    const r = store.get('runs', reqStart.run?.id ?? reqStart.id);
    return r && ['succeeded', 'failed'].includes(r.status) ? r : null;
  });
  assert.equal(reqDone.status, 'failed');
  assert.match(String(reqDone.error ?? ''), /REQUIRED_ARTIFACTS_MISSING/);
  assert.equal(store.list('artifacts').filter((a) => a.runId === reqDone.id && (a.type === 'spec' || a.type === 'design')).length, 0);

  // 2) >16 artifacts preserved without silent truncation + unique rerun filenames (never overwritten)
  const manyStages = Array.from({ length: 18 }, (_, i) => ({
    id: `s-${i + 1}`,
    title: `Stage ${i + 1}`,
    mode: 'single',
    role: 'developer',
    gate: 'none',
    prompt: `Run stage ${i + 1}`,
  }));
  const manyWf = compileStagesToWorkflow({ id: 'wf-many', name: '18 Stages' }, manyStages);
  const harness = makeBoardHarness(t, {
    cwd: dir,
    teams: [{ id: 'team-many-r1', draftId: 'team-many', revision: 1, team: makeTeam({ limits: { maxSteps: 120, timeoutSeconds: 300, maxMessages: 20, maxParallel: 3, maxAttempts: 2, maxTokens: 4096, maxTotalTokens: 500000 } }) }],
    workflows: [{ id: 'wf-many-r1', draftId: 'wf-many', revision: 1, workflow: manyWf }],
    roleRunner: async ({ stage, round }) => ({ text: `Full content for ${stage.id} r${round}`, usedTokens: 5 }),
  });
  await harness.ext.start(harness.host);
  harness.addCard(
    { id: 'many-1', title: 'Many artifacts card', status: 'backlog' },
    { teamRevisionId: 'team-many-r1', workflowRevisionId: 'wf-many-r1', policy: 'review', autoStartOnTodo: true, cwd: dir },
  );
  harness.moveCard('many-1', 'todo');
  await waitUntil(() => harness.getExt('many-1')?.run?.reviewPending === true && harness.getExt('many-1')?.run?.phase === 'waiting_review', 10000);

  const firstArtifacts = harness.getExt('many-1')?.run?.artifacts ?? [];
  assert.equal(firstArtifacts.length, 18, 'all 18 artifacts must be preserved without 16-entry truncation');
  assert.ok(firstArtifacts.every((a) => a.persisted === true));
  const firstPaths = new Set(firstArtifacts.map((a) => a.relativePath));

  // Rework/rerun must create distinct artifact filenames, NOT overwrite run 1's files!
  await harness.ext.handleAction({ action: 'rework', taskId: 'many-1', payload: { text: 'Second pass', stageId: 's-1' } });
  await waitUntil(() => (harness.getExt('many-1')?.run?.artifacts?.length ?? 0) > 18 && harness.getExt('many-1')?.run?.reviewPending === true, 10000);
  const secondArtifacts = harness.getExt('many-1')?.run?.artifacts ?? [];
  assert.equal(secondArtifacts.length, 36);
  for (const oldPath of firstPaths) {
    const content = await fs.readFile(path.join(dir, oldPath), 'utf8');
    assert.ok(content.includes('Full content for'), 'prior run artifact file must remain intact on disk');
  }

  // 3) Write error surfacing (persisted: false, writeError) when card dir path collides with a regular file
  const dirBad = mkdtempSync(path.join(tmpdir(), 'dsh-m3-badart-'));
  t.after(() => rmSync(dirBad, { recursive: true, force: true }));
  await fs.mkdir(path.join(dirBad, '.dsh', 'cards'), { recursive: true });
  await fs.writeFile(path.join(dirBad, '.dsh', 'cards', 'err-card'), 'not-a-directory', 'utf8');
  const singleWf = compileStagesToWorkflow({ id: 'wf-one', name: 'One' }, [{ id: 'only', title: 'Only', mode: 'single', role: 'developer', gate: 'none', prompt: 'Go' }]);
  const badHarness = makeBoardHarness(t, {
    cwd: dirBad,
    teams: [{ id: 'team-bad-r1', draftId: 'team-bad', revision: 1, team: makeTeam() }],
    workflows: [{ id: 'wf-one-r1', draftId: 'wf-one', revision: 1, workflow: singleWf }],
    roleRunner: async () => ({ text: 'Done despite unwritable card folder', usedTokens: 5 }),
  });
  await badHarness.ext.start(badHarness.host);
  badHarness.addCard(
    { id: 'err-card', title: 'Unwritable art dir', status: 'backlog' },
    { teamRevisionId: 'team-bad-r1', workflowRevisionId: 'wf-one-r1', policy: 'review', autoStartOnTodo: true, cwd: dirBad },
  );
  badHarness.moveCard('err-card', 'todo');
  await waitUntil(() => badHarness.getExt('err-card')?.run?.reviewPending === true && badHarness.getExt('err-card')?.run?.phase === 'waiting_review');
  const errArt = badHarness.getExt('err-card')?.run?.artifacts?.[0];
  assert.equal(errArt?.persisted, false);
  assert.ok(String(errArt?.writeError ?? '').length > 0, 'writeError must be surfaced when artifact write fails');

  // 4) client-board-seats.js artifactCache invalidation + structured error/retry
  const seatStates = [];
  const seatRefs = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  const seatReact = {
    useState(init) {
      const i = stateCursor++;
      if (!(i in seatStates)) seatStates[i] = typeof init === 'function' ? init() : init;
      return [seatStates[i], (val) => { seatStates[i] = typeof val === 'function' ? val(seatStates[i]) : val; }];
    },
    useRef(init) {
      const i = refCursor++;
      if (!(i in seatRefs)) seatRefs[i] = { current: init };
      return seatRefs[i];
    },
    useEffect(fn, deps) {
      const i = effectCursor++;
      const prev = effects[i];
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        prev?.cleanup?.();
        effects[i] = { deps, fn };
      }
    },
  };
  let readAttempt = 0;
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  let snapData = {
    tasks: [{
      id: 'card-ui-1',
      title: 'Card UI',
      status: 'review',
      integrations: {
        'team-studio': {
          teamRevisionId: 'team-many-r1',
          cwd: dir,
          run: {
            runId: 'run-a',
            reworkRound: 1,
            reviewPending: true,
            phase: 'waiting_review',
            artifacts: [{ stageId: 'only', stageTitle: 'Only', role: 'developer', round: 1, relativePath: '.dsh/cards/card-ui-1/run-a-only.md', persisted: true }],
          },
        },
      },
    }],
    extensions: { 'team-studio': { teams: [{ id: 'team-many-r1', name: 'M3 Team', roles: [] }], pipelines: [] } },
  };
  const seats = createBoardSeats({
    React: seatReact,
    h,
    t: (k) => k,
    call: async (op) => {
      if (op === 'card_artifact_read') {
        readAttempt += 1;
        if (readAttempt === 1) throw new Error('Transient read failure');
        return { content: `Recovered content on attempt ${readAttempt}` };
      }
      return {};
    },
    getBoardService: () => ({ snapshot: () => snapData, subscribe: () => () => {} }),
  });

  const renderSeats = () => {
    stateCursor = 0;
    refCursor = 0;
    effectCursor = 0;
    const tree = seats.DetailSection({ task: snapData.tasks[0], dispatch: async () => {} });
    for (let i = 0; i < effects.length; i++) {
      if (effects[i]?.fn && !effects[i].ran) {
        effects[i].ran = true;
        effects[i].cleanup = effects[i].fn();
      }
    }
    return tree;
  };

  renderSeats();
  await new Promise((r) => setTimeout(r, 20));
  const errTree = renderSeats();
  const errNodes = collectNodes(errTree);
  const retryBtn = errNodes.find((n) => n.props?.['data-ts-artifact-retry']);
  assert.ok(retryBtn, 'transient artifact read error must show Retry button instead of caching failure silently');

  await retryBtn.props.onClick();
  const okTree = renderSeats();
  assert.ok(JSON.stringify(okTree).includes('Recovered content on attempt 2'));

  // Run scope change (runId/reworkRound) must invalidate cached entry cleanly
  snapData = {
    ...snapData,
    tasks: [{
      ...snapData.tasks[0],
      integrations: {
        'team-studio': {
          ...snapData.tasks[0].integrations['team-studio'],
          run: {
            runId: 'run-b',
            reworkRound: 2,
            reviewPending: true,
            phase: 'waiting_review',
            artifacts: [{ stageId: 'only', stageTitle: 'Only', role: 'developer', round: 2, relativePath: '.dsh/cards/card-ui-1/run-a-only.md', persisted: true }],
          },
        },
      },
    }],
  };
  renderSeats();
  await new Promise((r) => setTimeout(r, 20));
  const newScopeTree = renderSeats();
  assert.ok(JSON.stringify(newScopeTree).includes('Recovered content on attempt 3'), 'new runId/reworkRound must invalidate previous artifactCache');
});

test('M3.7 (UI): PipelineEditor shows collapsed badges for contains/not_contains/reworkToStageId and TeamEditor preserves useState/useRef-only hooks', () => {
  const mkHookStub = () => {
    const states = [];
    const refs = [];
    let sc = 0;
    let rc = 0;
    return {
      reset() { sc = 0; rc = 0; },
      react: {
        Fragment: 'Fragment',
        useState(init) {
          const i = sc++;
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
          return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
        },
        useRef(init) {
          const i = rc++;
          if (!(i in refs)) refs[i] = { current: init };
          return refs[i];
        },
      },
    };
  };
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });

  const peHooks = mkHookStub();
  const PipelineEditor = createPipelineEditor({
    React: peHooks.react,
    h,
    t: (k) => k,
    call: async () => ({}),
    helpers: {
      button: (label, onClick, opts = {}) => h('button', { onClick, ...opts }, label),
      field: () => null,
      area: () => null,
      choose: () => null,
    },
  });
  peHooks.reset();
  const peTree = PipelineEditor({
    data: { teamRevisions: [], workflowRevisions: [], teamDrafts: [] },
    record: {
      id: 'wf-ui',
      revision: 1,
      workflow: {
        name: 'UI Stages',
        nodes: [],
        edges: [],
        stages: [
          { id: 's1', title: 'Draft', role: 'developer', gate: 'none', mode: 'single', prompt: 'Code' },
          { id: 's2', title: 'Check', role: 'reviewer', readOnly: true, gate: 'lead', when: { type: 'contains', value: 'BUILD_OK' }, reworkToStageId: 's1', mode: 'single', prompt: 'Review' },
          { id: 's3', title: 'Fallback', role: 'analyst', readOnly: true, gate: 'none', when: { type: 'not_contains', value: 'SKIP' }, mode: 'single', prompt: 'Analyze' },
        ],
      },
    },
    setRecord: () => {},
    dirty: false,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
  });
  const peNodes = collectNodes(peTree);
  assert.ok(peNodes.some((n) => n.props?.['data-stage-badge-when'] === 'contains'));
  assert.ok(peNodes.some((n) => n.props?.['data-stage-badge-when'] === 'not_contains'));
  assert.ok(peNodes.some((n) => n.props?.['data-stage-badge-rework-to'] === 's1'));

  const teHooks = mkHookStub();
  const TeamEditor = createTeamEditor({
    React: teHooks.react,
    h,
    t: (k) => k,
    call: async () => ({}),
    helpers: {
      routes: () => [{ provider: 'openai-codex', model: 'gpt-6-astra', label: 'GPT-6 Astra' }],
      clone: (v) => structuredClone(v),
      button: (label, onClick, opts = {}) => h('button', { onClick, ...opts }, label),
      field: (label) => h('label', null, label),
      area: () => null,
      choose: () => null,
    },
  });
  teHooks.reset();
  const teTree = TeamEditor({
    data: { models: [{ id: 'openai-codex', models: [{ id: 'gpt-6-astra', name: 'GPT-6 Astra' }] }], teamRevisions: [], workflowRevisions: [], agentPresets: [] },
    record: { id: 'tm-1', draftId: 'tm', revision: 1, team: makeTeam() },
    setRecord: () => {},
    dirty: false,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
  });
  const teStr = JSON.stringify(teTree);
  assert.match(teStr, /Shared input\+output token budget enforced live by the server/);
  assert.match(teStr, /Concurrent active runs allowed per team/);
});

function loadBundledAppEnv({ t, apiHandler, storageInitial = {} } = {}) {
  const builtSource = readFileSync(new URL('../lib/client-next.js', import.meta.url), 'utf8');
  const roots = [];
  let activeFiber = null;
  let hookCursor = 0;
  let idSeq = 0;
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
    return { type: vnode.type, props: vnode.props ?? {}, children: (vnode.children ?? []).map(c => renderTree(c, parentFiber)) };
  }
  function flushEffects(fiber) {
    for (const child of fiber.childMap.values()) flushEffects(child);
    for (const eff of fiber.effects) {
      if (eff.pending) {
        eff.pending = false;
        if (typeof eff.cleanup === 'function') { try { eff.cleanup(); } catch {} eff.cleanup = null; }
        const res = eff.fn();
        if (typeof res === 'function') eff.cleanup = res;
      }
    }
  }
  function unmountFiber(fiber) {
    for (const child of fiber.childMap.values()) unmountFiber(child);
    for (const eff of fiber.effects) {
      if (typeof eff.cleanup === 'function') { try { eff.cleanup(); } catch {} eff.cleanup = null; }
    }
    fiber.childMap.clear();
  }
  const depsChanged = (prev, next) => !next || !prev || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));
  const React = {
    Fragment: 'fragment',
    Component: class Component { constructor(props) { this.props = props; this.state = {}; } },
    createElement: h,
    useId: () => `mr-${++idSeq}`,
    useState(initial) {
      const fiber = activeFiber;
      const idx = hookCursor++;
      if (!(idx in fiber.hooks)) fiber.hooks[idx] = typeof initial === 'function' ? initial() : initial;
      const setState = (next) => {
        const val = typeof next === 'function' ? next(fiber.hooks[idx]) : next;
        if (!Object.is(val, fiber.hooks[idx])) { fiber.hooks[idx] = val; fiber.scheduleRoot?.(); }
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
        if (!unmounted) { renderNow(); attachAll(rootFiber); }
      });
    };
    rootFiber.scheduleRoot = schedule;
    renderNow();
    attachAll(rootFiber);
    const handle = {
      tree: () => latestTree,
      async settle() { await new Promise(r => setTimeout(r, 25)); renderNow(); attachAll(rootFiber); },
      unmount() { if (!unmounted) { unmounted = true; unmountFiber(rootFiber); } },
    };
    roots.push(handle);
    return handle;
  }
  if (t?.after) t.after(() => { for (const r of [...roots]) r.unmount(); });

  const storage = new Map(Object.entries(storageInitial));
  const listeners = new Map();
  const slots = new Map();
  const win = {
    confirm: () => true,
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: k => { storage.delete(k); },
    },
    addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    dispatchEvent(ev) { for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev); },
    __ModuleLoader__: { load(mod) { ctx._loaded = mod; } },
  };
  const fetchImpl = async (_url, opts = {}) => {
    const { action, input } = JSON.parse(opts.body || '{}');
    const result = await apiHandler(action, input, opts);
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
  plugin.apply({
    effect: fn => fn(),
    locale: { register: () => {}, bind: () => key => key, subscribe: () => () => {}, getSnapshot: () => 'en' },
    slots: { inject: (_n, fn) => fn(), register: (meta, comp) => { slots.set(meta.name, comp); return () => slots.delete(meta.name); } },
    inject: () => () => {},
    get: () => null,
  });
  return { mount, App: slots.get('main') };
}

test('M3.8: external Task Board card on team with kanbanColumns runs selected multi-stage workflow (immediate & WIP-queued) without col:* hijacking', async (t) => {
  const dirA = mkdtempSync(path.join(tmpdir(), 'dsh-m3-kanban-a-'));
  const dirB = mkdtempSync(path.join(tmpdir(), 'dsh-m3-kanban-b-'));
  t.after(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  const stages = [
    { id: 'plan', title: 'Plan', mode: 'single', role: 'analyst', readOnly: true, gate: 'none', prompt: 'Plan task' },
    { id: 'impl', title: 'Implement', mode: 'single', role: 'developer', gate: 'lead', reworkToStageId: 'plan', prompt: 'Implement task' },
  ];
  const workflow = compileStagesToWorkflow({ id: 'wf-kb-ext', name: 'External Multi-Stage' }, stages);
  const team = makeTeam({
    coordinatorMode: 'gatekeeper',
    limits: {
      maxSteps: 60,
      timeoutSeconds: 300,
      maxMessages: 20,
      maxParallel: 3,
      maxAttempts: 2,
      maxTokens: 4096,
      maxTotalTokens: 100000,
      maxConcurrentTasks: 1,
    },
    kanbanColumns: [
      { id: 'dev-col', title: 'Dev Col', role: 'developer', readOnly: false, autoStart: true, autoAdvance: false, sessionMode: 'reuse_role' },
    ],
  });

  const executedByCard = new Map();
  let releaseHold;
  const harness = makeBoardHarness(t, {
    cwd: dirA,
    teams: [{ id: 'team-kb-r1', draftId: 'team-kb', revision: 1, team }],
    workflows: [{ id: 'wf-kb-r1', draftId: 'wf-kb', revision: 1, workflow }],
    roleRunner: async ({ task, stage, isLeadCheck }) => {
      const key = task.externalTaskId || task.title;
      if (!executedByCard.has(key)) executedByCard.set(key, []);
      executedByCard.get(key).push(stage.id);
      if (key === 'ext-hold' && stage.id === 'plan') {
        await new Promise((r) => { releaseHold = r; });
      }
      if (isLeadCheck) return { text: 'VERDICT: {"decision":"accept","reason":"ok"}', usedTokens: 5 };
      return { text: `Done ${stage.id}`, usedTokens: 5 };
    },
  });

  await harness.ext.start(harness.host);

  // 1) Immediate external card on team with kanbanColumns
  harness.addCard(
    { id: 'ext-hold', title: 'External Hold', status: 'backlog' },
    { teamRevisionId: 'team-kb-r1', workflowRevisionId: 'wf-kb-r1', policy: 'auto', autoStartOnTodo: true, cwd: dirA },
  );
  harness.moveCard('ext-hold', 'todo');
  await waitUntil(() => Boolean(releaseHold));

  // 2) WIP-queued external card on the SAME team (different cwd so no CWD conflict) -> promoted via promoteQueuedRun
  harness.addCard(
    { id: 'ext-queued', title: 'External Queued', status: 'backlog' },
    { teamRevisionId: 'team-kb-r1', workflowRevisionId: 'wf-kb-r1', policy: 'auto', autoStartOnTodo: true, cwd: dirB },
  );
  harness.moveCard('ext-queued', 'todo');
  await waitUntil(() => harness.getExt('ext-queued')?.run?.phase === 'queued_wip');

  releaseHold();
  await waitUntil(() => harness.getCard('ext-hold')?.status === 'done');
  await waitUntil(() => harness.getCard('ext-queued')?.status === 'done');

  assert.deepEqual(executedByCard.get('ext-hold'), ['plan', 'impl', 'impl-gate']);
  assert.deepEqual(executedByCard.get('ext-queued'), ['plan', 'impl', 'impl-gate']);

  const backingItems = harness.store.list('items').filter((it) => it.externalTaskId);
  for (const it of backingItems) {
    assert.ok(!String(it.status).startsWith('col:'), `External backing item ${it.id} must never transition to col:* (got ${it.status})`);
  }
  const runs = harness.store.list('runs').filter((r) => r.snapshot?.item?.externalTaskId);
  assert.equal(runs.length, 2);
  for (const r of runs) {
    assert.equal(r.snapshot.workflow.name, 'External Multi-Stage');
    assert.ok(!r.snapshot.workflow.nodes.some((n) => n.id === 'dev-col'));
  }

  // Embedded item on the same team MUST still support kanbanColumns!
  const embItem = await harness.service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Embedded Kanban Item',
      description: 'Embedded should still use kanbanColumns',
      criteria: 'C',
      cwd: dirA,
      teamRevisionId: 'team-kb-r1',
      priority: 5,
    },
  }, 'user');
  const embStarted = await harness.service.operate('start_item', {
    id: embItem.id,
    expectedRevision: embItem.revision,
    idempotencyKey: 'emb-kb-1',
  }, 'user');
  const embRun = await waitUntil(() => {
    const r = harness.store.get('runs', embStarted.run?.id ?? embStarted.id);
    return r && ['succeeded', 'failed'].includes(r.status) ? r : null;
  });
  assert.equal(embRun.status, 'succeeded');
  assert.match(embRun.snapshot.workflow.name, /^Канбан · Dev Col/);
  assert.equal(harness.store.get('items', embItem.id).status, 'col:dev-col');
});

test('M3.9: criteriaVisibility=lead_only recursively redacts start.criteria across parallel & join forwarding in both SessionFirstDriver and testRoleRunner', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-m3-par-criteria-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const SECRET = 'ULTRA_SECRET_CRITERIA_42';
  const stages = [
    { id: 'par', title: 'Parallel Stage', mode: 'parallel', roles: ['developer', 'analyst'], criteriaVisibility: 'lead_only', gate: 'lead', prompt: 'Work in parallel' },
    { id: 'post', title: 'Post Join Stage', mode: 'single', role: 'developer', criteriaVisibility: 'lead_only', gate: 'none', prompt: 'Continue after join' },
    { id: 'visible', title: 'All Visible Stage', mode: 'single', role: 'reviewer', readOnly: true, criteriaVisibility: 'all', gate: 'none', prompt: 'Can see all' },
  ];
  const wfBase = compileStagesToWorkflow({ id: 'wf-par-crit', name: 'Parallel Criteria Flow' }, stages);
  const team = makeTeam({ coordinatorMode: 'gatekeeper' });
  const workflow = compileWorkflowWithCoordinator(wfBase, team);

  // 1) SessionFirstDriver
  const sessionPrompts = new Map();
  const { store: sStore, service: sService } = await createSessionDriverHarness(t, dir, {
    onTurn: async () => ({ text: 'VERDICT: {"decision":"accept","reason":"ok"}\nCompleted.' }),
  });
  await sStore._write((s) => {
    s.tables.teamRevisions['team-pc-r1'] = { id: 'team-pc-r1', draftId: 'team-pc', revision: 1, team, publishedAt: Date.now() };
    s.tables.workflowRevisions['wf-pc-r1'] = { id: 'wf-pc-r1', draftId: 'wf-pc', revision: 1, workflow, publishedAt: Date.now() };
  });
  const origBuild = sService.sessionDriver.buildStagePrompt.bind(sService.sessionDriver);
  sService.sessionDriver.buildStagePrompt = (args) => {
    const built = origBuild(args);
    sessionPrompts.set(args.node?.id, built);
    return built;
  };
  const sItem = await sService.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Public task',
      description: 'Public desc',
      criteria: SECRET,
      cwd: dir,
      teamRevisionId: 'team-pc-r1',
      workflowRevisionId: 'wf-pc-r1',
      priority: 5,
    },
  });
  const sStart = await sService.operate('start_item', { id: sItem.id, expectedRevision: sItem.revision, idempotencyKey: 'pc-sf-1' }, 'user');
  const sRun = await waitUntil(() => {
    const r = sStore.get('runs', sStart.run?.id ?? sStart.id);
    return r && ['succeeded', 'failed'].includes(r.status) ? r : null;
  });
  assert.equal(sRun.status, 'succeeded', sRun.error ?? '');
  assert.doesNotMatch(sessionPrompts.get('par-1') ?? '', /ULTRA_SECRET_CRITERIA_42/);
  assert.doesNotMatch(sessionPrompts.get('par-2') ?? '', /ULTRA_SECRET_CRITERIA_42/);
  assert.doesNotMatch(sessionPrompts.get('post') ?? '', /ULTRA_SECRET_CRITERIA_42/);
  assert.match(sessionPrompts.get('par-lead-gate') ?? '', /ULTRA_SECRET_CRITERIA_42/);
  assert.equal(resolveCriteriaVisibility({
    run: sRun,
    node: { id: 'final-gate', type: 'role', config: { role: 'lead', criteriaVisibility: 'lead_only' } },
    item: sRun.snapshot.item,
    profile: team.coordinator,
  }), 'all');
  assert.match(sessionPrompts.get('visible') ?? '', /ULTRA_SECRET_CRITERIA_42/);

  // 2) testRoleRunner (_executeWithTestRoleRunner)
  const runnerPrompts = new Map();
  const harness = makeBoardHarness(t, {
    cwd: dir,
    teams: [{ id: 'team-pc-r1', draftId: 'team-pc', revision: 1, team }],
    workflows: [{ id: 'wf-pc-r1', draftId: 'wf-pc', revision: 1, workflow }],
    roleRunner: async ({ node, prompt }) => {
      runnerPrompts.set(node.id, prompt ?? '');
      return { text: 'VERDICT: {"decision":"accept","reason":"ok"}', usedTokens: 5 };
    },
  });
  const rItem = await harness.service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Public task runner',
      description: 'Public desc',
      criteria: SECRET,
      cwd: dir,
      teamRevisionId: 'team-pc-r1',
      workflowRevisionId: 'wf-pc-r1',
      priority: 5,
    },
  });
  const rStart = await harness.service.operate('start_item', { id: rItem.id, expectedRevision: rItem.revision, idempotencyKey: 'pc-tr-1' }, 'user');
  const rRun = await waitUntil(() => {
    const r = harness.store.get('runs', rStart.run?.id ?? rStart.id);
    return r && ['succeeded', 'failed'].includes(r.status) ? r : null;
  });
  assert.equal(rRun.status, 'succeeded', rRun.error ?? '');
  assert.doesNotMatch(runnerPrompts.get('par-1') ?? '', /ULTRA_SECRET_CRITERIA_42/);
  assert.doesNotMatch(runnerPrompts.get('par-2') ?? '', /ULTRA_SECRET_CRITERIA_42/);
  assert.doesNotMatch(runnerPrompts.get('post') ?? '', /ULTRA_SECRET_CRITERIA_42/);
  assert.match(runnerPrompts.get('par-lead-gate') ?? '', /ULTRA_SECRET_CRITERIA_42/);
  assert.match(runnerPrompts.get('final-gate') ?? '', /ULTRA_SECRET_CRITERIA_42/);
  assert.match(runnerPrompts.get('visible') ?? '', /ULTRA_SECRET_CRITERIA_42/);
});

test('M3.10: catalog and App visibleRuns exclude externalTaskId runs while preserving embedded Studio runs', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-m3-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const wf = compileStagesToWorkflow({ id: 'wf-cat', name: 'Catalog Flow' }, [
    { id: 'only', title: 'Only', mode: 'single', role: 'developer', gate: 'none', prompt: 'Run' },
  ]);
  const harness = makeBoardHarness(t, {
    cwd: dir,
    teams: [{ id: 'team-cat-r1', draftId: 'team-cat', revision: 1, team: makeTeam({ coordinatorMode: 'none' }) }],
    workflows: [{ id: 'wf-cat-r1', draftId: 'wf-cat', revision: 1, workflow: wf }],
    roleRunner: async () => ({ text: 'OK', usedTokens: 5 }),
  });
  await harness.ext.start(harness.host);

  // Embedded item & run
  const embItem = await harness.service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Embedded Visible', description: 'D', criteria: 'C', cwd: dir, teamRevisionId: 'team-cat-r1', workflowRevisionId: 'wf-cat-r1', priority: 5 },
  });
  const embStart = await harness.service.operate('start_item', { id: embItem.id, expectedRevision: embItem.revision, idempotencyKey: 'cat-emb-1' }, 'user');
  const embRunId = embStart.run?.id ?? embStart.id;
  await waitUntil(() => harness.store.get('runs', embRunId)?.status === 'succeeded');

  // External item & run
  harness.addCard(
    { id: 'ext-cat-1', title: 'External Hidden', status: 'backlog' },
    { teamRevisionId: 'team-cat-r1', workflowRevisionId: 'wf-cat-r1', policy: 'auto', autoStartOnTodo: true, cwd: dir },
  );
  harness.moveCard('ext-cat-1', 'todo');
  await waitUntil(() => harness.getCard('ext-cat-1')?.status === 'done');

  const catalog = await harness.service.operate('catalog', {}, 'user');
  assert.equal(catalog.items.length, 1);
  assert.equal(catalog.items[0].id, embItem.id);
  assert.equal(catalog.runs.length, 1);
  assert.equal(catalog.runs[0].id, embRunId);
  assert.ok(!catalog.runs.some((r) => r.snapshot?.item?.externalTaskId));

  // Client App visibleRuns must ALSO exclude external runs even when data.items already stripped them
  const env = loadBundledAppEnv({
    t,
    storageInitial: { 'teamStudio.view': 'board' },
    apiHandler: async (action) => {
      if (action === 'catalog') {
        return {
          teams: [],
          workflows: [],
          teamRevisions: [],
          workflowRevisions: [],
          items: [{ id: 'item-emb', title: 'Embedded Visible', status: 'review', revision: 1, history: ['run-emb'] }],
          runs: [
            { id: 'run-emb', itemId: 'item-emb', status: 'succeeded', snapshot: { item: { title: 'Embedded Visible' }, workflow: { nodes: [] } }, nodes: {}, events: [] },
            { id: 'run-ext', itemId: 'item-ext', status: 'succeeded', snapshot: { item: { title: 'External Hidden', externalTaskId: 'ext-cat-1' }, workflow: { nodes: [] } }, nodes: {}, events: [] },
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
  const runButtons = collectNodes(app.tree()).filter((n) => n.type === 'button' && n.props?.className === 'list-button');
  assert.equal(runButtons.length, 1);
  assert.ok(runButtons[0].children.flat(Infinity).join('').includes('Embedded Visible'));
  assert.ok(!runButtons[0].children.flat(Infinity).join('').includes('External Hidden'));
  app.unmount();
});

test('M3.11: sessionController.create preset fallback enforces strict allow mode and updates roleSessionMeta.roleFingerprint to standard', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-m3-preset-fb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let persisted = initialState();
  const store = new StudioStore({
    global: { get: () => clone(persisted), set: async (v) => { persisted = clone(v); } },
  });
  const liveAgents = new Map();
  const sessionEvents = new Map();
  const projectionRegistrations = [];
  const restrictCalls = [];
  const createCalls = [];
  const registeredTools = new Map();

  function pushEv(session, type, data) {
    if (!sessionEvents.has(session.id)) sessionEvents.set(session.id, []);
    sessionEvents.get(session.id).push({ type, data, time: Date.now() });
    for (const reg of projectionRegistrations) {
      let state = reg.init();
      for (const ev of sessionEvents.get(session.id)) state = reg.apply(state, ev);
      reg.states.set(session.id, state);
    }
  }

  const sessionController = {
    async create({ sessionId, agentPreset }) {
      createCalls.push({ sessionId, agentPreset });
      if (agentPreset === 'gt-1c-missing') throw new Error('Unknown agent preset: gt-1c-missing');
      const session = { id: sessionId, header: { cwd: dir } };
      const restrictable = new Set(['read', 'glob', 'grep', 'write', 'edit', 'subagent', ...registeredTools.keys()]);
      const agent = {
        id: sessionId,
        session,
        cwd: dir,
        meta: { cwd: dir, agentPreset },
        model: { current: () => ({ provider: 'openai-codex', model: 'gpt-6-astra' }), select: () => {} },
        ctx: {
          on: () => () => {},
          tools: {
            view: () => ({ restrictableNames: restrictable }),
            restrict: (arg) => restrictCalls.push({ sessionId, arg }),
          },
        },
        cancel() {},
        async dispose() { liveAgents.delete(sessionId); },
      };
      liveAgents.set(sessionId, agent);
      return { sessionId, agentPreset };
    },
    async resolveAgent(id) { return { agent: liveAgents.get(id) }; },
    async rename({ title }) { return { title, seq: 1 }; },
    async prompt({ sessionId }) {
      const agent = liveAgents.get(sessionId);
      pushEv(agent.session, 'turn/start', {});
      pushEv(agent.session, 'request/header', { header: { config: agent.model.current() } });
      pushEv(agent.session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Done step' }] } });
      pushEv(agent.session, 'turn/end', { reason: { kind: 'completed' } });
      return { accepted: true };
    },
  };

  const ctx = {
    on: () => () => {},
    get(name) {
      if (name === 'sessionController') return sessionController;
      if (name === 'sessionTitle') return { rename: (_s, title) => ({ title, seq: 1 }) };
      if (name === 'permissionPresets') return { names: ['read-only', 'workspace-write'], set: () => {} };
      return undefined;
    },
    agents: { get: (id) => liveAgents.get(id) },
    tools: {
      register(def, opts = {}) { registeredTools.set(def.name, { def, opts }); return () => registeredTools.delete(def.name); },
      schemas: () => [...registeredTools.values()].map((v) => v.def),
    },
    sessionProjections: {
      async register({ key, init, apply }) {
        const reg = { key, init, apply, states: new Map() };
        projectionRegistrations.push(reg);
        return { stateOf: (s) => reg.states.get(s.id) ?? init(), dispose: async () => {} };
      },
      stateOf: (s, key) => {
        const reg = projectionRegistrations.find((r) => r.key === key);
        return reg ? (reg.states.get(s.id) ?? reg.init()) : undefined;
      },
    },
    workingDirectory: { defaultDirectory: dir, ensure: async () => dir },
    llm: { listProviders: () => [{ id: 'openai-codex', name: 'OpenAI Codex' }], listModels: async () => [{ id: 'gpt-6-astra', name: 'GPT-6 Astra' }], resolveModelInfo: async () => ({}), resolveCallConfig: async (v) => v },
    logger: { warn() {}, error() {}, info() {} },
  };

  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();
  service.sessionDriver.pollIntervalMs = 5;
  t.after(async () => { await service.close().catch(() => {}); });

  const roleDef = makeRole('developer', { agentPreset: 'gt-1c-missing', tools: ['read', 'glob', 'grep'] });
  const team = makeTeam({ coordinatorMode: 'none', roles: [roleDef] });
  const wf = compileStagesToWorkflow({ id: 'wf-fb', name: 'Fallback Flow' }, [
    { id: 's1', title: 'Stage 1', mode: 'single', role: 'developer', gate: 'none', prompt: 'Step 1' },
    { id: 's2', title: 'Stage 2', mode: 'single', role: 'developer', gate: 'none', prompt: 'Step 2' },
  ]);
  await store._write((s) => {
    s.tables.teamRevisions['team-fb-r1'] = { id: 'team-fb-r1', draftId: 'team-fb', revision: 1, team, publishedAt: Date.now() };
    s.tables.workflowRevisions['wf-fb-r1'] = { id: 'wf-fb-r1', draftId: 'wf-fb', revision: 1, workflow: wf, publishedAt: Date.now() };
  });

  const item = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Preset fallback card', description: 'D', criteria: 'C', cwd: dir, teamRevisionId: 'team-fb-r1', workflowRevisionId: 'wf-fb-r1', priority: 5 },
  });
  const started = await service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'fb-1' }, 'user');
  const doneRun = await waitUntil(() => {
    const r = store.get('runs', started.run?.id ?? started.id);
    return r && ['succeeded', 'failed'].includes(r.status) ? r : null;
  });
  assert.equal(doneRun.status, 'succeeded', doneRun.error ?? '');
  assert.ok(restrictCalls.length >= 1);
  for (const call of restrictCalls) {
    assert.ok(Array.isArray(call.arg.allow), 'Fallback session must enforce strict restrict({ allow }) instead of deny');
    assert.equal(call.arg.deny, undefined);
  }
  const updatedItem = store.get('items', item.id);
  const expectedStandardFp = contentHash({
    teamRevisionId: 'team-fb-r1',
    role: roleDef.name,
    provider: roleDef.provider,
    model: roleDef.model,
    reasoningEffort: null,
    agentPreset: 'standard',
    prompt: roleDef.prompt,
    tools: roleDef.tools,
  });
  assert.equal(updatedItem.roleSessionMeta?.developer?.roleFingerprint, expectedStandardFp);
  // Because stored roleFingerprint is 'standard' while stage 2 requests 'gt-1c-missing', stage 2 re-attempts 'gt-1c-missing'
  assert.equal(createCalls.filter((c) => c.agentPreset === 'gt-1c-missing').length, 2);
});
