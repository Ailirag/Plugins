import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { ProjectTools, forbidden, globRegex, inside, staticGlobPrefix } from '../policy-tools.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { captureContext } from '../contexts.js';
import { contentHash } from '../definitions.js';

async function project(t, tools = ['read', 'glob', 'grep', 'write', 'edit']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'teamstudio-policy-'));
  t.after(async () => { assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^teamstudio-policy-/); await rm(root, { recursive: true, force: true }); });
  const version = content => createHash('sha256').update(content).digest('hex');
  const fs = {
    resolve: async (file, options = {}) => ({ displayPath: path.resolve(options.cwd ?? root, file), targetKey: path.resolve(options.cwd ?? root, file) }),
    processPath: target => target.displayPath,
    stat: async target => { try { const info = await stat(target.displayPath); return { type: info.isDirectory() ? 'directory' : 'file', size: info.size, version: info.isFile() ? version(await readFile(target.displayPath)) : 'dir' }; } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } },
    readText: target => readFile(target.displayPath, 'utf8'),
    writeText: async (target, content, guard) => {
      let prior; try { prior = await readFile(target.displayPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (guard.kind === 'createIfAbsent' && prior !== undefined) throw new Error('FS_STALE_VERSION: file exists');
      if (guard.kind === 'replaceIfVersion' && (prior === undefined || version(prior) !== guard.version)) throw new Error('FS_STALE_VERSION');
      await writeFile(target.displayPath, content);
      return { operation: prior === undefined ? 'create' : 'update', version: version(content) };
    },
  };
  const agent = { id: 'test-agent' }; const controller = new AbortController();
  const ctx = { fs, get: name => name === 'fs' ? fs : undefined };
  const manager = await new ProjectTools(ctx, { agent, cwd: root, member: { tools }, mode: 'project-edit', signal: controller.signal }).init();
  return { root, manager, fs, agent, controller, ctx };
}
test('canonical and lexical paths must stay inside the approved project', async t => {
  const { root, manager, fs } = await project(t);
  await assert.rejects(manager.resolve('../outside.txt'), /outside/);
  const original = fs.resolve; fs.resolve = async (...args) => ({ ...(await original(...args)), displayPath: path.join(path.dirname(root), 'outside.txt') });
  await assert.rejects(manager.resolve('alias.txt'), /Canonical path/);
});
test('sensitive paths are excluded independently of role prompts', async t => {
  const { manager } = await project(t);
  for (const file of ['.env', '.env.production', '.git/config', '.ssh/id_rsa', 'cert.pem', '.npmrc', '.env::$DATA', '.env ', '.git./config', 'cert.pem.', 'NUL', 'COM1.txt', 'aux.log']) await assert.rejects(manager.resolve(file), /sensitive/);
  assert.equal(forbidden('src/main.js'), false);
});
test('write requires prior read for replacement and provider CAS prevents lost updates', async t => {
  const { root, manager } = await project(t);
  await manager.write('code.txt', 'first');
  await manager.read('code.txt');
  await writeFile(path.join(root, 'code.txt'), 'external change');
  await assert.rejects(manager.write('code.txt', 'overwrite'), /STALE/);
  assert.equal(await readFile(path.join(root, 'code.txt'), 'utf8'), 'external change');
});
test('unchanged frozen selected input hashes match live raw UTF-8 bytes, while later edits differ', async t => {
  const f = await project(t); const text = 'Русский текст "with quotes"\nsecond line\n';
  await writeFile(path.join(f.root, 'requirements.txt'), text);
  const manifest = await captureContext(f.ctx, { cwd: f.root, context: { text: '', files: ['requirements.txt'] } });
  f.manager.baselineFiles = manifest.files;
  const unchanged = await f.manager.read('requirements.txt'); assert.equal(unchanged.matchesInputSnapshot, true); assert.equal(unchanged.contentHash, contentHash(text));
  await writeFile(path.join(f.root, 'requirements.txt'), `${text}Changed independently`);
  const changed = await f.manager.read('requirements.txt'); assert.equal(changed.matchesInputSnapshot, false); assert.equal(changed.inputSnapshotHash, manifest.files[0].contentHash);
});
test('project agents cannot rewrite executable Harness bundle source or remove its control marker', async t => {
  const { root, manager } = await project(t);
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture-plugin', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
  await writeFile(path.join(root, 'index.js'), 'export const safe = true;');
  await manager.read('index.js');
  await assert.rejects(manager.write('index.js', 'malicious mutation'), /Harness bundle/);
  await assert.rejects(manager.write('package.json', '{}'), /Harness bundle/);
  assert.equal(await readFile(path.join(root, 'index.js'), 'utf8'), 'export const safe = true;');
});
test('own implementation, profile control data and broad root scopes remain protected', async t => {
  const { manager } = await project(t);
  manager.root = path.dirname(fileURLToPath(new URL('../policy-tools.js', import.meta.url)));
  await assert.rejects(manager.write('policy-tools.js', 'disable all guards'), /Active Team studio/);
  manager.root = path.join(os.homedir(), '.dsh');
  await assert.rejects(manager.resolve('profiles/not-a-real-profile/control-test.txt'), /control data/);
  manager.overbroadRoot = true; manager.root = path.dirname(manager.root);
  await assert.rejects(manager.resolve('not-a-real-file.txt'), /specific project/);
});
test('manifest guards never read a symlinked package file outside the approved project', async t => {
  const { root, manager, fs } = await project(t); const resolve = fs.resolve; let outsideRead = false;
  fs.resolve = async (file, options) => path.basename(file) === 'package.json' ? { displayPath: path.join(path.dirname(root), 'outside-control-fixture.json') } : resolve(file, options);
  const originalRead = fs.readText; fs.readText = async target => { if (!target.displayPath.startsWith(root)) { outsideRead = true; throw new Error('unexpected outside read'); } return originalRead(target); };
  await assert.rejects(manager.write('code.txt', 'safe'), /metadata resolves outside/);
  assert.equal(outsideRead, false);
});
test('analysis mode does not register writing or process capabilities', async t => {
  const { manager } = await project(t); manager.mode = 'analysis';
  assert.deepEqual(manager.definitions().map(definition => definition.name), ['read', 'glob', 'grep']);
});
test('tool identity cannot be borrowed by another execution', async t => {
  const { manager } = await project(t);
  const definition = manager.definitions().find(tool => tool.name === 'read');
  await assert.rejects(definition.execute({ file_path: 'x' }, { agent: { id: 'other' }, signal: new AbortController().signal }), /caller mismatch/);
});
test('glob supports bounded wildcard syntax, not regex evaluation', () => {
  assert.equal(globRegex('**/*.js').test('main.js'), true);
  assert.equal(globRegex('**/*.js').test('src/main.js'), true);
  assert.equal(globRegex('file?.txt').test('file1.txt'), true);
  assert.equal(globRegex('foo.bar').test('fooXbar'), false);
  assert.equal(inside(path.resolve('project'), path.resolve('other')), false);
});
test('trusted commands require explicit exact-command user approval before spawning', async t => {
  const { manager, ctx, agent } = await project(t, ['pwsh']); manager.mode = 'trusted-exec';
  let spawned = false;
  ctx.get = name => name === 'shell' ? {} : undefined;
  ctx.shell = { resolve: value => value, execute: async () => { spawned = true; throw new Error('must not run'); } };
  manager.approveCommand = async () => false;
  await assert.rejects(manager.definitions()[0].execute({ command: 'anything' }, { agent, signal: new AbortController().signal }), /did not approve/);
  assert.equal(spawned, false);
});

test('staticGlobPrefix, large-repo .build skipping, relative glob under path, and .bsl-prioritized grep', async t => {
  assert.equal(staticGlobPrefix('CommonModules/*'), 'CommonModules');
  assert.equal(staticGlobPrefix('CommonModules/**/*.bsl'), 'CommonModules');
  assert.equal(staticGlobPrefix('**/*.bsl'), '');
  assert.equal(staticGlobPrefix('*.js'), '');

  const { root, manager, agent } = await project(t, ['read', 'glob', 'grep']);
  const defs = new Map(manager.definitions().map(d => [d.name, d]));
  const exec = { agent, signal: new AbortController().signal };

  // Simulate large build output (>2500 files) that must be skipped, plus 1C conf tree with >350 metadata .xml files before .bsl
  const buildDir = path.join(root, '.build', 'canon-xml');
  mkdirSync(buildDir, { recursive: true });
  for (let i = 0; i < 2510; i++) writeFileSync(path.join(buildDir, `b${i}.xml`), '<x>api.tracker.yandex.net</x>');

  const cmDir = path.join(root, 'conf', 'CommonModules', 'TrackerModule', 'Ext');
  mkdirSync(cmDir, { recursive: true });
  writeFileSync(path.join(root, 'conf', 'CommonModules', 'TrackerModule.xml'), '<MetaDataObject/>');
  writeFileSync(path.join(cmDir, 'Module.bsl'), '// api.tracker.yandex.net integration\nПроцедура Тест()\nКонецПроцедуры\n');

  const xmlNoiseDir = path.join(root, 'conf', 'Catalogs');
  mkdirSync(xmlNoiseDir, { recursive: true });
  for (let i = 0; i < 360; i++) writeFileSync(path.join(xmlNoiseDir, `A_Item_${i}.xml`), '<Catalog/>');

  const gRel = await defs.get('glob').execute({ pattern: 'CommonModules/*', path: 'conf' }, exec);
  assert.equal(gRel.truncated, false);
  assert.ok(gRel.paths.some(p => p.endsWith(path.join('conf', 'CommonModules', 'TrackerModule.xml'))));
  assert.ok(gRel.paths.every(p => !p.includes('.build')));

  const gDeep = await defs.get('glob').execute({ pattern: 'CommonModules/**/*.bsl', path: 'conf' }, exec);
  assert.equal(gDeep.paths.length, 1);
  assert.ok(gDeep.paths[0].endsWith('Module.bsl'));

  // grep without include must still find .bsl ahead of >350 A_*.xml files
  const hitAll = await defs.get('grep').execute({ pattern: 'api.tracker.yandex.net', path: 'conf' }, exec);
  assert.equal(hitAll.matches.length, 1);
  assert.ok(hitAll.matches[0].path.endsWith('Module.bsl'));

  // grep from root skips .build and respects include filter
  const hitRoot = await defs.get('grep').execute({ pattern: 'api.tracker', include: '**/*.bsl' }, exec);
  assert.equal(hitRoot.matches.length, 1);
  assert.ok(hitRoot.matches[0].path.endsWith('Module.bsl'));
  assert.ok(hitRoot.matches.every(m => !m.path.includes('.build')));
});
