import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import {
  TABLE_NAMES, tableSchemas, idSchema, teamSchema, workflowSchema, itemSchema, itemPayloadSchema, runSchema, lineageSchema,
  ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES, MAX_AGGREGATE_BYTES, MAX_ARTIFACT_BYTES, runSnapshotSchema, worktreeStateSchema,
  validateTeamNext, validateWorkflow, validateItem, validateArtifact, nativeAdmissionRequestSchema,
  jsonClone, contentHash, stableStringify, recordKey, revisionKey, runInputHash, deliveryIdentity, effectIdentity,
  hasActiveCwdWriteConflict,
} from './definitions.js';
import { resolveTeamMemberProfile } from './pipeline-recipes.js';

export { validateTeamNext, validateWorkflow } from './definitions.js';
const copy = value => value === undefined ? undefined : jsonClone(value, MAX_AGGREGATE_BYTES);
const now = () => Date.now();
const activeStatus = status => ACTIVE_RUN_STATUSES.includes(status);
const terminalStatus = status => TERMINAL_RUN_STATUSES.includes(status);
const policyRank = Object.freeze({ analysis: 0, 'project-edit': 1, 'trusted-exec': 2 });
export const TABLE_LIMITS = Object.freeze({ teamDrafts: 128, teamRevisions: 256, workflowDrafts: 128, workflowRevisions: 256, items: 256, runs: 256, artifacts: 512 });
const entrySchemas = Object.fromEntries(TABLE_NAMES.map(name => [name, z.record(idSchema, tableSchemas[name]).refine(value => Object.keys(value).length <= TABLE_LIMITS[name], `${name} capacity exceeded`)]));
const idempotencySchema = z.object({ key: idSchema, itemId: idSchema, requestHash: z.string().regex(/^[a-f0-9]{64}$/), runId: idSchema }).strict();
export const aggregateSchema = z.object({
  version: z.literal(1), revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  tables: z.object(entrySchemas).strict(),
  admissions: z.record(idSchema, idempotencySchema).refine(value => Object.keys(value).length <= 512, 'Admission idempotency capacity exceeded'),
}).strict().superRefine((state, ctx) => {
  const fail = message => ctx.addIssue({ code: 'custom', message });
  if (Buffer.byteLength(JSON.stringify(state), 'utf8') > MAX_AGGREGATE_BYTES) fail('Studio aggregate exceeds 8 MiB');
  for (const name of TABLE_NAMES) for (const [key, record] of Object.entries(state.tables[name])) {
    if (record.id !== key) fail(`Mismatched physical key in ${name}`);
    if ((name === 'teamRevisions' || name === 'workflowRevisions') && revisionKey(record.draftId, record.revision) !== key) fail('Published revision id must equal draftId-rN');
    if (name === 'artifacts' && contentHash(record.content) !== record.contentHash) fail('Artifact hash mismatch');
  }
  const sessions = new Set(); const ownedRuns = new Set();
  for (const item of Object.values(state.tables.items)) {
    if (item.teamRevisionId === null) {
      if (!['backlog', 'blocked'].includes(item.status) || item.activeRunId !== null) fail('Unassigned WorkItem must stay in backlog or blocked without an active run');
    } else if (!state.tables.teamRevisions[item.teamRevisionId]) {
      fail('WorkItem references missing published team');
    }
    if (item.pendingTeamDraftId && !state.tables.teamDrafts[item.pendingTeamDraftId]) fail('WorkItem references missing pending team draft');
    if (item.workflowRevisionId && !state.tables.workflowRevisions[item.workflowRevisionId]) fail('WorkItem references missing published workflow');
    if (item.activeRunId) {
      const run = state.tables.runs[item.activeRunId];
      if (!run || run.itemId !== item.id || item.history.at(-1) !== run.id) fail('Active run ownership mismatch');
      if (ownedRuns.has(item.activeRunId)) fail('Run has multiple owners');
      ownedRuns.add(item.activeRunId);
      if (item.originSessionId) {
        if (sessions.has(item.originSessionId)) fail('Origin session already owns an active run');
        sessions.add(item.originSessionId);
      }
    }
    for (const id of item.history) if (!state.tables.runs[id] || state.tables.runs[id].itemId !== item.id) fail('WorkItem history references unrelated/missing run');
  }
  for (const run of Object.values(state.tables.runs)) {
    const item = state.tables.items[run.itemId];
    if (!item || !item.history.includes(run.id)) fail('Run has no matching WorkItem history');
    if (run.snapshot.item.id !== run.itemId) fail('Run snapshot belongs to a different WorkItem');
    const nodeIds = new Set(run.snapshot.workflow.nodes.map(node => node.id));
    if (Object.keys(run.nodes).length !== nodeIds.size || Object.keys(run.nodes).some(id => !nodeIds.has(id))) fail('Run node states must exactly match workflow nodes');
    if (activeStatus(run.status) && item?.activeRunId !== run.id) fail('Nonterminal run lost its owning WorkItem');
    if (run.lineage) {
      const parent = state.tables.runs[run.lineage.parentRunId];
      const root = state.tables.runs[run.lineage.rootRunId];
      if (!parent || !root || parent.id === run.id || root.id === run.id || root.lineage) fail('LINEAGE_REFERENCE_INVALID');
      if (parent) {
        const expectedRoot = parent.lineage?.rootRunId ?? parent.id;
        const expectedDepth = (parent.lineage?.depth ?? 0) + 1;
        if (run.lineage.rootRunId !== expectedRoot || run.lineage.depth !== expectedDepth) fail('LINEAGE_ROOT_OR_DEPTH_MISMATCH');
        if (!parent.nodes[run.lineage.parentNodeId]) fail('LINEAGE_PARENT_NODE_MISSING');
        if (policyRank[run.snapshot.team.policy.mode] > policyRank[parent.snapshot.team.policy.mode]) fail('LINEAGE_POLICY_ESCALATION');
      }
      // Historical linkage survives parent cancel/retry: exact live attempt/hash
      // is checked only on admission/resume, not against mutable current state.
    }
  }
  for (const [key, admission] of Object.entries(state.admissions)) {
    if (key !== contentHash(admission.key)) fail('Invalid idempotency index key');
    if (state.tables.runs[admission.runId]?.itemId !== admission.itemId) fail('Admission references missing/unrelated run');
  }
  for (const artifact of Object.values(state.tables.artifacts)) {
    const run = state.tables.runs[artifact.runId];
    if (!run || !run.nodes[artifact.nodeId]) fail('Artifact references missing run/node');
  }
});
export const initialState = () => ({ version: 1, revision: 0, tables: Object.fromEntries(TABLE_NAMES.map(name => [name, {}])), admissions: {} });
export const domainSpec = Object.freeze({ name: 'team_studio_next', version: 1, layout: 'single', global: { schema: aggregateSchema, initial: initialState() }, tables: {} });
const coordination = new WeakMap();
const isKanbanColStatus = status => typeof status === 'string' && status.startsWith('col:');
const itemFields = ['title', 'description', 'criteria', 'cwd', 'teamRevisionId', 'workflowRevisionId', 'originSessionId', 'context', 'priority', 'git'];
const itemPayload = item => Object.fromEntries(itemFields.filter(key => item[key] !== undefined).map(key => [key, item[key]]));
const same = (left, right) => stableStringify(left) === stableStringify(right);
function cas(record, expected) {
  if (!Number.isSafeInteger(expected) || expected < 0 || (record?.revision ?? 0) !== expected) throw new Error('STALE_REVISION: reload before changing this record');
}
function present(state, table, id) {
  const record = state.tables[table][recordKey(id)];
  if (!record) throw new Error(`${table}: not found: ${id}`);
  return record;
}
function successfulEvidence(run) {
  if (run.status !== 'succeeded') throw new Error('Successful run evidence required');
  if (!Object.prototype.hasOwnProperty.call(run, 'result')) throw new Error('Successful run needs a persisted result');
  const entries = Object.values(run.nodes);
  if (entries.some(node => !['succeeded', 'skipped'].includes(node.status))) throw new Error('Successful run contains unfinished/failed attempts');
  if (!run.snapshot.workflow.nodes.some(node => node.type === 'end' && run.nodes[node.id]?.status === 'succeeded')) throw new Error('Successful end-node evidence required');
  if (run.snapshot.workflow.nodes.some(node => node.type === 'end' && node.config.verdict === 'failed' && run.nodes[node.id]?.status === 'succeeded')) throw new Error('Failed end verdict cannot count as successful evidence');
}
function compatible(team, workflow) {
  const allowFallback = Array.isArray(workflow?.stages) && workflow.stages.length > 0;
  for (const node of workflow.nodes) {
    if (node.type !== 'role') continue;
    if (!resolveTeamMemberProfile(team, node.config.role, { readOnly: Boolean(node.config.readOnly), allowFallback })) {
      throw new Error(`Workflow requires unavailable role: ${node.config.role}`);
    }
  }
}
function bindWaitingItems(state, draftId, revisionRecord) {
  for (const item of Object.values(state.tables.items)) {
    if (item.activeRunId || item.status !== 'backlog' || item.teamRevisionId !== null || item.pendingTeamDraftId !== draftId) continue;
    if (item.workflowRevisionId) {
      try {
        compatible(revisionRecord.team, present(state, 'workflowRevisions', item.workflowRevisionId).workflow);
      } catch {
        continue;
      }
    }
    const nextItem = { ...item, teamRevisionId: revisionRecord.id, revision: item.revision + 1, updatedAt: now() };
    delete nextItem.pendingTeamDraftId;
    state.tables.items[item.id] = nextItem;
  }
}

/**
 * One schema-validated global commit is the transaction boundary. Multiple store
 * instances over the exact same Domain share the serialization/admission owner.
 * Domain is owned and closed by the Host; this class never edits legacy data.
 */
export class StudioStore {
  constructor(domain) {
    if (!domain?.global?.get || !domain?.global?.set) throw new Error('StudioStore requires a global storage domain');
    this.domain = domain;
    let shared = coordination.get(domain);
    if (!shared) {
      shared = { state: aggregateSchema.parse(copy(domain.global.get())), tail: Promise.resolve(), context: new AsyncLocalStorage(), quarantined: false };
      coordination.set(domain, shared);
    }
    this.shared = shared;
  }
  /** Read-only safety diagnostic, NOT an authoritative data snapshot.
   * The global aggregate commit may have succeeded after its ACK was lost. A
   * run-only write fence cannot be safe: any write from the stale shared cache
   * could replace the whole aggregate and erase another run's consumed grant.
   * All old instances over this Domain therefore remain quarantined permanently.
   * Recovery requires trusted Host ownership: revoke every scope, close/drain the
   * engine and native actors, close/reopen storage (or restart the Host), then
   * construct a Store over a fresh provider whose get() reads authoritative
   * persisted data, schema-validate it, and reconcile active runs BEFORE execution.
   * A new wrapper returning stale cached data is NOT a storage reopen. There is
   * intentionally no JSON flag, button callback or method that clears this fence.
   */
  safetyStatus() {
    const quarantined = this.shared.quarantined;
    return Object.freeze({ quarantined, cachedRevision: this.shared.state.revision,
      recovery: quarantined ? 'reopen-storage-and-reconcile' : null, writesAllowed: !quarantined });
  }
  _state() { if (this.shared.quarantined) throw new Error('STORE_RECOVERY_REQUIRED: backend outcome is unknown'); const tx = this.shared.context.getStore(); return tx?.open ? tx.state : this.shared.state; }
  serialized(fn) {
    const shared = this.shared;
    const existing = shared.context.getStore();
    if (existing?.open) return Promise.resolve().then(() => fn(this));
    const operation = shared.tail.then(async () => {
      if (shared.quarantined) throw new Error('STORE_RECOVERY_REQUIRED: backend outcome is unknown');
      const tx = { state: copy(shared.state), dirty: false, open: true };
      return shared.context.run(tx, async () => {
        try {
          const result = await fn(this);
          if (tx.dirty) {
            tx.state.revision = shared.state.revision + 1;
            const candidate = aggregateSchema.parse(copy(tx.state));
            try { await this.domain.global.set(copy(candidate)); }
            catch (error) { if (tx.nativeAdmission || error?.code === 'unknown-state') shared.quarantined = true; throw error; }
            shared.state = copy(candidate);
          }
          return result;
        } finally { tx.open = false; }
      });
    });
    shared.tail = operation.catch(() => {});
    return operation;
  }
  _write(change) {
    return this.serialized(() => {
      const tx = this.shared.context.getStore();
      const next = copy(tx.state);
      const result = change(next);
      if (result && typeof result.then === 'function') throw new Error('Store changes must be synchronous and side-effect free');
      const validated = aggregateSchema.parse(next);
      if (!same(validated, tx.state)) { tx.state = validated; tx.dirty = true; }
      return copy(result);
    });
  }
  table(name) {
    if (!TABLE_NAMES.includes(name)) throw new Error(`Unknown Studio table: ${name}`);
    const store = this;
    return Object.freeze({
      get(id) { return copy(store._state().tables[name][recordKey(id)]); },
      entries() { return Object.entries(copy(store._state().tables[name]))[Symbol.iterator](); },
      keys() { return Object.keys(store._state().tables[name])[Symbol.iterator](); },
      get size() { return Object.keys(store._state().tables[name]).length; },
      async put() { throw new Error('READ_ONLY_FACADE: use a validated StudioStore operation'); },
      async delete() { throw new Error('READ_ONLY_FACADE: immutable history cannot be deleted through table facade'); },
    });
  }
  list(name) { return [...this.table(name).entries()].map(([, value]) => value); }
  get(name, id) { const record = this.table(name).get(id); if (!record) throw new Error(`${name}: not found: ${id}`); return record; }
  saveTeam(input) {
    return this._write(state => {
      const team = validateTeamNext(input.team); const id = recordKey(input.id ?? randomUUID()); const previous = state.tables.teamDrafts[id]; cas(previous, input.expectedRevision);
      const record = { id, revision: (previous?.revision ?? 0) + 1, team, updatedAt: now() }; state.tables.teamDrafts[id] = record; return record;
    });
  }
  publishTeam(input, normalizedTeam) {
    return this._write(state => {
      const draft = present(state, 'teamDrafts', input.id); cas(draft, input.expectedRevision);
      const id = revisionKey(draft.id, draft.revision); const previous = state.tables.teamRevisions[id];
      if (previous) { bindWaitingItems(state, draft.id, previous); return previous; }
      const team = validateTeamNext(normalizedTeam ?? draft.team);
      const record = { id, draftId: draft.id, revision: draft.revision, team, publishedAt: now() }; state.tables.teamRevisions[id] = record;
      bindWaitingItems(state, draft.id, record);
      return record;
    });
  }
  saveWorkflow(input) {
    return this._write(state => {
      const workflow = validateWorkflow(input.workflow); const id = recordKey(input.id ?? randomUUID()); const previous = state.tables.workflowDrafts[id]; cas(previous, input.expectedRevision);
      const record = { id, revision: (previous?.revision ?? 0) + 1, workflow, updatedAt: now() }; state.tables.workflowDrafts[id] = record; return record;
    });
  }
  publishWorkflow(input) {
    return this._write(state => {
      const draft = present(state, 'workflowDrafts', input.id); cas(draft, input.expectedRevision);
      const id = revisionKey(draft.id, draft.revision); const previous = state.tables.workflowRevisions[id]; if (previous) return previous;
      const record = { id, draftId: draft.id, revision: draft.revision, workflow: copy(draft.workflow), publishedAt: now() }; state.tables.workflowRevisions[id] = record; return record;
    });
  }
  saveItem(input) {
    return this._write(state => {
      const payload = validateItem(input.item); const id = recordKey(input.id ?? randomUUID()); const previous = state.tables.items[id]; cas(previous, input.expectedRevision);
      if (previous?.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: use an explicit change request, not ordinary save');
      if (payload.teamRevisionId) {
        const team = present(state, 'teamRevisions', payload.teamRevisionId).team;
        if (payload.workflowRevisionId) compatible(team, present(state, 'workflowRevisions', payload.workflowRevisionId).workflow);
        delete payload.pendingTeamDraftId;
      } else {
        if (payload.pendingTeamDraftId) present(state, 'teamDrafts', payload.pendingTeamDraftId);
        if (payload.workflowRevisionId) present(state, 'workflowRevisions', payload.workflowRevisionId);
      }
      const keepWorktree = Boolean(
        payload.git?.enabled &&
        previous?.worktreeState &&
        (!payload.git.repoRoot || previous.worktreeState.repoRoot === payload.git.repoRoot)
      );
      const record = {
        ...payload,
        id,
        revision: (previous?.revision ?? 0) + 1,
        status: 'backlog',
        activeRunId: null,
        history: copy(previous?.history ?? []),
        ...(previous?.roleSessions ? { roleSessions: copy(previous.roleSessions) } : {}),
        ...(keepWorktree ? { worktreeState: copy(previous.worktreeState) } : {}),
        ...(previous?.reworkCount !== undefined ? { reworkCount: previous.reworkCount } : {}),
        ...(previous?.lastChatTurn ? { lastChatTurn: copy(previous.lastChatTurn) } : {}),
        createdAt: previous?.createdAt ?? now(),
        updatedAt: now(),
      };
      state.tables.items[id] = record; return record;
    });
  }
  bindItemWorktree({ itemId, worktreeState }) {
    return this._write(state => {
      const item = present(state, 'items', itemId);
      const validated = worktreeState ? worktreeStateSchema.parse(copy(worktreeState)) : undefined;
      if (same(item.worktreeState ?? null, validated ?? null)) return copy(item);
      const next = { ...item, updatedAt: now() };
      if (validated) next.worktreeState = validated;
      else delete next.worktreeState;
      state.tables.items[item.id] = next;
      return next;
    });
  }
  setRunGitState({ runId, gitState }) {
    return this._write(state => {
      const run = present(state, 'runs', runId);
      const validated = worktreeStateSchema.parse(copy(gitState));
      if (same(run.git ?? null, validated)) return copy(run);
      const next = runSchema.parse({ ...run, git: validated, revision: run.revision + 1, updatedAt: now() });
      state.tables.runs[run.id] = next;
      return next;
    });
  }
  bindItemRoleSession({ itemId, key, sessionId }) {
    return this._write(state => {
      const item = present(state, 'items', itemId);
      const roleKey = recordKey(key);
      const sid = recordKey(sessionId);
      if (item.roleSessions?.[roleKey] === sid) return copy(item);
      const next = {
        ...item,
        roleSessions: { ...(item.roleSessions ?? {}), [roleKey]: sid },
        updatedAt: now(),
      };
      state.tables.items[item.id] = next;
      return next;
    });
  }
  recordItemChatTurn({ itemId, sessionId, summary, at = now() }) {
    return this._write(state => {
      const item = present(state, 'items', itemId);
      const sid = recordKey(sessionId);
      const cleanSummary = String(summary ?? '').slice(0, 4000);
      if (item.lastChatTurn?.sessionId === sid && item.lastChatTurn?.summary === cleanSummary && item.lastChatTurn?.at === at) {
        return copy(item);
      }
      const next = {
        ...item,
        lastChatTurn: { sessionId: sid, summary: cleanSummary, at },
        updatedAt: now(),
      };
      state.tables.items[item.id] = next;
      return next;
    });
  }
  prepareReworkItem({ id, expectedRevision, instructions, targetStatus }) {
    return this._write(state => {
      const item = present(state, 'items', id); cas(item, expectedRevision);
      if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: stop the active run before sending to rework');
      if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before rework');
      if (!['review', 'blocked', 'done'].includes(item.status) && !isKanbanColStatus(item.status)) {
        throw new Error('REWORK_REQUIRES_REVIEW_OR_BLOCKED: card must be in review, blocked, done, or a role column');
      }
      const cleanInstructions = String(instructions ?? '').trim().slice(0, 8000);
      if (!cleanInstructions) throw new Error('REWORK_INSTRUCTIONS_REQUIRED: specify what should be changed');
      let nextStatus = isKanbanColStatus(item.status) ? item.status : 'ready';
      if (targetStatus !== undefined && targetStatus !== '') {
        if (!isKanbanColStatus(targetStatus)) throw new Error(`UNKNOWN_KANBAN_COLUMN: ${targetStatus}`);
        const colId = targetStatus.slice(4);
        const team = present(state, 'teamRevisions', item.teamRevisionId).team;
        if (!(team.kanbanColumns ?? []).some(c => c.id === colId)) {
          throw new Error(`UNKNOWN_KANBAN_COLUMN: ${targetStatus}`);
        }
        nextStatus = targetStatus;
      }
      const next = {
        ...item,
        status: nextStatus,
        revision: item.revision + 1,
        reworkCount: (item.reworkCount ?? 0) + 1,
        reworkInstructions: cleanInstructions,
        updatedAt: now(),
      };
      state.tables.items[item.id] = next;
      return next;
    });
  }
  moveItem(input) {
    return this._write(state => {
      const item = present(state, 'items', input.id); cas(item, input.expectedRevision);
      if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: board move never cancels or reassigns a live run');
      if (isKanbanColStatus(input.status)) {
        if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before moving to a role column');
        const colId = input.status.slice(4);
        const team = present(state, 'teamRevisions', item.teamRevisionId).team;
        if (!(team.kanbanColumns ?? []).some(c => c.id === colId)) {
          throw new Error(`UNKNOWN_KANBAN_COLUMN: ${input.status}`);
        }
      } else if (input.status === 'review' && isKanbanColStatus(item.status)) {
        const lastRunId = item.history.at(-1);
        if (!lastRunId) throw new Error('BOARD_TRANSITION_REQUIRES_EVIDENCE: start/finish/accept use dedicated operations');
        successfulEvidence(present(state, 'runs', lastRunId));
      } else {
        if (!['backlog', 'ready', 'blocked'].includes(input.status)) throw new Error('BOARD_TRANSITION_REQUIRES_EVIDENCE: start/finish/accept use dedicated operations');
        if (input.status === 'ready' && !item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before moving to ready');
      }
      const next = { ...item, status: input.status, revision: item.revision + 1, updatedAt: now() };
      if (typeof input.instructions === 'string' && input.instructions.trim()) {
        next.reworkInstructions = input.instructions.trim().slice(0, 8000);
      } else if (Object.hasOwn(next, 'reworkInstructions')) {
        delete next.reworkInstructions;
      }
      state.tables.items[item.id] = next;
      return next;
    });
  }
  findAdmission({ itemId, idempotencyKey, expectedRevision }) {
    const state = this._state(); const item = recordKey(itemId); const key = recordKey(idempotencyKey);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('IDEMPOTENCY_CONFLICT: original item revision is required');
    const previous = state.admissions[contentHash(key)];
    if (!previous) return null;
    const run = state.tables.runs[previous.runId];
    if (previous.itemId !== item || !run || run.snapshot.item.revision !== expectedRevision) throw new Error('IDEMPOTENCY_CONFLICT: key belongs to another item or baseline revision');
    return copy(run);
  }
  admitRun(input) {
    return this._write(state => {
      const itemId = recordKey(input.itemId);
      const inputHash = String(input.inputHash ?? ''); if (!inputHash || inputHash.length > 128) throw new Error('Run inputHash required');
      const requestSnapshot = runSnapshotSchema.parse(copy(input.snapshot));
      if (requestSnapshot.executionBackend?.id === 'agent-teams-studio-v1' && requestSnapshot.team.limits.maxTotalTokens === undefined) throw new Error('NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED');
      const lineage = input.lineage === undefined ? undefined : lineageSchema.parse(copy(input.lineage));
      if (requestSnapshot?.item?.context?.files?.length && !requestSnapshot.contextManifest) throw new Error('CONTEXT_MANIFEST_REQUIRED: freeze selected inputs before admission');
      if ((requestSnapshot?.contextManifest || requestSnapshot?.executionBackend) && inputHash !== runInputHash(requestSnapshot, lineage)) throw new Error('CONTEXT_INPUT_HASH_MISMATCH');
      const requestHash = contentHash({ itemId, inputHash, snapshot: requestSnapshot, ...(lineage ? { lineage } : {}) });
      let idempotency;
      if (input.idempotencyKey !== undefined) {
        const key = recordKey(input.idempotencyKey); const hash = contentHash(key); idempotency = { key, hash };
        const previous = state.admissions[hash];
        if (previous) {
          if (previous.itemId !== itemId || previous.requestHash !== requestHash || state.tables.runs[previous.runId]?.snapshot.item.revision !== input.expectedRevision) throw new Error('IDEMPOTENCY_CONFLICT: key belongs to another request');
          return present(state, 'runs', previous.runId);
        }
      }
      const item = present(state, 'items', itemId); cas(item, input.expectedRevision);
      if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN');
      if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before starting');
      if (item.status === 'done') throw new Error('ACCEPTED_ITEM: edit/reopen explicitly before starting new work');
      if (item.history.length >= 128) throw new Error('WorkItem run-history capacity exceeded');
      if (!same(requestSnapshot?.item, item)) throw new Error('STALE_SNAPSHOT: item snapshot does not match current WorkItem');
      const team = validateTeamNext(requestSnapshot?.team); const workflow = validateWorkflow(requestSnapshot?.workflow);
      if (!same(team, present(state, 'teamRevisions', item.teamRevisionId).team)) throw new Error('TEAM_SNAPSHOT_MISMATCH');
      const usesKanbanCols = isKanbanColStatus(item.status) || (Array.isArray(team.kanbanColumns) && team.kanbanColumns.length > 0 && ['backlog', 'ready'].includes(item.status));
      if (item.workflowRevisionId && !usesKanbanCols && !same(workflow, present(state, 'workflowRevisions', item.workflowRevisionId).workflow)) throw new Error('WORKFLOW_SNAPSHOT_MISMATCH');
      compatible(team, workflow);
      if (lineage) {
        const parent = present(state, 'runs', lineage.parentRunId);
        const parentNode = parent.nodes[lineage.parentNodeId];
        if (!['running', 'waiting_input'].includes(parent.status) || state.tables.items[parent.itemId]?.activeRunId !== parent.id || parentNode?.status !== 'running') throw new Error('LINEAGE_PARENT_NOT_RUNNING');
        if (parentNode.attemptId !== lineage.parentAttemptId || parentNode.inputHash !== lineage.parentInputHash) throw new Error('LINEAGE_PARENT_ATTEMPT_MISMATCH');
        if (lineage.rootRunId !== (parent.lineage?.rootRunId ?? parent.id) || lineage.depth !== (parent.lineage?.depth ?? 0) + 1) throw new Error('LINEAGE_ROOT_OR_DEPTH_MISMATCH');
        if (policyRank[team.policy.mode] > policyRank[parent.snapshot.team.policy.mode]) throw new Error('LINEAGE_POLICY_ESCALATION');
      }
      if (item.originSessionId && Object.values(state.tables.items).some(other => other.id !== item.id && other.originSessionId === item.originSessionId && other.activeRunId)) throw new Error('SESSION_HAS_ACTIVE_RUN');
      if (!lineage && team.policy.mode !== 'analysis' && !item.git?.enabled && hasActiveCwdWriteConflict({
        items: Object.values(state.tables.items),
        getRun: id => state.tables.runs[id],
        itemId: item.id,
        targetCwd: requestSnapshot?.contextManifest?.projectRoot ?? item.cwd,
      })) {
        throw new Error('CWD_WRITE_CONFLICT: another write-capable run is already active in this folder; enable Git worktree for parallel execution');
      }
      const id = `run-${randomUUID()}`; const createdAt = now();
      const nodes = Object.fromEntries(workflow.nodes.map(node => [node.id, { status: 'pending', attempt: 0 }]));
      const run = runSchema.parse({ id, revision: 1, itemId, status: 'queued', createdAt, updatedAt: createdAt, inputHash, ...(input.git ? { git: worktreeStateSchema.parse(copy(input.git)) } : {}), snapshot: { team, workflow, item: copy(item), ...(requestSnapshot.contextManifest ? { contextManifest: copy(requestSnapshot.contextManifest) } : {}), ...(requestSnapshot.executionBackend ? { executionBackend: copy(requestSnapshot.executionBackend) } : {}) }, ...(lineage ? { lineage } : {}), nodes, events: [] });
      state.tables.runs[id] = run;
      const targetAdmitStatus = isKanbanColStatus(item.status)
        ? item.status
        : (Array.isArray(team.kanbanColumns) && team.kanbanColumns.length > 0 && ['backlog', 'ready'].includes(item.status)
            ? `col:${team.kanbanColumns[0].id}`
            : 'running');
      state.tables.items[itemId] = { ...item, revision: item.revision + 1, status: targetAdmitStatus, activeRunId: id, history: [...item.history, id], updatedAt: createdAt };
      if (idempotency) state.admissions[idempotency.hash] = { key: idempotency.key, requestHash, itemId, runId: id };
      return run;
    });
  }
  /** Trusted Host callback only; never expose as a model operation or DTO grant. */
  commitNativeAdmission(input) {
    const request = nativeAdmissionRequestSchema.parse(jsonClone(input));
    return this._write(state => {
      const run = present(state, 'runs', request.runId);
      if (run.snapshot.executionBackend?.id === 'agent-teams-studio-v1' && run.snapshot.team.limits.maxTotalTokens === undefined) throw new Error('NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED');
      const node = run.nodes[request.nodeId];
      const definition = run.snapshot.workflow.nodes.find(value => value.id === request.nodeId);
      const waiting = node?.waitingInput; const decision = node?.nativePlanDecision;
      if (run.snapshot.executionBackend?.id !== 'agent-teams-studio-v1' || run.snapshot.team.policy.mode !== 'analysis'
        || definition?.type !== 'team') throw new Error('NATIVE_BACKEND_OR_NODE_MISMATCH');
      if (!['running', 'waiting_input'].includes(run.status) || state.tables.items[run.itemId]?.activeRunId !== run.id
        || !['running', 'waiting_input'].includes(node?.status)) throw new Error('NATIVE_ATTEMPT_NOT_ACTIVE');
      if (node.attemptId !== request.attemptId || node.inputHash !== request.inputHash) throw new Error('NATIVE_ATTEMPT_BINDING_MISMATCH');
      if (!waiting || waiting.kind !== 'team-plan' || waiting.planHash !== request.planHash || waiting.planRevision !== request.planRevision
        || !same(waiting.binding, { version: 1, ...Object.fromEntries(['runId', 'nodeId', 'attemptId', 'inputHash', 'teamRevisionId', 'workflowRevisionId', 'projectRoot', 'ownerId', 'generation'].map(key => [key, request[key]])) })) throw new Error('NATIVE_PLAN_BINDING_MISMATCH');
      if (request.teamRevisionId !== run.snapshot.item.teamRevisionId || request.workflowRevisionId !== (run.snapshot.item.workflowRevisionId ?? 'builtin-analysis-v1')
        || request.projectRoot !== (run.snapshot.contextManifest?.projectRoot ?? run.snapshot.item.cwd)
        || request.ownerId !== (run.snapshot.item.originSessionId ?? 'local-profile-owner')) throw new Error('NATIVE_SNAPSHOT_BINDING_MISMATCH');
      if (!decision?.approved || decision.attemptId !== request.attemptId || decision.inputHash !== request.inputHash
        || decision.planHash !== request.planHash || decision.planRevision !== request.planRevision) throw new Error('NATIVE_USER_DECISION_REQUIRED');
      const committedAt = now();
      if (request.expiresAt <= committedAt) throw new Error('NATIVE_GRANT_EXPIRED');
      if (Object.values(state.tables.runs).some(value => (value.nativeAdmissions ?? []).some(record => record.grantId === request.grantId || record.generation === request.generation))) throw new Error('NATIVE_GRANT_ALREADY_CONSUMED');
      if ((run.nativeAdmissions?.length ?? 0) >= 64 || run.events.length > 510) throw new Error('NATIVE_ADMISSION_CAPACITY_EXCEEDED');
      const commitId = randomUUID();
      const record = { ...request, status: 'consumed', commitId, committedAt };
      run.nativeAdmissions = [...(run.nativeAdmissions ?? []), record];
      run.events.push({ type: 'native_admission_pending', nodeId: request.nodeId, attemptId: request.attemptId, inputHash: request.inputHash, detail: { grantId: request.grantId, planHash: request.planHash, planRevision: request.planRevision }, at: committedAt });
      run.events.push({ type: 'native_admission_consumed', nodeId: request.nodeId, attemptId: request.attemptId, inputHash: request.inputHash, detail: { grantId: request.grantId, commitId }, at: committedAt });
      run.revision++; run.updatedAt = committedAt;
      // Any storage failure after this candidate was submitted is uncertain.
      // Do not publish an in-memory ACK or allow another admission/replay.
      this.shared.context.getStore().nativeAdmission = true;
      return { commitId };
    });
  }
  updateRun(id, expectedRevision, changeFn) {
    return this._write(state => {
      const previous = present(state, 'runs', id); cas(previous, expectedRevision);
      if (terminalStatus(previous.status)) throw new Error('TERMINAL_RUN_IMMUTABLE');
      if (state.tables.items[previous.itemId]?.activeRunId !== previous.id) throw new Error('RUN_OWNERSHIP_LOST');
      const candidate = copy(previous); const changed = changeFn(candidate);
      if (changed && typeof changed.then === 'function') throw new Error('updateRun changeFn must be synchronous');
      const next = runSchema.parse(copy(changed === undefined ? candidate : changed));
      if (next.id !== previous.id || next.itemId !== previous.itemId || next.createdAt !== previous.createdAt || next.inputHash !== previous.inputHash || !same(next.lineage ?? null, previous.lineage ?? null) || !same(next.snapshot, previous.snapshot)) throw new Error('RUN_IDENTITY_OR_SNAPSHOT_IMMUTABLE');
      for (const field of ['modelSteps', 'messages']) {
        if ((next.budget?.[field] ?? 0) < (previous.budget?.[field] ?? 0)) throw new Error('RUN_BUDGET_CANNOT_DECREASE');
      }
      if (!same(next.nativeAdmissions ?? [], previous.nativeAdmissions ?? [])) throw new Error('NATIVE_ADMISSION_HISTORY_IMMUTABLE');
      const nativeEvents = value => value.events.filter(event => ['native_admission_pending', 'native_admission_consumed'].includes(event?.type));
      if (!same(nativeEvents(next), nativeEvents(previous))) throw new Error('NATIVE_ADMISSION_HISTORY_IMMUTABLE');
      const beforeSessions = previous.executionSessions ?? []; const afterSessions = next.executionSessions ?? [];
      if (afterSessions.length < beforeSessions.length || beforeSessions.some((binding, index) => !same(binding, afterSessions[index]))) throw new Error('EXECUTION_SESSION_HISTORY_IMMUTABLE');
      for (const binding of afterSessions.slice(beforeSessions.length)) {
        const node = previous.nodes[binding.nodeId];
        if (node?.status !== 'running' || node.attemptId !== binding.attemptId || node.inputHash !== binding.inputHash) throw new Error('EXECUTION_SESSION_BINDING_STALE');
      }
      const beforeDeliveries = previous.deliveryReceipts ?? []; const afterDeliveries = next.deliveryReceipts ?? [];
      if (afterDeliveries.length < beforeDeliveries.length) throw new Error('DELIVERY_HISTORY_IMMUTABLE');
      for (let index = 0; index < beforeDeliveries.length; index++) {
        const before = beforeDeliveries[index]; const after = afterDeliveries[index];
        if (!same(deliveryIdentity(before), deliveryIdentity(after))) throw new Error('DELIVERY_IDENTITY_IMMUTABLE');
        if (before.status !== 'pending' && !same(before, after)) throw new Error('DELIVERY_SETTLEMENT_IMMUTABLE');
      }
      for (const receipt of afterDeliveries.slice(beforeDeliveries.length)) {
        const node = previous.nodes[receipt.nodeId];
        if (receipt.status !== 'pending' || node?.status !== 'running' || node.attemptId !== receipt.attemptId || node.inputHash !== receipt.inputHash) throw new Error('DELIVERY_INTENT_BINDING_STALE');
      }
      const beforeEffects = previous.effectReceipts ?? []; const afterEffects = next.effectReceipts ?? [];
      if (afterEffects.length < beforeEffects.length) throw new Error('EFFECT_HISTORY_IMMUTABLE');
      for (let index = 0; index < beforeEffects.length; index++) {
        const before = beforeEffects[index]; const after = afterEffects[index];
        if (!same(effectIdentity(before), effectIdentity(after))) throw new Error('EFFECT_IDENTITY_IMMUTABLE');
        if (before.status !== 'pending' && !same(before, after)) throw new Error('EFFECT_SETTLEMENT_IMMUTABLE');
      }
      for (const effect of afterEffects.slice(beforeEffects.length)) {
        const node = previous.nodes[effect.nodeId];
        if (effect.status !== 'pending' || node?.status !== 'running' || node.attemptId !== effect.attemptId || node.inputHash !== effect.inputHash) throw new Error('EFFECT_INTENT_BINDING_STALE');
      }
      for (const [nodeId, node] of Object.entries(next.nodes)) {
        const before = previous.nodes[nodeId];
        if (node.attempt < before.attempt) throw new Error('ATTEMPT_GENERATION_CANNOT_DECREASE');
        if (node.attempt === before.attempt && before.attemptId && node.attemptId !== before.attemptId) throw new Error('ATTEMPT_ID_REQUIRES_NEW_GENERATION');
      }
      next.revision = previous.revision + 1; next.updatedAt = now(); state.tables.runs[id] = next; return next;
    });
  }
  finishRun(runId, status, result, error) {
    return this._write(state => {
      if (!TERMINAL_RUN_STATUSES.includes(status)) throw new Error('finishRun requires terminal succeeded/failed/cancelled status');
      const previous = present(state, 'runs', runId); const item = present(state, 'items', previous.itemId);
      if (terminalStatus(previous.status) && previous.status !== status) throw new Error('TERMINAL_RUN_IMMUTABLE');
      if (item.activeRunId !== runId) {
        if (terminalStatus(previous.status) && previous.status === status) return previous;
        throw new Error('RUN_OWNERSHIP_LOST');
      }
      const candidate = { ...previous, status, ...(result !== undefined ? { result: copy(result) } : {}), ...(error !== undefined ? { error: String(error).slice(0, 8000) } : {}), revision: previous.revision + 1, updatedAt: now() };
      if (status === 'succeeded') successfulEvidence(candidate);
      const next = runSchema.parse(candidate); state.tables.runs[runId] = next;
      const nextItem = { ...item, activeRunId: null, status: isKanbanColStatus(item.status) ? item.status : (status === 'succeeded' ? 'review' : 'blocked'), revision: item.revision + 1, updatedAt: now() };
      if (status === 'succeeded' && Object.hasOwn(nextItem, 'reworkInstructions')) {
        delete nextItem.reworkInstructions;
      }
      state.tables.items[item.id] = nextItem;
      return next;
    });
  }
  acceptItem(input) {
    return this._write(state => {
      const item = present(state, 'items', input.id); cas(item, input.expectedRevision);
      if (item.activeRunId || (item.status !== 'review' && !isKanbanColStatus(item.status)) || item.history.at(-1) !== input.runId) throw new Error('ACCEPTANCE_REQUIRES_CURRENT_SUCCESSFUL_RUN');
      const run = present(state, 'runs', input.runId); successfulEvidence(run);
      if (run.itemId !== item.id || !same(itemPayload(item), itemPayload(run.snapshot.item))) throw new Error('ACCEPTANCE_EVIDENCE_STALE_OR_UNRELATED');
      const next = { ...item, revision: item.revision + 1, status: 'done', updatedAt: now() }; state.tables.items[item.id] = next; return next;
    });
  }
  putArtifact(payload) {
    return this._write(state => {
      const supplied = copy(payload); const hash = contentHash(supplied.content);
      if (supplied.contentHash && supplied.contentHash !== hash) throw new Error('ARTIFACT_HASH_MISMATCH');
      const record = validateArtifact({ ...supplied, id: supplied.id ?? `artifact-${randomUUID()}`, revision: supplied.revision ?? 1, contentHash: hash, createdAt: supplied.createdAt ?? now(), accepted: supplied.accepted ?? false });
      const run = present(state, 'runs', record.runId); const node = run.nodes[record.nodeId];
      if (!node || node.attemptId !== record.attemptId || node.inputHash !== record.inputHash) throw new Error('ARTIFACT_ATTEMPT_OR_INPUT_MISMATCH');
      if (terminalStatus(run.status)) throw new Error('TERMINAL_RUN_IMMUTABLE');
      const previous = state.tables.artifacts[record.id];
      if (previous) { if (same(previous, record)) return previous; throw new Error('ARTIFACT_IMMUTABLE'); }
      state.tables.artifacts[record.id] = record; return record;
    });
  }
  getArtifact(id) { return this.get('artifacts', id); }
  listArtifacts(runId) { recordKey(runId); return this.list('artifacts').filter(artifact => artifact.runId === runId); }
}
