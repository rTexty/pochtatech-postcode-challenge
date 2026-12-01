import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeServer } from '../src/server.js';
import { startTransport } from '../tests/request-transport.mjs';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pochta-t3-v2-'));
  const app = makeServer({ dbPath: path.join(dir, 'integration.sqlite'), port: 0 });
  const transport = await startTransport(app.server);
  t.after(async () => {
    await transport.close();
    try { app.db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { ...app, ...transport };
}

async function login(app, fixtureKey) {
  const landing = await app.fetch(`${app.base}/`);
  const csrf = (await landing.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
  const anonymousCookies = cookieLine(landing.headers.getSetCookie());
  const response = await app.fetch(`${app.base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: anonymousCookies, 'x-csrf-token': csrf, 'idempotency-key': `login-${fixtureKey}-${crypto.randomUUID()}` },
    body: JSON.stringify({ fixtureKey })
  });
  assert.equal(response.status, 200, await response.clone().text());
  const cookies = cookieLine(response.headers.getSetCookie());
  const token = decodeURIComponent(cookies.split('; ').find((x) => x.startsWith('pp_csrf=')).split('=')[1]);
  return { cookies, csrf: token };
}

function post(app, session, pathname, body, key) {
  return app.fetch(`${app.base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: session.cookies, 'x-csrf-token': session.csrf, 'idempotency-key': key },
    body: JSON.stringify(body)
  });
}

test('offline billing HTTP journey creates, replays, verifies, activates and scopes payment', async (t) => {
  const app = await startApp(t);
  const home = await login(app, 'home-demo');
  const quoteResponse = await post(app, home, '/api/quotes/home', { preset: 'spread' }, 'v2-billing-quote');
  assert.equal(quoteResponse.status, 200, await quoteResponse.clone().text());
  const quote = (await quoteResponse.json()).data;

  const checkoutBody = { quoteId: quote.id, recurringConsent: true };
  const created = await post(app, home, '/api/v2/billing/checkout-sessions', checkoutBody, 'v2-checkout-create');
  assert.equal(created.status, 201, await created.clone().text());
  const createdText = await created.text();
  const checkout = JSON.parse(createdText).data;
  assert.equal(checkout.payment.provider, 'offline');
  assert.equal(checkout.payment.status, 'pending');
  assert.equal(checkout.payment.amountKop, 2900);
  assert.match(checkout.payment.confirmationUrl, /offline-checkout/);

  const transportReplay = await post(app, home, '/api/v2/billing/checkout-sessions', checkoutBody, 'v2-checkout-create');
  assert.equal(transportReplay.status, 201);
  assert.equal(await transportReplay.text(), createdText);

  const paymentId = checkout.payment.paymentId;
  const success = await post(app, home, `/api/v2/billing/payments/${paymentId}/simulate`, { outcome: 'succeeded' }, 'v2-payment-success');
  assert.equal(success.status, 200, await success.clone().text());
  const successText = await success.text();
  const successJson = JSON.parse(successText).data;
  assert.equal(successJson.payment.status, 'succeeded');
  assert.equal(successJson.payment.activated, true);
  assert.ok(successJson.activation.result.activated);

  const successReplay = await post(app, home, `/api/v2/billing/payments/${paymentId}/simulate`, { outcome: 'succeeded' }, 'v2-payment-success');
  assert.equal(successReplay.status, 200);
  assert.equal(await successReplay.text(), successText);

  const read = await app.fetch(`${app.base}/api/v2/billing/payments/${paymentId}`, { headers: { cookie: home.cookies } });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).data.status, 'succeeded');

  const outsider = await login(app, 'other-seller');
  const forbiddenRead = await app.fetch(`${app.base}/api/v2/billing/payments/${paymentId}`, { headers: { cookie: outsider.cookies } });
  assert.equal(forbiddenRead.status, 404);

  const refund = await post(app, home, `/api/v2/billing/payments/${paymentId}/refund`, { amountKop: 2900, reason: 'integration verification' }, 'v2-payment-refund');
  assert.equal(refund.status, 200, await refund.clone().text());
  const refundText = await refund.text();
  const refundJson = JSON.parse(refundText).data;
  assert.equal(refundJson.refund.status, 'succeeded');
  assert.equal(refundJson.payment.status, 'refunded');
  const refundReplay = await post(app, home, `/api/v2/billing/payments/${paymentId}/refund`, { amountKop: 2900, reason: 'integration verification' }, 'v2-payment-refund');
  assert.equal(refundReplay.status, 200);
  assert.equal(await refundReplay.text(), refundText);
});

test('corporate HTTP journey intakes, grades, settles ordinary return and enforces role boundaries', async (t) => {
  const app = await startApp(t);
  const owner = await login(app, 'ledger-owner');
  const intakeBody = {
    scenarioKey: 'adjudicated-2026-11',
    locationId: 'loc-a',
    sourceRef: 'RMA-INTEG-001',
    orderRef: 'ORDER-INTEG-001',
    sku: 'SKU-BOOK-1',
    itemIdentity: 'SKU-BOOK-1::unit-7',
    quantity: 1,
    declaredCondition: 'unopened',
    declaredWeightGram: 450,
    postalServiceFeeKop: 10000,
    acceptanceEvidenceRef: 'evidence://acceptance/RMA-INTEG-001'
  };
  const intake = await post(app, owner, '/api/v2/corporate/returns/intake', intakeBody, 'v2-corp-intake');
  assert.equal(intake.status, 201, await intake.clone().text());
  const intakeJson = (await intake.json()).data;
  assert.equal(intakeJson.states.postalAcceptance, 'accepted');
  const returnId = intakeJson.id;

  const intakeReplay = await post(app, owner, '/api/v2/corporate/returns/intake', intakeBody, 'v2-corp-intake');
  assert.equal(intakeReplay.status, 201);

  const grade = await post(app, owner, `/api/v2/corporate/returns/${returnId}/grade`, {
    grade: 'A', measuredWeightGram: 450, declaredWeightGram: 450,
    evidenceRefs: ['evidence://condition/RMA-INTEG-001'], quarantine: false
  }, 'v2-corp-grade');
  assert.equal(grade.status, 200, await grade.clone().text());

  const decision = await post(app, owner, `/api/v2/corporate/returns/${returnId}/merchant-decision`, { decision: 'return_to_origin', reason: 'integration ordinary return' }, 'v2-corp-decision');
  assert.equal(decision.status, 200, await decision.clone().text());

  const release = await post(app, owner, `/api/v2/corporate/returns/${returnId}/release`, { reason: 'ordinary return completed in integration test' }, 'v2-corp-release');
  assert.equal(release.status, 200, await release.clone().text());
  const releaseJson = (await release.json()).data;
  assert.equal(releaseJson.states.postalAcceptance, 'completed');
  assert.equal(releaseJson.states.postalServiceBilling, 'reconciled');
  assert.equal(releaseJson.billingLines.length, 1);
  assert.equal(releaseJson.billingLines[0].operationKind, 'postal_service');
  assert.equal(releaseJson.billingLines[0].amountKop, 10000);

  const list = await app.fetch(`${app.base}/api/v2/corporate/returns?status=completed`, { headers: { cookie: owner.cookies } });
  assert.equal(list.status, 200);
  const listJson = (await list.json()).data;
  assert.equal(listJson.rows.length, 1);
  assert.equal(listJson.rows[0].sourceRef, 'RMA-INTEG-001');

  const reconciliation = await app.fetch(`${app.base}/api/v2/corporate/billing/reconciliation`, { headers: { cookie: owner.cookies } });
  assert.equal(reconciliation.status, 200);
  const reconciliationJson = (await reconciliation.json()).data;
  assert.equal(reconciliationJson.scenarioSeparation.ordinaryPostalRevenueKop, 10000);
  assert.equal(reconciliationJson.rows.length, 1);

  const finance = await login(app, 'seller-finance');
  const forbidden = await post(app, finance, '/api/v2/corporate/returns/intake', { ...intakeBody, sourceRef: 'RMA-FINANCE-DENIED' }, 'v2-corp-finance-denied');
  assert.equal(forbidden.status, 403);
});
