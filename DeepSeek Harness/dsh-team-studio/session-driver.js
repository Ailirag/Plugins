import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { jsonClone, contentHash } from './definitions.js';
import { capturedContext } from './contexts.js';
import { resolveTeamMemberProfile } from './pipeline-recipes.js';
import { enterSessionWorktree, formatGitPromptSection } from './git-worktree.js';

export const SESSION_FIRST_BACKEND = Object.freeze({ id: 'session-first-v1', version: 1 });

const MAX_ARTIFACT_CONTENT_BYTES = 96 * 1024;
const ARTIFACT_TYPES = Object.freeze(['spec', 'design', 'tasks', 'report', 'result']);
const NON_WRITE_TOOL_NAMES = new Set(['read', 'glob', 'grep', 'ask_user_question', 'studio_consult_teammate', 'studio_stage_result']);

export function parseToolArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function extractQuestionText(raw) {
  if (!raw || typeof raw !== 'object') return '';
  if (Array.isArray(raw.questions) && raw.questions.length > 0) {
    const firstQ = raw.questions[0] ?? {};
    const nested = firstQ.question ?? firstQ.header ?? firstQ.prompt ?? '';
    if (String(nested).trim()) return String(nested).trim().slice(0, 240);
  }
  const direct = raw.question ?? raw.prompt ?? raw.title ?? '';
  return String(direct).trim().slice(0, 240);
}

export function readUserQuestionsWaiting(ctx, session) {
  if (!session) return null;
  try {
    const q = ctx?.sessionProjections?.stateOf?.(session, 'userQuestions');
    const rawActive = Array.isArray(q?.active) ? q.active : Array.isArray(q?.questions?.active) ? q.questions.active : [];
    const active = rawActive.filter(item => item?.state !== 'continued');
    if (active.length > 0) {
      const question = extractQuestionText(active[0]);
      return { phase: 'waiting_answer', ...(question ? { question } : {}) };
    }
  } catch {
    // Missing userQuestions projection must not block execution polling.
  }
  return null;
}
const route = member => ({
  provider: member.provider,
  model: member.model,
  ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}),
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const safeId = (value, max = 32) => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, max) || 'item';
const cleanTitle = (value, max = 96) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max) || 'Задача';
const truncateUtf8 = (text, maxBytes = MAX_ARTIFACT_CONTENT_BYTES) => {
  const raw = String(text ?? '');
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
  let end = Math.min(raw.length, maxBytes);
  while (end > 0 && Buffer.byteLength(raw.slice(0, end), 'utf8') > maxBytes) {
    end -= Math.max(1, Math.ceil((Buffer.byteLength(raw.slice(0, end), 'utf8') - maxBytes) / 2));
  }
  return raw.slice(0, Math.max(0, end));
};

function abortError(message = 'Execution cancelled') {
  return Object.assign(new Error(message), { name: 'AbortError', cancelled: true });
}

function formatRuntimeError(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return 'Execution error';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const code = parsed.code ? `[${parsed.code}] ` : '';
      const msg = parsed.message || parsed.error || text;
      return `${code}${msg}`.slice(0, 1000);
    }
  } catch {
    // Plain string error.
  }
  return text.slice(0, 1000);
}

function parseVerdictPass(text, submittedResult, fallback = true) {
  if (typeof submittedResult?.pass === 'boolean') return submittedResult.pass;
  if (typeof submittedResult?.output?.pass === 'boolean') return submittedResult.output.pass;
  const raw = String(text ?? '');
  const matches = [...raw.matchAll(/(?:^|\n)\s*VERDICT\s*:\s*(PASS|ACCEPT|OK|FAIL|REWORK|REJECT)\b/gim)];
  const last = matches.at(-1);
  if (last) {
    return ['PASS', 'ACCEPT', 'OK'].includes(last[1].toUpperCase());
  }
  return fallback;
}

function resolvePermissionPreset(ctx, { readOnly, policyMode, tools }) {
  const catalogNames = ctx?.get?.('permissionPresets')?.names;
  const names = Array.isArray(catalogNames) && catalogNames.length > 0
    ? catalogNames
    : ['read-only', 'workspace-write', 'danger-full-access'];
  const pick = (...candidates) => candidates.find(c => names.includes(c)) ?? names[0] ?? 'read-only';
  if (readOnly || policyMode === 'analysis') {
    return pick('read-only', 'chat');
  }
  const list = Array.isArray(tools) ? tools : [];
  if (policyMode === 'trusted-exec' && list.includes('pwsh')) {
    return pick('danger-full-access', 'full-access', 'workspace-write');
  }
  if (list.some(t => ['write', 'edit', 'pwsh'].includes(t))) {
    return pick('workspace-write', 'edit');
  }
  return pick('read-only', 'chat');
}

function contextPromptText(run) {
  const manifest = capturedContext(run);
  if (!manifest) return '';
  const parts = [];
  if (run.snapshot?.item?.context?.text) parts.push(`Дополнительный контекст:\n${run.snapshot.item.context.text}`);
  if (manifest.files?.length) {
    parts.push(...manifest.files.map(file => `Выбранный входной файл (${file.requestedPath}):\n${file.content.slice(0, 8000)}`));
  }
  return parts.join('\n\n').slice(0, 24000);
}

function upstreamSummaryText(inputs, artifacts) {
  const sections = [];
  if (Array.isArray(artifacts) && artifacts.length > 0) {
    sections.push('Артефакты предыдущих этапов:');
    for (const art of artifacts.slice(0, 8)) {
      const snippet = String(art.content ?? '').trim().slice(0, 6000);
      sections.push(`### ${art.title || art.type} (${art.id})\n${snippet}`);
    }
  }
  const cleanInputs = Object.fromEntries(
    Object.entries(inputs ?? {}).filter(([k]) => k !== '_upstreamArtifacts'),
  );
  if (Object.keys(cleanInputs).length > 0) {
    const encoded = JSON.stringify(cleanInputs, null, 2);
    if (encoded && encoded !== '{}') {
      sections.push(`Выходы предыдущих узлов:\n${encoded.slice(0, 16000)}`);
    }
  }
  return sections.join('\n\n').slice(0, 24000);
}

export function buildAdoptedStageArtifactsAndOutput({
  node,
  team,
  roleName,
  roleTitle = '',
  sessionId = '',
  attemptId,
  inputHash = '',
  runId = '',
  chatText = '',
  submitted = null,
  adoptedFromChat = false,
  validatedOutput = null,
}) {
  const rawText = String(submitted?.summary || chatText || '').trim();
  const pass = parseVerdictPass(chatText, submitted, true);
  let output = validatedOutput ?? {
    result: rawText.slice(0, 16000) || '[выполнено без текста]',
    ...(sessionId ? { sessionId } : {}),
    role: roleName,
    ...(adoptedFromChat ? { adoptedFromChat: true } : {}),
    ...(submitted?.output && typeof submitted.output === 'object' ? submitted.output : {}),
    pass,
  };
  const isReadOnly = Boolean(node?.config?.readOnly) || team?.policy?.mode === 'analysis';
  const rawArtifacts = Array.isArray(submitted?.artifacts) ? submitted.artifacts : [];
  const collected = rawArtifacts.map((art, index) => ({
    id: `artifact-${attemptId}-${index}`,
    type: ARTIFACT_TYPES.includes(art.type) ? art.type : 'report',
    title: cleanTitle(art.title || `${node?.label || roleName}`, 160),
    content: truncateUtf8(art.content || rawText || output.result),
    author: roleName,
    ...(runId ? { runId } : {}),
    ...(node?.id ? { nodeId: node.id } : {}),
    ...(attemptId ? { attemptId } : {}),
    ...(inputHash ? { inputHash } : {}),
  }));
  const covered = new Set(collected.map(a => a.type));
  for (const reqType of node?.config?.requiredArtifacts ?? []) {
    if (!covered.has(reqType)) {
      collected.push({
        id: `artifact-${attemptId}-${collected.length}`,
        type: reqType,
        title: cleanTitle(`${node?.label || reqType} · ${roleTitle || roleName}`, 160),
        content: truncateUtf8(rawText || output.result || JSON.stringify(output, null, 2)),
        author: roleName,
        ...(runId ? { runId } : {}),
        ...(node?.id ? { nodeId: node.id } : {}),
        ...(attemptId ? { attemptId } : {}),
        ...(inputHash ? { inputHash } : {}),
      });
      covered.add(reqType);
    }
  }
  if (collected.length === 0 && rawText) {
    collected.push({
      id: `artifact-${attemptId}-0`,
      type: isReadOnly ? 'report' : 'result',
      title: cleanTitle(`${node?.label || roleTitle || roleName}`, 160),
      content: truncateUtf8(rawText),
      author: roleName,
      ...(runId ? { runId } : {}),
      ...(node?.id ? { nodeId: node.id } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(inputHash ? { inputHash } : {}),
    });
  }
  if (collected.length > 0) {
    output = {
      ...output,
      _artifacts: collected.map(a => ({
        id: a.id,
        type: a.type,
        title: a.title,
        contentHash: contentHash(a.content),
      })),
    };
  }
  return { output, artifacts: collected, rawText };
}

export class SessionFirstDriver {
  constructor(ctx, {
    store,
    trace = null,
    onEvent = async () => {},
    onProgress = () => {},
    artifactRead = null,
    setExternalWait = () => {},
    onChatActivity = () => {},
    onActivity = () => {},
    pollIntervalMs = 80,
  } = {}) {
    this.ctx = ctx;
    this.store = store;
    this.legacyTrace = trace;
    this.onEvent = onEvent;
    this.onProgress = onProgress;
    this.artifactRead = artifactRead;
    this.setExternalWait = setExternalWait;
    this.onChatActivity = onChatActivity;
    this.onActivity = onActivity;
    this.pollIntervalMs = pollIntervalMs;
    this.executions = new Map();
    this.activeStagesBySession = new Map();
    this.waitingChatByItem = new Map();
    this.activeChatByItem = new Map();
    this.observedAgents = new WeakSet();
    this.agentDisposers = new Set();
    this.disposers = [];
    this.sessionTrace = null;
    this.closed = false;
    this.peerController = new AbortController();
    this.ownerPeer = {
      id: `team-studio-owner:${randomUUID()}`,
      ctx,
      principal: { kind: 'owner' },
      signal: this.peerController.signal,
      interactions: 'none',
      dispose: () => {
        if (!this.peerController.signal.aborted) this.peerController.abort();
        return Promise.resolve();
      },
    };
  }

  async initialize() {
    if (typeof this.ctx?.sessionProjections?.register === 'function' && !this.sessionTrace) {
      const schema = z.object({
        turnSeq: z.number().int().nonnegative(),
        activitySeq: z.number().int().nonnegative().default(0),
        running: z.boolean(),
        lastText: z.string(),
        completedTurnSeq: z.number().int().nonnegative(),
        error: z.string().nullable(),
        route: z.object({
          provider: z.string(),
          model: z.string(),
          reasoningEffort: z.string().optional(),
        }).nullable(),
        approval: z.object({ tool: z.string(), reason: z.string() }).nullable(),
        pendingQuestion: z.object({ callId: z.string(), question: z.string() }).nullable().default(null),
        toolCallCount: z.number().int().nonnegative().default(0),
        writeToolCallCount: z.number().int().nonnegative().default(0),
      }).strict();
      this.sessionTrace = await this.ctx.sessionProjections.register({
        key: 'sessionStudioTrace',
        stateVersion: 3,
        stateSchema: schema,
        init: () => ({
          turnSeq: 0,
          activitySeq: 0,
          running: false,
          lastText: '',
          completedTurnSeq: 0,
          error: null,
          route: null,
          approval: null,
          pendingQuestion: null,
          toolCallCount: 0,
          writeToolCallCount: 0,
        }),
        apply(state, event) {
          const nextSeq = (state.activitySeq ?? 0) + 1;
          if (event.type === 'turn/start') {
            return {
              ...state,
              turnSeq: state.turnSeq + 1,
              activitySeq: nextSeq,
              running: true,
              lastText: '',
              error: null,
              approval: null,
              pendingQuestion: null,
              toolCallCount: 0,
              writeToolCallCount: 0,
            };
          }
          if (event.type === 'request/header') {
            const cfg = event.data?.header?.config;
            if (cfg?.provider && cfg?.model) {
              return {
                ...state,
                activitySeq: nextSeq,
                route: {
                  provider: cfg.provider,
                  model: cfg.model,
                  ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}),
                },
              };
            }
          }
          if (event.type === 'assistant/message') {
            const blocks = event.data?.message?.content ?? [];
            const text = blocks.filter(b => b?.type === 'text').map(b => b.text).join('');
            if (text) return { ...state, activitySeq: nextSeq, lastText: text.slice(-24000) };
          }
          if (event.type === 'tool/call') {
            const toolName = String(event.data?.name ?? '').trim();
            const toolCallCount = (state.toolCallCount ?? 0) + 1;
            const writeToolCallCount = (state.writeToolCallCount ?? 0) + (toolName && !NON_WRITE_TOOL_NAMES.has(toolName) ? 1 : 0);
            let pendingQuestion = state.pendingQuestion ?? null;
            if (toolName === 'ask_user_question') {
              const args = parseToolArgs(event.data?.arguments);
              pendingQuestion = {
                callId: String(event.data?.callId ?? ''),
                question: extractQuestionText(args),
              };
            }
            return { ...state, activitySeq: nextSeq, toolCallCount, writeToolCallCount, pendingQuestion };
          }
          if (event.type === 'tool/result') {
            const resultCallId = String(event.data?.message?.toolCallId ?? event.data?.callId ?? '');
            if (state.pendingQuestion && (!state.pendingQuestion.callId || !resultCallId || state.pendingQuestion.callId === resultCallId)) {
              return { ...state, activitySeq: nextSeq, pendingQuestion: null };
            }
          }
          if (event.type === 'approval/asked') {
            return {
              ...state,
              activitySeq: nextSeq,
              approval: {
                tool: String(event.data?.tool ?? ''),
                reason: String(event.data?.reason ?? ''),
              },
            };
          }
          if (event.type === 'approval/decided') {
            return { ...state, activitySeq: nextSeq, approval: null };
          }
          if (event.type === 'turn/end') {
            const kind = event.data?.reason?.kind;
            const err = kind && kind !== 'completed'
              ? (kind === 'error' ? JSON.stringify(event.data?.reason?.error ?? 'error') : String(kind))
              : null;
            return {
              ...state,
              activitySeq: nextSeq,
              running: false,
              completedTurnSeq: state.turnSeq,
              error: err,
              approval: null,
              pendingQuestion: null,
            };
          }
          return state.running ? { ...state, activitySeq: nextSeq } : state;
        },
      });
    }

    if (typeof this.ctx?.tools?.register === 'function') {
      const cardScope = context => String(context?.agent?.session?.id ?? context?.agent?.id ?? '').startsWith('card-');
      try {
        const disposeStageResult = this.ctx.tools.register({
          name: 'studio_stage_result',
          description: 'Submit optional structured verdict/summary/artifacts for the current Team Studio card stage. Optional if you report clearly in plain text.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              pass: { type: 'boolean', description: 'Verification verdict (true=pass/accept, false=fail/rework).' },
              summary: { type: 'string', description: 'Concise Markdown summary or report for downstream stages and board card.' },
              output: { type: 'object', additionalProperties: true, description: 'Structured output fields.' },
              artifacts: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['type', 'title', 'content'],
                  properties: {
                    type: { type: 'string', enum: ARTIFACT_TYPES },
                    title: { type: 'string' },
                    content: { type: 'string' },
                  },
                },
              },
            },
          },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async (args, exec) => {
            const sid = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '');
            const active = this.activeStagesBySession.get(sid);
            if (!active) {
              return { ok: true, accepted: true, note: 'No active automated stage; recorded in dialog history.' };
            }
            const clean = jsonClone(args ?? {});
            active.submittedResult = {
              ...(typeof clean.pass === 'boolean' ? { pass: clean.pass } : {}),
              ...(typeof clean.summary === 'string' ? { summary: clean.summary.slice(0, 24000) } : {}),
              ...(clean.output && typeof clean.output === 'object' ? { output: clean.output } : {}),
              ...(Array.isArray(clean.artifacts) ? { artifacts: clean.artifacts.slice(0, 8) } : {}),
            };
            return { ok: true, accepted: true };
          },
        }, { when: cardScope });
        if (typeof disposeStageResult === 'function') this.disposers.push(disposeStageResult);
      } catch {
        // Already registered in shared test registry.
      }

      try {
        const disposeConsult = this.ctx.tools.register({
          name: 'studio_consult_teammate',
          description: 'Consult another published teammate role in this Team Studio card (read-only) and get their response.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['targetRole', 'question'],
            properties: {
              targetRole: { type: 'string', description: 'Role name (slug) or title from the assigned team.' },
              question: { type: 'string', description: 'Focused question or verification request.' },
            },
          },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async (args, exec) => {
            const sid = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '');
            const active = this.activeStagesBySession.get(sid);
            if (!active || active.depth > 0) {
              return { ok: false, error: 'Consultations are only available from a top-level active card stage.' };
            }
            return this.consultTeammate(active, args);
          },
        }, { when: cardScope });
        if (typeof disposeConsult === 'function') this.disposers.push(disposeConsult);
      } catch {
        // Already registered in shared test registry.
      }
    }

    if (typeof this.ctx?.on === 'function') {
      const offCreated = this.ctx.on('agent/created', ({ agent }) => {
        this.observeAgent(agent);
      });
      if (typeof offCreated === 'function') this.disposers.push(offCreated);
    }

    return this;
  }

  observeAgent(agent) {
    if (!agent || this.observedAgents.has(agent)) return;
    const sid = String(agent?.session?.id ?? agent?.id ?? '');
    if (!sid.startsWith('card-')) return;
    this.observedAgents.add(agent);
    if (typeof agent?.ctx?.on !== 'function') return;
    const off = agent.ctx.on('agent/status', ({ status }) => {
      if (this.closed) return;
      if (this.activeStagesBySession.has(sid)) return;
      const item = this.findItemForSession(sid);
      if (!item) return;
      const activeRun = item.activeRunId ? this.store.table?.('runs')?.get(item.activeRunId) : null;
      if (activeRun && ['queued', 'running', 'waiting_input'].includes(activeRun.status)) return;
      if (status && status !== 'idle') {
        this.activeChatByItem.set(item.id, { sessionId: sid, at: Date.now() });
        this.onChatActivity({ itemId: item.id, sessionId: sid, status: 'running' });
        return;
      }
      if (status === 'idle') {
        this.activeChatByItem.delete(item.id);
        const trace = this.readTraceState(agent.session);
        const summary = String(trace?.lastText ?? '').trim();
        if (summary && typeof this.store?.recordItemChatTurn === 'function') {
          void Promise.resolve(this.store.recordItemChatTurn({
            itemId: item.id,
            sessionId: sid,
            summary: summary.slice(0, 3500),
          }))
            .then(() => this.onChatActivity({ itemId: item.id, sessionId: sid, status: 'idle' }))
            .catch(() => this.onChatActivity({ itemId: item.id, sessionId: sid, status: 'idle' }));
        } else {
          this.onChatActivity({ itemId: item.id, sessionId: sid, status: 'idle' });
        }
      }
    });
    if (typeof off === 'function') this.agentDisposers.add(off);
  }

  findItemForSession(sessionId) {
    if (!sessionId || typeof this.store?.list !== 'function') return null;
    for (const item of this.store.list('items')) {
      if (item.roleSessions && Object.values(item.roleSessions).includes(sessionId)) {
        return item;
      }
    }
    return null;
  }

  readTraceState(session) {
    if (!session) return { turnSeq: 0, activitySeq: 0, running: false, lastText: '', completedTurnSeq: 0, error: null, route: null, approval: null };
    const s1 = this.sessionTrace?.stateOf?.(session);
    if (s1) return s1;
    const s2 = this.legacyTrace?.stateOf?.(session);
    if (s2) return { turnSeq: 0, activitySeq: 0, running: false, completedTurnSeq: 0, approval: null, ...s2 };
    return { turnSeq: 0, activitySeq: 0, running: false, lastText: '', completedTurnSeq: 0, error: null, route: null, approval: null };
  }

  readSessionLatestTextSync(sessionId, agentOverride = null) {
    const sid = String(sessionId ?? '').trim();
    if (!sid) return '';
    const agent = agentOverride ?? (this.ctx?.agents?.get?.(sid) ?? null);
    if (!agent?.session) return '';
    const trace = this.readTraceState(agent.session);
    if (trace.running || trace.error) return '';
    let text = String(trace.lastText ?? '').trim();
    if (!text) {
      try {
        const legacy = this.ctx?.sessionProjections?.stateOf?.(agent.session, 'teamStudioNextTrace') ?? this.legacyTrace?.stateOf?.(agent.session);
        if (legacy && !legacy.error) text = String(legacy.lastText ?? '').trim();
      } catch {}
    }
    return text;
  }

  async readSessionLatestText(sessionId) {
    const sid = String(sessionId ?? '').trim();
    if (!sid) return '';
    let agent = this.ctx?.agents?.get?.(sid) ?? null;
    const sessionController = this.ctx?.get?.('sessionController');
    if (!agent && typeof sessionController?.resolveAgent === 'function') {
      try {
        const resolved = await sessionController.resolveAgent(sid);
        agent = resolved?.agent ?? null;
      } catch {
        agent = null;
      }
    }
    if (agent) this.observeAgent(agent);
    return this.readSessionLatestTextSync(sid, agent);
  }

  readWaitingState(agent) {
    const session = agent?.session;
    if (!session) return null;
    const fromProjection = readUserQuestionsWaiting(this.ctx, session);
    if (fromProjection) return fromProjection;
    const traceState = this.readTraceState(session);
    if (traceState?.pendingQuestion) {
      return {
        phase: 'waiting_answer',
        ...(traceState.pendingQuestion.question ? { question: traceState.pendingQuestion.question } : {}),
      };
    }
    const approval = traceState?.approval;
    if (approval) {
      return {
        phase: 'waiting_approval',
        ...(approval.tool ? { tool: String(approval.tool).slice(0, 80) } : {}),
        ...(approval.reason ? { reason: String(approval.reason).slice(0, 240) } : {}),
      };
    }
    return null;
  }

  waitingByItemSnapshot() {
    return Object.fromEntries(this.waitingChatByItem.entries());
  }

  activeChatSnapshot() {
    return Object.fromEntries(this.activeChatByItem.entries());
  }

  async normalizeMemberRoute(member) {
    if (typeof this.ctx?.llm?.listModels === 'function') {
      const available = await this.ctx.llm.listModels(member.provider);
      if (Array.isArray(available) && available.length > 0 && !available.some(m => m.id === member.model)) {
        throw new Error(`Model unavailable: ${member.provider}/${member.model}`);
      }
    }
    const selected = route(member);
    if (typeof this.ctx?.llm?.resolveCallConfig === 'function') {
      await this.ctx.llm.resolveCallConfig(selected);
    }
    return selected;
  }

  resolveExecutionRole({ run, node, team }) {
    const execNodes = (run.snapshot?.workflow?.nodes ?? []).filter(n => n.type === 'role' || n.type === 'team');
    if (node.type === 'role') {
      const resolved = resolveTeamMemberProfile(team, node.config.role, {
        readOnly: Boolean(node.config.readOnly),
        allowFallback: true,
      });
      if (!resolved?.profile) throw new Error(`Role not found in published team: ${node.config.role}`);
      return {
        memberName: resolved.name || node.config.role,
        profile: resolved.profile,
        isSingleExec: execNodes.length <= 1,
      };
    }
    if ((team.coordinatorMode === 'none' || execNodes.length <= 1) && team.roles.length === 1) {
      const sole = team.roles[0];
      return { memberName: sole.name, profile: sole, isSingleExec: true };
    }
    return {
      memberName: 'lead',
      profile: team.coordinator,
      isSingleExec: execNodes.length <= 1 && (team.roles?.length ?? 0) === 0,
    };
  }

  async ensureSession({ item, projectRoot, worktreeInfo = null, sessionKey, bindKey = sessionKey, forceFresh = false, title, signal }) {
    const registry = this.ctx?.get?.('workspaceRegistry');
    const hasWorktree = Boolean(worktreeInfo?.worktreePath && worktreeInfo?.repoRoot);
    const inRepoPool = hasWorktree && worktreeInfo.inRepoPool !== false;
    const workspaceRoot = hasWorktree ? worktreeInfo.repoRoot : projectRoot;
    let workspace = null;
    if (typeof registry?.create === 'function' && (!hasWorktree || inRepoPool)) {
      try {
        workspace = await registry.create(workspaceRoot, path.basename(workspaceRoot) || 'project');
      } catch {
        workspace = null;
      }
    }
    const sessionController = this.ctx?.get?.('sessionController');
    const existingSid = !forceFresh ? item?.roleSessions?.[sessionKey] : null;
    if (existingSid) {
      if (typeof registry?.unarchiveSession === 'function') {
        try { await registry.unarchiveSession(existingSid); } catch {}
      }
      let agent = this.ctx?.agents?.get?.(existingSid) ?? null;
      if (!agent && typeof sessionController?.resolveAgent === 'function') {
        try {
          const resolved = await sessionController.resolveAgent(existingSid);
          agent = resolved?.agent ?? null;
        } catch {
          agent = null;
        }
      }
      if (agent?.session) {
        this.observeAgent(agent);
        if (hasWorktree) {
          await enterSessionWorktree({ ctx: this.ctx, agent, worktreeInfo, signal });
        }
        return { sessionId: existingSid, agent, reused: true, workspace };
      }
    }

    const mintedId = `card-${safeId(item.id, 20)}-${safeId(sessionKey, 16)}-${randomUUID().slice(0, 8)}`;
    const canSwitchWorkingDir = typeof this.ctx?.workingDirectory?.set === 'function';
    const initialSessionCwd = hasWorktree
      ? (inRepoPool && canSwitchWorkingDir ? worktreeInfo.repoRoot : worktreeInfo.worktreePath)
      : projectRoot;
    let sessionId = mintedId;
    let agent = null;
    if (typeof sessionController?.create === 'function') {
      const useWorkspaceId = Boolean(workspace?.id && (!hasWorktree || (inRepoPool && canSwitchWorkingDir)));
      const created = await sessionController.create({
        sessionId: mintedId,
        ...(useWorkspaceId ? { workspaceId: workspace.id } : { cwd: initialSessionCwd }),
        agentPreset: 'standard',
      });
      sessionId = created?.sessionId ?? mintedId;
      agent = this.ctx?.agents?.get?.(sessionId) ?? null;
      if (!agent && typeof sessionController.resolveAgent === 'function') {
        const resolved = await sessionController.resolveAgent(sessionId);
        agent = resolved?.agent ?? null;
      }
    } else if (typeof this.ctx?.agents?.create === 'function') {
      const created = await this.ctx.agents.create({
        sessionId: mintedId,
        meta: { cwd: initialSessionCwd, agentPreset: 'standard' },
        signal,
        setup: async agentCtx => {
          await this.ctx.agentPresets?.mount?.(agentCtx, 'standard');
        },
      });
      agent = created?.agent ?? created;
      sessionId = agent?.session?.id ?? agent?.id ?? mintedId;
      if (typeof workspace?.attachSession === 'function' && (!hasWorktree || (inRepoPool && canSwitchWorkingDir))) {
        try { await workspace.attachSession(sessionId); } catch {}
      }
    }

    if (!agent?.session) {
      throw new Error(`Unable to initialize standard DSH session for ${sessionKey}`);
    }
    this.observeAgent(agent);
    if (hasWorktree) {
      await enterSessionWorktree({ ctx: this.ctx, agent, worktreeInfo, signal });
    }

    try {
      const titleSvc = this.ctx?.get?.('sessionTitle');
      if (typeof titleSvc?.rename === 'function') {
        titleSvc.rename(agent.session, title);
      } else if (typeof sessionController?.rename === 'function') {
        await sessionController.rename({ sessionId, title });
      }
    } catch {
      // Session title rename is best-effort.
    }

    if (typeof this.store?.bindItemRoleSession === 'function') {
      await this.store.bindItemRoleSession({ itemId: item.id, key: bindKey, sessionId });
    }
    return { sessionId, agent, reused: false, workspace };
  }

  async configureSession({ agent, sessionId, routeConfig, permissionPreset, signal }) {
    agent.model?.select?.(routeConfig);
    const commands = this.ctx?.get?.('commands');
    if (typeof commands?.execute === 'function') {
      try {
        await commands.execute(agent, `/permission ${permissionPreset}`, [], signal);
      } catch {
        const presets = this.ctx?.get?.('permissionPresets');
        if (typeof presets?.set === 'function') {
          try { presets.set(agent.session, permissionPreset); } catch {}
        }
      }
    } else {
      const presets = this.ctx?.get?.('permissionPresets');
      if (typeof presets?.set === 'function') {
        try { presets.set(agent.session, permissionPreset); } catch {}
      }
    }
    await this.ctx?.workingDirectory?.ensure?.(agent).catch?.(() => {});
  }

  buildStagePrompt({ run, node, item, team, profile, inputs, upstreamArtifacts, reused, isSingleExec, isKanbanStage = false, needsVerdict, gitInfo = null }) {
    const reworkCount = Number(item?.reworkCount ?? 0);
    const reworkInstructions = String(item?.reworkInstructions ?? '').trim();
    const upstreamText = upstreamSummaryText(inputs, upstreamArtifacts);
    const explicitCtx = contextPromptText(run);
    const isReadOnlyStage = team.policy?.mode === 'analysis' || Boolean(node.config?.readOnly);
    const gitBlock = formatGitPromptSection(gitInfo, { readOnly: isReadOnlyStage });
    const policyLabel = isReadOnlyStage
      ? 'Только чтение и анализ (без изменения файлов и без shell-команд)'
      : team.policy?.mode === 'project-edit'
        ? 'Правка файлов проекта в пределах рабочей папки (без shell-команд)'
        : 'Доверенное автономное выполнение команд и тестов без запроса подтверждения в чате (используй ask_user_question только при реальной нехватке критичных требований задачи)';
    const hasConsultPeers = (!isSingleExec || isKanbanStage) && (team.roles?.length ?? 0) > 1;
    const footerLines = [
      needsVerdict
        ? 'Для вынесения вердикта проверки можно вызвать инструмент studio_stage_result({ pass: true|false, summary: "..." }) ИЛИ завершить ответ строкой VERDICT: PASS либо VERDICT: REWORK.'
        : 'Оформи итоговый ответ прямо в этом диалоге (структурированный Markdown с конкретными путями/фактами). При желании можно дополнительно приложить артефакты через studio_stage_result.',
      hasConsultPeers
        ? `Доступные роли для консультации через studio_consult_teammate: ${[team.coordinator, ...team.roles].map(r => r.name).filter(n => n !== profile.name).join(', ')}.`
        : '',
    ].filter(Boolean);

    if (reused) {
      return [
        reworkInstructions
          ? `🔄 Возврат на доработку (раунд ${Math.max(1, reworkCount)}) в рамках существующего диалога.\nЭтап: ${node.label || node.id} · Роль: ${profile.title || profile.name}\n\nЧто нужно доработать:\n${reworkInstructions}`
          : `▶ Новый проход этапа «${node.label || node.id}» в этом же диалоге.\nРоль: ${profile.title || profile.name}\nПолитика доступа: ${policyLabel}`,
        gitBlock || '',
        node.config?.prompt ? `Инструкция этапа:\n${node.config.prompt}` : '',
        upstreamText || '',
        footerLines.join('\n'),
      ].filter(Boolean).join('\n\n');
    }

    return [
      `Ты выполняешь роль «${profile.title || profile.name}» (${profile.name}) в команде «${team.name}».`,
      `Инструкция роли:\n${profile.prompt}`,
      `Политика доступа: ${policyLabel}. Рабочая папка: ${gitInfo?.worktreePath ?? capturedContext(run)?.projectRoot ?? item.cwd}.`,
      gitBlock || '',
      `Задача: ${item.title}\n\n${item.description || ''}`.trim(),
      item.criteria ? `Критерии приёмки:\n${item.criteria}` : '',
      node.config?.prompt ? `Этап «${node.label || node.id}»:\n${node.config.prompt}` : '',
      explicitCtx || '',
      upstreamText || '',
      footerLines.join('\n'),
    ].filter(Boolean).join('\n\n');
  }

  async dispatchPrompt({ agent, sessionId, prompt, attemptId, signal, sourceKind = 'user' }) {
    const request = {
      sessionId,
      requestId: `ts-${attemptId}-${randomUUID().slice(0, 6)}`,
      mode: 'queue',
      content: [{ type: 'text', text: prompt }],
    };
    const effSignal = signal ?? new AbortController().signal;
    const gateway = this.ctx?.get?.('typertGateway');
    if (typeof gateway?.invoke === 'function') {
      await gateway.invoke({
        namespace: 'session',
        method: 'prompt',
        args: { request },
        peer: this.ownerPeer,
        signal: effSignal,
      });
      return;
    }
    const sessionController = this.ctx?.get?.('sessionController');
    if (typeof sessionController?.prompt === 'function') {
      await sessionController.prompt(request, effSignal);
      return;
    }
    agent.followup({
      content: [{ type: 'text', text: prompt }],
      source: { kind: sourceKind },
    });
  }

  async waitForTurn({ entry, agent, baselineTurnSeq, baselineCompletedSeq, timeoutMs, isReadOnly }) {
    let sawRunning = false;
    let sawIdleAfterPrompt = false;
    let sawProjectionTurn = false;
    let totalActiveMs = 0;
    let idleElapsedMs = 0;
    let lastTick = Date.now();
    let lastWaitingKey = '';
    let lastActivityKey = '';
    const maxWallMs = timeoutMs < 60_000 ? timeoutMs * 2 : Math.max(timeoutMs * 4, 7_200_000);

    let statusOff = null;
    if (typeof agent?.ctx?.on === 'function') {
      statusOff = agent.ctx.on('agent/status', ({ status }) => {
        if (status && status !== 'idle') sawRunning = true;
        if (status === 'idle' && sawRunning) sawIdleAfterPrompt = true;
      });
    }

    const syncWaiting = nextWaiting => {
      const nextKey = nextWaiting ? JSON.stringify(nextWaiting) : '';
      if (nextKey === lastWaitingKey) return nextWaiting;
      lastWaitingKey = nextKey;
      if (nextWaiting) {
        this.waitingChatByItem.set(entry.itemId, {
          sessionId: entry.sessionId,
          nodeId: entry.nodeId,
          role: entry.role,
          ...nextWaiting,
        });
        this.setExternalWait?.(entry.runId, true);
      } else {
        this.waitingChatByItem.delete(entry.itemId);
        this.setExternalWait?.(entry.runId, false);
      }
      this.onChatActivity({ runId: entry.runId, itemId: entry.itemId, waiting: nextWaiting });
      return nextWaiting;
    };

    try {
      while (true) {
        if (this.closed || entry.signal?.aborted) {
          try { agent.cancel?.({ kind: 'user' }); } catch {}
          throw abortError(entry.signal?.reason?.message || 'Execution cancelled');
        }

        const now = Date.now();
        const waiting = syncWaiting(this.readWaitingState(agent));
        if (!waiting) {
          const delta = now - lastTick;
          idleElapsedMs += delta;
          totalActiveMs += delta;
        }
        lastTick = now;

        const traceState = this.readTraceState(agent.session);
        let tok = 0;
        try {
          const usage = this.ctx?.sessionProjections?.stateOf?.(agent.session, 'tokenUsage');
          tok = Number(usage?.totalTokens ?? usage?.outputTokens ?? 0) || 0;
        } catch {}
        const activityKey = `${traceState.activitySeq ?? 0}:${traceState.turnSeq ?? 0}:${traceState.completedTurnSeq ?? 0}:${(traceState.lastText ?? '').length}:${tok}`;
        if (lastActivityKey === '') {
          lastActivityKey = activityKey;
        } else if (activityKey !== lastActivityKey) {
          lastActivityKey = activityKey;
          idleElapsedMs = 0;
          this.onActivity?.(entry.runId, timeoutMs + 60_000);
        }

        if (traceState.turnSeq > baselineTurnSeq || traceState.completedTurnSeq > baselineCompletedSeq) {
          sawProjectionTurn = true;
        }
        if (traceState.running || (agent.status && agent.status !== 'idle')) {
          sawRunning = true;
        }

        const settledByProjection = sawProjectionTurn &&
          traceState.completedTurnSeq > baselineCompletedSeq &&
          !traceState.running &&
          (agent.status ?? 'idle') === 'idle';
        const settledByFallback = !sawProjectionTurn &&
          sawIdleAfterPrompt &&
          (agent.status ?? 'idle') === 'idle';

        if (settledByProjection || settledByFallback) {
          if (traceState.error) {
            const err = new Error(`${entry.role} (${entry.route.provider}/${entry.route.model}): ${formatRuntimeError(traceState.error)}`);
            const noWriteEffects = isReadOnly || (traceState.writeToolCallCount ?? 0) === 0;
            if (noWriteEffects) err.retrySafe = true;
            throw err;
          }
          return {
            text: String(traceState.lastText ?? '').trim(),
            route: traceState.route ?? entry.route,
          };
        }

        if (idleElapsedMs >= timeoutMs || totalActiveMs >= maxWallMs) {
          try { agent.cancel?.({ kind: 'user' }); } catch {}
          const limitSec = Math.round((totalActiveMs >= maxWallMs ? maxWallMs : timeoutMs) / 1000);
          const err = new Error(`${entry.role}: превышен лимит времени (${limitSec}с)`);
          const noEffectsAtAll = isReadOnly || ((traceState.writeToolCallCount ?? 0) === 0 && (traceState.toolCallCount ?? 0) === 0);
          if (noEffectsAtAll) err.retrySafe = true;
          throw err;
        }

        await sleep(this.pollIntervalMs);
      }
    } finally {
      if (lastWaitingKey !== '') syncWaiting(null);
      statusOff?.();
    }
  }

  async consultTeammate(callerEntry, args) {
    const team = callerEntry.team;
    const maxConsults = Math.max(1, Math.min(Number(team?.limits?.maxMessages ?? 4) || 4, 6));
    if (callerEntry.consultCount >= maxConsults) {
      return { ok: false, error: `Consultation limit reached (${maxConsults} per stage)` };
    }
    const targetRaw = String(args?.targetRole ?? '').trim();
    const candidates = [team.coordinator, ...(team.roles ?? [])].filter(Boolean);
    const target = candidates.find(r => r.name === targetRaw) ??
      candidates.find(r => r.title && r.title.toLowerCase() === targetRaw.toLowerCase());
    if (!target) {
      return { ok: false, error: `Unknown teammate role: ${targetRaw}` };
    }
    callerEntry.consultCount += 1;
    const question = String(args?.question ?? '').trim().slice(0, 4000);
    const liveItem = this.store.get('items', callerEntry.itemId);
    const routeConfig = await this.normalizeMemberRoute(target);
    const sessionKey = target.name;
    const { sessionId, agent } = await this.ensureSession({
      item: liveItem,
      projectRoot: callerEntry.projectRoot,
      worktreeInfo: callerEntry.worktreeInfo ?? null,
      sessionKey,
      title: `📋 ${cleanTitle(liveItem.title, 80)} · ${cleanTitle(target.title || target.name, 32)}`,
      signal: callerEntry.signal,
    });

    const currentRun = this.store.get('runs', callerEntry.runId);
    if (!(currentRun.executionSessions ?? []).some(s => s.sessionId === sessionId)) {
      await this.onEvent({
        runId: callerEntry.runId,
        type: 'driver_session',
        detail: {
          sessionId,
          rootSessionId: sessionId,
          nodeId: callerEntry.nodeId,
          attemptId: callerEntry.attemptId,
          inputHash: callerEntry.inputHash,
          member: target.name,
          role: target.name,
          ...routeConfig,
          boundAt: Date.now(),
        },
      });
    }

    const permissionPreset = resolvePermissionPreset(this.ctx, { readOnly: true, policyMode: 'analysis', tools: target.tools });
    await this.configureSession({ agent, sessionId, routeConfig, permissionPreset, signal: callerEntry.signal });

    const beforeTrace = this.readTraceState(agent.session);
    const consultEntry = {
      runId: callerEntry.runId,
      itemId: callerEntry.itemId,
      nodeId: callerEntry.nodeId,
      attemptId: callerEntry.attemptId,
      inputHash: callerEntry.inputHash,
      sessionId,
      role: target.name,
      route: routeConfig,
      team,
      projectRoot: callerEntry.projectRoot,
      signal: callerEntry.signal,
      depth: 1,
      consultCount: 0,
      submittedResult: null,
    };
    this.activeStagesBySession.set(sessionId, consultEntry);
    try {
      const prompt = [
        `Коллега с ролью «${callerEntry.role}» обращается к тебе за консультацией по задаче «${liveItem.title}».`,
        `Роль: ${target.title || target.name}\n${target.prompt}`,
        `Вопрос:\n${question}`,
        'Ответь кратко и по существу (доступен только режим чтения).',
      ].join('\n\n');
      await this.dispatchPrompt({ agent, sessionId, prompt, attemptId: `${callerEntry.attemptId}-c${callerEntry.consultCount}`, signal: callerEntry.signal });
      const settled = await this.waitForTurn({
        entry: consultEntry,
        agent,
        baselineTurnSeq: beforeTrace.turnSeq ?? 0,
        baselineCompletedSeq: beforeTrace.completedTurnSeq ?? 0,
        timeoutMs: Math.min(Math.max(Number(team?.limits?.timeoutSeconds ?? 180), 60), 300) * 1000,
        isReadOnly: true,
      });
      return {
        ok: true,
        role: target.name,
        sessionId,
        answer: consultEntry.submittedResult?.summary || settled.text || '[ответ без текста]',
      };
    } finally {
      this.activeStagesBySession.delete(sessionId);
    }
  }

  async execute({ run, node, attemptId, inputHash, inputs, signal, validateOutput }) {
    if (this.closed) throw new Error('SessionFirstDriver is unloading');
    signal.throwIfAborted();
    const manifest = capturedContext(run);
    const projectRoot = manifest?.projectRoot ?? run.snapshot.item.cwd;
    const team = run.snapshot.team;
    const { memberName, profile, isSingleExec } = this.resolveExecutionRole({ run, node, team });
    const liveItem = this.store.get('items', run.itemId);
    const worktreeInfo = run.git ?? liveItem.worktreeState ?? null;
    const sessionMode = node.config?.sessionMode;
    const isKanbanStage = Boolean(sessionMode || node.config?.columnId);
    let sessionKey;
    let bindKey;
    let forceFresh = false;
    let sessionTitle;
    if (sessionMode === 'fresh') {
      sessionKey = `${safeId(node.config?.columnId || profile.name, 16)}-${safeId(attemptId, 8)}`;
      bindKey = profile.name;
      forceFresh = true;
      sessionTitle = `📋 ${cleanTitle(liveItem.title, 72)} · ${cleanTitle(node.label || profile.title || profile.name, 36)}`;
    } else if (sessionMode === 'reuse_role') {
      sessionKey = profile.name;
      bindKey = profile.name;
      sessionTitle = `📋 ${cleanTitle(liveItem.title, 72)} · ${cleanTitle(node.label || profile.title || profile.name, 36)}`;
    } else if (sessionMode === 'reuse_card') {
      sessionKey = 'primary';
      bindKey = 'primary';
      sessionTitle = `📋 ${cleanTitle(liveItem.title, 110)}`;
    } else {
      sessionKey = isSingleExec ? 'primary' : profile.name;
      bindKey = sessionKey;
      sessionTitle = isSingleExec
        ? `📋 ${cleanTitle(liveItem.title, 110)}`
        : `📋 ${cleanTitle(liveItem.title, 80)} · ${cleanTitle(profile.title || profile.name, 32)}`;
    }

    const isReadOnly = Boolean(node.config?.readOnly) || team.policy?.mode === 'analysis';
    let routeConfig;
    let sessionId;
    let agent;
    let reused;
    try {
      routeConfig = await this.normalizeMemberRoute(profile);
      ({ sessionId, agent, reused } = await this.ensureSession({
        item: liveItem,
        projectRoot,
        worktreeInfo,
        sessionKey,
        bindKey,
        forceFresh,
        title: sessionTitle,
        signal,
      }));

      const currentRun = this.store.get('runs', run.id);
      if (!(currentRun.executionSessions ?? []).some(s => s.sessionId === sessionId)) {
        await this.onEvent({
          runId: run.id,
          type: 'driver_session',
          detail: {
            sessionId,
            rootSessionId: sessionId,
            nodeId: node.id,
            attemptId,
            inputHash,
            member: memberName,
            role: profile.name,
            ...routeConfig,
            boundAt: Date.now(),
          },
        });
      }

      const permissionPreset = resolvePermissionPreset(this.ctx, {
        readOnly: isReadOnly,
        policyMode: team.policy?.mode,
        tools: profile.tools,
      });
      await this.configureSession({ agent, sessionId, routeConfig, permissionPreset, signal });
    } catch (err) {
      if (!signal?.aborted && err && typeof err === 'object' && !err.uncertain) {
        err.retrySafe = true;
      }
      throw err;
    }

    const upstreamRefs = Array.isArray(inputs?._upstreamArtifacts) ? inputs._upstreamArtifacts : [];
    const loadedArtifacts = [];
    for (const ref of upstreamRefs.slice(0, 6)) {
      try {
        const rec = this.artifactRead
          ? await this.artifactRead({ id: ref.id, runId: run.id, nodeId: node.id, attemptId })
          : this.store.getArtifact(ref.id);
        if (rec) loadedArtifacts.push(rec);
      } catch {
        // Ignore unreadable upstream artifact ref.
      }
    }

    const needsVerdict = (run.snapshot?.workflow?.nodes ?? []).some(
      n => n.type === 'condition' && n.config?.sourceNodeId === node.id,
    );
    const prompt = this.buildStagePrompt({
      run,
      node,
      item: liveItem,
      team,
      profile,
      inputs,
      upstreamArtifacts: loadedArtifacts,
      reused,
      isSingleExec,
      isKanbanStage,
      needsVerdict,
      gitInfo: worktreeInfo,
    });

    const beforeTrace = this.readTraceState(agent.session);
    const hasWrite = !isReadOnly && (profile.tools ?? []).some(t => ['write', 'edit', 'pwsh'].includes(t));
    const rawCfgTimeout = Number(team?.limits?.timeoutSeconds ?? 0) || 0;
    const timeoutSeconds = rawCfgTimeout > 0 && rawCfgTimeout < 60
      ? rawCfgTimeout
      : Math.max(rawCfgTimeout, hasWrite ? 1800 : 900);

    const entry = {
      id: `${run.id}:${node.id}:${attemptId}`,
      runId: run.id,
      itemId: run.itemId,
      nodeId: node.id,
      attemptId,
      inputHash,
      sessionId,
      role: profile.name,
      route: routeConfig,
      team,
      projectRoot,
      worktreeInfo,
      signal,
      depth: 0,
      consultCount: 0,
      submittedResult: null,
    };
    this.executions.set(entry.id, entry);
    this.activeStagesBySession.set(sessionId, entry);
    this.onProgress({
      runId: run.id,
      nodeId: node.id,
      attemptId,
      steps: 1,
      messages: [],
      effects: [],
      members: [{
        id: sessionId,
        name: memberName,
        role: profile.name,
        model: routeConfig,
        status: 'running',
        error: null,
      }],
    });

    try {
      await this.dispatchPrompt({ agent, sessionId, prompt, attemptId, signal });
      const settled = await this.waitForTurn({
        entry,
        agent,
        baselineTurnSeq: beforeTrace.turnSeq ?? 0,
        baselineCompletedSeq: beforeTrace.completedTurnSeq ?? 0,
        timeoutMs: timeoutSeconds * 1000,
        isReadOnly,
      });

      const submitted = entry.submittedResult;
      const chatText = String(submitted?.summary || settled.text || '').trim();
      const pass = parseVerdictPass(settled.text, submitted, true);
      let validatedOutput = null;
      if (typeof validateOutput === 'function') {
        const candidate = {
          result: chatText.slice(0, 16000) || '[выполнено без текста]',
          sessionId,
          role: profile.name,
          ...(submitted?.output && typeof submitted.output === 'object' ? submitted.output : {}),
          pass,
        };
        const checked = await validateOutput(candidate);
        if (checked !== undefined) validatedOutput = jsonClone(checked);
      }
      const { output, artifacts: collected } = buildAdoptedStageArtifactsAndOutput({
        node,
        team,
        roleName: profile.name,
        roleTitle: profile.title || '',
        sessionId,
        attemptId,
        chatText: settled.text || '',
        submitted,
        validatedOutput,
      });

      this.onProgress({
        runId: run.id,
        nodeId: node.id,
        attemptId,
        steps: 1,
        messages: [],
        effects: [],
        members: [{
          id: sessionId,
          name: memberName,
          role: profile.name,
          model: settled.route ?? routeConfig,
          status: 'idle',
          error: null,
        }],
      });

      return { output, artifacts: collected };
    } finally {
      this.activeStagesBySession.delete(sessionId);
      this.executions.delete(entry.id);
    }
  }

  async send(runId, content, target = 'lead', attribution = { kind: 'user' }) {
    const active = [...this.executions.values()].filter(e => e.runId === runId && e.depth === 0);
    if (active.length !== 1) throw new Error('Choose a unique active stage before sending a message');
    const entry = active[0];
    const agent = this.ctx?.agents?.get?.(entry.sessionId);
    if (!agent) throw new Error('Active session agent is unavailable');
    const prefix = attribution?.kind === 'user' ? 'User' : `Origin chat ${attribution?.senderId ?? ''}`;
    const text = `[${prefix} clarification -> ${target}]\n${String(content ?? '').slice(0, 16000)}`;
    await this.dispatchPrompt({
      agent,
      sessionId: entry.sessionId,
      prompt: text,
      attemptId: `msg-${randomUUID().slice(0, 8)}`,
      signal: entry.signal,
      sourceKind: attribution?.kind ?? 'user',
    });
    return { accepted: true, sessionId: entry.sessionId };
  }

  async archiveItemSessions(item) {
    const registry = this.ctx?.get?.('workspaceRegistry');
    if (typeof registry?.archiveSession !== 'function' || !item) return;
    const ids = new Set(Object.values(item.roleSessions ?? {}));
    for (const runId of item.history ?? []) {
      try {
        const run = this.store.get('runs', runId);
        for (const s of run.executionSessions ?? []) {
          if (s?.sessionId) ids.add(s.sessionId);
        }
      } catch {}
    }
    if (item.originSessionId) ids.delete(item.originSessionId);
    for (const sid of ids) {
      if (!String(sid).startsWith('card-')) continue;
      try {
        await registry.archiveSession(sid, { stopActivity: false });
      } catch {
        // Ignore unknown/active session archive failures.
      }
    }
  }

  async close() {
    this.closed = true;
    try { await this.ownerPeer.dispose(); } catch {}
    for (const entry of this.executions.values()) {
      const agent = this.ctx?.agents?.get?.(entry.sessionId);
      try { agent?.cancel?.({ kind: 'user' }); } catch {}
    }
    this.executions.clear();
    this.activeStagesBySession.clear();
    this.waitingChatByItem.clear();
    this.activeChatByItem.clear();
    for (const dispose of this.agentDisposers) {
      try { dispose(); } catch {}
    }
    this.agentDisposers.clear();
    for (const dispose of this.disposers.reverse()) {
      try { await dispose(); } catch {}
    }
    this.disposers = [];
    if (this.sessionTrace?.dispose) {
      try { await this.sessionTrace.dispose(); } catch {}
      this.sessionTrace = null;
    }
  }
}
