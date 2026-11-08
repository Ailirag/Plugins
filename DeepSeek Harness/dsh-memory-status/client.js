/**
 * Client half of the memory status bar: one slim full-width line in
 * `shell.bottom` plus an on-demand panel with the recent digests, the topics
 * they belong to, and the GT isolation details.
 *
 * The line is a read-only reading. It asks the Host half for one status
 * document on mount, on a slow timer, and when the tab becomes visible again.
 * The panel loads its lists only when opened: `GET /memory-status/observations`
 * for one page of digests and `GET /memory-status/projects` for the topics.
 * Nothing is written anywhere.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-memory-status',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Slot and entry identity: `shell.bottom` is a single, root-scoped slot. */
    const SLOT = 'shell.bottom';
    const ENTRY_ID = 'memory-status';
    const STYLE_ID = '@local/dsh-memory-status/MemoryStatus.css';
    const LOCALE_NS = 'memoryStatus';

    /** Routes served by the Host half; both halves carry the same strings. */
    const ROUTES = {
      status: '/memory-status/status',
      observations: '/memory-status/observations',
      projects: '/memory-status/projects',
    };

    /** The line refreshes on a slow timer; the numbers move slowly too. */
    const POLL_MS = 30000;

    /** One page of digests in the panel. */
    const PAGE_SIZE = 20;

    // #region styles

    /**
     * The line's style. Only theme tokens are used, so light and dark themes
     * get the same hierarchy as the shipped chrome.
     */
    const CSS = [
      '.dshms_bar{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:26px;padding:3px 14px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:18px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden}',
      '.dshms_group{display:inline-flex;align-items:center;gap:6px;min-width:0}',
      '.dshms_dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}',
      '.dshms_dot[data-tone="ok"]{background:var(--dsw-alias-state-success-primary)}',
      '.dshms_dot[data-tone="warn"]{background:var(--dsw-alias-state-warn-primary)}',
      '.dshms_dot[data-tone="error"]{background:var(--dsw-alias-state-error-primary)}',
      '.dshms_label{color:var(--dsw-alias-label-secondary)}',
      '.dshms_value{color:var(--dsw-alias-label-primary);text-overflow:ellipsis;overflow:hidden}',
      '.dshms_muted{color:var(--dsw-alias-label-secondary)}',
      '.dshms_sep{flex:none;color:var(--dsw-alias-border-l1)}',
      '.dshms_spacer{flex:1 1 auto}',
      '.dshms_btn{display:inline-flex;align-items:center;gap:4px;background:0 0;border:none;padding:0;margin:0;font:inherit;color:inherit;cursor:pointer;border-radius:4px;font-variant-numeric:tabular-nums}',
      '.dshms_btn:hover{color:var(--dsw-alias-label-primary);text-decoration:underline}',
      '.dshms_btn[aria-expanded="true"]{color:var(--dsw-alias-label-primary)}',
      '.dshms_badge{flex:none;display:inline-flex;align-items:center;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:0 0;font:inherit;line-height:16px;cursor:pointer;color:var(--dsw-alias-label-secondary)}',
      '.dshms_badge[data-kind="gt"]{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.dshms_badge:hover{text-decoration:underline}',
      '.dshms_layer{position:fixed;inset:0;z-index:998}',
      '.dshms_panel{position:fixed;left:16px;bottom:38px;z-index:999;box-sizing:border-box;display:flex;flex-direction:column;width:min(680px,calc(100vw - 32px));max-height:min(64vh,520px);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-overlay);box-shadow:0 8px 28px rgba(0,0,0,.2);color:var(--dsw-alias-label-primary);font-size:13px;line-height:18px;overflow:hidden}',
      '.dshms_panel-head{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dshms_panel-title{flex:1 1 auto;font-weight:600}',
      '.dshms_close{flex:none;font-size:16px;line-height:16px;padding:2px 6px;color:var(--dsw-alias-label-secondary)}',
      '.dshms_tabs{display:flex;gap:4px;padding:6px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dshms_tab{border:1px solid transparent;border-radius:999px;background:0 0;padding:1px 10px;font:inherit;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dshms_tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}',
      '.dshms_chips{display:flex;flex-wrap:wrap;gap:4px;padding:6px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dshms_chip{border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:0 0;padding:0 8px;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dshms_chip[aria-pressed="true"]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.dshms_list{overflow:auto;overscroll-behavior:contain}',
      '.dshms_row{display:block;box-sizing:border-box;width:100%;text-align:left;background:0 0;border:none;border-bottom:1px solid var(--dsw-alias-border-l1);padding:8px 12px;font:inherit;color:inherit;cursor:pointer}',
      '.dshms_row:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.dshms_row-title{font-weight:500;overflow-wrap:anywhere}',
      '.dshms_row-meta{display:flex;flex-wrap:wrap;gap:0 6px;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.dshms_excerpt{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap;color:var(--dsw-alias-label-secondary);margin-top:2px;font-size:12.5px}',
      '.dshms_full{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:6px;font-size:12.5px}',
      '.dshms_more{display:block;width:100%;box-sizing:border-box;background:0 0;border:none;padding:8px 12px;font:inherit;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dshms_more:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dshms_empty{padding:18px 12px;text-align:center;color:var(--dsw-alias-label-secondary)}',
      '.dshms_gt-row{display:flex;gap:8px;padding:6px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dshms_gt-label{flex:0 0 140px;color:var(--dsw-alias-label-secondary)}',
      '.dshms_gt-value{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}',
      '.dshms_note{padding:10px 12px;color:var(--dsw-alias-label-secondary);font-size:12.5px}',
    ].join('');

    /**
     * Add the entry's stylesheet once per document.
     * @returns the disposer that removes it.
     */
    function insertStyles() {
      if (typeof document === 'undefined') return () => {};
      const selector = `style[data-plugin-css="${STYLE_ID}"]`;
      if (document.querySelector(selector) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = '@local/dsh-memory-status';
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => {
        tag.remove();
      };
    }
    // #endregion

    /**
     * The status dot; its tone is the whole summary at a glance.
     * @param props - the tone.
     * @returns the dot element.
     */
    function Dot({ tone }) {
      return h('span', { className: 'dshms_dot', 'data-tone': tone, 'aria-hidden': true });
    }

    /**
     * Render a short "how long ago" phrase.
     * @param milliseconds - age in milliseconds, or undefined when unknown.
     * @param translate - translation function.
     * @returns the phrase.
     */
    function formatAge(milliseconds, translate) {
      if (!Number.isFinite(milliseconds)) return translate('unknown');
      const seconds = Math.max(0, Math.round(milliseconds / 1000));
      if (seconds < 60) return translate('secondsAgo', { value: seconds });
      const minutes = Math.round(seconds / 60);
      if (minutes < 60) return translate('minutesAgo', { value: minutes });
      return translate('hoursAgo', { value: Math.round(minutes / 60) });
    }

    /**
     * Join the non-empty parts of a metadata line.
     * @param parts - candidate fragments.
     * @returns the joined line.
     */
    function metaLine(parts) {
      return parts.filter((part) => typeof part === 'string' && part !== '').join(' · ');
    }

    /**
     * The digests and topics panel.
     * @param props - translation function, opening tab, status snapshot and close handler.
     * @returns the panel with its click-catching layer.
     */
    function MemoryPanel({ t, initialTab, snapshot, onClose }) {
      const translate = typeof t === 'function' ? t : (key) => key;
      const [tab, setTab] = React.useState(initialTab);
      const [topics, setTopics] = React.useState({ items: [], loading: true, error: false });
      const [digests, setDigests] = React.useState({ items: [], hasMore: false, loading: true, error: false });
      const [filter, setFilter] = React.useState('');
      const [expanded, setExpanded] = React.useState(undefined);
      const sequence = React.useRef(0);

      const loadDigests = React.useCallback(async (nextFilter, offset, append) => {
        const ticket = ++sequence.current;
        setDigests((current) => ({ ...current, loading: true, error: false }));
        try {
          const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
          if (nextFilter !== '') params.set('project', nextFilter);
          const response = await fetch(`${ROUTES.observations}?${params.toString()}`, {
            headers: { accept: 'application/json' },
          });
          if (!response.ok) throw new Error(`http ${response.status}`);
          const data = await response.json();
          if (ticket !== sequence.current) return;
          const items = Array.isArray(data?.items) ? data.items : [];
          setDigests((current) => ({
            loading: false,
            error: false,
            hasMore: data?.hasMore === true,
            items: append ? [...current.items, ...items] : items,
          }));
        } catch {
          if (ticket !== sequence.current) return;
          setDigests((current) => ({ ...current, loading: false, error: true }));
        }
      }, []);

      React.useEffect(() => {
        loadDigests('', 0, false);
      }, [loadDigests]);

      React.useEffect(() => {
        let live = true;
        (async () => {
          try {
            const response = await fetch(ROUTES.projects, { headers: { accept: 'application/json' } });
            if (!response.ok) throw new Error(`http ${response.status}`);
            const data = await response.json();
            if (!live) return;
            setTopics({
              items: Array.isArray(data?.projects) ? data.projects : [],
              loading: false,
              error: false,
            });
          } catch {
            if (live) setTopics({ items: [], loading: false, error: true });
          }
        })();
        return () => {
          live = false;
        };
      }, []);

      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') onClose();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [onClose]);

      const chooseFilter = (nextFilter) => {
        setFilter(nextFilter);
        setExpanded(undefined);
        loadDigests(nextFilter, 0, false);
      };

      const tabButton = (id, label) => h(
        'button',
        {
          key: id,
          className: 'dshms_tab',
          type: 'button',
          role: 'tab',
          'aria-selected': tab === id,
          onClick: () => setTab(id),
        },
        label,
      );

      const empty = (text) => h('div', { className: 'dshms_empty' }, text);

      const digestRows = digests.items.map((item) => {
        const isOpen = expanded === item.id;
        return h(
          'button',
          {
            key: `observation-${item.id ?? item.title}`,
            className: 'dshms_row',
            type: 'button',
            onClick: () => setExpanded(isOpen ? undefined : item.id),
          },
          h('div', { className: 'dshms_row-title' }, item.title || translate('untitled')),
          h(
            'div',
            { className: 'dshms_row-meta' },
            metaLine([
              item.projectLabel || item.project,
              item.device,
              item.source,
              formatAge(Number.isFinite(item.createdAt) ? Date.now() - item.createdAt : undefined, translate),
            ]),
          ),
          isOpen
            ? h('div', { className: 'dshms_full' }, item.narrative || translate('noText'))
            : h('div', { className: 'dshms_excerpt' }, item.narrative || ''),
        );
      });

      const digestsBody = digests.loading && digests.items.length === 0
        ? empty(translate('loading'))
        : digests.error && digests.items.length === 0
          ? empty(translate('errorDigests'))
          : digests.items.length === 0
            ? empty(translate('emptyDigests'))
            : h(
              'div',
              { className: 'dshms_list' },
              ...digestRows,
              digests.hasMore
                ? h(
                  'button',
                  {
                    className: 'dshms_more',
                    type: 'button',
                    onClick: () => loadDigests(filter, digests.items.length, true),
                  },
                  translate('showMore'),
                )
                : null,
            );

      const digestsTab = h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'dshms_chips' },
          h(
            'button',
            {
              className: 'dshms_chip',
              type: 'button',
              'aria-pressed': filter === '',
              onClick: () => chooseFilter(''),
            },
            translate('allTopics'),
          ),
          ...topics.items.map((project) => h(
            'button',
            {
              key: project.id,
              className: 'dshms_chip',
              type: 'button',
              'aria-pressed': filter === project.id,
              onClick: () => chooseFilter(project.id),
            },
            `${project.label || project.id}${project.count > 0 ? ` · ${project.count}` : ''}`,
          )),
        ),
        digestsBody,
      );

      const topicsBody = topics.loading
        ? empty(translate('loading'))
        : topics.error
          ? empty(translate('errorTopics'))
          : topics.items.length === 0
            ? empty(translate('emptyTopics'))
            : h(
              'div',
              { className: 'dshms_list' },
              ...topics.items.map((project) => h(
                'button',
                {
                  key: project.id,
                  className: 'dshms_row',
                  type: 'button',
                  onClick: () => {
                    setTab('digests');
                    chooseFilter(project.id);
                  },
                },
                h('div', { className: 'dshms_row-title' }, project.label || project.id),
                h(
                  'div',
                  { className: 'dshms_row-meta' },
                  metaLine([
                    translate('topicCount', { value: project.count ?? 0 }),
                    Number.isFinite(project.lastAt)
                      ? translate('topicLast', { age: formatAge(Date.now() - project.lastAt, translate) })
                      : undefined,
                    project.id,
                  ]),
                ),
              )),
            );

      const isolation = snapshot?.isolation ?? {};
      const roots = Array.isArray(isolation.excludeRoots) ? isolation.excludeRoots : [];
      const excludedLine = Array.isArray(isolation.excludedByHarness)
        ? isolation.excludedByHarness
          .filter((entry) => entry?.excluded > 0)
          .map((entry) => `${entry.harness}: ${entry.excluded}`)
          .join(' · ')
        : '';
      const gtRow = (key, label, value) => h(
        'div',
        { key, className: 'dshms_gt-row' },
        h('span', { className: 'dshms_gt-label' }, label),
        h('span', { className: 'dshms_gt-value' }, value),
      );
      const gtTab = h(
        React.Fragment,
        null,
        gtRow('folder', translate('gtFolder'), snapshot?.cwd || '—'),
        gtRow('state', translate('gtState'), snapshot?.excluded === true ? translate('gtActive') : translate('gtInactive')),
        snapshot?.excludedReason ? gtRow('reason', translate('gtReason'), snapshot.excludedReason) : null,
        gtRow('rule', translate('gtRule'), translate('gtRuleValue')),
        gtRow('roots', translate('gtRoots'), roots.length > 0 ? roots.join(', ') : translate('none')),
        gtRow('counts', translate('gtCounts'), excludedLine || translate('none')),
        h('div', { className: 'dshms_note' }, translate('gtNoDigests')),
      );

      const body = tab === 'topics' ? topicsBody : tab === 'gt' ? gtTab : digestsTab;

      return h(
        React.Fragment,
        null,
        h('div', { className: 'dshms_layer', onClick: onClose, 'aria-hidden': true }),
        h(
          'div',
          { className: 'dshms_panel', role: 'dialog', 'aria-label': translate('panelTitle') },
          h(
            'div',
            { className: 'dshms_panel-head' },
            h('span', { className: 'dshms_panel-title' }, translate('panelTitle')),
            h(
              'button',
              {
                className: 'dshms_btn dshms_close',
                type: 'button',
                onClick: onClose,
                title: translate('close'),
                'aria-label': translate('close'),
              },
              '×',
            ),
          ),
          h(
            'div',
            { className: 'dshms_tabs', role: 'tablist' },
            tabButton('digests', translate('digestsTab')),
            tabButton('topics', translate('topicsTab')),
            tabButton('gt', translate('gtTab')),
          ),
          body,
        ),
      );
    }

    /**
     * The status line and, on demand, the digests panel.
     * @param props - standard slot props plus the seated translation function.
     * @returns the bar and the panel when opened.
     */
    function MemoryStatus({ t }) {
      const translate = typeof t === 'function' ? t : (key) => key;
      const [snapshot, setSnapshot] = React.useState(undefined);
      const [failure, setFailure] = React.useState(undefined);
      const [panelTab, setPanelTab] = React.useState(undefined);

      React.useEffect(() => {
        let live = true;

        const load = async () => {
          try {
            const response = await fetch(ROUTES.status, { headers: { accept: 'application/json' } });
            if (!response.ok) throw new Error(`http ${response.status}`);
            const data = await response.json();
            if (!live) return;
            setSnapshot(data);
            setFailure(undefined);
          } catch (error) {
            if (!live) return;
            setFailure(typeof error?.message === 'string' ? error.message : 'unreachable');
          }
        };

        load();
        const timer = setInterval(load, POLL_MS);
        const onVisible = () => {
          if (document.visibilityState === 'visible') load();
        };
        document.addEventListener('visibilitychange', onVisible);

        return () => {
          live = false;
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, []);

      const data = snapshot ?? {};
      const capture = data.capture ?? {};
      const dsh = capture.dsh ?? {};
      const hub = data.hub ?? {};
      const relay = data.relay ?? {};

      const vpsOnline = hub.online === true;
      const relayOnline = relay.online === true;
      const tone = snapshot === undefined
        ? (failure === undefined ? 'idle' : 'error')
        : vpsOnline
          ? 'ok'
          : relayOnline
            ? 'warn'
            : 'error';

      const queued = Number.isFinite(hub.queued) ? hub.queued : relay.queued;
      const ageSeconds = Number.isFinite(capture.updatedAt)
        ? Math.max(0, Math.round((Date.now() - capture.updatedAt) / 1000))
        : undefined;

      const lines = [translate('tipTitle')];
      if (typeof data.device === 'string' && data.device !== '') lines.push(translate('tipDevice', { value: data.device }));
      lines.push(translate('tipHub', { value: vpsOnline ? translate('hubOnline') : translate('hubOffline') }));
      lines.push(translate('tipRelay', { value: relayOnline ? translate('tipRelayOnline') : translate('tipRelayOffline') }));
      if (Number.isFinite(queued)) lines.push(translate('tipQueued', { value: String(queued) }));
      lines.push(translate('tipCapture', { age: formatAge(ageSeconds === undefined ? undefined : ageSeconds * 1000, translate) }));
      lines.push(translate('tipDsh', { value: `${dsh.accepted ?? 0} / ${dsh.excluded ?? 0}` }));
      if (data.excluded === true) {
        lines.push(translate('tipExcluded', { value: typeof data.excludedReason === 'string' && data.excludedReason !== '' ? data.excludedReason : translate('gtBadge') }));
      }
      if (typeof data.cwd === 'string' && data.cwd !== '') lines.push(translate('tipCwd', { value: data.cwd }));
      if (typeof hub.mode === 'string') lines.push(translate('tipMode', { value: hub.mode }));
      if (Number.isFinite(hub.projects)) lines.push(translate('tipProjects', { value: String(hub.projects) }));
      lines.push(translate('tipHeuristic'));
      if (failure !== undefined) lines.push(translate('tipError', { value: failure }));
      const title = lines.join('\n');

      const device = typeof data.device === 'string' && data.device !== '' ? data.device : translate('unknown');
      const hubText = snapshot === undefined
        ? translate('unavailable')
        : vpsOnline
          ? translate('hubOnline')
          : translate('hubOffline');

      const bar = h(
        'div',
        {
          className: 'dshms_bar',
          'data-plugin': ENTRY_ID,
          role: 'status',
          'aria-live': 'polite',
          title,
        },
        h(
          'span',
          { className: 'dshms_group' },
          h(Dot, { tone }),
          h('span', { className: 'dshms_label' }, translate('label')),
          h('span', { className: 'dshms_value' }, device),
        ),
        h('span', { className: 'dshms_sep', 'aria-hidden': true }, '·'),
        h('span', { className: 'dshms_muted' }, hubText),
        h('span', { className: 'dshms_sep', 'aria-hidden': true }, '·'),
        h('span', { className: 'dshms_muted' }, translate('queued', { value: Number.isFinite(queued) ? queued : '—' })),
        h('span', { className: 'dshms_sep', 'aria-hidden': true }, '·'),
        h(
          'button',
          {
            className: 'dshms_btn',
            type: 'button',
            'aria-haspopup': 'dialog',
            'aria-expanded': panelTab !== undefined,
            title: translate('openDigests'),
            onClick: () => setPanelTab('digests'),
          },
          translate('capture', { value: dsh.accepted ?? 0 }),
        ),
        snapshot !== undefined && Number.isFinite(dsh.excluded) && dsh.excluded > 0
          ? [
            h('span', { key: 'excluded-sep', className: 'dshms_sep', 'aria-hidden': true }, '·'),
            h(
              'button',
              {
                key: 'excluded',
                className: 'dshms_btn',
                type: 'button',
                'aria-haspopup': 'dialog',
                'aria-expanded': panelTab !== undefined,
                title: translate('openGt'),
                onClick: () => setPanelTab('gt'),
              },
              translate('excluded', { value: dsh.excluded }),
            ),
          ]
          : null,
        h('span', { className: 'dshms_sep', 'aria-hidden': true }, '·'),
        h('span', { className: 'dshms_muted' }, translate('updated', { age: formatAge(ageSeconds === undefined ? undefined : ageSeconds * 1000, translate) })),
        h('span', { className: 'dshms_spacer' }),
        snapshot === undefined
          ? h('span', { className: 'dshms_badge', 'data-kind': 'personal' }, translate('unavailable'))
          : data.excluded === true
            ? h(
              'button',
              {
                className: 'dshms_badge',
                'data-kind': 'gt',
                type: 'button',
                'aria-haspopup': 'dialog',
                'aria-expanded': panelTab !== undefined,
                title: translate('openGt'),
                onClick: () => setPanelTab('gt'),
              },
              translate('gtBadge'),
            )
            : h(
              'button',
              {
                className: 'dshms_badge',
                'data-kind': 'personal',
                type: 'button',
                'aria-haspopup': 'dialog',
                'aria-expanded': panelTab !== undefined,
                title: translate('openDigests'),
                onClick: () => setPanelTab('digests'),
              },
              translate('personalBadge'),
            ),
      );

      return h(
        React.Fragment,
        null,
        bar,
        panelTab === undefined
          ? null
          : h(MemoryPanel, {
            t: translate,
            initialTab: panelTab,
            snapshot: data,
            onClose: () => setPanelTab(undefined),
          }),
      );
    }

    const DICTIONARIES = {
      en: {
        label: 'Memory',
        unknown: '—',
        hubOnline: 'VPS online',
        hubOffline: 'VPS offline',
        queued: 'queue {value}',
        capture: 'events {value}',
        excluded: 'GT {value}',
        updated: 'updated {age}',
        secondsAgo: '{value}s ago',
        minutesAgo: '{value}m ago',
        hoursAgo: '{value}h ago',
        gtBadge: 'GT — memory off',
        personalBadge: 'personal memory',
        unavailable: 'no data',
        tipTitle: 'Personal memory',
        tipDevice: 'Device: {value}',
        tipHub: 'VPS hub: {value}',
        tipRelay: 'Local relay: {value}',
        tipRelayOnline: 'running',
        tipRelayOffline: 'offline',
        tipQueued: 'Waiting to be delivered: {value}',
        tipCapture: 'Last capture scan: {age}',
        tipDsh: 'DSH events (accepted / GT-excluded): {value}',
        tipExcluded: 'This folder is excluded from personal memory: {value}',
        tipCwd: 'Folder: {value}',
        tipMode: 'Hub mode: {value}',
        tipProjects: 'Projects in memory: {value}',
        tipHeuristic: 'The folder is estimated from the most recently active session.',
        tipError: 'The host half did not answer: {value}',
        openDigests: 'Open the list of digests and topics',
        openGt: 'Show GT isolation details',
        panelTitle: 'Personal memory',
        close: 'Close',
        digestsTab: 'Digests',
        topicsTab: 'Topics',
        gtTab: 'GT',
        loading: 'Loading…',
        emptyDigests: 'No digests yet',
        emptyTopics: 'No topics yet',
        errorDigests: 'Could not load the digests',
        errorTopics: 'Could not load the topics',
        allTopics: 'All',
        showMore: 'Show more',
        untitled: 'Untitled',
        noText: '—',
        topicCount: '{value} digests',
        topicLast: 'last {age}',
        gtFolder: 'Folder',
        gtState: 'State',
        gtActive: 'excluded from personal memory',
        gtInactive: 'part of personal memory',
        gtReason: 'Reason',
        gtRule: 'Rule',
        gtRuleValue: 'folders named "GT Shared", their subfolders and worktrees',
        gtRoots: 'Extra exclusions',
        none: 'none',
        gtCounts: 'Excluded by capture',
        gtNoDigests: 'GT content never reaches memory: no digests are created from these folders. That is the policy, not a failure.',
      },
      ru: {
        label: 'Память',
        unknown: '—',
        hubOnline: 'VPS на связи',
        hubOffline: 'VPS недоступен',
        queued: 'очередь {value}',
        capture: 'события {value}',
        excluded: 'GT {value}',
        updated: 'обновлено {age}',
        secondsAgo: '{value} с назад',
        minutesAgo: '{value} мин назад',
        hoursAgo: '{value} ч назад',
        gtBadge: 'GT — память выключена',
        personalBadge: 'личная память',
        unavailable: 'нет данных',
        tipTitle: 'Личная память',
        tipDevice: 'Устройство: {value}',
        tipHub: 'Хаб на VPS: {value}',
        tipRelay: 'Локальный relay: {value}',
        tipRelayOnline: 'работает',
        tipRelayOffline: 'недоступен',
        tipQueued: 'Ждут отправки: {value}',
        tipCapture: 'Последний скан сборщика: {age}',
        tipDsh: 'События DSH (принято / GT-исключено): {value}',
        tipExcluded: 'Папка исключена из личной памяти: {value}',
        tipCwd: 'Папка: {value}',
        tipMode: 'Режим хаба: {value}',
        tipProjects: 'Проектов в памяти: {value}',
        tipHeuristic: 'Папка определяется по последней активной сессии.',
        tipError: 'Хост-часть не ответила: {value}',
        openDigests: 'Открыть список выжимок и тем',
        openGt: 'Сведения о GT-изоляции',
        panelTitle: 'Личная память',
        close: 'Закрыть',
        digestsTab: 'Выжимки',
        topicsTab: 'Темы',
        gtTab: 'GT',
        loading: 'Загрузка…',
        emptyDigests: 'Пока нет выжимок',
        emptyTopics: 'Пока нет тем',
        errorDigests: 'Не удалось получить выжимки',
        errorTopics: 'Не удалось получить темы',
        allTopics: 'Все',
        showMore: 'Показать ещё',
        untitled: 'Без заголовка',
        noText: '—',
        topicCount: '{value} выжимок',
        topicLast: 'последняя {age}',
        gtFolder: 'Папка',
        gtState: 'Статус',
        gtActive: 'исключена из личной памяти',
        gtInactive: 'входит в личную память',
        gtReason: 'Причина',
        gtRule: 'Правило',
        gtRuleValue: 'папки «GT Shared», их подкаталоги и worktrees',
        gtRoots: 'Доп. исключения',
        none: 'нет',
        gtCounts: 'Исключено сборщиком',
        gtNoDigests: 'GT в память не попадает: выжимок из этих папок не создаётся — это политика, а не сбой.',
      },
      zh: {
        label: '记忆',
        unknown: '—',
        hubOnline: 'VPS 在线',
        hubOffline: 'VPS 离线',
        queued: '队列 {value}',
        capture: '事件 {value}',
        excluded: 'GT {value}',
        updated: '{age}前更新',
        secondsAgo: '{value} 秒前',
        minutesAgo: '{value} 分钟前',
        hoursAgo: '{value} 小时前',
        gtBadge: 'GT — 记忆已关闭',
        personalBadge: '个人记忆',
        unavailable: '无数据',
        tipTitle: '个人记忆',
        tipDevice: '设备：{value}',
        tipHub: 'VPS 中枢：{value}',
        tipRelay: '本地中继：{value}',
        tipRelayOnline: '运行中',
        tipRelayOffline: '离线',
        tipQueued: '等待发送：{value}',
        tipCapture: '上次采集扫描：{age}',
        tipDsh: 'DSH 事件（已接受 / GT 已排除）：{value}',
        tipExcluded: '此文件夹已排除在个人记忆之外：{value}',
        tipCwd: '文件夹：{value}',
        tipMode: '中枢模式：{value}',
        tipProjects: '记忆中的项目：{value}',
        tipHeuristic: '文件夹按最近活跃的会话推断。',
        tipError: '宿主部分无响应：{value}',
        openDigests: '打开摘要和主题列表',
        openGt: '查看 GT 隔离详情',
        panelTitle: '个人记忆',
        close: '关闭',
        digestsTab: '摘要',
        topicsTab: '主题',
        gtTab: 'GT',
        loading: '加载中…',
        emptyDigests: '暂无摘要',
        emptyTopics: '暂无主题',
        errorDigests: '无法加载摘要',
        errorTopics: '无法加载主题',
        allTopics: '全部',
        showMore: '显示更多',
        untitled: '无标题',
        noText: '—',
        topicCount: '{value} 条摘要',
        topicLast: '最近 {age}',
        gtFolder: '文件夹',
        gtState: '状态',
        gtActive: '已排除在个人记忆之外',
        gtInactive: '属于个人记忆',
        gtReason: '原因',
        gtRule: '规则',
        gtRuleValue: '名为“GT Shared”的文件夹及其子目录和 worktree',
        gtRoots: '额外排除',
        none: '无',
        gtCounts: '采集器已排除',
        gtNoDigests: 'GT 内容不会进入记忆：这些文件夹不会产生摘要。这是策略，不是故障。',
      },
    };

    /** Shipped languages without their own copy read English. */
    const LOCALES = ['en', 'ru', 'zh', 'ja', 'es', 'fr', 'de', 'pt'];

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dictionaries = {};
        for (const locale of LOCALES) dictionaries[locale] = DICTIONARIES[locale] ?? DICTIONARIES.en;
        ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'memory status: dictionaries');

        ctx.effect(() => insertStyles(), 'memory status: styles');

        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            {
              name: SLOT,
              id: ENTRY_ID,
              // The framework seats `t` for this namespace and re-seats it on a
              // locale switch, so the bar never holds a stale translation.
              locale: LOCALE_NS,
            },
            MemoryStatus,
          ),
        );
      },
    };
  },
});
