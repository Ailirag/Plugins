/**
 * Host-side collector for the memory status line.
 *
 * Nothing here talks to memory content: it reads the local client's status
 * files, the two loopback health endpoints of the personal-memory relay and
 * hub, and the workspace of the most recently active session. Then it answers
 * one question for the status bar — is the personal memory pipe healthy, and
 * is the current folder even part of it.
 *
 * GT exclusion mirrors `~/.personal-memory/app/scope.py`: a path segment
 * `gt shared` (with a space, underscore or dash) and the configured
 * `exclude_roots` are excluded before capture; this module repeats those rules
 * so the badge tells the same truth as the collector.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Root of the personal-memory client install, overridable for tests. */
const MEMORY_DIR = envPath('PERSONAL_MEMORY_HOME') ?? join(homedir(), '.personal-memory');

/** Root of the Harness profile storage, overridable for tests. */
const DSH_DIR = envPath('DSH_HOME') ?? join(homedir(), '.dsh');

const CAPTURE_PATH = join(MEMORY_DIR, 'state', 'capture-status.json');
const SUPERVISOR_PATH = join(MEMORY_DIR, 'state', 'supervisor-status.json');
const PROJECTS_PATH = join(MEMORY_DIR, 'app', 'projects.json');
const PROJCACHE_DIR = join(DSH_DIR, 'storages', 'session_projcache', 'sessions');

/** Local relay (client mode) and the SSH-forwarded hub (server mode). */
const RELAY_BASE = 'http://127.0.0.1:37880';
const HUB_BASE = 'http://127.0.0.1:37882';
const RELAY_HEALTH = `${RELAY_BASE}/api/health`;
const HUB_HEALTH = `${HUB_BASE}/api/health`;

/** Both loopback endpoints speak the same memory API; the relay is tried first. */
const MEMORY_BASES = [RELAY_BASE, HUB_BASE];

/** Same expression as `scope.py`'s GT guard, ported to JavaScript. */
const GT_PATTERN = /(?:^|[/\\])gt[ _-]+shared(?:[/\\]|$)/i;

/**
 * Read one environment override.
 * @param name - variable name.
 * @returns the trimmed value, or undefined when unset or blank.
 */
function envPath(name) {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Coerce a possibly missing count to a number.
 * @param value - raw value.
 * @returns a finite integer, or 0.
 */
function count(value) {
  return Number.isFinite(value) ? Math.trunc(value) : 0;
}

/**
 * Normalize a path the way the memory client compares them.
 * @param value - filesystem path.
 * @returns slash-separated, lower-cased, trailing-separator-free path.
 */
export function normalizePath(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * Whether a folder is kept out of the personal memory.
 * @param cwd - workspace folder.
 * @param excludeRoots - `exclude_roots` from projects.json.
 * @returns the verdict and the human-readable cause.
 */
export function exclusionOf(cwd, excludeRoots = []) {
  const value = normalizePath(cwd);
  if (value === '') return { excluded: false, reason: '' };
  if (GT_PATTERN.test(value)) return { excluded: true, reason: 'GT Shared' };
  for (const root of excludeRoots) {
    const other = normalizePath(root);
    if (other === '') continue;
    if (value === other || value.startsWith(`${other}/`)) {
      return { excluded: true, reason: String(root) };
    }
  }
  return { excluded: false, reason: '' };
}

/**
 * Read one JSON file.
 * @param path - absolute file path.
 * @returns the parsed document, or undefined when absent or malformed.
 */
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Query one loopback health endpoint.
 * @param url - exact health URL.
 * @returns the health summary, with `online` false on any failure.
 */
async function readHealth(url) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(1500),
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return { online: false, error: `http ${response.status}` };
    const body = await response.json();
    return {
      online: true,
      status: typeof body?.status === 'string' ? body.status : undefined,
      mode: typeof body?.mode === 'string' ? body.mode : undefined,
      domain: typeof body?.domain === 'string' ? body.domain : undefined,
      queued: count(body?.queued),
      rejected: count(body?.rejected),
      projects: Array.isArray(body?.projects) ? body.projects.length : undefined,
    };
  } catch (error) {
    return { online: false, error: typeof error?.name === 'string' ? error.name : 'unreachable' };
  }
}

/**
 * Call one personal-memory HTTP API path, falling back to the hub tunnel.
 * @param path - API path with a leading slash.
 * @returns the parsed JSON document.
 * @throws when neither endpoint answers.
 */
async function memoryApi(path) {
  let failure;
  for (const base of MEMORY_BASES) {
    try {
      const response = await fetch(`${base}${path}`, {
        signal: AbortSignal.timeout(3000),
        headers: { accept: 'application/json' },
      });
      if (!response.ok) {
        failure = new Error(`http ${response.status}`);
        continue;
      }
      return await response.json();
    } catch (error) {
      failure = error;
    }
  }
  throw failure instanceof Error ? failure : new Error('memory unavailable');
}

/**
 * A compact human name for an automatically derived project id.
 * `personal-startpack-deepseek-36622ded41b4` becomes `startpack-deepseek`.
 * @param project - raw project id.
 * @returns the display name.
 */
export function projectLabel(project) {
  let name = typeof project === 'string' ? project : '';
  if (name.startsWith('personal-')) name = name.slice('personal-'.length);
  return name.replace(/-[0-9a-f]{12}$/i, '');
}

/**
 * The device suffix the digest titles carry, e.g. `... · mac`.
 * @param title - digest title.
 * @returns the device name, or undefined.
 */
function deviceFromTitle(title) {
  const match = /·\s*([a-z0-9._-]{1,24})\s*$/i.exec(typeof title === 'string' ? title : '');
  return match === null ? undefined : match[1];
}

/**
 * Trim one observation into the shape the panel renders.
 * @param item - raw observation from the memory API.
 * @returns the compact observation.
 */
function mapObservation(item) {
  const title = typeof item?.title === 'string' ? item.title : '';
  const narrative = typeof item?.narrative === 'string' ? item.narrative : '';
  return {
    id: Number.isFinite(item?.id) ? item.id : undefined,
    title,
    project: typeof item?.project === 'string' ? item.project : undefined,
    projectLabel: projectLabel(item?.project),
    source: typeof item?.platform_source === 'string' ? item.platform_source : undefined,
    type: typeof item?.type === 'string' ? item.type : undefined,
    device: deviceFromTitle(title),
    createdAt: Number.isFinite(item?.created_at_epoch) ? item.created_at_epoch : undefined,
    narrative: narrative.length > 8000 ? `${narrative.slice(0, 8000)}…` : narrative,
  };
}

/**
 * Read one page of recent digests.
 * @param query - page size, offset and optional project filter.
 * @returns the page of compact observations.
 */
export async function listObservations({ limit = 20, offset = 0, project } = {}) {
  const search = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (typeof project === 'string' && project !== '') search.set('project', project);
  const body = await memoryApi(`/api/observations?${search.toString()}`);
  const items = Array.isArray(body?.items) ? body.items.map(mapObservation) : [];
  return {
    at: Date.now(),
    offset,
    limit,
    project: typeof project === 'string' ? project : undefined,
    hasMore: body?.hasMore === true,
    items,
  };
}

/**
 * Read the topics of the personal memory with their digest counts.
 * @returns the project overview.
 */
export async function projectsOverview() {
  const [projectsResult, observationsResult] = await Promise.allSettled([
    memoryApi('/api/projects'),
    memoryApi('/api/observations?limit=200&offset=0'),
  ]);
  const projectsDoc = projectsResult.status === 'fulfilled' ? projectsResult.value : undefined;
  const observationsDoc = observationsResult.status === 'fulfilled' ? observationsResult.value : undefined;
  const names = Array.isArray(projectsDoc?.projects) ? projectsDoc.projects : [];
  const items = Array.isArray(observationsDoc?.items) ? observationsDoc.items : [];
  const stats = new Map();
  for (const item of items) {
    const project = typeof item?.project === 'string' ? item.project : '';
    if (project === '') continue;
    const entry = stats.get(project) ?? { count: 0, lastAt: 0 };
    entry.count += 1;
    const at = Number.isFinite(item?.created_at_epoch) ? item.created_at_epoch : 0;
    if (at > entry.lastAt) entry.lastAt = at;
    stats.set(project, entry);
  }
  for (const source of Object.values(projectsDoc?.projectsBySource ?? {})) {
    if (!Array.isArray(source)) continue;
    for (const name of source) if (!names.includes(name)) names.push(name);
  }
  return {
    at: Date.now(),
    total: items.length,
    sources: Array.isArray(projectsDoc?.sources) ? projectsDoc.sources : [],
    projects: names.map((name) => {
      const entry = stats.get(name);
      return {
        id: name,
        label: projectLabel(name),
        count: entry?.count ?? 0,
        lastAt: entry?.lastAt || undefined,
      };
    }),
  };
}

/**
 * Whether a process id is alive.
 * @param pid - process id from the supervisor status.
 * @returns true when the process exists (or exists but is owned elsewhere).
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Workspace of the most recently written session projection cache.
 * Used only while the Host has not seen a live session yet.
 * @returns the folder and the cache write time, or undefined.
 */
export async function lastSessionCwd() {
  let names;
  try {
    names = await readdir(PROJCACHE_DIR);
  } catch {
    return undefined;
  }
  let newest;
  let newestMs = -1;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(PROJCACHE_DIR, name);
    try {
      const info = await stat(path);
      if (info.mtimeMs > newestMs) {
        newest = path;
        newestMs = info.mtimeMs;
      }
    } catch {
      // A session cache may disappear between readdir and stat.
    }
  }
  if (newest === undefined) return undefined;
  const parsed = await readJson(newest);
  const cwd = parsed?.record?.identity?.cwd;
  if (typeof cwd !== 'string' || cwd === '') return undefined;
  return { cwd, updatedAt: Math.round(newestMs) };
}

/**
 * Collect the whole status snapshot.
 * @param options - the folder to judge and the sampling moment.
 * @returns one JSON-serializable status document.
 */
export async function collectStatus({ cwd, now = Date.now() } = {}) {
  const [capture, supervisor, projects, relay, hub] = await Promise.all([
    readJson(CAPTURE_PATH),
    readJson(SUPERVISOR_PATH),
    readJson(PROJECTS_PATH),
    readHealth(RELAY_HEALTH),
    readHealth(HUB_HEALTH),
  ]);

  const excludeRoots = Array.isArray(projects?.exclude_roots) ? projects.exclude_roots : [];
  const scope = exclusionOf(cwd, excludeRoots);

  const counters = Array.isArray(capture?.counters) ? capture.counters : [];
  const dsh = counters.find((entry) => entry?.harness === 'dsh') ?? {};
  const totals = counters.reduce(
    (sum, entry) => ({
      accepted: sum.accepted + count(entry?.accepted),
      excluded: sum.excluded + count(entry?.excluded),
      errors: sum.errors + count(entry?.errors),
    }),
    { accepted: 0, excluded: 0, errors: 0 },
  );
  const capturedAt = Number.isFinite(capture?.updated) ? Math.round(capture.updated * 1000) : undefined;
  const supervisorAt = Number.isFinite(supervisor?.updated) ? Math.round(supervisor.updated * 1000) : undefined;

  return {
    at: now,
    device: typeof projects?.device === 'string' && projects.device !== '' ? projects.device : undefined,
    cwd: typeof cwd === 'string' && cwd !== '' ? cwd : undefined,
    excluded: scope.excluded,
    excludedReason: scope.reason,
    capture: {
      updatedAt: capturedAt,
      sources: capture?.sources ?? {},
      dsh: {
        accepted: count(dsh.accepted),
        excluded: count(dsh.excluded),
        errors: count(dsh.errors),
      },
      totals,
    },
    isolation: {
      rule: 'gt shared',
      excludeRoots: excludeRoots.map((root) => String(root)),
      excludedByHarness: counters.map((entry) => ({
        harness: typeof entry?.harness === 'string' ? entry.harness : 'unknown',
        accepted: count(entry?.accepted),
        excluded: count(entry?.excluded),
      })),
    },
    supervisor: {
      running: pidAlive(count(supervisor?.pid)),
      pid: count(supervisor?.pid) || undefined,
      updatedAt: supervisorAt,
      children: supervisor?.children ?? undefined,
    },
    relay,
    hub,
  };
}
