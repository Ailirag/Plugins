import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { jsonClone, contentHash, wrapProjectionHandle, normalizeCwdKey } from './definitions.js';
import { capturedContext } from './contexts.js';
import { resolveTeamMemberProfile } from './pipeline-recipes.js';
import { enterSessionWorktree, formatGitPromptSection } from './git-worktree.js';
import { resolveStageAgentPolicy, isReadOnlyBlockedMcpTool } from './policy-tools.js';

export const SESSION_FIRST_BACKEND = Object.freeze({ id: 'session-first-v1', version: 1 });

const MAX_ARTIFACT_CONTENT_BYTES = 96 * 1024;
const UPSTREAM_ARTIFACT_INLINE_CHARS = 16000;
const UPSTREAM_TOTAL_MAX_CHARS = 40000;
const ARTIFACT_TYPES = Object.freeze(['spec', 'design', 'tasks', 'report', 'result']);
const NON_WRITE_TOOL_NAMES = new Set(['read', 'glob', 'grep', 'ask_user_question', 'studio_consult_teammate', 'studio_stage_result', 'studio_read_artifact']);

export function spendOf(ctx, session) {
  try {
    const usage = ctx?.sessionProjections?.stateOf?.(session, 'tokenUsage');
    if (!usage) return 0;
    const totals = usage?.totals;
    if (totals && typeof totals === 'object') {
      const sum = (totals.uncachedInputTokens ?? 0)
        + (totals.cacheReadTokens ?? 0)
        + (totals.cacheWriteTokens ?? 0)
        + (totals.outputTokens ?? 0);
      if (sum > 0) return sum;
    }
    return Number(usage?.totalTokens ?? usage?.outputTokens ?? 0) || 0;
  } catch {
    return 0;
  }
}

export function resolveStageForNode(run, nodeId) {
  const stages = run?.snapshot?.workflow?.stages ?? [];
  for (const stage of stages) {
    if (!stage?.id) continue;
    if (nodeId === stage.id || nodeId === `${stage.id}-lead-gate` || nodeId === `${stage.id}-join`) {
      return stage;
    }
    if (stage.mode === 'parallel' && Array.isArray(stage.roles)) {
      for (let i = 1; i <= stage.roles.length; i += 1) {
        if (nodeId === `${stage.id}-${i}`) return stage;
      }
    }
  }
  return null;
}

export function resolveCriteriaVisibility({ run, node, item, profile }) {
  const nodeId = String(node?.id ?? '');
  if (
    nodeId === 'lead-plan'
    || nodeId === 'lead-synthesis'
    || nodeId === 'final-gate'
    || /-lead-gate(?:-\d+)?$/i.test(nodeId)
    || profile?.name === 'lead'
  ) {
    return 'all';
  }
  const stage = resolveStageForNode(run, nodeId);
  const rawStageVis = stage?.criteriaVisibility ?? node?.config?.criteriaVisibility ?? 'inherit';
  if (rawStageVis === 'inherit') {
    const itemDefault = item?.externalTaskId ? 'lead_only' : 'all';
    return item?.criteriaVisibility && item.criteriaVisibility !== 'inherit'
      ? item.criteriaVisibility
      : itemDefault;
  }
  return rawStageVis;
}

function applyAgentToolPolicy(agentCtx, policy, roleName, { maxSteps = 0 } = {}) {
  if (!agentCtx?.tools || !policy) return;
  let restrictable = null;
  try {
    restrictable = agentCtx.tools.view?.(agentCtx.agent)?.restrictableNames ?? null;
  } catch {
    restrictable = null;
  }
  const stepLimit = Number.isFinite(Number(maxSteps)) && Number(maxSteps) > 0 ? Math.trunc(Number(maxSteps)) : 0;
  let observedSteps = 0;
  const checkStepGuard = name => {
    if (stepLimit <= 0) return undefined;
    if (name === 'studio_stage_result' || name === 'ask_user_question') return undefined;
    observedSteps += 1;
    if (observedSteps > stepLimit) {
      return `STEP_LIMIT_EXCEEDED: role "${roleName}" exceeded maxSteps (${stepLimit}); submit final result via studio_stage_result or finish your response`;
    }
    return undefined;
  };
  if (policy.restrictMode === 'deny') {
    const denyList = [...(Array.isArray(policy.deny) ? policy.deny : [])];
    if (policy.isReadOnlyStage && restrictable && typeof restrictable[Symbol.iterator] === 'function') {
      for (const toolName of restrictable) {
        if (isReadOnlyBlockedMcpTool(toolName) && !denyList.includes(toolName)) {
          denyList.push(toolName);
        }
      }
    }
    const effectiveDeny = restrictable instanceof Set
      ? denyList.filter(name => restrictable.has(name))
      : [...denyList];
    if (effectiveDeny.length > 0 && typeof agentCtx.tools.restrict === 'function') {
      try {
        agentCtx.tools.restrict({ deny: effectiveDeny });
      } catch (err) {
        const msg = String(err?.message ?? '');
        if (!msg.includes('unknown global tool')) throw err;
        const badNames = new Set([...msg.matchAll(/"([^"]+)"/g)].map(m => m[1]));
        const retryDeny = effectiveDeny.filter(name => !badNames.has(name));
        if (retryDeny.length > 0) agentCtx.tools.restrict({ deny: retryDeny });
      }
    }
    if (typeof agentCtx.tools.guard === 'function') {
      const denyGuardSet = new Set(denyList);
      agentCtx.tools.guard(exec => {
        const name = String(exec?.name ?? '');
        if (denyGuardSet.has(name) || (policy.isReadOnlyStage && isReadOnlyBlockedMcpTool(name))) {
          return `Tool "${name}" is not permitted for role "${roleName}" in this stage policy`;
        }
        return checkStepGuard(name);
      });
    }
  } else {
    if (typeof agentCtx.tools.restrict === 'function') {
      let effectiveAllow = [...(policy.allow ?? [])];
      if (restrictable instanceof Set) effectiveAllow = effectiveAllow.filter(name => restrictable.has(name));
      try {
        agentCtx.tools.restrict({ allow: effectiveAllow });
      } catch (err) {
        const msg = String(err?.message ?? '');
        if (!msg.includes('unknown global tool')) throw err;
        const badNames = new Set([...msg.matchAll(/"([^"]+)"/g)].map(m => m[1]));
        agentCtx.tools.restrict({ allow: effectiveAllow.filter(name => !badNames.has(name)) });
      }
    }
    if (stepLimit > 0 && typeof agentCtx.tools.guard === 'function') {
      agentCtx.tools.guard(exec => checkStepGuard(String(exec?.name ?? '')));
    }
  }
}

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

function sanitizeJsonControlCharsInStrings(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(sanitizeJsonControlCharsInStrings(text));
    } catch {
      return undefined;
    }
  }
}

function extractJsonObjectAt(raw, braceStart) {
  if (braceStart < 0 || raw[braceStart] !== '{') return null;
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
        const parsed = tryParseJson(raw.slice(braceStart, i + 1));
        return parsed !== undefined ? { parsed, end: i + 1 } : null;
      }
    }
  }
  return null;
}

function verdictDetailsFromObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const reason = typeof obj.reason === 'string' ? obj.reason.slice(0, 500) : '';
  if (typeof obj.pass === 'boolean') return { pass: obj.pass, reason };
  if (typeof obj.decision === 'string') {
    const d = obj.decision.trim().toLowerCase();
    if (['pass', 'accept', 'ok', 'approve', 'approved'].includes(d)) return { pass: true, reason };
    if (['fail', 'rework', 'reject', 'rejected'].includes(d)) return { pass: false, reason };
  }
  return null;
}

function inRanges(index, ranges) {
  for (const [start, end] of ranges) {
    if (index >= start && index < end) return true;
  }
  return false;
}

export function extractLastVerdictSignal(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return null;

  const signals = [];
  const excludedRanges = [];

  for (const match of raw.matchAll(/```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)```/gi)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    excludedRanges.push([start, end]);
    const block = String(match[1] ?? '').trim();
    if (!block) continue;
    const parsed = tryParseJson(block);
    if (parsed !== undefined && parsed && typeof parsed === 'object') {
      const details = verdictDetailsFromObject(parsed);
      if (details) {
        signals.push({ index: start, pass: details.pass, reason: details.reason, source: 'json' });
      }
    }
  }

  for (let i = 0; i < raw.length; i += 1) {
    if (inRanges(i, excludedRanges)) continue;
    if (raw[i] !== '{') continue;
    const extracted = extractJsonObjectAt(raw, i);
    if (!extracted) continue;
    excludedRanges.push([i, extracted.end]);
    const details = verdictDetailsFromObject(extracted.parsed);
    if (details) {
      const before = raw.slice(0, i);
      const prefix = /(?:^|[\s(>*"'`])VERDICT\s*:\s*$/i.exec(before);
      const directiveOffset = prefix ? prefix.index + prefix[0].search(/verdict/i) : null;
      signals.push({
        index: directiveOffset ?? i,
        pass: details.pass,
        reason: details.reason,
        source: directiveOffset !== null ? 'directive' : 'json',
      });
    }
    i = extracted.end - 1;
  }

  for (const match of raw.matchAll(/(?:^|\n)[ \t]*VERDICT\s*:\s*(PASS|ACCEPT|OK|FAIL|REWORK|REJECT)\b/gim)) {
    const rel = match[0].search(/verdict/i);
    const verdictIndex = (match.index ?? 0) + (rel >= 0 ? rel : 0);
    if (inRanges(verdictIndex, excludedRanges)) continue;
    signals.push({
      index: verdictIndex,
      pass: ['PASS', 'ACCEPT', 'OK'].includes(match[1].toUpperCase()),
      reason: '',
      source: 'directive',
    });
  }

  if (signals.length === 0) return null;
  signals.sort((a, b) => a.index - b.index);
  return signals.at(-1);
}

export function parseVerdict(text, submittedResult, options = {}) {
  const { requireExplicit = false, fallback = true } = typeof options === 'boolean'
    ? { requireExplicit: false, fallback: options }
    : (options ?? {});

  const toolReason = String(submittedResult?.reason ?? submittedResult?.summary ?? submittedResult?.output?.reason ?? '').trim();
  if (typeof submittedResult?.pass === 'boolean') {
    return { pass: submittedResult.pass, ...(toolReason ? { reason: toolReason } : {}), explicit: true, verdictMissing: false, source: 'tool' };
  }
  if (typeof submittedResult?.output?.pass === 'boolean') {
    return { pass: submittedResult.output.pass, ...(toolReason ? { reason: toolReason } : {}), explicit: true, verdictMissing: false, source: 'tool' };
  }
  const toolDecision = verdictDetailsFromObject({ decision: submittedResult?.decision ?? submittedResult?.output?.decision });
  if (toolDecision) {
    return { pass: toolDecision.pass, ...(toolReason ? { reason: toolReason } : {}), explicit: true, verdictMissing: false, source: 'tool' };
  }

  const signal = extractLastVerdictSignal(text);
  if (signal) {
    return { pass: signal.pass, ...(signal.reason ? { reason: signal.reason } : {}), explicit: true, verdictMissing: false, source: signal.source };
  }
  const summaryText = typeof submittedResult?.summary === 'string'
    ? submittedResult.summary
    : (typeof submittedResult?.output?.summary === 'string' ? submittedResult.output.summary : '');
  const summarySignal = summaryText ? extractLastVerdictSignal(summaryText) : null;
  if (summarySignal) {
    const fallbackReason = summarySignal.reason || toolReason;
    return { pass: summarySignal.pass, ...(fallbackReason ? { reason: fallbackReason } : {}), explicit: true, verdictMissing: false, source: summarySignal.source };
  }

  if (requireExplicit) {
    return { pass: false, explicit: false, verdictMissing: true, source: null };
  }
  return { pass: Boolean(fallback), explicit: false, verdictMissing: false, source: 'fallback' };
}

export function parseVerdictPass(text, submittedResult, fallbackOrOptions = true) {
  return parseVerdict(text, submittedResult, fallbackOrOptions).pass;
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

function stripStartCriteriaDeep(value, parentKey = '', seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => stripStartCriteriaDeep(item, '', seen));
  if (seen.has(value)) return value;
  seen.add(value);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (parentKey === 'start' && k === 'criteria') continue;
    out[k] = stripStartCriteriaDeep(v, k, seen);
  }
  return out;
}

export function sanitizeInputsForPrompt(inputs, { hideCriteria = false } = {}) {
  const baseEntries = Object.entries(inputs ?? {}).filter(([k]) => k !== '_upstreamArtifacts');
  const raw = Object.fromEntries(baseEntries);
  return hideCriteria ? stripStartCriteriaDeep(raw, '', new WeakSet()) : raw;
}

export function upstreamSummaryText(inputs, artifacts, { hideCriteria = false, inlineLimit = UPSTREAM_ARTIFACT_INLINE_CHARS, totalLimit = UPSTREAM_TOTAL_MAX_CHARS } = {}) {
  const sections = [];
  if (Array.isArray(artifacts) && artifacts.length > 0) {
    sections.push('Артефакты предыдущих этапов (для полного чтения длинных артефактов используй studio_read_artifact({ id, offset?, limit? })):');
    for (const art of artifacts.slice(0, 8)) {
      const fullText = String(art.content ?? '').trim();
      if (fullText.length > inlineLimit) {
        const snippet = fullText.slice(0, inlineLimit);
        sections.push(
          `### ${art.title || art.type} (${art.id}) [${fullText.length} chars]\n${snippet}\n\n[TRUNCATED: показаны первые ${inlineLimit} из ${fullText.length} символов. Вызови studio_read_artifact({ id: "${art.id}", offset: ${inlineLimit} }) для чтения продолжения.]`
        );
      } else {
        sections.push(`### ${art.title || art.type} (${art.id})\n${fullText}`);
      }
    }
  }
  const cleanInputs = sanitizeInputsForPrompt(inputs, { hideCriteria });
  if (Object.keys(cleanInputs).length > 0) {
    const encoded = JSON.stringify(cleanInputs, null, 2);
    if (encoded && encoded !== '{}') {
      sections.push(`Выходы предыдущих узлов:\n${encoded.slice(0, 16000)}`);
    }
  }
  const combined = sections.join('\n\n');
  if (combined.length > totalLimit) {
    const notice = `\n\n[TRUNCATED: общий блок контекста превысил ${totalLimit} символов (всего ${combined.length}). Для полного чтения артефактов используй studio_read_artifact({ id }).]`;
    return combined.slice(0, Math.max(0, totalLimit - notice.length)) + notice;
  }
  return combined;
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
  needsVerdict = false,
}) {
  const rawText = String(submitted?.summary || chatText || '').trim();
  const verdict = parseVerdict(chatText, submitted, { requireExplicit: needsVerdict, fallback: true });
  let output = validatedOutput ?? {
    result: rawText.slice(0, 16000) || '[выполнено без текста]',
    ...(sessionId ? { sessionId } : {}),
    role: roleName,
    ...(adoptedFromChat ? { adoptedFromChat: true } : {}),
    ...(submitted?.output && typeof submitted.output === 'object' ? submitted.output : {}),
    pass: verdict.pass,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    ...(verdict.verdictMissing ? { verdictMissing: true } : {}),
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
  const missingRequired = (node?.config?.requiredArtifacts ?? []).filter(reqType => !covered.has(reqType));
  if (missingRequired.length > 0) {
    const err = new Error(`REQUIRED_ARTIFACTS_MISSING: stage "${node?.label || node?.id || roleName}" requires explicit artifacts [${missingRequired.join(', ')}] via studio_stage_result`);
    err.code = 'REQUIRED_ARTIFACTS_MISSING';
    err.noRetry = true;
    err.retrySafe = true;
    throw err;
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
    onBudgetProgress = async () => {},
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
    this.onBudgetProgress = onBudgetProgress;
    this.pollIntervalMs = pollIntervalMs;
    this.executions = new Map();
    this.activeStagesBySession = new Map();
    this.inFlightTokensByEntry = new Map();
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
      this.sessionTrace = wrapProjectionHandle(this.ctx.sessionProjections, 'sessionStudioTrace', await this.ctx.sessionProjections.register({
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
      }));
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
            if (!cardScope(exec)) {
              return { ok: false, error: 'NOT_CARD_SESSION: studio_stage_result is only available inside a Team Studio card session.' };
            }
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
        });
        if (typeof disposeStageResult === 'function') this.disposers.push(disposeStageResult);
      } catch {
        // Already registered in shared test registry.
      }

      try {
        const disposeReadArtifact = this.ctx.tools.register({
          name: 'studio_read_artifact',
          description: 'Read full or paginated content of an artifact from the current Team Studio run by artifact id (read-only).',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['id'],
            properties: {
              id: { type: 'string', description: 'Artifact ID from the current run (as shown in upstream artifacts summary).' },
              offset: { type: 'integer', minimum: 0, description: 'Character offset to start reading from (default 0).' },
              limit: { type: 'integer', minimum: 256, maximum: 40000, description: 'Max characters to return (default 24000, max 40000).' },
            },
          },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async (args, exec) => {
            if (!cardScope(exec)) {
              return { ok: false, error: 'NOT_CARD_SESSION: studio_read_artifact is only available inside a Team Studio card session.' };
            }
            if (!args || typeof args !== 'object' || Array.isArray(args)) {
              return { ok: false, error: 'INVALID_INPUT: studio_read_artifact requires an object { id, offset?, limit? }' };
            }
            const artifactId = typeof args.id === 'string' ? args.id.trim() : '';
            if (!artifactId) {
              return { ok: false, error: 'INVALID_INPUT: missing or invalid required field "id" (expected non-empty string)' };
            }
            const rawOffset = args.offset === undefined ? 0 : Number(args.offset);
            if (!Number.isInteger(rawOffset) || rawOffset < 0) {
              return { ok: false, error: 'INVALID_INPUT: field "offset" must be a non-negative integer' };
            }
            const rawLimit = args.limit === undefined ? 24000 : Number(args.limit);
            if (!Number.isInteger(rawLimit) || rawLimit < 256 || rawLimit > 40000) {
              return { ok: false, error: 'INVALID_INPUT: field "limit" must be an integer between 256 and 40000' };
            }
            const sid = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '');
            const active = this.activeStagesBySession.get(sid);
            if (!active) {
              return { ok: false, error: 'NO_ACTIVE_STAGE: studio_read_artifact is only available during an active Team Studio stage' };
            }
            let rec = null;
            try {
              rec = this.artifactRead
                ? await this.artifactRead({ id: artifactId, runId: active.runId, nodeId: active.nodeId, attemptId: active.attemptId })
                : this.store?.getArtifact?.(artifactId);
            } catch {
              rec = null;
            }
            if (!rec || rec.runId !== active.runId) {
              return { ok: false, error: `ARTIFACT_NOT_FOUND: artifact "${artifactId}" is not available in the current run` };
            }
            const full = String(rec.content ?? '');
            const chunk = full.slice(rawOffset, rawOffset + rawLimit);
            const nextOffset = rawOffset + chunk.length;
            return {
              ok: true,
              value: {
                id: rec.id,
                type: rec.type,
                title: rec.title,
                totalChars: full.length,
                offset: rawOffset,
                returnedChars: chunk.length,
                hasMore: nextOffset < full.length,
                ...(nextOffset < full.length ? { nextOffset } : {}),
                sha256: contentHash(full),
                content: chunk,
              },
            };
          },
        });
        if (typeof disposeReadArtifact === 'function') this.disposers.push(disposeReadArtifact);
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
            if (!cardScope(exec)) {
              return { ok: false, error: 'NOT_CARD_SESSION: studio_consult_teammate is only available inside a Team Studio card session.' };
            }
            const sid = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '');
            const active = this.activeStagesBySession.get(sid);
            if (!active || active.depth > 0) {
              return { ok: false, error: 'Consultations are only available from a top-level active card stage.' };
            }
            return this.consultTeammate(active, args);
          },
        });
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
      const nodeId = String(node.id ?? '');
      const isLeadNode = nodeId === 'lead-plan' || nodeId === 'lead-synthesis' || nodeId === 'final-gate' || /-lead-gate(?:-\d+)?$/i.test(nodeId);
      const stage = resolveStageForNode(run, nodeId);
      const stageRoles = run?.snapshot?.item?.stageRoles ?? {};
      const desiredRole = isLeadNode ? node.config.role : (stageRoles[stage?.id] || stageRoles[nodeId] || node.config.role);
      const resolved = resolveTeamMemberProfile(team, desiredRole, {
        readOnly: Boolean(node.config.readOnly),
        allowFallback: true,
      });
      if (!resolved?.profile) throw new Error(`Role not found in published team: ${desiredRole}`);
      return {
        memberName: resolved.name || desiredRole,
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

  async ensureSession({
    item,
    projectRoot,
    worktreeInfo = null,
    sessionKey,
    bindKey = sessionKey,
    forceFresh = false,
    title,
    signal,
    teamRevisionId,
    roleFingerprint,
    fallbackRoleFingerprint = roleFingerprint,
    taskFingerprint,
    stagePolicy = null,
    roleName = '',
  }) {
    const registry = this.ctx?.get?.('workspaceRegistry');
    const hasWorktree = Boolean(worktreeInfo?.worktreePath && worktreeInfo?.repoRoot);
    const inRepoPool = hasWorktree && worktreeInfo.inRepoPool !== false;
    const workspaceRoot = hasWorktree ? worktreeInfo.repoRoot : projectRoot;
    const cwdKey = normalizeCwdKey(projectRoot);
    const worktreeKey = normalizeCwdKey(worktreeInfo?.worktreePath || '');
    const repoRootKey = normalizeCwdKey(worktreeInfo?.repoRoot || '');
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
      const meta = item?.roleSessionMeta?.[sessionKey] ?? item?.roleSessionMeta?.[bindKey] ?? null;
      let metaCompatible = true;
      if (meta) {
        if (meta.sessionId !== existingSid) metaCompatible = false;
        if (meta.cwdKey !== cwdKey) metaCompatible = false;
        if ((meta.worktreeKey || '') !== worktreeKey) metaCompatible = false;
        if (teamRevisionId !== undefined && meta.teamRevisionId !== undefined && meta.teamRevisionId !== teamRevisionId) metaCompatible = false;
        if (roleFingerprint && meta.roleFingerprint && meta.roleFingerprint !== roleFingerprint) metaCompatible = false;
        if (taskFingerprint && meta.taskFingerprint && meta.taskFingerprint !== taskFingerprint) metaCompatible = false;
      }
      if (metaCompatible) {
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
          const liveCwdRaw = String(
            agent?.cwd ??
            agent?.meta?.cwd ??
            agent?.session?.header?.cwd ??
            agent?.session?.identity?.cwd ??
            '',
          ).trim();
          const liveCwdKey = liveCwdRaw ? normalizeCwdKey(liveCwdRaw) : '';
          const canSwitchWorkingDir = typeof this.ctx?.workingDirectory?.set === 'function';
          let liveCwdCompatible = false;
          if (!liveCwdKey) {
            liveCwdCompatible = true;
          } else if (hasWorktree) {
            liveCwdCompatible = liveCwdKey === worktreeKey || (canSwitchWorkingDir && liveCwdKey === repoRootKey);
          } else {
            liveCwdCompatible = liveCwdKey === cwdKey;
          }
          if (liveCwdCompatible) {
            if (hasWorktree) {
              let switched = true;
              let didSet = false;
              if (liveCwdKey && liveCwdKey !== worktreeKey && canSwitchWorkingDir) {
                didSet = true;
                try {
                  const updated = await this.ctx.workingDirectory.set(agent, worktreeInfo.worktreePath, signal);
                  const updatedKey = typeof updated === 'string' && updated.trim() ? normalizeCwdKey(updated.trim()) : '';
                  const postRaw = String(
                    agent?.cwd ??
                    agent?.meta?.cwd ??
                    agent?.session?.header?.cwd ??
                    agent?.session?.identity?.cwd ??
                    '',
                  ).trim();
                  const postKey = postRaw ? normalizeCwdKey(postRaw) : '';
                  if ((updatedKey && updatedKey !== worktreeKey) || (postKey && postKey !== worktreeKey)) {
                    switched = false;
                  } else if (!updatedKey && !postKey) {
                    switched = false;
                  }
                } catch {
                  switched = false;
                }
              }
              if (switched) {
                this.observeAgent(agent);
                await enterSessionWorktree({ ctx: this.ctx, agent, worktreeInfo, signal, skipWorkingDirSet: didSet });
                return { sessionId: existingSid, agent, reused: true, workspace, effectiveStagePolicy: stagePolicy, fellBackToStandard: false };
              }
            } else {
              this.observeAgent(agent);
              return { sessionId: existingSid, agent, reused: true, workspace, effectiveStagePolicy: stagePolicy, fellBackToStandard: false };
            }
          }
        }
      }
    }

    const mintedId = `card-${safeId(item.id, 20)}-${safeId(sessionKey, 16)}-${randomUUID().slice(0, 8)}`;
    const canSwitchWorkingDir = typeof this.ctx?.workingDirectory?.set === 'function';
    const initialSessionCwd = hasWorktree
      ? (inRepoPool && canSwitchWorkingDir ? worktreeInfo.repoRoot : worktreeInfo.worktreePath)
      : projectRoot;
    let sessionId = mintedId;
    let agent = null;
    const requestedPreset = stagePolicy?.presetId || 'standard';
    let effectiveStagePolicy = stagePolicy;
    let effectiveRoleFingerprint = roleFingerprint;
    let fellBackToStandard = false;
    if (typeof sessionController?.create === 'function') {
      const useWorkspaceId = Boolean(workspace?.id && (!hasWorktree || (inRepoPool && canSwitchWorkingDir)));
      let created;
      try {
        created = await sessionController.create({
          sessionId: mintedId,
          ...(useWorkspaceId ? { workspaceId: workspace.id } : { cwd: initialSessionCwd }),
          agentPreset: requestedPreset,
        });
      } catch (err) {
        if (requestedPreset === 'standard') throw err;
        this.ctx?.logger?.warn?.(`team-studio: agentPreset "${requestedPreset}" unavailable (${err?.message || err}); falling back to standard`);
        fellBackToStandard = true;
        created = await sessionController.create({
          sessionId: mintedId,
          ...(useWorkspaceId ? { workspaceId: workspace.id } : { cwd: initialSessionCwd }),
          agentPreset: 'standard',
        });
      }
      if (requestedPreset !== 'standard' && created?.agentPreset === 'standard') {
        fellBackToStandard = true;
      }
      if (fellBackToStandard) {
        effectiveStagePolicy = stagePolicy
          ? { ...stagePolicy, presetId: 'standard', isCustomPreset: false, restrictMode: 'allow', deny: [] }
          : null;
        effectiveRoleFingerprint = fallbackRoleFingerprint ?? roleFingerprint;
      }
      sessionId = created?.sessionId ?? mintedId;
      agent = this.ctx?.agents?.get?.(sessionId) ?? null;
      if (!agent && typeof sessionController.resolveAgent === 'function') {
        const resolved = await sessionController.resolveAgent(sessionId);
        agent = resolved?.agent ?? null;
      }
    } else if (typeof this.ctx?.agents?.create === 'function') {
      let effectivePreset = requestedPreset;
      const created = await this.ctx.agents.create({
        sessionId: mintedId,
        meta: { cwd: initialSessionCwd, agentPreset: requestedPreset },
        signal,
        setup: async agentCtx => {
          try {
            await this.ctx.agentPresets?.mount?.(agentCtx, requestedPreset);
          } catch (err) {
            if (!stagePolicy?.isCustomPreset) throw err;
            this.ctx?.logger?.warn?.(`team-studio: agentPreset "${requestedPreset}" unavailable (${err?.message || err}); falling back to standard`);
            effectivePreset = 'standard';
            fellBackToStandard = true;
            await this.ctx.agentPresets?.mount?.(agentCtx, 'standard');
          }
          if (effectivePreset !== requestedPreset) {
            fellBackToStandard = true;
            effectiveStagePolicy = stagePolicy
              ? { ...stagePolicy, presetId: 'standard', isCustomPreset: false, restrictMode: 'allow', deny: [] }
              : null;
            effectiveRoleFingerprint = fallbackRoleFingerprint ?? roleFingerprint;
          }
          if (effectiveStagePolicy) {
            applyAgentToolPolicy(agentCtx, effectiveStagePolicy, roleName || sessionKey);
          }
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
      const sessionMeta = {
        sessionId,
        cwdKey,
        ...(worktreeKey ? { worktreeKey } : {}),
        ...(teamRevisionId !== undefined ? { teamRevisionId } : {}),
        ...(effectiveRoleFingerprint ? { roleFingerprint: effectiveRoleFingerprint } : {}),
        ...(taskFingerprint ? { taskFingerprint } : {}),
        boundAt: Date.now(),
      };
      await this.store.bindItemRoleSession({ itemId: item.id, key: bindKey, sessionId, meta: sessionMeta });
    }
    return { sessionId, agent, reused: false, workspace, effectiveStagePolicy, fellBackToStandard };
  }

  async configureSession({ agent, sessionId, routeConfig, permissionPreset, stagePolicy = null, roleName = '', maxSteps = 0, signal }) {
    let modelSelected = false;
    let lastModelErr = null;
    // Prefer session-local agent.model.select so running a worker stage never
    // overwrites the user's global DSH default model (agentDefaultModel.saveSelection).
    if (typeof agent?.model?.select === 'function') {
      try {
        await agent.model.select(routeConfig);
        modelSelected = true;
      } catch (err) {
        if (signal?.aborted) throw abortError(signal.reason?.message || 'Execution cancelled');
        lastModelErr = err;
      }
    }
    const req = {
      sessionId,
      provider: routeConfig.provider,
      model: routeConfig.model,
      ...(routeConfig.reasoningEffort !== undefined ? { reasoningEffort: routeConfig.reasoningEffort } : {}),
    };
    if (!modelSelected) {
      const gateway = this.ctx?.get?.('typertGateway');
      if (typeof gateway?.invoke === 'function') {
        try {
          await gateway.invoke({
            namespace: 'session',
            method: 'selectModel',
            args: { request: req },
            peer: this.ownerPeer,
            signal,
          });
          modelSelected = true;
        } catch (err) {
          if (signal?.aborted) throw abortError(signal.reason?.message || 'Execution cancelled');
          lastModelErr = err;
        }
      }
    }
    if (!modelSelected) {
      const sessionController = this.ctx?.get?.('sessionController');
      if (typeof sessionController?.selectModel === 'function') {
        try {
          await sessionController.selectModel(req);
          modelSelected = true;
        } catch (err) {
          if (signal?.aborted) throw abortError(signal.reason?.message || 'Execution cancelled');
          lastModelErr = err;
        }
      }
    }
    if (!modelSelected && lastModelErr) {
      throw lastModelErr;
    }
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
    if (stagePolicy && agent?.ctx?.tools) {
      applyAgentToolPolicy({ agent, tools: agent.ctx.tools }, stagePolicy, roleName, { maxSteps });
    }
    await this.ctx?.workingDirectory?.ensure?.(agent).catch?.(() => {});
  }

  buildStagePrompt({ run, node, item, team, profile, inputs, upstreamArtifacts, reused, isSingleExec, isKanbanStage = false, needsVerdict, gitInfo = null, roleSwitchedInCardSession = false }) {
    const reworkCount = Number(item?.reworkCount ?? run?.snapshot?.item?.reworkCount ?? 0);
    const stageReworkRound = Number(run?.reworkRound ?? 1);
    const reworkInstructions = String(run?.reworkFeedback ?? item?.reworkInstructions ?? run?.snapshot?.item?.reworkInstructions ?? '').trim();
    const effectiveRound = Math.max(1, reworkCount, stageReworkRound > 1 ? stageReworkRound - 1 : 0);
    const reworkBlock = reworkInstructions
      ? `🔄 Возврат на доработку (раунд ${effectiveRound}).\n\nЧто нужно доработать:\n${reworkInstructions}`
      : (reworkCount > 0 || stageReworkRound > 1 ? `🔄 Возврат на доработку (раунд ${effectiveRound}).` : '');
    const visibility = resolveCriteriaVisibility({ run, node, item, profile });
    const hideCriteria = visibility === 'lead_only';
    const upstreamText = upstreamSummaryText(inputs, upstreamArtifacts, { hideCriteria });
    const explicitCtx = contextPromptText(run);
    const isReadOnlyStage = team.policy?.mode === 'analysis' || Boolean(node.config?.readOnly);
    const gitBlock = formatGitPromptSection(gitInfo, { readOnly: isReadOnlyStage });
    const stage = resolveStageForNode(run, node.id);
    const orchPlan = run?.orchestratorPlan;
    const isPlanNode = node.id === 'lead-plan';
    const orchBrief = !isPlanNode && orchPlan?.brief ? `План координатора:\n${orchPlan.brief}` : '';
    const directive = !isPlanNode
      ? (orchPlan?.roleDirectives?.[stage?.id] || orchPlan?.roleDirectives?.[node.id] || '')
      : '';
    const directiveBlock = directive ? `Указание координатора для этапа:\n${directive}` : '';
    const memoryBlock = run?.projectMemory ? `Память проекта:\n${run.projectMemory}` : '';
    const policyLabel = isReadOnlyStage
      ? 'Только чтение и анализ (без изменения файлов и без shell-команд)'
      : team.policy?.mode === 'project-edit'
        ? 'Правка файлов проекта в пределах рабочей папки (без shell-команд)'
        : 'Доверенное автономное выполнение команд и тестов без запроса подтверждения в чате (используй ask_user_question только при реальной нехватке критичных требований задачи)';
    const hasConsultPeers = (!isSingleExec || isKanbanStage) && (team.roles?.length ?? 0) > 1;
    const reqArts = Array.isArray(node.config?.requiredArtifacts) ? node.config.requiredArtifacts : [];
    const footerLines = [
      needsVerdict
        ? 'Для вынесения вердикта проверки можно вызвать инструмент studio_stage_result({ pass: true|false, summary: "..." }) ИЛИ завершить ответ строкой VERDICT: PASS либо VERDICT: REWORK.'
        : reqArts.length > 0
          ? `Обязательно передай требуемые артефакты (${reqArts.join(', ')}) через studio_stage_result({ artifacts: [...] }).`
          : 'Оформи итоговый ответ прямо в этом диалоге (структурированный Markdown с конкретными путями/фактами). При желании можно дополнительно приложить артефакты через studio_stage_result.',
      (needsVerdict || reqArts.length > 0)
        ? 'Сначала зафиксируй итог/артефакты через studio_stage_result, а пояснения давай после.'
        : '',
      hasConsultPeers
        ? `Доступные роли для консультации через studio_consult_teammate: ${[team.coordinator, ...team.roles].map(r => r.name).filter(n => n !== profile.name).join(', ')}.`
        : '',
    ].filter(Boolean);

    if (reused) {
      return [
        reworkInstructions
          ? `🔄 Возврат на доработку (раунд ${effectiveRound}) в рамках существующего диалога.\nЭтап: ${node.label || node.id} · Роль: ${profile.title || profile.name}\n\nЧто нужно доработать:\n${reworkInstructions}`
          : `▶ Новый проход этапа «${node.label || node.id}» в этом же диалоге.\nРоль: ${profile.title || profile.name}\nПолитика доступа: ${policyLabel}`,
        roleSwitchedInCardSession ? `Инструкция роли:\n${profile.prompt}` : '',
        gitBlock || '',
        orchBrief || '',
        directiveBlock || '',
        memoryBlock || '',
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
      orchBrief || '',
      directiveBlock || '',
      memoryBlock || '',
      `Задача: ${item.title}\n\n${item.description || ''}`.trim(),
      !hideCriteria && item.criteria ? `Критерии приёмки:\n${item.criteria}` : '',
      reworkBlock || '',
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

  async waitForTurn({ entry, agent, baselineTurnSeq, baselineCompletedSeq, timeoutMs, isReadOnly, maxTotalTokens = 0, priorRunTokens = 0, baselineSessionTokens = 0, maxSteps = 0 }) {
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

    const waitKey = `session-wait:${entry.id || `${entry.runId}:${entry.nodeId}:${entry.sessionId}`}`;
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
        this.setExternalWait?.(entry.runId, true, waitKey);
      } else {
        if (this.waitingChatByItem.get(entry.itemId)?.sessionId === entry.sessionId) {
          this.waitingChatByItem.delete(entry.itemId);
        }
        this.setExternalWait?.(entry.runId, false, waitKey);
      }
      this.onChatActivity({ runId: entry.runId, itemId: entry.itemId, waiting: nextWaiting });
      return nextWaiting;
    };

    let deltaTokens = 0;
    let projectedTotalTokens = priorRunTokens;

    try {
      while (true) {
        if (this.closed || entry.signal?.aborted) {
          const traceBeforeAbort = this.readTraceState(agent.session);
          try { agent.cancel?.({ kind: 'user' }); } catch {}
          const err = abortError(entry.signal?.reason?.message || 'Execution cancelled');
          if (isReadOnly || (traceBeforeAbort.writeToolCallCount ?? 0) === 0) err.retrySafe = true;
          throw err;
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
        const currentSessionTokens = spendOf(this.ctx, agent.session);
        deltaTokens = Math.max(0, currentSessionTokens - baselineSessionTokens);
        this.inFlightTokensByEntry.set(entry.id, { runId: entry.runId, deltaTokens });
        let liveRunTokens = priorRunTokens;
        try {
          const liveRun = this.store?.table?.('runs')?.get(entry.runId) ?? this.store?.get?.('runs', entry.runId);
          if (liveRun) liveRunTokens = Math.max(priorRunTokens, Number(liveRun.budget?.totalTokens ?? 0));
        } catch {}
        let otherInFlightTokens = 0;
        for (const [otherId, info] of this.inFlightTokensByEntry.entries()) {
          if (otherId !== entry.id && info.runId === entry.runId) otherInFlightTokens += info.deltaTokens;
        }
        projectedTotalTokens = liveRunTokens + otherInFlightTokens + deltaTokens;
        if (entry.budgetExceeded || (maxTotalTokens > 0 && projectedTotalTokens > maxTotalTokens)) {
          try { agent.cancel?.({ kind: 'user' }); } catch {}
          return {
            budgetExceeded: true,
            deltaTokens,
            usedTokens: Math.max(projectedTotalTokens, Number(entry.budgetExceeded?.usedTokens ?? 0)),
            text: String(traceState.lastText ?? '').trim(),
            route: traceState.route ?? entry.route,
          };
        }
        const tok = currentSessionTokens;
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
          let finalTrace = traceState;
          if (settledByFallback && !finalTrace.error) {
            await new Promise(resolve => setTimeout(resolve, 150));
            if (this.closed || entry.signal?.aborted) {
              const traceBeforeAbort = this.readTraceState(agent.session);
              try { agent.cancel?.({ kind: 'user' }); } catch {}
              const err = abortError(entry.signal?.reason?.message || 'Execution cancelled');
              if (isReadOnly || (traceBeforeAbort.writeToolCallCount ?? 0) === 0) err.retrySafe = true;
              throw err;
            }
            finalTrace = this.readTraceState(agent.session);
            // If a real turn started during the 150ms settle window, keep waiting for it to finish.
            if (finalTrace.running || (agent.status && agent.status !== 'idle')) {
              sawRunning = true;
              if (finalTrace.turnSeq > baselineTurnSeq || finalTrace.completedTurnSeq > baselineCompletedSeq) {
                sawProjectionTurn = true;
              }
              continue;
            }
          }
          if (finalTrace.error) {
            const rawErr = String(finalTrace.error ?? '').trim();
            const isMaxTokens = rawErr === 'max-tokens' || /^"max-tokens"$/.test(rawErr);
            const configuredMaxTokens = Number(entry.team?.limits?.maxTokens ?? 8192) || 8192;
            const errMsg = isMaxTokens
              ? `MAX_TOKENS_REACHED: ${entry.role} (${entry.route.provider}/${entry.route.model}): исчерпан лимит токенов ответа на один ход (maxTokens=${configuredMaxTokens}). Увеличьте limits.maxTokens команды или разбейте артефакт на части.`
              : `${entry.role} (${entry.route.provider}/${entry.route.model}): ${formatRuntimeError(finalTrace.error)}`;
            const err = new Error(errMsg);
            const noWriteEffects = isReadOnly || (finalTrace.writeToolCallCount ?? 0) === 0;
            if (noWriteEffects) err.retrySafe = true;
            throw err;
          }
          return {
            text: String(finalTrace.lastText ?? '').trim(),
            route: finalTrace.route ?? entry.route,
            deltaTokens,
            usedTokens: projectedTotalTokens,
          };
        }

        const maxStepsLimit = Number(maxSteps ?? 0) || 0;
        if (maxStepsLimit > 0 && (traceState.toolCallCount ?? 0) > maxStepsLimit) {
          try { agent.cancel?.({ kind: 'user' }); } catch {}
          const err = new Error(`STEP_LIMIT_EXCEEDED: ${entry.role}: превышен лимит шагов (${traceState.toolCallCount}/${maxStepsLimit})`);
          const noEffectsAtAll = isReadOnly || (traceState.writeToolCallCount ?? 0) === 0;
          if (noEffectsAtAll) err.retrySafe = true;
          throw err;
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
      this.inFlightTokensByEntry.delete(entry.id);
      const finalSessionTokens = spendOf(this.ctx, agent.session);
      const finalDeltaTokens = Math.max(deltaTokens, Math.max(0, finalSessionTokens - baselineSessionTokens));
      if (finalDeltaTokens > 0) {
        try { await this.onBudgetProgress?.({ runId: entry.runId, deltaTotalTokens: finalDeltaTokens }); } catch {}
      }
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
    const teamRevisionId = liveItem.teamRevisionId ?? null;
    const stagePolicyConsult = resolveStageAgentPolicy(target, { readOnly: true }, 'analysis', {
      depth: 1,
      extraTools: ['studio_stage_result', 'studio_read_artifact'],
    });
    const computeConsultFingerprint = (presetId) => contentHash({
      teamRevisionId,
      role: target.name,
      provider: target.provider,
      model: target.model,
      reasoningEffort: target.reasoningEffort ?? null,
      agentPreset: presetId,
      prompt: target.prompt,
      tools: target.tools ?? [],
    });
    const roleFingerprint = computeConsultFingerprint(stagePolicyConsult.presetId);
    const fallbackRoleFingerprint = stagePolicyConsult.isCustomPreset ? computeConsultFingerprint('standard') : roleFingerprint;
    const taskFingerprint = contentHash({
      title: liveItem.title ?? '',
      description: liveItem.description ?? '',
      criteria: liveItem.criteria ?? '',
      context: liveItem.context ?? { text: '', files: [] },
    });
    const { sessionId, agent, effectiveStagePolicy: effectiveConsultPolicy } = await this.ensureSession({
      item: liveItem,
      projectRoot: callerEntry.projectRoot,
      worktreeInfo: callerEntry.worktreeInfo ?? null,
      sessionKey,
      title: `📋 ${cleanTitle(liveItem.title, 80)} · ${cleanTitle(target.title || target.name, 32)}`,
      signal: callerEntry.signal,
      teamRevisionId,
      roleFingerprint,
      fallbackRoleFingerprint,
      taskFingerprint,
      stagePolicy: stagePolicyConsult,
      roleName: target.name,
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
    await this.configureSession({ agent, sessionId, routeConfig, permissionPreset, stagePolicy: effectiveConsultPolicy ?? stagePolicyConsult, roleName: target.name, signal: callerEntry.signal });

    const beforeTrace = this.readTraceState(agent.session);
    const baselineSessionTokens = spendOf(this.ctx, agent.session);
    const liveRunForBudget = this.store.get('runs', callerEntry.runId);
    const maxTotalTokens = Number(team?.limits?.maxTotalTokens ?? 0);
    const priorRunTokens = Number(liveRunForBudget?.budget?.totalTokens ?? 0);
    if (maxTotalTokens > 0 && priorRunTokens >= maxTotalTokens) {
      callerEntry.budgetExceeded = { usedTokens: priorRunTokens, maxTotalTokens };
      return {
        ok: false,
        budgetExceeded: true,
        error: `Превышен лимит токенов команды (${priorRunTokens}/${maxTotalTokens})`,
      };
    }
    const consultEntry = {
      id: `${callerEntry.id}:consult:${callerEntry.consultCount}`,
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
    const prevSessionEntry = this.activeStagesBySession.get(sessionId);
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
        maxTotalTokens,
        priorRunTokens,
        baselineSessionTokens,
      });
      if (settled.budgetExceeded) {
        callerEntry.budgetExceeded = { usedTokens: settled.usedTokens, maxTotalTokens };
        return {
          ok: false,
          budgetExceeded: true,
          error: `Превышен лимит токенов команды (${settled.usedTokens}/${maxTotalTokens})`,
        };
      }
      const answerText = consultEntry.submittedResult?.summary || settled.text || '[ответ без текста]';
      await this.onEvent({
        runId: callerEntry.runId,
        type: 'driver_consultation',
        detail: {
          fromRole: callerEntry.role,
          toRole: target.name,
          stageId: callerEntry.nodeId,
          question: question.slice(0, 400),
          answerSummary: String(answerText).slice(0, 500),
          at: Date.now(),
        },
      }).catch(() => {});
      return {
        ok: true,
        role: target.name,
        sessionId,
        answer: answerText,
      };
    } finally {
      if (prevSessionEntry) this.activeStagesBySession.set(sessionId, prevSessionEntry);
      else this.activeStagesBySession.delete(sessionId);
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
      sessionTitle = `[${cleanTitle(node.label || profile.title || profile.name, 36)}] ${cleanTitle(liveItem.title, 72)}`;
    } else if (sessionMode === 'reuse_role') {
      sessionKey = profile.name;
      bindKey = profile.name;
      sessionTitle = `[${cleanTitle(node.label || profile.title || profile.name, 36)}] ${cleanTitle(liveItem.title, 72)}`;
    } else if (sessionMode === 'reuse_card') {
      sessionKey = 'primary';
      bindKey = 'primary';
      sessionTitle = `📋 ${cleanTitle(liveItem.title, 110)}`;
    } else {
      const useRoleSession = !isSingleExec || Boolean(liveItem.externalTaskId);
      sessionKey = useRoleSession ? profile.name : 'primary';
      bindKey = sessionKey;
      sessionTitle = useRoleSession
        ? `[${cleanTitle(profile.title || profile.name, 32)}] ${cleanTitle(liveItem.title, 80)}`
        : `📋 ${cleanTitle(liveItem.title, 110)}`;
    }

    const isReadOnly = Boolean(node.config?.readOnly) || team.policy?.mode === 'analysis';
    const needsVerdict = (run.snapshot?.workflow?.nodes ?? []).some(
      n => n.type === 'condition' && n.config?.sourceNodeId === node.id,
    );
    const stagePolicy = resolveStageAgentPolicy(profile, { readOnly: isReadOnly }, team.policy?.mode ?? 'analysis', {
      depth: 0,
      isLeadCheck: needsVerdict,
      hasRoles: (team.roles?.length ?? 0) > 1,
      extraTools: [
        'studio_stage_result',
      'studio_read_artifact',
        ...(!isSingleExec && (team.roles?.length ?? 0) > 1 ? ['studio_consult_teammate'] : []),
      ],
    });
    const teamRevisionId = liveItem.teamRevisionId ?? run.snapshot?.item?.teamRevisionId ?? null;
    const computeRoleFingerprint = (presetId) => (
      sessionMode === 'reuse_card'
        ? contentHash({ teamRevisionId, mode: 'reuse_card', agentPreset: presetId, readOnly: isReadOnly })
        : contentHash({
            teamRevisionId,
            role: profile.name,
            provider: profile.provider,
            model: profile.model,
            reasoningEffort: profile.reasoningEffort ?? null,
            agentPreset: presetId,
            prompt: profile.prompt,
            tools: profile.tools ?? [],
          })
    );
    const roleFingerprint = computeRoleFingerprint(stagePolicy.presetId);
    const fallbackRoleFingerprint = stagePolicy.isCustomPreset ? computeRoleFingerprint('standard') : roleFingerprint;
    const taskFingerprint = contentHash({
      title: liveItem.title ?? '',
      description: liveItem.description ?? '',
      criteria: liveItem.criteria ?? '',
      context: liveItem.context ?? { text: '', files: [] },
    });
    let routeConfig;
    let sessionId;
    let agent;
    let reused;
    let effectiveStagePolicy = stagePolicy;
    let roleSwitchedInCardSession = false;
    try {
      routeConfig = await this.normalizeMemberRoute(profile);
      ({ sessionId, agent, reused, effectiveStagePolicy } = await this.ensureSession({
        item: liveItem,
        projectRoot,
        worktreeInfo,
        sessionKey,
        bindKey,
        forceFresh,
        title: sessionTitle,
        signal,
        teamRevisionId,
        roleFingerprint,
        fallbackRoleFingerprint,
        taskFingerprint,
        stagePolicy,
        roleName: profile.name,
      }));

      const currentRun = this.store.get('runs', run.id);
      if (reused && sessionMode === 'reuse_card') {
        let prevRole = '';
        const runIdsToCheck = [...(liveItem.history ?? []).slice(-6), run.id];
        for (const rid of runIdsToCheck) {
          const r = rid === run.id ? currentRun : (this.store?.getRun?.(rid) ?? this.store?.table?.('runs')?.get?.(rid));
          for (const s of r?.executionSessions ?? []) {
            if (s.sessionId === sessionId && s.role) prevRole = s.role;
          }
        }
        roleSwitchedInCardSession = !prevRole || prevRole !== profile.name;
      }
      const permissionPreset = resolvePermissionPreset(this.ctx, {
        readOnly: isReadOnly,
        policyMode: team.policy?.mode,
        tools: profile.tools,
      });
      const stageMaxSteps = Number(team?.limits?.maxSteps ?? 0) || 0;
      await this.configureSession({ agent, sessionId, routeConfig, permissionPreset, stagePolicy: effectiveStagePolicy ?? stagePolicy, roleName: profile.name, maxSteps: stageMaxSteps, signal });
    } catch (err) {
      if (!signal?.aborted && err && typeof err === 'object' && !err.uncertain) {
        err.retrySafe = true;
      }
      throw err;
    }

    const latestRunForBudget = this.store.get('runs', run.id);
    const maxTotalTokens = Number(team?.limits?.maxTotalTokens ?? 0);
    const priorRunTokens = Number(latestRunForBudget?.budget?.totalTokens ?? 0);
    if (maxTotalTokens > 0 && priorRunTokens >= maxTotalTokens) {
      return {
        status: 'budget_exceeded',
        error: `Превышен лимит токенов команды (${priorRunTokens}/${maxTotalTokens})`,
        output: {
          result: `Превышен лимит токенов команды (${priorRunTokens}/${maxTotalTokens})`,
          budgetExceeded: true,
          usedTokens: priorRunTokens,
          sessionId,
          role: profile.name,
          pass: false,
        },
        artifacts: [],
      };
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
      roleSwitchedInCardSession,
    });

    const latestRunForSession = this.store.get('runs', run.id);
    if (!(latestRunForSession.executionSessions ?? []).some(s => s.sessionId === sessionId)) {
      await this.onEvent({
        runId: run.id,
        type: 'driver_session',
        detail: {
          sessionId,
          rootSessionId: sessionId,
          roleSessionId: sessionId,
          nodeId: node.id,
          attemptId,
          inputHash,
          member: memberName,
          role: profile.name,
          ...routeConfig,
          promptLength: prompt.length,
          promptSha256: contentHash(prompt),
          boundAt: Date.now(),
        },
      });
    }

    const beforeTrace = this.readTraceState(agent.session);
    const baselineSessionTokens = reused ? spendOf(this.ctx, agent.session) : 0;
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
        maxTotalTokens,
        priorRunTokens,
        baselineSessionTokens,
        maxSteps: Number(team?.limits?.maxSteps ?? 0) || 0,
      });

      let postRunTokens = Number(settled.usedTokens ?? 0);
      try {
        const postRun = this.store?.table?.('runs')?.get(run.id) ?? this.store?.get?.('runs', run.id);
        if (postRun) postRunTokens = Math.max(postRunTokens, Number(postRun.budget?.totalTokens ?? 0));
      } catch {}
      if (settled.budgetExceeded || entry.budgetExceeded || (maxTotalTokens > 0 && postRunTokens > maxTotalTokens)) {
        const usedTokens = Math.max(postRunTokens, Number(entry.budgetExceeded?.usedTokens ?? 0));
        return {
          status: 'budget_exceeded',
          error: `Превышен лимит токенов команды (${usedTokens}/${maxTotalTokens})`,
          output: {
            result: `Превышен лимит токенов команды (${usedTokens}/${maxTotalTokens})`,
            budgetExceeded: true,
            usedTokens,
            sessionId,
            role: profile.name,
            pass: false,
          },
          artifacts: [],
        };
      }

      const submitted = entry.submittedResult;
      const chatText = String(submitted?.summary || settled.text || '').trim();
      const verdict = parseVerdict(settled.text, submitted, { requireExplicit: needsVerdict, fallback: true });
      let validatedOutput = null;
      if (typeof validateOutput === 'function') {
        const candidate = {
          result: chatText.slice(0, 16000) || '[выполнено без текста]',
          sessionId,
          role: profile.name,
          ...(submitted?.output && typeof submitted.output === 'object' ? submitted.output : {}),
          pass: verdict.pass,
          ...(verdict.verdictMissing ? { verdictMissing: true } : {}),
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
        needsVerdict,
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

  collectItemSessionIds(item, extraRunIds = []) {
    if (!item) return [];
    const ids = new Set(Object.values(item.roleSessions ?? {}));
    if (item.lastChatTurn?.sessionId) ids.add(item.lastChatTurn.sessionId);
    const runIds = new Set([...(item.history ?? []), ...(Array.isArray(extraRunIds) ? extraRunIds : [])]);
    for (const runId of runIds) {
      try {
        const run = this.store.get('runs', runId);
        for (const s of run.executionSessions ?? []) {
          if (s?.sessionId) ids.add(s.sessionId);
        }
      } catch {}
    }
    if (item.originSessionId) ids.delete(item.originSessionId);
    return [...ids].filter(sid => String(sid).startsWith('card-'));
  }

  async archiveItemSessions(item, precollectedIds = null) {
    const registry = this.ctx?.get?.('workspaceRegistry');
    if (typeof registry?.archiveSession !== 'function' || !item) return { archived: [], failed: [] };
    const ids = Array.isArray(precollectedIds) ? precollectedIds : this.collectItemSessionIds(item);
    const archived = [];
    const failed = [];
    for (const sid of ids) {
      if (!String(sid).startsWith('card-')) continue;
      try {
        await registry.archiveSession(sid, { stopActivity: false });
        archived.push(sid);
      } catch (err) {
        failed.push({ sessionId: sid, error: String(err?.message ?? err) });
        this.ctx?.logger?.warn?.(`Failed to archive session ${sid} for item ${item.id}: ${String(err?.message ?? err)}`);
      }
    }
    return { archived, failed };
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
