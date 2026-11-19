import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OWN_PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_POOL_REL = '.agents/worktrees';
const DEFAULT_BRANCH_PREFIX = 'ts-';
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

const repoLocks = new Map();
let cachedSessionSdkPromise = null;
const recordedSessionWorktrees = new Set();
const excludedRepoKeys = new Set();
const excludedCwdCache = new Set();
const nonGitCwdCache = new Set();

async function hasGitMarkerUpward(dir) {
  let cur = path.resolve(dir);
  for (;;) {
    const marker = await stat(path.join(cur, '.git')).catch(() => null);
    if (marker) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

const CYR_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function normLockKey(p) {
  const resolved = path.resolve(String(p ?? ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function withRepoLock(repoRoot, fn) {
  const key = normLockKey(repoRoot);
  const prev = repoLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  repoLocks.set(key, tail);
  void tail.then(() => {
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  });
  return run;
}

export function slugifyForBranch(text, maxLen = 28) {
  const lower = String(text ?? '').trim().toLowerCase();
  let out = '';
  for (const ch of lower) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) out += ch;
    else if (Object.hasOwn(CYR_MAP, ch)) out += CYR_MAP[ch];
    else out += '-';
  }
  return out.replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, maxLen).replace(/-+$/g, '');
}

export function isSafeRelativeBranch(branch) {
  const raw = String(branch ?? '').trim();
  if (!raw || raw.length > 120 || raw.startsWith('-') || raw.endsWith('.') || raw.endsWith('.lock')) return false;
  if (raw.includes('\\') || raw.includes(':') || raw.includes('..') || raw.includes('@{') || /[\x00-\x20~^?*[\]]/.test(raw)) return false;
  const parts = raw.split('/');
  return parts.every(part => part.length > 0 && part !== '.' && part !== '..' && !part.startsWith('.') && !part.endsWith('.lock'));
}

export function defaultBranchForCard({ cardId = '', title = '', prefix = DEFAULT_BRANCH_PREFIX } = {}) {
  const cleanCard = String(cardId ?? '')
    .replace(/^card[-_]?/i, '')
    .replace(/[^a-zA-Z0-9]+/g, '')
    .toLowerCase()
    .slice(0, 8) || Math.random().toString(16).slice(2, 10);
  const slug = slugifyForBranch(title, 26);
  const candidate = slug ? `${prefix}${cleanCard}-${slug}` : `${prefix}${cleanCard}`;
  return candidate.slice(0, 64).replace(/-+$/g, '');
}

export function normalizeGitConfig(raw, fallbackRepoRoot = '') {
  if (!raw || typeof raw !== 'object') return null;
  const enabled = Boolean(raw.enabled);
  const repoRoot = String(raw.repoRoot ?? '').trim() || (enabled ? String(fallbackRepoRoot ?? '').trim() : '');
  const baseRef = String(raw.baseRef ?? '').trim().slice(0, 120);
  const branch = String(raw.branch ?? '').trim().slice(0, 120);
  const worktreeBaseDir = String(raw.worktreeBaseDir ?? '').trim().slice(0, 1024);
  const autoCommit = raw.autoCommit !== false;
  const cleanupOnDone = raw.cleanupOnDone !== false;
  if (!enabled && !repoRoot && !baseRef && !branch && !worktreeBaseDir) return null;
  return {
    enabled,
    ...(repoRoot ? { repoRoot } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(branch ? { branch } : {}),
    ...(worktreeBaseDir ? { worktreeBaseDir } : {}),
    autoCommit,
    cleanupOnDone,
  };
}

function cleanGitEnv(extraEnv = {}) {
  const base = { ...process.env };
  for (const key of Object.keys(base)) {
    if (key.startsWith('GIT_DIR') || key.startsWith('GIT_WORK_TREE') || key.startsWith('GIT_INDEX_FILE') || key.startsWith('GIT_OBJECT_DIRECTORY')) {
      delete base[key];
    }
  }
  return {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    ...extraEnv,
  };
}

export function runGit(cwd, args, { gitCommand = 'git', timeoutMs = DEFAULT_TIMEOUT_MS, allowedExitCodes = [0], signal, env } = {}) {
  const fullArgs = [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.longpaths=true',
    '-c', 'core.quotePath=false',
    ...(cwd ? ['-C', cwd] : []),
    ...args,
  ];
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Git operation aborted'));
      return;
    }
    const child = execFile(
      gitCommand,
      fullArgs,
      {
        encoding: 'utf8',
        maxBuffer: MAX_OUTPUT_BYTES,
        timeout: timeoutMs,
        windowsHide: true,
        signal,
        env: cleanGitEnv(env),
      },
      (error, stdout = '', stderr = '') => {
        const code = error == null ? 0 : (typeof error.code === 'number' ? error.code : -1);
        if (allowedExitCodes.includes(code)) {
          resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: code });
          return;
        }
        const detail = String(stderr || stdout || error?.message || 'Git command failed').trim().slice(0, 800);
        const err = new Error(`git ${args[0] ?? ''} failed: ${detail}`);
        err.exitCode = code;
        err.stderr = String(stderr);
        reject(err);
      },
    );
    child.stdin?.end();
  });
}

async function isDirectory(dirPath) {
  if (!dirPath) return false;
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

function insideDir(root, candidate) {
  const r = normLockKey(root);
  const c = normLockKey(candidate);
  const rel = path.relative(r, c);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function assertSafeTargetDir(worktreePath, repoRoot) {
  const resolvedWt = path.resolve(worktreePath);
  const resolvedRepo = path.resolve(repoRoot);
  if (normLockKey(resolvedWt) === normLockKey(resolvedRepo)) {
    throw new Error('Папка worktree не может совпадать с корнем основного репозитория.');
  }
  const controlRoots = [
    path.join(homedir(), '.dsh'),
    process.env.DSH_HOME,
    process.env.DSH_PROFILE_DIR,
    OWN_PACKAGE_ROOT,
  ].filter(Boolean);
  for (const ctrl of controlRoots) {
    if (insideDir(ctrl, resolvedWt)) {
      throw new Error('Папка worktree не может размещаться внутри системного каталога DSH или плагина.');
    }
  }
}

async function buildFilterOverrides(worktreePath, options) {
  const configured = await runGit(worktreePath, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], {
    ...options,
    allowedExitCodes: [0, 1],
  });
  const drivers = new Set();
  for (const key of configured.stdout.split('\0')) {
    const sep = key.lastIndexOf('.');
    if (sep > 'filter.'.length && ['clean', 'smudge', 'process', 'required'].includes(key.slice(sep + 1))) {
      drivers.add(key.slice('filter.'.length, sep));
    }
  }
  if (drivers.size === 0) return {};
  const overrides = { GIT_CONFIG_COUNT: String(drivers.size * 4) };
  let idx = 0;
  for (const driver of drivers) {
    for (const attr of ['clean', 'smudge', 'process', 'required']) {
      overrides[`GIT_CONFIG_KEY_${idx}`] = `filter.${driver}.${attr}`;
      overrides[`GIT_CONFIG_VALUE_${idx}`] = attr === 'required' ? 'false' : '';
      idx += 1;
    }
  }
  return overrides;
}

async function listRegisteredWorktrees(repoRoot, options) {
  const res = await runGit(repoRoot, ['worktree', 'list', '--porcelain', '-z'], options);
  const entries = [];
  let current = null;
  for (const field of res.stdout.split('\0')) {
    if (field.startsWith('worktree ')) {
      current = { path: path.resolve(field.slice('worktree '.length)), branch: '', head: '', prunable: false, locked: false };
      entries.push(current);
    } else if (current && field.startsWith('branch refs/heads/')) {
      current.branch = field.slice('branch refs/heads/'.length);
    } else if (current && field.startsWith('HEAD ')) {
      current.head = field.slice('HEAD '.length).trim();
    } else if (current && (field === 'prunable' || field.startsWith('prunable '))) {
      current.prunable = true;
    } else if (current && (field === 'locked' || field.startsWith('locked '))) {
      current.locked = true;
    }
  }
  return entries;
}

async function ensurePoolDirectory(poolPath, isInRepoPool) {
  let created = false;
  await mkdir(path.dirname(poolPath), { recursive: true });
  try {
    await mkdir(poolPath);
    created = true;
  } catch (err) {
    if (err?.code !== 'EEXIST' || !(await isDirectory(poolPath))) throw err;
  }
  if (isInRepoPool && created) {
    try {
      await writeFile(path.join(poolPath, '.gitignore'), '*\n', { flag: 'wx' });
    } catch {
      // Existing .gitignore is preserved.
    }
  }
}

export async function inspectGitRepo(dir, options = {}) {
  const rawDir = String(dir ?? '').trim();
  if (!rawDir || !path.isAbsolute(rawDir)) {
    return { isGitRepo: false, reason: 'PATH_NOT_ABSOLUTE' };
  }
  if (!(await isDirectory(rawDir))) {
    return { isGitRepo: false, reason: 'DIRECTORY_NOT_FOUND' };
  }
  try {
    const topRes = await runGit(rawDir, ['rev-parse', '--show-toplevel'], options);
    const currentTop = path.resolve(topRes.stdout.trim());
    const [commonRes, gitDirRes] = await Promise.all([
      runGit(currentTop, ['rev-parse', '--path-format=absolute', '--git-common-dir'], options),
      runGit(currentTop, ['rev-parse', '--path-format=absolute', '--git-dir'], options),
    ]);
    const commonDir = path.resolve(commonRes.stdout.trim());
    const gitDir = path.resolve(gitDirRes.stdout.trim());
    const isLinkedWorktree = normLockKey(commonDir) !== normLockKey(gitDir);

    let repoRoot = currentTop;
    if (isLinkedWorktree && path.basename(commonDir).toLowerCase() === '.git') {
      const candidatePrimary = path.dirname(commonDir);
      if (await isDirectory(candidatePrimary)) {
        repoRoot = candidatePrimary;
      }
    }

    const headSym = await runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { ...options, allowedExitCodes: [0, 1] });
    const currentBranch = headSym.exitCode === 0 ? headSym.stdout.trim() : '';

    const originHead = await runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { ...options, allowedExitCodes: [0, 1] });
    const originDefault = originHead.exitCode === 0 ? originHead.stdout.trim().replace(/^origin\//, '') : '';

    const refsRes = await runGit(
      repoRoot,
      ['for-each-ref', '--sort=-committerdate', '--count=80', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin'],
      options,
    );
    const localBranches = [];
    const remoteBranches = [];
    for (const line of refsRes.stdout.split(/\r?\n/)) {
      const ref = line.trim();
      if (!ref || ref === 'origin/HEAD' || ref === 'origin') continue;
      if (ref.startsWith('origin/')) {
        remoteBranches.push(ref);
      } else {
        localBranches.push(ref);
      }
    }

    const nonWorktreeLocal = localBranches.filter(b => !b.startsWith('dsh-') && !b.startsWith('ts-') && !b.startsWith('ts/'));
    const preferredOrder = ['main', 'master', 'develop', 'dev'];
    const defaultBaseRef =
      (originDefault && localBranches.includes(originDefault) ? originDefault : '') ||
      preferredOrder.find(name => localBranches.includes(name)) ||
      (currentBranch && !currentBranch.startsWith('dsh-') && !currentBranch.startsWith('ts-') ? currentBranch : '') ||
      nonWorktreeLocal[0] ||
      currentBranch ||
      originDefault ||
      remoteBranches[0] ||
      'HEAD';

    const mergedBranches = [...new Set([
      ...(defaultBaseRef && defaultBaseRef !== 'HEAD' ? [defaultBaseRef] : []),
      ...nonWorktreeLocal,
      ...remoteBranches.filter(r => !localBranches.includes(r.slice('origin/'.length))),
      ...localBranches.filter(b => !nonWorktreeLocal.includes(b)),
    ])].slice(0, 60);

    return {
      isGitRepo: true,
      repoRoot,
      checkoutRoot: currentTop,
      isLinkedWorktree,
      currentBranch: currentBranch || null,
      defaultBaseRef,
      branches: mergedBranches,
    };
  } catch (error) {
    return {
      isGitRepo: false,
      reason: String(error?.message ?? error).slice(0, 300),
    };
  }
}

export async function ensureCardWorktree({
  repoRoot: requestedRepoRoot,
  baseRef: requestedBaseRef = '',
  branch: requestedBranch = '',
  cardId = '',
  title = '',
  worktreeBaseDir = '',
  existingWorktreePath = '',
  existingBaseSha = '',
  signal,
  gitCommand = 'git',
} = {}) {
  const info = await inspectGitRepo(requestedRepoRoot, { gitCommand, signal });
  if (!info.isGitRepo) {
    throw new Error(`Указанная папка не является Git-репозиторием (${requestedRepoRoot || 'пусто'}): ${info.reason || ''}`.trim());
  }
  const repoRoot = info.repoRoot;

  return withRepoLock(repoRoot, async () => {
    const opts = { gitCommand, signal };

    // 1. Reuse existing worktree on rework / stage resume if still valid and belongs to this repo.
    if (existingWorktreePath && (await isDirectory(existingWorktreePath))) {
      const resolvedExisting = path.resolve(existingWorktreePath);
      const registered = await listRegisteredWorktrees(repoRoot, opts);
      const matchedReg = registered.find(entry => normLockKey(entry.path) === normLockKey(resolvedExisting));
      if (matchedReg && normLockKey(resolvedExisting) !== normLockKey(repoRoot)) {
        const headRes = await runGit(resolvedExisting, ['rev-parse', 'HEAD'], opts);
        const headSha = headRes.stdout.trim();
        const defaultPool = path.resolve(repoRoot, DEFAULT_POOL_REL);
        return {
          repoRoot,
          worktreePath: resolvedExisting,
          branch: matchedReg.branch || requestedBranch || 'HEAD',
          baseRef: requestedBaseRef || info.defaultBaseRef || 'HEAD',
          baseSha: existingBaseSha || headSha,
          headSha,
          reused: true,
          inRepoPool: insideDir(defaultPool, resolvedExisting),
        };
      }
    }

    const effectiveBaseRef = String(requestedBaseRef || info.defaultBaseRef || 'HEAD').trim();
    const baseVerify = await runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${effectiveBaseRef}^{commit}`], opts);
    const baseSha = baseVerify.stdout.trim();

    const explicitBranch = String(requestedBranch ?? '').trim();
    let targetBranch = explicitBranch || defaultBranchForCard({ cardId, title });
    if (!isSafeRelativeBranch(targetBranch)) {
      throw new Error(`Недопустимое имя Git-ветки: «${targetBranch}». Используйте латиницу, цифры, дефис или слэш.`);
    }
    await runGit(repoRoot, ['check-ref-format', `refs/heads/${targetBranch}`], opts);

    // Prune stale missing worktrees first so dead registrations do not block reuse.
    await runGit(repoRoot, ['worktree', 'prune'], opts).catch(() => {});
    const registered = await listRegisteredWorktrees(repoRoot, opts);

    const customBase = String(worktreeBaseDir ?? '').trim();
    if (customBase && !path.isAbsolute(customBase)) {
      throw new Error(`Базовая папка worktree должна быть абсолютным путём: ${customBase}`);
    }
    const isInRepoPool = !customBase;
    const poolPath = isInRepoPool
      ? path.resolve(repoRoot, DEFAULT_POOL_REL)
      : path.resolve(customBase, path.basename(repoRoot) || 'repo');

    // If auto-generated branch already exists from an earlier card, append numeric suffix.
    if (!explicitBranch) {
      for (let suffix = 2; suffix <= 20; suffix += 1) {
        const refCheck = await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`], { ...opts, allowedExitCodes: [0, 1] });
        const candidatePath = path.resolve(poolPath, targetBranch);
        const pathTaken = await isDirectory(candidatePath);
        if (refCheck.exitCode !== 0 && !pathTaken) break;
        const baseAuto = defaultBranchForCard({ cardId, title }).slice(0, 58);
        targetBranch = `${baseAuto}-${suffix}`;
      }
    }

    const worktreePath = path.resolve(poolPath, targetBranch);
    assertSafeTargetDir(worktreePath, repoRoot);

    // Check if this exact branch/path is already active in a worktree.
    const byBranch = registered.find(entry => entry.branch === targetBranch);
    if (byBranch) {
      if (normLockKey(byBranch.path) === normLockKey(worktreePath) && (await isDirectory(worktreePath))) {
        const headRes = await runGit(worktreePath, ['rev-parse', 'HEAD'], opts);
        return {
          repoRoot,
          worktreePath,
          branch: targetBranch,
          baseRef: effectiveBaseRef,
          baseSha: existingBaseSha || baseSha,
          headSha: headRes.stdout.trim(),
          reused: true,
          inRepoPool: isInRepoPool,
        };
      }
      throw new Error(`Ветка «${targetBranch}» уже открыта в другом worktree: ${byBranch.path}`);
    }

    if (await isDirectory(worktreePath)) {
      throw new Error(`Папка worktree уже существует на диске: ${worktreePath}`);
    }

    await ensurePoolDirectory(poolPath, isInRepoPool);
    await mkdir(path.dirname(worktreePath), { recursive: true });

    const existingBranchRef = await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`], {
      ...opts,
      allowedExitCodes: [0, 1],
    });
    const branchExists = existingBranchRef.exitCode === 0;

    await runGit(
      repoRoot,
      [
        '--work-tree', repoRoot,
        'worktree', 'add', '--no-checkout',
        ...(branchExists ? ['--', worktreePath, targetBranch] : ['-b', targetBranch, '--', worktreePath, baseSha]),
      ],
      opts,
    );

    const filterEnv = await buildFilterOverrides(worktreePath, opts);
    await runGit(
      worktreePath,
      ['--work-tree', worktreePath, 'reset', '--hard', '--no-recurse-submodules', branchExists ? 'HEAD' : baseSha],
      { ...opts, env: filterEnv },
    );

    const headRes = await runGit(worktreePath, ['rev-parse', 'HEAD'], opts);
    return {
      repoRoot,
      worktreePath,
      branch: targetBranch,
      baseRef: effectiveBaseRef,
      baseSha: existingBaseSha || baseSha,
      headSha: headRes.stdout.trim(),
      reused: false,
      inRepoPool: isInRepoPool,
    };
  });
}

async function getAppendPluginRecord(ctx) {
  if (typeof ctx?._appendPluginRecord === 'function') return ctx._appendPluginRecord;
  if (!cachedSessionSdkPromise) {
    cachedSessionSdkPromise = import('@deepseek-ai/dsh-session').catch(() => null);
  }
  const mod = await cachedSessionSdkPromise;
  return typeof mod?.appendPluginRecord === 'function' ? mod.appendPluginRecord : null;
}

/**
 * Enter the card worktree inside a newly created or reused DSH session and
 * publish the official `plugin:worktree/created` record so the built-in DSH
 * Forge / Local Changes 2-column Diff Viewer and Restore Worktree UI activate.
 */
export async function enterSessionWorktree({ ctx, agent, worktreeInfo, signal } = {}) {
  if (!agent?.session || !worktreeInfo?.worktreePath || !worktreeInfo?.repoRoot) return false;
  let canonicalPath = worktreeInfo.worktreePath;
  if (typeof ctx?.workingDirectory?.set === 'function') {
    try {
      const updated = await ctx.workingDirectory.set(agent, worktreeInfo.worktreePath, signal);
      if (typeof updated === 'string' && updated.trim()) canonicalPath = updated.trim();
    } catch {
      // Session already started with cwd=worktreePath or mock host without workingDirectory.set.
    }
  }
  const sid = String(agent.session.id ?? agent.id ?? '');
  const recordKey = `${sid}::${normLockKey(canonicalPath)}`;
  if (!recordedSessionWorktrees.has(recordKey)) {
    const appendRecord = await getAppendPluginRecord(ctx);
    if (appendRecord) {
      try {
        appendRecord(agent.session, 'plugin:worktree/created', {
          path: canonicalPath,
          branch: worktreeInfo.branch,
          baseCommit: worktreeInfo.baseSha,
          repositoryRoot: worktreeInfo.repoRoot,
        });
        recordedSessionWorktrees.add(recordKey);
        if (recordedSessionWorktrees.size > 4096) {
          const oldest = recordedSessionWorktrees.values().next().value;
          if (oldest) recordedSessionWorktrees.delete(oldest);
        }
      } catch {
        // Non-store mock sessions in tests can ignore plugin record commit errors.
      }
    }
  }
  return true;
}

export async function finalizeCardWorktree({
  repoRoot,
  worktreePath,
  baseRef = '',
  baseSha,
  branch,
  cardId = '',
  title = '',
  autoCommit = true,
  signal,
  gitCommand = 'git',
} = {}) {
  if (!repoRoot || !worktreePath || !(await isDirectory(worktreePath))) {
    return null;
  }
  return withRepoLock(repoRoot, async () => {
    const opts = { gitCommand, signal };
    const parsePorcelainCount = (raw) =>
      raw
        .split('\0')
        .filter(entry => entry.length > 0 && !/^[ MADRCU?!]{2} (?:\.dsh|\.agents)(?:\/|$)/.test(entry))
        .length;

    const statusBefore = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], opts);
    let uncommittedCount = parsePorcelainCount(statusBefore.stdout);
    let autoCommitted = false;

    if (uncommittedCount > 0 && autoCommit) {
      await runGit(worktreePath, ['add', '-A', '--', '.', ':(exclude).dsh', ':(exclude).agents'], opts);
      const stagedCheck = await runGit(worktreePath, ['diff', '--cached', '--quiet'], { ...opts, allowedExitCodes: [0, 1] });
      if (stagedCheck.exitCode === 1) {
        const [nameCfg, emailCfg] = await Promise.all([
          runGit(worktreePath, ['config', '--get', 'user.name'], { ...opts, allowedExitCodes: [0, 1] }),
          runGit(worktreePath, ['config', '--get', 'user.email'], { ...opts, allowedExitCodes: [0, 1] }),
        ]);
        const identityArgs = [];
        if (!nameCfg.stdout.trim()) identityArgs.push('-c', 'user.name=Team Studio');
        if (!emailCfg.stdout.trim()) identityArgs.push('-c', 'user.email=team-studio@local');
        const cleanTitle = String(title || branch || 'card changes').replace(/\s+/g, ' ').trim().slice(0, 100);
        const prefix = cardId ? `[${cardId}] ` : '';
        await runGit(worktreePath, [...identityArgs, 'commit', '-m', `${prefix}${cleanTitle}`], opts);
        autoCommitted = true;
      }
      const statusAfter = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], opts);
      uncommittedCount = parsePorcelainCount(statusAfter.stdout);
    }

    const headRes = await runGit(worktreePath, ['rev-parse', 'HEAD'], opts);
    const headSha = headRes.stdout.trim();
    let commitsAhead = 0;
    let changedFiles = [];
    if (baseSha) {
      const countRes = await runGit(worktreePath, ['rev-list', '--count', `${baseSha}..HEAD`], { ...opts, allowedExitCodes: [0, 128] });
      if (countRes.exitCode === 0) commitsAhead = Number.parseInt(countRes.stdout.trim(), 10) || 0;
      const diffRes = await runGit(worktreePath, ['diff', '--name-only', `${baseSha}...HEAD`], { ...opts, allowedExitCodes: [0, 128] });
      if (diffRes.exitCode === 0) {
        changedFiles = diffRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      }
    }

    return {
      repoRoot,
      worktreePath,
      baseRef: baseRef || 'HEAD',
      baseSha: baseSha || headSha,
      branch,
      headSha,
      commitsAhead,
      changedFilesCount: changedFiles.length,
      changedFiles: changedFiles.slice(0, 40),
      uncommittedCount,
      autoCommitted,
      worktreeRemoved: false,
    };
  });
}

export async function removeCardWorktree({ repoRoot, worktreePath, force = false, signal, gitCommand = 'git' } = {}) {
  if (!repoRoot || !worktreePath) return { removed: false, reason: 'MISSING_PATH' };
  const resolvedRepo = path.resolve(repoRoot);
  const resolvedWt = path.resolve(worktreePath);
  if (normLockKey(resolvedRepo) === normLockKey(resolvedWt)) {
    throw new Error('Отказ удаления: путь указывает на основной репозиторий, а не на worktree.');
  }
  return withRepoLock(resolvedRepo, async () => {
    const opts = { gitCommand, signal };
    if (!(await isDirectory(resolvedWt))) {
      await runGit(resolvedRepo, ['worktree', 'prune'], opts).catch(() => {});
      return { removed: true, alreadyMissing: true };
    }
    const statusRes = await runGit(resolvedWt, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], opts);
    const dirtyEntries = statusRes.stdout.split('\0').filter(Boolean);
    if (dirtyEntries.length > 0 && !force) {
      return {
        removed: false,
        reason: 'DIRTY_WORKTREE',
        uncommittedCount: dirtyEntries.length,
      };
    }
    await runGit(
      resolvedRepo,
      ['worktree', 'remove', ...(force ? ['--force'] : []), '--', resolvedWt],
      opts,
    );
    return { removed: true };
  });
}

export function formatGitPromptSection(gitInfo, { readOnly = false } = {}) {
  if (!gitInfo?.worktreePath || !gitInfo?.branch) return '';
  return [
    '### Изолированная Git-среда карточки (worktree)',
    `- Базовый репозиторий: \`${gitInfo.repoRoot}\``,
    `- Базовая ветка / коммит: \`${gitInfo.baseRef || 'HEAD'}\`${gitInfo.baseSha ? ` (\`${gitInfo.baseSha.slice(0, 12)}\`)` : ''}`,
    `- Рабочая папка (текущий cwd): \`${gitInfo.worktreePath}\``,
    `- Рабочая ветка карточки: \`${gitInfo.branch}\``,
    readOnly
      ? '- Режим этапа: только чтение. Анализируй файлы в текущем worktree и при необходимости сравнивай изменения с базовым коммитом.'
      : '- Правила работы с Git: вноси изменения строго в текущем worktree на ветке карточки. НЕ переключай ветку (`git switch`/`checkout`), НЕ меняй файлы в основном репозитории напрямую и НЕ выполняй `git push` или слияние в основную ветку (вливание выполнит владелец отдельно).',
  ].join('\n');
}

export function buildMergeHandoffPrompt({ title = '', cardId = '', git = {}, summary = '' } = {}) {
  const repoRoot = git.repoRoot || '';
  const branch = git.branch || '';
  const baseRef = git.baseRef || 'main';
  const baseShort = git.baseSha ? git.baseSha.slice(0, 10) : '';
  const headShort = git.headSha ? git.headSha.slice(0, 10) : '';
  const lines = [
    `Нужно проверить и влить готовую ветку разработки карточки${cardId ? ` ${cardId}` : ''}${title ? ` («${title}»)` : ''}.`,
    `- Репозиторий: \`${repoRoot}\``,
    `- Ветка разработки: \`${branch}\`${headShort ? ` (HEAD \`${headShort}\`, коммитов: ${git.commitsAhead ?? 0})` : ''}`,
    `- Целевая базовая ветка: \`${baseRef}\`${baseShort ? ` (отпочкована от \`${baseShort}\`)` : ''}`,
    summary ? `\nКраткий итог команды:\n${String(summary).trim().slice(0, 1200)}` : '',
    `\nПроверь \`git log ${baseRef}..${branch}\` и \`git diff ${baseRef}...${branch}\`, убедись в отсутствии конфликтов и слей ветку \`${branch}\` в \`${baseRef}\`.`,
  ];
  return lines.filter(Boolean).join('\n');
}

/** Ensure runtime directories (like .dsh/) are excluded via .git/info/exclude without modifying tracked files. */
export async function ensureGitInfoExclude(dir, patterns = ['.dsh/'], options = {}) {
  const rawDir = String(dir ?? '').trim();
  if (!rawDir) return false;
  const cleanPatterns = [...new Set((Array.isArray(patterns) ? patterns : [patterns]).map(p => String(p ?? '').trim()).filter(Boolean))];
  if (cleanPatterns.length === 0) return false;
  const dirKey = normLockKey(rawDir);
  if (nonGitCwdCache.has(dirKey)) return false;
  const cwdCacheKey = `${dirKey}|${cleanPatterns.join(',')}`;
  if (excludedCwdCache.has(cwdCacheKey)) return true;
  if (!(await hasGitMarkerUpward(rawDir))) {
    nonGitCwdCache.add(dirKey);
    return false;
  }
  const res = await runGit(rawDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    ...options,
    allowedExitCodes: [0, 128],
  }).catch(() => null);
  if (!res || res.exitCode !== 0 || !res.stdout.trim()) {
    nonGitCwdCache.add(dirKey);
    return false;
  }
  const commonDir = path.resolve(res.stdout.trim());
  const cacheKey = `${normLockKey(commonDir)}|${cleanPatterns.join(',')}`;
  if (excludedRepoKeys.has(cacheKey)) {
    excludedCwdCache.add(cwdCacheKey);
    return true;
  }

  return withRepoLock(commonDir, async () => {
    if (excludedRepoKeys.has(cacheKey)) {
      excludedCwdCache.add(cwdCacheKey);
      return true;
    }
    const excludePath = path.join(commonDir, 'info', 'exclude');
    await mkdir(path.dirname(excludePath), { recursive: true });
    const existing = await readFile(excludePath, 'utf8').catch(() => '');
    const existingLines = new Set(
      existing
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'))
        .flatMap(line => [line, line.replace(/\/+$/, '')]),
    );
    const missing = cleanPatterns.filter(p => !existingLines.has(p) && !existingLines.has(p.replace(/\/+$/, '')));
    if (missing.length > 0) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      const addition = `${prefix}# Added by DeepSeek Harness Team Studio\n${missing.join('\n')}\n`;
      await writeFile(excludePath, `${existing}${addition}`, 'utf8');
    }
    excludedRepoKeys.add(cacheKey);
    excludedCwdCache.add(cwdCacheKey);
    return true;
  });
}
