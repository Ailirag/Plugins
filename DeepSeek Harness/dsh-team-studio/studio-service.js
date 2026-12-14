import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { realpath, readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { NativeTeamDriver } from './native-team-driver.js';
import { createNativeBudgetOwner } from './native-budget-owner.js';
import { loadNativeBackend, NATIVE_BACKEND } from './native-backend-entry.js';
import { captureContext, capturedContext } from './contexts.js';
import { WorkflowEngine, compileWorkflowGraph } from './engine.js';
import { AgentDriver } from './agent-driver.js';
import { SessionFirstDriver, SESSION_FIRST_BACKEND, buildAdoptedStageArtifactsAndOutput, resolveStageForNode, resolveCriteriaVisibility, extractLastVerdictSignal, sanitizeInputsForPrompt } from './session-driver.js';
import { assertRunMatchesItemAcceptance, historyDomainSpec } from './store.js';
import { validateTeamNext, validateWorkflow, jsonClone, contentHash, recordKey, TERMINAL_RUN_STATUSES, runInputHash, hasActiveCwdWriteConflict, workflowHasCheckCommand, hasUncertainEffect, resolveEffectiveCwd, normalizeCwdKey, canonicalProjectKey } from './definitions.js';
import { readAllowedArtifact, exportOpenSpec, exportWorkflowOpenSpec, upstreamIds } from './artifacts.js';
import { inside, resolveStageAgentPolicy } from './policy-tools.js';
import { BUILTIN_PIPELINES, builtinDraftIdForPreset, presetIdForDraftId, compileStagesToWorkflow, compileWorkflowWithCoordinator, resolveTeamMemberProfile } from './pipeline-recipes.js';
import { evaluateTeamsForTask, normalizeAiTriageResponse, pickDefaultRoute, sanitizeRoleSlug, allowedToolForPolicy } from './triage-advisor.js';
import { inspectGitRepo, ensureCardWorktree, finalizeCardWorktree, removeCardWorktree, releaseCardWorktreeOwner, runHostShellCommand, normalizeGitConfig, formatGitPromptSection, ensureGitInfoExclude } from './git-worktree.js';

const terminal = status => TERMINAL_RUN_STATUSES.includes(status);
const isKanbanColStatus = status => typeof status === 'string' && status.startsWith('col:');
function assertSaveItemInput(input, { validateRequiredStrings = true } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('INVALID_ITEM: save_item input must be an object with { expectedRevision, item }');
  }
  const item = input.item;
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('INVALID_ITEM: missing or invalid required field "item" (expected an object with title, description, criteria, cwd)');
  }
  const requiredFields = validateRequiredStrings ? ['title', 'description', 'criteria', 'cwd'] : ['cwd'];
  for (const field of requiredFields) {
    if (typeof item[field] !== 'string' || !item[field].trim()) {
      throw new Error(`INVALID_ITEM: missing or invalid required field "item.${field}" (expected non-empty string)`);
    }
  }
  for (const idField of ['teamRevisionId', 'workflowRevisionId', 'pendingTeamDraftId', 'originSessionId']) {
    if (item[idField] !== undefined && item[idField] !== null && typeof item[idField] !== 'string') {
      throw new Error(`INVALID_ITEM: invalid field "item.${idField}" (expected string)`);
    }
  }
  if (item.git !== undefined && item.git !== null) {
    if (typeof item.git !== 'object' || Array.isArray(item.git)) {
      throw new Error('INVALID_ITEM: invalid field "item.git" (expected object)');
    }
    for (const pathField of ['repoRoot', 'worktreeBaseDir']) {
      if (item.git[pathField] !== undefined && item.git[pathField] !== null && typeof item.git[pathField] !== 'string') {
        throw new Error(`INVALID_ITEM: invalid field "item.git.${pathField}" (expected string)`);
      }
    }
  }
  return item;
}
function boundCleanupResult(res) {
  if (!res || typeof res !== 'object') return undefined;
  return {
    ok: Boolean(res.ok),
    exitCode: Number.isInteger(res.exitCode) ? res.exitCode : -1,
    ...(res.timedOut !== undefined ? { timedOut: Boolean(res.timedOut) } : {}),
    ...(res.durationMs !== undefined ? { durationMs: Math.max(0, Math.trunc(Number(res.durationMs) || 0)) } : {}),
    ...(res.outputTail ? { outputTail: String(res.outputTail).slice(-2000) } : {}),
    at: Date.now(),
  };
}
const NON_LIFECYCLE_RUN_EVENTS = new Set([
  'node_started', 'node_succeeded', 'node_skipped',
  'driver_session', 'driver_usage', 'driver_delivery', 'driver_effect',
  'native_dispatch', 'native_budget_usage',
]);
function isPauseStopRevisionFresh(run, expectedRevision) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || expectedRevision > run.revision) return false;
  if (expectedRevision === run.revision) return true;
  if (run.status !== 'running') return false;
  const lag = run.revision - expectedRevision;
  const events = Array.isArray(run.events) ? run.events : [];
  if (events.length < lag) return false;
  return events.slice(-lag).every(ev => NON_LIFECYCLE_RUN_EVENTS.has(ev?.type));
}
// UI hints only: never admission tokens. Mutations still validate current state.
const actionHint = (reason = null, binding = {}) => ({ allowed: !reason, reason, ...binding });
const caughtReason = check => { try { check(); return null; } catch (error) { return String(error.message ?? error); } };
const disabledRunActions = reason => ({ ...Object.fromEntries(['pause', 'stop', 'resume', 'reconcile', 'inspect', 'recovery'].map(key => [key, actionHint(reason, { userOnly: true })])), decisions: [] });
const nativeRef = Object.freeze({ id: NATIVE_BACKEND.id, version: 1 });
const nativeRun = run => run.snapshot.executionBackend?.id === nativeRef.id;
const sessionFirstRun = run => run.snapshot.executionBackend?.id === SESSION_FIRST_BACKEND.id;
const isInternalFixtureTeam = team => team?.name === 'Помощник конструктора' || team?.name === '[Self-test] Peer coordination';
const rootRunId = run => run.lineage?.rootRunId ?? run.id;
const nativeHosts = new WeakMap();
const directTeam = workflow => workflow.nodes.some(node => node.type === 'team');
async function canonicalTarget(target) {
  let current = path.resolve(target); const suffix = [];
  for (;;) {
    try { return path.join(await realpath(current), ...suffix.reverse()); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code) || path.dirname(current) === current) throw error; suffix.push(path.basename(current)); current = path.dirname(current); }
  }
}
function canonicalRunMessage(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('RUN_ID_REQUIRED');
  if (input.runId !== undefined && input.id !== undefined && input.runId !== input.id) throw new Error('AMBIGUOUS_RUN_ID');
  const runId = input.runId ?? input.id;
  if (typeof runId !== 'string' || !runId) throw new Error('RUN_ID_REQUIRED');
  const checked = recordKey(runId);
  const cleanContent = typeof input.content === 'string' ? input.content.trim() : '';
  if (!cleanContent) throw new Error('MESSAGE_CONTENT_REQUIRED: message content cannot be empty');
  // runId is canonical; id remains a checked compatibility alias for existing
  // tool callers. Ownership and attribution are still decided by the server.
  return { ...input, runId: checked, id: checked, content: cleanContent };
}
const role = (name, route, prompt, tools = []) => ({ name, provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}), prompt, tools });
export function basicWorkflow() {
  return validateWorkflow({ name: 'Свободная координация', nodes: [
    { id: 'start', type: 'start', label: 'Задача', x: 40, y: 100, config: {} },
    { id: 'work', type: 'team', label: 'Работа команды', x: 300, y: 100, config: { prompt: 'Coordinate the assigned task with published roles. Produce evidence and an honest final structured result.' } },
    { id: 'end', type: 'end', label: 'Результат', x: 560, y: 100, config: {} },
  ], edges: [{ id: 'start-work', source: 'start', target: 'work' }, { id: 'work-end', source: 'work', target: 'end' }] });
}
export function developmentWorkflow() {
  return validateWorkflow({ name: 'Разработка со спецификацией и ревью', description: 'OpenSpec planning artifacts, human plan approval, implementation and independent review. Failure never counts as technical success.', nodes: [
    { id: 'start', type: 'start', label: 'Постановка', x: 30, y: 140, config: {} },
    { id: 'plan', type: 'role', label: 'Спецификация и дизайн', x: 250, y: 140, config: { role: 'lead', readOnly: true, requiredArtifacts: ['spec', 'design', 'tasks'], prompt: 'Prepare proposal, requirements with concrete scenarios, design and implementation checklist as exactly one draft artifact of each type spec, design and tasks. Do not modify project code at this stage. Use the selected context; state assumptions and unresolved questions. Output artifact summaries and pass=true only when the plan is actionable.' } },
    { id: 'publish-spec', type: 'artifact', label: 'OpenSpec: требования', x: 320, y: 320, config: { artifactType: 'spec', title: 'Требования', openspec: true } },
    { id: 'publish-design', type: 'artifact', label: 'OpenSpec: дизайн', x: 550, y: 320, config: { artifactType: 'design', title: 'Дизайн', openspec: true } },
    { id: 'publish-tasks', type: 'artifact', label: 'OpenSpec: задачи', x: 780, y: 320, config: { artifactType: 'tasks', title: 'Задачи', openspec: true } },
    { id: 'approval', type: 'approval', label: 'Утвердить план', x: 480, y: 140, config: { prompt: 'Проверьте постановку, спецификацию и дизайн в артефактах. Разрешить реализацию именно этой версии плана?' } },
    { id: 'implement', type: 'team', label: 'Реализация', x: 710, y: 80, config: { prompt: 'Implement the approved plan using published roles and project capabilities. Read upstream artifact versions with artifact_read. Do not expand scope. Report changes and checks, provide artifacts for review.' } },
    { id: 'review', type: 'role', label: 'Независимое ревью', x: 940, y: 80, config: { role: 'reviewer', readOnly: true, requiredArtifacts: ['report'], prompt: 'Independently review the implementation against the approved upstream specifications and actual project files/diff available in your read scope. Return {pass:boolean,result:string,checks:array,risks:array}. Missing evidence is not success. Do not claim tests executed unless evidence exists. Publish a review report artifact.' } },
    { id: 'verdict', type: 'condition', label: 'Ревью пройдено?', x: 1160, y: 80, config: { sourceNodeId: 'review', field: 'pass', operator: 'equals', value: true } },
    { id: 'done', type: 'end', label: 'На приёмку', x: 1380, y: 40, config: { verdict: 'succeeded' } },
    { id: 'failed', type: 'end', label: 'Нужна доработка', x: 1380, y: 260, config: { verdict: 'failed', message: 'Planning approval or independent review failed; inspect artifacts and create a controlled correction run.' } },
  ], edges: [
    { id: 'e1', source: 'start', target: 'plan' }, { id: 'e2', source: 'plan', target: 'publish-spec' },
    { id: 'spec-design', source: 'publish-spec', target: 'publish-design' }, { id: 'design-tasks', source: 'publish-design', target: 'publish-tasks' }, { id: 'tasks-approval', source: 'publish-tasks', target: 'approval' },
    { id: 'e3', source: 'approval', target: 'implement', when: 'pass' }, { id: 'e4', source: 'approval', target: 'failed', when: 'fail' },
    { id: 'e5', source: 'implement', target: 'review' }, { id: 'e6', source: 'review', target: 'verdict' },
    { id: 'e7', source: 'verdict', target: 'done', when: 'pass' }, { id: 'e8', source: 'verdict', target: 'failed', when: 'fail' },
  ] });
}

export async function loadProjectMemory(projectRoot, memoryMode = 'isolated') {
  if (!projectRoot || !['shared_readonly', 'shared_readwrite'].includes(memoryMode)) return '';
  try {
    const raw = await readFile(path.join(projectRoot, '.dsh', 'PROJECT_MEMORY.md'), 'utf8');
    const clean = String(raw ?? '').trim();
    return clean ? clean.slice(-8000) : '';
  } catch {
    return '';
  }
}

export async function appendProjectMemory(projectRoot, entry) {
  if (!projectRoot) return { written: false, reason: 'NO_PROJECT_ROOT' };
  const dir = path.join(projectRoot, '.dsh');
  const file = path.join(dir, 'PROJECT_MEMORY.md');
  try {
    await mkdir(dir, { recursive: true });
    await ensureGitInfoExclude(projectRoot);
    let existing = '';
    try { existing = await readFile(file, 'utf8'); } catch {}
    const title = String(entry?.title ?? 'Task').trim();
    const cardIdSuffix = entry?.cardId ? ` (${String(entry.cardId).trim()})` : '';
    const summary = String(entry?.summary ?? '').trim().slice(0, 1200);
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const block = `\n## [${stamp}] ${title}${cardIdSuffix}\n${summary ? `${summary}\n` : ''}`;
    const next = (existing ? `${existing.trimEnd()}\n` : '# Project Memory\n') + block;
    await writeFile(file, next, 'utf8');
    return { written: true, path: file };
  } catch (err) {
    return { written: false, error: String(err?.message ?? err) };
  }
}

export class StudioService {
  constructor(ctx, { store, trace, legacy = null, nativeDriver = null, nativeDriverFactory = null, nativeStateRoot, onNativeActor = () => {}, legacyAnalysisForTests = false, sessionFirst = false, sessionDriver = null, roleRunner = null, checkRunner = null } = {}) {
    this.ctx = ctx; this.store = store; this.trace = trace; this.legacy = legacy;
    this.testRoleRunner = roleRunner;
    this.testCheckRunner = checkRunner;
    // These seams are trusted constructor code, never model/browser inputs.
    this.nativeDriver = nativeDriver; this.nativeDriverInjected = Boolean(nativeDriver || nativeDriverFactory); this.nativeDriverFactory = nativeDriverFactory; this.nativeStateRoot = nativeStateRoot; this.onNativeActor = onNativeActor; this.legacyAnalysisForTests = legacyAnalysisForTests;
    let host = ctx;
    try { if (ctx?.root) host = ctx.root; } catch { host = ctx; }
    if (!nativeHosts.has(host)) nativeHosts.set(host, { scope: null });
    this.nativeHost = nativeHosts.get(host); this.nativeAvailability = nativeDriver ? 'available' : 'unverified'; this.nativeUnavailableReason = null;
    this.listeners = new Set(); this.waiters = new Map(); this.progress = new Map(); this.commands = new Map(); this.commandDecisions = new Map(); this.children = new Map(); this.extraEngines = new Set(); this._gitFinalizations = new Map(); this._memoryFinalizations = new Map(); this._testWaitingByItem = new Map(); this._activeCheckNodes = new Set(); this._drainTail = Promise.resolve(); this.closed = false;
    this.driver = new AgentDriver(ctx, { trace, onEvent: event => this.record(event), onProgress: update => { this.progress.set(`${update.runId}/${update.nodeId}`, update); this.emit({ runId: update.runId }); }, approveCommand: request => this.requestCommand(request), artifactRead: request => readAllowedArtifact(store, request), onActor: (actor, metadata) => this.prepareNativeActor(actor, metadata) });
    this.sessionDriver = sessionDriver ?? (sessionFirst ? new SessionFirstDriver(ctx, {
      store,
      trace,
      onEvent: event => this.record(event),
      onProgress: update => { this.progress.set(`${update.runId}/${update.nodeId}`, update); this.emit({ runId: update.runId }); },
      artifactRead: request => readAllowedArtifact(store, request),
      setExternalWait: (runId, waiting, waitKey) => this.engineFor(runId)?.setExternalWait?.(runId, waiting, waitKey),
      onChatActivity: info => this.emit(info),
      onActivity: (runId, minRemainingMs) => this.engineFor(runId)?.touchActivity?.(runId, minRemainingMs),
      onBudgetProgress: ({ runId, deltaTotalTokens }) => this.record({ runId, type: 'driver_usage', detail: { totalTokensDelta: deltaTotalTokens } }),
    }) : null);
    this.engine = this.makeEngine();
  }
  setTestRunners({ roleRunner = undefined, checkRunner = undefined, externalOnly = undefined } = {}) {
    if (roleRunner !== undefined) this.testRoleRunner = roleRunner;
    if (checkRunner !== undefined) this.testCheckRunner = checkRunner;
    if (externalOnly !== undefined) this._testRoleRunnerExternalOnly = Boolean(externalOnly);
  }
  backendMetadata() { return { ...nativeRef, availability: this.nativeAvailability, reason: this.nativeUnavailableReason, teamNodesOnly: true, directRolePath: 'native-sdk-role', budgetPolicy: 'explicit-published-maxTotalTokens', budgetOwnerMounted: Boolean(this.nativeBudgetOwner), legacyPolicyModes: ['project-edit', 'trusted-exec'] }; }
  storageEnvelope() { const storageSafety = this.store.safetyStatus?.(); return storageSafety?.quarantined ? { version: '0.2.6', readOnly: true, recoveryRequired: true, storageSafety, itemActions: {}, actions: disabledRunActions('STORE_RECOVERY_REQUIRED: trusted Host recovery required; no storage reset API'), reason: 'STORE_RECOVERY_REQUIRED: reopen storage and reconcile through trusted Host code', nativeBackend: this.backendMetadata() } : null; }
  diagnostics() { return { activeExecutions: this.driver.executions.size + (this.nativeDriver?.executions?.size ?? 0), nativeBackend: this.backendMetadata(), storageSafety: this.store.safetyStatus?.(), storage: this.store.storageTelemetry?.() }; }
  prepareNativeActor(actor, metadata) {
    const prepared = this.ensureNativeBudgetOwner().prepare(actor, metadata);
    return Promise.resolve(this.onNativeActor(actor, metadata)).then(() => prepared);
  }
  async ensureNativeDriver(projectRoot) {
    try { return await this._ensureNativeDriver(projectRoot); }
    catch (error) { this.nativeAvailability = 'unavailable'; this.nativeUnavailableReason = String(error.message ?? error); throw error; }
  }
  ensureNativeBudgetOwner() {
    if (!this.nativeBudgetOwner) this.nativeBudgetOwner = createNativeBudgetOwner({ ctx: this.ctx, onEvent: event => this.record({ ...event, nativeBudgetAccounting: true }), onLimit: ({ runId, error }) => {
      let family;
      try { family = rootRunId(this.store.get('runs', runId)); } catch { /* Unknown storage: revoke every owned managed stage, never use stale records. */ }
      const entries = [...(this.nativeDriver?.executions?.values() ?? [])];
      const affected = entries.filter(entry => !family || rootRunId(entry.run) === family);
      for (const entry of affected) this.nativeDriver?.abortRun?.(entry.run.id, error);
      const roles = [...this.driver.executions.values()].filter(entry => nativeRun(entry.run) && entry.node.type === 'role' && (!family || rootRunId(entry.run) === family));
      for (const entry of roles) this.driver.fenceFailure(entry, error);
      if (!affected.length && !roles.length) this.nativeDriver?.abortRun?.(runId, error);
    } });
    return this.nativeBudgetOwner;
  }
  async _ensureNativeDriver(projectRoot) {
    const configuredRoot = this.nativeStateRoot ?? this.nativeDriver?.stateRoot;
    if (configuredRoot || (!this.nativeDriver && !this.nativeDriverFactory)) {
      const profile = this.ctx.get?.('profileContext'); const home = profile?.home ?? process.env.DSH_HOME;
      const stateRoot = configuredRoot ?? (path.isAbsolute(home ?? '') ? path.join(home, 'profiles', recordKey(profile?.name ?? 'default'), 'team-studio-native-state') : null);
      if (!path.isAbsolute(stateRoot ?? '')) throw new Error('NATIVE_BACKEND_UNAVAILABLE: trusted absolute Host state root required');
      const [root, project] = await Promise.all([canonicalTarget(stateRoot), canonicalTarget(projectRoot)]);
      if (inside(project, root) || inside(root, project)) throw new Error('NATIVE_BACKEND_UNAVAILABLE: protected Host state and project roots must not overlap');
      this.resolvedNativeStateRoot = root;
    }
    if (!this.nativeDriverPromise) this.nativeDriverPromise = (async () => {
      try {
        const budget = this.ensureNativeBudgetOwner();
        if (!this.nativeDriver) {
          const backend = this.nativeDriverFactory ? null : await loadNativeBackend(this.ctx);
          const options = { stateRoot: this.resolvedNativeStateRoot, ...(backend ? { loadBackend: async () => backend } : {}),
            onEvent: event => this.record(event), onProgress: update => { this.progress.set(`${update.runId}/${update.nodeId}`, update); this.emit({ runId: update.runId }); },
            artifactRead: request => readAllowedArtifact(this.store, request), commitAdmission: request => this.store.commitNativeAdmission(request),
            settleDispatch: request => this.recordNativeDispatch(request),
            onActor: (actor, metadata) => this.prepareNativeActor(actor, metadata),
            onAdmitted: metadata => budget.activateRun(metadata.runId),
            beforeMessage: (actor, metadata) => budget.message(metadata.runId, actor.id) };
          this.nativeDriver = this.nativeDriverFactory ? await this.nativeDriverFactory(this.ctx, options) : new NativeTeamDriver(this.ctx, options);
        }
        if (typeof this.nativeDriver?.execute !== 'function' || typeof this.nativeDriver?.close !== 'function' || (!this.nativeDriverInjected && typeof this.nativeDriver.abortRun !== 'function')) throw new Error('Native driver API unavailable');
        await this.nativeDriver.initialize?.(); this.nativeAvailability = 'available'; this.nativeUnavailableReason = null; return this.nativeDriver;
      } catch (error) { this.nativeAvailability = 'unavailable'; this.nativeUnavailableReason = String(error.message ?? error); throw new Error(`NATIVE_BACKEND_UNAVAILABLE: ${this.nativeUnavailableReason}`, { cause: error }); }
    })();
    return this.nativeDriverPromise;
  }
  checkNativeFamily(snapshot, lineage) {
    if (!snapshot.executionBackend) return;
    const family = lineage?.rootRunId;
    const occupied = this.store.list('runs').find(run => nativeRun(run) && !terminal(run.status) && (!family || rootRunId(run) !== family));
    if (occupied) throw new Error('NATIVE_HOST_RUN_ACTIVE: finish or explicitly cancel the current managed run family before admitting another');
    if (this.nativeHost.scope && (!family || this.nativeHost.scope.rootRunId !== family)) throw new Error('NATIVE_HOST_SCOPE_ACTIVE: a managed team is still draining');
  }
  async executeNative(request) {
    const driver = await this.ensureNativeDriver(request.run.snapshot.contextManifest?.projectRoot ?? request.run.snapshot.item.cwd);
    if (this.nativeHost.scope) throw new Error('NATIVE_HOST_SCOPE_ACTIVE: only one managed team stage may execute on this Host; no automatic queue');
    const scope = { runId: request.run.id, rootRunId: rootRunId(request.run), nodeId: request.node.id, attemptId: request.attemptId };
    this.nativeHost.scope = scope;
    try { return await driver.execute(request); }
    finally {
      if (this.store.safetyStatus?.().quarantined) {
        // The Store cannot commit a terminal transition: retire only in-memory
        // native authority/resources, without reading cached rows or writing state.
        const reason = Object.assign(new Error('STORE_RECOVERY_REQUIRED: native resources closed after uncertain storage outcome'), { uncertain: true, code: 'EXTERNAL_EFFECT_UNCERTAIN' });
        for (const entry of [...driver.executions.values()]) driver.abortRun?.(entry.run.id, reason);
        for (const entry of [...this.driver.executions.values()]) if (nativeRun(entry.run) && entry.node.type === 'role') this.driver.fenceFailure(entry, reason);
        this.nativeBudgetOwner?.close(); // In-flight permits may still settle; closed actor IDs stay denied.
      }
      // Failed cleanup leaves surviving actors fenced and keeps the Host slot.
      if (this.nativeHost.scope === scope && !(driver.executions?.size)) this.nativeHost.scope = null;
    }
  }
  async recordNativeDispatch({ binding, team, outcome }) {
    const detail = { outcome: ['accepted', 'unknown'].includes(outcome?.outcome) ? outcome.outcome : 'unknown', operation: String(outcome?.kind ?? outcome?.operation ?? 'dispatch').slice(0, 120),
      ...(typeof team?.id === 'string' ? { nativeTeamId: team.id.slice(0, 180) } : {}),
      ...(outcome?.error ? { reason: String(outcome.error).slice(0, 2000) } : {}) };
    return this.record({ runId: binding.runId, type: 'native_dispatch', nodeId: binding.nodeId, attemptId: binding.attemptId, inputHash: binding.inputHash, detail });
  }
  async sendRunMessage(runId, content, target, attribution) {
    const cleanContent = typeof content === 'string' ? content.trim() : '';
    if (!cleanContent) throw new Error('MESSAGE_CONTENT_REQUIRED: message content cannot be empty');
    const run = this.store.get('runs', runId);
    if (terminal(run.status)) throw new Error('RUN_ALREADY_TERMINAL: cannot send message to a finished run');
    if (sessionFirstRun(run) && this.sessionDriver) return this.sessionDriver.send(runId, cleanContent, target, attribution);
    if (!nativeRun(run)) return this.driver.send(runId, cleanContent, target, attribution);
    const directRoles = [...this.driver.executions.values()].filter(entry => entry.runId === runId && entry.node.type === 'role' && !entry.closing && !entry.finished);
    const teams = [...(this.nativeDriver?.executions?.values() ?? [])].filter(entry => entry.run.id === runId && entry.phase === 'running' && !entry.closing && !entry.resultSubmitted);
    if (directRoles.length && teams.length) throw new Error('Choose a unique active stage before sending a message');
    if (directRoles.length) return this.driver.send(runId, cleanContent, target, attribution);
    if (!this.nativeDriver) throw new Error('NATIVE_DRIVER_UNIQUE_ADMITTED_STAGE_REQUIRED');
    return this.nativeDriver.send(runId, cleanContent, target, attribution);
  }
  makeEngine() {
    return new WorkflowEngine({
      store: this.store,
      executeNode: request => this.executeNode(request),
      maxParallel: 3,
      onChange: run => this.changed(run),
      canResumeRun: run => {
        if (this.runHasCwdWriteConflict(run)) {
          throw new Error('CWD_WRITE_CONFLICT: another write-capable task is already active in this folder; enable Git worktree or wait until it finishes');
        }
      },
    });
  }
  /** Apply the configured archive window now; returns newly archived items. Presentation-only removal. */
  async sweepBoardArchive() {
    const settings = this.store.listBoardSettings();
    const archived = await this.store.sweepStaleBoardItems({ archiveAfterDays: settings.archiveAfterDays });
    for (const item of archived) {
      try {
        const res = await this.sessionDriver?.archiveItemSessions?.(item);
        if (res?.failed?.length) {
          this.ctx.logger?.warn?.(`archiveItemSessions had ${res.failed.length} failure(s) for swept item ${item.id}`);
        }
      } catch (err) {
        this.ctx.logger?.warn?.(err);
      }
    }
    if (archived.length) this.emit();
    return archived;
  }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(value = {}) { for (const listener of this.listeners) { try { listener(value); } catch {} } }
  finalizeRunGitIfNeeded(run) {
    if (!run || run.lineage) return null;
    const existing = this._gitFinalizations.get(run.id);
    if (existing) return existing;
    const item = this.store.table('items').get(run.itemId);
    const gitState = run.git ?? item?.worktreeState;
    if (!gitState?.worktreePath || !gitState?.repoRoot || gitState.worktreeRemoved) return null;
    const work = (async () => {
      try {
        if (this.closed) return null;
        const finalized = await finalizeCardWorktree({
          repoRoot: gitState.repoRoot,
          worktreePath: gitState.worktreePath,
          baseRef: gitState.baseRef || item?.git?.baseRef || '',
          baseSha: gitState.baseSha || '',
          branch: gitState.branch || item?.git?.branch || '',
          cardId: item?.id || run.itemId,
          title: item?.title || run.snapshot?.item?.title || '',
          autoCommit: item?.git?.autoCommit !== false,
        });
        if (!finalized || this.closed) return null;
        const mergedState = { ...gitState, ...finalized };
        await this.store.serialized(async () => {
          const currentItem = this.store.table('items').get(run.itemId);
          if (!currentItem || currentItem.archivedAt) return;
          const stillMatches = Boolean(
            currentItem.git?.enabled &&
            normalizeCwdKey(currentItem.git.repoRoot || currentItem.cwd) === normalizeCwdKey(mergedState.repoRoot) &&
            (!currentItem.git.branch || currentItem.git.branch === mergedState.branch) &&
            (!currentItem.git.baseRef || !mergedState.baseRef || currentItem.git.baseRef === mergedState.baseRef) &&
            (Boolean(currentItem.git.worktreeBaseDir) === (mergedState.inRepoPool === false)) &&
            (!currentItem.git.worktreeBaseDir || !item?.git?.worktreeBaseDir || normalizeCwdKey(currentItem.git.worktreeBaseDir) === normalizeCwdKey(item.git.worktreeBaseDir)) &&
            (!currentItem.worktreeState || !currentItem.worktreeState.worktreeRemoved) &&
            (!currentItem.worktreeState?.worktreePath || normalizeCwdKey(currentItem.worktreeState.worktreePath) === normalizeCwdKey(mergedState.worktreePath))
          );
          if (stillMatches) {
            await this.store.bindItemWorktree({
              itemId: run.itemId,
              worktreeState: mergedState,
              expectedRevision: currentItem.revision,
            });
          }
        }).catch(() => {});
        await this.store.setRunGitState({ runId: run.id, gitState: mergedState }).catch(() => {});
        this.emit({ runId: run.id, itemId: run.itemId });
        return mergedState;
      } catch (err) {
        this.ctx.logger?.warn?.(err);
        return null;
      } finally {
        this._gitFinalizations.delete(run.id);
      }
    })();
    this._gitFinalizations.set(run.id, work);
    return work;
  }
  changed(run) {
    if (terminal(run.status) && !run.lineage && this.nativeBudgetOwner) {
      // Retain shared counters across sequential child stages until the ROOT family finishes.
      for (const member of this.store.list('runs').filter(value => rootRunId(value) === run.id)) this.nativeBudgetOwner.closeRun(member.id);
    }
    const gitFinalization = (run.status === 'succeeded' && !run.lineage)
      ? this.finalizeRunGitIfNeeded(run)
      : null;
    if (terminal(run.status) && !run.lineage) {
      const memMode = run.snapshot?.item?.memoryMode;
      const projRoot = run.git?.repoRoot || run.snapshot?.item?.git?.repoRoot || run.snapshot?.item?.cwd;
      let memTask = null;
      if (run.status === 'succeeded' && memMode === 'shared_readwrite' && projRoot) {
        const nodeVals = Object.values(run.result?.nodes ?? {});
        const summary = typeof run.result === 'string'
          ? run.result
          : String(
              run.result?.result
              ?? run.result?.summary
              ?? nodeVals.map(v => v?.result ?? v?.summary ?? '').filter(Boolean).at(-1)
              ?? '',
            );
        memTask = (async () => {
          if (gitFinalization) await gitFinalization.catch(() => {});
          if (this.closed) return;
          await appendProjectMemory(projRoot, {
            cardId: run.snapshot?.item?.externalTaskId || run.itemId,
            title: run.snapshot?.item?.title || run.itemId,
            summary,
          }).catch(() => {});
        })().finally(() => {
          this._memoryFinalizations.delete(run.id);
        });
        this._memoryFinalizations.set(run.id, memTask);
      }
      queueMicrotask(() => {
        void (async () => {
          if (gitFinalization) await gitFinalization.catch(() => {});
          if (memTask) await memTask.catch(() => {});
          if (this.closed) return;
          await this.drainWipQueue().catch(() => {});
        })();
      });
    }
    this.emit({ runId: run.id, itemId: run.itemId, status: run.status });
    for (const notify of this.waiters.get(run.id) ?? []) notify(run);
    if (run.status === 'succeeded' && !run.lineage) {
      queueMicrotask(async () => {
        try {
          if (gitFinalization) await gitFinalization;
          if (this.closed) return;
          const item = this.store.table('items').get(run.itemId);
          if (!item || item.activeRunId || item.archivedAt || item.externalTaskId || !isKanbanColStatus(item.status) || item.history.at(-1) !== run.id || !item.teamRevisionId) return;
          const cols = this.store.table('teamRevisions').get(item.teamRevisionId)?.team?.kanbanColumns ?? [];
          const idx = cols.findIndex(c => `col:${c.id}` === item.status);
          if (idx < 0 || cols[idx].autoAdvance !== true) return;
          if (run.snapshot?.item?.teamRevisionId !== item.teamRevisionId) return;
          if (!run.snapshot?.workflow?.nodes?.some(n => n.type === 'role' && n.config?.columnId === cols[idx].id && run.nodes?.[n.id]?.status === 'succeeded')) return;
          const nextStatus = idx + 1 < cols.length ? `col:${cols[idx + 1].id}` : 'review';
          await this.operate('move_item', { id: item.id, expectedRevision: item.revision, status: nextStatus }, 'user');
        } catch (err) {
          this.ctx.logger?.warn?.(err);
        }
      });
    }
  }
  async initialize() {
    if (!this.store.hasExternalHistoryDomain?.() && typeof this.ctx?.storageDomain?.open === 'function') {
      try {
        const hd = await this.ctx.storageDomain.open(historyDomainSpec);
        if (hd && typeof hd.table === 'function') {
          this._ownedHistoryDomain = hd;
          this.store.attachHistoryDomain(hd);
        } else {
          await hd?.close?.();
        }
      } catch (err) {
        this.ctx.logger?.warn?.(err);
      }
    }
    await this.driver.initialize();
    await this.sessionDriver?.initialize?.();
    await this.engine.recover();
    // Archive sweep: runs once at startup and then periodically; failures degrade to a log line.
    this._archiveSweepTimer = setInterval(() => { void this.sweepBoardArchive().catch(error => this.ctx.logger?.warn?.(error)); }, 5 * 60 * 1000);
    this._archiveSweepTimer.unref?.();
    void this.sweepBoardArchive().catch(error => this.ctx.logger?.warn?.(error));
    // Existing draft ids stay stable; published legacy runs remain available via
    // their original read-only viewer. Unpublished permissions are not granted.
    if (this.legacy) for (const draft of this.legacy.list('drafts')) {
      if (this.store.table('teamDrafts').get(draft.id)) continue;
      await this.store.saveTeam({ id: draft.id, expectedRevision: 0, team: validateTeamNext(draft.team) });
    }
    if (!this.store.list('workflowDrafts').length) {
      await this.store.saveWorkflow({ id: 'builtin-coordination', expectedRevision: 0, workflow: basicWorkflow() });
      await this.store.saveWorkflow({ id: 'builtin-development', expectedRevision: 0, workflow: developmentWorkflow() });
    }
    for (const preset of BUILTIN_PIPELINES) {
      const draftId = builtinDraftIdForPreset(preset.id);
      if (!draftId) continue;
      let draft = this.store.table('workflowDrafts').get(draftId);
      if (!draft) {
        const workflow = compileStagesToWorkflow({ name: preset.name, description: preset.description }, preset.stages);
        draft = await this.store.saveWorkflow({ id: draftId, expectedRevision: 0, workflow });
      }
      if (!this.store.list('workflowRevisions').some(rec => rec.draftId === draftId)) {
        await this.store.publishWorkflow({ id: draftId, expectedRevision: draft.revision });
      }
    }
    return this;
  }
  resolveDefaultWorkflowForTeam(team) {
    const defaultId = String(team?.defaultPipelineId ?? '').trim();
    if (defaultId) {
      const builtinDraft = builtinDraftIdForPreset(defaultId);
      if (builtinDraft) {
        const rev = this.store.list('workflowRevisions')
          .filter(r => r.draftId === builtinDraft)
          .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
        if (rev?.workflow) return rev.workflow;
        const preset = BUILTIN_PIPELINES.find(p => p.id === defaultId);
        if (preset) return compileStagesToWorkflow({ name: preset.name, description: preset.description }, preset.stages);
      }
      const match = this.store.list('workflowRevisions')
        .filter(r => r.id === defaultId || r.draftId === defaultId)
        .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
      if (match?.workflow) return match.workflow;
    }
    return basicWorkflow();
  }
  async models() {
    return Promise.all(this.ctx.llm.listProviders().map(async provider => {
      try { return { ...provider, models: await Promise.all((await this.ctx.llm.listModels(provider.id)).map(async model => ({ ...model, reasoning: (await this.ctx.llm.resolveModelInfo(provider.id, model.id)).reasoning ?? null }))) }; }
      catch (error) { return { ...provider, models: [], error: String(error.message ?? error) }; }
    }));
  }
  async agentPresets() {
    const out = [];
    const seen = new Set();
    try {
      if (typeof this.ctx.agentPresets?.list === 'function') {
        const listed = await this.ctx.agentPresets.list();
        for (const item of Array.isArray(listed) ? listed : []) {
          const id = String(item?.id ?? '').trim();
          if (!id || seen.has(id) || id.startsWith('team-studio-') || item?.broken) continue;
          seen.add(id);
          out.push({
            id,
            name: String(item?.name ?? id).trim() || id,
            ...(item?.description ? { description: String(item.description).slice(0, 240) } : {}),
            ...(Number.isFinite(item?.order) ? { order: item.order } : {}),
          });
        }
      }
    } catch {
      // Best-effort preset discovery; fall back to standard only.
    }
    if (!seen.has('standard')) {
      out.unshift({ id: 'standard', name: 'Standard', order: -1 });
    }
    return out;
  }
  directoryPickerKind() {
    const kind = this.ctx.get?.('directoryPicker')?.capability?.()?.kind;
    return kind === 'native' || kind === 'browse' ? kind : null;
  }
  listWorkspaces() {
    const norm = p => {
      const s = String(p ?? '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
      return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s;
    };
    const seen = new Set();
    const out = [];
    const push = (entry) => {
      const rawPath = String(entry?.path ?? '').trim();
      const key = norm(rawPath);
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push({
        id: String(entry.id ?? rawPath),
        title: String(entry.title || path.basename(rawPath) || rawPath),
        path: rawPath,
        source: entry.source || 'workspace',
      });
    };
    const regList = [...(this.ctx.get?.('workspaceRegistry')?.list?.() ?? [])]
      .sort((a, b) => String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? '')));
    for (const ws of regList) {
      if (!ws?.path) continue;
      push({ id: ws.id ?? ws.path, title: ws.title, path: ws.path, source: 'workspace' });
    }
    const def = this.ctx.workingDirectory?.defaultDirectory;
    if (def) push({ id: '__default__', title: path.basename(def) || def, path: def, source: 'default' });
    const recentItems = [...this.store.list('items')]
      .filter(it => !/^\s*\[(?:self-test|помощник|e5 smoke)\]/i.test(it.title ?? ''))
      .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
    for (const item of recentItems) {
      if (!item?.cwd) continue;
      push({ id: `recent:${norm(item.cwd)}`, title: path.basename(item.cwd) || item.cwd, path: item.cwd, source: 'recent' });
    }
    return out;
  }
  async record({ runId, type, nativeBudgetAccounting = false, ...fields }) {
    const audit = ['driver_session', 'driver_delivery', 'driver_effect', 'native_dispatch', 'native_budget_usage'].includes(type) || nativeBudgetAccounting;
    const settlement = nativeBudgetAccounting || (['driver_delivery', 'driver_effect'].includes(type) && fields.detail?.status !== 'pending') || (type === 'native_dispatch' && ['accepted', 'unknown'].includes(fields.detail?.outcome));
    if (this.closed && !settlement) { if (audit) throw new Error('Execution audit unavailable during unload'); return; }
    await this.store.serialized(async () => {
      const current = this.store.get('runs', runId);
      if (terminal(current.status)) { if (audit) throw new Error('Execution audit cannot extend a terminal run'); return; }
      await this.store.updateRun(runId, current.revision, next => {
        if (type === 'driver_session') {
          const binding = jsonClone(fields.detail); const state = next.nodes[binding.nodeId];
          if (state?.status !== 'running' || state.attemptId !== binding.attemptId || state.inputHash !== binding.inputHash) throw new Error('EXECUTION_SESSION_BINDING_STALE');
          const existing = (next.executionSessions ?? []).find(value => value.sessionId === binding.sessionId);
          // Cold resume creates a fresh Agent handle for the same native log.
          // Preserve the first binding timestamp; it is not part of identity.
          if (existing && contentHash({ ...existing, boundAt: 0 }) !== contentHash({ ...binding, boundAt: 0 })) throw new Error('EXECUTION_SESSION_IDENTITY_CONFLICT');
          if (!existing) next.executionSessions = [...(next.executionSessions ?? []), binding];
        }
        if (type === 'driver_delivery') {
          const receipt = jsonClone(fields.detail); const receipts = next.deliveryReceipts ?? [];
          const index = receipts.findIndex(value => value.id === receipt.id);
          next.deliveryReceipts = index < 0 ? [...receipts, receipt] : receipts.map((value, at) => at === index ? receipt : value);
        }
        if (type === 'driver_effect') {
          const effect = jsonClone(fields.detail); const effects = next.effectReceipts ?? [];
          const index = effects.findIndex(value => value.id === effect.id);
          next.effectReceipts = index < 0 ? [...effects, effect] : effects.map((value, at) => at === index ? effect : value);
        }
        if (type === 'driver_usage') {
          const prevTotal = next.budget?.totalTokens ?? 0;
          const nextTotal = fields.detail?.totalTokens !== undefined
            ? Math.max(prevTotal, Number(fields.detail.totalTokens) || 0)
            : prevTotal + Math.max(0, Number(fields.detail?.totalTokensDelta) || 0);
          next.budget = {
            modelSteps: Math.max(next.budget?.modelSteps ?? 0, fields.detail?.steps ?? 0),
            messages: Math.max(next.budget?.messages ?? 0, fields.detail?.messages ?? 0),
            ...(nextTotal > 0 ? { totalTokens: nextTotal } : (next.budget?.totalTokens !== undefined ? { totalTokens: next.budget.totalTokens } : {})),
          };
        }
        if (type === 'native_dispatch') {
          const state = next.nodes[fields.nodeId];
          if (!state || state.attemptId !== fields.attemptId || state.inputHash !== fields.inputHash || !nativeRun(next)) throw new Error('NATIVE_DISPATCH_BINDING_STALE');
        }
        const eventFields = ['driver_delivery', 'driver_effect'].includes(type) ? { detail: { id: fields.detail.id, status: fields.detail.status } } : jsonClone(fields);
        next.events = [...next.events, { type, at: Date.now(), ...eventFields }].slice(-512); return next;
      });
    });
    this.emit({ runId });
  }
  collectPriorKanbanContext(item) {
    const parts = [];
    for (const runId of (item.history ?? []).slice(-6)) {
      const prevRun = this.store.getRun?.(runId) ?? this.store.table('runs').get(runId);
      if (!prevRun || prevRun.status !== 'succeeded') continue;
      const roleNodes = (prevRun.snapshot?.workflow?.nodes ?? []).filter(n => n.type === 'role');
      const snippets = [];
      for (const rn of roleNodes) {
        const outText = prevRun.nodes?.[rn.id]?.output?.result;
        if (typeof outText === 'string' && outText.trim()) {
          snippets.push(`[${rn.label || rn.config.role} (${rn.config.role})]:\n${outText.trim().slice(0, 2500)}`);
        }
      }
      if (!snippets.length) {
        const arts = this.store.listArtifacts(prevRun.id);
        for (const a of arts.slice(0, 2)) {
          if (a.content?.trim()) snippets.push(`[${a.title}]:\n${a.content.trim().slice(0, 2500)}`);
        }
      }
      if (snippets.length) parts.push(...snippets);
    }
    if (!parts.length) return '';
    return `Результаты предыдущих стадий карточки:\n${parts.slice(-4).join('\n\n')}`.slice(0, 10000);
  }
  buildKanbanColumnWorkflow(item, team, col) {
    const basePrompt = col.prompt?.trim() || `Выполни работу стадии «${col.title}» для этой карточки и зафиксируй конкретный результат для следующей роли.`;
    const prior = this.collectPriorKanbanContext(item);
    const stagePrompt = prior ? `${basePrompt}\n\n${prior}`.slice(0, 23500) : basePrompt.slice(0, 23500);
    const stageNodeId = ['start', 'end'].includes(col.id) ? `col-${col.id}` : col.id;
    return validateWorkflow({
      name: `Канбан · ${col.title}`,
      nodes: [
        { id: 'start', type: 'start', label: 'Вход', x: 40, y: 100, config: {} },
        {
          id: stageNodeId,
          type: 'role',
          label: col.title,
          x: 300,
          y: 100,
          config: {
            role: col.role,
            prompt: stagePrompt,
            ...(col.readOnly ? { readOnly: true } : {}),
            sessionMode: col.sessionMode ?? 'reuse_role',
            columnId: col.id,
          },
        },
        { id: 'end', type: 'end', label: 'Итог', x: 560, y: 100, config: {} },
      ],
      edges: [
        { id: 'e-start', source: 'start', target: stageNodeId, when: 'always' },
        { id: 'e-end', source: stageNodeId, target: 'end', when: 'always' },
      ],
    });
  }
  async startItem(input, engine = this.engine, continuation = null) {
    if (input.executionBackend !== undefined || input.backend !== undefined || input.legacyAnalysisForTests !== undefined) throw new Error('BACKEND_SERVER_OWNED: callers cannot choose an execution backend');
    let item = this.store.get('items', input.id);
    if (item.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
    if (input.idempotencyKey) {
      const previous = this.store.findAdmission({ itemId: input.id, expectedRevision: input.expectedRevision, idempotencyKey: input.idempotencyKey });
      if (previous) { if (previous.status === 'queued') await engine.start(previous.id); return this.store.get('runs', previous.id); }
    }
    const lastRunId = item.history?.at(-1);
    if (lastRunId && this._gitFinalizations.has(lastRunId)) {
      await this._gitFinalizations.get(lastRunId);
      item = this.store.get('items', input.id);
      if (item.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
    }
    if (input.expectedRevision !== undefined && item.revision !== input.expectedRevision) {
      throw new Error('STALE_REVISION: reload before changing this record');
    }
    if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN');
    if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before starting');
    if (item.status === 'done') throw new Error('ACCEPTED_ITEM: edit/reopen explicitly before starting new work');
    if (item.history.length >= 128) throw new Error('WorkItem run-history capacity exceeded');
    if (item.originSessionId && this.store.list('items').some(other => other.id !== item.id && other.originSessionId === item.originSessionId && other.activeRunId)) {
      throw new Error('SESSION_HAS_ACTIVE_RUN');
    }
    const team = this.store.get('teamRevisions', item.teamRevisionId).team;
    let workflow;
    let isKanbanRun = false;
    const allowKanbanCols = !item.externalTaskId;
    if (allowKanbanCols && isKanbanColStatus(item.status)) {
      isKanbanRun = true;
      const colId = item.status.slice(4);
      const col = (team.kanbanColumns ?? []).find(c => c.id === colId);
      if (!col) throw new Error(`UNKNOWN_KANBAN_COLUMN: ${item.status}`);
      workflow = this.buildKanbanColumnWorkflow(item, team, col);
    } else if (allowKanbanCols && Array.isArray(team.kanbanColumns) && team.kanbanColumns.length > 0 && ['backlog', 'ready'].includes(item.status)) {
      isKanbanRun = true;
      workflow = this.buildKanbanColumnWorkflow(item, team, team.kanbanColumns[0]);
    } else {
      const baseWorkflow = item.workflowRevisionId ? this.store.get('workflowRevisions', item.workflowRevisionId).workflow : this.resolveDefaultWorkflowForTeam(team);
      workflow = compileWorkflowWithCoordinator(baseWorkflow, team, {
        useKanbanColumns: false,
        isInternalFixture: isInternalFixtureTeam(team),
      });
    }
    // Models and target directory validated BEFORE durable admission. No file
    // data is sent to a model by this validation.
    const normalized = await this.driver.normalizeTeam(team);
    const useSessionFirst = Boolean(this.sessionDriver || this.testRoleRunner) && !isInternalFixtureTeam(team);
    const managed = !useSessionFirst && team.policy.mode === 'analysis' && !this.legacyAnalysisForTests;
    if (managed && (!Number.isSafeInteger(team.limits.maxTotalTokens) || team.limits.maxTotalTokens < 1)) throw new Error('NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED: publish an explicit maxTotalTokens quota before native admission');
    if (managed && contentHash(normalized) !== contentHash(team)) throw new Error('NATIVE_PUBLISHED_ROUTE_DRIFT: normalized published routes changed; republish and review the team');
    if (managed) for (const node of workflow.nodes) if (node.type === 'team' && node.config.teamRevisionId) {
      const selected = this.store.get('teamRevisions', node.config.teamRevisionId).team;
      if (selected.policy.mode !== 'analysis') throw new Error('Native child team must remain analysis-only');
      if (!Number.isSafeInteger(selected.limits.maxTotalTokens) || selected.limits.maxTotalTokens < 1) throw new Error('NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED: republish the selected child team with an explicit quota');
      if (contentHash(await this.driver.normalizeTeam(selected)) !== contentHash(selected)) throw new Error('NATIVE_PUBLISHED_ROUTE_DRIFT: republish the selected child team');
    }
    if (managed) {
      this.checkNativeFamily({ executionBackend: nativeRef });
    }
    const reuseExistingWtPath = (() => {
      if (!item.git?.enabled) return '';
      const priorWt = item.worktreeState ?? null;
      const branchMatchesPrior = Boolean(priorWt && !priorWt.worktreeRemoved && (!item.git.branch || item.git.branch === priorWt.branch));
      const baseMatchesPrior = Boolean(priorWt && (!item.git.baseRef || !priorWt.baseRef || item.git.baseRef === priorWt.baseRef));
      const poolMatchesPrior = Boolean(priorWt && (Boolean(item.git.worktreeBaseDir) === (priorWt.inRepoPool === false)));
      return (branchMatchesPrior && baseMatchesPrior && poolMatchesPrior) ? priorWt.worktreePath : '';
    })();
    const willQueueWip = !continuation && this._wouldWipQueue(item, team, input);
    let activeWorktree = null;
    if (item.git?.enabled && (!willQueueWip || reuseExistingWtPath)) {
      const priorWt = item.worktreeState ?? null;
      const requestedRepoRoot = item.git.repoRoot || item.cwd;
      const requestedBranch = item.git.branch || priorWt?.branch || '';
      const requestedBaseRef = item.git.baseRef || '';
      const targetRepoKey = normalizeCwdKey(requestedRepoRoot);
      if (requestedBranch) {
        for (const other of this.store.list('items')) {
          if (!other || other.id === item.id) continue;
          const otherWt = (other.worktreeState?.worktreePath && !other.worktreeState?.worktreeRemoved) ? other.worktreeState : null;
          if (otherWt && normalizeCwdKey(otherWt.repoRoot) === targetRepoKey && String(otherWt.branch ?? '').trim() === requestedBranch) {
            throw new Error(`WORKTREE_OWNERSHIP_CONFLICT: branch ${requestedBranch} is already owned by card ${other.id}`);
          }
        }
      }
      activeWorktree = await ensureCardWorktree({
        repoRoot: requestedRepoRoot,
        baseRef: requestedBaseRef,
        branch: requestedBranch,
        cardId: item.id,
        title: item.title,
        worktreeBaseDir: item.git.worktreeBaseDir || '',
        existingWorktreePath: reuseExistingWtPath,
        existingBaseSha: reuseExistingWtPath ? (priorWt?.baseSha || '') : '',
        existingBaseRef: reuseExistingWtPath ? (priorWt?.baseRef || '') : '',
      });
    }
    let run;
    const projectMemory = await loadProjectMemory(item.git?.repoRoot || item.cwd, item.memoryMode);
    try {
      const contextManifest = await captureContext(this.ctx, activeWorktree ? { ...item, cwd: activeWorktree.worktreePath } : item);
      if (managed && directTeam(workflow)) await this.ensureNativeDriver(contextManifest.projectRoot);
      const snapshot = { item, team, workflow, contextManifest, ...(useSessionFirst ? { executionBackend: SESSION_FIRST_BACKEND } : managed ? { executionBackend: nativeRef } : {}) };
      const inputHash = runInputHash(snapshot);
      run = await this.store.serialized(async () => {
        if (input.idempotencyKey) {
          const previous = this.store.findAdmission({ itemId: item.id, expectedRevision: input.expectedRevision, idempotencyKey: input.idempotencyKey });
          if (previous) return previous;
        }
        this.checkNativeFamily(snapshot);
        return this.store.admitRun({
          itemId: item.id,
          expectedRevision: input.expectedRevision,
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          ...(activeWorktree ? { git: activeWorktree } : {}),
          ...(input.force === true ? { force: true } : {}),
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          ...(Array.isArray(input.activeWorkspaceIds) ? { activeWorkspaceIds: input.activeWorkspaceIds } : {}),
          ...(Number.isInteger(input.reworkRound) ? { reworkRound: input.reworkRound } : {}),
          ...(input.reworkFeedback ? { reworkFeedback: input.reworkFeedback } : {}),
          ...(projectMemory ? { projectMemory } : {}),
          isInternalFixture: isInternalFixtureTeam(team) || isKanbanRun,
          snapshot,
          inputHash,
        });
      });
    } catch (err) {
      if (activeWorktree && !activeWorktree.reused && activeWorktree.worktreePath) {
        await removeCardWorktree({
          repoRoot: activeWorktree.repoRoot,
          worktreePath: activeWorktree.worktreePath,
          force: true,
          branch: activeWorktree.branch || '',
          deleteBranch: Boolean(activeWorktree.branchCreated),
        }).catch(() => {});
      }
      throw err;
    }
    if (run.wipWait && activeWorktree && !activeWorktree.reused && activeWorktree.worktreePath) {
      await removeCardWorktree({
        repoRoot: activeWorktree.repoRoot,
        worktreePath: activeWorktree.worktreePath,
        force: true,
        branch: activeWorktree.branch || '',
        deleteBranch: Boolean(activeWorktree.branchCreated),
      }).catch(() => {});
    }
    if (input.fromStageId && run.status === 'queued') {
      await this._seedStartFromStage(run.id, input.fromStageId);
    }
    if (continuation && run.status === 'queued' && !run.wipWait) {
      await this._seedContinuationNodes(run.id, continuation, engine);
    }
    if (run.status === 'queued' && !run.wipWait) await engine.start(run.id);
    this.emit({ runId: run.id, itemId: item.id });
    return this.store.get('runs', run.id);
  }
  async _seedStartFromStage(runId, fromStageId) {
    const run = this.store.get('runs', runId);
    const stages = run.snapshot?.workflow?.stages ?? [];
    const targetIdx = stages.findIndex(s => s?.id === fromStageId);
    if (targetIdx <= 0) return;
    const skipIds = new Set();
    if (Object.hasOwn(run.nodes, 'lead-plan')) skipIds.add('lead-plan');
    for (let i = 0; i < targetIdx; i += 1) {
      const s = stages[i];
      if (!s?.id) continue;
      skipIds.add(s.id);
      skipIds.add(`${s.id}-split`);
      skipIds.add(`${s.id}-join`);
      skipIds.add(`${s.id}-gate`);
      skipIds.add(`${s.id}-lead-gate`);
      skipIds.add(`${s.id}-lead-cond`);
      if (s.mode === 'parallel' && Array.isArray(s.roles)) {
        for (let r = 1; r <= s.roles.length; r += 1) skipIds.add(`${s.id}-${r}`);
      }
    }
    await this.store.updateRun(runId, run.revision, next => {
      for (const id of skipIds) {
        if (next.nodes[id]) next.nodes[id] = { status: 'skipped', attempt: 0, output: { skippedByCondition: true } };
      }
      return next;
    });
  }
  _wouldWipQueue(item, team, input = {}) {
    if (!item || !team || input?.force === true) return false;
    const projLimits = this.store.listBoardSettings?.()?.projectLimits ?? {};
    const itemProjCwdKey = canonicalProjectKey({ cwd: item.cwd });
    const itemProjWsKey = input?.workspaceId ? canonicalProjectKey({ workspaceId: input.workspaceId }) : '';
    const matchedProjKey = [itemProjCwdKey, itemProjWsKey].find(k => k && Number(projLimits[k] ?? 0) >= 1) || '';
    const projLimit = matchedProjKey ? Number(projLimits[matchedProjKey] ?? 0) : 0;
    const teamKey = this.store.table('teamRevisions').get(item.teamRevisionId)?.draftId || item.teamRevisionId;
    const teamLimit = Number(team.limits?.maxConcurrentTasks ?? 0);
    if (teamLimit < 1 && projLimit < 1) return false;
    let activeTeamCount = 0;
    let activeProjCount = 0;
    for (const other of this.store.list('items')) {
      if (!other || other.id === item.id || !other.activeRunId) continue;
      const otherRun = this.store.table('runs').get(other.activeRunId);
      if (!otherRun || otherRun.lineage || terminal(otherRun.status) || (otherRun.status === 'queued' && otherRun.wipWait)) continue;
      if (teamLimit >= 1 && other.teamRevisionId) {
        const otherTeamKey = this.store.table('teamRevisions').get(other.teamRevisionId)?.draftId || other.teamRevisionId;
        if (otherTeamKey === teamKey) activeTeamCount += 1;
      }
      if (projLimit >= 1) {
        const otherProjKey = canonicalProjectKey({ cwd: otherRun.snapshot?.contextManifest?.projectRoot ?? other.cwd });
        if (otherProjKey && otherProjKey === itemProjCwdKey) activeProjCount += 1;
        else if (matchedProjKey === itemProjWsKey && other.externalTaskId && input?.activeWorkspaceIds?.includes?.(other.externalTaskId)) activeProjCount += 1;
      }
    }
    return (teamLimit >= 1 && activeTeamCount >= teamLimit) || (projLimit >= 1 && activeProjCount >= projLimit);
  }
  async drainWipQueue() {
    const work = this._drainTail.then(async () => {
      if (this.closed) return [];
      const pendingGit = [...this._gitFinalizations.values()];
      if (pendingGit.length > 0) await Promise.allSettled(pendingGit);
      const promotedIds = [];
      const queuedRuns = this.store.listQueuedRuns();
      for (const queuedRun of queuedRuns) {
        if (this.closed) break;
        const item = this.store.table('items').get(queuedRun.itemId);
        if (!item || item.activeRunId !== queuedRun.id || item.archivedAt) continue;
        let allocatedWt = null;
        try {
          let updatedContextManifest = null;
          if (item.git?.enabled) {
            const priorWt = item.worktreeState ?? null;
            const requestedRepoRoot = item.git.repoRoot || item.cwd;
            const requestedBranch = item.git.branch || priorWt?.branch || '';
            const requestedBaseRef = item.git.baseRef || '';
            const branchMatchesPrior = Boolean(priorWt && !priorWt.worktreeRemoved && (!item.git.branch || item.git.branch === priorWt.branch));
            const baseMatchesPrior = Boolean(priorWt && (!item.git.baseRef || !priorWt.baseRef || item.git.baseRef === priorWt.baseRef));
            const poolMatchesPrior = Boolean(priorWt && (Boolean(item.git.worktreeBaseDir) === (priorWt.inRepoPool === false)));
            const reuseExistingWtPath = (branchMatchesPrior && baseMatchesPrior && poolMatchesPrior) ? priorWt.worktreePath : '';
            allocatedWt = await ensureCardWorktree({
              repoRoot: requestedRepoRoot,
              baseRef: requestedBaseRef,
              branch: requestedBranch,
              cardId: item.id,
              title: item.title,
              worktreeBaseDir: item.git.worktreeBaseDir || '',
              existingWorktreePath: reuseExistingWtPath,
              existingBaseSha: reuseExistingWtPath ? (priorWt?.baseSha || '') : '',
              existingBaseRef: reuseExistingWtPath ? (priorWt?.baseRef || '') : '',
            });
            const priorManifestRoot = queuedRun.snapshot?.contextManifest?.projectRoot || '';
            if (!priorManifestRoot || normalizeCwdKey(priorManifestRoot) !== normalizeCwdKey(allocatedWt.worktreePath)) {
              updatedContextManifest = await captureContext(this.ctx, { ...item, cwd: allocatedWt.worktreePath });
            }
          }
          const res = await this.store.promoteQueuedRun(queuedRun.id, {
            ...(allocatedWt ? { git: allocatedWt } : {}),
            ...(updatedContextManifest ? { contextManifest: updatedContextManifest } : {}),
          });
          if (res?.promoted) {
            promotedIds.push(queuedRun.id);
            await this.engine.start(queuedRun.id);
            this.emit({ runId: queuedRun.id, itemId: queuedRun.itemId });
          } else if (allocatedWt && !allocatedWt.reused && allocatedWt.worktreePath) {
            await removeCardWorktree({
              repoRoot: allocatedWt.repoRoot,
              worktreePath: allocatedWt.worktreePath,
              force: true,
              branch: allocatedWt.branch || '',
              deleteBranch: Boolean(allocatedWt.branchCreated),
            }).catch(() => {});
          }
        } catch (err) {
          if (allocatedWt && !allocatedWt.reused && allocatedWt.worktreePath) {
            await removeCardWorktree({
              repoRoot: allocatedWt.repoRoot,
              worktreePath: allocatedWt.worktreePath,
              force: true,
              branch: allocatedWt.branch || '',
              deleteBranch: Boolean(allocatedWt.branchCreated),
            }).catch(() => {});
          }
          this.ctx.logger?.warn?.(err);
        }
      }
      return promotedIds;
    });
    this._drainTail = work.catch(() => {});
    return work;
  }
  resolveNodeSessionBinding(item, run, node, team) {
    const execNodes = (run.snapshot?.workflow?.nodes ?? []).filter(n => n.type === 'role' || n.type === 'team');
    let roleName = 'lead';
    let roleTitle = team?.coordinator?.title || 'lead';
    if (node?.type === 'role') {
      const resolved = resolveTeamMemberProfile(team, node.config.role, {
        readOnly: Boolean(node.config.readOnly),
        allowFallback: true,
      });
      roleName = resolved?.name || node.config.role;
      roleTitle = resolved?.profile?.title || node.label || roleName;
    } else if ((team?.coordinatorMode === 'none' || execNodes.length <= 1) && (team?.roles?.length ?? 0) === 1) {
      const sole = team.roles[0];
      roleName = sole.name;
      roleTitle = sole.title || sole.name;
    }
    const isSingleExec = execNodes.length <= 1;
    const sessionMode = node?.config?.sessionMode;
    const bindKey = sessionMode === 'reuse_card' ? 'primary' : (sessionMode ? roleName : (isSingleExec ? 'primary' : roleName));
    const fromRun = [...(run.executionSessions ?? [])].reverse().find(s => s.nodeId === node?.id)?.sessionId;
    const sessionId = fromRun || item?.roleSessions?.[bindKey] || item?.roleSessions?.[roleName] || '';
    return { roleName, roleTitle, sessionId };
  }
  inspectContinuation(item) {
    if (!item || item.archivedAt || !item.teamRevisionId || item.status === 'done' || ['backlog', 'ready'].includes(item.status)) return null;
    const lastRunId = item.activeRunId ?? item.history?.at(-1);
    if (!lastRunId) return null;
    const lastRun = this.store.getRun?.(lastRunId) ?? this.store.table('runs').get(lastRunId);
    if (!lastRun || !sessionFirstRun(lastRun)) return null;
    if (!['failed', 'cancelled', 'recovery_required', 'paused'].includes(lastRun.status)) return null;
    if (item.activeRunId && !['recovery_required', 'paused'].includes(lastRun.status)) return null;
    if (['recovery_required', 'paused'].includes(lastRun.status)) {
      const ctx = this.engineFor(lastRun.id)?.contexts?.get(lastRun.id);
      if (ctx?.active?.size > 0) return null;
    }
    let graph;
    try { graph = compileWorkflowGraph(lastRun.snapshot.workflow); } catch { return null; }
    const interruptedNode = graph.order
      .map(id => graph.nodes.get(id))
      .find(node => (node.type === 'role' || node.type === 'team' || (node.type === 'join' && Boolean(node.config?.checkCommand))) && ['cancelled', 'failed'].includes(lastRun.nodes?.[node.id]?.status));
    if (!interruptedNode) return null;
    const idx = graph.order.indexOf(interruptedNode.id);
    const nextNode = graph.order
      .slice(idx + 1)
      .map(id => graph.nodes.get(id))
      .find(node => (node.type === 'role' || node.type === 'team' || (node.type === 'join' && Boolean(node.config?.checkCommand))) && lastRun.nodes?.[node.id]?.status !== 'succeeded');
    const isJoinCheck = interruptedNode.type === 'join';
    const { roleName, roleTitle, sessionId } = isJoinCheck
      ? { roleName: 'check', roleTitle: interruptedNode.label || interruptedNode.id, sessionId: '' }
      : this.resolveNodeSessionBinding(item, lastRun, interruptedNode, lastRun.snapshot.team);
    const chatRunning = Boolean(this.sessionDriver?.activeChatByItem?.has(item.id));
    const isResumeBranch = ['recovery_required', 'paused'].includes(lastRun.status) && item.activeRunId === lastRun.id;
    const activeWtPath = (item.worktreeState?.worktreePath && !item.worktreeState?.worktreeRemoved) ? item.worktreeState.worktreePath : '';
    const cwdConflict = isResumeBranch
      ? this.runHasCwdWriteConflict(lastRun)
      : (lastRun.snapshot?.team?.policy?.mode !== 'analysis' && hasActiveCwdWriteConflict({
          items: this.store.list('items'),
          getRun: id => this.store.table('runs').get(id),
          externalLocks: this.store.listExternalCwdLocks(),
          itemId: item.id,
          targetCwd: activeWtPath || item.cwd,
        }));
    const failedCheckGate = Boolean(interruptedNode.config?.checkCommand) && (
      isJoinCheck ||
      /Host check (?:failed|cancelled)/i.test(String(lastRun.nodes?.[interruptedNode.id]?.error ?? lastRun.error ?? ''))
    );
    const hasStoredChat = Boolean(!failedCheckGate && sessionId && item.lastChatTurn?.sessionId === sessionId && item.lastChatTurn?.summary?.trim());
    const hasLiveChat = Boolean(!failedCheckGate && !chatRunning && sessionId && this.sessionDriver?.readSessionLatestTextSync?.(sessionId));
    const uncertainEffect = hasUncertainEffect(lastRun);
    if (uncertainEffect) {
      return {
        allowed: false,
        reason: 'RECOVERY_RECONCILIATION_REQUIRED',
        requiresReconciliation: true,
        id: item.id,
        expectedRevision: item.revision,
        userOnly: true,
        runId: lastRun.id,
        runStatus: lastRun.status,
        interruptedNodeId: interruptedNode.id,
        interruptedLabel: interruptedNode.label || roleTitle || interruptedNode.id,
        nextNodeId: nextNode?.id ?? '',
        nextLabel: nextNode ? (nextNode.label || nextNode.id) : '',
        role: roleName,
        ...(sessionId ? { sessionId } : {}),
        hasChatTurn: hasStoredChat || hasLiveChat,
        ...(failedCheckGate ? { checkGateFailed: true } : {}),
      };
    }
    return {
      allowed: !chatRunning && !cwdConflict,
      reason: chatRunning ? 'CHAT_STILL_RUNNING' : (cwdConflict ? 'CWD_WRITE_CONFLICT' : null),
      id: item.id,
      expectedRevision: item.revision,
      userOnly: true,
      runId: lastRun.id,
      runStatus: lastRun.status,
      interruptedNodeId: interruptedNode.id,
      interruptedLabel: interruptedNode.label || roleTitle || interruptedNode.id,
      nextNodeId: nextNode?.id ?? '',
      nextLabel: nextNode ? (nextNode.label || nextNode.id) : '',
      role: roleName,
      ...(sessionId ? { sessionId } : {}),
      hasChatTurn: hasStoredChat || hasLiveChat,
      ...(failedCheckGate ? { checkGateFailed: true } : {}),
    };
  }
  async _seedContinuationNodes(newRunId, continuation, engine) {
    const newRun = this.store.get('runs', newRunId);
    const graph = compileWorkflowGraph(newRun.snapshot.workflow);
    if (!graph.nodes.has(continuation.interruptedNodeId)) return;
    const simRun = jsonClone(newRun);
    const seededNodes = {};
    const artifactsToCreate = [];
    for (const nodeId of graph.order) {
      const node = graph.nodes.get(nodeId);
      const { inputHash } = engine._inputs(simRun, node, graph);
      if (nodeId === continuation.interruptedNodeId) {
        if (continuation.adoptChatTurn && node.type !== 'join' && !node.config?.checkCommand) {
          const attemptId = `attempt-${randomUUID()}`;
          const needsVerdict = (simRun.snapshot?.workflow?.nodes ?? []).some(
            n => n.type === 'condition' && n.config?.sourceNodeId === node.id,
          );
          const built = buildAdoptedStageArtifactsAndOutput({
            node,
            team: simRun.snapshot.team,
            roleName: continuation.roleName,
            roleTitle: continuation.roleTitle,
            sessionId: continuation.sessionId,
            attemptId,
            inputHash,
            runId: newRunId,
            chatText: continuation.chatText,
            adoptedFromChat: true,
            needsVerdict,
          });
          const state = { status: 'succeeded', attempt: 1, attemptId, inputHash, output: built.output };
          simRun.nodes[nodeId] = state;
          seededNodes[nodeId] = state;
          artifactsToCreate.push(...built.artifacts);
        }
        break;
      }
      const prev = continuation.lastRun?.nodes?.[nodeId];
      if (prev?.status === 'succeeded') {
        const attemptId = `attempt-${randomUUID()}`;
        const oldArts = continuation.lastRun
          ? this.store.listArtifacts(continuation.lastRun.id).filter(a => a.nodeId === nodeId && a.attemptId === prev.attemptId)
          : [];
        const nextOutput = prev.output !== undefined
          ? jsonClone(prev.output)
          : (node.type === 'start'
            ? { task: simRun.snapshot.item.description ?? simRun.snapshot.item.title ?? '', criteria: simRun.snapshot.item.criteria ?? '', context: simRun.snapshot.item.context ?? { text: '', files: [] } }
            : null);
        oldArts.forEach((art, idx) => {
          const newArtId = `artifact-${attemptId}-${idx}`;
          artifactsToCreate.push({
            id: newArtId,
            runId: newRunId,
            nodeId,
            attemptId,
            inputHash,
            type: art.type,
            title: art.title,
            content: art.content,
            author: art.author,
          });
          if (node.type === 'artifact' && nextOutput && typeof nextOutput === 'object' && 'artifactId' in nextOutput && idx === 0) {
            nextOutput.artifactId = newArtId;
          }
          if (Array.isArray(nextOutput?._artifacts) && nextOutput._artifacts[idx]) {
            nextOutput._artifacts[idx].id = newArtId;
          }
        });
        const nextDecision = prev.decision
          ? {
              approved: prev.decision.approved,
              ...(prev.decision.content !== undefined ? { content: prev.decision.content } : {}),
              attemptId,
              inputHash,
              ...(prev.decision.at !== undefined ? { at: prev.decision.at } : {}),
              ...(prev.decision.decidedAt !== undefined ? { decidedAt: prev.decision.decidedAt } : {}),
              ...(prev.decision.actor !== undefined ? { actor: prev.decision.actor } : {}),
            }
          : undefined;
        const state = {
          status: 'succeeded',
          attempt: 1,
          attemptId,
          inputHash,
          ...(nextOutput !== null ? { output: nextOutput } : {}),
          ...(nextDecision ? { decision: nextDecision } : {}),
        };
        simRun.nodes[nodeId] = state;
        seededNodes[nodeId] = state;
      }
    }
    if (Object.keys(seededNodes).length > 0) {
      await this.store.updateRun(newRunId, newRun.revision, record => {
        for (const [nid, state] of Object.entries(seededNodes)) {
          record.nodes[nid] = state;
        }
        record.events = [
          ...record.events,
          {
            type: 'run_continued_seeded',
            at: Date.now(),
            detail: {
              fromRunId: continuation.lastRun?.id ?? null,
              interruptedNodeId: continuation.interruptedNodeId,
              adoptChatTurn: Boolean(continuation.adoptChatTurn),
              seededNodeIds: Object.keys(seededNodes),
            },
          },
        ].slice(-512);
        return record;
      });
      for (const art of artifactsToCreate) {
        await this.store.putArtifact(art);
      }
    }
  }
  async continueItem(input) {
    const item = this.store.get('items', input.id);
    if (item.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
    if (input.expectedRevision !== undefined && item.revision !== input.expectedRevision) {
      throw new Error('STALE_REVISION: reload before continuing this card');
    }
    const info = this.inspectContinuation(item);
    if (!info) {
      throw new Error('CONTINUE_NOT_AVAILABLE: no interrupted stage available to continue');
    }
    const lastRun = this.store.get('runs', info.runId);
    const uncertainEffect = hasUncertainEffect(lastRun);
    const hasValidReconciliation = input.reconciled === true && typeof input.evidence === 'string' && input.evidence.trim().length >= 5;
    if (!info.allowed) {
      if (info.reason === 'RECOVERY_RECONCILIATION_REQUIRED' && hasValidReconciliation) {
        // Explicit reconciliation evidence provided; proceed safely.
      } else {
        throw new Error(info.reason || 'CONTINUE_NOT_AVAILABLE: no interrupted stage available to continue');
      }
    }
    if (uncertainEffect && !hasValidReconciliation) {
      throw new Error('RECOVERY_RECONCILIATION_REQUIRED: reconcile uncertain external effects with explicit evidence before continuing');
    }
    const adoptChatTurn = input.adoptChatTurn === true;
    let chatText = '';
    if (adoptChatTurn) {
      const liveText = info.sessionId ? await this.sessionDriver?.readSessionLatestText?.(info.sessionId) : '';
      const storedText = (info.sessionId && item.lastChatTurn?.sessionId === info.sessionId)
        ? String(item.lastChatTurn.summary ?? '').trim()
        : '';
      chatText = String(liveText || storedText || '').trim();
      if (!chatText) {
        throw new Error('CHAT_REPLY_MISSING: wait for a completed model reply in the stage chat or click Retry stage');
      }
    }
    if (['recovery_required', 'paused'].includes(lastRun.status) && item.activeRunId === lastRun.id) {
      this.assertLiveLineage(lastRun.id);
      capturedContext(lastRun);
      const engine = this.engineFor(lastRun.id);
      const graph = compileWorkflowGraph(lastRun.snapshot.workflow);
      const interruptedNode = graph.nodes.get(info.interruptedNodeId);
      const canAdopt = Boolean(adoptChatTurn && interruptedNode && !info.checkGateFailed && interruptedNode.type !== 'join' && !interruptedNode.config?.checkCommand);
      await this.store.serialized(async () => {
        const liveRun = this.store.get('runs', lastRun.id);
        if (this.runHasCwdWriteConflict(liveRun)) {
          throw new Error('CWD_WRITE_CONFLICT: another write-capable task is already active in this folder; enable Git worktree or wait until it finishes');
        }
        if (canAdopt) {
          const prevState = liveRun.nodes[interruptedNode.id] ?? { attempt: 0 };
          const attempt = (prevState.attempt ?? 0) + 1;
          const attemptId = `attempt-${randomUUID()}`;
          const inputHash = prevState.inputHash ?? engine._inputs(liveRun, interruptedNode, graph).inputHash;
          const needsVerdict = (liveRun.snapshot?.workflow?.nodes ?? []).some(
            n => n.type === 'condition' && n.config?.sourceNodeId === interruptedNode.id,
          );
          const built = buildAdoptedStageArtifactsAndOutput({
            node: interruptedNode,
            team: liveRun.snapshot.team,
            roleName: info.role,
            roleTitle: info.interruptedLabel,
            sessionId: info.sessionId,
            attemptId,
            inputHash,
            runId: liveRun.id,
            chatText,
            adoptedFromChat: true,
            needsVerdict,
          });
          await this.store.updateRun(liveRun.id, liveRun.revision, next => {
            next.nodes[interruptedNode.id] = {
              status: 'succeeded',
              attempt,
              attemptId,
              inputHash,
              output: built.output,
            };
            for (const [nid, st] of Object.entries(next.nodes)) {
              if (nid !== interruptedNode.id && (st.status === 'cancelled' || (hasValidReconciliation && String(st.error ?? '').includes('UNCERTAIN_EFFECT')))) {
                st.status = 'pending';
                delete st.error;
                delete st.output;
                delete st.decision;
              }
            }
            if (hasValidReconciliation && String(next.error ?? '').includes('UNCERTAIN_EFFECT')) {
              delete next.error;
            }
            const nextEvents = [...next.events];
            if (uncertainEffect && hasValidReconciliation) {
              nextEvents.push({
                type: 'reconciled',
                at: Date.now(),
                detail: { evidence: input.evidence.trim().slice(0, 4000), action: 'explicit continue reconciliation' },
              });
            }
            nextEvents.push({
              type: 'chat_turn_adopted',
              nodeId: interruptedNode.id,
              at: Date.now(),
              detail: { sessionId: info.sessionId || null, role: info.role },
            });
            next.events = nextEvents.slice(-512);
            return next;
          });
          for (const art of built.artifacts) {
            await this.store.putArtifact(art);
          }
        } else {
          await this.store.updateRun(liveRun.id, liveRun.revision, next => {
            for (const st of Object.values(next.nodes)) {
              const isUncertainNode = String(st.error ?? '').includes('UNCERTAIN_EFFECT');
              if ((isUncertainNode && hasValidReconciliation) || (!isUncertainNode && ['cancelled', 'failed'].includes(st.status))) {
                st.status = 'pending';
                delete st.error;
                delete st.output;
                delete st.decision;
              }
            }
            if (hasValidReconciliation && String(next.error ?? '').includes('UNCERTAIN_EFFECT')) {
              delete next.error;
            }
            next.events = [
              ...next.events,
              uncertainEffect && hasValidReconciliation
                ? {
                    type: 'reconciled',
                    at: Date.now(),
                    detail: { evidence: input.evidence.trim().slice(0, 4000), action: 'explicit continue reconciliation' },
                  }
                : {
                    type: 'stage_retry_requested',
                    at: Date.now(),
                    detail: { interruptedNodeId: info.interruptedNodeId },
                  },
            ].slice(-512);
            return next;
          });
        }
      });
      return engine.resume(lastRun.id);
    }
    return this.startItem(
      {
        id: item.id,
        expectedRevision: item.revision,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      },
      this.engine,
      {
        lastRun,
        interruptedNodeId: info.interruptedNodeId,
        adoptChatTurn,
        chatText,
        roleName: info.role,
        roleTitle: info.interruptedLabel,
        sessionId: info.sessionId || '',
      },
    );
  }
  async executeNode(request) {
    const { run, node, attemptId, inputHash, inputs, signal } = request;
    if (node.type === 'artifact') {
      if (node.config.openspec) return exportWorkflowOpenSpec(this.ctx, this.store, request);
      signal.throwIfAborted();
      const content = node.config.content ?? Object.entries(inputs).map(([id, value]) => `## ${id}\n\n${JSON.stringify(value, null, 2)}`).join('\n\n');
      const artifact = await this.store.putArtifact({ runId: run.id, nodeId: node.id, attemptId, inputHash, type: node.config.artifactType, title: node.config.title, content, author: 'workflow' });
      return { output: { artifactId: artifact.id, type: artifact.type, title: artifact.title, contentHash: artifact.contentHash, openspec: node.config.openspec ?? false } };
    }
    if (node.type === 'subflow') return this.executeSubflow(request);
    let teamOverride;
    if (node.type === 'team' && node.config.teamRevisionId) {
      teamOverride = this.store.get('teamRevisions', node.config.teamRevisionId).team;
      const rank = { analysis: 0, 'project-edit': 1, 'trusted-exec': 2 };
      if (rank[teamOverride.policy.mode] > rank[run.snapshot.team.policy.mode]) throw new Error('Child team policy exceeds its parent published policy');
      teamOverride = { ...teamOverride, limits: Object.fromEntries(Object.entries(teamOverride.limits).map(([key, value]) => [key, Math.min(value, run.snapshot.team.limits[key] ?? value)])) };
    }
    const family = run.lineage;
    const sources = upstreamIds(run.snapshot.workflow, node.id);
    const artifacts = this.store.listArtifacts(run.id).filter(artifact => sources.has(artifact.nodeId) && run.nodes[artifact.nodeId]?.status === 'succeeded' && run.nodes[artifact.nodeId]?.attemptId === artifact.attemptId);
    const enrichedInputs = { ...request.inputs, _upstreamArtifacts: artifacts.map(artifact => ({ id: artifact.id, type: artifact.type, title: artifact.title, contentHash: artifact.contentHash })) };
    const isAssistant = node.id === 'assistant' && run.snapshot.team.name === 'Помощник конструктора';
    const validateOutput = isAssistant ? async output => {
      const context = JSON.parse(run.snapshot.item.context.text);
      const checked = this.validateProposal(output, context);
      if (checked.team) checked.team = await this.driver.normalizeTeam(checked.team);
      return checked;
    } : null;
    let execRes;
    if (node.type === 'join') {
      execRes = { output: jsonClone(inputs), artifacts: [], effects: [], cost: 0 };
    } else {
      const prepared = { ...request, inputs: enrichedInputs, ...(validateOutput ? { validateOutput } : {}), ...(teamOverride ? { teamOverride } : {}), ...(family?.rootRunId ? { budgetRootId: family.rootRunId, budgetHistory: this.store.get('runs', family.rootRunId).events, budgetState: this.store.get('runs', family.rootRunId).budget } : {}) };
      if (this.testRoleRunner && !isAssistant && (!this._testRoleRunnerExternalOnly || run.snapshot?.item?.externalTaskId)) execRes = await this._executeWithTestRoleRunner(prepared);
      else if (sessionFirstRun(run) && !isAssistant && this.sessionDriver) execRes = await this.sessionDriver.execute(prepared);
      else if (node.type === 'team' && nativeRun(run)) execRes = await this.executeNative(prepared);
      else execRes = await this.driver.execute(prepared);
    }
    if (execRes?.status === 'budget_exceeded') {
      return execRes;
    }

    if ((node.type === 'role' || node.type === 'join') && node.config?.checkCommand) {
      if (run.snapshot?.team?.policy?.mode !== 'trusted-exec') {
        throw new Error('HOST_CHECK_REQUIRES_TRUSTED_EXEC: workflow checkCommand requires trusted-exec team policy');
      }
      const wt = run.git ?? run.snapshot?.item?.worktreeState;
      const activeWtPath = wt?.worktreePath && !wt?.worktreeRemoved ? wt.worktreePath : '';
      const checkCwd = activeWtPath || run.snapshot?.contextManifest?.projectRoot || run.snapshot?.item?.cwd || process.cwd();
      const timeoutMs = Math.max(5, Math.min(3600, Number(node.config.checkTimeoutSeconds) || 300)) * 1000;
      const runEngine = this.engineFor(run.id);
      const checkWaitKey = `host-check:${node.id}:${attemptId}`;
      const activeCheckKey = `${run.id}:${node.id}`;
      runEngine?.touchActivity?.(run.id, timeoutMs + 60_000);
      runEngine?.setExternalWait?.(run.id, true, checkWaitKey);
      this._activeCheckNodes.add(activeCheckKey);
      this.emit({ runId: run.id, itemId: run.itemId });
      let checkRes;
      try {
        if (this.testCheckRunner) {
          checkRes = await this.testCheckRunner({
            command: node.config.checkCommand,
            cwd: checkCwd,
            timeoutMs,
            signal,
            run,
            node,
            stage: resolveStageForNode(run, node.id),
          });
        } else {
          checkRes = await runHostShellCommand({
            command: node.config.checkCommand,
            cwd: checkCwd,
            timeoutMs,
            signal,
            shell: this.ctx?.get?.('shell') ?? null,
            env: {
              DSH_CARD_ID: String(run.snapshot?.item?.externalTaskId || run.snapshot?.item?.id || ''),
              DSH_STAGE_ID: String(node.id ?? ''),
              DSH_WORKTREE_PATH: String(checkCwd),
              DSH_REPO_ROOT: String(wt?.repoRoot || run.snapshot?.item?.git?.repoRoot || run.snapshot?.item?.cwd || ''),
            },
          });
        }
      } finally {
        this._activeCheckNodes.delete(activeCheckKey);
        runEngine?.setExternalWait?.(run.id, false, checkWaitKey);
        this.emit({ runId: run.id, itemId: run.itemId });
      }
      if (checkRes.aborted || signal.aborted) {
        const err = new Error('Host check cancelled');
        err.cancelled = true;
        throw err;
      }
      const checkOutputTail = String(checkRes.outputTail ?? '').slice(-1200);
      const checkResult = {
        ok: Boolean(checkRes.ok),
        exitCode: Number.isInteger(checkRes.exitCode) ? checkRes.exitCode : (checkRes.ok ? 0 : 1),
        timedOut: Boolean(checkRes.timedOut),
        durationMs: Number(checkRes.durationMs ?? 0),
        outputTail: checkOutputTail,
      };
      const checkBadge = checkRes.ok ? 'PASS' : 'FAIL';
      await this.store.putArtifact({
        runId: run.id,
        nodeId: node.id,
        attemptId,
        inputHash,
        type: 'report',
        title: `[${checkBadge}] Check: ${node.label || node.id}`.slice(0, 160),
        content: `[${checkBadge}] Command: ${node.config.checkCommand}\nExitCode: ${checkResult.exitCode}\nTimedOut: ${checkResult.timedOut}\nDurationMs: ${checkResult.durationMs}\n\n${checkRes.outputTail ?? ''}`,
        author: 'host-check',
      });
      if (!checkRes.ok) {
        const checkStage = resolveStageForNode(run, node.id);
        const checkErrMsg = `Host check failed (exit ${checkRes.exitCode}): ${checkOutputTail}`;
        if (checkStage?.reworkToStageId) {
          return {
            output: {
              ...(execRes?.output && typeof execRes.output === 'object' && !Array.isArray(execRes.output) ? execRes.output : {}),
              checkResult,
            },
            artifacts: execRes?.artifacts ?? [],
            status: 'check_failed',
            error: checkErrMsg,
          };
        }
        const err = new Error(checkErrMsg);
        if (!checkRes.timedOut) err.retrySafe = true;
        err.noRetry = true;
        throw err;
      }
      if (execRes && typeof execRes.output === 'object' && execRes.output !== null && !Array.isArray(execRes.output)) {
        execRes.output = { ...execRes.output, checkResult };
      }
    }
    return execRes;
  }
  async _executeWithTestRoleRunner({ run, node, attemptId, inputHash, inputs, signal }) {
    signal.throwIfAborted();
    const team = run.snapshot.team;
    const item = this.store.get('items', run.itemId);
    const liveRun = this.store.get('runs', run.id);
    const isLeadNode = node.id === 'lead-plan' || node.id === 'lead-synthesis' || node.id === 'final-gate' || /-lead-gate(?:-\d+)?$/i.test(node.id);
    const stage = resolveStageForNode(run, node.id);
    const desiredRole = isLeadNode ? 'lead' : (item.stageRoles?.[stage?.id] || item.stageRoles?.[node.id] || node.config?.role || 'executor');
    const resolved = resolveTeamMemberProfile(team, desiredRole, {
      readOnly: Boolean(node.config?.readOnly),
      allowFallback: true,
    });
    const roleProfile = resolved?.profile ?? team.coordinator;
    const roleName = resolved?.name || desiredRole;
    const isReadOnly = Boolean(node.config?.readOnly) || team.policy?.mode === 'analysis';
    const needsVerdict = (run.snapshot?.workflow?.nodes ?? []).some(n => n.type === 'condition' && n.config?.sourceNodeId === node.id);
    const isLeadCheck = isLeadNode && node.id !== 'lead-plan' && needsVerdict;
    const maxTotalTokens = Number(team?.limits?.maxTotalTokens ?? 0);
    const priorTokens = Number(liveRun?.budget?.totalTokens ?? 0);
    if (maxTotalTokens > 0 && priorTokens >= maxTotalTokens) {
      return {
        status: 'budget_exceeded',
        error: `Превышен лимит токенов команды (${priorTokens}/${maxTotalTokens})`,
        output: { result: 'Превышен лимит токенов', budgetExceeded: true, usedTokens: priorTokens, pass: false },
        artifacts: [],
      };
    }

    const hideCriteria = resolveCriteriaVisibility({ run, node, item, profile: roleProfile }) === 'lead_only';
    const worktreeInfo = run.git ?? item.worktreeState ?? null;
    const executionCwd = worktreeInfo?.worktreePath && !worktreeInfo?.worktreeRemoved
      ? worktreeInfo.worktreePath
      : (run.snapshot?.contextManifest?.projectRoot || item.cwd);
    const stagePolicy = resolveStageAgentPolicy(roleProfile, { readOnly: isReadOnly }, team.policy?.mode ?? 'analysis', {
      depth: 0,
      isLeadCheck,
      hasRoles: (team.roles?.length ?? 0) > 0,
      extraTools: ['studio_stage_result', 'studio_consult_teammate'],
    });
    const upstreamRefs = Array.isArray(inputs?._upstreamArtifacts) ? inputs._upstreamArtifacts : [];
    const loadedArtifacts = [];
    for (const ref of upstreamRefs.slice(0, 8)) {
      try {
        const rec = this.store.getArtifact(ref.id);
        if (rec) loadedArtifacts.push(rec);
      } catch {}
    }
    const cleanInputs = sanitizeInputsForPrompt(inputs, { hideCriteria });
    const orchPlan = liveRun?.orchestratorPlan;
    const isPlanNode = node.id === 'lead-plan';
    const directive = !isPlanNode ? (orchPlan?.roleDirectives?.[stage?.id] || orchPlan?.roleDirectives?.[node.id] || '') : '';
    const artifactText = loadedArtifacts.length > 0
      ? `Артефакты предыдущих этапов:\n${loadedArtifacts.map(a => `### ${a.title || a.type}\n${String(a.content ?? '').slice(0, 4000)}`).join('\n\n')}`
      : '';
    const promptParts = [
      `Роль: ${roleProfile.title || roleName} (${roleName})`,
      roleProfile.prompt ? `Инструкция роли:\n${roleProfile.prompt}` : '',
      worktreeInfo ? formatGitPromptSection(worktreeInfo, { readOnly: isReadOnly }) : '',
      !isPlanNode && orchPlan?.brief ? `План координатора:\n${orchPlan.brief}` : '',
      directive ? `Указание координатора:\n${directive}` : '',
      liveRun?.projectMemory ? `Память проекта:\n${liveRun.projectMemory}` : '',
      `Задача: ${item.title}\n${item.description || ''}`.trim(),
      !hideCriteria && item.criteria ? `Критерии приёмки:\n${item.criteria}` : '',
      (liveRun?.reworkFeedback || item.reworkInstructions) ? `Возврат на доработку:\n${liveRun?.reworkFeedback || item.reworkInstructions}` : '',
      node.config?.prompt ? `Этап:\n${node.config.prompt}` : '',
      artifactText,
      Object.keys(cleanInputs).length > 0 ? `Входы:\n${JSON.stringify(cleanInputs, null, 2)}` : '',
    ].filter(Boolean);
    const prompt = promptParts.join('\n\n');

    let verdictFromCallback = null;
    const onVerdict = (v) => {
      if (v && typeof v === 'object') verdictFromCallback = v;
    };
    const onSessionStart = async (sid) => {
      const sessionId = String(sid || '').trim();
      if (!sessionId) return;
      const cur = this.store.get('runs', run.id);
      if ((cur.executionSessions ?? []).some(s => s.sessionId === sessionId)) return;
      await this.record({
        runId: run.id,
        type: 'driver_session',
        detail: {
          sessionId,
          rootSessionId: sessionId,
          nodeId: node.id,
          attemptId,
          inputHash,
          member: roleName,
          role: roleName,
          provider: roleProfile.provider,
          model: roleProfile.model,
          ...(roleProfile.reasoningEffort ? { reasoningEffort: roleProfile.reasoningEffort } : {}),
          boundAt: Date.now(),
        },
      }).catch(() => {});
    };

    const onWaitingChange = (detail) => {
      if (detail && typeof detail === 'object') {
        this._testWaitingByItem.set(item.id, { ...detail, updatedAt: Date.now() });
      } else {
        this._testWaitingByItem.delete(item.id);
      }
      this.emit({ itemId: item.id, runId: run.id });
    };

    const runnerStage = /-lead-gate(?:-\d+)?$/i.test(node.id) && stage
      ? { id: `${stage.id}-gate`, title: node.label || stage.title, readOnly: true }
      : stage ?? { id: node.id, title: node.label || node.id, readOnly: isReadOnly };

    let runnerRes;
    try {
      runnerRes = await this.testRoleRunner({
        run: liveRun,
        node,
        task: item.externalTaskId ? { ...item, id: item.externalTaskId } : item,
        item,
        team,
        stage: runnerStage,
        role: roleProfile,
        prompt,
        cwd: executionCwd,
        worktreeInfo,
        stagePolicy,
        isLeadCheck,
        onVerdict,
        onSessionStart,
        onWaitingChange,
        signal,
      });
    } finally {
      if (this._testWaitingByItem.has(item.id)) {
        this._testWaitingByItem.delete(item.id);
        this.emit({ itemId: item.id, runId: run.id });
      }
    }

    if (runnerRes?.sessionId) {
      await onSessionStart(runnerRes.sessionId);
    }
    const usedTokens = Math.max(0, Number(runnerRes?.usedTokens ?? 0) || 0);
    if (usedTokens > 0) {
      await this.record({ runId: run.id, type: 'driver_usage', detail: { totalTokensDelta: usedTokens } }).catch(() => {});
    }
    const liveAfterUsage = this.store.get('runs', run.id);
    const totalAfter = Math.max(priorTokens + usedTokens, Number(liveAfterUsage?.budget?.totalTokens ?? 0));
    if (runnerRes?.budgetExceeded || runnerRes?.status === 'budget_exceeded' || (maxTotalTokens > 0 && totalAfter > maxTotalTokens)) {
      return {
        status: 'budget_exceeded',
        error: String(runnerRes?.error || `Превышен лимит токенов команды (${totalAfter}/${maxTotalTokens})`),
        output: { result: 'Превышен лимит токенов', budgetExceeded: true, usedTokens: totalAfter, pass: false },
        artifacts: [],
      };
    }
    if (runnerRes?.timedOut || runnerRes?.status === 'timed_out') {
      const rawTimeout = String(runnerRes?.error || runnerRes?.text || 'Stage timed out');
      const err = new Error(/^TIMED_OUT:/i.test(rawTimeout) ? rawTimeout : `TIMED_OUT: ${rawTimeout}`);
      err.timedOut = true;
      err.noRetry = true;
      if (!runnerRes?.uncertain && !runnerRes?.hasWriteEffect) err.retrySafe = true;
      throw err;
    }
    if (runnerRes?.cancelled || runnerRes?.status === 'cancelled') {
      const err = new Error(String(runnerRes?.error || runnerRes?.text || 'Cancelled'));
      err.cancelled = true;
      err.noRetry = true;
      if (!runnerRes?.uncertain && !runnerRes?.hasWriteEffect) err.retrySafe = true;
      throw err;
    }
    if (runnerRes?.status && runnerRes.status !== 'succeeded') {
      const err = new Error(String(runnerRes.error || `Stage "${node.id}" finished with status ${runnerRes.status}`));
      err.noRetry = true;
      err.retrySafe = (!runnerRes?.uncertain && !runnerRes?.hasWriteEffect) ? true : isReadOnly;
      throw err;
    }

    const rawText = String(runnerRes?.text ?? runnerRes?.summary ?? '');
    const explicitVerdict = runnerRes?.verdict ?? verdictFromCallback;
    let submitted = runnerRes?.submitted ?? null;
    if (!submitted && (explicitVerdict || Array.isArray(runnerRes?.artifacts))) {
      submitted = {
        ...(explicitVerdict ? { pass: explicitVerdict.decision ? explicitVerdict.decision === 'accept' : Boolean(explicitVerdict.pass), summary: explicitVerdict.reason || rawText } : {}),
        ...(Array.isArray(runnerRes?.artifacts) ? { artifacts: runnerRes.artifacts } : {}),
      };
    }
    if (!submitted && isLeadCheck && !extractLastVerdictSignal(rawText)) {
      // Check if onVerdict wasn't passed and rawText has plain text without VERDICT:
      if (runnerRes?.pass !== undefined) {
        submitted = { pass: Boolean(runnerRes.pass), summary: rawText };
      }
    }
    return buildAdoptedStageArtifactsAndOutput({
      node,
      team,
      roleName,
      roleTitle: roleProfile.title || '',
      sessionId: String(runnerRes?.sessionId ?? ''),
      attemptId,
      inputHash,
      runId: run.id,
      chatText: rawText,
      submitted,
      needsVerdict,
    });
  }
  async executeSubflow(request) {
    const { run, node, signal, inputs } = request;
    signal.throwIfAborted();
    const family = run.lineage ?? { depth: 0, rootRunId: run.id };
    if (family.depth >= 3) throw new Error('Maximum subworkflow depth is three');
    const workflow = this.store.get('workflowRevisions', node.config.workflowRevisionId).workflow;
    // Separate coordination engine avoids holding the parent's sole callback
    // slot while awaiting child work. Actual model turns share driver admission.
    const engine = this.makeEngine(); this.extraEngines.add(engine);
    let child; let stopChild;
    try {
      const item = await this.store.saveItem({ expectedRevision: 0, item: { title: `[Подпроцесс] ${node.label || workflow.name}`, description: run.snapshot.item.description, criteria: run.snapshot.item.criteria, cwd: run.snapshot.item.cwd, teamRevisionId: run.snapshot.item.teamRevisionId, workflowRevisionId: node.config.workflowRevisionId, context: { text: `${run.snapshot.item.context.text}\n\nParent dependency outputs:\n${JSON.stringify(inputs).slice(0, 24000)}`, files: run.snapshot.item.context.files }, priority: run.snapshot.item.priority ?? 0 } });
      signal.throwIfAborted();
      const lineage = { parentRunId: run.id, rootRunId: family.rootRunId, depth: family.depth + 1, parentNodeId: node.id, parentAttemptId: request.attemptId, parentInputHash: request.inputHash };
      const parentManifest = capturedContext(run);
      const contextManifest = await captureContext(this.ctx, item, { signal, ...(parentManifest ? { inheritedManifest: parentManifest } : {}) });
      const snapshot = { item, team: run.snapshot.team, workflow, contextManifest, ...(run.snapshot.executionBackend ? { executionBackend: run.snapshot.executionBackend } : {}) };
      if (nativeRun(run) && directTeam(workflow)) await this.ensureNativeDriver(contextManifest.projectRoot);
      child = await this.store.serialized(() => {
        this.checkNativeFamily(snapshot, lineage);
        return this.store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: runInputHash(snapshot, lineage), lineage });
      });
      signal.throwIfAborted();
      this.children.set(child.id, { parentId: run.id, engine });
      const completion = this.waitFor(child.id, signal); completion.catch(() => {});
      stopChild = () => { void engine.stop(child.id).catch(error => this.ctx.logger.error(error)); };
      signal.addEventListener('abort', stopChild, { once: true });
      signal.throwIfAborted();
      await engine.start(child.id);
      const result = await completion;
      if (result.status === 'cancelled') { const error = new Error('Subworkflow explicitly cancelled'); error.cancelled = true; throw error; }
      if (result.status !== 'succeeded') throw new Error(`Subworkflow ${result.status}: ${result.error ?? ''}`);
      return { output: { childRunId: child.id, result: result.result } };
    } finally {
      if (stopChild) signal.removeEventListener('abort', stopChild);
      if (child && !terminal(this.store.get('runs', child.id).status)) await engine.stop(child.id);
      await engine.close(); this.extraEngines.delete(engine);
      if (child) this.children.delete(child.id);
    }
  }
  waitFor(id, signal) {
    return new Promise((resolve, reject) => {
      const existing = this.store.get('runs', id); if (terminal(existing.status)) return resolve(existing);
      const listener = run => { if (terminal(run.status)) { cleanup(); resolve(run); } };
      const abort = () => { cleanup(); reject(signal.reason ?? new Error('Run wait cancelled')); };
      const cleanup = () => { signal?.removeEventListener('abort', abort); this.waiters.get(id)?.delete(listener); if (!this.waiters.get(id)?.size) this.waiters.delete(id); };
      if (!this.waiters.has(id)) this.waiters.set(id, new Set()); this.waiters.get(id).add(listener);
      signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    });
  }
  syncCommandWait(runId) {
    const waiting = [...this.commands.values()].some(command => command.runId === runId);
    this.engineFor(runId)?.setExternalWait?.(runId, waiting, 'commands');
  }
  requestCommand(request) {
    const id = `command-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const command = { ...request, id, status: 'pending', createdAt: Date.now(), resolve, reject };
      const abort = () => { this.commands.delete(id); this.syncCommandWait(request.runId); reject(request.signal.reason ?? new Error('Command approval cancelled')); this.emit({ runId: request.runId }); };
      command.cleanup = () => request.signal.removeEventListener('abort', abort);
      this.commands.set(id, command); request.signal.addEventListener('abort', abort, { once: true });
      this.syncCommandWait(request.runId);
      this.emit({ runId: request.runId }); if (request.signal.aborted) abort();
    });
  }
  async approveCommand(input) {
    const approved = input.approved === true; const previous = this.commandDecisions.get(input.id);
    if (previous) { if (previous.approved !== approved) throw new Error('COMMAND_DECISION_CONFLICT'); return previous; }
    const command = this.commands.get(input.id); if (!command) throw new Error('Command approval expired or unknown');
    if (command.status === 'deciding') { if (command.approved !== approved) throw new Error('COMMAND_DECISION_CONFLICT'); return command.decisionWork; }
    command.status = 'deciding'; command.approved = approved;
    command.decisionWork = (async () => {
      try {
        const run = this.store.get('runs', command.runId); const node = run.nodes[command.nodeId];
        if (run.status !== 'running' || node?.attemptId !== command.attemptId || node.inputHash !== command.inputHash || command.signal.aborted) throw new Error('Command approval is bound to a stale attempt/input');
        await this.record({ runId: run.id, type: 'command_decision', nodeId: command.nodeId, attemptId: command.attemptId, inputHash: command.inputHash, detail: { commandHash: contentHash({ command: command.command, cwd: command.cwd }), approved } });
        const latest = this.store.get('runs', command.runId);
        if (command.signal.aborted || !this.commands.has(command.id) || latest.status !== 'running' || latest.nodes[command.nodeId]?.attemptId !== command.attemptId || latest.nodes[command.nodeId]?.inputHash !== command.inputHash) throw new Error('Command expired while recording the decision');
        const result = { accepted: true, approved };
        this.commandDecisions.set(command.id, result); if (this.commandDecisions.size > 256) this.commandDecisions.delete(this.commandDecisions.keys().next().value);
        this.commands.delete(command.id); command.cleanup(); this.syncCommandWait(command.runId); command.resolve(approved);
        this.emit({ runId: run.id }); return result;
      } catch (error) {
        if (this.commands.has(command.id) && !command.signal.aborted) { command.status = 'pending'; delete command.approved; delete command.decisionWork; }
        throw error;
      }
    })();
    return command.decisionWork;
  }
  itemActions(item) {
    const binding = { id: item.id, expectedRevision: item.revision };
    const active = item.activeRunId ? 'ITEM_HAS_ACTIVE_RUN' : null;
    const archived = item.archivedAt ? 'ITEM_ARCHIVED' : null;
    const blockedMut = active || archived;
    const teamRecord = item.teamRevisionId ? this.store.table('teamRevisions').get(item.teamRevisionId) : null;
    const kanbanCols = item.externalTaskId ? [] : (teamRecord?.team?.kanbanColumns ?? []);
    const startReason = active || archived || (!item.teamRevisionId ? 'TEAM_REQUIRED' : null) || (item.status === 'done' ? 'ACCEPTED_ITEM: edit/reopen explicitly' : null) || (item.history.length >= 128 ? 'WorkItem run-history capacity exceeded' : null) || caughtReason(() => {
      const team = this.store.get('teamRevisions', item.teamRevisionId).team;
      if (!item.externalTaskId && isKanbanColStatus(item.status)) {
        const col = kanbanCols.find(c => `col:${c.id}` === item.status);
        if (!col) throw new Error(`UNKNOWN_KANBAN_COLUMN: ${item.status}`);
        if (!resolveTeamMemberProfile(team, col.role, { readOnly: Boolean(col.readOnly), allowFallback: true })) {
          throw new Error('Workflow requires unavailable role');
        }
      } else if (!item.externalTaskId && kanbanCols.length > 0 && ['backlog', 'ready'].includes(item.status)) {
        const firstCol = kanbanCols[0];
        if (!resolveTeamMemberProfile(team, firstCol.role, { readOnly: Boolean(firstCol.readOnly), allowFallback: true })) {
          throw new Error('Workflow requires unavailable role');
        }
      } else {
        const workflow = item.workflowRevisionId ? this.store.get('workflowRevisions', item.workflowRevisionId).workflow : this.resolveDefaultWorkflowForTeam(team);
        if (workflowHasCheckCommand(workflow) && team.policy.mode !== 'trusted-exec') {
          throw new Error('HOST_CHECK_REQUIRES_TRUSTED_EXEC');
        }
        const allowFallback = Array.isArray(workflow?.stages) && workflow.stages.length > 0;
        for (const node of workflow.nodes) {
          if (node.type === 'role' && !resolveTeamMemberProfile(team, node.config.role, { readOnly: Boolean(node.config.readOnly), allowFallback })) {
            throw new Error('Workflow requires unavailable role');
          }
        }
      }
      if (item.originSessionId && this.store.list('items').some(other => other.id !== item.id && other.originSessionId === item.originSessionId && other.activeRunId)) throw new Error('SESSION_HAS_ACTIVE_RUN');
      const activeWtPath = (item.worktreeState?.worktreePath && !item.worktreeState?.worktreeRemoved) ? item.worktreeState.worktreePath : '';
      if (team.policy.mode !== 'analysis' && hasActiveCwdWriteConflict({
        items: this.store.list('items'),
        getRun: id => this.store.table('runs').get(id),
        externalLocks: this.store.listExternalCwdLocks(),
        itemId: item.id,
        targetCwd: activeWtPath || item.cwd,
      })) {
        throw new Error('CWD_WRITE_CONFLICT');
      }
      const useSessionFirst = Boolean(this.sessionDriver) && !isInternalFixtureTeam(team);
      if (!useSessionFirst && team.policy.mode === 'analysis' && !this.legacyAnalysisForTests) {
        const workflow = item.workflowRevisionId ? this.store.get('workflowRevisions', item.workflowRevisionId).workflow : this.resolveDefaultWorkflowForTeam(team);
        if (!Number.isSafeInteger(team.limits.maxTotalTokens) || team.limits.maxTotalTokens < 1) throw new Error('NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED');
        if (directTeam(workflow) && this.nativeAvailability === 'unavailable') throw new Error(this.nativeUnavailableReason ?? 'NATIVE_BACKEND_UNAVAILABLE');
        for (const node of workflow.nodes) if (node.type === 'team' && node.config.teamRevisionId) {
          const selected = this.store.get('teamRevisions', node.config.teamRevisionId).team;
          if (selected.policy.mode !== 'analysis') throw new Error('Native child team must remain analysis-only');
          if (!Number.isSafeInteger(selected.limits.maxTotalTokens) || selected.limits.maxTotalTokens < 1) throw new Error('NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED');
        }
        this.checkNativeFamily({ executionBackend: nativeRef });
      }
    });
    const runId = item.history.at(-1);
    const acceptReason = active || archived || ((item.status !== 'review' && (item.externalTaskId || !isKanbanColStatus(item.status))) || !runId ? 'ACCEPTANCE_REQUIRES_CURRENT_SUCCESSFUL_RUN' : null) || caughtReason(() => {
      const run = this.store.get('runs', runId);
      assertRunMatchesItemAcceptance(item, run);
    });
    const reworkReason = active || archived || (!item.teamRevisionId ? 'TEAM_REQUIRED' : (!['review', 'blocked', 'done'].includes(item.status) && (item.externalTaskId || !isKanbanColStatus(item.status))) ? 'REWORK_REQUIRES_REVIEW_OR_BLOCKED' : null);
    const allowedMoveTargets = blockedMut
      ? []
      : (item.teamRevisionId
          ? [
              'backlog',
              'ready',
              ...kanbanCols.map(c => `col:${c.id}`),
              ...(!item.externalTaskId && isKanbanColStatus(item.status) && !acceptReason ? ['review'] : []),
              'blocked',
            ]
          : ['backlog', 'blocked']);
    let nextColumn = null;
    if (!blockedMut && !item.externalTaskId && isKanbanColStatus(item.status) && !acceptReason) {
      const idx = kanbanCols.findIndex(c => `col:${c.id}` === item.status);
      if (idx >= 0 && idx + 1 < kanbanCols.length) {
        const nextCol = kanbanCols[idx + 1];
        nextColumn = { status: `col:${nextCol.id}`, title: nextCol.title, role: nextCol.role };
      } else if (idx >= 0) {
        nextColumn = { status: 'review', title: null, role: null };
      }
    }
    const continueStage = this.inspectContinuation(item);
    return { ...binding, move: actionHint(blockedMut, { ...binding, targets: allowedMoveTargets }), edit: actionHint(blockedMut, binding),
      archive: actionHint(active || (item.archivedAt ? 'ALREADY_ARCHIVED' : null), { ...binding, userOnly: true }),
      delete: actionHint(active, { ...binding, userOnly: true }),
      start: actionHint(startReason, { ...binding, validation: 'admission-rechecks-models-context-and-current-state' }), accept: actionHint(acceptReason, { ...binding, userOnly: true, ...(runId ? { runId } : {}) }),
      rework: actionHint(reworkReason, { ...binding, userOnly: true }),
      ...(continueStage ? { continueStage } : {}),
      ...(nextColumn ? { nextColumn } : {}) };
  }
  runHasCwdWriteConflict(run) {
    if (!run || run.lineage) return false;
    if (run.snapshot?.team?.policy?.mode === 'analysis') return false;
    const item = this.store.table('items').get(run.itemId);
    const targetCwd = resolveEffectiveCwd({ run, item });
    return hasActiveCwdWriteConflict({
      items: this.store.list('items'),
      getRun: id => this.store.table('runs').get(id),
      externalLocks: this.store.listExternalCwdLocks(),
      itemId: run.itemId,
      targetCwd,
    });
  }
  runActions(run) {
    const binding = { id: run.id, runId: run.id, expectedRevision: run.revision };
    const engine = this.engineFor(run.id); const context = engine.contexts.get(run.id);
    const lineageReason = caughtReason(() => this.assertLiveLineage(run.id));
    const draining = context?.active.size > 0;
    const uncertain = hasUncertainEffect(run);
    const resumable = ['paused', 'recovery_required'].includes(run.status);
    const contextReason = caughtReason(() => capturedContext(run));
    const cwdConflictReason = this.runHasCwdWriteConflict(run) ? 'CWD_WRITE_CONFLICT' : null;
    const resumeReason = lineageReason || (!resumable ? 'RUN_NOT_RESUMABLE' : null) || (draining ? 'EXECUTIONS_STILL_DRAINING' : null) || (uncertain ? 'RECOVERY_RECONCILIATION_REQUIRED' : null) || cwdConflictReason || contextReason || (engine.closed ? 'ENGINE_CLOSED' : null);
    const decisions = run.snapshot.workflow.nodes.filter(node => node.type === 'approval' || run.nodes[node.id]?.waitingInput?.kind === 'team-plan').map(node => {
      const state = run.nodes[node.id]; const waiting = state?.waitingInput; const native = waiting?.kind === 'team-plan';
      const handle = context?.active.get(node.id);
      const reason = lineageReason || (!['running', 'waiting_input'].includes(run.status) || state?.status !== 'waiting_input' || context?.intent !== 'active' ? 'APPROVAL_NOT_WAITING' : null) || (native && (!handle || !engine._matches(context, handle, run) || handle.waiter?.status !== 'waiting' || contentHash(handle.waiter.waitingInput) !== contentHash(waiting)) ? 'APPROVAL_NOT_WAITING' : null) || (native && (waiting.needsNewReview === true || typeof waiting.planHash !== 'string' || !Number.isSafeInteger(waiting.planRevision)) ? 'PLAN_REVIEW_REQUIRED' : null) || caughtReason(() => { if (!context?.graph || engine._inputs(run, node, context.graph).inputHash !== state?.inputHash) throw new Error('STALE_APPROVAL'); });
      return actionHint(reason, { ...binding, userOnly: true, nodeId: node.id, attemptId: state?.attemptId, inputHash: state?.inputHash, ...(native ? { planHash: waiting.planHash, planRevision: waiting.planRevision, needsNewReview: waiting.needsNewReview === true } : {}) });
    });
    return { pause: actionHint(!['queued', 'running', 'waiting_input'].includes(run.status) ? 'RUN_NOT_PAUSABLE' : null, binding), stop: actionHint(terminal(run.status) || run.status === 'stopping' ? 'RUN_NOT_STOPPABLE' : null, binding),
      resume: actionHint(resumeReason, binding), reconcile: actionHint(lineageReason || (!resumable ? 'RUN_NOT_RESUMABLE' : null) || (draining ? 'EXECUTIONS_STILL_DRAINING' : null), { ...binding, userOnly: true, modes: ['retry', 'abandon'], evidenceRequired: true, retryReason: cwdConflictReason || contextReason }),
      inspect: actionHint(null, { ...binding, userOnly: true }), recovery: actionHint('Use reconcile_run; storage recovery requires trusted Host code, not a reset API', { ...binding, userOnly: true }), decisions };
  }
  decide(input) {
    this.assertLiveLineage(input.runId);
    const run = this.store.get('runs', input.runId); const state = run.nodes[input.nodeId];
    if (state?.waitingInput?.kind === 'team-plan') {
      const waiting = state.waitingInput;
      if (typeof input.planHash !== 'string' || !Number.isSafeInteger(input.planRevision)) throw Object.assign(new Error('PLAN_REVIEW_REQUIRED: review the exact current plan'), { needsNewReview: true });
      if (input.planHash !== waiting.planHash || input.planRevision !== waiting.planRevision || waiting.needsNewReview === true || (input.expectedRevision !== undefined && input.expectedRevision !== run.revision)) throw Object.assign(new Error('STALE_PLAN_REVIEW: review the current plan again'), { needsNewReview: true });
    }
    return this.engineFor(input.runId).decide(input);
  }
  status(id, options = {}) {
    const envelope = this.storageEnvelope(); if (envelope) return envelope;
    const run = this.store.get('runs', id);
    const dispatches = run.events.filter(event => event.type === 'native_dispatch');
    const nativeDispatch = { unknownOutcomes: dispatches.filter(event => event.detail?.outcome === 'unknown').length, unknownReasons: dispatches.filter(event => event.detail?.outcome === 'unknown').map(event => event.detail.reason ?? 'Native dispatch outcome unknown').slice(-32), retainedEventsOnly: true };
    const executionBackend = run.snapshot.executionBackend ?? { id: 'legacy', version: 1 };
    const executions = [...this.progress.values()].filter(execution => execution.runId === id);
    if (options.summary === true) {
      const receipts = run.deliveryReceipts ?? [];
      return { actions: this.runActions(run), executionBackend, nativeDispatch, run: { id: run.id, revision: run.revision, status: run.status, itemId: run.itemId, ...(run.git ? { git: run.git } : {}), ...(run.error ? { error: run.error } : {}), ...(run.budget ? { budget: run.budget } : {}) },
        evidence: { executionSessionCount: run.executionSessions?.length ?? 0, deliveryJournalAvailable: run.deliveryReceipts !== undefined, transportAccepted: receipts.filter(value => value.status === 'accepted').length,
          unconfirmed: receipts.filter(value => value.status === 'pending').length, unknown: receipts.filter(value => value.status === 'unknown').length,
          effectJournalAvailable: run.effectReceipts !== undefined, providerCompleted: (run.effectReceipts ?? []).filter(value => value.status === 'completed').length, effectUnconfirmed: (run.effectReceipts ?? []).filter(value => value.status === 'pending').length, effectUnknown: (run.effectReceipts ?? []).filter(value => value.status === 'unknown').length,
          artifacts: this.store.listArtifacts(id).map(value => ({ id: value.id, type: value.type, contentHash: value.contentHash, accepted: value.accepted })), transportOnly: true },
        activeExecutions: [...this.driver.executions.values(), ...(this.nativeDriver?.executions?.values() ?? [])].filter(entry => (entry.runId ?? entry.run?.id) === id).length,
        pendingCommandCount: [...this.commands.values()].filter(command => command.runId === id).length };
    }
    const messages = run.deliveryReceipts !== undefined ? run.deliveryReceipts.map(receipt => ({ ...receipt, outcome: receipt.status === 'pending' ? 'unconfirmed' : receipt.status, transportOnly: true })) : executions.flatMap(execution => execution.messages ?? []);
    return { run, actions: this.runActions(run), executionBackend, nativeDispatch, artifacts: this.store.listArtifacts(id), executions, messages, effects: run.effectReceipts ?? [], pendingCommands: [...this.commands.values()].filter(command => command.runId === id).map(({ resolve, reject, cleanup, signal, decisionWork, ...command }) => command) };
  }
  engineFor(id) { return this.children.get(id)?.engine ?? this.engine; }
  assertLiveLineage(id) {
    let child = this.store.get('runs', id); let depth = 0;
    while (child.lineage) {
      if (++depth > 3) throw new Error('Invalid subworkflow lineage');
      const link = child.lineage; const parent = this.store.get('runs', link.parentRunId); const node = parent.nodes[link.parentNodeId];
      if (parent.status !== 'running' || node?.status !== 'running' || node.attemptId !== link.parentAttemptId || node.inputHash !== link.parentInputHash) throw new Error('Parent execution no longer owns this child; recover or retry through the parent workflow');
      child = parent;
    }
  }
  async reconcile(input) {
    this.assertLiveLineage(input.id);
    const current = this.store.get('runs', input.id);
    if (current.revision !== input.expectedRevision) throw new Error('STALE_REVISION: review the recovery summary again');
    if (input.reconciled !== true || typeof input.evidence !== 'string' || input.evidence.trim().length < 5) throw new Error('Explicit reconciliation evidence is required before replaying uncertain effects');
    if (input.mode === 'abandon') {
      await this.record({ runId: current.id, type: 'reconciliation_abandon', detail: { evidence: input.evidence.slice(0, 4000), unresolvedEffectsPreserved: true } });
      await this.engineFor(input.id).stop(input.id);
      const stopped = this.store.get('runs', input.id);
      if (terminal(stopped.status)) return stopped;
      const result = await this.store.finishRun(stopped.id, 'cancelled', undefined, 'User explicitly abandoned this run after reviewing unresolved effects. This does not assert rollback or absence of external changes.');
      this.changed(result); return result;
    }
    if (input.mode && input.mode !== 'retry') throw new Error('Choose reconciliation mode retry or abandon');
    capturedContext(current);
    await this.store.serialized(async () => {
      const liveRun = this.store.get('runs', input.id);
      if (this.runHasCwdWriteConflict(liveRun)) {
        throw new Error('CWD_WRITE_CONFLICT: another write-capable task is already active in this folder; enable Git worktree or wait until it finishes');
      }
      await this.store.updateRun(liveRun.id, liveRun.revision, next => {
        for (const state of Object.values(next.nodes)) {
          if (String(state.error ?? '').includes('UNCERTAIN_EFFECT')) {
            state.status = 'pending';
            delete state.error;
          }
        }
        if (String(next.error ?? '').includes('UNCERTAIN_EFFECT')) {
          delete next.error;
        }
        next.events = [...next.events, { type: 'reconciled', at: Date.now(), detail: { evidence: input.evidence.slice(0, 4000), action: 'explicit retry acknowledgement' } }].slice(-512);
        return next;
      });
    });
    return this.engineFor(input.id).resume(input.id);
  }
  allowedAgentModels(caller) {
    const inherited = caller.model?.current(); if (!inherited) throw new Error('Initiating model route unavailable');
    const key = model => JSON.stringify([model.provider, model.model]); const allowed = new Set([key(inherited)]);
    for (const published of this.store.list('teamRevisions')) {
      if (published.draftId.startsWith('builtin-') || published.draftId.startsWith('helper-')) continue;
      for (const member of [published.team.coordinator, ...published.team.roles]) allowed.add(key(member));
    }
    return { allowed, inherited, key };
  }
  async agentOperate(action, input = {}, caller) {
    if (!caller?.id || this.ctx.agents.get(caller.id) !== caller) throw new Error('A live initiating Agent is required');
    if (input === null || input === undefined) input = {};
    else if (typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_INPUT: action input must be a plain object');
    if (this.storageEnvelope() && ['catalog', 'run_status'].includes(action)) return this.operate(action, input, 'agent');
    if (action === 'send_run_message') input = canonicalRunMessage(input);
    const ownItem = id => {
      const item = this.store.get('items', id);
      if (item.originSessionId !== caller.id) throw new Error('This work item was not assigned from the calling chat');
      return item;
    };
    const ownRun = id => {
      const run = this.store.get('runs', id);
      let root = run; let depth = 0;
      while (root.lineage) { if (++depth > 3) throw new Error('Invalid run lineage'); root = this.store.get('runs', root.lineage.parentRunId); }
      if (root.snapshot.item.originSessionId !== caller.id) throw new Error('Run data belongs to another chat; select context explicitly in the UI');
      return run;
    };
    const checkProject = async (cwd, fieldName = 'item.cwd') => {
      if (typeof cwd !== 'string' || !cwd.trim()) {
        throw new Error(`INVALID_ITEM: missing or invalid required field "${fieldName}" (expected non-empty path string)`);
      }
      const root = await this.ctx.workingDirectory.ensure(caller);
      if (typeof root !== 'string' || !root.trim()) {
        throw new Error('INVALID_ITEM: initiating project working directory is unavailable');
      }
      const fs = this.ctx.get('fs'); if (!fs) throw new Error('Filesystem capability unavailable');
      const rootTarget = await fs.resolve(root.trim());
      const target = await fs.resolve(cwd.trim(), { cwd: root.trim() });
      if (!inside(fs.processPath(rootTarget), fs.processPath(target))) throw new Error('Agent-created work cannot widen its initiating project root');
      return fs.processPath(target);
    };
    // Start and resume are both admission boundaries. Re-check current caller
    // scope/capabilities against the pinned execution, including nested routes.
    const checkAdmission = async (team, workflow, item) => {
      await checkProject(item.cwd);
      const models = this.allowedAgentModels(caller); const requested = new Set();
      const checkTeam = definition => {
        if (definition.policy.mode !== 'analysis') throw new Error('USER_START_REQUIRED: a referenced team widens the initiating execution policy');
        for (const member of [definition.coordinator, ...definition.roles]) {
          if (!models.allowed.has(models.key(member))) throw new Error('Team model route requires explicit user publication; internal diagnostic profiles do not grant billing authority');
          for (const tool of member.tools) requested.add(tool);
        }
      };
      checkTeam(team);
      const visit = (definition, depth = 0, stack = new Set()) => {
        if (depth > 3) throw new Error('Subworkflow permission depth exceeded');
        if (workflowHasCheckCommand(definition)) {
          throw new Error('USER_START_REQUIRED: workflow with checkCommand requires explicit user start');
        }
        for (const node of definition.nodes) {
          if (node.type === 'team' && node.config.teamRevisionId) checkTeam(this.store.get('teamRevisions', node.config.teamRevisionId).team);
          if (node.type === 'artifact' && node.config.openspec) throw new Error('USER_START_REQUIRED: explicit OpenSpec publication requires UI admission');
          if (node.type === 'subflow') {
            const id = node.config.workflowRevisionId; if (stack.has(id)) throw new Error('Recursive subworkflow reference');
            const next = new Set(stack); next.add(id); visit(this.store.get('workflowRevisions', id).workflow, depth + 1, next);
          }
        }
      };
      visit(workflow);
      if (item.context.files.length) requested.add('read');
      const isToolExecutable = (name) => (
        typeof this.ctx.tools?.executable === 'function'
          ? this.ctx.tools.executable(name, caller)
          : Boolean(this.ctx.tools?.get?.(name, caller))
      );
      for (const name of requested) if (!isToolExecutable(name)) throw new Error(`Delegation cannot add the unavailable initiating capability: ${name}`);
    };
    if (action === 'catalog' && !input.clientOnly) {
      const value = await this.operate(action, input, 'agent');
      const items = value.items.filter(item => item.originSessionId === caller.id);
      const ids = new Set(items.map(item => item.id));
      const archivedItems = Array.isArray(value.archivedItems)
        ? value.archivedItems.filter(item => item.originSessionId === caller.id)
        : undefined;
      const runs = value.runs.filter(run => ids.has(run.itemId));
      const runIds = new Set(runs.map(run => run.id));
      const { workspaces: _ws, directoryPickerKind: _dp, ...agentSafe } = value;
      return {
        ...agentSafe,
        items,
        ...(archivedItems !== undefined ? { archivedItems } : {}),
        itemActions: Object.fromEntries(Object.entries(value.itemActions ?? {}).filter(([id]) => ids.has(id))),
        runs,
        pendingCommandRunIds: (value.pendingCommandRunIds ?? []).filter(id => runIds.has(id)),
      };
    }
    if (action === 'save_workflow') {
      if (workflowHasCheckCommand(input.workflow)) {
        throw new Error('USER_ONLY: checkCommand can only be configured by the user');
      }
    }
    if (action === 'save_item') {
      const rawItem = assertSaveItemInput(input);
      if (input.id) ownItem(input.id);
      if (rawItem.originSessionId && rawItem.originSessionId !== caller.id) throw new Error('Cannot assign another chat identity');
      if (String(rawItem.git?.cleanupCommand ?? '').trim()) {
        throw new Error('USER_ONLY: git.cleanupCommand can only be configured by the user');
      }
      const nextGit = rawItem.git ? { ...rawItem.git } : undefined;
      if (typeof nextGit?.repoRoot === 'string' && nextGit.repoRoot.trim()) {
        nextGit.repoRoot = await checkProject(nextGit.repoRoot, 'item.git.repoRoot');
      }
      if (typeof nextGit?.worktreeBaseDir === 'string' && nextGit.worktreeBaseDir.trim()) {
        nextGit.worktreeBaseDir = await checkProject(nextGit.worktreeBaseDir, 'item.git.worktreeBaseDir');
      }
      const cwd = await checkProject(rawItem.cwd, 'item.cwd');
      return this.operate(action, { ...input, item: { ...rawItem, ...(nextGit ? { git: nextGit } : {}), cwd, originSessionId: caller.id } }, 'agent');
    }
    if (['start_item', 'move_item'].includes(action)) {
      const item = ownItem(input.id);
      if (action === 'start_item') {
        if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before starting');
        const team = this.store.get('teamRevisions', item.teamRevisionId).team;
        if (team.policy.mode !== 'analysis') throw new Error('USER_START_REQUIRED: start write/process-capable work from the chat control or board');
        const effectiveWorkflow = item.workflowRevisionId
          ? this.store.get('workflowRevisions', item.workflowRevisionId).workflow
          : this.resolveDefaultWorkflowForTeam(team);
        await checkAdmission(team, effectiveWorkflow, item);
      }
    }
    if (['run_status', 'pause_run', 'resume_run', 'stop_run', 'send_run_message', 'assistant_status'].includes(action)) {
      const run = ownRun(input.id);
      if (action === 'resume_run') {
        if (run.snapshot.team.policy.mode !== 'analysis') throw new Error('USER_RESUME_REQUIRED: use the authenticated UI for write/process work');
        await checkAdmission(run.snapshot.team, run.snapshot.workflow, run.snapshot.item);
      }
    }
    if (action === 'send_run_message') return this.sendRunMessage(input.runId, input.content, input.target ?? 'lead', { kind: 'team-studio-agent', senderId: caller.id });
    if (action === 'artifacts') ownRun(input.runId);
    if (action === 'artifact_get') ownRun(this.store.getArtifact(input.id).runId);
    if (action === 'legacy_status') throw new Error('Legacy history requires explicit user inspection');
    if (action === 'self_test') {
      const { inherited, key, allowed } = this.allowedAgentModels(caller);
      const lead = { provider: input.leadProvider ?? inherited.provider, model: input.leadModel ?? inherited.model };
      const worker = { provider: input.workerProvider ?? lead.provider, model: input.workerModel ?? lead.model };
      if (!allowed.has(key(lead)) || !allowed.has(key(worker))) throw new Error('Diagnostic model override requires an inherited route or an explicitly user-published team route');
      if (input.kind === 'assistant') {
        const source = this.store.table('teamDrafts').get('builtin-self-test') ?? this.store.list('teamDrafts')[0];
        if (!source || !allowed.has(key(source.team.coordinator))) throw new Error('Assistant diagnostic coordinator route is not authorized; start the assistant explicitly from the UI');
      }
      const cwd = input.cwd ?? await this.ctx.workingDirectory.ensure(caller); await checkProject(cwd, 'cwd');
      return this.selfTest({ ...input, leadProvider: lead.provider, leadModel: lead.model, workerProvider: worker.provider, workerModel: worker.model, cwd }, caller.id, lead);
    }
    return this.operate(action, input, 'agent');
  }
  /** Read one published team revision by id for the card bridge (read-only). */
  publishedTeamRevision(id) {
    if (typeof id !== 'string' || id === '') throw new Error('TEAM_REVISION_ID_REQUIRED');
    return this.store.get('teamRevisions', id);
  }

  async operate(action, input = {}, actor = 'agent') {
    if (this.closed) throw new Error('Team studio is unloading');
    if (input === null || input === undefined) input = {};
    else if (typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_INPUT: action input must be a plain object');
    const userOnly = ['publish', 'publish_workflow', 'clone_team', 'delete_team', 'restore_team_revision', 'clone_workflow', 'delete_workflow', 'decide', 'approve_command', 'accept_item', 'rework_item', 'cancel_item', 'continue_item', 'export_openspec', 'assistant_apply', 'assistant_start', 'assistant_cancel', 'reconcile_run', 'triage_task', 'triage_create_draft', 'git_cleanup_worktree', 'save_board_layout', 'save_board_settings', 'archive_item', 'delete_item', 'restore_item', 'archive_done', 'archive_done_items', 'clear_archive', 'prune_history', 'export_history', 'storage_telemetry', 'archive_team_revision', 'archive_workflow_revision'];
    if (userOnly.includes(action) && actor !== 'user') throw new Error('USER_ONLY: use the authenticated Team studio interface');
    if (action === 'send_run_message') input = canonicalRunMessage(input);
    const envelope = this.storageEnvelope();
    if (envelope) {
      if (action === 'run_status') return envelope;
      if (action === 'catalog') return { ...envelope, teams: [], drafts: [], teamRevisions: [], workflows: [], workflowRevisions: [], items: [], runs: [], models: [], agentPresets: [], limitations: [envelope.reason] };
      throw new Error('STORE_RECOVERY_REQUIRED: no writes or execution until trusted storage reconciliation');
    }
    if (['pause_run', 'stop_run'].includes(action) && input.expectedRevision !== undefined) {
      const liveRun = this.store.get('runs', input.id);
      if (!isPauseStopRevisionFresh(liveRun, input.expectedRevision)) {
        throw new Error('STALE_REVISION: review current run controls again');
      }
    }
    switch (action) {
      case 'catalog': {
        if (input.clientOnly === true) {
          const modules = this.ctx.get('clientModules'); const entry = modules?.graph().entries.find(item => item.id === '@local/dsh-team-studio');
          if (!entry) return { version: '0.2.6', available: false };
          const response = await modules.fetchBundle(new Request(new URL(entry.url, this.ctx.webServer.getOrigin()))); const source = await response.text();
          return { version: '0.2.6', available: true, rev: entry.rev, url: entry.url, status: response.status, buildId: source.includes('team-studio-unified-1') ? 'team-studio-unified-1' : source.includes('team-studio-next-1') ? 'team-studio-next-1' : 'unknown', localeCleanup: source.includes('ctx.effect(() => ctx.locale.register'), helperRevisionBinding: source.includes('expectedTeamRevision'), helperUnsavedGuard: source.includes('saveBeforeHelper'), durableDeliveryBadges: source.includes('deliveryAccepted') && source.includes('entry.messageId'), durableEffectBadges: source.includes('effectEvidence') && source.includes('effect.requestHash'), bytes: Buffer.byteLength(source) };
        }
        const allItems = this.store.list('items');
        const historyItems = this.store.listHistoryItems?.() ?? [];
        const studioItems = allItems.filter(item => !item.externalTaskId && !item.archivedAt);
        const archivedItems = historyItems
          .filter(item => !item.externalTaskId)
          .sort((a, b) => Number(b.archivedAt ?? b.updatedAt ?? 0) - Number(a.archivedAt ?? a.updatedAt ?? 0));
        const archivedItemIds = new Set(archivedItems.map(item => item.id));
        const externalItemIds = new Set(
          [...allItems, ...historyItems].filter(item => item.externalTaskId).map(item => item.id),
        );
        const isExternalRun = (run) => Boolean(
          run?.snapshot?.item?.externalTaskId
          || externalItemIds.has(run?.itemId)
          || (run?.lineage?.rootRunId && (this.store.getRun?.(run.lineage.rootRunId) ?? this.store.table('runs').get(run.lineage.rootRunId))?.snapshot?.item?.externalTaskId)
        );
        const [models, agentPresets] = await Promise.all([this.models(), this.agentPresets()]);
        return {
          version: '0.2.6',
          nativeBackend: this.backendMetadata(),
          legacyReason: 'Project-edit/trusted-exec and existing unpinned runs use the legacy driver; direct role nodes use the native SDK role path.',
          teams: this.store.list('teamDrafts').filter(record => !record.id.startsWith('helper-') && record.id !== 'builtin-self-test'),
          drafts: this.store.list('teamDrafts').filter(record => !record.id.startsWith('helper-') && record.id !== 'builtin-self-test'),
          teamRevisions: this.store.list('teamRevisions').filter(record => !record.draftId.startsWith('helper-') && record.draftId !== 'builtin-self-test'),
          workflows: this.store.list('workflowDrafts').filter(record => record.id !== 'builtin-self-test-flow'),
          workflowRevisions: this.store.list('workflowRevisions').filter(record => record.draftId !== 'builtin-self-test-flow'),
          items: studioItems,
          archivedItemCount: archivedItems.length,
          ...(input.includeArchived === true ? { archivedItems } : {}),
          itemActions: Object.fromEntries(studioItems.map(item => [item.id, this.itemActions(item)])),
          runs: this.store.list('runs').filter(run => !isExternalRun(run) && !archivedItemIds.has(run.itemId)).sort((a, b) => b.createdAt - a.createdAt).slice(0, 80),
          pendingCommandRunIds: [...new Set([...this.commands.values()].map(command => command.runId).filter(rid => !isExternalRun(this.store.getRun?.(rid) ?? this.store.table('runs').get(rid))))],
          waitingChatByItem: Object.fromEntries(Object.entries(this.sessionDriver?.waitingByItemSnapshot?.() ?? {}).filter(([itemId]) => !externalItemIds.has(itemId))),
          activeChatByItem: Object.fromEntries(Object.entries(this.sessionDriver?.activeChatSnapshot?.() ?? {}).filter(([itemId]) => !externalItemIds.has(itemId))),
          workspaces: this.listWorkspaces(),
          directoryPickerKind: this.directoryPickerKind(),
          boardLayouts: this.store.listBoardLayouts(),
          boardSettings: this.store.listBoardSettings(),
          storageTelemetry: this.store.storageTelemetry?.(),
          models,
          agentPresets,
          limitations: ['Local single-owner Host', 'Project path controls are not an OS sandbox', 'Trusted commands require explicit approval', 'OpenSpec export does not run CLI validation', 'Manual recovery after restart'],
        };
      }
      case 'save_draft': { const result = await this.store.saveTeam(input); this.emit(); return result; }
      case 'publish': { const draft = this.store.get('teamDrafts', input.id); const normalized = await this.driver.normalizeTeam(draft.team); const result = await this.store.publishTeam(input, normalized); this.emit(); return result; }
      case 'clone_team': { const result = await this.store.cloneTeam(input); this.emit(); return result; }
      case 'delete_team': { const result = await this.store.deleteTeam(input); this.emit(); return result; }
      case 'restore_team_revision': { const result = await this.store.restoreTeamRevision(input); this.emit(); return result; }
      case 'save_workflow': {
        if (actor !== 'user' && workflowHasCheckCommand(input.workflow)) {
          throw new Error('USER_ONLY: checkCommand can only be configured by the user');
        }
        const result = await this.store.saveWorkflow(input); this.emit(); return result;
      }
      case 'publish_workflow': { const result = await this.store.publishWorkflow(input); this.emit(); return result; }
      case 'clone_workflow': { const result = await this.store.cloneWorkflow(input); this.emit(); return result; }
      case 'delete_workflow': { const result = await this.store.deleteWorkflow(input); this.emit(); return result; }
      case 'validate_workflow': return { valid: true, workflow: validateWorkflow(input.workflow) };
      case 'save_item': {
        const rawItem = assertSaveItemInput(input, { validateRequiredStrings: false });
        if (actor !== 'user' && String(rawItem.git?.cleanupCommand ?? '').trim()) {
          throw new Error('USER_ONLY: git.cleanupCommand can only be configured by the user');
        }
        const trimmedCwd = rawItem.cwd.trim();
        if (!path.isAbsolute(trimmedCwd)) throw new Error('INVALID_ITEM: field "item.cwd" must be an absolute project directory (Choose an absolute project directory)');
        const cleanItem = { ...rawItem, cwd: trimmedCwd };
        if (rawItem.git !== undefined) {
          const normalizedGit = normalizeGitConfig(rawItem.git, trimmedCwd);
          if (normalizedGit) cleanItem.git = normalizedGit;
          else delete cleanItem.git;
        }
        const preItem = input.id ? this.store.table('items').get(input.id) : null;
        const preLastRunId = preItem?.history?.at(-1);
        if (preLastRunId && this._gitFinalizations.has(preLastRunId) && !preItem.activeRunId && !preItem.archivedAt) {
          await this._gitFinalizations.get(preLastRunId);
        }
        const prevBeforeSave = input.id ? this.store.table('items').get(input.id) : null;
        const prevWorktree = (prevBeforeSave?.worktreeState?.worktreePath && !prevBeforeSave.worktreeState.worktreeRemoved)
          ? { ...prevBeforeSave.worktreeState }
          : null;
        const result = await this.store.saveItem({ ...input, item: cleanItem });
        if (prevWorktree && !result.worktreeState) {
          try {
            const cleanup = await removeCardWorktree({
              repoRoot: prevWorktree.repoRoot,
              worktreePath: prevWorktree.worktreePath,
              force: false,
              cleanupCommand: '',
              branch: prevWorktree.branch || '',
              cardId: result.id,
              shell: this.ctx?.get?.('shell') ?? null,
            });
            if (!cleanup?.removed) {
              await releaseCardWorktreeOwner({ worktreePath: prevWorktree.worktreePath, cardId: result.id }).catch(() => {});
            }
          } catch (err) {
            await releaseCardWorktreeOwner({ worktreePath: prevWorktree.worktreePath, cardId: result.id }).catch(() => {});
            this.ctx.logger?.warn?.(err);
          }
        }
        if (actor === 'user') {
          const wsRoot = result.git?.repoRoot || result.cwd;
          try { await this.ctx.get?.('workspaceRegistry')?.create?.(wsRoot, path.basename(wsRoot) || 'project'); } catch {}
        }
        this.emit({ itemId: result.id });
        return result;
      }
      case 'move_item': {
        if (isKanbanColStatus(input.status) && input.skipAutoStart !== true) {
          const preItem = this.store.table('items').get(input.id);
          if (preItem && !preItem.externalTaskId && !preItem.archivedAt && !preItem.activeRunId && preItem.teamRevisionId && preItem.revision === input.expectedRevision) {
            const team = this.store.table('teamRevisions').get(preItem.teamRevisionId)?.team;
            const col = (team?.kanbanColumns ?? []).find(c => `col:${c.id}` === input.status);
            if (col && col.autoStart !== false && (actor === 'user' || team?.policy?.mode === 'analysis')) {
              this.store._requireHeadroom?.();
            }
          }
        }
        const result = await this.store.moveItem(input);
        if (!result.externalTaskId && isKanbanColStatus(result.status) && result.teamRevisionId && input.skipAutoStart !== true) {
          const team = this.store.get('teamRevisions', result.teamRevisionId).team;
          const col = (team.kanbanColumns ?? []).find(c => `col:${c.id}` === result.status);
          if (col && col.autoStart !== false && (actor === 'user' || team.policy.mode === 'analysis')) {
            const run = await this.startItem({
              id: result.id,
              expectedRevision: result.revision,
              idempotencyKey: `kanban-move-${result.id}-r${result.revision}`,
            });
            return { ...this.store.get('items', result.id), triggeredRunId: run.id };
          }
        }
        this.emit({ itemId: result.id });
        return result;
      }
      case 'start_item': {
        if (actor !== 'user') {
          const item = this.store.get('items', input.id);
          if (item?.teamRevisionId) {
            const team = this.store.get('teamRevisions', item.teamRevisionId).team;
            const wf = item.workflowRevisionId
              ? this.store.get('workflowRevisions', item.workflowRevisionId).workflow
              : this.resolveDefaultWorkflowForTeam(team);
            if (team.policy.mode !== 'analysis' || workflowHasCheckCommand(wf)) {
              throw new Error('USER_START_REQUIRED: start write/process-capable or checkCommand work from the authenticated UI');
            }
          }
        }
        return this.startItem(input);
      }
      case 'continue_item': return this.continueItem(input);
      case 'save_board_layout': { const result = await this.store.saveBoardLayout(input); this.emit(); return result; }
      case 'save_board_settings': { const result = await this.store.saveBoardSettings(input); this.emit(); void this.drainWipQueue().catch(() => {}); return result; }
      case 'set_project_wip': { const result = await this.store.setProjectWipLimit(input); this.emit(); void this.drainWipQueue().catch(() => {}); return result; }
      case 'archive_item': {
        const preItem = this.store.getItem?.(input.id) ?? this.store.table('items').get(input.id);
        const lastRunId = preItem?.history?.at(-1);
        if (lastRunId && this._gitFinalizations.has(lastRunId)) {
          await this._gitFinalizations.get(lastRunId);
        }
        let result = await this.store.archiveItem({ id: input.id, expectedRevision: input.expectedRevision, allowAnyStatus: true });
        if (
          result.git?.enabled &&
          result.worktreeState?.worktreePath &&
          !result.worktreeState?.worktreeRemoved &&
          input.cleanupWorktree !== false &&
          result.git?.cleanupOnDone !== false
        ) {
          try {
            const wt = result.worktreeState;
            const finalized = await finalizeCardWorktree({
              repoRoot: wt.repoRoot,
              worktreePath: wt.worktreePath,
              baseRef: wt.baseRef || result.git.baseRef || '',
              baseSha: wt.baseSha || '',
              branch: wt.branch || result.git.branch || '',
              cardId: result.id,
              title: result.title,
              autoCommit: result.git.autoCommit !== false,
            });
            const mergedWt = finalized ? { ...wt, ...finalized } : wt;
            const cleanup = await removeCardWorktree({
              repoRoot: mergedWt.repoRoot,
              worktreePath: mergedWt.worktreePath,
              force: input.force === true,
              cleanupCommand: '',
              branch: mergedWt.branch || result.git?.branch || '',
              cardId: result.id,
              shell: this.ctx?.get?.('shell') ?? null,
            });
            if (cleanup.removed) {
              const nextWt = { ...mergedWt, worktreeRemoved: true };
              result = await this.store.bindItemWorktree({ itemId: result.id, worktreeState: nextWt });
              if (lastRunId) await this.store.setRunGitState({ runId: lastRunId, gitState: nextWt }).catch(() => {});
            } else {
              this.ctx.logger?.warn?.(`archive_item kept worktree for ${result.id}: ${cleanup.reason || 'not removed'}`);
            }
          } catch (err) {
            this.ctx.logger?.warn?.(err);
          }
        }
        try {
          const archivedRes = await this.sessionDriver?.archiveItemSessions?.(result);
          if (archivedRes?.failed?.length) {
            this.ctx.logger?.warn?.(`archiveItemSessions had ${archivedRes.failed.length} failure(s) for item ${result.id}`);
          }
        } catch (err) {
          this.ctx.logger?.warn?.(err);
        }
        this.emit({ itemId: result.id });
        return result;
      }
      case 'archive_done_items': return this.operate('archive_done', input, actor);
      case 'archive_done': {
        const doneCandidates = this.store.list('items').filter(it => !it.externalTaskId && !it.activeRunId && !it.archivedAt && (input.includeBlocked ? ['done', 'blocked'].includes(it.status) : it.status === 'done'));
        for (const cand of doneCandidates) {
          const rid = cand.history?.at(-1);
          if (rid && this._gitFinalizations.has(rid)) await this._gitFinalizations.get(rid);
        }
        const archived = await this.store.archiveDoneItems({ includeBlocked: Boolean(input.includeBlocked) });
        const out = [];
        for (let item of archived) {
          const lastRunId = item.history?.at(-1);
          if (
            item.git?.enabled &&
            item.worktreeState?.worktreePath &&
            !item.worktreeState?.worktreeRemoved &&
            input.cleanupWorktree !== false &&
            item.git?.cleanupOnDone !== false
          ) {
            try {
              const wt = item.worktreeState;
              const finalized = await finalizeCardWorktree({
                repoRoot: wt.repoRoot,
                worktreePath: wt.worktreePath,
                baseRef: wt.baseRef || item.git.baseRef || '',
                baseSha: wt.baseSha || '',
                branch: wt.branch || item.git.branch || '',
                cardId: item.id,
                title: item.title,
                autoCommit: item.git.autoCommit !== false,
              });
              const mergedWt = finalized ? { ...wt, ...finalized } : wt;
              const cleanup = await removeCardWorktree({
                repoRoot: mergedWt.repoRoot,
                worktreePath: mergedWt.worktreePath,
                force: input.force === true || input.removeWorktree === true,
                cleanupCommand: '',
                branch: mergedWt.branch || item.git?.branch || '',
                cardId: item.id,
                shell: this.ctx?.get?.('shell') ?? null,
              });
              if (cleanup.removed) {
                const nextWt = { ...mergedWt, worktreeRemoved: true };
                item = await this.store.bindItemWorktree({ itemId: item.id, worktreeState: nextWt });
                if (lastRunId) await this.store.setRunGitState({ runId: lastRunId, gitState: nextWt }).catch(() => {});
              }
            } catch (err) {
              this.ctx.logger?.warn?.(err);
            }
          }
          try {
            const archivedRes = await this.sessionDriver?.archiveItemSessions?.(item);
            if (archivedRes?.failed?.length) {
              this.ctx.logger?.warn?.(`archiveItemSessions had ${archivedRes.failed.length} failure(s) for item ${item.id}`);
            }
          } catch (err) {
            this.ctx.logger?.warn?.(err);
          }
          out.push(item);
        }
        if (out.length) this.emit({ archivedCount: out.length });
        return { archived: out, items: out, archivedCount: out.length };
      }
      case 'delete_item': {
        const preItem = this.store.getItem?.(input.id) ?? this.store.table('items').get(input.id);
        const preLastRunId = preItem?.history?.at(-1);
        if (preLastRunId && this._gitFinalizations.has(preLastRunId)) {
          await this._gitFinalizations.get(preLastRunId);
        }
        const existing = this.store.getItem?.(input.id) ?? this.store.table('items').get(input.id);
        let precollectedIds = null;
        if (existing && this.sessionDriver) {
          const allRuns = [...this.store.list('runs'), ...(this.store.listHistoryRuns?.() ?? [])];
          const cascadeRunIds = new Set(existing.history ?? []);
          let grew = true;
          while (grew) {
            grew = false;
            for (const r of allRuns) {
              if (cascadeRunIds.has(r.id)) continue;
              if (r.itemId === existing.id || (r.lineage && (cascadeRunIds.has(r.lineage.parentRunId) || cascadeRunIds.has(r.lineage.rootRunId)))) {
                cascadeRunIds.add(r.id);
                grew = true;
              }
            }
          }
          precollectedIds = typeof this.sessionDriver.collectItemSessionIds === 'function'
            ? this.sessionDriver.collectItemSessionIds(existing, [...cascadeRunIds])
            : null;
        }
        const result = await this.store.deleteItem({ id: input.id, expectedRevision: input.expectedRevision });
        const removedRunIds = new Set(result.removedRunIds ?? existing?.history ?? []);
        for (const runId of removedRunIds) {
          this.engineFor(runId)?.forget?.(runId);
          this.engine?.forget?.(runId);
          for (const key of [...this.progress.keys()]) {
            if (key.startsWith(`${runId}/`)) this.progress.delete(key);
          }
          this.waiters.delete(runId);
        }
        if (existing) {
          try {
            const archivedRes = await this.sessionDriver?.archiveItemSessions?.(existing, precollectedIds);
            if (archivedRes?.failed?.length) {
              this.ctx.logger?.warn?.(`archiveItemSessions had ${archivedRes.failed.length} failure(s) deleting item ${existing.id}`);
            }
          } catch (err) {
            this.ctx.logger?.warn?.(err);
          }
          if (existing.worktreeState?.worktreePath && !existing.worktreeState.worktreeRemoved) {
            const wt = existing.worktreeState;
            try {
              const cleanup = await removeCardWorktree({
                repoRoot: wt.repoRoot,
                worktreePath: wt.worktreePath,
                force: input.force === true || input.removeWorktree === true,
                cleanupCommand: '',
                branch: wt.branch || existing.git?.branch || '',
                cardId: existing.id,
                shell: this.ctx?.get?.('shell') ?? null,
              });
              if (!cleanup.removed) {
                await releaseCardWorktreeOwner({ worktreePath: wt.worktreePath, cardId: existing.id }).catch(() => {});
                this.ctx.logger?.warn?.(`delete_item released owner for unremoved worktree ${wt.worktreePath} (${cleanup.reason || 'dirty'})`);
              }
            } catch (err) {
              await releaseCardWorktreeOwner({ worktreePath: wt.worktreePath, cardId: existing.id }).catch(() => {});
              this.ctx.logger?.warn?.(err);
            }
          }
        }
        this.emit({ itemId: input.id, deleted: true });
        void this.drainWipQueue().catch(() => {});
        return result;
      }
      case 'clear_archive': {
        const archivedItems = this.store.listHistoryItems?.() ?? [];
        const precollectedByItem = new Map();
        if (this.sessionDriver && archivedItems.length > 0) {
          const allRuns = [...this.store.list('runs'), ...(this.store.listHistoryRuns?.() ?? [])];
          for (const existing of archivedItems) {
            const rid = existing.history?.at(-1);
            if (rid && this._gitFinalizations.has(rid)) await this._gitFinalizations.get(rid);
            const relRuns = allRuns.filter(r => r.itemId === existing.id).map(r => r.id);
            const pre = typeof this.sessionDriver.collectItemSessionIds === 'function'
              ? this.sessionDriver.collectItemSessionIds(existing, [...(existing.history ?? []), ...relRuns])
              : null;
            precollectedByItem.set(existing.id, pre);
          }
        }
        const result = await this.store.clearArchive();
        for (const runId of result.removedRunIds ?? []) {
          this.engineFor(runId)?.forget?.(runId);
          this.engine?.forget?.(runId);
          for (const key of [...this.progress.keys()]) {
            if (key.startsWith(`${runId}/`)) this.progress.delete(key);
          }
          this.waiters.delete(runId);
        }
        for (const existing of archivedItems) {
          try {
            const archivedRes = await this.sessionDriver?.archiveItemSessions?.(existing, precollectedByItem.get(existing.id));
            if (archivedRes?.failed?.length) {
              this.ctx.logger?.warn?.(`archiveItemSessions had ${archivedRes.failed.length} failure(s) clearing item ${existing.id}`);
            }
          } catch (err) {
            this.ctx.logger?.warn?.(err);
          }
          if (existing.worktreeState?.worktreePath && !existing.worktreeState.worktreeRemoved) {
            const wt = existing.worktreeState;
            try {
              const cleanup = await removeCardWorktree({
                repoRoot: wt.repoRoot,
                worktreePath: wt.worktreePath,
                force: input.force === true || input.removeWorktree === true,
                cleanupCommand: '',
                branch: wt.branch || existing.git?.branch || '',
                cardId: existing.id,
                shell: this.ctx?.get?.('shell') ?? null,
              });
              if (!cleanup.removed) {
                await releaseCardWorktreeOwner({ worktreePath: wt.worktreePath, cardId: existing.id }).catch(() => {});
              }
            } catch {
              await releaseCardWorktreeOwner({ worktreePath: wt.worktreePath, cardId: existing.id }).catch(() => {});
            }
          }
        }
        this.emit({ archiveCleared: true });
        return result;
      }
      case 'prune_history': {
        const archivedBefore = new Map((this.store.listHistoryItems?.() ?? []).map(it => [it.id, it]));
        const precollectedByItem = new Map();
        if (this.sessionDriver && archivedBefore.size > 0) {
          const allRuns = [...this.store.list('runs'), ...(this.store.listHistoryRuns?.() ?? [])];
          for (const [id, existing] of archivedBefore.entries()) {
            const relRuns = allRuns.filter(r => r.itemId === id).map(r => r.id);
            const pre = typeof this.sessionDriver.collectItemSessionIds === 'function'
              ? this.sessionDriver.collectItemSessionIds(existing, [...(existing.history ?? []), ...relRuns])
              : null;
            precollectedByItem.set(id, pre);
          }
        }
        const result = await this.store.pruneHistory(input);
        for (const runId of result.prunedRunIds ?? []) {
          this.engineFor(runId)?.forget?.(runId);
          this.engine?.forget?.(runId);
          for (const key of [...this.progress.keys()]) {
            if (key.startsWith(`${runId}/`)) this.progress.delete(key);
          }
          this.waiters.delete(runId);
        }
        for (const itemId of result.prunedItemIds ?? []) {
          const existing = archivedBefore.get(itemId);
          if (!existing) continue;
          try {
            await this.sessionDriver?.archiveItemSessions?.(existing, precollectedByItem.get(itemId));
          } catch {}
        }
        if ((result.prunedItemCount ?? 0) > 0 || (result.prunedRunCount ?? 0) > 0) this.emit({ historyPruned: true });
        return result;
      }
      case 'export_history': return this.store.exportHistory(input);
      case 'storage_telemetry': return this.store.storageTelemetry();
      case 'archive_team_revision': { const result = await this.store.archiveTeamRevision(input); this.emit(); return result; }
      case 'archive_workflow_revision': { const result = await this.store.archiveWorkflowRevision(input); this.emit(); return result; }
      case 'restore_item': { const result = await this.store.restoreItem(input); this.emit({ itemId: result.id }); return result; }
      case 'archive_sweep': return this.sweepBoardArchive();
      case 'run_status': return this.status(input.id, input);
      case 'pause_run': return this.engineFor(input.id).pause(input.id);
      case 'resume_run': {
        this.assertLiveLineage(input.id);
        const run = this.store.get('runs', input.id);
        capturedContext(run);
        if (input.expectedRevision !== undefined && run.revision !== input.expectedRevision) throw new Error('STALE_REVISION');
        if (this.runHasCwdWriteConflict(run)) {
          throw new Error('CWD_WRITE_CONFLICT: another write-capable task is already active in this folder; enable Git worktree or wait until it finishes');
        }
        return this.engineFor(input.id).resume(input.id);
      }
      case 'stop_run': {
        const prior = this.store.get('runs', input.id);
        const engine = this.engineFor(input.id);
        const wasRecovery = prior.status === 'recovery_required' && !(engine.contexts.get(input.id)?.active.size > 0);
        const stopped = await engine.stop(input.id);
        if (wasRecovery && actor === 'user') {
          const latest = this.store.get('runs', input.id);
          if (!terminal(latest.status)) {
            await this.record({ runId: latest.id, type: 'reconciliation_abandon', detail: { evidence: 'Stopped directly by user from recovery_required view', unresolvedEffectsPreserved: true } });
            const cancelled = await this.store.finishRun(latest.id, 'cancelled', undefined, 'Run stopped by user from recovery mode.');
            this.changed(cancelled);
            return cancelled;
          }
        }
        void this.drainWipQueue().catch(() => {});
        return stopped;
      }
      case 'reconcile_run': return this.reconcile(input);
      case 'decide': return this.decide(input);
      case 'approve_command': return this.approveCommand(input);
      case 'accept_item': {
        const lastRunId = this.store.table('items').get(input.id)?.history?.at(-1);
        if (lastRunId && this._gitFinalizations.has(lastRunId)) {
          await this._gitFinalizations.get(lastRunId);
        }
        let result = await this.store.acceptItem(input);
        if (result.git?.enabled && result.git?.cleanupOnDone !== false && result.worktreeState?.worktreePath && !result.worktreeState?.worktreeRemoved) {
          try {
            const wt = result.worktreeState;
            const finalized = await finalizeCardWorktree({
              repoRoot: wt.repoRoot,
              worktreePath: wt.worktreePath,
              baseRef: wt.baseRef || result.git.baseRef || '',
              baseSha: wt.baseSha || '',
              branch: wt.branch || result.git.branch || '',
              cardId: result.externalTaskId || result.id,
              title: result.title,
              autoCommit: result.git.autoCommit !== false,
            });
            const mergedWt = finalized ? { ...wt, ...finalized } : wt;
            const teamPolicy = result.teamRevisionId
              ? this.store.table('teamRevisions').get(result.teamRevisionId)?.team?.policy?.mode
              : null;
            const canRunCleanup = teamPolicy === 'trusted-exec';
            const cleanup = await removeCardWorktree({
              repoRoot: mergedWt.repoRoot,
              worktreePath: mergedWt.worktreePath,
              force: false,
              cleanupCommand: canRunCleanup ? (result.git?.cleanupCommand || '') : '',
              cleanupTimeoutSeconds: result.git?.cleanupTimeoutSeconds || 120,
              branch: mergedWt.branch || result.git?.branch || '',
              cardId: result.externalTaskId || result.id,
              shell: this.ctx?.get?.('shell') ?? null,
            });
            const boundedRes = boundCleanupResult(cleanup.cleanupResult);
            if (boundedRes && !boundedRes.ok) {
              this.ctx.logger?.warn?.(`cleanupCommand failed for item ${result.id} (exit ${boundedRes.exitCode}): ${boundedRes.outputTail ?? ''}`);
            }
            const nextWt = {
              ...mergedWt,
              worktreeRemoved: Boolean(cleanup.removed),
              ...(boundedRes ? { cleanupResult: boundedRes } : {}),
            };
            result = await this.store.bindItemWorktree({ itemId: result.id, worktreeState: nextWt });
            if (lastRunId) await this.store.setRunGitState({ runId: lastRunId, gitState: nextWt }).catch(() => {});
          } catch (err) {
            this.ctx.logger?.warn?.(err);
          }
        }
        try {
          const archivedRes = await this.sessionDriver?.archiveItemSessions?.(result);
          if (archivedRes?.failed?.length) {
            this.ctx.logger?.warn?.(`archiveItemSessions had ${archivedRes.failed.length} failure(s) for accepted item ${result.id}`);
          }
        } catch (err) {
          this.ctx.logger?.warn?.(err);
        }
        this.emit({ itemId: result.id });
        return result;
      }
      case 'git_inspect': return inspectGitRepo(input?.repoRoot || input?.cwd || '');
      case 'git_cleanup_worktree': {
        if (input?.itemId) {
          const item = this.store.get('items', input.itemId);
          if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: finish or stop the active run before removing its worktree');
          let wt = item.worktreeState;
          if (!wt?.repoRoot || !wt?.worktreePath) return { removed: false, reason: 'NO_WORKTREE' };
          if (input?.autoCommit !== false && item.git?.autoCommit !== false) {
            const finalized = await finalizeCardWorktree({
              repoRoot: wt.repoRoot,
              worktreePath: wt.worktreePath,
              baseRef: wt.baseRef || item.git?.baseRef || '',
              baseSha: wt.baseSha || '',
              branch: wt.branch || item.git?.branch || '',
              cardId: item.id,
              title: item.title,
              autoCommit: true,
            }).catch(() => null);
            if (finalized) wt = { ...wt, ...finalized };
          }
          const teamPolicy = item.teamRevisionId
            ? this.store.table('teamRevisions').get(item.teamRevisionId)?.team?.policy?.mode
            : null;
          const canRunCleanup = teamPolicy === 'trusted-exec';
          const cleanup = await removeCardWorktree({
            repoRoot: wt.repoRoot,
            worktreePath: wt.worktreePath,
            force: input.force === true,
            cleanupCommand: canRunCleanup ? (item.git?.cleanupCommand || '') : '',
            cleanupTimeoutSeconds: item.git?.cleanupTimeoutSeconds || 120,
            branch: wt.branch || item.git?.branch || '',
            cardId: item.externalTaskId || item.id,
            shell: this.ctx?.get?.('shell') ?? null,
          });
          const boundedRes = boundCleanupResult(cleanup.cleanupResult);
          if (boundedRes && !boundedRes.ok) {
            this.ctx.logger?.warn?.(`cleanupCommand failed for item ${item.id} (exit ${boundedRes.exitCode}): ${boundedRes.outputTail ?? ''}`);
          }
          if (cleanup.removed) {
            const nextWt = {
              ...wt,
              worktreeRemoved: true,
              ...(boundedRes ? { cleanupResult: boundedRes } : {}),
            };
            await this.store.bindItemWorktree({ itemId: item.id, worktreeState: nextWt });
            const lastRunId = item.history.at(-1);
            if (lastRunId) await this.store.setRunGitState({ runId: lastRunId, gitState: nextWt }).catch(() => {});
            this.emit({ itemId: item.id });
          }
          return cleanup;
        }
        return removeCardWorktree({
          repoRoot: input?.repoRoot,
          worktreePath: input?.worktreePath,
          force: input?.force === true,
          cleanupCommand: '',
          shell: this.ctx?.get?.('shell') ?? null,
        });
      }
      case 'cancel_item': {
        const existing = this.store.get('items', input.id);
        if (existing.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before cancelling it');
        if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== existing.revision) {
          throw new Error('STALE_REVISION: reload before changing this record');
        }
        if (existing.activeRunId) {
          const runId = existing.activeRunId;
          const prior = this.store.get('runs', runId);
          const engine = this.engineFor(runId);
          const wasRecovery = prior.status === 'recovery_required' && !(engine.contexts.get(runId)?.active.size > 0);
          await engine.stop(runId);
          const latest = this.store.get('runs', runId);
          if (!terminal(latest.status)) {
            if (wasRecovery) {
              await this.record({ runId: latest.id, type: 'reconciliation_abandon', detail: { evidence: 'Cancelled by user from recovery_required view', unresolvedEffectsPreserved: true } });
            }
            const cancelled = await this.store.finishRun(latest.id, 'cancelled', undefined, 'Item cancelled by user.');
            this.changed(cancelled);
          }
          await this.drainWipQueue().catch(() => {});
          let finalItem = this.store.get('items', existing.id);
          if (finalItem.activeRunId) {
            await this.store.finishRun(finalItem.activeRunId, 'cancelled', undefined, 'Item cancelled by user.');
            finalItem = this.store.get('items', existing.id);
          }
          if (!['done', 'blocked'].includes(finalItem.status)) {
            finalItem = await this.store.moveItem({ id: finalItem.id, expectedRevision: finalItem.revision, status: 'blocked' });
          }
          this.emit({ itemId: finalItem.id });
          return finalItem;
        }
        if (!['done', 'blocked'].includes(existing.status)) {
          const moved = await this.store.moveItem({ id: existing.id, expectedRevision: existing.revision, status: 'blocked' });
          this.emit({ itemId: moved.id });
          return moved;
        }
        return existing;
      }
      case 'rework_item': return this.reworkItem(input);
      case 'artifacts': return this.store.listArtifacts(input.runId);
      case 'artifact_get': return this.store.getArtifact(input.id);
      case 'export_openspec': return exportOpenSpec(this.ctx, this.store, input);
      case 'send_run_message': return this.sendRunMessage(input.runId, input.content, input.target ?? 'lead');
      case 'self_test': return this.selfTest(input);
      case 'assistant_start': return this.assistantStart(input);
      case 'assistant_status': return this.assistantStatus(input.id);
      case 'assistant_apply': return this.assistantApply(input.id, input);
      case 'assistant_cancel': return this.operate('stop_run', { id: input.id, ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}) }, actor);
      case 'triage_task': return this.triageTask(input);
      case 'triage_create_draft': return this.triageCreateDraft(input);
      case 'legacy_status': { if (!this.legacy) throw new Error('Legacy history unavailable'); return this.legacy.get('runs', input.id); }
      default: throw new Error(`Unknown Team studio action: ${action}`);
    }
  }
  async selfTest(input = {}, originSessionId, authorizedHelperRoute) {
    // An immutable, code-defined, low-authority fixture. This is deliberately
    // NOT a general publication endpoint: callers cannot supply prompts/tools.
    if (Object.keys(input).some(key => !['leadProvider', 'leadModel', 'workerProvider', 'workerModel', 'cwd', 'kind'].includes(key))) throw new Error('Self-test accepts model routes and cwd only, plus a fixed diagnostic kind');
    if (input.kind && !['peer', 'assistant'].includes(input.kind)) throw new Error('Unknown fixed diagnostic kind');
    if (input.kind === 'assistant') {
      const source = this.store.table('teamDrafts').get('builtin-self-test') ?? this.store.list('teamDrafts')[0];
      if (!source) throw new Error('Create the fixed peer diagnostic first to select a coordinator route');
      return this.assistantStart({ prompt: 'Propose clearer analyst and reviewer instructions for a small read-only analysis team. Preserve all model routes, policy analysis and empty tools. Also propose a simple start -> role reviewer -> end workflow. Return a concise explanation and complete valid definitions. Do not apply or publish anything.', teamDraftId: source.id, expectedTeamRevision: source.revision, ...(input.cwd ? { cwd: input.cwd } : {}) }, originSessionId, authorizedHelperRoute);
    }
    const models = (await this.models()).flatMap(provider => provider.models.map(model => ({ provider: provider.id, model: model.id })));
    const defaultLead = this.store.list('teamDrafts').find(draft => !draft.id.startsWith('helper-'))?.team.coordinator ?? models[0];
    const lead = input.leadProvider ? { provider: input.leadProvider, model: input.leadModel } : defaultLead;
    const worker = input.workerProvider ? { provider: input.workerProvider, model: input.workerModel } : lead;
    const team = validateTeamNext({ name: '[Self-test] Peer coordination', coordinator: role('lead', lead, 'Bounded diagnostic: start reviewer FIRST, then analyst. Create one task to verify 6*7=42 and claim it as lead. Analyst must send reviewer a question directly and report to lead. Reviewer must explicitly confirm receipt and independent verification to lead. Complete the task. Use node_result {output:{pass:true,result:"verified result and peer delivery evidence",peerVerified:true}} only after actual worker results. No files or commands.'), roles: [
      role('analyst', worker, 'Compute 6*7. Send reviewer a direct question verifying 42, then send lead your result. Do not loop or poll.'),
      role('reviewer', worker, 'Wait for analyst question; end your turn if it has not arrived. Upon receipt independently verify the answer, explicitly report to lead that you received the peer question, give correct arithmetic proof. No polling.'),
    ], limits: { maxSteps: 40, timeoutSeconds: 180, maxMessages: 12, maxParallel: 3, maxAttempts: 1, maxTokens: 8192 }, policy: { mode: 'analysis' } });
    const existing = this.store.table('teamDrafts').get('builtin-self-test');
    const draft = await this.store.saveTeam({ id: 'builtin-self-test', expectedRevision: existing?.revision ?? 0, team });
    const published = await this.store.publishTeam({ id: draft.id, expectedRevision: draft.revision }, await this.driver.normalizeTeam(team));
    const template = basicWorkflow(); template.name = '[Self-test] Peer coordination and artifact';
    template.nodes.splice(2, 0, { id: 'report', type: 'artifact', label: 'Зафиксировать результат', x: 520, y: 100, config: { artifactType: 'report', title: 'Native peer delivery evidence' } });
    template.nodes.push({ id: 'verdict', type: 'condition', label: 'Диагностика пройдена?', x: 650, y: 100, config: { sourceNodeId: 'work', field: 'pass', operator: 'equals', value: true } },
      { id: 'failed', type: 'end', label: 'Диагностика не пройдена', x: 850, y: 220, config: { verdict: 'failed', message: 'Native peer diagnostic returned a failed verdict; inspect the report and actual delivery evidence.' } });
    template.edges = [{ id: 'start-work', source: 'start', target: 'work' }, { id: 'work-report', source: 'work', target: 'report' }, { id: 'report-verdict', source: 'report', target: 'verdict' }, { id: 'verdict-pass', source: 'verdict', target: 'end', when: 'pass' }, { id: 'verdict-fail', source: 'verdict', target: 'failed', when: 'fail' }];
    const priorFlow = this.store.table('workflowDrafts').get('builtin-self-test-flow');
    const flowDraft = await this.store.saveWorkflow({ id: 'builtin-self-test-flow', expectedRevision: priorFlow?.revision ?? 0, workflow: template });
    const flowRevision = await this.store.publishWorkflow({ id: flowDraft.id, expectedRevision: flowDraft.revision });
    const item = await this.store.saveItem({ expectedRevision: 0, item: { title: '[Self-test] Native peer messages and artifact', description: 'Execute the bounded 42 peer-message diagnostic exactly as described in your role instructions. Do not access project files or external systems.', criteria: 'Reviewer actually receives analyst peer question, correct proof, task complete, structured node_result. Technical success only; never auto-accept the WorkItem.', cwd: input.cwd ?? this.ctx.workingDirectory.defaultDirectory, teamRevisionId: published.id, workflowRevisionId: flowRevision.id, ...(originSessionId ? { originSessionId } : {}), context: { text: '', files: [] }, priority: 0 } });
    return this.startItem({ id: item.id, expectedRevision: item.revision, idempotencyKey: `selftest-${item.id}` });
  }
  async assistantStart(input, originSessionId, modelOverride) {
    const selectedTeam = input.teamDraftId ? this.store.get('teamDrafts', input.teamDraftId) : null;
    const selectedWorkflow = input.workflowDraftId ? this.store.get('workflowDrafts', input.workflowDraftId) : null;
    if (input.expectedTeamRevision !== undefined && selectedTeam?.revision !== input.expectedTeamRevision) throw new Error('STALE_REVISION: selected team changed before assistant start');
    if (input.expectedWorkflowRevision !== undefined && selectedWorkflow?.revision !== input.expectedWorkflowRevision) throw new Error('STALE_REVISION: selected workflow changed before assistant start');
    const catalogs = await this.models();
    const fallback = catalogs.flatMap(provider => provider.models.map(model => ({ provider: provider.id, model: model.id })))[0];
    const selection = modelOverride ?? selectedTeam?.team.coordinator ?? this.ctx.get('agentDefaultModel')?.currentSelection() ?? fallback;
    if (!selection) throw new Error('Configure a model before starting the assistant');
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt || prompt.length > 16000) throw new Error('Describe the desired team/process in 1..16000 characters');
    const scope = ['both', 'team', 'workflow'].includes(input?.scope) ? input.scope : 'both';
    const meta = { kind: 'team-studio-assistant', scope, teamDraftId: selectedTeam?.id ?? null, teamExpectedRevision: selectedTeam?.revision ?? 0, workflowDraftId: selectedWorkflow?.id ?? null, workflowExpectedRevision: selectedWorkflow?.revision ?? 0 };
    let compactTeam = selectedTeam?.team ? jsonClone(selectedTeam.team) : null;
    let compactWorkflow = selectedWorkflow?.workflow ? jsonClone(selectedWorkflow.workflow) : null;
    let compactModels = catalogs.flatMap(provider => provider.models.map(model => ({ provider: provider.id, model: model.id, reasoning: model.reasoning })));
    const buildCtx = (teamObj, wfObj, modelsList, compacted = false) => JSON.stringify({
      assistantMeta: meta,
      currentTeam: teamObj ?? null,
      currentWorkflow: wfObj ?? null,
      availableModels: modelsList,
      ...(compacted ? { contextCompacted: true } : {}),
    });
    let context = buildCtx(compactTeam, compactWorkflow, compactModels, false);
    let contextCompacted = false;
    if (context.length > 24000) {
      contextCompacted = true;
      const trunc = (s, n) => { const str = String(s ?? ''); return str.length > n ? `${str.slice(0, Math.max(0, n - 1))}…` : str; };
      compactModels = compactModels.slice(0, 24).map(m => ({ provider: m.provider, model: m.model }));
      if (compactTeam) {
        if (compactTeam.coordinator?.prompt) compactTeam.coordinator.prompt = trunc(compactTeam.coordinator.prompt, 400);
        if (Array.isArray(compactTeam.roles)) compactTeam.roles = compactTeam.roles.map(r => ({ ...r, prompt: trunc(r.prompt, 300) }));
      }
      if (compactWorkflow) {
        if (compactWorkflow.description) compactWorkflow.description = trunc(compactWorkflow.description, 300);
        if (Array.isArray(compactWorkflow.nodes)) compactWorkflow.nodes = compactWorkflow.nodes.map(n => n?.config?.prompt ? { ...n, config: { ...n.config, prompt: trunc(n.config.prompt, 240) } } : n);
        if (Array.isArray(compactWorkflow.stages)) compactWorkflow.stages = compactWorkflow.stages.map(s => s?.prompt ? { ...s, prompt: trunc(s.prompt, 240) } : s);
      }
      context = buildCtx(compactTeam, compactWorkflow, compactModels, true);
      if (context.length > 24000) {
        compactModels = compactModels.slice(0, 8);
        if (compactTeam) {
          if (compactTeam.coordinator?.prompt) compactTeam.coordinator.prompt = trunc(compactTeam.coordinator.prompt, 120);
          if (Array.isArray(compactTeam.roles)) compactTeam.roles = compactTeam.roles.map(r => ({ ...r, prompt: trunc(r.prompt, 80) }));
        }
        if (compactWorkflow) {
          delete compactWorkflow.description;
          if (Array.isArray(compactWorkflow.nodes)) compactWorkflow.nodes = compactWorkflow.nodes.map(n => n?.config?.prompt ? { ...n, config: { ...n.config, prompt: trunc(n.config.prompt, 80) } } : n);
          if (Array.isArray(compactWorkflow.stages)) compactWorkflow.stages = compactWorkflow.stages.map(s => s?.prompt ? { ...s, prompt: trunc(s.prompt, 80) } : s);
        }
        context = buildCtx(compactTeam, compactWorkflow, compactModels, true);
      }
      if (context.length > 24000) {
        const minTeam = compactTeam ? {
          name: trunc(compactTeam.name, 80),
          policy: compactTeam.policy,
          limits: compactTeam.limits,
          coordinator: compactTeam.coordinator ? { name: compactTeam.coordinator.name, provider: compactTeam.coordinator.provider, model: compactTeam.coordinator.model } : undefined,
          roles: (compactTeam.roles ?? []).map(r => ({ name: r.name, provider: r.provider, model: r.model })),
        } : null;
        const minNodes = compactWorkflow ? (compactWorkflow.nodes ?? []).map(n => ({
          id: n.id,
          type: n.type,
          label: trunc(n.label, 40),
          ...(n?.config?.role || n?.config?.readOnly !== undefined ? {
            config: {
              ...(n.config.role ? { role: n.config.role } : {}),
              ...(n.config.readOnly !== undefined ? { readOnly: Boolean(n.config.readOnly) } : {}),
            },
          } : {}),
        })) : null;
        const minEdges = compactWorkflow ? (compactWorkflow.edges ?? []).map(e => ({
          source: e.source,
          target: e.target,
          ...(e.when && e.when !== 'always' ? { when: e.when } : {}),
        })) : null;
        const hasStages = Array.isArray(compactWorkflow?.stages) && compactWorkflow.stages.length > 0;
        const minModels = compactModels.slice(0, 4);
        const makeWf = (nodesSlice, edgesSlice) => (compactWorkflow ? {
          name: trunc(compactWorkflow.name, 80),
          ...(hasStages ? { hasStages: true } : {}),
          nodes: nodesSlice,
          edges: edgesSlice,
          ...(minEdges && edgesSlice.length < minEdges.length ? { edgesTruncated: minEdges.length - edgesSlice.length } : {}),
        } : null);

        context = buildCtx(minTeam, makeWf(minNodes, minEdges), minModels, true);
        if (context.length > 24000 && compactWorkflow) {
          let edgeLimit = minEdges.length;
          while (context.length > 24000 && edgeLimit > 0) {
            edgeLimit = Math.floor(edgeLimit / 2);
            context = buildCtx(minTeam, makeWf(minNodes, minEdges.slice(0, edgeLimit)), minModels, true);
          }
          if (context.length > 24000) {
            const bareNodes = minNodes.map(n => ({ id: n.id, type: n.type, ...(n.config ? { config: n.config } : {}) }));
            context = buildCtx(minTeam, makeWf(bareNodes, []), [], true);
          }
        }
      }
    }
    const instructions = [
      'You are the team/workflow instruction architect. Propose draft definitions only. You cannot publish, approve permissions, access project files or execute commands.',
      'Return node_result output {explanation:string,team?:Team,workflow?:Workflow}. Prefer small changes to existing drafts, explain responsibilities, expected outputs, gaps and permissions. Never include credentials.',
      'Team shape: {name,coordinator:{name:"lead",provider,model,reasoningEffort?,prompt,tools:[]},roles:[{name,provider,model,reasoningEffort?,prompt,tools:[]}],limits:{maxSteps,timeoutSeconds,maxMessages,maxParallel,maxAttempts,maxTokens},policy:{mode:"analysis"|"project-edit"|"trusted-exec"}}. Max eight worker roles. Tools read/glob/grep/write/edit/pwsh. Analysis excludes mutations; project-edit excludes pwsh. maxTokens is OUTPUT cap per model request, not total dollars.',
      'Workflow shape: {name,description?,nodes:[{id,type,label,x,y,config}],edges:[{id,source,target,when:"always"|"pass"|"fail"}]}. Safe IDs ASCII letters/digits/_/-. Exactly one start, at least one end; DAG only, every node reachable and leading to an end.',
      'Types/config: start/parallel/join {}. role {role,prompt,maxAttempts?}. team {prompt,teamRevisionId?}. artifact {artifactType:"spec"|"design"|"report"|"result",title,content?,openspec?}. condition {sourceNodeId,field:"pass"|"status"|"result"|"approved"|"output",operator:"equals"|"contains"|"truthy",value?}; source must be upstream. approval {prompt}. subflow {workflowRevisionId}. end {verdict?:"succeeded"|"failed",message?}. Conditional edges pass/fail may originate ONLY from condition or approval nodes, never directly from role/team. For review use role reviewer -> condition {sourceNodeId:reviewNodeId,field:pass,operator:equals,value:true} -> success/failure ends. Conditions and branched approvals need explicit pass and fail edges. Independent review needs another role; failed review should lead to failed end, not unconditional success. node_result validates the definitions before accepting; fix any schema errors and resubmit within the step budget.',
      'Do not invent model IDs. The configured runtime tools are not permissions that you can grant. Requests for broader tools must be clearly explained in the proposal.',
    ].join('\n\n');
    const helperTeam = validateTeamNext({ name: 'Помощник конструктора', coordinator: role('lead', selection, instructions), roles: [role('assistant', selection, 'Unused fallback role; do not spawn.')], policy: { mode: 'analysis' }, limits: { maxSteps: 10, timeoutSeconds: 300, maxMessages: 0, maxParallel: 1, maxAttempts: 1, maxTokens: 16000 } });
    const helperId = `helper-${contentHash({ provider: selection.provider, model: selection.model }).slice(0, 16)}`;
    const prior = this.store.table('teamDrafts').get(helperId);
    const draft = await this.store.saveTeam({ id: helperId, expectedRevision: prior?.revision ?? 0, team: helperTeam });
    const published = await this.store.publishTeam({ id: draft.id, expectedRevision: draft.revision }, await this.driver.normalizeTeam(helperTeam));
    const workflow = validateWorkflow({ name: 'Помощник: предложение', nodes: [
      { id: 'start', type: 'start', label: 'Запрос', x: 0, y: 0, config: {} },
      { id: 'assistant', type: 'role', label: 'Подготовить черновик', x: 250, y: 0, config: { role: 'lead', prompt } },
      { id: 'end', type: 'end', label: 'Предложение', x: 500, y: 0, config: {} },
    ], edges: [{ id: 'a1', source: 'start', target: 'assistant' }, { id: 'a2', source: 'assistant', target: 'end' }] });
    const item = await this.store.saveItem({ expectedRevision: 0, item: { title: '[Помощник] Настройка команды и процесса', description: prompt, criteria: 'Return a valid proposed team/workflow and explanation; no publication or rights grants.', cwd: input.cwd ?? this.ctx.workingDirectory.defaultDirectory, teamRevisionId: published.id, ...(originSessionId ? { originSessionId } : {}), context: { text: context, files: [] }, priority: 0 } });
    const contextManifest = await captureContext(this.ctx, item);
    const snapshot = { item, team: published.team, workflow, contextManifest };
    const run = await this.store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: runInputHash(snapshot) });
    await this.engine.start(run.id);
    return { id: run.id, status: this.store.get('runs', run.id).status, result: null, ...(contextCompacted ? { contextCompacted: true } : {}) };
  }
  validateProposal(output, context) {
    const checked = jsonClone(output);
    if (!checked.team && !checked.workflow) throw new Error('Propose at least a complete team or workflow definition');
    if (checked.team) checked.team = validateTeamNext(checked.team);
    if (checked.workflow) {
      checked.workflow = validateWorkflow(checked.workflow);
      if (workflowHasCheckCommand(checked.workflow)) {
        throw new Error('USER_ONLY: assistant cannot propose workflow checkCommand');
      }
    }
    const team = checked.team ?? context.currentTeam;
    const workflow = checked.workflow ?? context.currentWorkflow;
    if (team && workflow) {
      const allowFallback = Boolean(workflow?.hasStages) || (Array.isArray(workflow?.stages) && workflow.stages.length > 0);
      for (const node of workflow.nodes ?? []) {
        if (node?.type === 'role') {
          const roleName = node.config?.role;
          if (!roleName) continue;
          if (!resolveTeamMemberProfile(team, roleName, { readOnly: Boolean(node.config?.readOnly), allowFallback })) {
            throw new Error(`Proposed workflow references missing team role: ${roleName}`);
          }
        }
      }
    }
    return checked;
  }
  assistantStatus(id) {
    const run = this.store.get('runs', id);
    const context = JSON.parse(run.snapshot.item.context.text);
    if (context.assistantMeta?.kind !== 'team-studio-assistant' || !run.nodes.assistant) throw new Error('Not an assistant proposal run');
    const output = run.nodes.assistant.output;
    let proposalError = null;
    if (run.status === 'succeeded') { try { this.validateProposal(output, context); } catch (error) { proposalError = String(error.message ?? error); } }
    return { id: run.id, status: proposalError ? 'invalid_proposal' : run.status, result: output && typeof output === 'object' ? output : null, error: proposalError ?? run.error ?? null, teamDraftId: context.assistantMeta.teamDraftId, workflowDraftId: context.assistantMeta.workflowDraftId, scope: context.assistantMeta.scope ?? 'both', contextCompacted: Boolean(context.contextCompacted) };
  }
  async assistantApply(id, input = {}) {
    const status = this.assistantStatus(id);
    if (status.status !== 'succeeded' || !status.result) throw new Error('Assistant has not produced a successful proposal');
    const run = this.store.get('runs', id);
    const meta = JSON.parse(run.snapshot.item.context.text).assistantMeta;
    const scope = ['both', 'team', 'workflow'].includes(input?.scope) ? input.scope : (['both', 'team', 'workflow'].includes(meta?.scope) ? meta.scope : 'both');
    // One transaction: stale team/workflow rejects BOTH changes. This action
    // creates drafts only; publication and new capabilities remain separate.
    const result = await this.store.serialized(async () => {
      const applied = {};
      if ((scope === 'both' || scope === 'team') && status.result.team) {
        const team = validateTeamNext(status.result.team); const id = meta.teamDraftId ?? `assistant-team-${run.id}`;
        const existing = this.store.table('teamDrafts').get(id);
        applied.teamDraft = existing && existing.revision === meta.teamExpectedRevision + 1 && contentHash(existing.team) === contentHash(team)
          ? existing : await this.store.saveTeam({ id, expectedRevision: meta.teamExpectedRevision, team });
      }
      if ((scope === 'both' || scope === 'workflow') && status.result.workflow) {
        const workflow = validateWorkflow(status.result.workflow);
        if (workflowHasCheckCommand(workflow)) {
          throw new Error('USER_ONLY: assistant cannot apply workflow checkCommand');
        }
        const id = meta.workflowDraftId ?? `assistant-flow-${run.id}`;
        const existing = this.store.table('workflowDrafts').get(id);
        applied.workflowDraft = existing && existing.revision === meta.workflowExpectedRevision + 1 && contentHash(existing.workflow) === contentHash(workflow)
          ? existing : await this.store.saveWorkflow({ id, expectedRevision: meta.workflowExpectedRevision, workflow });
      }
      if (!Object.keys(applied).length) {
        throw new Error(scope !== 'both' ? 'Proposal has no draft changes for selected scope' : 'Proposal contains explanation only; no team/workflow draft to apply');
      }
      return applied;
    });
    this.emit(); return result;
  }
  async reworkItem(input = {}) {
    const existing = this.store.getItem?.(input.id) ?? this.store.table('items').get(input.id);
    const lastRunId = existing?.history?.at(-1);
    if (lastRunId && this._gitFinalizations.has(lastRunId)) {
      await this._gitFinalizations.get(lastRunId);
    }
    const lastRun = lastRunId ? (this.store.getRun?.(lastRunId) ?? this.store.table('runs').get(lastRunId)) : null;
    const updated = await this.store.serialized(async () => {
      const liveItem = this.store.getItem?.(input.id) ?? this.store.table('items').get(input.id);
      if (liveItem && !liveItem.archivedAt && !liveItem.activeRunId && liveItem.revision === input.expectedRevision && liveItem.teamRevisionId) {
        if (liveItem.originSessionId && this.store.list('items').some(other => other.id !== liveItem.id && other.originSessionId === liveItem.originSessionId && other.activeRunId)) {
          throw new Error('SESSION_HAS_ACTIVE_RUN');
        }
        const team = this.store.table('teamRevisions').get(liveItem.teamRevisionId)?.team;
        if (team && team.policy?.mode !== 'analysis' && !this._wouldWipQueue(liveItem, team, input)) {
          const activeWtPath = (liveItem.worktreeState?.worktreePath && !liveItem.worktreeState?.worktreeRemoved)
            ? liveItem.worktreeState.worktreePath
            : '';
          const targetExecCwd = !liveItem.git?.enabled ? liveItem.cwd : activeWtPath;
          if (targetExecCwd && hasActiveCwdWriteConflict({
            items: this.store.list('items'),
            getRun: id => this.store.table('runs').get(id),
            externalLocks: this.store.listExternalCwdLocks(),
            itemId: liveItem.id,
            targetCwd: targetExecCwd,
          })) {
            throw new Error('CWD_WRITE_CONFLICT: another write-capable run is already active in this folder; enable Git worktree for parallel execution');
          }
        }
      }
      return this.store.prepareReworkItem({
        id: input.id,
        expectedRevision: input.expectedRevision,
        instructions: input.instructions,
        ...(input.targetStatus ? { targetStatus: input.targetStatus } : {}),
      });
    });
    this.emit({ itemId: updated.id });
    return this.startItem({
      id: updated.id,
      expectedRevision: updated.revision,
      reworkRound: (lastRun?.reworkRound ?? 1) + 1,
      reworkFeedback: input.instructions,
      ...(input.fromStageId ? { fromStageId: input.fromStageId } : {}),
      ...(input.force === true ? { force: true } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(Array.isArray(input.activeWorkspaceIds) ? { activeWorkspaceIds: input.activeWorkspaceIds } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });
  }
  async close() {
    this.closed = true;
    if (this._archiveSweepTimer) { clearInterval(this._archiveSweepTimer); this._archiveSweepTimer = null; }
    for (const command of this.commands.values()) { command.cleanup(); command.reject(new Error('Plugin unloaded')); } this.commands.clear();
    const results = await Promise.allSettled([this.engine.close(), ...[...this.extraEngines].map(engine => engine.close()), this.driver.close(), this.sessionDriver?.close(), this.nativeDriver?.close()]);
    this.nativeBudgetOwner?.close();
    this.listeners.clear();
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (this._ownedHistoryDomain) {
      try { await this._ownedHistoryDomain.close?.(); } catch (err) { failures.push(err); }
      this._ownedHistoryDomain = null;
    }
    if (failures.length) throw new AggregateError(failures, 'Studio shutdown failed');
  }
  resolvePreferredModelRoute(models, teamRevisions = []) {
    const allRoutes = models.flatMap(p => (p.models ?? []).map(m => ({ provider: p.id, model: m.id })));
    const defaultSel = this.ctx.get?.('agentDefaultModel')?.currentSelection?.();
    if (defaultSel?.provider && defaultSel?.model && (!allRoutes.length || allRoutes.some(r => r.provider === defaultSel.provider && r.model === defaultSel.model))) {
      return { provider: defaultSel.provider, model: defaultSel.model };
    }
    const nonSmokeCoord = teamRevisions
      .filter(r => r?.draftId !== 'builtin-self-test' && !String(r?.team?.name ?? '').includes('[E5 smoke]'))
      .map(r => r?.team?.coordinator)
      .find(c => c?.provider && c?.model && c.provider !== 'deepseek-account' && (!allRoutes.length || allRoutes.some(r => r.provider === c.provider && r.model === c.model)));
    if (nonSmokeCoord) return { provider: nonSmokeCoord.provider, model: nonSmokeCoord.model };
    return pickDefaultRoute(models);
  }
  async triageTask(input = {}) {
    const title = String(input?.title ?? '').trim().slice(0, 160);
    const task = String(input?.task ?? input?.description ?? '').trim().slice(0, 16000);
    const criteria = String(input?.criteria ?? '').trim().slice(0, 4000);
    const cwd = String(input?.cwd ?? '').trim();
    if (!title && !task) throw new Error('Describe the task before running dispatcher triage');

    const teamRevisions = this.store.list('teamRevisions').filter(record => !record.archived && !record.draftId.startsWith('helper-') && record.draftId !== 'builtin-self-test');
    const workflowRevisions = this.store.list('workflowRevisions').filter(record => !record.archived && record.draftId !== 'builtin-self-test-flow' && !presetIdForDraftId(record.draftId));
    const pipelines = [
      ...BUILTIN_PIPELINES,
      ...workflowRevisions.map(rev => ({ id: rev.id, name: rev.workflow?.name ?? rev.id, description: rev.workflow?.description ?? '' })),
    ];
    const resolveRecommendedWorkflowRevisionId = (pipelineId) => {
      const pid = String(pipelineId ?? '').trim();
      if (!pid) return '';
      const builtinDraft = builtinDraftIdForPreset(pid);
      if (builtinDraft) {
        const rev = this.store.list('workflowRevisions')
          .filter(r => r.draftId === builtinDraft)
          .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
        return rev?.id ?? '';
      }
      const exact = this.store.list('workflowRevisions')
        .filter(r => r.id === pid || r.draftId === pid)
        .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
      return exact?.id ?? '';
    };
    const withRecommendedWorkflowRevision = (res) => ({
      ...res,
      recommendedWorkflowRevisionId: resolveRecommendedWorkflowRevisionId(res?.recommendedPipelineId),
    });
    const models = await this.models();
    const preferredRoute = this.resolvePreferredModelRoute(models, teamRevisions);
    let projectFiles = [];
    if (cwd) {
      try { projectFiles = (await readdir(cwd)).slice(0, 25); } catch {}
    }

    const baseline = withRecommendedWorkflowRevision(evaluateTeamsForTask({ title, task, criteria, cwd, teams: teamRevisions, pipelines, models, preferredRoute }));
    if (typeof this.ctx?.agents?.create !== 'function') return baseline;

    const allRoutes = models.flatMap(provider => (provider.models ?? []).map(model => ({ provider: provider.id, model: model.id })));
    if (!allRoutes.length) return baseline;
    const route = preferredRoute;

    // Ephemeral dispatcher session: NEVER use team-studio-* prefix so AgentDriver ignores it.
    const sessionId = `triage-${randomUUID().slice(0, 10)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Triage dispatcher timeout')), 22000);
    timer.unref?.();
    let handle = null;
    try {
      let sawBusy = false;
      let sawIdle = false;
      let resolveDone;
      const idlePromise = new Promise(resolve => { resolveDone = resolve; });
      const created = await this.ctx.agents.create({
        sessionId,
        agentOptions: { provider: route.provider, model: route.model, maxTokens: 2048 },
        meta: { cwd: cwd || this.ctx.workingDirectory?.defaultDirectory || process.cwd(), agentPreset: 'standard' },
        signal: controller.signal,
        setup: async (agentCtx, actor) => {
          await this.ctx.agentPresets?.mount?.(agentCtx, 'standard');
          try { agentCtx.tools?.restrict?.({ allow: [] }); } catch {}
          try {
            agentCtx.on?.('agent/status', ({ status }) => {
              if (status && status !== 'idle') sawBusy = true;
              if (status === 'idle' && (sawBusy || this.trace?.stateOf?.(actor.session)?.lastText || this.trace?.stateOf?.(actor.session)?.error)) {
                sawIdle = true;
                resolveDone?.();
              }
            });
          } catch {}
        },
      });
      handle = created?.agent ? created : { agent: created, dispose: async () => {} };
      const agent = handle.agent ?? created;
      const titleSvc = this.ctx.get?.('sessionTitle');
      if (typeof titleSvc?.rename === 'function') {
        await titleSvc.rename(agent.session, 'ИИ-диспетчер команд').catch(() => {});
      }

      const teamCatalogText = teamRevisions.map(rev => ({
        id: rev.id,
        name: rev.team.name,
        policyMode: rev.team.policy?.mode ?? 'analysis',
        coordinatorMode: rev.team.coordinatorMode ?? 'gatekeeper',
        coordinatorTools: rev.team.coordinator?.tools ?? [],
        roles: (rev.team.roles ?? []).map(r => ({ name: r.name, title: r.title ?? '', tools: r.tools ?? [], promptSnippet: String(r.prompt ?? '').slice(0, 140) })),
      }));
      const pipelineCatalogText = pipelines.map(p => ({ id: p.id, name: p.name, description: String(p.description ?? '').slice(0, 160) }));
      const dispatcherPrompt = [
        'Ты — Первый слой (ИИ-диспетчер) выбора команды и конвейера для задачи на канбан-доске.',
        'Твоя задача: оценить постановку, критерии и доступные опубликованные команды; решить, подходит ли существующая команда или нужно создать новую (verdict: "match" или "create_team").',
        'КРИТИЧЕСКИЕ ПРАВИЛА:',
        '1. Никогда не выбирай тестовые/smoke-шаблоны (например "[E5 smoke]", "[Self-test]", шаблоны с "facts.txt") для обычных рабочих задач.',
        '2. Если задача требует правки файлов, проверяй наличие write/edit и политики project-edit или trusted-exec; если нужны тесты/запуск команд/сервера — нужна политика trusted-exec и инструмент pwsh.',
        '3. Если подходящей команды нет, верни verdict: "create_team", перечисли missingCapabilities и предложи полный состав proposedTeam на русском (slug-имена ролей латиницей ^[a-z][a-z0-9-]{0,31}$, кроме lead).',
        '4. Ответь ТОЛЬКО валидным JSON без лишнего текста вокруг:',
        '{"verdict":"match"|"create_team","summary":"краткий вывод по-русски","recommendedTeamId":"id или null","recommendedPipelineId":"id пресета/конвейера","recommendedPolicy":"review"|"auto","suggestedCriteria":"критерии если пусто","missingCapabilities":["..."],"warnings":["..."],"proposedTeam":{"name":"...","coordinatorMode":"orchestrator"|"gatekeeper"|"none","policy":{"mode":"analysis"|"project-edit"|"trusted-exec"},"coordinator":{"title":"...","tools":["read","glob","grep"],"prompt":"..."},"roles":[{"name":"developer","title":"Разработчик","tools":["read","glob","grep","write","edit","pwsh"],"prompt":"..."}]}}',
        title ? `Заголовок задачи: ${title}` : '',
        task ? `Постановка задачи:\n${task}` : '',
        criteria ? `Критерии приёмки:\n${criteria}` : 'Критерии приёмки не заданы — предложи короткие измеримые критерии.',
        projectFiles.length ? `Файлы в корне проекта (${cwd}): ${projectFiles.join(', ')}` : '',
        `Доступные опубликованные команды:\n${JSON.stringify(teamCatalogText).slice(0, 6000)}`,
        `Доступные конвейеры этапов:\n${JSON.stringify(pipelineCatalogText).slice(0, 2000)}`,
      ].filter(Boolean).join('\n\n');

      agent.followup({ content: [{ type: 'text', text: dispatcherPrompt }], source: { kind: 'user' } });

      const deadline = Date.now() + 20000;
      let rawText = '';
      while (Date.now() < deadline && !controller.signal.aborted) {
        const state = this.trace?.stateOf?.(agent.session);
        if (state?.error) throw new Error(state.error);
        if (state?.lastText && sawIdle) { rawText = state.lastText; break; }
        if (state?.lastText && agent.status === 'idle') { rawText = state.lastText; break; }
        await Promise.race([
          idlePromise,
          new Promise(resolve => setTimeout(resolve, 90)),
        ]);
        const latest = this.trace?.stateOf?.(agent.session);
        if (latest?.lastText && (sawIdle || agent.status === 'idle')) { rawText = latest.lastText; break; }
      }
      if (!rawText) rawText = this.trace?.stateOf?.(agent.session)?.lastText ?? '';
      return rawText ? withRecommendedWorkflowRevision(normalizeAiTriageResponse(rawText, baseline, { teams: teamRevisions, pipelines, models, preferredRoute })) : baseline;
    } catch {
      return baseline;
    } finally {
      clearTimeout(timer);
      await handle?.dispose?.().catch(() => {});
    }
  }
  async triageCreateDraft(input = {}) {
    const incoming = input?.team;
    if (!incoming || typeof incoming !== 'object') throw new Error('TEAM_PROPOSAL_REQUIRED');
    const models = await this.models();
    const defaultRoute = this.resolvePreferredModelRoute(models, this.store.list('teamRevisions'));
    const availableRoutes = models.flatMap(p => (p.models ?? []).map(m => ({ provider: p.id, model: m.id })));
    const resolveMemberRoute = member => {
      const ok = member?.provider && member?.model && (!availableRoutes.length || availableRoutes.some(r => r.provider === member.provider && r.model === member.model));
      return ok ? { provider: member.provider, model: member.model } : defaultRoute;
    };
    const mode = ['analysis', 'project-edit', 'trusted-exec'].includes(incoming.policy?.mode) ? incoming.policy.mode : 'analysis';
    const cleanTools = list => [...new Set((Array.isArray(list) ? list : []).filter(t => allowedToolForPolicy(mode, t)))];
    const used = new Set();
    const roles = (Array.isArray(incoming.roles) && incoming.roles.length ? incoming.roles : [{ name: 'analyst', title: 'Аналитик', tools: ['read', 'glob', 'grep'], prompt: 'Изучи задачу и опиши решение.' }])
      .slice(0, 8)
      .map((r, idx) => ({
        name: sanitizeRoleSlug(r?.name, used, idx + 1),
        ...(r?.title ? { title: String(r.title).trim().slice(0, 80) } : {}),
        ...resolveMemberRoute(r),
        ...(r?.reasoningEffort ? { reasoningEffort: String(r.reasoningEffort).trim().slice(0, 40) } : {}),
        prompt: String(r?.prompt ?? '').trim().slice(0, 15000) || `Выполни свою часть задачи (${idx + 1}).`,
        tools: cleanTools(r?.tools),
      }));
    const coord = incoming.coordinator && typeof incoming.coordinator === 'object' ? incoming.coordinator : {};
    const team = validateTeamNext({
      name: String(incoming.name ?? 'Команда для задачи').trim().slice(0, 96) || 'Команда для задачи',
      ...(incoming.coordinatorMode && ['orchestrator', 'gatekeeper', 'none'].includes(incoming.coordinatorMode) ? { coordinatorMode: incoming.coordinatorMode } : { coordinatorMode: 'orchestrator' }),
      ...(typeof incoming.defaultPipelineId === 'string' && /^[a-zA-Z0-9:_-]+$/.test(incoming.defaultPipelineId.trim()) ? { defaultPipelineId: incoming.defaultPipelineId.trim().slice(0, 180) } : {}),
      coordinator: {
        name: 'lead',
        ...(coord.title ? { title: String(coord.title).trim().slice(0, 80) } : {}),
        ...resolveMemberRoute(coord),
        ...(coord.reasoningEffort ? { reasoningEffort: String(coord.reasoningEffort).trim().slice(0, 40) } : {}),
        prompt: String(coord.prompt ?? '').trim().slice(0, 15000) || 'Декомпозируй задачу, контролируй качество этапов и прими итоговый результат.',
        tools: cleanTools(coord.tools ?? ['read', 'glob', 'grep']),
      },
      roles,
      policy: { mode },
      limits: {
        maxSteps: Number.isSafeInteger(incoming.limits?.maxSteps) ? incoming.limits.maxSteps : 60,
        timeoutSeconds: Number.isSafeInteger(incoming.limits?.timeoutSeconds) ? incoming.limits.timeoutSeconds : 600,
        maxMessages: Number.isSafeInteger(incoming.limits?.maxMessages) ? incoming.limits.maxMessages : 24,
        maxParallel: Number.isSafeInteger(incoming.limits?.maxParallel) ? incoming.limits.maxParallel : 3,
        maxAttempts: Number.isSafeInteger(incoming.limits?.maxAttempts) ? incoming.limits.maxAttempts : 2,
        maxTokens: Number.isSafeInteger(incoming.limits?.maxTokens) ? incoming.limits.maxTokens : 8192,
        maxTotalTokens: Number.isSafeInteger(incoming.limits?.maxTotalTokens) && incoming.limits.maxTotalTokens >= 1
          ? incoming.limits.maxTotalTokens
          : 250000,
      },
    });
    const saved = await this.store.saveTeam({ expectedRevision: 0, team });
    this.emit();
    return saved;
  }
}
