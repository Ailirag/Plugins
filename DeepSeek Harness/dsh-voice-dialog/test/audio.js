import { engines } from '../index.js';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
const voice = engines();
await voice.check();
for (const [phrase, expected] of [['Второй вариант', /второй вариант/i], ['Отправить ответ', /отправить ответ/i]]) {
  const wav = await voice.say(phrase);
  const result = spawnSync('ffmpeg', ['-loglevel','error','-i','pipe:0','-ar','16000','-ac','1','-f','s16le','pipe:1'], { input: wav });
  assert.equal(result.status, 0, result.stderr?.toString());
  // Match the pre-roll and trailing silence of the microphone detector.
  const pcm = Buffer.concat([Buffer.alloc(9 * 1024), result.stdout, Buffer.alloc(32 * 1024)]);
  const text = await voice.recognize(pcm);
  console.log(phrase, '→', text);
  assert.match(text, expected);
}
voice.dispose();
