'use strict';
// Autonomous black-box regression suite. Run: node --test agy_openai_bridge.regression.test.js
// No real agy installation, credentials, packages, or network access required.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');

const bridge = path.join(__dirname, 'agy_openai_bridge.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-test-'));
const log = path.join(dir, 'acp.jsonl');
// AGY_EXE is Node itself. The bridge starts it as `node acp --stdio --sandbox`;
// this extensionless script in the isolated workdir implements just the ACP frames needed here.
fs.writeFileSync(path.join(dir, 'acp'), String.raw`
const readline = require('node:readline');
const fs = require('node:fs');
const out = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const log = obj => fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify({pid:process.pid,...obj}) + '\n');
log({event:'start', argv:process.argv.slice(2), cwd:process.cwd()});
readline.createInterface({input:process.stdin}).on('line', line => {
  const msg = JSON.parse(line), p = msg.params || {};
  if (!msg.method) return;
  log({event:msg.method, params:p});
  const reply = result => out({jsonrpc:'2.0',id:msg.id,result});
  if (msg.method === 'initialize') return reply({});
  if (msg.method === 'session/new') return reply({sessionId:'mock-'+process.pid,models:{availableModels:[{modelId:'mock-model'}]}});
  if (msg.method === 'session/set_config_option') {
    if (p.value === 'unsupported-medium') return out({jsonrpc:'2.0',id:msg.id,error:{code:-32602,message:'unknown model'}});
    return reply({configOptions:[{id:'model',currentValue:p.value === 'misrouted-medium' ? 'misrouted-high' : p.value}]});
  }
  if (msg.method !== 'session/prompt') return reply({});
  const text = p.prompt[0].text;
  if (text.includes('MOCK_HANG')) return;
  if (text.includes('MOCK_EMPTY')) return reply({stopReason:'end_turn'});
  if (text.includes('MOCK_ERROR')) return out({jsonrpc:'2.0',id:msg.id,error:{code:-32000,message:'mock failure'}});
  if (text.includes('MOCK_THOUGHT')) out({jsonrpc:'2.0',method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'working'}}}});
  if (text.includes('MOCK_UNLISTED')) { out({jsonrpc:'2.0',method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"tool_calls":[{"name":"forbidden","arguments":{}}]}'}}}}); return reply({stopReason:'end_turn'}); }
  if (text.includes('MOCK_BAD_TYPE')) { out({jsonrpc:'2.0',method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"tool_calls":[{"name":"lookup","arguments":{"q":42}}]}'}}}}); return reply({stopReason:'end_turn'}); }
  if (text.includes('MOCK_LENGTH')) { out({jsonrpc:'2.0',method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'partial'}}}}); return reply({stopReason:'max_tokens'}); }
  let chunks;
  if (text.includes('MOCK_MESSAGE_STREAM')) chunks = ['{"mes','sage":"first ', '\\uD83D','\\uDE00','\\nsecond \\"quoted\\"','"}'];
  else if (text.includes('MOCK_MIXED_STREAM')) chunks = ['{"message":"partial text"',',"tool_calls":[{"name":"lookup","arguments":{"q":"unsafe-mixed"}}]}'];
  else if (text.includes('TOOL RESULT')) chunks = ['{"message":"tool result received"}'];
  else if (text.includes('MOCK_TOOLS')) chunks = ['{"tool_calls":[{"id":"call_1","name":"lookup","arguments":{"q":"x"}},{"id":"call_2","name":"lookup","arguments":{"q":"y"}}]}'];
  else if (text.includes('MOCK_A')) chunks = ['reply-A'];
  else if (text.includes('MOCK_B')) chunks = ['reply-B'];
  else chunks = ['hello',' world'];
  for (const chunk of chunks) out({jsonrpc:'2.0',method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:chunk}}}});
  reply({stopReason:'end_turn'});
});
`);
let proc, port, output = '';
const user = text => ({ role: 'user', content: text });
const tool = {type:'function',function:{name:'lookup',description:'lookup',parameters:{type:'object',properties:{q:{type:'string'}}}}};
function freePort() { return new Promise((resolve,reject)=>{const s=net.createServer(); s.on('error',reject); s.listen(0,'127.0.0.1',()=>{const p=s.address().port; s.close(()=>resolve(p));});}); }
function request(body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host:'127.0.0.1', port, path:'/v1/chat/completions', method:'POST', headers:{'content-type':'application/json',...extraHeaders}}, res => {
      const parts=[]; res.on('data', x=>parts.push(x)); res.on('end',()=>resolve({status:res.statusCode, headers:res.headers, body:Buffer.concat(parts).toString()})); res.on('error',reject);
    });
    req.on('error',reject); req.end(JSON.stringify(body));
  });
}
function events(result) {
  const frames = result.body.split(/\r?\n\r?\n/).filter(Boolean).map(x => x.replace(/^data:\s*/, ''));
  assert.equal(frames.pop(), '[DONE]');
  return frames.map(JSON.parse);
}
function records() { return fs.existsSync(log) ? fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []; }
function health() { return new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port,path:'/health'},res=>{let s='';res.on('data',x=>s+=x);res.on('end',()=>resolve(JSON.parse(s)));}).on('error',reject)); }
async function waitFor(fn, ms=4000) { const until=Date.now()+ms; let last; while(Date.now()<until) { try { last=await fn(); if(last) return last; } catch {} await new Promise(r=>setTimeout(r,30)); } throw new Error('timeout waiting for condition; bridge output: '+output); }
const bridgeEnv = extra => ({...process.env,AGY_EXE:process.execPath,AGY_BRIDGE_KEY:'',AGY_BRIDGE_WORKDIR:dir,AGY_BRIDGE_SANDBOX:'',AGY_BRIDGE_TURN_TIMEOUT_MS:'500',AGY_BRIDGE_PROMPT_MAX_BYTES:String(90*1024),AGY_BRIDGE_MAX_TOTAL_BYTES:'300000',MOCK_LOG:log,...extra});
const prompts = () => records().filter(x=>x.event==='session/prompt');
before(async () => {
  port = await freePort();
  proc=spawn(process.execPath,[bridge],{cwd:dir,env:bridgeEnv({AGY_BRIDGE_PORT:String(port),AGY_BRIDGE_MAX_SESSIONS:'32',AGY_BRIDGE_METRICS:'1'}),stdio:['ignore','pipe','pipe']});
  proc.stdout.on('data',x=>output+=x); proc.stderr.on('data',x=>output+=x);
  await waitFor(async()=> (await health()).ok);
});
after(async () => {
  if(proc && proc.exitCode===null) { proc.kill(); await new Promise(r=>proc.once('exit',r)); }
  // Persistent ACP sessions are child processes; on Windows they outlive a killed bridge.
  for (const pid of new Set(records().map(x=>x.pid))) { try { process.kill(pid); } catch {} }
  for (let i=0;i<20;i++) { try { fs.rmSync(dir,{recursive:true,force:true}); break; } catch { await new Promise(r=>setTimeout(r,100)); } }
});

test('SSE content type, shared completion id and final marker', async()=>{
  const r=await request({model:'mock-model',stream:true,messages:[user('hello')]});
  assert.equal(r.status,200); assert.match(r.headers['content-type'],/^text\/event-stream\b/i);
  const chunks=events(r); assert.ok(chunks.length>=3); assert.match(chunks[0].id,/^chatcmpl-/);
  assert.ok(chunks.every(c=>c.id===chunks[0].id));
  assert.equal(chunks.map(c=>c.choices[0].delta.content||'').join(''),'hello world');
  assert.equal(chunks.at(-1).choices[0].finish_reason,'stop');
});

test('streamed plain reply can continue on the same ACP session', async()=>{
  const question = user('streamed continuation unique');
  const first = await request({model:'mock-model',stream:true,messages:[question]});
  const content = events(first).map(c=>c.choices[0].delta.content||'').join('');
  const pid = prompts().at(-1).pid;
  const next = await request({model:'mock-model',messages:[question,{role:'assistant',content},user('follow-up')]});
  assert.equal(next.status,200);
  assert.equal(next.headers['x-agy-session'],'reused');
  assert.equal(prompts().at(-1).pid,pid);
});

test('timing metrics include correlation and no prompt or reply content', async()=>{
  const marker = 'private metrics test marker';
  const r = await request({model:'mock-model',messages:[user(marker)]});
  assert.equal(r.status,200);
  const id = JSON.parse(r.body).id;
  const line = await waitFor(() => output.split('\n').find(l => l.startsWith('{') && l.includes(id)));
  const timing = JSON.parse(line);
  assert.equal(timing.event,'agy_chat_timing');
  assert.equal(timing.ok,true);
  assert.equal(timing.loadTurns,0);
  assert.ok(timing.totalMs >= timing.firstAcpTextMs && timing.firstAcpTextMs >= timing.setupMs);
  assert.ok(!line.includes(marker) && !line.includes('hello world'));
});

test('tool call continuation reuses the ACP session and sends only the new tool result', async()=>{
  const first=await request({model:'mock-model',messages:[user('MOCK_TOOLS')],tools:[tool]});
  assert.equal(first.status,200); assert.equal(first.headers['x-agy-session'],'new');
  const choice=JSON.parse(first.body).choices[0];
  assert.equal(choice.finish_reason,'tool_calls'); assert.equal(choice.message.tool_calls.length,2);
  assert.deepEqual(JSON.parse(choice.message.tool_calls[0].function.arguments),{q:'x'});
  const firstPid=prompts().at(-1).pid;
  // Clients may re-serialise arguments; the continuation must still be recognised.
  const echoed={...choice.message,tool_calls:choice.message.tool_calls.map(c=>({...c,function:{...c.function,arguments:JSON.stringify(JSON.parse(c.function.arguments),null,2)}}))};
  const messages=[user('MOCK_TOOLS'),echoed,{role:'tool',tool_call_id:'call_1',name:'lookup',content:'found x'}];
  const second=await request({model:'mock-model',messages,tools:[tool]});
  assert.equal(second.headers['x-agy-session'],'reused');
  assert.equal(JSON.parse(second.body).choices[0].message.content,'tool result received');
  const last=prompts().at(-1); const prompt=last.params.prompt[0].text;
  assert.equal(last.pid,firstPid);
  assert.match(prompt,/TOOL RESULT for "lookup" \(call_1\):\nfound x/);
  assert.ok(!prompt.includes('AVAILABLE TOOLS')); assert.ok(!prompt.includes('[USER]'));
  assert.match(prompt,/BRIDGE REMINDER/);
});

test('scoped continuation cursor sends only the delta, rotates and rejects replay or wrong scope', async () => {
  const headers = {'x-agy-conversation':'dialog-a'};
  const first = await request({model:'mock-model',messages:[user('cursor private history')],tools:[tool]},headers);
  assert.equal(first.status,200);
  const prev = JSON.parse(first.body).id;
  const pid = prompts().at(-1).pid;
  const delta = {model:'mock-model',messages:[user('cursor delta only')]};
  const cursor = {...headers,'x-agy-previous-response-id':prev};
  const count = prompts().length;
  assert.equal((await request(delta,{...cursor,'x-agy-conversation':'dialog-b'})).status,409);
  assert.equal(prompts().length,count);
  const second = await request(delta,cursor);
  assert.equal(second.status,200);
  assert.equal(second.headers['x-agy-session'],'reused');
  assert.equal(second.headers['x-agy-load-turns'],'0');
  assert.equal(prompts().at(-1).pid,pid);
  assert.match(prompts().at(-1).params.prompt[0].text,/cursor delta only/);
  assert.doesNotMatch(prompts().at(-1).params.prompt[0].text,/cursor private history|AVAILABLE TOOLS/);
  assert.match(prompts().at(-1).params.prompt[0].text,/BRIDGE REMINDER/);
  assert.equal((await request(delta,cursor)).status,409);
  assert.equal(prompts().length,count+1);
});

test('full transcript reuse is isolated by explicit conversation identity', async () => {
  const question = user('scope isolation unique');
  const first = await request({model:'mock-model',messages:[question]},{'x-agy-conversation':'scope-a'});
  const reply = JSON.parse(first.body).choices[0].message;
  const pid = prompts().at(-1).pid;
  const body = {model:'mock-model',messages:[question,reply,user('continue unique')]};
  const other = await request(body,{'x-agy-conversation':'scope-b'});
  assert.equal(other.headers['x-agy-session'],'new');
  assert.notEqual(prompts().at(-1).pid,pid);
  const same = await request(body,{'x-agy-conversation':'scope-a'});
  assert.equal(same.headers['x-agy-session'],'reused');
  assert.equal(prompts().at(-1).pid,pid);
});

test('opt-in SSE progress is emitted as a comment, not model text', async () => {
  const result = await request({model:'mock-model',stream:true,messages:[user('progress unique')]},{'x-agy-progress':'1'});
  assert.equal(result.status,200);
  assert.match(result.body,/: agy-progress {"stage":"waiting_for_model"}/);
  const chunks = events({...result,body:result.body.replace(/^: agy-progress .*\r?\n\r?\n/gm,'')});
  assert.equal(chunks.map(c=>c.choices[0].delta.content||'').join(''),'hello world');
});

test('explicit effort switches exact model ID on a reused session', async () => {
  const question = user('effort-switch unique');
  const first = await request({model:'mock-model-high', messages:[question]});
  const reply = JSON.parse(first.body).choices[0].message;
  const pid = prompts().at(-1).pid;
  const second = await request({model:'mock-model', reasoning_effort:'medium', messages:[question,reply,user('follow-up')]});
  assert.equal(second.status, 200);
  assert.equal(second.headers['x-agy-session'], 'reused');
  assert.deepEqual(records().filter(x => x.pid === pid && x.event === 'session/set_config_option').map(x => x.params.value), ['mock-model-high','mock-model-medium']);
});

test('rejected or misrouted effort never falls back or prompts', async () => {
  const start = records().length;
  for (const model of ['unsupported-medium','misrouted-medium']) {
    const r = await request({model, messages:[user('must not prompt')]});
    assert.equal(r.status, 500);
  }
  const seen = records().slice(start);
  assert.deepEqual(seen.filter(x => x.event === 'session/set_config_option').map(x => x.params.value), ['unsupported-medium','misrouted-medium']);
  assert.ok(!seen.some(x => x.event === 'session/prompt'));
});

test('same user prefix with an altered assistant reply does not reuse native history', async () => {
  const question = user('edited-reply unique');
  const first = await request({model:'mock-model',messages:[question]});
  assert.equal(first.status,200);
  const pid = prompts().at(-1).pid;
  const second = await request({model:'mock-model',messages:[question,{role:'assistant',content:'different answer'},user('continue')]});
  assert.equal(second.status,200);
  assert.equal(second.headers['x-agy-session'],'new');
  assert.notEqual(prompts().at(-1).pid,pid);
});

test('streams canonical message text with tools without leaking the envelope', async()=>{
  const r=await request({model:'mock-model',stream:true,messages:[user('MOCK_MESSAGE_STREAM')],tools:[tool]});
  const deltas=events(r).flatMap(x=>x.choices).map(c=>c.delta.content).filter(Boolean);
  assert.ok(deltas.length>1);
  assert.equal(deltas.join(''),'first 😀\nsecond "quoted"');
});

test('mixed text and tool envelope fails without emitting a tool call or DONE',async()=>{
  const r=await request({model:'mock-model',stream:true,messages:[user('MOCK_MIXED_STREAM')],tools:[tool]});
  assert.equal(r.status,200);
  assert.match(r.body,/"error":/);
  assert.doesNotMatch(r.body,/unsafe-mixed|"tool_calls":|\[DONE\]/);
});

test('streamed tool calls keep id and finish reason',async()=>{
  const r=await request({model:'mock-model',stream:true,messages:[user('MOCK_TOOLS')],tools:[tool]});
  assert.match(r.headers['content-type'],/^text\/event-stream\b/i); const chunks=events(r);
  assert.ok(chunks.every(c=>c.id===chunks[0].id)); assert.equal(chunks[0].choices[0].delta.role,'assistant');
  assert.equal(chunks.find(c=>c.choices[0].delta.tool_calls).choices[0].delta.tool_calls.length,2);
  assert.equal(chunks.at(-1).choices[0].finish_reason,'tool_calls');
});

test('streams ACP thoughts as reasoning even with tools',async()=>{
  const r=await request({model:'mock-model',stream:true,messages:[user('MOCK_THOUGHT MOCK_TOOLS')],tools:[tool]});
  const chunks=events(r);
  assert.equal(chunks.find(c=>c.choices[0].delta.reasoning_content).choices[0].delta.reasoning_content,'working');
});

test('rejects unknown tool, unsupported effort and reports truncation',async()=>{
  const bad=await request({model:'mock-model',messages:[user('MOCK_UNLISTED')],tools:[tool]});
  assert.equal(bad.status,500); assert.match(JSON.parse(bad.body).error.message,/unknown tool/);
  const badType=await request({model:'mock-model',messages:[user('MOCK_BAD_TYPE')],tools:[tool]});
  assert.equal(badType.status,500); assert.match(JSON.parse(badType.body).error.message,/invalid type/);
  const empty=await request({model:'mock-model',messages:[user('MOCK_EMPTY')]});
  assert.equal(empty.status,500); assert.match(JSON.parse(empty.body).error.message,/no assistant message/);
  const effort=await request({model:'mock-model-medium',messages:[user('x')]},{'x-agy-effort':'high'});
  assert.equal(effort.status,400);
  const length=await request({model:'mock-model',stream:true,messages:[user('MOCK_LENGTH')]});
  assert.equal(events(length).at(-1).choices[0].finish_reason,'length');
});

test('parallel requests sharing a client session are isolated',async()=>{
  const beforePids=new Set(records().filter(x=>x.event==='session/prompt').map(x=>x.pid));
  const [a,b]=await Promise.all(['MOCK_A','MOCK_B'].map(text=>request({model:'mock-model',messages:[user(text)]},{'x-agy-session':'same'})));
  assert.equal(JSON.parse(a.body).choices[0].message.content,'reply-A'); assert.equal(JSON.parse(b.body).choices[0].message.content,'reply-B');
  const entries=records().filter(x=>x.event==='session/prompt' && !beforePids.has(x.pid));
  assert.equal(entries.length,2); assert.notEqual(entries[0].pid,entries[1].pid);
  assert.ok(entries.every(x=>!(/MOCK_A/.test(x.params.prompt[0].text) && /MOCK_B/.test(x.params.prompt[0].text))));
});

test('invalid input, ACP error and timeout return errors and clean their sessions',async()=>{
  const base=(await health()).sessions;
  const empty=await request({messages:[]}); assert.equal(empty.status,400);
  const err=await request({model:'mock-model',messages:[user('MOCK_ERROR')]}); assert.equal(err.status,500); assert.match(JSON.parse(err.body).error.message,/mock failure/);
  const timeout=await request({model:'mock-model',messages:[user('MOCK_HANG')]}); assert.equal(timeout.status,500); assert.match(JSON.parse(timeout.body).error.message,/session\/prompt timeout/);
  await waitFor(async()=> (await health()).sessions===base);
});

test('large fresh context is loaded in parts, each within the per-message budget', async()=>{
  const messages=[{role:'system',content:'SYSTEM_KEEP'},user('OLD_PART '+ 'я'.repeat(60000)),{role:'assistant',content:'old answer'},user('MIDDLE_PART '+'ж'.repeat(50000)),{role:'assistant',content:null,tool_calls:[{id:'c1',type:'function',function:{name:'lookup',arguments:'{}'}}]},{role:'tool',tool_call_id:'c1',name:'lookup',content:'RESULT_KEEP'}];
  const before=prompts().length;
  const r=await request({model:'mock-model',messages,tools:[tool]});
  assert.equal(r.status,200); assert.ok(Number(r.headers['x-agy-load-turns'])>=1);
  const sent=prompts().slice(before);
  assert.equal(sent.length,Number(r.headers['x-agy-load-turns'])+1);
  assert.ok(new Set(sent.map(x=>x.pid)).size===1);
  for (const p of sent) assert.ok(Buffer.byteLength(p.params.prompt[0].text,'utf8')<=90*1024);
  assert.match(sent[0].params.prompt[0].text,/^\[BRIDGE CONTEXT PART 1\/\d+\]/);
  assert.match(sent.at(-1).params.prompt[0].text,/final part/);
  const all=sent.map(x=>x.params.prompt[0].text).join('\n');
  for(const marker of ['SYSTEM_KEEP','OLD_PART','MIDDLE_PART','RESULT_KEEP','Tool calls:','AVAILABLE TOOLS']) assert.ok(all.includes(marker),marker);
  assert.equal(all.split('я').length-1,60000); assert.equal(all.split('ж').length-1,50000);
});

test('content above the total limit is rejected with 413 before ACP starts', async()=>{
  const n=records().length;
  for(const body of [
    {messages:[user('я'.repeat(200000))]},
    {messages:[user('latest')],tools:[{...tool,function:{...tool.function,description:'d'.repeat(400000)}}]}
  ]) { const r=await request(body); assert.equal(r.status,413); assert.match(r.body,/bridge limit/); }
  assert.equal(records().length,n);
});

test('compact tool serialization preserves descriptions and schemas',async()=>{
  const definition={...tool,function:{...tool.function,description:'Important: never write files. '+ 'Details. '.repeat(100)}};
  const r=await request({messages:[user('hello')],tools:[definition]}); assert.equal(r.status,200);
  const prompt=records().filter(x=>x.event==='session/prompt').at(-1).params.prompt[0].text;
  assert.ok(prompt.includes(JSON.stringify([definition])));
  assert.ok(!prompt.includes(JSON.stringify([definition],null,1)));
});

test('aborted client is cleaned up after the bounded ACP timeout',async()=>{
  const n=records().length;
  const req=http.request({host:'127.0.0.1',port,path:'/v1/chat/completions',method:'POST',headers:{'content-type':'application/json'}});
  req.on('error',()=>{}); req.end(JSON.stringify({model:'mock-model',messages:[user('MOCK_HANG')]}));
  await waitFor(()=>records().slice(n).some(x=>x.event==='session/prompt'));
  // Count after the hung session exists (pool eviction may have run before it was created).
  const during=(await health()).sessions;
  req.destroy(); await waitFor(async()=> (await health()).sessions===during-1,3000);
  assert.equal((await health()).ok,true);
});

test('multi-turn conversation keeps one session; system changes are sent as an update', async()=>{
  const sys1={role:'system',content:'SYS_V1'}, sys2={role:'system',content:'SYS_V2 dynamic context'};
  const a=await request({model:'mock-model',messages:[sys1,user('turn one')]});
  assert.equal(a.headers['x-agy-session'],'new'); const pid=prompts().at(-1).pid;
  const replyA=JSON.parse(a.body).choices[0].message;
  const b=await request({model:'mock-model',messages:[sys1,user('turn one'),replyA,user('turn two')]});
  assert.equal(b.headers['x-agy-session'],'reused');
  let p=prompts().at(-1); assert.equal(p.pid,pid);
  assert.equal(p.params.prompt[0].text,'[USER]\nturn two');
  const replyB=JSON.parse(b.body).choices[0].message;
  const c=await request({model:'mock-model',messages:[sys2,user('turn one'),replyA,user('turn two'),replyB,user('turn three')]});
  assert.equal(c.headers['x-agy-session'],'reused');
  p=prompts().at(-1); assert.equal(p.pid,pid);
  assert.match(p.params.prompt[0].text,/^UPDATED SYSTEM INSTRUCTIONS[^\n]*\nSYS_V2 dynamic context/);
  assert.match(p.params.prompt[0].text,/\[USER\]\nturn three$/);
});

test('edited or regenerated history starts a new session', async()=>{
  const a=await request({model:'mock-model',messages:[user('original question')]});
  const pid=prompts().at(-1).pid; const reply=JSON.parse(a.body).choices[0].message;
  const edited=await request({model:'mock-model',messages:[user('EDITED question'),reply,user('next')]});
  assert.equal(edited.headers['x-agy-session'],'new'); assert.notEqual(prompts().at(-1).pid,pid);
  const regen=await request({model:'mock-model',messages:[user('original question')]});
  assert.equal(regen.headers['x-agy-session'],'new');
});

test('large tool result in a continuation is delivered in parts of the same session', async()=>{
  const first=await request({model:'mock-model',messages:[user('MOCK_TOOLS big')],tools:[tool]});
  const msg=JSON.parse(first.body).choices[0].message; const pid=prompts().at(-1).pid; const before=prompts().length;
  const big='ё'.repeat(70000);
  const r=await request({model:'mock-model',messages:[user('MOCK_TOOLS big'),msg,{role:'tool',tool_call_id:'call_1',name:'lookup',content:big}],tools:[tool]});
  assert.equal(r.status,200); assert.equal(r.headers['x-agy-session'],'reused'); assert.ok(Number(r.headers['x-agy-load-turns'])>=1);
  const sent=prompts().slice(before); assert.ok(sent.every(x=>x.pid===pid));
  assert.equal(sent.map(x=>x.params.prompt[0].text).join('').split('ё').length-1,70000);
});

test('idle sessions are evicted instead of failing at the session limit', async()=>{
  const p=await freePort();
  const limited=spawn(process.execPath,[bridge],{cwd:dir,env:bridgeEnv({AGY_BRIDGE_PORT:String(p),AGY_BRIDGE_MAX_SESSIONS:'2'}),stdio:['ignore','pipe','pipe']});
  const post=body=>new Promise((resolve,reject)=>{const q=http.request({host:'127.0.0.1',port:p,path:'/v1/chat/completions',method:'POST',headers:{'content-type':'application/json'}},res=>{let s='';res.on('data',x=>s+=x);res.on('end',()=>resolve({status:res.statusCode,body:s}));});q.on('error',reject);q.end(JSON.stringify(body));});
  const h=()=>new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port:p,path:'/health'},res=>{let s='';res.on('data',x=>s+=x);res.on('end',()=>resolve(JSON.parse(s)));}).on('error',reject));
  try {
    await waitFor(async()=>(await h()).ok);
    for (const t of ['one','two','three']) assert.equal((await post({model:'mock-model',messages:[user(t)]})).status,200);
    assert.equal((await h()).sessions,2);
  } finally { limited.kill(); await new Promise(r=>limited.once('exit',r)); }
});

test('overall request deadline bounds a stuck ACP turn and frees its slot',async()=>{
  const p=await freePort();
  const limited=spawn(process.execPath,[bridge],{cwd:dir,env:bridgeEnv({AGY_BRIDGE_PORT:String(p),AGY_BRIDGE_REQUEST_TIMEOUT_MS:'800',AGY_BRIDGE_TURN_TIMEOUT_MS:'10000'}),stdio:['ignore','pipe','pipe','ipc']});
  const base=`http://127.0.0.1:${p}`;
  try {
    await waitFor(async()=>(await fetch(base+'/health')).ok);
    const r=await fetch(base+'/v1/chat/completions',{method:'POST',body:JSON.stringify({model:'mock-model',messages:[user('MOCK_HANG')]})});
    assert.equal(r.status,504);
    assert.equal((await r.json()).error.type,'request_timeout');
    assert.equal((await (await fetch(base+'/health')).json()).sessions,0);
  } finally {
    if(limited.connected) limited.disconnect();
    if(limited.exitCode===null && limited.signalCode===null) await new Promise(r=>limited.once('exit',r));
  }
});

test('agy is started with --sandbox inside the isolated workdir',async()=>{
  const r=await request({model:'mock-model',messages:[user('hello')]}); assert.equal(r.status,200);
  const start=records().filter(x=>x.event==='start').at(-1);
  assert.deepEqual(start.argv,['--stdio','--sandbox']);
  assert.equal(fs.realpathSync(start.cwd),fs.realpathSync(dir));
  const session=records().filter(x=>x.event==='session/new').at(-1);
  assert.equal(fs.realpathSync(session.params.cwd),fs.realpathSync(dir));
  const h=await health(); assert.equal(h.sandbox,true); assert.equal(h.auth,false);
});

test('model list is cached after a successful ACP probe',async()=>{
  const get=()=>new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port,path:'/v1/models'},res=>{let s='';res.on('data',x=>s+=x);res.on('end',()=>resolve({headers:res.headers,body:JSON.parse(s)}));}).on('error',reject));
  const n=records().filter(x=>x.event==='session/new').length;
  const a=await get(); const b=await get();
  assert.equal(a.headers['x-agy-models-source'],'acp'); assert.deepEqual(a.body,b.body);
  assert.equal(a.body.data[0].id,'mock-model');
  assert.equal(records().filter(x=>x.event==='session/new').length,n+1);
});

test('API key is enforced when configured',async()=>{
  const p=await freePort();
  const keyed=spawn(process.execPath,[bridge],{cwd:dir,env:bridgeEnv({AGY_BRIDGE_PORT:String(p),AGY_BRIDGE_KEY:'secret-test-key'}),stdio:['ignore','pipe','pipe']});
  const status=headers=>new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port:p,path:'/health',headers},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));}).on('error',reject));
  try {
    await waitFor(async()=>(await status({authorization:'Bearer secret-test-key'}))===200);
    assert.equal(await status({}),401);
    assert.equal(await status({authorization:'Bearer wrong'}),401);
    assert.equal(await status({authorization:'Bearer secret-test-key-longer'}),401);
    const base=`http://127.0.0.1:${p}`;
    const headers={authorization:'Bearer secret-test-key','x-agy-conversation':'progress-test'};
    const progress=scope=>fetch(base+'/v1/agy/status',{headers:{...headers,'x-agy-conversation':scope}}).then(r=>r.json());
    const pending=fetch(base+'/v1/chat/completions',{method:'POST',headers,body:JSON.stringify({model:'mock-model',messages:[user('MOCK_HANG')]})});
    const active=await waitFor(async()=> (await progress('progress-test')).active);
    assert.match(active.requestId,/^chatcmpl-/);
    assert.ok(['connecting','waiting_for_model'].includes(active.stage));
    assert.equal((await progress('other-scope')).active,null);
    assert.equal((await fetch(base+'/v1/agy/status',{headers:{'x-agy-conversation':'progress-test'}})).status,401);
    assert.equal((await pending).status,500);
    assert.equal((await progress('progress-test')).active,null);
  } finally { keyed.kill(); await new Promise(r=>keyed.once('exit',r)); }
});
