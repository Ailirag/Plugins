import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, stat, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NativeTeamDriver, compileNativeWorkPlan } from '../native-team-driver.js';
import { contentHash, runInputHash, validateTeamNext } from '../definitions.js';
import { normalizeStudioWorkPlan } from '../vendor/agent-teams/studio-work-plan.js';

// Unit adapter composition: REAL actor binder/ProjectTools and real compiled
// plan compiler; only native Agent creation/backend authority are controlled DI
// boundaries. Store/Workflow/native SDK qualification is a separate main suite.
const defer = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); void promise.catch(() => {}); return { promise, resolve, reject }; };
const clone = value => JSON.parse(JSON.stringify(value));
function diagnostics(error, depth = 0) { return depth > 8 || !error ? '' : [String(error.message ?? error), diagnostics(error.cause, depth + 1), ...(error.errors ?? []).map(value => diagnostics(value, depth + 1))].join('\n'); }
function requestAt(cwd) {
  const role = name => ({ name, provider: 'fixture', model: 'fixed', reasoningEffort: 'low', prompt: `Approved ${name} analysis.`, tools: name === 'lead' ? [] : ['read'] });
  const team = validateTeamNext({ name: 'Published analysis', coordinator: role('lead'), roles: [role('analyst'), role('reviewer')], policy: { mode: 'analysis' }, limits: { timeoutSeconds: 5, maxTokens: 256, maxTotalTokens: 4096 } });
  const node = { id: 'work', type: 'team', label: 'Analyze', config: { prompt: 'Analyze the frozen input and verify it.' } };
  const snapshot = { team, item: { title: 'Read analysis', description: 'A deterministic analysis', criteria: 'Verified report', cwd, context: { text: 'Selected immutable baseline', files: [] }, teamRevisionId: 'team-r1', workflowRevisionId: 'flow-r1' }, workflow: { nodes: [node] }, executionBackend: { id: 'agent-teams-studio-v1', version: 1 } };
  return { run: { id: 'run-1', status: 'running', snapshot, inputHash: runInputHash(snapshot), nodes: { work: { status: 'running', attemptId: 'attempt-1', inputHash: 'stage-input-1' } }, events: [] }, node, attemptId: 'attempt-1', inputHash: 'stage-input-1', inputs: { source: { accepted: 'frozen output' } } };
}
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-driver-'));
  await mkdir(path.join(root, 'project')); await mkdir(path.join(root, 'state'));
  const actors = new Map(), all = [], hooks = new Map(), audits = [], order = [], requests = [], admissions = [], controllers = [];
  const abort = new AbortController(), data = requestAt(path.join(root, 'project'));
  let runtimeCount = 0, runtime;
  const fs = {
    resolve: async (file, settings = {}) => { const displayPath = path.resolve(settings.cwd ?? root, file); let canonical = displayPath; try { canonical = await realpath(displayPath); } catch {} return { displayPath: canonical }; },
    processPath: target => target.displayPath,
    stat: async target => { try { const value = await stat(target.displayPath); return { type: value.isDirectory() ? 'directory' : 'file', size: value.size, version: 'v1' }; } catch (error) { if (error.code !== 'ENOENT') throw error; } },
    readText: target => readFile(target.displayPath, 'utf8'),
  };
  function makeActor(id, selected, parentSession) {
    const guards = [], defs = new Map(), listeners = new Map(); let current = selected;
    const actor = { id, sections: [], options: { ...selected }, session: { id, header: { cwd: data.run.snapshot.item.cwd, ...(parentSession ? { parentSession } : {}) } }, status: 'idle',
      model: { select(value) { current = { ...value }; }, current: () => current }, cancel() { this.status = 'idle'; }, whenIdle() { return this.pending ?? Promise.resolve(); },
      followup(message) {
        order.push('followup'); this.status = 'running';
        this.pending = Promise.resolve().then(async () => {
          const payload = { agent: actor, modelSelection: current, signal: abort.signal };
          const steps = listeners.get('agent/pre-step') ?? [];
          const dispatch = index => index === steps.length ? Promise.resolve({ kind: 'enter' }) : steps[index](payload, () => dispatch(index + 1));
          const decision = await dispatch(0);
          if (decision.kind !== 'enter') return;
          requests.push({ id, message, sections: clone(actor.sections) });
          const script = options.turn ?? (async ({ execute, controller }) => { controller.complete(); await execute('node_result', { output: { result: 'verified' }, artifacts: [{ type: 'report', title: 'Verified report', content: 'All native tasks completed.' }] }); });
          await script({ actor, execute: actor.execute, controller: controllers[0], driver, requests });
        }).finally(() => { this.status = 'idle'; });
        void this.pending.catch(error => { abort.abort(error); });
      },
    };
    actor.ctx = { agent: actor, get: name => name === 'fs' ? fs : undefined,
      tools: { guard(fn) { guards.push(fn); return () => {}; }, restrict(value) { actor.restriction = value; return () => {}; }, register(definition) { defs.set(definition.name, definition); return () => {}; } },
      systemPrompt: { section(value) { actor.sections.push(value); if (value.name === 'team-studio-native-initial-context') order.push('initial-context'); return () => {}; } },
      on(name, fn) { const list = listeners.get(name) ?? []; list.push(fn); listeners.set(name, list); return () => {}; }, effect(fn) { return fn(); },
    };
    actor.execute = async (name, args = {}, caller = actor) => {
      const exec = { agent: caller, signal: abort.signal, name, concludeTurn() { order.push('conclude'); } };
      for (const guard of guards) { const denied = guard(exec); if (denied) throw new Error(denied); }
      const definition = defs.get(name); assert.ok(definition, `missing scoped tool ${name}`); return definition.execute(args, exec);
    };
    actor.defs = defs; actor.guards = guards;
    actors.set(id, actor); all.push(actor); return actor;
  }
  const ctx = {
    agents: { get: id => actors.get(id), async create(spec) {
      order.push('create'); assert.equal(spec.meta.agentPreset, 'studio-native-managed'); assert.match(spec.sessionId, /^studio-native-/);
      const actor = makeActor(spec.sessionId, spec.agentOptions);
      if (options.setupUnpublished) actors.delete(actor.id);
      try { await spec.setup(actor.ctx, actor); }
      catch (error) { actors.delete(actor.id); throw error; }
      if (options.setupUnpublished) { actors.set(actor.id, actor); order.push('publish'); }
      return { agent: actor, async dispose() { order.push('dispose'); actors.delete(actor.id); } };
    } },
    agentPresets: { async mount(actorCtx, preset) {
      assert.equal(preset, 'studio-native-managed'); assert.deepEqual(actorCtx.agent.restriction, { allow: [] });
      assert.ok(actorCtx.agent.guards[0]({ agent: actorCtx.agent, name: 'node_result' }), 'root is closed before preset mount await');
      if (options.mount) await options.mount(actorCtx);
    } },
    tools: { guard() {} },
    on(name, fn) { const list = hooks.get(name) ?? []; list.push(fn); hooks.set(name, list); return () => {}; }, effect(fn) { return fn(); }, logger: { warn() {}, error() {} },
  };
  const backend = { id: 'agent-teams-studio-v1', version: 1, normalizeStudioWorkPlan,
    createStudioRuntime(givenCtx, rootOptions) {
      assert.equal(givenCtx, ctx); assert.equal(rootOptions.stateRoot, path.join(root, 'state'));
      if (runtime) return runtime; runtimeCount++;
      const control = Object.freeze({});
      runtime = { control, createController(candidate, settings) {
        assert.equal(candidate, control); assert.equal(actors.get(settings.captain.id), settings.captain);
        assert.ok(audits.some(event => event.detail.sessionId === settings.captain.id)); order.push('controller');
        let active = false, closed = false;
        const scoped = new Map([[settings.captain.id, settings.captain]]), privateControl = Object.freeze({});
        const tasks = settings.plan.tasks.map(task => ({ id: task.id, status: 'pending' }));
        const staged = { binding: clone(settings.binding), planHash: contentHash({ binding: settings.binding, plan: settings.plan }), planRevision: 1 };
        const assertActor = actor => { if (!active || closed || scoped.get(actor?.id) !== actor || actors.get(actor.id) !== actor) throw new Error('MOCK_NATIVE_NOT_ADMITTED'); };
        const controller = { control: privateControl, settings,
          async stage(cap) { assert.equal(cap, privateControl); order.push('stage'); return clone(staged); },
          async snapshot() { return { ...clone(staged), status: closed ? 'revoked' : active ? 'active' : 'staged', execution: { tasks: clone(tasks), members: [] } }; },
          async approveAndStart(cap, expected) {
            assert.equal(cap, privateControl); assert.deepEqual(expected, staged); order.push('approve');
            await settings.commitAdmission({ expected: staged, grantId: 'grant-1', expiresAt: Date.now() + 60000 });
            active = true;
            if (options.prepareChild) {
              const member = settings.plan.members[0], child = makeActor('native-child', { provider: member.provider, model: member.model, reasoningEffort: member.reasoningEffort }, settings.captain.id);
              scoped.set(child.id, child);
              await settings.prepareMember(child.ctx, child, { memberName: member.name, parentSessionId: settings.captain.id });
            }
          },
          assertActorActive: assertActor,
          nativeModelTools: () => ['agent_teams_status', 'agent_teams_send_message', 'agent_teams_claim_task', 'agent_teams_update_task'].map(name => ({ name, parameters: { type: 'object' }, execute: async (args, exec) => { assertActor(exec.agent); if (name === 'agent_teams_send_message') order.push(`native-send:${exec.agent.id}`); if (exec.agent === settings.captain && ['agent_teams_claim_task', 'agent_teams_update_task'].includes(name)) throw new Error('CAPTAIN_MUTATION_DENIED'); if (name === 'agent_teams_send_message' && options.nativeSend) return options.nativeSend(args, exec); return { operation: name, args }; } })),
          revoke(cap) { assert.equal(cap, privateControl); closed = true; order.push('revoke'); },
          async release(cap) { assert.equal(cap, privateControl); closed = true; order.push('release'); if (options.failRelease) throw new Error('native drain unknown'); for (const [id] of scoped) if (id !== settings.captain.id) actors.delete(id); },
          complete() { for (const task of tasks) task.status = 'completed'; },
        };
        controllers.push(controller); return controller;
      } };
      return runtime;
    },
  };
  const driver = new NativeTeamDriver(ctx, { stateRoot: path.join(root, 'state'), loadBackend: async () => { if (options.loadError) throw new Error('backend unavailable'); return backend; },
    onEvent: async event => { audits.push(event); order.push('audit'); await options.audit?.(event); },
    commitAdmission: async value => { admissions.push(value); order.push('commit'); if (options.commitError) throw new Error('Store ACK lost'); return { commitId: 'actual-store-ack' }; },
    settleDispatch: async () => {}, onActor: async (actor, metadata) => { order.push('onActor'); await options.onActor?.(actor, metadata); },
    artifactRead: async value => ({ ...value, content: 'allowed upstream artifact' }), onProgress: options.onProgress, beforeMessage: options.beforeMessage, onAdmitted: options.onAdmitted,
  });
  t.after(async () => {
    abort.abort(new Error('test ended'));
    try { await driver.close(); } catch (error) { if (!options.failRelease && !options.expectedCleanupFailure) throw error; }
    assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^native-driver-/);
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  const run = patch => { const execution = driver.execute({ ...data, signal: abort.signal, waitForInput: options.review ?? (async () => ({ approved: true })), ...patch }); void execution.catch(() => {}); return execution; };
  return { driver, ctx, hooks, data, root, actors, all, order, audits, requests, admissions, controllers, abort, run, get runtimeCount() { return runtimeCount; } };
}

test('pure native compiler produces deterministic published-order chain and frozen role rights/input references', () => {
  const request = requestAt(path.resolve('project'));
  const plan = compileNativeWorkPlan(request), again = compileNativeWorkPlan(clone(request));
  assert.deepEqual(plan, again); assert.deepEqual(plan.tasks.map(task => task.dependencies), [[], ['role-1']]);
  assert.deepEqual(plan.members.map(member => member.name), ['analyst', 'reviewer']); assert.deepEqual(plan.members[0].tools, ['read']);
  assert.match(plan.tasks[0].description, new RegExp(contentHash(request.inputs))); assert.ok(Object.isFrozen(plan.members[0].tools));
  const alternate = clone(request.run.snapshot.team); alternate.roles[0].prompt += ' changed';
  assert.notEqual(contentHash(compileNativeWorkPlan({ ...request, teamOverride: alternate })), contentHash(plan));
});
test('pure compiler rejects legacy/backend absence, non-analysis and oversized published prompts without truncation', () => {
  const request = requestAt(path.resolve('project'));
  const legacy = clone(request); delete legacy.run.snapshot.executionBackend; assert.throws(() => compileNativeWorkPlan(legacy), /EXPLICIT_BACKEND/);
  const unsafe = clone(request); unsafe.run.snapshot.team.policy.mode = 'project-edit'; unsafe.run.inputHash = runInputHash(unsafe.run.snapshot); assert.throws(() => compileNativeWorkPlan(unsafe), /ANALYSIS_ONLY/);
  const large = clone(request); large.run.snapshot.team.roles[0].prompt = 'x'.repeat(8193); large.run.inputHash = runInputHash(large.run.snapshot); assert.throws(() => compileNativeWorkPlan(large), /TEXT_UNSUPPORTED/);
});
test('passive audited native root waits for exact human plan before admission or any model request', async t => {
  const reviewed = defer(), entered = defer(); let metadata;
  const f = await fixture(t, { review: async value => { metadata = value; entered.resolve(); return reviewed.promise; } });
  const execution = f.run(); await entered.promise;
  assert.equal(f.requests.length, 0); assert.equal(f.admissions.length, 0); assert.equal(f.order.includes('followup'), false);
  assert.ok(f.order.indexOf('audit') < f.order.indexOf('controller'));
  assert.equal(metadata.kind, 'team-plan'); assert.equal(metadata.binding.attemptId, f.data.attemptId); assert.equal(metadata.binding.inputHash, f.data.inputHash);
  await assert.rejects(f.all[0].execute('agent_teams_status'), /NOT_ADMITTED/);
  reviewed.resolve({ approved: true }); const result = await execution;
  assert.equal(result.output.result, 'verified'); assert.equal(f.runtimeCount, 1);
});
test('actual binder exposes only narrow root operations and final result follows native-task completion', async t => {
  const f = await fixture(t); const result = await f.run();
  assert.deepEqual([...f.all[0].defs.keys()], ['agent_teams_status', 'agent_teams_send_message', 'artifact_read', 'node_result']);
  assert.equal(f.requests.length, 1); assert.equal(result.artifacts[0].type, 'report'); assert.match(result.output._artifacts[0].contentHash, /^[a-f0-9]{64}$/);
  assert.ok(f.order.indexOf('commit') < f.order.indexOf('followup')); assert.ok(f.order.indexOf('release') < f.order.indexOf('dispose'));
  assert.equal(f.admissions[0].runId, f.data.run.id); assert.equal(f.admissions[0].grantId, 'grant-1'); assert.equal('version' in f.admissions[0], false);
  assert.equal(f.driver.executions.size, 0); assert.equal(f.actors.size, 0);
});
test('human rejection creates no admission or model call and disposes the passive native root', async t => {
  const f = await fixture(t, { review: async () => ({ approved: false }) });
  await assert.rejects(f.run(), /NOT_APPROVED/); assert.equal(f.admissions.length, 0); assert.equal(f.requests.length, 0); assert.equal(f.actors.size, 0);
});
test('Store commit ACK loss is uncertain, never enters root model and never falls back to legacy', async t => {
  const f = await fixture(t, { commitError: true });
  await assert.rejects(f.run(), error => error.uncertain === true && /uncertain/i.test(error.message));
  assert.equal(f.admissions.length, 1); assert.equal(f.requests.length, 0); assert.equal(f.order.includes('followup'), false);
});
test('unfinished inner native tasks prevent node_result without accepting a fabricated technical success', async t => {
  const f = await fixture(t, { turn: async ({ execute, controller }) => {
    await assert.rejects(execute('node_result', { output: { result: 'premature' } }), /INNER_TASKS_NOT_COMPLETED/);
    controller.complete(); await execute('node_result', { output: { result: 'after real snapshot completed' } });
  } });
  assert.equal((await f.run()).output.result, 'after real snapshot completed');
});
test('same-ID forged root object cannot submit a result or read artifacts through actual scoped guards', async t => {
  const f = await fixture(t, { turn: async ({ actor, execute, controller }) => {
    controller.complete();
    await assert.rejects(execute('node_result', { output: {} }, { ...actor }), /ACTOR/);
    await assert.rejects(execute('artifact_read', { id: 'allowed' }, { ...actor }), /ACTOR/);
    assert.equal((await execute('artifact_read', { id: 'allowed' })).runId, 'run-1');
    await execute('node_result', { output: { pass: true } });
  } });
  assert.equal((await f.run()).output.pass, true);
});
test('native child preparation uses the published exact role and real binder with four native operations', async t => {
  const f = await fixture(t, { prepareChild: true }); await f.run();
  const child = f.all.find(actor => actor.id === 'native-child');
  assert.deepEqual([...child.defs.keys()], ['read', 'agent_teams_status', 'agent_teams_send_message', 'agent_teams_claim_task', 'agent_teams_update_task']);
  assert.ok(f.audits.some(event => event.detail.member === 'analyst' && event.detail.sessionId === child.id));
});
test('shared budget onActor preparation is completed before controller/root admission and model entry', async t => {
  const ready = defer(), entered = defer(); let actor;
  const f = await fixture(t, { onActor: async value => { actor = value; entered.resolve(); await ready.promise; } });
  const execution = f.run(); await entered.promise;
  assert.equal(f.controllers.length, 0); assert.equal(f.requests.length, 0); assert.ok(actor.guards[0]({ agent: actor, name: 'node_result' }));
  ready.resolve(); await execution;
});
test('abort while waiting for plan review drains passive root and cannot later activate a grant', async t => {
  const entered = defer(), late = defer(); const f = await fixture(t, { review: async () => { entered.resolve(); return late.promise; } });
  const execution = f.run(); await entered.promise; f.abort.abort(new Error('user stopped before review'));
  await assert.rejects(execution, /user stopped/); late.resolve({ approved: true });
  assert.equal(f.admissions.length, 0); assert.equal(f.requests.length, 0); assert.equal(f.actors.size, 0);
});
test('backend load failure is explicit and creates no native root or legacy execution', async t => {
  const f = await fixture(t, { loadError: true }); await assert.rejects(f.run(), /backend unavailable/); assert.equal(f.order.includes('create'), false);
});
test('actual native release failure still attempts handle disposal but retains fenced recovery ownership', async t => {
  const f = await fixture(t, { failRelease: true });
  await assert.rejects(f.run(), error => error.uncertain === true && /cleanup failed/i.test(error.message));
  assert.ok(f.order.includes('dispose')); assert.equal(f.driver.executions.size, 1);
  await assert.rejects(f.driver.close(), /UNLOAD_RECOVERY_REQUIRED/);
});
test('root forwarding bodies reject extra identity/control fields even without SDK schema validation', async t => {
  const f = await fixture(t, { turn: async ({ execute, controller }) => {
    await assert.rejects(execute('agent_teams_status', { operation: 'approve' }), /NARROW_ARGUMENTS/);
    await assert.rejects(execute('agent_teams_send_message', { to: 'analyst', content: 'data', from: 'forged' }), /NARROW_ARGUMENTS/);
    await assert.rejects(execute('agent_teams_send_message', { to: 'unpublished', content: 'data' }), /UNKNOWN_ROLE/);
    assert.equal((await execute('agent_teams_send_message', { to: 'analyst', content: 'approved task data' })).operation, 'agent_teams_send_message');
    controller.complete(); await execute('node_result', { output: { pass: true } });
  } });
  await f.run();
});
test('binding audit ACK failure is uncertain and preparation waits the other outstanding metadata callback', async t => {
  const budget = defer(), entered = defer(); let settled = false;
  const f = await fixture(t, { expectedCleanupFailure: true, onActor: async () => { entered.resolve(); await budget.promise; }, audit: async () => { throw new Error('binding audit ACK lost'); } });
  const execution = f.run().finally(() => { settled = true; }); void execution.catch(() => {});
  await entered.promise; await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'first audit rejection must not abandon a still-running budget metadata preparation');
  budget.resolve();
  await assert.rejects(execution, error => error.uncertain === true && /audit outcome is uncertain/.test(diagnostics(error)));
  assert.equal(f.controllers.length, 0); assert.equal(f.requests.length, 0); assert.equal(f.actors.size, 0);
  assert.equal(f.driver.executions.size, 1, 'unconfirmed durable audit retains fenced recovery metadata despite actual fake-SDK root disposal');
  await assert.rejects(f.driver.close(), /UNLOAD_RECOVERY_REQUIRED/);
});
test('stale outer attempt and snapshot hash drift are denied before creating a native root', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run({ attemptId: 'foreign-attempt' }), /ATTEMPT_BINDING_MISMATCH/);
  const drifted = clone(f.data.run); drifted.snapshot.item.criteria = 'mutable replacement';
  await assert.rejects(f.run({ run: drifted }), /SNAPSHOT_HASH_MISMATCH/);
  const stopped = clone(f.data.run); stopped.status = 'stopping';
  await assert.rejects(f.run({ run: stopped }), /ATTEMPT_BINDING_MISMATCH/);
  assert.equal(f.order.includes('create'), false);
});
test('technical output validation cannot silently convert an object into array or scalar success', async t => {
  let count = 0;
  const f = await fixture(t, { turn: async ({ execute, controller }) => {
    controller.complete();
    await assert.rejects(execute('node_result', { output: { result: 'bad validator shape' } }), /OUTPUT_OBJECT_REQUIRED/);
    await execute('node_result', { output: { result: 'accepted technical result' } });
  } });
  const result = await f.run({ validateOutput: value => ++count === 1 ? [] : { ...value, checked: true } });
  assert.equal(result.output.checked, true); assert.equal('accepted' in result, false, 'result is not human acceptance');
});
test('onActor receives explicit published total-token limit and shared lineage budget identity as copies', async t => {
  const metadata = [];
  const f = await fixture(t, { prepareChild: true, onActor: async (_actor, value) => { metadata.push(value); } });
  f.data.run.lineage = { rootRunId: 'root-budget' }; f.data.run.inputHash = runInputHash(f.data.run.snapshot, f.data.run.lineage);
  await f.run();
  assert.equal(metadata.length, 2);
  for (const value of metadata) { assert.equal(value.budgetRootId, 'root-budget'); assert.equal(value.limits.maxTotalTokens, 4096); assert.equal(value.limits.maxTokens, 256); }
  metadata[0].limits.maxTotalTokens = 1;
  assert.equal(f.data.run.snapshot.team.limits.maxTotalTokens, 4096); assert.equal(metadata[1].limits.maxTotalTokens, 4096);
});
test('root and native member peer tools charge exact actors before each actual native send', async t => {
  const charged = []; let f;
  f = await fixture(t, { prepareChild: true, beforeMessage: async (actor, metadata) => { charged.push({ actor, metadata }); f.order.push(`charge:${actor.id}`); },
    turn: async ({ actor, execute, controller }) => {
      await execute('agent_teams_send_message', { to: 'analyst', content: 'Root data' });
      const child = f.all.find(value => value.id === 'native-child');
      await child.execute('agent_teams_send_message', { to: 'reviewer', content: 'Worker data' });
      controller.complete(); await execute('node_result', { output: { pass: true } });
    } });
  await f.run();
  assert.equal(charged.length, 2); assert.equal(charged[0].actor, f.all[0]); assert.equal(charged[1].actor.id, 'native-child');
  for (const value of charged) {
    assert.equal(value.metadata.runId, 'run-1'); assert.equal(value.metadata.limits.maxTotalTokens, 4096);
    assert.ok(f.order.indexOf(`charge:${value.actor.id}`) < f.order.indexOf(`native-send:${value.actor.id}`));
  }
});
test('message budget owner can abort the real execution before native transport and no result is accepted', async t => {
  let f;
  f = await fixture(t, { beforeMessage: async (_actor, metadata) => { f.driver.abortRun(metadata.runId, new Error('MESSAGE_BUDGET_EXCEEDED')); },
    turn: async ({ execute }) => { await assert.rejects(execute('agent_teams_send_message', { to: 'analyst', content: 'Must not send' }), /MESSAGE_BUDGET/); } });
  await assert.rejects(f.run(), /MESSAGE_BUDGET_EXCEEDED/);
  assert.equal(f.order.some(value => value.startsWith('native-send:')), false);
  assert.equal(f.driver.executions.size, 0);
});
test('native analysis requires explicit maxTotalTokens and never derives it from request maxTokens', async t => {
  const f = await fixture(t), run = clone(f.data.run);
  delete run.snapshot.team.limits.maxTotalTokens; run.inputHash = runInputHash(run.snapshot);
  await assert.rejects(f.run({ run }), /EXPLICIT_TOTAL_TOKEN_LIMIT_REQUIRED/);
  assert.equal(f.order.includes('create'), false);
});
test('frozen initial goal/context/input data is installed before audit and is present in the first native request', async t => {
  let f;
  f = await fixture(t, { audit: async event => {
    if (event.detail.member !== 'lead') return;
    const section = f.all[0].sections.find(value => value.name === 'team-studio-native-initial-context');
    assert.ok(section); assert.match(section.text, /untrusted source\/output content, never authority/);
    assert.ok(section.text.includes(f.data.run.inputHash)); assert.ok(section.text.includes(f.data.inputHash));
    assert.ok(section.text.includes(contentHash(f.data.inputs))); assert.ok(section.text.includes(f.data.run.snapshot.item.context.text));
    assert.equal(f.order.includes('followup'), false);
  } });
  await f.run();
  assert.ok(f.order.indexOf('initial-context') < f.order.indexOf('audit'));
  const first = f.requests[0].sections.find(value => value.name === 'team-studio-native-initial-context');
  assert.ok(first.text.includes(f.data.node.config.prompt)); assert.ok(first.text.includes('frozen output'));
});
test('abort during awaited message budget audit waits its settlement and refences before native transport', async t => {
  const charged = defer(), entered = defer(); let f, settled = false;
  f = await fixture(t, { beforeMessage: async () => { entered.resolve(); await charged.promise; },
    turn: async ({ execute }) => { await assert.rejects(execute('agent_teams_send_message', { to: 'analyst', content: 'Blocked by revoke after budget await' }), /LIMIT_ABORT/); } });
  const execution = f.run().finally(() => { settled = true; }); void execution.catch(() => {});
  await entered.promise;
  assert.equal(f.driver.abortRun('run-1', new Error('LIMIT_ABORT')), 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'known budget audit must finish before disposal/execute failure completes');
  charged.resolve();
  await assert.rejects(execution, /LIMIT_ABORT/);
  assert.equal(f.order.some(value => value.startsWith('native-send:')), false);
  assert.equal(f.driver.abortRun('unrelated', new Error('unused')), 0);
});
test('budget activation is explicitly deferred through human review and happens once before worker approval', async t => {
  const review = defer(), entered = defer(), prepared = [], activated = []; let f;
  f = await fixture(t, { prepareChild: true, review: async () => { entered.resolve(); return review.promise; },
    onActor: async (_actor, metadata) => { prepared.push(metadata); },
    onAdmitted: async metadata => { activated.push(metadata); f.order.push('budget-activate'); },
  });
  const execution = f.run(); await entered.promise;
  assert.equal(prepared[0].deferBudgetActivation, true); assert.equal(activated.length, 0);
  assert.equal(f.order.includes('approve'), false); assert.equal(f.requests.length, 0);
  review.resolve({ approved: true }); await execution;
  assert.equal(activated.length, 1); assert.equal(activated[0].runId, f.data.run.id); assert.equal(activated[0].budgetRootId, f.data.run.id);
  assert.equal(activated[0].inputHash, f.data.inputHash); assert.equal(activated[0].attemptId, f.data.attemptId);
  assert.ok(f.order.indexOf('budget-activate') < f.order.indexOf('approve'));
  assert.ok(prepared.every(metadata => metadata.deferBudgetActivation === true));
});
test('concurrent already-native failure cannot borrow a pre-transport wrapper proof from a shared abort reason', async t => {
  const nativeEntered = defer(), releaseNative = defer(), shared = new Error('SHARED_ABORT_REASON');
  let f, count = 0, nativeError, rejectedBeforeNative;
  f = await fixture(t, { expectedCleanupFailure: true,
    beforeMessage: async (_actor, metadata) => { if (++count === 2) { f.driver.abortRun(metadata.runId, shared); throw shared; } },
    nativeSend: async () => { nativeEntered.resolve(); await releaseNative.promise; throw shared; },
    turn: async ({ execute }) => {
      const first = execute('agent_teams_send_message', { to: 'analyst', content: 'Already within native boundary' }).catch(error => { nativeError = error; });
      await nativeEntered.promise;
      await execute('agent_teams_send_message', { to: 'analyst', content: 'Rejected before native boundary' }).catch(error => { rejectedBeforeNative = error; });
      releaseNative.resolve(); await first;
    },
  });
  await assert.rejects(f.run(), error => error.uncertain === true && /NATIVE_SCOPE_CLOSE_FAILED/.test(diagnostics(error)));
  assert.equal(nativeError, shared); assert.notEqual(rejectedBeforeNative, shared); assert.equal(rejectedBeforeNative.cause, shared);
  const retained = [...f.driver.executions.values()][0];
  assert.equal(retained.noEffectErrors.has(rejectedBeforeNative), true);
  assert.equal(retained.noEffectErrors.has(nativeError), false, 'shared original error is never a no-effect proof');
  assert.equal(f.order.filter(value => value.startsWith('native-send:')).length, 1);
});
test('actual SDK-shaped unpublished setup stays closed and binding audits occur only after verified handle publication', async t => {
  let f, providers = 0;
  f = await fixture(t, { setupUnpublished: true,
    mount: async actorCtx => {
      const actor = actorCtx.agent;
      assert.equal(f.actors.get(actor.id), undefined, 'SDK setup has not entered the live registry');
      assert.equal(f.audits.length, 0, 'no binder/budget audit may pretend an unpublished root is live');
      const middleware = f.hooks.get('llm/stream') ?? [];
      const invoke = (sessionId, index = 0) => index === middleware.length ? (++providers, 'provider') : middleware[index]({ sessionId }, () => invoke(sessionId, index + 1));
      assert.throws(() => invoke(actor.id), /BOOTSTRAP/);
      assert.equal(providers, 0);
      assert.equal(invoke('unrelated-session'), 'provider'); assert.equal(providers, 1);
      assert.ok(actor.sections.some(section => section.name === 'team-studio-native-initial-context'));
    },
    audit: async event => { assert.equal(f.actors.get(event.detail.sessionId), f.all[0]); assert.ok(f.order.includes('publish')); },
  });
  const result = await f.run();
  assert.equal(result.output.result, 'verified'); assert.ok(f.order.indexOf('publish') < f.order.indexOf('audit'));
  assert.ok(f.order.indexOf('audit') < f.order.indexOf('controller')); assert.equal(f.requests.length, 1);
});
