import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { basicWorkflow } from '../studio-service.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

function makeTempCwd(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m5-meta-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function makeTeam() {
  return {
    name: 'M5 Meta Team',
    coordinatorMode: 'none',
    coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Coordinate', tools: ['read'] },
    roles: [{ name: 'analyst', title: 'Analyst', provider: 'test', model: 'm1', prompt: 'Analyze', tools: ['read'] }],
    limits: { maxSteps: 8, timeoutSeconds: 60, maxMessages: 8, maxParallel: 1, maxAttempts: 1, maxTokens: 4096 },
    policy: { mode: 'analysis' },
  };
}

function makeBoardHarness(t, { roleRunner, cwd } = {}) {
  const workDir = cwd ?? makeTempCwd(t);
  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();
  const deletedListeners = new Set();

  const unified = createUnifiedService(t, {
    defaultCwd: workDir,
    ctx: { workingDirectory: { defaultDirectory: workDir } },
    roleRunner,
  });
  const service = unified.service;

  const taskBoard = {
    async apply(_reqId, action) {
      if (action.kind === 'record-external-outcome') {
        const task = tasks.get(action.taskId);
        if (!task) throw new Error(`Unknown task ${action.taskId}`);
        const prev = task.status;
        const nextStatus = action.result === 'succeeded' ? 'done' : 'failed';
        task.status = nextStatus;
        task.updatedAt = Date.now();
        if (prev !== nextStatus) for (const cb of statusListeners) cb({ taskId: task.id, previous: prev, status: nextStatus });
        for (const cb of settledListeners) cb({ taskId: task.id, executionId: `ex-${task.id}`, outcome: nextStatus === 'done' ? 'succeeded' : 'failed' });
      }
      return { tasks: [...tasks.values()] };
    },
  };

  const host = {
    tasks: {
      list: () => [...tasks.values()].map((x) => structuredClone(x)),
      get: (id) => (tasks.has(id) ? structuredClone(tasks.get(id)) : undefined),
      async setStatus(id, status) {
        const task = tasks.get(id);
        if (!task) return;
        const prev = task.status;
        task.status = status;
        task.updatedAt = Date.now();
        if (prev !== status) for (const cb of statusListeners) cb({ taskId: id, previous: prev, status });
      },
    },
    integration: {
      read: (id) => structuredClone(integrations.get(id) ?? {}),
      write: (id, payload) => {
        const next = structuredClone(payload);
        integrations.set(id, next);
        const task = tasks.get(id);
        if (task) task.integrations = { ...(task.integrations ?? {}), [EXTENSION_ID]: next };
        return next;
      },
    },
    events: {
      onStatusChanged(cb) { statusListeners.add(cb); return () => statusListeners.delete(cb); },
      onExecutionSettled(cb) { settledListeners.add(cb); return () => settledListeners.delete(cb); },
      onTaskDeleted(cb) { deletedListeners.add(cb); return () => deletedListeners.delete(cb); },
    },
    publish() {},
  };

  const ext = createBoardExtension({
    ctx: { workingDirectory: { defaultDirectory: workDir } },
    service,
    taskBoard,
    roleRunner,
    pollIntervalMs: 5,
  });
  ext.start(host);
  t.after(async () => { await ext.stop(); });

  return {
    cwd: workDir,
    ext,
    host,
    service,
    store: unified.store,
    addCard(card, settings = {}) {
      const copy = {
        workspaceId: 'ws-1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        description: '',
        ...structuredClone(card),
      };
      tasks.set(copy.id, copy);
      if (Object.keys(settings).length > 0) {
        host.integration.write(copy.id, settings);
      }
      return copy;
    },
  };
}

test('M5-B1: saveItem preserves non-spec metadata status/rework/sessions and accept_item still succeeds, while spec edits reset to backlog', async (t) => {
  const workDir = makeTempCwd(t);
  const { store, service } = createUnifiedService(t, {
    defaultCwd: workDir,
    roleRunner: async () => ({ text: 'completed ok', artifacts: [] }),
  });
  await service.operate('catalog', {}, 'user');

  const teamDraft = await service.operate('save_draft', { expectedRevision: 0, team: makeTeam() }, 'user');
  const teamRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wfDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: basicWorkflow() }, 'user');
  const wfRev = await service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  const item = await service.operate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Meta Test Card',
      description: 'Original spec description',
      criteria: 'Original criteria',
      cwd: workDir,
      teamRevisionId: teamRev.id,
      workflowRevisionId: wfRev.id,
      context: { text: '', files: [] },
      priority: 5,
    },
  }, 'user');

  const started = await service.operate('start_item', {
    id: item.id,
    expectedRevision: item.revision,
    idempotencyKey: 'm5-meta-1',
  }, 'user');
  const runId = started.run?.id ?? started.id;

  for (let i = 0; i < 40; i++) {
    const st = await service.operate('run_status', { id: runId }, 'user');
    if (st.run.status === 'succeeded') break;
    await new Promise((r) => setTimeout(r, 15));
  }

  // Run one genuine rework cycle so reworkInstructions + reworkCount=1 match the latest run
  const reworkRes = await service.operate('rework_item', {
    id: item.id,
    expectedRevision: store.table('items').get(item.id).revision,
    instructions: 'Keep these rework instructions',
  }, 'user');
  const reworkRunId = reworkRes.run?.id ?? reworkRes.id;
  for (let i = 0; i < 40; i++) {
    const st = await service.operate('run_status', { id: reworkRunId }, 'user');
    if (st.run.status === 'succeeded') break;
    await new Promise((r) => setTimeout(r, 15));
  }

  // Seed roleSessions on item to confirm preservation
  const reviewBefore = await store._write((state) => {
    const cur = state.tables.items[item.id];
    const next = {
      ...cur,
      roleSessions: { lead: 'sess-lead-1' },
    };
    state.tables.items[item.id] = next;
    return structuredClone(next);
  });
  assert.equal(reviewBefore.status, 'review');

  // Non-spec metadata edit (title, priority, originSessionId) preserves status='review' & rework & roleSessions
  const metaEdited = await service.operate('save_item', {
    id: item.id,
    expectedRevision: reviewBefore.revision,
    item: {
      title: 'Renamed Non-Spec Title',
      description: reviewBefore.description,
      criteria: reviewBefore.criteria,
      cwd: reviewBefore.cwd,
      teamRevisionId: reviewBefore.teamRevisionId,
      workflowRevisionId: reviewBefore.workflowRevisionId,
      context: reviewBefore.context,
      priority: 9,
      originSessionId: 'sess-origin-123',
    },
  }, 'user');
  assert.equal(metaEdited.status, 'review');
  assert.equal(metaEdited.statusChangedAt, reviewBefore.statusChangedAt);
  assert.equal(metaEdited.reworkInstructions, reviewBefore.reworkInstructions);
  assert.equal(metaEdited.reworkCount, 1);
  assert.deepEqual(metaEdited.roleSessions, { lead: 'sess-lead-1' });

  // accept_item succeeds despite non-spec metadata changes!
  const accepted = await service.operate('accept_item', {
    id: item.id,
    expectedRevision: metaEdited.revision,
    runId: reworkRunId,
  }, 'user');
  const acceptedItem = accepted.item ?? accepted;
  assert.equal(acceptedItem.status, 'done');

  // Spec edit (description change) resets done/review card back to 'backlog'
  const specEdited = await service.operate('save_item', {
    id: item.id,
    expectedRevision: acceptedItem.revision,
    item: {
      title: acceptedItem.title,
      description: 'Updated spec requirement',
      criteria: acceptedItem.criteria,
      cwd: acceptedItem.cwd,
      teamRevisionId: acceptedItem.teamRevisionId,
      workflowRevisionId: acceptedItem.workflowRevisionId,
      context: acceptedItem.context,
      priority: acceptedItem.priority,
    },
  }, 'user');
  assert.equal(specEdited.status, 'backlog');
});

test('M5-B2 (Corner 4A): board-extension configure preserves done status with allowDone and allows rework after spec-reset backlog card', async (t) => {
  const workDir = makeTempCwd(t);
  const h = makeBoardHarness(t, {
    cwd: workDir,
    roleRunner: async ({ prompt }) => ({ text: `Ran: ${String(prompt).slice(0, 60)}`, artifacts: [] }),
  });
  await h.service.operate('catalog', {}, 'user');

  const teamDraft = await h.service.operate('save_draft', { expectedRevision: 0, team: makeTeam() }, 'user');
  const teamRev = await h.service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wfDraft = await h.service.operate('save_workflow', { expectedRevision: 0, workflow: basicWorkflow() }, 'user');
  const wfRev = await h.service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  const card = h.addCard({
    id: 'ext-card-4a',
    title: 'External 4A Card',
    description: 'Initial ext task',
    status: 'todo',
  }, {
    teamRevisionId: teamRev.id,
    pipelineId: wfRev.id,
    criteria: 'Done cleanly',
    cwd: workDir,
  });

  // 1. Start and finish card -> done
  const started = await h.ext.handleAction({ extensionId: EXTENSION_ID, action: 'start', taskId: card.id, payload: {} });
  assert.equal(started, true);
  for (let i = 0; i < 60; i++) {
    const extState = h.host.integration.read(card.id);
    if (extState?.run?.reviewPending || h.host.tasks.get(card.id)?.status === 'done') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await h.ext.handleAction({ extensionId: EXTENSION_ID, action: 'accept', taskId: card.id, payload: {} });
  const doneItem = h.service.store.list('items').find((it) => it.externalTaskId === card.id);
  assert.equal(doneItem.status, 'done');

  // 2. Non-spec metadata configure on a done card keeps status='done' (allowDone: true)
  await h.ext.handleAction({
    extensionId: EXTENSION_ID,
    action: 'configure',
    taskId: card.id,
    payload: { policy: 'auto' },
  });
  const afterMetaCfg = h.service.store.list('items').find((it) => it.externalTaskId === card.id);
  assert.equal(afterMetaCfg.status, 'done');

  // 3. Spec-changing configure (criteria change) resets card to backlog while history.length > 0
  await h.ext.handleAction({
    extensionId: EXTENSION_ID,
    action: 'configure',
    taskId: card.id,
    payload: { criteria: 'Updated criteria requiring rework' },
  });
  const resetItem = h.service.store.list('items').find((it) => it.externalTaskId === card.id);
  assert.equal(resetItem.status, 'backlog');
  assert.ok((resetItem.history?.length ?? 0) > 0);

  // 4. Corner 4A: calling board-extension rework on that spec-reset backlog external card succeeds!
  const reworked = await h.ext.handleAction({
    extensionId: EXTENSION_ID,
    action: 'rework',
    taskId: card.id,
    payload: { instructions: 'Apply updated criteria now' },
  });
  assert.equal(reworked, true);
  const reworkedItem = h.service.store.list('items').find((it) => it.externalTaskId === card.id);
  assert.equal(reworkedItem.reworkInstructions, 'Apply updated criteria now');
  assert.equal(reworkedItem.reworkCount, 1);
  assert.ok(reworkedItem.history.length >= 2 || reworkedItem.activeRunId);
});
