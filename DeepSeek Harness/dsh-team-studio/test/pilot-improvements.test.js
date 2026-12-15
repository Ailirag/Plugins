import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionFirstDriver, upstreamSummaryText } from '../session-driver.js';
import { contentHash, executionSessionSchema } from '../definitions.js';
import { resolveStageAgentPolicy } from '../policy-tools.js';

test('P0-2: upstreamSummaryText preserves 12k artifact intact and explicitly marks 22k truncation with studio_read_artifact hint', () => {
  const medium = 'M'.repeat(12000);
  const resMedium = upstreamSummaryText({}, [{ id: 'art-med', type: 'design', title: 'Design', content: medium }]);
  assert.ok(resMedium.includes(medium), '12k artifact must be delivered intact without 6000-char silent cut');
  assert.ok(!resMedium.includes('[TRUNCATED:'));

  const large = 'A'.repeat(16000) + 'TAIL_MARKER_END_' + 'B'.repeat(5984);
  assert.equal(large.length, 22000);
  const resLarge = upstreamSummaryText({}, [{ id: 'art-big', type: 'spec', title: 'Spec', content: large }]);
  assert.ok(resLarge.includes('[TRUNCATED: показаны первые 16000 из 22000 символов'));
  assert.ok(resLarge.includes('studio_read_artifact({ id: "art-big", offset: 16000 })'));
});

test('P0-2: studio_read_artifact reads 22k artifact completely, isolates runs, and rejects dirty inputs cleanly', async () => {
  const registered = new Map();
  const largeContent = 'HEAD_'.repeat(3200) + 'UNIQUE_TAIL_VERIFICATION_TOKEN_' + 'Z'.repeat(5969);
  const artifacts = new Map([
    ['art-run1', { id: 'art-run1', runId: 'run-1', type: 'spec', title: 'Full Spec', content: largeContent }],
    ['art-other', { id: 'art-other', runId: 'run-2', type: 'spec', title: 'Other Run', content: 'SECRET_OTHER_RUN' }],
  ]);

  const driver = new SessionFirstDriver(
    {
      tools: {
        register: def => { registered.set(def.name, def); return () => {}; },
      },
      sessionProjections: { register: async () => ({}), stateOf: () => null },
    },
    {
      store: { getArtifact: id => artifacts.get(id) ?? null },
    },
  );
  await driver.initialize();

  const tool = registered.get('studio_read_artifact');
  assert.ok(tool, 'studio_read_artifact must be registered');

  const exec = { agent: { session: { id: 'card-abc-reviewer' } } };
  driver.activeStagesBySession.set('card-abc-reviewer', {
    runId: 'run-1',
    nodeId: 'review',
    attemptId: 'att-1',
  });

  // Boundary-qa dirty inputs -> structured INVALID_INPUT, zero raw TypeErrors
  for (const bad of [null, undefined, [], 'str', {}, { id: 123 }, { id: '   ' }, { id: 'art-run1', offset: -1 }, { id: 'art-run1', limit: 10 }, { id: 'art-run1', limit: 999999 }]) {
    const res = await tool.execute(bad, exec);
    assert.equal(res.ok, false);
    assert.match(res.error, /INVALID_INPUT/);
  }

  // Cross-run isolation
  const crossRun = await tool.execute({ id: 'art-other' }, exec);
  assert.equal(crossRun.ok, false);
  assert.match(crossRun.error, /ARTIFACT_NOT_FOUND/);

  // Full paginated read of 22k artifact
  const p1 = await tool.execute({ id: 'art-run1', offset: 0, limit: 16000 }, exec);
  assert.equal(p1.ok, true);
  assert.equal(p1.value.totalChars, largeContent.length);
  assert.equal(p1.value.hasMore, true);
  assert.equal(p1.value.nextOffset, 16000);
  assert.equal(p1.value.sha256, contentHash(largeContent));

  const p2 = await tool.execute({ id: 'art-run1', offset: p1.value.nextOffset, limit: 16000 }, exec);
  assert.equal(p2.ok, true);
  assert.equal(p2.value.hasMore, false);
  assert.equal(p1.value.content + p2.value.content, largeContent);
  assert.ok(p2.value.content.includes('UNIQUE_TAIL_VERIFICATION_TOKEN_'));
});

test('P0-3: custom preset read-only reviewer blocks pwsh/write/write-MCP while keeping read-only MCP and enforcing maxSteps', async () => {
  const policy = resolveStageAgentPolicy(
    { name: 'reviewer', agentPreset: 'gt-1c-reviewer', tools: ['read', 'glob', 'grep'] },
    { id: 'review', readOnly: true },
    'trusted-exec',
    {
      availableTools: ['read', 'glob', 'grep', 'write', 'edit', 'pwsh', 'mcp__vanessa__get_extension_list', 'mcp__vanessa_write__delete_doc'],
      extraTools: ['studio_stage_result', 'studio_read_artifact'],
    },
  );
  assert.equal(policy.restrictMode, 'deny');
  assert.ok(policy.deny.includes('pwsh'));
  assert.ok(policy.deny.includes('write'));
  assert.ok(policy.deny.includes('edit'));
  assert.ok(policy.deny.includes('mcp__vanessa_write__delete_doc'));
  assert.ok(!policy.deny.includes('mcp__vanessa__get_extension_list'), 'read-only MCP must remain available for reviewer');

  const guards = [];
  const driver = new SessionFirstDriver({ get: () => null }, {});
  await driver.configureSession({
    agent: {
      model: { select: async () => {} },
      ctx: {
        tools: {
          restrict: () => {},
          guard: fn => guards.push(fn),
        },
      },
      session: { id: 'card-1-reviewer' },
    },
    sessionId: 'card-1-reviewer',
    routeConfig: { provider: 'test', model: 'small' },
    permissionPreset: 'plan',
    stagePolicy: policy,
    roleName: 'reviewer',
    maxSteps: 2,
  });

  assert.equal(guards.length, 1);
  const guard = guards[0];
  assert.match(String(guard({ name: 'pwsh' })), /not permitted/);
  assert.match(String(guard({ name: 'mcp__vanessa_write__delete_doc' })), /not permitted/);
  assert.equal(guard({ name: 'mcp__vanessa__get_extension_list' }), undefined); // step 1
  assert.equal(guard({ name: 'read' }), undefined); // step 2
  assert.match(String(guard({ name: 'glob' })), /STEP_LIMIT_EXCEEDED/); // step 3 blocked
  assert.equal(guard({ name: 'studio_stage_result' }), undefined); // final submission still allowed
});

test('P0-3 & P1-6: waitForTurn enforces maxSteps and formats max-tokens clearly', async () => {
  let traceState = { running: true, turnSeq: 1, completedTurnSeq: 0, activitySeq: 1, toolCallCount: 9, writeToolCallCount: 0, lastText: '', error: null, route: { provider: 'test', model: 'small' } };
  let cancelled = false;
  const driver = new SessionFirstDriver({ get: () => null, sessionProjections: { stateOf: () => null } }, { pollIntervalMs: 5 });
  driver.readTraceState = () => traceState;

  await assert.rejects(
    driver.waitForTurn({
      entry: { id: 'e1', runId: 'r1', itemId: 'i1', nodeId: 'n1', role: 'reviewer', route: { provider: 'test', model: 'small' }, team: { limits: { maxSteps: 8, maxTokens: 8192 } } },
      agent: { session: { id: 'card-1' }, status: 'running', cancel: () => { cancelled = true; } },
      baselineTurnSeq: 0,
      baselineCompletedSeq: 0,
      timeoutMs: 5000,
      isReadOnly: true,
      maxSteps: 8,
    }),
    /STEP_LIMIT_EXCEEDED.*9\/8/,
  );
  assert.equal(cancelled, true);

  traceState = { running: false, turnSeq: 1, completedTurnSeq: 1, activitySeq: 2, toolCallCount: 1, writeToolCallCount: 0, lastText: '', error: 'max-tokens', route: { provider: 'test', model: 'small' } };
  await assert.rejects(
    driver.waitForTurn({
      entry: { id: 'e2', runId: 'r1', itemId: 'i1', nodeId: 'n1', role: 'tester', route: { provider: 'test', model: 'small' }, team: { limits: { maxSteps: 24, maxTokens: 8192 } } },
      agent: { session: { id: 'card-2' }, status: 'idle' },
      baselineTurnSeq: 0,
      baselineCompletedSeq: 0,
      timeoutMs: 5000,
      isReadOnly: true,
      maxSteps: 24,
    }),
    /MAX_TOKENS_REACHED.*maxTokens=8192/,
  );
});

test('P1-6 & P2-8: stage prompt guides studio_stage_result first and executionSessionSchema accepts roleSessionId + promptSha256', () => {
  const driver = new SessionFirstDriver({}, {});
  const prompt = driver.buildStagePrompt({
    run: { id: 'run-1', snapshot: { item: { title: 'T', description: 'D', criteria: 'C', context: { text: '', files: [] } }, workflow: { stages: [] } } },
    node: { id: 'review', label: 'Review', config: { requiredArtifacts: ['report'] } },
    item: { title: 'T', description: 'D', criteria: 'C', context: { text: '', files: [] } },
    team: { policy: { mode: 'analysis' }, coordinator: { name: 'lead' }, roles: [{ name: 'reviewer' }] },
    profile: { name: 'reviewer', title: 'Reviewer', prompt: 'Check strictly', tools: ['read'] },
    inputs: {},
    upstreamArtifacts: [],
    reused: false,
    isSingleExec: false,
    needsVerdict: true,
  });
  assert.ok(prompt.includes('Сначала зафиксируй итог/артефакты через studio_stage_result'));

  const parsed = executionSessionSchema.parse({
    sessionId: 'card-1-reviewer',
    rootSessionId: 'card-1-reviewer',
    roleSessionId: 'card-1-reviewer',
    nodeId: 'review',
    attemptId: 'att-1',
    inputHash: contentHash('in'),
    member: 'reviewer',
    role: 'reviewer',
    provider: 'test',
    model: 'small',
    promptLength: prompt.length,
    promptSha256: contentHash(prompt),
    boundAt: Date.now(),
  });
  assert.equal(parsed.roleSessionId, 'card-1-reviewer');
  assert.equal(parsed.promptLength, prompt.length);
  assert.equal(parsed.promptSha256, contentHash(prompt));
});
