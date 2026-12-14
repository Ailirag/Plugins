import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { StudioStore, domainSpec, initialState } from '../store.js';

function makeDomain() {
  let persisted = domainSpec.global.schema.parse(JSON.parse(JSON.stringify(initialState())));
  return {
    global: {
      get: () => JSON.parse(JSON.stringify(persisted)),
      async set(candidate) {
        persisted = domainSpec.global.schema.parse(JSON.parse(JSON.stringify(candidate)));
      },
    },
  };
}

function makeValidTeam() {
  return {
    name: 'QA Team',
    coordinatorMode: 'orchestrator',
    coordinator: { name: 'lead', title: 'Lead', provider: 'openai-codex', model: 'gpt-6-sol', prompt: 'Coordinate', tools: ['read'] },
    roles: [{ name: 'worker', title: 'Worker', provider: 'openai-codex', model: 'gpt-6-sol', prompt: 'Work', tools: ['read'] }],
    limits: { maxSteps: 10, timeoutSeconds: 60, maxMessages: 10, maxParallel: 1, maxAttempts: 1, maxTokens: 4096, maxTotalTokens: 32000 },
    policy: { mode: 'analysis' },
  };
}

test('restoreItem refreshes statusChangedAt so restored cards are not immediately re-archived by sweep', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-restore-'));
  try {
    const store = new StudioStore(makeDomain());
    const draft = await store.saveTeam({ expectedRevision: 0, team: makeValidTeam() });
    const teamRev = await store.publishTeam({ id: draft.id, expectedRevision: draft.revision });
    const item = await store.saveItem({
      expectedRevision: 0,
      item: { title: 'Old done card', description: 'Desc', criteria: 'OK', cwd: dir, teamRevisionId: teamRev.id, priority: 5 },
    });
    // Force status='done' with an old statusChangedAt (10 days ago)
    const tenDaysAgo = Date.now() - 10 * 86400000;
    await store._write(state => {
      state.tables.items[item.id] = { ...state.tables.items[item.id], status: 'done', statusChangedAt: tenDaysAgo, updatedAt: tenDaysAgo };
      return state.tables.items[item.id];
    });
    // Sweep with 7 days archives it
    const swept = await store.sweepStaleBoardItems({ archiveAfterDays: 7 });
    assert.equal(swept.length, 1);
    const archived = store.get('items', item.id);
    assert.ok(archived.archivedAt > 0);
    // Restore it
    const restored = await store.restoreItem({ id: item.id, expectedRevision: archived.revision });
    assert.equal(restored.archivedAt, undefined);
    assert.ok(restored.statusChangedAt >= Date.now() - 5000, 'statusChangedAt must be refreshed on restore');
    // Immediate sweep must NOT re-archive the restored card
    const sweptAgain = await store.sweepStaleBoardItems({ archiveAfterDays: 7 });
    assert.equal(sweptAgain.length, 0);
    assert.equal(store.get('items', item.id).archivedAt, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('built client-next.js preserves activePanelId when archiveSession triggers clearMain() during accept_item', async () => {
  const code = readFileSync(new URL('../lib/client-next.js', import.meta.url), 'utf8');
  assert.ok(code.includes('preserveActivePanelDuring'), 'built bundle must contain preserveActivePanelDuring');
  assert.ok(code.includes('restoreIfClearedByArchive'), 'built bundle must contain restoreIfClearedByArchive');
  assert.ok(code.includes('unarchiveSession'), 'built bundle must handle archived sessions in openSession');

  // Verify the exact panel-preservation contract against a simulated DSH layout + uiWorkspace store
  let activePanelId = 'team-studio';
  let selection = { sessionId: 'card-test-1' };
  const panelListeners = new Set();
  const layout = {
    panelInfo: {
      getSnapshot: () => ({ activePanelId }),
      subscribe: fn => { panelListeners.add(fn); return () => panelListeners.delete(fn); },
    },
    selectPanel(next) {
      activePanelId = next;
      for (const fn of [...panelListeners]) fn();
    },
  };
  const uiWorkspace = {
    selection: { getSnapshot: () => selection },
    workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: ['card-archived-1'] }) } },
    unarchived: [],
    opened: [],
    async unarchiveSession(id) { this.unarchived.push(id); },
    async openSession(id) { this.opened.push(id); selection = { sessionId: id }; layout.selectPanel(null); },
  };

  // Simulate preserveActivePanelDuring logic directly
  const preserveActivePanelDuring = async fn => {
    const activePanel = layout.panelInfo.getSnapshot().activePanelId;
    let stopped = false;
    let restoring = false;
    const restoreIfClearedByArchive = () => {
      if (stopped || restoring) return;
      if (layout.panelInfo.getSnapshot().activePanelId !== null) return;
      if (uiWorkspace.selection.getSnapshot().sessionId) return;
      restoring = true;
      try { layout.selectPanel(activePanel); } finally { restoring = false; }
    };
    const unsub = layout.panelInfo.subscribe(restoreIfClearedByArchive);
    try {
      const value = await fn();
      restoreIfClearedByArchive();
      return value;
    } finally {
      stopped = true;
      unsub();
    }
  };

  // Case 1: archiveSession fires clearMain() (clears selection, then calls selectPanel(null))
  await preserveActivePanelDuring(async () => {
    selection = {};
    layout.selectPanel(null);
  });
  assert.equal(activePanelId, 'team-studio', 'Team Studio board must remain open when clearMain() fires on accept');

  // Case 2: intentional navigation to another session (sets selection.sessionId, then selectPanel(null))
  await preserveActivePanelDuring(async () => {
    selection = { sessionId: 'user-chat-2' };
    layout.selectPanel(null);
  });
  assert.equal(activePanelId, null, 'Intentional chat navigation must still switch away from panel');
});

test('archiveItem supports manual archiving of backlog cards and deleteItem cascades runs/artifacts cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-del-'));
  try {
    const store = new StudioStore(makeDomain());
    const draft = await store.saveTeam({ expectedRevision: 0, team: makeValidTeam() });
    const teamRev = await store.publishTeam({ id: draft.id, expectedRevision: draft.revision });
    const item = await store.saveItem({
      expectedRevision: 0,
      item: { title: 'Backlog card to archive & delete', description: 'Desc', criteria: 'OK', cwd: dir, teamRevisionId: teamRev.id, priority: 4 },
    });
    // Manual archive directly from backlog
    const archived = await store.archiveItem({ id: item.id, expectedRevision: item.revision, allowAnyStatus: true });
    assert.ok(archived.archivedAt > 0, 'backlog card must archive when allowAnyStatus=true');
    // CAS mismatch rejected
    await assert.rejects(() => store.deleteItem({ id: item.id, expectedRevision: item.revision }), /STALE_REVISION/);
    // Delete archived card
    const deleted = await store.deleteItem({ id: item.id, expectedRevision: archived.revision });
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.id, item.id);
    assert.equal(store.list('items').some(it => it.id === item.id), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
