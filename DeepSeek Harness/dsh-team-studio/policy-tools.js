import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { contentHash } from './definitions.js';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
const OWN_PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONTROL_ROOTS = [path.join(homedir(), '.dsh'), process.env.DSH_HOME, process.env.DSH_PROFILE_DIR].filter(Boolean).map(value => path.resolve(value));

export function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
const SECRET_PART = /^(?:\.git|\.dsh|\.ssh|\.aws|\.azure|\.kube|\.env(?:\..*)?|\.npmrc|\.pypirc|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|credentials(?:\..*)?)$/i;
const SECRET_EXT = /\.(?:pem|p12|pfx|key)$/i;
const DEVICE_PART = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SKIP_DIRS = new Set(['node_modules', '.pnpm', '.build', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.next', '.turbo', '.agents']);
const MAX_FILES_SCAN = 12000;
const MAX_FILES_DEPTH = 14;
const MAX_GREP_FILES = 1200;
const CODE_EXT_PRIORITY = new Set([
  '.bsl', '.os', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.ps1', '.psm1', '.sh', '.sql', '.go', '.rs', '.java',
  '.kt', '.cs', '.c', '.cpp', '.h', '.hpp', '.md', '.yml', '.yaml', '.toml',
]);
const METADATA_EXT_DEPRIORITIZE = new Set(['.xml', '.json', '.map', '.svg', '.lock']);
function fileSearchPriority(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (CODE_EXT_PRIORITY.has(ext)) return 0;
  if (METADATA_EXT_DEPRIORITIZE.has(ext)) return 2;
  return 1;
}
/** Extract literal leading path segments from a glob pattern to narrow traversal safely. */
export function staticGlobPrefix(pattern) {
  if (typeof pattern !== 'string' || pattern.length > 256) return '';
  const segments = pattern.replaceAll('\\', '/').split('/').filter(Boolean);
  const prefix = [];
  for (let i = 0; i < segments.length - 1; i++) {
    const part = segments[i];
    if (part === '.' || part === '..' || part.includes('*') || part.includes('?')) break;
    prefix.push(part);
  }
  return prefix.join('/');
}
export function forbidden(relative) {
  // NTFS alternate streams and Win32 trailing-dot/space aliases must not bypass
  // secret exclusions. This argument is root-relative, so no drive colon is valid.
  if (relative.includes(':')) return true;
  return relative.split(/[\\/]/).some(part => { const normalized = part.replace(/[. ]+$/g, ''); return SECRET_PART.test(normalized) || SECRET_EXT.test(normalized) || DEVICE_PART.test(normalized); });
}
export function globRegex(pattern) {
  if (typeof pattern !== 'string' || pattern.length > 256) throw new Error('Glob pattern maximum 256 characters');
  const normalized = pattern.replaceAll('\\', '/').toLowerCase(); const tokens = [];
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i] === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') { tokens.push({ type: 'dirs' }); i += 2; }
      else { tokens.push({ type: 'all' }); i++; }
    } else if (normalized[i] === '*') tokens.push({ type: 'star' });
    else if (normalized[i] === '?') tokens.push({ type: 'one' });
    else tokens.push({ type: 'literal', value: normalized[i] });
  }
  // Keep the historical .test interface, but use bounded dynamic programming,
  // never a backtracking RegExp derived from model-controlled input.
  return { test(value) {
    if (typeof value !== 'string' || value.length > 4096) return false;
    const text = value.replaceAll('\\', '/').toLowerCase(); const n = text.length;
    let next = new Uint8Array(n + 1); next[n] = 1;
    for (let i = tokens.length - 1; i >= 0; i--) {
      const token = tokens[i]; const current = new Uint8Array(n + 1); let afterSlash = 0;
      for (let j = n; j >= 0; j--) {
        if (j < n && text[j] === '/' && next[j + 1]) afterSlash = 1;
        if (token.type === 'dirs') current[j] = next[j] || afterSlash;
        else if (token.type === 'all') current[j] = next[j] || (j < n && current[j + 1]);
        else if (token.type === 'star') current[j] = next[j] || (j < n && text[j] !== '/' && current[j + 1]);
        else current[j] = j < n && (token.type === 'one' ? text[j] !== '/' : text[j] === token.value) && next[j + 1];
      }
      next = current;
    }
    return Boolean(next[0]);
  } };
}
const valueOutput = { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
const params = properties => ({ type: 'object', additionalProperties: false, properties });
function schema(properties, required) { return { ...params(properties), required }; }
const str = description => ({ type: 'string', description });

/** Capability-scoped filesystem tools. They use the mounted FS provider for I/O,
 * canonical containment for project access, and provider CAS for mutations.
 * This is not an OS security boundary against hostile local processes. */
export class ProjectTools {
  constructor(ctx, { agent, cwd, member, mode, signal, onEffect, effectAudit, onUncertain, approveCommand, baselineFiles = [], protectedRoots = [], assertAccess }) {
    this.ctx = ctx; this.agent = agent; this.cwd = cwd; this.member = member; this.mode = mode; this.signal = signal; this.onEffect = onEffect; this.effectAudit = effectAudit; this.onUncertain = onUncertain; this.approveCommand = approveCommand;
    this.fs = typeof ctx.get === 'function' ? ctx.get('fs') : ctx.fs;
    if (!this.fs) throw new Error('Mounted filesystem capability is unavailable');
    if (!Array.isArray(protectedRoots) || protectedRoots.length > 64 || protectedRoots.some(root => typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0'))) throw new Error('Protected roots must be trusted absolute paths');
    this.protectedRoots = [...protectedRoots]; this.protectedCanonicalRoots = []; this.assertAccess = assertAccess;
    this.baselineFiles = baselineFiles;
    this.observed = new Map(); this.processes = new Set(); this.operations = new Set();
  }
  async init() {
    this.rootTarget = await this.fs.resolve(this.cwd, { signal: this.signal });
    const info = await this.fs.stat(this.rootTarget, this.signal);
    if (!info || info.type !== 'directory') throw new Error('Select an existing local project directory');
    this.root = this.fs.processPath(this.rootTarget);
    this.ownCanonicalRoot = this.fs.processPath(await this.fs.resolve(OWN_PACKAGE_ROOT, { signal: this.signal }));
    this.protectedCanonicalRoots = await Promise.all(this.protectedRoots.map(async root => {
      const canonical = this.fs.processPath(await this.fs.resolve(root, { signal: this.signal }));
      if (typeof canonical !== 'string' || !path.isAbsolute(canonical)) throw new Error('Protected root canonicalization failed');
      return canonical;
    }));
    this.overbroadRoot = path.relative(path.parse(this.root).root, this.root) === '' || path.relative(homedir(), this.root) === '';
    return this;
  }
  async resolve(file, signal = this.signal) {
    if (typeof file !== 'string' || !file.trim() || file.length > 2048 || file.includes('\0')) throw new Error('Invalid project path');
    const lexical = path.resolve(this.root, file);
    if (!inside(this.root, lexical) || forbidden(path.relative(this.root, lexical))) throw new Error('Path is outside the approved project or excluded as sensitive');
    const target = await this.fs.resolve(file, { cwd: this.root, signal });
    const canonical = this.fs.processPath(target);
    if (this.overbroadRoot) throw new Error('Choose a specific project directory, not the filesystem or home root');
    if (CONTROL_ROOTS.some(root => inside(root, canonical))) throw new Error('Harness profile/control data is excluded from model project access');
    if (inside(this.ownCanonicalRoot ?? OWN_PACKAGE_ROOT, canonical)) throw new Error('Active Team studio implementation is protected from its own project agents');
    if (this.protectedCanonicalRoots.some(root => inside(root, canonical))) throw new Error('Protected backend state/source is excluded from model project access');
    if (!inside(this.root, canonical) || forbidden(path.relative(this.root, canonical))) throw new Error('Canonical path is outside the approved project or excluded as sensitive');
    return { target, canonical };
  }
  can(name) {
    if (!this.member.tools.includes(name)) return false;
    if (['write', 'edit'].includes(name)) return this.mode !== 'analysis';
    if (name === 'pwsh') return this.mode === 'trusted-exec';
    return ['read', 'glob', 'grep'].includes(name);
  }
  async read(file, signal) {
    const { target, canonical } = await this.resolve(file, signal);
    const info = await this.fs.stat(target, signal);
    if (!info || info.type !== 'file') throw new Error('Project file not found');
    if (info.size > 1000000) throw new Error('File exceeds the 1 MB read cap; select a smaller artifact');
    this.signal?.throwIfAborted(); signal?.throwIfAborted();
    if (this.closed) throw new Error('Project tools are closed');
    this.assertAccess?.();
    const content = await this.fs.readText(target, signal);
    if (Buffer.byteLength(content) > 1000000) throw new Error('File exceeds read cap');
    this.observed.set(canonical, info.version);
    const currentHash = contentHash(content);
    const baseline = this.baselineFiles.find(source => path.relative(source.canonicalPath, canonical) === '' || path.relative(path.resolve(this.root, source.requestedPath), path.resolve(this.root, file)) === '');
    return { target, canonical, content, version: info.version, contentHash: currentHash, inputSnapshotHash: baseline?.contentHash ?? null, matchesInputSnapshot: baseline ? path.relative(baseline.canonicalPath, canonical) === '' && baseline.contentHash === currentHash : null };
  }
  async assertWritable(canonical, signal) {
    if (inside(OWN_PACKAGE_ROOT, canonical)) throw new Error('Active Team studio implementation is protected from its own project agents');
    // Harness bundles are executable control-plane code, not ordinary project
    // data. Deny edits (including removing the marker manifest) before effect.
    let directory = path.dirname(canonical);
    for (let depth = 0; depth < 64 && inside(this.root, directory); depth++) {
      const manifest = await this.fs.resolve(path.join(directory, 'package.json'), { cwd: this.root, signal });
      const manifestPath = this.fs.processPath(manifest);
      if (!inside(this.root, manifestPath) || forbidden(path.relative(this.root, manifestPath)) || CONTROL_ROOTS.some(root => inside(root, manifestPath))) throw new Error('Project metadata resolves outside the approved source scope');
      const info = await this.fs.stat(manifest, signal);
      if (info?.type === 'file') {
        if (info.size > 100000) throw new Error('Project package metadata requires explicit owner review before mutation');
        let metadata;
        try { const text = await this.fs.readText(manifest, signal); if (Buffer.byteLength(text) > 100000) throw new Error(); metadata = JSON.parse(text); }
        catch { throw new Error('Project package metadata cannot be safely validated before mutation'); }
        if (metadata?.dsh) throw new Error('Harness bundle/control package edits require an owner-authorized plugin development setup');
      }
      if (path.relative(this.root, directory) === '') return;
      directory = path.dirname(directory);
    }
    throw new Error('Project path nesting exceeds the writable scope limit');
  }
  effect(specification, execute, summarize, signal) {
    const work = this.effectRecorded(specification, execute, summarize, signal);
    this.operations.add(work); void work.finally(() => this.operations.delete(work)).catch(() => {});
    return work;
  }
  async effectRecorded(specification, execute, summarize, signal) {
    this.signal?.throwIfAborted(); signal?.throwIfAborted();
    if (this.closed) throw new Error('Project tools are closed');
    const intent = { id: `effect-${randomUUID()}`, ...specification, at: Date.now(), status: 'pending' };
    const uncertain = cause => {
      // Provider exceptions can echo raw scripts/content. Keep persisted stage
      // errors useful without duplicating those payloads into audit metadata.
      const detail = /\b(?:FS_STALE_VERSION|FS_NOT_FOUND|SANDBOX_ACCESS_DENIED|POLICY_DENIED)\b/.exec(String(cause?.message ?? cause))?.[0] ?? 'Inspect native session evidence before retry';
      const error = Object.assign(new Error(`UNCERTAIN_EFFECT: ${intent.kind} execution or audit requires verification: ${detail}`, { cause }), { uncertain: true, code: 'EXTERNAL_EFFECT_UNCERTAIN' });
      this.onUncertain?.(error); return error;
    };
    try { await this.effectAudit?.(intent); } catch (cause) { throw uncertain(cause); }
    let entered = false, result;
    try {
      // Re-fence AFTER durable intent. OpenSpec's synchronous final guard must
      // remain immediately before native I/O, not before an awaited audit write.
      this.signal?.throwIfAborted(); signal?.throwIfAborted();
      if (this.closed) throw new Error('Project tools closed before external execution');
      this.onEffect?.({ kind: intent.kind, path: intent.target, state: 'started' });
      entered = true; result = await execute();
    } catch (cause) {
      if (!entered && !this.effectAudit) throw cause;
      try { await this.effectAudit?.({ ...intent, status: 'unknown', settledAt: Date.now(), error: 'Provider execution did not confirm a complete outcome; inspect native session evidence before retry.' }); }
      catch (auditError) { throw uncertain(auditError); }
      throw uncertain(cause);
    }
    // A returned provider call and a lost audit acknowledgement are different
    // from native execution failure. Never rewrite completed native I/O as a
    // failed call, erase its intent, or retry it automatically.
    try { await this.effectAudit?.({ ...intent, status: 'completed', settledAt: Date.now(), result: summarize(result) }); }
    catch (cause) { throw uncertain(cause); }
    this.onEffect?.({ kind: intent.kind, path: intent.target, state: 'completed' });
    return result;
  }
  async write(file, content, signal) {
    if (typeof content !== 'string' || Buffer.byteLength(content) > 100000) throw new Error('Write maximum 100 KB');
    const { target, canonical } = await this.resolve(file, signal);
    await this.assertWritable(canonical, signal);
    const prior = this.observed.get(canonical);
    const guard = prior === undefined ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version: prior };
    const result = await this.effect({ kind: 'file', target: canonical, requestHash: contentHash({ path: canonical, guard, contentHash: contentHash(content) }) },
      () => this.fs.writeText(target, content, guard, signal, { mode: 'workspace-write', workspaceRoot: this.root, sessionId: this.agent.id }),
      value => ({ operation: String(value.operation).slice(0, 40), bytes: Buffer.byteLength(content), versionHash: contentHash(value.version ?? null) }), signal);
    this.observed.set(canonical, result.version);
    return { path: canonical, operation: result.operation, bytes: Buffer.byteLength(content) };
  }
  async files(base = '.', signal = this.signal) {
    const { canonical } = await this.resolve(base, signal);
    const result = []; const queue = [{ dir: canonical, depth: 0 }]; let scanned = 0;
    while (queue.length && scanned < MAX_FILES_SCAN) {
      signal?.throwIfAborted();
      const { dir, depth } = queue.shift();
      if (this.closed) throw new Error('Project tools are closed');
      this.assertAccess?.();
      let entries; try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (++scanned > MAX_FILES_SCAN) break;
        if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue;
        const file = path.join(dir, entry.name);
        if (forbidden(path.relative(this.root, file)) || CONTROL_ROOTS.some(root => inside(root, file))) continue;
        // Canonicalize EVERY candidate before traversal or disclosure. A provider
        // alias must not expose protected state/source through glob or grep.
        let resolved; try { resolved = await this.resolve(file, signal); } catch { continue; }
        if (entry.isDirectory() && depth < MAX_FILES_DEPTH) queue.push({ dir: resolved.canonical, depth: depth + 1 });
        else if (entry.isFile()) result.push(resolved.canonical);
      }
    }
    return { base: canonical, files: result, truncated: scanned >= MAX_FILES_SCAN || queue.length > 0 };
  }
  definitions() {
    const definitions = [];
    const add = (name, description, parameters, execute) => {
      if (this.can(name)) definitions.push({ name, description, parameters, output: valueOutput, execute: async (args, exec) => {
        if (exec.agent !== this.agent) throw new Error('Project tool caller mismatch');
        this.signal?.throwIfAborted(); exec.signal.throwIfAborted();
        return execute(args, exec.signal);
      } });
    };
    add('read', 'Read an approved project UTF-8 file with line numbers. Sensitive paths and paths outside the project are denied. Read before overwriting an existing file.', schema({ file_path: str('Path relative to the approved project, or an absolute path within it.'), offset: { type: 'integer' }, limit: { type: 'integer' } }, ['file_path']), async (args, signal) => {
      const value = await this.read(args.file_path, signal); const lines = value.content.split('\n');
      const offset = Math.max(1, Math.min(100000, args.offset ?? 1)); const limit = Math.max(1, Math.min(500, args.limit ?? 200));
      const selected = lines.slice(offset - 1, offset - 1 + limit).map((line, index) => `${index + offset}: ${line.slice(0, 2000)}`).join('\n').slice(0, 40000);
      return { path: value.canonical, source: 'working-copy', contentHash: value.contentHash, inputSnapshotHash: value.inputSnapshotHash, matchesInputSnapshot: value.matchesInputSnapshot, offset, totalLines: lines.length, content: selected };
    });
    add('glob', 'Find approved project files using *, ** and ? wildcards; skips symlinks and sensitive paths. Results are bounded.', schema({ pattern: str('Glob, for example **/*.js.'), path: str('Project directory to search, default project root.') }, ['pattern']), async (args, signal) => {
      const { canonical: baseCanonical } = await this.resolve(args.path ?? '.', signal);
      const regex = globRegex(args.pattern);
      let scanBase = baseCanonical;
      const prefix = staticGlobPrefix(args.pattern);
      if (prefix) {
        const candidate = path.join(baseCanonical, prefix);
        try {
          const sub = await this.resolve(candidate, signal);
          if (!inside(baseCanonical, sub.canonical)) return { paths: [], truncated: false };
          const subStat = await this.fs.stat(sub.target, signal);
          if (!subStat || subStat.type !== 'directory') return { paths: [], truncated: false };
          scanBase = sub.canonical;
        } catch (error) {
          if (this.closed || signal?.aborted) throw error;
          return { paths: [], truncated: false };
        }
      }
      const found = await this.files(scanBase, signal);
      const withDir = args.pattern.includes('/') || args.pattern.includes('\\');
      const matches = found.files.filter(file => {
        if (!withDir) return regex.test(path.basename(file));
        const relFromBase = path.relative(baseCanonical, file).replaceAll('\\', '/');
        const relFromRoot = path.relative(this.root, file).replaceAll('\\', '/');
        return regex.test(relFromBase) || regex.test(relFromRoot);
      });
      return { paths: matches.slice(0, 100), truncated: found.truncated || matches.length > 100 };
    });
    add('grep', 'Search approved project text files for a literal case-insensitive string (not a regular expression). Returns bounded file/line matches.', schema({ pattern: str('Literal text to find, maximum 256 characters.'), path: str('Project directory to search, default project root.'), include: str('Optional file glob filter, for example **/*.bsl or *.js.') }, ['pattern']), async (args, signal) => {
      if (!args.pattern || args.pattern.length > 256) throw new Error('Use a literal search of 1..256 characters');
      const found = await this.files(args.path ?? '.', signal);
      let candidates = found.files;
      if (args.include !== undefined && args.include !== '') {
        const includeRegex = globRegex(args.include);
        const withDir = args.include.includes('/') || args.include.includes('\\');
        candidates = candidates.filter(file => {
          if (!withDir) return includeRegex.test(path.basename(file));
          const relFromBase = path.relative(found.base, file).replaceAll('\\', '/');
          const relFromRoot = path.relative(this.root, file).replaceAll('\\', '/');
          return includeRegex.test(relFromBase) || includeRegex.test(relFromRoot);
        });
      }
      const ordered = candidates
        .map((file, index) => ({ file, index, priority: fileSearchPriority(file) }))
        .sort((a, b) => a.priority - b.priority || a.index - b.index)
        .map(item => item.file);
      const matches = [];
      for (const file of ordered.slice(0, MAX_GREP_FILES)) {
        signal.throwIfAborted();
        let content;
        try { content = (await this.read(file, signal)).content; }
        catch (error) { if (this.closed || signal.aborted) throw error; continue; }
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) if (lines[i].toLowerCase().includes(args.pattern.toLowerCase())) {
          matches.push({ path: file, line: i + 1, text: lines[i].slice(0, 500) }); if (matches.length >= 100) break;
        }
        if (matches.length >= 100) break;
      }
      return { matches, truncated: found.truncated || matches.length >= 100 || ordered.length > MAX_GREP_FILES };
    });
    add('write', 'Create a project file, or replace an existing file after reading its current version. Atomic provider freshness checks reject concurrent overwrites.', schema({ file_path: str('Approved project file.'), content: str('UTF-8 contents, maximum 100 KB.') }, ['file_path', 'content']), (args, signal) => this.write(args.file_path, args.content, signal));
    add('edit', 'Replace one exact occurrence in a previously read project file. Rejects ambiguous matches and concurrent modifications.', schema({ file_path: str('Approved project file.'), old_string: str('Non-empty exact text to replace.'), new_string: str('Replacement text.') }, ['file_path', 'old_string', 'new_string']), async (args, signal) => {
      const { target, canonical } = await this.resolve(args.file_path, signal);
      const version = this.observed.get(canonical); if (version === undefined) throw new Error('Read this file before editing');
      const content = await this.fs.readText(target, signal);
      if (!args.old_string || content.split(args.old_string).length !== 2) throw new Error('old_string must identify exactly one occurrence');
      // Do not update observed version here: write must compare against the version
      // the model actually read, not silently refresh after another writer changed it.
      return this.write(args.file_path, content.replace(args.old_string, () => args.new_string), signal);
    });
    add('pwsh', 'Run a foreground command in TRUSTED execution mode. This mode is NOT an OS sandbox: scripts can access files/network/credentials allowed by the Host. No background jobs or automatic escalation.', schema({ command: str('Command interpreted by the installed Host shell.'), workdir: str('Working directory within the project.'), timeoutMs: { type: 'integer' } }, ['command']), async (args, signal) => {
      const { canonical } = await this.resolve(args.workdir ?? '.', signal);
      const shell = this.ctx.get('shell'); if (!shell) throw new Error('Host shell capability unavailable');
      const command = args.command;
      if (typeof command !== 'string' || !command.trim()) throw new Error('A nonempty command is required');
      if (!this.approveCommand || !await this.approveCommand({ command, cwd: canonical, signal })) throw new Error('User did not approve this exact command');
      signal.throwIfAborted();
      const timeoutMs = Math.max(1000, Math.min(120000, args.timeoutMs ?? 30000));
      const result = await this.effect({ kind: 'process', target: canonical, requestHash: contentHash({ command, cwd: canonical, timeoutMs }) }, async () => {
        const execution = await shell.execute(shell.resolve({ command, workdir: canonical, signal, timeoutMs, onExpiry: 'kill', stdoutMaxBytes: 40000, sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: this.root, sessionId: this.agent.id } }));
        this.processes.add(execution); if (this.closed) execution.kill();
        try {
          const value = await execution.result();
          if (value.aborted || value.timedOut) throw Object.assign(new Error('Process was interrupted; inspect project/external state before retry'), { uncertain: true });
          return value;
        } finally { this.processes.delete(execution); }
      }, value => ({ exitCode: value.exitCode ?? null, stdoutHash: contentHash(value.stdout.text), stderrHash: contentHash(value.stderr.text) }), signal);
      return { exitCode: result.exitCode, stdout: result.stdout.text.slice(0, 40000), stderr: result.stderr.text.slice(0, 10000), sandbox: result.sandbox ?? null, trustedExecution: true };
    });
    return definitions;
  }
  async close() {
    this.closed = true;
    const running = [...this.processes]; for (const execution of running) execution.kill();
    await Promise.allSettled([...running.map(execution => execution.done), ...this.operations]);
    this.processes.clear();
  }
}

export const ALLOWED_EXEC_TOOLS = new Set(['read', 'glob', 'grep', 'write', 'edit', 'pwsh', 'bash', 'ask_user_question']);
export const EDIT_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'write', 'edit', 'ask_user_question']);
export const READ_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'ask_user_question']);
export const WRITE_CAPABLE_TOOLS = new Set(['write', 'edit', 'pwsh', 'bash']);
export const MANAGED_LOCAL_TOOLS = ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'pwsh', 'bash'];
export const DELEGATION_TOOLS_DENY = ['subagent', 'subagent_fork', 'workflow'];

export function isReadOnlyBlockedMcpTool(name) {
  const clean = String(name ?? '');
  return /^mcp__[^_]*write[^_]*__/i.test(clean)
    || /^mcp__.*-write__/i.test(clean)
    || /^mcp__.*_write__/i.test(clean);
}

export function toolSetFor(role, stage, policyMode, { depth = 0, isLeadCheck = false, hasRoles = false, extraTools = [] } = {}) {
  const rawTools = Array.isArray(role?.tools) ? role.tools : [];
  let baseSet = ALLOWED_EXEC_TOOLS;
  if (stage?.readOnly || policyMode === 'analysis' || depth > 0) {
    baseSet = READ_ONLY_TOOLS;
  } else if (policyMode === 'project-edit') {
    baseSet = EDIT_ONLY_TOOLS;
  }
  const allow = [...new Set(rawTools.filter((tool) => baseSet.has(tool)))];
  if (isLeadCheck) allow.push('card_verdict');
  if (depth === 0 && hasRoles) allow.push('consult_teammate');
  for (const extra of extraTools) {
    if (typeof extra === 'string' && extra.trim()) allow.push(extra.trim());
  }
  return [...new Set(allow)];
}

/**
 * Resolve agentPreset + tool restriction mode for a board/workflow stage.
 * - Standard roles (no agentPreset or 'standard') keep legacy strict allowlist.
 * - Custom preset roles (e.g. 'gt-1c-developer', 'gt-1c-analyst') mount that preset and
 *   use policy-based deny so role skills (`skill`) and corporate MCPs work natively while
 *   strictly enforcing readOnly / project-edit / trusted-exec and blocking recursive delegation.
 */
export function resolveStageAgentPolicy(role, stage, policyMode, { depth = 0, isLeadCheck = false, hasRoles = false, availableTools = [], extraTools = [] } = {}) {
  const rawPreset = String(role?.agentPreset ?? '').trim();
  const isCustomPreset = Boolean(rawPreset && rawPreset !== 'standard');
  const allowedLocal = toolSetFor(role, stage, policyMode, { depth, isLeadCheck, hasRoles, extraTools });
  const isReadOnlyStage = Boolean(stage?.readOnly || policyMode === 'analysis' || depth > 0);
  if (!isCustomPreset) {
    return {
      presetId: 'standard',
      isCustomPreset: false,
      isReadOnlyStage,
      restrictMode: 'allow',
      allow: allowedLocal,
      deny: [],
    };
  }
  const allowedSet = new Set(allowedLocal);
  const denySet = new Set(DELEGATION_TOOLS_DENY);
  for (const localTool of MANAGED_LOCAL_TOOLS) {
    if (localTool === 'apply_patch') {
      if (!allowedSet.has('edit') && !allowedSet.has('write')) denySet.add(localTool);
    } else if (!allowedSet.has(localTool)) {
      denySet.add(localTool);
    }
  }
  if (isReadOnlyStage) {
    for (const toolName of availableTools) {
      if (isReadOnlyBlockedMcpTool(toolName)) denySet.add(toolName);
    }
  }
  return {
    presetId: rawPreset,
    isCustomPreset: true,
    isReadOnlyStage,
    restrictMode: 'deny',
    allow: allowedLocal,
    deny: [...denySet],
  };
}
