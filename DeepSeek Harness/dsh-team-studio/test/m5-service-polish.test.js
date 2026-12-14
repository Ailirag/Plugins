import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { basicWorkflow } from '../studio-service.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

const SCRATCH_TMP = path.join(
  process.env.USERPROFILE || 'C:\\Users\\to101',
  '.gemini',
  'antigravity',
  'scratch',
  'teamwork_tmp',
  'e0f01f96-c8dd-43f8-9901-e8562a30f21d',
  'm5-polish'
);

function makeTeam(extra = {}) {
  return {
    name: 'M5 Polish Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Coordinate cleanly', tools: ['read'] },
    roles: [{ name: 'analyst', title: 'Analyst', provider: 'test', model: 'm1', prompt: 'Analyze', tools: ['read'] }],
    limits: { maxSteps: 8, timeoutSeconds: 60, maxMessages: 8, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
    policy: { mode: 'analysis' },
    ...extra,
  };
}

test('M5-C1: assistantStart deterministically compacts >24k context and assistant_cancel stops active proposal runs', async (t) => {
  let releaseHold;
  t.after(() => releaseHold?.());

  const manyModels = [
    { provider: 'test', id: 'm1', name: 'M1' },
    ...Array.from({ length: 120 }, (_, i) => ({
      provider: 'test',
      id: `model-${i}`,
      name: `Verbose Model ${i}`,
      description: 'M'.repeat(400),
    })),
  ];

  const { service } = createUnifiedService(t, {
    ctx: {
      llm: {
        listProviders: () => [{ id: 'test', name: 'Test' }],
        listModels: async () => manyModels,
        resolveModelInfo: async () => ({}),
        resolveCallConfig: async (cfg) => cfg,
      },
    },
    roleRunner: async ({ prompt }) => {
      if (String(prompt).includes('HOLD_ASST_CANCEL')) {
        return new Promise((resolve) => {
          releaseHold = () => resolve({ text: JSON.stringify({ explanation: 'done' }), artifacts: [] });
        });
      }
      return { text: JSON.stringify({ explanation: 'ok' }), artifacts: [] };
    },
  });
  await service.operate('catalog', {}, 'user');

  const hugePromptTeam = makeTeam({
    coordinator: {
      name: 'lead',
      title: 'Lead',
      provider: 'test',
      model: 'm1',
      prompt: 'P'.repeat(16000),
      tools: ['read'],
    },
    roles: Array.from({ length: 5 }, (_, i) => ({
      name: `r${i}`,
      title: `Role ${i}`,
      provider: 'test',
      model: 'm1',
      prompt: 'R'.repeat(3000),
      tools: ['read'],
    })),
  });
  const teamDraft = await service.operate('save_draft', { expectedRevision: 0, team: hugePromptTeam }, 'user');
  const wfDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: basicWorkflow() }, 'user');

  const started = await service.operate('assistant_start', {
    prompt: 'HOLD_ASST_CANCEL compact context test',
    scope: 'both',
    teamDraftId: teamDraft.id,
    workflowDraftId: wfDraft.id,
  }, 'user');
  assert.equal(started.contextCompacted, true);

  const cancelRes = await service.operate('assistant_cancel', { id: started.id }, 'user');
  assert.equal(cancelRes.status, 'cancelled');
  releaseHold?.();
});

test('M5-C2: send_run_message validates non-empty content and rejects terminal runs, and putArtifact increments logical revision sequentially', async (t) => {
  let releaseHold;
  t.after(() => releaseHold?.());
  const { store, service } = createUnifiedService(t, {
    roleRunner: async ({ prompt }) => {
      if (String(prompt).includes('HOLD_ART')) {
        return new Promise((resolve) => {
          releaseHold = () => resolve({ text: 'done', artifacts: [] });
        });
      }
      return { text: 'done', artifacts: [] };
    },
  });
  await service.operate('catalog', {}, 'user');

  const teamDraft = await service.operate('save_draft', { expectedRevision: 0, team: makeTeam() }, 'user');
  const teamRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wfDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: basicWorkflow() }, 'user');
  const wfRev = await service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  const item = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Msg & Art Card',
      description: 'HOLD_ART test messages and artifacts',
      criteria: 'Done',
      cwd: process.cwd(),
      teamRevisionId: teamRev.id,
      workflowRevisionId: wfRev.id,
      context: { text: '', files: [] },
    },
  }, 'user');

  const started = await service.operate('start_item', {
    id: item.id,
    expectedRevision: item.revision,
    idempotencyKey: 'm5-msg-art',
  }, 'user');
  const runId = started.run?.id ?? started.id;
  for (let i = 0; i < 40; i++) {
    const st = await service.operate('run_status', { id: runId }, 'user');
    if (st.run.nodes?.work?.attemptId && st.run.nodes?.work?.inputHash) break;
    await new Promise((r) => setTimeout(r, 15));
  }

  // Blank message rejected even while running
  await assert.rejects(
    service.operate('send_run_message', { runId, target: 'lead', kind: 'question', content: '   \n\t  ' }, 'user'),
    /MESSAGE_CONTENT_REQUIRED/
  );

  // Sequential logical artifact revisions while run is active
  const liveRun = (await service.operate('run_status', { id: runId }, 'user')).run;
  const workNode = liveRun.nodes?.work ?? Object.values(liveRun.nodes ?? {}).find((n) => n.attemptId && n.inputHash);
  const baseArt = {
    runId,
    attemptId: workNode.attemptId,
    inputHash: workNode.inputHash,
    type: 'spec',
    nodeId: workNode.nodeId || 'work',
    author: 'lead',
    title: 'Plan Spec',
  };
  const a1 = await store.putArtifact({ ...baseArt, content: 'v1' });
  const a2 = await store.putArtifact({ ...baseArt, content: 'v2' });
  const a3 = await store.putArtifact({ ...baseArt, content: 'v3' });
  assert.equal(a1.revision, 1);
  assert.equal(a2.revision, 2);
  assert.equal(a3.revision, 3);

  releaseHold?.();
  for (let i = 0; i < 40; i++) {
    const st = await service.operate('run_status', { id: runId }, 'user');
    if (st.run.status === 'succeeded') break;
    await new Promise((r) => setTimeout(r, 15));
  }

  // Terminal run rejected
  await assert.rejects(
    service.operate('send_run_message', { runId, target: 'lead', kind: 'question', content: 'Hello after terminal' }, 'user'),
    /RUN_ALREADY_TERMINAL/
  );
});

test('M5-C3: delete_item with removeWorktree=true forces cleanup of dirty worktree and 0.2.6 version aligns everywhere', async (t) => {
  await fs.mkdir(SCRATCH_TMP, { recursive: true });
  const repoDir = await fs.mkdtemp(path.join(SCRATCH_TMP, 'wt-repo-'));
  const worktreeBaseDir = path.join(repoDir, '.worktrees');
  t.after(async () => {
    await fs.rm(repoDir, { recursive: true, force: true }).catch(() => {});
  });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });

  const { store, service } = createUnifiedService(t, {
    defaultCwd: repoDir,
    roleRunner: async () => ({ text: 'done', artifacts: [] }),
  });
  await service.operate('catalog', {}, 'user');

  const teamDraft = await service.operate('save_draft', { expectedRevision: 0, team: makeTeam({ policy: { mode: 'project-edit' } }) }, 'user');
  const teamRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wfDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: basicWorkflow() }, 'user');
  const wfRev = await service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  const card = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Dirty WT Delete Card',
      description: 'Create untracked file then delete',
      criteria: 'Done',
      cwd: repoDir,
      teamRevisionId: teamRev.id,
      workflowRevisionId: wfRev.id,
      git: { enabled: true, repoRoot: repoDir, baseRef: 'main', worktreeBaseDir, autoCommit: false, cleanupOnDone: false },
      context: { text: '', files: [] },
    },
  }, 'user');

  const started = await service.operate('start_item', {
    id: card.id,
    expectedRevision: card.revision,
    idempotencyKey: 'm5-wt-del',
  }, 'user');
  const runId = started.run?.id ?? started.id;
  for (let i = 0; i < 40; i++) {
    const st = await service.operate('run_status', { id: runId }, 'user');
    if (st.run.status === 'succeeded') break;
    await new Promise((r) => setTimeout(r, 15));
  }

  const cardAfter = store.table('items').get(card.id);
  const wtPath = cardAfter.worktreeState?.worktreePath;
  assert.ok(wtPath, 'Expected worktreePath bound on card');
  // Make worktree dirty with an untracked file (e.g., openspec export)
  await fs.writeFile(path.join(wtPath, 'untracked-openspec.md'), 'dirty untracked file\n', 'utf8');

  const delRes = await service.operate('delete_item', {
    id: card.id,
    expectedRevision: cardAfter.revision,
    removeWorktree: true,
  }, 'user');
  assert.equal(delRes.deleted, true);

  let stillExists = true;
  try { await fs.access(wtPath); } catch { stillExists = false; }
  assert.equal(stillExists, false, 'Dirty worktree must be forcefully removed when removeWorktree=true');

  // Version 0.2.6 alignment checks
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '0.2.6');
  const idxSrc = readFileSync(new URL('../index-next.js', import.meta.url), 'utf8');
  assert.ok(idxSrc.includes("'0.2.6'") || idxSrc.includes('"0.2.6"'));
  assert.equal(idxSrc.includes('0.2.0'), false);
  const cat = await service.operate('catalog', {}, 'user');
  assert.equal(cat.version, '0.2.6');
  const clientOnly = await service.operate('catalog', { clientOnly: true }, 'user');
  assert.equal(clientOnly.version, '0.2.6');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('0.2.6'));
  assert.equal(/worktree[^.\n]*not yet|не реализован/i.test(readme), false);
});

test('M5-C4: assistantStart step-3 compaction preserves role config, bounds 64-node/256-edge graphs <= 24000 chars, and validateProposal validates scope=team without TypeError', async (t) => {
  let releaseHold;
  t.after(() => releaseHold?.());

  const { store, service } = createUnifiedService(t, {
    roleRunner: async ({ prompt }) => {
      if (String(prompt).includes('HOLD_C4')) {
        return new Promise((resolve) => {
          releaseHold = () => resolve({ text: JSON.stringify({ explanation: 'ok' }), artifacts: [] });
        });
      }
      return { text: JSON.stringify({ explanation: 'ok' }), artifacts: [] };
    },
  });
  await service.operate('catalog', {}, 'user');

  const eightRoles = Array.from({ length: 8 }, (_, i) => ({
    name: `r${i}`,
    title: `Role ${i}`,
    provider: 'test',
    model: 'm1',
    prompt: `Analyze domain ${i}`,
    tools: ['read'],
  }));
  const validTeamWithR0 = makeTeam({ roles: eightRoles });
  const teamWithoutR0 = makeTeam({ roles: eightRoles.slice(1) });
  const teamDraft = await service.operate('save_draft', { expectedRevision: 0, team: validTeamWithR0 }, 'user');

  // 1. PROBE-3A: 60-node workflow (> 24000 after step-2 compaction, triggering step-3)
  const nodes60 = [
    { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
    ...Array.from({ length: 60 }, (_, i) => ({
      id: `n${i + 1}`,
      type: 'role',
      label: `Step ${i + 1} ${'L'.repeat(110)}`.slice(0, 120),
      x: (i + 1) * 100,
      y: 0,
      config: { role: 'r0', prompt: 'P'.repeat(200) },
    })),
    { id: 'end', type: 'end', label: 'End', x: 6100, y: 0, config: {} },
  ];
  const edges60 = [
    { id: 'e0', source: 'start', target: 'n1', when: 'always' },
    ...Array.from({ length: 59 }, (_, i) => ({
      id: `e${i + 1}`,
      source: `n${i + 1}`,
      target: `n${i + 2}`,
      when: 'always',
    })),
    { id: 'e60', source: 'n60', target: 'end', when: 'always' },
  ];
  const wf60Draft = await service.operate('save_workflow', {
    expectedRevision: 0,
    workflow: { name: 'Dense 60-node WF', nodes: nodes60, edges: edges60 },
  }, 'user');

  const started = await service.operate('assistant_start', {
    prompt: 'HOLD_C4 team proposal',
    scope: 'team',
    teamDraftId: teamDraft.id,
    workflowDraftId: wf60Draft.id,
  }, 'user');
  const run = store.get('runs', started.id);
  const parsedCtx = JSON.parse(run.snapshot.item.context.text);

  assert.equal(started.contextCompacted, true);
  assert.ok(run.snapshot.item.context.text.length <= 24000, `Expected <= 24000, got ${run.snapshot.item.context.text.length}`);
  assert.equal(parsedCtx.currentWorkflow.nodes.find((n) => n.type === 'role')?.config?.role, 'r0');

  // Team-only proposal validates cleanly against compacted currentWorkflow
  assert.doesNotThrow(() => {
    service.validateProposal({ explanation: 'Team only', team: validTeamWithR0 }, parsedCtx);
  });

  // Still rejects missing referenced role
  assert.throws(
    () => service.validateProposal({ explanation: 'Missing r0', team: teamWithoutR0 }, parsedCtx),
    /Proposed workflow references missing team role: r0/
  );

  // Guards legacy context where role node has config: undefined
  assert.doesNotThrow(() => {
    service.validateProposal(
      { explanation: 'Legacy stripped', team: validTeamWithR0 },
      { ...parsedCtx, currentWorkflow: { name: 'Legacy', nodes: [{ id: 'n1', type: 'role', label: 'No config' }], edges: [] } }
    );
  });

  await service.operate('assistant_cancel', { id: started.id }, 'user');

  // 2. Maximal 64-node / 256-edge DAG workflow (definitions.js limits: 64 nodes, 256 edges)
  const nodes64 = [
    { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
    ...Array.from({ length: 62 }, (_, i) => ({
      id: `node_${String(i + 1).padStart(2, '0')}_${'x'.repeat(16)}`,
      type: 'role',
      label: `MaxNode ${i + 1} ${'M'.repeat(110)}`.slice(0, 120),
      x: (i + 1) * 80,
      y: 0,
      config: { role: 'r0', prompt: 'P'.repeat(200) },
    })),
    { id: 'end', type: 'end', label: 'End', x: 5100, y: 0, config: {} },
  ];
  const edges256 = [
    { id: 'e_start', source: 'start', target: nodes64[1].id, when: 'always' },
    ...Array.from({ length: 61 }, (_, i) => ({
      id: `e_chain_${i}`,
      source: nodes64[i + 1].id,
      target: nodes64[i + 2].id,
      when: 'always',
    })),
    { id: 'e_end', source: nodes64[62].id, target: 'end', when: 'always' },
  ];
  // Fill remaining up to 256 forward DAG edges
  for (let i = 1; i <= 62 && edges256.length < 256; i++) {
    for (let j = i + 2; j <= 62 && edges256.length < 256; j++) {
      edges256.push({
        id: `e_fwd_${i}_${j}`,
        source: nodes64[i].id,
        target: nodes64[j].id,
        when: 'always',
      });
    }
  }
  assert.equal(nodes64.length, 64);
  assert.equal(edges256.length, 256);

  const maxWfDraft = await service.operate('save_workflow', {
    expectedRevision: 0,
    workflow: { name: 'Maximal 64-node 256-edge DAG', nodes: nodes64, edges: edges256 },
  }, 'user');

  const maxStarted = await service.operate('assistant_start', {
    prompt: 'HOLD_C4 maximal graph proposal',
    scope: 'team',
    teamDraftId: teamDraft.id,
    workflowDraftId: maxWfDraft.id,
  }, 'user');
  const maxRun = store.get('runs', maxStarted.id);
  const maxParsedCtx = JSON.parse(maxRun.snapshot.item.context.text);

  assert.equal(maxStarted.contextCompacted, true);
  assert.ok(maxRun.snapshot.item.context.text.length <= 24000, `Maximal graph expected <= 24000, got ${maxRun.snapshot.item.context.text.length}`);
  assert.doesNotThrow(() => {
    service.validateProposal({ explanation: 'Team only', team: validTeamWithR0 }, maxParsedCtx);
  });
  assert.throws(
    () => service.validateProposal({ explanation: 'Missing r0', team: teamWithoutR0 }, maxParsedCtx),
    /Proposed workflow references missing team role: r0/
  );

  await service.operate('assistant_cancel', { id: maxStarted.id }, 'user');
  releaseHold?.();
});
