import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateTeamNext, contentHash } from '../definitions.js';
import { BUILTIN_PIPELINES, compileStagesToWorkflow } from '../pipeline-recipes.js';
import { evaluateTeamsForTask, normalizeAiTriageResponse, analyzeTaskRequirements } from '../triage-advisor.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

function createServiceFixture(t, { withAgents = false } = {}) {
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => structuredClone(persisted),
      set: async (v) => { persisted = structuredClone(v); },
    },
  });
  const createdSessions = [];
  const ctx = {
    on: () => () => {},
    get: (name) => name === 'agentDefaultModel'
      ? { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
      : undefined,
    agentPresets: { composedPreset: () => undefined, mount: async () => {} },
    workingDirectory: { defaultDirectory: process.cwd() },
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (v) => v,
    },
    ...(withAgents
      ? {
          agents: {
            create: async ({ sessionId, setup }) => {
              createdSessions.push(sessionId);
              const session = { id: sessionId };
              const handlers = new Map();
              const agent = {
                id: sessionId,
                session,
                status: 'idle',
                followup: () => {},
              };
              const agentCtx = {
                agent,
                tools: { restrict: () => {} },
                on: (ev, cb) => handlers.set(ev, cb),
              };
              await setup?.(agentCtx, agent);
              return { agent, dispose: async () => {} };
            },
          },
        }
      : {}),
    logger: { error() {}, warn() {} },
  };
  return {
    store,
    createdSessions,
    async init() {
      const traceState = new Map();
      const service = await new StudioService(ctx, {
        store,
        trace: { stateOf: (session) => traceState.get(session?.id) },
        legacyAnalysisForTests: true,
      }).initialize();
      t.after(() => service.close());
      return { service, traceState, ctx };
    },
  };
}

test('definitions preserve legacy hashes when coordinatorMode and title are absent, while validating new fields', () => {
  const legacy = validateTeamNext({
    name: 'Legacy team',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Gate', tools: ['read'] },
    roles: [{ name: 'analyst', provider: 'p', model: 'm', prompt: 'Read', tools: ['read'] }],
  });
  assert.equal('coordinatorMode' in legacy, false);
  assert.equal('title' in legacy.coordinator, false);

  const rebuilt = validateTeamNext({
    name: 'Orchestrated team',
    coordinatorMode: 'orchestrator',
    coordinator: { name: 'lead', title: 'Техлид', provider: 'p', model: 'm', prompt: 'Plan & verify', tools: ['read', 'pwsh'] },
    roles: [{ name: 'developer', title: 'Разработчик', provider: 'p', model: 'm', prompt: 'Code', tools: ['read', 'write', 'edit', 'pwsh'] }],
    policy: { mode: 'trusted-exec' },
  });
  assert.equal(rebuilt.coordinatorMode, 'orchestrator');
  assert.equal(rebuilt.coordinator.title, 'Техлид');
  assert.equal(rebuilt.roles[0].title, 'Разработчик');
  assert.notEqual(contentHash(legacy), contentHash(rebuilt));
});

test('triage-advisor rejects diagnostic smoke fixtures and read-only teams for coding+test tasks and builds valid proposedTeam', () => {
  const req = analyzeTaskRequirements({
    title: 'Починить форму входа и прогнать автотесты',
    task: 'Исправить валидацию пароля и запустить unit-тесты',
  });
  assert.equal(req.needsWrite, true);
  assert.equal(req.needsExec, true);
  assert.equal(req.requiredPolicy, 'trusted-exec');

  const smokeTeam = {
    id: 'smoke-r1',
    draftId: 'smoke',
    revision: 1,
    team: validateTeamNext({
      name: '[E5 smoke] Только чтение тестового файла',
      coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Прочитай только facts.txt', tools: ['read'] },
      roles: [{ name: 'analyst', provider: 'p', model: 'm', prompt: 'Прочитай facts.txt', tools: ['read'] }],
      policy: { mode: 'analysis' },
      limits: { maxSteps: 10, timeoutSeconds: 60, maxMessages: 2, maxParallel: 1, maxAttempts: 1, maxTokens: 4096, maxTotalTokens: 10000 },
    }),
  };

  const models = [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }];
  const res = evaluateTeamsForTask({
    title: 'Починить форму входа',
    task: 'Внести правки в auth.js и запустить тесты',
    teams: [smokeTeam],
    pipelines: BUILTIN_PIPELINES,
    models,
  });
  assert.equal(res.verdict, 'create_team');
  assert.equal(res.recommendedTeamId, null);
  assert.ok(res.missingCapabilities.length > 0);
  const validatedProposal = validateTeamNext(res.proposedTeam);
  assert.equal(validatedProposal.policy.mode, 'trusted-exec');
  assert.ok(validatedProposal.roles.some((r) => r.tools.includes('write') && r.tools.includes('pwsh')));

  // Safety guard: even if an AI JSON falsely recommends the smoke fixture, normalizeAiTriageResponse rejects it
  const aiGuarded = normalizeAiTriageResponse(
    JSON.stringify({ verdict: 'match', recommendedTeamId: 'smoke-r1', recommendedPipelineId: 'preset:quick', summary: 'Use smoke' }),
    res,
    { teams: [smokeTeam], pipelines: BUILTIN_PIPELINES, models },
  );
  assert.equal(aiGuarded.verdict, 'create_team');
  assert.equal(aiGuarded.recommendedTeamId, null);
});

test('StudioService triage_task and triage_create_draft enforce userOnly, avoid team-studio-* prefix, and save draft without publishing', async (t) => {
  const f = createServiceFixture(t, { withAgents: true });
  const { service } = await f.init();

  await assert.rejects(service.operate('triage_task', { task: 'Fix bug' }, 'agent'), /USER_ONLY/);
  await assert.rejects(service.operate('triage_create_draft', { team: {} }, 'agent'), /USER_ONLY/);

  const triage = await service.operate('triage_task', { task: 'Реализовать экспорт отчёта и написать тесты', cwd: process.cwd() }, 'user');
  assert.equal(triage.verdict, 'create_team');
  assert.ok(triage.proposedTeam);
  assert.ok(f.createdSessions.every((sid) => sid.startsWith('triage-') && !sid.startsWith('team-studio-')));

  const draft = await service.operate('triage_create_draft', { team: triage.proposedTeam }, 'user');
  assert.ok(draft.id);
  assert.equal(draft.revision, 1);
  assert.equal(f.store.list('teamRevisions').length, 0); // NOT auto-published
});

test('board-extension rebuilt coordinator modes: orchestrator plans, injects directives, skips stages, synthesizes; none skips lead entirely; requireTriage blocks auto-start', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-coord-modes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const teamRevisionsMap = new Map();

  const orchTeam = validateTeamNext({
    name: 'Orch Team',
    coordinatorMode: 'orchestrator',
    coordinator: { name: 'lead', provider: 'test', model: 'small', prompt: 'Plan and synthesize', tools: ['read'] },
    roles: [
      { name: 'analyst', provider: 'test', model: 'small', prompt: 'Analyze', tools: ['read'] },
      { name: 'developer', provider: 'test', model: 'small', prompt: 'Code', tools: ['read', 'write'] },
    ],
    policy: { mode: 'project-edit' },
  });
  const directTeam = validateTeamNext({
    name: 'No-Lead Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', provider: 'test', model: 'small', prompt: 'Unused', tools: ['read'] },
    roles: [
      { name: 'developer', provider: 'test', model: 'small', prompt: 'Code fast', tools: ['read', 'write'] },
    ],
    policy: { mode: 'project-edit' },
  });
  teamRevisionsMap.set('orch-r1', { id: 'orch-r1', draftId: 'orch', revision: 1, team: orchTeam });
  teamRevisionsMap.set('none-r1', { id: 'none-r1', draftId: 'none', revision: 1, team: directTeam });

  const twoStageWf = compileStagesToWorkflow(
    { name: 'Two stage' },
    [
      { id: 'research', title: 'Research', mode: 'single', role: 'analyst', readOnly: true, prompt: 'Inspect', gate: 'none' },
      { id: 'build', title: 'Build', mode: 'single', role: 'developer', readOnly: false, prompt: 'Build it', gate: 'lead' },
    ],
  );
  const wfMap = new Map([['wf-2stage', { id: 'wf-2stage', draftId: 'wf', revision: 1, workflow: twoStageWf }]]);

  const { service } = createUnifiedService(t, {
    ctx: { workingDirectory: { defaultDirectory: dir } },
    teams: [
      { id: 'orch-r1', draftId: 'orch', revision: 1, team: orchTeam },
      { id: 'none-r1', draftId: 'none', revision: 1, team: directTeam },
    ],
    workflows: [{ id: 'wf-2stage', draftId: 'wf', revision: 1, workflow: twoStageWf }],
  });

  const calls = [];
  const ext = createBoardExtension({
    ctx: { workingDirectory: { defaultDirectory: dir } },
    service,
    taskBoard: {
      async apply(_req, action) {
        if (action.kind === 'record-external-outcome') {
          const item = tasks.get(action.taskId);
          item.status = action.result === 'succeeded' ? 'done' : 'failed';
        }
        return { tasks: [...tasks.values()] };
      },
    },
    pollIntervalMs: 5,
    roleRunner: async ({ stage, role, prompt, isLeadCheck, onVerdict }) => {
      calls.push({ stageId: stage.id, roleName: role.name, isLeadCheck, prompt });
      if (stage.id === 'lead-plan') {
        return {
          text: 'План готов.\nORCHESTRATOR_PLAN: {"brief":"Сразу реализуем по заданию","roleDirectives":{"build":"Сделай чистый патч"},"skipStageIds":["research"]}',
          usedTokens: 25,
        };
      }
      if (isLeadCheck) {
        onVerdict?.({ decision: 'accept', reason: 'Verified by coordinator' });
        return { text: 'Итог синтеза: всё проверено.', usedTokens: 30 };
      }
      return { text: `Done stage ${stage.id}`, usedTokens: 40 };
    },
  });

  const host = {
    tasks: {
      list: () => [...tasks.values()],
      get: (id) => tasks.get(id),
      async setStatus(id, s) {
        const prev = tasks.get(id).status;
        tasks.get(id).status = s;
        for (const cb of statusListeners) cb({ taskId: id, from: prev, to: s });
      },
    },
    integration: {
      read: (id) => structuredClone(integrations.get(id) ?? {}),
      write: (id, p) => {
        integrations.set(id, structuredClone(p));
        tasks.get(id).integrations = { [EXTENSION_ID]: structuredClone(p) };
        return p;
      },
    },
    events: {
      onStatusChanged: (cb) => { statusListeners.add(cb); return () => statusListeners.delete(cb); },
      onExecutionSettled: () => () => {},
      onTaskDeleted: () => () => {},
    },
    publish() {},
  };

  await ext.start(host);
  t.after(() => ext.stop());

  // 1. requireTriage blocks To Do auto-start until triage confirmed
  tasks.set('c-triage', { id: 'c-triage', title: 'Triage gate card', description: 'Test', status: 'backlog', workspaceId: 'ws' });
  await ext.handleAction({
    action: 'configure',
    taskId: 'c-triage',
    payload: { teamRevisionId: 'none-r1', pipelineId: 'wf-2stage', policy: 'auto', requireTriage: true, cwd: dir },
  });
  await host.tasks.setStatus('c-triage', 'todo');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(integrations.get('c-triage').run.phase, 'waiting_triage');
  assert.equal(calls.length, 0);

  // Confirm triage and start with none-r1 (coordinatorMode: 'none') -> skips build-gate AND policy=auto lead gate!
  await ext.handleAction({ action: 'start', taskId: 'c-triage', payload: { triage: { confirmedAt: Date.now(), signature: 'sig', verdict: 'match' } } });
  const deadline1 = Date.now() + 3000;
  while (Date.now() < deadline1 && tasks.get('c-triage').status !== 'done') await new Promise((r) => setTimeout(r, 10));
  assert.equal(tasks.get('c-triage').status, 'done');
  assert.deepEqual(calls.map((c) => `${c.stageId}:${c.roleName}:${c.isLeadCheck}`), [
    'research:developer:false',
    'build:developer:false',
  ]);

  // 2. Orchestrator mode runs lead-plan, skips 'research' as instructed by plan, injects brief+directive into 'build', and finishes lead gate
  calls.length = 0;
  tasks.set('c-orch', { id: 'c-orch', title: 'Orch card', description: 'Direct implement', status: 'backlog', workspaceId: 'ws' });
  await ext.handleAction({
    action: 'configure',
    taskId: 'c-orch',
    payload: { teamRevisionId: 'orch-r1', pipelineId: 'wf-2stage', policy: 'review', cwd: dir },
  });
  await ext.handleAction({ action: 'start', taskId: 'c-orch', payload: {} });
  const deadline2 = Date.now() + 3000;
  while (Date.now() < deadline2 && integrations.get('c-orch')?.run?.phase !== 'waiting_review') await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls.map((c) => `${c.stageId}:${c.roleName}`), [
    'lead-plan:lead',
    'build:developer',
    'build-gate:lead',
  ]);
  const buildCall = calls.find((c) => c.stageId === 'build');
  assert.match(buildCall.prompt, /Сразу реализуем по заданию/);
  assert.match(buildCall.prompt, /Сделай чистый патч/);
});

test('BUG-07: evaluateTeamsForTask requires >=2 roles for preset:council instead of matching 1-role read-only team', () => {
  const oneRoleTeam = {
    id: 'one-ro-r1',
    draftId: 'one-ro',
    revision: 1,
    team: validateTeamNext({
      name: 'Single Reader',
      coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Gate', tools: ['read'] },
      roles: [{ name: 'analyst', provider: 'p', model: 'm', prompt: 'Read', tools: ['read'] }],
      policy: { mode: 'analysis' },
    }),
  };
  const models = [{ id: 'p', models: [{ id: 'm' }] }];
  const res = evaluateTeamsForTask({
    title: 'Сравнение вариантов архитектуры',
    task: 'Сравни два архитектурных варианта и оцени компромиссы без правки файлов.',
    teams: [oneRoleTeam],
    pipelines: BUILTIN_PIPELINES,
    models,
  });
  assert.equal(res.recommendedPipelineId, 'preset:council');
  assert.equal(res.verdict, 'create_team');
  assert.ok(res.missingCapabilities.some((msg) => /2/.test(msg)));
  assert.ok(res.proposedTeam.roles.length >= 2);
});
