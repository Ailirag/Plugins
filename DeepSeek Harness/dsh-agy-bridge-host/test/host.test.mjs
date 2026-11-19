import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply, inject, supervise } from '../index.js';

const local = name => fileURLToPath(new URL(`./${name}`, import.meta.url));
const key = 'mock-only-test-token';
const policy = { busyMs: 80, retryMs: 40, maxRetryMs: 80, maxRetries: 2, stableMs: 2_000, startupMs: 900, graceMs: 100 };
const resolveKey = async () => ({ value: key });
const url = port => `http://127.0.0.1:${port}`;

async function waitUntil(predicate) {
  const until = Date.now() + 6_000;
  do {
    if (await predicate()) return;
    await delay(20);
  } while (Date.now() < until);
  assert.fail('condition was not reached before deadline');
}

async function bound(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function unusedPort() {
  const server = await bound();
  const { port } = server.address();
  await close(server);
  return port;
}

async function unbound(port) {
  const server = createServer();
  try {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    await close(server);
    return true;
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    return false;
  }
}

function launch(t, port, name = 'mock-bridge.cjs', opts = {}) {
  const logs = [];
  const stop = supervise({ source: local(name), port, revision: opts.revision }, opts.resolveKey ?? resolveKey,
    (_level, text) => logs.push(text), opts.policy ?? policy);
  t.after(stop);
  return { stop, logs };
}

const ready = logs => logs.some(text => text.includes('Worker ready'));
const exhausted = logs => logs.some(text => text.includes('budget exhausted'));

test('owned IPC readiness, authentication, loopback and disposal', { timeout: 8_000 }, async t => {
  const port = await unusedPort();
  const { stop, logs } = launch(t, port);
  await waitUntil(() => ready(logs));
  assert.equal((await fetch(url(port))).status, 401);
  const response = await fetch(url(port), { headers: { Authorization: `Bearer ${key}` } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { leakedEnvironment: false, sandbox: '1', address: '127.0.0.1' });
  assert.ok(!logs.join('\n').includes(key));
  await stop();
  assert.equal(await unbound(port), true);
});

test('occupied port is untouched; wait then claim it through an owned bind', { timeout: 8_000 }, async t => {
  let requests = 0;
  const external = await bound((_req, res) => { requests++; res.end('external'); });
  t.after(() => external.listening ? close(external) : undefined);
  const { port } = external.address();
  let attempts = 0;
  const { logs } = launch(t, port, undefined, { resolveKey: async () => { attempts++; return resolveKey(); } });
  await waitUntil(() => attempts >= 3 && logs.some(text => text.includes('already occupied')));
  assert.equal(requests, 0, 'supervisor must never send a probe to an unknown listener');
  assert.equal(ready(logs), false);
  assert.equal(await (await fetch(url(port))).text(), 'external');
  assert.equal(logs.filter(text => text.includes('already occupied')).length, 1);
  await close(external);
  await waitUntil(() => ready(logs));
  assert.equal((await fetch(url(port))).status, 401);
});

test('missing credential stays off and a late result cannot spawn after disposal', { timeout: 8_000 }, async t => {
  const port = await unusedPort();
  const { logs } = launch(t, port, undefined, { resolveKey: async () => undefined });
  await waitUntil(() => logs.some(text => text.includes('missing')));
  assert.equal(await unbound(port), true);
  let resolve;
  const { stop, logs: lateLogs } = launch(t, port, undefined, { resolveKey: () => new Promise(r => { resolve = r; }) });
  await stop();
  resolve({ value: key });
  await delay(100);
  assert.deepEqual(lateLogs, []);
  assert.equal(await unbound(port), true);
});

test('bad revision is rejected; explicitly selected revision 1 supports manual rollback', { timeout: 8_000 }, async t => {
  const port = await unusedPort();
  const { logs } = launch(t, port, 'mock-v1.cjs', { policy: { ...policy, maxRetries: 0 } });
  await waitUntil(() => exhausted(logs));
  assert.equal(ready(logs), false);
  assert.equal(await unbound(port), true);
  const rollback = launch(t, port, 'mock-v1.cjs', { revision: 1 });
  await waitUntil(() => ready(rollback.logs));
  assert.ok(rollback.logs.some(text => text.includes('protocol 1')));
});

test('startup hang is bounded and only the owned worker is reaped before retry', { timeout: 8_000 }, async t => {
  const port = await unusedPort();
  let attempts = 0;
  const { logs } = launch(t, port, 'mock-hang.cjs', { resolveKey: async () => { attempts++; return resolveKey(); } });
  await waitUntil(() => exhausted(logs));
  assert.equal(attempts, 3);
  await delay(150);
  assert.equal(attempts, 3);
  assert.equal(ready(logs), false);
});

test('Cordis inject/effect wiring and explicit validated config', () => {
  assert.deepEqual(inject, ['credentials']);
  let cleanup;
  let reference;
  const ctx = {
    effect: run => { cleanup = run(); },
    credentials: { resolve: ref => { reference = ref; return resolveKey(); } },
  };
  assert.throws(() => apply(ctx, { source: 'relative.js', port: 1234 }), /absolute source/);
  assert.throws(() => apply(ctx, { source: local('mock-bridge.cjs'), port: 0 }), /explicit integer port/);
  apply(ctx, { source: local('mock-bridge.cjs'), port: 1234 });
  assert.equal(reference, 'AGY_BRIDGE_KEY');
  assert.equal(typeof cleanup, 'function');
  cleanup(); // before the credential await resumes: does not touch port 1234
});

test('stand-in Host can exit without running dispose; IPC EOF releases its worker listener', { timeout: 10_000 }, async () => {
  const port = await unusedPort();
  const env = { ...process.env };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const host = spawn(process.execPath, [local('host-exit.mjs'), String(port)], { env, stdio: 'ignore', windowsHide: true });
  const [code] = await once(host, 'exit');
  assert.equal(code, 0);
  await waitUntil(() => unbound(port));
});
