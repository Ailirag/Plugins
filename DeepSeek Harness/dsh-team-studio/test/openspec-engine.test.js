import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, readFile, writeFile, stat, readdir, realpath, rm } from 'node:fs/promises';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { WorkflowEngine } from '../engine.js';
import { contentHash, runInputHash } from '../definitions.js';

const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('OpenSpec integration timed out')), 3000); })]); }
  finally { clearTimeout(timer); }
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'teamstudio-openspec-engine-'));
  const firstWrite = deferred(), release = deferred();
  let service;
  // Release a blocked native callback before closing/draining the engine, even
  // when an assertion fails. Never delete anything outside this unique tmp root.
  t.after(async () => {
    release.resolve();
    try { await service?.close(); }
    finally {
      assert.equal(path.dirname(root), os.tmpdir());
      assert.match(path.basename(root), /^teamstudio-openspec-engine-/);
      await rm(root, { recursive: true, force: true });
    }
  });
  const scoped = file => {
    const resolved = path.resolve(file), relative = path.relative(root, resolved);
    assert.ok(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), 'fixture FS must remain in its tmp project');
    return resolved;
  };
  const writes = [], requests = [], failures = [];
  const fs = {
    async resolve(file, options = {}) {
      options.signal?.throwIfAborted();
      // Resolution is metadata, not project read authority. The real mounted FS
      // can canonicalize trusted protection roots outside the project during
      // ProjectTools.init(); all content/stat/write IO below stays tmp-scoped.
      const candidate = path.resolve(options.cwd ?? root, file);
      try { return { displayPath: await realpath(candidate) }; }
      catch (error) { if (error.code === 'ENOENT') return { displayPath: candidate }; throw error; }
    },
    processPath: target => path.resolve(target.displayPath),
    async stat(target, signal) {
      signal?.throwIfAborted();
      const file = scoped(target.displayPath);
      try {
        const info = await stat(file);
        return { type: info.isDirectory() ? 'directory' : 'file', size: info.size, version: info.isFile() ? contentHash(await readFile(file, 'utf8')) : 'directory' };
      } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    },
    async readText(target, signal) { signal?.throwIfAborted(); return readFile(scoped(target.displayPath), 'utf8'); },
    async writeText(target, content, guard, signal) {
      signal.throwIfAborted();
      assert.equal(guard.kind, 'createIfAbsent');
      const file = scoped(target.displayPath);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content, { flag: 'wx' });
      writes.push(file);
      if (writes.length === 1) {
        // The real first write is durable, but publication has not returned.
        // Pause/stop must fence this callback and abort its actual export signal.
        signal.addEventListener('abort', release.resolve, { once: true });
        try {
          firstWrite.resolve();
          if (signal.aborted) release.resolve();
          await release.promise;
        } finally { signal.removeEventListener('abort', release.resolve); }
      }
      return { operation: 'create', version: contentHash(content) };
    },
  };
  let persisted = initialState();
  const store = new StudioStore({ global: { get: () => structuredClone(persisted), set: async value => { persisted = structuredClone(value); } } });
  const ctx = { fs, get: name => name === 'fs' ? fs : undefined, logger: { error() {}, warn() {} } };
  service = new StudioService(ctx, { store, trace: null });
  assert.ok(service.engine instanceof WorkflowEngine);
  // Observe, but do not replace, StudioService's real artifact dispatch to
  // exportWorkflowOpenSpec. No driver/model execution is needed for this graph.
  const execute = service.executeNode.bind(service);
  service.executeNode = async request => {
    requests.push(request);
    try { return await execute(request); }
    catch (error) { failures.push(error); throw error; }
  };
  const teamDraft = await store.saveTeam({ expectedRevision: 0, team: {
    name: 'OpenSpec integration', coordinator: { name: 'lead', provider: 'unused', model: 'unused', prompt: 'Unused', tools: [] }, roles: [{ name: 'reviewer', provider: 'unused', model: 'unused', prompt: 'Unused', tools: [] }],
    policy: { mode: 'project-edit' }, limits: { maxSteps: 20, maxParallel: 1, maxAttempts: 3, timeoutSeconds: 30, maxMessages: 10, maxTokens: 2048 },
  } });
  const team = await store.publishTeam({ id: teamDraft.id, expectedRevision: teamDraft.revision });
  const node = (id, type, config = {}) => ({ id, type, label: id, x: 0, y: 0, config });
  const nodes = [node('start', 'start'), node('publish', 'artifact', { artifactType: 'design', title: 'Approved design', content: '# Design\n\nPublish only with reconciliation after interruption.', openspec: true }), node('later', 'artifact', { artifactType: 'tasks', title: 'Later tasks', content: '- [ ] Must not publish', openspec: true }), node('end', 'end')];
  const edges = nodes.slice(1).map((current, index) => ({ id: `edge-${index}`, source: nodes[index].id, target: current.id }));
  const flowDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: { name: 'Publication regression', nodes, edges } });
  const flow = await store.publishWorkflow({ id: flowDraft.id, expectedRevision: flowDraft.revision });
  const item = await store.saveItem({ expectedRevision: 0, item: { title: 'Interrupted publication', description: 'Publish an approved design', criteria: 'No silent replay', cwd: root, teamRevisionId: team.id, workflowRevisionId: flow.id, context: { text: '', files: [] } } });
  const snapshot = { team: team.team, workflow: flow.workflow, item };
  const run = await store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: runInputHash(snapshot) });
  return { root, firstWrite, writes, requests, failures, store, service, run };
}

for (const operation of ['pause', 'stop']) test(`real OpenSpec ${operation} after first project write requires reconciliation without replay`, { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await f.service.engine.start(f.run.id);
  await bounded(f.firstWrite.promise);
  assert.equal(f.writes.length, 1);
  const request = f.requests[0];
  assert.equal(request.node.id, 'publish');
  assert.equal(request.signal.aborted, false);
  const interrupted = await bounded(f.service.operate(`${operation}_run`, { id: f.run.id }, 'user'));
  assert.equal(interrupted.status, 'recovery_required');
  assert.equal(interrupted.nodes.publish.status, 'cancelled');
  // UNKNOWN is the engine's durable UNCERTAIN_EFFECT marker, not merely an
  // adapter exception that can be lost when pause/stop fences a late callback.
  assert.match(interrupted.nodes.publish.error, /^UNCERTAIN_EFFECT:/);
  assert.equal(interrupted.nodes.publish.output, undefined);
  assert.equal(request.signal.aborted, true);
  assert.equal(f.service.engine.activeCount, 0);
  assert.equal(f.failures.length, 1);
  assert.equal(f.failures[0].uncertain, true);
  assert.match(f.failures[0].message, /^UNCERTAIN_EFFECT:/);
  assert.deepEqual(f.failures[0].paths, f.writes);
  assert.equal(f.failures[0].cause, request.signal.reason);
  const beforeResume = f.store.get('runs', f.run.id);
  await assert.rejects(f.service.operate('resume_run', { id: f.run.id }, 'user'), /Host must reconcile/);
  assert.deepEqual(f.store.get('runs', f.run.id), beforeResume);
  assert.equal(f.requests.length, 1, 'neither retry nor downstream publisher may execute');
  assert.equal(interrupted.nodes.publish.attempt, 1);
  assert.equal(interrupted.nodes.later.status, 'pending');
  assert.equal(interrupted.nodes.end.status, 'pending');
  assert.equal(f.writes.length, 1);
  const directory = path.join(f.root, 'openspec', 'changes', `team-${f.run.id}`);
  assert.deepEqual(await readdir(directory), ['proposal.md'], 'no selected document or downstream files');
  assert.equal(f.writes[0], path.join(directory, 'proposal.md'));
  assert.match(await readFile(f.writes[0], 'utf8'), /^# Interrupted publication\n/);
  const artifacts = f.store.listArtifacts(f.run.id);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].attemptId, request.attemptId);
  assert.equal(artifacts[0].inputHash, request.inputHash);
  assert.equal(artifacts[0].accepted, false);
});
