import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, stat, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { exportOpenSpec, readAllowedArtifact } from '../artifacts.js';
import { contentHash } from '../definitions.js';

function records() {
  const workflow = { nodes: [{ id: 'start', type: 'start' }, { id: 'spec', type: 'artifact' }, { id: 'review', type: 'role' }, { id: 'end', type: 'end' }], edges: [{ source: 'start', target: 'spec' }, { source: 'spec', target: 'review' }, { source: 'review', target: 'end' }] };
  const run = { id: 'run-root', status: 'running', inputHash: 'root-baseline', snapshot: { workflow, item: { title: 'A change', description: 'Improve behaviour', criteria: 'Concrete scenarios', cwd: '' } }, nodes: { spec: { status: 'succeeded', attemptId: 'a-spec', inputHash: 'h-spec' }, review: { status: 'running', attemptId: 'a-review', inputHash: 'h-review' } } };
  const spec = { id: 'artifact-spec', runId: run.id, nodeId: 'spec', attemptId: 'a-spec', inputHash: 'h-spec', type: 'spec', title: 'Requirements', content: '## ADDED Requirements\n\n### Requirement: Safe retry\nThe system SHALL not duplicate effects.', contentHash: '' }; spec.contentHash = contentHash(spec.content);
  const artifacts = new Map([[spec.id, spec]]); const runs = new Map([[run.id, run]]);
  return { run, spec, artifacts, runs, store: { get: (_table, id) => { if (!runs.has(id)) throw new Error('not found'); return runs.get(id); }, getArtifact: id => { if (!artifacts.has(id)) throw new Error('not found'); return artifacts.get(id); } } };
}
test('artifact reader requires current consumer and actual upstream source attempt/input', () => {
  const f = records(); const request = { id: f.spec.id, runId: f.run.id, nodeId: 'review', attemptId: 'a-review' };
  assert.equal(readAllowedArtifact(f.store, request).id, f.spec.id);
  assert.throws(() => readAllowedArtifact(f.store, { ...request, attemptId: 'old' }), /stale/);
  f.run.nodes.spec.attemptId = 'new-spec'; assert.throws(() => readAllowedArtifact(f.store, request), /stale/);
});
test('completed subworkflow hands off artifacts only through durable exact parent lineage', () => {
  const f = records(); f.run.snapshot.workflow.nodes.find(node => node.id === 'spec').type = 'subflow';
  f.run.nodes.spec.output = { childRunId: 'run-child' };
  const child = { id: 'run-child', status: 'succeeded', lineage: { parentRunId: f.run.id, parentNodeId: 'spec', parentAttemptId: 'a-spec', parentInputHash: 'h-spec', rootRunId: f.run.id, depth: 1 }, snapshot: { workflow: { nodes: [{ id: 'produce', type: 'artifact' }, { id: 'end', type: 'end' }], edges: [{ source: 'produce', target: 'end' }] } }, nodes: { produce: { status: 'succeeded', attemptId: 'a-child', inputHash: 'h-child' }, end: { status: 'succeeded' } } };
  f.runs.set(child.id, child); f.spec.runId = child.id; f.spec.nodeId = 'produce'; f.spec.attemptId = 'a-child'; f.spec.inputHash = 'h-child';
  const request = { id: f.spec.id, runId: f.run.id, nodeId: 'review', attemptId: 'a-review' };
  assert.equal(readAllowedArtifact(f.store, request).id, f.spec.id);
  child.lineage.parentAttemptId = 'old'; assert.throws(() => readAllowedArtifact(f.store, request), /upstream/);
});
test('an unrelated branch or run cannot expose artifact contents', () => {
  const f = records(); f.spec.runId = 'unrelated';
  assert.throws(() => readAllowedArtifact(f.store, { id: f.spec.id, runId: f.run.id, nodeId: 'review', attemptId: 'a-review' }), /upstream/);
});
async function exportFixture(t) {
  const f = records(); const root = await mkdtemp(path.join(os.tmpdir(), 'teamstudio-openspec-'));
  t.after(async () => { assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^teamstudio-openspec-/); await rm(root, { recursive: true, force: true }); });
  f.run.snapshot.item.cwd = root;
  const fs = {
    resolve: async (file, options = {}) => ({ displayPath: path.resolve(options.cwd ?? root, file) }), processPath: target => target.displayPath,
    stat: async target => { try { const info = await stat(target.displayPath); return { type: info.isDirectory() ? 'directory' : 'file', size: info.size, version: info.isFile() ? contentHash(await readFile(target.displayPath, 'utf8')) : 'dir' }; } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } },
    readText: target => readFile(target.displayPath, 'utf8'),
    writeText: async (target, content, guard) => {
      try { await stat(target.displayPath); if (guard.kind === 'createIfAbsent') throw new Error('FS_STALE_VERSION'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await mkdir(path.dirname(target.displayPath), { recursive: true }); await writeFile(target.displayPath, content, { flag: 'wx' }); return { operation: 'create', version: contentHash(content) };
    },
  };
  return { ...f, root, ctx: { fs, get: name => name === 'fs' ? fs : undefined } };
}
test('OpenSpec exports are idempotent and multiple artifact types share one stable change proposal', async t => {
  const f = await exportFixture(t);
  const first = await exportOpenSpec(f.ctx, f.store, { id: f.spec.id }); assert.equal(first.files.filter(file => file.created).length, 2);
  const again = await exportOpenSpec(f.ctx, f.store, { id: f.spec.id }); assert.equal(again.files.some(file => file.created), false);
  const design = { ...f.spec, id: 'artifact-design', type: 'design', title: 'Design', content: '# Design\nUse idempotency keys.' }; design.contentHash = contentHash(design.content); f.artifacts.set(design.id, design);
  const second = await exportOpenSpec(f.ctx, f.store, { id: design.id }); assert.equal(second.changeId, first.changeId);
  assert.equal(second.files.filter(file => file.created).length, 1);
  assert.match(await readFile(path.join(f.root, 'openspec', 'changes', first.changeId, 'design.md'), 'utf8'), /idempotency/);
});
test('export preflight rejects conflicts/path traversal before creating other files', async t => {
  const f = await exportFixture(t); const design = { ...f.spec, id: 'artifact-design', type: 'design', content: '# New design' }; design.contentHash = contentHash(design.content); f.artifacts.set(design.id, design);
  const destination = path.join(f.root, 'openspec', 'changes', 'conflict'); await mkdir(destination, { recursive: true }); await writeFile(path.join(destination, 'design.md'), 'Existing user design');
  await assert.rejects(exportOpenSpec(f.ctx, f.store, { id: design.id, changeId: 'conflict' }), /conflict/);
  await assert.rejects(stat(path.join(destination, 'proposal.md')), { code: 'ENOENT' });
  await assert.rejects(exportOpenSpec(f.ctx, f.store, { id: design.id, changeId: '../escape' }), /Identifier/);
});
