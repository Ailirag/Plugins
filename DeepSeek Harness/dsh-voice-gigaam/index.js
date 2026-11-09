/**
 * GigaAM v3 RNNT (Russian, with punctuation) recognizer for the Harness voice input.
 *
 * This package is a speech-to-text *provider*: it registers itself on
 * `ctx.speechToText` under `gigaam-local`, prepares the model files, and
 * transcribes canonical 16 kHz mono PCM16 WAV recordings with the local
 * GigaAM v3 RNNT model through `sherpa-onnx-node` (the same native runtime the
 * shipped SenseVoice provider uses).
 *
 * The model is downloaded on explicit preparation, verified by size and
 * SHA-256, and cached under `dataRoot`; nothing is downloaded while recording.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Recording format the voice Remote validates before reaching a provider. */
const SAMPLE_RATE = 16000;

/** Preparation steps the voice panel renders, in order. */
const STEP_KINDS = ['check', 'model', 'verify', 'load'];

/** The pinned GigaAM v3 RNNT + punctuation export for sherpa-onnx. */
const MODEL = {
  repository: 'csukuangfj/sherpa-onnx-nemo-transducer-punct-giga-am-v3-russian-2025-12-16',
  revision: 'a6039be7cee829a9044a69ac0ebaf1c191217c97',
  assets: [
    {
      name: 'encoder.int8.onnx',
      bytes: 224570820,
      sha256: '369f35a71bf288d3b8e0391fabd8dba5f2314088d440bca474056b7b4b6e66bf',
    },
    {
      name: 'decoder.onnx',
      bytes: 4600132,
      sha256: '38fc7475443ea2a26f63211ca350f73ac50fff824ab7a3876ee2bd610c53bbc4',
    },
    {
      name: 'joiner.onnx',
      bytes: 2712896,
      sha256: '602ff7017a93311aad34df1437c8d7f49911353c13d6eae7a6ee7b041339465c',
    },
    {
      name: 'tokens.txt',
      bytes: 13354,
      sha256: '39abae20e692998290c574e606f11a9edef2902a1995463fcff63d1490cf22b7',
    },
  ],
};

/** Deployment defaults; every field may be overridden by the row's config. */
const DEFAULTS = {
  providerId: 'gigaam-local',
  threads: 2,
  segmentSeconds: 30,
  maxPending: 2,
  idleTimeoutMs: 300000,
  modelOrigins: ['https://huggingface.co', 'https://hf-mirror.com'],
  punctuation: true,
  punctuationTimeoutMs: 8000,
};

/** One instruction for the transcript-polishing pass: punctuation only. */
const POLISH_SYSTEM =
  'Ты корректор голосовой диктовки. Верни тот же самый текст, добавив только ' +
  'знаки препинания и заглавные буквы. Не изменяй, не дополняй и не сокращай ' +
  'слова. Не отвечай и не поясняй — выведи только исправленный текст.';

/** Language hints: GigaAM is Russian-only, and an automatic hint means Russian. */
const LANGUAGES = ['ru', 'auto'];

// #region configuration

/**
 * Read and validate the row config.
 * @param raw - the Loader row's config mapping, possibly empty.
 * @returns resolved configuration with every default applied.
 */
function resolveConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {};
  const dataRoot = typeof config.dataRoot === 'string' ? config.dataRoot : undefined;
  const explicitModel = typeof config.modelPath === 'string' ? config.modelPath : undefined;
  const explicitDecoder = typeof config.decoderPath === 'string' ? config.decoderPath : undefined;
  const explicitJoiner = typeof config.joinerPath === 'string' ? config.joinerPath : undefined;
  const explicitTokens = typeof config.tokensPath === 'string' ? config.tokensPath : undefined;
  const explicit = [explicitModel, explicitDecoder, explicitJoiner, explicitTokens];
  if (explicit.every((path) => path !== undefined)) {
    if (dataRoot !== undefined) {
      throw new Error('GigaAM takes dataRoot, or all four explicit paths, not both');
    }
  } else if (dataRoot === undefined) {
    throw new Error('GigaAM needs dataRoot, or all four explicit paths (modelPath, decoderPath, joinerPath, tokensPath)');
  }
  for (const path of [dataRoot, ...explicit]) {
    if (path !== undefined && !isAbsolute(path)) throw new Error(`GigaAM paths must be absolute: ${path}`);
  }
  const origins = config.modelOrigin !== undefined
    ? [requireString(config.modelOrigin, 'modelOrigin')]
    : (Array.isArray(config.modelOrigins) ? config.modelOrigins : DEFAULTS.modelOrigins)
      .map((origin) => requireString(origin, 'modelOrigins[]'));
  for (const origin of origins) new URL(origin);
  return {
    dataRoot,
    modelPath: explicitModel,
    decoderPath: explicitDecoder,
    joinerPath: explicitJoiner,
    tokensPath: explicitTokens,
    sherpaPackage: typeof config.sherpaPackage === 'string' ? config.sherpaPackage : undefined,
    providerId: typeof config.providerId === 'string' ? config.providerId : DEFAULTS.providerId,
    origins: [...new Set(origins.map((origin) => new URL(origin).origin))],
    threads: positiveInteger(config.threads, DEFAULTS.threads, 'threads'),
    punctuation: config.punctuation !== false,
    punctuationTimeoutMs: positiveInteger(config.punctuationTimeoutMs, DEFAULTS.punctuationTimeoutMs, 'punctuationTimeoutMs'),
    segmentSeconds: positiveNumber(config.segmentSeconds, DEFAULTS.segmentSeconds, 'segmentSeconds'),
    maxPending: positiveInteger(config.maxPending, DEFAULTS.maxPending, 'maxPending'),
    idleTimeoutMs: nonNegativeInteger(config.idleTimeoutMs, DEFAULTS.idleTimeoutMs, 'idleTimeoutMs'),
  };
}

/** @param value - candidate. @param name - field. @returns the string. */
function requireString(value, name) {
  if (typeof value !== 'string' || value === '') throw new Error(`GigaAM config ${name} must be a non-empty string`);
  return value;
}

/** @param value - candidate. @param fallback - default. @param name - field. @returns a positive integer. */
function positiveInteger(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new Error(`GigaAM config ${name} must be a positive integer`);
  return value;
}

/** @param value - candidate. @param fallback - default. @param name - field. @returns a positive number. */
function positiveNumber(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`GigaAM config ${name} must be a positive number`);
  return value;
}

/** @param value - candidate. @param fallback - default. @param name - field. @returns a non-negative integer. */
function nonNegativeInteger(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) throw new Error(`GigaAM config ${name} must be a non-negative integer`);
  return value;
}
// #endregion

// #region audio

/**
 * Read PCM16 samples out of a canonical WAV recording.
 * @param audio - validated recording bytes.
 * @returns mono float samples in [-1, 1].
 */
function decodeWav(audio) {
  const data = Buffer.isBuffer(audio) ? audio : Buffer.from(audio);
  let cursor = 12;
  let dataOffset = -1;
  let dataSize = 0;
  while (cursor + 8 <= data.length) {
    const id = data.toString('ascii', cursor, cursor + 4);
    const size = data.readUInt32LE(cursor + 4);
    if (id === 'data') {
      dataOffset = cursor + 8;
      dataSize = Math.min(size, data.length - dataOffset);
      break;
    }
    cursor += 8 + size + (size % 2);
  }
  if (dataOffset < 0 || dataSize < 2) throw new Error('Audio must be a PCM WAV recording');
  const samples = new Float32Array(Math.floor(dataSize / 2));
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = data.readInt16LE(dataOffset + index * 2) / 32768;
  }
  return samples;
}

/**
 * Split a long recording near quiet points so one decode never blocks the Host
 * for more than a segment, and cancellation is observed between segments.
 * @param samples - whole recording.
 * @param segmentSeconds - target segment length.
 * @returns consecutive pieces covering the recording.
 */
function segment(samples, segmentSeconds) {
  const window = Math.floor(segmentSeconds * SAMPLE_RATE);
  if (samples.length <= window) return [samples];
  const pieces = [];
  let start = 0;
  while (start < samples.length) {
    let end = Math.min(start + window, samples.length);
    if (end < samples.length) end = quietBoundary(samples, end, start + Math.floor(window * 0.7));
    pieces.push(samples.subarray(start, end));
    start = end;
  }
  return pieces;
}

/**
 * Find the quietest 50 ms slot inside the tail of one window.
 * @param samples - whole recording.
 * @param end - latest accepted cut.
 * @param earliest - earliest accepted cut.
 * @returns the cut position with the least energy.
 */
function quietBoundary(samples, end, earliest) {
  let best = end;
  let bestEnergy = Infinity;
  for (let cursor = end; cursor >= Math.max(earliest, 800); cursor -= 80) {
    let energy = 0;
    for (let index = cursor - 800; index < cursor; index += 4) energy += Math.abs(samples[index]);
    if (energy < bestEnergy) {
      bestEnergy = energy;
      best = cursor;
    }
  }
  return best;
}
// #endregion

// #region native runtime

/**
 * Load `sherpa-onnx-node`, preferring an explicit path and then the running
 * Harness installation, which ships the native runtime with bundled releases.
 * @param config - resolved configuration.
 * @returns the sherpa module.
 */
function loadSherpa(config) {
  if (cachedSherpa !== undefined) return cachedSherpa;
  const attempts = [];
  if (config.sherpaPackage !== undefined) {
    attempts.push({
      label: config.sherpaPackage,
      load: () => createRequire(import.meta.url)(config.sherpaPackage),
    });
  }
  attempts.push({
    label: 'sherpa-onnx-node',
    load: () => createRequire(import.meta.url)('sherpa-onnx-node'),
  });
  const anchors = [];
  if (typeof process.resourcesPath === 'string') anchors.push(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'));
  anchors.push(join(dirname(process.execPath), '..', 'Resources', 'app.asar', 'dsh', 'package.json'));
  for (const anchor of anchors) {
    attempts.push({
      label: anchor,
      load: () => createRequire(anchor)('sherpa-onnx-node'),
    });
  }
  const failures = [];
  for (const attempt of attempts) {
    try {
      const loaded = attempt.load();
      cachedSherpa = loaded;
      return loaded;
    } catch (error) {
      failures.push(`${attempt.label}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    }
  }
  throw new Error(
    `Unable to load sherpa-onnx-node for GigaAM; install it beside this plugin or set sherpaPackage. Tried:\n${failures.join('\n')}`,
  );
}

/** Loaded native module, kept for the process lifetime. */
let cachedSherpa;

/**
 * Whether every asset comes from an explicit path, leaving nothing to download.
 * @param config - resolved configuration.
 * @returns true in the fully explicit mode.
 */
function isExplicitConfig(config) {
  return [config.modelPath, config.decoderPath, config.joinerPath, config.tokensPath]
    .every((path) => path !== undefined);
}

/**
 * Build the offline recognizer for the pinned GigaAM model.
 * @param sherpa - loaded sherpa module.
 * @param config - resolved configuration.
 * @param paths - absolute ONNX and token files in MODEL.assets order.
 * @returns a ready recognizer.
 */
function createRecognizer(sherpa, config, paths) {
  const byName = new Map(MODEL.assets.map((asset, index) => [asset.name, paths[index]]));
  return new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: byName.get('encoder.int8.onnx'),
        decoder: byName.get('decoder.onnx'),
        joiner: byName.get('joiner.onnx'),
      },
      tokens: byName.get('tokens.txt'),
      numThreads: config.threads,
      provider: 'cpu',
      debug: 0,
    },
  });
}

/**
 * Decode one piece of audio.
 * @param recognizer - loaded recognizer.
 * @param samples - mono float samples.
 * @returns trimmed text.
 */
function decodePiece(recognizer, samples) {
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
  recognizer.decode(stream);
  const result = recognizer.getResult(stream);
  return typeof result?.text === 'string' ? result.text.trim() : '';
}
// #endregion

/** A preparation failure that names the asset and origin without leaking paths. */
class DownloadFailure extends Error {
  constructor(download, message) {
    super(message);
    this.download = download;
  }
}

/** One recognizer owned by the Host: preparation state, assets, and inference. */
class GigaAmWorker {
  constructor(ctx, config) {
    this.ctx = ctx;
    this.config = config;
    this.listeners = new Set();
    this.lifetime = new AbortController();
    this.steps = STEP_KINDS.map((kind) => ({ kind, status: 'pending' }));
    this.state = { phase: 'unprepared', steps: this.steps.map(copyStep) };
    this.recognizer = undefined;
    this.loading = undefined;
    this.preparing = undefined;
    this.idle = undefined;
    this.pending = 0;
    this.tail = Promise.resolve();
    this.downloadSources = isExplicitConfig(config) ? [] : [...config.origins];
  }

  /** @returns the current preparation snapshot. */
  snapshot() {
    return this.state;
  }

  /**
   * Observe readiness.
   * @param listener - invalidation callback.
   * @returns subscription disposer.
   */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** @param kind - step. @param status - new status. */
  setStep(kind, status) {
    const step = this.steps.find((item) => item.kind === kind);
    if (step === undefined) return;
    step.status = status;
    if (status === 'running') step.startedAt = Date.now();
  }

  /**
   * Publish one complete snapshot.
   * @param phase - preparation phase.
   * @param extra - phase-specific fields.
   */
  publish(phase, extra = {}) {
    if (this.preparing !== undefined && ['ready', 'standby', 'unprepared', 'failed', 'cancelled'].includes(phase)) {
      this.preparing.completed = true;
    }
    this.state = { ...extra, phase, steps: this.steps.map(copyStep) };
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.ctx.logger.warn('GigaAM preparation listener failed', error);
      }
    }
  }

  /** @returns the asset paths in MODEL.assets order. */
  paths() {
    return MODEL.assets.map((asset) => this.assetPath(asset));
  }

  /**
   * Whether every configured asset already has the pinned byte size.
   * @returns true when all assets look complete.
   */
  async assetsPresent() {
    for (const asset of MODEL.assets) {
      try {
        const info = await stat(this.assetPath(asset));
        if (!info.isFile() || info.size !== asset.bytes) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * Inspect cached assets at activation without downloading or loading them.
   * @returns after the snapshot settles.
   */
  async inspect() {
    this.setStep('check', 'running');
    this.publish('checking', { startedAt: Date.now(), step: 'check' });
    let present = false;
    try {
      present = await this.assetsPresent();
    } catch {
      present = false;
    }
    this.setStep('check', 'complete');
    if (!present) {
      this.publish('unprepared');
      return;
    }
    this.setStep('model', 'complete');
    this.setStep('verify', 'complete');
    this.publish('standby');
  }

  /**
   * Start or join Host-owned preparation.
   * @param options - optional explicit download source.
   */
  prepare(options = {}) {
    const source = options?.downloadSource;
    if (source !== undefined && !this.downloadSources.includes(source)) throw new Error('Speech download source is unavailable');
    if (this.preparing !== undefined) {
      if (this.preparing.downloadSource !== source) throw new Error('Cancel preparation before changing its download source');
      return;
    }
    this.lifetime.signal.throwIfAborted();
    const abort = new AbortController();
    const task = { abort, settled: Promise.resolve(), completed: false, downloadSource: source };
    this.preparing = task;
    task.settled = this.runPreparation(abort.signal, source)
      .catch((error) => {
        if (this.lifetime.signal.aborted) return;
        const running = this.steps.find((item) => item.status === 'running');
        if (running !== undefined) running.status = 'failed';
        if (abort.signal.aborted) {
          this.publish('cancelled');
          return;
        }
        this.publish('failed', {
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof DownloadFailure ? { download: error.download } : {}),
        });
      })
      .finally(() => {
        this.preparing = undefined;
      });
  }

  /** Cancel unfinished preparation; completed readiness is kept. */
  async cancel() {
    const task = this.preparing;
    if (task === undefined) return;
    if (!task.completed) {
      this.publish('cancelling', { startedAt: Date.now() });
      task.abort.abort(new Error('GigaAM preparation cancelled'));
    }
    await task.settled;
  }

  /**
   * @param signal - preparation cancellation.
   * @param source - one explicit origin, or undefined for the configured order.
   */
  async runPreparation(signal, source) {
    const origins = source === undefined ? this.config.origins : [source];
    this.setStep('check', 'running');
    this.publish('checking', { startedAt: Date.now(), step: 'check' });
    const present = await this.assetsPresent();
    this.setStep('check', 'complete');
    if (present) {
      this.setStep('model', 'complete');
      this.setStep('verify', 'complete');
    } else {
      this.setStep('model', 'running');
      this.setStep('verify', 'pending');
      for (const asset of MODEL.assets) {
        if (await this.assetComplete(asset)) continue;
        await this.download(asset, origins, signal);
      }
      this.setStep('model', 'complete');
      this.setStep('verify', 'running');
      this.publish('checking', { startedAt: Date.now(), step: 'verify' });
      for (const asset of MODEL.assets) await this.verify(asset);
      this.setStep('verify', 'complete');
    }
    this.setStep('load', 'running');
    this.publish('loading', { startedAt: Date.now(), step: 'load' });
    await this.load(signal);
    this.setStep('load', 'complete');
    this.publish('ready');
  }

  /**
   * @param asset - pinned asset.
   * @returns true when the cached file already matches the pinned size.
   */
  async assetComplete(asset) {
    const path = this.assetPath(asset);
    try {
      const info = await stat(path);
      return info.isFile() && info.size === asset.bytes;
    } catch {
      return false;
    }
  }

  /**
   * @param asset - pinned asset.
   * @returns the absolute path it lives at.
   */
  assetPath(asset) {
    const explicit = {
      'encoder.int8.onnx': this.config.modelPath,
      'decoder.onnx': this.config.decoderPath,
      'joiner.onnx': this.config.joinerPath,
      'tokens.txt': this.config.tokensPath,
    }[asset.name];
    return explicit ?? join(this.config.dataRoot, asset.name);
  }

  /**
   * Download one asset, trying each origin in order.
   * @param asset - pinned asset.
   * @param origins - origins to try.
   * @param signal - cancellation.
   */
  async download(asset, origins, signal) {
    const target = this.assetPath(asset);
    if (this.config.dataRoot === undefined || target !== join(this.config.dataRoot, asset.name)) {
      throw new Error(`GigaAM cannot download into an explicit path: ${target}`);
    }
    await mkdir(dirname(target), { recursive: true });
    const part = `${target}.part`;
    let failure;
    for (const origin of origins) {
      const url = `${origin}/${MODEL.repository}/resolve/${MODEL.revision}/${asset.name}`;
      try {
        await this.fetchAsset(asset, url, part, origin, signal);
        await rename(part, target);
        return;
      } catch (error) {
        await rm(part, { force: true });
        if (signal.aborted) throw error;
        failure = error;
      }
    }
    throw failure ?? new DownloadFailure({ resource: asset.name, source: origins[0] ?? 'none', reason: 'unknown' }, 'No download source is configured for GigaAM');
  }

  /**
   * Stream one asset to disk, publishing byte progress.
   * @param asset - pinned asset.
   * @param url - exact download URL.
   * @param part - partial file path.
   * @param origin - origin label for failures.
   * @param signal - cancellation.
   */
  async fetchAsset(asset, url, part, origin, signal) {
    const resource = asset.name;
    let response;
    try {
      response = await fetch(url, { signal, redirect: 'follow' });
    } catch (error) {
      throw this.transportFailure(resource, origin, error);
    }
    if (!response.ok || response.body === null) {
      throw new DownloadFailure(
        { resource, source: origin, reason: 'http', status: response.status },
        `Unable to download ${resource} from ${origin}: HTTP ${response.status}`,
      );
    }
    const totalBytes = Number(response.headers.get('content-length')) || asset.bytes;
    let completedBytes = 0;
    let publishedAt = 0;
    const report = (force) => {
      const now = Date.now();
      if (!force && now - publishedAt < 150) return;
      publishedAt = now;
      this.publish('downloading', { resource, completedBytes, totalBytes, step: 'model' });
    };
    report(true);
    const source = Readable.fromWeb(response.body);
    source.on('data', (chunk) => {
      completedBytes += chunk.length;
      report(false);
    });
    try {
      await pipeline(source, createFile(part), { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      throw this.transportFailure(resource, origin, error);
    }
    if (completedBytes !== asset.bytes) {
      throw new DownloadFailure(
        { resource, source: origin, reason: 'integrity' },
        `Downloaded ${resource} is ${completedBytes} bytes, expected ${asset.bytes}`,
      );
    }
  }

  /**
   * @param resource - asset name.
   * @param origin - origin label.
   * @param error - thrown failure.
   * @returns a classified download failure.
   */
  transportFailure(resource, origin, error) {
    const code = typeof error?.code === 'string' ? error.code : undefined;
    const reason = code === 'ENOSPC' ? 'storage'
      : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? 'dns'
        : /CERT|SELF_SIGNED|TLS/.test(code ?? '') ? 'certificate'
          : error?.name === 'TimeoutError' ? 'timeout'
            : 'network';
    return new DownloadFailure(
      { resource, source: origin, reason, ...(code === undefined ? {} : { code }) },
      `Unable to download ${resource} from ${origin}: ${reason}${code === undefined ? '' : ` (${code})`}`,
    );
  }

  /**
   * Hash one cached asset and compare it with the pinned digest.
   * @param asset - pinned asset.
   */
  async verify(asset) {
    const path = this.assetPath(asset);
    const digest = await hashFile(path);
    if (digest !== asset.sha256) {
      await rm(path, { force: true });
      throw new DownloadFailure(
        { resource: asset.name, source: 'cache', reason: 'integrity' },
        `Cached ${asset.name} failed its checksum and was removed; prepare again`,
      );
    }
  }

  /**
   * Load the recognizer from verified files.
   * @param signal - cancellation.
   * @returns the recognizer.
   */
  async load(signal) {
    signal.throwIfAborted();
    const sherpa = loadSherpa(this.config);
    const paths = this.paths();
    this.recognizer = createRecognizer(sherpa, this.config, paths);
    return this.recognizer;
  }

  /**
   * @param signal - caller cancellation.
   * @returns a loaded recognizer, waking a released one.
   */
  async ensureRecognizer(signal) {
    if (this.recognizer !== undefined) return this.recognizer;
    if (this.loading === undefined) {
      this.publish('waking', { startedAt: Date.now(), step: 'load' });
      this.loading = this.load(signal)
        .then((recognizer) => {
          this.setStep('load', 'complete');
          this.publish('ready');
          return recognizer;
        })
        .finally(() => {
          this.loading = undefined;
        });
    }
    return await this.loading;
  }

  /**
   * Transcribe one recording.
   * @param input - canonical WAV bytes and the selected language hint.
   * @param signal - caller cancellation.
   * @returns the transcript and measured durations.
   */
  async transcribe(input, signal) {
    return await this.enqueue(async (combined) => {
      const samples = decodeWav(input.audio);
      const audioSeconds = samples.length / SAMPLE_RATE;
      const recognizer = await this.ensureRecognizer(combined);
      const started = Date.now();
      const pieces = segment(samples, this.config.segmentSeconds);
      const texts = [];
      for (const piece of pieces) {
        combined.throwIfAborted();
        texts.push(decodePiece(recognizer, piece));
        combined.throwIfAborted();
      }
      const inferenceSeconds = (Date.now() - started) / 1000;
      this.scheduleIdle();
      return { text: texts.filter((text) => text !== '').join(' '), audioSeconds, inferenceSeconds };
    }, signal);
  }

  /**
   * Serialize work and bound the queue.
   * @param run - work to perform.
   * @param signal - caller cancellation.
   * @returns the work's result.
   */
  async enqueue(run, signal) {
    const combined = AbortSignal.any([signal, this.lifetime.signal]);
    combined.throwIfAborted();
    if (this.pending >= this.config.maxPending) throw new Error('Speech transcription queue is full');
    clearTimeout(this.idle);
    this.pending += 1;
    const job = this.tail.then(async () => {
      combined.throwIfAborted();
      return await run(combined);
    });
    this.tail = job.then(() => undefined, () => undefined).finally(() => {
      this.pending -= 1;
    });
    return await job;
  }

  /** Release the recognizer after inactivity, keeping the verified files. */
  scheduleIdle() {
    clearTimeout(this.idle);
    if (this.config.idleTimeoutMs === 0) return;
    this.idle = setTimeout(() => {
      this.tail = this.tail.then(() => {
        if (this.pending > 0 || this.recognizer === undefined) return;
        this.recognizer = undefined;
        if (this.state.phase === 'ready') this.publish('standby');
      });
      this.tail.catch((error) => this.ctx.logger.warn('GigaAM idle release failed', error));
    }, this.config.idleTimeoutMs);
    this.idle.unref?.();
  }

  /** Release the recognizer and stop listening. */
  async dispose() {
    this.lifetime.abort(new Error('GigaAM provider disposed'));
    clearTimeout(this.idle);
    const task = this.preparing;
    if (task !== undefined) {
      task.abort.abort(new Error('GigaAM provider disposed'));
      await task.settled;
    }
    this.recognizer = undefined;
    this.listeners.clear();
  }
}

/** @param step - step record. @returns a detached copy. */
function copyStep(step) {
  return { ...step };
}

/**
 * Open a write stream for a partial download.
 * @param path - partial file path.
 * @returns the stream.
 */
function createFile(path) {
  return createWriteStream(path);
}

/**
 * Hash a file.
 * @param path - absolute file path.
 * @returns lowercase hex SHA-256.
 */
async function hashFile(path) {
  const hash = createHash('sha256');
  const { createReadStream } = await import('node:fs');
  await pipeline(createReadStream(path), async (chunks) => {
    for await (const chunk of chunks) hash.update(chunk);
  });
  return hash.digest('hex');
}

/** Required services: the speech registry, plus LLM for transcript polishing. */
export const inject = ['speechToText', 'llm'];

/**
 * Pick the cheapest advertised reasoning effort so polishing stays fast.
 * @param ctx - Host context.
 * @param selection - provider and model.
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
 * Run one punctuation-only polishing pass over a transcript.
 * @param ctx - Host context.
 * @param config - resolved configuration.
 * @param text - raw transcript from the recognizer.
 * @param signal - the recording's cancellation signal.
 * @returns the polished text, or '' on any failure (caller keeps the raw text).
 */
async function punctuate(ctx, config, text, signal) {
  const fallback = ctx.get('agentDefaultModel')?.currentSelection?.();
  const selection = fallback?.provider && fallback?.model
    ? { provider: fallback.provider, model: fallback.model }
    : undefined;
  if (selection === undefined) return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('polishing timed out')), config.punctuationTimeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort(signal?.reason ?? new Error('recording cancelled'));
  signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    // Hardcoded fastest path: reasoning fully off.
    const reasoningEffort = 'off';
    let polished = '';
    for await (const chunk of ctx.llm.stream({
      provider: selection.provider,
      model: selection.model,
      system: POLISH_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      maxTokens: Math.min(4096, text.length * 2 + 64),
      temperature: 0,
      signal: controller.signal,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })) {
      if (chunk.type === 'text-delta') polished += chunk.text;
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') return '';
    }
    return polished
      .replace(/^[\s«»"'`“”]+/, '')
      .replace(/[\s«»"'`“”]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

/**
 * Register the local GigaAM recognizer.
 * @param ctx - Host context carrying the speech registry.
 * @param raw - the row's config mapping.
 */
export function apply(ctx, raw) {
  const config = resolveConfig(raw);
  const worker = new GigaAmWorker(ctx, config);
  const estimate = {
    recommendedDiskBytes: MODEL.assets.reduce((total, asset) => total + asset.bytes, 0) * 1.1,
    expectedMemoryBytes: 800 * 1024 * 1024,
    minimumMinutes: 1,
    maximumMinutes: 10,
  };
  ctx.effect(() => {
    const unregister = ctx.speechToText.register({
      info: {
        id: config.providerId,
        name: 'GigaAM v3 RNNT (Russian, local)',
        location: 'host-local',
        languages: LANGUAGES,
        downloadSources: worker.downloadSources,
        setupEstimate: estimate,
      },
      preparation: worker,
      transcribe: async (input, signal) => {
        const decoded = await worker.transcribe(input, signal);
        const text = typeof decoded?.text === 'string' ? decoded.text : '';
        if (!config.punctuation || text.trim().length < 2) {
          return typeof decoded === 'string' ? decoded : { ...decoded, text };
        }
        const raw = text.trim();
        try {
          const polished = await punctuate(ctx, config, raw, signal);
          // A truncated or empty completion falls back to the raw transcript.
          const finalText = polished.length >= Math.max(2, Math.floor(raw.length * 0.4)) ? polished : text;
          return { ...decoded, text: finalText };
        } catch (error) {
          ctx.logger?.warn?.('GigaAM transcript polishing failed', error);
          return { ...decoded, text };
        }
      },
    });
    worker.inspect().catch((error) => ctx.logger.warn('GigaAM inspection failed', error));
    return async () => {
      const removing = unregister();
      await worker.dispose();
      await removing;
    };
  });
}
