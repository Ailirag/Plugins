/**
 * Client half of the agent packages plugin: the Settings page that edits the
 * package library (name, prompt, tool set) and archives or restores entries.
 *
 * The library, its registration as Agent presets, and the tool catalogue live on
 * the Host; this module reads the catalogue over the same-origin route and posts
 * changes back.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-agent-packages',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Settings shell: one page per list entry. */
    const SLOT = 'settings.section';
    const ENTRY_ID = 'agent-packages';
    const ENTRY_ORDER = 25;
    const STYLE_ID = '@local/dsh-agent-packages/PackagesSection.css';
    const LOCALE_NS = 'agentPackages';

    const CATALOG_ROUTE = 'agent-packages/catalog';
    const SAVE_ROUTE = 'agent-packages/save';
    const ARCHIVE_ROUTE = 'agent-packages/archive';

    /** Tools a new package starts with. */
    const DEFAULT_TOOLS = ['files', 'search', 'todo', 'ask-user'];

    // #region transport

    /**
     * @param {string} route - route without the leading slash.
     * @param {unknown} [body] - JSON payload; omitted for GET.
     * @returns {Promise<{ok: boolean, value: any}>} outcome.
     */
    async function call(route, body) {
      if (typeof fetch !== 'function') return { ok: false, value: null };
      try {
        const response = await fetch(`/${route}`, body === undefined
          ? { headers: { accept: 'application/json' } }
          : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
        const value = await response.json().catch(() => null);
        return { ok: response.ok, value };
      } catch {
        return { ok: false, value: null };
      }
    }
    // #endregion

    // #region styles

    const CSS = [
      '.dshpkg_section{max-width:760px;display:flex;flex-direction:column;gap:12px;color:var(--dsw-alias-label-primary)}',
      '.dshpkg_heading{margin:0;font-size:18px;font-weight:600;line-height:26px}',
      '.dshpkg_intro{margin:0;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:13px;line-height:20px}',
      '.dshpkg_toolbar{display:flex;align-items:center;gap:8px}',
      '.dshpkg_list{display:flex;flex-direction:column;gap:10px}',
      '.dshpkg_row{border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-panel,12px);padding:12px;display:flex;flex-direction:column;gap:8px}',
      '.dshpkg_rowHead{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}',
      '.dshpkg_name{font-size:14px;font-weight:500;line-height:22px}',
      '.dshpkg_badge{border:.5px solid var(--dsw-alias-border-l1);border-radius:999px;padding:0 8px;font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}',
      '.dshpkg_meta{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:12px;line-height:18px;overflow-wrap:anywhere}',
      '.dshpkg_chips{display:flex;flex-wrap:wrap;gap:6px}',
      '.dshpkg_chip{border:.5px solid var(--dsw-alias-border-l1);border-radius:999px;padding:0 8px;font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dshpkg_actions{display:flex;align-items:center;gap:8px;margin-left:auto}',
      '.dshpkg_button{height:28px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}',
      '.dshpkg_button:disabled{opacity:.5;cursor:default}',
      '@media (hover:hover){.dshpkg_button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover))}}',
      '.dshpkg_primary{background:var(--dsw-alias-button-info-fill,var(--dsw-alias-brand-primary));color:#fff}',
      '.dshpkg_ghost{background:transparent;color:var(--dsw-alias-label-secondary)}',
      '.dshpkg_danger{background:transparent;color:var(--dsw-alias-state-error-primary)}',
      '.dshpkg_field{display:flex;flex-direction:column;gap:6px}',
      '.dshpkg_label{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.dshpkg_input,.dshpkg_textarea{box-sizing:border-box;width:100%;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;padding:6px 8px}',
      '.dshpkg_textarea{min-height:150px;resize:vertical}',
      '.dshpkg_input:focus-visible,.dshpkg_textarea:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px}',
      '.dshpkg_tools{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px 12px}',
      '.dshpkg_check{display:flex;align-items:center;gap:8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dshpkg_check input{margin:0}',
      '.dshpkg_warn{margin:0;color:var(--dsw-alias-state-warn-primary);font-size:12px;line-height:18px}',
      '.dshpkg_error{color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px}',
      '.dshpkg_editorActions{display:flex;align-items:center;gap:8px;justify-content:flex-end}',
    ].join('');

    /**
     * Add the page's stylesheet once per document.
     * @returns {() => void} disposer.
     */
    function insertStyles() {
      if (typeof document === 'undefined') return () => {};
      if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = '@local/dsh-agent-packages';
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => {
        tag.remove();
      };
    }
    // #endregion

    /**
     * One package's editor form.
     * @param {{draft: object, tools: readonly string[], t: Function, onCancel: Function, onSaved: Function}} props - editor inputs.
     * @returns {React.ReactElement} the form.
     */
    function PackageEditor({ draft, tools, t, onCancel, onSaved }) {
      const [name, setName] = React.useState(draft.name);
      const [description, setDescription] = React.useState(draft.description);
      const [prompt, setPrompt] = React.useState(draft.prompt);
      const [replaceSystemPrompt, setReplace] = React.useState(draft.replaceSystemPrompt);
      const [selected, setSelected] = React.useState(draft.tools);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const nameRef = React.useRef(null);

      React.useEffect(() => {
        nameRef.current?.focus();
      }, []);

      const toggle = (tool) => {
        setSelected((current) => (current.includes(tool)
          ? current.filter((entry) => entry !== tool)
          : [...current, tool]));
      };

      const submit = () => {
        if (busy) return;
        if (name.trim() === '') {
          setError(t('errorName'));
          return;
        }
        if (prompt.trim() === '') {
          setError(t('errorPrompt'));
          return;
        }
        setBusy(true);
        setError(null);
        call(SAVE_ROUTE, {
          ...(draft.id === undefined ? {} : { id: draft.id }),
          name,
          description,
          prompt,
          replaceSystemPrompt,
          tools: selected,
        }).then(({ ok, value }) => {
          setBusy(false);
          if (!ok) {
            setError(typeof value?.message === 'string' ? value.message : t('errorSave'));
            return;
          }
          onSaved();
        }, () => {
          setBusy(false);
          setError(t('errorSave'));
        });
      };

      return h(
        'div',
        { className: 'dshpkg_row' },
        h('div', { className: 'dshpkg_rowHead' },
          h('span', { className: 'dshpkg_name' }, draft.id === undefined ? t('newTitle') : t('editTitle'))),
        h('label', { className: 'dshpkg_field' },
          h('span', { className: 'dshpkg_label' }, t('nameLabel')),
          h('input', {
            ref: nameRef,
            className: 'dshpkg_input',
            value: name,
            placeholder: t('namePlaceholder'),
            spellCheck: false,
            onChange: (event) => setName(event.target.value),
          })),
        h('label', { className: 'dshpkg_field' },
          h('span', { className: 'dshpkg_label' }, t('descriptionLabel')),
          h('input', {
            className: 'dshpkg_input',
            value: description,
            placeholder: t('descriptionPlaceholder'),
            onChange: (event) => setDescription(event.target.value),
          })),
        h('label', { className: 'dshpkg_field' },
          h('span', { className: 'dshpkg_label' }, t('promptLabel')),
          h('textarea', {
            className: 'dshpkg_textarea',
            value: prompt,
            placeholder: t('promptPlaceholder'),
            onChange: (event) => setPrompt(event.target.value),
          })),
        h('div', { className: 'dshpkg_field' },
          h('span', { className: 'dshpkg_label' }, t('toolsLabel')),
          h('div', { className: 'dshpkg_tools' },
            tools.map((tool) => h('label', { key: tool, className: 'dshpkg_check' },
              h('input', {
                type: 'checkbox',
                checked: selected.includes(tool),
                onChange: () => toggle(tool),
              }),
              h('span', null, tool))))),
        h('label', { className: 'dshpkg_check' },
          h('input', {
            type: 'checkbox',
            checked: replaceSystemPrompt,
            onChange: (event) => setReplace(event.target.checked),
          }),
          h('span', null, t('replaceLabel'))),
        replaceSystemPrompt && h('p', { className: 'dshpkg_warn' }, t('replaceWarning')),
        selected.length === 0 && h('p', { className: 'dshpkg_warn' }, t('noToolsWarning')),
        error !== null && h('div', { className: 'dshpkg_error', role: 'alert' }, error),
        h('div', { className: 'dshpkg_editorActions' },
          h('button', { type: 'button', className: 'dshpkg_button dshpkg_ghost', disabled: busy, onClick: onCancel }, t('cancel')),
          h('button', { type: 'button', className: 'dshpkg_button dshpkg_primary', disabled: busy, onClick: submit }, t('save'))));
    }

    /**
     * The Settings page: the package library and its editor.
     * @param {{t: Function}} props - locale seat.
     * @returns {React.ReactElement} the page.
     */
    function PackagesSection({ t }) {
      const [catalog, setCatalog] = React.useState({ tools: [], packages: [] });
      const [draft, setDraft] = React.useState(null);
      const [error, setError] = React.useState(null);

      const load = React.useCallback(() => {
        call(CATALOG_ROUTE).then(({ ok, value }) => {
          if (!ok || value === null) {
            setError(t('errorLoad'));
            return;
          }
          setCatalog({
            tools: Array.isArray(value.tools) ? value.tools.filter((tool) => typeof tool === 'string') : [],
            packages: Array.isArray(value.packages) ? value.packages : [],
          });
        }, () => setError(t('errorLoad')));
      }, [t]);

      React.useEffect(() => {
        load();
      }, [load]);

      const edit = (pack) => {
        setDraft({
          id: pack.id,
          name: pack.name,
          description: pack.description ?? '',
          prompt: pack.prompt,
          replaceSystemPrompt: pack.replaceSystemPrompt === true,
          tools: pack.tools,
        });
      };

      const create = () => {
        setDraft({
          name: '',
          description: '',
          prompt: '',
          replaceSystemPrompt: false,
          tools: [...DEFAULT_TOOLS],
        });
      };

      const archive = (pack, archived) => {
        call(ARCHIVE_ROUTE, { id: pack.id, archived }).then(({ ok }) => {
          if (ok) load();
          else setError(t('errorArchive'));
        }, () => setError(t('errorArchive')));
      };

      const renderRow = (pack) => h(
        'div',
        { key: pack.id, className: 'dshpkg_row' },
        h('div', { className: 'dshpkg_rowHead' },
          h('span', { className: 'dshpkg_name' }, pack.name),
          pack.archived === true && h('span', { className: 'dshpkg_badge' }, t('archived')),
          h('span', { className: 'dshpkg_actions' },
            h('button', { type: 'button', className: 'dshpkg_button', onClick: () => edit(pack) }, t('edit')),
            h(
              'button',
              {
                type: 'button',
                className: pack.archived === true ? 'dshpkg_button' : 'dshpkg_button dshpkg_ghost',
                onClick: () => archive(pack, pack.archived !== true),
              },
              pack.archived === true ? t('restore') : t('archive'),
            ))),
        pack.description !== '' && h('span', { className: 'dshpkg_meta' }, pack.description),
        h('span', { className: 'dshpkg_meta' }, `${t('presetLabel')}: ${pack.presetId}`),
        h('div', { className: 'dshpkg_chips' },
          pack.tools.length === 0
            ? h('span', { className: 'dshpkg_chip' }, t('noTools'))
            : pack.tools.map((tool) => h('span', { key: tool, className: 'dshpkg_chip' }, tool))),
        pack.error !== null && h('div', { className: 'dshpkg_error' }, pack.error),
      );

      return h(
        'div',
        { className: 'dshpkg_section' },
        h('h2', { className: 'dshpkg_heading' }, t('title')),
        h('p', { className: 'dshpkg_intro' }, t('intro')),
        draft === null && h('div', { className: 'dshpkg_toolbar' },
          h('button', { type: 'button', className: 'dshpkg_button dshpkg_primary', onClick: create }, t('create'))),
        error !== null && h('div', { className: 'dshpkg_error', role: 'alert' }, error),
        draft !== null && h(PackageEditor, {
          key: draft.id ?? 'new',
          draft,
          tools: catalog.tools,
          t,
          onCancel: () => setDraft(null),
          onSaved: () => {
            setDraft(null);
            load();
          },
        }),
        draft === null && h('div', { className: 'dshpkg_list' },
          catalog.packages.length === 0
            ? h('p', { className: 'dshpkg_intro' }, t('empty'))
            : catalog.packages.map(renderRow)),
      );
    }

    const DICTIONARIES = {
      en: {
        nav: 'Agent packages',
        title: 'Agent packages',
        intro: 'A package is a named agent: a prompt plus a personal tool set. Choose one when you start a session — the preset picker and the preset roster list it.',
        create: 'New package',
        edit: 'Edit',
        archive: 'Archive',
        restore: 'Restore',
        cancel: 'Cancel',
        save: 'Save',
        archived: 'archived',
        presetLabel: 'preset',
        noTools: 'no tools',
        empty: 'No packages yet. Create one to get an agent with its own tools.',
        newTitle: 'New package',
        editTitle: 'Package',
        nameLabel: 'Name',
        namePlaceholder: 'For example: Text only',
        descriptionLabel: 'Description',
        descriptionPlaceholder: 'What this agent is for',
        promptLabel: 'Prompt',
        promptPlaceholder: 'You are a careful editing agent that works on text and files…',
        toolsLabel: 'Tools',
        replaceLabel: 'Replace the whole system prompt',
        replaceWarning: 'Replacing drops the harness guidance and tool instructions — prefer adding to the prompt.',
        noToolsWarning: 'Without tools the agent can only answer in text.',
        errorName: 'A name is required.',
        errorPrompt: 'The prompt must not be empty.',
        errorSave: 'Could not save the package.',
        errorLoad: 'Could not read the package library.',
        errorArchive: 'Could not change the package.',
      },
      ru: {
        nav: 'Пакеты агентов',
        title: 'Пакеты агентов',
        intro: 'Пакет — это именованный агент: промт плюс свой набор инструментов. Выбирается при создании сессии — он есть и в выборе пресета, и в списке пресетов.',
        create: 'Новый пакет',
        edit: 'Изменить',
        archive: 'В архив',
        restore: 'Вернуть',
        cancel: 'Отмена',
        save: 'Сохранить',
        archived: 'в архиве',
        presetLabel: 'пресет',
        noTools: 'без инструментов',
        empty: 'Пакетов пока нет. Создайте — получите агента со своим набором инструментов.',
        newTitle: 'Новый пакет',
        editTitle: 'Пакет',
        nameLabel: 'Название',
        namePlaceholder: 'Например: Только текст',
        descriptionLabel: 'Описание',
        descriptionPlaceholder: 'Для чего этот агент',
        promptLabel: 'Промт',
        promptPlaceholder: 'You are a careful editing agent that works on text and files…',
        toolsLabel: 'Инструменты',
        replaceLabel: 'Заменить системный промт целиком',
        replaceWarning: 'Замена убирает harness-guidance и инструкции по инструментам — лучше добавлять к промту.',
        noToolsWarning: 'Без инструментов агент сможет только отвечать текстом.',
        errorName: 'Нужно название.',
        errorPrompt: 'Промт не должен быть пустым.',
        errorSave: 'Не удалось сохранить пакет.',
        errorLoad: 'Не удалось прочитать библиотеку пакетов.',
        errorArchive: 'Не удалось изменить пакет.',
      },
      zh: {
        nav: '智能体包',
        title: '智能体包',
        intro: '包就是一个命名智能体：提示词加一套自己的工具。新建会话时选择它，预设选择器和预设列表里都会出现。',
        create: '新建包',
        edit: '编辑',
        archive: '归档',
        restore: '恢复',
        cancel: '取消',
        save: '保存',
        archived: '已归档',
        presetLabel: '预设',
        noTools: '无工具',
        empty: '还没有包。创建一个，就得到带自有工具的智能体。',
        newTitle: '新建包',
        editTitle: '包',
        nameLabel: '名称',
        namePlaceholder: '例如：仅文本',
        descriptionLabel: '描述',
        descriptionPlaceholder: '这个智能体的用途',
        promptLabel: '提示词',
        promptPlaceholder: '你是一个只处理文本和文件的谨慎编辑智能体……',
        toolsLabel: '工具',
        replaceLabel: '替换整个系统提示词',
        replaceWarning: '替换会去掉 harness 提示和工具说明，建议改为追加。',
        noToolsWarning: '没有工具时智能体只能回复文本。',
        errorName: '请填写名称。',
        errorPrompt: '提示词不能为空。',
        errorSave: '无法保存包。',
        errorLoad: '无法读取包列表。',
        errorArchive: '无法修改包。',
      },
    };

    /** Shipped languages without their own copy read English. */
    const LOCALES = ['en', 'ru', 'zh', 'ja', 'es', 'fr', 'de', 'pt'];

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dictionaries = {};
        for (const locale of LOCALES) dictionaries[locale] = DICTIONARIES[locale] ?? DICTIONARIES.en;
        ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'agent-packages: dictionaries');
        const t = ctx.locale.bind(LOCALE_NS);
        ctx.effect(() => insertStyles(), 'agent-packages: styles');
        ctx.slots.inject(SLOT, () => ctx.slots.register(
          {
            name: SLOT,
            id: ENTRY_ID,
            order: ENTRY_ORDER,
            label: () => t('nav'),
            locale: LOCALE_NS,
          },
          PackagesSection,
        ));
      },
    };
  },
});
