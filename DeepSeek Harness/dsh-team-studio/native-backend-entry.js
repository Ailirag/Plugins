import { readFile } from 'node:fs/promises';

export const NATIVE_BACKEND = Object.freeze({ id: 'agent-teams-studio-v1', version: 1, sdk: '0.2.2-rc.1' });
const runtimeSdk = Object.freeze(['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-subagent', '@deepseek-ai/dsh-tools']);
let loading;
function unavailable(cause) {
  const error = new Error('AgentTeams backend unavailable: requires the qualified Host SDK cohort and scoped managed activation API', { cause });
  error.code = 'NATIVE_BACKEND_UNAVAILABLE';
  return error;
}
/** Internal JS entry, not a plugin/ctx service, model tool or control DTO.
 * Bare SDK imports are intentionally lazy: installed/linked bundles resolve
 * peers through the Host package interception, never private SDK node_modules.
 * No silent legacy fallback is performed here.
 */
export async function loadNativeBackend(ctx) {
  if (typeof ctx?.subagents?.startActivation !== 'function' || typeof ctx?.tools?.guard !== 'function'
    || typeof ctx?.agents?.get !== 'function') throw unavailable();
  if (!loading) loading = (async () => {
    try {
      const manifest = JSON.parse(await readFile(new URL('./vendor/agent-teams/manifest.json', import.meta.url), 'utf8'));
      if (manifest.apiVersion !== 1 || manifest.standaloneEntryIncluded !== false || manifest.sdkNodeModulesIncluded !== false
        || !/^[a-f0-9]{40}$/.test(manifest.sourceCommit ?? '') || !/^[a-f0-9]{40}$/.test(manifest.sourceTree ?? '')
        || typeof manifest.sourceRef !== 'string' || !manifest.sourceRef) throw unavailable(new Error('STALE_NATIVE_VENDOR_PROVENANCE'));
      const sdk = await Promise.all(runtimeSdk.map(name => import(name)));
      const [controller, compiler] = await Promise.all([
        import('./vendor/agent-teams/studio-controller.js'), import('./vendor/agent-teams/studio-work-plan.js'),
      ]);
      if (typeof controller.createStudioRuntime !== 'function' || typeof compiler.normalizeStudioWorkPlan !== 'function') throw unavailable();
      return Object.freeze({ ...NATIVE_BACKEND, sourceCommit: manifest.sourceCommit, sourceTree: manifest.sourceTree, sourceRef: manifest.sourceRef,
        createStudioRuntime: controller.createStudioRuntime,
        normalizeStudioWorkPlan: compiler.normalizeStudioWorkPlan,
        // Identity diagnostics for qualification; functions/classes are code,
        // never serialized as permission or returned through public RPC.
        sdkModules: Object.freeze(Object.fromEntries(runtimeSdk.map((name, index) => [name, sdk[index]]))),
      });
    } catch (cause) { throw unavailable(cause); }
  })();
  return loading;
}
