/**
 * Host half of the next-input suggestion: after a turn settles, one small model
 * call predicts what the person is likely to send next.
 *
 * The browser asks through a same-origin route (`POST /next-input/suggest`),
 * guarded by the composition's connection trust fence — the same pattern the
 * shipped open-in-app routes use. Suggestions never enter the Session log, the
 * transcript, or the Trajectory ledger: they are UI state, not conversation.
 */
import { resolveConfig } from './config.js';

/** Route the composer chip posts to; the Client half carries the same string. */
const ROUTE = '/next-input/suggest';

/** Largest accepted request body; the body is one session id. */
const MAX_BODY_BYTES = 4096;

/** Services required by the suggestion route. */
export const inject = ['webServer', 'connection', 'agents', 'llm'];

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
 * Read the last human prompt, the last reply, and the route that produced it.
 * @param agent - live Agent whose Session is read.
 * @returns the context for the predicting call.
 */
function readContext(agent) {
  const session = agent.session;
  const nodes = session.surface.nodes;
  let user = '';
  let assistant = '';
  let selection;
  for (const seq of nodes.toReversed()) {
    const event = session.eventAt(seq);
    if (event === undefined) continue;
    if (selection === undefined && event.type === 'request/header') {
      const config = event.data.header?.config;
      if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
        selection = { provider: config.provider, model: config.model };
      }
    }
    if (assistant === '' && event.type === 'assistant/message') {
      assistant = messageText(event.data.message);
    }
    if (user === '' && event.type === 'user/message' && event.data.source?.kind === 'user') {
      user = messageText(event.data);
    }
    if (user !== '' && assistant !== '' && selection !== undefined) break;
  }
  return { user, assistant, selection };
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
      maxTokens: 64,
      temperature: 0.3,
      signal: controller.signal,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
    let text = '';
    for await (const chunk of ctx.llm.stream(options)) {
      if (chunk.type === 'text-delta') text += chunk.text;
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') break;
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
 * Predict the next human input for one Session.
 * @param ctx - Host context.
 * @param config - resolved configuration.
 * @param sessionId - Session whose tail is read.
 * @returns the suggestion, or an empty string.
 */
async function suggest(ctx, config, sessionId) {
  const agent = ctx.agents.get(sessionId);
  if (agent === undefined) return '';
  const context = readContext(agent);
  if (context.assistant === '') return '';
  const fallback = ctx.get('agentDefaultModel')?.currentSelection();
  const selection = context.selection ?? (fallback?.provider && fallback?.model
    ? { provider: fallback.provider, model: fallback.model }
    : undefined);
  if (selection === undefined) return '';
  const prompt = [
    context.user === '' ? '(the person started this session)' : `LAST HUMAN REQUEST:\n${tail(context.user, 600)}`,
    `LAST AGENT REPLY:\n${tail(context.assistant, 1400)}`,
    'Propose the single most likely next human input.',
  ].join('\n\n');
  const text = await complete(ctx, config, selection, prompt);
  const suggestion = clean(text, config.maxChars);
  if (suggestion === '') return '';
  if (context.user !== '' && suggestion.toLowerCase() === context.user.trim().toLowerCase()) return '';
  return suggestion;
}

/**
 * Register the suggestion route.
 * @param ctx - Host context.
 * @param raw - the row's config mapping.
 */
export function apply(ctx, raw) {
  const config = resolveConfig(raw);
  /** One in-flight prediction per Session; concurrent asks share it. */
  const inFlight = new Map();

  const predict = (sessionId) => {
    const pending = inFlight.get(sessionId);
    if (pending !== undefined) return pending;
    const job = suggest(ctx, config, sessionId)
      .catch((error) => {
        ctx.logger.warn('next-input: suggestion failed', error);
        return '';
      })
      .finally(() => inFlight.delete(sessionId));
    inFlight.set(sessionId, job);
    return job;
  };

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
      sendJson(res, 200, { suggestion: await predict(sessionId) });
    },
  }), `next-input: POST ${ROUTE}`);
}
