async function rpc(action, body, signal) {
  const response = await fetch('/voice-dialog/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-DSH-Dialog': '1' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(32000)]), body
  });
  if (!response.ok) throw Error(response.status === 409 ? 'Голосовой модуль занят' :
    'Недоступен ' + ({ check: 'Piper или GigaAM', say: 'Piper', listen: 'GigaAM' })[action]);
  return response;
}

// Frames are 32 ms at 16 kHz. Keep pre-roll, wait out short pauses, bound silence and speech.
export function detector() {
  const frames = [];
  let floor = 0.003, rise = 0, quiet = 0, heard = false, total = 0;
  return frame => {
    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    const level = Math.sqrt(energy / frame.length);
    const loud = level > Math.max(0.008, floor * (heard ? 2 : 3.2));
    total++;
    frames.push(frame.slice());
    if (!heard) {
      if (!loud) floor = 0.94 * floor + 0.06 * level;
      if (frames.length > 12) frames.shift();
      rise = loud ? rise + 1 : Math.max(0, rise-1);
      if (rise >= 3) heard = true;
      if (!heard && total >= 625) return null;
    } else {
      quiet = loud ? 0 : quiet + 1;
      if (frames.length >= 938) return null;
      if (quiet >= 32) {
        const pcm = new Int16Array(frames.length * frame.length);
        let at = 0;
        for (const chunk of frames) for (const x of chunk) pcm[at++] = Math.round(Math.max(-1, Math.min(1, x)) * 32767);
        return pcm;
      }
    }
  };
}

function bounded(signal, start) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve().then(start).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

async function record(context, signal, update) {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(55000)]);
  const close = stream => stream.getTracks().forEach(t => t.stop());
  update('Доступ к микрофону…');
  const media = navigator.mediaDevices.getUserMedia({ audio: {
    channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true
  }});
  media.then(stream => { if (limit.aborted) close(stream); }, () => {});
  const stream = await bounded(limit, () => media);
  let input, processor;
  try {
    limit.throwIfAborted();
    input = context.createMediaStreamSource(stream);
    // Chromium's fixed-size processor gives the VAD its frame clock even in a hidden window.
    processor = context.createScriptProcessor(512, 1, 1);
    const detect = detector();
    const cue = context.createOscillator();
    const volume = context.createGain();
    const now = context.currentTime;
    cue.frequency.value = 880;
    volume.gain.setValueAtTime(0, now);
    volume.gain.linearRampToValueAtTime(0.055, now + 0.012);
    volume.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);
    cue.connect(volume).connect(context.destination);
    cue.start(now);
    cue.stop(now + 0.1);
    return await bounded(limit, () => new Promise((resolve, reject) => {
      stream.getAudioTracks()[0].onended = () => reject(Error('Микрофон отключён'));
      processor.onaudioprocess = event => {
        if (context.currentTime - now < 0.17) return;
        const pcm = detect(event.inputBuffer.getChannelData(0));
        if (pcm !== undefined) resolve(pcm);
      };
      input.connect(processor);
      processor.connect(context.destination);
      update('Слушаю…');
    }));
  } finally {
    if (processor) processor.onaudioprocess = null;
    input?.disconnect();
    processor?.disconnect();
    close(stream);
  }
}

export function audio(context, signal, update, off) {
  return {
    off,
    async speak(text) {
      update('Озвучиваю', text);
      const response = await rpc('say', text, signal);
      const buffer = await context.decodeAudioData(await response.arrayBuffer());
      signal.throwIfAborted();
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      try {
        await bounded(AbortSignal.any([signal, AbortSignal.timeout(180000)]), () =>
          new Promise(resolve => { source.onended = resolve; source.start(); }));
      } finally {
        source.stop();
        source.disconnect();
      }
    },
    async listen() {
      const pcm = await record(context, signal, update);
      if (!pcm) return '';
      update('Распознаю…');
      const result = await rpc('listen', pcm, signal);
      return (await result.json()).text;
    }
  };
}
