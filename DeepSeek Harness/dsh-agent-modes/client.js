/**
 * Client half of the session prompt modes: a compact selector in the composer
 * tool row plus an inline editor for the selected mode.
 *
 * The library, the selection and the prompt itself live on the Host; this module
 * reads the catalog over the same-origin route, posts changes, and renders the
 * editor as a dialog portaled to the document body.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-agent-modes',
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    const h = React.createElement;

    /** Compact controls at the left of the composer tool row. */
    const SLOT = 'conversation.input.left';
    const ENTRY_ID = 'agent-mode';
    const ENTRY_ORDER = -20;
    const STYLE_ID = '@local/dsh-agent-modes/AgentModeSelect.css';
    const LOCALE_NS = 'agentModes';

    const CATALOG_ROUTE = 'agent-modes/catalog';
    const SELECT_ROUTE = 'agent-modes/select';
    const SAVE_ROUTE = 'agent-modes/save';
    const DELETE_ROUTE = 'agent-modes/delete';

    // #region transport

    /**
     * Read the mode library and this Session's selection.
     * @param {string} sessionId - Session identity.
     * @returns {Promise<{modes: Array<{id: string, name: string, prompt: string}>, selectedId: string | null} | null>} catalog.
     */
    async function readCatalog(sessionId) {
      if (typeof fetch !== 'function') return null;
      try {
        const response = await fetch(`/${CATALOG_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, {
          headers: { accept: 'application/json' },
        });
        if (!response.ok) return null;
        const value = await response.json();
        const modes = Array.isArray(value?.modes)
          ? value.modes.filter((mode) => typeof mode?.id === 'string' && typeof mode?.name === 'string')
          : [];
        return { modes, selectedId: typeof value?.selectedId === 'string' ? value.selectedId : null };
      } catch {
        return null;
      }
    }

    /**
     * Post one JSON body and read the answer.
     * @param {string} route - route without leading slash.
     * @param {unknown} body - JSON payload.
     * @returns {Promise<{ok: boolean, value: any}>} outcome.
     */
    async function post(route, body) {
      if (typeof fetch !== 'function') return { ok: false, value: null };
      try {
        const response = await fetch(`/${route}`, {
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
      '.dshpam_root{flex:none;display:inline-flex;align-items:center;gap:2px;min-width:0;max-width:210px}',
      '.dshpam_select{max-width:170px;height:28px;border:none;border-radius:var(--dsw-radius-sm,6px);background-color:transparent;background-image:url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'12\' height=\'12\' viewBox=\'0 0 12 12\' fill=\'none\'%3E%3Cpath d=\'M3 4.5L6 7.5L9 4.5\' stroke=\'%2381858C\' stroke-width=\'1.5\' stroke-linecap=\'round\' stroke-linejoin=\'round\'/%3E%3C/svg%3E");background-position:right 4px center;background-repeat:no-repeat;background-size:12px 12px;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;font-weight:500;line-height:20px;padding:0 20px 0 8px;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;appearance:none}',
      '.dshpam_select:focus-visible,.dshpam_gear:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:2px}',
      '@media (hover:hover){.dshpam_select:hover:not(:disabled),.dshpam_gear:hover:not(:disabled){background-color:var(--dsw-alias-interactive-bg-hover)}}',
      '.dshpam_select:disabled,.dshpam_gear:disabled{opacity:.5;cursor:default}',
      '.dshpam_gear{flex:none;display:grid;place-items:center;width:24px;height:24px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));cursor:pointer}',
      '.dshpam_gear svg{width:14px;height:14px}',
      '.dshpam_backdrop{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(0,0,0,.35)}',
      '.dshpam_dialog{box-sizing:border-box;width:min(560px,calc(100vw - 32px));max-height:calc(100vh - 64px);display:flex;flex-direction:column;gap:12px;padding:16px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-panel,12px);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-panel,0 12px 32px rgba(0,0,0,.3));font-size:13px;line-height:20px}',
      '.dshpam_title{font-size:14px;font-weight:500;line-height:22px}',
      '.dshpam_hint{margin:0;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:12px;line-height:18px}',
      '.dshpam_field{display:flex;flex-direction:column;gap:6px;min-height:0}',
      '.dshpam_label{color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.dshpam_input,.dshpam_textarea{box-sizing:border-box;width:100%;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;padding:6px 8px}',
      '.dshpam_input:focus-visible,.dshpam_textarea:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px}',
      '.dshpam_textarea{min-height:160px;resize:vertical;font-family:inherit}',
      '.dshpam_error{color:var(--dsw-alias-state-error-primary);font-size:12px}',
      '.dshpam_actions{display:flex;align-items:center;gap:8px;justify-content:flex-end}',
      '.dshpam_action{height:30px;padding:0 12px;border:none;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}',
      '.dshpam_action:disabled{opacity:.5;cursor:default}',
      '@media (hover:hover){.dshpam_action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover))}}',
      '.dshpam_primary{background:var(--dsw-alias-button-info-fill,var(--dsw-alias-brand-primary));color:#fff}',
      '.dshpam_danger{margin-right:auto;background:transparent;color:var(--dsw-alias-state-error-primary)}',
    ].join('');

    /**
     * Add the control's stylesheet once per document.
     * @returns {() => void} disposer.
     */
    function insertStyles() {
      if (typeof document === 'undefined') return () => {};
      if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = '@local/dsh-agent-modes';
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => {
        tag.remove();
      };
    }
    // #endregion

    /** Gear glyph: the editor entry point. */
    function GearIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('circle', { cx: 8, cy: 8, r: 2.2, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('path', {
          d: 'M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.15 1.15M11.25 11.25l1.15 1.15M12.4 3.6l-1.15 1.15M4.75 11.25L3.6 12.4',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
        }),
      );
    }

    /**
     * The mode editor dialog: create, edit or delete one named prompt.
     * @param {{mode: object | null, t: Function, onClose: Function, onDone: Function}} props - editor inputs.
     * @returns {React.ReactElement} the portaled dialog.
     */
    function ModeEditor({ mode, t, onClose, onDone }) {
      const [name, setName] = React.useState(mode === null ? '' : mode.name);
      const [prompt, setPrompt] = React.useState(mode === null ? '' : (mode.prompt ?? ''));
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const nameRef = React.useRef(null);

      React.useEffect(() => {
        nameRef.current?.focus();
      }, []);

      React.useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
      }, [onClose]);

      const save = () => {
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
        post(SAVE_ROUTE, {
          name,
          prompt,
          ...(mode === null ? {} : { id: mode.id }),
        }).then(({ ok, value }) => {
          setBusy(false);
          if (!ok) {
            setError(typeof value?.message === 'string' ? value.message : t('errorSave'));
            return;
          }
          onDone(value?.mode ?? null);
        }, () => {
          setBusy(false);
          setError(t('errorSave'));
        });
      };

      const remove = () => {
        if (mode === null || busy) return;
        setBusy(true);
        setError(null);
        post(DELETE_ROUTE, { id: mode.id }).then(({ ok }) => {
          setBusy(false);
          if (!ok) {
            setError(t('errorSave'));
            return;
          }
          onDone(null);
        }, () => {
          setBusy(false);
          setError(t('errorSave'));
        });
      };

      return ReactDOM.createPortal(
        h(
          'div',
          {
            className: 'dshpam_backdrop',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget) onClose();
            },
          },
          h(
            'div',
            {
              className: 'dshpam_dialog',
              role: 'dialog',
              'aria-modal': true,
              'aria-label': mode === null ? t('createTitle') : t('editTitle'),
              onMouseDown: (event) => event.stopPropagation(),
            },
            h('div', { className: 'dshpam_title' }, mode === null ? t('createTitle') : t('editTitle')),
            h('p', { className: 'dshpam_hint' }, t('hint')),
            h(
              'label',
              { className: 'dshpam_field' },
              h('span', { className: 'dshpam_label' }, t('nameLabel')),
              h('input', {
                ref: nameRef,
                className: 'dshpam_input',
                value: name,
                spellCheck: false,
                placeholder: t('namePlaceholder'),
                onChange: (event) => setName(event.target.value),
              }),
            ),
            h(
              'label',
              { className: 'dshpam_field' },
              h('span', { className: 'dshpam_label' }, t('promptLabel')),
              h('textarea', {
                className: 'dshpam_textarea',
                value: prompt,
                placeholder: t('promptPlaceholder'),
                onChange: (event) => setPrompt(event.target.value),
              }),
            ),
            error !== null && h('div', { className: 'dshpam_error', role: 'alert' }, error),
            h(
              'div',
              { className: 'dshpam_actions' },
              mode !== null && h('button', {
                type: 'button',
                className: 'dshpam_action dshpam_danger',
                disabled: busy,
                onClick: remove,
              }, t('delete')),
              h('button', {
                type: 'button',
                className: 'dshpam_action',
                disabled: busy,
                onClick: onClose,
              }, t('cancel')),
              h('button', {
                type: 'button',
                className: 'dshpam_action dshpam_primary',
                disabled: busy,
                onClick: save,
              }, t('save')),
            ),
          ),
        ),
        document.body,
      );
    }

    /**
     * The composer mode selector and its editor entry point.
     * @param {{sessionId: string, t: Function}} props - slot props and the locale seat.
     * @returns {React.ReactElement} the control.
     */
    function AgentModeControl({ sessionId, t }) {
      const [catalog, setCatalog] = React.useState({ modes: [], selectedId: null });
      const [busy, setBusy] = React.useState(false);
      const [editing, setEditing] = React.useState(false);

      const load = React.useCallback(() => {
        if (sessionId === undefined) return;
        readCatalog(sessionId).then((value) => {
          if (value !== null) setCatalog(value);
        }, () => {});
      }, [sessionId]);

      React.useEffect(() => {
        setCatalog({ modes: [], selectedId: null });
        load();
      }, [load]);

      // The library can change while this control is mounted (an Agent saves a
      // mode); refresh whenever the page regains attention.
      React.useEffect(() => {
        const onVisible = () => {
          if (document.visibilityState === 'visible') load();
        };
        window.addEventListener('focus', load);
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          window.removeEventListener('focus', load);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [load]);

      const choose = React.useCallback((modeId) => {
        if (sessionId === undefined) return;
        const previous = catalog.selectedId;
        setCatalog((current) => ({ ...current, selectedId: modeId }));
        setBusy(true);
        post(SELECT_ROUTE, { sessionId, modeId }).then(({ ok }) => {
          setBusy(false);
          if (ok) return;
          setCatalog((current) => ({ ...current, selectedId: previous }));
        }, () => {
          setBusy(false);
          setCatalog((current) => ({ ...current, selectedId: previous }));
        });
      }, [catalog.selectedId, sessionId]);

      const selected = catalog.modes.find((mode) => mode.id === catalog.selectedId) ?? null;

      return h(
        'div',
        { className: 'dshpam_root' },
        h(
          'select',
          {
            className: 'dshpam_select',
            value: catalog.selectedId ?? '',
            disabled: busy,
            title: t('label'),
            'aria-label': t('label'),
            'data-agent-mode': true,
            onFocus: load,
            onChange: (event) => choose(event.target.value === '' ? null : event.target.value),
          },
          catalog.modes.length === 0
            ? h('option', { value: '' }, t('noModes'))
            : h('option', { value: '' }, t('none')),
          catalog.modes.map((mode) => h('option', { key: mode.id, value: mode.id }, mode.name)),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dshpam_gear',
            title: selected === null ? t('create') : t('edit'),
            'aria-label': selected === null ? t('create') : t('edit'),
            'data-agent-mode-edit': true,
            onClick: () => setEditing(true),
          },
          h(GearIcon, null),
        ),
        editing && h(ModeEditor, {
          // Remount for another target so the fields start from its values.
          key: selected === null ? 'new' : selected.id,
          mode: selected,
          t,
          onClose: () => setEditing(false),
          onDone: (saved) => {
            setEditing(false);
            load();
            if (saved !== null && typeof saved.id === 'string' && saved.id !== catalog.selectedId) {
              choose(saved.id);
            }
          },
        }),
      );
    }

    const DICTIONARIES = {
      en: {
        label: 'Prompt mode for this session',
        none: 'No mode',
        noModes: 'No modes yet',
        create: 'Create a prompt mode',
        edit: 'Edit this prompt mode',
        createTitle: 'New prompt mode',
        editTitle: 'Prompt mode',
        hint: 'The text is added to this session\'s system prompt. Switching takes effect from the next message.',
        nameLabel: 'Name',
        namePlaceholder: 'For example: Short answers',
        promptLabel: 'Instruction',
        promptPlaceholder: 'Respond briefly: no preamble, at most three sentences.',
        save: 'Save',
        cancel: 'Cancel',
        delete: 'Delete',
        errorName: 'A name is required.',
        errorPrompt: 'The instruction must not be empty.',
        errorSave: 'Could not save the mode.',
      },
      ru: {
        label: 'Режим промта этой сессии',
        none: 'Без режима',
        noModes: 'Режимов пока нет',
        create: 'Создать режим',
        edit: 'Настроить режим',
        createTitle: 'Новый режим промта',
        editTitle: 'Режим промта',
        hint: 'Текст добавляется к системному промту этой сессии. Переключение действует со следующего сообщения.',
        nameLabel: 'Название',
        namePlaceholder: 'Например: Короткие ответы',
        promptLabel: 'Инструкция',
        promptPlaceholder: 'Отвечай кратко: без вступлений, максимум три предложения.',
        save: 'Сохранить',
        cancel: 'Отмена',
        delete: 'Удалить',
        errorName: 'Нужно название.',
        errorPrompt: 'Инструкция не должна быть пустой.',
        errorSave: 'Не удалось сохранить режим.',
      },
      zh: {
        label: '本会话的提示词模式',
        none: '无模式',
        noModes: '还没有模式',
        create: '创建提示词模式',
        edit: '编辑提示词模式',
        createTitle: '新建提示词模式',
        editTitle: '提示词模式',
        hint: '文本会加到本会话的系统提示词中，切换从下一条消息开始生效。',
        nameLabel: '名称',
        namePlaceholder: '例如：简短回答',
        promptLabel: '指令',
        promptPlaceholder: '回答要简短：不要开头语，最多三句话。',
        save: '保存',
        cancel: '取消',
        delete: '删除',
        errorName: '请填写名称。',
        errorPrompt: '指令不能为空。',
        errorSave: '无法保存模式。',
      },
    };

    /** Shipped languages without their own copy read English. */
    const LOCALES = ['en', 'ru', 'zh', 'ja', 'es', 'fr', 'de', 'pt'];

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dictionaries = {};
        for (const locale of LOCALES) dictionaries[locale] = DICTIONARIES[locale] ?? DICTIONARIES.en;
        ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'agent-modes: dictionaries');
        ctx.effect(() => insertStyles(), 'agent-modes: styles');
        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            {
              name: SLOT,
              id: ENTRY_ID,
              order: ENTRY_ORDER,
              locale: LOCALE_NS,
            },
            AgentModeControl,
          ),
        );
      },
    };
  },
});
