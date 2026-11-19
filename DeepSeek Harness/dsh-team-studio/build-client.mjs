import { rolldown } from 'rolldown';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

/** Native clientModules serves classic script bytes, so bundle local ESM first.
 * React stays the native loader factory's scoped require; no SDK is imported.
 */
export async function buildClient({ write = true } = {}) {
  const root = dirname(fileURLToPath(import.meta.url));
  const build = await rolldown({ cwd: root, input: resolve(root, 'client-next.js'), external: id => id === 'react' || id.startsWith('@deepseek-ai/') });
  let output;
  try { output = await build.generate({ format: 'iife' }); }
  finally { await build.close(); }
  if (output.output.length !== 1 || output.output[0].type !== 'chunk' || output.output[0].imports.length || output.output[0].dynamicImports.length) throw new Error('Client must be one self-contained classic script');
  const code = output.output[0].code;
  if (write) {
    await mkdir(resolve(root, 'lib'), { recursive: true });
    await writeFile(resolve(root, 'lib/client-next.js'), code, 'utf8');
  }
  return code;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const code = await buildClient();
  console.log(`Built native Team studio client: ${Buffer.byteLength(code)} bytes`);
}
