import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXTURE_CLOCK,
  HOME_DUE,
  HOME_DUE_PLUS_7,
  HOME_DUE_PLUS_8,
  startProduct,
  newSession,
  loginAs,
  idempotencyKey,
  homeQuoteInput,
  assertSuccess,
  assertError,
  count,
  row,
  rows
} from './harness.mjs';

const runtime = test;

async function subscribed(ctx) {
  const home = await loginAs(ctx, 'home-demo');
  const quote = assertSuccess(await home.quoteHome('spread'), 'home quote');
  const checkout = assertSuccess(await home.checkout(quote.id), 'home checkout');
  return { home, quote, checkout, ...checkout };
}

async function admin(ctx) {
  return loginAs(ctx, 'post-admin');
}

function homePayments(ctx) {
  return row(ctx, `SELECT COUNT(*) AS count FROM payment p
    JOIN period pe ON pe.id = p.periodId
    JOIN subscription s ON s.id = pe.subscriptionId
    WHERE s.ownerId = 'hh-demo'`).count;
}

runtime('[home] spread, cluster and zero-value quote anchors are exact', async (t) => {
  const ctx = await startProduct(t);
  const session = await newSession(ctx);

  const spread = assertSuccess(await session.quoteHome('spread'), 'spread quote');
  assert.deepEqual(
    {
      outcome: spread.outcome,
      fee: spread.feeKop,
      floor: spread.floorKop,
      ceiling: spread.ceilingKop,
      buyer: spread.buyerNetKop,
      operator: spread.operatorNetKop,
      joint: spread.jointKop,
      payback: spread.paybackPeriod,
      postage: spread.evidence.postageKop,
      ordinary: spread.evidence.ordinaryGeneralizedKop,
      generalizedSpread: spread.evidence.spreadGeneralizedKop,
      clustered: spread.evidence.clusteredGeneralizedKop
    },
    {
      outcome: 'buy',
      fee: 34800,
      floor: 30000,
      ceiling: 38800,
      buyer: 4000,
      operator: 4800,
      joint: 8800,
      payback: 8,
      postage: 290420,
      ordinary: 329220,
      generalizedSpread: 325220,
      clustered: 354320
    }
  );
  assert.equal(spread.expiresAt, '2026-11-27T07:35:00.000Z');

  const cluster = assertSuccess(await session.quoteHome('cluster'), 'cluster quote');
  assert.equal(cluster.outcome, 'decline');
  assert.equal(cluster.ceilingKop, 9700);
  assert.equal(cluster.buyerNetKop, -25100);
  assert.equal(cluster.paybackPeriod, null);
  assert.ok(cluster.reasons.some((reason) => reason.code === 'BUYER_NET_NONPOSITIVE'));

  const zero = assertSuccess(await session.quoteHome('zero-value'), 'zero quote');
  assert.equal(zero.outcome, 'decline');
  assert.equal(zero.reasons.filter((reason) => reason.code === 'VALUE_GATE').length, 4);
  assert.equal(zero.buyerNetKop, -34000);
});

runtime('[home] known absent, unknown and full rights produce decline, conditional and decline', async (t) => {
  const ctx = await startProduct(t);
  const session = await loginAs(ctx, 'home-demo');

  const covered = homeQuoteInput();
  covered.comparatorId = 'existing-equivalent';
  const coveredQuote = await session.raw('POST', '/api/quotes/home', { body: covered, key: idempotencyKey('home') });
  assert.equal(coveredQuote.json.data.outcome, 'decline');
  assert.equal(coveredQuote.json.data.reasons[0].code, 'EXISTING_EQUIVALENT');

  const unknown = homeQuoteInput();
  unknown.jobs = [{ jobRef: 'p1', period: 1, service: 'packaging', quantity: 1, priceRowId: 'row-home-service-packaging', branchId: 'branch-unknown' }];
  unknown.avoidedCostKopByJob = {};
  const unknownQuote = assertSuccess(await session.raw('POST', '/api/quotes/home', { body: unknown, key: idempotencyKey('home') }), 'unknown rights');
  assert.equal(unknownQuote.outcome, 'conditional');
  assert.ok(unknownQuote.reasons.some((reason) => reason.code === 'RIGHTS_UNKNOWN'));

  const full = homeQuoteInput();
  full.jobs = [{ jobRef: 'p1', period: 1, service: 'packaging', quantity: 1, priceRowId: 'row-home-service-packaging', branchId: 'branch-full' }];
  full.avoidedCostKopByJob = {};
  const fullQuote = assertSuccess(await session.raw('POST', '/api/quotes/home', { body: full, key: idempotencyKey('home') }), 'full branch');
  assert.equal(fullQuote.outcome, 'decline');
  assert.ok(fullQuote.reasons.some((reason) => reason.code === 'CAPACITY_FULL'));

  const unsupported = homeQuoteInput();
  unsupported.jobs = [{ jobRef: 'p1', period: 1, service: 'packaging', quantity: 1, priceRowId: 'row-home-service-packaging', branchId: 'branch-unsupported' }];
  unsupported.avoidedCostKopByJob = {};
  const unsupportedQuote = assertSuccess(await session.raw('POST', '/api/quotes/home', { body: unsupported, key: idempotencyKey('home') }), 'unsupported branch');
  assert.equal(unsupportedQuote.outcome, 'decline');
  assert.ok(unsupportedQuote.reasons.some((reason) => reason.code === 'RIGHTS_DENIED'));

  const storageUnknown = homeQuoteInput();
  storageUnknown.jobs = [{ jobRef: 's1', period: 1, service: 'storage', quantity: 1, priceRowId: 'row-home-service-storage', branchId: 'branch-a' }];
  storageUnknown.avoidedCostKopByJob = { s1: null };
  const storageUnknownQuote = assertSuccess(await session.raw('POST', '/api/quotes/home', { body: storageUnknown, key: idempotencyKey('home') }), 'unknown value');
  assert.equal(storageUnknownQuote.outcome, 'conditional');
  assert.ok(storageUnknownQuote.reasons.some((reason) => reason.code === 'VALUE_UNKNOWN'));

  const storageZero = homeQuoteInput();
  storageZero.jobs = [{ jobRef: 's1', period: 1, service: 'storage', quantity: 1, priceRowId: 'row-home-service-storage', branchId: 'branch-a' }];
  storageZero.avoidedCostKopByJob = { s1: 0 };
  const storageZeroQuote = assertSuccess(await session.raw('POST', '/api/quotes/home', { body: storageZero, key: idempotencyKey('home') }), 'zero value');
  assert.equal(storageZeroQuote.outcome, 'decline');
  assert.ok(storageZeroQuote.reasons.some((reason) => reason.code === 'VALUE_GATE'));
});

runtime('[home] quote validation rejects boundary and duplicate inputs', async (t) => {
  const ctx = await startProduct(t);
  const session = await loginAs(ctx, 'home-demo');
  const cases = [];
  const base = homeQuoteInput();

  const months0 = { ...base, months: 0 };
  cases.push(['months 0', months0]);
  cases.push(['months 13', { ...base, months: 13 }]);
  cases.push(['duplicate jobRef', { ...base, jobs: [...base.jobs, { ...base.jobs[0] }] }]);
  cases.push(['quantity 0', { ...base, jobs: [{ ...base.jobs[0], quantity: 0 }] }]);
  cases.push(['quantity 1001', { ...base, jobs: [{ ...base.jobs[0], quantity: 1001 }] }]);
  cases.push(['unknown comparator', { ...base, comparatorId: 'nope' }]);
  cases.push(['unused avoided key', { ...base, avoidedCostKopByJob: { ...base.avoidedCostKopByJob, ghost: 1 } }]);
  cases.push(['101 jobs', { ...base, jobs: Array.from({ length: 101 }, (_, index) => ({ ...base.jobs[index % base.jobs.length], jobRef: `j-${index}` })) }]);

  const missingAvoided = { ...base, avoidedCostKopByJob: {} };
  cases.push(['storage missing avoided', missingAvoided]);

  for (const [label, body] of cases) {
    const result = await session.raw('POST', '/api/quotes/home', { body, key: idempotencyKey('invalid') });
    assert.equal(result.status, 400, `${label}: expected 400, got ${result.status} ${result.text}`);
  }
});

runtime('[home] checkout creates one simulated charge and one entitlement vintage', async (t) => {
  const ctx = await startProduct(t);
  const { home, checkout } = await subscribed(ctx);
  assert.equal(checkout.chargedKop, 2900);
  assert.equal(checkout.status, 'active');
  assert.equal(checkout.nextDueAt, HOME_DUE);
  assert.equal(checkout.invoiceId, null);

  const view = assertSuccess(await home.raw('GET', '/api/home'), 'home view');
  assert.equal(view.subscription.status, 'active');
  assert.equal(view.period.ordinal, 1);
  assert.equal(view.period.feeKop, 2900);
  assert.equal(view.payments.length, 1);
  assert.equal(view.payments[0].kind, 'charge');
  assert.equal(view.payments[0].amountKop, 2900);
  assert.equal(view.history.length, 0);
  assert.deepEqual(view.allowances.map((allowance) => `${allowance.kind}:${allowance.remaining}`).sort(), ['packaging:1', 'pickup:1', 'remedy:1', 'storage:1']);
  assert.equal(count(ctx, 'subscription', "ownerId = 'hh-demo'"), 1);
  assert.equal(homePayments(ctx), 1);
});

runtime('[home] checkout retry replays and consumed quotes cannot charge twice', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const quote = assertSuccess(await home.quoteHome('spread'), 'quote');
  const key = idempotencyKey('checkout');
  const first = assertSuccess(await home.checkout(quote.id, { key }), 'checkout');
  const replay = assertSuccess(await home.checkout(quote.id, { key }), 'checkout replay');
  assert.deepEqual(replay, first);
  assert.equal(count(ctx, 'subscription', "ownerId = 'hh-demo'"), 1);
  assert.equal(homePayments(ctx), 1);

  const secondKey = await home.checkout(quote.id, { key: idempotencyKey('checkout') });
  assertError(secondKey, 409, 'INVOICE_OPEN', 'second checkout');
  assert.equal(homePayments(ctx), 1);
});

runtime('[home] public and stale quotes cannot be bought', async (t) => {
  const ctx = await startProduct(t);
  const publicSession = await newSession(ctx);
  const publicQuote = assertSuccess(await publicSession.quoteHome('spread'), 'public quote');
  await publicSession.login('home-demo');
  assertError(await publicSession.checkout(publicQuote.id), 404, 'NOT_FOUND', 'public quote after login');

  const home = await loginAs(ctx, 'home-demo');
  const mismatched = homeQuoteInput({ startAt: '2026-11-27T07:05:01.000Z' });
  const mismatchedQuote = assertSuccess(await home.raw('POST', '/api/quotes/home', { body: mismatched, key: idempotencyKey('quote') }), 'mismatched quote');
  assert.equal(mismatchedQuote.outcome, 'buy');
  assertError(await home.checkout(mismatchedQuote.id), 409, 'STALE_QUOTE', 'startAt mismatch');
  assert.equal(homePayments(ctx), 0);
});

runtime('[home] expired quotes and superseded price books return STALE_QUOTE without payment', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const adminSession = await admin(ctx);

  const expiring = assertSuccess(await home.quoteHome('spread'), 'expiring quote');
  assertSuccess(await adminSession.advance('2026-11-27T07:36:00.000Z'), 'advance past expiry');
  assertError(await home.checkout(expiring.id), 409, 'STALE_QUOTE', 'expired quote');
  assert.equal(homePayments(ctx), 0);

  const catalog = await home.catalog();
  const quote = assertSuccess(await home.quoteHome('spread'), 'quote before publish');
  const published = await adminSession.raw('POST', '/api/admin/catalog', {
    body: { baseVersion: catalog.version, effectiveAt: FIXTURE_CLOCK, changes: [{ rowId: 'row-home-fee', amountKop: 2900, source: 'probe' }] },
    key: idempotencyKey('catalog')
  });
  assertSuccess(published, 'publish active book');
  const stale = await home.checkout(quote.id);
  assertError(stale, 409, 'STALE_QUOTE', 'superseded quote');
  assert.ok(stale.json.error.details.currentVersion !== catalog.version);
  assert.equal(homePayments(ctx), 0);
});

runtime('[home] storage redeem and reverse restore the bounded allowance', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await subscribed(ctx);
  const parcelBefore = row(ctx, 'SELECT storageEndsAt FROM parcel WHERE id = ?', 'parcel-home-1').storageEndsAt;
  const redeemed = assertSuccess(await home.raw('POST', '/api/benefits/storage', {
    body: { action: 'redeem', parcelId: 'parcel-home-1', jobRef: 'storage-job-1' },
    key: idempotencyKey('benefit')
  }), 'storage redeem');
  assert.equal(redeemed.status, 'fulfilled');
  assert.equal(redeemed.amountKop, 1200);
  assert.equal(redeemed.remaining, 0);
  assert.ok(redeemed.storageEndsAt);

  const reversed = assertSuccess(await home.raw('POST', '/api/benefits/storage', {
    body: { action: 'reverse', parcelId: 'parcel-home-1', jobRef: 'storage-job-1', entryId: redeemed.entryId },
    key: idempotencyKey('benefit')
  }), 'storage reverse');
  assert.equal(reversed.status, 'reversed');
  assert.equal(reversed.remaining, 1);
  const parcelAfter = row(ctx, 'SELECT storageEndsAt FROM parcel WHERE id = ?', 'parcel-home-1').storageEndsAt;
  assert.equal(parcelAfter, parcelBefore, 'a fully reversed storage extension must revert parcel.storageEndsAt');
  assertError(await home.raw('POST', '/api/benefits/storage', {
    body: { action: 'reverse', parcelId: 'parcel-home-1', jobRef: 'storage-job-1', entryId: redeemed.entryId },
    key: idempotencyKey('benefit')
  }), 404, 'NOT_FOUND', 'double reverse');
});

runtime('[gap] activate then redeem is a usable two-step benefit workflow', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await subscribed(ctx);
  const activated = assertSuccess(await home.raw('POST', '/api/benefits/packaging', {
    body: { action: 'activate', parcelId: 'parcel-home-3', jobRef: 'pack-1' },
    key: idempotencyKey('benefit')
  }), 'activate packaging');
  assert.equal(activated.status, 'activated');

  const redeemed = await home.raw('POST', '/api/benefits/packaging', {
    body: { action: 'redeem', parcelId: 'parcel-home-3', jobRef: 'pack-1' },
    key: idempotencyKey('benefit')
  });
  assertSuccess(redeemed, 'redeem after activate');
  assert.equal(redeemed.json.data.status, 'fulfilled');
});

runtime('[home] reverse requires a seeded undo record', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await subscribed(ctx);
  const redeemed = assertSuccess(await home.raw('POST', '/api/benefits/packaging', {
    body: { action: 'redeem', parcelId: 'parcel-home-3', jobRef: 'pack-undo' },
    key: idempotencyKey('benefit')
  }), 'packaging redeem');
  assertError(await home.raw('POST', '/api/benefits/packaging', {
    body: { action: 'reverse', parcelId: 'parcel-home-3', jobRef: 'pack-undo', entryId: redeemed.entryId },
    key: idempotencyKey('benefit')
  }), 409, 'WINDOW_FINAL', 'no undo record');
});

runtime('[home] concurrent last-allowance pickups cannot double spend', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await subscribed(ctx);
  const body = (jobRef) => ({ slotId: 'slot-h01', locationId: null, parcelId: 'parcel-home-1', jobRef, items: null, acceptOverage: false });
  const [first, second] = await Promise.all([
    home.raw('POST', '/api/windows', { body: body('pickup-race-a'), key: idempotencyKey('window') }),
    home.raw('POST', '/api/windows', { body: body('pickup-race-b'), key: idempotencyKey('window') })
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [201, 409]);
  const failure = first.status === 409 ? first : second;
  assert.ok(['CAP_EXHAUSTED', 'CAPACITY_FULL', 'WINDOW_FINAL'].includes(failure.json.error.code), `unexpected loser code ${failure.json.error.code}`);
  const view = assertSuccess(await home.raw('GET', '/api/home'), 'home view');
  assert.equal(view.allowances.find((allowance) => allowance.kind === 'pickup').remaining, 0);
  assert.equal(view.history.filter((entry) => entry.kind === 'pickup').length, 1);
  assert.equal(count(ctx, 'reservation', "plan = 'home'"), 1);
});

runtime('[home] cancel prevents the next automatic charge', async (t) => {
  const ctx = await startProduct(t);
  const { home, subscriptionId } = await subscribed(ctx);
  const adminSession = await admin(ctx);
  const canceled = assertSuccess(await home.raw('POST', `/api/sub/${subscriptionId}`, {
    body: { action: 'cancel', length: null, termsVersion: null },
    key: idempotencyKey('cancel')
  }), 'cancel');
  assert.equal(canceled.effectiveAt, HOME_DUE);
  assertSuccess(await adminSession.advance(HOME_DUE), 'advance to due');
  const view = assertSuccess(await home.raw('GET', '/api/home'), 'home view');
  assert.equal(view.subscription.status, 'canceled');
  assert.equal(view.payments.length, 1);
  assert.equal(count(ctx, 'period', 'subscriptionId = ?', subscriptionId), 1);
});

runtime('[gap] one paused month charges again at the first unpaused boundary', async (t) => {
  const ctx = await startProduct(t);
  const { home, subscriptionId } = await subscribed(ctx);
  const adminSession = await admin(ctx);
  assertSuccess(await home.raw('POST', `/api/sub/${subscriptionId}`, {
    body: { action: 'pause', length: 1, termsVersion: null },
    key: idempotencyKey('pause')
  }), 'pause');
  const skipped = assertSuccess(await adminSession.advance(HOME_DUE), 'skip first paused month');
  assert.ok(skipped.transitions.some((transition) => transition.type === 'pause_skipped' && transition.id === subscriptionId));
  const afterSkip = assertSuccess(await home.raw('GET', '/api/home'), 'after skip');
  assert.equal(afterSkip.subscription.status, 'paused');
  assert.equal(afterSkip.payments.length, 1);

  assertSuccess(await adminSession.advance('2027-01-27T07:05:00.000Z'), 'advance to next boundary');
  const afterNext = assertSuccess(await home.raw('GET', '/api/home'), 'after next boundary');
  assert.equal(afterNext.payments.length, 2, 'the first unpaused boundary must charge again');
  assert.equal(afterNext.period.ordinal, 3);
});

runtime('[gap] paused subscription does not wedge the fixture clock at the next cycle', async (t) => {
  const ctx = await startProduct(t);
  const { home, subscriptionId } = await subscribed(ctx);
  const adminSession = await admin(ctx);
  await home.raw('POST', `/api/sub/${subscriptionId}`, { body: { action: 'pause', length: 1, termsVersion: null }, key: idempotencyKey('pause') });
  await adminSession.advance(HOME_DUE);
  await adminSession.advance('2027-01-27T07:05:00.000Z');
  const result = await adminSession.advance('2027-02-27T07:05:00.000Z');
  assert.equal(result.status, 200, `clock advance must not fail after a skipped pause: ${result.text}`);
});

runtime('[gap] two paused months skip exactly two ordinals then resume charging', async (t) => {
  const ctx = await startProduct(t);
  const { home, subscriptionId } = await subscribed(ctx);
  const adminSession = await admin(ctx);
  assertSuccess(await home.raw('POST', `/api/sub/${subscriptionId}`, { body: { action: 'pause', length: 2, termsVersion: null }, key: idempotencyKey('pause') }), 'pause 2');
  await adminSession.advance(HOME_DUE);
  const afterFirst = assertSuccess(await home.raw('GET', '/api/home'), 'after first skip');
  assert.equal(afterFirst.subscription.status, 'paused');
  await adminSession.advance('2027-01-27T07:05:00.000Z');
  await adminSession.advance('2027-02-27T07:05:00.000Z');
  const afterSecond = assertSuccess(await home.raw('GET', '/api/home'), 'after second skip');
  assert.equal(afterSecond.subscription.status, 'active', 'after two skipped ordinals the subscription must be active again');
  assert.equal(afterSecond.payments.length, 2, 'the first unpaused boundary must charge');
});

runtime('[home] resuming a paused schedule releases only future skips', async (t) => {
  const ctx = await startProduct(t);
  const { home, subscriptionId } = await subscribed(ctx);
  const adminSession = await admin(ctx);
  await home.raw('POST', `/api/sub/${subscriptionId}`, { body: { action: 'pause', length: 2, termsVersion: null }, key: idempotencyKey('pause') });
  await adminSession.advance(HOME_DUE);
  const resumed = await home.raw('POST', `/api/sub/${subscriptionId}`, { body: { action: 'resume', length: null, termsVersion: null }, key: idempotencyKey('resume') });
  const data = assertSuccess(resumed, 'resume');
  assert.equal(data.status, 'paused');
  const view = assertSuccess(await home.raw('GET', '/api/home'), 'after resume');
  assert.equal(view.subscription.status, 'paused');
  assert.equal(view.hasPaidAccess, false);
  await adminSession.advance('2027-01-27T07:05:00.000Z');
  assert.equal(assertSuccess(await home.raw('GET', '/api/home')).subscription.status, 'active');
});

runtime('[home] renewal inside grace opens exactly the remaining original period', async (t) => {
  const ctx = await startProduct(t);
  const { home, subscriptionId } = await subscribed(ctx);
  const adminSession = await admin(ctx);
  const catalog = await home.catalog();
  assertSuccess(await adminSession.raw('POST', '/api/admin/catalog', {
    body: { baseVersion: catalog.version, effectiveAt: HOME_DUE, changes: [{ rowId: 'row-home-fee', amountKop: 2900, source: 'probe' }] },
    key: idempotencyKey('catalog')
  }), 'publish new terms');

  const due = assertSuccess(await adminSession.advance(HOME_DUE), 'advance to due');
  assert.ok(due.transitions.some((transition) => transition.type === 'grace_started' && transition.id === subscriptionId));
  const grace = assertSuccess(await home.raw('GET', '/api/home'), 'grace view');
  assert.equal(grace.subscription.status, 'grace');
  assert.equal(grace.payments.length, 1);

  assertSuccess(await adminSession.advance(HOME_DUE_PLUS_7), 'advance to grace endpoint');
  const currentTerms = await home.terms();
  const renewed = assertSuccess(await home.raw('POST', `/api/sub/${subscriptionId}`, {
    body: { action: 'renew', length: null, termsVersion: currentTerms },
    key: idempotencyKey('renew')
  }), 'renew at due+7');
  assert.equal(renewed.status, 'active');
  assert.ok(renewed.paymentId);
  assert.equal(renewed.nextDueAt, '2027-01-27T07:05:00.000Z');
  assert.equal(count(ctx, 'period', 'subscriptionId = ?', subscriptionId), 2);
  assert.equal(homePayments(ctx), 2);
  const period2 = row(ctx, 'SELECT * FROM period WHERE subscriptionId = ? AND ordinal = 2', subscriptionId);
  assert.equal(period2.dueAt, Date.parse(HOME_DUE));
  assert.equal(period2.startAt, Date.parse(HOME_DUE_PLUS_7));
  assert.equal(period2.endAt, Date.parse('2027-01-27T07:05:00.000Z'));
});

runtime('[home] renewal is refused just after the inclusive grace endpoint', async (t) => {
  const ctx = await startProduct(t);
  const { home, subscriptionId } = await subscribed(ctx);
  const adminSession = await admin(ctx);
  const catalog = await home.catalog();
  await adminSession.raw('POST', '/api/admin/catalog', {
    body: { baseVersion: catalog.version, effectiveAt: HOME_DUE, changes: [{ rowId: 'row-home-fee', amountKop: 2900, source: 'probe' }] },
    key: idempotencyKey('catalog')
  });
  await adminSession.advance(HOME_DUE);
  const expired = assertSuccess(await adminSession.advance(HOME_DUE_PLUS_8), 'advance to +8');
  assert.ok(expired.transitions.some((transition) => transition.type === 'expired' && transition.id === subscriptionId));
  const terms = await home.terms();
  assertError(await home.raw('POST', `/api/sub/${subscriptionId}`, {
    body: { action: 'renew', length: null, termsVersion: terms },
    key: idempotencyKey('renew')
  }), 409, 'NOT_DUE', 'renew at +8');
  const view = assertSuccess(await home.raw('GET', '/api/home'), 'expired view');
  assert.equal(view.subscription.status, 'expired');
  assert.equal(view.payments.length, 1);
});

runtime('[home] withdrawal refunds once, voids future benefits and retains consumed cost', async (t) => {
  const ctx = await startProduct(t);
  const { home, subscriptionId } = await subscribed(ctx);
  const redeemed = assertSuccess(await home.raw('POST', '/api/benefits/storage', {
    body: { action: 'redeem', parcelId: 'parcel-home-1', jobRef: 'withdraw-storage' },
    key: idempotencyKey('benefit')
  }), 'storage redeem');

  const withdrawn = assertSuccess(await home.raw('POST', `/api/sub/${subscriptionId}`, {
    body: { action: 'withdraw', length: null, termsVersion: null },
    key: idempotencyKey('withdraw')
  }), 'withdraw');
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(withdrawn.refundKop, 2900);

  const view = assertSuccess(await home.raw('GET', '/api/home'), 'withdrawn view');
  assert.equal(view.subscription.status, 'withdrawn');
  assert.equal(view.period.vintageStatus, 'void');
  assert.deepEqual(view.payments.map((payment) => `${payment.kind}:${payment.amountKop}`), ['charge:2900', 'refund:2900']);
  assert.ok(view.allowances.every((allowance) => allowance.status === 'void' && allowance.remaining === 0));
  const subsidy = rows(ctx, 'SELECT type, amountKop FROM subsidy_entry ORDER BY rowid').map((entry) => `${entry.type}:${entry.amountKop}`);
  assert.deepEqual(subsidy, ['reserve:2500', 'realized_loss:1500', 'release:1000']);
  assert.equal(count(ctx, 'payment', "kind = 'refund'"), 1);
  assertError(await home.raw('POST', `/api/sub/${subscriptionId}`, {
    body: { action: 'withdraw', length: null, termsVersion: null },
    key: idempotencyKey('withdraw')
  }), 409, 'NOT_DUE', 'second withdrawal');
  assertError(await home.raw('POST', '/api/benefits/packaging', {
    body: { action: 'activate', parcelId: 'parcel-home-3', jobRef: 'after-withdraw' },
    key: idempotencyKey('benefit')
  }), 409, 'NOT_DUE', 'benefit after withdrawal');
});

runtime('[home] withdrawal releases a booking at exact start but keeps a started booking adjudicable', async (t) => {
  const ctx = await startProduct(t);
  const adminSession = await admin(ctx);

  const atStart = await subscribed(ctx);
  assertSuccess(await atStart.home.raw('POST', '/api/windows', {
    body: { slotId: 'slot-h01', locationId: null, parcelId: 'parcel-home-1', jobRef: 'at-start', items: null, acceptOverage: false },
    key: idempotencyKey('window')
  }), 'book at start');
  await adminSession.advance('2026-12-03T09:00:00.000Z');
  assertSuccess(await atStart.home.raw('POST', `/api/sub/${atStart.subscriptionId}`, {
    body: { action: 'withdraw', length: null, termsVersion: null },
    key: idempotencyKey('withdraw')
  }), 'withdraw at start');
  assert.equal(row(ctx, "SELECT status FROM reservation WHERE jobRef = 'at-start'").status, 'released');

  const later = await startProduct(t);
  const afterStart = await subscribed(later);
  const adminSession2 = await admin(later);
  const booking = assertSuccess(await afterStart.home.raw('POST', '/api/windows', {
    body: { slotId: 'slot-h01', locationId: null, parcelId: 'parcel-home-1', jobRef: 'after-start', items: null, acceptOverage: false },
    key: idempotencyKey('window')
  }), 'book after start');
  await adminSession2.advance('2026-12-03T09:00:01.000Z');
  assertSuccess(await afterStart.home.raw('POST', `/api/sub/${afterStart.subscriptionId}`, {
    body: { action: 'withdraw', length: null, termsVersion: null },
    key: idempotencyKey('withdraw')
  }), 'withdraw after start');
  assert.equal(row(later, "SELECT status FROM reservation WHERE jobRef = 'after-start'").status, 'booked', 'a started booking must remain adjudicable');

  await adminSession2.advance('2026-12-03T10:00:00.000Z');
  const resolution = await adminSession2.raw('POST', `/api/windows/${booking.id}/resolve`, {
    body: { disposition: 'operator_miss', actualAt: null, evidenceCode: 'fixture_no_arrival' },
    key: idempotencyKey('resolve')
  });
  assertSuccess(resolution, 'resolve started booking');
  assert.equal(resolution.json.data.credit.amountKop, 600);
  const encumbrance = row(later, "SELECT COALESCE(SUM(amountKop), 0) AS amount FROM subsidy_entry WHERE type = 'remedy_encumbrance'");
  assert.equal(encumbrance.amount, 600, 'a remedy after withdrawal must be retained as an encumbrance until adjudicated');
});

runtime('[gap] storage benefit cannot be duplicated for the same parcel across vintages', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await subscribed(ctx);
  const adminSession = await admin(ctx);
  assertSuccess(await home.raw('POST', '/api/benefits/storage', {
    body: { action: 'redeem', parcelId: 'parcel-home-1', jobRef: 'vintage-1-storage' },
    key: idempotencyKey('benefit')
  }), 'first storage');
  assertSuccess(await adminSession.advance(HOME_DUE), 'auto-renew');
  const second = await home.raw('POST', '/api/benefits/storage', {
    body: { action: 'redeem', parcelId: 'parcel-home-1', jobRef: 'vintage-2-storage' },
    key: idempotencyKey('benefit')
  });
  assertError(second, 409, 'WINDOW_FINAL', 'duplicate parcel storage across vintages');
  assert.equal(count(ctx, "benefit_entry", "parcelId = 'parcel-home-1' AND kind = 'storage' AND status = 'fulfilled'"), 1);
});

runtime('[home] subsidy reserve is released at period end and re-reserved once', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await subscribed(ctx);
  const adminSession = await admin(ctx);
  assert.equal(row(ctx, "SELECT COUNT(*) AS count FROM subsidy_entry WHERE type = 'reserve'").count, 1);
  assertSuccess(await adminSession.advance(HOME_DUE), 'auto-renew');
  const reserveCount = row(ctx, "SELECT COUNT(*) AS count FROM subsidy_entry WHERE type = 'reserve'").count;
  const releaseCount = row(ctx, "SELECT COUNT(*) AS count FROM subsidy_entry WHERE type = 'release'").count;
  assert.equal(reserveCount, 2, 'each paid period reserves one 2500 provision');
  assert.equal(releaseCount, 1, 'period end releases the unused provision');
  const open = row(ctx, `SELECT COALESCE(SUM(CASE WHEN type = 'reserve' THEN amountKop WHEN type IN ('release','realized_loss') THEN -amountKop ELSE 0 END), 0) AS amount FROM subsidy_entry`);
  assert.equal(open.amount, 2500);
});
