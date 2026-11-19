import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, stat, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectTools } from '../policy-tools.js';
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'studio-protected-'));
  t.after(async () => { assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^studio-protected-/); await rm(root, { recursive: true, force: true }); });
  for (const name of ['project', 'project/backend-state', 'project/backend-source']) await mkdir(path.join(root, name), { recursive: true });
  for (const [name, value] of [['project/public.txt', 'PUBLIC_VALUE'], ['project/alias.txt', 'ALIAS_MUST_NOT_BE_DISCLOSED'], ['project/backend-state/admission.json', 'PRIVATE_LEASE_VALUE'], ['project/backend-source/control.js', 'PRIVATE_IMPLEMENTATION_VALUE']]) await writeFile(path.join(root, name), value);
  const reads = [];
  const fs = {
    resolve: async (file, options = {}) => { let candidate = path.resolve(options.cwd ?? root, file); if (path.basename(candidate) === 'alias.txt') candidate = path.join(root, 'project/backend-state/admission.json'); try { candidate = await realpath(candidate); } catch {} return { displayPath: candidate }; },
    processPath: target => target.displayPath,
    stat: async target => { try { const s = await stat(target.displayPath); return { type: s.isDirectory() ? 'directory' : 'file', size: s.size, version: 'v1' }; } catch (e) { if (e.code !== 'ENOENT') throw e; } },
    readText: async target => { reads.push(target.displayPath); return readFile(target.displayPath, 'utf8'); },
  };
  const agent = { id: 'actual' }, signal = new AbortController().signal;
  const manager = await new ProjectTools({ get: name => name === 'fs' ? fs : undefined }, { agent, cwd: path.join(root, 'project'), member: { tools: ['read', 'glob', 'grep'] }, mode: 'analysis', signal, protectedRoots: [path.join(root, 'project/backend-state'), path.join(root, 'project/backend-source')] }).init();
  return { root, manager, reads, agent, signal };
}
test('read denies canonical protected state/source including provider alias before content access', async t => {
  const f = await fixture(t);
  for (const name of ['backend-state/admission.json', 'backend-source/control.js', 'alias.txt']) await assert.rejects(f.manager.read(name, f.signal), /protected/i);
  assert.deepEqual(f.reads, []);
  assert.equal((await f.manager.read('public.txt', f.signal)).content, 'PUBLIC_VALUE');
});
test('glob and grep skip protected descendants but preserve unrelated project reads', async t => {
  const f = await fixture(t), definitions = new Map(f.manager.definitions().map(d => [d.name, d]));
  const exec = { agent: f.agent, signal: f.signal };
  const glob = await definitions.get('glob').execute({ pattern: '**/*' }, exec);
  assert.deepEqual(glob.paths.map(p => path.relative(path.join(f.root, 'project'), p)), ['public.txt']);
  const grep = await definitions.get('grep').execute({ pattern: 'PRIVATE' }, exec);
  assert.deepEqual(grep.matches, []);
  assert.ok(f.reads.every(p => !p.includes('backend-state') && !p.includes('backend-source')));
  for (const tool of ['glob', 'grep']) await assert.rejects(definitions.get(tool).execute({ pattern: '*', path: 'backend-state' }, exec), /protected/i);
});
