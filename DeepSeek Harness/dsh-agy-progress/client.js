window.__ModuleLoader__.load({
  id: '@local/dsh-agy-progress',
  factory(require) {
    const { createElement: h, useEffect, useState } = require('react');
    const namespace = 'agy-progress';
    const labels = {
      en: {
        connecting: 'Antigravity: connecting',
        load_context: 'Antigravity: loading context',
        loadContextPart: 'Antigravity: loading context ({part}/{total})',
        waiting_for_model: 'Antigravity: waiting for answer',
        receiving_response: 'Antigravity: model output received',
      },
      ru: {
        connecting: 'Antigravity: подключение',
        load_context: 'Antigravity: загрузка контекста',
        loadContextPart: 'Antigravity: загрузка контекста ({part}/{total})',
        waiting_for_model: 'Antigravity: ожидание ответа',
        receiving_response: 'Antigravity: получены данные модели',
      },
    };

    function Progress({ sessionId, useSession, t }) {
      const running = useSession(s => s.running) === true;
      const [state, setState] = useState(null);
      useEffect(() => {
        setState(null);
        if (!running || !sessionId) return;
        const lifetime = new AbortController();
        const query = new URLSearchParams({ session: sessionId });
        const url = `/api/agy-progress/status?${query}`;
        let timer;
        let emptyReads = 0;
        async function poll() {
          let active = null;
          try {
            const response = await fetch(url, {
              signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(2500)]),
              mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
            });
            if (response.ok) active = (await response.json()).active;
          } catch { /* Bridge progress is optional. */ }
          if (lifetime.signal.aborted) return;
          setState(active ? { sessionId, active } : null);
          emptyReads = active ? 0 : Math.min(3, emptyReads + 1);
          timer = setTimeout(poll, Math.min(3000, 750 * 2 ** Math.max(0, emptyReads - 1)));
        }
        void poll();
        return () => { lifetime.abort(); clearTimeout(timer); };
      }, [sessionId, running]);
      const active = running && state?.sessionId === sessionId ? state.active : null;
      const valid = active && Object.hasOwn(labels.en, active.stage);
      const label = !valid ? '' : active.stage === 'load_context' && active.part !== undefined
        ? t('loadContextPart', { part: active.part, total: active.total }) : t(active.stage);
      return h('span', {
        role: 'status',
        'aria-atomic': true,
        style: valid
          ? { minWidth: 0, overflowWrap: 'anywhere', fontSize: 'calc(12px + var(--dsh-content-font-delta-secondary, 0px))' }
          : { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' },
      }, label);
    }

    return {
      inject: ['locale', 'slots'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, labels), 'agy-progress: dictionaries');
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: namespace, order: 2, locale: namespace,
        }, Progress));
      },
    };
  },
});
