import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { contentHash } from '../definitions.js';
import { exportOpenSpec, exportWorkflowOpenSpec } from '../artifacts.js';

const copy = value => JSON.parse(JSON.stringify(value));
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'teamstudio-openspec-workflow-'));
  t.after(async () => { assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^teamstudio-openspec-workflow-/); await rm(root, { recursive: true, force: true }); });
  const controller = new AbortController();
  const nodes = [{ id: 'start', type: 'start', config: {} }, { id: 'plan', type: 'role', config: { role: 'lead', readOnly: true } }, ...['spec', 'design', 'tasks'].map(type => ({ id: `publish-${type}`, type: 'artifact', config: { artifactType: type, title: `Publish ${type}`, openspec: true } })), { id: 'end', type: 'end', config: {} }];
  const run = { id: 'run-workflow', createdAt: 1, status: 'running', inputHash: 'run-baseline', snapshot: { team: { policy: { mode: options.mode ?? 'project-edit' } }, item: { title: 'A project change', description: 'Publish the approved planning documents', criteria: 'Versioned docs, no silent overwrite', cwd: root }, workflow: { nodes, edges: [{ source: 'start', target: 'plan' }, ...['spec', 'design', 'tasks'].flatMap(type => [{ source: 'plan', target: `publish-${type}` }, { source: `publish-${type}`, target: 'end' }])] } }, nodes: { plan: { status: 'succeeded', attemptId: 'attempt-plan', inputHash: 'input-plan' }, ...Object.fromEntries(['spec', 'design', 'tasks'].map(type => [`publish-${type}`, { status: 'running', attemptId: `attempt-${type}`, inputHash: `input-${type}` }])) } };
  const artifacts = new Map(['spec', 'design', 'tasks'].map(type => {
    const content = type === 'spec' ? '## ADDED Requirements\n\n### Requirement: Correct publication\nThe system SHALL publish exact versions.\n' : type === 'design' ? '# Design\n\nUse an immutable artifact and guarded publication.\n' : '# Tasks\n\n- [ ] Review the exported change\n';
    const record = { id: `artifact-${type}`, revision: 1, runId: run.id, nodeId: 'plan', attemptId: 'attempt-plan', inputHash: 'input-plan', type, title: `Planning ${type}`, content, contentHash: contentHash(content), author: 'planner', createdAt: 1, accepted: false };
    return [record.id, record];
  }));
  const calls = { writes: [], resolves: 0, puts: 0 };
  const store = {
    get(table, id) { assert.equal(table, 'runs'); assert.equal(id, run.id); return copy(run); },
    getArtifact(id) { if (!artifacts.has(id)) throw new Error(`Artifact not found: ${id}`); return copy(artifacts.get(id)); },
    listArtifacts(id) { assert.equal(id, run.id); return [...artifacts.values()].map(copy); },
    async putArtifact(value) {
      calls.puts++; const current = run.nodes[value.nodeId];
      assert.equal(current.attemptId, value.attemptId); assert.equal(current.inputHash, value.inputHash);
      const result = { ...value, contentHash: contentHash(value.content) };
      const previous = artifacts.get(result.id);
      if (previous) assert.deepEqual(previous, result); else artifacts.set(result.id, copy(result));
      return copy(result);
    },
  };
  const fs = {
    async resolve(file, config = {}) { calls.resolves++; config.signal?.throwIfAborted(); return { displayPath: path.resolve(config.cwd ?? root, file) }; },
    processPath: target => target.displayPath,
    async stat(target, signal) {
      signal?.throwIfAborted();
      try { const info = await stat(target.displayPath); return { type: info.isDirectory() ? 'directory' : 'file', size: info.size, version: info.isFile() ? contentHash(await readFile(target.displayPath, 'utf8')) : 'directory' }; }
      catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    },
    async readText(target, signal) { signal?.throwIfAborted(); return readFile(target.displayPath, 'utf8'); },
    async writeText(target, content, guard, signal) {
      signal?.throwIfAborted(); assert.equal(guard.kind, 'createIfAbsent');
      await mkdir(path.dirname(target.displayPath), { recursive: true });
      await writeFile(target.displayPath, content, { flag: 'wx' });
      calls.writes.push(target.displayPath);
      await options.afterWrite?.({ file: target.displayPath, content, calls, run, controller, artifacts });
      return { operation: 'create', version: contentHash(content) };
    },
  };
  const ctx = { get: name => name === 'fs' ? fs : undefined, fs };
  function request(type = 'spec') { const node = run.snapshot.workflow.nodes.find(node => node.id === `publish-${type}`); const state = run.nodes[node.id]; return { run: copy(run), node: copy(node), attemptId: state.attemptId, inputHash: state.inputHash, inputs: {}, signal: controller.signal }; }
  return { root, run, artifacts, calls, store, fs, ctx, controller, request };
}

test('workflow publication requires actual project permission and a declared artifact flag', async t => {
  const f = await fixture(t, { mode: 'analysis' }); const forged = f.request(); forged.run.snapshot.team.policy.mode = 'project-edit';
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, forged), /analysis is denied/);
  f.run.snapshot.team.policy.mode = 'project-edit';
  f.run.snapshot.workflow.nodes.find(node => node.id === 'publish-spec').config.openspec = false;
  const request = f.request(); request.node.config.openspec = true;
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, request), /explicitly declared/);
  assert.equal(f.calls.writes.length, 0); assert.equal(f.calls.puts, 0);
});

test('stale, missing and ambiguous upstream artifacts are never implicitly selected as latest', async t => {
  const f = await fixture(t);
  f.run.nodes.plan.attemptId = 'replacement-plan';
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, f.request()), /stale/);
  f.run.nodes.plan.attemptId = 'attempt-plan';
  const another = { ...f.artifacts.get('artifact-spec'), id: 'artifact-another-spec', content: '# Another specification', createdAt: 1000 }; another.contentHash = contentHash(another.content); f.artifacts.set(another.id, another);
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, f.request()), /Ambiguous/);
  f.artifacts.delete('artifact-spec'); f.artifacts.delete(another.id);
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, f.request()), /No current upstream/);
  assert.equal(f.calls.writes.length, 0);
});

test('publisher denies stale consumer binding and a source with corrupt text hash', async t => {
  const f = await fixture(t); const request = f.request(); request.attemptId = 'old-publisher';
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, request), /publisher attempt\/input is stale/);
  f.artifacts.get('artifact-spec').content += '\nOut-of-band mutation';
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, f.request()), /stale/);
  assert.equal(f.calls.writes.length, 0);
});

test('spec, design and tasks share a stable change and return hashes of actual text including provenance', async t => {
  const f = await fixture(t); const first = await exportWorkflowOpenSpec(f.ctx, f.store, f.request());
  assert.equal(first.output.changeId, `team-${f.run.id}`);
  assert.equal(first.output.artifactId, 'artifact-spec');
  assert.match(first.output.validation, /CLI validation was not run/);
  for (const file of first.output.files) assert.equal(file.contentHash, contentHash(await readFile(file.path, 'utf8')));
  const specification = first.output.files.find(file => file.path.endsWith('spec.md'));
  assert.notEqual(specification.contentHash, f.artifacts.get('artifact-spec').contentHash);
  assert.match(await readFile(specification.path, 'utf8'), /Team studio artifact artifact-spec/);
  const repeat = await exportWorkflowOpenSpec(f.ctx, f.store, f.request());
  assert.equal(repeat.output.files.some(file => file.created), false);
  for (const type of ['design', 'tasks']) {
    const exported = await exportWorkflowOpenSpec(f.ctx, f.store, f.request(type));
    assert.equal(exported.output.changeId, first.output.changeId);
    assert.equal(exported.output.files.filter(file => file.created).length, 1);
    for (const file of exported.output.files) assert.equal(file.contentHash, contentHash(await readFile(file.path, 'utf8')));
  }
  assert.equal(f.calls.writes.length, 4); assert.equal(f.calls.puts, 0);
});

test('explicit configured content creates one deterministic exact-attempt artifact and is idempotent', async t => {
  const f = await fixture(t); const declaration = f.run.snapshot.workflow.nodes.find(node => node.id === 'publish-spec');
  declaration.config.content = '## ADDED Requirements\n\n### Requirement: Explicit definition\nThe change SHALL use this configured text.';
  const first = await exportWorkflowOpenSpec(f.ctx, f.store, f.request());
  assert.equal(first.output.artifactId, 'openspec-attempt-spec'); assert.equal(f.calls.puts, 1);
  const stored = f.artifacts.get(first.output.artifactId); assert.equal(stored.nodeId, declaration.id); assert.equal(stored.attemptId, 'attempt-spec'); assert.equal(stored.inputHash, 'input-spec');
  const second = await exportWorkflowOpenSpec(f.ctx, f.store, f.request());
  assert.equal(second.output.artifactId, first.output.artifactId); assert.equal(second.output.files.some(file => file.created), false); assert.equal(f.calls.puts, 1);
});

test('cancellation before publication produces no files or explicit-content DB artifact', async t => {
  const f = await fixture(t); f.run.snapshot.workflow.nodes.find(node => node.id === 'publish-spec').config.content = 'Explicit text';
  f.controller.abort(new Error('Cancelled before start'));
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, f.request()), /Cancelled before start/);
  assert.equal(f.calls.writes.length, 0); assert.equal(f.calls.puts, 0); assert.equal(f.calls.resolves, 0);
});

test('public JSON cannot inject an export AbortSignal', async t => {
  const f = await fixture(t);
  await assert.rejects(exportOpenSpec(f.ctx, f.store, { id: 'artifact-spec', signal: { aborted: false } }), /internal execution context/);
  assert.equal(f.calls.writes.length, 0);
});

test('cancellation after a partial file publication reports uncertain paths, never writes later files or rolls back', async t => {
  const f = await fixture(t, { afterWrite: ({ calls, controller }) => { if (calls.writes.length === 1) controller.abort(new Error('Stop after proposal')); } });
  const failure = await exportWorkflowOpenSpec(f.ctx, f.store, f.request()).then(() => null, error => error);
  assert.equal(failure.uncertain, true); assert.match(failure.message, /UNCERTAIN_EFFECT/);
  assert.deepEqual(failure.paths, f.calls.writes); assert.equal(f.calls.writes.length, 1);
  assert.match(await readFile(f.calls.writes[0], 'utf8'), /# A project change/);
  await assert.rejects(stat(path.join(f.root, 'openspec', 'changes', `team-${f.run.id}`, 'specs', 'artifact-spec', 'spec.md')), { code: 'ENOENT' });
});

test('source or consumer invalidation after the first file prevents every later effect', async t => {
  const f = await fixture(t, { afterWrite: ({ calls, run }) => { if (calls.writes.length === 1) run.nodes.plan.attemptId = 'superseded'; } });
  const failure = await exportWorkflowOpenSpec(f.ctx, f.store, f.request()).then(() => null, error => error);
  assert.equal(failure.uncertain, true); assert.match(failure.message, /stale or unsuccessful/); assert.equal(f.calls.writes.length, 1);
});

test('post-write external mutation is uncertain and is not accepted as a receipt for the planned document', async t => {
  const f = await fixture(t, { afterWrite: async ({ file }) => { await writeFile(file, 'Foreign writer replaced the document'); } });
  const failure = await exportWorkflowOpenSpec(f.ctx, f.store, f.request()).then(() => null, error => error);
  assert.equal(failure.uncertain, true); assert.match(failure.message, /changed before verification/);
  assert.equal(failure.files[0].contentHash, contentHash('Foreign writer replaced the document')); assert.equal(f.calls.writes.length, 1);
});

test('no-clobber preflight and provenance-inclusive size checks produce no partial new files', async t => {
  const f = await fixture(t);
  const destination = path.join(f.root, 'openspec', 'changes', `team-${f.run.id}`, 'design.md'); await mkdir(path.dirname(destination), { recursive: true }); await writeFile(destination, 'Existing owner design');
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, f.request('design')), /export conflict/);
  await assert.rejects(stat(path.join(path.dirname(destination), 'proposal.md')), { code: 'ENOENT' });
  assert.equal(f.calls.writes.length, 0);
  const oversized = f.artifacts.get('artifact-spec'); oversized.content = 'x'.repeat(100000); oversized.contentHash = contentHash(oversized.content);
  await assert.rejects(exportWorkflowOpenSpec(f.ctx, f.store, f.request()), /including provenance/); assert.equal(f.calls.writes.length, 0);
});
