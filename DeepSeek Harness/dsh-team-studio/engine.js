import { createHash, randomUUID } from 'node:crypto';
import { nativeWaitingInputSchema } from './definitions.js';

/** Pure single-host workflow execution. All model, filesystem and child-agent
 * work belongs to executeNode; it MUST settle only after its descendants drain.
 * No callback is awaited while an engine state lock is held. */
const TYPES = new Set(['start', 'role', 'team', 'artifact', 'condition', 'parallel', 'join', 'approval', 'subflow', 'end']);
const EXTERNAL = new Set(['role', 'team', 'artifact', 'subflow']);
const TERMINAL_RUN = new Set(['succeeded', 'failed', 'cancelled']);
const TERMINAL_NODE = new Set(['succeeded', 'failed', 'skipped', 'cancelled']);
const FIELDS = new Set(['output', 'pass', 'approved', 'status', 'result', 'output.pass', 'output.approved', 'output.status', 'output.result']);
const KEY = /^[a-zA-Z0-9_-]+$/;
const UNKNOWN = 'UNCERTAIN_EFFECT:';
const MAX_JSON_BYTES = 128 * 1024;
const validId = value => typeof value === 'string' && value.length <= 180 && KEY.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value);
const copy = value => JSON.parse(JSON.stringify(value));
const describe = error => String(error?.message ?? error ?? 'Unknown execution failure').slice(0, 3000);
function error(code, message = code) { const result = new Error(message); result.code = code; return result; }
function canonical(value, seen = new Set(), depth = 0, count = { value: 0 }) {
  if (++count.value > 20000 || depth > 30) throw error('JSON_LIMIT', 'Workflow value exceeds nesting/entry limits');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (value && typeof value === 'object' && (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    if (seen.has(value)) throw error('NON_JSON_OUTPUT', 'Cyclic workflow value');
    seen.add(value);
    let encoded;
    if (Array.isArray(value)) {
      if (value.length > 2048) throw error('JSON_LIMIT');
      encoded = `[${Array.from(value, item => canonical(item, seen, depth + 1, count)).join(',')}]`;
    } else {
      if (Object.keys(value).some(key => ['__proto__', 'prototype', 'constructor'].includes(key)) || Object.getOwnPropertySymbols(value).length) throw error('NON_JSON_OUTPUT', 'Unsafe JSON key');
      encoded = `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key], seen, depth + 1, count)}`).join(',')}}`;
    }
    seen.delete(value); return encoded;
  }
  throw error('NON_JSON_OUTPUT', 'Workflow values must be finite JSON, without undefined/functions/runtime handles');
}
function hash(value) { return createHash('sha256').update(canonical(value)).digest('hex'); }
function json(value) {
  const encoded = canonical(value);
  if (Buffer.byteLength(encoded) > MAX_JSON_BYTES) throw error('OUTPUT_TOO_LARGE');
  return JSON.parse(encoded);
}
function bounded(value, fallback, min, max, name) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) throw error('INVALID_LIMIT', `${name} must be an integer ${min}..${max}`);
  return result;
}
function cancelled(reason, signal) { return signal.aborted || reason?.name === 'AbortError' || reason?.code === 'ABORT_ERR' || reason?.cancelled === true; }
function append(run, type, fields = {}) { run.events = [...(run.events ?? []), { type, at: Date.now(), ...fields }].slice(-512); }
function conditionValue(output, field) {
  if (field === undefined || field === 'output') return output;
  if (!FIELDS.has(field)) throw error('INVALID_CONDITION_FIELD');
  const key = field.startsWith('output.') ? field.slice(7) : field;
  return output !== null && typeof output === 'object' && Object.hasOwn(output, key) ? output[key] : undefined;
}
function condition(node, run) {
  const config = node.config ?? {};
  const source = run.nodes[config.sourceNodeId];
  if (!source || source.status !== 'succeeded') throw error('CONDITION_INPUT_UNAVAILABLE', `Condition ${node.id} requires successful ${config.sourceNodeId}`);
  const value = conditionValue(source.output, config.field);
  if (config.operator === 'truthy') return Boolean(value);
  if (config.operator === 'equals') return value !== undefined && canonical(value) === canonical(config.value ?? null);
  if (config.operator === 'contains') {
    if (typeof value === 'string') return typeof config.value === 'string' && value.includes(config.value);
    if (Array.isArray(value)) return value.some(item => canonical(item) === canonical(config.value ?? null));
    return false;
  }
  throw error('INVALID_CONDITION_OPERATOR');
}
function compile(workflow) {
  if (!workflow || !Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges) || !workflow.nodes.length || workflow.nodes.length > 256) throw error('INVALID_WORKFLOW');
  const nodes = new Map(); const incoming = new Map(); const outgoing = new Map();
  for (const node of workflow.nodes) {
    if (!node || !validId(node.id) || nodes.has(node.id) || !TYPES.has(node.type)) throw error('INVALID_NODE', 'Unknown/duplicate node type or invalid id');
    if (node.config !== undefined && (!node.config || typeof node.config !== 'object' || Array.isArray(node.config))) throw error('INVALID_NODE_CONFIG');
    if (node.config?.maxAttempts !== undefined) bounded(node.config.maxAttempts, 1, 1, 5, 'maxAttempts');
    if (node.type === 'condition' && (node.config?.field !== undefined && !FIELDS.has(node.config.field))) throw error('INVALID_CONDITION_FIELD');
    if (node.type === 'end' && node.config?.verdict !== undefined && !['succeeded', 'failed'].includes(node.config.verdict)) throw error('INVALID_END_VERDICT');
    nodes.set(node.id, node); incoming.set(node.id, []); outgoing.set(node.id, []);
  }
  const edgeIds = new Set();
  for (const edge of workflow.edges) {
    if (!edge || !validId(edge.id) || edgeIds.has(edge.id) || !nodes.has(edge.source) || !nodes.has(edge.target) || !['always', 'pass', 'fail'].includes(edge.when ?? 'always')) throw error('INVALID_EDGE');
    if ((edge.when === 'pass' || edge.when === 'fail') && !['condition', 'approval'].includes(nodes.get(edge.source).type)) throw error('INVALID_BRANCH', 'pass/fail edges require a condition or approval source');
    edgeIds.add(edge.id); incoming.get(edge.target).push(edge); outgoing.get(edge.source).push(edge);
  }
  const starts = [...nodes.values()].filter(node => node.type === 'start');
  const ends = [...nodes.values()].filter(node => node.type === 'end');
  if (starts.length !== 1 || !ends.length || incoming.get(starts[0].id).length || ends.some(node => outgoing.get(node.id).length)) throw error('INVALID_BOUNDARY', 'Exactly one input start and at least one terminal end are required');
  const degree = new Map([...incoming].map(([id, edges]) => [id, edges.length]));
  const queue = [...degree].filter(([, count]) => count === 0).map(([id]) => id); const order = [];
  while (queue.length) {
    const id = queue.shift(); order.push(id);
    for (const edge of outgoing.get(id)) { degree.set(edge.target, degree.get(edge.target) - 1); if (degree.get(edge.target) === 0) queue.push(edge.target); }
  }
  if (order.length !== nodes.size) throw error('CYCLIC_WORKFLOW', 'Workflow must be a DAG; use bounded retries rather than cyclic edges');
  const reached = new Set([starts[0].id]);
  for (const id of order) if (reached.has(id)) for (const edge of outgoing.get(id)) reached.add(edge.target);
  if (reached.size !== nodes.size) throw error('UNREACHABLE_NODE');
  const leadsToEnd = new Set(ends.map(node => node.id));
  for (const id of [...order].reverse()) if (outgoing.get(id).some(edge => leadsToEnd.has(edge.target))) leadsToEnd.add(id);
  if (leadsToEnd.size !== nodes.size) throw error('DEAD_END_NODE');
  for (const node of nodes.values()) if (node.type === 'condition') {
    const sourceId = node.config?.sourceNodeId;
    if (!nodes.has(sourceId) || sourceId === node.id || !['equals', 'contains', 'truthy'].includes(node.config?.operator)) throw error('INVALID_CONDITION');
    const ancestors = new Set(); const stack = incoming.get(node.id).map(edge => edge.source);
    while (stack.length) { const id = stack.pop(); if (ancestors.has(id)) continue; ancestors.add(id); stack.push(...incoming.get(id).map(edge => edge.source)); }
    if (!ancestors.has(sourceId)) throw error('INVALID_CONDITION_SOURCE', 'Condition source must be an upstream dependency');
  }
  for (const node of nodes.values()) if (node.type === 'approval') {
    const branches = outgoing.get(node.id).map(edge => edge.when ?? 'always');
    if (branches.some(when => when !== 'always') && (!branches.includes('pass') || !branches.includes('fail'))) throw error('INVALID_APPROVAL_BRANCHES', 'Branched approval must define both pass and fail paths');
  }
  return { nodes, incoming, outgoing, order };
}
export { compile as compileWorkflowGraph };

export class WorkflowEngine {
  constructor({ store, executeNode, maxParallel = 3, onChange } = {}) {
    if (!store || typeof executeNode !== 'function') throw error('INVALID_ENGINE_OPTIONS');
    this.store = store; this.executeNode = executeNode; this.maxParallel = bounded(maxParallel, 3, 1, 8, 'maxParallel'); this.onChange = onChange;
    this.contexts = new Map(); this.activeCount = 0; this.closed = false; this.pumpRequested = false; this.pumpPromise = null; this.cursor = 0;
  }
  get(runId) { return copy(this.store.get('runs', runId)); }
  _stageFloorMs(run, node) {
    const baseSeconds = Number(run.snapshot?.team?.limits?.timeoutSeconds ?? 180) || 180;
    if (run.snapshot?.executionBackend?.id !== 'session-first-v1') return baseSeconds * 1000;
    if (baseSeconds < 60) return baseSeconds * 1000;
    const readOnly = Boolean(node?.config?.readOnly) || (run.snapshot?.team?.policy?.mode ?? 'analysis') === 'analysis';
    return Math.max(baseSeconds, readOnly ? 900 : 1800) * 1000;
  }
  _runBudgetMs(run) {
    const baseSeconds = Number(run.snapshot?.team?.limits?.timeoutSeconds ?? 180) || 180;
    if (run.snapshot?.executionBackend?.id !== 'session-first-v1') return baseSeconds * 1000;
    const wfNodes = run.snapshot?.workflow?.nodes ?? [];
    const externalNodes = wfNodes.filter(node => EXTERNAL.has(node.type));
    if (!externalNodes.length) return this._stageFloorMs(run, null);
    return externalNodes.reduce((sum, node) => sum + this._stageFloorMs(run, node), 0);
  }
  _context(runId) {
    if (!validId(runId)) throw error('INVALID_RUN_ID');
    let ctx = this.contexts.get(runId);
    if (!ctx) {
      const run = this.get(runId);
      ctx = { id: runId, epoch: 0, intent: 'idle', started: false, active: new Map(), lock: Promise.resolve(), graph: null, remainingMs: this._runBudgetMs(run) };
      this.contexts.set(runId, ctx);
    }
    return ctx;
  }
  _lock(ctx, fn) {
    const result = ctx.lock.then(fn);
    ctx.lock = result.catch(() => {});
    return result;
  }
  _notify(run) {
    if (!this.onChange) return;
    try { const result = this.onChange(copy(run)); if (result?.catch) result.catch(() => {}); } catch { /* observation cannot change execution authority */ }
  }
  async _mutate(ctx, change) {
    for (let tries = 0; tries < 8; tries++) {
      const current = this.get(ctx.id);
      try {
        const updated = await this.store.updateRun(ctx.id, current.revision, record => {
          const next = copy(record); change(next); next.updatedAt = Date.now(); return next;
        });
        const result = updated ?? this.get(ctx.id); this._notify(result); return result;
      } catch (reason) {
        if (!/STALE|CONFLICT|REVISION/i.test(`${reason?.code ?? ''} ${reason?.message ?? ''}`) || tries === 7) throw reason;
      }
    }
  }
  _limits(run) {
    const config = run.snapshot?.team?.limits ?? {};
    return { parallel: bounded(config.maxParallel, this.maxParallel, 1, 8, 'run.maxParallel'), steps: bounded(config.maxSteps, 24, 1, 500, 'maxSteps'), attempts: bounded(config.maxAttempts, 1, 1, 5, 'maxAttempts') };
  }
  _safe(run, node) {
    // Artifact publication can write project files. Fencing pause/stop suppresses
    // late callbacks, so mark uncertainty before aborting rather than relying on
    // the adapter's later error to survive that fence. Require reconciliation
    // conservatively even when cancellation may have preceded the first write.
    if ((run.deliveryReceipts ?? []).some(receipt => receipt.nodeId === node.id && receipt.attemptId === run.nodes[node.id]?.attemptId && receipt.status !== 'accepted')) return false;
    if ((run.effectReceipts ?? []).some(effect => effect.nodeId === node.id && effect.attemptId === run.nodes[node.id]?.attemptId && effect.status !== 'completed')) return false;
    if (node.type === 'artifact') return node.config?.openspec !== true;
    return (node.type === 'role' && node.config?.readOnly === true) || (run.snapshot?.team?.policy?.mode ?? 'analysis') === 'analysis';
  }
  _inputs(run, node, graph) {
    const inputs = {}; const provenance = [];
    for (const edge of graph.incoming.get(node.id)) {
      const state = run.nodes[edge.source];
      if (this._edgeActive(edge, run)) {
        inputs[edge.source] = state.output ?? null;
        provenance.push({ source: edge.source, attemptId: state.attemptId ?? null, inputHash: state.inputHash ?? null, outputHash: hash(state.output ?? null) });
      }
    }
    const inputHash = hash({ version: 1, runId: run.id, runInputHash: run.inputHash, node: { id: node.id, type: node.type, config: node.config ?? {} }, provenance });
    return { inputs: json(inputs), inputHash };
  }
  _edgeActive(edge, run) {
    const state = run.nodes[edge.source];
    if (state?.status !== 'succeeded') return false;
    if (state.decision) {
      if (state.decision.approved) return (edge.when ?? 'always') !== 'fail';
      return edge.when === 'fail'; // A rejection never opens an unconditional implementation path.
    }
    return (edge.when ?? 'always') === 'always' || Boolean(state.output?.pass) === (edge.when === 'pass');
  }
  _ready(run, node, graph) {
    if (run.nodes[node.id]?.status !== 'pending') return 'no';
    const edges = graph.incoming.get(node.id);
    if (!edges.length) return node.type === 'start' ? 'ready' : 'skip';
    if (edges.some(edge => !TERMINAL_NODE.has(run.nodes[edge.source]?.status))) return 'no';
    return edges.some(edge => this._edgeActive(edge, run)) ? 'ready' : 'skip';
  }
  _fence(ctx, intent, message) {
    ctx.epoch++; ctx.intent = intent; this._disarmTimer(ctx);
    for (const handle of ctx.active.values()) handle.controller.abort(error('ENGINE_CANCELLED', message));
    return ctx.epoch;
  }
  _disarmTimer(ctx) {
    if (ctx.timer) { clearTimeout(ctx.timer); ctx.timer = null; ctx.remainingMs = Math.max(0, ctx.remainingMs - (Date.now() - ctx.timerAt)); }
  }
  _armTimer(ctx) {
    if (ctx.timer || ctx.intent !== 'active' || ctx.externalWait) return;
    ctx.timerAt = Date.now();
    ctx.timer = setTimeout(() => { ctx.timer = null; ctx.remainingMs = 0; void this._fail(ctx, 'Run execution time limit reached', 'failed').catch(() => {}); }, Math.max(1, ctx.remainingMs));
    ctx.timer.unref?.();
  }
  setExternalWait(runId, waiting) {
    const ctx = this.contexts.get(runId);
    if (!ctx) return;
    ctx.externalWait = Boolean(waiting);
    if (ctx.externalWait) this._disarmTimer(ctx);
    else if (ctx.intent === 'active' && this.get(runId)?.status !== 'waiting_input') this._armTimer(ctx);
  }
  touchActivity(runId, minRemainingMs) {
    const ctx = this.contexts.get(runId);
    if (!ctx || ctx.intent !== 'active') return;
    const run = this.store.table?.('runs')?.get(runId) ?? this.get(runId);
    if (!run || run.snapshot?.executionBackend?.id !== 'session-first-v1') return;
    const activeNode = [...ctx.active.values()][0]?.node ?? null;
    const floor = Number.isFinite(minRemainingMs) && minRemainingMs > 0
      ? minRemainingMs
      : this._stageFloorMs(run, activeNode);
    const hadTimer = Boolean(ctx.timer);
    if (hadTimer) this._disarmTimer(ctx);
    if (ctx.remainingMs < floor) ctx.remainingMs = floor;
    if (hadTimer && !ctx.externalWait) this._armTimer(ctx);
  }
  async start(runId) {
    if (this.closed) throw error('ENGINE_CLOSED');
    const ctx = this._context(runId);
    const result = await this._lock(ctx, async () => {
      const run = this.get(runId);
      if (ctx.started || TERMINAL_RUN.has(run.status) || ['paused', 'recovery_required'].includes(run.status)) return run;
      if (run.status !== 'queued') throw error('RECOVERY_REQUIRED', 'This engine does not own the persisted execution; recover and manually resume it');
      try { ctx.graph = compile(run.snapshot.workflow); this._limits(run); }
      catch (reason) { const failed = await this.store.finishRun(runId, 'failed', undefined, describe(reason)); this._notify(failed ?? this.get(runId)); return this.get(runId); }
      const startEpoch = ctx.epoch;
      const updated = await this._mutate(ctx, record => {
        if (record.status !== 'queued') throw error('RUN_ALREADY_STARTED');
        const nodeIds = [...ctx.graph.nodes.keys()];
        if (Object.keys(record.nodes).some(id => !ctx.graph.nodes.has(id))) throw error('INVALID_NODE_STATE');
        for (const id of nodeIds) record.nodes[id] ??= { status: 'pending', attempt: 0 };
        record.status = 'running'; append(record, 'run_started');
      });
      if (ctx.epoch !== startEpoch || ['stop', 'pause', 'failure', 'recovery'].includes(ctx.intent)) return updated;
      ctx.started = true; ctx.intent = 'active'; ctx.epoch++; this._armTimer(ctx); return updated;
    });
    this._requestPump(); return result;
  }
  _requestPump() {
    if (this.closed) return;
    this.pumpRequested = true;
    if (this.pumpPromise) return;
    this.pumpPromise = Promise.resolve().then(async () => {
      while (this.pumpRequested && !this.closed) {
        this.pumpRequested = false;
        const contexts = [...this.contexts.values()];
        if (!contexts.length) break;
        const start = this.cursor++ % contexts.length;
        for (let index = 0; index < contexts.length; index++) {
          const ctx = contexts[(start + index) % contexts.length];
          if (ctx.intent !== 'active') continue;
          try { if (await this._lock(ctx, () => this._advance(ctx))) this.pumpRequested = true; }
          catch (reason) { await this._fail(ctx, describe(reason), 'failed').catch(() => {}); }
        }
      }
    }).finally(() => { this.pumpPromise = null; if (this.pumpRequested && !this.closed) this._requestPump(); });
  }
  _activationCount(run) { return Object.values(run.nodes).reduce((sum, state) => sum + state.attempt, 0); }
  async _activate(ctx, node, external) {
    const run = this.get(ctx.id); const binding = this._inputs(run, node, ctx.graph);
    const attemptId = `attempt-${randomUUID()}`; const epoch = ctx.epoch;
    if (this._activationCount(run) >= this._limits(run).steps) throw error('STEP_LIMIT', 'Workflow activation limit reached');
    if (run.nodes[node.id].attempt >= 500) throw error('ATTEMPT_LIMIT', 'At most 500 recorded attempts per node; create an explicit new run after reconciliation');
    let handle;
    if (external) {
      if (run.snapshot?.executionBackend?.id === 'session-first-v1') {
        const floor = this._stageFloorMs(run, node);
        const hadTimer = Boolean(ctx.timer);
        if (hadTimer) this._disarmTimer(ctx);
        if (ctx.remainingMs < floor) ctx.remainingMs = floor;
        if (hadTimer && !ctx.externalWait) this._armTimer(ctx);
      }
      let resolveDone;
      handle = { node, attemptId, inputHash: binding.inputHash, epoch, controller: new AbortController(), done: new Promise(resolve => { resolveDone = resolve; }), resolveDone };
      ctx.active.set(node.id, handle); this.activeCount++;
    }
    try {
      await this._mutate(ctx, record => {
        if (ctx.epoch !== epoch || ctx.intent !== 'active' || record.nodes[node.id].status !== 'pending') throw error('ACTIVATION_FENCED');
        record.nodes[node.id] = { status: node.type === 'approval' ? 'waiting_input' : 'running', attempt: record.nodes[node.id].attempt + 1, attemptId, inputHash: binding.inputHash };
        append(record, 'node_started', { nodeId: node.id, attemptId, inputHash: binding.inputHash });
      });
    } catch (reason) {
      if (handle) { ctx.active.delete(node.id); this.activeCount--; handle.resolveDone(); }
      throw reason;
    }
    if (external) {
      void Promise.resolve().then(async () => {
        if (handle.controller.signal.aborted || ctx.epoch !== epoch || ctx.intent !== 'active') return;
        let value, failure;
        try { value = await this.executeNode({ run: this.get(ctx.id), node: copy(node), attemptId, inputHash: binding.inputHash, inputs: copy(binding.inputs), signal: handle.controller.signal, waitForInput: metadata => this._waitForInput(ctx, handle, metadata) }); }
        catch (reason) { failure = reason; }
        try { await this._settle(ctx, handle, value, failure); }
        catch (reason) { await this._fail(ctx, describe(reason), 'failed').catch(() => {}); }
      }).finally(() => {
        if (ctx.active.get(node.id) === handle) ctx.active.delete(node.id);
        this.activeCount--; handle.resolveDone(); this._requestPump();
      });
      return;
    }
    if (node.type === 'approval') return;
    const current = this.get(ctx.id);
    let output;
    if (node.type === 'start') output = { task: current.snapshot.item.description ?? current.snapshot.item.title ?? '', criteria: current.snapshot.item.criteria ?? '', context: current.snapshot.item.context ?? { text: '', files: [] } };
    else if (node.type === 'condition') output = { pass: condition(node, current) };
    else if (node.type === 'end') output = { nodes: Object.fromEntries(ctx.graph.order.filter(id => id !== node.id && current.nodes[id].status === 'succeeded').map(id => [id, current.nodes[id].output ?? null])) };
    else output = binding.inputs; // parallel and join are control/data forwarding nodes.
    const safe = json(output);
    await this._mutate(ctx, record => {
      const state = record.nodes[node.id];
      if (ctx.epoch !== epoch || ctx.intent !== 'active' || state.attemptId !== attemptId || state.inputHash !== binding.inputHash) return;
      state.status = 'succeeded'; state.output = safe;
      if (node.type === 'end' && node.config?.verdict === 'failed') record.result = safe;
      append(record, 'node_succeeded', { nodeId: node.id, attemptId, inputHash: binding.inputHash });
    });
    if (node.type === 'end' && node.config?.verdict === 'failed') await this._beginFailure(ctx, String(node.config.message ?? 'Workflow rejected by terminal verdict').slice(0, 3000), 'failed');
  }
  /** Trusted callback seam only: holds the live external handle, never a JSON/RPC capability. */
  async _waitForInput(ctx, handle, metadata) {
    if (handle.node.type !== 'team') throw error('INVALID_NATIVE_PLAN_NODE');
    const waitingInput = nativeWaitingInputSchema.parse(json(metadata));
    for (const [field, expected] of Object.entries({ runId: ctx.id, nodeId: handle.node.id, attemptId: handle.attemptId, inputHash: handle.inputHash })) {
      if (waitingInput.binding[field] !== expected) throw error('NATIVE_PLAN_BINDING_MISMATCH');
    }
    if (handle.waiter) throw error('NATIVE_PLAN_ALREADY_STAGED');
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    promise.catch(() => {}); // Abort/persistence can reject before the staging ACK returns.
    const waiter = { status: 'staging', waitingInput, resolve: value => { if (waiter.status === 'settled') return; waiter.status = 'settled'; resolve(value); }, reject: reason => { if (waiter.status === 'settled') return; waiter.status = 'settled'; reject(reason); } };
    handle.waiter = waiter;
    const abort = () => waiter.reject(handle.controller.signal.reason ?? error('ENGINE_CANCELLED'));
    handle.controller.signal.addEventListener('abort', abort, { once: true });
    try {
      if (handle.controller.signal.aborted) throw handle.controller.signal.reason;
      await this._lock(ctx, async () => {
        if (!this._matches(ctx, handle, this.get(ctx.id))) throw error('NATIVE_PLAN_FENCED');
        await this._mutate(ctx, record => {
          if (!this._matches(ctx, handle, record) || record.nodes[handle.node.id].status !== 'running') throw error('NATIVE_PLAN_FENCED');
          const state = record.nodes[handle.node.id];
          if (state.waitingInput || state.nativePlanDecision) throw error('NATIVE_PLAN_ALREADY_STAGED');
          state.waitingInput = copy(waitingInput); state.status = 'waiting_input';
          append(record, 'native_plan_waiting_input', { nodeId: handle.node.id, attemptId: handle.attemptId, inputHash: handle.inputHash });
        });
        if (handle.controller.signal.aborted || !this._matches(ctx, handle, this.get(ctx.id))) throw error('NATIVE_PLAN_FENCED');
        waiter.status = 'waiting'; this._requestPump();
      });
      return await promise;
    } catch (reason) {
      const failure = handle.controller.signal.aborted || ctx.epoch !== handle.epoch || ctx.intent !== 'active' || ['NATIVE_PLAN_FENCED', 'NATIVE_PLAN_ALREADY_STAGED', 'NATIVE_PLAN_REJECTED'].includes(reason?.code)
        ? reason : Object.assign(error('EXTERNAL_EFFECT_UNCERTAIN', `Native plan persistence outcome is unconfirmed: ${describe(reason)}`), { uncertain: true });
      waiter.reject(failure); throw failure;
    } finally { handle.controller.signal.removeEventListener('abort', abort); }
  }
  _matches(ctx, handle, run) {
    const state = run.nodes[handle.node.id];
    const activeState = state?.status === 'running' || (handle.node.type === 'team' && state?.status === 'waiting_input' && state.waitingInput?.kind === 'team-plan');
    return ctx.epoch === handle.epoch && ctx.intent === 'active' && ['running', 'waiting_input'].includes(run.status) && activeState && state.attemptId === handle.attemptId && state.inputHash === handle.inputHash;
  }
  _failuresSinceResume(run, nodeId) {
    let count = 0;
    for (const event of [...(run.events ?? [])].reverse()) { if (event.type === 'run_resumed') break; if (event.type === 'node_failed' && event.nodeId === nodeId) count++; }
    return count;
  }
  async _settle(ctx, handle, result, failure) {
    await this._lock(ctx, async () => {
      let run = this.get(ctx.id);
      if (!this._matches(ctx, handle, run)) return;
      const expectedHash = this._inputs(run, handle.node, ctx.graph).inputHash;
      if (expectedHash !== handle.inputHash) { await this._beginFailure(ctx, 'STALE_INPUT: inputs changed during execution', 'recovery_required', handle.node.id); return; }
      if (failure) {
        // Audit failures may abort an otherwise read-only Agent. Explicit
        // uncertainty must win over cancellation classification, never retry.
        if (failure.uncertain === true || failure.code === 'EXTERNAL_EFFECT_UNCERTAIN') {
          await this._beginFailure(ctx, `${UNKNOWN} ${describe(failure)}`, 'recovery_required', handle.node.id); return;
        }
        if (cancelled(failure, handle.controller.signal)) {
          if (!this._safe(run, handle.node)) await this._beginFailure(ctx, `${UNKNOWN} Execution cancelled: ${describe(failure)}`, 'recovery_required', handle.node.id);
          else await this._beginFailure(ctx, `Execution cancelled: ${describe(failure)}`, 'cancelled');
          return;
        }
        const uncertain = failure?.uncertain === true || failure?.code === 'EXTERNAL_EFFECT_UNCERTAIN' || (!this._safe(run, handle.node) && failure?.retrySafe !== true);
        if (uncertain) { await this._beginFailure(ctx, `${UNKNOWN} ${describe(failure)}`, 'recovery_required', handle.node.id); return; }
        const maxAttempts = bounded(handle.node.config?.maxAttempts, this._limits(run).attempts, 1, 5, 'maxAttempts');
        const retry = this._failuresSinceResume(run, handle.node.id) + 1 < maxAttempts;
        await this._mutate(ctx, record => {
          const state = record.nodes[handle.node.id]; state.status = retry ? 'pending' : 'failed'; state.error = describe(failure);
          append(record, 'node_failed', { nodeId: handle.node.id, attemptId: handle.attemptId, inputHash: handle.inputHash, detail: state.error });
        });
        if (!retry) await this._beginFailure(ctx, describe(failure), 'failed');
        return;
      }
      if (run.nodes[handle.node.id].waitingInput && run.nodes[handle.node.id].nativePlanDecision?.approved !== true) {
        await this._beginFailure(ctx, 'Native team plan has no durable user approval', 'failed'); return;
      }
      if (!result || typeof result !== 'object' || !Object.hasOwn(result, 'output')) throw error('INVALID_NODE_RESULT', 'executeNode must return {output, artifacts?}');
      const output = json(result.output);
      if (result.artifacts !== undefined && (!Array.isArray(result.artifacts) || result.artifacts.length > 32)) throw error('INVALID_ARTIFACTS');
      for (const artifact of result.artifacts ?? []) {
        run = this.get(ctx.id);
        if (!this._matches(ctx, handle, run)) return;
        if (!artifact || typeof artifact !== 'object') throw error('INVALID_ARTIFACT');
        for (const [key, expected] of Object.entries({ runId: run.id, nodeId: handle.node.id, attemptId: handle.attemptId, inputHash: handle.inputHash })) {
          if (artifact[key] !== undefined && artifact[key] !== expected) throw error('ARTIFACT_BINDING_MISMATCH');
        }
        if (typeof artifact.content !== 'string' || Buffer.byteLength(artifact.content) > 100 * 1024) throw error('INVALID_ARTIFACT_CONTENT');
        await this.store.putArtifact({ ...copy(artifact), runId: run.id, nodeId: handle.node.id, attemptId: handle.attemptId, inputHash: handle.inputHash });
      }
      await this._mutate(ctx, record => {
        if (!this._matches(ctx, handle, record)) return;
        if (this._inputs(record, handle.node, ctx.graph).inputHash !== handle.inputHash) throw error('STALE_INPUT');
        const state = record.nodes[handle.node.id]; state.status = 'succeeded'; state.output = output;
        append(record, 'node_succeeded', { nodeId: handle.node.id, attemptId: handle.attemptId, inputHash: handle.inputHash });
      });
    });
  }
  async _advance(ctx) {
    let run = this.get(ctx.id);
    if (ctx.intent !== 'active' || !['running', 'waiting_input'].includes(run.status)) return false;
    let changed = false; let launched = false;
    for (const nodeId of ctx.graph.order) {
      if (ctx.intent !== 'active') break;
      run = this.get(ctx.id); const node = ctx.graph.nodes.get(nodeId); const ready = this._ready(run, node, ctx.graph);
      if (ready === 'skip') {
        await this._mutate(ctx, record => { record.nodes[nodeId].status = 'skipped'; append(record, 'node_skipped', { nodeId }); }); changed = true;
      } else if (ready === 'ready') {
        if (EXTERNAL.has(node.type)) {
          if (launched || this.activeCount >= this.maxParallel || ctx.active.size >= this._limits(run).parallel) continue;
          launched = true;
        }
        await this._activate(ctx, node, EXTERNAL.has(node.type)); changed = true;
      }
    }
    run = this.get(ctx.id);
    if (ctx.intent !== 'active') return changed;
    if (Object.values(run.nodes).every(state => TERMINAL_NODE.has(state.status)) && !ctx.active.size) {
      const failed = Object.values(run.nodes).find(state => state.status === 'failed' || state.status === 'cancelled');
      const ends = [...ctx.graph.nodes.values()].filter(node => node.type === 'end' && run.nodes[node.id].status === 'succeeded');
      if (failed || !ends.length) { await this._beginFailure(ctx, failed?.error ?? 'Workflow ended without an active successful end node', 'failed'); return true; }
      const result = ends.length === 1 ? run.nodes[ends[0].id].output : Object.fromEntries(ends.map(node => [node.id, run.nodes[node.id].output]));
      ctx.intent = 'finished'; ctx.epoch++; this._disarmTimer(ctx);
      const finished = await this.store.finishRun(ctx.id, 'succeeded', json(result)); this._notify(finished ?? this.get(ctx.id)); return true;
    }
    const readyPending = [...ctx.graph.nodes.values()].some(node => this._ready(run, node, ctx.graph) === 'ready');
    const waiting = Object.values(run.nodes).some(state => state.status === 'waiting_input');
    const allActiveWaiting = [...ctx.active.values()].every(handle => handle.waiter?.status === 'waiting' && run.nodes[handle.node.id]?.status === 'waiting_input');
    const status = allActiveWaiting && !readyPending && waiting ? 'waiting_input' : 'running';
    if (status === 'waiting_input') this._disarmTimer(ctx);
    if (status !== run.status) { await this._mutate(ctx, record => { record.status = status; append(record, status === 'waiting_input' ? 'run_waiting_input' : 'run_running'); }); changed = true; }
    if (status !== 'waiting_input') this._armTimer(ctx);
    if (!ctx.active.size && !readyPending && !waiting && Object.values(run.nodes).some(state => state.status === 'pending')) await this._beginFailure(ctx, 'Workflow stalled with unresolved dependencies', 'failed');
    return changed;
  }
  async _decideNativePlan(ctx, run, node, state, { attemptId, inputHash, approved, content, planHash, planRevision, expectedRevision }) {
    const waiting = state.waitingInput;
    // Optional for trusted engine callers; the public service requires both.
    // Check inside the lock, not just before the asynchronous decision queue.
    const checkReview = record => {
      const current = record.nodes[node.id].waitingInput;
      if ((planHash !== undefined || planRevision !== undefined) && (current?.planHash !== planHash || current?.planRevision !== planRevision || current?.needsNewReview === true || (expectedRevision !== undefined && record.revision !== expectedRevision))) throw Object.assign(error('STALE_PLAN_REVIEW', 'Review the current native plan again'), { needsNewReview: true });
    };
    checkReview(run);
    if (state.nativePlanDecision) {
      const previous = state.nativePlanDecision;
      if (previous.attemptId !== attemptId || previous.inputHash !== inputHash || previous.planHash !== waiting.planHash || previous.planRevision !== waiting.planRevision) throw error('STALE_APPROVAL');
      if (previous.approved === approved) return run;
      throw error('DECISION_ALREADY_RECORDED');
    }
    const handle = ctx.active.get(node.id); const waiter = handle?.waiter;
    if (!handle || !waiter || waiter.status !== 'waiting' || ctx.intent !== 'active' || state.status !== 'waiting_input' || !this._matches(ctx, handle, run) || hash(waiter.waitingInput) !== hash(waiting)) throw error('APPROVAL_NOT_WAITING');
    const epoch = ctx.epoch;
    try {
      await this._mutate(ctx, record => {
        const current = record.nodes[node.id];
        checkReview(record);
        if (ctx.epoch !== epoch || ctx.intent !== 'active' || handle.controller.signal.aborted || current.status !== 'waiting_input' || current.attemptId !== attemptId || current.inputHash !== inputHash || hash(current.waitingInput) !== hash(waiting)) throw error('STALE_APPROVAL');
        current.nativePlanDecision = { approved, attemptId, inputHash, planHash: waiting.planHash, planRevision: waiting.planRevision, at: Date.now() };
        current.status = approved ? 'running' : 'failed';
        if (!approved) current.error = 'Native team plan rejected';
        record.status = 'running'; append(record, 'native_plan_decided', { nodeId: node.id, attemptId, inputHash, detail: approved ? 'approved' : 'rejected' });
      });
    } catch (reason) {
      if (ctx.epoch === epoch && ctx.intent === 'active' && !handle.controller.signal.aborted) waiter.reject(Object.assign(error('EXTERNAL_EFFECT_UNCERTAIN', `Native plan decision persistence outcome is unconfirmed: ${describe(reason)}`), { uncertain: true }));
      throw reason;
    }
    // This is the release boundary: no await between the final fence and resolve.
    if (ctx.epoch !== epoch || ctx.intent !== 'active' || handle.controller.signal.aborted || ctx.active.get(node.id) !== handle) throw error('STALE_APPROVAL');
    if (approved) {
      const latest = this.get(ctx.id); const current = latest.nodes[node.id];
      if (!this._matches(ctx, handle, latest) || current.nativePlanDecision?.approved !== true || current.nativePlanDecision.attemptId !== attemptId || current.nativePlanDecision.inputHash !== inputHash || current.nativePlanDecision.planHash !== waiting.planHash || current.nativePlanDecision.planRevision !== waiting.planRevision || !current.waitingInput || hash(current.waitingInput) !== hash(waiting) || this._inputs(latest, node, ctx.graph).inputHash !== inputHash) {
        waiter.reject(Object.assign(error('EXTERNAL_EFFECT_UNCERTAIN', 'Native plan changed during decision acknowledgement'), { uncertain: true }));
        throw error('STALE_APPROVAL');
      }
      this._armTimer(ctx); waiter.resolve({ approved: true, ...(content === undefined ? {} : { content }) });
    } else { waiter.reject(error('NATIVE_PLAN_REJECTED', 'Native team plan rejected')); await this._beginFailure(ctx, 'Native team plan rejected', 'failed'); }
    return this.get(ctx.id);
  }
  async decide({ runId, nodeId, attemptId, inputHash, approved, content, planHash, planRevision, expectedRevision } = {}) {
    if (typeof approved !== 'boolean' || typeof attemptId !== 'string' || typeof inputHash !== 'string') throw error('INVALID_DECISION');
    if (content !== undefined && (typeof content !== 'string' || content.length > 8000)) throw error('INVALID_DECISION_CONTENT');
    const ctx = this._context(runId);
    const result = await this._lock(ctx, async () => {
      const run = this.get(runId); const state = run.nodes[nodeId];
      ctx.graph ??= compile(run.snapshot.workflow);
      const node = ctx.graph.nodes.get(nodeId);
      if (!node || !(node.type === 'approval' || (node.type === 'team' && state?.waitingInput?.kind === 'team-plan')) || !state || state.attemptId !== attemptId || state.inputHash !== inputHash) throw error('STALE_APPROVAL', 'Approval attempt/input binding no longer matches');
      if (this._inputs(run, node, ctx.graph).inputHash !== inputHash) throw error('STALE_APPROVAL', 'Approval inputs changed');
      if (node.type === 'team') return this._decideNativePlan(ctx, run, node, state, { attemptId, inputHash, approved, content, planHash, planRevision, expectedRevision });
      if (state.decision) {
        if (state.decision.approved === approved && (state.decision.content ?? '') === (content ?? '')) return run;
        throw error('DECISION_ALREADY_RECORDED');
      }
      if (ctx.intent !== 'active' || state.status !== 'waiting_input' || !['running', 'waiting_input'].includes(run.status)) throw error('APPROVAL_NOT_WAITING');
      const decisionEpoch = ctx.epoch;
      const branchesOnRejection = ctx.graph.outgoing.get(nodeId).some(edge => edge.when === 'fail');
      await this._mutate(ctx, record => {
        const current = record.nodes[nodeId];
        if (ctx.epoch !== decisionEpoch || ctx.intent !== 'active' || current.attemptId !== attemptId || current.inputHash !== inputHash || current.status !== 'waiting_input') throw error('STALE_APPROVAL');
        current.decision = { approved, ...(content === undefined ? {} : { content }), attemptId, inputHash, at: Date.now() };
        current.status = approved || branchesOnRejection ? 'succeeded' : 'failed'; current.output = { approved, ...(content === undefined ? {} : { content }) };
        if (!approved && !branchesOnRejection) current.error = 'Approval rejected';
        record.status = 'running'; append(record, 'approval_decided', { nodeId, attemptId, inputHash, detail: approved ? 'approved' : 'rejected' });
      });
      if (!approved && !branchesOnRejection) await this._beginFailure(ctx, 'Approval rejected', 'failed'); else this._armTimer(ctx);
      return this.get(runId);
    });
    this._requestPump(); return result;
  }
  async _beginFailure(ctx, message, target, uncertainNodeId) {
    if (TERMINAL_RUN.has(this.get(ctx.id).status) || ['stop', 'failure'].includes(ctx.intent)) return;
    const epoch = this._fence(ctx, 'failure', message);
    await this._mutate(ctx, record => {
      record.status = target === 'recovery_required' ? 'recovery_required' : 'stopping'; record.error = message;
      this._cancelNodes(record, ctx, 'Cancelled after workflow failure');
      if (uncertainNodeId) { record.nodes[uncertainNodeId].status = 'cancelled'; record.nodes[uncertainNodeId].error = message; }
      append(record, 'run_failure', { detail: message });
    });
    this._finalize(ctx, epoch, target, message);
  }
  async _fail(ctx, message, target) { await this._lock(ctx, () => this._beginFailure(ctx, message, target)); }
  _finalize(ctx, epoch, target, message) {
    const pending = [...ctx.active.values()].map(handle => handle.done);
    const work = Promise.allSettled(pending).then(() => this._lock(ctx, async () => {
      if (ctx.epoch !== epoch) return this.get(ctx.id);
      const current = this.get(ctx.id);
      const uncertain = Object.values(current.nodes).some(state => state.error?.startsWith(UNKNOWN));
      if (target === 'recovery_required' || uncertain) {
        const run = await this._mutate(ctx, record => { record.status = 'recovery_required'; append(record, 'run_recovery_required', { detail: message }); });
        ctx.intent = 'recovery'; ctx.started = false; return run;
      }
      const run = await this.store.finishRun(ctx.id, target, undefined, message); ctx.intent = 'finished'; this._notify(run ?? this.get(ctx.id)); return this.get(ctx.id);
    }));
    ctx.finalizePromise = work;
    work.catch(() => {}); return work;
  }
  _cancelNodes(record, ctx, reason) {
    for (const [id, state] of Object.entries(record.nodes)) {
      if (!['running', 'waiting_input'].includes(state.status)) continue;
      const node = ctx.graph.nodes.get(id); const unsafe = state.status === 'running' && EXTERNAL.has(node.type) && !this._safe(record, node);
      state.status = 'cancelled'; state.error = unsafe ? `${UNKNOWN} ${reason}` : reason;
      append(record, 'node_interrupted', { nodeId: id, attemptId: state.attemptId, inputHash: state.inputHash, detail: state.error });
    }
  }
  async pause(runId) {
    const ctx = this._context(runId); const initial = this.get(runId);
    if (TERMINAL_RUN.has(initial.status) || initial.status === 'paused' || initial.status === 'recovery_required') return initial;
    if (ctx.pausePromise && ctx.intent === 'pause') return ctx.pausePromise;
    if (ctx.intent === 'stop' || ctx.intent === 'failure') return ctx.finalizePromise ?? this.get(runId);
    ctx.graph ??= compile(initial.snapshot.workflow);
    const epoch = this._fence(ctx, 'pause', 'Run paused');
    const pending = [...ctx.active.values()].map(handle => handle.done);
    ctx.pausePromise = (async () => {
      await this._lock(ctx, async () => {
        if (ctx.epoch !== epoch) return;
        await this._mutate(ctx, record => { record.status = 'pausing'; this._cancelNodes(record, ctx, 'Interrupted by pause'); append(record, 'run_pausing'); });
      });
      await Promise.allSettled(pending);
      return this._lock(ctx, async () => {
        if (ctx.epoch !== epoch || ctx.intent !== 'pause') return this.get(runId);
        const uncertain = Object.values(this.get(runId).nodes).some(state => state.error?.startsWith(UNKNOWN));
        const result = await this._mutate(ctx, record => { record.status = uncertain ? 'recovery_required' : 'paused'; append(record, uncertain ? 'run_recovery_required' : 'run_paused'); });
        if (uncertain) { ctx.intent = 'recovery'; ctx.started = false; }
        return result;
      });
    })();
    return ctx.pausePromise;
  }
  async resume(runId) {
    if (this.closed) throw error('ENGINE_CLOSED');
    const ctx = this._context(runId);
    const result = await this._lock(ctx, async () => {
      const run = this.get(runId);
      if (!['paused', 'recovery_required'].includes(run.status)) throw error('RUN_NOT_RESUMABLE');
      if (ctx.active.size) throw error('EXECUTIONS_STILL_DRAINING');
      if (Object.values(run.nodes).some(state => state.error?.startsWith(UNKNOWN))) throw error('RECOVERY_RECONCILIATION_REQUIRED', 'Host must reconcile the unknown effect and CAS-update its state before resume');
      ctx.graph = compile(run.snapshot.workflow); this._limits(run);
      ctx.epoch++; ctx.intent = 'active'; ctx.started = true; ctx.externalWait = false; ctx.finalizePromise = null; ctx.pausePromise = null; ctx.stopPromise = null;
      if (run.snapshot?.executionBackend?.id === 'session-first-v1') {
        ctx.remainingMs = Math.max(ctx.remainingMs, this._runBudgetMs(run));
      } else if (ctx.remainingMs <= 0) {
        ctx.remainingMs = this._runBudgetMs(run);
      }
      const updated = await this._mutate(ctx, record => {
        for (const state of Object.values(record.nodes)) if (state.status === 'cancelled') { state.status = 'pending'; delete state.error; delete state.output; delete state.decision; }
        record.status = 'running'; delete record.error; append(record, 'run_resumed');
      });
      this._armTimer(ctx); return updated;
    });
    this._requestPump(); return result;
  }
  async stop(runId) {
    const ctx = this._context(runId); const run = this.get(runId);
    if (TERMINAL_RUN.has(run.status)) return run;
    if (ctx.stopPromise) return ctx.stopPromise;
    if (ctx.intent === 'failure') return ctx.lock.then(() => ctx.finalizePromise ?? this.get(runId));
    ctx.graph ??= compile(run.snapshot.workflow);
    const epoch = this._fence(ctx, 'stop', 'Run stopped');
    ctx.stopPromise = (async () => {
      await this._lock(ctx, async () => {
        if (ctx.epoch !== epoch) return;
        await this._mutate(ctx, record => { record.status = 'stopping'; this._cancelNodes(record, ctx, 'Interrupted by stop'); append(record, 'run_stopping'); });
      });
      return this._finalize(ctx, epoch, 'cancelled', 'Run stopped');
    })();
    return ctx.stopPromise;
  }
  async recover() {
    const records = this.store.list('runs'); const recovered = [];
    for (const record of records) {
      if (TERMINAL_RUN.has(record.status)) continue;
      const ctx = this._context(record.id); ctx.graph = compile(record.snapshot.workflow);
      const epoch = this._fence(ctx, 'recovery', 'Host recovery requires manual resume');
      const pending = [...ctx.active.values()].map(handle => handle.done);
      await this._lock(ctx, async () => {
        await this._mutate(ctx, run => { this._cancelNodes(run, ctx, 'Interrupted by recovery'); run.status = 'recovery_required'; run.error = 'Host recovery requires manual resume; inspect effects before continuing'; append(run, 'run_recovery_required'); });
      });
      await Promise.allSettled(pending);
      if (ctx.epoch === epoch) { ctx.started = false; recovered.push(this.get(record.id)); }
    }
    return recovered;
  }
  async close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      const results = await Promise.allSettled([...this.contexts.values()].filter(ctx => ctx.started || ctx.active.size).map(ctx => this.stop(ctx.id)));
      if (this.pumpPromise) await this.pumpPromise;
      await Promise.allSettled([...this.contexts.values()].flatMap(ctx => [...ctx.active.values()].map(handle => handle.done)));
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, 'Workflow engine cleanup failed');
    })();
    return this.closePromise;
  }
}
