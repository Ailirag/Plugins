import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createAgentTeamsCore, haltTeamWork } from "./tools.js";
import { readTeam } from "./state.js";
import { canonicalStudioJson, createStudioAuthority } from "./studio-authority.js";
import { normalizeStudioWorkPlan, createNativePlan, assertStudioWorkTeam, studioMemberTools, STUDIO_COORDINATION_TOOLS, STUDIO_TOOL_POLICY_ID } from "./studio-work-plan.js";
import { createStudioDispatch } from "./studio-dispatch.js";
import { memberPersona } from "./members.js";
const sharedRuntimes = new WeakMap();
/** One internal service/core per Host owner context and protected root. This is
 * a JS library, not an additional ctx service or model-facing dispatcher.
 * The registry supports concurrent scopes; the product admission limit belongs
 * to the Studio adapter and remains one active managed execution in v1. */
export function createStudioRuntime(ctx, options) {
    const stateRoot = options.stateRoot;
    if (!isAbsolute(stateRoot))
        throw new Error('STUDIO_ABSOLUTE_ROOT_REQUIRED');
    let roots = sharedRuntimes.get(ctx);
    if (!roots) {
        roots = new Map();
        sharedRuntimes.set(ctx, roots);
    }
    const existing = roots.get(stateRoot);
    if (existing)
        return existing;
    const scopes = new Map(), actorScopes = new Map();
    // Compact deny identities intentionally outlive collected authority. No Agent,
    // scope guard, profile, promise or host callback is retained in tombstones.
    const retiredActors = new Set(), retiredTeams = new Set();
    const profileRefs = new Map(), policyRefs = new Map();
    const dispatchOwners = new WeakMap();
    const profiles = Object.create(null);
    const toolPolicies = Object.create(null);
    toolPolicies[STUDIO_TOOL_POLICY_ID] = { allow: [...STUDIO_COORDINATION_TOOLS] };
    const control = Object.freeze(Object.create(null));
    let closed = false;
    const requireControl = (candidate) => { if (candidate !== control)
        throw new Error('STUDIO_RUNTIME_CONTROL_DENIED'); };
    const ownedScope = (teamId) => {
        const scope = scopes.get(teamId);
        if (!scope)
            throw new Error('STUDIO_SCOPE_NOT_OWNED_RECOVERY_REQUIRED');
        return scope;
    };
    const sharedGuard = {
        ownsMember(identity) {
            // Reserved unknown/cold Studio descriptors are denied, not restored from
            // JSON. A disposed owner ignores a NEW owner's unrelated descriptors.
            return scopes.has(identity.teamId) || retiredTeams.has(identity.teamId) || !closed && identity.teamId.startsWith('studio-');
        },
        assertActive(team, point, memberName) {
            if (closed)
                throw new Error('STUDIO_RUNTIME_CLOSED');
            ownedScope(team.id).guard.assertActive(team, point, memberName);
        },
        beginMemberDispatch(input) {
            if (closed)
                throw new Error('STUDIO_RUNTIME_CLOSED');
            const scope = ownedScope(input.team.id);
            const ticket = scope.guard.beginMemberDispatch(input);
            dispatchOwners.set(ticket, scope);
            return ticket;
        },
        confirmMemberDispatch(ticket, sessionId) {
            const scope = dispatchOwners.get(ticket);
            if (!scope)
                throw new Error('STUDIO_DISPATCH_OWNER_DENIED');
            scope.guard.confirmMemberDispatch(ticket, sessionId);
            dispatchOwners.delete(ticket);
        },
        failMemberDispatch(ticket, error) {
            const scope = dispatchOwners.get(ticket);
            if (!scope)
                throw new Error('STUDIO_DISPATCH_OWNER_DENIED');
            try {
                scope.guard.failMemberDispatch(ticket, error);
            }
            finally {
                dispatchOwners.delete(ticket);
            }
        },
        assertDelivery(sender, targetId) {
            if (retiredActors.has(sender.id) || retiredActors.has(targetId))
                throw new Error('STUDIO_RELEASED_ACTOR_DENIED');
            const source = actorScopes.get(sender.id), target = actorScopes.get(targetId);
            if (!source && !target)
                return 'unrelated';
            if (!source || source !== target)
                throw new Error('STUDIO_CROSS_SCOPE_DELIVERY_DENIED');
            if (closed)
                throw new Error('STUDIO_RUNTIME_CLOSED');
            ownedScope(source).guard.assertDelivery(sender, targetId);
            return 'owned';
        },
        prepareMember(childCtx, child, identity) {
            if (closed)
                throw new Error('STUDIO_RUNTIME_CLOSED');
            return ownedScope(identity.teamId).guard.prepareMember(childCtx, child, identity);
        },
        memberTools(teamId, memberName) { return ownedScope(teamId).guard.memberTools(teamId, memberName); },
        settleDispatch(team, outcome) {
            // Already attempted effects still settle after revoke/unload. Registry
            // ownership is retained; this path does NOT restore or require a lease.
            return ownedScope(team.id).guard.settleDispatch?.(team, outcome);
        },
    };
    const core = createAgentTeamsCore(ctx, { stateDir: stateRoot, memberProvider: 'spawn', memberMaxDepth: 0, maxMembers: 8,
        studio: sharedGuard, profiles, toolPolicies });
    const state = {
        stateRoot, core, profiles, toolPolicies,
        register(scope, seed) {
            if (closed)
                throw new Error('STUDIO_RUNTIME_CLOSED');
            if (scopes.size >= 256)
                throw new Error('STUDIO_SCOPE_REGISTRY_LIMIT');
            if (scopes.has(scope.teamId) || retiredTeams.has(scope.teamId) || actorScopes.has(scope.captainId) || retiredActors.has(scope.captainId))
                throw new Error('STUDIO_SCOPE_ALREADY_REGISTERED');
            const priorProfile = profiles[seed.profileId];
            if (priorProfile && canonicalStudioJson(priorProfile) !== canonicalStudioJson(seed.profile))
                throw new Error('STUDIO_IMMUTABLE_PROFILE_COLLISION');
            for (const [id, policy] of Object.entries(seed.toolPolicies)) {
                const previous = toolPolicies[id];
                if (previous && canonicalStudioJson(previous) !== canonicalStudioJson(policy))
                    throw new Error('STUDIO_IMMUTABLE_POLICY_COLLISION');
            }
            if (!priorProfile)
                Object.defineProperty(profiles, seed.profileId, { value: JSON.parse(canonicalStudioJson(seed.profile)), enumerable: true, writable: false, configurable: true });
            profileRefs.set(seed.profileId, (profileRefs.get(seed.profileId) ?? 0) + 1);
            for (const [id, policy] of Object.entries(seed.toolPolicies)) {
                if (!toolPolicies[id])
                    Object.defineProperty(toolPolicies, id, { value: JSON.parse(canonicalStudioJson(policy)), enumerable: true, writable: false, configurable: true });
                policyRefs.set(id, (policyRefs.get(id) ?? 0) + 1);
            }
            scopes.set(scope.teamId, scope);
            actorScopes.set(scope.captainId, scope.teamId);
        },
        registerActor(teamId, actor) {
            ownedScope(teamId);
            const previous = actorScopes.get(actor.id);
            if (retiredActors.has(actor.id) || previous && previous !== teamId)
                throw new Error('STUDIO_ACTOR_CROSS_SCOPE_REUSE');
            actorScopes.set(actor.id, teamId);
        },
        collect(teamId) {
            const scope = ownedScope(teamId);
            if (!scope.isClosed() || scope.pendingOperations() !== 0)
                throw new Error('STUDIO_RELEASE_NOT_QUIESCENT');
            // The caller has proved native drain + scheduler quiescence, not a JSON
            // finished flag. Publish deny tombstones BEFORE deleting live ownership.
            retiredTeams.add(teamId);
            for (const [id, owner] of actorScopes)
                if (owner === teamId) {
                    retiredActors.add(id);
                    actorScopes.delete(id);
                }
            scopes.delete(teamId);
            const profileCount = (profileRefs.get(scope.profileId) ?? 1) - 1;
            if (profileCount === 0) {
                profileRefs.delete(scope.profileId);
                Reflect.deleteProperty(profiles, scope.profileId);
            }
            else
                profileRefs.set(scope.profileId, profileCount);
            for (const id of scope.policyIds) {
                const count = (policyRefs.get(id) ?? 1) - 1;
                if (count === 0) {
                    policyRefs.delete(id);
                    if (id !== STUDIO_TOOL_POLICY_ID)
                        Reflect.deleteProperty(toolPolicies, id);
                }
                else
                    policyRefs.set(id, count);
            }
        },
    };
    const revokeAll = () => { closed = true; for (const scope of scopes.values())
        scope.revoke(); };
    // Register LAST so normal reverse-order owner disposal fences every scope
    // before removing core contributions/native wrapper registrations.
    ctx.effect(() => () => { revokeAll(); });
    const runtime = {
        control,
        createController(candidate, scopeOptions) {
            requireControl(candidate);
            if (closed)
                throw new Error('STUDIO_RUNTIME_CLOSED');
            return buildStudioController(ctx, { ...scopeOptions, stateRoot }, state);
        },
        inspect() {
            return { apiVersion: 1, coreInstances: 1, closed, scopes: scopes.size,
                activeScopes: [...scopes.values()].filter(scope => !scope.isClosed()).length, actorBindings: actorScopes.size,
                profiles: Object.keys(profiles).length, policies: Object.keys(toolPolicies).length,
                actorTombstones: retiredActors.size, teamTombstones: retiredTeams.size,
                pendingOperations: [...scopes.values()].reduce((sum, scope) => sum + scope.pendingOperations(), 0) };
        },
        revoke(candidate) { requireControl(candidate); revokeAll(); },
        async close(candidate) {
            requireControl(candidate);
            revokeAll();
            const results = await Promise.allSettled([...scopes.values()].map(scope => scope.release()));
            const failed = results.filter(result => result.status === 'rejected');
            if (failed.length)
                throw new AggregateError(failed.map(result => result.reason), 'STUDIO_RUNTIME_DRAIN_FAILED');
        },
    };
    roots.set(stateRoot, runtime);
    return runtime;
}
/** Compatibility constructor now shares the owner runtime instead of mounting a
 * scheduler/guard stack for every WorkItem. Host callbacks remain trusted code. */
export function createStudioController(ctx, options) {
    const runtime = createStudioRuntime(ctx, { stateRoot: options.stateRoot });
    return runtime.createController(runtime.control, options);
}
function installCaptainFence(ctx, id, check) {
    const gate = { check };
    ctx.effect(() => ctx.on('agent/pre-step', (payload, next) => {
        if (payload.agent.id !== id)
            return next();
        return gate.check ? gate.check(payload.agent, next) : Promise.resolve({ kind: 'reject' });
    }));
    // The surviving SDK actor keeps a tiny permanent denial, not old authority.
    return () => { gate.check = undefined; };
}
function installMemberFence(ctx, check) {
    const gate = { check };
    ctx.effect(() => ctx.tools.guard(exec => gate.check?.(exec.agent) ? undefined : 'Studio native binding not ready'));
    return () => { gate.check = undefined; };
}
function buildStudioController(ctx, options, shared) {
    if (!isAbsolute(options.stateRoot) || !isAbsolute(options.binding.projectRoot))
        throw new Error('STUDIO_ABSOLUTE_ROOT_REQUIRED');
    const captain = options.captain;
    if (ctx.agents.get(captain.id) !== captain || captain.session.header.cwd !== options.binding.projectRoot)
        throw new Error('STUDIO_CAPTAIN_BINDING_REQUIRED');
    if (typeof options.prepareMember !== 'function' || typeof options.commitAdmission !== 'function')
        throw new Error('STUDIO_HOST_BINDING_REQUIRED');
    const stateRoot = options.stateRoot;
    const binding = JSON.parse(canonicalStudioJson(options.binding));
    const prepareMember = options.prepareMember, commitAdmission = options.commitAdmission, settleDispatch = options.settleDispatch;
    const plan = normalizeStudioWorkPlan(options.plan);
    const runtime = options.config;
    if (Object.keys(runtime).some(key => !['memberProvider', 'maxMembers', 'memberMaxDepth'].includes(key))
        || runtime.memberMaxDepth !== undefined && runtime.memberMaxDepth !== 0
        || !Number.isSafeInteger(runtime.maxMembers) || runtime.maxMembers < plan.members.length || runtime.maxMembers > 8
        || runtime.memberProvider !== 'spawn')
        throw new Error('STUDIO_UNREVIEWED_RUNTIME_CONFIG');
    const seed = createNativePlan(plan);
    const authority = createStudioAuthority();
    const staged = authority.stage(authority.control, { binding, plan: JSON.parse(canonicalStudioJson(plan)) });
    const expected = { binding: staged.binding, planHash: staged.planHash, planRevision: staged.planRevision };
    const teamId = `studio-${createHash('sha256').update(canonicalStudioJson(expected)).digest('hex').slice(0, 40)}`;
    const control = Object.freeze(Object.create(null));
    let lease, closed = false, stageStarted = false, stageComplete = false, approvalStarted = false;
    const actors = new Map([[captain.id, captain]]);
    const memberReady = new Set();
    const approvedPersonas = new Map();
    const pendingDispatches = new Map();
    const ticketMembers = new WeakMap();
    let dispatch;
    let released = false, recoveryRequired = false, activeOperations = 0;
    let releasing;
    const idleWaiters = new Set(), detachFences = [];
    function operationDone() {
        activeOperations--;
        if (activeOperations === 0) {
            for (const resolve of idleWaiters)
                resolve();
            idleWaiters.clear();
        }
    }
    async function tracked(work) {
        activeOperations++;
        try {
            return await work();
        }
        finally {
            operationDone();
        }
    }
    async function awaitIdle() {
        while (activeOperations !== 0)
            await new Promise(resolve => idleWaiters.add(resolve));
    }
    const requireControl = (candidate) => { if (candidate !== control)
        throw new Error('STUDIO_CONTROL_DENIED'); };
    const assertLease = () => {
        if (closed || !lease)
            throw new Error('STUDIO_CONTROLLER_NOT_ADMITTED');
        authority.assertAdmission(lease, expected);
    };
    const revoke = () => {
        closed = true;
        authority.revoke(authority.control);
        lease = undefined;
        if (dispatch)
            dispatch.revoke(dispatch.control);
        // Keep the bounded in-flight correlation until its SDK outcome settles.
        // Revoke closes readiness, not bookkeeping for an already accepted effect.
    };
    const guard = {
        memberTools(id, name) { if (id !== teamId)
            throw new Error('STUDIO_SCOPE_NOT_OWNED'); return studioMemberTools(plan, name); },
        beginMemberDispatch(input) {
            try {
                guard.assertActive(input.team, 'dispatch-ticket-issue', input.memberName);
                const nativeMember = input.team.members.find(member => member.name === input.memberName);
                const reviewed = plan.members.find(member => member.name === input.memberName);
                if (!dispatch || !nativeMember || !reviewed || input.captain !== captain || ctx.agents.get(captain.id) !== captain
                    || input.persona !== approvedPersonas.get(input.memberName))
                    throw new Error('STUDIO_DISPATCH_PLAN_MISMATCH');
                const route = JSON.parse(JSON.stringify(input.route));
                const expectedRoute = { provider: reviewed.provider, model: reviewed.model,
                    ...(reviewed.reasoningEffort === undefined ? {} : { reasoningEffort: reviewed.reasoningEffort }) };
                if (canonicalStudioJson(route) !== canonicalStudioJson(expectedRoute))
                    throw new Error('STUDIO_DISPATCH_ROUTE_MISMATCH');
                if (input.mode === 'resume' ? !input.sessionId || input.sessionId !== nativeMember.id : nativeMember.id !== '')
                    throw new Error('STUDIO_DISPATCH_SESSION_MISMATCH');
                if (pendingDispatches.has(input.memberName))
                    throw new Error('STUDIO_DISPATCH_ALREADY_PENDING');
                const spec = { ownerScopeId: teamId, parentId: captain.id, parentRef: captain,
                    memberName: input.memberName, mode: input.mode,
                    ...(input.mode === 'resume' ? { priorSessionId: input.sessionId } : {}), route,
                    persona: input.persona, turnPrompt: input.prompt, filter: JSON.parse(canonicalStudioJson(input.toolFilter)) };
                const ticket = dispatch.issue(dispatch.control, spec);
                pendingDispatches.set(input.memberName, { ticket, spec });
                ticketMembers.set(ticket, input.memberName);
                return ticket;
            }
            catch (error) {
                revoke();
                throw error;
            }
        },
        confirmMemberDispatch(ticket, sessionId) {
            if (!dispatch)
                throw new Error('STUDIO_DISPATCH_NOT_READY');
            const memberName = ticketMembers.get(ticket);
            if (!memberName || pendingDispatches.get(memberName)?.ticket !== ticket)
                throw new Error('STUDIO_DISPATCH_TICKET_DENIED');
            const pending = pendingDispatches.get(memberName);
            try {
                dispatch.confirm(dispatch.control, ticket, sessionId);
                pendingDispatches.delete(memberName);
            }
            catch (error) {
                revoke();
                // The SDK has ALREADY accepted this real session. Failed readiness
                // confirmation cannot turn that transport fact into non-delivery.
                // No ACK/readiness promise is resolved here; all model guards stay shut.
                const knownNative = pending.spec.mode === 'resume' ? sessionId === pending.spec.priorSessionId
                    : actors.get(sessionId)?.session.header.parentSession === captain.id;
                if (knownNative) {
                    pendingDispatches.delete(memberName);
                    return;
                }
                throw error;
            }
        },
        failMemberDispatch(ticket, error) {
            const memberName = ticketMembers.get(ticket);
            if (!dispatch || !memberName)
                throw new Error('STUDIO_DISPATCH_TICKET_DENIED');
            try {
                if (!closed)
                    dispatch.fail(dispatch.control, ticket, error);
            }
            finally {
                pendingDispatches.delete(memberName);
                revoke();
            }
        },
        assertActive(team) {
            assertLease();
            try {
                if (team.id !== teamId || team.captainSessionId !== captain.id)
                    throw new Error('STUDIO_TEAM_BINDING_MISMATCH');
                if (team.halted === true)
                    throw new Error('STUDIO_NATIVE_HALTED_RECOVERY_REQUIRED');
                if (team.members.some(member => !!member.spawnError))
                    throw new Error('STUDIO_NATIVE_START_FAILED');
                // Native in-memory records occasionally carry undefined optional fields;
                // serialized state is the portable contract checked by the plan validator.
                assertStudioWorkTeam(plan, JSON.parse(JSON.stringify(team)));
            }
            catch (error) {
                revoke();
                throw error;
            }
        },
        assertDelivery(sender, targetId) {
            const target = actors.get(targetId), source = actors.get(sender.id);
            if (!target && !source)
                return 'unrelated'; // routing only, never authority
            assertLease();
            if (source !== sender || ctx.agents.get(sender.id) !== sender)
                throw new Error('STUDIO_DELIVERY_ACTOR_DENIED');
            const pendingNative = sender === captain && dispatch !== undefined && [...pendingDispatches.values()]
                .some(({ ticket }) => dispatch.isPendingCandidate(dispatch.control, ticket, targetId));
            if (!target || (targetId !== captain.id && !memberReady.has(targetId) && !pendingNative))
                throw new Error('STUDIO_DELIVERY_TARGET_DENIED');
            return 'owned';
        },
        async settleDispatch(team, outcome) {
            activeOperations++;
            try {
                const unresolvedFirstSlot = outcome.outcome === 'unknown' && outcome.memberId === ''
                    && team.members.some(member => member.name === outcome.memberName && member.id === '');
                if (team.id !== teamId || team.captainSessionId !== captain.id || outcome.captainSessionId !== captain.id
                    || !actors.has(outcome.memberId) && !unresolvedFirstSlot
                    || !plan.members.some(member => member.name === outcome.memberName))
                    throw new Error('STUDIO_SETTLEMENT_BINDING_MISMATCH');
                // Never turn uncertainty into permission for a retry. Fence first, but
                // continue recording the captured effect outcome after the lease closes.
                if (outcome.outcome === 'unknown') {
                    recoveryRequired = true;
                    revoke();
                }
                assertStudioWorkTeam(plan, JSON.parse(JSON.stringify(team)));
                await settleDispatch?.(team, outcome);
            }
            catch (error) {
                recoveryRequired = true;
                revoke();
                throw error;
            }
            finally {
                operationDone();
            }
        },
        prepareMember(childCtx, child, identity) {
            // CLOSED synchronously, including the interval before the SDK has returned
            // its actual child ID. Native metadata/labels alone never open this guard.
            detachFences.push(installMemberFence(childCtx, actor => !closed && actor === child && actors.get(child.id) === child && memberReady.has(child.id)));
            assertLease();
            const pending = pendingDispatches.get(identity.memberName);
            if (!dispatch || !pending || identity.teamId !== teamId || identity.parentSessionId !== captain.id
                || !plan.members.some(member => member.name === identity.memberName))
                throw new Error('STUDIO_MEMBER_DISPATCH_TICKET_REQUIRED');
            if (!identity.route || identity.persona === undefined || identity.toolFilter === undefined)
                throw new Error('STUDIO_MEMBER_NATIVE_SETUP_REQUIRED');
            // The bridge supplies the pending/saved native persona/filter/selection;
            // inspect the real native options too, never echo ticket metadata as proof.
            if (typeof child.options.provider === 'string' && child.options.provider !== identity.route.provider
                || typeof child.options.model === 'string' && child.options.model !== identity.route.model)
                throw new Error('STUDIO_MEMBER_NATIVE_ROUTE_MISMATCH');
            let acknowledged;
            try {
                acknowledged = dispatch.observe(dispatch.control, pending.ticket, {
                    ownerScopeId: teamId, parentId: identity.parentSessionId, parentRef: captain, memberName: identity.memberName,
                    ...(pending.spec.priorSessionId ? { priorSessionId: pending.spec.priorSessionId } : {}),
                    route: JSON.parse(JSON.stringify(identity.route)),
                    persona: identity.persona, filter: JSON.parse(canonicalStudioJson(identity.toolFilter)),
                    actor: child, id: child.id,
                });
            }
            catch (error) {
                revoke();
                throw error;
            }
            memberReady.delete(child.id);
            shared.registerActor(teamId, child);
            // Tentative closed ownership permits only the issuer's native initial
            // enqueue. No model/tool readiness until actual SDK ACK AND audit finish.
            actors.set(child.id, child);
            // Register scoped schemas synchronously before Native SDK step preparation.
            // Audit may describe this real candidate before its ACK, but neither tools
            // nor a model can become ready until BOTH native confirmation and audit.
            let audited;
            try {
                const audit = prepareMember(childCtx, child, identity);
                audited = tracked(() => Promise.resolve(audit));
            }
            catch (error) {
                revoke();
                throw error;
            }
            return tracked(() => Promise.all([acknowledged, audited]).then(() => {
                assertLease();
                if (ctx.agents.get(child.id) !== child)
                    throw new Error('STUDIO_MEMBER_NOT_LIVE');
                memberReady.add(child.id);
            }).catch(error => { revoke(); throw error; }));
        },
    };
    dispatch = createStudioDispatch({ assertLive: assertLease, getActor: id => ctx.agents.get(id) });
    if (stateRoot !== shared.stateRoot)
        throw new Error('STUDIO_RUNTIME_ROOT_MISMATCH');
    const core = shared.core;
    const create = core.definitions.find(definition => definition.name === 'agent_teams_create');
    const snapshot = async () => {
        const team = stageStarted ? await readTeam(stateRoot, teamId) : undefined;
        return { apiVersion: 1, backend: { id: 'agent-teams-studio-v1', supported: true, productionQualified: false, projectTools: false, dynamicRepair: false },
            planId: teamId, ...authority.snapshot(), ...(team ? { execution: {
                    id: team.id, captainSessionId: team.captainSessionId, phase: team.phase, halted: team.halted === true,
                    members: team.members.slice(0, 8).map(member => ({ id: member.id, name: member.name, status: member.status, provider: member.provider, model: member.model, ...(member.spawnError ? { startError: member.spawnError.slice(0, 2000) } : {}) })),
                    tasks: team.tasks.slice(0, 32).map(task => ({ id: task.id, seedId: task.profileSeedId, subject: task.subject.slice(0, 2000), status: task.status,
                        assignee: task.assignee, dependencies: [...task.dependencies], attemptId: task.attemptId,
                        outputSummary: task.output?.slice(0, 2000), outputTruncated: (task.output?.length ?? 0) > 2000 })),
                    truncated: team.members.length > 8 || team.tasks.length > 32,
                } } : {}) };
    };
    const nativeModelTools = () => Object.freeze(core.definitions.filter(definition => STUDIO_COORDINATION_TOOLS.includes(definition.name)).map(definition => ({
        ...definition,
        async execute(args, exec) {
            return tracked(async () => {
                assertLease();
                const actor = exec.agent;
                if (!actor || actors.get(actor.id) !== actor || ctx.agents.get(actor.id) !== actor)
                    throw new Error('STUDIO_MODEL_ACTOR_DENIED');
                if (actor.id === captain.id && !['agent_teams_status', 'agent_teams_send_message'].includes(definition.name))
                    throw new Error('STUDIO_CAPTAIN_TASK_MUTATION_DENIED');
                if (actor.id !== captain.id && !memberReady.has(actor.id))
                    throw new Error('STUDIO_MEMBER_NOT_READY');
                const team = await readTeam(stateRoot, teamId);
                if (!team)
                    throw new Error('STUDIO_TEAM_MISSING');
                guard.assertActive(team, 'model-operation');
                const result = await definition.execute(args, exec);
                assertLease();
                const settledTeam = await readTeam(stateRoot, teamId);
                if (!settledTeam) {
                    revoke();
                    throw new Error('STUDIO_TEAM_MISSING');
                }
                guard.assertActive(settledTeam, 'model-operation-settlement');
                return result;
            });
        },
    })));
    const controller = {
        control, snapshot, nativeModelTools,
        /** Trusted synchronous predicate for scoped FS/model-request guards. Not RPC. */
        assertActorActive(actor) {
            assertLease();
            if (actors.get(actor.id) !== actor || ctx.agents.get(actor.id) !== actor
                || actor !== captain && !memberReady.has(actor.id))
                throw new Error('STUDIO_ACTOR_NOT_READY');
        },
        async stage(candidate) {
            requireControl(candidate);
            if (closed || stageStarted)
                throw new Error('STUDIO_STAGE_ALREADY_USED');
            stageStarted = true;
            activeOperations++;
            try {
                await create.execute({ ...seed.create, name: teamId }, { agent: captain, signal: new AbortController().signal });
                const team = await readTeam(stateRoot, teamId);
                if (!team || team.phase !== 'staged' || team.members.some(member => member.id !== ''))
                    throw new Error('STUDIO_STAGE_NOT_INERT');
                assertStudioWorkTeam(plan, team);
                for (const member of team.members)
                    approvedPersonas.set(member.name, memberPersona(team, member, stateRoot));
                if (closed)
                    throw new Error('STUDIO_STAGE_REVOKED');
                stageComplete = true;
                return snapshot();
            }
            catch (error) {
                revoke();
                throw error;
            }
            finally {
                operationDone();
            }
        },
        async approveAndStart(candidate, review) {
            requireControl(candidate);
            if (closed || !stageComplete || approvalStarted)
                throw new Error('STUDIO_APPROVAL_NOT_AVAILABLE');
            const reservation = authority.prepareAdmission(authority.control, review);
            approvalStarted = true;
            activeOperations++;
            try {
                const commitId = await commitAdmission({ expected: reservation.expected, grantId: reservation.grantId, expiresAt: reservation.expiresAt });
                const evidence = { ...reservation.expected, grantId: reservation.grantId, commitId };
                lease = authority.activateAdmission(authority.control, reservation.reservation, evidence);
                await core.approveStagedTeam(captain, teamId);
                assertLease();
                return snapshot();
            }
            catch (error) {
                revoke();
                throw error;
            }
            finally {
                operationDone();
            }
        },
        /** Synchronous fence first. Draining is separate and must be awaited. */
        revoke(candidate) { requireControl(candidate); revoke(); },
        async halt(candidate) {
            requireControl(candidate);
            revoke(); // never await while a live lease remains
            if (released || !stageStarted || !(await readTeam(stateRoot, teamId)))
                return { alreadyHalted: true };
            return haltTeamWork({ ctx, stateRoot, teamId, captain });
        },
        /** Trusted explicit retirement, NOT a model/JSON finished flag. No live
         * ownership is evicted until native drain and every begun effect settle. */
        release(candidate) {
            requireControl(candidate);
            if (released)
                return Promise.resolve();
            if (releasing)
                return releasing;
            revoke();
            const retiring = (async () => {
                const failures = [];
                // A failed native drain is NOT permission to abandon already-begun
                // bookkeeping. Attempt every drain, then wait our audit/metadata work
                // before reporting failure. Ownership is retained on ANY failure.
                try {
                    await controller.halt(control);
                }
                catch (error) {
                    failures.push(error);
                }
                try {
                    await core.drainTeam(binding.projectRoot, teamId);
                }
                catch (error) {
                    failures.push(error);
                }
                await awaitIdle();
                if (failures.length !== 0)
                    throw new AggregateError(failures, 'STUDIO_RELEASE_DRAIN_FAILED_RECOVERY_REQUIRED');
                if (recoveryRequired || pendingDispatches.size !== 0)
                    throw new Error('STUDIO_RELEASE_RECOVERY_REQUIRED');
                shared.collect(teamId);
                released = true;
                for (const detach of detachFences)
                    detach();
                detachFences.length = 0;
                actors.clear();
                memberReady.clear();
                approvedPersonas.clear();
                pendingDispatches.clear();
            })();
            // A failed drain retains ownership and permits only an explicit caller
            // retry after recovery. Never silently GC or turn uncertainty into retry.
            releasing = retiring.finally(() => { releasing = undefined; });
            void releasing.catch(() => undefined);
            return releasing;
        },
    };
    shared.register({ teamId, captainId: captain.id, profileId: seed.profileId, policyIds: Object.keys(seed.toolPolicies),
        guard, revoke, release: () => controller.release(control), isClosed: () => closed,
        pendingOperations: () => activeOperations + pendingDispatches.size }, seed);
    // Register ownership before contributing actor guards. Failed duplicate
    // constructors must not install a second guard on an already live captain.
    detachFences.push(installCaptainFence(captain.ctx, captain.id, (actor, next) => tracked(async () => {
        if (actor !== captain)
            return next();
        try {
            const check = async (point) => {
                assertLease();
                const fresh = await readTeam(stateRoot, teamId);
                if (!fresh) {
                    revoke();
                    throw new Error('STUDIO_TEAM_MISSING');
                }
                guard.assertActive(fresh, point);
            };
            await check('captain/pre-step');
            const result = await next();
            await check('captain/pre-step-settlement');
            return result;
        }
        catch (error) {
            ctx.logger.warn(`agent-teams: Studio captain pre-step denied (${binding.runId}/${binding.nodeId}): ${String(error)}`);
            return { kind: 'reject' };
        }
    })));
    return controller;
}
