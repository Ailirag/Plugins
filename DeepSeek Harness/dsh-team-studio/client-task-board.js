const COLUMNS = ['backlog', 'ready', 'running', 'review', 'done', 'blocked'];
const MIME = 'application/x-dsh-task-card';
const FILTERS = ['all', 'working', 'awaiting', 'results', 'problems'];
// Presentation heuristic only. No records are deleted, reclassified or persisted.
const SERVICE_PREFIX = /^\s*\[(?:self-test|помощник|e5 smoke)\]/i;
export const boardText = {
  en: { board_all: 'All', board_working: 'Working', board_awaiting: 'Awaiting me', board_results: 'Results', board_problems: 'Problems', boardSearch: 'Search tasks', boardAllTeams: 'All teams', boardTeamFilter: 'Team', boardShowService: 'Show completed service tasks', boardHideService: 'Hide completed service tasks', boardServiceHidden: 'completed service tasks hidden', boardServiceRule: 'Only completed service history with title prefixes [Self-test], [Помощник], [E5 smoke] is hidden. New tasks and active or pending decisions stay visible. Nothing is deleted.', boardShown: 'Shown', boardHideEmpty: 'Hide empty columns', boardNoMatches: 'No matching tasks. Change the filters to see more.', boardMore: 'Details and actions', historicalVersion: 'Historical version', inspectExecution: 'Inspect execution', inspectResult: 'Review result', boardRunError: 'Execution needs attention. Open the details.', technicalDetails: 'Technical details', awaitingTeam: '⏳ Team not selected', awaitingTeamPublish: '⏳ Awaiting team publication', assignTeam: 'Select team', boardScenario: 'Scenario', upgradeTeamBtn: '⬆ Update to v', openChatBtn: '>_ Chat', waitingChatBanner: '⏸ Waiting for confirmation/reply in chat', openWaitingChatBtn: '⏸ Reply', chatActiveBadge: '💬 Chat active', reworkRoundBadge: '↻ Rework #', cloneCardBtn: '⧉', cloneCardTitle: 'Create a new task prefilled from this card', colSessionReuseRole: '💬 role chat', colSessionFresh: '🆕 new chat', colSessionReuseCard: '🔗 shared chat', colReadOnly: 'RO', colAutoAdvance: '⏭ auto', colDoneReady: '✓ Stage ready', advanceToBtn: '→', advanceToReviewBtn: '→ Review', rerunStageBtn: '↻ Re-run', returnBacklogBtn: '↩ Inbox', returnBacklogTitle: 'Return task to Inbox (Backlog)', moveQuickPlaceholder: '⇄ Move…', statusPillAwaiting: 'Awaiting reply', statusPillRunning: 'Running', statusPillChatRunning: 'Chat running', statusPillProblem: 'Attention', statusPillStageDone: 'Stage ready', statusPillReview: 'In review', statusPillDone: 'Done', statusPillReady: 'Queued', statusPillBacklog: 'Inbox', continueAdoptBtn: '▶ Adopt chat →', continueStageBtn: '▶ Continue:' },
  ru: { board_all: 'Все', board_working: 'В работе', board_awaiting: 'Ждут меня', board_results: 'Результаты', board_problems: 'Проблемы', boardSearch: 'Поиск задач', boardAllTeams: 'Все команды', boardTeamFilter: 'Команда', boardShowService: 'Показать завершённые служебные задачи', boardHideService: 'Скрыть завершённые служебные задачи', boardServiceHidden: 'завершённых служебных задач скрыто', boardServiceRule: 'Скрыта только завершённая служебная история с префиксами [Self-test], [Помощник], [E5 smoke]. Новые задачи, активные запуски и ожидающие решения остаются видимыми. Ничего не удаляется.', boardShown: 'Показано', boardHideEmpty: 'Скрыть пустые колонки', boardNoMatches: 'Нет подходящих задач. Измените фильтры.', boardMore: 'Детали и действия', historicalVersion: 'Историческая версия', inspectExecution: 'Ход работы', inspectResult: 'Результат', boardRunError: 'Выполнение требует внимания. Откройте детали.', technicalDetails: 'Технические детали', awaitingTeam: '⏳ Команда не выбрана', awaitingTeamPublish: '⏳ Ждёт публикации команды', assignTeam: 'Выбрать команду', boardScenario: 'Сценарий', upgradeTeamBtn: '⬆ До v', openChatBtn: '>_ Чат', waitingChatBanner: '⏸ Ждёт подтверждения / ответа в чате', openWaitingChatBtn: '⏸ В чат', chatActiveBadge: '💬 Диалог активен', reworkRoundBadge: '↻ Доработка #', cloneCardBtn: '⧉', cloneCardTitle: 'Создать новую задачу на основе этой карточки', colSessionReuseRole: '💬 сеанс роли', colSessionFresh: '🆕 отд. сеанс', colSessionReuseCard: '🔗 общ. сеанс', colReadOnly: 'RO', colAutoAdvance: '⏭ авто', colDoneReady: '✓ Этап готов', advanceToBtn: '→', advanceToReviewBtn: '→ На проверку', rerunStageBtn: '↻ Повтор', returnBacklogBtn: '↩ Входящие', returnBacklogTitle: 'Вернуть задачу во Входящие (бэклог)', moveQuickPlaceholder: '⇄ Куда…', statusPillAwaiting: 'Ждёт решения', statusPillRunning: 'В работе', statusPillChatRunning: 'Сессия работает', statusPillProblem: 'Сбой / Блок', statusPillStageDone: 'Этап готов', statusPillReview: 'На проверке', statusPillDone: 'Готово', statusPillReady: 'К запуску', statusPillBacklog: 'Входящие', continueAdoptBtn: '▶ Учесть чат →', continueStageBtn: '▶ Продолжить:' },
};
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
  return function TaskBoard({ items = [], runs = [], teamRevisions = [], workflowRevisions = [], actionsByItem = {}, pendingCommandRunIds = [], waitingChatByItem = {}, activeChatByItem = {}, busy = false,
    onMove, onStart, onContinue, onEdit, onClone, onInspect, onAccept, onUpgradeTeam, onOpenSession, selectedItemId }) {
    const pending = React.useRef(new Set());
    const drag = React.useRef(null);
    const pointerOrigin = React.useRef(null);
    const latest = React.useRef(null);
    const [draggedId, setDraggedId] = React.useState(null);
    const [pendingIds, setPendingIds] = React.useState([]);
    const [notice, setNotice] = React.useState('');
    const [filter, setFilter] = React.useState('all');
    const [query, setQuery] = React.useState('');
    const [teamFilter, setTeamFilter] = React.useState('');
    const [showService, setShowService] = React.useState(false);
    const [hideEmpty, setHideEmpty] = React.useState(true);
    const runFor = item => runs.find(run => run.id === (item.activeRunId ?? item.history?.at(-1)));
    const teamFor = item => teamRevisions.find(team => team.id === item.teamRevisionId);
    const teamName = item => teamFor(item)?.team?.name || runFor(item)?.snapshot?.team?.name || (!item.teamRevisionId ? label('awaitingTeam', boardText.en.awaitingTeam) : label('unnamedTeam', 'Unnamed team'));
    // Hide only confirmed historical service runs; never conceal an active or unresolved decision.
    const historicalService = item => SERVICE_PREFIX.test(item.title ?? '') && !item.activeRunId
      && ['review', 'done', 'blocked'].includes(item.status)
      && ['succeeded', 'failed', 'cancelled'].includes(runFor(item)?.status);
    const serviceCount = items.filter(historicalService).length;
    const search = query.trim().toLocaleLowerCase();
    const scope = items.filter(item => (showService || !historicalService(item))
      && (!teamFilter || (teamFilter === '__unassigned__' ? !item.teamRevisionId : item.teamRevisionId === teamFilter))
      && (!search || [item.title, item.description, teamName(item)].join(' ').toLocaleLowerCase().includes(search)));
    const groups = new Map(scope.map(item => {
      const run = runFor(item);
      return [item.id, category(item, run, Boolean(run && pendingCommandRunIds.includes(run.id)), Boolean(waitingChatByItem?.[item.id]), Boolean(activeChatByItem?.[item.id]))];
    }));
    const visible = scope.filter(item => filter === 'all' || groups.get(item.id) === filter);
    const teamsMap = new Map(items.map(item => [item.teamRevisionId || '__unassigned__', teamName(item)]));
    const latestByDraft = new Map();
    for (const rev of teamRevisions) {
      if (!rev?.id) continue;
      const key = rev.draftId || rev.id;
      const prev = latestByDraft.get(key);
      if (!prev || Number(rev.revision ?? 0) > Number(prev.revision ?? 0)) latestByDraft.set(key, rev);
    }
    for (const rev of latestByDraft.values()) {
      if (Array.isArray(rev.team?.kanbanColumns) && rev.team.kanbanColumns.length > 0 && !teamsMap.has(rev.id)) {
        teamsMap.set(rev.id, rev.team?.name || rev.id);
      }
    }
    const teams = [...teamsMap.entries()];
    const colMap = new Map();
    const collectColsFromTeam = teamObj => {
      for (const col of (teamObj?.kanbanColumns ?? [])) {
        const key = `col:${col.id}`;
        if (!colMap.has(key)) {
          const roleObj = col.role === 'lead'
            ? teamObj.coordinator
            : (teamObj.roles ?? []).find(r => r.name === col.role);
          colMap.set(key, { key, ...col, roleTitle: roleObj?.title || '' });
        }
      }
    };
    const filteredTeamRev = teamFilter && teamFilter !== '__unassigned__' ? teamRevisions.find(r => r.id === teamFilter) : null;
    if (filteredTeamRev) {
      collectColsFromTeam(filteredTeamRev.team);
    } else {
      for (const rev of latestByDraft.values()) collectColsFromTeam(rev.team);
      for (const item of scope) {
        const tRev = teamFor(item);
        if (tRev) collectColsFromTeam(tRev.team);
      }
    }
    for (const item of scope) {
      if (typeof item.status === 'string' && item.status.startsWith('col:') && !colMap.has(item.status)) {
        const snapTeam = teamFor(item)?.team ?? runFor(item)?.snapshot?.team;
        const found = (snapTeam?.kanbanColumns ?? []).find(c => `col:${c.id}` === item.status);
        if (found) {
          const roleObj = found.role === 'lead' ? snapTeam.coordinator : (snapTeam.roles ?? []).find(r => r.name === found.role);
          colMap.set(item.status, { key: item.status, ...found, roleTitle: roleObj?.title || '' });
        } else {
          colMap.set(item.status, { key: item.status, id: item.status.slice(4), title: item.status.slice(4), role: '' });
        }
      }
    }
    const hasKanbanCols = colMap.size > 0;
    const allColumns = hasKanbanCols
      ? ['backlog', 'ready', ...colMap.keys(), 'running', 'review', 'done', 'blocked']
      : COLUMNS;
    const columnTitle = (colKey, fallbackTeam) => {
      if (typeof colKey === 'string' && colKey.startsWith('col:')) {
        const cid = colKey.slice(4);
        const fromTeam = (fallbackTeam?.kanbanColumns ?? []).find(c => c.id === cid);
        return fromTeam?.title || colMap.get(colKey)?.title || cid;
      }
      return status(colKey);
    };
    const displayColumnFor = item => {
      if (typeof item.status === 'string' && item.status.startsWith('col:')) return item.status;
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
    const columns = allColumns.filter(column => {
      if (!hideEmpty || draggedId) return true;
      if (visible.some(item => displayColumnFor(item) === column)) return true;
      if (hasKanbanCols) return column === 'backlog' || colMap.has(column) || column === 'done';
      return visible.length === 0 && column === 'backlog';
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
      return value?.move?.allowed === true && Array.isArray(value.move.targets)
        ? value.move.targets.filter(target => allColumns.includes(target) && target !== item.status) : [];
    }
    function stopDrag() { drag.current = null; pointerOrigin.current = null; setDraggedId(null); }
    async function move(binding, target) {
      const current = latest.current;
      if (pending.current.has(binding.id) || current.busy) return;
      const item = current.items.find(value => value.id === binding.id);
      if (!item || item.revision !== binding.expectedRevision) { setNotice(reasonText('stale_metadata')); return; }
      const meta = metadata(item, current.actionsByItem);
      if (!targets(item, current.actionsByItem).includes(target) || typeof current.onMove !== 'function') {
        setNotice(reasonText(meta.reason || meta.value?.move?.reason || 'move_forbidden')); return;
      }
      pending.current.add(item.id); setPendingIds([...pending.current]); setNotice('');
      try {
        // Parent resolves only after server ACK and catalog reload. Never change local status.
        await current.onMove({ id: item.id, expectedRevision: binding.expectedRevision, status: target });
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
      const currentStages = (run?.snapshot?.workflow?.nodes ?? []).filter(node => ['running', 'waiting_input'].includes(run?.nodes?.[node.id]?.status)).map(node => node.label).filter(Boolean);
      const rawError = run?.error ? String(run.error) : '';
      const readableError = rawError ? String(errorText(new Error(rawError))).split(/\r?\n/)[0].slice(0, 180) : '';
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
        item.workflowRevisionId && !isColStatus && h('span', { className: 'badge', 'data-card-workflow': item.workflowRevisionId }, `${label('boardScenario', boardText.en.boardScenario)}: ${workflowRev?.workflow?.name || run?.snapshot?.workflow?.name || item.workflowRevisionId}`),
        (run?.git?.branch || item.worktreeState?.branch || item.git?.enabled) && h('span', {
          className: 'badge badge-ok',
          'data-card-git-branch': run?.git?.branch || item.worktreeState?.branch || item.git?.branch || 'worktree',
          title: run?.git?.repoRoot || item.worktreeState?.repoRoot || item.git?.repoRoot || item.cwd || '',
        }, `🌿 ${run?.git?.branch || item.worktreeState?.branch || item.git?.branch || 'worktree'}${Number(run?.git?.commitsAhead ?? item.worktreeState?.commitsAhead ?? 0) > 0 ? ` +${run?.git?.commitsAhead ?? item.worktreeState?.commitsAhead}` : ''}`),
        h('span', { className: 'badge' }, `${label('priority', 'Priority')}: ${item.priority ?? '—'}`),
        item.reworkCount > 0 && h('span', { className: 'badge badge-info' }, `${label('reworkRoundBadge', boardText.en.reworkRoundBadge)}${item.reworkCount}`),
        activeChat && h('span', { className: 'badge badge-ok' }, label('chatActiveBadge', boardText.en.chatActiveBadge))),
      waitingChat && h('div', { className: 'tsn-triage-card warn', style: { marginTop: '6px', padding: '7px 9px' } },
        h('span', { className: 'small' }, waitingChat.question || waitingChat.tool ? `${label('waitingChatBanner', boardText.en.waitingChatBanner)}: ${waitingChat.question || waitingChat.tool}` : label('waitingChatBanner', boardText.en.waitingChatBanner))),
      currentStages.length > 0 && h('p', { className: 'task-card-stage small' }, currentStages.join(' · ').slice(0, 180)),
      runError && !activeChat && (item.activeRunId || !['backlog', 'ready'].includes(item.status)) && h('p', { className: 'task-card-error error small' }, runError),
      h('div', { className: 'row task-card-actions' },
        shouldInspect ? inspectButton(true) : (!item.teamRevisionId && typeof onEdit === 'function' ? h('button', { type: 'button', disabled: locked || meta.value?.edit?.allowed !== true, className: 'primary task-card-primary', onClick: () => !locked && meta.value?.edit?.allowed === true && onEdit(item) }, label('assignTeam', boardText.en.assignTeam)) : action('start', onStart, true)),
        !item.activeRunId && meta.value?.nextColumn && typeof onMove === 'function' && h('button', {
          type: 'button',
          disabled: locked,
          className: 'tsn-card-step-btn',
          'data-advance-column': meta.value.nextColumn.status,
          onClick: () => move(binding, meta.value.nextColumn.status),
        }, meta.value.nextColumn.title ? `${label('advanceToBtn', boardText.en.advanceToBtn)} ${meta.value.nextColumn.title}` : label('advanceToReviewBtn', boardText.en.advanceToReviewBtn)),
        !locked && !activeChat && meta.value?.continueStage?.allowed === true && typeof onContinue === 'function' && h('button', {
          type: 'button',
          className: 'tsn-card-step-btn',
          ...(meta.value.continueStage.hasChatTurn ? { 'data-continue-adopt': item.id } : { 'data-continue-stage': item.id }),
          onClick: () => onContinue(item, { adoptChatTurn: Boolean(meta.value.continueStage.hasChatTurn) }),
        }, meta.value.continueStage.hasChatTurn
          ? `${label('continueAdoptBtn', boardText.en.continueAdoptBtn)} ${meta.value.continueStage.nextLabel || label('statusPillReview', boardText.en.statusPillReview)}`
          : `${label('continueStageBtn', boardText.en.continueStageBtn)} ${meta.value.continueStage.interruptedLabel}`),
        shouldInspect && !item.activeRunId && item.status === 'blocked' && meta.value?.start?.allowed === true && action('start', onStart, false)),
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
            ...allColumns.filter(column => column !== item.status && (!column.startsWith('col:') || allowed.includes(column) || (team?.team?.kanbanColumns ?? []).some(c => `col:${c.id}` === column))).map(column => h('option', { key: column, value: column, disabled: !allowed.includes(column) }, `${columnTitle(column, team?.team ?? run?.snapshot?.team)}${allowed.includes(column) ? '' : ` — ${label('moveNotAllowed', 'not allowed')}`}`))))),
      pendingIds.includes(item.id) && h('p', { className: 'small', role: 'status' }, label('movingCard', 'Saving move…')),
      h('details', { className: 'task-card-secondary' },
        h('summary', null, label('boardMore', boardText.en.boardMore)),
        redundantRunStatus && h('span', { className: 'badge' }, `${label('run', 'Run')}: ${status(run.status)}`),
        h('p', { className: 'task-card-description small muted' }, String(item.description ?? '')),
        h('div', { className: 'row' }, action('edit', onEdit),
          shouldInspect && meta.value?.start?.allowed === true && action('start', onStart),
          !shouldInspect && runId && inspectButton(),
          (meta.value?.accept?.allowed || item.status === 'review') && action('accept', onAccept)),
        !canMove && !locked && h('p', { className: 'small muted task-card-move-reason' }, moveReason),
        rawError && h('details', { className: 'task-card-technical' }, h('summary', null, label('technicalDetails', boardText.en.technicalDetails)), h('pre', null, rawError))));
    }
    return h('div', { className: 'task-board-wrap' },
      h('div', { className: 'task-board-toolbar' },
        h('div', { className: 'task-board-filters', role: 'group', 'aria-label': label('board', 'Task board') }, ...FILTERS.map(key =>
          h('button', { key, type: 'button', className: 'task-board-filter', 'data-board-filter': key, 'aria-pressed': filter === key,
            onClick: () => { stopDrag(); setFilter(key); } }, `${label(`board_${key}`, boardText.en[`board_${key}`])} · ${key === 'all' ? scope.length : scope.filter(item => groups.get(item.id) === key).length}`))),
        h('input', { type: 'search', className: 'task-board-search', value: query, placeholder: label('boardSearch', boardText.en.boardSearch), 'aria-label': label('boardSearch', boardText.en.boardSearch), onChange: event => { stopDrag(); setQuery(event.target.value); } }),
        h('select', { className: 'task-board-team-filter', value: teamFilter, 'aria-label': label('boardTeamFilter', boardText.en.boardTeamFilter), onChange: event => { stopDrag(); setTeamFilter(event.target.value); } },
          h('option', { value: '' }, label('boardAllTeams', boardText.en.boardAllTeams)), ...teams.map(([id, name]) => h('option', { key: id, value: id }, name))),
        serviceCount > 0 && h('button', { type: 'button', className: 'task-board-service-toggle', 'aria-pressed': showService, title: label('boardServiceRule', boardText.en.boardServiceRule),
          onClick: () => { stopDrag(); setShowService(!showService); } }, `${label(showService ? 'boardHideService' : 'boardShowService', showService ? boardText.en.boardHideService : boardText.en.boardShowService)} · ${serviceCount}`),
        serviceCount > 0 && !showService && h('p', { className: 'small muted task-board-service-note' }, `${serviceCount} ${label('boardServiceHidden', boardText.en.boardServiceHidden)}. ${label('boardServiceRule', boardText.en.boardServiceRule)}`),
        h('label', { className: 'check task-board-empty-toggle' }, h('input', { type: 'checkbox', checked: hideEmpty, onChange: event => setHideEmpty(event.target.checked) }), label('boardHideEmpty', boardText.en.boardHideEmpty)),
        h('span', { className: 'task-board-count' }, `${label('boardShown', boardText.en.boardShown)}: ${visible.length} / ${items.length}`)),
      visible.length === 0 && h('p', { className: 'task-board-empty' }, label('boardNoMatches', boardText.en.boardNoMatches)),
      h('p', { className: 'task-board-notice', role: 'status', 'aria-live': 'polite', 'aria-atomic': true }, notice),
      h('div', { className: 'task-board board', 'aria-label': label('board', 'Task board') }, ...columns.map(column => {
        const allowed = allowedColumns.includes(column);
        const contents = visible.filter(item => displayColumnFor(item) === column);
        const colMeta = colMap.get(column);
        const sessionLabel = colMeta
          ? label(
              colMeta.sessionMode === 'fresh' ? 'colSessionFresh' : colMeta.sessionMode === 'reuse_card' ? 'colSessionReuseCard' : 'colSessionReuseRole',
              boardText.en[colMeta.sessionMode === 'fresh' ? 'colSessionFresh' : colMeta.sessionMode === 'reuse_card' ? 'colSessionReuseCard' : 'colSessionReuseRole'],
            )
          : '';
        return h('section', { key: column, 'data-column': column,
          className: `task-column column${dragged ? allowed ? ' task-column--allowed' : ' task-column--forbidden' : ''}`,
          onDragOver: event => {
            // Browsers protect getData until drop. The in-memory gesture plus MIME is required.
            if (!drag.current || event.dataTransfer?.files?.length || !Array.from(event.dataTransfer?.types ?? []).includes(MIME)) return;
            event.preventDefault(); event.dataTransfer.dropEffect = allowed ? 'move' : 'none';
          },
          onDrop: event => {
            event.preventDefault(); const binding = internalPayload(event); stopDrag();
            if (binding) return move(binding, column);
          } },
          h('h3', null, `${colMeta ? colMeta.title : status(column)} · ${contents.length}`),
          colMeta && h('div', { className: 'row', style: { gap: '4px', marginBottom: '6px' }, 'data-column-role-meta': colMeta.id },
            colMeta.role && h('span', { className: 'badge badge-info' }, `👤 ${colMeta.roleTitle || colMeta.role}`),
            sessionLabel && h('span', { className: 'badge' }, sessionLabel),
            colMeta.readOnly && h('span', { className: 'badge' }, label('colReadOnly', boardText.en.colReadOnly)),
            colMeta.autoAdvance && h('span', { className: 'badge badge-ok' }, label('colAutoAdvance', boardText.en.colAutoAdvance))),
          dragged && h('p', { className: 'task-column-drop-hint small' }, allowed ? label('dropCardHere', 'Drop here to move') : label('moveNotAllowed', 'Move not allowed')),
          ...contents.map(card));
      })));
  };
}
