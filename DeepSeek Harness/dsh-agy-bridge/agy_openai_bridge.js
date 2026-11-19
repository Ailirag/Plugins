#!/usr/bin/env node
// agy_openai_bridge.js — OpenAI-compatible HTTP bridge over `agy acp --stdio` (Google Antigravity subscription).
// Uses the Antigravity CLI (Agent Client Protocol), without token interception.
//
//   GET  /health            -> service status
//   GET  /v1/models         -> OpenAI-style model list (from a live agy session)
//   POST /v1/chat/completions -> chat completions, stream (SSE) and non-stream,
//                                tool_calls emulated via an experimental JSON protocol.
//                                One persistent ACP session per client conversation: only new messages
//                                are sent; context above the per-message ACP limit is loaded in parts.
//
// Env:
//   AGY_BRIDGE_PORT   (default 8399)
//   AGY_BRIDGE_KEY    optional; if set, requests must send `Authorization: Bearer <key>`
//   AGY_EXE           optional override of the agy path
//   AGY_BRIDGE_TURN_TIMEOUT_MS (default 300000)
//
// Explicit effort selects the corresponding suffixed ACP model ID.

'use strict';
const { spawn } = require('child_process');
const http = require('http');
const readline = require('readline');
const crypto = require('crypto');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.AGY_BRIDGE_PORT || 8399);
const API_KEY = process.env.AGY_BRIDGE_KEY || '';
const AGY_EXE = process.env.AGY_EXE || (process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
  : 'agy'); // macOS/Linux: resolved via PATH
const TURN_TIMEOUT_MS = Number(process.env.AGY_BRIDGE_TURN_TIMEOUT_MS || 300000);
const REQUEST_TIMEOUT_MS = Number(process.env.AGY_BRIDGE_REQUEST_TIMEOUT_MS || 240000);
if (!Number.isSafeInteger(REQUEST_TIMEOUT_MS) || REQUEST_TIMEOUT_MS < 1 || REQUEST_TIMEOUT_MS > 2147483647) throw new Error('Invalid request timeout');
const SESSION_IDLE_MS = 30 * 60 * 1000;
// Native agy tools run inside this directory. Keep it empty and isolated from real workspaces:
// the client's (DSH) permission presets do not apply to agy's own tools.
const WORKDIR = process.env.AGY_BRIDGE_WORKDIR || path.join(os.tmpdir(), 'agy-bridge-workspace');
require('fs').mkdirSync(WORKDIR, { recursive: true });
// `--sandbox` enables agy terminal restrictions; set AGY_BRIDGE_SANDBOX=0 only for diagnostics.
const SANDBOX = process.env.AGY_BRIDGE_SANDBOX !== '0';
const MODELS_CACHE_MS = 10 * 60 * 1000;
const METRICS = process.env.AGY_BRIDGE_METRICS === '1';
const ACTIVE_SCOPES = new Map(); // status only; never expose prompt or ACP session identity

// ---------------------------------------------------------------- agy ACP client

class AgySession {
  constructor(model) {
    this.model = model;            // exact requested ACP model ID
    this.busy = true;               // reserve pool slot before connecting
    this.child = null;
    this.acpSessionId = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';              // text accumulated for the in-flight prompt
    this.onText = null;            // streaming callback (delta) or null
    this.resolvePrompt = null;
    this.rejectPrompt = null;
    this.closed = false;
    this.lastUsed = Date.now();
    this.availableModels = null;
  }

  start() {
    const args = ['acp', '--stdio'];
    if (SANDBOX) args.push('--sandbox');
    this.child = spawn(AGY_EXE, args, { cwd: WORKDIR, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.on('error', err => this._die(err));
    this.child.stdin.on('error', err => this._die(err));
    this.child.on('exit', code => this._die(new Error(`agy exited (code ${code})`)));
    this.child.stderr.on('data', () => { /* agy diagnostics; keep off stdout */ });
    const rl = readline.createInterface({ input: this.child.stdout });
    rl.on('line', line => this._onLine(line));
    return this._rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
  }

  _onLine(line) {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg.method && msg.id !== undefined) {
      // Cancel permission requests; this does not sandbox the native agent.
      if (msg.method === 'session/request_permission') {
        this._write({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
      } else {
        this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported' } });
      }
      return;
    }
    if (msg.method) {
      const u = (msg.params || {}).update || {};
      if (u.content && typeof u.content.text === 'string') {
        if (u.sessionUpdate === 'agent_message_chunk') {
          if (!this.receivedText && u.content.text.length) this.onFirstText?.();
          this.receivedText = (this.receivedText || 0) + u.content.text.length;
          this.buffer += u.content.text; // keep the exact answer for the continuation fingerprint
          if (this.onText) this.onText(u.content.text);
        } else if (u.sessionUpdate === 'agent_thought_chunk' && this.onThought) {
          this.onThought(u.content.text);
        }
      }
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (p) { this.pending.delete(msg.id); msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result); }
    }
  }

  _write(frame) { if (this.child && this.child.stdin.writable) this.child.stdin.write(JSON.stringify(frame) + '\n'); }

  _rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => { this._die(new Error(`${method} timeout`)); }, TURN_TIMEOUT_MS);
      this.pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
      this._write({ jsonrpc: '2.0', id, method, params });
    });
  }

  async connect() {
    await this.start();
    const s = await this._rpc('session/new', { cwd: WORKDIR, mcpServers: [] });
    this.acpSessionId = s.sessionId;
    this.availableModels = (s.models && s.models.availableModels) || [];
    if (this.model) await this.setModel(this.model);
  }

  async setModel(model) {
    // agy ACP accepts a flat model ID. Never strip an explicit effort or retry a different ID.
    const result = await this._rpc('session/set_config_option', { sessionId: this.acpSessionId, configId: 'model', value: model });
    const options = Array.isArray(result?.configOptions) ? result.configOptions : [];
    const effective = options.find(option => option?.id === 'model')?.currentValue;
    const thought = options.find(option => option?.id === 'thought_level')?.currentValue;
    const suffix = model.match(/-(low|medium|high|xhigh)$/i);
    // ACP 1.5.12 accepts a suffixed ID but reports base model and thought level separately.
    const combined = typeof effective === 'string' && typeof thought === 'string' ? `${effective}-${thought}` : null;
    if (suffix && (typeof effective !== 'string' || (effective !== model && combined !== model))) {
      throw new Error('ACP did not confirm the requested model and effort');
    }
    this.model = model;
    this.effectiveModel = effective === model ? effective : combined || effective || null;
  }

  promptTurn(text, { onDelta, onThought, onFirstText } = {}) {
    this.onFirstText = onFirstText;
    this.buffer = '';
    this.receivedText = 0;
    this.onText = onDelta || null;
    this.onThought = onThought || null;
    return this._rpc('session/prompt', {
      sessionId: this.acpSessionId,
      prompt: [{ type: 'text', text }],
    }).then(result => {
      return { text: this.buffer, receivedText: this.receivedText, stopReason: result && result.stopReason };
    }).finally(() => { this.onText = null; this.onThought = null; this.onFirstText = null; this.buffer = ''; });
  }

  _finish(err) {
    const res = this.resolvePrompt, rej = this.rejectPrompt;
    this.resolvePrompt = this.rejectPrompt = null;
    if (res && err) rej(err);
  }

  _die(err) {
    if (this.closed) return;
    this.closed = true;
    SESSIONS.forEach((v, k) => { if (v === this) SESSIONS.delete(k); });
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this._finish(err);
    try { this.child && this.child.kill(); } catch { /* */ }
  }

  destroy() { this._die(new Error('ACP session closed')); }
}

// ---------------------------------------------------------------- session pool

const SESSIONS = new Map(); // key -> AgySession (persistent per client conversation)
const MAX_SESSIONS = Number(process.env.AGY_BRIDGE_MAX_SESSIONS || 8);

function evictIdleSession() {
  let oldest = null;
  for (const [k, s] of SESSIONS) {
    if (s.busy) continue;
    if (!oldest || s.lastUsed < oldest[1].lastUsed) oldest = [k, s];
  }
  if (!oldest) return false;
  SESSIONS.delete(oldest[0]);
  oldest[1].destroy();
  return true;
}

async function getSession(key, model, onReserved) {
  let s = SESSIONS.get(key);
  if (s && s.closed) { SESSIONS.delete(key); s = null; }
  if (!s) {
    if (SESSIONS.size >= MAX_SESSIONS && !evictIdleSession()) throw new Error('Bridge concurrent session limit reached');
    s = new AgySession(model);
    SESSIONS.set(key, s);
    onReserved?.(s);
    try { await s.connect(); }
    catch (e) { SESSIONS.delete(key); try { s.destroy(); } catch { /* */ } throw e; }
  }
  s.lastUsed = Date.now();
  return s;
}

// Idle reaper
setInterval(() => {
  const now = Date.now();
  for (const [k, s] of SESSIONS) {
    if (!s.busy && now - s.lastUsed > SESSION_IDLE_MS) { s.destroy(); SESSIONS.delete(k); }
  }
}, 60000).unref();

// ---------------------------------------------------------------- tool protocol

const TOOL_PROTOCOL = (toolsJson) => `You operate as an OpenAI-compatible chat endpoint behind a bridge. You have TOOLS available.

TOOL CALL FORMAT — follow strictly:
- To call one or more tools, respond with ONLY compact JSON (no prose, no markdown fences):
{"tool_calls":[{"id":"call_1","name":"<tool name>","arguments":{...}}]}
- "arguments" must be a JSON object matching the tool's parameters schema. Multiple calls = multiple array items.
- To answer the user without calling any tool, respond with ONLY:
{"message":"<your full answer to the user>"}
- Never mix plain text with the JSON envelope. Never wrap in code fences. Never call tools that are irrelevant to the request.

AVAILABLE TOOLS (JSON schema list):
${toolsJson}`;

function extractJson(text) {
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch { /* continue */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const slice = t.slice(start, end + 1);
    try { return JSON.parse(slice); } catch { /* continue */ }
  }
  return null;
}

// Check common schema constraints; this is not a complete JSON Schema validator.
// The client must still validate arguments and enforce its own permissions.
function checkArguments(value, schema, at = '$', depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 32) return;
  if (schema.enum && !schema.enum.some(v => JSON.stringify(v) === JSON.stringify(value))) throw new Error(`Tool argument ${at} is not an allowed value`);
  if (schema.type) {
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.includes(actual) && !(actual === 'number' && Number.isInteger(value) && types.includes('integer'))) throw new Error(`Tool argument ${at} has invalid type`);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const name of schema.required || []) if (!Object.hasOwn(value, name)) throw new Error(`Tool argument ${at}.${name} is required`);
    for (const [name, item] of Object.entries(value)) {
      const child = schema.properties && schema.properties[name];
      if (!child && schema.additionalProperties === false) throw new Error(`Tool argument ${at}.${name} is not allowed`);
      if (child) checkArguments(item, child, `${at}.${name}`, depth + 1);
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((item, i) => checkArguments(item, schema.items, `${at}[${i}]`, depth + 1));
}

// Only expose bytes inside a canonical {"message":"..."} string. Other shapes, including tool
// calls and fenced JSON, remain buffered. An incomplete or mixed envelope always fails closed.
function streamMessageEnvelope(emit) {
  let pending = '', emitted = '', mode = 'prefix';
  return {
    push(delta) {
      if (mode === 'done' || mode === 'buffer') return;
      pending += delta;
      if (mode === 'prefix') {
        const match = pending.match(/^\s*\{\s*"message"\s*:\s*"/);
        if (!match) {
          if (pending.length > 256 || /"tool_calls"/.test(pending)) { mode = 'buffer'; pending = ''; }
          return;
        }
        pending = pending.slice(match[0].length);
        mode = 'text';
      }
      let i = 0, ready = '';
      while (i < pending.length) {
        const c = pending[i];
        if (c === '"') { mode = 'done'; break; }
        if (c === '\\') {
          if (i + 1 >= pending.length) break;
          const width = pending[i + 1] === 'u' ? 6 : 2;
          if (i + width > pending.length) break;
          try { ready += JSON.parse('"' + pending.slice(i, i + width) + '"'); }
          catch { mode = 'done'; break; }
          i += width;
        } else {
          if (c.charCodeAt(0) < 32) { mode = 'done'; break; }
          ready += c;
          i++;
        }
      }
      // Preserve a UTF-16 surrogate pair even when the producer splits it across chunks.
      if (mode === 'text' && /[\uD800-\uDBFF]$/.test(ready)) {
        ready = ready.slice(0, -1);
        i -= pending.slice(i - 6, i).match(/^\\u[0-9a-f]{4}$/i) ? 6 : 1;
      }
      pending = mode === 'done' ? '' : pending.slice(i);
      if (ready) { emitted += ready; emit(ready); }
    },
    finish(raw) {
      if (!emitted) return false;
      let parsed;
      try { parsed = JSON.parse(raw); } catch { throw new Error('Incomplete streamed message envelope'); }
      if (mode !== 'done' || !parsed || Object.keys(parsed).length !== 1 || parsed.message !== emitted) {
        throw new Error('Invalid streamed message envelope');
      }
      return true;
    },
  };
}

function parseToolResponse(rawText, tools) {
  const obj = extractJson(rawText);
  if (obj && Array.isArray(obj.tool_calls) && obj.tool_calls.length) {
    const allowed = new Set(tools.filter(t => t && t.type === 'function' && t.function).map(t => t.function.name));
    const ids = new Set();
    const calls = obj.tool_calls.map((c, i) => {
      if (!c || !allowed.has(c.name)) throw new Error('Model requested an unknown tool');
      let args = c.arguments;
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { throw new Error('Tool arguments are not valid JSON'); } }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object');
      const definition = tools.find(t => t && t.type === 'function' && t.function && t.function.name === c.name);
      checkArguments(args, definition.function.parameters);
      const id = String(c.id || `call_${i + 1}`);
      if (ids.has(id)) throw new Error('Duplicate tool call id');
      ids.add(id);
      return { id, type: 'function', function: { name: c.name, arguments: JSON.stringify(args) } };
    });
    return { tool_calls: calls };
  }
  if (obj && typeof obj.message === 'string') return { content: obj.message };
  if (obj && Array.isArray(obj.message)) {
    const text = obj.message.filter(p => p && p.type === 'text').map(p => p.text).join('');
    if (text) return { content: text };
  }
  // Never expose an invalid or unrecognised JSON envelope as a user-facing answer.
  if (obj || /^\s*(?:\{|```)/.test(rawText)) throw new Error('Invalid tool response envelope');
  return { content: rawText };
}

// ---------------------------------------------------------------- openai request handling

function normContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(p => p && p.type === 'text').map(p => p.text).join('');
  return '';
}

// Each OpenAI message becomes a labelled text item; ACP does not preserve OpenAI role semantics.
function isSystem(m) { return m && (m.role === 'system' || m.role === 'developer'); }

function renderMessage(m) {
  const text = normContent(m.content);
  if (m.role === 'user') return `[USER]\n${text}`;
  if (m.role === 'tool') {
    const name = m.name || m.tool_call_id || 'tool';
    return `[TOOL]\nTOOL RESULT for "${name}" (${m.tool_call_id || 'n/a'}):\n${text}`;
  }
  if (m.role === 'assistant') {
    const calls = Array.isArray(m.tool_calls) ? `\nTool calls: ${JSON.stringify(m.tool_calls)}` : '';
    return `[ASSISTANT]\n${text}${calls}`;
  }
  return `[${String(m.role || 'unknown').toUpperCase()}]\n${text}`;
}

// Canonical form used to recognise a continuation of a conversation already held by an ACP session.
// Tool call ids and whitespace in JSON arguments are ignored: clients may re-serialise them.
function canonArgs(a) {
  if (typeof a !== 'string') return JSON.stringify(a === undefined ? null : a);
  try { return JSON.stringify(JSON.parse(a)); } catch { return a; }
}
function canonMessage(m) {
  return JSON.stringify([
    m.role, normContent(m.content),
    Array.isArray(m.tool_calls) ? m.tool_calls.map(c => [c && c.function && c.function.name, canonArgs(c && c.function && c.function.arguments)]) : null,
    m.tool_call_id || null,
  ]);
}
function hashOf(parts) {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(String(p)).update('\u0000');
  return h.digest('hex');
}

// Measured 11.11.2026 via agy ACP (gemini-3.8-flash): a single 155 KB message was answered with all
// markers (start/middle/end) intact; 206/258/309 KB single messages returned an empty assistant message,
// also when split into several text blocks of one message. One session holding 2 x 120 KB sent in
// separate turns recalled both markers. So the limit is per ACP message, not per session:
// the bridge keeps a session per conversation, sends only new messages, and loads large context in parts.
const PROMPT_MAX_BYTES = Number(process.env.AGY_BRIDGE_PROMPT_MAX_BYTES || 144 * 1024);
if (!Number.isSafeInteger(PROMPT_MAX_BYTES) || PROMPT_MAX_BYTES < 4096) throw new Error('Invalid AGY_BRIDGE_PROMPT_MAX_BYTES');
const MAX_TOTAL_BYTES = Number(process.env.AGY_BRIDGE_MAX_TOTAL_BYTES || 4 * 1024 * 1024);
const CHUNK_RESERVE = 1024; // room for the part header added to every chunk
const SEP = '\n\n---\n\n';
const TOOL_REMINDER = 'BRIDGE REMINDER: reply using the TOOL CALL FORMAT JSON envelope defined earlier: {"tool_calls":[...]} or {"message":"..."}.';
const NO_TOOLS_NOTE = 'BRIDGE NOTE: tools are unavailable for this reply. Answer with plain text, without the JSON envelope.';

function splitBytes(text, max) {
  const buf = Buffer.from(text, 'utf8');
  const out = [];
  let start = 0;
  while (start < buf.length) {
    let end = Math.min(start + max, buf.length);
    while (end < buf.length && end > start && (buf[end] & 0xC0) === 0x80) end--; // UTF-8 boundary
    out.push(buf.subarray(start, end).toString('utf8'));
    start = end;
  }
  return out;
}

// Greedy packing of rendered items into chunks of at most `max` UTF-8 bytes; oversized items are split.
function chunkParts(parts, max) {
  const chunks = [];
  let cur = '';
  for (const part of parts.filter(p => p && p.trim())) {
    const pieces = Buffer.byteLength(part, 'utf8') > max ? splitBytes(part, max) : [part];
    for (const piece of pieces) {
      const next = cur ? cur + SEP + piece : piece;
      if (Buffer.byteLength(next, 'utf8') <= max) cur = next;
      else { if (cur) chunks.push(cur); cur = piece; }
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// Send chunks as consecutive turns of one ACP session. Every chunk except the last asks the model to
// only acknowledge; the reply to the last chunk is the answer returned to the client.
async function deliver(session, chunks, handlers) {
  const total = chunks.length;
  for (let i = 0; i < total - 1; i++) {
    const text = `[BRIDGE CONTEXT PART ${i + 1}/${total}] The conversation context is delivered in several parts because of a per-message size limit. Read and remember this part. Do not answer or act on it yet. Reply only with: OK\n\n${chunks[i]}`;
    handlers.onLoadPart?.(i + 1, total - 1);
    const r = await session.promptTurn(text);
    if (r.stopReason !== 'end_turn') throw new Error(`ACP context load turn ended: ${r.stopReason || 'unknown'}`);
  }
  const last = total > 1
    ? `[BRIDGE CONTEXT PART ${total}/${total}: final part. Now respond to the conversation as instructed.]\n\n${chunks[total - 1]}`
    : chunks[0];
  handlers.onFinalPrompt?.();
  return session.promptTurn(last, handlers);
}

// A request continues a held conversation when its non-system messages start with exactly the
// messages already delivered, followed by our assistant reply and at least one new message.
function findConversation(conv, scope) {
  for (const [key, s] of SESSIONS) {
    const c = s.conv;
    if (!c?.fp || s.closed || s.busy || c.scope !== scope) continue;
    if (conv.length <= c.sent + 1 || conv[c.sent].role !== 'assistant') continue;
    if (hashOf(conv.slice(0, c.sent + 1).map(canonMessage)) !== c.fp) continue;
    return { key, session: s };
  }
  return null;
}

async function handleChat(req, res, body) {
  let model = body.model || 'gemini-4-carbon';
  if (typeof model !== 'string') return sendError(res, 400, 'Invalid model ID', 'invalid_request_error');
  const explicitEffort = req.headers['x-agy-effort'] ?? body.reasoning_effort;
  if (explicitEffort != null) {
    const effort = String(explicitEffort).toLowerCase();
    const suffix = model.match(/-(low|medium|high|xhigh)$/i)?.[1].toLowerCase();
    if (!['low', 'medium', 'high', 'xhigh'].includes(effort) || (suffix && suffix !== effort)) {
      return sendError(res, 400, 'Invalid or conflicting model effort', 'invalid_request_error');
    }
    if (!suffix) model += `-${effort}`;
  }
  const stream = !!body.stream;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const choice = body.tool_choice || 'auto';
  if (!['auto', 'none'].includes(choice)) return sendError(res, 400, 'Only tool_choice auto and none are supported', 'invalid_request_error');
  const scope = req.headers['x-agy-conversation'] ?? null;
  const previous = req.headers['x-agy-previous-response-id'];
  if (scope !== null && !/^[a-zA-Z0-9._:-]{1,160}$/.test(scope)) return sendError(res, 400, 'Invalid conversation scope', 'invalid_request_error');
  if (!messages.length) return sendError(res, 400, 'empty messages');

  if (scope && ACTIVE_SCOPES.has(scope)) return sendError(res, 409, 'Conversation already has a request in progress', 'conversation_busy');
  const system = messages.filter(isSystem);
  const conv = messages.filter(m => m && !isSystem(m));
  let match;
  if (previous !== undefined) {
    if (!scope || !/^chatcmpl-[a-f0-9]{32}$/.test(previous) || !conv.length || conv.some(m => m.role !== 'user' && m.role !== 'tool')) {
      return sendError(res, 400, 'Delta requires a conversation scope, valid response ID and new user/tool messages only', 'invalid_request_error');
    }
    for (const [key, session] of SESSIONS) {
      if (!session.closed && session.conv?.responseId === previous && session.conv.scope === scope) {
        if (session.busy) return sendError(res, 409, 'Conversation already has a request in progress', 'conversation_busy');
        match = {key, session};
        break;
      }
    }
    if (!match) return sendError(res, 409, 'Continuation expired or changed; retry with full history and no previous response ID', 'continuation_unavailable');
  } else {
    match = findConversation(conv, scope);
  }
  const prior = match?.session.conv;
  const tools = choice === 'none' ? null : previous && !Object.hasOwn(body, 'tools') ? prior.tools :
    Array.isArray(body.tools) && body.tools.length ? body.tools : null;
  const systemText = system.map(m => normContent(m.content)).filter(Boolean).join('\n\n');
  const sysHash = previous && !system.length ? prior.sysHash : hashOf([systemText]);
  // Compact JSON whitespace only: descriptions may encode safety constraints.
  const toolsJson = tools ? JSON.stringify(tools) : '';
  const toolsHash = hashOf([toolsJson]);
  const noToolsHash = hashOf(['']);

  const key = match ? match.key : crypto.randomUUID();
  let parts;
  if (match) {
    const c = match.session.conv;
    parts = [];
    if (sysHash !== c.sysHash) parts.push(`UPDATED SYSTEM INSTRUCTIONS (they replace all previous system instructions):\n${systemText}`);
    if (tools && toolsHash !== c.toolsHash) parts.push(`UPDATED TOOLS (they replace the previous tool list):\n${TOOL_PROTOCOL(toolsJson)}`);
    parts.push(...(previous ? conv : conv.slice(c.sent + 1)).map(renderMessage));
    parts.push(tools ? TOOL_REMINDER : (c.toolsHash !== noToolsHash ? NO_TOOLS_NOTE : ''));
  } else {
    parts = [tools ? TOOL_PROTOCOL(toolsJson) : '', systemText ? `SYSTEM INSTRUCTION:\n${systemText}` : '', ...conv.map(renderMessage)];
    if (tools) parts.push(TOOL_REMINDER);
  }
  const totalBytes = parts.reduce((n, p) => n + Buffer.byteLength(p || '', 'utf8'), 0);
  if (totalBytes > MAX_TOTAL_BYTES) {
    return sendError(res, 413, `Prompt exceeds the bridge limit (${totalBytes} > ${MAX_TOTAL_BYTES} UTF-8 bytes). Compact the session or narrow the tools; nothing was sent to ACP.`, 'invalid_request_error');
  }
  const chunks = chunkParts(parts, PROMPT_MAX_BYTES - CHUNK_RESERVE);
  if (!chunks.length) return sendError(res, 400, 'No text content available in messages');
  res.setHeader('X-Agy-Session', match ? 'reused' : 'new');
  res.setHeader('X-Agy-Prompt-Bytes', String(chunks.reduce((n, c) => n + Buffer.byteLength(c, 'utf8'), 0)));
  res.setHeader('X-Agy-Load-Turns', String(chunks.length - 1));
  const created = Math.floor(Date.now() / 1000);
  const id = 'chatcmpl-' + crypto.randomBytes(16).toString('hex');
  res.setHeader('X-Agy-Request-Id', id);
  const status = {requestId:id, stage:'connecting', part:null, total:null};
  if (scope) ACTIVE_SCOPES.set(scope,status);

  let session;
  let ok = false;
  let setupMs = null, finalPromptAt = null, firstTextMs = null;
  const startedAt = performance.now();
  const onClose = () => { if (!res.writableFinished && session) session.destroy(); };
  res.once('close', onClose);
  let timedOut = false;
  const deadline = setTimeout(() => { timedOut = true; session?.destroy(); }, REQUEST_TIMEOUT_MS);
  try {
    session = match ? match.session : await getSession(key, model, reserved => { session = reserved; });
    session.busy = true;
    session.lastUsed = Date.now();
    if (match && session.model !== model) await session.setModel(model);
    setupMs = Math.round(performance.now() - startedAt);
    if (res.destroyed) throw new Error('Client disconnected');
    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      sseChunk(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
    }
    const chunk = delta => {
      if (res.destroyed) return;
      const written = sseChunk(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: null }] });
      if (!written && session.child && session.child.stdout) {
        session.child.stdout.pause();
        res.once('drain', () => { if (!session.closed) session.child.stdout.resume(); });
      }
    };
    const progress = (stage, fields) => {
      Object.assign(status, {stage, part:null, total:null}, fields);
      if (stream && req.headers['x-agy-progress'] === '1' && !res.destroyed) {
        res.write(': agy-progress ' + JSON.stringify({stage, ...fields}) + '\n\n');
      }
    };
    const envelope = stream && tools ? streamMessageEnvelope(content => chunk({content})) : null;
    const result = await deliver(session, chunks, {
      onLoadPart: (part, total) => progress('load_context', {part, total}),
      onFinalPrompt: () => { finalPromptAt = performance.now(); progress('waiting_for_model'); },
      onFirstText: () => { firstTextMs = Math.round(performance.now() - startedAt); progress('receiving_response'); },
      onDelta: envelope ? d => envelope.push(d) : stream ? d => chunk({ content: d }) : null,
      onThought: stream ? d => chunk({ reasoning_content: d }) : null,
    });
    const raw = result.text;
    const finishReason = result.stopReason === 'end_turn' ? 'stop' : result.stopReason === 'max_tokens' ? 'length' : null;
    if (!finishReason) throw new Error(`ACP turn ended: ${result.stopReason || 'unknown'}`);
    if (!result.receivedText) throw new Error('ACP returned no assistant message');

    const textAlreadyStreamed = envelope?.finish(raw) ?? false;
    let message;
    let finish = finishReason;
    if (tools) {
      if (finishReason === 'length') throw new Error('ACP output truncated before tool response could be validated');
      const parsed = parseToolResponse(raw, tools);
      if (parsed.tool_calls) { message = { role: 'assistant', content: null, tool_calls: parsed.tool_calls }; finish = 'tool_calls'; }
      else message = { role: 'assistant', content: parsed.content ?? raw };
    } else {
      message = { role: 'assistant', content: raw };
    }

    // The session now holds every message of this request plus the reply: remember it for continuation.
    session.conv = { scope, responseId: id, sent: conv.length,
      fp: previous ? null : hashOf([...conv, message].map(canonMessage)), sysHash, toolsHash, tools };
    ok = true;
    res.off('close', onClose);

    if (!stream) {
      sendJson(res, { id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: finish }] });
      return;
    }
    if (message.tool_calls) {
      sseChunk(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: message.tool_calls.map((c, i) => ({ index: i, id: c.id, type: 'function', function: c.function })) }, finish_reason: null }] });
    } else if (tools && !textAlreadyStreamed) {
      // Fallback forms are buffered; canonical message envelopes have already streamed.
      sseChunk(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: message.content }, finish_reason: null }] });
    }
    sseChunk(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    res.write('data: [DONE]\n\n'); res.end();
  } catch (error) {
    if (timedOut) return sendError(res, 504, 'Antigravity request exceeded the total time budget', 'request_timeout');
    throw error;
  } finally {
    clearTimeout(deadline);
    if (scope && ACTIVE_SCOPES.get(scope) === status) ACTIVE_SCOPES.delete(scope);
    res.off('close', onClose);
    if (session) { session.busy = false; session.lastUsed = Date.now(); }
    if (!ok && session) { session.destroy(); SESSIONS.delete(key); }
    if (METRICS) console.log(JSON.stringify({
      event: 'agy_chat_timing', requestId: id, session: match ? 'reused' : 'new',
      promptBytes: totalBytes, loadTurns: chunks.length - 1, setupMs,
      loadMs: finalPromptAt === null ? null : Math.round(finalPromptAt - startedAt - setupMs),
      firstAcpTextMs: firstTextMs, totalMs: Math.round(performance.now() - startedAt), ok,
    }));
  }
}

function sseChunk(res, obj) { return res.write('data: ' + JSON.stringify(obj) + '\n\n'); }
function sendJson(res, obj) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function sendError(res, code, message, type = 'bridge_error') {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    // OpenAI's client turns a top-level SSE error into an exception. Do not send [DONE].
    const safeMessage = code === 504 ? 'Antigravity request exceeded the total time budget' :
      'Antigravity response failed after streaming started; retry from the last complete turn';
    sseChunk(res, {error:{message:safeMessage,type,code:String(code)}});
    res.end();
    return;
  }
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { message, type, code } }));
}

// ---------------------------------------------------------------- http server


function keyMatches(header) {
  const expected = Buffer.from(`Bearer ${API_KEY}`, 'utf8');
  const actual = Buffer.from(String(header || ''), 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// ACP model list is cached: every probe spawns a separate agy process.
let modelsCache = null; // { at, list, source }
async function listModels() {
  if (modelsCache && Date.now() - modelsCache.at < MODELS_CACHE_MS) return modelsCache;
  const key = crypto.randomUUID();
  const probe = await getSession(key, null).catch(() => null);
  const live = probe && probe.availableModels && probe.availableModels.length ? probe.availableModels : null;
  if (probe) probe.destroy();
  const list = (live || KNOWN_MODELS.map(m => ({ modelId: m })))
    .map(m => ({ id: m.modelId || m.id || m, object: 'model', owned_by: 'antigravity' }));
  const entry = { at: Date.now(), list, source: live ? 'acp' : 'fallback' };
  // Do not cache the fallback list: the next call should retry ACP.
  if (live) modelsCache = entry;
  return entry;
}

const server = http.createServer(async (req, res) => {
  const url = (req.url || '').split('?')[0];
  if (API_KEY && !keyMatches(req.headers['authorization'])) {
    return sendError(res, 401, 'bad api key', 'authentication_error');
  }
  try {
    if (req.method === 'GET' && (url === '/health' || url === '/')) {
      return sendJson(res, { ok: true, protocolRevision: 2, sessions: SESSIONS.size, exe: AGY_EXE, sandbox: SANDBOX, workdir: WORKDIR, auth: !!API_KEY, models: KNOWN_MODELS });
    }
    if (req.method === 'GET' && url === '/v1/agy/status') {
      const scope = req.headers['x-agy-conversation'];
      if (!API_KEY) return sendError(res, 403, 'Progress requires bridge authentication');
      if (typeof scope !== 'string' || !/^[a-zA-Z0-9._:-]{1,160}$/.test(scope)) return sendError(res, 400, 'Invalid conversation scope');
      res.setHeader('Cache-Control', 'no-store');
      return sendJson(res, {active:ACTIVE_SCOPES.get(scope) || null});
    }
    if (req.method === 'GET' && url === '/v1/models') {
      const models = await listModels();
      res.setHeader('X-Agy-Models-Source', models.source);
      return sendJson(res, { object: 'list', data: models.list });
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 8 * 1024 * 1024) return sendError(res, 413, 'Request body too large', 'invalid_request_error');
        chunks.push(c);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
      catch { return sendError(res, 400, 'Invalid JSON', 'invalid_request_error'); }
      return await handleChat(req, res, body);
    }
    return sendError(res, 404, `unknown route ${url}`);
  } catch (e) {
    return sendError(res, e.statusCode || 500, String(e.message || e));
  }
});

const KNOWN_MODELS = [
  'gemini-4-carbon', 'gemini-4-argon', 'gemini-3.8-flash',
  'claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-oss-120b',
];

server.on('error', error => {
  const code = error?.code === 'EADDRINUSE' ? 'EADDRINUSE' : 'LISTENER_ERROR';
  if (process.connected) process.send({ type:'agy-bridge-listener-error', code });
  process.exitCode = 1;
  console.error(`[agy-openai-bridge] failed to listen (${code})`);
  if (process.connected) process.disconnect();
});
server.listen(PORT, '127.0.0.1', () => {
  if (process.connected) process.send({ type:'agy-bridge-ready', port:PORT, protocolRevision:2, authenticated:!!API_KEY });
  console.log(`[agy-openai-bridge] listening on http://127.0.0.1:${PORT}/v1 (agy: ${AGY_EXE}, sandbox: ${SANDBOX}, workdir: ${WORKDIR}, auth: ${API_KEY ? 'on' : 'OFF'})`);
});

// Sessions are long-lived: stop their agy processes when the bridge is asked to exit.
function shutdown() {
  for (const s of SESSIONS.values()) { try { s.destroy(); } catch { /* */ } }
  SESSIONS.clear();
  process.exit(process.exitCode || 0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGBREAK', shutdown);
if (process.connected) process.once('disconnect', shutdown);
