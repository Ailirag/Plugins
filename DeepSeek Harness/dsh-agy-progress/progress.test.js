import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { apply, getBridgeStatus, makeHandler, routePath } from './index.js'

const url = `http://harness.invalid${routePath}`
const localSession = 'session-A-42'
const lifetime = new AbortController()
const expectedScope = createHash('sha256').update(localSession, 'utf8').digest('hex')
const key = 'mock-value-not-a-credential'
const credentials = {
  async resolve(ref) {
    assert.equal(ref, 'AGY_BRIDGE_KEY')
    return { value: key }
  },
}

function routed(query = `session=${localSession}`, options) {
  return new Request(`${url}?${query}`, options)
}

test('registers exact owner-gated route and aborts it on disposal', async () => {
  let route, cleanup, removed = false
  apply({
    credentials,
    effect(factory) { cleanup = factory() },
    connection: { fetch: { register(candidate) { route = candidate; return async () => { removed = true } } } },
  })
  assert.deepEqual([route.path, route.methods, route.requestBody], [routePath, ['GET'], 'buffered'])
  await cleanup()
  assert.equal(removed, true)
  assert.deepEqual(await (await route.fetch(routed())).json(), { active: null })
})

test('derives exact bridge scope and exposes only whitelisted status fields', async () => {
  const handler = makeHandler(credentials, lifetime.signal, async (scope, receivedKey, signal) => {
    assert.equal(scope, expectedScope)
    assert.equal(receivedKey, key)
    assert.equal(signal.aborted, false)
    return { active: { stage: 'load_context', part: 2, total: 4, requestId: 'not sent', extras: key } }
  })
  const response = await handler(routed(`session=${localSession}&url=http://example.invalid/`, { headers: { authorization: 'do not forward' } }))
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { active: { stage: 'load_context', part: 2, total: 4 } })
})

test('refuses duplicate or invalid scopes and methods without resolving credentials', async () => {
  let calls = 0
  const handler = makeHandler({ resolve: async () => { calls++ } }, lifetime.signal)
  for (const query of ['', 'session=', 'session=a&session=b', 'session=a%2Fb']) {
    assert.equal((await handler(routed(query))).status, 400)
  }
  assert.equal((await handler(routed(undefined, { method: 'POST' }))).status, 404)
  assert.equal((await handler(new Request('http://harness.invalid/api/other?session=a'))).status, 404)
  assert.equal(calls, 0)
})

test('degrades silently for unavailable credentials, timeout/cancel and unknown stage', async () => {
  const missing = makeHandler({ resolve: async () => undefined }, lifetime.signal, () => assert.fail())
  assert.deepEqual(await (await missing(routed())).json(), { active: null })
  const broken = makeHandler(credentials, lifetime.signal, async () => { throw new Error(key) })
  assert.deepEqual(await (await broken(routed())).json(), { active: null })
  const unknown = makeHandler(credentials, lifetime.signal, async () => ({ active: { stage: 'unrecognized' } }))
  assert.deepEqual(await (await unknown(routed())).json(), { active: null })
  const invalidCount = makeHandler(credentials, lifetime.signal, async () => ({ active: { stage: 'load_context', part: 9, total: 4 } }))
  assert.deepEqual(await (await invalidCount(routed())).json(), { active: { stage: 'load_context' } })
  const requester = new AbortController()
  const canceled = makeHandler(credentials, lifetime.signal, async (_, __, signal) => {
    requester.abort()
    assert.equal(signal.aborted, true)
    return { active: { stage: 'connecting' } }
  })
  assert.deepEqual(await (await canceled(routed(undefined, { signal: requester.signal }))).json(), { active: null })
})

function bridgeResponse(statusCode, data, inspect = () => {}) {
  return (options, cb) => {
    inspect(options)
    const request = new EventEmitter()
    request.end = () => {
      const response = new EventEmitter()
      response.statusCode = statusCode
      response.destroy = () => {}
      cb(response)
      response.emit('data', Buffer.from(data))
      response.emit('end')
    }
    return request
  }
}

test('transport is direct loopback and never follows redirects', async () => {
  const active = { stage: 'waiting_for_model' }
  assert.deepEqual(await getBridgeStatus(expectedScope, key, lifetime.signal, bridgeResponse(200, JSON.stringify({ active }), opts => {
    assert.deepEqual(opts, {
      hostname: '127.0.0.1', port: 8400, path: '/v1/agy/status', method: 'GET',
      agent: false, signal: lifetime.signal,
      headers: { authorization: `Bearer ${key}`, 'x-agy-conversation': expectedScope, accept: 'application/json' },
    })
  })), { active })
  let requests = 0
  assert.equal(await getBridgeStatus(expectedScope, key, lifetime.signal, bridgeResponse(302, '', () => { requests++ })), null)
  assert.equal(requests, 1)
  assert.equal(await getBridgeStatus(expectedScope, key, lifetime.signal, bridgeResponse(200, 'x'.repeat(4097))), null)
  assert.equal(await getBridgeStatus(expectedScope, key, lifetime.signal, bridgeResponse(200, '<html>not JSON</html>')), null)
})

test('bundle cross-references Host entry, browser identity, resources and locale files', async () => {
  const file = name => readFile(new URL(name, import.meta.url), 'utf8')
  const manifest = JSON.parse(await file('package.json'))
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.ok((await file(manifest.dsh.bundle.patch)).includes(manifest.name))
  assert.ok((await file(manifest.exports['./client'])).includes(`id: '${manifest.name}'`))
  for (const locale of ['en', 'ru']) assert.ok(JSON.parse(await file(`locale/${locale}.json`)).meta.description)
  assert.match(await file(manifest.exports['./icon']), /viewBox="0 0 36 36"/)
})
