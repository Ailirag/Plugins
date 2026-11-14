/**
 * Host half of the next-input suggestion: one small model call predicts what the
 * person is likely to send next — after a turn settles, and when a conversation
 * is reopened with an empty composer.
 *
 * Predictions are cached per Session and kept on disk, so reopening a
 * conversation (even after a restart) shows the saved hint without paying for
 * another model call. A cached hint is served only while the Session's tail is
 * unchanged; a new turn makes it stale and the next request regenerates it.
 *
 * The browser asks through same-origin routes (`POST /next-input/suggest` and
 * `POST /next-input/dismiss`), guarded by the composition's connection trust
 * fence — the same pattern the shipped open-in-app routes use. Suggestions never
 * enter the Session log, the transcript, or the Trajectory ledger: they are UI
 * state, not conversation.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveConfig } from './config.js';

/** Route the composer chip posts to; the Client half carries the same string. */
const ROUTE = '/next-input/suggest';

/** Route that drops one Session's saved hint; the Client half carries the same string. */
const DISMISS_ROUTE = '/next-input/dismiss';

/** Largest accepted request body; the body is one session id and a reason. */
const MAX_BODY_BYTES = 4096;

/** Saved hints kept on disk, newest first; older Sessions are forgotten. */
const MAX_HINTS = 200;

/** Delay before a changed hint table reaches the disk. */
const SAVE_DELAY_MS = 1500;

/** Durable hint cache: `{ [sessionId]: { text, tail, at } }`. */
const HINTS_FILE = join(homedir(), '.dsh', 'next-input', 'hints.json');

/** Services required by the suggestion route. */
export const inject = ['webServer', 'connection', 'agents', 'sessions', 'llm'];

/**
 * Instruction for the predicting call. Written in English and asking for the
 * conversation's own language, because the transcript may be in any language.
 */
const SYSTEM = [
  'You predict the next message a person will send in a chat with a coding agent.',
  'You see the last human request and the agent reply.',
  'Answer with exactly one short next input: a reply in the person\'s voice, or a slash command with its argument.',
  'Rules: one line, no quotes, no explanation, no prefix; at most 80 characters;',
  'use the same language as the conversation; prefer the concrete next step over a generic acknowledgment.',
].join(' ');

/**
 * Read the buffered JSON body of one request.
 * @param req - incoming HTTP request.
 * @returns the parsed body, or undefined when it is not a small JSON object.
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
 * Answer one JSON response.
 * @param res - outgoing HTTP response.
 * @param status - HTTP status.
 * @param value - JSON body.
 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

/**
 * Join the text blocks of one message.
 * @param message - durable message.
 * @returns trimmed text.
 */
function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/**
 * Keep the tail of a long text, where the answer's ending lives.
 * @param text - full text.
 * @param limit - maximum characters.
 * @returns the trimmed tail.
 */
function tail(text, limit) {
  return text.length <= limit ? text : text.slice(text.length - limit).trimStart();
}

/**
 * The Session a request is about: the live Agent's, else the loaded store's.
 * @param ctx - Host context.
 * @param sessionId - Session id from the request.
 * @returns the Session, or undefined when it is neither live nor loaded.
 */
function sessionOf(ctx, sessionId) {
  const agent = ctx.agents.get(sessionId);
  if (agent !== undefined) return agent.session;
  return ctx.sessions.get(sessionId);
}

/**
 * The last surface node of a Session: the marker a cached hint belongs to.
 * @param session - Session being predicted for.
 * @returns the highest surface sequence, or -1 for an empty surface.
 */
function sessionTail(session) {
  const nodes = session.surface.nodes;
  const last = nodes.length === 0 ? undefined : nodes[nodes.length - 1];
  return Number.isInteger(last) ? last : -1;
}

/**
 * Read the last human prompt and the last reply from the Session surface.
 * @param session - Session whose surface is read.
 * @returns the transcript extract for the predicting call.
 */
function readContext(session) {
  const nodes = session.surface.nodes;
  let user = '';
  let assistant = '';
  for (const seq of nodes.toReversed()) {
    const event = session.eventAt(seq);
    if (event === undefined) continue;
    if (assistant === '' && event.type === 'assistant/message') {
      assistant = messageText(event.data.message);
    }
    if (user === '' && event.type === 'user/message' && event.data.source?.kind === 'user') {
      user = messageText(event.data);
    }
    if (user !== '' && assistant !== '') break;
  }
  return { user, assistant };
}

/**
 * The route that produced the Session's conversation. `request/header` events
 * never enter the surface, so the folded header is the only source: it is the
 * header the NEXT request will be compared against.
 * @param session - Session whose route is read.
 * @returns provider and model, or undefined before the first request.
 */
function selectionFor(session) {
  try {
    const config = session.requestHeader()?.config;
    if (typeof config?.provider !== 'string' || typeof config?.model !== 'string') return undefined;
    return { provider: config.provider, model: config.model };
  } catch {
    return undefined;
  }
}

/**
 * Pick the cheapest advertised reasoning effort for a suggestion call.
 * @param ctx - Host context.
 * @param selection - provider and model of the Session.
 * @param signal - cancellation.
 * @returns an effort id, or undefined when the model advertises none.
 */
async function cheapEffort(ctx, selection, signal) {
  try {
    const info = await ctx.llm.resolveModelInfo(selection.provider, selection.model, signal);
    const efforts = info?.reasoning?.efforts ?? [];
    const cheap = efforts.find((entry) => ['none', 'off', 'minimal'].includes(entry.id))
      ?? efforts.find((entry) => entry.id === 'low');
    return cheap?.id;
  } catch {
    return undefined;
  }
}

/**
 * Run one non-streaming completion and return its text.
 * @param ctx - Host context.
 * @param config - resolved configuration.
 * @param selection - provider and model.
 * @param prompt - the transcript extract.
 * @returns the raw completion text.
 */
async function complete(ctx, config, selection, prompt) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('suggestion timed out')), config.timeoutMs);
  timer.unref?.();
  try {
    const reasoningEffort = await cheapEffort(ctx, selection, controller.signal);
    const options = {
      provider: selection.provider,
      model: selection.model,
      system: SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: Math.max(64, config.maxChars),
      // ChatGPT Codex Responses rejects the temperature parameter.
      ...(selection.provider === 'openai-codex' ? {} : { temperature: 0.3 }),
      signal: controller.signal,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
    let text = '';
    for await (const chunk of ctx.llm.stream(options)) {
      if (chunk.type === 'text-delta') text += chunk.text;
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
        // Do not return an empty suggestion silently when the provider failed.
        throw new Error('suggestion provider returned an error');
      }
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalize one completion into a single insertable line.
 * @param text - raw completion.
 * @param maxChars - maximum accepted length.
 * @returns the cleaned suggestion, or an empty string when unusable.
 */
function clean(text, maxChars) {
  const line = text
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[«»"'`“”]+/, '')
    .replace(/[«»"'`“”]+$/, '')
    .trim();
  if (line === '') return '';
  if (line.length <= maxChars) return line;
  const cut = line.slice(0, maxChars);
  const boundary = cut.lastIndexOf(' ');
  return (boundary > maxChars * 0.6 ? cut.slice(0, boundary) : cut).trimEnd();
}

/**
 * Load the durable hint cache, ignoring a missing or unreadable file.
 * @param ctx - Host context.
 * @returns the in-memory hint table.
 */
function loadHints(ctx) {
  const hints = new Map();
  let raw;
  try {
    raw = readFileSync(HINTS_FILE, 'utf8');
  } catch {
    return hints;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return hints;
    for (const [sessionId, value] of Object.entries(parsed)) {
      if (value === null || typeof value !== 'object') continue;
      if (typeof value.text !== 'string' || value.text === '') continue;
      hints.set(sessionId, {
        text: value.text,
        tail: Number.isInteger(value.tail) ? value.tail : -1,
        at: Number.isFinite(value.at) ? value.at : 0,
      });
    }
  } catch (error) {
    ctx.logger.warn('next-input: hint cache is unreadable, starting empty', error);
  }
  return hints;
}

/**
 * Write the hint cache atomically, keeping the newest entries — in memory too, so
 * a long-lived process cannot grow the table without bound.
 * @param ctx - Host context.
 * @param hints - the in-memory hint table.
 */
function saveHints(ctx, hints) {
  const ranked = [...hints.entries()].sort((a, b) => b[1].at - a[1].at);
  const newest = ranked.slice(0, MAX_HINTS);
  for (const [sessionId] of ranked.slice(MAX_HINTS)) hints.delete(sessionId);
  const body = `${JSON.stringify(Object.fromEntries(newest), null, 2)}\n`;
  try {
    mkdirSync(dirname(HINTS_FILE), { recursive: true });
    const temp = `${HINTS_FILE}.${process.pid}.tmp`;
    writeFileSync(temp, body, 'utf8');
    renameSync(temp, HINTS_FILE);
  } catch (error) {
    ctx.logger.warn('next-input: could not save the hint cache', error);
  }
}

/**
 * Predict the next human input for one Session, serving the saved hint while the
 * Session tail is unchanged.
 *
 * `retry` means the Session is not loaded yet: the only safe answer is to ask
 * again in a moment, never to paint a hint that cannot be checked against the
 * conversation.
 * @param ctx - Host context.
 * @param config - resolved configuration.
 * @param state - hint table, writer and dismissal tombstones.
 * @param sessionId - Session whose tail is read.
 * @param generate - whether a cache miss may call the model.
 * @param startedAt - when the request began, to detect a dismissal meanwhile.
 * @returns the suggestion plus whether the Client should retry.
 */
async function suggest(ctx, config, state, sessionId, generate, startedAt) {
  const cached = state.hints.get(sessionId);
  const session = sessionOf(ctx, sessionId);
  if (session === undefined) return { suggestion: '', retry: true };
  const tailSeq = sessionTail(session);
  if (cached !== undefined && cached.tail === tailSeq) return { suggestion: cached.text, retry: false };
  if (!generate) return { suggestion: '', retry: false };
  const context = readContext(session);
  if (context.assistant === '') return { suggestion: '', retry: false };
  const fallback = ctx.get('agentDefaultModel')?.currentSelection();
  const selection = selectionFor(session) ?? (fallback?.provider && fallback?.model
    ? { provider: fallback.provider, model: fallback.model }
    : undefined);
  if (selection === undefined) return { suggestion: '', retry: false };
  const prompt = [
    context.user === '' ? '(the person started this session)' : `LAST HUMAN REQUEST:\n${tail(context.user, 600)}`,
    `LAST AGENT REPLY:\n${tail(context.assistant, 1400)}`,
    'Propose the single most likely next human input.',
  ].join('\n\n');
  const text = await complete(ctx, config, selection, prompt);
  const suggestion = clean(text, config.maxChars);
  if (suggestion === '') return { suggestion: '', retry: false };
  if (context.user !== '' && suggestion.toLowerCase() === context.user.trim().toLowerCase()) {
    return { suggestion: '', retry: false };
  }
  // A turn that started, or a dismissal that happened, while the model was
  // answering makes this prediction stale; drop it instead of painting a reply
  // to the previous exchange.
  if (sessionTail(session) !== tailSeq) return { suggestion: '', retry: false };
  if ((state.dismissedAt.get(sessionId) ?? 0) >= startedAt) return { suggestion: '', retry: false };
  state.hints.set(sessionId, { text: suggestion, tail: tailSeq, at: Date.now() });
  state.persist();
  return { suggestion, retry: false };
}

/**
 * Register the suggestion routes.
 * @param ctx - Host context.
 * @param raw - the row's config mapping.
 */
export function apply(ctx, raw) {
  const config = resolveConfig(raw);
  const hints = loadHints(ctx);
  /** When each Session's hint was dropped; an older request must not resurrect it. */
  const dismissedAt = new Map();

  /** Debounced write of the hint table. */
  let saveTimer;
  const persist = () => {
    if (saveTimer !== undefined) return;
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      saveHints(ctx, hints);
    }, SAVE_DELAY_MS);
    saveTimer.unref?.();
  };
  ctx.effect(() => () => {
    if (saveTimer === undefined) return;
    clearTimeout(saveTimer);
    saveTimer = undefined;
    saveHints(ctx, hints);
  });

  const state = { hints, persist, dismissedAt };

  /**
   * Run one prediction. The Client half already shares an identical ask, and a
   * job started before a new turn must never be reused after it, so no host-side
   * in-flight table is kept.
   * @param sessionId - Session to predict for.
   * @param generate - whether a cache miss may call the model.
   * @param startedAt - when the request began.
   * @returns the suggestion plus whether the Client should retry.
   */
  const predict = (sessionId, generate, startedAt) => suggest(ctx, config, state, sessionId, generate, startedAt)
    .catch((error) => {
      ctx.logger.warn('next-input: suggestion failed', error);
      return { suggestion: '', retry: false };
    });

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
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
      if (!config.enabled) {
        sendJson(res, 200, { suggestion: '' });
        return;
      }
      const body = await readBody(req);
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
      if (sessionId === '') {
        sendJson(res, 400, { suggestion: '' });
        return;
      }
      // An `open` request may only serve the saved hint when predicting on open
      // is switched off; a `turn` request is always allowed to call the model.
      const generate = body?.reason !== 'open' || config.predictOnOpen;
      const result = await predict(sessionId, generate, Date.now());
      sendJson(res, 200, result.retry ? { suggestion: '', retry: true } : { suggestion: result.suggestion });
    },
  }), `next-input: POST ${ROUTE}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DISMISS_ROUTE,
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
      if (sessionId === '') {
        sendJson(res, 400, { ok: false });
        return;
      }
      dismissedAt.set(sessionId, Date.now());
      if (hints.delete(sessionId)) persist();
      sendJson(res, 200, { ok: true });
    },
  }), `next-input: POST ${DISMISS_ROUTE}`);
}
