import { readFile, mkdir, writeFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Build-time only. Payload comes from immutable Git objects, never dirty lib,
// standalone plugin registration, a package manifest or private SDK dependencies.
const root = dirname(fileURLToPath(import.meta.url));
const excluded = new Set(['index.js', 'client.js', 'web-routes.js', 'command.js']);
const git = (source, ...args) => execFileSync('git', ['-C', source, ...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
const text = (source, ...args) => git(source, ...args).toString('utf8').trim();
function assertClean(source) {
  if (text(source, 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none')) {
    throw Error('Native backend source tree is dirty; commit reviewed changes before packaging');
  }
}

export async function buildNativeBackend({ source = resolve(root, '../dsh-agent-teams-backend'), destination = join(root, 'vendor/agent-teams') } = {}) {
  source = await realpath(resolve(source)); destination = resolve(destination);
  const repository = await realpath(text(source, 'rev-parse', '--show-toplevel'));
  if (repository !== source) throw Error('Native backend source must be the Git repository root');
  assertClean(source);
  const sourceCommit = text(source, 'rev-parse', '--verify', 'HEAD');
  const sourceTree = text(source, 'rev-parse', `${sourceCommit}^{tree}`);
  const ref = spawnSync('git', ['-C', source, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8', windowsHide: true });
  if (ref.status !== 0 && ref.status !== 1) throw Error(`Cannot resolve native source ref: ${ref.stderr}`);
  const sourceRef = ref.status === 0 ? ref.stdout.trim() : 'HEAD';
  const names = git(source, 'ls-tree', '-z', '--name-only', `${sourceCommit}:lib`).toString('utf8').split('\0')
    .filter(name => name.endsWith('.js') && !excluded.has(name)).sort();
  if (!names.includes('studio-controller.js') || !names.includes('studio-dispatch.js')) throw Error('Build and commit the verified fork before packaging');
  const available = new Set(names), fingerprint = {}, payload = new Map();
  for (const name of names) {
    if (!/^[a-z][a-z0-9-]*\.js$/.test(name)) throw Error(`Unsafe native module name ${name}`);
    const bytes = git(source, 'show', `${sourceCommit}:lib/${name}`);
    for (const match of bytes.toString('utf8').matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bnew\s+URL\s*\(\s*)['"]\.\/([^'"]+\.js)['"]/g)) {
      if (!available.has(match[1])) throw Error(`${name} requires excluded or missing module ${match[1]}`);
    }
    payload.set(name, bytes); fingerprint[name] = createHash('sha256').update(bytes).digest('hex');
  }
  const license = git(source, 'show', `${sourceCommit}:LICENSE`);
  if (!license.toString('utf8').includes('MIT License')) throw Error('Upstream MIT attribution must be retained');
  // No output is touched until the whole committed closure has been checked.
  assertClean(source);
  if (text(source, 'rev-parse', 'HEAD') !== sourceCommit) throw Error('Native source commit changed during packaging');
  const metadata = { apiVersion: 1, upstream: 'https://github.com/NanmiCoder/dsh-agent-teams', upstreamCommit: '369c2785c473e546124ab1709664058e6ea93948',
    sourceCommit, sourceTree, sourceRef, entry: 'studio-controller.js', standaloneEntryIncluded: false, sdkNodeModulesIncluded: false, files: fingerprint };
  await mkdir(destination, { recursive: true });
  for (const [name, bytes] of payload) await writeFile(join(destination, name), bytes);
  await writeFile(join(destination, 'LICENSE'), license);
  await writeFile(join(destination, 'manifest.json'), `${JSON.stringify(metadata, null, 2)}\n`);
  // Read back actual emitted bytes rather than claiming a successful copy solely
  // from the intended payload. The manifest ties each one to sourceCommit.
  for (const [name, hash] of Object.entries(fingerprint)) {
    if (createHash('sha256').update(await readFile(join(destination, name))).digest('hex') !== hash) throw Error(`Native package verification failed: ${name}`);
  }
  return metadata;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = {};
  for (let index = 2; index < process.argv.length; index += 2) {
    const key = process.argv[index]; const value = process.argv[index + 1];
    if (!['--source', '--destination'].includes(key) || !value) throw Error('Usage: node build-native-backend.mjs [--source <clean-fork-root>] [--destination <vendor-directory>]');
    options[key === '--source' ? 'source' : 'destination'] = value;
  }
  const manifest = await buildNativeBackend(options);
  console.log(`Copied ${Object.keys(manifest.files).length} committed JS modules and MIT license from ${manifest.sourceCommit} (${manifest.sourceRef})`);
}
