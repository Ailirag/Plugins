import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createBoardExtension, EXTENSION_ID } from '../board-extension.js';
import { apply as applyNext } from '../index-next.js';
import { compileStagesToWorkflow } from '../pipeline-recipes.js';
import { initialState } from '../store.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

const CREDENTIAL_KEYS = new Set([
  'token',
  'secret',
  'password',
  'apikey',
  'credential',
  'leasetoken',
  'lease_token',
]);

function assertNoCredentialKeys(value, trace = 'root') {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoCredentialKeys(item, `${trace}[${idx}]`));
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    assert.equal(
      CREDENTIAL_KEYS.has(k.toLowerCase()),
      false,
      `Forbidden credential-named key '${k}' found at ${trace}`,
    );
    assertNoCredentialKeys(v, `${trace}.${k}`);
  }
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createHarness(t, { team, workflows = [], roleRunner }) {
  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const settledListeners = new Set();
  const deletedListeners = new Set();
  const serviceListeners = new Set();
  const publishedPayloads = [];
  const appliedActions = [];

  const teamRev = {
    id: 'team-r1',
    draftId: 'team',
    revision: 1,
    team,
  };
  const ctx = {
    workingDirectory: { defaultDirectory: process.cwd() },
  };
  const { service } = createUnifiedService(t, {
    ctx,
    teams: [teamRev],
    workflows,
    roleRunner,
  });

  const emitStatus = (taskId, from, to) => {
    for (const cb of statusListeners) cb({ taskId, from, to });
  };
  const emitSettled = (taskId, status) => {
    for (const cb of settledListeners) cb({ taskId, status });
  };

  const taskBoard = {
    async apply(_reqId, action, _initiator) {
      appliedActions.push(structuredClone(action));
      if (action.kind === 'record-external-outcome') {
        const task = tasks.get(action.taskId);
        if (!task) throw new Error(`Unknown task ${action.taskId}`);
        const prev = task.status;
        const nextStatus = action.result === 'succeeded' ? 'done' : 'failed';
        task.status = nextStatus;
        task.updatedAt = Date.now();
        if (prev !== nextStatus) emitStatus(task.id, prev, nextStatus);
        emitSettled(task.id, nextStatus);
      }
      return { tasks: [...tasks.values()] };
    },
  };

  const host = {
    tasks: {
      list: () => [...tasks.values()].map((item) => structuredClone(item)),
      get: (id) => {
        const item = tasks.get(id);
        return item ? structuredClone(item) : undefined;
      },
      async setStatus(id, status) {
        const item = tasks.get(id);
        if (!item) return;
        const prev = item.status;
        item.status = status;
        item.updatedAt = Date.now();
        if (prev !== status) emitStatus(id, prev, status);
      },
    },
    integration: {
      read: (id) => structuredClone(integrations.get(id) ?? {}),
      write: (id, payload) => {
        assertNoCredentialKeys(payload, `integration(${id})`);
        const copy = structuredClone(payload);
        integrations.set(id, copy);
        const item = tasks.get(id);
        if (item) {
          item.integrations = { ...(item.integrations ?? {}), [EXTENSION_ID]: copy };
        }
        return copy;
      },
    },
    events: {
      onStatusChanged(cb) {
        statusListeners.add(cb);
        return () => statusListeners.delete(cb);
      },
      onExecutionSettled(cb) {
        settledListeners.add(cb);
        return () => settledListeners.delete(cb);
      },
      onTaskDeleted(cb) {
        deletedListeners.add(cb);
        return () => deletedListeners.delete(cb);
      },
    },
    publish(payload) {
      assertNoCredentialKeys(payload, 'publish');
      publishedPayloads.push(structuredClone(payload));
    },
  };

  const ext = createBoardExtension({ ctx, service, taskBoard, roleRunner, pollIntervalMs: 5 });
  t.after(async () => {
    await ext.stop();
  });

  return {
    ext,
    host,
    service,
    appliedActions,
    publishedPayloads,
    addCard(card, settings = {}) {
      const copy = {
        workspaceId: 'ws-1',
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
    async deleteCard(id) {
      tasks.delete(id);
      integrations.delete(id);
      for (const cb of [...deletedListeners]) {
        await cb({ taskId: id });
      }
    },
    getCard: (id) => tasks.get(id),
    getIntegration: (id) => integrations.get(id),
    emitStatus,
  };
}

const writeCapableTeam = {
  name: 'Fullstack Team',
  coordinator: { name: 'lead', provider: 'test', model: 'small', prompt: 'Verify everything', tools: ['read'] },
  roles: [
    { name: 'developer', provider: 'test', model: 'small', prompt: 'Write code', tools: ['read', 'write', 'edit', 'pwsh'] },
    { name: 'reviewer', provider: 'test', model: 'small', prompt: 'Review code', tools: ['read', 'grep'] },
  ],
  limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4, maxTotalTokens: 100000 },
  policy: { mode: 'trusted' },
};

test('published catalog contains no credential keys, and backlog cards never auto-start', async (t) => {
  let runs = 0;
  const h = createHarness(t, {
    team: writeCapableTeam,
    roleRunner: async () => {
      runs += 1;
      return { text: 'should not run', usedTokens: 10 };
    },
  });

  await h.ext.start(h.host);
  assert.equal(h.publishedPayloads.length, 1);
  assert.equal(h.publishedPayloads[0].apiVersion, 1);
  assert.equal(h.publishedPayloads[0].teams[0].hasWrite, undefined);
  assert.equal(h.publishedPayloads[0].teams[0].roles[0].hasWrite, true);
  assertNoCredentialKeys(h.publishedPayloads[0], 'catalog');

  h.addCard(
    { id: 'card-backlog', title: 'Draft work', status: 'backlog' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', autoStartOnTodo: true },
  );
  h.emitStatus('card-backlog', 'todo', 'backlog');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runs, 0);
  assert.equal(h.getCard('card-backlog').status, 'backlog');
});

test('dependsOn blocks To Do auto-start until dependency reaches done, then auto-starts dependent', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-deps-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const startedCards = [];
  const h = createHarness(t, {
    team: { ...writeCapableTeam, coordinatorMode: 'gatekeeper' },
    roleRunner: async ({ task, isLeadCheck, onVerdict }) => {
      startedCards.push(`${task.id}:${isLeadCheck ? 'lead' : 'role'}`);
      if (isLeadCheck) onVerdict?.({ decision: 'accept', reason: 'Looks good' });
      return { text: `Completed ${task.id}`, usedTokens: 50 };
    },
  });
  await h.ext.start(h.host);

  h.addCard({ id: 'dep-1', title: 'Base migration', status: 'running' });
  h.addCard(
    { id: 'card-2', title: 'UI consuming migration', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', dependsOn: ['dep-1'], cwd: dir },
  );

  h.emitStatus('card-2', 'backlog', 'todo');
  await waitUntil(() => h.getIntegration('card-2')?.run?.phase === 'blocked_by_dependencies');
  assert.equal(h.getIntegration('card-2').run.blockedBy[0].id, 'dep-1');
  assert.equal(startedCards.length, 0);

  // Completing dep-1 settles it to done and unblocks card-2
  await h.host.tasks.setStatus('dep-1', 'done', 'user');
  await waitUntil(() => h.getCard('card-2').status === 'done');
  assert.ok(startedCards.includes('card-2:role'));
  assert.ok(startedCards.includes('card-2:lead'));
});

test('two consecutive lead gates both run (stageGateVerdict resets per stage), rework jumps to reworkToStageId and activates on_rework stage', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-gates-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const wf = compileStagesToWorkflow(
    { name: 'Two Gate Pipeline' },
    [
      {
        id: 'draft',
        title: 'Draft solution',
        mode: 'single',
        role: 'developer',
        readOnly: false,
        prompt: 'Write draft',
        when: { type: 'always' },
        gate: 'lead',
        reworkToStageId: 'draft',
      },
      {
        id: 'rework-audit',
        title: 'Extra check on rework',
        mode: 'single',
        role: 'reviewer',
        readOnly: true,
        prompt: 'Check rework',
        when: { type: 'on_rework' },
        gate: 'none',
      },
      {
        id: 'verify',
        title: 'Final verify',
        mode: 'single',
        role: 'reviewer',
        readOnly: true,
        prompt: 'Verify draft',
        when: { type: 'always' },
        gate: 'lead',
        reworkToStageId: 'draft',
      },
    ],
  );

  const trace = [];
  let verifyGateCalls = 0;
  const h = createHarness(t, {
    team: writeCapableTeam,
    workflows: [{ id: 'wf-gates', draftId: 'wf', revision: 1, workflow: wf }],
    roleRunner: async ({ stage, role, isLeadCheck, onVerdict }) => {
      trace.push(`${stage.id}:${role.name}:${isLeadCheck ? 'gate' : 'work'}`);
      if (isLeadCheck) {
        if (stage.id === 'verify-gate') {
          verifyGateCalls += 1;
          if (verifyGateCalls === 1) {
            onVerdict?.({ decision: 'rework', reason: 'Need missing test in draft' });
            return { text: 'rework please', usedTokens: 20 };
          }
        }
        onVerdict?.({ decision: 'accept', reason: 'Accepted' });
      }
      return { text: `Done ${stage.id}`, usedTokens: 25 };
    },
  });
  await h.ext.start(h.host);

  h.addCard(
    { id: 'card-gates', title: 'Gate isolation test', status: 'backlog' },
    { teamRevisionId: 'team-r1', pipelineId: 'wf-gates', policy: 'auto', maxReworkRounds: 2, cwd: dir },
  );
  await h.ext.handleAction({ action: 'start', taskId: 'card-gates' });

  await waitUntil(() => h.getCard('card-gates').status === 'done');

  // Round 1: draft + draft-gate (accept) -> skips rework-audit -> verify + verify-gate (rework -> jumps back to draft, round=2)
  // Round 2: draft + draft-gate (accept) -> runs rework-audit (round > 1!) -> verify + verify-gate (accept) -> done
  assert.deepEqual(trace, [
    'draft:developer:work',
    'draft-gate:lead:gate',
    'verify:reviewer:work',
    'verify-gate:lead:gate',
    'draft:developer:work',
    'draft-gate:lead:gate',
    'rework-audit:reviewer:work',
    'verify:reviewer:work',
    'verify-gate:lead:gate',
  ]);
});

test('write-capable team with policy=auto settles to done via record-external-outcome and writes artifacts & PROJECT_MEMORY without mutating description', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-auto-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const originalDesc = 'Implement feature X cleanly without touching description field.';
  const h = createHarness(t, {
    team: writeCapableTeam,
    roleRunner: async ({ isLeadCheck, onVerdict }) => {
      if (isLeadCheck) {
        onVerdict?.({ decision: 'accept', reason: 'All criteria met for write team' });
        return { text: 'Accepted cleanly', usedTokens: 30 };
      }
      return { text: 'Feature X implemented and verified.', usedTokens: 120 };
    },
  });
  await h.ext.start(h.host);

  h.addCard(
    { id: 'card-write', title: 'Feature X', description: originalDesc, status: 'todo' },
    {
      teamRevisionId: 'team-r1',
      pipelineId: 'preset:quick',
      policy: 'auto',
      criteria: 'Tests pass',
      cwd: dir,
    },
  );
  h.emitStatus('card-write', 'backlog', 'todo');
  await waitUntil(() => h.getCard('card-write').status === 'done');

  // Settled via official record-external-outcome API
  assert.equal(h.appliedActions.length, 1);
  assert.equal(h.appliedActions[0].kind, 'record-external-outcome');
  assert.equal(h.appliedActions[0].result, 'succeeded');
  assert.equal(h.appliedActions[0].taskId, 'card-write');

  // Card description remained completely clean (not polluted with run logs)
  assert.equal(h.getCard('card-write').description, originalDesc);

  // Full artifacts exist in .dsh/cards/<id>/ and PROJECT_MEMORY.md updated
  const cardDir = path.join(dir, '.dsh', 'cards', 'card-write');
  const files = await readdir(cardDir);
  assert.equal(files.length, 1);
  const artifactContent = await readFile(path.join(cardDir, files[0]), 'utf8');
  assert.match(artifactContent, /Feature X implemented and verified\./);

  const memContent = await readFile(path.join(dir, '.dsh', 'PROJECT_MEMORY.md'), 'utf8');
  assert.match(memContent, /Feature X \(card-write\)/);
});

test('policy=review waits for human accept or rework, and rework restarts from requested stage with feedback', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const prompts = [];
  const h = createHarness(t, {
    team: writeCapableTeam,
    roleRunner: async ({ stage, role, prompt, isLeadCheck, onVerdict }) => {
      prompts.push({ stageId: stage.id, role: role.name, prompt });
      if (isLeadCheck) onVerdict?.({ decision: 'accept', reason: 'Stage ok' });
      return { text: `Output for ${stage.id}`, usedTokens: 40 };
    },
  });
  await h.ext.start(h.host);

  h.addCard(
    { id: 'card-rev', title: 'Review flow', status: 'backlog' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:feature', policy: 'review', cwd: dir },
  );

  await h.ext.handleAction({ action: 'start', taskId: 'card-rev' });
  await waitUntil(() => h.getIntegration('card-rev')?.run?.phase === 'waiting_review');
  assert.equal(h.getIntegration('card-rev').run.reviewPending, true);
  assert.equal(h.getCard('card-rev').status, 'running');

  // User sends card back to rework starting explicitly from 'implement' stage
  const promptsBeforeRework = prompts.length;
  await h.ext.handleAction({
    action: 'rework',
    taskId: 'card-rev',
    payload: { fromStageId: 'implement', instructions: 'Fix edge case in parser' },
  });
  await waitUntil(
    () => prompts.length > promptsBeforeRework && h.getIntegration('card-rev')?.run?.phase === 'waiting_review',
  );

  // Only implement + review (+ lead gate on review) ran, NOT analysis again
  const reworkTrace = prompts.slice(promptsBeforeRework).map((p) => p.stageId);
  assert.deepEqual(reworkTrace, ['implement', 'review', 'review-gate']);
  assert.match(prompts[promptsBeforeRework].prompt, /Fix edge case in parser/);

  // User accepts -> settles to done via record-external-outcome
  await h.ext.handleAction({ action: 'accept', taskId: 'card-rev', payload: { summary: 'Approved by user' } });
  assert.equal(h.getCard('card-rev').status, 'done');
  assert.equal(h.getIntegration('card-rev').run.phase, 'done');
  assert.equal(h.getIntegration('card-rev').run.reviewPending, false);
});

test('defaultRoleRunner registers global session-gated card_verdict & consult_teammate cleanly with strict restrict()', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-global-tools-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const globalTools = new Map();
  const projRegs = [];
  const sessionEvents = new Map();
  const traceStates = new Map();
  const applyAll = (session) => {
    const events = sessionEvents.get(session.id) ?? [];
    for (const reg of projRegs) {
      let state = reg.init();
      for (const ev of events) state = reg.apply(state, ev);
      traceStates.set(`${session.id}:${reg.key}`, state);
    }
  };
  const pushEv = (session, type, data) => {
    if (!sessionEvents.has(session.id)) sessionEvents.set(session.id, []);
    sessionEvents.get(session.id).push({ type, data, time: Date.now() });
    applyAll(session);
  };
  const restrictCalls = [];
  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const workflow = compileStagesToWorkflow(
    { name: 'Single Implement With Lead Gate' },
    [{ id: 'implement', title: 'Implement', mode: 'single', role: 'developer', prompt: 'Do work', gate: 'lead' }],
  );

  const taskBoard = {
    async apply(_reqId, action) {
      if (action.kind === 'record-external-outcome') {
        const card = tasks.get(action.taskId);
        if (card) card.status = action.result === 'succeeded' ? 'done' : 'failed';
      }
      return { tasks: [...tasks.values()] };
    },
    events: {
      onStatusChanged(cb) { statusListeners.add(cb); return () => statusListeners.delete(cb); },
      onExecutionSettled: () => () => {},
      onTaskDeleted: () => () => {},
    },
    snapshot: () => ({ tasks: [...tasks.values()] }),
  };

  const ctx = {
    workingDirectory: { defaultDirectory: dir },
    agentPresets: { async mount() {} },
    sessionProjections: {
      async register({ key, init, apply }) {
        const reg = { key, init, apply };
        projRegs.push(reg);
        return {
          stateOf: (session) => traceStates.get(`${session?.id}:${key}`) ?? init(),
          dispose() {},
        };
      },
      stateOf(session, key) {
        if (key === 'tokenUsage') return { totals: { outputTokens: 10 } };
        return traceStates.get(`${session?.id}:${key}`);
      },
    },
    tools: {
      register(def, opts) {
        if (globalTools.has(def.name)) throw new Error(`Tool ${def.name} is already registered`);
        globalTools.set(def.name, { def, opts });
        return () => globalTools.delete(def.name);
      },
    },
    agents: {
      async create({ sessionId, setup }) {
        const session = { id: sessionId };
        const agent = {
          session,
          followup() {
            pushEv(session, 'turn/start', {});
            queueMicrotask(async () => {
              const nonCardSession = { agent: { session: { id: 'ordinary-chat-session' } } };
              assert.equal(globalTools.get('studio_stage_result').opts.when(nonCardSession), false);
              assert.equal(globalTools.get('studio_consult_teammate').opts.when(nonCardSession), false);

              if (sessionId.includes('-lead-')) {
                assert.equal(globalTools.get('studio_stage_result').opts.when({ agent }), true);
                await globalTools.get('studio_stage_result').def.execute(
                  { pass: true, summary: 'All strict checks passed' },
                  { agent },
                );
                pushEv(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Lead accepted\nVERDICT: PASS' }] } });
                pushEv(session, 'turn/end', { reason: { kind: 'completed' } });
              } else if (sessionId.includes('-developer-')) {
                assert.equal(globalTools.get('studio_consult_teammate').opts.when({ agent }), true);
                const consult = await globalTools.get('studio_consult_teammate').def.execute(
                  { targetRole: 'reviewer', question: 'Check edge cases?' },
                  { agent },
                );
                assert.equal(consult.ok, true);
                assert.equal(consult.role, 'reviewer');
                assert.match(consult.answer, /Reviewed cleanly/);
                pushEv(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Implemented after consult' }] } });
                pushEv(session, 'turn/end', { reason: { kind: 'completed' } });
              } else {
                pushEv(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewed cleanly' }] } });
                pushEv(session, 'turn/end', { reason: { kind: 'completed' } });
              }
            });
          },
          cancel() {},
        };
        const restrictable = new Set(['read', 'glob', 'grep', ...globalTools.keys()]);
        const agentCtx = {
          agent,
          tools: {
            register() {
              throw new Error('local registration must not be needed when ctx.tools is provided');
            },
            view() {
              return { restrictableNames: restrictable };
            },
            restrict({ allow }) {
              for (const name of allow) {
                if (!restrictable.has(name)) {
                  throw new Error(`tools.restrict() names unknown global tool "${name}"`);
                }
              }
              restrictCalls.push({ sessionId, allow });
            },
          },
        };
        await setup(agentCtx);
        return { agent };
      },
    },
  };

  const { service } = createUnifiedService(t, {
    ctx,
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team: writeCapableTeam }],
    workflows: [{ id: 'wf-strict', draftId: 'wf-strict', revision: 1, workflow }],
  });
  await service.initialize();

  const ext = createBoardExtension({ ctx, service, taskBoard, pollIntervalMs: 5 });
  const host = {
    tasks: {
      list: () => [...tasks.values()],
      get: (id) => tasks.get(id),
      async setStatus(id, status) {
        const item = tasks.get(id);
        if (item) item.status = status;
      },
    },
    integration: {
      read: (id) => structuredClone(integrations.get(id) ?? {}),
      write: (id, payload) => {
        const copy = structuredClone(payload);
        integrations.set(id, copy);
        const item = tasks.get(id);
        if (item) item.integrations = { ...(item.integrations ?? {}), [EXTENSION_ID]: copy };
        return copy;
      },
    },
    events: taskBoard.events,
    publish() {},
  };

  await ext.start(host);
  assert.equal(globalTools.has('studio_stage_result'), true);
  assert.equal(globalTools.has('studio_consult_teammate'), true);

  tasks.set('card-strict', { id: 'card-strict', title: 'Strict tools card', description: '', status: 'backlog', workspaceId: 'ws1' });
  host.integration.write('card-strict', { teamRevisionId: 'team-r1', pipelineId: 'wf-strict', policy: 'auto', cwd: dir });
  await ext.handleAction({ action: 'start', taskId: 'card-strict' });
  await waitUntil(() => tasks.get('card-strict')?.status === 'done');

  const devCall = restrictCalls.find((c) => c.sessionId.includes('-developer-'));
  const consultCall = restrictCalls.find((c) => c.sessionId.includes('-reviewer-'));
  const gateCall = restrictCalls.find((c) => c.sessionId.includes('-lead-'));
  assert.ok(devCall && devCall.allow.includes('studio_consult_teammate'));
  assert.ok(!devCall.allow.includes('pwsh')); // filtered cleanly via restrictableNames instead of throwing
  assert.ok(consultCall && !consultCall.allow.includes('studio_consult_teammate'));
  assert.ok(gateCall && gateCall.allow.includes('studio_stage_result'));
  const strictRun = integrations.get('card-strict')?.run;
  assert.equal(strictRun?.consultations?.length, 1);
  assert.equal(strictRun.consultations[0].fromRole, 'developer');
  assert.equal(strictRun.consultations[0].toRole, 'reviewer');

  await ext.stop();
  await service.close();
  assert.equal(globalTools.size, 0);
});

test('index-next registers native board_intake tool that creates backlog/todo cards without legacy tags', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-intake-'));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });

  const cleanups = [];
  const toolsByName = new Map();
  let apiRoute = null;
  const boardTasks = new Map();
  const browserPeer = { principal: { kind: 'owner' } };

  const taskBoard = {
    async apply(_reqId, action) {
      if (action.kind === 'create') {
        const card = { id: action.id, ...structuredClone(action.input), updatedAt: Date.now() };
        boardTasks.set(card.id, card);
      }
      return { tasks: [...boardTasks.values()] };
    },
    events: {
      onStatusChanged: () => () => {},
      onExecutionSettled: () => () => {},
      onTaskDeleted: () => () => {},
    },
    registerExtension() { return () => {}; },
    snapshot: () => ({ tasks: [...boardTasks.values()] }),
  };

  const workspaceRegistry = {
    list: () => [{ id: 'ws-local', path: dir, title: 'Local Project', sessionIds: ['chat-s1'] }],
    create: async (p) => ({ id: 'ws-local', path: p }),
  };

  const ctx = {
    effect: (fn) => { cleanups.push(fn()); },
    storageDomain: {
      open: async (spec) => {
        if (spec?.name === 'team_studio' || spec?.layout === 'per-record') {
          const tables = new Map();
          return {
            table(name) {
              if (!tables.has(name)) tables.set(name, new Map());
              const table = tables.get(name);
              return { entries: () => table.entries(), keys: () => table.keys(), get: (k) => table.get(k), get size() { return table.size; }, put: async (k, v) => { table.set(k, structuredClone(v)); }, delete: async (k) => table.delete(k) };
            },
            close: async () => {},
          };
        }
        let state = initialState();
        return {
          global: { get: () => structuredClone(state), set: async (v) => { state = structuredClone(v); } },
          close: async () => {},
        };
      },
    },
    sessionProjections: {
      register: async () => ({ stateOf: () => ({}), dispose: async () => {} }),
      stateOf: (_session, key) => (key === 'title' ? 'Session Header Title' : undefined),
    },
    on: () => () => {},
    provide: () => {},
    get: (name) => (name === 'taskBoard' ? taskBoard : name === 'workspaceRegistry' ? workspaceRegistry : undefined),
    agentPresets: { register: async () => () => {}, composedPreset: () => undefined },
    tools: {
      register(def) {
        toolsByName.set(def.name, def);
        return () => toolsByName.delete(def.name);
      },
    },
    webServer: {
      register(def) {
        if (def.path === '/team-studio/api') apiRoute = def;
        return () => {};
      },
    },
    connection: { browserPeer, admit: () => ({ peer: browserPeer }) },
    llm: {
      listProviders: () => [{ id: 'test', name: 'Test' }],
      listModels: async () => [{ id: 'small', name: 'Small' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (v) => v,
    },
    workingDirectory: { defaultDirectory: dir },
    logger: { warn() {}, error() {} },
  };

  await applyNext(ctx);
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn?.();
  });

  const callHttp = async (action, input) => {
    const req = Readable.from([Buffer.from(JSON.stringify({ action, input }))]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json' };
    let code;
    let body;
    const res = {
      writeHead: (s) => { code = s; },
      end: (raw) => { body = JSON.parse(raw); },
    };
    await apiRoute.handler(req, res);
    return { code, body };
  };

  const draftRes = await callHttp('save_draft', {
    expectedRevision: 0,
    team: {
      name: 'Intake Squad',
      coordinator: { name: 'lead', provider: 'test', model: 'small', prompt: 'Coordinate', tools: [] },
      roles: [{ name: 'developer', provider: 'test', model: 'small', prompt: 'Build', tools: ['read'] }],
      policy: { mode: 'analysis' },
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 4, maxTotalTokens: 50000 },
    },
  });
  assert.equal(draftRes.code, 200);
  const pubRes = await callHttp('publish', { id: draftRes.body.value.id, expectedRevision: draftRes.body.value.revision });
  assert.equal(pubRes.code, 200);

  const intakeTool = toolsByName.get('board_intake');
  assert.ok(intakeTool);

  const teamsOut = await intakeTool.execute({ action: 'teams' }, { agent: { session: { id: 'chat-s1' } } });
  assert.equal(teamsOut.ok, true);
  assert.equal(teamsOut.teams[0].name, 'Intake Squad');
  assert.ok(teamsOut.pipelines.some((p) => p.id === 'preset:quick'));

  const created = await intakeTool.execute(
    {
      action: 'create',
      team: 'Intake Squad',
      pipelineId: 'preset:standard',
      status: 'backlog',
      prompt: 'Audit module structure cleanly',
      criteria: 'Clear written summary',
      auto: false,
    },
    { agent: { session: { id: 'chat-s1' } } },
  );
  assert.equal(created.ok, true);
  assert.equal(created.status, 'backlog');

  const card = boardTasks.get(created.cardId);
  assert.ok(card);
  assert.equal(card.description, 'Audit module structure cleanly');
  assert.ok(!/\[auto_mode:|\[max_rounds:|#team_studio/.test(card.description));
  assert.equal(card.integrations[EXTENSION_ID].teamRevisionId, pubRes.body.value.id);
  assert.equal(card.integrations[EXTENSION_ID].pipelineId, 'preset:standard');
  assert.equal(card.integrations[EXTENSION_ID].policy, 'review');

  const opened = await intakeTool.execute({ action: 'open' }, { agent: { session: { id: 'chat-s1' } } });
  assert.equal(opened.ok, true);
  assert.equal(opened.cardId, created.cardId);
  assert.equal(opened.status, 'backlog');
});

test('BUG-01 (Mode II): boardStudioApproval tracks blocking ask_user_question and waitingStateOf reads questions[0].question', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-b01-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tasks = new Map();
  const integrations = new Map();
  const statusListeners = new Set();
  const projRegs = [];
  const sessionEvents = new Map();
  const userQStates = new Map();
  const traceMap = new Map();

  const applyAll = (session) => {
    const evs = sessionEvents.get(session.id) ?? [];
    for (const reg of projRegs) {
      let s = reg.init();
      for (const ev of evs) s = reg.apply(s, ev);
      reg.states.set(session.id, s);
    }
  };
  const pushEv = (session, type, data) => {
    if (!sessionEvents.has(session.id)) sessionEvents.set(session.id, []);
    sessionEvents.get(session.id).push({ type, data, time: Date.now() });
    applyAll(session);
  };

  let releaseRole;
  let capturedSession = null;
  const ctx = {
    workingDirectory: { defaultDirectory: dir },
    agentPresets: { async mount() {} },
    sessionProjections: {
      async register({ key, init, apply }) {
        const reg = { key, init, apply, states: new Map() };
        projRegs.push(reg);
        return { stateOf: (session) => reg.states.get(session.id) ?? init(), dispose() {} };
      },
      stateOf(session, key) {
        if (key === 'userQuestions') return userQStates.get(session.id) ?? { active: [] };
        if (key === 'tokenUsage') return { totals: { outputTokens: 5 } };
        return traceMap.get(`${session?.id}:${key}`);
      },
    },
    agents: {
      async create({ sessionId }) {
        const session = { id: sessionId };
        capturedSession = session;
        return {
          agent: {
            session,
            followup() {
              pushEv(session, 'turn/start', {});
              new Promise((r) => { releaseRole = r; }).then(() => {
                pushEv(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Done after Q&A' }] } });
                pushEv(session, 'turn/end', { reason: { kind: 'completed' } });
              });
            },
            cancel() {},
          },
        };
      },
    },
  };
  const { service } = createUnifiedService(t, {
    ctx,
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team: writeCapableTeam }],
  });
  await service.initialize();
  const host = {
    tasks: {
      list: () => [...tasks.values()],
      get: (id) => tasks.get(id),
      async setStatus(id, s) { const item = tasks.get(id); if (item) item.status = s; },
    },
    integration: {
      read: (id) => structuredClone(integrations.get(id) ?? {}),
      write: (id, p) => {
        const cp = structuredClone(p);
        integrations.set(id, cp);
        if (tasks.get(id)) tasks.get(id).integrations = { [EXTENSION_ID]: cp };
        return cp;
      },
    },
    events: { onStatusChanged: (cb) => { statusListeners.add(cb); return () => statusListeners.delete(cb); }, onExecutionSettled: () => () => {}, onTaskDeleted: () => () => {} },
    publish() {},
  };

  const ext = createBoardExtension({
    ctx,
    service,
    taskBoard: { async apply(_req, a) { if (a.kind === 'record-external-outcome') tasks.get(a.taskId).status = 'done'; return { tasks: [...tasks.values()] }; } },
    pollIntervalMs: 5,
  });
  await ext.start(host);
  t.after(async () => { releaseRole?.(); await ext.stop(); });

  tasks.set('c-q', { id: 'c-q', title: 'Mode II question test', status: 'backlog', workspaceId: 'ws' });
  host.integration.write('c-q', { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'review', cwd: dir });
  await ext.handleAction({ action: 'start', taskId: 'c-q' });
  await waitUntil(() => Boolean(capturedSession && releaseRole));

  pushEv(capturedSession, 'tool/call', {
    callId: 'bq-1',
    name: 'ask_user_question',
    arguments: JSON.stringify({ questions: [{ id: '1', question: 'Confirm production migration?' }] }),
  });
  await waitUntil(() => integrations.get('c-q')?.run?.phase === 'waiting_answer');
  assert.equal(integrations.get('c-q').run.waitingDetail?.question, 'Confirm production migration?');

  pushEv(capturedSession, 'tool/result', { message: { toolCallId: 'bq-1' } });
  await waitUntil(() => integrations.get('c-q')?.run?.phase === 'running');

  userQStates.set(capturedSession.id, { active: [{ callId: 'bq-2', state: 'open', questions: [{ id: '2', question: 'Choose schema?' }] }] });
  await waitUntil(() => integrations.get('c-q')?.run?.phase === 'waiting_answer');
  assert.equal(integrations.get('c-q').run.waitingDetail?.question, 'Choose schema?');

  releaseRole();
  await waitUntil(() => integrations.get('c-q')?.run?.phase === 'waiting_review');
});

test('BUG-05: Mode II artifacts and PROJECT_MEMORY.md exclude .dsh/ via .git/info/exclude keeping git status clean', async (t) => {
  const repoDir = await mkdtemp(path.join(tmpdir(), 'dsh-b05-git-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  await writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });

  const h = createHarness(t, {
    team: writeCapableTeam,
    roleRunner: async ({ isLeadCheck, onVerdict }) => {
      if (isLeadCheck) {
        onVerdict?.({ decision: 'accept', reason: 'Verified' });
        return { text: 'Lead accept', usedTokens: 15 };
      }
      return { text: 'Analyzed cleanly.', usedTokens: 20 };
    },
  });
  await h.ext.start(h.host);

  h.addCard(
    { id: 'card-git-clean', title: 'Keep git clean', status: 'backlog' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: repoDir },
  );
  await h.ext.handleAction({ action: 'start', taskId: 'card-git-clean' });
  await waitUntil(() => h.getCard('card-git-clean').status === 'done');

  const excludeRaw = await readFile(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8');
  assert.match(excludeRaw, /\.dsh\//);
  const memRaw = await readFile(path.join(repoDir, '.dsh', 'PROJECT_MEMORY.md'), 'utf8');
  assert.match(memRaw, /card-git-clean/);
  const statusOut = execFileSync('git', ['status', '--short'], { cwd: repoDir, encoding: 'utf8' }).trim();
  assert.equal(statusOut, '', 'expected .git/info/exclude to keep git status completely clean');
});

test('BUG-09: Standalone hides board_intake when taskBoard is absent, avoids preset:standard in schema, and errors gracefully', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-b09-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cleanups = [];
  const regs = new Map();
  let hasBoard = false;

  const ctx = {
    effect: (fn) => { cleanups.push(fn()); },
    storageDomain: {
      open: async () => {
        let state = initialState();
        const tables = new Map();
        return {
          table: (name) => {
            if (!tables.has(name)) tables.set(name, new Map());
            const table = tables.get(name);
            return { entries: () => table.entries(), keys: () => table.keys(), get: (k) => table.get(k), get size() { return table.size; }, put: async (k, v) => { table.set(k, structuredClone(v)); }, delete: async (k) => table.delete(k) };
          },
          global: { get: () => structuredClone(state), set: async (v) => { state = structuredClone(v); } },
          close: async () => {},
        };
      },
    },
    sessionProjections: { register: async () => ({ stateOf: () => ({}), dispose: async () => {} }) },
    on: () => () => {},
    provide: () => {},
    get: (name) => (name === 'taskBoard' && hasBoard ? { registerExtension: () => () => {}, snapshot: () => ({ tasks: [] }), apply: async () => ({ tasks: [] }) } : undefined),
    agentPresets: { register: async () => () => {}, composedPreset: () => undefined },
    tools: {
      register(def, opts) {
        regs.set(def.name, { def, opts });
        return () => regs.delete(def.name);
      },
    },
    webServer: { register: () => () => {} },
    connection: { browserPeer: { principal: { kind: 'owner' } }, admit: () => ({ peer: {} }) },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}), resolveCallConfig: async (v) => v },
    workingDirectory: { defaultDirectory: dir },
    logger: { warn() {}, error() {} },
  };

  await applyNext(ctx);
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn?.();
  });

  const intakeReg = regs.get('board_intake');
  assert.ok(intakeReg);
  assert.equal(typeof intakeReg.opts?.when, 'function');
  assert.equal(intakeReg.opts.when(), false, 'board_intake must stay hidden when taskBoard is unavailable');
  assert.doesNotMatch(intakeReg.def.parameters.properties.pipelineId.description, /preset:standard/);

  const res = await intakeReg.def.execute({ action: 'create', prompt: 'Hello' }, { agent: { session: { id: 's1' } } });
  assert.equal(res.ok, false);
  assert.match(res.error, /TASK_BOARD_UNAVAILABLE/);

  hasBoard = true;
  assert.equal(intakeReg.opts.when(), true, 'board_intake becomes visible when taskBoard is available');
});

test('onTaskDeleted cleanly cancels recovery_required project-edit card, removes WorkItem/Run, clears WIP, and unblocks queued CWD writer', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-del-write-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const projectEditTeam = {
    ...writeCapableTeam,
    coordinatorMode: 'none',
    policy: { mode: 'project-edit' },
    roles: [
      { name: 'developer', provider: 'test', model: 'small', prompt: 'Write code', tools: ['read', 'write', 'edit'] },
    ],
  };

  let holdStarted = false;
  let releaseHold = null;
  t.after(() => releaseHold?.());

  const h = createHarness(t, {
    team: projectEditTeam,
    roleRunner: async ({ task, signal }) => {
      if (task.id === 'card-write-del') {
        holdStarted = true;
        await new Promise((_, reject) => {
          releaseHold = () => reject(new Error('Aborted by test cleanup'));
          if (signal?.aborted) {
            reject(new Error('Aborted'));
            return;
          }
          signal?.addEventListener('abort', () => reject(new Error('Interrupted by stop')), { once: true });
        });
      }
      return { text: `Completed ${task.id}`, usedTokens: 25 };
    },
  });
  await h.ext.start(h.host);

  h.addCard(
    { id: 'card-write-del', title: 'Running write card to delete', status: 'backlog' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir },
  );
  await h.ext.handleAction({ action: 'start', taskId: 'card-write-del' });
  await waitUntil(() => holdStarted && h.getIntegration('card-write-del')?.run?.active === true);

  // Queue a second write-capable card in the same CWD -> must hit cwd_conflict
  h.addCard(
    { id: 'card-write-next', title: 'Queued CWD card', status: 'todo' },
    { teamRevisionId: 'team-r1', pipelineId: 'preset:quick', policy: 'auto', cwd: dir },
  );
  h.emitStatus('card-write-next', 'backlog', 'todo');
  await waitUntil(() => h.getIntegration('card-write-next')?.run?.wipKind === 'cwd_conflict');

  const delItem = h.service.store.list('items').find((it) => it.externalTaskId === 'card-write-del');
  assert.ok(delItem?.activeRunId, 'Expected WorkItem and activeRunId before deletion');
  const delRunId = delItem.activeRunId;

  // Delete the running write-capable card -> must escape recovery_required, delete WorkItem/Run, clear WIP, and unblock card-write-next
  await h.deleteCard('card-write-del');

  await waitUntil(() => h.getCard('card-write-next')?.status === 'done');

  assert.equal(
    h.service.store.list('items').some((it) => it.id === delItem.id || it.externalTaskId === 'card-write-del'),
    false,
    'Deleted card WorkItem must be removed from StudioStore',
  );
  assert.equal(
    Boolean(h.service.store.table('runs').get(delRunId)),
    false,
    'Deleted card Run must be removed from StudioStore',
  );
  const lastCatalog = h.publishedPayloads.at(-1);
  const activeProjectTotal = Object.values(lastCatalog?.wip?.activeByProject ?? {}).reduce((a, b) => a + b, 0);
  assert.equal(activeProjectTotal, 0, 'wip.activeByProject must return to 0 after deletion and completion');
});
