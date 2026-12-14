import { readFileSync, existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  TERMINAL_RUN_STATUSES,
  canonicalProjectKey,
  normalizeCwdKey,
  hasActiveCwdWriteConflict,
} from './definitions.js';
import {
  BUILTIN_PIPELINES,
  builtinDraftIdForPreset,
  extractStagesFromWorkflow,
  getPipelinePreset,
  presetIdForDraftId,
  compileStagesToWorkflow,
} from './pipeline-recipes.js';
import {
  normalizeGitConfig,
  ensureGitInfoExclude,
} from './git-worktree.js';
import {
  resolveStageForNode,
} from './session-driver.js';
import {
  appendProjectMemory,
} from './studio-service.js';
import {
  resolveStageAgentPolicy,
} from './policy-tools.js';

export const EXTENSION_ID = 'team-studio';
export { resolveStageAgentPolicy };

const WRITE_CAPABLE_TOOLS = new Set(['write', 'edit', 'pwsh', 'bash']);

const safeSegment = (value, fallback = 'item', max = 48) => {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, max);
  return cleaned || fallback;
};

function sliceHeadTail(text, maxLen) {
  const s = String(text ?? '');
  if (s.length <= maxLen) return s;
  if (maxLen < 60) return s.slice(-maxLen);
  const half = Math.floor((maxLen - 5) / 2);
  return `${s.slice(0, half)}\n...\n${s.slice(-half)}`;
}

function compactOrchestratorPlan(plan, { maxEntries, maxDirectiveChars, maxBriefChars, maxSkip = 64 }) {
  if (!plan || typeof plan !== 'object') return plan;
  const next = {
    brief: typeof plan.brief === 'string' && plan.brief.length > maxBriefChars
      ? `${plan.brief.slice(0, Math.max(0, maxBriefChars - 3))}...`
      : String(plan.brief ?? ''),
    roleDirectives: {},
    skipStageIds: Array.isArray(plan.skipStageIds) ? plan.skipStageIds.slice(0, maxSkip) : [],
  };
  if (plan.roleDirectives && typeof plan.roleDirectives === 'object' && maxEntries > 0 && maxDirectiveChars > 0) {
    const entries = Object.entries(plan.roleDirectives).slice(0, maxEntries);
    next.roleDirectives = Object.fromEntries(
      entries.map(([k, v]) => [k, String(v ?? '').slice(0, maxDirectiveChars)]),
    );
  }
  return next;
}

/**
 * §4.7 Artifact Integrity: bound oversized integration payloads by trimming
 * narrative summaries/prose without silently dropping artifact records.
 */
function boundedState(state) {
  const copy = { ...state };
  if (Array.isArray(copy.consultations)) copy.consultations = copy.consultations.slice(-16);
  if (copy.run) {
    copy.run = { ...copy.run };
    if (Array.isArray(copy.run.consultations)) copy.run.consultations = copy.run.consultations.slice(-16);
    if (Array.isArray(copy.run.sessions)) copy.run.sessions = copy.run.sessions.slice(-12);
    if (copy.run.orchestratorPlan && typeof copy.run.orchestratorPlan === 'object') {
      copy.run.orchestratorPlan = compactOrchestratorPlan(copy.run.orchestratorPlan, {
        maxEntries: 32,
        maxDirectiveChars: 1200,
        maxBriefChars: 2400,
      });
    }
  }
  if (typeof copy.summary === 'string' && copy.summary.length > 2500) {
    copy.summary = `${copy.summary.slice(0, 2497)}...`;
  }
  if (Buffer.byteLength(JSON.stringify(copy), 'utf8') <= 48 * 1024) return copy;

  if (Array.isArray(copy.artifacts)) {
    copy.artifacts = copy.artifacts.map((item) => ({ ...item, summary: String(item.summary ?? '').slice(0, 180) }));
  }
  if (Array.isArray(copy.run?.artifacts)) {
    copy.run.artifacts = copy.run.artifacts.map((item) => ({ ...item, summary: String(item.summary ?? '').slice(0, 180) }));
  }
  if (Array.isArray(copy.consultations)) {
    copy.consultations = copy.consultations.slice(-6).map((c) => ({ ...c, answerSummary: String(c.answerSummary ?? '').slice(0, 160) }));
  }
  if (copy.run) {
    if (Array.isArray(copy.run.consultations)) {
      copy.run.consultations = copy.run.consultations.slice(-6).map((c) => ({ ...c, answerSummary: String(c.answerSummary ?? '').slice(0, 160) }));
    }
    if (Array.isArray(copy.run.sessions)) copy.run.sessions = copy.run.sessions.slice(-6);
    if (copy.run.stageOutputs && typeof copy.run.stageOutputs === 'object') {
      copy.run.stageOutputs = Object.fromEntries(
        Object.entries(copy.run.stageOutputs).map(([k, v]) => [k, String(v ?? '').slice(0, 1000)]),
      );
    }
    if (typeof copy.run.lastStageText === 'string' && copy.run.lastStageText.length > 1500) {
      copy.run.lastStageText = sliceHeadTail(copy.run.lastStageText, 1500);
    }
    if (copy.run.orchestratorPlan && typeof copy.run.orchestratorPlan === 'object') {
      copy.run.orchestratorPlan = compactOrchestratorPlan(copy.run.orchestratorPlan, {
        maxEntries: 16,
        maxDirectiveChars: 300,
        maxBriefChars: 1000,
      });
    }
  }
  if (Buffer.byteLength(JSON.stringify(copy), 'utf8') <= 48 * 1024) return copy;

  if (copy.run) {
    if (copy.run.stageOutputs && typeof copy.run.stageOutputs === 'object') {
      copy.run.stageOutputs = Object.fromEntries(
        Object.entries(copy.run.stageOutputs).slice(-6).map(([k, v]) => [k, String(v ?? '').slice(0, 400)]),
      );
    }
    if (typeof copy.run.lastStageText === 'string' && copy.run.lastStageText.length > 800) {
      copy.run.lastStageText = sliceHeadTail(copy.run.lastStageText, 800);
    }
    if (copy.run.orchestratorPlan && typeof copy.run.orchestratorPlan === 'object') {
      copy.run.orchestratorPlan = compactOrchestratorPlan(copy.run.orchestratorPlan, {
        maxEntries: 8,
        maxDirectiveChars: 120,
        maxBriefChars: 400,
      });
    }
  }
  if (Buffer.byteLength(JSON.stringify(copy), 'utf8') <= 48 * 1024) return copy;

  if (Array.isArray(copy.consultations)) copy.consultations = [];
  if (typeof copy.summary === 'string' && copy.summary.length > 400) copy.summary = copy.summary.slice(0, 400);
  if (copy.run) {
    if (Array.isArray(copy.run.consultations)) copy.run.consultations = [];
    if (Array.isArray(copy.run.sessions)) copy.run.sessions = [];
    if (copy.run.stageOutputs) copy.run.stageOutputs = {};
    if (typeof copy.run.lastStageText === 'string' && copy.run.lastStageText.length > 200) {
      copy.run.lastStageText = sliceHeadTail(copy.run.lastStageText, 200);
    }
    copy.run.orchestratorPlan = null;
  }
  return copy;
}

function formatWipReason(wipWait) {
  if (!wipWait) return '';
  const countStr = Number.isInteger(wipWait.active) && Number.isInteger(wipWait.limit)
    ? ` (${wipWait.active}/${wipWait.limit})`
    : '';
  if (wipWait.reason === 'project_wip') return `Очередь WIP проекта${countStr}`;
  if (wipWait.reason === 'both') return `Очередь WIP команды и проекта${countStr}`;
  return `Очередь WIP команды${countStr}`;
}

export function createBoardExtension({
  ctx,
  service,
  taskBoard,
  roleRunner,
  checkRunner,
  wipFile,
} = {}) {
  if (!service?.store || typeof service.operate !== 'function') {
    throw new Error('StudioService instance with Store is required by team-studio board extension');
  }
  if (roleRunner !== undefined || checkRunner !== undefined) {
    service.setTestRunners?.({
      roleRunner,
      checkRunner,
      externalOnly: !service.testRoleRunner && Boolean(service.sessionDriver),
    });
  }

  let host = null;
  let startReady = Promise.resolve();
  let unsubService = null;
  let unsubStatus = null;
  let unsubSettled = null;
  let unsubDeleted = null;
  let sequence = 0;

  const stopRequested = new Set();
  const stopToTodo = new Map();
  const cwdConflictDeferred = new Map(); // taskId -> normalizedCwdKey
  const writtenArtifactIds = new Set();
  const settledRunKeys = new Set();
  const taskSyncTails = new Map();
  const autoStartTails = new Map();
  let artifactSeq = 0;
  let wakeGen = 0;

  const boardApi = () => taskBoard ?? ctx?.get?.('taskBoard') ?? null;

  function enqueueTaskSync(taskId, fn) {
    const prev = taskSyncTails.get(taskId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    taskSyncTails.set(taskId, next.catch(() => {}));
    return next;
  }

  function enqueueAutoStart(taskId, fn) {
    const prev = autoStartTails.get(taskId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    autoStartTails.set(taskId, tail);
    void tail.finally(() => {
      if (autoStartTails.get(taskId) === tail) autoStartTails.delete(taskId);
    });
    return next;
  }

  function explicitProjectRoot(task, settings = {}) {
    if (typeof settings?.git?.repoRoot === 'string' && settings.git.repoRoot.trim()) {
      return settings.git.repoRoot.trim();
    }
    if (typeof settings?.cwd === 'string' && settings.cwd.trim()) {
      return settings.cwd.trim();
    }
    if (task?.workspaceId) {
      const list = ctx?.get?.('workspaceRegistry')?.list?.() ?? [];
      const ws = list.find((item) => item?.id === task.workspaceId);
      if (ws?.path) return ws.path;
    }
    return '';
  }

  function resolveProjectRoot(task, settings = {}) {
    return explicitProjectRoot(task, settings) || ctx?.workingDirectory?.defaultDirectory || process.cwd();
  }

  function writeIntegration(taskId, patch) {
    if (!host?.integration) return null;
    const current = host.integration.read(taskId) ?? {};
    const next = boundedState({ ...current, ...patch });
    return host.integration.write(taskId, next);
  }

  async function settleTaskOutcome(taskId, result, summary, expectedRunId = null) {
    const isStaleRun = () => {
      if (!expectedRunId) return false;
      const latest = findExternalItem(taskId);
      if (!latest) return false;
      if (latest.activeRunId && latest.activeRunId !== expectedRunId) return true;
      const lastHist = latest.history?.at(-1);
      return Boolean(lastHist && lastHist !== expectedRunId);
    };
    if (isStaleRun()) return;
    const api = boardApi();
    if (typeof api?.apply === 'function') {
      try {
        await api.apply(
          `${EXTENSION_ID}:outcome:${taskId}:${Date.now()}:${++sequence}`,
          {
            kind: 'record-external-outcome',
            taskId,
            result,
            initiatedBy: EXTENSION_ID,
            summary: String(summary ?? '').slice(0, 3800),
          },
          EXTENSION_ID,
        );
        return;
      } catch {
        // Fall through to host.tasks.setStatus when a lightweight mock board omits record-external-outcome.
      }
    }
    if (isStaleRun()) return;
    if (typeof host?.tasks?.setStatus === 'function') {
      await host.tasks.setStatus(taskId, result === 'succeeded' ? 'done' : 'failed', EXTENSION_ID);
    }
  }

  function unfinishedDependencies(task, allTasks, settings) {
    const deps = Array.isArray(settings?.dependsOn) ? settings.dependsOn : [];
    if (deps.length === 0) return [];
    const byId = new Map((allTasks ?? []).map((t) => [t.id, t]));
    const blockers = [];
    for (const depId of deps) {
      if (!depId || depId === task.id) continue;
      const depTask = byId.get(depId);
      if (depTask && depTask.status !== 'done') {
        blockers.push({ id: depTask.id, title: depTask.title || depTask.id, status: depTask.status });
      }
    }
    return blockers;
  }

  function findExternalItem(taskId, { includeHistory = false } = {}) {
    for (const item of service.store.list('items')) {
      if (item.externalTaskId === taskId) return item;
    }
    if (includeHistory && typeof service.store.listHistoryItems === 'function') {
      for (const item of service.store.listHistoryItems()) {
        if (item.externalTaskId === taskId) return item;
      }
    }
    return null;
  }

  async function resolveWorkflowRevisionId(pipelineId, teamRevisionId) {
    const teamRec = teamRevisionId && /^[a-zA-Z0-9_-]+$/.test(teamRevisionId)
      ? service.store.table('teamRevisions').get(teamRevisionId)
      : null;
    const targetId = String(pipelineId || teamRec?.team?.defaultPipelineId || 'preset:quick').trim() || 'preset:quick';
    const direct = /^[a-zA-Z0-9_-]+$/.test(targetId)
      ? service.store.table('workflowRevisions').get(targetId)
      : null;
    if (direct?.id) return direct.id;

    const builtinDraft = builtinDraftIdForPreset(targetId);
    if (builtinDraft) {
      const existingRev = service.store.list('workflowRevisions')
        .filter((r) => r.draftId === builtinDraft)
        .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
      if (existingRev?.id) return existingRev.id;

      const preset = getPipelinePreset(targetId);
      if (preset) {
        let draft = service.store.table('workflowDrafts').get(builtinDraft);
        if (!draft) {
          const wf = compileStagesToWorkflow({ name: preset.name, description: preset.description }, preset.stages);
          draft = await service.store.saveWorkflow({ id: builtinDraft, expectedRevision: 0, workflow: wf });
        }
        const pub = await service.store.publishWorkflow({ id: draft.id, expectedRevision: draft.revision });
        return pub.id;
      }
    }

    const byDraft = service.store.list('workflowRevisions')
      .filter((r) => r.draftId === targetId)
      .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
    if (byDraft?.id) return byDraft.id;

    return resolveWorkflowRevisionId('preset:quick', teamRevisionId);
  }

  async function ensureExternalWorkItem(task, settings, { forceStatusUpdate = false, allowDone = false } = {}) {
    const rawTeamId = String(settings?.teamRevisionId ?? '').trim();
    if (!rawTeamId) throw new Error('TEAM_REQUIRED: assign a published team first');
    const resolvedTeamRec = /^[a-zA-Z0-9_-]+$/.test(rawTeamId)
      ? (service.store.table('teamRevisions').get(rawTeamId)
        ?? service.store.list('teamRevisions').find((r) => r.draftId === rawTeamId))
      : null;
    const teamRevisionId = resolvedTeamRec?.id || rawTeamId;
    const cwd = resolveProjectRoot(task, settings);
    const workflowRevisionId = await resolveWorkflowRevisionId(settings?.pipelineId || settings?.workflowRevisionId, teamRevisionId);
    const normalizedGit = settings?.git !== undefined ? normalizeGitConfig(settings.git, cwd) : undefined;
    let existing = findExternalItem(task.id);
    if (!existing) {
      const histExisting = findExternalItem(task.id, { includeHistory: true });
      if (histExisting?.archivedAt) {
        existing = await service.operate('restore_item', {
          id: histExisting.id,
          expectedRevision: histExisting.revision,
        }, 'user');
      }
    }
    if (existing?.activeRunId) return existing;

    const title = String(task.title ?? task.id).trim().slice(0, 160) || task.id;
    const description = String(task.description ?? '').trim() || title;
    const criteria = String(settings?.criteria ?? '').trim() || 'По описанию задачи.';
    const payload = {
      title,
      description,
      criteria,
      cwd,
      teamRevisionId,
      workflowRevisionId,
      context: { text: '', files: [] },
      priority: 5,
      ...(normalizedGit ? { git: normalizedGit } : {}),
      criteriaVisibility: settings?.criteriaVisibility === 'all' ? 'all' : 'lead_only',
      maxReworkRounds: Number.isInteger(settings?.maxReworkRounds)
        ? Math.max(0, Math.min(settings.maxReworkRounds, 20))
        : 2,
      memoryMode: settings?.memoryMode === 'off' ? 'isolated' : 'shared_readwrite',
      ...(settings?.stageRoles && typeof settings.stageRoles === 'object' && Object.keys(settings.stageRoles).length > 0
        ? { stageRoles: settings.stageRoles }
        : {}),
      externalTaskId: task.id,
      externalPolicy: {
        autoStart: settings?.autoStartOnTodo !== false,
      },
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const latest = attempt === 0 ? existing : findExternalItem(task.id);
      if (latest?.activeRunId) return latest;
      if (latest && !forceStatusUpdate) {
        const sameCore =
          latest.title === payload.title
          && latest.description === payload.description
          && latest.criteria === payload.criteria
          && normalizeCwdKey(latest.cwd) === normalizeCwdKey(payload.cwd)
          && latest.teamRevisionId === payload.teamRevisionId
          && latest.workflowRevisionId === payload.workflowRevisionId
          && latest.criteriaVisibility === payload.criteriaVisibility
          && latest.maxReworkRounds === payload.maxReworkRounds
          && latest.memoryMode === payload.memoryMode
          && JSON.stringify(latest.git ?? null) === JSON.stringify(payload.git ?? null)
          && JSON.stringify(latest.stageRoles ?? null) === JSON.stringify(payload.stageRoles ?? null)
          && (allowDone || latest.status !== 'done');
        if (sameCore) return latest;
      }
      try {
        return await service.operate('save_item', {
          ...(latest ? { id: latest.id } : { id: `ext-${safeSegment(task.id, 'card', 48)}` }),
          expectedRevision: latest?.revision ?? 0,
          item: payload,
        }, 'user');
      } catch (err) {
        if (attempt === 0 && /STALE_REVISION/i.test(String(err?.message ?? err))) continue;
        throw err;
      }
    }
    return findExternalItem(task.id);
  }

  function buildCatalogSnapshot() {
    const teamRevs = [];
    for (const [, rec] of service.store.table('teamRevisions').entries()) {
      if (!rec?.id || !rec?.team || rec.archived) continue;
      if (String(rec.draftId ?? '').startsWith('helper-') || rec.draftId === 'builtin-self-test') continue;
      teamRevs.push(rec);
    }
    teamRevs.sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0));

    const activeByTeam = {};
    const activeByProject = {};
    for (const item of service.store.list('items')) {
      if (!item?.activeRunId) continue;
      const run = service.store.table('runs').get(item.activeRunId);
      if (!run || run.lineage || TERMINAL_RUN_STATUSES.includes(run.status) || (run.status === 'queued' && run.wipWait)) continue;
      if (item.teamRevisionId) {
        const teamRec = service.store.table('teamRevisions').get(item.teamRevisionId);
        const teamKey = String(teamRec?.draftId || item.teamRevisionId || '').trim();
        if (teamKey) activeByTeam[teamKey] = (activeByTeam[teamKey] ?? 0) + 1;
      }
      const extTask = item.externalTaskId ? host?.tasks?.get?.(item.externalTaskId) : null;
      const projKey = canonicalProjectKey({
        cwd: run.snapshot?.contextManifest?.projectRoot ?? item.cwd,
        workspaceId: extTask?.workspaceId ?? '',
      });
      if (projKey) activeByProject[projKey] = (activeByProject[projKey] ?? 0) + 1;
    }

    const workspaceProjectKeys = {};
    try {
      const wsList = ctx?.get?.('workspaceRegistry')?.list?.() ?? [];
      for (const ws of wsList) {
        if (!ws?.id) continue;
        const key = canonicalProjectKey({ cwd: ws.path ?? '', workspaceId: ws.id });
        if (key) workspaceProjectKeys[ws.id] = key;
      }
    } catch {
      // Ignore unavailable workspaceRegistry in lightweight hosts/tests.
    }

    const teams = teamRevs.map((rec) => ({
      id: rec.id,
      draftId: rec.draftId ?? '',
      revision: Number(rec.revision ?? 1),
      name: String(rec.team.name ?? rec.id),
      policyMode: rec.team.policy?.mode ?? 'analysis',
      coordinator: String(rec.team.coordinator?.name ?? 'lead'),
      coordinatorMode: rec.team.coordinatorMode ?? 'gatekeeper',
      coordinatorTools: Array.isArray(rec.team.coordinator?.tools) ? [...rec.team.coordinator.tools] : [],
      ...(rec.team.defaultPipelineId ? { defaultPipelineId: rec.team.defaultPipelineId } : {}),
      maxConcurrentTasks: rec.team.limits?.maxConcurrentTasks ?? null,
      roles: (rec.team.roles ?? []).map((r) => ({
        name: String(r.name),
        ...(r.title ? { title: String(r.title) } : {}),
        provider: String(r.provider ?? ''),
        model: String(r.model ?? ''),
        hasWrite: Array.isArray(r.tools) && r.tools.some((t) => WRITE_CAPABLE_TOOLS.has(t)),
        tools: Array.isArray(r.tools) ? [...r.tools] : [],
      })),
    }));

    const wfRevs = [];
    for (const [, rec] of service.store.table('workflowRevisions').entries()) {
      if (!rec?.id || !rec?.workflow || rec.archived || presetIdForDraftId(rec.draftId) || rec.draftId === 'builtin-self-test-flow') continue;
      wfRevs.push(rec);
    }
    wfRevs.sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0));

    const publishedPipelines = wfRevs.map((rec) => ({
      id: rec.id,
      draftId: rec.draftId ?? '',
      revision: Number(rec.revision ?? 1),
      builtin: false,
      name: String(rec.workflow.name ?? rec.id),
      description: String(rec.workflow.description ?? ''),
      stages: extractStagesFromWorkflow(rec.workflow),
    }));

    const boardSettings = service.store.listBoardSettings?.() ?? {};
    return {
      apiVersion: 1,
      teams,
      pipelines: [...BUILTIN_PIPELINES, ...publishedPipelines],
      wip: {
        projectLimits: { ...(boardSettings.projectLimits ?? {}) },
        activeByTeam,
        activeByProject,
        workspaceProjectKeys,
      },
    };
  }

  function publishCatalog() {
    if (!host?.publish) return;
    try {
      host.publish(buildCatalogSnapshot());
    } catch {
      // Best-effort catalog broadcast.
    }
  }

  async function writeExternalCardArtifact(cwd, task, artifact, run) {
    const safeCard = safeSegment(task.id, 'card', 48);
    const stage = resolveStageForNode(run, artifact.nodeId);
    const isHostCheck = artifact.author === 'host-check';
    const baseStageId = stage?.id || artifact.nodeId || 'stage';
    const stageId = isHostCheck ? `${baseStageId}-check` : baseStageId;
    const stageTitle = isHostCheck
      ? `${String(artifact.title ?? '').includes('[FAIL]') ? '[FAIL]' : '[PASS]'} ${stage?.title || baseStageId}`
      : (stage?.title || artifact.title || stageId);
    const roleName = String(artifact.author || 'agent');
    const round = Number(run.reworkRound ?? 1);
    const seq = ++artifactSeq;
    const runToken = safeSegment(artifact.attemptId || artifact.id || run.id.slice(-8), 'run', 16);
    const fileName = `${String(seq).padStart(2, '0')}-${safeSegment(stageId, 'stage', 32)}-${safeSegment(roleName, 'role', 32)}-r${round}-${runToken}.md`;
    const relativePath = `.dsh/cards/${safeCard}/${fileName}`;
    const artSessionId = (run.executionSessions ?? []).find((s) => s.nodeId === artifact.nodeId)?.sessionId
      || run.nodes?.[artifact.nodeId]?.output?.sessionId
      || '';

    let persisted = false;
    let writeError = '';
    if (cwd) {
      const dir = path.join(cwd, '.dsh', 'cards', safeCard);
      const fullPath = path.join(dir, fileName);
      const header = [
        `# ${task.title || task.id}`,
        `- Карточка: ${task.id}`,
        `- Этап: ${stageTitle} (${stageId})`,
        `- Роль: ${roleName}`,
        `- Раунд: ${round}`,
        `- Время: ${new Date().toISOString()}`,
        '',
        '---',
        '',
      ].join('\n');
      try {
        await ensureGitInfoExclude(cwd, ['.dsh/']).catch(() => {});
        await mkdir(dir, { recursive: true });
        await writeFile(fullPath, `${header}${String(artifact.content ?? '')}\n`, 'utf8');
        persisted = true;
      } catch (err) {
        persisted = false;
        writeError = String(err?.message ?? err).slice(0, 300);
      }
    }

    const cleanSummary = String(artifact.content ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 400);
    return {
      id: artifact.id,
      runId: run.id,
      nodeId: artifact.nodeId,
      attemptId: artifact.attemptId,
      stageId,
      stageTitle,
      role: roleName,
      round,
      summary: cleanSummary,
      relativePath,
      ...(artSessionId ? { sessionId: artSessionId } : {}),
      persisted,
      ...(writeError ? { writeError } : {}),
      completedAt: artifact.createdAt ?? Date.now(),
    };
  }

  function extractRunProjectionFields(run, item, settings) {
    const stages = run.snapshot?.workflow?.stages ?? [];
    const nodes = run.snapshot?.workflow?.nodes ?? [];
    const stageOutputs = {};
    let lastStageText = '';
    let leadVerdict = null;

    for (const s of stages) {
      if (!s?.id) continue;
      if (s.mode === 'parallel' && Array.isArray(s.roles) && s.roles.length > 1) {
        const parts = [];
        for (let idx = 1; idx <= s.roles.length; idx += 1) {
          const st = run.nodes?.[`${s.id}-${idx}`];
          if (st?.status === 'succeeded' && st.output) {
            parts.push(String(st.output.result ?? st.output.summary ?? st.output.text ?? ''));
          }
        }
        const joined = parts.filter(Boolean).join('\n\n');
        if (joined) {
          stageOutputs[s.id] = joined;
          lastStageText = joined;
        }
      } else {
        const st = run.nodes?.[s.id];
        if (st?.status === 'succeeded' && st.output && !st.output.skippedByCondition) {
          const txt = String(st.output.result ?? st.output.summary ?? st.output.text ?? '');
          if (txt) {
            stageOutputs[s.id] = txt;
            lastStageText = txt;
          }
        }
      }
      const gateState = run.nodes?.[`${s.id}-lead-gate`];
      if (gateState?.status === 'succeeded' && gateState.output && !gateState.output.skippedByCondition) {
        leadVerdict = {
          decision: gateState.output.pass ? 'accept' : 'rework',
          reason: String(gateState.output.reason ?? gateState.output.summary ?? gateState.output.result ?? ''),
        };
      }
    }

    for (const gateNodeId of ['lead-synthesis', 'final-gate']) {
      const gateState = run.nodes?.[gateNodeId];
      if (gateState?.status === 'succeeded' && gateState.output && !gateState.output.skippedByCondition) {
        leadVerdict = {
          decision: gateState.output.pass ? 'accept' : 'rework',
          reason: String(gateState.output.reason ?? gateState.output.summary ?? gateState.output.result ?? ''),
        };
        const txt = String(gateState.output.result ?? gateState.output.summary ?? '');
        if (txt) lastStageText = txt;
      }
    }

    // Determine active node, stage index, role, session
    const waitingMap = service.sessionDriver?.waitingByItemSnapshot?.() ?? {};
    const chatWaiting = waitingMap[item.id] ?? service._testWaitingByItem?.get?.(item.id) ?? null;
    const activeEntries = Object.entries(run.nodes ?? {}).filter(([, st]) => ['running', 'waiting_input'].includes(st?.status));
    const latestSession = (run.executionSessions ?? []).at(-1) ?? null;
    let activeRole = '';
    let activeSessionId = '';
    let stageIndex = 0;
    let stageId = '';
    let stageTitle = '';
    let phase = 'running';

    if (run.status === 'queued' && run.wipWait) {
      phase = 'queued_wip';
    } else if (activeEntries.length > 0) {
      const [activeNodeId, activeState] = activeEntries[0];
      const activeNode = nodes.find((n) => n.id === activeNodeId);
      const info = resolveStageForNode(run, activeNodeId);
      if (info) {
        const idx = stages.findIndex((s) => s.id === info.id);
        if (idx >= 0) stageIndex = idx;
        stageId = info.id;
        stageTitle = info.title;
      } else {
        stageId = activeNodeId;
        stageTitle = activeNode?.label || activeNodeId;
      }
      if (activeNode?.type === 'approval' && activeState.status === 'waiting_input') {
        phase = 'waiting_stage_approval';
        stageIndex = Math.max(0, stages.findIndex((s) => `${s.id}-gate` === activeNodeId));
        const stg = stages[stageIndex];
        if (stg) { stageId = stg.id; stageTitle = stg.title; }
      } else if (service._activeCheckNodes?.has?.(`${run.id}:${activeNodeId}`)) {
        phase = 'check_gate';
        activeRole = String(activeNode?.config?.role ?? latestSession?.role ?? '');
      } else if (chatWaiting) {
        phase = chatWaiting.phase || 'waiting_answer';
        activeSessionId = chatWaiting.sessionId || latestSession?.sessionId || '';
        activeRole = chatWaiting.role || String(activeNode?.config?.role ?? latestSession?.role ?? '');
      } else if (activeNodeId === 'lead-plan') {
        phase = 'lead_plan';
        activeRole = run.snapshot.team?.coordinator?.name || 'lead';
      } else if (activeNodeId === 'lead-synthesis') {
        phase = 'lead_synthesis';
        activeRole = run.snapshot.team?.coordinator?.name || 'lead';
      } else if (activeNodeId === 'final-gate' || /-lead-gate(?:-\d+)?$/i.test(activeNodeId)) {
        phase = 'lead_gate';
        activeRole = run.snapshot.team?.coordinator?.name || 'lead';
      } else {
        phase = 'running';
        activeRole = String(activeNode?.config?.role ?? latestSession?.role ?? '');
      }
      if (!activeSessionId && latestSession?.nodeId === activeNodeId) {
        activeSessionId = latestSession.sessionId;
      }
    }

    const sessions = (run.executionSessions ?? []).map((s) => ({
      sessionId: s.sessionId,
      role: s.role,
      nodeId: s.nodeId,
      provider: s.provider,
      model: s.model,
      boundAt: s.boundAt,
    }));
    const lastSessionId = sessions.at(-1)?.sessionId || '';
    let checkResult = null;
    for (const s of stages) {
      if (!s?.id) continue;
      const st = run.nodes?.[s.id] ?? run.nodes?.[`${s.id}-join`];
      if (st?.output?.checkResult) checkResult = st.output.checkResult;
    }
    if (!checkResult) {
      for (const st of Object.values(run.nodes ?? {})) {
        if (st?.output?.checkResult) checkResult = st.output.checkResult;
      }
    }

    const finalSummary = (
      typeof run.result === 'string'
        ? run.result
        : String(run.result?.result ?? run.result?.summary ?? leadVerdict?.reason ?? lastStageText ?? '')
    ).trim();

    const consultations = (run.events ?? [])
      .filter((ev) => ev?.type === 'driver_consultation' && ev.detail)
      .map((ev) => ev.detail);

    return {
      stageOutputs,
      lastStageText,
      leadVerdict,
      chatWaiting,
      activeRole,
      activeSessionId,
      lastSessionId,
      checkResult,
      stageIndex,
      stageId,
      stageTitle,
      phase,
      sessions,
      consultations,
      finalSummary,
      usedTokens: Number(run.budget?.totalTokens ?? 0),
      maxTotalTokens: run.snapshot?.team?.limits?.maxTotalTokens ?? null,
    };
  }

  function isLeadReworkExhaustion(run) {
    if (!run || run.status !== 'failed') return null;
    if (/VERDICT_MISSING|Host check failed|abort|cancel|budget/i.test(String(run.error ?? ''))) return null;
    const nodes = run.snapshot?.workflow?.nodes ?? [];
    for (const endNode of nodes.filter((n) => n.type === 'end' && n.config?.verdict === 'failed')) {
      if (run.nodes?.[endNode.id]?.status !== 'succeeded') continue;
      const baseId = endNode.id.replace(/-fail$/, '');
      const gateId = baseId.endsWith('-lead') ? `${baseId}-gate` : baseId;
      const gateOut = run.nodes?.[gateId]?.output;
      if (gateOut && gateOut.pass === false && !gateOut.verdictMissing) {
        return {
          decision: 'rework',
          reason: String(gateOut.reason ?? gateOut.summary ?? gateOut.result ?? run.error ?? 'Требуется доработка'),
        };
      }
    }
    return null;
  }

  async function syncExternalTaskFromStore(itemId) {
    if (!host?.tasks) return;
    const item = service.store.table('items').get(itemId);
    if (!item?.externalTaskId) return;
    const taskId = item.externalTaskId;
    const task = host.tasks.get(taskId);
    if (!task) return;

    await enqueueTaskSync(taskId, async () => {
      const latestItem = service.store.getItem?.(itemId) ?? service.store.table('items').get(itemId);
      const liveTask = host?.tasks?.get?.(taskId);
      if (!latestItem || !liveTask) return;
      const settings = host.integration.read(taskId) ?? {};
      const runId = latestItem.activeRunId ?? latestItem.history?.at(-1);
      const run = runId ? (service.store.getRun?.(runId) ?? service.store.table('runs').get(runId)) : null;
      if (!run) return;

      const projectRoot = resolveProjectRoot(liveTask, settings);
      const artifactRoot = projectRoot;

      // Project newly created store artifacts to .dsh/cards/<cardId>/ with §4.7 unique names
      const runArtifacts = service.store.listArtifacts(run.id);
      const existingArtifacts = Array.isArray(settings.artifacts) ? [...settings.artifacts] : [];
      let artifactsChanged = false;
      for (const art of runArtifacts) {
        if (writtenArtifactIds.has(art.id)) continue;
        writtenArtifactIds.add(art.id);
        const descriptor = await writeExternalCardArtifact(artifactRoot, liveTask, art, run);
        existingArtifacts.push(descriptor);
        artifactsChanged = true;
      }

      const proj = extractRunProjectionFields(run, latestItem, settings);
      const policy = settings.policy === 'auto' ? 'auto' : 'review';
      const activeGit = run.git ?? latestItem.worktreeState ?? settings.run?.git;
      const isTerminal = TERMINAL_RUN_STATUSES.includes(run.status) || run.status === 'recovery_required';

      if (!isTerminal) {
        const isWipQueued = run.status === 'queued' && Boolean(run.wipWait);
        if (!isWipQueued && liveTask.status !== 'running') {
          await host.tasks.setStatus(taskId, 'running', EXTENSION_ID);
        }
        writeIntegration(taskId, {
          ...(artifactsChanged ? { artifacts: existingArtifacts } : {}),
          run: {
            ...(settings.run ?? {}),
            runId: run.id,
            active: !isWipQueued && proj.phase !== 'waiting_stage_approval',
            phase: proj.phase,
            stageIndex: proj.stageIndex,
            ...(proj.stageId ? { stageId: proj.stageId } : {}),
            ...(proj.stageTitle ? { stageTitle: proj.stageTitle } : {}),
            reworkRound: Math.max(0, (run.reworkRound ?? 1) - 1),
            ...(run.reworkFeedback ? { reworkFeedback: run.reworkFeedback } : {}),
            activeRole: proj.activeRole,
            activeSessionId: proj.activeSessionId,
            ...(proj.lastSessionId ? { lastSessionId: proj.lastSessionId } : {}),
            ...(proj.checkResult ? { checkResult: proj.checkResult } : {}),
            ...(existingArtifacts.length > 0 ? { artifacts: existingArtifacts } : {}),
            waitingDetail: proj.chatWaiting,
            wipReason: isWipQueued ? formatWipReason(run.wipWait) : null,
            wipKind: isWipQueued ? (run.wipWait.reason === 'project_wip' ? 'project' : 'team') : null,
            queuedAt: isWipQueued ? run.wipWait.queuedAt : null,
            blockedBy: [],
            usedTokens: proj.usedTokens,
            maxTotalTokens: proj.maxTotalTokens,
            orchestratorPlan: run.orchestratorPlan ?? null,
            stageOutputs: proj.stageOutputs,
            lastStageText: proj.lastStageText,
            ...(proj.leadVerdict ? { leadVerdict: proj.leadVerdict } : {}),
            ...(activeGit ? { git: activeGit } : {}),
            sessions: proj.sessions,
            ...(proj.consultations.length > 0 ? { consultations: proj.consultations } : {}),
            error: null,
            updatedAt: Date.now(),
          },
        });
        return;
      }

      // Wait for git and project memory finalization if in flight on succeeded run
      if (run.status === 'succeeded' && service._gitFinalizations?.has(run.id)) {
        await service._gitFinalizations.get(run.id).catch(() => {});
      }
      if (run.status === 'succeeded' && service._memoryFinalizations?.has(run.id)) {
        await service._memoryFinalizations.get(run.id).catch(() => {});
      }

      const settledKey = `${run.id}:${run.status}`;
      if (settledRunKeys.has(settledKey)) return;
      settledRunKeys.add(settledKey);

      const postGitRun = service.store.getRun?.(run.id) ?? service.store.table('runs').get(run.id) ?? run;
      const postGitItem = service.store.getItem?.(itemId) ?? service.store.table('items').get(itemId) ?? latestItem;
      const postGit = postGitRun.git ?? postGitItem.worktreeState ?? activeGit;
      const summaryText = proj.finalSummary || proj.lastStageText || 'Конвейер завершён.';

      if (stopRequested.has(taskId)) {
        stopRequested.delete(taskId);
        const moveTodo = stopToTodo.get(taskId) === true;
        stopToTodo.delete(taskId);
        writeIntegration(taskId, {
          ...(artifactsChanged ? { artifacts: existingArtifacts } : {}),
          run: {
            ...(settings.run ?? {}),
            runId: run.id,
            active: false,
            phase: 'stopped',
            reviewPending: false,
            activeRole: '',
            activeSessionId: '',
            waitingDetail: null,
            wipReason: null,
            wipKind: null,
            queuedAt: null,
            usedTokens: proj.usedTokens,
            maxTotalTokens: proj.maxTotalTokens,
            ...(postGit ? { git: postGit } : {}),
            sessions: proj.sessions,
            ...(proj.consultations.length > 0 ? { consultations: proj.consultations } : {}),
            updatedAt: Date.now(),
          },
        });
        if (moveTodo) {
          await host.tasks.setStatus(taskId, 'todo', EXTENSION_ID);
        } else {
          await settleTaskOutcome(taskId, 'failed', 'Остановлено пользователем.');
        }
        return;
      }

      if (run.status === 'succeeded') {
        if (policy === 'auto') {
          let acceptedItem = postGitItem;
          try {
            if (postGitItem.status !== 'done') {
              acceptedItem = await service.operate('accept_item', {
                id: postGitItem.id,
                expectedRevision: postGitItem.revision,
                runId: run.id,
              }, 'user');
            }
          } catch (err) {
            ctx?.logger?.warn?.(err);
          }
          const finalGit = acceptedItem?.worktreeState ?? postGit;
          writeIntegration(taskId, {
            ...(artifactsChanged ? { artifacts: existingArtifacts } : {}),
            summary: summaryText.slice(0, 2400),
            run: {
              ...(settings.run ?? {}),
              runId: run.id,
              active: false,
              phase: 'done',
              reviewPending: false,
              reworkRound: Math.max(0, (run.reworkRound ?? 1) - 1),
              activeRole: '',
              activeSessionId: '',
              ...(proj.lastSessionId ? { lastSessionId: proj.lastSessionId } : {}),
              ...(proj.checkResult ? { checkResult: proj.checkResult } : {}),
              ...(existingArtifacts.length > 0 ? { artifacts: existingArtifacts } : {}),
              waitingDetail: null,
              usedTokens: proj.usedTokens,
              maxTotalTokens: proj.maxTotalTokens,
              orchestratorPlan: run.orchestratorPlan ?? null,
              stageOutputs: proj.stageOutputs,
              lastStageText: proj.lastStageText,
              ...(proj.leadVerdict ? { leadVerdict: proj.leadVerdict } : {}),
              ...(finalGit ? { git: finalGit } : {}),
              sessions: proj.sessions,
              ...(proj.consultations.length > 0 ? { consultations: proj.consultations } : {}),
              updatedAt: Date.now(),
            },
          });
          await settleTaskOutcome(taskId, 'succeeded', summaryText, run.id);
          await unblockDependents(taskId);
          wakeCwdConflictDeferred(normalizeCwdKey(postGit?.worktreePath || projectRoot));
          return;
        }

        // policy === 'review' -> waiting_review
        writeIntegration(taskId, {
          ...(artifactsChanged ? { artifacts: existingArtifacts } : {}),
          summary: summaryText.slice(0, 2400),
          run: {
            ...(settings.run ?? {}),
            runId: run.id,
            active: false,
            phase: 'waiting_review',
            reviewPending: true,
            reworkRound: Math.max(0, (run.reworkRound ?? 1) - 1),
            activeRole: '',
            activeSessionId: '',
            ...(proj.lastSessionId ? { lastSessionId: proj.lastSessionId } : {}),
            ...(proj.checkResult ? { checkResult: proj.checkResult } : {}),
            ...(existingArtifacts.length > 0 ? { artifacts: existingArtifacts } : {}),
            waitingDetail: null,
            usedTokens: proj.usedTokens,
            maxTotalTokens: proj.maxTotalTokens,
            orchestratorPlan: run.orchestratorPlan ?? null,
            stageOutputs: proj.stageOutputs,
            lastStageText: proj.lastStageText,
            ...(proj.leadVerdict ? { leadVerdict: proj.leadVerdict } : {}),
            ...(postGit ? { git: postGit } : {}),
            sessions: proj.sessions,
            ...(proj.consultations.length > 0 ? { consultations: proj.consultations } : {}),
            updatedAt: Date.now(),
          },
        });
        return;
      }

      const reworkVerdict = isLeadReworkExhaustion(run);
      const isCheckReworkExhausted = Boolean(
        run.status === 'failed'
        && proj.checkResult?.ok === false
        && /Host check failed/i.test(String(run.error ?? ''))
        && (run.snapshot?.workflow?.stages ?? []).some((s) => s?.checkCommand && s?.reworkToStageId),
      );
      if (reworkVerdict || isCheckReworkExhausted) {
        writeIntegration(taskId, {
          ...(artifactsChanged ? { artifacts: existingArtifacts } : {}),
          summary: summaryText.slice(0, 2400),
          run: {
            ...(settings.run ?? {}),
            runId: run.id,
            active: false,
            phase: 'waiting_review',
            reviewPending: true,
            reworkRound: Math.max(0, (run.reworkRound ?? 1) - 1),
            ...(reworkVerdict ? { leadVerdict: reworkVerdict, reworkFeedback: reworkVerdict.reason } : {}),
            ...(proj.checkResult ? { checkResult: proj.checkResult } : {}),
            ...(existingArtifacts.length > 0 ? { artifacts: existingArtifacts } : {}),
            activeRole: '',
            activeSessionId: '',
            ...(proj.lastSessionId ? { lastSessionId: proj.lastSessionId } : {}),
            waitingDetail: null,
            usedTokens: proj.usedTokens,
            maxTotalTokens: proj.maxTotalTokens,
            orchestratorPlan: run.orchestratorPlan ?? null,
            stageOutputs: proj.stageOutputs,
            lastStageText: proj.lastStageText,
            ...(postGit ? { git: postGit } : {}),
            sessions: proj.sessions,
            ...(proj.consultations.length > 0 ? { consultations: proj.consultations } : {}),
            ...(isCheckReworkExhausted ? { error: String(run.error ?? '') } : {}),
            updatedAt: Date.now(),
          },
        });
        return;
      }

      const freshBeforeFailWrite = service.store.table('items').get(itemId);
      if ((freshBeforeFailWrite?.activeRunId && freshBeforeFailWrite.activeRunId !== run.id) || (freshBeforeFailWrite?.history?.at(-1) && freshBeforeFailWrite.history.at(-1) !== run.id)) {
        return;
      }
      const errMsg = String(run.error ?? 'Выполнение завершилось с ошибкой.');
      const failureKind = run.status === 'budget_exceeded'
        ? 'budget_exceeded'
        : /TIMED_OUT|timedOut|таймаут|превышен лимит времени|не завершилась/i.test(errMsg)
          ? 'timed_out'
          : errMsg.includes('UNCERTAIN_EFFECT')
            ? 'uncertain'
            : 'failed';
      writeIntegration(taskId, {
        ...(artifactsChanged ? { artifacts: existingArtifacts } : {}),
        run: {
          ...(settings.run ?? {}),
          runId: run.id,
          active: false,
          phase: 'failed',
          failureKind,
          reviewPending: false,
          reworkRound: Math.max(0, (run.reworkRound ?? 1) - 1),
          activeRole: '',
          activeSessionId: '',
          ...(proj.lastSessionId ? { lastSessionId: proj.lastSessionId } : {}),
          ...(proj.checkResult ? { checkResult: proj.checkResult } : {}),
          ...(existingArtifacts.length > 0 ? { artifacts: existingArtifacts } : {}),
          waitingDetail: null,
          wipReason: null,
          wipKind: null,
          queuedAt: null,
          usedTokens: proj.usedTokens,
          maxTotalTokens: proj.maxTotalTokens,
          orchestratorPlan: run.orchestratorPlan ?? null,
          stageOutputs: proj.stageOutputs,
          lastStageText: proj.lastStageText,
          ...(proj.leadVerdict ? { leadVerdict: proj.leadVerdict } : {}),
          ...(postGit ? { git: postGit } : {}),
          sessions: proj.sessions,
          ...(proj.consultations.length > 0 ? { consultations: proj.consultations } : {}),
          error: errMsg,
          updatedAt: Date.now(),
        },
      });
      await settleTaskOutcome(taskId, 'failed', errMsg, run.id);
      wakeCwdConflictDeferred(normalizeCwdKey(postGit?.worktreePath || projectRoot));
    });
  }

  function releasedCwdKeyForTask(taskId) {
    if (!taskId || !host) return '';
    const item = findExternalItem(taskId);
    const settings = host.integration?.read?.(taskId) ?? {};
    const task = host.tasks?.get?.(taskId);
    if (!item && !task && !settings?.cwd && !settings?.git) return '';
    return normalizeCwdKey(
      item?.worktreeState?.worktreePath
      || settings?.run?.git?.worktreePath
      || settings?.git?.worktreePath
      || resolveProjectRoot(task, settings),
    );
  }

  function wakeCwdConflictDeferred(releasedCwdKey = '') {
    wakeGen += 1;
    if (!host?.tasks) return;
    for (const [taskId, entry] of [...cwdConflictDeferred.entries()]) {
      const cwdKey = typeof entry === 'string' ? entry : String(entry?.cwdKey ?? '');
      if (!releasedCwdKey || !cwdKey || cwdKey === releasedCwdKey) {
        cwdConflictDeferred.delete(taskId);
        if (entry && typeof entry === 'object' && entry.kind === 'rework') {
          void executeReworkTask(taskId, {
            instructions: entry.instructions,
            fromStageId: entry.fromStageId,
          }).catch(() => {});
        } else {
          void maybeAutoStartTask(taskId, { allowQueued: true });
        }
      }
    }
  }

  function executeReworkTask(taskId, { instructions = '', fromStageId = '' } = {}) {
    return enqueueAutoStart(taskId, async () => {
      if (!host?.tasks) return false;
      const task = host.tasks.get(taskId);
      if (!task || stopRequested.has(taskId)) return false;
      const current = host.integration.read(taskId) ?? {};
      cwdConflictDeferred.delete(taskId);
      stopRequested.delete(taskId);
      stopToTodo.delete(taskId);
      const existingItem = findExternalItem(taskId);
      if (existingItem?.activeRunId) {
        const activeRun = service.store.table('runs').get(existingItem.activeRunId);
        if (activeRun?.status === 'recovery_required') {
          await service.operate('stop_run', { id: activeRun.id }, 'user').catch(() => {});
        } else {
          return false;
        }
      }
      const syncedItem = await ensureExternalWorkItem(task, current, { allowDone: true });
      const feedback = String(instructions || 'Требуется доработка по замечаниям пользователя.').trim();
      const requestedStageId = String(fromStageId || '').trim();
      const genBeforeStart = wakeGen;
      try {
        const isPreSeededExternal = !syncedItem.history?.length && ['backlog', 'ready'].includes(syncedItem.status);
        const run = isPreSeededExternal
          ? await service.startItem({
              id: syncedItem.id,
              expectedRevision: syncedItem.revision,
              reworkFeedback: feedback,
              ...(requestedStageId ? { fromStageId: requestedStageId } : {}),
              force: true,
              ...(task.workspaceId ? { workspaceId: task.workspaceId } : {}),
            })
          : await service.reworkItem({
              id: syncedItem.id,
              expectedRevision: syncedItem.revision,
              instructions: feedback,
              ...(requestedStageId ? { fromStageId: requestedStageId } : {}),
              force: true,
              ...(task.workspaceId ? { workspaceId: task.workspaceId } : {}),
            });
        if (task.status !== 'running' && !run?.wipWait) {
          await host.tasks.setStatus(taskId, 'running', EXTENSION_ID);
        }
        writeIntegration(taskId, {
          run: {
            ...(current.run ?? {}),
            runId: run?.id ?? current.run?.runId,
            active: !run?.wipWait,
            phase: run?.wipWait ? 'queued_wip' : 'running',
            reviewPending: false,
            wipKind: null,
            wipReason: null,
            queuedAt: null,
            blockedBy: [],
            consultations: [],
            error: null,
            updatedAt: Date.now(),
          },
        });
        void syncExternalTaskFromStore(syncedItem.id);
        return Boolean(run);
      } catch (err) {
        const msg = String(err?.message ?? err);
        if (/CWD_WRITE_CONFLICT|WORKTREE_OWNERSHIP_CONFLICT/i.test(msg)) {
          const execCwdKey = normalizeCwdKey(current?.git?.worktreePath || resolveProjectRoot(task, current));
          cwdConflictDeferred.set(taskId, {
            cwdKey: execCwdKey,
            kind: 'rework',
            instructions: feedback,
            ...(requestedStageId ? { fromStageId: requestedStageId } : {}),
          });
          writeIntegration(taskId, {
            run: {
              ...(current.run ?? {}),
              active: false,
              phase: 'queued_wip',
              reviewPending: false,
              wipKind: 'cwd_conflict',
              wipReason: msg,
              queuedAt: current.run?.queuedAt || Date.now(),
              blockedBy: [],
              error: msg,
              updatedAt: Date.now(),
            },
          });
          if (wakeGen !== genBeforeStart) {
            queueMicrotask(() => wakeCwdConflictDeferred(execCwdKey));
          }
          return false;
        }
        throw err;
      }
    });
  }

  function maybeAutoStartTask(taskId, opts = {}) {
    return enqueueAutoStart(taskId, async () => {
    if (!host?.tasks) return false;
    const task = host.tasks.get(taskId);
    if (!task) return false;
    const settings = host.integration.read(taskId) ?? {};
    const force = Boolean(opts?.force);
    const fromActionStart = Boolean(opts?.fromActionStart);
    const bypassAutoGates = force || fromActionStart;
    if (!bypassAutoGates && stopRequested.has(taskId)) return false;
    if (!settings?.teamRevisionId) return false;
    const allowQueued = Boolean(opts?.allowQueued) && settings.run?.phase === 'queued_wip';
    if (!bypassAutoGates && !allowQueued && task.status !== 'todo') return false;
    if (!bypassAutoGates && !allowQueued && settings.autoStartOnTodo === false) return false;
    if (!bypassAutoGates && (settings.run?.reviewPending || settings.run?.phase === 'waiting_stage_approval' || settings.run?.phase === 'stopped')) return false;

    const existingItem = findExternalItem(taskId);
    if (existingItem?.activeRunId) {
      const activeRun = service.store.table('runs').get(existingItem.activeRunId);
      if (force && activeRun?.status === 'queued' && activeRun.wipWait) {
        await service.store.finishRun(activeRun.id, 'cancelled', undefined, 'Re-admitted with force').catch(() => {});
      } else {
        return true;
      }
    }

    if (!bypassAutoGates && settings.requireTriage === true && !settings.triage?.confirmedAt) {
      writeIntegration(taskId, {
        run: { ...(settings.run ?? {}), active: false, phase: 'waiting_triage', updatedAt: Date.now() },
      });
      return false;
    }

    const allTasks = host.tasks.list();
    const blockers = unfinishedDependencies(task, allTasks, settings);
    if (!bypassAutoGates && blockers.length > 0) {
      writeIntegration(taskId, {
        run: { ...(settings.run ?? {}), active: false, phase: 'blocked_by_dependencies', blockedBy: blockers, updatedAt: Date.now() },
      });
      return false;
    }

    stopRequested.delete(taskId);
    stopToTodo.delete(taskId);

    const activeWorkspaceIds = allTasks
      .filter((t) => t.id !== taskId && t.workspaceId && t.workspaceId === task.workspaceId && t.status === 'running')
      .map((t) => t.id);

    const genBeforeStart = wakeGen;
    try {
      const item = await ensureExternalWorkItem(task, settings, { forceStatusUpdate: true });
      const run = await service.startItem({
        id: item.id,
        expectedRevision: item.revision,
        force,
        ...(opts?.fromStageId ? { fromStageId: opts.fromStageId } : {}),
        ...(opts?.reworkFeedback ? { reworkFeedback: opts.reworkFeedback } : {}),
        ...(task.workspaceId ? { workspaceId: task.workspaceId } : {}),
        ...(activeWorkspaceIds.length > 0 ? { activeWorkspaceIds } : {}),
      });
      if (run.wipWait) {
        writeIntegration(taskId, {
          run: {
            ...(settings.run ?? {}),
            runId: run.id,
            active: false,
            phase: 'queued_wip',
            wipKind: run.wipWait.reason === 'project_wip' ? 'project' : 'team',
            wipReason: formatWipReason(run.wipWait),
            queuedAt: run.wipWait.queuedAt,
            blockedBy: [],
            consultations: [],
            error: null,
            updatedAt: Date.now(),
          },
        });
      } else {
        if (task.status !== 'running') {
          await host.tasks.setStatus(taskId, 'running', EXTENSION_ID);
        }
        writeIntegration(taskId, {
          run: {
            ...(settings.run ?? {}),
            runId: run.id,
            active: true,
            phase: 'running',
            reviewPending: false,
            wipReason: null,
            wipKind: null,
            queuedAt: null,
            blockedBy: [],
            consultations: [],
            error: null,
            updatedAt: Date.now(),
          },
        });
        void syncExternalTaskFromStore(item.id);
      }
      return !run.wipWait || !force;
    } catch (err) {
      const msg = String(err?.message ?? err);
      if (/CWD_WRITE_CONFLICT|WORKTREE_OWNERSHIP_CONFLICT/i.test(msg)) {
        const execCwdKey = normalizeCwdKey(settings?.git?.worktreePath || resolveProjectRoot(task, settings));
        cwdConflictDeferred.set(taskId, execCwdKey);
        writeIntegration(taskId, {
          run: {
            ...(settings.run ?? {}),
            active: false,
            phase: 'queued_wip',
            wipKind: 'cwd_conflict',
            wipReason: msg,
            queuedAt: settings.run?.queuedAt || Date.now(),
            blockedBy: [],
            error: msg,
            updatedAt: Date.now(),
          },
        });
        if (wakeGen !== genBeforeStart) {
          queueMicrotask(() => wakeCwdConflictDeferred(execCwdKey));
        }
        return Boolean(fromActionStart && !force);
      }
      if (/ITEM_HAS_ACTIVE_RUN/i.test(msg)) {
        const activeItem = findExternalItem(taskId);
        if (activeItem?.activeRunId) {
          void syncExternalTaskFromStore(activeItem.id);
          return true;
        }
      }
      writeIntegration(taskId, {
        run: {
          ...(settings.run ?? {}),
          active: false,
          phase: 'failed',
          error: msg,
          updatedAt: Date.now(),
        },
      });
      publishCatalog();
      return false;
    }
    });
  }

  async function unblockDependents(completedTaskId) {
    if (!host) return;
    for (const card of host.tasks.list()) {
      if (card.id === completedTaskId || card.status !== 'todo') continue;
      const settings = host.integration.read(card.id);
      if (Array.isArray(settings?.dependsOn) && settings.dependsOn.includes(completedTaskId)) {
        await maybeAutoStartTask(card.id);
      }
    }
  }

  function bindPendingCards() {
    if (!host?.tasks?.list || !host?.integration) return false;
    const latestByDraft = new Map();
    for (const rec of service.store.list('teamRevisions') ?? []) {
      const prev = latestByDraft.get(rec.draftId);
      if (!prev || Number(rec.revision ?? 0) > Number(prev.revision ?? 0)) {
        latestByDraft.set(rec.draftId, rec);
      }
    }
    if (latestByDraft.size === 0) return false;
    let changed = false;
    for (const card of host.tasks.list()) {
      const extItem = findExternalItem(card.id);
      if (extItem?.activeRunId) continue;
      const settings = host.integration.read(card.id) ?? {};
      if (settings.teamRevisionId || !settings.pendingTeamDraftId) continue;
      const matched = latestByDraft.get(settings.pendingTeamDraftId);
      if (!matched) continue;
      writeIntegration(card.id, {
        teamRevisionId: matched.id,
        pendingTeamDraftId: null,
        requireTriage: false,
        triage: {
          ...(settings.triage ?? {}),
          confirmedAt: Date.now(),
          verdict: 'match',
          recommendedTeamId: matched.id,
          source: settings.triage?.source ?? 'ai',
          summary: `Автоматически подключена опубликованная команда «${matched.team?.name ?? matched.id} · v${matched.revision}».`,
        },
      });
      changed = true;
    }
    return changed;
  }

  async function migrateLegacyWipFileIfPresent() {
    const file = typeof wipFile === 'string' && wipFile.trim() ? wipFile.trim() : '';
    if (!file || !existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const rawLimits = parsed?.projectLimits && typeof parsed.projectLimits === 'object' ? parsed.projectLimits : {};
      for (const [k, v] of Object.entries(rawLimits)) {
        const key = canonicalProjectKey({ projectKey: k });
        const limit = Number(v);
        if (key && Number.isFinite(limit) && limit >= 1) {
          await service.store.setProjectWipLimit({ projectKey: key, limit });
        }
      }
    } catch {}
  }

  return {
    id: EXTENSION_ID,
    apiVersion: 1,
    reconcileTask: async (taskId) => {
      await startReady;
      cwdConflictDeferred.delete(taskId);
      const settings = host?.integration?.read?.(taskId);
      return maybeAutoStartTask(taskId, { allowQueued: settings?.run?.phase === 'queued_wip' });
    },
    start(nextHost) {
      host = nextHost;

      unsubService = service.subscribe?.((ev) => {
        bindPendingCards();
        publishCatalog();
        if (ev?.itemId) {
          void syncExternalTaskFromStore(ev.itemId);
        } else if (ev?.runId) {
          const r = service.store.getRun?.(ev.runId) ?? service.store.table('runs').get(ev.runId);
          if (r?.itemId) void syncExternalTaskFromStore(r.itemId);
        }
        if (!ev || (!ev.runId && !ev.itemId)) {
          wakeCwdConflictDeferred('');
        } else if (ev.status && TERMINAL_RUN_STATUSES.includes(ev.status)) {
          const r = ev.runId ? (service.store.getRun?.(ev.runId) ?? service.store.table('runs').get(ev.runId)) : null;
          const relCwd = r
            ? normalizeCwdKey(r.git?.worktreePath || r.snapshot?.contextManifest?.projectRoot || r.snapshot?.item?.cwd)
            : '';
          if (relCwd) wakeCwdConflictDeferred(relCwd);
        }
      }) ?? null;

      unsubStatus = host.events.onStatusChanged((ev) => {
        const taskId = ev?.taskId;
        const nextStatus = ev?.to ?? ev?.status;
        if (!taskId) return;
        if (nextStatus === 'backlog') {
          cwdConflictDeferred.delete(taskId);
          return;
        }
        if (nextStatus === 'todo') {
          cwdConflictDeferred.delete(taskId);
          void maybeAutoStartTask(taskId);
          return;
        }
        if (nextStatus === 'done') {
          cwdConflictDeferred.delete(taskId);
          void unblockDependents(taskId);
          wakeCwdConflictDeferred(releasedCwdKeyForTask(taskId));
        } else if (nextStatus === 'failed') {
          cwdConflictDeferred.delete(taskId);
          wakeCwdConflictDeferred(releasedCwdKeyForTask(taskId));
        }
      });

      unsubSettled = host.events.onExecutionSettled?.((ev) => {
        const taskId = ev?.taskId;
        if (ev?.status === 'done' || ev?.outcome === 'succeeded') {
          if (taskId) void unblockDependents(taskId);
        }
        wakeCwdConflictDeferred(releasedCwdKeyForTask(taskId));
      }) ?? null;

      unsubDeleted = host.events.onTaskDeleted?.(async ({ taskId }) => {
        cwdConflictDeferred.delete(taskId);
        stopRequested.add(taskId);
        try {
          await (autoStartTails.get(taskId) ?? Promise.resolve()).catch(() => {});
          const item = findExternalItem(taskId, { includeHistory: true });
          if (!item) return;
          let releasedCwd = normalizeCwdKey(item.worktreeState?.worktreePath || item.cwd);
          if (item.activeRunId) {
            const activeRun = service.store.table('runs').get(item.activeRunId);
            if (activeRun) {
              releasedCwd = normalizeCwdKey(
                activeRun.git?.worktreePath || activeRun.snapshot?.contextManifest?.projectRoot || activeRun.snapshot?.item?.cwd || releasedCwd
              );
            }
            if (activeRun?.status === 'queued' && activeRun.wipWait) {
              await service.store.finishRun(activeRun.id, 'cancelled', undefined, 'Deleted by user').catch(() => {});
            } else if (activeRun) {
              await service.operate('stop_run', { id: activeRun.id }, 'user').catch(() => {});
              const postRun = service.store.table('runs').get(activeRun.id);
              if (postRun && !TERMINAL_RUN_STATUSES.includes(postRun.status)) {
                await service.operate('stop_run', { id: activeRun.id }, 'user').catch(() => {});
              }
            }
          }
          const latest = service.store.getItem?.(item.id) ?? service.store.table('items').get(item.id);
          if (latest && !latest.activeRunId) {
            await service.operate('delete_item', { id: latest.id, expectedRevision: latest.revision, force: true }, 'user').catch(() => {});
          }
          void service.drainWipQueue?.().catch(() => {});
          if (releasedCwd) wakeCwdConflictDeferred(releasedCwd);
          publishCatalog();
        } finally {
          stopRequested.delete(taskId);
        }
      }) ?? null;

      startReady = (async () => {
        if (!service._archiveSweepTimer) {
          await service.initialize?.().catch?.(() => {});
        }
        await migrateLegacyWipFileIfPresent();
        bindPendingCards();
        publishCatalog();
      })();
      return startReady;
    },

    async stop() {
      for (const item of service.store.list('items')) {
        if (!item.externalTaskId || !item.activeRunId) continue;
        stopRequested.add(item.externalTaskId);
        const run = service.store.table('runs').get(item.activeRunId);
        if (run?.status === 'queued' && run.wipWait) {
          await service.store.finishRun(run.id, 'cancelled', undefined, 'Stopped').catch(() => {});
        } else if (run) {
          await service.operate('stop_run', { id: run.id }, 'user').catch(() => {});
        }
      }
      unsubService?.(); unsubService = null;
      unsubStatus?.(); unsubStatus = null;
      unsubSettled?.(); unsubSettled = null;
      unsubDeleted?.(); unsubDeleted = null;
      cwdConflictDeferred.clear();
      host = null;
    },

    async handleAction(req) {
      await startReady;
      if (!host) return false;
      const action = String(req?.action ?? '');
      const taskId = String(req?.taskId ?? '');
      const payload = req?.payload ?? {};

      if (action === 'set_project_wip') {
        const key = canonicalProjectKey({
          projectKey: payload.projectKey,
          cwd: payload.cwd,
          workspaceId: payload.workspaceId,
        });
        if (!key) return false;
        await service.operate('set_project_wip', {
          projectKey: payload.projectKey,
          cwd: payload.cwd,
          workspaceId: payload.workspaceId,
          limit: payload.limit,
        }, 'user');
        publishCatalog();
        wakeCwdConflictDeferred('');
        return true;
      }

      const task = host.tasks.get(taskId);
      if (!task) return false;
      const current = host.integration.read(taskId) ?? {};

      if (action === 'configure') {
        const cleanDeps = Array.isArray(payload.dependsOn)
          ? [...new Set(payload.dependsOn.map((d) => String(d ?? '').trim()).filter((d) => d && d !== taskId))].slice(0, 32)
          : current.dependsOn ?? [];
        const nextTeamId = payload.teamRevisionId !== undefined ? String(payload.teamRevisionId ?? '').trim() : current.teamRevisionId;
        const nextCwd = payload.cwd !== undefined ? String(payload.cwd ?? '').trim() : current.cwd;
        const normalizedGit = payload.git !== undefined
          ? normalizeGitConfig(payload.git, nextCwd || resolveProjectRoot(task, current))
          : undefined;
        const patch = {
          ...(payload.teamRevisionId !== undefined ? { teamRevisionId: String(payload.teamRevisionId ?? '').trim() } : {}),
          ...(nextTeamId
            ? { pendingTeamDraftId: null }
            : payload.pendingTeamDraftId !== undefined
              ? { pendingTeamDraftId: payload.pendingTeamDraftId ? String(payload.pendingTeamDraftId).trim() : null }
              : {}),
          ...(payload.pipelineId !== undefined ? { pipelineId: String(payload.pipelineId ?? 'preset:quick').trim() || 'preset:quick' } : {}),
          ...(payload.stageRoles && typeof payload.stageRoles === 'object' ? { stageRoles: payload.stageRoles } : {}),
          ...(payload.criteria !== undefined ? { criteria: String(payload.criteria ?? '').slice(0, 4000) } : {}),
          ...(payload.criteriaVisibility !== undefined
            ? { criteriaVisibility: payload.criteriaVisibility === 'all' ? 'all' : 'lead_only' }
            : {}),
          ...(payload.policy !== undefined ? { policy: payload.policy === 'auto' ? 'auto' : 'review' } : {}),
          ...(payload.maxReworkRounds !== undefined
            ? { maxReworkRounds: Math.max(0, Math.min(Number(payload.maxReworkRounds) || 0, 5)) }
            : {}),
          ...(payload.memoryMode !== undefined ? { memoryMode: payload.memoryMode === 'off' ? 'off' : 'inject' } : {}),
          ...(payload.autoStartOnTodo !== undefined ? { autoStartOnTodo: Boolean(payload.autoStartOnTodo) } : {}),
          ...(payload.triage !== undefined ? { triage: payload.triage } : {}),
          ...(payload.requireTriage !== undefined ? { requireTriage: Boolean(payload.requireTriage) } : {}),
          dependsOn: cleanDeps,
          ...(payload.cwd !== undefined ? { cwd: nextCwd } : {}),
          ...(payload.git !== undefined ? { git: normalizedGit } : {}),
        };
        const updatedSettings = { ...current, ...patch };
        let syncedItem = findExternalItem(taskId);
        if (updatedSettings.teamRevisionId && !syncedItem?.activeRunId) {
          syncedItem = await ensureExternalWorkItem(task, updatedSettings, { allowDone: true });
          if (syncedItem?.worktreeState !== current.run?.git) {
            patch.run = { ...(current.run ?? {}) };
            if (syncedItem?.worktreeState) patch.run.git = syncedItem.worktreeState;
            else delete patch.run.git;
          }
        }
        writeIntegration(taskId, patch);
        cwdConflictDeferred.delete(taskId);
        if (task.status === 'todo' && !syncedItem?.activeRunId) {
          await maybeAutoStartTask(taskId);
        }
        void service.drainWipQueue?.().catch?.(() => {});
        return true;
      }

      if (action === 'start') {
        await (autoStartTails.get(taskId) ?? Promise.resolve()).catch(() => {});
        const existingItem = findExternalItem(taskId);
        if (existingItem?.activeRunId) {
          const activeRun = service.store.table('runs').get(existingItem.activeRunId);
          if (activeRun?.status === 'recovery_required') {
            await service.operate('stop_run', { id: activeRun.id }, 'user').catch(() => {});
          } else if (activeRun?.status === 'queued' && activeRun.wipWait) {
            if (payload.force === true) {
              // Cancel WIP-queued run so force start can re-admit immediately bypassing WIP (never CWD_WRITE_CONFLICT)
              await service.store.finishRun(activeRun.id, 'cancelled', undefined, 'Re-admitted with force').catch(() => {});
            } else {
              return true;
            }
          } else {
            return true;
          }
        }
        cwdConflictDeferred.delete(taskId);
        const nextTriage = payload.triage !== undefined ? { triage: payload.triage } : {};
        const nextReqTriage = payload.triage
          ? { requireTriage: false }
          : payload.requireTriage !== undefined
            ? { requireTriage: Boolean(payload.requireTriage) }
            : {};
        writeIntegration(taskId, {
          ...nextTriage,
          ...nextReqTriage,
          run: {
            ...(current.run ?? {}),
            reviewPending: false,
            blockedBy: [],
            wipReason: null,
            wipKind: null,
            queuedAt: null,
            consultations: [],
            error: null,
          },
        });
        return maybeAutoStartTask(taskId, {
          force: payload.force === true,
          fromActionStart: true,
          ...(payload.fromStageId ? { fromStageId: String(payload.fromStageId) } : {}),
        });
      }

      if (action === 'stop') {
        cwdConflictDeferred.delete(taskId);
        stopRequested.add(taskId);
        stopToTodo.set(taskId, Boolean(payload?.toTodo));
        await (autoStartTails.get(taskId) ?? Promise.resolve()).catch(() => {});
        const item = findExternalItem(taskId);
        if (item?.activeRunId) {
          const run = service.store.table('runs').get(item.activeRunId);
          if (run?.status === 'queued' && run.wipWait) {
            await service.store.finishRun(run.id, 'cancelled', undefined, 'Остановлено пользователем.');
            await syncExternalTaskFromStore(item.id);
          } else if (run) {
            await service.operate('stop_run', { id: run.id }, 'user');
            await service.waitFor(run.id, AbortSignal.timeout(5000)).catch(() => {});
            await syncExternalTaskFromStore(item.id);
          }
          return true;
        }
        writeIntegration(taskId, {
          run: {
            ...(current.run ?? {}),
            active: false,
            phase: 'stopped',
            reviewPending: false,
            wipReason: null,
            wipKind: null,
            queuedAt: null,
            waitingDetail: null,
            blockedBy: [],
          },
        });
        if (payload?.toTodo) {
          await host.tasks.setStatus(taskId, 'todo', EXTENSION_ID);
        } else {
          await settleTaskOutcome(taskId, 'failed', 'Остановлено пользователем.');
        }
        return true;
      }

      if (action === 'answer') {
        const text = String(payload?.text ?? '').trim();
        if (!text) return false;
        const sessionId = String(payload?.sessionId ?? current.run?.activeSessionId ?? '');
        const agent = ctx?.agents?.get?.(sessionId);
        if (agent?.followup) {
          agent.followup({
            content: [{ type: 'text', text: `[Ответ пользователя по карточке]\n${text}` }],
            source: { kind: 'user' },
          });
          writeIntegration(taskId, {
            run: { ...(current.run ?? {}), phase: 'running', updatedAt: Date.now() },
          });
          return true;
        }
        const item = findExternalItem(taskId);
        if (item?.activeRunId) {
          await service.operate('send_run_message', { runId: item.activeRunId, content: text }, 'user');
          return true;
        }
        return false;
      }

      if (action === 'approve_stage') {
        const item = findExternalItem(taskId);
        const run = item?.activeRunId ? service.store.table('runs').get(item.activeRunId) : null;
        const teamPolicyMode = run?.snapshot?.team?.policy?.mode
          ?? (current?.teamRevisionId ? service.store.table('teamRevisions').get(current.teamRevisionId)?.team?.policy?.mode : null)
          ?? 'project-edit';
        const targetCwd = item?.worktreeState?.worktreePath || current?.git?.worktreePath || resolveProjectRoot(task, current);
        if (
          teamPolicyMode !== 'analysis'
          && hasActiveCwdWriteConflict({
            items: service.store.list('items'),
            getRun: (rid) => service.store.table('runs').get(rid),
            itemId: item?.id ?? '',
            targetCwd,
          })
        ) {
          writeIntegration(taskId, {
            run: {
              ...(current.run ?? {}),
              wipKind: 'cwd_conflict',
              wipReason: 'Очередь: рабочая папка занята другой пишущей карточкой',
              error: 'CWD_WRITE_CONFLICT: another write-capable run is already active in this folder',
              updatedAt: Date.now(),
            },
          });
          return false;
        }
        if (!item?.activeRunId || !run) return false;
        const approvalNode = (run.snapshot?.workflow?.nodes ?? []).find(
          (n) => n.type === 'approval' && run.nodes?.[n.id]?.status === 'waiting_input',
        );
        if (!approvalNode) return false;
        const nodeState = run.nodes[approvalNode.id];
        const note = String(payload?.note ?? '').trim();
        await service.operate('decide', {
          runId: run.id,
          nodeId: approvalNode.id,
          attemptId: nodeState.attemptId,
          inputHash: nodeState.inputHash,
          approved: payload?.approved !== false,
          ...(note ? { content: note } : {}),
        }, 'user');
        return true;
      }

      if (action === 'accept') {
        const item = findExternalItem(taskId);
        if (!item || item.activeRunId) return false;
        cwdConflictDeferred.delete(taskId);
        const lastRunId = item.history?.at(-1);
        if (lastRunId && service._gitFinalizations?.has(lastRunId)) {
          await service._gitFinalizations.get(lastRunId).catch(() => {});
        }
        const latestItem = service.store.table('items').get(item.id) ?? item;
        const summary = String(payload?.summary ?? current.summary ?? 'Принято пользователем.');
        let accepted = latestItem;
        if (latestItem.status !== 'done' && lastRunId) {
          accepted = await service.operate('accept_item', {
            id: latestItem.id,
            expectedRevision: latestItem.revision,
            runId: lastRunId,
          }, 'user');
        }
        const projectRoot = resolveProjectRoot(task, current);
        if (current.memoryMode !== 'off') {
          await appendProjectMemory(projectRoot, { cardId: task.id, title: task.title || task.id, summary }).catch(() => {});
        }
        const finalGit = accepted?.worktreeState ?? current.run?.git;
        writeIntegration(taskId, {
          summary: summary.slice(0, 2400),
          run: {
            ...(current.run ?? {}),
            ...(finalGit ? { git: finalGit } : {}),
            active: false,
            phase: 'done',
            reviewPending: false,
            updatedAt: Date.now(),
          },
        });
        await settleTaskOutcome(taskId, 'succeeded', summary);
        await unblockDependents(taskId);
        wakeCwdConflictDeferred(normalizeCwdKey(finalGit?.worktreePath || projectRoot));
        return true;
      }

      if (action === 'cleanup_worktree') {
        const item = findExternalItem(taskId);
        if (!item || item.activeRunId) return false;
        const res = await service.operate('git_cleanup_worktree', {
          itemId: item.id,
          force: payload?.force === true,
          autoCommit: payload?.autoCommit !== false,
        }, 'user');
        if (!res?.removed) return false;
        const updated = service.store.table('items').get(item.id);
        if (updated?.worktreeState) {
          writeIntegration(taskId, {
            run: { ...(current.run ?? {}), git: updated.worktreeState, updatedAt: Date.now() },
          });
        }
        return true;
      }

      if (action === 'rework') {
        stopRequested.delete(taskId);
        stopToTodo.delete(taskId);
        const feedback = String(payload?.instructions ?? payload?.reason ?? 'Требуется доработка по замечаниям пользователя.').trim();
        const requestedStageId = String(payload?.fromStageId ?? '').trim();
        return executeReworkTask(taskId, { instructions: feedback, fromStageId: requestedStageId });
      }

      return false;
    },
  };
}
