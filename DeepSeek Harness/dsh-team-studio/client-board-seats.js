import { BUILTIN_PIPELINES, extractStagesFromWorkflow, resolveRoleForStage } from './pipeline-recipes.js';
import { buildTriageSignature, COORDINATOR_MODE_PRESETS } from './triage-advisor.js';

export const boardSeatsText = {
  ru: {
    bsSectionTitle: 'Команда и конвейер агентов',
    bsOpenStudio: 'Конструктор команд ↗',
    bsTeam: 'Команда',
    bsSelectTeam: 'Выберите опубликованную команду',
    bsNoTeams: 'Нет опубликованных команд — создайте и опубликуйте в Team Studio',
    bsPipeline: 'Сценарий (этапы)',
    bsAttachTeam: 'Подключить команду',
    bsSaveSettings: 'Сохранить настройки',
    bsSaved: 'Настройки карточки сохранены',
    bsStartPipeline: '▶ Запустить сценарий',
    bsStopPipeline: '⏹ Остановить',
    bsOpenSession: 'Открыть сессию роли ↗',
    bsRoleMapping: 'Роли по этапам сценария',
    bsDefaultRole: 'По умолчанию',
    bsCriteria: 'Критерии приёмки',
    bsCriteriaVis: 'Видимость критериев',
    bsVisLeadOnly: 'Только тимлид (защита от подгонки)',
    bsVisAll: 'Все роли этапов',
    bsPolicy: 'Финал после команды',
    bsPolicyReview: 'На приёмку человеку → Done',
    bsPolicyAuto: 'Автоприёмка тимлидом → Done',
    bsMaxRework: 'Макс. кругов доработки',
    bsAutoStart: 'Автостарт при переводе в To Do',
    bsMemory: 'Память проекта (.dsh/PROJECT_MEMORY.md)',
    bsDependsOn: 'Зависимости (стартовать после Done у карточек)',
    bsNoOtherCards: 'Других карточек на доске пока нет',
    bsConfigToggle: 'Настройки команды, ролей и зависимостей',
    bsWaitingAnswer: 'Роль ждёт ответа пользователя',
    bsAnswerPlaceholder: 'Введите ответ для активной роли…',
    bsSendAnswer: 'Отправить ответ',
    bsStageApprovalTitle: 'Требуется согласование этапа человеком',
    bsApproveStageNote: 'Комментарий к следующему этапу (необязательно)',
    bsApproveStage: '✓ Одобрить этап и продолжить',
    bsWaitingReviewTitle: 'Результат готов — требуется приёмка',
    bsAcceptDone: '✓ Принять → Done',
    bsReworkBtn: '↩ На доработку',
    bsReworkReason: 'Что доработать (комментарий команде)',
    bsReworkStage: 'Начать доработку с этапа',
    bsArtifacts: 'Артефакты этапов',
    bsReadFull: 'Прочитать отчёт',
    bsHideFull: 'Скрыть',
    bsRetryRead: 'Повторить чтение',
    bsArtifactNotPersisted: 'Не сохранён на диск',
    bsConsults: 'Взаимодействие ролей (consult_teammate)',
    bsBlockedBy: 'Ожидает завершения зависимостей',
    bsReworkBadge: 'Доработка',
    bsReviewBadge: 'На приёмке',
    bsTokens: 'токенов',
    bsModeAnalysis: 'только анализ',
    bsModeEdit: 'правка файлов',
    bsModeTrusted: 'процессы и тесты',
    bsBadgeReadOnly: 'только чтение',
    bsBadgeGateLead: 'контроль лида',
    bsBadgeGateHuman: 'согласование',
    bsResultTitle: 'Итог команды',
    bsUnsavedHint: 'Настройки изменены',
    bsResetChanges: 'Сбросить',
    bsVerdictTitle: 'Вердикт тимлида',
    bsVerdictAccept: 'Принято',
    bsVerdictRework: 'На доработку',
    bsAutoReworkStage: 'Начать доработку с этапа: автоматически',
    bsCardStatus_backlog: 'Входящие',
    bsCardStatus_todo: 'К запуску',
    bsCardStatus_running: 'В работе',
    bsCardStatus_in_progress: 'В работе',
    bsCardStatus_done: '✓ Готово',
    bsCardStatus_failed: 'Ошибка',
    bsCardStatus_blocked: 'Заблокировано',
    bsFinalStepReview: 'Приёмка',
    bsFinalStepHuman: 'Человек на доске',
    bsRoundCounter: 'Раунд доработок',
    bsAnswerReady: 'Ответ получен',
    bsTriageEvaluate: '✨ 1. Оценить задачу диспетчером',
    bsTriageEvaluating: '⏳ Диспетчер анализирует задачу…',
    bsTriageReevaluate: '↻ Переоценить',
    bsTriageConfirmAttach: '✓ 2. Подтвердить и подключить команду',
    bsTriageConfirmStart: '✓ 2. Подтвердить и запустить конвейер',
    bsTriageCreateDraft: '✨ Создать черновик в Team Studio →',
    bsTriageCreatingDraft: 'Создаём черновик…',
    bsTriageVerifiedPill: '✓ Проверено диспетчером',
    bsTriageRequiredHint: 'Перед подключением и первым запуском диспетчер проверяет права и роли команды под задачу.',
    bsTriageDraftWait: 'Черновик открыт в Team Studio. После публикации здесь автоматически подставится новая версия.',
    bsTriageMatchBadge: '✓ Команда подходит',
    bsTriageNeedCreateBadge: '⚠ Нужна новая команда',
    bsWaitingTriage: 'Ждёт ИИ-триажа',
    bsQueuedWip: 'Очередь WIP',
    bsOpenChat: 'Чат модели',
    bsOpenStageChat: 'Чат этапа',
    bsApprovalTitle: 'Требуется подтверждение инструмента в чате',
    bsApprovalHint: 'Модель приостановлена перед вызовом защищённого действия. Откройте чат сессии, чтобы подтвердить или отклонить.',
    bsApprovalJumpBtn: 'Открыть чат и подтвердить',
    bsWipQueuedTitle: 'Карточка ждёт свободный слот WIP',
    bsWipQueuedHint: 'Запуск начнётся автоматически в порядке очереди, как только освободится слот.',
    bsWipCwdConflictHint: 'Другая пишущая карточка сейчас работает в этой рабочей папке. Дождитесь завершения или включите изолированную ветку Git worktree.',
    bsWipForceStart: 'Запустить вне очереди',
    bsProjectWipLabel: 'WIP проекта',
    bsTeamWipLabel: 'WIP команды',
    bsWipUnlimited: '∞ (без лимита)',
    bsSettingsWipTitle: 'Team Studio · Лимиты WIP по проектам',
    bsSettingsWipDesc: 'Ограничивает число одновременно выполняемых карточек по каждому проекту. Лимит по команде задаётся в Team Studio → Команды → Лимиты.',
    bsSettingsNoProjects: 'На доске пока нет карточек с проектами.',
    bsAwaitingTeamPublish: 'Ждёт публикации команды',
    bsAwaitingTeamSelect: 'Команда не выбрана',
    bsCloneCard: '⧉ На основе',
    bsClonedNotice: 'Создана копия во «Входящих»:',
    bsGitTitle: 'Git-репозиторий и изолированная ветка (worktree)',
    bsGitEnable: 'Разрабатывать в отдельной ветке (git worktree — для параллельных карточек)',
    bsGitRepoRoot: 'Путь к Git-репозиторию',
    bsGitBaseRef: 'Базовая ветка (откуда почковать)',
    bsGitBranch: 'Имя ветки карточки (необязательно)',
    bsGitBranchAuto: 'Авто: ts-<id>-<название>',
    bsGitAutoCommit: 'Авто-коммит незафиксированных правок в ветку',
    bsGitCleanupDone: 'Удалять папку worktree после Done (оставляя ветку для merge)',
    bsGitNotRepo: 'Папка не является Git-репозиторием',
    bsGitCopyMerge: '📋 Скопировать промпт для вливания ветки',
    bsGitCopiedMerge: 'Промпт для вливания ветки скопирован в буфер обмена',
    bsGitCleanupBtn: '🧹 Убрать папку worktree',
    bsGitCleanedNotice: 'Папка worktree удалена, ветка сохранена в репозитории',
    bsGitWtRemoved: 'worktree очищен · ветка сохранена',
    bsCheckGateBadge: '⚙ Проверка',
    bsCheckPassBadge: '✓ Проверка OK',
    bsCheckFailBadge: '✗ Ошибка проверки',
    bsGitCleanupCommand: 'Команда очистки после удаления worktree (необязательно)',
    bsGitCleanupCmdPlaceholder: 'Напр.: docker compose down --volumes или ./scripts/cleanup.sh',
    bsGitCleanupHelp: 'Выполняется в корне основного репозитория после удаления папки worktree (требуется политика «Доверенные процессы»). Переменные: DSH_REPO_ROOT, DSH_WORKTREE_PATH, DSH_CARD_BRANCH, DSH_CARD_ID.',
    bsGitCleanupOk: '✓ Очистка OK',
    bsGitCleanupFail: '⚠ Ошибка очистки',
    bsGitCleanupTimeout: 'Таймаут очистки (сек)',
    bsOutputSummary: 'Вывод команды',
    bsTimeoutShort: 'таймаут',
    bsTrustedExecPolicyWarn: '⚠ Команды проверки и очистки выполняются только для команд с политикой «Доверенные процессы».',
    bsAcceptAnywayWarn: 'Автоматическая проверка не пройдена — рекомендуется отправить на доработку или проверить лог перед приёмкой.',
    bsLeadAcceptBadge: 'Тимлид: accept',
    bsChatShort: 'чат',
    bsActiveCountLabel: 'активных',
    bsMaxShort: 'макс.',
    bsAiDispatcher: 'ИИ-диспетчер',
    bsAutoTriage: 'Авто-триаж',
    bsPhaseWaitAnswer: '💬 Ждёт ответа',
    bsPhaseWaitApproval: '⚠ Подтвердите',
    bsPhaseWaitStageApproval: '✋ Согласуйте этап',
    bsPhaseBlockedDeps: 'Ждёт зависимостей',
    bsPhaseLeadPlan: 'План лида',
    bsPhaseLeadSynthesis: 'Синтез лида',
    bsPhaseLeadGate: 'Проверка лида',
    bsPhaseStage: 'Этап',
    bsPhaseStopped: 'Остановлено',
    bsPhaseFailed: 'Ошибка',
    bsCommitsShort: 'комм.',
    bsFilesShort: 'файл.',
    bsTriagePublishedReady: 'Опубликована новая команда',
    bsCanConfirmStart: 'Можно подтверждать запуск.',
  },
  en: {
    bsSectionTitle: 'Agent team & pipeline',
    bsOpenStudio: 'Open Team Studio ↗',
    bsTeam: 'Team',
    bsSelectTeam: 'Select published team',
    bsNoTeams: 'No published teams yet — create and publish one in Team Studio',
    bsPipeline: 'Stage scenario',
    bsAttachTeam: 'Attach team',
    bsSaveSettings: 'Save card settings',
    bsSaved: 'Card settings saved',
    bsStartPipeline: '▶ Start pipeline',
    bsStopPipeline: '⏹ Stop',
    bsOpenSession: 'Open role session ↗',
    bsRoleMapping: 'Role assignment per stage',
    bsDefaultRole: 'Default',
    bsCriteria: 'Acceptance criteria',
    bsCriteriaVis: 'Criteria visibility',
    bsVisLeadOnly: 'Lead only (anti-gaming)',
    bsVisAll: 'All stage roles',
    bsPolicy: 'Completion policy',
    bsPolicyReview: 'Human review → Done',
    bsPolicyAuto: 'Lead auto-accept → Done',
    bsMaxRework: 'Max rework rounds',
    bsAutoStart: 'Auto-start on To Do',
    bsMemory: 'Project memory (.dsh/PROJECT_MEMORY.md)',
    bsDependsOn: 'Dependencies (wait until Done)',
    bsNoOtherCards: 'No other cards on this board yet',
    bsConfigToggle: 'Team, stage roles, criteria & dependencies',
    bsWaitingAnswer: 'Role is waiting for your answer',
    bsAnswerPlaceholder: 'Type an answer for the active role…',
    bsSendAnswer: 'Send answer',
    bsStageApprovalTitle: 'Human stage approval required',
    bsApproveStageNote: 'Optional note for next stage',
    bsApproveStage: '✓ Approve stage & continue',
    bsWaitingReviewTitle: 'Work complete — awaiting review',
    bsAcceptDone: '✓ Accept → Done',
    bsReworkBtn: '↩ Send to rework',
    bsReworkReason: 'Rework instructions',
    bsReworkStage: 'Restart from stage',
    bsArtifacts: 'Stage artifacts',
    bsReadFull: 'Read report',
    bsHideFull: 'Hide',
    bsRetryRead: 'Retry read',
    bsArtifactNotPersisted: 'Not persisted on disk',
    bsConsults: 'Teammate consultations',
    bsBlockedBy: 'Waiting for dependencies',
    bsReworkBadge: 'Rework',
    bsReviewBadge: 'In review',
    bsTokens: 'tokens',
    bsModeAnalysis: 'analysis only',
    bsModeEdit: 'project edit',
    bsModeTrusted: 'trusted exec',
    bsBadgeReadOnly: 'read-only',
    bsBadgeGateLead: 'lead gate',
    bsBadgeGateHuman: 'approval',
    bsResultTitle: 'Team summary',
    bsUnsavedHint: 'Unsaved settings',
    bsResetChanges: 'Reset',
    bsVerdictTitle: 'Lead verdict',
    bsVerdictAccept: 'Accepted',
    bsVerdictRework: 'Rework',
    bsAutoReworkStage: 'Restart from stage: pipeline default',
    bsCardStatus_backlog: 'Backlog',
    bsCardStatus_todo: 'To Do',
    bsCardStatus_running: 'In progress',
    bsCardStatus_in_progress: 'In progress',
    bsCardStatus_done: '✓ Done',
    bsCardStatus_failed: 'Failed',
    bsCardStatus_blocked: 'Blocked',
    bsFinalStepReview: 'Review',
    bsFinalStepHuman: 'Human review',
    bsRoundCounter: 'Rework round',
    bsAnswerReady: 'Answered',
    bsTriageEvaluate: '✨ 1. Evaluate with Dispatcher',
    bsTriageEvaluating: '⏳ Dispatcher analyzing task…',
    bsTriageReevaluate: '↻ Re-evaluate',
    bsTriageConfirmAttach: '✓ 2. Confirm & attach team',
    bsTriageConfirmStart: '✓ 2. Confirm & start pipeline',
    bsTriageCreateDraft: '✨ Create draft in Team Studio →',
    bsTriageCreatingDraft: 'Creating draft…',
    bsTriageVerifiedPill: '✓ Verified by Dispatcher',
    bsTriageRequiredHint: 'Before attaching or first start, Dispatcher verifies that the team policy and roles fit this task.',
    bsTriageDraftWait: 'Draft opened in Team Studio. Once published, the new revision will auto-select here.',
    bsTriageMatchBadge: '✓ Team fits',
    bsTriageNeedCreateBadge: '⚠ New team needed',
    bsWaitingTriage: 'Waiting for AI triage',
    bsQueuedWip: 'Queued (WIP)',
    bsOpenChat: 'Model chat',
    bsOpenStageChat: 'Stage chat',
    bsApprovalTitle: 'Tool approval required in chat',
    bsApprovalHint: 'The model paused before running a guarded action. Open the session chat to allow or deny.',
    bsApprovalJumpBtn: 'Open chat to approve',
    bsWipQueuedTitle: 'Card queued by WIP limit',
    bsWipQueuedHint: 'Execution will start automatically in FIFO order when a WIP slot opens.',
    bsWipCwdConflictHint: 'Another write-capable card is currently active in this working directory. Wait until it finishes or enable an isolated Git worktree branch.',
    bsWipForceStart: 'Start anyway',
    bsProjectWipLabel: 'Project WIP',
    bsTeamWipLabel: 'Team WIP',
    bsWipUnlimited: '∞ (unlimited)',
    bsSettingsWipTitle: 'Team Studio · Project WIP limits',
    bsSettingsWipDesc: 'Limits concurrently running cards per project. Per-team limits are configured in Team Studio → Teams → Limits.',
    bsSettingsNoProjects: 'No project cards on the board yet.',
    bsAwaitingTeamPublish: 'Awaiting team publication',
    bsAwaitingTeamSelect: 'Team not selected',
    bsCloneCard: '⧉ Duplicate with team',
    bsClonedNotice: 'Created copy in Backlog:',
    bsGitTitle: 'Git repository & isolated branch (worktree)',
    bsGitEnable: 'Develop in an isolated Git worktree branch (parallel execution)',
    bsGitRepoRoot: 'Git repository path',
    bsGitBaseRef: 'Base branch / ref',
    bsGitBranch: 'Card branch name (optional)',
    bsGitBranchAuto: 'Auto: ts-<id>-<slug>',
    bsGitAutoCommit: 'Auto-commit uncommitted edits to card branch',
    bsGitCleanupDone: 'Remove worktree folder on Done (keep branch for merge)',
    bsGitNotRepo: 'Directory is not a Git repository',
    bsGitCopyMerge: '📋 Copy merge prompt for chat',
    bsGitCopiedMerge: 'Merge prompt copied to clipboard',
    bsGitCleanupBtn: '🧹 Clean up worktree folder',
    bsGitCleanedNotice: 'Worktree folder removed, Git branch preserved',
    bsGitWtRemoved: 'worktree cleaned · branch kept',
    bsCheckGateBadge: '⚙ Check',
    bsCheckPassBadge: '✓ Check OK',
    bsCheckFailBadge: '✗ Check failed',
    bsGitCleanupCommand: 'Cleanup command after worktree removal (optional)',
    bsGitCleanupCmdPlaceholder: 'e.g. docker compose down --volumes or ./scripts/cleanup.sh',
    bsGitCleanupHelp: 'Runs in the main repository root after the worktree folder is removed (requires "Trusted processes" policy). Env: DSH_REPO_ROOT, DSH_WORKTREE_PATH, DSH_CARD_BRANCH, DSH_CARD_ID.',
    bsGitCleanupOk: '✓ Cleanup OK',
    bsGitCleanupFail: '⚠ Cleanup failed',
    bsGitCleanupTimeout: 'Cleanup timeout (sec)',
    bsOutputSummary: 'Command output',
    bsTimeoutShort: 'timeout',
    bsTrustedExecPolicyWarn: '⚠ Check and cleanup commands only execute for teams with policy "Trusted processes".',
    bsAcceptAnywayWarn: 'Automated check failed — send to rework or review the check log before accepting.',
    bsLeadAcceptBadge: 'Lead: accept',
    bsChatShort: 'chat',
    bsActiveCountLabel: 'active',
    bsMaxShort: 'max',
    bsAiDispatcher: 'AI Dispatcher',
    bsAutoTriage: 'Auto-triage',
    bsPhaseWaitAnswer: '💬 Waiting for reply',
    bsPhaseWaitApproval: '⚠ Approve tool',
    bsPhaseWaitStageApproval: '✋ Approve stage',
    bsPhaseBlockedDeps: 'Waiting on deps',
    bsPhaseLeadPlan: 'Lead plan',
    bsPhaseLeadSynthesis: 'Lead synthesis',
    bsPhaseLeadGate: 'Lead gate',
    bsPhaseStage: 'Stage',
    bsPhaseStopped: 'Stopped',
    bsPhaseFailed: 'Failed',
    bsCommitsShort: 'comm.',
    bsFilesShort: 'files',
    bsTriagePublishedReady: 'Published new team',
    bsCanConfirmStart: 'Ready to confirm start.',
  },
};

export function buildClientMergePrompt({ title = '', cardId = '', git = {}, summary = '' } = {}) {
  const repoRoot = git?.repoRoot || '';
  const branch = git?.branch || '';
  const baseRef = git?.baseRef || 'main';
  const baseShort = git?.baseSha ? String(git.baseSha).slice(0, 10) : '';
  const headShort = git?.headSha ? String(git.headSha).slice(0, 10) : '';
  return [
    `Нужно проверить и влить готовую ветку разработки карточки${cardId ? ` ${cardId}` : ''}${title ? ` («${title}»)` : ''}.`,
    repoRoot ? `- Репозиторий: \`${repoRoot}\`` : '',
    branch ? `- Ветка разработки: \`${branch}\`${headShort ? ` (HEAD \`${headShort}\`, коммитов: ${git.commitsAhead ?? 0})` : ''}` : '',
    `- Целевая базовая ветка: \`${baseRef}\`${baseShort ? ` (отпочкована от \`${baseShort}\`)` : ''}`,
    summary ? `\nКраткий итог команды:\n${String(summary).trim().slice(0, 1200)}` : '',
    branch ? `\nПроверь \`git log ${baseRef}..${branch}\` и \`git diff ${baseRef}...${branch}\`, убедись в отсутствии конфликтов и слей ветку \`${branch}\` в \`${baseRef}\`.` : '',
  ].filter(Boolean).join('\n');
}

export function copyTextToClipboard(text) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => false);
    }
  } catch {}
  return Promise.resolve(false);
}

const DRAFT2_BOARD_CSS = `
:root, [data-dsh-taskboard-view] {
  --ts-bs-accent: var(--dsw-alias-brand-primary, #2563eb);
  --ts-bs-ok: var(--dsw-alias-state-success-primary, #059669);
  --ts-bs-warn: var(--dsw-alias-state-warning-primary, #b45309);
  --ts-bs-err: var(--dsw-alias-state-error-primary, #dc2626);
  --ts-bs-muted: var(--dsw-alias-label-secondary, #6b7280);
}
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]),
[data-ds-dark-theme]:not([data-ds-dark-theme="false"]),
[data-theme="dark"] {
  --ts-bs-accent: var(--dsw-alias-brand-primary, #60a5fa);
  --ts-bs-ok: var(--dsw-alias-state-success-primary, #34d399);
  --ts-bs-warn: var(--dsw-alias-state-warning-primary, #fbbf24);
  --ts-bs-err: var(--dsw-alias-state-error-primary, #f87171);
  --ts-bs-muted: var(--dsw-alias-label-secondary, #94a3b8);
}
@media (min-width: 720px) {
  [data-dsh-taskboard-view] [data-state]:has(> [role="dialog"] [data-ts-detail]) {
    justify-content: flex-end !important;
    align-items: stretch !important;
    background: rgba(0, 0, 0, 0.16) !important;
  }
  [data-dsh-taskboard-view] [role="dialog"]:has([data-ts-detail]) {
    width: min(680px, 60vw, 96vw) !important;
    min-width: min(420px, 92vw) !important;
    height: 100vh !important;
    max-height: 100vh !important;
    border-radius: 14px 0 0 14px !important;
    border-top: 0 !important;
    border-right: 0 !important;
    border-bottom: 0 !important;
  }
}
[data-dsh-taskboard-view] [data-detail-layout="columns"]:has([data-ts-detail]) {
  grid-template-columns: minmax(0, 1fr) !important;
}
[data-dsh-taskboard-view] [data-detail-column="content"] > [data-ts-detail] {
  order: -1;
  margin-top: 0 !important;
}
`;

const CARD_DECORATION_CSS = `
:root, [data-dsh-taskboard-view] {
  --ts-bs-accent: var(--dsw-alias-brand-primary, #2563eb);
  --ts-bs-ok: var(--dsw-alias-state-success-primary, #059669);
  --ts-bs-warn: var(--dsw-alias-state-warning-primary, #b45309);
  --ts-bs-err: var(--dsw-alias-state-error-primary, #dc2626);
  --ts-bs-muted: var(--dsw-alias-label-secondary, #6b7280);
}
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]),
[data-ds-dark-theme]:not([data-ds-dark-theme="false"]),
[data-theme="dark"] {
  --ts-bs-accent: var(--dsw-alias-brand-primary, #60a5fa);
  --ts-bs-ok: var(--dsw-alias-state-success-primary, #34d399);
  --ts-bs-warn: var(--dsw-alias-state-warning-primary, #fbbf24);
  --ts-bs-err: var(--dsw-alias-state-error-primary, #f87171);
  --ts-bs-muted: var(--dsw-alias-label-secondary, #94a3b8);
}
[data-dsh-taskboard-view] [data-dsh-part="card"] span:has(> [data-ts-card-decoration]) {
  display: flex !important;
  flex: 1 1 100% !important;
  width: 100% !important;
  max-width: 100% !important;
  min-width: 0 !important;
  box-sizing: border-box !important;
}
[data-dsh-taskboard-view] [data-dsh-part="card"] > span:has(> span > [data-ts-card-decoration]) {
  flex-wrap: wrap !important;
  min-width: 0 !important;
}
`;

function ensureCardDecorationStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById('ts-card-decoration-css')) return;
  const styleEl = document.createElement('style');
  styleEl.id = 'ts-card-decoration-css';
  styleEl.textContent = CARD_DECORATION_CSS;
  document.head.appendChild(styleEl);
}

const BOX = {
  background: 'var(--dsw-alias-bg-base, Canvas)',
  border: '1px solid rgba(37,99,235,0.32)',
  borderTop: '3px solid var(--ts-bs-accent, #2563eb)',
  borderRadius: '12px',
  padding: '14px 16px',
  marginTop: '12px',
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
  fontSize: '13px',
  boxShadow: '0 4px 14px rgba(37,99,235,0.07)',
  color: 'var(--dsw-alias-label-primary, inherit)',
};

const PILL = (
  bg = 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.12))',
  fg = 'var(--dsw-alias-label-primary, inherit)',
  border = '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))',
) => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '5px',
  padding: '2px 8px',
  borderRadius: '999px',
  fontSize: '11px',
  lineHeight: '16px',
  background: bg,
  color: fg,
  border,
  fontWeight: 500,
  maxWidth: '100%',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  boxSizing: 'border-box',
});

const BTN = (kind = 'secondary') => {
  const mode = kind === true || kind === 'primary' ? 'primary' : kind === 'danger' ? 'danger' : 'secondary';
  if (mode === 'primary') {
    return {
      padding: '6px 13px',
      borderRadius: '8px',
      border: '1px solid #1d4ed8',
      background: 'linear-gradient(180deg, #3b82f6, #2563eb)',
      color: '#ffffff',
      cursor: 'pointer',
      fontSize: '12px',
      fontWeight: 600,
      boxShadow: '0 2px 6px rgba(37,99,235,0.24)',
    };
  }
  if (mode === 'danger') {
    return {
      padding: '6px 12px',
      borderRadius: '7px',
      border: '1px solid var(--dsw-alias-state-error-primary, #dc2626)',
      background: 'var(--dsw-alias-bg-layer-2, transparent)',
      color: 'var(--dsw-alias-state-error-primary, #dc2626)',
      cursor: 'pointer',
      fontSize: '12px',
      fontWeight: 500,
    };
  }
  return {
    padding: '6px 12px',
    borderRadius: '7px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
    background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.08))',
    color: 'var(--dsw-alias-label-primary, inherit)',
    cursor: 'pointer',
    fontSize: '12px',
    fontWeight: 500,
  };
};

const INPUT = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '7px 10px',
  borderRadius: '7px',
  border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32))',
  background: 'var(--dsw-alias-bg-base, Canvas)',
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  font: 'inherit',
};

const TEXT_ERROR = { color: 'var(--ts-bs-err, #dc2626)', fontSize: '12px' };
const TEXT_SUCCESS = { color: 'var(--ts-bs-ok, #059669)', fontSize: '12px' };

const policyModeLabel = (mode, t) => {
  if (mode === 'analysis') return t('bsModeAnalysis');
  if (mode === 'project-edit') return t('bsModeEdit');
  if (mode === 'trusted-exec' || mode === 'trusted') return t('bsModeTrusted');
  return String(mode ?? '');
};

const cardStatusLabel = (status, t) => {
  const key = `bsCardStatus_${String(status ?? '').toLowerCase()}`;
  const translated = t(key);
  return translated && translated !== key ? translated : String(status ?? '');
};

const normalizeCwdString = (raw) => {
  const trimmed = String(raw ?? '').trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const slashed = trimmed.replace(/\\/g, '/');
  return /^[A-Za-z]:/.test(slashed) ? slashed.toLowerCase() : slashed;
};

const resolveClientProjectKey = ({ workspaceId = '', cwd = '', catalog = {} } = {}) => {
  if (workspaceId && catalog?.wip?.workspaceProjectKeys?.[workspaceId]) {
    return catalog.wip.workspaceProjectKeys[workspaceId];
  }
  const norm = normalizeCwdString(cwd);
  if (norm) return `cwd:${norm}`;
  return workspaceId ? `ws:${workspaceId}` : '';
};

const phaseBadgeText = (run, t) => {
  if (!run?.phase) return null;
  if (run.phase === 'queued_wip') {
    return {
      text: run.wipReason || t('bsQueuedWip'),
      bg: 'rgba(107,114,128,0.16)',
      dot: 'var(--ts-bs-muted, #6b7280)',
      border: '1px solid rgba(107,114,128,0.34)',
      kind: 'queue',
    };
  }
  if (run.phase === 'waiting_triage') {
    return {
      text: t('bsWaitingTriage'),
      bg: 'rgba(217,119,6,0.18)',
      dot: 'var(--ts-bs-warn, #d97706)',
      border: '1px solid rgba(217,119,6,0.40)',
      attention: true,
    };
  }
  if (run.phase === 'waiting_answer') {
    return {
      text: t('bsPhaseWaitAnswer'),
      bg: 'rgba(217,119,6,0.20)',
      dot: 'var(--ts-bs-warn, #d97706)',
      border: '1px solid rgba(217,119,6,0.46)',
      attention: true,
      urgent: true,
    };
  }
  if (run.phase === 'waiting_approval') {
    const toolLabel = run.waitingDetail?.tool ? `: ${run.waitingDetail.tool}` : '';
    return {
      text: `${t('bsPhaseWaitApproval')}${toolLabel}`,
      bg: 'rgba(217,119,6,0.22)',
      dot: 'var(--ts-bs-warn, #d97706)',
      border: '1px solid rgba(217,119,6,0.52)',
      attention: true,
      urgent: true,
    };
  }
  if (run.phase === 'waiting_stage_approval') {
    return {
      text: t('bsPhaseWaitStageApproval'),
      bg: 'rgba(217,119,6,0.20)',
      dot: 'var(--ts-bs-warn, #d97706)',
      border: '1px solid rgba(217,119,6,0.46)',
      attention: true,
      urgent: true,
    };
  }
  if (run.phase === 'waiting_review' || run.reviewPending) {
    return {
      text: t('bsReviewBadge'),
      bg: 'rgba(37,99,235,0.16)',
      dot: 'var(--ts-bs-accent, #2563eb)',
      border: '1px solid rgba(37,99,235,0.38)',
      attention: true,
    };
  }
  if (run.phase === 'blocked_by_dependencies') {
    return {
      text: t('bsPhaseBlockedDeps'),
      bg: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.16))',
      dot: 'var(--ts-bs-muted, #6b7280)',
      border: '1px solid transparent',
    };
  }
  if (run.phase === 'lead_plan') {
    return {
      text: t('bsPhaseLeadPlan'),
      bg: 'rgba(37,99,235,0.16)',
      dot: 'var(--ts-bs-accent, #2563eb)',
      border: '1px solid transparent',
    };
  }
  if (run.phase === 'lead_synthesis') {
    return {
      text: t('bsPhaseLeadSynthesis'),
      bg: 'rgba(37,99,235,0.16)',
      dot: 'var(--ts-bs-accent, #2563eb)',
      border: '1px solid transparent',
    };
  }
  if (run.phase === 'check_gate') {
    return {
      text: t('bsCheckGateBadge'),
      bg: 'rgba(37,99,235,0.16)',
      dot: 'var(--ts-bs-accent, #2563eb)',
      border: '1px solid transparent',
    };
  }
  if (run.phase === 'lead_gate') {
    return {
      text: t('bsPhaseLeadGate'),
      bg: 'rgba(37,99,235,0.16)',
      dot: 'var(--ts-bs-accent, #2563eb)',
      border: '1px solid transparent',
    };
  }
  if (run.phase === 'running' && run.active) {
    const idx = Number(run.stageIndex ?? 0) + 1;
    const total = Number(run.stageCount ?? 1);
    return {
      text: `${t('bsPhaseStage')} ${idx}/${total}${run.activeRole ? ` · ${run.activeRole}` : ''}`,
      bg: 'rgba(16,185,129,0.16)',
      dot: 'var(--ts-bs-ok, #10b981)',
      border: '1px solid transparent',
    };
  }
  if (run.phase === 'stopped') {
    return {
      text: t('bsPhaseStopped'),
      bg: 'rgba(220,38,38,0.14)',
      dot: 'var(--ts-bs-err, #dc2626)',
      border: '1px solid rgba(220,38,38,0.32)',
    };
  }
  if (run.phase === 'failed' || run.phase === 'error') {
    return {
      text: t('bsPhaseFailed'),
      bg: 'rgba(220,38,38,0.14)',
      dot: 'var(--ts-bs-err, #dc2626)',
      border: '1px solid rgba(220,38,38,0.36)',
    };
  }
  return null;
};

export function createBoardSeats({ React, h, t, call, getBoardService, openSession, openStudio, preserveActivePanelDuring }) {
  const TerminalIcon = ({ size = 12 } = {}) =>
    h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.75,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('polyline', { points: '4 5 7.5 8 4 11' }),
      h('line', { x1: 8.5, y1: 11, x2: 12, y2: 11 }),
    );

  function useBoardSnapshot() {
    const svc = getBoardService?.();
    const [snap, setSnap] = React.useState(() => svc?.snapshot?.() ?? { tasks: [], extensions: {} });
    React.useEffect(() => {
      const currentSvc = getBoardService?.();
      if (!currentSvc) return undefined;
      setSnap(currentSvc.snapshot?.() ?? { tasks: [], extensions: {} });
      return currentSvc.subscribe?.((next) => setSnap(next ?? currentSvc.snapshot?.() ?? { tasks: [], extensions: {} }));
    }, [svc]);
    return snap;
  }

  function CardDecoration({ task }) {
    ensureCardDecorationStyles();
    const snap = useBoardSnapshot();
    const ext = task?.integrations?.['team-studio'];
    if (!ext?.teamRevisionId) {
      if (!ext?.pendingTeamDraftId) return null;
      return h(
        'div',
        {
          'data-ts-card-decoration': 'true',
          'data-ts-card-pending-team': ext.pendingTeamDraftId,
          style: { display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '6px', width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box' },
        },
        h('span', { style: PILL('rgba(245,158,11,0.16)', 'var(--ts-bs-warn, #b45309)', '1px solid rgba(245,158,11,0.40)') }, `⏳ ${t('bsAwaitingTeamPublish')}`),
      );
    }
    const catalog = snap?.extensions?.['team-studio'] ?? {};
    const team = (catalog.teams ?? []).find((item) => item.id === ext.teamRevisionId);
    const pipeline = ([...(catalog.pipelines ?? BUILTIN_PIPELINES)]).find((item) => item.id === (ext.pipelineId || 'preset:quick'));
    const run = ext.run ?? {};
    const unmetDeps = (Array.isArray(ext.dependsOn) ? ext.dependsOn : [])
      .map((depId) => (snap?.tasks ?? []).find((item) => item.id === depId))
      .filter((depTask) => depTask && depTask.status !== 'done');
    const totalStages = Number(run.stageCount ?? (Array.isArray(pipeline?.stages) ? pipeline.stages.length : 0));
    const currentIdx = Number(run.stageIndex ?? -1);
    const currentStageObj = Array.isArray(pipeline?.stages) && currentIdx >= 0 ? pipeline.stages[currentIdx] : null;
    const stageTitle = run.stageTitle || currentStageObj?.title || '';
    const isWaitPhase =
      run.reviewPending ||
      run.phase === 'waiting_review' ||
      run.phase === 'waiting_stage_approval' ||
      run.phase === 'waiting_answer' ||
      run.phase === 'waiting_approval';
    const showProgress = totalStages >= 1;
    const badge = phaseBadgeText(run, t);
    const stageChip =
      currentIdx >= 0 && totalStages >= 1 && stageTitle && run.phase !== 'running'
        ? `${currentIdx + 1}/${totalStages} · ${stageTitle}`
        : null;
    const targetSessionId = run.activeSessionId || run.lastSessionId || '';
    const targetSessionRole = run.activeRole || run.lastSessionRole || '';
    const needsHighlight = Boolean(badge?.attention || badge?.urgent);
    const cardBranch = run.git?.branch || (ext.git?.enabled ? (ext.git.branch || 'worktree') : '');
    const cardCommits = Number(run.git?.commitsAhead ?? 0);

    return h(
      'div',
      {
        'data-ts-card-decoration': 'true',
        ...(needsHighlight ? { 'data-ts-card-attention': String(run.phase || 'waiting') } : {}),
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '5px',
          marginTop: '6px',
          width: '100%',
          maxWidth: '100%',
          minWidth: 0,
          boxSizing: 'border-box',
          ...(badge?.urgent
            ? {
                padding: '6px 7px',
                borderRadius: '8px',
                background: 'rgba(217,119,6,0.08)',
                border: '1px solid rgba(217,119,6,0.36)',
              }
            : {}),
        },
      },
      (badge || stageChip || cardBranch || unmetDeps.length > 0 || (run.reviewPending && run.leadVerdict?.decision === 'accept') || Number(run.reworkRound ?? 0) > 0 || targetSessionId) &&
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px', flexWrap: 'wrap', width: '100%', maxWidth: '100%', minWidth: 0 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap', flex: '1 1 auto', minWidth: 0, maxWidth: '100%' } },
            ...unmetDeps.slice(0, 2).map((dep) =>
              h('span', { key: dep.id, style: PILL('rgba(245,158,11,0.16)', 'var(--ts-bs-warn, #b45309)', '1px solid rgba(245,158,11,0.38)') }, `⏳ ${String(dep.title || dep.id).slice(0, 22)}`),
            ),
            badge &&
              h(
                'span',
                {
                  style: PILL(
                    badge.bg ?? 'rgba(37,99,235,0.14)',
                    'var(--dsw-alias-label-primary, inherit)',
                    badge.border ?? '1px solid transparent',
                  ),
                },
                h('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: badge.dot, display: 'inline-block' } }),
                badge.text,
              ),
            stageChip &&
              h(
                'span',
                { style: PILL('var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.10))', 'var(--dsw-alias-label-secondary, inherit)') },
                stageChip,
              ),
            cardBranch &&
              h(
                'span',
                {
                  'data-ts-card-branch': cardBranch,
                  title: run.git?.repoRoot ? `${run.git.repoRoot} · ${cardBranch}` : cardBranch,
                  style: PILL('rgba(16,185,129,0.13)', 'var(--ts-bs-ok, #059669)', '1px solid rgba(16,185,129,0.34)'),
                },
                `🌿 ${cardBranch.length > 24 ? `${cardBranch.slice(0, 22)}…` : cardBranch}${cardCommits > 0 ? ` +${cardCommits}` : ''}`,
              ),
            run.checkResult && run.checkResult.ok === false &&
              h(
                'span',
                { style: PILL('rgba(220,38,38,0.16)', 'var(--ts-bs-err, #dc2626)', '1px solid rgba(220,38,38,0.40)') },
                run.checkResult.timedOut ? `${t('bsCheckFailBadge')} (${t('bsTimeoutShort')})` : t('bsCheckFailBadge'),
              ),
            run.reviewPending && run.leadVerdict?.decision === 'accept' &&
              h('span', { style: PILL('rgba(16,185,129,0.16)', 'var(--ts-bs-ok, #059669)', '1px solid rgba(16,185,129,0.35)') }, t('bsLeadAcceptBadge')),
            Number(run.reworkRound ?? 0) > 0 &&
              h('span', { style: PILL('rgba(217,119,6,0.16)') }, `↻ #${run.reworkRound}`),
          ),
          targetSessionId && typeof openSession === 'function' &&
            h(
              'button',
              {
                type: 'button',
                'data-ts-open-session': targetSessionId,
                title: `${t('bsOpenStageChat')}${targetSessionRole ? ` (${targetSessionRole})` : ''}`,
                onClick: (e) => {
                  e.stopPropagation();
                  openSession(targetSessionId);
                },
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  borderRadius: '6px',
                  border: badge?.urgent
                    ? '1px solid rgba(217,119,6,0.55)'
                    : '1px solid rgba(59,130,246,0.38)',
                  background: badge?.urgent
                    ? 'rgba(217,119,6,0.16)'
                    : run.active
                      ? 'rgba(59,130,246,0.12)'
                      : 'var(--dsw-alias-bg-base, Canvas)',
                  padding: '2px 7px',
                  fontSize: '11px',
                  lineHeight: '15px',
                  fontWeight: 600,
                  color: badge?.urgent ? 'var(--ts-bs-warn, #d97706)' : 'var(--ts-bs-accent, #2563eb)',
                  cursor: 'pointer',
                  flexShrink: 0,
                  maxWidth: '100%',
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              h(TerminalIcon, { size: 12 }),
              targetSessionRole || t('bsOpenChat'),
            ),
        ),
      showProgress &&
        h(
          'div',
          {
            style: { display: 'flex', gap: '4px', width: '100%', alignItems: 'center' },
            'aria-label': `Этапы ${Math.max(0, currentIdx + 1)}/${totalStages}`,
          },
          ...Array.from({ length: totalStages }, (_, i) => {
            const isFailedPhase = run.phase === 'failed' || run.phase === 'error';
            const checkFailedHere = Boolean(run.checkResult && run.checkResult.ok === false && (currentIdx === i || (run.reviewPending && i === totalStages - 1)));
            const done = run.phase === 'done' || (!checkFailedHere && (run.reviewPending ? i < totalStages - 1 : currentIdx > i && !isFailedPhase));
            const waitHere = !checkFailedHere && isWaitPhase && (currentIdx === i || (run.reviewPending && i === totalStages - 1));
            const active =
              !done &&
              !waitHere &&
              (checkFailedHere || (currentIdx === i && (run.active || run.phase === 'lead_gate' || isFailedPhase)));
            const bg = done
              ? 'var(--dsw-alias-state-success-primary, #10b981)'
              : waitHere
                ? 'var(--ts-bs-warn, #d97706)'
                : active
                  ? (isFailedPhase || checkFailedHere)
                    ? 'var(--dsw-alias-state-error-primary, #dc2626)'
                    : 'var(--dsw-alias-brand-primary, #3b82f6)'
                  : 'var(--dsw-alias-border-l1, rgba(128,128,128,0.22))';
            return h('span', {
              key: i,
              style: { flex: 1, height: '5px', borderRadius: '999px', background: bg },
            });
          }),
        ),
      h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '6px',
            fontSize: '11px',
            color: 'var(--dsw-alias-label-secondary, inherit)',
            opacity: 0.88,
          },
          title: `${team?.name ?? 'Команда'}${pipeline ? ` · ${pipeline.name}` : ''}`,
        },
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, team?.name ?? 'Команда'),
        h(
          'span',
          { style: { flexShrink: 0 } },
          Number(run.totalUsedTokens ?? 0) > 0 ? `${run.totalUsedTokens} ток.` : `${totalStages || 1} эт.`,
        ),
      ),
    );
  }

  function DetailSection({ task, dispatch }) {
    const snap = useBoardSnapshot();
    const ext = task?.integrations?.['team-studio'] ?? {};
    const catalog = snap?.extensions?.['team-studio'] ?? {};
    const teams = catalog.teams ?? [];
    const pipelines = Array.isArray(catalog.pipelines) && catalog.pipelines.length > 0 ? catalog.pipelines : BUILTIN_PIPELINES;
    const allTasks = snap?.tasks ?? [];
    const run = ext.run ?? {};

    const initialTeamObj = teams.find((tm) => tm.id === (ext.teamRevisionId ?? ''));
    const [teamId, setTeamId] = React.useState(ext.teamRevisionId ?? '');
    const [pipelineId, setPipelineId] = React.useState(ext.pipelineId || initialTeamObj?.defaultPipelineId || 'preset:quick');
    const [stageRoles, setStageRoles] = React.useState(ext.stageRoles ?? {});
    const [criteria, setCriteria] = React.useState(ext.criteria ?? '');
    const [criteriaVisibility, setCriteriaVisibility] = React.useState(ext.criteriaVisibility || 'lead_only');
    const [policy, setPolicy] = React.useState(ext.policy || 'review');
    const [maxReworkRounds, setMaxReworkRounds] = React.useState(ext.maxReworkRounds ?? 2);
    const [autoStartOnTodo, setAutoStartOnTodo] = React.useState(ext.autoStartOnTodo !== false);
    const [memoryMode, setMemoryMode] = React.useState(ext.memoryMode || 'inject');
    const [dependsOn, setDependsOn] = React.useState(Array.isArray(ext.dependsOn) ? ext.dependsOn : []);
    const [dirty, setDirty] = React.useState(false);
    const [configOpen, setConfigOpen] = React.useState(false);

    const [busy, setBusy] = React.useState(false);
    const [notice, setNotice] = React.useState('');
    const [err, setErr] = React.useState('');
    const [triage, setTriage] = React.useState(null);
    const [triaging, setTriaging] = React.useState(false);
    const [creatingDraft, setCreatingDraft] = React.useState(false);
    const [pendingDraftId, setPendingDraftId] = React.useState(ext.pendingTeamDraftId || '');
    const [answerText, setAnswerText] = React.useState('');
    const [stageNote, setStageNote] = React.useState('');
    const [reworkText, setReworkText] = React.useState('');
    const [reworkStageId, setReworkStageId] = React.useState('');
    const [openArtifact, setOpenArtifact] = React.useState(null);
    const [selectedArtIdx, setSelectedArtIdx] = React.useState(0);
    const [artifactCache, setArtifactCache] = React.useState({});
    const [cwdInput, setCwdInput] = React.useState(ext.git?.repoRoot || ext.cwd || '');
    const [gitEnabled, setGitEnabled] = React.useState(Boolean(ext.git?.enabled));
    const [gitBaseRef, setGitBaseRef] = React.useState(ext.git?.baseRef || '');
    const [gitBranch, setGitBranch] = React.useState(ext.git?.branch || '');
    const [gitAutoCommit, setGitAutoCommit] = React.useState(ext.git?.autoCommit !== false);
    const [gitCleanupOnDone, setGitCleanupOnDone] = React.useState(ext.git?.cleanupOnDone !== false);
    const [gitCleanupCommand, setGitCleanupCommand] = React.useState(ext.git?.cleanupCommand || '');
    const [gitCleanupTimeout, setGitCleanupTimeout] = React.useState(String(ext.git?.cleanupTimeoutSeconds ?? 120));
    const [gitInfo, setGitInfo] = React.useState(null);
    const [lastGitTarget, setLastGitTarget] = React.useState(() => normalizeCwdString(ext.git?.repoRoot || ext.cwd || ''));

    const runArtifacts = Array.isArray(run.artifacts) ? run.artifacts : [];
    const activeArtIdx = runArtifacts.length > 0 ? Math.min(selectedArtIdx, runArtifacts.length - 1) : 0;
    const activeArt = runArtifacts[activeArtIdx] ?? null;
    const runArtifactScope = `${task?.id ?? ''}:${run?.runId ?? run?.updatedAt ?? 0}:${run?.reworkRound ?? 0}`;
    const artifactCacheKey = (art) => `${runArtifactScope}:${art?.attemptId ?? ''}:${art?.revision ?? 1}:${art?.contentHash ?? ''}:${art?.updatedAt ?? art?.createdAt ?? ''}:${art?.relativePath ?? art?.id ?? ''}`;

    React.useEffect(() => {
      setDirty(false);
      setConfigOpen(false);
      setNotice('');
      setErr('');
      setTriage(null);
      setTriaging(false);
      setCreatingDraft(false);
      setPendingDraftId(ext.pendingTeamDraftId || '');
      setSelectedArtIdx(runArtifacts.length > 0 ? runArtifacts.length - 1 : 0);
      setLastGitTarget(normalizeCwdString(ext.git?.repoRoot || ext.cwd || ''));
    }, [task?.id]);

    React.useEffect(() => {
      setOpenArtifact(null);
      setArtifactCache({});
    }, [runArtifactScope]);

    React.useEffect(() => {
      setPendingDraftId(ext.pendingTeamDraftId || '');
    }, [ext.pendingTeamDraftId]);

    React.useEffect(() => {
      if (!pendingDraftId || !teams.length) return;
      const publishedNew = [...teams]
        .filter((tm) => tm.draftId === pendingDraftId)
        .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
      if (!publishedNew) return;
      setTeamId(publishedNew.id);
      setPendingDraftId('');
      if (ext.teamRevisionId !== publishedNew.id) setDirty(true);
      setTriage((curr) => ({
        ...(curr ?? {}),
        signature: buildTriageSignature({
          title: task?.title ?? '',
          task: task?.description ?? '',
          criteria,
          cwd: ext.cwd ?? '',
        }),
        verdict: 'match',
        recommendedTeamId: publishedNew.id,
        missingCapabilities: [],
        source: curr?.source ?? 'heuristic',
        summary: `${t('bsTriagePublishedReady')} «${publishedNew.name} · v${publishedNew.revision}». ${t('bsCanConfirmStart')}`,
      }));
    }, [pendingDraftId, teams, task?.id]);

    React.useEffect(() => {
      setSelectedArtIdx(runArtifacts.length > 0 ? runArtifacts.length - 1 : 0);
    }, [runArtifacts.length]);

    React.useEffect(() => {
      if (!task?.id || !activeArt?.relativePath || activeArt.persisted === false) return undefined;
      if (!(run.reviewPending || run.phase === 'done')) return undefined;
      const cacheKey = artifactCacheKey(activeArt);
      if (artifactCache[cacheKey] !== undefined) return undefined;
      let cancelled = false;
      call('card_artifact_read', { cardId: task.id, cwd: ext.cwd, relativePath: activeArt.relativePath })
        .then((res) => {
          if (!cancelled) {
            setArtifactCache((prev) => ({ ...prev, [cacheKey]: { status: 'ok', content: res?.content ?? '' } }));
          }
        })
        .catch((e) => {
          if (!cancelled) {
            setArtifactCache((prev) => ({ ...prev, [cacheKey]: { status: 'error', error: String(e?.message ?? e) } }));
          }
        });
      return () => { cancelled = true; };
    }, [task?.id, runArtifactScope, ext.cwd, run.reviewPending, run.phase, activeArt?.relativePath, activeArt?.persisted, artifactCache]);

    React.useEffect(() => {
      if (dirty) return;
      setTeamId(ext.teamRevisionId ?? teams[0]?.id ?? '');
      setPipelineId(ext.pipelineId || 'preset:quick');
      setStageRoles(ext.stageRoles ?? {});
      setCriteria(ext.criteria ?? '');
      setCriteriaVisibility(ext.criteriaVisibility || 'lead_only');
      setPolicy(ext.policy || 'review');
      setMaxReworkRounds(ext.maxReworkRounds ?? 2);
      setAutoStartOnTodo(ext.autoStartOnTodo !== false);
      setMemoryMode(ext.memoryMode || 'inject');
      setDependsOn(Array.isArray(ext.dependsOn) ? ext.dependsOn : []);
      setCwdInput(ext.git?.repoRoot || ext.cwd || '');
      setGitEnabled(Boolean(ext.git?.enabled));
      setGitBaseRef(ext.git?.baseRef || '');
      setGitBranch(ext.git?.branch || '');
      setGitAutoCommit(ext.git?.autoCommit !== false);
      setGitCleanupOnDone(ext.git?.cleanupOnDone !== false);
      setGitCleanupCommand(ext.git?.cleanupCommand || '');
      setGitCleanupTimeout(String(ext.git?.cleanupTimeoutSeconds ?? 120));
    }, [
      dirty,
      task?.id,
      ext.teamRevisionId,
      ext.pipelineId,
      JSON.stringify(ext.stageRoles ?? {}),
      ext.criteria,
      ext.criteriaVisibility,
      ext.policy,
      ext.maxReworkRounds,
      ext.autoStartOnTodo,
      ext.memoryMode,
      JSON.stringify(ext.dependsOn ?? []),
      ext.cwd,
      JSON.stringify(ext.git ?? null),
      teams[0]?.id,
    ]);

    React.useEffect(() => {
      if (!gitEnabled) return undefined;
      const targetDir = String(cwdInput || ext.git?.repoRoot || ext.cwd || '').trim();
      const normalizedTarget = normalizeCwdString(targetDir);
      const repoChanged = normalizedTarget !== lastGitTarget;
      if (repoChanged) {
        setLastGitTarget(normalizedTarget);
        setGitBaseRef('');
      }
      if (!targetDir) {
        setGitInfo(null);
        return undefined;
      }
      let cancelled = false;
      call('git_inspect', { cwd: targetDir })
        .then((info) => {
          if (cancelled) return;
          setGitInfo(info ?? null);
          if (info?.isGitRepo && info.defaultBaseRef && (repoChanged || !gitBaseRef)) {
            setGitBaseRef(info.defaultBaseRef);
          } else if (repoChanged && !info?.isGitRepo) {
            setGitBaseRef('');
          }
        })
        .catch(() => {
          if (!cancelled) setGitInfo(null);
        });
      return () => { cancelled = true; };
    }, [gitEnabled, cwdInput, ext.cwd, ext.git?.repoRoot]);

    if (!task) return null;

    const sendAction = async (action, payload = {}, successText = '') => {
      setBusy(true);
      setErr('');
      setNotice('');
      try {
        const runDispatch = () => dispatch({ extensionId: 'team-studio', action, taskId: task.id, payload });
        const ok = (action === 'accept' || action === 'approve_stage') && typeof preserveActivePanelDuring === 'function'
          ? await preserveActivePanelDuring(runDispatch)
          : await runDispatch();
        if (ok === false) throw new Error(`Действие «${action}» отклонено`);
        if (successText) setNotice(successText);
        if (action === 'configure') setDirty(false);
        return true;
      } catch (e) {
        setErr(String(e?.message ?? e));
        return false;
      } finally {
        setBusy(false);
      }
    };

    const selectedTeam = teams.find((item) => item.id === (teamId || ext.teamRevisionId));
    const selectedPipeline = pipelines.find((item) => item.id === (pipelineId || ext.pipelineId || 'preset:quick')) ?? BUILTIN_PIPELINES[0];
    const stages = Array.isArray(selectedPipeline?.stages) && selectedPipeline.stages.length > 0
      ? selectedPipeline.stages
      : extractStagesFromWorkflow(selectedPipeline);
    const availableTeamRoles = selectedTeam
      ? [...(selectedTeam.roles ?? []).map((r) => r.name), ...(selectedTeam.coordinator ? [selectedTeam.coordinator] : [])].filter(Boolean)
      : [];

    const triageSignature = buildTriageSignature({
      title: task.title ?? '',
      task: task.description ?? '',
      criteria,
      cwd: ext.cwd ?? '',
    });
    const activeTriage = triage && triage.signature === triageSignature ? triage : null;

    const runDispatcherTriage = async () => {
      if (triaging || busy) return;
      setTriaging(true);
      setErr('');
      setNotice('');
      try {
        const res = await call('triage_task', {
          title: task.title ?? '',
          task: task.description || task.prompt || task.title || '',
          criteria,
          cwd: ext.cwd ?? '',
        });
        const nextCriteria = !criteria.trim() && res.suggestedCriteria ? res.suggestedCriteria : criteria;
        if (!criteria.trim() && res.suggestedCriteria) {
          setCriteria(res.suggestedCriteria);
          setDirty(true);
        }
        const nextSig = buildTriageSignature({
          title: task.title ?? '',
          task: task.description ?? '',
          criteria: nextCriteria,
          cwd: ext.cwd ?? '',
        });
        setTriage({ ...res, signature: nextSig });
        if (res.recommendedTeamId) {
          setTeamId(res.recommendedTeamId);
          setDirty(true);
        }
        if (res.recommendedPipelineId) {
          setPipelineId(res.recommendedPipelineId);
          setDirty(true);
        }
        if (res.recommendedPolicy) {
          setPolicy(res.recommendedPolicy);
          setDirty(true);
        }
      } catch (e) {
        setErr(String(e?.message ?? e));
      } finally {
        setTriaging(false);
      }
    };

    const createDraftFromBoard = async () => {
      if (!activeTriage?.proposedTeam || creatingDraft || busy) return;
      setCreatingDraft(true);
      setErr('');
      try {
        const draft = await call('triage_create_draft', { team: activeTriage.proposedTeam });
        if (draft?.id) {
          setPendingDraftId(draft.id);
          if (typeof dispatch === 'function') {
            await dispatch({
              extensionId: 'team-studio',
              action: 'configure',
              taskId: task.id,
              payload: {
                teamRevisionId: '',
                pendingTeamDraftId: draft.id,
                criteria,
                ...(ext.cwd ? { cwd: ext.cwd } : {}),
              },
            }).catch(() => {});
          }
          try {
            window.localStorage.setItem(
              `teamStudio.draftContext.${draft.id}`,
              JSON.stringify({
                draftId: draft.id,
                cardId: task.id,
                title: task.title ?? '',
                description: task.description || task.prompt || '',
                criteria,
                cwd: ext.cwd ?? '',
                savedAt: Date.now(),
              }),
            );
          } catch {}
          try { window.localStorage.setItem('teamStudio.focusDraftId', draft.id); } catch {}
          try { window.dispatchEvent(new CustomEvent('team-studio:focus-draft', { detail: { draftId: draft.id } })); } catch {}
        }
        setNotice(t('bsTriageDraftWait'));
        openStudio?.();
      } catch (e) {
        setErr(String(e?.message ?? e));
      } finally {
        setCreatingDraft(false);
      }
    };

    const renderTriageCard = () => activeTriage && h(
      'div',
      {
        'data-board-triage': activeTriage.verdict,
        style: {
          padding: '10px 12px',
          borderRadius: '10px',
          background: activeTriage.verdict === 'match' ? 'rgba(16,185,129,0.08)' : 'rgba(245,158,11,0.10)',
          border: activeTriage.verdict === 'match' ? '1px solid rgba(16,185,129,0.40)' : '1px solid rgba(245,158,11,0.45)',
          borderLeft: activeTriage.verdict === 'match' ? '3px solid var(--ts-bs-ok, #10b981)' : '3px solid var(--ts-bs-warn, #d97706)',
          display: 'flex',
          flexDirection: 'column',
          gap: '7px',
        },
      },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h('span', { style: PILL('rgba(37,99,235,0.12)', 'var(--ts-bs-accent, #2563eb)', '1px solid rgba(37,99,235,0.34)') }, activeTriage.source === 'ai' ? t('bsAiDispatcher') : t('bsAutoTriage')),
          h(
            'span',
            {
              style: activeTriage.verdict === 'match'
                ? PILL('rgba(16,185,129,0.16)', 'var(--ts-bs-ok, #059669)', '1px solid rgba(16,185,129,0.40)')
                : PILL('rgba(245,158,11,0.18)', 'var(--ts-bs-warn, #b45309)', '1px solid rgba(245,158,11,0.42)'),
            },
            activeTriage.verdict === 'match' ? t('bsTriageMatchBadge') : t('bsTriageNeedCreateBadge'),
          ),
        ),
        h('button', { type: 'button', disabled: busy || triaging, style: BTN('secondary'), onClick: runDispatcherTriage }, t('bsTriageReevaluate')),
      ),
      h('div', { style: { fontSize: '12.5px' } }, activeTriage.summary),
      Array.isArray(activeTriage.missingCapabilities) && activeTriage.missingCapabilities.length > 0 &&
        h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, activeTriage.missingCapabilities.join(' · ')),
      activeTriage.proposedTeam &&
        h(
          'div',
          null,
          h(
            'button',
            {
              type: 'button',
              disabled: busy || creatingDraft,
              style: BTN((activeTriage.verdict === 'create_team' || teams.length === 0) ? 'primary' : 'secondary'),
              onClick: createDraftFromBoard,
            },
            creatingDraft ? t('bsTriageCreatingDraft') : t('bsTriageCreateDraft'),
          ),
        ),
    );

    const buildGitPayload = (overrideBranch) => {
      if (!gitEnabled) return null;
      const effectiveRepo = String(cwdInput || ext.git?.repoRoot || ext.cwd || '').trim();
      const effectiveBranch = overrideBranch !== undefined ? String(overrideBranch).trim() : String(gitBranch ?? '').trim();
      const effectiveBase = String(gitBaseRef || gitInfo?.defaultBaseRef || '').trim();
      const effectiveCleanupCmd = String(gitCleanupCommand ?? '').trim();
      const parsedCleanupTimeout = Number.parseInt(String(gitCleanupTimeout ?? ''), 10);
      const effectiveCleanupTimeout = Number.isFinite(parsedCleanupTimeout) && parsedCleanupTimeout > 0
        ? Math.max(5, Math.min(600, parsedCleanupTimeout))
        : 120;
      return {
        enabled: true,
        ...(effectiveRepo ? { repoRoot: effectiveRepo } : {}),
        ...(effectiveBase ? { baseRef: effectiveBase } : {}),
        ...(effectiveBranch ? { branch: effectiveBranch } : {}),
        autoCommit: gitAutoCommit,
        cleanupOnDone: gitCleanupOnDone,
        ...(effectiveCleanupCmd ? { cleanupCommand: effectiveCleanupCmd, cleanupTimeoutSeconds: effectiveCleanupTimeout } : {}),
      };
    };

    const renderGitSettingsBlock = ({ markDirty = false } = {}) =>
      h(
        'div',
        {
          'data-ts-git-config': 'true',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            padding: '10px 12px',
            borderRadius: '9px',
            background: gitEnabled ? 'rgba(16,185,129,0.06)' : 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04))',
            border: gitEnabled ? '1px solid rgba(16,185,129,0.34)' : '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.20))',
          },
        },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 600, fontSize: '12.5px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              'data-ts-git-enable': 'true',
              checked: gitEnabled,
              onChange: (e) => {
                if (markDirty) setDirty(true);
                setGitEnabled(Boolean(e.target.checked));
              },
            }),
            `🌿 ${t('bsGitEnable')}`,
          ),
          gitEnabled && gitInfo?.isGitRepo &&
            h('span', { style: PILL('rgba(16,185,129,0.14)', 'var(--ts-bs-ok, #059669)', '1px solid rgba(16,185,129,0.34)') }, `✓ Git · ${gitInfo.currentBranch || gitInfo.defaultBaseRef || 'HEAD'}`),
          gitEnabled && gitInfo && !gitInfo.isGitRepo &&
            h('span', { style: PILL('rgba(220,38,38,0.12)', 'var(--ts-bs-err, #dc2626)', '1px solid rgba(220,38,38,0.34)') }, `⚠ ${t('bsGitNotRepo')}`),
        ),
        gitEnabled &&
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } },
              t('bsGitRepoRoot'),
              h('input', {
                type: 'text',
                'data-ts-git-repo-input': 'true',
                style: INPUT,
                value: cwdInput,
                placeholder: ext.cwd || '/path/to/repo or C:\\projects\\my-app',
                onChange: (e) => {
                  if (markDirty) setDirty(true);
                  setCwdInput(e.target.value);
                },
              }),
            ),
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '8px' } },
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } },
                t('bsGitBaseRef'),
                Array.isArray(gitInfo?.branches) && gitInfo.branches.length > 0
                  ? h(
                      'select',
                      {
                        'data-ts-git-base-select': 'true',
                        style: INPUT,
                        value: gitBaseRef || gitInfo.defaultBaseRef || gitInfo.branches[0] || '',
                        onChange: (e) => {
                          if (markDirty) setDirty(true);
                          setGitBaseRef(e.target.value);
                        },
                      },
                      ...gitInfo.branches.map((br) => h('option', { key: br, value: br }, br)),
                      gitBaseRef && !gitInfo.branches.includes(gitBaseRef) && h('option', { key: '__custom_ref__', value: gitBaseRef }, gitBaseRef),
                    )
                  : h('input', {
                      type: 'text',
                      'data-ts-git-base-input': 'true',
                      style: INPUT,
                      value: gitBaseRef,
                      placeholder: 'main',
                      onChange: (e) => {
                        if (markDirty) setDirty(true);
                        setGitBaseRef(e.target.value);
                      },
                    }),
              ),
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } },
                t('bsGitBranch'),
                h('input', {
                  type: 'text',
                  'data-ts-git-branch-input': 'true',
                  style: INPUT,
                  value: gitBranch,
                  placeholder: t('bsGitBranchAuto'),
                  onChange: (e) => {
                    if (markDirty) setDirty(true);
                    setGitBranch(e.target.value);
                  },
                }),
              ),
            ),
            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '12px', fontSize: '12px' } },
              h(
                'label',
                { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
                h('input', {
                  type: 'checkbox',
                  checked: gitAutoCommit,
                  onChange: (e) => {
                    if (markDirty) setDirty(true);
                    setGitAutoCommit(Boolean(e.target.checked));
                  },
                }),
                t('bsGitAutoCommit'),
              ),
              h(
                'label',
                { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
                h('input', {
                  type: 'checkbox',
                  checked: gitCleanupOnDone,
                  onChange: (e) => {
                    if (markDirty) setDirty(true);
                    setGitCleanupOnDone(Boolean(e.target.checked));
                  },
                }),
                t('bsGitCleanupDone'),
              ),
            ),
            h(
              'div',
              { style: { display: 'flex', gap: '8px', alignItems: 'flex-end', flexWrap: 'wrap' } },
              h(
                'label',
                { style: { display: 'grid', gap: '4px', fontSize: '12px', flex: '2 1 220px' } },
                h('span', null, t('bsGitCleanupCommand')),
                h('input', {
                  type: 'text',
                  value: gitCleanupCommand,
                  placeholder: t('bsGitCleanupCmdPlaceholder'),
                  spellCheck: false,
                  autoComplete: 'off',
                  'data-bs-git-cleanup-command': 'true',
                  onChange: (e) => {
                    if (markDirty) setDirty(true);
                    setGitCleanupCommand(e.target.value);
                  },
                  style: { ...INPUT, fontFamily: 'ui-monospace, Consolas, monospace' },
                }),
              ),
              Boolean(String(gitCleanupCommand ?? '').trim()) &&
                h(
                  'label',
                  { style: { display: 'grid', gap: '4px', fontSize: '12px', flex: '0 0 135px' } },
                  h('span', null, t('bsGitCleanupTimeout')),
                  h('input', {
                    type: 'text',
                    inputMode: 'numeric',
                    placeholder: '5–600',
                    value: gitCleanupTimeout,
                    'data-bs-git-cleanup-timeout': 'true',
                    onChange: (e) => {
                      if (markDirty) setDirty(true);
                      setGitCleanupTimeout(String(e.target.value ?? '').replace(/[^\d]/g, ''));
                    },
                    onBlur: () => {
                      const num = Number.parseInt(String(gitCleanupTimeout ?? ''), 10);
                      const clamped = Number.isFinite(num) && num > 0 ? Math.max(5, Math.min(600, num)) : 120;
                      setGitCleanupTimeout(String(clamped));
                    },
                    style: INPUT,
                  }),
                ),
            ),
            h('span', { style: { fontSize: '11px', opacity: 0.72 } }, t('bsGitCleanupHelp')),
            Boolean(String(gitCleanupCommand ?? '').trim()) && selectedTeam && selectedTeam.policyMode && selectedTeam.policyMode !== 'trusted-exec' &&
              h(
                'div',
                {
                  'data-bs-policy-warn': 'true',
                  style: {
                    fontSize: '11.5px',
                    padding: '6px 9px',
                    borderRadius: '7px',
                    background: 'rgba(245,158,11,0.12)',
                    border: '1px solid rgba(245,158,11,0.38)',
                    color: 'var(--ts-bs-warn, #d97706)',
                  },
                },
                t('bsTrustedExecPolicyWarn'),
              ),
          ),
      );

    const renderGitStatusCard = () => {
      const g = run.git;
      if (!g?.branch) return null;
      const mergePrompt = buildClientMergePrompt({
        title: task?.title ?? '',
        cardId: task?.id ?? '',
        git: g,
        summary: ext.summary ?? '',
      });
      const cleanupFailed = Boolean(g.cleanupResult && !g.cleanupResult.ok);
      return h(
        'div',
        {
          'data-ts-git-status': g.branch,
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '7px',
            padding: '10px 12px',
            borderRadius: '9px',
            background: cleanupFailed ? 'rgba(245,158,11,0.09)' : 'rgba(16,185,129,0.08)',
            border: cleanupFailed ? '1px solid rgba(245,158,11,0.42)' : '1px solid rgba(16,185,129,0.38)',
          },
        },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: '12.5px' } }, `🌿 ${g.branch}`),
            g.baseRef && h('span', { style: PILL() }, `← ${g.baseRef}`),
            Number.isInteger(g.commitsAhead) &&
              h('span', { style: PILL('rgba(16,185,129,0.16)', 'var(--ts-bs-ok, #059669)', '1px solid rgba(16,185,129,0.36)') }, `+${g.commitsAhead} ${t('bsCommitsShort')}`),
            Number.isInteger(g.changedFilesCount) && g.changedFilesCount > 0 &&
              h('span', { style: PILL() }, `${g.changedFilesCount} ${t('bsFilesShort')}`),
            g.worktreeRemoved &&
              h('span', { style: PILL() }, t('bsGitWtRemoved')),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                'data-ts-copy-merge': 'true',
                style: BTN('secondary'),
                onClick: async () => {
                  const ok = await copyTextToClipboard(mergePrompt);
                  setNotice(ok ? t('bsGitCopiedMerge') : mergePrompt);
                },
              },
              t('bsGitCopyMerge'),
            ),
            !run.active && !g.worktreeRemoved &&
              h(
                'button',
                {
                  type: 'button',
                  'data-ts-cleanup-worktree': 'true',
                  disabled: busy,
                  style: BTN('secondary'),
                  onClick: () => sendAction('cleanup_worktree', {}, t('bsGitCleanedNotice')),
                },
                t('bsGitCleanupBtn'),
              ),
          ),
        ),
        !g.worktreeRemoved && g.worktreePath &&
          h('code', { style: { fontSize: '11px', opacity: 0.78, wordBreak: 'break-all' } }, g.worktreePath),
        g.cleanupResult &&
          h(
            'div',
            { style: { fontSize: '11.5px', ...(g.cleanupResult.ok ? TEXT_SUCCESS : TEXT_ERROR) } },
            h(
              'span',
              null,
              g.cleanupResult.ok
                ? t('bsGitCleanupOk')
                : g.cleanupResult.timedOut
                  ? `${t('bsGitCleanupFail')} (${t('bsTimeoutShort')})`
                  : `${t('bsGitCleanupFail')} (exit ${g.cleanupResult.exitCode})`,
            ),
            g.cleanupResult.outputTail &&
              h(
                'details',
                { style: { marginTop: '4px', opacity: 0.9 } },
                h('summary', null, t('bsOutputSummary')),
                h(
                  'pre',
                  {
                    style: {
                      margin: '4px 0 0',
                      fontSize: '11px',
                      whiteSpace: 'pre-wrap',
                      overflowWrap: 'anywhere',
                      maxHeight: '200px',
                      overflow: 'auto',
                    },
                  },
                  g.cleanupResult.outputTail,
                ),
              ),
          ),
      );
    };

    const readArtifact = async (art, forceRetry = false) => {
      if (!art?.relativePath) return;
      const cacheKey = artifactCacheKey(art);
      if (!forceRetry && openArtifact === cacheKey) {
        setOpenArtifact(null);
        return;
      }
      setOpenArtifact(cacheKey);
      const cached = artifactCache[cacheKey];
      if (!forceRetry && cached?.status === 'ok') return;
      try {
        const res = await call('card_artifact_read', { cardId: task.id, cwd: ext.cwd, relativePath: art.relativePath });
        setArtifactCache((prev) => ({ ...prev, [cacheKey]: { status: 'ok', content: res?.content ?? '' } }));
      } catch (e) {
        setArtifactCache((prev) => ({ ...prev, [cacheKey]: { status: 'error', error: String(e?.message ?? e) } }));
      }
    };

    if (!ext.teamRevisionId) {
      return h(
        'section',
        { style: BOX, 'data-ts-detail': 'unattached' },
        h('style', null, DRAFT2_BOARD_CSS),
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('strong', null, t('bsSectionTitle')),
            h('span', { style: PILL('rgba(37,99,235,0.12)', 'var(--ts-bs-accent, #2563eb)', '1px solid rgba(37,99,235,0.34)') }, catalog?.version || '0.2.6'),
          ),
          typeof openStudio === 'function' && h('button', { type: 'button', style: BTN(false), onClick: openStudio }, t('bsOpenStudio')),
        ),
        h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('bsTriageRequiredHint')),
        (pendingDraftId || ext.pendingTeamDraftId) &&
          h(
            'div',
            {
              'data-ts-detail-pending-draft': pendingDraftId || ext.pendingTeamDraftId,
              style: {
                padding: '9px 11px',
                borderRadius: '8px',
                background: 'rgba(245,158,11,0.10)',
                border: '1px solid rgba(245,158,11,0.38)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                flexWrap: 'wrap',
              },
            },
            h('span', { style: { fontSize: '12.5px' } }, `⏳ ${t('bsTriageDraftWait')}`),
            typeof openStudio === 'function' &&
              h(
                'button',
                {
                  type: 'button',
                  style: BTN('secondary'),
                  onClick: () => {
                    const dId = pendingDraftId || ext.pendingTeamDraftId;
                    if (dId) {
                      try { window.localStorage.setItem('teamStudio.focusDraftId', dId); } catch {}
                      try { window.dispatchEvent(new CustomEvent('team-studio:focus-draft', { detail: { draftId: dId } })); } catch {}
                    }
                    openStudio();
                  },
                },
                t('bsOpenStudio'),
              ),
          ),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h(
            'button',
            { type: 'button', disabled: busy || triaging, style: BTN(activeTriage ? 'secondary' : 'primary'), onClick: runDispatcherTriage },
            triaging ? t('bsTriageEvaluating') : t('bsTriageEvaluate'),
          ),
        ),
        renderTriageCard(),
        teams.length === 0
          ? h('div', { style: { padding: '10px', borderRadius: '8px', border: '1px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.3))', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('bsNoTeams'))
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              h(
                'div',
                { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '8px' } },
                h(
                  'label',
                  { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } },
                  t('bsTeam'),
                  h(
                    'select',
                    {
                      style: INPUT,
                      value: teamId || teams[0]?.id || '',
                      onChange: (e) => {
                        const nextId = e.target.value;
                        setTeamId(nextId);
                        const tm = teams.find((x) => x.id === nextId);
                        if (tm?.defaultPipelineId && (!ext.pipelineId || ext.pipelineId === 'preset:quick') && !dirty) {
                          setPipelineId(tm.defaultPipelineId);
                        }
                      },
                    },
                    ...teams.map((tm) => h('option', { key: tm.id, value: tm.id }, `${tm.name} · v${tm.revision} · ${policyModeLabel(tm.policyMode, t)}`)),
                  ),
                ),
                h(
                  'label',
                  { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } },
                  t('bsPipeline'),
                  h(
                    'select',
                    {
                      style: INPUT,
                      value: pipelineId,
                      onChange: (e) => setPipelineId(e.target.value),
                    },
                    ...pipelines.map((p) => h('option', { key: p.id, value: p.id }, p.name)),
                  ),
                ),
              ),
              stages.length > 0 &&
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '7px 10px', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.06))', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))' } },
                  ...stages.flatMap((st, idx) => {
                    const pillEl = h(
                      'span',
                      { key: st.id || idx, style: PILL('rgba(37,99,235,0.10)', 'var(--dsw-alias-label-primary, inherit)', '1px solid rgba(37,99,235,0.28)') },
                      `${idx + 1}. ${st.title}${st.role ? ` (${st.role})` : ''}`,
                    );
                    return idx > 0
                      ? [h('span', { key: `arrow-${idx}`, style: { opacity: 0.55, fontSize: '11px' } }, '→'), pillEl]
                      : [pillEl];
                  }),
                ),
              renderGitSettingsBlock({ markDirty: false }),
              h(
                'div',
                null,
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy || triaging || creatingDraft || !activeTriage || !(teamId || teams[0]?.id),
                    style: BTN(activeTriage ? 'primary' : 'secondary'),
                    onClick: () =>
                      sendAction('configure', {
                        teamRevisionId: teamId || teams[0]?.id,
                        pipelineId,
                        criteria,
                        policy,
                        criteriaVisibility: 'lead_only',
                        autoStartOnTodo: true,
                        memoryMode: 'inject',
                        requireTriage: false,
                        ...(cwdInput.trim() ? { cwd: cwdInput.trim() } : {}),
                        git: buildGitPayload(),
                        triage: {
                          confirmedAt: Date.now(),
                          signature: triageSignature,
                          verdict: activeTriage.verdict,
                          summary: activeTriage.summary,
                          source: activeTriage.source,
                        },
                      }),
                  },
                  t('bsTriageConfirmAttach'),
                ),
              ),
            ),
        err && h('div', { style: TEXT_ERROR }, err),
        notice && h('div', { style: TEXT_SUCCESS }, notice),
      );
    }

    const phaseBadge = phaseBadgeText(run, t);
    const otherCards = allTasks.filter((item) => item.id !== task.id && !item.archivedAt);
    const toggleDep = (depId) => {
      setDirty(true);
      setDependsOn((prev) => (prev.includes(depId) ? prev.filter((id) => id !== depId) : [...prev, depId]));
    };
    const resetDraft = () => {
      setTeamId(ext.teamRevisionId ?? teams[0]?.id ?? '');
      setPipelineId(ext.pipelineId || 'preset:quick');
      setStageRoles(ext.stageRoles ?? {});
      setCriteria(ext.criteria ?? '');
      setCriteriaVisibility(ext.criteriaVisibility || 'lead_only');
      setPolicy(ext.policy || 'review');
      setMaxReworkRounds(ext.maxReworkRounds ?? 2);
      setAutoStartOnTodo(ext.autoStartOnTodo !== false);
      setMemoryMode(ext.memoryMode || 'inject');
      setDependsOn(Array.isArray(ext.dependsOn) ? ext.dependsOn : []);
      setCwdInput(ext.git?.repoRoot || ext.cwd || '');
      setGitEnabled(Boolean(ext.git?.enabled));
      setGitBaseRef(ext.git?.baseRef || '');
      setGitBranch(ext.git?.branch || '');
      setGitAutoCommit(ext.git?.autoCommit !== false);
      setGitCleanupOnDone(ext.git?.cleanupOnDone !== false);
      setGitCleanupCommand(ext.git?.cleanupCommand || '');
      setGitCleanupTimeout(String(ext.git?.cleanupTimeoutSeconds ?? 120));
      setDirty(false);
    };

    const configPayload = {
      teamRevisionId: teamId,
      pipelineId,
      stageRoles,
      criteria,
      criteriaVisibility,
      policy,
      maxReworkRounds: Number(maxReworkRounds) || 0,
      autoStartOnTodo,
      memoryMode,
      dependsOn,
      ...(cwdInput.trim() ? { cwd: cwdInput.trim() } : {}),
      git: buildGitPayload(),
    };

    const stageEffectiveRole = (st) => {
      if (st.mode === 'parallel' && Array.isArray(st.roles) && st.roles.length > 1) {
        return st.roles.join(' + ');
      }
      if (typeof stageRoles[st.id] === 'string' && stageRoles[st.id]) return stageRoles[st.id];
      if (!selectedTeam) return st.role;
      return resolveRoleForStage(st.role, {
        roles: selectedTeam.roles ?? [],
        coordinator: { name: selectedTeam.coordinator },
      });
    };

    const showStandaloneSummary =
      Boolean(ext.summary) &&
      run.phase !== 'waiting_stage_approval' &&
      !(run.phase === 'waiting_review' || run.reviewPending);

    const coordModeId = selectedTeam?.coordinatorMode ?? 'gatekeeper';
    const coordPresetMeta = COORDINATOR_MODE_PRESETS[coordModeId] ?? COORDINATOR_MODE_PRESETS.gatekeeper;
    const coordTitle = t('bsTeam') === 'Команда' ? coordPresetMeta.titleRu : (coordPresetMeta.titleEn || coordPresetMeta.titleRu);
    const coordPillLabel = `${coordModeId === 'orchestrator' ? '🎯' : coordModeId === 'none' ? '⚡' : '🛡'} ${coordTitle}`;
    const needsTriageBeforeStart = run.phase === 'waiting_triage' || (!ext.triage?.confirmedAt && runArtifacts.length === 0);
    const headerSessionId = run.activeSessionId || run.lastSessionId || '';
    const headerSessionRole = run.activeRole || run.lastSessionRole || '';
    const wipInfo = catalog.wip ?? {};
    const projectKey = resolveClientProjectKey({ workspaceId: task.workspaceId ?? '', cwd: ext.cwd ?? '', catalog });
    const projectLimit = Number(
      (projectKey && wipInfo.projectLimits?.[projectKey]) ||
        (ext.cwd && wipInfo.projectLimits?.[`cwd:${normalizeCwdString(ext.cwd)}`]) ||
        (task.workspaceId && wipInfo.projectLimits?.[`ws:${task.workspaceId}`]) ||
        0,
    );
    const activeProjectCount = Number((projectKey && wipInfo.activeByProject?.[projectKey]) ?? 0);
    const teamKey = selectedTeam?.draftId || selectedTeam?.id || ext.teamRevisionId || '';
    const teamWipLimit = Number(selectedTeam?.maxConcurrentTasks ?? 0);
    const activeTeamCount = Number((teamKey && wipInfo.activeByTeam?.[teamKey]) ?? 0);
    const runSessions = Array.isArray(run.sessions) ? run.sessions : [];

    const setProjectWip = async (nextLimitValue) => {
      if (!projectKey) return;
      const num = Number(nextLimitValue || 0);
      const cleanLimit = Number.isFinite(num) && num >= 1 ? Math.max(1, Math.min(32, Math.trunc(num))) : 0;
      await sendAction(
        'set_project_wip',
        { projectKey, workspaceId: task.workspaceId ?? '', cwd: ext.cwd ?? '', limit: cleanLimit },
        cleanLimit > 0 ? `${t('bsProjectWipLabel')}: ${cleanLimit}` : `${t('bsProjectWipLabel')}: ${t('bsWipUnlimited')}`,
      );
    };

    return h(
      'section',
      { style: BOX, 'data-ts-detail': 'configured' },
      h('style', null, DRAFT2_BOARD_CSS),
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' } },
          h('strong', null, t('bsSectionTitle')),
          h('span', { style: PILL('rgba(99,102,241,0.16)') }, selectedTeam?.name ?? ext.teamRevisionId),
          h('span', { style: PILL('rgba(37,99,235,0.10)', 'var(--ts-bs-accent, #2563eb)', '1px solid rgba(37,99,235,0.28)') }, coordPillLabel),
          h('span', { style: PILL() }, selectedPipeline.name),
          teamWipLimit > 0 &&
            h('span', { style: PILL('rgba(99,102,241,0.10)') }, `${t('bsTeamWipLabel')}: ${activeTeamCount}/${teamWipLimit}`),
          projectKey &&
            h(
              'label',
              {
                style: {
                  ...PILL('var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.10))'),
                  gap: '4px',
                  padding: '2px 6px 2px 8px',
                },
                title: ext.cwd || projectKey,
              },
              h('span', null, `${t('bsProjectWipLabel')}: ${activeProjectCount}/`),
              h(
                'select',
                {
                  'data-ts-project-wip': 'true',
                  disabled: busy,
                  value: projectLimit > 0 ? String(projectLimit) : '0',
                  onChange: (e) => {
                    void setProjectWip(e.target.value);
                  },
                  style: {
                    border: 0,
                    background: 'transparent',
                    color: 'inherit',
                    font: 'inherit',
                    fontWeight: 600,
                    cursor: 'pointer',
                    padding: 0,
                  },
                },
                h('option', { value: '0' }, '∞'),
                ...[1, 2, 3, 4, 5, 6, 8, 10, 16].map((n) => h('option', { key: n, value: String(n) }, String(n))),
              ),
            ),
          ext.triage?.confirmedAt && h('span', { style: PILL('rgba(16,185,129,0.14)', 'var(--ts-bs-ok, #059669)', '1px solid rgba(16,185,129,0.34)') }, t('bsTriageVerifiedPill')),
          phaseBadge &&
            h(
              'span',
              { style: PILL(phaseBadge.bg, 'var(--dsw-alias-label-primary, inherit)', phaseBadge.border ?? '1px solid transparent') },
              h('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: phaseBadge.dot, display: 'inline-block' } }),
              phaseBadge.text,
            ),
          Number(run.totalUsedTokens ?? 0) > 0 && h('span', { style: PILL() }, `${run.totalUsedTokens} ${t('bsTokens')}`),
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          headerSessionId && typeof openSession === 'function' &&
            h(
              'button',
              {
                type: 'button',
                'data-ts-header-open-session': headerSessionId,
                style: {
                  ...BTN('secondary'),
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  borderColor: 'rgba(59,130,246,0.42)',
                  color: 'var(--ts-bs-accent, #2563eb)',
                },
                onClick: () => openSession(headerSessionId),
              },
              h(TerminalIcon, { size: 13 }),
              headerSessionRole ? `${t('bsOpenChat')}: ${headerSessionRole}` : t('bsOpenChat'),
            ),
          typeof openStudio === 'function' && h('button', { type: 'button', style: BTN('secondary'), onClick: openStudio }, t('bsOpenStudio')),
          h(
            'button',
            {
              type: 'button',
              'data-ts-clone-card': 'true',
              disabled: busy,
              style: BTN('secondary'),
              onClick: async () => {
                setBusy(true);
                setErr('');
                setNotice('');
                try {
                  const effectiveCloneCwd = cwdInput.trim() || ext.cwd || '';
                  const created = await call('card_create', {
                    title: task?.title ?? '',
                    task: String(task?.prompt || task?.description || task?.title || '').trim(),
                    criteria,
                    ...(effectiveCloneCwd ? { cwd: effectiveCloneCwd } : {}),
                    ...(task?.workspaceId ? { workspaceId: task.workspaceId } : {}),
                    teamRevisionId: teamId || '',
                    pipelineId,
                    stageRoles,
                    criteriaVisibility,
                    policy,
                    maxReworkRounds,
                    memory: memoryMode,
                    autoStartOnTodo: false,
                    status: 'backlog',
                    ...(gitEnabled ? { git: buildGitPayload('') } : {}),
                  });
                  setNotice(`${t('bsClonedNotice')} ${created?.title ?? ''}`.trim());
                } catch (e) {
                  setErr(String(e?.message ?? e));
                } finally {
                  setBusy(false);
                }
              },
            },
            t('bsCloneCard'),
          ),
        ),
      ),

      // Visual grid stage stepper (Draft 2.0)
      h(
        'div',
        {
          style: {
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))',
            gap: '8px',
            padding: '8px',
            borderRadius: '10px',
            background: 'var(--dsw-alias-bg-base, Canvas)',
            border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))',
          },
        },
        ...stages.map((st, idx) => {
          const checkFailedThisStage = Boolean(
            run.checkResult && run.checkResult.ok === false &&
            (run.checkResult.stageId === st.id || Number(run.stageIndex ?? -1) === idx),
          );
          const isCurrent =
            !checkFailedThisStage &&
            (run.active || run.phase === 'waiting_stage_approval' || run.phase === 'waiting_answer' || run.phase === 'waiting_approval' || run.phase === 'lead_gate') &&
            Number(run.stageIndex ?? -1) === idx;
          const isDone = run.phase === 'done' || (!checkFailedThisStage && (Boolean(run.reviewPending) ? idx <= Number(run.stageIndex ?? stages.length - 1) : Number(run.stageIndex ?? -1) > idx));
          const dotBg = checkFailedThisStage
            ? 'var(--dsw-alias-state-error-primary, #dc2626)'
            : isDone
              ? '#10b981'
              : isCurrent
                ? 'var(--dsw-alias-brand-primary, #3b82f6)'
                : 'rgba(128,128,128,0.24)';
          const dotColor = checkFailedThisStage || isDone || isCurrent ? '#ffffff' : 'var(--dsw-alias-label-secondary, inherit)';
          const cardBg = checkFailedThisStage
            ? 'rgba(220,38,38,0.10)'
            : isDone
              ? 'rgba(16,185,129,0.10)'
              : isCurrent
                ? 'rgba(59,130,246,0.12)'
                : 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04))';
          const cardBorder = checkFailedThisStage
            ? '1px solid rgba(220,38,38,0.42)'
            : isDone
              ? '1px solid rgba(16,185,129,0.35)'
              : isCurrent
                ? '1px solid var(--dsw-alias-brand-primary, rgba(59,130,246,0.45))'
                : '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))';
          const stageSessionMatch =
            (isCurrent && run.activeSessionId) ||
            [...runSessions].reverse().find((s) => s.stageId === st.id || s.stageId === `${st.id}-gate`)?.sessionId ||
            [...runArtifacts].reverse().find((a) => a.stageId === st.id)?.sessionId ||
            '';
          return h(
            'div',
            {
              key: st.id,
              style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '7px 9px', borderRadius: '8px', background: cardBg, border: cardBorder },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, fontSize: '12px' } },
              h('span', { style: { width: '18px', height: '18px', borderRadius: '999px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', fontWeight: 700, background: dotBg, color: dotColor, flexShrink: 0 } }, checkFailedThisStage ? '✗' : isDone ? '✓' : isCurrent ? '●' : String(idx + 1)),
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${idx + 1}. ${st.title}`),
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px', fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)' } },
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, stageEffectiveRole(st)),
              stageSessionMatch && typeof openSession === 'function' &&
                h(
                  'button',
                  {
                    type: 'button',
                    'data-ts-stage-session': stageSessionMatch,
                    title: 'Открыть чат этапа',
                    onClick: () => openSession(stageSessionMatch),
                    style: {
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '3px',
                      background: 'none',
                      border: 0,
                      padding: 0,
                      fontSize: '11px',
                      fontWeight: 600,
                      color: 'var(--ts-bs-accent, #2563eb)',
                      cursor: 'pointer',
                      flexShrink: 0,
                    },
                  },
                  h(TerminalIcon, { size: 11 }),
                  t('bsChatShort'),
                ),
            ),
          );
        }),
        policy === 'review' &&
          h(
            'div',
            {
              key: 'final-human-review',
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                padding: '7px 9px',
                borderRadius: '8px',
                background: run.phase === 'done' ? 'rgba(16,185,129,0.10)' : run.reviewPending ? 'rgba(245,158,11,0.14)' : 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04))',
                border: run.phase === 'done' ? '1px solid rgba(16,185,129,0.35)' : run.reviewPending ? '1px solid rgba(245,158,11,0.45)' : '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))',
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, fontSize: '12px' } },
              h('span', { style: { width: '18px', height: '18px', borderRadius: '999px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', fontWeight: 700, background: run.phase === 'done' ? '#10b981' : run.reviewPending ? '#f59e0b' : 'rgba(128,128,128,0.24)', color: run.phase === 'done' || run.reviewPending ? '#ffffff' : 'inherit', flexShrink: 0 } }, run.phase === 'done' ? '✓' : run.reviewPending ? '!' : String(stages.length + 1)),
              h('span', null, `${stages.length + 1}. ${t('bsFinalStepReview')}`),
            ),
            h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('bsFinalStepHuman')),
          ),
      ),

      // Unsaved changes top banner
      dirty &&
        h(
          'div',
          {
            style: {
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '8px',
              padding: '8px 10px',
              borderRadius: '8px',
              background: 'rgba(217,119,6,0.12)',
              border: '1px solid rgba(217,119,6,0.35)',
            },
          },
          h('strong', { style: { fontSize: '12px' } }, t('bsUnsavedHint')),
          h(
            'div',
            { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            h(
              'button',
              { type: 'button', disabled: busy, style: BTN('secondary'), onClick: resetDraft },
              t('bsResetChanges'),
            ),
            h(
              'button',
              { type: 'button', disabled: busy, style: BTN('primary'), onClick: () => sendAction('configure', configPayload, t('bsSaved')) },
              t('bsSaveSettings'),
            ),
          ),
        ),

      // Blocked dependencies banner
      run.phase === 'blocked_by_dependencies' && Array.isArray(run.blockedBy) && run.blockedBy.length > 0 &&
        h(
          'div',
          { style: { padding: '10px', borderRadius: '8px', background: 'rgba(217,119,6,0.12)', border: '1px solid rgba(217,119,6,0.3)' } },
          h('strong', null, t('bsBlockedBy')),
          h(
            'ul',
            { style: { margin: '6px 0 0 18px', padding: 0 } },
            ...run.blockedBy.map((b) => h('li', { key: b.id }, `${b.title} (${cardStatusLabel(b.status, t)})`)),
          ),
        ),

      // Running action bar
      (run.active || run.phase === 'waiting_answer' || run.phase === 'waiting_approval' || run.phase === 'lead_gate') &&
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
          run.activeSessionId && typeof openSession === 'function' &&
            h('button', { type: 'button', style: { ...BTN('secondary'), display: 'inline-flex', alignItems: 'center', gap: '5px' }, onClick: () => openSession(run.activeSessionId) }, h(TerminalIcon, { size: 13 }), t('bsOpenSession')),
          h('button', { type: 'button', disabled: busy, style: BTN('danger'), onClick: () => sendAction('stop', {}) }, t('bsStopPipeline')),
        ),

      // Queued by WIP limit or CWD write lock banner
      run.phase === 'queued_wip' && (() => {
        const isCwdConflict = run.wipKind === 'cwd_conflict';
        return h(
          'div',
          {
            'data-ts-wip-queued': 'true',
            'data-ts-wip-kind': isCwdConflict ? 'cwd_conflict' : (run.wipKind || 'wip'),
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              padding: '10px 12px',
              borderRadius: '9px',
              background: 'rgba(107,114,128,0.12)',
              border: '1px solid rgba(107,114,128,0.36)',
            },
          },
          h('strong', null, run.wipReason || t('bsWipQueuedTitle')),
          h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, isCwdConflict ? t('bsWipCwdConflictHint') : t('bsWipQueuedHint')),
          !isCwdConflict && h(
            'div',
            null,
            h('button', { type: 'button', disabled: busy, style: BTN('secondary'), onClick: () => sendAction('start', { force: true }) }, t('bsWipForceStart')),
          ),
        );
      })(),

      // Waiting tool permission approval alert (jump into model chat)
      run.phase === 'waiting_approval' &&
        h(
          'div',
          {
            'data-ts-waiting-approval': 'true',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              padding: '11px 13px',
              borderRadius: '9px',
              background: 'rgba(217,119,6,0.14)',
              border: '1px solid rgba(217,119,6,0.48)',
            },
          },
          h(
            'strong',
            null,
            `⚠ ${t('bsApprovalTitle')}${run.waitingDetail?.tool ? ` · ${run.waitingDetail.tool}` : ''}`,
          ),
          run.waitingDetail?.reason &&
            h('div', { style: { fontSize: '12px' } }, run.waitingDetail.reason),
          h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('bsApprovalHint')),
          (run.activeSessionId || run.lastSessionId) && typeof openSession === 'function' &&
            h(
              'div',
              null,
              h(
                'button',
                {
                  type: 'button',
                  style: { ...BTN('primary'), display: 'inline-flex', alignItems: 'center', gap: '6px' },
                  onClick: () => openSession(run.activeSessionId || run.lastSessionId),
                },
                h(TerminalIcon, { size: 13 }),
                t('bsApprovalJumpBtn'),
              ),
            ),
        ),

      // Waiting answer inline composer
      run.phase === 'waiting_answer' &&
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px', borderRadius: '8px', background: 'rgba(217,119,6,0.12)', border: '1px solid rgba(217,119,6,0.3)' } },
          h('strong', null, t('bsWaitingAnswer')),
          run.waitingDetail?.question && h('div', { style: { fontSize: '12px' } }, run.waitingDetail.question),
          h('input', {
            type: 'text',
            style: INPUT,
            value: answerText,
            placeholder: t('bsAnswerPlaceholder'),
            onChange: (e) => setAnswerText(e.target.value),
          }),
          h(
            'div',
            { style: { display: 'flex', gap: '8px' } },
            h(
              'button',
              {
                type: 'button',
                disabled: busy || !answerText.trim(),
                style: BTN('primary'),
                onClick: async () => {
                  const textToSend = answerText.trim();
                  if (!textToSend) return;
                  const ok = await sendAction('answer', { text: textToSend, sessionId: run.activeSessionId });
                  if (ok) setAnswerText('');
                },
              },
              t('bsSendAnswer'),
            ),
          ),
        ),

      // Waiting human stage approval
      run.phase === 'waiting_stage_approval' &&
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px', borderRadius: '8px', background: 'rgba(217,119,6,0.12)', border: '1px solid rgba(217,119,6,0.3)' } },
          h('strong', null, `${t('bsStageApprovalTitle')}: ${run.stageTitle || run.pendingStageId || ''}`),
          ext.summary &&
            h('div', {
              style: {
                whiteSpace: 'pre-wrap',
                maxHeight: '160px',
                overflow: 'auto',
                padding: '8px',
                borderRadius: '6px',
                background: 'var(--dsw-alias-bg-base, Canvas)',
                border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))',
              },
            }, ext.summary),
          h('input', {
            type: 'text',
            style: INPUT,
            value: stageNote,
            placeholder: t('bsApproveStageNote'),
            onChange: (e) => setStageNote(e.target.value),
          }),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h('button', { type: 'button', disabled: busy, style: BTN('primary'), onClick: () => sendAction('approve_stage', { note: stageNote.trim() }) }, t('bsApproveStage')),
            h('button', { type: 'button', disabled: busy, style: BTN('secondary'), onClick: () => sendAction('rework', { instructions: stageNote.trim() || 'Доработать текущий этап', fromStageId: run.stageId }) }, t('bsReworkBtn')),
          ),
        ),

      // Waiting final human review (Draft 2.0 accented verdict card)
      (run.phase === 'waiting_review' || run.reviewPending) &&
        (() => {
          const reviewCheckFailed = Boolean(run.checkResult && run.checkResult.ok === false);
          return h(
            'div',
            {
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '9px',
                padding: '12px 14px',
                borderRadius: '10px',
                background: reviewCheckFailed
                  ? 'linear-gradient(135deg, rgba(220,38,38,0.12), rgba(245,158,11,0.10))'
                  : 'linear-gradient(135deg, rgba(16,185,129,0.12), rgba(59,130,246,0.10))',
                border: reviewCheckFailed
                  ? '1px solid rgba(220,38,38,0.45)'
                  : '1px solid rgba(16,185,129,0.42)',
              },
            },
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
              h('strong', null, `${t('bsResultTitle')} · ${t('bsWaitingReviewTitle')}`),
              run.checkResult &&
                h(
                  'span',
                  {
                    style: PILL(
                      run.checkResult.ok ? 'rgba(16,185,129,0.18)' : 'rgba(220,38,38,0.18)',
                      run.checkResult.ok
                        ? 'var(--dsw-alias-state-success-primary, #10b981)'
                        : 'var(--dsw-alias-state-error-primary, #dc2626)',
                      run.checkResult.ok ? '1px solid rgba(16,185,129,0.42)' : '1px solid rgba(220,38,38,0.42)',
                    ),
                  },
                  run.checkResult.ok
                    ? t('bsCheckPassBadge')
                    : run.checkResult.timedOut
                      ? `${t('bsCheckFailBadge')} (${t('bsTimeoutShort')})`
                      : `${t('bsCheckFailBadge')} (exit ${run.checkResult.exitCode})`,
                ),
              run.leadVerdict &&
                h(
                  'span',
                  {
                    style: PILL(
                      run.leadVerdict.decision === 'accept' ? 'rgba(16,185,129,0.18)' : 'rgba(245,158,11,0.18)',
                      run.leadVerdict.decision === 'accept'
                        ? 'var(--dsw-alias-state-success-primary, #10b981)'
                        : 'var(--ts-bs-warn, #d97706)',
                      run.leadVerdict.decision === 'accept' ? '1px solid rgba(16,185,129,0.42)' : '1px solid rgba(245,158,11,0.42)',
                    ),
                  },
                  `${t('bsVerdictTitle')}: ${run.leadVerdict.decision === 'accept' ? t('bsVerdictAccept') : t('bsVerdictRework')}${run.leadVerdict.reason ? ` — ${run.leadVerdict.reason}` : ''}`,
                ),
            ),
            reviewCheckFailed &&
              h('div', { style: { fontSize: '12px', ...TEXT_ERROR } }, t('bsAcceptAnywayWarn')),
            ext.summary &&
              h('pre', {
                style: {
                  margin: 0,
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                  maxHeight: '190px',
                  overflow: 'auto',
                  fontSize: '12px',
                  padding: '9px 10px',
                  borderRadius: '7px',
                  background: 'var(--dsw-alias-bg-base, Canvas)',
                  border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))',
                },
              }, ext.summary),
            h('textarea', {
              rows: 2,
              style: INPUT,
              value: reworkText,
              placeholder: t('bsReworkReason'),
              onChange: (e) => setReworkText(e.target.value),
            }),
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
              h(
                'div',
                { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy,
                    style: reviewCheckFailed
                      ? BTN('secondary')
                      : { ...BTN('primary'), background: '#16a34a', borderColor: '#16a34a' },
                    onClick: () => sendAction('accept', {}),
                  },
                  t('bsAcceptDone'),
                ),
                h(
                  'select',
                  {
                    style: { ...INPUT, width: 'auto' },
                    value: reworkStageId,
                    onChange: (e) => setReworkStageId(e.target.value),
                  },
                  h('option', { value: '' }, t('bsAutoReworkStage')),
                  ...stages.map((st, idx) => h('option', { key: st.id, value: st.id }, `#${idx + 1} ${st.title}`)),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy,
                    style: reviewCheckFailed
                      ? BTN('primary')
                      : { ...BTN('secondary'), borderColor: 'rgba(245,158,11,0.45)', color: 'var(--ts-bs-warn, #d97706)' },
                    onClick: () => sendAction('rework', { instructions: reworkText.trim() || 'Доработать по замечаниям', ...(reworkStageId ? { fromStageId: reworkStageId } : {}) }),
                  },
                  t('bsReworkBtn'),
                ),
              ),
              h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, `${t('bsRoundCounter')}: ${run.reworkRound ?? 0} / ${maxReworkRounds}`),
            ),
          );
        })(),

      // Explicit start button when idle (gated by Layer-0 Dispatcher triage on first launch)
      !run.active && !run.reviewPending && run.phase !== 'waiting_stage_approval' &&
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          renderTriageCard(),
          needsTriageBeforeStart
            ? h(
                'div',
                { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy || triaging,
                    style: BTN(activeTriage ? 'secondary' : 'primary'),
                    onClick: runDispatcherTriage,
                  },
                  triaging ? t('bsTriageEvaluating') : t('bsTriageEvaluate'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy || triaging || creatingDraft || !activeTriage,
                    style: BTN(activeTriage ? 'primary' : 'secondary'),
                    onClick: async () => {
                      const triageMeta = {
                        confirmedAt: Date.now(),
                        signature: triageSignature,
                        verdict: activeTriage.verdict,
                        summary: activeTriage.summary,
                        source: activeTriage.source,
                      };
                      if (dirty) {
                        const configured = await sendAction('configure', { ...configPayload, triage: triageMeta, requireTriage: false });
                        if (!configured) return;
                      }
                      await sendAction('start', { triage: triageMeta });
                    },
                  },
                  t('bsTriageConfirmStart'),
                ),
              )
            : h(
                'div',
                { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy,
                    style: BTN('primary'),
                    onClick: async () => {
                      if (dirty) {
                        const configured = await sendAction('configure', configPayload);
                        if (!configured) return;
                      }
                      await sendAction('start', {});
                    },
                  },
                  t('bsStartPipeline'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy || triaging,
                    style: BTN('secondary'),
                    onClick: runDispatcherTriage,
                  },
                  triaging ? t('bsTriageEvaluating') : t('bsTriageReevaluate'),
                ),
              ),
        ),

      // Git worktree branch status & merge handoff card
      renderGitStatusCard(),

      // Result summary first (above settings accordion)
      showStandaloneSummary &&
        h(
          'div',
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              padding: '10px',
              borderRadius: '8px',
              background: 'var(--dsw-alias-bg-base, Canvas)',
              border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
            },
          },
          h('strong', { style: { fontSize: '12px' } }, t('bsResultTitle')),
          h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', maxHeight: '200px', overflow: 'auto', fontSize: '12px', fontFamily: 'inherit' } }, ext.summary),
        ),

      // Stage-tabbed Artifacts viewer (Draft 2.0; expanded by default when reviewPending or done)
      runArtifacts.length > 0 &&
        h(
          'details',
          { open: run.phase === 'done' || Boolean(run.reviewPending) },
          h('summary', { style: { cursor: 'pointer', fontWeight: 500 } }, `${t('bsArtifacts')} (${runArtifacts.length})`),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' } },
            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
              ...runArtifacts.map((art, idx) => {
                const isActive = idx === activeArtIdx;
                return h(
                  'button',
                  {
                    key: `${art.relativePath}-${idx}`,
                    type: 'button',
                    onClick: () => {
                      setSelectedArtIdx(idx);
                      const cacheKey = artifactCacheKey(art);
                      if (art.relativePath && art.persisted !== false && artifactCache[cacheKey] === undefined) {
                        void readArtifact(art);
                      }
                    },
                    style: {
                      padding: '4px 10px',
                      borderRadius: '7px',
                      fontSize: '12px',
                      fontWeight: isActive ? 600 : 500,
                      cursor: 'pointer',
                      border: isActive ? '1px solid var(--dsw-alias-brand-primary, #3b82f6)' : '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
                      background: isActive ? 'rgba(59,130,246,0.14)' : 'var(--dsw-alias-bg-base, Canvas)',
                      color: 'var(--dsw-alias-label-primary, inherit)',
                    },
                  },
                  `${idx + 1}. ${art.stageTitle || art.stageId}${art.persisted === false ? ' ⚠' : ''}`,
                );
              }),
            ),
            activeArt && (() => {
              const activeCacheKey = artifactCacheKey(activeArt);
              const activeCached = artifactCache[activeCacheKey];
              return h(
                'div',
                { style: { padding: '8px 10px', borderRadius: '8px', background: 'var(--dsw-alias-bg-base, Canvas)', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))', display: 'flex', flexDirection: 'column', gap: '6px' } },
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                    h('strong', { style: { fontSize: '12px' } }, `${activeArt.stageTitle || activeArt.stageId} · ${activeArt.role} · r${activeArt.round}`),
                    activeArt.persisted === false &&
                      h('span', { className: 'badge badge-warn', 'data-ts-artifact-unpersisted': activeArt.relativePath }, t('bsArtifactNotPersisted')),
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
                    activeArt.sessionId && typeof openSession === 'function' &&
                      h(
                        'button',
                        {
                          type: 'button',
                          'data-ts-artifact-session': activeArt.sessionId,
                          style: { ...BTN('secondary'), display: 'inline-flex', alignItems: 'center', gap: '4px' },
                          onClick: () => openSession(activeArt.sessionId),
                        },
                        h(TerminalIcon, { size: 12 }),
                        t('bsOpenStageChat'),
                      ),
                    activeCached?.status === 'error'
                      ? h('button', { type: 'button', 'data-ts-artifact-retry': activeArt.relativePath, style: BTN('secondary'), onClick: () => void readArtifact(activeArt, true) }, t('bsRetryRead'))
                      : h('button', { type: 'button', style: BTN('secondary'), onClick: () => void readArtifact(activeArt) }, (openArtifact === activeCacheKey || activeCached?.status === 'ok') ? t('bsHideFull') : t('bsReadFull')),
                  ),
                ),
                activeArt.persisted === false && activeArt.writeError &&
                  h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-status-danger, #dc2626)' }, 'data-ts-artifact-write-error': activeArt.relativePath }, activeArt.writeError),
                activeCached?.status === 'error'
                  ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-status-danger, #dc2626)' }, 'data-ts-artifact-read-error': activeArt.relativePath }, activeCached.error)
                  : h(
                      'pre',
                      { style: { margin: 0, whiteSpace: 'pre-wrap', maxHeight: '240px', overflow: 'auto', fontSize: '12px', fontFamily: 'ui-monospace, Consolas, monospace' } },
                      activeCached?.status === 'ok' ? activeCached.content : (activeArt.summary ?? '…'),
                    ),
              );
            })(),
          ),
        ),

      // Consultations 1-line summary bar + expandable history
      Array.isArray(run.consultations) && run.consultations.length > 0 &&
        h(
          'details',
          null,
          h(
            'summary',
            { style: { cursor: 'pointer', fontWeight: 500, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
            h(
              'span',
              null,
              `${t('bsConsults')} (${run.consultations.length}): ${run.consultations[run.consultations.length - 1].fromRole} → ${run.consultations[run.consultations.length - 1].toRole} — ${String(run.consultations[run.consultations.length - 1].question || '').slice(0, 70)}`,
            ),
            h('span', { style: PILL('rgba(16,185,129,0.16)', 'var(--ts-bs-ok, #059669)', '1px solid rgba(16,185,129,0.35)') }, t('bsAnswerReady')),
          ),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' } },
            ...run.consultations.map((c, idx) =>
              h(
                'div',
                { key: idx, style: { padding: '8px 10px', borderRadius: '8px', background: 'var(--dsw-alias-bg-base, Canvas)', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))', fontSize: '12px' } },
                h('strong', null, `${c.fromRole} → ${c.toRole}: `),
                h('span', null, c.question),
                h('div', { style: { color: 'var(--dsw-alias-label-secondary, inherit)', marginTop: '4px' } }, c.answerSummary),
              ),
            ),
          ),
        ),

      // Settings accordion (collapsed by default with compact summary)
      h(
        'details',
        {
          open: configOpen,
          onToggle: (e) => setConfigOpen(Boolean(e.currentTarget?.open)),
        },
        h(
          'summary',
          { style: { cursor: 'pointer', fontWeight: 500 } },
          `${t('bsConfigToggle')} — ${selectedTeam?.name ?? ''} · ${selectedPipeline.name} · ${policy === 'auto' ? t('bsPolicyAuto') : t('bsPolicyReview')}${gitEnabled ? ' · 🌿 worktree' : ''}${dependsOn.length ? ` · 🔗 ${dependsOn.length}` : ''}`,
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '10px' } },
          renderGitSettingsBlock({ markDirty: true }),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '8px' } },
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
              t('bsTeam'),
              h(
                'select',
                {
                  style: INPUT,
                  value: teamId,
                  onChange: (e) => {
                    const nextId = e.target.value;
                    setDirty(true);
                    setTeamId(nextId);
                    const tm = teams.find((x) => x.id === nextId);
                    if (tm?.defaultPipelineId && (!ext.pipelineId || ext.pipelineId === 'preset:quick')) {
                      setPipelineId(tm.defaultPipelineId);
                    }
                  },
                },
                ...teams.map((tm) => h('option', { key: tm.id, value: tm.id }, `${tm.name} · v${tm.revision}`)),
              ),
            ),
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              t('bsPipeline'),
              h(
                'select',
                {
                  style: INPUT,
                  value: pipelineId,
                  onChange: (e) => { setDirty(true); setPipelineId(e.target.value); },
                },
                ...pipelines.map((p) => h('option', { key: p.id, value: p.id }, p.name)),
              ),
            ),
          ),

          // Per-stage role mapping
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('span', { style: { fontWeight: 500 } }, t('bsRoleMapping')),
            ...stages.map((st, idx) => {
              const resolvedDefault = selectedTeam
                ? resolveRoleForStage(st.role, {
                    roles: selectedTeam.roles ?? [],
                    coordinator: { name: selectedTeam.coordinator },
                  })
                : st.role;
              const currentOverride = typeof stageRoles[st.id] === 'string' ? stageRoles[st.id] : '';
              return h(
                'div',
                { key: st.id, style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '8px', alignItems: 'center' } },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('span', null, `${idx + 1}. ${st.title}`),
                  st.readOnly && h('span', { style: PILL() }, t('bsBadgeReadOnly')),
                  st.gate === 'lead' && h('span', { style: PILL() }, t('bsBadgeGateLead')),
                  st.gate === 'human' && h('span', { style: PILL() }, t('bsBadgeGateHuman')),
                ),
                h(
                  'select',
                  {
                    style: INPUT,
                    value: currentOverride,
                    onChange: (e) => {
                      const val = e.target.value;
                      setDirty(true);
                      setStageRoles((prev) => {
                        const next = { ...prev };
                        if (!val) delete next[st.id];
                        else next[st.id] = val;
                        return next;
                      });
                    },
                  },
                  h('option', { value: '' }, `${t('bsDefaultRole')} (${resolvedDefault})`),
                  ...availableTeamRoles.map((roleName) => h('option', { key: roleName, value: roleName }, roleName)),
                ),
              );
            }),
          ),

          h(
            'label',
            { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            t('bsCriteria'),
            h('textarea', {
              rows: 3,
              style: INPUT,
              value: criteria,
              onChange: (e) => { setDirty(true); setCriteria(e.target.value); },
            }),
          ),

          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px' } },
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
              t('bsCriteriaVis'),
              h(
                'select',
                {
                  style: INPUT,
                  value: criteriaVisibility,
                  onChange: (e) => { setDirty(true); setCriteriaVisibility(e.target.value); },
                },
                h('option', { value: 'lead_only' }, t('bsVisLeadOnly')),
                h('option', { value: 'all' }, t('bsVisAll')),
              ),
            ),
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              t('bsPolicy'),
              h(
                'select',
                {
                  style: INPUT,
                  value: policy,
                  onChange: (e) => { setDirty(true); setPolicy(e.target.value); },
                },
                h('option', { value: 'review' }, t('bsPolicyReview')),
                h('option', { value: 'auto' }, t('bsPolicyAuto')),
              ),
            ),
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              t('bsMaxRework'),
              h('input', {
                type: 'number',
                min: 0,
                max: 5,
                style: INPUT,
                value: maxReworkRounds,
                onChange: (e) => { setDirty(true); setMaxReworkRounds(Number(e.target.value) || 0); },
              }),
            ),
          ),

          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '12px' } },
            h(
              'label',
              { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
              h('input', {
                type: 'checkbox',
                checked: autoStartOnTodo,
                onChange: (e) => { setDirty(true); setAutoStartOnTodo(Boolean(e.target.checked)); },
              }),
              t('bsAutoStart'),
            ),
            h(
              'label',
              { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
              h('input', {
                type: 'checkbox',
                checked: memoryMode !== 'off',
                onChange: (e) => { setDirty(true); setMemoryMode(e.target.checked ? 'inject' : 'off'); },
              }),
              t('bsMemory'),
            ),
          ),

          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            h('span', { style: { fontWeight: 500 } }, t('bsDependsOn')),
            otherCards.length === 0
              ? h('span', { style: { opacity: 0.72 } }, t('bsNoOtherCards'))
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '110px', overflow: 'auto', padding: '6px', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))', borderRadius: '6px', background: 'var(--dsw-alias-bg-base, Canvas)' } },
                  ...otherCards.map((other) =>
                    h(
                      'label',
                      { key: other.id, style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                      h('input', {
                        type: 'checkbox',
                        checked: dependsOn.includes(other.id),
                        onChange: () => toggleDep(other.id),
                      }),
                      h('span', null, `${other.title} · ${cardStatusLabel(other.status, t)}`),
                    ),
                  ),
                ),
          ),

          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h('button', { type: 'button', disabled: busy, style: BTN('primary'), onClick: () => sendAction('configure', configPayload, t('bsSaved')) }, t('bsSaveSettings')),
            dirty && h('button', { type: 'button', disabled: busy, style: BTN('secondary'), onClick: resetDraft }, t('bsResetChanges')),
          ),
        ),
      ),

      run.error && h('div', { style: TEXT_ERROR }, run.error),
      err && h('div', { style: TEXT_ERROR }, err),
      notice && h('div', { style: TEXT_SUCCESS }, notice),
    );
  }

  function SettingsSection({ dispatch }) {
    const snap = useBoardSnapshot();
    const catalog = snap?.extensions?.['team-studio'] ?? {};
    const wipInfo = catalog.wip ?? {};
    const projectLimits = wipInfo.projectLimits ?? {};
    const activeByProject = wipInfo.activeByProject ?? {};
    const wsKeys = wipInfo.workspaceProjectKeys ?? {};
    const [busyKey, setBusyKey] = React.useState('');

    const projectMap = new Map();
    for (const card of snap?.tasks ?? []) {
      const cardExt = card?.integrations?.['team-studio'] ?? {};
      const key = resolveClientProjectKey({ workspaceId: card.workspaceId ?? '', cwd: cardExt.cwd ?? '', catalog });
      if (!key) continue;
      if (!projectMap.has(key)) {
        const displayCwd = cardExt.cwd || (key.startsWith('cwd:') ? key.slice(4) : key);
        const label = displayCwd.split(/[\\/]/).filter(Boolean).at(-1) || displayCwd;
        projectMap.set(key, {
          key,
          label,
          fullPath: displayCwd,
          workspaceId: card.workspaceId ?? '',
          cwd: cardExt.cwd ?? '',
        });
      }
    }
    for (const [key] of Object.entries(projectLimits)) {
      if (!projectMap.has(key)) {
        const display = key.startsWith('cwd:') ? key.slice(4) : key.startsWith('ws:') ? key.slice(3) : key;
        const label = display.split(/[\\/]/).filter(Boolean).at(-1) || display;
        const matchedWs = Object.entries(wsKeys).find(([, v]) => v === key)?.[0] ?? '';
        projectMap.set(key, { key, label, fullPath: display, workspaceId: matchedWs, cwd: '' });
      }
    }
    const projects = [...projectMap.values()];

    const updateLimit = async (proj, val) => {
      if (typeof dispatch !== 'function') return;
      setBusyKey(proj.key);
      try {
        const num = Number(val || 0);
        const limit = Number.isFinite(num) && num >= 1 ? Math.max(1, Math.min(32, Math.trunc(num))) : 0;
        await dispatch({
          extensionId: 'team-studio',
          action: 'set_project_wip',
          payload: {
            projectKey: proj.key,
            workspaceId: proj.workspaceId,
            cwd: proj.cwd,
            limit,
          },
        });
      } finally {
        setBusyKey('');
      }
    };

    return h(
      'section',
      { style: BOX, 'data-ts-settings-wip': 'true' },
      h('strong', null, t('bsSettingsWipTitle')),
      h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('bsSettingsWipDesc')),
      projects.length === 0
        ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('bsSettingsNoProjects'))
        : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            ...projects.map((proj) => {
              const limit = Number(projectLimits[proj.key] ?? 0);
              const activeCount = Number(activeByProject[proj.key] ?? 0);
              return h(
                'div',
                {
                  key: proj.key,
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    flexWrap: 'wrap',
                    padding: '6px 9px',
                    borderRadius: '8px',
                    background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04))',
                    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))',
                  },
                },
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }, title: proj.fullPath },
                  h('strong', { style: { fontSize: '12px' } }, proj.label),
                  h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)', overflow: 'hidden', textOverflow: 'ellipsis' } }, `${proj.fullPath} · ${t('bsActiveCountLabel')}: ${activeCount}`),
                ),
                h(
                  'select',
                  {
                    style: { ...INPUT, width: 'auto', minWidth: '140px' },
                    disabled: busyKey === proj.key,
                    value: limit > 0 ? String(limit) : '0',
                    onChange: (e) => { void updateLimit(proj, e.target.value); },
                  },
                  h('option', { value: '0' }, t('bsWipUnlimited')),
                  ...[1, 2, 3, 4, 5, 6, 8, 10, 16].map((n) => h('option', { key: n, value: String(n) }, `${n} ${t('bsMaxShort')}`)),
                ),
              );
            }),
          ),
    );
  }

  return { CardDecoration, DetailSection, SettingsSection };
}
