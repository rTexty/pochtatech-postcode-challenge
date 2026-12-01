import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finitePopulationInterval } from '../src/balance/inspection.js';
test('finite population interval covers all completions of an empty sample and is exact under census', () => {
  assert.deepEqual(finitePopulationInterval(10,0,0),[0,10]);
  assert.deepEqual(finitePopulationInterval(10,10,3),[3,3]);
  assert.deepEqual(finitePopulationInterval(10,5,0),[0,3]);
  assert.deepEqual(finitePopulationInterval(10,5,5),[7,10]);
});

import { startTestApp, rawRequest, mutate, dataOf, login } from './helpers.js';
test('winter mode revision, scoped route preview, atomic reservation and double-book rejection',async t=>{
  const {port} = await startTestApp(t);
  const manager=await login(port,'manager-n'), ops=await login(port,'ops-n');
  const call=(auth,op,body)=>rawRequest(port,'POST','/balance/field/'+op,{...auth,body});
  const mode={facilityId:'N-03',effectiveAt:'2026-12-01T00:00:00Z',mode:'conserved',readyBy:'2026-12-06',
    ownerId:'u-ops-n',source:'building manager inspection',requiredResources:['heat'],workIds:['work-verification-1']};
  dataOf(await mutate(port,manager,'/balance/field/mode',mode));
  const campaign=dataOf(await rawRequest(port,'POST','/balance/field/campaign',{...ops,body:{region:'north',asOf:'2026-12-08T00:00:00Z'}}));
  const seasonal=campaign.items.find(row=>row.facilityId==='N-03');
  assert.equal(seasonal.readiness,'overdue');
  assert.deepEqual(seasonal.pendingWork,['work-verification-1']);
  assert.deepEqual(dataOf(await call(manager,'passport',{facilityId:'N-03',asOf:'2026-12-05T12:00:00Z'})).requiredResources,['heat']);
  const slot={access:true,accessFrom:'2026-12-05T08:00:00Z',accessTo:'2026-12-05T15:00:00Z',resourceIds:['tester-1']};
  const body={team:'team-north-1',skills:['pressure','electrical'],resources:['tester-1'],startAt:slot.accessFrom,endAt:slot.accessTo,travel:[],
    stops:[{...slot,workId:'work-maintenance-1'},{...slot,workId:'work-verification-1'}]};
  const preview=dataOf(await call(ops,'preview',body));
  assert.equal(preview.selected.length,2);
  const saved=dataOf(await mutate(port,ops,'/balance/field/book',{...body,digest:preview.digest}));
  assert.equal(dataOf(await call(ops,'trip',{id:saved.entityId})).selected.length,2);
  assert.equal((await mutate(port,ops,'/balance/field/book',{...body,digest:preview.digest})).status,409);
});
test('random inspection sample records coverage without inventing outcomes',async t=>{
  const {port,app}=await startTestApp(t);
  app.db.prepare("UPDATE cases SET status='declined' WHERE facility_id IN ('N-A','N-B')").run();
  const manager=await login(port,'manager-n');
  const receipt=dataOf(await mutate(port,manager,'/balance/inspection/draw',{budgetK:5000,visitK:3000,limit:5}));
  assert.equal(receipt.result.assignments.length,1);
  assert.equal(receipt.result.remainingK,2000);
  assert.equal(receipt.result.pending,1);
  const sweep=dataOf(await rawRequest(port,'POST','/balance/inspection/sweep',{...manager,body:{
    sampleId:receipt.entityId,valuePerPositiveK:9000,displacedPerVisitK:2000}}));
  assert.equal(sweep.remainingVisits,receipt.result.sample.population-1);
  assert.equal(sweep.costK,sweep.remainingVisits*5000);
  assert.equal(sweep.netRangeK[0],-sweep.costK);
  assert.deepEqual(receipt.result.positiveCountInterval95,[0,receipt.result.sample.population]);
});

test('inspection interval has at least 95% coverage under exhaustive small random samples',()=>{
  function choose(n,k) {
    if (k<0 || k>n) return 0;
    let ways=1;
    for(let i=1;i<=k;i++) ways=ways*(n-i+1)/i;
    return ways;
  }
  for(let N=1;N<=15;N++) for(let n=0;n<=N;n++) for(let K=0;K<=N;K++){
    let missed=0;
    for(let x=Math.max(0,n+K-N);x<=Math.min(n,K);x++){
      const [lo,hi]=finitePopulationInterval(N,n,x);
      if(K<lo || K>hi) missed+=choose(K,x)*choose(N-K,n-x);
    }
    assert.ok(missed/choose(N,n)<=0.05+1e-12);
  }
});

test('an instrument certificate is checked against the scheduled visit and its issuing document',async t=>{
  const {port}=await startTestApp(t);
  const ops=await login(port,'ops-n');
  const evidence=dataOf(await mutate(port,ops,'/evidence',{parentKind:'branch',parentId:'N-03',kind:'instrument_calibration',
    date:'2026-12-01',fileName:'tester-cert.pdf',mime:'application/pdf',base64:Buffer.from('%PDF-1.4 synthetic calibration instrument').toString('base64'),
    signer:'Regional inspector',documentRef:'CERT-17'}));
  const cert={resource:'calibrator-17',facilityId:'N-03',evidenceId:evidence.entityId,validFrom:'2026-12-01T00:00:00Z',validUntil:'2026-12-04T00:00:00Z'};
  dataOf(await mutate(port,ops,'/balance/field/certify',cert));
  const slot={access:true,accessFrom:'2026-12-05T08:00:00Z',accessTo:'2026-12-05T15:00:00Z',resourceIds:['calibrator-17']};
  const b={team:'team-north-1',skills:['pressure'],resources:['calibrator-17'],startAt:slot.accessFrom,endAt:slot.accessTo,travel:[],
    stops:[{...slot,workId:'work-verification-1'}]};
  const plan=()=>rawRequest(port,'POST','/balance/field/preview',{...ops,body:b}).then(dataOf);
  assert.equal((await plan()).skipped[0].reason,'calibration_expired');
  dataOf(await mutate(port,ops,'/balance/field/certify',{...cert,validUntil:'2027-01-01T00:00:00Z'},1));
  assert.equal((await plan()).selected[0].certificates[0].evidenceId,evidence.entityId);
});
