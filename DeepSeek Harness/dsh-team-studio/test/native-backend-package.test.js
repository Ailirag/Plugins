import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, mkdtemp, mkdir, writeFile, copyFile, rm, access } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { loadNativeBackend, NATIVE_BACKEND } from '../native-backend-entry.js';
const root = new URL('../', import.meta.url);
const sdk = ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-subagent', '@deepseek-ai/dsh-tools'];
const readJSON = async name => JSON.parse(await readFile(new URL(name, root), 'utf8'));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
async function sourceFixture(t) {
  const prefix = join(tmpdir(), 'native-package-source-'); const temp = await mkdtemp(prefix);
  t.after(async () => { assert.ok(isAbsolute(temp) && temp.startsWith(prefix)); await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const source = join(temp, 'dsh-agent-teams-backend'), pkg = join(temp, 'package');
  await mkdir(join(source, 'lib'), { recursive: true }); await mkdir(pkg);
  await writeFile(join(source, 'LICENSE'), 'MIT License\nCopyright test\n');
  await writeFile(join(source, '.gitignore'), 'node_modules/\n');
  await writeFile(join(source, 'lib/studio-controller.js'), "export const createStudioRuntime = () => {};\n");
  await writeFile(join(source, 'lib/studio-dispatch.js'), "export const ticket = {};\n");
  git(source, 'init', '-q'); git(source, 'config', 'core.autocrlf', 'false'); git(source, 'add', '.'); git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const script = join(pkg, 'build-native-backend.mjs'); await copyFile(new URL('build-native-backend.mjs', root), script);
  const destination = join(pkg, 'vendor/agent-teams');
  return { source, destination, run: () => spawnSync(process.execPath, [script, '--source', source, '--destination', destination], { encoding: 'utf8', windowsHide: true }) };
}

test('native packaging rejects dirty tracked source before writing any vendor output', async t => {
  const f = await sourceFixture(t); await writeFile(join(f.source, 'lib/studio-controller.js'), 'export const dirty = true;\n');
  const result = f.run(); assert.notEqual(result.status, 0, 'dirty source must not be packaged');
  assert.match(result.stderr, /dirty|clean/i); await assert.rejects(access(join(f.destination, 'manifest.json')));
});

test('native packaging rejects untracked source and staged changes but ignores gitignored dependencies', async t => {
  const f = await sourceFixture(t); await writeFile(join(f.source, 'untracked.txt'), 'unreviewed');
  assert.notEqual(f.run().status, 0);
  git(f.source, 'add', 'untracked.txt'); assert.notEqual(f.run().status, 0);
  git(f.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'reviewed');
  await mkdir(join(f.source, 'node_modules')); await writeFile(join(f.source, 'node_modules/ignored.txt'), 'not shipped');
  const result = f.run(); assert.equal(result.status, 0, result.stderr);
});

test('clean native packaging proves commit/tree and every payload against immutable Git objects', async t => {
  const f = await sourceFixture(t); const result = f.run(); assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(await readFile(join(f.destination, 'manifest.json'), 'utf8'));
  assert.equal(manifest.sourceCommit, git(f.source, 'rev-parse', 'HEAD').trim());
  assert.equal(manifest.sourceTree, git(f.source, 'rev-parse', 'HEAD^{tree}').trim());
  assert.equal(manifest.sourceRef, git(f.source, 'symbolic-ref', '--short', 'HEAD').trim());
  for (const [name, fingerprint] of Object.entries(manifest.files)) {
    const bytes = execFileSync('git', ['-C', f.source, 'show', `${manifest.sourceCommit}:lib/${name}`]);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), fingerprint);
    assert.deepEqual(await readFile(join(f.destination, name)), bytes);
  }
});

test('native entry stays lazy and required SDK metadata does not claim measured Host qualification', async () => {
  assert.deepEqual(NATIVE_BACKEND, { id: 'agent-teams-studio-v1', version: 1, sdk: '0.2.2-rc.1' });
  assert.ok(Object.isFrozen(NATIVE_BACKEND));
  const source = await readFile(new URL('native-backend-entry.js', root), 'utf8');
  assert.ok(!/\bfrom\s*['"]@deepseek-ai\//.test(source), 'SDK imports must not run during ordinary service module load');
  const service = await import('../studio-service.js');
  assert.ok(service, 'legacy service imports without installing any SDK dependencies');
  await assert.rejects(loadNativeBackend({}), error => error.code === 'NATIVE_BACKEND_UNAVAILABLE');
});

test('ordinary Node missing the Host cohort fails closed rather than silently selecting legacy', async () => {
  const ctx = { subagents: { startActivation() {} }, tools: { guard() {} }, agents: { get() {} } };
  await assert.rejects(loadNativeBackend(ctx), error => error.code === 'NATIVE_BACKEND_UNAVAILABLE');
});

test('package declares optional exact Host SDK peers without bundling/installing a private SDK cohort', async () => {
  const pkg = await readJSON('package.json');
  assert.deepEqual(Object.keys(pkg.peerDependencies).sort(), [...sdk].sort());
  for (const name of sdk) {
    assert.match(pkg.peerDependencies[name], /^(?:>=0\.2\.1-rc\.5|0\.2\.2-rc\.\d+)$/);
    assert.equal(pkg.peerDependenciesMeta[name].optional, true);
    assert.equal(pkg.dependencies?.[name], undefined); assert.equal(pkg.devDependencies?.[name], undefined);
  }
  assert.match(await readFile(new URL('.npmrc', root), 'utf8'), /^auto-install-peers=false\s*$/);
  assert.match(await readFile(new URL('pnpm-lock.yaml', root), 'utf8'), /autoInstallPeers: false/);
  for (const name of ['native-backend-entry.js', 'build-native-backend.mjs', 'native-actor-scope.js', 'vendor/agent-teams']) assert.ok(pkg.files.includes(name));
  assert.equal(pkg.scripts['build:native'], 'node build-native-backend.mjs');
  assert.equal(pkg.scripts.prepack, 'node build-client.mjs', 'existing reproducible UI build remains intact');
  assert.equal(pkg.exports['.'], './index-next.js', 'native library is internal, not a separate unsafe plugin entry');
  assert.ok(!pkg.files.some(name => /node_modules/.test(name)));
});

test('vendored backend is a fingerprinted MIT-attributed safe-entry closure with no standalone plugin', async () => {
  const manifest = await readJSON('vendor/agent-teams/manifest.json');
  assert.equal(manifest.apiVersion, 1); assert.equal(manifest.entry, 'studio-controller.js');
  assert.equal(manifest.standaloneEntryIncluded, false); assert.equal(manifest.sdkNodeModulesIncluded, false);
  assert.equal(manifest.upstream, 'https://github.com/NanmiCoder/dsh-agent-teams');
  assert.equal(manifest.upstreamCommit, '369c2785c473e546124ab1709664058e6ea93948');
  assert.match(manifest.sourceCommit ?? '', /^[a-f0-9]{40}$/, 'STALE vendor: rebuild from a clean committed fork; upstream attribution alone is not source provenance');
  assert.match(manifest.sourceTree ?? '', /^[a-f0-9]{40}$/);
  assert.ok(typeof manifest.sourceRef === 'string' && manifest.sourceRef.length > 0);
  const fork = fileURLToPath(new URL('../dsh-agent-teams-backend/', root));
  const hasFork = existsSync(fork);
  if (hasFork) assert.equal(manifest.sourceTree, git(fork, 'rev-parse', `${manifest.sourceCommit}^{tree}`).trim());
  const names = Object.keys(manifest.files);
  assert.ok(names.includes('studio-controller.js')); assert.ok(names.includes('studio-dispatch.js'));
  for (const forbidden of ['index.js', 'client.js', 'web-routes.js', 'command.js', 'package.json', 'cordis.patch.yml', 'node_modules']) assert.ok(!names.includes(forbidden));
  const actual = await readdir(new URL('vendor/agent-teams/', root), { withFileTypes: true });
  assert.ok(actual.every(entry => entry.isFile()), 'no nested SDK node_modules or hidden runtime directories');
  assert.deepEqual(actual.map(entry => entry.name).sort(), [...names, 'manifest.json', 'LICENSE'].sort());
  const license = await readFile(new URL('vendor/agent-teams/LICENSE', root), 'utf8');
  assert.match(license, /MIT License/); assert.match(license, /Copyright/);
  const imports = new Set();
  for (const name of names) {
    assert.match(name, /^[a-z][a-z0-9-]*\.js$/);
    const text = await readFile(new URL(`vendor/agent-teams/${name}`, root), 'utf8');
    assert.equal(createHash('sha256').update(text).digest('hex'), manifest.files[name], `fingerprint mismatch ${name}`);
    if (hasFork) {
      const committed = execFileSync('git', ['-C', fork, 'show', `${manifest.sourceCommit}:lib/${name}`]);
      assert.equal(createHash('sha256').update(committed).digest('hex'), manifest.files[name], `committed source fingerprint mismatch ${name}`);
    }
    for (const match of text.matchAll(/\bfrom\s*['"](@deepseek-ai\/[^'"]+)['"]/g)) imports.add(match[1]);
    for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)['"]\.\/([^'"]+)['"]/g)) assert.ok(names.includes(match[1]), `${name} imports unshipped ${match[1]}`);
  }
  assert.deepEqual([...imports].sort(), [...sdk].sort());
});
