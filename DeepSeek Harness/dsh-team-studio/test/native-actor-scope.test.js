import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, stat, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createNativeActorScope } from '../native-actor-scope.js';
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const route = { provider: 'fixed-provider', model: 'approved-model', reasoningEffort: 'low' };
const profile = { name: 'reviewer', prompt: 'Approved analysis only.', tools: ['read', 'glob', 'grep'] };
const extra = name => ({ name, parameters: { type: 'object' }, execute: async () => ({ accepted: name }) });
async function setup(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-scope-'));
  t.after(async () => { assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^native-scope-/); await rm(root, { recursive: true, force: true }); });
  for (const name of ['project', 'project/backend-state', 'project/backend-source']) await mkdir(path.join(root, name), { recursive: true });
  await writeFile(path.join(root, 'project/public.txt'), 'ordinary source');
  await writeFile(path.join(root, 'project/backend-state/private.txt'), 'private state');
  const reads = [], map = new Map(), events = [], selections = [], hooks = new Map(), effects = [], controller = new AbortController();
  const fs = {
    resolve: async (file, settings = {}) => { const displayPath = path.resolve(settings.cwd ?? root, file); let canonical = displayPath; try { canonical = await realpath(displayPath); } catch {} return { displayPath: canonical }; },
    processPath: target => target.displayPath,
    stat: async target => { try { const s = await stat(target.displayPath); return { type: s.isDirectory() ? 'directory' : 'file', size: s.size, version: 'v1' }; } catch (e) { if (e.code !== 'ENOENT') throw e; } },
    readText: async target => { reads.push(target.displayPath); return readFile(target.displayPath, 'utf8'); },
  };
  const ctx = { get: name => name === 'sessionTitle' ? options.titleService : undefined, agents: { get: id => map.get(id) }, on(name, fn) { const list = hooks.get(name) ?? []; list.push(fn); hooks.set(name, list); return () => {}; }, effect(fn) { effects.push(fn()); }, logger: { warn() {} } };
  let active = true, activeChecks = 0;
  const scope = createNativeActorScope({ outputTokenCap: options.outputTokenCap, isNoEffectCallError: options.isNoEffectCallError, ctx, cwd: path.join(root, 'project'), signal: controller.signal, manifest: {}, protectedRoots: [path.join(root, 'project/backend-state'), path.join(root, 'project/backend-source')], binding: { runId: 'run', rootSessionId: 'root', nodeId: 'node', attemptId: 'outer', inputHash: 'input' }, onEvent: async event => { events.push(event); await options.audit?.(event); }, assertActive: actor => { activeChecks++; assert.equal(map.get(actor.id), actor); if (!active) throw new Error('LEASE_CLOSED'); } });
  function actor(id = 'root') {
    const guards = [], restrictions = [], defs = new Map(), listeners = new Map(), prompts = [];
    const a = { id, session: { id }, model: { select(value) { selections.push(value); } } };
    a.ctx = { get: name => name === 'fs' ? fs : undefined, tools: { guard(fn) { guards.push(fn); }, restrict(value) { restrictions.push(value); }, register(def) { defs.set(def.name, def); return () => { if (defs.get(def.name) === def) defs.delete(def.name); }; } }, systemPrompt: { section(value) { prompts.push(value); } }, on(name, fn, options = {}) { const list = listeners.get(name) ?? []; if (options.prepend) list.unshift(fn); else list.push(fn); listeners.set(name, list); return () => {}; } };
    map.set(id, a);
    const execute = async (name, args = {}, caller = a) => { const exec = { agent: caller, signal: controller.signal }; for (const guard of guards) { const denial = guard({ ...exec, name }); if (denial) throw new Error(denial); } const def = defs.get(name); assert.ok(def, `missing ${name}`); return def.execute(args, exec); };
    return { a, guards, restrictions, defs, listeners, prompts, execute };
  }
  async function stream(options, next = async function* () { yield { type: 'finish' }; }) {
    const listener = hooks.get('llm/stream')[0];
    const result = listener(options, next), chunks = [];
    for await (const chunk of result) chunks.push(chunk);
    return chunks;
  }
  return { scope, actor, ctx, root, map, events, reads, hooks, effects, controller, selections, fs, stream, setActive(value) { active = value; }, get activeChecks() { return activeChecks; } };
}
const bind = (f, a, changes = {}) => f.scope.bind(a, { member: 'lead', profile, route, extraDefs: [extra('agent_teams_status')], ...changes });
test('bind closes globals and raw tools synchronously before FS/audit and avoids readiness deadlock', async t => {
  const entered = defer(), release = defer(), f = await setup(t, { audit: () => { entered.resolve(); return release.promise; } }), a = f.actor();
  f.setActive(false);
  const pending = bind(f, a.a);
  assert.deepEqual(a.restrictions, [{ allow: [] }]); assert.equal(a.guards.length, 1); assert.equal(f.selections.length, 1);
  assert.match(a.guards[0]({ agent: a.a, name: 'read' }), /NOT_READY/);
  await entered.promise;
  assert.equal(f.activeChecks, 0, 'controller lease/readiness must not be awaited from bind audit');
  assert.match(a.guards[0]({ agent: a.a, name: 'read' }), /NOT_READY/);
  release.resolve(); await pending;
  await assert.rejects(a.execute('read', { file_path: 'public.txt' }), /LEASE_CLOSED/);
  f.setActive(true); assert.equal((await a.execute('read', { file_path: 'public.txt' })).content, '1: ordinary source');
  assert.deepEqual([...a.defs.keys()], ['read', 'glob', 'grep', 'agent_teams_status']);
});
test('native admission waits for SDK ACK and Host audit before the later binder pre-step fence', async t => {
  const auditEntered = defer(), auditRelease = defer(), nativeEntered = defer(), nativeReady = defer();
  t.after(() => { auditRelease.resolve(); nativeReady.resolve(); });
  const f = await setup(t, { audit: () => { auditEntered.resolve(); return auditRelease.promise; } }), a = f.actor();
  f.setActive(false);
  // MSR installs its native admission middleware BEFORE calling Host prepare.
  a.a.ctx.on('agent/pre-step', async (_payload, next) => { nativeEntered.resolve(); await nativeReady.promise; return next(); });
  const binding = bind(f, a.a);
  const payload = { agent: a.a, modelSelection: route };
  let originalCalls = 0;
  const invoke = index => {
    const listener = a.listeners.get('agent/pre-step')[index];
    return listener ? listener(payload, () => invoke(index + 1)) : Promise.resolve({ kind: 'accept', originalCalls: ++originalCalls });
  };
  const step = invoke(0).then(value => ({ value }), error => ({ error }));
  assert.equal(await Promise.race([nativeEntered.promise.then(() => 'native-wait'), step.then(() => 'premature-settlement')]), 'native-wait');
  await auditEntered.promise;
  assert.equal(f.activeChecks, 0, 'binder must not ask controller readiness before native admission has awaited ACK');
  auditRelease.resolve(); await binding;
  f.setActive(true); nativeReady.resolve();
  const outcome = await step;
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.value.kind, 'accept'); assert.equal(originalCalls, 1);
});
test('driver_session audit uses actual native identity and selected binding metadata only', async t => {
  const f = await setup(t), a = f.actor(); await bind(f, a.a);
  assert.equal(f.events.length, 1); const event = f.events[0];
  assert.equal(event.type, 'driver_session'); assert.equal(event.runId, 'run');
  assert.deepEqual({ ...event.detail, boundAt: 0 }, { sessionId: 'root', rootSessionId: 'root', nodeId: 'node', attemptId: 'outer', inputHash: 'input', member: 'lead', role: 'reviewer', ...route, boundAt: 0 });
  assert.equal('prompt' in event.detail, false);
});
test('published analysis profile cannot acquire writes/process/control/spawn extras', async t => {
  const f = await setup(t), a = f.actor();
  for (const name of ['agent_teams_approve', 'agent_teams_create', 'subagent', 'pwsh', 'write', 'read']) assert.throws(() => bind(f, a.a, { extraDefs: [extra(name)] }), /UNAPPROVED/);
  assert.throws(() => bind(f, a.a, { profile: { ...profile, tools: ['write'] } }), /ANALYSIS_PROFILE/);
  const child = f.actor('child'); assert.throws(() => bind(f, child.a, { extraDefs: [extra('node_result')] }), /ROOT_RESULT_ONLY/);
});
test('protected backend state and source remain denied in actual scoped reads/globs/greps', async t => {
  const f = await setup(t), a = f.actor(); await bind(f, a.a);
  await assert.rejects(a.execute('read', { file_path: 'backend-state/private.txt' }), /protected/i);
  assert.deepEqual((await a.execute('glob', { pattern: '**/*' })).paths.map(p => path.basename(p)), ['public.txt']);
  assert.deepEqual((await a.execute('grep', { pattern: 'private' })).matches, []);
  assert.ok(f.reads.every(p => !p.includes('backend-state') && !p.includes('backend-source')));
});
test('failed durable audit leaves scoped guards closed even when tools were registered', async t => {
  const f = await setup(t, { audit: () => { throw new Error('AUDIT_FAILED'); } }), a = f.actor();
  await assert.rejects(bind(f, a.a), /AUDIT_FAILED/);
  assert.ok(a.defs.has('read')); await assert.rejects(a.execute('read', { file_path: 'public.txt' }), /CLOSED_OR_NOT_READY/);
});
test('close retains deny guard and global restriction on surviving actor contexts', async t => {
  const f = await setup(t), a = f.actor(); await bind(f, a.a); await f.scope.close();
  assert.equal(a.guards.length, 1); assert.deepEqual(a.restrictions, [{ allow: [] }]);
  await assert.rejects(a.execute('agent_teams_status'), /CLOSED_OR_NOT_READY/);
  await assert.rejects(f.stream({ sessionId: 'root', ...route }), /CLOSED_OR_NOT_READY/);
  assert.deepEqual(await f.stream({ sessionId: 'unrelated', provider: 'other', model: 'other' }), [{ type: 'finish' }]);
});
test('final actual llm/stream gate rejects provider/model/effort drift without calling adapter', async t => {
  const f = await setup(t), a = f.actor(); await bind(f, a.a); let entered = 0;
  const native = async function* () { entered++; yield { type: 'finish' }; };
  for (const change of [{ provider: 'other' }, { model: 'other' }, { reasoningEffort: 'high' }, { reasoningEffort: undefined }]) await assert.rejects(f.stream({ sessionId: a.a.id, ...route, ...change }, native), /ROUTE_DRIFT/);
  assert.equal(entered, 0); await f.stream({ sessionId: a.a.id, ...route }, native); assert.equal(entered, 1);
});
test('captured current pre-step route drift is denied, not excused by resetting future model selector', async t => {
  const f = await setup(t), a = f.actor(); await bind(f, a.a); const hook = a.listeners.get('agent/pre-step')[0]; let entered = 0;
  await assert.rejects(hook({ agent: a.a, modelSelection: { ...route, model: 'changed' } }, async () => { entered++; return { kind: 'accept' }; }), /ROUTE_DRIFT/);
  assert.equal(entered, 0); assert.deepEqual(f.selections.at(-1), route);
});
test('pre-step rechecks live authority after awaited downstream hook', async t => {
  const f = await setup(t), a = f.actor(); await bind(f, a.a); const hook = a.listeners.get('agent/pre-step')[0];
  await assert.rejects(hook({ agent: a.a, modelSelection: route }, async () => { f.setActive(false); return { kind: 'accept' }; }), /LEASE_CLOSED/);
});
test('lazy native stream refences authority at first actual consumption', async t => {
  const f = await setup(t), a = f.actor(); await bind(f, a.a); let entered = 0;
  const iterable = f.hooks.get('llm/stream')[0]({ sessionId: a.a.id, ...route }, async function* () { entered++; yield { type: 'finish' }; });
  f.setActive(false); await assert.rejects(async () => { for await (const _chunk of iterable) {} }, /LEASE_CLOSED/); assert.equal(entered, 0);
});
test('cold actual object rebind keeps same identity/profile and old object cannot borrow new actor tools', async t => {
  const f = await setup(t), old = f.actor(); await bind(f, old.a);
  const next = f.actor(); await bind(f, next.a);
  await assert.rejects(old.execute('read', { file_path: 'public.txt' }), /ACTOR_DENIED/);
  assert.equal((await next.execute('read', { file_path: 'public.txt' })).content, '1: ordinary source');
  await assert.rejects(next.execute('read', { file_path: 'public.txt' }, old.a), /ACTOR_DENIED/);
  assert.equal(f.events.length, 2);
});
test('parent guard routes owned child execution by exact child policy rather than blocking or widening it', async t => {
  const f = await setup(t), parent = f.actor(); await bind(f, parent.a);
  const child = f.actor('child'); await bind(f, child.a, { member: 'reviewer', profile: { ...profile, tools: ['read'] } });
  assert.equal(parent.guards[0]({ agent: child.a, name: 'read' }), undefined);
  assert.match(parent.guards[0]({ agent: child.a, name: 'glob' }), /TOOL_DENIED/);
  assert.match(parent.guards[0]({ agent: { id: 'child' }, name: 'read' }), /ACTOR_DENIED/);
});
test('configured output token cap denies missing invalid or excessive actual native request caps', async t => {
  const f = await setup(t, { outputTokenCap: 1024 }), a = f.actor(); await bind(f, a.a); let native = 0;
  const adapter = async function* () { native++; yield { type: 'finish' }; };
  for (const maxTokens of [undefined, 0, -1, 1.5, 1025, '1024', NaN, Infinity]) await assert.rejects(f.stream(Object.freeze({ sessionId: a.a.id, ...route, maxTokens }), adapter), /OUTPUT_TOKEN_CAP/);
  assert.equal(native, 0);
  await f.stream(Object.freeze({ sessionId: a.a.id, ...route, maxTokens: 1024 }), adapter); assert.equal(native, 1);
});
test('sampling middleware clones frozen config and preserves exact route effort and other controls on every request', async t => {
  const f = await setup(t, { outputTokenCap: 1024 }), a = f.actor(); await bind(f, a.a);
  const hook = a.listeners.get('agent/request')?.[0]; assert.equal(typeof hook, 'function');
  for (const maxTokens of [undefined, 8192, 512]) {
    const cfg = Object.freeze({ ...route, ...(maxTokens === undefined ? {} : { maxTokens }), temperature: 0.2, stop: Object.freeze(['stop']) });
    const next = await hook({ agent: a.a }, async () => cfg);
    assert.notEqual(next, cfg); assert.deepEqual(next, { ...cfg, maxTokens: maxTokens === 512 ? 512 : 1024 });
    assert.equal(cfg.maxTokens, maxTokens);
    await f.stream(Object.freeze({ ...next, sessionId: a.a.id }));
  }
  await assert.rejects(hook({ agent: a.a }, async () => ({ ...route, model: 'wrong', maxTokens: 8192 })), /ROUTE_DRIFT/);
  await assert.rejects(hook({ agent: a.a }, async () => ({ ...route, reasoningEffort: 'high', maxTokens: 8192 })), /ROUTE_DRIFT/);
});
test('sampling middleware leaves foreign actor config untouched', async t => {
  const f = await setup(t, { outputTokenCap: 1024 }), a = f.actor(); await bind(f, a.a);
  const hook = a.listeners.get('agent/request')?.[0]; assert.equal(typeof hook, 'function');
  const cfg = Object.freeze({ provider: 'foreign', model: 'foreign', maxTokens: 9000 }), checks = f.activeChecks;
  assert.equal(await hook({ agent: { id: 'foreign' } }, async () => cfg), cfg); assert.equal(f.activeChecks, checks);
});
test('sampling middleware refences revoke after awaited config before any native stream', async t => {
  const f = await setup(t, { outputTokenCap: 1024 }), a = f.actor(); await bind(f, a.a);
  const hook = a.listeners.get('agent/request')?.[0]; assert.equal(typeof hook, 'function'); let native = 0;
  await assert.rejects(async () => {
    const cfg = await hook({ agent: a.a }, async () => { f.setActive(false); return Object.freeze({ ...route, maxTokens: 9000 }); });
    await f.stream({ ...cfg, sessionId: a.a.id }, async function* () { native++; yield { type: 'finish' }; });
  }, /LEASE_CLOSED/);
  assert.equal(native, 0);
});
test('sampling cap is reinstalled on native cold replacement and still pins a logged-header proposal', async t => {
  const f = await setup(t, { outputTokenCap: 2048 }), old = f.actor(); await bind(f, old.a);
  const first = old.listeners.get('agent/request')?.[0]; assert.equal(typeof first, 'function');
  assert.equal((await first({ agent: old.a }, async () => ({ ...route }))).maxTokens, 2048);
  const next = f.actor(); await bind(f, next.a);
  const resumed = next.listeners.get('agent/request')?.[0]; assert.equal(typeof resumed, 'function');
  assert.equal((await resumed({ agent: next.a }, async () => ({ ...route }))).maxTokens, 2048);
  assert.equal((await resumed({ agent: next.a }, async () => Object.freeze({ ...route, maxTokens: 12000 }))).maxTokens, 2048);
  await assert.rejects(first({ agent: old.a }, async () => ({ ...route })), /CLOSED_OR_NOT_READY/);
});
test('output cap configuration validates published per-request safe integer range', async t => {
  for (const outputTokenCap of [0, 255, 32769, 1.5, NaN, Infinity, '1024']) await assert.rejects(setup(t, { outputTokenCap }), /OUTPUT_TOKEN_CAP/);
});
test('close compacts all cold actor objects and projects to ID-only deny tombstones', async t => {
  const f = await setup(t, { outputTokenCap: 1024 }), old = f.actor(); await bind(f, old.a);
  for (let i = 0; i < 40; i++) { const next = f.actor(); await bind(f, next.a); }
  assert.equal(typeof f.scope.inspect, 'function');
  assert.ok(f.scope.inspect().retainedActorObjects >= 41);
  await f.scope.close();
  assert.deepEqual(f.scope.inspect(), { closed: true, actorBindings: 0, retainedActorObjects: 0, projects: 0, pendingPrepares: 0, pendingCalls: 0, actorTombstones: 1 });
  await assert.rejects(f.stream({ sessionId: 'root', ...route, maxTokens: 1024 }), /CLOSED_OR_NOT_READY/);
  assert.deepEqual(await f.stream({ sessionId: 'unrelated', provider: 'other', model: 'other' }), [{ type: 'finish' }]);
  const preStep = old.listeners.get('agent/pre-step')[0];
  await assert.rejects(preStep({ agent: old.a, modelSelection: route }, async () => ({ kind: 'accept' })), /CLOSED_OR_NOT_READY/);
  const sampling = old.listeners.get('agent/request')[0];
  await assert.rejects(sampling({ agent: old.a }, async () => route), /CLOSED_OR_NOT_READY/);
});
test('close awaits a pending Host audit before compacting and permits no late audit write', async t => {
  const entered = defer(), release = defer(); let auditFinished = false;
  const f = await setup(t, { audit: async () => { entered.resolve(); await release.promise; auditFinished = true; } }), a = f.actor();
  const binding = bind(f, a.a).then(value => ({ value }), error => ({ error })); await entered.promise;
  let closed = false; const closing = f.scope.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false, 'pending audit must outlive neither close nor compaction');
  assert.equal(f.scope.inspect().pendingPrepares, 1);
  release.resolve(); const outcome = await binding; await closing;
  assert.match(String(outcome.error), /BIND_REVOKED/); assert.equal(auditFinished, true);
  assert.equal(f.scope.inspect().retainedActorObjects, 0); assert.equal(f.scope.inspect().projects, 0);
  await assert.rejects(f.stream({ sessionId: 'root', ...route }), /CLOSED_OR_NOT_READY/);
});
test('close awaits a pending scoped read before dropping its ProjectTools and actor references', async t => {
  const f = await setup(t), a = f.actor(); await bind(f, a.a);
  const entered = defer(), release = defer(), original = f.fs.readText;
  f.fs.readText = async target => { entered.resolve(); await release.promise; return original(target); };
  const reading = a.execute('read', { file_path: 'public.txt' }); await entered.promise;
  let closed = false; const closing = f.scope.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
  assert.equal(f.scope.inspect().pendingCalls, 1);
  release.resolve(); assert.equal((await reading).content, '1: ordinary source'); await closing;
  assert.equal(f.scope.inspect().pendingCalls, 0); assert.equal(f.scope.inspect().projects, 0);
  assert.equal(a.defs.size, 0, 'tool definitions may be removed only while retained deny guard/restriction stays installed');
  assert.equal(a.guards.length, 1); assert.deepEqual(a.restrictions, [{ allow: [] }]);
  await assert.rejects(a.execute('read', { file_path: 'public.txt' }), /CLOSED_OR_NOT_READY/);
});
test('trusted pre-native budget abort rejection preserves primary failure but closes with no cleanup uncertainty', async t => {
  const noEffects = new WeakSet();
  const f = await setup(t, { isNoEffectCallError: error => noEffects.has(error) }), a = f.actor(), reason = new Error('BUDGET_BEFORE_NATIVE'), entered = defer(), release = defer(); let nativeCalls = 0;
  const nativeBody = async () => { nativeCalls++; return { accepted: true }; };
  const beforeMessage = async () => { const declined = new Error('CALL_LOCAL_PRE_NATIVE_DECLINED', { cause: reason }); noEffects.add(declined); f.controller.abort(reason); throw declined; };
  const send = { ...extra('agent_teams_send_message'), execute: async () => { entered.resolve(); await release.promise; await beforeMessage(); return nativeBody(); } };
  await bind(f, a.a, { extraDefs: [send] });
  const sending = a.execute('agent_teams_send_message').then(value => ({ value }), error => ({ error }));
  await entered.promise; release.resolve(); const outcome = await sending;
  assert.equal(outcome.error.cause, reason); assert.equal(noEffects.has(outcome.error), true); assert.equal(nativeCalls, 0);
  await assert.doesNotReject(f.scope.close());
  assert.equal(f.scope.inspect().actorBindings, 0); assert.equal(f.scope.inspect().pendingCalls, 0);
});
test('different rejected tool Error with identical abort text is not trusted cancellation identity', async t => {
  const noEffects = new WeakSet();
  const f = await setup(t, { isNoEffectCallError: error => noEffects.has(error) }), a = f.actor(), reason = new Error('SAME_ERROR_TEXT'), actual = new Error('SAME_ERROR_TEXT'); noEffects.add(reason);
  const send = { ...extra('agent_teams_send_message'), execute: async () => { f.controller.abort(reason); throw actual; } };
  await bind(f, a.a, { extraDefs: [send] });
  await assert.rejects(a.execute('agent_teams_send_message'), error => error === actual);
  await assert.rejects(f.scope.close(), /NATIVE_SCOPE_CLOSE_FAILED/);
  assert.equal(f.scope.inspect().retainedActorObjects, 0);
});
test('concurrent call-local decline wrapper cannot exempt an already entered native call sharing the abort reason', async t => {
  const noEffects = new WeakSet(), reason = new Error('SHARED_ABORT_REASON');
  const f = await setup(t, { isNoEffectCallError: error => noEffects.has(error) }), a = f.actor(), entered = defer(), releaseNative = defer(), releaseBudget = defer(); let nativeCalls = 0;
  const status = { ...extra('agent_teams_status'), execute: async () => { nativeCalls++; entered.resolve(); await releaseNative.promise; throw reason; } };
  const send = { ...extra('agent_teams_send_message'), execute: async () => { await releaseBudget.promise; const wrapper = new Error('CALL_LOCAL_DECLINED', { cause: reason }); noEffects.add(wrapper); f.controller.abort(reason); throw wrapper; } };
  await bind(f, a.a, { extraDefs: [status, send] });
  const native = a.execute('agent_teams_status').then(value => ({ value }), error => ({ error })); await entered.promise;
  const budget = a.execute('agent_teams_send_message').then(value => ({ value }), error => ({ error }));
  releaseBudget.resolve(); const declined = await budget;
  assert.equal(declined.error.cause, reason); assert.equal(noEffects.has(declined.error), true);
  releaseNative.resolve(); assert.equal((await native).error, reason); assert.equal(nativeCalls, 1);
  await assert.rejects(f.scope.close(), error => { assert.equal(error.message, 'NATIVE_SCOPE_CLOSE_FAILED'); assert.deepEqual(error.errors.map(cause => cause.message), ['SHARED_ABORT_REASON']); return true; });
});
test('uncertain native tool outcome remains cleanup failure even with exact trusted abort identity', async t => {
  const f = await setup(t, { isNoEffectCallError: () => true }), a = f.actor(), reason = new Error('NATIVE_ABORT_REASON');
  const unknown = Object.assign(new Error('NATIVE_ACK_UNKNOWN', { cause: reason }), { uncertain: true });
  const send = { ...extra('agent_teams_send_message'), execute: async () => { f.controller.abort(reason); throw unknown; } };
  await bind(f, a.a, { extraDefs: [send] });
  await assert.rejects(a.execute('agent_teams_send_message'), error => error === unknown);
  await assert.rejects(f.scope.close(), /NATIVE_SCOPE_CLOSE_FAILED/);
});
test('binding audit uncertainty remains failure even when same Error is trusted signal reason', async t => {
  const entered = defer(), release = defer(), reason = Object.assign(new Error('AUDIT_ACK_UNKNOWN'), { uncertain: true });
  const f = await setup(t, { isNoEffectCallError: () => true, audit: async () => { entered.resolve(); await release.promise; throw reason; } }), a = f.actor();
  const binding = bind(f, a.a).then(value => ({ value }), error => ({ error })); await entered.promise;
  f.controller.abort(reason); release.resolve(); const outcome = await binding; assert.equal(outcome.error, reason);
  await assert.rejects(f.scope.close(), /NATIVE_SCOPE_CLOSE_FAILED/);
  assert.equal(f.scope.inspect().retainedActorObjects, 0);
});
test('managed title is pinned through actual Session API before FS setup or durable readiness audit', async t => {
  const entered = defer(), release = defer(), calls = []; let actual;
  const f = await setup(t, { titleService: { rename(session, title) { calls.push({ session, title }); entered.resolve(); return release.promise; } } }), a = f.actor(); actual = a.a;
  let fsStarted = false; const resolve = f.fs.resolve; f.fs.resolve = (...args) => { fsStarted = true; return resolve(...args); };
  const pending = bind(f, actual); if (calls.length === 0) await pending;
  assert.equal(calls.length, 1); await entered.promise; assert.equal(calls[0].session, actual.session); assert.equal(calls[0].title, 'Team studio: lead — node');
  assert.deepEqual([...a.defs.keys()], ['read', 'glob', 'grep', 'agent_teams_status'], 'SDK snapshots schemas before its pre-step readiness hook');
  assert.equal(a.prompts[0].text, profile.prompt);
  await assert.rejects(a.execute('read', { file_path: 'public.txt' }), /NOT_READY/);
  assert.equal(fsStarted, false); assert.equal(f.events.length, 0); assert.equal(f.scope.inspect().pendingPrepares, 1);
  assert.match(a.guards[0]({ agent: actual, name: 'read' }), /NOT_READY/);
  release.resolve(); await pending; assert.equal(fsStarted, true); assert.equal(f.events.length, 1);
  const child = f.actor('child'); await bind(f, child.a, { member: 'reviewer' });
  assert.equal(calls[1].session, child.a.session); assert.equal(calls[1].title, 'Team studio: reviewer — node');
});
test('unrelated native sessions are neither renamed nor blocked by managed title pinning', async t => {
  const calls = [], f = await setup(t, { titleService: { rename(session, title) { calls.push({ session, title }); } } }), a = f.actor();
  await bind(f, a.a); f.actor('unrelated');
  assert.deepEqual(await f.stream({ sessionId: 'unrelated', provider: 'other', model: 'other' }), [{ type: 'finish' }]);
  assert.equal(calls.length, 1); assert.equal(calls[0].session, a.a.session);
});
test('title pin failure denies binding before any audit model or project IO', async t => {
  const f = await setup(t, { titleService: { rename() { throw Error('TITLE_PIN_FAILED'); } } }), a = f.actor(); let native = 0, fsStarted = false;
  const resolve = f.fs.resolve; f.fs.resolve = (...args) => { fsStarted = true; return resolve(...args); };
  await assert.rejects(bind(f, a.a), /TITLE_PIN_FAILED/);
  assert.equal(fsStarted, false); assert.equal(f.events.length, 0);
  await assert.rejects(f.stream({ sessionId: 'root', ...route }, async function* () { native++; yield { type: 'finish' }; }), /CLOSED_OR_NOT_READY/);
  assert.equal(native, 0); assert.match(a.guards[0]({ agent: a.a, name: 'read' }), /CLOSED_OR_NOT_READY/);
});
test('read refences authority after awaited metadata resolution immediately before provider content IO', async t => {
  const f = await setup(t), a = f.actor(); await bind(f, a.a); const original = f.fs.stat;
  f.fs.stat = async target => { const info = await original(target); if (path.basename(target.displayPath) === 'public.txt') f.setActive(false); return info; };
  await assert.rejects(a.execute('read', { file_path: 'public.txt' }), /LEASE_CLOSED/);
  assert.equal(f.reads.length, 0);
});
