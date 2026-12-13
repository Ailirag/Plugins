import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { access } from 'node:fs/promises';

export const inject = ['webServer', 'connection'];
const require = createRequire(import.meta.url);
const maxSamples = 16000 * 32;

export function engines(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  const piper = join(home, 'voice', 'piper');
  const exe = join(piper, 'piper', 'piper.exe');
  const model = join(piper, 'irina.onnx');
  const dir = join(home, 'speech-to-text', 'gigaam-rnnt');
  const resources = process.resourcesPath ||
    join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources');
  const native = join(resources, 'app.asar.unpacked', 'dsh', 'node_modules',
    'sherpa-onnx-win-x64', 'sherpa-onnx.node');
  const transducer = {
    encoder: join(dir, 'encoder.int8.onnx'), decoder: join(dir, 'decoder.onnx'),
    joiner: join(dir, 'joiner.onnx')
  };
  const tokens = join(dir, 'tokens.txt');
  let recognizer, idle;
  async function check() {
    await Promise.all([native, exe, model, model + '.json', tokens, ...Object.values(transducer)].map(p => access(p)));
  }
  async function recognize(pcm) {
    if (!pcm.length || pcm.length % 2 || pcm.length > maxSamples * 2) throw Error('PCM');
    clearTimeout(idle);
    const api = require(native);
    recognizer ??= await api.createOfflineRecognizerAsync({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: { transducer, tokens, numThreads: 3, provider: 'cpu', debug: 0 }
    });
    try {
      const stream = api.createOfflineStream(recognizer);
      const samples = new Float32Array(pcm.length / 2);
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(2 * i) / 32768;
      api.acceptWaveformOffline(stream, { sampleRate: 16000, samples });
      const json = await api.decodeOfflineStreamAsync(recognizer, stream);
      return String(JSON.parse(json).text ?? '').trim();
    } finally {
      idle = setTimeout(dispose, 120000);
      idle.unref();
    }
  }
  function dispose() { clearTimeout(idle); recognizer = undefined; }
  function say(text, signal) {
    return new Promise((resolve, reject) => {
      const child = spawn(exe, ['-m', model, '-f', '-', '--length_scale', '0.94', '--quiet'],
        { windowsHide: true, signal, timeout: 25000, stdio: ['pipe', 'pipe', 'ignore'] });
      const parts = [];
      let size = 0;
      child.once('error', reject);
      child.stdin.on('error', () => child.kill());
      child.stdout.on('data', part => {
        size += part.length;
        if (size > 10 * 1024 * 1024) child.kill();
        else parts.push(part);
      });
      child.once('close', code => {
        let wav = Buffer.concat(parts);
        // Some Windows builds use a text-mode stdout. Undo LF expansion
        // only if the original RIFF size proves the conversion was needed.
        if (wav.length >= 44 && wav.readUInt32LE(4) + 8 !== wav.length)
          wav = Buffer.from(wav.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
        if (code !== 0 || wav.length < 45 || wav.toString('ascii', 0, 4) !== 'RIFF' ||
            wav.readUInt32LE(4) + 8 !== wav.length) reject(Error('Piper'));
        else resolve(wav);
      });
      child.stdin.end(text.replace(/[\x00-\x1f]+/g, ' ') + '\n', 'utf8');
    });
  }
  return { check, recognize, say, dispose };
}

// No agent access on the host. A request can only convert audio or text.
export function apply(ctx, config = {}) {
  const voice = engines(config.home);
  const lifetime = new AbortController();
  let busy = false;
  ctx.effect(() => () => { lifetime.abort(); voice.dispose(); }, 'voice-dialog: cleanup');
  for (const action of ['check', 'say', 'listen']) {
    const path = '/voice-dialog/' + action;
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path,
      async handler(req, res) {
        res.setHeader('Cache-Control', 'no-store');
        const fail = code => { res.statusCode = code; res.end(); };
        const rejection = ctx.connection.requestRejection(req);
        if (rejection !== undefined) return fail(rejection);
        if (req.method !== 'POST') return fail(405);
        if (req.headers['x-dsh-dialog'] !== '1' || req.headers['content-type'] !== 'application/octet-stream') return fail(415);
        if (busy) return fail(409);
        const limit = action === 'listen' ? 2 * maxSamples : 6000;
        if (Number(req.headers['content-length']) > limit) return fail(413);
        const cancel = new AbortController();
        res.on('close', () => cancel.abort());
        const signal = AbortSignal.any([lifetime.signal, cancel.signal]);
        let locked = false;
        try {
          const parts = [];
          let size = 0;
          for await (const part of req) {
            if ((size += part.length) > limit) return fail(413);
            parts.push(part);
          }
          if (busy) return fail(409);
          busy = locked = true;
          signal.throwIfAborted();
          const data = Buffer.concat(parts);
          if (action === 'say') {
            const text = data.toString('utf8').trim();
            if (!text || text.length > 1400) return fail(400);
            const wav = await voice.say(text, signal);
            res.setHeader('Content-Type', 'audio/wav');
            res.end(wav);
          } else if (action === 'listen') {
            if (size < 3200 || size % 2) return fail(400);
            const text = await voice.recognize(data);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ text }));
          } else {
            await voice.check();
            res.end('ok');
          }
        } catch {
          if (!signal.aborted) fail(503);
        } finally {
          if (locked) busy = false;
        }
      }
    }), 'voice-dialog: ' + action);
  }
}
