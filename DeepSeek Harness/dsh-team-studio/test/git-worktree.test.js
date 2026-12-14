import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  slugifyForBranch,
  defaultBranchForCard,
  normalizeGitConfig,
  runGit,
  inspectGitRepo,
  ensureCardWorktree,
  enterSessionWorktree,
  finalizeCardWorktree,
  removeCardWorktree,
  buildMergeHandoffPrompt,
} from '../git-worktree.js';
import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { createBoardSeats, boardSeatsText } from '../client-board-seats.js';
import { createTaskBoard } from '../client-task-board.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { validateTeamNext } from '../definitions.js';
import { apply as applyNext } from '../index-next.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function initTempGitRepo(t) {
  const repoDir = await mkdtemp(path.join(tmpdir(), 'dsh-wt-repo-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await runGit(repoDir, ['init', '-b', 'main']);
  await runGit(repoDir, ['config', 'user.name', 'Test Owner']);
  await runGit(repoDir, ['config', 'user.email', 'owner@example.com']);
  await writeFile(path.join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8');
  await mkdir(path.join(repoDir, 'src'), { recursive: true });
  await writeFile(path.join(repoDir, 'src', 'index.js'), 'export const base = 1;\n', 'utf8');
  await runGit(repoDir, ['add', '-A']);
  await runGit(repoDir, ['commit', '-m', 'Initial commit']);
  return repoDir;
}

const h = (type, props, ...children) => ({
  type,
  props: props ?? {},
  children: children.flat(Infinity).filter((x) => x !== false && x != null),
});
function all(tree, predicate = () => true) {
  if (!tree || typeof tree !== 'object') return [];
  return [...(predicate(tree) ? [tree] : []), ...(tree.children ?? []).flatMap((c) => all(c, predicate))];
}
const find = (tree, predicate) => all(tree, predicate)[0];

test('slugifyForBranch, inspectGitRepo, parallel ensureCardWorktree, autoCommit finalize, and safe cleanup preserve branches for merge', async (t) => {
  assert.equal(slugifyForBranch('Доработка модуля УТ 1С!'), 'dorabotka-modulya-ut-1s');
  const autoBr = defaultBranchForCard({ cardId: 'card-ab12cd34', title: 'Исправить расчёт НДС' });
  assert.match(autoBr, /^ts-ab12cd34-ispravit-raschet-nds$/);
  assert.deepEqual(normalizeGitConfig({ enabled: false }), null);
  assert.equal(normalizeGitConfig({ enabled: true }, 'D:\\repo').repoRoot, 'D:\\repo');

  const repoRoot = await initTempGitRepo(t);
  const info = await inspectGitRepo(repoRoot);
  assert.equal(info.isGitRepo, true);
  assert.equal(info.currentBranch, 'main');
  assert.equal(info.defaultBaseRef, 'main');
  assert.ok(info.branches.includes('main'));

  // Create 3 worktrees concurrently on the same repository (verifies withRepoLock serialization)
  const [wt1, wt2, wt3] = await Promise.all([
    ensureCardWorktree({ repoRoot, baseRef: 'main', cardId: 'card-101', title: 'Модуль А' }),
    ensureCardWorktree({ repoRoot, baseRef: 'main', cardId: 'card-102', title: 'Модуль Б' }),
    ensureCardWorktree({ repoRoot, baseRef: 'main', branch: 'feature/custom-c', cardId: 'card-103', title: 'Модуль В' }),
  ]);

  assert.notEqual(wt1.branch, wt2.branch);
  assert.equal(wt3.branch, 'feature/custom-c');
  assert.equal(wt1.inRepoPool, true);
  assert.equal(await readFile(path.join(repoRoot, '.agents', 'worktrees', '.gitignore'), 'utf8'), '*\n');

  // Re-calling ensureCardWorktree with existingWorktreePath reuses the worktree cleanly
  const reused = await ensureCardWorktree({
    repoRoot,
    baseRef: 'main',
    branch: wt1.branch,
    cardId: 'card-101',
    title: 'Модуль А',
    existingWorktreePath: wt1.worktreePath,
    existingBaseSha: wt1.baseSha,
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.worktreePath, wt1.worktreePath);

  // Edit files in wt1 and wt2 concurrently without touching repoRoot's working copy
  await writeFile(path.join(wt1.worktreePath, 'src', 'moduleA.js'), 'export const a = 10;\n', 'utf8');
  await mkdir(path.join(wt1.worktreePath, '.dsh'), { recursive: true });
  await writeFile(path.join(wt1.worktreePath, '.dsh', 'scratch.md'), 'internal note\n', 'utf8');

  await writeFile(path.join(wt2.worktreePath, 'src', 'moduleB.js'), 'export const b = 20;\n', 'utf8');

  assert.equal(await exists(path.join(repoRoot, 'src', 'moduleA.js')), false);
  assert.equal(await exists(path.join(repoRoot, 'src', 'moduleB.js')), false);

  const fin1 = await finalizeCardWorktree({
    repoRoot,
    worktreePath: wt1.worktreePath,
    baseRef: 'main',
    baseSha: wt1.baseSha,
    branch: wt1.branch,
    cardId: 'card-101',
    title: 'Модуль А',
    autoCommit: true,
  });
  assert.equal(fin1.autoCommitted, true);
  assert.equal(fin1.commitsAhead, 1);
  assert.deepEqual(fin1.changedFiles, ['src/moduleA.js']);
  assert.equal(fin1.uncommittedCount, 0);

  // Remove .dsh scratch so worktree is 100% clean, then remove worktree keeping branch
  await rm(path.join(wt1.worktreePath, '.dsh'), { recursive: true, force: true });
  const rm1 = await removeCardWorktree({ repoRoot, worktreePath: wt1.worktreePath });
  assert.equal(rm1.removed, true);
  assert.equal(await exists(wt1.worktreePath), false);

  const fin2 = await finalizeCardWorktree({
    repoRoot,
    worktreePath: wt2.worktreePath,
    baseRef: 'main',
    baseSha: wt2.baseSha,
    branch: wt2.branch,
    cardId: 'card-102',
    title: 'Модуль Б',
    autoCommit: true,
  });
  assert.equal(fin2.commitsAhead, 1);
  const rm2 = await removeCardWorktree({ repoRoot, worktreePath: wt2.worktreePath });
  assert.equal(rm2.removed, true);

  // Merge both preserved branches into main in repoRoot!
  await runGit(repoRoot, ['merge', '--no-ff', '-m', 'Merge A', wt1.branch]);
  await runGit(repoRoot, ['merge', '--no-ff', '-m', 'Merge B', wt2.branch]);
  assert.equal(await exists(path.join(repoRoot, 'src', 'moduleA.js')), true);
  assert.equal(await exists(path.join(repoRoot, 'src', 'moduleB.js')), true);

  const handoff = buildMergeHandoffPrompt({ title: 'Модуль А', cardId: 'card-101', git: fin1, summary: 'Готово' });
  assert.match(handoff, new RegExp(wt1.branch));
  assert.match(handoff, /git merge|слей ветку/i);
});

test('board-extension executes 2 write-capable cards in parallel via isolated worktrees, records plugin:worktree/created, keeps .dsh in repoRoot, and guards non-worktree cwd collisions', async (t) => {
  const repoRoot = await initTempGitRepo(t);
  const pluginRecords = [];
  const sessionCwds = [];
  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();

  const editTeam = {
    name: 'Parallel Dev Team',
    coordinatorMode: 'gatekeeper',
    coordinator: { name: 'lead', provider: 'test', model: 'm1', prompt: 'Verify changes', tools: ['read'] },
    roles: [{ name: 'developer', provider: 'test', model: 'm1', prompt: 'Implement feature', tools: ['read', 'write', 'edit'] }],
    limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4 },
    policy: { mode: 'project-edit' },
  };
  let concurrentActive = 0;
  let maxConcurrentObserved = 0;
  let releaseBoth;
  const bothReady = new Promise((resolve) => { releaseBoth = resolve; });
  const arrived = new Set();

  const traceStates = new Map();
  const projRegs = [];
  const sessionEvents = new Map();
  const applyAll = (session) => {
    const events = sessionEvents.get(session.id) ?? [];
    for (const reg of projRegs) {
      let state = reg.init();
      for (const ev of events) state = reg.apply(state, ev);
      traceStates.set(`${session.id}:${reg.key}`, state);
    }
  };
  const pushEv = (session, type, data) => {
    if (!sessionEvents.has(session.id)) sessionEvents.set(session.id, []);
    sessionEvents.get(session.id).push({ type, data, time: Date.now() });
    applyAll(session);
  };
  const ctx = {
    workingDirectory: {
      defaultDirectory: repoRoot,
      async set(agent, nextDir) {
        sessionCwds.push({ sessionId: agent.session.id, initialCwd: agent.metaCwd, setCwd: nextDir });
        return nextDir;
      },
    },
    _appendPluginRecord(session, type, data) {
      pluginRecords.push({ sessionId: session.id, type, data });
    },
    agentPresets: { async mount() {} },
    sessionProjections: {
      async register({ key, init, apply }) {
        const reg = { key, init, apply };
        projRegs.push(reg);
        return {
          stateOf: (session) => traceStates.get(`${session?.id}:${key}`) ?? init(),
          dispose() {},
        };
      },
      stateOf: () => ({ totals: { outputTokens: 15 } }),
    },
    tools: {
      register: () => () => {},
    },
    agents: {
      async create({ sessionId, meta, setup }) {
        const session = { id: sessionId };
        const agent = {
          session,
          metaCwd: meta?.cwd,
          followup({ content }) {
            const promptText = content?.[0]?.text ?? '';
            pushEv(session, 'turn/start', {});
            queueMicrotask(async () => {
              if (sessionId.includes('-developer-')) {
                concurrentActive += 1;
                maxConcurrentObserved = Math.max(maxConcurrentObserved, concurrentActive);
                const wtMatch = /Рабочая папка \(текущий cwd\): `([^`]+)`/.exec(promptText);
                if (wtMatch) {
                  const wtDir = wtMatch[1];
                  const fileName = sessionId.includes('card-p1') ? 'feat1.js' : 'feat2.js';
                  await writeFile(path.join(wtDir, 'src', fileName), `export const id = "${sessionId}";\n`, 'utf8');
                  arrived.add(sessionId.includes('card-p1') ? 'p1' : 'p2');
                  if (arrived.size >= 2) releaseBoth();
                  await Promise.race([bothReady, new Promise((r) => setTimeout(r, 5000))]);
                }
                concurrentActive -= 1;
                pushEv(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Implemented in isolated worktree' }] } });
                pushEv(session, 'turn/end', { reason: { kind: 'completed' } });
              } else {
                pushEv(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'VERDICT: {"decision":"accept","reason":"Clean branch commit"}' }] } });
                pushEv(session, 'turn/end', { reason: { kind: 'completed' } });
              }
            });
          },
          cancel() {},
        };
        await setup({
          agent,
          tools: { view: () => ({ restrictableNames: new Set(['read', 'write', 'edit']) }), restrict() {} },
        });
        return { agent };
      },
    },
  };

  const { service } = createUnifiedService(t, {
    ctx,
    teams: [{ id: 'team-dev-r1', draftId: 'team-dev', revision: 1, team: editTeam }],
  });
  await service.initialize();

  const taskBoard = {
    async apply(_reqId, action) {
      if (action.kind === 'record-external-outcome') {
        const card = tasks.get(action.taskId);
        if (card) {
          const prev = card.status;
          card.status = action.result === 'succeeded' ? 'done' : 'failed';
          for (const cb of statusListeners) cb({ taskId: card.id, from: prev, to: card.status });
          for (const cb of settledListeners) cb({ taskId: card.id, status: card.status });
        }
      }
      return { tasks: [...tasks.values()] };
    },
  };

  const host = {
    tasks: {
      list: () => [...tasks.values()].map((c) => structuredClone(c)),
      get: (id) => (tasks.has(id) ? structuredClone(tasks.get(id)) : undefined),
      async setStatus(id, status) {
        const c = tasks.get(id);
        if (!c) return;
        const prev = c.status;
        c.status = status;
        if (prev !== status) for (const cb of statusListeners) cb({ taskId: id, from: prev, to: status });
      },
    },
    integration: {
      read: (id) => structuredClone(integrations.get(id) ?? {}),
      write: (id, payload) => {
        const copy = structuredClone(payload);
        integrations.set(id, copy);
        const c = tasks.get(id);
        if (c) c.integrations = { ...(c.integrations ?? {}), [EXTENSION_ID]: copy };
        return copy;
      },
    },
    events: {
      onStatusChanged: (cb) => { statusListeners.add(cb); return () => statusListeners.delete(cb); },
      onExecutionSettled: (cb) => { settledListeners.add(cb); return () => settledListeners.delete(cb); },
      onTaskDeleted: () => () => {},
    },
    publish() {},
  };

  const ext = createBoardExtension({ ctx, service, taskBoard, pollIntervalMs: 10 });
  await ext.start(host);
  t.after(() => ext.stop());

  // 1. Launch TWO write-capable cards in parallel with git.enabled = true!
  tasks.set('card-p1', { id: 'card-p1', title: 'Feature One', description: 'Build feat1', status: 'todo', workspaceId: 'ws-repo' });
  integrations.set('card-p1', {
    teamRevisionId: 'team-dev-r1',
    pipelineId: 'preset:quick',
    policy: 'auto',
    cwd: repoRoot,
    git: { enabled: true, repoRoot, baseRef: 'main', autoCommit: true, cleanupOnDone: true },
    triage: { confirmedAt: Date.now() },
  });

  tasks.set('card-p2', { id: 'card-p2', title: 'Feature Two', description: 'Build feat2', status: 'todo', workspaceId: 'ws-repo' });
  integrations.set('card-p2', {
    teamRevisionId: 'team-dev-r1',
    pipelineId: 'preset:quick',
    policy: 'auto',
    cwd: repoRoot,
    git: { enabled: true, repoRoot, baseRef: 'main', autoCommit: true, cleanupOnDone: true },
    triage: { confirmedAt: Date.now() },
  });

  await Promise.all([ext.reconcileTask('card-p1'), ext.reconcileTask('card-p2')]);
  await waitUntil(() => tasks.get('card-p1')?.status === 'done' && tasks.get('card-p2')?.status === 'done', 10000);

  // Both developer sessions actually executed concurrently!
  assert.equal(maxConcurrentObserved, 2);

  // Sessions attached at repoRoot first and switched into their isolated worktrees + recorded plugin:worktree/created
  assert.ok(sessionCwds.length >= 2);
  assert.equal(sessionCwds[0].initialCwd, repoRoot);
  assert.notEqual(sessionCwds[0].setCwd, repoRoot);
  assert.ok(pluginRecords.some((r) => r.type === 'plugin:worktree/created' && r.data.repositoryRoot === repoRoot));

  const g1 = integrations.get('card-p1').run.git;
  const g2 = integrations.get('card-p2').run.git;
  assert.ok(g1.branch && g2.branch && g1.branch !== g2.branch);
  assert.equal(g1.commitsAhead, 1);
  assert.equal(g2.commitsAhead, 1);
  assert.equal(g1.worktreeRemoved, true);
  assert.equal(g2.worktreeRemoved, true);
  assert.equal(await exists(g1.worktreePath), false);
  assert.equal(await exists(g2.worktreePath), false);

  // Card artifacts and PROJECT_MEMORY.md live safely in repoRoot (survived worktree cleanup!)
  assert.equal(await exists(path.join(repoRoot, '.dsh', 'cards', 'card-p1')), true);
  assert.equal(await exists(path.join(repoRoot, '.dsh', 'cards', 'card-p2')), true);
  const mem = await readFile(path.join(repoRoot, '.dsh', 'PROJECT_MEMORY.md'), 'utf8');
  assert.match(mem, /card-p1/);
  assert.match(mem, /card-p2/);

  // Both branches remain intact in repoRoot and merge cleanly into main
  await runGit(repoRoot, ['merge', '--no-ff', '-m', 'Merge p1', g1.branch]);
  await runGit(repoRoot, ['merge', '--no-ff', '-m', 'Merge p2', g2.branch]);
  assert.equal(await exists(path.join(repoRoot, 'src', 'feat1.js')), true);
  assert.equal(await exists(path.join(repoRoot, 'src', 'feat2.js')), true);

  // 2. Verify non-worktree write-capable collision guard (git.enabled = false)
  let releasePlain;
  const plainGate = new Promise((r) => { releasePlain = r; });
  const origCreate = ctx.agents.create;
  ctx.agents.create = async (opts) => {
    if (opts.sessionId.includes('card-nw1') && opts.sessionId.includes('-developer-')) {
      const res = await origCreate(opts);
      const origFollowup = res.agent.followup;
      res.agent.followup = (msg) => {
        plainGate.then(() => origFollowup(msg));
      };
      return res;
    }
    return origCreate(opts);
  };

  tasks.set('card-nw1', { id: 'card-nw1', title: 'Plain 1', description: 'No wt 1', status: 'todo', workspaceId: 'ws-repo' });
  integrations.set('card-nw1', { teamRevisionId: 'team-dev-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoRoot, triage: { confirmedAt: Date.now() } });
  tasks.set('card-nw2', { id: 'card-nw2', title: 'Plain 2', description: 'No wt 2', status: 'todo', workspaceId: 'ws-repo' });
  integrations.set('card-nw2', { teamRevisionId: 'team-dev-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoRoot, triage: { confirmedAt: Date.now() } });

  await ext.reconcileTask('card-nw1');
  await waitUntil(() => tasks.get('card-nw1')?.status === 'running');
  const startedNw2 = await ext.reconcileTask('card-nw2');
  assert.equal(startedNw2, false);
  assert.equal(integrations.get('card-nw2').run.phase, 'queued_wip');
  assert.equal(integrations.get('card-nw2').run.wipKind, 'cwd_conflict');

  releasePlain();
  await waitUntil(() => tasks.get('card-nw1')?.status === 'done' && tasks.get('card-nw2')?.status === 'done', 8000);
});

test('StudioService startItem + accept_item and board_intake(worktree: true) support full Git worktree lifecycle & UI badges', async (t) => {
  const repoRoot = await initTempGitRepo(t);
  const prevHome = process.env.DSH_HOME;
  const tempHome = await mkdtemp(path.join(tmpdir(), 'dsh-home-wt-'));
  process.env.DSH_HOME = tempHome;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  });

  // 1. StudioService save_item -> start_item -> accept_item
  let persisted = initialState();
  const store = new StudioStore({
    global: { get: () => structuredClone(persisted), set: async (v) => { persisted = structuredClone(v); } },
  });
  let capturedManifestRoot = '';
  const mockSessionDriver = {
    async initialize() {},
    async close() {},
    waitingByItemSnapshot: () => ({}),
    activeChatSnapshot: () => ({}),
    archiveItemSessions: async () => {},
    async execute({ run }) {
      capturedManifestRoot = run.snapshot.contextManifest.projectRoot;
      await writeFile(path.join(capturedManifestRoot, 'src', 'studio-item.js'), 'export const studio = true;\n', 'utf8');
      return { output: { pass: true, result: 'Implemented studio-item.js' } };
    },
  };
  const serviceCtx = {
    on: () => () => {},
    get: () => undefined,
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: { defaultDirectory: repoRoot },
    llm: {
      listProviders: () => [{ id: 'p', name: 'P' }],
      listModels: async () => [{ id: 'm', name: 'M' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (x) => x,
    },
    logger: { warn() {}, error() {} },
  };
  const service = new StudioService(serviceCtx, { store, sessionFirst: true, sessionDriver: mockSessionDriver });
  t.after(() => service.close());
  await service.initialize();

  const team = validateTeamNext({
    name: 'Studio Git Team',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read'] },
    roles: [{ name: 'coder', provider: 'p', model: 'm', prompt: 'Code', tools: ['read', 'write'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 50000 },
  });
  const draft = await service.operate('save_draft', { expectedRevision: 0, team }, 'user');
  const pub = await service.operate('publish', { id: draft.id, expectedRevision: draft.revision }, 'user');

  const inspectInfo = await service.operate('git_inspect', { cwd: repoRoot }, 'user');
  assert.equal(inspectInfo.isGitRepo, true);
  assert.equal(inspectInfo.defaultBaseRef, 'main');

  const savedItem = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Добавить studio-item',
      description: 'Создать файл src/studio-item.js',
      criteria: 'Файл закоммичен в ветку',
      cwd: repoRoot,
      teamRevisionId: pub.id,
      git: { enabled: true, repoRoot, baseRef: 'main', branch: 'ts/studio-feature', autoCommit: true, cleanupOnDone: true },
      context: { text: '', files: [] },
    },
  }, 'user');
  assert.equal(savedItem.git?.enabled, true);
  assert.equal(savedItem.git?.branch, 'ts/studio-feature');

  const run = await service.operate('start_item', { id: savedItem.id, expectedRevision: savedItem.revision }, 'user');
  const finished = await service.waitFor(run.id);
  assert.equal(finished.status, 'succeeded');
  assert.notEqual(capturedManifestRoot, repoRoot);

  const reviewItem = store.get('items', savedItem.id);
  const accepted = await service.operate('accept_item', {
    id: reviewItem.id,
    expectedRevision: reviewItem.revision,
    runId: finished.id,
  }, 'user');
  assert.equal(accepted.status, 'done');
  assert.equal(accepted.worktreeState?.branch, 'ts/studio-feature');
  assert.equal(accepted.worktreeState?.commitsAhead, 1);
  assert.equal(accepted.worktreeState?.worktreeRemoved, true);
  assert.equal(await exists(accepted.worktreeState.worktreePath), false);

  await runGit(repoRoot, ['merge', '--no-ff', '-m', 'Merge studio feature', 'ts/studio-feature']);
  assert.equal(await exists(path.join(repoRoot, 'src', 'studio-item.js')), true);

  // 2. Verify board_intake(action: "create", worktree: true, baseRef: "main") + open
  const cleanups = [];
  const toolsByName = new Map();
  let apiRoute = null;
  const boardTasks = new Map();
  const browserPeer = { principal: { kind: 'owner' } };
  const intakeBoard = {
    async apply(_reqId, action) {
      if (action.kind === 'create') {
        boardTasks.set(action.id, { id: action.id, ...structuredClone(action.input), updatedAt: Date.now() });
      }
      return { tasks: [...boardTasks.values()] };
    },
    events: { onStatusChanged: () => () => {}, onExecutionSettled: () => () => {}, onTaskDeleted: () => () => {} },
    registerExtension: () => () => {},
    snapshot: () => ({ tasks: [...boardTasks.values()] }),
  };
  let nextState = initialState();
  await applyNext({
    effect: (fn) => { cleanups.push(fn()); },
    storageDomain: {
      open: async (spec) => {
        if (spec?.name === 'team_studio' || spec?.layout === 'per-record') {
          const tables = new Map();
          return {
            table(name) {
              if (!tables.has(name)) tables.set(name, new Map());
              const tbl = tables.get(name);
              return { entries: () => tbl.entries(), keys: () => tbl.keys(), get: (k) => tbl.get(k), get size() { return tbl.size; }, put: async (k, v) => { tbl.set(k, structuredClone(v)); }, delete: async (k) => tbl.delete(k) };
            },
            close: async () => {},
          };
        }
        return { global: { get: () => structuredClone(nextState), set: async (v) => { nextState = structuredClone(v); } }, close: async () => {} };
      },
    },
    sessionProjections: { register: async () => ({ stateOf: () => ({}), dispose: async () => {} }), stateOf: () => undefined },
    on: () => () => {},
    provide: () => {},
    get: (name) => name === 'taskBoard'
      ? intakeBoard
      : name === 'workspaceRegistry'
        ? { list: () => [{ id: 'ws-1', path: repoRoot, title: 'Repo', sessionIds: ['chat-wt'] }], create: async (p) => ({ id: 'ws-1', path: p }) }
        : undefined,
    agentPresets: { register: async () => () => {}, composedPreset: () => undefined },
    tools: { register(def) { toolsByName.set(def.name, def); return () => toolsByName.delete(def.name); } },
    webServer: { register(def) { if (def.path === '/team-studio/api') apiRoute = def; return () => {}; } },
    connection: { browserPeer, admit: () => ({ peer: browserPeer }) },
    llm: serviceCtx.llm,
    workingDirectory: { defaultDirectory: repoRoot },
    logger: { warn() {}, error() {} },
  });
  t.after(async () => { for (const fn of cleanups.reverse()) await fn?.(); });

  const intakeTool = toolsByName.get('board_intake');
  const createdCard = await intakeTool.execute(
    {
      action: 'create',
      title: 'Параллельная ветка из чата',
      prompt: 'Сделать фичу в worktree',
      status: 'backlog',
      worktree: true,
      baseRef: 'main',
      branch: 'ts/from-intake',
    },
    { agent: { session: { id: 'chat-wt' } } },
  );
  assert.equal(createdCard.ok, true);
  assert.equal(createdCard.git?.enabled, true);
  assert.equal(createdCard.git?.branch, 'ts/from-intake');

  const openedCard = await intakeTool.execute({ action: 'open' }, { agent: { session: { id: 'chat-wt' } } });
  assert.equal(openedCard.ok, true);
  assert.equal(openedCard.git?.branch, 'ts/from-intake');

  // Verify /team-studio/api git_inspect endpoint
  const req = Readable.from([Buffer.from(JSON.stringify({ action: 'git_inspect', input: { cwd: repoRoot } }))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  let apiBody = null;
  await apiRoute.handler(req, { writeHead() {}, end: (raw) => { apiBody = JSON.parse(raw); } });
  assert.equal(apiBody?.ok, true);
  assert.equal(apiBody?.value?.isGitRepo, true);

  // 3. UI badges in CardDecoration & TaskBoard
  const slots = [];
  let cursor = 0;
  const React = {
    useRef: (init) => { const i = cursor++; return slots[i] ??= { current: init }; },
    useState: (init) => { const i = cursor++; if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init; return [slots[i], (v) => { slots[i] = v; }]; },
    useEffect: () => {},
  };
  const boardTask = {
    id: 'c-wt',
    title: 'WT Card',
    status: 'done',
    integrations: {
      'team-studio': {
        teamRevisionId: 'tr-1',
        git: { enabled: true, repoRoot, baseRef: 'main' },
        run: { phase: 'done', git: { repoRoot, worktreePath: `${repoRoot}\\.agents\\worktrees\\ts-c-wt`, branch: 'ts-c-wt', baseRef: 'main', commitsAhead: 2, worktreeRemoved: true } },
      },
    },
  };
  const seats = createBoardSeats({
    React,
    h,
    t: (k) => boardSeatsText.ru[k] ?? k,
    call: async () => ({}),
    getBoardService: () => ({ snapshot: () => ({ tasks: [boardTask], extensions: { 'team-studio': { teams: [{ id: 'tr-1', name: 'Team' }] } } }), subscribe: () => () => {} }),
  });
  slots.length = 0;
  cursor = 0;
  const decTree = seats.CardDecoration({ task: boardTask });
  assert.ok(find(decTree, (n) => n.props['data-ts-card-branch'] === 'ts-c-wt'));

  slots.length = 0;
  cursor = 0;
  const detTree = seats.DetailSection({ task: boardTask, dispatch: async () => true });
  assert.ok(find(detTree, (n) => n.props['data-ts-git-status'] === 'ts-c-wt'));
  assert.ok(find(detTree, (n) => n.props['data-ts-copy-merge'] === 'true'));

  slots.length = 0;
  cursor = 0;
  const StudioBoard = createTaskBoard({ React, h, t: (k) => k, status: (v) => v });
  const sbTree = StudioBoard({
    items: [accepted],
    runs: [store.get('runs', finished.id)],
    teamRevisions: [pub],
    actionsByItem: { [accepted.id]: service.itemActions(accepted) },
  });
  assert.ok(find(sbTree, (n) => n.props['data-card-git-branch'] === 'ts/studio-feature'));
});
