import test from 'node:test';
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { apply } from '../index.js';

test('host enforces DSH rejection and bounds before running either engine', async () => {
  const routes=new Map(), cleanup=[];
  apply({
    effect(fn){cleanup.push(fn())},
    webServer:{register({path, handler}){routes.set(path,handler);return ()=>routes.delete(path)}},
    connection:{requestRejection:req=>req.rejection}
  });
  async function send(action,bytes,opts={}) {
    const req=Object.assign({
      headers:{'content-type':'application/octet-stream','x-dsh-dialog':'1'},
      method:'POST',async *[Symbol.asyncIterator](){yield Buffer.alloc(bytes)}
    },opts);
    const res=Object.assign(new EventEmitter(),{setHeader(){},end(){}});
    await routes.get('/voice-dialog/'+action)(req,res);
    return res.statusCode;
  }
  assert.equal(await send('say',1,{rejection:403}),403);
  assert.equal(await send('listen',3200,{headers:{}}),415);
  assert.equal(await send('check',0,{method:'GET'}),405);
  assert.equal(await send('say',6001),413);
  assert.equal(await send('listen',1024002),413);
  assert.equal(await send('listen',3201),400);
  cleanup.reverse().forEach(fn=>fn());
  assert.equal(routes.size,0);
});
