import test from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp,login,rawRequest,mutate,dataOf} from './helpers.js';
test('sublease statement conserves the payer share and requires three separate principals', async t=>{
  const {app,port}=await startTestApp(t);
  const maker=await login(port,'maker-n'),checker=await login(port,'checker-n'),poster=await login(port,'poster-n');
  // An uploaded contractual instrument, with assertions subsequently reviewed by the checker.
  app.db.prepare("INSERT INTO evidence SELECT 'sublease',parent_kind,parent_id,'sublease',date,file_name,mime,bytes,digest,signer,'contract A',scope_json,'[]',NULL,NULL,created_at FROM evidence WHERE id='ev-terms-generic'").run();
  const url='/balance/allocation/';
  const input={invoiceId:'inv-P1-202611',payer:'post',documentId:'sublease',shares:{retained:'0.7',tenant_18:'0.3'}};
  const draft=dataOf(await mutate(port,maker,url+'draft',input));
  assert.equal(Object.values(draft.result.amountsK).reduce((a,b)=>a+b,0),draft.result.baseK);
  const id=draft.entityId;
  assert.equal((await mutate(port,maker,url+'approve',{id},1)).status,403);
  dataOf(await mutate(port,checker,url+'approve',{id},1));
  dataOf(await mutate(port,poster,url+'record',{id},2));
  assert.equal(dataOf(await rawRequest(port,'POST',url+'statement',{...poster,body:{id}})).state,'recorded');
});
