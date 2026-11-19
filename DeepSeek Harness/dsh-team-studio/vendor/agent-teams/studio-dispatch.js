import { canonicalStudioJson } from "./studio-authority.js";
const errorOf = (reason) => reason instanceof Error ? reason : new Error(String(reason).slice(0, 2048));
function text(value, max = 2048) {
    if (typeof value !== 'string' || value.length === 0 || value.length > max)
        throw new Error('STUDIO_DISPATCH_SPEC');
}
function metadata(spec) {
    text(spec.ownerScopeId);
    text(spec.parentId);
    text(spec.memberName);
    if (spec.mode !== 'start' && spec.mode !== 'resume')
        throw new Error('STUDIO_DISPATCH_SPEC_MODE');
    if (spec.mode === 'resume')
        text(spec.priorSessionId);
    else if (spec.priorSessionId !== undefined)
        throw new Error('STUDIO_DISPATCH_SPEC_PRIOR_SESSION');
    if (spec.parentRef === null || typeof spec.parentRef !== 'object')
        throw new Error('STUDIO_DISPATCH_PARENT_REQUIRED');
    if (spec.route === null || typeof spec.route !== 'object')
        throw new Error('STUDIO_DISPATCH_SPEC_ROUTE');
    text(spec.route.provider);
    text(spec.route.model);
    if (spec.route.reasoningEffort !== undefined)
        text(spec.route.reasoningEffort);
    if (Object.keys(spec.route).some(key => !['provider', 'model', 'reasoningEffort'].includes(key)))
        throw new Error('STUDIO_DISPATCH_SPEC_ROUTE');
    // Persona and turn payload are bound bytes, never interpreted as rights.
    // Empty text is portable; the outer approved plan validates its own schema.
    if (typeof spec.persona !== 'string' || typeof spec.turnPrompt !== 'string')
        throw new Error('STUDIO_DISPATCH_SPEC_PROMPT');
    return canonicalStudioJson({ ownerScopeId: spec.ownerScopeId, parentId: spec.parentId, memberName: spec.memberName, mode: spec.mode,
        ...(spec.priorSessionId === undefined ? {} : { priorSessionId: spec.priorSessionId }),
        route: spec.route, persona: spec.persona, turnPrompt: spec.turnPrompt, filter: spec.filter });
}
export function createStudioDispatch(options) {
    const assertLive = options.assertLive, getActor = options.getActor, now = options.now ?? Date.now;
    const ttlMs = options.ttlMs ?? 30000, maxPending = options.maxPending ?? 8;
    if (typeof assertLive !== 'function' || typeof getActor !== 'function' || typeof now !== 'function'
        || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 300000
        || !Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 32)
        throw new Error('STUDIO_DISPATCH_OPTIONS');
    const control = Object.freeze(Object.create(null));
    const records = new WeakMap(), pending = new Set();
    let revoked = false;
    function requireControl(candidate) { if (candidate !== control)
        throw new Error('STUDIO_DISPATCH_CONTROL_DENIED'); }
    function stop(record, reason) {
        if (record.status !== 'pending')
            return;
        record.status = 'failed';
        pending.delete(record);
        clearTimeout(record.timer);
        record.reject(errorOf(reason));
    }
    function lookup(candidate, ticket) {
        requireControl(candidate);
        const record = records.get(ticket);
        if (!record)
            throw new Error('STUDIO_DISPATCH_TICKET_DENIED');
        return record;
    }
    function check(record) {
        if (record.status !== 'pending')
            throw new Error('STUDIO_DISPATCH_TICKET_CONSUMED_OR_USED');
        try {
            if (revoked)
                throw new Error('STUDIO_DISPATCH_REVOKED');
            assertLive();
            const time = now();
            if (!Number.isFinite(time) || time >= record.expiresAt)
                throw new Error('STUDIO_DISPATCH_EXPIRED');
            if (getActor(record.parentId) !== record.parentRef)
                throw new Error('STUDIO_DISPATCH_PARENT_REPLACED');
        }
        catch (error) {
            stop(record, error);
            throw error;
        }
    }
    return {
        control,
        issue(candidate, spec) {
            requireControl(candidate);
            if (revoked)
                throw new Error('STUDIO_DISPATCH_REVOKED');
            assertLive();
            const fingerprint = metadata(spec);
            if (getActor(spec.parentId) !== spec.parentRef)
                throw new Error('STUDIO_DISPATCH_PARENT_REQUIRED');
            const time = now();
            if (!Number.isFinite(time))
                throw new Error('STUDIO_DISPATCH_OPTIONS_CLOCK');
            // Also release expired slots when an injected clock jumps forward.
            for (const record of pending)
                if (time >= record.expiresAt)
                    stop(record, new Error('STUDIO_DISPATCH_EXPIRED'));
            if (pending.size >= maxPending)
                throw new Error('STUDIO_DISPATCH_PENDING_LIMIT');
            const ticket = Object.freeze(Object.create(null));
            let resolve, reject;
            const ack = new Promise((accept, deny) => { resolve = accept; reject = deny; });
            // Native creation may fail without ever calling observe. Attach rejection
            // observation immediately, but return the ORIGINAL rejecting ACK to users.
            void ack.catch(() => undefined);
            const record = { ticket, ownerScopeId: spec.ownerScopeId, parentId: spec.parentId, parentRef: spec.parentRef,
                mode: spec.mode, ...(spec.priorSessionId === undefined ? {} : { priorSessionId: spec.priorSessionId, warmActor: getActor(spec.priorSessionId) }),
                fingerprint, turnPrompt: spec.turnPrompt, expiresAt: time + ttlMs, status: 'pending', ack, resolve, reject };
            records.set(ticket, record);
            pending.add(record);
            record.timer = setTimeout(() => stop(record, new Error('STUDIO_DISPATCH_EXPIRED')), ttlMs);
            record.timer.unref();
            return ticket;
        },
        /** Synchronous validation/recording; returned promise waits for native ACK.
         * This is not an async function: invalid observations fail synchronously. */
        observe(candidateControl, ticket, candidate) {
            const record = lookup(candidateControl, ticket);
            check(record);
            try {
                text(candidate.id);
                if (record.observed)
                    throw new Error('STUDIO_DISPATCH_OBSERVATION_ALREADY_USED');
                if (candidate.actor === null || typeof candidate.actor !== 'object' || getActor(candidate.id) !== candidate.actor)
                    throw new Error('STUDIO_DISPATCH_ACTOR_DENIED');
                const observedMetadata = { ...candidate,
                    mode: candidate.mode === undefined ? record.mode : candidate.mode,
                    turnPrompt: candidate.turnPrompt === undefined ? record.turnPrompt : candidate.turnPrompt,
                    ...(candidate.priorSessionId === undefined && record.priorSessionId !== undefined ? { priorSessionId: record.priorSessionId } : {}),
                };
                if (candidate.id === record.parentId || candidate.parentRef !== record.parentRef || metadata(observedMetadata) !== record.fingerprint
                    || record.mode === 'resume' && candidate.id !== record.priorSessionId)
                    throw new Error('STUDIO_DISPATCH_BINDING_DENIED');
                record.observed = { id: candidate.id, actor: candidate.actor };
                return record.ack;
            }
            catch (error) {
                stop(record, error);
                throw error;
            }
        },
        confirm(candidateControl, ticket, nativeSessionId) {
            const record = lookup(candidateControl, ticket);
            check(record);
            try {
                text(nativeSessionId);
                if (record.observed) {
                    if (record.observed.id !== nativeSessionId)
                        throw new Error('STUDIO_DISPATCH_BINDING_DENIED');
                    if (getActor(nativeSessionId) !== record.observed.actor)
                        throw new Error('STUDIO_DISPATCH_ACTOR_REPLACED');
                }
                else {
                    if (record.mode !== 'resume' || nativeSessionId !== record.priorSessionId || record.warmActor === undefined
                        || getActor(nativeSessionId) !== record.warmActor)
                        throw new Error('STUDIO_DISPATCH_ACTOR_OBSERVATION_REQUIRED');
                }
                record.status = 'consumed';
                pending.delete(record);
                clearTimeout(record.timer);
                record.resolve();
            }
            catch (error) {
                stop(record, error);
                throw error;
            }
        },
        fail(candidateControl, ticket, reason) {
            const record = lookup(candidateControl, ticket);
            if (record.status !== 'pending')
                throw new Error('STUDIO_DISPATCH_TICKET_CONSUMED_OR_USED');
            stop(record, reason);
        },
        revoke(candidateControl) {
            requireControl(candidateControl);
            revoked = true;
            for (const record of pending)
                stop(record, new Error('STUDIO_DISPATCH_REVOKED'));
        },
        /** Pending-native enqueue routing only, never permission for model entry.
         * Requires private control+ticket and a previously observed live object. */
        isPendingCandidate(candidateControl, ticket, actorId) {
            const record = lookup(candidateControl, ticket);
            if (record.status !== 'pending')
                return false;
            check(record);
            const observed = record.observed;
            return observed !== undefined && observed.id === actorId && getActor(actorId) === observed.actor;
        },
    };
}
