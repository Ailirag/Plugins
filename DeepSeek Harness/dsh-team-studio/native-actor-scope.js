import path from 'node:path';
import { ProjectTools } from './policy-tools.js';

const READ_TOOLS = new Set(['read', 'glob', 'grep']);
const EXTRA_TOOLS = new Set(['agent_teams_status', 'agent_teams_claim_task', 'agent_teams_update_task', 'agent_teams_send_message', 'node_result', 'artifact_read']);
const MAX_ACTORS = 256;
function frozenRoute(value) {
  if (!value || typeof value.provider !== 'string' || !value.provider || typeof value.model !== 'string' || !value.model
    || value.reasoningEffort !== undefined && (typeof value.reasoningEffort !== 'string' || !value.reasoningEffort)) throw new Error('NATIVE_SCOPE_ROUTE_REQUIRED');
  return Object.freeze({ provider: value.provider, model: value.model, ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }) });
}
function assertRoute(actual, expected) {
  if (!actual || actual.provider !== expected.provider || actual.model !== expected.model || actual.reasoningEffort !== expected.reasoningEffort) throw new Error('NATIVE_SCOPE_ROUTE_DRIFT');
}
function bindingMetadata(value) {
  const output = {};
  for (const name of ['runId', 'rootSessionId', 'nodeId', 'attemptId', 'inputHash']) {
    if (typeof value?.[name] !== 'string' || !value[name] || value[name].length > 2048) throw new Error(`NATIVE_SCOPE_BINDING_REQUIRED:${name}`);
    output[name] = value[name];
  }
  return Object.freeze(output);
}

/** Trusted Host-only actor preparation. No AgentTeams scheduler or authority is
 * created here. bind() closes the native context synchronously, then awaits FS
 * setup and the durable driver_session audit. Controller ticket confirmation is
 * deliberately NOT awaited here: assertActive is used only at effect boundaries.
 *
 * SDK 0.2.2-rc.1 GenerateOptions carries sessionId directly (not _meta). maxTokens
 * is never reinterpreted as an aggregate budget; shared budgets belong to caller.
 */
export function createNativeActorScope({ ctx, cwd, signal, manifest = {}, protectedRoots, binding, onEvent, assertActive, outputTokenCap, isNoEffectCallError }) {
  if (!ctx?.agents?.get || typeof ctx.on !== 'function' || !path.isAbsolute(cwd ?? '') || !signal?.throwIfAborted
    || typeof onEvent !== 'function' || typeof assertActive !== 'function') throw new Error('NATIVE_SCOPE_TRUSTED_HOST_REQUIRED');
  if (!Array.isArray(protectedRoots) || protectedRoots.length < 2 || protectedRoots.some(root => typeof root !== 'string' || !path.isAbsolute(root))) throw new Error('NATIVE_SCOPE_PROTECTED_STATE_AND_SOURCE_REQUIRED');
  if (isNoEffectCallError !== undefined && typeof isNoEffectCallError !== 'function') throw new Error('NATIVE_SCOPE_TRUSTED_NO_EFFECT_CLASSIFIER_REQUIRED');
  if (outputTokenCap !== undefined && (!Number.isSafeInteger(outputTokenCap) || outputTokenCap < 256 || outputTokenCap > 32768)) throw new Error('NATIVE_SCOPE_OUTPUT_TOKEN_CAP_REQUIRED');
  signal.throwIfAborted();
  const metadata = bindingMetadata(binding), roots = Object.freeze([...protectedRoots]);
  const baselineFiles = structuredClone(manifest.files ?? []), entries = new Map(), projects = new Set();
  const allEntries = new Set(), preparations = new Set(), calls = new Set(), retiredSessions = new Set(), preparationDeclines = new WeakSet();
  const declinePreparation = () => { const error = new Error('NATIVE_SCOPE_BIND_REVOKED'); preparationDeclines.add(error); throw error; };
  let closed = false, closing;
  function track(set, operation) {
    let resolve, reject;
    const result = new Promise((yes, no) => { resolve = yes; reject = no; });
    set.add(result); // visible before operation can reach its first async boundary
    let work; try { work = operation(); } catch (error) { work = Promise.reject(error); }
    Promise.resolve(work).then(value => { set.delete(result); resolve(value); }, error => { set.delete(result); reject(error); });
    void result.catch(() => {});
    return result;
  }
  function live(entry) {
    signal.throwIfAborted();
    if (closed || entry.closed || !entry.hostReady || entries.get(entry.actor.id) !== entry || ctx.agents.get(entry.actor.id) !== entry.actor) throw new Error('NATIVE_SCOPE_ACTOR_CLOSED_OR_NOT_READY');
    const result = assertActive(entry.actor);
    if (result && typeof result.then === 'function') {
      void Promise.resolve(result).catch(() => {});
      throw new Error('NATIVE_SCOPE_SYNCHRONOUS_ASSERT_REQUIRED');
    }
  }
  function toolGuard(exec) {
    if (closed || retiredSessions.has(exec?.agent?.id)) return 'NATIVE_SCOPE_ACTOR_CLOSED_OR_NOT_READY';
    const entry = exec?.agent && entries.get(exec.agent.id);
    try {
      if (!entry || entry.actor !== exec.agent) throw new Error('NATIVE_SCOPE_ACTOR_DENIED');
      live(entry);
      if (!entry.allowed.has(exec.name)) throw new Error(`NATIVE_SCOPE_TOOL_DENIED:${exec.name}`);
    } catch (error) { return String(error?.message ?? error); }
    return undefined;
  }
  function assertOutputCap(options) {
    if (outputTokenCap !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0 || options.maxTokens > outputTokenCap)) throw new Error('NATIVE_SCOPE_OUTPUT_TOKEN_CAP_DENIED');
  }
  // This listener intentionally survives close(): old owned sessions remain
  // denied, never reclassified as unrelated. Unowned native subagents pass on.
  ctx.on('llm/stream', (options, next) => {
    if (retiredSessions.has(options.sessionId)) throw new Error('NATIVE_SCOPE_ACTOR_CLOSED_OR_NOT_READY');
    const entry = entries.get(options.sessionId);
    if (!entry) return next();
    live(entry); assertRoute(options, entry.route); assertOutputCap(options);
    const iterable = next();
    return (async function* () {
      // A lazy stream may be consumed after another awaited preparation step.
      live(entry); assertRoute(options, entry.route); assertOutputCap(options);
      for await (const chunk of iterable) yield chunk;
    })();
  });
  function bind(actor, { member, profile, route, extraDefs = [] }) {
    signal.throwIfAborted();
    if (closed || !actor?.id || actor.session?.id !== actor.id || ctx.agents.get(actor.id) !== actor || !actor.ctx?.tools || !actor.model?.select) throw new Error('NATIVE_SCOPE_ACTUAL_AGENT_REQUIRED');
    if (typeof member !== 'string' || !member || typeof profile?.name !== 'string' || !profile.name || !Array.isArray(profile.tools) || profile.tools.some(name => !READ_TOOLS.has(name))) throw new Error('NATIVE_SCOPE_ANALYSIS_PROFILE_REQUIRED');
    const selected = frozenRoute(route), publishedTools = [...new Set(profile.tools)], profilePrompt = String(profile.prompt ?? '');
    if (!Array.isArray(extraDefs) || extraDefs.length > 6 || extraDefs.some(def => !EXTRA_TOOLS.has(def?.name) || typeof def.execute !== 'function') || new Set(extraDefs.map(def => def.name)).size !== extraDefs.length) throw new Error('NATIVE_SCOPE_UNAPPROVED_EXTRA_TOOL');
    if (extraDefs.some(def => def.name === 'node_result') && actor.id !== metadata.rootSessionId) throw new Error('NATIVE_SCOPE_ROOT_RESULT_ONLY');
    const prior = entries.get(actor.id);
    if (prior?.actor === actor) {
      assertRoute(selected, prior.route);
      if (prior.closed || prior.profilePrompt !== profilePrompt) throw new Error('NATIVE_SCOPE_IMMUTABLE_BINDING');
      if (prior.member !== member || prior.profileName !== profile.name || JSON.stringify([...prior.allowed]) !== JSON.stringify([...publishedTools, ...extraDefs.map(def => def.name)])) throw new Error('NATIVE_SCOPE_IMMUTABLE_BINDING');
      return prior.preparing;
    }
    if (!prior && entries.size >= MAX_ACTORS) throw new Error('NATIVE_SCOPE_ACTOR_LIMIT');
    if (prior) {
      assertRoute(selected, prior.route);
      if (prior.member !== member || prior.profileName !== profile.name || prior.profilePrompt !== profilePrompt || JSON.stringify([...prior.allowed]) !== JSON.stringify([...publishedTools, ...extraDefs.map(def => def.name)])) throw new Error('NATIVE_SCOPE_IMMUTABLE_BINDING');
      prior.closed = true; prior.hostReady = false;
    }
    const entry = { actor, sessionId: actor.id, member, profileName: profile.name, profilePrompt, route: selected, allowed: new Set([...publishedTools, ...extraDefs.map(def => def.name)]), hostReady: false, closed: false, preparing: undefined, prepareError: undefined, handlers: [], disposers: [] };
    entries.set(actor.id, entry); allEntries.add(entry);
    const c = actor.ctx;
    // Deny registration MUST precede every await. Keep these native-owned fences
    // after close/failure even if actual actor disposal fails.
    c.tools.guard(toolGuard);
    c.tools.restrict({ allow: [] });
    actor.model.select(selected);
    c.on('agent/pre-step', async (payload, next) => {
      if (entry.closed && payload.agent?.id === entry.sessionId) throw new Error('NATIVE_SCOPE_ACTOR_CLOSED_OR_NOT_READY');
      if (payload.agent !== entry.actor) return next();
      live(entry); entry.actor.model.select(entry.route);
      // Selection was captured before this hook. Resetting selector only fixes
      // later steps; never authorize this step on a different captured route.
      assertRoute(payload.modelSelection, entry.route);
      const decision = await next();
      live(entry); assertRoute(payload.modelSelection, entry.route);
      return decision;
    }); // Native MSR admission was installed first and must await ACK + Host audit.
    if (outputTokenCap !== undefined) {
      // Audited rc1 compatibility seam: agent/request may replace SAMPLING
      // controls, never the captured route/effort (runtime-types.d.ts341-367;
      // agent-loop prepareRequest985-1006). Cold descriptors omit maxTokens,
      // so pin every request, including restored/logged-header proposals.
      c.on('agent/request', async (payload, next) => {
        if (entry.closed && payload.agent?.id === entry.sessionId) throw new Error('NATIVE_SCOPE_ACTOR_CLOSED_OR_NOT_READY');
        if (payload.agent !== entry.actor) return next();
        live(entry);
        const config = await next();
        live(entry); assertRoute(config, entry.route);
        if (config.maxTokens !== undefined && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens <= 0)) throw new Error('NATIVE_SCOPE_OUTPUT_TOKEN_CAP_DENIED');
        return { ...config, maxTokens: config.maxTokens === undefined ? outputTokenCap : Math.min(config.maxTokens, outputTokenCap) };
      });
    }
    const extras = extraDefs.map(def => Object.freeze({ ...def }));
    entry.preparing = track(preparations, async () => {
      try {
        // rc1 snapshots tools.resolve + systemPrompt assembly BEFORE pre-step
        // readiness. Constructor/definitions are I/O-free: publish schemas and
        // role text synchronously, while every execute path remains closed.
        const project = new ProjectTools(c, { agent: actor, cwd, member: { tools: publishedTools }, mode: 'analysis', signal, baselineFiles, protectedRoots: roots, assertAccess: () => live(entry) });
        projects.add(project);
        for (const definition of [...project.definitions(), ...extras]) {
          const handler = { execute: definition.execute }; entry.handlers.push(handler);
          const dispose = c.tools.register({ ...definition, execute: (args, exec) => {
            if (entry.closed) throw new Error('NATIVE_SCOPE_ACTOR_CLOSED_OR_NOT_READY');
            if (exec.agent !== entry.actor) throw new Error('NATIVE_SCOPE_TOOL_ACTOR_DENIED');
            live(entry);
            return track(calls, () => handler.execute(args, exec));
          } });
          if (typeof dispose === 'function') entry.disposers.push(dispose);
        }
        if (profilePrompt) {
          const dispose = c.systemPrompt.section({ name: 'team-studio-native-role', order: 20, text: profilePrompt });
          if (typeof dispose === 'function') entry.disposers.push(dispose);
        }
        // Actual rc1 sessionTitle.rename pins a deterministic cosmetic label and
        // cancels automatic title generation. Otherwise a first-prompt auxiliary
        // call may silently request 4096 output tokens outside the approved cap.
        // This session metadata is NOT an approval, lease or model capability.
        const title = ctx.get?.('sessionTitle');
        if (title !== undefined) {
          if (typeof title.rename !== 'function') throw new Error('NATIVE_SCOPE_SESSION_TITLE_UNAVAILABLE');
          await title.rename(actor.session, `Team studio: ${member} — ${metadata.nodeId}`.slice(0, 160));
          if (closed || entry.closed || entries.get(actor.id) !== entry || ctx.agents.get(actor.id) !== actor) declinePreparation();
          signal.throwIfAborted();
        }
        await project.init();
        signal.throwIfAborted();
        if (closed || entry.closed || entries.get(actor.id) !== entry || ctx.agents.get(actor.id) !== actor) declinePreparation();
        // Explicit field selection prevents capabilities, manifests, prompts or
        // mutable caller objects from leaking into execution-session evidence.
        await onEvent({ type: 'driver_session', runId: metadata.runId, detail: {
          sessionId: actor.session.id, rootSessionId: metadata.rootSessionId, nodeId: metadata.nodeId,
          attemptId: metadata.attemptId, inputHash: metadata.inputHash, member, role: profile.name,
          ...selected, boundAt: Date.now(),
        } });
        signal.throwIfAborted();
        if (closed || entry.closed || entries.get(actor.id) !== entry || ctx.agents.get(actor.id) !== actor) declinePreparation();
        entry.hostReady = true;
        return Object.freeze({ sessionId: actor.id, member, projectRoot: project.root });
      } catch (error) { entry.closed = true; entry.hostReady = false; entry.prepareError = error; throw error; }
    });
    // SDK may run the deny hook before the caller attaches its rejection handler.
    void entry.preparing.catch(() => {});
    return entry.preparing;
  }
  function close() {
    if (closing) return closing;
    closed = true;
    for (const entry of allEntries) { entry.closed = true; entry.hostReady = false; retiredSessions.add(entry.sessionId); }
    closing = (async () => {
      const failures = new Set();
      // No new bind/tool work is admitted after the synchronous fence above.
      // Existing audits and reads must finish before strong references disappear.
      while (preparations.size || calls.size) {
        const [prepared, invoked] = await Promise.all([Promise.allSettled([...preparations]), Promise.allSettled([...calls])]);
        // Binding/audit failures NEVER consult a model-call cancellation classifier.
        for (const result of prepared) if (result.status === 'rejected' && !preparationDeclines.has(result.reason)) failures.add(result.reason);
        for (const result of invoked) if (result.status === 'rejected') {
          const reason = result.reason;
          let noEffect = false;
          if (signal.aborted && reason?.cause === signal.reason && reason?.uncertain !== true) {
            try {
              const classified = isNoEffectCallError?.(reason);
              if (classified && typeof classified.then === 'function') void Promise.resolve(classified).catch(() => {});
              noEffect = classified === true;
            } catch (error) { failures.add(error); }
          }
          // A unique call-local wrapper must carry the exact trusted abort cause
          // AND private caller-code proof that this native body was never entered.
          // Another in-flight native call can throw the shared signal reason,
          // but cannot borrow this wrapper's private identity. Text/JSON grants none.
          if (!noEffect) failures.add(reason);
        }
      }
      for (const entry of allEntries) if (entry.prepareError && !preparationDeclines.has(entry.prepareError)) failures.add(entry.prepareError);
      const settled = await Promise.allSettled([...projects].map(project => project.close()));
      for (const result of settled) if (result.status === 'rejected') failures.add(result.reason);
      for (const entry of allEntries) {
        // Remove published definitions, NEVER the native deny guard, allow[]
        // restriction, pre-step or request fences on a surviving actor context.
        for (const dispose of entry.disposers.splice(0).reverse()) { try { dispose(); } catch (error) { failures.add(error); } }
        for (const handler of entry.handlers) handler.execute = undefined;
        entry.handlers.length = 0; entry.allowed.clear();
        entry.actor = undefined; entry.preparing = undefined; entry.prepareError = undefined;
        entry.route = undefined; entry.profilePrompt = ''; entry.profileName = ''; entry.member = '';
      }
      entries.clear(); allEntries.clear(); projects.clear(); baselineFiles.length = 0;
      // The global llm hook retains session-ID deny tombstones, not stage
      // controllers/audit closures or native actor services after retirement.
      assertActive = undefined; onEvent = undefined; isNoEffectCallError = undefined; manifest = undefined; binding = undefined; protectedRoots = undefined; ctx = undefined;
      if (failures.size) {
        const diagnostics = [...failures].map(error => { const value = new Error(String(error?.message ?? error)); if (typeof error?.stack === 'string') value.stack = error.stack; return value; });
        throw new AggregateError(diagnostics, 'NATIVE_SCOPE_CLOSE_FAILED');
      }
    })();
    void closing.catch(() => {});
    return closing;
  }
  signal.addEventListener('abort', () => { void close().catch(error => ctx?.logger?.warn?.(String(error))); }, { once: true });
  ctx.effect?.(() => () => { void close().catch(error => ctx?.logger?.warn?.(String(error))); });
  const inspect = () => ({ closed, actorBindings: entries.size, retainedActorObjects: [...allEntries].filter(entry => entry.actor !== undefined).length,
    projects: projects.size, pendingPrepares: preparations.size, pendingCalls: calls.size, actorTombstones: retiredSessions.size });
  return Object.freeze({ bind, close, inspect });
}
