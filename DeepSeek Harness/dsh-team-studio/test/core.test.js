import test from 'node:test';
import assert from 'node:assert/strict';
import { TeamRepository, validateTeam, denial, roleInstruction, revisionKey } from '../core.js';
import { TeamRuntime } from '../runtime.js';
const role = (name = 'analyst') => ({ name, provider: 'test', model: 'small', prompt: 'Analyse concisely.', tools: [] });
const team = () => ({ name: 'Test team', coordinator: role('lead'), roles: [role()], limits: { maxSteps: 10, timeoutSeconds: 60, maxMessages: 5 } });
function repository() {
  const tables = new Map();
  return new TeamRepository({ table(name) { if (!tables.has(name)) tables.set(name, new Map()); const table = tables.get(name); return { get: id => table.get(id), entries: () => table.entries(), put: async (id, value) => { if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`per-record key '${id}' is not path-safe`); table.set(id, structuredClone(value)); } }; } });
}
test('revision keys obey the per-record backend contract; arbitrary path keys are rejected', async () => {
  assert.equal(revisionKey('b17f75d5-0d1e-4332-8ac8-5991255dfe2c', 1), 'b17f75d5-0d1e-4332-8ac8-5991255dfe2c-r1');
  const repo = repository();
  await assert.rejects(repo.saveDraft({ id: '../escape', expectedRevision: 0, team: team() }), /Record id/);
  await assert.rejects(repo.table('revisions').put('draft:1', {}), /not path-safe/);
});
test('team validation rejects write, shell, nested delegation and duplicate names', () => {
  for (const tool of ['write', 'pwsh', 'bash', 'subagent', 'workflow', 'mcp__anything']) {
    const input = team(); input.roles[0].tools = [tool]; assert.throws(() => validateTeam(input));
  }
  const input = team(); input.roles.push(role()); assert.throws(() => validateTeam(input), /Duplicate/);
});
test('limits and role name are validated', () => {
  const input = team(); input.limits.maxSteps = 1000; assert.throws(() => validateTeam(input));
  input.limits.maxSteps = 10; input.roles[0].name = 'lead'; assert.throws(() => validateTeam(input));
});
test('CAS rejects concurrent overwrite; a failed write does not poison the queue', async () => {
  const repo = repository(); const initial = await repo.saveDraft({ expectedRevision: 0, team: team() });
  const outcomes = await Promise.allSettled([1, 2].map(() => repo.saveDraft({ id: initial.id, expectedRevision: 1, team: team() })));
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter(item => item.status === 'rejected').length, 1);
  const saved = await repo.saveDraft({ id: initial.id, expectedRevision: 2, team: team() }); assert.equal(saved.revision, 3);
});
test('published revisions immutable, detached and idempotent', async () => {
  const repo = repository(); const initial = await repo.saveDraft({ expectedRevision: 0, team: team() });
  const published = await repo.publish({ id: initial.id, expectedRevision: 1 });
  assert.match(published.id, /^[a-zA-Z0-9_-]+$/);
  assert.equal(published.id, `${initial.id}-r1`);
  assert.equal((await repo.publish({ id: initial.id, expectedRevision: 1 })).id, published.id);
  published.team.name = 'mutated locally';
  const next = team(); next.name = 'New name';
  await repo.saveDraft({ id: initial.id, expectedRevision: 1, team: next });
  assert.equal(repo.get('revisions', published.id).team.name, 'Test team');
  await assert.rejects(repo.publish({ id: initial.id, expectedRevision: 1 }), /STALE/);
  assert.equal(repo.list('revisions').length, 1);
});
test('guard covers every tool, including scoped registrations and stopped runs', () => {
  const run = { state: 'running' }; const member = { ...role(), tools: ['read'] };
  assert.equal(denial(run, member, { name: 'read' }), undefined);
  assert.equal(denial(run, member, { name: 'team_ops' }), undefined);
  for (const name of ['write', 'pwsh', 'subagent', 'dynamicScopedTool']) assert.match(denial(run, member, { name }), /cannot call/);
  run.state = 'stopping'; assert.match(denial(run, member, { name: 'team_ops' }), /closed/);
});
test('role prompt makes peer discovery and awaiting behaviour explicit', () => {
  const config = validateTeam(team()); const prompt = roleInstruction(config, config.roles[0]);
  assert.match(prompt, /Peers: lead/); assert.match(prompt, /end your turn/); assert.match(prompt, /No file writes/);
});
test('unknown persisted lead and manually selected managed preset fail closed', async () => {
  const runtime = new TeamRuntime({ agentTeams: { tryMembership: () => undefined }, agentPresets: { composedPreset: () => 'team-studio-readonly' } }, repository());
  await assert.rejects(runtime.onCreated({ id: 'team-studio-old', ctx: {} }), /resume is not supported/);
  await assert.rejects(runtime.onCreated({ id: 'ordinary-user-session', ctx: {} }), /must be started/);
});
test('onCreated selects role model BEFORE binding (also on resumed child)', async () => {
  const calls = []; const root = { id: 'team-studio-root' };
  const ctx = { agentTeams: { tryMembership: () => ({ root, name: 'analyst', role: 'teammate' }) }, agentPresets: { composedPreset: () => 'team-studio-readonly' }, llm: { resolveCallConfig: async config => calls.push(['validate', config]) } };
  const runtime = new TeamRuntime(ctx, repository());
  runtime.live.set(root.id, { state: 'running', team: validateTeam(team()), spawnNames: new Set(['analyst']) });
  runtime.bind = (_run, _agent, member) => calls.push(['bind', member.name]);
  await runtime.onCreated({ id: 'child', ctx: {}, model: { select: config => calls.push(['select', config]) } });
  assert.deepEqual(calls.map(item => item[0]), ['validate', 'select', 'bind']);
  assert.equal(calls[1][1].model, 'small');
});
test('snapshot shows actual request route after a worker is unloaded, not native roster fallback', () => {
  const child = { id: 'child', session: {} };
  const ctx = { agentTeams: { listMembers: () => [{ id: 'child', name: 'analyst', model: 'parent-wrong' }], listTasks: () => [] }, agents: { get: () => undefined } };
  const runtime = new TeamRuntime(ctx, repository()); runtime.trace = { stateOf: () => ({ route: { provider: 'test', model: 'small' } }) };
  const run = { id: 'run', revisionId: 'r', state: 'running', task: 'test', cwd: '.', steps: 1, messages: [], team: validateTeam(team()), handle: { agent: {} }, bindings: new Map([[child, role()]]) };
  const snapshot = runtime.snapshot(run);
  assert.equal(snapshot.members[0].effectiveModel.model, 'small');
  assert.equal(snapshot.members[0].model, 'parent-wrong');
});
test('native peer messages preserve exact caller and reserve budget before acceptance', async () => {
  const calls = []; const repo = repository();
  const runtime = new TeamRuntime({ agentTeams: { sendMessage: async (agent, request) => { calls.push({ agent, request }); return { messageId: 'accepted-1' }; } } }, repo);
  runtime.persist = async () => {};
  const run = { state: 'running', team: validateTeam(team()), messages: [], abort: new AbortController() };
  const sender = { id: 'analyst-id' };
  await runtime.operate(run, sender, role(), { action: 'message', target: 'reviewer', kind: 'question', content: 'Is 42 right?' }, {});
  assert.equal(calls[0].agent, sender); assert.equal(calls[0].request.target, 'reviewer');
  assert.match(calls[0].request.content[0].text, /question: Is 42 right/);
  assert.equal(run.messages[0].messageId, 'accepted-1');
  run.team.limits.maxMessages = 1;
  await assert.rejects(runtime.operate(run, sender, role(), { action: 'message', target: 'lead', kind: 'result', content: '42' }, {}), /limit/);
});
test('stop rejects new tools before draining descendants; releases children then exact root handle', async () => {
  const calls = []; const repo = repository();
  const root = { id: 'run', cancel: () => calls.push('cancel') };
  const ctx = { agentTeams: { listMembers: () => [], listTasks: () => [] }, subagents: { drainDescendants: async () => calls.push('drain') } };
  const runtime = new TeamRuntime(ctx, repo);
  const run = { id: 'run', revisionId: 'r', task: 'test', cwd: '.', createdAt: 1, state: 'running', team: validateTeam(team()), handle: { agent: root, dispose: async () => calls.push('dispose') }, abort: new AbortController(), bindings: new Map(), pending: new Set(), disposers: [], messages: [], steps: 0, writes: Promise.resolve() };
  runtime.live.set(run.id, run);
  const stopped = runtime.stop(run.id);
  assert.equal(run.state, 'stopping');
  assert.match(denial(run, role(), { name: 'team_ops' }), /closed/);
  const result = await stopped; assert.equal(result.state, 'stopped'); assert.deepEqual(calls, ['cancel', 'drain', 'dispose']);
  assert.equal(runtime.live.size, 0);
});
test('stop during directory validation never resurrects a disposed root', async () => {
  const repo = repository(); const draft = await repo.saveDraft({ expectedRevision: 0, team: team() }); const revision = await repo.publish({ id: draft.id, expectedRevision: 1 });
  let releaseEnsure; const ensureGate = new Promise(resolve => { releaseEnsure = resolve; });
  let reachedEnsure; const reached = new Promise(resolve => { reachedEnsure = resolve; });
  let root; let prompted = false;
  const ctx = {
    llm: { listModels: async () => [{ id: 'small' }], resolveModelInfo: async () => ({}), resolveCallConfig: async value => value },
    agents: { create: async options => { root = { id: options.sessionId, cancel() {}, followup() { prompted = true; } }; return { agent: root, async dispose() {} }; } },
    workingDirectory: { ensure: async () => { reachedEnsure(); await ensureGate; } },
    agentTeams: { listMembers: () => [], listTasks: () => [] }, subagents: { drainDescendants: async () => {} },
  };
  const runtime = new TeamRuntime(ctx, repo);
  const start = runtime.start({ revisionId: revision.id, task: 'Test', cwd: 'C:\\test' });
  await reached;
  await runtime.stop(root.id);
  releaseEnsure();
  await assert.rejects(start, /stopped/);
  assert.equal(prompted, false); assert.equal(repo.get('runs', root.id).state, 'stopped'); assert.equal(runtime.live.size, 0);
});
test('a failed final persistence write cannot retain a live entry', async () => {
  const repo = repository(); const runtime = new TeamRuntime({}, repo);
  const run = { id: 'broken', revisionId: 'r', task: 'test', cwd: '.', createdAt: 1, state: 'running', abort: new AbortController(), disposers: [], messages: [], steps: 0, writes: Promise.resolve() };
  runtime.live.set(run.id, run); runtime.persist = async () => { throw new Error('disk failed'); };
  await assert.rejects(runtime.stop(run.id), /disk failed/); assert.equal(runtime.live.size, 0);
});
test('completion intent waits outside the tool for lead and worker idle', async () => {
  let releaseLead, releaseWorker; const leadIdle = new Promise(resolve => { releaseLead = resolve; }); const workerIdle = new Promise(resolve => { releaseWorker = resolve; });
  const lead = { whenIdle: () => leadIdle }; const worker = { whenIdle: () => workerIdle };
  const runtime = new TeamRuntime({ agentTeams: { listTasks: () => [{ status: 'completed' }] }, logger: { error: error => { throw error; } } }, repository());
  runtime.persist = async () => {};
  let finished; const done = new Promise(resolve => { finished = resolve; }); runtime.stop = async (_id, state) => { finished(state); };
  const run = { id: 'finish', state: 'running', pending: new Set(), bindings: new Map([[lead, role('lead')], [worker, role()]]) };
  let concluded = false;
  const result = await runtime.operate(run, lead, role('lead'), { action: 'finish', content: 'Verified 42' }, { concludeTurn: () => { concluded = true; } });
  assert.equal(result.accepted, true); assert.equal(concluded, true); assert.equal(run.state, 'finishing');
  releaseLead(); releaseWorker(); assert.equal(await done, 'completed');
});
