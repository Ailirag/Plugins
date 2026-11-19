/** Trusted-code accounting shared by the admitted captain and every descendant.
 * Construct only AFTER human approval with explicitly pinned total-token policy.
 * Reserve at the actual llm/stream gate, not pre-step; each provider attempt counts.
 * This is a reported-usage limit, NOT an exact monetary/input-token preauthorization:
 * input cost is unknown before usage arrives, and concurrent calls can overshoot.
 * maxOutputTokens must ALSO be enforced by the caller's native request/actor cap.
 * No implicit queue, refunds, fallback route, model call or background timer.
 * Host timer/gates call checkDeadline(); signal must be linked to native calls.
 */
export function createNativeBudget(options) {
  const fields = ['maxSteps', 'maxMessages', 'maxParallel', 'timeoutSeconds', 'maxOutputTokens', 'maxTotalTokens'];
  if (!options || typeof options !== 'object' || Object.keys(options).some(key => ![...fields, 'now'].includes(key))) throw Error('NATIVE_BUDGET_POLICY_INVALID');
  for (const key of fields) {
    if (!Number.isSafeInteger(options[key]) || options[key] < (key === 'maxMessages' ? 0 : 1)) throw Error(`NATIVE_BUDGET_POLICY_INVALID: ${key}`);
  }
  if (!Number.isSafeInteger(options.timeoutSeconds * 1000) || (options.now !== undefined && typeof options.now !== 'function')) throw Error('NATIVE_BUDGET_POLICY_INVALID');
  const policy = Object.freeze(Object.fromEntries(fields.map(key => [key, options[key]])));
  const now = options.now ?? Date.now, startedAt = now();
  if (!Number.isSafeInteger(startedAt) || startedAt < 0 || !Number.isSafeInteger(startedAt + policy.timeoutSeconds * 1000)) throw Error('NATIVE_BUDGET_CLOCK_INVALID');
  const controller = new AbortController(), permits = new WeakMap();
  let activeModels = 0, lastNow = startedAt, steps = 0, messages = 0, inputTokens = 0, outputTokens = 0, unknownUsage = 0, reason = null;
  const close = (why = 'closed') => {
    if (reason === null) reason = String(why).slice(0, 160);
    if (!controller.signal.aborted) controller.abort(Error(`NATIVE_BUDGET_CLOSED: ${reason}`));
  };
  const clock = () => {
    const current = now();
    if (!Number.isSafeInteger(current) || current < 0) { close('clock-invalid'); throw Error('NATIVE_BUDGET_CLOCK_INVALID'); }
    lastNow = Math.max(lastNow, current); return lastNow;
  };
  const checkDeadline = () => {
    if (reason !== null) throw Error(`NATIVE_BUDGET_CLOSED: ${reason}`);
    if (clock() - startedAt >= policy.timeoutSeconds * 1000) { close('deadline'); throw Error('NATIVE_BUDGET_DEADLINE'); }
  };
  const actor = id => {
    if (typeof id !== 'string' || !id.length || id.length > 256 || id.includes('\0')) throw Error('NATIVE_BUDGET_ACTOR_INVALID');
  };
  const reserveModel = actualSessionId => {
    checkDeadline(); actor(actualSessionId);
    if (steps >= policy.maxSteps) { close('steps'); throw Error('NATIVE_BUDGET_STEPS'); }
    if (inputTokens + outputTokens >= policy.maxTotalTokens) { close('total-tokens'); throw Error('NATIVE_BUDGET_TOKENS'); }
    if (activeModels >= policy.maxParallel) throw Error('NATIVE_BUDGET_BUSY');
    const permit = Object.freeze({}); permits.set(permit, actualSessionId); activeModels++; steps++; return permit;
  };
  const finishModel = (permit, usage) => {
    if (!permits.has(permit)) throw Error('NATIVE_BUDGET_PERMIT_INVALID_OR_REPLAYED');
    // Settlement remains legal after close/revoke; it never authorizes new work.
    try {
      if (!usage || typeof usage !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(usage))) throw Error('NATIVE_BUDGET_USAGE_UNKNOWN');
      const incoming = Object.getOwnPropertyDescriptor(usage, 'inputTokens')?.value;
      const outgoing = Object.getOwnPropertyDescriptor(usage, 'outputTokens')?.value;
      if (!Number.isSafeInteger(incoming) || incoming < 0 || !Number.isSafeInteger(outgoing) || outgoing < 0
        || !Number.isSafeInteger(inputTokens + outputTokens + incoming + outgoing)) throw Error('NATIVE_BUDGET_USAGE_UNKNOWN');
      inputTokens += incoming; outputTokens += outgoing;
      if (inputTokens + outputTokens >= policy.maxTotalTokens) close('total-tokens');
      if (outgoing > policy.maxOutputTokens) close('output-cap-exceeded');
    } catch {
      unknownUsage++; close('usage-unknown'); throw Error('NATIVE_BUDGET_USAGE_UNKNOWN');
    } finally { permits.delete(permit); activeModels--; }
  };
  const consumeMessage = actualSessionId => {
    checkDeadline(); actor(actualSessionId);
    if (messages >= policy.maxMessages) { close('messages'); throw Error('NATIVE_BUDGET_MESSAGES'); }
    messages++; // Before transport; a lost ACK is never refunded as non-delivery.
  };
  const snapshot = () => Object.freeze({ steps, messages, activeModels, inputTokens, outputTokens,
    totalTokens: inputTokens + outputTokens, remainingTokens: Math.max(0, policy.maxTotalTokens - inputTokens - outputTokens),
    unknownUsage, closed: reason !== null, reason, elapsedMs: clock() - startedAt });
  return Object.freeze({ policy, signal: controller.signal, reserveModel, finishModel, consumeMessage, checkDeadline, close, snapshot });
}
