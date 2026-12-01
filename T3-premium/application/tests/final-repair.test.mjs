import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertError, assertPaymentConservation, assertSuccess, businessQuoteInput, count,
  FIXTURE_CLOCK, HOME_DUE, homeQuoteInput, idempotencyKey,
  loginAs, newSession, row, startProduct
} from './independent/harness.mjs';

const post = (session, path, body, key = idempotencyKey('final')) => session.raw('POST', path, { body, key });
const read = async (session, path) => assertSuccess(await session.raw('GET', path));
const miss = { disposition: 'operator_miss', actualAt: null, evidenceCode: 'fixture_no_arrival' };
const publish = (admin, baseVersion, effectiveAt, rowId, amountKop, effectiveTo = null) =>
  post(admin, '/api/admin/catalog', { baseVersion, effectiveAt, changes: [{ rowId, amountKop, effectiveTo, source: 'synthetic regression' }] });

async function buyHome(ctx) {
  const home = await loginAs(ctx, 'home-demo');
  const quote = assertSuccess(await home.quoteHome());
  return { home, ...assertSuccess(await home.checkout(quote.id)) };
}

test('ended pause metadata is cleared and expiry is terminal', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const { home, subscriptionId } = await buyHome(ctx);
  const path = `/api/sub/${subscriptionId}`;
  assertSuccess(await post(home, path, { action: 'pause', length: 1 }));
  assertSuccess(await admin.advance('2027-01-27T07:05:00Z'));
  const active = (await read(home, '/api/home')).subscription;
  assert.deepEqual([active.status, active.pauseOrdinals, active.pauseLength, active.pauseStartOrdinal], ['active', '[]', null, null]);
  assertSuccess(await post(home, path, { action: 'pause', length: 1 }));
  assertSuccess(await post(home, path, { action: 'resume' }));
  assertSuccess(await publish(admin, await home.catalog().then(c => c.version), '2027-02-27T07:05:00Z', 'row-postage-31311', 31312));
  assertSuccess(await admin.advance('2027-03-06T07:05:00.001Z'));
  assertError(await post(home, path, { action: 'cancel' }), 409, 'NOT_DUE');
  assert.equal((await read(home, '/api/home')).subscription.status, 'expired');
});

test('fresh request keys use current dated pricing and grace terms while old receipts stay frozen', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const admin = await loginAs(ctx, 'post-admin');
  const key = idempotencyKey('old-quote');
  const old = await home.quoteHome('spread', { key });
  const book = assertSuccess(await publish(admin, (await home.catalog()).version, FIXTURE_CLOCK, 'row-postage-31311', 31312));
  assert.equal((await home.quoteHome('spread', { key })).text, old.text);
  const fresh = assertSuccess(await home.quoteHome());
  assert.equal(fresh.version, book.version);
  assert.equal(fresh.evidence.postageKop, 290426);
  assertError(await home.checkout(fresh.id, { termsVersion: old.json.data.termsVersion }), 409, 'STALE_QUOTE');
  const order = assertSuccess(await home.checkout(fresh.id, { termsVersion: fresh.termsVersion }));
  assertSuccess(await publish(admin, book.version, HOME_DUE, 'row-postage-31311', 31313));
  assertSuccess(await admin.advance(HOME_DUE));
  const view = await read(home, '/api/home');
  assert.equal(view.subscription.status, 'grace');
  assertError(await post(home, `/api/sub/${order.subscriptionId}`, { action: 'renew', termsVersion: fresh.termsVersion }), 409, 'TERMS_CHANGED');
  assertSuccess(await post(home, `/api/sub/${order.subscriptionId}`, { action: 'renew', termsVersion: view.currentTermsVersion }));
  assertPaymentConservation(ctx);
});

test('scenario and contractual credit exposure are separate for zero probability and excluded depots', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const depot = assertSuccess(await post(admin, '/api/admin/model', { units: 1000, firmCount: 200, locationCount: 600, correlation: 'depot', depotFirms: 200, depotMisses: 0, missBp: 200 }));
  assert.deepEqual([depot.credit.expectedKop, depot.credit.worstKop, depot.worstCreditKop, depot.contractualMaximumCreditKop], [0, 0, 0, 20000000]);
  const zero = assertSuccess(await post(admin, '/api/admin/model', { units: 1000, missBp: 0 }));
  assert.deepEqual([zero.worstCreditKop, zero.credit.worstKop, zero.annualCreditProjection.worstKop], [0, 0, 0]);
  assert.equal(zero.annualCreditProjection.contractualMaximumKop, 600000);
  assert.equal(zero.contractualMaximumCreditKop, 10000000);
});

test('native consent choices persist independently and mapped terms appear in the census', async (t) => {
  const ctx = await startProduct(t);
  const anon = await newSession(ctx);
  const base = { fixtureUnitId: 'wl-synthetic-001', consentVersion: 'demo-v1' };
  for (const [form, feedback, marketing] of [[base, false, false], [{ ...base, feedbackConsent: 'on' }, true, false], [{ ...base, marketingConsent: 'on' }, false, true]]) {
    const result = assertSuccess(await anon.raw('POST', '/api/waitlist', { form, key: idempotencyKey('native') }));
    assert.deepEqual([result.feedbackConsent, result.marketingConsent], [feedback, marketing]);
  }
  const { home } = await buyHome(ctx);
  const admin = await loginAs(ctx, 'post-admin');
  assertSuccess(await post(home, '/api/telemetry', { type: 'offer_rendered', subjectId: 'hh-demo' }));
  assertSuccess(await post(home, '/api/telemetry', { type: 'terms_viewed', subjectId: 'hh-demo' }));
  const census = await read(admin, '/api/admin/funnel?experiment=demo-census');
  assert.deepEqual([census.exposed, census.termsViewed, census.started, census.simulatedPays, census.grossBuyers], [1, 1, 1, 1, null]);
});

test('served pickup updates tracking and blocks reversal after terminal handover', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await buyHome(ctx);
  const admin = await loginAs(ctx, 'post-admin');
  const parcelId = 'parcel-home-1';
  const benefit = assertSuccess(await post(home, '/api/benefits/storage', { action: 'redeem', parcelId, jobRef: 'extension' }));
  const window = assertSuccess(await post(home, '/api/windows', { slotId: 'slot-h01', parcelId, jobRef: 'pickup', acceptOverage: false }));
  const actualAt = '2026-12-03T09:05:00.000Z';
  assertSuccess(await admin.advance(actualAt));
  const path = `/api/windows/${window.id}/resolve`;
  const outcome = { disposition: 'served', actualAt, evidenceCode: 'fixture_served' };
  const results = await Promise.all([post(admin, path, outcome), post(admin, path, outcome)]);
  assert.equal(results[0].text, results[1].text);
  const tracked = await read(home, `/api/family/parcels/${parcelId}`);
  assert.equal(tracked.status, 'picked_up');
  assert.equal(tracked.timeline.filter(event => event.status === 'picked_up').length, 1);
  assertError(await post(home, '/api/benefits/storage', { action: 'reverse', entryId: benefit.entryId }), 409, 'WINDOW_FINAL');
});

test('withdrawal preserves the old remedy in the household view after a concurrent re-purchase', async (t) => {
  const ctx = await startProduct(t);
  const { home, subscriptionId } = await buyHome(ctx);
  const admin = await loginAs(ctx, 'post-admin');
  const window = assertSuccess(await post(home, '/api/windows', { slotId: 'slot-h01', parcelId: 'parcel-home-1', jobRef: 'hold', acceptOverage: false }));
  assertSuccess(await admin.advance('2026-12-03T09:05:00Z'));
  const refunds = await Promise.all([1, 2].map(() => post(home, `/api/sub/${subscriptionId}`, { action: 'withdraw' })));
  assert.deepEqual(refunds.map(r => r.status).sort(), [200, 409]);
  const quotes = await Promise.all([home.quoteHome(), home.quoteHome()]);
  const buys = await Promise.all(quotes.map(r => home.checkout(assertSuccess(r).id, { termsVersion: r.json.data.termsVersion })));
  assert.deepEqual(buys.map(r => r.status).sort(), [201, 409]);
  assert.equal((await read(home, '/api/home')).pendingRemedies[0]?.reservationId, window.id);
  assertSuccess(await admin.advance('2026-12-03T10:00:00Z'));
  const settled = await Promise.all([1, 2].map(() => post(admin, `/api/windows/${window.id}/resolve`, miss)));
  assert.equal(settled[0].text, settled[1].text);
  const view = await read(home, '/api/home');
  assert.equal(view.pendingRemedies.length, 0);
  assert.equal(view.remedyPayouts[0]?.amountKop, 600);
  assert.equal(count(ctx, 'home_remedy_payout'), 1);
  assertPaymentConservation(ctx);
});

test('Business strict buyer interval and simultaneous capped settlements conserve signed lines', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'seller-admin');
  const admin = await loginAs(ctx, 'post-admin');
  const base = businessQuoteInput({ slotIds: ['slot-b01', 'slot-b04', 'slot-b07'], hourlyCostKop: 45000, missBp: 0 });
  const equal = assertSuccess(await owner.quoteBusiness(base));
  assert.deepEqual([equal.outcome, equal.buyerNetKop], ['decline', 0]);
  const positive = assertSuccess(await owner.quoteBusiness({ ...base, hourlyCostKop: 45001 }));
  assert.deepEqual([positive.outcome, positive.buyerNetKop], ['buy', 2]);
  const order = assertSuccess(await owner.checkout(positive.id));
  const windows = (await read(owner, '/api/company')).windows;
  assertSuccess(await admin.advance('2027-01-01T10:00:00Z'));
  const outcomes = await Promise.all(windows.map(({ id }) => post(admin, `/api/windows/${id}/resolve`, miss).then(assertSuccess)));
  assert.deepEqual(outcomes.map(outcome => outcome.credit.status).sort(), ['cap_exhausted', 'posted', 'posted']);
  assert.equal(count(ctx, 'invoice_line', "invoiceId = ? AND type = 'credit'", order.invoiceId), 2);
  assert.equal(row(ctx, 'SELECT simulatedPayoutKop FROM invoice WHERE id = ?', order.invoiceId).simulatedPayoutKop, 100000);
  assertPaymentConservation(ctx);
});

test('incremental workload assumptions affect projections only and fixture completion earns no attributed lift', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const control = assertSuccess(await post(admin, '/api/admin/model', { incrementalJobs: 0, jobMarginKop: 200 }));
  const sensitivity = assertSuccess(await post(admin, '/api/admin/model', { incrementalJobs: 5, jobMarginKop: 200 }));
  assert.equal(sensitivity.projectedProfitKop - control.projectedProfitKop, 1000);
  assert.equal(sensitivity.realizedProfitKop, control.realizedProfitKop);
  assert.deepEqual(sensitivity.incrementalAttribution, { completedBeyondBaseline: null, contributionKop: null, evidence: 'unknown' });
});

test('simultaneous new bookings cannot commit an unrepresentable invoice total', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const owner = await loginAs(ctx, 'seller-admin');
  const book = assertSuccess(await publish(admin, (await owner.catalog()).version, FIXTURE_CLOCK, 'row-collection-11-30', 5000000000000000));
  const quote = assertSuccess(await owner.quoteBusiness(businessQuoteInput({ version: book.version, itemsPerWindow: 10 })));
  const order = assertSuccess(await owner.checkout(quote.id));
  assertSuccess(await admin.advance('2026-12-01T04:00:00Z'));
  const booking = (slotId) => post(owner, '/api/windows', { slotId, locationId: 'loc-a', items: 11, jobRef: slotId, acceptOverage: false });
  const outcomes = await Promise.all(['slot-b04', 'slot-b07'].map(booking));
  assert.deepEqual(outcomes.map(result => result.status).sort(), [201, 409]);
  assert.equal(count(ctx, 'reservation', 'periodId = ?', order.periodId), 2);
  assertPaymentConservation(ctx);
});

test('packaging below the funded discount and unknown Business coverage cannot qualify', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await buyHome(ctx);
  const admin = await loginAs(ctx, 'post-admin');
  const owner = await loginAs(ctx, 'seller-admin');
  const book = assertSuccess(await publish(admin, (await home.catalog()).version, FIXTURE_CLOCK, 'row-home-service-packaging', 199));
  const fresh = assertSuccess(await post(home, '/api/quotes/home', homeQuoteInput({ version: book.version })));
  assert.equal(fresh.inputSummary.benefitJobs.some(job => job.kind === 'packaging'), false);
  ctx.db.prepare("UPDATE branch SET coverageStatus = 'unknown' WHERE id = 'branch-a'").run();
  const quote = assertSuccess(await owner.quoteBusiness(businessQuoteInput({ version: book.version })));
  assert.equal(quote.outcome, 'conditional');
});

test('concurrent activation has one claim owner and expiration voids an unfulfilled claim', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const { home, periodId } = await buyHome(ctx);
  const activate = (parcelId) => post(home, '/api/benefits/storage', { action: 'activate', parcelId, jobRef: parcelId });
  const claims = await Promise.all(['parcel-home-1', 'parcel-home-3'].map(activate));
  assert.deepEqual(claims.map(result => result.status).sort(), [200, 409]);
  assert.equal(count(ctx, 'benefit_entry', "vintageId = ? AND status = 'activated'", periodId), 1);
  assertSuccess(await admin.advance(HOME_DUE));
  assert.equal(count(ctx, 'benefit_entry', "vintageId = ? AND status = 'activated'", periodId), 0);
});

test('an active Home quote survives an unchanged clock tick but checkout rechecks dated scope', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const home = await loginAs(ctx, 'home-demo');
  const quote = assertSuccess(await home.quoteHome());
  assertSuccess(await admin.advance('2026-11-27T07:05:00.001Z'));
  const order = assertSuccess(await home.checkout(quote.id));
  assertSuccess(await post(home, `/api/sub/${order.subscriptionId}`, { action: 'withdraw' }));
  const startAt = '2026-11-27T07:05:00.001Z';
  const cutoff = '2026-11-27T07:05:00.002Z';
  const book = assertSuccess(await publish(admin, quote.version, startAt, 'row-postage-31311', 31311, cutoff));
  const input = {
    version: book.version, startAt, months: 1, comparatorId: 'ordinary-final-basket', avoidedCostKopByJob: { storage: 9500 },
    jobs: [
      { jobRef: 'parcel', period: 1, service: 'parcel', quantity: 1, priceRowId: 'row-postage-31311', branchId: 'branch-a' },
      { jobRef: 'storage', period: 1, service: 'storage', quantity: 1, priceRowId: 'row-home-service-storage', branchId: 'branch-a' }
    ]
  };
  const dated = assertSuccess(await post(home, '/api/quotes/home', input));
  assert.equal(dated.outcome, 'buy');
  assertSuccess(await admin.advance(cutoff));
  assertError(await home.checkout(dated.id), 409, 'STALE_QUOTE');
  assertPaymentConservation(ctx);
});

test('simultaneous quotes reject exact operator equality and negative net', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'seller-admin');
  const base = businessQuoteInput({ slotIds: ['slot-b01', 'slot-b04'] });
  const results = await Promise.all([6299, 6300, 6301].map(missBp => owner.quoteBusiness({ ...base, missBp }).then(assertSuccess)));
  assert.deepEqual(results.map(({ outcome, operatorNetKop }) => [outcome, operatorNetKop]), [['buy', 10], ['decline', 0], ['decline', -10]]);
  assert.equal(count(ctx, 'payment'), 1);
});

test('a delayed withdrawal remedy ages from payout, with no second provision charge', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const { home, subscriptionId } = await buyHome(ctx);
  const window = assertSuccess(await post(home, '/api/windows', { slotId: 'slot-h01', parcelId: 'parcel-home-1', jobRef: 'aged-remedy', acceptOverage: false }));
  assertSuccess(await admin.advance('2026-12-03T09:05:00Z'));
  assertSuccess(await post(home, `/api/sub/${subscriptionId}`, { action: 'withdraw' }));
  const late = '2027-12-04T09:05:00Z';
  assertSuccess(await admin.advance(late));
  ctx.db.prepare("INSERT INTO subsidy_entry VALUES ('recent-loss', 'hh-demo', NULL, 'realized_loss', 9500, NULL, ?)").run(Date.parse(late));
  const resolution = assertSuccess(await post(admin, `/api/windows/${window.id}/resolve`, miss));
  assert.equal(resolution.credit.amountKop, 600);
  assert.equal(count(ctx, 'subsidy_entry', "type = 'remedy_settled' AND referenceId = ?", window.id), 1);
  const quote = assertSuccess(await home.quoteHome());
  assertError(await home.checkout(quote.id), 409, 'SUBSIDY_LIMIT');
});

test('large safe modeled credits avoid overflowing an intermediate rounding scale', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const model = assertSuccess(await post(admin, '/api/admin/model', { windowsPerFirm: 1000000, missBp: 10000 }));
  assert.equal(model.credit.uncappedKop, 50000000000);
  assert.equal(model.uncappedKop, 5000000000000);
  assert.equal(model.credit.expectedKop, 100000);
});
