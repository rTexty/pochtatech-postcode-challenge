import test from 'node:test';
import { startTransport } from '../tests/request-transport.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer } from '../src/server.js';
import { TERMS_VERSION } from '../src/seed.js';
import { creditMath } from '../src/model.js';
import { computeFunnel } from '../src/funnel.js';
import { computeHomeTermsScenario, computeAdminModel, scalePreset } from '../src/model.js';
import { annualIndependentCreditProjection } from '../src/util.js';
import { replayG3 } from '../scripts/replay_g3.mjs';

function cookieLine(setCookies) {
  const jar = new Map();
  for (const line of setCookies ?? []) {
    const [pair] = line.split(';');
    const index = pair.indexOf('=');
    jar.set(pair.slice(0, index), pair.slice(index + 1));
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function startApp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pochta-t3-test-'));
  const { server, db } = makeServer({ dbPath: path.join(dir, 'test.sqlite'), port: 0 });
  const { base, fetch, close } = await startTransport(server);
  t.after(async () => {
    await close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const first = await fetch(`${base}/`);
  assert.equal(first.status, 200);
  const html = await first.text();
  const anonymousCsrf = html.match(/name="_csrf" value="([^"]+)"/)?.[1];
  assert.ok(anonymousCsrf, 'anonymous session CSRF is rendered');
  const cookies = cookieLine(first.headers.getSetCookie());
  let currentSession = { cookies, csrf: anonymousCsrf };
  async function request(method, route, body, { csrf = null, key = null, cookies: extraCookies = cookies } = {}) {
    const headers = { 'content-type': 'application/json', cookie: extraCookies, accept: 'application/json' };
    if (csrf) headers['x-csrf-token'] = csrf;
    if (key) headers['idempotency-key'] = key;
    const response = await fetch(`${base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { response, json, setCookies: response.headers.getSetCookie() };
  }
  async function login(fixtureKey) {
    const result = await request('POST', '/api/login', { fixtureKey }, { csrf: currentSession.csrf, key: `login-${fixtureKey}-${Date.now()}`, cookies: currentSession.cookies });
    assert.equal(result.response.status, 200, JSON.stringify(result.json));
    const loginCookies = cookieLine(result.setCookies);
    const csrfPair = loginCookies.split('; ').find((x) => x.startsWith('pp_csrf='));
    const csrf = decodeURIComponent(csrfPair.split('=')[1]);
    currentSession = { cookies: loginCookies, csrf };
    let sequence = 0;
    return {
      cookies: loginCookies,
      csrf,
      post: (route, body, key = `k-${fixtureKey}-${++sequence}`) => request('POST', route, body, { csrf, key, cookies: loginCookies }),
      get: (route) => request('GET', route, undefined, { cookies: loginCookies })
    };
  }
  return { base, request, login, db, anonymousCsrf, anonymousCookies: cookies };
}

test('A2 Home calculator reproduces spread, clustered, zero-value anchors', async (t) => {
  const app = await startApp(t);
  const user = await app.login('home-demo');
  const spread = await user.post('/api/quotes/home', { preset: 'spread' }, 'quote-spread-logged');
  assert.equal(spread.response.status, 200, JSON.stringify(spread.json));
  assert.equal(spread.json.data.outcome, 'buy');
  assert.equal(spread.json.data.buyerNetKop, 4000);
  assert.equal(spread.json.data.paybackPeriod, 8);
  assert.equal(spread.json.data.evidence.postageKop, 290420);
  const cluster = await user.post('/api/quotes/home', { preset: 'cluster' }, 'quote-cluster-logged');
  assert.equal(cluster.response.status, 200, JSON.stringify(cluster.json));
  assert.equal(cluster.json.data.outcome, 'decline');
  assert.equal(cluster.json.data.buyerNetKop, -25100);
  assert.equal(cluster.json.data.paybackPeriod, null);
  const zero = await user.post('/api/quotes/home', { preset: 'zero-value' }, 'quote-zero-logged');
  assert.equal(zero.response.status, 200, JSON.stringify(zero.json));
  assert.equal(zero.json.data.outcome, 'decline');
  assert.ok(zero.json.data.reasons.some((x) => x.code === 'VALUE_GATE'));
});

test('A3 Business positive quote uses exact meter, wrapper and bounded credit transfer', async (t) => {
  const app = await startApp(t);
  const user = await app.login('seller-admin');
  const quote = await user.post('/api/quotes/business', { preset: 'positive' }, 'business-positive');
  assert.equal(quote.response.status, 200, JSON.stringify(quote.json));
  assert.equal(quote.json.data.outcome, 'buy');
  assert.equal(quote.json.data.meterKop, 1840000);
  assert.equal(quote.json.data.feeKop, 180000);
  assert.equal(quote.json.data.totalBeforeVatKop, 2020000);
  assert.equal(quote.json.data.creditExposure.uncappedKop, 20000);
  assert.equal(quote.json.data.creditExposure.expectedKop, 19615);
  assert.equal(quote.json.data.creditExposure.reserveKop, 29423);
  assert.equal(quote.json.data.buyerNetKop, 19615);
  assert.equal(quote.json.data.operatorNetKop, 133385);
});

test('Business checkout atomically creates subscription, wrapper payment, invoice and twenty commitments', async (t) => {
  const app = await startApp(t);
  const user = await app.login('seller-admin');
  const quote = await user.post('/api/quotes/business', { preset: 'positive' }, 'business-checkout-quote');
  assert.equal(quote.response.status, 200, JSON.stringify(quote.json));
  const checkout = await user.post('/api/checkout', { quoteId: quote.json.data.id, termsVersion: TERMS_VERSION, acceptRecurring: true }, 'business-checkout');
  assert.equal(checkout.response.status, 201, JSON.stringify(checkout.json));
  assert.equal(checkout.json.data.chargedKop, 180000);
  assert.ok(checkout.json.data.invoiceId);
  const invoice = await user.get(`/api/invoices/${checkout.json.data.invoiceId}`);
  assert.equal(invoice.response.status, 200, JSON.stringify(invoice.json));
  assert.equal(invoice.json.data.wrapperPaidKop, 180000);
  assert.equal(invoice.json.data.totalKop, 180000);
  const company = await user.get('/api/company');
  assert.equal(company.response.status, 200);
  assert.equal(company.json.data.windows.length, 20);
});

test('A1 exact win-a20 resolve slice, replay and conflict behavior', async (t) => {
  const app = await startApp(t);
  const admin = await app.login('post-admin');
  const body = { disposition: 'operator_miss', actualAt: null, evidenceCode: 'fixture_no_arrival' };
  const first = await admin.post('/api/windows/win-a20/resolve', body, 'resolve-a20');
  assert.equal(first.response.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.data.credit, { id: 'credit-a20', amountKop: 50000, status: 'posted' });
  assert.equal(first.json.data.invoiceId, 'inv-nov');
  assert.equal(first.json.data.invoiceTotalKop, 1878000);
  assert.deepEqual(first.json.data.remainingCredits, { period: 1, contractYear: 11 });
  const replay = await admin.post('/api/windows/win-a20/resolve', body, 'resolve-a20');
  assert.equal(replay.response.status, 200);
  assert.deepEqual(replay.json, first.json);
  const mismatch = await admin.post('/api/windows/win-a20/resolve', { ...body, actualAt: '2026-11-27T07:01:00.000Z' }, 'resolve-a20');
  assert.equal(mismatch.response.status, 409);
  assert.equal(mismatch.json.error.code, 'IDEMPOTENCY_MISMATCH');
  const conflicting = await admin.post('/api/windows/win-a20/resolve', { ...body, disposition: 'served', actualAt: '2026-11-27T06:20:00.000Z', evidenceCode: 'fixture_served' }, 'resolve-a20-other-key');
  assert.equal(conflicting.response.status, 409);
  assert.equal(conflicting.json.error.code, 'WINDOW_FINAL');
  const finance = await app.login('seller-finance');
  const invoice = await finance.get('/api/invoices/inv-nov');
  assert.equal(invoice.response.status, 200);
  assert.equal(invoice.json.data.totalKop, 1878000);
  assert.equal(invoice.json.data.lines.filter((x) => x.type === 'meter').length, 19);
});

test('idempotency receipts replay byte-identical success and reject changed payload', async (t) => {
  const app = await startApp(t);
  const user = await app.login('home-demo');
  const body = { fixtureUnitId: 'wl-synthetic-001', consentVersion: 'consent-2026-11', feedbackConsent: false, marketingConsent: false };
  const one = await user.post('/api/waitlist', body, 'wait-key');
  const two = await user.post('/api/waitlist', body, 'wait-key');
  assert.equal(one.response.status, 201);
  assert.equal(two.response.status, 201);
  assert.deepEqual(two.json, one.json);
  const changed = await user.post('/api/waitlist', { ...body, feedbackConsent: true }, 'wait-key');
  assert.equal(changed.response.status, 409);
  assert.equal(changed.json.error.code, 'IDEMPOTENCY_MISMATCH');
});

test('Home checkout, benefit redemption, pickup reservation and withdrawal are transactional', async (t) => {
  const app = await startApp(t);
  const user = await app.login('home-demo');
  const quote = await user.post('/api/quotes/home', { preset: 'spread' }, 'home-checkout-quote');
  assert.equal(quote.response.status, 200, JSON.stringify(quote.json));
  const checkout = await user.post('/api/checkout', { quoteId: quote.json.data.id, termsVersion: TERMS_VERSION, acceptRecurring: true }, 'home-checkout');
  assert.equal(checkout.response.status, 201, JSON.stringify(checkout.json));
  assert.equal(checkout.json.data.chargedKop, 2900);
  const benefit = await user.post('/api/benefits/storage', { action: 'redeem', parcelId: 'parcel-home-1', jobRef: 'job-storage-test', entryId: null }, 'benefit-storage');
  assert.equal(benefit.response.status, 200, JSON.stringify(benefit.json));
  assert.equal(benefit.json.data.remaining, 0);
  const pickup = await user.post('/api/windows', { slotId: 'slot-h01', locationId: null, parcelId: 'parcel-home-1', items: null, acceptOverage: false, jobRef: 'job-pickup-test' }, 'pickup-home');
  assert.equal(pickup.response.status, 201, JSON.stringify(pickup.json));
  const withdraw = await user.post(`/api/sub/${checkout.json.data.subscriptionId}`, { action: 'withdraw', length: null, termsVersion: null }, 'withdraw-home');
  assert.equal(withdraw.response.status, 200, JSON.stringify(withdraw.json));
  assert.equal(withdraw.json.data.refundKop, 2900);
  const home = await user.get('/api/home');
  assert.equal(home.json.data.subscription.status, 'withdrawn');
});

test('RBAC and tenant isolation: operator cannot read invoices; other seller cannot resolve or read ledger tenant', async (t) => {
  const app = await startApp(t);
  const operator = await app.login('seller-dispatch');
  const invoice = await operator.get('/api/invoices/inv-nov');
  assert.equal(invoice.response.status, 403);
  const other = await app.login('other-seller');
  const foreignInvoice = await other.get('/api/invoices/inv-nov');
  assert.equal(foreignInvoice.response.status, 404);
  const admin = await app.login('post-admin');
  const resolved = await admin.post('/api/windows/win-a20/resolve', { disposition: 'operator_miss', actualAt: null, evidenceCode: 'fixture_no_arrival' }, 'tenant-resolve');
  assert.equal(resolved.response.status, 200);
  const finance = await app.login('seller-finance');
  const report = await finance.get('/api/reports');
  assert.equal(report.response.status, 200);
  assert.equal(report.json.data.counts.credits, 1);
});

test('A8 reconstructed funnel reproduces all registry-sensitive counts', async (t) => {
  const app = await startApp(t);
  const funnel = computeFunnel(app.db, { experimentId: 'g3-reconstructed-six', cycle: 'cycle-1', asOf: '2026-03-22T00:00:00.000Z' });
  assert.equal(funnel.assigned, 6);
  assert.equal(funnel.exposed, 5);
  assert.equal(funnel.started, 4);
  assert.equal(funnel.grossBuyers, 3);
  assert.equal(funnel.netBuyers, 2);
  assert.equal(funnel.grossBuyersExposed, 3);
  assert.equal(funnel.netBuyersExposed, 2);
  assert.equal(funnel.mature, 3);
  assert.equal(funnel.onTime, 1);
  assert.equal(funnel.late, 1);
  assert.equal(funnel.canceled, 1);
  assert.equal(funnel.activated, 1);
  assert.equal(funnel.redeemed, 1);
  assert.equal(funnel.failedInvites, 1);
});

test('stress and Home prepayment anchors', async (t) => {
  const app = await startApp(t);
  const admin = await app.login('post-admin');
  const credit = creditMath({ windows: 20, missBp: 200, periodRemaining: 2, yearRemaining: 12 });
  assert.equal(credit.uncappedKop, 20000);
  assert.equal(credit.expectedKop, 19615);
  assert.equal(credit.policyReserveKop, 29423);
  const scale = await admin.post('/api/admin/model', { units: 1000, correlation: 'independent', missBp: 200 }, 'model-1k');
  assert.equal(scale.response.status, 200, JSON.stringify(scale.json));
  assert.equal(scale.json.data.grossSubscriptionMrrKop, 20610000);
  assert.equal(scale.json.data.firmCount, 100);
  const zero = await admin.post('/api/admin/model', { units: 0, correlation: 'independent', missBp: 200 }, 'model-zero');
  assert.equal(zero.json.data.zeroAdoptionKop, -50000000);
  const terms = await admin.post('/api/admin/model/home-terms', { variant: 'annual_10pct' }, 'home-terms-10');
  assert.equal(terms.response.status, 200, JSON.stringify(terms.json));
  assert.equal(terms.json.data.checkoutSupport, false);
  assert.equal(terms.json.data.policy.envelopeKop, 25056);
});

test('T3-06 credit-cap stress edges, annual propagation, depot shock and scale reconciliation anchors', () => {
  assert.equal(creditMath({ windows: 20, missBp: 200, periodRemaining: 1, yearRemaining: 12 }).expectedKop, 16620);
  assert.equal(creditMath({ windows: 20, missBp: 200, periodRemaining: 2, yearRemaining: 0 }).expectedKop, 0);
  assert.equal(creditMath({ windows: 20, missBp: 500, periodRemaining: 2, yearRemaining: 12 }).expectedKop, 45284);
  const annual = annualIndependentCreditProjection({ windowsPerMonth: 20, missBp: 200, months: 12, periodCap: 2, yearCap: 12, creditKop: 50000 });
  assert.equal(annual.expectedKop, 235345);
  assert.equal(annual.worstKop, 600000);
  const depot = computeAdminModel({ ...scalePreset(1000), firmCount: 200, locationCount: 600, units: 1000, correlation: 'depot', depotFirms: 200, depotMisses: 2, missBp: 200 });
  assert.equal(depot.cappedExpectedCreditKop, 400000);
  assert.equal(depot.worstCreditKop, 20000000);
  const oneK = computeAdminModel(scalePreset(1000));
  assert.equal(oneK.wrapperMrrKop + oneK.homeMrrKop, 20610000);
  assert.equal(oneK.realizedContributionKop, 5660000);
  assert.equal(oneK.profitKop, -44340000);
  assert.equal(oneK.headlineProfitKop, -44700000);
  const tenK = computeAdminModel(scalePreset(10000));
  assert.equal(tenK.wrapperMrrKop + tenK.homeMrrKop, 241520000);
  const hundredK = computeAdminModel(scalePreset(100000));
  assert.equal(hundredK.wrapperMrrKop + hundredK.homeMrrKop, 2769400000);
});

test('A7 sealed G3 cases replay with zero same-terms mismatches', () => {
  const result = replayG3({ writeEvidence: false });
  assert.equal(result.summary.cases, 156);
  assert.equal(result.mismatches.length, 0, JSON.stringify(result.mismatches.slice(0, 3)));
  assert.equal(result.summary.sameTermsParity, true);
  assert.deepEqual([result.summary.offeredHousehold, result.summary.offeredSeller, result.summary.viableHousehold, result.summary.viableSeller], [42, 29, 57, 35]);
  assert.deepEqual(result.summary.anchors.increasingSlope, { minEvents: 63, minEventsAtFee: 733 });
});

test('Director rider annual scenarios expose receipts, earned liability, refunds, caps and carry attribution', () => {
  const inactive = { mode: 'active', storage: 'none', packaging: false, pickup: false, missed: false };
  const full = Array.from({ length: 12 }, () => ({ ...inactive }));
  for (const variant of ['annual_list', 'annual_5pct', 'annual_10pct']) {
    const result = computeHomeTermsScenario({ variant, actions: full });
    assert.equal(result.annualizedMaximums.combinedIncludedKop, 26400);
    assert.equal(result.annualizedMaximums.serviceKop, 16800);
    assert.equal(result.annualizedMaximums.reservationKop, 2400);
    assert.equal(result.annualizedMaximums.remedyKop, 7200);
    assert.equal(result.annualizedMaximums.servicingKop, 3600);
    assert.equal(result.checkoutSupport, false);
  }
  assert.equal(computeHomeTermsScenario({ variant: 'annual_10pct', actions: full }).policy.shortfallKop, 1344);
  assert.equal(computeHomeTermsScenario({ variant: 'annual_10pct', actions: full }).policy.minimumAnnualPricePreservingPolicyKop, 33000);
  const pauseCancel = computeHomeTermsScenario({ variant: 'annual_5pct', actions: [
    { mode: 'active', storage: 'current', packaging: true, pickup: true, missed: false },
    { mode: 'active', storage: 'current', packaging: true, pickup: true, missed: false },
    { mode: 'active', storage: 'current', packaging: true, pickup: true, missed: false },
    { mode: 'active', storage: 'current', packaging: true, pickup: true, missed: false },
    { mode: 'pause', storage: 'none', packaging: false, pickup: false, missed: false },
    { mode: 'cancel', storage: 'none', packaging: false, pickup: false, missed: false }
  ] });
  assert.equal(pauseCancel.collectedKop, 33060);
  assert.equal(pauseCancel.earnedKop, 11020);
  assert.equal(pauseCancel.refundedKop, 22040);
  assert.ok(Math.max(...pauseCancel.vintages.map((x) => x.totalUseKop)) <= 2500);
  const carry = computeHomeTermsScenario({ variant: 'annual_5pct_storage_carry', actions: [
    { mode: 'active', storage: 'none', packaging: false, pickup: false, missed: false },
    { mode: 'active', storage: 'both', packaging: false, pickup: false, missed: false }
  ] });
  const carryUses = carry.vintages.flatMap((x) => x.attributions).filter((x) => x.category === 'storage');
  assert.equal(carryUses.length, 2);
  assert.deepEqual(carryUses.map((x) => x.amountKop), [1200, 1200]);
  assert.equal(new Set(carryUses.map((x) => x.vintageId)).size, 2);
});

test('server restart preserves committed state in the same SQLite file', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pochta-t3-restart-'));
  const dbPath = path.join(dir, 'restart.sqlite');
  const first = makeServer({ dbPath, port: 0 });
  const { base, fetch, close } = await startTransport(first.server);
  const landing = await fetch(`${base}/`);
  const csrf = (await landing.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
  const cookies = cookieLine(landing.headers.getSetCookie());
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrf, 'idempotency-key': 'restart-login' }, body: JSON.stringify({ fixtureKey: 'post-admin' }) });
  const adminCookies = cookieLine(login.headers.getSetCookie());
  const adminCsrf = decodeURIComponent(adminCookies.split('; ').find((x) => x.startsWith('pp_csrf=')).split('=')[1]);
  await fetch(`${base}/api/windows/win-a20/resolve`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: adminCookies, 'x-csrf-token': adminCsrf, 'idempotency-key': 'restart-resolve' }, body: JSON.stringify({ disposition: 'operator_miss', actualAt: null, evidenceCode: 'fixture_no_arrival' }) });
  await close();
  first.db.close();
  const second = makeServer({ dbPath, port: 0 });
  const credit = second.db.prepare('SELECT * FROM credit WHERE id = ?').get('credit-a20');
  assert.equal(credit.amountKop, 50000);
  second.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
