import { createNativeBudget } from './native-budget.js';

/** One trusted Host owner; no model tools, SDK copies or implicit request queues.
 * driver_usage.steps counts authorized/reserved attempts BEFORE awaited audit:
 * audit failure may prevent provider I/O, so it is not a provider-start counter.
 */
export function createNativeBudgetOwner({ ctx, onEvent = async () => {}, onLimit = () => {}, now }) {
  const actors = new Map(), runs = new Map(), groups = new Map(), retired = new Set();
  let closed = false, retainedActorObjects = 0;
  const compact = entry => {
    if (entry.closed && entry.activeCalls === 0 && entry.audits === 0 && entry.agent !== null) {
      entry.agent = null; entry.signal = null; entry.group = null; retainedActorObjects--;
    }
  };
  const id = value => { if (typeof value !== 'string' || !value.length || value.length > 256) throw Error('NATIVE_BUDGET_BINDING_INVALID'); return value; };
  const policy = limits => ({ maxSteps: limits.maxSteps, maxMessages: limits.maxMessages, maxParallel: limits.maxParallel,
    timeoutSeconds: limits.timeoutSeconds, maxOutputTokens: limits.maxTokens, maxTotalTokens: limits.maxTotalTokens });
  const detail = entry => ({ runId: entry.runId, nodeId: entry.nodeId, attemptId: entry.attemptId, inputHash: entry.inputHash });
  const fail = (entry, error) => {
    if (!entry.group) return;
    const reason = /^NATIVE_BUDGET_[A-Z_]+/.exec(String(error?.message))?.[0] ?? 'NATIVE_PROVIDER_OR_AUDIT_FAILURE';
    entry.group.budget?.close(reason);
    if (!entry.group.controller.signal.aborted) entry.group.controller.abort(Error(reason));
    if (!entry.group.notified) { entry.group.notified = true; try { const pending = onLimit({ ...detail(entry), error }); pending?.catch?.(() => {}); } catch {} }
  };
  const current = entry => {
    if (closed || entry.closed || entry.signal?.aborted || actors.get(entry.sessionId) !== entry
      || ctx.agents.get(entry.sessionId) !== entry.agent) throw Error('NATIVE_BUDGET_ACTOR_CLOSED_OR_REPLACED');
    if (!entry.group.budget) throw Error('NATIVE_BUDGET_NOT_ACTIVATED');
    entry.group.budget.checkDeadline();
  };
  const audit = async entry => {
    entry.audits++;
    try {
      const snapshot = entry.group.budget.snapshot();
      await onEvent({ runId: entry.group.key, type: 'driver_usage', nodeId: entry.nodeId, attemptId: entry.attemptId,
        detail: { steps: snapshot.steps, messages: snapshot.messages } });
      await onEvent({ ...detail(entry), type: 'native_budget_usage', detail: { ...snapshot, member: entry.member, actorSessionId: entry.sessionId } });
    } finally { entry.audits--; compact(entry); }
  };
  const prune = group => {
    if (group.closed && group.active === 0) { groups.delete(group.key); group.runs.clear(); }
  };
  const usageOf = usage => {
    if (!usage || typeof usage !== 'object') return undefined;
    const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'];
    const values = Object.fromEntries(fields.map(key => [key, Object.getOwnPropertyDescriptor(usage, key)?.value]));
    for (const key of fields) if (values[key] !== undefined && (!Number.isSafeInteger(values[key]) || values[key] < 0)) return undefined;
    if (values.inputTokens === undefined || values.outputTokens === undefined) return undefined;
    const inputTokens = values.inputTokens + (values.cacheReadTokens ?? 0) + (values.cacheWriteTokens ?? 0);
    if (values.totalTokens !== undefined && values.totalTokens !== inputTokens + values.outputTokens) return undefined;
    return { inputTokens, outputTokens: values.outputTokens };
  };
  // Trusted admission callback only, never a public/model operation. A shared
  // family already executing keeps its original clock and counters.
  const activateRun = runId => {
    const group = runs.get(runId);
    if (closed || !group || group.closed || group.controller.signal.aborted) throw Error('NATIVE_BUDGET_ACTIVATION_DENIED');
    if (!group.budget) {
      group.budget = createNativeBudget({ ...group.policy, ...(now === undefined ? {} : { now }) });
      group.budget.signal.addEventListener('abort', () => group.controller.abort(group.budget.signal.reason), { once: true });
    }
    return group.controller.signal;
  };
  const prepare = (agent, metadata) => {
    if (closed || !agent?.ctx?.tools?.guard || !metadata?.limits) throw Error('NATIVE_BUDGET_OWNER_CLOSED_OR_UNAVAILABLE');
    const sessionId = id(agent.id), runId = id(metadata.runId), key = id(metadata.budgetRootId ?? runId);
    if (retired.has(sessionId) || ctx.agents.get(sessionId) !== agent) throw Error('NATIVE_BUDGET_ACTOR_NOT_LIVE');
    const pinned = Object.freeze(policy(metadata.limits));
    for (const [name, value] of Object.entries(pinned)) if (!Number.isSafeInteger(value) || value < (name === 'maxMessages' ? 0 : 1)) throw Error('NATIVE_BUDGET_POLICY_INVALID');
    if (!Number.isSafeInteger(pinned.timeoutSeconds * 1000)) throw Error('NATIVE_BUDGET_POLICY_INVALID');
    let group = groups.get(key);
    if (!group) { group = { key, policy: pinned, budget: undefined, controller: new AbortController(), runs: new Set(), active: 0, closed: false, notified: false }; groups.set(key, group); }
    if (JSON.stringify(group.policy) !== JSON.stringify(pinned) || group.closed) throw Error('NATIVE_BUDGET_POLICY_DRIFT');
    const previous = actors.get(sessionId);
    if (previous?.runId !== undefined && previous.runId !== runId) throw Error('NATIVE_BUDGET_ACTOR_FOREIGN_RUN');
    const entry = { agent, sessionId, runId, rootSessionId: id(metadata.rootSessionId), nodeId: id(metadata.nodeId),
      attemptId: id(metadata.attemptId), inputHash: id(metadata.inputHash), member: id(metadata.member), signal: metadata.signal, group, closed: false, activeCalls: 0, audits: 0 };
    // The caller supplies a privately ticket-bound actual Agent. Metadata/labels
    // alone never call prepare. Install synchronous closed-world resource denial.
    agent.ctx.tools.guard(() => { try { current(entry); return undefined; } catch (error) { if (!entry.closed && !closed && error.message !== 'NATIVE_BUDGET_NOT_ACTIVATED') fail(entry, error); return 'Native execution budget closed'; } });
    retainedActorObjects++;
    if (previous) { previous.closed = true; compact(previous); }
    actors.set(sessionId, entry); group.runs.add(runId); runs.set(runId, group);
    if (metadata.deferBudgetActivation !== true) activateRun(runId);
    return Object.freeze({ signal: group.controller.signal });
  };
  const message = async (runId, actualSessionId) => {
    const entry = actors.get(actualSessionId);
    if (!entry || entry.runId !== runId) throw Error(retired.has(actualSessionId) ? 'NATIVE_BUDGET_ACTOR_CLOSED' : 'NATIVE_BUDGET_ACTOR_UNKNOWN');
    entry.activeCalls++;
    try { current(entry); entry.group.budget.consumeMessage(actualSessionId); await audit(entry); current(entry); }
    catch (error) { if (error.message !== 'NATIVE_BUDGET_NOT_ACTIVATED') fail(entry, error); throw error; }
    finally { entry.activeCalls--; compact(entry); }
  };
  const stream = async function* (options, next) {
    const entry = actors.get(options.sessionId);
    if (!entry) { if (retired.has(options.sessionId)) throw Error('NATIVE_BUDGET_ACTOR_CLOSED'); yield* next(); return; }
    let permit, usage, usageChunks = 0;
    entry.activeCalls++;
    try {
      current(entry);
      if (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 1 || options.maxTokens > entry.group.budget.policy.maxOutputTokens) throw Error('NATIVE_BUDGET_OUTPUT_CAP_INVALID');
      permit = entry.group.budget.reserveModel(entry.sessionId); entry.group.active++;
      await audit(entry); current(entry);
      for await (const chunk of next()) {
        if (chunk.type === 'usage') { usageChunks++; usage = usageOf(chunk.usage); }
        current(entry); yield chunk;
      }
    } catch (error) {
      // Busy is explicit, not a hidden queue; no provider was started.
      if (!['NATIVE_BUDGET_BUSY', 'NATIVE_BUDGET_NOT_ACTIVATED'].includes(error?.message)) fail(entry, error);
      throw error;
    } finally {
      try {
        if (permit) {
          try {
            if (usageChunks > 1) entry.group.budget.close('unsupported-duplicate-usage');
            entry.group.budget.finishModel(permit, usageChunks === 1 ? usage : undefined);
            if (entry.group.budget.signal.aborted) fail(entry, Error(`NATIVE_BUDGET_CLOSED: ${entry.group.budget.snapshot().reason}`));
            await audit(entry);
          } catch (error) { fail(entry, error); throw error; }
          finally { entry.group.active--; prune(entry.group); }
        }
      } finally { entry.activeCalls--; compact(entry); }
    }
  };
  ctx.on('llm/stream', stream);
  const closeRun = runId => {
    const group = runs.get(runId); if (!group) return;
    for (const [sessionId, entry] of actors) if (entry.runId === runId || (runId === group.key && entry.group === group)) {
      entry.closed = true; retired.add(sessionId); actors.delete(sessionId); compact(entry);
    }
    if (runId === group.key) { for (const childRunId of group.runs) runs.delete(childRunId); group.runs.clear(); }
    group.runs.delete(runId); runs.delete(runId);
    if (runId === group.key || group.runs.size === 0) {
      group.closed = true; group.budget?.close('run-closed');
      if (!group.controller.signal.aborted) group.controller.abort(Error('NATIVE_BUDGET_CLOSED'));
    }
    prune(group);
  };
  const close = () => { closed = true; for (const runId of [...runs.keys()]) closeRun(runId); };
  const snapshot = () => Object.freeze({ closed, activeActors: actors.size, retiredActors: retired.size, retainedActorObjects,
    groups: Object.freeze([...groups.values()].map(group => Object.freeze({ budgetRootId: group.key, activated: !!group.budget,
      ...(group.budget?.snapshot() ?? { steps: 0, messages: 0, activeModels: 0, unknownUsage: 0, elapsedMs: 0, closed: group.closed }) }))) });
  return Object.freeze({ prepare, activateRun, message, closeRun, close, snapshot });
}
