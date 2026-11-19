import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script, runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { buildClient } from '../build-client.mjs';

const root = new URL('../', import.meta.url);
test('exported native client entry is a self-contained classic script, not source ESM', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  const text = await readFile(new URL(manifest.exports['./client'], root), 'utf8');
  assert.doesNotThrow(() => new Script(text));
  assert.ok(text.includes('window.__ModuleLoader__.load'));
  assert.ok(!/from\s*['"](?:react|@deepseek-ai\/)/.test(text));
  assert.ok(!/(?:import|export)\s.*studio-view-model/.test(text));
});
test('client artifact reproducibly matches own pinned build and retains native scoped React require', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.equal(manifest.devDependencies.rolldown, '1.1.5');
  const shipped = await readFile(new URL(manifest.exports['./client'], root), 'utf8');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const a = await buildClient({ write: false }); const b = await buildClient({ write: false });
  assert.equal(hash(a), hash(b)); assert.equal(hash(a), hash(shipped));
  let descriptor;
  runInNewContext(shipped, { window: { __ModuleLoader__: { load(value) { descriptor = value; } } } });
  assert.equal(descriptor.id, '@local/dsh-team-studio');
  const requested = [];
  const plugin = descriptor.factory(id => { requested.push(id); assert.equal(id, 'react'); return { createElement() {} }; });
  assert.deepEqual(requested, ['react']);
  assert.equal(typeof plugin.apply, 'function');
  assert.ok(!Object.keys(manifest.dependencies).some(id => id.startsWith('@deepseek-ai/')));
});

test('published runtime files include all relative module dependencies', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  const shipped = new Set(manifest.files);
  if (shipped.has('vendor/agent-teams')) {
    const vendor = JSON.parse(await readFile(new URL('vendor/agent-teams/manifest.json', root), 'utf8'));
    for (const name of [...Object.keys(vendor.files), 'manifest.json', 'LICENSE']) shipped.add(`vendor/agent-teams/${name}`);
  }
  const sources = [...shipped].filter(file => file.endsWith('.js'));
  for (const source of sources) {
    const sourceUrl = new URL(source, root);
    const text = await readFile(sourceUrl, 'utf8');
    // Runtime modules use literal static imports/re-exports and dynamic imports.
    const imports = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["'](\.[^"']+)["']/g;
    for (const match of text.matchAll(imports)) {
      const dependency = new URL(match[1], sourceUrl);
      assert.ok(dependency.href.startsWith(root.href), `${source} imports outside package: ${match[1]}`);
      const relative = decodeURIComponent(dependency.href.slice(root.href.length));
      assert.ok(shipped.has(relative), `${source} imports ${relative}, missing from package files`);
    }
  }
});
