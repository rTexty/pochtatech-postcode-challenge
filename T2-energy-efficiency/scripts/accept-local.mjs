// Local acceptance against a new synthetic database. Production data is never opened.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createApp } from '../src/server.js';
import { copyVerifiedDatabase } from './database-copy.js';
import { dataOf, login, mutate, rawRequest } from '../test/helpers.js';

const dir=mkdtempSync(join(tmpdir(),'balance-accept-'));
const times={};
async function measure(name,fn) {
  const start=performance.now();
  const result=await fn();
  times[name]=Number((performance.now()-start).toFixed(2));
  return result;
}
async function open(name) {
  const app=createApp({dbFile:join(dir,name),mode:'demo'});
  await new Promise((resolve,reject)=>app.server.once('error',reject).listen(0,'127.0.0.1',resolve));
  return {...app,port:app.server.address().port};
}
async function close(app) {
  await new Promise(resolve=>app.server.close(resolve));
  app.db.close();
}
let app;
try {
  app=await measure('cleanStart',()=>open('live.db'));
  const {port,db}=app;
  const count=db.prepare('SELECT COUNT(*) n FROM facilities').get().n;
  assert.ok(count>=38000);
  const regional=await login(port,'regional-n'), manager=await login(port,'manager-n'), ops=await login(port,'ops-n'), admin=await login(port,'it-n');
  const get=(actor,url)=>rawRequest(port,'GET',url,actor).then(dataOf);
  const post=(actor,url,body)=>rawRequest(port,'POST',url,{...actor,body}).then(dataOf);
  const put=(actor,url,body,version=0)=>mutate(port,actor,url,body,version).then(dataOf);
  const facility=await measure('facilityDetail',()=>get(manager,'/branches/SYN-00001'));
  assert.equal(facility.current.facility_id,facility.id);
  const network=await measure('networkComparison',()=>get(regional,'/network?resource=electricity&limit=10'));
  assert.ok(network.total>=30400);
  const costs=await measure('invoiceReplay',()=>get(regional,'/invoices/inv-OCT-1-202610'));
  assert.equal(costs.replayedK,52000);
  const cases=await Promise.all(['case-a-price','case-b-water'].map(id=>get(manager,'/cases/'+id)));
  assert.equal(cases[0].deltaK,cases[1].deltaK);
  assert.equal(cases[0].buckets.find(x=>x.key==='price').amountK,300000);
  assert.equal(cases[1].buckets.find(x=>x.key==='unresolved').amountK,300000);
  const proposal=await put(regional,'/balance/planning/proposal-create',{region:'north',facilityId:'N-A',accountId:'ACC-A-W',resource:'water',
    measure:'repair',contractor:'synthetic team',title:'Fixture repair',capexK:10000,baselineAnnualK:200000,promisedEffectPercent:'20',teamMinutes:30,state:'draft'});
  const simulate=budgetK=>post(regional,'/balance/planning/portfolio',{region:'north',budgetK,teams:1,includeDrafts:true});
  assert.equal((await measure('portfolio',()=>simulate(20000))).selected.length,1);
  assert.equal((await simulate(0)).selected.length,0);
  const draft=await put(admin,'/balance/reference/draft',{key:'audit_floor_area',kind:'field',label:'Measured area',
    definition:{target:'facility',scalar:'number',unit:'m2',role:'SPECIFIC_DENOMINATOR',constraints:{},roleParams:{}},effectiveFrom:'2026-12-06',reason:'fixture area'});
  const seq=db.prepare("SELECT value FROM meta WHERE key='commitSeq'").get().value;
  const preview=await measure('referencePreview',()=>post(admin,'/balance/reference/preview',{draftId:draft.entityId,limit:100}));
  assert.equal(preview.valid,true,JSON.stringify(preview.errors));
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='commitSeq'").get().value,seq);
  assert.ok(preview.invariants.targetCoverage.fullCoverage && preview.invariants.targetCoverage.total>=30400);
  await put(admin,'/balance/reference/publish',{draftId:draft.entityId,previewHash:preview.previewHash},draft.version);
  assert.equal((await get(regional,'/invoices/inv-OCT-1-202610')).replayedK,costs.replayedK);
  const imported=await measure('twoReadingImportPreview',()=>put(ops,'/imports',{fileName:'field.csv',csvText:'meter_id,register,observed_at,value,unit\nm-n03-water,main,2026-12-01T09:00:00.000Z,1100,m3\nm-n03-gas,main,2026-12-01T09:00:00.000Z,10,m3'}));
  await measure('twoReadingImportCommit',()=>put(ops,'/imports/'+imported.result.batchId+'/commit',{digest:imported.result.digest},1));
  const report=await measure('networkCsv',()=>put(regional,'/reports',{kind:'network',format:'csv',context:{region:'north',resource:'electricity'}}));
  const issued=await get(regional,'/reports/'+report.entityId);
  const hash=issued.sha256;
  const downloadPath='/reports/'+report.entityId+'/download';
  const original=await rawRequest(port,'GET',downloadPath,regional);
  assert.equal(original.status,200);
  assert.equal(original.payload.length,issued.bytes);
  assert.equal(createHash('sha256').update(original.payload).digest('hex'),hash);
  await measure('onlineBackup',()=>copyVerifiedDatabase(app.dbFile,join(dir,'backup.db')));
  await close(app); app=null;
  await measure('restoreCopy',()=>copyVerifiedDatabase(join(dir,'backup.db'),join(dir,'restore.db'),{restore:true}));
  app=await measure('restoredStart',()=>open('restore.db'));
  const recovered=await login(app.port,'regional-n');
  assert.equal(dataOf(await rawRequest(app.port,'GET','/reports/'+report.entityId,recovered)).sha256,hash);
  const restored=await rawRequest(app.port,'GET',downloadPath,recovered);
  assert.equal(restored.status,200);
  assert.deepEqual(restored.payload,original.payload);
  assert.equal(app.db.prepare('SELECT id FROM planning_proposals WHERE id=?').get(proposal.entityId).id,proposal.entityId);
  console.log(JSON.stringify({node:process.version,facilities:count,networkRows:network.total,comparisonK:cases.map(x=>x.deltaK),
    semanticCoverage:preview.invariants.targetCoverage,invoiceK:costs.replayedK,csvBytes:issued.bytes,csvSha256:hash,restoredReportIdentical:true,timingsMs:times},null,2));
} finally { if (app) await close(app); rmSync(dir,{recursive:true,force:true}); }
