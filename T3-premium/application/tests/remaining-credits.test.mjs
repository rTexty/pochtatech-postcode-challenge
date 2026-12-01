import test from 'node:test';
import assert from 'node:assert/strict';
import { computeAdminModel, scalePreset } from '../src/model.js';
import { annualIndependentCreditProjection } from '../src/util.js';

for (const correlation of ['independent','depot']) {
  test('contract-year remaining balance governs projected '+correlation+' additional credits', () => {
    const inputs = {...scalePreset(1000), firmCount:1, locationCount:1, windowsPerFirm:2,
      correlation, depotFirms:1, depotMisses:2, missBp:10000, remainingPeriodCredits:0};
    const used = computeAdminModel({...inputs, remainingYearCredits:0});
    const oneLeft = computeAdminModel({...inputs, remainingYearCredits:1});
    for (const key of ['expectedKop','worstKop','remainingMaximumKop']) {
      assert.equal(used.annualCreditProjection[key],0,key);
      assert.equal(oneLeft.annualCreditProjection[key],50000,key);
    }
    assert.equal(used.annualCreditProjection.contractualMaximumKop,600000);
    assert.equal(oneLeft.cappedExpectedCreditKop,0);
  });
}
test('a first window with no remaining allowance contributes zero probability mass to new payments', () => {
  const terms = {windowsPerMonth:1, missBp:5000, periodCap:2, yearCap:12,
    firstPeriodRemaining:0, yearRemaining:2, creditKop:50000};
  const currentMonth=annualIndependentCreditProjection({...terms,months:1});
  assert.equal(currentMonth.expectedKop,0);
  const three=annualIndependentCreditProjection({...terms,months:3});
  assert.equal(three.expectedKop,50000);
  assert.equal(three.worstKop,100000);
  assert.deepEqual(three.distribution.filter(x=>x.probability>0).map(x=>[x.used,x.probability]),[[0,.25],[1,.5],[2,.25]]);
});
