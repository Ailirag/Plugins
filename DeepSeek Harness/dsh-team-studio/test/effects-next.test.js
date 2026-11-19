import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectTools } from '../policy-tools.js';
import { StudioStore, domainSpec, initialState } from '../store.js';
import { StudioService, basicWorkflow } from '../studio-service.js';
import { contentHash, runInputHash, validateTeamNext } from '../definitions.js';

// Native-shaped strict persistence, real bounded project I/O, and no native shell/model.
async function fixture(t, mode = 'project-edit') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'teamstudio-effects-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^teamstudio-effects-[a-zA-Z0-9]+$/);
    await rm(root, { recursive: true, force: true });
  });
  let persisted = domainSpec.global.schema.parse(initialState());
  let failWhen; const commits = []; const native = { writes: 0, spawns: 0 };
  const domain = { global: {
    get: () => structuredClone(persisted),
    set: async candidate => {
      const next = domainSpec.global.schema.parse(structuredClone(candidate));
      if (failWhen?.(next)) { failWhen = undefined; throw new Error('fixture durable write failed'); }
      persisted = structuredClone(next); commits.push(structuredClone(next));
    },
  }, table: () => { throw new Error('aggregate persistence only'); } };
  const store = new StudioStore(domain);
  const member = name => ({ name, provider: 'test', model: 'small', prompt: 'Verify concrete evidence', tools: mode === 'trusted-exec' ? ['read', 'write', 'edit', 'pwsh'] : ['read', 'write', 'edit'] });
  const team = validateTeamNext({ name: 'Effect integration', coordinator: member('lead'), roles: [member('reviewer')], policy: { mode }, limits: { maxSteps: 24, timeoutSeconds: 30, maxMessages: 10 } });
  const draft = await store.saveTeam({ expectedRevision: 0, team });
  const published = await store.publishTeam({ id: draft.id, expectedRevision: draft.revision });
  const flowDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: basicWorkflow() });
  const flow = await store.publishWorkflow({ id: flowDraft.id, expectedRevision: flowDraft.revision });
  const item = await store.saveItem({ expectedRevision: 0, item: { title: 'Effect task', description: 'Perform scoped operation', criteria: 'Provider evidence', cwd: root, teamRevisionId: published.id, workflowRevisionId: flow.id, context: { text: '', files: [] } } });
  const snapshot = { item, team: published.team, workflow: flow.workflow };
  let run = await store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: runInputHash(snapshot) });
  run = await store.updateRun(run.id, run.revision, value => { value.status = 'running'; value.nodes.work = { status: 'running', attempt: 1, attemptId: 'attempt-effect', inputHash: 'input-effect' }; });
  const binding = Object.freeze({ sessionId: 'native-effect', rootSessionId: 'native-effect', nodeId: 'work', attemptId: 'attempt-effect', inputHash: 'input-effect', member: 'lead', role: 'lead', provider: 'test', model: 'small', boundAt: 1 });
  const fs = {
    resolve: async (file, options = {}) => ({ displayPath: path.resolve(options.cwd ?? root, file) }),
    processPath: target => target.displayPath,
    stat: async target => {
      try { const info = await stat(target.displayPath); return { type: info.isDirectory() ? 'directory' : 'file', size: info.size, version: info.isFile() ? contentHash(await readFile(target.displayPath, 'utf8')) : 'dir' }; }
      catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    },
    readText: target => readFile(target.displayPath, 'utf8'),
    writeText: async (target, content, guard) => {
      native.writes++; f.beforeWrite?.();
      let prior; try { prior = await readFile(target.displayPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (guard.kind === 'createIfAbsent' && prior !== undefined || guard.kind === 'replaceIfVersion' && (prior === undefined || contentHash(prior) !== guard.version)) throw new Error('FS_STALE_VERSION');
      await writeFile(target.displayPath, content);
      return { operation: prior === undefined ? 'create' : 'update', version: contentHash(content) };
    },
  };
  const shell = {
    resolve: options => options,
    execute: async options => {
      native.spawns++; f.beforeSpawn?.(options);
      const result = f.processResult ?? { exitCode: 7, stdout: { text: 'PRIVATE_STDOUT' }, stderr: { text: 'PRIVATE_STDERR' } };
      return { result: async () => result, done: Promise.resolve(), kill() {} };
    },
  };
  const ctx = { get: name => ({ fs, shell })[name] };
  const service = new StudioService(ctx, { store, trace: null });
  await service.record({ runId: run.id, type: 'driver_session', detail: binding });
  const metadata = Object.freeze({ actorSessionId: binding.sessionId, member: binding.member, nodeId: binding.nodeId, attemptId: binding.attemptId, inputHash: binding.inputHash });
  const controller = new AbortController(); const uncertain = []; const auditCalls = [];
  const f = { root, store, service, domain, binding, metadata, native, commits, controller, uncertain, auditCalls,
    get persisted() { return structuredClone(persisted); },
    current: () => store.get('runs', run.id),
    durable: () => structuredClone(persisted.tables.runs[run.id]),
    failNext: predicate => { failWhen = predicate; },
    record: detail => service.record({ runId: run.id, type: 'driver_effect', detail: { ...detail, ...metadata } }),
  };
  f.manager = await new ProjectTools(ctx, { agent: { id: binding.sessionId }, cwd: root, member: published.team.coordinator, mode, signal: controller.signal,
    effectAudit: async detail => { auditCalls.push(structuredClone(detail)); await f.record(detail); await f.afterAudit?.(detail); },
    onUncertain: error => uncertain.push(error), approveCommand: async () => true,
  }).init();
  t.after(() => f.manager.close());
  f.process = command => f.manager.definitions().find(value => value.name === 'pwsh').execute({ command }, { agent: f.manager.agent, signal: controller.signal });
  return f;
}
const uncertainError = error => error.code === 'EXTERNAL_EFFECT_UNCERTAIN' && error.uncertain === true;
const intent = (f, id = 'manual-effect') => ({ id, ...f.metadata, kind: 'file', target: path.join(f.root, 'manual.txt'), requestHash: contentHash('request'), at: 2, status: 'pending' });
const completed = value => ({ ...value, status: 'completed', settledAt: value.at + 1, result: { operation: 'create', bytes: 4, versionHash: contentHash('version') } });

test('file intent is durable before native write and completed evidence contains hashes, not contents', async t => {
  const f = await fixture(t); const raw = 'PRIVATE_FILE_CONTENT_92';
  f.beforeWrite = () => {
    assert.equal(f.durable().effectReceipts.length, 1);
    assert.equal(f.durable().effectReceipts[0].status, 'pending');
    assert.equal(f.current().effectReceipts[0].status, 'pending');
  };
  await f.manager.write('created.txt', raw);
  assert.equal(await readFile(path.join(f.root, 'created.txt'), 'utf8'), raw);
  const [receipt] = f.durable().effectReceipts;
  assert.equal(receipt.status, 'completed'); assert.equal(receipt.result.bytes, Buffer.byteLength(raw));
  assert.equal(receipt.result.versionHash, contentHash(contentHash(raw)));
  assert.match(receipt.requestHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.fromEntries(Object.keys(f.metadata).map(key => [key, receipt[key]])), f.metadata);
  assert.deepEqual(f.auditCalls.map(value => value.status), ['pending', 'completed']);
  assert.doesNotMatch(JSON.stringify(f.persisted), /PRIVATE_FILE_CONTENT_92/);
  assert.deepEqual(f.current().events.filter(value => value.type === 'driver_effect').map(value => value.detail), [{ id: receipt.id, status: 'pending' }, { id: receipt.id, status: 'completed' }]);
  assert.equal(f.native.writes, 1); assert.equal(f.uncertain.length, 0);
});

test('pending persistence failure prevents all native effects and reports uncertainty', async t => {
  const f = await fixture(t);
  f.failNext(next => Object.values(next.tables.runs).some(run => run.effectReceipts?.some(value => value.status === 'pending')));
  await assert.rejects(f.manager.write('never-created.txt', 'private'), uncertainError);
  await assert.rejects(readFile(path.join(f.root, 'never-created.txt')), { code: 'ENOENT' });
  assert.equal(f.native.writes, 0); assert.equal(f.native.spawns, 0);
  assert.deepEqual(f.durable().effectReceipts ?? [], []); assert.equal(f.uncertain.length, 1);
});

test('lost completion persistence leaves durable pending after one native write, never resends or invents settlement', async t => {
  const f = await fixture(t);
  f.failNext(next => Object.values(next.tables.runs).some(run => run.effectReceipts?.some(value => value.status === 'completed')));
  await assert.rejects(f.manager.write('written-once.txt', 'PRIVATE_ONCE'), uncertainError);
  await f.manager.close();
  assert.equal(await readFile(path.join(f.root, 'written-once.txt'), 'utf8'), 'PRIVATE_ONCE');
  assert.equal(f.native.writes, 1); assert.equal(f.uncertain.length, 1);
  assert.deepEqual(f.auditCalls.map(value => value.status), ['pending', 'completed']);
  assert.equal(f.durable().effectReceipts[0].status, 'pending');
  assert.equal(new StudioStore(f.domain).get('runs', f.current().id).effectReceipts[0].status, 'pending');
});

test('close/drain and abort between durable intent and native I/O fence new effects', async t => {
  for (const boundary of ['close', 'abort']) await t.test(boundary, async t => {
    const f = await fixture(t); let drain;
    f.afterAudit = async detail => {
      if (detail.status !== 'pending') return;
      assert.equal(f.durable().effectReceipts[0].status, 'pending');
      if (boundary === 'close') drain = f.manager.close(); else f.controller.abort(new Error('fixture abort'));
    };
    await assert.rejects(f.manager.write('fenced.txt', 'must not write'), uncertainError);
    await drain;
    assert.equal(f.native.writes, 0); assert.equal(f.native.spawns, 0);
    assert.equal(f.durable().effectReceipts[0].status, 'unknown');
    await assert.rejects(readFile(path.join(f.root, 'fenced.txt')), { code: 'ENOENT' });
  });
});

test('approved fake process: nonzero exit is provider-completed, interruption unknown, and no raw script/output is persisted', async t => {
  const f = await fixture(t, 'trusted-exec');
  const script = 'PRIVATE_SCRIPT_DO_NOT_EXECUTE';
  f.beforeSpawn = options => {
    assert.equal(options.command, script); assert.equal(options.onExpiry, 'kill');
    assert.equal(f.durable().effectReceipts.at(-1).status, 'pending');
  };
  const result = await f.process(script);
  assert.equal(result.exitCode, 7); assert.equal(result.stdout, 'PRIVATE_STDOUT');
  const receipt = f.durable().effectReceipts[0];
  assert.equal(receipt.status, 'completed'); assert.equal(receipt.result.exitCode, 7);
  assert.equal(receipt.result.stdoutHash, contentHash('PRIVATE_STDOUT'));
  assert.equal(receipt.result.stderrHash, contentHash('PRIVATE_STDERR'));
  assert.equal(f.current().status, 'running'); // Completion is not test/run success.
  for (const flag of ['timedOut', 'aborted']) {
    f.processResult = { exitCode: 1, [flag]: true, stdout: { text: 'PRIVATE_STDOUT' }, stderr: { text: 'PRIVATE_STDERR' } };
    await assert.rejects(f.process(script), uncertainError);
    assert.equal(f.durable().effectReceipts.at(-1).status, 'unknown');
    assert.equal(f.durable().effectReceipts.at(-1).result, undefined);
  }
  const spawns = f.native.spawns;
  f.failNext(next => Object.values(next.tables.runs).some(run => run.effectReceipts?.at(-1)?.status === 'pending'));
  await assert.rejects(f.process(script), uncertainError);
  assert.equal(f.native.spawns, spawns);
  assert.doesNotMatch(JSON.stringify(f.persisted), /PRIVATE_SCRIPT|PRIVATE_STDOUT|PRIVATE_STDERR/);
});

test('strict store preserves effect identity, prefix and settled outcomes across event pruning and reload', async t => {
  const f = await fixture(t); const first = intent(f); const second = intent(f, 'second-effect');
  await f.record(first); await f.record(second);
  const mutate = fn => { const run = f.current(); return f.store.updateRun(run.id, run.revision, fn); };
  await assert.rejects(mutate(run => { run.effectReceipts = [second, first]; }), /EFFECT_IDENTITY_IMMUTABLE/);
  await assert.rejects(mutate(run => { run.effectReceipts = [first]; }), /EFFECT_HISTORY_IMMUTABLE/);
  for (const [key, value] of Object.entries({ target: 'rewritten-target', requestHash: contentHash('other'), at: 999 })) {
    await assert.rejects(f.record({ ...first, [key]: value }), /EFFECT_IDENTITY_IMMUTABLE/);
  }
  await assert.rejects(f.service.record({ runId: f.current().id, type: 'driver_effect', detail: { ...first, actorSessionId: 'unbound-actor' } }), /effect receipt binding/);
  await f.record(completed(first));
  await assert.rejects(f.record(first), /EFFECT_SETTLEMENT_IMMUTABLE/);
  await assert.rejects(f.record({ ...completed(first), result: { ...completed(first).result, bytes: 99 } }), /EFFECT_SETTLEMENT_IMMUTABLE/);
  const unknown = { ...second, status: 'unknown', settledAt: 3, error: 'Provider outcome unconfirmed' };
  await f.record(unknown);
  await assert.rejects(f.record(completed(second)), /EFFECT_SETTLEMENT_IMMUTABLE/);
  await mutate(run => { run.events = []; });
  const restored = new StudioStore(f.domain).get('runs', f.current().id);
  assert.deepEqual(restored.effectReceipts, [completed(first), unknown]); assert.deepEqual(restored.events, []);
});

test('legacy optional journal, stale intents, bounded receipts and unload settlement use strict public audit APIs', async t => {
  const f = await fixture(t);
  assert.equal(f.current().effectReceipts, undefined);
  assert.equal(new StudioStore(f.domain).get('runs', f.current().id).effectReceipts, undefined);
  const first = intent(f); await f.record(first);
  const run = f.current();
  await f.store.updateRun(run.id, run.revision, value => { value.nodes.work.status = 'succeeded'; });
  await assert.rejects(f.record(intent(f, 'stale-effect')), /EFFECT_INTENT_BINDING_STALE/);
  f.service.closed = true;
  await assert.rejects(f.record(intent(f, 'unload-effect')), /audit unavailable/);
  await f.record(completed(first)); // Existing intent may drain after shutdown/staleness.
  assert.equal(f.durable().effectReceipts[0].status, 'completed');
  f.service.closed = false;
  const current = f.current();
  await assert.rejects(f.store.updateRun(current.id, current.revision, value => {
    value.effectReceipts = Array.from({ length: 257 }, (_, index) => intent(f, `cap-${index}`));
  }), /256/);
  assert.equal(f.current().effectReceipts.length, 1);
});
