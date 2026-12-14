// Pure editor factory: navigation never calls the backend or grants execution authority.
import {
  COORDINATOR_MODES,
  COORDINATOR_MODE_PRESETS,
  COORDINATOR_PERSONA_PRESETS,
  ROLE_PRESETS,
  allowedToolForPolicy,
} from './triage-advisor.js';
import { BUILTIN_PIPELINES, localizedPipelineName, presetIdForDraftId } from './pipeline-recipes.js';

export const teamEditorText = {
  en: {
    composition: 'Composition', instructions: 'Instructions', rights: 'Rights', limits: 'Limits',
    participants: 'Participants', selectedParticipant: 'Selected participant', noTools: 'No project tools',
    unsavedNewDraft: 'New unsaved draft',
    savedUnpublished: 'Draft saved · not published', matchesPublished: 'Matches latest publication',
    changesSincePublished: 'Changes since latest publication', noChanges: 'No changes', firstPublication: 'Not published yet',
    compositionChanged: 'Composition / models', instructionsChanged: 'Instructions', rightsChanged: 'Rights', limitsChanged: 'Limits', nameChanged: 'Name', otherChanged: 'Other settings',
    publicationHelp: 'Save & publish in 1 click so this team becomes available to tasks and AI triage.',
    publishSavedOnlyHelp: 'Publishes the last saved draft without saving newer edits — use Save & publish instead.',
    permissionsHelp: 'Team policy limits each participant’s tools. Broadening policy does not auto-enable tools; narrowing removes forbidden tools.',
    inheritedTools: 'Tools copied from the selected participant; review Rights before publishing.',
    legacyTokensHelp: 'Tokens per model response (maxTokens), not the total run budget.',
    quotaHelp: 'Shared input+output token budget enforced live by the server across turns and pipeline stages; exceeding it settles as budget_exceeded. Leave empty for no total cap.',
    teamWipHelp: 'Concurrent active runs allowed per team (FIFO queue when full). Enforced uniformly on Studio board, chat dock, and external Task Board.',
    latestPublication: 'Latest publication', technicalDetails: 'Technical details', saveDraft: 'Save draft', saveAndPublish: 'Save & publish',
    gateScope: 'Gate verification', orchestratorScope: 'Active orchestrator', execScope: 'Write & shell', editScope: 'Project edit', readScope: 'Read & analysis',
    policyAndQuota: 'Policy ceiling & run budget', unsetQuota: 'not set',
    coordModeLabel: 'Coordinator mode', coordDisabledBanner: 'Coordinator disabled (none) — pipeline stages execute directly without lead planning, gates, or synthesis.',
    coordPersonaLabel: 'Coordinator presets:', roleTitle: 'Display title (optional)',
    memberTools: 'Participant tools', memberToolsHint: 'Click pills to toggle tools. Locked tools (🔒) require Project edit or Trusted processes policy below.',
    rolePresetsLabel: 'Add role preset:', advancedLimits: 'Advanced limits (messages, parallel workers, attempts)',
    coordinatorCard: 'Coordinator',
    teamWipLimit: 'Team WIP limit (concurrent tasks)', teamWipUnlimited: 'Unlimited',
    linkedTaskPendingTitle: 'Team drafted for task',
    linkedTaskPendingHint: 'Review roles, tools and limits below, then click Save & publish — the published team will automatically bind to this waiting task without starting it.',
    linkedTaskBoundTitle: 'Published & attached to task',
    linkedTaskStartBtn: '▶ Start task now',
    linkedTaskBackChatBtn: '← Return to chat',
    linkedTaskOpenBoardBtn: 'Open board ↗',
    linkedTaskCriteriaLabel: 'Criteria',
    defaultPipelineLabel: 'Default scenario (stages)',
    defaultPipelineAuto: 'Not pinned (chosen per task / card)',
    openPipelinesBtn: 'Scenarios ↗',
    applyModelAllBtn: 'Apply this model to entire team',
    brokenAccountWarn: 'Roles using deepseek-account often fail with [TRANSPORT]:',
    switchAccountRolesBtn: '⚡ Switch deepseek-account roles to',
    noModelsWarn: 'No LLM models are configured in this profile yet. Configure a provider and model in Harness Settings before saving or publishing a team.',
    noModelsOption: 'No models configured…',
    kanbanTitle: 'Role-bound Kanban columns (status → role)',
    kanbanHint: 'Moving a card into a column automatically activates its pinned role — reusing the role session, starting a fresh session, or sharing one card session.',
    kanbanOffBadge: 'Standard columns',
    kanbanActiveBadge: 'Active columns:',
    kanbanPreset4Btn: '✨ Preset: Analysis → Dev → Test → Review',
    kanbanAddColBtn: '+ Add column',
    kanbanClearBtn: 'Disable role columns',
    kanbanColName: 'Column / status',
    kanbanColRole: 'Assigned role',
    kanbanColSession: 'Session mode',
    kanbanSessionReuseRole: '💬 Reuse role session',
    kanbanSessionFresh: '🆕 Fresh session each entry',
    kanbanSessionReuseCard: '🔗 Shared card session',
    kanbanAutoStart: 'Auto-start role on move',
    kanbanReadOnly: 'Read-only',
    kanbanAutoAdvance: 'Auto-advance on success',
    kanbanColPrompt: 'Role instructions for this status (optional)',
    kanbanChanged: 'Kanban columns',
    agentPresetLabel: 'Role preset (skills & instructions)',
    agentPresetStandard: 'Standard (no role preset)',
    agentPresetHint: 'Optional per role: applies the selected agent preset (skills, MCPs, read-only guards) in the unified server session driver and scopes shared card sessions by preset.',
    agentPresetMissing: 'not installed',
    new1cTeamBtn: '+ 1C team',
    restoreRevisionBtn: '↩ Restore draft from revision',
    restoreRevisionConfirm: 'Replace current draft with this published revision?',
    archiveRevisionBtn: 'Archive revision',
    unarchiveRevisionBtn: 'Unarchive revision',
    prePublishCheckBtn: 'Pre-publish check',
    prePublishOk: '✓ Ready to publish: roles, models, policy, and columns passed validation.',
    kanbanOverwriteConfirm: 'Replace existing role kanban columns?',
    colMoveUpLabel: 'Move column up',
    colMoveDownLabel: 'Move column down',
    colRemoveLabel: 'Remove column',
    capabilityHintRead: 'Read/search only — files and commands blocked.',
    capabilityHintEdit: 'Read + project file edit — shell commands disabled.',
    capabilityHintExec: 'File edit + host commands (each command needs explicit approval).',
  },
  ru: {
    composition: 'Состав', instructions: 'Инструкции', rights: 'Права', limits: 'Лимиты',
    participants: 'Участники', selectedParticipant: 'Выбранный участник', noTools: 'Без инструментов проекта',
    unsavedNewDraft: 'Новый несохранённый черновик',
    savedUnpublished: 'Черновик сохранён · не опубликован', matchesPublished: 'Совпадает с последней публикацией',
    changesSincePublished: 'Изменения с последней публикации', noChanges: 'Нет изменений', firstPublication: 'Ещё не опубликовано',
    compositionChanged: 'Состав / модели', instructionsChanged: 'Инструкции', rightsChanged: 'Права', limitsChanged: 'Лимиты', nameChanged: 'Название', otherChanged: 'Другие настройки',
    publicationHelp: 'Нажмите «Сохранить и опубликовать», чтобы версия сразу стала доступна задачам и диспетчеру.',
    publishSavedOnlyHelp: 'Публикует уже сохранённый черновик без новых правок — для правок используйте «Сохранить и опубликовать».',
    permissionsHelp: 'Политика команды ограничивает инструменты участников. Расширение политики не включает инструменты автоматически; сужение убирает запрещённые инструменты.',
    inheritedTools: 'Инструменты скопированы у выбранного участника; проверьте права перед публикацией.',
    legacyTokensHelp: 'Токены на один ответ модели (maxTokens), а не бюджет всего запуска.',
    quotaHelp: 'Общий бюджет входных и выходных токенов, контролируемый сервером между ходами и этапами; при превышении запуск завершается как budget_exceeded. Пусто — без общего лимита.',
    teamWipHelp: 'Максимум одновременных запусков на команду (очередь FIFO). Действует едино на доске Studio, в чате и на внешней доске задач.',
    latestPublication: 'Последняя публикация', technicalDetails: 'Технические сведения', saveDraft: 'Сохранить черновик', saveAndPublish: 'Сохранить и опубликовать',
    gateScope: 'Проверка гейтов', orchestratorScope: 'Активный оркестратор', execScope: 'Исполнение и тесты', editScope: 'Правка файлов', readScope: 'Чтение и план',
    policyAndQuota: 'Политика безопасности и квота запуска', unsetQuota: 'не задан',
    coordModeLabel: 'Режим координатора', coordDisabledBanner: 'Координатор отключён (none) — этапы конвейера выполняются напрямую без планирования, гейтов и синтеза лида.',
    coordPersonaLabel: 'Профили координатора:', roleTitle: 'Отображаемое название (необязательно)',
    memberTools: 'Инструменты участника', memberToolsHint: 'Нажимайте пиллы для включения/выключения. Инструменты с 🔒 открываются при смене политики ниже.',
    rolePresetsLabel: 'Добавить роль по шаблону:', advancedLimits: 'Дополнительные лимиты (сообщения, параллельность, попытки)',
    coordinatorCard: 'Координатор',
    teamWipLimit: 'Лимит WIP команды (параллельных задач)', teamWipUnlimited: 'Без лимита',
    linkedTaskPendingTitle: 'Команда создаётся под задачу',
    linkedTaskPendingHint: 'Проверьте роли, инструменты и права ниже и нажмите «Сохранить и опубликовать» — команда автоматически привяжется к отложенной задаче без автозапуска.',
    linkedTaskBoundTitle: 'Команда опубликована и подставлена в задачу',
    linkedTaskStartBtn: '▶ Запустить задачу сейчас',
    linkedTaskBackChatBtn: '← Вернуться в чат',
    linkedTaskOpenBoardBtn: 'Открыть доску ↗',
    linkedTaskCriteriaLabel: 'Критерии',
    defaultPipelineLabel: 'Сценарий этапов по умолчанию',
    defaultPipelineAuto: 'Не задан (выбирается на карточке / задаче)',
    openPipelinesBtn: 'Сценарии ↗',
    applyModelAllBtn: 'Применить эту модель ко всей команде',
    brokenAccountWarn: 'У части участников выбран провайдер deepseek-account (часто падает с ошибкой транспорта [TRANSPORT]):',
    switchAccountRolesBtn: '⚡ Переключить их на',
    noModelsWarn: 'В этом профиле пока не настроены модели LLM. Подключите провайдера и модель в настройках Harness перед сохранением или публикацией команды.',
    noModelsOption: 'Модели не настроены…',
    kanbanTitle: 'Канбан-статусы по ролям (колонка → роль)',
    kanbanHint: 'При переводе карточки в колонку автоматически активируется закреплённая за ней роль — в сеансе роли, отдельным сеансом или в общем чате карточки.',
    kanbanOffBadge: 'Стандартные колонки',
    kanbanActiveBadge: 'Активно колонок:',
    kanbanPreset4Btn: '✨ Шаблон: Анализ → Разработка → Тестирование → Ревью',
    kanbanAddColBtn: '+ Добавить колонку',
    kanbanClearBtn: 'Отключить ролевой канбан',
    kanbanColName: 'Колонка / статус',
    kanbanColRole: 'Закреплённая роль',
    kanbanColSession: 'Режим сеанса',
    kanbanSessionReuseRole: '💬 Продолжать в сеансе роли',
    kanbanSessionFresh: '🆕 Отдельный новый сеанс',
    kanbanSessionReuseCard: '🔗 Общий сеанс карточки',
    kanbanAutoStart: 'Автозапуск роли при входе',
    kanbanReadOnly: 'Только чтение',
    kanbanAutoAdvance: 'Автопереход дальше',
    kanbanColPrompt: 'Инструкция для роли в этом статусе (необязательно)',
    kanbanChanged: 'Канбан-колонки',
    agentPresetLabel: 'Пресет роли (скиллы и инструкции)',
    agentPresetStandard: 'Стандартный (без пресета)',
    agentPresetHint: 'Настраивается отдельно для каждой роли: подключает скиллы, MCP и read-only ограничения выбранного пресета в едином серверном драйвере сессий и изолирует общую сессию по пресету.',
    agentPresetMissing: 'не установлен',
    new1cTeamBtn: '+ 1С-команда',
    restoreRevisionBtn: '↩ Восстановить черновик из ревизии',
    restoreRevisionConfirm: 'Заменить текущий черновик выбранной опубликованной ревизией?',
    archiveRevisionBtn: 'Архивировать ревизию',
    unarchiveRevisionBtn: 'Разархивировать ревизию',
    prePublishCheckBtn: 'Проверить перед публикацией',
    prePublishOk: '✓ Готово к публикации: роли, модели, политика и колонки прошли проверку.',
    kanbanOverwriteConfirm: 'Заменить текущие ролевые канбан-колонки?',
    colMoveUpLabel: 'Переместить колонку выше',
    colMoveDownLabel: 'Переместить колонку ниже',
    colRemoveLabel: 'Удалить колонку',
    capabilityHintRead: 'Только чтение/поиск — правка файлов и команды заблокированы.',
    capabilityHintEdit: 'Чтение и правка файлов проекта — запуск команд отключён.',
    capabilityHintExec: 'Правка файлов и команды хоста (каждая команда требует явного подтверждения).',
  },
};

const TOOLS = ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'];
const allowed = (mode, tool) => allowedToolForPolicy(mode, tool);
const canonical = value => JSON.stringify(value && typeof value === 'object' ? (Array.isArray(value) ? value.map(v => JSON.parse(canonical(v))) : Object.fromEntries(Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => [k, JSON.parse(canonical(value[k]))]))) : value ?? null);

export function teamEditorChanges(team, published) {
  if (!published) return [];
  const members = value => [value.coordinator, ...(value.roles ?? [])];
  const composition = value => ({
    coordinatorMode: value.coordinatorMode ?? 'gatekeeper',
    defaultPipelineId: value.defaultPipelineId ?? '',
    members: members(value).map(({ name, title, provider, model, reasoningEffort, agentPreset }) => ({
      name,
      title,
      provider,
      model,
      reasoningEffort,
      agentPreset: agentPreset ?? '',
    })),
  });
  const rights = value => ({ policy: value.policy, tools: members(value).map(member => member.tools) });
  const pairs = [
    ['nameChanged', team.name, published.name],
    ['compositionChanged', composition(team), composition(published)],
    ['instructionsChanged', members(team).map(m => m.prompt), members(published).map(m => m.prompt)],
    ['rightsChanged', rights(team), rights(published)],
    ['limitsChanged', team.limits, published.limits],
    ['kanbanChanged', team.kanbanColumns ?? [], published.kanbanColumns ?? []],
  ];
  const changes = pairs.filter(([, a, b]) => canonical(a) !== canonical(b)).map(([key]) => key);
  if (!changes.length && canonical(team) !== canonical(published)) changes.push('otherChanged');
  return changes;
}

export function build1cTeamTemplate(data, { isRu = true } = {}) {
  const models = Array.isArray(data?.models) ? data.models : [];
  const flatRoutes = [];
  for (const p of models) {
    for (const m of p?.models ?? []) {
      flatRoutes.push({ provider: p.id, model: m.id });
    }
  }
  const preferred = flatRoutes.find(r => r.provider === 'grandtrade' && r.model === 'yandex-deepseek-flash')
    ?? flatRoutes.find(r => r.provider !== 'deepseek-account')
    ?? flatRoutes[0]
    ?? { provider: '', model: '' };
  const routeOnly = { provider: preferred.provider, model: preferred.model };
  const presetIds = new Set((Array.isArray(data?.agentPresets) ? data.agentPresets : []).map(p => String(p?.id ?? '').trim()).filter(Boolean));
  const pickPreset = id => (presetIds.has(id) ? { agentPreset: id } : {});
  return {
    name: isRu ? 'Команда 1С (ГрандТрейд)' : '1C Team (GrandTrade)',
    coordinatorMode: 'gatekeeper',
    defaultPipelineId: 'preset:feature',
    coordinator: {
      name: 'lead',
      title: isRu ? 'Координатор 1С' : '1C Coordinator',
      ...routeOnly,
      ...pickPreset('gt-1c-lead-analyst'),
      tools: ['read', 'glob', 'grep'],
      prompt: 'Координируй этапы 1С-задачи, проверяй полноту требований, соответствие критериям приёмки и выноси итоговый вердикт card_verdict.',
    },
    roles: [
      {
        name: 'analyst',
        title: isRu ? 'Аналитик 1С' : '1C Analyst',
        ...routeOnly,
        ...pickPreset('gt-1c-analyst'),
        tools: ['read', 'glob', 'grep'],
        prompt: 'Изучи постановку (Яндекс Трекер/Вики), проверь объекты метаданных в onec-lite и ИТС, подготовь детальный план доработки.',
      },
      {
        name: 'developer',
        title: isRu ? 'Разработчик 1С' : '1C Developer',
        ...routeOnly,
        ...pickPreset('gt-1c-developer'),
        tools: ['read', 'glob', 'grep', 'write', 'edit'],
        prompt: 'Реализуй доработку по плану, проверь BSL-код через check_bsl и соблюдай стандарты 1С/БСП.',
      },
      {
        name: 'reviewer',
        title: isRu ? 'Ревьюер 1С' : '1C Reviewer',
        ...routeOnly,
        ...pickPreset('gt-1c-lead-dev'),
        tools: ['read', 'glob', 'grep'],
        prompt: 'Проверь код по стандартам v8std, BSL LS и критериям приёмки; укажи критичные замечания или подтверди готовность.',
      },
      {
        name: 'qa',
        title: isRu ? 'QA 1С' : '1C QA',
        ...routeOnly,
        ...pickPreset('gt-1c-qa'),
        tools: ['read', 'glob', 'grep'],
        prompt: 'Составь сценарии проверки, проверь граничные случаи и зафиксируй результаты тестирования.',
      },
    ],
    limits: {
      maxSteps: 60,
      timeoutSeconds: 900,
      maxMessages: 40,
      maxParallel: 3,
      maxAttempts: 2,
      maxTokens: 16384,
      maxTotalTokens: 500000,
    },
    policy: { mode: 'project-edit' },
  };
}

export function createTeamEditor({ React, h, t, call, helpers }) {
  const { routes, clone, field, area, choose, button } = helpers;
  const isRu = () => t('lead') === 'Координатор';
  const text = key => {
    const translated = t(key);
    if (translated !== key && translated != null) return translated;
    return (isRu() ? teamEditorText.ru[key] : teamEditorText.en[key]) ?? teamEditorText.en[key] ?? key;
  };

  return function TeamEditor({ data, record, setRecord, dirty, setDirty, busy, work, reload, onSaved, onPublished, linkedTask, onOpenPipelines, error = '' }) {
    const [selection, setSelection] = React.useState({ id: record.id, index: -1 });
    const [snapshotId, setSnapshotId] = React.useState('');
    const [preCheckReport, setPreCheckReport] = React.useState(null);
    const operation = React.useRef(false);
    const saveErrorRef = typeof React.useRef === 'function' ? React.useRef(null) : { current: null };
    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        if (error && saveErrorRef.current?.focus) saveErrorRef.current.focus();
      }, [error]);
    }
    const confirmChoice = async (message, title = text('saveAndPublish')) => {
      if (typeof helpers.confirmAction === 'function') {
        return Boolean(await helpers.confirmAction({ title, message }));
      }
      const fn = typeof window !== 'undefined' && typeof window?.confirm === 'function'
        ? window.confirm
        : (typeof globalThis.window?.confirm === 'function' ? globalThis.window.confirm : null);
      return fn ? Boolean(fn(message)) : false;
    };
    const fireConfirm = (fn, syncGuard = false) => () => {
      const p = fn();
      const hasNative = (typeof document === 'undefined' || typeof document?.createElement !== 'function')
        && (typeof window !== 'undefined' ? typeof window?.confirm === 'function' : typeof globalThis.window?.confirm === 'function');
      if (syncGuard || hasNative) return p;
    };
    const confirmTrusted = async () => {
      if (team.policy.mode !== 'trusted-exec') return true;
      return confirmChoice(t('trustConfirm'), t('publish'));
    };
    const team = record.team;
    const coordMode = COORDINATOR_MODES.includes(team.coordinatorMode) ? team.coordinatorMode : 'gatekeeper';
    const rawIndex = selection.id === record.id && selection.index < team.roles.length ? selection.index : (coordMode === 'none' ? 0 : -1);
    const index = coordMode === 'none' && rawIndex === -1 ? 0 : rawIndex;
    const member = index === -1 ? team.coordinator : (team.roles[index] ?? team.roles[0]);
    const available = routes(data);
    const route = available.find(value => value.provider === member.provider && value.model === member.model);
    const presetList = Array.isArray(data?.agentPresets) ? data.agentPresets : [];
    const presetById = new Map(presetList.map(p => [String(p.id), p]));
    const published = (data.teamRevisions ?? []).filter(value => value.draftId === record.id).sort((a, b) => b.revision - a.revision);
    const latest = published[0];
    const snapshot = published.find(value => value.id === snapshotId) ?? latest;
    const changes = teamEditorChanges(team, latest?.team);
    const stateText = !record.id ? text('unsavedNewDraft') : dirty ? t('unsaved') : !latest || changes.length ? text('savedUnpublished') : text('matchesPublished');

    const patch = values => {
      if (busy || operation.current) return;
      setRecord({ ...record, team: { ...team, ...values } });
      setDirty(true);
    };
    const replaceMember = next => index === -1
      ? patch({ coordinator: next })
      : patch({ roles: team.roles.map((role, i) => i === index ? next : role) });
    const changeMember = values => replaceMember({ ...member, ...values });
    const select = i => setSelection({ id: record.id, index: i });
    const invoke = action => {
      if (busy || operation.current) return;
      operation.current = true;
      return work(async () => { try { return await action(); } finally { operation.current = false; } });
    };

    const setCoordMode = nextMode => {
      if (busy || operation.current || !COORDINATOR_MODES.includes(nextMode)) return;
      patch({ coordinatorMode: nextMode });
      if (nextMode === 'none' && index === -1) select(0);
      if (nextMode !== 'none' && index !== -1 && team.roles.length === 0) select(-1);
    };

    const applyCoordPersona = persona => {
      if (busy || operation.current) return;
      const filteredTools = persona.tools.filter(tool => allowed(team.policy.mode, tool));
      patch({
        coordinator: {
          ...team.coordinator,
          title: isRu() ? persona.titleRu : persona.labelEn,
          prompt: isRu() ? persona.promptRu : (persona.promptEn ?? persona.promptRu),
          tools: filteredTools.length ? filteredTools : team.coordinator.tools,
        },
      });
      select(-1);
    };

    const addRoleFromPreset = preset => {
      if (team.roles.length >= 8 || busy || operation.current) return;
      const used = new Set(['lead', ...team.roles.map(r => r.name)]);
      let slug = preset.name;
      let suffix = 2;
      while (used.has(slug)) slug = `${preset.name}-${suffix++}`;
      const baseRoute = available.find(value => value.provider === member.provider && value.model === member.model)
        ? { provider: member.provider, model: member.model, ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}) }
        : { provider: team.coordinator.provider, model: team.coordinator.model };
      const newRole = {
        name: slug,
        title: isRu() ? preset.titleRu : preset.titleEn,
        ...baseRoute,
        tools: preset.tools.filter(tool => allowed(team.policy.mode, tool)),
        prompt: isRu() ? preset.promptRu : (preset.promptEn ?? preset.promptRu),
      };
      patch({ roles: [...team.roles, newRole] });
      select(team.roles.length);
    };

    const addCustomRole = () => {
      if (team.roles.length >= 8 || busy || operation.current) return;
      let n = team.roles.length + 1;
      while (team.roles.some(role => role.name === `worker-${n}`)) n++;
      const source = clone(member);
      const baseRoute = available.find(value => value.provider === source.provider && value.model === source.model)
        ? { provider: source.provider, model: source.model, ...(source.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}) }
        : { provider: team.coordinator.provider, model: team.coordinator.model };
      patch({
        roles: [
          ...team.roles,
          {
            name: `worker-${n}`,
            title: isRu() ? `Исполнитель ${n}` : `Worker ${n}`,
            ...baseRoute,
            tools: (source.tools ?? []).filter(tool => allowed(team.policy.mode, tool)),
            prompt: isRu()
              ? 'Выполни свою часть задачи и зафиксируй конкретный результат.'
              : 'Complete your assigned part of the task and report clear results.',
          },
        ],
      });
      select(team.roles.length);
    };

    const coordMeta = COORDINATOR_MODE_PRESETS[coordMode] ?? COORDINATOR_MODE_PRESETS.gatekeeper;
    const builtinPipelineIds = new Set(BUILTIN_PIPELINES.map(p => p.id));
    const seenWfDrafts = new Set();
    const customWorkflowChoices = [...(data.workflowRevisions ?? [])]
      .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))
      .filter(rev => {
        if (!rev?.id || !rev?.workflow || !rev.draftId) return false;
        if (['builtin-self-test-flow', 'builtin-coordination', 'builtin-development'].includes(rev.draftId)) return false;
        if (presetIdForDraftId(rev.draftId) || seenWfDrafts.has(rev.draftId)) return false;
        seenWfDrafts.add(rev.draftId);
        return !builtinPipelineIds.has(rev.id);
      })
      .map(rev => ({ value: rev.id, label: rev.workflow.name || rev.id }));
    const pipelineChoices = [
      { value: '', label: text('defaultPipelineAuto') },
      ...BUILTIN_PIPELINES.map(p => ({ value: p.id, label: localizedPipelineName(p, isRu()) })),
      ...customWorkflowChoices,
    ];

    // Coordinator mode selector bar
    const coordBar = h('section', { className: 'card stack tsn-coord-mode-bar', 'aria-label': text('coordModeLabel') },
      h('div', { className: 'row between' },
        h('div', { className: 'row' },
          h('strong', null, text('coordModeLabel')),
          h('span', { className: `badge ${coordMode === 'orchestrator' ? 'badge-info' : coordMode === 'gatekeeper' ? 'badge-ok' : ''}` }, isRu() ? coordMeta.badgeRu : coordMeta.badgeEn)),
        h('div', { className: 'tabs', role: 'group', 'aria-label': text('coordModeLabel') },
          ...COORDINATOR_MODES.map(mode => {
            const meta = COORDINATOR_MODE_PRESETS[mode];
            const icon = mode === 'orchestrator' ? '🎯 ' : mode === 'gatekeeper' ? '🛡 ' : '⚡ ';
            return button(`${icon}${isRu() ? meta.titleRu : meta.titleEn}`, () => setCoordMode(mode), {
              key: mode,
              disabled: busy,
              className: coordMode === mode ? 'selected' : '',
              'aria-pressed': coordMode === mode,
              'data-coord-mode': mode,
            });
          }))),
      h('p', { className: 'small muted', style: { margin: 0 } }, isRu() ? coordMeta.descRu : coordMeta.descEn),
      coordMode !== 'none' && h('div', { className: 'row', style: { gap: '6px' } },
        h('span', { className: 'small muted' }, text('coordPersonaLabel')),
        ...COORDINATOR_PERSONA_PRESETS.map(p => button(isRu() ? p.labelRu : p.labelEn, () => applyCoordPersona(p), {
          key: p.id,
          disabled: busy,
          className: 'tsn-pill-btn',
        }))),
      h('div', { className: 'row', style: { gap: '8px', alignItems: 'flex-end', flexWrap: 'wrap' } },
        h('div', { style: { flex: '1 1 260px', minWidth: '200px' } },
          choose(text('defaultPipelineLabel'), team.defaultPipelineId || '', pipelineChoices, nextPipeline => {
            if (busy || operation.current) return;
            const nextTeam = { ...team };
            if (nextPipeline) nextTeam.defaultPipelineId = nextPipeline;
            else delete nextTeam.defaultPipelineId;
            setRecord({ ...record, team: nextTeam });
            setDirty(true);
          })),
        typeof onOpenPipelines === 'function' && button(text('openPipelinesBtn'), onOpenPipelines, { disabled: busy, className: 'tsn-pill-btn' })));

    // Role cards matrix
    const displayedMembers = [
      ...(coordMode === 'none' ? [] : [{ role: team.coordinator, i: -1 }]),
      ...team.roles.map((role, i) => ({ role, i })),
    ];
    const roster = h('section', { className: 'card stack', 'aria-label': text('participants') },
      coordMode === 'none' && h('div', { className: 'tsn-callout small muted', 'data-coord-disabled': 'true' }, text('coordDisabledBanner')),
      h('div', { className: 'team-roster tsn-role-matrix' },
        ...displayedMembers.map(({ role, i }) => {
          const model = available.find(value => value.provider === role.provider && value.model === role.model);
          const roleTools = Array.isArray(role.tools) ? role.tools : [];
          const scopeLabel = i === -1
            ? (coordMode === 'orchestrator' ? text('orchestratorScope') : text('gateScope'))
            : roleTools.includes('pwsh')
              ? text('execScope')
              : roleTools.some(tool => tool === 'write' || tool === 'edit')
                ? text('editScope')
                : text('readScope');
          const modelLabel = `${model?.label ?? `${role.provider}: ${role.model}`}${role.reasoningEffort ? ` · ${role.reasoningEffort}` : ''}`;
          const displayHeading = i === -1
            ? (role.title ? `${text('coordinatorCard')} · ${role.title}` : t('lead'))
            : (role.title ? `${role.title} (${role.name})` : role.name);
          return h('button', { type: 'button', key: i, className: `team-member tsn-role-card${index === i ? ' active' : ''}`, 'aria-pressed': index === i, 'data-member-index': i, onClick: () => select(i) },
            h('div', { className: 'row between' },
              h('div', { className: 'row' },
                h('strong', null, displayHeading),
                h('span', { className: `badge${i === -1 ? ' badge-info' : roleTools.includes('pwsh') || roleTools.includes('write') ? ' badge-ok' : ''}` }, scopeLabel),
                role.agentPreset && role.agentPreset !== 'standard' && h('span', { className: 'badge badge-info', 'data-role-preset-badge': role.agentPreset }, `🧩 ${presetById.get(role.agentPreset)?.name ?? role.agentPreset}`)),
              h('span', { className: 'badge' }, modelLabel)),
            h('div', { className: 'tsn-tool-pills' },
              ...TOOLS.map(tool => {
                const has = roleTools.includes(tool);
                return h('span', { key: tool, className: `tsn-tool-pill${has ? (tool === 'pwsh' ? ' warn' : ' on') : ''}` }, has ? `✓ ${tool}` : tool);
              })),
            h('div', { className: 'tsn-role-prompt-preview' }, (role.prompt || text('noTools')).slice(0, 220)));
        })),
      h('div', { className: 'row between', style: { paddingTop: '4px', borderTop: '1px solid var(--dsw-alias-border-l1)' } },
        h('div', { className: 'row', style: { gap: '6px' } },
          h('span', { className: 'small muted' }, text('rolePresetsLabel')),
          ...ROLE_PRESETS.map(preset => button(`+ ${isRu() ? preset.titleRu : preset.titleEn}`, () => addRoleFromPreset(preset), {
            key: preset.id,
            disabled: busy || team.roles.length >= 8,
            className: 'tsn-pill-btn',
          })),
          button(t('addRole'), addCustomRole, { disabled: busy || team.roles.length >= 8, className: 'tsn-pill-btn' })),
        h('span', { className: 'badge' }, `${team.roles.length}/8`)));

    // Unified Single-Card Participant Editor (Identity + Model + Interactive Tool Pills + Prompt)
    const selectedDisplayName = index === -1
      ? (member.title ? `${text('coordinatorCard')} · ${member.title}` : t('lead'))
      : (member.title ? `${member.title} (${member.name})` : member.name);

    const unifiedRoleEditor = h('section', { className: 'card stack team-member-editor tsn-unified-role-editor', 'aria-label': text('selectedParticipant') },
      h('div', { className: 'row between' },
        h('h3', { style: { margin: 0 } }, `${text('selectedParticipant')}: ${selectedDisplayName}`),
        index !== -1 && button(t('remove'), () => {
          if (team.roles.length <= 1 || busy) return;
          const remaining = team.roles.filter((_, i) => i !== index);
          const nextCols = Array.isArray(team.kanbanColumns)
            ? team.kanbanColumns.map(c => c.role === member.name ? { ...c, role: remaining[0].name } : c)
            : undefined;
          patch({ roles: remaining, ...(nextCols ? { kanbanColumns: nextCols } : {}) });
          select(coordMode === 'none' ? 0 : -1);
        }, { disabled: busy || team.roles.length <= 1, className: 'danger' })),
      h('fieldset', { className: 'team-editor-fields stack', disabled: busy },
        h('div', { className: 'tsn-grid-3' },
          index !== -1 && field(t('roleName'), member.name, name => {
            const nextRoles = team.roles.map((r, i) => i === index ? { ...r, name } : r);
            const nextCols = Array.isArray(team.kanbanColumns) && /^[a-z][a-z0-9-]{0,31}$/.test(name)
              ? team.kanbanColumns.map(c => c.role === member.name ? { ...c, role: name } : c)
              : undefined;
            patch({ roles: nextRoles, ...(nextCols ? { kanbanColumns: nextCols } : {}) });
          }),
          field(text('roleTitle'), member.title ?? '', value => {
            const next = { ...member };
            if (value) next.title = value;
            else delete next.title;
            replaceMember(next);
          }),
          choose(t('model'), JSON.stringify([member.provider, member.model]), available.map(value => ({ value: JSON.stringify([value.provider, value.model]), label: value.label })), value => {
            if (!value) return;
            const [provider, model] = JSON.parse(value);
            if (!available.some(item => item.provider === provider && item.model === model)) return;
            const next = { ...member, provider, model };
            delete next.reasoningEffort;
            replaceMember(next);
          }, available.length === 0 ? text('noModelsOption') : undefined),
          route?.reasoning?.efforts?.length > 0 && choose(t('effort'), member.reasoningEffort ?? '', route.reasoning.efforts.map(effort => ({ value: effort.id, label: effort.name ?? effort.id })), value => {
            if (value && !route.reasoning.efforts.some(effort => effort.id === value)) return;
            const next = { ...member };
            if (value) next.reasoningEffort = value;
            else delete next.reasoningEffort;
            replaceMember(next);
          }, t('auto'))),
        h('div', { className: 'row' },
          button(text('applyModelAllBtn'), () => {
            if (busy || operation.current) return;
            const clean = r => {
              const next = { ...r, provider: member.provider, model: member.model };
              delete next.reasoningEffort;
              return next;
            };
            patch({ coordinator: clean(team.coordinator), roles: team.roles.map(clean) });
          }, {
            disabled: busy || [team.coordinator, ...team.roles].every(r => r.provider === member.provider && r.model === member.model),
            className: 'tsn-pill-btn',
            'data-apply-model-all': 'true',
          })),
        (() => {
          const curPreset = member.agentPreset && member.agentPreset !== 'standard' ? member.agentPreset : '';
          const presetChoices = [
            { value: '', label: text('agentPresetStandard') },
            ...presetList
              .filter(p => p?.id && p.id !== 'standard')
              .map(p => ({ value: p.id, label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id })),
            ...(curPreset && !presetById.has(curPreset)
              ? [{ value: curPreset, label: `${curPreset} (${text('agentPresetMissing')})` }]
              : []),
          ];
          return h('div', { className: 'stack', style: { gap: '4px' } },
            h('label', null, text('agentPresetLabel'),
              h('select', {
                'data-role-preset-select': 'true',
                value: curPreset,
                onChange: event => {
                  const val = String(event.target.value ?? '').trim();
                  const next = { ...member };
                  if (!val || val === 'standard') delete next.agentPreset;
                  else next.agentPreset = val;
                  replaceMember(next);
                },
              }, ...presetChoices.map(choice => h('option', { key: choice.value, value: choice.value }, choice.label)))),
            h('span', { className: 'small muted' }, text('agentPresetHint')));
        })(),
        h('div', { className: 'stack', style: { gap: '6px' } },
          h('div', { className: 'row between' },
            h('span', { className: 'small muted' }, text('memberTools')),
            h('span', { className: 'small muted' }, text('memberToolsHint'))),
          h('div', { className: 'tsn-tool-pills' },
            ...TOOLS.map(tool => {
              const canUse = allowed(team.policy.mode, tool);
              const checked = (member.tools ?? []).includes(tool);
              return button(
                canUse ? (checked ? `✓ ${tool}` : tool) : `🔒 ${tool}`,
                () => {
                  if (!canUse || busy) return;
                  changeMember({
                    tools: checked
                      ? (member.tools ?? []).filter(value => value !== tool)
                      : [...new Set([...(member.tools ?? []), tool])],
                  });
                },
                {
                  key: tool,
                  disabled: busy || !canUse,
                  'data-tool-toggle': tool,
                  'aria-pressed': checked,
                  className: `tsn-tool-toggle${checked ? (tool === 'pwsh' ? ' warn' : ' on') : ''}`,
                },
              );
            }))),
        area(t('prompt'), member.prompt, prompt => changeMember({ prompt }), { rows: 7, className: 'team-prompt-unified', spellCheck: false })));

    // Dedicated Policy & Quota Card
    const policyAndLimitsCard = h('section', { className: 'card stack team-limits tsn-policy-quota-bar-v2', 'aria-label': text('limits') },
      h('div', { className: 'row between' },
        h('strong', null, text('policyAndQuota')),
        h('span', { className: `badge ${team.policy.mode === 'trusted-exec' ? 'badge-danger' : team.policy.mode === 'project-edit' ? 'badge-warn' : 'badge-info'}` },
          team.policy.mode === 'trusted-exec' ? t('trusted') : team.policy.mode === 'project-edit' ? t('projectEdit') : t('analysis'))),
      h('fieldset', { className: 'team-editor-fields stack', disabled: busy },
        choose(t('policy'), team.policy.mode, [
          { value: 'analysis', label: t('analysis') },
          { value: 'project-edit', label: t('projectEdit') },
          { value: 'trusted-exec', label: t('trusted') },
        ], mode => {
          if (!['analysis', 'project-edit', 'trusted-exec'].includes(mode)) return;
          const restrict = role => ({ ...role, tools: (role.tools ?? []).filter(tool => allowed(mode, tool)) });
          patch({ policy: { ...team.policy, mode }, coordinator: restrict(team.coordinator), roles: team.roles.map(restrict) });
        }),
        h('p', { className: 'small muted', style: { margin: 0 } }, text('permissionsHelp')),
        h('div', { className: 'badge', 'data-policy-capability-hint': team.policy.mode, style: { alignSelf: 'flex-start' } },
          team.policy.mode === 'trusted-exec' ? text('capabilityHintExec') : team.policy.mode === 'project-edit' ? text('capabilityHintEdit') : text('capabilityHintRead')),
        team.policy.mode !== 'analysis' && h('p', { className: team.policy.mode === 'trusted-exec' ? 'error small' : 'muted small', style: { margin: 0 } }, t('policyWarning')),
        h('div', { className: 'limits' },
          h('label', null, t('maxTotalTokens'), h('input', {
            type: 'number', min: 1, max: 32000000, step: 1,
            value: team.limits.maxTotalTokens ?? '',
            onChange: event => {
              const limits = { ...team.limits };
              if (event.target.value === '') delete limits.maxTotalTokens;
              else limits.maxTotalTokens = Number(event.target.value);
              patch({ limits });
            },
          })),
          h('label', null, text('teamWipLimit'), h('input', {
            type: 'number', min: 1, max: 32, step: 1,
            placeholder: text('teamWipUnlimited'),
            'data-team-wip-input': 'true',
            value: team.limits.maxConcurrentTasks ?? '',
            onChange: event => {
              const limits = { ...team.limits };
              const raw = event.target.value;
              const num = Number(raw);
              if (raw === '' || !Number.isFinite(num) || num < 1) delete limits.maxConcurrentTasks;
              else limits.maxConcurrentTasks = Math.max(1, Math.min(32, Math.trunc(num)));
              patch({ limits });
            },
          })),
          ...['maxSteps', 'timeoutSeconds', 'maxTokens'].map(key => h('div', { key }, field(t(key), team.limits[key], value => patch({ limits: { ...team.limits, [key]: value } }), { type: 'number', min: 1 })))),
        h('p', { className: 'small muted', style: { margin: 0 } }, text('quotaHelp')),
        h('p', { className: 'small muted', style: { margin: 0 } }, text('teamWipHelp')),
        h('details', null,
          h('summary', { className: 'small muted' }, text('advancedLimits')),
          h('div', { className: 'limits', style: { marginTop: '8px' } },
            ...['maxMessages', 'maxParallel', 'maxAttempts'].map(key => h('div', { key }, field(t(key), team.limits[key], value => patch({ limits: { ...team.limits, [key]: value } }), { type: 'number', min: key === 'maxMessages' ? 0 : 1 })))),
          h('p', { className: 'small muted' }, text('legacyTokensHelp'))),
        team.policy.mode === 'analysis' && !team.limits.maxTotalTokens && h('p', { className: 'error small', style: { margin: 0 } }, t('totalTokenMissing'))));

    const linkedTaskBanner = linkedTask && h(
      'section',
      {
        className: `card stack tsn-linked-task ${linkedTask.boundTeamRevisionId ? 'ok' : 'pending'}`,
        'data-team-linked-task': linkedTask.boundTeamRevisionId ? 'bound' : 'pending',
      },
      h(
        'div',
        { className: 'row between' },
        h(
          'div',
          { className: 'row' },
          h('span', { className: `badge ${linkedTask.boundTeamRevisionId ? 'badge-ok' : 'badge-info'}` }, linkedTask.boundTeamRevisionId ? `✓ ${text('linkedTaskBoundTitle')}` : `📌 ${text('linkedTaskPendingTitle')}`),
          h('strong', null, linkedTask.title || t('task')),
        ),
        h(
          'div',
          { className: 'row' },
          linkedTask.boundTeamRevisionId && linkedTask.onStartTask && button(text('linkedTaskStartBtn'), linkedTask.onStartTask, { disabled: busy, className: 'primary', 'data-linked-task-start': 'true' }),
          linkedTask.onOpenBoard && button(text('linkedTaskOpenBoardBtn'), linkedTask.onOpenBoard, { disabled: busy }),
          linkedTask.onReturnToChat && button(text('linkedTaskBackChatBtn'), linkedTask.onReturnToChat, { disabled: busy }),
        ),
      ),
      linkedTask.description && h('div', { className: 'small', style: { whiteSpace: 'pre-wrap', maxHeight: '110px', overflow: 'auto', opacity: 0.9 } }, linkedTask.description),
      linkedTask.criteria && h('div', { className: 'small muted' }, `${text('linkedTaskCriteriaLabel')}: ${linkedTask.criteria}`),
      !linkedTask.boundTeamRevisionId && h('div', { className: 'small muted' }, text('linkedTaskPendingHint')),
    );

    const noModelsBanner = available.length === 0 && h('section', { className: 'card tsn-triage-card warn', 'data-no-models-warning': 'true' },
      h('span', { className: 'small' }, `⚠ ${text('noModelsWarn')}`));

    const deepseekAccountMembers = [team.coordinator, ...team.roles].filter(r => r.provider === 'deepseek-account');
    const workingFallback =
      (team.coordinator.provider !== 'deepseek-account' && available.find(a => a.provider === team.coordinator.provider && a.model === team.coordinator.model)) ||
      available.find(a => a.provider !== 'deepseek-account') ||
      null;
    const brokenAccountBanner = deepseekAccountMembers.length > 0 && workingFallback && h('section', { className: 'card stack tsn-triage-card warn', 'data-broken-route-warning': 'true' },
      h('div', { className: 'row between' },
        h('span', { className: 'small' }, `${text('brokenAccountWarn')} ${deepseekAccountMembers.map(r => r.name).join(', ')}`),
        button(`${text('switchAccountRolesBtn')} ${workingFallback.label}`, () => {
          if (busy || operation.current) return;
          const fixMember = r => {
            if (r.provider !== 'deepseek-account') return r;
            const next = { ...r, provider: workingFallback.provider, model: workingFallback.model };
            delete next.reasoningEffort;
            return next;
          };
          patch({ coordinator: fixMember(team.coordinator), roles: team.roles.map(fixMember) });
        }, { disabled: busy, className: 'primary', 'data-fix-account-routes': 'true' })));

    const kanbanCols = Array.isArray(team.kanbanColumns) ? team.kanbanColumns : [];
    const kanbanRoleChoices = [
      ...(coordMode === 'none' ? [] : [{ value: 'lead', label: team.coordinator.title ? `${team.coordinator.title} (lead)` : 'lead' }]),
      ...team.roles.map(r => ({ value: r.name, label: r.title ? `${r.title} (${r.name})` : r.name })),
    ];
    const updateKanbanCols = nextCols => {
      if (busy || operation.current) return;
      if (!nextCols || nextCols.length === 0) {
        const nextTeam = { ...team };
        delete nextTeam.kanbanColumns;
        setRecord({ ...record, team: nextTeam });
        setDirty(true);
        return;
      }
      patch({ kanbanColumns: nextCols });
    };
    const apply4StageKanbanPreset = () => {
      if (busy || operation.current) return;
      const workingRoute = available.find(v => v.provider !== 'deepseek-account' && v.provider === team.coordinator.provider && v.model === team.coordinator.model)
        || available.find(v => v.provider !== 'deepseek-account')
        || { provider: team.coordinator.provider, model: team.coordinator.model };
      const baseRoute = {
        provider: workingRoute.provider,
        model: workingRoute.model,
        ...(workingRoute.reasoningEffort ? { reasoningEffort: workingRoute.reasoningEffort } : {}),
      };
      const nextRoles = clone(team.roles);
      const ensureRole = (aliases, spec) => {
        const existing = nextRoles.find(r => aliases.includes(r.name.toLowerCase()));
        if (existing) return existing.name;
        if (nextRoles.length < 8) {
          let name = spec.name;
          let s = 2;
          while (name === 'lead' || nextRoles.some(r => r.name === name)) name = `${spec.name}-${s++}`;
          nextRoles.push({
            name,
            title: isRu() ? spec.titleRu : spec.titleEn,
            ...baseRoute,
            tools: spec.tools.filter(tool => allowed(team.policy.mode, tool)),
            prompt: spec.promptRu,
          });
          return name;
        }
        return nextRoles[0]?.name || 'lead';
      };
      const ru = isRu();
      const analystRole = ensureRole(['analyst', 'researcher', 'planner'], {
        name: 'analyst', titleRu: 'Аналитик', titleEn: 'Analyst',
        tools: ['read', 'glob', 'grep'],
        promptRu: ru
          ? 'Исследуй задачу и кодовую базу (без правки файлов). Выдели ключевые модули, пути к файлам и план реализации.'
          : 'Explore the task and codebase (read-only). Identify key modules, file paths, and an implementation plan.',
      });
      const devRole = ensureRole(['developer', 'coder', 'executor', 'engineer'], {
        name: 'developer', titleRu: 'Разработчик', titleEn: 'Developer',
        tools: ['read', 'glob', 'grep', 'write', 'edit'],
        promptRu: ru
          ? 'Реализуй задачу по согласованному плану, опираясь на результаты анализа. Опиши изменённые файлы.'
          : 'Implement the task following the agreed plan and analysis findings. Summarize all modified files.',
      });
      const testRole = ensureRole(['tester', 'qa', 'verifier'], {
        name: 'tester', titleRu: 'Тестировщик', titleEn: 'Tester',
        tools: ['read', 'glob', 'grep', 'pwsh'],
        promptRu: ru
          ? 'Проверь работу решения, прогони тесты и граничные случаи, зафиксируй реальные результаты проверок.'
          : 'Verify the solution, run tests and edge cases, and record actual verification results.',
      });
      const revRole = ensureRole(['reviewer', 'auditor', 'critic'], {
        name: 'reviewer', titleRu: 'Ревьюер', titleEn: 'Reviewer',
        tools: ['read', 'glob', 'grep'],
        promptRu: ru
          ? 'Проведи финальное ревью кода и тестов на соответствие критериям приёмки.'
          : 'Perform a final code and test review against acceptance criteria.',
      });
      const presetCols = [
        {
          id: 'analysis',
          title: ru ? 'Анализ' : 'Analysis',
          role: analystRole,
          readOnly: true,
          autoStart: true,
          sessionMode: 'reuse_role',
          autoAdvance: false,
          prompt: ru
            ? 'Проведи анализ задачи и кодовой базы (только чтение). Зафиксируй найденные модули, риски и план изменений.'
            : 'Analyze the task and codebase (read-only). Record key modules, risks, and proposed changes.',
        },
        {
          id: 'develop',
          title: ru ? 'Разработка' : 'Development',
          role: devRole,
          readOnly: false,
          autoStart: true,
          sessionMode: 'reuse_role',
          autoAdvance: false,
          prompt: ru
            ? 'Реализуй изменения согласно постановке и выводам анализа. Опиши внесённые правки.'
            : 'Implement changes per the task description and analysis findings. Summarize edits.',
        },
        {
          id: 'testing',
          title: ru ? 'Тестирование' : 'Testing',
          role: testRole,
          readOnly: false,
          autoStart: true,
          sessionMode: 'fresh',
          autoAdvance: false,
          prompt: ru
            ? 'Проверь работу решения и граничные случаи (отдельным независимым сеансом). Зафиксируй результаты проверок.'
            : 'Verify the solution and edge cases in an independent fresh session. Report check outputs.',
        },
        {
          id: 'code-review',
          title: ru ? 'Ревью' : 'Review',
          role: revRole,
          readOnly: true,
          autoStart: true,
          sessionMode: 'reuse_role',
          autoAdvance: false,
          prompt: ru
            ? 'Проведи финальное код-ревью изменений по критериям приёмки (только чтение).'
            : 'Perform final read-only code review against acceptance criteria.',
        },
      ];
      patch({ roles: nextRoles, kanbanColumns: presetCols });
    };
    const addKanbanColumn = () => {
      if (busy || operation.current || kanbanCols.length >= 12) return;
      const reserved = new Set(['backlog', 'ready', 'running', 'review', 'done', 'blocked', ...kanbanCols.map(c => c.id)]);
      let n = kanbanCols.length + 1;
      let id = `stage-${n}`;
      while (reserved.has(id)) id = `stage-${++n}`;
      const defaultRole = team.roles[0]?.name || 'lead';
      updateKanbanCols([...kanbanCols, {
        id,
        title: `${isRu() ? 'Стадия' : 'Stage'} ${kanbanCols.length + 1}`,
        role: defaultRole,
        readOnly: false,
        autoStart: true,
        sessionMode: 'reuse_role',
        autoAdvance: false,
      }]);
    };
    const kanbanCard = h('section', { className: 'card stack', 'data-kanban-columns-editor': 'true', 'aria-label': text('kanbanTitle') },
      h('div', { className: 'row between' },
        h('div', { className: 'row' },
          h('strong', null, text('kanbanTitle')),
          h('span', { className: `badge ${kanbanCols.length > 0 ? 'badge-ok' : ''}` }, kanbanCols.length > 0 ? `${text('kanbanActiveBadge')} ${kanbanCols.length}` : text('kanbanOffBadge'))),
        h('div', { className: 'row' },
          button(text('kanbanPreset4Btn'), fireConfirm(async () => {
            if (kanbanCols.length > 0 && !(await confirmChoice(text('kanbanOverwriteConfirm'), text('kanbanTitle')))) return;
            apply4StageKanbanPreset();
          }, kanbanCols.length === 0), { disabled: busy, className: 'tsn-pill-btn', 'data-kanban-preset-4': 'true' }),
          button(text('kanbanAddColBtn'), addKanbanColumn, { disabled: busy || kanbanCols.length >= 12, className: 'tsn-pill-btn', 'data-kanban-add-col': 'true' }),
          kanbanCols.length > 0 && button(text('kanbanClearBtn'), fireConfirm(async () => {
            if (!(await confirmChoice(text('kanbanOverwriteConfirm'), text('kanbanTitle')))) return;
            updateKanbanCols([]);
          }), { disabled: busy, className: 'tsn-pill-btn danger', 'data-kanban-clear': 'true' }))),
      h('p', { className: 'small muted', style: { margin: 0 } }, text('kanbanHint')),
      kanbanCols.length > 0 && h('div', { className: 'stack', style: { gap: '8px' } },
        ...kanbanCols.map((col, idx) => h('div', {
          key: col.id,
          'data-kanban-col-row': col.id,
          className: 'tsn-triage-card stack',
          style: { gap: '8px' },
        },
        h('div', { className: 'row between' },
          h('div', { className: 'row' },
            h('span', { className: 'badge badge-info' }, `${idx + 1}. ${col.id}`),
            h('strong', null, `${col.title} → ${col.role}`)),
          h('div', { className: 'row' },
            button('↑', () => {
              if (idx === 0) return;
              const copy = [...kanbanCols];
              [copy[idx - 1], copy[idx]] = [copy[idx], copy[idx - 1]];
              updateKanbanCols(copy);
            }, { disabled: busy || idx === 0, className: 'tsn-pill-btn', 'aria-label': text('colMoveUpLabel') }),
            button('↓', () => {
              if (idx === kanbanCols.length - 1) return;
              const copy = [...kanbanCols];
              [copy[idx], copy[idx + 1]] = [copy[idx + 1], copy[idx]];
              updateKanbanCols(copy);
            }, { disabled: busy || idx === kanbanCols.length - 1, className: 'tsn-pill-btn', 'aria-label': text('colMoveDownLabel') }),
            button('✕', () => updateKanbanCols(kanbanCols.filter((_, i) => i !== idx)), { disabled: busy, className: 'tsn-pill-btn danger', 'aria-label': text('colRemoveLabel') }))),
        h('div', { className: 'tsn-grid-3' },
          field(text('kanbanColName'), col.title, title => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? { ...c, title } : c))),
          choose(text('kanbanColRole'), col.role, kanbanRoleChoices, role => role && updateKanbanCols(kanbanCols.map((c, i) => i === idx ? { ...c, role } : c))),
          choose(text('kanbanColSession'), col.sessionMode || 'reuse_role', [
            { value: 'reuse_role', label: text('kanbanSessionReuseRole') },
            { value: 'fresh', label: text('kanbanSessionFresh') },
            { value: 'reuse_card', label: text('kanbanSessionReuseCard') },
          ], sessionMode => sessionMode && updateKanbanCols(kanbanCols.map((c, i) => i === idx ? { ...c, sessionMode } : c)))),
        h('div', { className: 'row' },
          h('label', { className: 'check', style: { margin: 0 } }, h('input', { type: 'checkbox', checked: col.autoStart !== false, onChange: e => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? { ...c, autoStart: e.target.checked } : c)) }), text('kanbanAutoStart')),
          h('label', { className: 'check', style: { margin: 0 } }, h('input', { type: 'checkbox', checked: Boolean(col.readOnly), onChange: e => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? { ...c, readOnly: e.target.checked } : c)) }), text('kanbanReadOnly')),
          h('label', { className: 'check', style: { margin: 0 } }, h('input', { type: 'checkbox', checked: Boolean(col.autoAdvance), onChange: e => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? { ...c, autoAdvance: e.target.checked } : c)) }), text('kanbanAutoAdvance'))),
        field(text('kanbanColPrompt'), col.prompt ?? '', prompt => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? (prompt ? { ...c, prompt } : (({ prompt: _p, ...rest }) => rest)(c)) : c)))))));

    const runPrePublishCheck = () => {
      const issues = [];
      if (!String(team.name ?? '').trim()) issues.push(isRu() ? 'Не задано название команды.' : 'Team name is empty.');
      const members = coordMode === 'none' ? team.roles : [team.coordinator, ...team.roles];
      if (members.length === 0) issues.push(isRu() ? 'В команде должен быть хотя бы один участник.' : 'Team needs at least one member.');
      for (const m of members) {
        if (!String(m.prompt ?? '').trim()) issues.push(isRu() ? `Пустая инструкция у участника "${m.name}".` : `Member "${m.name}" has an empty prompt.`);
        if (m.provider === 'deepseek-account') issues.push(isRu() ? `Участник "${m.name}" использует проблемный deepseek-account.` : `Member "${m.name}" uses deepseek-account.`);
        if (available.length > 0 && !available.some(r => r.provider === m.provider && r.model === m.model)) {
          issues.push(isRu() ? `Модель ${m.provider}:${m.model} у "${m.name}" отсутствует в списке доступных.` : `Model ${m.provider}:${m.model} for "${m.name}" is unavailable.`);
        }
      }
      const roleSet = new Set([...(coordMode === 'none' ? [] : ['lead']), ...team.roles.map(r => r.name)]);
      for (const col of kanbanCols) {
        if (!roleSet.has(col.role)) issues.push(isRu() ? `Колонка "${col.title}" ссылается на отсутствующую роль "${col.role}".` : `Column "${col.title}" references missing role "${col.role}".`);
      }
      if (team.policy.mode === 'analysis' && !team.limits?.maxTotalTokens) {
        issues.push(t('totalTokenMissing'));
      }
      setPreCheckReport({ ok: issues.length === 0, issues });
    };

    return h('div', { className: 'stack team-editor', 'data-definition-kind': 'team' },
      linkedTaskBanner,
      h('section', { className: 'card stack team-editor-header' },
        h('div', { className: 'row between', style: { alignItems: 'flex-end' } },
          h('div', { style: { flex: '1 1 260px', minWidth: '200px' } }, field(t('name'), team.name, name => patch({ name }))),
          h('div', { className: 'row' },
            h('span', { className: 'badge' }, `${t('draftRevision')}${record.revision ?? 0}`),
            h('span', { className: latest ? 'badge badge-ok' : 'badge' }, latest ? `${text('latestPublication')} · ${t('publishedRevision')}${latest.revision}` : text('firstPublication')),
            h('span', { role: 'status', className: `badge ${dirty ? 'badge-warn' : !latest || changes.length ? 'badge-info' : 'badge-ok'}`, 'data-team-save-state': dirty ? 'unsaved' : !latest || changes.length ? 'unpublished' : 'published' }, stateText))),
        latest && h('p', { className: 'small muted', style: { margin: 0 }, 'data-team-changes': true }, `${text('changesSincePublished')}: ${changes.length ? changes.map(text).join(', ') : text('noChanges')}`),
        h('details', { style: { margin: 0 } }, h('summary', { className: 'small muted' }, text('technicalDetails')),
          snapshot && choose(t('publishedSnapshot'), snapshot.id, published.map(value => ({ value: value.id, label: `${value.team.name} · ${t('publishedRevision')}${value.revision}${value.archived ? ' (archived)' : ''}` })), setSnapshotId),
          snapshot && record.id && h('div', { className: 'row', style: { margin: '6px 0' } },
            button(text('restoreRevisionBtn'), fireConfirm(async () => {
              if (!(await confirmChoice(text('restoreRevisionConfirm'), text('restoreRevisionBtn')))) return;
              return invoke(async () => {
                const restored = await call('restore_team_revision', { id: record.id, revisionId: snapshot.id, expectedRevision: record.revision ?? 0 });
                setRecord(restored); setDirty(false); await reload(); onSaved?.(restored);
                return t('saved');
              });
            }), { disabled: busy, className: 'tsn-pill-btn', 'data-restore-team-revision': snapshot.id }),
            button(snapshot.archived ? text('unarchiveRevisionBtn') : text('archiveRevisionBtn'), () => invoke(async () => {
              await call('archive_team_revision', { id: snapshot.id, archived: !snapshot.archived });
              await reload();
              return t('saved');
            }), { disabled: busy, className: 'tsn-pill-btn', 'data-archive-team-revision': snapshot.id })),
          h('pre', null, JSON.stringify({ draftId: record.id, revision: record.revision, published: snapshot }, null, 2)))),
      h('div', { className: 'team-save-bar row between', style: { position: 'sticky', top: 0, zIndex: 2 }, 'aria-label': text('saveAndPublish') },
        h('span', { className: 'small muted' }, text('publicationHelp')),
        h('div', { className: 'row' },
          button(text('prePublishCheckBtn'), runPrePublishCheck, { disabled: busy, className: 'tsn-pill-btn', 'data-pre-publish-check': 'true' }),
          button(text('saveDraft'), () => invoke(async () => {
            const saved = await call('save_draft', { ...(record.id ? { id: record.id } : {}), expectedRevision: record.revision ?? 0, team });
            setRecord(saved); setDirty(false); await reload(); onSaved?.(saved); return t('saved');
          }), { disabled: busy }),
          button(text('saveAndPublish'), fireConfirm(async () => {
            if (busy || (!dirty && !!latest && !changes.length) || operation.current) return;
            if (!(await confirmTrusted())) return;
            return invoke(async () => {
              let current = record;
              if (dirty || !current?.id) {
                current = await call('save_draft', { ...(current?.id ? { id: current.id } : {}), expectedRevision: current?.revision ?? 0, team });
                setRecord(current); setDirty(false); onSaved?.(current);
              }
              const pub = await call('publish', { id: current.id, expectedRevision: current.revision });
              await reload();
              await onPublished?.(pub, current);
              return t('published');
            });
          }, team.policy.mode !== 'trusted-exec'), { disabled: busy || (!dirty && !!latest && !changes.length), className: 'primary' }),
          button(t('publish'), fireConfirm(async () => {
            if (busy || dirty || !record.id || operation.current) return;
            if (!(await confirmTrusted())) return;
            return invoke(async () => {
              const pub = await call('publish', { id: record.id, expectedRevision: record.revision });
              await reload();
              await onPublished?.(pub, record);
              return t('published');
            });
          }, team.policy.mode !== 'trusted-exec'), { disabled: busy || dirty || !record.id, title: text('publishSavedOnlyHelp') })),
        preCheckReport && h('div', {
          role: 'status',
          className: `tsn-triage-card ${preCheckReport.ok ? 'ok' : 'warn'}`,
          'data-pre-publish-result': preCheckReport.ok ? 'ok' : 'issues',
          style: { flexBasis: '100%', padding: '6px 10px', margin: 0 },
        }, preCheckReport.ok
          ? h('p', { className: 'small', style: { margin: 0 } }, text('prePublishOk'))
          : h('ul', { className: 'small', style: { margin: 0, paddingLeft: '18px' } }, ...preCheckReport.issues.map((msg, i) => h('li', { key: i }, msg)))),
        error && h('div', {
          ref: saveErrorRef,
          tabIndex: -1,
          role: 'alert',
          className: 'tsn-triage-card err',
          'data-team-save-error': 'true',
          style: { flexBasis: '100%', padding: '6px 10px', maxHeight: '110px', overflow: 'auto', margin: 0 },
        }, h('p', { className: 'error small', style: { margin: 0 } }, error))),
      noModelsBanner,
      brokenAccountBanner,
      coordBar,
      kanbanCard,
      roster,
      unifiedRoleEditor,
      policyAndLimitsCard);
  };
}
