import { columnOf, parseCsvBuffer, readXlsxGrid } from '../tests/independent/harness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';
test('one signed allocation per payer, one shared cost, same scoped exports after F1', async t=>{
 const {port,app}=await startTestApp(t);
 const actor=await login(port,'poster-n'), branch=await login(port,'employee-n');
 const path='/settlement-groups/F2-SHARED';
 assert.equal((await rawRequest(port,'GET',path,branch)).status,403);
 const f=dataOf(await mutate(port,actor,'/adjustments/p1-rev-01/post',{approvalId:'ap-p1-rev-01',settlementEvidenceId:'ev-p1-debit',documentLineKey:'1'},2,'example-settlement'));
 assert.equal(f.result.netK,1100);
 const packet=dataOf(await rawRequest(port,'GET',path,actor));
 assert.deepEqual(packet.riderComparison, { reviewedCount: 2, collectibleCount: 1, grossK: 10000,
  averagePerReviewedK: 5000, averagePerCollectibleK: 10000, sourceId: 'T2-C01', basis: 'synthetic_rider_comparison' });
 assert.equal(packet.totals.accountCount,4);assert.equal(packet.totals.sharedCostK,600);
 assert.equal(packet.rows.filter(r=>r.kind==='shared_cost').length,1);
 assert.equal(packet.rows.find(r=>r.accountId==='P4'&&r.payer==='post').claimK,0);
 const p1=packet.rows.find(r=>r.accountId==='P1'&&r.payer==='post');
 assert.deepEqual([p1.billedShareK,p1.replayedShareK,p1.claimK,p1.settledK,p1.costK,p1.netK],[45750,43200,2550,1500,400,1100]);
 assert.equal(packet.totals.netK,packet.rows.reduce((a,r)=>a+r.netK,0));
 for(const format of ['csv','xlsx']){
 const out=dataOf(await mutate(port,actor,'/reports',{kind:'settlement_group',format,targetId:'F2-SHARED',context:{}},0,'packet-'+format));
 const url='/reports/'+out.result.reportId+'?download=1';const binary=await fetch('http://127.0.0.1:'+port+'/api'+url,{headers:{cookie:actor.cookie}});
 const metadata=dataOf(await rawRequest(port,'GET','/reports/'+out.result.reportId,actor));
 assert.deepEqual(metadata.manifest.riderComparison,packet.riderComparison);
 assert.equal(binary.status,200);
 const bytes=Buffer.from(await binary.arrayBuffer());
 const rows = format === 'csv' ? parseCsvBuffer(bytes) : workbookRows(bytes);
 assert.equal(rows.length, 9);
 for (const [index, row] of rows.entries()) {
  const expected = packet.rows[index];
  assert.equal(row.id, expected.id);
  assert.equal(row.payer, expected.payer);
  for (const field of ['billedShareK', 'replayedShareK', 'claimK', 'settledK', 'costK', 'netK']) {
   assert.equal(row[field] === '' || row[field] === null ? null : Number(row[field]), expected[field]);
  }
 }
 for (const [key, expected] of Object.entries(packet.riderComparison)) {
  assert.equal(String(rows[0]['rider_' + key]), String(expected));
 }
 assert.equal((await rawRequest(port,'GET',url,branch)).status,403);
 app.db.prepare("UPDATE grants SET revoked_at='2026-01-01' WHERE user_id='u-poster-n' AND capability='finance.packet.export'").run();
 assert.equal((await rawRequest(port,'GET',url,actor)).status,403);
 app.db.prepare("UPDATE grants SET revoked_at=NULL WHERE user_id='u-poster-n' AND capability='finance.packet.export'").run();
 }
});

function workbookRows(bytes) {
 const [header, ...body] = readXlsxGrid(bytes).grid;
 const keys = Object.values(header.cells).map((cell) => cell.text);
 return body.map((row) => Object.fromEntries(keys.map((key, index) => {
  const cell = row.cells[columnOf(null, index)];
  return [key, cell?.numeric ?? cell?.text ?? null];
 })));
}
