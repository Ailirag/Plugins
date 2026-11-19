import {
  BUILTIN_PIPELINES,
  compileStagesToWorkflow,
  extractStagesFromWorkflow,
  resolveRoleForStage,
} from './pipeline-recipes.js';

export const pipelineEditorText = {
  ru: {
    peTitle: 'Сценарий этапов',
    peSubtitle: 'Выберите готовый шаблон или настройте последовательность этапов. Узловой граф (DAG) собирается автоматически.',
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
    peVisLead: 'Скрыть — только тимлиду',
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
    pePublishedBadge: 'Опубликован',
    peUnpublishedBadge: 'Черновик · не опубликован',
    peCustomRoleOption: 'Своя роль вручную…',
    peOverwriteConfirm: 'Заменить текущие несохранённые этапы выбранным шаблоном?',
    peExpandStage: 'Настроить ▾',
    peCollapseStage: 'Свернуть ▴',
    peAdvanced: 'Условия и контроль этапа',
    peNodesEdges: 'узлов / связей',
    peBadgeReadOnly: 'только чтение',
    peBadgeGateLead: 'контроль лида',
    peBadgeGateHuman: 'согласование',
    peBadgeReworkOnly: 'при доработке',
    peTransitionImmediate: 'Переход сразу после этапа',
    peNoGateBadge: 'Без ворот',
    peAfterLeadGate: 'После проверки тимлидом',
    peAfterHumanGate: 'После согласования человеком',
    peReworkLoopTo: '↺ возврат к',
    peWriteCapable: 'запись разрешена',
  },
  en: {
    peTitle: 'Stage scenario',
    peSubtitle: 'Pick a ready template or customize the ordered stage list. The workflow DAG compiles automatically.',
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
    peVisLead: 'Hidden (lead only)',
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
    pePublishedBadge: 'Published',
    peUnpublishedBadge: 'Draft · unpublished',
    peCustomRoleOption: 'Custom role…',
    peOverwriteConfirm: 'Replace unsaved stage edits with this preset?',
    peExpandStage: 'Configure ▾',
    peCollapseStage: 'Collapse ▴',
    peAdvanced: 'Conditions & gate',
    peNodesEdges: 'nodes / edges',
    peBadgeReadOnly: 'read-only',
    peBadgeGateLead: 'lead gate',
    peBadgeGateHuman: 'approval',
    peBadgeReworkOnly: 'on rework',
    peTransitionImmediate: 'Immediate transition',
    peNoGateBadge: 'No gate',
    peAfterLeadGate: 'After lead gate',
    peAfterHumanGate: 'After human approval',
    peReworkLoopTo: '↺ rework to',
    peWriteCapable: 'write enabled',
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
    const workflow = record?.workflow ?? compileStagesToWorkflow({ name: 'Новый конвейер' }, BUILTIN_PIPELINES[0].stages);
    const stages = extractStagesFromWorkflow(workflow);
    const publishedList = (data?.workflowRevisions ?? [])
      .filter((rev) => rev.draftId === record?.id)
      .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0));
    const latestPub = publishedList[0] ?? null;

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
      const compiled = compileStagesToWorkflow({ name: nextName, description: nextDesc }, nextStages);
      setRecord({ ...record, workflow: compiled });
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
      commitStages(workflow.name, workflow.description ?? '', next);
    };

    const moveStage = (idx, delta) => {
      const target = idx + delta;
      if (target < 0 || target >= stages.length) return;
      const copy = [...stages];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      commitStages(workflow.name, workflow.description ?? '', copy);
    };

    const removeStage = (idx) => {
      if (stages.length <= 1) return;
      commitStages(workflow.name, workflow.description ?? '', stages.filter((_, i) => i !== idx));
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
          title: `Этап ${nextIndex}`,
          mode: 'single',
          role: defaultRole,
          roles: [defaultRole],
          readOnly: false,
          criteriaVisibility: 'inherit',
          prompt: 'Выполни свою часть задачи и зафиксируй результат.',
          when: { type: 'always' },
          gate: 'none',
          reworkToStageId: '',
        },
      ];
      commitStages(workflow.name, workflow.description ?? '', next);
      setExpandedStageId(newId);
    };

    const saveDraft = () =>
      work(async () => {
        const saved = await call('save_workflow', {
          ...(record.id ? { id: record.id } : {}),
          expectedRevision: record.revision ?? 0,
          workflow,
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
        let current = record;
        if (dirty || !current?.id) {
          current = await call('save_workflow', {
            ...(current?.id ? { id: current.id } : {}),
            expectedRevision: current?.revision ?? 0,
            workflow,
          });
          setRecord(current);
          setDirty(false);
        }
        await call('publish_workflow', { id: current.id, expectedRevision: current.revision });
        await reload();
      });

    if (rawMode && typeof renderRawDag === 'function') {
      return h(
        'div',
        { className: 'stack' },
        h(
          'div',
          { className: 'row between' },
          h('strong', null, t('peTitle')),
          button(t('peBackToStages'), () => setRawMode(false)),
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
                { className: `badge${latestPub && !dirty ? ' badge-ok' : ''}` },
                latestPub && !dirty ? `${t('pePublishedBadge')} · v${latestPub.revision}` : t('peUnpublishedBadge'),
              ),
            ),
            h('p', { className: 'small muted', style: { margin: '4px 0 0' } }, t('peSubtitle')),
          ),
          h(
            'div',
            { className: 'row' },
            button(t('save'), saveDraft, { disabled: busy }),
            button(t('peSaveAndPublish'), saveAndPublishFlow, { disabled: busy, className: 'primary' }),
            button(t('publish'), publishFlow, { disabled: busy || dirty || !record.id }),
          ),
        ),
        h(
          'div',
          { className: 'row' },
          field(t('name'), workflow.name ?? '', (value) => commitStages(value, workflow.description ?? '', stages)),
          choose(
            t('pePreviewTeam'),
            selectedPreview?.key ?? '',
            teamChoices.map((c) => ({ value: c.key, label: c.label })),
            setPreviewKey,
            t('pePreviewNone'),
          ),
        ),
        area(t('description') ?? 'Описание', workflow.description ?? '', (value) => commitStages(workflow.name, value, stages), { rows: 1, className: 'tsn-compact-ta' }),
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
              return h(
                'button',
                {
                  type: 'button',
                  key: preset.id,
                  className: `tsn-preset-card${isPresetActive ? ' active' : ''}`,
                  title: preset.description,
                  onClick: () => {
                    if (dirty && globalThis.window?.confirm && !globalThis.window.confirm(t('peOverwriteConfirm'))) return;
                    commitStages(workflow.name?.trim() ? workflow.name : preset.name, preset.description, preset.stages);
                    setExpandedStageId(null);
                  },
                },
                h('strong', null, preset.name),
                h('span', { className: 'small muted' }, preset.stages.map((s) => s.title).join(' → ')),
              );
            }),
          ),
        ),
      ),

      ...stages.map((stage, idx) => {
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
              : h('span', { className: 'badge' }, t('peBadgeReadOnly'))
            : h('span', { className: 'badge badge-ok' }, t('peWriteCapable'));
        const whenType = stage.when?.type ?? 'always';
        const activeStageId = expandedStageId ?? stages[0]?.id ?? '';
        const isExpanded = activeStageId === stage.id;
        const isCustomRole = Boolean(customRoleStages[stage.id]) || (Boolean(stage.role) && !roleSuggestions.includes(stage.role));
        const roleSummary = stage.mode === 'parallel'
          ? (stage.roles ?? []).join(' + ')
          : `${stage.role}${mappedPreviewRole && mappedPreviewRole !== stage.role ? ` → ${mappedPreviewRole}` : ''}`;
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

        return h(
          React.Fragment,
          { key: `${stage.id}-${idx}` },
          idx > 0 &&
            h(
              'div',
              { className: 'tsn-stage-connector' },
              prevStage?.gate === 'none'
                ? h(
                    React.Fragment,
                    null,
                    h('span', null, `↓ ${t('peTransitionImmediate')} ${idx}`),
                    h('span', { className: 'badge' }, t('peNoGateBadge')),
                  )
                : h(
                    React.Fragment,
                    null,
                    h('span', null, `↓ ${prevStage?.gate === 'lead' ? t('peAfterLeadGate') : t('peAfterHumanGate')}`),
                    h(
                      'span',
                      { className: 'badge badge-warn' },
                      `${prevStage?.gate === 'lead' ? t('peBadgeGateLead') : t('peBadgeGateHuman')} (${t('peReworkLoopTo')} #${resolvedTargetIdx + 1} ${targetStage?.title ?? ''})`,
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
                h('strong', null, stage.title),
                roleSummary && h('span', { className: 'badge badge-info' }, roleSummary),
                capabilityBadge,
                stage.gate === 'lead' && h('span', { className: 'badge badge-warn' }, t('peBadgeGateLead')),
                stage.gate === 'human' && h('span', { className: 'badge badge-warn' }, t('peBadgeGateHuman')),
                whenType === 'on_rework' && h('span', { className: 'badge' }, t('peBadgeReworkOnly')),
              ),
              h(
                'div',
                { className: 'row' },
                button(t('peMoveUp'), () => moveStage(idx, -1), { disabled: idx === 0 }),
                button(t('peMoveDown'), () => moveStage(idx, 1), { disabled: idx === stages.length - 1 }),
                button(t('peRemoveStage'), () => removeStage(idx), { disabled: stages.length <= 1 }),
                button(isExpanded ? t('peCollapseStage') : t('peExpandStage'), () => setExpandedStageId(isExpanded ? '__none__' : stage.id)),
              ),
            ),
            !isExpanded &&
              stage.prompt &&
              h('p', { className: 'small muted', style: { margin: 0 } }, stage.prompt.length > 140 ? `${stage.prompt.slice(0, 140)}…` : stage.prompt),
            isExpanded &&
              h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'row' },
                  field(t('peStageTitle'), stage.title, (value) => updateStage(idx, { title: value })),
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
                area(t('peStagePrompt'), stage.prompt ?? '', (value) => updateStage(idx, { prompt: value }), { rows: 2 }),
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
                ((whenType === 'contains' || whenType === 'not_contains') || stage.gate !== 'none') &&
                  h(
                    'div',
                    { className: 'row' },
                    (whenType === 'contains' || whenType === 'not_contains') &&
                      field(t('peWhenValue'), stage.when?.value ?? '', (value) => updateStage(idx, { when: { type: whenType, value } })),
                    stage.gate !== 'none' &&
                      choose(
                        t('peReworkTo'),
                        stage.reworkToStageId || '',
                        stages.slice(0, idx + 1).map((s, sIdx) => ({ value: s.id, label: `#${sIdx + 1} ${s.title}` })),
                        (value) => updateStage(idx, { reworkToStageId: value }),
                        `${t('peReworkSame')} (${stage.title})`,
                      ),
                  ),
              ),
          ),
        );
      }),

      h('div', { className: 'row' }, button(t('peAddStage'), addStage)),

      h(
        'details',
        { className: 'card stack' },
        h('summary', null, `${t('peTechDetails')} (${workflow.nodes?.length ?? 0} / ${workflow.edges?.length ?? 0} ${t('peNodesEdges')})`),
        typeof renderRawDag === 'function' && h('div', { className: 'row' }, button(t('peOpenRawDag'), () => setRawMode(true))),
        typeof renderLifecycle === 'function' && renderLifecycle(),
      ),
    );
  };
}
