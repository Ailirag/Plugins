import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { captureContext, contextPrompt, capturedContext } from '../contexts.js';
import { contentHash, validateContextManifest, runSnapshotSchema, runInputHash } from '../definitions.js';
import { StudioStore, initialState } from '../store.js';
import { basicWorkflow } from '../studio-service.js';

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'teamstudio-context-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^teamstudio-context-/); rmSync(root, { recursive: true, force: true }); });
  const values = new Map([['requirements.md', { text: '# Requirements v1', version: 'v1' }]]); let reads = 0;
  const fs = {
    resolve: async (file, options = {}) => ({ displayPath: path.resolve(options.cwd ?? root, file) }), processPath: target => target.displayPath,
    stat: async target => target.displayPath === root ? { type: 'directory', version: 'dir' } : values.has(path.relative(root, target.displayPath)) ? { type: 'file', size: Buffer.byteLength(values.get(path.relative(root, target.displayPath)).text), version: values.get(path.relative(root, target.displayPath)).version } : undefined,
    readText: async target => { reads++; return values.get(path.relative(root, target.displayPath)).text; },
  };
  const ctx = { get: name => name === 'fs' ? fs : undefined };
  const item = { cwd: root, context: { text: 'Approved task input', files: ['requirements.md'] } };
  return { root, values, fs, ctx, item, reads: () => reads };
}
test('selected contents are frozen before execution and input hash binds their versions', async t => {
  const f = fixture(t); const manifest = await captureContext(f.ctx, f.item);
  f.values.set('requirements.md', { text: '# Requirements v2', version: 'v2' });
  const run = { snapshot: { item: f.item, contextManifest: manifest } };
  assert.match(contextPrompt(run), /Requirements v1/); assert.doesNotMatch(contextPrompt(run), /Requirements v2/);
  assert.equal(manifest.files[0].contentHash, contentHash('# Requirements v1'));
  const second = await captureContext(f.ctx, f.item);
  assert.notEqual(manifest.manifestHash, second.manifestHash);
  assert.notEqual(runInputHash(run.snapshot), runInputHash({ ...run.snapshot, contextManifest: second }));
});
test('manifest rejects content/hash/path tampering and source changes during capture', async t => {
  const f = fixture(t); const manifest = await captureContext(f.ctx, f.item);
  const tampered = structuredClone(manifest); tampered.files[0].content = 'replacement';
  assert.throws(() => validateContextManifest(tampered), /hash mismatch/);
  const escaped = structuredClone(manifest); escaped.files[0].canonicalPath = path.join(path.dirname(f.root), 'private-file.md');
  assert.throws(() => validateContextManifest(escaped), /outside project|manifest hash/);
  f.fs.readText = async () => { f.values.set('requirements.md', { text: '# changed during capture', version: 'v2' }); return '# changed during capture'; };
  await assert.rejects(captureContext(f.ctx, f.item), /changed during capture/);
});
test('subworkflows inherit frozen bytes without re-reading the working copy', async t => {
  const f = fixture(t); const parent = await captureContext(f.ctx, f.item); const reads = f.reads();
  f.values.set('requirements.md', { text: 'Changed later', version: 'v2' });
  const child = await captureContext(f.ctx, { ...f.item, context: { ...f.item.context, text: 'Narrower subtask and parent outputs' } }, { inheritedManifest: parent });
  assert.equal(f.reads(), reads); assert.equal(child.files[0].content, parent.files[0].content); assert.notEqual(child.textHash, parent.textHash);
  await assert.rejects(captureContext(f.ctx, { ...f.item, context: { text: '', files: ['another.md'] } }, { inheritedManifest: parent }), /widen/);
});
test('capture denies sensitive sources, cancellation, relative root and oversized input without truncation', async t => {
  const f = fixture(t);
  await assert.rejects(captureContext(f.ctx, { ...f.item, context: { text: '', files: ['.env'] } }), /sensitive/);
  await assert.rejects(captureContext(f.ctx, { ...f.item, cwd: '.' }), /absolute/);
  const controller = new AbortController(); controller.abort(new Error('capture cancelled'));
  await assert.rejects(captureContext(f.ctx, f.item, { signal: controller.signal }), /cancelled/);
  f.values.set('requirements.md', { text: 'x'.repeat(49 * 1024), version: 'large' });
  await assert.rejects(captureContext(f.ctx, f.item), /48 KiB/);
});
test('legacy file-backed replay is explicit failure, while empty legacy context stays readable', t => {
  const f = fixture(t); assert.throws(() => capturedContext({ snapshot: { item: f.item } }), /CONTEXT_MANIFEST_REQUIRED/);
  assert.equal(capturedContext({ snapshot: { item: { context: { text: 'Legacy text', files: [] } } } }), null);
});
test('strict store persists complete manifest, binds admission hash and rejects incomplete or mutable snapshots', async t => {
  const f = fixture(t); let persisted = initialState(); const store = new StudioStore({ global: { get: () => structuredClone(persisted), set: async value => { persisted = structuredClone(value); } } });
  const member = { name: 'lead', provider: 'test', model: 'small', prompt: 'Act on frozen inputs', tools: [] };
  const draft = await store.saveTeam({ expectedRevision: 0, team: { name: 'Frozen team', coordinator: member, roles: [{ ...member, name: 'reviewer' }] } });
  const team = await store.publishTeam({ id: draft.id, expectedRevision: 1 });
  const item = await store.saveItem({ expectedRevision: 0, item: { title: 'Frozen task', description: 'Inspect requirements', criteria: 'Use approved input', cwd: f.root, teamRevisionId: team.id, context: f.item.context } });
  const snapshot = { item, team: team.team, workflow: basicWorkflow(), contextManifest: await captureContext(f.ctx, item) };
  assert.equal(runSnapshotSchema.parse(snapshot).contextManifest.files[0].content, '# Requirements v1');
  const missing = { item, team: team.team, workflow: basicWorkflow() };
  await assert.rejects(store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot: missing, inputHash: 'not-bound' }), /CONTEXT_MANIFEST_REQUIRED/);
  await assert.rejects(store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: 'not-bound' }), /CONTEXT_INPUT_HASH_MISMATCH/);
  const admitted = await store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: runInputHash(snapshot) });
  assert.equal(store.get('runs', admitted.id).snapshot.contextManifest.files[0].content, '# Requirements v1');
  await assert.rejects(store.updateRun(admitted.id, admitted.revision, run => { run.snapshot.contextManifest.files[0].content = 'h2'; return run; }), /hash mismatch|IMMUTABLE/);
  assert.equal(store.get('runs', admitted.id).snapshot.contextManifest.files[0].content, '# Requirements v1');
});
