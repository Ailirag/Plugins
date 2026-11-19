import { buildDefinitionView, buildStageTaskTree, buildMessageView, callRunControl } from './studio-view-model.js';
import { createPlanReview, planReviewText } from './client-plan-review.js';
import { createTaskBoard, boardText } from './client-task-board.js';
import { createTeamEditor, teamEditorText } from './client-team-editor.js';
import { createDetailDrawer, drawerText } from './client-detail-drawer.js';
import { createPipelineEditor, pipelineEditorText } from './client-pipeline-editor.js';
import { createBoardSeats, boardSeatsText, buildClientMergePrompt, copyTextToClipboard } from './client-board-seats.js';
import { BUILTIN_PIPELINES, builtinDraftIdForPreset, compileStagesToWorkflow, extractStagesFromWorkflow, presetIdForDraftId, resolveRoleForStage } from './pipeline-recipes.js';
import { buildTriageSignature, COORDINATOR_MODE_PRESETS, isSmokeFixture } from './triage-advisor.js';

window.__ModuleLoader__.load({
  id: '@local/dsh-team-studio',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const buildId = 'team-studio-unified-1';
    const NS = 'teamStudioNext';
    const TYPES = ['start', 'role', 'team', 'artifact', 'condition', 'parallel', 'join', 'approval', 'subflow', 'end'];
    const TOOLS = ['read', 'glob', 'grep', 'write', 'edit', 'pwsh'];
    const COLUMNS = ['backlog', 'ready', 'running', 'review', 'done', 'blocked'];
    const ACTIVE = ['queued', 'running', 'waiting_input', 'pausing', 'paused', 'stopping', 'recovery_required'];
    const ru = {
      ...planReviewText.ru, ...boardText.ru, ...teamEditorText.ru, ...drawerText.ru, ...pipelineEditorText.ru, ...boardSeatsText.ru, action_ITEM_HAS_ACTIVE_RUN: 'Сначала завершите активный запуск.', action_CWD_WRITE_CONFLICT: 'В этой папке уже выполняется другая пишущая задача. Включите Git-ветку (worktree) для параллельной работы или дождитесь завершения.', action_TEAM_REQUIRED: 'Сначала выберите и назначьте опубликованную команду.', action_ACCEPTED_ITEM: 'Принятый результат нельзя запускать повторно без новой проверки задачи.', action_NATIVE_HOST_RUN_ACTIVE: 'Уже есть активный запуск команды. Завершите или отмените его.', action_NATIVE_HOST_SCOPE_ACTIVE: 'Предыдущая команда ещё завершает работу.', action_NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED: 'Опубликуйте команду с общим лимитом токенов.', action_ACCEPTANCE_REQUIRES_CURRENT_SUCCESSFUL_RUN: 'Принять можно только подтверждённый результат текущего запуска.', action_RUN_NOT_PAUSABLE: 'Сейчас пауза недоступна.', action_RUN_NOT_STOPPABLE: 'Этот запуск уже завершён.', action_RUN_NOT_RESUMABLE: 'Продолжение в этом состоянии недоступно.', action_EXECUTIONS_STILL_DRAINING: 'Агенты ещё завершают работу.', action_RECOVERY_RECONCILIATION_REQUIRED: 'Сначала проверьте последствия предыдущей попытки.', reviewTeamPlan: 'Проверить план команды', cardMoved: 'Карточка перемещена', dragCardHelp: 'Перетащите за ручку или выберите «Переместить». Запуск и приёмка выполняются отдельно.', dragCard: 'Переместить карточку', unnamedTeam: 'Команда', teamUnavailable: 'Команда недоступна', moveNotAllowed: 'В эту колонку карточку переносить нельзя', movingCard: 'Сохраняем перенос…', dropCardHere: 'Перенести сюда', action_metadata_unavailable: 'Обновите данные: сервер не подтвердил доступные действия.', action_stale_metadata: 'Карточка изменилась. Обновите данные.', action_move_forbidden: 'Сначала завершите активный запуск.', action_action_forbidden: 'Действие недоступно в текущем состоянии.',
      absoluteProjectRequired: 'Укажите полный путь к рабочей папке проекта.', maxTotalTokens: 'Общий лимит токенов', totalTokenHelp: 'Общая квота входа и выхода для команды. Задайте явно и опубликуйте новую версию; лимит одного ответа задаётся отдельно.', totalTokenMissing: 'Для запуска analysis-команды задайте общий лимит токенов и опубликуйте версию.', technicalDetails: 'Технические сведения', storageUnavailable: 'Состояние хранилища не подтверждено', storageRecoveryHelp: 'Управляющие действия закрыты. Не повторяйте запуск: сначала требуется восстановление хранилища и сверка состояния в Host. Обновление страницы не снимает карантин.', moveConflict: 'Карточка уже изменена. Данные перечитаны; проверьте состояние и повторите перенос.', planChanged: 'План или попытка изменились. Обновите данные и просмотрите план заново.', editResetsStatus: 'Сохранение изменений вернёт задачу во «Входящие» и потребует новой проверки.', backToCard: 'Назад к карточке', nativeBackend: 'AgentTeams · утверждаемый план', sessionFirstBackend: '💬 Диалог Харнеса', legacyBackend: 'Прежний driver', legacyBackendHelp: 'Существующий запуск или режим записи/процессов работает через прежний driver.', openSessionDialog: '>_ Открыть диалог', openWaitingChat: '>_ Перейти в чат и ответить', waitingChatNotice: '⏸ Модель приостановлена и ожидает подтверждения инструмента или ответа на вопрос в чате сессии.', roleDialogs: 'Диалоги этапов / ролей', reworkBtn: '↩ На доработку', reworkInstructions: 'Что доработать (команда продолжит в том же диалоге)', reworkSubmit: '▶ Отправить на доработку', lastChatNote: 'Последний ручной ответ в чате', reviewSectionTitle: 'Приёмка или возврат на доработку',
      inputHash: 'Хэш входных данных', overview: 'Обзор', tasks: 'Задачи', history: 'История', awaitingYou: 'Ждёт вашего действия', noPendingActions: 'Нет ожидающих решений', draftRevision: 'Черновик r', publishedRevision: 'Опубликовано v', publishedSnapshot: 'Опубликованный снимок', hashUnavailable: 'Хэш не предоставлен сервером', noPublishedRevision: 'Нет опубликованных версий', staleExecution: 'Историческая или несопоставленная попытка', projectionWarnings: 'Предупреждения данных', noInnerTasks: 'Внутренние задачи не предоставлены',
      effects: 'Внешние действия', effectCompleted: 'Вызов провайдера завершён', effectPending: 'Исход действия не подтверждён', effectUnknown: 'Исход действия неизвестен', effectEvidence: 'Журнал управляемых файловых и процессных инструментов. Завершение вызова не означает проверки результата или отката. OpenSpec и ручной экспорт пока не включены.',
      deliveryAccepted: 'Принято транспортом', deliveryPending: 'Исход не подтверждён', deliveryUnknown: 'Ошибка вызова: исход доставки неизвестен', deliveryEvidence: 'Принятие транспортом не означает прочтения или принятия результата адресатом. Неподтверждённые сообщения не отправляются повторно автоматически.',
      saveBeforeHelper: 'Сначала сохраните изменения команды и процесса: помощник работает с сохранёнными версиями и не должен затирать локальные правки.',
      reconciliationMode: 'После сверки', retryVerified: 'Повторить после проверки последствий', abandonVerified: 'Прекратить запуск, сохранив сведения о последствиях', zeroEffectsHint: 'В журнале этого запуска нет ни одной записи в файлы, команды или отправки сообщения (0 внешних эффектов). Можно сразу повторить запуск или нажать «Остановить», чтобы разблокировать карточку и чат.', quickRetryZeroEffects: '↻ Повторить сразу (0 внешних изменений)', transportFixHint: 'Задача запускалась на версии команды с провайдером deepseek-account, транспорт которого недоступен. Можно в 1 клик переключить проблемные роли на рабочую модель, опубликовать новую версию команды и сразу перезапустить задачу:', transportFixBtn: '⚡ Переключить модель команды, опубликовать и перезапустить', continueBannerWithChat: '💬 Прерванный этап завершён в диалоге роли — можно засчитать ответ модели как результат этапа и сразу запустить следующий шаг:', continueBannerInterrupted: '⏸ Выполнение остановилось на этапе — можно продолжить пайплайн с этого места (ранее выполненные этапы сохранятся):', continueAdoptRunBtn: '✓ Засчитать ответ из чата →', continueAdoptFinishBtn: '✓ Засчитать ответ из чата и завершить', continueRetryStageBtn: '↻ Повторить этап',
      readOnlyStage: 'Этап только для чтения: без записи и процессов', requiredArtifacts: 'Обязательные артефакты (spec, design, tasks, report, result; через запятую)', reconcileEvidence: 'Результат сверки внешних действий: что проверено и почему продолжение безопасно', reconcileAction: 'Зафиксировать сверку и продолжить', truncated: 'Показан фрагмент. Полные материалы доступны в артефактах.', commandApproval: 'Подтверждение команды процесса', commandWarning: 'ДОВЕРЕННОЕ исполнение без OS-песочницы. Проверьте точный скрипт и рабочую папку; подтверждение относится только к этой команде.', executions: 'Исполнения и модели', before: 'До', after: 'После', title: 'Team studio', teams: 'Команды', workflows: 'Процессы', board: 'Доска', helper: 'Помощник', refresh: 'Обновить', close: 'Закрыть', loading: 'Загрузка…', empty: 'Пока нет', select: 'Выберите…', new: 'Создать', save: 'Сохранить черновик', publish: 'Опубликовать версию', saved: 'Черновик сохранён', published: 'Версия опубликована', unsaved: 'Есть несохранённые изменения', discard: 'Отбросить несохранённые изменения?', name: 'Название', description: 'Описание', prompt: 'Инструкция', model: 'Модель', effort: 'Уровень рассуждения', auto: 'Подходящий уровень модели', lead: 'Координатор', roles: 'Исполнители', roleName: 'Имя роли (латиница)', addRole: 'Добавить роль', remove: 'Удалить', tools: 'Разрешённые инструменты', policy: 'Политика исполнения', analysis: 'Анализ: без записи и процессов', projectEdit: 'Изменение проекта: без shell', trusted: 'Доверенные процессы: НЕ песочница', policyWarning: 'Worktree и рабочая папка не являются OS-песочницей. Shell и тестовые скрипты могут обращаться к сети и другим файлам. Публикуйте такие права только для доверенного исполнения.', trustConfirm: 'Опубликовать команду с доверенным выполнением процессов без гарантированной OS-изоляции?', revision: 'Версия', maxSteps: 'Шагов на запуск', timeoutSeconds: 'Лимит времени, секунд', maxMessages: 'Сообщений', maxParallel: 'Параллельных исполнителей', maxAttempts: 'Попыток на этап', maxTokens: 'Токенов ответа на один запрос', limits: 'Ограничения', addNode: 'Добавить блок', nodeType: 'Тип блока', nodeId: 'ID блока', label: 'Название блока', config: 'Настройки блока', connect: 'Соединить', from: 'От блока', to: 'К блоку', when: 'Переход', always: 'Всегда', pass: 'Успех / да', fail: 'Отказ / нет', edges: 'Связи', validate: 'Проверить процесс', valid: 'Процесс корректен', flowHelp: 'Перетаскивайте блок за заголовок или перемещайте стрелками клавиатуры. Связи создаются элементами ниже. Циклы запрещены; повтор задаётся числом попыток.', nodeHelp: 'Выберите блок для редактирования', moveNode: 'Выбрать / переместить блок', role: 'Роль', teamVersion: 'Опубликованная команда', flowVersion: 'Сценарий этапов', currentTeam: 'Команда текущего запуска', sourceNode: 'Источник данных', conditionField: 'Поле результата', operator: 'Оператор', value: 'Значение (JSON)', artifactType: 'Тип артефакта', content: 'Содержимое', openspec: 'Артефакт OpenSpec (без неявного экспорта в проект)', x: 'X', y: 'Y', task: 'Задача', criteria: 'Критерии приёмки', cwd: 'Рабочая папка (не песочница)', context: 'Дополнительный контекст', files: 'Выбранные файлы, по одному в строке', priority: 'Приоритет 0–9', createItem: 'Новая задача', saveItem: 'Сохранить задачу', start: 'Запустить', accept: 'Принять результат', inspect: 'Открыть', move: 'Переместить', boardHelp: 'Перемещение не запускает и не отменяет работу. Успешный запуск переходит на проверку, приёмка — отдельное действие.', status: 'Состояние', run: 'Запуск', pause: 'Пауза', resume: 'Продолжить', stop: 'Остановить', reconcile: 'Проверил состояние внешних действий; безопасно продолжить', reconcileWarning: 'После сбоя сначала проверьте реальные эффекты. Повтор не должен дублировать внешние изменения.', stopConfirm: 'Остановить запуск и его подкоманды? Это не откатывает уже выполненные действия.', approve: 'Подтвердить', reject: 'Отклонить', decision: 'Комментарий к решению', gate: 'Требуется ваше решение', artifacts: 'Артефакты', messages: 'Сообщения', result: 'Результат', errors: 'Ошибки', events: 'События запуска', send: 'Отправить', messageTarget: 'Получатель / узел', messageKind: 'Тип сообщения', message: 'Сообщение', question: 'Вопрос', answer: 'Ответ', blocker: 'Блокер', export: 'Экспортировать в OpenSpec', exportConfirm: 'Экспортировать выбранный артефакт в проект? Это действие записи, требующее разрешённой политики.', helperIntro: 'Опишите команду или процесс. Помощник предлагает изменения, но не публикует их и не выдаёт себе права. Используется модель координатора выбранной команды.', helperStart: 'Подготовить предложение', helperApply: 'Применить к черновикам', helperStatus: 'Обновить предложение', helperPrompt: 'Что требуется изменить?', proposed: 'Предложение', changes: 'Изменения', applyConfirm: 'Применить предложение только к черновикам? Публикация и выдача прав выполняются отдельно.', chooseSaved: 'Сначала выберите или сохраните команду', dockTitle: 'Задача команде', dockHelp: 'Отправка создаёт отдельную задачу, связанную с этим чатом. Обычный собеседник не заменяется. Вся история чата автоматически не передаётся.', dockTask: 'Постановка для команды', dockSend: 'Передать команде', dockToBoard: 'На доску', dockToBoardCreated: 'Карточка создана на доске:', dockCreated: 'Команда запущена. Подробности доступны на доске Team studio.', openTaskBoard: 'Доска задач ↗', pipelinesTab: 'Сценарии', dockColumn: 'Колонка при создании', dockTodo: 'To Do (в очередь)', dockBacklog: 'Backlog (черновик)', dockPipeline: 'Сценарий этапов', dockPolicy: 'Приёмка', dockPolicyReview: 'Человек на приёмке', dockPolicyAuto: 'Автоприёмка лидом', dockFolderAuto: 'Папка проекта', dockChangeFolder: 'Изменить папку', dockOpenBoard: 'Открыть доску ↗', dockSendToBoard: 'Отправить на доску', dockMoreOptions: 'Параметры и папка ▾', dockHideOptions: 'Скрыть параметры ▴', dockNoTeamsHint: 'Сначала создайте и опубликуйте хотя бы одну команду в Team Studio.', dockCreateTeamBtn: 'Создать команду →', dockQuickBadge: 'Быстрая постановка', dockContextNote: 'Передаются только постановка и критерии', dockCriteriaPlaceholder: 'Например: 0 ошибок в тестах, короткий отчёт…', localOnly: 'Один владелец, локальный Host. Изменения шаблона не меняют активные запуски.', invalidJson: 'Некорректный JSON', edit: 'Изменить', unavailable: 'Недоступно', failed: 'Ошибка операции', noOrigin: 'Откройте чат, чтобы связать задачу', noWorkflow: 'Сценарий по умолчанию', stagePreviewConfigure: 'Настроить ↗', readManifest: 'В контекст войдут только введённая постановка, дополнительные сведения и выбранные файлы.', dockStep1Triage: '✨ 1. Оценить задачу диспетчером', dockTriaging: '⏳ Диспетчер анализирует задачу…', dockStep2Confirm: '✓ 2. Подтвердить и отправить на доску', dockSaveBacklogOnly: 'В Backlog без оценки', dockCreateDraftBtn: '✨ Создать черновик команды в Team Studio →', dockCreatingDraft: 'Создаём черновик…', triageDraftFocusedNotice: '✨ Черновик команды создан диспетчером — проверьте роли, права и нажмите «Сохранить и опубликовать».', triageAiBadge: 'ИИ-диспетчер', triageAutoBadge: 'Авто-триаж', triageMatchOk: '✓ Команда подходит', triageNeedCreate: '⚠ Нужна новая команда', triageDraftCreatedWait: 'Черновик создан в Team Studio. Опубликуйте его там — и новая команда автоматически выберется здесь.', triageReevaluate: '↻ Переоценить', triageHelperBadge: '✨ Помощник подбора команды', triageHelperIdleHint: 'Опишите задачу выше и нажмите «Подобрать команду» — ИИ-диспетчер проверит права и роли существующих команд или соберёт черновик новой.', triageHelperEmptyHint: 'Сначала введите постановку задачи выше', triageFindBtn: '✨ Подобрать команду', dockRunTeamConfirm: '✓ Запустить выбранную команду', dockSaveStudioBoard: 'Входящие на доску', dockSaveUnassigned: 'Входящие без команды', dockClearDraft: 'Очистить', dockDeferredPending: '📌 Отложенная карточка сохранена во «Входящих» — команда подставится после публикации, дубль не создастся.', dockDeferredReady: '✓ Отложенная карточка связана с выбранной командой и готова к запуску.', noTeamUnassigned: '⏳ Без команды (выбрать позже)', dockOpenStudioBtn: 'Team Studio ↗', prefillFromExisting: 'Предзаполнить из существующей задачи', prefillChoosePlaceholder: '— Выберите задачу для предзаполнения —', prefilledBanner: '📋 Предзаполнено на основе задачи:', cloneFromRunBtn: '⧉ Создать на основе', dockPrefillPlaceholder: '📋 Из задачи…', workspaceSelectLabel: 'Рабочая папка проекта', workspaceSelectPlaceholder: '— Выберите рабочую папку Харнеса —', workspaceCustomOption: '✏️ Указать другой путь вручную…', workspaceBrowseBtn: '📂 Обзор…', workspaceBrowsing: '⏳ Выбор…', workspaceRecentBadge: 'недавняя', workspaceManualToggle: '✎ Путь вручную', workspaceUseCurrentDir: '✓ Выбрать эту папку', kanbanItemPreview: 'Канбан-этапы по ролям:', initialColumnLabel: 'Стартовый статус / колонка', initialColumnBacklog: 'backlog — Входящие (без автозапуска)', reworkTargetColumn: 'Вернуть на колонку / этап', reworkCurrentStage: 'Текущий этап', advanceToReviewBtn: '→ На проверку', dockKanbanSend: '📋 В колонку канбана:', returnToBacklogBtn: '↩ Входящие', stopAndBacklogBtn: '⏹ Стоп и во входящие', returnedToBacklogNotice: 'Задача возвращена во «Входящие»', cardStageBadgePrefix: 'Статус:', status_backlog: 'Входящие', status_ready: 'Готово к запуску', status_running: 'В работе', status_review: 'На проверке', status_done: 'Готово', status_blocked: 'Заблокировано', status_queued: 'В очереди', status_waiting_input: 'Ожидает решения', status_pausing: 'Приостановка', status_paused: 'Приостановлено', status_stopping: 'Остановка', status_succeeded: 'Успешно', status_failed: 'Ошибка', status_cancelled: 'Отменено', status_recovery_required: 'Требуется восстановление', status_pending: 'Ожидает', status_skipped: 'Пропущено', node_start: 'Вход', node_role: 'Специалист', node_team: 'Команда', node_artifact: 'Артефакт', node_condition: 'Условие', node_parallel: 'Параллельно', node_join: 'Сбор результатов', node_approval: 'Решение человека', node_subflow: 'Подпроцесс', node_end: 'Итог',
    };
    const en = {
      ...ru, ...planReviewText.en, ...boardText.en, ...teamEditorText.en, ...drawerText.en, ...pipelineEditorText.en, ...boardSeatsText.en, reviewTeamPlan: 'Review team plan', cardMoved: 'Card moved', dragCardHelp: 'Drag the handle or choose Move. Starting and accepting remain separate actions.', dragCard: 'Move card', unnamedTeam: 'Team', teamUnavailable: 'Team unavailable', moveNotAllowed: 'This column does not accept this card', movingCard: 'Saving move…', dropCardHere: 'Drop here', action_metadata_unavailable: 'Refresh: server actions are not available.', action_stale_metadata: 'The card changed. Refresh first.', action_move_forbidden: 'Finish the active run first.', action_CWD_WRITE_CONFLICT: 'Another write-capable task is already active in this folder. Enable a Git worktree branch for parallel work or wait until it finishes.', action_TEAM_REQUIRED: 'Select and assign a published team first.', action_action_forbidden: 'Action unavailable in this state.', absoluteProjectRequired: 'Enter the full path to the project directory.', maxTotalTokens: 'Total token budget', totalTokenHelp: 'Explicit shared input/output budget. Save and publish a new revision; per-response output cap remains separate.', totalTokenMissing: 'Set and publish an explicit total token budget before starting analysis.', technicalDetails: 'Technical details', storageUnavailable: 'Storage state is unconfirmed', storageRecoveryHelp: 'Controls are closed. Do not retry execution: reopen storage and reconcile through the Host first. Refresh does not clear quarantine.', moveConflict: 'The card changed. Data was refreshed; inspect its state before moving again.', planChanged: 'The plan or attempt changed. Refresh and review the current plan.', editResetsStatus: 'Saving changes returns this task to Backlog and requires a new review.', backToCard: 'Back to card', nativeBackend: 'AgentTeams · reviewed plan', sessionFirstBackend: '💬 Native DSH chat', legacyBackend: 'Legacy driver', legacyBackendHelp: 'Existing execution or write/process policy uses the legacy driver.', openSessionDialog: '>_ Open dialog', openWaitingChat: '>_ Open chat & reply', waitingChatNotice: '⏸ Model paused waiting for tool approval or user answer in the session chat.', roleDialogs: 'Stage / role dialogs', reworkBtn: '↩ Send to rework', reworkInstructions: 'Rework instructions (continues in same chat)', reworkSubmit: '▶ Start rework', lastChatNote: 'Latest manual chat reply', reviewSectionTitle: 'Acceptance or rework', inputHash: 'Input hash', overview: 'Overview', tasks: 'Tasks', history: 'History', awaitingYou: 'Awaiting you', noPendingActions: 'No pending decisions', draftRevision: 'Draft r', publishedRevision: 'Published v', publishedSnapshot: 'Published snapshot', hashUnavailable: 'Hash not supplied by server', noPublishedRevision: 'No published revisions', staleExecution: 'Historical or unmatched attempt', projectionWarnings: 'Data warnings', noInnerTasks: 'Inner tasks not supplied', effects: 'External actions', effectCompleted: 'Provider call completed', effectPending: 'Outcome unconfirmed', effectUnknown: 'Effect outcome unknown', effectEvidence: 'Journal of managed file/process tools. Provider completion is not result acceptance or rollback. OpenSpec and manual exports are not included yet.', deliveryAccepted: 'Accepted by transport', deliveryPending: 'Outcome unconfirmed', deliveryUnknown: 'Call failed: delivery outcome unknown', deliveryEvidence: 'Transport acceptance is not recipient acknowledgement or result acceptance. Unconfirmed messages are not automatically resent.', saveBeforeHelper: 'Save the team and workflow first: the assistant uses saved revisions and must not overwrite unsaved local edits.', reconciliationMode: 'After reconciliation', retryVerified: 'Retry after inspecting effects', abandonVerified: 'Abandon run and retain effect evidence', zeroEffectsHint: 'No file writes, process commands, or message deliveries were recorded in this run (0 external effects). You can retry immediately or click Stop to unblock the card and chat.', quickRetryZeroEffects: '↻ Retry immediately (0 external effects)', transportFixHint: 'This task ran on a team revision using deepseek-account, whose transport failed. Switch affected roles to a working model, publish a new team revision, and restart in 1 click:', transportFixBtn: '⚡ Switch team model, publish & restart', continueBannerWithChat: '💬 The interrupted stage has a completed reply in the role chat — adopt it as the stage result and continue to the next step:', continueBannerInterrupted: '⏸ Execution stopped on a stage — continue the pipeline from here (already completed stages are preserved):', continueAdoptRunBtn: '✓ Adopt chat reply →', continueAdoptFinishBtn: '✓ Adopt chat reply & finish', continueRetryStageBtn: '↻ Retry stage', readOnlyStage: 'Read-only stage: no writes or processes', requiredArtifacts: 'Required artifacts (spec, design, tasks, report, result; comma-separated)', reconcileEvidence: 'External-effect reconciliation: what was checked and why continuing is safe', reconcileAction: 'Record reconciliation and continue', truncated: 'Preview truncated. Complete materials are available in artifacts.', commandApproval: 'Process command approval', commandWarning: 'TRUSTED execution without an OS sandbox. Review the exact script and working directory; this approval applies only to this command.', executions: 'Executions and models', before: 'Before', after: 'After', title: 'Team studio', teams: 'Teams', workflows: 'Workflows', board: 'Board', helper: 'Assistant', refresh: 'Refresh', close: 'Close', loading: 'Loading…', empty: 'None yet', select: 'Choose…', new: 'New', save: 'Save draft', publish: 'Publish revision', saved: 'Draft saved', published: 'Revision published', unsaved: 'Unsaved changes', discard: 'Discard unsaved changes?', name: 'Name', description: 'Description', prompt: 'Instructions', model: 'Model', effort: 'Reasoning effort', auto: 'Model-supported default', lead: 'Coordinator', roles: 'Workers', roleName: 'Role name (lowercase)', addRole: 'Add role', remove: 'Remove', tools: 'Allowed tools', policy: 'Execution policy', analysis: 'Analysis: no writes or processes', projectEdit: 'Project editing: no shell', trusted: 'Trusted processes: NOT a sandbox', policyWarning: 'Worktrees and the working directory are not OS sandboxes. Shell and test scripts may access the network and other files. Publish these rights only for trusted execution.', trustConfirm: 'Publish trusted process execution without guaranteed OS isolation?', revision: 'Revision', maxSteps: 'Steps per run', timeoutSeconds: 'Time limit, seconds', maxMessages: 'Messages', maxParallel: 'Parallel workers', maxAttempts: 'Attempts per node', maxTokens: 'Output tokens per request', limits: 'Limits', addNode: 'Add node', nodeType: 'Node type', nodeId: 'Node ID', label: 'Node label', config: 'Node settings', connect: 'Connect', from: 'From', to: 'To', when: 'Transition', always: 'Always', pass: 'Pass / yes', fail: 'Fail / no', edges: 'Connections', validate: 'Validate workflow', valid: 'Workflow valid', flowHelp: 'Drag a node by its header, or use arrow keys. Connect nodes using the controls below. No cycles; retries are bounded node settings.', nodeHelp: 'Select a node to edit it', moveNode: 'Select / move node', role: 'Role', teamVersion: 'Published team', flowVersion: 'Stage scenario', currentTeam: 'Current run team', sourceNode: 'Data source', conditionField: 'Output field', operator: 'Operator', value: 'Value (JSON)', artifactType: 'Artifact type', content: 'Content', openspec: 'OpenSpec artifact (no implicit project export)', task: 'Task', criteria: 'Acceptance criteria', cwd: 'Working directory (not a sandbox)', context: 'Additional context', files: 'Selected files, one per line', priority: 'Priority 0–9', createItem: 'New task', saveItem: 'Save task', start: 'Start', accept: 'Accept result', inspect: 'Open', move: 'Move', boardHelp: 'Moving a card never starts or cancels work. Technical success goes to review; acceptance is a separate action.', status: 'Status', run: 'Run', pause: 'Pause', resume: 'Resume', stop: 'Stop', reconcile: 'I checked external effects; continuing is safe', reconcileWarning: 'After a crash, reconcile actual external effects before retrying.', stopConfirm: 'Stop this run and child teams? Completed effects are not rolled back.', approve: 'Approve', reject: 'Reject', decision: 'Decision comment', gate: 'Your decision is required', artifacts: 'Artifacts', messages: 'Messages', result: 'Result', errors: 'Errors', events: 'Run events', send: 'Send', messageTarget: 'Recipient / node', messageKind: 'Message kind', message: 'Message', question: 'Question', answer: 'Answer', blocker: 'Blocker', export: 'Export to OpenSpec', exportConfirm: 'Export this artifact into the project? This writes files and requires a permitted policy.', helperIntro: 'Describe a team or workflow. The assistant proposes drafts; it cannot publish or grant itself rights. It uses the selected coordinator model.', helperStart: 'Prepare proposal', helperApply: 'Apply to drafts', helperStatus: 'Refresh proposal', helperPrompt: 'What should change?', proposed: 'Proposal', changes: 'Changes', applyConfirm: 'Apply only to drafts? Publication and grants remain separate.', chooseSaved: 'Select or save a team first', dockTitle: 'Team task', dockHelp: 'Creates a separate task linked to this chat. The resident agent is not replaced; full history is not sent automatically.', dockTask: 'Task for the team', dockSend: 'Send to team', dockToBoard: 'To board', dockToBoardCreated: 'Card created on board:', dockCreated: 'Team started. Open Team studio board for details.', openTaskBoard: 'Task board ↗', pipelinesTab: 'Scenarios', dockColumn: 'Initial column', dockTodo: 'To Do (queue)', dockBacklog: 'Backlog (draft)', dockPipeline: 'Stage scenario', dockPolicy: 'Acceptance policy', dockPolicyReview: 'Human review', dockPolicyAuto: 'Lead auto-accept', dockFolderAuto: 'Project folder', dockChangeFolder: 'Change folder', dockOpenBoard: 'Open board ↗', dockSendToBoard: 'Send to board', dockMoreOptions: 'Options & folder ▾', dockHideOptions: 'Hide options ▴', dockNoTeamsHint: 'Create and publish at least one team in Team Studio first.', dockCreateTeamBtn: 'Open Team Studio →', dockQuickBadge: 'Quick dispatch', dockContextNote: 'Only task and criteria are sent', dockCriteriaPlaceholder: 'e.g. all tests pass, concise summary…', localOnly: 'Single owner, local Host. Template edits never silently change active runs.', invalidJson: 'Invalid JSON', edit: 'Edit', unavailable: 'Unavailable', failed: 'Operation failed', noOrigin: 'Open a chat to link the task', noWorkflow: 'Default scenario', stagePreviewConfigure: 'Customize ↗', readManifest: 'Only your task text, additional context and selected files are included.', dockStep1Triage: '✨ 1. Evaluate with Dispatcher', dockTriaging: '⏳ Dispatcher is analyzing the task…', dockStep2Confirm: '✓ 2. Confirm & send to board', dockSaveBacklogOnly: 'Save to Backlog only', dockCreateDraftBtn: '✨ Create draft team in Team Studio →', dockCreatingDraft: 'Creating draft…', triageDraftFocusedNotice: '✨ Dispatcher created a team draft — inspect roles, tools and click Save & publish.', triageAiBadge: 'AI Dispatcher', triageAutoBadge: 'Auto triage', triageMatchOk: '✓ Team fits', triageNeedCreate: '⚠ New team recommended', triageDraftCreatedWait: 'Draft created in Team Studio. Publish it there — the new team will auto-select here.', triageReevaluate: '↻ Re-evaluate', triageHelperBadge: '✨ Team Selection Helper', triageHelperIdleHint: 'Describe your task above and click "Find / propose team" — the AI Dispatcher checks existing team capabilities or drafts a new team.', triageHelperEmptyHint: 'Enter a task description above first', triageFindBtn: '✨ Find / propose team', dockRunTeamConfirm: '✓ Start selected team', dockSaveStudioBoard: 'Save to Inbox', dockSaveUnassigned: 'Save unassigned to Inbox', dockClearDraft: 'Clear', dockDeferredPending: '📌 Deferred card saved in Inbox — published team will auto-bind without creating a duplicate.', dockDeferredReady: '✓ Deferred card is linked with the selected team and ready to start.', noTeamUnassigned: '⏳ Unassigned (choose later)', dockOpenStudioBtn: 'Team Studio ↗', prefillFromExisting: 'Prefill from existing task', prefillChoosePlaceholder: '— Choose a task to prefill from —', prefilledBanner: '📋 Prefilled from task:', cloneFromRunBtn: '⧉ Create from this', dockPrefillPlaceholder: '📋 From task…', workspaceSelectLabel: 'Project workspace folder', workspaceSelectPlaceholder: '— Choose a Harness workspace —', workspaceCustomOption: '✏️ Enter custom folder path…', workspaceBrowseBtn: '📂 Browse…', workspaceBrowsing: '⏳ Picking…', workspaceRecentBadge: 'recent', workspaceManualToggle: '✎ Edit path', workspaceUseCurrentDir: '✓ Use this folder', kanbanItemPreview: 'Role-bound Kanban stages:', initialColumnLabel: 'Initial status / column', initialColumnBacklog: 'backlog — Inbox (no auto-start)', reworkTargetColumn: 'Return to column / stage', reworkCurrentStage: 'Current stage', advanceToReviewBtn: '→ Move to review', dockKanbanSend: '📋 To Kanban column:', returnToBacklogBtn: '↩ Inbox', stopAndBacklogBtn: '⏹ Stop & return to Inbox', returnedToBacklogNotice: 'Task returned to Inbox', cardStageBadgePrefix: 'Status:', status_backlog: 'Inbox', status_ready: 'Ready', status_running: 'Running', status_review: 'Review', status_done: 'Done', status_blocked: 'Blocked', status_queued: 'Queued', status_waiting_input: 'Waiting for input', status_pausing: 'Pausing', status_paused: 'Paused', status_stopping: 'Stopping', status_succeeded: 'Succeeded', status_failed: 'Failed', status_cancelled: 'Cancelled', status_recovery_required: 'Recovery required', status_pending: 'Pending', status_skipped: 'Skipped', node_start: 'Start', node_role: 'Role', node_team: 'Team', node_artifact: 'Artifact', node_condition: 'Condition', node_parallel: 'Parallel', node_join: 'Join', node_approval: 'Human decision', node_subflow: 'Subworkflow', node_end: 'Result',
    };
    const CSS = `
      .tsn{box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;--ts-accent:#2563eb;--ts-accent-hover:#1d4ed8;--ts-accent-soft:rgba(37,99,235,0.10);--ts-accent-border:rgba(37,99,235,0.36);--ts-ok:#059669;--ts-ok-soft:rgba(16,185,129,0.13);--ts-ok-border:rgba(16,185,129,0.38);--ts-warn:#d97706;--ts-warn-soft:rgba(245,158,11,0.14);--ts-warn-border:rgba(245,158,11,0.42);--ts-err:#dc2626;--ts-err-soft:rgba(220,38,38,0.12);--ts-err-border:rgba(220,38,38,0.38)}.tsn *{box-sizing:border-box}.tsn-page{height:100%;overflow:auto;background:var(--dsw-alias-bg-layer-2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 60%,var(--dsw-alias-bg-base));padding:18px 24px}.tsn-wrap{max-width:1500px;margin:auto}.tsn h1{font-size:21px;margin:0;letter-spacing:-0.01em}.tsn h2{font-size:16px;margin:0 0 10px}.tsn h3{font-size:14px;margin:0 0 8px}.tsn p{margin:6px 0}.tsn .muted{color:var(--dsw-alias-label-secondary)}.tsn .small{font-size:12px}.tsn .error{color:var(--dsw-alias-state-error-primary);white-space:pre-wrap}.tsn .success{color:var(--dsw-alias-state-success-primary)}
      .tsn .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.tsn .between{justify-content:space-between}.tsn .stack{display:flex;flex-direction:column;gap:12px}.tsn .tabs,.tsn .team-tabs{display:inline-flex;gap:4px;flex-wrap:wrap;padding:4px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);margin:0}.tsn .card{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;padding:14px 16px;min-width:0;box-shadow:0 2px 8px rgba(15,23,42,0.05)}.tsn .grid{display:grid;grid-template-columns:260px minmax(0,1fr);gap:16px;align-items:start}.tsn .workspace{display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:16px}.tsn .helper{align-self:start;position:sticky;top:0;max-height:85vh;overflow:auto}.tsn .editor-grid{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:12px}
      .tsn button{min-height:32px;padding:5px 12px;font:inherit;font-size:12.5px;font-weight:500;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;transition:border-color .14s,background .14s,box-shadow .14s}.tsn button:hover{border-color:var(--ts-accent)}.tsn button:disabled{opacity:.48;cursor:default}.tsn button.primary{background:linear-gradient(180deg,#3b82f6,#2563eb);border-color:#1d4ed8;color:#fff;font-weight:600;box-shadow:0 2px 6px rgba(37,99,235,0.24)}.tsn button.primary:hover{background:linear-gradient(180deg,#2563eb,#1d4ed8);border-color:#1e40af}.tsn button.selected{border-color:var(--ts-accent);background:var(--ts-accent-soft);color:var(--ts-accent);box-shadow:inset 3px 0 var(--ts-accent)}.tsn .tabs button,.tsn .team-tabs button{min-height:29px;border:1px solid transparent;background:transparent;border-radius:7px;box-shadow:none}.tsn .tabs button.selected,.tsn .team-tabs button[aria-selected=true]{background:var(--dsw-alias-bg-base);border-color:var(--ts-accent-border);color:var(--ts-accent);font-weight:600;box-shadow:0 1px 3px rgba(15,23,42,0.08)}.tsn button.danger{color:var(--dsw-alias-state-error-primary)}.tsn button.link{border:none;background:none;padding:2px;min-height:24px;text-align:left}.tsn .list-button{width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;margin:3px 0;padding:8px 11px;border-radius:9px;background:var(--dsw-alias-bg-layer-1);overflow-wrap:anywhere}.tsn .list-button.selected{border-color:var(--ts-accent);background:var(--ts-accent-soft);color:var(--dsw-alias-label-primary);box-shadow:inset 3px 0 var(--ts-accent);font-weight:600}.tsn button:focus-visible,.tsn input:focus-visible,.tsn select:focus-visible,.tsn textarea:focus-visible{outline:2px solid var(--ts-accent);outline-offset:2px}
      .tsn label{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--dsw-alias-label-secondary);margin:6px 0}.tsn input,.tsn textarea,.tsn select{font:inherit;width:100%;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}.tsn textarea{resize:vertical;min-height:92px}.tsn textarea.tsn-compact-ta,.tsn .tsn-compact-ta textarea{min-height:42px;padding:7px 10px}.tsn label.check{display:flex;flex-direction:row;align-items:center}.tsn label.check input{width:auto}.tsn .limits{display:grid;grid-template-columns:repeat(3,minmax(100px,1fr));gap:8px}.tsn .badge{display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;font-size:11px;font-weight:500;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap}.tsn pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;font-size:12px;margin:8px 0}.tsn details{margin:6px 0}.tsn summary{cursor:pointer}.tsn .divider{height:1px;background:var(--dsw-alias-border-l1);margin:12px 0}
      .tsn .canvas-scroll{overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);max-height:570px}.tsn .canvas{position:relative;width:1600px;height:900px;background:var(--dsw-alias-bg-base)}.tsn .canvas svg{position:absolute;inset:0;pointer-events:none}.tsn .flow-node{position:absolute;width:180px;min-height:72px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:9px;overflow:hidden}.tsn .flow-node.active{border:2px solid var(--ts-accent)}.tsn .flow-node .node-head{display:block;width:100%;border:0;border-radius:0;cursor:grab;touch-action:none;text-align:left;font-weight:600;padding:8px}.tsn .flow-node .node-meta{padding:4px 8px 8px;font-size:11px;color:var(--dsw-alias-label-secondary)}.tsn .edge-row{display:flex;gap:8px;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
      .tsn .board-scroll{overflow:auto}.tsn .board{display:grid;grid-template-columns:repeat(6,minmax(220px,1fr));gap:12px;min-width:1400px}.tsn .column{background:var(--dsw-alias-bg-layer-2);padding:10px;border-radius:10px;min-height:180px}.tsn .task-card{margin:10px 0;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:12px}.tsn .task-card h3{overflow-wrap:anywhere}.tsn .run-node{padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}.tsn .run-node[data-status=succeeded]{border-left:3px solid var(--dsw-alias-state-success-primary);padding-left:10px}.tsn .run-node[data-status=failed]{border-left:3px solid var(--dsw-alias-state-error-primary);padding-left:10px}.tsn .run-node[data-status=running],.tsn .run-node[data-status=waiting_input]{border-left:3px solid var(--ts-accent);padding-left:10px}.tsn.tsn-dock{padding:6px 2px}.tsn.tsn-dock .dock-card{background:var(--dsw-alias-bg-base);padding:12px 14px;border:1px solid var(--ts-accent-border);border-top:3px solid var(--ts-accent);border-radius:13px;box-shadow:0 6px 22px rgba(15,23,42,0.08)}.tsn.tsn-dock textarea{min-height:52px;padding:8px 10px;border-radius:9px}.tsn.tsn-dock .row>label{flex:1;min-width:150px}
      .tsn .task-board-wrap{overflow-x:auto;padding-bottom:12px}.tsn .task-board{min-width:1240px;grid-template-columns:repeat(6,minmax(200px,1fr));align-items:start}.tsn .task-column{border:2px solid transparent;transition:border-color .15s,background .15s;min-height:240px}.tsn .task-column--allowed{border:2px dashed var(--ts-accent)}.tsn .task-column--forbidden{opacity:.55}.tsn .task-card{box-shadow:0 2px 6px rgba(15,23,42,0.05);transition:border-color .15s,box-shadow .15s;padding:10px 11px;border-radius:10px;border-left:3px solid var(--dsw-alias-border-l2)}.tsn .task-card--tone-running{border-left:4px solid var(--ts-accent)}.tsn .task-card--tone-awaiting{border-left:4px solid var(--ts-warn)}.tsn .task-card--tone-problem{border-left:4px solid var(--ts-err)}.tsn .task-card--tone-ok,.tsn .task-card--tone-review,.tsn .task-card--tone-done{border-left:4px solid var(--ts-ok)}.tsn .task-card--tone-stage{border-left:4px solid var(--ts-accent-border)}.tsn .task-card--tone-done{opacity:.9}.tsn .task-card--selected{border:2px solid var(--ts-accent)}.tsn .task-card--pending{opacity:.7}.tsn .task-card-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px}.tsn .task-card-head-left{display:flex;align-items:center;gap:4px;min-width:0;flex-wrap:wrap}.tsn .task-status-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:6px;font-size:11.5px;font-weight:700;line-height:1.35;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.tsn .task-status-pill.is-running{background:var(--ts-accent-soft);border-color:var(--ts-accent-border);color:var(--ts-accent)}.tsn .task-status-pill.is-awaiting{background:var(--ts-warn-soft);border-color:var(--ts-warn-border);color:var(--ts-warn)}.tsn .task-status-pill.is-problem{background:var(--ts-err-soft);border-color:var(--ts-err-border);color:var(--ts-err)}.tsn .task-status-pill.is-ok,.tsn .task-status-pill.is-review,.tsn .task-status-pill.is-done{background:var(--ts-ok-soft);border-color:var(--ts-ok-border);color:var(--ts-ok)}.tsn .task-status-pill.is-stage{background:var(--ts-accent-soft);border-color:var(--ts-accent-border);color:var(--ts-accent)}.tsn .task-card h3{font-size:13.5px;line-height:1.32;margin:2px 0 4px;overflow-wrap:anywhere}.tsn .task-card .badge{max-width:100%;overflow:hidden;text-overflow:ellipsis}.tsn .task-card-summary{display:flex;flex-wrap:wrap;gap:4px;align-items:center}.tsn .task-card-team{display:block;width:100%;font-size:11.5px;color:var(--dsw-alias-label-secondary);margin:1px 0 2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.tsn .task-card-actions{display:flex;flex-wrap:wrap;gap:5px;align-items:center;margin-top:7px}.tsn .task-card-toolbar{display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin-top:5px;padding-top:5px;border-top:1px solid var(--dsw-alias-border-l1)}.tsn .task-card-move{display:inline-flex;align-items:center;margin:0;margin-left:auto}.tsn .task-drag-handle{min-height:22px;height:22px;padding:0 5px;border-radius:5px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1;flex-shrink:0;cursor:grab;touch-action:pan-y}.tsn .task-drag-handle:hover:not(:disabled){border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}.tsn .task-drag-handle:active{cursor:grabbing}.tsn .task-board-notice{min-height:20px}.tsn .run-detail-anchor{scroll-margin-top:16px;border-top:3px solid var(--ts-accent);padding-top:16px}.tsn .run-summary{font-size:15px;font-weight:600}.tsn .ts-plan-review{border:2px solid var(--ts-accent);padding:18px;border-radius:12px;background:var(--dsw-alias-bg-layer-1)}.tsn .ts-plan-review-role{padding:12px;margin:8px 0;border:1px solid var(--dsw-alias-border-l1);border-radius:8px}.tsn .ts-plan-review-actions{display:flex;gap:8px;flex-wrap:wrap}.tsn .ts-plan-review table{width:100%;border-collapse:collapse}.tsn .ts-plan-review td,.tsn .ts-plan-review th{text-align:left;padding:8px;border-bottom:1px solid var(--dsw-alias-border-l1)}
      .tsn .task-board-toolbar{display:flex;gap:12px;align-items:end;flex-wrap:wrap;margin:12px 0}.tsn .task-board-search{flex:2;min-width:200px}.tsn .task-board-team-filter{flex:1;min-width:180px}.tsn .task-board-filters{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}.tsn .task-board-filter{padding:10px 14px;font-weight:600}.tsn .task-board-filter[aria-pressed=true]{border-color:var(--ts-accent);box-shadow:inset 0 -3px var(--ts-accent)}.tsn .task-board.board{grid-template-columns:none;grid-auto-flow:column;grid-auto-columns:minmax(260px,320px);min-width:0;justify-content:start}.tsn .task-card{cursor:grab}.tsn .task-card button,.tsn .task-card input,.tsn .task-card select,.tsn .task-card summary{cursor:pointer}.tsn .task-card-primary{width:auto;flex:1 1 auto;min-height:27px;padding:3px 10px;margin-top:0;font-size:12px;border-radius:7px}.tsn button.tsn-card-step-btn{min-height:27px;padding:3px 9px;font-size:12px;font-weight:600;border-radius:7px;background:var(--ts-accent-soft);border-color:var(--ts-accent-border);color:var(--ts-accent)}.tsn button.tsn-card-step-btn:hover:not(:disabled){background:var(--ts-accent);color:#fff}.tsn button.tsn-card-chip-btn{min-height:24px;height:24px;padding:1px 7px;font-size:11.5px;font-weight:500;border-radius:6px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2)}.tsn select.tsn-card-move-select{width:auto;max-width:116px;height:24px;padding:1px 6px;font-size:11.5px;border-radius:6px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}.tsn .task-card-secondary{margin:5px 0 0}.tsn .task-card-secondary summary{font-size:11.5px;color:var(--dsw-alias-label-secondary)}.tsn .task-board-empty{padding:24px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px}.tsn .detail-drawer-backdrop{position:fixed;inset:0;background:#0005;z-index:1000;display:flex;justify-content:flex-end}.tsn .detail-drawer{width:min(760px,94vw);height:100%;background:var(--dsw-alias-bg-base);box-shadow:-12px 0 40px #0002;display:flex;flex-direction:column;min-width:0}.tsn .detail-drawer-header{display:flex;gap:16px;align-items:center;justify-content:space-between;flex-shrink:0;padding:18px 22px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}.tsn .detail-drawer-title{margin:0;font-size:18px}.tsn .detail-drawer-body{overflow:auto;overscroll-behavior:contain;padding:20px;flex:1}.tsn .detail-drawer-body>.card{border:0;padding:0}.tsn .team-save-bar{display:flex;gap:10px;justify-content:space-between;align-items:center;flex-wrap:wrap;background:var(--dsw-alias-bg-base);background:color-mix(in srgb,var(--dsw-alias-bg-base) 92%,#2563eb 8%);border:1px solid var(--ts-accent-border);border-radius:12px;padding:10px 14px;box-shadow:0 4px 14px rgba(15,23,42,0.06)}.tsn .team-editor-grid{display:grid;grid-template-columns:230px minmax(0,1fr);gap:16px}.tsn .team-roster{display:flex;flex-direction:column;gap:8px}.tsn .team-member{width:100%;text-align:left;padding:12px;display:flex;flex-direction:column;gap:5px;overflow-wrap:anywhere}.tsn .team-editor-fields{border:0;padding:0;min-width:0;margin:0}.tsn .team-member-editor{min-width:0}.tsn .team-limits .limits{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:12px}.tsn .team-prompt textarea{min-height:240px}.tsn select option{background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText)}.tsn-preset-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.tsn-preset-card{display:flex;flex-direction:column;align-items:flex-start;gap:4px;text-align:left;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);min-height:0}.tsn-preset-card:hover{border-color:var(--ts-accent)}.tsn-stage-card{border-left:3px solid rgba(37,99,235,0.45);padding:12px 15px}.tsn-stage-card.expanded{border-color:var(--ts-accent-border);border-left:3px solid var(--ts-accent)}.tsn-stage-head{gap:8px;align-items:center}.tsn-stage-num{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:22px;padding:0 6px;border-radius:999px;font-size:11px;font-weight:700;background:var(--ts-accent);color:#fff}.tsn-stage-connector{display:flex;align-items:center;gap:8px;margin:-4px 0 -4px 24px;padding:6px 0 6px 14px;border-left:2px dashed var(--ts-accent-border);font-size:12px;color:var(--dsw-alias-label-secondary)}.tsn-grid-3{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}.tsn-callout{padding:10px 12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2)}.tsn .badge-ok{border-color:var(--ts-ok-border);background:var(--ts-ok-soft);color:var(--ts-ok)}.tsn .badge-info{border-color:var(--ts-accent-border);background:var(--ts-accent-soft);color:var(--ts-accent)}.tsn .badge-warn{border-color:var(--ts-warn-border);background:var(--ts-warn-soft);color:var(--ts-warn)}.tsn .badge-danger{border-color:var(--ts-err-border);background:var(--ts-err-soft);color:var(--ts-err)}.tsn .tsn-preset-card.active{border:1.5px solid var(--ts-accent);background:var(--ts-accent-soft)}.tsn .tsn-role-matrix{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.tsn .team-member.tsn-role-card{display:flex;flex-direction:column;gap:8px;align-items:stretch;padding:13px;border-radius:12px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);transition:all .15s}.tsn .team-member.tsn-role-card.active{border:1.5px solid var(--ts-accent);background:var(--ts-accent-soft);box-shadow:0 0 0 3px rgba(37,99,235,0.10)}.tsn-tool-pills{display:flex;gap:5px;flex-wrap:wrap}.tsn-tool-pill{padding:2px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);font-size:11px;color:var(--dsw-alias-label-secondary)}.tsn-tool-pill.on{border-color:var(--ts-ok-border);background:var(--ts-ok-soft);color:var(--ts-ok);font-weight:600}.tsn-tool-pill.warn{border-color:var(--ts-warn-border);background:var(--ts-warn-soft);color:var(--ts-warn);font-weight:600}.tsn-role-prompt-preview{font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 10px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;max-height:calc(1.45em * 3 + 15px)}.tsn-policy-quota-bar{display:grid;grid-template-columns:minmax(220px,1.2fr) minmax(0,2fr);gap:14px;align-items:center}.tsn-quota-pills{display:grid;grid-template-columns:repeat(4,minmax(90px,1fr));gap:8px}.tsn-limit-pill{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:8px 10px}.tsn-limit-pill span{display:block;font-size:11px;color:var(--dsw-alias-label-secondary)}.tsn-limit-pill strong{font-size:13px}.tsn-pill-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.tsn select.tsn-pill-select{width:auto;max-width:250px;height:30px;padding:3px 11px;border-radius:999px;font-size:12px;font-weight:600;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}.tsn select.tsn-pill-select.accent{background:var(--ts-accent-soft);border-color:var(--ts-accent-border);color:var(--ts-accent)}.tsn button.tsn-pill-btn{min-height:30px;padding:3px 11px;border-radius:999px;font-size:12px;font-weight:600}.tsn-criteria-inline{display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font-size:12px}.tsn .tsn-criteria-inline input{width:auto;border:0;padding:2px 4px;background:transparent;flex:1;min-width:120px}.tsn-triage-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--ts-accent-border);border-left:3px solid var(--ts-accent);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:7px}.tsn-triage-card.warn{border-color:var(--ts-warn-border);border-left-color:var(--ts-warn);background:rgba(245,158,11,0.08)}.tsn-triage-card.ok{border-color:var(--ts-ok-border);border-left-color:var(--ts-ok);background:rgba(16,185,129,0.07)}.tsn-linked-task{border-left:4px solid var(--ts-accent);background:var(--ts-accent-soft)}.tsn-linked-task.ok{border-left-color:var(--ts-ok);background:var(--ts-ok-soft)}.tsn-coord-mode-bar{border-left:3px solid var(--ts-accent)}.tsn-unified-role-editor{border-top:2px solid var(--ts-accent)}.tsn button.tsn-tool-toggle{min-height:28px;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:600;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}.tsn button.tsn-tool-toggle.on{border-color:var(--ts-ok-border);background:var(--ts-ok-soft);color:var(--ts-ok)}.tsn button.tsn-tool-toggle.warn{border-color:var(--ts-warn-border);background:var(--ts-warn-soft);color:var(--ts-warn)}.tsn .team-prompt-unified textarea{min-height:150px}@media(max-width:850px){.tsn-policy-quota-bar{grid-template-columns:1fr}}@media(max-width:750px){.tsn .detail-drawer{width:100vw}.tsn .team-editor-grid{grid-template-columns:1fr}.tsn .team-roster{flex-direction:row;overflow:auto}.tsn .team-member{min-width:180px}.tsn-quota-pills{grid-template-columns:repeat(2,1fr)}.tsn-preset-grid{grid-template-columns:1fr}}@media(max-width:640px){.tsn .tsn-role-matrix{grid-template-columns:1fr}}
      @media(max-width:1100px){.tsn .workspace,.tsn .editor-grid{grid-template-columns:1fr}.tsn .helper{position:static;max-height:none}}@media(max-width:750px){.tsn-page{padding:14px}.tsn .grid{grid-template-columns:1fr}.tsn .limits{grid-template-columns:repeat(2,minmax(100px,1fr))}}
    `;
    const clone = value => JSON.parse(JSON.stringify(value));
    const pretty = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    const identifier = prefix => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    async function call(action, input = {}) {
      const response = await fetch('/team-studio/api', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input }) });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
      return body.value;
    }
    function Icon({ size = 20 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true }, h('circle', { cx: 12, cy: 5, r: 2.5 }), h('circle', { cx: 5, cy: 18, r: 2.5 }), h('circle', { cx: 19, cy: 18, r: 2.5 }), h('path', { d: 'M10.8 7.3 6.2 15.7M13.2 7.3l4.6 8.4M7.5 18h9' }));
    }
    return { inject: ['slots', 'locale'], apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, 'ru', ru));
      ctx.effect(() => ctx.locale.register(NS, 'en', en));
      const t = ctx.locale.bind(NS);
      const PlanReview = createPlanReview({ React, h, t });
      const TaskBoard = createTaskBoard({ React, h, t, status: value => t(`status_${value}`), humanError: error => humanError(error) });
      const bounded = value => { const output = pretty(value) ?? ''; return output.length > 32000 ? `${output.slice(0, 32000)}\n\n${t('truncated')}` : output; };
      const useLocale = () => React.useSyncExternalStore(fn => ctx.locale.subscribe(fn), () => ctx.locale.getSnapshot());
      const status = value => t(`status_${value}`) === `status_${value}` ? value : t(`status_${value}`);
      function useStudioChanges(callback, enabled = true) {
        const latest = React.useRef(callback);
        latest.current = callback;
        React.useEffect(() => {
          if (!enabled || typeof window.EventSource !== 'function') return undefined;
          let live = true; let queued = false; let inFlight = false; let dirty = false;
          let source;
          const schedule = () => {
            if (!live) return;
            dirty = true;
            if (queued || inFlight) return;
            queued = true;
            Promise.resolve().then(async () => {
              queued = false;
              if (!live || !dirty) return;
              dirty = false; inFlight = true;
              try { await latest.current(); } catch { /* Manual Refresh remains available; no retry-notice loop. */ }
              finally { inFlight = false; if (live && dirty) schedule(); }
            });
          };
          try {
            source = new window.EventSource('/team-studio/events', { withCredentials: true });
            source.addEventListener('studio-change', schedule);
            source.onerror = () => { live = false; source.close(); };
          } catch { return undefined; }
          return () => { live = false; source.removeEventListener('studio-change', schedule); source.close(); };
        }, [enabled]);
      }
      function button(label, onClick, options = {}) { return h('button', { type: 'button', onClick, ...options }, label); }
      function field(label, value, onChange, options = {}) { return h('label', null, label, h('input', { value: value ?? '', onChange: event => onChange(options.type === 'number' ? Number(event.target.value) : event.target.value), ...options })); }
      function area(label, value, onChange, options = {}) { return h('label', null, label, h('textarea', { value: value ?? '', onChange: event => onChange(event.target.value), ...options })); }
      function choose(label, value, options, onChange, emptyLabel = t('select')) {
        const hasEmptyOption = options.some(option => option.value === '');
        return h('label', null, label, h('select', { value: value ?? '', onChange: event => onChange(event.target.value) }, !hasEmptyOption && h('option', { value: '' }, emptyLabel), ...options.map(option => h('option', { key: option.value, value: option.value }, option.label))));
      }
      function ListField({ label, values, onChange }) {
        const encoded = values.join(', ');
        const [draft, setDraft] = React.useState(encoded);
        React.useEffect(() => { setDraft(encoded); }, [encoded]);
        return field(label, draft, setDraft, { onBlur: () => onChange(draft.split(',').map(part => part.trim()).filter(Boolean)) });
      }
      function JsonField({ label, value, onChange, onError }) {
        const encoded = JSON.stringify(value ?? null, null, 2);
        const [draft, setDraft] = React.useState(encoded);
        React.useEffect(() => { setDraft(encoded); }, [encoded]);
        return area(label, draft, setDraft, { onBlur: () => { try { onChange(JSON.parse(draft)); } catch { onError(t('invalidJson')); } } });
      }
      function routes(data) { return (data.models ?? []).flatMap(provider => (provider.models ?? []).map(model => ({ provider: provider.id, model: model.id, label: `${provider.name ?? provider.id}: ${model.name ?? model.id}`, reasoning: model.reasoning }))); }
      function freshTeam(data) {
        const all = routes(data);
        const usable = all.filter(route => route.provider !== 'deepseek-account');
        const pool = usable.length ? usable : all;
        const lead = pool.find(route => route.provider === 'openai-codex') ?? pool[0] ?? { provider: '', model: '' };
        const worker = pool.find(route => route.provider === 'zai-coding-cn') ?? lead;
        const routeOnly = value => ({ provider: value.provider, model: value.model });
        return { name: '', coordinatorMode: 'orchestrator', coordinator: { name: 'lead', title: 'Тимлид-оркестратор', ...routeOnly(lead), prompt: 'Декомпозируй задачу, проверяй этапы и синтезируй итоговый результат.', tools: ['read', 'glob', 'grep'] }, roles: [{ name: 'analyst', title: 'Аналитик', ...routeOnly(worker), prompt: 'Изучи задачу и проект, составь план и список затронутых файлов.', tools: ['read', 'glob', 'grep'] }, { name: 'reviewer', title: 'Ревьюер', ...routeOnly(worker), prompt: 'Проверь полноту решения, тесты и соответствие критериям приёмки.', tools: ['read', 'glob', 'grep'] }], limits: { maxSteps: 60, timeoutSeconds: 600, maxMessages: 40, maxParallel: 3, maxAttempts: 2, maxTokens: 8192, maxTotalTokens: 250000 }, policy: { mode: 'analysis' } };
      }
      function freshWorkflow() {
        return { ...compileStagesToWorkflow({ name: '' }, BUILTIN_PIPELINES[0].stages), name: '' };
      }
      function compareTeamRevs(a, b) {
        const aSmoke = isSmokeFixture(a) ? 1 : 0;
        const bSmoke = isSmokeFixture(b) ? 1 : 0;
        if (aSmoke !== bSmoke) return aSmoke - bSmoke;
        return Number(b.revision ?? 0) - Number(a.revision ?? 0);
      }
      const PRESET_ORDER = ['preset:quick', 'preset:feature', 'preset:council'];
      function compareWorkflowRevs(a, b) {
        const aPreset = presetIdForDraftId(a?.draftId);
        const bPreset = presetIdForDraftId(b?.draftId);
        const aIdx = aPreset ? PRESET_ORDER.indexOf(aPreset) : 99;
        const bIdx = bPreset ? PRESET_ORDER.indexOf(bPreset) : 99;
        if (aIdx !== bIdx) return aIdx - bIdx;
        return Number(b?.revision ?? 0) - Number(a?.revision ?? 0);
      }
      function revisions(data, kind) {
        const list = (kind === 'team' ? data.teamRevisions : data.workflowRevisions) ?? [];
        if (kind === 'team') return [...list].sort(compareTeamRevs);
        return list.filter(record => record?.draftId !== 'builtin-self-test-flow').sort(compareWorkflowRevs);
      }
      function mapPipelineToWorkflowRevisionId(pipelineOrRevId, workflowRevs) {
        const pid = String(pipelineOrRevId ?? '').trim();
        if (!pid) return '';
        const list = workflowRevs ?? [];
        const exact = list.find(r => r.id === pid || r.draftId === pid);
        if (exact) return exact.id;
        const builtinDraft = builtinDraftIdForPreset(pid);
        if (builtinDraft) {
          const match = list.filter(r => r.draftId === builtinDraft).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
          if (match) return match.id;
        }
        return '';
      }
      function renderStageChain({ pipelineId, workflowRevisionId, workflowRevisions, teamObj, onCustomize }) {
        const selectedRev = workflowRevisionId ? (workflowRevisions ?? []).find(r => r.id === workflowRevisionId) : null;
        const preset = !selectedRev && pipelineId ? BUILTIN_PIPELINES.find(p => p.id === pipelineId) : null;
        const stages = selectedRev ? extractStagesFromWorkflow(selectedRev.workflow)
          : preset ? preset.stages
          : BUILTIN_PIPELINES[0].stages;
        if (!stages?.length) return null;
        const roleLabel = st => {
          if (!teamObj) return st.mode === 'parallel' && Array.isArray(st.roles) && st.roles.length > 1 ? st.roles.join(' + ') : (st.role || 'executor');
          if (st.mode === 'parallel' && Array.isArray(st.roles) && st.roles.length > 1) {
            return st.roles.map(r => resolveRoleForStage(r, teamObj, { preferWrite: !st.readOnly })).join(' + ');
          }
          return resolveRoleForStage(st.role, teamObj, { preferWrite: !st.readOnly });
        };
        return h('div', {
          className: 'row',
          'data-stage-chain': 'true',
          style: { gap: '6px', padding: '5px 8px', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)', fontSize: '11.5px', flexWrap: 'wrap' },
        },
          ...stages.flatMap((st, idx) => {
            const gateTag = st.gate === 'human' ? ' · ✋' : st.gate === 'lead' ? ' · 🛡' : '';
            const roTag = st.readOnly ? ' · RO' : '';
            const pill = h('span', {
              key: st.id || idx,
              className: `badge ${st.readOnly ? 'badge-info' : ''}`,
              title: st.prompt || st.title,
            }, `${idx + 1}. ${st.title} (${roleLabel(st)}${roTag}${gateTag})`);
            return idx > 0 ? [h('span', { key: `arr-${idx}`, className: 'muted' }, '→'), pill] : [pill];
          }),
          typeof onCustomize === 'function' && button(t('stagePreviewConfigure'), onCustomize, { className: 'tsn-pill-btn', style: { marginLeft: 'auto' } }));
      }
      function revisionOptions(data, kind) { return revisions(data, kind).map(record => ({ value: record.id, label: `${(kind === 'team' ? record.team : record.workflow).name} · ${t('publishedRevision')}${record.revision} · ${record.id}` })); }
      function shortRevisionOptions(data, kind) { return revisions(data, kind).map(record => ({ value: record.id, label: `${(kind === 'team' ? record.team : record.workflow).name} · v${record.revision}` })); }
      function DefinitionLifecycle({ data, record, kind }) {
        const [selectedId, setSelectedId] = React.useState('');
        const available = revisions(data, kind).filter(value => value.draftId === record.id).sort((a, b) => b.revision - a.revision);
        const published = available.find(value => value.id === selectedId) ?? available[0];
        const view = buildDefinitionView(record, published);
        return h('div', { className: 'stack', 'data-definition-kind': kind },
          h('span', { className: 'badge' }, `${t('draftRevision')}${view.draft?.revision ?? 0}`),
          available.length ? choose(t('publishedSnapshot'), published.id, available.map(value => ({ value: value.id, label: `${t('publishedRevision')}${value.revision} · ${value.id}` })), setSelectedId) : h('p', { className: 'small muted' }, t('noPublishedRevision')),
          view.published && h('div', { className: 'small muted' }, h('p', null, `${t('publishedRevision')}${view.published.revision} · ${view.published.id}`), h('code', null, view.published.hash || t('hashUnavailable')), h('details', null, h('summary', null, t('publishedSnapshot')), h('pre', null, bounded(published.team ?? published.workflow)))));
      }
      const DOCK_DRAFT_PREFIX = 'teamStudio.dockDraft.';
      const DRAFT_CTX_PREFIX = 'teamStudio.draftContext.';
      const storageGetJson = key => {
        try {
          const raw = window.localStorage.getItem(key);
          return raw ? JSON.parse(raw) : null;
        } catch { return null; }
      };
      const storageSetJson = (key, value) => {
        try {
          if (value === null || value === undefined) window.localStorage.removeItem(key);
          else window.localStorage.setItem(key, JSON.stringify(value));
        } catch {}
      };
      const readDockDraft = sid => storageGetJson(`${DOCK_DRAFT_PREFIX}${sid || '__default__'}`);
      const writeDockDraft = (sid, value) => storageSetJson(`${DOCK_DRAFT_PREFIX}${sid || '__default__'}`, value);
      const clearDockDraft = sid => storageSetJson(`${DOCK_DRAFT_PREFIX}${sid || '__default__'}`, null);
      const readDraftContext = draftId => (draftId ? storageGetJson(`${DRAFT_CTX_PREFIX}${draftId}`) : null);
      const writeDraftContext = (draftId, value) => { if (draftId) storageSetJson(`${DRAFT_CTX_PREFIX}${draftId}`, value); };
      const clearDraftContext = draftId => { if (draftId) storageSetJson(`${DRAFT_CTX_PREFIX}${draftId}`, null); };

      function freshItem(data) { return { title: '', description: '', criteria: '', cwd: data?.workspaces?.[0]?.path ?? '', teamRevisionId: revisionOptions(data, 'team')[0]?.value ?? null, pendingTeamDraftId: '', workflowRevisionId: '', context: { text: '', files: [] }, priority: 5 }; }
      function cleanItem(item) {
        const teamRevisionId = item.teamRevisionId || null;
        const gitCfg = item.git?.enabled
          ? {
              enabled: true,
              ...(String(item.git.repoRoot || item.cwd || '').trim() ? { repoRoot: String(item.git.repoRoot || item.cwd || '').trim() } : {}),
              ...(String(item.git.baseRef ?? '').trim() ? { baseRef: String(item.git.baseRef).trim() } : {}),
              ...(String(item.git.branch ?? '').trim() ? { branch: String(item.git.branch).trim() } : {}),
              ...(String(item.git.worktreeBaseDir ?? '').trim() ? { worktreeBaseDir: String(item.git.worktreeBaseDir).trim() } : {}),
              autoCommit: item.git.autoCommit !== false,
              cleanupOnDone: item.git.cleanupOnDone !== false,
            }
          : null;
        return {
          title: item.title,
          description: item.description,
          criteria: item.criteria,
          cwd: item.cwd,
          teamRevisionId,
          ...(!teamRevisionId && item.pendingTeamDraftId ? { pendingTeamDraftId: item.pendingTeamDraftId } : {}),
          ...(item.workflowRevisionId ? { workflowRevisionId: item.workflowRevisionId } : {}),
          ...(item.originSessionId ? { originSessionId: item.originSessionId } : {}),
          ...(gitCfg ? { git: gitCfg } : {}),
          context: item.context ?? { text: '', files: [] },
          priority: item.priority ?? 5,
        };
      }
      const ITEM_SERVICE_RE = /^\s*\[(?:self-test|помощник|e5 smoke)\]/i;
      function normalizeClientPath(raw) {
        const s = String(raw ?? '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
        return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s;
      }
      function collectWorkspaceChoices(workspaces = [], items = []) {
        const seen = new Set();
        const out = [];
        const add = (entry) => {
          const p = String(entry?.path ?? '').trim();
          const key = normalizeClientPath(p);
          if (!key || seen.has(key)) return;
          seen.add(key);
          const base = p.split(/[\\/]/).filter(Boolean).at(-1) || p;
          out.push({ id: String(entry.id ?? key), title: String(entry.title || base), path: p, source: entry.source || 'workspace' });
        };
        for (const ws of (workspaces ?? [])) add(ws);
        const recent = [...(items ?? [])]
          .filter(it => !ITEM_SERVICE_RE.test(it.title ?? '') && it.cwd)
          .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
        for (const it of recent) add({ id: `recent:${it.cwd}`, title: it.cwd.split(/[\\/]/).filter(Boolean).at(-1) || it.cwd, path: it.cwd, source: 'recent' });
        return out;
      }
      function prefillItemFrom(source, data) {
        const revs = data?.teamRevisions ?? [];
        const wfRevs = data?.workflowRevisions ?? [];
        let teamRevisionId = source?.teamRevisionId ?? '';
        if (teamRevisionId && !revs.some(r => r.id === teamRevisionId)) {
          const oldName = source?.teamName || '';
          const fallback = oldName ? revs.find(r => r.team?.name === oldName) : null;
          teamRevisionId = fallback?.id ?? (revisionOptions(data, 'team')[0]?.value ?? null);
        }
        if (!teamRevisionId && source?.teamRevisionId === undefined) {
          teamRevisionId = revisionOptions(data, 'team')[0]?.value ?? null;
        }
        const workflowRevisionId = source?.workflowRevisionId && wfRevs.some(r => r.id === source.workflowRevisionId)
          ? source.workflowRevisionId
          : '';
        return {
          title: String(source?.title ?? ''),
          description: String(source?.description ?? ''),
          criteria: String(source?.criteria ?? ''),
          cwd: String(source?.git?.repoRoot || source?.cwd || data?.workspaces?.[0]?.path || ''),
          teamRevisionId: teamRevisionId || null,
          pendingTeamDraftId: '',
          workflowRevisionId,
          ...(source?.git?.enabled ? { git: { ...clone(source.git), branch: '' } } : {}),
          context: clone(source?.context ?? { text: '', files: [] }),
          priority: Number.isSafeInteger(source?.priority) ? source.priority : 5,
        };
      }
      function WorkspacePickerField({ value = '', workspaces = [], items = [], directoryPickerKind = null, disabled = false, onChange, onReload }) {
        const [customMode, setCustomMode] = React.useState(false);
        const [picking, setPicking] = React.useState(false);
        const [browseData, setBrowseData] = React.useState(null);
        const [pickerErr, setPickerErr] = React.useState('');
        const choices = collectWorkspaceChoices(workspaces, items);
        const matched = value ? choices.find(c => normalizeClientPath(c.path) === normalizeClientPath(value)) : null;
        const selectValue = customMode ? '__custom__' : (matched ? matched.path : (value || ''));
        async function pickNative() {
          if (picking || disabled) return;
          setPicking(true); setPickerErr('');
          try {
            const res = await call('pick_directory', {});
            if (res?.picked) {
              setCustomMode(false);
              onChange(res.picked);
              await onReload?.();
            }
          } catch (err) { setPickerErr(humanError(err)); }
          finally { setPicking(false); }
        }
        async function loadBrowse(targetPath) {
          if (picking || disabled) return;
          setPicking(true); setPickerErr('');
          try {
            const listing = await call('browse_directory', targetPath ? { path: targetPath } : {});
            setBrowseData(listing);
          } catch (err) { setPickerErr(humanError(err)); }
          finally { setPicking(false); }
        }
        return h('div', { className: 'stack', style: { gap: '6px' } },
          h('label', null, t('workspaceSelectLabel'),
            h('div', { className: 'row', style: { flexWrap: 'nowrap' } },
              choices.length > 0 && h('select', {
                'data-workspace-select': 'true',
                disabled,
                value: selectValue,
                style: { flex: '1 1 auto', minWidth: 0 },
                onChange: event => {
                  const next = event.target.value;
                  if (next === '__custom__') { setCustomMode(true); return; }
                  setCustomMode(false);
                  onChange(next);
                },
              },
              h('option', { value: '' }, t('workspaceSelectPlaceholder')),
              ...choices.map(ws => h('option', { key: ws.path, value: ws.path }, `📁 ${ws.title}${ws.source === 'recent' ? ` (${t('workspaceRecentBadge')})` : ''} — ${ws.path}`)),
              value && !matched && !customMode && h('option', { key: '__current__', value }, `📁 ${value.split(/[\\/]/).filter(Boolean).at(-1) || value} — ${value}`),
              h('option', { value: '__custom__' }, t('workspaceCustomOption'))),
              directoryPickerKind === 'native' && button(picking ? t('workspaceBrowsing') : t('workspaceBrowseBtn'), pickNative, { disabled: disabled || picking, 'data-workspace-browse': 'true', style: { flexShrink: 0 } }),
              directoryPickerKind === 'browse' && button(t('workspaceBrowseBtn'), () => browseData ? setBrowseData(null) : loadBrowse(value || undefined), { disabled: disabled || picking, 'data-workspace-browse': 'true', style: { flexShrink: 0 } }),
              choices.length > 0 && matched && !customMode && button(t('workspaceManualToggle'), () => setCustomMode(true), { disabled, className: 'tsn-pill-btn', style: { flexShrink: 0 } }))),
          (choices.length === 0 || customMode || (value && !matched)) && h('input', {
            'data-workspace-path-input': 'true',
            disabled,
            value: value ?? '',
            placeholder: 'H:\\project\\repo',
            onChange: event => onChange(event.target.value),
          }),
          matched && !customMode && value && h('code', { className: 'small muted', style: { wordBreak: 'break-all' } }, value),
          browseData && h('div', { className: 'tsn-triage-card stack', style: { gap: '6px' } },
            h('div', { className: 'row between' },
              h('div', { className: 'row' }, ...(browseData.crumbs ?? []).map(c => button(c.name, () => loadBrowse(c.path), { key: c.path, className: 'tsn-pill-btn', disabled: picking }))),
              h('div', { className: 'row' },
                button(t('workspaceUseCurrentDir'), () => { onChange(browseData.path); setBrowseData(null); setCustomMode(false); }, { className: 'primary' }),
                button(t('close'), () => setBrowseData(null)))),
            h('div', { className: 'row', style: { maxHeight: '140px', overflow: 'auto' } },
              ...(browseData.entries ?? []).map(ent => button(`📁 ${ent.name}`, () => loadBrowse(ent.path), { key: ent.path, className: 'tsn-pill-btn', disabled: picking })))),
          pickerErr && h('p', { className: 'small error', style: { margin: 0 } }, pickerErr));
      }
      function buildFixRouteProps(runRecord, currentData, reloadFn, inspectFn) {
        if (!runRecord || !currentData) return {};
        const rawRoutes = routes(currentData).filter(r => r.provider && r.model && r.provider !== 'deepseek-account');
        if (!rawRoutes.length) return {};
        const coord = runRecord.snapshot?.team?.coordinator;
        const sorted = [...rawRoutes].sort((a, b) => {
          const aCoord = coord && a.provider === coord.provider && a.model === coord.model ? 0 : 1;
          const bCoord = coord && b.provider === coord.provider && b.model === coord.model ? 0 : 1;
          return aCoord - bCoord;
        });
        const fixRouteChoices = sorted.map(r => ({ value: JSON.stringify([r.provider, r.model]), label: r.label }));
        const onFixRouteAndRetry = async routeJson => {
          const [provider, model] = JSON.parse(routeJson);
          const item = (currentData.items ?? []).find(it => it.id === runRecord.itemId);
          if (!item) throw new Error('Task item not found');
          const teamRevId = item.teamRevisionId ?? runRecord.snapshot?.item?.teamRevisionId;
          const teamRev = (currentData.teamRevisions ?? []).find(r => r.id === teamRevId);
          const draft = teamRev?.draftId ? (currentData.teams ?? []).find(d => d.id === teamRev.draftId) : null;
          const baseTeam = clone(draft?.team ?? teamRev?.team ?? runRecord.snapshot?.team);
          const replaceMember = m => {
            const next = { ...m, provider, model };
            delete next.reasoningEffort;
            return next;
          };
          const hasAccountRoute = [baseTeam.coordinator, ...(baseTeam.roles ?? [])].some(m => m?.provider === 'deepseek-account');
          const shouldReplace = m => hasAccountRoute ? m?.provider === 'deepseek-account' : true;
          if (shouldReplace(baseTeam.coordinator)) baseTeam.coordinator = replaceMember(baseTeam.coordinator);
          baseTeam.roles = (baseTeam.roles ?? []).map(r => shouldReplace(r) ? replaceMember(r) : r);
          const savedDraft = await call('save_draft', { ...(draft?.id ? { id: draft.id, expectedRevision: draft.revision } : { expectedRevision: 0 }), team: baseTeam });
          const published = await call('publish', { id: savedDraft.id, expectedRevision: savedDraft.revision });
          const updatedItem = await call('save_item', { id: item.id, expectedRevision: item.revision, item: cleanItem({ ...item, teamRevisionId: published.id }) });
          const started = await call('start_item', { id: updatedItem.id, expectedRevision: updatedItem.revision, idempotencyKey: identifier('fix-transport') });
          await reloadFn();
          await inspectFn((started.run ?? started).id);
        };
        return { fixRouteChoices, onFixRouteAndRetry };
      }
      const TeamEditor = createTeamEditor({ React, h, t, call, helpers: { routes, clone, field, area, choose, button } });
      const DetailDrawer = createDetailDrawer({ React, h, t });
      let injectedBoard = null;
      let injectedLayout = null;
      let injectedUiWorkspace = null;
      const boardSubs = new Set();
      if (typeof ctx.inject === 'function') {
        ctx.inject(['taskBoard'], inner => {
          injectedBoard = inner.get?.('taskBoard') ?? inner.taskBoard ?? null;
          for (const fn of boardSubs) fn();
          inner.effect?.(() => () => { injectedBoard = null; for (const fn of boardSubs) fn(); });
        });
        ctx.inject(['layout'], inner => {
          injectedLayout = inner.get?.('layout') ?? inner.layout ?? null;
          inner.effect?.(() => () => { injectedLayout = null; });
        });
        ctx.inject(['uiWorkspace'], inner => {
          injectedUiWorkspace = inner.get?.('uiWorkspace') ?? inner.uiWorkspace ?? null;
          inner.effect?.(() => () => { injectedUiWorkspace = null; });
        });
      }
      const getBoardService = () => { try { return injectedBoard ?? ctx.get?.('taskBoard') ?? null; } catch { return null; } };
      const getLayout = () => { try { return injectedLayout ?? ctx.get?.('layout') ?? null; } catch { return null; } };
      const getUiWorkspace = () => { try { return injectedUiWorkspace ?? ctx.get?.('uiWorkspace') ?? null; } catch { return null; } };
      const useHasExternalBoard = () => React.useSyncExternalStore(fn => { boardSubs.add(fn); return () => boardSubs.delete(fn); }, () => Boolean(getBoardService()?.dispatch || getBoardService()?.snapshot));
      const openSession = sessionId => {
        if (!sessionId) return;
        try { getLayout()?.selectPanel?.(null); } catch {}
        try { getUiWorkspace()?.openSession?.(sessionId); } catch {}
      };
      const openStudio = () => { try { getLayout()?.selectPanel?.('team-studio'); } catch {} };
      const openStudioBoard = () => {
        try { window.dispatchEvent(new CustomEvent('team-studio:open-tab', { detail: { tab: 'board' } })); } catch {}
        openStudio();
      };
      const openBoardPanel = () => { try { getLayout()?.selectPanel?.('task-board'); } catch {} };
      const PipelineEditor = createPipelineEditor({ React, h, t, call, helpers: { field, area, choose, button } });
      const BoardSeats = createBoardSeats({ React, h, t, call, getBoardService, openSession, openStudio });
      function FlowEditor({ data, record, setRecord, dirty, setDirty, busy, work, reload, onError }) {
        const flow = record.workflow;
        const [selected, setSelected] = React.useState(flow.nodes[0]?.id ?? '');
        const [addType, setAddType] = React.useState('role'); const [from, setFrom] = React.useState(''); const [to, setTo] = React.useState(''); const [when, setWhen] = React.useState('always');
        const dragging = React.useRef(null);
        React.useEffect(() => { if (!flow.nodes.some(node => node.id === selected)) setSelected(flow.nodes[0]?.id ?? ''); }, [flow.nodes, selected]);
        const update = next => { setRecord({ ...record, workflow: next }); setDirty(true); };
        const patch = changes => update({ ...flow, ...changes });
        const active = flow.nodes.find(node => node.id === selected);
        const changeNode = changes => patch({ nodes: flow.nodes.map(node => node.id === selected ? { ...node, ...changes } : node) });
        const config = changes => changeNode({ config: { ...active.config, ...changes } });
        function add() {
          let index = flow.nodes.length + 1; while (flow.nodes.some(node => node.id === `node-${index}`)) index++;
          const configs = { start: {}, role: { role: 'analyst', prompt: t('task'), maxAttempts: 1 }, team: { prompt: t('task') }, artifact: { artifactType: 'report', title: t('node_artifact'), content: '' }, condition: { sourceNodeId: flow.nodes.find(node => node.type === 'role')?.id ?? flow.nodes[0]?.id ?? '', field: 'output', operator: 'truthy' }, parallel: {}, join: {}, approval: { prompt: t('gate') }, subflow: { workflowRevisionId: revisionOptions(data, 'workflow')[0]?.value ?? '' }, end: {} };
          const node = { id: `node-${index}`, type: addType, label: t(`node_${addType}`), x: 40 + (flow.nodes.length % 5) * 250, y: 60 + Math.floor(flow.nodes.length / 5) * 150, config: configs[addType] };
          patch({ nodes: [...flow.nodes, node] }); setSelected(node.id);
        }
        function dragMove(event, node) {
          const drag = dragging.current; if (!drag || drag.id !== node.id) return;
          const x = Math.max(0, Math.min(1400, Math.round(drag.x + event.clientX - drag.clientX))); const y = Math.max(0, Math.min(800, Math.round(drag.y + event.clientY - drag.clientY)));
          patch({ nodes: flow.nodes.map(item => item.id === node.id ? { ...item, x, y } : item) });
        }
        function inspector() {
          if (!active) return h('p', { className: 'muted' }, t('nodeHelp'));
          const nodeChoices = flow.nodes.filter(node => node.id !== selected).map(node => ({ value: node.id, label: node.label || node.id }));
          const roleChoices = [...new Set(['lead', ...(data.teams ?? []).flatMap(record => record.team.roles.map(role => role.name)), ...(data.teamRevisions ?? []).flatMap(record => record.team.roles.map(role => role.name))])].map(role => ({ value: role, label: role }));
          return h('section', { className: 'card' }, h('h3', null, t('config')), h('p', { className: 'small muted' }, `${active.id} · ${t(`node_${active.type}`)}`), field(t('label'), active.label, label => changeNode({ label })),
            h('div', { className: 'row' }, field(t('x'), active.x, x => changeNode({ x }), { type: 'number', min: 0, max: 1400 }), field(t('y'), active.y, y => changeNode({ y }), { type: 'number', min: 0, max: 800 })),
            active.type === 'role' && h(React.Fragment, null, choose(t('role'), active.config.role, roleChoices, role => config({ role })), area(t('prompt'), active.config.prompt, prompt => config({ prompt })), field(t('maxAttempts'), active.config.maxAttempts ?? 1, maxAttempts => config({ maxAttempts }), { type: 'number', min: 1, max: 5 }), h('label', { className: 'check' }, h('input', { type: 'checkbox', checked: !!active.config.readOnly, onChange: event => config({ readOnly: event.target.checked }) }), t('readOnlyStage')), h(ListField, { label: t('requiredArtifacts'), values: active.config.requiredArtifacts ?? [], onChange: requiredArtifacts => config({ requiredArtifacts }) })),
            active.type === 'team' && h(React.Fragment, null, choose(t('teamVersion'), active.config.teamRevisionId ?? '', revisionOptions(data, 'team'), teamRevisionId => { const next = { ...active.config }; if (teamRevisionId) next.teamRevisionId = teamRevisionId; else delete next.teamRevisionId; changeNode({ config: next }); }, t('currentTeam')), area(t('prompt'), active.config.prompt, prompt => config({ prompt }))),
            active.type === 'artifact' && h(React.Fragment, null, choose(t('artifactType'), active.config.artifactType, ['spec', 'design', 'tasks', 'report', 'result'].map(value => ({ value, label: value })), artifactType => config({ artifactType })), field(t('name'), active.config.title, title => config({ title })), area(t('content'), active.config.content ?? '', content => config({ content })), h('label', { className: 'check' }, h('input', { type: 'checkbox', checked: !!active.config.openspec, onChange: event => config({ openspec: event.target.checked }) }), t('openspec'))),
            active.type === 'condition' && h(React.Fragment, null, choose(t('sourceNode'), active.config.sourceNodeId, nodeChoices, sourceNodeId => config({ sourceNodeId })), choose(t('conditionField'), active.config.field ?? 'output', ['output', 'pass', 'approved', 'status', 'result', 'output.pass', 'output.approved', 'output.status', 'output.result'].map(value => ({ value, label: value })), field => config({ field })), choose(t('operator'), active.config.operator, ['equals', 'contains', 'truthy'].map(value => ({ value, label: value })), operator => config({ operator })), active.config.operator !== 'truthy' && h(JsonField, { label: t('value'), value: active.config.value, onChange: value => config({ value }), onError })),
            active.type === 'approval' && area(t('prompt'), active.config.prompt, prompt => config({ prompt })),
            active.type === 'subflow' && choose(t('flowVersion'), active.config.workflowRevisionId, revisionOptions(data, 'workflow').filter(item => !record.id || !item.value.startsWith(`${record.id}-r`)), workflowRevisionId => config({ workflowRevisionId })),
            active.type === 'end' && h(React.Fragment, null, choose(t('status'), active.config.verdict ?? 'succeeded', ['succeeded', 'failed'].map(value => ({ value, label: status(value) })), verdict => { if (verdict) config({ verdict }); }), area(t('message'), active.config.message ?? '', message => config({ message }))),
            button(t('remove'), () => patch({ nodes: flow.nodes.filter(node => node.id !== active.id), edges: flow.edges.filter(edge => edge.source !== active.id && edge.target !== active.id) }), { disabled: busy, className: 'danger' }));
        }
        return h('div', { className: 'stack' }, h('section', { className: 'card' }, field(t('name'), flow.name, name => patch({ name })), area(t('description'), flow.description ?? '', description => patch({ description })), h(DefinitionLifecycle, { data, record, kind: 'workflow' }), dirty && h('p', { className: 'small muted' }, t('unsaved'))),
          h('div', { className: 'editor-grid' }, h('section', { className: 'card stack' }, h('p', { className: 'small muted' }, t('flowHelp')), h('div', { className: 'row' }, choose(t('nodeType'), addType, TYPES.map(type => ({ value: type, label: t(`node_${type}`) })), value => { if (value) setAddType(value); }), button(t('addNode'), add, { disabled: busy || flow.nodes.length >= 64 })),
            h('div', { className: 'canvas-scroll' }, h('div', { className: 'canvas', 'aria-label': t('workflows') },
              h('svg', { width: 1600, height: 900, 'aria-hidden': true }, h('defs', null, h('marker', { id: 'tsn-arrow', markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto' }, h('path', { d: 'M0 0 L8 4 L0 8', fill: 'var(--dsw-alias-label-secondary)' }))),
                ...flow.edges.map(edge => { const a = flow.nodes.find(node => node.id === edge.source); const b = flow.nodes.find(node => node.id === edge.target); if (!a || !b) return null; const x1 = a.x + 180, y1 = a.y + 36, x2 = b.x, y2 = b.y + 36; return h('g', { key: edge.id }, h('path', { d: `M${x1},${y1} C${x1 + 55},${y1} ${x2 - 55},${y2} ${x2},${y2}`, fill: 'none', stroke: 'var(--dsw-alias-label-secondary)', strokeWidth: 1.5, markerEnd: 'url(#tsn-arrow)' }), h('text', { x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 8, fill: 'var(--dsw-alias-label-secondary)', fontSize: 11 }, t(edge.when ?? 'always'))); })),
              ...flow.nodes.map(node => h('div', { key: node.id, className: `flow-node${selected === node.id ? ' active' : ''}`, style: { left: node.x, top: node.y } },
                h('button', { type: 'button', className: 'node-head', 'aria-label': `${t('moveNode')}: ${node.label || node.id}`, onClick: () => setSelected(node.id), onPointerDown: event => { setSelected(node.id); dragging.current = { id: node.id, x: node.x, y: node.y, clientX: event.clientX, clientY: event.clientY }; event.currentTarget.setPointerCapture(event.pointerId); }, onPointerMove: event => dragMove(event, node), onPointerUp: () => { dragging.current = null; }, onPointerCancel: () => { dragging.current = null; }, onKeyDown: event => { const changes = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] }[event.key]; if (!changes) return; event.preventDefault(); patch({ nodes: flow.nodes.map(item => item.id === node.id ? { ...item, x: Math.max(0, Math.min(1400, item.x + changes[0])), y: Math.max(0, Math.min(800, item.y + changes[1])) } : item) }); } }, node.label || t(`node_${node.type}`)), h('div', { className: 'node-meta' }, `${node.id} · ${t(`node_${node.type}`)}`))))),
            h('h3', null, t('edges')), h('div', { className: 'row' }, choose(t('from'), from, flow.nodes.map(node => ({ value: node.id, label: node.label || node.id })), setFrom), choose(t('to'), to, flow.nodes.map(node => ({ value: node.id, label: node.label || node.id })), setTo), choose(t('when'), when, ['always', 'pass', 'fail'].map(value => ({ value, label: t(value) })), value => { if (value) setWhen(value); }), button(t('connect'), () => { if (!from || !to || from === to) return; patch({ edges: [...flow.edges, { id: identifier('edge'), source: from, target: to, when }] }); }, { disabled: busy || !from || !to || from === to || flow.edges.length >= 256 })),
            ...flow.edges.map(edge => h('div', { className: 'edge-row', key: edge.id }, h('span', null, `${edge.source} → ${edge.target} · ${t(edge.when ?? 'always')}`), button(t('remove'), () => patch({ edges: flow.edges.filter(item => item.id !== edge.id) }), { disabled: busy })))), inspector()),
          h('div', { className: 'row' }, button(t('validate'), () => work(async () => { await call('validate_workflow', { workflow: flow }); return t('valid'); }), { disabled: busy }), button(t('save'), () => work(async () => { const saved = await call('save_workflow', { ...(record.id ? { id: record.id } : {}), expectedRevision: record.revision ?? 0, workflow: flow }); setRecord(saved); setDirty(false); await reload(); return t('saved'); }), { disabled: busy, className: 'primary' }), button(t('publish'), () => work(async () => { await call('publish_workflow', { id: record.id, expectedRevision: record.revision }); await reload(); return t('published'); }), { disabled: busy || dirty || !record.id })));
      }
      function humanError(error) {
        const message = String(error?.message ?? error ?? '');
        if (message.includes('STALE_REVISION')) return t('moveConflict');
        if (/STALE_APPROVAL|PLAN_REVIEW|PLAN_HASH|PLAN_REVISION|NEEDS_NEW_REVIEW/.test(message)) return t('planChanged');
        if (message.includes('NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED')) return t('totalTokenMissing');
        if (message.includes('STORE_RECOVERY_REQUIRED')) return t('storageRecoveryHelp');
        if (message.includes('Choose an absolute project directory')) return t('absoluteProjectRequired');
        const code = message.split(':')[0]; const translated = t(`action_${code}`);
        return translated !== `action_${code}` ? translated : message;
      }
      function StorageUnavailable({ value, onRefresh }) {
        return h('section', { className: 'card stack', role: 'alert', 'data-storage-unavailable': true },
          h('h2', null, t('storageUnavailable')), h('p', null, t('storageRecoveryHelp')),
          h('details', null, h('summary', null, t('technicalDetails')), h('pre', null, bounded(value?.storageSafety ?? value?.reason ?? 'STORE_RECOVERY_REQUIRED'))),
          button(t('refresh'), onRefresh));
      }
      function ItemEditor({ data, record, setRecord, busy, work, reload, onClose, onSaved, onOpenDraft, error }) {
        const item = record.item;
        const close = onClose;
        const patch = values => setRecord({ ...record, item: { ...item, ...values } });
        const [triage, setTriage] = React.useState(null);
        const [triaging, setTriaging] = React.useState(false);
        const [creatingDraft, setCreatingDraft] = React.useState(false);
        const [triageError, setTriageError] = React.useState('');
        const [initialCol, setInitialCol] = React.useState('');
        const [itemGitInfo, setItemGitInfo] = React.useState(null);
        React.useEffect(() => {
          if (!item.git?.enabled) return undefined;
          const targetDir = String(item.git.repoRoot || item.cwd || '').trim();
          if (!targetDir) { setItemGitInfo(null); return undefined; }
          let cancelled = false;
          call('git_inspect', { cwd: targetDir })
            .then(info => {
              if (cancelled) return;
              setItemGitInfo(info ?? null);
            })
            .catch(() => { if (!cancelled) setItemGitInfo(null); });
          return () => { cancelled = true; };
        }, [Boolean(item.git?.enabled), item.git?.repoRoot, item.cwd]);
        const pickedTeamRev = (data.teamRevisions ?? []).find(r => r.id === item.teamRevisionId);
        const pickedKanbanCols = pickedTeamRev?.team?.kanbanColumns ?? [];
        const effectiveInitialCol = pickedKanbanCols.some(c => `col:${c.id}` === initialCol) ? initialCol : '';
        const signature = buildTriageSignature({ title: item.title, task: item.description, criteria: item.criteria, cwd: item.cwd });
        const activeTriage = triage && triage.signature === signature ? triage : null;
        const hasRealTeams = (data.teamRevisions ?? []).some(r => !isSmokeFixture(r));
        const prefillSources = !record.id
          ? [...(data.items ?? [])].filter(it => !ITEM_SERVICE_RE.test(it.title ?? '')).sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
          : [];
        async function runItemTriage() {
          const text = String(item.description || item.title || '').trim();
          if (!text || triaging || busy) return;
          setTriaging(true); setTriageError('');
          try {
            const res = await call('triage_task', { title: item.title ?? '', task: text, criteria: item.criteria ?? '', cwd: item.cwd ?? '' });
            const nextCriteria = !String(item.criteria ?? '').trim() && res.suggestedCriteria ? res.suggestedCriteria : item.criteria;
            const nextTeam = res.recommendedTeamId || item.teamRevisionId;
            const nextFlow = !item.workflowRevisionId
              ? (res.recommendedWorkflowRevisionId || mapPipelineToWorkflowRevisionId(res.recommendedPipelineId, data.workflowRevisions) || '')
              : item.workflowRevisionId;
            if ((!String(item.criteria ?? '').trim() && res.suggestedCriteria) || res.recommendedTeamId || (!item.workflowRevisionId && nextFlow)) {
              setRecord({ ...record, item: { ...item, criteria: nextCriteria, teamRevisionId: nextTeam, ...(nextFlow ? { workflowRevisionId: nextFlow } : {}) } });
            }
            const nextSig = buildTriageSignature({ title: item.title, task: item.description, criteria: nextCriteria, cwd: item.cwd });
            setTriage({ ...res, signature: nextSig });
          } catch (reason) {
            setTriageError(humanError(reason));
          } finally {
            setTriaging(false);
          }
        }
        async function createItemDraft() {
          if (!activeTriage?.proposedTeam || creatingDraft || busy) return;
          setCreatingDraft(true); setTriageError('');
          try {
            const chosenDefaultPipeline = item.workflowRevisionId || activeTriage?.recommendedWorkflowRevisionId || activeTriage?.recommendedPipelineId || '';
            const proposedTeamPayload = chosenDefaultPipeline
              ? { ...activeTriage.proposedTeam, defaultPipelineId: chosenDefaultPipeline }
              : activeTriage.proposedTeam;
            const draft = await call('triage_create_draft', { team: proposedTeamPayload });
            let savedItemId = record.id ?? null;
            if (draft?.id) {
              const titleText = String(item.title ?? '').trim() || String(item.description ?? '').trim().split(/\r?\n/)[0].slice(0, 160) || 'Задача';
              const descText = String(item.description || titleText).trim();
              const effectiveCriteria = String(item.criteria ?? '').trim() || activeTriage?.suggestedCriteria || 'Проверить полноту решения и соответствие постановке задачи.';
              if (String(item.cwd ?? '').trim() && descText) {
                const savedItem = await call('save_item', {
                  ...(record.id ? { id: record.id, expectedRevision: record.revision } : { expectedRevision: 0 }),
                  item: cleanItem({
                    ...item,
                    title: titleText,
                    description: descText,
                    criteria: effectiveCriteria,
                    teamRevisionId: null,
                    pendingTeamDraftId: draft.id,
                  }),
                });
                savedItemId = savedItem?.id ?? savedItemId;
              }
              writeDraftContext(draft.id, {
                draftId: draft.id,
                sessionId: item.originSessionId ?? '',
                itemId: savedItemId,
                cardId: null,
                title: titleText,
                description: descText,
                criteria: effectiveCriteria,
                cwd: String(item.cwd ?? '').trim(),
                savedAt: Date.now(),
              });
              try { window.localStorage.setItem('teamStudio.focusDraftId', draft.id); } catch {}
              try { window.dispatchEvent(new CustomEvent('team-studio:focus-draft', { detail: { draftId: draft.id } })); } catch {}
            }
            await reload();
            onOpenDraft?.(draft);
          } catch (reason) {
            setTriageError(humanError(reason));
          } finally {
            setCreatingDraft(false);
          }
        }
        return h('section', { className: 'card stack' }, h('div', { className: 'row between' }, h('h2', null, t('task')), button(t('close'), close)), record.id && h('p', { className: 'small muted' }, t('editResetsStatus')),
          record.sourceTitle && h('div', { className: 'tsn-triage-card ok small', 'data-item-prefilled-banner': 'true' }, `${t('prefilledBanner')} «${record.sourceTitle}»`),
          !record.id && prefillSources.length > 0 && h('label', null, t('prefillFromExisting'),
            h('select', {
              'data-item-prefill-select': 'true',
              disabled: busy,
              value: '',
              onChange: event => {
                const picked = prefillSources.find(it => it.id === event.target.value);
                if (!picked) return;
                setRecord({ ...record, sourceTitle: picked.title, item: prefillItemFrom(picked, data) });
              },
            },
            h('option', { value: '' }, t('prefillChoosePlaceholder')),
            ...prefillSources.map(it => h('option', { key: it.id, value: it.id }, `📋 ${it.title} · ${status(it.status)}`)))),
          field(t('name'), item.title, title => patch({ title })), area(t('description'), item.description, description => patch({ description })), area(t('criteria'), item.criteria, criteria => patch({ criteria })),
          h(WorkspacePickerField, { value: item.cwd ?? '', workspaces: data.workspaces ?? [], items: data.items ?? [], directoryPickerKind: data.directoryPickerKind ?? null, disabled: busy, onChange: cwd => patch({ cwd, ...(item.git?.enabled ? { git: { ...item.git, repoRoot: cwd } } : {}) }), onReload: reload }),
          h('div', { className: `tsn-triage-card${item.git?.enabled ? ' ok' : ''}`, 'data-item-git-config': 'true' },
            h('div', { className: 'row between' },
              h('label', { className: 'check', style: { margin: 0, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
                h('input', {
                  type: 'checkbox',
                  'data-item-git-enable': 'true',
                  checked: Boolean(item.git?.enabled),
                  onChange: e => {
                    const enabled = Boolean(e.target.checked);
                    patch({
                      git: enabled
                        ? {
                            enabled: true,
                            repoRoot: item.git?.repoRoot || item.cwd || '',
                            baseRef: item.git?.baseRef || itemGitInfo?.defaultBaseRef || '',
                            branch: item.git?.branch || '',
                            autoCommit: item.git?.autoCommit !== false,
                            cleanupOnDone: item.git?.cleanupOnDone !== false,
                          }
                        : undefined,
                    });
                  },
                }),
                `🌿 ${t('bsGitEnable')}`),
              item.git?.enabled && itemGitInfo?.isGitRepo && h('span', { className: 'badge badge-ok' }, `✓ Git · ${itemGitInfo.currentBranch || itemGitInfo.defaultBaseRef || 'HEAD'}`),
              item.git?.enabled && itemGitInfo && !itemGitInfo.isGitRepo && h('span', { className: 'badge badge-warn' }, `⚠ ${t('bsGitNotRepo')}`)),
            item.git?.enabled && h('div', { className: 'stack', style: { gap: '8px', marginTop: '6px' } },
              h('div', { className: 'row' },
                h('div', { style: { flex: '1 1 180px' } },
                  Array.isArray(itemGitInfo?.branches) && itemGitInfo.branches.length > 0
                    ? choose(t('bsGitBaseRef'), item.git?.baseRef || itemGitInfo.defaultBaseRef || itemGitInfo.branches[0] || '', itemGitInfo.branches.map(br => ({ value: br, label: br })), baseRef => patch({ git: { ...item.git, baseRef } }))
                    : field(t('bsGitBaseRef'), item.git?.baseRef ?? '', baseRef => patch({ git: { ...item.git, baseRef } }), { placeholder: 'main' })),
                h('div', { style: { flex: '1 1 200px' } },
                  field(t('bsGitBranch'), item.git?.branch ?? '', branch => patch({ git: { ...item.git, branch } }), { placeholder: t('bsGitBranchAuto') }))),
              h('div', { className: 'row' },
                h('label', { className: 'check', style: { margin: 0 } },
                  h('input', { type: 'checkbox', checked: item.git?.autoCommit !== false, onChange: e => patch({ git: { ...item.git, autoCommit: Boolean(e.target.checked) } }) }),
                  t('bsGitAutoCommit')),
                h('label', { className: 'check', style: { margin: 0 } },
                  h('input', { type: 'checkbox', checked: item.git?.cleanupOnDone !== false, onChange: e => patch({ git: { ...item.git, cleanupOnDone: Boolean(e.target.checked) } }) }),
                  t('bsGitCleanupDone'))))),
          h('div', { className: `tsn-triage-card${activeTriage ? (activeTriage.verdict === 'match' ? ' ok' : ' warn') : ''}`, 'data-item-triage-helper': 'true' },
            h('div', { className: 'row between' },
              h('div', { className: 'row' },
                h('span', { className: 'badge badge-info' }, activeTriage ? (activeTriage.source === 'ai' ? t('triageAiBadge') : t('triageAutoBadge')) : t('triageHelperBadge')),
                activeTriage && h('span', { className: `badge ${activeTriage.verdict === 'match' ? 'badge-ok' : 'badge-warn'}` }, activeTriage.verdict === 'match' ? t('triageMatchOk') : t('triageNeedCreate'))),
              button(triaging ? t('dockTriaging') : activeTriage ? t('triageReevaluate') : t('triageFindBtn'), runItemTriage, { disabled: busy || triaging || !String(item.description || item.title || '').trim(), className: activeTriage ? 'tsn-pill-btn' : 'primary' })),
            h('div', { className: 'small muted' }, activeTriage ? activeTriage.summary : (String(item.description || item.title || '').trim() ? t('triageHelperIdleHint') : t('triageHelperEmptyHint'))),
            activeTriage?.missingCapabilities?.length > 0 && h('div', { className: 'small muted' }, activeTriage.missingCapabilities.join(' · ')),
            triageError && h('div', { className: 'small error' }, triageError),
            activeTriage?.proposedTeam && h('div', { className: 'row' },
              button(creatingDraft ? t('dockCreatingDraft') : t('dockCreateDraftBtn'), createItemDraft, { disabled: busy || creatingDraft, className: (activeTriage.verdict === 'create_team' || !hasRealTeams) ? 'primary' : 'tsn-pill-btn' }))),
          choose(t('teamVersion'), item.teamRevisionId ?? '', revisionOptions(data, 'team'), teamRevisionId => {
            const picked = (data.teamRevisions ?? []).find(r => r.id === teamRevisionId)?.team;
            const mapped = !item.workflowRevisionId && picked?.defaultPipelineId ? mapPipelineToWorkflowRevisionId(picked.defaultPipelineId, data.workflowRevisions) : '';
            setInitialCol('');
            patch({ teamRevisionId: teamRevisionId || null, pendingTeamDraftId: '', ...(mapped ? { workflowRevisionId: mapped } : {}) });
          }, t('noTeamUnassigned')),
          pickedKanbanCols.length > 0 && h('div', { className: 'tsn-triage-card ok small', 'data-item-kanban-preview': 'true' },
            `${t('kanbanItemPreview')} ${pickedKanbanCols.map(c => `${c.title} (${c.role})`).join(' → ')}`),
          !record.id && pickedKanbanCols.length > 0 && h('label', null, t('initialColumnLabel'),
            h('select', { 'data-item-initial-column': 'true', disabled: busy, value: effectiveInitialCol, onChange: event => setInitialCol(event.target.value) },
              h('option', { value: '' }, t('initialColumnBacklog')),
              ...pickedKanbanCols.map(c => h('option', { key: c.id, value: `col:${c.id}` }, `${c.title} (${c.role})${c.autoStart !== false ? ' ▶' : ''}`)))),
          pickedKanbanCols.length === 0 && choose(t('flowVersion'), item.workflowRevisionId ?? '', revisionOptions(data, 'workflow'), workflowRevisionId => patch({ workflowRevisionId }), t('noWorkflow')),
          pickedKanbanCols.length === 0 && renderStageChain({ pipelineId: pickedTeamRev?.team?.defaultPipelineId || 'preset:quick', workflowRevisionId: item.workflowRevisionId || mapPipelineToWorkflowRevisionId(pickedTeamRev?.team?.defaultPipelineId, data.workflowRevisions), workflowRevisions: data.workflowRevisions, teamObj: pickedTeamRev?.team }),
          field(t('priority'), item.priority ?? 5, priority => patch({ priority }), { type: 'number', min: 0, max: 9 }), area(t('context'), item.context?.text ?? '', text => patch({ context: { ...item.context, text } })), area(t('files'), (item.context?.files ?? []).join('\n'), value => patch({ context: { ...item.context, files: value.split('\n').map(item => item.trim()).filter(Boolean) } })), h('p', { className: 'small muted' }, t('readManifest')),
          error && h('p', { className: 'error', role: 'alert' }, error),
          button(t('saveItem'), () => work(async () => {
            const saved = await call('save_item', { ...(record.id ? { id: record.id } : {}), expectedRevision: record.revision ?? 0, item: cleanItem(item) });
            if (!record.id && effectiveInitialCol && saved?.id) {
              await call('move_item', { id: saved.id, expectedRevision: saved.revision, status: effectiveInitialCol });
            }
            await reload(); (onSaved ?? onClose)(); return t('saved');
          }), { disabled: busy, className: 'primary' }));
      }
      function RunViewer({ record, artifacts, messages, executions, pendingCommands, actions, busy, work, refresh, onClose, fixRouteChoices, onFixRouteAndRetry, onOpenSession, onCloneItem = null, onMoveItem = null, onStopAndBacklog = null, item = null, itemActions = null, waitingChat = null, onRunUpdated = null }) {
        const [decision, setDecision] = React.useState(''); const [reconciled, setReconciled] = React.useState(false); const [reconciliationEvidence, setReconciliationEvidence] = React.useState(''); const [reconciliationMode, setReconciliationMode] = React.useState('retry'); const [message, setMessage] = React.useState(''); const [target, setTarget] = React.useState('lead'); const [kind, setKind] = React.useState('question'); const [selectedArtifact, setSelectedArtifact] = React.useState(null);
        const [showRework, setShowRework] = React.useState(false); const [reworkNotes, setReworkNotes] = React.useState(''); const [reworkTarget, setReworkTarget] = React.useState('');
        const run = record;
        const serverActions = actions;
        const [detailsTab, setDetailsTab] = React.useState('overview');
        const detailsId = React.useId();
        const [selectedFixRoute, setSelectedFixRoute] = React.useState('');
        const tree = buildStageTaskTree(run, executions);
        const gateRows = [];
        const isOpenableSid = id => { const s = String(id ?? '').trim(); return Boolean(s && !s.startsWith('team-studio-next-') && !s.startsWith('team-studio-')); };
        const sessionMap = new Map();
        for (const s of (run.executionSessions ?? [])) {
          if (isOpenableSid(s?.sessionId) && !sessionMap.has(s.sessionId)) {
            sessionMap.set(s.sessionId, { sessionId: s.sessionId, label: s.role || s.member || 'chat' });
          }
        }
        for (const [k, sid] of Object.entries(item?.roleSessions ?? {})) {
          if (isOpenableSid(sid) && !sessionMap.has(sid)) {
            sessionMap.set(sid, { sessionId: sid, label: k === 'primary' ? t('openSessionDialog') : k });
          }
        }
        const sessionPills = [...sessionMap.values()];
        const primarySession = isOpenableSid(waitingChat?.sessionId) ? waitingChat.sessionId : (sessionPills.at(-1)?.sessionId ?? '');
        const uncertain = run.status === 'recovery_required' && (String(run.error ?? '').includes('UNCERTAIN_EFFECT') || Object.values(run.nodes).some(node => String(node.error ?? '').includes('UNCERTAIN_EFFECT')));
        const zeroRecordedEffects = (run.effectReceipts ?? []).length === 0 && (run.deliveryReceipts ?? []).length === 0 && (run.events ?? []).length > 0;
        const hasTransportFailure = run.status === 'failed' && /DeepSeek Messages transport failed|deepseek-account\//i.test(`${run.error ?? ''}\n${Object.values(run.nodes ?? {}).map(node => node?.error ?? '').join('\n')}`);
        const chosenFixRoute = selectedFixRoute || fixRouteChoices?.[0]?.value || '';
        React.useEffect(() => { setReconciled(false); setReconciliationEvidence(''); setShowRework(false); setReworkNotes(''); setReworkTarget(''); }, [run.id, run.status, run.revision]);
        const nodeRows = tree.stages.map(stage => {
          const node = run.snapshot.workflow.nodes.find(value => value.id === stage.nodeId);
          if (!node) return null;
          const state = run.nodes[node.id];
          const actions = node.type === 'approval' && state?.status === 'waiting_input'
            ? h('div', null, h('p', null, node.config.prompt), field(t('decision'), decision, setDecision),
              h('div', { className: 'row' }, ...[true, false].map(approved => button(t(approved ? 'approve' : 'reject'), () => work(async () => {
                await call('decide', { runId: run.id, nodeId: node.id, attemptId: state.attemptId, inputHash: state.inputHash, approved, ...(decision ? { content: decision } : {}) });
                await refresh();
              }), { key: String(approved), disabled: busy || !state.attemptId || !state.inputHash, className: approved ? 'primary' : 'danger' }))))
            : null;
          if (actions) gateRows.push(h('section', { className: 'card', key: stage.id }, h('h3', null, node.label || node.id), actions));
          if (node.type === 'team' && state?.status === 'waiting_input' && state?.waitingInput?.kind === 'team-plan') gateRows.push(h(PlanReview, {
            key: `plan-${stage.id}`, run, node, state, busy,
            serverAction: serverActions?.decisions?.find(action => action.nodeId === node.id),
            onDecision: payload => work(async () => { await call('decide', payload); await refresh(); }),
          }));
          return h('div', { className: 'run-node', key: stage.id, 'data-status': state?.status },
            h('div', { className: 'row between' }, h('strong', null, node.label || node.id), h('span', { className: 'badge' }, status(state?.status ?? 'pending'))),
            h('p', { className: 'small muted' }, `${t(`node_${node.type}`)} · ${state?.attempt ?? 0} · ${state?.attemptId ?? ''}`),
            state?.error && h('pre', { className: 'error' }, state.error),
            state?.output !== undefined && h('details', null, h('summary', null, t('result')), h('pre', null, bounded(state.output))),
            ...stage.executions.map(execution => h('div', { className: 'card', key: execution.id }, h('p', { className: 'small muted' }, execution.stale ? t('staleExecution') : execution.executionId), execution.tasks.length ? execution.tasks.map(task => h('div', { key: task.id, className: 'run-node' }, h('strong', null, task.taskId), h('span', { className: 'badge' }, status(task.status)), task.invalid && h('pre', { className: 'error' }, bounded(task.warnings)))) : h('p', { className: 'small muted' }, t('noInnerTasks')))));
        });
        const runBadgeCls = run.status === 'succeeded' ? 'badge badge-ok' : run.status === 'running' ? 'badge badge-info' : ['waiting_input', 'paused', 'recovery_required'].includes(run.status) ? 'badge badge-warn' : ['failed', 'cancelled'].includes(run.status) ? 'badge badge-danger' : 'badge';
        const itemColLabel = item ? (typeof item.status === 'string' && item.status.startsWith('col:') ? ((run.snapshot?.team?.kanbanColumns ?? []).find(c => `col:${c.id}` === item.status)?.title || item.status.slice(4)) : status(item.status)) : '';
        const summaryStatusText = run.status === 'waiting_input' || waitingChat ? t('awaitingYou') : (item?.status?.startsWith?.('col:') && run.status === 'succeeded') ? `${itemColLabel} · ${status('succeeded')}` : run.status === 'succeeded' ? t('status_review') : status(run.status);
        const canReturnBacklog = Boolean(item && !item.activeRunId && item.status !== 'backlog' && itemActions?.move?.targets?.includes('backlog') && typeof onMoveItem === 'function');
        const canStopToBacklog = Boolean(item && item.status !== 'backlog' && serverActions?.stop?.allowed === true && typeof onStopAndBacklog === 'function');
        return h('section', { className: 'card stack' }, h('div', { className: 'row between' }, h('div', null, h('h2', null, run.snapshot.item.title), h('div', { className: 'row', style: { gap: '6px' } }, h('span', { className: runBadgeCls }, status(run.status)), itemColLabel && h('span', { className: 'badge badge-info' }, `${t('cardStageBadgePrefix')} ${itemColLabel}`), h('span', { className: 'badge' }, t(run.snapshot.executionBackend?.id === 'session-first-v1' ? 'sessionFirstBackend' : run.snapshot.executionBackend?.id === 'agent-teams-studio-v1' ? 'nativeBackend' : 'legacyBackend')))), button(t('close'), onClose)),
          h('p', { className: 'run-summary' }, summaryStatusText),
          h('details', null, h('summary', null, t('technicalDetails')), h('code', null, run.id)),
          h('div', { className: 'row', style: { gap: '6px' } },
            primarySession && typeof onOpenSession === 'function' && button(t('openSessionDialog'), () => onOpenSession(primarySession), { className: 'primary tsn-pill-btn', 'data-run-open-session': primarySession }),
            canReturnBacklog && button(t('returnToBacklogBtn'), () => work(() => onMoveItem('backlog')), { disabled: busy, className: 'tsn-pill-btn', 'data-run-return-backlog': item.id }),
            canStopToBacklog && button(t('stopAndBacklogBtn'), () => { if (window.confirm(t('stopConfirm'))) work(() => onStopAndBacklog()); }, { disabled: busy, className: 'danger tsn-pill-btn', 'data-run-stop-to-backlog': run.id }),
            typeof onCloneItem === 'function' && button(t('cloneFromRunBtn'), onCloneItem, { className: 'tsn-pill-btn', 'data-run-clone-item': run.itemId || run.id }),
            button(t('refresh'), () => work(refresh), { disabled: busy, className: 'tsn-pill-btn' }), button(t('pause'), () => work(async () => { await callRunControl(call, 'pause_run', run); await refresh(); }), { disabled: busy || serverActions?.pause?.allowed !== true, title: serverActions?.pause?.reason ? humanError(serverActions.pause.reason) : undefined, className: 'tsn-pill-btn' }), button(t(uncertain ? 'reconcileAction' : 'resume'), () => work(async () => { await call(uncertain ? 'reconcile_run' : 'resume_run', { id: run.id, expectedRevision: run.revision, ...(uncertain ? { reconciled: true, evidence: reconciliationEvidence.trim(), mode: reconciliationMode } : {}) }); await refresh(); }), { disabled: busy || (uncertain ? serverActions?.reconcile?.allowed : serverActions?.resume?.allowed) !== true || (uncertain && (!reconciled || !reconciliationEvidence.trim())), className: 'tsn-pill-btn' }), button(t('stop'), () => { if (window.confirm(t('stopConfirm'))) work(async () => { await callRunControl(call, 'stop_run', run); await refresh(); }); }, { disabled: busy || serverActions?.stop?.allowed !== true, title: serverActions?.stop?.reason ? humanError(serverActions.stop.reason) : undefined, className: 'danger tsn-pill-btn' })),
          sessionPills.length > 1 && typeof onOpenSession === 'function' && h('div', { className: 'row', 'data-stage-dialogs': 'true' },
            h('span', { className: 'small muted' }, `${t('roleDialogs')}:`),
            ...sessionPills.map(entry => button(`💬 ${entry.label} ↗`, () => onOpenSession(entry.sessionId), { key: entry.sessionId, className: 'tsn-pill-btn' }))),
          waitingChat && typeof onOpenSession === 'function' && h('div', { className: 'tsn-triage-card warn', 'data-waiting-chat-banner': 'true' },
            h('span', { className: 'small' }, waitingChat.question || waitingChat.tool ? `${t('waitingChatNotice')} (${waitingChat.question || waitingChat.tool})` : t('waitingChatNotice')),
            h('div', { className: 'row' }, button(t('openWaitingChat'), () => onOpenSession(waitingChat.sessionId || primarySession), { className: 'primary' }))),
          hasTransportFailure && typeof onFixRouteAndRetry === 'function' && Array.isArray(fixRouteChoices) && fixRouteChoices.length > 0 && h('div', { className: 'tsn-triage-card warn', 'data-fix-transport-card': 'true' },
            h('span', { className: 'small' }, t('transportFixHint')),
            h('div', { className: 'row' },
              h('select', { value: chosenFixRoute, onChange: event => setSelectedFixRoute(event.target.value), disabled: busy, style: { flex: '1 1 220px', maxWidth: '340px' } },
                ...fixRouteChoices.map(choice => h('option', { key: choice.value, value: choice.value }, choice.label))),
              button(t('transportFixBtn'), () => work(() => onFixRouteAndRetry(chosenFixRoute)), { disabled: busy, className: 'primary', 'data-fix-transport-retry': 'true' }))),
          item && itemActions?.continueStage?.allowed === true && h('div', { className: `tsn-triage-card ${itemActions.continueStage.hasChatTurn ? 'ok' : 'warn'} stack`, 'data-continue-stage-banner': itemActions.continueStage.interruptedNodeId },
            h('span', { className: 'small' }, `${t(itemActions.continueStage.hasChatTurn ? 'continueBannerWithChat' : 'continueBannerInterrupted')} «${itemActions.continueStage.interruptedLabel}»`),
            h('div', { className: 'row' },
              (itemActions.continueStage.hasChatTurn || itemActions.continueStage.sessionId) && button(
                itemActions.continueStage.nextLabel
                  ? `${t('continueAdoptRunBtn')} «${itemActions.continueStage.nextLabel}»`
                  : t('continueAdoptFinishBtn'),
                () => work(async () => {
                  const next = await call('continue_item', { id: item.id, expectedRevision: item.revision, adoptChatTurn: true });
                  if (onRunUpdated) await onRunUpdated(next?.run ?? next);
                  else await refresh();
                }),
                { disabled: busy, className: 'primary', 'data-run-continue-adopt': itemActions.continueStage.interruptedNodeId },
              ),
              button(
                `${t('continueRetryStageBtn')} «${itemActions.continueStage.interruptedLabel}»`,
                () => work(async () => {
                  const next = await call('continue_item', { id: item.id, expectedRevision: item.revision, adoptChatTurn: false });
                  if (onRunUpdated) await onRunUpdated(next?.run ?? next);
                  else await refresh();
                }),
                { disabled: busy, className: itemActions.continueStage.hasChatTurn ? 'tsn-pill-btn' : 'primary', 'data-run-continue-retry': itemActions.continueStage.interruptedNodeId },
              ))),
          run.status === 'recovery_required' && h('div', null, h('p', { className: 'error small' }, t('reconcileWarning')), uncertain && zeroRecordedEffects && h('div', { className: 'tsn-callout stack', 'data-zero-effects-recovery': 'true', style: { marginBottom: '8px' } }, h('span', { className: 'small' }, t('zeroEffectsHint')), h('div', { className: 'row' }, button(t('quickRetryZeroEffects'), () => work(async () => { await call('reconcile_run', { id: run.id, expectedRevision: run.revision, reconciled: true, mode: 'retry', evidence: 'Автосверка: 0 внешних эффектов в журнале запуска' }); await refresh(); }), { disabled: busy || serverActions?.reconcile?.allowed !== true, className: 'primary' }))), uncertain && h(React.Fragment, null, choose(t('reconciliationMode'), reconciliationMode, [{ value: 'retry', label: t('retryVerified') }, { value: 'abandon', label: t('abandonVerified') }], value => setReconciliationMode(value || 'retry')), area(t('reconcileEvidence'), reconciliationEvidence, setReconciliationEvidence, { maxLength: 8000 }), h('label', { className: 'check' }, h('input', { type: 'checkbox', checked: reconciled, onChange: event => setReconciled(event.target.checked) }), t('reconcile')))),
          h('nav', { className: 'tabs', role: 'tablist', 'aria-label': t('run') }, ...['overview', 'tasks', 'messages', 'artifacts', 'history'].map(tab => button(t(tab), () => setDetailsTab(tab), { key: tab, role: 'tab', id: `tsn-${detailsId}-tab-${tab}`, 'aria-controls': `tsn-${detailsId}-panel-${tab}`, 'aria-selected': detailsTab === tab, className: detailsTab === tab ? 'selected' : '' }))),
          h('section', { className: 'stack', 'aria-label': t('awaitingYou') }, h('h3', null, t('awaitingYou')), ...gateRows, !gateRows.length && !pendingCommands.some(command => command.status === 'pending') && h('p', { className: 'small muted' }, t('noPendingActions')),
          ...pendingCommands.filter(command => command.status === 'pending').map(command => h('section', { className: 'card', key: command.id }, h('h3', null, t('commandApproval')), h('p', { className: 'error small' }, t('commandWarning')), h('p', { className: 'small muted' }, `${command.nodeId} · ${command.attemptId}`), h('pre', null, command.cwd), h('pre', null, command.command), h('div', { className: 'row' }, ...[true, false].map(approved => button(t(approved ? 'approve' : 'reject'), () => work(async () => { await call('approve_command', { id: command.id, approved }); await refresh(); }), { key: String(approved), disabled: busy, className: approved ? 'danger' : '' })))))),
          h('div', { role: 'tabpanel', id: `tsn-${detailsId}-panel-${detailsTab}`, 'aria-labelledby': `tsn-${detailsId}-tab-${detailsTab}`, 'data-details-tab': detailsTab },
          detailsTab === 'tasks' && h(React.Fragment, null, ...nodeRows, (tree.warnings.length > 0 || tree.orphans.length > 0) && h('details', null, h('summary', null, t('projectionWarnings')), h('pre', null, bounded({ warnings: tree.warnings, orphans: tree.orphans })))),
          detailsTab === 'overview' && h(React.Fragment, null,
          (() => {
            const g = run.git ?? item?.worktreeState;
            if (!g?.branch) return null;
            const summaryText = typeof run.result === 'string' ? run.result : (run.result ? JSON.stringify(run.result) : '');
            const mergePrompt = buildClientMergePrompt({ title: run.snapshot?.item?.title ?? '', cardId: item?.id ?? run.itemId ?? '', git: g, summary: summaryText });
            return h('div', { className: 'tsn-triage-card ok stack', 'data-run-git-card': g.branch },
              h('div', { className: 'row between' },
                h('div', { className: 'row' },
                  h('strong', { className: 'small' }, `🌿 ${g.branch}`),
                  g.baseRef && h('span', { className: 'badge' }, `← ${g.baseRef}`),
                  Number.isInteger(g.commitsAhead) && h('span', { className: 'badge badge-ok' }, `+${g.commitsAhead} комм.`),
                  Number.isInteger(g.changedFilesCount) && g.changedFilesCount > 0 && h('span', { className: 'badge' }, `${g.changedFilesCount} файл.`),
                  g.worktreeRemoved && h('span', { className: 'badge' }, t('bsGitWtRemoved'))),
                h('div', { className: 'row' },
                  button(t('bsGitCopyMerge'), async () => { await copyTextToClipboard(mergePrompt); }, { className: 'tsn-pill-btn', 'data-run-copy-merge': 'true' }),
                  item && !item.activeRunId && !g.worktreeRemoved && button(t('bsGitCleanupBtn'), () => work(async () => { await call('git_cleanup_worktree', { itemId: item.id }); await refresh(); }), { disabled: busy, className: 'tsn-pill-btn', 'data-run-cleanup-wt': item.id }))),
              !g.worktreeRemoved && g.worktreePath && h('code', { className: 'small muted' }, g.worktreePath));
          })(),
          item && (itemActions?.accept?.allowed || itemActions?.rework?.allowed) && h('div', { className: 'tsn-triage-card stack', 'data-review-actions': item.id },
            h('strong', { className: 'small' }, t('reviewSectionTitle')),
            h('div', { className: 'row' },
              itemActions?.nextColumn && typeof onMoveItem === 'function' && button(itemActions.nextColumn.title ? `→ ${itemActions.nextColumn.title}` : t('advanceToReviewBtn'), () => work(() => onMoveItem(itemActions.nextColumn.status)), { disabled: busy, 'data-run-advance-column': itemActions.nextColumn.status }),
              itemActions?.accept?.allowed && button(t('accept'), () => work(async () => { await call('accept_item', { id: item.id, expectedRevision: item.revision, runId: run.id }); await refresh(); }), { disabled: busy, className: 'primary' }),
              itemActions?.rework?.allowed && button(t('reworkBtn'), () => setShowRework(!showRework), { disabled: busy })),
            showRework && h('div', { className: 'stack' },
              (run.snapshot?.team?.kanbanColumns?.length ?? 0) > 0 && h('label', null, t('reworkTargetColumn'),
                h('select', { 'data-rework-target-column': 'true', value: reworkTarget, onChange: event => setReworkTarget(event.target.value) },
                  h('option', { value: '' }, t('reworkCurrentStage')),
                  ...run.snapshot.team.kanbanColumns.map(c => h('option', { key: c.id, value: `col:${c.id}` }, `${c.title} (${c.role})`)))),
              area(t('reworkInstructions'), reworkNotes, setReworkNotes, { maxLength: 8000 }),
              h('div', { className: 'row' },
                button(t('reworkSubmit'), () => work(async () => {
                  const nextRun = await call('rework_item', { id: item.id, expectedRevision: item.revision, instructions: reworkNotes.trim(), ...(reworkTarget ? { targetStatus: reworkTarget } : {}), idempotencyKey: `rework-${Date.now()}` });
                  setShowRework(false); setReworkNotes(''); setReworkTarget('');
                  if (typeof onRunUpdated === 'function') await onRunUpdated(nextRun);
                  else await refresh();
                }), { disabled: busy || !reworkNotes.trim(), className: 'primary' })))),
          item?.lastChatTurn?.summary && h('div', { className: 'tsn-triage-card ok stack', 'data-last-chat-turn': 'true' },
            h('strong', { className: 'small' }, t('lastChatNote')),
            h('pre', { style: { margin: 0 } }, bounded(item.lastChatTurn.summary)),
            typeof onOpenSession === 'function' && isOpenableSid(item.lastChatTurn.sessionId) && h('div', { className: 'row' },
              button(t('openSessionDialog'), () => onOpenSession(item.lastChatTurn.sessionId), { className: 'tsn-pill-btn' }))),
          h('h3', null, run.snapshot.item.title),
          h('p', null, run.snapshot.item.description),
          h('h3', null, t('criteria')), h('pre', null, run.snapshot.item.criteria),
          h('p', null, `${t('currentTeam')}: ${run.snapshot.team?.name ?? run.snapshot.item.teamRevisionId}`),
           h('details', { className: 'small muted' }, h('summary', null, t('technicalDetails')), h('p', null, t('teamVersion')), h('code', null, run.snapshot.item.teamRevisionId), h('p', null, t('flowVersion')), h('code', null, run.snapshot.item.workflowRevisionId || t('noWorkflow')), h('p', null, t('inputHash')), h('code', null, run.inputHash)),
          executions.length > 0 && h('details', null, h('summary', null, t('executions')), h('pre', null, bounded(executions))),
          run.error && h('pre', { className: 'error' }, run.error), run.result !== undefined && h('div', null, h('h3', null, t('result')), h('pre', null, bounded(run.result))),
          ),
          detailsTab === 'artifacts' && h('section', null, h('h3', null, `${t('artifacts')} · ${artifacts.length}`), ...artifacts.map(artifact => button(`${artifact.title} · v${artifact.revision}`, () => work(async () => setSelectedArtifact(await call('artifact_get', { id: artifact.id }))), { key: artifact.id, className: 'list-button', disabled: busy })), selectedArtifact && h('div', null, h('h3', null, selectedArtifact.title), h('p', { className: 'small muted' }, selectedArtifact.contentHash), h('pre', null, selectedArtifact.content), button(t('export'), () => { if (window.confirm(t('exportConfirm'))) work(async () => { await call('export_openspec', { id: selectedArtifact.id, cwd: run.snapshot.item.cwd }); }); }, { disabled: busy }))),
          detailsTab === 'history' && h('details', { open: true }, h('summary', null, `${t('effects')} · ${(run.effectReceipts ?? []).length}`), h('p', { className: 'small muted' }, t('effectEvidence')), ...(run.effectReceipts ?? []).map(effect => h('div', { key: effect.id, className: 'run-node' }, h('strong', null, `${effect.member} · ${effect.kind} · ${effect.nodeId}`), h('div', { className: 'badge' }, t(effect.status === 'completed' ? 'effectCompleted' : effect.status === 'unknown' ? 'effectUnknown' : 'effectPending')), h('pre', null, effect.target), h('code', null, effect.requestHash), effect.result && h('pre', null, pretty(effect.result)), effect.error && h('pre', { className: 'error' }, effect.error)))),
          detailsTab === 'messages' && h('section', null, h('h3', null, t('messages')), h('p', { className: 'small muted' }, t('deliveryEvidence')), ...messages.map((entry, index) => { const evidence = buildMessageView(entry); return h('div', { key: entry.id ?? index, className: 'run-node' }, h('strong', null, `${entry.from ?? ''} → ${entry.target ?? ''} · ${entry.kind ?? ''}`), h('div', { className: 'badge' }, t(evidence.delivery === 'accepted' ? 'deliveryAccepted' : evidence.delivery === 'unknown' || evidence.delivery === 'failed' ? 'deliveryUnknown' : 'deliveryPending')), entry.messageId && h('code', null, entry.messageId), entry.error && h('pre', { className: 'error' }, entry.error), h('pre', null, bounded(entry.content ?? entry)), evidence.warnings.length > 0 && h('p', { className: 'small muted' }, t('projectionWarnings'))); }), choose(t('messageTarget'), target, [{ value: 'lead', label: t('lead') }, ...run.snapshot.workflow.nodes.filter(node => ['role', 'team'].includes(node.type)).map(node => ({ value: node.id, label: node.label || node.id }))], value => { if (value) setTarget(value); }), choose(t('messageKind'), kind, ['question', 'answer', 'blocker', 'result'].map(value => ({ value, label: t(value) })), value => { if (value) setKind(value); }), area(t('message'), message, setMessage), button(t('send'), () => work(async () => { await call('send_run_message', { runId: run.id, target, kind, content: message }); setMessage(''); await refresh(); }), { disabled: busy || !message.trim() || !ACTIVE.includes(run.status) })),
          detailsTab === 'history' && h('details', { open: true }, h('summary', null, t('events')), h('pre', null, bounded(run.events ?? [])))));
      }
      function Assistant({ teamRecord, flowRecord, busy, work, reload, onApplied, dirty = false }) {
        const [prompt, setPrompt] = React.useState(''); const [proposal, setProposal] = React.useState(null);
        const targetKey = JSON.stringify([teamRecord?.id ?? null, flowRecord?.id ?? null]);
        const targetRef = React.useRef(targetKey); targetRef.current = targetKey;
        const dirtyRef = React.useRef(dirty); dirtyRef.current = dirty;
        React.useEffect(() => { setProposal(null); }, [targetKey]);
        const id = proposal?.id ?? proposal?.runId;
        const changes = [];
        function diff(before, after, path) {
          if (changes.length >= 60 || JSON.stringify(before) === JSON.stringify(after)) return;
          if (before && after && typeof before === 'object' && typeof after === 'object' && Array.isArray(before) === Array.isArray(after)) {
            for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) diff(before[key], after[key], `${path}.${key}`);
          } else changes.push(`${path}\n− ${pretty(before) ?? t('empty')}\n+ ${pretty(after) ?? t('empty')}`);
        }
        if (proposal?.result?.team) diff(teamRecord?.team, proposal.result.team, t('teams'));
        if (proposal?.result?.workflow) diff(flowRecord?.workflow, proposal.result.workflow, t('workflows'));
        return h('aside', { className: 'card helper stack' }, h('h2', null, t('helper')), h('p', { className: 'small muted' }, t('helperIntro')), dirty && h('p', { className: 'error small' }, t('saveBeforeHelper')), area(t('helperPrompt'), prompt, setPrompt), button(t('helperStart'), () => work(async () => { const key = targetKey; const started = await call('assistant_start', { prompt, ...(teamRecord?.id ? { teamDraftId: teamRecord.id, expectedTeamRevision: teamRecord.revision } : {}), ...(flowRecord?.id ? { workflowDraftId: flowRecord.id, expectedWorkflowRevision: flowRecord.revision } : {}) }); if (targetRef.current === key) setProposal(started); }), { disabled: busy || dirty || !prompt.trim() || !teamRecord?.id, className: 'primary' }), !teamRecord?.id && h('p', { className: 'small muted' }, t('chooseSaved')),
          proposal && h(React.Fragment, null, h('h3', null, `${t('proposed')}: ${proposal.status ?? ''}`), id && button(t('helperStatus'), () => work(async () => setProposal(await call('assistant_status', { id }))), { disabled: busy }), changes.length > 0 && h('details', { open: true }, h('summary', null, t('changes')), h('pre', null, bounded(changes.join('\n\n')))), h('pre', null, bounded(proposal.diff ?? proposal.proposal ?? proposal.result ?? proposal)), proposal.error && h('pre', { className: 'error' }, proposal.error), id && button(t('helperApply'), () => { if (window.confirm(t('applyConfirm'))) work(async () => { const key = targetKey; const result = await call('assistant_apply', { id }); await reload(); if (targetRef.current === key && !dirtyRef.current) { onApplied(result); setProposal(current => current?.id === id ? { ...current, status: 'applied' } : current); } }); }, { disabled: busy || dirty || !['ready', 'completed', 'succeeded', 'proposed'].includes(proposal.status) })));
      }
      function App() {
        useLocale();
        const hasExternalBoard = useHasExternalBoard();
        const [boardTasks, setBoardTasks] = React.useState(() => getBoardService()?.snapshot?.()?.tasks ?? []);
        React.useEffect(() => {
          const svc = getBoardService();
          if (!svc) { setBoardTasks([]); return undefined; }
          setBoardTasks(svc.snapshot?.()?.tasks ?? []);
          return svc.subscribe?.(next => setBoardTasks(next?.tasks ?? svc.snapshot?.()?.tasks ?? []));
        }, [hasExternalBoard]);
        const [data, setData] = React.useState(null); const [tab, setTab] = React.useState(() => { try { const saved = window.localStorage.getItem('teamStudio.view'); return ['board', 'teams', 'workflows'].includes(saved) ? saved : (hasExternalBoard ? 'teams' : 'board'); } catch { return hasExternalBoard ? 'teams' : 'board'; } }); const [helper, setHelper] = React.useState(false); const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState(''); const [notice, setNotice] = React.useState('');
        const [teamRecord, setTeamRecord] = React.useState(null); const [teamDirty, setTeamDirty] = React.useState(false); const [flowRecord, setFlowRecord] = React.useState(null); const [flowDirty, setFlowDirty] = React.useState(false); const [itemRecord, setItemRecord] = React.useState(null);
        const [run, setRun] = React.useState(null); const [storageIssue, setStorageIssue] = React.useState(null); const [runActions, setRunActions] = React.useState(null); const [selectedItemId, setSelectedItemId] = React.useState(null); const itemDraftBaseline = React.useRef(null); const returnFocus = React.useRef(null); const [artifacts, setArtifacts] = React.useState([]); const [messages, setMessages] = React.useState([]); const [executions, setExecutions] = React.useState([]); const [pendingCommands, setPendingCommands] = React.useState([]);
        const mounted = React.useRef(true); const selectedRunId = React.useRef(null); const runRequest = React.useRef(0); const catalogRequest = React.useRef(0);
        React.useEffect(() => { try { window.localStorage.setItem('teamStudio.view', tab); } catch { /* Preference is optional; no server mutation. */ } }, [tab]);
        function applyFocusDraft(teamsList) {
          let targetId = '';
          try { targetId = window.localStorage.getItem('teamStudio.focusDraftId') || ''; } catch {}
          if (!targetId) return false;
          const found = (teamsList ?? []).find(item => item.id === targetId);
          if (!found) return false;
          try { window.localStorage.removeItem('teamStudio.focusDraftId'); } catch {}
          setTeamRecord(clone(found));
          setTeamDirty(false);
          setTab('teams');
          setNotice(t('triageDraftFocusedNotice'));
          return true;
        }
        async function reload() {
          const request = ++catalogRequest.current;
          const value = await call('catalog');
          if (value.readOnly || value.recoveryRequired) {
            if (mounted.current && request === catalogRequest.current) { setStorageIssue(value); setRun(null); setData(null); }
            return value;
          }
          const next = { ...value, teams: value.teams ?? value.drafts ?? [], workflows: value.workflows ?? [], teamRevisions: value.teamRevisions ?? value.revisions ?? [], workflowRevisions: value.workflowRevisions ?? [], items: value.items ?? [], runs: value.runs ?? [], workspaces: value.workspaces ?? [], directoryPickerKind: value.directoryPickerKind ?? null, models: value.models ?? [] };
          let focused = false;
          if (mounted.current && request === catalogRequest.current) {
            setStorageIssue(null);
            setData(next);
            focused = applyFocusDraft(next.teams);
            if (!focused) setTeamRecord(current => current ?? (next.teams[0] ? clone(next.teams[0]) : { revision: 0, team: freshTeam(next) }));
            const preferredWorkflow = next.workflows.find(w => !['builtin-coordination', 'builtin-development', 'builtin-self-test-flow'].includes(w.id)) ?? next.workflows[0];
            setFlowRecord(current => current ?? (preferredWorkflow ? clone(preferredWorkflow) : { revision: 0, workflow: freshWorkflow() }));
          }
          return { ...next, focusedDraft: focused };
        }
        React.useEffect(() => {
          mounted.current = true;
          reload().then(value => {
            if (!mounted.current || value.readOnly || value.recoveryRequired) return;
            if (!value.focusedDraft) setTeamRecord(current => current ?? (value.teams[0] ? clone(value.teams[0]) : { revision: 0, team: freshTeam(value) }));
            const preferredWorkflow = value.workflows.find(w => !['builtin-coordination', 'builtin-development', 'builtin-self-test-flow'].includes(w.id)) ?? value.workflows[0];
            setFlowRecord(current => current ?? (preferredWorkflow ? clone(preferredWorkflow) : { revision: 0, workflow: freshWorkflow() }));
          }).catch(reason => { if (mounted.current) setError(reason.message); });
          const onFocusDraft = () => {
            setTab('teams');
            void reload().catch(() => {});
          };
          const onOpenTab = event => {
            const nextTab = event?.detail?.tab;
            if (['teams', 'workflows', 'board'].includes(nextTab)) setTab(nextTab);
          };
          window.addEventListener('team-studio:focus-draft', onFocusDraft);
          window.addEventListener('team-studio:open-tab', onOpenTab);
          return () => {
            mounted.current = false;
            window.removeEventListener('team-studio:focus-draft', onFocusDraft);
            window.removeEventListener('team-studio:open-tab', onOpenTab);
          };
        }, []);
        async function work(fn) { if (busy) return; setBusy(true); setError(''); setNotice(''); try { const value = await fn(); if (mounted.current && typeof value === 'string') setNotice(value); } catch (reason) { if (mounted.current) setError(humanError(reason)); } finally { if (mounted.current) setBusy(false); } }
        async function inspectRun(id, background = false) { if (!background) selectedRunId.current = id; const request = ++runRequest.current; const value = await call('run_status', { id }); if (value.readOnly || value.recoveryRequired) { if (mounted.current && request === runRequest.current) { setStorageIssue(value); setRun(null); setArtifacts([]); setMessages([]); setExecutions([]); } return; } const current = value.run ?? value; const availableArtifacts = value.artifacts ?? await call('artifacts', { runId: id }); if (!mounted.current || request !== runRequest.current || selectedRunId.current !== id) return; setStorageIssue(null); setRun(current); setRunActions(value.actions ?? null); setExecutions(value.executions ?? []); setPendingCommands(value.pendingCommands ?? []); setMessages(value.messages ?? current.messages ?? (current.events ?? []).filter(event => event.type === 'message').map(event => event.detail ?? event)); setArtifacts(Array.isArray(availableArtifacts) ? availableArtifacts : availableArtifacts.artifacts ?? []); }
        useStudioChanges(async () => { await reload(); const id = selectedRunId.current; if (id) await inspectRun(id, true); });
        const loadTeam = record => { if (teamDirty && !window.confirm(t('discard'))) return; setTeamRecord(clone(record)); setTeamDirty(false); };
        const loadFlow = record => { if (flowDirty && !window.confirm(t('discard'))) return; setFlowRecord(clone(record)); setFlowDirty(false); };
        function library(kind) {
          const isTeam = kind === 'team'; const rawValues = isTeam ? data.teams : data.workflows; const current = isTeam ? teamRecord : flowRecord;
          const values = isTeam ? rawValues : [...rawValues].filter(r => r?.id !== 'builtin-self-test-flow').sort((a, b) => {
            const aLegacy = ['builtin-coordination', 'builtin-development'].includes(a?.id) ? 1 : 0;
            const bLegacy = ['builtin-coordination', 'builtin-development'].includes(b?.id) ? 1 : 0;
            if (aLegacy !== bLegacy) return aLegacy - bLegacy;
            const ap = presetIdForDraftId(a?.id); const bp = presetIdForDraftId(b?.id);
            const ai = ap ? PRESET_ORDER.indexOf(ap) : -1; const bi = bp ? PRESET_ORDER.indexOf(bp) : -1;
            return ai - bi;
          });
          const revList = isTeam ? (data.teamRevisions ?? []) : (data.workflowRevisions ?? []);
          return h('aside', { className: 'card stack' },
            h('div', { className: 'row between' },
              h('h2', { style: { margin: 0 } }, t(isTeam ? 'teams' : 'pipelinesTab')),
              button(`+ ${t('new')}`, () => isTeam ? loadTeam({ revision: 0, team: freshTeam(data) }) : loadFlow({ revision: 0, workflow: freshWorkflow() }), { disabled: busy })),
            ...values.map(record => {
              const latestPub = revList.filter(rev => rev.draftId === record.id).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
              const name = (isTeam ? record.team : record.workflow).name || t('unnamedTeam');
              return h('button', { type: 'button', key: record.id, disabled: busy, className: `list-button${current?.id === record.id ? ' selected' : ''}`, 'aria-pressed': current?.id === record.id, onClick: () => isTeam ? loadTeam(record) : loadFlow(record) },
                h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, name),
                h('span', { className: latestPub ? 'badge badge-ok' : 'badge' }, latestPub ? `✓ v${latestPub.revision}` : `r${record.revision}`));
            }));
        }
        function backToCard() {
          const currentButton = [...document.querySelectorAll('[data-task-inspect]')].find(element => element.dataset.taskInspect === selectedItemId);
          const target = currentButton ?? (returnFocus.current?.isConnected ? returnFocus.current : null);
          if (target) { target.focus(); target.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); }
        }
        function openItemEditor(record) { setError(''); returnFocus.current = document.activeElement; itemDraftBaseline.current = JSON.stringify(record.item); setItemRecord(record); }
        function closeItemEditor() { if (itemRecord && JSON.stringify(itemRecord.item) !== itemDraftBaseline.current && !window.confirm(t('discard'))) return false; setItemRecord(null); return true; }
        function closeRunDetails() { selectedRunId.current = null; runRequest.current++; setRun(null); }
        if (storageIssue) return h('div', { className: 'tsn tsn-page' }, h('style', null, CSS), h(StorageUnavailable, { value: storageIssue, onRefresh: () => work(reload) }));
        if (!data || !teamRecord || !flowRecord) return h('div', { className: 'tsn tsn-page', 'data-build': buildId }, h('style', null, CSS), h('h1', null, t('title')), error ? h('p', { className: 'error', role: 'alert' }, error) : t('loading'), button(t('refresh'), () => work(async () => { const value = await reload(); setTeamRecord(value.teams[0] ?? { revision: 0, team: freshTeam(value) }); setFlowRecord(value.workflows[0] ?? { revision: 0, workflow: freshWorkflow() }); })));
        const activeDraftCtx = teamRecord?.id ? readDraftContext(teamRecord.id) : null;
        const latestPubForRecord = teamRecord?.id
          ? (data.teamRevisions ?? []).filter(r => r.draftId === teamRecord.id).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0] ?? null
          : null;
        const matchedStudioItem = teamRecord?.id && !hasExternalBoard
          ? (data.items ?? []).find(it => (activeDraftCtx?.itemId && it.id === activeDraftCtx.itemId) || it.pendingTeamDraftId === teamRecord.id) ?? null
          : null;
        const matchedBoardCard = teamRecord?.id && hasExternalBoard
          ? boardTasks.find(c => (activeDraftCtx?.cardId && c.id === activeDraftCtx.cardId) || c.integrations?.['team-studio']?.pendingTeamDraftId === teamRecord.id) ?? null
          : null;
        const boundTeamRevisionId = hasExternalBoard
          ? (matchedBoardCard?.integrations?.['team-studio']?.teamRevisionId && latestPubForRecord && matchedBoardCard.integrations['team-studio'].teamRevisionId === latestPubForRecord.id ? matchedBoardCard.integrations['team-studio'].teamRevisionId : '')
          : (matchedStudioItem?.teamRevisionId && latestPubForRecord && matchedStudioItem.teamRevisionId === latestPubForRecord.id ? matchedStudioItem.teamRevisionId : (!matchedStudioItem && activeDraftCtx && latestPubForRecord ? latestPubForRecord.id : ''));
        const linkedTask = teamRecord?.id && (matchedStudioItem || matchedBoardCard || activeDraftCtx)
          ? {
              title: matchedBoardCard?.title ?? matchedStudioItem?.title ?? activeDraftCtx?.title ?? '',
              description: matchedBoardCard?.description ?? matchedStudioItem?.description ?? activeDraftCtx?.description ?? '',
              criteria: matchedBoardCard?.integrations?.['team-studio']?.criteria ?? matchedStudioItem?.criteria ?? activeDraftCtx?.criteria ?? '',
              boundTeamRevisionId,
              onOpenBoard: () => (hasExternalBoard ? openBoardPanel() : setTab('board')),
              onReturnToChat: () => {
                const targetSid = matchedStudioItem?.originSessionId || activeDraftCtx?.sessionId || '';
                if (targetSid) openSession(targetSid);
                else { try { getLayout()?.selectPanel?.(null); } catch {} }
              },
              onStartTask: (!hasExternalBoard && matchedStudioItem && !matchedStudioItem.activeRunId && matchedStudioItem.teamRevisionId && !['running', 'done'].includes(matchedStudioItem.status))
                ? () => work(async () => {
                    const started = await call('start_item', { id: matchedStudioItem.id, expectedRevision: matchedStudioItem.revision, idempotencyKey: identifier('linked-start') });
                    const dockSid = matchedStudioItem.originSessionId || activeDraftCtx?.sessionId || '';
                    if (dockSid) clearDockDraft(dockSid);
                    clearDraftContext(teamRecord.id);
                    await reload();
                    setSelectedItemId(matchedStudioItem.id);
                    setTab('board');
                    await inspectRun((started.run ?? started).id);
                    return t('dockCreated');
                  })
                : (hasExternalBoard && matchedBoardCard && boundTeamRevisionId && !matchedBoardCard.integrations?.['team-studio']?.run?.active && matchedBoardCard.status !== 'done')
                  ? () => work(async () => {
                      await getBoardService()?.dispatch?.({ extensionId: 'team-studio', action: 'start', taskId: matchedBoardCard.id, payload: {} });
                      if (activeDraftCtx?.sessionId) clearDockDraft(activeDraftCtx.sessionId);
                      clearDraftContext(teamRecord.id);
                      openBoardPanel();
                    })
                  : null,
            }
          : null;

        let content;
        if (tab === 'teams') content = h('div', { className: 'grid' }, library('team'), h(TeamEditor, {
          data, record: teamRecord, setRecord: setTeamRecord, dirty: teamDirty, setDirty: setTeamDirty, busy, work, reload,
          linkedTask,
          onOpenPipelines: () => { setError(''); setNotice(''); setTab('workflows'); },
          onPublished: async (pub) => {
            if (!hasExternalBoard || !matchedBoardCard || !pub?.id) return;
            const currentExt = matchedBoardCard.integrations?.['team-studio'] ?? {};
            if (currentExt.teamRevisionId === pub.id) return;
            try {
              await getBoardService()?.dispatch?.({ extensionId: 'team-studio', action: 'configure', taskId: matchedBoardCard.id, payload: { teamRevisionId: pub.id, requireTriage: false } });
            } catch {}
          },
        }));
        if (tab === 'workflows') content = h('div', { className: 'grid' }, library('workflow'), h(PipelineEditor, { key: flowRecord.id ?? 'new-workflow', data, record: flowRecord, setRecord: setFlowRecord, dirty: flowDirty, setDirty: setFlowDirty, busy, work, reload, onError: setError, renderRawDag: () => h(FlowEditor, { key: flowRecord.id ?? 'new-workflow', data, record: flowRecord, setRecord: setFlowRecord, dirty: flowDirty, setDirty: setFlowDirty, busy, work, reload, onError: setError }), renderLifecycle: () => h(DefinitionLifecycle, { data, record: flowRecord, kind: 'workflow' }) }));
        if (tab === 'board') content = h('div', { className: 'stack' }, h('div', { className: 'row between' }, h('p', { className: 'muted' }, t('boardHelp')), button(t('createItem'), () => openItemEditor({ revision: 0, item: freshItem(data) }), { disabled: busy })),
          h(DetailDrawer, { open: !!itemRecord, title: t('task'), onClose: closeItemEditor, returnFocus: backToCard }, itemRecord && h(ItemEditor, { key: itemRecord.id ?? 'new-item', data, record: itemRecord, setRecord: setItemRecord, busy, work, reload, error, onClose: closeItemEditor, onSaved: () => setItemRecord(null), onOpenDraft: draft => { if (draft?.team) { setTeamRecord(clone(draft)); setTeamDirty(false); } setItemRecord(null); setTab('teams'); } })), 
          h(TaskBoard, { items: data.items, runs: data.runs, teamRevisions: data.teamRevisions, workflowRevisions: data.workflowRevisions, actionsByItem: data.itemActions, pendingCommandRunIds: data.pendingCommandRunIds ?? [], waitingChatByItem: data.waitingChatByItem ?? {}, activeChatByItem: data.activeChatByItem ?? {}, busy, selectedItemId,
            onMove: async payload => { setError(''); let failure; try { await call('move_item', payload); } catch (error) { failure = error; } try { await reload(); } catch (error) { failure ??= error; } if (failure) throw new Error(humanError(failure)); },
            onEdit: item => { setSelectedItemId(item.id); openItemEditor({ id: item.id, revision: item.revision, item: cleanItem(item) }); },
            onClone: item => { setSelectedItemId(item.id); openItemEditor({ revision: 0, sourceTitle: item.title, item: prefillItemFrom(item, data) }); },
            onStart: item => work(async () => { returnFocus.current = document.activeElement; setSelectedItemId(item.id); const started = await call('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: identifier('start') }); await reload(); await inspectRun((started.run ?? started).id); }),
            onContinue: (item, opts = {}) => work(async () => { returnFocus.current = document.activeElement; setSelectedItemId(item.id); const continued = await call('continue_item', { id: item.id, expectedRevision: item.revision, adoptChatTurn: opts?.adoptChatTurn === true, idempotencyKey: identifier('continue') }); await reload(); const nextRunId = (continued?.run ?? continued)?.id; if (nextRunId) await inspectRun(nextRunId); }),
            onInspect: item => { returnFocus.current = document.activeElement; setSelectedItemId(item.id); return work(() => inspectRun(item.activeRunId ?? item.history.at(-1))); },
            onAccept: item => work(async () => { await call('accept_item', { id: item.id, expectedRevision: item.revision, runId: item.history.at(-1) }); await reload(); if (run) await inspectRun(run.id); }),
            onUpgradeTeam: (item, latestRev) => work(async () => { await call('save_item', { id: item.id, expectedRevision: item.revision, item: cleanItem({ ...item, teamRevisionId: latestRev.id }) }); await reload(); return t('saved'); }),
            onOpenSession: openSession,
          }),
          h(DetailDrawer, { open: !!run, title: run?.snapshot?.item?.title ?? t('run'), onClose: closeRunDetails, returnFocus: backToCard }, run && h(React.Fragment, null,
            error && h('p', { className: 'error', role: 'alert' }, error),
            h(RunViewer, { key: run.id, record: run, artifacts, messages, executions, pendingCommands, actions: runActions, busy, work, refresh: async () => { await inspectRun(run.id, true); await reload(); }, onClose: closeRunDetails, onOpenSession: openSession, onCloneItem: () => { const src = (data.items ?? []).find(it => it.id === run.itemId) ?? run.snapshot?.item; if (!src) return; closeRunDetails(); openItemEditor({ revision: 0, sourceTitle: src.title, item: prefillItemFrom(src, data) }); }, onMoveItem: async nextStatus => { const curItem = (data.items ?? []).find(it => it.id === run.itemId); if (!curItem) return; const moved = await call('move_item', { id: curItem.id, expectedRevision: curItem.revision, status: nextStatus }); await reload(); if (nextStatus === 'backlog') { setNotice(t('returnedToBacklogNotice')); closeRunDetails(); return; } if (moved?.triggeredRunId) await inspectRun(moved.triggeredRunId, true); else if (moved?.activeRunId) await inspectRun(moved.activeRunId, true); else await inspectRun(run.id, true); }, onStopAndBacklog: async () => { await callRunControl(call, 'stop_run', run); const freshCat = await reload(); const freshIt = (freshCat?.items ?? []).find(it => it.id === run.itemId); if (freshIt && !freshIt.activeRunId && freshIt.status !== 'backlog') { await call('move_item', { id: freshIt.id, expectedRevision: freshIt.revision, status: 'backlog' }); await reload(); } setNotice(t('returnedToBacklogNotice')); closeRunDetails(); }, item: (data.items ?? []).find(it => it.id === run.itemId) ?? null, itemActions: data.itemActions?.[run.itemId] ?? null, waitingChat: data.waitingChatByItem?.[run.itemId] ?? null, onRunUpdated: async nextRun => { await reload(); if (nextRun?.id) await inspectRun(nextRun.id, true); }, ...buildFixRouteProps(run, data, reload, inspectRun) }))),
          h('section', { className: 'card' }, h('h3', null, t('run')), ...data.runs.slice(0, 30).map(record => button(`${record.snapshot?.item?.title ?? record.id} · ${status(record.status)}`, () => work(() => inspectRun(record.id)), { key: record.id, disabled: busy, className: 'list-button' }))));
        const visibleTabs = ['teams', 'workflows', 'board'];
        return h('div', { className: 'tsn tsn-page', 'data-build': buildId }, h('style', null, CSS), h('div', { className: 'tsn-wrap stack' },
          h('header', { className: 'card row between' },
            h('div', null,
              h('div', { className: 'row' }, h('h1', null, t('title')), h('span', { className: 'badge badge-info' }, 'Studio 2.0')),
              h('p', { className: 'small muted', style: { margin: '2px 0 0' } }, t('localOnly'))),
            h('div', { className: 'row' },
              h('nav', { className: 'tabs', 'aria-label': t('title') }, ...visibleTabs.map(value => button(value === 'workflows' ? t('pipelinesTab') : t(value), () => { setError(''); setNotice(''); setTab(value); }, { key: value, className: tab === value ? 'selected' : '', 'aria-pressed': tab === value }))),
              hasExternalBoard && button(t('openTaskBoard'), openBoardPanel, { key: 'task-board-link', className: 'primary' }),
              button(t('helper'), () => setHelper(!helper), { 'aria-pressed': helper }),
              button(t('refresh'), () => work(reload), { disabled: busy }))),
          error && h('div', { role: 'alert', className: 'card error' }, error), notice && h('div', { role: 'status', className: 'success' }, notice),
          h('div', { className: helper ? 'workspace' : '' }, content, helper && h(Assistant, { teamRecord, flowRecord, busy, work, reload, dirty: teamDirty || flowDirty, onApplied: result => { const nextTeam = result.teamDraft ?? result.team; const nextFlow = result.workflowDraft ?? result.workflow; if (nextTeam?.team) { setTeamRecord(nextTeam); setTeamDirty(false); } if (nextFlow?.workflow) { setFlowRecord(nextFlow); setFlowDirty(false); } setNotice(t('saved')); } }))));
      }

      function Dock(props) {
        useLocale();
        const hasExternalBoard = useHasExternalBoard();
        const sessionId = props.sessionId;
        const initialDraftState = sid => {
          const saved = readDockDraft(sid);
          return {
            open: Boolean(saved?.open),
            teamRevisionId: typeof saved?.teamRevisionId === 'string' ? saved.teamRevisionId : '',
            workflowRevisionId: typeof saved?.workflowRevisionId === 'string' ? saved.workflowRevisionId : '',
            pipelineId: typeof saved?.pipelineId === 'string' && saved.pipelineId ? saved.pipelineId : 'preset:quick',
            columnStatus: saved?.columnStatus === 'backlog' ? 'backlog' : 'todo',
            policy: saved?.policy === 'auto' ? 'auto' : 'review',
            task: typeof saved?.task === 'string' ? saved.task : '',
            cwd: typeof saved?.cwd === 'string' ? saved.cwd : '',
            manualCwd: Boolean(saved?.manualCwd),
            criteria: typeof saved?.criteria === 'string' ? saved.criteria : '',
            triage: saved?.triage && typeof saved.triage === 'object' ? saved.triage : null,
            pendingDraftId: typeof saved?.pendingDraftId === 'string' ? saved.pendingDraftId : '',
            pendingItemId: typeof saved?.pendingItemId === 'string' ? saved.pendingItemId : '',
            pendingCardId: typeof saved?.pendingCardId === 'string' ? saved.pendingCardId : '',
            gitWorktree: Boolean(saved?.gitWorktree),
            gitBaseRef: typeof saved?.gitBaseRef === 'string' ? saved.gitBaseRef : '',
            gitBranch: typeof saved?.gitBranch === 'string' ? saved.gitBranch : '',
          };
        };
        const initRef = React.useRef(null);
        if (!initRef.current) initRef.current = initialDraftState(sessionId);
        const initState = initRef.current;
        const [open, setOpen] = React.useState(initState.open); const [data, setData] = React.useState({ teamRevisions: [], workflowRevisions: [], items: [], runs: [] });
        const [teamRevisionId, setTeam] = React.useState(initState.teamRevisionId); const [workflowRevisionId, setFlow] = React.useState(initState.workflowRevisionId);
        const [pipelineId, setPipelineId] = React.useState(initState.pipelineId); const [columnStatus, setColumnStatus] = React.useState(initState.columnStatus); const [kanbanCol, setKanbanCol] = React.useState(''); const [policy, setPolicy] = React.useState(initState.policy);
        const [task, setTask] = React.useState(initState.task); const [cwd, setCwd] = React.useState(initState.cwd); const [workspaceTitle, setWorkspaceTitle] = React.useState(''); const [wsInfo, setWsInfo] = React.useState({ workspaces: [], directoryPickerKind: null }); const [dockBrowseData, setDockBrowseData] = React.useState(null); const [editingCwd, setEditingCwd] = React.useState(false); const [criteria, setCriteria] = React.useState(initState.criteria); const [showOptions, setShowOptions] = React.useState(false);
        const [gitWorktree, setGitWorktree] = React.useState(initState.gitWorktree); const [gitBaseRef, setGitBaseRef] = React.useState(initState.gitBaseRef); const [gitBranch, setGitBranch] = React.useState(initState.gitBranch); const [dockGitInfo, setDockGitInfo] = React.useState(null);
        const [triage, setTriage] = React.useState(initState.triage); const [triaging, setTriaging] = React.useState(false); const [creatingDraft, setCreatingDraft] = React.useState(false);
        const [pendingDraftId, setPendingDraftId] = React.useState(initState.pendingDraftId);
        const [pendingItemId, setPendingItemId] = React.useState(initState.pendingItemId);
        const [pendingCardId, setPendingCardId] = React.useState(initState.pendingCardId);
        const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState(''); const [notice, setNotice] = React.useState(''); const [view, setView] = React.useState(null);
        const mounted = React.useRef(true); const selectedRunId = React.useRef(null); const runRequest = React.useRef(0); const catalogRequest = React.useRef(0); const workspaceRequest = React.useRef(0); const manualCwdRef = React.useRef(initState.manualCwd);
        const prevSessionRef = React.useRef(sessionId); const hydratedSessionRef = React.useRef(sessionId);
        const latestDraftRef = React.useRef({ task, criteria, cwd, pendingDraftId, pendingItemId, pendingCardId });
        latestDraftRef.current = { task, criteria, cwd, pendingDraftId, pendingItemId, pendingCardId };
        React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
        async function load() {
          const request = ++catalogRequest.current;
          const value = await call('catalog');
          if (mounted.current && request === catalogRequest.current) {
            const revs = [...(value.teamRevisions ?? value.revisions ?? [])].sort(compareTeamRevs);
            const wfRevs = value.workflowRevisions ?? [];
            setData({ ...value, teamRevisions: revs, workflowRevisions: wfRevs, items: value.items ?? [], runs: value.runs ?? [], workspaces: value.workspaces ?? [], directoryPickerKind: value.directoryPickerKind ?? null });
            if (Array.isArray(value.workspaces) || value.directoryPickerKind) {
              setWsInfo(cur => ({
                workspaces: Array.isArray(value.workspaces) ? value.workspaces : cur.workspaces,
                directoryPickerKind: value.directoryPickerKind ?? cur.directoryPickerKind,
              }));
            }
            const cur = latestDraftRef.current;
            const linkedItem = cur.pendingItemId ? (value.items ?? []).find(it => it.id === cur.pendingItemId) : null;
            if (cur.pendingItemId && (!linkedItem || linkedItem.activeRunId || !['backlog', 'ready'].includes(linkedItem.status))) {
              setPendingItemId('');
            }
            if (cur.pendingCardId) {
              const linkedCard = (getBoardService()?.snapshot?.()?.tasks ?? []).find(c => c.id === cur.pendingCardId);
              if (!linkedCard || linkedCard.archivedAt || !['backlog', 'todo'].includes(linkedCard.status)) {
                setPendingCardId('');
              } else if (linkedCard.integrations?.['team-studio']?.teamRevisionId && !cur.pendingDraftId) {
                const boundRevId = linkedCard.integrations['team-studio'].teamRevisionId;
                if (revs.some(r => r.id === boundRevId)) setTeam(boundRevId);
              }
            }
            if (cur.pendingDraftId) {
              const publishedNew = revs.find(r => r.draftId === cur.pendingDraftId);
              if (publishedNew) {
                setTeam(publishedNew.id);
                setPendingDraftId('');
                if (!hasExternalBoard && publishedNew.team?.defaultPipelineId) {
                  const mappedWf = mapPipelineToWorkflowRevisionId(publishedNew.team.defaultPipelineId, wfRevs);
                  if (mappedWf) setFlow(current => current || mappedWf);
                } else if (hasExternalBoard && publishedNew.team?.defaultPipelineId) {
                  setPipelineId(current => (!current || current === 'preset:quick') ? publishedNew.team.defaultPipelineId : current);
                }
                setTriage(curr => curr ? {
                  ...curr,
                  signature: buildTriageSignature({ task: cur.task, criteria: cur.criteria, cwd: cur.cwd }),
                  verdict: 'match',
                  recommendedTeamId: publishedNew.id,
                  missingCapabilities: [],
                  summary: `Опубликована новая команда «${publishedNew.team?.name ?? ''} · v${publishedNew.revision}». Можно подтверждать запуск.`,
                } : null);
                return;
              }
            }
            if (linkedItem?.teamRevisionId && revs.some(r => r.id === linkedItem.teamRevisionId)) {
              setTeam(linkedItem.teamRevisionId);
              return;
            }
            setTeam(current => (current === '' && cur.pendingItemId) ? '' : (current && revs.some(r => r.id === current) ? current : revs[0]?.id || ''));
          }
        }
        async function loadWorkspace() {
          const request = ++workspaceRequest.current;
          try {
            const ws = await call('session_workspace', { sessionId: sessionId ?? '' });
            if (mounted.current && request === workspaceRequest.current) {
              setWorkspaceTitle(ws?.title ?? '');
              setWsInfo(cur => ({
                workspaces: Array.isArray(ws?.workspaces) && ws.workspaces.length ? ws.workspaces : cur.workspaces,
                directoryPickerKind: ws?.directoryPickerKind ?? cur.directoryPickerKind,
              }));
              if (!manualCwdRef.current && ws?.cwd) setCwd(ws.cwd);
            }
          } catch { /* Folder can still be entered manually if workspace resolution fails. */ }
        }
        async function inspect(id, background = false) {
          if (!background) selectedRunId.current = id;
          const request = ++runRequest.current; const value = await call('run_status', { id });
          if (mounted.current && request === runRequest.current && selectedRunId.current === id) setView(value.readOnly || value.recoveryRequired ? value : value.run ? value : { run: value, artifacts: [], messages: [], executions: [], pendingCommands: [] });
        }
        useStudioChanges(async () => { await load(); const id = selectedRunId.current; if (id) await inspect(id, true); }, open);
        React.useEffect(() => {
          if (prevSessionRef.current === sessionId) return;
          prevSessionRef.current = sessionId;
          hydratedSessionRef.current = '__SWITCHING__';
          const next = initialDraftState(sessionId);
          setOpen(next.open);
          setTask(next.task); setCriteria(next.criteria); setCwd(next.cwd); setWorkspaceTitle(''); setDockBrowseData(null); setEditingCwd(false); setShowOptions(false);
          setTriage(next.triage); setTriaging(false); setCreatingDraft(false);
          setPendingDraftId(next.pendingDraftId); setPendingItemId(next.pendingItemId); setPendingCardId(next.pendingCardId);
          manualCwdRef.current = next.manualCwd;
          setTeam(next.teamRevisionId); setFlow(next.workflowRevisionId); setPipelineId(next.pipelineId); setColumnStatus(next.columnStatus); setKanbanCol(''); setPolicy(next.policy);
          setGitWorktree(next.gitWorktree); setGitBaseRef(next.gitBaseRef); setGitBranch(next.gitBranch); setDockGitInfo(null);
          setNotice(''); setError(''); setView(null); selectedRunId.current = null; runRequest.current++;
        }, [sessionId]);
        React.useEffect(() => {
          if (!open || !gitWorktree || !cwd.trim()) {
            if (!cwd.trim()) setDockGitInfo(null);
            return undefined;
          }
          let cancelled = false;
          call('git_inspect', { cwd: cwd.trim() })
            .then(info => {
              if (cancelled || !mounted.current) return;
              setDockGitInfo(info ?? null);
              if (info?.isGitRepo && info.defaultBaseRef && !gitBaseRef) setGitBaseRef(info.defaultBaseRef);
            })
            .catch(() => { if (!cancelled && mounted.current) setDockGitInfo(null); });
          return () => { cancelled = true; };
        }, [open, gitWorktree, cwd]);
        React.useEffect(() => {
          if (hydratedSessionRef.current !== sessionId) {
            hydratedSessionRef.current = sessionId;
            return;
          }
          const hasContent = Boolean(open || task.trim() || criteria.trim() || pendingDraftId || pendingItemId || pendingCardId || triage || gitWorktree);
          if (!hasContent) {
            clearDockDraft(sessionId);
            return;
          }
          writeDockDraft(sessionId, {
            open,
            teamRevisionId,
            workflowRevisionId,
            pipelineId,
            columnStatus,
            policy,
            task,
            cwd,
            manualCwd: manualCwdRef.current,
            criteria,
            triage,
            pendingDraftId,
            pendingItemId,
            pendingCardId,
            gitWorktree,
            gitBaseRef,
            gitBranch,
          });
        }, [sessionId, open, teamRevisionId, workflowRevisionId, pipelineId, columnStatus, policy, task, cwd, criteria, triage, pendingDraftId, pendingItemId, pendingCardId, gitWorktree, gitBaseRef, gitBranch]);
        React.useEffect(() => { if (!open) return; load().catch(reason => { if (mounted.current) setError(reason.message); }); loadWorkspace(); }, [open, sessionId]);
        async function toggle() { setOpen(!open); }
        async function work(fn) { if (busy) return; setBusy(true); setError(''); try { await fn(); } catch (reason) { if (mounted.current) setError(humanError(reason)); } finally { if (mounted.current) setBusy(false); } }
        const signature = buildTriageSignature({ task, criteria, cwd });
        const activeTriage = triage && triage.signature === signature ? triage : null;
        function buildDockGit() {
          if (!gitWorktree) return null;
          const cleanRepo = cwd.trim();
          const cleanBase = String(gitBaseRef || dockGitInfo?.defaultBaseRef || '').trim();
          const cleanBr = String(gitBranch ?? '').trim();
          return {
            enabled: true,
            ...(cleanRepo ? { repoRoot: cleanRepo } : {}),
            ...(cleanBase ? { baseRef: cleanBase } : {}),
            ...(cleanBr ? { branch: cleanBr } : {}),
            autoCommit: true,
            cleanupOnDone: true,
          };
        }
        function resetFormDraft() {
          if (pendingDraftId) clearDraftContext(pendingDraftId);
          setTask('');
          setCriteria('');
          setTriage(null);
          setPendingDraftId('');
          setPendingItemId('');
          setPendingCardId('');
          setDockBrowseData(null);
          setKanbanCol('');
          setGitBranch('');
          clearDockDraft(sessionId);
        }
        async function runTriage() {
          if (!task.trim() || triaging || busy) return;
          setTriaging(true); setError(''); setNotice('');
          try {
            const res = await call('triage_task', { task: task.trim(), criteria: criteria.trim(), cwd: cwd.trim(), sessionId: sessionId ?? '' });
            if (!mounted.current) return;
            const nextCriteria = !criteria.trim() && res.suggestedCriteria ? res.suggestedCriteria : criteria;
            if (!criteria.trim() && res.suggestedCriteria) setCriteria(res.suggestedCriteria);
            const nextSig = buildTriageSignature({ task, criteria: nextCriteria, cwd });
            setTriage({ ...res, signature: nextSig });
            if (res.recommendedTeamId) setTeam(res.recommendedTeamId);
            if (res.recommendedPipelineId) {
              setPipelineId(res.recommendedPipelineId);
              const nextWfId = res.recommendedWorkflowRevisionId || mapPipelineToWorkflowRevisionId(res.recommendedPipelineId, data.workflowRevisions);
              if (nextWfId) setFlow(nextWfId);
            }
            if (res.recommendedPolicy) setPolicy(res.recommendedPolicy);
          } catch (reason) {
            if (mounted.current) setError(humanError(reason));
          } finally {
            if (mounted.current) setTriaging(false);
          }
        }
        async function createDraftInStudio() {
          if (!activeTriage?.proposedTeam || creatingDraft || busy) return;
          setCreatingDraft(true); setError('');
          try {
            const chosenDefaultPipeline = (!hasExternalBoard && workflowRevisionId) ? workflowRevisionId : pipelineId;
            const proposedTeamPayload = chosenDefaultPipeline
              ? { ...activeTriage.proposedTeam, defaultPipelineId: chosenDefaultPipeline }
              : activeTriage.proposedTeam;
            const draft = await call('triage_create_draft', { team: proposedTeamPayload });
            if (!mounted.current) return;
            let nextItemId = pendingItemId;
            let nextCardId = pendingCardId;
            const effectiveCriteria = criteria.trim() || activeTriage?.suggestedCriteria || 'Проверить полноту решения и соответствие постановке задачи.';
            if (draft?.id) {
              if (hasExternalBoard && cwd.trim() && task.trim()) {
                const dockGit = buildDockGit();
                const created = await call('card_create', {
                  ...(pendingCardId ? { cardId: pendingCardId } : {}),
                  sessionId: sessionId ?? '',
                  teamRevisionId: '',
                  pendingTeamDraftId: draft.id,
                  pipelineId,
                  status: 'backlog',
                  policy,
                  task: task.trim(),
                  criteria: effectiveCriteria,
                  cwd: cwd.trim(),
                  ...(dockGit ? { git: dockGit } : {}),
                  triage: { confirmedAt: Date.now(), signature, verdict: activeTriage.verdict, summary: activeTriage.summary, source: activeTriage.source },
                  requireTriage: false,
                });
                if (!mounted.current) return;
                nextCardId = created?.cardId ?? nextCardId;
                setPendingCardId(nextCardId);
              } else if (!hasExternalBoard && cwd.trim() && task.trim()) {
                const existingPending = pendingItemId ? data.items.find(it => it.id === pendingItemId && !it.activeRunId && it.status === 'backlog') : null;
                const dockGit = buildDockGit();
                const savedItem = await call('save_item', {
                  ...(existingPending ? { id: existingPending.id, expectedRevision: existingPending.revision } : { expectedRevision: 0 }),
                  item: {
                    title: task.trim().slice(0, 160),
                    description: task.trim(),
                    criteria: effectiveCriteria,
                    cwd: cwd.trim(),
                    teamRevisionId: null,
                    pendingTeamDraftId: draft.id,
                    ...(workflowRevisionId ? { workflowRevisionId } : {}),
                    ...(sessionId ? { originSessionId: sessionId } : {}),
                    ...(dockGit ? { git: dockGit } : {}),
                    context: { text: '', files: [] },
                    priority: 5,
                  },
                });
                if (!mounted.current) return;
                nextItemId = savedItem?.id ?? nextItemId;
                setPendingItemId(nextItemId);
              }
              setPendingDraftId(draft.id);
              if (!criteria.trim() && effectiveCriteria) setCriteria(effectiveCriteria);
              writeDraftContext(draft.id, {
                draftId: draft.id,
                sessionId: sessionId ?? '',
                itemId: nextItemId || null,
                cardId: nextCardId || null,
                title: task.trim().slice(0, 140),
                description: task.trim(),
                criteria: effectiveCriteria,
                cwd: cwd.trim(),
                savedAt: Date.now(),
              });
              writeDockDraft(sessionId, {
                open: true,
                teamRevisionId,
                workflowRevisionId,
                pipelineId,
                columnStatus,
                policy,
                task,
                cwd,
                manualCwd: manualCwdRef.current,
                criteria: effectiveCriteria,
                triage: activeTriage,
                pendingDraftId: draft.id,
                pendingItemId: nextItemId,
                pendingCardId: nextCardId,
              });
              try { window.localStorage.setItem('teamStudio.focusDraftId', draft.id); } catch {}
              try { window.dispatchEvent(new CustomEvent('team-studio:focus-draft', { detail: { draftId: draft.id } })); } catch {}
            }
            setNotice(t('triageDraftCreatedWait'));
            openStudio();
          } catch (reason) {
            if (mounted.current) setError(humanError(reason));
          } finally {
            if (mounted.current) setCreatingDraft(false);
          }
        }
        async function submit() {
          if (!sessionId || !teamRevisionId) return;
          const effectiveCriteria = criteria.trim() || activeTriage?.suggestedCriteria || 'Проверить полноту решения и соответствие постановке задачи.';
          await work(async () => {
            const existingPending = pendingItemId ? data.items.find(it => it.id === pendingItemId && !it.activeRunId && it.status === 'backlog') : null;
            const dockGit = buildDockGit();
            const item = await call('save_item', {
              ...(existingPending ? { id: existingPending.id, expectedRevision: existingPending.revision } : { expectedRevision: 0 }),
              item: { title: task.trim().slice(0, 160), description: task.trim(), criteria: effectiveCriteria, cwd: cwd.trim(), teamRevisionId, ...(workflowRevisionId ? { workflowRevisionId } : {}), ...(dockGit ? { git: dockGit } : {}), originSessionId: sessionId, context: { text: '', files: [] }, priority: 5 },
            });
            const started = await call('start_item', { id: item.id, expectedRevision: item.revision, idempotencyKey: identifier('chat-start') });
            if (!mounted.current) return; setNotice(t('dockCreated')); resetFormDraft(); await load(); await inspect((started.run ?? started).id);
          });
        }
        async function saveToStudioBoard(startKanbanStatus = kanbanCol) {
          const effectiveCriteria = criteria.trim() || activeTriage?.suggestedCriteria || 'Проверить результат и соответствие постановке.';
          await work(async () => {
            const existingPending = pendingItemId ? data.items.find(it => it.id === pendingItemId && !it.activeRunId && it.status === 'backlog') : null;
            const dockGit = buildDockGit();
            const saved = await call('save_item', {
              ...(existingPending ? { id: existingPending.id, expectedRevision: existingPending.revision } : { expectedRevision: 0 }),
              item: {
                title: task.trim().slice(0, 160),
                description: task.trim(),
                criteria: effectiveCriteria,
                cwd: cwd.trim(),
                teamRevisionId: teamRevisionId || null,
                ...(!teamRevisionId && pendingDraftId ? { pendingTeamDraftId: pendingDraftId } : {}),
                ...(workflowRevisionId ? { workflowRevisionId } : {}),
                ...(sessionId ? { originSessionId: sessionId } : {}),
                ...(dockGit ? { git: dockGit } : {}),
                context: { text: '', files: [] },
                priority: 5,
              },
            });
            const colToMove = typeof startKanbanStatus === 'string' && startKanbanStatus.startsWith('col:') && teamRevisionId ? startKanbanStatus : '';
            if (colToMove && saved?.id) {
              await call('move_item', { id: saved.id, expectedRevision: saved.revision, status: colToMove });
            }
            if (!mounted.current) return; setNotice(`${t('dockToBoardCreated')} ${task.trim().slice(0, 80)}`); resetFormDraft(); await load();
          });
        }
        async function toBoard(backlogOnly = false) {
          await work(async () => {
            const triageMeta = activeTriage && !backlogOnly
              ? { confirmedAt: Date.now(), signature, verdict: activeTriage.verdict, summary: activeTriage.summary, source: activeTriage.source }
              : undefined;
            const dockGit = buildDockGit();
            const created = await call('card_create', {
              ...(pendingCardId ? { cardId: pendingCardId } : {}),
              sessionId: sessionId ?? '',
              teamRevisionId,
              ...(!teamRevisionId && pendingDraftId ? { pendingTeamDraftId: pendingDraftId } : {}),
              pipelineId,
              status: backlogOnly ? 'backlog' : columnStatus,
              policy,
              task: task.trim(),
              criteria: criteria.trim(),
              cwd: cwd.trim(),
              ...(dockGit ? { git: dockGit } : {}),
              ...(triageMeta ? { triage: triageMeta } : {}),
              requireTriage: Boolean(backlogOnly && teamRevisionId),
            });
            if (!mounted.current) return;
            setNotice(`${t('dockToBoardCreated')} ${created.title} (${created.cardId})`);
            resetFormDraft();
          });
        }
        if (data.readOnly || data.recoveryRequired || view?.readOnly || view?.recoveryRequired) return h('div', { className: 'tsn tsn-dock' }, h('style', null, CSS), h(StorageUnavailable, { value: view?.readOnly ? view : data, onRefresh: () => work(async () => { await load(); setView(null); }) }));
        const teamOpts = shortRevisionOptions(data, 'team');
        const hasRealTeams = (data.teamRevisions ?? []).some(r => !isSmokeFixture(r));
        const folderBase = workspaceTitle || cwd.split(/[\\/]/).filter(Boolean).at(-1) || t('empty');
        const dockWorkspaces = collectWorkspaceChoices(wsInfo.workspaces.length ? wsInfo.workspaces : (data.workspaces ?? []), data.items ?? []);
        const dockPickerKind = wsInfo.directoryPickerKind ?? data.directoryPickerKind ?? null;
        const matchedDockWs = cwd ? dockWorkspaces.find(w => normalizeClientPath(w.path) === normalizeClientPath(cwd)) : null;
        const dockBoardTasks = hasExternalBoard ? (getBoardService()?.snapshot?.()?.tasks ?? []) : [];
        const dockPrefillList = (hasExternalBoard ? dockBoardTasks : (data.items ?? []))
          .filter(it => !ITEM_SERVICE_RE.test(it?.title ?? ''))
          .sort((a, b) => Number(b?.updatedAt ?? 0) - Number(a?.updatedAt ?? 0))
          .slice(0, 25);
        function applyDockPrefill(pickedId) {
          if (!pickedId) return;
          if (hasExternalBoard) {
            const card = dockBoardTasks.find(c => c.id === pickedId);
            if (!card) return;
            const ext = card.integrations?.['team-studio'] ?? {};
            const extCwd = String(ext.cwd || dockWorkspaces.find(w => w.id === card.workspaceId)?.path || '').trim();
            setTask(String(card.prompt || card.description || card.title || '').trim());
            setCriteria(String(ext.criteria || '').trim());
            if (extCwd) { manualCwdRef.current = true; setCwd(extCwd); setWorkspaceTitle(''); setEditingCwd(false); }
            if (ext.teamRevisionId && (data.teamRevisions ?? []).some(r => r.id === ext.teamRevisionId)) setTeam(ext.teamRevisionId);
            if (ext.pipelineId) setPipelineId(ext.pipelineId);
            if (ext.policy === 'auto' || ext.policy === 'review') setPolicy(ext.policy);
            setGitWorktree(Boolean(ext.git?.enabled));
            setGitBaseRef(ext.git?.baseRef || '');
            setGitBranch('');
          } else {
            const it = (data.items ?? []).find(v => v.id === pickedId);
            if (!it) return;
            const pre = prefillItemFrom(it, data);
            setTask(pre.description || pre.title);
            setCriteria(pre.criteria);
            if (pre.cwd) { manualCwdRef.current = true; setCwd(pre.cwd); setWorkspaceTitle(''); setEditingCwd(false); }
            setTeam(pre.teamRevisionId || '');
            if (pre.workflowRevisionId) setFlow(pre.workflowRevisionId);
            setGitWorktree(Boolean(pre.git?.enabled));
            setGitBaseRef(pre.git?.baseRef || '');
            setGitBranch('');
          }
          setTriage(null);
          setPendingDraftId('');
          setPendingItemId('');
          setPendingCardId('');
          setDockBrowseData(null);
        }
        async function dockBrowseLoad(targetPath) {
          try {
            const listing = await call('browse_directory', targetPath ? { path: targetPath } : {});
            if (mounted.current) setDockBrowseData(listing);
          } catch (err) { if (mounted.current) setError(humanError(err)); }
        }
        const pipelineOptions = [
          ...BUILTIN_PIPELINES.map(p => ({ value: p.id, label: p.name })),
          ...revisions(data, 'workflow').filter(record => !presetIdForDraftId(record.draftId)).map(record => ({ value: record.id, label: `${record.workflow.name} · v${record.revision}` })),
        ];
        const workflowOptions = [{ value: '', label: t('noWorkflow') }, ...shortRevisionOptions(data, 'workflow')];
        const selectedTeamObj = (data.teamRevisions ?? []).find(r => r.id === teamRevisionId)?.team;
        const selectedKanbanCols = selectedTeamObj?.kanbanColumns ?? [];
        const effectiveDockKanbanCol = selectedKanbanCols.some(c => `col:${c.id}` === kanbanCol) ? kanbanCol : '';
        const selectedCoordMode = selectedTeamObj?.coordinatorMode ?? 'gatekeeper';
        const itemIds = new Set(data.items.filter(item => item.originSessionId === sessionId).map(item => item.id));
        const chatRuns = data.runs.filter(run => itemIds.has(run.itemId) || run.snapshot?.item?.originSessionId === sessionId).slice(0, 10);
        return h('div', { className: 'tsn tsn-dock', 'data-build': buildId }, h('style', null, CSS), h('div', { className: 'dock-card stack' },
          h('div', { className: 'row between' },
            h('div', { className: 'row' },
              button(t('dockTitle'), toggle, { 'aria-expanded': open }),
              open && h('span', { className: 'badge badge-info' }, t('triageHelperBadge'))),
            open && h('div', { className: 'row' },
              h('span', { className: 'small muted' }, t('dockContextNote')),
              button(t('dockOpenStudioBtn'), openStudio, { className: 'tsn-pill-btn' }))),
          open && h('div', { className: 'stack', 'data-dock-mode': hasExternalBoard ? 'task-board' : 'studio' },
            !hasExternalBoard && !sessionId && h('p', { className: 'error' }, t('noOrigin')),
            !hasRealTeams && !activeTriage && h('div', { className: 'tsn-callout stack' },
              h('span', { className: 'small' }, t('dockNoTeamsHint')),
              h('div', { className: 'row' },
                button(t('dockCreateTeamBtn'), openStudio),
                button(t('refresh'), () => work(async () => { await load(); await loadWorkspace(); }), { disabled: busy }))),
            error && h('p', { role: 'alert', className: 'error' }, error), notice && h('p', { role: 'status', className: 'success' }, notice),
            h('div', { className: 'tsn-pill-bar' },
              h('select', { className: 'tsn-pill-select accent', 'aria-label': t('teamVersion'), value: teamRevisionId, onChange: e => {
                const val = e.target.value;
                setTeam(val);
                if (val) {
                  setPendingDraftId('');
                  const pickedTeam = (data.teamRevisions ?? []).find(r => r.id === val)?.team;
                  if (pickedTeam?.defaultPipelineId) {
                    if (hasExternalBoard) setPipelineId(pickedTeam.defaultPipelineId);
                    else {
                      const mappedWf = mapPipelineToWorkflowRevisionId(pickedTeam.defaultPipelineId, data.workflowRevisions);
                      if (mappedWf) setFlow(mappedWf);
                    }
                  }
                }
              } },
                ...teamOpts.map(o => h('option', { key: o.value, value: o.value }, o.label)),
                h('option', { key: '__unassigned__', value: '' }, t('noTeamUnassigned'))),
              hasExternalBoard
                ? h('select', { className: 'tsn-pill-select', 'aria-label': t('dockPipeline'), value: pipelineId, onChange: e => { if (e.target.value) setPipelineId(e.target.value); } },
                    pipelineOptions.map(o => h('option', { key: o.value, value: o.value }, o.label)))
                : h('select', { className: 'tsn-pill-select', 'aria-label': t('flowVersion'), value: workflowRevisionId, onChange: e => setFlow(e.target.value) },
                    workflowOptions.map(o => h('option', { key: o.value, value: o.value }, o.label))),
              hasExternalBoard && h('select', { className: 'tsn-pill-select', 'aria-label': t('dockPolicy'), value: policy, onChange: e => { if (e.target.value) setPolicy(e.target.value); } },
                h('option', { value: 'review' }, t('dockPolicyReview')),
                h('option', { value: 'auto' }, t('dockPolicyAuto'))),
              hasExternalBoard && selectedKanbanCols.length === 0 && h('select', { className: 'tsn-pill-select', 'aria-label': t('dockColumn'), value: columnStatus, onChange: e => { if (e.target.value) setColumnStatus(e.target.value); } },
                h('option', { value: 'todo' }, t('dockTodo')),
                h('option', { value: 'backlog' }, t('dockBacklog'))),
              selectedKanbanCols.length > 0 && h('select', {
                className: 'tsn-pill-select',
                'data-dock-kanban-column': 'true',
                'aria-label': t('initialColumnLabel'),
                value: effectiveDockKanbanCol,
                onChange: e => setKanbanCol(e.target.value),
              },
              h('option', { value: '' }, t('initialColumnBacklog')),
              ...selectedKanbanCols.map(c => h('option', { key: c.id, value: `col:${c.id}` }, `▶ ${c.title} (${c.role})`))),
              selectedTeamObj && h('span', { className: 'badge' }, COORDINATOR_MODE_PRESETS[selectedCoordMode]?.badgeRu ?? selectedCoordMode),
              dockWorkspaces.length > 0
                ? h('select', {
                    className: 'tsn-pill-select',
                    'data-dock-workspace-select': 'true',
                    'aria-label': t('workspaceSelectLabel'),
                    title: cwd || '',
                    value: editingCwd ? '__custom__' : (matchedDockWs ? matchedDockWs.path : (cwd || '')),
                    onChange: e => {
                      const val = e.target.value;
                      if (val === '__custom__') { setEditingCwd(true); return; }
                      if (!val) return;
                      const found = dockWorkspaces.find(w => w.path === val);
                      manualCwdRef.current = true;
                      setCwd(val);
                      setWorkspaceTitle(found?.title ?? '');
                      setEditingCwd(false);
                      setDockBrowseData(null);
                    },
                  },
                  ...dockWorkspaces.map(w => h('option', { key: w.path, value: w.path, title: w.path }, `📁 ${w.title}${w.source === 'recent' ? ` (${t('workspaceRecentBadge')})` : ''}`)),
                  cwd && !matchedDockWs && !editingCwd && h('option', { key: '__current__', value: cwd }, `📁 ${folderBase}`),
                  h('option', { value: '__custom__' }, t('workspaceCustomOption')))
                : button(`📁 ${folderBase} ✎`, () => setEditingCwd(!editingCwd), { className: 'tsn-pill-btn', title: cwd || '' }),
              dockPickerKind === 'native' && button('📂', () => work(async () => {
                const res = await call('pick_directory', {});
                if (res?.picked && mounted.current) {
                  manualCwdRef.current = true;
                  setCwd(res.picked);
                  setWorkspaceTitle(res.title || '');
                  setEditingCwd(false);
                  if (Array.isArray(res.workspaces)) setWsInfo(cur => ({ ...cur, workspaces: res.workspaces }));
                }
              }), { className: 'tsn-pill-btn', title: t('workspaceBrowseBtn'), disabled: busy }),
              dockPickerKind === 'browse' && button('📂', () => {
                if (dockBrowseData) setDockBrowseData(null);
                else void dockBrowseLoad(cwd || undefined);
              }, { className: 'tsn-pill-btn', title: t('workspaceBrowseBtn'), disabled: busy }),
              button(gitWorktree ? '🌿 В ветке ✓' : '🌿 В ветке', () => setGitWorktree(!gitWorktree), {
                className: `tsn-pill-btn${gitWorktree ? ' selected' : ''}`,
                'data-dock-git-toggle': 'true',
                'aria-pressed': gitWorktree,
                title: t('bsGitEnable'),
              }),
              dockPrefillList.length > 0 && h('select', {
                className: 'tsn-pill-select',
                'data-dock-prefill-select': 'true',
                'aria-label': t('prefillFromExisting'),
                value: '',
                onChange: e => applyDockPrefill(e.target.value),
              },
              h('option', { value: '' }, t('dockPrefillPlaceholder')),
              ...dockPrefillList.map(it => h('option', { key: it.id, value: it.id }, `📋 ${String(it.title ?? '').slice(0, 48)}`)))),
            renderStageChain({
              pipelineId: hasExternalBoard ? pipelineId : (selectedTeamObj?.defaultPipelineId || 'preset:quick'),
              workflowRevisionId: hasExternalBoard ? '' : (workflowRevisionId || mapPipelineToWorkflowRevisionId(selectedTeamObj?.defaultPipelineId, data.workflowRevisions)),
              workflowRevisions: data.workflowRevisions,
              teamObj: selectedTeamObj,
              onCustomize: () => { try { window.dispatchEvent(new CustomEvent('team-studio:open-tab', { detail: { tab: 'workflows' } })); } catch {} openStudio(); },
            }),
            editingCwd && field(t('cwd'), cwd, v => { manualCwdRef.current = true; setCwd(v); }),
            gitWorktree && h('div', { className: 'tsn-triage-card ok row', 'data-dock-git-bar': 'true', style: { gap: '8px', padding: '6px 10px' } },
              h('span', { className: 'small', style: { fontWeight: 600 } }, '🌿 Git worktree:'),
              Array.isArray(dockGitInfo?.branches) && dockGitInfo.branches.length > 0
                ? h('select', {
                    'data-dock-git-base': 'true',
                    value: gitBaseRef || dockGitInfo.defaultBaseRef || dockGitInfo.branches[0] || '',
                    onChange: e => setGitBaseRef(e.target.value),
                    style: { width: 'auto', minWidth: '120px', padding: '4px 8px' },
                  }, ...dockGitInfo.branches.map(br => h('option', { key: br, value: br }, `от ${br}`)))
                : h('input', {
                    'data-dock-git-base': 'true',
                    value: gitBaseRef,
                    placeholder: 'база: main',
                    onChange: e => setGitBaseRef(e.target.value),
                    style: { width: '130px', padding: '4px 8px' },
                  }),
              h('input', {
                'data-dock-git-branch': 'true',
                value: gitBranch,
                placeholder: t('bsGitBranchAuto'),
                onChange: e => setGitBranch(e.target.value),
                style: { flex: '1 1 160px', minWidth: '140px', padding: '4px 8px' },
              }),
              dockGitInfo && !dockGitInfo.isGitRepo && h('span', { className: 'badge badge-warn' }, `⚠ ${t('bsGitNotRepo')}`)),
            dockBrowseData && h('div', { className: 'tsn-triage-card stack', style: { gap: '6px' } },
              h('div', { className: 'row between' },
                h('div', { className: 'row' }, ...(dockBrowseData.crumbs ?? []).map(c => button(c.name, () => dockBrowseLoad(c.path), { key: c.path, className: 'tsn-pill-btn' }))),
                h('div', { className: 'row' },
                  button(t('workspaceUseCurrentDir'), () => { manualCwdRef.current = true; setCwd(dockBrowseData.path); setWorkspaceTitle(''); setEditingCwd(false); setDockBrowseData(null); }, { className: 'primary' }),
                  button(t('close'), () => setDockBrowseData(null)))),
              h('div', { className: 'row', style: { maxHeight: '120px', overflow: 'auto' } },
                ...(dockBrowseData.entries ?? []).map(ent => button(`📁 ${ent.name}`, () => dockBrowseLoad(ent.path), { key: ent.path, className: 'tsn-pill-btn' })))),
            (pendingItemId || pendingCardId) && h('div', { className: `tsn-triage-card ${teamRevisionId && !pendingDraftId ? 'ok' : 'warn'}`, 'data-dock-deferred-card': pendingItemId || pendingCardId },
              h('div', { className: 'row between' },
                h('span', { className: 'small' }, (teamRevisionId && !pendingDraftId) ? t('dockDeferredReady') : t('dockDeferredPending')),
                button(t('dockClearDraft'), resetFormDraft, { disabled: busy, className: 'tsn-pill-btn' }))),
            h('textarea', { rows: 3, placeholder: t('dockTask'), value: task, onChange: e => setTask(e.target.value), 'aria-label': t('dockTask') }),
            h('div', { className: 'tsn-criteria-inline' },
              h('strong', null, `${t('criteria')}:`),
              h('input', { value: criteria, placeholder: t('dockCriteriaPlaceholder'), onChange: e => setCriteria(e.target.value), 'aria-label': t('criteria') })),
            activeTriage
              ? h('div', { className: `tsn-triage-card ${activeTriage.verdict === 'match' ? 'ok' : 'warn'}`, 'data-triage-helper': 'result', 'data-triage-verdict': activeTriage.verdict },
                  h('div', { className: 'row between' },
                    h('div', { className: 'row' },
                      h('span', { className: 'badge badge-info' }, activeTriage.source === 'ai' ? t('triageAiBadge') : t('triageAutoBadge')),
                      h('span', { className: `badge ${activeTriage.verdict === 'match' ? 'badge-ok' : 'badge-warn'}` }, activeTriage.verdict === 'match' ? t('triageMatchOk') : t('triageNeedCreate'))),
                    button(triaging ? t('dockTriaging') : t('triageReevaluate'), runTriage, { disabled: busy || triaging, className: 'tsn-pill-btn' })),
                  h('div', { className: 'small' }, activeTriage.summary),
                  Array.isArray(activeTriage.missingCapabilities) && activeTriage.missingCapabilities.length > 0 && h('div', { className: 'small muted' }, activeTriage.missingCapabilities.join(' · ')),
                  activeTriage.proposedTeam && h('div', { className: 'row' },
                    button(creatingDraft ? t('dockCreatingDraft') : t('dockCreateDraftBtn'), createDraftInStudio, { disabled: busy || creatingDraft, className: (activeTriage.verdict === 'create_team' || !hasRealTeams) ? 'primary' : 'tsn-pill-btn' })))
              : h('div', { className: 'tsn-triage-card', 'data-triage-helper': 'idle' },
                  h('div', { className: 'row between' },
                    h('span', { className: 'badge badge-info' }, t('triageHelperBadge')),
                    button(triaging ? t('dockTriaging') : t('triageFindBtn'), runTriage, { disabled: busy || triaging || !task.trim(), className: 'primary' })),
                  h('div', { className: 'small muted' }, task.trim() ? t('triageHelperIdleHint') : t('triageHelperEmptyHint'))),
            hasExternalBoard
              ? h('div', { className: 'row' },
                  button(t('dockStep2Confirm'), () => toBoard(false), { disabled: busy || triaging || creatingDraft || !activeTriage || !teamRevisionId || !task.trim() || !cwd.trim(), className: activeTriage && activeTriage.verdict === 'match' ? 'primary' : '' }),
                  selectedKanbanCols.length > 0 && teamRevisionId && button(t('dockKanbanSend'), () => saveToStudioBoard(effectiveDockKanbanCol || `col:${selectedKanbanCols[0].id}`), { disabled: busy || triaging || creatingDraft || !task.trim() || !cwd.trim(), 'data-dock-kanban-send': 'true' }),
                  (columnStatus === 'backlog' || !teamRevisionId) && button(teamRevisionId ? t('dockSaveBacklogOnly') : t('dockSaveUnassigned'), () => toBoard(true), { disabled: busy || triaging || creatingDraft || !task.trim() || !cwd.trim() }),
                  button(t('dockOpenBoard'), openBoardPanel),
                  (task.trim() || criteria.trim() || pendingDraftId) && button(t('dockClearDraft'), resetFormDraft, { disabled: busy }),
                  button(t('refresh'), () => work(async () => { await load(); await loadWorkspace(); }), { disabled: busy }))
              : h('div', { className: 'row' },
                  button(activeTriage ? t('dockRunTeamConfirm') : t('dockSend'), submit, { disabled: busy || triaging || creatingDraft || !sessionId || !teamRevisionId || !task.trim() || !cwd.trim(), className: activeTriage && activeTriage.verdict === 'match' ? 'primary' : '' }),
                  button(teamRevisionId ? t('dockSaveStudioBoard') : t('dockSaveUnassigned'), () => saveToStudioBoard(effectiveDockKanbanCol), { disabled: busy || triaging || creatingDraft || !task.trim() || !cwd.trim() }),
                  button(`${t('board')} ↗`, openStudioBoard),
                  (task.trim() || criteria.trim() || pendingDraftId) && button(t('dockClearDraft'), resetFormDraft, { disabled: busy }),
                  button(t('refresh'), () => work(async () => { await load(); await loadWorkspace(); if (selectedRunId.current) await inspect(selectedRunId.current, true); }), { disabled: busy })),
            !hasExternalBoard && chatRuns.map(run => button(`${run.snapshot?.item?.title ?? run.id} · ${status(run.status)}`, () => work(() => inspect(run.id)), { key: run.id, disabled: busy, className: 'list-button' })),
            !hasExternalBoard && view && h(RunViewer, { key: view.run.id, record: view.run, artifacts: view.artifacts ?? [], messages: view.messages ?? [], executions: view.executions ?? [], pendingCommands: view.pendingCommands ?? [], actions: view.actions, busy, work, refresh: async () => { await inspect(view.run.id, true); await load(); }, onClose: () => { selectedRunId.current = null; runRequest.current++; setView(null); }, onOpenSession: openSession, item: (data.items ?? []).find(it => it.id === view.run.itemId) ?? null, itemActions: data.itemActions?.[view.run.itemId] ?? null, waitingChat: data.waitingChatByItem?.[view.run.itemId] ?? null, onRunUpdated: async nextRun => { await load(); if (nextRun?.id) await inspect(nextRun.id, true); }, ...buildFixRouteProps(view.run, data, load, inspect) }))));
      }
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'team-studio' }, App));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'team-studio', order: 30, label: () => t('title') }, Icon));
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({ name: 'conversation.composer.dock', id: 'team-studio', order: 15 }, Dock));
      ctx.slots.inject('task-board.detail.section', () => ctx.slots.register({ name: 'task-board.detail.section', id: 'team-studio', order: 20 }, BoardSeats.DetailSection));
      ctx.slots.inject('task-board.card.decoration', () => ctx.slots.register({ name: 'task-board.card.decoration', id: 'team-studio', order: 20 }, BoardSeats.CardDecoration));
      if (BoardSeats.SettingsSection) {
        ctx.slots.inject('task-board.settings.section', () => ctx.slots.register({ name: 'task-board.settings.section', id: 'team-studio', order: 20 }, BoardSeats.SettingsSection));
      }
    } };
  },
});
