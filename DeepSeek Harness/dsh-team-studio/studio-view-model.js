/**
 * Deterministic presentation seam; never schedules, grants authority or mutates input.
 * DTO v1 authority-bearing projections require {apiVersion:1, backend:{supported:true}}.
 * Action DTO: {id,type,available:true,userOnly:true,attemptId?,inputHash?,
 * planRevision?,planHash?,automatic?,summary?}. Bindings are compared, never minted.
 * Stage DTO: {runId,nodeId|id,attemptId?,inputHash?,status?,current?}.
 * Prefer explicit current:true; absent flags, the last listed attempt owns history.
 * Execution DTO: {id,runId,nodeId,attemptId?,tasks:[{id,attemptId?,status?,
 * dependencyIds?:string[],parentTaskId?:string}]}.
 * Legacy run {id,snapshot:{workflow:{nodes:[]}},nodes:{}} is accepted by tree only.
 * Limits are display bounds, not execution policy. Truncation is always reported.
 */
const LIMIT = 256;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' ? value.slice(0, 2000) : typeof value === 'number' ? String(value) : '';
const rows = (value, warnings, label) => {
  if (!Array.isArray(value)) { if (value != null) warnings.push(`invalid_${label}`); return []; }
  if (value.length > LIMIT) warnings.push(`truncated_${label}`);
  const bounded = value.slice(0, LIMIT);
  if (bounded.some(item => !record(item))) warnings.push(`invalid_${label}_row`);
  return bounded.filter(record);
};
const key = (...parts) => JSON.stringify(parts.map(text));
const supported = value => value?.apiVersion === 1 && value?.backend?.supported === true;
const ref = value => ({ id: text(value?.id), revision: value?.revision ?? null, hash: text(value?.contentHash ?? value?.hash) });

/** Draft and published records are independent, including when derived from one definition. */
export function buildDefinitionView(draft, published) {
  const warnings = [];
  if (draft != null && !record(draft)) warnings.push('invalid_draft');
  if (published != null && !record(published)) warnings.push('invalid_published');
  const describe = (value, kind) => record(value) ? {
    ...ref(value), name: text(value.team?.name ?? value.workflow?.name ?? value.name),
    label: `${kind === 'draft' ? 'Draft r' : 'Published v'}${text(value.revision) || '?'}`,
    immutable: kind === 'published',
  } : null;
  if (record(published) && !text(published.contentHash ?? published.hash)) warnings.push('published_hash_unavailable');
  return { draft: describe(draft, 'draft'), published: describe(published, 'published'), warnings };
}

/** Flat task rows nested under owning stage; invalid links remain visible as warnings. */
export function buildStageTaskTree(stages, executions = []) {
  const warnings = [];
  const legacy = record(stages) ? stages : null;
  const stageRows = legacy ? rows(legacy.snapshot?.workflow?.nodes, warnings, 'stages').map(node => ({
    ...node, nodeId: node.id, runId: legacy.id, ...(legacy.nodes?.[node.id] ?? {}),
  })) : rows(stages, warnings, 'stages');
  const binding = stage => key(stage.runId, stage.nodeId ?? stage.id, stage.attemptId);
  const macro = stage => key(stage.runId, stage.nodeId ?? stage.id);
  const result = stageRows.map((stage, index) => {
    const peers = stageRows.filter(other => macro(other) === macro(stage));
    const duplicate = stageRows.filter(other => binding(other) === binding(stage)).length > 1;
    const current = peers.find(other => other.current === true) ?? peers.filter(other => other.current !== false).at(-1);
    if (duplicate) warnings.push(`duplicate_stage_binding:${binding(stage)}`);
    return {
      id: duplicate ? key(binding(stage), 'duplicate', index) : binding(stage), bindingId: binding(stage),
      runId: text(stage.runId), nodeId: text(stage.nodeId ?? stage.id), attemptId: text(stage.attemptId),
      current: stage === current, invalid: duplicate, warnings: duplicate ? ['duplicate_stage_binding'] : [],
      label: text(stage.label ?? stage.nodeId ?? stage.id), status: text(stage.status) || 'unknown', executions: [],
    };
  });
  const orphans = [];
  for (const execution of rows(executions, warnings, 'executions')) {
    const candidates = result.filter(stage => stage.runId === text(execution.runId) && stage.nodeId === text(execution.nodeId));
    const owner = candidates.find(stage => stage.attemptId === text(execution.attemptId)) ?? candidates.find(stage => stage.current) ?? candidates.at(-1);
    const stale = !owner || !owner.current || owner.invalid || owner.attemptId !== text(execution.attemptId);
    const executionId = key(execution.runId, execution.nodeId, execution.attemptId, execution.id);
    const localWarnings = [];
    const tasks = rows(execution.tasks, localWarnings, 'tasks');
    const byId = new Map();
    for (const task of tasks) {
      const id = text(task.id);
      if (!id) localWarnings.push('missing_task_id');
      if (byId.has(id)) localWarnings.push(`duplicate_task_id:${id}`);
      else byId.set(id, task);
    }
    const dependencyWarnings = new Map();
    const links = task => {
      const errors = [];
      if (task.dependencyIds !== undefined && !Array.isArray(task.dependencyIds)) errors.push('invalid_dependencies');
      if (Array.isArray(task.dependencyIds) && task.dependencyIds.slice(0, LIMIT).some(dep => typeof dep !== 'string' || !dep)) errors.push('invalid_dependency_row');
      if (task.dependencyIds?.length > LIMIT) errors.push('truncated_dependencies');
      dependencyWarnings.set(task, errors);
      localWarnings.push(...errors);
      const dependencies = Array.isArray(task.dependencyIds) ? task.dependencyIds.slice(0, LIMIT).map(text) : [];
      if (task.parentTaskId) dependencies.push(text(task.parentTaskId));
      return dependencies;
    };
    const edges = new Map(tasks.map(task => [text(task.id), links(task)]));
    const cyclic = new Set();
    const finished = new Set();
    const visit = (id, path) => {
      const at = path.indexOf(id);
      if (at >= 0) { path.slice(at).forEach(item => cyclic.add(item)); return; }
      if (finished.has(id) || !byId.has(id)) return;
      for (const dep of edges.get(id) ?? []) visit(dep, [...path, id]);
      finished.add(id);
    };
    for (const id of byId.keys()) visit(id, []);
    const children = tasks.map((task, index) => {
      const id = text(task.id);
      const missing = (edges.get(id) ?? []).filter(dep => !byId.has(dep));
      const invalid = !id || cyclic.has(id) || missing.length > 0 || (dependencyWarnings.get(task)?.length ?? 0) > 0 || tasks.some((other, i) => i !== index && text(other.id) === id);
      return {
        id: key(execution.runId, execution.nodeId, execution.attemptId, execution.id, id, task.attemptId, tasks.filter(other => text(other.id) === id).length > 1 ? index : ''),
        taskId: id, attemptId: text(task.attemptId), status: text(task.status) || 'unknown',
        memberId: text(task.memberId), kind: text(task.kind), stale, invalid,
        parentTaskId: text(task.parentTaskId), dependencyIds: Array.isArray(task.dependencyIds) ? task.dependencyIds.slice(0, LIMIT).map(text) : [],
        warnings: [...(dependencyWarnings.get(task) ?? []), ...(cyclic.has(id) ? ['dependency_cycle'] : []), ...missing.map(dep => `missing_dependency:${dep}`)],
      };
    });
    const projected = { id: executionId, executionId: text(execution.id), stale, tasks: children, warnings: localWarnings };
    if (owner) owner.executions.push(projected);
    else { orphans.push(projected); warnings.push(`orphan_execution:${text(execution.id)}`); }
  }
  return { stages: result, orphans, warnings };
}

const PRIORITY = ['plan', 'gate', 'command', 'question', 'recovery'];
/** Only server-advertised user actions with current exact attempt/input bindings survive. */
export function buildPendingActions(projection) {
  const warnings = [];
  if (!supported(projection)) return { actions: [], warnings: ['unsupported_schema_or_backend'] };
  const actions = [];
  for (const action of rows(projection.availableActions, warnings, 'actions')) {
    if (!PRIORITY.includes(action.type) || action.available !== true || action.userOnly !== true || !text(action.id)) continue;
    if (['gate', 'command'].includes(action.type) && (!text(action.attemptId) || !text(action.inputHash))) { warnings.push('missing_action_binding'); continue; }
    if (action.attemptId && action.attemptId !== projection.attemptId) { warnings.push('stale_action_attempt'); continue; }
    if (action.inputHash && action.inputHash !== projection.inputHash) { warnings.push('stale_action_input'); continue; }
    if (projection.uncertainEffects === true && (action.automatic === true || action.mode === 'retry')) {
      warnings.push('uncertain_effect_retry_requires_reconciliation'); continue;
    }
    actions.push({ id: text(action.id), type: action.type, summary: text(action.summary),
      attemptId: text(action.attemptId), inputHash: text(action.inputHash) });
  }
  actions.sort((a, b) => PRIORITY.indexOf(a.type) - PRIORITY.indexOf(b.type) || a.id.localeCompare(b.id, 'en'));
  return { actions, warnings };
}

/** Review of exact prepared backend plan. No grants/nonces or inferred start permission. */
export function buildPlanReview(plan, previous) {
  const warnings = [];
  if (!supported(plan)) return { ready: false, needsNewReview: true, actions: [], warnings: ['unsupported_schema_or_backend'] };
  const validIdentity = !!text(plan.planId) && Number.isSafeInteger(plan.planRevision) && plan.planRevision > 0 && !!text(plan.planHash);
  const changed = !!previous && (plan.planId !== previous.planId || plan.planRevision !== previous.planRevision || plan.planHash !== previous.planHash);
  if (!validIdentity) warnings.push('missing_exact_plan_binding');
  if (changed) warnings.push('plan_changed_review_again');
  const actions = rows(plan.availableActions, warnings, 'actions').filter(action =>
    validIdentity && action.type === 'start' && action.available === true && action.userOnly === true &&
    text(action.id) && action.planRevision === plan.planRevision && action.planHash === plan.planHash && action.planId === plan.planId
  ).map(action => ({ id: text(action.id), type: 'start', planId: text(plan.planId), planRevision: plan.planRevision, planHash: text(plan.planHash) }));
  const section = name => rows(plan[name], warnings, name).map(value => ({ id: text(value.id), label: text(value.label ?? value.name), summary: text(value.summary) }));
  const sections = { roster: section('roster'), tasks: section('tasks'), routes: section('routes'), rights: section('rights'), gates: section('gates') };
  return { planId: text(plan.planId), planRevision: plan.planRevision ?? null, planHash: text(plan.planHash),
    ready: validIdentity && plan.ready === true && actions.length > 0 && !warnings.some(value => value.startsWith('truncated_') || value.startsWith('invalid_')),
    needsNewReview: !validIdentity || !previous || changed, actions, sections, warnings };
}

/** Native receipts require explicit provenance; legacy accepted means transport only. */
export function buildMessageView(message, capabilities = {}) {
  const value = record(message) ? message : {};
  const warnings = [];
  const native = value.evidenceSource === 'native' && capabilities.nativeReceipts === true;
  let delivery = ['accepted', 'pending', 'unknown', 'failed'].includes(value.status) ? value.status : 'unknown';
  const timestamp = at => typeof at === 'number' && Number.isFinite(at) && at >= 0;
  if (native && timestamp(value.readAt) && capabilities.readReceipts === true) delivery = 'read';
  else if (native && timestamp(value.deliveredAt) && capabilities.deliveryReceipts === true) delivery = 'delivered';
  else if (value.readAt != null || value.deliveredAt != null) warnings.push('unverified_native_receipt');
  if (typeof value.content === 'string' && value.content.length > 2000) warnings.push('truncated_content');
  return { id: text(value.id), from: text(value.from), target: text(value.target), content: text(value.content),
    delivery, readAt: delivery === 'read' ? value.readAt : null,
    deliveredAt: native && capabilities.deliveryReceipts === true && timestamp(value.deliveredAt) ? value.deliveredAt : null,
    processed: native && capabilities.processedReceipts === true && timestamp(value.processedAt),
    transportOnly: !native, warnings };
}

/** Retry pause/stop once with refreshed revision if background telemetry bumped run.revision. */
export async function callRunControl(call, action, targetRun) {
  try {
    return await call(action, { id: targetRun.id, expectedRevision: targetRun.revision });
  } catch (err) {
    if (!String(err?.message ?? err).includes('STALE_REVISION')) throw err;
    const fresh = await call('run_status', { id: targetRun.id, summary: true });
    const key = action === 'pause_run' ? 'pause' : 'stop';
    if (fresh?.actions?.[key]?.allowed !== true || !fresh?.run?.revision) throw err;
    return await call(action, { id: targetRun.id, expectedRevision: fresh.run.revision });
  }
}
