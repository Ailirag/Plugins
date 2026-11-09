/**
 * Host half of the balance dock bundle.
 *
 * The DeepSeek line is owned by the Client module: it reads the account Remote
 * for the wallet balance and the `tokenUsage` Session projection for the spend,
 * so no Host state is needed for it.
 *
 * What the Host does own is the GLM Coding Plan usage: the browser cannot call
 * Zhipu's console endpoint itself (the API key must not reach the page, and
 * CORS is unknown), so this half exposes one same-origin route,
 * `GET /balance-dock/plan-usage`, guarded by the composition's connection trust
 * fence — the same pattern the shipped open-in-app routes use. It reads the
 * key from the harness environment (`ZAI_CODING_CN_API_KEY`, published through
 * the `.credentials.yaml` refs map) and relays a normalized snapshot of the
 * 5-hour and weekly credit windows.
 */

/** Route the Client half fetches; both halves carry the same string. */
const ROUTE = '/balance-dock/plan-usage';

/** Upstream console endpoint; the coding-plan host for the CN account. */
const UPSTREAM = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit';

/** Floor between two upstream reads; the console endpoint is undocumented. */
const CACHE_MS = 60000;

/** One upstream attempt may take this long before the route answers stale. */
const TIMEOUT_MS = 10000;

/** Where the harness publishes credential env refs for a desktop profile. */
const CREDENTIALS_FILE = '.dsh/.credentials.yaml';

/** Env var the Z.AI coding provider authenticates with. */
const API_KEY_ENV = 'ZAI_CODING_CN_API_KEY';

export const inject = ['webServer', 'connection'];

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

/** Cached snapshot: { at, value } where value is the normalized JSON body. */
let cache = { at: 0, value: undefined };

/** In-flight upstream read, so concurrent browsers share one call. */
let pending = undefined;

/**
 * Read the coding-plan API key. The harness publishes the `.credentials.yaml`
 * refs map into its own environment; the file is only read when the variable
 * is absent, and only the flat `refs:` map of that file is consulted.
 * @returns the key, or undefined when none is configured.
 */
function apiKey() {
  const fromEnv = process.env[API_KEY_ENV];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  try {
    const text = readFileSync(`${homedir()}/${CREDENTIALS_FILE}`, 'utf8');
    const refs = text.slice(text.indexOf('\nrefs:'));
    const line = refs.split('\n').find((entry) => entry.startsWith(`  ${API_KEY_ENV}:`));
    if (line === undefined) return undefined;
    const value = line.slice(`  ${API_KEY_ENV}:`.length).trim();
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

/**
 * Normalize one credit window entry of the upstream `limits` array. The 5-hour
 * window always carries the smaller quota, so the smallest entry is it.
 * @param limits - the raw `data.limits` entries.
 * @returns the 5-hour and weekly windows, or undefined entries when absent.
 */
function pickWindows(limits) {
  const usable = Array.isArray(limits)
    ? limits.filter((entry) => entry !== null && typeof entry === 'object' && Number.isFinite(entry.percentage))
    : [];
  const byQuota = usable.toSorted((left, right) => (left.usage ?? 0) - (right.usage ?? 0));
  const fiveHour = byQuota[0];
  const weekly = byQuota.find((entry) => entry !== fiveHour);
  return { fiveHour: normWindow(fiveHour), weekly: normWindow(weekly) };
}

/**
 * Normalize one upstream window entry into the shape the Client renders.
 * @param entry - raw `data.limits` entry.
 * @returns the normalized window, or undefined without a usable entry.
 */
function normWindow(entry) {
  if (entry === undefined) return undefined;
  return {
    percentage: entry.percentage,
    used: entry.currentValue,
    limit: entry.usage,
    resetAt: Number.isFinite(entry.nextResetTime) ? entry.nextResetTime : undefined,
  };
}

/**
 * Read one upstream snapshot. Never throws: every outcome becomes a JSON body
 * the Client can render or quietly ignore.
 * @returns the normalized snapshot.
 */
async function readUpstream() {
  const key = apiKey();
  if (key === undefined) return { ok: false, reason: 'no-key' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timed out')), TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(UPSTREAM, {
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, reason: `upstream ${response.status}` };
    const body = await response.json();
    const data = body?.data;
    if (body?.success !== true || data === null || typeof data !== 'object') {
      // Surface the upstream complaint ("当前用户不存在coding plan" and friends):
      // it is the only way the dock can explain a missing subscription.
      const detail = typeof body?.msg === 'string' && body.msg !== '' ? body.msg
        : body?.code !== undefined ? String(body.code) : 'shape';
      return { ok: false, reason: `upstream: ${detail}` };
    }
    return {
      ok: true,
      plan: typeof data.level === 'string' ? data.level : undefined,
      ...pickWindows(data.limits),
    };
  } catch (error) {
    return { ok: false, reason: error?.message === undefined ? 'upstream failed' : String(error.message) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Answer with the cached snapshot when fresh, otherwise share the in-flight
 * read or start one.
 * @returns the snapshot promise.
 */
function snapshot() {
  const now = Date.now();
  if (now - cache.at < CACHE_MS && cache.value !== undefined) return cache.value;
  if (pending === undefined) {
    pending = readUpstream()
      .then((value) => {
        cache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        pending = undefined;
      });
  }
  return pending;
}

/**
 * Answer one JSON response.
 * @param res - outgoing HTTP response.
 * @param value - JSON body.
 */
function sendJson(res, value) {
  const body = JSON.stringify(value);
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

/**
 * Register the plan-usage route.
 * @param ctx - Host context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    handler: async (req, res) => {
      const rejection = ctx.connection.requestRejection(req);
      if (rejection !== undefined) {
        res.statusCode = rejection;
        res.end();
        return;
      }
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        res.statusCode = 405;
        res.end();
        return;
      }
      sendJson(res, await snapshot());
    },
  }), `balance dock: GET ${ROUTE}`);
}
