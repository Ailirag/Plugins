/**
 * Agent packages: named agents made of a prompt and a personal tool set.
 *
 * A package is registered at activation as an ordinary Agent preset through
 * `ctx.agentPresets.register()`, so the shipped surfaces pick it up with no extra
 * UI: the new-session picker, the Settings roster and the new-task default all
 * read the same registry.
 *
 * Packages are never unregistered while they exist in the library, and archiving
 * only hides them from this plugin — a Session that recorded a package keeps
 * resolving its composition after a restart. Removing the whole plugin is the one
 * action that makes such Sessions unresolvable until it is enabled again.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Default preset order for packages, after the shipped presets (1–4). */
const PRESET_ORDER = 100;

/** Services this plugin needs. */
export const inject = ['agentPresets', 'tools'];

/**
 * Tool rows a package can include, copied from the shipped `standard` preset so
 * every selectable tool keeps a known-good configuration.
 */
const TOOL_ROWS = {
  shell: () => (process.platform === 'win32'
    ? [{ name: '@deepseek-ai/dsh-tool-pwsh' }]
    : [{ name: '@deepseek-ai/dsh-tool-bash' }]),
  files: () => [{ name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } }],
  search: () => [{ name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } }],
  jobs: () => [{ name: '@deepseek-ai/dsh-tool-jobs' }],
  schedule: () => [{ name: '@deepseek-ai/dsh-tool-schedule' }],
  skills: () => [
    { name: '@deepseek-ai/dsh-skill-filesystem' },
    { name: '@deepseek-ai/dsh-tool-skill' },
  ],
  goals: () => [
    { name: '@deepseek-ai/dsh-command-goal' },
    { name: '@deepseek-ai/dsh-tool-goal' },
  ],
  delegation: () => [{
    name: 'cordis:group',
    group: true,
    isolate: { workflowEngine: true },
    config: [
      { name: '@deepseek-ai/dsh-tool-subagent-control' },
      {
        name: '@deepseek-ai/dsh-tool-subagent',
        config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true },
      },
      { name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork', toolName: 'subagent_fork' } },
      { name: '@deepseek-ai/dsh-workflow-ptc', config: { provider: 'spawn' } },
      { name: '@deepseek-ai/dsh-tool-workflow' },
    ],
  }],
  'ask-user': () => [{ name: '@deepseek-ai/dsh-tool-ask-user' }],
  todo: () => [{ name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } }],
  web: () => [{ name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } }],
  present: () => [{ name: '@deepseek-ai/dsh-tool-present' }],
};

/** Selectable tool ids, in catalog order. */
const TOOL_IDS = Object.keys(TOOL_ROWS);

/** Always-mounted infrastructure: history compaction keeps long sessions alive. */
const COMPACTION_GROUP = {
  name: 'cordis:group',
  group: true,
  isolate: { compaction: true, toolResultPruner: true },
  config: [
    { name: '@deepseek-ai/dsh-compaction-basic' },
    { name: '@deepseek-ai/dsh-command-compact' },
    {
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
      config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
    },
  ],
};

/**
 * Build the preset entry list for one package.
 * @param {{prompt: string, replaceSystemPrompt?: boolean, tools: readonly string[]}} pack - package record.
 * @returns {Array<object>} child plugin entries.
 */
function buildPlugins(pack) {
  const plugins = [
    {
      name: '@deepseek-ai/dsh-persona',
      config: {
        prefix: pack.prompt,
        ...(pack.replaceSystemPrompt === true ? { complete: true } : {}),
      },
    },
    { name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { name: '@deepseek-ai/dsh-time-context' },
  ];
  for (const id of pack.tools) {
    const rows = TOOL_ROWS[id];
    if (rows === undefined) continue;
    plugins.push(...rows());
  }
  plugins.push(COMPACTION_GROUP);
  return plugins;
}

/**
 * Stable preset identity for a package.
 * @param {object} pack - package record.
 * @param {readonly object[]} library - all packages, for collision avoidance.
 * @returns {string} preset identity.
 */
function presetIdOf(pack, library) {
  let length = 8;
  const base = pack.id.replace(/-/g, '');
  let candidate = `pkg-${base.slice(0, length)}`;
  const taken = new Set(library.filter((entry) => entry.id !== pack.id).map((entry) => entry.presetId));
  while (taken.has(candidate) && length < base.length) {
    length += 4;
    candidate = `pkg-${base.slice(0, length)}`;
  }
  return candidate;
}

/**
 * Read the persisted library, tolerating a missing or damaged file.
 * @param {string} file - absolute state path.
 * @param {(message: string) => void} warn - diagnostic sink.
 * @returns {Promise<{version: number, packages: Array<object>}>} state.
 */
async function readState(file, warn) {
  const empty = { version: 1, packages: [] };
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') warn(`agent-packages: cannot read ${file}: ${String(error?.message ?? error)}`);
    return empty;
  }
  try {
    const parsed = JSON.parse(text);
    const packages = (Array.isArray(parsed?.packages) ? parsed.packages : [])
      .filter((entry) => entry !== null && typeof entry === 'object'
        && typeof entry.id === 'string' && typeof entry.name === 'string' && typeof entry.prompt === 'string')
      .map((entry) => ({
        id: entry.id,
        presetId: typeof entry.presetId === 'string' ? entry.presetId : '',
        name: entry.name,
        ...(typeof entry.description === 'string' && entry.description !== '' ? { description: entry.description } : {}),
        prompt: entry.prompt,
        replaceSystemPrompt: entry.replaceSystemPrompt === true,
        tools: (Array.isArray(entry.tools) ? entry.tools : []).filter((tool) => typeof tool === 'string' && TOOL_IDS.includes(tool)),
        archived: entry.archived === true,
        createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
      }));
    return { version: 1, packages };
  } catch (error) {
    warn(`agent-packages: invalid JSON in ${file}, starting empty: ${String(error?.message ?? error)}`);
    return empty;
  }
}

/**
 * Register the package library as Agent presets and expose the authoring tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {unknown} raw - the row's config mapping.
 */
export function apply(ctx, raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {};
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh');
  const stateFile = typeof config.stateFile === 'string' && config.stateFile !== ''
    ? config.stateFile
    : join(home, 'agent-packages', 'state.json');

  /** @type {{version: number, packages: Array<object>}} */
  let state = { version: 1, packages: [] };
  /** Registration outcome per package id: { presetId, dispose, error }. */
  const registrations = new Map();
  let writing = Promise.resolve();

  /** Persist the library atomically. */
  const persist = () => {
    const snapshot = JSON.stringify(state, null, 2);
    writing = writing.then(async () => {
      await mkdir(dirname(stateFile), { recursive: true });
      const temporary = `${stateFile}.${randomUUID()}.tmp`;
      await writeFile(temporary, snapshot, 'utf8');
      await rename(temporary, stateFile);
    }).catch((error) => {
      ctx.logger.warn('agent-packages: cannot persist packages', error);
    });
    return writing;
  };

  /**
   * Register one package as a preset, replacing any earlier registration.
   * @param {object} pack - package record.
   * @param {number} index - library position, used for preset order.
   */
  const mount = async (pack, index) => {
    await unmount(pack.id);
    const presetId = pack.presetId !== '' && pack.presetId !== undefined
      ? pack.presetId
      : presetIdOf(pack, state.packages);
    pack.presetId = presetId;
    try {
      const dispose = await ctx.agentPresets.register({
        id: presetId,
        name: pack.name,
        ...(pack.description === undefined ? {} : { description: pack.description }),
        order: PRESET_ORDER + index,
        plugins: buildPlugins(pack),
      });
      registrations.set(pack.id, { presetId, dispose, error: undefined });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      registrations.set(pack.id, { presetId, dispose: undefined, error: message });
      ctx.logger.warn(`agent-packages: package "${pack.name}" did not register: ${message}`);
    }
  };

  /**
   * Release one package's preset registration.
   * @param {string} id - package id.
   */
  const unmount = async (id) => {
    const entry = registrations.get(id);
    if (entry === undefined) return;
    registrations.delete(id);
    if (entry.dispose === undefined) return;
    try {
      await entry.dispose();
    } catch (error) {
      ctx.logger.warn('agent-packages: preset disposal failed', error);
    }
  };

  /** Re-register every package that is not archived. */
  const mountAll = async () => {
    let index = 0;
    for (const pack of state.packages) {
      // Archived packages stay registered: a session that selected one must keep
      // resolving its composition.
      await mount(pack, index);
      index += 1;
    }
  };

  ctx.effect(() => {
    let live = true;
    (async () => {
      const loaded = await readState(stateFile, (message) => ctx.logger.warn(message));
      if (!live) return;
      state = loaded;
      await mountAll();
    })().catch((error) => ctx.logger.warn('agent-packages: startup failed', error));
    return async () => {
      live = false;
      for (const id of [...registrations.keys()]) await unmount(id);
    };
  }, 'agent-packages: presets');

  /**
   * Save a package, replacing one with the same name.
   * @param {object} input - package fields.
   * @returns {Promise<object>} stored package.
   */
  const save = async (input) => {
    const name = String(input.name ?? '').trim();
    if (name === '') throw new Error('package name must not be empty');
    const prompt = String(input.prompt ?? '');
    if (prompt.trim() === '') throw new Error('package prompt must not be empty');
    const tools = Array.isArray(input.tools)
      ? [...new Set(input.tools.map((tool) => String(tool)))]
      : [];
    const unknown = tools.filter((tool) => !TOOL_IDS.includes(tool));
    if (unknown.length > 0) throw new Error(`unknown tools: ${unknown.join(', ')}`);
    const existing = state.packages.find((pack) => pack.name.trim().toLowerCase() === name.toLowerCase());
    const pack = {
      id: existing?.id ?? randomUUID(),
      presetId: existing?.presetId ?? '',
      name,
      ...(typeof input.description === 'string' && input.description.trim() !== ''
        ? { description: input.description.trim() }
        : {}),
      prompt,
      replaceSystemPrompt: input.replaceSystemPrompt === true,
      tools,
      archived: false,
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    };
    state.packages = existing === undefined
      ? [...state.packages, pack]
      : state.packages.map((entry) => (entry.id === existing.id ? pack : entry));
    await persist();
    await mount(pack, state.packages.findIndex((entry) => entry.id === pack.id));
    return pack;
  };

  /**
   * Archive or restore a package; archiving never unregisters its preset.
   * @param {string} name - package name.
   * @param {boolean} archived - target state.
   * @returns {Promise<object | undefined>} the updated package.
   */
  const setArchived = async (name, archived) => {
    const pack = state.packages.find((entry) => entry.name.trim().toLowerCase() === name.trim().toLowerCase());
    if (pack === undefined) return undefined;
    pack.archived = archived;
    pack.updatedAt = Date.now();
    await persist();
    return pack;
  };

  ctx.tools.register({
    name: 'package_save',
    description: [
      'Manage agent packages: a named agent made of a prompt and a personal tool set, registered as a session preset.',
      'A package shows up in the new-session preset picker and the Settings preset roster; it applies when a session starts, not to a running session.',
      'Actions: list (library), save (create or replace by name), archive/restore (hide from this library, keep old sessions working), status (what the preset registry currently holds).',
      `Selectable tools: ${TOOL_IDS.join(', ')}.`,
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'archive', 'restore', 'status'], description: 'Operation to perform.' },
        name: { type: 'string', description: 'Package name (save, archive, restore).' },
        description: { type: 'string', description: 'Optional one-line description (save).' },
        prompt: { type: 'string', description: 'Persona prompt for the package (save).' },
        replaceSystemPrompt: { type: 'boolean', description: 'true replaces the whole system prompt, dropping harness guidance (save).' },
        tools: { type: 'array', items: { type: 'string', enum: TOOL_IDS }, description: 'Tool set for the package (save).' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          packages: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'message'],
      },
      render(_args, value) {
        const lines = [String(value?.message ?? '')];
        if (Array.isArray(value?.packages) && value.packages.length > 0) lines.push(...value.packages);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const action = String(args?.action ?? '');
      if (action === 'status') {
        try {
          const presets = await ctx.agentPresets.list();
          return {
            ok: true,
            message: 'Preset registry:',
            packages: presets.map((preset) => `${preset.id} — ${preset.name ?? '(unnamed)'}${preset.isDefault ? ' [default]' : ''}${preset.broken === undefined ? '' : ` BROKEN: ${preset.broken}`}`),
          };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      }
      if (action === 'list') {
        if (state.packages.length === 0) return { ok: true, message: 'No packages saved.' };
        return {
          ok: true,
          message: 'Packages:',
          packages: state.packages.map((pack) => `${pack.archived ? '~' : '*' } ${pack.name} [${pack.presetId || 'unregistered'}] tools: ${pack.tools.length === 0 ? 'none' : pack.tools.join(', ')}${registrations.get(pack.id)?.error === undefined ? '' : ` — ERROR: ${registrations.get(pack.id)?.error}`}`),
        };
      }
      if (action === 'archive' || action === 'restore') {
        const updated = await setArchived(String(args?.name ?? ''), action === 'archive');
        if (updated === undefined) return { ok: false, message: `No package named ${String(args?.name ?? '')}.` };
        return {
          ok: true,
          message: updated.archived
            ? `Archived ${updated.name}. Its preset stays registered so existing sessions keep working.`
            : `Restored ${updated.name}.`,
        };
      }
      if (action !== 'save') return { ok: false, message: `Unknown action: ${action}` };
      try {
        const pack = await save({
          name: args?.name,
          description: args?.description,
          prompt: args?.prompt,
          replaceSystemPrompt: args?.replaceSystemPrompt === true,
          tools: args?.tools,
        });
        const registered = registrations.get(pack.id);
        return {
          ok: registered?.error === undefined,
          message: registered?.error === undefined
            ? `Saved package ${pack.name} as preset ${registered?.presetId ?? pack.presetId}. Pick it for a new session.`
            : `Saved ${pack.name}, but its preset failed to activate: ${registered.error}`,
        };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
