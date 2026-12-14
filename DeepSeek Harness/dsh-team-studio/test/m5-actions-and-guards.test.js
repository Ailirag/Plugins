import test from 'node:test';
import assert from 'node:assert/strict';

import { createUnifiedService } from './helpers/unified-board-harness.js';
import { basicWorkflow } from '../studio-service.js';

function makeCustomTeam(name = 'Custom Team', extra = {}) {
  return {
    name,
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Coordinate', tools: ['read'] },
    roles: [{ name: 'analyst', title: 'Analyst', provider: 'test', model: 'm1', prompt: 'Analyze', tools: ['read'] }],
    limits: { maxSteps: 8, timeoutSeconds: 60, maxMessages: 8, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
    policy: { mode: 'analysis' },
    ...extra,
  };
}

function makeSimpleWorkflow(name = 'Custom Flow', extra = {}) {
  return {
    name,
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'work', type: 'team', label: 'Work', x: 200, y: 0, config: { prompt: 'Work on task' } },
      { id: 'end', type: 'end', label: 'Done', x: 400, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'work', when: 'always' },
      { id: 'e2', source: 'work', target: 'end', when: 'always' },
    ],
    ...extra,
  };
}

test('M5-A1: clone_team, delete_team, and restore_team_revision enforce CAS, builtin/in-use guards, and clean deletion', async (t) => {
  const { store, service } = createUnifiedService(t);
  await service.operate('catalog', {}, 'user');

  const longName = 'A'.repeat(98);
  const savedTeam = await service.operate('save_draft', {
    expectedRevision: 0,
    team: makeCustomTeam(longName),
  }, 'user');
  const pubRev1 = await service.operate('publish', { id: savedTeam.id, expectedRevision: savedTeam.revision }, 'user');

  // Edit draft to rev 2 and publish rev 2, then restore back to rev 1
  const editedTeam = await service.operate('save_draft', {
    id: savedTeam.id,
    expectedRevision: savedTeam.revision,
    team: makeCustomTeam('Edited v2'),
  }, 'user');
  const pubRev2 = await service.operate('publish', { id: editedTeam.id, expectedRevision: editedTeam.revision }, 'user');
  assert.equal(pubRev2.revision, 2);

  // Wrong CAS or mismatched revision fails
  await assert.rejects(
    service.operate('restore_team_revision', {
      id: savedTeam.id,
      revisionId: pubRev1.id,
      expectedRevision: editedTeam.revision - 1,
    }, 'user'),
    /STALE_REVISION/
  );

  const otherTeam = await service.operate('save_draft', {
    expectedRevision: 0,
    team: makeCustomTeam('Other Team'),
  }, 'user');
  const otherRev = await service.operate('publish', { id: otherTeam.id, expectedRevision: otherTeam.revision }, 'user');
  await assert.rejects(
    service.operate('restore_team_revision', {
      id: savedTeam.id,
      revisionId: otherRev.id,
      expectedRevision: editedTeam.revision,
    }, 'user'),
    /REVISION_DOES_NOT_BELONG_TO_DRAFT/
  );

  const restoredDraft = await service.operate('restore_team_revision', {
    id: savedTeam.id,
    revisionId: pubRev1.id,
    expectedRevision: editedTeam.revision,
  }, 'user');
  assert.equal(restoredDraft.team.name, longName);
  assert.equal(restoredDraft.revision, editedTeam.revision + 1);

  // Clone team bounds name <= 100 chars and strips published history
  const cloned = await service.operate('clone_team', { id: savedTeam.id }, 'user');
  assert.notEqual(cloned.id, savedTeam.id);
  assert.equal(cloned.revision, 1);
  assert.ok(cloned.team.name.length <= 100, `Expected <= 100 chars, got ${cloned.team.name.length}`);
  assert.ok(cloned.team.name.endsWith(' (копия)'));
  assert.equal(store.list('teamRevisions').filter((r) => r.draftId === cloned.id).length, 0);

  await assert.rejects(
    service.operate('clone_team', { id: 'missing-team-id' }, 'user'),
    /not found/i
  );

  // Builtin/helper teams cannot be deleted
  await assert.rejects(
    service.operate('delete_team', { id: 'builtin-solo', expectedRevision: 1 }, 'user'),
    /BUILTIN_TEAM_PROTECTED|CANNOT_DELETE_BUILTIN/
  );
  await assert.rejects(
    service.operate('delete_team', { id: 'helper-studio', expectedRevision: 1 }, 'user'),
    /BUILTIN_TEAM_PROTECTED|CANNOT_DELETE_BUILTIN/
  );

  // Team referenced by operational item cannot be deleted (TEAM_IN_USE)
  const item = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Ref Item',
      description: 'Uses pubRev1',
      criteria: 'Done',
      cwd: process.cwd(),
      teamRevisionId: pubRev1.id,
      context: { text: '', files: [] },
    },
  }, 'user');

  await assert.rejects(
    service.operate('delete_team', { id: savedTeam.id, expectedRevision: restoredDraft.revision }, 'user'),
    /TEAM_IN_USE/
  );

  // Team referenced by a workflow draft team node cannot be deleted
  const wfUsingOther = await service.operate('save_workflow', {
    expectedRevision: 0,
    workflow: {
      ...makeSimpleWorkflow('Uses Other Team'),
      nodes: [
        { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
        { id: 'work', type: 'team', label: 'Work', x: 200, y: 0, config: { teamRevisionId: otherRev.id, prompt: 'Do' } },
        { id: 'end', type: 'end', label: 'Done', x: 400, y: 0, config: {} },
      ],
    },
  }, 'user');
  await assert.rejects(
    service.operate('delete_team', { id: otherTeam.id, expectedRevision: otherTeam.revision }, 'user'),
    /TEAM_IN_USE/
  );

  // Wrong expectedRevision rejected
  await assert.rejects(
    service.operate('delete_team', { id: cloned.id, expectedRevision: 999 }, 'user'),
    /STALE_REVISION/
  );

  // Unreferenced team deleted cleanly along with its revisions
  const unrefTeam = await service.operate('save_draft', {
    expectedRevision: 0,
    team: makeCustomTeam('Temp Team'),
  }, 'user');
  await service.operate('publish', { id: unrefTeam.id, expectedRevision: unrefTeam.revision }, 'user');
  const delRes = await service.operate('delete_team', { id: unrefTeam.id, expectedRevision: unrefTeam.revision }, 'user');
  assert.equal(delRes.deleted, true);
  assert.equal(store.table('teamDrafts').get(unrefTeam.id), undefined);
  assert.equal(store.list('teamRevisions').some((r) => r.draftId === unrefTeam.id), false);
  assert.ok(item.id && wfUsingOther.id);
});

test('M5-A2: clone_workflow and delete_workflow enforce builtin checks before lookup, CAS, and in-use guards', async (t) => {
  const { store, service } = createUnifiedService(t);
  await service.operate('catalog', {}, 'user');

  // Builtins and preset draft IDs must reject with BUILTIN_WORKFLOW_PROTECTED even with arbitrary revision
  for (const builtinId of ['builtin-coordination', 'builtin-development', 'builtin-self-test-flow', 'builtin-quick-exec']) {
    await assert.rejects(
      service.operate('delete_workflow', { id: builtinId, expectedRevision: 1 }, 'user'),
      /BUILTIN_WORKFLOW_PROTECTED|CANNOT_DELETE_BUILTIN/
    );
  }

  const wfA = await service.operate('save_workflow', {
    expectedRevision: 0,
    workflow: makeSimpleWorkflow('W'.repeat(97)),
  }, 'user');
  const wfARev = await service.operate('publish_workflow', { id: wfA.id, expectedRevision: wfA.revision }, 'user');

  const clonedWf = await service.operate('clone_workflow', { id: wfA.id }, 'user');
  assert.notEqual(clonedWf.id, wfA.id);
  assert.equal(clonedWf.revision, 1);
  assert.ok(clonedWf.workflow.name.length <= 100);
  assert.ok(clonedWf.workflow.name.endsWith(' (копия)'));
  assert.equal(store.list('workflowRevisions').filter((r) => r.draftId === clonedWf.id).length, 0);

  await assert.rejects(
    service.operate('clone_workflow', { id: 'no-such-wf' }, 'user'),
    /not found/i
  );

  // Workflow referenced by a team's defaultPipelineId cannot be deleted
  await service.operate('save_draft', {
    expectedRevision: 0,
    team: makeCustomTeam('Pipeline Ref Team', { defaultPipelineId: wfARev.id }),
  }, 'user');
  await assert.rejects(
    service.operate('delete_workflow', { id: wfA.id, expectedRevision: wfA.revision }, 'user'),
    /WORKFLOW_IN_USE/
  );

  // Workflow referenced by another workflow's subflow node cannot be deleted
  const subWf = await service.operate('save_workflow', {
    expectedRevision: 0,
    workflow: makeSimpleWorkflow('Subflow Target'),
  }, 'user');
  const subWfRev = await service.operate('publish_workflow', { id: subWf.id, expectedRevision: subWf.revision }, 'user');
  await service.operate('save_workflow', {
    expectedRevision: 0,
    workflow: {
      name: 'Parent Subflow',
      nodes: [
        { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
        { id: 'sub', type: 'subflow', label: 'Sub', x: 200, y: 0, config: { workflowRevisionId: subWfRev.id } },
        { id: 'end', type: 'end', label: 'Done', x: 400, y: 0, config: {} },
      ],
      edges: [
        { id: 'e1', source: 'start', target: 'sub', when: 'always' },
        { id: 'e2', source: 'sub', target: 'end', when: 'always' },
      ],
    },
  }, 'user');
  await assert.rejects(
    service.operate('delete_workflow', { id: subWf.id, expectedRevision: subWf.revision }, 'user'),
    /WORKFLOW_IN_USE/
  );

  // Deleting unreferenced cloned workflow works and respects CAS
  await assert.rejects(
    service.operate('delete_workflow', { id: clonedWf.id, expectedRevision: 99 }, 'user'),
    /STALE_REVISION/
  );
  const delWf = await service.operate('delete_workflow', { id: clonedWf.id, expectedRevision: clonedWf.revision }, 'user');
  assert.equal(delWf.deleted, true);
  assert.equal(store.table('workflowDrafts').get(clonedWf.id), undefined);
});

test('M5-A3: cancel_item stops active runs, transitions idle cards to blocked, archive_done_items aliases archive_done, and userOnly gates block agent callers', async (t) => {
  let releaseTurn;
  t.after(() => releaseTurn?.());
  const { store, service } = createUnifiedService(t, {
    roleRunner: async ({ prompt }) => {
      if (String(prompt).includes('HOLD_FOR_CANCEL')) {
        return new Promise((resolve) => {
          releaseTurn = () => resolve({ text: 'cancelled after release', artifacts: [] });
        });
      }
      return { text: 'ok', artifacts: [] };
    },
  });
  await service.operate('catalog', {}, 'user');

  const teamDraft = await service.operate('save_draft', {
    expectedRevision: 0,
    team: makeCustomTeam('Cancel Team'),
  }, 'user');
  const teamRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wfDraft = await service.operate('save_workflow', {
    expectedRevision: 0,
    workflow: basicWorkflow(),
  }, 'user');
  const wfRev = await service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  // 1. Active run cancelled via cancel_item
  const activeCard = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Active cancel card',
      description: 'HOLD_FOR_CANCEL',
      criteria: 'Done',
      cwd: process.cwd(),
      teamRevisionId: teamRev.id,
      workflowRevisionId: wfRev.id,
      context: { text: '', files: [] },
    },
  }, 'user');
  const started = await service.operate('start_item', {
    id: activeCard.id,
    expectedRevision: activeCard.revision,
    idempotencyKey: 'm5-cancel-active',
  }, 'user');
  const startedRunId = started.run?.id ?? started.id;
  const runningItem = store.table('items').get(activeCard.id);
  const cancelledActive = await service.operate('cancel_item', {
    id: activeCard.id,
    expectedRevision: runningItem.revision,
  }, 'user');
  assert.equal(cancelledActive.activeRunId, null);
  const cancelledRun = await service.operate('run_status', { id: startedRunId }, 'user');
  assert.equal(cancelledRun.run.status, 'cancelled');
  releaseTurn?.();

  // 2. Idle backlog card moved to blocked via cancel_item
  const idleCard = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Idle cancel card',
      description: 'Never started',
      criteria: 'Done',
      cwd: process.cwd(),
      teamRevisionId: teamRev.id,
      context: { text: '', files: [] },
    },
  }, 'user');
  const blockedIdle = await service.operate('cancel_item', {
    id: idleCard.id,
    expectedRevision: idleCard.revision,
  }, 'user');
  assert.equal(blockedIdle.status, 'blocked');

  // 3. archive_done_items archives done items cleanly
  const doneCard = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Done card',
      description: 'Will finish',
      criteria: 'Done',
      cwd: process.cwd(),
      teamRevisionId: teamRev.id,
      workflowRevisionId: wfRev.id,
      context: { text: '', files: [] },
    },
  }, 'user');
  const doneStart = await service.operate('start_item', {
    id: doneCard.id,
    expectedRevision: doneCard.revision,
    idempotencyKey: 'm5-done-start',
  }, 'user');
  const doneRunId = doneStart.run?.id ?? doneStart.id;
  for (let i = 0; i < 40; i++) {
    const st = await service.operate('run_status', { id: doneRunId }, 'user');
    if (st.run.status === 'succeeded') break;
    await new Promise((r) => setTimeout(r, 15));
  }
  const reviewItem = store.table('items').get(doneCard.id);
  await service.operate('accept_item', {
    id: doneCard.id,
    expectedRevision: reviewItem.revision,
    runId: doneRunId,
  }, 'user');
  const archivedDone = await service.operate('archive_done_items', {}, 'user');
  assert.ok((archivedDone.items ?? []).some((it) => it.id === doneCard.id));

  // 4. userOnly enforcement for all M5 actions
  for (const action of [
    'clone_team',
    'delete_team',
    'restore_team_revision',
    'clone_workflow',
    'delete_workflow',
    'cancel_item',
    'archive_done_items',
    'assistant_cancel',
  ]) {
    await assert.rejects(
      service.operate(action, { id: 'x', expectedRevision: 1 }, 'agent'),
      /USER_ONLY/i
    );
  }
});
