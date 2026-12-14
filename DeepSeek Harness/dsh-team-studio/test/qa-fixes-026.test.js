import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  validateWorkflow,
  validateItem,
  hasActiveCwdWriteConflict,
  runInputHash,
  validateTeamNext,
} from '../definitions.js';
import { WorkflowEngine } from '../engine.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService, basicWorkflow } from '../studio-service.js';
import * as projections from '../studio-view-model.js';
import { createTeamEditor, teamEditorText } from '../client-team-editor.js';
import { createPipelineEditor, pipelineEditorText } from '../client-pipeline-editor.js';
import { createTaskBoard, boardText } from '../client-task-board.js';
import { createBoardSeats, boardSeatsText } from '../client-board-seats.js';
import { drawerText } from '../client-detail-drawer.js';
import { planReviewText } from '../client-plan-review.js';
import { BUILTIN_PIPELINES, compileStagesToWorkflow, localizedPipelineDescription, localizedPipelineName, localizedStagePrompt, localizedStageTitle } from '../pipeline-recipes.js';
import { apply as applyPlugin } from '../index-next.js';

const clientNextSource = readFileSync(new URL('../client-next.js', import.meta.url), 'utf8');
const builtClientSource = readFileSync(new URL('../lib/client-next.js', import.meta.url), 'utf8');

const allNodes = (node) => (!node || typeof node !== 'object' ? [] : [node, ...(node.children ?? []).flat(Infinity).flatMap(allNodes)]);

function createHookedReact(extra = {}) {
  const states = [];
  let cursor = 0;
  let instanceId = 0;
  return {
    react: {
      Fragment: 'fragment',
      useId: () => `fix-id-${++instanceId}`,
      useState(initial) {
        const index = cursor++;
        if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
        return [states[index], (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next; }];
      },
      useEffect() {},
      useRef(initial) {
        const index = cursor++;
        if (!(index in states)) states[index] = { current: initial };
        return states[index];
      },
      useSyncExternalStore(_sub, getSnap) {
        return getSnap();
      },
      ...extra,
    },
    resetCursor() {
      cursor = 0;
    },
  };
}

function makeMemoryDomain() {
  const tables = new Map();
  return {
    table(name) {
      if (!tables.has(name)) tables.set(name, new Map());
      const map = tables.get(name);
      return {
        get: (id) => (map.has(id) ? structuredClone(map.get(id)) : undefined),
        list: () => [...map.values()].map((v) => structuredClone(v)),
        values: () => [...map.values()].map((v) => structuredClone(v)),
        entries: () => [...map.entries()].map(([k, v]) => [k, structuredClone(v)]),
        keys: () => map.keys(),
        get size() { return map.size; },
        put: async (id, value) => { map.set(id, structuredClone(value)); },
        set: async (id, value) => { map.set(id, structuredClone(value)); },
        delete: async (id) => map.delete(id),
      };
    },
    global: {
      _v: initialState(),
      get() { return structuredClone(this._v); },
      async set(v) { this._v = structuredClone(v); },
    },
    async close() {},
  };
}

function makeBaseCtx(defaultDirectory) {
  return {
    on: () => () => {},
    get: () => undefined,
    agentPresets: { composedPreset: () => undefined, register: async () => () => {} },
    workingDirectory: { defaultDirectory },
    llm: { listProviders: () => [] },
    logger: { error() {}, warn() {} },
    sessionProjections: { register: async () => () => {}, stateOf: () => undefined },
  };
}

test('ISSUE-001: validateWorkflow rejects approval with incomplete pass/fail branches and WorkflowEngine.recover quarantines corrupt runs', async (t) => {
  // Branched approval missing fail edge is rejected at save/validate time
  assert.throws(() => validateWorkflow({
    name: 'Broken approval',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'gate', type: 'approval', label: 'Gate', x: 100, y: 0, config: { prompt: 'Approve?' } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'gate', when: 'always' },
      { id: 'e2', source: 'gate', target: 'end', when: 'pass' },
    ],
  }), /must define both pass and fail paths/i);

  // Valid approval with pass and fail branches succeeds
  const validFlow = validateWorkflow({
    name: 'Valid approval',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'gate', type: 'approval', label: 'Gate', x: 100, y: 0, config: { prompt: 'Approve?' } },
      { id: 'ok', type: 'end', label: 'OK', x: 200, y: 0, config: { verdict: 'succeeded' } },
      { id: 'no', type: 'end', label: 'Rejected', x: 200, y: 100, config: { verdict: 'failed' } },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'gate', when: 'always' },
      { id: 'e2', source: 'gate', target: 'ok', when: 'pass' },
      { id: 'e3', source: 'gate', target: 'no', when: 'fail' },
    ],
  });
  assert.equal(validFlow.name, 'Valid approval');

  // Corrupt active run in persisted state (simulating legacy run saved prior to approval validation) is quarantined on recover() without throwing
  let persisted = initialState();
  const storage = { global: { get: () => structuredClone(persisted), set: async (v) => { persisted = structuredClone(v); } } };
  const store = new StudioStore(storage);
  const team = validateTeamNext({
    name: 'Recovery test',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: [] },
    roles: [{ name: 'worker', provider: 'p', model: 'm', prompt: 'Work', tools: [] }],
    policy: { mode: 'analysis' },
    limits: { maxTotalTokens: 4096 },
  });
  const td = await store.saveTeam({ expectedRevision: 0, team });
  const tr = await store.publishTeam({ id: td.id, expectedRevision: td.revision });
  const item = await store.saveItem({
    expectedRevision: 0,
    item: { title: 'Corrupt run task', description: 'D', criteria: 'C', cwd: process.cwd(), teamRevisionId: tr.id, context: { text: '', files: [] } },
  });
  const snapshot = { item, team: tr.team, workflow: validFlow };
  const badRun = await store.admitRun({ itemId: item.id, expectedRevision: item.revision, snapshot, inputHash: runInputHash(snapshot) });
  // Mutate persisted snapshot directly to simulate a legacy persisted corrupt run (3 reachable nodes with pass-only approval)
  const targetTable = persisted.tables?.runs ? persisted.tables.runs : persisted;
  targetTable[badRun.id].snapshot.workflow.nodes = targetTable[badRun.id].snapshot.workflow.nodes.filter((n) => n.id !== 'no');
  delete targetTable[badRun.id].nodes.no;
  targetTable[badRun.id].snapshot.workflow.edges = [
    { id: 'e1', source: 'start', target: 'gate', when: 'always' },
    { id: 'e2', source: 'gate', target: 'ok', when: 'pass' },
  ];
  const reopenedStorage = { global: { get: () => structuredClone(persisted), set: async (v) => { persisted = structuredClone(v); } } };
  const reloadedStore = new StudioStore(reopenedStorage);

  const svc = await new StudioService(makeBaseCtx(process.cwd()), { store: reloadedStore, legacyAnalysisForTests: true }).initialize();
  t.after(() => svc.close());
  const quarantined = reloadedStore.get('runs', badRun.id);
  assert.equal(quarantined.status, 'failed');
  assert.match(quarantined.error, /CORRUPTED_WORKFLOW_RECOVERED|must define both pass and fail/i);
  assert.equal(reloadedStore.get('items', item.id).activeRunId, null);
});

test('ISSUE-002 & STATIC-07: /team-studio/api returns structured Zod issues, client humanError formats them concisely, and readCardArtifact prefers authoritative cardId cwd', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-qa-026-'));
  const cardDir = path.join(tmpDir, 'card-repo');
  const wrongDir = path.join(tmpDir, 'wrong-repo');
  await fs.mkdir(path.join(cardDir, '.dsh', 'cards', 'card-1'), { recursive: true });
  await fs.mkdir(path.join(wrongDir, '.dsh', 'cards', 'card-1'), { recursive: true });
  await fs.writeFile(path.join(cardDir, '.dsh', 'cards', 'card-1', 'report.md'), 'AUTHORITATIVE_CARD_REPORT', 'utf8');
  await fs.writeFile(path.join(wrongDir, '.dsh', 'cards', 'card-1', 'report.md'), 'WRONG_CWD_REPORT', 'utf8');
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const routes = [];
  const effects = [];
  const fakeBoardTask = {
    id: 'card-1',
    title: 'Card 1',
    description: 'Desc',
    workspaceId: 'ws-1',
    integrations: { 'team-studio': { cwd: cardDir } },
  };
  const fakeCtx = {
    ...makeBaseCtx(tmpDir),
    storageDomain: { open: async () => makeMemoryDomain() },
    agents: {},
    tools: { register: () => () => {} },
    systemPrompt: {},
    subagents: {},
    fs: {},
    connection: { browserPeer: 'browser', admit: () => ({ peer: 'browser' }) },
    provide() {},
    get(name) {
      if (name === 'taskBoard') return { snapshot: () => ({ tasks: [fakeBoardTask] }), getTask: (id) => (id === 'card-1' ? fakeBoardTask : null), update: async () => {}, subscribe: () => () => {} };
      return undefined;
    },
    webServer: {
      register(entry) { routes.push(entry); return () => {}; },
    },
    effect(fn) { effects.push(fn); },
  };

  await applyPlugin(fakeCtx);
  t.after(async () => {
    for (const eff of effects) {
      const cleanup = typeof eff === 'function' ? eff() : null;
      if (typeof cleanup === 'function') await cleanup();
    }
  });

  const apiRoute = routes.find((r) => r.path === '/team-studio/api');
  assert.ok(apiRoute);

  async function invokeApi(payload) {
    const body = JSON.stringify(payload);
    let statusCode = 0;
    let rawOut = '';
    const req = {
      method: 'POST',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]: async function* () { yield Buffer.from(body, 'utf8'); },
    };
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { rawOut += String(chunk ?? ''); },
    };
    await apiRoute.handler(req, res);
    return { statusCode, body: JSON.parse(rawOut) };
  }

  // STATIC-07: card_artifact_read reads from authoritative cardId cwd even when caller supplies mismatched input.cwd
  const artRes = await invokeApi({ action: 'card_artifact_read', input: { cardId: 'card-1', cwd: wrongDir, relativePath: '.dsh/cards/card-1/report.md' } });
  assert.equal(artRes.statusCode, 200);
  assert.equal(artRes.body.ok, true);
  assert.equal(artRes.body.value.content, 'AUTHORITATIVE_CARD_REPORT');

  // ISSUE-002: Zod validation failure returns clean summary + code: VALIDATION_ERROR + issues[] (not raw 40-line JSON array)
  const valRes = await invokeApi({ action: 'save_item', input: { expectedRevision: 0, item: { title: '', description: '', criteria: '', cwd: tmpDir, context: { text: '', files: [] } } } });
  assert.equal(valRes.statusCode, 400);
  assert.equal(valRes.body.ok, false);
  assert.equal(valRes.body.code, 'VALIDATION_ERROR');
  assert.ok(Array.isArray(valRes.body.issues) && valRes.body.issues.length >= 2);
  assert.ok(!valRes.body.error.trim().startsWith('['), 'API error summary must not dump raw JSON array');

  // Client humanError formats both { issues } and raw JSON array errors concisely
  const ctxVm = {
    t: (k) => ({ validationFailedPrefix: 'Please check fields:', validationField_title: 'Name', validationField_criteria: 'Criteria' }[k] ?? k),
  };
  vm.createContext(ctxVm);
  const startFn = clientNextSource.indexOf('      function formatValidationIssues(');
  const endFn = clientNextSource.indexOf('      function StorageUnavailable(');
  vm.runInContext(`${clientNextSource.slice(startFn, endFn)}\nthis.humanError = humanError;`, ctxVm);

  const formattedFromIssues = ctxVm.humanError({ issues: valRes.body.issues, message: valRes.body.error });
  assert.match(formattedFromIssues, /Please check fields:/);
  assert.match(formattedFromIssues, /• Name:/);
  assert.doesNotMatch(formattedFromIssues, /"code":/);

  const formattedFromRawJson = ctxVm.humanError(new Error(JSON.stringify([{ code: 'too_small', path: ['title'], message: 'Required' }])));
  assert.match(formattedFromRawJson, /Please check fields:\n• Name: Required/);
});

test('ISSUE-004, 011, 014, 019, 021, 025: RunViewer gates Adopt strictly on hasChatTurn, renders recovery controls, formats result, deduplicates details, and disables terminal messages composer', () => {
  const hooked = createHookedReact();
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const calls = [];
  const context = {
    React: hooked.react,
    h,
    ...projections,
    t: (k) => k,
    status: (v) => v,
    bounded: (v) => (typeof v === 'string' ? v : JSON.stringify(v)),
    pretty: JSON.stringify,
    ACTIVE: ['running', 'waiting_input', 'paused', 'recovery_required'],
    window: { confirm: () => true },
    call: async (action, input) => { calls.push({ action, input }); },
    button: (label, onClick, options = {}) => h('button', { onClick, ...options }, label),
    field: (label, value, onChange) => h('input', { label, value, onChange }),
    area: (label, value, onChange) => h('textarea', { label, value, onChange }),
    choose: () => null,
    buildClientMergePrompt: () => '',
    copyTextToClipboard: async () => true,
    PlanReview: () => null,
  };
  vm.createContext(context);
  vm.runInContext(`${clientNextSource.slice(clientNextSource.indexOf('      function RunViewer('), clientNextSource.indexOf('      function Assistant('))}\nthis.RunViewer = RunViewer;`, context);

  // 1. Interrupted failed run with sessionId but hasChatTurn: false MUST NOT render Adopt button (ISSUE-004), nor Rework (ISSUE-021), nor live messages composer (ISSUE-025), nor duplicate technicalDetails (ISSUE-019)
  const failedRun = {
    id: 'run-fail-1',
    revision: 3,
    status: 'failed',
    inputHash: 'hash-1',
    result: { summary: 'Line 1\nLine 2', pass: true },
    snapshot: { item: { title: 'T1', description: 'D1', criteria: 'C1', cwd: 'C:/repo', teamRevisionId: 'team-1' }, team: { name: 'Team 1' }, workflow: { nodes: [] } },
    nodes: {},
    events: [],
  };
  const item1 = { id: 'it-1', revision: 1, status: 'blocked', roleSessions: { primary: 'sess-123' } };
  const props1 = {
    record: failedRun,
    artifacts: [],
    messages: [],
    executions: [],
    pendingCommands: [],
    actions: { pause: { allowed: false }, resume: { allowed: false }, stop: { allowed: false }, reconcile: { allowed: false }, decisions: [] },
    busy: false,
    work: (fn) => fn(),
    refresh: async () => {},
    onClose() {},
    item: item1,
    itemActions: {
      accept: { allowed: false },
      rework: { allowed: true },
      continueStage: { allowed: true, interruptedNodeId: 'work', interruptedLabel: 'Execute', hasChatTurn: false, sessionId: 'sess-123' },
    },
  };
  hooked.resetCursor();
  let tree = context.RunViewer(props1);
  let nodes = allNodes(tree);

  // ISSUE-004: Adopt hidden when hasChatTurn: false, Retry shown
  assert.equal(nodes.some((n) => n.props?.['data-run-continue-adopt']), false);
  assert.equal(nodes.some((n) => n.props?.['data-run-continue-retry']), true);
  // ISSUE-014: result renders multiline readable summary + collapsed raw JSON details
  assert.ok(nodes.some((n) => n.children?.includes('Line 1\nLine 2')));
  assert.ok(nodes.some((n) => n.type === 'summary' && n.children?.includes('rawJsonLabel')));
  // ISSUE-019: only ONE technicalDetails summary exists
  const techSummaries = nodes.filter((n) => n.type === 'summary' && n.children?.includes('technicalDetails'));
  assert.equal(techSummaries.length, 1);
  // ISSUE-021: Acceptance or rework box is NOT shown on failed run
  assert.equal(nodes.some((n) => n.props?.['data-review-actions']), false);

  // ISSUE-025: Terminal Messages tab shows terminal hint instead of active Send button
  const msgTab = nodes.find((n) => n.type === 'button' && n.children?.includes('messages'));
  msgTab.props.onClick();
  hooked.resetCursor();
  tree = context.RunViewer(props1);
  nodes = allNodes(tree);
  assert.ok(nodes.some((n) => n.props?.['data-messages-terminal-hint'] === 'true'));
  assert.equal(nodes.some((n) => n.type === 'button' && n.children?.includes('send')), false);

  // 2. Now test hasChatTurn: true -> Adopt IS shown
  props1.itemActions.continueStage.hasChatTurn = true;
  hooked.resetCursor();
  tree = context.RunViewer(props1);
  nodes = allNodes(tree);
  assert.equal(nodes.some((n) => n.props?.['data-run-continue-adopt']), true);

  // 3. ISSUE-011: recovery_required WITHOUT UNCERTAIN_EFFECT exposes recovery gate & reconcile controls & maps item running -> blocked
  const recRun = {
    ...failedRun,
    id: 'run-rec-2',
    status: 'recovery_required',
    error: 'Host restarted mid-run',
  };
  const props2 = {
    ...props1,
    record: recRun,
    item: { id: 'it-2', revision: 1, status: 'running' },
    actions: { pause: { allowed: false }, resume: { allowed: true }, stop: { allowed: true }, reconcile: { allowed: true }, decisions: [] },
    itemActions: { accept: { allowed: false }, rework: { allowed: false } },
  };
  hooked.resetCursor();
  tree = context.RunViewer(props2);
  nodes = allNodes(tree);
  assert.ok(nodes.some((n) => n.props?.['data-recovery-gate'] === 'run-rec-2'));
  assert.ok(nodes.some((n) => n.props?.['data-recovery-controls'] === 'run-rec-2'));
  assert.ok(nodes.some((n) => n.children?.includes('reconcileAction')));
  assert.ok(nodes.some((n) => n.children?.includes('cardStageBadgePrefix blocked')));
});

test('ISSUE-006, 013, 016, 020: TaskBoard empty/archive states, priority label, CWD_WRITE_CONFLICT hint, and idle recovery_required write lock check', () => {
  const hooked = createHookedReact();
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const archiveChanges = [];
  const TaskBoard = createTaskBoard({
    React: hooked.react,
    h,
    t: (k) => k,
    status: (s) => `status:${s}`,
    humanError: (e) => String(e?.message ?? e),
  });

  // Empty active board shows boardNoTasksYet
  hooked.resetCursor();
  let tree = TaskBoard({
    items: [],
    runs: [],
    teamRevisions: [],
    workflowRevisions: [],
    actionsByItem: {},
    busy: false,
    onArchiveChange: (v) => archiveChanges.push(v),
    onMove() {}, onEdit() {}, onStart() {}, onInspect() {}, onAccept() {},
  });
  let nodes = allNodes(tree);
  assert.ok(nodes.some((n) => n.children?.includes(boardText.en.boardNoTasksYet)));

  // Item with CWD_WRITE_CONFLICT renders visible hint, concise priority badge, and toggling archive hides empty backlog
  const conflictItem = {
    id: 'item-c',
    revision: 1,
    title: 'Blocked write task',
    description: 'D',
    criteria: 'C',
    cwd: 'C:/repo',
    status: 'ready',
    priority: 5,
    history: [],
    context: { text: '', files: [] },
  };
  const archivedItem = {
    id: 'item-arch',
    revision: 1,
    title: 'Archived task',
    description: 'D',
    criteria: 'C',
    cwd: 'C:/repo',
    status: 'done',
    archivedAt: Date.now() - 1000,
    priority: 1,
    history: [],
    context: { text: '', files: [] },
  };
  hooked.resetCursor();
  tree = TaskBoard({
    items: [conflictItem, archivedItem],
    runs: [],
    teamRevisions: [],
    workflowRevisions: [],
    actionsByItem: {
      'item-c': {
        expectedRevision: 1,
        move: { allowed: true, targets: ['backlog', 'ready', 'blocked'] },
        edit: { allowed: true },
        start: { allowed: false, reason: 'CWD_WRITE_CONFLICT: another write task is active' },
        accept: { allowed: false },
      },
    },
    busy: false,
    onArchiveChange: (v) => archiveChanges.push(v),
    onMove() {}, onEdit() {}, onStart() {}, onInspect() {}, onAccept() {},
  });
  nodes = allNodes(tree);
  assert.ok(nodes.some((n) => n.props?.['data-card-cwd-conflict'] === 'item-c'));
  assert.ok(nodes.some((n) => n.children?.includes(`${boardText.en.priorityLabel}: 5`)));

  // Toggle Archive mode -> calls onArchiveChange(true) and hides empty backlog column
  const archiveBtn = nodes.find((n) => n.type === 'button' && n.props?.className?.includes('task-board-archive-toggle'));
  archiveBtn.props.onClick();
  hooked.resetCursor();
  tree = TaskBoard({
    items: [conflictItem, archivedItem],
    runs: [],
    teamRevisions: [],
    workflowRevisions: [],
    actionsByItem: {},
    busy: false,
    onArchiveChange: (v) => archiveChanges.push(v),
    onMove() {}, onEdit() {}, onStart() {}, onInspect() {}, onAccept() {},
  });
  nodes = allNodes(tree);
  assert.equal(archiveChanges.at(-1), true);
  assert.equal(nodes.some((n) => n.props?.['data-column'] === 'backlog'), false);

  // ISSUE-016 backend check: idle recovery_required item does NOT permanently lock cwd against another write task, whereas active running write task DOES
  const recOther = { id: 'it-rec', activeRunId: 'run-rec', cwd: 'C:/repo', context: { text: '', files: [] } };
  const activeOther = { id: 'it-run', activeRunId: 'run-run', cwd: 'C:/repo', context: { text: '', files: [] } };
  const runsById = {
    'run-rec': { id: 'run-rec', status: 'recovery_required', snapshot: { team: { policy: { mode: 'project-edit' } } } },
    'run-run': { id: 'run-run', status: 'running', snapshot: { team: { policy: { mode: 'project-edit' } } } },
  };
  assert.equal(hasActiveCwdWriteConflict({ items: [recOther, conflictItem], getRun: (id) => runsById[id], itemId: 'item-c', targetCwd: 'C:/repo' }), false);
  assert.equal(hasActiveCwdWriteConflict({ items: [activeOther, conflictItem], getRun: (id) => runsById[id], itemId: 'item-c', targetCwd: 'C:/repo' }), true);
});

test('ISSUE-007, 008, 010: TeamEditor shows unsavedNewDraft for new teams, clean worker defaults on addRole, and empty-models warning banner', () => {
  const hooked = createHookedReact();
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  let currentRecord = {
    revision: 0,
    team: {
      name: 'New team',
      coordinatorMode: 'orchestrator',
      coordinator: { name: 'lead', title: 'Custom Coordinator Lead', provider: '', model: '', prompt: 'CUSTOM_COORD_PROMPT', tools: ['read'] },
      roles: [{ name: 'analyst', title: 'Analyst', provider: '', model: '', prompt: 'Analyze', tools: ['read'] }],
      limits: { maxSteps: 60, timeoutSeconds: 600, maxMessages: 40, maxParallel: 3, maxAttempts: 2, maxTokens: 8192, maxTotalTokens: 250000 },
      policy: { mode: 'analysis' },
    },
  };
  const TeamEditor = createTeamEditor({
    React: hooked.react,
    h,
    t: (k) => k,
    call: async () => ({}),
    helpers: {
      button: (label, onClick, options = {}) => h('button', { onClick, ...options }, label),
      field: () => null,
      area: () => null,
      choose: () => null,
      routes: () => [],
      clone: (v) => structuredClone(v),
      DefinitionLifecycle: () => null,
      TOOLS: ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'],
      confirm: () => true,
    },
  });

  hooked.resetCursor();
  const tree = TeamEditor({
    data: { models: [], teamRevisions: [], workflowRevisions: [], agentPresets: [] },
    record: currentRecord,
    setRecord: (next) => { currentRecord = next; },
    dirty: false,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
  });
  const nodes = allNodes(tree);
  // ISSUE-007: unsaved new draft label instead of draftNotPublished
  assert.ok(nodes.some((n) => n.children?.includes(teamEditorText.en.unsavedNewDraft)));
  // ISSUE-010: inline empty-models warning banner rendered
  assert.ok(nodes.some((n) => n.props?.['data-no-models-warning'] === 'true'));
  // ISSUE-008: Add role creates clean worker title & generic prompt, NOT Coordinator's title/prompt
  const addRoleBtn = nodes.find((n) => n.type === 'button' && n.children?.includes('addRole'));
  addRoleBtn.props.onClick();
  const addedRole = currentRecord.team.roles.at(-1);
  assert.notEqual(addedRole.title, 'Custom Coordinator Lead');
  assert.notEqual(addedRole.prompt, 'CUSTOM_COORD_PROMPT');
  assert.ok(addedRole.prompt.length > 0);
});

test('ISSUE-015, 024: EN/RU locale key parity across all UI modules + PipelineEditor stage badges', () => {
  const dicts = [
    ['boardText', boardText],
    ['teamEditorText', teamEditorText],
    ['pipelineEditorText', pipelineEditorText],
    ['boardSeatsText', boardSeatsText],
    ['drawerText', drawerText],
    ['planReviewText', planReviewText],
  ];
  for (const [name, dict] of dicts) {
    assert.deepEqual(Object.keys(dict.en).sort(), Object.keys(dict.ru).sort(), `${name} en/ru keys must match`);
  }

  // Verify client-next ru and en dictionaries both cover identical keys and en overrides critical keys
  const ctxLoc = {
    ...projections,
    planReviewText, boardText, teamEditorText, drawerText, pipelineEditorText, boardSeatsText,
    BUILTIN_PIPELINES,
    COORDINATOR_MODE_PRESETS: {},
    buildTriageSignature: () => '',
    isSmokeFixture: () => false,
    builtinDraftIdForPreset: () => '',
    compileStagesToWorkflow: () => ({}),
    extractStagesFromWorkflow: () => [],
    localizedPipelineName,
    localizedPipelineDescription,
    localizedStagePrompt,
    localizedStageTitle,
    presetIdForDraftId: () => '',
    resolveRoleForStage: () => 'lead',
    buildClientMergePrompt: () => '',
    copyTextToClipboard: async () => true,
    createPlanReview: () => null,
    createTaskBoard: () => ({ TaskBoard: () => null }),
    createTeamEditor: () => ({ TeamEditor: () => null, build1cTeamTemplate: () => ({}) }),
    createDetailDrawer: () => () => null,
    createPipelineEditor: () => () => null,
    createBoardSeats: () => ({ CardDecoration: () => null, DetailSection: () => null, SettingsSection: () => null }),
    window: { __ModuleLoader__: { load(mod) { ctxLoc._loaded = mod; } } },
  };
  vm.createContext(ctxLoc);
  const bodyOnly = clientNextSource.slice(clientNextSource.indexOf('window.__ModuleLoader__.load('));
  vm.runInContext(bodyOnly, ctxLoc);
  const registered = {};
  const plugin = ctxLoc._loaded.factory(() => ({ createElement: () => null }));
  plugin.apply({
    effect: (fn) => fn(),
    locale: {
      register: (ns, lang, dict) => { registered[lang] = dict; },
      bind: () => (k) => k,
    },
    slots: { inject() {}, register() {} },
  });
  assert.deepEqual(Object.keys(registered.en).sort(), Object.keys(registered.ru).sort());
  assert.notEqual(registered.en.action_ITEM_HAS_ACTIVE_RUN, registered.ru.action_ITEM_HAS_ACTIVE_RUN);
  assert.notEqual(registered.en.action_RECOVERY_RECONCILIATION_REQUIRED, registered.ru.action_RECOVERY_RECONCILIATION_REQUIRED);
  assert.equal(localizedPipelineName(BUILTIN_PIPELINES[0], false), 'Quick: single executor');

  // ISSUE-024: PipelineEditor shows peBadgeReadOnly only when stage.readOnly === true
  const hooked = createHookedReact();
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const PipelineEditor = createPipelineEditor({
    React: hooked.react,
    h,
    t: (k) => k,
    call: async () => ({}),
    helpers: {
      button: (label, onClick, options = {}) => h('button', { onClick, ...options }, label),
      field: () => null,
      area: () => null,
      choose: () => null,
    },
  });
  hooked.resetCursor();
  const peTree = PipelineEditor({
    data: { teamRevisions: [], workflowRevisions: [], teamDrafts: [] },
    record: {
      id: 'wf-1',
      revision: 1,
      workflow: {
        name: 'Custom',
        nodes: [],
        edges: [],
        stages: [
          { id: 's1', title: 'Write Stage', role: 'developer', readOnly: false, gate: 'none', mode: 'single', prompt: 'Code' },
          { id: 's2', title: 'Read Stage', role: 'reviewer', readOnly: true, gate: 'human', mode: 'single', prompt: 'Review' },
        ],
      },
    },
    setRecord: () => {},
    dirty: false,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
  });
  const peNodes = allNodes(peTree);
  const roBadges = peNodes.filter((n) => n.children?.includes('peBadgeReadOnly'));
  assert.equal(roBadges.length, 1);
  assert.ok(peNodes.some((n) => n.children?.includes('peBadgeGateHuman')));
});

test('ISSUE-017, 026 & STATIC-01, 06: Dock resets gitWorktree, HeroDock injects conversation.hero.options, ErrorBoundary wraps React roots, and catalog buildId matches bundle', async (t) => {
  // STATIC-06: verify StudioService.operate('catalog', { clientOnly: true }) detects built bundle buildId
  const store = new StudioStore({ global: makeMemoryDomain().global });
  const serviceCtx = {
    ...makeBaseCtx(process.cwd()),
    webServer: { getOrigin: () => 'http://127.0.0.1:3000' },
    get(name) {
      if (name === 'clientModules') {
        return {
          graph: () => ({ entries: [{ id: '@local/dsh-team-studio', rev: '1', url: '/modules/team-studio.js' }] }),
          fetchBundle: async () => new Response(builtClientSource, { status: 200 }),
        };
      }
      return undefined;
    },
  };
  const service = await new StudioService(serviceCtx, { store, legacyAnalysisForTests: true }).initialize();
  t.after(() => service.close());
  const cat = await service.operate('catalog', { clientOnly: true }, 'user');
  assert.equal(cat.available, true);
  assert.equal(cat.buildId, 'team-studio-unified-1');
  assert.match(builtClientSource, /HeroDock/);
  assert.match(builtClientSource, /StudioErrorBoundary/);

  // Exercise real Dock + HeroDock + ErrorBoundary from client-next.js
  const hooked = createHookedReact({
    Component: class BaseComponent {
      constructor(props) { this.props = props; }
      setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state) : next) }; }
    },
  });
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const injectedSlots = new Map();
  const ctxLoad = {
    ...projections,
    planReviewText, boardText, teamEditorText, drawerText, pipelineEditorText, boardSeatsText,
    BUILTIN_PIPELINES,
    COORDINATOR_MODE_PRESETS: {},
    buildTriageSignature: () => 'sig-1',
    isSmokeFixture: () => false,
    builtinDraftIdForPreset: () => '',
    compileStagesToWorkflow: () => ({ name: '', nodes: [], edges: [] }),
    extractStagesFromWorkflow: () => [],
    localizedPipelineName,
    localizedPipelineDescription,
    localizedStagePrompt,
    localizedStageTitle,
    presetIdForDraftId: () => '',
    resolveRoleForStage: () => 'lead',
    buildClientMergePrompt: () => '',
    copyTextToClipboard: async () => true,
    createPlanReview: () => null,
    createTaskBoard: () => ({ TaskBoard: () => null }),
    createTeamEditor: () => ({ TeamEditor: () => null, build1cTeamTemplate: () => ({}) }),
    createDetailDrawer: () => ({ open, children }) => (open ? h('drawer', {}, children) : null),
    createPipelineEditor: () => () => null,
    createBoardSeats: () => ({ CardDecoration: () => null, DetailSection: () => null, SettingsSection: () => null }),
    window: {
      __ModuleLoader__: { load(mod) { ctxLoad._mod = mod; } },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener() {},
      removeEventListener() {},
      confirm: () => true,
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, value: { teamRevisions: [], workflowRevisions: [], items: [], runs: [], workspaces: [{ path: 'C:/repo', title: 'repo' }] } }) }),
  };
  vm.createContext(ctxLoad);
  vm.runInContext(clientNextSource.slice(clientNextSource.indexOf('window.__ModuleLoader__.load(')), ctxLoad);
  const plugin = ctxLoad._mod.factory(() => ({ ...hooked.react, createElement: h }));
  plugin.apply({
    effect: (fn) => fn(),
    locale: { register() {}, bind: () => (k) => k, subscribe: () => () => {}, getSnapshot: () => 'en' },
    slots: {
      inject(name, factory) { const reg = factory(); injectedSlots.set(name, reg); },
      register(meta, Comp) { return { meta, Comp }; },
    },
  });

  // ISSUE-026: conversation.hero.options is injected and renders hero open button
  assert.ok(injectedSlots.has('conversation.hero.options'));
  const HeroComp = injectedSlots.get('conversation.hero.options').Comp;
  hooked.resetCursor();
  const heroWrapped = HeroComp({ sessionId: 's-hero' });
  assert.ok(heroWrapped.type.prototype instanceof hooked.react.Component);
  const heroOut = heroWrapped.type.prototype.render.call({ props: { ...heroWrapped.props, children: heroWrapped.children[0] }, state: { error: null } });
  const heroInner = heroOut.type(heroOut.props);
  const heroOpenBtn = allNodes(heroInner).find((n) => n.props?.['data-hero-open-dock'] === 'true');
  assert.ok(heroOpenBtn, 'HeroDock renders button for 0-turn conversations');
  const errFallback = heroWrapped.type.prototype.render.call({ props: heroWrapped.props, state: heroWrapped.type.getDerivedStateFromError(new Error('Boom')) });
  assert.equal(errFallback.props['data-ts-error-boundary'], 'conversation.hero.options');

  // ISSUE-017: Dock sets data-dock-open, toggles gitWorktree, and Clear resets gitWorktree
  const hookedDock = createHookedReact();
  const h2 = h;
  const ctxDock = { ...ctxLoad };
  vm.createContext(ctxDock);
  vm.runInContext(clientNextSource.slice(clientNextSource.indexOf('window.__ModuleLoader__.load(')), ctxDock);
  const dockSlots = new Map();
  ctxDock._mod.factory(() => ({ ...hookedDock.react, createElement: h2 })).apply({
    effect: (fn) => fn(),
    locale: { register() {}, bind: () => (k) => k, subscribe: () => () => {}, getSnapshot: () => 'en' },
    slots: {
      inject(name, factory) { dockSlots.set(name, factory()); },
      register(meta, Comp) { return { meta, Comp }; },
    },
  });
  const DockComp = dockSlots.get('conversation.composer.dock').Comp;
  hookedDock.resetCursor();
  let dockTree = DockComp({ sessionId: 's-1' });
  assert.equal(dockTree.props['data-dock-open'], 'false');

  // Open dock, enter task text, enable gitWorktree, verify git bar, then click Clear and verify gitWorktree resets
  allNodes(dockTree).find((n) => n.type === 'button' && n.children?.includes('dockTitle')).props.onClick();
  hookedDock.resetCursor();
  dockTree = DockComp({ sessionId: 's-1' });
  assert.equal(dockTree.props['data-dock-open'], 'true');
  allNodes(dockTree).find((n) => n.type === 'textarea').props.onChange({ target: { value: 'Fix bug' } });
  allNodes(dockTree).find((n) => n.props?.['data-dock-git-toggle'] === 'true').props.onClick();
  hookedDock.resetCursor();
  dockTree = DockComp({ sessionId: 's-1' });
  assert.ok(allNodes(dockTree).some((n) => n.props?.['data-dock-git-bar'] === 'true'));

  const clearBtn = allNodes(dockTree).find((n) => n.type === 'button' && n.children?.includes('dockClearDraft'));
  assert.ok(clearBtn);
  clearBtn.props.onClick();
  hookedDock.resetCursor();
  dockTree = DockComp({ sessionId: 's-1' });
  assert.equal(allNodes(dockTree).some((n) => n.props?.['data-dock-git-bar'] === 'true'), false);
});

test('ITER2 CWD_WRITE_CONFLICT: UNCERTAIN_EFFECT recovery_required blocks new writes, and reconcile/resume/continueItem block against active write run on same cwd', async (t) => {
  // 1. hasActiveCwdWriteConflict blocks when recovery_required run has UNCERTAIN_EFFECT
  const recUncertainItem = { id: 'it-unc', activeRunId: 'run-unc', cwd: 'C:/repo', context: { text: '', files: [] } };
  const recCleanItem = { id: 'it-cln', activeRunId: 'run-cln', cwd: 'C:/repo', context: { text: '', files: [] } };
  const candidate = { id: 'it-new', cwd: 'C:/repo', context: { text: '', files: [] } };
  const runsMap = {
    'run-unc': {
      id: 'run-unc',
      status: 'recovery_required',
      snapshot: { team: { policy: { mode: 'project-edit' } } },
      nodes: { work: { status: 'failed', error: 'UNCERTAIN_EFFECT: file write unconfirmed' } },
    },
    'run-cln': {
      id: 'run-cln',
      status: 'recovery_required',
      snapshot: { team: { policy: { mode: 'project-edit' } } },
      nodes: { work: { status: 'cancelled' } },
    },
  };
  assert.equal(hasActiveCwdWriteConflict({ items: [recUncertainItem, candidate], getRun: (id) => runsMap[id], itemId: 'it-new', targetCwd: 'C:/repo' }), true);
  assert.equal(hasActiveCwdWriteConflict({ items: [recCleanItem, candidate], getRun: (id) => runsMap[id], itemId: 'it-new', targetCwd: 'C:/repo' }), false);

  // 2. End-to-end StudioService concurrency guard on reconcile_run / resume_run / continue_item
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-cwd-lock-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  let persisted = initialState();
  const makeStorage = () => ({ global: { get: () => structuredClone(persisted), set: async (v) => { persisted = structuredClone(v); } } });

  let resolveHoldB = null;
  const sessionDriver = {
    async initialize() {},
    async close() {},
    async execute(req) {
      if (req.run.snapshot.item.id === itemB.id) {
        await new Promise((resolve) => { resolveHoldB = resolve; });
      }
      return { output: { result: 'ok' }, artifacts: [], effects: [], cost: 0 };
    },
    activeChatByItem: new Map(),
    waitingByItemSnapshot: () => ({}),
    activeChatSnapshot: () => ({}),
  };

  const store1 = new StudioStore(makeStorage());
  const team = validateTeamNext({
    name: 'Write team',
    coordinator: { name: 'lead', provider: 'p', model: 'm', prompt: 'Lead', tools: ['read', 'write', 'edit'] },
    roles: [{ name: 'developer', provider: 'p', model: 'm', prompt: 'Dev', tools: ['read', 'write', 'edit'] }],
    policy: { mode: 'project-edit' },
    limits: { maxTotalTokens: 4096 },
  });
  const td = await store1.saveTeam({ expectedRevision: 0, team });
  const tr = await store1.publishTeam({ id: td.id, expectedRevision: td.revision });
  const wf = validateWorkflow({
    name: 'Single write stage',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 0, config: {} },
      { id: 'work', type: 'role', label: 'Работа команды', x: 100, y: 0, config: { role: 'developer', prompt: 'Write code' } },
      { id: 'end', type: 'end', label: 'End', x: 200, y: 0, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'work', when: 'always' },
      { id: 'e2', source: 'work', target: 'end', when: 'always' },
    ],
  });
  const wd = await store1.saveWorkflow({ expectedRevision: 0, workflow: wf });
  const wr = await store1.publishWorkflow({ id: wd.id, expectedRevision: wd.revision });
  const itemA = await store1.saveItem({
    expectedRevision: 0,
    item: { title: 'Task A', description: 'A', criteria: 'C', cwd: tmpDir, teamRevisionId: tr.id, workflowRevisionId: wr.id, context: { text: '', files: [] } },
  });
  const itemB = await store1.saveItem({
    expectedRevision: 0,
    item: { title: 'Task B', description: 'B', criteria: 'C', cwd: tmpDir, teamRevisionId: tr.id, workflowRevisionId: wr.id, context: { text: '', files: [] } },
  });
  // Admit runA and simulate idle recovery_required WITHOUT UNCERTAIN_EFFECT (e.g. non-effect pause/recovery)
  const snapA = { item: itemA, team: tr.team, workflow: wr.workflow, executionBackend: { id: 'session-first-v1', version: 1 } };
  const runA = await store1.admitRun({ itemId: itemA.id, expectedRevision: itemA.revision, snapshot: snapA, inputHash: runInputHash(snapA) });
  await store1.updateRun(runA.id, runA.revision, (rec) => {
    rec.status = 'recovery_required';
    rec.error = 'Host restarted between stages';
    rec.nodes.start = { status: 'succeeded', attempt: 1, attemptId: 'att-s', inputHash: 'h-s', output: {} };
    rec.nodes.work = { status: 'cancelled', attempt: 1, attemptId: 'att-w', inputHash: 'h-w', error: 'Interrupted cleanly' };
    return rec;
  });

  const svcCtx = {
    ...makeBaseCtx(tmpDir),
    llm: {
      listProviders: () => [{ id: 'p', name: 'P' }],
      listModels: async () => [{ id: 'm', name: 'M' }],
      resolveModelInfo: async () => ({ reasoning: null }),
      resolveCallConfig: async () => ({}),
    },
  };
  const svc = await new StudioService(svcCtx, { store: new StudioStore(makeStorage()), sessionDriver }).initialize();
  t.after(async () => {
    if (resolveHoldB) resolveHoldB();
    await svc.close();
  });

  const recoveredA = svc.store.get('runs', runA.id);
  assert.equal(recoveredA.status, 'recovery_required');

  // Because runA is idle recovery_required without UNCERTAIN_EFFECT, itemB CAN start on the same cwd
  const startedB = await svc.operate('start_item', { id: itemB.id, expectedRevision: itemB.revision }, 'user');
  assert.ok(startedB.id);
  // Yield until itemB's execute() is actively running
  for (let i = 0; i < 20 && !resolveHoldB; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(resolveHoldB, 'Task B must be actively running on same cwd');

  // While Task B is running, Task A's runActions and inspectContinuation expose CWD_WRITE_CONFLICT
  const actionsA = svc.runActions(svc.store.get('runs', runA.id));
  assert.equal(actionsA.resume.allowed, false);
  assert.equal(actionsA.resume.reason, 'CWD_WRITE_CONFLICT');
  assert.equal(actionsA.reconcile.allowed, true);
  assert.equal(actionsA.reconcile.retryReason, 'CWD_WRITE_CONFLICT');

  const freshItemA = svc.store.get('items', itemA.id);
  const contA = svc.inspectContinuation(freshItemA);
  assert.equal(contA.allowed, false);
  assert.equal(contA.reason, 'CWD_WRITE_CONFLICT');

  // Attempting reconcile(retry), resume_run, or continue_item on Task A is blocked with CWD_WRITE_CONFLICT
  await assert.rejects(
    svc.operate('reconcile_run', { id: runA.id, expectedRevision: svc.store.get('runs', runA.id).revision, reconciled: true, mode: 'retry', evidence: 'checked cwd' }, 'user'),
    /CWD_WRITE_CONFLICT/,
  );
  await assert.rejects(
    svc.operate('resume_run', { id: runA.id, expectedRevision: svc.store.get('runs', runA.id).revision }, 'user'),
    /CWD_WRITE_CONFLICT/,
  );
  await assert.rejects(
    svc.operate('continue_item', { id: freshItemA.id, expectedRevision: freshItemA.revision, adoptChatTurn: false }, 'user'),
    /CWD_WRITE_CONFLICT/,
  );

  // Abandoning Task A is still allowed even while Task B runs
  const abandonedA = await svc.operate('reconcile_run', { id: runA.id, expectedRevision: svc.store.get('runs', runA.id).revision, reconciled: true, mode: 'abandon', evidence: 'abandoning duplicate' }, 'user');
  assert.equal(abandonedA.status, 'cancelled');

  // Finish Task B cleanly
  resolveHoldB();
  for (let i = 0; i < 30 && svc.store.get('runs', startedB.id).status === 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // 3. UNCERTAIN_EFFECT recovery_required blocks itemC from starting on the same cwd
  const itemC = await svc.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Task C', description: 'C', criteria: 'C', cwd: tmpDir, teamRevisionId: tr.id, workflowRevisionId: wr.id, context: { text: '', files: [] } },
  }, 'user');
  const itemD = await svc.operate('save_item', {
    expectedRevision: 0,
    item: { title: 'Task D', description: 'D', criteria: 'C', cwd: tmpDir, teamRevisionId: tr.id, workflowRevisionId: wr.id, context: { text: '', files: [] } },
  }, 'user');
  const snapC = { item: itemC, team: tr.team, workflow: wr.workflow, executionBackend: { id: 'session-first-v1', version: 1 } };
  const runC = await svc.store.admitRun({ itemId: itemC.id, expectedRevision: itemC.revision, snapshot: snapC, inputHash: runInputHash(snapC) });
  await svc.store.updateRun(runC.id, runC.revision, (rec) => {
    rec.status = 'recovery_required';
    rec.nodes.work = { status: 'failed', attempt: 1, attemptId: 'att-c', inputHash: 'h-c', error: 'UNCERTAIN_EFFECT: unconfirmed write' };
    return rec;
  });

  const itemDActions = svc.itemActions(svc.store.get('items', itemD.id));
  assert.equal(itemDActions.start.allowed, false);
  assert.equal(itemDActions.start.reason, 'CWD_WRITE_CONFLICT');
  await assert.rejects(
    svc.operate('start_item', { id: itemD.id, expectedRevision: svc.store.get('items', itemD.id).revision }, 'user'),
    /CWD_WRITE_CONFLICT/,
  );
});

test('ITER2 ISSUE-002 & ISSUE-015 & STATIC-02: Zod sub-messages, sticky ItemEditor/TeamEditor error placement, Scenarios EN/RU localization, peSaveAndPublish, and CSS warn variable', () => {
  // 1. Zod sub-message localization in formatValidationIssues (EN & RU)
  const runHumanError = (dict, error) => {
    const ctxVm = { t: (k) => dict[k] ?? k };
    vm.createContext(ctxVm);
    const startFn = clientNextSource.indexOf('      function formatValidationIssues(');
    const endFn = clientNextSource.indexOf('      function StorageUnavailable(');
    vm.runInContext(`${clientNextSource.slice(startFn, endFn)}\nthis.humanError = humanError;`, ctxVm);
    return ctxVm.humanError(error);
  };
  const zodIssues = [
    { origin: 'string', code: 'too_small', minimum: 1, path: ['title'], message: 'Too small: expected string to have >=1 characters' },
    { origin: 'string', code: 'too_big', maximum: 160, path: ['description'], message: 'Too big: expected string to have <=160 characters' },
  ];
  const enFormatted = runHumanError({
    validationFailedPrefix: 'Please check fields:',
    validationField_title: 'Name',
    validationField_description: 'Task',
    validationMsgRequired: 'must not be empty',
    validationMsgMaxChars: 'at most {n} characters',
  }, { issues: zodIssues });
  assert.match(enFormatted, /• Name: must not be empty/);
  assert.match(enFormatted, /• Task: at most 160 characters/);
  assert.doesNotMatch(enFormatted, /Too small|Too big/);

  const ruFormatted = runHumanError({
    validationFailedPrefix: 'Проверьте заполнение полей:',
    validationField_title: 'Название',
    validationField_description: 'Задача',
    validationMsgRequired: 'не должно быть пустым',
    validationMsgMaxChars: 'не длиннее {n} символов',
  }, { issues: zodIssues });
  assert.match(ruFormatted, /• Название: не должно быть пустым/);
  assert.match(ruFormatted, /• Задача: не длиннее 160 символов/);

  // 2. ItemEditor places embeddedInDrawer error INSIDE .tsn-sticky-footer directly above .tsn-sticky-footer-actions
  const hookedItem = createHookedReact();
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const itemCtx = {
    React: hookedItem.react,
    h,
    t: (k) => k,
    status: (v) => v,
    button: (label, onClick, options = {}) => h('button', { onClick, ...options }, label),
    field: () => null,
    area: () => null,
    choose: () => null,
    call: async () => ({}),
    buildTriageSignature: () => 'sig',
    isSmokeFixture: () => false,
    ITEM_SERVICE_RE: /^$/,
    WorkspacePickerField: () => null,
    renderStageChain: () => null,
    revisionOptions: () => [],
    mapPipelineToWorkflowRevisionId: () => '',
    cleanItem: (v) => v,
    prefillItemFrom: (v) => v,
    writeDraftContext() {},
  };
  vm.createContext(itemCtx);
  vm.runInContext(`${clientNextSource.slice(clientNextSource.indexOf('      function ItemEditor('), clientNextSource.indexOf('      function RunViewer('))}\nthis.ItemEditor = ItemEditor;`, itemCtx);
  hookedItem.resetCursor();
  const itemTree = itemCtx.ItemEditor({
    data: { teamRevisions: [], workflowRevisions: [], workspaces: [], items: [] },
    record: { revision: 0, item: { title: '', description: '', criteria: '', cwd: '', context: { text: '', files: [] } } },
    setRecord: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
    onClose: () => {},
    error: 'Please check fields:\n• Name: must not be empty',
    embeddedInDrawer: true,
  });
  const stickyFooter = allNodes(itemTree).find((n) => n.props?.className === 'tsn-sticky-footer');
  assert.ok(stickyFooter, 'ItemEditor must render .tsn-sticky-footer when embeddedInDrawer');
  const alertInFooter = allNodes(stickyFooter).find((n) => n.props?.role === 'alert');
  assert.ok(alertInFooter, 'Validation alert must render inside .tsn-sticky-footer above save actions');

  // 3. TeamEditor places error inside sticky .team-save-bar
  const hookedTeam = createHookedReact();
  const TeamEditor = createTeamEditor({
    React: hookedTeam.react,
    h,
    t: (k) => k,
    call: async () => ({}),
    helpers: {
      button: (label, onClick, options = {}) => h('button', { onClick, ...options }, label),
      field: () => null, area: () => null, choose: () => null,
      routes: () => [], clone: (v) => structuredClone(v),
    },
  });
  hookedTeam.resetCursor();
  const teamTree = TeamEditor({
    data: { models: [], teamRevisions: [], workflowRevisions: [], agentPresets: [] },
    record: {
      revision: 0,
      team: {
        name: '',
        coordinatorMode: 'orchestrator',
        coordinator: { name: 'lead', title: 'Lead', provider: '', model: '', prompt: '', tools: [] },
        roles: [],
        limits: { maxSteps: 60, timeoutSeconds: 600, maxMessages: 40, maxParallel: 3, maxAttempts: 2, maxTokens: 8192, maxTotalTokens: 250000 },
        policy: { mode: 'analysis' },
      },
    },
    setRecord: () => {},
    dirty: true,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
    error: 'Please check fields:\n• Name: must not be empty',
  });
  const saveBar = allNodes(teamTree).find((n) => typeof n.props?.className === 'string' && n.props.className.includes('team-save-bar'));
  assert.ok(saveBar);
  assert.ok(allNodes(saveBar).some((n) => n.props?.['data-team-save-error'] === 'true' && n.props?.role === 'alert'));

  // 4. Scenarios EN localization (builtin presets, legacy coordination/development, promptEn, and peSaveAndPublish on saved unpublished draft)
  assert.equal(localizedPipelineName({ id: 'builtin-coordination', workflow: { name: 'Свободная координация' } }, false), 'Free coordination');
  assert.equal(localizedPipelineName({ id: 'builtin-development', workflow: { name: 'Разработка со спецификацией и ревью' } }, false), 'Spec-driven development & review');
  assert.equal(localizedStageTitle({ id: 'work', title: 'Работа команды' }, false), 'Team work');
  assert.equal(localizedStagePrompt(BUILTIN_PIPELINES[0].stages[0], false), BUILTIN_PIPELINES[0].stages[0].promptEn);

  const hookedPe = createHookedReact();
  let peRecord = {
    id: 'builtin-preset-quick',
    revision: 2,
    workflow: compileStagesToWorkflow({ name: BUILTIN_PIPELINES[0].name, description: BUILTIN_PIPELINES[0].description }, BUILTIN_PIPELINES[0].stages),
  };
  const peFields = [];
  const peAreas = [];
  const PipelineEditor = createPipelineEditor({
    React: hookedPe.react,
    h,
    t: (k) => (k === 'lead' ? 'Coordinator' : k),
    call: async () => ({}),
    helpers: {
      button: (label, onClick, options = {}) => h('button', { onClick, ...options }, label),
      field: (label, value, onChange) => { peFields.push({ label, value, onChange }); return h('input', { label, value }); },
      area: (label, value, onChange) => { peAreas.push({ label, value, onChange }); return h('textarea', { label, value }); },
      choose: () => null,
    },
  });
  hookedPe.resetCursor();
  const peTree = PipelineEditor({
    data: {
      teamRevisions: [],
      teamDrafts: [],
      workflowRevisions: [{ id: 'builtin-preset-quick-r1', draftId: 'builtin-preset-quick', revision: 1, workflow: peRecord.workflow }],
    },
    record: peRecord,
    setRecord: (next) => { peRecord = next; },
    dirty: false,
    setDirty: () => {},
    busy: false,
    work: (fn) => fn(),
    reload: async () => {},
  });
  const peNodes = allNodes(peTree);
  // Name, Description, Stage title, Stage instructions must all be localized to EN
  assert.equal(peFields.find((f) => f.label === 'name')?.value, 'Quick: single executor');
  assert.equal(peAreas.find((a) => a.label === 'description')?.value, BUILTIN_PIPELINES[0].descriptionEn);
  assert.equal(peFields.find((f) => f.label === 'peStageTitle')?.value, 'Execution');
  assert.equal(peAreas.find((a) => a.label === 'peStagePrompt')?.value, BUILTIN_PIPELINES[0].stages[0].promptEn);
  // peSaveAndPublish MUST be enabled when saved draft revision (2) > latest published revision (1) even with dirty=false
  const savePubBtn = peNodes.find((n) => n.type === 'button' && n.children?.includes('peSaveAndPublish'));
  assert.equal(savePubBtn.props.disabled, false);

  // Clicking a preset card in EN populates English title & promptEn
  const quickPresetBtn = peNodes.find((n) => n.type === 'button' && allNodes(n).some((c) => c.children?.includes('Quick: single executor')));
  assert.ok(quickPresetBtn);
  quickPresetBtn.props.onClick();
  assert.equal(peRecord.workflow.stages[0].title, 'Execution');
  assert.equal(peRecord.workflow.stages[0].prompt, BUILTIN_PIPELINES[0].stages[0].promptEn);

  // 5. RunViewer localizes basicWorkflow "Работа команды" -> "Team work" in EN
  const hookedRv = createHookedReact();
  const rvCtx = {
    React: hookedRv.react,
    h,
    ...projections,
    t: (k) => (k === 'lead' ? 'Coordinator' : k),
    status: (v) => v,
    bounded: (v) => (typeof v === 'string' ? v : JSON.stringify(v)),
    pretty: JSON.stringify,
    ACTIVE: ['running', 'waiting_input', 'paused', 'recovery_required'],
    window: { confirm: () => true },
    call: async () => ({}),
    button: (label, onClick, options = {}) => h('button', { onClick, ...options }, label),
    field: () => null,
    area: () => null,
    choose: () => null,
    buildClientMergePrompt: () => '',
    copyTextToClipboard: async () => true,
    PlanReview: () => null,
    localizedStageTitle,
    humanError: (e) => String(e?.message ?? e),
  };
  vm.createContext(rvCtx);
  vm.runInContext(`${clientNextSource.slice(clientNextSource.indexOf('      function RunViewer('), clientNextSource.indexOf('      function Assistant('))}\nthis.RunViewer = RunViewer;`, rvCtx);
  hookedRv.resetCursor();
  const rvTree = rvCtx.RunViewer({
    record: {
      id: 'run-bw-1',
      revision: 1,
      status: 'failed',
      inputHash: 'h',
      snapshot: { item: { title: 'T', description: 'D', criteria: 'C', cwd: 'C:/repo', teamRevisionId: 'tr' }, team: { name: 'Team' }, workflow: basicWorkflow() },
      nodes: { work: { status: 'failed', attempt: 1, attemptId: 'a1' } },
      events: [],
    },
    artifacts: [],
    messages: [],
    executions: [],
    pendingCommands: [],
    actions: { pause: { allowed: false }, resume: { allowed: false }, stop: { allowed: false }, reconcile: { allowed: false }, decisions: [] },
    busy: false,
    work: (fn) => fn(),
    refresh: async () => {},
    onClose() {},
    item: { id: 'it-bw', revision: 1, status: 'blocked' },
    itemActions: {
      accept: { allowed: false },
      rework: { allowed: false },
      continueStage: { allowed: true, interruptedNodeId: 'work', interruptedLabel: 'Работа команды', hasChatTurn: false },
    },
  });
  const rvNodes = allNodes(rvTree);
  assert.ok(rvNodes.some((n) => n.props?.['data-run-continue-retry'] && n.children?.some((c) => String(c).includes('Team work'))));
  assert.equal(rvNodes.some((n) => n.children?.some((c) => typeof c === 'string' && c.includes('Работа команды'))), false);

  // 6. client-board-seats.js has zero --dsw-alias-state-warn-primary typos
  const seatsSource = readFileSync(new URL('../client-board-seats.js', import.meta.url), 'utf8');
  assert.equal(seatsSource.includes('--dsw-alias-state-warn-primary'), false);
});
