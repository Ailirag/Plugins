import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { validateHeaderValue } from 'node:http'

export const name = 'agy-progress'
export const inject = ['connection', 'credentials']
export const routePath = '/api/agy-progress/status'
const stages = new Set(['connecting', 'load_context', 'waiting_for_model', 'receiving_response'])

function result(active = null, status = 200) {
  return Response.json({ active }, { status, headers: { 'cache-control': 'no-store' } })
}

function projectStatus(data) {
  const active = data?.active
  if (!active || !stages.has(active.stage)) return null
  const { stage, part, total } = active
  return stage === 'load_context' && Number.isSafeInteger(part) && Number.isSafeInteger(total)
    && part > 0 && part <= total ? { stage, part, total } : { stage }
}

// Native HTTP connects directly to this literal loopback. No redirect handling,
// environment proxy, user-supplied destination, or incoming header forwarding.
export function getBridgeStatus(scope, key, signal, send = httpRequest) {
  return new Promise((resolve, reject) => {
    const upstream = send({
      hostname: '127.0.0.1', port: 8400, path: '/v1/agy/status', method: 'GET',
      agent: false, signal,
      headers: { authorization: `Bearer ${key}`, 'x-agy-conversation': scope, accept: 'application/json' },
    }, response => {
      response.once('error', reject)
      if (response.statusCode !== 200) {
        response.destroy()
        resolve(null)
        return
      }
      const chunks = []
      let bytes = 0
      response.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 4096) {
          response.destroy()
          resolve(null)
          return
        }
        chunks.push(chunk)
      })
      response.once('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch { resolve(null) }
      })
    })
    upstream.once('error', reject)
    upstream.end()
  })
}

export function makeHandler(credentials, lifetime, readStatus = getBridgeStatus) {
  return async request => {
    const url = new URL(request.url)
    const sessions = url.searchParams.getAll('session')
    if (url.pathname !== routePath || request.method !== 'GET') return result(null, 404)
    if (sessions.length !== 1 || !/^[A-Za-z0-9._:-]{1,160}$/.test(sessions[0])) return result(null, 400)
    const signal = AbortSignal.any([lifetime, request.signal, AbortSignal.timeout(1500)])
    try {
      if (signal.aborted) return result()
      const key = (await credentials.resolve('AGY_BRIDGE_KEY'))?.value?.trim()
      if (!key || signal.aborted) return result()
      validateHeaderValue('authorization', `Bearer ${key}`)
      const scope = createHash('sha256').update(sessions[0], 'utf8').digest('hex')
      const data = await readStatus(scope, key, signal)
      return result(signal.aborted ? null : projectStatus(data))
    } catch {
      // Optional presentation must never expose diagnostics, bearer, or raw bridge responses.
      return result()
    }
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    const lifecycle = new AbortController()
    const unregister = ctx.connection.fetch.register({
      path: routePath,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: makeHandler(ctx.credentials, lifecycle.signal),
    })
    return async () => {
      lifecycle.abort()
      await unregister()
    }
  }, 'agy-progress: authenticated status route')
}
