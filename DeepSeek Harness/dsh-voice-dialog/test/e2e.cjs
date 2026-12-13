const {chromium}=require('playwright');
const fs=require('fs'),http=require('http'),{spawn}=require('child_process'),path=require('path');
let answered=false;
const server=http.createServer(async(req,res)=>{
  let data='';for await(const chunk of req)data+=chunk;
  console.log(req.method,req.url);
  if(req.method==='GET'){res.setHeader('content-type','application/json');return res.end(JSON.stringify({data:[{id:'deepseek-flash',type:'model',display_name:'deepseek-flash'}]}))}
  const body=JSON.parse(data);
  const msg=JSON.stringify(body.messages);
  const ask=body.tools?.some(t=>t.name==='ask_user_question')&&msg.includes('ДиалогТест')&&!msg.includes('tool_result');
  if(msg.includes('tool_result')){
    answered=msg.includes('Синий');
    console.log('RESULT',msg.slice(-340));
  }
  const reply=answered?'Голос получен': 'Готов к тесту';
  const id='id'+Date.now();
  res.writeHead(200,{'content-type':'text/event-stream'});
  const send=(type,obj)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...obj})+'\n\n');
  send('message_start',{message:{id,type:'message',role:'assistant',content:[],model:body.model,stop_reason:null,stop_sequence:null,usage:{input_tokens:16,output_tokens:1}}});
  send('content_block_start',{index:0,content_block:ask?{type:'tool_use',id:'call_voice_123',name:'ask_user_question',input:{}}:{type:'text',text:''}});
  send('content_block_delta',{index:0,delta:ask?{type:'input_json_delta',partial_json:JSON.stringify({questions:[{id:'color',question:'Какой цвет выбрать?',options:[{label:'Красный'},{label:'Синий'}]}]})}:{type:'text_delta',text:reply}});
  send('content_block_stop',{index:0});
  send('message_delta',{delta:{stop_reason:ask?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:15}});
  send('message_stop',{});
  res.end();
});
(async()=>{
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const root=path.join(process.env.LOCALAPPDATA,'Programs','DeepSeek Harness');
fs.mkdirSync('.sandbox',{recursive:true});
const home=fs.mkdtempSync(path.resolve('.sandbox/run-'));
const profile=path.join(home,'profiles/web');
const modules=path.join(profile,'node_modules/@local');
fs.mkdirSync(modules,{recursive:true});
const link=path.join(modules,'dsh-voice-dialog');
fs.symlinkSync(process.cwd(),link,'junction');
const name='@local/dsh-voice-dialog';
fs.writeFileSync(path.join(profile,'package.json'),JSON.stringify({
  name:'test-voice',private:true,dependencies:{[name]:'link:'+process.cwd()},
  dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',name]}}
}));
fs.writeFileSync(path.join(profile,'cordis.yml'),'[]\n');
const url='http://127.0.0.1:'+server.address().port;
fs.writeFileSync(path.join(profile,'cordis.patch.yml'),'- id: llm-deepseek\n  config:\n    baseURL: '+url+'/anthropic\n    thinking: disabled\n- id: voice-dialog\n  config:\n    home: '+JSON.stringify(path.join(require('os').homedir(),'.dsh'))+'\n');
const child=spawn(path.join(root,'DeepSeek Harness.exe'),['--expose-internals',path.join(root,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'),'web','--no-open','--host','127.0.0.1','--port','0'],{windowsHide:true,env:{...process.env,ELECTRON_RUN_AS_NODE:'1',DSH_HOME:home,DEEPSEEK_BASE_URL:url+'/anthropic',DEEPSEEK_API_KEY:'fake-for-offline-test'}});
let page,browser;
try{
const target=await new Promise((ok,fail)=>{
 const timer=setTimeout(()=>fail(Error('web timeout')),15000);
 function read(chunk){const link=chunk.toString().match(/http:\/\/127.0.0.1:\d+\/\?token=\S+/);if(link){clearTimeout(timer);ok(link[0])}else console.log(chunk.toString().slice(0,200))}
 child.stdout.on('data',read);child.stderr.on('data',read);
});
browser=await chromium.launch({args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
page=await (await browser.newContext({viewport:{width:1450,height:940}})).newPage();
page.on('pageerror', e=>console.log('error',e.message.slice(0,200)));
page.on('console',m=>{if(/voice-dialog|error|injection/i.test(m.text()))console.log(m.type(),m.text().slice(0,200))});
page.on('response', r=>{if(r.url().includes('voice-dialog'))console.log('response',r.status(),new URL(r.url()).pathname)});
await page.addInitScript(()=>{
 let n=0;
 navigator.mediaDevices.getUserMedia=async()=>{
  const text=['Второй вариант','Отправить ответ','Отправить ответ'][n++]??'Отмена';
  const ctx=new AudioContext();
  const wav=await fetch('/voice-dialog/say',{method:'POST',headers:{'X-DSH-Dialog':'1','Content-Type':'application/octet-stream'},body:text});
  const source=ctx.createBufferSource();
  source.buffer=await ctx.decodeAudioData(await wav.arrayBuffer());
  const dest=ctx.createMediaStreamDestination();source.connect(dest);source.start(ctx.currentTime+0.35);
  return dest.stream;
 };
});
await page.goto(target);
page.setDefaultTimeout(7500);
await page.getByText('Продолжить',{exact:true}).first().click();
const input=page.locator('[contenteditable=true]').first();
async function send(text){await input.click();await page.keyboard.insertText(text);await page.getByRole('button',{name:'Отправить сообщение',exact:true}).click()}
await page.getByText('Диалог',{exact:true}).first().click();
await page.getByText('Включён',{exact:true}).waitFor();
await send('ДиалогТест');
const other=await page.context().newPage();
await other.bringToFront();
await page.getByText('Голос получен',{exact:true}).first().waitFor({timeout:75000});
if(!answered)throw Error('wrong reply');
console.log('PASS');
} catch(e) {
 console.log(e.message.slice(0,480));
 if(page) {console.log((await page.locator('body').innerText()).slice(-1100));console.log(await page.locator('aside[aria-label="Голосовой диалог"]').allTextContents());await page.screenshot({path:'.sandbox/fail.png'})}
 process.exitCode=1;
} finally{await browser?.close();child.kill();server.closeAllConnections();server.close();fs.unlinkSync(link)}
})().catch(err=>{server.close();console.error(err.message);process.exitCode=1})
