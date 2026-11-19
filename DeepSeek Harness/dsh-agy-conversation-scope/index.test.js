import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from './index.js'

const event = 'llm-pi-ai/request-headers'
const header = 'x-agy-conversation'
const target = {
  provider: 'antigravity',
  baseURL: 'http://127.0.0.1:8399/v1',
  model: 'gemini-4-neon-medium',
  sessionId: 'abc',
}

function register() {
  let listener
  apply({ on(name, callback) {
    assert.equal(name, event)
    assert.equal(listener, undefined)
    listener = callback
  } })
  assert.equal(typeof listener, 'function')
  return listener
}

function dispatch(listener, request, headers = new Headers()) {
  let calls = 0
  let seenByNext
  const downstream = new Headers()
  const result = listener(Object.freeze(request), headers, () => {
    calls++
    seenByNext = headers.get(header)
    return downstream
  })
  assert.equal(calls, 1)
  assert.equal(result, downstream)
  return seenByNext
}

test('sets SHA-256 as a model-hidden request header and preserves other headers', () => {
  const headers = new Headers({ 'x-keep': 'unchanged', 'X-AGY-Conversation': 'stale' })
  const scope = dispatch(register(), target, headers)
  assert.equal(scope, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(headers.get('x-keep'), 'unchanged')
})

test('same session retains its scope and a fork has a different scope', () => {
  const listener = register()
  const scope = dispatch(listener, target)
  assert.equal(dispatch(listener, { ...target, model: 'gemini-4-hydrogen-medium' }), scope)
  assert.notEqual(dispatch(listener, { ...target, sessionId: 'child' }), scope)
  assert.equal(dispatch(listener, { ...target, baseURL: 'http://127.0.0.1:8400/v1' }), scope)
})

test('only an exact local Antigravity inference route without an auxiliary purpose qualifies', () => {
  const listener = register()
  for (const override of [
    { provider: 'openai' },
    { baseURL: 'http://localhost:8399/v1' },
    { baseURL: 'http://127.0.0.1:8398/v1' },
    { baseURL: 'http://127.0.0.1:8399/v1/' },
    { baseURL: 'https://example.invalid/v1' },
    { purpose: 'session-title' },
    { purpose: 'compaction' },
    { sessionId: undefined },
    { sessionId: '' },
    { sessionId: 1 },
  ]) {
    assert.equal(dispatch(listener, { ...target, ...override }), null, JSON.stringify(override))
  }
})

test('a qualifying dispatch does not retain headers for later calls', () => {
  const listener = register()
  const first = new Headers()
  const scope = dispatch(listener, target, first)
  assert.equal(dispatch(listener, { ...target, purpose: 'compaction' }), null)
  assert.equal(first.get(header), scope)
})
