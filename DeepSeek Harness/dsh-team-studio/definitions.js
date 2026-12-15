import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';

/** Model contracts shared by Host, engine and UI. These are not permission grants. */
export const NODE_TYPES = Object.freeze(['start', 'role', 'team', 'artifact', 'condition', 'parallel', 'join', 'approval', 'subflow', 'end']);
export const nodeTypes = NODE_TYPES;
export const ROLE_TOOLS = Object.freeze(['read', 'glob', 'grep', 'write', 'edit', 'pwsh']);
export const COORDINATOR_MODES = Object.freeze(['orchestrator', 'gatekeeper', 'none']);
export const KANBAN_SYSTEM_STATUSES = Object.freeze(['backlog', 'ready', 'running', 'review', 'done', 'blocked']);
export const KANBAN_RESERVED_COLUMN_IDS = Object.freeze([...KANBAN_SYSTEM_STATUSES, 'start', 'end']);
export const KANBAN_SESSION_MODES = Object.freeze(['reuse_role', 'fresh', 'reuse_card']);
export const ARTIFACT_TYPES = Object.freeze(['spec', 'design', 'tasks', 'report', 'result']);
export const CONDITION_FIELDS = Object.freeze(['output', 'pass', 'approved', 'status', 'result', 'output.pass', 'output.approved', 'output.status', 'output.result']);
export const TABLE_NAMES = Object.freeze(['teamDrafts', 'teamRevisions', 'workflowDrafts', 'workflowRevisions', 'items', 'runs', 'artifacts']);
export const ACTIVE_RUN_STATUSES = Object.freeze(['queued', 'running', 'waiting_input', 'pausing', 'paused', 'stopping', 'recovery_required']);
export const TERMINAL_RUN_STATUSES = Object.freeze(['succeeded', 'failed', 'cancelled', 'budget_exceeded']);
export const MAX_AGGREGATE_BYTES = 8 * 1024 * 1024;
export const MAX_ARTIFACT_BYTES = 100 * 1024;
export const MAX_JSON_BYTES = 128 * 1024;
export const MAX_JSON_ENTRIES = 20000;
export const MAX_AGGREGATE_ENTRIES = 250000;
export const OPERATIONAL_RESERVE_BYTES = 512 * 1024;
export const OPERATIONAL_RESERVE_ENTRIES = 10000;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const plainKey = value => /^[a-zA-Z0-9_-]+$/.test(value) && !UNSAFE_KEYS.has(value);
export const idSchema = z.string().min(1).max(180).refine(plainKey, 'Identifier must be path-safe ASCII letters/digits/_/- and not a prototype key');
export const shortTextSchema = z.string().trim().min(1).max(160);
export const textSchema = z.string().trim().min(1).max(24000);
export const hashSchema = z.string().min(1).max(128);
const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const boundedString = (max = 24000) => z.string().max(max);
export const safeProperty = z.string().max(180).refine(value => !UNSAFE_KEYS.has(value), 'Unsafe object key');
export const jsonValueSchema = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(), z.array(jsonValueSchema).max(2048), z.record(safeProperty, jsonValueSchema),
]));

/** Count recursive JSON nodes and UTF-8 byte length for capacity telemetry and reserve checks. */
export function measureJsonPayload(value) {
  let entries = 0;
  function count(item) {
    entries += 1;
    if (item === null || typeof item !== 'object') return;
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) count(item[i]);
    } else {
      for (const key of Object.keys(item)) count(item[key]);
    }
  }
  count(value);
  const encoded = JSON.stringify(value) ?? 'null';
  return { bytes: Buffer.byteLength(encoded, 'utf8'), entries };
}

/** Reject lossy JSON, cycles, prototype-bearing objects and unbounded structures. */
export function jsonClone(value, maxBytes = MAX_JSON_BYTES, maxEntries = maxBytes > MAX_JSON_BYTES ? MAX_AGGREGATE_ENTRIES : MAX_JSON_ENTRIES) {
  const seen = new Set();
  let entries = 0;
  function walk(item, depth) {
    if (depth > 30 || ++entries > maxEntries) throw new Error('JSON nesting/entry limit exceeded');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object') throw new Error('Only lossless JSON values are supported');
    if (seen.has(item)) throw new Error('Cyclic JSON is not supported');
    const proto = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) throw new Error('Only plain JSON objects are supported');
    seen.add(item);
    if (Array.isArray(item)) {
      if (item.length > 2048) throw new Error('JSON array limit exceeded');
      for (let i = 0; i < item.length; i++) { if (!(i in item)) throw new Error('Sparse arrays are not JSON'); walk(item[i], depth + 1); }
    } else {
      for (const key of Object.keys(item)) { if (UNSAFE_KEYS.has(key)) throw new Error('Unsafe JSON object key'); walk(item[key], depth + 1); }
      if (Object.getOwnPropertySymbols(item).length) throw new Error('Symbol keys are not JSON');
    }
    seen.delete(item);
  }
  walk(value, 0);
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) throw new Error(`JSON exceeds ${maxBytes} bytes`);
  return JSON.parse(encoded);
}
export function stableStringify(value) {
  const plain = jsonClone(value, MAX_AGGREGATE_BYTES, MAX_AGGREGATE_ENTRIES);
  const sort = item => Array.isArray(item) ? item.map(sort) : item !== null && typeof item === 'object'
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sort(item[key])])) : item;
  return JSON.stringify(sort(plain));
}
export const contentHash = value => createHash('sha256').update(typeof value === 'string' ? value : stableStringify(value)).digest('hex');
export function recordKey(value) { return idSchema.parse(value); }
export function revisionKey(id, number) { return recordKey(`${recordKey(id)}-r${revision.parse(number)}`); }

export const roleSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  title: z.string().trim().min(1).max(80).optional(),
  provider: z.string().trim().min(1).max(120), model: z.string().trim().min(1).max(200),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
  agentPreset: z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9._:-]+$/).optional(),
  prompt: z.string().trim().min(1).max(16000), tools: z.array(z.enum(ROLE_TOOLS)).max(6).default([]),
}).strict().refine(value => new Set(value.tools).size === value.tools.length, 'Duplicate role tool');
export const kanbanColumnSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).refine(
    value => !KANBAN_RESERVED_COLUMN_IDS.includes(value),
    'Kanban column id cannot shadow a system board status or reserved workflow node id (start/end)',
  ),
  title: z.string().trim().min(1).max(60),
  role: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  prompt: z.string().max(4000).optional(),
  readOnly: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  sessionMode: z.enum(KANBAN_SESSION_MODES).optional(),
  autoAdvance: z.boolean().optional(),
}).strict();
export const itemStatusSchema = z.union([
  z.enum(KANBAN_SYSTEM_STATUSES),
  z.string().regex(/^col:[a-z][a-z0-9_-]{0,31}$/),
]);
/** Board presentation layout: pure view preferences, never execution semantics. */
const boardColumnKeySchema = z.string().max(40).regex(/^(?:backlog|ready|running|review|done|blocked|col:[a-z][a-z0-9_-]{0,31})$/, 'Unknown board column key');
export const boardLayoutSchema = z.object({
  /** Full display order of known columns; unknown/missing keys merge at the end. */
  columnOrder: z.array(boardColumnKeySchema).max(128).optional(),
  hiddenColumns: z.array(boardColumnKeySchema).max(128).optional(),
  /** Optional per-column title overrides, keyed by column key. */
  customTitles: z.record(safeProperty, z.string().trim().min(1).max(60)).optional(),
  hideEmpty: z.boolean().optional(),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();
/** 'default' or 'team:<draftId>' so publishing a new team revision keeps the view. */
export const boardLayoutScopeSchema = z.string().max(180).regex(/^(?:default|team:[A-Za-z0-9_-]{1,178})$/, 'Board layout scope must be default or team:<draftId>');
/** Host-wide board behaviour settings (not a layout): archive sweep window. */
export const boardSettingsSchema = z.object({
  /** Days a done/blocked card may sit on the board before the sweep archives it; absent/undefined disables the sweep. */
  archiveAfterDays: z.number().int().min(1).max(365).optional(),
  projectLimits: z.record(z.string().trim().min(1).max(2048), z.number().int().min(1).max(32)).optional(),
}).strict();
export const teamSchema = z.object({
  name: z.string().trim().min(1).max(100), coordinator: roleSchema,
  coordinatorMode: z.enum(COORDINATOR_MODES).optional(),
  defaultPipelineId: z.string().trim().min(1).max(180).regex(/^[a-zA-Z0-9:_-]+$/).optional(),
  kanbanColumns: z.array(kanbanColumnSchema).max(12).optional(),
  roles: z.array(roleSchema).min(1).max(8),
  limits: z.object({
    maxSteps: z.number().int().min(1).max(500).default(24),
    timeoutSeconds: z.number().int().min(5).max(86400).default(180),
    maxMessages: z.number().int().min(0).max(500).default(24),
    maxParallel: z.number().int().min(1).max(8).default(3),
    maxAttempts: z.number().int().min(1).max(5).default(1),
    maxTokens: z.number().int().min(256).max(32768).default(8192),
    // Separately published shared native quota; absence MUST remain absent for legacy hashes.
    maxTotalTokens: z.number().int().min(1).max(32000000).optional(),
    maxConcurrentTasks: z.number().int().min(1).max(32).optional(),
    maxReworkRounds: z.number().int().min(0).max(20).optional(),
  }).strict().default({ maxSteps: 24, timeoutSeconds: 180, maxMessages: 24, maxParallel: 3, maxAttempts: 1, maxTokens: 8192 }),
  policy: z.object({ mode: z.enum(['analysis', 'project-edit', 'trusted-exec']) }).strict().default({ mode: 'analysis' }),
}).strict().superRefine((team, ctx) => {
  if (team.coordinator.name !== 'lead') ctx.addIssue({ code: 'custom', path: ['coordinator', 'name'], message: 'Coordinator must be named lead' });
  const names = new Set();
  for (const [index, member] of team.roles.entries()) {
    if (member.name === 'lead' || names.has(member.name)) ctx.addIssue({ code: 'custom', path: ['roles', index, 'name'], message: 'Duplicate/reserved worker role name' });
    names.add(member.name);
  }
  for (const member of [team.coordinator, ...team.roles]) {
    if (team.policy.mode === 'analysis' && member.tools.some(tool => ['write', 'edit', 'pwsh'].includes(tool))) ctx.addIssue({ code: 'custom', message: 'Analysis policy forbids write/edit/pwsh' });
    if (team.policy.mode === 'project-edit' && member.tools.includes('pwsh')) ctx.addIssue({ code: 'custom', message: 'Project-edit policy forbids pwsh; process execution requires trusted-exec' });
  }
  if (team.kanbanColumns) {
    const colIds = new Set();
    for (const [idx, col] of team.kanbanColumns.entries()) {
      if (colIds.has(col.id)) ctx.addIssue({ code: 'custom', path: ['kanbanColumns', idx, 'id'], message: 'Duplicate kanban column id' });
      colIds.add(col.id);
      if (col.role !== 'lead' && !names.has(col.role)) {
        ctx.addIssue({ code: 'custom', path: ['kanbanColumns', idx, 'role'], message: `Kanban column references unknown team role: ${col.role}` });
      }
    }
  }
});
export function validateTeamNext(value) { return teamSchema.parse(jsonClone(value)); }

const emptyConfig = z.object({}).strict().default({});
const nodeBase = {
  id: idSchema, label: z.string().max(160).default(''), x: z.number().finite().min(-100000).max(100000).default(0), y: z.number().finite().min(-100000).max(100000).default(0),
};
const configByType = {
  start: emptyConfig,
  role: z.object({ role: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), prompt: textSchema, maxAttempts: z.number().int().min(1).max(5).optional(), readOnly: z.boolean().optional(), requiredArtifacts: z.array(z.enum(ARTIFACT_TYPES)).max(8).optional(), sessionMode: z.enum(KANBAN_SESSION_MODES).optional(), columnId: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional(), checkCommand: z.string().max(1000).optional(), checkTimeoutSeconds: z.number().int().min(5).max(3600).optional(), criteriaVisibility: z.enum(['inherit', 'all', 'lead_only']).optional(), stageId: idSchema.optional(), reworkToStageId: z.string().max(64).optional() }).strict(),
  team: z.object({ teamRevisionId: idSchema.optional(), prompt: textSchema }).strict(),
  artifact: z.object({ artifactType: z.enum(ARTIFACT_TYPES), title: shortTextSchema, content: boundedString(100000).optional(), openspec: z.boolean().optional() }).strict(),
  condition: z.object({ sourceNodeId: idSchema, field: z.enum(CONDITION_FIELDS).optional(), operator: z.enum(['equals', 'contains', 'truthy']), value: jsonValueSchema.optional() }).strict(),
  parallel: emptyConfig,
  join: z.object({ checkCommand: z.string().max(1000).optional(), checkTimeoutSeconds: z.number().int().min(5).max(3600).optional(), stageId: idSchema.optional() }).strict().default({}),
  approval: z.object({ prompt: textSchema }).strict(),
  subflow: z.object({ workflowRevisionId: idSchema }).strict(),
  end: z.object({ verdict: z.enum(['succeeded', 'failed']).optional(), message: z.string().max(8000).optional() }).strict().default({}),
};
export const nodeSchema = z.discriminatedUnion('type', NODE_TYPES.map(type => z.object({ ...nodeBase, type: z.literal(type), config: configByType[type] }).strict()));
export const edgeSchema = z.object({ id: idSchema, source: idSchema, target: idSchema, when: z.enum(['always', 'pass', 'fail']).default('always') }).strict();
export const stageWhenSchema = z.object({
  type: z.enum(['always', 'contains', 'not_contains', 'on_rework']).default('always'),
  value: z.string().max(500).optional(),
}).strict();
export const stageDefinitionSchema = z.object({
  id: idSchema,
  title: z.string().trim().min(1).max(100),
  mode: z.enum(['single', 'parallel']).default('single'),
  role: z.string().trim().min(1).max(64),
  roles: z.array(z.string().trim().min(1).max(64)).min(1).max(16).optional(),
  readOnly: z.boolean().default(false),
  criteriaVisibility: z.enum(['inherit', 'all', 'lead_only']).default('inherit'),
  prompt: z.string().max(4000).default(''),
  when: stageWhenSchema.optional(),
  gate: z.enum(['none', 'lead', 'human']).default('none'),
  reworkToStageId: z.string().max(64).optional(),
  checkCommand: z.string().max(1000).optional(),
  checkTimeoutSeconds: z.number().int().min(5).max(3600).optional(),
}).strict();
const buildWorkflowSchema = ({ strictApprovalBranches = true } = {}) => z.object({
  name: z.string().trim().min(1).max(100), description: z.string().max(4000).optional(),
  nodes: z.array(nodeSchema).min(2).max(64), edges: z.array(edgeSchema).min(1).max(256),
  stages: z.array(stageDefinitionSchema).min(1).max(32).optional(),
}).strict().superRefine((workflow, ctx) => {
  const fail = message => ctx.addIssue({ code: 'custom', message });
  const nodes = new Map(workflow.nodes.map(node => [node.id, node]));
  if (nodes.size !== workflow.nodes.length) fail('Duplicate node identifier');
  if (new Set(workflow.edges.map(edge => edge.id)).size !== workflow.edges.length) fail('Duplicate edge identifier');
  const starts = workflow.nodes.filter(node => node.type === 'start');
  if (starts.length !== 1) fail('Workflow needs exactly one start node');
  if (!workflow.nodes.some(node => node.type === 'end')) fail('Workflow needs an end node');
  const outgoing = new Map(workflow.nodes.map(node => [node.id, []]));
  const incoming = new Map(workflow.nodes.map(node => [node.id, []]));
  const connectionKeys = new Set();
  for (const edge of workflow.edges) {
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) { fail('Edge references an unknown node'); continue; }
    const signature = `${edge.source}|${edge.target}|${edge.when}`;
    if (connectionKeys.has(signature)) fail('Duplicate edge connection');
    connectionKeys.add(signature);
    if (edge.source === edge.target) fail('Self-loop is forbidden');
    if (edge.when !== 'always' && !['condition', 'approval'].includes(nodes.get(edge.source).type)) fail('pass/fail edges require condition or approval source');
    outgoing.get(edge.source).push(edge.target); incoming.get(edge.target).push(edge.source);
  }
  const colors = new Map();
  function visit(id) { if (colors.get(id) === 1) return false; if (colors.get(id) === 2) return true; colors.set(id, 1); for (const next of outgoing.get(id) ?? []) if (!visit(next)) return false; colors.set(id, 2); return true; }
  for (const id of nodes.keys()) if (!visit(id)) { fail('Workflow must be a DAG; cycles are forbidden'); break; }
  function reachable(root, links) { const reached = new Set(); const pending = [root]; while (pending.length) { const id = pending.pop(); if (reached.has(id)) continue; reached.add(id); pending.push(...(links.get(id) ?? [])); } return reached; }
  if (starts.length === 1) {
    if (incoming.get(starts[0].id).length) fail('Start cannot have incoming edges');
    const reached = reachable(starts[0].id, outgoing);
    if (workflow.nodes.some(node => !reached.has(node.id))) fail('Every node must be reachable from start');
  }
  const canEnd = new Set(workflow.nodes.filter(node => node.type === 'end').flatMap(node => [...reachable(node.id, incoming)]));
  for (const node of workflow.nodes) {
    if (!canEnd.has(node.id)) fail(`Node ${node.id} cannot reach an end`);
    if (node.type === 'end' && outgoing.get(node.id).length) fail('End cannot have outgoing edges');
    if (node.type === 'condition') {
      if (!nodes.has(node.config.sourceNodeId) || node.config.sourceNodeId === node.id || !reachable(node.id, incoming).has(node.config.sourceNodeId)) fail('Condition source must be an upstream node');
      if (node.config.operator !== 'truthy' && node.config.value === undefined) fail('Condition equals/contains needs value');
      const branches = workflow.edges.filter(edge => edge.source === node.id).map(edge => edge.when);
      if (!branches.includes('pass') || !branches.includes('fail')) fail('Condition must explicitly define pass and fail paths');
      if (branches.includes('always')) fail('Condition cannot mix always with pass/fail paths');
    }
    if (strictApprovalBranches && node.type === 'approval') {
      const branches = workflow.edges.filter(edge => edge.source === node.id).map(edge => edge.when ?? 'always');
      if (branches.some(when => when !== 'always') && (!branches.includes('pass') || !branches.includes('fail'))) fail('Branched approval must define both pass and fail paths');
      if (branches.some(when => when !== 'always') && branches.includes('always')) fail('Approval cannot mix always with pass/fail paths');
    }
  }
  if (Array.isArray(workflow.stages) && workflow.stages.length > 0) {
    const stageChecksById = new Map();
    const allowedChecks = new Set();
    for (const s of workflow.stages) {
      const cmd = String(s?.checkCommand ?? '').trim();
      if (!cmd) continue;
      allowedChecks.add(cmd);
      if (s?.id) stageChecksById.set(String(s.id), cmd);
    }
    for (const node of workflow.nodes) {
      const nodeCmd = String(node.config?.checkCommand ?? '').trim();
      if (!nodeCmd) continue;
      if (/-lead-gate(?:-\d+)?$/i.test(node.id)) {
        fail('Lead gate nodes cannot declare a checkCommand');
      }
      const matchedStageId = node.type === 'join'
        ? node.id.replace(/-join(?:-\d+)?$/, '')
        : node.id;
      const expectedForNode = stageChecksById.get(matchedStageId);
      if (expectedForNode !== undefined) {
        if (expectedForNode !== nodeCmd) fail('Workflow node checkCommand must match its declared stage');
      } else if (!allowedChecks.has(nodeCmd) || node.config?.readOnly === true) {
        fail('Workflow node checkCommand must match declared stages');
      }
    }
    const usedExpectedIds = new Set(['start', 'end']);
    const allocExpectedId = (preferred) => {
      const base = String(preferred ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'node';
      let next = base;
      let n = 2;
      while (usedExpectedIds.has(next)) next = `${base.slice(0, 40)}-${n++}`;
      usedExpectedIds.add(next);
      return next;
    };
    const expectedRoleConfigs = new Map();
    const expectedTypedNodes = new Set();
    for (const s of workflow.stages) {
      const expectedPrompt = s.prompt || s.title;
      const roles = s.mode === 'parallel' && Array.isArray(s.roles) && s.roles.length > 1
        ? s.roles
        : [s.role || s.roles?.[0] || 'executor'];
      if (s.mode === 'parallel' && roles.length > 1) {
        expectedTypedNodes.add(`${allocExpectedId(`${s.id}-split`)}:parallel`);
        for (let idx = 0; idx < roles.length; idx += 1) {
          const branchId = allocExpectedId(`${s.id}-${idx + 1}`);
          expectedRoleConfigs.set(branchId, {
            role: roles[idx],
            readOnly: Boolean(s.readOnly),
            prompt: s.prompt,
            expectedPrompt,
          });
        }
        expectedTypedNodes.add(`${allocExpectedId(`${s.id}-join`)}:join`);
      } else {
        const nodeId = allocExpectedId(s.id);
        expectedRoleConfigs.set(nodeId, {
          role: roles[0],
          readOnly: Boolean(s.readOnly),
          prompt: s.prompt,
          expectedPrompt,
        });
      }
      if (s.gate === 'human') {
        expectedTypedNodes.add(`${allocExpectedId(`${s.id}-gate`)}:approval`);
      } else if (s.gate === 'lead') {
        const leadId = allocExpectedId(`${s.id}-lead-gate`);
        expectedRoleConfigs.set(leadId, {
          role: 'lead',
          readOnly: true,
          anyLeadPrompt: true,
        });
        allocExpectedId(`${s.id}-lead-cond`);
        allocExpectedId(`${s.id}-lead-fail`);
      }
    }
    for (const node of workflow.nodes) {
      if (node.type === 'role') {
        const expected = expectedRoleConfigs.get(node.id);
        const isCoordinatorNode = (node.id === 'lead-plan' || node.id === 'lead-synthesis' || node.id === 'final-gate')
          && node.config?.role === 'lead'
          && Boolean(node.config?.readOnly) === true;
        if (!expected) {
          if (!isCoordinatorNode) {
            fail('Workflow nodes diverge from declared stages; clear stages to edit raw DAG or recompile from stages');
          }
        } else if (expected.anyLeadPrompt) {
          if (node.config?.role !== 'lead' || Boolean(node.config?.readOnly) !== true) {
            fail('Workflow nodes diverge from declared stages; clear stages to edit raw DAG or recompile from stages');
          }
        } else if (
          node.config?.role !== expected.role ||
          Boolean(node.config?.readOnly) !== expected.readOnly ||
          (node.config?.prompt !== expected.prompt && node.config?.prompt !== expected.expectedPrompt)
        ) {
          fail('Workflow nodes diverge from declared stages; clear stages to edit raw DAG or recompile from stages');
        }
      } else if (node.type === 'parallel' || node.type === 'join' || node.type === 'approval') {
        if (!expectedTypedNodes.has(`${node.id}:${node.type}`)) {
          fail('Workflow nodes diverge from declared stages; clear stages to edit raw DAG or recompile from stages');
        }
      }
    }
  }
});
export const workflowSchema = buildWorkflowSchema({ strictApprovalBranches: true });
export const workflowStorageSchema = buildWorkflowSchema({ strictApprovalBranches: false });
export function validateWorkflow(value) { return workflowSchema.parse(jsonClone(value)); }

export const contextSchema = z.object({ text: z.string().max(24000).default(''), files: z.array(z.string().trim().min(1).max(2048)).max(64).default([]) }).strict().default({ text: '', files: [] });
export const gitConfigSchema = z.object({
  enabled: z.boolean().default(false),
  repoRoot: z.string().trim().max(2048).optional(),
  baseRef: z.string().trim().max(120).optional(),
  branch: z.string().trim().max(120).optional(),
  worktreeBaseDir: z.string().trim().max(1024).optional(),
  autoCommit: z.boolean().optional(),
  cleanupOnDone: z.boolean().optional(),
  cleanupCommand: z.string().max(1000).optional(),
  cleanupTimeoutSeconds: z.number().int().min(5).max(600).optional(),
}).strict();
export const worktreeStateSchema = z.object({
  repoRoot: z.string().min(1).max(2048),
  worktreePath: z.string().min(1).max(2048),
  branch: z.string().min(1).max(160),
  baseRef: z.string().max(160).optional(),
  baseSha: z.string().max(128).optional(),
  headSha: z.string().max(128).optional(),
  commitsAhead: z.number().int().nonnegative().max(100000).optional(),
  changedFilesCount: z.number().int().nonnegative().max(1000000).optional(),
  changedFiles: z.array(z.string().max(1024)).max(64).optional(),
  uncommittedCount: z.number().int().nonnegative().max(1000000).optional(),
  autoCommitted: z.boolean().optional(),
  reused: z.boolean().optional(),
  inRepoPool: z.boolean().optional(),
  worktreeRemoved: z.boolean().optional(),
  cleanupResult: z.object({
    ok: z.boolean(),
    exitCode: z.number().int(),
    timedOut: z.boolean().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    outputTail: z.string().max(2000).optional(),
    at: z.number().optional(),
  }).strict().optional(),
}).strict();
export const itemPayloadSchema = z.object({
  title: z.string().trim().min(1).max(160), description: textSchema, criteria: textSchema,
  cwd: z.string().trim().min(1).max(2048), teamRevisionId: idSchema.nullable().default(null),
  pendingTeamDraftId: idSchema.optional(),
  workflowRevisionId: idSchema.optional(), originSessionId: idSchema.optional(), context: contextSchema,
  priority: z.number().int().min(0).max(9).default(5),
  git: gitConfigSchema.optional(),
  criteriaVisibility: z.enum(['inherit', 'all', 'lead_only']).optional(),
  maxReworkRounds: z.number().int().min(0).max(20).optional(),
  memoryMode: z.enum(['isolated', 'shared_readonly', 'shared_readwrite']).optional(),
  stageRoles: z.record(z.string().trim().min(1).max(64), z.string().trim().min(1).max(64)).optional(),
  externalTaskId: idSchema.optional(),
  externalPolicy: z.object({
    allowedRoles: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    readOnly: z.boolean().optional(),
    autoStart: z.boolean().optional(),
  }).strict().optional(),
}).strict();
export function validateItem(value) { return itemPayloadSchema.parse(jsonClone(value)); }
export const validateWorkItem = validateItem;
export const roleSessionMetaSchema = z.object({
  sessionId: idSchema,
  cwdKey: z.string().max(2048),
  worktreeKey: z.string().max(2048).optional(),
  teamRevisionId: idSchema.nullable().optional(),
  roleFingerprint: hashSchema.optional(),
  taskFingerprint: hashSchema.optional(),
  boundAt: timestamp,
}).strict();
export const itemSchema = itemPayloadSchema.extend({
  id: idSchema, revision, status: itemStatusSchema,
  activeRunId: idSchema.nullable(), history: z.array(idSchema).max(128),
  roleSessions: z.record(idSchema, idSchema).optional(),
  roleSessionMeta: z.record(idSchema, roleSessionMetaSchema).optional(),
  worktreeState: worktreeStateSchema.optional(),
  reworkCount: z.number().int().nonnegative().max(100).optional(),
  reworkInstructions: z.string().max(8000).optional(),
  lastChatTurn: z.object({
    sessionId: idSchema,
    summary: z.string().max(4000),
    at: timestamp,
  }).strict().optional(),
  createdAt: timestamp, updatedAt: timestamp,
  /** When the card entered its current column; drives card time labels, sorting and archive sweep. */
  statusChangedAt: timestamp.optional(),
  /** Set by the archive sweep / restore; archived cards leave the board view but keep full history. */
  archivedAt: timestamp.optional(),
}).strict();
export const decisionSchema = z.object({ approved: z.boolean(), content: z.string().max(8000).optional(), attemptId: idSchema.optional(), inputHash: hashSchema.optional(), at: timestamp.optional(), decidedAt: timestamp.optional(), actor: z.literal('user').optional() }).strict();
export const executionBackendSchema = z.object({ id: z.enum(['agent-teams-studio-v1', 'session-first-v1']), version: z.literal(1) }).strict();
export const nativeBindingSchema = z.object({
  version: z.literal(1), runId: idSchema, nodeId: idSchema, attemptId: idSchema, inputHash: hashSchema,
  teamRevisionId: idSchema, workflowRevisionId: idSchema, projectRoot: z.string().min(1).max(2048), ownerId: idSchema, generation: idSchema,
}).strict();
const boundedNativePlanSchema = jsonValueSchema.refine(value => Buffer.byteLength(JSON.stringify(value), 'utf8') <= MAX_JSON_BYTES, 'Native plan exceeds 128 KiB');
export const nativeWaitingInputSchema = z.object({ kind: z.literal('team-plan'), planHash: hashSchema, planRevision: revision,
  plan: boundedNativePlanSchema, binding: nativeBindingSchema,
}).strict();
export const nativePlanDecisionSchema = z.object({ approved: z.boolean(), attemptId: idSchema, inputHash: hashSchema,
  planHash: hashSchema, planRevision: revision, at: timestamp,
}).strict();
export const nativeAdmissionRequestSchema = nativeBindingSchema.omit({ version: true }).extend({
  planHash: hashSchema, planRevision: revision, grantId: idSchema, expiresAt: timestamp,
}).strict();
export const nativeAdmissionSchema = nativeAdmissionRequestSchema.extend({ status: z.literal('consumed'), commitId: idSchema, committedAt: timestamp }).strict();
export const nodeStateSchema = z.object({
  status: z.enum(['pending', 'running', 'waiting_input', 'succeeded', 'failed', 'skipped', 'cancelled']), attempt: z.number().int().min(0).max(500),
  attemptId: idSchema.optional(), inputHash: hashSchema.optional(), output: jsonValueSchema.optional(), error: z.string().max(8000).optional(), decision: decisionSchema.optional(),
  waitingInput: nativeWaitingInputSchema.optional(), nativePlanDecision: nativePlanDecisionSchema.optional(),
}).strict();
export const lineageSchema = z.object({ parentRunId: idSchema, rootRunId: idSchema, depth: z.number().int().min(1).max(3), parentNodeId: idSchema, parentAttemptId: idSchema, parentInputHash: hashSchema }).strict();
export const budgetSchema = z.object({ modelSteps: z.number().int().min(0).max(1000000), messages: z.number().int().min(0).max(1000000), totalTokens: z.number().int().min(0).max(1000000000).optional() }).strict();
// Append-only identity evidence, not a claim that a model ran or an effect succeeded.
export const executionSessionSchema = z.object({
  sessionId: idSchema, rootSessionId: idSchema, roleSessionId: idSchema.optional(), nodeId: idSchema, attemptId: idSchema, inputHash: hashSchema,
  member: idSchema, role: idSchema, provider: z.string().min(1).max(180), model: z.string().min(1).max(200),
  reasoningEffort: z.string().min(1).max(40).optional(),
  promptLength: z.number().int().nonnegative().max(10_000_000).optional(),
  promptSha256: hashSchema.optional(),
  boundAt: timestamp,
}).strict();
export const deliveryReceiptSchema = z.object({
  id: idSchema, nodeId: idSchema, attemptId: idSchema, inputHash: hashSchema, senderSessionId: idSchema,
  from: idSchema, target: idSchema, kind: z.enum(['assignment', 'question', 'answer', 'blocker', 'result', 'review_request']),
  content: z.string().min(1).max(16000), contentHash: z.string().regex(/^[a-f0-9]{64}$/), at: timestamp,
  status: z.enum(['pending', 'accepted', 'unknown']), settledAt: timestamp.optional(), messageId: z.string().min(1).max(256).optional(), error: z.string().max(2000).optional(),
}).strict().superRefine((value, ctx) => {
  const fail = message => ctx.addIssue({ code: 'custom', message });
  if (value.contentHash !== contentHash(value.content)) fail('Delivery content hash mismatch');
  if (value.status === 'pending' && (value.settledAt !== undefined || value.messageId !== undefined || value.error !== undefined)) fail('Pending delivery cannot claim settlement');
  if (value.status !== 'pending' && (value.settledAt === undefined || value.settledAt < value.at)) fail('Delivery settlement time required');
  if (value.status === 'accepted' && (!value.messageId || value.error !== undefined)) fail('Accepted delivery requires native message ID, not an error');
  if (value.status === 'unknown' && (!value.error || value.messageId !== undefined)) fail('Unknown delivery requires failure evidence, not acceptance');
});
export const effectReceiptSchema = z.object({
  id: idSchema, nodeId: idSchema, attemptId: idSchema, inputHash: hashSchema, actorSessionId: idSchema, member: idSchema,
  kind: z.enum(['file', 'process']), target: z.string().min(1).max(2048), requestHash: z.string().regex(/^[a-f0-9]{64}$/), at: timestamp,
  status: z.enum(['pending', 'completed', 'unknown']), settledAt: timestamp.optional(), error: z.string().max(2000).optional(),
  result: z.object({ operation: z.string().max(40).optional(), bytes: z.number().int().min(0).max(100000).optional(), versionHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    exitCode: z.number().int().nullable().optional(), stdoutHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), stderrHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  const fail = message => ctx.addIssue({ code: 'custom', message });
  if (value.status === 'pending' && (value.settledAt !== undefined || value.result !== undefined || value.error !== undefined)) fail('Pending effect cannot claim settlement');
  if (value.status !== 'pending' && (value.settledAt === undefined || value.settledAt < value.at)) fail('Effect settlement time required');
  if (value.status === 'completed' && (!value.result || value.error !== undefined)) fail('Completed effect requires provider evidence');
  if (value.status === 'completed' && value.kind === 'file' && (!value.result?.operation || value.result.bytes === undefined || !value.result.versionHash)) fail('Completed file effect requires provider version/operation evidence');
  if (value.status === 'completed' && value.kind === 'process' && (value.result?.exitCode === undefined || !value.result.stdoutHash || !value.result.stderrHash)) fail('Completed process effect requires exit/output-hash evidence');
  if (value.status === 'unknown' && (!value.error || value.result !== undefined)) fail('Unknown effect cannot claim confirmed provider evidence');
});
export function effectIdentity(value) { const { status, settledAt, result, error, ...identity } = value; return identity; }
export function deliveryIdentity(value) {
  const { status, settledAt, messageId, error, ...identity } = value;
  return identity;
}
export const MAX_CONTEXT_BYTES = 48 * 1024;
export function contextManifestHash(manifest) {
  return contentHash({ version: manifest.version, projectRoot: manifest.projectRoot, textHash: manifest.textHash, files: manifest.files.map(file => ({ requestedPath: file.requestedPath, canonicalPath: file.canonicalPath, contentHash: file.contentHash })) });
}
function manifestPathInside(root, file) {
  const flavor = /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(root) ? path.win32 : path.posix;
  if (!flavor.isAbsolute(root) || !flavor.isAbsolute(file)) return false;
  const relative = flavor.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${flavor.sep}`) && !flavor.isAbsolute(relative));
}
export const contextManifestSchema = z.object({
  version: z.literal(1), projectRoot: z.string().min(1).max(2048), capturedAt: timestamp,
  textHash: z.string().regex(/^[a-f0-9]{64}$/), manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
  files: z.array(z.object({ requestedPath: z.string().min(1).max(2048), canonicalPath: z.string().min(1).max(2048), content: z.string(), contentHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(64),
}).strict().superRefine((manifest, ctx) => {
  const fail = message => ctx.addIssue({ code: 'custom', message });
  if (new Set(manifest.files.map(file => file.requestedPath)).size !== manifest.files.length) fail('Duplicate selected input path');
  if (manifest.files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0) > MAX_CONTEXT_BYTES) fail('Selected context exceeds 48 KiB');
  for (const file of manifest.files) {
    if (!manifestPathInside(manifest.projectRoot, file.canonicalPath)) fail('Captured context source is outside project root');
    if (file.contentHash !== contentHash(file.content)) fail('Captured context content hash mismatch');
  }
  if (manifest.manifestHash !== contextManifestHash(manifest)) fail('Context manifest hash mismatch');
});
export const runSnapshotSchema = z.object({ team: teamSchema, workflow: workflowStorageSchema, item: itemSchema, contextManifest: contextManifestSchema.optional(), executionBackend: executionBackendSchema.optional() }).strict().superRefine((snapshot, ctx) => {
  if (!snapshot.item.teamRevisionId) ctx.addIssue({ code: 'custom', message: 'Run snapshot item requires a published teamRevisionId' });
  const manifest = snapshot.contextManifest; if (!manifest) return; // Legacy records remain readable; replay guards are enforced at admission/driver.
  const expected = new Set(snapshot.item.context.files);
  if (manifest.textHash !== contentHash(snapshot.item.context.text) || expected.size !== manifest.files.length || manifest.files.some(file => !expected.has(file.requestedPath))) ctx.addIssue({ code: 'custom', message: 'Context manifest does not match selected work item inputs' });
});
export function validateContextManifest(value) { return contextManifestSchema.parse(jsonClone(value, 128 * 1024)); }
export function runInputHash(snapshot, lineage) { return contentHash(lineage ? { snapshot, lineage } : snapshot); }
export const runSchema = z.object({
  id: idSchema, revision, itemId: idSchema, lineage: lineageSchema.optional(), budget: budgetSchema.optional(), git: worktreeStateSchema.optional(), executionSessions: z.array(executionSessionSchema).max(2048).optional(), deliveryReceipts: z.array(deliveryReceiptSchema).max(256).optional(), effectReceipts: z.array(effectReceiptSchema).max(256).optional(),
  nativeAdmissions: z.array(nativeAdmissionSchema).max(64).optional(),
  status: z.enum([...ACTIVE_RUN_STATUSES, ...TERMINAL_RUN_STATUSES]), createdAt: timestamp, updatedAt: timestamp, inputHash: hashSchema,
  reworkRound: z.number().int().min(1).max(50).optional(),
  reworkFeedback: z.string().max(8000).optional(),
  wipWait: z.object({
    reason: z.enum(['team_wip', 'project_wip', 'both']),
    cwdKey: z.string().max(2048).optional(),
    projectKey: z.string().max(2048).optional(),
    active: z.number().int().min(0).max(1000).optional(),
    limit: z.number().int().min(0).max(1000).optional(),
    queuedAt: timestamp,
  }).strict().optional(),
  projectMemory: z.string().max(16000).optional(),
  orchestratorPlan: z.object({
    brief: z.string().max(8000).optional(),
    roleDirectives: z.record(idSchema, z.string().max(4000)).optional(),
    skipStageIds: z.array(idSchema).max(32).optional(),
  }).strict().optional(),
  snapshot: runSnapshotSchema,
  nodes: z.record(idSchema, nodeStateSchema), result: jsonValueSchema.optional(), error: z.string().max(8000).optional(), events: z.array(jsonValueSchema).max(512),
}).strict().superRefine((run, ctx) => {
  const grants = new Set(); const generations = new Set();
  for (const admission of run.nativeAdmissions ?? []) {
    if (admission.runId !== run.id || !Object.hasOwn(run.nodes, admission.nodeId)
      || grants.has(admission.grantId) || generations.has(admission.generation)
      || admission.committedAt >= admission.expiresAt) ctx.addIssue({ code: 'custom', message: 'Invalid native admission binding/history' });
    grants.add(admission.grantId); generations.add(admission.generation);
  }
  const seen = new Set();
  for (const binding of run.executionSessions ?? []) {
    if (seen.has(binding.sessionId) || !Object.hasOwn(run.nodes, binding.nodeId)) ctx.addIssue({ code: 'custom', message: 'Invalid or duplicate execution session binding' });
    seen.add(binding.sessionId);
  }
  const receiptIds = new Set();
  for (const receipt of run.deliveryReceipts ?? []) {
    const sender = (run.executionSessions ?? []).find(binding => binding.sessionId === receipt.senderSessionId);
    if (receiptIds.has(receipt.id) || !sender || sender.nodeId !== receipt.nodeId || sender.attemptId !== receipt.attemptId || sender.inputHash !== receipt.inputHash || sender.member !== receipt.from) ctx.addIssue({ code: 'custom', message: 'Invalid or duplicate delivery receipt binding' });
    receiptIds.add(receipt.id);
  }
  const effectIds = new Set();
  for (const effect of run.effectReceipts ?? []) {
    const actor = (run.executionSessions ?? []).find(binding => binding.sessionId === effect.actorSessionId);
    if (effectIds.has(effect.id) || !actor || actor.nodeId !== effect.nodeId || actor.attemptId !== effect.attemptId || actor.inputHash !== effect.inputHash || actor.member !== effect.member) ctx.addIssue({ code: 'custom', message: 'Invalid or duplicate effect receipt binding' });
    effectIds.add(effect.id);
  }
});
export const artifactSchema = z.object({
  id: idSchema, revision, runId: idSchema, nodeId: idSchema, attemptId: idSchema,
  type: z.enum(ARTIFACT_TYPES), title: shortTextSchema,
  content: z.string().refine(value => Buffer.byteLength(value, 'utf8') <= MAX_ARTIFACT_BYTES, 'Artifact content exceeds 100 KiB'),
  contentHash: hashSchema, inputHash: hashSchema, author: z.string().trim().min(1).max(160), createdAt: timestamp,
  accepted: z.literal(false), uri: z.string().max(4096).optional(),
}).strict();
export const teamDraftSchema = z.object({ id: idSchema, revision, team: teamSchema, updatedAt: timestamp }).strict();
export const teamRevisionSchema = z.object({ id: idSchema, draftId: idSchema, revision, team: teamSchema, publishedAt: timestamp, archived: z.boolean().optional() }).strict();
export const workflowDraftSchema = z.object({ id: idSchema, revision, workflow: workflowStorageSchema, updatedAt: timestamp }).strict();
export const workflowRevisionSchema = z.object({ id: idSchema, draftId: idSchema, revision, workflow: workflowStorageSchema, publishedAt: timestamp, archived: z.boolean().optional() }).strict();
export const tableSchemas = Object.freeze({ teamDrafts: teamDraftSchema, teamRevisions: teamRevisionSchema, workflowDrafts: workflowDraftSchema, workflowRevisions: workflowRevisionSchema, items: itemSchema, runs: runSchema, artifacts: artifactSchema });
export function validateArtifact(value) { return artifactSchema.parse(jsonClone(value, MAX_ARTIFACT_BYTES + MAX_JSON_BYTES)); }
export function validateRun(value) { return runSchema.parse(jsonClone(value, MAX_AGGREGATE_BYTES)); }

export function normalizeCwdKey(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const isUnc = /^(\\\\|\/\/)/.test(trimmed);
  const isWinDrive = /^[A-Za-z]:/.test(trimmed);
  let normalized;
  if (isWinDrive || isUnc || (process.platform === 'win32' && !trimmed.startsWith('/'))) {
    const winInput = trimmed.replace(/\//g, '\\');
    normalized = isWinDrive && !/^[A-Za-z]:[\\/]/.test(winInput)
      ? path.win32.normalize(winInput)
      : path.win32.resolve(winInput);
    normalized = normalized.replace(/\\/g, '/');
  } else if (trimmed.startsWith('/')) {
    normalized = path.posix.normalize(trimmed);
  } else {
    normalized = path.resolve(trimmed).replace(/\\/g, '/');
  }
  if (/^[A-Za-z]:\/$/.test(normalized)) return normalized.toLowerCase();
  if (normalized === '/') return '/';
  const withoutTrailing = normalized.replace(/\/+$/, '');
  return (/^[A-Za-z]:/.test(withoutTrailing) || withoutTrailing.startsWith('//'))
    ? withoutTrailing.toLowerCase()
    : withoutTrailing;
}

export function hasUncertainEffect(run) {
  if (!run) return false;
  if (String(run.error ?? '').includes('UNCERTAIN_EFFECT')) return true;
  return Object.values(run.nodes ?? {}).some(state => String(state?.error ?? '').includes('UNCERTAIN_EFFECT'));
}

export function resolveEffectiveCwd({ run, item } = {}) {
  const baseCwd = run?.snapshot?.contextManifest?.projectRoot ?? run?.snapshot?.item?.cwd ?? item?.cwd ?? '';
  const runWt = (run?.git?.worktreePath && !run?.git?.worktreeRemoved) ? run.git.worktreePath : '';
  if (runWt) return runWt;
  const itemWt = (item?.worktreeState?.worktreePath && !item?.worktreeState?.worktreeRemoved) ? item.worktreeState.worktreePath : '';
  if (itemWt && normalizeCwdKey(baseCwd) === normalizeCwdKey(itemWt)) return itemWt;
  return baseCwd;
}

export function canonicalProjectKey({ projectKey = '', cwd = '', workspaceId = '' } = {}) {
  const explicit = String(projectKey ?? '').trim();
  if (explicit) {
    if (explicit.startsWith('cwd:')) {
      const part = normalizeCwdKey(explicit.slice(4));
      return part ? `cwd:${part}` : '';
    }
    return explicit;
  }
  const cwdPart = normalizeCwdKey(cwd);
  if (cwdPart) return `cwd:${cwdPart}`;
  const ws = String(workspaceId ?? '').trim();
  if (ws) return `ws:${ws}`;
  return '';
}

export function hasActiveCwdWriteConflict({ items = [], getRun, externalLocks = [], itemId = null, targetCwd, ignoreExternalTaskId = null }) {
  const targetKey = normalizeCwdKey(targetCwd);
  if (!targetKey) return false;
  for (const other of items) {
    if (!other || other.id === itemId || !other.activeRunId) continue;
    const otherRun = getRun?.(other.activeRunId);
    if (!otherRun || otherRun.lineage) continue;
    if (otherRun.status === 'queued' && otherRun.wipWait) continue;
    if (otherRun.status === 'recovery_required' && !hasUncertainEffect(otherRun)) continue;
    if (otherRun.snapshot?.team?.policy?.mode === 'analysis') continue;
    const otherKey = normalizeCwdKey(resolveEffectiveCwd({ run: otherRun, item: other }));
    if (otherKey && otherKey === targetKey) return true;
  }
  const lockEntries = externalLocks instanceof Map ? externalLocks.values() : (Array.isArray(externalLocks) ? externalLocks : Object.values(externalLocks ?? {}));
  for (const lock of lockEntries) {
    if (!lock || lock.isWriteTeam === false) continue;
    if (ignoreExternalTaskId && lock.taskId === ignoreExternalTaskId) continue;
    const lockKey = lock.cwdKey || normalizeCwdKey(lock.cwd);
    if (lockKey && lockKey === targetKey) return true;
  }
  return false;
}

export function workflowHasCheckCommand(workflow) {
  if (!workflow || typeof workflow !== 'object') return false;
  return (workflow.nodes ?? []).some(n => Boolean(String(n?.config?.checkCommand ?? '').trim()))
    || (workflow.stages ?? []).some(s => Boolean(String(s?.checkCommand ?? '').trim()));
}

export function wrapProjectionHandle(sessionProjections, key, handle) {
  if (!handle) return null;
  let disposed = false;
  return {
    stateOf(session) {
      if (disposed) return undefined;
      if (typeof handle?.stateOf === 'function') return handle.stateOf(session);
      if (typeof sessionProjections?.stateOf === 'function') return sessionProjections.stateOf(session, key);
      return undefined;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof handle?.dispose === 'function') return handle.dispose();
      if (typeof handle === 'function') return handle();
    },
  };
}
