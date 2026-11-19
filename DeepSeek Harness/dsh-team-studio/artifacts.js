import path from 'node:path';
import { contentHash, recordKey } from './definitions.js';
import { ProjectTools } from './policy-tools.js';

export function upstreamIds(workflow, nodeId) {
  const reached = new Set(); const queue = [nodeId];
  while (queue.length) {
    const current = queue.shift();
    for (const edge of workflow.edges.filter(edge => edge.target === current)) {
      if (!reached.has(edge.source)) { reached.add(edge.source); queue.push(edge.source); }
    }
  }
  return reached;
}

export function readAllowedArtifact(store, { id, runId, nodeId, attemptId }) {
  const run = store.get('runs', runId);
  const node = run.nodes[nodeId];
  if (!node || node.attemptId !== attemptId || !['running', 'waiting_input'].includes(node.status)) throw new Error('Artifact reader attempt is stale');
  const artifact = store.getArtifact(recordKey(id));
  function allowed(sourceRun, consumerNodeId, depth = 0) {
    if (depth > 3) return false;
    const sources = upstreamIds(sourceRun.snapshot.workflow, consumerNodeId);
    if (artifact.runId === sourceRun.id) return sources.has(artifact.nodeId);
    for (const sourceId of sources) {
      const definition = sourceRun.snapshot.workflow.nodes.find(item => item.id === sourceId);
      const state = sourceRun.nodes[sourceId];
      if (definition?.type !== 'subflow' || state?.status !== 'succeeded' || !state.output?.childRunId) continue;
      const child = store.get('runs', state.output.childRunId); const link = child.lineage;
      if (child.status !== 'succeeded' || link?.parentRunId !== sourceRun.id || link.parentNodeId !== sourceId || link.parentAttemptId !== state.attemptId || link.parentInputHash !== state.inputHash) continue;
      for (const end of child.snapshot.workflow.nodes.filter(item => item.type === 'end' && child.nodes[item.id]?.status === 'succeeded')) if (allowed(child, end.id, depth + 1)) return true;
    }
    return false;
  }
  if (!allowed(run, nodeId)) throw new Error('Artifact is not from an approved upstream stage or completed subworkflow');
  const originRun = store.get('runs', artifact.runId); const origin = originRun.nodes[artifact.nodeId];
  if (origin?.status !== 'succeeded' || origin.attemptId !== artifact.attemptId || origin.inputHash !== artifact.inputHash) throw new Error('Artifact source is stale or unaccepted by the workflow');
  return artifact;
}

/** Export one explicitly selected artifact. Cancellation and live-state guards
 * are trusted internal arguments, never deserialized from the public JSON DTO.
 * This does not install a CLI, execute scripts, archive, or mark tasks complete. */
export async function exportOpenSpec(ctx, store, input, internal = {}) {
  if (Object.hasOwn(input, 'signal')) throw new Error('AbortSignal belongs to the internal execution context, not public export inputs');
  const signal = internal.signal ?? new AbortController().signal;
  if (typeof signal?.throwIfAborted !== 'function') throw new Error('Invalid internal export signal');
  if (internal.beforeEffect !== undefined && typeof internal.beforeEffect !== 'function') throw new Error('Invalid internal export guard');
  const check = () => {
    signal.throwIfAborted();
    const checked = internal.beforeEffect?.();
    if (checked && typeof checked.then === 'function') throw new Error('The export effect guard must be synchronous');
    signal.throwIfAborted();
  };
  check();
  const artifact = store.getArtifact(recordKey(input.id ?? input.artifactId));
  if (contentHash(artifact.content) !== artifact.contentHash) throw new Error('Selected artifact content hash is stale or corrupt');
  const run = store.get('runs', artifact.runId);
  const changeId = recordKey(input.changeId ?? `team-${run.id}`);
  const cwd = input.cwd ?? run.snapshot.item.cwd;
  const files = []; const effectPaths = new Set();
  try {
    const manager = await new ProjectTools(ctx, {
      agent: { id: run.id }, cwd, member: { tools: ['read', 'write'] }, mode: 'project-edit', signal,
      onEffect(effect) {
        if (effect.kind === 'file' && effect.state === 'started') {
          // ProjectTools calls this after its asynchronous scope/metadata gates,
          // immediately before native writeText. A stale caller is fenced here.
          check(); effectPaths.add(effect.path);
        }
      },
    }).init();
    check();
    const fs = manager.fs;
    const prefix = path.join('openspec', 'changes', changeId);
    const provenance = `\n\n<!-- Team studio artifact ${artifact.id}; sha256 ${artifact.contentHash}; run ${artifact.runId}; attempt ${artifact.attemptId} -->\n`;
    const selectedName = artifact.type === 'spec' ? path.join('specs', artifact.id, 'spec.md') : artifact.type === 'design' ? 'design.md' : artifact.type === 'tasks' ? 'tasks.md' : path.join('reports', `${artifact.id}.md`);
    const planned = [
      { file: 'proposal.md', content: `# ${run.snapshot.item.title}\n\n## Why\n\n${run.snapshot.item.description}\n\n## What Changes\n\nSee the selected artifact linked below.\n\n## Acceptance Criteria\n\n${run.snapshot.item.criteria}\n\n## Source\n\nTeam studio run: ${run.id}\nInput baseline: ${run.inputHash}\n` },
      { file: selectedName, content: `${artifact.content}${provenance}` },
    ];
    // Account for provenance before any effect; never discover a predictable
    // ProjectTools cap failure only after proposal.md was already published.
    for (const entry of planned) if (Buffer.byteLength(entry.content) > 100000) throw new Error('OpenSpec document exceeds the publication cap including provenance');
    // Resolve and validate ALL destinations before publishing anything.
    const pending = [];
    for (const entry of planned) {
      check();
      const relative = path.join(prefix, entry.file);
      const resolved = await manager.resolve(relative, signal); check();
      const info = await fs.stat(resolved.target, signal); check();
      if (info) {
        if (info.type !== 'file') throw new Error(`OpenSpec destination is not a regular file: ${resolved.canonical}`);
        const existing = await fs.readText(resolved.target, signal); check();
        const actualHash = contentHash(existing);
        if (actualHash !== contentHash(entry.content)) throw new Error(`OpenSpec export conflict: ${resolved.canonical}. Choose a new changeId; existing material is not overwritten.`);
        files.push({ path: resolved.canonical, created: false, contentHash: actualHash });
      } else pending.push({ relative, content: entry.content, path: resolved.canonical });
    }
    for (const entry of pending) {
      check();
      await manager.write(entry.relative, entry.content, signal);
      check();
      const written = await manager.resolve(entry.relative, signal); check();
      const actualText = await fs.readText(written.target, signal); check();
      const actualHash = contentHash(actualText);
      files.push({ path: written.canonical, created: true, contentHash: actualHash });
      if (actualHash !== contentHash(entry.content)) throw new Error(`Exported text changed before verification: ${written.canonical}`);
    }
    check();
    return { changeId, files, artifactId: artifact.id, artifactHash: artifact.contentHash, validation: 'Exported planning documents; OpenSpec CLI validation was not run.' };
  } catch (cause) {
    if (!effectPaths.size) throw cause;
    const known = [...effectPaths];
    const failure = new Error(`UNCERTAIN_EFFECT: OpenSpec publication began before export failed or was cancelled. Inspect known paths before retry: ${known.join(', ')}. Cause: ${String(cause?.message ?? cause)}`);
    failure.uncertain = true; failure.paths = known; failure.files = files.map(file => ({ ...file })); failure.cause = cause;
    throw failure;
  }
}

/** Permissioned artifact-node callback: pick an exact CURRENT upstream artifact,
 * never an implicit latest result. Explicit content becomes a deterministic
 * artifact of this attempt. File effects are re-fenced at every native write. */
export async function exportWorkflowOpenSpec(ctx, store, request) {
  const { run, node, attemptId, inputHash, signal } = request;
  if (typeof signal?.throwIfAborted !== 'function') throw new Error('Workflow OpenSpec export requires an internal AbortSignal');
  let selected;
  const assertCurrent = () => {
    signal.throwIfAborted();
    const current = store.get('runs', recordKey(run.id));
    const declared = current.snapshot.workflow.nodes.find(candidate => candidate.id === node.id);
    if (declared?.type !== 'artifact' || declared.config.openspec !== true || node.type !== 'artifact' || node.config.openspec !== true) throw new Error('OpenSpec publication must be explicitly declared by the artifact node');
    if (contentHash(declared.config) !== contentHash(node.config)) throw new Error('Workflow OpenSpec declaration is stale');
    if (!['project-edit', 'trusted-exec'].includes(current.snapshot.team.policy?.mode)) throw new Error('OpenSpec workflow publication requires project-edit permission; analysis is denied');
    const state = current.nodes[node.id];
    if (current.status !== 'running' || state?.status !== 'running' || state.attemptId !== attemptId || state.inputHash !== inputHash) throw new Error('Workflow OpenSpec publisher attempt/input is stale or inactive');
    if (selected) {
      const stored = store.getArtifact(recordKey(selected.id));
      if (stored.runId !== current.id || stored.type !== declared.config.artifactType || stored.contentHash !== selected.contentHash || contentHash(stored.content) !== selected.contentHash) throw new Error('OpenSpec source artifact changed or is stale');
      const explicit = Object.hasOwn(declared.config, 'content');
      const origin = current.nodes[stored.nodeId];
      if (explicit) {
        if (stored.nodeId !== node.id || stored.attemptId !== attemptId || stored.inputHash !== inputHash || stored.content !== declared.config.content) throw new Error('Explicit OpenSpec content artifact does not match this attempt');
      } else if (!upstreamIds(current.snapshot.workflow, node.id).has(stored.nodeId) || origin?.status !== 'succeeded' || origin.attemptId !== stored.attemptId || origin.inputHash !== stored.inputHash) {
        throw new Error('OpenSpec source artifact has a stale or unsuccessful upstream attempt');
      }
    }
    return current;
  };
  const current = assertCurrent();
  const artifacts = store.listArtifacts(current.id);
  if (Object.hasOwn(node.config, 'content')) {
    if (typeof node.config.content !== 'string') throw new Error('Explicit OpenSpec content must be text');
    const id = recordKey(`openspec-${attemptId}`);
    const expected = { id, revision: 1, runId: current.id, nodeId: node.id, attemptId, inputHash, type: node.config.artifactType, title: node.config.title, content: node.config.content, contentHash: contentHash(node.config.content), author: 'workflow', createdAt: current.createdAt, accepted: false };
    const existing = artifacts.find(artifact => artifact.id === id);
    if (existing) {
      for (const key of ['runId', 'nodeId', 'attemptId', 'inputHash', 'type', 'title', 'contentHash', 'content']) if (existing[key] !== expected[key]) throw new Error('Explicit OpenSpec artifact conflicts with this attempt');
      selected = { ...existing };
    } else {
      assertCurrent();
      selected = { ...await store.putArtifact(expected) };
    }
  } else {
    const sources = upstreamIds(current.snapshot.workflow, node.id);
    const relevant = artifacts.filter(artifact => artifact.runId === current.id && artifact.type === node.config.artifactType && sources.has(artifact.nodeId));
    const eligible = relevant.filter(artifact => {
      const origin = current.nodes[artifact.nodeId];
      return origin?.status === 'succeeded' && origin.attemptId === artifact.attemptId && origin.inputHash === artifact.inputHash && contentHash(artifact.content) === artifact.contentHash;
    });
    if (!eligible.length) throw new Error(relevant.length ? 'OpenSpec source artifact is stale or its upstream attempt did not succeed' : 'No current upstream OpenSpec artifact of the declared type');
    if (eligible.length !== 1) throw new Error('Ambiguous current upstream OpenSpec artifacts; declare an unambiguous publisher stage');
    selected = { ...eligible[0] };
  }
  assertCurrent();
  const exported = await exportOpenSpec(ctx, store, { id: selected.id, cwd: current.snapshot.contextManifest?.projectRoot ?? current.snapshot.item.cwd, changeId: `team-${current.id}` }, { signal, beforeEffect: assertCurrent });
  try { assertCurrent(); }
  catch (cause) {
    const paths = exported.files.filter(file => file.created).map(file => file.path);
    if (!paths.length) throw cause;
    const failure = new Error(`UNCERTAIN_EFFECT: OpenSpec publisher was fenced after publication. Inspect known paths: ${paths.join(', ')}`);
    failure.uncertain = true; failure.paths = paths; failure.files = exported.files; failure.cause = cause; throw failure;
  }
  return { output: { artifactId: selected.id, contentHash: selected.contentHash, changeId: exported.changeId, files: exported.files, validation: exported.validation } };
}
