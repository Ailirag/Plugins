import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  BUILTIN_PIPELINES,
  evaluateStageWhen,
  extractStagesFromWorkflow,
  getPipelinePreset,
  normalizeStages,
  presetIdForDraftId,
  resolveRoleForStage,
  resolveRolesForStage,
} from './pipeline-recipes.js';
import {
  normalizeGitConfig,
  ensureCardWorktree,
  enterSessionWorktree,
  finalizeCardWorktree,
  removeCardWorktree,
  formatGitPromptSection,
  ensureGitInfoExclude,
} from './git-worktree.js';
import {
  parseToolArgs,
  extractQuestionText,
  readUserQuestionsWaiting,
} from './session-driver.js';

export const EXTENSION_ID = 'team-studio';

const ALLOWED_EXEC_TOOLS = new Set(['read', 'glob', 'grep', 'write', 'edit', 'pwsh', 'bash', 'ask_user_question']);
const EDIT_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'write', 'edit', 'ask_user_question']);
const READ_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'ask_user_question']);
const WRITE_CAPABLE_TOOLS = new Set(['write', 'edit', 'pwsh', 'bash']);

const waitSchema = z.object({
  approval: z.object({ tool: z.string(), reason: z.string() }).strict().nullable(),
  pendingQuestion: z.object({ callId: z.string(), question: z.string() }).strict().nullable().default(null),
}).strict();
const traceSchema = z.object({ lastText: z.string(), done: z.boolean(), error: z.string().nullable() }).strict();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const safeSegment = (value, fallback = 'item', max = 48) => {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, max);
  return cleaned || fallback;
};

function toolSetFor(role, stage, policyMode, { depth = 0, isLeadCheck = false, hasRoles = false } = {}) {
  const rawTools = Array.isArray(role?.tools) ? role.tools : [];
  let baseSet = ALLOWED_EXEC_TOOLS;
  if (stage?.readOnly || policyMode === 'analysis' || depth > 0) {
    baseSet = READ_ONLY_TOOLS;
  } else if (policyMode === 'project-edit') {
    baseSet = EDIT_ONLY_TOOLS;
  }
  const allow = [...new Set(rawTools.filter((tool) => baseSet.has(tool)))];
  if (isLeadCheck) allow.push('card_verdict');
  if (depth === 0 && hasRoles) allow.push('consult_teammate');
  return [...new Set(allow)];
}

function spendOf(ctx, session) {
  try {
    const usage = ctx?.sessionProjections?.stateOf?.(session, 'tokenUsage');
    const totals = usage?.totals ?? {};
    return (
      (totals.uncachedInputTokens ?? 0) +
      (totals.cacheReadTokens ?? 0) +
      (totals.cacheWriteTokens ?? 0) +
      (totals.outputTokens ?? 0)
    );
  } catch {
    return 0;
  }
}

function waitingStateOf(ctx, approvalHandle, session) {
  if (!session) return null;
  const fromProjection = readUserQuestionsWaiting(ctx, session);
  if (fromProjection) return fromProjection;
  try {
    const waitState = approvalHandle?.stateOf?.(session);
    if (waitState?.pendingQuestion) {
      return {
        phase: 'waiting_answer',
        ...(waitState.pendingQuestion.question ? { question: waitState.pendingQuestion.question } : {}),
      };
    }
    const approval = waitState?.approval;
    if (approval) {
      const tool = String(approval.tool ?? '').trim().slice(0, 80);
      const reason = String(approval.reason ?? '').trim().slice(0, 240);
      return {
        phase: 'waiting_approval',
        ...(tool ? { tool } : {}),
        ...(reason ? { reason } : {}),
      };
    }
  } catch {
    // Ignore projection read errors.
  }
  return null;
}

function waitingKindOf(ctx, approvalHandle, session) {
  return waitingStateOf(ctx, approvalHandle, session)?.phase ?? null;
}

function boundedState(state) {
  const copy = { ...state };
  if (Array.isArray(copy.artifacts)) copy.artifacts = copy.artifacts.slice(-16);
  if (Array.isArray(copy.consultations)) copy.consultations = copy.consultations.slice(-16);
  if (copy.run && Array.isArray(copy.run.sessions)) {
    copy.run = { ...copy.run, sessions: copy.run.sessions.slice(-12) };
  }
  if (typeof copy.summary === 'string' && copy.summary.length > 2500) {
    copy.summary = `${copy.summary.slice(0, 2497)}...`;
  }
  const encoded = JSON.stringify(copy);
  if (Buffer.byteLength(encoded, 'utf8') <= 48 * 1024) return copy;
  if (Array.isArray(copy.artifacts)) {
    copy.artifacts = copy.artifacts.slice(-8).map((item) => ({ ...item, summary: String(item.summary ?? '').slice(0, 180) }));
  }
  if (Array.isArray(copy.consultations)) {
    copy.consultations = copy.consultations.slice(-6).map((c) => ({ ...c, answerSummary: String(c.answerSummary ?? '').slice(0, 160) }));
  }
  if (copy.run && Array.isArray(copy.run.sessions)) {
    copy.run = { ...copy.run, sessions: copy.run.sessions.slice(-6) };
  }
  return copy;
}

function normalizeCwdKeyPart(raw) {
  const trimmed = String(raw ?? '').trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const slashed = trimmed.replace(/\\/g, '/');
  return /^[A-Za-z]:/.test(slashed) ? slashed.toLowerCase() : slashed;
}

function canonicalProjectKey({ projectKey = '', cwd = '', workspaceId = '' } = {}) {
  const explicitKey = String(projectKey ?? '').trim();
  if (explicitKey) {
    if (explicitKey.startsWith('cwd:')) {
      const part = normalizeCwdKeyPart(explicitKey.slice(4));
      return part ? `cwd:${part}` : '';
    }
    return explicitKey;
  }
  const cwdPart = normalizeCwdKeyPart(cwd);
  if (cwdPart) return `cwd:${cwdPart}`;
  const ws = String(workspaceId ?? '').trim();
  if (ws) return `ws:${ws}`;
  return '';
}

export function createBoardExtension({ ctx, tools: injectedTools, service, taskBoard, roleRunner: injectedRunner, pollIntervalMs = 500, routeFallback = {}, wipFile } = {}) {
  let host = null;
  let unsubService = null;
  let unsubStatus = null;
  let unsubSettled = null;
  let unsubDeleted = null;
  let traceHandle = null;
  let approvalHandle = null;
  let projectionPromise = null;
  let sequence = 0;
  let drainingWip = false;

  const inflight = new Set();
  const activeRunsMeta = new Map(); // taskId -> { teamKey, teamRevisionId, projectKey, workspaceId, cwd }
  const stopRequested = new Set();
  const activeRunControls = new Map(); // taskId -> { controllers: Set<AbortController>, agents: Map<string, any> }
  const activeAgentsBySessionId = new Map();
  const sessionHandlers = new Map();
  const registeredGlobalTools = new Set();
  const globalToolDisposers = [];

  const isRealHostRuntime = typeof wipFile === 'string' || (!injectedRunner && Boolean(ctx?.fs || ctx?.storageDomain || ctx?.webServer));
  const resolvedWipFile = typeof wipFile === 'string'
    ? wipFile
    : isRealHostRuntime
      ? path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'team-studio-wip.json')
      : '';

  const loadWipState = () => {
    if (!resolvedWipFile) return { projectLimits: {} };
    try {
      const parsed = JSON.parse(readFileSync(resolvedWipFile, 'utf8'));
      const rawLimits = parsed?.projectLimits && typeof parsed.projectLimits === 'object' ? parsed.projectLimits : {};
      const clean = {};
      for (const [k, v] of Object.entries(rawLimits)) {
        const key = canonicalProjectKey({ projectKey: k });
        const limit = Number(v);
        if (key && Number.isFinite(limit) && limit >= 1) {
          clean[key] = Math.max(1, Math.min(32, Math.trunc(limit)));
        }
      }
      return { projectLimits: clean };
    } catch {
      return { projectLimits: {} };
    }
  };

  const wipState = loadWipState();
  const saveWipState = () => {
    if (!resolvedWipFile) return;
    try {
      mkdirSync(path.dirname(resolvedWipFile), { recursive: true });
      writeFileSync(resolvedWipFile, JSON.stringify({ projectLimits: wipState.projectLimits }, null, 2), 'utf8');
    } catch {
      // Ignore WIP state write failure so execution never breaks.
    }
  };

  function ensureGlobalTools() {
    const toolRegistry = injectedTools?.register ? injectedTools : ctx?.tools?.register ? ctx.tools : null;
    if (!toolRegistry) return;
    if (!registeredGlobalTools.has('card_verdict')) {
      try {
        const disposeVerdict = toolRegistry.register(
          {
            name: 'card_verdict',
            description: 'Record your verification verdict (accept or rework with reason) for the current card/stage.',
            parameters: {
              type: 'object',
              additionalProperties: false,
              required: ['decision'],
              properties: {
                cardId: { type: 'string', description: 'Optional task card id.' },
                decision: { type: 'string', enum: ['accept', 'rework'] },
                reason: { type: 'string', description: 'Concise justification for accept or rework.' },
              },
            },
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
            },
            execute: async (args, exec) => {
              const sid = String(exec?.agent?.session?.id ?? '');
              const entry = sessionHandlers.get(sid);
              if (!entry?.isLeadCheck) {
                return { ok: false, error: 'NOT_ACTIVE_LEAD_SESSION: card_verdict is only available to a card lead verification session' };
              }
              const decision = args?.decision === 'accept' ? 'accept' : args?.decision === 'rework' ? 'rework' : null;
              if (!decision) return { ok: false, error: 'DECISION_MUST_BE_ACCEPT_OR_REWORK' };
              const verdict = { decision, reason: String(args?.reason ?? '').slice(0, 500) };
              entry.onVerdict?.(verdict);
              return { ok: true, value: verdict };
            },
          },
          {
            when: (context) => {
              const sid = String(context?.agent?.session?.id ?? '');
              return Boolean(sessionHandlers.get(sid)?.isLeadCheck);
            },
          },
        );
        if (typeof disposeVerdict === 'function') globalToolDisposers.push(disposeVerdict);
        registeredGlobalTools.add('card_verdict');
      } catch (err) {
        if (String(err?.message ?? '').includes('already registered')) {
          registeredGlobalTools.add('card_verdict');
        } else {
          throw err;
        }
      }
    }
    if (!registeredGlobalTools.has('consult_teammate')) {
      try {
        const disposeConsult = toolRegistry.register(
          {
            name: 'consult_teammate',
            description: 'Ask a teammate role in the current card team a focused read-only question and receive their response.',
            parameters: {
              type: 'object',
              additionalProperties: false,
              required: ['targetRole', 'question'],
              properties: {
                targetRole: { type: 'string', description: 'Teammate role name to consult.' },
                question: { type: 'string', description: 'Focused question or verification request.' },
              },
            },
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
            },
            execute: async (args, exec) => {
              const sid = String(exec?.agent?.session?.id ?? '');
              const entry = sessionHandlers.get(sid);
              if (!entry?.handleConsult) {
                return { ok: false, error: 'NOT_ACTIVE_ROLE_SESSION: consult_teammate is only available to active card role sessions' };
              }
              return await entry.handleConsult(args);
            },
          },
          {
            when: (context) => {
              const sid = String(context?.agent?.session?.id ?? '');
              return Boolean(sessionHandlers.get(sid)?.handleConsult);
            },
          },
        );
        if (typeof disposeConsult === 'function') globalToolDisposers.push(disposeConsult);
        registeredGlobalTools.add('consult_teammate');
      } catch (err) {
        if (String(err?.message ?? '').includes('already registered')) {
          registeredGlobalTools.add('consult_teammate');
        } else {
          throw err;
        }
      }
    }
  }

  const boardApi = () => taskBoard ?? ctx?.get?.('taskBoard') ?? null;

  async function ensureProjections() {
    if (traceHandle && approvalHandle) return;
    if (!ctx?.sessionProjections?.register) return;
    if (!projectionPromise) {
      projectionPromise = (async () => {
        if (!traceHandle) {
          traceHandle = await ctx.sessionProjections.register({
            key: 'boardStudioTrace',
            stateVersion: 1,
            stateSchema: traceSchema,
            init: () => ({ lastText: '', done: false, error: null }),
            apply(state, event) {
              if (event.type === 'assistant/message') {
                const text = (event.data?.message?.content ?? [])
                  .filter((block) => block?.type === 'text')
                  .map((block) => block.text)
                  .join('');
                return { ...state, lastText: text.slice(-16000) };
              }
              if (event.type === 'turn/end') {
                const kind = event.data?.reason?.kind;
                return {
                  ...state,
                  done: true,
                  error:
                    kind && kind !== 'completed'
                      ? `${kind}: ${JSON.stringify(event.data?.reason?.error ?? '').slice(0, 300)}`
                      : null,
                };
              }
              return state;
            },
          });
        }
        if (!approvalHandle) {
          approvalHandle = await ctx.sessionProjections.register({
            key: 'boardStudioApproval',
            stateVersion: 2,
            stateSchema: waitSchema,
            init: () => ({ approval: null, pendingQuestion: null }),
            apply(state, event) {
              if (event.type === 'turn/start' || event.type === 'turn/end') {
                return { approval: null, pendingQuestion: null };
              }
              if (event.type === 'approval/asked') {
                return { ...state, approval: { tool: String(event.data?.tool ?? ''), reason: String(event.data?.reason ?? '') } };
              }
              if (event.type === 'approval/decided') return { ...state, approval: null };
              if (event.type === 'tool/call' && event.data?.name === 'ask_user_question') {
                return {
                  ...state,
                  pendingQuestion: {
                    callId: String(event.data?.callId ?? ''),
                    question: extractQuestionText(parseToolArgs(event.data?.arguments)),
                  },
                };
              }
              if (event.type === 'tool/result') {
                const resultCallId = String(event.data?.message?.toolCallId ?? event.data?.callId ?? '');
                if (state.pendingQuestion && (!state.pendingQuestion.callId || !resultCallId || state.pendingQuestion.callId === resultCallId)) {
                  return { ...state, pendingQuestion: null };
                }
              }
              return state;
            },
          });
        }
      })().catch(() => {
        projectionPromise = null;
      });
    }
    await projectionPromise;
  }

  function buildCatalogSnapshot() {
    const teamRevs = [];
    const teamEntries = service?.store?.table?.('teamRevisions')?.entries?.() ?? [];
    for (const [, rec] of teamEntries) {
      if (!rec?.id || !rec?.team) continue;
      teamRevs.push(rec);
    }
    teamRevs.sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0));

    const activeByTeam = {};
    const activeByProject = {};
    for (const meta of activeRunsMeta.values()) {
      if (meta?.teamKey) activeByTeam[meta.teamKey] = (activeByTeam[meta.teamKey] ?? 0) + 1;
      if (meta?.projectKey) activeByProject[meta.projectKey] = (activeByProject[meta.projectKey] ?? 0) + 1;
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
    const wfEntries = service?.store?.table?.('workflowRevisions')?.entries?.() ?? [];
    for (const [, rec] of wfEntries) {
      if (!rec?.id || !rec?.workflow || presetIdForDraftId(rec.draftId) || rec.draftId === 'builtin-self-test-flow') continue;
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

    return {
      apiVersion: 1,
      teams,
      pipelines: [...BUILTIN_PIPELINES, ...publishedPipelines],
      wip: {
        projectLimits: { ...wipState.projectLimits },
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
    return explicitProjectRoot(task, settings) || ctx?.workingDirectory?.defaultDirectory || '';
  }

  function resolveExecutionCwd(task, settings = {}, worktreeInfo = null) {
    if (worktreeInfo?.worktreePath) return worktreeInfo.worktreePath;
    return resolveProjectRoot(task, settings);
  }

  function resolveTeamRecord(teamRevisionId) {
    if (!teamRevisionId) return null;
    try {
      const rec = service?.store?.get?.('teamRevisions', teamRevisionId);
      if (rec?.team) return rec;
    } catch {
      // Check publishedTeamRevision fallback below.
    }
    try {
      return service?.publishedTeamRevision?.(teamRevisionId) ?? null;
    } catch {
      return null;
    }
  }

  function resolveTeamDefinition(teamRevisionId) {
    return resolveTeamRecord(teamRevisionId)?.team ?? null;
  }

  function resolveTeamIdentity(teamRevisionId, resolvedTeam = null) {
    const rec = resolveTeamRecord(teamRevisionId);
    const teamObj = rec?.team ?? resolvedTeam;
    const teamKey = String(rec?.draftId || teamRevisionId || '').trim();
    const rawLimit = Number(teamObj?.limits?.maxConcurrentTasks ?? 0);
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.trunc(rawLimit) : 0;
    return {
      teamKey,
      teamName: String(teamObj?.name ?? teamRevisionId ?? ''),
      limit,
    };
  }

  function resolveProjectIdentity(task, settings = {}) {
    const explicitCwd = explicitProjectRoot(task, settings);
    const workspaceId = String(task?.workspaceId ?? '').trim();
    const projectKey = canonicalProjectKey({
      cwd: explicitCwd || (!workspaceId ? ctx?.workingDirectory?.defaultDirectory ?? '' : ''),
      workspaceId,
    });
    return {
      projectKey,
      workspaceId,
      cwd: explicitCwd || ctx?.workingDirectory?.defaultDirectory || '',
    };
  }

  function getProjectWipLimit(projMeta) {
    const candidates = [
      projMeta?.cwd ? canonicalProjectKey({ cwd: projMeta.cwd }) : '',
      projMeta?.projectKey || '',
      projMeta?.workspaceId ? canonicalProjectKey({ workspaceId: projMeta.workspaceId }) : '',
    ].filter(Boolean);
    for (const key of candidates) {
      const val = Number(wipState.projectLimits[key] ?? 0);
      if (Number.isFinite(val) && val >= 1) return Math.trunc(val);
    }
    return 0;
  }

  function isWriteCapableTeam(teamObj) {
    return Boolean(teamObj && teamObj.policy?.mode && teamObj.policy.mode !== 'analysis');
  }

  function checkWipCapacity(task, settings = {}, resolvedTeam = null) {
    const teamObj = resolvedTeam ?? resolveTeamDefinition(settings.teamRevisionId);
    const teamMeta = resolveTeamIdentity(settings.teamRevisionId, teamObj);
    if (teamMeta.limit > 0 && teamMeta.teamKey) {
      let activeTeamCount = 0;
      for (const [activeTaskId, meta] of activeRunsMeta.entries()) {
        if (activeTaskId === task.id || !inflight.has(activeTaskId)) continue;
        if (meta?.teamKey === teamMeta.teamKey) activeTeamCount += 1;
      }
      if (activeTeamCount >= teamMeta.limit) {
        return {
          allowed: false,
          kind: 'team',
          active: activeTeamCount,
          limit: teamMeta.limit,
          reason: `Очередь WIP команды (${activeTeamCount}/${teamMeta.limit})`,
        };
      }
    }

    const projMeta = resolveProjectIdentity(task, settings);
    const projLimit = getProjectWipLimit(projMeta);
    if (projLimit > 0 && projMeta.projectKey) {
      let activeProjCount = 0;
      for (const [activeTaskId, meta] of activeRunsMeta.entries()) {
        if (activeTaskId === task.id || !inflight.has(activeTaskId)) continue;
        if (meta?.projectKey === projMeta.projectKey) activeProjCount += 1;
      }
      if (activeProjCount >= projLimit) {
        return {
          allowed: false,
          kind: 'project',
          active: activeProjCount,
          limit: projLimit,
          reason: `Очередь WIP проекта (${activeProjCount}/${projLimit})`,
        };
      }
    }

    if (isWriteCapableTeam(teamObj) && !settings?.git?.enabled) {
      const targetExecKey = normalizeCwdKeyPart(projMeta.cwd);
      if (targetExecKey) {
        for (const [activeTaskId, meta] of activeRunsMeta.entries()) {
          if (activeTaskId === task.id || !inflight.has(activeTaskId)) continue;
          if (meta?.isWriteTeam && meta?.executionCwdKey === targetExecKey) {
            return {
              allowed: false,
              kind: 'cwd_conflict',
              active: 1,
              limit: 1,
              reason: 'Очередь: рабочая папка занята другой пишущей карточкой (включите Git-ветку worktree для параллельной работы)',
            };
          }
        }
      }
    }

    return { allowed: true };
  }

  function resolvePipeline(pipelineId) {
    if (pipelineId) {
      const preset = getPipelinePreset(pipelineId);
      if (preset) return preset;
      try {
        const rec = service?.store?.get?.('workflowRevisions', pipelineId);
        if (rec?.workflow) {
          return {
            id: rec.id,
            name: rec.workflow.name,
            builtin: false,
            stages: extractStagesFromWorkflow(rec.workflow),
          };
        }
      } catch {
        // Fallback to preset:quick below.
      }
    }
    return getPipelinePreset('preset:quick');
  }

  async function writeStageArtifact(cwd, task, { seq, stage, roleName, round, content, summary, sessionId }) {
    const safeCard = safeSegment(task.id, 'card', 48);
    const safeStage = safeSegment(stage.id, 'stage', 32);
    const safeRole = safeSegment(roleName, 'role', 32);
    const fileName = `${String(seq).padStart(2, '0')}-${safeStage}-${safeRole}-r${round}.md`;
    const relativePath = `.dsh/cards/${safeCard}/${fileName}`;
    if (cwd) {
      const dir = path.join(cwd, '.dsh', 'cards', safeCard);
      const fullPath = path.join(dir, fileName);
      const header = [
        `# ${task.title || task.id}`,
        `- Карточка: ${task.id}`,
        `- Этап: ${stage.title} (${stage.id})`,
        `- Роль: ${roleName}`,
        ...(sessionId ? [`- Сессия: ${sessionId}`] : []),
        `- Раунд: ${round}`,
        `- Время: ${new Date().toISOString()}`,
        '',
        '---',
        '',
      ].join('\n');
      try {
        await ensureGitInfoExclude(cwd, ['.dsh/']).catch(() => {});
        await mkdir(dir, { recursive: true });
        await writeFile(fullPath, `${header}${String(content ?? '')}\n`, 'utf8');
      } catch {
        // Keep card execution resilient if directory is read-only.
      }
    }
    const cleanSummary = String(summary || content || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 400);
    return {
      stageId: stage.id,
      stageTitle: stage.title,
      role: roleName,
      round,
      ...(sessionId ? { sessionId: String(sessionId) } : {}),
      summary: cleanSummary,
      relativePath,
      completedAt: Date.now(),
    };
  }

  async function loadProjectMemory(cwd, allTasks, currentTask, memoryMode) {
    if (memoryMode === 'off') return '';
    const chunks = [];
    if (cwd) {
      try {
        const memPath = path.join(cwd, '.dsh', 'PROJECT_MEMORY.md');
        const raw = await readFile(memPath, 'utf8');
        if (raw.trim()) {
          chunks.push(`Память проекта (.dsh/PROJECT_MEMORY.md):\n${raw.trim().slice(-2400)}`);
        }
      } catch {
        // File does not exist yet — fallback to completed cards on board.
      }
    }
    if (chunks.length === 0) {
      const done = (allTasks ?? [])
        .filter((card) => card.id !== currentTask.id && card.workspaceId === currentTask.workspaceId && card.status === 'done')
        .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
        .slice(0, 5);
      if (done.length > 0) {
        const lines = done.map((card) => {
          const ext = card.integrations?.[EXTENSION_ID] ?? {};
          const text = String(ext.summary || card.description || '').replace(/\s+/g, ' ').trim().slice(0, 220);
          return `- ${card.title}: ${text}`;
        });
        chunks.push(`Недавно завершённые задачи этого проекта:\n${lines.join('\n')}`);
      }
    }
    return chunks.join('\n\n').slice(0, 2800);
  }

  async function appendProjectMemory(cwd, task, summaryText, memoryMode) {
    if (!cwd || memoryMode === 'off') return;
    const trimmed = String(summaryText ?? '').trim();
    if (!trimmed) return;
    try {
      await ensureGitInfoExclude(cwd, ['.dsh/']).catch(() => {});
      const dir = path.join(cwd, '.dsh');
      await mkdir(dir, { recursive: true });
      const memPath = path.join(dir, 'PROJECT_MEMORY.md');
      const entry = `\n## ${new Date().toISOString().slice(0, 10)} — ${task.title || task.id} (${task.id})\n${trimmed.slice(0, 1200)}\n`;
      await appendFile(memPath, entry, 'utf8');
    } catch {
      // Ignore memory write failure so settlement to done still succeeds.
    }
  }

  function registerControl(taskId, controller, agent, sessionId) {
    let bucket = activeRunControls.get(taskId);
    if (!bucket) {
      bucket = { controllers: new Set(), agents: new Map() };
      activeRunControls.set(taskId, bucket);
    }
    if (controller) bucket.controllers.add(controller);
    if (sessionId && agent) {
      bucket.agents.set(sessionId, agent);
      activeAgentsBySessionId.set(sessionId, agent);
    }
    return () => {
      if (controller) bucket.controllers.delete(controller);
      if (sessionId) {
        bucket.agents.delete(sessionId);
        activeAgentsBySessionId.delete(sessionId);
      }
      if (bucket.controllers.size === 0 && bucket.agents.size === 0) {
        activeRunControls.delete(taskId);
      }
    };
  }

  function writeIntegration(taskId, patch) {
    if (!host?.integration) return null;
    const current = host.integration.read(taskId) ?? {};
    const next = boundedState({ ...current, ...patch });
    return host.integration.write(taskId, next);
  }

  async function defaultRoleRunner({
    task,
    cwd,
    worktreeInfo = null,
    team,
    role,
    stage,
    prompt,
    limits = {},
    depth = 0,
    isLeadCheck = false,
    spentBefore = 0,
    shouldStop,
    onSessionStart,
    onWaitingChange,
    onConsult,
    onVerdict,
  }) {
    ensureGlobalTools();
    await ensureProjections();
    if (!ctx?.agents?.create) {
      throw new Error('ctx.agents.create is unavailable in this host context');
    }
    const safeCard = safeSegment(task.id, 'card', 32);
    const safeStage = safeSegment(stage?.id, 'stage', 20);
    const safeRole = safeSegment(role?.name, 'role', 20);
    const sessionId = `card-${safeCard}-${safeStage}-${safeRole}-${randomUUID().slice(0, 6)}`.slice(0, 96);
    const controller = new AbortController();
    const maxOutputCap = Number.isSafeInteger(limits.maxTokens) && limits.maxTokens > 0 ? limits.maxTokens : 8192;
    const allowedTools = toolSetFor(role, stage, team?.policy?.mode, {
      depth,
      isLeadCheck,
      hasRoles: (team?.roles?.length ?? 0) > 0,
    });
    const maxConsults = Math.max(1, Math.min(Number(limits.maxMessages) || 4, 4));
    let consultCount = 0;

    const canConsult = depth === 0 && (team?.roles?.length ?? 0) > 0;
    const handleConsult = canConsult
      ? async (args) => {
          if (consultCount >= maxConsults) {
            return { ok: false, error: `Consult limit reached (${maxConsults} per stage)` };
          }
          const targetName = resolveRoleForStage(args?.targetRole, team);
          const targetDef =
            team.roles.find((r) => r.name === targetName) ??
            (team.coordinator?.name === targetName ? team.coordinator : null);
          if (!targetDef) {
            return { ok: false, error: `Unknown teammate role: ${String(args?.targetRole ?? '')}` };
          }
          consultCount += 1;
          const question = String(args?.question ?? '').trim().slice(0, 2000);
          const consultGitNote = formatGitPromptSection(worktreeInfo, { readOnly: true });
          const reply = await defaultRoleRunner({
            task,
            cwd,
            worktreeInfo,
            team,
            role: targetDef,
            stage: { ...stage, id: `${stage.id}-consult`, readOnly: true },
            prompt: [
              `Коллега с ролью «${role.name}» обращается к тебе за консультацией по задаче «${task.title}».`,
              consultGitNote || '',
              `Вопрос:\n${question}`,
              'Ответь кратко и по существу (доступен только режим чтения).',
            ].filter(Boolean).join('\n\n'),
            limits,
            depth: 1,
            isLeadCheck: false,
            spentBefore,
            shouldStop,
          });
          const record = {
            fromRole: role.name,
            toRole: targetDef.name,
            stageId: stage.id,
            question: question.slice(0, 400),
            answerSummary: String(reply.text ?? '').slice(0, 500),
            at: Date.now(),
          };
          onConsult?.(record);
          return { ok: true, role: targetDef.name, answer: reply.text, usedTokens: reply.usedTokens ?? 0 };
        }
      : null;

    const handlerEntry = {
      isLeadCheck: Boolean(isLeadCheck),
      onVerdict,
      handleConsult,
    };
    sessionHandlers.set(sessionId, handlerEntry);

    let releaseControl = registerControl(task.id, controller, null, null);
    let session = null;
    let agent = null;
    let actualSessionId = sessionId;
    try {
      const fallbackRoute = routeFallback && role?.provider ? routeFallback[role.provider] : null;
      const effectiveProvider = fallbackRoute?.provider || role.provider;
      const effectiveModel = fallbackRoute?.model || role.model;
      const canSwitchWorkingDir = typeof ctx?.workingDirectory?.set === 'function';
      const baseExecCwd = worktreeInfo?.worktreePath || cwd || ctx?.workingDirectory?.defaultDirectory || process.cwd();
      const initialSessionCwd =
        worktreeInfo?.worktreePath && worktreeInfo.inRepoPool !== false && canSwitchWorkingDir
          ? worktreeInfo.repoRoot
          : baseExecCwd;
      const created = await ctx.agents.create({
        sessionId,
        agentOptions: {
          provider: effectiveProvider,
          model: effectiveModel,
          ...(role.reasoningEffort ? { reasoningEffort: role.reasoningEffort } : {}),
          maxTokens: maxOutputCap,
        },
        meta: { cwd: initialSessionCwd, agentPreset: 'standard' },
        signal: controller.signal,
        setup: async (agentCtx) => {
          await ctx.agentPresets?.mount?.(agentCtx, 'standard');
          if (isLeadCheck && !registeredGlobalTools.has('card_verdict')) {
            agentCtx.tools.register({
              name: 'card_verdict',
              description: 'Record your verification verdict (accept or rework with reason) for the current card/stage.',
              parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['decision'],
                properties: {
                  cardId: { type: 'string', description: 'Optional task card id.' },
                  decision: { type: 'string', enum: ['accept', 'rework'] },
                  reason: { type: 'string', description: 'Concise justification for accept or rework.' },
                },
              },
              output: {
                schema: { type: 'object', additionalProperties: true },
                render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
              },
              execute: async (args) => {
                const decision = args?.decision === 'accept' ? 'accept' : args?.decision === 'rework' ? 'rework' : null;
                if (!decision) return { ok: false, error: 'DECISION_MUST_BE_ACCEPT_OR_REWORK' };
                const verdict = { decision, reason: String(args?.reason ?? '').slice(0, 500) };
                onVerdict?.(verdict);
                return { ok: true, value: verdict };
              },
            });
          }
          if (canConsult && !registeredGlobalTools.has('consult_teammate')) {
            agentCtx.tools.register({
              name: 'consult_teammate',
              description: `Ask a teammate role (${team.roles.map((r) => r.name).join(', ')}) a focused read-only question and receive their response.`,
              parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['targetRole', 'question'],
                properties: {
                  targetRole: { type: 'string', description: 'Teammate role name to consult.' },
                  question: { type: 'string', description: 'Focused question or verification request.' },
                },
              },
              output: {
                schema: { type: 'object', additionalProperties: true },
                render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
              },
              execute: async (args) => handleConsult(args),
            });
          }
          let effectiveAllow = [...allowedTools];
          try {
            const restrictable = agentCtx.tools.view?.(agentCtx.agent)?.restrictableNames;
            if (restrictable instanceof Set) {
              effectiveAllow = effectiveAllow.filter((name) => restrictable.has(name));
            }
          } catch {
            // Fall through to restrict() error recovery below.
          }
          try {
            agentCtx.tools.restrict({ allow: effectiveAllow });
          } catch (err) {
            const msg = String(err?.message ?? '');
            if (!msg.includes('unknown global tool')) throw err;
            const badNames = new Set([...msg.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
            const retryAllow = effectiveAllow.filter((name) => !badNames.has(name));
            agentCtx.tools.restrict({ allow: retryAllow });
          }
        },
      });

      agent = created?.agent ?? created;
      session = agent?.session;
      actualSessionId = session?.id ?? sessionId;
      try {
        const wsRootCwd = worktreeInfo?.repoRoot || cwd || ctx?.workingDirectory?.defaultDirectory || process.cwd();
        const registry = ctx?.get?.('workspaceRegistry');
        if (typeof registry?.create === 'function' && wsRootCwd) {
          const ws = await registry.create(wsRootCwd, path.basename(wsRootCwd) || 'project');
          if (!worktreeInfo?.worktreePath || initialSessionCwd === wsRootCwd) {
            await ws?.attachSession?.(actualSessionId);
          }
        }
        const titleSvc = ctx?.get?.('sessionTitle');
        const cleanTask = String(task?.title ?? task?.id ?? 'Задача').replace(/\s+/g, ' ').trim().slice(0, 80);
        const cleanRole = String(role?.title ?? role?.name ?? 'role').replace(/\s+/g, ' ').trim().slice(0, 32);
        const branchSuffix = worktreeInfo?.branch ? ` [${worktreeInfo.branch}]` : '';
        titleSvc?.rename?.(session, `📋 ${cleanTask} · ${cleanRole}${branchSuffix}`);
      } catch {
        // Workspace attach / session title is best-effort for live hosts.
      }
      if (worktreeInfo?.worktreePath) {
        await enterSessionWorktree({ ctx, agent, worktreeInfo, signal: controller.signal });
      }
      sessionHandlers.set(actualSessionId, handlerEntry);
      releaseControl();
      releaseControl = registerControl(task.id, controller, agent, actualSessionId);
      onSessionStart?.(actualSessionId);

      agent.followup({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      });

      const hasWrite = !stage?.readOnly && team?.policy?.mode !== 'analysis' && (role?.tools ?? []).some((t) => WRITE_CAPABLE_TOOLS.has(t));
      const baseSeconds = Number(limits.timeoutSeconds) || 0;
      const timeoutMs = (baseSeconds > 0 && baseSeconds < 60 ? baseSeconds : Math.max(baseSeconds, hasWrite ? 1800 : 900)) * 1000;
      const maxWallMs = timeoutMs < 60_000 ? timeoutMs * 2 : Math.max(timeoutMs * 4, 7_200_000);
      let activeElapsedMs = 0;
      let totalWallMs = 0;
      let lastTick = Date.now();
      let lastWaitingKey = '';
      let lastWaitingObj = null;
      let lastProgressKey = '';

      while (true) {
        const now = Date.now();
        const state = traceHandle?.stateOf?.(session);
        if (state?.done) {
          if (state.error) throw new Error(`${role.name}: ${state.error}`);
          if (lastWaitingKey !== '') onWaitingChange?.(null);
          return {
            text: String(state.lastText ?? '').trim(),
            usedTokens: spendOf(ctx, session),
            sessionId: actualSessionId,
          };
        }
        if (shouldStop?.() || controller.signal.aborted) {
          agent?.cancel?.({ kind: 'user' });
          controller.abort();
          return {
            text: '[остановлено пользователем]',
            usedTokens: spendOf(ctx, session),
            sessionId: actualSessionId,
            stopped: true,
          };
        }

        const currentWaiting = waitingStateOf(ctx, approvalHandle, session);
        const nextWaitingKey = currentWaiting ? JSON.stringify(currentWaiting) : '';
        if (nextWaitingKey !== lastWaitingKey) {
          lastWaitingKey = nextWaitingKey;
          lastWaitingObj = currentWaiting;
          onWaitingChange?.(currentWaiting);
        }
        const progressKey = `${(state?.lastText ?? '').length}:${spendOf(ctx, session)}`;
        if (lastProgressKey && progressKey !== lastProgressKey) {
          activeElapsedMs = 0;
        }
        lastProgressKey = progressKey;
        if (lastWaitingObj === null) {
          const delta = now - lastTick;
          activeElapsedMs += delta;
          totalWallMs += delta;
        }
        lastTick = now;

        if (Number.isSafeInteger(limits.maxTotalTokens) && limits.maxTotalTokens > 0) {
          const liveSpend = spentBefore + spendOf(ctx, session);
          if (liveSpend > limits.maxTotalTokens) {
            agent?.cancel?.({ kind: 'user' });
            controller.abort();
            return {
              text: `[превышен общий бюджет токенов команды: ${liveSpend} > ${limits.maxTotalTokens}]`,
              usedTokens: spendOf(ctx, session),
              sessionId: actualSessionId,
              budgetExceeded: true,
            };
          }
        }

        if (activeElapsedMs >= timeoutMs || totalWallMs >= maxWallMs) {
          agent?.cancel?.({ kind: 'user' });
          controller.abort();
          const limitSec = Math.round((totalWallMs >= maxWallMs ? maxWallMs : timeoutMs) / 1000);
          return {
            text: `[роль не завершилась за ${limitSec}с]`,
            usedTokens: spendOf(ctx, session),
            sessionId: actualSessionId,
            timedOut: true,
          };
        }

        await sleep(pollIntervalMs);
      }
    } finally {
      sessionHandlers.delete(sessionId);
      if (actualSessionId) sessionHandlers.delete(actualSessionId);
      releaseControl();
    }
  }

  const runRole = injectedRunner ?? defaultRoleRunner;

  async function settleTaskOutcome(taskId, result, summary) {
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
        // Fall through to host.tasks.setStatus when a mock board doesn't implement apply().
      }
    }
    await host.tasks.setStatus(taskId, result === 'succeeded' ? 'done' : 'failed', EXTENSION_ID);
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

  function checkStop(taskId) {
    return stopRequested.has(taskId);
  }

  function parseVerdict(text) {
    const match = /VERDICT:\s*(\{[^\n]*\})/.exec(String(text ?? ''));
    if (!match) return null;
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed && (parsed.decision === 'accept' || parsed.decision === 'rework')) {
        return {
          decision: parsed.decision,
          reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 500) : '',
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  function extractTaggedJson(text, tag) {
    const raw = String(text ?? '');
    const idx = raw.indexOf(`${tag}:`);
    if (idx < 0) return null;
    const braceStart = raw.indexOf('{', idx + tag.length + 1);
    if (braceStart < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = braceStart; i < raw.length; i += 1) {
      const ch = raw[i];
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(raw.slice(braceStart, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  async function runOrchestratorPlan({ task, cwd, worktreeInfo = null, team, stages, settings, memoryBlock, totalUsedTokens, onSessionStart, onWaitingChange }) {
    const coordinator = {
      ...(team.coordinator ?? { name: 'lead' }),
      name: team.coordinator?.name || 'lead',
    };
    const criteria = String(settings?.criteria ?? '').trim();
    const stageSummary = stages.map((st, idx) => `- #${idx + 1} id="${st.id}" (${st.title}), роль: ${st.role}, readOnly=${Boolean(st.readOnly)}`).join('\n');
    const gitSection = formatGitPromptSection(worktreeInfo, { readOnly: true });
    const prompt = [
      coordinator.prompt || 'Ты активный координатор (тимлид-оркестратор) команды.',
      'Твоя первая задача перед стартом этапов — быстро изучить задачу и релевантные файлы (только чтение), декомпозировать работу и сформулировать адресные задания для ролей.',
      `Задача карточки: ${task.title}`,
      task.description ? `Описание:\n${task.description}` : '',
      criteria ? `Критерии приёмки:\n${criteria}` : '',
      gitSection || '',
      `Этапы конвейера:\n${stageSummary}`,
      memoryBlock ? `\n${memoryBlock}` : '',
      'В конце ответа ОБЯЗАТЕЛЬНО добавь строку JSON строго формата (можно пропустить заведомо лишние этапы в skipStageIds, но хотя бы один этап должен остаться):',
      'ORCHESTRATOR_PLAN: {"brief":"краткий общий план","roleDirectives":{"<stageId_или_роль>":"конкретное указание"},"skipStageIds":[]}',
    ]
      .filter(Boolean)
      .join('\n\n');

    const res = await runRole({
      task,
      cwd,
      worktreeInfo,
      team,
      role: coordinator,
      stage: { id: 'lead-plan', title: 'План координатора', readOnly: true },
      prompt,
      limits: team.limits ?? {},
      depth: 0,
      isLeadCheck: false,
      spentBefore: totalUsedTokens,
      shouldStop: () => checkStop(task.id),
      onSessionStart,
      onWaitingChange,
    });

    const parsed = extractTaggedJson(res.text, 'ORCHESTRATOR_PLAN');
    const brief = String(parsed?.brief ?? res.text ?? '').trim().slice(0, 2400);
    const roleDirectives = {};
    if (parsed?.roleDirectives && typeof parsed.roleDirectives === 'object' && !Array.isArray(parsed.roleDirectives)) {
      for (const [k, v] of Object.entries(parsed.roleDirectives)) {
        if (typeof v === 'string' && v.trim()) {
          roleDirectives[String(k)] = v.trim().slice(0, 2000);
        }
      }
    }
    const rawSkips = Array.isArray(parsed?.skipStageIds) ? parsed.skipStageIds.map((id) => String(id).trim()).filter(Boolean) : [];
    const validStageIds = stages.map((s) => s.id);
    const allowedSkips = new Set(rawSkips.filter((id) => validStageIds.includes(id)));
    if (allowedSkips.size >= stages.length) {
      allowedSkips.clear();
    }
    return {
      brief,
      roleDirectives,
      skipStageIds: allowedSkips,
      text: String(res.text ?? ''),
      usedTokens: Number(res.usedTokens ?? 0),
      stopped: Boolean(res.stopped),
      sessionId: res.sessionId ?? null,
    };
  }

  async function runLeadGate({ task, cwd, worktreeInfo = null, team, stage, settings, stageOutput, memoryBlock, totalUsedTokens, verdictSlot, isSynthesis = false, onSessionStart, onWaitingChange }) {
    const coordinator = {
      ...(team.coordinator ?? { name: 'lead' }),
      name: team.coordinator?.name || 'lead',
    };
    const criteria = String(settings?.criteria ?? '').trim();
    const canRunTests = team?.policy?.mode === 'trusted-exec' && Array.isArray(coordinator.tools) && coordinator.tools.includes('pwsh');
    const gitSection = formatGitPromptSection(worktreeInfo, { readOnly: !canRunTests });
    const prompt = [
      coordinator.prompt || 'Ты тимлид команды.',
      `Задача карточки: ${task.title}`,
      task.description ? `Описание:\n${task.description}` : '',
      criteria ? `Критерии приёмки:\n${criteria}` : 'Отдельные критерии приёмки не заданы — проверь полноту и доказательность результата.',
      gitSection || '',
      isSynthesis
        ? 'Финальный синтез и приёмка работы всей команды: объедини ключевые результаты всех этапов в краткое структурированное резюме (что сделано, какие файлы затронуты, что проверено), сравни с критериями приёмки и вынеси вердикт.'
        : stage
          ? `Проверяется этап «${stage.title}».`
          : 'Финальная проверка результата всей команды перед завершением карточки.',
      `Результат этапа / команды:\n${stageOutput}`,
      memoryBlock ? `\n${memoryBlock}` : '',
      'Вызови инструмент `card_verdict` с decision="accept" или decision="rework" и кратким reason. Если инструмент недоступен, заверши ответ строкой `VERDICT: {"decision":"accept"|"rework","reason":"..."}`.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const res = await runRole({
      task,
      cwd,
      worktreeInfo,
      team,
      role: coordinator,
      stage: {
        id: isSynthesis ? 'lead-synthesis' : stage ? `${stage.id}-gate` : 'final-gate',
        title: isSynthesis ? 'Синтез и проверка координатором' : 'Проверка тимлидом',
        readOnly: !canRunTests,
      },
      prompt,
      limits: team.limits ?? {},
      depth: 0,
      isLeadCheck: true,
      spentBefore: totalUsedTokens,
      shouldStop: () => checkStop(task.id),
      onSessionStart,
      onWaitingChange,
      onVerdict: (verdict) => {
        verdictSlot.current = verdict;
      },
    });
    const parsed = verdictSlot.current ?? res.verdict ?? parseVerdict(res.text);
    const verdict = parsed ?? {
      decision: 'rework',
      reason: 'Тимлид не зафиксировал явный вердикт accept/rework.',
    };
    return { verdict, text: res.text ?? '', usedTokens: Number(res.usedTokens ?? 0), stopped: Boolean(res.stopped), sessionId: res.sessionId ?? null };
  }

  async function executeCardPipeline(taskId, { startStageIndex = 0, reworkRound: initialRound = 0, reworkFeedback: initialFeedback = '', userNote = '' } = {}) {
    if (!host) return;
    if (inflight.has(taskId)) return;
    inflight.add(taskId);
    stopRequested.delete(taskId);

    const task = host.tasks.get(taskId);
    if (!task) {
      inflight.delete(taskId);
      return;
    }

    const settings = host.integration.read(taskId) ?? {};
    const team = resolveTeamDefinition(settings.teamRevisionId);
    if (!team) {
      inflight.delete(taskId);
      writeIntegration(taskId, {
        run: { active: false, phase: 'failed', error: 'Команда не найдена или не выбрана.' },
      });
      return;
    }

    const teamMeta = resolveTeamIdentity(settings.teamRevisionId, team);
    const projMeta = resolveProjectIdentity(task, settings);
    const projectRoot = resolveProjectRoot(task, settings);
    let worktreeInfo = settings.git?.enabled && settings.run?.git && !settings.run.git.worktreeRemoved
      ? { ...settings.run.git }
      : null;
    let executionCwd = resolveExecutionCwd(task, settings, worktreeInfo);
    activeRunsMeta.set(taskId, {
      teamKey: teamMeta.teamKey,
      teamRevisionId: settings.teamRevisionId,
      projectKey: projMeta.projectKey,
      workspaceId: projMeta.workspaceId,
      cwd: projMeta.cwd,
      isWriteTeam: isWriteCapableTeam(team),
      executionCwd,
      executionCwdKey: settings.git?.enabled ? `${normalizeCwdKeyPart(projMeta.cwd)}::wt:${taskId}` : normalizeCwdKeyPart(executionCwd),
    });
    publishCatalog();

    const pipeline = resolvePipeline(settings.pipelineId);
    const stages = normalizeStages(pipeline?.stages);
    const coordinatorMode = team.coordinatorMode ?? 'gatekeeper';
    const allTasks = host.tasks.list();
    const memoryMode = settings.memoryMode === 'off' ? 'off' : 'inject';
    const memoryBlock = await loadProjectMemory(projectRoot, allTasks, task, memoryMode);
    const maxReworkRounds = Number.isInteger(settings.maxReworkRounds) ? Math.max(0, Math.min(settings.maxReworkRounds, 5)) : 2;
    const artifacts = Array.isArray(settings.run?.artifacts) && startStageIndex > 0 ? [...settings.run.artifacts] : [];
    const consultations = Array.isArray(settings.run?.consultations) && startStageIndex > 0 ? [...settings.run.consultations] : [];
    const sessions = Array.isArray(settings.run?.sessions) && startStageIndex > 0 ? [...settings.run.sessions] : [];
    const stageOutputs = {};

    let artifactSeq = artifacts.length;
    let totalUsedTokens = Number(settings.run?.totalUsedTokens ?? 0);
    let reworkRound = initialRound;
    let reworkFeedback = initialFeedback;
    let lastStageText = '';
    let lastStageVerdict = null;
    let lastStageIndexVerdict = -1;
    let orchestratorPlan = null;
    let lastSessionId = String(settings.run?.lastSessionId ?? '');
    let lastSessionRole = String(settings.run?.lastSessionRole ?? '');
    let chainedRework = false;

    const persistRun = (runPatch, extra = {}) => {
      if (!host?.integration) return;
      const currentRun = host.integration.read(taskId)?.run ?? {};
      writeIntegration(taskId, {
        ...extra,
        run: {
          ...currentRun,
          pipelineId: pipeline.id,
          pipelineName: pipeline.name,
          stageCount: stages.length,
          reworkRound,
          maxReworkRounds,
          totalUsedTokens,
          artifacts: artifacts.slice(-16),
          consultations: consultations.slice(-16),
          sessions: sessions.slice(-12),
          ...(lastSessionId ? { lastSessionId } : {}),
          ...(lastSessionRole ? { lastSessionRole } : {}),
          ...(worktreeInfo ? { git: worktreeInfo } : {}),
          updatedAt: Date.now(),
          ...runPatch,
        },
      });
    };

    const finalizeWorktreeIfActive = async ({ cleanup = false } = {}) => {
      if (!worktreeInfo?.worktreePath || !worktreeInfo?.repoRoot) return null;
      const finalized = await finalizeCardWorktree({
        repoRoot: worktreeInfo.repoRoot,
        worktreePath: worktreeInfo.worktreePath,
        baseRef: worktreeInfo.baseRef || settings.git?.baseRef || '',
        baseSha: worktreeInfo.baseSha || '',
        branch: worktreeInfo.branch || settings.git?.branch || '',
        cardId: task.id,
        title: task.title,
        autoCommit: settings.git?.autoCommit !== false,
      });
      if (finalized) {
        worktreeInfo = { ...worktreeInfo, ...finalized };
      }
      if (cleanup && settings.git?.cleanupOnDone !== false && (worktreeInfo.uncommittedCount ?? 0) === 0) {
        const rmRes = await removeCardWorktree({
          repoRoot: worktreeInfo.repoRoot,
          worktreePath: worktreeInfo.worktreePath,
          force: false,
        });
        if (rmRes.removed) {
          worktreeInfo = { ...worktreeInfo, worktreeRemoved: true };
        }
      }
      return worktreeInfo;
    };

    const recordSession = (sessionId, stageObj, roleName, { persist = true } = {}) => {
      if (!sessionId) return;
      const sid = String(sessionId);
      const roleStr = String(roleName ?? '');
      lastSessionId = sid;
      lastSessionRole = roleStr;
      const entry = {
        stageId: String(stageObj?.id ?? ''),
        stageTitle: String(stageObj?.title ?? ''),
        role: roleStr,
        sessionId: sid,
        at: Date.now(),
      };
      const existingIdx = sessions.findIndex((s) => s.sessionId === sid);
      if (existingIdx >= 0) sessions[existingIdx] = entry;
      else sessions.push(entry);
      if (persist) {
        persistRun({
          activeRole: roleStr,
          activeSessionId: sid,
          lastSessionId: sid,
          lastSessionRole: roleStr,
        });
      }
    };

    const handleWaitingChange = (basePhase, waitingInfo) => {
      if (!waitingInfo) {
        persistRun({ phase: basePhase, waitingDetail: null });
        return;
      }
      if (typeof waitingInfo === 'string') {
        persistRun({ phase: waitingInfo, waitingDetail: { phase: waitingInfo } });
        return;
      }
      const nextPhase = waitingInfo.phase || basePhase;
      persistRun({
        phase: nextPhase,
        waitingDetail: {
          phase: nextPhase,
          ...(waitingInfo.tool ? { tool: String(waitingInfo.tool).slice(0, 80) } : {}),
          ...(waitingInfo.reason ? { reason: String(waitingInfo.reason).slice(0, 240) } : {}),
          ...(waitingInfo.question ? { question: String(waitingInfo.question).slice(0, 240) } : {}),
        },
      });
    };

    try {
      if (task.status !== 'running') {
        await host.tasks.setStatus(taskId, 'running', EXTENSION_ID);
      }

      if (settings.git?.enabled) {
        const priorGit = settings.run?.git ?? null;
        worktreeInfo = await ensureCardWorktree({
          repoRoot: settings.git.repoRoot || projectRoot,
          baseRef: settings.git.baseRef || '',
          branch: priorGit?.branch || settings.git.branch || '',
          cardId: task.id,
          title: task.title,
          worktreeBaseDir: settings.git.worktreeBaseDir || '',
          existingWorktreePath: priorGit && !priorGit.worktreeRemoved ? priorGit.worktreePath : '',
          existingBaseSha: priorGit?.baseSha || '',
        });
        executionCwd = worktreeInfo.worktreePath;
        activeRunsMeta.set(taskId, {
          ...activeRunsMeta.get(taskId),
          executionCwd,
          executionCwdKey: normalizeCwdKeyPart(executionCwd),
        });
      }

      persistRun({
        active: true,
        phase: 'running',
        stageIndex: startStageIndex,
        stageId: stages[startStageIndex]?.id ?? '',
        stageTitle: stages[startStageIndex]?.title ?? '',
        activeRole: '',
        activeSessionId: '',
        waitingDetail: null,
        wipReason: null,
        wipKind: null,
        queuedAt: null,
        reviewPending: false,
        blockedBy: [],
        error: null,
        ...(worktreeInfo ? { git: worktreeInfo } : {}),
      });

      if (coordinatorMode === 'orchestrator' && startStageIndex === 0 && initialRound === 0) {
        const planStage = { id: 'lead-plan', title: 'План координатора' };
        const coordRoleName = team.coordinator?.name || 'lead';
        persistRun({ active: true, phase: 'lead_plan', activeRole: coordRoleName, activeSessionId: '', waitingDetail: null });
        const planRes = await runOrchestratorPlan({
          task,
          cwd: executionCwd,
          worktreeInfo,
          team,
          stages,
          settings,
          memoryBlock,
          totalUsedTokens,
          onSessionStart: (sid) => recordSession(sid, planStage, coordRoleName),
          onWaitingChange: (w) => handleWaitingChange('lead_plan', w),
        });
        totalUsedTokens += planRes.usedTokens;
        if (planRes.sessionId) recordSession(planRes.sessionId, planStage, coordRoleName, { persist: false });
        if (planRes.stopped || checkStop(taskId)) {
          await settleTaskOutcome(taskId, 'failed', 'Остановлено пользователем.');
          persistRun({ active: false, phase: 'stopped', activeRole: '', activeSessionId: '', waitingDetail: null, reviewPending: false });
          return;
        }
        orchestratorPlan = planRes;
        artifactSeq += 1;
        artifacts.push(
          await writeStageArtifact(projectRoot, task, {
            seq: artifactSeq,
            stage: planStage,
            roleName: coordRoleName,
            round: reworkRound + 1,
            sessionId: planRes.sessionId,
            content: planRes.text || planRes.brief,
            summary: planRes.brief,
          }),
        );
      }

      let stageIndex = Math.max(0, Math.min(startStageIndex, stages.length - 1));
      let stageSteps = 0;
      const maxStageSteps = stages.length * (maxReworkRounds + 2) + 4;

      while (stageIndex < stages.length) {
        if (checkStop(taskId)) {
          await settleTaskOutcome(taskId, 'failed', 'Остановлено пользователем.');
          persistRun({ active: false, phase: 'stopped', activeRole: '', activeSessionId: '', waitingDetail: null, reviewPending: false });
          return;
        }
        stageSteps += 1;
        if (stageSteps > maxStageSteps) {
          throw new Error('Превышен лимит переходов между этапами конвейера.');
        }

        // CRITICAL FIX: always reset per-stage lead verdict on every iteration
        // so an earlier stage's verdict never leaks into subsequent stages.
        let stageGateVerdict = null;

        const stage = stages[stageIndex];
        if (reworkRound === 0 && orchestratorPlan?.skipStageIds?.has?.(stage.id)) {
          stageIndex += 1;
          continue;
        }
        const shouldRun = evaluateStageWhen(stage.when, {
          round: reworkRound + 1,
          previousOutput: lastStageText,
        });

        if (!shouldRun) {
          stageIndex += 1;
          continue;
        }

        const roleNames = resolveRolesForStage(stage, team, settings.stageRoles ?? {});
        const criteria = String(settings.criteria ?? '').trim();
        const effVis = stage.criteriaVisibility === 'inherit' ? (settings.criteriaVisibility || 'lead_only') : stage.criteriaVisibility;
        const showCriteria = effVis === 'all' && criteria !== '';

        persistRun({
          active: true,
          phase: 'running',
          stageIndex,
          stageId: stage.id,
          stageTitle: stage.title,
          activeRole: roleNames.join(', '),
          activeSessionId: '',
          waitingDetail: null,
        });

        const buildRolePrompt = (roleDef) => {
          const priorSummary = Object.entries(stageOutputs)
            .map(([id, text]) => `### ${id}\n${text.slice(0, 2500)}`)
            .join('\n\n');
          const directive =
            orchestratorPlan?.roleDirectives?.[stage.id] ??
            orchestratorPlan?.roleDirectives?.[roleDef.name] ??
            '';
          const gitSection = formatGitPromptSection(worktreeInfo, {
            readOnly: Boolean(stage.readOnly || team?.policy?.mode === 'analysis'),
          });
          return [
            roleDef.prompt || `Ты выполняешь роль «${roleDef.name}» в команде «${team.name}».`,
            `Текущий этап (${stageIndex + 1}/${stages.length}): ${stage.title}${stage.readOnly ? ' [ТОЛЬКО ЧТЕНИЕ — НЕ МЕНЯЙ ФАЙЛЫ]' : ''}`,
            gitSection || '',
            stage.prompt ? `Инструкция этапа:\n${stage.prompt}` : '',
            orchestratorPlan?.brief ? `Общий план координатора:\n${orchestratorPlan.brief}` : '',
            directive ? `Персональное задание координатора для этого этапа:\n${directive}` : '',
            `Задача карточки:\n${task.title}\n${task.description || ''}`,
            showCriteria ? `Критерии приёмки:\n${criteria}` : '',
            reworkFeedback ? `Замечания с предыдущей проверки (раунд доработки #${reworkRound}):\n${reworkFeedback}` : '',
            userNote && stageIndex === startStageIndex ? `Комментарий пользователя:\n${userNote}` : '',
            priorSummary ? `Результаты предыдущих этапов:\n${priorSummary}` : '',
            memoryBlock ? memoryBlock : '',
            'В конце чётко сформулируй итог своей работы, проверенные факты/файлы и оставшиеся ограничения.',
          ]
            .filter(Boolean)
            .join('\n\n');
        };

        const runSingleRole = async (roleName) => {
          const roleDef =
            (team.roles ?? []).find((r) => r.name === roleName) ??
            (team.coordinator?.name === roleName ? team.coordinator : null) ??
            team.roles?.[0] ??
            team.coordinator;
          const res = await runRole({
            task,
            cwd: executionCwd,
            worktreeInfo,
            team,
            role: roleDef,
            stage,
            prompt: buildRolePrompt(roleDef),
            limits: team.limits ?? {},
            depth: 0,
            isLeadCheck: false,
            spentBefore: totalUsedTokens,
            shouldStop: () => checkStop(taskId),
            onSessionStart: (sessionId) => recordSession(sessionId, stage, roleDef.name),
            onWaitingChange: (waitingInfo) => handleWaitingChange('running', waitingInfo),
            onConsult: (record) => {
              consultations.push(record);
              persistRun({});
            },
          });
          totalUsedTokens += Number(res.usedTokens ?? 0);
          if (res.sessionId) recordSession(res.sessionId, stage, roleDef.name, { persist: false });
          artifactSeq += 1;
          const artifact = await writeStageArtifact(projectRoot, task, {
            seq: artifactSeq,
            stage,
            roleName: roleDef.name,
            round: reworkRound + 1,
            sessionId: res.sessionId,
            content: res.text,
            summary: res.text,
          });
          artifacts.push(artifact);
          return { roleName: roleDef.name, text: String(res.text ?? ''), stopped: Boolean(res.stopped) };
        };

        const results =
          stage.mode === 'parallel' && roleNames.length > 1
            ? await Promise.all(roleNames.map((name) => runSingleRole(name)))
            : [await runSingleRole(roleNames[0])];

        if (results.some((r) => r.stopped) || checkStop(taskId)) {
          await settleTaskOutcome(taskId, 'failed', 'Остановлено пользователем.');
          persistRun({ active: false, phase: 'stopped', activeRole: '', activeSessionId: '', waitingDetail: null, reviewPending: false });
          return;
        }

        const combinedStageText =
          results.length > 1
            ? results.map((r) => `## ${r.roleName}\n${r.text}`).join('\n\n')
            : results[0]?.text ?? '';
        stageOutputs[stage.id] = combinedStageText;
        lastStageText = combinedStageText;
        lastStageVerdict = null;

        if (stage.gate === 'human') {
          await finalizeWorktreeIfActive({ cleanup: false });
          persistRun(
            {
              active: false,
              phase: 'waiting_stage_approval',
              stageIndex,
              stageId: stage.id,
              stageTitle: stage.title,
              pendingStageId: stage.id,
              activeRole: '',
              activeSessionId: '',
              waitingDetail: null,
              reviewPending: false,
            },
            { summary: combinedStageText.slice(0, 1800) },
          );
          return;
        }

        if (stage.gate === 'lead' && coordinatorMode !== 'none') {
          const gateStage = { id: `${stage.id}-gate`, title: `Вердикт лида: ${stage.title}` };
          const coordRoleName = team.coordinator?.name || 'lead';
          persistRun({ phase: 'lead_gate', activeRole: coordRoleName, activeSessionId: '', waitingDetail: null });
          const verdictSlot = { current: null };
          const gateRes = await runLeadGate({
            task,
            cwd: executionCwd,
            worktreeInfo,
            team,
            stage,
            settings,
            stageOutput: combinedStageText,
            memoryBlock,
            totalUsedTokens,
            verdictSlot,
            onSessionStart: (sid) => recordSession(sid, gateStage, coordRoleName),
            onWaitingChange: (w) => handleWaitingChange('lead_gate', w),
          });
          totalUsedTokens += gateRes.usedTokens;
          if (gateRes.sessionId) recordSession(gateRes.sessionId, gateStage, coordRoleName, { persist: false });
          if (gateRes.stopped || checkStop(taskId)) {
            await settleTaskOutcome(taskId, 'failed', 'Остановлено пользователем.');
            persistRun({ active: false, phase: 'stopped', activeRole: '', activeSessionId: '', waitingDetail: null, reviewPending: false });
            return;
          }
          stageGateVerdict = gateRes.verdict;
          lastStageVerdict = stageGateVerdict;
          lastStageIndexVerdict = stageIndex;
          artifactSeq += 1;
          artifacts.push(
            await writeStageArtifact(projectRoot, task, {
              seq: artifactSeq,
              stage: gateStage,
              roleName: coordRoleName,
              round: reworkRound + 1,
              sessionId: gateRes.sessionId,
              content: `Decision: ${stageGateVerdict.decision}\nReason: ${stageGateVerdict.reason}\n\n${gateRes.text}`,
              summary: `[${stageGateVerdict.decision}] ${stageGateVerdict.reason || gateRes.text}`,
            }),
          );

          if (stageGateVerdict.decision === 'rework') {
            if (reworkRound < maxReworkRounds) {
              reworkRound += 1;
              reworkFeedback = stageGateVerdict.reason || 'Доработать по замечаниям проверки этапа.';
              const targetIdx = stages.findIndex((s) => s.id === stage.reworkToStageId);
              stageIndex = targetIdx >= 0 ? targetIdx : stageIndex;
              persistRun({
                active: true,
                phase: 'running',
                stageIndex,
                leadVerdict: stageGateVerdict,
                reworkFeedback,
                waitingDetail: null,
              });
              continue;
            }
            await finalizeWorktreeIfActive({ cleanup: false });
            persistRun(
              {
                active: false,
                phase: 'waiting_review',
                stageIndex,
                reviewPending: true,
                leadVerdict: stageGateVerdict,
                reworkFeedback: stageGateVerdict.reason,
                activeRole: '',
                activeSessionId: '',
                waitingDetail: null,
              },
              { summary: combinedStageText.slice(0, 1800) },
            );
            return;
          }
        }

        reworkFeedback = '';
        stageIndex += 1;
      }

      let finalSummary = lastStageText.slice(0, 2400) || 'Конвейер завершён.';
      const policy = settings.policy === 'auto' ? 'auto' : 'review';

      if (coordinatorMode === 'orchestrator' && lastStageIndexVerdict !== stages.length - 1) {
        const synthStage = { id: 'lead-synthesis', title: 'Синтез и проверка координатором' };
        const coordRoleName = team.coordinator?.name || 'lead';
        persistRun({ active: true, phase: 'lead_synthesis', activeRole: coordRoleName, activeSessionId: '', waitingDetail: null });
        const verdictSlot = { current: null };
        const allSummary = Object.entries(stageOutputs)
          .map(([id, text]) => `## ${id}\n${text.slice(0, 2500)}`)
          .join('\n\n');
        const synthRes = await runLeadGate({
          task,
          cwd: executionCwd,
          worktreeInfo,
          team,
          stage: null,
          settings,
          stageOutput: allSummary || finalSummary,
          memoryBlock,
          totalUsedTokens,
          verdictSlot,
          isSynthesis: true,
          onSessionStart: (sid) => recordSession(sid, synthStage, coordRoleName),
          onWaitingChange: (w) => handleWaitingChange('lead_synthesis', w),
        });
        totalUsedTokens += synthRes.usedTokens;
        if (synthRes.sessionId) recordSession(synthRes.sessionId, synthStage, coordRoleName, { persist: false });
        if (synthRes.stopped || checkStop(taskId)) {
          await settleTaskOutcome(taskId, 'failed', 'Остановлено пользователем.');
          persistRun({ active: false, phase: 'stopped', activeRole: '', activeSessionId: '', waitingDetail: null, reviewPending: false });
          return;
        }
        artifactSeq += 1;
        artifacts.push(
          await writeStageArtifact(projectRoot, task, {
            seq: artifactSeq,
            stage: synthStage,
            roleName: coordRoleName,
            round: reworkRound + 1,
            sessionId: synthRes.sessionId,
            content: `Decision: ${synthRes.verdict.decision}\nReason: ${synthRes.verdict.reason}\n\n${synthRes.text}`,
            summary: `[${synthRes.verdict.decision}] ${synthRes.verdict.reason || synthRes.text}`,
          }),
        );
        lastStageVerdict = synthRes.verdict;
        lastStageIndexVerdict = stages.length - 1;
        if (synthRes.text && synthRes.text.trim()) {
          finalSummary = synthRes.text.trim().slice(0, 2400);
        }
        if (policy === 'review' && lastStageVerdict.decision === 'rework') {
          if (reworkRound < maxReworkRounds) {
            reworkRound += 1;
            const lastReworkTarget = stages[stages.length - 1]?.reworkToStageId;
            const targetIdx = stages.findIndex((s) => s.id === lastReworkTarget);
            const restartIdx = targetIdx >= 0 ? targetIdx : 0;
            persistRun({ leadVerdict: lastStageVerdict, reworkFeedback: lastStageVerdict.reason, waitingDetail: null });
            chainedRework = true;
            inflight.delete(taskId);
            activeRunsMeta.delete(taskId);
            await executeCardPipeline(taskId, {
              startStageIndex: restartIdx,
              reworkRound,
              reworkFeedback: lastStageVerdict.reason,
            });
            return;
          }
          await finalizeWorktreeIfActive({ cleanup: false });
          persistRun(
            {
              active: false,
              phase: 'waiting_review',
              stageIndex: Math.max(0, stages.length - 1),
              reviewPending: true,
              leadVerdict: lastStageVerdict,
              reworkFeedback: lastStageVerdict.reason,
              activeRole: '',
              activeSessionId: '',
              waitingDetail: null,
            },
            { summary: finalSummary },
          );
          return;
        }
      }

      if (policy === 'auto') {
        let finalVerdict =
          coordinatorMode === 'none'
            ? null
            : lastStageIndexVerdict === stages.length - 1
              ? lastStageVerdict
              : null;
        if (coordinatorMode !== 'none' && !finalVerdict) {
          const finalGateStage = { id: 'final-gate', title: 'Проверка тимлидом' };
          const coordRoleName = team.coordinator?.name || 'lead';
          persistRun({ phase: 'lead_gate', activeRole: coordRoleName, activeSessionId: '', waitingDetail: null });
          const verdictSlot = { current: null };
          const allSummary = Object.entries(stageOutputs)
            .map(([id, text]) => `## ${id}\n${text.slice(0, 2500)}`)
            .join('\n\n');
          const gateRes = await runLeadGate({
            task,
            cwd: executionCwd,
            worktreeInfo,
            team,
            stage: null,
            settings,
            stageOutput: allSummary || finalSummary,
            memoryBlock,
            totalUsedTokens,
            verdictSlot,
            onSessionStart: (sid) => recordSession(sid, finalGateStage, coordRoleName),
            onWaitingChange: (w) => handleWaitingChange('lead_gate', w),
          });
          totalUsedTokens += gateRes.usedTokens;
          if (gateRes.sessionId) recordSession(gateRes.sessionId, finalGateStage, coordRoleName, { persist: false });
          if (gateRes.stopped || checkStop(taskId)) {
            await settleTaskOutcome(taskId, 'failed', 'Остановлено пользователем.');
            persistRun({ active: false, phase: 'stopped', activeRole: '', activeSessionId: '', waitingDetail: null, reviewPending: false });
            return;
          }
          finalVerdict = gateRes.verdict;
        }

        if (finalVerdict?.decision === 'rework') {
          if (reworkRound < maxReworkRounds) {
            reworkRound += 1;
            const lastReworkTarget = stages[stages.length - 1]?.reworkToStageId;
            const targetIdx = stages.findIndex((s) => s.id === lastReworkTarget);
            const restartIdx = targetIdx >= 0 ? targetIdx : 0;
            persistRun({ leadVerdict: finalVerdict, reworkFeedback: finalVerdict.reason, waitingDetail: null });
            chainedRework = true;
            inflight.delete(taskId);
            activeRunsMeta.delete(taskId);
            await executeCardPipeline(taskId, {
              startStageIndex: restartIdx,
              reworkRound,
              reworkFeedback: finalVerdict.reason,
            });
            return;
          }
          await finalizeWorktreeIfActive({ cleanup: false });
          persistRun(
            {
              active: false,
              phase: 'waiting_review',
              reviewPending: true,
              leadVerdict: finalVerdict,
              reworkFeedback: finalVerdict.reason,
              activeRole: '',
              activeSessionId: '',
              waitingDetail: null,
            },
            { summary: finalSummary },
          );
          return;
        }

        // CRITICAL FIX: allow auto acceptance via record-external-outcome for ALL teams (including write-capable teams)
        await finalizeWorktreeIfActive({ cleanup: true });
        await appendProjectMemory(projectRoot, task, finalSummary, memoryMode);
        await settleTaskOutcome(taskId, 'succeeded', finalSummary);
        persistRun(
          {
            active: false,
            phase: 'done',
            reviewPending: false,
            leadVerdict: finalVerdict,
            activeRole: '',
            activeSessionId: '',
            waitingDetail: null,
          },
          { summary: finalSummary },
        );
        await unblockDependents(taskId);
        return;
      }

      await finalizeWorktreeIfActive({ cleanup: false });
      persistRun(
        {
          active: false,
          phase: 'waiting_review',
          stageIndex: Math.max(0, stages.length - 1),
          reviewPending: true,
          leadVerdict: lastStageVerdict,
          activeRole: '',
          activeSessionId: '',
          waitingDetail: null,
        },
        { summary: finalSummary },
      );
    } catch (error) {
      const msg = String(error?.message ?? error).slice(0, 1500);
      await settleTaskOutcome(taskId, 'failed', msg).catch(() => {});
      persistRun({
        active: false,
        phase: 'failed',
        reviewPending: false,
        activeRole: '',
        activeSessionId: '',
        waitingDetail: null,
        error: msg,
      });
    } finally {
      if (!chainedRework) {
        inflight.delete(taskId);
        activeRunsMeta.delete(taskId);
        stopRequested.delete(taskId);
        publishCatalog();
        void drainWipQueue();
      }
    }
  }

  async function maybeAutoStartTask(taskId, { force = false } = {}) {
    if (!host || inflight.has(taskId)) return false;
    const task = host.tasks.get(taskId);
    if (!task || (!force && task.status !== 'todo')) return false;
    const settings = host.integration.read(taskId);
    if (!settings?.teamRevisionId) return false;
    if (!force && settings.autoStartOnTodo === false) return false;
    if (!force && (settings.run?.reviewPending || settings.run?.phase === 'waiting_stage_approval')) return false;
    if (!force && settings.requireTriage === true && !settings.triage?.confirmedAt) {
      writeIntegration(taskId, {
        run: {
          ...(settings.run ?? {}),
          active: false,
          phase: 'waiting_triage',
          updatedAt: Date.now(),
        },
      });
      return false;
    }

    const allTasks = host.tasks.list();
    const blockers = unfinishedDependencies(task, allTasks, settings);
    if (!force && blockers.length > 0) {
      writeIntegration(taskId, {
        run: {
          ...(settings.run ?? {}),
          active: false,
          phase: 'blocked_by_dependencies',
          blockedBy: blockers,
          updatedAt: Date.now(),
        },
      });
      return false;
    }

    if (!force) {
      const team = resolveTeamDefinition(settings.teamRevisionId);
      const capacity = checkWipCapacity(task, settings, team);
      if (!capacity.allowed) {
        writeIntegration(taskId, {
          run: {
            ...(settings.run ?? {}),
            active: false,
            phase: 'queued_wip',
            wipReason: capacity.reason,
            wipKind: capacity.kind,
            queuedAt: settings.run?.queuedAt || Date.now(),
            blockedBy: [],
            updatedAt: Date.now(),
          },
        });
        return false;
      }
    }

    if ((settings.run?.blockedBy?.length ?? 0) > 0 || settings.run?.phase === 'blocked_by_dependencies' || settings.run?.phase === 'queued_wip') {
      writeIntegration(taskId, {
        run: { ...(settings.run ?? {}), blockedBy: [], wipReason: null, wipKind: null, queuedAt: null, phase: 'queued', updatedAt: Date.now() },
      });
    }
    void executeCardPipeline(taskId, { startStageIndex: 0, reworkRound: 0 });
    return true;
  }

  async function drainWipQueue() {
    if (!host || drainingWip) return;
    drainingWip = true;
    try {
      const allTasks = host.tasks.list();
      const candidates = [];
      for (const card of allTasks) {
        if (card.status !== 'todo' || inflight.has(card.id)) continue;
        const settings = host.integration.read(card.id);
        if (!settings?.teamRevisionId) continue;
        if (settings.autoStartOnTodo === false && settings.run?.phase !== 'queued_wip') continue;
        if (settings.run?.reviewPending || settings.run?.phase === 'waiting_stage_approval') continue;
        if (settings.requireTriage === true && !settings.triage?.confirmedAt) continue;
        candidates.push({
          id: card.id,
          sortAt: Number(settings.run?.queuedAt ?? card.createdAt ?? card.updatedAt ?? 0),
        });
      }
      candidates.sort((a, b) => a.sortAt - b.sortAt);
      for (const candidate of candidates) {
        await maybeAutoStartTask(candidate.id);
      }
    } finally {
      drainingWip = false;
    }
  }

  async function unblockDependents(completedTaskId) {
    if (!host) return;
    const allTasks = host.tasks.list();
    for (const card of allTasks) {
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
    for (const rec of service?.store?.list?.('teamRevisions') ?? []) {
      const prev = latestByDraft.get(rec.draftId);
      if (!prev || Number(rec.revision ?? 0) > Number(prev.revision ?? 0)) {
        latestByDraft.set(rec.draftId, rec);
      }
    }
    if (latestByDraft.size === 0) return false;
    let changed = false;
    for (const card of host.tasks.list()) {
      if (inflight.has(card.id)) continue;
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

  return {
    id: EXTENSION_ID,
    apiVersion: 1,
    reconcileTask: (taskId) => maybeAutoStartTask(taskId),
    async start(nextHost) {
      host = nextHost;
      ensureGlobalTools();
      bindPendingCards();
      publishCatalog();
      unsubService = service?.subscribe?.(() => {
        bindPendingCards();
        publishCatalog();
        void drainWipQueue();
      }) ?? null;
      unsubStatus = host.events.onStatusChanged((ev) => {
        const taskId = ev?.taskId;
        const nextStatus = ev?.to ?? ev?.status;
        if (!taskId || nextStatus === 'backlog') return; // Backlog never auto-starts
        if (nextStatus === 'todo') {
          void maybeAutoStartTask(taskId);
          return;
        }
        if (nextStatus === 'done') {
          void unblockDependents(taskId);
          void drainWipQueue();
        } else if (nextStatus === 'failed') {
          void drainWipQueue();
        }
      });
      unsubSettled = host.events.onExecutionSettled?.((ev) => {
        const taskId = ev?.taskId;
        if (ev?.status === 'done' || ev?.outcome === 'succeeded') {
          if (taskId) void unblockDependents(taskId);
        }
        void drainWipQueue();
      }) ?? null;
      unsubDeleted = host.events.onTaskDeleted?.(({ taskId }) => {
        stopRequested.add(taskId);
        const bucket = activeRunControls.get(taskId);
        if (bucket) {
          for (const agent of bucket.agents.values()) {
            try { agent?.cancel?.({ kind: 'user' }); } catch {}
          }
          for (const ctrl of bucket.controllers) {
            try { ctrl.abort(); } catch {}
          }
        }
      }) ?? null;
    },
    async stop() {
      for (const taskId of activeRunControls.keys()) stopRequested.add(taskId);
      for (const bucket of activeRunControls.values()) {
        for (const agent of bucket.agents.values()) {
          try { agent?.cancel?.({ kind: 'user' }); } catch {}
        }
        for (const ctrl of bucket.controllers) {
          try { ctrl.abort(); } catch {}
        }
      }
      unsubService?.(); unsubService = null;
      unsubStatus?.(); unsubStatus = null;
      unsubSettled?.(); unsubSettled = null;
      unsubDeleted?.(); unsubDeleted = null;
      for (const dispose of globalToolDisposers.splice(0).reverse()) {
        try { dispose?.(); } catch {}
      }
      registeredGlobalTools.clear();
      sessionHandlers.clear();
      activeRunsMeta.clear();
      host = null;
    },
    async handleAction(req) {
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
        const num = Number(payload.limit ?? 0);
        if (!Number.isFinite(num) || num < 1) {
          delete wipState.projectLimits[key];
          if (payload.workspaceId) delete wipState.projectLimits[`ws:${payload.workspaceId}`];
          if (payload.cwd) delete wipState.projectLimits[canonicalProjectKey({ cwd: payload.cwd })];
        } else {
          wipState.projectLimits[key] = Math.max(1, Math.min(32, Math.trunc(num)));
        }
        saveWipState();
        publishCatalog();
        void drainWipQueue();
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
        const normalizedGit =
          payload.git !== undefined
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
        writeIntegration(taskId, patch);
        if (task.status === 'todo' && !inflight.has(taskId)) {
          await maybeAutoStartTask(taskId);
        }
        return true;
      }

      if (action === 'start') {
        if (inflight.has(taskId)) return true;
        const nextTriage = payload.triage !== undefined ? { triage: payload.triage } : {};
        const nextReqTriage = payload.triage
          ? { requireTriage: false }
          : payload.requireTriage !== undefined
            ? { requireTriage: Boolean(payload.requireTriage) }
            : {};
        const mergedSettings = { ...current, ...nextTriage, ...nextReqTriage };
        const force = payload.force === true;
        if (!force) {
          const team = resolveTeamDefinition(mergedSettings.teamRevisionId);
          const capacity = checkWipCapacity(task, mergedSettings, team);
          if (!capacity.allowed) {
            writeIntegration(taskId, {
              ...nextTriage,
              ...nextReqTriage,
              run: {
                ...(current.run ?? {}),
                active: false,
                phase: 'queued_wip',
                wipReason: capacity.reason,
                wipKind: capacity.kind,
                queuedAt: current.run?.queuedAt || Date.now(),
                blockedBy: [],
                error: null,
                updatedAt: Date.now(),
              },
            });
            return true;
          }
        }
        const pipeline = resolvePipeline(mergedSettings.pipelineId);
        const stages = normalizeStages(pipeline?.stages);
        const startIndex = payload.fromStageId
          ? Math.max(0, stages.findIndex((s) => s.id === payload.fromStageId))
          : 0;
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
            error: null,
          },
        });
        void executeCardPipeline(taskId, { startStageIndex: startIndex, reworkRound: 0 });
        return true;
      }

      if (action === 'stop') {
        stopRequested.add(taskId);
        const bucket = activeRunControls.get(taskId);
        if (bucket) {
          for (const agent of bucket.agents.values()) {
            try { agent?.cancel?.({ kind: 'user' }); } catch {}
          }
          for (const ctrl of bucket.controllers) {
            try { ctrl.abort(); } catch {}
          }
        }
        if (!inflight.has(taskId)) {
          if (payload?.toTodo) {
            await host.tasks.setStatus(taskId, 'todo', EXTENSION_ID);
          } else {
            await settleTaskOutcome(taskId, 'failed', 'Остановлено пользователем.');
          }
          writeIntegration(taskId, {
            run: { ...(current.run ?? {}), active: false, phase: 'stopped', reviewPending: false },
          });
        }
        return true;
      }

      if (action === 'answer') {
        const text = String(payload?.text ?? '').trim();
        if (!text) return false;
        const sessionId = String(payload?.sessionId ?? current.run?.activeSessionId ?? '');
        const agent = activeAgentsBySessionId.get(sessionId) ?? ctx?.agents?.get?.(sessionId);
        if (!agent?.followup) return false;
        agent.followup({
          content: [{ type: 'text', text: `[Ответ пользователя по карточке]\n${text}` }],
          source: { kind: 'user' },
        });
        writeIntegration(taskId, {
          run: { ...(current.run ?? {}), phase: 'running', updatedAt: Date.now() },
        });
        return true;
      }

      const settleCardWorktreeOnDone = async () => {
        const curGit = current.run?.git;
        if (!curGit?.repoRoot || !curGit?.worktreePath || curGit.worktreeRemoved) return curGit ?? null;
        let nextGit = { ...curGit };
        try {
          const finalized = await finalizeCardWorktree({
            repoRoot: curGit.repoRoot,
            worktreePath: curGit.worktreePath,
            baseRef: curGit.baseRef || current.git?.baseRef || '',
            baseSha: curGit.baseSha || '',
            branch: curGit.branch || current.git?.branch || '',
            cardId: task.id,
            title: task.title,
            autoCommit: current.git?.autoCommit !== false,
          });
          if (finalized) nextGit = { ...nextGit, ...finalized };
          if (current.git?.cleanupOnDone !== false && (nextGit.uncommittedCount ?? 0) === 0) {
            const rmRes = await removeCardWorktree({
              repoRoot: nextGit.repoRoot,
              worktreePath: nextGit.worktreePath,
              force: false,
            });
            if (rmRes.removed) nextGit = { ...nextGit, worktreeRemoved: true };
          }
        } catch {
          // Best-effort git settlement on manual card acceptance.
        }
        return nextGit;
      };

      if (action === 'approve_stage') {
        if (inflight.has(taskId)) return false;
        const pipeline = resolvePipeline(current.pipelineId);
        const stages = normalizeStages(pipeline?.stages);
        const nextIdx = Number(current.run?.stageIndex ?? 0) + 1;
        const note = String(payload?.note ?? '').trim();
        if (nextIdx >= stages.length) {
          const projectRoot = resolveProjectRoot(task, current);
          const finalSummary = String(current.summary ?? 'Все этапы согласованы.');
          const nextGit = await settleCardWorktreeOnDone();
          await appendProjectMemory(projectRoot, task, finalSummary, current.memoryMode);
          await settleTaskOutcome(taskId, 'succeeded', finalSummary);
          writeIntegration(taskId, {
            run: {
              ...(current.run ?? {}),
              ...(nextGit ? { git: nextGit } : {}),
              active: false,
              phase: 'done',
              reviewPending: false,
            },
          });
          await unblockDependents(taskId);
          return true;
        }
        void executeCardPipeline(taskId, {
          startStageIndex: nextIdx,
          reworkRound: Number(current.run?.reworkRound ?? 0),
          userNote: note,
        });
        return true;
      }

      if (action === 'accept') {
        if (inflight.has(taskId)) return false;
        const projectRoot = resolveProjectRoot(task, current);
        const summary = String(payload?.summary ?? current.summary ?? 'Принято пользователем.');
        const nextGit = await settleCardWorktreeOnDone();
        await appendProjectMemory(projectRoot, task, summary, current.memoryMode);
        await settleTaskOutcome(taskId, 'succeeded', summary);
        writeIntegration(taskId, {
          summary: summary.slice(0, 2400),
          run: {
            ...(current.run ?? {}),
            ...(nextGit ? { git: nextGit } : {}),
            active: false,
            phase: 'done',
            reviewPending: false,
            updatedAt: Date.now(),
          },
        });
        await unblockDependents(taskId);
        return true;
      }

      if (action === 'cleanup_worktree') {
        if (inflight.has(taskId)) return false;
        const curGit = current.run?.git;
        if (!curGit?.repoRoot || !curGit?.worktreePath) return false;
        let nextGit = { ...curGit };
        if (payload?.autoCommit !== false && current.git?.autoCommit !== false) {
          const finalized = await finalizeCardWorktree({
            repoRoot: curGit.repoRoot,
            worktreePath: curGit.worktreePath,
            baseRef: curGit.baseRef || current.git?.baseRef || '',
            baseSha: curGit.baseSha || '',
            branch: curGit.branch || current.git?.branch || '',
            cardId: task.id,
            title: task.title,
            autoCommit: true,
          }).catch(() => null);
          if (finalized) nextGit = { ...nextGit, ...finalized };
        }
        const rmRes = await removeCardWorktree({
          repoRoot: nextGit.repoRoot,
          worktreePath: nextGit.worktreePath,
          force: payload?.force === true,
        });
        if (!rmRes.removed) return false;
        nextGit = { ...nextGit, worktreeRemoved: true };
        writeIntegration(taskId, {
          run: { ...(current.run ?? {}), git: nextGit, updatedAt: Date.now() },
        });
        return true;
      }

      if (action === 'rework') {
        if (inflight.has(taskId)) return false;
        const pipeline = resolvePipeline(current.pipelineId);
        const stages = normalizeStages(pipeline?.stages);
        const requestedStageId = String(payload?.fromStageId ?? '').trim();
        const fallbackReworkId = stages[Number(current.run?.stageIndex ?? 0)]?.reworkToStageId ?? '';
        const targetId = requestedStageId || fallbackReworkId;
        const idx = targetId ? stages.findIndex((s) => s.id === targetId) : 0;
        const startStageIndex = idx >= 0 ? idx : 0;
        const feedback = String(payload?.instructions ?? payload?.reason ?? 'Требуется доработка по замечаниям пользователя.').trim();
        const nextRound = Number(current.run?.reworkRound ?? 0) + 1;
        void executeCardPipeline(taskId, {
          startStageIndex,
          reworkRound: nextRound,
          reworkFeedback: feedback,
        });
        return true;
      }

      return false;
    },
  };
}
