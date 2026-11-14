/**
 * Client half of the next-input suggestion: paints the predicted next message
 * inline over the empty composer field ("ghost text") and inserts it whole on
 * Tab.
 *
 * The prediction comes from the Host half over same-origin routes; this module
 * never calls a model. The Host also confirms the saved prediction for the
 * Session it is showing, so reopening a conversation displays the hint that
 * belongs to its current tail — after a restart too. The ghost is this plugin's
 * own element, positioned over the field from the composer's public overlay seat
 * — the editor DOM is never written to, only covered with a pointer-transparent
 * line.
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

    /** Same routes the Host half registers. */
    const SUGGEST_ROUTE = 'next-input/suggest';
    const DISMISS_ROUTE = 'next-input/dismiss';

    /** How long to wait before re-asking while the Host has not loaded the Session. */
    const RETRY_DELAY_MS = 300;

    /** Bounded retries, so a Session that never loads cannot poll forever. */
    const RETRY_LIMIT = 8;

    /** Marks the painted ghost so CSS can yield the field's placeholder to it. */
    const GHOST_ATTR = 'data-dshni-ghost';

    // Keep hints apart per session while this browser document stays open.
    const sessionHints = new Map();
    const pendingHints = new Map();
    const hintVersions = new Map();
    // Sessions whose hint the person dismissed; a new turn revives them.
    const dismissedSessions = new Set();

    function clearSessionHint(sessionId) {
      if (sessionId === undefined) return;
      sessionHints.delete(sessionId);
      hintVersions.set(sessionId, (hintVersions.get(sessionId) ?? 0) + 1);
      pendingHints.delete(sessionId);
    }

    /**
     * Request one prediction per Session, sharing an identical in-flight ask.
     * A cache-only request made when a conversation was opened never blocks the
     * real prediction a settled turn needs.
     * @param sessionId - Session to predict for.
     * @param reason - 'open' when the conversation was just opened, else 'turn'.
     * @returns the suggestion plus whether the Host asks for another try.
     */
    function predictForSession(sessionId, reason) {
      const existing = pendingHints.get(sessionId);
      if (existing !== undefined) {
        if (reason === 'open' || existing.reason === 'turn') return existing.promise;
        // Replace a cache-only open request with the turn's real prediction.
      }
      const version = hintVersions.get(sessionId) ?? 0;
      const pending = requestSuggestion(sessionId, reason).then((result) => {
        if ((hintVersions.get(sessionId) ?? 0) !== version) return { hint: '', retry: false };
        if (result.hint) sessionHints.set(sessionId, result.hint);
        return result;
      }).finally(() => {
        if (pendingHints.get(sessionId)?.promise === pending) pendingHints.delete(sessionId);
      });
      pendingHints.set(sessionId, { promise: pending, reason });
      return pending;
    }

    // #region transport

    /**
     * Ask the Host for one Session's next-input suggestion.
     * @param sessionId - Session whose tail is read.
     * @param reason - 'open' or 'turn'; the Host may refuse to generate on open.
     * @returns the suggestion and whether the Host wants the ask repeated.
     */
    async function requestSuggestion(sessionId, reason) {
      if (typeof fetch !== 'function') return { hint: '', retry: false };
      try {
        const response = await fetch(`/${SUGGEST_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, reason }),
        });
        if (!response.ok) return { hint: '', retry: false };
        const value = await response.json();
        return {
          hint: typeof value?.suggestion === 'string' ? value.suggestion : '',
          retry: value?.retry === true,
        };
      } catch {
        return { hint: '', retry: false };
      }
    }

    /**
     * Drop one Session's saved hint in the Host cache.
     * @param sessionId - Session whose hint is no longer wanted.
     */
    function dismissSuggestion(sessionId) {
      if (typeof fetch !== 'function' || sessionId === undefined) return;
      try {
        fetch(`/${DISMISS_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        }).catch(() => {});
      } catch {
        // A refused dismissal only leaves a saved hint behind; never disturb typing.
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
     * The ghost line: confirms the saved prediction when an idle conversation is
     * opened, requests a fresh one after each settled turn, paints it over the
     * empty field, and accepts it on Tab.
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
        setHint(sessionId === undefined ? null : (sessionHints.get(sessionId) ?? null));
        const pending = sessionId === undefined ? undefined : pendingHints.get(sessionId)?.promise;
        if (pending) {
          const id = generation.current;
          pending.then((result) => {
            if (generation.current === id && result.hint) setHint(result.hint);
          });
        }
        return () => { generation.current += 1; };
      }, [sessionId]);

      // A settled turn asks first, so the open request below never spends a
      // second model call on the same tail.
      React.useEffect(() => {
        const wasRunning = previousRunning.current;
        previousRunning.current = running;
        if (running === true) {
          generation.current += 1;
          if (sessionId !== undefined) {
            clearSessionHint(sessionId);
            dismissedSessions.delete(sessionId);
          }
          setHint(null);
          return;
        }
        if (wasRunning !== true || running !== false || sessionId === undefined) return;
        const id = generation.current + 1;
        generation.current = id;
        predictForSession(sessionId, 'turn').then((result) => {
          if (generation.current !== id) return;
          setHint(result.hint === '' ? null : result.hint);
        }, () => {});
      }, [running, sessionId]);

      // Opening an idle conversation asks the Host to confirm the saved hint: it
      // answers from its cache while the Session tail is unchanged and
      // regenerates it otherwise. While the Session is still loading the Host
      // asks for a retry instead of showing a hint it cannot verify.
      React.useEffect(() => {
        if (sessionId === undefined || running === true) return undefined;
        if (pendingHints.has(sessionId) || dismissedSessions.has(sessionId)) return undefined;
        let cancelled = false;
        let timer;
        let attempts = 0;
        const ask = () => {
          if (cancelled) return;
          const id = generation.current + 1;
          generation.current = id;
          predictForSession(sessionId, 'open').then((result) => {
            if (cancelled || generation.current !== id) return;
            if (result.retry) {
              attempts += 1;
              if (attempts < RETRY_LIMIT) timer = setTimeout(ask, RETRY_DELAY_MS);
              return;
            }
            setHint(result.hint === '' ? null : result.hint);
          }, () => {});
        };
        ask();
        return () => {
          cancelled = true;
          if (timer !== undefined) clearTimeout(timer);
        };
      }, [sessionId, running]);

      const visible = hint !== null && phase === 'plain' && draft.trim() === '';

      const accept = React.useCallback(() => {
        if (hint === null) return false;
        try {
          const span = inputActions.captureInsertion();
          const applied = inputActions.insertText(hint, span);
          if (applied) {
            clearSessionHint(sessionId);
            dismissSuggestion(sessionId);
            setHint(null);
          }
          return applied === true;
        } catch {
          return false;
        }
      }, [hint, inputActions, sessionId]);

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
            if (sessionId !== undefined) dismissedSessions.add(sessionId);
            clearSessionHint(sessionId);
            dismissSuggestion(sessionId);
            setHint(null);
            return;
          }
          if (event.key !== 'Tab') return;
          const applied = accept();
          event.stopPropagation();
          // Only a real insertion needs the Tab keystroke suppressed.
          if (applied) event.preventDefault();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
      }, [visible, accept, sessionId]);

      if (!visible) return null;
      return h(
        'div',
        { ref: rootRef, className: 'dshni_ghost', [GHOST_ATTR]: '' },
        h('span', { className: 'dshni_lead', 'aria-hidden': true }, '\u21e5'),
        h('span', { className: 'dshni_text', title: hint }, hint),
        h(
          'button',
          {
            type: 'button',
            className: 'dshni_key',
            onClick: accept,
            // Keep the caret in the editor: the chip disappears right after the click.
            onMouseDown: (event) => event.preventDefault(),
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
