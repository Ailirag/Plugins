export function normalize(text) {
  return text.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\d]+/gu, ' ').trim();
}

const numerals = [
  'один первый первая первое', 'два второй вторая второе', 'три третий третья третье',
  'четыре четвертый четвертая четвертое', 'пять пятый пятая пятое', 'шесть шестой шестая шестое',
  'семь седьмой седьмая седьмое', 'восемь восьмой восьмая восьмое', 'девять девятый девятая девятое',
  'десять десятый десятая десятое'
];

function choice(options, text) {
  const match = options.filter(o => normalize(o.label) === text);
  if (match.length === 1) return match[0].label;
  const word = text.replace(/^(?:вариант|номер) /, '').replace(/ вариант$/, '');
  const index = numerals.findIndex((line, i) => line.split(' ').includes(word) || String(i+1) === word);
  return options[index]?.label;
}

export function parseAnswer(q, raw) {
  const text = normalize(raw);
  if (!text) return;
  const options = q.options ?? [];
  const exact = choice(options, text);
  if (exact) return { id: q.id, selected: [exact] };
  const labels = text.split(/ и /).map(t => choice(options, t));
  if (q.multiSelect && labels.every(Boolean)) return { id: q.id, selected: [...new Set(labels)] };
  if (options.length && /^(вариант|номер) | вариант$|^\d+$/.test(text)) return;
  return { id: q.id, selected: [], custom: raw.trim() };
}

export function eligible(card) {
  return card?.kind === 'question' && !card.review && typeof card.answer === 'function' &&
    typeof card.getSnapshot === 'function' && typeof card.subscribe === 'function' &&
    card.questions?.length > 0 && card.questions.every(q =>
      !q.intent && !q.detail &&
      (q.options?.length ?? 0) <= 10 && typeof q.question === 'string' &&
      promptFor(q).length <= 1200 && !/https?:\/\/|\x60\x60\x60|парол|секрет|токен|api[ _-]?key|password/i.test(promptFor(q)));
}

function promptFor(q) {
  const options = (q.options ?? []).map((o,i) =>
    (i + 1) + '. ' + o.label + (o.description ? '. ' + o.description : '')).join('. ');
  return [q.question, options, q.multiSelect ? 'Можно назвать несколько номеров через «и».' : ''].filter(Boolean).join(' ');
}

export function live(card) {
  const snap = card.getSnapshot();
  return !snap.closed && snap.channel === 'waterfall' && snap.state === 'open' && snap.waitState !== 'editing';
}

export async function converse(questions, io, signal) {
  const answers = [];
  async function hear(prompt) {
    signal.throwIfAborted();
    await io.speak(prompt);
    signal.throwIfAborted();
    const raw = await io.listen();
    signal.throwIfAborted();
    const cmd = normalize(raw);
    if (['отмена', 'вручную', 'отменить', 'стоп'].includes(cmd)) return null;
    if (['выключи диалог', 'выключить диалог'].includes(cmd)) {
      io.off();
      return null;
    }
    return { raw, cmd };
  }
  for (const [i, q] of questions.entries()) {
    const prompt = (questions.length > 1 ? 'Вопрос ' + (i+1) + '. ' : '') + promptFor(q);
    let answer, missed = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      const phrase = await hear(prompt);
      if (!phrase) return;
      if (!phrase.cmd && ++missed >= 2) return;
      if (['повтори', 'повторить', 'повтори вопрос', 'отправить ответ'].includes(phrase.cmd)) continue;
      const draft = parseAnswer(q, phrase.raw);
      if (!draft) continue;
      const readback = draft.custom ?? draft.selected.join(', ');
      if (readback.length > 950) return;
      const confirm = i + 1 === questions.length ? 'отправить ответ' : 'дальше';
      for (let retry = 0; retry < 2; retry++) {
        const response = await hear('Я услышала. ' + readback + '. Скажите «' + confirm + '», «заново» или «вручную».');
        if (!response) return;
        if (response.cmd === confirm) {
          answer = draft;
          break;
        }
        if (['заново', 'повтори вопрос', 'записать заново', 'повтори'].includes(response.cmd)) break;
        if (retry === 1) return;
      }
      if (answer) break;
    }
    if (!answer) return;
    answers.push(answer);
  }
  return { answers };
}

// One subscription survives composer replacement, focus loss and window minimization.
export function watch(status, id, run) {
  let card, unsubscribe, controller, started = false, disposed = false;
  function refresh() {
    if (disposed) return;
    const next = status.getSnapshot().get(id)?.pendingInteraction;
    if (next !== card) {
      controller?.abort();
      unsubscribe?.();
      card = next;
      started = false;
      unsubscribe = eligible(card) && card.sessionId === id ? card.subscribe(refresh) : undefined;
    }
    if (!unsubscribe || !live(card)) {
      controller?.abort();
      return;
    }
    if (started) return;
    started = true;
    controller = new AbortController();
    const current = card;
    const signal = controller.signal;
    if (current.getSnapshot().countdown) current.takeTime?.();
    if (!signal.aborted) run(current, signal, async result => {
      if (result && !signal.aborted && current === card && live(current)) await current.answer(result);
    });
  }
  const stop = status.subscribe(refresh);
  refresh();
  return () => { disposed = true; stop(); unsubscribe?.(); controller?.abort(); };
}
