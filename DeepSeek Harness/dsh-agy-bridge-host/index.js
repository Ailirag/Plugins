import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

export const inject = ['credentials'];

const worker = fileURLToPath(new URL('./worker.cjs', import.meta.url));
const defaults = Object.freeze({
  busyMs: 30_000, retryMs: 2_000, maxRetryMs: 30_000, maxRetries: 5,
  stableMs: 60_000, startupMs: 8_000, graceMs: 2_000,
});

// No ambient bridge, startup-hook, proxy, or credential variables cross this boundary.
const environmentNames = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP',
  'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'LANG', 'LC_ALL',
]);

function workerEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => environmentNames.has(name.toUpperCase())));
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

function validKey(key) {
  return typeof key === 'string' && /^[!-~]+$/.test(key);
}

// Exported for mock-only lifecycle tests. Production policy is not configurable.
export function supervise(config, resolveKey, log, policy = defaults) {
  const { source = fileURLToPath(new URL('../dsh-agy-bridge/agy_openai_bridge.js', import.meta.url)), port, revision = 2 } = config ?? {};
  if (typeof source !== 'string' || !isAbsolute(source) || source.includes('\0') || !/\.c?js$/i.test(source)) {
    throw new Error('AGY bridge requires an explicit absolute source (.js or .cjs)');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('AGY bridge requires an explicit integer port (1–65535)');
  }
  if (revision !== 1 && revision !== 2) throw new Error('AGY bridge revision must be 1 or 2');
  let disposed = false;
  let active;
  let timer;
  let failures = 0;
  let waitingOnPort = false;

  function later(delay) {
    if (disposed) return;
    timer = setTimeout(start, delay);
    timer.unref();
  }

  function fail() {
    if (disposed) return;
    if (++failures > policy.maxRetries) {
      log('warn', 'Worker restart budget exhausted; reload the plugin or restart the Host.');
      return;
    }
    log('warn', 'Worker not available; retrying with backoff.');
    later(Math.min(policy.maxRetryMs, policy.retryMs * 2 ** (failures - 1)));
  }

  function stop(record) {
    if (record.stopping) return;
    record.stopping = true;
    clearTimeout(record.startTimer);
    clearTimeout(record.stableTimer);
    const child = record.child;
    if (child.connected) {
      try { child.disconnect(); } catch { /* race with child exit */ }
    }
    record.forceTimer = setTimeout(() => {
      // Only this ChildProcess handle, never a PID discovered via the port.
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* race with child exit */ }
      }
    }, policy.graceMs);
    record.forceTimer.unref();
  }

  async function start() {
    if (disposed) return;
    let key;
    try { key = (await resolveKey())?.value; } catch {
      if (disposed) return;
      log('warn', 'AGY_BRIDGE_KEY is unavailable; worker not started.');
      return;
    }
    if (disposed) return;
    if (!validKey(key)) {
      log('warn', 'AGY_BRIDGE_KEY is missing or not a nonempty bearer token; worker not started.');
      return;
    }

    let child;
    try {
      child = spawn(process.execPath, [worker], {
        env: workerEnvironment(), windowsHide: true, detached: false,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
    } catch {
      fail();
      return;
    }

    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const record = { child, done, ready: false, busy: false, stopping: false };
    active = record;
    record.startTimer = setTimeout(() => stop(record), policy.startupMs);
    record.startTimer.unref();
    child.on('message', message => {
      if (disposed || record.stopping || record.ready) return;
      if (message?.type === 'agy-bridge-listener-error') {
        record.busy = message.code === 'EADDRINUSE';
        stop(record);
      } else if (message?.type === 'agy-bridge-ready' && message.port === port &&
                 message.protocolRevision === revision && message.authenticated === true) {
        clearTimeout(record.startTimer);
        record.ready = true;
        waitingOnPort = false;
        record.stableTimer = setTimeout(() => { failures = 0; }, policy.stableMs);
        record.stableTimer.unref();
        log('info', `Worker ready on 127.0.0.1:${port} (protocol ${revision}, authenticated).`);
      }
    });
    child.on('error', () => {
      if (child.pid === undefined) settled(); // Spawn failure has no exit event.
      else stop(record);
    });
    child.on('disconnect', () => stop(record));
    child.once('exit', settled);
    // With an unref'ed IPC channel Windows can deliver 'exit' without 'close'.
    function settled() {
      if (active !== record) return;
      record.stopping = true;
      clearTimeout(record.startTimer);
      clearTimeout(record.stableTimer);
      clearTimeout(record.forceTimer);
      active = undefined;
      finish();
      if (disposed) return;
      if (record.busy) {
        if (!waitingOnPort) log('info', `Port ${port} is already occupied; leaving the listener alone and waiting.`);
        waitingOnPort = true;
        later(policy.busyMs);
      } else {
        fail();
      }
    }
    try {
      child.send({ type: 'agy-bridge-start', source, port, key }, error => {
        if (error) stop(record);
      });
    } catch {
      stop(record);
    }
    // If the Host exits, the kernel closes its channel; the worker handles EOF.
    child.unref();
    child.channel?.unref();
  }

  void start();
  return () => {
    disposed = true;
    clearTimeout(timer);
    if (!active) return;
    const record = active;
    // While a graceful Cordis disposal is awaiting cleanup, keep the grace timer
    // and the owned process handle alive. The Host can still force its own exit.
    record.child.ref();
    stop(record);
    record.forceTimer?.ref();
    return record.done;
  };
}

export function apply(ctx, config) {
  ctx.effect(() => supervise(config, () => ctx.credentials.resolve('AGY_BRIDGE_KEY'), (level, text) => {
    console[level](`[agy-bridge-host] ${text}`);
  }));
}
