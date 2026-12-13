import { watch, converse } from './dialog.js';
import { audio } from './audio.js';

const React = require('react');
const h = React.createElement;

function createPanel() {
  const box = document.createElement('aside');
  box.setAttribute('aria-label', 'Голосовой диалог');
  const root = box.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' +
    ':host{position:fixed;top:52px;right:18px;z-index:10000;font:13px/1.45 system-ui;color-scheme:light dark}' +
    'section{max-width:min(340px,80vw);padding:13px 15px;border-radius:16px;background:light-dark(#fff,#212326);color:light-dark(#232627,#f3f5f6);box-shadow:0 6px 26px #0002;border:1px solid #8884}' +
    'header,footer{display:flex;align-items:center;gap:8px}header{font-weight:600}i{width:9px;height:9px;border-radius:50%;background:#20b28c}' +
    'span{margin-left:auto;color:light-dark(#11604e,#69d8ba)}p{max-height:24vh;overflow:auto;white-space:pre-line;margin:8px 0 12px}' +
    'button{background:#8882;border:0;color:inherit;padding:5px 10px;border-radius:8px;cursor:pointer;font:inherit}button:hover{background:#8884}button:last-child{margin-left:auto}' +
    '</style><section><header><i></i>Диалог<span role="status"></span></header><p></p><footer></footer></section>';
  document.body.append(box);
  return {
    show(title, info, buttons) {
      box.hidden = false;
      root.querySelector('span').textContent = title;
      if (info !== undefined) root.querySelector('p').textContent = info;
      root.querySelector('footer').replaceChildren(...buttons.map(([label, action]) => {
        const button = document.createElement('button');
        button.textContent = label;
        button.onclick = action;
        return button;
      }));
    },
    remove() { box.remove(); }
  };
}

function manager(ctx) {
  let session, panel, context, stop, active, lifetime;
  const listeners = new Set();
  const publish = () => listeners.forEach(f => f());
  function off() {
    lifetime?.abort();
    stop?.();
    active?.abort();
    panel?.remove();
    context?.close().catch(() => {});
    session = panel = context = active = stop = lifetime = undefined;
    publish();
  }
  const done = ['Выключить', off];
  function standby() {
    panel.show('Включён', 'Жду вопроса в выбранном чате. Отвечайте после сигнала. После повтора скажите «Отправить ответ».',
      [['Проверить', test], ['Свернуть', () => panel.remove()], done]);
  }
  function show() {
    panel?.remove();
    panel = createPanel();
  }
  async function run(card, owner, submit) {
    active?.abort();
    const controller = active = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner]);
    show();
    const manual = (reason = 'Ответьте в карточке DSH.') => {
      controller.abort();
      panel.show('Вручную', reason, [
        ['Повторить', () => run(card, owner, submit)], ['Скрыть', () => panel.remove()], done
      ]);
    };
    const cleanup = () => {
      if (active === controller) {
        active = undefined;
        panel?.remove();
      }
    };
    owner.addEventListener('abort', cleanup, { once: true });
    const update = (title, text) => {
      if (!signal.aborted) panel.show(title, text, [card ? ['Вручную', () => manual()] : ['Отмена', standbyTest], done]);
    };
    function standbyTest() { controller.abort(); standby(); }
    try {
      const io = audio(context, signal, update, off);
      const questions = card?.questions ?? [{ id: 'check', question: 'Проверка связи. Скажите любую фразу. В чат ничего не отправится.' }];
      const result = await converse(questions, io, signal);
      signal.throwIfAborted();
      if (!card) {
        panel.show(result ? 'Проверка пройдена' : 'Нет ответа',
          result ? 'Вы сказали «' + result.answers[0].custom + '». В чат ничего не отправлено.' : 'Проверьте микрофон и повторите.',
          [['Ещё раз', test], ['Готово', standby], done]);
      } else if (result) {
        await submit(result);
        cleanup();
      } else {
        try { await io.speak('Ответьте вручную в чате.'); } catch {}
        if (!signal.aborted) manual();
      }
    } catch (error) {
      if (signal.aborted) return;
      const reason = error.name === 'NotAllowedError' ? 'Нет доступа к микрофону.' :
        error.name === 'NotFoundError' ? 'Микрофон не найден.' :
        error.name === 'TimeoutError' ? 'Время ожидания истекло.' : error.message;
      if (card) manual(reason + ' Ответьте в чате.');
      else panel.show('Ошибка', reason, [['Ещё раз', test], done]);
    }
  }
  function test() {
    if (session) run(null, lifetime.signal);
  }
  async function enable(id) {
    off();
    session = id;
    lifetime = new AbortController();
    const { signal } = lifetime;
    publish();
    show();
    panel.show('Подключение…', 'Проверяю локальные модели.', [done]);
    try {
      context = new AudioContext({ sampleRate: 16000 });
      await context.resume();
      await rpc('check', '', signal);
      signal.throwIfAborted();
      standby();
      stop = watch(ctx.uiSession.sessionStatus, id, run);
    } catch (error) {
      if (!signal.aborted) {
        off();
        show();
        panel.show('Не включён', error.message, [['Повторить', () => enable(id)], ['Закрыть', off]]);
      }
    }
  }
  function Toggle({ sessionId }) {
    const current = React.useSyncExternalStore(subscribe, () => session);
    const enabled = !!current && current === sessionId;
    const label = enabled ? 'Выключить голосовой диалог' : current ?
      'Перенести голосовой диалог в этот чат' : 'Включить голосовой диалог в этом чате';
    return h('button', {
      type: 'button', title: sessionId ? label : 'Сначала откройте чат', 'aria-label': label,
      'aria-pressed': enabled, disabled: !sessionId,
      onClick: () => enabled ? off() : enable(sessionId),
      style: { display:'inline-flex', alignItems:'center', gap:'4px', border:0, borderRadius:'12px',
        color:enabled ? 'light-dark(#126b57,#7ae5c1)' : 'inherit', background:enabled ? '#20b28c20' : 'transparent',
        padding:'5px 7px', cursor:'pointer', fontSize:'12px', whiteSpace:'nowrap' }
    }, h('svg', { width:17, height:17, viewBox:'0 0 24 24', fill:'none', stroke:'currentColor',
      strokeWidth:2, strokeLinecap:'round', 'aria-hidden':true },
      h('path',{ d:'M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4' })), 'Диалог');
  }
  function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  return { Toggle, off };
}

const plugin = {
  inject: ['slots', 'uiSession'],
  apply(ctx) {
    const control = manager(ctx);
    ctx.effect(() => control.off, 'voice-dialog: stop');
    const name = 'conversation.input.right';
    ctx.slots.inject(name, () => ctx.slots.register({ name, id:'voice-dialog', order:-21 }, control.Toggle));
  }
};
