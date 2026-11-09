/**
 * Skill crafter, Client half: a wand button under the composer that asks the
 * Host to propose skills for this session, shows them in a waiting dialog, and
 * writes the ones the user accepts.
 *
 * Nothing is written to disk until the user picks a proposal in the dialog.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-skill-crafter',
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    const h = React.createElement;

    /** Ambient entries below the composer card. */
    const SLOT = 'conversation.composer.dock';
    const ENTRY_ID = 'skill-crafter';
    const ENTRY_ORDER = 10;
    const STYLE_ID = '@local/dsh-skill-crafter/CraftBar.css';
    const LOCALE_NS = 'skillCrafter';

    const ROUTE = 'skill-crafter/distill';
    const WRITE_ROUTE = 'skill-crafter/write';

    // #region transport

    /**
     * Ask the Host for skill proposals for this session.
     * @param {string} sessionId - Session identity.
     * @returns {Promise<{ok: boolean, value: object | null}>} outcome.
     */
    async function propose(sessionId) {
      if (typeof fetch !== 'function') return { ok: false, value: null };
      try {
        const response = await fetch(`/${ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
        const value = await response.json().catch(() => null);
        return { ok: response.ok, value };
      } catch {
        return { ok: false, value: null };
      }
    }

    /**
     * Write one accepted proposal.
     * @param {object} proposal - the proposal to store.
     * @returns {Promise<{ok: boolean, value: object | null}>} outcome.
     */
    async function writeSkill(proposal) {
      if (typeof fetch !== 'function') return { ok: false, value: null };
      try {
        const response = await fetch(`/${WRITE_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(proposal),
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
      '.dshsc_bar{display:flex;align-items:center;gap:10px;max-width:100%;padding:1px 8px}',
      '.dshsc_button{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:0 0;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font:inherit;font-size:12px;line-height:20px;cursor:pointer;white-space:nowrap}',
      '.dshsc_button svg{flex:none;width:13px;height:13px}',
      '.dshsc_button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:2px}',
      '@media (hover:hover){.dshsc_button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
      '.dshsc_button:disabled{opacity:.6;cursor:default}',
      '.dshsc_backdrop{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(0,0,0,.35)}',
      '.dshsc_dialog{box-sizing:border-box;width:min(620px,calc(100vw - 32px));max-height:calc(100vh - 64px);display:flex;flex-direction:column;gap:12px;padding:16px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-panel,12px);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-panel,0 12px 32px rgba(0,0,0,.3));font-size:13px;line-height:20px}',
      '.dshsc_title{font-size:14px;font-weight:500;line-height:22px}',
      '.dshsc_hint{margin:0;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:12px;line-height:18px}',
      '.dshsc_waiting{display:flex;align-items:center;gap:10px;color:var(--dsw-alias-label-secondary);padding:18px 0}',
      '.dshsc_spinner{width:16px;height:16px;flex:none;border:2px solid var(--dsw-alias-border-l1);border-top-color:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary));border-radius:50%;animation:dshsc-spin 1s linear infinite}',
      '@keyframes dshsc-spin{to{transform:rotate(360deg)}}',
      '@media (prefers-reduced-motion:reduce){.dshsc_spinner{animation:none}}',
      '.dshsc_list{display:flex;flex-direction:column;gap:10px;min-height:0;overflow-y:auto}',
      '.dshsc_card{border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,10px);padding:12px;display:flex;flex-direction:column;gap:6px}',
      '.dshsc_name{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dshsc_desc{font-size:13px;line-height:19px}',
      '.dshsc_when{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:12px;line-height:18px}',
      '.dshsc_target{display:inline-block;align-self:flex-start;padding:0 8px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:18px}',
      '.dshsc_preview{margin:0;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-base);padding:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:16px;max-height:120px;overflow-y:auto;white-space:pre-wrap;color:var(--dsw-alias-label-secondary)}',
      '.dshsc_l_add{display:block;background:rgba(76,175,80,.16)}',
      '.dshsc_l_del{display:block;background:rgba(244,67,54,.13)}',
      '.dshsc_l_same{display:block}',
      '.dshsc_edit{width:100%;box-sizing:border-box;min-height:140px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-base);padding:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:16px;white-space:pre-wrap;color:var(--dsw-alias-label-primary);resize:vertical}',
      '.dshsc_miniaction{height:22px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,6px);background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}',
      '@media (hover:hover){.dshsc_miniaction:hover{color:var(--dsw-alias-label-primary)}}',
      '.dshsc_actions{display:flex;align-items:center;gap:8px;justify-content:flex-end}',
      '.dshsc_action{height:28px;padding:0 12px;border:none;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}',
      '.dshsc_action:disabled{opacity:.5;cursor:default}',
      '@media (hover:hover){.dshsc_action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover))}}',
      '.dshsc_primary{background:var(--dsw-alias-button-info-fill,var(--dsw-alias-brand-primary));color:#fff}',
      '.dshsc_ghost{background:transparent;color:var(--dsw-alias-label-secondary)}',
      '.dshsc_error{color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px}',
      '.dshsc_saved{color:var(--dsw-alias-state-success-primary);font-size:12px;line-height:18px}',
    ].join('');

    /**
     * Add the bar's stylesheet once per document.
     * @returns {() => void} disposer.
     */
    function insertStyles() {
      if (typeof document === 'undefined') return () => {};
      if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = '@local/dsh-skill-crafter';
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => {
        tag.remove();
      };
    }
    // #endregion

    /** Wand glyph. */
    function WandIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M3.2 12.8L10 6M11.6 2.4l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5.5-1.5zM5.6 3.2l.35 1.05L7 4.6l-1.05.35L5.6 6l-.35-1.05L4.2 4.6l1.05-.35.35-1.05z',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinejoin: 'round',
          strokeLinecap: 'round',
        }),
      );
    }

    /**
     * Diff view: host-computed same/add/delete segments, one styled line each.
     * @param {{diff: Array<{t: string, x: string}>}} props - diff segments.
     * @returns {React.ReactElement} the diff block.
     */
    function DiffView({ diff }) {
      return h('pre', { className: 'dshsc_preview' },
        diff.flatMap((segment, si) => segment.x.split('\n').map((line, li) => h(
          'span',
          {
            key: `${si}-${li}`,
            className: segment.t === 'a' ? 'dshsc_l_add' : segment.t === 'd' ? 'dshsc_l_del' : 'dshsc_l_same',
          },
          `${segment.t === 'a' ? '+ ' : segment.t === 'd' ? '− ' : '  '}${line}\n`,
        ))),
      );
    }

    /**
     * The proposals dialog: waiting state, the list, and per-skill acceptance.
     * @param {{sessionId: string, t: Function, onClose: Function}} props - dialog inputs.
     * @returns {React.ReactElement} the portaled dialog.
     */
    function ProposalsDialog({ sessionId, t, onClose }) {
      const [phase, setPhase] = React.useState('loading');
      const [proposals, setProposals] = React.useState([]);
      const [notesCount, setNotesCount] = React.useState(0);
      const [edits, setEdits] = React.useState({});
      const [editing, setEditing] = React.useState({});
      const [error, setError] = React.useState(null);
      const [saved, setSaved] = React.useState({});
      const [busy, setBusy] = React.useState({});
      const dialogRef = React.useRef(null);

      React.useEffect(() => {
        let live = true;
        propose(sessionId).then(({ ok, value }) => {
          if (!live) return;
          if (!ok || value === null) {
            setPhase('error');
            setError(t('failed'));
            return;
          }
          if (typeof value.message === 'string' && value.message !== '') {
            setPhase('error');
            setError(t('failedWith', { message: value.message }));
            return;
          }
          const list = Array.isArray(value.proposals) ? value.proposals : [];
          setProposals(list);
          setNotesCount(typeof value.memoryNotes === 'number' && value.memoryNotes > 0 ? value.memoryNotes : 0);
          setPhase('ready');
        }, () => {
          if (!live) return;
          setPhase('error');
          setError(t('failed'));
        });
        return () => {
          live = false;
        };
      }, [sessionId, t]);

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

      React.useEffect(() => {
        dialogRef.current?.focus();
      }, []);

      const accept = (proposal) => {
        if (busy[proposal.name] === true || saved[proposal.name] !== undefined) return;
        setBusy((current) => ({ ...current, [proposal.name]: true }));
        // A proposal whose skill already exists updates that skill in place;
        // user edits in the textarea override the model's content.
        const payload = { ...proposal, overwrite: proposal.exists === true };
        if (edits[proposal.name] !== undefined) payload.content = edits[proposal.name];
        writeSkill(payload).then(({ ok, value }) => {
          setBusy((current) => ({ ...current, [proposal.name]: false }));
          if (!ok || value === null || typeof value.name !== 'string') {
            setError(t('failed'));
            return;
          }
          setSaved((current) => ({ ...current, [proposal.name]: value.updated === true
            ? t('updatedAs', { name: value.name })
            : t('savedAs', { name: value.name }) }));
        }, () => {
          setBusy((current) => ({ ...current, [proposal.name]: false }));
          setError(t('failed'));
        });
      };

      // Body of one card: textarea in edit mode, colored diff for an untouched
      // update, and a plain preview otherwise (including user-edited text).
      const bodyFor = (proposal) => {
        const current = edits[proposal.name] ?? proposal.content;
        if (editing[proposal.name] === true) {
          return h('textarea', {
            className: 'dshsc_edit',
            value: current,
            spellCheck: false,
            onChange: (event) => setEdits((state) => ({ ...state, [proposal.name]: event.target.value })),
          });
        }
        if (edits[proposal.name] !== undefined) return h('pre', { className: 'dshsc_preview' }, current);
        if (proposal.exists === true && Array.isArray(proposal.diff) && proposal.diff.length > 0) {
          return h(DiffView, { diff: proposal.diff });
        }
        return h('pre', { className: 'dshsc_preview' }, current);
      };

      return ReactDOM.createPortal(
        h(
          'div',
          {
            className: 'dshsc_backdrop',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget) onClose();
            },
          },
          h(
            'div',
            {
              ref: dialogRef,
              className: 'dshsc_dialog',
              role: 'dialog',
              'aria-modal': true,
              tabIndex: -1,
              'aria-label': t('dialogTitle'),
              onMouseDown: (event) => event.stopPropagation(),
            },
            h('div', { className: 'dshsc_title' }, t('dialogTitle')),
            h('p', { className: 'dshsc_hint' }, t('dialogHint')),
            phase === 'loading' && h('div', { className: 'dshsc_waiting' },
              h('span', { className: 'dshsc_spinner', 'aria-hidden': true }),
              h('span', null, t('waiting'))),
            phase === 'error' && h('div', { className: 'dshsc_error', role: 'alert' }, error),
            phase === 'ready' && h('p', { className: 'dshsc_hint' },
              proposals.length === 0 ? t('none') : t('pick')),
            phase === 'ready' && notesCount > 0 && h('p', { className: 'dshsc_hint' },
              t('notesHint', { count: notesCount })),
            phase === 'ready' && proposals.length > 0 && h(
              'div',
              { className: 'dshsc_list' },
              proposals.map((proposal) => h(
                'div',
                { key: proposal.name, className: 'dshsc_card' },
                h('span', { className: 'dshsc_name' }, proposal.name),
                proposal.target !== undefined && h('div', { className: 'dshsc_target' }, `${t('targetLabel')}: ${proposal.target}`),
                h('div', { className: 'dshsc_desc' }, proposal.description),
                proposal.whenToUse !== undefined && h('div', { className: 'dshsc_when' }, `${t('whenLabel')}: ${proposal.whenToUse}`),
                bodyFor(proposal),
                h('div', { className: 'dshsc_actions' },
                  saved[proposal.name] !== undefined
                    ? h('span', { className: 'dshsc_saved' }, saved[proposal.name])
                    : [
                      h('button', {
                        type: 'button',
                        className: 'dshsc_miniaction',
                        onClick: () => setEditing((state) => ({
                          ...state,
                          [proposal.name]: !(editing[proposal.name] === true),
                        })),
                      }, editing[proposal.name] === true ? t('view') : t('edit')),
                      h('button', {
                        type: 'button',
                        className: 'dshsc_action dshsc_primary',
                        disabled: busy[proposal.name] === true,
                        onClick: () => accept(proposal),
                      }, proposal.exists === true ? t('update') : t('save')),
                    ]),
              )),
            ),
            h('div', { className: 'dshsc_actions' },
              h('button', { type: 'button', className: 'dshsc_action dshsc_ghost', onClick: onClose }, t('close'))),
          ),
        ),
        document.body,
      );
    }

    /**
     * The craft bar under the composer.
     * @param {{sessionId: string, useSessionStatus: Function, t: Function}} props - slot props.
     * @returns {React.ReactElement} the bar.
     */
    function CraftBar({ sessionId, useSessionStatus, t }) {
      const running = useSessionStatus((snapshot) => (sessionId === undefined ? undefined : snapshot.get(sessionId)?.running));
      const [open, setOpen] = React.useState(false);
      const usable = running !== true && sessionId !== undefined;

      return h(
        'div',
        { className: 'dshsc_bar', 'data-skill-crafter': true },
        h(
          'button',
          {
            type: 'button',
            className: 'dshsc_button',
            disabled: !usable,
            title: running === true ? t('titleRunning') : t('title'),
            'aria-label': t('button'),
            onClick: () => setOpen(true),
          },
          h(WandIcon, null),
          h('span', null, t('button')),
        ),
        open && h(ProposalsDialog, { sessionId, t, onClose: () => setOpen(false) }),
      );
    }

    const DICTIONARIES = {
      en: {
        button: 'Create skill from this session',
        title: 'Distill this session into reusable skills',
        titleRunning: 'Wait for the current turn to finish',
        dialogTitle: 'Skills from this session',
        dialogHint: 'The session is analyzed on your current model, with best practices from your memory base when reachable; nothing is written until you pick a skill.',
        waiting: 'Analyzing the session…',
        pick: 'Save the skills you want — each lands in ~/.dsh/skills and appears in every session\'s catalog.',
        notesHint: 'Drawn on {count} best-practice note(s) from your memory base.',
        none: 'No repeatable approach found in this session, so there is nothing to save.',
        whenLabel: 'When to use',
        targetLabel: 'Corrects',
        edit: 'Edit',
        view: 'View',
        save: 'Save skill',
        update: 'Update skill',
        savedAs: 'Saved as {name}',
        updatedAs: 'Updated {name}',
        close: 'Close',
        failed: 'Could not analyze the session.',
        failedWith: 'Could not analyze the session: {message}',
      },
      ru: {
        button: 'Создать скилл из этой сессии',
        title: 'Превратить сессию в переиспользуемые скиллы',
        titleRunning: 'Дождитесь завершения текущего хода',
        dialogTitle: 'Скиллы из этой сессии',
        dialogHint: 'Сессия анализируется на текущей модели с учётом бэст-практик из базы памяти (если она доступна); на диск ничего не пишется, пока вы не выберете скилл.',
        waiting: 'Анализирую сессию…',
        pick: 'Сохраните нужные — каждый попадёт в ~/.dsh/skills и появится в каталоге всех сессий.',
        notesHint: 'Учтено заметок из базы памяти: {count}.',
        none: 'В этой сессии не нашлось повторяемого подхода — сохранять нечего.',
        whenLabel: 'Когда применять',
        targetLabel: 'Корректирует',
        edit: 'Изменить',
        view: 'Просмотр',
        save: 'Сохранить скилл',
        update: 'Обновить скилл',
        savedAs: 'Сохранено как {name}',
        updatedAs: 'Обновлено {name}',
        close: 'Закрыть',
        failed: 'Не удалось проанализировать сессию.',
        failedWith: 'Не удалось проанализировать сессию: {message}',
      },
      zh: {
        button: '从本会话创建技能',
        title: '把本会话提炼成可复用技能',
        titleRunning: '请等待当前回合结束',
        dialogTitle: '本会话的技能',
        dialogHint: '会话将在当前模型上分析，并在可用时结合记忆库中的最佳实践；在你选择技能之前不会写入磁盘。',
        waiting: '正在分析会话…',
        pick: '保存需要的技能——每个都会写入 ~/.dsh/skills，并出现在所有会话的目录中。',
        notesHint: '已结合记忆库中的 {count} 条最佳实践。',
        none: '本会话中没有找到可复用的做法，无需保存。',
        whenLabel: '适用时机',
        targetLabel: '修正对象',
        edit: '编辑',
        view: '查看',
        save: '保存技能',
        update: '更新技能',
        savedAs: '已保存为 {name}',
        updatedAs: '已更新 {name}',
        close: '关闭',
        failed: '无法分析会话。',
        failedWith: '无法分析会话：{message}',
      },
    };

    /** Shipped languages without their own copy read English. */
    const LOCALES = ['en', 'ru', 'zh', 'ja', 'es', 'fr', 'de', 'pt'];

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dictionaries = {};
        for (const locale of LOCALES) dictionaries[locale] = DICTIONARIES[locale] ?? DICTIONARIES.en;
        ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'skill-crafter: dictionaries');
        ctx.effect(() => insertStyles(), 'skill-crafter: styles');
        ctx.slots.inject(SLOT, () => ctx.slots.register(
          {
            name: SLOT,
            id: ENTRY_ID,
            order: ENTRY_ORDER,
            locale: LOCALE_NS,
          },
          CraftBar,
        ));
      },
    };
  },
});
