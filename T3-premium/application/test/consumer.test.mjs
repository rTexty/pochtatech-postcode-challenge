// E2 consumer domain tests — module level (route mounting is E1's integration).
// Covers: schema, membership quote (308-п + honest negative), checkout through
// the real E4 billing service (offline provider), verified-payment activation,
// vesting/early activation, once package, C2C access, cancel+refund, family
// consent/missions, postcard proof gate, C2C declaration/weight/agreement,
// radar, authz and idempotent replay.

import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, get, all, run } from '../src/db.js';
import { seedDatabase } from '../src/seed.js';
import { BILLING_SCHEMA_SQL } from '../src/billing/schema.js';
import { OfflineSimulationProvider } from '../src/billing/offline.js';
import { createBillingService } from '../src/billing/service.js';
import { createConsumerEntitlementActivator } from '../src/consumer/memberships.js';
import { ensureConsumerSchema, CONSUMER_SCHEMA_VERSION } from '../src/consumer/schema.js';
import { billableWeightGrams, BREAKTHROUGH_SCENARIO, ADJUDICATED_SCENARIO } from '../src/consumer/catalog.js';
import { computeMembershipQuote } from '../src/consumer/optimizer.js';
import { consumerMutation, consumerQuery, isConsumerMutationPath } from '../src/consumer/index.js';
import { tokenBalance } from '../src/consumer/entitlements.js';
import { utcFromMoscow } from '../src/util.js';
import { PRICE_VERSION, TERMS_VERSION } from '../src/seed.js';

const AT = Date.parse('2026-12-01T12:00:00.000Z');
const HOUR = 3600000;

function makeDb() {
  const db = openDatabase(':memory:');
  seedDatabase(db);
  db.exec(BILLING_SCHEMA_SQL);
  ensureConsumerSchema(db);
  // Second household for C2C buyer / family invitee flows.
  run(db, "INSERT INTO household(id, displayKey, quotaEpochStart) VALUES ('hh-two', 'Второй дом', 0)");
  run(db, "INSERT INTO actor(id, fixtureKey, role, householdId, firmId, displayLabel) VALUES ('actor-two', 'two-demo', 'household', 'hh-two', NULL, 'Второе домохозяйство')");
  return db;
}

function billing() {
  return createBillingService({
    provider: new OfflineSimulationProvider({ baseUrl: 'http://offline.test/checkout' }),
    activationHandler: createConsumerEntitlementActivator(),
  });
}

const actorHome = { id: 'actor-home', role: 'household', householdId: 'hh-demo', firmId: null, displayLabel: 'Демо' };
const actorTwo = { id: 'actor-two', role: 'household', householdId: 'hh-two', firmId: null, displayLabel: 'Второй' };
const actorFirm = { id: 'actor-seller-admin', role: 'firm_owner', householdId: null, firmId: 'firm-prospect', displayLabel: 'Фирма' };

function transport(service, idemKey) {
  return { idemKey, config: null, returnBaseUrl: 'http://test.local', billingService: service };
}

// assert.rejects matches err.message; domain errors carry the machine code on err.code.
function rejectsCode(promise, code) {
  return assert.rejects(promise, (err) => err && err.code === code);
}

async function payCheckout(db, service, checkoutView, at = AT) {
  const paymentId = checkoutView.paymentId;
  assert.ok(paymentId, 'checkout must carry a paymentId');
  await service.simulateOfflinePayment(db, paymentId, { outcome: 'succeeded' }, { at });
  return consumerMutation(db, `/api/v2/consumer/checkouts/${checkoutView.id}/sync`, {}, actorHome, at, transport(service, `sync-${checkoutView.id}`));
}

test('schema: ensureConsumerSchema is idempotent and exposes all E2 tables', () => {
  const db = makeDb();
  ensureConsumerSchema(db);
  const tables = all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'consumer_%' OR name IN ('membership','membership_period','token_ledger','service_entitlement','family_member','family_consent','family_mission','postcard_order','postcard_proof','c2c_session','c2c_event')").map((r) => r.name);
  for (const t of ['consumer_quote', 'consumer_checkout', 'membership', 'membership_period', 'token_ledger', 'service_entitlement', 'family_member', 'family_consent', 'family_mission', 'postcard_order', 'postcard_proof', 'c2c_session', 'c2c_event']) {
    assert.ok(tables.includes(t), `missing table ${t}`);
  }
  assert.equal(CONSUMER_SCHEMA_VERSION, 'consumer-schema-2026-12-01-e2-1');
});

test('catalog: 308-п dimensional weight — 30×30×30 cm / 1 kg bills as 5.4 kg', () => {
  assert.equal(billableWeightGrams(1000, [30, 30, 30]), 5400);
  assert.equal(billableWeightGrams(10000, [10, 10, 10]), 10000); // physical wins
  assert.equal(billableWeightGrams(500, null), 500);
  assert.throws(() => billableWeightGrams(0, null));
  assert.throws(() => billableWeightGrams(100, [30, 30]));
});

test('quote: honest negative recommends free for rare usage; 308-п annotates parcels', () => {
  const rare = computeMembershipQuote({ horizonMonths: 12, events: [{ month: 6, kind: 'postcard', outsideKop: 4500 }] }, AT);
  assert.equal(rare.recommendation.subscribeRecommended, false);
  assert.equal(rare.recommendation.plan, 'free');
  assert.equal(rare.outcome, 'decline');

  const heavy = computeMembershipQuote({
    horizonMonths: 12,
    events: [
      { month: 1, kind: 'postcard', outsideKop: 4500, parcel: { weightGrams: 1000, dimsCm: [30, 30, 30] } },
      { month: 4, kind: 'postcard', outsideKop: 4500 },
      { month: 7, kind: 'postcard', outsideKop: 4500 },
      { month: 10, kind: 'postcard', outsideKop: 4500 },
    ],
    rateCard: { baseKop: 3000, perKgKop: 5000, minKop: 4000, label: 'assumption tariff' },
  }, AT);
  assert.equal(heavy.events[0].parcel.billableWeightGrams, 5400);
  assert.equal(heavy.events[0].parcel.dimensionalWeightApplied, true);
  assert.ok(heavy.events[0].estimatedTariffKop > 0);
  assert.equal(heavy.evidence.dimensionalWeight, 'verified-rule-308p');
  assert.equal(heavy.evidence.tariffEstimate, 'assumption');
  const start = heavy.options.find((o) => o.id === 'start');
  assert.equal(start.earlyActivationCopayKop, 3000); // month-1 postcard needs early co-pay
  const family = heavy.options.find((o) => o.id === 'family');
  assert.equal(family.coveredBenefitKop, 18000);
  assert.equal(heavy.cashFlow.length, 12);
});

test('quote: scenario isolation — adjudicated rejected, unknown rejected', () => {
  assert.throws(() => computeMembershipQuote({ scenarioKey: ADJUDICATED_SCENARIO, events: [{ month: 1, kind: 'postcard', outsideKop: 100 }] }, AT), /adjudicated|legacy/i);
  assert.throws(() => computeMembershipQuote({ scenarioKey: 'nope', events: [{ month: 1, kind: 'postcard', outsideKop: 100 }] }, AT));
  assert.throws(() => computeMembershipQuote({ events: [{ month: 13, kind: 'postcard', outsideKop: 100 }] }, AT));
  assert.throws(() => computeMembershipQuote({ events: [{ month: 1, kind: 'postcard', outsideKop: -5 }] }, AT));
});

test('membership: checkout creates pending payment only — no benefits before verified payment', async () => {
  const db = makeDb();
  const service = billing();
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start', billingPeriod: 'month' }, actorHome, AT, transport(service, 'co-1'));
  assert.equal(res.checkout.status, 'pending');
  assert.equal(res.checkout.amountKop, 2900);
  assert.equal(res.checkout.provider, 'offline');
  assert.equal(res.membership.status, 'pending_payment');
  // No tokens, no entitlements, no active membership before verification.
  const membership = get(db, 'SELECT * FROM membership WHERE id = ?', res.membership.id);
  assert.equal(tokenBalance(db, membership.id), 0);
  const payment = get(db, 'SELECT * FROM payment_intent WHERE id = ?', res.checkout.paymentId);
  assert.equal(payment.status, 'pending');
  assert.equal(payment.scenarioKey, BREAKTHROUGH_SCENARIO);
  assert.equal(payment.purpose, 'service'); // consumer activation is E2-owned
});

test('membership: verified payment activates once, vesting 1/3, refresh preserves', async () => {
  const db = makeDb();
  const service = billing();
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start', billingPeriod: 'month' }, actorHome, AT, transport(service, 'co-2'));
  await payCheckout(db, service, res.checkout, AT);
  const current = await consumerQuery(db, '/api/v2/consumer/memberships/current', actorHome, AT + HOUR);
  assert.equal(current.membership.status, 'active');
  assert.equal(current.membership.plan, 'start');
  assert.equal(current.membership.currentPeriod.feeKop, 2900);
  assert.equal(current.membership.currentPeriod.status, 'paid');
  // 1/3 token vested for start.
  const ent = await consumerQuery(db, '/api/v2/consumer/entitlements', actorHome, AT + HOUR);
  const startAccount = ent.tokenAccounts.find((a) => a.planKey === 'start');
  assert.equal(startAccount.milliTokens, 1000);
  assert.equal(startAccount.vestedThirds, 1);
  // Idempotent: second sync does not double-vest.
  await consumerMutation(db, `/api/v2/consumer/checkouts/${res.checkout.id}/sync`, {}, actorHome, AT + HOUR, transport(service, 'sync2'));
  const ent2 = await consumerQuery(db, '/api/v2/consumer/entitlements', actorHome, AT + 2 * HOUR);
  assert.equal(ent2.tokenAccounts.find((a) => a.planKey === 'start').milliTokens, 1000);
  // Duplicate live membership rejected.
  await rejectsCode(
    consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'family', billingPeriod: 'month' }, actorHome, AT + HOUR, transport(service, 'co-3')),
    'ALREADY_SUBSCRIBED',
  );
});

test('membership: redirect alone grants nothing — sync before simulate stays pending', async () => {
  const db = makeDb();
  const service = billing();
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start' }, actorHome, AT, transport(service, 'co-4'));
  // Simulate the "browser return" — call sync without payment verification.
  const synced = await consumerMutation(db, `/api/v2/consumer/checkouts/${res.checkout.id}/sync`, {}, actorHome, AT, transport(service, 'sync-x'));
  assert.equal(synced.checkout.status, 'pending');
  const current = await consumerQuery(db, '/api/v2/consumer/memberships/current', actorHome, AT);
  assert.equal(current.membership.status, 'pending_payment');
});

test('early activation: start plan co-pay 30 ₽ unlocks physical service in month 1', async () => {
  const db = makeDb();
  const service = billing();
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start' }, actorHome, AT, transport(service, 'co-5'));
  await payCheckout(db, service, res.checkout, AT);
  const membershipId = res.membership.id;
  // Without co-pay: EARLY_ACTIVATION_REQUIRED.
  await rejectsCode(
    consumerMutation(db, `/api/v2/consumer/memberships/${membershipId}/services/activate`, {}, actorHome, AT, transport(service, 'act-1')),
    'EARLY_ACTIVATION_REQUIRED',
  );
  // Co-pay checkout → simulate → activate.
  const early = await consumerMutation(db, `/api/v2/consumer/memberships/${membershipId}/early-activation`, {}, actorHome, AT, transport(service, 'early-1'));
  assert.equal(early.checkout.amountKop, 3000);
  await payCheckout(db, service, early.checkout, AT);
  const act = await consumerMutation(db, `/api/v2/consumer/memberships/${membershipId}/services/activate`, { checkoutId: early.checkout.id }, actorHome, AT, transport(service, 'act-2'));
  assert.equal(act.activated, true);
  assert.equal(act.mode, 'early');
  assert.equal(act.entitlement.kind, 'physical_service');
  // Vested balance was consumed by early activation.
  const membership = get(db, 'SELECT * FROM membership WHERE id = ?', membershipId);
  assert.equal(tokenBalance(db, membership.id), 3000); // early_copay grant
});

test('once package + c2c access: verified payment grants entitlements', async () => {
  const db = makeDb();
  const service = billing();
  const once = await consumerMutation(db, '/api/v2/consumer/packages/once', {}, actorHome, AT, transport(service, 'once-1'));
  assert.equal(once.checkout.amountKop, 7900);
  await payCheckout(db, service, once.checkout, AT);
  const c2c = await consumerMutation(db, '/api/v2/consumer/c2c/access', {}, actorHome, AT, transport(service, 'c2c-1'));
  assert.equal(c2c.checkout.amountKop, 9900);
  await payCheckout(db, service, c2c.checkout, AT);
  const ent = await consumerQuery(db, '/api/v2/consumer/entitlements', actorHome, AT);
  const kinds = ent.entitlements.map((e) => e.kind).sort();
  assert.deepEqual(kinds, ['c2c_access', 'forwarding', 'storage_extension']);
});

test('cancel: immediate cancel voids entitlements and requests pro-rata refund', async () => {
  const db = makeDb();
  const service = billing();
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'family', billingPeriod: 'month' }, actorHome, AT, transport(service, 'co-6'));
  await payCheckout(db, service, res.checkout, AT);
  const cancel = await consumerMutation(db, `/api/v2/consumer/memberships/${res.membership.id}/cancel`, {}, actorHome, AT + HOUR, transport(service, 'cancel-1'));
  assert.equal(cancel.membership.status, 'canceled');
  assert.equal(cancel.refund.amountKop > 0, true);
  const refund = get(db, 'SELECT * FROM payment_refund WHERE paymentId = ?', res.checkout.paymentId);
  assert.ok(refund, 'refund row must exist');
  // Entitlements voided.
  const ent = await consumerQuery(db, '/api/v2/consumer/entitlements', actorHome, AT + 2 * HOUR);
  assert.ok(ent.entitlements.every((e) => e.status === 'void' || e.status === 'used' || e.status === 'expired'));
});

test('family: invite → consent → COD mission cooling hold → complete; revoke supersedes', async () => {
  const db = makeDb();
  const service = billing();
  // Family membership for beacon/care rights.
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'family', billingPeriod: 'month' }, actorHome, AT, transport(service, 'fam-1'));
  await payCheckout(db, service, res.checkout, AT);
  // Invite member.
  const inv = await consumerMutation(db, '/api/v2/consumer/family/invitations', { displayLabel: 'Мама', memberKind: 'external', beaconThresholdKop: 50000 }, actorHome, AT, transport(service, 'inv-1'));
  assert.equal(inv.member.status, 'pending');
  assert.ok(inv.inviteToken);
  // Accept with missions + beacon consents.
  const accepted = await consumerMutation(db, '/api/v2/consumer/family/invitations/accept', {
    token: inv.inviteToken,
    consents: [
      { purpose: 'missions', granted: true },
      { purpose: 'beacon', granted: true },
      { purpose: 'tracking_visibility', granted: false },
    ],
  }, actorTwo, AT, transport(service, 'acc-1'));
  assert.equal(accepted.member.status, 'active');
  const memberId = accepted.member.id;
  // COD mission above threshold → cooling hold.
  const mission = await consumerMutation(db, '/api/v2/consumer/family/missions', {
    memberId, kind: 'errand', label: 'Забрать заказ', cod: true, amountKop: 80000,
  }, actorHome, AT, transport(service, 'mis-1'));
  assert.equal(mission.mission.status, 'cooling_hold');
  assert.ok(mission.mission.holdUntil);
  // Accept during hold rejected.
  await rejectsCode(
    consumerMutation(db, `/api/v2/consumer/family/missions/${mission.mission.id}/respond`, { action: 'accept' }, actorHome, AT + HOUR, transport(service, 'mis-2')),
    'COOLING_HOLD',
  );
  // After hold: accept → start → complete.
  const after = AT + 3 * HOUR;
  const a1 = await consumerMutation(db, `/api/v2/consumer/family/missions/${mission.mission.id}/respond`, { action: 'accept' }, actorHome, after, transport(service, 'mis-3'));
  assert.equal(a1.mission.status, 'accepted');
  const a2 = await consumerMutation(db, `/api/v2/consumer/family/missions/${mission.mission.id}/respond`, { action: 'start' }, actorHome, after, transport(service, 'mis-4'));
  assert.equal(a2.mission.status, 'in_progress');
  const a3 = await consumerMutation(db, `/api/v2/consumer/family/missions/${mission.mission.id}/respond`, { action: 'complete', result: { ok: true } }, actorHome, after, transport(service, 'mis-5'));
  assert.equal(a3.mission.status, 'completed');
  // Consent revocation: prospective — new consent row supersedes.
  const revoked = await consumerMutation(db, `/api/v2/consumer/family/members/${memberId}/consent`, { purpose: 'missions', granted: false }, actorHome, after, transport(service, 'con-1'));
  const missionsConsent = revoked.member.consents.filter((c) => c.purpose === 'missions');
  assert.equal(missionsConsent[0].granted, false);
  assert.ok(missionsConsent[1].supersededAt !== null);
  // New mission without consent → CONSENT_REQUIRED.
  await rejectsCode(
    consumerMutation(db, '/api/v2/consumer/family/missions', { memberId, kind: 'errand', label: 'x', cod: false }, actorHome, after, transport(service, 'mis-6')),
    'CONSENT_REQUIRED',
  );
});

test('postcards: proof must be approved before reservation; cancel releases entitlement', async () => {
  const db = makeDb();
  const service = billing();
  // Start membership, vest 3 months worth is not possible — use once? Postcard needs physical_service.
  // Buy start + early activation to get a physical_service entitlement.
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start' }, actorHome, AT, transport(service, 'pc-1'));
  await payCheckout(db, service, res.checkout, AT);
  const early = await consumerMutation(db, `/api/v2/consumer/memberships/${res.membership.id}/early-activation`, {}, actorHome, AT, transport(service, 'pc-early'));
  await payCheckout(db, service, early.checkout, AT);
  // Activation without the co-pay checkout id → EARLY_ACTIVATION_REQUIRED.
  await rejectsCode(
    consumerMutation(db, `/api/v2/consumer/memberships/${res.membership.id}/services/activate`, {}, actorHome, AT, transport(service, 'pc-act')),
    'EARLY_ACTIVATION_REQUIRED',
  );
  const act2 = await consumerMutation(db, `/api/v2/consumer/memberships/${res.membership.id}/services/activate`, { checkoutId: early.checkout.id }, actorHome, AT, transport(service, 'pc-act2'));
  assert.equal(act2.mode, 'early');
  const entitlementId = act2.entitlement.id;
  // Create postcard draft.
  const card = await consumerMutation(db, '/api/v2/consumer/postcards', { recipientLabel: 'Маме', text: 'С днём рождения!' }, actorHome, AT, transport(service, 'pc-2'));
  assert.equal(card.postcard.status, 'draft');
  const orderId = card.postcard.id;
  // Reserve before proof approval → PROOF_REQUIRED.
  await rejectsCode(
    consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/reserve`, { entitlementId }, actorHome, AT, transport(service, 'pc-3')),
    'PROOF_REQUIRED',
  );
  // Proof → reject → draft again.
  const proof = await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/proof`, {}, actorHome, AT, transport(service, 'pc-4'));
  assert.equal(proof.postcard.status, 'proof_pending');
  const proofId = proof.postcard.proofs[0].id;
  const rej = await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/decision`, { proofId, decision: 'rejected' }, actorHome, AT, transport(service, 'pc-5'));
  assert.equal(rej.postcard.status, 'draft');
  // Proof → approve → reserve → print → mail.
  const proof2 = await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/proof`, {}, actorHome, AT, transport(service, 'pc-6'));
  const proofId2 = proof2.postcard.proofs[1].id;
  const appr = await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/decision`, { proofId: proofId2, decision: 'approved' }, actorHome, AT, transport(service, 'pc-7'));
  assert.equal(appr.postcard.status, 'approved');
  const res2 = await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/reserve`, { entitlementId }, actorHome, AT, transport(service, 'pc-8'));
  assert.equal(res2.postcard.status, 'reserved');
  const printed = await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/print`, {}, actorHome, AT, transport(service, 'pc-9'));
  assert.equal(printed.postcard.status, 'printed');
  const mailed = await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/mail`, {}, actorHome, AT, transport(service, 'pc-10'));
  assert.equal(mailed.postcard.status, 'mailed');
  // Entitlement consumed.
  const entRow = get(db, 'SELECT * FROM service_entitlement WHERE id = ?', entitlementId);
  assert.equal(entRow.status, 'used');
});

test('postcards: cancel before print releases the reserved entitlement', async () => {
  const db = makeDb();
  const service = billing();
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start' }, actorHome, AT, transport(service, 'px-1'));
  await payCheckout(db, service, res.checkout, AT);
  // Manually grant a physical_service entitlement for this test.
  const { grantEntitlement } = await import('../src/consumer/entitlements.js');
  const ent = grantEntitlement(db, { householdId: 'hh-demo', kind: 'physical_service', units: 1, clockAt: AT });
  const card = await consumerMutation(db, '/api/v2/consumer/postcards', { recipientLabel: 'Тест', text: 'Текст' }, actorHome, AT, transport(service, 'px-2'));
  const orderId = card.postcard.id;
  await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/proof`, {}, actorHome, AT, transport(service, 'px-3'));
  const p = (await consumerQuery(db, `/api/v2/consumer/postcards/${orderId}`, actorHome, AT)).postcard;
  await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/decision`, { proofId: p.proofs[0].id, decision: 'approved' }, actorHome, AT, transport(service, 'px-4'));
  await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/reserve`, { entitlementId: ent.id }, actorHome, AT, transport(service, 'px-5'));
  const canceled = await consumerMutation(db, `/api/v2/consumer/postcards/${orderId}/cancel`, { reason: 'передумал' }, actorHome, AT, transport(service, 'px-6'));
  assert.equal(canceled.postcard.status, 'canceled');
  const entRow = get(db, 'SELECT * FROM service_entitlement WHERE id = ?', ent.id);
  assert.equal(entRow.status, 'available');
});

test('c2c: full protected session — invite, declare 107/119, weigh ±5%, agree, close', async () => {
  const db = makeDb();
  const service = billing();
  // C2C access entitlement for seller.
  const c2c = await consumerMutation(db, '/api/v2/consumer/c2c/access', {}, actorHome, AT, transport(service, 'cx-1'));
  await payCheckout(db, service, c2c.checkout, AT);
  // Create + invite.
  const sess = await consumerMutation(db, '/api/v2/consumer/c2c/sessions', { item: { title: 'Лампа', priceKop: 150000 } }, actorHome, AT, transport(service, 'cx-2'));
  assert.equal(sess.session.status, 'draft');
  const invited = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${sess.session.id}/invite`, {}, actorHome, AT, transport(service, 'cx-3'));
  assert.equal(invited.session.status, 'invited');
  assert.ok(invited.inviteToken);
  // Buyer accepts.
  const accepted = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${sess.session.id}/accept`, { token: invited.inviteToken }, actorTwo, AT, transport(service, 'cx-4'));
  assert.equal(accepted.session.status, 'accepted');
  assert.equal(accepted.session.role, 'buyer');
  // Item update still allowed pre-declaration.
  const item = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${sess.session.id}/item`, { item: { title: 'Лампа IKEA', priceKop: 150000, condition: 'used' } }, actorTwo, AT, transport(service, 'cx-5'));
  assert.equal(item.session.draftVersion, 2);
  // Declarations: seller form 107, buyer form 119.
  const d1 = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${sess.session.id}/declare`, { form: '107', fields: { item: 'Лампа', valueKop: 150000 } }, actorHome, AT, transport(service, 'cx-6'));
  assert.equal(d1.session.status, 'declared');
  const d2 = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${sess.session.id}/declare`, { form: '119', fields: { acknowledged: true } }, actorTwo, AT, transport(service, 'cx-7'));
  // Weigh within tolerance.
  const w = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${sess.session.id}/weigh`, { controlWeightGrams: 1050, declaredWeightGrams: 1000 }, actorTwo, AT, transport(service, 'cx-8'));
  assert.equal(w.session.weight.withinTolerance, true); // 5% boundary
  // Agreements from both sides: first signature keeps 'weighed', second → 'agreed'.
  const g1 = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${sess.session.id}/agreement`, { termsAccepted: true }, actorHome, AT, transport(service, 'cx-9'));
  assert.equal(g1.session.status, 'weighed');
  const g2 = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${sess.session.id}/agreement`, { termsAccepted: true }, actorTwo, AT, transport(service, 'cx-10'));
  assert.equal(g2.session.status, 'agreed');
  // Close.
  const closed = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${sess.session.id}/close`, {}, actorHome, AT, transport(service, 'cx-11'));
  assert.equal(closed.session.status, 'closed');
  // Audit trail exists.
  const events = all(db, 'SELECT type FROM c2c_event WHERE sessionId = ? ORDER BY createdAt', sess.session.id).map((e) => e.type);
  for (const t of ['created', 'invited', 'accepted', 'declared', 'weighed', 'agreement_accepted', 'close']) {
    assert.ok(events.includes(t), `missing audit event ${t}`);
  }
});

test('c2c: weight beyond ±5% blocks agreement; missing declaration blocks agreement', async () => {
  const db = makeDb();
  const service = billing();
  const { grantEntitlement } = await import('../src/consumer/entitlements.js');
  grantEntitlement(db, { householdId: 'hh-demo', kind: 'c2c_access', units: 1, clockAt: AT });
  const sess = await consumerMutation(db, '/api/v2/consumer/c2c/sessions', { item: {} }, actorHome, AT, transport(service, 'cw-1'));
  const id = sess.session.id;
  const invRes = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${id}/invite`, {}, actorHome, AT, transport(service, 'cw-2'));
  assert.equal(invRes.session.status, 'invited');
  await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${id}/accept`, { token: invRes.inviteToken }, actorTwo, AT, transport(service, 'cw-3'));
  await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${id}/declare`, { form: '107', fields: {} }, actorHome, AT, transport(service, 'cw-4'));
  await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${id}/declare`, { form: '119', fields: {} }, actorTwo, AT, transport(service, 'cw-5'));
  // Weight 10% off → withinTolerance false → agreement blocked.
  const w = await consumerMutation(db, `/api/v2/consumer/c2c/sessions/${id}/weigh`, { controlWeightGrams: 1100, declaredWeightGrams: 1000 }, actorHome, AT, transport(service, 'cw-6'));
  assert.equal(w.session.weight.withinTolerance, false);
  await assert.rejects(
    consumerMutation(db, `/api/v2/consumer/c2c/sessions/${id}/agreement`, { termsAccepted: true }, actorHome, AT, transport(service, 'cw-7')),
    /Agreement is blocked/,
  );
});

test('radar: aggregates storage alerts, missions, postcards, membership', async () => {
  const db = makeDb();
  const service = billing();
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start' }, actorHome, AT, transport(service, 'r-1'));
  await payCheckout(db, service, res.checkout, AT);
  const radar = await consumerQuery(db, '/api/v2/consumer/radar', actorHome, AT);
  assert.ok(Array.isArray(radar.alerts));
  assert.ok(Array.isArray(radar.items));
  assert.ok(radar.items.some((i) => i.kind === 'membership_period'));
  // Seeded parcels produce storage items.
  assert.ok(radar.items.some((i) => i.kind === 'parcel_storage'));
});

test('authz: firm actor and anonymous rejected; cross-household objects hidden', async () => {
  const db = makeDb();
  const service = billing();
  await assert.rejects(
    consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start' }, actorFirm, AT, transport(service, 'a-1')),
    /FORBIDDEN|household/i,
  );
  await assert.rejects(
    consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start' }, null, AT, transport(service, 'a-2')),
  );
  // actorTwo cannot see hh-demo membership.
  const res = await consumerMutation(db, '/api/v2/consumer/memberships/checkout', { planKey: 'start' }, actorHome, AT, transport(service, 'a-3'));
  await payCheckout(db, service, res.checkout, AT);
  await assert.rejects(
    consumerMutation(db, `/api/v2/consumer/memberships/${res.membership.id}/cancel`, {}, actorTwo, AT, transport(service, 'a-4')),
    /not found|NOT_FOUND/i,
  );
});

test('idempotency: repeated checkout call replays pending checkout, no duplicate payment', async () => {
  const db = makeDb();
  const service = billing();
  const first = await consumerMutation(db, '/api/v2/consumer/packages/once', {}, actorHome, AT, transport(service, 'idem-1'));
  const second = await consumerMutation(db, '/api/v2/consumer/packages/once', {}, actorHome, AT, transport(service, 'idem-2'));
  // Different transport keys still dedupe at domain level (one live once_package).
  assert.equal(second.checkout.id, first.checkout.id);
  const count = get(db, "SELECT COUNT(*) AS n FROM consumer_checkout WHERE householdId = 'hh-demo' AND purpose = 'once_package'").n;
  assert.equal(count, 1);
  const payments = get(db, "SELECT COUNT(*) AS n FROM payment_intent WHERE ownerId = 'hh-demo'").n;
  assert.equal(payments, 1);
});

test('path guards', () => {
  assert.equal(isConsumerMutationPath('/api/v2/consumer/memberships/checkout'), true);
  assert.equal(isConsumerMutationPath('/api/v2/other'), false);
});

// E4 renewal hook contract home-renewal-hook-2026-12-01-e4-1: one verified
// membership_renewal payment opens exactly one adjudicated Home period.
function seedHomeSubscription(db, { id = 'sub-home-e2', nextDueAt = utcFromMoscow(2026, 12, 1) } = {}) {
  run(db, `INSERT INTO subscription(id, ownerId, ownerType, plan, version, status, originalAnniversaryDay, startAt, nextDueAt, cancelAt, pauseLength, pauseStartOrdinal, pauseOrdinals, recurringConsent, createdAt, updatedAt)
    VALUES (?, 'hh-demo', 'household', 'home', ?, 'active', 1, ?, ?, NULL, NULL, NULL, '[]', 1, ?, ?)`, [
    id, PRICE_VERSION, utcFromMoscow(2026, 11, 1), nextDueAt, utcFromMoscow(2026, 11, 1), utcFromMoscow(2026, 11, 1),
  ]);
  return id;
}

function renewalQuote(subscriptionId, periodKey, ownerId = 'hh-demo', quoteId = null) {
  return {
    id: quoteId ?? `renewal-quote:${subscriptionId}:${periodKey}`, amountKop: 2900, currency: 'RUB',
    scenarioKey: 'adjudicated-2026-11', ownerType: 'household', ownerId,
    description: 'Почта Премиум Дом — продление на 1 месяц',
    expiresAt: AT + 7 * 24 * HOUR, termsVersion: TERMS_VERSION, priceVersion: PRICE_VERSION,
  };
}

async function createRenewalIntent(service, db, { subscriptionId, periodKey, idemKey, quoteId = null }) {
  const result = await service.createCheckoutSession(db, {
    serverQuote: renewalQuote(subscriptionId, periodKey, 'hh-demo', quoteId),
    actorId: 'actor-home', returnUrl: 'http://test.local/back',
    idempotencyKey: idemKey, recurringConsent: true, purpose: 'membership_renewal',
    subscriptionId, invoiceId: null, activationKey: `renewal:${idemKey}`,
    metadata: { renewalPeriodKey: periodKey }, paymentMethodId: null,
  });
  return result.payment.paymentId;
}

test('renewal: verified membership_renewal opens exactly one Home period; stale replay rejected', async () => {
  const db = makeDb();
  const service = billing();
  const subId = seedHomeSubscription(db);
  const paymentId = await createRenewalIntent(service, db, { subscriptionId: subId, periodKey: '2', idemKey: 'ren-1' });
  await service.simulateOfflinePayment(db, paymentId, { outcome: 'succeeded' }, { at: AT });
  const sub = get(db, 'SELECT * FROM subscription WHERE id = ?', subId);
  assert.equal(sub.status, 'active');
  assert.equal(sub.nextDueAt, utcFromMoscow(2027, 1, 1)); // ordinal 2 spans Dec 1 → Jan 1
  const period = get(db, "SELECT * FROM period WHERE subscriptionId = ? AND ordinal = 2", subId);
  assert.ok(period, 'renewal period ordinal 2 must exist');
  assert.equal(period.feeKop, 2900);
  assert.equal(period.vintageStatus, 'open');
  const allowances = all(db, 'SELECT kind FROM allowance WHERE vintageId = ?', period.id);
  assert.equal(allowances.length, 4);
  const activation = get(db, 'SELECT * FROM payment_activation WHERE paymentId = ?', paymentId);
  assert.ok(activation, 'activation evidence recorded once');
  const evidence = JSON.parse(activation.resultJson);
  assert.equal(evidence.hookContractVersion, 'home-renewal-hook-2026-12-01-e4-1');
  assert.equal(evidence.domain.periodId, period.id);
  // A second verified charge for the already-renewed ordinal must not open another period.
  const staleId = await createRenewalIntent(service, db, { subscriptionId: subId, periodKey: '2', idemKey: 'ren-2', quoteId: 'renewal-quote:sub-home-e2:2-retry' });
  await rejectsCode(
    (async () => service.simulateOfflinePayment(db, staleId, { outcome: 'succeeded' }, { at: AT }))(),
    'RENEWAL_PERIOD_MISMATCH',
  );
  assert.equal(get(db, "SELECT COUNT(*) AS n FROM period WHERE subscriptionId = ? AND ordinal = 2", subId).n, 1);
});

test('renewal: canceled subscription and wrong period key grant no rights', async () => {
  const db = makeDb();
  const service = billing();
  const subId = seedHomeSubscription(db);
  run(db, 'UPDATE subscription SET cancelAt = ? WHERE id = ?', [AT, subId]);
  const paymentId = await createRenewalIntent(service, db, { subscriptionId: subId, periodKey: '2', idemKey: 'ren-3' });
  await rejectsCode(
    (async () => service.simulateOfflinePayment(db, paymentId, { outcome: 'succeeded' }, { at: AT }))(),
    'SUBSCRIPTION_CANCELED',
  );
  assert.equal(get(db, 'SELECT COUNT(*) AS n FROM period WHERE subscriptionId = ?', subId).n, 0);
});
