/**
 * Isomorphic Layer-0 AI Task Triage, Coordinator Mode Presets, and Role Templates
 * for `@local/dsh-team-studio`. Zero Node-only imports so both Host and browser UI can share it.
 */

export const COORDINATOR_MODES = ['orchestrator', 'gatekeeper', 'none'];

export const ROLE_TOOL_LIST = ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'];

export const POLICY_RANKS = Object.freeze({
  analysis: 0,
  'project-edit': 1,
  'trusted-exec': 2,
});

export function allowedToolForPolicy(mode, tool) {
  if (mode === 'trusted-exec') return ROLE_TOOL_LIST.includes(tool);
  if (mode === 'project-edit') return ['read', 'glob', 'grep', 'write', 'edit'].includes(tool);
  return ['read', 'glob', 'grep'].includes(tool);
}

export const COORDINATOR_MODE_PRESETS = {
  orchestrator: {
    id: 'orchestrator',
    titleRu: 'Активный оркестратор',
    titleEn: 'Active orchestrator',
    badgeRu: 'План + контроль + синтез',
    badgeEn: 'Plan + gates + synthesis',
    descRu: 'Сначала декомпозирует задачу, раздаёт адресные директивы ролям, при необходимости пропускает лишние этапы, проверяет гейты и собирает финальный отчёт.',
    descEn: 'Decomposes the task upfront, dispatches tailored role directives, validates stage gates and synthesizes the final result.',
  },
  gatekeeper: {
    id: 'gatekeeper',
    titleRu: 'Приёмщик гейтов',
    titleEn: 'Gate reviewer',
    badgeRu: 'Проверка гейтов',
    badgeEn: 'Gate verification',
    descRu: 'Не тратит токены на старте, а включается на этапах с контролем лида и при авто-приёмке для вердикта accept / rework.',
    descEn: 'Runs only on lead-gated stages and auto-acceptance to issue an accept/rework verdict.',
  },
  none: {
    id: 'none',
    titleRu: 'Без координатора',
    titleEn: 'No coordinator',
    badgeRu: 'Прямой конвейер',
    badgeEn: 'Direct pipeline',
    descRu: 'Роли работают напрямую по этапам конвейера без участия лида; результат уходит сразу на приёмку человеку или в Done.',
    descEn: 'Stage roles execute directly without a coordinator step; final output goes straight to human review or Done.',
  },
};

export const COORDINATOR_PERSONA_PRESETS = [
  {
    id: 'architect-lead',
    labelRu: 'Архитектор-оркестратор',
    labelEn: 'Architect orchestrator',
    titleRu: 'Тимлид-архитектор',
    tools: ['read', 'glob', 'grep'],
    promptRu: 'Ты тимлид-оркестратор. На этапе планирования изучи задачу и проект, выдели ключевые файлы, риски и сформулируй чёткие задания для каждой роли. На этапе приёмки и синтеза проверь доказательства, сопоставь изменения с критериями и выдай объективный вердикт.',
    promptEn: 'You are an orchestrator lead. During planning, inspect the task and project, identify key files and risks, and assign clear directives to each role. During acceptance and synthesis, verify evidence against the acceptance criteria and issue an objective verdict.',
  },
  {
    id: 'strict-gate',
    labelRu: 'Строгий QA-приёмщик',
    labelEn: 'Strict QA gatekeeper',
    titleRu: 'Лид приёмки',
    tools: ['read', 'glob', 'grep', 'pwsh'],
    promptRu: 'Ты строгий лид приёмки. Проверяй факты, реальные файлы и результаты тестов перед принятием. Если не хватает проверок или есть регрессии — отправляй на доработку (rework) с точным списком замечаний.',
    promptEn: 'You are a strict QA gatekeeper. Verify real files, facts, and test outputs before accepting. If checks are missing or regressions appear, send back for rework with an exact list of findings.',
  },
  {
    id: 'council-synth',
    labelRu: 'Синтезатор мнений',
    labelEn: 'Council synthesizer',
    titleRu: 'Модератор совета',
    tools: ['read', 'glob', 'grep'],
    promptRu: 'Ты модератор и синтезатор команды. Сравни аргументы аналитиков и ревьюеров, выяви противоречия, сформулируй единый план решения и оцени его полноту.',
    promptEn: 'You are the team moderator and synthesizer. Compare findings from analysts and reviewers, resolve contradictions, formulate a unified solution plan, and evaluate its completeness.',
  },
];

export const ROLE_PRESETS = [
  {
    id: 'analyst',
    name: 'analyst',
    titleRu: 'Аналитик',
    titleEn: 'Analyst',
    tools: ['read', 'glob', 'grep'],
    promptRu: 'Изучи задачу и кодовую базу в режиме чтения. Найди релевантные файлы, ограничения и сформулируй пошаговый план реализации.',
    promptEn: 'Explore the task and codebase in read-only mode. Identify relevant files and constraints, and produce a step-by-step implementation plan.',
  },
  {
    id: 'developer',
    name: 'developer',
    titleRu: 'Разработчик',
    titleEn: 'Developer',
    tools: ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'],
    promptRu: 'Реализуй задачу аккуратно и минимально необходимыми изменениями. Запусти релевантные тесты/проверки и опиши итог с точными фактами.',
    promptEn: 'Implement the task with clean, minimal changes. Run relevant tests/checks and report the outcome with exact evidence.',
  },
  {
    id: 'reviewer',
    name: 'reviewer',
    titleRu: 'Ревьюер',
    titleEn: 'Reviewer',
    tools: ['read', 'glob', 'grep'],
    promptRu: 'Проведи независимое ревью результата на корректность, граничные случаи, безопасность и соответствие критериям приёмки. Не вноси правки сам.',
    promptEn: 'Perform an independent review for correctness, edge cases, security, and acceptance criteria compliance. Do not edit files yourself.',
  },
  {
    id: 'qa',
    name: 'qa',
    titleRu: 'QA-инженер',
    titleEn: 'QA engineer',
    tools: ['read', 'glob', 'grep', 'pwsh'],
    promptRu: 'Проверь работоспособность решения, запусти тесты и сценарии воспроизведения, зафиксируй точный вывод команд без домыслов.',
    promptEn: 'Verify the solution works, run tests and reproduction scenarios, and record exact command outputs without guesswork.',
  },
  {
    id: 'architect',
    name: 'architect',
    titleRu: 'Архитектор',
    titleEn: 'Architect',
    tools: ['read', 'glob', 'grep'],
    promptRu: 'Оцени архитектурные варианты, интерфейсы модулей и долгосрочные риски; предложи чистую структуру решения.',
    promptEn: 'Evaluate architectural options, module interfaces, and long-term risks; propose a clean solution structure.',
  },
];

export function buildTriageSignature({ title = '', task = '', criteria = '', cwd = '' } = {}) {
  return JSON.stringify([
    String(title ?? '').trim(),
    String(task ?? '').trim(),
    String(criteria ?? '').trim(),
    String(cwd ?? '').trim(),
  ]);
}

function extractRoutePool(models) {
  const pool = [];
  for (const item of Array.isArray(models) ? models : []) {
    if (Array.isArray(item?.models)) {
      for (const m of item.models) {
        if (item.id && m?.id) pool.push({ provider: String(item.id), model: String(m.id) });
      }
    } else if (item?.provider && item?.model) {
      pool.push({ provider: String(item.provider), model: String(item.model) });
    }
  }
  return pool;
}

export function pickDefaultRoute(models, preferredRoute = null) {
  const pool = extractRoutePool(models);
  if (preferredRoute?.provider && preferredRoute?.model) {
    if (!pool.length || pool.some((r) => r.provider === preferredRoute.provider && r.model === preferredRoute.model)) {
      return { provider: String(preferredRoute.provider), model: String(preferredRoute.model) };
    }
  }
  if (!pool.length) return { provider: 'openai', model: 'gpt-4o-mini' };
  const nonAccountPool = pool.filter((r) => r.provider !== 'deepseek-account');
  const candidates = nonAccountPool.length > 0 ? nonAccountPool : pool;
  return (
    candidates.find((r) => /openai-codex|anthropic|openai|zai|gemini/i.test(r.provider)) ??
    candidates.find((r) => /deepseek/i.test(r.provider) && /chat|flash|reason/i.test(r.model)) ??
    candidates[0]
  );
}

export function analyzeTaskRequirements({ title = '', task = '', criteria = '' } = {}) {
  const combined = `${title}\n${task}\n${criteria}`.toLowerCase();

  const writePattern = /(добав|созда|реализ|почин|исправ|измен|рефактор|обнов|внедр|напиш|передел|пересоб|верст|стил|интерфейс|кнопк|баг|ошибк|фикс|implement|fix|add|create|update|refactor|edit|build|patch|ui|css|component|endpoint)/i;
  const execPattern = /(тест|прогон|сборк|собрат|запуст|скрипт|команд|провер|миграц|депло|интеграц|e2e|unit|smoke|npm|pnpm|node|pytest|test|run|build|lint|pwsh|bash|shell|cli|сервер)/i;
  const councilPattern = /(вариант|сравн|архитектур|компромисс|альтернатив|дизайн|выбор стека|совет|мнен|концепц|оцен|rfc|compare|architecture|tradeoff|design options|council)/i;
  const analysisOnlyPattern = /(только анализ|без прав|без изменен|не мен(яй|ять)|проанализируй|аудит|исследуй|объясни|как устроен|отчет|отчёт|review only|read-only|analyze|audit|explain|inspect)/i;
  const complexFeaturePattern = /(нов(ый|ая|ое)\s+фич|функционал|с нуля|подсистем|интеграц|архитектур|модул|плагин|пересоб|workflow|конвейер|авториз|оплат)/i;
  const quickFixPattern = /(быстр|мелк|опечатк|переимен|поправ\s+текст|одну\s+строк|typo|rename|quick)/i;

  const explicitlyReadOnly = analysisOnlyPattern.test(combined) && !/(исправ|почин|реализ|добав|внедр|implement|fix)/i.test(combined);
  const needsExec = !explicitlyReadOnly && execPattern.test(combined);
  const needsWrite = !explicitlyReadOnly && (writePattern.test(combined) || needsExec);
  const isCouncil = councilPattern.test(combined) && !needsWrite;
  const isComplex = complexFeaturePattern.test(combined) || String(task ?? '').trim().length > 260;

  let requiredPolicy = 'analysis';
  if (needsExec) requiredPolicy = 'trusted-exec';
  else if (needsWrite) requiredPolicy = 'project-edit';

  let recommendedPipelineId = 'preset:quick';
  if (isCouncil) recommendedPipelineId = 'preset:council';
  else if (needsWrite && !quickFixPattern.test(combined) && isComplex) recommendedPipelineId = 'preset:feature';
  else if (needsWrite && /(анализ|план|ревью|review|plan)/i.test(combined)) recommendedPipelineId = 'preset:feature';

  const requiredRoles = [];
  if (recommendedPipelineId === 'preset:council') {
    requiredRoles.push('analyst', 'reviewer', 'architect');
  } else if (recommendedPipelineId === 'preset:feature') {
    requiredRoles.push('analyst', 'developer', 'reviewer');
  } else if (needsWrite) {
    requiredRoles.push('developer');
    if (needsExec) requiredRoles.push('reviewer');
  } else {
    requiredRoles.push('analyst');
    if (!quickFixPattern.test(combined)) requiredRoles.push('reviewer');
  }

  return {
    explicitlyReadOnly,
    needsWrite,
    needsExec,
    isCouncil,
    isComplex,
    requiredPolicy,
    recommendedPipelineId,
    requiredRoles,
  };
}

function normalizeTeamEntry(item) {
  if (!item || typeof item !== 'object') return null;
  const team = item.team && typeof item.team === 'object' ? item.team : null;
  const name = String(team?.name ?? item.name ?? item.id ?? '').trim();
  const id = String(item.id ?? '').trim();
  if (!id || !name) return null;
  const draftId = String(item.draftId ?? '').trim();
  const revision = Number(item.revision ?? 1);
  const policyMode = String(team?.policy?.mode ?? item.policyMode ?? 'analysis');
  const coordinatorMode = COORDINATOR_MODES.includes(team?.coordinatorMode ?? item.coordinatorMode)
    ? (team?.coordinatorMode ?? item.coordinatorMode)
    : 'gatekeeper';
  const coordinatorPrompt = String(team?.coordinator?.prompt ?? '');
  const coordinatorTools = Array.isArray(team?.coordinator?.tools ?? item.coordinatorTools)
    ? [...(team?.coordinator?.tools ?? item.coordinatorTools)]
    : [];
  const roles = (Array.isArray(team?.roles ?? item.roles) ? (team?.roles ?? item.roles) : []).map((r) => {
    const tools = Array.isArray(r?.tools)
      ? [...r.tools]
      : r?.hasWrite
        ? ['read', 'glob', 'grep', 'write', 'edit']
        : ['read', 'glob', 'grep'];
    return {
      name: String(r?.name ?? '').trim(),
      title: String(r?.title ?? '').trim(),
      tools,
      prompt: String(r?.prompt ?? ''),
    };
  });
  return {
    id,
    draftId,
    revision,
    name,
    policyMode,
    coordinatorMode,
    coordinatorPrompt,
    coordinatorTools,
    roles,
  };
}

function deduplicateLatestTeams(rawTeams) {
  const byKey = new Map();
  for (const raw of Array.isArray(rawTeams) ? rawTeams : []) {
    const norm = normalizeTeamEntry(raw);
    if (!norm) continue;
    const key = norm.draftId || norm.id;
    const prev = byKey.get(key);
    if (!prev || norm.revision > prev.revision) {
      byKey.set(key, norm);
    }
  }
  return [...byKey.values()];
}

function isDiagnosticFixture(teamEntry, taskText) {
  const hay = `${teamEntry.name}\n${teamEntry.draftId}\n${teamEntry.coordinatorPrompt}\n${teamEntry.roles.map((r) => r.prompt).join('\n')}`.toLowerCase();
  const looksDiagnostic =
    teamEntry.draftId === 'builtin-self-test' ||
    /\[(?:e\d+\s*)?smoke\]|\[self-test\]|facts\.txt|6\s*\*\s*7|только чтение тестового файла|диагностический запуск/.test(hay);
  if (!looksDiagnostic) return false;
  return !/(smoke|self-test|facts\.txt|6\*7|диагностич)/i.test(taskText);
}

export function isSmokeFixture(item) {
  const norm = normalizeTeamEntry(item);
  return norm ? isDiagnosticFixture(norm, '') : false;
}

export function buildProposedTeam({ requirements, task = '', models = [], preferredRoute = null }) {
  const route = pickDefaultRoute(models, preferredRoute);
  const mode = requirements.requiredPolicy;
  const pickTools = (wanted) => wanted.filter((tool) => allowedToolForPolicy(mode, tool));

  let name = 'Команда анализа и аудита';
  let coordinatorMode = 'gatekeeper';
  let coordPreset = COORDINATOR_PERSONA_PRESETS[2];
  let roles = [];

  if (requirements.recommendedPipelineId === 'preset:council') {
    name = 'Совет архитектуры и ревью';
    coordinatorMode = 'orchestrator';
    coordPreset = COORDINATOR_PERSONA_PRESETS[2];
    roles = [
      {
        name: 'analyst',
        title: 'Аналитик',
        ...route,
        tools: ['read', 'glob', 'grep'],
        prompt: ROLE_PRESETS[0].promptRu,
      },
      {
        name: 'reviewer',
        title: 'Критик',
        ...route,
        tools: ['read', 'glob', 'grep'],
        prompt: ROLE_PRESETS[2].promptRu,
      },
      {
        name: 'architect',
        title: 'Архитектор',
        ...route,
        tools: ['read', 'glob', 'grep'],
        prompt: ROLE_PRESETS[4].promptRu,
      },
    ];
  } else if (requirements.needsWrite) {
    name = requirements.needsExec ? 'Разработка и автотесты' : 'Разработка и ревью кода';
    coordinatorMode = requirements.recommendedPipelineId === 'preset:feature' ? 'orchestrator' : 'gatekeeper';
    coordPreset = requirements.needsExec ? COORDINATOR_PERSONA_PRESETS[1] : COORDINATOR_PERSONA_PRESETS[0];
    if (requirements.recommendedPipelineId === 'preset:feature') {
      roles.push({
        name: 'analyst',
        title: 'Аналитик',
        ...route,
        tools: ['read', 'glob', 'grep'],
        prompt: ROLE_PRESETS[0].promptRu,
      });
    }
    roles.push({
      name: 'developer',
      title: 'Разработчик',
      ...route,
      tools: pickTools(['read', 'glob', 'grep', 'write', 'edit', 'pwsh']),
      prompt: ROLE_PRESETS[1].promptRu,
    });
    roles.push({
      name: 'reviewer',
      title: 'Ревьюер',
      ...route,
      tools: pickTools(['read', 'glob', 'grep', ...(requirements.needsExec ? ['pwsh'] : [])]),
      prompt: ROLE_PRESETS[2].promptRu,
    });
  } else {
    name = 'Исследование и проверка';
    coordinatorMode = 'gatekeeper';
    coordPreset = COORDINATOR_PERSONA_PRESETS[0];
    roles = [
      {
        name: 'analyst',
        title: 'Аналитик',
        ...route,
        tools: ['read', 'glob', 'grep'],
        prompt: ROLE_PRESETS[0].promptRu,
      },
      {
        name: 'reviewer',
        title: 'Ревьюер',
        ...route,
        tools: ['read', 'glob', 'grep'],
        prompt: ROLE_PRESETS[2].promptRu,
      },
    ];
  }

  return {
    name,
    coordinatorMode,
    coordinator: {
      name: 'lead',
      title: coordPreset.titleRu,
      ...route,
      tools: pickTools(coordPreset.tools),
      prompt: coordPreset.promptRu,
    },
    roles,
    policy: { mode },
    limits: {
      maxSteps: 60,
      timeoutSeconds: mode === 'analysis' ? 300 : 600,
      maxMessages: 24,
      maxParallel: 3,
      maxAttempts: 2,
      maxTokens: 8192,
      maxTotalTokens: 250000,
    },
  };
}

export function evaluateTeamsForTask({ title = '', task = '', criteria = '', cwd = '', teams = [], pipelines = [], models = [], preferredRoute = null } = {}) {
  const signature = buildTriageSignature({ title, task, criteria, cwd });
  const req = analyzeTaskRequirements({ title, task, criteria });
  const candidates = deduplicateLatestTeams(teams);
  const fullTask = `${title}\n${task}\n${criteria}`;

  let best = null;
  let bestScore = -1e9;
  const reasonsByTeam = new Map();

  for (const team of candidates) {
    const missing = [];
    let score = 0;

    if (isDiagnosticFixture(team, fullTask)) {
      score -= 100;
      missing.push('Диагностический smoke-шаблон с фиксированным сценарием');
    }

    const teamRank = POLICY_RANKS[team.policyMode] ?? 0;
    const reqRank = POLICY_RANKS[req.requiredPolicy] ?? 0;
    if (teamRank < reqRank) {
      score -= 50;
      if (req.requiredPolicy === 'trusted-exec') missing.push('Нужна политика trusted-exec (запуск тестов/команд pwsh)');
      else if (req.requiredPolicy === 'project-edit') missing.push('Нужна политика project-edit или trusted-exec (правка файлов write/edit)');
    } else {
      score += 20;
    }

    const allTools = new Set([
      ...team.coordinatorTools,
      ...team.roles.flatMap((r) => r.tools),
    ]);
    const hasWrite = team.roles.some((r) => r.tools.includes('write') || r.tools.includes('edit'));
    const hasExec = allTools.has('pwsh');

    if (req.needsWrite && !hasWrite) {
      score -= 40;
      missing.push('У ролей нет прав write/edit для изменения файлов');
    } else if (req.needsWrite && hasWrite) {
      score += 25;
    }

    if (req.needsExec && !hasExec) {
      score -= 25;
      missing.push('Нет инструмента pwsh для запуска тестов и проверок');
    } else if (req.needsExec && hasExec) {
      score += 15;
    }

    if (req.recommendedPipelineId === 'preset:feature') {
      if (team.roles.length >= 2) score += 10;
      else missing.push('Для фичи (анализ → код → ревью) желательно минимум 2 отдельные роли');
    } else if (req.recommendedPipelineId === 'preset:council') {
      if (team.roles.length >= 2) score += 10;
      else missing.push('Для консилиума (параллельный разбор и синтез) нужно минимум 2 отдельные роли');
    }

    if (team.coordinatorMode === 'orchestrator' && req.isComplex) score += 8;
    if (teamRank === reqRank) score += 6;

    reasonsByTeam.set(team.id, { score, missing });
    if (score > bestScore) {
      bestScore = score;
      best = team;
    }
  }

  const bestDiag = best ? reasonsByTeam.get(best.id) : { score: -100, missing: ['Нет опубликованных команд'] };
  const isMatch = Boolean(best && bestScore >= 0 && bestDiag.missing.length === 0);

  const recommendedPipelineId = pipelines.some((p) => p.id === req.recommendedPipelineId)
    ? req.recommendedPipelineId
    : pipelines[0]?.id ?? 'preset:quick';

  const suggestedCriteria = String(criteria ?? '').trim()
    ? ''
    : req.needsExec
      ? 'Изменения внесены в код, релевантные тесты/сборка запущены и прошли без ошибок, приведён краткий список изменённых файлов.'
      : req.needsWrite
        ? 'Правки выполнены согласно постановке, нет синтаксических/логических ошибок, перечислены изменённые файлы и ограничения.'
        : 'Проверены реальные файлы проекта, выводы подтверждены конкретными путями и фактами без домыслов.';

  const proposedTeam = buildProposedTeam({ requirements: req, task, models, preferredRoute });

  let summary;
  if (!candidates.length) {
    summary = `Нет опубликованных команд. Для этой задачи рекомендуется политика «${req.requiredPolicy}» и состав: ${proposedTeam.roles.map((r) => r.title || r.name).join(', ')}. Создайте черновик в Team Studio по кнопке ниже.`;
  } else if (isMatch) {
    summary = `Команда «${best.name}» подходит (политика ${best.policyMode}, режим координатора: ${COORDINATOR_MODE_PRESETS[best.coordinatorMode]?.titleRu ?? best.coordinatorMode}). Рекомендуемый конвейер: ${recommendedPipelineId}.`;
  } else {
    const gaps = bestDiag.missing.join('; ');
    summary = `Подходящей опубликованной команды не найдено: у «${best.name}» не хватает возможностей (${gaps}). Рекомендуется создать команду «${proposedTeam.name}» (${req.requiredPolicy}).`;
  }

  return {
    signature,
    verdict: isMatch ? 'match' : 'create_team',
    source: 'heuristic',
    confidence: isMatch ? 'high' : 'medium',
    summary,
    recommendedTeamId: isMatch ? best.id : null,
    bestCandidateId: best?.id ?? null,
    recommendedPipelineId,
    recommendedPolicy: req.needsExec ? 'review' : 'review',
    suggestedCriteria,
    missingCapabilities: bestDiag.missing,
    warnings: !isMatch && best ? [`Если всё же выбрать «${best.name}», учитывайте ограничения: ${bestDiag.missing.join('; ')}`] : [],
    requirements: req,
    proposedTeam,
  };
}

export function sanitizeRoleSlug(raw, used = new Set(), index = 1) {
  const base = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/g, '')
    .slice(0, 26);
  let candidate = base && base !== 'lead' ? base : `worker-${index}`;
  let suffix = 2;
  while (used.has(candidate) || candidate === 'lead') {
    candidate = `${(base || 'worker').slice(0, 20)}-${suffix++}`;
  }
  used.add(candidate);
  return candidate;
}

export function normalizeAiTriageResponse(rawText, baseline, { teams = [], pipelines = [], models = [], preferredRoute = null } = {}) {
  const text = String(rawText ?? '').trim();
  if (!text) return baseline;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidateText = fenced ? fenced[1] : text;
  const firstBrace = candidateText.indexOf('{');
  const lastBrace = candidateText.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return baseline;

  let parsed;
  try {
    parsed = JSON.parse(candidateText.slice(firstBrace, lastBrace + 1));
  } catch {
    return baseline;
  }
  if (!parsed || typeof parsed !== 'object') return baseline;

  const dedupedTeams = deduplicateLatestTeams(teams);
  const findTeam = (ref) => {
    const key = String(ref ?? '').trim();
    if (!key) return null;
    return (
      dedupedTeams.find((tm) => tm.id === key) ??
      dedupedTeams.find((tm) => tm.draftId === key) ??
      dedupedTeams.find((tm) => tm.name.toLowerCase() === key.toLowerCase()) ??
      null
    );
  };
  const findPipeline = (ref) => {
    const key = String(ref ?? '').trim();
    if (!key) return null;
    return (
      pipelines.find((p) => p.id === key) ??
      pipelines.find((p) => p.id === `preset:${key}`) ??
      pipelines.find((p) => String(p.name ?? '').toLowerCase() === key.toLowerCase()) ??
      null
    );
  };

  let verdict = parsed.verdict === 'match' ? 'match' : parsed.verdict === 'create_team' ? 'create_team' : baseline.verdict;
  let matchedTeam = verdict === 'match' ? findTeam(parsed.recommendedTeamId ?? parsed.teamId ?? parsed.recommendedTeamName) : null;
  const warnings = Array.isArray(parsed.warnings) ? parsed.warnings.map((w) => String(w).slice(0, 240)).filter(Boolean) : [...(baseline.warnings ?? [])];
  const missingCapabilities = Array.isArray(parsed.missingCapabilities)
    ? parsed.missingCapabilities.map((m) => String(m).slice(0, 200)).filter(Boolean)
    : [...(baseline.missingCapabilities ?? [])];

  // Safety & capability check: never let AI falsely match a diagnostic fixture or an under-privileged team
  if (matchedTeam) {
    const req = baseline.requirements;
    const teamRank = POLICY_RANKS[matchedTeam.policyMode] ?? 0;
    const reqRank = POLICY_RANKS[req.requiredPolicy] ?? 0;
    const hasWrite = matchedTeam.roles.some((r) => r.tools.includes('write') || r.tools.includes('edit'));
    const allTools = new Set([...matchedTeam.coordinatorTools, ...matchedTeam.roles.flatMap((r) => r.tools)]);
    const isDiag = isDiagnosticFixture(matchedTeam, JSON.stringify(parsed.summary ?? ''));
    if (isDiag || teamRank < reqRank || (req.needsWrite && !hasWrite) || (req.needsExec && !allTools.has('pwsh'))) {
      verdict = 'create_team';
      matchedTeam = null;
      if (!missingCapabilities.length) {
        missingCapabilities.push(...(baseline.missingCapabilities?.length ? baseline.missingCapabilities : ['Выбранная команда не имеет нужных прав или является тестовым шаблоном']));
      }
    }
  } else {
    verdict = 'create_team';
  }

  const matchedPipeline = findPipeline(parsed.recommendedPipelineId ?? parsed.pipelineId) ?? findPipeline(baseline.recommendedPipelineId);
  const route = pickDefaultRoute(models, preferredRoute);

  let proposedTeam = baseline.proposedTeam;
  if (parsed.proposedTeam && typeof parsed.proposedTeam === 'object') {
    const pTeam = parsed.proposedTeam;
    const mode = ['analysis', 'project-edit', 'trusted-exec'].includes(pTeam.policy?.mode ?? pTeam.policyMode)
      ? (pTeam.policy?.mode ?? pTeam.policyMode)
      : baseline.proposedTeam.policy.mode;
    const coordMode = COORDINATOR_MODES.includes(pTeam.coordinatorMode) ? pTeam.coordinatorMode : baseline.proposedTeam.coordinatorMode;
    const used = new Set();
    const rawRoles = Array.isArray(pTeam.roles) && pTeam.roles.length > 0 ? pTeam.roles.slice(0, 8) : baseline.proposedTeam.roles;
    const normRoles = rawRoles.map((r, idx) => ({
      name: sanitizeRoleSlug(r?.name, used, idx + 1),
      ...(r?.title ? { title: String(r.title).trim().slice(0, 80) } : {}),
      provider: route.provider,
      model: route.model,
      prompt: String(r?.prompt ?? '').trim().slice(0, 15000) || `Выполни свою часть задачи качественно (${idx + 1}).`,
      tools: [...new Set((Array.isArray(r?.tools) ? r.tools : []).filter((t) => allowedToolForPolicy(mode, t)))],
    }));
    const rawCoord = pTeam.coordinator && typeof pTeam.coordinator === 'object' ? pTeam.coordinator : baseline.proposedTeam.coordinator;
    proposedTeam = {
      name: String(pTeam.name ?? baseline.proposedTeam.name).trim().slice(0, 96) || baseline.proposedTeam.name,
      coordinatorMode: coordMode,
      coordinator: {
        name: 'lead',
        ...(rawCoord.title ? { title: String(rawCoord.title).trim().slice(0, 80) } : {}),
        provider: route.provider,
        model: route.model,
        prompt: String(rawCoord.prompt ?? '').trim().slice(0, 15000) || baseline.proposedTeam.coordinator.prompt,
        tools: [...new Set((Array.isArray(rawCoord.tools) ? rawCoord.tools : ['read', 'glob', 'grep']).filter((t) => allowedToolForPolicy(mode, t)))],
      },
      roles: normRoles,
      policy: { mode },
      limits: {
        ...baseline.proposedTeam.limits,
        ...(pTeam.limits && typeof pTeam.limits === 'object'
          ? {
              maxTotalTokens: Number.isSafeInteger(pTeam.limits.maxTotalTokens) && pTeam.limits.maxTotalTokens >= 1000
                ? Math.min(pTeam.limits.maxTotalTokens, 32000000)
                : baseline.proposedTeam.limits.maxTotalTokens,
            }
          : {}),
      },
    };
  }

  return {
    ...baseline,
    verdict,
    source: 'ai',
    summary: String(parsed.summary ?? baseline.summary).trim().slice(0, 1500) || baseline.summary,
    recommendedTeamId: matchedTeam ? matchedTeam.id : null,
    recommendedPipelineId: matchedPipeline?.id ?? baseline.recommendedPipelineId,
    recommendedPolicy: parsed.recommendedPolicy === 'auto' ? 'auto' : 'review',
    suggestedCriteria: String(parsed.suggestedCriteria ?? baseline.suggestedCriteria ?? '').trim().slice(0, 1000),
    missingCapabilities,
    warnings,
    proposedTeam,
  };
}
