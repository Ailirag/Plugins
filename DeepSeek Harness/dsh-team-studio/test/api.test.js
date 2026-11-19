import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { apply } from '../index.js';

async function harness() {
  const tables = new Map(); const cleanup = []; let tool, route; let reject = false; let apiPeer = false;
  const browserPeer = { principal: { kind: 'owner' } };
  const domain = { table(name) { if (!tables.has(name)) tables.set(name, new Map()); const table = tables.get(name); return { entries: () => table.entries(), get: key => table.get(key), put: async (key, value) => { if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error(`per-record key '${key}' is not path-safe`); table.set(key, structuredClone(value)); } }; }, close: async () => {} };
  const ctx = {
    storageDomain: { open: async () => domain }, effect: fn => { cleanup.push(fn()); },
    sessionProjections: { register: async () => ({ stateOf: () => ({}), dispose: async () => {} }) },
    on: () => () => {}, provide: () => {}, logger: { error() {} },
    agentPresets: { register: async () => () => {} }, tools: { register: definition => { tool = definition; return () => {}; } },
    webServer: { register: definition => { route = definition; return () => {}; } },
    connection: { browserPeer, admit: () => reject ? { rejection: 401 } : { peer: apiPeer ? { principal: { kind: 'owner' } } : browserPeer } },
    llm: { listProviders: () => [{ id: 'test' }], listModels: async () => [{ id: 'small' }], resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }] } }), resolveCallConfig: async value => value },
  };
  await apply(ctx);
  return { tool, cleanup: async () => { for (const fn of cleanup) await fn(); }, reject: value => { reject = value; }, apiPeer: value => { apiPeer = value; },
    async http(action, input) {
      const req = Readable.from([Buffer.from(JSON.stringify({ action, input }))]); req.method = 'POST'; req.headers = { 'content-type': 'application/json' };
      let code, body; const res = { writeHead: status => { code = status; }, end: text => { body = JSON.parse(text); } };
      await route.handler(req, res); return { code, body };
    },
  };
}
const team = { name: 'API test', coordinator: { name: 'lead', provider: 'test', model: 'small', prompt: 'Coordinate', tools: [] }, roles: [{ name: 'reviewer', provider: 'test', model: 'small', prompt: 'Review', tools: [] }], limits: { maxSteps: 5, timeoutSeconds: 30, maxMessages: 2 } };
test('same draft operation works through agent tool and user HTTP, with CAS', async () => {
  const host = await harness();
  try {
    const saved = await host.tool.execute({ action: 'save_draft', input: { expectedRevision: 0, team } }); assert.equal(saved.ok, true);
    const updated = await host.http('save_draft', { id: saved.value.id, expectedRevision: 1, team: { ...team, name: 'From UI' } });
    assert.equal(updated.code, 200); assert.equal(updated.body.value.revision, 2);
    const stale = await host.tool.execute({ action: 'save_draft', input: { id: saved.value.id, expectedRevision: 1, team } });
    assert.equal(stale.ok, false); assert.match(stale.error, /STALE/);
  } finally { await host.cleanup(); }
});
test('agent cannot publish, including forged actor fields; user can publish a pinned route', async () => {
  const host = await harness();
  try {
    const saved = await host.tool.execute({ action: 'save_draft', input: { expectedRevision: 0, team } });
    const input = { id: saved.value.id, expectedRevision: 1, actor: 'user' };
    const denied = await host.tool.execute({ action: 'publish', input, actor: 'user' });
    assert.equal(denied.ok, false); assert.match(denied.error, /USER_ONLY/);
    const published = await host.http('publish', input); assert.equal(published.code, 200);
    assert.equal(published.body.value.team.coordinator.reasoningEffort, 'medium');
  } finally { await host.cleanup(); }
});
test('HTTP denies unauthenticated callers and non-browser API peers', async () => {
  const host = await harness();
  try {
    host.reject(true); assert.equal((await host.http('catalog')).code, 401);
    host.reject(false); host.apiPeer(true); assert.equal((await host.http('catalog')).code, 403);
  } finally { await host.cleanup(); }
});
