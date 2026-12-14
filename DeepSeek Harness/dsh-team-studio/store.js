import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import {
  TABLE_NAMES, tableSchemas, idSchema, teamSchema, workflowSchema, itemSchema, itemPayloadSchema, runSchema, artifactSchema, lineageSchema,
  ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES, MAX_AGGREGATE_BYTES, MAX_AGGREGATE_ENTRIES, MAX_ARTIFACT_BYTES,
  OPERATIONAL_RESERVE_BYTES, OPERATIONAL_RESERVE_ENTRIES, runSnapshotSchema, worktreeStateSchema, roleSessionMetaSchema, safeProperty,
  boardLayoutSchema, boardLayoutScopeSchema, boardSettingsSchema,
  validateTeamNext, validateWorkflow, validateItem, validateArtifact, validateContextManifest, nativeAdmissionRequestSchema,
  jsonClone, measureJsonPayload, contentHash, stableStringify, recordKey, revisionKey, runInputHash, deliveryIdentity, effectIdentity,
  hasActiveCwdWriteConflict, resolveEffectiveCwd, normalizeCwdKey, canonicalProjectKey,
} from './definitions.js';
import { resolveTeamMemberProfile, compileWorkflowWithCoordinator, presetIdForDraftId } from './pipeline-recipes.js';

export { validateTeamNext, validateWorkflow } from './definitions.js';
const copy = value => value === undefined ? undefined : jsonClone(value, MAX_AGGREGATE_BYTES, MAX_AGGREGATE_ENTRIES);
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
  // Optional so pre-layout persisted aggregates stay valid without migration.
  boardLayouts: z.record(safeProperty, boardLayoutSchema).refine(value => Object.keys(value).length <= 64, 'Board layout capacity exceeded').optional(),
  boardSettings: boardSettingsSchema.optional(),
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
    for (const id of item.history) if (state.tables.runs[id] && state.tables.runs[id].itemId !== item.id) fail('WorkItem history references unrelated/missing run');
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
      if (run.lineage.parentRunId === run.id || run.lineage.rootRunId === run.id || root?.lineage) fail('LINEAGE_REFERENCE_INVALID');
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
    if (state.tables.runs[admission.runId] && state.tables.runs[admission.runId].itemId !== admission.itemId) fail('Admission references missing/unrelated run');
  }
  for (const artifact of Object.values(state.tables.artifacts)) {
    const run = state.tables.runs[artifact.runId];
    if (!run || !run.nodes[artifact.nodeId]) fail('Artifact references missing run/node');
  }
});
export const initialState = () => ({ version: 1, revision: 0, tables: Object.fromEntries(TABLE_NAMES.map(name => [name, {}])), admissions: {} });
export const domainSpec = Object.freeze({ name: 'team_studio_next', version: 1, layout: 'single', global: { schema: aggregateSchema, initial: initialState() }, tables: {} });
export const historyDomainSpec = Object.freeze({
  name: 'team_studio_history',
  version: 1,
  layout: 'per-record',
  tables: {
    items: { valueSchema: itemSchema },
    runs: { valueSchema: runSchema },
    artifacts: { valueSchema: artifactSchema },
  },
});
const coordination = new WeakMap();
const isKanbanColStatus = status => typeof status === 'string' && status.startsWith('col:');
const itemFields = ['title', 'description', 'criteria', 'cwd', 'teamRevisionId', 'workflowRevisionId', 'originSessionId', 'context', 'priority', 'git', 'criteriaVisibility', 'maxReworkRounds', 'memoryMode', 'stageRoles', 'externalTaskId', 'externalPolicy'];
const acceptanceFields = ['description', 'criteria', 'cwd', 'teamRevisionId', 'workflowRevisionId', 'context', 'git', 'criteriaVisibility', 'maxReworkRounds', 'memoryMode', 'stageRoles', 'externalTaskId'];
const itemPayload = item => Object.fromEntries(itemFields.filter(key => item[key] !== undefined).map(key => [key, item[key]]));
const acceptancePayload = item => Object.fromEntries(acceptanceFields.filter(key => item[key] !== undefined).map(key => [key, item[key]]));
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
export function assertRunMatchesItemAcceptance(item, run) {
  successfulEvidence(run);
  if (run.itemId !== item.id || !same(acceptancePayload(item), acceptancePayload(run.snapshot.item))) {
    throw new Error('ACCEPTANCE_EVIDENCE_STALE_OR_UNRELATED');
  }
  if ((item.reworkCount ?? 0) !== (run.snapshot?.item?.reworkCount ?? 0) || Boolean(item.reworkInstructions)) {
    throw new Error('ACCEPTANCE_EVIDENCE_STALE_OR_UNRELATED: pending rework has not been completed');
  }
  if (isKanbanColStatus(item.status)) {
    const colId = item.status.slice(4);
    if (!item.teamRevisionId || run.snapshot?.item?.teamRevisionId !== item.teamRevisionId) {
      throw new Error('ACCEPTANCE_EVIDENCE_STALE_OR_UNRELATED: team revision changed');
    }
    const matchedStageNode = (run.snapshot?.workflow?.nodes ?? []).find(
      node => node.type === 'role' && node.config?.columnId === colId,
    );
    if (!matchedStageNode || run.nodes?.[matchedStageNode.id]?.status !== 'succeeded') {
      throw new Error(`ACCEPTANCE_REQUIRES_CURRENT_COLUMN_EXECUTION: current column ${colId} has not been executed successfully`);
    }
  }
}
function compatible(team, workflow) {
  const allowFallback = Array.isArray(workflow?.stages) && workflow.stages.length > 0;
  const hasHostCheck = (workflow?.nodes ?? []).some(n => Boolean(String(n?.config?.checkCommand ?? '').trim()))
    || (workflow?.stages ?? []).some(s => Boolean(String(s?.checkCommand ?? '').trim()));
  if (hasHostCheck && team?.policy?.mode !== 'trusted-exec') {
    throw new Error('HOST_CHECK_REQUIRES_TRUSTED_EXEC: workflow checkCommand requires trusted-exec team policy');
  }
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
  constructor(domain, options = {}) {
    if (!domain?.global?.get || !domain?.global?.set) throw new Error('StudioStore requires a global storage domain');
    this.domain = domain;
    let shared = coordination.get(domain);
    if (!shared) {
      const initialStateParsed = aggregateSchema.parse(copy(domain.global.get()));
      shared = {
        state: initialStateParsed,
        capacity: measureJsonPayload(initialStateParsed),
        tail: Promise.resolve(),
        context: new AsyncLocalStorage(),
        quarantined: false,
        externalCwdLocks: new Map(),
        historyDomain: null,
        historyFallback: { items: new Map(), runs: new Map(), artifacts: new Map() },
        historyIndex: null,
        limits: {
          maxOperationalBytes: MAX_AGGREGATE_BYTES,
          maxOperationalEntries: MAX_AGGREGATE_ENTRIES,
          reserveBytes: OPERATIONAL_RESERVE_BYTES,
          reserveEntries: OPERATIONAL_RESERVE_ENTRIES,
        },
      };
      coordination.set(domain, shared);
    }
    if (!shared.externalCwdLocks) shared.externalCwdLocks = new Map();
    if (!shared.historyFallback) shared.historyFallback = { items: new Map(), runs: new Map(), artifacts: new Map() };
    if (!shared.capacity) shared.capacity = measureJsonPayload(shared.state);
    if (!shared.limits) {
      shared.limits = {
        maxOperationalBytes: MAX_AGGREGATE_BYTES,
        maxOperationalEntries: MAX_AGGREGATE_ENTRIES,
        reserveBytes: OPERATIONAL_RESERVE_BYTES,
        reserveEntries: OPERATIONAL_RESERVE_ENTRIES,
      };
    }
    const maxBytes = Number.isInteger(options?.maxOperationalBytes) && options.maxOperationalBytes > 0
      ? Math.min(options.maxOperationalBytes, MAX_AGGREGATE_BYTES)
      : shared.limits.maxOperationalBytes;
    const maxEntries = Number.isInteger(options?.maxOperationalEntries) && options.maxOperationalEntries > 0
      ? Math.min(options.maxOperationalEntries, MAX_AGGREGATE_ENTRIES)
      : shared.limits.maxOperationalEntries;
    const reserveBytes = Number.isInteger(options?.reserveBytes) && options.reserveBytes >= 0
      ? Math.min(options.reserveBytes, maxBytes)
      : Math.min(shared.limits.reserveBytes, Math.floor(maxBytes * 0.25));
    const reserveEntries = Number.isInteger(options?.reserveEntries) && options.reserveEntries >= 0
      ? Math.min(options.reserveEntries, maxEntries)
      : Math.min(shared.limits.reserveEntries, Math.floor(maxEntries * 0.25));
    shared.limits = { maxOperationalBytes: maxBytes, maxOperationalEntries: maxEntries, reserveBytes, reserveEntries };
    this.shared = shared;
    if (options?.historyDomain) {
      this.attachHistoryDomain(options.historyDomain);
    }
  }
  get historyDomain() {
    return this.shared.historyDomain;
  }
  hasExternalHistoryDomain() {
    return Boolean(this.shared.historyDomain && typeof this.shared.historyDomain.table === 'function');
  }
  attachHistoryDomain(historyDomain) {
    if (!historyDomain || typeof historyDomain.table !== 'function') return false;
    if (this.shared.historyDomain === historyDomain) return true;
    this.shared.historyDomain = historyDomain;
    this.shared.historyIndex = null;
    return true;
  }
  _histTable(name) {
    if (this.hasExternalHistoryDomain()) {
      return this.shared.historyDomain.table(name);
    }
    const map = this.shared.historyFallback[name];
    return {
      get: key => map.get(key),
      entries: () => map.entries(),
      keys: () => map.keys(),
      get size() { return map.size; },
      put: async (key, value) => { map.set(key, value); },
      delete: async key => map.delete(key),
    };
  }
  _ensureHistoryIndex() {
    if (this.shared.historyIndex) return this.shared.historyIndex;
    const idx = {
      items: new Map(),
      runs: new Map(),
      artifacts: new Map(),
      runsByItem: new Map(),
      artifactsByRun: new Map(),
    };
    const indexRun = (run) => {
      if (!run?.id) return;
      idx.runs.set(run.id, structuredClone(run));
      if (run.itemId) {
        if (!idx.runsByItem.has(run.itemId)) idx.runsByItem.set(run.itemId, new Set());
        idx.runsByItem.get(run.itemId).add(run.id);
      }
    };
    const indexArtifact = (art) => {
      if (!art?.id) return;
      idx.artifacts.set(art.id, structuredClone(art));
      if (art.runId) {
        if (!idx.artifactsByRun.has(art.runId)) idx.artifactsByRun.set(art.runId, new Set());
        idx.artifactsByRun.get(art.runId).add(art.id);
      }
    };
    if (this.hasExternalHistoryDomain()) {
      for (const [k, v] of this._histTable('items').entries()) {
        if (v) idx.items.set(k, structuredClone(v));
      }
      for (const [, v] of this._histTable('runs').entries()) indexRun(v);
      for (const [, v] of this._histTable('artifacts').entries()) indexArtifact(v);
    } else {
      for (const [k, v] of this.shared.historyFallback.items.entries()) idx.items.set(k, structuredClone(v));
      for (const v of this.shared.historyFallback.runs.values()) indexRun(v);
      for (const v of this.shared.historyFallback.artifacts.values()) indexArtifact(v);
    }
    this.shared.historyIndex = idx;
    return idx;
  }
  async _putHistoryRecords({ items = [], runs = [], artifacts = [] } = {}) {
    const idx = this._ensureHistoryIndex();
    const putRecord = async (tableName, key, val) => {
      const tbl = this._histTable(tableName);
      const writeFn = typeof tbl.put === 'function' ? tbl.put : (typeof tbl.set === 'function' ? tbl.set : null);
      if (writeFn) await writeFn.call(tbl, key, val);
    };
    for (const rawItem of items) {
      const parsed = itemSchema.parse(copy(rawItem));
      await putRecord('items', parsed.id, structuredClone(parsed));
      idx.items.set(parsed.id, structuredClone(parsed));
    }
    for (const rawRun of runs) {
      const parsed = runSchema.parse(copy(rawRun));
      await putRecord('runs', parsed.id, structuredClone(parsed));
      idx.runs.set(parsed.id, structuredClone(parsed));
      if (!idx.runsByItem.has(parsed.itemId)) idx.runsByItem.set(parsed.itemId, new Set());
      idx.runsByItem.get(parsed.itemId).add(parsed.id);
    }
    for (const rawArt of artifacts) {
      const parsed = artifactSchema.parse(copy(rawArt));
      await putRecord('artifacts', parsed.id, structuredClone(parsed));
      idx.artifacts.set(parsed.id, structuredClone(parsed));
      if (!idx.artifactsByRun.has(parsed.runId)) idx.artifactsByRun.set(parsed.runId, new Set());
      idx.artifactsByRun.get(parsed.runId).add(parsed.id);
    }
  }
  async _deleteHistoryRecords({ itemIds = [], runIds = [], artifactIds = [] } = {}) {
    const idx = this._ensureHistoryIndex();
    const delRecord = async (tableName, key) => {
      const tbl = this._histTable(tableName);
      if (typeof tbl.delete === 'function') await tbl.delete(key);
    };
    for (const id of artifactIds) {
      const existing = idx.artifacts.get(id);
      await delRecord('artifacts', id);
      idx.artifacts.delete(id);
      if (existing?.runId) idx.artifactsByRun.get(existing.runId)?.delete(id);
    }
    for (const id of runIds) {
      const existing = idx.runs.get(id);
      await delRecord('runs', id);
      idx.runs.delete(id);
      if (existing?.itemId) idx.runsByItem.get(existing.itemId)?.delete(id);
      idx.artifactsByRun.delete(id);
    }
    for (const id of itemIds) {
      await delRecord('items', id);
      idx.items.delete(id);
      idx.runsByItem.delete(id);
    }
  }
  _collectOffloadBatch(state, candidateRunIds, extraArchivedItems = []) {
    const excludeSet = new Set(candidateRunIds);
    const archivedItemSet = new Set(extraArchivedItems.map(it => it.id));
    const protectedIds = new Set();
    for (const item of Object.values(state.tables.items)) {
      if (item.activeRunId && !archivedItemSet.has(item.id)) protectedIds.add(item.activeRunId);
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const run of Object.values(state.tables.runs)) {
        if (archivedItemSet.has(run.itemId)) continue;
        if (!terminalStatus(run.status) && !protectedIds.has(run.id)) {
          protectedIds.add(run.id);
          grew = true;
        }
        if (run.lineage && protectedIds.has(run.id)) {
          for (const refId of [run.lineage.parentRunId, run.lineage.rootRunId]) {
            const refRun = refId ? state.tables.runs[refId] : null;
            if (refRun && !archivedItemSet.has(refRun.itemId) && !protectedIds.has(refId)) {
              protectedIds.add(refId);
              grew = true;
            }
          }
        }
      }
    }
    const runs = [];
    const offloadRunIdSet = new Set();
    for (const rid of excludeSet) {
      const run = state.tables.runs[rid];
      if (!run || !terminalStatus(run.status) || protectedIds.has(rid)) continue;
      offloadRunIdSet.add(rid);
      runs.push(structuredClone(run));
    }
    const artifacts = [];
    for (const art of Object.values(state.tables.artifacts)) {
      if (offloadRunIdSet.has(art.runId)) artifacts.push(structuredClone(art));
    }
    return {
      items: extraArchivedItems.map(it => structuredClone(it)),
      runs,
      artifacts,
      offloadRunIdSet,
    };
  }
  _removeOffloadedFromState(state, batch, archivedItemIds = []) {
    for (const itemId of archivedItemIds) {
      delete state.tables.items[itemId];
    }
    for (const runId of batch.offloadRunIdSet) {
      delete state.tables.runs[runId];
    }
    for (const art of batch.artifacts) {
      delete state.tables.artifacts[art.id];
    }
    const archivedSet = new Set(archivedItemIds);
    for (const [key, admission] of Object.entries(state.admissions)) {
      if (archivedSet.has(admission.itemId) || batch.offloadRunIdSet.has(admission.runId)) {
        delete state.admissions[key];
      }
    }
  }
  listExternalCwdLocks() {
    return [...this.shared.externalCwdLocks.values()].map(lock => ({ ...lock }));
  }
  acquireExternalCwdLock({ taskId, cwd, isWriteTeam = true } = {}) {
    return this.serialized(() => {
      const id = String(taskId ?? '').trim();
      const cwdKey = normalizeCwdKey(cwd);
      if (!id || !isWriteTeam || !cwdKey) {
        if (id) this.shared.externalCwdLocks.delete(id);
        return { ok: true, reserved: false, cwdKey };
      }
      const state = this._state();
      if (hasActiveCwdWriteConflict({
        items: Object.values(state.tables.items),
        getRun: rid => state.tables.runs[rid],
        externalLocks: this.listExternalCwdLocks(),
        itemId: null,
        targetCwd: cwd,
        ignoreExternalTaskId: id,
      })) {
        return {
          ok: false,
          reason: 'CWD_WRITE_CONFLICT',
          message: 'CWD_WRITE_CONFLICT: another write-capable run is already active in this folder; enable Git worktree for parallel execution',
        };
      }
      this.shared.externalCwdLocks.set(id, { taskId: id, cwdKey, cwd, isWriteTeam: true, acquiredAt: now() });
      return { ok: true, reserved: true, cwdKey };
    });
  }
  releaseExternalCwdLock(taskId) {
    return this.serialized(() => {
      const id = String(taskId ?? '').trim();
      if (!id) return false;
      return this.shared.externalCwdLocks.delete(id);
    });
  }
  releaseExternalCwdLocksByPrefix(prefix) {
    return this.serialized(() => {
      const p = String(prefix ?? '');
      let count = 0;
      for (const key of [...this.shared.externalCwdLocks.keys()]) {
        if (!p || key.startsWith(p)) {
          this.shared.externalCwdLocks.delete(key);
          count += 1;
        }
      }
      return count;
    });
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
      const tx = { state: structuredClone(shared.state), dirty: false, open: true, afterCommit: [], requireHeadroom: false, nativeAdmission: false };
      return shared.context.run(tx, async () => {
        try {
          const result = await fn(this);
          if (tx.dirty) {
            tx.state.revision = shared.state.revision + 1;
            const candidate = aggregateSchema.parse(jsonClone(tx.state, MAX_AGGREGATE_BYTES, MAX_AGGREGATE_ENTRIES));
            const metrics = measureJsonPayload(candidate);
            const limits = shared.limits;
            if (tx.requireHeadroom) {
              const softBytes = Math.max(0, limits.maxOperationalBytes - limits.reserveBytes);
              const softEntries = Math.max(0, limits.maxOperationalEntries - limits.reserveEntries);
              if (shared.capacity.bytes > softBytes || shared.capacity.entries > softEntries || metrics.bytes > softBytes || metrics.entries > softEntries) {
                throw new Error('OPERATIONAL_CAPACITY_RESERVE_EXCEEDED: archive or prune completed items before creating or starting new tasks');
              }
            } else {
              const grewBytes = metrics.bytes > shared.capacity.bytes;
              const grewEntries = metrics.entries > shared.capacity.entries;
              if ((grewBytes && metrics.bytes > limits.maxOperationalBytes) || (grewEntries && metrics.entries > limits.maxOperationalEntries)) {
                throw new Error('OPERATIONAL_CAPACITY_LIMIT_EXCEEDED: operational storage hard limit reached; archive or delete items');
              }
            }
            try { await this.domain.global.set(structuredClone(candidate)); }
            catch (error) { if (tx.nativeAdmission || error?.code === 'unknown-state') shared.quarantined = true; throw error; }
            shared.state = structuredClone(candidate);
            shared.capacity = metrics;
          }
          for (const hook of tx.afterCommit) {
            await hook();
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
      const next = structuredClone(tx.state);
      const result = change(next);
      if (result && typeof result.then === 'function') throw new Error('Store changes must be synchronous and side-effect free');
      const validated = aggregateSchema.parse(jsonClone(next, MAX_AGGREGATE_BYTES, MAX_AGGREGATE_ENTRIES));
      if (!same(validated, tx.state)) { tx.state = validated; tx.dirty = true; }
      return copy(result);
    });
  }
  _requireHeadroom() {
    const tx = this.shared.context.getStore();
    if (tx) tx.requireHeadroom = true;
    const limits = this.shared.limits;
    const softBytes = Math.max(0, limits.maxOperationalBytes - limits.reserveBytes);
    const softEntries = Math.max(0, limits.maxOperationalEntries - limits.reserveEntries);
    if (this.shared.capacity.bytes > softBytes || this.shared.capacity.entries > softEntries) {
      throw new Error('OPERATIONAL_CAPACITY_RESERVE_EXCEEDED: archive or prune completed items before creating or starting new tasks');
    }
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
  getItem(id) {
    const key = recordKey(id);
    const op = this._state().tables.items[key];
    if (op) return copy(op);
    const hist = this._ensureHistoryIndex().items.get(key);
    return hist ? copy(hist) : undefined;
  }
  getRun(id) {
    const key = recordKey(id);
    const op = this._state().tables.runs[key];
    if (op) return copy(op);
    const hist = this._ensureHistoryIndex().runs.get(key);
    return hist ? copy(hist) : undefined;
  }
  get(name, id) {
    const key = recordKey(id);
    let record = this.table(name).get(key);
    if (!record) {
      if (name === 'items') record = this.getItem(key);
      else if (name === 'runs') record = this.getRun(key);
      else if (name === 'artifacts') {
        const hist = this._ensureHistoryIndex().artifacts.get(key);
        if (hist) record = copy(hist);
      }
    }
    if (!record) throw new Error(`${name}: not found: ${id}`);
    return record;
  }
  listHistoryItems() {
    const idx = this._ensureHistoryIndex();
    return [...idx.items.values()].map(item => copy(item));
  }
  listHistoryRuns({ itemId, limit } = {}) {
    const idx = this._ensureHistoryIndex();
    let runs;
    if (itemId !== undefined) {
      const key = recordKey(itemId);
      const ids = idx.runsByItem.get(key);
      runs = ids ? [...ids].map(rid => idx.runs.get(rid)).filter(Boolean) : [];
    } else {
      runs = [...idx.runs.values()];
    }
    runs.sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
    if (Number.isInteger(limit) && limit >= 0) runs = runs.slice(0, limit);
    return runs.map(run => copy(run));
  }
  storageTelemetry() {
    const state = this._state();
    const hist = this._ensureHistoryIndex();
    const cap = this.shared.capacity ?? measureJsonPayload(state);
    const limits = this.shared.limits;
    const softMaxOperationalBytes = Math.max(0, limits.maxOperationalBytes - limits.reserveBytes);
    const softMaxOperationalEntries = Math.max(0, limits.maxOperationalEntries - limits.reserveEntries);
    const operationalArtifactCount = Object.keys(state.tables.artifacts).length;
    const historyArtifactCount = hist.artifacts.size;
    return {
      operationalBytes: cap.bytes,
      operationalEntries: cap.entries,
      maxOperationalBytes: limits.maxOperationalBytes,
      maxOperationalEntries: limits.maxOperationalEntries,
      reserveBytes: limits.reserveBytes,
      reserveEntries: limits.reserveEntries,
      softMaxOperationalBytes,
      softMaxOperationalEntries,
      inReserveZone: cap.bytes > softMaxOperationalBytes || cap.entries > softMaxOperationalEntries,
      operationalItemCount: Object.keys(state.tables.items).length,
      operationalRunCount: Object.keys(state.tables.runs).length,
      operationalArtifactCount,
      archivedItemCount: hist.items.size,
      historyRunCount: hist.runs.size,
      historyArtifactCount,
      artifactCount: operationalArtifactCount + historyArtifactCount,
      historyDomainOpen: this.hasExternalHistoryDomain(),
    };
  }
  saveTeam(input) {
    return this._write(state => {
      const team = validateTeamNext(input.team); const id = recordKey(input.id ?? randomUUID()); const previous = state.tables.teamDrafts[id]; cas(previous, input.expectedRevision);
      if (!previous) this._requireHeadroom();
      const record = { id, revision: (previous?.revision ?? 0) + 1, team, updatedAt: now() }; state.tables.teamDrafts[id] = record; return record;
    });
  }
  publishTeam(input, normalizedTeam) {
    return this._write(state => {
      const draft = present(state, 'teamDrafts', input.id); cas(draft, input.expectedRevision);
      const id = revisionKey(draft.id, draft.revision); const previous = state.tables.teamRevisions[id];
      if (previous) { bindWaitingItems(state, draft.id, previous); return previous; }
      this._requireHeadroom();
      const team = validateTeamNext(normalizedTeam ?? draft.team);
      const record = { id, draftId: draft.id, revision: draft.revision, team, publishedAt: now() }; state.tables.teamRevisions[id] = record;
      bindWaitingItems(state, draft.id, record);
      return record;
    });
  }
  archiveTeamRevision({ id, archived = true } = {}) {
    return this._write(state => {
      const rev = present(state, 'teamRevisions', id);
      const next = { ...rev };
      if (archived) next.archived = true;
      else delete next.archived;
      state.tables.teamRevisions[rev.id] = next;
      return next;
    });
  }
  cloneTeam({ id, name } = {}) {
    if (!id || typeof id !== 'string' || !id.trim()) throw new Error('teamDrafts: id required');
    return this._write(state => {
      const source = present(state, 'teamDrafts', id);
      this._requireHeadroom();
      const cloned = copy(source.team);
      const suffix = ' (копия)';
      const custom = typeof name === 'string' ? name.trim() : '';
      const rawBase = String(cloned?.name ?? 'Team').trim() || 'Team';
      const nextName = custom ? custom.slice(0, 100) : `${rawBase.slice(0, Math.max(1, 100 - suffix.length))}${suffix}`;
      const team = validateTeamNext({ ...cloned, name: nextName });
      const newId = recordKey(randomUUID());
      const record = { id: newId, revision: 1, team, updatedAt: now() };
      state.tables.teamDrafts[newId] = record;
      return record;
    });
  }
  deleteTeam({ id, expectedRevision } = {}) {
    if (!id || typeof id !== 'string' || !id.trim()) throw new Error('teamDrafts: id required');
    const cleanId = recordKey(id);
    if (cleanId.startsWith('builtin-') || cleanId.startsWith('helper-')) {
      throw new Error('BUILTIN_TEAM_PROTECTED: builtin and helper teams cannot be deleted');
    }
    return this._write(state => {
      const draft = present(state, 'teamDrafts', cleanId);
      cas(draft, expectedRevision);
      const revIds = new Set(
        Object.values(state.tables.teamRevisions)
          .filter(rev => rev.draftId === draft.id)
          .map(rev => rev.id),
      );
      for (const item of Object.values(state.tables.items)) {
        if (item.pendingTeamDraftId === draft.id || revIds.has(item.teamRevisionId)) {
          throw new Error('TEAM_IN_USE: team is referenced by work items');
        }
      }
      for (const run of Object.values(state.tables.runs)) {
        if (terminalStatus(run.status)) continue;
        const usesRev = revIds.has(run.snapshot?.item?.teamRevisionId)
          || (run.snapshot?.workflow?.nodes ?? []).some(n => n.type === 'team' && revIds.has(n.config?.teamRevisionId));
        if (usesRev) throw new Error('TEAM_IN_USE: team is referenced by an active run');
      }
      for (const wfDraft of Object.values(state.tables.workflowDrafts)) {
        if ((wfDraft.workflow?.nodes ?? []).some(n => n.type === 'team' && (revIds.has(n.config?.teamRevisionId) || n.config?.teamDraftId === draft.id))) {
          throw new Error('TEAM_IN_USE: team is referenced by a workflow draft');
        }
      }
      for (const wfRev of Object.values(state.tables.workflowRevisions)) {
        if (wfRev.archived) continue;
        if ((wfRev.workflow?.nodes ?? []).some(n => n.type === 'team' && revIds.has(n.config?.teamRevisionId))) {
          throw new Error('TEAM_IN_USE: team is referenced by a workflow revision');
        }
      }
      delete state.tables.teamDrafts[draft.id];
      for (const revId of revIds) delete state.tables.teamRevisions[revId];
      return { deleted: true, id: draft.id, deletedRevisions: [...revIds] };
    });
  }
  restoreTeamRevision({ id, revisionId, expectedRevision } = {}) {
    if (!id || typeof id !== 'string' || !id.trim()) throw new Error('teamDrafts: id required');
    if (!revisionId || typeof revisionId !== 'string' || !revisionId.trim()) throw new Error('teamRevisions: revisionId required');
    return this._write(state => {
      const draft = present(state, 'teamDrafts', id);
      cas(draft, expectedRevision);
      const rev = present(state, 'teamRevisions', revisionId);
      if (rev.draftId !== draft.id) {
        throw new Error('REVISION_DOES_NOT_BELONG_TO_DRAFT: selected revision belongs to another team');
      }
      const team = validateTeamNext(copy(rev.team));
      const record = { id: draft.id, revision: draft.revision + 1, team, updatedAt: now() };
      state.tables.teamDrafts[draft.id] = record;
      return record;
    });
  }
  saveWorkflow(input) {
    return this._write(state => {
      const workflow = validateWorkflow(input.workflow); const id = recordKey(input.id ?? randomUUID()); const previous = state.tables.workflowDrafts[id]; cas(previous, input.expectedRevision);
      if (!previous) this._requireHeadroom();
      const record = { id, revision: (previous?.revision ?? 0) + 1, workflow, updatedAt: now() }; state.tables.workflowDrafts[id] = record; return record;
    });
  }
  publishWorkflow(input) {
    return this._write(state => {
      const draft = present(state, 'workflowDrafts', input.id); cas(draft, input.expectedRevision);
      const id = revisionKey(draft.id, draft.revision); const previous = state.tables.workflowRevisions[id]; if (previous) return previous;
      this._requireHeadroom();
      const workflow = validateWorkflow(draft.workflow);
      const record = { id, draftId: draft.id, revision: draft.revision, workflow, publishedAt: now() }; state.tables.workflowRevisions[id] = record; return record;
    });
  }
  archiveWorkflowRevision({ id, archived = true } = {}) {
    return this._write(state => {
      const rev = present(state, 'workflowRevisions', id);
      const next = { ...rev };
      if (archived) next.archived = true;
      else delete next.archived;
      state.tables.workflowRevisions[rev.id] = next;
      return next;
    });
  }
  cloneWorkflow({ id, name } = {}) {
    if (!id || typeof id !== 'string' || !id.trim()) throw new Error('workflowDrafts: id required');
    return this._write(state => {
      const source = present(state, 'workflowDrafts', id);
      this._requireHeadroom();
      const cloned = copy(source.workflow);
      const suffix = ' (копия)';
      const custom = typeof name === 'string' ? name.trim() : '';
      const rawBase = String(cloned?.name ?? 'Workflow').trim() || 'Workflow';
      const nextName = custom ? custom.slice(0, 100) : `${rawBase.slice(0, Math.max(1, 100 - suffix.length))}${suffix}`;
      const workflow = validateWorkflow({ ...cloned, name: nextName });
      const newId = recordKey(randomUUID());
      const record = { id: newId, revision: 1, workflow, updatedAt: now() };
      state.tables.workflowDrafts[newId] = record;
      return record;
    });
  }
  deleteWorkflow({ id, expectedRevision } = {}) {
    if (!id || typeof id !== 'string' || !id.trim()) throw new Error('workflowDrafts: id required');
    const cleanId = recordKey(id);
    if (
      cleanId === 'builtin-coordination'
      || cleanId === 'builtin-development'
      || cleanId === 'builtin-self-test-flow'
      || cleanId.startsWith('builtin-')
      || Boolean(presetIdForDraftId(cleanId))
    ) {
      throw new Error('BUILTIN_WORKFLOW_PROTECTED: builtin workflows cannot be deleted');
    }
    return this._write(state => {
      const draft = present(state, 'workflowDrafts', cleanId);
      cas(draft, expectedRevision);
      const revIds = new Set(
        Object.values(state.tables.workflowRevisions)
          .filter(rev => rev.draftId === draft.id)
          .map(rev => rev.id),
      );
      for (const item of Object.values(state.tables.items)) {
        if (revIds.has(item.workflowRevisionId)) {
          throw new Error('WORKFLOW_IN_USE: workflow is referenced by work items');
        }
      }
      for (const run of Object.values(state.tables.runs)) {
        if (terminalStatus(run.status)) continue;
        if (revIds.has(run.snapshot?.item?.workflowRevisionId)) {
          throw new Error('WORKFLOW_IN_USE: workflow is referenced by an active run');
        }
      }
      for (const teamDraft of Object.values(state.tables.teamDrafts)) {
        const defId = teamDraft.team?.defaultPipelineId;
        if (defId && (defId === draft.id || revIds.has(defId))) {
          throw new Error('WORKFLOW_IN_USE: workflow is referenced as default pipeline of a team draft');
        }
      }
      for (const teamRev of Object.values(state.tables.teamRevisions)) {
        if (teamRev.archived) continue;
        const defId = teamRev.team?.defaultPipelineId;
        if (defId && (defId === draft.id || revIds.has(defId))) {
          throw new Error('WORKFLOW_IN_USE: workflow is referenced as default pipeline of a team revision');
        }
      }
      for (const wfDraft of Object.values(state.tables.workflowDrafts)) {
        if (wfDraft.id === draft.id) continue;
        if ((wfDraft.workflow?.nodes ?? []).some(n => n.type === 'subflow' && revIds.has(n.config?.workflowRevisionId))) {
          throw new Error('WORKFLOW_IN_USE: workflow is referenced as a subflow in another workflow draft');
        }
      }
      for (const wfRev of Object.values(state.tables.workflowRevisions)) {
        if (wfRev.archived || wfRev.draftId === draft.id) continue;
        if ((wfRev.workflow?.nodes ?? []).some(n => n.type === 'subflow' && revIds.has(n.config?.workflowRevisionId))) {
          throw new Error('WORKFLOW_IN_USE: workflow is referenced as a subflow in another workflow revision');
        }
      }
      delete state.tables.workflowDrafts[draft.id];
      for (const revId of revIds) delete state.tables.workflowRevisions[revId];
      return { deleted: true, id: draft.id, deletedRevisions: [...revIds] };
    });
  }
  saveItem(input) {
    return this._write(state => {
      const payload = validateItem(input.item); const id = recordKey(input.id ?? randomUUID()); const previous = state.tables.items[id];
      if (!previous) {
        const histItem = this._ensureHistoryIndex().items.get(id);
        if (histItem?.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
        this._requireHeadroom();
      }
      cas(previous, input.expectedRevision);
      if (previous?.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
      if (previous?.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: use an explicit change request, not ordinary save');
      if (payload.teamRevisionId) {
        const team = present(state, 'teamRevisions', payload.teamRevisionId).team;
        if (payload.workflowRevisionId) compatible(team, present(state, 'workflowRevisions', payload.workflowRevisionId).workflow);
        delete payload.pendingTeamDraftId;
      } else {
        if (payload.pendingTeamDraftId) present(state, 'teamDrafts', payload.pendingTeamDraftId);
        if (payload.workflowRevisionId) present(state, 'workflowRevisions', payload.workflowRevisionId);
      }
      const cwdChanged = previous ? normalizeCwdKey(payload.cwd) !== normalizeCwdKey(previous.cwd) : false;
      const teamChanged = previous ? ((payload.teamRevisionId ?? null) !== (previous.teamRevisionId ?? null) || (payload.pendingTeamDraftId ?? null) !== (previous.pendingTeamDraftId ?? null)) : false;
      const workflowChanged = previous ? ((payload.workflowRevisionId ?? null) !== (previous.workflowRevisionId ?? null)) : false;
      const taskSpecChanged = previous ? (
        payload.description !== previous.description ||
        payload.criteria !== previous.criteria ||
        !same(payload.context, previous.context) ||
        (payload.criteriaVisibility ?? 'lead_only') !== (previous.criteriaVisibility ?? 'lead_only') ||
        (payload.memoryMode ?? 'shared_readwrite') !== (previous.memoryMode ?? 'shared_readwrite') ||
        (payload.maxReworkRounds ?? 2) !== (previous.maxReworkRounds ?? 2) ||
        !same(payload.stageRoles ?? null, previous.stageRoles ?? null)
      ) : false;
      const gitChanged = previous ? (
        Boolean(payload.git?.enabled) !== Boolean(previous.git?.enabled) ||
        normalizeCwdKey(payload.git?.repoRoot || '') !== normalizeCwdKey(previous.git?.repoRoot || '') ||
        String(payload.git?.branch ?? '') !== String(previous.git?.branch ?? '')
      ) : false;
      const specChanged = Boolean(previous && (cwdChanged || teamChanged || workflowChanged || taskSpecChanged || gitChanged));
      const keepSessions = Boolean(previous && !specChanged);
      const preserveStatus = Boolean(previous && !specChanged);
      const keepWorktree = Boolean(
        payload.git?.enabled &&
        previous?.worktreeState &&
        !previous.worktreeState.worktreeRemoved &&
        normalizeCwdKey(payload.git.repoRoot || payload.cwd) === normalizeCwdKey(previous.worktreeState.repoRoot) &&
        (!payload.git.branch || payload.git.branch === previous.worktreeState.branch) &&
        (!payload.git.baseRef || !previous.worktreeState.baseRef || payload.git.baseRef === previous.worktreeState.baseRef) &&
        (Boolean(payload.git.worktreeBaseDir) === (previous.worktreeState.inRepoPool === false)) &&
        (!payload.git.worktreeBaseDir || !previous.git?.worktreeBaseDir || normalizeCwdKey(payload.git.worktreeBaseDir) === normalizeCwdKey(previous.git.worktreeBaseDir))
      );
      const record = {
        ...payload,
        id,
        revision: (previous?.revision ?? 0) + 1,
        status: preserveStatus ? previous.status : 'backlog',
        activeRunId: null,
        history: copy(previous?.history ?? []),
        ...(preserveStatus && previous?.reworkInstructions ? { reworkInstructions: previous.reworkInstructions } : {}),
        ...(keepSessions && previous?.roleSessions ? { roleSessions: copy(previous.roleSessions) } : {}),
        ...(keepSessions && previous?.roleSessionMeta ? { roleSessionMeta: copy(previous.roleSessionMeta) } : {}),
        ...(keepWorktree ? { worktreeState: copy(previous.worktreeState) } : {}),
        ...(previous?.reworkCount !== undefined ? { reworkCount: previous.reworkCount } : {}),
        ...(keepSessions && previous?.lastChatTurn ? { lastChatTurn: copy(previous.lastChatTurn) } : {}),
        createdAt: previous?.createdAt ?? now(),
        updatedAt: now(),
        statusChangedAt: preserveStatus ? (previous.statusChangedAt ?? previous.updatedAt ?? now()) : now(),
      };
      state.tables.items[id] = record; return record;
    });
  }
  bindItemWorktree({ itemId, worktreeState, expectedRevision, bumpRevision = false }) {
    return this.serialized(async () => {
      const key = recordKey(itemId);
      const opItem = this._state().tables.items[key];
      if (!opItem) {
        const histItem = this._ensureHistoryIndex().items.get(key);
        if (!histItem) throw new Error(`items: not found: ${itemId}`);
        if (expectedRevision !== undefined) cas(histItem, expectedRevision);
        const validated = worktreeState ? worktreeStateSchema.parse(copy(worktreeState)) : undefined;
        if (same(histItem.worktreeState ?? null, validated ?? null)) return copy(histItem);
        const next = { ...structuredClone(histItem), ...(bumpRevision ? { revision: histItem.revision + 1 } : {}), updatedAt: now() };
        if (validated) next.worktreeState = validated;
        else delete next.worktreeState;
        await this._putHistoryRecords({ items: [next] });
        return copy(next);
      }
      return this._write(state => {
        const item = present(state, 'items', key);
        if (expectedRevision !== undefined) cas(item, expectedRevision);
        const validated = worktreeState ? worktreeStateSchema.parse(copy(worktreeState)) : undefined;
        if (same(item.worktreeState ?? null, validated ?? null)) return copy(item);
        const next = { ...item, ...(bumpRevision ? { revision: item.revision + 1 } : {}), updatedAt: now() };
        if (validated) next.worktreeState = validated;
        else delete next.worktreeState;
        state.tables.items[item.id] = next;
        return next;
      });
    });
  }
  setRunGitState({ runId, gitState }) {
    return this.serialized(async () => {
      const key = recordKey(runId);
      const opRun = this._state().tables.runs[key];
      if (!opRun) {
        const histRun = this._ensureHistoryIndex().runs.get(key);
        if (!histRun) throw new Error(`runs: not found: ${runId}`);
        const validated = worktreeStateSchema.parse(copy(gitState));
        if (same(histRun.git ?? null, validated)) return copy(histRun);
        const next = runSchema.parse({ ...structuredClone(histRun), git: validated, revision: histRun.revision + 1, updatedAt: now() });
        await this._putHistoryRecords({ runs: [next] });
        return copy(next);
      }
      return this._write(state => {
        const run = present(state, 'runs', key);
        const validated = worktreeStateSchema.parse(copy(gitState));
        if (same(run.git ?? null, validated)) return copy(run);
        const next = runSchema.parse({ ...run, git: validated, revision: run.revision + 1, updatedAt: now() });
        state.tables.runs[run.id] = next;
        return next;
      });
    });
  }
  bindItemRoleSession({ itemId, key, sessionId, meta = null }) {
    return this._write(state => {
      const item = present(state, 'items', itemId);
      const roleKey = recordKey(key);
      const sid = recordKey(sessionId);
      const prevSid = item.roleSessions?.[roleKey];
      const nextMeta = meta ? roleSessionMetaSchema.parse({ ...copy(meta), sessionId: sid, boundAt: meta.boundAt ?? now() }) : null;
      if (prevSid === sid && (!nextMeta || same(item.roleSessionMeta?.[roleKey] ?? null, nextMeta))) {
        return copy(item);
      }
      const next = {
        ...item,
        roleSessions: { ...(item.roleSessions ?? {}), [roleKey]: sid },
        ...(nextMeta ? { roleSessionMeta: { ...(item.roleSessionMeta ?? {}), [roleKey]: nextMeta } } : {}),
        updatedAt: now(),
      };
      if (prevSid && prevSid !== sid && next.lastChatTurn?.sessionId === prevSid) {
        delete next.lastChatTurn;
      }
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
      const key = recordKey(id);
      if (!state.tables.items[key] && this._ensureHistoryIndex().items.get(key)) {
        throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
      }
      const item = present(state, 'items', id); cas(item, expectedRevision);
      if (item.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
      if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: stop the active run before sending to rework');
      if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before rework');
      const canReworkExternalReset = Boolean(item.externalTaskId && (item.history?.length ?? 0) > 0 && ['backlog', 'ready'].includes(item.status));
      if (!['review', 'blocked', 'done'].includes(item.status) && !canReworkExternalReset && (item.externalTaskId || !isKanbanColStatus(item.status))) {
        throw new Error('REWORK_REQUIRES_REVIEW_OR_BLOCKED: card must be in review, blocked, done, or a role column');
      }
      const cleanInstructions = String(instructions ?? '').trim().slice(0, 8000);
      if (!cleanInstructions) throw new Error('REWORK_INSTRUCTIONS_REQUIRED: specify what should be changed');
      let nextStatus = (!item.externalTaskId && isKanbanColStatus(item.status)) ? item.status : 'ready';
      if (targetStatus !== undefined && targetStatus !== '') {
        if (item.externalTaskId) throw new Error('EXTERNAL_ITEM_CANNOT_USE_KANBAN_COLUMNS');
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
        ...(nextStatus !== item.status ? { statusChangedAt: now() } : {}),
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
      const key = recordKey(input.id);
      if (!state.tables.items[key] && this._ensureHistoryIndex().items.get(key)) {
        throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
      }
      const item = present(state, 'items', input.id); cas(item, input.expectedRevision);
      if (item.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
      if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: board move never cancels or reassigns a live run');
      if (isKanbanColStatus(input.status)) {
        if (item.externalTaskId) throw new Error('EXTERNAL_ITEM_CANNOT_USE_KANBAN_COLUMNS');
        if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before moving to a role column');
        const colId = input.status.slice(4);
        const team = present(state, 'teamRevisions', item.teamRevisionId).team;
        if (!(team.kanbanColumns ?? []).some(c => c.id === colId)) {
          throw new Error(`UNKNOWN_KANBAN_COLUMN: ${input.status}`);
        }
      } else if (input.status === 'review' && !item.externalTaskId && isKanbanColStatus(item.status)) {
        const lastRunId = item.history.at(-1);
        if (!lastRunId) throw new Error('BOARD_TRANSITION_REQUIRES_EVIDENCE: start/finish/accept use dedicated operations');
        const lastRun = state.tables.runs[recordKey(lastRunId)] ?? this._ensureHistoryIndex().runs.get(recordKey(lastRunId));
        if (!lastRun) throw new Error(`runs: not found: ${lastRunId}`);
        assertRunMatchesItemAcceptance(item, lastRun);
      } else {
        if (!['backlog', 'ready', 'blocked'].includes(input.status)) throw new Error('BOARD_TRANSITION_REQUIRES_EVIDENCE: start/finish/accept use dedicated operations');
        if (input.status === 'ready' && !item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before moving to ready');
      }
      const next = { ...item, status: input.status, ...(input.status !== item.status ? { statusChangedAt: now() } : {}), revision: item.revision + 1, updatedAt: now() };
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
    const run = state.tables.runs[previous.runId] ?? this._ensureHistoryIndex().runs.get(previous.runId);
    if (previous.itemId !== item || !run || run.snapshot.item.revision !== expectedRevision) throw new Error('IDEMPOTENCY_CONFLICT: key belongs to another item or baseline revision');
    return copy(run);
  }
  admitRun(input) {
    return this.serialized(async () => {
      let offload = null;
      const run = await this._write(state => {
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
            const existingRun = state.tables.runs[previous.runId] ?? this._ensureHistoryIndex().runs.get(previous.runId);
            if (previous.itemId !== itemId || previous.requestHash !== requestHash || existingRun?.snapshot.item.revision !== input.expectedRevision) throw new Error('IDEMPOTENCY_CONFLICT: key belongs to another request');
            return existingRun;
          }
        }
        if (!state.tables.items[itemId] && this._ensureHistoryIndex().items.get(itemId)) {
          throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
        }
        const item = present(state, 'items', itemId); cas(item, input.expectedRevision);
        if (item.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
        if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN');
        if (!item.teamRevisionId) throw new Error('TEAM_REQUIRED: assign a published team before starting');
        if (item.status === 'done') throw new Error('ACCEPTED_ITEM: edit/reopen explicitly before starting new work');
        if (item.history.length >= 128) throw new Error('WorkItem run-history capacity exceeded');
        if (!lineage) this._requireHeadroom();
        if (!same(requestSnapshot?.item, item)) throw new Error('STALE_SNAPSHOT: item snapshot does not match current WorkItem');
        const team = validateTeamNext(requestSnapshot?.team); const workflow = validateWorkflow(requestSnapshot?.workflow);
        if (!same(team, present(state, 'teamRevisions', item.teamRevisionId).team)) throw new Error('TEAM_SNAPSHOT_MISMATCH');
        const usesKanbanCols = !item.externalTaskId && (isKanbanColStatus(item.status) || (Array.isArray(team.kanbanColumns) && team.kanbanColumns.length > 0 && ['backlog', 'ready'].includes(item.status)));
        if (item.workflowRevisionId && !usesKanbanCols) {
          const publishedWf = present(state, 'workflowRevisions', item.workflowRevisionId).workflow;
          const coordWf = compileWorkflowWithCoordinator(publishedWf, team, {
            useKanbanColumns: usesKanbanCols,
            isInternalFixture: Boolean(input.isInternalFixture),
          });
          if (!same(workflow, publishedWf) && !same(workflow, coordWf)) throw new Error('WORKFLOW_SNAPSHOT_MISMATCH');
        }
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

        const createdAt = now();
        let wipWait;
        const projLimits = state.boardSettings?.projectLimits ?? {};
        const itemProjCwd = requestSnapshot?.contextManifest?.projectRoot ?? item.cwd;
        const itemProjCwdKey = canonicalProjectKey({ cwd: itemProjCwd });
        const itemProjWsKey = input.workspaceId ? canonicalProjectKey({ workspaceId: input.workspaceId }) : '';
        const matchedProjKey = [itemProjCwdKey, itemProjWsKey].find(k => k && Number(projLimits[k] ?? 0) >= 1) || '';
        const projLimit = matchedProjKey ? Number(projLimits[matchedProjKey] ?? 0) : 0;
        const teamKey = state.tables.teamRevisions[item.teamRevisionId]?.draftId || item.teamRevisionId;
        const teamLimit = Number(team.limits?.maxConcurrentTasks ?? 0);

        if (!lineage && !input.force && (teamLimit >= 1 || projLimit >= 1)) {
          let activeTeamCount = 0;
          let activeProjCount = 0;
          for (const other of Object.values(state.tables.items)) {
            if (!other || other.id === item.id || !other.activeRunId) continue;
            const otherRun = state.tables.runs[other.activeRunId];
            if (!otherRun || otherRun.lineage || terminalStatus(otherRun.status) || (otherRun.status === 'queued' && otherRun.wipWait)) continue;
            if (teamLimit >= 1 && other.teamRevisionId) {
              const otherTeamKey = state.tables.teamRevisions[other.teamRevisionId]?.draftId || other.teamRevisionId;
              if (otherTeamKey === teamKey) activeTeamCount += 1;
            }
            if (projLimit >= 1) {
              const otherProjKey = canonicalProjectKey({ cwd: otherRun.snapshot?.contextManifest?.projectRoot ?? other.cwd });
              if (otherProjKey && otherProjKey === itemProjCwdKey) activeProjCount += 1;
              else if (matchedProjKey === itemProjWsKey && other.externalTaskId && input.activeWorkspaceIds?.includes?.(other.externalTaskId)) activeProjCount += 1;
            }
          }
          const teamBlocked = teamLimit >= 1 && activeTeamCount >= teamLimit;
          const projBlocked = projLimit >= 1 && activeProjCount >= projLimit;
          if (teamBlocked || projBlocked) {
            wipWait = {
              reason: teamBlocked && projBlocked ? 'both' : (teamBlocked ? 'team_wip' : 'project_wip'),
              ...(itemProjCwdKey ? { cwdKey: itemProjCwdKey } : {}),
              ...(matchedProjKey || itemProjCwdKey ? { projectKey: matchedProjKey || itemProjCwdKey } : {}),
              active: teamBlocked ? activeTeamCount : activeProjCount,
              limit: teamBlocked ? teamLimit : projLimit,
              queuedAt: createdAt,
            };
          }
        }

        if (!wipWait && input.git?.worktreePath && !input.git?.worktreeRemoved) {
          const targetWtKey = normalizeCwdKey(input.git.worktreePath);
          const targetRepoKey = normalizeCwdKey(input.git.repoRoot);
          const targetBranch = String(input.git.branch ?? '').trim();
          for (const other of Object.values(state.tables.items)) {
            if (!other || other.id === item.id) continue;
            const otherWt = (other.worktreeState?.worktreePath && !other.worktreeState?.worktreeRemoved) ? other.worktreeState : null;
            const otherRun = other.activeRunId ? state.tables.runs[other.activeRunId] : null;
            const otherRunWt = (otherRun?.git?.worktreePath && !otherRun?.git?.worktreeRemoved) ? otherRun.git : null;
            for (const wt of [otherWt, otherRunWt]) {
              if (!wt) continue;
              if (normalizeCwdKey(wt.worktreePath) === targetWtKey) {
                throw new Error(`WORKTREE_OWNERSHIP_CONFLICT: worktree path is already owned by card ${other.id}`);
              }
              if (targetBranch && normalizeCwdKey(wt.repoRoot) === targetRepoKey && String(wt.branch ?? '').trim() === targetBranch) {
                throw new Error(`WORKTREE_OWNERSHIP_CONFLICT: branch ${targetBranch} is already owned by card ${other.id}`);
              }
            }
          }
        }
        if (!wipWait && !lineage && team.policy.mode !== 'analysis') {
          const targetExecCwd = (input.git?.worktreePath && !input.git?.worktreeRemoved)
            ? input.git.worktreePath
            : (requestSnapshot?.contextManifest?.projectRoot ?? item.cwd);
          if (hasActiveCwdWriteConflict({
            items: Object.values(state.tables.items),
            getRun: id => state.tables.runs[id],
            externalLocks: this.listExternalCwdLocks(),
            itemId: item.id,
            targetCwd: targetExecCwd,
          })) {
            throw new Error('CWD_WRITE_CONFLICT: another write-capable run is already active in this folder; enable Git worktree for parallel execution');
          }
        }
        const id = `run-${randomUUID()}`;
        const validatedGit = input.git ? worktreeStateSchema.parse(copy(input.git)) : undefined;
        const nodes = Object.fromEntries(workflow.nodes.map(node => [node.id, { status: 'pending', attempt: 0 }]));
        const reworkRound = Number.isInteger(input.reworkRound) && input.reworkRound >= 1 ? input.reworkRound : undefined;
        const reworkFeedback = typeof input.reworkFeedback === 'string' && input.reworkFeedback.trim() ? input.reworkFeedback.trim().slice(0, 8000) : undefined;
        const projectMemory = typeof input.projectMemory === 'string' && input.projectMemory.trim() ? input.projectMemory.slice(0, 16000) : undefined;
        const nextRun = runSchema.parse({ id, revision: 1, itemId, status: 'queued', createdAt, updatedAt: createdAt, inputHash, ...(wipWait ? { wipWait } : {}), ...(reworkRound ? { reworkRound } : {}), ...(reworkFeedback ? { reworkFeedback } : {}), ...(projectMemory ? { projectMemory } : {}), ...((!wipWait || validatedGit?.reused) && validatedGit ? { git: validatedGit } : {}), snapshot: { team, workflow, item: copy(item), ...(requestSnapshot.contextManifest ? { contextManifest: copy(requestSnapshot.contextManifest) } : {}), ...(requestSnapshot.executionBackend ? { executionBackend: copy(requestSnapshot.executionBackend) } : {}) }, ...(lineage ? { lineage } : {}), nodes, events: [] });
        state.tables.runs[id] = nextRun;
        const targetAdmitStatus = wipWait
          ? item.status
          : usesKanbanCols
            ? (isKanbanColStatus(item.status) ? item.status : `col:${team.kanbanColumns[0].id}`)
            : 'running';
        state.tables.items[itemId] = { ...item, ...(!wipWait && validatedGit ? { worktreeState: copy(validatedGit) } : {}), revision: item.revision + 1, status: targetAdmitStatus, activeRunId: id, history: [...item.history, id], updatedAt: createdAt };
        if (idempotency) state.admissions[idempotency.hash] = { key: idempotency.key, requestHash, itemId, runId: id };
        if (item.history.length > 0) {
          offload = this._collectOffloadBatch(state, item.history);
          if (offload.offloadRunIdSet.size > 0) this._removeOffloadedFromState(state, offload);
        }
        return nextRun;
      });
      if (offload && (offload.runs.length > 0 || offload.artifacts.length > 0)) {
        await this._putHistoryRecords(offload);
      }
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
      for (const field of ['modelSteps', 'messages', 'totalTokens']) {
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
      if (['paused', 'recovery_required'].includes(previous.status) && ['queued', 'running'].includes(next.status) && !next.lineage && next.snapshot?.team?.policy?.mode !== 'analysis') {
        const targetCwd = resolveEffectiveCwd({ run: next, item: state.tables.items[next.itemId] });
        if (hasActiveCwdWriteConflict({
          items: Object.values(state.tables.items),
          getRun: rid => state.tables.runs[rid],
          externalLocks: this.listExternalCwdLocks(),
          itemId: next.itemId,
          targetCwd,
        })) {
          throw new Error('CWD_WRITE_CONFLICT: another write-capable run is already active in this folder; enable Git worktree for parallel execution');
        }
      }
      next.revision = previous.revision + 1; next.updatedAt = now(); state.tables.runs[id] = next; return next;
    });
  }
  finishRun(runId, status, result, error) {
    return this.serialized(async () => {
      const key = recordKey(runId);
      const opRun = this._state().tables.runs[key];
      if (!opRun) {
        const histRun = this._ensureHistoryIndex().runs.get(key);
        if (!histRun) throw new Error(`runs: not found: ${runId}`);
        if (terminalStatus(histRun.status)) {
          if (histRun.status !== status) throw new Error('TERMINAL_RUN_IMMUTABLE');
          return copy(histRun);
        }
        throw new Error('RUN_OWNERSHIP_LOST');
      }
      let offload = null;
      const finished = await this._write(state => {
        if (!TERMINAL_RUN_STATUSES.includes(status)) throw new Error('finishRun requires terminal succeeded/failed/cancelled status');
        const previous = present(state, 'runs', key); const item = present(state, 'items', previous.itemId);
        if (terminalStatus(previous.status) && previous.status !== status) throw new Error('TERMINAL_RUN_IMMUTABLE');
        if (item.activeRunId !== key) {
          if (terminalStatus(previous.status) && previous.status === status) return previous;
          throw new Error('RUN_OWNERSHIP_LOST');
        }
        const candidate = { ...previous, status, ...(result !== undefined ? { result: copy(result) } : {}), ...(error !== undefined ? { error: String(error).slice(0, 8000) } : {}), revision: previous.revision + 1, updatedAt: now() };
        if (status === 'succeeded') successfulEvidence(candidate);
        const next = runSchema.parse(candidate); state.tables.runs[key] = next;
        const nextItem = { ...item, activeRunId: null, status: (!item.externalTaskId && isKanbanColStatus(item.status)) ? item.status : (status === 'succeeded' ? 'review' : 'blocked'), revision: item.revision + 1, updatedAt: now() };
        if (nextItem.status !== item.status) nextItem.statusChangedAt = nextItem.updatedAt;
        if (status === 'succeeded' && Object.hasOwn(nextItem, 'reworkInstructions')) {
          delete nextItem.reworkInstructions;
        }
        state.tables.items[item.id] = nextItem;
        const olderRuns = (nextItem.history ?? []).filter(rid => rid !== key);
        if (olderRuns.length > 0) {
          offload = this._collectOffloadBatch(state, olderRuns);
          if (offload.offloadRunIdSet.size > 0) this._removeOffloadedFromState(state, offload);
        }
        return next;
      });
      if (offload && (offload.runs.length > 0 || offload.artifacts.length > 0)) {
        await this._putHistoryRecords(offload);
      }
      return finished;
    });
  }
  acceptItem(input) {
    return this._write(state => {
      const key = recordKey(input.id);
      if (!state.tables.items[key] && this._ensureHistoryIndex().items.get(key)) {
        throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
      }
      const item = present(state, 'items', input.id); cas(item, input.expectedRevision);
      if (item.archivedAt) throw new Error('ITEM_ARCHIVED: restore the archived card before modifying or starting it');
      if (item.activeRunId || (item.status !== 'review' && !isKanbanColStatus(item.status)) || item.history.at(-1) !== input.runId) throw new Error('ACCEPTANCE_REQUIRES_CURRENT_SUCCESSFUL_RUN');
      const run = state.tables.runs[recordKey(input.runId)] ?? this._ensureHistoryIndex().runs.get(recordKey(input.runId));
      if (!run) throw new Error(`runs: not found: ${input.runId}`);
      assertRunMatchesItemAcceptance(item, run);
      const next = { ...item, revision: item.revision + 1, status: 'done', statusChangedAt: now(), updatedAt: now() }; state.tables.items[item.id] = next; return next;
    });
  }
  putArtifact(payload) {
    return this._write(state => {
      const supplied = copy(payload); const hash = contentHash(supplied.content);
      if (supplied.contentHash && supplied.contentHash !== hash) throw new Error('ARTIFACT_HASH_MISMATCH');
      const run = present(state, 'runs', recordKey(supplied.runId));
      const candidateId = supplied.id ?? `artifact-${randomUUID()}`;
      let nextRevision = supplied.revision;
      if (nextRevision === undefined) {
        let maxRev = 0;
        const idx = this._ensureHistoryIndex();
        const matchKey = supplied.nodeId || supplied.title;
        const inspectArt = (art) => {
          if (!art || art.id === candidateId || art.type !== supplied.type) return;
          if ((art.nodeId || art.title) !== matchKey) return;
          const artRun = state.tables.runs[art.runId] ?? idx.runs.get(art.runId);
          if (artRun?.itemId === run.itemId) {
            maxRev = Math.max(maxRev, Number(art.revision ?? 1));
          }
        };
        for (const art of Object.values(state.tables.artifacts)) inspectArt(art);
        for (const art of idx.artifacts.values()) inspectArt(art);
        nextRevision = maxRev + 1;
      }
      const record = validateArtifact({ ...supplied, id: candidateId, revision: nextRevision, contentHash: hash, createdAt: supplied.createdAt ?? now(), accepted: supplied.accepted ?? false });
      const node = run.nodes[record.nodeId];
      if (!node || node.attemptId !== record.attemptId || node.inputHash !== record.inputHash) throw new Error('ARTIFACT_ATTEMPT_OR_INPUT_MISMATCH');
      if (terminalStatus(run.status)) throw new Error('TERMINAL_RUN_IMMUTABLE');
      const previous = state.tables.artifacts[record.id];
      if (previous) { if (same(previous, record)) return previous; throw new Error('ARTIFACT_IMMUTABLE'); }
      state.tables.artifacts[record.id] = record; return record;
    });
  }
  getArtifact(id) { return this.get('artifacts', id); }
  listArtifacts(runId) {
    const key = recordKey(runId);
    const byId = new Map();
    for (const artifact of this.list('artifacts')) {
      if (artifact.runId === key) byId.set(artifact.id, artifact);
    }
    const idx = this._ensureHistoryIndex();
    const histIds = idx.artifactsByRun.get(key);
    if (histIds) {
      for (const artId of histIds) {
        if (!byId.has(artId)) {
          const art = idx.artifacts.get(artId);
          if (art) byId.set(artId, copy(art));
        }
      }
    }
    return [...byId.values()];
  }
  /** Presentation-only view preferences. Never touches teams/items/runs or their hashes. */
  saveBoardLayout({ scope, layout, expectedRevision }) {
    return this._write(state => {
      const scopeKey = boardLayoutScopeSchema.parse(String(scope ?? ''));
      const next = { ...(state.boardLayouts ?? {}) };
      const existing = next[scopeKey];
      if (expectedRevision !== undefined) {
        cas({ revision: existing?.revision ?? 0 }, expectedRevision);
      }
      if (layout === null || layout === undefined) {
        delete next[scopeKey];
      } else {
        if (!existing) this._requireHeadroom();
        const parsed = boardLayoutSchema.parse(copy(layout));
        if (Array.isArray(parsed.columnOrder)) parsed.columnOrder = [...new Set(parsed.columnOrder)];
        if (Array.isArray(parsed.hiddenColumns)) parsed.hiddenColumns = [...new Set(parsed.hiddenColumns)];
        parsed.revision = (existing?.revision ?? 0) + 1;
        next[scopeKey] = parsed;
      }
      if (Object.keys(next).length === 0) delete state.boardLayouts;
      else state.boardLayouts = next;
      return copy(next[scopeKey] ?? null);
    });
  }
  listBoardLayouts() { return copy(this._state().boardLayouts ?? {}); }
  saveBoardSettings(input) {
    return this._write(state => {
      const existing = state.boardSettings ?? {};
      const incoming = copy(input?.settings ?? {});
      const merged = {
        ...incoming,
        ...(incoming.projectLimits === undefined && existing.projectLimits ? { projectLimits: copy(existing.projectLimits) } : {}),
      };
      const parsed = boardSettingsSchema.parse(merged);
      if (Object.keys(parsed).length === 0) delete state.boardSettings;
      else state.boardSettings = parsed;
      return copy(parsed);
    });
  }
  setProjectWipLimit({ projectKey, cwd, workspaceId, limit } = {}) {
    return this._write(state => {
      const key = canonicalProjectKey({ projectKey, cwd, workspaceId });
      if (!key) throw new Error('INVALID_PROJECT_WIP_KEY');
      const existing = copy(state.boardSettings ?? {});
      const projectLimits = { ...(existing.projectLimits ?? {}) };
      const num = Number(limit ?? 0);
      if (!Number.isFinite(num) || num < 1) {
        delete projectLimits[key];
        if (workspaceId) delete projectLimits[`ws:${String(workspaceId).trim()}`];
        if (cwd) {
          const cwdKey = canonicalProjectKey({ cwd });
          if (cwdKey) delete projectLimits[cwdKey];
        }
      } else {
        projectLimits[key] = Math.max(1, Math.min(32, Math.trunc(num)));
      }
      const nextSettings = { ...existing };
      if (Object.keys(projectLimits).length > 0) nextSettings.projectLimits = projectLimits;
      else delete nextSettings.projectLimits;
      const parsed = boardSettingsSchema.parse(nextSettings);
      if (Object.keys(parsed).length === 0) delete state.boardSettings;
      else state.boardSettings = parsed;
      return copy(parsed);
    });
  }
  listQueuedRuns() {
    const runs = Object.values(this._state().tables.runs ?? {});
    return copy(
      runs
        .filter(r => r && r.status === 'queued' && Boolean(r.wipWait))
        .sort((a, b) => Number(a.wipWait?.queuedAt ?? a.createdAt ?? 0) - Number(b.wipWait?.queuedAt ?? b.createdAt ?? 0)),
    );
  }
  promoteQueuedRun(runId, { git, contextManifest } = {}) {
    return this._write(state => {
      const run = state.tables.runs[recordKey(runId)];
      if (!run || run.status !== 'queued' || !run.wipWait) return { promoted: false, reason: 'not_queued' };
      const item = state.tables.items[run.itemId];
      if (!item || item.activeRunId !== run.id || item.archivedAt) return { promoted: false, reason: 'ownership_lost' };
      const team = run.snapshot.team;
      const projLimits = state.boardSettings?.projectLimits ?? {};
      const itemProjCwdKey = canonicalProjectKey({ cwd: run.snapshot?.contextManifest?.projectRoot ?? item.cwd });
      const projKey = run.wipWait.projectKey || itemProjCwdKey;
      const projLimit = (projKey && Number(projLimits[projKey] ?? 0) >= 1)
        ? Number(projLimits[projKey])
        : (itemProjCwdKey && Number(projLimits[itemProjCwdKey] ?? 0) >= 1 ? Number(projLimits[itemProjCwdKey]) : 0);
      const teamKey = state.tables.teamRevisions[item.teamRevisionId]?.draftId || item.teamRevisionId;
      const teamLimit = Number(team.limits?.maxConcurrentTasks ?? 0);

      let activeTeamCount = 0;
      let activeProjCount = 0;
      for (const other of Object.values(state.tables.items)) {
        if (!other || other.id === item.id || !other.activeRunId) continue;
        const otherRun = state.tables.runs[other.activeRunId];
        if (!otherRun || otherRun.lineage || terminalStatus(otherRun.status) || (otherRun.status === 'queued' && otherRun.wipWait)) continue;
        if (teamLimit >= 1 && other.teamRevisionId) {
          const otherTeamKey = state.tables.teamRevisions[other.teamRevisionId]?.draftId || other.teamRevisionId;
          if (otherTeamKey === teamKey) activeTeamCount += 1;
        }
        if (projLimit >= 1) {
          const otherProjKey = canonicalProjectKey({ cwd: otherRun.snapshot?.contextManifest?.projectRoot ?? other.cwd });
          if (otherProjKey && otherProjKey === itemProjCwdKey) activeProjCount += 1;
        }
      }
      if ((teamLimit >= 1 && activeTeamCount >= teamLimit) || (projLimit >= 1 && activeProjCount >= projLimit)) {
        return { promoted: false, reason: 'wip_full' };
      }

      const nextGit = git ? worktreeStateSchema.parse(copy(git)) : run.git;
      if (!run.lineage && team.policy?.mode !== 'analysis') {
        const targetExecCwd = (nextGit?.worktreePath && !nextGit?.worktreeRemoved)
          ? nextGit.worktreePath
          : (run.snapshot?.contextManifest?.projectRoot ?? item.cwd);
        if (hasActiveCwdWriteConflict({
          items: Object.values(state.tables.items),
          getRun: id => state.tables.runs[id],
          externalLocks: this.listExternalCwdLocks(),
          itemId: item.id,
          targetCwd: targetExecCwd,
        })) {
          return { promoted: false, reason: 'cwd_conflict' };
        }
      }

      const nextRun = copy(run);
      delete nextRun.wipWait;
      if (nextGit) nextRun.git = nextGit;
      if (contextManifest) {
        const validatedManifest = validateContextManifest(copy(contextManifest));
        nextRun.snapshot = { ...nextRun.snapshot, contextManifest: validatedManifest };
        nextRun.inputHash = runInputHash(nextRun.snapshot, nextRun.lineage);
      }
      nextRun.revision = run.revision + 1;
      nextRun.updatedAt = now();
      const validatedRun = runSchema.parse(nextRun);
      state.tables.runs[run.id] = validatedRun;

      const usesKanbanCols = !item.externalTaskId && (isKanbanColStatus(item.status) || (Array.isArray(team.kanbanColumns) && team.kanbanColumns.length > 0 && ['backlog', 'ready'].includes(item.status)));
      const targetStatus = usesKanbanCols
        ? (isKanbanColStatus(item.status) ? item.status : `col:${team.kanbanColumns[0].id}`)
        : 'running';
      const nextItem = {
        ...item,
        ...(nextGit ? { worktreeState: copy(nextGit) } : {}),
        status: targetStatus,
        revision: item.revision + 1,
        updatedAt: nextRun.updatedAt,
      };
      state.tables.items[item.id] = nextItem;
      return { promoted: true, run: copy(validatedRun), item: copy(nextItem) };
    });
  }
  listBoardSettings() { return copy(this._state().boardSettings ?? {}); }
  /** Archive a card: it leaves the board view, moves to history storage, and can be restored. */
  archiveItem(input) {
    const id = typeof input === 'string' ? input : input?.id;
    const expectedRevision = typeof input === 'object' && input !== null ? input.expectedRevision : undefined;
    const allowAnyStatus = typeof input === 'object' && input !== null ? input.allowAnyStatus !== false : false;
    return this.serialized(async () => {
      const key = recordKey(id);
      const histExisting = !this._state().tables.items[key] ? this._ensureHistoryIndex().items.get(key) : null;
      if (histExisting) {
        if (expectedRevision !== undefined) cas(histExisting, expectedRevision);
        return copy(histExisting);
      }
      let offload = null;
      const archived = await this._write(state => {
        const item = present(state, 'items', key);
        if (expectedRevision !== undefined) cas(item, expectedRevision);
        if (item.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: stop the active run before archiving');
        if (!allowAnyStatus && !['done', 'blocked'].includes(item.status)) {
          throw new Error('ARCHIVE_REQUIRES_SETTLED_ITEM: only done or blocked cards can be archived');
        }
        const at = item.archivedAt ?? now();
        const next = item.archivedAt
          ? { ...item }
          : { ...item, archivedAt: at, revision: item.revision + 1, updatedAt: at };
        const candidateRunIds = new Set(next.history ?? []);
        for (const r of Object.values(state.tables.runs)) {
          if (r.itemId === next.id) candidateRunIds.add(r.id);
        }
        offload = this._collectOffloadBatch(state, candidateRunIds, [next]);
        this._removeOffloadedFromState(state, offload, [next.id]);
        return next;
      });
      if (offload) {
        await this._putHistoryRecords(offload);
      }
      return archived;
    });
  }
  /** Permanently delete a non-active card together with its run history, artifacts, and admissions across operational & history domains. */
  deleteItem({ id, expectedRevision }) {
    return this.serialized(async () => {
      const key = recordKey(id);
      const idx = this._ensureHistoryIndex();
      const opItem = this._state().tables.items[key];
      const histItem = opItem ? null : idx.items.get(key);
      const targetItem = opItem ?? histItem;
      if (!targetItem) throw new Error(`items: not found: ${id}`);
      cas(targetItem, expectedRevision);
      if (targetItem.activeRunId) throw new Error('ITEM_HAS_ACTIVE_RUN: stop the active run before deleting');

      let historyDeletes = null;
      let historyItemUpdates = [];
      const res = await this._write(state => {
        const removedRuns = new Set(targetItem.history ?? []);
        for (const rid of idx.runsByItem.get(targetItem.id) ?? []) removedRuns.add(rid);

        let grew = true;
        while (grew) {
          grew = false;
          for (const run of Object.values(state.tables.runs)) {
            if (removedRuns.has(run.id)) continue;
            if (run.itemId === targetItem.id || (run.lineage && (removedRuns.has(run.lineage.parentRunId) || removedRuns.has(run.lineage.rootRunId)))) {
              const owner = state.tables.items[run.itemId];
              if (owner && owner.id !== targetItem.id && owner.activeRunId === run.id) {
                throw new Error('ITEM_HAS_ACTIVE_CHILD_RUN: stop active child runs before deleting');
              }
              removedRuns.add(run.id);
              grew = true;
            }
          }
          for (const run of idx.runs.values()) {
            if (removedRuns.has(run.id)) continue;
            if (run.itemId === targetItem.id || (run.lineage && (removedRuns.has(run.lineage.parentRunId) || removedRuns.has(run.lineage.rootRunId)))) {
              removedRuns.add(run.id);
              grew = true;
            }
          }
        }

        for (const other of Object.values(state.tables.items)) {
          if (other.id === targetItem.id) continue;
          if ((other.history ?? []).some(runId => removedRuns.has(runId))) {
            other.history = other.history.filter(runId => !removedRuns.has(runId));
          }
        }
        for (const other of idx.items.values()) {
          if (other.id === targetItem.id) continue;
          if ((other.history ?? []).some(runId => removedRuns.has(runId))) {
            historyItemUpdates.push({ ...structuredClone(other), history: other.history.filter(runId => !removedRuns.has(runId)) });
          }
        }

        for (const runId of removedRuns) delete state.tables.runs[runId];
        for (const [artifactId, artifact] of Object.entries(state.tables.artifacts)) {
          if (removedRuns.has(artifact.runId)) delete state.tables.artifacts[artifactId];
        }
        for (const [admKey, admission] of Object.entries(state.admissions)) {
          if (admission.itemId === targetItem.id || removedRuns.has(admission.runId)) delete state.admissions[admKey];
        }
        if (state.tables.items[targetItem.id]) delete state.tables.items[targetItem.id];

        const histRunIds = [...removedRuns].filter(rid => idx.runs.has(rid));
        const histArtifactIds = [];
        for (const rid of removedRuns) {
          for (const artId of idx.artifactsByRun.get(rid) ?? []) histArtifactIds.push(artId);
        }
        historyDeletes = {
          itemIds: idx.items.has(targetItem.id) ? [targetItem.id] : [],
          runIds: histRunIds,
          artifactIds: histArtifactIds,
        };
        return { deleted: true, id: targetItem.id, removedRunCount: removedRuns.size, removedRunIds: [...removedRuns] };
      });

      const tx = this.shared.context.getStore();
      const applyHistCleanup = async () => {
        if (historyItemUpdates.length > 0) await this._putHistoryRecords({ items: historyItemUpdates });
        if (historyDeletes) await this._deleteHistoryRecords(historyDeletes);
      };
      if (tx?.dirty) tx.afterCommit.push(applyHistCleanup);
      else await applyHistCleanup();
      return res;
    });
  }
  restoreItem({ id, expectedRevision }) {
    return this.serialized(async () => {
      const key = recordKey(id);
      const idx = this._ensureHistoryIndex();
      let fromHistory = false;
      const restored = await this._write(state => {
        let item = state.tables.items[key];
        if (!item) {
          item = idx.items.get(key);
          if (!item) throw new Error(`items: not found: ${id}`);
          fromHistory = true;
        }
        cas(item, expectedRevision);
        if (!item.archivedAt && !fromHistory) return copy(item);
        const at = now();
        const next = { ...structuredClone(item) };
        delete next.archivedAt;
        if (next.teamRevisionId && !state.tables.teamRevisions[next.teamRevisionId]) {
          next.teamRevisionId = null;
          next.status = 'backlog';
        }
        if (next.pendingTeamDraftId && !state.tables.teamDrafts[next.pendingTeamDraftId]) {
          delete next.pendingTeamDraftId;
        }
        if (next.workflowRevisionId && !state.tables.workflowRevisions[next.workflowRevisionId]) {
          delete next.workflowRevisionId;
        }
        if (next.teamRevisionId === null && !['backlog', 'blocked'].includes(next.status)) {
          next.status = 'backlog';
        }
        next.revision = item.revision + 1;
        next.statusChangedAt = at;
        next.updatedAt = at;
        state.tables.items[item.id] = next;
        return copy(next);
      });
      if (fromHistory || idx.items.has(key)) {
        const tx = this.shared.context.getStore();
        const removeFromHist = () => this._deleteHistoryRecords({ itemIds: [key] });
        if (tx?.dirty) tx.afterCommit.push(removeFromHist);
        else await removeFromHist();
      }
      return restored;
    });
  }
  /** One archive sweep: archives done/blocked cards whose statusChangedAt (fallback updatedAt) is older than the window. */
  sweepStaleBoardItems({ archiveAfterDays, now: nowMs = Date.now() } = {}) {
    if (!Number.isSafeInteger(archiveAfterDays) || archiveAfterDays < 1) return [];
    const cutoff = nowMs - archiveAfterDays * 86400000;
    return this.serialized(async () => {
      let offload = null;
      const archived = await this._write(state => {
        const list = [];
        const candidateRunIds = new Set();
        const archivedIds = [];
        const at = now();
        for (const item of Object.values(state.tables.items)) {
          if (item.externalTaskId || item.archivedAt || item.activeRunId || !['done', 'blocked'].includes(item.status)) continue;
          const settledAt = item.statusChangedAt ?? item.updatedAt ?? item.createdAt;
          if (!Number.isFinite(settledAt) || settledAt > cutoff) continue;
          const next = { ...item, archivedAt: at, revision: item.revision + 1, updatedAt: at };
          list.push(next);
          archivedIds.push(next.id);
          for (const rid of next.history ?? []) candidateRunIds.add(rid);
        }
        if (list.length === 0) return [];
        for (const r of Object.values(state.tables.runs)) {
          if (archivedIds.includes(r.itemId)) candidateRunIds.add(r.id);
        }
        offload = this._collectOffloadBatch(state, candidateRunIds, list);
        this._removeOffloadedFromState(state, offload, archivedIds);
        return list;
      });
      if (offload && archived.length > 0) {
        await this._putHistoryRecords(offload);
      }
      return archived;
    });
  }
  /** Bulk archive all settled Done cards (and optionally blocked) into team_studio_history. */
  archiveDoneItems({ includeBlocked = false } = {}) {
    const allowedStatuses = includeBlocked ? ['done', 'blocked'] : ['done'];
    return this.serialized(async () => {
      let offload = null;
      const archived = await this._write(state => {
        const list = [];
        const candidateRunIds = new Set();
        const archivedIdSet = new Set();
        const at = now();
        for (const item of Object.values(state.tables.items)) {
          if (item.externalTaskId || item.activeRunId || (!item.archivedAt && !allowedStatuses.includes(item.status))) continue;
          const next = item.archivedAt
            ? { ...item }
            : { ...item, archivedAt: at, revision: item.revision + 1, updatedAt: at };
          list.push(next);
          archivedIdSet.add(next.id);
          for (const rid of next.history ?? []) candidateRunIds.add(rid);
        }
        if (list.length === 0) return [];
        for (const r of Object.values(state.tables.runs)) {
          if (archivedIdSet.has(r.itemId)) candidateRunIds.add(r.id);
        }
        offload = this._collectOffloadBatch(state, candidateRunIds, list);
        this._removeOffloadedFromState(state, offload, [...archivedIdSet]);
        return list;
      });
      if (offload && archived.length > 0) {
        await this._putHistoryRecords(offload);
      }
      return archived;
    });
  }
  /** Permanently delete all archived items and their exclusive runs/artifacts from history while preserving active/restored items. */
  clearArchive() {
    return this.serialized(async () => {
      const idx = this._ensureHistoryIndex();
      const archivedItems = [...idx.items.values()];
      if (archivedItems.length === 0) {
        return { cleared: true, deletedItemCount: 0, deletedRunCount: 0, deletedArtifactCount: 0, removedItemIds: [], removedRunIds: [] };
      }
      const archivedItemIds = new Set(archivedItems.map(it => it.id));
      let historyDeletes = null;
      const res = await this._write(state => {
        const activeRunKeep = new Set();
        for (const opItem of Object.values(state.tables.items)) {
          for (const rid of opItem.history ?? []) activeRunKeep.add(rid);
          if (opItem.activeRunId) activeRunKeep.add(opItem.activeRunId);
        }
        for (const run of Object.values(state.tables.runs)) {
          activeRunKeep.add(run.id);
          if (run.lineage?.parentRunId) activeRunKeep.add(run.lineage.parentRunId);
          if (run.lineage?.rootRunId) activeRunKeep.add(run.lineage.rootRunId);
        }

        const removedRuns = new Set();
        for (const it of archivedItems) {
          for (const rid of it.history ?? []) {
            if (!activeRunKeep.has(rid)) removedRuns.add(rid);
          }
          for (const rid of idx.runsByItem.get(it.id) ?? []) {
            if (!activeRunKeep.has(rid)) removedRuns.add(rid);
          }
        }
        for (const run of idx.runs.values()) {
          const ownerIsGone = !state.tables.items[run.itemId] && !idx.items.has(run.itemId);
          if ((archivedItemIds.has(run.itemId) || ownerIsGone) && !activeRunKeep.has(run.id)) {
            removedRuns.add(run.id);
          }
        }
        for (const [admKey, adm] of Object.entries(state.admissions)) {
          if (archivedItemIds.has(adm.itemId) || removedRuns.has(adm.runId)) {
            delete state.admissions[admKey];
          }
        }
        const histArtifactIds = [];
        for (const rid of removedRuns) {
          for (const artId of idx.artifactsByRun.get(rid) ?? []) histArtifactIds.push(artId);
        }
        historyDeletes = {
          itemIds: [...archivedItemIds],
          runIds: [...removedRuns].filter(rid => idx.runs.has(rid)),
          artifactIds: histArtifactIds,
        };
        return {
          cleared: true,
          deletedItemCount: historyDeletes.itemIds.length,
          deletedRunCount: historyDeletes.runIds.length,
          deletedArtifactCount: historyDeletes.artifactIds.length,
          removedItemIds: historyDeletes.itemIds,
          removedRunIds: historyDeletes.runIds,
        };
      });
      const tx = this.shared.context.getStore();
      const applyCleanup = () => this._deleteHistoryRecords(historyDeletes);
      if (tx?.dirty) tx.afterCommit.push(applyCleanup);
      else await applyCleanup();
      return res;
    });
  }
  /** Prune older historical runs/artifacts (and optionally aged archived items) while preserving active items and latest kept runs. */
  pruneHistory({ maxAgeDays, beforeTimestamp, maxRuns, keepLatestPerItem = 1, pruneArchivedItems = false } = {}) {
    return this.serialized(async () => {
      const idx = this._ensureHistoryIndex();
      let cutoff = Infinity;
      if (Number.isFinite(maxAgeDays) && maxAgeDays >= 0) {
        cutoff = now() - maxAgeDays * 86400000;
      } else if (Number.isFinite(beforeTimestamp) && beforeTimestamp >= 0) {
        cutoff = beforeTimestamp;
      }
      const keepN = Number.isInteger(keepLatestPerItem) && keepLatestPerItem >= 0 ? keepLatestPerItem : 1;

      const prunedItemIds = new Set();
      const prunedRunIds = new Set();
      const prunedArtifactIds = new Set();
      const historyItemUpdates = [];

      const res = await this._write(state => {
        const protectedRuns = new Set();
        for (const opItem of Object.values(state.tables.items)) {
          if (opItem.activeRunId) protectedRuns.add(opItem.activeRunId);
        }
        for (const run of Object.values(state.tables.runs)) {
          protectedRuns.add(run.id);
          if (run.lineage?.parentRunId) protectedRuns.add(run.lineage.parentRunId);
          if (run.lineage?.rootRunId) protectedRuns.add(run.lineage.rootRunId);
        }

        if (pruneArchivedItems) {
          for (const it of idx.items.values()) {
            const stamp = it.archivedAt ?? it.updatedAt ?? it.createdAt ?? 0;
            if (stamp <= cutoff) {
              const runsForIt = [...(idx.runsByItem.get(it.id) ?? [])];
              if (!runsForIt.some(rid => protectedRuns.has(rid))) {
                prunedItemIds.add(it.id);
                for (const rid of runsForIt) prunedRunIds.add(rid);
              }
            }
          }
        }

        // Collect per-item runs (operational + history) to respect keepLatestPerItem
        const allItemsById = new Map();
        for (const it of Object.values(state.tables.items)) allItemsById.set(it.id, { item: it, operational: true });
        for (const it of idx.items.values()) if (!prunedItemIds.has(it.id)) allItemsById.set(it.id, { item: it, operational: false });

        for (const [itemId, { item }] of allItemsById.entries()) {
          const histRunObjs = [...(idx.runsByItem.get(itemId) ?? [])]
            .map(rid => idx.runs.get(rid))
            .filter(Boolean);
          const opRunCount = Object.values(state.tables.runs).filter(r => r.itemId === itemId).length;
          // Sort newest first across history; operational latest runs already count toward keepN
          histRunObjs.sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
          const histKeepSlots = Math.max(0, keepN - opRunCount);
          const candidates = histRunObjs.slice(histKeepSlots);
          for (const r of candidates) {
            if (protectedRuns.has(r.id)) continue;
            const stamp = r.updatedAt ?? r.createdAt ?? 0;
            if (stamp <= cutoff) prunedRunIds.add(r.id);
          }
        }

        if (Number.isInteger(maxRuns) && maxRuns >= 0) {
          const remainingHistRuns = [...idx.runs.values()]
            .filter(r => !prunedRunIds.has(r.id) && !protectedRuns.has(r.id))
            .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
          if (remainingHistRuns.length > maxRuns) {
            for (const r of remainingHistRuns.slice(maxRuns)) {
              prunedRunIds.add(r.id);
            }
          }
        }

        for (const rid of prunedRunIds) {
          for (const artId of idx.artifactsByRun.get(rid) ?? []) prunedArtifactIds.add(artId);
        }
        for (const opItem of Object.values(state.tables.items)) {
          if ((opItem.history ?? []).some(rid => prunedRunIds.has(rid))) {
            opItem.history = opItem.history.filter(rid => !prunedRunIds.has(rid));
          }
        }
        for (const histItem of idx.items.values()) {
          if (prunedItemIds.has(histItem.id)) continue;
          if ((histItem.history ?? []).some(rid => prunedRunIds.has(rid))) {
            historyItemUpdates.push({ ...structuredClone(histItem), history: histItem.history.filter(rid => !prunedRunIds.has(rid)) });
          }
        }
        for (const [admKey, adm] of Object.entries(state.admissions)) {
          if (prunedItemIds.has(adm.itemId) || prunedRunIds.has(adm.runId)) delete state.admissions[admKey];
        }

        return {
          pruned: true,
          prunedItemCount: prunedItemIds.size,
          prunedRunCount: prunedRunIds.size,
          prunedArtifactCount: prunedArtifactIds.size,
          prunedItemIds: [...prunedItemIds],
          prunedRunIds: [...prunedRunIds],
        };
      });

      const tx = this.shared.context.getStore();
      const applyPrune = async () => {
        if (historyItemUpdates.length > 0) await this._putHistoryRecords({ items: historyItemUpdates });
        if (prunedItemIds.size > 0 || prunedRunIds.size > 0 || prunedArtifactIds.size > 0) {
          await this._deleteHistoryRecords({
            itemIds: [...prunedItemIds],
            runIds: [...prunedRunIds],
            artifactIds: [...prunedArtifactIds],
          });
        }
      };
      if (tx?.dirty) tx.afterCommit.push(applyPrune);
      else await applyPrune();
      return res;
    });
  }
  exportHistory({ itemId, includeArtifacts = true } = {}) {
    const idx = this._ensureHistoryIndex();
    const filterItemId = itemId !== undefined ? recordKey(itemId) : null;
    const items = filterItemId
      ? (idx.items.has(filterItemId) ? [copy(idx.items.get(filterItemId))] : [])
      : [...idx.items.values()].map(v => copy(v));
    const runs = filterItemId
      ? [...(idx.runsByItem.get(filterItemId) ?? [])].map(rid => idx.runs.get(rid)).filter(Boolean).map(v => copy(v))
      : [...idx.runs.values()].map(v => copy(v));
    const runIdSet = new Set(runs.map(r => r.id));
    const artifacts = includeArtifacts
      ? (filterItemId
          ? [...idx.artifacts.values()].filter(a => runIdSet.has(a.runId)).map(v => copy(v))
          : [...idx.artifacts.values()].map(v => copy(v)))
      : [];
    return {
      version: 1,
      exportedAt: now(),
      items,
      runs,
      artifacts,
    };
  }
}
