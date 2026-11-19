import { createHash } from 'node:crypto';
import { canonicalStudioJson } from "./studio-authority.js";
export const STUDIO_TOOL_POLICY_ID = '__studio_coordination';
export const STUDIO_COORDINATION_TOOLS = Object.freeze([
    'agent_teams_claim_task', 'agent_teams_update_task', 'agent_teams_send_message', 'agent_teams_status',
]);
export const STUDIO_PROJECT_READ_TOOLS = Object.freeze(['read', 'glob', 'grep']);
function json(input) { return JSON.parse(canonicalStudioJson(input)); }
function record(input, keys, label) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new Error(`STUDIO_PLAN_OBJECT:${label}`);
    const value = input;
    if (Object.keys(value).some(key => !keys.includes(key)))
        throw new Error(`STUDIO_PLAN_UNKNOWN_KEY:${label}`);
    return value;
}
function text(input, label, max = 8192) {
    if (typeof input !== 'string' || !input.trim() || input.length > max || input.includes('\0'))
        throw new Error(`STUDIO_PLAN_TEXT:${label}`);
    return input.trim();
}
function optionalText(input, label, max = 8192) { return input === undefined ? undefined : text(input, label, max); }
function id(input, label) {
    const value = text(input, label, 64);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(value))
        throw new Error(`STUDIO_PLAN_ID:${label}`);
    return value;
}
function nativeKey(value) { return value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, ''); }
function route(raw) {
    const reasoningEffort = optionalText(raw['reasoningEffort'], 'reasoningEffort', 128);
    return { provider: text(raw['provider'], 'provider', 256), model: text(raw['model'], 'model', 256), ...reasoningEffort === undefined ? {} : { reasoningEffort } };
}
function optionalField(key, value) { return value === undefined ? {} : { [key]: value }; }
function reviewedTools(input) {
    // Missing is deliberately NOT normalized to []: historical plan hashes and
    // profile IDs remain unchanged. Explicit [] remains an explicit reviewed set.
    if (input === undefined)
        return {};
    if (!Array.isArray(input) || input.length > STUDIO_PROJECT_READ_TOOLS.length || new Set(input).size !== input.length
        || input.some(name => typeof name !== 'string' || !STUDIO_PROJECT_READ_TOOLS.includes(name)))
        throw new Error('STUDIO_PLAN_TOOLS');
    return { tools: Object.freeze([...input].sort()) };
}
function memberTools(member) { return Object.freeze([...STUDIO_COORDINATION_TOOLS, ...member.tools ?? []]); }
function memberPolicy(member) {
    if (member.tools === undefined)
        return STUDIO_TOOL_POLICY_ID;
    const allow = [...memberTools(member)].sort();
    return `__studio_tools_${createHash('sha256').update(canonicalStudioJson(allow)).digest('hex')}`;
}
/** Approved role policy only; installing project tools and enforcing canonical
 * filesystem boundaries remain the trusted Host binder's responsibility. */
export function studioMemberTools(input, memberName) {
    const member = normalizeStudioWorkPlan(input).members.find(candidate => candidate.name === memberName);
    if (!member)
        throw new Error('STUDIO_PLAN_UNKNOWN_MEMBER');
    return memberTools(member);
}
/** Pure bounded structural normalization, not model catalog resolution. The
 * trusted Host MUST resolve/freeze route + effort before showing the plan and
 * must reject any later native resolution mismatch, not silently fallback.
 * Coordination tools are fixed; optional role tools select only read/glob/grep.
 * No writes/processes, arbitrary policy, quality or fallback fields are accepted.
 * These helpers describe approved rights; they are trusted APIs, not model RPCs.
 */
export function normalizeStudioWorkPlan(input) {
    const raw = record(json(input), ['version', 'name', 'description', 'coordinator', 'members', 'tasks'], 'plan');
    if (raw['version'] !== 1)
        throw new Error('STUDIO_PLAN_VERSION');
    const coordinator = record(raw['coordinator'], ['provider', 'model', 'reasoningEffort', 'prompt', 'tools'], 'coordinator');
    if (!Array.isArray(raw['members']) || raw['members'].length < 1 || raw['members'].length > 8)
        throw new Error('STUDIO_PLAN_MEMBERS');
    if (!Array.isArray(raw['tasks']) || raw['tasks'].length < 1 || raw['tasks'].length > 32)
        throw new Error('STUDIO_PLAN_TASKS');
    const memberKeys = new Set();
    const members = raw['members'].map(value => {
        const member = record(value, ['name', 'role', 'provider', 'model', 'reasoningEffort', 'executionPrompt', 'tools'], 'member');
        const name = id(member['name'], 'member.name'), key = nativeKey(name);
        if (key === 'captain' || memberKeys.has(key))
            throw new Error('STUDIO_PLAN_MEMBER_COLLISION');
        memberKeys.add(key);
        return { name, role: text(member['role'], 'member.role', 1024), ...route(member), ...optionalField('executionPrompt', optionalText(member['executionPrompt'], 'executionPrompt')), ...reviewedTools(member['tools']) };
    });
    const memberNames = new Set(members.map(member => member.name));
    const taskKeys = new Set();
    const tasks = raw['tasks'].map(value => {
        const task = record(value, ['id', 'subject', 'description', 'assignee', 'dependencies'], 'task');
        const taskId = id(task['id'], 'task.id'), key = nativeKey(taskId);
        if (taskKeys.has(key))
            throw new Error('STUDIO_PLAN_TASK_COLLISION');
        taskKeys.add(key);
        const assignee = id(task['assignee'], 'assignee');
        if (!memberNames.has(assignee))
            throw new Error('STUDIO_PLAN_ASSIGNEE');
        if (!Array.isArray(task['dependencies']) || task['dependencies'].length > 31)
            throw new Error('STUDIO_PLAN_DEPENDENCIES');
        const dependencies = task['dependencies'].map(dependency => id(dependency, 'dependency'));
        if (new Set(dependencies).size !== dependencies.length || dependencies.includes(taskId))
            throw new Error('STUDIO_PLAN_DEPENDENCIES');
        return { id: taskId, subject: text(task['subject'], 'subject', 1024), ...optionalField('description', optionalText(task['description'], 'description')), assignee, dependencies };
    });
    const byId = new Map(tasks.map(task => [task.id, task]));
    for (const task of tasks)
        for (const dependency of task.dependencies)
            if (!byId.has(dependency))
                throw new Error('STUDIO_PLAN_UNKNOWN_DEPENDENCY');
    // Match upstream's stable topological seed order. Native t1..tN are allocated
    // in this order, with the original ID retained as profileSeedId.
    const ordered = [];
    const done = new Set();
    while (ordered.length < tasks.length) {
        const next = tasks.find(task => !done.has(task.id) && task.dependencies.every(dependency => done.has(dependency)));
        if (!next)
            throw new Error('STUDIO_PLAN_CYCLE');
        ordered.push(next);
        done.add(next.id);
    }
    return { version: 1, name: text(raw['name'], 'name', 256), ...optionalField('description', optionalText(raw['description'], 'description')), coordinator: { ...route(coordinator), prompt: text(coordinator['prompt'], 'coordinator.prompt'), ...reviewedTools(coordinator['tools']) }, members, tasks: ordered };
}
/** Trusted NAMED profile, not the inline schema (which cannot carry member
 * executionPrompt). Install profile under the content-addressed ID before
 * create; never mutate an already registered ID. Absence of task kind is work.
 * Host replaces create.name with its salted backend generation identity, and
 * installs the returned immutable per-role policies before profile resolution.
 */
export function createNativePlan(input) {
    const plan = normalizeStudioWorkPlan(input);
    const profileId = `__studio_${createHash('sha256').update(canonicalStudioJson(plan)).digest('hex')}`;
    const toolPolicies = Object.create(null);
    for (const member of plan.members)
        toolPolicies[memberPolicy(member)] = Object.freeze({ allow: memberTools(member) });
    return {
        profileId,
        toolPolicies: Object.freeze(toolPolicies),
        profile: {
            taskPlanning: 'seed',
            members: plan.members.map(member => ({ name: member.name, role: member.role, provider: member.provider, model: member.model, ...optionalField('reasoning_effort', member.reasoningEffort), ...optionalField('executionPrompt', member.executionPrompt), tool_policy: memberPolicy(member) })),
            tasks: plan.tasks.map(task => ({ ...task, dependencies: [...task.dependencies] })),
        },
        create: { name: plan.name, ...optionalField('description', plan.description), approval: 'required', profile: profileId },
    };
}
function equal(actual, expected, label) {
    if (actual === undefined && expected === undefined)
        return;
    if (actual === undefined || expected === undefined)
        throw new Error(`STUDIO_WORK_TEAM_DRIFT:${label}`);
    if (canonicalStudioJson(actual) !== canonicalStudioJson(expected))
        throw new Error(`STUDIO_WORK_TEAM_DRIFT:${label}`);
}
function absent(raw, fields, label) {
    for (const key of fields)
        if (raw[key] !== undefined)
            throw new Error(`STUDIO_WORK_TEAM_FORBIDDEN:${label}.${key}`);
}
function toolFilter(input, expectedTools) {
    const filter = record(input, ['allow', 'deny'], 'native.toolFilter');
    if (!Array.isArray(filter['allow']) || filter['allow'].length !== expectedTools.length || new Set(filter['allow']).size !== expectedTools.length)
        throw new Error('STUDIO_WORK_TEAM_TOOL_ALLOW');
    equal([...filter['allow']].sort(), [...expectedTools].sort(), 'tool.allow');
    if (!Array.isArray(filter['deny']) || filter['deny'].some(name => typeof name !== 'string' || expectedTools.includes(name)))
        throw new Error('STUDIO_WORK_TEAM_TOOL_DENY');
}
/** Structural drift guard, intentionally independent of native lifecycle.
 * Ignores only enumerated ephemeral/evidence fields, not unknown contracts.
 * TeamState has NO coordinator route/prompt: Host must verify actual coordinator
 * Agent config and approved prompt separately before every execution.
 * Saved runtimeSetup.persona is NOT certified as the approved prompt here.
 * Host MUST restore the approved scoped persona + route before the first model
 * request; never use persisted persona as authority or as expected prompt data.
 */
export function assertStudioWorkTeam(input, native) {
    const plan = normalizeStudioWorkPlan(input);
    const team = record(json(native), ['id', 'name', 'description', 'captainSessionId', 'createdAt', 'members', 'tasks', 'taskSeq', 'phase', 'planReviewState', 'approvedAt', 'halted', 'haltedAt', 'profile', 'reviewPolicy', 'escalated'], 'native.team');
    absent(team, ['reviewPolicy', 'escalated'], 'team');
    equal(team['profile'], { name: createNativePlan(plan).profileId, taskPlanning: 'seed' }, 'team.profile');
    equal(team['description'], plan.description, 'team.description');
    if (!Array.isArray(team['members']) || team['members'].length !== plan.members.length)
        throw new Error('STUDIO_WORK_TEAM_ROSTER');
    for (const expected of plan.members) {
        const matches = team['members'].filter(value => value && typeof value === 'object' && value['name'] === expected.name);
        if (matches.length !== 1)
            throw new Error('STUDIO_WORK_TEAM_ROSTER');
        const member = record(matches[0], ['id', 'name', 'role', 'provider', 'model', 'reasoningEffort', 'executionPrompt', 'fallback', 'activeProvider', 'activeModel', 'fallbackActive', 'toolPolicy', 'toolFilter', 'runtimeSetup', 'joinedAt', 'status', 'stopping', 'spawnError'], 'native.member');
        absent(member, ['fallback', 'activeProvider', 'activeModel', 'fallbackActive'], 'member');
        if (member['status'] === 'removed')
            throw new Error('STUDIO_WORK_TEAM_ROSTER');
        for (const field of ['name', 'role', 'provider', 'model', 'reasoningEffort', 'executionPrompt'])
            equal(member[field], expected[field], `member.${field}`);
        equal(member['toolPolicy'], memberPolicy(expected), 'member.toolPolicy');
        const expectedTools = memberTools(expected);
        toolFilter(member['toolFilter'], expectedTools);
        if (member['runtimeSetup'] !== undefined) {
            const setup = record(member['runtimeSetup'], ['persona', 'toolFilter'], 'runtimeSetup');
            toolFilter(setup['toolFilter'], expectedTools);
            // Native persona includes derived protocol/identity text. This checks
            // only portable shape; Host actor-binding must replace/verify its bytes.
            text(setup['persona'], 'runtimeSetup.persona', 65536);
        }
    }
    if (!Array.isArray(team['tasks']) || team['tasks'].length !== plan.tasks.length)
        throw new Error('STUDIO_WORK_TEAM_TASKS');
    equal(team['taskSeq'], plan.tasks.length, 'team.taskSeq');
    const ids = new Map(plan.tasks.map((task, index) => [task.id, `t${index + 1}`]));
    for (const expected of plan.tasks) {
        const matches = team['tasks'].filter(value => value && typeof value === 'object' && value['profileSeedId'] === expected.id);
        if (matches.length !== 1)
            throw new Error('STUDIO_WORK_TEAM_SEED_ID');
        const task = record(matches[0], ['id', 'profileSeedId', 'subject', 'description', 'assignee', 'dependencies', 'kind', 'status', 'output', 'attempt', 'attemptId', 'handoffId', 'handoffFromMemberId', 'reassigning', 'createdAt', 'updatedAt'], 'native.task');
        if (task['kind'] !== undefined && task['kind'] !== 'work')
            throw new Error('STUDIO_WORK_TEAM_KIND');
        equal(task['id'], ids.get(expected.id), 'task.id');
        for (const field of ['subject', 'description', 'assignee'])
            equal(task[field], expected[field], `task.${field}`);
        equal(task['dependencies'], expected.dependencies.map(dependency => ids.get(dependency)), 'task.dependencies');
    }
}
