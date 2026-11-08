/**
 * Client half of the next-input suggestion: paints the predicted next message
 * inline over the empty composer field ("ghost text") and inserts it whole on
 * Tab.
 *
 * The prediction comes from the Host half over a same-origin route; this module
 * never calls a model. The ghost is this plugin's own element, positioned over
 * the field from the composer's public overlay seat — the editor DOM is never
 * written to, only covered with a pointer-transparent line.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-next-input',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Floating seat inside the resident composer card. */
    const SLOT = 'conversation.input.overlay';
    const ENTRY_ID = 'next-input';
    const ENTRY_ORDER = 10;
    const STYLE_ID = '@local/dsh-next-input/NextInputGhost.css';
    const LOCALE_NS = 'nextInput';

    /** Same route the Host half registers. */
    const SUGGEST_ROUTE = 'next-input/suggest';

    /** Marks the painted ghost so CSS can yield the field's placeholder to it. */
    const GHOST_ATTR = 'data-dshni-ghost';

    // #region transport

    /**
     * Ask the Host for one Session's next-input suggestion.
     * @param sessionId - Session whose tail is read.
     * @returns the suggestion, or an empty string on any refusal.
     */
    async function requestSuggestion(sessionId) {
      if (typeof fetch !== 'function') return '';
      try {
        const response = await fetch(`/${SUGGEST_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
        if (!response.ok) return '';
        const value = await response.json();
        return typeof value?.suggestion === 'string' ? value.suggestion : '';
      } catch {
        return '';
      }
    }
    // #endregion

    // #region styles

    /**
     * The ghost sits exactly where the field's own placeholder sits: the card's
     * top padding plus the editor's first-line inset. `:has` yields the
     * placeholder to it only while the ghost exists, so a stale hint can never
     * leave the field looking empty.
     */
    const CSS = [
      `html:has([${GHOST_ATTR}]) [data-composer-placeholder]{visibility:hidden}`,
      '.dshni_ghost{position:absolute;top:12px;left:14px;right:10px;z-index:1;display:flex;align-items:baseline;gap:8px;font:inherit;line-height:inherit;pointer-events:none}',
      '.dshni_text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-caption,var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary)))}',
      '.dshni_lead{flex:none;color:var(--dsw-alias-label-caption,var(--dsw-alias-label-tertiary))}',
      '.dshni_key{flex:none;pointer-events:auto;font:inherit;font-size:11px;line-height:16px;padding:0 5px;border:.5px solid var(--dsw-alias-border-l1);border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));cursor:pointer}',
      '.dshni_key:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:2px}',
      '@media (hover:hover){.dshni_key:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}}',
    ].join('');

    /**
     * Add the ghost's stylesheet once per document.
     * @returns the disposer that removes it.
     */
    function insertStyles() {
      if (typeof document === 'undefined') return () => {};
      if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = '@local/dsh-next-input';
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => {
        tag.remove();
      };
    }
    // #endregion

    /**
     * Whether the focused control shares a composer ancestor with the ghost.
     * Walking the ghost's own ancestors keeps the check independent of any
     * other plugin's class names or data attributes.
     * @param root - the ghost's own element.
     * @param active - the focused element.
     * @returns true when both live in the same composer subtree.
     */
    function sharesComposer(root, active) {
      let node = root;
      for (let depth = 0; depth < 14 && node !== null && node !== undefined; depth += 1) {
        if (typeof node.contains === 'function' && node.contains(active)) return true;
        node = node.parentElement;
      }
      return false;
    }

    /**
     * The ghost line: requests one prediction after each settled turn, paints it
     * over the empty field, and accepts it on Tab.
     * @param props - slot standard props plus this entry's injected face.
     * @returns the ghost, or null when there is nothing to offer.
     */
    function NextInputGhost({ sessionId, useSessionStatus, useInput, inputActions, t }) {
      const running = useSessionStatus((snapshot) => (sessionId === undefined ? undefined : snapshot.get(sessionId)?.running));
      const draft = useInput((state) => state.draft);
      const phase = useInput((state) => state.phase);
      const [hint, setHint] = React.useState(null);
      const rootRef = React.useRef(null);
      const previousRunning = React.useRef(undefined);
      const generation = React.useRef(0);

      // A composer reused for another Session never shows the previous one's hint.
      React.useEffect(() => {
        generation.current += 1;
        previousRunning.current = undefined;
        setHint(null);
      }, [sessionId]);

      React.useEffect(() => {
        const wasRunning = previousRunning.current;
        previousRunning.current = running;
        if (running === true) {
          generation.current += 1;
          setHint(null);
          return;
        }
        if (wasRunning !== true || running !== false || sessionId === undefined) return;
        const id = generation.current + 1;
        generation.current = id;
        requestSuggestion(sessionId).then((next) => {
          if (generation.current !== id) return;
          setHint(next === '' ? null : next);
        }, () => {});
      }, [running, sessionId]);

      const visible = hint !== null && phase === 'plain' && draft.trim() === '';

      const accept = React.useCallback(() => {
        if (hint === null) return false;
        try {
          const span = inputActions.captureInsertion();
          const applied = inputActions.insertText(hint, span);
          if (applied) setHint(null);
          return applied === true;
        } catch {
          return false;
        }
      }, [hint, inputActions]);

      React.useEffect(() => {
        if (!visible) return undefined;
        const onKeyDown = (event) => {
          if (event.defaultPrevented || event.isComposing) return;
          if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
          const root = rootRef.current;
          const active = document.activeElement;
          if (root === null || active === null || active === undefined) return;
          if (active.isContentEditable !== true && active.tagName !== 'INPUT' && active.tagName !== 'TEXTAREA') return;
          if (!sharesComposer(root, active)) return;
          if (event.key === 'Escape') {
            setHint(null);
            return;
          }
          if (event.key !== 'Tab') return;
          event.preventDefault();
          event.stopPropagation();
          accept();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
      }, [visible, accept]);

      if (!visible) return null;
      return h(
        'div',
        { ref: rootRef, className: 'dshni_ghost', [GHOST_ATTR]: '' },
        h('span', { className: 'dshni_lead', 'aria-hidden': true }, '\u21e5'),
        h('span', { className: 'dshni_text' }, hint),
        h(
          'button',
          {
            type: 'button',
            className: 'dshni_key',
            onClick: accept,
            title: t('acceptTitle', { text: hint }),
            'aria-label': t('acceptLabel', { text: hint }),
            'data-next-input': true,
          },
          'Tab',
        ),
      );
    }

    const DICTIONARIES = {
      en: {
        acceptTitle: 'Tab inserts: {text}',
        acceptLabel: 'Insert the suggested next message: {text}',
      },
      ru: {
        acceptTitle: 'Tab вставит: {text}',
        acceptLabel: 'Вставить подсказку: {text}',
      },
      zh: {
        acceptTitle: '按 Tab 插入：{text}',
        acceptLabel: '插入建议的下一句话：{text}',
      },
    };

    /** Shipped languages without their own copy read English. */
    const LOCALES = ['en', 'ru', 'zh', 'ja', 'es', 'fr', 'de', 'pt'];

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dictionaries = {};
        for (const locale of LOCALES) dictionaries[locale] = DICTIONARIES[locale] ?? DICTIONARIES.en;
        ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'next-input: dictionaries');
        ctx.effect(() => insertStyles(), 'next-input: styles');
        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            {
              name: SLOT,
              id: ENTRY_ID,
              order: ENTRY_ORDER,
              locale: LOCALE_NS,
            },
            NextInputGhost,
          ),
        );
      },
    };
  },
});
