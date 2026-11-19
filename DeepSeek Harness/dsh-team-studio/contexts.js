import path from 'node:path';
import { ProjectTools } from './policy-tools.js';
import { MAX_CONTEXT_BYTES, contentHash, contextManifestHash, validateContextManifest, jsonClone } from './definitions.js';

function finish(projectRoot, text, files, capturedAt = Date.now()) {
  const manifest = { version: 1, projectRoot, capturedAt, textHash: contentHash(text), files };
  return validateContextManifest({ ...manifest, manifestHash: contextManifestHash(manifest) });
}

/** Capture explicit selected files ONCE, before durable admission and any model
 * request. Working project files remain editable; this is the input baseline,
 * not a claim to freeze the whole repository or external filesystem. */
export async function captureContext(ctx, item, { signal, inheritedManifest } = {}) {
  signal?.throwIfAborted();
  if (!path.isAbsolute(item.cwd)) throw new Error('Choose an absolute project directory before starting a team');
  const selected = [...new Set(item.context.files)];
  if (inheritedManifest) {
    const parent = validateContextManifest(inheritedManifest);
    if (selected.length !== parent.files.length || parent.files.some(file => !selected.includes(file.requestedPath))) throw new Error('Subworkflow cannot silently widen or re-read its inherited selected context');
    return finish(parent.projectRoot, item.context.text, jsonClone(parent.files), parent.capturedAt);
  }
  const fs = ctx.get?.('fs');
  if (!fs) {
    if (selected.length) throw new Error('Selected file capture requires the mounted filesystem capability');
    // Pure/SDK contexts with no file inputs can use an absolute lexical root;
    // native Agent setup still validates the real directory before model work.
    return finish(path.resolve(item.cwd), item.context.text, []);
  }
  const controller = new AbortController(); const effectiveSignal = signal ?? controller.signal;
  const project = await new ProjectTools(ctx, { agent: { id: 'team-context-capture' }, cwd: item.cwd, member: { tools: ['read'] }, mode: 'analysis', signal: effectiveSignal }).init();
  const files = []; const observations = []; let bytes = 0;
  for (const requestedPath of selected) {
    effectiveSignal.throwIfAborted();
    const value = await project.read(requestedPath, effectiveSignal);
    bytes += Buffer.byteLength(value.content);
    if (bytes > MAX_CONTEXT_BYTES) throw new Error('Selected context exceeds 48 KiB; select narrower source files');
    files.push({ requestedPath, canonicalPath: value.canonical, content: value.content, contentHash: contentHash(value.content) });
    observations.push({ target: value.target, version: value.version });
  }
  // Detect files changing during capture. The published immutable text/hash is
  // authoritative afterwards, even if the live working copy changes later.
  for (const observation of observations) {
    effectiveSignal.throwIfAborted();
    const current = await fs.stat(observation.target, effectiveSignal);
    if (!current || current.type !== 'file' || current.version !== observation.version) throw new Error('Selected source changed during capture; review it and start again');
  }
  return finish(project.root, item.context.text, files);
}

export function capturedContext(run) {
  const manifest = run.snapshot.contextManifest;
  if (!manifest) {
    if (run.snapshot.item.context.files.length) throw new Error('CONTEXT_MANIFEST_REQUIRED: this legacy run has live file inputs; stop/reconcile it and start a new frozen-input run');
    return null;
  }
  const parsed = validateContextManifest(manifest);
  const selected = new Set(run.snapshot.item.context.files);
  if (parsed.textHash !== contentHash(run.snapshot.item.context.text) || selected.size !== parsed.files.length || parsed.files.some(file => !selected.has(file.requestedPath))) throw new Error('Captured context source/text binding is invalid');
  return parsed;
}

export function contextPrompt(run) {
  const manifest = capturedContext(run);
  let result = run.snapshot.item.context.text;
  if (manifest) for (const file of manifest.files) result += `\n\nFrozen selected input: ${file.canonicalPath}\nContent hash: ${file.contentHash}\n${file.content}`;
  return result;
}
