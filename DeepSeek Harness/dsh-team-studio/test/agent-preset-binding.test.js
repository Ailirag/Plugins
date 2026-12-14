import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { contentHash, validateTeamNext } from '../definitions.js';
import { StudioStore, initialState } from '../store.js';
import { StudioService } from '../studio-service.js';
import { createBoardExtension, resolveStageAgentPolicy } from '../board-extension.js';
import { build1cTeamTemplate, createTeamEditor, teamEditorChanges, teamEditorText } from '../client-team-editor.js';
import { createUnifiedService } from './helpers/unified-board-harness.js';

const ALL_MOCK_TOOLS = [
  'read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'pwsh', 'bash',
  'ask_user_question', 'skill',
  'subagent', 'subagent_fork', 'workflow',
  'gt_yandex_tracker', 'gt_yandex_wiki', 'gt_onec_docs', 'gt_1c_preflight',
  'mcp__onec-lite__search', 'mcp__gt-bsl-ls__check_bsl',
  'mcp__gt-testit-read__list', 'mcp__gt-testit-write__create_case',
];

function makeRole(name, overrides = {}) {
  return {
    name,
    provider: 'grandtrade',
    model: 'yandex-deepseek-flash',
    tools: ['read', 'glob', 'grep'],
    prompt: `Instructions for ${name}`,
    ...overrides,
  };
}

test('definitions: roleSchema preserves plain team hash and validates optional agentPreset', () => {
  const plain = validateTeamNext({
    name: 'Plain team',
    coordinator: makeRole('lead'),
    roles: [makeRole('analyst')],
    policy: { mode: 'analysis' },
    limits: { maxSteps: 24, timeoutSeconds: 180, maxMessages: 24, maxParallel: 3, maxAttempts: 1, maxTokens: 8192 },
  });
  assert.equal('agentPreset' in plain.coordinator, false);
  assert.equal('agentPreset' in plain.roles[0], false);
  const hash1 = contentHash(plain);
  assert.equal(typeof hash1, 'string');

  const withPreset = validateTeamNext({
    name: '1C team',
    coordinator: makeRole('lead', { agentPreset: 'gt-1c-lead-analyst' }),
    roles: [makeRole('developer', { agentPreset: 'gt-1c-developer', tools: ['read', 'glob', 'grep', 'write', 'edit'] })],
    policy: { mode: 'project-edit' },
    limits: { maxSteps: 24, timeoutSeconds: 180, maxMessages: 24, maxParallel: 3, maxAttempts: 1, maxTokens: 8192 },
  });
  assert.equal(withPreset.coordinator.agentPreset, 'gt-1c-lead-analyst');
  assert.equal(withPreset.roles[0].agentPreset, 'gt-1c-developer');

  assert.throws(() => validateTeamNext({
    name: 'Invalid preset',
    coordinator: makeRole('lead', { agentPreset: 'bad preset / path' }),
    roles: [makeRole('analyst')],
    policy: { mode: 'analysis' },
    limits: { maxSteps: 24, timeoutSeconds: 180, maxMessages: 24, maxParallel: 3, maxAttempts: 1, maxTokens: 8192 },
  }));
});

test('studio-service: catalog exposes filtered agentPresets from ctx.agentPresets.list()', async (t) => {
  let persisted = initialState();
  const store = new StudioStore({
    global: { get: () => structuredClone(persisted), set: async v => { persisted = structuredClone(v); } },
  });
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    agentPresets: {
      composedPreset: () => undefined,
      list: async () => [
        { id: 'standard', name: 'Standard', order: 0 },
        { id: 'team-studio-managed', name: 'Internal', order: 1 },
        { id: 'gt-1c-broken', name: 'Broken', broken: 'missing dep', order: 5 },
        { id: 'gt-1c-analyst', name: '1С · Аналитик', description: 'ТЗ и Вики', order: 20 },
        { id: 'gt-1c-developer', name: '1С · Разработчик', description: 'BSL и CFE', order: 22 },
      ],
    },
    workingDirectory: { defaultDirectory: process.cwd() },
    llm: {
      listProviders: () => [{ id: 'grandtrade', name: 'GrandTrade LLM' }],
      listModels: async () => [{ id: 'yandex-deepseek-flash', name: 'DeepSeek 4.1 Flash' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async v => v,
    },
    logger: { error() {}, warn() {} },
  };
  const service = await new StudioService(ctx, { store, trace: null, legacyAnalysisForTests: true }).initialize();
  t.after(() => service.close());

  const catalog = await service.operate('catalog', {}, 'user');
  const ids = (catalog.agentPresets ?? []).map(p => p.id);
  assert.deepEqual(ids, ['standard', 'gt-1c-analyst', 'gt-1c-developer']);
});

test('board-extension: resolveStageAgentPolicy keeps standard allowlist and enforces deny + guards for custom presets', () => {
  const stdPolicy = resolveStageAgentPolicy(makeRole('analyst'), { readOnly: true }, 'analysis', { availableTools: ALL_MOCK_TOOLS });
  assert.equal(stdPolicy.presetId, 'standard');
  assert.equal(stdPolicy.restrictMode, 'allow');
  assert.deepEqual(stdPolicy.allow, ['read', 'glob', 'grep']);

  const ro1c = resolveStageAgentPolicy(
    makeRole('analyst', { agentPreset: 'gt-1c-analyst', tools: ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'] }),
    { readOnly: true },
    'project-edit',
    { availableTools: ALL_MOCK_TOOLS },
  );
  assert.equal(ro1c.presetId, 'gt-1c-analyst');
  assert.equal(ro1c.restrictMode, 'deny');
  assert.equal(ro1c.isReadOnlyStage, true);
  for (const blocked of ['write', 'edit', 'apply_patch', 'pwsh', 'bash', 'subagent', 'subagent_fork', 'workflow', 'mcp__gt-testit-write__create_case']) {
    assert.ok(ro1c.deny.includes(blocked), `expected ${blocked} in RO deny`);
  }
  for (const allowed of ['read', 'glob', 'grep', 'skill', 'gt_yandex_tracker', 'mcp__onec-lite__search', 'mcp__gt-testit-read__list']) {
    assert.ok(!ro1c.deny.includes(allowed), `did not expect ${allowed} in RO deny`);
  }

  const edit1c = resolveStageAgentPolicy(
    makeRole('developer', { agentPreset: 'gt-1c-developer', tools: ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'] }),
    { readOnly: false },
    'project-edit',
    { availableTools: ALL_MOCK_TOOLS },
  );
  assert.equal(edit1c.restrictMode, 'deny');
  assert.equal(edit1c.isReadOnlyStage, false);
  assert.ok(!edit1c.deny.includes('write'));
  assert.ok(!edit1c.deny.includes('edit'));
  assert.ok(!edit1c.deny.includes('apply_patch'));
  assert.ok(edit1c.deny.includes('pwsh'));
  assert.ok(edit1c.deny.includes('bash'));
  assert.ok(edit1c.deny.includes('subagent'));

  const trusted1c = resolveStageAgentPolicy(
    makeRole('developer', { agentPreset: 'gt-1c-developer', tools: ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'] }),
    { readOnly: false },
    'trusted-exec',
    { availableTools: ALL_MOCK_TOOLS },
  );
  assert.ok(!trusted1c.deny.includes('pwsh'));
  assert.ok(trusted1c.deny.includes('subagent'));
});

async function runMockBoardStage(t, { team, pipelineId = 'preset:feature', mountImpl }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-preset-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const integrations = new Map([['card-1', {
    teamRevisionId: 'team-r1',
    pipelineId,
    policy: 'auto',
    criteria: 'All checks pass',
    cwd: dir,
  }]]);
  const tasks = new Map([['card-1', {
    id: 'card-1',
    title: 'ONE-5764 test',
    description: 'Check preset binding',
    status: 'ready',
    workspaceId: 'ws',
    integrations: { 'team-studio': integrations.get('card-1') },
  }]]);

  const mounts = [];
  const restrictions = [];
  const guards = [];
  const renamedTitles = [];
  const traceMap = new Map();
  const projRegs = [];
  const sessionEvents = new Map();

  const applyAll = (session) => {
    const events = sessionEvents.get(session.id) ?? [];
    for (const reg of projRegs) {
      let state = reg.init();
      for (const ev of events) state = reg.apply(state, ev);
      traceMap.set(`${session.id}:${reg.key}`, state);
    }
  };
  const pushEv = (session, type, data) => {
    if (!sessionEvents.has(session.id)) sessionEvents.set(session.id, []);
    sessionEvents.get(session.id).push({ type, data, time: Date.now() });
    applyAll(session);
  };

  const ctx = {
    get(name) {
      if (name === 'sessionTitle') {
        return {
          async rename(session, title) {
            renamedTitles.push({ sessionId: session.id, title });
          },
        };
      }
      return undefined;
    },
    workingDirectory: { defaultDirectory: dir },
    logger: { warn() {}, error() {} },
    agentPresets: {
      async mount(agentCtx, id) {
        if (mountImpl) await mountImpl(agentCtx, id);
        mounts.push(id);
      },
    },
    sessionProjections: {
      async register({ key, init, apply }) {
        const reg = { key, init, apply };
        projRegs.push(reg);
        return { stateOf: (session) => traceMap.get(`${session.id}:${key}`) ?? init(), dispose() {} };
      },
      stateOf(session, key) {
        if (key === 'userQuestions') return { active: [] };
        if (key === 'tokenUsage') return { totals: { outputTokens: 10 } };
        return traceMap.get(`${session?.id}:${key}`);
      },
    },
    agents: {
      async create({ sessionId, setup }) {
        const session = { id: sessionId };
        const roleGuards = [];
        const agentCtx = {
          agent: { id: sessionId },
          tools: {
            register() {},
            view: () => ({ restrictableNames: new Set(ALL_MOCK_TOOLS) }),
            restrict(arg) { restrictions.push({ sessionId, arg }); },
            guard(fn) { roleGuards.push(fn); guards.push({ sessionId, fn }); },
          },
        };
        if (setup) await setup(agentCtx);
        return {
          agent: {
            session,
            followup() {
              pushEv(session, 'turn/start', {});
              queueMicrotask(() => {
                pushEv(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Stage done' }] } });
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
    teams: [{ id: 'team-r1', draftId: 'team', revision: 1, team }],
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
        if (tasks.get(id)) tasks.get(id).integrations = { 'team-studio': cp };
        return cp;
      },
    },
    events: {
      onStatusChanged: () => () => {},
      onExecutionSettled: () => () => {},
      onTaskDeleted: () => () => {},
    },
    publish() {},
  };

  const ext = createBoardExtension({
    ctx,
    service,
    taskBoard: { async apply(_req, a) { if (a.kind === 'record-external-outcome') tasks.get(a.taskId).status = 'done'; return { tasks: [...tasks.values()] }; } },
    pollIntervalMs: 5,
  });
  await ext.start(host);
  t.after(() => ext.stop());
  const actionRes = await ext.handleAction({ taskId: 'card-1', action: 'start', payload: {} });
  if (actionRes?.ok === false) {
    throw new Error(`handleAction(start) failed: ${JSON.stringify(actionRes)}`);
  }

  for (let i = 0; i < 100; i++) {
    const extState = integrations.get('card-1');
    if (extState?.run?.phase && ['done', 'failed', 'waiting_review', 'paused'].includes(extState.run.phase)) break;
    await new Promise(r => setTimeout(r, 20));
  }
  return { mounts, restrictions, guards, renamedTitles, finalExt: integrations.get('card-1') };
}

test('board-extension: executes plain team, 1C preset team, mixed team, and missing preset fallback cleanly', async (t) => {
  // 1. Plain team: mounts standard and restricts via allow
  const plainRes = await runMockBoardStage(t, {
    pipelineId: 'preset:quick',
    team: {
      name: 'Plain',
      coordinatorMode: 'none',
      coordinator: makeRole('lead'),
      roles: [makeRole('executor', { tools: ['read', 'glob', 'grep'] })],
      policy: { mode: 'analysis' },
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 10, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
    },
  });
  assert.deepEqual(plainRes.mounts, ['standard']);
  assert.ok(plainRes.restrictions[0].arg.allow, 'plain team must use strict allow');
  assert.equal(plainRes.restrictions[0].arg.allow.includes('skill'), false);
  assert.equal(plainRes.renamedTitles.length, 1);
  assert.equal(plainRes.renamedTitles[0].title, '[executor] ONE-5764 test');

  // 2. Mixed 1C + standard team on preset:feature (analysis RO -> implement RW -> review RO)
  const mixedRes = await runMockBoardStage(t, {
    pipelineId: 'preset:feature',
    team: {
      name: 'Mixed 1C',
      coordinatorMode: 'none',
      coordinator: makeRole('lead'),
      roles: [
        makeRole('analyst', { agentPreset: 'gt-1c-analyst', tools: ['read', 'glob', 'grep'] }),
        makeRole('developer', { agentPreset: 'gt-1c-developer', tools: ['read', 'glob', 'grep', 'write', 'edit'] }),
        makeRole('reviewer', { tools: ['read', 'glob', 'grep'] }),
      ],
      policy: { mode: 'project-edit' },
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 10, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
    },
  });
  assert.deepEqual(mixedRes.mounts, ['gt-1c-analyst', 'gt-1c-developer', 'standard']);
  // Stage 1: analyst (RO, deny mode)
  assert.ok(mixedRes.restrictions[0].arg.deny.includes('write'));
  assert.ok(mixedRes.restrictions[0].arg.deny.includes('mcp__gt-testit-write__create_case'));
  assert.equal(mixedRes.restrictions[0].arg.deny.includes('skill'), false);
  // Guard on analyst allows skill/onec-lite and blocks write/write-mcp/subagent
  const analystGuard = mixedRes.guards[0].fn;
  assert.equal(analystGuard({ name: 'skill' }), undefined);
  assert.equal(analystGuard({ name: 'mcp__onec-lite__search' }), undefined);
  assert.match(analystGuard({ name: 'write' }), /not permitted/);
  assert.match(analystGuard({ name: 'mcp__gt-testit-write__create_case' }), /not permitted/);
  assert.match(analystGuard({ name: 'subagent' }), /not permitted/);
  // Stage 2: developer (RW project-edit, deny mode)
  assert.equal(mixedRes.restrictions[1].arg.deny.includes('write'), false);
  assert.equal(mixedRes.restrictions[1].arg.deny.includes('edit'), false);
  assert.ok(mixedRes.restrictions[1].arg.deny.includes('pwsh'));
  // Stage 3: reviewer (standard, strict allow mode)
  assert.deepEqual(mixedRes.restrictions[2].arg.allow, ['read', 'glob', 'grep']);

  // 3. Missing preset falls back safely to standard + strict allow
  const fallbackRes = await runMockBoardStage(t, {
    pipelineId: 'preset:quick',
    team: {
      name: 'Fallback',
      coordinatorMode: 'none',
      coordinator: makeRole('lead'),
      roles: [makeRole('executor', { agentPreset: 'gt-1c-removed', tools: ['read', 'glob', 'grep'] })],
      policy: { mode: 'analysis' },
      limits: { maxSteps: 20, timeoutSeconds: 60, maxMessages: 10, maxParallel: 2, maxAttempts: 1, maxTokens: 4096 },
    },
    mountImpl: async (_ctx, id) => {
      if (id === 'gt-1c-removed') throw new Error('Unknown agent preset: gt-1c-removed');
    },
  });
  assert.deepEqual(fallbackRes.mounts, ['standard']);
  assert.ok(fallbackRes.restrictions[0].arg.allow, 'fallback must restore strict allow');
});

// UI tests for TeamEditor preset selector and build1cTeamTemplate
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== false && x != null) });
function all(tree, predicate) { return !tree || typeof tree !== 'object' ? [] : [...(predicate(tree) ? [tree] : []), ...tree.children.flatMap(child => all(child, predicate))]; }
const find = (tree, predicate) => all(tree, predicate)[0];
const text = tree => typeof tree === 'object' ? tree.children.map(text).join(' ') : String(tree);

test('UI: TeamEditor selects/clears agentPreset per role, updates badge & save payload, and build1cTeamTemplate builds valid 1C team', async () => {
  const slots = [];
  let cursor = 0;
  const calls = [];
  const React = {
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], v => { slots[i] = v; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
  };
  const t = key => teamEditorText.ru[key] ?? key;
  const helpers = {
    clone: structuredClone,
    routes: data => data.models.flatMap(p => (p.models ?? []).map(m => ({ provider: p.id, model: m.id, label: `${p.name}: ${m.name}` }))),
    field: (label, value, cb, props = {}) => h('label', null, label, h('input', { value, ...props, onChange: e => cb(e.target.value) })),
    area: (label, value, cb, props = {}) => h('label', null, label, h('textarea', { value, ...props, onChange: e => cb(e.target.value) })),
    choose: (label, value, choices, cb) => h('label', null, label, h('select', { value, onChange: e => cb(e.target.value) }, ...choices.map(c => h('option', { value: c.value }, c.label)))),
    button: (label, cb, props = {}) => h('button', { type: 'button', onClick: cb, ...props }, label),
  };

  const agentPresets = [
    { id: 'standard', name: 'Standard' },
    { id: 'gt-1c-lead-analyst', name: '1С · Лид анализа' },
    { id: 'gt-1c-analyst', name: '1С · Аналитик' },
    { id: 'gt-1c-developer', name: '1С · Разработчик' },
    { id: 'gt-1c-lead-dev', name: '1С · Лид разработки' },
    { id: 'gt-1c-qa', name: '1С · QA' },
  ];
  const models = [{ id: 'grandtrade', name: 'GrandTrade LLM', models: [{ id: 'yandex-deepseek-flash', name: 'DeepSeek 4.1 Flash' }] }];
  const data = { models, agentPresets, teamRevisions: [] };

  const initialTeam = {
    name: 'Моя команда',
    coordinatorMode: 'gatekeeper',
    coordinator: makeRole('lead'),
    roles: [makeRole('developer', { tools: ['read', 'glob', 'grep', 'write', 'edit'] })],
    policy: { mode: 'project-edit' },
    limits: { maxSteps: 40, timeoutSeconds: 600, maxMessages: 20, maxParallel: 3, maxAttempts: 1, maxTokens: 8192 },
  };
  let props = {
    record: { id: 'draft-1', revision: 1, team: structuredClone(initialTeam) },
    dirty: false,
    busy: false,
    data,
    setRecord: v => { props.record = v; },
    setDirty: v => { props.dirty = v; },
    reload: async () => {},
    work: fn => fn(),
  };
  const Component = createTeamEditor({
    React, h, t, helpers,
    call: async (action, payload) => { calls.push({ action, payload }); return { id: payload.id ?? 'draft-1', revision: payload.expectedRevision + 1, team: payload.team }; },
  });
  const render = () => { cursor = 0; return Component(props); };

  // Select developer role
  let tree = render();
  find(tree, n => n.props['data-member-index'] === 0).props.onClick();
  tree = render();

  const select = find(tree, n => n.props['data-role-preset-select'] === 'true');
  assert.ok(select, 'preset select must render');
  assert.equal(select.props.value, '');
  assert.equal(find(tree, n => n.props['data-role-preset-badge']), undefined);

  // Pick gt-1c-developer
  select.props.onChange({ target: { value: 'gt-1c-developer' } });
  assert.equal(props.record.team.roles[0].agentPreset, 'gt-1c-developer');
  assert.equal(props.dirty, true);
  assert.ok(teamEditorChanges(props.record.team, initialTeam).includes('compositionChanged'));

  tree = render();
  const badge = find(tree, n => n.props['data-role-preset-badge'] === 'gt-1c-developer');
  assert.ok(badge, 'role card must display 1C preset badge');
  assert.match(text(badge), /1С · Разработчик/);

  // Save draft sends agentPreset
  await find(tree, n => n.type === 'button' && text(n) === teamEditorText.ru.saveDraft).props.onClick();
  assert.equal(calls[0].action, 'save_draft');
  assert.equal(calls[0].payload.team.roles[0].agentPreset, 'gt-1c-developer');

  // Switch back to Standard deletes agentPreset cleanly
  tree = render();
  find(tree, n => n.props['data-role-preset-select'] === 'true').props.onChange({ target: { value: '' } });
  assert.equal('agentPreset' in props.record.team.roles[0], false);

  // One-click 1C team template produces valid teamSchema team with 1C presets
  const oneCTeam = validateTeamNext(build1cTeamTemplate(data, { isRu: true }));
  assert.equal(oneCTeam.coordinator.agentPreset, 'gt-1c-lead-analyst');
  assert.equal(oneCTeam.roles.find(r => r.name === 'analyst').agentPreset, 'gt-1c-analyst');
  assert.equal(oneCTeam.roles.find(r => r.name === 'developer').agentPreset, 'gt-1c-developer');
  assert.equal(oneCTeam.roles.find(r => r.name === 'reviewer').agentPreset, 'gt-1c-lead-dev');
  assert.equal(oneCTeam.roles.find(r => r.name === 'qa').agentPreset, 'gt-1c-qa');
  assert.equal(oneCTeam.defaultPipelineId, 'preset:feature');
});
