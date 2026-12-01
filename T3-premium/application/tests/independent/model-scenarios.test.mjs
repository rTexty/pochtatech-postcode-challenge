import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startProduct,
  loginAs,
  newSession,
  productModule,
  assertSuccess,
  assertError,
  idempotencyKey,
  count
} from './harness.mjs';

const runtime = test;

const active = (overrides = {}) => ({ mode: 'active', storage: 'none', packaging: false, pickup: false, missed: false, ...overrides });
const pause = () => ({ mode: 'pause', storage: 'none', packaging: false, pickup: false, missed: false });
const cancel = () => ({ mode: 'cancel', storage: 'none', packaging: false, pickup: false, missed: false });

test('[model] credit math reproduces caps, expected values and 1.5x reserve', async () => {
  const { creditMath } = await productModule('model');
  assert.deepEqual(creditMath({ windows: 20, missBp: 200 }), {
    remainingPeriod: 2,
    remainingYear: 12,
    uncappedKop: 20000,
    expectedKop: 19615,
    worstKop: 100000,
    policyReserveKop: 29423
  });
  assert.equal(creditMath({ windows: 20, missBp: 500 }).expectedKop, 45284);
  assert.equal(creditMath({ windows: 20, missBp: 500 }).policyReserveKop, 67926);
  assert.equal(creditMath({ windows: 20, missBp: 200, periodRemaining: 1 }).expectedKop, 16620);
  assert.equal(creditMath({ windows: 20, missBp: 200, periodRemaining: 0 }).expectedKop, 0);
  assert.equal(creditMath({ windows: 20, missBp: 200, yearRemaining: 0 }).expectedKop, 0);
  assert.equal(creditMath({ windows: 20, missBp: 0 }).expectedKop, 0);
  const reserve = creditMath({ windows: 20, missBp: 200 }).policyReserveKop;
  assert.equal(reserve, Math.ceil((19615 * 3) / 2));
});

test('[model] annual independent projection keeps precision and worst case', async () => {
  const { annualIndependentCreditProjection } = await productModule('util');
  const projection = annualIndependentCreditProjection({ windowsPerMonth: 20, missBp: 200, months: 12, periodCap: 2, yearCap: 12, creditKop: 50000 });
  assert.equal(projection.expectedKop, 235345);
  assert.equal(projection.worstKop, 600000);
  const last = projection.distribution.reduce((sum, entry) => sum + entry.probability, 0);
  assert.ok(Math.abs(last - 1) < 1e-9, 'distribution must be complete');
});

test('[model] 1k unit economics reconcile projected and realized columns', async () => {
  const { computeAdminModel, scalePreset } = await productModule('model');
  const preset = scalePreset(1000);
  const model = computeAdminModel(preset);
  assert.equal(preset.firmCount, 100);
  assert.equal(preset.locationCount, 300);
  assert.equal(preset.homeCount, 900);
  assert.equal(model.wrapperMrrKop, 18000000);
  assert.equal(model.homeMrrKop, 2610000);
  assert.equal(model.wrapperMrrKop + model.homeMrrKop, 20610000);
  assert.equal(model.cappedExpectedCreditKop, 1961455);
  assert.equal(model.postedCreditKop, 10000000);
  assert.notEqual(model.cappedExpectedCreditKop, model.postedCreditKop, 'expected and posted claims must stay separate');
  assert.equal(model.reserveKop, 2942183);
  assert.equal(model.fundedReserveKop, 0);
  assert.equal(model.unfundedReserveKop, 2942183);
  assert.equal(model.worstCreditKop, 10000000);
  assert.equal(model.homeContributionKop, 360000);
  assert.equal(model.projectedContributionKop, 13698545);
  assert.equal(model.realizedContributionKop, 5660000);
  assert.equal(model.projectedProfitKop, -36301455);
  assert.equal(model.profitKop, -44340000);
  assert.equal(model.projectedHeadlineProfitKop, -36661455);
  assert.equal(model.headlineProfitKop, -44700000);
  assert.equal(model.annualCreditProjection.expectedKop, 235345);
  assert.equal(model.acquisitionKop, null);
  assert.equal(model.profitAfterAcquisitionKop, null);
});

test('[model] depot shock uses one shared Bernoulli event and caps exposure', async () => {
  const { computeAdminModel, scalePreset } = await productModule('model');
  const preset = scalePreset(1000);
  const depot = computeAdminModel({
    ...preset,
    firmCount: 200,
    locationCount: 600,
    depotFirms: 200,
    depotMisses: 2,
    correlation: 'depot'
  });
  assert.equal(depot.cappedExpectedCreditKop, 400000);
  assert.equal(depot.worstCreditKop, 20000000);
  assert.equal(depot.homeCount, 800);
  const excluded = computeAdminModel({ ...preset, firmCount: 200, locationCount: 600, depotFirms: 0, depotMisses: 0, correlation: 'depot' });
  assert.equal(excluded.cappedExpectedCreditKop, 0);
  assert.equal(excluded.worstCreditKop, 0);
  assert.throws(() => computeAdminModel({ ...preset, depotFirms: 101, depotMisses: 2, correlation: 'depot' }), (error) => error.code === 'INVALID_INPUT');
  assert.throws(() => computeAdminModel({ ...preset, depotFirms: 10, depotMisses: 21, correlation: 'depot' }), (error) => error.code === 'INVALID_INPUT');
});

test('[model] zero divisor, CAC/churn null and positive churn LTV', async () => {
  const { computeAdminModel, scalePreset } = await productModule('model');
  const preset = scalePreset(1000);
  const base = computeAdminModel(preset);
  assert.equal(base.aovKop, null);
  assert.equal(base.ltvKop, null);
  assert.equal(base.ltvCac, null);
  const measured = computeAdminModel({
    ...preset,
    completedBilledOrders: 10,
    billedOrderKop: 100000,
    churnBp: 1000,
    cacKop: 500
  });
  assert.equal(measured.aovKop, 10000);
  assert.notEqual(measured.ltvKop, null);
  assert.notEqual(measured.ltvCac, null);
  assert.notEqual(measured.acquisitionKop, null);
  assert.notEqual(measured.profitAfterAcquisitionKop, null);
  const zeroChurn = computeAdminModel({ ...preset, churnBp: 0, cacKop: 500 });
  assert.equal(zeroChurn.ltvKop, null, 'zero churn must not divide by zero');
  assert.notEqual(zeroChurn.acquisitionKop, null);
});

test('[gap] model inputs outside the safe integer range are rejected', async () => {
  const { computeAdminModel, scalePreset } = await productModule('model');
  const preset = scalePreset(1000);
  assert.throws(() => computeAdminModel({
    ...preset,
    incrementalJobs: Number.MAX_SAFE_INTEGER,
    jobMarginKop: Number.MAX_SAFE_INTEGER
  }), { code: 'INVALID_INPUT' });
});

test('[home-terms] monthly, annual list and 10% policy envelopes', async () => {
  const { computeHomeTermsScenario } = await productModule('model');
  const monthly = computeHomeTermsScenario({ variant: 'monthly', actions: Array.from({ length: 12 }, () => active()) });
  assert.equal(monthly.checkoutSupport, true);
  assert.equal(monthly.collectedKop, 34800);
  assert.equal(monthly.earnedKop, 34800);
  assert.equal(monthly.refundedKop, 0);
  assert.equal(monthly.remainingDeferredCashKop, 0);
  assert.equal(monthly.allocationPerVintageKop, 2900);

  const list = computeHomeTermsScenario({ variant: 'annual_list', actions: Array.from({ length: 12 }, () => active()) });
  assert.equal(list.checkoutSupport, false);
  assert.equal(list.collectedKop, 34800);
  assert.equal(list.earnedKop, 34800);
  assert.equal(list.policy.envelopeKop, 27840);
  assert.equal(list.policy.combinedIncludedKop, 26400);
  assert.equal(list.policy.headroomKop, 1440);
  assert.equal(list.policy.shortfallKop, 0);

  const ten = computeHomeTermsScenario({ variant: 'annual_10pct', actions: Array.from({ length: 12 }, () => active()) });
  assert.equal(ten.policy.envelopeKop, 25056);
  assert.equal(ten.policy.shortfallKop, 1344);
  assert.equal(ten.policy.headroomKop, -1344);
  assert.equal(ten.checkoutSupport, false);
});

test('[home-terms] annual pause and cancel refund unearned allocation', async () => {
  const { computeHomeTermsScenario } = await productModule('model');
  const scenario = computeHomeTermsScenario({
    variant: 'annual_5pct',
    actions: [active(), active(), active(), active(), pause(), cancel()]
  });
  assert.equal(scenario.collectedKop, 33060);
  assert.equal(scenario.earnedKop, 11020);
  assert.equal(scenario.refundedKop, 22040);
  assert.equal(scenario.remainingDeferredCashKop, 0);
  assert.equal(scenario.checkoutSupport, false);
  assert.ok(scenario.vintages.every((vintage) => vintage.totalUseKop <= 2500));
});

test('[gap] storage carry scenario attributes two 1200 units to two vintages', async () => {
  const { computeHomeTermsScenario } = await productModule('model');
  const scenario = computeHomeTermsScenario({
    variant: 'annual_5pct_storage_carry',
    actions: [active(), active({ storage: 'both' })]
  });
  const storage = scenario.vintages.flatMap((vintage) => vintage.attributions).filter((entry) => entry.category === 'storage');
  assert.equal(storage.length, 2);
  assert.deepEqual(storage.map((entry) => entry.amountKop), [1200, 1200]);
  assert.equal(new Set(storage.map((entry) => entry.vintageId)).size, 2);
});

test('[home-terms] impossible actions are rejected', async () => {
  const { computeHomeTermsScenario } = await productModule('model');
  const rejects = (input) => assert.throws(
    () => computeHomeTermsScenario(input),
    (error) => error.code === 'INVALID_INPUT' && error.statusCode === 400
  );
  rejects({ variant: 'annual_5pct', actions: Array.from({ length: 13 }, () => active()) });
  assert.equal(computeHomeTermsScenario({ variant: 'monthly', actions: Array.from({ length: 13 }, () => active()) }).activeVintages, 13);
  assert.equal(computeHomeTermsScenario({ variant: 'annual_5pct', actions: [pause()] }).monthlyRows[0].collectedKop, 33060);
  rejects({ variant: 'monthly', actions: [active({ missed: true })] });
  rejects({ variant: 'monthly', actions: [active({ storage: 'carry' })] });
  rejects({ variant: 'annual_5pct_storage_carry', actions: [active({ storage: 'carry' })] });
  rejects({ variant: 'annual_5pct', actions: [cancel(), active()] });
  rejects({ variant: 'monthly', actions: Array.from({ length: 25 }, () => active()) });
  rejects({ variant: 'nope', actions: [active()] });
  rejects({ variant: 'monthly', actions: [active(), pause(), pause(), pause()] });
});

runtime('[api] admin model returns 1k anchors and separates posted claims', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const model = assertSuccess(await admin.raw('POST', '/api/admin/model', { body: { units: 1000 }, key: idempotencyKey('model') }), 'model 1k');
  assert.equal(model.units, 1000);
  assert.equal(model.firmCount, 100);
  assert.equal(model.locationCount, 300);
  assert.equal(model.homeCount, 900);
  assert.equal(model.grossSubscriptionMrrKop, 20610000);
  assert.deepEqual(model.credit, {
    remainingPeriod: 2,
    remainingYear: 12,
    uncappedKop: 20000,
    expectedKop: 19615,
    worstKop: 100000,
    policyReserveKop: 29423
  });
  assert.equal(model.model.cappedExpectedCreditKop, 1961455);
  assert.equal(model.model.postedCreditKop, 10000000);
  assert.equal(model.model.profitKop, -44340000);
  assert.equal(model.model.headlineProfitKop, -44700000);
  assert.equal(model.model.reserveKop, 2942183);
  assert.equal(model.model.fundedReserveKop, 0);
  assert.equal(model.model.unfundedReserveKop, 2942183);
  assert.equal(model.model.annualCreditProjection.expectedKop, 235345);
});

runtime('[api] admin model handles zero adoption and 500bp', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const zero = assertSuccess(await admin.raw('POST', '/api/admin/model', { body: { units: 0 }, key: idempotencyKey('model') }), 'zero adoption');
  assert.equal(zero.units, 0);
  assert.equal(zero.grossSubscriptionMrrKop, 0);
  assert.equal(zero.zeroAdoptionKop, -50000000);
  assert.equal(zero.netWithFixedOverheadKop, -50000000);

  const five = assertSuccess(await admin.raw('POST', '/api/admin/model', { body: { units: 1000, missBp: 500 }, key: idempotencyKey('model') }), '500bp');
  assert.equal(five.credit.expectedKop, 45284);
  assert.equal(five.credit.policyReserveKop, 67926);

  assertError(await admin.raw('POST', '/api/admin/model', { body: { units: 999 }, key: idempotencyKey('model') }), 400, 'INVALID_INPUT', 'invalid units');
  assertError(await admin.raw('POST', '/api/admin/model', { body: { units: 1000, missBp: 10001 }, key: idempotencyKey('model') }), 400, 'INVALID_INPUT', 'invalid bp');
});

runtime('[gap] admin model honors depotFirms and depotMisses from the request', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const result = assertSuccess(await admin.raw('POST', '/api/admin/model', {
    body: { units: 1000, firmCount: 200, locationCount: 600, correlation: 'depot', depotFirms: 200, depotMisses: 2, missBp: 200 },
    key: idempotencyKey('model')
  }), 'depot model');
  assert.equal(result.model.cappedExpectedCreditKop, 400000);
  assert.equal(result.model.worstCreditKop, 20000000);
  assert.equal(result.model.annualCreditProjection.worstKop, 120000000);
  assert.ok(Math.abs(result.model.annualCreditProjection.expectedKop - 4800000) < 2);
});

runtime('[api] home-terms endpoint returns monthly and annual scenario receipts', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const monthly = assertSuccess(await admin.raw('POST', '/api/admin/model/home-terms', { body: {}, key: idempotencyKey('terms') }), 'default monthly');
  assert.equal(monthly.variant, 'monthly');
  assert.equal(monthly.collectedKop, 34800);
  assert.equal(monthly.checkoutSupport, true);

  const annual = assertSuccess(await admin.raw('POST', '/api/admin/model/home-terms', {
    body: { variant: 'annual_5pct', actions: [active(), active(), active(), active(), pause(), cancel()] },
    key: idempotencyKey('terms')
  }), 'annual scenario');
  assert.equal(annual.collectedKop, 33060);
  assert.equal(annual.earnedKop, 11020);
  assert.equal(annual.refundedKop, 22040);
  assert.equal(annual.checkoutSupport, false);

  const seller = await loginAs(ctx, 'seller-admin');
  assertError(await seller.raw('POST', '/api/admin/model/home-terms', { body: {}, key: idempotencyKey('terms') }), 403, 'FORBIDDEN', 'non-admin terms');
  assertError(await admin.raw('POST', '/api/admin/model/home-terms', {
    body: { variant: 'monthly', actions: Array.from({ length: 25 }, () => active()) },
    key: idempotencyKey('terms')
  }), 400, 'INVALID_INPUT', '25 actions');
});

runtime('[funnel] reconstructed six-unit counts and cutoffs', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const funnel = assertSuccess(await admin.raw('GET', '/api/admin/funnel'), 'funnel');
  assert.deepEqual(
    {
      assigned: funnel.assigned,
      exposed: funnel.exposed,
      started: funnel.started,
      gross: funnel.grossBuyers,
      net: funnel.netBuyers,
      grossExposed: funnel.grossBuyersExposed,
      netExposed: funnel.netBuyersExposed,
      mature: funnel.mature,
      onTime: funnel.onTime,
      late: funnel.late,
      canceled: funnel.canceled,
      activated: funnel.activated,
      redeemed: funnel.redeemed,
      failedInvites: funnel.failedInvites,
      simulatedPays: funnel.simulatedPays,
      simulatedRenewals: funnel.simulatedRenewals
    },
    {
      assigned: 6,
      exposed: 5,
      started: 4,
      gross: 3,
      net: 2,
      grossExposed: 3,
      netExposed: 2,
      mature: 3,
      onTime: 1,
      late: 1,
      canceled: 1,
      activated: 1,
      redeemed: 1,
      failedInvites: 1,
      simulatedPays: 0,
      simulatedRenewals: 0
    }
  );
  assert.equal(funnel.source.realSettlement, 'historical_fixture');

  const day20 = assertSuccess(await admin.raw('GET', '/api/admin/funnel?asOf=2026-01-21T00:00:00.000Z'), 'cutoff day 20');
  assert.equal(day20.mature, 0);
  assert.equal(day20.grossBuyers, 3);
  const day3 = assertSuccess(await admin.raw('GET', '/api/admin/funnel?asOf=2026-01-04T00:00:00.000Z'), 'cutoff day 3');
  assert.equal(day3.grossBuyers, 2);
  assert.equal(day3.netBuyers, 2);
  assert.equal(day3.mature, 0);

  const rawMissing = assertSuccess(await admin.raw('GET', '/api/admin/funnel?experiment=g3-raw-missing-render'), 'missing render');
  assert.equal(rawMissing.assigned, 2);
  assert.equal(rawMissing.grossBuyers, 2);
  assert.equal(rawMissing.grossBuyersExposed, 1);
  assert.equal(rawMissing.netBuyers, 2);

  const seller = await loginAs(ctx, 'seller-admin');
  assertError(await seller.raw('GET', '/api/admin/funnel'), 403, 'FORBIDDEN', 'non-admin funnel');
  assertError(await admin.raw('GET', '/api/admin/funnel?asOf=not-a-date'), 400, 'INVALID_INPUT', 'invalid asOf');
});

runtime('[funnel] demo settlement never enters historical replay', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const home = await loginAs(ctx, 'home-demo');
  const before = assertSuccess(await admin.raw('GET', '/api/admin/funnel'), 'before');
  const quote = assertSuccess(await home.quoteHome('spread'), 'quote');
  assertSuccess(await home.checkout(quote.id), 'checkout');
  const after = assertSuccess(await admin.raw('GET', '/api/admin/funnel'), 'after');
  assert.deepEqual(after, before, 'a demo payment must not change historical replay counts');
  assert.equal(count(ctx, "event", "type = 'payment_simulated'"), 1);
});
