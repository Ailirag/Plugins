window.__ModuleLoader__.load({
  id: '@local/dsh-team-studio',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'teamStudio';
    const dicts = {
      ru: {
        title: 'Команды', effort: 'Уровень рассуждения', auto: 'Подходящий уровень по возможностям модели', intro: 'Координатор, роли и прямые сообщения. Версия 0.1: безопасный анализ без записи файлов, shell и MCP. Автовосстановление и помощник по инструкциям — следующие этапы.',
        loading: 'Загрузка…', refresh: 'Обновить', fresh: 'Новая команда', name: 'Название команды', lead: 'Главный координатор', workers: 'Исполнители', add: 'Добавить роль', remove: 'Убрать', role: 'Имя роли (латиница)', model: 'Модель', prompt: 'Инструкция: цель, обязанности, вход, результат и критерии готовности', reads: 'Чтение файлов и поиск', noReads: 'Только сообщения и задачи', save: 'Сохранить черновик', publish: 'Опубликовать сохранённую версию', saved: 'Черновик сохранён', published: 'Версия опубликована', revision: 'Опубликованная версия для запуска', task: 'Задача команды', cwd: 'Рабочая папка (не песочница)', run: 'Запустить команду', runs: 'Запуски', stop: 'Остановить всю команду', status: 'Состояние', messages: 'Сообщения', tasks: 'Задачи', result: 'Результат', empty: 'Пока нет', steps: 'Лимит шагов всей команды', time: 'Лимит времени, секунд', budget: 'Лимит сообщений', choose: 'Выберите…', version: 'Версия черновика', error: 'Ошибка', dirty: 'Есть несохранённые изменения. Публикация доступна после сохранения.', safe: 'В этой версии права на запись не выдаются. Все роли ограничены разрешёнными инструментами; просмотр файлов не ограничен одной рабочей папкой.', inspect: 'Просмотреть', draft: 'Черновик', confirmNew: 'Отбросить несохранённые изменения?', final: 'Завершённые запуски не возобновляются автоматически.',
      },
      en: {
        title: 'Teams', effort: 'Reasoning effort', auto: 'Suitable model-supported level', intro: 'Coordinator, roles and direct messages. Version 0.1: read-only analysis without file writes, shell or MCP. Recovery and the instruction assistant are next.', loading: 'Loading…', refresh: 'Refresh', fresh: 'New team', name: 'Team name', lead: 'Coordinator', workers: 'Workers', add: 'Add role', remove: 'Remove', role: 'Role name (lowercase)', model: 'Model', prompt: 'Instructions: purpose, duties, input, output and acceptance criteria', reads: 'Read files and search', noReads: 'Messages and tasks only', save: 'Save draft', publish: 'Publish saved revision', saved: 'Draft saved', published: 'Revision published', revision: 'Published revision to run', task: 'Team task', cwd: 'Working directory (not a sandbox)', run: 'Start team', runs: 'Runs', stop: 'Stop entire team', status: 'Status', messages: 'Messages', tasks: 'Tasks', result: 'Result', empty: 'None yet', steps: 'Team-wide step limit', time: 'Time limit, seconds', budget: 'Message limit', choose: 'Choose…', version: 'Draft revision', error: 'Error', dirty: 'Unsaved changes. Save before publishing.', safe: 'This version grants no write access. All roles have tool allowlists; file reads are not confined to the working directory.', inspect: 'Inspect', draft: 'Draft', confirmNew: 'Discard unsaved changes?', final: 'Finished runs are not automatically resumed.',
      },
    };
    const CSS = `
      .dstudio{height:100%;box-sizing:border-box;overflow:auto;padding:24px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:1.5}
      .dstudio *{box-sizing:border-box}.dstudio h1{font-size:24px;margin:0}.dstudio h2{font-size:17px;margin:0 0 12px}.dstudio h3{font-size:14px;margin:0 0 8px}
      .dstudio .ds-wrap{max-width:1100px;margin:auto}.dstudio .ds-intro{color:var(--dsw-alias-label-secondary);margin:8px 0 20px}.dstudio .ds-toolbar{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
      .dstudio .ds-grid{display:grid;grid-template-columns:minmax(230px,1fr) minmax(300px,2fr);gap:18px}.dstudio .ds-card{padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);margin:0 0 14px}
      .dstudio label{display:flex;flex-direction:column;gap:5px;margin:10px 0;color:var(--dsw-alias-label-secondary);font-size:13px}.dstudio input,.dstudio select,.dstudio textarea{font:inherit;width:100%;padding:8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
      .dstudio textarea{min-height:130px;resize:vertical}.dstudio button{font:inherit;padding:7px 12px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
      .dstudio button:disabled{opacity:.45;cursor:default}.dstudio button.ds-primary{border-color:var(--dsw-alias-brand-primary)}.dstudio button.ds-danger{color:var(--dsw-alias-state-error-primary)}
      .dstudio input:focus-visible,.dstudio select:focus-visible,.dstudio textarea:focus-visible,.dstudio button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .dstudio .ds-small{font-size:12px;color:var(--dsw-alias-label-secondary)}.dstudio .ds-error{color:var(--dsw-alias-state-error-primary);white-space:pre-wrap}.dstudio .ds-ok{color:var(--dsw-alias-state-success-primary)}
      .dstudio .ds-check{flex-direction:row;align-items:center}.dstudio .ds-check input{width:auto}.dstudio pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;font-size:12px}.dstudio .ds-message{padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
      .dstudio .ds-run{width:100%;text-align:left;margin:4px 0;overflow-wrap:anywhere}.dstudio .ds-limits{display:flex;gap:12px;flex-wrap:wrap}.dstudio .ds-limits label{flex:1;min-width:120px}
      @media(max-width:800px){.dstudio{padding:16px}.dstudio .ds-grid{grid-template-columns:1fr}}
    `;
    function Icon({ size = 20 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
        h('circle', { cx: 12, cy: 5, r: 2.5 }), h('circle', { cx: 5, cy: 18, r: 2.5 }), h('circle', { cx: 19, cy: 18, r: 2.5 }), h('path', { d: 'M10.8 7.3 6.2 15.7M13.2 7.3l4.6 8.4M7.5 18h9' }));
    }
    return { inject: ['slots', 'locale'], apply(ctx) {
      for (const [language, dict] of Object.entries(dicts)) {
        ctx.effect(() => ctx.locale.register(NS, language, dict));
      }
      const t = ctx.locale.bind(NS);
      async function call(action, input = {}) {
        const response = await fetch('/team-studio/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input }) });
        const body = await response.json();
        if (!response.ok || !body.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
        return body.value;
      }
      function Panel() {
        React.useSyncExternalStore(fn => ctx.locale.subscribe(fn), () => ctx.locale.getLocale());
        const [catalog, setCatalog] = React.useState(null);
        const [team, setTeam] = React.useState(null);
        const [draft, setDraft] = React.useState(null);
        const [dirty, setDirty] = React.useState(false);
        const [busy, setBusy] = React.useState(false);
        const [notice, setNotice] = React.useState('');
        const [error, setError] = React.useState('');
        const [revisionId, setRevisionId] = React.useState('');
        const [cwd, setCwd] = React.useState('');
        const [task, setTask] = React.useState('');
        const [run, setRun] = React.useState(null);
        const mounted = React.useRef(true);
        function blank(data) {
          const available = data.models.flatMap(p => p.models.map(m => ({ provider: p.id, model: m.id })));
          const route = available[0] ?? { provider: '', model: '' };
          const worker = available.find(m => m.provider !== route.provider || m.model !== route.model) ?? route;
          return { name: '', coordinator: { name: 'lead', ...route, prompt: 'Декомпозируй задачу, назначь роли, проверь результаты. Заверши запуск явным проверенным результатом.', tools: [] }, roles: [
            { name: 'analyst', ...worker, prompt: 'Проанализируй задачу. Дай обоснованный ответ, явно укажи неизвестное и риски. Уточняй детали у reviewer.', tools: [] },
            { name: 'reviewer', ...worker, prompt: 'Независимо проверь выводы analyst. Сообщи координатору найденные ошибки и проверенные факты.', tools: [] },
          ], limits: { maxSteps: 24, timeoutSeconds: 180, maxMessages: 24 } };
        }
        async function load() { const data = await call('catalog'); if (!mounted.current) return data; setCatalog(data); return data; }
        React.useEffect(() => { mounted.current = true; load().then(data => { if (mounted.current) setTeam(blank(data)); }).catch(e => setError(e.message)); return () => { mounted.current = false; }; }, []);
        async function work(fn) { if (busy) return; setBusy(true); setError(''); setNotice(''); try { await fn(); } catch (e) { setError(e.message); } finally { if (mounted.current) setBusy(false); } }
        function change(next) { setTeam(next); setDirty(true); }
        function field(label, value, onChange, type = 'text') { return h('label', null, label, h('input', { type, value, onChange: e => onChange(type === 'number' ? Number(e.target.value) : e.target.value) })); }
        function memberEditor(member, index) {
          const update = patch => change(index === -1 ? { ...team, coordinator: { ...member, ...patch } } : { ...team, roles: team.roles.map((role, i) => i === index ? { ...role, ...patch } : role) });
          const reasoning = catalog.models.find(p => p.id === member.provider)?.models.find(m => m.id === member.model)?.reasoning;
          const options = (catalog?.models ?? []).flatMap(p => p.models.map(m => h('option', { key: `${p.id}/${m.id}`, value: JSON.stringify([p.id, m.id]) }, `${p.name}: ${m.name ?? m.id}`)));
          return h('section', { className: 'ds-card', key: index }, h('h3', null, index === -1 ? t('lead') : member.name || t('role')),
            index !== -1 && field(t('role'), member.name, name => update({ name })),
            h('label', null, t('model'), h('select', { value: JSON.stringify([member.provider, member.model]), onChange: e => { const [provider, model] = JSON.parse(e.target.value); update({ provider, model, reasoningEffort: undefined }); } }, h('option', { value: '["",""]' }, t('choose')), ...options)),
            reasoning?.efforts?.length > 0 && h('label', null, t('effort'), h('select', { value: member.reasoningEffort ?? '', onChange: e => update({ reasoningEffort: e.target.value || undefined }) }, h('option', { value: '' }, t('auto')), ...reasoning.efforts.map(e => h('option', { key: e.id, value: e.id }, e.name ?? e.id)))),
            h('label', null, t('prompt'), h('textarea', { value: member.prompt, onChange: e => update({ prompt: e.target.value }) })),
            h('label', { className: 'ds-check' }, h('input', { type: 'checkbox', checked: member.tools.length > 0, onChange: e => update({ tools: e.target.checked ? ['read', 'glob', 'grep'] : [] }) }), t('reads')),
            index !== -1 && h('button', { type: 'button', disabled: busy || team.roles.length <= 1, onClick: () => change({ ...team, roles: team.roles.filter((_, i) => i !== index) }) }, t('remove')));
        }
        if (!catalog || !team) return h('div', { className: 'dstudio' }, h('style', null, CSS), h('h1', null, t('title')), error ? h('p', { role: 'alert', className: 'ds-error' }, error) : t('loading'), h('button', { onClick: () => work(async () => { const data = await load(); setTeam(blank(data)); }) }, t('refresh')));
        const revisions = catalog.revisions.filter(rev => rev.draftId === draft?.id);
        return h('div', { className: 'dstudio' }, h('style', null, CSS), h('div', { className: 'ds-wrap' },
          h('h1', null, t('title')), h('p', { className: 'ds-intro' }, t('intro')),
          error && h('p', { className: 'ds-error', role: 'alert' }, error), notice && h('p', { className: 'ds-ok', role: 'status' }, notice),
          h('div', { className: 'ds-grid' },
            h('aside', null, h('section', { className: 'ds-card' }, h('h2', null, t('draft')),
              h('button', { disabled: busy, onClick: () => { if (dirty && !window.confirm(t('confirmNew'))) return; setDraft(null); setTeam(blank(catalog)); setDirty(false); setRevisionId(''); } }, t('fresh')),
              ...catalog.drafts.map(item => h('button', { className: 'ds-run', key: item.id, disabled: busy, onClick: () => { if (dirty && !window.confirm(t('confirmNew'))) return; setDraft(item); setTeam(JSON.parse(JSON.stringify(item.team))); setDirty(false); setRevisionId(catalog.revisions.filter(r => r.draftId === item.id).at(-1)?.id ?? ''); } }, `${item.team.name} · v${item.revision}`))),
              h('section', { className: 'ds-card' }, h('h2', null, t('runs')), h('button', { disabled: busy, onClick: () => work(load) }, t('refresh')), h('p', { className: 'ds-small' }, t('final')),
                ...catalog.runs.map(item => h('button', { className: 'ds-run', key: item.id, disabled: busy, onClick: () => work(async () => setRun(await call('status', { id: item.id }))) }, `${item.task.slice(0, 65)} · ${item.state}`)))),
            h('div', null,
              h('section', { className: 'ds-card' }, field(t('name'), team.name, name => change({ ...team, name })), h('p', { className: 'ds-small' }, `${t('version')}: ${draft?.revision ?? 0}`), h('p', { className: 'ds-small' }, t('safe'))),
              memberEditor(team.coordinator, -1), h('h2', null, t('workers')), ...team.roles.map(memberEditor),
              h('button', { disabled: busy || team.roles.length >= 4, onClick: () => change({ ...team, roles: [...team.roles, { ...team.roles[0], name: `worker-${team.roles.length + 1}` }] }) }, t('add')),
              h('div', { className: 'ds-limits' }, ...[['maxSteps', 'steps'], ['timeoutSeconds', 'time'], ['maxMessages', 'budget']].map(([key, label]) => h(React.Fragment, { key }, field(t(label), team.limits[key], value => change({ ...team, limits: { ...team.limits, [key]: value } }), 'number')))),
              dirty && h('p', { className: 'ds-small' }, t('dirty')),
              h('div', { className: 'ds-toolbar' }, h('button', { disabled: busy, className: 'ds-primary', onClick: () => work(async () => { const saved = await call('save_draft', { ...(draft ? { id: draft.id } : {}), expectedRevision: draft?.revision ?? 0, team }); setDraft(saved); setTeam(saved.team); setDirty(false); await load(); setNotice(t('saved')); }) }, t('save')),
                h('button', { disabled: busy || dirty || !draft, onClick: () => work(async () => { const published = await call('publish', { id: draft.id, expectedRevision: draft.revision }); setRevisionId(published.id); await load(); setNotice(t('published')); }) }, t('publish'))),
              h('section', { className: 'ds-card' }, h('label', null, t('revision'), h('select', { value: revisionId, onChange: e => setRevisionId(e.target.value) }, h('option', { value: '' }, t('choose')), ...revisions.map(rev => h('option', { key: rev.id, value: rev.id }, `${rev.team.name} · v${rev.revision}`)))),
                field(t('cwd'), cwd, setCwd), h('label', null, t('task'), h('textarea', { value: task, onChange: e => setTask(e.target.value) })),
                h('button', { className: 'ds-primary', disabled: busy || !revisionId || !cwd.trim() || !task.trim(), onClick: () => work(async () => { setRun(await call('start', { revisionId, cwd, task })); await load(); }) }, t('run'))),
              run && h('section', { className: 'ds-card' }, h('h2', null, `${t('status')}: ${run.state}`), h('p', { className: 'ds-small' }, run.id),
                h('div', { className: 'ds-toolbar' }, h('button', { disabled: busy, onClick: () => work(async () => setRun(await call('status', { id: run.id }))) }, t('refresh')), h('button', { className: 'ds-danger', disabled: busy || !['starting', 'running', 'finishing', 'stopping'].includes(run.state), onClick: () => work(async () => { setRun(await call('stop', { id: run.id })); await load(); }) }, t('stop'))),
                ...run.members.map(member => h('div', { className: 'ds-message', key: member.id }, h('strong', null, `${member.name} · ${member.status}`), h('div', { className: 'ds-small' }, `${member.effectiveModel?.provider ?? member.configuredModel?.provider ?? ''} / ${member.effectiveModel?.model ?? member.configuredModel?.model ?? ''}`), member.trace?.error && h('pre', { className: 'ds-error' }, member.trace.error))),
                h('h3', null, t('tasks')), ...run.tasks.map(item => h('div', { key: item.id }, `${item.id} · ${item.subject} · ${item.status} · v${item.revision}`)),
                h('h3', null, t('messages')), ...run.messages.map((message, i) => h('div', { key: i, className: 'ds-message' }, h('strong', null, `${message.from} → ${message.target} · ${message.kind} · ${message.status}`), h('pre', null, message.content))),
                run.result && h(React.Fragment, null, h('h3', null, t('result')), h('pre', null, run.result)), run.error && h('p', { role: 'alert', className: 'ds-error' }, run.error)),
            ),
          ),
        ));
      }
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'team-studio' }, Panel));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'team-studio', order: 30, label: () => t('title') }, Icon));
    } };
  },
});
