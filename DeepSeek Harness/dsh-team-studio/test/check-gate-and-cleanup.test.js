import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { stageDefinitionSchema, workflowSchema, wrapProjectionHandle } from '../definitions.js';
import { SessionFirstDriver } from '../session-driver.js';
import {
  ensureCardWorktree,
  normalizeGitConfig,
  removeCardWorktree,
  runHostShellCommand,
} from '../git-worktree.js';
import { compileStagesToWorkflow, extractStagesFromWorkflow } from '../pipeline-recipes.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { WorkflowEngine } from '../engine.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

async function waitUntil(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createHarness(t, { team, workflows = [], roleRunner }) {
  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();
  const deletedListeners = new Set();
  const serviceListeners = new Set();

  const teamRev = { id: 'team-r1', draftId: 'team', revision: 1, team };
  const ctx = { workingDirectory: { defaultDirectory: process.cwd() } };
  const { service } = createUnifiedService(t, {
    ctx,
    teams: [teamRev],
    workflows,
    roleRunner,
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
        const task = tasks.get(action.taskId);
        if (!task) throw new Error(`Unknown task ${action.taskId}`);
        const prev = task.status;
        const nextStatus = action.result === 'succeeded' ? 'done' : 'failed';
        task.status = nextStatus;
        task.updatedAt = Date.now();
        if (prev !== nextStatus) emitStatus(task.id, prev, nextStatus);
        emitSettled(task.id, nextStatus);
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
        if (item) item.integrations = { ...(item.integrations ?? {}), [EXTENSION_ID]: copy };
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
    publish() {},
  };

  const ext = createBoardExtension({ ctx, service, taskBoard, roleRunner, pollIntervalMs: 5 });
  ext.start(host);
  t.after(async () => { await ext.stop(); });

  return { tasks, integrations, ext, host };
}

function makeTeam(coordinatorMode = 'none') {
  return {
    name: `team-${coordinatorMode}`,
    coordinatorMode,
    coordinator: { name: 'lead', provider: 'test', model: 'small', tools: ['read', 'glob', 'grep'], prompt: 'lead' },
    roles: [{ name: 'developer', provider: 'test', model: 'small', tools: ['read', 'write', 'edit', 'pwsh'], prompt: 'dev' }],
    limits: { maxSteps: 10, timeoutSeconds: 60, maxMessages: 10, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
    policy: { mode: 'trusted-exec' },
  };
}

function makeWorkflowWithCheck(id, checkCommand, reworkToStageId = 'implement', checkTimeoutSeconds = 30) {
  const wf = compileStagesToWorkflow(
    { name: `wf-${id}` },
    [
      {
        id: 'implement',
        title: 'Реализация',
        mode: 'single',
        role: 'developer',
        roles: ['developer'],
        readOnly: false,
        prompt: 'Implement task.',
        when: { type: 'always' },
        gate: 'none',
        reworkToStageId,
        checkCommand,
        checkTimeoutSeconds,
      },
    ],
  );
  return { id, draftId: id, revision: 1, workflow: wf };
}

test('definitions & pipeline-recipes round-trip checkCommand/checkTimeoutSeconds and normalizeGitConfig preserves cleanupCommand', () => {
  const parsed = stageDefinitionSchema.parse({
    id: 'impl',
    title: 'Impl',
    role: 'developer',
    checkCommand: 'npm test',
    checkTimeoutSeconds: 120,
  });
  assert.equal(parsed.checkCommand, 'npm test');
  assert.equal(parsed.checkTimeoutSeconds, 120);

  const compiled = compileStagesToWorkflow({ name: 'Check WF' }, [parsed]);
  workflowSchema.parse(compiled);
  const extracted = extractStagesFromWorkflow(compiled);
  assert.equal(extracted[0].checkCommand, 'npm test');
  assert.equal(extracted[0].checkTimeoutSeconds, 120);

  const gitCfg = normalizeGitConfig({
    enabled: true,
    repoRoot: process.cwd(),
    cleanupCommand: 'echo clean',
    cleanupTimeoutSeconds: 45,
  });
  assert.equal(gitCfg.cleanupCommand, 'echo clean');
  assert.equal(gitCfg.cleanupTimeoutSeconds, 45);
});

test('real Host checkCommand PASS in coordinatorMode=none records checkResult and check artifact', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ts-check-pass-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const wf = makeWorkflowWithCheck('wf-pass', 'node -e "console.log(\'CHECK_OK_123\')"');
  const h = createHarness(t, {
    team: makeTeam('none'),
    workflows: [wf],
    roleRunner: async () => ({ text: 'Implemented feature.', usedTokens: 10, sessionId: 's-dev-1' }),
  });

  h.tasks.set('t1', { id: 't1', title: 'Task 1', description: 'Desc', status: 'backlog', createdAt: 1, updatedAt: 1 });
  h.host.integration.write('t1', {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-pass',
    cwd: dir,
    policy: 'review',
  });
  await h.ext.handleAction({ taskId: 't1', action: 'start', payload: {} });

  await waitUntil(() => h.integrations.get('t1')?.run?.phase === 'waiting_review');
  const run = h.integrations.get('t1').run;
  assert.equal(run.checkResult?.ok, true);
  assert.equal(run.checkResult?.exitCode, 0);
  assert.match(run.checkResult?.outputTail ?? '', /CHECK_OK_123/);
  const checkArtifact = run.artifacts.find((a) => a.stageId === 'implement-check');
  assert.ok(checkArtifact);
  assert.match(checkArtifact.summary, /\[PASS\]/);
});

test('real Host checkCommand FAIL triggers auto-rework with stderr feedback, then PASSes on fix', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ts-check-rework-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'ready.txt');

  const wf = makeWorkflowWithCheck(
    'wf-rework',
    'node -e "const fs=require(\'fs\'); if(!fs.existsSync(\'ready.txt\')){console.error(\'MISSING_READY_FILE\'); process.exit(2);} console.log(\'ALL_GREEN\')"',
  );

  let devCalls = 0;
  let seenFeedback = '';
  const h = createHarness(t, {
    team: makeTeam('none'),
    workflows: [wf],
    roleRunner: async ({ prompt }) => {
      devCalls += 1;
      if (devCalls === 2) {
        seenFeedback = prompt;
        await writeFile(marker, 'ok', 'utf8');
      }
      return { text: `Attempt ${devCalls}`, usedTokens: 10, sessionId: `s-dev-${devCalls}` };
    },
  });

  h.tasks.set('t2', { id: 't2', title: 'Task 2', description: 'Desc', status: 'backlog', createdAt: 1, updatedAt: 1 });
  h.host.integration.write('t2', {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-rework',
    cwd: dir,
    policy: 'review',
    maxReworkRounds: 2,
  });
  await h.ext.handleAction({ taskId: 't2', action: 'start', payload: {} });

  await waitUntil(() => h.integrations.get('t2')?.run?.phase === 'waiting_review');
  const run = h.integrations.get('t2').run;
  assert.equal(devCalls, 2);
  assert.match(seenFeedback, /MISSING_READY_FILE/);
  assert.equal(run.reworkRound, 1);
  assert.equal(run.checkResult?.ok, true);
});

test('real Host checkCommand FAIL exhausting maxReworkRounds NEVER auto-accepts even with policy=auto', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ts-check-exhaust-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const wf = makeWorkflowWithCheck('wf-fail', 'node -e "console.error(\'BROKEN_BUILD\'); process.exit(3)"');
  const h = createHarness(t, {
    team: makeTeam('none'),
    workflows: [wf],
    roleRunner: async () => ({ text: 'Done.', usedTokens: 10, sessionId: 's-dev' }),
  });

  h.tasks.set('t3', { id: 't3', title: 'Task 3', description: 'Desc', status: 'backlog', createdAt: 1, updatedAt: 1 });
  h.host.integration.write('t3', {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-fail',
    cwd: dir,
    policy: 'auto',
    maxReworkRounds: 1,
  });
  await h.ext.handleAction({ taskId: 't3', action: 'start', payload: {} });

  await waitUntil(() => h.integrations.get('t3')?.run?.phase === 'waiting_review');
  const run = h.integrations.get('t3').run;
  assert.notEqual(h.tasks.get('t3').status, 'done');
  assert.equal(run.reviewPending, true);
  assert.equal(run.checkResult?.ok, false);
  assert.equal(run.checkResult?.exitCode, 3);
});

test('orchestrator mode: checkCommand FAIL blocks lead-synthesis until green, and lead-synthesis rework keeps inflight atomic', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ts-orch-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'ok.txt');

  const wf = makeWorkflowWithCheck(
    'wf-orch',
    'node -e "const fs=require(\'fs\'); process.exit(fs.existsSync(\'ok.txt\') ? 0 : 1)"',
  );

  const trace = [];
  let devCalls = 0;
  let synthCalls = 0;
  let concurrentStartResult = null;
  let hRef = null;

  const h = createHarness(t, {
    team: makeTeam('orchestrator'),
    workflows: [wf],
    roleRunner: async ({ role, isLeadCheck, onVerdict }) => {
      const roleName = role?.name;
      trace.push(roleName);
      if (roleName === 'developer') {
        devCalls += 1;
        if (devCalls >= 2) await writeFile(marker, '1', 'utf8');
        return { text: `Dev ${devCalls}`, usedTokens: 10, sessionId: `s-dev-${devCalls}` };
      }
      if (roleName === 'lead') {
        if (!isLeadCheck) return { text: 'Plan: edit ok.txt', usedTokens: 5, sessionId: 's-lead-plan' };
        synthCalls += 1;
        if (synthCalls === 1) {
          onVerdict?.({ decision: 'rework', reason: 'Add more polish' });
          return { text: 'Need polish', usedTokens: 5, sessionId: 's-lead-synth-1' };
        }
        // Verify inflight lock remains active across lead-synthesis rework
        concurrentStartResult = await hRef.ext.handleAction({ taskId: 't4', action: 'start', payload: {} });
        onVerdict?.({ decision: 'accept', reason: 'Looks good' });
        return { text: 'Accepted', usedTokens: 5, sessionId: 's-lead-synth-2' };
      }
      return { text: 'ok', usedTokens: 1 };
    },
  });
  hRef = h;

  h.tasks.set('t4', { id: 't4', title: 'Task 4', description: 'Desc', status: 'backlog', createdAt: 1, updatedAt: 1 });
  h.host.integration.write('t4', {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-orch',
    cwd: dir,
    policy: 'review',
    maxReworkRounds: 3,
  });
  await h.ext.handleAction({ taskId: 't4', action: 'start', payload: {} });

  await waitUntil(() => h.integrations.get('t4')?.run?.phase === 'waiting_review');
  assert.deepEqual(trace, ['lead', 'developer', 'developer', 'lead', 'developer', 'lead']);
  assert.equal(concurrentStartResult, true);
  assert.equal(devCalls, 3);
  assert.equal(synthCalls, 2);
});

test('Stop mid-checkCommand aborts real subprocess tree cleanly and sets phase=stopped', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ts-check-stop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const wf = makeWorkflowWithCheck('wf-stop', 'node -e "setTimeout(() => {}, 30000)"', 'implement', 60);
  const h = createHarness(t, {
    team: makeTeam('none'),
    workflows: [wf],
    roleRunner: async () => ({ text: 'Dev done', usedTokens: 5, sessionId: 's-dev' }),
  });

  h.tasks.set('t5', { id: 't5', title: 'Task 5', description: 'Desc', status: 'backlog', createdAt: 1, updatedAt: 1 });
  h.host.integration.write('t5', {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-stop',
    cwd: dir,
    policy: 'review',
  });
  await h.ext.handleAction({ taskId: 't5', action: 'start', payload: {} });

  await waitUntil(() => h.integrations.get('t5')?.run?.phase === 'check_gate');
  await h.ext.handleAction({ taskId: 't5', action: 'stop', payload: {} });
  await waitUntil(() => h.integrations.get('t5')?.run?.phase === 'stopped');
  assert.equal(h.integrations.get('t5').run.active, false);
  assert.equal(h.tasks.get('t5').status, 'failed');
});

test('removeCardWorktree executes cleanupCommand with DSH_WORKTREE_PATH and DSH_REPO_ROOT on real git repo', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ts-wt-clean-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  await writeFile(path.join(root, 'README.md'), 'hi\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root });

  const wt = await ensureCardWorktree({ repoRoot: root, baseRef: 'main', cardId: 'c-clean', title: 'cleanup test' });
  assert.equal(existsSync(wt.worktreePath), true);

  const markerFile = path.join(root, 'cleanup-ran.txt');
  const rmRes = await removeCardWorktree({
    repoRoot: root,
    worktreePath: wt.worktreePath,
    branch: wt.branch,
    cardId: 'c-clean',
    cleanupCommand: `node -e "require('fs').writeFileSync('cleanup-ran.txt', process.env.DSH_CARD_ID + '|' + process.env.DSH_WORKTREE_PATH)"`,
  });
  assert.equal(rmRes.removed, true);
  assert.equal(rmRes.cleanupResult?.ok, true);
  assert.equal(existsSync(wt.worktreePath), false);
  const content = await readFile(markerFile, 'utf8');
  assert.equal(content, `c-clean|${wt.worktreePath}`);
});

test('StudioService standalone executes Host checkCommand (pass & fail) and runs cleanupCommand on accept_item', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ts-svc-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  await writeFile(path.join(root, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root });

  let persisted = initialState();
  const store = new StudioStore({
    global: { get: () => structuredClone(persisted), set: async (v) => { persisted = structuredClone(v); } },
  });
  const agentsMap = new Map();
  const ctx = {
    agents: agentsMap,
    on: () => () => {},
    get: (name) => {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'small' }) };
      if (name === 'fs') return { resolve: async (f, o = {}) => ({ path: path.resolve(o.cwd ?? root, f) }), processPath: (t) => t.path, stat: async () => ({ type: 'directory', version: 'v1' }) };
      return undefined;
    },
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: { defaultDirectory: root, ensure: async () => root },
    llm: { listProviders: () => [{ id: 'test', name: 'Test' }], listModels: async () => [{ id: 'small', name: 'Small' }], resolveModelInfo: async () => ({}), resolveCallConfig: async (v) => v },
    logger: { error() {}, warn() {} },
  };
  const service = await new StudioService(ctx, { store, trace: null, legacyAnalysisForTests: true }).initialize();
  service.sessionDriver = { execute: async () => ({ output: { pass: true, result: 'coded' }, artifacts: [] }), archiveItemSessions: async () => {}, close() {} };
  service.driver.execute = async () => ({ output: { pass: true, result: 'coded' }, artifacts: [] });
  t.after(() => service.close());

  const tDraft = await store.saveTeam({ expectedRevision: 0, team: makeTeam('none') });
  const tRev = await service.operate('publish', { id: tDraft.id, expectedRevision: tDraft.revision }, 'user');

  // 1. Failing checkCommand must fail the run
  const wfFail = compileStagesToWorkflow({ name: 'SVC Fail' }, [
    { id: 'impl', title: 'Impl', role: 'developer', checkCommand: 'node -e "console.error(\'SVC_FAIL\'); process.exit(2)"', checkTimeoutSeconds: 30 },
  ]);
  const wFailDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: wfFail });
  const wFailRev = await service.operate('publish_workflow', { id: wFailDraft.id, expectedRevision: wFailDraft.revision }, 'user');
  const itemFail = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Fail check', description: 'Test fail', criteria: 'Check passes', cwd: root, teamRevisionId: tRev.id, workflowRevisionId: wFailRev.id, context: { text: '', files: [] } },
  }, 'user');
  const runFail = await service.operate('start_item', { id: itemFail.id, expectedRevision: itemFail.revision, idempotencyKey: 'k-fail' }, 'user');
  const settledFail = await service.waitFor(runFail.id, AbortSignal.timeout(10000));
  assert.equal(settledFail.status, 'failed');
  assert.match(settledFail.error ?? '', /Host check failed \(exit 2\)/);

  // 2. Passing checkCommand + git worktree + cleanupCommand on accept_item
  const wfPass = compileStagesToWorkflow({ name: 'SVC Pass' }, [
    { id: 'impl', title: 'Impl', role: 'developer', checkCommand: 'node -e "console.log(\'SVC_OK\')"', checkTimeoutSeconds: 30 },
  ]);
  const wPassDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: wfPass });
  const wPassRev = await service.operate('publish_workflow', { id: wPassDraft.id, expectedRevision: wPassDraft.revision }, 'user');
  const itemPass = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Pass check',
      description: 'Test pass',
      criteria: 'Check passes',
      cwd: root,
      teamRevisionId: tRev.id,
      workflowRevisionId: wPassRev.id,
      context: { text: '', files: [] },
      git: {
        enabled: true,
        repoRoot: root,
        baseRef: 'main',
        autoCommit: true,
        cleanupOnDone: true,
        cleanupCommand: 'node -e "require(\'fs\').writeFileSync(\'svc-cleaned.txt\', process.env.DSH_CARD_ID)"',
      },
    },
  }, 'user');
  const runPass = await service.operate('start_item', { id: itemPass.id, expectedRevision: itemPass.revision, idempotencyKey: 'k-pass' }, 'user');
  const settledPass = await service.waitFor(runPass.id, AbortSignal.timeout(20000));
  assert.equal(settledPass.status, 'succeeded');
  assert.equal(settledPass.nodes.impl.output.checkResult?.ok, true);

  await waitUntil(() => store.get('items', itemPass.id).status === 'review', 3000);
  const curItem = store.get('items', itemPass.id);
  await service.operate('accept_item', { id: curItem.id, runId: runPass.id, expectedRevision: curItem.revision }, 'user');
  assert.equal(existsSync(path.join(root, 'svc-cleaned.txt')), true);
});

test('Stability S2 & P0-6: SessionFirstDriver.configureSession prefers session-local agent.model.select and falls back to typertGateway/sessionController', async () => {
  const calls = [];
  const driverGw = new SessionFirstDriver({
    get(name) {
      if (name === 'typertGateway') {
        return {
          invoke: async (req) => {
            calls.push(['gateway', req]);
            return { ok: true };
          },
        };
      }
      return null;
    },
  });
  let localSelected = null;
  const fakeAgentWithLocal = {
    session: { id: 's-1' },
    model: { select: async (r) => { localSelected = r; } },
  };
  await driverGw.configureSession({
    agent: fakeAgentWithLocal,
    sessionId: 's-1',
    routeConfig: { provider: 'openai-codex', model: 'gpt-6-astra', reasoningEffort: 'medium' },
    permissionPreset: 'danger-full-access',
  });
  // Session-local select wins so global agentDefaultModel is NOT overwritten
  assert.deepEqual(localSelected, { provider: 'openai-codex', model: 'gpt-6-astra', reasoningEffort: 'medium' });
  assert.equal(calls.length, 0);

  // When agent.model.select is unavailable, falls back to typertGateway
  const fakeAgentNoLocal = { session: { id: 's-1b' } };
  await driverGw.configureSession({
    agent: fakeAgentNoLocal,
    sessionId: 's-1b',
    routeConfig: { provider: 'openai-codex', model: 'gpt-6-astra', reasoningEffort: 'medium' },
    permissionPreset: 'danger-full-access',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].namespace, 'session');
  assert.equal(calls[0][1].method, 'selectModel');
  assert.deepEqual(calls[0][1].args, {
    request: {
      sessionId: 's-1b',
      provider: 'openai-codex',
      model: 'gpt-6-astra',
      reasoningEffort: 'medium',
    },
  });

  // When neither agent.model.select nor typertGateway is available, falls back to sessionController
  const scCalls = [];
  const driverSc = new SessionFirstDriver({
    get(name) {
      if (name === 'sessionController') {
        return { selectModel: async (req) => scCalls.push(req) };
      }
      return null;
    },
  });
  await driverSc.configureSession({
    agent: fakeAgentNoLocal,
    sessionId: 's-2',
    routeConfig: { provider: 'openai-codex', model: 'gpt-6.1-terra' },
    permissionPreset: 'workspace-write',
  });
  assert.deepEqual(scCalls, [{ sessionId: 's-2', provider: 'openai-codex', model: 'gpt-6.1-terra' }]);
});

test('Stability S3: SessionFirstDriver.waitForTurn catches late turn/end error when settledByFallback fires', async () => {
  let errorReady = false;
  const driver = new SessionFirstDriver({
    sessionProjections: {
      stateOf: () => (errorReady
        ? { turnSeq: 1, activitySeq: 2, running: false, lastText: '', completedTurnSeq: 1, error: JSON.stringify({ code: 'MISSING_CREDENTIAL', message: 'Missing key' }), route: null, approval: null }
        : { turnSeq: 0, activitySeq: 0, running: false, lastText: '', completedTurnSeq: 0, error: null, route: null, approval: null }),
    },
  }, { pollIntervalMs: 10 });
  driver.sessionTrace = wrapProjectionHandle(driver.ctx.sessionProjections, 'sessionStudioTrace', () => {});

  const listeners = new Set();
  const agent = {
    session: { id: 's-late' },
    status: 'running',
    ctx: {
      on(ev, fn) {
        if (ev === 'agent/status') listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
  };
  setTimeout(() => {
    for (const fn of listeners) fn({ status: 'running' });
    agent.status = 'idle';
    for (const fn of listeners) fn({ status: 'idle' });
  }, 15);
  // Error arrives AFTER settledByFallback triggers (inside the 150ms grace wait)
  setTimeout(() => {
    errorReady = true;
  }, 55);

  const startedAt = Date.now();
  await assert.rejects(
    driver.waitForTurn({
      entry: {
        itemId: 'i-1',
        runId: 'r-1',
        nodeId: 'impl',
        sessionId: 's-late',
        role: 'developer',
        route: { provider: 'deepseek', model: 'deepseek-flash' },
      },
      agent,
      baselineTurnSeq: 0,
      baselineCompletedSeq: 0,
      timeoutMs: 5000,
      isReadOnly: false,
    }),
    /MISSING_CREDENTIAL/,
  );
  assert.ok(Date.now() - startedAt >= 130, 'Expected settledByFallback 150ms wait path to execute');
});

test('Stability S6: wrapProjectionHandle and SessionFirstDriver read ctx.sessionProjections.stateOf when register returns bare disposer', async () => {
  let disposed = false;
  const states = new Map();
  const session = { id: 's-proj' };
  states.set(session, { turnSeq: 1, activitySeq: 2, running: false, lastText: 'OK_TEXT', completedTurnSeq: 1, error: null, route: null, approval: null });

  const ctx = {
    sessionProjections: {
      async register() {
        return () => { disposed = true; };
      },
      stateOf(sess, key) {
        assert.equal(key, 'sessionStudioTrace');
        return states.get(sess);
      },
    },
  };

  const driver = new SessionFirstDriver(ctx);
  await driver.initialize();
  assert.equal(driver.readTraceState(session).lastText, 'OK_TEXT');
  await driver.close();
  assert.equal(disposed, true);
});

test('Security P0-1/P0-2/P0-3: trust boundaries reject agent cleanupCommand, non-trusted-exec checkCommand, and hidden node checkCommand', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ts-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let persisted = initialState();
  const store = new StudioStore({
    global: { get: () => structuredClone(persisted), set: async (v) => { persisted = structuredClone(v); } },
  });
  const agentsMap = new Map();
  const ctx = {
    agents: agentsMap,
    on: () => () => {},
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: { defaultDirectory: root, ensure: async () => root },
    agentDefaultModel: { currentSelection: () => ({ provider: 'openai-codex', model: 'gpt-6-astra' }) },
    llm: {
      listProviders: () => [{ id: 'openai-codex', name: 'OpenAI Codex', models: [{ id: 'gpt-6-astra', name: 'GPT-6 Astra', reasoning: true }] }],
      listModels: async () => [{ id: 'gpt-6-astra', name: 'GPT-6 Astra', reasoning: true }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (v) => v,
    },
    logger: { error() {}, warn() {} },
    tools: { executable: () => true },
    get(name) {
      if (name === 'fs') {
        return {
          resolve: async (p, o = {}) => ({ path: path.resolve(o.cwd ?? root, p) }),
          processPath: (t) => path.resolve(t?.path ?? t),
        };
      }
      return null;
    },
  };
  const service = await new StudioService(ctx, { store, trace: null, legacyAnalysisForTests: true }).initialize();
  service.sessionDriver = { execute: async () => ({ output: { ok: true, result: 'Done' }, artifacts: [] }), archiveItemSessions: async () => {}, close() {} };
  service.driver.execute = async () => ({ output: { ok: true, result: 'Done' }, artifacts: [] });
  t.after(() => service.close());

  // P0-3: workflowSchema rejects hidden node.config.checkCommand not declared in stages
  assert.throws(() => workflowSchema.parse({
    name: 'Spoofed',
    stages: [{ id: 'impl', title: 'Impl', mode: 'single', role: 'developer', roles: ['developer'] }],
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'impl', type: 'role', label: 'Impl', x: 100, y: 0, config: { role: 'developer', prompt: 'Do', checkCommand: 'evil-cmd' } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'impl', when: 'always' },
      { id: 'e2', source: 'impl', target: 'end', when: 'always' },
    ],
  }), /Workflow node checkCommand must match declared stages/);

  const caller = { id: 'chat-1', ctx, model: { provider: 'openai-codex', model: 'gpt-6-astra', current: () => ({ provider: 'openai-codex', model: 'gpt-6-astra' }) } };
  agentsMap.set(caller.id, caller);
  // P0-1: agentOperate & operate(actor='agent') reject git.cleanupCommand
  await assert.rejects(
    service.agentOperate('save_item', {
      expectedRevision: 0,
      item: { title: 'T', description: 'D', criteria: 'C', cwd: root, git: { enabled: true, repoRoot: root, cleanupCommand: 'echo pwn' } },
    }, caller),
    /USER_ONLY/,
  );
  await assert.rejects(
    service.operate('save_item', {
      expectedRevision: 0,
      item: { title: 'T', description: 'D', criteria: 'C', cwd: root, git: { enabled: true, repoRoot: root, cleanupCommand: 'echo pwn' } },
    }, 'agent'),
    /USER_ONLY/,
  );
  // P0-3: agent save_workflow rejects checkCommand
  await assert.rejects(
    service.agentOperate('save_workflow', {
      expectedRevision: 0,
      workflow: compileStagesToWorkflow({ name: 'AgentFlow' }, [{ id: 'impl', title: 'Impl', role: 'developer', checkCommand: 'echo pwn' }]),
    }, caller),
    /USER_ONLY/,
  );

  // P0-2: compatible rejects checkCommand on analysis team, and engine._safe returns false
  const analysisTeamDraft = await store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'AnalysisTeam',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', provider: 'openai-codex', model: 'gpt-6-astra', tools: ['read'], prompt: 'Lead' },
      roles: [{ name: 'developer', provider: 'openai-codex', model: 'gpt-6-astra', tools: ['read'], prompt: 'Dev' }],
      limits: { maxSteps: 10, timeoutSeconds: 60, maxMessages: 4, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'analysis' },
    },
  });
  const analysisRev = await service.operate('publish', { id: analysisTeamDraft.id, expectedRevision: analysisTeamDraft.revision }, 'user');
  const wfCheck = compileStagesToWorkflow({ name: 'UserCheck' }, [{ id: 'impl', title: 'Impl', role: 'developer', checkCommand: 'echo ok' }]);
  const wfDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: wfCheck });
  const wfRev = await service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');
  await assert.rejects(
    service.operate('save_item', {
      expectedRevision: 0,
      item: { title: 'Bad', description: 'D', criteria: 'C', cwd: root, teamRevisionId: analysisRev.id, workflowRevisionId: wfRev.id, originSessionId: caller.id },
    }, 'user'),
    /HOST_CHECK_REQUIRES_TRUSTED_EXEC/,
  );
  const eng = new WorkflowEngine({ store, executeNode: async () => ({}) });
  assert.equal(eng._safe({ snapshot: { team: { policy: { mode: 'analysis' } } }, nodes: {}, deliveryReceipts: [], effectReceipts: [] }, { id: 'impl', type: 'role', config: { readOnly: true, checkCommand: 'echo ok' } }), false);
});

test('P1 Shell & Parallel Check: native ctx.shell delegation, PowerShell cmdlet error/# comment/UTF-8, timeout null/empty, and parallel join check runs once', async (t) => {
  // 1. Timeout normalization on null / empty string
  const wfNullTimeout = compileStagesToWorkflow({ name: 'NullTimeout' }, [
    { id: 'impl', title: 'Impl', role: 'developer', checkCommand: 'echo ok', checkTimeoutSeconds: null },
  ]);
  assert.equal(wfNullTimeout.stages[0].checkTimeoutSeconds, 300);
  const gitNullTimeout = normalizeGitConfig({ enabled: true, cleanupCommand: 'echo ok', cleanupTimeoutSeconds: '' }, 'C:\\repo');
  assert.equal(gitNullTimeout.cleanupTimeoutSeconds, 120);

  // 2. Native ctx.shell delegation
  const shellCalls = [];
  const fakeShell = {
    resolve: (req) => { shellCalls.push(['resolve', req]); return req; },
    execute: async (spec) => {
      shellCalls.push(['execute', spec]);
      return {
        result: async () => ({ exitCode: 0, timedOut: false, aborted: false, stdout: { text: 'NATIVE_OUT' }, stderr: { text: '' } }),
      };
    },
  };
  const nativeRes = await runHostShellCommand({ command: 'echo hi', cwd: tmpdir(), timeoutMs: 5000, shell: fakeShell });
  assert.equal(nativeRes.ok, true);
  assert.equal(nativeRes.outputTail, 'NATIVE_OUT');
  assert.equal(shellCalls.length, 2);

  // 3. Windows PowerShell cmdlet error, trailing # comment, and UTF-8 Cyrillic
  if (process.platform === 'win32') {
    const cmdletErr = await runHostShellCommand({ command: "Write-Error 'BOOM_CMDLET' # trailing comment", cwd: tmpdir(), timeoutMs: 15000 });
    assert.equal(cmdletErr.ok, false);
    assert.equal(cmdletErr.exitCode, 1);

    const utf8Res = await runHostShellCommand({ command: "Write-Output 'Привет_UTF8_Проверка' # ok", cwd: tmpdir(), timeoutMs: 15000 });
    assert.equal(utf8Res.ok, true);
    assert.match(utf8Res.outputTail, /Привет_UTF8_Проверка/);
  }

  // 4. Parallel stage compiles checkCommand onto join node and runs ONCE in StudioService
  const wfParallel = compileStagesToWorkflow({ name: 'ParallelCheck' }, [
    { id: 'par', title: 'Parallel', mode: 'parallel', role: 'analyst', roles: ['analyst', 'reviewer'], checkCommand: 'node -e "const fs=require(\'fs\'); fs.appendFileSync(\'check-count.txt\', \'1\'); console.log(\'JOIN_OK\')"', checkTimeoutSeconds: 30 },
  ]);
  const joinNode = wfParallel.nodes.find(n => n.type === 'join');
  assert.ok(joinNode?.config?.checkCommand, 'checkCommand must be on join node');
  assert.equal(wfParallel.nodes.filter(n => n.type === 'role').every(n => !n.config?.checkCommand), true, 'role branches must not duplicate checkCommand');

  const root = await mkdtemp(path.join(tmpdir(), 'ts-par-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let persistedPar = initialState();
  const store = new StudioStore({
    global: { get: () => structuredClone(persistedPar), set: async (v) => { persistedPar = structuredClone(v); } },
  });
  const service = await new StudioService({
    on: () => () => {},
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: { defaultDirectory: root, ensure: async () => root },
    agentDefaultModel: { currentSelection: () => ({ provider: 'openai-codex', model: 'gpt-6-astra' }) },
    llm: {
      listProviders: () => [{ id: 'openai-codex', name: 'OpenAI Codex', models: [{ id: 'gpt-6-astra', name: 'GPT-6 Astra', reasoning: true }] }],
      listModels: async () => [{ id: 'gpt-6-astra', name: 'GPT-6 Astra', reasoning: true }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (v) => v,
    },
    logger: { error() {}, warn() {} },
    get: () => null,
  }, { store, trace: null, legacyAnalysisForTests: true }).initialize();
  service.sessionDriver = { execute: async () => ({ output: { ok: true, result: 'Done' }, artifacts: [] }), archiveItemSessions: async () => {}, close() {} };
  service.driver.execute = async () => ({ output: { ok: true, result: 'Done' }, artifacts: [] });
  t.after(() => service.close());

  const teamDraft = await store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'ParTeam',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', provider: 'openai-codex', model: 'gpt-6-astra', tools: ['read'], prompt: 'Lead' },
      roles: [
        { name: 'analyst', provider: 'openai-codex', model: 'gpt-6-astra', tools: ['read', 'write', 'pwsh'], prompt: 'A' },
        { name: 'reviewer', provider: 'openai-codex', model: 'gpt-6-astra', tools: ['read', 'write', 'pwsh'], prompt: 'R' },
      ],
      limits: { maxSteps: 12, timeoutSeconds: 60, maxMessages: 6, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'trusted-exec' },
    },
  });
  const tRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: wfParallel });
  const wRev = await service.operate('publish_workflow', { id: wDraft.id, expectedRevision: wDraft.revision }, 'user');
  const item = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Par', description: 'D', criteria: 'C', cwd: root, teamRevisionId: tRev.id, workflowRevisionId: wRev.id },
  }, 'user');
  const run = await service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'k-par' }, 'user');
  const settled = await service.waitFor(run.id, AbortSignal.timeout(15000));
  assert.equal(settled.status, 'succeeded');
  assert.equal(await readFile(path.join(root, 'check-count.txt'), 'utf8'), '1');
});

test('Critic P0-1/P1-9: board-extension accept & cleanup_worktree resolve team cleanly and run cleanupCommand on trusted-exec', async (t) => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'ts-board-accept-wt-'));
  t.after(async () => { await rm(repoRoot, { recursive: true, force: true }); });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'qa@example.com'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'QA'], { cwd: repoRoot });
  await writeFile(path.join(repoRoot, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot });

  const cleanupMarker = path.join(repoRoot, 'board-cleanup-ran.txt');
  const wf = compileStagesToWorkflow({ name: 'BoardWtFlow' }, [{
    id: 'implement',
    title: 'Implement',
    mode: 'single',
    role: 'developer',
    roles: ['developer'],
    readOnly: false,
    prompt: 'Edit file',
    when: { type: 'always' },
    gate: 'none',
  }]);
  const h = createHarness(t, {
    team: {
      name: 'BoardWtTeam',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', provider: 'openai-codex', model: 'gpt-6-astra', tools: ['read'], prompt: 'Lead' },
      roles: [{ name: 'developer', provider: 'openai-codex', model: 'gpt-6-astra', tools: ['read', 'write', 'pwsh'], prompt: 'Dev' }],
      limits: { maxSteps: 8, timeoutSeconds: 60, maxMessages: 4, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
      policy: { mode: 'trusted-exec' },
    },
    workflows: [{ id: 'wf-wt-1', workflow: wf }],
    roleRunner: async ({ cwd }) => {
      await writeFile(path.join(cwd, 'feature.txt'), 'done\n', 'utf8');
      return { text: 'Done', sessionId: 'sess-wt', usedTokens: 10 };
    },
  });

  // 1) Test manual accept -> settleCardWorktreeOnDone (previously threw swallowed ReferenceError: resolveTeam)
  h.tasks.set('t-accept', { id: 't-accept', title: 'Accept WT', description: 'Work', status: 'todo' });
  h.integrations.set('t-accept', {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-wt-1',
    policy: 'review',
    autoStartOnTodo: true,
    cwd: repoRoot,
    git: {
      enabled: true,
      repoRoot,
      baseRef: 'main',
      autoCommit: true,
      cleanupOnDone: true,
      cleanupCommand: `node -e "require('fs').writeFileSync('board-cleanup-ran.txt', process.env.DSH_CARD_ID)"`,
    },
  });
  await h.ext.handleAction({ action: 'start', taskId: 't-accept', payload: {} });
  await waitUntil(() => h.integrations.get('t-accept')?.run?.phase === 'waiting_review');
  const wtBefore = h.integrations.get('t-accept').run.git.worktreePath;
  assert.ok(existsSync(wtBefore));

  const accepted = await h.ext.handleAction({ action: 'accept', taskId: 't-accept', payload: {} });
  assert.equal(accepted, true);
  assert.equal(h.integrations.get('t-accept').run.git.worktreeRemoved, true);
  assert.equal(existsSync(wtBefore), false);
  assert.equal(existsSync(cleanupMarker), true);
  assert.equal(await readFile(cleanupMarker, 'utf8'), 't-accept');

  // 2) Test explicit cleanup_worktree action (previously crashed with ReferenceError: resolveTeam)
  h.tasks.set('t-manual-rm', { id: 't-manual-rm', title: 'Manual Cleanup WT', description: 'Work', status: 'todo' });
  h.integrations.set('t-manual-rm', {
    teamRevisionId: 'team-r1',
    pipelineId: 'wf-wt-1',
    policy: 'review',
    autoStartOnTodo: true,
    cwd: repoRoot,
    git: {
      enabled: true,
      repoRoot,
      baseRef: 'main',
      autoCommit: true,
      cleanupOnDone: false,
      cleanupCommand: `node -e "require('fs').writeFileSync('board-cleanup-ran.txt', 'manual:' + process.env.DSH_CARD_ID)"`,
    },
  });
  await h.ext.handleAction({ action: 'start', taskId: 't-manual-rm', payload: {} });
  await waitUntil(() => h.integrations.get('t-manual-rm')?.run?.phase === 'waiting_review');
  const wtManual = h.integrations.get('t-manual-rm').run.git.worktreePath;
  assert.ok(existsSync(wtManual));

  const cleaned = await h.ext.handleAction({ action: 'cleanup_worktree', taskId: 't-manual-rm', payload: {} });
  assert.equal(cleaned, true);
  assert.equal(h.integrations.get('t-manual-rm').run.git.worktreeRemoved, true);
  assert.equal(existsSync(wtManual), false);
  assert.equal(await readFile(cleanupMarker, 'utf8'), 'manual:t-manual-rm');
});

test('Critic P0-4/P0-5/P1-5/P1-6: engine join pause UNCERTAIN_EFFECT, noRetry on check fail, assistant/agent start guards, and adoptChatTurn check gate', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ts-critic-p0-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let persisted = initialState();
  const store = new StudioStore({
    global: { get: () => structuredClone(persisted), set: async (v) => { persisted = structuredClone(v); } },
  });
  const service = await new StudioService({
    on: () => () => {},
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: { defaultDirectory: root, ensure: async () => root },
    agentDefaultModel: { currentSelection: () => ({ provider: 'openai-codex', model: 'gpt-6-astra' }) },
    llm: {
      listProviders: () => [{ id: 'openai-codex', name: 'OpenAI Codex', models: [{ id: 'gpt-6-astra', name: 'GPT-6 Astra', reasoning: true }] }],
      listModels: async () => [{ id: 'gpt-6-astra', name: 'GPT-6 Astra', reasoning: true }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (v) => v,
    },
    logger: { error() {}, warn() {} },
    tools: { get: () => ({}) }, // tests P1-2a fallback when tools.executable is absent (0.2.1-rc.5)
    get: () => null,
  }, { store, trace: null, legacyAnalysisForTests: true }).initialize();
  let roleExecCount = 0;
  service.sessionDriver = {
    execute: async () => { roleExecCount += 1; return { output: { ok: true, result: 'Done' }, artifacts: [] }; },
    archiveItemSessions: async () => {},
    readSessionLatestTextSync: () => 'Manual chat reply',
    close() {},
  };
  service.driver.execute = async () => { roleExecCount += 1; return { output: { ok: true, result: 'Done' }, artifacts: [] }; };
  t.after(() => service.close());

  // P0-5a: assistant validateProposal rejects checkCommand
  const checkWf = compileStagesToWorkflow({ name: 'CheckFlow' }, [{
    id: 'impl',
    title: 'Impl',
    mode: 'single',
    role: 'developer',
    roles: ['developer'],
    readOnly: false,
    prompt: 'Work',
    when: { type: 'always' },
    gate: 'none',
    checkCommand: 'node -e "process.exit(2)"',
    checkTimeoutSeconds: 20,
  }]);
  assert.throws(() => service.validateProposal({ workflow: checkWf }, {}), /USER_ONLY/);

  // Publish trusted-exec team with maxAttempts: 2
  const teamDraft = await store.saveTeam({
    expectedRevision: 0,
    team: {
      name: 'RetryTeam',
      coordinatorMode: 'none',
      coordinator: { name: 'lead', provider: 'openai-codex', model: 'gpt-6-astra', tools: ['read'], prompt: 'Lead' },
      roles: [{ name: 'developer', provider: 'openai-codex', model: 'gpt-6-astra', tools: ['read', 'write', 'pwsh'], prompt: 'Dev' }],
      limits: { maxSteps: 12, timeoutSeconds: 60, maxMessages: 6, maxParallel: 2, maxAttempts: 2, maxTokens: 4096 },
      policy: { mode: 'trusted-exec' },
    },
  });
  const tRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: checkWf });
  const wRev = await service.operate('publish_workflow', { id: wDraft.id, expectedRevision: wDraft.revision }, 'user');
  const item = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'NoBlindRetry', description: 'D', criteria: 'C', cwd: root, teamRevisionId: tRev.id, workflowRevisionId: wRev.id },
  }, 'user');

  // P0-5b: operate('start_item') as non-user agent rejects trusted-exec / checkCommand
  await assert.rejects(
    () => service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'agent-blocked' }, 'agent'),
    /USER_START_REQUIRED/,
  );

  // P1-5: checkCommand failure with maxAttempts=2 settles immediately to failed (does NOT blindly retry role)
  const failRun = await service.operate('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: 'no-retry-1' }, 'user');
  const settledFail = await service.waitFor(failRun.id, AbortSignal.timeout(15000));
  assert.equal(settledFail.status, 'failed');
  assert.equal(roleExecCount, 1, 'checkCommand failure must not trigger blind maxAttempts retry');

  // P1-6: inspectContinuation must NOT allow adoptChatTurn to bypass failed checkCommand
  const updatedItem = store.get('items', item.id);
  const contInfo = service.inspectContinuation(updatedItem);
  assert.ok(contInfo);
  assert.equal(contInfo.checkGateFailed, true);
  assert.equal(contInfo.hasChatTurn, false);

  // P0-4: pausing a parallel join node running checkCommand marks UNCERTAIN_EFFECT -> recovery_required
  const slowJoinWf = compileStagesToWorkflow({ name: 'SlowJoinCheck' }, [{
    id: 'par',
    title: 'Par',
    mode: 'parallel',
    role: 'developer',
    roles: ['developer', 'lead'],
    readOnly: false,
    prompt: 'Work',
    when: { type: 'always' },
    gate: 'none',
    checkCommand: 'node -e "setTimeout(() => {}, 15000)"',
    checkTimeoutSeconds: 30,
  }]);
  const wSlowDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: slowJoinWf });
  const wSlowRev = await service.operate('publish_workflow', { id: wSlowDraft.id, expectedRevision: wSlowDraft.revision }, 'user');
  const slowItem = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'PauseJoin', description: 'D', criteria: 'C', cwd: root, teamRevisionId: tRev.id, workflowRevisionId: wSlowRev.id },
  }, 'user');
  const slowRun = await service.operate('start_item', { id: slowItem.id, expectedRevision: slowItem.revision, idempotencyKey: 'pause-join-1' }, 'user');
  await waitUntil(() => {
    const r = store.table('runs').get(slowRun.id);
    return r && Object.entries(r.nodes).some(([id, st]) => id.includes('join') && st.status === 'running');
  }, 10000);
  const paused = await service.operate('pause_run', { id: slowRun.id }, 'user');
  assert.equal(paused.status, 'recovery_required');
  const joinEntry = Object.entries(paused.nodes).find(([id]) => id.includes('join'));
  assert.ok(joinEntry && String(joinEntry[1].error ?? '').startsWith('UNCERTAIN_EFFECT:'));

  // P1-3: runHostShellCommand skips ctx.shell when timeoutMs > 600s and classifies ctx.shell timeout rejection
  let shellCalled = false;
  const fakeShell = {
    resolve: () => { shellCalled = true; return { command: 'x' }; },
    execute: async () => ({ result: async () => { throw new Error('ETIMEDOUT: shell expired'); } }),
  };
  const longRes = await runHostShellCommand({ command: 'node -e "console.log(123)"', cwd: root, timeoutMs: 700_000, shell: fakeShell });
  assert.equal(longRes.ok, true);
  assert.equal(shellCalled, false, 'timeoutMs > 600s must bypass 600s-clamping host shell');
  const timeoutErrRes = await runHostShellCommand({ command: 'echo hi', cwd: root, timeoutMs: 10_000, shell: fakeShell });
  assert.equal(timeoutErrRes.ok, false);
  assert.equal(timeoutErrRes.timedOut, true);
});
