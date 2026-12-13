import test from 'node:test';
import assert from 'node:assert/strict';
import { converse, eligible, parseAnswer, watch } from '../dialog.js';
import { detector } from '../audio.js';

const color = { id: 'color', question: 'Цвет?', options: [{label:'Красный'}, {label:'Синий'}] };
const name = { id:'name', question:'Имя?' };
function scenario(phrases, questions=[color]) {
  const spoken = [];
  let off = false;
  const result = converse(questions,{
    speak: async s => spoken.push(s),
    listen: async () => { assert.ok(phrases.length); return phrases.shift(); },
    off: () => { off=true; }
  },new AbortController().signal);
  return {spoken, result, disabled:()=>off};
}
test('option labels and numbers are scoped to this question',()=>{
  const selected=['Синий'];
  for(const word of ['второй вариант','Вариант два.', '2','синий!'])
    assert.deepEqual(parseAnswer(color,word),{id:'color',selected});
  assert.equal(parseAnswer(color,'вариант 5'),undefined);
  assert.deepEqual(parseAnswer({...color,multiSelect:true},'первый и второй').selected,['Красный','Синий']);
  assert.equal(parseAnswer(name,'Мой ответ.').custom,'Мой ответ.');
});
test('batch, retry and final explicit confirmation',async()=>{
  const {spoken,result}=scenario(['Повтори вопрос','Первый','Заново','Синий','Дальше','Анна','Отправить ответ.'],[color,name]);
  assert.deepEqual((await result).answers,[{id:'color',selected:['Синий']},{id:'name',selected:[],custom:'Анна'}]);
  assert.match(spoken[0],/Красный.*Синий/);
  assert.match(spoken.at(-1),/Анна/);
});
test('silence, background conversation, stop and partial answers cannot submit',async()=>{
  for(const phrases of [['',''],['Первый','да','точно'],['Стоп'],['Первый','не отправить ответ','вручную'],
    ['Первый','отправите ответ','да']])
    assert.equal(await scenario(phrases).result,undefined);
  assert.equal(await scenario(['Первый','дальше','отмена'],[color,name]).result,undefined);
  const x=scenario(['выключи диалог']);
  assert.equal(await x.result,undefined);
  assert.equal(x.disabled(),true);
});
function source(value) {
  const subs=new Set();
  return {getSnapshot:()=>value,subscribe:fn=>{subs.add(fn);return ()=>subs.delete(fn)},
    set(v){value=v;for(const fn of subs)fn()}};
}
const open={state:'open',channel:'waterfall',closed:false,waitState:'counting'};
function question() {
  return {...source(open),kind:'question',sessionId:'a',questions:[color],answer(){throw Error('stale answer')}};
}
test('permission and plan cards, secrets and links remain manual',()=>{
  assert.ok(eligible(question()));
  assert.ok(!eligible({...question(),kind:'plan-review'}));
  for (const q of [{...name,intent:{kind:'approval'}},{...name,detail:'review'},{...name,question:'Ваш пароль?'},{...name,question:'https://test.local'}])
    assert.ok(!eligible({...question(),questions:[q]}));
});
test('later attach, duplicate refresh, other chat, manual answer and disposal',async()=>{
  const pending=question(), status=source(new Map());
  const attempts=[];
  const stop=watch(status,'a',(card,signal,submit)=>attempts.push({card,signal,submit}));
  status.set(new Map([['b',{pendingInteraction:pending}]]));
  assert.equal(attempts.length,0);
  pending.set({...open,channel:'none'});
  status.set(new Map([['a',{pendingInteraction:pending}]]));
  assert.equal(attempts.length,0);
  pending.set(open);
  pending.set(open);
  assert.equal(attempts.length,1);
  pending.set({...open,closed:true});
  assert.ok(attempts[0].signal.aborted);
  await attempts[0].submit({answers:[]});
  const next=question();
  status.set(new Map([['a',{pendingInteraction:next}]]));
  assert.equal(attempts.length,2);
  stop();
  await attempts[1].submit({answers:[]});
  assert.ok(attempts[1].signal.aborted);
});
test('timed questions held, continued and editing skipped',()=>{
  const pending=question(), status=source(new Map([['a',{pendingInteraction:pending}]]));
  let held=0,runs=0;
  pending.takeTime=()=>{held++;pending.set({...open,waitState:'waiting'})};
  pending.set({...open,channel:'rpc',state:'continued'});
  const stop=watch(status,'a',()=>runs++);
  pending.set({...open,waitState:'editing'});
  assert.equal(runs,0);
  pending.set({...open,countdown:{remainingMs:1000}});
  assert.equal(runs,1);assert.equal(held,1);
  stop();
});
test('VAD ignores a click, keeps leading audio and ends after quiet',()=>{
  const d=detector(),silence=new Float32Array(512),loud=silence.slice().fill(.15);
  for(let i=0;i<30;i++)assert.equal(d(i===1?loud:silence),undefined);
  for(let i=0;i<16;i++)assert.equal(d(loud),undefined);
  for(let i=0;i<31;i++)assert.equal(d(silence),undefined);
  const result=d(silence);
  assert.ok(result instanceof Int16Array);
  assert.equal(result[0],0);
  assert.ok(result.some(x=>x>2000));
});
test('VAD bounds silence and continuous noise',()=>{
  for(const v of [0,.5]){
    const d=detector();let end;
    const frame=new Float32Array(512).fill(v);
    for(let i=0;i<1000&&end===undefined;i++)end=d(frame);
    assert.equal(end,null);
  }
});
