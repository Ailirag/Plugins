/**
 * Spoken answers, Host half.
 *
 * Two things live here:
 *   - a text builder: a short summary of the last answer, or the whole answer
 *     flattened to speakable text;
 *   - a speaker: macOS `say`, or on Windows neural `edge-tts` with the offline
 *     SAPI fallback, so playback does not depend on the browser's speech
 *     synthesis at all.
 *
 * Nothing is written to the Session log, and audio never leaves the machine.
 */
import { execFile, spawn } from 'node:child_process';
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/** Route names shared with the Client half. */
const SUMMARY_ROUTE = '/agent-voice/summary';
const VOICES_ROUTE = '/agent-voice/voices';
const SPEAK_ROUTE = '/agent-voice/speak';
const STOP_ROUTE = '/agent-voice/stop';

/** Largest accepted request body: one answer or one instruction. */
const MAX_BODY_BYTES = 65536;

/** The macOS speech binary; absent on other platforms. */
const SAY = '/usr/bin/say';

/**
 * Windows engines, best first: offline neural piper, neural edge-tts (needs
 * network and is Microsoft-blocked on some networks), offline SAPI. Every
 * voice in the catalogue carries its engine as a `piper:`/`edge:`/`sapi:` prefix.
 */
const PIPER_EXE = join(homedir(), '.dsh', 'voice', 'piper', 'piper', 'piper.exe');
const PIPER_DIR = join(homedir(), '.dsh', 'voice', 'piper');
const EDGE_TTS = 'edge-tts';
const FFMPEG = 'ffmpeg';
const POWERSHELL = 'powershell.exe';

/** Curated Edge neural voices, Russian first; extendable via config.edgeVoices. */
const EDGE_CATALOG = [
  { name: 'ru-RU-SvetlanaNeural', lang: 'ru-RU', label: 'Svetlana Neural — ru-RU' },
  { name: 'ru-RU-DmitryNeural', lang: 'ru-RU', label: 'Dmitry Neural — ru-RU' },
  { name: 'en-US-AriaNeural', lang: 'en-US', label: 'Aria Neural — en-US' },
  { name: 'en-US-GuyNeural', lang: 'en-US', label: 'Guy Neural — en-US' },
  { name: 'en-GB-SoniaNeural', lang: 'en-GB', label: 'Sonia Neural — en-GB' },
];

/** Lists SAPI voices as `name|culture` lines; the values travel via stdout. */
const SAPI_LIST_SCRIPT = [
  "Add-Type -AssemblyName System.Speech",
  "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
  "$s.GetInstalledVoices() | ForEach-Object { '{0}|{1}' -f $_.VoiceInfo.Name, $_.VoiceInfo.Culture }",
].join('; ');

/** Reads DSH_VOICE, DSH_RATE and DSH_TEXT from the environment, then blocks until spoken. */
const SAPI_SPEAK_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  "if ($env:DSH_VOICE -ne '') { $s.SelectVoice($env:DSH_VOICE) }",
  '$s.Rate = [int]$env:DSH_RATE',
  '$text = [IO.File]::ReadAllText($env:DSH_TEXT, [Text.Encoding]::UTF8)',
  '$s.Speak($text)',
].join('; ');

/** Blocks until the wav behind DSH_WAV has been played; the caller stops by killing. */
const PLAY_SCRIPT = "(New-Object System.Media.SoundPlayer $env:DSH_WAV).PlaySync()";

/** Base reading speed in words per minute, scaled by the client's rate. */
const BASE_WPM = 175;

/** Instruction for the summarising call. */
const SYSTEM = [
  'You prepare an answer to be read aloud by a text-to-speech voice.',
  'Summarize the assistant reply in one or two short spoken sentences.',
  'No markdown, no lists, no code, no URLs, no headings, no quotes, no preamble.',
  'Write numbers and abbreviations the way a person would say them.',
  'Use the same language as the reply; if the reply has no substance, say so in one sentence.',
].join(' ');

/** Services this plugin needs. */
export const inject = ['webServer', 'connection', 'agents', 'llm', 'tools'];

const execFileAsync = promisify(execFile);

/** @returns {boolean} whether this platform has a Host-side speaker. */
function hasHostEngine() {
  return process.platform === 'darwin' || process.platform === 'win32';
}

/**
 * Split long text into pieces one engine call can synthesize at once.
 * @param {string} text - speakable text.
 * @param {number} limit - characters per piece.
 * @returns {string[]} pieces in order.
 */
function chunk(text, limit = 1500) {
  const sentences = text.split(/(?<=[.!?…])\s+/);
  const pieces = [];
  let current = '';
  for (const sentence of sentences) {
    if (current === '') current = sentence;
    else if (current.length + 1 + sentence.length <= limit) current = `${current} ${sentence}`;
    else {
      pieces.push(current);
      current = sentence;
    }
    while (current.length > limit) {
      pieces.push(current.slice(0, limit));
      current = current.slice(limit);
    }
  }
  if (current !== '') pieces.push(current);
  return pieces.filter((piece) => piece.trim() !== '');
}

/**
 * Read a JSON request body.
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
 * Join the text blocks of one message.
 * @param {object} message - durable message.
 * @returns {string} trimmed text.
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
 * Keep the head of a long answer: the summary describes what it was about.
 * @param {string} text - full text.
 * @param {number} limit - maximum characters.
 * @returns {string} the trimmed head.
 */
function head(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit).trimEnd()}…`;
}

/**
 * Turn Markdown into text a voice can read: drop fences, markers and links,
 * keep the sentences.
 * @param {string} markdown - assistant answer.
 * @returns {string} speakable text.
 */
function speakable(markdown) {
  return markdown
    .replace(/```[\s\S]*?```/g, ' Код приведён в чате. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/^\s{0,3}\d+\.\s+/gm, '')
    .replace(/^\s{0,3}([-*_])\1{2,}\s*$/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1$2')
    .replace(/(^|[^_])_([^_]+)_/g, '$1$2')
    .replace(/https?:\/\/\S+/g, ' ссылка ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*/g, '. ')
    .replace(/\n/g, ' ')
    .replace(/\.{3,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24000);
}

/**
 * Read the last assistant answer and the route that produced it.
 * @param {object} agent - live Agent.
 * @returns {{assistant: string, selection: object | undefined}} context.
 */
function readContext(agent) {
  const session = agent.session;
  let assistant = '';
  let selection;
  for (const seq of session.surface.nodes.toReversed()) {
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
    if (assistant !== '' && selection !== undefined) break;
  }
  return { assistant, selection };
}

/**
 * Pick the cheapest advertised reasoning effort for a summary call.
 * @param {object} ctx - Host context.
 * @param {object} selection - provider and model.
 * @param {AbortSignal} signal - cancellation.
 * @returns {Promise<string | undefined>} effort id.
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
 * Produce the spoken summary of one answer.
 * @param {object} ctx - Host context.
 * @param {object} selection - provider and model.
 * @param {string} answer - the assistant text.
 * @param {AbortSignal} signal - cancellation.
 * @returns {Promise<string>} the summary.
 */
async function summarize(ctx, selection, answer, signal) {
  const reasoningEffort = await cheapEffort(ctx, selection, signal);
  const options = {
    provider: selection.provider,
    model: selection.model,
    system: SYSTEM,
    messages: [{ role: 'user', content: [{ type: 'text', text: `ASSISTANT REPLY:\n${head(answer, 6000)}` }] }],
    maxTokens: 160,
    temperature: 0.2,
    signal,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
  let text = '';
  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk.type === 'text-delta') text += chunk.text;
    if (chunk.type === 'finish' && chunk.reason?.kind === 'error') break;
  }
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[«»"'`“”]+/, '')
    .replace(/[«»"'`“”]+$/, '')
    .trim();
}

/**
 * Parse `say -v ?` output into the voice catalogue.
 * @param {string} stdout - listing.
 * @returns {Array<{name: string, lang: string, label: string}>} voices, Russian first.
 */
function parseVoices(stdout) {
  const voices = [];
  for (const line of stdout.split('\n')) {
    const clean = line.replace(/#.*$/, '').trim();
    if (clean === '') continue;
    const tokens = clean.split(/\s+/);
    const lang = tokens[tokens.length - 1];
    if (lang === undefined || !/^[a-z]{2,3}[-_][A-Za-z]{2,4}$/.test(lang)) continue;
    const display = clean.slice(0, clean.length - lang.length).trim();
    const name = display.split(' (')[0].trim();
    if (name === '') continue;
    const localized = display.includes('(') ? display.slice(display.indexOf('(') + 1, display.lastIndexOf(')')) : '';
    voices.push({ name, lang: lang.replace('_', '-'), label: localized === '' ? name : `${name} — ${localized}` });
  }
  const rank = (voice) => (voice.lang.startsWith('ru') ? 0 : voice.lang.startsWith('uk') || voice.lang.startsWith('be') ? 1 : 2);
  return voices.sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name));
}

/**
 * Register the text builder, the voice catalogue and the system speaker.
 * @param {object} ctx - Host context.
 * @param {unknown} raw - the row's config mapping.
 */
export function apply(ctx, raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {};
  const timeoutMs = Number.isInteger(config.timeoutMs) ? config.timeoutMs : 30000;
  const enginePref = ['piper', 'edge', 'sapi'].includes(config.engine) ? config.engine : 'auto';
  const piperExe = typeof config.piperExe === 'string' && config.piperExe !== '' ? config.piperExe : PIPER_EXE;
  const piperDir = typeof config.piperDir === 'string' && config.piperDir !== '' ? config.piperDir : PIPER_DIR;
  const defaultEdgeVoice = typeof config.edgeVoice === 'string' && config.edgeVoice !== ''
    ? config.edgeVoice
    : EDGE_CATALOG[0].name;
  const extraEdgeVoices = Array.isArray(config.edgeVoices)
    ? config.edgeVoices.filter((voice) => voice !== null && typeof voice === 'object' && typeof voice.name === 'string')
    : [];
  /** One in-flight summary per Session. */
  const inFlight = new Map();
  /** The process currently reading, whichever engine owns it. */
  let speaking = null;
  /** Bumped by every stop or new reading; stale Windows chains abort on it. */
  let speakSeq = 0;

  /** Stop any reading in progress. */
  const stop = () => {
    const child = speaking;
    speaking = null;
    speakSeq += 1;
    if (child === null) return;
    try {
      child.kill();
    } catch (error) {
      ctx.logger.warn('voice-output: cannot stop the speaker', error);
    }
  };

  /**
   * Run one child as the current speaker; playback owners are killed by `stop`.
   * @param {string} cmd - executable.
   * @param {string[]} args - arguments.
   * @param {object} [options] - spawn options.
   * @param {number} [timeout] - kill the child after this many ms.
   * @param {string} [input] - text to pipe into stdin and close.
   * @returns {Promise<void>} resolved on a clean exit or stop.
   */
  const runSpeaker = (cmd, args, options, timeout, input) => new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, ...options });
    } catch (error) {
      reject(error);
      return;
    }
    speaking = child;
    let done = false;
    const timer = timeout === undefined
      ? undefined
      : setTimeout(() => child.kill(), timeout);
    timer?.unref?.();
    child.on('error', (error) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      if (speaking === child) speaking = null;
      reject(error);
    });
    child.on('exit', (code, signal) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      if (speaking === child) speaking = null;
      if (signal !== null || code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}`));
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input, 'utf8');
    }
  });

  /** @param {number} rate - speed multiplier. @returns {string} edge-tts --rate value. */
  const edgeRate = (rate) => {
    const percent = Math.min(100, Math.max(-50, Math.round((Number.isFinite(rate) ? rate : 1) * 100 - 100)));
    return `${percent >= 0 ? '+' : ''}${percent}%`;
  };

  /**
   * piper models installed in the voice directory; empty when piper is absent.
   * @returns {Promise<Array<{stem: string, lang: string}>>} models, language from the model config.
   */
  const piperVoices = async () => {
    let entries;
    try {
      entries = await readdir(piperDir);
    } catch {
      return [];
    }
    const voices = [];
    for (const name of entries.filter((entry) => entry.endsWith('.onnx') && !entry.endsWith('.onnx.json'))) {
      const stem = name.slice(0, -5);
      let lang = 'en-US';
      try {
        const meta = JSON.parse(await readFile(join(piperDir, `${stem}.onnx.json`), 'utf8'));
        const code = meta?.language?.code;
        if (typeof code === 'string' && code.includes('_')) lang = code.replace('_', '-');
      } catch {
        // Keep the default language tag; the voice still synthesizes.
      }
      voices.push({ stem, lang });
    }
    return voices;
  };

  /**
   * Pick the engine for one reading: the voice prefix wins, then the
   * configured preference, then whatever is actually installed.
   * @param {string} voice - catalogue voice name, possibly prefixed.
   * @returns {Promise<'piper'|'edge'|'sapi'>} engine to run.
   */
  const pickEngine = async (voice) => {
    if (voice.startsWith('piper:')) return 'piper';
    if (voice.startsWith('edge:')) return 'edge';
    if (voice.startsWith('sapi:')) return 'sapi';
    if (enginePref !== 'auto') return enginePref;
    return (await piperVoices()).length > 0 ? 'piper' : 'sapi';
  };

  /**
   * Speak one text on Windows: piper or edge-tts synthesize wav per piece and
   * SoundPlayer plays it; SAPI voices speak through PowerShell directly.
   * @param {string} text - speakable text.
   * @param {string} voice - 'piper:…', 'edge:…' or 'sapi:…' catalogue name, '' for default.
   * @param {number} rate - speed multiplier.
   * @returns {Promise<void>} when every piece has been played or the chain died.
   */
  const speakWindows = async (text, voice, rate) => {
    const seq = ++speakSeq;
    const engine = await pickEngine(voice);
    const bare = voice.replace(/^(piper|edge|sapi):/, '');
    const pieces = chunk(text);
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-voice-'));
    try {
      for (let index = 0; index < pieces.length; index += 1) {
        if (seq !== speakSeq) return;
        const wav = join(scratch, `piece-${index}.wav`);
        if (engine === 'piper') {
          const models = await piperVoices();
          const model = models.find((candidate) => candidate.stem === bare) ?? models[0];
          if (model === undefined) throw new Error(`no piper model in ${piperDir}`);
          const modelPath = join(piperDir, `${model.stem}.onnx`);
          const lengthScale = Math.min(2, Math.max(0.5, 1 / (Number.isFinite(rate) ? rate : 1)));
          await runSpeaker(piperExe, ['--model', modelPath, '--config', `${modelPath}.json`, '--length_scale', lengthScale.toFixed(2), '--output_file', wav], undefined, timeoutMs, pieces[index]);
        } else if (engine === 'edge') {
          const stem = join(scratch, `piece-${index}`);
          await writeFile(`${stem}.txt`, pieces[index], 'utf8');
          await runSpeaker(EDGE_TTS, ['--voice', bare === '' ? defaultEdgeVoice : bare, '--rate', edgeRate(rate), '--file', `${stem}.txt`, '--write-media', `${stem}.mp3`], undefined, timeoutMs);
          if (seq !== speakSeq) return;
          await runSpeaker(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', `${stem}.mp3`, wav], undefined, timeoutMs);
        } else {
          const stem = join(scratch, `piece-${index}`);
          await writeFile(`${stem}.txt`, pieces[index], 'utf8');
          await runSpeaker(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SAPI_SPEAK_SCRIPT], {
            env: {
              ...process.env,
              DSH_VOICE: bare,
              DSH_RATE: String(Math.min(10, Math.max(-10, Math.round((Number.isFinite(rate) ? rate : 1) * 5 - 5)))),
              DSH_TEXT: `${stem}.txt`,
            },
          });
          continue;
        }
        if (seq !== speakSeq) return;
        await runSpeaker(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PLAY_SCRIPT], {
          env: { ...process.env, DSH_WAV: wav },
        });
      }
    } catch (error) {
      if (seq === speakSeq) {
        ctx.logger.warn('voice-output: windows speaker failed', error);
        appendFile(join(homedir(), '.dsh', 'voice', 'speaker-errors.log'), `${new Date().toISOString()} ${engine}: ${error instanceof Error ? error.message : String(error)}\n`, 'utf8').catch(() => {});
      }
    } finally {
      rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  };

  /** Cached SAPI voices; the listing costs one PowerShell start. */
  let sapiCache = { at: 0, voices: [] };

  /**
   * The Windows voice catalogue: piper and Edge neural first, SAPI last.
   * @returns {Promise<Array<{name: string, lang: string, label: string}>>} voices, Russian first.
   */
  const windowsCatalog = async () => {
    const piper = (await piperVoices()).map((model) => ({
      name: `piper:${model.stem}`,
      lang: model.lang,
      label: `${model.stem} · piper`,
    }));
    const edge = [...EDGE_CATALOG, ...extraEdgeVoices].map((voice) => ({
      name: `edge:${voice.name}`,
      lang: typeof voice.lang === 'string' ? voice.lang : 'en-US',
      label: `${voice.label ?? voice.name} · edge`,
    }));
    let sapi = [];
    if (Date.now() - sapiCache.at > 600_000) {
      try {
        const { stdout } = await execFileAsync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SAPI_LIST_SCRIPT], { timeout: timeoutMs });
        sapi = stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '').map((line) => {
          const separator = line.lastIndexOf('|');
          const name = separator === -1 ? line : line.slice(0, separator);
          const culture = separator === -1 ? 'en-US' : line.slice(separator + 1);
          return { name: `sapi:${name}`, lang: culture, label: `${name} · SAPI ${culture}` };
        });
        sapiCache = { at: Date.now(), voices: sapi };
      } catch (error) {
        ctx.logger.warn('voice-output: cannot list SAPI voices', error);
        sapi = sapiCache.voices;
      }
    } else {
      sapi = sapiCache.voices;
    }
    const rank = (voice) => (voice.lang.startsWith('ru') ? 0 : voice.lang.startsWith('uk') || voice.lang.startsWith('be') ? 1 : 2);
    return [...piper, ...edge, ...sapi].sort((left, right) => rank(left) - rank(right));
  };


  /**
   * Read one text through the system voice.
   * @param {string} text - speakable text.
   * @param {string} voice - voice name, empty for the system default.
   * @param {number} rate - speed multiplier.
   * @returns {{spoken: boolean, reason?: string}} outcome.
   */
  const say = (text, voice, rate) => {
    if (process.platform !== 'darwin') return { spoken: false, reason: 'no-engine' };
    if (text.trim() === '') return { spoken: false, reason: 'no-text' };
    stop();
    const args = [];
    if (typeof voice === 'string' && voice !== '') args.push('-v', voice);
    const wpm = Math.min(400, Math.max(80, Math.round(BASE_WPM * (Number.isFinite(rate) ? rate : 1))));
    args.push('-r', String(wpm));
    try {
      const child = spawn(SAY, args, { stdio: ['pipe', 'ignore', 'ignore'] });
      speaking = child;
      speakSeq += 1;
      child.on('exit', () => {
        if (speaking === child) speaking = null;
      });
      child.on('error', (error) => {
        ctx.logger.warn('voice-output: speaker failed', error);
        if (speaking === child) speaking = null;
      });
      child.stdin.on('error', () => {});
      child.stdin.end(text);
      return { spoken: true };
    } catch (error) {
      ctx.logger.warn('voice-output: cannot start the speaker', error);
      return { spoken: false, reason: 'spawn-failed' };
    }
  };

  /**
   * Read one text through the platform's Host speaker; the Windows chain runs
   * asynchronously and reports acceptance, not completion, like `say` does.
   * @param {string} text - speakable text.
   * @param {string} voice - catalogue voice name, empty for the platform default.
   * @param {number} rate - speed multiplier.
   * @returns {{spoken: boolean, reason?: string}} outcome.
   */
  const speak = (text, voice, rate) => {
    if (process.platform === 'win32') {
      if (text.trim() === '') return { spoken: false, reason: 'no-text' };
      void speakWindows(text, typeof voice === 'string' ? voice : '', rate)
        .catch((error) => ctx.logger.warn('voice-output: speaker failed', error));
      return { spoken: true };
    }
    return say(text, voice, rate);
  };

  /**
   * Build the text for one Session without speaking it.
   * @param {string} sessionId - Session identity.
   * @param {'summary'|'full'} mode - which text is wanted.
   * @returns {Promise<string>} speakable text, possibly empty.
   */
  const textFor = async (sessionId, mode) => {
    const agent = ctx.agents.get(sessionId);
    if (agent === undefined) return '';
    const { assistant, selection } = readContext(agent);
    if (assistant === '') return '';
    if (mode === 'full') return speakable(assistant);
    // Sessions without an explicit model selection still summarize through the
    // host default; only when even that is missing do we read the head instead.
    const fallbackSelection = ctx.get('agentDefaultModel')?.currentSelection();
    const modelSelection = selection ?? (fallbackSelection?.provider && fallbackSelection?.model
      ? { provider: fallbackSelection.provider, model: fallbackSelection.model }
      : undefined);
    if (modelSelection === undefined) return head(speakable(assistant), 700);
    const key = sessionId;
    const pending = inFlight.get(key);
    if (pending !== undefined) return await pending;
    const job = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('summary timed out')), timeoutMs);
      timer.unref?.();
      try {
        return await summarize(ctx, modelSelection, assistant, controller.signal);
      } finally {
        clearTimeout(timer);
      }
    })()
      // A failed or empty summary must never silence the answer: read its head instead.
      .then((summary) => (summary !== '' ? summary : head(speakable(assistant), 700)))
      .catch((error) => {
        ctx.logger.warn('voice-output: summary failed', error);
        return head(speakable(assistant), 700);
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, job);
    return await job;
  };

  // The text builder stays available for the browser fallback and for tools.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SUMMARY_ROUTE,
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
        sendJson(res, 400, { text: '' });
        return;
      }
      sendJson(res, 200, { text: await textFor(sessionId, body?.mode === 'full' ? 'full' : 'summary') });
    },
  }), `voice-output: POST ${SUMMARY_ROUTE}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: VOICES_ROUTE,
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
      if (!hasHostEngine()) {
        sendJson(res, 200, { engine: null, voices: [] });
        return;
      }
      try {
        if (process.platform === 'win32') {
          sendJson(res, 200, { engine: 'windows', voices: await windowsCatalog() });
          return;
        }
        const { stdout } = await execFileAsync(SAY, ['-v', '?']);
        sendJson(res, 200, { engine: 'say', voices: parseVoices(stdout) });
      } catch (error) {
        ctx.logger.warn('voice-output: cannot list system voices', error);
        sendJson(res, 200, { engine: null, voices: [] });
      }
    },
  }), `voice-output: GET ${VOICES_ROUTE}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SPEAK_ROUTE,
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
      if (body === undefined) {
        sendJson(res, 400, { spoken: false, reason: 'invalid-body' });
        return;
      }
      const voice = typeof body.voice === 'string' ? body.voice : '';
      const rate = typeof body.rate === 'number' ? body.rate : 1;
      let text = typeof body.text === 'string' ? body.text : '';
      if (text === '' && typeof body.sessionId === 'string') {
        text = await textFor(body.sessionId, body.mode === 'full' ? 'full' : 'summary');
      }
      const outcome = speak(text, voice, rate);
      sendJson(res, 200, { ...outcome, chars: text.length });
    },
  }), `voice-output: POST ${SPEAK_ROUTE}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STOP_ROUTE,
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
      stop();
      sendJson(res, 200, { stopped: true });
    },
  }), `voice-output: POST ${STOP_ROUTE}`);

  // The same pipeline as a tool, so the model can speak, check readiness, or read
  // the text it would speak without touching the browser.
  ctx.tools.register({
    name: 'voice_say',
    description: [
      'Speak the last assistant answer of this session through the system voice, or return the text that would be spoken.',
      'Actions: "say" reads the answer aloud (summary by default, "full" for the whole answer), "text" returns that text without speaking, "stop" stops the current reading, "status" reports whether a system voice engine is available.',
      'Use it when the user asks to hear the answer or asks why narration is silent.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['say', 'text', 'stop', 'status'], description: 'Operation to perform.' },
        mode: { type: 'string', enum: ['summary', 'full'], description: 'What to read: a short summary (default) or the whole answer.' },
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
          text: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render(_args, value) {
        const lines = [String(value?.message ?? '')];
        if (typeof value?.text === 'string' && value.text !== '') lines.push(value.text);
        return [{ type: 'text', text: lines.join('\n\n') }];
      },
    },
    async execute(args, exec) {
      const action = String(args?.action ?? '');
      const sessionId = exec?.agent?.id;
      if (action === 'status') {
        if (!hasHostEngine()) return { ok: false, message: 'No system voice engine: this host has neither macOS say nor Windows edge-tts, so the browser fallback applies.' };
        try {
          const voices = process.platform === 'win32'
            ? await windowsCatalog()
            : parseVoices((await execFileAsync(SAY, ['-v', '?'])).stdout);
          const russian = voices.filter((voice) => voice.lang.startsWith('ru'));
          return {
            ok: true,
            message: `System voice available: ${voices.length} voices, ${russian.length} Russian.`,
            text: russian.slice(0, 5).map((voice) => `${voice.name} (${voice.lang})`).join(', '),
          };
        } catch (error) {
          return { ok: false, message: `Cannot list system voices: ${String(error)}` };
        }
      }
      if (action === 'stop') {
        stop();
        return { ok: true, message: 'Reading stopped.' };
      }
      if (sessionId === undefined) return { ok: false, message: 'This call has no session to read from.' };
      const mode = args?.mode === 'full' ? 'full' : 'summary';
      const text = await textFor(sessionId, mode);
      if (action === 'text') {
        return text === ''
          ? { ok: false, message: 'There is no answer text to read in this session.' }
          : { ok: true, message: `${mode} text (${text.length} characters):`, text };
      }
      if (action !== 'say') return { ok: false, message: `Unknown action: ${action}` };
      const outcome = speak(text, '', 1);
      return outcome.spoken
        ? { ok: true, message: `${mode} text is being read aloud (${text.length} characters).` }
        : { ok: false, message: `Cannot read aloud: ${outcome.reason ?? 'unknown'}.`, text };
    },
  });
}
