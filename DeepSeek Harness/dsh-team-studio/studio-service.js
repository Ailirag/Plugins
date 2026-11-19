import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { realpath, readdir } from 'node:fs/promises';
import { NativeTeamDriver } from './native-team-driver.js';
import { createNativeBudgetOwner } from './native-budget-owner.js';
import { loadNativeBackend, NATIVE_BACKEND } from './native-backend-entry.js';
import { captureContext, capturedContext } from './contexts.js';
import { WorkflowEngine, compileWorkflowGraph } from './engine.js';
import { AgentDriver } from './agent-driver.js';
import { SessionFirstDriver, SESSION_FIRST_BACKEND, buildAdoptedStageArtifactsAndOutput } from './session-driver.js';
import { validateTeamNext, validateWorkflow, jsonClone, contentHash, recordKey, TERMINAL_RUN_STATUSES, runInputHash, hasActiveCwdWriteConflict } from './definitions.js';
import { readAllowedArtifact, exportOpenSpec, exportWorkflowOpenSpec, upstreamIds } from './artifacts.js';
import { inside } from './policy-tools.js';
import { BUILTIN_PIPELINES, builtinDraftIdForPreset, presetIdForDraftId, compileStagesToWorkflow, resolveTeamMemberProfile } from './pipeline-recipes.js';
import { evaluateTeamsForTask, normalizeAiTriageResponse, pickDefaultRoute, sanitizeRoleSlug, allowedToolForPolicy } from './triage-advisor.js';
import { inspectGitRepo, ensureCardWorktree, finalizeCardWorktree, removeCardWorktree, normalizeGitConfig } from './git-worktree.js';

const terminal = status => TERMINAL_RUN_STATUSES.includes(status);
const isKanbanColStatus = status => typeof status === 'string' && status.startsWith('col:');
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
  // runId is canonical; id remains a checked compatibility alias for existing
  // tool callers. Ownership and attribution are still decided by the server.
  return { ...input, runId: checked, id: checked };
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

export class StudioService {
  constructor(ctx, { store, trace, legacy = null, nativeDriver = null, nativeDriverFactory = null, nativeStateRoot, onNativeActor = () => {}, legacyAnalysisForTests = false, sessionFirst = false, sessionDriver = null } = {}) {
    this.ctx = ctx; this.store = store; this.trace = trace; this.legacy = legacy;
    // These seams are trusted constructor code, never model/browser inputs.
    this.nativeDriver = nativeDriver; this.nativeDriverInjected = Boolean(nativeDriver || nativeDriverFactory); this.nativeDriverFactory = nativeDriverFactory; this.nativeStateRoot = nativeStateRoot; this.onNativeActor = onNativeActor; this.legacyAnalysisForTests = legacyAnalysisForTests;
    const host = ctx.root ?? ctx;
    if (!nativeHosts.has(host)) nativeHosts.set(host, { scope: null });
    this.nativeHost = nativeHosts.get(host); this.nativeAvailability = nativeDriver ? 'available' : 'unverified'; this.nativeUnavailableReason = null;
    this.listeners = new Set(); this.waiters = new Map(); this.progress = new Map(); this.commands = new Map(); this.commandDecisions = new Map(); this.children = new Map(); this.extraEngines = new Set(); this._gitFinalizations = new Map(); this.closed = false;
    this.driver = new AgentDriver(ctx, { trace, onEvent: event => this.record(event), onProgress: update => { this.progress.set(`${update.runId}/${update.nodeId}`, update); this.emit({ runId: update.runId }); }, approveCommand: request => this.requestCommand(request), artifactRead: request => readAllowedArtifact(store, request), onActor: (actor, metadata) => this.prepareNativeActor(actor, metadata) });
    this.sessionDriver = sessionDriver ?? (sessionFirst ? new SessionFirstDriver(ctx, {
      store,
      trace,
      onEvent: event => this.record(event),
      onProgress: update => { this.progress.set(`${update.runId}/${update.nodeId}`, update); this.emit({ runId: update.runId }); },
      artifactRead: request => readAllowedArtifact(store, request),
      setExternalWait: (runId, waiting) => this.engineFor(runId)?.setExternalWait?.(runId, waiting),
      onChatActivity: info => this.emit(info),
      onActivity: (runId, minRemainingMs) => this.engineFor(runId)?.touchActivity?.(runId, minRemainingMs),
    }) : null);
    this.engine = this.makeEngine();
  }
  backendMetadata() { return { ...nativeRef, availability: this.nativeAvailability, reason: this.nativeUnavailableReason, teamNodesOnly: true, directRolePath: 'native-sdk-role', budgetPolicy: 'explicit-published-maxTotalTokens', budgetOwnerMounted: Boolean(this.nativeBudgetOwner), legacyPolicyModes: ['project-edit', 'trusted-exec'] }; }
  storageEnvelope() { const storageSafety = this.store.safetyStatus?.(); return storageSafety?.quarantined ? { version: '0.2.0', readOnly: true, recoveryRequired: true, storageSafety, itemActions: {}, actions: disabledRunActions('STORE_RECOVERY_REQUIRED: trusted Host recovery required; no storage reset API'), reason: 'STORE_RECOVERY_REQUIRED: reopen storage and reconcile through trusted Host code', nativeBackend: this.backendMetadata() } : null; }
  diagnostics() { return { activeExecutions: this.driver.executions.size + (this.nativeDriver?.executions?.size ?? 0), nativeBackend: this.backendMetadata(), storageSafety: this.store.safetyStatus?.() }; }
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
    const run = this.store.get('runs', runId);
    if (sessionFirstRun(run) && this.sessionDriver) return this.sessionDriver.send(runId, content, target, attribution);
    if (!nativeRun(run)) return this.driver.send(runId, content, target, attribution);
    const directRoles = [...this.driver.executions.values()].filter(entry => entry.runId === runId && entry.node.type === 'role' && !entry.closing && !entry.finished);
    const teams = [...(this.nativeDriver?.executions?.values() ?? [])].filter(entry => entry.run.id === runId && entry.phase === 'running' && !entry.closing && !entry.resultSubmitted);
    if (directRoles.length && teams.length) throw new Error('Choose a unique active stage before sending a message');
    if (directRoles.length) return this.driver.send(runId, content, target, attribution);
    if (!this.nativeDriver) throw new Error('NATIVE_DRIVER_UNIQUE_ADMITTED_STAGE_REQUIRED');
    return this.nativeDriver.send(runId, content, target, attribution);
  }
  makeEngine() { return new WorkflowEngine({ store: this.store, executeNode: request => this.executeNode(request), maxParallel: 3, onChange: run => this.changed(run) }); }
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
        await this.store.bindItemWorktree({ itemId: run.itemId, worktreeState: mergedState }).catch(() => {});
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
    if (run.status === 'succeeded' && !run.lineage) {
      void this.finalizeRunGitIfNeeded(run);
    }
    this.emit({ runId: run.id, itemId: run.itemId, status: run.status });
    for (const notify of this.waiters.get(run.id) ?? []) notify(run);
    if (run.status === 'succeeded' && !run.lineage) {
      queueMicrotask(() => {
        try {
          if (this.closed) return;
          const item = this.store.table('items').get(run.itemId);
          if (!item || item.activeRunId || !isKanbanColStatus(item.status) || item.history.at(-1) !== run.id || !item.teamRevisionId) return;
          const cols = this.store.table('teamRevisions').get(item.teamRevisionId)?.team?.kanbanColumns ?? [];
          const idx = cols.findIndex(c => `col:${c.id}` === item.status);
          if (idx < 0 || cols[idx].autoAdvance !== true) return;
          if (!run.snapshot?.workflow?.nodes?.some(n => n.type === 'role' && n.config?.columnId === cols[idx].id)) return;
          const nextStatus = idx + 1 < cols.length ? `col:${cols[idx + 1].id}` : 'review';
          void this.operate('move_item', { id: item.id, expectedRevision: item.revision, status: nextStatus }, 'user')
            .catch(err => this.ctx.logger?.warn?.(err));
        } catch {}
      });
    }
  }
  async initialize() {
    await this.driver.initialize();
    await this.sessionDriver?.initialize?.();
    await this.engine.recover();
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
        if (type === 'driver_usage') next.budget = { modelSteps: Math.max(next.budget?.modelSteps ?? 0, fields.detail?.steps ?? 0), messages: Math.max(next.budget?.messages ?? 0, fields.detail?.messages ?? 0) };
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
      const prevRun = this.store.table('runs').get(runId);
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
    return validateWorkflow({
      name: `Канбан · ${col.title}`,
      nodes: [
        { id: 'start', type: 'start', label: 'Вход', x: 40, y: 100, config: {} },
        {
          id: col.id,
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
        { id: 'e-start', source: 'start', target: col.id, when: 'always' },
        { id: 'e-end', source: col.id, target: 'end', when: 'always' },
      ],
    });
  }
  async startItem(input, engine = this.engine, continuation = null) {
    if (input.executionBackend !== undefined || input.backend !== undefined || input.legacyAnalysisForTests !== undefined) throw new Error('BACKEND_SERVER_OWNED: callers cannot choose an execution backend');
    if (input.idempotencyKey) {
      const previous = this.store.findAdmission({ itemId: input.id, expectedRevision: input.expectedRevision, idempotencyKey: input.idempotencyKey });
      if (previous) { if (previous.status === 'queued') await engine.start(previous.id); return this.store.get('runs', previous.id); }
    }
    let item = this.store.get('items', input.id);
    if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before starting');
    const team = this.store.get('teamRevisions', item.teamRevisionId).team;
    let workflow;
    if (isKanbanColStatus(item.status)) {
      const colId = item.status.slice(4);
      const col = (team.kanbanColumns ?? []).find(c => c.id === colId);
      if (!col) throw new Error(`UNKNOWN_KANBAN_COLUMN: ${item.status}`);
      workflow = this.buildKanbanColumnWorkflow(item, team, col);
    } else if (Array.isArray(team.kanbanColumns) && team.kanbanColumns.length > 0 && ['backlog', 'ready'].includes(item.status)) {
      workflow = this.buildKanbanColumnWorkflow(item, team, team.kanbanColumns[0]);
    } else {
      workflow = item.workflowRevisionId ? this.store.get('workflowRevisions', item.workflowRevisionId).workflow : this.resolveDefaultWorkflowForTeam(team);
    }
    // Models and target directory validated BEFORE durable admission. No file
    // data is sent to a model by this validation.
    const normalized = await this.driver.normalizeTeam(team);
    const useSessionFirst = Boolean(this.sessionDriver) && !isInternalFixtureTeam(team);
    const managed = !useSessionFirst && team.policy.mode === 'analysis' && !this.legacyAnalysisForTests;
    if (managed && (!Number.isSafeInteger(team.limits.maxTotalTokens) || team.limits.maxTotalTokens < 1)) throw new Error('NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED: publish an explicit maxTotalTokens quota before native admission');
    if (managed && contentHash(normalized) !== contentHash(team)) throw new Error('NATIVE_PUBLISHED_ROUTE_DRIFT: normalized published routes changed; republish and review the team');
    if (managed) for (const node of workflow.nodes) if (node.type === 'team' && node.config.teamRevisionId) {
      const selected = this.store.get('teamRevisions', node.config.teamRevisionId).team;
      if (selected.policy.mode !== 'analysis') throw new Error('Native child team must remain analysis-only');
      if (!Number.isSafeInteger(selected.limits.maxTotalTokens) || selected.limits.maxTotalTokens < 1) throw new Error('NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED: republish the selected child team with an explicit quota');
      if (contentHash(await this.driver.normalizeTeam(selected)) !== contentHash(selected)) throw new Error('NATIVE_PUBLISHED_ROUTE_DRIFT: republish the selected child team');
    }
    let activeWorktree = null;
    if (item.git?.enabled) {
      const priorWt = item.worktreeState ?? null;
      activeWorktree = await ensureCardWorktree({
        repoRoot: item.git.repoRoot || item.cwd,
        baseRef: item.git.baseRef || '',
        branch: priorWt?.branch || item.git.branch || '',
        cardId: item.id,
        title: item.title,
        worktreeBaseDir: item.git.worktreeBaseDir || '',
        existingWorktreePath: priorWt && !priorWt.worktreeRemoved ? priorWt.worktreePath : '',
        existingBaseSha: priorWt?.baseSha || '',
      });
      item = await this.store.bindItemWorktree({ itemId: item.id, worktreeState: activeWorktree });
    }
    const contextManifest = await captureContext(this.ctx, activeWorktree ? { ...item, cwd: activeWorktree.worktreePath } : item);
    if (managed && directTeam(workflow)) await this.ensureNativeDriver(contextManifest.projectRoot);
    const snapshot = { item, team, workflow, contextManifest, ...(useSessionFirst ? { executionBackend: SESSION_FIRST_BACKEND } : managed ? { executionBackend: nativeRef } : {}) };
    const inputHash = runInputHash(snapshot);
    const run = await this.store.serialized(async () => {
      // A second network request may have captured at another millisecond or
      // after a working-copy edit. Its logical idempotency key still refers to
      // the first admitted immutable baseline, not a second execution.
      if (input.idempotencyKey) {
        const previous = this.store.findAdmission({ itemId: item.id, expectedRevision: input.expectedRevision, idempotencyKey: input.idempotencyKey });
        if (previous) return previous;
      }
      this.checkNativeFamily(snapshot);
      return this.store.admitRun({ itemId: item.id, expectedRevision: input.expectedRevision, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}), ...(activeWorktree ? { git: activeWorktree } : {}), snapshot, inputHash });
    });
    if (continuation && run.status === 'queued') {
      await this._seedContinuationNodes(run.id, continuation, engine);
    }
    if (run.status === 'queued') await engine.start(run.id);
    this.emit({ runId: run.id, itemId: item.id });
    return this.store.get('runs', run.id);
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
    if (!item?.teamRevisionId || item.status === 'done' || ['backlog', 'ready'].includes(item.status)) return null;
    const lastRunId = item.activeRunId ?? item.history?.at(-1);
    if (!lastRunId) return null;
    const lastRun = this.store.table('runs').get(lastRunId);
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
      .find(node => (node.type === 'role' || node.type === 'team') && ['cancelled', 'failed'].includes(lastRun.nodes?.[node.id]?.status));
    if (!interruptedNode) return null;
    const idx = graph.order.indexOf(interruptedNode.id);
    const nextNode = graph.order
      .slice(idx + 1)
      .map(id => graph.nodes.get(id))
      .find(node => (node.type === 'role' || node.type === 'team') && lastRun.nodes?.[node.id]?.status !== 'succeeded');
    const { roleName, roleTitle, sessionId } = this.resolveNodeSessionBinding(item, lastRun, interruptedNode, lastRun.snapshot.team);
    const chatRunning = Boolean(this.sessionDriver?.activeChatByItem?.has(item.id));
    const hasStoredChat = Boolean(sessionId && item.lastChatTurn?.sessionId === sessionId && item.lastChatTurn?.summary?.trim());
    const hasLiveChat = Boolean(!chatRunning && sessionId && this.sessionDriver?.readSessionLatestTextSync?.(sessionId));
    return {
      allowed: !chatRunning,
      reason: chatRunning ? 'CHAT_STILL_RUNNING' : null,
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
        if (continuation.adoptChatTurn) {
          const attemptId = `attempt-${randomUUID()}`;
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
    if (input.expectedRevision !== undefined && item.revision !== input.expectedRevision) {
      throw new Error('STALE_REVISION: reload before continuing this card');
    }
    const info = this.inspectContinuation(item);
    if (!info || !info.allowed) {
      throw new Error(info?.reason || 'CONTINUE_NOT_AVAILABLE: нет прерванного этапа для продолжения');
    }
    const lastRun = this.store.get('runs', info.runId);
    const adoptChatTurn = input.adoptChatTurn === true;
    let chatText = '';
    if (adoptChatTurn) {
      const liveText = info.sessionId ? await this.sessionDriver?.readSessionLatestText?.(info.sessionId) : '';
      const storedText = (info.sessionId && item.lastChatTurn?.sessionId === info.sessionId)
        ? String(item.lastChatTurn.summary ?? '').trim()
        : '';
      chatText = String(liveText || storedText || '').trim();
      if (!chatText) {
        throw new Error('В диалоге прерванного этапа ещё нет завершённого ответа модели. Дождитесь окончания ответа в чате или нажмите «Повторить этап».');
      }
    }
    if (['recovery_required', 'paused'].includes(lastRun.status) && item.activeRunId === lastRun.id) {
      this.assertLiveLineage(lastRun.id);
      capturedContext(lastRun);
      const engine = this.engineFor(lastRun.id);
      const graph = compileWorkflowGraph(lastRun.snapshot.workflow);
      const interruptedNode = graph.nodes.get(info.interruptedNodeId);
      if (adoptChatTurn && interruptedNode) {
        const prevState = lastRun.nodes[interruptedNode.id] ?? { attempt: 0 };
        const attempt = (prevState.attempt ?? 0) + 1;
        const attemptId = `attempt-${randomUUID()}`;
        const inputHash = prevState.inputHash ?? engine._inputs(lastRun, interruptedNode, graph).inputHash;
        const built = buildAdoptedStageArtifactsAndOutput({
          node: interruptedNode,
          team: lastRun.snapshot.team,
          roleName: info.role,
          roleTitle: info.interruptedLabel,
          sessionId: info.sessionId,
          attemptId,
          inputHash,
          runId: lastRun.id,
          chatText,
          adoptedFromChat: true,
        });
        await this.store.updateRun(lastRun.id, lastRun.revision, next => {
          next.nodes[interruptedNode.id] = {
            status: 'succeeded',
            attempt,
            attemptId,
            inputHash,
            output: built.output,
          };
          for (const [nid, st] of Object.entries(next.nodes)) {
            if (nid !== interruptedNode.id && (st.status === 'cancelled' || st.error?.startsWith('UNCERTAIN_EFFECT:'))) {
              st.status = 'pending';
              delete st.error;
              delete st.output;
              delete st.decision;
            }
          }
          next.events = [
            ...next.events,
            {
              type: 'chat_turn_adopted',
              nodeId: interruptedNode.id,
              at: Date.now(),
              detail: { sessionId: info.sessionId || null, role: info.role },
            },
          ].slice(-512);
          return next;
        });
        for (const art of built.artifacts) {
          await this.store.putArtifact(art);
        }
        return engine.resume(lastRun.id);
      }
      await this.store.updateRun(lastRun.id, lastRun.revision, next => {
        for (const st of Object.values(next.nodes)) {
          if (st.error?.startsWith('UNCERTAIN_EFFECT:') || ['cancelled', 'failed'].includes(st.status)) {
            st.status = 'pending';
            delete st.error;
            delete st.output;
            delete st.decision;
          }
        }
        next.events = [
          ...next.events,
          {
            type: 'reconciled',
            at: Date.now(),
            detail: { evidence: 'Продолжено пользователем из UI карточки', action: 'explicit continue acknowledgement' },
          },
        ].slice(-512);
        return next;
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
    const prepared = { ...request, inputs: enrichedInputs, ...(validateOutput ? { validateOutput } : {}), ...(teamOverride ? { teamOverride } : {}), ...(family?.rootRunId ? { budgetRootId: family.rootRunId, budgetHistory: this.store.get('runs', family.rootRunId).events, budgetState: this.store.get('runs', family.rootRunId).budget } : {}) };
    if (sessionFirstRun(run) && !isAssistant && this.sessionDriver) return this.sessionDriver.execute(prepared);
    if (node.type === 'team' && nativeRun(run)) return this.executeNative(prepared);
    return this.driver.execute(prepared);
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
    this.engineFor(runId)?.setExternalWait?.(runId, waiting);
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
    const teamRecord = item.teamRevisionId ? this.store.table('teamRevisions').get(item.teamRevisionId) : null;
    const kanbanCols = teamRecord?.team?.kanbanColumns ?? [];
    const startReason = active || (!item.teamRevisionId ? 'TEAM_REQUIRED' : null) || (item.status === 'done' ? 'ACCEPTED_ITEM: edit/reopen explicitly' : null) || (item.history.length >= 128 ? 'WorkItem run-history capacity exceeded' : null) || caughtReason(() => {
      const team = this.store.get('teamRevisions', item.teamRevisionId).team;
      if (isKanbanColStatus(item.status)) {
        const col = kanbanCols.find(c => `col:${c.id}` === item.status);
        if (!col) throw new Error(`UNKNOWN_KANBAN_COLUMN: ${item.status}`);
        if (!resolveTeamMemberProfile(team, col.role, { readOnly: Boolean(col.readOnly), allowFallback: true })) {
          throw new Error('Workflow requires unavailable role');
        }
      } else if (kanbanCols.length > 0 && ['backlog', 'ready'].includes(item.status)) {
        const firstCol = kanbanCols[0];
        if (!resolveTeamMemberProfile(team, firstCol.role, { readOnly: Boolean(firstCol.readOnly), allowFallback: true })) {
          throw new Error('Workflow requires unavailable role');
        }
      } else {
        const workflow = item.workflowRevisionId ? this.store.get('workflowRevisions', item.workflowRevisionId).workflow : this.resolveDefaultWorkflowForTeam(team);
        const allowFallback = Array.isArray(workflow?.stages) && workflow.stages.length > 0;
        for (const node of workflow.nodes) {
          if (node.type === 'role' && !resolveTeamMemberProfile(team, node.config.role, { readOnly: Boolean(node.config.readOnly), allowFallback })) {
            throw new Error('Workflow requires unavailable role');
          }
        }
      }
      if (item.originSessionId && this.store.list('items').some(other => other.id !== item.id && other.originSessionId === item.originSessionId && other.activeRunId)) throw new Error('SESSION_HAS_ACTIVE_RUN');
      if (team.policy.mode !== 'analysis' && !item.git?.enabled && hasActiveCwdWriteConflict({
        items: this.store.list('items'),
        getRun: id => this.store.table('runs').get(id),
        itemId: item.id,
        targetCwd: item.cwd,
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
    const acceptReason = active || ((item.status !== 'review' && !isKanbanColStatus(item.status)) || !runId ? 'ACCEPTANCE_REQUIRES_CURRENT_SUCCESSFUL_RUN' : null) || caughtReason(() => {
      const run = this.store.get('runs', runId);
      if (run.status !== 'succeeded' || !Object.hasOwn(run, 'result') || Object.values(run.nodes).some(node => !['succeeded', 'skipped'].includes(node.status)) || !run.snapshot.workflow.nodes.some(node => node.type === 'end' && run.nodes[node.id]?.status === 'succeeded') || run.snapshot.workflow.nodes.some(node => node.type === 'end' && node.config.verdict === 'failed' && run.nodes[node.id]?.status === 'succeeded')) throw new Error('ACCEPTANCE_REQUIRES_CURRENT_SUCCESSFUL_RUN');
      const fields = ['title', 'description', 'criteria', 'cwd', 'teamRevisionId', 'workflowRevisionId', 'originSessionId', 'context', 'priority', 'git'];
      const payload = value => Object.fromEntries(fields.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
      if (run.itemId !== item.id || contentHash(payload(item)) !== contentHash(payload(run.snapshot.item))) throw new Error('ACCEPTANCE_EVIDENCE_STALE_OR_UNRELATED');
    });
    const reworkReason = active || (!item.teamRevisionId ? 'TEAM_REQUIRED' : (!['review', 'blocked', 'done'].includes(item.status) && !isKanbanColStatus(item.status)) ? 'REWORK_REQUIRES_REVIEW_OR_BLOCKED' : null);
    const allowedMoveTargets = active
      ? []
      : (item.teamRevisionId
          ? [
              'backlog',
              'ready',
              ...kanbanCols.map(c => `col:${c.id}`),
              ...(isKanbanColStatus(item.status) && !acceptReason ? ['review'] : []),
              'blocked',
            ]
          : ['backlog', 'blocked']);
    let nextColumn = null;
    if (!active && isKanbanColStatus(item.status) && !acceptReason) {
      const idx = kanbanCols.findIndex(c => `col:${c.id}` === item.status);
      if (idx >= 0 && idx + 1 < kanbanCols.length) {
        const nextCol = kanbanCols[idx + 1];
        nextColumn = { status: `col:${nextCol.id}`, title: nextCol.title, role: nextCol.role };
      } else if (idx >= 0) {
        nextColumn = { status: 'review', title: null, role: null };
      }
    }
    const continueStage = this.inspectContinuation(item);
    return { ...binding, move: actionHint(active, { ...binding, targets: allowedMoveTargets }), edit: actionHint(active, binding),
      start: actionHint(startReason, { ...binding, validation: 'admission-rechecks-models-context-and-current-state' }), accept: actionHint(acceptReason, { ...binding, userOnly: true, ...(runId ? { runId } : {}) }),
      rework: actionHint(reworkReason, { ...binding, userOnly: true }),
      ...(continueStage ? { continueStage } : {}),
      ...(nextColumn ? { nextColumn } : {}) };
  }
  runActions(run) {
    const binding = { id: run.id, runId: run.id, expectedRevision: run.revision };
    const engine = this.engineFor(run.id); const context = engine.contexts.get(run.id);
    const lineageReason = caughtReason(() => this.assertLiveLineage(run.id));
    const draining = context?.active.size > 0;
    const uncertain = Object.values(run.nodes).some(state => state.error?.startsWith('UNCERTAIN_EFFECT:'));
    const resumable = ['paused', 'recovery_required'].includes(run.status);
    const contextReason = caughtReason(() => capturedContext(run));
    const resumeReason = lineageReason || (!resumable ? 'RUN_NOT_RESUMABLE' : null) || (draining ? 'EXECUTIONS_STILL_DRAINING' : null) || (uncertain ? 'RECOVERY_RECONCILIATION_REQUIRED' : null) || contextReason || (engine.closed ? 'ENGINE_CLOSED' : null);
    const decisions = run.snapshot.workflow.nodes.filter(node => node.type === 'approval' || run.nodes[node.id]?.waitingInput?.kind === 'team-plan').map(node => {
      const state = run.nodes[node.id]; const waiting = state?.waitingInput; const native = waiting?.kind === 'team-plan';
      const handle = context?.active.get(node.id);
      const reason = lineageReason || (!['running', 'waiting_input'].includes(run.status) || state?.status !== 'waiting_input' || context?.intent !== 'active' ? 'APPROVAL_NOT_WAITING' : null) || (native && (!handle || !engine._matches(context, handle, run) || handle.waiter?.status !== 'waiting' || contentHash(handle.waiter.waitingInput) !== contentHash(waiting)) ? 'APPROVAL_NOT_WAITING' : null) || (native && (waiting.needsNewReview === true || typeof waiting.planHash !== 'string' || !Number.isSafeInteger(waiting.planRevision)) ? 'PLAN_REVIEW_REQUIRED' : null) || caughtReason(() => { if (!context?.graph || engine._inputs(run, node, context.graph).inputHash !== state?.inputHash) throw new Error('STALE_APPROVAL'); });
      return actionHint(reason, { ...binding, userOnly: true, nodeId: node.id, attemptId: state?.attemptId, inputHash: state?.inputHash, ...(native ? { planHash: waiting.planHash, planRevision: waiting.planRevision, needsNewReview: waiting.needsNewReview === true } : {}) });
    });
    return { pause: actionHint(!['queued', 'running', 'waiting_input'].includes(run.status) ? 'RUN_NOT_PAUSABLE' : null, binding), stop: actionHint(terminal(run.status) || run.status === 'stopping' ? 'RUN_NOT_STOPPABLE' : null, binding),
      resume: actionHint(resumeReason, binding), reconcile: actionHint(lineageReason || (!resumable ? 'RUN_NOT_RESUMABLE' : null) || (draining ? 'EXECUTIONS_STILL_DRAINING' : null), { ...binding, userOnly: true, modes: ['retry', 'abandon'], evidenceRequired: true, retryReason: contextReason }),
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
    await this.store.updateRun(current.id, current.revision, next => {
      for (const state of Object.values(next.nodes)) if (state.error?.startsWith('UNCERTAIN_EFFECT:')) { state.status = 'pending'; delete state.error; }
      next.events = [...next.events, { type: 'reconciled', at: Date.now(), detail: { evidence: input.evidence.slice(0, 4000), action: 'explicit retry acknowledgement' } }].slice(-512);
      return next;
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
    const checkProject = async cwd => {
      const root = await this.ctx.workingDirectory.ensure(caller);
      const fs = this.ctx.get('fs'); if (!fs) throw new Error('Filesystem capability unavailable');
      const rootTarget = await fs.resolve(root); const target = await fs.resolve(cwd, { cwd: root });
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
      for (const name of requested) if (!this.ctx.tools.executable(name, caller)) throw new Error(`Delegation cannot add the unavailable initiating capability: ${name}`);
    };
    if (action === 'catalog' && !input.clientOnly) {
      const value = await this.operate(action, input, 'agent');
      const items = value.items.filter(item => item.originSessionId === caller.id);
      const ids = new Set(items.map(item => item.id));
      const runs = value.runs.filter(run => ids.has(run.itemId));
      const runIds = new Set(runs.map(run => run.id));
      const { workspaces: _ws, directoryPickerKind: _dp, ...agentSafe } = value;
      return { ...agentSafe, items, itemActions: Object.fromEntries(Object.entries(value.itemActions ?? {}).filter(([id]) => ids.has(id))), runs, pendingCommandRunIds: (value.pendingCommandRunIds ?? []).filter(id => runIds.has(id)) };
    }
    if (action === 'save_item') {
      if (input.id) ownItem(input.id);
      if (input.item?.originSessionId && input.item.originSessionId !== caller.id) throw new Error('Cannot assign another chat identity');
      const cwd = await checkProject(input.item.cwd);
      return this.operate(action, { ...input, item: { ...input.item, cwd, originSessionId: caller.id } }, 'agent');
    }
    if (['start_item', 'move_item'].includes(action)) {
      const item = ownItem(input.id);
      if (action === 'start_item') {
        if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before starting');
        const team = this.store.get('teamRevisions', item.teamRevisionId).team;
        if (team.policy.mode !== 'analysis') throw new Error('USER_START_REQUIRED: start write/process-capable work from the chat control or board');
        await checkAdmission(team, item.workflowRevisionId ? this.store.get('workflowRevisions', item.workflowRevisionId).workflow : basicWorkflow(), item);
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
      const cwd = input.cwd ?? await this.ctx.workingDirectory.ensure(caller); await checkProject(cwd);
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
    const userOnly = ['publish', 'publish_workflow', 'decide', 'approve_command', 'accept_item', 'rework_item', 'continue_item', 'export_openspec', 'assistant_apply', 'assistant_start', 'reconcile_run', 'triage_task', 'triage_create_draft', 'git_cleanup_worktree'];
    if (userOnly.includes(action) && actor !== 'user') throw new Error('USER_ONLY: use the authenticated Team studio interface');
    if (action === 'send_run_message') input = canonicalRunMessage(input);
    const envelope = this.storageEnvelope();
    if (envelope) {
      if (action === 'run_status') return envelope;
      if (action === 'catalog') return { ...envelope, teams: [], drafts: [], teamRevisions: [], workflows: [], workflowRevisions: [], items: [], runs: [], models: [], limitations: [envelope.reason] };
      throw new Error('STORE_RECOVERY_REQUIRED: no writes or execution until trusted storage reconciliation');
    }
    if (['pause_run', 'stop_run'].includes(action) && input.expectedRevision !== undefined) {
      const liveRun = this.store.get('runs', input.id);
      if (!isPauseStopRevisionFresh(liveRun, input.expectedRevision)) {
        throw new Error('STALE_REVISION: review current run controls again');
      }
    }
    switch (action) {
      case 'catalog': if (input.clientOnly === true) {
        const modules = this.ctx.get('clientModules'); const entry = modules?.graph().entries.find(item => item.id === '@local/dsh-team-studio');
        if (!entry) return { version: '0.2.0', available: false };
        const response = await modules.fetchBundle(new Request(new URL(entry.url, this.ctx.webServer.getOrigin()))); const source = await response.text();
        return { version: '0.2.0', available: true, rev: entry.rev, url: entry.url, status: response.status, buildId: source.includes('team-studio-next-1') ? 'team-studio-next-1' : 'unknown', localeCleanup: source.includes('ctx.effect(() => ctx.locale.register'), helperRevisionBinding: source.includes('expectedTeamRevision'), helperUnsavedGuard: source.includes('saveBeforeHelper'), durableDeliveryBadges: source.includes('deliveryAccepted') && source.includes('entry.messageId'), durableEffectBadges: source.includes('effectEvidence') && source.includes('effect.requestHash'), bytes: Buffer.byteLength(source) };
      } return { version: '0.2.0', nativeBackend: this.backendMetadata(), legacyReason: 'Project-edit/trusted-exec and existing unpinned runs use the legacy driver; direct role nodes use the native SDK role path.', teams: this.store.list('teamDrafts').filter(record => !record.id.startsWith('helper-') && record.id !== 'builtin-self-test'), drafts: this.store.list('teamDrafts').filter(record => !record.id.startsWith('helper-') && record.id !== 'builtin-self-test'), teamRevisions: this.store.list('teamRevisions').filter(record => !record.draftId.startsWith('helper-') && record.draftId !== 'builtin-self-test'), workflows: this.store.list('workflowDrafts').filter(record => record.id !== 'builtin-self-test-flow'), workflowRevisions: this.store.list('workflowRevisions').filter(record => record.draftId !== 'builtin-self-test-flow'), items: this.store.list('items'), itemActions: Object.fromEntries(this.store.list('items').map(item => [item.id, this.itemActions(item)])), runs: this.store.list('runs').sort((a, b) => b.createdAt - a.createdAt).slice(0, 80), pendingCommandRunIds: [...new Set([...this.commands.values()].map(command => command.runId))], waitingChatByItem: this.sessionDriver?.waitingByItemSnapshot?.() ?? {}, activeChatByItem: this.sessionDriver?.activeChatSnapshot?.() ?? {}, workspaces: this.listWorkspaces(), directoryPickerKind: this.directoryPickerKind(), models: await this.models(), limitations: ['Local single-owner Host', 'Project path controls are not an OS sandbox', 'Trusted commands require explicit approval', 'OpenSpec export does not run CLI validation', 'Manual recovery after restart'] };
      case 'save_draft': { const result = await this.store.saveTeam(input); this.emit(); return result; }
      case 'publish': { const draft = this.store.get('teamDrafts', input.id); const normalized = await this.driver.normalizeTeam(draft.team); const result = await this.store.publishTeam(input, normalized); this.emit(); return result; }
      case 'save_workflow': { const result = await this.store.saveWorkflow(input); this.emit(); return result; }
      case 'publish_workflow': { const result = await this.store.publishWorkflow(input); this.emit(); return result; }
      case 'validate_workflow': return { valid: true, workflow: validateWorkflow(input.workflow) };
      case 'save_item': {
        if (!path.isAbsolute(input.item?.cwd ?? '')) throw new Error('Choose an absolute project directory');
        const cleanItem = { ...input.item };
        if (input.item?.git !== undefined) {
          const normalizedGit = normalizeGitConfig(input.item.git, input.item.cwd);
          if (normalizedGit) cleanItem.git = normalizedGit;
          else delete cleanItem.git;
        }
        const result = await this.store.saveItem({ ...input, item: cleanItem });
        if (actor === 'user') {
          const wsRoot = result.git?.repoRoot || result.cwd;
          try { await this.ctx.get?.('workspaceRegistry')?.create?.(wsRoot, path.basename(wsRoot) || 'project'); } catch {}
        }
        this.emit({ itemId: result.id });
        return result;
      }
      case 'move_item': {
        const result = await this.store.moveItem(input);
        if (isKanbanColStatus(result.status) && result.teamRevisionId && input.skipAutoStart !== true) {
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
      case 'start_item': return this.startItem(input);
      case 'continue_item': return this.continueItem(input);
      case 'run_status': return this.status(input.id, input);
      case 'pause_run': return this.engineFor(input.id).pause(input.id);
      case 'resume_run': {
        this.assertLiveLineage(input.id);
        const run = this.store.get('runs', input.id);
        capturedContext(run);
        if (input.expectedRevision !== undefined && run.revision !== input.expectedRevision) throw new Error('STALE_REVISION');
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
            const cancelled = await this.store.finishRun(latest.id, 'cancelled', undefined, 'Запуск остановлен пользователем из режима восстановления.');
            this.changed(cancelled);
            return cancelled;
          }
        }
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
              cardId: result.id,
              title: result.title,
              autoCommit: result.git.autoCommit !== false,
            });
            const mergedWt = finalized ? { ...wt, ...finalized } : wt;
            const cleanup = await removeCardWorktree({ repoRoot: mergedWt.repoRoot, worktreePath: mergedWt.worktreePath, force: false });
            const nextWt = { ...mergedWt, worktreeRemoved: Boolean(cleanup.removed) };
            result = await this.store.bindItemWorktree({ itemId: result.id, worktreeState: nextWt });
            if (lastRunId) await this.store.setRunGitState({ runId: lastRunId, gitState: nextWt }).catch(() => {});
          } catch (err) {
            this.ctx.logger?.warn?.(err);
          }
        }
        try { await this.sessionDriver?.archiveItemSessions?.(result); } catch {}
        this.emit({ itemId: result.id });
        return result;
      }
      case 'git_inspect': return inspectGitRepo(input?.repoRoot || input?.cwd || '');
      case 'git_cleanup_worktree': {
        if (input?.itemId) {
          const item = this.store.get('items', input.itemId);
          if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: finish or stop the active run before removing its worktree');
          const wt = item.worktreeState;
          if (!wt?.repoRoot || !wt?.worktreePath) return { removed: false, reason: 'NO_WORKTREE' };
          const cleanup = await removeCardWorktree({ repoRoot: wt.repoRoot, worktreePath: wt.worktreePath, force: input.force === true });
          if (cleanup.removed) {
            const nextWt = { ...wt, worktreeRemoved: true };
            await this.store.bindItemWorktree({ itemId: item.id, worktreeState: nextWt });
            const lastRunId = item.history.at(-1);
            if (lastRunId) await this.store.setRunGitState({ runId: lastRunId, gitState: nextWt }).catch(() => {});
            this.emit({ itemId: item.id });
          }
          return cleanup;
        }
        return removeCardWorktree({ repoRoot: input?.repoRoot, worktreePath: input?.worktreePath, force: input?.force === true });
      }
      case 'rework_item': return this.reworkItem(input);
      case 'artifacts': return this.store.listArtifacts(input.runId);
      case 'artifact_get': return this.store.getArtifact(input.id);
      case 'export_openspec': return exportOpenSpec(this.ctx, this.store, input);
      case 'send_run_message': return this.sendRunMessage(input.runId, input.content, input.target ?? 'lead');
      case 'self_test': return this.selfTest(input);
      case 'assistant_start': return this.assistantStart(input);
      case 'assistant_status': return this.assistantStatus(input.id);
      case 'assistant_apply': return this.assistantApply(input.id);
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
    const meta = { kind: 'team-studio-assistant', teamDraftId: selectedTeam?.id ?? null, teamExpectedRevision: selectedTeam?.revision ?? 0, workflowDraftId: selectedWorkflow?.id ?? null, workflowExpectedRevision: selectedWorkflow?.revision ?? 0 };
    const context = JSON.stringify({ assistantMeta: meta, currentTeam: selectedTeam?.team ?? null, currentWorkflow: selectedWorkflow?.workflow ?? null, availableModels: catalogs.flatMap(provider => provider.models.map(model => ({ provider: provider.id, model: model.id, reasoning: model.reasoning }))) });
    if (context.length > 24000) throw new Error('Selected definitions exceed the assistant context cap; work on a smaller draft');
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
    return { id: run.id, status: this.store.get('runs', run.id).status, result: null };
  }
  validateProposal(output, context) {
    const checked = jsonClone(output);
    if (!checked.team && !checked.workflow) throw new Error('Propose at least a complete team or workflow definition');
    if (checked.team) checked.team = validateTeamNext(checked.team);
    if (checked.workflow) checked.workflow = validateWorkflow(checked.workflow);
    const team = checked.team ?? context.currentTeam;
    const workflow = checked.workflow ?? context.currentWorkflow;
    if (team && workflow) {
      const allowFallback = Array.isArray(workflow?.stages) && workflow.stages.length > 0;
      for (const node of workflow.nodes) {
        if (node.type === 'role' && !resolveTeamMemberProfile(team, node.config.role, { readOnly: Boolean(node.config.readOnly), allowFallback })) {
          throw new Error(`Proposed workflow references missing team role: ${node.config.role}`);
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
    return { id: run.id, status: proposalError ? 'invalid_proposal' : run.status, result: output && typeof output === 'object' ? output : null, error: proposalError ?? run.error ?? null, teamDraftId: context.assistantMeta.teamDraftId, workflowDraftId: context.assistantMeta.workflowDraftId };
  }
  async assistantApply(id) {
    const status = this.assistantStatus(id);
    if (status.status !== 'succeeded' || !status.result) throw new Error('Assistant has not produced a successful proposal');
    const run = this.store.get('runs', id);
    const meta = JSON.parse(run.snapshot.item.context.text).assistantMeta;
    // One transaction: stale team/workflow rejects BOTH changes. This action
    // creates drafts only; publication and new capabilities remain separate.
    const result = await this.store.serialized(async () => {
      const applied = {};
      if (status.result.team) {
        const team = validateTeamNext(status.result.team); const id = meta.teamDraftId ?? `assistant-team-${run.id}`;
        const existing = this.store.table('teamDrafts').get(id);
        applied.teamDraft = existing && existing.revision === meta.teamExpectedRevision + 1 && contentHash(existing.team) === contentHash(team)
          ? existing : await this.store.saveTeam({ id, expectedRevision: meta.teamExpectedRevision, team });
      }
      if (status.result.workflow) {
        const workflow = validateWorkflow(status.result.workflow); const id = meta.workflowDraftId ?? `assistant-flow-${run.id}`;
        const existing = this.store.table('workflowDrafts').get(id);
        applied.workflowDraft = existing && existing.revision === meta.workflowExpectedRevision + 1 && contentHash(existing.workflow) === contentHash(workflow)
          ? existing : await this.store.saveWorkflow({ id, expectedRevision: meta.workflowExpectedRevision, workflow });
      }
      if (!Object.keys(applied).length) throw new Error('Proposal contains explanation only; no team/workflow draft to apply');
      return applied;
    });
    this.emit(); return result;
  }
  async reworkItem(input = {}) {
    const updated = await this.store.prepareReworkItem({
      id: input.id,
      expectedRevision: input.expectedRevision,
      instructions: input.instructions,
      ...(input.targetStatus ? { targetStatus: input.targetStatus } : {}),
    });
    this.emit({ itemId: updated.id });
    return this.startItem({
      id: updated.id,
      expectedRevision: updated.revision,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });
  }
  async close() {
    this.closed = true;
    for (const command of this.commands.values()) { command.cleanup(); command.reject(new Error('Plugin unloaded')); } this.commands.clear();
    const results = await Promise.allSettled([this.engine.close(), ...[...this.extraEngines].map(engine => engine.close()), this.driver.close(), this.sessionDriver?.close(), this.nativeDriver?.close()]);
    this.nativeBudgetOwner?.close();
    this.listeners.clear();
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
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

    const teamRevisions = this.store.list('teamRevisions').filter(record => !record.draftId.startsWith('helper-') && record.draftId !== 'builtin-self-test');
    const workflowRevisions = this.store.list('workflowRevisions').filter(record => record.draftId !== 'builtin-self-test-flow' && !presetIdForDraftId(record.draftId));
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
