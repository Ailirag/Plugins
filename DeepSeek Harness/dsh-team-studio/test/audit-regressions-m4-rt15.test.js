import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  MAX_AGGREGATE_BYTES,
  boardLayoutSchema,
  jsonClone,
  runInputHash,
  validateTeamNext,
  validateWorkflow,
} from '../definitions.js';
import { captureContext } from '../contexts.js';
import { StudioStore, domainSpec, historyDomainSpec, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { createTaskBoard } from '../client-task-board.js';

const clone = value => JSON.parse(JSON.stringify(value));

function makeStorageDomains() {
  let singleState = initialState();
  const perRecordTables = new Map();

  const singleDomain = {
    name: domainSpec.name,
    layout: 'single',
    global: {
      get: () => structuredClone(singleState),
      set: async v => { singleState = structuredClone(v); },
    },
    close: async () => {},
  };

  const historyDomain = {
    name: historyDomainSpec.name,
    layout: 'per-record',
    table(name) {
      if (!perRecordTables.has(name)) perRecordTables.set(name, new Map());
      const tbl = perRecordTables.get(name);
      return {
        get: k => {
          const val = tbl.get(k);
          return val === undefined ? undefined : structuredClone(val);
        },
        entries: () => [...tbl.entries()].map(([k, v]) => [k, structuredClone(v)])[Symbol.iterator](),
        keys: () => [...tbl.keys()][Symbol.iterator](),
        get size() { return tbl.size; },
        put: async (k, v) => { tbl.set(k, structuredClone(v)); },
        delete: async k => tbl.delete(k),
      };
    },
    close: async () => {},
  };

  return {
    singleDomain,
    historyDomain,
    getSingleState: () => structuredClone(singleState),
    getHistorySnapshot: () => ({
      items: Object.fromEntries(perRecordTables.get('items') ?? []),
      runs: Object.fromEntries(perRecordTables.get('runs') ?? []),
      artifacts: Object.fromEntries(perRecordTables.get('artifacts') ?? []),
    }),
  };
}

function makeServiceContext(t, { cwd, storageDomains, onTurn } = {}) {
  const archivedSessions = new Set();
  const openedDomains = new Set();
  const sessionStore = new Map();
  const globalHooks = new Map();
  const projectionRegs = [];
  let seq = 0;

  const pushEvent = (agent, type, data) => {
    const ev = { type, data, ts: Date.now() };
    agent.session.events.push(ev);
    for (const reg of projectionRegs) {
      const prev = reg.states.get(agent.session.id) ?? reg.init();
      reg.states.set(agent.session.id, reg.apply(prev, ev));
    }
    agent.ctx.emit('session/event', { session: agent.session, event: ev });
  };

  const createMockAgent = (sessionId, agentCwd) => {
    const hooks = new Map();
    const agent = {
      id: sessionId,
      cwd: agentCwd ?? cwd,
      status: 'idle',
      model: { current: () => ({ provider: 'test', model: 'm1' }) },
      session: { id: sessionId, identity: { cwd: agentCwd ?? cwd }, events: [] },
      ctx: {
        on(name, fn) {
          if (!hooks.has(name)) hooks.set(name, new Set());
          hooks.get(name).add(fn);
          return () => hooks.get(name).delete(fn);
        },
        emit(name, payload) {
          for (const fn of [...(hooks.get(name) ?? [])]) fn(payload);
        },
      },
      cancel() { agent.status = 'idle'; agent.ctx.emit('agent/status', { agent, status: 'idle' }); },
      async dispose() { sessionStore.delete(sessionId); },
    };
    sessionStore.set(sessionId, agent);
    return agent;
  };

  const sessionController = {
    async create({ sessionId, cwd: createCwd }) {
      const agent = createMockAgent(sessionId, createCwd ?? cwd);
      for (const fn of globalHooks.get('agent/created') ?? []) await fn({ agent });
      return { sessionId };
    },
    async resolveAgent(sessionId) {
      const agent = sessionStore.get(sessionId);
      return agent ? { agent } : { error: { message: 'not found' } };
    },
    async rename() { return { seq: 1 }; },
    async prompt(req, signal) {
      signal?.throwIfAborted?.();
      const agent = sessionStore.get(req.sessionId);
      if (!agent) throw new Error(`Missing agent ${req.sessionId}`);
      void (async () => {
        agent.status = 'running';
        pushEvent(agent, 'turn/start', {});
        pushEvent(agent, 'request/header', { header: { config: { provider: 'test', model: 'm1' } } });
        agent.ctx.emit('agent/status', { agent, status: 'running' });
        try {
          const text = (req.content ?? []).map(b => b.text).join('\n');
          const out = onTurn ? await onTurn({ agent, text }) : { text: 'Completed turn.' };
          if (out?.text) pushEvent(agent, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: out.text }] } });
          pushEvent(agent, 'turn/end', { reason: { kind: 'completed' } });
        } finally {
          agent.status = 'idle';
          agent.ctx.emit('agent/status', { agent, status: 'idle' });
        }
      })();
      return { accepted: true };
    },
  };

  const ctx = {
    on(name, fn) {
      if (!globalHooks.has(name)) globalHooks.set(name, new Set());
      globalHooks.get(name).add(fn);
      return () => globalHooks.get(name).delete(fn);
    },
    get: name => {
      if (name === 'workspaceRegistry') {
        return {
          list: () => [{ id: 'ws-rt15', path: cwd, title: 'RT-15 Workspace', sessionIds: [], attachSession: async () => {} }],
          create: async p => ({ id: 'ws-rt15', path: p, attachSession: async () => {} }),
          archiveSession: async sid => {
            if (sid === 'card-fail-archive') throw new Error('Simulated archive error');
            archivedSessions.add(sid);
          },
        };
      }
      if (name === 'sessionController') return sessionController;
      return undefined;
    },
    storageDomain: {
      open: async spec => {
        openedDomains.add(spec.name);
        if (spec.name === historyDomainSpec.name) return storageDomains.historyDomain;
        return storageDomains.singleDomain;
      },
    },
    agentPresets: {
      list: async () => [{ id: 'standard', name: 'Standard', order: 0 }],
      composedPreset: () => undefined,
      register: async () => () => {},
    },
    agents: {
      get: id => sessionStore.get(id) ?? null,
      create: async o => ({ agent: createMockAgent(o.sessionId || `card-rt15-${++seq}`, o.meta?.cwd ?? cwd) }),
    },
    tools: {
      get: () => ({}),
      executable: () => true,
    },
    workingDirectory: {
      defaultDirectory: cwd,
      ensure: async () => cwd,
      set: async () => {},
    },
    llm: {
      listProviders: () => [{ id: 'test', name: 'Test' }],
      listModels: async () => [{ id: 'm1', name: 'M1' }],
      resolveModelInfo: async () => ({ reasoning: null }),
      resolveCallConfig: ({ provider, model, reasoningEffort }) => ({ provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }),
    },
    subagents: {
      create: async opts => createMockAgent(opts?.sessionId || `card-rt15-${++seq}`, opts?.cwd ?? cwd),
      prompt: async (agent, text) => {
        if (onTurn) return onTurn({ agent, text });
        return { text: `Completed: ${String(text).slice(0, 60)}` };
      },
      destroy: async () => {},
    },
    sessionProjections: {
      register: async ({ key, init, apply }) => {
        const reg = { key, init, apply, states: new Map() };
        projectionRegs.push(reg);
        return { stateOf: s => reg.states.get(s?.id) ?? init(), dispose: async () => {} };
      },
      stateOf: (session, key) => {
        const reg = projectionRegs.find(r => r.key === key);
        return reg ? (reg.states.get(session?.id) ?? reg.init()) : undefined;
      },
    },
    fs: {
      resolve: async p => path.resolve(p),
      processPath: p => p,
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  t.after(() => sessionStore.clear());
  return { ctx, archivedSessions, openedDomains };
}

function makeTeamPayload(name = 'RT-15 Team') {
  return validateTeamNext({
    name,
    coordinator: { name: 'lead', title: 'Lead', provider: 'test', model: 'm1', prompt: 'Coordinate.', tools: ['read'] },
    roles: [{ name: 'analyst', title: 'Analyst', provider: 'test', model: 'm1', prompt: 'Analyze.', tools: ['read'] }],
    limits: { maxSteps: 12, timeoutSeconds: 60, maxMessages: 12, maxParallel: 2, maxAttempts: 1, maxTokens: 4096, maxTotalTokens: 100000 },
    policy: { mode: 'analysis' },
  });
}

function makeWorkflowPayload(name = 'RT-15 Flow') {
  return validateWorkflow({
    name,
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'step1', type: 'role', label: 'Step 1', x: 100, y: 0, config: { role: 'analyst', prompt: 'Analyze', readOnly: true } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'step1', when: 'always' },
      { id: 'e2', source: 'step1', target: 'end', when: 'always' },
    ],
  });
}

test('RT-15a: 220+ items/runs split keeps operational bytes/entries bounded, moves history to per-record, and preserves 20k DTO jsonClone guard', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt15-scale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const domains = makeStorageDomains();
  const { ctx, openedDomains } = makeServiceContext(t, { cwd: dir, storageDomains: domains });
  const store = new StudioStore(domains.singleDomain);
  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();
  t.after(() => service.close());

  assert.equal(openedDomains.has('team_studio_history'), true);

  const teamDraft = await service.operate('save_draft', { expectedRevision: 0, team: makeTeamPayload() }, 'user');
  const teamRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wfDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: makeWorkflowPayload() }, 'user');
  const wfRev = await service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');
  const ctxManifest = await captureContext(ctx, { cwd: dir, context: { text: '', files: [] } });
  const nowTs = Date.now();

  const archivedIds = [];
  const activeIds = [];
  // Seed 220 items + runs + artifacts via _write (exceeds old 20k jsonClone wall!)
  await store._write(state => {
    for (let i = 1; i <= 220; i++) {
      const itemId = `item-scale-${i}`;
      const runId = `run-scale-${i}`;
      const artId = `art-scale-${i}`;
      const baseItem = {
        id: itemId,
        title: `Scale Card ${i}`,
        description: `Scale description ${i}`,
        criteria: 'All checks pass',
        cwd: dir,
        teamRevisionId: teamRev.id,
        workflowRevisionId: wfRev.id,
        status: i <= 150 ? 'done' : 'backlog',
        activeRunId: null,
        history: [runId],
        roleSessions: {},
        context: { text: '', files: [] },
        priority: 5,
        revision: 2,
        createdAt: nowTs,
        updatedAt: nowTs,
        statusChangedAt: nowTs,
      };
      const snap = { item: baseItem, team: teamRev.team, workflow: wfRev.workflow, contextManifest: ctxManifest };
      state.tables.items[itemId] = baseItem;
      state.tables.runs[runId] = {
        id: runId,
        itemId,
        revision: 3,
        status: 'succeeded',
        snapshot: snap,
        inputHash: runInputHash(snap),
        createdAt: nowTs,
        updatedAt: nowTs,
        nodes: {
          start: { status: 'succeeded', attempt: 1, attemptId: `s0-${i}`, inputHash: 'h0', output: {} },
          step1: { status: 'succeeded', attempt: 1, attemptId: `s1-${i}`, inputHash: 'h1', output: { result: `Done ${i}` } },
          end: { status: 'succeeded', attempt: 1, attemptId: `s2-${i}`, inputHash: 'h2', output: {} },
        },
        events: Array.from({ length: 8 }, (_, k) => ({ type: 'node_started', at: nowTs + k, detail: { k } })),
        executionSessions: [{ nodeId: 'step1', member: 'analyst', role: 'analyst', sessionId: `card-scale-${i}`, rootSessionId: `card-scale-${i}`, attemptId: `s1-${i}`, inputHash: 'h1', provider: 'test', model: 'm1', boundAt: nowTs }],
        deliveryReceipts: [],
        effectReceipts: [],
        result: { summary: `Result ${i}` },
      };
      state.tables.artifacts[artId] = {
        id: artId,
        runId,
        nodeId: 'step1',
        attemptId: `s1-${i}`,
        inputHash: 'h1',
        type: 'report',
        title: `Report ${i}`,
        content: `Artifact body ${i}`,
        contentHash: runInputHash(`Artifact body ${i}`),
        author: 'analyst',
        revision: 1,
        createdAt: nowTs,
        accepted: false,
      };
      if (i <= 150) archivedIds.push(itemId);
      else activeIds.push(itemId);
    }
    return state.tables.items['item-scale-1'];
  });

  // Bulk archive all 150 done items into team_studio_history
  const bulkRes = await service.operate('archive_done', {}, 'user');
  assert.equal(bulkRes.archivedCount, 150);

  // Also execute a 2nd run on the 70 active items? Let's verify telemetry & operational bounds right after archive_done:
  const telemetry = await service.operate('storage_telemetry', {}, 'user');
  assert.equal(telemetry.archivedItemCount, 150);
  assert.equal(telemetry.historyRunCount, 150);
  assert.equal(telemetry.historyArtifactCount, 150);
  assert.equal(telemetry.operationalItemCount, 70);
  assert.equal(telemetry.operationalRunCount, 70);
  assert.equal(telemetry.operationalArtifactCount, 70);
  assert.equal(telemetry.artifactCount, 220);
  assert.ok(telemetry.operationalBytes < 512 * 1024, `Expected operationalBytes < 512 KiB, got ${telemetry.operationalBytes}`);
  assert.ok(telemetry.operationalEntries < 20000, `Expected operationalEntries < 20000, got ${telemetry.operationalEntries}`);
  assert.equal(telemetry.maxOperationalBytes, MAX_AGGREGATE_BYTES);

  // Verify historyDomain physically stores all 150 archived items/runs/artifacts and operational excludes them
  const nextPersisted = domains.getSingleState();
  const histPersisted = domains.getHistorySnapshot();
  assert.equal(Object.keys(nextPersisted.tables.items).length, 70);
  assert.equal(Object.keys(histPersisted.items).length, 150);
  assert.equal(Object.keys(histPersisted.runs).length, 150);
  assert.equal(Object.keys(histPersisted.artifacts).length, 150);

  // Individual record jsonClone STILL enforces 20k entry limit, depth > 30, and cycle guards
  const overEntries = Array.from({ length: 10 }, () => Array.from({ length: 2001 }, (_, i) => i));
  assert.throws(() => jsonClone(overEntries), /JSON nesting\/entry limit exceeded/);
  let deep = {};
  let cursor = deep;
  for (let d = 0; d < 35; d++) { cursor.next = {}; cursor = cursor.next; }
  assert.throws(() => jsonClone(deep), /JSON nesting\/entry limit exceeded/);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => jsonClone(cyclic), /Cyclic JSON is not supported/);
});

test('RT-15b: Real @deepseek-ai/dsh-storage-domain + @deepseek-ai/dsh-storage-json opens and persists domainSpec and historyDomainSpec cleanly', async t => {
  const npmNodeModules = path.join(
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'npm',
    'node_modules',
    '@deepseek-ai',
    'dsh',
    'node_modules',
    '@deepseek-ai',
  );
  const domainPkgPath = path.join(npmNodeModules, 'dsh-storage-domain', 'lib', 'index.js');
  const jsonPkgPath = path.join(npmNodeModules, 'dsh-storage-json', 'lib', 'index.js');
  if (!existsSync(domainPkgPath) || !existsSync(jsonPkgPath)) {
    t.skip('Global @deepseek-ai/dsh storage packages not installed on this machine');
    return;
  }

  const { defineDomain, DomainFacility } = await import(pathToFileURL(domainPkgPath).href);
  const { JsonStorageBackend } = await import(pathToFileURL(jsonPkgPath).href);

  // Verify defineDomain validates both specs (UNIT_NAME_RE, layout, schemas)
  assert.doesNotThrow(() => defineDomain(domainSpec));
  assert.doesNotThrow(() => defineDomain(historyDomainSpec));

  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt15-dsh-real-'));
  t.after(() => rm(storageDir, { recursive: true, force: true }));

  const backend = new JsonStorageBackend(storageDir);
  const fakeCtx = {
    emit() {},
    logger: { warn() {}, error() {}, info() {} },
    storage: {
      backend: {
        get: name => (name === 'json' ? backend : null),
      },
    },
  };
  const facility = new DomainFacility(fakeCtx, { backend: 'json', routes: {} });
  t.after(() => facility.closeAll());

  const opDom = await facility.open(domainSpec);
  const histDom = await facility.open(historyDomainSpec);
  const store = new StudioStore(opDom, { historyDomain: histDom });

  const teamDraft = await store.saveTeam({ expectedRevision: 0, team: makeTeamPayload('Real DSH Team') });
  const teamRev = await store.publishTeam({ id: teamDraft.id, expectedRevision: teamDraft.revision });
  const item = await store.saveItem({
    expectedRevision: 0,
    item: { title: 'Real DSH Card', description: 'Persist per-record', criteria: 'OK', cwd: storageDir, teamRevisionId: teamRev.id },
  });
  await store.archiveItem({ id: item.id, expectedRevision: item.revision });

  // Reopen fresh facility from disk to prove durability of per-record files
  await facility.closeAll();
  const facility2 = new DomainFacility(fakeCtx, { backend: 'json', routes: {} });
  t.after(() => facility2.closeAll());
  const opDom2 = await facility2.open(domainSpec);
  const histDom2 = await facility2.open(historyDomainSpec);
  const store2 = new StudioStore(opDom2, { historyDomain: histDom2 });

  assert.equal(store2.table('items').get(item.id), undefined);
  assert.equal(store2.getItem(item.id)?.id, item.id);
  assert.equal(store2.listHistoryItems().length, 1);
});

test('RT-15c: Emergency terminal-write reserve blocks new creations/starts while allowing in-flight active runs to finish and cleanup to free headroom', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt15-reserve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const domains = makeStorageDomains();
  const { ctx } = makeServiceContext(t, { cwd: dir, storageDomains: domains });

  // Tight operational budget: 24 KiB max with 10 KiB reserve -> soft limit 14 KiB
  const store = new StudioStore(domains.singleDomain, {
    historyDomain: domains.historyDomain,
    maxOperationalBytes: 24 * 1024,
    maxOperationalEntries: 2000,
    reserveBytes: 10 * 1024,
    reserveEntries: 700,
  });

  const teamDraft = await store.saveTeam({ expectedRevision: 0, team: makeTeamPayload('Reserve Team') });
  const teamRev = await store.publishTeam({ id: teamDraft.id, expectedRevision: teamDraft.revision });
  const wfDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: makeWorkflowPayload('Reserve Flow') });
  const wfRev = await store.publishWorkflow({ id: wfDraft.id, expectedRevision: wfDraft.revision });
  const ctxManifest = await captureContext(ctx, { cwd: dir, context: { text: '', files: [] } });

  const itemA = await store.saveItem({
    expectedRevision: 0,
    item: { title: 'In-flight Active Card', description: 'Active', criteria: 'Done', cwd: dir, teamRevisionId: teamRev.id, workflowRevisionId: wfRev.id },
  });
  const snapA = { item: itemA, team: teamRev.team, workflow: wfRev.workflow, contextManifest: ctxManifest };
  const runA = await store.admitRun({
    itemId: itemA.id,
    expectedRevision: itemA.revision,
    inputHash: runInputHash(snapA),
    snapshot: snapA,
  });
  let runningA = await store.updateRun(runA.id, runA.revision, r => ({
    ...r,
    status: 'running',
    nodes: { ...r.nodes, start: { status: 'succeeded', attempt: 1, attemptId: 'a0', inputHash: 'h0', output: {} }, step1: { status: 'running', attempt: 1, attemptId: 'a1', inputHash: 'h1' } },
  }));

  // Create a second item while still under soft limit, then active run A writes artifacts into the reserve zone
  const itemB = await store.saveItem({
    expectedRevision: 0,
    item: { title: 'Queued Card B', description: 'Blocked by reserve', criteria: 'Done', cwd: dir, teamRevisionId: teamRev.id, workflowRevisionId: wfRev.id },
  });
  const fillerItem = await store.saveItem({
    expectedRevision: 0,
    item: { title: 'Filler Card', description: 'X'.repeat(6500), criteria: 'Done', cwd: dir, teamRevisionId: teamRev.id, workflowRevisionId: wfRev.id },
  });
  const reserveArt = await store.putArtifact({
    runId: runningA.id,
    nodeId: 'step1',
    attemptId: 'a1',
    inputHash: 'h1',
    type: 'report',
    title: 'Large Step Artifact',
    content: 'Y'.repeat(3000),
    author: 'analyst',
  });
  assert.ok(reserveArt.id);

  const telInReserve = store.storageTelemetry();
  assert.equal(telInReserve.inReserveZone, true, `Expected store to be in reserve zone: ${JSON.stringify(telInReserve)}`);

  // New creations & top-level admissions MUST be blocked inside reserve zone
  await assert.rejects(
    store.saveItem({ expectedRevision: 0, item: { title: 'Blocked New Card', description: 'No space', criteria: 'OK', cwd: dir, teamRevisionId: teamRev.id } }),
    /OPERATIONAL_CAPACITY_RESERVE_EXCEEDED/,
  );
  await assert.rejects(
    store.saveTeam({ expectedRevision: 0, team: makeTeamPayload('Blocked Team') }),
    /OPERATIONAL_CAPACITY_RESERVE_EXCEEDED/,
  );
  const snapB = { item: itemB, team: teamRev.team, workflow: wfRev.workflow, contextManifest: ctxManifest };
  await assert.rejects(
    store.admitRun({ itemId: itemB.id, expectedRevision: itemB.revision, inputHash: runInputHash(snapB), snapshot: snapB }),
    /OPERATIONAL_CAPACITY_RESERVE_EXCEEDED/,
  );

  // Active in-flight run STILL succeeds on updateRun, putArtifact, and finishRun using emergency reserve
  const art = await store.putArtifact({
    runId: runningA.id,
    nodeId: 'step1',
    attemptId: 'a1',
    inputHash: 'h1',
    type: 'result',
    title: 'Reserve Report',
    content: 'Terminal evidence written inside reserve',
    author: 'analyst',
  });
  assert.ok(art.id);

  runningA = await store.updateRun(runningA.id, runningA.revision, r => ({
    ...r,
    nodes: {
      ...r.nodes,
      step1: { status: 'succeeded', attempt: 1, attemptId: 'a1', inputHash: 'h1', output: { result: 'ok' } },
      end: { status: 'succeeded', attempt: 1, attemptId: 'a2', inputHash: 'h2', output: {} },
    },
  }));
  const finishedA = await store.finishRun(runningA.id, 'succeeded', { summary: 'Finished cleanly in reserve' });
  assert.equal(finishedA.status, 'succeeded');

  // Archiving the large filler item restores creation headroom
  await store.archiveItem({ id: fillerItem.id, expectedRevision: fillerItem.revision });
  const telAfter = store.storageTelemetry();
  assert.equal(telAfter.inReserveZone, false);

  const createdAfter = await store.saveItem({
    expectedRevision: 0,
    item: { title: 'Recovered Card', description: 'Allowed again', criteria: 'OK', cwd: dir, teamRevisionId: teamRev.id },
  });
  assert.ok(createdAfter.id);
});

test('RT-15d: Lazy history lookup, export/prune/clear, archived revisions, cascade delete + archiveItemSessions + service.close()', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt15-ops-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const domains = makeStorageDomains();
  let runNum = 0;
  const { ctx, archivedSessions } = makeServiceContext(t, {
    cwd: dir,
    storageDomains: domains,
    onTurn: async () => {
      runNum += 1;
      return { text: `Execution turn #${runNum}` };
    },
  });

  const store = new StudioStore(domains.singleDomain, { historyDomain: domains.historyDomain });
  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();

  const teamDraft = await service.operate('save_draft', { expectedRevision: 0, team: makeTeamPayload('Lifecycle Team') }, 'user');
  const teamRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wfDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: makeWorkflowPayload('Lifecycle Flow') }, 'user');
  const wfRev = await service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  // Create card with originSessionId, run twice (rework -> 1st run offloaded to history!), add artifact, then archive
  let card = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Multi-Run Card', description: 'Do work', criteria: 'Pass', cwd: dir, teamRevisionId: teamRev.id, workflowRevisionId: wfRev.id, originSessionId: 'user-origin-chat' },
  }, 'user');

  const waitSettled = async (runId) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const r = store.getRun(runId);
      if (r && ['succeeded', 'failed', 'cancelled'].includes(r.status)) return r;
      await new Promise(res => setTimeout(res, 15));
    }
    throw new Error(`Timed out waiting for ${runId}`);
  };

  const run1 = await service.operate('start_item', { id: card.id, expectedRevision: card.revision, idempotencyKey: 'rt15-r1' }, 'user');
  const fin1 = await waitSettled(run1.id);
  const sess1 = fin1.executionSessions[0].sessionId;

  // Put an artifact on run1 before rework? Let's test rework (which creates run2 and offloads run1 to history!)
  card = store.get('items', card.id);
  const run2 = await service.operate('rework_item', { id: card.id, expectedRevision: card.revision, instructions: 'Refine round 2' }, 'user');
  const fin2 = await waitSettled(run2.id);
  const sess2 = fin2.executionSessions[0].sessionId;

  // Operational runs has ONLY run2 (run1 offloaded to history)
  assert.equal(store.table('runs').get(run1.id), undefined);
  assert.equal(store.table('runs').get(run2.id)?.id, run2.id);
  assert.equal(store.getRun(run1.id)?.id, run1.id);

  // Lazy run_status works for offloaded run1
  const run1Status = await service.operate('run_status', { id: run1.id }, 'user');
  assert.equal(run1Status.run.id, run1.id);

  // Prune older run1 via prune_history (keeping latest 1)
  const exportedBefore = await service.operate('export_history', {}, 'user');
  assert.equal(exportedBefore.runs.some(r => r.id === run1.id), true);

  // Archive card, then verify default catalog excludes archived item & runs while includeArchived returns it
  card = store.get('items', card.id);
  await service.operate('archive_item', { id: card.id, expectedRevision: card.revision }, 'user');
  const defaultCat = await service.operate('catalog', {}, 'user');
  assert.equal(defaultCat.items.some(it => it.id === card.id), false);
  assert.equal(defaultCat.runs.some(r => r.itemId === card.id), false);
  assert.equal(defaultCat.archivedItemCount, 1);

  const archCat = await service.operate('catalog', { includeArchived: true }, 'user');
  assert.equal(archCat.archivedItems.some(it => it.id === card.id), true);

  // Archive team & workflow revisions -> excluded from triageTask selectable lists
  await service.operate('archive_team_revision', { id: teamRev.id, archived: true }, 'user');
  await service.operate('archive_workflow_revision', { id: wfRev.id, archived: true }, 'user');
  assert.equal(store.get('teamRevisions', teamRev.id).archived, true);
  assert.equal(store.get('workflowRevisions', wfRev.id).archived, true);
  const triageRes = await service.operate('triage_task', { title: 'Check selectable teams', task: 'Need a team' }, 'user');
  assert.equal((triageRes.candidates ?? []).some(c => c.teamRevisionId === teamRev.id), false);

  // Prune older historical run1 while keeping latest run2
  const pruned = await service.operate('prune_history', { keepLatestPerItem: 1 }, 'user');
  assert.equal(pruned.prunedRunIds.includes(run1.id), true);
  assert.equal(store.getRun(run1.id), undefined);
  assert.equal(store.getRun(run2.id)?.id, run2.id);

  // Delete archived item -> cascades across operational & history, archives card-* sessions, never touches originSessionId
  const latestCard = store.getItem(card.id);
  await service.operate('delete_item', { id: card.id, expectedRevision: latestCard.revision }, 'user');
  assert.equal(archivedSessions.has('user-origin-chat'), false);
  assert.equal(archivedSessions.has(sess2), true);
  assert.equal(store.getItem(card.id), undefined);
  assert.equal(store.getRun(run2.id), undefined);

  // Verify clear_archive purges remaining archived items & service.close() resolves cleanly
  const cleared = await service.operate('clear_archive', {}, 'user');
  assert.equal(cleared.cleared, true);
  assert.equal(service.engine.contexts.size, 0);
  assert.equal(service.progress.size, 0);
  assert.equal(service.waiters.size, 0);
  await assert.doesNotReject(() => service.close());
});

test('RT-15e: boardLayouts preserves hiddenColumns=[], supports up to 128 columns, rejects >128, and enforces expectedRevision CAS', async t => {
  const domains = makeStorageDomains();
  const store = new StudioStore(domains.singleDomain, { historyDomain: domains.historyDomain });

  // 1. >32 columns (64) accepted, 129 rejected
  const cols64 = ['backlog', 'ready', 'running', 'review', 'done', 'blocked', ...Array.from({ length: 58 }, (_, i) => `col:c${i}`)];
  const savedDef = await store.saveBoardLayout({ scope: 'default', layout: { hiddenColumns: ['blocked'] } });
  assert.equal(savedDef.revision, 1);

  const savedTeam = await store.saveBoardLayout({
    scope: 'team:t1',
    layout: { hiddenColumns: [], columnOrder: cols64 },
  });
  assert.deepEqual(savedTeam.hiddenColumns, []);
  assert.equal(savedTeam.columnOrder.length, 64);
  assert.equal(savedTeam.revision, 1);

  const cols129 = Array.from({ length: 129 }, (_, i) => `col:x${i}`);
  assert.throws(() => boardLayoutSchema.parse({ columnOrder: cols129 }), /128|Too big|at most/i);

  // 2. CAS rejects stale expectedRevision and succeeds with current revision
  await assert.rejects(
    store.saveBoardLayout({ scope: 'team:t1', expectedRevision: 99, layout: { hiddenColumns: ['done'] } }),
    /STALE_REVISION/,
  );
  const updatedTeam = await store.saveBoardLayout({
    scope: 'team:t1',
    expectedRevision: savedTeam.revision,
    layout: { hiddenColumns: [], columnOrder: cols64 },
  });
  assert.equal(updatedTeam.revision, 2);
  assert.deepEqual(updatedTeam.hiddenColumns, []);

  // 3. UI TaskBoard preserves hiddenColumns=[] when layoutScope !== 'default' and passes expectedRevision
  let stateHookIdx = 0;
  const states = [];
  const refs = [];
  let refIdx = 0;
  const React = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }),
    useRef: initial => {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useState: initial => {
      const idx = stateHookIdx++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
  };
  const TaskBoard = createTaskBoard({ React, h: React.createElement, t: k => k, status: s => s });
  const savedPayloads = [];
  const teamRev = { id: 't1-r1', draftId: 't1', revision: 1, team: { name: 'Team 1' } };
  const baseProps = {
    items: [{ id: 'i1', title: 'Hidden item', status: 'blocked', teamRevisionId: 't1-r1', history: [], revision: 1 }],
    runs: [],
    teamRevisions: [teamRev],
    workflowRevisions: [],
    actionsByItem: { i1: { move: { allowed: true, targets: ['backlog'] } } },
    boardLayouts: { default: { hiddenColumns: ['blocked'], revision: 1 }, 'team:t1': { hideEmpty: false, revision: 3 } },
    onSaveLayout: async payload => { savedPayloads.push(payload); },
  };
  const renderOnce = () => {
    stateHookIdx = 0;
    refIdx = 0;
    return TaskBoard(baseProps);
  };
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (pred(node)) return node;
    for (const child of node.children ?? []) {
      const found = findNode(child, pred);
      if (found) return found;
    }
    return null;
  };

  let tree = renderOnce();
  // Select team:t1 filter
  const teamSelect = findNode(tree, n => n.type === 'select' && n.props.className === 'task-board-team-filter');
  teamSelect.props.onChange({ target: { value: 't1-r1' } });
  tree = renderOnce();

  // Click "Show hidden" on team scope -> must emit hiddenColumns: [] and expectedRevision: 3
  const revealBtn = findNode(tree, n => n.props?.['data-hidden-cards'] === '1');
  assert.ok(revealBtn, 'Expected hidden card reveal button on team:t1');
  await revealBtn.props.onClick();
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].scope, 'team:t1');
  assert.deepEqual(savedPayloads[0].layout.hiddenColumns, []);
  assert.equal(savedPayloads[0].expectedRevision, 3);
});

test('RT-15f: subflow parent archival (archive_item, archive_done, active child) & cross-domain delete/clear_archive cascade cleanly', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt15-subflow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const domains = makeStorageDomains();
  const { ctx, archivedSessions } = makeServiceContext(t, {
    cwd: dir,
    storageDomains: domains,
    onTurn: async () => ({ text: 'Subflow turn completed' }),
  });

  const store = new StudioStore(domains.singleDomain, { historyDomain: domains.historyDomain });
  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();
  t.after(() => service.close());

  const teamDraft = await service.operate('save_draft', { expectedRevision: 0, team: makeTeamPayload('Subflow Team') }, 'user');
  const teamRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');

  const childWfDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: makeWorkflowPayload('Sub Child Flow') }, 'user');
  const childWfRev = await service.operate('publish_workflow', { id: childWfDraft.id, expectedRevision: childWfDraft.revision }, 'user');

  const parentWf = validateWorkflow({
    name: 'Sub Parent Flow',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'sub', type: 'subflow', label: 'Sub', x: 100, y: 0, config: { workflowRevisionId: childWfRev.id } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'sub', when: 'always' },
      { id: 'e2', source: 'sub', target: 'end', when: 'always' },
    ],
  });
  const parentWfDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: parentWf }, 'user');
  const parentWfRev = await service.operate('publish_workflow', { id: parentWfDraft.id, expectedRevision: parentWfDraft.revision }, 'user');

  const waitSettled = async (runId) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const r = store.getRun(runId);
      if (r && ['succeeded', 'failed', 'cancelled'].includes(r.status)) return r;
      await new Promise(res => setTimeout(res, 15));
    }
    throw new Error(`Timed out waiting for ${runId}`);
  };

  let parent = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Parent Subflow Card', description: 'Run subflow', criteria: 'OK', cwd: dir, teamRevisionId: teamRev.id, workflowRevisionId: parentWfRev.id, originSessionId: 'user-origin-sub' },
  }, 'user');
  const parentRun = await service.operate('start_item', { id: parent.id, expectedRevision: parent.revision, idempotencyKey: 'rt15f-p1' }, 'user');
  await waitSettled(parentRun.id);

  parent = store.get('items', parent.id);
  assert.equal(parent.status, 'review');

  const child = store.list('items').find(it => it.id !== parent.id && it.title.includes('[Подпроцесс]'));
  assert.ok(child, 'Expected spawned subflow child item');
  assert.equal(child.status, 'review');
  const childRun = store.getRun(child.history[0]);
  assert.equal(childRun.lineage?.parentRunId, parentRun.id);
  const childSess = childRun.executionSessions?.[0]?.sessionId;
  assert.ok(childSess);

  // Accept parent -> done, leaving child in review; archive_done MUST succeed without ZodError
  parent = await service.operate('accept_item', { id: parent.id, expectedRevision: parent.revision, runId: parentRun.id }, 'user');
  assert.equal(parent.status, 'done');

  const bulkArchived = await service.operate('archive_done', {}, 'user');
  assert.equal(bulkArchived.archivedCount, 1);
  assert.equal(bulkArchived.items[0].id, parent.id);
  assert.equal(store.table('items').get(parent.id), undefined);
  assert.equal(store.table('runs').get(parentRun.id), undefined);
  assert.equal(store.getItem(parent.id)?.archivedAt > 0, true);
  assert.equal(store.getRun(parentRun.id)?.id, parentRun.id);
  assert.equal(store.table('items').get(child.id)?.status, 'review');
  assert.equal(store.table('runs').get(childRun.id)?.id, childRun.id);

  // Restore parent, then verify direct archive_item(parent) also succeeds while child stays in review
  parent = await service.operate('restore_item', { id: parent.id, expectedRevision: store.getItem(parent.id).revision }, 'user');
  const archDirect = await service.operate('archive_item', { id: parent.id, expectedRevision: parent.revision }, 'user');
  assert.ok(archDirect.archivedAt);
  assert.equal(store.table('runs').get(parentRun.id), undefined);
  assert.equal(store.table('runs').get(childRun.id)?.id, childRun.id);

  // Even if child somehow has an active run with lineage referencing archived parentRun, archive_item succeeds,
  // delete_item(parent) rejects with ITEM_HAS_ACTIVE_CHILD_RUN while child is active, and cascades once settled.
  await store._write(state => {
    state.tables.items[child.id] = { ...state.tables.items[child.id], status: 'running', activeRunId: childRun.id };
    state.tables.runs[childRun.id] = { ...state.tables.runs[childRun.id], status: 'running' };
    return state.tables.items[child.id];
  });
  await assert.rejects(
    service.operate('delete_item', { id: parent.id, expectedRevision: archDirect.revision }, 'user'),
    /ITEM_HAS_ACTIVE_CHILD_RUN/,
  );

  // Re-test archive_item(parent) while child is actively running (restore parent first -> archive_item)
  parent = await service.operate('restore_item', { id: parent.id, expectedRevision: archDirect.revision }, 'user');
  const archWhileChildActive = await service.operate('archive_item', { id: parent.id, expectedRevision: parent.revision }, 'user');
  assert.ok(archWhileChildActive.archivedAt);
  assert.equal(store.table('runs').get(parentRun.id), undefined);
  assert.equal(store.table('runs').get(childRun.id)?.status, 'running');

  // Settle child back to terminal, then delete parent -> cascades across both domains
  await store._write(state => {
    state.tables.items[child.id] = { ...state.tables.items[child.id], status: 'review', activeRunId: null };
    state.tables.runs[childRun.id] = { ...state.tables.runs[childRun.id], status: 'succeeded' };
    return state.tables.items[child.id];
  });
  const delRes = await service.operate('delete_item', { id: parent.id, expectedRevision: archWhileChildActive.revision }, 'user');
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.removedRunCount, 2);
  assert.equal(store.getItem(parent.id), undefined);
  assert.equal(store.getRun(parentRun.id), undefined);
  assert.equal(store.getRun(childRun.id), undefined);
  assert.deepEqual(store.table('items').get(child.id).history, []);
  assert.equal(archivedSessions.has(childSess), true);
  assert.equal(archivedSessions.has('user-origin-sub'), false);

  // Also test two-stage clear_archive: parent archived + cleared while child operational, then child archived + cleared leaves 0 orphan runs
  let parent2 = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Parent 2', description: 'Run subflow 2', criteria: 'OK', cwd: dir, teamRevisionId: teamRev.id, workflowRevisionId: parentWfRev.id },
  }, 'user');
  const parentRun2 = await service.operate('start_item', { id: parent2.id, expectedRevision: parent2.revision, idempotencyKey: 'rt15f-p2' }, 'user');
  await waitSettled(parentRun2.id);
  parent2 = store.get('items', parent2.id);
  const child2 = store.list('items').find(it => it.id !== parent2.id && it.id !== child.id && it.title.includes('[Подпроцесс]'));
  assert.ok(child2);

  parent2 = await service.operate('accept_item', { id: parent2.id, expectedRevision: parent2.revision, runId: parentRun2.id }, 'user');
  await service.operate('archive_item', { id: parent2.id, expectedRevision: parent2.revision }, 'user');
  await service.operate('clear_archive', {}, 'user');
  assert.equal(store.getItem(parent2.id), undefined);
  assert.equal(store.getRun(parentRun2.id)?.id, parentRun2.id); // preserved while child2 operational

  await service.operate('archive_item', { id: child2.id, expectedRevision: store.get('items', child2.id).revision }, 'user');
  await service.operate('clear_archive', {}, 'user');
  assert.equal(store.getItem(child2.id), undefined);
  assert.equal(store.getRun(parentRun2.id), undefined);
  assert.equal(domains.getHistorySnapshot().runs[parentRun2.id], undefined);
});

test('RT-15g: externalTaskId cards are excluded from archive_done & sweepBoardArchive and board-extension handles rework & onTaskDeleted cleanly', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-rt15-ext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const domains = makeStorageDomains();
  let extTurn = 0;
  const { ctx } = makeServiceContext(t, {
    cwd: dir,
    storageDomains: domains,
    onTurn: async () => {
      extTurn += 1;
      return { text: `External turn #${extTurn}` };
    },
  });

  const store = new StudioStore(domains.singleDomain, { historyDomain: domains.historyDomain });
  const service = await new StudioService(ctx, { store, sessionFirst: true }).initialize();
  t.after(() => service.close());

  const teamDraft = await service.operate('save_draft', { expectedRevision: 0, team: makeTeamPayload('Ext Board Team') }, 'user');
  const teamRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wfDraft = await service.operate('save_workflow', { expectedRevision: 0, workflow: makeWorkflowPayload('Ext Flow') }, 'user');
  const wfRev = await service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();
  const deletedListeners = new Set();
  const host = {
    tasks: {
      list: () => [...tasks.values()].map(it => structuredClone(it)),
      get: id => (tasks.has(id) ? structuredClone(tasks.get(id)) : undefined),
      async setStatus(id, st) {
        const cur = tasks.get(id);
        if (!cur) return;
        const prev = cur.status;
        cur.status = st;
        cur.updatedAt = Date.now();
        if (prev !== st) for (const cb of statusListeners) cb({ taskId: id, from: prev, to: st });
      },
    },
    integration: {
      read: id => structuredClone(integrations.get(id) ?? {}),
      write: (id, payload) => {
        const cp = structuredClone(payload);
        integrations.set(id, cp);
        if (tasks.has(id)) tasks.get(id).integrations = { [EXTENSION_ID]: cp };
        return cp;
      },
    },
    events: {
      onStatusChanged: cb => { statusListeners.add(cb); return () => statusListeners.delete(cb); },
      onExecutionSettled: cb => { settledListeners.add(cb); return () => settledListeners.delete(cb); },
      onTaskDeleted: cb => { deletedListeners.add(cb); return () => deletedListeners.delete(cb); },
    },
    publish() {},
  };
  const taskBoard = {
    async apply(_reqId, action) {
      if (action.kind === 'record-external-outcome') {
        const cur = tasks.get(action.taskId);
        if (cur) {
          const prev = cur.status;
          const next = action.result === 'succeeded' ? 'done' : 'failed';
          cur.status = next;
          if (prev !== next) for (const cb of statusListeners) cb({ taskId: cur.id, from: prev, to: next });
          for (const cb of settledListeners) cb({ taskId: cur.id, status: next });
        }
      }
      return { tasks: [...tasks.values()] };
    },
  };

  const ext = createBoardExtension({ ctx, service, taskBoard });
  await ext.start(host);
  t.after(() => ext.stop());

  const waitUntil = async (pred, msg) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise(r => setTimeout(r, 15));
    }
    throw new Error(`Timed out: ${msg}`);
  };

  const addExternalCard = (id, title) => {
    tasks.set(id, { id, workspaceId: 'ws-rt15', title, description: 'External card', status: 'todo', createdAt: Date.now(), updatedAt: Date.now() });
    integrations.set(id, { teamRevisionId: teamRev.id, pipelineId: wfRev.id, cwd: dir, policy: 'auto', autoStartOnTodo: false });
  };

  addExternalCard('ext-card-1', 'External Done Card');
  await ext.handleAction({ action: 'start', taskId: 'ext-card-1', payload: {} });
  await waitUntil(() => tasks.get('ext-card-1')?.status === 'done' && store.table('items').get('ext-ext-card-1')?.status === 'done', 'ext-card-1 done');

  // Also create a regular Studio card in done state, backdate both, and enable archiveAfterDays: 7
  const studioCard = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Studio Done Card', description: 'Normal', criteria: 'OK', cwd: dir, teamRevisionId: teamRev.id, workflowRevisionId: wfRev.id },
  }, 'user');
  const oldTs = Date.now() - 30 * 86400000;
  await store._write(state => {
    state.tables.items[studioCard.id] = { ...state.tables.items[studioCard.id], status: 'done', statusChangedAt: oldTs, updatedAt: oldTs };
    state.tables.items['ext-ext-card-1'] = { ...state.tables.items['ext-ext-card-1'], statusChangedAt: oldTs, updatedAt: oldTs };
    return state.tables.items[studioCard.id];
  });
  await service.operate('save_board_settings', { settings: { archiveAfterDays: 7 } }, 'user');

  // 1. archive_sweep skips externalTaskId while archiving regular studioCard
  const swept = await service.operate('archive_sweep', {}, 'user');
  assert.equal(swept.length, 1);
  assert.equal(swept[0].id, studioCard.id);
  assert.equal(store.table('items').get('ext-ext-card-1')?.status, 'done');

  // 2. archive_done also skips externalTaskId
  const studioCard2 = await service.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Studio Done 2', description: 'Normal', criteria: 'OK', cwd: dir, teamRevisionId: teamRev.id, workflowRevisionId: wfRev.id },
  }, 'user');
  await store._write(state => {
    state.tables.items[studioCard2.id] = { ...state.tables.items[studioCard2.id], status: 'done' };
    return state.tables.items[studioCard2.id];
  });
  const doneBulk = await service.operate('archive_done', {}, 'user');
  assert.equal(doneBulk.archivedCount, 1);
  assert.equal(doneBulk.items[0].id, studioCard2.id);
  assert.equal(store.table('items').get('ext-ext-card-1')?.status, 'done');
  assert.equal(store.listHistoryItems().some(it => it.externalTaskId === 'ext-card-1'), false);

  // 3. Subsequent external rework & start succeed without ITEM_ARCHIVED
  const reworkOk = await ext.handleAction({ action: 'rework', taskId: 'ext-card-1', payload: { instructions: 'Refine external card' } });
  assert.equal(reworkOk, true);
  await waitUntil(() => store.table('items').get('ext-ext-card-1')?.history?.length === 2 && store.table('items').get('ext-ext-card-1')?.status === 'done', 'ext-card-1 rework done');

  // 4. onTaskDeleted cleanly deletes external backing item & runs
  tasks.delete('ext-card-1');
  for (const cb of deletedListeners) await cb({ taskId: 'ext-card-1' });
  assert.equal(store.getItem('ext-ext-card-1'), undefined);
  assert.equal(store.listHistoryRuns().some(r => r.itemId === 'ext-ext-card-1'), false);

  // 5. Defense-in-depth: if an external backing item was directly archived via archive_item,
  //    rework auto-restores it and onTaskDeleted deletes it from history without leaking.
  addExternalCard('ext-card-2', 'Manually Archived Ext Card');
  await ext.handleAction({ action: 'start', taskId: 'ext-card-2', payload: {} });
  await waitUntil(() => store.table('items').get('ext-ext-card-2')?.status === 'done', 'ext-card-2 done');
  const ext2 = store.table('items').get('ext-ext-card-2');
  await service.operate('archive_item', { id: ext2.id, expectedRevision: ext2.revision }, 'user');
  assert.equal(store.getItem('ext-ext-card-2')?.archivedAt > 0, true);

  const reworkRestored = await ext.handleAction({ action: 'rework', taskId: 'ext-card-2', payload: { instructions: 'Reopen archived ext card' } });
  assert.equal(reworkRestored, true);
  await waitUntil(() => store.table('items').get('ext-ext-card-2')?.status === 'done', 'ext-card-2 restored rework done');

  const ext2After = store.table('items').get('ext-ext-card-2');
  await service.operate('archive_item', { id: ext2After.id, expectedRevision: ext2After.revision }, 'user');
  tasks.delete('ext-card-2');
  for (const cb of deletedListeners) await cb({ taskId: 'ext-card-2' });
  assert.equal(store.getItem('ext-ext-card-2'), undefined);
  assert.equal(store.listHistoryItems().some(it => it.externalTaskId === 'ext-card-2'), false);
  assert.equal(store.listHistoryRuns().some(r => r.itemId === 'ext-ext-card-2'), false);
});
