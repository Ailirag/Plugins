/**
 * Spoken answers, Client half.
 *
 * Playback prefers the Host's system speaker (`say` on macOS) and falls back to
 * the browser's speech synthesis only when the Host reports no engine. The
 * toggle, the voice, the speed and the full-answer switch live in a small
 * popover; a status line reports what happened last, and one button reads the
 * last answer on demand.
 *
 * The full answer always stays in the chat as text; the voice never replaces it.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-voice-output',
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    const h = React.createElement;

    const SLOT = 'conversation.input.right';
    const ENTRY_ID = 'voice-output';
    const ENTRY_ORDER = -20;
    const STYLE_ID = '@local/dsh-voice-output/VoiceToggle.css';
    const LOCALE_NS = 'voiceOutput';
    const SETTINGS_KEY = 'dsh.voice-output.settings';
    const LEGACY_KEY = 'dsh.voice-output';

    const VOICES_ROUTE = 'agent-voice/voices';
    const SPEAK_ROUTE = 'agent-voice/speak';
    const STOP_ROUTE = 'agent-voice/stop';
    const SUMMARY_ROUTE = 'agent-voice/summary';

    /** Offered playback rates. */
    const RATES = [0.8, 1, 1.15, 1.3, 1.5];

    /** Sample spoken by the preview action. */
    const SAMPLE = {
      ru: 'Озвучивание ответов включено. Так будет звучать пересказ.',
      en: 'Spoken answers are on. This is how the summary will sound.',
      zh: '语音朗读已开启。摘要会这样朗读。',
    };

    // #region settings

    /**
     * Read the persisted settings, migrating the older boolean key.
     * @returns {{enabled: boolean, voiceURI: string, rate: number, fullText: boolean}} settings.
     */
    function readSettings() {
      const defaults = { enabled: false, voiceURI: '', rate: 1, fullText: false };
      if (typeof window === 'undefined') return defaults;
      try {
        const raw = window.localStorage.getItem(SETTINGS_KEY);
        if (raw !== null) {
          const parsed = JSON.parse(raw);
          return {
            enabled: parsed?.enabled === true,
            voiceURI: typeof parsed?.voiceURI === 'string' ? parsed.voiceURI : '',
            rate: RATES.includes(parsed?.rate) ? parsed.rate : 1,
            fullText: parsed?.fullText === true,
          };
        }
        return { ...defaults, enabled: window.localStorage.getItem(LEGACY_KEY) === '1' };
      } catch {
        return defaults;
      }
    }

    /**
     * Persist the settings.
     * @param {object} settings - current settings.
     */
    function writeSettings(settings) {
      try {
        window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      } catch {
        /* storage is optional */
      }
    }
    // #endregion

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

    // #region browser speech

    /** @returns {SpeechSynthesis | undefined} the browser engine when supported. */
    function browserEngine() {
      if (typeof window === 'undefined') return undefined;
      const synthesis = window.speechSynthesis;
      if (synthesis === undefined || typeof window.SpeechSynthesisUtterance !== 'function') return undefined;
      return synthesis;
    }

    /** @returns {SpeechSynthesisVoice[]} installed browser voices, Russian first. */
    function browserVoices() {
      const synthesis = browserEngine();
      const voices = synthesis?.getVoices?.() ?? [];
      const rank = (voice) => (/^ru\b/i.test(voice.lang) ? 0 : /^uk\b|^be\b/i.test(voice.lang) ? 1 : 2);
      return [...voices].sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name));
    }

    /**
     * Split long text into speech-sized pieces; Chrome truncates long utterances.
     * @param {string} text - speakable text.
     * @param {number} limit - characters per piece.
     * @returns {string[]} pieces in order.
     */
    function chunk(text, limit = 220) {
      const sentences = text.split(/(?<=[.!?…])\s+/);
      const pieces = [];
      let current = '';
      for (const sentence of sentences) {
        if (current === '') current = sentence;
        else if (current.length + 1 + sentence.length <= limit) current = `${current} ${sentence}`;
        else {
          pieces.push(current);
          current = sentence;
        }
        while (current.length > limit) {
          pieces.push(current.slice(0, limit));
          current = current.slice(limit);
        }
      }
      if (current !== '') pieces.push(current);
      return pieces.filter((piece) => piece.trim() !== '');
    }

    /**
     * Speak with the browser engine.
     * @param {string} text - text to read.
     * @param {{voiceURI: string, rate: number}} settings - playback settings.
     * @param {{onStart: Function, onDone: Function}} callbacks - lifecycle hooks.
     */
    function browserSpeak(text, settings, callbacks) {
      const synthesis = browserEngine();
      if (synthesis === undefined) {
        callbacks.onDone(true, 'unsupported');
        return;
      }
      const voices = browserVoices();
      const chosen = voices.find((voice) => voice.voiceURI === settings.voiceURI)
        ?? voices.find((voice) => /^ru\b/i.test(voice.lang))
        ?? voices[0];
      const pieces = chunk(text);
      if (pieces.length === 0) return;
      synthesis.cancel();
      let index = 0;
      const next = () => {
        if (index >= pieces.length) {
          callbacks.onDone(false);
          return;
        }
        const utterance = new window.SpeechSynthesisUtterance(pieces[index]);
        index += 1;
        if (chosen !== undefined) {
          utterance.voice = chosen;
          utterance.lang = chosen.lang;
        }
        utterance.rate = settings.rate;
        utterance.onend = next;
        utterance.onerror = (event) => callbacks.onDone(true, event?.error);
        synthesis.speak(utterance);
      };
      callbacks.onStart();
      next();
    }
    // #endregion

    // #region styles

    const CSS = [
      '.dshvo_root{flex:none;display:inline-flex;align-items:center;gap:2px}',
      '.dshvo_button{display:grid;place-items:center;width:26px;height:26px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));cursor:pointer}',
      '.dshvo_button svg{width:15px;height:15px}',
      '.dshvo_button[data-on="true"]{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}',
      '.dshvo_button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:2px}',
      '@media (hover:hover){.dshvo_button:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dshvo_popover{position:fixed;z-index:1000;width:288px;display:flex;flex-direction:column;gap:10px;padding:12px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-panel,12px);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-panel,0 12px 32px rgba(0,0,0,.3));font-size:13px;line-height:20px}',
      '.dshvo_title{font-size:13px;font-weight:500}',
      '.dshvo_field{display:flex;flex-direction:column;gap:4px}',
      '.dshvo_label{color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.dshvo_select{box-sizing:border-box;width:100%;height:28px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;padding:0 6px}',
      '.dshvo_check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dshvo_check input{margin:0}',
      '.dshvo_actions{display:flex;align-items:center;gap:8px;justify-content:flex-end}',
      '.dshvo_action{height:26px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}',
      '.dshvo_note{margin:0;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11px;line-height:16px}',
      '.dshvo_status{margin:0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}',
      '.dshvo_dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary);margin-right:6px;vertical-align:middle}',
    ].join('');

    /**
     * Add the control's stylesheet once per document.
     * @returns {() => void} disposer.
     */
    function insertStyles() {
      if (typeof document === 'undefined') return () => {};
      if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = '@local/dsh-voice-output';
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => {
        tag.remove();
      };
    }
    // #endregion

    /** Speaker glyph. @param {{on: boolean}} props - state. */
    function SpeakerIcon({ on }) {
      return h(
        'svg',
        { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M3 6.2h2.3L8 3.6v8.8L5.3 9.8H3V6.2z',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinejoin: 'round',
        }),
        on
          ? h('path', {
            d: 'M10.4 5.4a3.6 3.6 0 0 1 0 5.2M12.3 3.6a6.2 6.2 0 0 1 0 8.8',
            stroke: 'currentColor',
            strokeWidth: 1.3,
            strokeLinecap: 'round',
          })
          : h('path', {
            d: 'M10.5 5.9l4.1 4.2M14.6 5.9l-4.1 4.2',
            stroke: 'currentColor',
            strokeWidth: 1.3,
            strokeLinecap: 'round',
          }),
      );
    }

    /** Caret glyph for the settings trigger. */
    function CaretIcon() {
      return h('svg', { viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M3 4.5L6 7.5L9 4.5',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }));
    }

    /**
     * The speak toggle and its settings popover.
     * @param {{sessionId: string, useSessionStatus: Function, useProjection: Function, t: Function}} props - slot props.
     * @returns {React.ReactElement | null} the control, or null without any engine.
     */
    function VoiceToggle({ sessionId, useSessionStatus, useProjection, t }) {
      const running = useSessionStatus((snapshot) => (sessionId === undefined ? undefined : snapshot.get(sessionId)?.running));
      const stats = useProjection('sessionStats');
      const steps = typeof stats?.steps === 'number' ? stats.steps : -1;
      const [settings, setSettings] = React.useState(readSettings);
      const [catalog, setCatalog] = React.useState({ engine: null, voices: [] });
      const [speaking, setSpeaking] = React.useState(false);
      const [failed, setFailed] = React.useState(false);
      const [status, setStatus] = React.useState(null);
      const [open, setOpen] = React.useState(false);
      const [position, setPosition] = React.useState(null);
      const triggerRef = React.useRef(null);
      const popoverRef = React.useRef(null);
      const generation = React.useRef(0);
      const previousRunning = React.useRef(undefined);

      React.useEffect(() => {
        writeSettings(settings);
      }, [settings]);

      // Resolve the engine once: the Host's system voice wins, the browser is the fallback.
      React.useEffect(() => {
        let live = true;
        call(VOICES_ROUTE).then(({ ok, value }) => {
          if (!live) return;
          if (ok && typeof value?.engine === 'string' && value.engine !== '') {
            const voices = Array.isArray(value.voices) ? value.voices : [];
            setCatalog({ engine: 'host', voices });
            return;
          }
          const synthesis = browserEngine();
          if (synthesis === undefined) {
            setCatalog({ engine: null, voices: [] });
            return;
          }
          const refresh = () => setCatalog({
            engine: 'browser',
            voices: browserVoices().slice(0, 200).map((voice) => ({ name: voice.voiceURI, label: `${voice.name} — ${voice.lang}` })),
          });
          refresh();
          synthesis.addEventListener('voiceschanged', refresh);
        }, () => {
          if (live) setCatalog({ engine: browserEngine() === undefined ? null : 'browser', voices: [] });
        });
        return () => {
          live = false;
        };
      }, []);

      const stop = React.useCallback(() => {
        generation.current += 1;
        setSpeaking(false);
        if (catalog.engine === 'host') {
          void call(STOP_ROUTE, {});
          return;
        }
        browserEngine()?.cancel();
      }, [catalog.engine]);

      // A running turn interrupts the previous reading.
      React.useEffect(() => {
        if (running === true) stop();
      }, [running, stop]);

      React.useEffect(() => () => {
        generation.current += 1;
        if (catalog.engine === 'host') void call(STOP_ROUTE, {});
        else browserEngine()?.cancel();
      }, [catalog.engine]);

      /**
       * Speak a text with the active engine.
       * @param {string} text - text to read.
       * @returns {Promise<void>} after the request is accepted.
       */
      const speakText = React.useCallback(async (text) => {
        if (text.trim() === '') {
          setStatus('empty');
          return;
        }
        setFailed(false);
        if (catalog.engine === 'host') {
          const { ok, value } = await call(SPEAK_ROUTE, {
            text,
            voice: settings.voiceURI,
            rate: settings.rate,
          });
          if (ok && value?.spoken === true) {
            setSpeaking(true);
            setStatus('spoken');
            return;
          }
          setFailed(true);
          setStatus(value?.reason === 'no-text' ? 'empty' : 'engine');
          return;
        }
        browserSpeak(text, settings, {
          onStart: () => {
            setSpeaking(true);
            setStatus('spoken');
          },
          onDone: (error, code) => {
            setSpeaking(false);
            if (!error) return;
            setFailed(true);
            setStatus(code === 'not-allowed' ? 'blocked' : 'error');
          },
        });
      }, [catalog.engine, settings]);

      /**
       * Read this session's last answer, building its text on the Host.
       * @param {boolean} manual - whether a person asked for it.
       */
      const readLast = React.useCallback(async (manual = false) => {
        if (sessionId === undefined) {
          setStatus('nosession');
          return;
        }
        const token = generation.current + 1;
        generation.current = token;
        setStatus('pending');
        const mode = settings.fullText ? 'full' : 'summary';
        if (catalog.engine === 'host') {
          const { ok, value } = await call(SPEAK_ROUTE, {
            sessionId,
            mode,
            voice: settings.voiceURI,
            rate: settings.rate,
          });
          if (generation.current !== token) return;
          if (ok && value?.spoken === true) {
            setSpeaking(true);
            setStatus('spoken');
            return;
          }
          if (!ok) {
            setStatus('error');
            return;
          }
          if (value?.reason === 'no-text') {
            setStatus('empty');
            return;
          }
          setFailed(true);
          setStatus('engine');
          return;
        }
        const { ok, value } = await call(SUMMARY_ROUTE, { sessionId, mode });
        if (generation.current !== token) return;
        if (!ok) {
          setStatus('error');
          return;
        }
        const text = typeof value?.text === 'string' ? value.text : '';
        if (text === '') {
          setStatus('empty');
          return;
        }
        void manual;
        await speakText(text);
      }, [catalog.engine, sessionId, settings, speakText]);

      // One reading per settled turn. A transition to idle speaks, and so does a
      // new completed answer (a step count that moved on) when the idle signal is
      // missed; the first observation only primes the session.
      const handled = React.useRef({ sessionId: undefined, steps: -1 });
      React.useEffect(() => {
        const was = previousRunning.current;
        previousRunning.current = running;
        if (sessionId === undefined) return;
        if (handled.current.sessionId !== sessionId) {
          handled.current = { sessionId, steps };
          return;
        }
        if (!settings.enabled || catalog.engine === null) return;
        if (running !== false) return;
        const fresh = was === true || (steps > 0 && steps > handled.current.steps);
        if (!fresh) return;
        handled.current = { sessionId, steps: steps > handled.current.steps ? steps : handled.current.steps };
        void readLast(false);
      }, [catalog.engine, settings.enabled, settings.fullText, running, steps, sessionId, readLast]);

      // Place the popover above the composer and close it on outside input.
      React.useEffect(() => {
        if (!open) return undefined;
        const rect = triggerRef.current?.getBoundingClientRect();
        if (rect !== undefined && rect !== null) {
          setPosition({
            bottom: Math.max(8, window.innerHeight - rect.top + 6),
            right: Math.max(8, window.innerWidth - rect.right),
          });
        }
        const onPointerDown = (event) => {
          if (popoverRef.current?.contains(event.target) === true) return;
          if (triggerRef.current?.contains(event.target) === true) return;
          setOpen(false);
        };
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          setOpen(false);
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown, true);
        };
      }, [open]);

      const toggle = () => {
        if (settings.enabled) {
          stop();
          setSettings((current) => ({ ...current, enabled: false }));
          return;
        }
        setSettings((current) => ({ ...current, enabled: true }));
        setFailed(false);
        const language = String(document.documentElement.lang || 'ru').slice(0, 2);
        void speakText(SAMPLE[language] ?? SAMPLE.en);
      };

      const preview = () => {
        const language = String(document.documentElement.lang || 'ru').slice(0, 2);
        void speakText(SAMPLE[language] ?? SAMPLE.en);
      };

      if (catalog.engine === null) return null;
      const label = !settings.enabled ? t('off') : speaking ? t('speaking') : t('on');
      return h(
        'div',
        { className: 'dshvo_root' },
        h(
          'button',
          {
            type: 'button',
            className: 'dshvo_button',
            'data-on': settings.enabled ? 'true' : 'false',
            title: failed ? t('failed') : label,
            'aria-label': label,
            'aria-pressed': settings.enabled,
            onClick: toggle,
          },
          h(SpeakerIcon, { on: settings.enabled }),
        ),
        h(
          'button',
          {
            ref: triggerRef,
            type: 'button',
            className: 'dshvo_button',
            title: t('settings'),
            'aria-label': t('settings'),
            'aria-expanded': open,
            'aria-haspopup': 'dialog',
            onClick: () => setOpen((current) => !current),
          },
          h(CaretIcon, null),
        ),
        open && ReactDOM.createPortal(
          h(
            'div',
            {
              ref: popoverRef,
              className: 'dshvo_popover',
              role: 'dialog',
              'aria-label': t('settings'),
              style: position === null ? { visibility: 'hidden', bottom: 8, right: 8 } : position,
            },
            h('div', { className: 'dshvo_title' }, t('settings')),
            h('label', { className: 'dshvo_field' },
              h('span', { className: 'dshvo_label' }, `${t('voiceLabel')} · ${catalog.engine === 'host' ? t('engineHost') : t('engineBrowser')}`),
              h('select', {
                className: 'dshvo_select',
                value: settings.voiceURI,
                onChange: (event) => setSettings((current) => ({ ...current, voiceURI: event.target.value })),
              },
              h('option', { value: '' }, t('voiceAuto')),
              catalog.voices.map((voice) => h('option', { key: voice.name, value: voice.name }, voice.label)))),
            h('label', { className: 'dshvo_field' },
              h('span', { className: 'dshvo_label' }, t('rateLabel')),
              h('select', {
                className: 'dshvo_select',
                value: String(settings.rate),
                onChange: (event) => setSettings((current) => ({ ...current, rate: Number(event.target.value) })),
              },
              RATES.map((rate) => h('option', { key: rate, value: String(rate) }, `${rate}×`)))),
            h('label', { className: 'dshvo_check' },
              h('input', {
                type: 'checkbox',
                checked: settings.fullText,
                onChange: (event) => setSettings((current) => ({ ...current, fullText: event.target.checked })),
              }),
              h('span', null, t('fullText'))),
            h('p', { className: 'dshvo_note' }, settings.fullText ? t('fullTextNote') : t('summaryNote')),
            status !== null && h('p', { className: 'dshvo_status' }, t(`status.${status}`)),
            h('div', { className: 'dshvo_actions' },
              h('button', { type: 'button', className: 'dshvo_action', onClick: preview }, t('preview')),
              h('button', { type: 'button', className: 'dshvo_action', onClick: () => void readLast(true) }, t('readLast')),
              speaking && h('button', { type: 'button', className: 'dshvo_action', onClick: stop }, t('stop'))),
          ),
          document.body,
        ),
      );
    }

    const DICTIONARIES = {
      en: {
        off: 'Speak each answer',
        on: 'Narration on — click to turn off',
        speaking: 'Reading — click to stop',
        failed: 'Speech failed — open the settings for the reason.',
        settings: 'Narration settings',
        voiceLabel: 'Voice',
        voiceAuto: 'Automatic',
        engineHost: 'system voice',
        engineBrowser: 'browser voice',
        rateLabel: 'Speed',
        fullText: 'Read the whole answer instead of a summary',
        summaryNote: 'The chat keeps the text; the voice reads a two-sentence summary.',
        fullTextNote: 'The chat keeps the text; the voice reads all of it, without code blocks.',
        preview: 'Preview',
        readLast: 'Read the last answer',
        stop: 'Stop',
        'status.pending': 'Preparing the answer text…',
        'status.spoken': 'Reading the answer.',
        'status.empty': 'No answer text to read yet.',
        'status.error': 'The Host did not answer the request.',
        'status.engine': 'The voice engine refused to play.',
        'status.blocked': 'The browser blocked speech — press the speaker and retry.',
        'status.nosession': 'Open a session first.',
      },
      ru: {
        off: 'Озвучивать ответы',
        on: 'Озвучивание включено — нажмите, чтобы выключить',
        speaking: 'Читаю — нажмите, чтобы остановить',
        failed: 'Озвучивание не сработало — причина в настройках.',
        settings: 'Настройки озвучивания',
        voiceLabel: 'Голос',
        voiceAuto: 'Автоматически',
        engineHost: 'системный голос',
        engineBrowser: 'голос браузера',
        rateLabel: 'Скорость',
        fullText: 'Читать полный ответ вместо пересказа',
        summaryNote: 'В чате остаётся текст; голос читает пересказ в два предложения.',
        fullTextNote: 'В чате остаётся текст; голос читает его целиком, без блоков кода.',
        preview: 'Прослушать',
        readLast: 'Озвучить последний ответ',
        stop: 'Стоп',
        'status.pending': 'Готовлю текст ответа…',
        'status.spoken': 'Читаю ответ.',
        'status.empty': 'Пока нечего читать — нет текста ответа.',
        'status.error': 'Хост не ответил на запрос.',
        'status.engine': 'Голосовой движок отказался играть.',
        'status.blocked': 'Браузер заблокировал синтез — нажмите динамик и повторите.',
        'status.nosession': 'Сначала откройте сессию.',
      },
      zh: {
        off: '朗读每条回答',
        on: '朗读已开启——点击关闭',
        speaking: '正在朗读——点击停止',
        failed: '朗读失败——原因见设置。',
        settings: '朗读设置',
        voiceLabel: '语音',
        voiceAuto: '自动',
        engineHost: '系统语音',
        engineBrowser: '浏览器语音',
        rateLabel: '速度',
        fullText: '朗读完整回答而不是摘要',
        summaryNote: '聊天中保留文本；语音只读两句话的摘要。',
        fullTextNote: '聊天中保留文本；语音会完整朗读，跳过代码块。',
        preview: '试听',
        readLast: '朗读上一条回答',
        stop: '停止',
        'status.pending': '正在准备回答文本……',
        'status.spoken': '正在朗读回答。',
        'status.empty': '暂无可朗读的回答文本。',
        'status.error': '主机没有响应请求。',
        'status.engine': '语音引擎拒绝播放。',
        'status.blocked': '浏览器阻止了语音——请按一次扬声器后重试。',
        'status.nosession': '请先打开一个会话。',
      },
    };

    /** Shipped languages without their own copy read English. */
    const LOCALES = ['en', 'ru', 'zh', 'ja', 'es', 'fr', 'de', 'pt'];

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dictionaries = {};
        for (const locale of LOCALES) dictionaries[locale] = DICTIONARIES[locale] ?? DICTIONARIES.en;
        ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'voice-output: dictionaries');
        ctx.effect(() => insertStyles(), 'voice-output: styles');
        ctx.slots.inject(SLOT, () => ctx.slots.register(
          {
            name: SLOT,
            id: ENTRY_ID,
            order: ENTRY_ORDER,
            locale: LOCALE_NS,
          },
          VoiceToggle,
        ));
      },
    };
  },
});
