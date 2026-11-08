/**
 * Host half of the memory status bar.
 *
 * The bar itself lives in the Client half (`shell.bottom`). This half answers
 * three same-origin routes behind the composition's connection trust fence:
 *
 *   GET /memory-status/status        health, counters, device, GT scope
 *   GET /memory-status/observations  one page of recent digests
 *   GET /memory-status/projects      topics with their digest counts
 *
 * Only `status` is polled. The two lists are read when the panel opens, so the
 * bar stays cheap and the memory hub is touched on demand.
 *
 * The workspace is the one of the most recently active Session. The root slot
 * carries no Session binding, so the folder is learned from `session/created`
 * and `api-session/activity`, with the newest session projection cache as the
 * cold-start fallback.
 */

import { collectStatus, lastSessionCwd, listObservations, projectsOverview } from './status.js';

/** Routes the Client half reads; both halves carry the same strings. */
const ROUTES = {
  status: '/memory-status/status',
  observations: '/memory-status/observations',
  projects: '/memory-status/projects',
};

/** Snapshot reuse windows: a burst of tabs must not hammer the filesystem. */
const STATUS_CACHE_MS = 5000;
const OBSERVATIONS_CACHE_MS = 10000;
const PROJECTS_CACHE_MS = 30000;

/** Services required by the routes. */
export const inject = ['webServer', 'connection', 'sessions'];

/**
 * Answer one JSON response.
 * @param res - outgoing HTTP response.
 * @param status - HTTP status.
 * @param value - JSON body.
 */
function sendJson(res, status, value) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(value));
}

/**
 * Whether this request is a plain GET.
 * @param req - incoming request.
 * @param res - outgoing response, answered with 405 when not.
 * @returns true for a GET.
 */
function requireGet(req, res) {
  if (req.method === 'GET') return true;
  res.setHeader('allow', 'GET');
  res.statusCode = 405;
  res.end();
  return false;
}

/**
 * Register the status, digest and topic routes.
 * @param ctx - Host context.
 */
export function apply(ctx) {
  /** Folder of the last Session the Host saw, if any. */
  let activeCwd = '';
  /** Status snapshot and its age. */
  let statusCache;
  let statusAt = 0;
  /** Digest page cache keyed by limit:offset:project. */
  const observationCache = new Map();
  /** Topic overview and its age. */
  let projectsCache;
  let projectsAt = 0;

  const remember = (cwd) => {
    if (typeof cwd === 'string' && cwd !== '') activeCwd = cwd;
  };

  // A new or restored Session announces its immutable header, which carries the
  // workspace folder. This is the accurate source while the page is connected.
  ctx.on('session/created', (session) => {
    try {
      remember(session?.header?.cwd);
    } catch {
      // A listener must never veto creation.
    }
  });

  // A user message in an existing Session also identifies the active folder.
  ctx.on('api-session/activity', (sessionId) => {
    try {
      remember(ctx.sessions.get(sessionId)?.header?.cwd);
    } catch {
      // The Session may be gone already.
    }
  });

  const resolveCwd = async () => {
    if (activeCwd !== '') return activeCwd;
    try {
      const newest = await lastSessionCwd();
      return newest?.cwd ?? '';
    } catch {
      return '';
    }
  };

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.status,
    handler: async (req, res) => {
      const rejection = ctx.connection.requestRejection(req);
      if (rejection !== undefined) {
        res.statusCode = rejection;
        res.end();
        return;
      }
      if (!requireGet(req, res)) return;
      try {
        const now = Date.now();
        if (statusCache === undefined || now - statusAt > STATUS_CACHE_MS) {
          statusCache = await collectStatus({ cwd: await resolveCwd(), now });
          statusAt = now;
        }
        sendJson(res, 200, statusCache);
      } catch (error) {
        ctx.logger?.warn?.('memory-status: status collection failed', error);
        sendJson(res, 500, { at: Date.now(), error: 'collection failed' });
      }
    },
  }), `memory-status: GET ${ROUTES.status}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.observations,
    handler: async (req, res) => {
      const rejection = ctx.connection.requestRejection(req);
      if (rejection !== undefined) {
        res.statusCode = rejection;
        res.end();
        return;
      }
      if (!requireGet(req, res)) return;
      try {
        const url = new URL(req.url ?? ROUTES.observations, 'http://127.0.0.1');
        const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '20', 10);
        const rawOffset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 20;
        const offset = Number.isFinite(rawOffset) ? Math.min(2000, Math.max(0, rawOffset)) : 0;
        const project = (url.searchParams.get('project') ?? '').slice(0, 200);
        const key = `${limit}:${offset}:${project}`;
        const now = Date.now();
        const cached = observationCache.get(key);
        if (cached !== undefined && now - cached.at < OBSERVATIONS_CACHE_MS) {
          sendJson(res, 200, cached.value);
          return;
        }
        const value = await listObservations({ limit, offset, project });
        observationCache.set(key, { at: now, value });
        if (observationCache.size > 24) {
          for (const [entryKey, entry] of observationCache) {
            if (now - entry.at > OBSERVATIONS_CACHE_MS) observationCache.delete(entryKey);
          }
        }
        sendJson(res, 200, value);
      } catch (error) {
        ctx.logger?.warn?.('memory-status: digests unavailable', error);
        sendJson(res, 502, { at: Date.now(), error: 'memory_unavailable' });
      }
    },
  }), `memory-status: GET ${ROUTES.observations}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.projects,
    handler: async (req, res) => {
      const rejection = ctx.connection.requestRejection(req);
      if (rejection !== undefined) {
        res.statusCode = rejection;
        res.end();
        return;
      }
      if (!requireGet(req, res)) return;
      try {
        const now = Date.now();
        if (projectsCache === undefined || now - projectsAt > PROJECTS_CACHE_MS) {
          projectsCache = await projectsOverview();
          projectsAt = now;
        }
        sendJson(res, 200, projectsCache);
      } catch (error) {
        ctx.logger?.warn?.('memory-status: topics unavailable', error);
        sendJson(res, 502, { at: Date.now(), error: 'memory_unavailable' });
      }
    },
  }), `memory-status: GET ${ROUTES.projects}`);
}
