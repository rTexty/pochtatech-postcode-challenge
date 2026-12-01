import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { openDatabase, get, all, run, getClock } from '../src/db.js';
import { seedDatabase } from '../src/seed.js';
import { BILLING_SCHEMA_SQL } from '../src/billing/schema.js';
import { OfflineSimulationProvider } from '../src/billing/offline.js';
import { YooKassaSandboxProvider } from '../src/billing/yookassa.js';
import { createBillingService } from '../src/billing/service.js';
import { createCheckoutSessionForActor, createIntegratedBillingService } from '../src/billing/integration.js';
import { createBillingProvider } from '../src/billing/runtime.js';
import { createHomeRenewalCharge, renewalPeriodKey } from '../src/billing/renewal.js';
import { computeHomeQuote, homeQuoteInput } from '../src/quotes.js';
import { postSubscriptionAction, processClock } from '../src/operations.js';
import { scopedActor } from '../src/session-events.js';
import { canonicalize, iso, sha256 } from '../src/util.js';
import { PRICE_VERSION } from '../src/seed.js';
import { makeServer } from '../src/server.js';
import { startTransport } from '../tests/request-transport.mjs';

const AT = Date.parse('2026-12-01T12:00:00.000Z');

function db() {
  const database = openDatabase(':memory:');
  seedDatabase(database);
  database.exec(BILLING_SCHEMA_SQL);
  return database;
}

function quote(id = 'quote-home-1', amountKop = 2900) {
  return {
    id,
    amountKop,
    currency: 'RUB',
    scenarioKey: 'adjudicated-2026-11',
    ownerType: 'household',
    ownerId: 'household-1',
    description: 'Почта Премиум Дом — 1 месяц',
    expiresAt: AT + 600000,
    termsVersion: 'terms-v1',
    priceVersion: 'price-v1'
  };
}

function checkoutInput(overrides = {}) {
  return {
    serverQuote: quote(),
    actorId: 'actor-1',
    returnUrl: 'http://127.0.0.1:7303/billing/return',
    idempotencyKey: 'checkout-key-1',
    recurringConsent: true,
    purpose: 'membership_initial',
    subscriptionId: null,
    invoiceId: null,
    activationKey: 'membership:quote-home-1',
    metadata: { order: 'home-initial' },
    paymentMethodId: null,
    ...overrides
  };
}

function offlineService(activations = []) {
  return createBillingService({
    provider: new OfflineSimulationProvider({ baseUrl: 'http://offline.test/checkout' }),
    activationHandler: ({ payment }) => {
      activations.push(payment.id);
      return { activated: true, paymentId: payment.id };
    }
  });
}

test('offline payment succeeds once, activates exactly once, and full refund is idempotent', async () => {
  const database = db();
  const activations = [];
  const service = offlineService(activations);
  const created = await service.createCheckoutSession(database, checkoutInput(), { at: AT });
  assert.equal(created.payment.status, 'pending');
  assert.equal(created.payment.amountKop, 2900);
  assert.equal(created.payment.offlineSimulation, true);
  assert.match(created.payment.confirmationUrl, /offline\.test\/checkout/);

  const replay = await service.createCheckoutSession(database, checkoutInput(), { at: AT + 1000 });
  assert.equal(replay.payment.paymentId, created.payment.paymentId);
  assert.equal(replay.idempotentReplay, true);

  const succeeded = service.simulateOfflinePayment(database, created.payment.paymentId, { outcome: 'succeeded' }, { at: AT + 2000 });
  assert.equal(succeeded.payment.status, 'succeeded');
  assert.equal(succeeded.payment.activated, true);
  assert.equal(activations.length, 1);
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM payment_activation').n, 1);

  const duplicateSuccess = service.simulateOfflinePayment(database, created.payment.paymentId, { outcome: 'succeeded' }, { at: AT + 3000 });
  assert.equal(duplicateSuccess.idempotentReplay, true);
  assert.equal(activations.length, 1);

  const refund = await service.refundPayment(database, created.payment.paymentId, { amountKop: 2900, reason: 'demo refund', idempotencyKey: 'refund-key-1' }, { at: AT + 4000 });
  assert.equal(refund.refund.status, 'succeeded');
  assert.equal(refund.payment.status, 'refunded');
  assert.equal(refund.payment.refundedAmountKop, 2900);
  const refundReplay = await service.refundPayment(database, created.payment.paymentId, { amountKop: 2900, reason: 'demo refund', idempotencyKey: 'refund-key-1' }, { at: AT + 5000 });
  assert.equal(refundReplay.idempotentReplay, true);
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM payment_refund').n, 1);
});

test('offline failure never activates and idempotency mismatch is rejected', async () => {
  const database = db();
  const activations = [];
  const service = offlineService(activations);
  const created = await service.createCheckoutSession(database, checkoutInput({ idempotencyKey: 'checkout-key-fail', activationKey: 'membership:quote-fail' }), { at: AT });
  const failed = service.simulateOfflinePayment(database, created.payment.paymentId, { outcome: 'failed' }, { at: AT + 1000 });
  assert.equal(failed.payment.status, 'failed');
  assert.equal(failed.payment.activated, false);
  assert.equal(activations.length, 0);
  await assert.rejects(() => service.createCheckoutSession(database, checkoutInput({ idempotencyKey: 'checkout-key-fail', actorId: 'actor-2' }), { at: AT }), /Idempotency key/);
});

test('recurring renewal uses explicit consent, stable period idempotency, and revocation blocks renewal', async () => {
  const database = db();
  const service = offlineService([]);
  const initial = await service.createCheckoutSession(database, checkoutInput(), { at: AT });
  service.simulateOfflinePayment(database, initial.payment.paymentId, { outcome: 'succeeded' }, { at: AT + 100 });
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM payment_method_binding WHERE status = 'active'`).n, 1);

  const renewalQuote = quote('quote-home-renewal-2027-01');
  const renewalInput = {
    serverQuote: renewalQuote,
    actorId: 'actor-1',
    returnUrl: 'http://127.0.0.1:7303/billing/return',
    subscriptionId: 'sub-home-1',
    periodKey: '2027-01',
    metadata: { renewal: true }
  };
  const renewal = await service.createRenewalCharge(database, renewalInput, { at: AT + 200 });
  assert.equal(renewal.payment.purpose, 'membership_renewal');
  assert.equal(renewal.payment.providerPaymentMethodId.startsWith('offline-method-'), true);
  const renewalReplay = await service.createRenewalCharge(database, renewalInput, { at: AT + 300 });
  assert.equal(renewalReplay.payment.paymentId, renewal.payment.paymentId);
  assert.equal(renewalReplay.idempotentReplay, true);
  assert.equal(get(database, 'SELECT idempotencyKey FROM payment_intent WHERE id = ?', renewal.payment.paymentId).idempotencyKey.length <= 64, true);

  const binding = get(database, 'SELECT * FROM payment_method_binding');
  service.revokePaymentMethod(database, { ownerType: 'household', ownerId: 'household-1', bindingId: binding.id }, { at: AT + 400 });
  await assert.rejects(() => service.createRenewalCharge(database, { ...renewalInput, periodKey: '2027-02', serverQuote: quote('quote-home-renewal-2027-02') }, { at: AT + 500 }), /No active saved payment method/);
});


test('adjudicated Home 29 RUB checkout activates existing entitlement exactly once after offline verification', async () => {
  const database = db();
  const clockAt = getClock(database);
  const input = homeQuoteInput('spread', iso(clockAt), PRICE_VERSION);
  const output = computeHomeQuote(database, input, clockAt);
  assert.equal(output.feeKop, 34800, 'quote evaluates the annual comparison');
  const canonicalInput = canonicalize(input);
  run(database, 'INSERT INTO quote(id, ownerKey, actorId, plan, version, createdAt, expiresAt, inputCanonical, inputHash, outputJson, outcome, consumedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)', [
    output.id, 'hh-demo', 'actor-home', 'home', PRICE_VERSION, clockAt, Date.parse(output.expiresAt), canonicalInput, sha256(canonicalInput), JSON.stringify(output), output.outcome
  ]);
  const config = { payment: { provider: 'simulated', mode: 'offline_simulation', appBaseUrl: 'http://127.0.0.1:7303', productionEnabled: false } };
  const actor = scopedActor(database, 'actor-home');
  const checkout = await createCheckoutSessionForActor(database, config, { quoteId: output.id, recurringConsent: true }, {
    actor, principal: 'test-principal', idempotencyKey: 'home-p0-checkout', clockAt
  });
  assert.equal(checkout.payment.amountKop, 2900, 'only the adjudicated monthly Home charge is frozen');
  assert.equal(checkout.payment.scenarioKey, 'adjudicated-2026-11');
  assert.equal(checkout.payment.status, 'pending');
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM subscription WHERE ownerId = ?', 'hh-demo').n, 0, 'hosted return/pending state does not activate');

  const integrated = createIntegratedBillingService(config);
  const verified = integrated.simulateOfflinePayment(database, checkout.payment.paymentId, { outcome: 'succeeded' }, { at: clockAt });
  assert.equal(verified.payment.status, 'succeeded');
  assert.equal(verified.payment.activated, true);
  assert.equal(verified.activation.result.activated, true);
  assert.equal(verified.activation.result.domain.chargedKop, 2900);
  assert.equal(verified.payment.subscriptionId, verified.activation.result.domain.subscriptionId);
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM subscription WHERE ownerId = 'hh-demo' AND status = 'active'`).n, 1);
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM payment_activation').n, 1);
  const repeat = integrated.simulateOfflinePayment(database, checkout.payment.paymentId, { outcome: 'succeeded' }, { at: clockAt + 1 });
  assert.equal(repeat.idempotentReplay, true);
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM subscription WHERE ownerId = 'hh-demo'`).n, 1);
});


async function activatedHomeFixture(database) {
  const clockAt = getClock(database);
  const input = homeQuoteInput('spread', iso(clockAt), PRICE_VERSION);
  const output = computeHomeQuote(database, input, clockAt);
  const canonicalInput = canonicalize(input);
  run(database, 'INSERT INTO quote(id, ownerKey, actorId, plan, version, createdAt, expiresAt, inputCanonical, inputHash, outputJson, outcome, consumedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)', [
    output.id, 'hh-demo', 'actor-home', 'home', PRICE_VERSION, clockAt, Date.parse(output.expiresAt), canonicalInput, sha256(canonicalInput), JSON.stringify(output), output.outcome
  ]);
  const config = { payment: { provider: 'simulated', mode: 'offline_simulation', appBaseUrl: 'http://127.0.0.1:7303', productionEnabled: false } };
  const actor = scopedActor(database, 'actor-home');
  const checkout = await createCheckoutSessionForActor(database, config, { quoteId: output.id, recurringConsent: true }, {
    actor, principal: 'test-principal', idempotencyKey: 'home-renewal-initial', clockAt
  });
  const service = createIntegratedBillingService(config);
  const verified = service.simulateOfflinePayment(database, checkout.payment.paymentId, { outcome: 'succeeded' }, { at: clockAt });
  const subscription = get(database, 'SELECT * FROM subscription WHERE id = ?', verified.activation.result.domain.subscriptionId);
  return { service, actor, subscription, clockAt, initialPaymentId: checkout.payment.paymentId };
}

test('verified adjudicated Home renewal adds exactly one period and rights; duplicate and concurrent reconciliation do not duplicate', async () => {
  const database = db();
  const fixture = await activatedHomeFixture(database);
  assert.equal(fixture.subscription.recurringConsent, 0, 'provider-managed consent disables the legacy simulated auto-renewal path');
  const dueSubscription = get(database, 'SELECT * FROM subscription WHERE id = ?', fixture.subscription.id);
  assert.equal(dueSubscription.status, 'active', 'E2 composite hook must work at the due boundary before legacy grace transition');
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM period WHERE subscriptionId = ?', fixture.subscription.id).n, 1);

  const renewalInput = {
    subscriptionId: fixture.subscription.id,
    actor: fixture.actor,
    returnUrl: 'http://127.0.0.1:7303/billing/return',
    periodKey: renewalPeriodKey(dueSubscription),
    metadata: { regression: 'renewal-p0' }
  };
  const [first, second] = await Promise.all([
    createHomeRenewalCharge(database, fixture.service, renewalInput, { at: dueSubscription.nextDueAt + 1 }),
    createHomeRenewalCharge(database, fixture.service, renewalInput, { at: dueSubscription.nextDueAt + 1 })
  ]);
  assert.equal(first.payment.paymentId, second.payment.paymentId);
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM payment_intent WHERE purpose = 'membership_renewal' AND subscriptionId = ?`, fixture.subscription.id).n, 1);
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM payment_method_binding WHERE status = 'active'`).n, 1, 'explicit initial checkout consent created the reusable method binding');
  const renewalMetadata = JSON.parse(get(database, 'SELECT metadataJson FROM payment_intent WHERE id = ?', first.payment.paymentId).metadataJson);
  assert.equal(renewalMetadata.renewalPeriodKey, renewalInput.periodKey, 'createRenewalCharge must persist the exact due-period key for the E2 hook');

  const concurrentReconciliation = await Promise.all([
    Promise.resolve().then(() => fixture.service.simulateOfflinePayment(database, first.payment.paymentId, { outcome: 'succeeded' }, { at: dueSubscription.nextDueAt + 2 })),
    Promise.resolve().then(() => fixture.service.simulateOfflinePayment(database, first.payment.paymentId, { outcome: 'succeeded' }, { at: dueSubscription.nextDueAt + 2 }))
  ]);
  const verified = concurrentReconciliation.find((result) => result.activation);
  assert.ok(verified, 'one concurrent reconciliation must verify and activate');
  assert.equal(concurrentReconciliation.filter((result) => result.idempotentReplay).length, 1, 'the duplicate concurrent reconciliation is an idempotent replay');
  assert.equal(verified.payment.status, 'succeeded');
  assert.equal(verified.activation.result.hookContractVersion, 'home-renewal-hook-2026-12-01-e4-1');
  const renewed = get(database, 'SELECT * FROM subscription WHERE id = ?', fixture.subscription.id);
  assert.equal(renewed.status, 'active');
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM period WHERE subscriptionId = ?', fixture.subscription.id).n, 2);
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM period WHERE subscriptionId = ? AND ordinal = 2 AND paidAt IS NOT NULL`, fixture.subscription.id).n, 1);
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM allowance a JOIN period p ON p.id = a.vintageId WHERE p.subscriptionId = ?', fixture.subscription.id).n, 8, 'each paid Home period grants its applicable allowance set exactly once');
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM payment_activation WHERE paymentId = ?', first.payment.paymentId).n, 1);

  await fixture.service.reconcilePayment(database, first.payment.paymentId, { at: dueSubscription.nextDueAt + 4 });
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM period WHERE subscriptionId = ?', fixture.subscription.id).n, 2);
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM payment_activation').n, 2, 'initial plus renewal activation only');

  const binding = get(database, `SELECT * FROM payment_method_binding WHERE status = 'active'`);
  fixture.service.revokePaymentMethod(database, { ownerType: 'household', ownerId: 'hh-demo', bindingId: binding.id }, { at: dueSubscription.nextDueAt + 5 });
  const afterSecondDue = get(database, 'SELECT * FROM subscription WHERE id = ?', fixture.subscription.id);
  await assert.rejects(
    () => createHomeRenewalCharge(database, fixture.service, { ...renewalInput, periodKey: renewalPeriodKey(afterSecondDue) }, { at: afterSecondDue.nextDueAt }),
    /No active saved payment method/
  );
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM period WHERE subscriptionId = ?', fixture.subscription.id).n, 2);
});

test('failed or canceled adjudicated Home renewal payments grant no period or rights', async () => {
  for (const outcome of ['failed', 'canceled']) {
    const database = db();
    const fixture = await activatedHomeFixture(database);
    const dueSubscription = get(database, 'SELECT * FROM subscription WHERE id = ?', fixture.subscription.id);
    assert.equal(dueSubscription.status, 'active');
    const renewal = await createHomeRenewalCharge(database, fixture.service, {
      subscriptionId: fixture.subscription.id,
      actor: fixture.actor,
      returnUrl: 'http://127.0.0.1:7303/billing/return',
      periodKey: renewalPeriodKey(dueSubscription),
      metadata: { outcomeRegression: outcome }
    }, { at: dueSubscription.nextDueAt + 1 });
    const settled = fixture.service.simulateOfflinePayment(database, renewal.payment.paymentId, { outcome }, { at: dueSubscription.nextDueAt + 2 });
    assert.equal(settled.payment.status, outcome);
    assert.equal(get(database, 'SELECT COUNT(*) AS n FROM period WHERE subscriptionId = ?', fixture.subscription.id).n, 1);
    assert.equal(get(database, 'SELECT COUNT(*) AS n FROM allowance a JOIN period p ON p.id = a.vintageId WHERE p.subscriptionId = ?', fixture.subscription.id).n, 4);
    assert.equal(get(database, 'SELECT COUNT(*) AS n FROM payment_activation WHERE paymentId = ?', renewal.payment.paymentId).n, 0);
    assert.equal(get(database, 'SELECT status FROM subscription WHERE id = ?', fixture.subscription.id).status, 'active');
  }
});

test('canceling adjudicated Home subscription prevents the next recurring charge', async () => {
  const database = db();
  const fixture = await activatedHomeFixture(database);
  postSubscriptionAction(database, fixture.subscription.id, { action: 'cancel' }, fixture.actor, fixture.clockAt + 1000);
  const canceledTransition = processClock(database, fixture.subscription.nextDueAt);
  assert.equal(canceledTransition.transitions.some((row) => row.type === 'cancel_effective' && row.id === fixture.subscription.id), true);
  const canceled = get(database, 'SELECT * FROM subscription WHERE id = ?', fixture.subscription.id);
  assert.equal(canceled.status, 'canceled');
  await assert.rejects(
    () => createHomeRenewalCharge(database, fixture.service, {
      subscriptionId: fixture.subscription.id,
      actor: fixture.actor,
      returnUrl: 'http://127.0.0.1:7303/billing/return',
      metadata: { cancellationRegression: true }
    }, { at: fixture.subscription.nextDueAt + 1 }),
    /Canceled or ended subscriptions cannot be charged/
  );
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM payment_intent WHERE purpose = 'membership_renewal'`).n, 0);
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM period WHERE subscriptionId = ?', fixture.subscription.id).n, 1);
});

test('HTTP P0: v2 billing checkout, explicit offline simulation and refresh activation are non-duplicating', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pochta-billing-p0-'));
  const { server, db: database } = makeServer({ dbPath: path.join(dir, 'test.sqlite'), port: 0 });
  const transport = await startTransport(server);
  t.after(async () => {
    await transport.close();
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const page = await transport.fetch(`${transport.base}/`);
  const html = await page.text();
  const anonymousCsrf = html.match(/name="_csrf" value="([^"]+)"/)?.[1];
  const cookieLine = (lines) => (lines ?? []).map((line) => line.split(';')[0]).join('; ');
  const login = await transport.fetch(`${transport.base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieLine(page.headers.getSetCookie()), 'x-csrf-token': anonymousCsrf, 'idempotency-key': 'billing-http-login' },
    body: JSON.stringify({ fixtureKey: 'home-demo' })
  });
  assert.equal(login.status, 200, await login.text());
  const cookies = cookieLine(login.headers.getSetCookie());
  const csrf = decodeURIComponent(cookies.split('; ').find((x) => x.startsWith('pp_csrf=')).split('=')[1]);
  const post = async (route, body, key) => {
    const response = await transport.fetch(`${transport.base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrf, 'idempotency-key': key, accept: 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: response.status, json: await response.json() };
  };
  const quoteResponse = await post('/api/quotes/home', { preset: 'spread' }, 'billing-http-quote');
  assert.equal(quoteResponse.status, 200, JSON.stringify(quoteResponse.json));
  const checkout = await post('/api/v2/billing/checkout-sessions', { quoteId: quoteResponse.json.data.id, recurringConsent: true }, 'billing-http-checkout');
  assert.equal(checkout.status, 201, JSON.stringify(checkout.json));
  const payment = checkout.json.data.payment;
  assert.equal(payment.amountKop, 2900);
  assert.equal(payment.status, 'pending');
  assert.equal(payment.offlineSimulation, true);
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM subscription WHERE ownerId = 'hh-demo'`).n, 0);

  const simulated = await post(`/api/v2/billing/payments/${encodeURIComponent(payment.paymentId)}/simulate`, { outcome: 'succeeded' }, 'billing-http-simulate');
  assert.equal(simulated.status, 200, JSON.stringify(simulated.json));
  assert.equal(simulated.json.data.payment.status, 'succeeded');
  assert.equal(simulated.json.data.payment.activated, true);
  assert.equal(simulated.json.data.activation.result.domain.chargedKop, 2900);
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM subscription WHERE ownerId = 'hh-demo' AND status = 'active'`).n, 1);
  const repeat = await post(`/api/v2/billing/payments/${encodeURIComponent(payment.paymentId)}/simulate`, { outcome: 'succeeded' }, 'billing-http-simulate-again');
  assert.equal(repeat.status, 200, JSON.stringify(repeat.json));
  assert.equal(repeat.json.data.idempotentReplay, true);
  assert.equal(get(database, `SELECT COUNT(*) AS n FROM subscription WHERE ownerId = 'hh-demo'`).n, 1);
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM payment_activation').n, 1);
});


test('provider selection is explicit: missing sandbox credentials fail and offline never impersonates YooKassa', () => {
  const missing = createBillingProviderError({ provider: 'yookassa', mode: 'sandbox', yookassaConfigured: false, missingPaymentKeys: ['YOOKASSA_SHOP_ID', 'YOOKASSA_SECRET_KEY', 'APP_BASE_URL'] });
  assert.equal(missing.code, 'PAYMENT_CONFIGURATION');
  assert.deepEqual(missing.missingConfigurationKeys, ['YOOKASSA_SHOP_ID', 'YOOKASSA_SECRET_KEY', 'APP_BASE_URL']);
  const offline = createBillingProvider({ payment: { provider: 'simulated', mode: 'offline_simulation', productionEnabled: false } });
  assert.equal(offline.descriptor().provider, 'offline');
  assert.equal(offline.descriptor().production, false);
  assert.equal(offline.baseUrl, '/offline-checkout', 'offline confirmation is same-origin relative when no trusted origin is supplied');
  assert.throws(() => createBillingProvider({ payment: { provider: 'yookassa', mode: 'production', productionEnabled: true } }), /Production payment processing is disabled|PAYMENT_MODE/);
});

test('offline confirmation uses configured hosted base or verified local origin on two local ports', async () => {
  const payment = { provider: 'simulated', mode: 'offline_simulation', productionEnabled: false };
  const configured = createBillingProvider({ payment: { ...payment, appBaseUrl: 'https://hosted-sandbox.example' } }, { offlineBaseUrl: 'http://127.0.0.1:1/offline-checkout' });
  assert.equal(configured.baseUrl, 'https://hosted-sandbox.example/offline-checkout', 'configured hosted sandbox/deployment base wins and is preserved');

  const origins = [];
  for (let index = 0; index < 2; index += 1) {
    const server = http.createServer((req, res) => res.end('ok'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    origins.push(origin);
    const provider = createBillingProvider({ payment }, { offlineBaseUrl: new URL('/offline-checkout', origin).toString() });
    assert.equal(provider.baseUrl, `${origin}/offline-checkout`);
    await new Promise((resolve) => server.close(resolve));
  }
  assert.notEqual(origins[0], origins[1], 'the regression exercises two distinct verified local ports');
  assert.throws(() => createBillingProvider({ payment }, { offlineBaseUrl: 'javascript:alert(1)' }), /absolute trusted HTTP\(S\) URL/);
});

function createBillingProviderError(payment) {
  try {
    createBillingProvider({ payment });
  } catch (error) {
    return error;
  }
  throw new Error('expected provider creation to fail');
}

test('verification and activation participate in an existing SQLite transaction', async () => {
  const database = db();
  const activations = [];
  const service = offlineService(activations);
  const created = await service.createCheckoutSession(database, checkoutInput({ idempotencyKey: 'tx-key', activationKey: 'membership:tx' }), { at: AT });
  database.exec('BEGIN IMMEDIATE');
  try {
    const verified = service.simulateOfflinePayment(database, created.payment.paymentId, { outcome: 'succeeded' }, { at: AT + 1 });
    assert.equal(verified.payment.status, 'succeeded');
    database.exec('ROLLBACK');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw error;
  }
  assert.equal(get(database, 'SELECT status FROM payment_intent').status, 'pending');
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM payment_activation').n, 0);
});

function yooPayment(id, overrides = {}) {
  return {
    id,
    status: 'pending',
    paid: false,
    amount: { value: '29.00', currency: 'RUB' },
    confirmation: { type: 'redirect', confirmation_url: `https://yoomoney.ru/checkout/payments/v2/contract?orderId=${id}` },
    created_at: new Date(AT).toISOString(),
    description: 'Почта Премиум Дом — 1 месяц',
    metadata: {},
    recipient: { account_id: '123456', gateway_id: 'gateway' },
    refundable: false,
    test: true,
    payment_method: { id: 'pm-test-1', type: 'bank_card', saved: true, title: 'Bank card' },
    ...overrides
  };
}

test('YooKassa adapter sends sandbox Basic auth, idempotency key, redirect confirmation and exact RUB amount', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(yooPayment('yoo-pay-1', { metadata: { checkoutId: 'checkout-local' } })), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const provider = new YooKassaSandboxProvider({ shopId: '123456', secretKey: 'test_secret', fetchImpl });
  const payment = await provider.createPayment({ amountKop: 2900, currency: 'RUB', description: 'Почта Премиум Дом — 1 месяц', returnUrl: 'https://example.test/return', idempotencyKey: 'yk-idem-1', metadata: { checkoutId: 'checkout-local' }, savePaymentMethod: true });
  assert.equal(payment.amountKop, 2900);
  assert.equal(payment.test, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.yookassa.ru/v3/payments');
  assert.equal(calls[0].init.headers.authorization, `Basic ${Buffer.from('123456:test_secret').toString('base64')}`);
  assert.equal(calls[0].init.headers['idempotence-key'], 'yk-idem-1');
  assert.equal(calls[0].body.capture, true);
  assert.equal(calls[0].body.amount.value, '29.00');
  assert.equal(calls[0].body.confirmation.type, 'redirect');
  assert.equal(calls[0].body.save_payment_method, true);
  await assert.rejects(() => provider.createPayment({ amountKop: 2900, currency: 'RUB', description: 'x', returnUrl: 'https://example.test/return', idempotencyKey: 'x'.repeat(65) }), /1–64 characters/);
});

test('retryable provider creation failure preserves checkout intent and same-key retry recovers safely', async () => {
  const database = db();
  let calls = 0;
  const flaky = {
    descriptor: () => ({ provider: 'offline', mode: 'offline' }),
    async createPayment({ amountKop, currency, metadata }) {
      calls += 1;
      if (calls === 1) {
        const error = new Error('simulated network timeout');
        error.code = 'YOOKASSA_NETWORK_ERROR';
        error.retryable = true;
        throw error;
      }
      return {
        provider: 'offline', providerPaymentId: 'flaky-provider-pay-1', status: 'pending', paid: false,
        amountKop, currency, test: true, confirmationUrl: 'http://offline.test/pay', paymentMethodId: null,
        metadata, raw: { id: 'flaky-provider-pay-1', status: 'pending' }
      };
    }
  };
  const service = createBillingService({ provider: flaky, activationHandler: () => ({ activated: true }) });
  const input = checkoutInput({ idempotencyKey: 'retry-provider-key', activationKey: 'membership:retry-provider' });
  const first = await service.createCheckoutSession(database, input, { at: AT });
  assert.equal(first.payment.status, 'created');
  assert.equal(first.providerError.code, 'YOOKASSA_NETWORK_ERROR');
  const second = await service.createCheckoutSession(database, input, { at: AT + 1 });
  assert.equal(second.payment.paymentId, first.payment.paymentId);
  assert.equal(second.payment.status, 'pending');
  assert.equal(second.providerError, null);
  assert.equal(calls, 2);
  assert.equal(get(database, 'SELECT COUNT(*) AS n FROM payment_intent').n, 1);
});


test('webhook is untrusted input and activates only after server-side YooKassa reconciliation', async () => {
  const database = db();
  const activations = [];
  let providerId;
  const fetchImpl = async (url, init) => {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      providerId = 'yoo-pay-webhook';
      return new Response(JSON.stringify(yooPayment(providerId, { metadata: body.metadata })), { status: 200 });
    }
    return new Response(JSON.stringify(yooPayment(providerId, {
      status: 'succeeded',
      paid: true,
      metadata: { checkoutId: get(database, 'SELECT id FROM payment_intent').id, quoteId: 'quote-home-1' }
    })), { status: 200 });
  };
  const provider = new YooKassaSandboxProvider({ shopId: '123456', secretKey: 'test_secret', fetchImpl });
  const service = createBillingService({ provider, activationHandler: ({ payment }) => { activations.push(payment.id); return { activated: true }; } });
  const created = await service.createCheckoutSession(database, checkoutInput({ idempotencyKey: 'yk-checkout-1', activationKey: 'membership:yk-1' }), { at: AT });
  assert.equal(created.payment.status, 'pending');
  const result = await service.handleWebhook(database, { type: 'notification', event: 'payment.succeeded', object: { id: created.payment.providerPaymentId, status: 'succeeded' } }, { at: AT + 100 });
  assert.equal(result.trusted, false);
  assert.equal(result.verified.payment.status, 'succeeded');
  assert.equal(activations.length, 1);
  const untrusted = get(database, `SELECT * FROM payment_event WHERE eventType = 'provider_webhook_untrusted'`);
  assert.equal(untrusted.trusted, 0);
});

test('provider amount or checkout metadata mismatch blocks activation as verification failure', async () => {
  const database = db();
  const activations = [];
  let providerId;
  const fetchImpl = async (url, init) => {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      providerId = 'yoo-pay-bad';
      return new Response(JSON.stringify(yooPayment(providerId, { metadata: body.metadata })), { status: 200 });
    }
    return new Response(JSON.stringify(yooPayment(providerId, { status: 'succeeded', paid: true, amount: { value: '30.00', currency: 'RUB' }, metadata: { checkoutId: 'wrong' } })), { status: 200 });
  };
  const provider = new YooKassaSandboxProvider({ shopId: '123456', secretKey: 'test_secret', fetchImpl });
  const service = createBillingService({ provider, activationHandler: ({ payment }) => { activations.push(payment.id); return { activated: true }; } });
  const created = await service.createCheckoutSession(database, checkoutInput({ idempotencyKey: 'yk-checkout-bad', activationKey: 'membership:yk-bad' }), { at: AT });
  await assert.rejects(() => service.reconcilePayment(database, created.payment.paymentId, { at: AT + 100 }), /does not match/);
  assert.equal(activations.length, 0);
  assert.equal(get(database, 'SELECT status FROM payment_intent').status, 'pending');
});

test('pending YooKassa refund is reconciled server-side and linked once to the original payment', async () => {
  const database = db();
  let paymentId;
  const refundObject = (status) => ({ id: 'refund-yoo-1', payment_id: paymentId, status, amount: { value: '29.00', currency: 'RUB' }, created_at: new Date(AT).toISOString() });
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/payments') && init.method === 'POST') {
      const body = JSON.parse(init.body);
      paymentId = 'yoo-pay-refund-source';
      return new Response(JSON.stringify(yooPayment(paymentId, { metadata: body.metadata })), { status: 200 });
    }
    if (url.includes('/payments/')) return new Response(JSON.stringify(yooPayment(paymentId, { status: 'succeeded', paid: true, metadata: { checkoutId: get(database, 'SELECT id FROM payment_intent').id } })), { status: 200 });
    if (url.endsWith('/refunds') && init.method === 'POST') return new Response(JSON.stringify(refundObject('pending')), { status: 200 });
    if (url.includes('/refunds/')) return new Response(JSON.stringify(refundObject('succeeded')), { status: 200 });
    throw new Error(`unexpected fetch ${url}`);
  };
  const provider = new YooKassaSandboxProvider({ shopId: '123456', secretKey: 'test_secret', fetchImpl });
  const service = createBillingService({ provider, activationHandler: () => ({ activated: true }) });
  const created = await service.createCheckoutSession(database, checkoutInput({ idempotencyKey: 'yk-refund-pay', activationKey: 'membership:yk-refund' }), { at: AT });
  await service.reconcilePayment(database, created.payment.paymentId, { at: AT + 1 });
  const refund = await service.refundPayment(database, created.payment.paymentId, { amountKop: 2900, reason: 'customer cancellation', idempotencyKey: 'yk-refund-key' }, { at: AT + 2 });
  assert.equal(refund.refund.status, 'pending');
  assert.equal(refund.payment.status, 'succeeded');
  const reconciled = await service.reconcileRefund(database, refund.refund.id, { at: AT + 3 });
  assert.equal(reconciled.refund.status, 'succeeded');
  assert.equal(reconciled.payment.status, 'refunded');
  assert.equal(reconciled.payment.refundedAmountKop, 2900);
  const again = await service.reconcileRefund(database, refund.refund.id, { at: AT + 4 });
  assert.equal(again.payment.refundedAmountKop, 2900);
});


test('malformed webhook is rejected and duplicate event evidence is occurrence-key idempotent', async () => {
  const database = db();
  const service = offlineService([]);
  await assert.rejects(() => service.handleWebhook(database, { event: 'payment.succeeded' }, { at: AT }), /Malformed provider notification/);
  const payload = { type: 'notification', event: 'payment.succeeded', object: { id: 'missing-pay', status: 'succeeded' } };
  await service.handleWebhook(database, payload, { at: AT });
  await service.handleWebhook(database, payload, { at: AT + 1 });
  assert.equal(all(database, `SELECT * FROM payment_event WHERE eventType = 'provider_webhook_untrusted'`).length, 1);
});
