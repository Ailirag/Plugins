import { createUserMessage } from '@deepseek-ai/dsh-llm';
import * as dshSession from '@deepseek-ai/dsh-session';
import { SubagentError } from '@deepseek-ai/dsh-subagent';
import { BUILTIN_DENY_TOOLS, resolveMemberToolFilter } from "./tool-policies.js";
/**
 * Exact protocol exported by dsh-subagent/internal in Alpha.5 and rc.1.
 * That subpath does not exist in Alpha.2, so importing it statically prevents
 * the plugin from loading there. This small adapter uses the same process-
 * stable symbol and call signature as upstream queueHostSubagentPrompt.
 * Source: packages/subagent/subagent/src/internal.ts at dsh-v0.1.2-rc.1.
 */
const hostPromptQueue = Symbol.for('dsh.subagent.queuePrompt');
// 0.1.5 keeps queueHostSubagentPrompt but replaces its symbol with this
// delivery-mode-aware implementation (packages/subagent/subagent/src/internal.ts).
const hostPromptDeliver = Symbol.for('dsh.subagent.deliverPrompt');
export function usesManagedActivations(runtime) {
    return typeof runtime.startActivation === 'function';
}
export async function startMember(runtime, spec) {
    const host = runtime;
    if (typeof host.startActivation === 'function') {
        const { persona: _persona, toolFilter: _filter, ...request } = spec.request;
        const activation = await host.startActivation.call(runtime, { ...spec, request, delivery: 'parent' });
        // Preserve native settlement as the missing-report/error fallback on both
        // fresh and resumed activations. mailbox.ts deduplicates successful reports.
        void activation.result.catch(() => undefined);
        return activation;
    }
    if (typeof host.startContinuable !== 'function')
        return unsupported('missing member creation API');
    return host.startContinuable.call(runtime, spec);
}
/** Wrap every available creation API, restoring only this plugin's own methods. */
export function guardSubagentCreation(ctx, check) {
    const runtime = ctx.subagents;
    ctx.effect(() => {
        const disposers = [];
        for (const key of ['start', 'startContinuable', 'startActivation']) {
            const original = runtime[key];
            if (typeof original !== 'function')
                continue;
            const descriptor = Object.getOwnPropertyDescriptor(runtime, key);
            const guarded = async (...args) => {
                const request = key === 'start' ? args[1] : args[0].request;
                check(request.parent);
                return Reflect.apply(original, ctx.subagents, args);
            };
            Object.defineProperty(runtime, key, { value: guarded, writable: true, configurable: true });
            disposers.push(() => {
                if (Object.getOwnPropertyDescriptor(runtime, key)?.value !== guarded)
                    return;
                if (descriptor === undefined)
                    Reflect.deleteProperty(runtime, key);
                else
                    Object.defineProperty(runtime, key, descriptor);
            });
        }
        return () => { for (const dispose of disposers)
            dispose(); };
    }, 'agent-teams: member delegation budget');
}
function boundary(runtime) {
    return runtime;
}
function unsupported(detail) {
    throw new Error(`agent-teams: unsupported Harness subagent contract (${detail}); use an explicitly tested Harness version and a coherent dependency installation`);
}
/** Package identity a released plugin-wrapper source names on older hosts. */
export const AGENT_TEAMS_PLUGIN_NAME = '@nanmicoder/dsh-agent-teams';
/**
 * First stored format generation whose migration edges admit producer-owned
 * source kinds. The released v2→v3 payload audit validates every message source
 * against a closed list of released kinds, so a stored format older than this
 * must carry a released source or the whole session becomes unreadable once a
 * newer host opens it (#160).
 */
export const RELEASED_SOURCE_VOCABULARY_VERSION = 3;
/**
 * Stored format generation observed on a live session, when the host exposes it.
 *
 * The module constant is only a fallback: a plugin can resolve a *nested*
 * `@deepseek-ai/dsh-session` copy that belongs to a different host generation
 * than the process loading it (a profile whose lockfile pins the DSH package
 * line, a Desktop shell with an embedded core, a duplicated store). That copy
 * then reports the wrong generation — 0 on a v4 host — which selects the
 * retired `plugin` wrapper and makes every durable AgentTeams message fail the
 * host's own admission check (#236). The live session header belongs to the
 * host that persists the message, so it outranks the resolved module.
 */
export function observedSessionFormatVersion(subject) {
    const version = subject?.session?.header?.version;
    return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : undefined;
}
/**
 * Stored session format generation of the running host; 0 when neither the live
 * session nor the resolved module exposes one.
 * @param observed - a live session observation; preferred over the module constant.
 */
export function hostSessionFormatVersion(observed) {
    if (typeof observed === 'number' && Number.isSafeInteger(observed) && observed >= 0)
        return observed;
    const version = dshSession.SESSION_FORMAT_VERSION;
    return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : 0;
}
/**
 * Source for one AgentTeams-authored message on the running host.
 *
 * Current hosts mint producer-owned kinds: the Harness documents message
 * sources as a merge-extensible vocabulary without a catch-all, so this plugin
 * declares its own. Hosts that still store a pre-v3 generation are a different
 * contract — their released v2→v3 migration rejects any source outside the
 * released vocabulary, which is exactly how a plugin kind written on an older
 * supported host poisons its session log for every later host. On those hosts
 * the released plugin wrapper is used instead; the goal and profile already
 * travel in the message text.
 * @param modern - the producer-owned source to use where the host admits it.
 * @param observed - the live session's stored format generation, when callers
 * have the owning agent at hand. Never trust the resolved module alone: on a
 * host whose profile pins another DSH line it reports a retired generation and
 * the v4 writer rejects the wrapper (#236).
 * @returns a source accepted by the running host and by its migration chain.
 */
export function agentTeamsSource(modern, observed) {
    if (hostSessionFormatVersion(observed) >= RELEASED_SOURCE_VOCABULARY_VERSION)
        return modern;
    // Released-format hosts persist plugin-authored messages as this wrapper; the
    // current vocabulary retired it, so the cast stays confined to this branch
    // and `modern` is the only shape a current host ever sees.
    return { kind: 'plugin', plugin: AGENT_TEAMS_PLUGIN_NAME };
}
/**
 * 0.1.6 moved startup admission to serial agent/created. Older created events
 * have no source and precede session-start; ignore those until the old hook.
 * Keep the removed event's type confined to this audited compatibility seam.
 */
export function onAgentReady(ctx, listener) {
    const stopCreated = ctx.on('agent/created', payload => {
        if ('source' in payload)
            listener(payload.agent, true);
        return undefined;
    });
    const legacy = ctx;
    const stopLegacy = legacy.on('agent/session-start', ({ agent }) => listener(agent, false));
    return () => { stopCreated(); stopLegacy(); };
}
/** Read child-owned history, excluding any descriptor inherited from a parent. */
export function sessionOwnEvents(session) {
    const current = session;
    if (typeof current.ownEvents === 'function')
        return current.ownEvents.call(session);
    const legacy = session;
    if (!Array.isArray(legacy.events))
        return unsupported('missing ownEvents/legacy session log');
    return legacy.events.slice(legacy.header.seedLength ?? 0);
}
/** Legacy hosts log each chunk separately; current hosts embed the committed stream. */
export function outputLimitTurn(event) {
    const record = event;
    if (record.type === 'assistant/chunk') {
        const { chunk, turn } = record.data;
        return chunk.type === 'finish' && chunk.reason.kind === 'max-tokens' ? turn : undefined;
    }
    if (record.type === 'assistant/message' && record.data.stream?.some(item => item.type === 'chunk' && item.chunk.type === 'finish' && item.chunk.reason.kind === 'max-tokens')) {
        return record.data.turn;
    }
}
/** Install before the first request, including cold resume, with HMR cleanup. */
export function installContinuableMemberSetup(ctx, setup) {
    const runtime = boundary(ctx.subagents);
    if (typeof runtime.registerContinuableSetup === 'function') {
        // Upstream owns this registration with this.ctx.effect. Cordis resolves
        // that ctx to the accessing plugin, so its disposal revokes installations
        // even while the subagents service and child Agents remain live.
        runtime.registerContinuableSetup.call(ctx.subagents, (childCtx) => {
            if (childCtx.agent === undefined)
                return unsupported('legacy setup lacks child Agent');
            return setup(childCtx, childCtx.agent);
        });
        return;
    }
    if ((typeof runtime[hostPromptQueue] !== 'function' && typeof runtime[hostPromptDeliver] !== 'function') || typeof runtime.sendMessage !== 'function') {
        return unsupported('missing continuable setup and modern host queue');
    }
    const installed = new WeakSet();
    const active = new Set();
    ctx.effect(() => {
        const attach = (agent, vetoable) => {
            if (installed.has(agent))
                return;
            // Deliberately synchronous: awaiting here loses the first-request race.
            let teardown;
            try {
                teardown = setup(agent.ctx, agent);
            }
            catch (error) {
                if (vetoable)
                    throw error;
                // session-start is a notification: Harness logs a thrown listener and
                // still admits the first prompt. Reject request assembly explicitly so
                // a malformed saved route cannot silently execute on a default model.
                const failure = new Error(`agent-teams: member initialization failed: ${String(error)}`, { cause: error });
                ctx.logger.warn(failure.message);
                teardown = agent.ctx.on('agent/request', () => { throw failure; });
            }
            installed.add(agent);
            let disposed = false;
            const dispose = () => {
                if (disposed)
                    return;
                disposed = true;
                active.delete(dispose);
                installed.delete(agent);
                teardown();
            };
            active.add(dispose);
            // Listeners contributed to agent.ctx already follow its lifetime. Also
            // release our bookkeeping and remove them if this plugin is reloaded.
            try {
                agent.ctx.effect(() => dispose, 'agent-teams: child compatibility setup');
            }
            catch (error) {
                dispose();
                throw error;
            }
        };
        const stop = onAgentReady(ctx, attach);
        const cleanup = () => {
            stop();
            for (const dispose of [...active])
                dispose();
        };
        try {
            // Reloads keep Agents alive but dispose the previous plugin's setup.
            // Subscribe first, then hydrate the live registry; attach is idempotent.
            for (const agent of ctx.agents.list())
                attach(agent, false);
        }
        catch (error) {
            cleanup();
            throw error;
        }
        return cleanup;
    }, 'agent-teams: member lifecycle compatibility');
}
/** Queue a distinct host-authored turn; never substitute model-message steer. */
export async function queueMemberPrompt(runtime, parent, childId, content, signal) {
    const host = boundary(runtime);
    const source = agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(parent));
    if (typeof host.followup === 'function') {
        return host.followup.call(runtime, parent, childId, content, { source, signal });
    }
    const deliver = host[hostPromptDeliver];
    if (typeof deliver === 'function')
        return deliver.call(runtime, parent, childId, content, source, signal, 'queue');
    const queue = host[hostPromptQueue];
    if (typeof queue !== 'function')
        return unsupported('missing host FIFO delivery');
    return queue.call(runtime, parent, childId, content, source, signal);
}
/** Coordination joins the nearest step, including waking an idle/cold child. */
export async function steerMemberPrompt(runtime, parent, childId, content, signal, live) {
    const host = boundary(runtime);
    const source = agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(live ?? parent));
    const deliver = host[hostPromptDeliver];
    if (typeof deliver === 'function')
        return deliver.call(runtime, parent, childId, content, source, signal, 'steer');
    if (typeof host.sendMessage === 'function')
        return host.sendMessage.call(runtime, parent, childId, content, { signal });
    if (typeof host.followup === 'function') {
        if (live === undefined)
            return queueMemberPrompt(runtime, parent, childId, content, signal);
        if (live.id !== childId || live.session.header.parentSession !== parent.id)
            throw new Error('invalid member steering authority');
        signal.throwIfAborted();
        const message = createUserMessage({ content, source });
        live.steer(message);
        return message.id;
    }
    return unsupported('missing step-boundary message delivery');
}
const deliveryKeys = ['followup', hostPromptQueue, hostPromptDeliver, 'sendMessage'];
// This marker is transport registry discovery, NEVER an admission capability.
// It lives on our exact native wrapper function (not ctx or Symbol.for). Cordis
// own descriptors expose that function across proxies AND cache-busted module
// reloads. Only trusted adapter CODE can register callbacks; model/actor JSON
// cannot install native functions, restore authority, or remove another owner.
const DELIVERY_REGISTRY_PROPERTY = '__agentTeamsNativeDeliveryRegistry';
function deliveryFacade(fn) {
    const descriptor = Object.getOwnPropertyDescriptor(fn, DELIVERY_REGISTRY_PROPERTY);
    if (descriptor === undefined)
        return undefined;
    const value = descriptor.value;
    if (descriptor.enumerable !== false || descriptor.writable !== false || descriptor.configurable !== false
        || value === null || typeof value !== 'object' || !Object.isFrozen(value)
        || Object.getPrototypeOf(value) !== null
        || Reflect.ownKeys(value).length !== 2
        || Object.getOwnPropertyDescriptor(value, 'version')?.value !== 1
        || typeof Object.getOwnPropertyDescriptor(value, 'register')?.value !== 'function') {
        return unsupported('incompatible native delivery registry protocol');
    }
    return value;
}
const MAX_DELIVERY_OWNERS = 256;
function disposedDelivery() {
    throw new SubagentError('AgentTeams delivery guard was disposed or changed', 'NOT_RESUMABLE');
}
/** One native wrapper set, all awaited checks, then all fences and native call. */
export function guardSubagentDelivery(ctx, isRetired, assertDelivery) {
    const runtime = ctx.subagents;
    const host = boundary(runtime);
    if (typeof host.followup !== 'function' && ((typeof host[hostPromptQueue] !== 'function' && typeof host[hostPromptDeliver] !== 'function') || typeof host.sendMessage !== 'function')) {
        return unsupported('cannot install complete retired-member guard');
    }
    ctx.effect(() => {
        if (typeof isRetired !== 'function' || assertDelivery !== undefined && typeof assertDelivery !== 'function') {
            return unsupported('delivery registry accepts trusted callbacks only');
        }
        let facade;
        for (const key of deliveryKeys) {
            const installed = Object.getOwnPropertyDescriptor(host, key)?.value;
            if (typeof installed !== 'function')
                continue;
            const found = deliveryFacade(installed);
            if (found === undefined)
                continue;
            if (facade !== undefined && facade !== found)
                return unsupported('conflicting native delivery registries');
            facade = found;
        }
        if (facade !== undefined) {
            // A partially replaced wrapper set cannot prove a single final pipeline.
            // Never silently stack another guard over incompatible/native replacements.
            for (const key of deliveryKeys) {
                const current = Object.getOwnPropertyDescriptor(host, key)?.value;
                if (typeof current === 'function' && deliveryFacade(current) !== facade)
                    return unsupported('incomplete native delivery registry wrapper set');
            }
        }
        if (facade === undefined) {
            const restores = [];
            const state = { installed: true, owners: new Set(), revision: 0, restore: () => { for (const restore of restores)
                    restore(); } };
            const register = (retired, fence) => {
                if (!state.installed)
                    disposedDelivery();
                if (typeof retired !== 'function' || fence !== undefined && typeof fence !== 'function')
                    return unsupported('delivery registry accepts trusted callbacks only');
                // Closed scoped ownership cannot safely be evicted: its old actors must
                // never become unrelated. Refuse overflow rather than delete tombstones.
                if (state.owners.size >= MAX_DELIVERY_OWNERS)
                    throw new Error('AgentTeams delivery owner limit reached; replace the native runtime');
                const owner = { active: true, isRetired: retired, ...fence === undefined ? {} : { assertDelivery: fence } };
                state.owners.add(owner);
                state.revision++;
                return () => {
                    if (!owner.active)
                        return;
                    owner.active = false;
                    // Legacy-only owners restore their descriptors. Managed owners leave
                    // deny tombstones and the SAME facade alive across module unloads.
                    if (owner.assertDelivery === undefined)
                        state.owners.delete(owner);
                    if (state.owners.size === 0) {
                        state.installed = false;
                        state.restore();
                    }
                };
            };
            facade = Object.freeze(Object.assign(Object.create(null), { version: 1, register }));
            for (const key of deliveryKeys) {
                const original = host[key];
                if (typeof original !== 'function')
                    continue;
                const descriptor = Object.getOwnPropertyDescriptor(host, key);
                const guarded = async function (...args) {
                    const sender = args[0], targetId = args[1];
                    const revision = state.revision;
                    const owners = [...state.owners];
                    // No owner may run its final fence until EVERY async check finishes.
                    for (const owner of owners) {
                        if (owner.active && await owner.isRetired(sender, targetId)) {
                            throw new SubagentError(`AgentTeams member "${targetId}" was retired and cannot be resumed`, 'NOT_RESUMABLE');
                        }
                    }
                    // Registration during a wait has not had its retirement check. Deny
                    // rather than invoke native with an incomplete set of checks.
                    if (revision !== state.revision)
                        disposedDelivery();
                    for (const owner of owners) {
                        const ownership = owner.assertDelivery?.(sender, targetId);
                        if (!owner.active && owner.assertDelivery !== undefined && ownership !== 'unrelated')
                            disposedDelivery();
                    }
                    // Deliberately in THIS continuation: extracting an async "check all"
                    // helper would introduce another microtask gap after the last fence.
                    // Preserve the CURRENT Cordis consumer proxy, not the installer ctx
                    // which may already be disposed after module/plugin HMR.
                    return Reflect.apply(original, this, args);
                };
                Object.defineProperty(guarded, DELIVERY_REGISTRY_PROPERTY, { value: facade, enumerable: false, writable: false, configurable: false });
                Object.defineProperty(host, key, { value: guarded, writable: true, configurable: true });
                restores.push(() => {
                    if (Object.getOwnPropertyDescriptor(host, key)?.value !== guarded)
                        return;
                    if (descriptor === undefined)
                        Reflect.deleteProperty(host, key);
                    else
                        Object.defineProperty(host, key, descriptor);
                });
            }
        }
        return facade.register(isRetired, assertDelivery);
    }, 'agent-teams: retired member guard');
}
/**
 * Names the host's `tools.restrict()` would admit for this agent's layer
 * chain, or undefined when the host does not expose its registry view.
 * restrict() rejects unknown names with a hard error, so the spawn path must
 * check entries against this view before forwarding them. Source:
 * dsh-tools view()/restrict() in 0.1.5-rc.1; older Harness generations lack
 * the surface and keep the verbatim list.
 */
export function restrictableToolNames(agent) {
    const tools = agent?.ctx?.tools;
    if (typeof tools?.view !== 'function')
        return undefined;
    try {
        const names = tools.view.call(tools, agent.ctx)?.restrictableNames;
        return names instanceof Set ? names : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * Member `toolFilter` for one spawn. Captain-only names are registered by
 * this plugin itself and always resolvable; the depth-related entries name
 * HOST tools and are only known under some compositions, so they must be
 * resolved against the running host's registry: the delegation tool name is
 * host configuration (dsh-tool-subagent `toolName`, default `subagent`,
 * renamed per composition, e.g. `subagent_fork` in web-style profiles), and
 * forwarding a name the host dropped aborts every member spawn (#163, #164).
 * Depth enforcement itself does not depend on these names —
 * installMemberDelegationGuard bounds descendant creation by parent chain.
 *
 * This is the legacy filter of a member without a configured tool policy; a
 * selected policy resolves through `resolveMemberToolFilter` instead (#59).
 */
export function memberToolFilter(maxDepth, knownTools) {
    return resolveMemberToolFilter(undefined, { maxDepth, knownTools });
}
/**
 * Names a `tools.restrict()` rejection reported as unknown, or an empty list
 * for every other failure. The host names the offenders verbatim
 * (`tools.restrict() names unknown global tool "x"; known global tools: …`);
 * only that report may relax a filter (#164, #166).
 */
function unknownToolNames(error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('unknown global tool'))
        return [];
    return [...message.matchAll(/"([^"]+)"/g)].map(match => match[1]);
}
/**
 * Start one member, dropping only the built-in filter names the host reports
 * as unknown and retrying.
 *
 * Resolving the filter against the registry view ({@link memberToolFilter})
 * only covers hosts that expose one. A rejected filter still leaves the member
 * without a session for the lifetime of the team, so the start must survive the
 * cases that resolution cannot see — no registry view, a name that is known but
 * not restrictable, a composition that mounted differently than expected. The
 * host names the offenders in its rejection, so the relaxable ones are removed
 * and the start retried.
 *
 * Only `relaxableDeny` names may be dropped, and only from `deny`. The default
 * is exactly the built-in captain-only and depth entries (#163/#164); a name an
 * owner-declared tool policy contributed is never removed, because silently
 * spawning a member with a different filter than the owner declared is contract
 * drift, not recovery. Dropping a denied name the host does not register
 * changes nothing; dropping an allowed name would loosen the policy, so `allow`
 * is never relaxed and the four required coordination tools can never be
 * removed.
 * @param start - performs one start attempt for the given `toolFilter`.
 * @param filter - the filter to attempt first.
 * @param relaxableDeny - built-in deny names the retry may drop.
 * @returns the started member.
 */
export async function startMemberWithLenientFilter(start, filter, relaxableDeny = BUILTIN_DENY_TOOLS) {
    const current = {
        ...filter.allow === undefined ? {} : { allow: [...filter.allow] },
        deny: [...filter.deny],
    };
    for (;;) {
        try {
            return await start(current);
        }
        catch (error) {
            const unknown = unknownToolNames(error);
            if (unknown.length === 0)
                throw error;
            const droppable = unknown.filter(name => relaxableDeny.includes(name) && current.deny.includes(name));
            if (droppable.length === 0)
                throw error;
            current.deny = current.deny.filter(name => !droppable.includes(name));
        }
    }
}
/** Targeted recursive cancellation renamed with the unified activation manager. */
export async function drainMemberChildren(runtime, parent, ids) {
    const host = runtime;
    const drain = host.drainChildren ?? host.drainContinuableChildren;
    if (typeof drain !== 'function')
        return unsupported('missing targeted child drain');
    await drain.call(runtime, parent, ids);
}
