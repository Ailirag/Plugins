import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWorkflow } from '../definitions.js';
import {
  BUILTIN_PIPELINES,
  builtinDraftIdForPreset,
  compileStagesToWorkflow,
  evaluateStageWhen,
  extractStagesFromWorkflow,
  isGenericStageRole,
  presetIdForDraftId,
  resolveRoleForStage,
  resolveRolesForStage,
  resolveTeamMemberProfile,
} from '../pipeline-recipes.js';

test('all builtin presets compile into valid strict workflows and round-trip stages', () => {
  assert.equal(BUILTIN_PIPELINES.length, 3);
  for (const preset of BUILTIN_PIPELINES) {
    const compiled = compileStagesToWorkflow({ name: preset.name, description: preset.description }, preset.stages);
    const validated = validateWorkflow(compiled);
    assert.equal(validated.name, preset.name);
    assert.ok(Array.isArray(validated.stages));
    assert.equal(validated.stages.length, preset.stages.length);

    const extracted = extractStagesFromWorkflow(validated);
    assert.deepEqual(extracted.map((s) => s.id), preset.stages.map((s) => s.id));
    assert.deepEqual(extracted.map((s) => s.mode), preset.stages.map((s) => s.mode));
    assert.deepEqual(extracted.map((s) => s.gate), preset.stages.map((s) => s.gate));
  }
});

test('extractStagesFromWorkflow derives stages from legacy DAG without stages field', () => {
  const legacyWorkflow = {
    name: 'Legacy DAG',
    nodes: [
      { id: 'start', type: 'start', label: 'Start', x: 0, y: 100, config: {} },
      { id: 'split', type: 'parallel', label: 'Council', x: 200, y: 100, config: {} },
      { id: 'r1', type: 'role', label: 'Analyst', x: 400, y: 50, config: { role: 'analyst', prompt: 'Analyze' } },
      { id: 'r2', type: 'role', label: 'Reviewer', x: 400, y: 150, config: { role: 'reviewer', prompt: 'Review' } },
      { id: 'join-1', type: 'join', label: 'Join', x: 600, y: 100, config: {} },
      { id: 'impl', type: 'role', label: 'Coder', x: 800, y: 100, config: { role: 'coder', prompt: 'Code' } },
      { id: 'gate', type: 'approval', label: 'Approve', x: 1000, y: 100, config: { prompt: 'Check' } },
      { id: 'end', type: 'end', label: 'End', x: 1200, y: 100, config: { verdict: 'succeeded' } },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'split', when: 'always' },
      { id: 'e2', source: 'split', target: 'r1', when: 'always' },
      { id: 'e3', source: 'split', target: 'r2', when: 'always' },
      { id: 'e4', source: 'r1', target: 'join-1', when: 'always' },
      { id: 'e5', source: 'r2', target: 'join-1', when: 'always' },
      { id: 'e6', source: 'join-1', target: 'impl', when: 'always' },
      { id: 'e7', source: 'impl', target: 'gate', when: 'always' },
      { id: 'e8', source: 'gate', target: 'end', when: 'always' },
    ],
  };

  const stages = extractStagesFromWorkflow(legacyWorkflow);
  assert.equal(stages.length, 2);
  assert.equal(stages[0].mode, 'parallel');
  assert.deepEqual(stages[0].roles, ['analyst', 'reviewer']);
  assert.equal(stages[1].role, 'coder');
  assert.equal(stages[1].gate, 'human');
});

test('resolveRoleForStage & resolveRolesForStage support aliases, non-colliding parallel roles, and card overrides', () => {
  const team = {
    coordinator: { name: 'lead', tools: ['read'] },
    roles: [
      { name: 'researcher', tools: ['read', 'glob'] },
      { name: 'coder', tools: ['read', 'write', 'edit'] },
      { name: 'qa', tools: ['read'] },
    ],
  };

  assert.equal(resolveRoleForStage('analyst', team), 'researcher');
  assert.equal(resolveRoleForStage('executor', team), 'coder');
  assert.equal(resolveRoleForStage('reviewer', team), 'qa');
  assert.equal(resolveRoleForStage('architect', team), 'lead');

  const parallelStage = {
    id: 'council',
    mode: 'parallel',
    role: 'analyst',
    roles: ['analyst', 'analyst', 'reviewer'],
    readOnly: true,
  };
  const parallelResolved = resolveRolesForStage(parallelStage, team);
  assert.equal(parallelResolved.length, 3);
  assert.deepEqual(new Set(parallelResolved), new Set(['researcher', 'coder', 'qa']));

  const overridden = resolveRolesForStage(
    { id: 'impl', mode: 'single', role: 'developer', readOnly: false },
    team,
    { impl: 'qa' },
  );
  assert.deepEqual(overridden, ['qa']);
});

test('evaluateStageWhen handles always, on_rework, contains, and not_contains', () => {
  assert.equal(evaluateStageWhen({ type: 'always' }, { round: 1, previousOutput: '' }), true);
  assert.equal(evaluateStageWhen({ type: 'on_rework' }, { round: 1, previousOutput: 'x' }), false);
  assert.equal(evaluateStageWhen({ type: 'on_rework' }, { round: 2, previousOutput: 'x' }), true);
  assert.equal(evaluateStageWhen({ type: 'contains', value: 'NEED_MIGRATION' }, { round: 1, previousOutput: 'Note: need_migration detected' }), true);
  assert.equal(evaluateStageWhen({ type: 'contains', value: 'NEED_MIGRATION' }, { round: 1, previousOutput: 'All clean' }), false);
  assert.equal(evaluateStageWhen({ type: 'not_contains', value: 'SKIP' }, { round: 1, previousOutput: 'proceed normally' }), true);
  assert.equal(evaluateStageWhen({ type: 'not_contains', value: 'SKIP' }, { round: 1, previousOutput: 'please skip this stage' }), false);
});

test('readOnly, lead gate, DAG round-trip without stages field, builtin draft IDs, and resolveTeamMemberProfile', () => {
  for (const preset of BUILTIN_PIPELINES) {
    const draftId = builtinDraftIdForPreset(preset.id);
    assert.ok(draftId);
    assert.equal(presetIdForDraftId(draftId), preset.id);
  }
  assert.equal(presetIdForDraftId('custom-flow'), null);

  const stages = [
    { id: 'analyze', title: 'Анализ', mode: 'single', role: 'analyst', roles: ['analyst'], readOnly: true, prompt: 'Read codebase', gate: 'none' },
    { id: 'council', title: 'Совет', mode: 'parallel', role: 'analyst', roles: ['analyst', 'reviewer'], readOnly: true, prompt: 'Review options', gate: 'none' },
    { id: 'build', title: 'Реализация', mode: 'single', role: 'developer', roles: ['developer'], readOnly: false, prompt: 'Implement change', gate: 'lead' },
  ];
  const compiled = compileStagesToWorkflow({ name: 'Strict Stage Flow' }, stages);
  const validated = validateWorkflow(compiled);

  assert.equal(validated.nodes.find((n) => n.id === 'analyze')?.config?.readOnly, true);
  assert.equal(validated.nodes.find((n) => n.id === 'council-1')?.config?.readOnly, true);
  assert.equal(validated.nodes.find((n) => n.id === 'council-2')?.config?.readOnly, true);
  assert.equal(validated.nodes.find((n) => n.id === 'build')?.config?.readOnly, undefined);

  const leadGate = validated.nodes.find((n) => n.id === 'build-lead-gate');
  assert.equal(leadGate?.type, 'role');
  assert.equal(leadGate?.config?.role, 'lead');
  assert.equal(leadGate?.config?.readOnly, true);

  const leadCond = validated.nodes.find((n) => n.id === 'build-lead-cond');
  assert.equal(leadCond?.type, 'condition');
  assert.equal(leadCond?.config?.field, 'pass');
  assert.equal(leadCond?.config?.operator, 'equals');
  assert.equal(leadCond?.config?.value, true);

  const failEdge = validated.edges.find((e) => e.source === 'build-lead-cond' && e.when === 'fail');
  assert.equal(validated.nodes.find((n) => n.id === failEdge?.target)?.config?.verdict, 'failed');

  const stripped = { ...validated };
  delete stripped.stages;
  const extracted = extractStagesFromWorkflow(stripped);
  assert.equal(extracted.length, 3);
  assert.equal(extracted[0].readOnly, true);
  assert.equal(extracted[1].mode, 'parallel');
  assert.equal(extracted[1].readOnly, true);
  assert.equal(extracted[2].readOnly, false);
  assert.equal(extracted[2].gate, 'lead');

  const oneWorkerTeam = {
    coordinator: { name: 'lead', tools: ['read', 'glob', 'grep'] },
    roles: [{ name: 'coder', tools: ['read', 'glob', 'grep', 'write', 'edit'] }],
  };
  assert.equal(isGenericStageRole('analyst'), true);
  assert.equal(isGenericStageRole('billing-specialist'), false);
  assert.equal(resolveTeamMemberProfile(oneWorkerTeam, 'analyst', { readOnly: true })?.name, 'coder');
  assert.equal(resolveTeamMemberProfile(oneWorkerTeam, 'developer', { readOnly: false })?.name, 'coder');
  assert.equal(resolveTeamMemberProfile(oneWorkerTeam, 'reviewer', { readOnly: true })?.name, 'coder');
  assert.equal(resolveTeamMemberProfile(oneWorkerTeam, 'architect', { readOnly: true })?.name, 'lead');
  assert.equal(resolveTeamMemberProfile(oneWorkerTeam, 'billing-specialist', { allowFallback: false }), null);
  assert.equal(resolveTeamMemberProfile(oneWorkerTeam, 'billing-specialist', { allowFallback: true })?.name, 'coder');
});

test('BUG-08: resolveRoleForStage treats pwsh as a write-capable tool when preferWrite is true', () => {
  const pwshTeam = {
    coordinator: { name: 'lead', tools: ['read'] },
    roles: [
      { name: 'reader', tools: ['read', 'glob'] },
      { name: 'runner', tools: ['read', 'pwsh'] },
    ],
  };
  assert.equal(resolveRoleForStage('custom-stage', pwshTeam, { preferWrite: true }), 'runner');
});
