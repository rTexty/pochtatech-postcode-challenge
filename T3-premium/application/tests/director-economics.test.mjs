import assert from 'node:assert/strict';
import test from 'node:test';
import {computeAdminModel,computeHomeTermsScenario,creditMath,scalePreset} from '../src/model.js';
import {annualIndependentCreditProjection} from '../src/util.js';

test('Credit caps, provision and downside are different quantities',()=>{
 const quote=creditMath({windows:20,missBp:200});
 assert.equal(quote.uncappedKop,20000);
 assert.equal(quote.expectedKop,19615);
 assert.equal(quote.worstKop,100000);
 assert.equal(quote.policyReserveKop,29423);
 assert.equal(creditMath({windows:20,missBp:200,yearRemaining:1}).expectedKop,16620);
 assert.equal(annualIndependentCreditProjection({}).expectedKop,235345);
});
test('A shared depot shock affects expected uncapped cost as well as expected capped cost',()=>{
 const model=computeAdminModel({...scalePreset(10000),correlation:'depot',depotFirms:200,depotMisses:3,missBp:200});
 assert.equal(model.worstCreditKop,20000000);
 assert.equal(model.cappedExpectedCreditKop,400000);
 assert.equal(model.uncappedKop,600000);
});
test('Multi-location wrapper is priced once per firm, with paid meter excluded',()=>{
 for(const [units,gross] of [[1000,20610000],[10000,241520000],[100000,2769400000]]){
  const m=computeAdminModel(scalePreset(units));
  assert.equal(m.wrapperMrrKop+m.homeMrrKop,gross);
 }
 const m=computeAdminModel(scalePreset(1000));
 assert.equal(m.profitKop,-44340000);assert.equal(m.headlineProfitKop,-44700000);
 assert.match(m.realizedProfitInterpretation,/modeled contribution after fixed-cost burden/);
 assert.match(m.realizedProfitInterpretation,/not an observed cash result/);
});
const use=(storage,also=false)=>({mode:'active',storage,packaging:also,pickup:also,missed:also});
test('Redeeming earned storage vintages together can exceed the current cash month while respecting each earned limit',()=>{
 const m=computeHomeTermsScenario({variant:'annual_5pct_storage_carry',actions:[use('none'),use('both',true)]});
 assert.equal(m.realizedCostByCategory.storage,2400);
 assert.equal(m.earnedKop,5510);
 const uses=m.vintages.flatMap(v=>v.attributions).filter(x=>x.category==='storage');
 assert.deepEqual(uses.map(x=>x.vintageId).sort(),['v1','v2']);
});
test('Spend and remedy caps recompute when a price falls',()=>{
 const list=computeHomeTermsScenario({variant:'annual_list',actions:[use('current',true)]});
 const discount=computeHomeTermsScenario({variant:'annual_10pct',actions:[use('current',true)]});
 assert.equal(list.policy.headroomKop,1440);
 assert.equal(discount.policy.shortfallKop,1344);
 assert.equal(list.annualizedMaximums.serviceKop,16800);
 assert.equal(list.annualizedMaximums.remedyKop,7200);
});
