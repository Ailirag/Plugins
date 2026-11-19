import { createHash, randomUUID } from 'node:crypto';
const MAX_BYTES = 256 * 1024;
const MAX_NODES = 10000;
const MAX_DEPTH = 32;
/** Strict portable JSON: rejects accessors, custom prototypes, sparse/extended
 * arrays, symbols, undefined, nonfinite/unsafe integer numbers, -0 and cycles.
 * Only own data descriptors are inspected; input objects are never retained.
 * This is not a sandbox for malicious JS Proxies or trusted plugin code.
 */
export function canonicalStudioJson(input) {
    const ancestors = new Set();
    let nodes = 0;
    let bytes = 0;
    const add = (text) => {
        bytes += Buffer.byteLength(text, 'utf8');
        if (bytes > MAX_BYTES)
            throw new Error('STUDIO_JSON_TOO_LARGE');
        return text;
    };
    const visit = (value, depth) => {
        if (++nodes > MAX_NODES || depth > MAX_DEPTH)
            throw new Error('STUDIO_JSON_TOO_COMPLEX');
        if (value === null)
            return add('null');
        if (typeof value === 'string' || typeof value === 'boolean')
            return add(JSON.stringify(value));
        if (typeof value === 'number') {
            if (!Number.isFinite(value) || Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
                throw new Error('STUDIO_JSON_NUMBER');
            return add(JSON.stringify(value));
        }
        if (typeof value !== 'object')
            throw new Error('STUDIO_JSON_TYPE');
        if (ancestors.has(value))
            throw new Error('STUDIO_JSON_CYCLE');
        const array = Array.isArray(value);
        const prototype = Object.getPrototypeOf(value);
        if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
            throw new Error('STUDIO_JSON_PROTOTYPE');
        const keys = Reflect.ownKeys(value);
        if (keys.length > MAX_NODES || keys.some(key => typeof key !== 'string'))
            throw new Error('STUDIO_JSON_KEYS');
        const descriptors = Object.getOwnPropertyDescriptors(value);
        for (const key of keys) {
            const descriptor = descriptors[key];
            if (!Object.hasOwn(descriptor, 'value') || (!descriptor.enumerable && !(array && key === 'length')))
                throw new Error('STUDIO_JSON_DESCRIPTOR');
        }
        ancestors.add(value);
        try {
            if (array) {
                const length = descriptors['length']?.value;
                if (typeof length !== 'number' || length > MAX_NODES || keys.length !== length + 1)
                    throw new Error('STUDIO_JSON_ARRAY');
                const result = [];
                add('[');
                add(']');
                for (let index = 0; index < length; index++) {
                    const descriptor = descriptors[String(index)];
                    if (!descriptor)
                        throw new Error('STUDIO_JSON_ARRAY');
                    if (index)
                        add(',');
                    result.push(visit(descriptor.value, depth + 1));
                }
                return `[${result.join(',')}]`;
            }
            const result = [];
            add('{');
            add('}');
            for (const key of keys.sort()) {
                if (result.length)
                    add(',');
                const prefix = add(`${JSON.stringify(key)}:`);
                result.push(prefix + visit(descriptors[key].value, depth + 1));
            }
            return `{${result.join(',')}}`;
        }
        finally {
            ancestors.delete(value);
        }
    };
    return visit(input, 0);
}
function cloneJson(input) { return JSON.parse(canonicalStudioJson(input)); }
function digest(input) { return createHash('sha256').update(canonicalStudioJson(input)).digest('hex'); }
function boundedText(value, name) {
    if (typeof value !== 'string' || value.trim() !== value || value.length === 0 || value.length > 2048 || /[\u0000-\u001f]/u.test(value))
        throw new Error(`STUDIO_INVALID_${name}`);
}
function bindingOf(input) {
    const value = cloneJson(input);
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new Error('STUDIO_BINDING');
    const fields = ['version', 'runId', 'nodeId', 'attemptId', 'inputHash', 'teamRevisionId', 'workflowRevisionId', 'projectRoot', 'ownerId', 'generation'];
    const record = value;
    if (Object.keys(record).length !== fields.length || Object.keys(record).some(key => !fields.includes(key)) || record['version'] !== 1)
        throw new Error('STUDIO_BINDING');
    for (const field of fields.slice(1))
        boundedText(record[field], field);
    return value;
}
export function createStudioAuthority(options = {}) {
    const now = options.now ?? Date.now;
    const ttl = options.reservationTtlMs ?? 60000;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 300000)
        throw new Error('STUDIO_INVALID_TTL');
    const control = Object.freeze(Object.create(null));
    let epoch = 0;
    let revision = 0;
    let current;
    let pending;
    let active;
    const requireControl = (candidate) => {
        if (candidate !== control)
            throw new Error('STUDIO_CONTROL_DENIED');
    };
    const requireExpected = (input) => {
        // Clone first: no accessor reads through model-supplied envelope fields.
        const expected = cloneJson(input);
        if (!current || expected.planRevision !== current.planRevision || expected.planHash !== current.planHash || canonicalStudioJson(bindingOf(expected.binding)) !== canonicalStudioJson(current.binding))
            throw new Error('STUDIO_ADMISSION_STALE');
    };
    const time = () => {
        const value = now();
        if (!Number.isSafeInteger(value) || value < 0)
            throw new Error('STUDIO_INVALID_CLOCK');
        return value;
    };
    const snapshot = () => current ? cloneJson(current) : undefined;
    const revoke = (candidate) => {
        requireControl(candidate);
        epoch++;
        pending = undefined;
        active = undefined;
        if (current) {
            current.epoch = epoch;
            current.status = 'revoked';
        }
    };
    return {
        version: 1,
        control,
        snapshot,
        stage(candidate, input) {
            requireControl(candidate);
            const safe = cloneJson(input);
            const binding = bindingOf(safe.binding);
            const plan = cloneJson(safe.plan);
            if (plan === null || typeof plan !== 'object' || Array.isArray(plan))
                throw new Error('STUDIO_PLAN_OBJECT');
            const planHash = digest({ version: 1, binding, plan });
            // Validation errors leave the prior authority intact; successful restage
            // synchronously invalidates all old reservations and live leases.
            revoke(candidate);
            revision++;
            current = { version: 1, binding, plan, planRevision: revision, planHash, epoch, status: 'staged' };
            return snapshot();
        },
        prepareAdmission(candidate, expected) {
            requireControl(candidate);
            requireExpected(expected);
            if (current.status !== 'staged' || pending || active)
                throw new Error('STUDIO_ADMISSION_NOT_STAGED');
            const expiresAt = time() + ttl;
            if (!Number.isSafeInteger(expiresAt))
                throw new Error('STUDIO_INVALID_CLOCK');
            const reservation = Object.freeze(Object.create(null));
            pending = { reservation, grantId: randomUUID(), expiresAt, epoch };
            current.status = 'pending';
            return { reservation, grantId: pending.grantId, expiresAt, expected: cloneJson({ binding: current.binding, planRevision: current.planRevision, planHash: current.planHash }) };
        },
        /** CALLER MUST first durably commit grant consumption + exact pending
         * binding together in its protected ledger. Evidence is a trusted Host
         * acknowledgement, NOT independently verified persistence. On commit/ACK
         * failure do not call activate: revoke and reconcile. No await is allowed
         * between this activation/assertion and the caller's final native boundary.
         */
        activateAdmission(candidate, reservation, evidence) {
            requireControl(candidate);
            const safe = cloneJson(evidence);
            requireExpected(safe);
            boundedText(safe.commitId, 'COMMIT_ID');
            if (!pending || reservation !== pending.reservation || safe.grantId !== pending.grantId || pending.epoch !== epoch || current.status !== 'pending')
                throw new Error('STUDIO_RESERVATION_DENIED');
            if (time() >= pending.expiresAt) {
                revoke(candidate);
                throw new Error('STUDIO_RESERVATION_EXPIRED');
            }
            active = Object.freeze(Object.create(null));
            pending = undefined;
            current.status = 'active';
            return active;
        },
        assertAdmission(lease, expected) {
            if (!active || lease !== active || current?.status !== 'active' || current.epoch !== epoch)
                throw new Error('STUDIO_LEASE_DENIED');
            requireExpected(expected);
        },
        revoke,
    };
}
