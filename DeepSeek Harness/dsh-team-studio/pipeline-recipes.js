/**
 * Isomorphic declarative stage pipelines for `@local/dsh-team-studio`.
 * Shared between Host execution (`board-extension.js`) and the browser UI
 * (`client-pipeline-editor.js`, `client-board-seats.js`) with zero Node-only imports.
 */

export const STAGE_WHEN_TYPES = ['always', 'contains', 'not_contains', 'on_rework'];
export const STAGE_GATES = ['none', 'lead', 'human'];
export const STAGE_MODES = ['single', 'parallel'];
export const CRITERIA_VISIBILITIES = ['inherit', 'all', 'lead_only'];

export const BUILTIN_WORKFLOW_DRAFT_IDS = Object.freeze({
  'preset:quick': 'builtin-preset-quick',
  'preset:feature': 'builtin-preset-feature',
  'preset:council': 'builtin-preset-council',
});

export function builtinDraftIdForPreset(presetId) {
  return BUILTIN_WORKFLOW_DRAFT_IDS[String(presetId ?? '').trim()] || null;
}

export function presetIdForDraftId(draftId) {
  const clean = String(draftId ?? '').trim();
  if (!clean) return null;
  return Object.keys(BUILTIN_WORKFLOW_DRAFT_IDS).find((key) => BUILTIN_WORKFLOW_DRAFT_IDS[key] === clean) || null;
}

export const BUILTIN_PIPELINES = [
  {
    id: 'preset:quick',
    builtin: true,
    name: 'Быстро: один исполнитель',
    description: 'Один этап исполнения и приёмка по политике карточки (авто-лид или человек).',
    stages: [
      {
        id: 'execute',
        title: 'Исполнение',
        mode: 'single',
        role: 'executor',
        roles: ['executor'],
        readOnly: false,
        criteriaVisibility: 'inherit',
        prompt: 'Выполни задачу согласно описанию. Проверь результат и кратко опиши внесённые изменения.',
        when: { type: 'always' },
        gate: 'none',
        reworkToStageId: '',
      },
    ],
  },
  {
    id: 'preset:feature',
    builtin: true,
    name: 'Фича: анализ → код → ревью',
    description: 'Исследование без правки файлов, затем реализация и ревью с возвратом на доработку.',
    stages: [
      {
        id: 'analysis',
        title: 'Анализ и план',
        mode: 'single',
        role: 'analyst',
        roles: ['analyst'],
        readOnly: true,
        criteriaVisibility: 'inherit',
        prompt: 'Изучи задачу и кодовую базу (без изменения файлов). Сформулируй план реализации, затрагиваемые файлы и риски.',
        when: { type: 'always' },
        gate: 'none',
        reworkToStageId: '',
      },
      {
        id: 'implement',
        title: 'Реализация',
        mode: 'single',
        role: 'developer',
        roles: ['developer'],
        readOnly: false,
        criteriaVisibility: 'inherit',
        prompt: 'Реализуй задачу по плану предыдущего этапа, выполни релевантные проверки и зафиксируй результат.',
        when: { type: 'always' },
        gate: 'none',
        reworkToStageId: '',
      },
      {
        id: 'review',
        title: 'Ревью',
        mode: 'single',
        role: 'reviewer',
        roles: ['reviewer'],
        readOnly: true,
        criteriaVisibility: 'all',
        prompt: 'Проверь реализацию на ошибки, полноту, тесты и соответствие критериям. Выдели критичные замечания и итог.',
        when: { type: 'always' },
        gate: 'lead',
        reworkToStageId: 'implement',
      },
    ],
  },
  {
    id: 'preset:council',
    builtin: true,
    name: 'Совет ролей (параллельно → вердикт)',
    description: 'Несколько ролей независимо разбирают задачу в read-only, затем синтез и вердикт лида.',
    stages: [
      {
        id: 'perspectives',
        title: 'Независимый разбор',
        mode: 'parallel',
        role: 'analyst',
        roles: ['analyst', 'reviewer'],
        readOnly: true,
        criteriaVisibility: 'all',
        prompt: 'Проведи независимый анализ задачи (только чтение): варианты решения, риски, ограничения и критерии проверки.',
        when: { type: 'always' },
        gate: 'none',
        reworkToStageId: '',
      },
      {
        id: 'synthesis',
        title: 'Синтез и решение',
        mode: 'single',
        role: 'architect',
        roles: ['architect'],
        readOnly: true,
        criteriaVisibility: 'all',
        prompt: 'Сравни выводы участников, разреши противоречия и сформулируй итоговую рекомендацию.',
        when: { type: 'always' },
        gate: 'lead',
        reworkToStageId: 'perspectives',
      },
    ],
  },
];

const clone = (value) => JSON.parse(JSON.stringify(value));

export function sanitizeStageId(raw, fallback = 'stage') {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

export function normalizeStageWhen(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === 'on_rework') return { type: 'on_rework' };
    if (trimmed.startsWith('contains:')) return { type: 'contains', value: trimmed.slice(9).trim() };
    if (trimmed.startsWith('not_contains:')) return { type: 'not_contains', value: trimmed.slice(13).trim() };
    return { type: 'always' };
  }
  if (!raw || typeof raw !== 'object') return { type: 'always' };
  if (typeof raw.contains === 'string' && raw.contains.trim()) {
    return { type: 'contains', value: raw.contains.trim().slice(0, 500) };
  }
  if (typeof raw.notContains === 'string' && raw.notContains.trim()) {
    return { type: 'not_contains', value: raw.notContains.trim().slice(0, 500) };
  }
  const type = STAGE_WHEN_TYPES.includes(raw.type) ? raw.type : 'always';
  if (type === 'contains' || type === 'not_contains') {
    return { type, value: String(raw.value ?? '').trim().slice(0, 500) };
  }
  return { type };
}

export function normalizeStage(raw, index = 0, usedIds = new Set()) {
  const baseId = sanitizeStageId(raw?.id || raw?.title, `stage-${index + 1}`);
  let id = baseId;
  let suffix = 2;
  while (usedIds.has(id)) {
    id = `${baseId.slice(0, 40)}-${suffix++}`;
  }
  usedIds.add(id);

  const mode = raw?.mode === 'parallel' ? 'parallel' : 'single';
  const rawRoles = Array.isArray(raw?.roles)
    ? raw.roles.map((r) => String(r ?? '').trim()).filter(Boolean)
    : [];
  const primaryRole = String(raw?.role ?? '').trim() || rawRoles[0] || 'executor';
  const roles = rawRoles.length > 0 ? [...new Set(rawRoles)] : [primaryRole];
  const gate = STAGE_GATES.includes(raw?.gate) ? raw.gate : 'none';
  const criteriaVisibility = CRITERIA_VISIBILITIES.includes(raw?.criteriaVisibility)
    ? raw.criteriaVisibility
    : 'inherit';

  return {
    id,
    title: String(raw?.title ?? '').trim().slice(0, 100) || `Этап ${index + 1}`,
    mode,
    role: roles[0] || primaryRole,
    roles,
    readOnly: Boolean(raw?.readOnly),
    criteriaVisibility,
    prompt: String(raw?.prompt ?? '').trim().slice(0, 4000),
    when: normalizeStageWhen(raw?.when),
    gate,
    reworkToStageId: String(raw?.reworkToStageId ?? '').trim().slice(0, 48),
  };
}

export function normalizeStages(rawStages) {
  const input = Array.isArray(rawStages) && rawStages.length > 0
    ? rawStages
    : clone(BUILTIN_PIPELINES[0].stages);
  const usedIds = new Set();
  const stages = input.slice(0, 32).map((stage, idx) => normalizeStage(stage, idx, usedIds));
  const validIds = new Set(stages.map((s) => s.id));
  return stages.map((stage) => ({
    ...stage,
    reworkToStageId: validIds.has(stage.reworkToStageId) ? stage.reworkToStageId : '',
  }));
}

export function getPipelinePreset(pipelineId) {
  const found = BUILTIN_PIPELINES.find((preset) => preset.id === pipelineId);
  return found ? clone(found) : null;
}

const WRITE_TOOL_NAMES = new Set(['edit', 'write', 'apply_patch', 'pwsh', 'bash', 'execute', 'exec']);

const ROLE_ALIAS_GROUPS = [
  ['executor', 'developer', 'coder', 'dev', 'implementer', 'engineer', 'worker', 'programmer'],
  ['analyst', 'researcher', 'planner', 'explorer', 'investigator'],
  ['reviewer', 'qa', 'tester', 'verifier', 'critic', 'auditor', 'inspector'],
  ['architect', 'lead', 'coordinator', 'synthesizer'],
];

const hasWriteTools = (roleDef) => {
  const tools = Array.isArray(roleDef?.tools) ? roleDef.tools : [];
  return tools.some((tool) => WRITE_TOOL_NAMES.has(String(tool).toLowerCase()));
};

export function resolveRoleForStage(requestedRole, team, { exclude = [], preferWrite = false } = {}) {
  const want = String(requestedRole ?? '').trim();
  const teamRoles = Array.isArray(team?.roles) ? team.roles.filter((r) => r?.name) : [];
  const coordinatorName = String(team?.coordinator?.name ?? '').trim();
  const allDefs = coordinatorName ? [...teamRoles, { ...team.coordinator, name: coordinatorName, isCoordinator: true }] : teamRoles;
  if (allDefs.length === 0) return want || 'executor';

  const excluded = new Set(exclude.map((item) => String(item).toLowerCase()));
  const pool = teamRoles.filter((r) => !excluded.has(r.name.toLowerCase()));
  const candidates = pool.length > 0 ? pool : teamRoles;

  // 1. Exact match in team roles or coordinator
  if (want) {
    const exact = allDefs.find((r) => r.name.toLowerCase() === want.toLowerCase());
    if (exact && !excluded.has(exact.name.toLowerCase())) return exact.name;
    if (exact && pool.length === 0) return exact.name;
  }

  // 2. Alias group match among non-excluded roles
  const lowerWant = want.toLowerCase();
  const group = ROLE_ALIAS_GROUPS.find((aliases) => aliases.some((alias) => lowerWant.includes(alias)));
  if (group) {
    const aliasMatch = candidates.find((r) => {
      const lowerName = r.name.toLowerCase();
      return group.some((alias) => lowerName.includes(alias));
    });
    if (aliasMatch) return aliasMatch.name;
    if (group.includes('architect') && coordinatorName && !excluded.has(coordinatorName.toLowerCase())) {
      return coordinatorName;
    }
  }

  // 3. Capability-based fallback (prefer write-capable role for coding stages)
  if (preferWrite) {
    const writeRole = candidates.find(hasWriteTools);
    if (writeRole) return writeRole.name;
  }
  if (candidates.length > 0) return candidates[0].name;
  return coordinatorName || want || 'executor';
}

export function resolveRolesForStage(stage, team, stageRolesOverride = {}) {
  const override = stageRolesOverride && stage?.id ? stageRolesOverride[stage.id] : undefined;
  const requestedList = Array.isArray(override)
    ? override.map((r) => String(r ?? '').trim()).filter(Boolean)
    : typeof override === 'string' && override.trim()
      ? [override.trim()]
      : stage?.mode === 'parallel'
        ? (Array.isArray(stage.roles) && stage.roles.length > 0 ? stage.roles : [stage.role])
        : [stage?.role || stage?.roles?.[0]];

  const resolved = [];
  const used = [];
  const preferWrite = stage?.readOnly === false;
  for (const roleName of requestedList) {
    const picked = resolveRoleForStage(roleName, team, {
      exclude: stage?.mode === 'parallel' ? used : [],
      preferWrite,
    });
    if (picked && !resolved.includes(picked)) {
      resolved.push(picked);
    }
    if (picked) used.push(picked);
  }
  return resolved.length > 0 ? resolved : [resolveRoleForStage(stage?.role, team, { preferWrite })];
}

const GENERIC_STAGE_ROLE_SET = new Set(ROLE_ALIAS_GROUPS.flat());

export function isGenericStageRole(roleName) {
  const lower = String(roleName ?? '').trim().toLowerCase();
  return Boolean(lower) && GENERIC_STAGE_ROLE_SET.has(lower);
}

export function resolveTeamMemberProfile(team, requestedRole, { readOnly = false, allowFallback = false } = {}) {
  const want = String(requestedRole ?? '').trim();
  if (!team || !want) return { name: want || 'lead', profile: team?.coordinator };
  if (want.toLowerCase() === 'lead') return { name: 'lead', profile: team.coordinator };

  const roles = Array.isArray(team.roles) ? team.roles.filter((r) => r?.name) : [];
  const exact = roles.find((r) => r.name.toLowerCase() === want.toLowerCase());
  if (exact) return { name: exact.name, profile: exact };

  if (team.coordinator?.name && team.coordinator.name.toLowerCase() === want.toLowerCase()) {
    return { name: team.coordinator.name, profile: team.coordinator };
  }

  const preferWrite = !readOnly;
  const canFallback = allowFallback || isGenericStageRole(want);
  if (canFallback && roles.length > 0) {
    const resolvedName = resolveRoleForStage(want, team, { preferWrite });
    const matched = roles.find((r) => r.name === resolvedName);
    if (matched) return { name: matched.name, profile: matched };
    if (team.coordinator && (team.coordinator.name === resolvedName || resolvedName === 'lead')) {
      return { name: team.coordinator.name || 'lead', profile: team.coordinator };
    }
  }
  return null;
}

export function compileStagesToWorkflow(meta, rawStages) {
  const stages = normalizeStages(rawStages);
  const name = String(meta?.name ?? '').trim().slice(0, 100) || 'Конвейер';
  const description = typeof meta?.description === 'string' ? meta.description.slice(0, 4000) : '';

  const nodes = [{ id: 'start', type: 'start', label: 'Старт', x: 40, y: 140, config: {} }];
  const edges = [];
  let prevLinks = [{ id: 'start', when: 'always' }];
  let col = 1;
  let edgeIndex = 1;
  const usedNodeIds = new Set(['start', 'end']);
  const uniqueNodeId = (preferred) => {
    const base = sanitizeStageId(preferred, 'node');
    let next = base;
    let n = 2;
    while (usedNodeIds.has(next)) next = `${base.slice(0, 40)}-${n++}`;
    usedNodeIds.add(next);
    return next;
  };
  const connect = (fromLinks, targetId) => {
    for (const link of fromLinks) {
      edges.push({ id: `edge-${edgeIndex++}`, source: link.id, target: targetId, when: link.when || 'always' });
    }
  };

  for (const stage of stages) {
    const roles = stage.mode === 'parallel' && stage.roles.length > 1 ? stage.roles : [stage.role || stage.roles[0] || 'executor'];
    if (stage.mode === 'parallel' && roles.length > 1) {
      const splitId = uniqueNodeId(`${stage.id}-split`);
      nodes.push({ id: splitId, type: 'parallel', label: stage.title, x: 40 + col * 240, y: 140, config: {} });
      connect(prevLinks, splitId);
      col += 1;

      const branchIds = [];
      const startY = Math.max(40, 140 - Math.floor((roles.length - 1) * 55));
      roles.forEach((roleName, idx) => {
        const branchId = uniqueNodeId(`${stage.id}-${idx + 1}`);
        nodes.push({
          id: branchId,
          type: 'role',
          label: `${stage.title}: ${roleName}`,
          x: 40 + col * 240,
          y: startY + idx * 110,
          config: {
            role: roleName,
            prompt: stage.prompt || stage.title,
            ...(stage.readOnly ? { readOnly: true } : {}),
            maxAttempts: 1,
          },
        });
        connect([{ id: splitId, when: 'always' }], branchId);
        branchIds.push(branchId);
      });
      col += 1;

      const joinId = uniqueNodeId(`${stage.id}-join`);
      nodes.push({ id: joinId, type: 'join', label: `${stage.title}: сбор`, x: 40 + col * 240, y: 140, config: {} });
      connect(branchIds.map((id) => ({ id, when: 'always' })), joinId);
      prevLinks = [{ id: joinId, when: 'always' }];
      col += 1;
    } else {
      const nodeId = uniqueNodeId(stage.id);
      nodes.push({
        id: nodeId,
        type: 'role',
        label: stage.title,
        x: 40 + col * 240,
        y: 140,
        config: {
          role: roles[0],
          prompt: stage.prompt || stage.title,
          ...(stage.readOnly ? { readOnly: true } : {}),
          maxAttempts: 1,
        },
      });
      connect(prevLinks, nodeId);
      prevLinks = [{ id: nodeId, when: 'always' }];
      col += 1;
    }

    if (stage.gate === 'human') {
      const gateId = uniqueNodeId(`${stage.id}-gate`);
      nodes.push({
        id: gateId,
        type: 'approval',
        label: `Согласование: ${stage.title}`,
        x: 40 + col * 240,
        y: 140,
        config: { prompt: `Проверь и согласуй результат этапа «${stage.title}».` },
      });
      connect(prevLinks, gateId);
      prevLinks = [{ id: gateId, when: 'always' }];
      col += 1;
    } else if (stage.gate === 'lead') {
      const leadId = uniqueNodeId(`${stage.id}-lead-gate`);
      nodes.push({
        id: leadId,
        type: 'role',
        label: `Проверка лида: ${stage.title}`,
        x: 40 + col * 240,
        y: 140,
        config: {
          role: 'lead',
          prompt: `Проверь результат этапа «${stage.title}» на полноту, качество и соответствие критериям приёмки. Верни JSON-объект { "pass": true/false, "result": "..." }.`,
          readOnly: true,
          maxAttempts: 1,
        },
      });
      connect(prevLinks, leadId);
      col += 1;

      const condId = uniqueNodeId(`${stage.id}-lead-cond`);
      nodes.push({
        id: condId,
        type: 'condition',
        label: `Вердикт лида: ${stage.title}`,
        x: 40 + col * 240,
        y: 140,
        config: { sourceNodeId: leadId, field: 'pass', operator: 'equals', value: true },
      });
      connect([{ id: leadId, when: 'always' }], condId);

      const failEndId = uniqueNodeId(`${stage.id}-lead-fail`);
      nodes.push({
        id: failEndId,
        type: 'end',
        label: `Отклонено: ${stage.title}`,
        x: 40 + col * 240,
        y: 260,
        config: { verdict: 'failed', message: `Лид не принял этап «${stage.title}».` },
      });
      connect([{ id: condId, when: 'fail' }], failEndId);

      prevLinks = [{ id: condId, when: 'pass' }];
      col += 1;
    }
  }

  nodes.push({ id: 'end', type: 'end', label: 'Финиш', x: 40 + col * 240, y: 140, config: {} });
  connect(prevLinks, 'end');

  return {
    name,
    ...(description ? { description } : {}),
    stages,
    nodes,
    edges,
  };
}

export function extractStagesFromWorkflow(workflow) {
  if (Array.isArray(workflow?.stages) && workflow.stages.length > 0) {
    return normalizeStages(workflow.stages);
  }
  const nodes = Array.isArray(workflow?.nodes) ? workflow.nodes : [];
  const edges = Array.isArray(workflow?.edges) ? workflow.edges : [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const indegree = new Map(nodes.map((node) => [node.id, 0]));
  const outgoing = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    outgoing.get(edge.source).push(edge.target);
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  }

  // Topological order broken by left-to-right canvas position
  const comparePos = (aId, bId) => {
    const a = byId.get(aId);
    const b = byId.get(bId);
    return (a?.x ?? 0) - (b?.x ?? 0) || (a?.y ?? 0) - (b?.y ?? 0);
  };
  const queue = nodes.filter((n) => (indegree.get(n.id) ?? 0) === 0).map((n) => n.id).sort(comparePos);
  const ordered = [];
  const visited = new Set();
  while (queue.length > 0) {
    const currentId = queue.shift();
    if (visited.has(currentId)) continue;
    visited.add(currentId);
    ordered.push(currentId);
    for (const nextId of outgoing.get(currentId) ?? []) {
      indegree.set(nextId, (indegree.get(nextId) ?? 1) - 1);
      if (indegree.get(nextId) <= 0) {
        queue.push(nextId);
        queue.sort(comparePos);
      }
    }
  }
  for (const node of [...nodes].sort((a, b) => (a.x ?? 0) - (b.x ?? 0))) {
    if (!visited.has(node.id)) ordered.push(node.id);
  }

  const consumed = new Set();
  const stages = [];
  for (const id of ordered) {
    if (consumed.has(id)) continue;
    const node = byId.get(id);
    if (!node || node.type === 'start' || node.type === 'end' || node.type === 'join' || node.type === 'condition') continue;
    if (node.type === 'parallel') {
      const targets = (outgoing.get(id) ?? []).map((tId) => byId.get(tId)).filter((n) => n?.type === 'role');
      if (targets.length > 0) {
        targets.forEach((n) => consumed.add(n.id));
        const roles = targets.map((n) => String(n.config?.role ?? 'executor').trim() || 'executor');
        stages.push({
          id: sanitizeStageId(id.replace(/-split$/, ''), `stage-${stages.length + 1}`),
          title: node.label || 'Параллельный этап',
          mode: 'parallel',
          role: roles[0],
          roles,
          readOnly: targets.every((n) => Boolean(n.config?.readOnly)),
          criteriaVisibility: 'inherit',
          prompt: String(targets[0]?.config?.prompt ?? ''),
          when: { type: 'always' },
          gate: 'none',
          reworkToStageId: '',
        });
        continue;
      }
    }
    if (node.type === 'role' && node.id.endsWith('-lead-gate') && node.config?.role === 'lead' && stages.length > 0 && stages[stages.length - 1].gate === 'none') {
      const nextCond = (outgoing.get(id) ?? []).map((tId) => byId.get(tId)).find((n) => n?.type === 'condition' && n.config?.sourceNodeId === id);
      if (nextCond) {
        stages[stages.length - 1].gate = 'lead';
        consumed.add(nextCond.id);
        continue;
      }
    }
    if (node.type === 'role' || node.type === 'team') {
      const roleName = node.type === 'role' ? String(node.config?.role ?? 'executor').trim() || 'executor' : 'lead';
      stages.push({
        id: sanitizeStageId(node.id, `stage-${stages.length + 1}`),
        title: node.label || roleName,
        mode: 'single',
        role: roleName,
        roles: [roleName],
        readOnly: node.type === 'role' ? Boolean(node.config?.readOnly) : false,
        criteriaVisibility: 'inherit',
        prompt: String(node.config?.prompt ?? ''),
        when: { type: 'always' },
        gate: 'none',
        reworkToStageId: '',
      });
    } else if (node.type === 'approval') {
      if (stages.length > 0 && stages[stages.length - 1].gate === 'none') {
        stages[stages.length - 1].gate = 'human';
      } else {
        stages.push({
          id: sanitizeStageId(node.id, `stage-${stages.length + 1}`),
          title: node.label || 'Согласование',
          mode: 'single',
          role: 'lead',
          roles: ['lead'],
          readOnly: true,
          criteriaVisibility: 'lead_only',
          prompt: String(node.config?.prompt ?? ''),
          when: { type: 'always' },
          gate: 'human',
          reworkToStageId: '',
        });
      }
    }
  }

  return normalizeStages(stages);
}

export function evaluateStageWhen(when, { round = 1, previousOutput = '' } = {}) {
  const norm = normalizeStageWhen(when);
  if (norm.type === 'always') return true;
  if (norm.type === 'on_rework') return Number(round) > 1;
  const haystack = String(previousOutput ?? '').toLowerCase();
  const needle = String(norm.value ?? '').toLowerCase();
  if (!needle) return true;
  if (norm.type === 'contains') return haystack.includes(needle);
  if (norm.type === 'not_contains') return !haystack.includes(needle);
  return true;
}
