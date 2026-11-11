// Probe: does one agy ACP session hold more than the single-message limit across turns,
// and is the limit per text block or per message? Usage: node acp-probe.js <model>
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const readline = require('readline');

const AGY = process.env.AGY_EXE || (process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
  : 'agy');
const MODEL = process.argv[2] || 'gemini-3.8-flash';
const WORK = path.join(os.tmpdir(), 'agy-bridge-workspace');
fs.mkdirSync(WORK, { recursive: true });

function filler(kb, tag) {
  const line = `Filler ${tag}: neutral text about warehouses, invoices and SQL indexes. Строка-заполнитель про склады.\n`;
  return line.repeat(Math.ceil(kb * 1024 / Buffer.byteLength(line)));
}

class Acp {
  constructor() {
    this.p = spawn(AGY, ['acp', '--stdio', '--sandbox'], { cwd: WORK, stdio: ['pipe', 'pipe', 'pipe'] });
    this.id = 1; this.pending = new Map(); this.text = '';
    readline.createInterface({ input: this.p.stdout }).on('line', l => {
      let m; try { m = JSON.parse(l); } catch { return; }
      if (m.method && m.id !== undefined) { this.send({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'cancelled' } } }); return; }
      if (m.method) { const u = (m.params || {}).update || {}; if (u.sessionUpdate === 'agent_message_chunk' && u.content) this.text += u.content.text || ''; return; }
      const pr = this.pending.get(m.id); if (pr) { this.pending.delete(m.id); m.error ? pr.rej(new Error(JSON.stringify(m.error))) : pr.res(m.result); }
    });
  }
  send(f) { this.p.stdin.write(JSON.stringify(f) + '\n'); }
  rpc(method, params) { return new Promise((res, rej) => { const id = this.id++; this.pending.set(id, { res, rej }); this.send({ jsonrpc: '2.0', id, method, params }); }); }
  async open() {
    await this.rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
    this.sid = (await this.rpc('session/new', { cwd: WORK, mcpServers: [] })).sessionId;
    await this.rpc('session/set_config_option', { sessionId: this.sid, configId: 'model', value: MODEL });
  }
  async turn(blocks) {
    this.text = ''; const t = Date.now();
    const r = await this.rpc('session/prompt', { sessionId: this.sid, prompt: blocks });
    return { stop: r && r.stopReason, text: this.text.trim(), sec: Math.round((Date.now() - t) / 1000) };
  }
  close() { try { this.p.kill(); } catch { } }
}

(async () => {
  // Test 1: two turns of ~120 KB each in ONE session (total ~240 KB > single-message limit).
  let a = new Acp();
  try {
    await a.open();
    const t1 = await a.turn([{ type: 'text', text: 'Remember: CODE_ONE=ALPHA-7319\n' + filler(120, 'one') + '\nReply only: OK1' }]);
    console.log('T1 turn1 (~120KB):', t1.stop, t1.sec + 's', JSON.stringify(t1.text.slice(0, 80)));
    const t2 = await a.turn([{ type: 'text', text: 'Remember: CODE_TWO=BRAVO-2846\n' + filler(120, 'two') + '\nReply only: OK2' }]);
    console.log('T1 turn2 (~120KB):', t2.stop, t2.sec + 's', JSON.stringify(t2.text.slice(0, 80)));
    const t3 = await a.turn([{ type: 'text', text: 'Output CODE_ONE and CODE_TWO values exactly, one per line, nothing else.' }]);
    console.log('T1 turn3 recall:', t3.stop, t3.sec + 's', JSON.stringify(t3.text));
  } catch (e) { console.log('T1 ERR', e.message); } finally { a.close(); }

  // Test 2: one message of ~240 KB split into 4 text blocks.
  a = new Acp();
  try {
    await a.open();
    const blocks = [
      { type: 'text', text: 'MARKER_A=CHARLIE-5501\n' + filler(60, 'a') },
      { type: 'text', text: filler(60, 'b') },
      { type: 'text', text: filler(60, 'c') },
      { type: 'text', text: filler(60, 'd') + '\nMARKER_D=DELTA-9034\nOutput MARKER_A and MARKER_D values exactly, one per line, nothing else.' },
    ];
    const r = await a.turn(blocks);
    console.log('T2 4 blocks (~240KB):', r.stop, r.sec + 's', JSON.stringify(r.text));
  } catch (e) { console.log('T2 ERR', e.message); } finally { a.close(); }
  process.exit(0);
})();
