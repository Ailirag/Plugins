import { localizedPipelineName, localizedStageTitle } from './pipeline-recipes.js';

const COLUMNS = ['backlog', 'ready', 'running', 'review', 'done', 'blocked'];
const MIME = 'application/x-dsh-task-card';
const COLUMN_MIME = 'application/x-dsh-board-column';
const FILTERS = ['all', 'working', 'awaiting', 'results', 'problems'];
// Presentation heuristic only. No records are deleted, reclassified or persisted.
const SERVICE_PREFIX = /^\s*\[(?:self-test|помощник|e5 smoke)\]/i;
export const boardText = {
  en: { board_all: 'All', board_working: 'Working', board_awaiting: 'Awaiting me', board_results: 'Results', board_problems: 'Problems', boardSearch: 'Search tasks', boardAllTeams: 'All teams', boardTeamFilter: 'Team', boardShowService: 'Show completed service tasks', boardHideService: 'Hide completed service tasks', boardServiceHidden: 'completed service tasks hidden', boardServiceRule: 'Only completed service history with title prefixes [Self-test], [Помощник], [E5 smoke] is hidden. New tasks and active or pending decisions stay visible. Nothing is deleted.', boardShown: 'Shown', boardHideEmpty: 'Hide empty columns', boardNoMatches: 'No matching tasks. Change the filters to see more.', boardMore: 'Details and actions', historicalVersion: 'Historical version', inspectExecution: 'Inspect execution', inspectResult: 'Review result', boardRunError: 'Execution needs attention. Open the details.', technicalDetails: 'Technical details', awaitingTeam: '⏳ Team not selected', awaitingTeamPublish: '⏳ Awaiting team publication', assignTeam: 'Select team', boardScenario: 'Scenario', upgradeTeamBtn: '⬆ Update to v', openChatBtn: '>_ Chat', waitingChatBanner: '⏸ Waiting for confirmation/reply in chat', openWaitingChatBtn: '⏸ Reply', chatActiveBadge: '💬 Chat active', reworkRoundBadge: '↻ Rework #', cloneCardBtn: '⧉', cloneCardTitle: 'Create a new task prefilled from this card', colSessionReuseRole: '💬 role chat', colSessionFresh: '🆕 new chat', colSessionReuseCard: '🔗 shared chat', colReadOnly: 'RO', colAutoAdvance: '⏭ auto', colDoneReady: '✓ Stage ready', advanceToBtn: '→', advanceToReviewBtn: '→ Review', rerunStageBtn: '↻ Re-run', returnBacklogBtn: '↩ Inbox', returnBacklogTitle: 'Return task to Inbox (Backlog)', moveQuickPlaceholder: '⇄ Move…', statusPillAwaiting: 'Awaiting reply', statusPillRunning: 'Running', statusPillChatRunning: 'Chat running', statusPillProblem: 'Attention', statusPillStageDone: 'Stage ready', statusPillReview: 'In review', statusPillDone: 'Done', statusPillReady: 'Queued', statusPillBacklog: 'Inbox', continueAdoptBtn: '▶ Adopt chat →', continueStageBtn: '▶ Continue:' },
  ru: { board_all: 'Все', board_working: 'В работе', board_awaiting: 'Ждут меня', board_results: 'Результаты', board_problems: 'Проблемы', boardSearch: 'Поиск задач', boardAllTeams: 'Все команды', boardTeamFilter: 'Команда', boardShowService: 'Показать завершённые служебные задачи', boardHideService: 'Скрыть завершённые служебные задачи', boardServiceHidden: 'завершённых служебных задач скрыто', boardServiceRule: 'Скрыта только завершённая служебная история с префиксами [Self-test], [Помощник], [E5 smoke]. Новые задачи, активные запуски и ожидающие решения остаются видимыми. Ничего не удаляется.', boardShown: 'Показано', boardHideEmpty: 'Скрыть пустые колонки', boardNoMatches: 'Нет подходящих задач. Измените фильтры.', boardMore: 'Детали и действия', historicalVersion: 'Историческая версия', inspectExecution: 'Ход работы', inspectResult: 'Результат', boardRunError: 'Выполнение требует внимания. Откройте детали.', technicalDetails: 'Технические детали', awaitingTeam: '⏳ Команда не выбрана', awaitingTeamPublish: '⏳ Ждёт публикации команды', assignTeam: 'Выбрать команду', boardScenario: 'Сценарий', upgradeTeamBtn: '⬆ До v', openChatBtn: '>_ Чат', waitingChatBanner: '⏸ Ждёт подтверждения / ответа в чате', openWaitingChatBtn: '⏸ В чат', chatActiveBadge: '💬 Диалог активен', reworkRoundBadge: '↻ Доработка #', cloneCardBtn: '⧉', cloneCardTitle: 'Создать новую задачу на основе этой карточки', colSessionReuseRole: '💬 сеанс роли', colSessionFresh: '🆕 отд. сеанс', colSessionReuseCard: '🔗 общ. сеанс', colReadOnly: 'RO', colAutoAdvance: '⏭ авто', colDoneReady: '✓ Этап готов', advanceToBtn: '→', advanceToReviewBtn: '→ На проверку', rerunStageBtn: '↻ Повтор', returnBacklogBtn: '↩ Входящие', returnBacklogTitle: 'Вернуть задачу во Входящие (бэклог)', moveQuickPlaceholder: '⇄ Куда…', statusPillAwaiting: 'Ждёт решения', statusPillRunning: 'В работе', statusPillChatRunning: 'Сессия работает', statusPillProblem: 'Сбой / Блок', statusPillStageDone: 'Этап готов', statusPillReview: 'На проверке', statusPillDone: 'Готово', statusPillReady: 'К запуску', statusPillBacklog: 'Входящие', continueAdoptBtn: '▶ Учесть чат →', continueStageBtn: '▶ Продолжить:' },
};
// Column-layout UI strings merged separately to keep the dictionary sources reviewable.
boardText.en = { ...boardText.en, boardColumnsBtn: '⚙ Columns', boardColumnsTitle: 'Board columns', boardColumnsScope: 'View', boardColumnsScopeDefault: 'Default view (all teams)', boardColumnsScopeTeam: 'Team-specific view', boardColumnSystem: 'System', boardColumnHiddenCount: 'In hidden columns', boardColumnShowHidden: 'show', boardColumnsHiddenHint: 'Cards in hidden columns are kept, never deleted. Showing the columns reveals them.', boardColumnsReset: 'Reset to default', boardColumnsPresetAll: 'All columns', boardColumnsPresetKanban: 'Kanban focus', boardColumnsPresetCompact: 'Compact control', boardColumnsCustomTitle: 'Custom title', boardColumnsDragHint: 'Drag a column header to reorder. Cards in hidden columns are kept, not deleted.', boardColumnUp: 'Move column up', boardColumnDown: 'Move column down' };
boardText.ru = { ...boardText.ru, boardColumnsBtn: '⚙ Колонки', boardColumnsTitle: 'Колонки доски', boardColumnsScope: 'Вид', boardColumnsScopeDefault: 'Общий вид (все команды)', boardColumnsScopeTeam: 'Вид для этой команды', boardColumnSystem: 'Системная', boardColumnHiddenCount: 'В скрытых колонках', boardColumnShowHidden: 'показать', boardColumnsHiddenHint: 'Карточки в скрытых колонках сохраняются, а не удаляются. Показ колонок возвращает их на доску.', boardColumnsReset: 'Сбросить по умолчанию', boardColumnsPresetAll: 'Все колонки', boardColumnsPresetKanban: 'Фокус на ролевом канбане', boardColumnsPresetCompact: 'Компактный контроль', boardColumnsCustomTitle: 'Своё название', boardColumnsDragHint: 'Перетащите заголовок колонки, чтобы изменить порядок. Карточки в скрытых колонках сохраняются, а не удаляются.', boardColumnUp: 'Переместить колонку выше', boardColumnDown: 'Переместить колонку ниже', boardArchiveBtn: 'Архив', boardArchiveDaysLabel: 'Убирать «Готово»/«Блок» с доски через', boardArchiveDaysSuffix: 'дн. (0 — не убирать)', boardArchiveDaysHint: 'Карточки уходят в архив: история сохраняется, возврат кнопкой в «Архиве».', boardRestoreBtn: '↩ Вернуть на доску', boardArchivedBadge: '🗄 В архиве', boardTimeNow: 'сейчас', boardTimeMinutes: 'мин', boardTimeHours: 'ч', boardTimeDays: 'дн' };
boardText.en = { ...boardText.en, boardArchiveBtn: 'Archive', boardArchiveDaysLabel: 'Archive done/blocked cards after', boardArchiveDaysSuffix: 'days (0 — keep forever)', boardArchiveDaysHint: 'Cards move to the archive: history is kept, restore from the Archive view.', boardRestoreBtn: '↩ Restore to board', boardArchivedBadge: '🗄 Archived', boardArchiveCardBtn: '🗄 Archive', boardArchiveCardTitle: 'Move card off the board to Archive (restorable)', boardDeleteCardBtn: '🗑 Delete', boardDeleteCardTitle: 'Permanently delete this card and its run history', boardDeleteCardConfirm: 'Permanently delete this task and all its run history? This cannot be undone.', boardTimeNow: 'now', boardTimeMinutes: 'm', boardTimeHours: 'h', boardTimeDays: 'd', boardNoTasksYet: 'No tasks yet. Click "New task" above or send a task from chat.', priorityLabel: 'Priority', cwdBusyHint: 'Folder is busy with another write task — enable Git worktree or wait until it finishes.', recoveryCardHint: 'Interrupted run requires recovery — open to resume or stop and free folder.', quickAddPlaceholder: 'Quick add to Inbox…', quickAddSubmit: 'Add', acceptCardBtn: '✓ Accept result', acceptCardTitle: 'Accept execution result and move to Done', boardBulkArchiveDone: 'Archive Done', boardClearArchiveBtn: 'Clear archive', boardClearArchiveConfirm: 'Permanently delete all archived cards and their run history? This cannot be undone.', cancelItemBtn: 'Cancel task', cancelItemTitle: 'Cancel active run or move task to Blocked', cancelItemConfirm: 'Cancel this task? Active execution will be stopped and the task moved to Blocked.', boardSortLabel: 'Sort', boardSortTime: 'By time', boardSortPriority: 'By priority', boardSortActivity: 'By activity', boardResetFilters: 'Reset filters', boardCompactBtn: 'Compact', colAutoStart: '▶ Auto-start', archiveInspectBtn: 'Open history', undoArchiveBanner: 'Archived:', undoBtn: 'Undo', confirmTitle: 'Confirm action' };
boardText.ru = { ...boardText.ru, boardArchiveCardBtn: '🗄 В архив', boardArchiveCardTitle: 'Убрать карточку с доски в архив (можно вернуть)', boardDeleteCardBtn: '🗑 Удалить', boardDeleteCardTitle: 'Удалить карточку и всю её историю запусков навсегда', boardDeleteCardConfirm: 'Удалить задачу и всю её историю запусков навсегда? Это действие нельзя отменить.', boardNoTasksYet: 'Задач пока нет. Нажмите «Новая задача» выше или отправьте задачу из чата.', priorityLabel: 'Приоритет', cwdBusyHint: 'Папка занята другой пишущей задачей — включите Git-ветку (worktree) или дождитесь завершения.', recoveryCardHint: 'Запуск прерван и требует восстановления — откройте карточку, чтобы продолжить или остановить.', quickAddPlaceholder: 'Быстро добавить задачу во «Входящие»…', quickAddSubmit: 'Добавить', acceptCardBtn: '✓ Принять результат', acceptCardTitle: 'Принять результат выполнения и перенести в Готово', boardBulkArchiveDone: 'В архив готовые', boardClearArchiveBtn: 'Очистить архив', boardClearArchiveConfirm: 'Удалить все архивные карточки и их историю навсегда? Это действие нельзя отменить.', cancelItemBtn: 'Отменить задачу', cancelItemTitle: 'Остановить активный запуск или перенести задачу в Заблокировано', cancelItemConfirm: 'Отменить задачу? Активный запуск будет остановлен, а карточка перенесена в «Блок».', boardSortLabel: 'Сортировка', boardSortTime: 'По времени', boardSortPriority: 'По приоритету', boardSortActivity: 'По активности', boardResetFilters: 'Сбросить фильтры', boardCompactBtn: 'Компактно', colAutoStart: '▶ Автозапуск', archiveInspectBtn: 'Открыть историю', undoArchiveBanner: 'Убрано в архив:', undoBtn: 'Отменить', confirmTitle: 'Подтверждение' };
/** Time the card entered its current column; drives card labels, within-column sorting and the archive sweep. */
export function cardTimeOf(item) {
  const value = item?.statusChangedAt ?? item?.updatedAt ?? item?.createdAt;
  return Number.isFinite(value) ? value : 0;
}
/** Compact relative age: "now", "7 m", "3 h", "12 d", then a locale date for older cards. */
export function relativeBoardTime(at, label) {
  const diff = Math.max(0, Date.now() - at);
  if (diff < 60000) return label('boardTimeNow', 'now');
  if (diff < 3600000) return `${Math.floor(diff / 60000)} ${label('boardTimeMinutes', 'm')}`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} ${label('boardTimeHours', 'h')}`;
  if (diff < 30 * 86400000) return `${Math.floor(diff / 86400000)} ${label('boardTimeDays', 'd')}`;
  try { return new Date(at).toLocaleDateString(); } catch { return String(at); }
}
/** Merge a saved column order into the currently known columns: stale keys drop, new keys append in default order. */
export function mergeBoardColumnOrder(defaultColumns, columnOrder) {
  const base = [...defaultColumns];
  if (!Array.isArray(columnOrder) || columnOrder.length === 0) return base;
  const known = new Set(base);
  const ordered = [];
  for (const key of columnOrder) {
    if (known.has(key) && !ordered.includes(key)) ordered.push(key);
  }
  for (const key of base) if (!ordered.includes(key)) ordered.push(key);
  return ordered;
}
function isOpenableSessionId(id) {
  const sid = String(id ?? '').trim();
  return Boolean(sid && !sid.startsWith('team-studio-next-') && !sid.startsWith('team-studio-'));
}
function cardSessionId(item, run, waitingChat, activeChat) {
  if (isOpenableSessionId(waitingChat?.sessionId)) return waitingChat.sessionId;
  if (isOpenableSessionId(activeChat?.sessionId)) return activeChat.sessionId;
  const execSessions = Array.isArray(run?.executionSessions) ? run.executionSessions : [];
  for (let i = execSessions.length - 1; i >= 0; i -= 1) {
    if (isOpenableSessionId(execSessions[i]?.sessionId)) return execSessions[i].sessionId;
  }
  if (isOpenableSessionId(item?.roleSessions?.primary)) return item.roleSessions.primary;
  for (const sid of Object.values(item?.roleSessions ?? {}).reverse()) {
    if (isOpenableSessionId(sid)) return sid;
  }
  if (isOpenableSessionId(item?.lastChatTurn?.sessionId)) return item.lastChatTurn.sessionId;
  return '';
}
function category(item, run, hasPendingCommand = false, hasWaitingChat = false, hasActiveChat = false) {
  if (!item.activeRunId && ['backlog', 'ready'].includes(item.status)) return 'all';
  // A fresh active run overrides both a stale column and older failures.
  if (run?.status === 'waiting_input' || hasPendingCommand || hasWaitingChat) return 'awaiting';
  if (hasActiveChat) return 'working';
  if (['failed', 'cancelled', 'recovery_required'].includes(run?.status)) return 'problems';
  if (run?.status === 'paused') return 'awaiting';
  if (['running', 'pending'].includes(run?.status)) return 'working';
  if (run?.status === 'succeeded') return 'results';
  if (item.status === 'blocked') return 'problems';
  if (item.status === 'running') return 'working';
  if (['review', 'done'].includes(item.status)) return 'results';
  return 'all';
}

const BOARD_PREFS_KEY = 'teamStudio.boardPrefs';
function readBoardPrefs() {
  try {
    const raw = globalThis.window?.localStorage?.getItem(BOARD_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}
function writeBoardPrefs(next) {
  try { globalThis.window?.localStorage?.setItem(BOARD_PREFS_KEY, JSON.stringify(next)); } catch {}
}
function formatDurationCompact(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 1) return '<1s';
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

/** Presentation only: action metadata is a hint, never authority or a grant. */
export function createTaskBoard({ React, h, t, status, humanError }) {
  const label = (key, fallback) => { const value = t(key); return value && value !== key ? value : fallback; };
  const reasonText = reason => label(`action_${reason}`, ({
    metadata_unavailable: 'Actions unavailable. Refresh the board.',
    stale_metadata: 'This card changed. Refresh the board before moving it.',
    move_forbidden: 'The server does not allow moving this card to this column.',
    action_forbidden: 'This action is not currently available.',
  })[reason] ?? String(reason || 'This action is not currently available.'));
  const errorText = error => humanError ? humanError(error) : (error?.message || String(error));
  return function TaskBoard({ items = [], runs = [], teamRevisions = [], workflowRevisions = [], actionsByItem = {}, pendingCommandRunIds = [], waitingChatByItem = {}, activeChatByItem = {}, busy = false, boardLayouts = {}, boardSettings = {}, archivedCount: propArchivedCount,
    onMove, onStart, onContinue, onEdit, onClone, onInspect, onAccept, onUpgradeTeam, onOpenSession, onSaveLayout, onSaveSettings, onArchiveItem, onDeleteItem, onRestoreArchive, onArchiveChange, onQuickAdd, onBulkArchiveDone, onClearArchive, onCancelItem, onConfirm, undoArchiveInfo, onUndoArchive, selectedItemId }) {
    const initialPrefs = React.useRef(readBoardPrefs());
    const pending = React.useRef(new Set());
    const drag = React.useRef(null);
    const pointerOrigin = React.useRef(null);
    const latest = React.useRef(null);
    const [draggedId, setDraggedId] = React.useState(null);
    const [pendingIds, setPendingIds] = React.useState([]);
    const [notice, setNotice] = React.useState('');
    const [filter, setFilter] = React.useState(FILTERS.includes(initialPrefs.current.filter) ? initialPrefs.current.filter : 'all');
    const [query, setQuery] = React.useState('');
    const [teamFilter, setTeamFilter] = React.useState(typeof initialPrefs.current.teamFilter === 'string' ? initialPrefs.current.teamFilter : '');
    const [showService, setShowService] = React.useState(Boolean(initialPrefs.current.showService));
    const [hideEmpty, setHideEmpty] = React.useState(initialPrefs.current.hideEmpty !== undefined ? Boolean(initialPrefs.current.hideEmpty) : true);
    const [sort, setSort] = React.useState(['time', 'priority', 'activity'].includes(initialPrefs.current.sort) ? initialPrefs.current.sort : 'time');
    const [compact, setCompact] = React.useState(Boolean(initialPrefs.current.compact));
    const [quickTitle, setQuickTitle] = React.useState('');
    const [quickBusy, setQuickBusy] = React.useState(false);
    const [showLayoutPanel, setShowLayoutPanel] = React.useState(false);
    const [draggedColumn, setDraggedColumn] = React.useState(null);
    const [customTitleDraft, setCustomTitleDraft] = React.useState({});
    const [showArchive, setShowArchive] = React.useState(false);
    const [archiveDaysDraft, setArchiveDaysDraft] = React.useState('');
    const skipBlurCommit = React.useRef(new Set());
    const columnDrag = React.useRef(null);
    React.useEffect?.(() => {
      writeBoardPrefs({ filter, teamFilter, showService, hideEmpty, sort, compact });
    }, [filter, teamFilter, showService, hideEmpty, sort, compact]);
    async function askConfirm(message, title = label('confirmTitle', boardText.en.confirmTitle)) {
      if (typeof onConfirm === 'function') return Boolean(await onConfirm({ title, message }));
      const fn = typeof window !== 'undefined' && typeof window?.confirm === 'function'
        ? window.confirm
        : (typeof globalThis.window?.confirm === 'function' ? globalThis.window.confirm : null);
      return fn ? Boolean(fn(message)) : false;
    }
    const fireConfirm = fn => () => {
      const p = fn();
      const hasNative = (typeof document === 'undefined' || typeof document?.createElement !== 'function')
        && (typeof window !== 'undefined' ? typeof window?.confirm === 'function' : typeof globalThis.window?.confirm === 'function');
      if (hasNative) return p;
    };
    const runFor = item => runs.find(run => run.id === (item.activeRunId ?? item.history?.at(-1)));
    const teamFor = item => teamRevisions.find(team => team.id === item.teamRevisionId);
    const teamName = item => teamFor(item)?.team?.name || runFor(item)?.snapshot?.team?.name || (!item.teamRevisionId ? label('awaitingTeam', boardText.en.awaitingTeam) : label('unnamedTeam', 'Unnamed team'));
    // Hide only confirmed historical service runs; never conceal an active or unresolved decision.
    const historicalService = item => SERVICE_PREFIX.test(item.title ?? '') && !item.activeRunId
      && ['review', 'done', 'blocked'].includes(item.status)
      && ['succeeded', 'failed', 'cancelled'].includes(runFor(item)?.status);
    const serviceCount = items.filter(historicalService).length;
    const search = query.trim().toLocaleLowerCase();
    const archivedCount = Number.isInteger(propArchivedCount)
      ? Math.max(propArchivedCount, items.filter(item => item.archivedAt).length)
      : items.filter(item => item.archivedAt).length;
    const effectiveShowArchive = showArchive && archivedCount > 0;
    const scope = items.filter(item => {
      if (!(effectiveShowArchive ? Boolean(item.archivedAt) : !item.archivedAt)) return false;
      if (!showService && historicalService(item)) return false;
      if (teamFilter && (teamFilter === '__unassigned__' ? Boolean(item.teamRevisionId) : item.teamRevisionId !== teamFilter)) return false;
      if (!search) return true;
      const run = runFor(item);
      const tRev = teamFor(item);
      const colId = typeof item.status === 'string' && item.status.startsWith('col:') ? item.status.slice(4) : '';
      const colMeta = colId ? (tRev?.team?.kanbanColumns ?? []).find(c => c.id === colId) : null;
      const colRoleObj = colMeta ? (colMeta.role === 'lead' ? tRev?.team?.coordinator : (tRev?.team?.roles ?? []).find(r => r.name === colMeta.role)) : null;
      const wfRev = item.workflowRevisionId ? workflowRevisions.find(w => w.id === item.workflowRevisionId) : null;
      const hay = [
        item.id,
        item.title,
        item.description,
        item.criteria,
        item.cwd,
        teamName(item),
        colMeta?.role,
        colRoleObj?.title,
        run?.git?.branch,
        item.worktreeState?.branch,
        item.git?.branch,
        wfRev?.workflow?.name,
      ].filter(Boolean).join(' ').toLocaleLowerCase();
      return hay.includes(search);
    });
    const groups = new Map(scope.map(item => {
      const run = runFor(item);
      return [item.id, category(item, run, Boolean(run && pendingCommandRunIds.includes(run.id)), Boolean(waitingChatByItem?.[item.id]), Boolean(activeChatByItem?.[item.id]))];
    }));
    const visible = scope.filter(item => filter === 'all' || groups.get(item.id) === filter);
    const doneCount = items.filter(item => !item.archivedAt && !item.activeRunId && item.status === 'done').length;
    const teamsMap = new Map(items.map(item => [item.teamRevisionId || '__unassigned__', teamName(item)]));
    const latestByDraft = new Map();
    for (const rev of teamRevisions) {
      if (!rev?.id) continue;
      const key = rev.draftId || rev.id;
      const prev = latestByDraft.get(key);
      if (!prev || Number(rev.revision ?? 0) > Number(prev.revision ?? 0)) latestByDraft.set(key, rev);
    }
    for (const rev of latestByDraft.values()) {
      if (!teamsMap.has(rev.id)) {
        teamsMap.set(rev.id, rev.team?.name || rev.id);
      }
    }
    const teams = [...teamsMap.entries()];
    const teamGroups = [];
    {
      const byDraft = new Map();
      for (const [id, name] of teams) {
        if (id === '__unassigned__') continue;
        const rev = teamRevisions.find(r => r.id === id);
        const draftKey = rev?.draftId || id;
        const groupLabel = rev?.team?.name || name;
        if (!byDraft.has(draftKey)) byDraft.set(draftKey, { key: draftKey, label: groupLabel, options: [] });
        byDraft.get(draftKey).options.push({
          id,
          label: rev ? `${rev.team?.name || name} · v${rev.revision}` : name,
          rev: Number(rev?.revision ?? 0),
        });
      }
      for (const grp of byDraft.values()) {
        grp.options.sort((a, b) => b.rev - a.rev);
        teamGroups.push(grp);
      }
    }
    const filteredTeamRev = teamFilter && teamFilter !== '__unassigned__' ? teamRevisions.find(r => r.id === teamFilter) : null;
    const colMap = new Map();
    const teamsToCollect = [];
    const seenTeamKeys = new Set();
    const pushTeamForCols = (rev, teamObj) => {
      if (!teamObj || !Array.isArray(teamObj.kanbanColumns) || teamObj.kanbanColumns.length === 0) return;
      const scopeKey = rev?.draftId || rev?.id || teamObj.name || 'team';
      if (seenTeamKeys.has(scopeKey)) return;
      seenTeamKeys.add(scopeKey);
      teamsToCollect.push({ scopeKey, teamName: teamObj.name || '', teamObj });
    };
    if (filteredTeamRev) {
      pushTeamForCols(filteredTeamRev, filteredTeamRev.team);
    } else {
      for (const rev of latestByDraft.values()) pushTeamForCols(rev, rev.team);
      for (const item of scope) {
        const tRev = teamFor(item);
        if (tRev) pushTeamForCols(tRev, tRev.team);
      }
    }
    const colIdOwners = new Map();
    for (const entry of teamsToCollect) {
      for (const col of entry.teamObj.kanbanColumns) {
        if (!colIdOwners.has(col.id)) colIdOwners.set(col.id, new Set());
        colIdOwners.get(col.id).add(entry.scopeKey);
      }
    }
    for (const entry of teamsToCollect) {
      const { scopeKey, teamName: tLabel, teamObj } = entry;
      for (const col of teamObj.kanbanColumns) {
        const colliding = !filteredTeamRev && (colIdOwners.get(col.id)?.size ?? 0) > 1;
        const key = colliding ? `col:${scopeKey}:${col.id}` : `col:${col.id}`;
        if (!colMap.has(key)) {
          const roleObj = col.role === 'lead'
            ? teamObj.coordinator
            : (teamObj.roles ?? []).find(r => r.name === col.role);
          colMap.set(key, {
            key,
            apiStatus: `col:${col.id}`,
            ...(colliding ? { scopedTeamKey: scopeKey, teamName: tLabel } : {}),
            ...col,
            roleTitle: roleObj?.title || '',
          });
        }
      }
    }
    for (const item of scope) {
      if (typeof item.status === 'string' && item.status.startsWith('col:')) {
        const tRev = teamFor(item);
        const tKey = tRev?.draftId || tRev?.id || '';
        const cid = item.status.slice(4);
        const scopedKey = tKey && colMap.has(`col:${tKey}:${cid}`) ? `col:${tKey}:${cid}` : item.status;
        if (!colMap.has(scopedKey)) {
          const snapTeam = tRev?.team ?? runFor(item)?.snapshot?.team;
          const found = (snapTeam?.kanbanColumns ?? []).find(c => `col:${c.id}` === item.status);
          if (found) {
            const roleObj = found.role === 'lead' ? snapTeam.coordinator : (snapTeam.roles ?? []).find(r => r.name === found.role);
            colMap.set(scopedKey, { key: scopedKey, apiStatus: item.status, ...found, roleTitle: roleObj?.title || '' });
          } else {
            colMap.set(scopedKey, { key: scopedKey, apiStatus: item.status, id: cid, title: cid, role: '' });
          }
        }
      }
    }
    const apiStatusForColumn = colKey => colMap.get(colKey)?.apiStatus ?? colKey;
    const hasKanbanCols = colMap.size > 0;
    const defaultColumns = hasKanbanCols
      ? ['backlog', 'ready', ...colMap.keys(), 'running', 'review', 'done', 'blocked']
      : COLUMNS;
    // Presentation-only board layout resolved from the host-stored per-scope record.
    // 'team:<draftId>' inherits per-field from 'default'; publishing a new revision keeps the view.
    const layoutScope = filteredTeamRev?.draftId ? `team:${filteredTeamRev.draftId}` : 'default';
    const defaultLayout = boardLayouts?.default ?? null;
    const scopeLayout = layoutScope === 'default' ? null : (boardLayouts?.[layoutScope] ?? null);
    const layoutColumnOrder = scopeLayout?.columnOrder ?? defaultLayout?.columnOrder;
    const layoutHiddenColumns = scopeLayout?.hiddenColumns ?? defaultLayout?.hiddenColumns;
    const layoutCustomTitles = { ...(defaultLayout?.customTitles ?? {}), ...(scopeLayout?.customTitles ?? {}) };
    const layoutHideEmpty = scopeLayout?.hideEmpty ?? defaultLayout?.hideEmpty;
    const canEditLayout = typeof onSaveLayout === 'function' && !busy;
    const allColumns = mergeBoardColumnOrder(defaultColumns, layoutColumnOrder);
    const hiddenSet = new Set((Array.isArray(layoutHiddenColumns) ? layoutHiddenColumns : []).filter(key => allColumns.includes(key)));
    const effectiveHideEmpty = typeof layoutHideEmpty === 'boolean' ? layoutHideEmpty : hideEmpty;
    const columnTitle = (colKey, fallbackTeam) => {
      const custom = layoutCustomTitles[colKey];
      if (typeof custom === 'string' && custom.trim()) return custom;
      if (typeof colKey === 'string' && colKey.startsWith('col:')) {
        const colEntry = colMap.get(colKey);
        const cid = colEntry?.id || colKey.slice(4);
        const fromTeam = (fallbackTeam?.kanbanColumns ?? []).find(c => c.id === cid);
        const base = fromTeam?.title || colEntry?.title || cid;
        return !fallbackTeam && colEntry?.teamName ? `${base} (${colEntry.teamName})` : base;
      }
      return status(colKey);
    };
    const displayColumnFor = item => {
      if (typeof item.status === 'string' && item.status.startsWith('col:')) {
        const tRev = teamFor(item);
        const tKey = tRev?.draftId || tRev?.id || '';
        const cid = item.status.slice(4);
        if (tKey && colMap.has(`col:${tKey}:${cid}`)) return `col:${tKey}:${cid}`;
        return item.status;
      }
      const run = runFor(item);
      const hasActiveChat = Boolean(activeChatByItem?.[item.id]);
      if (item.status === 'running' && !hasActiveChat && run?.status === 'recovery_required') {
        return 'blocked';
      }
      if (item.status === 'blocked' && hasActiveChat) {
        return 'running';
      }
      return item.status;
    };
    // Hidden columns never delete cards: the toolbar keeps a visible counter with a one-click reveal.
    const hiddenCardCount = visible.filter(item => hiddenSet.has(displayColumnFor(item))).length;
    const currentLayoutData = () => ({
      columnOrder: [...allColumns],
      hiddenColumns: [...hiddenSet],
      customTitles: { ...layoutCustomTitles },
      hideEmpty: effectiveHideEmpty,
    });
    async function persistLayout(next) {
      if (typeof onSaveLayout !== 'function') return;
      let payload = null;
      if (next !== null && next !== undefined) {
        const clean = {};
        if (Array.isArray(next.columnOrder) && next.columnOrder.length) clean.columnOrder = [...new Set(next.columnOrder)];
        if (Array.isArray(next.hiddenColumns) && (next.hiddenColumns.length > 0 || layoutScope !== 'default')) {
          clean.hiddenColumns = [...new Set(next.hiddenColumns)];
        }
        const titles = Object.fromEntries(Object.entries(next.customTitles ?? {})
          .filter(([, value]) => typeof value === 'string' && value.trim())
          .map(([key, value]) => [key, value.trim().slice(0, 60)]));
        if (Object.keys(titles).length) clean.customTitles = titles;
        if (typeof next.hideEmpty === 'boolean') clean.hideEmpty = next.hideEmpty;
        payload = Object.keys(clean).length ? clean : null;
      }
      const activeLayout = layoutScope === 'default' ? defaultLayout : scopeLayout;
      const expectedRevision = activeLayout?.revision;
      try { await onSaveLayout({ scope: layoutScope, layout: payload, ...(expectedRevision !== undefined ? { expectedRevision } : {}) }); }
      catch (error) { setNotice(errorText(error)); }
    }
    async function reorderColumn(dragged, target) {
      if (!canEditLayout || dragged === target) return;
      const order = allColumns.filter(column => column !== dragged);
      const index = order.indexOf(target);
      order.splice(index < 0 ? order.length : index, 0, dragged);
      await persistLayout({ ...currentLayoutData(), columnOrder: order });
    }
    function beginColumnDrag(event, column) {
      if (!canEditLayout || !event.dataTransfer) { event.preventDefault?.(); return; }
      event.stopPropagation?.();
      columnDrag.current = column; setDraggedColumn(column); setNotice('');
      event.dataTransfer.clearData();
      event.dataTransfer.setData(COLUMN_MIME, JSON.stringify({ column }));
      event.dataTransfer.effectAllowed = 'move';
    }
    function stopColumnDrag() { columnDrag.current = null; setDraggedColumn(null); }
    function columnInternalPayload(event) {
      const transfer = event.dataTransfer;
      if (!columnDrag.current || !transfer || transfer.files?.length || !Array.from(transfer.types ?? []).includes(COLUMN_MIME)) return null;
      return columnDrag.current;
    }
    const columns = allColumns.filter(column => !hiddenSet.has(column)).filter(column => {
      const unhiddenByTeamScope = layoutScope !== 'default'
        && Array.isArray(defaultLayout?.hiddenColumns)
        && defaultLayout.hiddenColumns.includes(column)
        && Array.isArray(scopeLayout?.hiddenColumns)
        && !scopeLayout.hiddenColumns.includes(column);
      if (!effectiveHideEmpty || draggedId || unhiddenByTeamScope) return true;
      if (visible.some(item => displayColumnFor(item) === column)) return true;
      // Empty columns hide; Backlog stays as the intake target on the active board (not in Archive).
      return column === 'backlog' && !effectiveShowArchive;
    });
    latest.current = { items, actionsByItem, busy, onMove };
    function metadata(item, source = actionsByItem) {
      const value = source?.[item.id];
      if (!value) return { reason: 'metadata_unavailable' };
      if (!Number.isSafeInteger(item.revision) || value.expectedRevision !== item.revision) return { reason: 'stale_metadata' };
      return { value };
    }
    function targets(item, source = actionsByItem) {
      const { value } = metadata(item, source);
      if (value?.move?.allowed !== true || !Array.isArray(value.move.targets)) return [];
      const itemCol = displayColumnFor(item);
      const itemTeamKey = teamFor(item)?.draftId || teamFor(item)?.id || '';
      const rawTargets = new Set(value.move.targets);
      return allColumns.filter(colKey => {
        if (colKey === itemCol || colKey === item.status) return false;
        const meta = colMap.get(colKey);
        if (meta?.scopedTeamKey && itemTeamKey && meta.scopedTeamKey !== itemTeamKey) return false;
        return rawTargets.has(apiStatusForColumn(colKey));
      });
    }
    function stopDrag() { drag.current = null; pointerOrigin.current = null; setDraggedId(null); }
    async function move(binding, target) {
      const current = latest.current;
      if (pending.current.has(binding.id) || current.busy) return;
      const item = current.items.find(value => value.id === binding.id);
      if (!item || item.revision !== binding.expectedRevision) { setNotice(reasonText('stale_metadata')); return; }
      const meta = metadata(item, current.actionsByItem);
      const apiTarget = apiStatusForColumn(target);
      const rawAllowed = meta.value?.move?.allowed === true && Array.isArray(meta.value?.move?.targets) ? meta.value.move.targets : [];
      if ((!targets(item, current.actionsByItem).includes(target) && !rawAllowed.includes(apiTarget)) || typeof current.onMove !== 'function') {
        setNotice(reasonText(meta.reason || meta.value?.move?.reason || 'move_forbidden')); return;
      }
      pending.current.add(item.id); setPendingIds([...pending.current]); setNotice('');
      try {
        // Parent resolves only after server ACK and catalog reload. Never change local status.
        await current.onMove({ id: item.id, expectedRevision: binding.expectedRevision, status: apiTarget });
        setNotice(label('cardMoved', 'Card moved.'));
      } catch (error) { setNotice(errorText(error)); }
      finally { pending.current.delete(item.id); setPendingIds([...pending.current]); }
    }
    function internalPayload(event) {
      const transfer = event.dataTransfer;
      if (!drag.current || !transfer || transfer.files?.length || !Array.from(transfer.types ?? []).includes(MIME)) return null;
      try {
        const value = JSON.parse(transfer.getData(MIME));
        return value.id === drag.current.id && value.expectedRevision === drag.current.expectedRevision ? drag.current : null;
      } catch { return null; }
    }
    const dragged = items.find(item => item.id === draggedId);
    const allowedColumns = dragged && !busy && !pending.current.has(dragged.id) ? targets(dragged) : [];
    function card(item) {
      // Archived card: compact read-only row with a restore action; never draggable or mutable here.
      if (item.archivedAt) {
        const time = cardTimeOf(item);
        return h('article', { key: item.id, className: 'task-card task-card--archived', 'data-item-id': item.id, 'data-archived': 'true', 'aria-busy': pendingIds.includes(item.id) },
          h('div', { className: 'task-card-head' },
            h('div', { className: 'task-card-head-left' }, h('span', { className: 'task-status-pill' }, label('boardArchivedBadge', boardText.en.boardArchivedBadge)))),
          h('h3', null, item.title),
          h('div', { className: 'task-card-summary' },
            h('span', { className: 'task-card-team' }, teamName(item)),
            h('span', { className: 'badge', 'data-card-time': String(time), title: new Date(time).toLocaleString() }, `🕒 ${relativeBoardTime(time, label)}`)),
          h('div', { className: 'row task-card-actions' },
            typeof onInspect === 'function' && h('button', { type: 'button', disabled: busy || pendingIds.includes(item.id), 'data-archive-inspect': item.id, onClick: () => onInspect(item, runFor(item)) }, label('archiveInspectBtn', boardText.en.archiveInspectBtn)),
            typeof onRestoreArchive === 'function' && h('button', { type: 'button', disabled: busy || pendingIds.includes(item.id), 'data-restore-archive': item.id, onClick: () => onRestoreArchive(item) }, label('boardRestoreBtn', boardText.en.boardRestoreBtn)),
            typeof onDeleteItem === 'function' && h('button', { type: 'button', className: 'danger', disabled: busy || pendingIds.includes(item.id), 'data-delete-item': item.id, title: label('boardDeleteCardTitle', boardText.en.boardDeleteCardTitle), onClick: fireConfirm(async () => { if (await askConfirm(label('boardDeleteCardConfirm', boardText.en.boardDeleteCardConfirm), label('boardDeleteCardBtn', boardText.en.boardDeleteCardBtn))) return onDeleteItem(item); }) }, label('boardDeleteCardBtn', boardText.en.boardDeleteCardBtn))));
      }
      const meta = metadata(item);
      const allowed = targets(item);
      const locked = busy || pendingIds.includes(item.id);
      const moveReason = reasonText(meta.reason || meta.value?.move?.reason || 'move_forbidden');
      const canMove = !locked && allowed.length > 0 && typeof onMove === 'function';
      const runId = item.activeRunId ?? item.history?.at(-1);
      const run = runs.find(value => value.id === runId);
      const team = teamRevisions.find(value => value.id === item.teamRevisionId);
      const latestTeamForDraft = team?.draftId
        ? teamRevisions.filter(value => value.draftId === team.draftId).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0]
        : null;
      const canUpgradeTeam = Boolean(!locked && !item.activeRunId && meta.value?.edit?.allowed === true && latestTeamForDraft && Number(latestTeamForDraft.revision) > Number(team?.revision ?? 0) && typeof onUpgradeTeam === 'function');
      const workflowRev = item.workflowRevisionId ? workflowRevisions.find(value => value.id === item.workflowRevisionId) : null;
      const binding = { id: item.id, expectedRevision: item.revision };
      const waitingChat = waitingChatByItem?.[item.id] ?? null;
      const activeChat = activeChatByItem?.[item.id] ?? null;
      const sessionId = cardSessionId(item, run, waitingChat, activeChat);
      const hasPendingCommand = Boolean(run && pendingCommandRunIds.includes(run.id));
      const awaiting = run?.status === 'waiting_input' || hasPendingCommand || Boolean(waitingChat);
      const awaitingPlan = run?.status === 'waiting_input' && Object.values(run.nodes ?? {}).some(node => node?.waitingInput?.kind === 'team-plan');
      const isRuLocale = label('lead', 'Coordinator') === 'Координатор';
      const currentStages = (run?.snapshot?.workflow?.nodes ?? []).filter(node => ['running', 'waiting_input'].includes(run?.nodes?.[node.id]?.status)).map(node => localizedStageTitle({ id: node.id, title: node.label }, isRuLocale)).filter(Boolean);
      const rawError = run?.error ? String(run.error) : '';
      const firstNonEmptyLine = rawError
        ? (String(errorText(new Error(rawError))).split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '')
        : '';
      const readableError = firstNonEmptyLine.slice(0, 180);
      const runError = readableError && !/^[A-Z][A-Z_0-9]+(?::|$)/.test(readableError) ? readableError : rawError ? label('boardRunError', boardText.en.boardRunError) : '';
      const historical = !team && run?.snapshot?.team?.name;
      const isColStatus = typeof item.status === 'string' && item.status.startsWith('col:');
      const currentColMeta = isColStatus ? ((team?.team?.kanbanColumns ?? []).find(c => `col:${c.id}` === item.status) ?? colMap.get(item.status) ?? null) : null;
      const runMatchesCurrentCol = Boolean(run && (!isColStatus || run.snapshot?.workflow?.nodes?.some(n => n.type === 'role' && n.config?.columnId === item.status.slice(4))));
      const redundantRunStatus = !item.activeRunId && run?.status === 'succeeded' && ['review', 'done'].includes(item.status);
      const inspectLabel = awaitingPlan ? label('reviewTeamPlan', 'Review team plan') : awaiting ? label('awaitingYou', 'Awaiting you — inspect') : item.status === 'review' || (runMatchesCurrentCol && run?.status === 'succeeded') ? label('inspectResult', boardText.en.inspectResult) : label('inspectExecution', boardText.en.inspectExecution);
      const shouldInspect = isColStatus
        ? Boolean(run && (item.activeRunId || runMatchesCurrentCol))
        : (!!runId && (item.activeRunId || !['backlog', 'ready'].includes(item.status) || meta.value?.start?.allowed !== true));
      const inspectButton = (primary = false) => h('button', { type: 'button', disabled: locked || !onInspect,
        className: primary ? 'primary task-card-primary' : undefined,
        'data-task-inspect': item.id, 'aria-pressed': selectedItemId === item.id,
        onClick: () => { if (!locked && onInspect) onInspect(item, run); } }, inspectLabel);
      const openSessionButton = () => (sessionId && typeof onOpenSession === 'function')
        ? h('button', { type: 'button', className: 'tsn-card-chip-btn', 'data-open-session': sessionId,
          title: waitingChat?.question || waitingChat?.tool || '',
          onClick: () => onOpenSession(sessionId) }, waitingChat ? label('openWaitingChatBtn', boardText.en.openWaitingChatBtn) : label('openChatBtn', boardText.en.openChatBtn))
        : null;
      const cloneButton = () => (typeof onClone === 'function')
        ? h('button', { type: 'button', disabled: locked, className: 'tsn-card-chip-btn', 'data-clone-item': item.id,
          title: label('cloneCardTitle', boardText.en.cloneCardTitle),
          onClick: () => { if (!locked) onClone(item); } }, label('cloneCardBtn', boardText.en.cloneCardBtn))
        : null;
      const colLabel = columnTitle(item.status, team?.team ?? run?.snapshot?.team);
      let cardTone = 'idle';
      let statusPillText = `📥 ${label('statusPillBacklog', boardText.en.statusPillBacklog)}`;
      if (awaiting || run?.status === 'paused') {
        cardTone = 'awaiting';
        statusPillText = `⏸ ${label('statusPillAwaiting', boardText.en.statusPillAwaiting)}`;
      } else if (Boolean(activeChat)) {
        cardTone = 'running';
        statusPillText = `● ${isColStatus ? `${colLabel} · ${label('statusPillChatRunning', boardText.en.statusPillChatRunning)}` : label('statusPillChatRunning', boardText.en.statusPillChatRunning)}`;
      } else if (run?.status === 'recovery_required') {
        cardTone = 'problem';
        statusPillText = `✕ ${isColStatus ? `${colLabel} · ${label('statusPillProblem', boardText.en.statusPillProblem)}` : label('statusPillProblem', boardText.en.statusPillProblem)}`;
      } else if (Boolean(item.activeRunId) || ['running', 'pending'].includes(run?.status) || item.status === 'running') {
        cardTone = 'running';
        statusPillText = `● ${isColStatus ? `${colLabel} · ${label('statusPillRunning', boardText.en.statusPillRunning)}` : label('statusPillRunning', boardText.en.statusPillRunning)}`;
      } else if (item.status === 'blocked' || (Boolean(runError) && !['backlog', 'ready'].includes(item.status))) {
        cardTone = 'problem';
        statusPillText = `✕ ${isColStatus ? `${colLabel} · ${label('statusPillProblem', boardText.en.statusPillProblem)}` : label('statusPillProblem', boardText.en.statusPillProblem)}`;
      } else if (isColStatus && runMatchesCurrentCol && run?.status === 'succeeded') {
        cardTone = 'ok';
        statusPillText = `✓ ${colLabel} · ${label('statusPillStageDone', boardText.en.statusPillStageDone)}`;
      } else if (item.status === 'review') {
        cardTone = 'review';
        statusPillText = `👁 ${label('statusPillReview', boardText.en.statusPillReview)}`;
      } else if (item.status === 'done') {
        cardTone = 'done';
        statusPillText = `✓ ${label('statusPillDone', boardText.en.statusPillDone)}`;
      } else if (isColStatus) {
        cardTone = 'stage';
        statusPillText = `📍 ${colLabel}`;
      } else if (item.status === 'ready') {
        cardTone = 'stage';
        statusPillText = `▶ ${label('statusPillReady', boardText.en.statusPillReady)}`;
      }
      function action(name, callback, primary = false) {
        const enabled = !locked && meta.value?.[name]?.allowed === true && typeof callback === 'function';
        const explanation = enabled ? '' : reasonText(meta.reason || meta.value?.[name]?.reason || 'action_forbidden');
        return h('button', { type: 'button', disabled: !enabled, title: explanation,
          className: primary ? 'primary task-card-primary' : undefined, onClick: () => enabled && callback(item) }, label(name, name));
      }
      function beginDrag(event, fromHandle = false) {
        const origin = pointerOrigin.current ?? event.target;
        const control = origin?.closest?.('button,input,select,textarea,a,summary,label,[role="button"],[contenteditable="true"]');
        if (!canMove || pending.current.has(item.id) || latest.current.busy || !event.dataTransfer
          || !fromHandle && control && !control.classList?.contains('task-drag-handle')) { event.preventDefault(); return; }
        event.stopPropagation?.();
        drag.current = binding; setDraggedId(item.id); setNotice('');
        event.dataTransfer.clearData(); event.dataTransfer.setData(MIME, JSON.stringify(binding)); event.dataTransfer.effectAllowed = 'move';
      }
      return h('article', { key: item.id, draggable: canMove,
        onPointerDown: event => { pointerOrigin.current = event.target; },
        onDragStart: event => beginDrag(event), onDragEnd: stopDrag,
        onKeyDown: event => { if (event.key === 'Escape') stopDrag(); },
        className: `task-card task-card--tone-${cardTone}${selectedItemId === item.id ? ' task-card--selected' : ''}${pendingIds.includes(item.id) ? ' task-card--pending' : ''}`,
        'data-item-id': item.id, 'aria-busy': pendingIds.includes(item.id) },
      h('div', { className: 'task-card-head' },
        h('div', { className: 'task-card-head-left' },
          h('span', { className: `task-status-pill is-${cardTone}`, 'data-card-status': cardTone }, statusPillText),
          currentColMeta?.role && h('span', { className: 'badge badge-info task-role-chip' }, `👤 ${currentColMeta.roleTitle || currentColMeta.role}`)),
        h('button', { type: 'button', className: 'task-drag-handle', draggable: canMove, disabled: !canMove,
          title: canMove ? label('dragCardHelp', 'Drag to an allowed column, or use the Move menu.') : moveReason,
          'aria-label': `${label('dragCard', 'Drag card')}: ${item.title}`,
          onDragStart: event => beginDrag(event, true), onDragEnd: stopDrag }, '⠿')),
      h('h3', null, item.title),

      h('div', { className: 'task-card-summary' },
        h('span', { className: 'task-card-team' }, team ? `${team.team?.name || label('unnamedTeam', 'Unnamed team')} · ${label('publishedRevision', 'Published v')}${team.revision}` : historical ? `${historical} · ${label('historicalVersion', boardText.en.historicalVersion)}` : !item.teamRevisionId ? (item.pendingTeamDraftId ? label('awaitingTeamPublish', boardText.en.awaitingTeamPublish) : label('awaitingTeam', boardText.en.awaitingTeam)) : label('teamUnavailable', 'Published team unavailable')),
        item.workflowRevisionId && !isColStatus && h('span', { className: 'badge', 'data-card-workflow': item.workflowRevisionId }, `${label('boardScenario', boardText.en.boardScenario)}: ${localizedPipelineName(workflowRev ?? { id: item.workflowRevisionId, name: run?.snapshot?.workflow?.name }, isRuLocale) || run?.snapshot?.workflow?.name || item.workflowRevisionId}`),
        (run?.git?.branch || item.worktreeState?.branch || item.git?.enabled) && h('span', {
          className: 'badge badge-ok',
          'data-card-git-branch': run?.git?.branch || item.worktreeState?.branch || item.git?.branch || 'worktree',
          title: (() => {
            const br = run?.git?.branch || item.worktreeState?.branch || item.git?.branch || 'worktree';
            const repo = run?.git?.repoRoot || item.worktreeState?.repoRoot || item.git?.repoRoot || item.cwd || '';
            return repo ? `${br} · ${repo}` : br;
          })(),
        },
        h('span', { className: 'tsn-truncate' }, `🌿 ${run?.git?.branch || item.worktreeState?.branch || item.git?.branch || 'worktree'}`),
        Number(run?.git?.commitsAhead ?? item.worktreeState?.commitsAhead ?? 0) > 0 &&
          h('span', { style: { flexShrink: 0 } }, `+${run?.git?.commitsAhead ?? item.worktreeState?.commitsAhead}`)),
        h('span', { className: 'badge' }, `${label('priorityLabel', boardText.en.priorityLabel)}: ${item.priority ?? '—'}`),
        (() => { const time = cardTimeOf(item); return h('span', { className: 'badge', 'data-card-time': String(time), title: new Date(time).toLocaleString() }, `🕒 ${relativeBoardTime(time, label)}`); })(),
        run?.createdAt && (() => { const d = formatDurationCompact((run.updatedAt ?? Date.now()) - run.createdAt); return d ? h('span', { className: 'badge', 'data-card-duration': d }, `⏱ ${d}`) : null; })(),
        Number(run?.budget?.totalTokens ?? 0) > 0 && h('span', { className: 'badge', 'data-card-tokens': String(run.budget.totalTokens) }, `🪙 ${run.budget.totalTokens}`),
        item.reworkCount > 0 && h('span', { className: 'badge badge-info' }, `${label('reworkRoundBadge', boardText.en.reworkRoundBadge)}${item.reworkCount}`),
        activeChat && h('span', { className: 'badge badge-ok' }, label('chatActiveBadge', boardText.en.chatActiveBadge))),
      waitingChat && h('div', { className: 'tsn-triage-card warn', style: { marginTop: '6px', padding: '7px 9px' } },
        h('span', { className: 'small' }, waitingChat.question || waitingChat.tool ? `${label('waitingChatBanner', boardText.en.waitingChatBanner)}: ${waitingChat.question || waitingChat.tool}` : label('waitingChatBanner', boardText.en.waitingChatBanner))),
      currentStages.length > 0 && h('p', { className: 'task-card-stage small' }, currentStages.join(' · ').slice(0, 180)),
      runError && !activeChat && (item.activeRunId || !['backlog', 'ready'].includes(item.status)) && h('p', { className: 'task-card-error error small' }, runError),
      !locked && run?.status === 'recovery_required' && !activeChat && h('div', { className: 'tsn-triage-card warn small', 'data-card-recovery-hint': item.id, style: { marginTop: '6px', padding: '6px 8px' } }, label('recoveryCardHint', boardText.en.recoveryCardHint)),
      !locked && meta.value?.start?.allowed === false && String(meta.value?.start?.reason ?? '').includes('CWD_WRITE_CONFLICT') && h('div', { className: 'tsn-triage-card warn small', 'data-card-cwd-conflict': item.id, style: { marginTop: '6px', padding: '6px 8px' } }, `⚠ ${label('cwdBusyHint', boardText.en.cwdBusyHint)}`),
      h('div', { className: 'row task-card-actions' },
        shouldInspect ? inspectButton(true) : (!item.teamRevisionId && typeof onEdit === 'function' ? h('button', { type: 'button', disabled: locked || meta.value?.edit?.allowed !== true, className: 'primary task-card-primary', onClick: () => !locked && meta.value?.edit?.allowed === true && onEdit(item) }, label('assignTeam', boardText.en.assignTeam)) : action('start', onStart, true)),
        item.status === 'review' && !item.activeRunId && typeof onAccept === 'function' && h('button', {
          type: 'button',
          className: 'tsn-card-step-btn',
          'data-card-accept': item.id,
          disabled: locked || meta.value?.accept?.allowed !== true,
          title: meta.value?.accept?.allowed === true ? label('acceptCardTitle', boardText.en.acceptCardTitle) : reasonText(meta.reason || meta.value?.accept?.reason || 'action_forbidden'),
          onClick: () => { if (!locked && meta.value?.accept?.allowed === true) onAccept(item); },
        }, label('acceptCardBtn', boardText.en.acceptCardBtn)),
        !item.activeRunId && meta.value?.nextColumn && typeof onMove === 'function' && h('button', {
          type: 'button',
          disabled: locked,
          className: 'tsn-card-step-btn',
          'data-advance-column': meta.value.nextColumn.status,
          onClick: () => move(binding, meta.value.nextColumn.status),
        }, meta.value.nextColumn.title ? `${label('advanceToBtn', boardText.en.advanceToBtn)} ${meta.value.nextColumn.title}` : label('advanceToReviewBtn', boardText.en.advanceToReviewBtn)),
        !locked && !activeChat && !(run?.status === 'recovery_required' && (String(run?.error ?? '').includes('UNCERTAIN_EFFECT') || Object.values(run?.nodes ?? {}).some(node => String(node?.error ?? '').includes('UNCERTAIN_EFFECT')))) && meta.value?.continueStage?.allowed === true && typeof onContinue === 'function' && h('button', {
          type: 'button',
          className: 'tsn-card-step-btn',
          ...(meta.value.continueStage.hasChatTurn ? { 'data-continue-adopt': item.id } : { 'data-continue-stage': item.id }),
          onClick: () => onContinue(item, { adoptChatTurn: Boolean(meta.value.continueStage.hasChatTurn) }),
        }, meta.value.continueStage.hasChatTurn
          ? `${label('continueAdoptBtn', boardText.en.continueAdoptBtn)} ${localizedStageTitle({ id: meta.value.continueStage.nextNodeId, title: meta.value.continueStage.nextLabel }, isRuLocale) || label('statusPillReview', boardText.en.statusPillReview)}`
          : `${label('continueStageBtn', boardText.en.continueStageBtn)} ${localizedStageTitle({ id: meta.value.continueStage.interruptedNodeId, title: meta.value.continueStage.interruptedLabel }, isRuLocale)}`),
        shouldInspect && !item.activeRunId && item.status === 'blocked' && meta.value?.start?.allowed === true && action('start', onStart, false),
        !item.archivedAt && !['done', 'blocked'].includes(item.status) && typeof onCancelItem === 'function' && h('button', {
          type: 'button',
          className: 'tsn-card-chip-btn danger',
          disabled: locked,
          'data-cancel-item': item.id,
          title: label('cancelItemTitle', boardText.en.cancelItemTitle),
          onClick: fireConfirm(async () => {
            if (locked) return;
            if (await askConfirm(label('cancelItemConfirm', boardText.en.cancelItemConfirm), label('cancelItemBtn', boardText.en.cancelItemBtn))) {
              return await onCancelItem(item);
            }
          }),
        }, label('cancelItemBtn', boardText.en.cancelItemBtn))),
      h('div', { className: 'task-card-toolbar' },
        openSessionButton(),
        !item.activeRunId && item.status !== 'backlog' && allowed.includes('backlog') && typeof onMove === 'function' && h('button', {
          type: 'button',
          disabled: locked,
          className: 'tsn-card-chip-btn',
          'data-return-backlog': item.id,
          title: label('returnBacklogTitle', boardText.en.returnBacklogTitle),
          onClick: () => move(binding, 'backlog'),
        }, label('returnBacklogBtn', boardText.en.returnBacklogBtn)),
        isColStatus && !item.activeRunId && shouldInspect && meta.value?.start?.allowed === true && typeof onStart === 'function' && h('button', {
          type: 'button',
          disabled: locked,
          className: 'tsn-card-chip-btn',
          'data-rerun-stage': item.id,
          onClick: () => onStart(item),
        }, label('rerunStageBtn', boardText.en.rerunStageBtn)),
        cloneButton(),
        canUpgradeTeam && h('button', { type: 'button', disabled: locked, className: 'tsn-card-chip-btn', 'data-upgrade-team': latestTeamForDraft.id, onClick: () => !locked && onUpgradeTeam(item, latestTeamForDraft) }, `${label('upgradeTeamBtn', boardText.en.upgradeTeamBtn)}${latestTeamForDraft.revision}`),
        h('div', { className: 'task-card-move' },
          h('select', { className: 'tsn-card-move-select', value: '', 'data-task-move': item.id, disabled: !canMove,
            'aria-label': `${label('move', 'Move')}: ${item.title}`,
            onChange: event => { const target = event.target.value; if (target) return move(binding, target); } },
            h('option', { value: '' }, label('moveQuickPlaceholder', boardText.en.moveQuickPlaceholder)),
            ...allColumns.filter(column => {
              const apiCol = apiStatusForColumn(column);
              if (column === displayColumnFor(item) || apiCol === item.status) return false;
              const colEntry = colMap.get(column);
              const itemTeamKey = team?.draftId || team?.id || '';
              if (colEntry?.scopedTeamKey && itemTeamKey && colEntry.scopedTeamKey !== itemTeamKey) return false;
              if (!column.startsWith('col:')) return true;
              return allowed.includes(column) || allowed.includes(apiCol) || (team?.team?.kanbanColumns ?? []).some(c => `col:${c.id}` === apiCol);
            }).map(column => {
              const isColTarget = column.startsWith('col:');
              const colEntry = isColTarget ? ((team?.team?.kanbanColumns ?? []).find(c => `col:${c.id}` === apiStatusForColumn(column)) ?? colMap.get(column)) : null;
              const isAllowed = allowed.includes(column) || allowed.includes(apiStatusForColumn(column));
              const autoTag = isColTarget && colEntry && colEntry.autoStart !== false ? ` (${label('colAutoStart', boardText.en.colAutoStart)})` : '';
              return h('option', { key: column, value: column, disabled: !isAllowed }, `${columnTitle(column, team?.team ?? run?.snapshot?.team)}${autoTag}${isAllowed ? '' : ` — ${label('moveNotAllowed', 'not allowed')}`}`);
            })))),
      pendingIds.includes(item.id) && h('p', { className: 'small', role: 'status' }, label('movingCard', 'Saving move…')),
      h('details', { className: 'task-card-secondary' },
        h('summary', null, label('boardMore', boardText.en.boardMore)),
        redundantRunStatus && h('span', { className: 'badge' }, `${label('run', 'Run')}: ${status(run.status)}`),
        h('p', { className: 'task-card-description small muted' }, String(item.description ?? '')),
        h('div', { className: 'row' }, action('edit', onEdit),
          shouldInspect && meta.value?.start?.allowed === true && action('start', onStart),
          !shouldInspect && runId && inspectButton(),
          item.status !== 'review' && meta.value?.accept?.allowed && action('accept', onAccept),
          typeof onArchiveItem === 'function' && h('button', {
            type: 'button',
            disabled: locked || Boolean(item.activeRunId),
            'data-archive-item': item.id,
            title: item.activeRunId ? reasonText('ITEM_HAS_ACTIVE_RUN') : label('boardArchiveCardTitle', boardText.en.boardArchiveCardTitle),
            onClick: () => { if (!locked && !item.activeRunId) onArchiveItem(item); },
          }, label('boardArchiveCardBtn', boardText.en.boardArchiveCardBtn)),
          typeof onDeleteItem === 'function' && h('button', {
            type: 'button',
            className: 'danger',
            disabled: locked || Boolean(item.activeRunId),
            'data-delete-item': item.id,
            title: item.activeRunId ? reasonText('ITEM_HAS_ACTIVE_RUN') : label('boardDeleteCardTitle', boardText.en.boardDeleteCardTitle),
            onClick: fireConfirm(async () => {
              if (locked || item.activeRunId) return;
              if (await askConfirm(label('boardDeleteCardConfirm', boardText.en.boardDeleteCardConfirm), label('boardDeleteCardBtn', boardText.en.boardDeleteCardBtn))) return onDeleteItem(item);
            }),
          }, label('boardDeleteCardBtn', boardText.en.boardDeleteCardBtn))),
        !canMove && !locked && h('p', { className: 'small muted task-card-move-reason' }, moveReason),
        rawError && h('details', { className: 'task-card-technical' }, h('summary', null, label('technicalDetails', boardText.en.technicalDetails)), h('pre', null, rawError))));
    }
    const hasActiveFilters = Boolean(search || teamFilter || filter !== 'all' || sort !== 'time' || effectiveShowArchive || (serviceCount > 0 && !showService));
    const resetAllFilters = () => {
      stopDrag(); stopColumnDrag();
      setFilter('all'); setQuery(''); setTeamFilter(''); setSort('time');
      setShowService(false); setShowArchive(false); onArchiveChange?.(false);
    };
    const sortCardPair = (a, b) => {
      if (sort === 'priority') {
        const dp = Number(b.priority ?? 5) - Number(a.priority ?? 5);
        if (dp !== 0) return dp;
        return cardTimeOf(b) - cardTimeOf(a);
      }
      if (sort === 'activity') {
        const ta = Math.max(Number(a.updatedAt ?? 0), Number(runFor(a)?.updatedAt ?? 0));
        const tb = Math.max(Number(b.updatedAt ?? 0), Number(runFor(b)?.updatedAt ?? 0));
        if (tb !== ta) return tb - ta;
        return cardTimeOf(b) - cardTimeOf(a);
      }
      return cardTimeOf(b) - cardTimeOf(a);
    };
    return h('div', { className: 'task-board-wrap' },
      h('div', { className: 'task-board-toolbar' },
        h('div', { className: 'task-board-filters', role: 'group', 'aria-label': label('board', 'Task board') }, ...FILTERS.map(key =>
          h('button', { key, type: 'button', className: 'task-board-filter', 'data-board-filter': key, 'aria-pressed': filter === key,
            onClick: () => { stopDrag(); setFilter(key); } }, `${label(`board_${key}`, boardText.en[`board_${key}`])} · ${key === 'all' ? scope.length : scope.filter(item => groups.get(item.id) === key).length}`))),
        h('div', { className: 'task-board-controls' },
          h('input', { type: 'search', className: 'task-board-search', 'data-board-search': 'true', value: query, placeholder: label('boardSearch', boardText.en.boardSearch), 'aria-label': label('boardSearch', boardText.en.boardSearch), onChange: event => { stopDrag(); setQuery(event.target.value); } }),
          h('select', { className: 'task-board-team-filter', value: teamFilter, 'aria-label': label('boardTeamFilter', boardText.en.boardTeamFilter), onChange: event => { stopDrag(); setTeamFilter(event.target.value); } },
            h('option', { value: '' }, label('boardAllTeams', boardText.en.boardAllTeams)),
            teams.some(([id]) => id === '__unassigned__') && h('option', { key: '__unassigned__', value: '__unassigned__' }, label('awaitingTeam', boardText.en.awaitingTeam)),
            ...teamGroups.map(grp => grp.options.length > 1
              ? h('optgroup', { key: grp.key, label: grp.label }, ...grp.options.map(opt => h('option', { key: opt.id, value: opt.id }, opt.label)))
              : h('option', { key: grp.options[0].id, value: grp.options[0].id }, grp.options[0].label))),
          h('select', { className: 'task-board-sort', 'data-board-sort': 'true', value: sort, 'aria-label': label('boardSortLabel', boardText.en.boardSortLabel), onChange: event => { stopDrag(); setSort(event.target.value); } },
            h('option', { value: 'time' }, label('boardSortTime', boardText.en.boardSortTime)),
            h('option', { value: 'priority' }, label('boardSortPriority', boardText.en.boardSortPriority)),
            h('option', { value: 'activity' }, label('boardSortActivity', boardText.en.boardSortActivity))),
          h('button', { type: 'button', className: 'task-board-compact-toggle', 'data-board-compact': 'true', 'aria-pressed': compact,
            onClick: () => setCompact(!compact) }, label('boardCompactBtn', boardText.en.boardCompactBtn)),
          serviceCount > 0 && h('button', { type: 'button', className: 'task-board-service-toggle', 'aria-pressed': showService, title: label('boardServiceRule', boardText.en.boardServiceRule),
            onClick: () => { stopDrag(); setShowService(!showService); } }, `${label(showService ? 'boardHideService' : 'boardShowService', showService ? boardText.en.boardHideService : boardText.en.boardShowService)} · ${serviceCount}`),
          h('label', { className: 'check task-board-empty-toggle' }, h('input', { type: 'checkbox', checked: effectiveHideEmpty, onChange: event => { setHideEmpty(event.target.checked); if (canEditLayout) void persistLayout({ ...currentLayoutData(), hideEmpty: event.target.checked }); } }), label('boardHideEmpty', boardText.en.boardHideEmpty)),
          hiddenCardCount > 0 && h('button', { type: 'button', className: 'task-board-hidden-toggle', 'data-hidden-cards': String(hiddenCardCount),
            title: label('boardColumnsHiddenHint', boardText.en.boardColumnsHiddenHint),
            onClick: () => persistLayout({ ...currentLayoutData(), hiddenColumns: [] }) },
            `${label('boardColumnHiddenCount', boardText.en.boardColumnHiddenCount)}: ${hiddenCardCount} — ${label('boardColumnShowHidden', boardText.en.boardColumnShowHidden)}`),
          h('button', { type: 'button', className: 'task-board-columns-btn', 'aria-pressed': showLayoutPanel, 'data-board-columns-toggle': 'true',
            onClick: () => { stopDrag(); stopColumnDrag(); setShowLayoutPanel(!showLayoutPanel); } }, label('boardColumnsBtn', boardText.en.boardColumnsBtn)),
          doneCount > 0 && !effectiveShowArchive && typeof onBulkArchiveDone === 'function' && h('button', {
            type: 'button', className: 'task-board-bulk-archive', 'data-bulk-archive-done': 'true', 'data-archive-done': 'true', disabled: busy,
            onClick: () => void onBulkArchiveDone().catch(error => setNotice(errorText(error))),
          }, `${label('boardBulkArchiveDone', boardText.en.boardBulkArchiveDone)} · ${doneCount}`),
          (archivedCount > 0 || effectiveShowArchive) && h('button', { type: 'button', className: 'task-board-archive-toggle', 'aria-pressed': effectiveShowArchive, 'data-archive-toggle': 'true',
            onClick: () => { stopDrag(); stopColumnDrag(); const nextArch = !effectiveShowArchive; setShowArchive(nextArch); onArchiveChange?.(nextArch); } }, `${label('boardArchiveBtn', boardText.en.boardArchiveBtn)} · ${archivedCount}`),
          effectiveShowArchive && archivedCount > 0 && typeof onClearArchive === 'function' && h('button', {
            type: 'button', className: 'danger task-board-clear-archive', 'data-clear-archive': 'true', disabled: busy,
            onClick: fireConfirm(async () => {
              if (await askConfirm(label('boardClearArchiveConfirm', boardText.en.boardClearArchiveConfirm), label('boardClearArchiveBtn', boardText.en.boardClearArchiveBtn))) {
                try { await onClearArchive(); } catch (error) { setNotice(errorText(error)); }
              }
            }),
          }, label('boardClearArchiveBtn', boardText.en.boardClearArchiveBtn)),
          hasActiveFilters && h('button', { type: 'button', className: 'task-board-reset-filters', 'data-board-reset-filters': 'true', onClick: resetAllFilters }, label('boardResetFilters', boardText.en.boardResetFilters)),
          h('span', { className: 'task-board-count' }, `${label('boardShown', boardText.en.boardShown)}: ${visible.length} / ${items.length}`)),
        serviceCount > 0 && !showService && h('p', { className: 'small muted task-board-service-note' }, `${serviceCount} ${label('boardServiceHidden', boardText.en.boardServiceHidden)}. ${label('boardServiceRule', boardText.en.boardServiceRule)}`)),
      typeof onQuickAdd === 'function' && !effectiveShowArchive && h('form', {
        className: 'tsn-quick-add-form',
        'data-quick-add-form': 'true',
        onSubmit: async event => {
          event.preventDefault();
          const title = quickTitle.trim();
          if (!title || busy || quickBusy) return;
          setQuickBusy(true); setNotice('');
          try {
            await onQuickAdd({ title });
            setQuickTitle('');
          } catch (error) { setNotice(errorText(error)); }
          finally { setQuickBusy(false); }
        },
      },
        h('input', {
          type: 'text',
          className: 'tsn-quick-add-input',
          'data-quick-add-input': 'true',
          value: quickTitle,
          disabled: busy || quickBusy,
          placeholder: label('quickAddPlaceholder', boardText.en.quickAddPlaceholder),
          'aria-label': label('quickAddPlaceholder', boardText.en.quickAddPlaceholder),
          onChange: event => setQuickTitle(event.target.value),
        }),
        h('button', {
          type: 'submit',
          className: 'tsn-quick-add-submit',
          'data-quick-add-submit': 'true',
          disabled: busy || quickBusy || !quickTitle.trim(),
        }, label('quickAddSubmit', boardText.en.quickAddSubmit))),
      undoArchiveInfo?.ids?.length > 0 && typeof onUndoArchive === 'function' && h('div', { className: 'tsn-undo-toast', 'data-undo-toast': 'true', role: 'status', 'aria-live': 'polite' },
        h('span', null, `${label('undoArchiveBanner', boardText.en.undoArchiveBanner)} ${undoArchiveInfo.label || undoArchiveInfo.ids.length}`),
        h('button', { type: 'button', className: 'tsn-pill-btn', 'data-undo-archive': 'true', disabled: busy, onClick: () => void onUndoArchive() }, label('undoBtn', boardText.en.undoBtn))),
      visible.length === 0 && h('p', { className: 'task-board-empty' }, (items.length === 0 || !hasActiveFilters) ? label('boardNoTasksYet', boardText.en.boardNoTasksYet) : label('boardNoMatches', boardText.en.boardNoMatches)),
      h('p', { className: 'task-board-notice', role: 'status', 'aria-live': 'polite', 'aria-atomic': true }, notice),
      showLayoutPanel && h('section', { className: 'card stack task-board-columns-panel', 'data-board-columns-panel': 'true', 'aria-label': label('boardColumnsTitle', boardText.en.boardColumnsTitle) },
        h('div', { className: 'row between' },
          h('strong', null, label('boardColumnsTitle', boardText.en.boardColumnsTitle)),
          h('div', { className: 'row' },
            h('button', { type: 'button', disabled: !canEditLayout, className: 'tsn-pill-btn', 'data-layout-preset': 'all', onClick: () => persistLayout({ ...currentLayoutData(), hiddenColumns: [] }) }, label('boardColumnsPresetAll', boardText.en.boardColumnsPresetAll)),
            h('button', { type: 'button', disabled: !canEditLayout, className: 'tsn-pill-btn', 'data-layout-preset': 'kanban', onClick: () => persistLayout({ ...currentLayoutData(), hiddenColumns: ['ready', 'running'] }) }, label('boardColumnsPresetKanban', boardText.en.boardColumnsPresetKanban)),
            h('button', { type: 'button', disabled: !canEditLayout, className: 'tsn-pill-btn', 'data-layout-preset': 'compact', onClick: () => persistLayout({ ...currentLayoutData(), hiddenColumns: ['ready', ...colMap.keys(), 'blocked'] }) }, label('boardColumnsPresetCompact', boardText.en.boardColumnsPresetCompact)),
            h('button', { type: 'button', disabled: !canEditLayout, className: 'tsn-pill-btn danger', 'data-layout-reset': 'true', onClick: () => persistLayout(null) }, label('boardColumnsReset', boardText.en.boardColumnsReset)))),
        h('p', { className: 'small muted', style: { margin: 0 } }, `${label('boardColumnsScope', boardText.en.boardColumnsScope)}: ${layoutScope === 'default' ? label('boardColumnsScopeDefault', boardText.en.boardColumnsScopeDefault) : label('boardColumnsScopeTeam', boardText.en.boardColumnsScopeTeam)} · ${label('boardColumnsDragHint', boardText.en.boardColumnsDragHint)}`),
        (() => {
          const canEditSettings = typeof onSaveSettings === 'function' && !busy;
          const commitArchiveDays = () => {
            if (skipBlurCommit.current.delete('archiveDays')) return;
            if (!canEditSettings || archiveDaysDraft === '') return;
            const days = Math.max(0, Math.min(365, Math.trunc(Number(archiveDaysDraft) || 0)));
            setArchiveDaysDraft('');
            void onSaveSettings(days > 0 ? { archiveAfterDays: days } : {}).catch(error => setNotice(errorText(error)));
          };
          return h('div', { className: 'row', 'data-archive-settings': 'true', style: { gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { className: 'small', style: { fontWeight: 600 } }, label('boardArchiveDaysLabel', boardText.en.boardArchiveDaysLabel)),
            h('input', { type: 'number', min: 0, max: 365, className: 'tsn-archive-days-input', 'data-archive-days': 'true', disabled: !canEditSettings,
              value: String(archiveDaysDraft === '' ? (boardSettings?.archiveAfterDays ?? 0) : archiveDaysDraft),
              onChange: event => setArchiveDaysDraft(event.target.value === '' ? '' : Math.max(0, Math.min(365, Number(event.target.value) || 0))),
              onBlur: commitArchiveDays,
              onKeyDown: event => {
                if (event.key === 'Enter') { commitArchiveDays(); skipBlurCommit.current.add('archiveDays'); event.currentTarget.blur?.(); }
                else if (event.key === 'Escape') { event.preventDefault(); skipBlurCommit.current.add('archiveDays'); setArchiveDaysDraft(''); event.currentTarget.blur?.(); }
              } }),
            h('span', { className: 'small muted' }, label('boardArchiveDaysSuffix', boardText.en.boardArchiveDaysSuffix)),
            h('span', { className: 'small muted' }, label('boardArchiveDaysHint', boardText.en.boardArchiveDaysHint)));
        })(),
        h('div', { className: 'stack', style: { gap: '6px' } },
          ...allColumns.map((column, idx) => {
            const meta = colMap.get(column);
            const count = visible.filter(item => displayColumnFor(item) === column).length;
            const isHidden = hiddenSet.has(column);
            const commitTitle = () => {
              if (skipBlurCommit.current.delete(`col:${column}`)) return;
              if (!Object.prototype.hasOwnProperty.call(customTitleDraft, column)) return;
              const draft = String(customTitleDraft[column] ?? '');
              const titles = { ...layoutCustomTitles };
              if (draft.trim()) titles[column] = draft.trim().slice(0, 60);
              else delete titles[column];
              setCustomTitleDraft(current => { const next = { ...current }; delete next[column]; return next; });
              void persistLayout({ ...currentLayoutData(), customTitles: titles });
            };
            return h('div', { key: column, 'data-layout-col-row': column, className: 'task-board-col-row', style: { opacity: isHidden ? 0.55 : 1 } },
              h('div', { className: 'row', style: { minWidth: 0, flex: '1 1 auto', flexWrap: 'wrap' } },
                h('label', { className: 'check', style: { margin: 0, gap: '6px' } },
                  h('input', { type: 'checkbox', 'data-layout-col-visible': column, checked: !isHidden, disabled: !canEditLayout,
                    onChange: event => {
                      const checked = event.target.checked;
                      void persistLayout({ ...currentLayoutData(), hiddenColumns: checked ? [...hiddenSet].filter(key => key !== column) : [...hiddenSet, column] });
                    } }),
                  h('span', { style: { fontWeight: 600 } }, `${idx + 1}. ${columnTitle(column)}`)),
                meta && h('span', { className: 'badge badge-info' }, `👤 ${meta.roleTitle || meta.role}`),
                !meta && h('span', { className: 'badge' }, label('boardColumnSystem', boardText.en.boardColumnSystem)),
                h('span', { className: 'badge' }, String(count))),
              h('div', { className: 'row' },
                h('input', { type: 'text', className: 'tsn-col-title-input', 'data-layout-col-title': column,
                  value: String(customTitleDraft[column] ?? layoutCustomTitles[column] ?? ''),
                  placeholder: label('boardColumnsCustomTitle', boardText.en.boardColumnsCustomTitle),
                  disabled: !canEditLayout, maxLength: 60,
                  onChange: event => setCustomTitleDraft(current => ({ ...current, [column]: event.target.value })),
                  onBlur: commitTitle,
                  onKeyDown: event => {
                    if (event.key === 'Enter') { commitTitle(); skipBlurCommit.current.add(`col:${column}`); event.currentTarget.blur?.(); }
                    else if (event.key === 'Escape') {
                      event.preventDefault();
                      skipBlurCommit.current.add(`col:${column}`);
                      setCustomTitleDraft(current => { const next = { ...current }; delete next[column]; return next; });
                      event.currentTarget.blur?.();
                    }
                  } }),
                h('button', { type: 'button', disabled: !canEditLayout || idx === 0, className: 'tsn-pill-btn', 'aria-label': label('boardColumnUp', boardText.en.boardColumnUp), 'data-layout-col-up': column,
                  onClick: () => { if (idx === 0) return; const order = [...allColumns]; [order[idx - 1], order[idx]] = [order[idx], order[idx - 1]]; void persistLayout({ ...currentLayoutData(), columnOrder: order }); } }, '↑'),
                h('button', { type: 'button', disabled: !canEditLayout || idx === allColumns.length - 1, className: 'tsn-pill-btn', 'aria-label': label('boardColumnDown', boardText.en.boardColumnDown), 'data-layout-col-down': column,
                  onClick: () => { if (idx === allColumns.length - 1) return; const order = [...allColumns]; [order[idx], order[idx + 1]] = [order[idx + 1], order[idx]]; void persistLayout({ ...currentLayoutData(), columnOrder: order }); } }, '↓')));
          }))),
      h('div', { className: `task-board board${compact ? ' task-board--compact' : ''}`, 'aria-label': label('board', 'Task board') }, ...columns.map(column => {
        const allowed = allowedColumns.includes(column);
        // Sort cards in column according to active sort order (newest first fallback).
        const contents = visible.filter(item => displayColumnFor(item) === column).sort(sortCardPair);
        const colMeta = colMap.get(column);
        const sessionLabel = colMeta
          ? label(
              colMeta.sessionMode === 'fresh' ? 'colSessionFresh' : colMeta.sessionMode === 'reuse_card' ? 'colSessionReuseCard' : 'colSessionReuseRole',
              boardText.en[colMeta.sessionMode === 'fresh' ? 'colSessionFresh' : colMeta.sessionMode === 'reuse_card' ? 'colSessionReuseCard' : 'colSessionReuseRole'],
            )
          : '';
        return h('section', { key: column, 'data-column': column,
          className: `task-column column${dragged ? allowed ? ' task-column--allowed' : ' task-column--forbidden' : ''}${draggedColumn && draggedColumn !== column ? ' task-column--reorder-target' : ''}`,
          onDragOver: event => {
            // Column reorder gesture: distinct MIME so card and column drags never conflict.
            if (columnDrag.current) {
              if (event.dataTransfer?.files?.length || !Array.from(event.dataTransfer?.types ?? []).includes(COLUMN_MIME)) return;
              event.preventDefault(); event.dataTransfer.dropEffect = 'move'; return;
            }
            // Browsers protect getData until drop. The in-memory gesture plus MIME is required.
            if (!drag.current || event.dataTransfer?.files?.length || !Array.from(event.dataTransfer?.types ?? []).includes(MIME)) return;
            event.preventDefault(); event.dataTransfer.dropEffect = allowed ? 'move' : 'none';
          },
          onDrop: event => {
            const draggedCol = columnInternalPayload(event);
            if (draggedCol) { event.preventDefault(); stopColumnDrag(); void reorderColumn(draggedCol, column); return; }
            event.preventDefault(); const binding = internalPayload(event); stopDrag();
            if (binding) return move(binding, column);
          } },
          h('h3', { draggable: canEditLayout,
            className: `task-column-title${canEditLayout ? ' task-column-title--draggable' : ''}`,
            'data-column-title': column,
            title: canEditLayout ? label('boardColumnsDragHint', boardText.en.boardColumnsDragHint) : undefined,
            onDragStart: event => beginColumnDrag(event, column), onDragEnd: stopColumnDrag }, `${columnTitle(column)} · ${contents.length}`),
          colMeta && h('div', { className: 'row', style: { gap: '4px', marginBottom: '6px' }, 'data-column-role-meta': colMeta.id },
            colMeta.role && h('span', { className: 'badge badge-info' }, `👤 ${colMeta.roleTitle || colMeta.role}`),
            sessionLabel && h('span', { className: 'badge' }, sessionLabel),
            colMeta.autoStart !== false && h('span', { className: 'badge badge-ok', 'data-col-autostart': colMeta.id }, label('colAutoStart', boardText.en.colAutoStart)),
            colMeta.readOnly && h('span', { className: 'badge' }, label('colReadOnly', boardText.en.colReadOnly)),
            colMeta.autoAdvance && h('span', { className: 'badge badge-ok' }, label('colAutoAdvance', boardText.en.colAutoAdvance))),
          dragged && h('p', { className: 'task-column-drop-hint small' }, allowed ? label('dropCardHere', 'Drop here to move') : label('moveNotAllowed', 'Move not allowed')),
          ...contents.map(card));
      })));
  };
}
