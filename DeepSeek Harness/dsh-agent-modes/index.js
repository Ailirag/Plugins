/**
 * Session prompt modes: named instruction texts that are added to an Agent's
 * system prompt and can be switched while the session is already running.
 *
 * A mode is one `systemPrompt.section()` registered on the Agent scope, so the
 * change needs no Session event of its own: the Agent loop re-assembles the
 * prompt on the next step and commits the difference as `system/message`, which
 * is exactly how a changed system prompt is recorded. Turning a mode off
 * removes the text the same way.
 *
 * Modes and per-Session selections live in one JSON file under the DSH home;
 * they are host state, not model input, and this plugin never writes Session
 * events.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Prompt section name owned by this plugin; distinct from the persona section. */
const SECTION_NAME = 'user:mode';

/** Placement right after the deployment persona and before policy sections. */
const SECTION_ORDER = 250;

/** Route the composer control uses; the Client half carries the same paths. */
const CATALOG_ROUTE = '/agent-modes/catalog';
const SELECT_ROUTE = '/agent-modes/select';

/** Largest accepted request body. */
const MAX_BODY_BYTES = 4096;

/** Services this plugin needs. */
export const inject = ['systemPrompt', 'commands', 'tools', 'webServer', 'connection'];

/**
 * @param {unknown} value - candidate mode record.
 * @returns {boolean} whether the record matches the stored shape.
 */
function isMode(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.id === 'string'
    && typeof value.name === 'string'
    && typeof value.prompt === 'string';
}

/**
 * Read the persisted state, tolerating a missing or damaged file.
 * @param {string} file - absolute state path.
 * @param {(message: string) => void} warn - diagnostic sink.
 * @returns {{version: number, modes: Array<object>, selections: Record<string, string>}} state.
 */
async function readState(file, warn) {
  const empty = { version: 1, modes: [], selections: {} };
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') warn(`agent-modes: cannot read ${file}: ${String(error?.message ?? error)}`);
    return empty;
  }
  try {
    const parsed = JSON.parse(text);
    const modes = Array.isArray(parsed?.modes) ? parsed.modes.filter(isMode) : [];
    const selections = {};
    if (parsed?.selections !== null && typeof parsed?.selections === 'object') {
      for (const [sessionId, modeId] of Object.entries(parsed.selections)) {
        if (typeof modeId === 'string') selections[sessionId] = modeId;
      }
    }
    return { version: 1, modes, selections };
  } catch (error) {
    warn(`agent-modes: invalid JSON in ${file}, starting empty: ${String(error?.message ?? error)}`);
    return empty;
  }
}

/**
 * Resolve a mode by id or by case-insensitive name.
 * @param {Array<object>} modes - known modes.
 * @param {string} key - id or name.
 * @returns {object | undefined} the mode.
 */
function findMode(modes, key) {
  const wanted = key.trim().toLowerCase();
  return modes.find((mode) => mode.id === key)
    ?? modes.find((mode) => mode.name.trim().toLowerCase() === wanted);
}

/**
 * Read a JSON request body with a byte ceiling.
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {Promise<object | undefined>} parsed body.
 */
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {unknown} value - JSON payload.
 */
function sendJson(res, status, value) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(value));
}

/**
 * Register the mode library, the composer route and the human command.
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
    : join(home, 'agent-modes', 'state.json');

  /** @type {{version: number, modes: Array<object>, selections: Record<string, string>}} */
  let state = { version: 1, modes: [], selections: {} };
  /** Writes are serialized so two saves cannot interleave. */
  let writing = Promise.resolve();

  /** Persist the whole state atomically. */
  const persist = () => {
    const snapshot = JSON.stringify(state, null, 2);
    writing = writing.then(async () => {
      await mkdir(dirname(stateFile), { recursive: true });
      const temporary = `${stateFile}.${randomUUID()}.tmp`;
      await writeFile(temporary, snapshot, 'utf8');
      await rename(temporary, stateFile);
    }).catch((error) => {
      ctx.logger.warn('agent-modes: cannot persist modes', error);
    });
    return writing;
  };

  /**
   * The instruction text for one Session.
   * @param {string} sessionId - Session identity.
   * @returns {string} the active mode's prompt, or an empty string.
   */
  const promptFor = (sessionId) => {
    const modeId = state.selections[sessionId];
    if (modeId === undefined) return '';
    const mode = state.modes.find((entry) => entry.id === modeId);
    return mode?.prompt ?? '';
  };

  /**
   * Select (or clear) the mode of one Session.
   * @param {string} sessionId - Session identity.
   * @param {string | null} modeId - mode id, or null to clear.
   * @returns {Promise<string | null>} the committed selection.
   */
  const selectMode = async (sessionId, modeId) => {
    if (modeId === null) delete state.selections[sessionId];
    else state.selections[sessionId] = modeId;
    await persist();
    return modeId;
  };

  /**
   * Save one mode, replacing a mode with the same name.
   * @param {{id?: string, name: string, description?: string, prompt: string}} input - mode fields.
   * @returns {Promise<object>} the stored mode.
   */
  const saveMode = async ({ id, name, description, prompt }) => {
    const trimmedName = name.trim();
    if (trimmedName === '') throw new Error('mode name must not be empty');
    if (prompt.trim() === '') throw new Error('mode prompt must not be empty');
    const existing = state.modes.find((mode) => (id !== undefined && mode.id === id)
      || (id === undefined && mode.name.trim().toLowerCase() === trimmedName.toLowerCase()));
    const record = {
      id: existing?.id ?? randomUUID(),
      name: trimmedName,
      ...(description === undefined || description.trim() === '' ? {} : { description: description.trim() }),
      prompt,
      updatedAt: Date.now(),
    };
    state.modes = existing === undefined
      ? [...state.modes, record]
      : state.modes.map((mode) => (mode.id === existing.id ? record : mode));
    await persist();
    return record;
  };

  /**
   * Delete one mode; Sessions that selected it stop receiving its text.
   * @param {string} key - id or name.
   * @returns {Promise<object | undefined>} the removed mode.
   */
  const deleteMode = async (key) => {
    const mode = findMode(state.modes, key);
    if (mode === undefined) return undefined;
    state.modes = state.modes.filter((entry) => entry.id !== mode.id);
    for (const [sessionId, modeId] of Object.entries(state.selections)) {
      if (modeId === mode.id) delete state.selections[sessionId];
    }
    await persist();
    return mode;
  };

  /** Section disposers keyed by Session, owned by this plugin. */
  const sections = new Map();

  ctx.effect(() => () => {
    for (const dispose of sections.values()) {
      try {
        dispose();
      } catch (error) {
        ctx.logger.warn('agent-modes: section disposal failed', error);
      }
    }
    sections.clear();
  }, 'agent-modes: prompt sections');

  // Each Agent gets the section only while it is live; the text function reads
  // the current selection, so a switch applies from the next assembled prompt.
  ctx.on('agent/created', ({ agent }) => {
    const sessionId = agent.id;
    if (sections.has(agent)) return;
    if (state.selections[sessionId] === undefined) {
      const parent = agent.session.header.parentSession;
      if (parent !== undefined && state.selections[parent] !== undefined) {
        state.selections[sessionId] = state.selections[parent];
        void persist();
      }
    }
    const dispose = agent.ctx.effect(() => agent.ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: () => promptFor(sessionId),
    }), 'agent-modes: session mode section');
    sections.set(agent, dispose);
  });

  ctx.on('agent/disposed', ({ agent }) => {
    const dispose = sections.get(agent);
    if (dispose === undefined) return;
    sections.delete(agent);
    try {
      dispose();
    } catch (error) {
      ctx.logger.warn('agent-modes: section disposal failed', error);
    }
  });

  ctx.commands.register({
    name: 'mode',
    description: 'Switch this session\'s prompt mode',
    input: { hint: '[name | off | list]' },
    handler: ({ agent, rawInput }) => {
      const argument = rawInput.trim();
      if (argument === '' || argument === 'list') {
        if (state.modes.length === 0) return { kind: 'success', text: 'No prompt modes saved yet.' };
        const active = state.selections[agent.id];
        const lines = state.modes.map((mode) => `${mode.id === active ? '*' : ' '} ${mode.name}`);
        return { kind: 'success', text: `Prompt modes:\n${lines.join('\n')}\n\n/mode <name> to switch, /mode off to clear.` };
      }
      if (argument === 'off' || argument === 'none') {
        void selectMode(agent.id, null);
        return { kind: 'success', text: 'Prompt mode cleared.' };
      }
      const mode = findMode(state.modes, argument);
      if (mode === undefined) return { kind: 'error', text: `Unknown mode: ${argument}` };
      void selectMode(agent.id, mode.id);
      return { kind: 'success', text: `Prompt mode: ${mode.name}` };
    },
  });

  ctx.tools.register({
    name: 'mode_save',
    description: [
      'Save, list or delete reusable session prompt modes.',
      'A mode is a named instruction text added to one session\'s system prompt; the user switches it with the composer control or /mode.',
      'Use action "save" when the user asks to remember an instruction as a named mode, "list" to show the library, "delete" to remove one.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['save', 'list', 'delete'], required: true, description: 'Operation to perform.' },
        name: { type: 'string', description: 'Mode name for save or delete.' },
        prompt: { type: 'string', description: 'Instruction text added to the system prompt (save only).' },
        description: { type: 'string', description: 'Optional one-line explanation (save only).' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          message: { type: 'string', required: true },
          modes: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'message'],
      },
      render(_args, value) {
        const lines = [String(value?.message ?? '')];
        if (Array.isArray(value?.modes) && value.modes.length > 0) lines.push(`Saved modes: ${value.modes.join(', ')}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const action = String(args?.action ?? '');
      if (action === 'list') {
        return {
          ok: true,
          message: state.modes.length === 0 ? 'No prompt modes saved.' : 'Saved prompt modes.',
          modes: state.modes.map((mode) => mode.name),
        };
      }
      if (action === 'delete') {
        const name = String(args?.name ?? '');
        const removed = await deleteMode(name);
        return removed === undefined
          ? { ok: false, message: `No prompt mode named ${name}.` }
          : { ok: true, message: `Deleted prompt mode ${removed.name}.`, modes: state.modes.map((mode) => mode.name) };
      }
      if (action !== 'save') return { ok: false, message: `Unknown action: ${action}` };
      try {
        const saved = await saveMode({
          name: String(args?.name ?? ''),
          prompt: String(args?.prompt ?? ''),
          ...(typeof args?.description === 'string' ? { description: args.description } : {}),
        });
        return { ok: true, message: `Saved prompt mode ${saved.name}.`, modes: state.modes.map((mode) => mode.name) };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
  });

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CATALOG_ROUTE,
    handler: async (req, res) => {
      const rejection = ctx.connection.requestRejection(req);
      if (rejection !== undefined) {
        res.statusCode = rejection;
        res.end();
        return;
      }
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        res.statusCode = 405;
        res.end();
        return;
      }
      const sessionId = new URL(String(req.url), 'http://localhost').searchParams.get('sessionId') ?? '';
      sendJson(res, 200, {
        modes: state.modes.map((mode) => ({ id: mode.id, name: mode.name, description: mode.description ?? null })),
        selectedId: state.selections[sessionId] ?? null,
      });
    },
  }), `agent-modes: GET ${CATALOG_ROUTE}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SELECT_ROUTE,
    handler: async (req, res) => {
      const rejection = ctx.connection.requestRejection(req);
      if (rejection !== undefined) {
        res.statusCode = rejection;
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        res.statusCode = 405;
        res.end();
        return;
      }
      const body = await readBody(req);
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
      const modeId = body?.modeId === null ? null : typeof body?.modeId === 'string' ? body.modeId : undefined;
      if (sessionId === '' || modeId === undefined) {
        sendJson(res, 400, { selectedId: null });
        return;
      }
      if (modeId !== null && state.modes.every((mode) => mode.id !== modeId)) {
        sendJson(res, 404, { selectedId: state.selections[sessionId] ?? null });
        return;
      }
      const selectedId = await selectMode(sessionId, modeId);
      sendJson(res, 200, { selectedId });
    },
  }), `agent-modes: POST ${SELECT_ROUTE}`);

  // Read the library before the routes answer; failure keeps the plugin useful
  // with an empty library instead of refusing to start.
  ctx.effect(() => {
    let live = true;
    readState(stateFile, (message) => ctx.logger.warn(message)).then((loaded) => {
      if (!live) return;
      state = loaded;
    });
    return () => {
      live = false;
    };
  }, 'agent-modes: state load');
}
