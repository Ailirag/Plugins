import { createHash } from 'node:crypto'

const provider = 'antigravity'
const baseURLs = new Set(['http://127.0.0.1:8399/v1', 'http://127.0.0.1:8400/v1'])
const headerName = 'x-agy-conversation'

export function apply(ctx) {
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    if (request.provider === provider && baseURLs.has(request.baseURL)
        && request.purpose === undefined && typeof request.sessionId === 'string'
        && request.sessionId !== '') {
      headers.set(headerName, createHash('sha256').update(request.sessionId, 'utf8').digest('hex'))
    }
    return next()
  })
}
