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
    nameEn: 'Quick: single executor',
    description: 'Один этап исполнения и приёмка по политике карточки (авто-лид или человек).',
    descriptionEn: 'Single execution stage followed by card acceptance policy (auto-lead or human review).',
    stages: [
      {
        id: 'execute',
        title: 'Исполнение',
        titleEn: 'Execution',
        mode: 'single',
        role: 'executor',
        roles: ['executor'],
        readOnly: false,
        criteriaVisibility: 'inherit',
        prompt: 'Выполни задачу согласно описанию. Проверь результат и кратко опиши внесённые изменения.',
        promptEn: 'Complete the task according to the description. Verify the result and briefly summarize the changes made.',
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
    nameEn: 'Feature: analysis → code → review',
    description: 'Исследование без правки файлов, затем реализация и ревью с возвратом на доработку.',
    descriptionEn: 'Read-only exploration first, then implementation and independent review with rework loop.',
    stages: [
      {
        id: 'analysis',
        title: 'Анализ и план',
        titleEn: 'Analysis & plan',
        mode: 'single',
        role: 'analyst',
        roles: ['analyst'],
        readOnly: true,
        criteriaVisibility: 'inherit',
        prompt: 'Изучи задачу и кодовую базу (без изменения файлов). Сформулируй план реализации, затрагиваемые файлы и риски.',
        promptEn: 'Explore the task and codebase (read-only, no file edits). Formulate an implementation plan, affected files, and risks.',
        when: { type: 'always' },
        gate: 'none',
        reworkToStageId: '',
      },
      {
        id: 'implement',
        title: 'Реализация',
        titleEn: 'Implementation',
        mode: 'single',
        role: 'developer',
        roles: ['developer'],
        readOnly: false,
        criteriaVisibility: 'inherit',
        prompt: 'Реализуй задачу по плану предыдущего этапа, выполни релевантные проверки и зафиксируй результат.',
        promptEn: 'Implement the task following the previous stage plan, run relevant checks, and record the result.',
        when: { type: 'always' },
        gate: 'none',
        reworkToStageId: '',
      },
      {
        id: 'review',
        title: 'Ревью',
        titleEn: 'Review',
        mode: 'single',
        role: 'reviewer',
        roles: ['reviewer'],
        readOnly: true,
        criteriaVisibility: 'all',
        prompt: 'Проверь реализацию на ошибки, полноту, тесты и соответствие критериям. Выдели критичные замечания и итог.',
        promptEn: 'Review the implementation for bugs, completeness, tests, and criteria compliance. Highlight critical findings and the final verdict.',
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
    nameEn: 'Role council (parallel → verdict)',
    description: 'Несколько ролей независимо разбирают задачу в read-only, затем синтез и вердикт лида.',
    descriptionEn: 'Multiple roles analyze the task independently in read-only mode, followed by synthesis and lead verdict.',
    stages: [
      {
        id: 'perspectives',
        title: 'Независимый разбор',
        titleEn: 'Independent perspectives',
        mode: 'parallel',
        role: 'analyst',
        roles: ['analyst', 'reviewer'],
        readOnly: true,
        criteriaVisibility: 'all',
        prompt: 'Проведи независимый анализ задачи (только чтение): варианты решения, риски, ограничения и критерии проверки.',
        promptEn: 'Perform an independent read-only analysis of the task: solution options, risks, constraints, and verification criteria.',
        when: { type: 'always' },
        gate: 'none',
        reworkToStageId: '',
      },
      {
        id: 'synthesis',
        title: 'Синтез и решение',
        titleEn: 'Synthesis & decision',
        mode: 'single',
        role: 'architect',
        roles: ['architect'],
        readOnly: true,
        criteriaVisibility: 'all',
        prompt: 'Сравни выводы участников, разреши противоречия и сформулируй итоговую рекомендацию.',
        promptEn: 'Compare participant findings, resolve contradictions, and formulate the final recommendation.',
        when: { type: 'always' },
        gate: 'lead',
        reworkToStageId: 'perspectives',
      },
    ],
  },
];

const LEGACY_BUILTIN_META_EN = Object.freeze({
  'builtin-coordination': {
    name: 'Свободная координация',
    nameEn: 'Free coordination',
    description: '',
    descriptionEn: '',
  },
  'builtin-development': {
    name: 'Разработка со спецификацией и ревью',
    nameEn: 'Spec-driven development & review',
    description: 'OpenSpec planning artifacts, human plan approval, implementation and independent review. Failure never counts as technical success.',
    descriptionEn: 'OpenSpec planning artifacts, human plan approval, implementation and independent review. Failure never counts as technical success.',
  },
});

export function localizedPipelineName(pipelineOrRev, isRu = true) {
  if (isRu) return pipelineOrRev?.workflow?.name ?? pipelineOrRev?.name ?? '';
  const idOrDraft = String(pipelineOrRev?.draftId ?? pipelineOrRev?.id ?? '').trim();
  const presetId = presetIdForDraftId(idOrDraft) ?? (idOrDraft.startsWith('preset:') ? idOrDraft : null);
  const preset = presetId ? BUILTIN_PIPELINES.find((p) => p.id === presetId) : null;
  const legacy = LEGACY_BUILTIN_META_EN[idOrDraft] ?? null;
  const rawName = pipelineOrRev?.workflow !== undefined ? pipelineOrRev.workflow?.name : pipelineOrRev?.name;
  if (preset && (rawName === preset.name || (rawName === undefined && !pipelineOrRev?.workflow))) {
    return preset.nameEn;
  }
  if (legacy && (rawName === legacy.name || (rawName === undefined && !pipelineOrRev?.workflow))) {
    return legacy.nameEn;
  }
  return pipelineOrRev?.nameEn || (pipelineOrRev?.workflow !== undefined ? pipelineOrRev.workflow?.name : pipelineOrRev?.name) || '';
}

export function localizedPipelineDescription(pipelineOrRev, isRu = true) {
  if (isRu) return pipelineOrRev?.workflow?.description ?? pipelineOrRev?.description ?? '';
  const idOrDraft = String(pipelineOrRev?.draftId ?? pipelineOrRev?.id ?? '').trim();
  const presetId = presetIdForDraftId(idOrDraft) ?? (idOrDraft.startsWith('preset:') ? idOrDraft : null);
  const preset = presetId ? BUILTIN_PIPELINES.find((p) => p.id === presetId) : null;
  const legacy = LEGACY_BUILTIN_META_EN[idOrDraft] ?? null;
  const rawDesc = pipelineOrRev?.workflow !== undefined ? pipelineOrRev.workflow?.description : pipelineOrRev?.description;
  if (preset && (rawDesc === preset.description || (rawDesc === undefined && !pipelineOrRev?.workflow))) {
    return preset.descriptionEn;
  }
  if (legacy && (rawDesc === legacy.description || (rawDesc === undefined && !pipelineOrRev?.workflow))) {
    return legacy.descriptionEn;
  }
  return pipelineOrRev?.descriptionEn || (pipelineOrRev?.workflow !== undefined ? pipelineOrRev.workflow?.description : pipelineOrRev?.description) || '';
}

const BUILTIN_STAGE_TITLES_EN = new Map([
  ...BUILTIN_PIPELINES.flatMap((p) => p.stages.map((s) => [`${s.id}:${s.title}`, s.titleEn])),
  ['work:Работа команды', 'Team work'],
  ['plan:Спецификация и дизайн', 'Spec & design'],
  ['implement:Реализация', 'Implementation'],
  ['review:Независимое ревью', 'Independent review'],
]);

const BUILTIN_STAGE_TITLES_BY_TEXT_EN = new Map([
  ...BUILTIN_PIPELINES.flatMap((p) => p.stages.map((s) => [s.title, s.titleEn])),
  ['Работа команды', 'Team work'],
  ['Спецификация и дизайн', 'Spec & design'],
  ['Независимое ревью', 'Independent review'],
]);

export function localizedStageTitle(stage, isRu = true) {
  if (isRu) return stage?.title ?? '';
  if (stage?.titleEn) return stage.titleEn;
  const matched =
    BUILTIN_STAGE_TITLES_EN.get(`${stage?.id ?? ''}:${stage?.title ?? ''}`) ||
    BUILTIN_STAGE_TITLES_BY_TEXT_EN.get(stage?.title ?? '');
  return matched || stage?.title || '';
}

const BUILTIN_STAGE_PROMPTS_EN = new Map(
  BUILTIN_PIPELINES.flatMap((p) => p.stages.map((s) => [`${s.id}:${s.prompt}`, s.promptEn])),
);

const BUILTIN_STAGE_PROMPTS_BY_TEXT_EN = new Map(
  BUILTIN_PIPELINES.flatMap((p) => p.stages.map((s) => [s.prompt, s.promptEn])),
);

export function localizedStagePrompt(stage, isRu = true) {
  if (isRu) return stage?.prompt ?? '';
  if (stage?.promptEn) return stage.promptEn;
  const matched =
    BUILTIN_STAGE_PROMPTS_EN.get(`${stage?.id ?? ''}:${stage?.prompt ?? ''}`) ||
    BUILTIN_STAGE_PROMPTS_BY_TEXT_EN.get(stage?.prompt ?? '');
  return matched || stage?.prompt || '';
}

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
  const checkCommand = String(raw?.checkCommand ?? '').trim().slice(0, 1000);
  const rawCheckVal = raw?.checkTimeoutSeconds;
  const parsedCheckTimeout = rawCheckVal !== undefined && rawCheckVal !== null && rawCheckVal !== ''
    ? Number(rawCheckVal)
    : NaN;
  const checkTimeoutSeconds = checkCommand
    ? (Number.isFinite(parsedCheckTimeout) && parsedCheckTimeout > 0
        ? Math.max(5, Math.min(3600, Math.trunc(parsedCheckTimeout)))
        : 300)
    : undefined;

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
    ...(checkCommand ? { checkCommand, checkTimeoutSeconds } : {}),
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
      nodes.push({
        id: joinId,
        type: 'join',
        label: `${stage.title}: сбор`,
        x: 40 + col * 240,
        y: 140,
        config: {
          ...(stage.checkCommand ? { checkCommand: stage.checkCommand, checkTimeoutSeconds: stage.checkTimeoutSeconds ?? 300 } : {}),
        },
      });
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
          ...(stage.checkCommand ? { checkCommand: stage.checkCommand, checkTimeoutSeconds: stage.checkTimeoutSeconds ?? 300 } : {}),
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
          prompt: `Проверь результат этапа «${stage.title}» на полноту, качество и соответствие критериям приёмки. Обязательно зафиксируй явный вердикт: вызови studio_stage_result({ pass: true|false, summary: "..." }), либо заверши ответ строкой VERDICT: PASS / VERDICT: REWORK, либо верни JSON { "pass": true/false, "result": "..." }.`,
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
        const joinNode = (outgoing.get(targets[0].id) ?? []).map((tId) => byId.get(tId)).find((n) => n?.type === 'join');
        const checkCmd = String(joinNode?.config?.checkCommand ?? targets[0]?.config?.checkCommand ?? '').trim();
        const checkTimeout = Number(joinNode?.config?.checkTimeoutSeconds ?? targets[0]?.config?.checkTimeoutSeconds ?? 300);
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
          ...(checkCmd ? { checkCommand: checkCmd, checkTimeoutSeconds: checkTimeout } : {}),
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
        ...(node.type === 'role' && node.config?.checkCommand ? { checkCommand: String(node.config.checkCommand), checkTimeoutSeconds: Number(node.config.checkTimeoutSeconds ?? 300) } : {}),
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

export function inspectWorkflowStageCompatibility(workflow) {
  if (Array.isArray(workflow?.stages) && workflow.stages.length > 0) {
    return { mode: 'stages', lossy: false, reasons: [], unsupportedNodeIds: [] };
  }
  const nodes = Array.isArray(workflow?.nodes) ? workflow.nodes : [];
  const edges = Array.isArray(workflow?.edges) ? workflow.edges : [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const outgoing = new Map(nodes.map((n) => [n.id, []]));
  const incoming = new Map(nodes.map((n) => [n.id, []]));
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    outgoing.get(edge.source).push(edge);
    incoming.get(edge.target).push(edge);
  }

  const recognizedLeadGateNodes = new Set();
  const recognizedLeadGateEdges = new Set();
  for (const node of nodes) {
    if (node.type === 'role' && String(node.id).endsWith('-lead-gate') && node.config?.role === 'lead') {
      const outEdges = outgoing.get(node.id) ?? [];
      if (outEdges.length === 1 && (outEdges[0].when ?? 'always') === 'always') {
        const condNode = byId.get(outEdges[0].target);
        if (condNode?.type === 'condition' && condNode.config?.sourceNodeId === node.id) {
          const condOut = outgoing.get(condNode.id) ?? [];
          const passEdge = condOut.find((e) => e.when === 'pass');
          const failEdge = condOut.find((e) => e.when === 'fail');
          const failEnd = failEdge ? byId.get(failEdge.target) : null;
          if (
            condOut.length === 2 &&
            passEdge &&
            failEdge &&
            failEnd?.type === 'end' &&
            failEnd.config?.verdict === 'failed' &&
            (incoming.get(failEnd.id)?.length ?? 0) === 1
          ) {
            recognizedLeadGateNodes.add(node.id);
            recognizedLeadGateNodes.add(condNode.id);
            recognizedLeadGateNodes.add(failEnd.id);
            recognizedLeadGateEdges.add(outEdges[0].id);
            recognizedLeadGateEdges.add(passEdge.id);
            recognizedLeadGateEdges.add(failEdge.id);
          }
        }
      }
    }
  }

  const reasons = [];
  const unsupportedNodeIds = [];
  const addReason = (code, nodeId = null) => {
    if (!reasons.includes(code)) reasons.push(code);
    if (nodeId && !unsupportedNodeIds.includes(nodeId)) unsupportedNodeIds.push(nodeId);
  };

  let plainEndCount = 0;
  let stageCapableNodes = 0;

  for (const node of nodes) {
    if (['role', 'team', 'approval'].includes(node.type)) stageCapableNodes += 1;

    if (['artifact', 'subflow', 'team'].includes(node.type)) {
      addReason(`unsupported_node_type:${node.type}`, node.id);
    }
    if (node.type === 'condition' && !recognizedLeadGateNodes.has(node.id)) {
      addReason('unsupported_condition', node.id);
    }
    if (node.type === 'end' && !recognizedLeadGateNodes.has(node.id)) {
      plainEndCount += 1;
      if (plainEndCount > 1 || node.config?.verdict === 'failed' || Boolean(String(node.config?.message ?? '').trim())) {
        addReason('custom_end', node.id);
      }
    }
    if (node.type === 'role') {
      if ((node.config?.maxAttempts ?? 1) > 1 || (node.config?.requiredArtifacts?.length ?? 0) > 0) {
        addReason('unsupported_node_config', node.id);
      }
    }
    if (node.type === 'parallel') {
      const outEdges = outgoing.get(node.id) ?? [];
      const targets = outEdges.map((e) => byId.get(e.target)).filter(Boolean);
      if (targets.length === 0 || targets.some((t) => t.type !== 'role')) {
        addReason('parallel_divergence', node.id);
      } else {
        const firstPrompt = String(targets[0]?.config?.prompt ?? '');
        const firstRo = Boolean(targets[0]?.config?.readOnly);
        if (
          targets.some(
            (t) =>
              Boolean(String(t.config?.checkCommand ?? '').trim()) ||
              String(t.config?.prompt ?? '') !== firstPrompt ||
              Boolean(t.config?.readOnly) !== firstRo ||
              (t.config?.maxAttempts ?? 1) > 1 ||
              (t.config?.requiredArtifacts?.length ?? 0) > 0,
          )
        ) {
          addReason('parallel_divergence', node.id);
        }
      }
    }

    const outEdges = outgoing.get(node.id) ?? [];
    const inEdges = incoming.get(node.id) ?? [];
    if (outEdges.length > 1 && node.type !== 'parallel' && !recognizedLeadGateNodes.has(node.id)) {
      addReason('branching_topology', node.id);
    }
    if (inEdges.length > 1 && node.type !== 'join' && node.type !== 'end') {
      addReason('converging_topology', node.id);
    }
  }

  for (const edge of edges) {
    if ((edge.when ?? 'always') !== 'always' && !recognizedLeadGateEdges.has(edge.id)) {
      addReason('conditional_edges', edge.source);
    }
  }

  if (stageCapableNodes === 0) {
    addReason('no_stages');
  }

  return {
    mode: 'dag',
    lossy: reasons.length > 0,
    reasons,
    unsupportedNodeIds,
  };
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

export function extractTaggedJson(text, tag) {
  const raw = String(text ?? '');
  if (!raw || !tag) return null;
  const escaped = String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idx = raw.search(new RegExp(`${escaped}\\s*[:=]?\\s*\\{`, 'i'));
  if (idx < 0) return null;
  const braceStart = raw.indexOf('{', idx);
  if (braceStart < 0) return null;
  let depth = 0;
  let inString = false;
  let escapedChar = false;
  for (let i = braceStart; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escapedChar) { escapedChar = false; continue; }
      if (ch === '\\') { escapedChar = true; continue; }
      if (ch === '"') { inString = false; }
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(raw.slice(braceStart, i + 1));
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function compileWorkflowWithCoordinator(baseWorkflow, team, { useKanbanColumns = false, isInternalFixture = false } = {}) {
  const mode = team?.coordinatorMode ?? 'none';
  if (mode !== 'orchestrator' && mode !== 'gatekeeper') return baseWorkflow;
  if (useKanbanColumns || isInternalFixture) return baseWorkflow;
  if (!baseWorkflow || !Array.isArray(baseWorkflow.stages) || baseWorkflow.stages.length === 0) return baseWorkflow;

  const nodes = Array.isArray(baseWorkflow.nodes) ? baseWorkflow.nodes.map((n) => structuredClone(n)) : [];
  const edges = Array.isArray(baseWorkflow.edges) ? baseWorkflow.edges.map((e) => structuredClone(e)) : [];
  if (nodes.some((n) => n.id === 'lead-plan' || n.id === 'lead-synthesis' || n.id === 'final-gate')) {
    return baseWorkflow;
  }

  const startNode = nodes.find((n) => n.type === 'start');
  const mainEndNode = nodes.find((n) => n.id === 'end') ?? nodes.find((n) => n.type === 'end' && !/-lead-fail$/i.test(n.id));
  if (!startNode || !mainEndNode) return baseWorkflow;

  const usedNodeIds = new Set(nodes.map((n) => n.id));
  const usedEdgeIds = new Set(edges.map((e) => e.id));
  let edgeSeq = edges.length + 1;
  const nextEdgeId = () => {
    let id = `edge-${edgeSeq++}`;
    while (usedEdgeIds.has(id)) id = `edge-${edgeSeq++}`;
    usedEdgeIds.add(id);
    return id;
  };

  if (mode === 'orchestrator' && !usedNodeIds.has('lead-plan')) {
    const startOutgoing = edges.filter((e) => e.source === startNode.id);
    if (startOutgoing.length > 0) {
      nodes.push({
        id: 'lead-plan',
        type: 'role',
        label: 'Планирование лида',
        x: (startNode.x ?? 40) + 160,
        y: startNode.y ?? 140,
        config: {
          role: 'lead',
          readOnly: true,
          prompt: [
            'Проанализируй задачу и контекст. Составь краткий план выполнения для команды.',
            'Ответь строкой `ORCHESTRATOR_PLAN: { ... }` (JSON), где:',
            '- `brief`: краткий бриф/план для всей команды;',
            '- `roleDirectives`: словарь `{ "<stageId>": "указание для этапа" }` (опционально);',
            '- `skipStageIds`: массив `["<stageId>"]` этапов, которые не нужны для этой задачи (опционально).',
          ].join('\n'),
          maxAttempts: 1,
        },
      });
      usedNodeIds.add('lead-plan');
      for (const edge of startOutgoing) {
        edge.source = 'lead-plan';
      }
      edges.push({ id: nextEdgeId(), source: startNode.id, target: 'lead-plan', when: 'always' });
    }
  }

  const lastStage = baseWorkflow.stages[baseWorkflow.stages.length - 1];
  const lastStageAlreadyLeadGated = Boolean(
    lastStage
    && lastStage.gate === 'lead'
    && (!lastStage.when || lastStage.when.type === 'always'),
  );
  if (!lastStageAlreadyLeadGated) {
    const gateId = mode === 'orchestrator' ? 'lead-synthesis' : 'final-gate';
    const condId = `${gateId}-cond`;
    const failEndId = `${gateId}-fail`;
    const incomingToMainEnd = edges.filter((e) => e.target === mainEndNode.id);
    if (incomingToMainEnd.length > 0 && !usedNodeIds.has(gateId) && !usedNodeIds.has(condId) && !usedNodeIds.has(failEndId)) {
      const gateLabel = mode === 'orchestrator' ? 'Синтез и приёмка лида' : 'Финальный контроль лида';
      const gatePrompt = mode === 'orchestrator'
        ? 'Проверь и синтезируй результаты всех этапов. Обязательно зафиксируй явный вердикт: вызови studio_stage_result({ pass: true|false, summary: "..." }), либо заверши ответ строкой VERDICT: PASS / VERDICT: REWORK, либо верни JSON { "pass": true/false, "result": "..." }.'
        : 'Проверь итоговый результат работы команды на соответствие критериям приёмки. Обязательно зафиксируй явный вердикт: вызови studio_stage_result({ pass: true|false, summary: "..." }), либо заверши ответ строкой VERDICT: PASS / VERDICT: REWORK, либо верни JSON { "pass": true/false, "result": "..." }.';
      nodes.push(
        {
          id: gateId,
          type: 'role',
          label: gateLabel,
          x: mainEndNode.x ?? 800,
          y: mainEndNode.y ?? 140,
          config: { role: 'lead', readOnly: true, prompt: gatePrompt, maxAttempts: 1 },
        },
        {
          id: condId,
          type: 'condition',
          label: `Вердикт: ${gateLabel}`,
          x: (mainEndNode.x ?? 800) + 180,
          y: mainEndNode.y ?? 140,
          config: { sourceNodeId: gateId, field: 'pass', operator: 'equals', value: true },
        },
        {
          id: failEndId,
          type: 'end',
          label: `Отклонено: ${gateLabel}`,
          x: (mainEndNode.x ?? 800) + 180,
          y: (mainEndNode.y ?? 140) + 120,
          config: { verdict: 'failed', message: 'Лид не принял итоговый результат.' },
        },
      );
      mainEndNode.x = (mainEndNode.x ?? 800) + 360;
      for (const edge of incomingToMainEnd) {
        edge.target = gateId;
      }
      edges.push(
        { id: nextEdgeId(), source: gateId, target: condId, when: 'always' },
        { id: nextEdgeId(), source: condId, target: mainEndNode.id, when: 'pass' },
        { id: nextEdgeId(), source: condId, target: failEndId, when: 'fail' },
      );
    }
  }

  return {
    ...baseWorkflow,
    nodes,
    edges,
  };
}
