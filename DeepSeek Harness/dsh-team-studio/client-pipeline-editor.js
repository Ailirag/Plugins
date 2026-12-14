import {
  BUILTIN_PIPELINES,
  compileStagesToWorkflow,
  extractStagesFromWorkflow,
  inspectWorkflowStageCompatibility,
  localizedPipelineDescription,
  localizedPipelineName,
  localizedStagePrompt,
  localizedStageTitle,
  resolveRoleForStage,
} from './pipeline-recipes.js';

export const pipelineEditorText = {
  ru: {
    peTitle: 'Сценарий этапов',
    peSubtitle: 'Выберите готовый шаблон или настройте последовательность этапов (условия запуска, скрытие критериев для лида, целевые возвраты). Узловой граф (DAG) собирается и исполняется единым серверным движком.',
    pePresets: 'Готовые шаблоны (в 1 клик)',
    pePreviewTeam: 'Примерять роли на команду',
    pePreviewNone: 'Без привязки к команде (общие роли)',
    peMappedTo: 'В выбранной команде пойдёт роли',
    peAddStage: '+ Добавить этап',
    peMoveUp: '↑ Выше',
    peMoveDown: '↓ Ниже',
    peRemoveStage: 'Удалить этап',
    peStageTitle: 'Название этапа',
    peStageMode: 'Режим этапа',
    peModeSingle: 'Одна роль',
    peModeParallel: 'Несколько ролей параллельно',
    peStageRole: 'Роль исполнителя',
    peCustomRole: 'Своё имя роли (если нет в списке)',
    peParallelRoles: 'Роли для параллельного запуска',
    peStagePrompt: 'Инструкция этапа',
    peReadOnly: 'Только чтение (без правки файлов)',
    peCriteriaVis: 'Видимость критериев приёмки',
    peVisInherit: 'По настройке карточки',
    peVisAll: 'Показывать ролям',
    peVisLead: 'Скрыть — только тимлиду (скрыто и в сводке прошлых этапов)',
    peWhen: 'Условие запуска',
    peWhenAlways: 'Всегда',
    peWhenRework: 'Только при доработке',
    peWhenContains: 'Если прошлый этап содержит…',
    peWhenNotContains: 'Если прошлый этап НЕ содержит…',
    peWhenValue: 'Подстрока условия',
    peGate: 'Контроль после этапа',
    peGateNone: 'Без ворот — сразу дальше',
    peGateLead: 'Проверка тимлидом (accept / rework)',
    peGateHuman: 'Согласование человеком на доске',
    peReworkTo: 'При возврате перейти к этапу',
    peReworkSame: 'Этот же этап',
    peTechDetails: 'Технический граф узлов (DAG) и ревизии',
    peOpenRawDag: 'Открыть экспертный редактор графа (X/Y)',
    peBackToStages: 'Вернуться к списку этапов',
    peDagSummary: 'Скомпилированный DAG',
    peSaveAndPublish: 'Сохранить и опубликовать',
    pePublishSavedHelp: 'Публикует уже сохранённый черновик без новых правок — для правок используйте «Сохранить и опубликовать».',
    pePublishedBadge: 'Опубликован',
    peUnpublishedBadge: 'Черновик · не опубликован',
    peCustomRoleOption: 'Своя роль вручную…',
    peOverwriteConfirm: 'Заменить текущие несохранённые этапы выбранным шаблоном?',
    peExpandStage: 'Настроить ▾',
    peCollapseStage: 'Свернуть ▴',
    peAdvanced: 'Условия и контроль этапа',
    peNodesEdges: 'узлов / связей',
    peBadgeReadOnly: 'только чтение',
    pePreviewTeamReadOnly: 'команда: чтение',
    peBadgeGateLead: 'гейт: лид',
    peBadgeGateHuman: 'гейт: человек',
    peBadgeReworkOnly: 'при доработке',
    peBadgeContains: 'содержит',
    peBadgeNotContains: 'не содержит',
    peTransitionImmediate: 'Переход сразу после этапа',
    peNoGateBadge: 'Без ворот',
    peAfterLeadGate: 'После проверки тимлидом',
    peAfterHumanGate: 'После согласования человеком',
    peReworkLoopTo: '↺ возврат к',
    peWriteCapable: 'запись разрешена',
    peCheckCommand: 'Команда проверки после этапа (необязательно)',
    peCheckTimeout: 'Таймаут проверки (сек)',
    peBadgeCheck: '⚙ Проверка',
    peAfterCheckGate: 'После автоматической проверки',
    peCheckPlaceholder: 'Напр.: npm test, pytest -q или ./scripts/verify.sh',
    peCheckHelpShort: 'Запускается на хосте после ответа роли (требуется политика команды «Доверенные процессы»).',
    peCheckHelp: 'Выполняется на хосте в рабочей папке этапа (или Git worktree) после ответа роли. Требует политику команды «Доверенные процессы». Переменные: DSH_CARD_ID, DSH_STAGE_ID, DSH_WORKTREE_PATH, DSH_REPO_ROOT.',
    peCheckTrustedWarn: '⚠ Выбранная команда превью не использует политику «Доверенные процессы» — при запуске проверка будет заблокирована. Переключите политику команды во вкладке «Команды».',
    peOpenRawDagConfirm: 'У этапов есть декларативные настройки (условия запуска, видимость критериев или возврат к этапу), которые будут сброшены при переходе в экспертный редактор графа. Перейти к графу (DAG)?',
    peBackToStagesLossyWarn: 'Текущий граф (DAG) содержит элементы, которые нельзя без потерь представить списком этапов ({reasons}). Переход к этапам перезапишет этот граф при следующем изменении. Продолжить?',
    peLossyDagBanner: '⚠ Сценарий использует произвольный DAG ({reasons}). Любое изменение в списке этапов перезапишет пользовательский граф.',
    peLossyDagConvertConfirm: 'Сценарий использует произвольный DAG ({reasons}). Заменить его скомпилированным списком этапов? Неподдерживаемые узлы и ветвления будут удалены.',
    peStageCompatReason_unsupported_node_type: 'специальные узлы (artifact/subflow/team)',
    peStageCompatReason_unsupported_condition: 'пользовательские условия',
    peStageCompatReason_custom_end: 'нестандартные финалы',
    peStageCompatReason_unsupported_node_config: 'повторы/артефакты узла',
    peStageCompatReason_parallel_divergence: 'разные настройки параллельных веток',
    peStageCompatReason_branching_topology: 'ветвление графа',
    peStageCompatReason_converging_topology: 'схождение ветвей',
    peStageCompatReason_conditional_edges: 'условные переходы',
    peStageCompatReason_no_stages: 'нет узлов этапов',
    peDuplicateStage: '⧉ Дублировать',
    peUndoStageEdit: '↩ Отменить правку этапов',
    peRoutePreviewTitle: 'Маршрут по этапам',
    pePreSaveWarnTitle: '⚠ Проверка совместимости с командой',
    peRemoveStageRefConfirm: 'Другие этапы ссылаются на этот этап в качестве точки возврата. Удалить этап и очистить ссылки?',
    peFallbackRole: 'резервная роль',
  },
  en: {
    peTitle: 'Stage scenario',
    peSubtitle: 'Pick a ready template or customize the ordered stage list (run conditions, lead-only criteria visibility, targeted rework jumps). The compiled DAG runs through the unified server engine.',
    pePresets: 'One-click presets',
    pePreviewTeam: 'Preview role mapping for team',
    pePreviewNone: 'No team preview (generic roles)',
    peMappedTo: 'Resolved in preview team',
    peAddStage: '+ Add stage',
    peMoveUp: '↑ Up',
    peMoveDown: '↓ Down',
    peRemoveStage: 'Remove stage',
    peStageTitle: 'Stage title',
    peStageMode: 'Stage mode',
    peModeSingle: 'Single role',
    peModeParallel: 'Parallel roles',
    peStageRole: 'Assigned role',
    peCustomRole: 'Custom role name',
    peParallelRoles: 'Roles to run in parallel',
    peStagePrompt: 'Stage instructions',
    peReadOnly: 'Read-only (no file edits)',
    peCriteriaVis: 'Criteria visibility',
    peVisInherit: 'Inherit card setting',
    peVisAll: 'Visible to stage roles',
    peVisLead: 'Hidden (lead only — withheld including upstream summary)',
    peWhen: 'Run condition',
    peWhenAlways: 'Always',
    peWhenRework: 'On rework only',
    peWhenContains: 'Previous output contains…',
    peWhenNotContains: 'Previous output does NOT contain…',
    peWhenValue: 'Match substring',
    peGate: 'Stage gate',
    peGateNone: 'No gate — continue automatically',
    peGateLead: 'Lead check (accept / rework)',
    peGateHuman: 'Human approval on board',
    peReworkTo: 'On rework jump to stage',
    peReworkSame: 'Current stage',
    peTechDetails: 'Compiled DAG & revisions',
    peOpenRawDag: 'Open expert node graph (X/Y)',
    peBackToStages: 'Back to stage pipeline',
    peDagSummary: 'Compiled DAG',
    peSaveAndPublish: 'Save & publish',
    pePublishSavedHelp: 'Publishes the already-saved draft without saving newer edits — use Save & publish instead.',
    pePublishedBadge: 'Published',
    peUnpublishedBadge: 'Draft · unpublished',
    peCustomRoleOption: 'Custom role…',
    peOverwriteConfirm: 'Replace unsaved stage edits with this preset?',
    peExpandStage: 'Configure ▾',
    peCollapseStage: 'Collapse ▴',
    peDuplicateStage: '⧉ Duplicate',
    peUndoStageEdit: '↩ Undo stage edit',
    peRoutePreviewTitle: 'Stage route preview',
    pePreSaveWarnTitle: '⚠ Team compatibility check',
    peRemoveStageRefConfirm: 'Other stages reference this stage as their rework target. Remove it and clear those references?',
    peFallbackRole: 'fallback role',
    peCollapseStage: 'Collapse ▴',
    peAdvanced: 'Conditions & gate',
    peNodesEdges: 'nodes / edges',
    peBadgeReadOnly: 'read-only',
    pePreviewTeamReadOnly: 'team: read tools',
    peBadgeGateLead: 'gate: lead',
    peBadgeGateHuman: 'gate: approval',
    peCheckCommand: 'Post-stage check command (optional)',
    peCheckTimeout: 'Check timeout (sec)',
    peBadgeCheck: '⚙ Check',
    peAfterCheckGate: 'After host check',
    peCheckPlaceholder: 'e.g. npm test, pytest -q, or ./scripts/verify.sh',
    peCheckHelpShort: 'Runs on Host after the role finishes (requires team policy "Trusted processes").',
    peCheckHelp: 'Runs on Host in the stage working folder (or Git worktree) after the role finishes. Requires team policy "Trusted processes". Env: DSH_CARD_ID, DSH_STAGE_ID, DSH_WORKTREE_PATH, DSH_REPO_ROOT.',
    peCheckTrustedWarn: '⚠ Selected preview team does not use "Trusted processes" policy — runs with checkCommand will be blocked. Switch the team policy in the Teams tab.',
    peBadgeReworkOnly: 'on rework',
    peBadgeContains: 'contains',
    peBadgeNotContains: 'not contains',
    peTransitionImmediate: 'Immediate transition',
    peNoGateBadge: 'No gate',
    peAfterLeadGate: 'After lead gate',
    peAfterHumanGate: 'After human approval',
    peReworkLoopTo: '↺ rework to',
    peWriteCapable: 'write enabled',
    peOpenRawDagConfirm: 'Stages use declarative options (run conditions, criteria visibility, or rework target) that will be dropped when editing the raw DAG graph. Open expert node graph?',
    peBackToStagesLossyWarn: 'The current DAG contains structures that cannot be losslessly represented as a linear stage list ({reasons}). Switching to stages will overwrite the DAG on the next edit. Continue?',
    peLossyDagBanner: '⚠ This scenario uses a custom DAG ({reasons}). Any edit in the stage list will overwrite the custom graph.',
    peLossyDagConvertConfirm: 'This scenario uses a custom DAG ({reasons}). Replace it with the compiled stage list? Unsupported nodes and branches will be removed.',
    peStageCompatReason_unsupported_node_type: 'special nodes (artifact/subflow/team)',
    peStageCompatReason_unsupported_condition: 'custom condition nodes',
    peStageCompatReason_custom_end: 'custom end nodes',
    peStageCompatReason_unsupported_node_config: 'node retries/required artifacts',
    peStageCompatReason_parallel_divergence: 'divergent parallel branches',
    peStageCompatReason_branching_topology: 'graph branching',
    peStageCompatReason_converging_topology: 'converging edges',
    peStageCompatReason_conditional_edges: 'conditional edges',
    peStageCompatReason_no_stages: 'no stage nodes',
  },
};

const GENERIC_ROLES = ['executor', 'analyst', 'developer', 'reviewer', 'architect', 'lead'];

export function createPipelineEditor({ React, h, t, helpers, call }) {
  const { field, area, choose, button } = helpers;

  return function PipelineEditor({
    data,
    record,
    setRecord,
    dirty,
    setDirty,
    busy,
    work,
    reload,
    onError,
    renderRawDag,
    renderLifecycle,
  }) {
    const [rawMode, setRawMode] = React.useState(false);
    const [previewKey, setPreviewKey] = React.useState('');
    const [expandedStageId, setExpandedStageId] = React.useState(null);
    const [customRoleStages, setCustomRoleStages] = React.useState({});
    const [timeoutDrafts, setTimeoutDrafts] = React.useState({});
    const [checkCmdDrafts, setCheckCmdDrafts] = React.useState({});
    const [undoStack, setUndoStack] = React.useState([]);
    const isRu = t('lead') === 'Координатор';
    const confirmWindowOrDialog = async (message, title = t('peTitle')) => {
      if (typeof globalThis.window?.confirm === 'function') {
        return Boolean(globalThis.window.confirm(message));
      }
      if (typeof helpers?.confirmAction === 'function') {
        return Boolean(await helpers.confirmAction({ title, message }));
      }
      return false;
    };
    const confirmDialogFirst = async (message, title = t('peTitle')) => {
      if (typeof helpers?.confirmAction === 'function') {
        return Boolean(await helpers.confirmAction({ title, message }));
      }
      if (typeof globalThis.window?.confirm === 'function') {
        return Boolean(globalThis.window.confirm(message));
      }
      return false;
    };
    const workflow = record?.workflow ?? compileStagesToWorkflow({ name: isRu ? 'Новый конвейер' : 'New scenario' }, BUILTIN_PIPELINES[0].stages);
    const compat = inspectWorkflowStageCompatibility(workflow);
    const formatCompatReasons = (reasons = []) =>
      reasons
        .map((code) => {
          const base = String(code ?? '').split(':')[0];
          const key = `peStageCompatReason_${base}`;
          const translated = t(key);
          return translated && translated !== key ? translated : String(code);
        })
        .join(', ');
    const stages = extractStagesFromWorkflow(workflow);
    const publishedList = (data?.workflowRevisions ?? [])
      .filter((rev) => rev.draftId === record?.id)
      .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0));
    const latestPub = publishedList[0] ?? null;
    const isPublishedCurrent = Boolean(latestPub && !dirty && Number(latestPub.revision) === Number(record?.revision));
    const displayName = localizedPipelineName({ id: record?.id, workflow }, isRu);
    const displayDesc = localizedPipelineDescription({ id: record?.id, workflow }, isRu);

    const teamChoices = [
      ...(data?.teamRevisions ?? []).map((rev) => ({
        key: `rev:${rev.id}`,
        label: `${rev.team?.name ?? rev.id} (rev ${rev.revision})`,
        team: rev.team,
      })),
      ...(data?.teams ?? data?.teamDrafts ?? []).map((draft) => ({
        key: `draft:${draft.id}`,
        label: `${draft.team?.name ?? draft.id} (${t('draftRevision')}${draft.revision})`,
        team: draft.team,
      })),
    ];
    const selectedPreview = teamChoices.find((item) => item.key === previewKey) ?? teamChoices[0] ?? null;
    const previewTeam = selectedPreview?.team ?? null;
    const teamRoleNames = previewTeam
      ? [
          ...(previewTeam.roles ?? []).map((r) => r.name),
          ...(previewTeam.coordinator?.name ? [previewTeam.coordinator.name] : []),
        ].filter(Boolean)
      : [];
    const roleSuggestions = [...new Set([...teamRoleNames, ...GENERIC_ROLES])];

    const commitStages = (nextName, nextDesc, nextStages) => {
      if (compat.mode === 'dag' && compat.lossy && typeof globalThis.window?.confirm === 'function') {
        if (!globalThis.window.confirm(t('peLossyDagConvertConfirm').replace('{reasons}', formatCompatReasons(compat.reasons)))) {
          return false;
        }
      }
      setUndoStack((prev) => [...prev.slice(-14), workflow]);
      const compiled = compileStagesToWorkflow({ name: nextName, description: nextDesc }, nextStages);
      if (typeof nextName === 'string' && !nextName.trim()) compiled.name = '';
      setRecord({ ...record, workflow: compiled });
      setDirty(true);
      return true;
    };
    const undoLastStageEdit = () => {
      if (undoStack.length === 0) return;
      const prev = undoStack[undoStack.length - 1];
      setUndoStack((s) => s.slice(0, -1));
      setRecord({ ...record, workflow: prev });
      setDirty(true);
    };

    const updateStage = (idx, patch) => {
      const next = stages.map((st, i) => {
        if (i !== idx) return st;
        const merged = { ...st, ...patch };
        if (patch.role !== undefined && !Array.isArray(patch.roles)) {
          merged.roles = merged.mode === 'parallel' ? [...new Set([patch.role, ...(st.roles ?? [])].filter(Boolean))] : [patch.role];
        }
        if (patch.mode === 'parallel' && (!merged.roles || merged.roles.length < 2)) {
          const second = roleSuggestions.find((r) => r !== merged.role) ?? merged.role;
          merged.roles = [...new Set([merged.role, second].filter(Boolean))];
        }
        return merged;
      });
      return commitStages(workflow.name, workflow.description ?? '', next);
    };

    const moveStage = (idx, delta) => {
      const target = idx + delta;
      if (target < 0 || target >= stages.length) return;
      const copy = [...stages];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      commitStages(workflow.name, workflow.description ?? '', copy);
    };

    const removeStage = async (idx) => {
      if (stages.length <= 1) return;
      const target = stages[idx];
      const hasRefs = target?.id && stages.some((s, i) => i !== idx && s.reworkToStageId === target.id);
      if (hasRefs) {
        const ok = await confirmDialogFirst(t('peRemoveStageRefConfirm'), t('peRemoveStage'));
        if (!ok) return;
      }
      const next = stages
        .filter((_, i) => i !== idx)
        .map((s) => (target?.id && s.reworkToStageId === target.id ? { ...s, reworkToStageId: '' } : s));
      commitStages(workflow.name, workflow.description ?? '', next);
    };

    const duplicateStage = (idx) => {
      const source = stages[idx];
      if (!source) return;
      const existingIds = new Set(stages.map((s) => s.id));
      let n = 2;
      let newId = `${source.id}-copy`;
      while (existingIds.has(newId)) newId = `${source.id}-copy-${n++}`;
      const suffix = isRu ? ' (копия)' : ' (copy)';
      const copyTitle = `${localizedStageTitle(source, isRu)}${suffix}`.slice(0, 120);
      const cloneStage = { ...source, id: newId, title: copyTitle };
      const next = [...stages];
      next.splice(idx + 1, 0, cloneStage);
      commitStages(workflow.name, workflow.description ?? '', next);
      setExpandedStageId(newId);
    };

    const addStage = () => {
      const defaultRole = teamRoleNames[0] ?? 'executor';
      const existingIds = new Set(stages.map((s) => s.id));
      let nextIndex = stages.length + 1;
      while (existingIds.has(`stage-${nextIndex}`)) nextIndex += 1;
      const newId = `stage-${nextIndex}`;
      const next = [
        ...stages,
        {
          id: newId,
          title: isRu ? `Этап ${nextIndex}` : `Stage ${nextIndex}`,
          mode: 'single',
          role: defaultRole,
          roles: [defaultRole],
          readOnly: false,
          criteriaVisibility: 'inherit',
          prompt: isRu
            ? 'Выполни свою часть задачи и зафиксируй результат.'
            : 'Complete your assigned stage and record a clear summary of results.',
          when: { type: 'always' },
          gate: 'none',
          reworkToStageId: '',
        },
      ];
      commitStages(workflow.name, workflow.description ?? '', next);
      setExpandedStageId(newId);
    };

    const flushPendingWorkflow = () => {
      const hasPendingCmd = Object.keys(checkCmdDrafts).length > 0;
      const hasPendingTimeout = Object.keys(timeoutDrafts).length > 0;
      if (!hasPendingCmd && !hasPendingTimeout) return workflow;
      const mergedStages = stages.map((st) => {
        const next = { ...st };
        if (Object.hasOwn(checkCmdDrafts, st.id)) {
          next.checkCommand = String(checkCmdDrafts[st.id] ?? '').trim();
        }
        if (Object.hasOwn(timeoutDrafts, st.id)) {
          const num = Number.parseInt(String(timeoutDrafts[st.id] ?? ''), 10);
          next.checkTimeoutSeconds = Number.isFinite(num) && num > 0 ? Math.max(5, Math.min(3600, num)) : 300;
        }
        return next;
      });
      const compiled = compileStagesToWorkflow({ name: workflow.name, description: workflow.description ?? '' }, mergedStages);
      setCheckCmdDrafts({});
      setTimeoutDrafts({});
      setRecord({ ...record, workflow: compiled });
      return compiled;
    };

    const saveDraft = () =>
      work(async () => {
        const flushed = flushPendingWorkflow();
        const saved = await call('save_workflow', {
          ...(record.id ? { id: record.id } : {}),
          expectedRevision: record.revision ?? 0,
          workflow: flushed,
        });
        setRecord(saved);
        setDirty(false);
        await reload();
      });

    const publishFlow = () =>
      work(async () => {
        await call('publish_workflow', { id: record.id, expectedRevision: record.revision });
        await reload();
      });

    const saveAndPublishFlow = () =>
      work(async () => {
        const flushed = flushPendingWorkflow();
        let current = record;
        if (dirty || !current?.id || flushed !== workflow) {
          current = await call('save_workflow', {
            ...(current?.id ? { id: current.id } : {}),
            expectedRevision: current?.revision ?? 0,
            workflow: flushed,
          });
          setRecord(current);
          setDirty(false);
        }
        await call('publish_workflow', { id: current.id, expectedRevision: current.revision });
        await reload();
      });

    const openRawDag = async () => {
      const flushed = flushPendingWorkflow();
      const hasDeclarativeOnly =
        Array.isArray(flushed?.stages) &&
        flushed.stages.some(
          (s) =>
            (s?.when?.type && s.when.type !== 'always') ||
            (s?.criteriaVisibility && s.criteriaVisibility !== 'inherit') ||
            Boolean(s?.reworkToStageId),
        );
      if (hasDeclarativeOnly) {
        const ok = await confirmWindowOrDialog(t('peOpenRawDagConfirm'), t('peOpenRawDag'));
        if (!ok) return;
      }
      setRawMode(true);
    };

    const backToStages = async () => {
      if (compat.mode === 'dag' && compat.lossy) {
        const ok = await confirmWindowOrDialog(
          t('peBackToStagesLossyWarn').replace('{reasons}', formatCompatReasons(compat.reasons)),
          t('peBackToStages'),
        );
        if (!ok) return;
      }
      setRawMode(false);
    };

    if (rawMode && typeof renderRawDag === 'function') {
      return h(
        'div',
        { className: 'stack' },
        h(
          'div',
          { className: 'row between' },
          h('strong', null, t('peTitle')),
          button(t('peBackToStages'), backToStages, { 'data-open-raw-dag': 'true', 'data-toggle-dag-editor': 'true' }),
        ),
        renderRawDag(),
      );
    }

    return h(
      'div',
      { className: 'stack' },
      h(
        'div',
        { className: 'card stack' },
        h(
          'div',
          { className: 'row between' },
          h(
            'div',
            null,
            h(
              'div',
              { className: 'row', style: { gap: '8px', alignItems: 'center' } },
              h('h3', { style: { margin: 0 } }, t('peTitle')),
              h(
                'span',
                { className: `badge${isPublishedCurrent ? ' badge-ok' : ''}` },
                isPublishedCurrent ? `${t('pePublishedBadge')} · v${latestPub.revision}` : t('peUnpublishedBadge'),
              ),
            ),
            h('p', { className: 'small muted', style: { margin: '4px 0 0' } }, t('peSubtitle')),
          ),
          h(
            'div',
            { className: 'row' },
            button(t('save'), saveDraft, { disabled: busy }),
            button(t('peSaveAndPublish'), saveAndPublishFlow, { disabled: Boolean(busy || isPublishedCurrent), className: 'primary' }),
            button(t('publish'), publishFlow, { disabled: busy || dirty || !record.id, title: t('pePublishSavedHelp') }),
          ),
        ),
        h(
          'div',
          { className: 'row', style: { alignItems: 'flex-end', flexWrap: 'wrap' } },
          h(
            'div',
            { style: { flex: '2 1 260px', minWidth: '240px' } },
            field(t('name'), displayName, (value) => commitStages(value, workflow.description ?? '', stages)),
          ),
          h(
            'div',
            { style: { flex: '1 1 200px', minWidth: '180px' } },
            choose(
              t('pePreviewTeam'),
              selectedPreview?.key ?? '',
              teamChoices.map((c) => ({ value: c.key, label: c.label })),
              setPreviewKey,
              t('pePreviewNone'),
            ),
          ),
        ),
        area(t('description') ?? 'Описание', displayDesc, (value) => commitStages(workflow.name, value, stages), { rows: 1, className: 'tsn-compact-ta' }),
        h(
          'div',
          { className: 'stack' },
          h('span', { className: 'small muted' }, t('pePresets')),
          h(
            'div',
            { className: 'tsn-preset-grid' },
            ...BUILTIN_PIPELINES.map((preset) => {
              const isPresetActive =
                preset.stages.length === stages.length &&
                preset.stages.every((ps, i) => ps.id === stages[i]?.id && ps.gate === stages[i]?.gate);
              const presetLabel = localizedPipelineName(preset, isRu);
              const presetDesc = localizedPipelineDescription(preset, isRu);
              return h(
                'button',
                {
                  type: 'button',
                  key: preset.id,
                  className: `tsn-preset-card${isPresetActive ? ' active' : ''}`,
                  title: presetDesc,
                  onClick: async () => {
                    if (dirty && !(await confirmWindowOrDialog(t('peOverwriteConfirm'), t('pePresets')))) return;
                    setCheckCmdDrafts({});
                    setTimeoutDrafts({});
                    const nextStages = preset.stages.map((s) => ({
                      ...s,
                      title: localizedStageTitle(s, isRu),
                      prompt: localizedStagePrompt(s, isRu),
                    }));
                    commitStages(displayName?.trim() ? displayName : presetLabel, presetDesc, nextStages);
                    setExpandedStageId(null);
                  },
                },
                h('strong', null, presetLabel),
                h('span', { className: 'small muted' }, preset.stages.map((s) => localizedStageTitle(s, isRu)).join(' → ')),
              );
            }),
          ),
        ),
        (() => {
          const compatWarnings = [];
          const routeItems = stages.map((st, sIdx) => {
            const stTitle = localizedStageTitle(st, isRu);
            const rawRoles = st.mode === 'parallel' ? (st.roles ?? []) : [st.role];
            const mapped = rawRoles.map((r) => {
              if (!previewTeam) return { raw: r, resolved: r, fallback: false };
              const res = resolveRoleForStage(r, previewTeam);
              const exact = teamRoleNames.includes(r);
              if (!res) compatWarnings.push(`${stTitle}: ${isRu ? 'не найдена роль' : 'missing role'} "${r}"`);
              return { raw: r, resolved: res || '?', fallback: Boolean(res && !exact) };
            });
            const stCmd = Object.hasOwn(checkCmdDrafts, st.id) ? checkCmdDrafts[st.id] : st.checkCommand;
            if (String(stCmd ?? '').trim() && previewTeam && previewTeam.policy?.mode !== 'trusted-exec') {
              compatWarnings.push(`${stTitle}: ${isRu ? 'команда проверки требует trusted-exec' : 'checkCommand requires trusted-exec'}`);
            }
            return { id: st.id, idx: sIdx + 1, title: stTitle, mapped, gate: st.gate };
          });
          return h(
            'div',
            { className: 'tsn-route-preview stack', 'data-route-preview': 'true', style: { gap: '4px', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)' } },
            h('span', { className: 'small muted', style: { fontWeight: 600 } }, t('peRoutePreviewTitle')),
            h(
              'div',
              { className: 'row', style: { gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
              ...routeItems.map((ri, i) =>
                h(
                  React.Fragment,
                  { key: ri.id },
                  i > 0 && h('span', { className: 'small muted' }, '→'),
                  h(
                    'span',
                    { className: 'badge' },
                    `#${ri.idx} ${ri.title} (${ri.mapped.map((m) => m.fallback ? `${m.raw} → ${m.resolved} [${t('peFallbackRole')}]` : m.resolved).join(', ')})`,
                  ),
                ),
              ),
            ),
            compatWarnings.length > 0 &&
              h(
                'div',
                { className: 'tsn-triage-card warn small', 'data-pipeline-compat-warn': 'true', style: { marginTop: '4px', padding: '6px 8px' } },
                h('strong', null, t('pePreSaveWarnTitle')),
                h('div', null, compatWarnings.join('; ')),
              ),
          );
        })(),
      ),

      compat.mode === 'dag' && compat.lossy &&
        h(
          'div',
          { className: 'tsn-triage-card warn row between', 'data-pipeline-dag-lossy': 'true', 'data-flow-stages-warn': 'true' },
          h('span', { className: 'small' }, t('peLossyDagBanner').replace('{reasons}', formatCompatReasons(compat.reasons))),
          typeof renderRawDag === 'function' && button(t('peOpenRawDag'), openRawDag, { className: 'tsn-pill-btn', 'data-open-raw-dag': 'true', 'data-toggle-dag-editor': 'true' }),
        ),

      ...stages.map((stage, idx) => {
        const stageTitle = localizedStageTitle(stage, isRu);
        const stagePrompt = localizedStagePrompt(stage, isRu);
        const mappedPreviewRole = previewTeam ? resolveRoleForStage(stage.role, previewTeam) : '';
        const previewRoleObj = previewTeam
          ? (previewTeam.roles ?? []).find((r) => r.name === mappedPreviewRole) ??
            (previewTeam.coordinator?.name === mappedPreviewRole ? previewTeam.coordinator : null)
          : null;
        const writeTools = (previewRoleObj?.tools ?? []).filter((x) => ['write', 'edit', 'pwsh', 'bash'].includes(x));
        const capabilityBadge = stage.readOnly
          ? h('span', { className: 'badge' }, t('peBadgeReadOnly'))
          : previewRoleObj?.tools?.length
            ? writeTools.length > 0
              ? h('span', { className: 'badge badge-ok' }, writeTools.join(' / '))
              : h('span', { className: 'badge' }, t('pePreviewTeamReadOnly'))
            : h('span', { className: 'badge badge-ok' }, t('peWriteCapable'));
        const whenType = stage.when?.type ?? 'always';
        const activeStageId = expandedStageId ?? stages[0]?.id ?? '';
        const isExpanded = activeStageId === stage.id;
        const isCustomRole = Boolean(customRoleStages[stage.id]) || (Boolean(stage.role) && !roleSuggestions.includes(stage.role));
        const isFallbackRole = Boolean(previewTeam && mappedPreviewRole && !teamRoleNames.includes(stage.role));
        const roleSummary = stage.mode === 'parallel'
          ? (stage.roles ?? []).join(' + ')
          : `${stage.role}${mappedPreviewRole && mappedPreviewRole !== stage.role ? ` → ${mappedPreviewRole}` : ''}${isFallbackRole ? ` (${t('peFallbackRole')})` : ''}`;
        const prevStage = idx > 0 ? stages[idx - 1] : null;
        const prevTargetIdx = prevStage
          ? (prevStage.reworkToStageId ? stages.findIndex((s) => s.id === prevStage.reworkToStageId) : idx - 1)
          : -1;
        const resolvedTargetIdx = prevTargetIdx >= 0 ? prevTargetIdx : idx - 1;
        const targetStage = resolvedTargetIdx >= 0 ? stages[resolvedTargetIdx] : null;
        const toggleParallelRole = (roleName) => {
          const list = Array.isArray(stage.roles) ? stage.roles : [stage.role];
          const exists = list.includes(roleName);
          const next = exists ? list.filter((r) => r !== roleName) : [...list, roleName];
          if (next.length === 0) return;
          updateStage(idx, { roles: next, role: next[0] });
        };

        const stageCheckRaw = Object.hasOwn(checkCmdDrafts, stage.id) ? checkCmdDrafts[stage.id] : (stage.checkCommand ?? '');
        const hasStageCheck = Boolean(String(stageCheckRaw).trim());
        const selfReworkTargetIdx = stage.reworkToStageId ? stages.findIndex((s) => s.id === stage.reworkToStageId) : -1;
        const selfReworkTarget = (stage.gate !== 'none' || hasStageCheck) && selfReworkTargetIdx >= 0 ? stages[selfReworkTargetIdx] : null;
        const prevStageCheckRaw = prevStage
          ? (Object.hasOwn(checkCmdDrafts, prevStage.id) ? checkCmdDrafts[prevStage.id] : (prevStage.checkCommand ?? ''))
          : '';
        const prevHasCheck = Boolean(String(prevStageCheckRaw).trim());

        return h(
          React.Fragment,
          { key: `${stage.id}-${idx}` },
          idx > 0 &&
            h(
              'div',
              { className: 'tsn-stage-connector' },
              prevStage?.gate === 'none' && !prevHasCheck
                ? h(
                    React.Fragment,
                    null,
                    h('span', null, `↓ ${t('peTransitionImmediate')} ${idx}`),
                    h('span', { className: 'badge' }, t('peNoGateBadge')),
                  )
                : prevStage?.gate === 'none' && prevHasCheck
                  ? h(
                      React.Fragment,
                      null,
                      h('span', null, `↓ ${t('peAfterCheckGate')}`),
                      h(
                        'span',
                        { className: 'badge badge-info' },
                        `${t('peBadgeCheck')} (${t('peReworkLoopTo')} #${resolvedTargetIdx + 1} ${targetStage ? localizedStageTitle(targetStage, isRu) : ''})`,
                      ),
                    )
                  : h(
                      React.Fragment,
                      null,
                      h('span', null, `↓ ${prevStage?.gate === 'lead' ? t('peAfterLeadGate') : t('peAfterHumanGate')}`),
                      h(
                        'span',
                        { className: 'badge badge-warn' },
                        `${prevStage?.gate === 'lead' ? t('peBadgeGateLead') : t('peBadgeGateHuman')}${prevHasCheck ? ` + ${t('peBadgeCheck')}` : ''} (${t('peReworkLoopTo')} #${resolvedTargetIdx + 1} ${targetStage ? localizedStageTitle(targetStage, isRu) : ''})`,
                      ),
                    ),
            ),
          h(
            'section',
            { className: `card stack tsn-stage-card${isExpanded ? ' expanded' : ''}`, 'data-pipeline-stage': stage.id },
            h(
              'div',
              { className: 'tsn-stage-head row between' },
              h(
                'div',
                { className: 'row', style: { alignItems: 'center' } },
                h('span', { className: 'tsn-stage-num' }, String(idx + 1)),
                h('strong', null, stageTitle),
                roleSummary && h('span', { className: 'badge badge-info' }, roleSummary),
                capabilityBadge,
                hasStageCheck && h('span', { className: 'badge badge-info', title: String(stageCheckRaw).trim() }, t('peBadgeCheck')),
                stage.gate === 'lead' && h('span', { className: 'badge badge-warn' }, t('peBadgeGateLead')),
                stage.gate === 'human' && h('span', { className: 'badge badge-warn' }, t('peBadgeGateHuman')),
                whenType === 'on_rework' && h('span', { className: 'badge' }, t('peBadgeReworkOnly')),
                whenType === 'contains' && h('span', { className: 'badge', 'data-stage-badge-when': 'contains', title: String(stage.when?.value ?? '') }, stage.when?.value ? `${t('peBadgeContains')}: ${String(stage.when.value).slice(0, 24)}` : t('peBadgeContains')),
                whenType === 'not_contains' && h('span', { className: 'badge', 'data-stage-badge-when': 'not_contains', title: String(stage.when?.value ?? '') }, stage.when?.value ? `${t('peBadgeNotContains')}: ${String(stage.when.value).slice(0, 24)}` : t('peBadgeNotContains')),
                selfReworkTarget && h('span', { className: 'badge', 'data-stage-badge-rework-to': selfReworkTarget.id }, `${t('peReworkLoopTo')} #${selfReworkTargetIdx + 1} ${localizedStageTitle(selfReworkTarget, isRu)}`),
              ),
              h(
                'div',
                { className: 'row' },
                button(t('peMoveUp'), () => moveStage(idx, -1), { disabled: idx === 0, 'aria-label': `${t('peMoveUp')}: ${stageTitle}` }),
                button(t('peMoveDown'), () => moveStage(idx, 1), { disabled: idx === stages.length - 1, 'aria-label': `${t('peMoveDown')}: ${stageTitle}` }),
                button(t('peDuplicateStage'), () => duplicateStage(idx), { 'data-duplicate-stage': stage.id, 'aria-label': `${t('peDuplicateStage')}: ${stageTitle}` }),
                button(t('peRemoveStage'), () => void removeStage(idx), { disabled: stages.length <= 1, 'data-remove-stage': stage.id, 'aria-label': `${t('peRemoveStage')}: ${stageTitle}` }),
                button(isExpanded ? t('peCollapseStage') : t('peExpandStage'), () => setExpandedStageId(isExpanded ? '__none__' : stage.id)),
              ),
            ),
            !isExpanded &&
              stagePrompt &&
              h('p', { className: 'small muted', style: { margin: 0 } }, stagePrompt.length > 140 ? `${stagePrompt.slice(0, 140)}…` : stagePrompt),
            isExpanded &&
              h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'row' },
                  field(t('peStageTitle'), stageTitle, (value) => updateStage(idx, { title: value })),
                  choose(
                    t('peStageMode'),
                    stage.mode,
                    [
                      { value: 'single', label: t('peModeSingle') },
                      { value: 'parallel', label: t('peModeParallel') },
                    ],
                    (value) => { if (value) updateStage(idx, { mode: value }); },
                  ),
                ),
                stage.mode === 'single'
                  ? h(
                      'div',
                      { className: 'row' },
                      choose(
                        t('peStageRole'),
                        isCustomRole ? '__custom__' : stage.role,
                        [
                          ...roleSuggestions.map((r) => ({ value: r, label: r })),
                          { value: '__custom__', label: t('peCustomRoleOption') },
                        ],
                        (value) => {
                          if (value === '__custom__') {
                            setCustomRoleStages((prev) => ({ ...prev, [stage.id]: true }));
                            return;
                          }
                          if (value) {
                            setCustomRoleStages((prev) => ({ ...prev, [stage.id]: false }));
                            updateStage(idx, { role: value, roles: [value] });
                          }
                        },
                      ),
                      isCustomRole && field(t('peCustomRole'), stage.role, (value) => updateStage(idx, { role: value, roles: [value] })),
                      mappedPreviewRole &&
                        h('span', { className: 'small muted', style: { alignSelf: 'flex-end', paddingBottom: '6px' } }, `${t('peMappedTo')}: ${mappedPreviewRole}`),
                    )
                  : h(
                      'div',
                      { className: 'stack' },
                      h('span', { className: 'small muted' }, t('peParallelRoles')),
                      h(
                        'div',
                        { className: 'row' },
                        ...roleSuggestions.map((roleName) => {
                          const active = (stage.roles ?? []).includes(roleName);
                          return button(active ? `✓ ${roleName}` : roleName, () => toggleParallelRole(roleName), {
                            key: roleName,
                            className: active ? 'selected' : '',
                          });
                        }),
                      ),
                    ),
                area(t('peStagePrompt'), stagePrompt, (value) => updateStage(idx, { prompt: value }), { rows: 2 }),
                h(
                  'label',
                  { className: 'check' },
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(stage.readOnly),
                    onChange: (e) => updateStage(idx, { readOnly: Boolean(e.target.checked) }),
                  }),
                  t('peReadOnly'),
                ),
                h(
                  'div',
                  { className: 'tsn-grid-3' },
                  choose(
                    t('peGate'),
                    stage.gate ?? 'none',
                    [
                      { value: 'none', label: t('peGateNone') },
                      { value: 'lead', label: t('peGateLead') },
                      { value: 'human', label: t('peGateHuman') },
                    ],
                    (value) => { if (value) updateStage(idx, { gate: value }); },
                  ),
                  choose(
                    t('peWhen'),
                    whenType,
                    [
                      { value: 'always', label: t('peWhenAlways') },
                      { value: 'on_rework', label: t('peWhenRework') },
                      { value: 'contains', label: t('peWhenContains') },
                      { value: 'not_contains', label: t('peWhenNotContains') },
                    ],
                    (value) => { if (value) updateStage(idx, { when: { type: value, value: stage.when?.value ?? '' } }); },
                  ),
                  choose(
                    t('peCriteriaVis'),
                    stage.criteriaVisibility ?? 'inherit',
                    [
                      { value: 'inherit', label: t('peVisInherit') },
                      { value: 'all', label: t('peVisAll') },
                      { value: 'lead_only', label: t('peVisLead') },
                    ],
                    (value) => { if (value) updateStage(idx, { criteriaVisibility: value }); },
                  ),
                ),
                h(
                  'div',
                  { className: 'row', style: { alignItems: 'flex-end' } },
                  h(
                    'div',
                    { style: { flex: '2 1 260px' } },
                    field(
                      t('peCheckCommand'),
                      stageCheckRaw,
                      (value) => {
                        setCheckCmdDrafts((prev) => ({ ...prev, [stage.id]: value }));
                        setDirty(true);
                      },
                      {
                        placeholder: t('peCheckPlaceholder'),
                        spellCheck: false,
                        autoComplete: 'off',
                        'data-stage-check-command': stage.id,
                        style: { fontFamily: 'ui-monospace, Consolas, monospace' },
                        onBlur: () => {
                          if (!Object.hasOwn(checkCmdDrafts, stage.id)) return;
                          const trimmed = String(checkCmdDrafts[stage.id] ?? '').trim();
                          if (trimmed !== String(stage.checkCommand ?? '').trim()) {
                            if (updateStage(idx, { checkCommand: trimmed }) === false) return;
                          }
                          setCheckCmdDrafts((prev) => {
                            const next = { ...prev };
                            delete next[stage.id];
                            return next;
                          });
                        },
                      },
                    ),
                  ),
                  hasStageCheck &&
                    h(
                      'div',
                      { style: { flex: '0 0 150px' } },
                      field(
                        t('peCheckTimeout'),
                        timeoutDrafts[stage.id] ?? String(stage.checkTimeoutSeconds ?? 300),
                        (value) => {
                          const cleaned = String(value ?? '').replace(/[^\d]/g, '');
                          setTimeoutDrafts((prev) => ({ ...prev, [stage.id]: cleaned }));
                          setDirty(true);
                        },
                        {
                          type: 'text',
                          inputMode: 'numeric',
                          placeholder: '5–3600',
                          'data-stage-check-timeout': stage.id,
                          onBlur: () => {
                            const raw = timeoutDrafts[stage.id];
                            if (raw === undefined) return;
                            const num = Number.parseInt(raw, 10);
                            const clamped = Number.isFinite(num) && num > 0 ? Math.max(5, Math.min(3600, num)) : 300;
                            setTimeoutDrafts((prev) => {
                              const next = { ...prev };
                              delete next[stage.id];
                              return next;
                            });
                            updateStage(idx, { checkTimeoutSeconds: clamped });
                          },
                        },
                      ),
                    ),
                ),
                h('p', { className: 'small muted', style: { margin: '2px 0 4px' } }, hasStageCheck ? t('peCheckHelp') : t('peCheckHelpShort')),
                hasStageCheck && previewTeam && previewTeam.policy?.mode !== 'trusted-exec' &&
                  h('div', { className: 'tsn-triage-card warn small', 'data-check-policy-warn': stage.id }, t('peCheckTrustedWarn')),
                ((whenType === 'contains' || whenType === 'not_contains') || stage.gate !== 'none' || hasStageCheck) &&
                  h(
                    'div',
                    { className: 'row' },
                    (whenType === 'contains' || whenType === 'not_contains') &&
                      field(t('peWhenValue'), stage.when?.value ?? '', (value) => updateStage(idx, { when: { type: whenType, value } })),
                    (stage.gate !== 'none' || hasStageCheck) &&
                      choose(
                        t('peReworkTo'),
                        stage.reworkToStageId || '',
                        stages.slice(0, idx + 1).map((s, sIdx) => ({ value: s.id, label: `#${sIdx + 1} ${localizedStageTitle(s, isRu)}` })),
                        (value) => updateStage(idx, { reworkToStageId: value }),
                        `${t('peReworkSame')} (${stageTitle})`,
                      ),
                  ),
              ),
          ),
        );
      }),

      h('div', { className: 'row' },
        button(t('peAddStage'), addStage),
        undoStack.length > 0 && button(t('peUndoStageEdit'), undoLastStageEdit, { 'data-undo-stage-edit': 'true', className: 'tsn-pill-btn' })),

      h(
        'details',
        { className: 'card stack' },
        h('summary', null, `${t('peTechDetails')} (${workflow.nodes?.length ?? 0} / ${workflow.edges?.length ?? 0} ${t('peNodesEdges')})`),
        typeof renderRawDag === 'function' && h('div', { className: 'row' }, button(t('peOpenRawDag'), openRawDag, { 'data-open-raw-dag': 'true', 'data-toggle-dag-editor': 'true' })),
        typeof renderLifecycle === 'function' && renderLifecycle(),
      ),
    );
  };
}
