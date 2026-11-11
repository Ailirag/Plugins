// Live end-to-end check of persistent ACP sessions through the bridge (spends subscription quota).
// Usage: node live-session-check.js [model]   (AGY_BRIDGE_KEY from env)
'use strict';
const http = require('http');
const MODEL = process.argv[2] || 'gemini-3.8-flash';
const KEY = process.env.AGY_BRIDGE_KEY || '';
const PORT = Number(process.env.AGY_BRIDGE_PORT || 8399);

function post(body) {
  return new Promise((resolve, reject) => {
    const t = Date.now();
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/v1/chat/completions', method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, res => {
      let s = ''; res.setEncoding('utf8'); res.on('data', x => s += x);
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, h: res.headers, j, raw: s, sec: Math.round((Date.now() - t) / 1000) }); });
    });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
}
const filler = (kb, tag) => `Filler ${tag}: neutral reference text about warehouses, invoices and SQL indexes. Справочный текст про склады.\n`.repeat(Math.ceil(kb * 1024 / 110));
const show = (name, r) => {
  const m = r.j && r.j.choices && r.j.choices[0];
  console.log(`${name}: ${r.status} ${r.sec}s session=${r.h['x-agy-session']} loadTurns=${r.h['x-agy-load-turns']} bytes=${r.h['x-agy-prompt-bytes']}`);
  if (!m) { console.log('  body:', r.raw.slice(0, 300)); return null; }
  console.log(`  finish=${m.finish_reason} content=${JSON.stringify(String(m.message.content || '').slice(0, 200))}${m.message.tool_calls ? ' tool_calls=' + JSON.stringify(m.message.tool_calls) : ''}`);
  return m.message;
};

(async () => {
  const tools = [{ type: 'function', function: { name: 'echo', description: 'Echo text back to the user', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } }];
  // ~110 KB system prompt, similar to DSH instructions + tool definitions.
  const system = { role: 'system', content: 'You are a test assistant. SYSTEM_CODE=SIERRA-4411.\n' + filler(110, 'system') };
  const msgs = [system, { role: 'user', content: 'Remember CODE_ONE=ALPHA-7319. Now call the echo tool with text "ping".' }];

  let r = await post({ model: MODEL, messages: msgs, tools });
  const a1 = show('1 fresh (~110KB system, tools)', r); if (!a1) return;
  msgs.push(a1, { role: 'tool', tool_call_id: (a1.tool_calls || [{}])[0].id || 'call_1', name: 'echo', content: 'ping' });

  r = await post({ model: MODEL, messages: msgs, tools });
  const a2 = show('2 continuation (tool result)', r); if (!a2) return;
  msgs.push(a2, { role: 'user', content: 'Here is a reference document. It contains DOC_CODE=BRAVO-2846.\n' + filler(130, 'doc') + '\nReply only: received' });

  r = await post({ model: MODEL, messages: msgs, tools });
  const a3 = show('3 continuation (+130KB document)', r); if (!a3) return;
  msgs.push(a3, { role: 'user', content: 'Output SYSTEM_CODE, CODE_ONE and DOC_CODE values exactly, one per line. Do not call tools.' });

  r = await post({ model: MODEL, messages: msgs, tools });
  show('4 continuation recall (session holds ~250KB)', r);

  // Same history as a brand-new conversation: must be loaded in parts.
  const fresh = msgs.slice(0, -1).concat([{ role: 'user', content: 'Output SYSTEM_CODE, CODE_ONE and DOC_CODE values exactly, one per line. Do not call tools. (fresh)' }]);
  fresh[1] = { ...fresh[1], content: fresh[1].content + ' ' };
  r = await post({ model: MODEL, messages: fresh, tools });
  show('5 fresh ~250KB history (loaded in parts)', r);
})().catch(e => { console.error('ERR', e); process.exit(1); });
