import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { exerciseMeasurement, grantFixtureAssignee } from '../src/measurement-fixture.js';
import { startTestApp, login, mutate, rawRequest, dataOf } from './helpers.js';

test('G: contractor evidence, independent field verification and closure share one case history',async t=>{
  const {port,app}=await startTestApp(t);
  grantFixtureAssignee(app.db);
  const prior=process.env.BALANCE_MEASUREMENT_DEMO;
  process.env.BALANCE_MEASUREMENT_DEMO='1';
  t.after(()=>{if(prior===undefined) delete process.env.BALANCE_MEASUREMENT_DEMO; else process.env.BALANCE_MEASUREMENT_DEMO=prior;});
  const manager=await login(port,'manager-n');
  const caseId='case-twin-water';
  const command=(op,body,v)=>mutate(port,manager,'/balance/collaboration/'+op,body,v).then(dataOf);
  const room=()=>rawRequest(port,'POST','/balance/collaboration/room',{...manager,body:{caseId}}).then(dataOf);
  const before=await room();
  assert.equal(before.case.deltaK,300000);
  let evidenceId;
  const verified=await exerciseMeasurement({port,login,mutate,rawRequest,dataOf,checkpoint:async(phase,{workId})=>{
    if(phase!=='reviewed') return;
    const invite=await command('invite',{caseId,kind:'contractor',label:'Local acceptance contractor',workId,scope:{ops:['view','submit'],workId}},before.case.version);
    const upload=await rawRequest(port,'POST','/balance/collaboration/external-submit',{body:{
      token:invite.result.token,operationId:'field-evidence-G',kind:'completion_photo',fileName:'register.png',mime:'image/png',
      base64:readFileSync(new URL('../data/acceptance/register.png',import.meta.url)).toString('base64'),note:'Register inspected after maintenance',workId}});
    evidenceId=dataOf(upload).result.evidenceId;
    assert.equal(dataOf(upload).result.state,'pending_review');
    const review=await command('review-submission',{evidenceId,verdict:'accept',note:'Assigned intervention and meter evidence checked'},0);
    assert.equal(review.result.verdict,'accept');
  }});
  assert.equal(verified.result.state,'verified');
  const action=(body,v)=>mutate(port,manager,'/cases/'+caseId+'/action',body,v).then(dataOf);
  const proposed=await action({action:'propose',disposition:'physical'},before.case.version);
  const approved=await action({action:'approve',workId:verified.workId},proposed.version);
  const closed=await action({action:'close',workId:verified.workId,reason:'Verified intervention recorded'},approved.version);
  const after=await room();
  assert.equal(after.case.status,'closed');
  assert.equal(after.case.version,closed.version);
  assert.ok(after.submissions.some(s=>s.evidenceId===evidenceId && s.review.verdict==='accept'));
  assert.ok(after.work.some(w=>w.id===verified.workId && w.state==='verified'));
  assert.ok(after.timeline.some(e=>e.type==='collab.evidence.reviewed'));
});
