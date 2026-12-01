import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startTestApp, login, mutate, rawRequest, dataOf } from './helpers.js';

test('assistant receipts and conversation data require the original actor and effective grants, including replay',async t=>{
  let calls=0;
  const stub=createServer((req,res)=>{
    calls++;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({message:{role:'assistant',content:'Test response'},done:true}));
  });
  await new Promise(resolve=>stub.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>stub.close(resolve)));
  const {port,app}=await startTestApp(t);
  app.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run('assistant.ollamaBase','http://127.0.0.1:'+stub.address().port);
  const actor=await login(port,'manager-n');
  const other=await login(port,'ops-n');
  const body={message:'Summarize the case'};
  const request=()=>mutate(port,actor,'/balance/assistant/chat',body,0,'assistant-access-test');
  const first=dataOf(await request());
  const second=dataOf(await request());
  assert.equal(first.entityId,second.entityId);
  assert.equal(calls,1);
  const history=(user,input)=>rawRequest(port,'POST','/balance/assistant/runs',{...user,body:input});
  assert.equal((await history(other,{runId:first.entityId})).status,404);
  assert.equal((await history(actor,{runId:first.entityId})).status,200);
  const grant=app.db.prepare("SELECT id FROM grants WHERE user_id='u-manager-n' AND capability='meter.read'").get();
  app.db.prepare('UPDATE grants SET revoked_at=? WHERE id=?').run(new Date().toISOString(),grant.id);
  assert.equal((await history(actor,{runId:first.entityId})).status,404);
  assert.deepEqual(dataOf(await history(actor,{})).items,[]);
  assert.equal((await request()).status,404);
  assert.equal((await mutate(port,actor,'/balance/assistant/chat',{message:'Continue',conversationId:first.result.conversationId},1)).status,404);
  assert.equal(calls,1);
});

test('document renderer returns a bounded first page and keeps incomplete files out of recognition',async t=>{
  const { renderFirstPage }=await import('../src/balance/assistant-pdf.js');
  const { readFile }=await import('node:fs/promises');
  const pdf=await readFile(new URL('../data/acceptance/invoice.pdf',import.meta.url));
  let rendered;
  try {rendered=await renderFirstPage(pdf);}
  catch(error) {if(error.message.includes('renderer is unavailable')) return t.skip('install optional pdftoppm on Linux'); throw error;}
  const bytes=Buffer.from(rendered,'base64');
  assert.equal(bytes.subarray(0,2).toString('hex'),'ffd8');
  assert.ok(bytes.length<4*1024*1024);
  await assert.rejects(renderFirstPage(Buffer.from('%PDF-1.4 truncated')),{code:'unsupported_media'});
});
