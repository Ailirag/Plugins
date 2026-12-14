import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { StudioStore, initialState } from '../store.js';
import { StudioService, basicWorkflow } from '../studio-service.js';
import { validateTeamNext } from '../definitions.js';

const analysisTeam = () => validateTeamNext({
  name: 'Stage 5 Analysis Team',
  coordinator: { name: 'lead', provider: 'test', model: 'small', prompt: 'Coordinate and verify', tools: [] },
  roles: [{ name: 'reviewer', provider: 'test', model: 'small', prompt: 'Review independently', tools: [] }],
  policy: { mode: 'analysis' },
  limits: { maxSteps: 40, timeoutSeconds: 30, maxMessages: 10, maxParallel: 2, maxAttempts: 1, maxTokens: 2048 },
});

async function createFixture(t, opts = {}) {
  const hasRootDir = Object.prototype.hasOwnProperty.call(opts, 'rootDir');
  const rootDir = hasRootDir ? opts.rootDir : process.cwd();
  let persisted = initialState();
  const store = new StudioStore({
    global: {
      get: () => structuredClone(persisted),
      set: async value => { persisted = structuredClone(value); },
    },
  });
  const caller = { id: 'chat-save-item', model: { current: () => ({ provider: 'test', model: 'small' }) } };
  const fsResolveCalls = [];
  const ctx = {
    on: () => () => {},
    get: name => {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'small' }) };
      if (name === 'fs') {
        return {
          // Mirrors real DSH fs.resolve which calls file.startsWith(...) on the input path.
          resolve: async (file, options = {}) => {
            fsResolveCalls.push({ file, options });
            const expanded = file.startsWith('~') ? file : file;
            return { path: path.resolve(options.cwd ?? process.cwd(), expanded) };
          },
          processPath: target => target.path,
          stat: async () => ({ type: 'directory', version: 'fixture-dir' }),
        };
      }
      return undefined;
    },
    agents: { get: id => (id === caller.id ? caller : undefined) },
    tools: { executable: () => true },
    agentPresets: { composedPreset: () => undefined },
    workingDirectory: {
      defaultDirectory: process.cwd(),
      ensure: async () => rootDir,
    },
    llm: {
      listProviders: () => [{ id: 'test', name: 'Test' }],
      listModels: async () => [{ id: 'small', name: 'Small' }],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async value => value,
    },
    logger: { error() {}, warn() {} },
  };
  const service = await new StudioService(ctx, { store, trace: null, legacyAnalysisForTests: true }).initialize();
  service.driver.execute = async ({ node }) => ({ output: { pass: true, result: `Verified ${node.id}` }, artifacts: [] });
  t.after(() => service.close());

  const teamDraft = await store.saveTeam({ expectedRevision: 0, team: analysisTeam() });
  const teamRev = await service.operate('publish', { id: teamDraft.id, expectedRevision: teamDraft.revision }, 'user');
  const wfDraft = await store.saveWorkflow({ expectedRevision: 0, workflow: basicWorkflow() });
  const wfRev = await service.operate('publish_workflow', { id: wfDraft.id, expectedRevision: wfDraft.revision }, 'user');

  return { service, store, ctx, caller, teamRev, wfRev, fsResolveCalls };
}

test('save_item never crashes on undefined.startsWith and returns diagnostic errors for incomplete or invalid payloads', async t => {
  const f = await createFixture(t);

  // 1. Missing item object (empty input or flat fields without item wrapper)
  await assert.rejects(
    f.service.agentOperate('save_item', { expectedRevision: 0 }, f.caller),
    /INVALID_ITEM:.*?"item"/,
  );
  await assert.rejects(
    f.service.agentOperate('save_item', {
      expectedRevision: 0,
      title: 'Flat payload',
      description: 'Desc',
      criteria: 'Crit',
      cwd: process.cwd(),
      teamRevisionId: f.teamRev.id,
      workflowRevisionId: f.wfRev.id,
    }, f.caller),
    /INVALID_ITEM:.*?"item"/,
  );

  // 2. Missing item.cwd (the exact trigger for fs.resolve(undefined) -> undefined.startsWith)
  await assert.rejects(
    f.service.agentOperate('save_item', {
      expectedRevision: 0,
      item: {
        title: 'Stage 5 card without cwd',
        description: 'Run stage 5 workflow',
        criteria: 'All checks pass',
        teamRevisionId: f.teamRev.id,
        workflowRevisionId: f.wfRev.id,
      },
    }, f.caller),
    /INVALID_ITEM:.*?"item\.cwd"/,
  );

  // 3. Missing required string fields: title, description, criteria
  for (const field of ['title', 'description', 'criteria']) {
    const partial = {
      title: 'Valid title',
      description: 'Valid description',
      criteria: 'Valid criteria',
      cwd: process.cwd(),
      teamRevisionId: f.teamRev.id,
      workflowRevisionId: f.wfRev.id,
    };
    delete partial[field];
    await assert.rejects(
      f.service.agentOperate('save_item', { expectedRevision: 0, item: partial }, f.caller),
      new RegExp(`INVALID_ITEM:.*?"item\\.${field}"`),
    );
  }

  // 4. Non-string cwd and non-string git path fields
  await assert.rejects(
    f.service.agentOperate('save_item', {
      expectedRevision: 0,
      item: { title: 'Bad cwd type', description: 'D', criteria: 'C', cwd: 12345 },
    }, f.caller),
    /INVALID_ITEM:.*?"item\.cwd"/,
  );
  await assert.rejects(
    f.service.agentOperate('save_item', {
      expectedRevision: 0,
      item: { title: 'Bad git repoRoot', description: 'D', criteria: 'C', cwd: process.cwd(), git: { enabled: true, repoRoot: 42 } },
    }, f.caller),
    /INVALID_ITEM:.*?"item\.git\.repoRoot"/,
  );
  await assert.rejects(
    f.service.agentOperate('save_item', {
      expectedRevision: 0,
      item: { title: 'Bad git worktreeBaseDir', description: 'D', criteria: 'C', cwd: process.cwd(), git: { enabled: true, worktreeBaseDir: true } },
    }, f.caller),
    /INVALID_ITEM:.*?"item\.git\.worktreeBaseDir"/,
  );

  // None of the invalid payloads should have reached fs.resolve
  assert.equal(f.fsResolveCalls.length, 0);

  // 5. Direct user operate('save_item') also returns diagnostic field errors
  await assert.rejects(
    f.service.operate('save_item', { expectedRevision: 0 }, 'user'),
    /INVALID_ITEM:.*?"item"/,
  );
  await assert.rejects(
    f.service.operate('save_item', { expectedRevision: 0, item: { title: 'T', description: 'D', criteria: 'C', cwd: 'relative/path' } }, 'user'),
    /INVALID_ITEM:.*?"item\.cwd".*absolute/i,
  );
});

test('save_item rejects cleanly if initiating workingDirectory.ensure returns undefined', async t => {
  const f = await createFixture(t, { rootDir: undefined });
  await assert.rejects(
    f.service.agentOperate('save_item', {
      expectedRevision: 0,
      item: {
        title: 'Card with missing caller root',
        description: 'Desc',
        criteria: 'Crit',
        cwd: process.cwd(),
        teamRevisionId: f.teamRev.id,
        workflowRevisionId: f.wfRev.id,
      },
    }, f.caller),
    /INVALID_ITEM:.*working directory is unavailable/i,
  );
  assert.equal(f.fsResolveCalls.length, 0);
});

test('save_item with minimal valid payload for published workflow creates item and start_item runs it', async t => {
  const f = await createFixture(t);

  const created = await f.service.agentOperate('save_item', {
    expectedRevision: 0,
    item: {
      title: 'Stage 5 verification task',
      description: 'Execute published workflow for stage 5',
      criteria: 'Workflow completes with verified evidence',
      cwd: process.cwd(),
      teamRevisionId: f.teamRev.id,
      workflowRevisionId: f.wfRev.id,
    },
  }, f.caller);

  assert.ok(created.id);
  assert.equal(created.revision, 1);
  assert.equal(created.teamRevisionId, f.teamRev.id);
  assert.equal(created.workflowRevisionId, f.wfRev.id);
  assert.equal(created.originSessionId, f.caller.id);

  const started = await f.service.agentOperate('start_item', {
    id: created.id,
    expectedRevision: created.revision,
  }, f.caller);
  assert.ok(started.id);
  assert.equal(started.itemId, created.id);

  const finished = await f.service.waitFor(started.id, AbortSignal.timeout(3000));
  assert.equal(finished.status, 'succeeded');
});

test('boundary-qa fuzz matrix: all agentOperate and operate actions never throw raw TypeError/ReferenceError on dirty inputs', async t => {
  const f = await createFixture(t);
  const toolActions = [
    'catalog', 'save_draft', 'save_workflow', 'validate_workflow', 'save_item', 'move_item',
    'start_item', 'run_status', 'pause_run', 'resume_run', 'stop_run', 'artifacts',
    'artifact_get', 'send_run_message', 'assistant_status', 'legacy_status', 'self_test',
  ];
  const userActions = [
    'catalog', 'save_draft', 'publish', 'clone_team', 'delete_team', 'save_workflow',
    'publish_workflow', 'clone_workflow', 'delete_workflow', 'validate_workflow', 'save_item',
    'move_item', 'archive_item', 'restore_item', 'delete_item', 'archive_done', 'clear_archive',
    'start_item', 'cancel_item', 'accept_item', 'continue_item', 'run_status', 'pause_run',
    'resume_run', 'stop_run', 'decide', 'reconcile', 'artifacts', 'artifact_get',
    'send_run_message', 'assistant_start', 'assistant_status', 'assistant_apply', 'self_test',
    'save_board_layout', 'export_history', 'prune_history',
  ];
  const dirtyInputs = [
    ['undefined', undefined],
    ['null', null],
    ['empty', {}],
    ['array', []],
    ['string', 'not-an-object'],
    ['badIdNum', { id: 123, runId: 123, expectedRevision: 0 }],
    ['badNested', { expectedRevision: 0, team: 123, workflow: 123, item: 123, content: 123, cwd: 123 }],
  ];
  const rawCrashes = [];
  const isRawCrash = err => (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    /Cannot read properties|Cannot destructure|is not a function|ERR_INVALID_ARG_TYPE|Cannot convert undefined or null/i.test(String(err?.message ?? err))
  );

  for (const action of toolActions) {
    for (const [label, inp] of dirtyInputs) {
      try {
        await f.service.agentOperate(action, inp, f.caller);
      } catch (err) {
        if (isRawCrash(err)) rawCrashes.push({ surface: 'agentOperate', action, label, error: `${err.name}: ${err.message}` });
      }
    }
  }
  for (const action of userActions) {
    for (const [label, inp] of dirtyInputs) {
      try {
        await f.service.operate(action, inp, 'user');
      } catch (err) {
        if (isRawCrash(err)) rawCrashes.push({ surface: 'operate', action, label, error: `${err.name}: ${err.message}` });
      }
    }
  }
  assert.deepEqual(rawCrashes, []);
});
