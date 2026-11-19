import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { AgentDriver } from '../agent-driver.js';
import { createNativeBudgetOwner } from '../native-budget-owner.js';
import { contentHash, contextManifestHash } from '../definitions.js';

const clone = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function abortWait(signal) { return new Promise((resolve, reject) => { const done = () => reject(Object.assign(new Error('Native turn cancelled'), { name: 'AbortError' })); if (signal.aborted) done(); else signal.addEventListener('abort', done, { once: true }); }); }
const digest = value => createHash('sha256').update(value).digest('hex');

/** Service integration fixture, NOT a language model or DOM renderer. It obeys
 * the native factory setup -> publication -> awaited agent/created contract and
 * drives real scoped ToolDefinitions through guards/result rendering. FS is
 * deliberately available only through get('fs'), not the c.fs property. */
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'teamstudio-driver-'));
  const registry = new Map(), scopes = new Map(), traces = new Map(), hostEvents = new Map(), memberships = new Map();
  const files = new Map([[path.join(root, 'context.txt'), 'Explicit fixture context, not a secret.']]);
  const log = []; const errors = []; const progress = []; const usage = []; const handles = []; let failDispose = options.failDispose ?? false;
  let script = options.script ?? (async agent => { await agent.call('node_result', { output: { pass: true, result: 'fixture-complete' } }); });
  let fsTouches = 0, directFsTouches = 0, directShellTouches = 0;
  const fs = {
    async resolve(file, config = {}) { fsTouches++; config.signal?.throwIfAborted(); const value = path.resolve(config.cwd ?? root, file); return { displayPath: value, targetKey: value.toLowerCase() }; },
    processPath: target => target.displayPath,
    async stat(target, signal) { fsTouches++; signal?.throwIfAborted(); if (options.failRootStat && target.displayPath === root) throw new Error('Fixture root stat failure'); if (target.displayPath === root) return { type: 'directory', size: 0, version: 'directory' }; if (files.has(target.displayPath)) { const content = files.get(target.displayPath); return { type: 'file', size: Buffer.byteLength(content), version: digest(content) }; } return undefined; },
    async readText(target, signal) { fsTouches++; signal?.throwIfAborted(); if (!files.has(target.displayPath)) throw new Error('FS_NOT_FOUND'); return files.get(target.displayPath); },
    async writeText(target, content, guard, signal) { fsTouches++; signal?.throwIfAborted(); const previous = files.get(target.displayPath); if (guard.kind === 'createIfAbsent' && previous !== undefined) throw new Error('FS_STALE_VERSION'); if (guard.kind === 'replaceIfVersion' && (previous === undefined || digest(previous) !== guard.version)) throw new Error('FS_STALE_VERSION'); files.set(target.displayPath, content); return { operation: previous === undefined ? 'create' : 'update', version: digest(content), before: previous ?? null, after: content }; },
  };
  const shell = options.shell;
  const unsubscribe = (collection, key, value) => { let disposed = false; return () => { if (disposed) return; disposed = true; collection.get(key)?.delete(value); }; };
  function scope() {
    const events = new Map(), definitions = new Map(), guards = new Set(), restrictions = new Set(), sections = new Set();
    const c = {
      get: name => name === 'fs' ? fs : name === 'shell' ? shell : undefined,
      tools: {
        guard(fn) { guards.add(fn); return () => guards.delete(fn); },
        restrict(filter) { restrictions.add(filter); return () => restrictions.delete(filter); },
        register(definition) { assert.equal(definitions.has(definition.name), false); definitions.set(definition.name, definition); return () => { if (definitions.get(definition.name) === definition) definitions.delete(definition.name); }; },
      },
      systemPrompt: { section(value) { sections.add(value); return () => sections.delete(value); } },
      on(name, fn) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(fn); return unsubscribe(events, name, fn); },
    };
    Object.defineProperty(c, 'fs', { get() { directFsTouches++; throw new Error('Cannot get property fs without inject (fixture)'); } });
    Object.defineProperty(c, 'shell', { get() { directShellTouches++; throw new Error('Cannot get property shell without inject (fixture)'); } });
    const state = { c, events, definitions, guards, restrictions, sections, preset: null, disposed: false,
      dispose() { state.disposed = true; definitions.clear(); guards.clear(); restrictions.clear(); sections.clear(); events.clear(); },
    };
    scopes.set(c, state); return state;
  }
  async function emitCreated(agent) { for (const handler of hostEvents.get('agent/created') ?? []) await handler({ agent, source: 'startup' }); }
  function emitStatus(agent, status) { for (const handler of [...(scopes.get(agent.ctx).events.get('agent/status') ?? [])]) handler({ agent, status }); }
  function makeAgent(id, c, config) {
    let selection = { provider: config.provider, model: config.model, ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}) };
    const agent = { id, ctx: c, session: { id }, options: clone(config), status: 'idle', _idle: null, _turn: null,
      model: { current: () => clone(selection), select: value => { selection = clone(value); } },
      whenIdle() { return agent._idle?.promise ?? Promise.resolve(); },
      cancel() { agent._turn?.abort(new Error('Native cancellation')); },
      followup(value) {
        if (agent.status !== 'idle') throw new Error('Fixture accepts followup only while idle');
        agent.lastFollowup = clone(value); agent.status = 'running'; agent._idle = deferred(); agent._turn = new AbortController(); emitStatus(agent, 'running');
        queueMicrotask(async () => {
          try {
            let decision = { kind: 'enter', messages: [] };
            for (const handler of scopes.get(c).events.get('agent/pre-step') ?? []) decision = await handler({ agent, signal: agent._turn.signal, turn: 1, step: 1 }, async () => decision);
            if (decision.kind !== 'reject') {
              agent._turn.signal.throwIfAborted(); traces.get(id).route = agent.model.current();
              await script(agent, { signal: agent._turn.signal, membership: memberships.get(agent) });
            }
          } catch (error) { traces.get(id).error = String(error.message ?? error); }
          finally { agent.status = 'idle'; emitStatus(agent, 'idle'); const idle = agent._idle; agent._idle = null; idle.resolve(); }
        });
      },
      async call(name, args, actualAgent = agent) {
        const state = scopes.get(c); const exec = { agent: actualAgent, signal: agent._turn?.signal ?? new AbortController().signal, concludeTurn() { agent.concluded = true; } };
        for (const guard of state.guards) { const denied = guard({ ...exec, name }); if (denied) throw new Error(denied); }
        const definition = state.definitions.get(name); if (!definition) throw new Error(`UNKNOWN_TOOL ${name}`);
        const result = await definition.execute(args, exec);
        const rendered = definition.output?.render?.(args, result) ?? [];
        log.push({ agentId: id, name, args: clone(args), result: clone(result), rendered: clone(rendered) }); return result;
      },
    };
    traces.set(id, { lastText: '', error: null, route: null }); return agent;
  }
  const ctx = {
    get: name => name === 'fs' ? fs : name === 'shell' ? shell : undefined,
    logger: { error: error => errors.push(error), warn: (...args) => errors.push(args) },
    llm: { listModels: async () => [{ id: 'strong' }, { id: 'small' }], resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }], defaultEffort: 'medium' } }), resolveCallConfig: async value => value },
    tools: { schemas: () => ['write', 'pwsh', 'subagent', 'team_studio'].map(name => ({ name })) },
    on(name, fn) { if (!hostEvents.has(name)) hostEvents.set(name, new Set()); hostEvents.get(name).add(fn); return unsubscribe(hostEvents, name, fn); },
    agentPresets: { async mount(c, id) { scopes.get(c).preset = id; }, composedPreset: c => scopes.get(c).preset },
    workingDirectory: { async ensure(agent) { if (options.ensureGate) await options.ensureGate.promise; agent._turn?.signal.throwIfAborted(); return root; } },
    subagents: { async drainDescendants(roots) { for (const agent of [...registry.values()]) { const member = memberships.get(agent); if (member && roots.includes(member.root) && member.role !== 'lead') { agent.cancel(); await agent.whenIdle(); registry.delete(agent.id); scopes.get(agent.ctx).dispose(); } } } },
    agents: {
      get: id => registry.get(id),
      async create(config) {
        const state = scope(); const agent = makeAgent(config.sessionId, state.c, config.agentOptions);
        let disposed = false;
        const handle = { agent, disposeCalls: 0, async dispose() { handle.disposeCalls++; if (disposed) return; agent.cancel(); await agent.whenIdle(); if (failDispose) throw new Error('Fixture dispose left Agent live'); disposed = true; registry.delete(agent.id); state.dispose(); } };
        handles.push(handle);
        try {
          config.signal?.throwIfAborted(); await config.setup?.(state.c, agent); config.signal?.throwIfAborted(); registry.set(agent.id, agent); await emitCreated(agent); config.signal?.throwIfAborted(); return handle;
        } catch (error) { registry.delete(agent.id); state.dispose(); throw error; }
      },
    },
    agentTeams: {
      tryMembership: agent => memberships.get(agent), listTasks: () => [],
      listMembers(rootAgent) { return [{ id: rootAgent.id, name: 'lead', role: 'lead', status: rootAgent.status }, ...[...registry.values()].filter(agent => memberships.get(agent)?.root === rootAgent).map(agent => ({ id: agent.id, name: memberships.get(agent).name, role: 'teammate', status: agent.status }))]; },
      async spawnTeammate(rootAgent, request) {
        const state = scope(); state.preset = 'team-studio-managed'; const agent = makeAgent(`child-${randomUUID()}`, state.c, rootAgent.options);
        memberships.set(agent, { root: rootAgent, name: request.name, role: 'teammate' }); registry.set(agent.id, agent);
        try { await emitCreated(agent); request.signal?.throwIfAborted(); agent.followup({ content: request.prompt, source: { kind: 'user' } }); return { id: agent.id, name: request.name, role: 'teammate', status: 'running' }; }
        catch (error) { registry.delete(agent.id); state.dispose(); throw error; }
      },
      async sendMessage(sender, request) { const rootAgent = memberships.get(sender)?.root ?? sender; const target = request.target === 'lead' ? rootAgent : [...registry.values()].find(agent => memberships.get(agent)?.root === rootAgent && memberships.get(agent).name === request.target); if (!target) throw new Error('Target outside this team'); request.signal?.throwIfAborted(); if (options.sendMessage) return options.sendMessage(sender, request); return { messageId: `message-${randomUUID()}` }; },
      createTask: async () => ({}), updateTask: async () => ({}),
    },
  };
  Object.defineProperty(ctx, 'fs', { get() { directFsTouches++; throw new Error('Cannot get property fs without inject (fixture)'); } });
  const trace = { stateOf: session => traces.get(session.id) };
  const driver = await new AgentDriver(ctx, { trace, onEvent: async event => { usage.push(clone(event)); await options.onEvent?.(event); }, onProgress: event => progress.push(clone(event)), approveCommand: options.approveCommand ?? (async () => false), artifactRead: options.artifactRead ?? (async () => ({ content: 'Approved upstream artifact' })), onActor: options.onActor }).initialize();
  t.after(async () => {
    // Quarantine tests deliberately retain a live Agent. Explicitly dispose the
    // owned fixture after assertions, without weakening its tested guards first.
    failDispose = false;
    for (const agent of registry.values()) { agent.cancel(); await agent.whenIdle(); registry.delete(agent.id); scopes.get(agent.ctx).dispose(); }
    for (const entry of driver.executions.values()) { for (const release of entry.permits.values()) release(); for (const dispose of entry.disposers.reverse()) dispose(); entry.localPool.close(); }
    driver.executions.clear(); await driver.close();
    assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^teamstudio-driver-/); await rm(root, { recursive: true, force: true });
  });
  function request(overrides = {}) {
    const tools = options.tools ?? ['read']; const mode = options.mode ?? 'analysis';
    const member = { name: 'analyst', provider: 'test', model: 'small', prompt: 'Analyse fixture', tools };
    const team = { name: 'Fixture team', coordinator: { ...member, name: 'lead', model: 'strong' }, roles: [member], policy: { mode }, limits: { maxSteps: 30, maxMessages: 10, maxParallel: 2, maxAttempts: 1, maxTokens: 8192, timeoutSeconds: 30 } };
    const request = { run: { id: `run-${randomUUID()}`, events: [], snapshot: { team, item: { title: 'Fixture task', description: 'Compute known fixture', criteria: 'Return result', cwd: root, context: { text: 'Explicit context', files: options.contextFiles ?? [] } } } }, node: { id: 'stage', type: options.nodeType ?? 'role', config: { role: 'analyst', prompt: 'Finish the fixture stage', ...(options.nodeConfig ?? {}) } }, attemptId: `attempt-${randomUUID()}`, inputHash: digest('fixture inputs'), inputs: { upstream: { result: 'approved data' } }, signal: new AbortController().signal, ...overrides };
    if (request.run.snapshot.item.context.files.length) {
      const manifest = { version: 1, projectRoot: root, capturedAt: 1, textHash: contentHash(request.run.snapshot.item.context.text), files: request.run.snapshot.item.context.files.map(requestedPath => ({ requestedPath, canonicalPath: path.resolve(root, requestedPath), content: files.get(path.resolve(root, requestedPath)), contentHash: contentHash(files.get(path.resolve(root, requestedPath))) })) };
      request.run.snapshot.contextManifest = { ...manifest, manifestHash: contextManifestHash(manifest) };
    }
    return request;
  }
  return { driver, ctx, root, fs, registry, scopes, traces, log, errors, progress, usage, handles, request, script: value => { script = value; }, touches: () => ({ fsTouches, directFsTouches, directShellTouches }), emitCreated, setDisposeFailure: value => { failDispose = value; } };
}

async function bounded(work, milliseconds = 2000) {
  let timer;
  try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Driver fixture timeout')), milliseconds); })]); }
  finally { clearTimeout(timer); }
}

test('native-pinned direct role binds shared resource accounting before audit and SDK-shaped provider entry', async t => {
  const order = []; let owner, observed, stream;
  const h = await fixture(t, { onActor: (actor, metadata) => { order.push('actor'); observed = metadata; return owner.prepare(actor, metadata); }, onEvent: event => { if (event.type === 'driver_session') order.push('audit'); } });
  const originalOn = h.ctx.on;
  h.ctx.on = (name, fn) => { if (name === 'llm/stream') stream = fn; return originalOn(name, fn); };
  owner = createNativeBudgetOwner({ ctx: h.ctx }); t.after(() => owner.close());
  h.script(async actor => {
    for await (const _chunk of stream({ sessionId: actor.id, maxTokens: 8192 }, async function* () { order.push('provider'); yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } }; })) {}
    await actor.call('node_result', { output: { pass: true } });
  });
  const request = h.request(); request.run.snapshot.executionBackend = { id: 'agent-teams-studio-v1', version: 1 }; request.run.snapshot.team.limits.maxTotalTokens = 5000;
  const result = await bounded(h.driver.execute(request));
  assert.equal(result.output.pass, true); assert.deepEqual(order, ['actor', 'audit', 'provider']);
  assert.equal(observed.runId, request.run.id); assert.equal(observed.budgetRootId, request.run.id); assert.equal(observed.limits.maxTotalTokens, 5000);
  assert.equal(owner.snapshot().groups[0].totalTokens, 5); assert.equal(owner.snapshot().groups[0].steps, 1);
});

test('legacy direct role never invokes the new native resource callback', async t => {
  let called = 0; const h = await fixture(t, { onActor: () => { called++; } });
  await bounded(h.driver.execute(h.request())); assert.equal(called, 0);
});

test('native direct role resource preparation failure cannot audit or enter a provider', async t => {
  let audit = 0, provider = 0;
  const h = await fixture(t, { onActor: () => { throw Error('Native role budget unavailable'); }, onEvent: event => { if (event.type === 'driver_session') audit++; }, script: async () => { provider++; } });
  const request = h.request(); request.run.snapshot.executionBackend = { id: 'agent-teams-studio-v1', version: 1 }; request.run.snapshot.team.limits.maxTotalTokens = 5000;
  await assert.rejects(bounded(h.driver.execute(request)), /Native role budget unavailable/); assert.equal(audit, 0); assert.equal(provider, 0);
});

test('native setup resolves scoped FS only through get(), executes/logs node_result and fully disposes exact Agent', async t => {
  const h = await fixture(t, { contextFiles: ['context.txt'] });
  const result = await bounded(h.driver.execute(h.request()));
  assert.equal(result.output.pass, true); assert.equal(result.output.result, 'fixture-complete');
  assert.equal(h.touches().directFsTouches, 0); assert.ok(h.touches().fsTouches > 0);
  assert.equal(h.registry.size, 0); assert.equal(h.driver.executions.size, 0); assert.equal(h.handles[0].disposeCalls, 1);
  const call = h.log.find(entry => entry.name === 'node_result'); assert.ok(call); assert.equal(call.result.accepted, true); assert.match(call.rendered[0].text, /accepted/);
  assert.equal(h.usage[0].type, 'driver_session'); assert.ok(h.usage.some(event => event.type === 'driver_usage')); assert.equal(h.progress.at(-1).members[0].model.model, 'small');
  assert.match(h.handles[0].agent.lastFollowup.content[0].text, /Explicit fixture context/);
  assert.equal(h.scopes.get(h.handles[0].agent.ctx).guards.size, 0);
});

test('native session identity is awaited durably before any model turn; binding failure blocks followup', async t => {
  const committed = deferred(); const bindingReached = deferred(); let modelCalls = 0;
  t.after(() => committed.resolve());
  const h = await fixture(t, { onEvent: async event => { if (event.type === 'driver_session') { bindingReached.resolve(event); await committed.promise; } }, script: async agent => { modelCalls++; await agent.call('node_result', { output: { pass: true } }); } });
  const request = h.request(); const work = h.driver.execute(request);
  const event = await bounded(bindingReached.promise);
  assert.equal(modelCalls, 0); assert.equal(h.handles[0].agent.lastFollowup, undefined);
  assert.equal(event.runId, request.run.id); assert.equal(event.detail.attemptId, request.attemptId); assert.equal(event.detail.inputHash, request.inputHash);
  assert.equal(event.detail.sessionId, h.handles[0].agent.session.id); assert.equal(event.detail.rootSessionId, event.detail.sessionId);
  assert.equal(event.detail.role, 'analyst'); assert.equal(event.detail.model, 'small');
  committed.resolve(); await bounded(work); assert.equal(modelCalls, 1);
  const denied = await fixture(t, { onEvent: event => { if (event.type === 'driver_session') throw new Error('Binding persistence unavailable'); } });
  await assert.rejects(bounded(denied.driver.execute(denied.request())), /Binding persistence unavailable/);
  assert.equal(denied.handles[0].agent.lastFollowup, undefined); assert.equal(denied.registry.size, 0);
});
test('native delivery waits for durable intent and settlement before returning acceptance', async t => {
  const intentReached = deferred(), releaseIntent = deferred(), ackReached = deferred(), releaseAck = deferred(); let nativeCalls = 0, returned = false;
  t.after(() => { releaseIntent.resolve(); releaseAck.resolve(); });
  const h = await fixture(t, { nodeType: 'team', sendMessage: async () => { nativeCalls++; return { messageId: 'native-delivery-1' }; },
    onEvent: async event => { if (event.type === 'driver_delivery') { if (event.detail.status === 'pending') { intentReached.resolve(event.detail); await releaseIntent.promise; } if (event.detail.status === 'accepted') { ackReached.resolve(event.detail); await releaseAck.promise; } } },
    script: async agent => { await agent.call('team_ops', { action: 'message', target: 'lead', kind: 'result', content: 'A durable peer result' }); returned = true; await agent.call('node_result', { output: { pass: true } }); },
  });
  const work = h.driver.execute(h.request()); const pending = await bounded(intentReached.promise);
  assert.equal(nativeCalls, 0); assert.equal(pending.contentHash, contentHash(pending.content));
  releaseIntent.resolve(); const accepted = await bounded(ackReached.promise);
  assert.equal(nativeCalls, 1); assert.equal(returned, false); assert.equal(accepted.id, pending.id); assert.equal(accepted.messageId, 'native-delivery-1');
  releaseAck.resolve(); await bounded(work); assert.equal(returned, true);
});
for (const phase of ['pending', 'accepted']) test(`delivery audit failure at ${phase} aborts without duplicate transport calls`, async t => {
  let nativeCalls = 0; const durable = new Map();
  const h = await fixture(t, { nodeType: 'team', sendMessage: async () => { nativeCalls++; return { messageId: 'native-delivery-2' }; },
    onEvent: event => { if (event.type === 'driver_delivery') { if (event.detail.status === phase) throw new Error('Receipt persistence failed'); durable.set(event.detail.id, clone(event.detail)); } },
    script: agent => agent.call('team_ops', { action: 'message', target: 'lead', kind: 'result', content: 'Never retry blindly' }),
  });
  await assert.rejects(bounded(h.driver.execute(h.request())), error => error.uncertain === true);
  assert.equal(nativeCalls, phase === 'pending' ? 0 : 1);
  assert.deepEqual([...durable.values()].map(receipt => receipt.status), phase === 'pending' ? [] : ['pending']);
  assert.equal(h.registry.size, 0);
});
test('abort during durable intent commit never reaches native transport', async t => {
  const controller = new AbortController(); let nativeCalls = 0; const statuses = [];
  const h = await fixture(t, { nodeType: 'team', sendMessage: async () => { nativeCalls++; return { messageId: 'must-not-send' }; },
    onEvent: event => { if (event.type === 'driver_delivery') { statuses.push(event.detail.status); if (event.detail.status === 'pending') controller.abort(new Error('Pause during commit')); } },
    script: agent => agent.call('team_ops', { action: 'message', target: 'lead', kind: 'question', content: 'Cancel before send' }),
  });
  await assert.rejects(bounded(h.driver.execute(h.request({ signal: controller.signal }))));
  assert.equal(nativeCalls, 0); assert.deepEqual(statuses, ['pending', 'unknown']);
});
test('native delivery exception is journaled unknown, not proof of non-delivery or retried', async t => {
  let nativeCalls = 0; const durable = new Map();
  const h = await fixture(t, { nodeType: 'team', sendMessage: async () => { nativeCalls++; throw new Error('Transport reply lost'); },
    onEvent: event => { if (event.type === 'driver_delivery') durable.set(event.detail.id, clone(event.detail)); },
    script: agent => agent.call('team_ops', { action: 'message', target: 'lead', kind: 'question', content: 'Was this delivered?' }),
  });
  await assert.rejects(bounded(h.driver.execute(h.request())), error => error.uncertain === true);
  assert.equal(nativeCalls, 1); assert.equal([...durable.values()][0].status, 'unknown'); assert.equal([...durable.values()][0].messageId, undefined);
});
test('native managed file mutation emits bound metadata-only effect receipts', async t => {
  const h = await fixture(t, { mode: 'project-edit', tools: ['write'], script: async agent => {
    await agent.call('write', { file_path: 'out.txt', content: 'Private fixture document body' });
    await agent.call('node_result', { output: { pass: true } });
  } });
  const request = h.request(); await bounded(h.driver.execute(request));
  const events = h.usage.filter(event => event.type === 'driver_effect'); assert.deepEqual(events.map(event => event.detail.status), ['pending', 'completed']);
  for (const event of events) { assert.equal(event.detail.actorSessionId, h.handles[0].agent.session.id); assert.equal(event.detail.attemptId, request.attemptId); assert.equal(event.detail.inputHash, request.inputHash); }
  assert.equal(events[1].detail.result.operation, 'create'); assert.doesNotMatch(JSON.stringify(events), /Private fixture document body/);
});
for (const phase of ['pending', 'completed']) test(`managed file effect audit failure at ${phase} fences the stage without a second mutation`, async t => {
  let writes = 0; const durable = new Map();
  const h = await fixture(t, { mode: 'project-edit', tools: ['write'], onEvent: event => { if (event.type === 'driver_effect') { if (event.detail.status === phase) throw new Error('Effect audit commit failed'); durable.set(event.detail.id, clone(event.detail)); } },
    script: agent => agent.call('write', { file_path: 'out.txt', content: 'Write exactly once' }),
  });
  const write = h.fs.writeText; h.fs.writeText = async (...args) => { writes++; return write(...args); };
  await assert.rejects(bounded(h.driver.execute(h.request())), error => error.uncertain === true);
  assert.equal(writes, phase === 'pending' ? 0 : 1); assert.deepEqual([...durable.values()].map(value => value.status), phase === 'pending' ? [] : ['pending']);
  assert.equal(h.registry.size, 0);
});
test('result schema feedback does not close a stage; a corrected proposal can be resubmitted', async t => {
  let validations = 0;
  const h = await fixture(t, { script: async agent => {
    await assert.rejects(agent.call('node_result', { output: { invalid: true } }), /proposal schema/);
    await agent.call('node_result', { output: { team: { name: 'Valid proposal' } } });
  } });
  const request = h.request({ validateOutput: async value => { validations++; if (!value.team) throw new Error('proposal schema: team required'); return { ...value, validated: true }; } });
  const result = await bounded(h.driver.execute(request));
  assert.equal(validations, 2); assert.equal(result.output.validated, true); assert.equal(h.registry.size, 0);
});
test('selected input baseline is delivered without re-reading a changed working file', async t => {
  const h = await fixture(t, { contextFiles: ['context.txt'] }); const request = h.request();
  h.fs.readText = async () => { throw new Error('Working copy must not be re-read for the frozen baseline'); };
  await bounded(h.driver.execute(request));
  assert.match(h.handles[0].agent.lastFollowup.content[0].text, /Frozen selected input/);
  assert.match(h.handles[0].agent.lastFollowup.content[0].text, /Explicit fixture context/);
});
test('legacy selected-file execution fails closed instead of silently taking new input bytes', async t => {
  const h = await fixture(t, { contextFiles: ['context.txt'] }); const request = h.request(); delete request.run.snapshot.contextManifest;
  await assert.rejects(h.driver.execute(request), /CONTEXT_MANIFEST_REQUIRED/);
  assert.equal(h.handles.length, 0);
});
test('a small published output token cap is not silently raised by the driver', async t => {
  const h = await fixture(t); const request = h.request(); request.run.snapshot.team.limits.maxTokens = 256;
  await bounded(h.driver.execute(request));
  assert.equal(h.handles[0].agent.options.maxTokens, 256);
});
test('readOnly role strips writes and pwsh even under trusted parent policy; scoped guard rejects globals', async t => {
  let capabilities;
  const h = await fixture(t, { mode: 'trusted-exec', tools: ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'], nodeConfig: { readOnly: true }, script: async agent => {
    capabilities = [...h.scopes.get(agent.ctx).definitions.keys()];
    await assert.rejects(agent.call('write', { file_path: 'x', content: 'no' }), /cannot call/);
    await assert.rejects(agent.call('pwsh', { command: 'not run' }), /cannot call/);
    await assert.rejects(agent.call('team_studio', { action: 'publish' }), /cannot call/);
    await assert.rejects(agent.call('node_result', { output: {} }, { id: 'borrowed-identity' }), /Only stage lead/);
    await agent.call('node_result', { output: { result: 'Read-only evidence' } });
  } });
  await bounded(h.driver.execute(h.request()));
  assert.deepEqual(capabilities.sort(), ['artifact_read', 'glob', 'grep', 'node_result', 'read']);
});

test('trusted shell is resolved only through get() and approval carries exact stage binding', async t => {
  const approved = [], spawned = [];
  const shell = { resolve: request => request, async execute(spec) { spawned.push(spec); return { done: Promise.resolve(), kill: () => true, async result() { return { exitCode: 0, aborted: false, timedOut: false, stdout: { text: 'fixture-only command output' }, stderr: { text: '' }, sandbox: { mode: 'danger-full-access', denied: false } }; } }; } };
  const h = await fixture(t, { mode: 'trusted-exec', tools: ['pwsh'], shell, approveCommand: async request => { approved.push(request); return true; }, script: async agent => {
    const process = await agent.call('pwsh', { command: 'fixture-command-not-executed', workdir: '.', timeoutMs: 2000 });
    assert.equal(process.trustedExecution, true); await agent.call('node_result', { output: { pass: process.exitCode === 0, result: process.stdout } });
  } });
  const request = h.request(); const result = await bounded(h.driver.execute(request));
  assert.equal(result.output.pass, true); assert.equal(spawned.length, 1); assert.equal(approved.length, 1);
  assert.equal(approved[0].command, spawned[0].command); assert.equal(approved[0].cwd, h.root); assert.equal(approved[0].runId, request.run.id); assert.equal(approved[0].nodeId, request.node.id); assert.equal(approved[0].attemptId, request.attemptId); assert.equal(approved[0].inputHash, request.inputHash);
  assert.equal(h.touches().directShellTouches, 0); assert.equal(h.touches().directFsTouches, 0);
});
test('required artifact types cannot be bypassed by a plain success result', async t => {
  let rejected = false;
  const h = await fixture(t, { nodeConfig: { requiredArtifacts: ['spec', 'design', 'tasks'] }, script: async agent => {
    await assert.rejects(agent.call('node_result', { output: { pass: true } }), /Required.*artifact/); rejected = true;
    const artifacts = ['spec', 'design', 'tasks'].map(type => ({ type, title: type, content: `Fixture ${type} evidence` }));
    await agent.call('node_result', { output: { pass: true }, artifacts });
  } });
  const result = await bounded(h.driver.execute(h.request())); assert.equal(rejected, true); assert.equal(result.artifacts.length, 3);
});

test('setup failure closes scope, removes registry identity and leaves no global permit', async t => {
  const h = await fixture(t, { failRootStat: true });
  await assert.rejects(bounded(h.driver.execute(h.request())), /root stat failure/);
  assert.equal(h.registry.size, 0); assert.equal(h.driver.executions.size, 0); assert.equal(h.driver.pool.active, 0);
  assert.equal(h.scopes.get(h.handles[0].agent.ctx).guards.size, 0); assert.equal(h.log.length, 0);
});

test('native idle without node_result is failure rather than implicit stage success', async t => {
  const h = await fixture(t, { script: async () => {} });
  await assert.rejects(bounded(h.driver.execute(h.request())), /without node_result/);
  assert.equal(h.registry.size, 0); assert.equal(h.driver.executions.size, 0); assert.equal(h.driver.pool.active, 0);
});

test('abort during async directory setup cannot issue followup or leave a live Agent', async t => {
  const ensureGate = deferred(); const entered = deferred(); const outer = new AbortController();
  const h = await fixture(t, { ensureGate }); const ensure = h.ctx.workingDirectory.ensure;
  h.ctx.workingDirectory.ensure = async agent => { entered.resolve(); return ensure(agent); };
  const execution = h.driver.execute(h.request({ signal: outer.signal })); await entered.promise; outer.abort(new Error('Stop before prompt')); ensureGate.resolve();
  await assert.rejects(bounded(execution), /cancel|Stop before prompt/i);
  assert.equal(h.handles[0].agent.lastFollowup, undefined); assert.equal(h.registry.size, 0); assert.equal(h.driver.executions.size, 0);
});

test('failed disposal leaves surviving native Agent quarantined behind closed guards; close reports failure', async t => {
  const h = await fixture(t, { failDispose: true });
  await assert.rejects(bounded(h.driver.execute(h.request())), /cleanup failed/);
  assert.equal(h.registry.size, 1); assert.equal(h.driver.executions.size, 1);
  const entry = [...h.driver.executions.values()][0]; const agent = [...h.registry.values()][0];
  assert.equal(entry.quarantined, true); assert.ok(h.scopes.get(agent.ctx).guards.size > 0);
  await assert.rejects(agent.call('node_result', { output: { pass: true } }), /closed/);
  await assert.rejects(agent.call('read', { file_path: 'context.txt' }), /closed/);
  await assert.rejects(h.driver.close(), /teardown incomplete/);
});

test('native created hook rejects a managed resume without its owned execution', async t => {
  const h = await fixture(t);
  await assert.rejects(h.emitCreated({ id: 'team-studio-next-old', ctx: { unexpected: true } }), /unavailable/);
});

test('team child creation applies the published worker model before first simulated turn', async t => {
  const childStarted = deferred(), childMayFinish = deferred(); let observedModel;
  const h = await fixture(t, { nodeType: 'team', script: async (agent, { membership }) => {
    if (membership?.role === 'teammate') { observedModel = agent.model.current(); childStarted.resolve(); await childMayFinish.promise; return; }
    await agent.call('team_ops', { action: 'spawn', role: 'analyst', content: 'Inspect fixture only' });
    await childStarted.promise;
    childMayFinish.resolve();
    await agent.call('node_result', { output: { pass: true, result: 'Child configured before its first turn' } });
  } });
  const request = h.request(); request.run.snapshot.team.coordinator.model = 'strong'; request.run.snapshot.team.roles[0].model = 'small';
  await bounded(h.driver.execute(request)); assert.equal(observedModel.model, 'small'); assert.equal(h.registry.size, 0);
  const bindings = h.usage.filter(event => event.type === 'driver_session').map(event => event.detail);
  assert.equal(bindings.length, 2); const child = bindings.find(value => value.member === 'analyst');
  assert.ok(child); assert.notEqual(child.sessionId, child.rootSessionId); assert.equal(child.rootSessionId, bindings[0].sessionId);
  assert.equal(child.model, 'small'); assert.equal(child.attemptId, request.attemptId); assert.equal(child.inputHash, request.inputHash);
});

test('native blocked turn after accepted node_result is the owned completion fence, not cleanup failure', async t => {
  const h = await fixture(t, { script: async agent => {
    await agent.call('node_result', { output: { pass: true, result: 'Explicit completion' } });
    h.traces.get(agent.id).error = 'blocked';
  } });
  const result = await bounded(h.driver.execute(h.request()));
  assert.equal(result.output.pass, true); assert.equal(h.registry.size, 0);
});
test('accepted node_result never masks a different lead runtime failure', async t => {
  const h = await fixture(t, { script: async agent => {
    await agent.call('node_result', { output: { pass: true } });
    h.traces.get(agent.id).error = 'Actual model runtime failure';
  } });
  await assert.rejects(bounded(h.driver.execute(h.request())), /cleanup failed/);
});
for (const failure of ['Late worker failure', 'blocked']) test(`a worker error during quiescence prevents the lead proposed success: ${failure}`, async t => {
  const childStarted = deferred(), releaseChild = deferred();
  const h = await fixture(t, { nodeType: 'team', script: async (agent, { membership }) => {
    if (membership?.role === 'teammate') { childStarted.resolve(); await releaseChild.promise; throw new Error(failure); }
    await agent.call('team_ops', { action: 'spawn', role: 'analyst', content: 'Verify fixture' }); await childStarted.promise;
    await agent.call('node_result', { output: { pass: true, result: 'Premature proposed success' } }); releaseChild.resolve();
  } });
  await assert.rejects(bounded(h.driver.execute(h.request())), /cleanup failed/); assert.equal(h.registry.size, 0);
});

test('AgentDriver pauses entry timer during pwsh command approval and nudges idle lead with lastText to call node_result', async t => {
  const waitingApproval = deferred();
  const releaseApproval = deferred();
  let observedPaused = false;
  const shell = {
    resolve: value => value,
    execute: async () => ({ done: Promise.resolve(), kill() {}, result: async () => ({ exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } }) }),
  };
  let turn = 0;
  let driverRef;
  const h = await fixture(t, {
    mode: 'trusted-exec',
    tools: ['pwsh'],
    shell,
    approveCommand: async () => {
      const entry = [...driverRef.executions.values()][0];
      observedPaused = entry.awaitingApprovalCount === 1 && entry.timer === null;
      waitingApproval.resolve();
      await releaseApproval.promise;
      return true;
    },
    script: async agent => {
      turn++;
      if (turn === 1) {
        await agent.call('pwsh', { command: 'Write-Output 1' });
        h.traces.get(agent.id).lastText = 'Plain text summary without calling node_result yet';
        return;
      }
      await agent.call('node_result', { output: { pass: true, result: 'Submitted after nudge' } });
    },
  });
  driverRef = h.driver;
  const execPromise = h.driver.execute(h.request());
  await waitingApproval.promise;
  assert.equal(observedPaused, true);
  releaseApproval.resolve();
  const res = await bounded(execPromise);
  assert.equal(turn, 2);
  assert.equal(res.output.result, 'Submitted after nudge');
  assert.equal(h.registry.size, 0);
});
