// Consumer membership engine (KF-T3-03): versioned plans, quote-bound checkout
// through the E4 billing service, verified-payment activation, immediate
// cancellation (ст. 32 ЗоЗПП), and the shared adjudicated-2026-11 descriptor.
// A browser redirect or return URL never grants benefits: activation happens
// only after payment_intent.status === 'succeeded' with verifiedAt set by E4.

import { randomId, requireString, requireObject, exactFields, badInput, conflict, forbidden, notFound, iso, addMonthsClampedMoscow, DAY_MS } from '../util.js';
import { get, all, run, tx } from '../db.js';
import { BREAKTHROUGH_SCENARIO, ADJUDICATED_SCENARIO, planById, CONSUMER_CATALOG_VERSION, QUOTE_TTL_MS } from './catalog.js';
import { vestForPeriod, tokenBalance, grantEntitlement, voidEntitlements, activatePhysicalService, entitlementsView } from './entitlements.js';
import { createBillingService } from '../billing/service.js';
import { createBillingProvider } from '../billing/runtime.js';
import { createLegacyEntitlementActivator } from '../billing/quote-adapter.js';
import { activateConsumerHomeRenewal } from './renewal.js';

const LIVE_MEMBERSHIP = ['pending_payment', 'active', 'paused', 'cancel_scheduled'];
const SETTLED_CHECKOUT = ['succeeded', 'failed', 'canceled', 'refunded'];

// E4 activation hook: runs inside payment_intent verification (synchronously,
// inside E4's transaction). Consumer payments carry metadata.consumerCheckoutId;
// adjudicated Home renewal charges (purpose 'membership_renewal') go through the
// consumer-owned at-due hook in renewal.js; everything else delegates to the
// legacy adjudicated activator.
export function createConsumerEntitlementActivator() {
  const legacy = createLegacyEntitlementActivator();
  return ({ db, payment, now }) => {
    const checkoutId = payment.metadata?.consumerCheckoutId;
    if (checkoutId) {
      const checkout = get(db, 'SELECT * FROM consumer_checkout WHERE id = ?', checkoutId);
      if (checkout && checkout.paymentId === payment.id) {
        return activateVerifiedConsumerCheckout(db, checkout, payment, now);
      }
    }
    if (payment.purpose === 'membership_renewal') {
      return activateConsumerHomeRenewal({ db, payment, now });
    }
    return legacy({ db, payment, now });
  };
}

export function createConsumerBillingService(config) {
  return createBillingService({
    provider: createBillingProvider(config),
    activationHandler: createConsumerEntitlementActivator(),
  });
}

export function billingService(ctx) {
  if (ctx.billingService) return ctx.billingService;
  if (ctx.config) return createConsumerBillingService(ctx.config);
  const err = new Error('Payment runtime is not configured');
  err.status = 503; err.code = 'PAYMENT_CONFIGURATION'; throw err;
}

export function resolveHousehold(db, actor) {
  if (!actor?.householdId) throw forbidden('Consumer membership requires a household account');
  const household = get(db, 'SELECT * FROM household WHERE id = ?', actor.householdId);
  if (!household) throw forbidden('Consumer membership requires a household account');
  return household;
}

function membershipRow(db, householdId) {
  return get(db, 'SELECT * FROM membership WHERE householdId = ? ORDER BY createdAt DESC LIMIT 1', householdId);
}

function periodsFor(db, membershipId) {
  return all(db, 'SELECT * FROM membership_period WHERE membershipId = ? ORDER BY ordinal', membershipId);
}

export function membershipView(db, membership) {
  if (!membership) return null;
  const periods = periodsFor(db, membership.id);
  const plan = planById(membership.scenarioKey, membership.planKey);
  return {
    id: membership.id,
    householdId: membership.householdId,
    plan: membership.planKey,
    planName: plan?.name ?? membership.planKey,
    scenarioKey: membership.scenarioKey,
    status: membership.status,
    billingPeriod: membership.billingPeriod,
    cancelAt: membership.cancelAt ? iso(membership.cancelAt) : null,
    currentPeriod: periods.find((p) => p.status === 'paid') ?? periods[periods.length - 1] ?? null,
    periods,
    catalogVersion: membership.catalogVersion,
    createdAt: iso(membership.createdAt),
    updatedAt: iso(membership.updatedAt),
  };
}

export function checkoutView(row) {
  if (!row) return null;
  return {
    id: row.id, purpose: row.purpose, planKey: row.planKey, quoteId: row.quoteId,
    membershipId: row.membershipId, amountKop: row.amountKop, currency: row.currency,
    status: row.status, provider: row.provider, paymentId: row.paymentId,
    createdAt: iso(row.createdAt), settledAt: row.settledAt ? iso(row.settledAt) : null,
    payload: JSON.parse(row.payloadJson ?? '{}'),
  };
}

// ---------------------------------------------------------------- catalog

export function listPlans(scenarioKey) {
  const isBreakthrough = scenarioKey === BREAKTHROUGH_SCENARIO || scenarioKey === undefined;
  const isAdjudicated = scenarioKey === ADJUDICATED_SCENARIO;
  if (!isBreakthrough && !isAdjudicated) {
    const err = badInput('Unknown scenarioKey', { field: 'scenarioKey' });
    err.status = 404; err.code = 'NOT_FOUND'; throw err;
  }
  const catalog = isBreakthrough
    ? [
      { id: 'free', name: 'Базовый Почта ID', priceKop: 0, period: 'none', recurring: false, rights: [], detail: 'Обычный личный кабинет: отслеживание, ПЭП, электронные письма. Подписка не нужна.' },
      { id: 'once', name: 'По случаю', priceKop: 7900, period: 'one_time', recurring: false, rights: [{ kind: 'storage_extension', units: 30, unit: 'days' }, { kind: 'forwarding', units: 1, unit: 'batch' }], detail: 'Разовый пакет к отъезду или переезду: продление хранения и пакетная переадресация.' },
      { id: 'start', name: 'Премиум Старт', priceKop: 2900, period: 'month', recurring: true, billingPeriods: ['month'], rights: [{ kind: 'physical_service', vestingMilliPerPeriod: 1000 }], earlyActivationCopayKop: 3000, detail: '1/3 физической услуги за каждый оплаченный месяц. Досрочный выпуск в первом месяце — с доплатой 30 ₽. Отмена в любой день по ст. 32 ЗоЗПП.' },
      { id: 'family', name: 'Семья и Сделки C2C', priceKop: 14900, period: 'month', recurring: true, billingPeriods: ['month', 'year'], yearPriceKop: 149000, maxMembers: 4, rights: [{ kind: 'physical_service', vestingMilliPerPeriod: 3000 }, { kind: 'c2c_access', unitsPerPeriod: 1 }, { kind: 'care_visit', unitsPerPeriod: 1 }, { kind: 'beacon', unitsPerPeriod: 1 }], detail: 'Одна физическая услуга в месяц, цифровая опись для C2C-сделок, семейный круг заботы до 4 близких, анти-мошеннический маячок.' },
    ]
    : [
      { id: 'home', name: 'Премиум Дом', priceKop: 2900, period: 'month', engine: 'legacy', detail: 'Действующий согласованный тариф adjudicated-2026-11: 29 ₽/мес. Оформление через /api/checkout.' },
      { id: 'business', name: 'Премиум Бизнес', priceKop: 90000, period: 'month', additionalLocationKop: 45000, engine: 'legacy', detail: 'Действующий согласованный корпоративный тариф: 900 ₽ первый филиал + 450 ₽ каждый следующий.' },
    ];
  return {
    scenarioKey: isBreakthrough ? BREAKTHROUGH_SCENARIO : ADJUDICATED_SCENARIO,
    catalogVersion: CONSUMER_CATALOG_VERSION,
    plans: catalog.map((p) => ({ ...p, evidenceClass: isBreakthrough ? 'design' : 'verified' })),
    adjudicatedAlias: isAdjudicated ? adjudicatedDescriptor() : null,
  };
}

// Shared example contract: adjudicated Home 29 ₽/мес via legacy /api/checkout,
// frozen server quote, verified payment activates once, refresh preserves.
export function adjudicatedDescriptor() {
  return {
    scenarioKey: ADJUDICATED_SCENARIO,
    sharedExample: {
      plan: 'home',
      priceKop: 2900,
      period: 'month',
      checkoutEndpoint: '/api/checkout',
      note: 'Действующий согласованный продукт. Серверная котировка замораживается в /api/quotes/home + /api/checkout, активация — только после верифицированной оплаты E4; обновление страницы права сохраняет.',
    },
    businessExample: { plan: 'business', firstLocationKop: 90000, additionalLocationKop: 45000, checkoutEndpoint: '/api/checkout' },
    evidenceClass: 'verified',
  };
}

// ---------------------------------------------------------------- checkout core

function consumerIdemKey(purpose, transportKey) {
  // payment_intent.idempotencyKey must match /^[A-Za-z0-9_-]{1,80}$/ — no colons.
  return `consumer-${purpose}-${transportKey ?? randomId('idem')}`.slice(0, 80);
}

async function issuePayment(db, ctx, { checkoutId, quoteRow, amountKop, description, recurringConsent, membershipId = null, planKey = null, at }) {
  const service = billingService(ctx);
  const quoteExpiresAt = quoteRow ? quoteRow.expiresAt : at + QUOTE_TTL_MS;
  const serverQuote = {
    id: quoteRow ? quoteRow.id : checkoutId,
    amountKop,
    currency: 'RUB',
    scenarioKey: BREAKTHROUGH_SCENARIO,
    ownerType: 'household',
    ownerId: ctx.household.id,
    description,
    expiresAt: quoteExpiresAt,
    termsVersion: CONSUMER_CATALOG_VERSION,
    priceVersion: CONSUMER_CATALOG_VERSION,
  };
  const base = ctx.returnBaseUrl ?? ctx.config?.payment?.appBaseUrl ?? 'http://127.0.0.1:7303';
  const result = await service.createCheckoutSession(db, {
    serverQuote,
    actorId: ctx.actor.id,
    returnUrl: `${base}/account?consumer_return=1`,
    idempotencyKey: consumerIdemKey('pay', checkoutId),
    recurringConsent,
    purpose: 'service', // E4 activation handler only auto-activates legacy membership_initial; consumer activation is E2-owned and verified-status driven.
    subscriptionId: null,
    invoiceId: null,
    activationKey: `consumer-checkout:${checkoutId}`,
    metadata: { consumerCheckoutId: checkoutId, consumerPurpose: checkoutView(get(db, 'SELECT * FROM consumer_checkout WHERE id = ?', checkoutId))?.purpose ?? null, planKey, membershipId },
    paymentMethodId: null,
  }, { at });
  return result;
}

async function createCheckoutRow(db, ctx, { purpose, planKey = null, quoteId = null, membershipId = null, amountKop, description, recurringConsent = false, at, transportIdemKey }) {
  const existing = get(db, `SELECT * FROM consumer_checkout WHERE householdId = ? AND purpose = ? AND planKey IS ? AND membershipId IS ? AND status IN ('created','pending') ORDER BY createdAt DESC LIMIT 1`,
    ctx.household.id, purpose, planKey, membershipId);
  if (existing) return existing;
  const id = randomId('cchk');
  run(db, `INSERT INTO consumer_checkout(id, quoteId, householdId, membershipId, purpose, planKey, amountKop, currency, paymentId, provider, status, idempotencyKey, payloadJson, createdAt, settledAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'RUB', NULL, NULL, 'created', ?, '{}', ?, NULL)`, [
    id, quoteId, ctx.household.id, membershipId, purpose, planKey, amountKop,
    consumerIdemKey(purpose, transportIdemKey), at,
  ]);
  const paymentResult = await issuePayment(db, ctx, { checkoutId: id, quoteRow: quoteId ? get(db, 'SELECT * FROM consumer_quote WHERE id = ?', quoteId) : null, amountKop, description, recurringConsent, membershipId, planKey, at });
  const payment = paymentResult.payment;
  run(db, 'UPDATE consumer_checkout SET paymentId = ?, provider = ?, status = ?, payloadJson = ? WHERE id = ?', [
    payment.paymentId, payment.provider, payment.status === 'authorized' ? 'pending' : payment.status,
    JSON.stringify({ confirmationUrl: payment.confirmationUrl ?? null, idempotentReplay: paymentResult.idempotentReplay === true, providerError: paymentResult.providerError ?? null }),
    id,
  ]);
  return get(db, 'SELECT * FROM consumer_checkout WHERE id = ?', id);
}

// Verified-payment gate. Reads payment_intent (E4-authoritative); for
// non-offline providers attempts reconcile. Activation is idempotent.
export async function syncCheckout(db, checkout, ctx, { at, allowReconcile = true } = {}) {
  if (!checkout?.paymentId) return checkout;
  if (SETTLED_CHECKOUT.includes(checkout.status)) return checkout;
  const service = billingService(ctx);
  let payment;
  try {
    payment = service.getPayment(db, checkout.paymentId);
  } catch {
    return checkout;
  }
  if (allowReconcile && payment.provider !== 'offline' && ['created', 'pending', 'authorized'].includes(payment.status)) {
    try {
      await service.reconcilePayment(db, checkout.paymentId, { at });
      payment = service.getPayment(db, checkout.paymentId);
    } catch { /* provider unreachable — keep pending */ }
  }
  const mapped = payment.status === 'authorized' ? 'pending' : payment.status;
  if (SETTLED_CHECKOUT.includes(mapped) || mapped === checkout.status) {
    if (mapped !== checkout.status) {
      run(db, 'UPDATE consumer_checkout SET status = ?, settledAt = ? WHERE id = ?', [
        mapped, mapped === 'succeeded' ? (payment.verifiedAt ? Date.parse(payment.verifiedAt) : at) : null, checkout.id]);
      checkout = get(db, 'SELECT * FROM consumer_checkout WHERE id = ?', checkout.id);
    }
    if (checkout.status === 'succeeded') activateForCheckout(db, checkout, at);
    return checkout;
  }
  run(db, 'UPDATE consumer_checkout SET status = ? WHERE id = ?', [mapped, checkout.id]);
  return get(db, 'SELECT * FROM consumer_checkout WHERE id = ?', checkout.id);
}

export async function syncPendingCheckouts(db, householdId, ctx, at) {
  const rows = all(db, "SELECT * FROM consumer_checkout WHERE householdId = ? AND status IN ('created','pending') ORDER BY createdAt", householdId);
  for (const row of rows) {
    try { await syncCheckout(db, row, ctx, { at }); } catch { /* keep pending */ }
  }
}

// Synchronous domain activation invoked by the E4 activation handler inside
// the payment verification transaction. Idempotent via consumer_checkout.status.
function activateVerifiedConsumerCheckout(db, checkout, payment, now) {
  if (checkout.status === 'succeeded') {
    return { activated: true, domain: 'consumer', replayed: true, consumerCheckoutId: checkout.id };
  }
  const settledAt = payment.verifiedAt ? Date.parse(payment.verifiedAt) : now;
  run(db, "UPDATE consumer_checkout SET status = 'succeeded', settledAt = ? WHERE id = ?", [settledAt, checkout.id]);
  const fresh = get(db, 'SELECT * FROM consumer_checkout WHERE id = ?', checkout.id);
  activateForCheckout(db, fresh, now);
  return { activated: true, domain: 'consumer', consumerCheckoutId: checkout.id, purpose: fresh.purpose };
}

function activateForCheckout(db, checkout, at) {
  if (checkout.purpose === 'membership') {
    activateMembership(db, checkout, at);
  } else if (checkout.purpose === 'once_package') {
    grantEntitlement(db, { householdId: checkout.householdId, checkoutId: checkout.id, kind: 'storage_extension', units: 30, unit: 'days', expiresAt: at + 30 * DAY_MS, clockAt: at });
    grantEntitlement(db, { householdId: checkout.householdId, checkoutId: checkout.id, kind: 'forwarding', units: 1, unit: 'batch', expiresAt: null, clockAt: at });
  } else if (checkout.purpose === 'c2c_access') {
    grantEntitlement(db, { householdId: checkout.householdId, checkoutId: checkout.id, kind: 'c2c_access', units: 1, unit: 'session', expiresAt: null, clockAt: at });
  }
  // early_activation grants lazily via activatePhysicalService.
}

function activateMembership(db, checkout, at) {
  const membership = get(db, 'SELECT * FROM membership WHERE id = ?', checkout.membershipId);
  if (!membership) return;
  if (membership.status === 'active') return; // idempotent replay
  const periodEnd = addMonthsClampedMoscow(at, membership.billingPeriod === 'year' ? 12 : 1);
  run(db, `UPDATE membership SET status = 'active', startAt = ?, currentPeriodStart = ?, nextDueAt = ?, updatedAt = ? WHERE id = ?`,
    [at, at, periodEnd, at, membership.id]);
  const ordinal = (get(db, 'SELECT COALESCE(MAX(ordinal),0)+1 AS n FROM membership_period WHERE membershipId = ?', membership.id).n);
  const periodId = randomId('mper');
  run(db, `INSERT INTO membership_period(id, membershipId, ordinal, startAt, endAt, feeKop, paidAt, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'paid')`,
    [periodId, membership.id, ordinal, at, periodEnd, checkout.amountKop, at]);
  vestForPeriod(db, get(db, 'SELECT * FROM membership_period WHERE id = ?', periodId), at);
  if (membership.planKey === 'family') {
    grantEntitlement(db, { householdId: membership.householdId, membershipId: membership.id, kind: 'care_visit', units: 1, unit: 'visit', expiresAt: periodEnd, clockAt: at });
    grantEntitlement(db, { householdId: membership.householdId, membershipId: membership.id, kind: 'beacon', units: 1, unit: 'monitoring', expiresAt: periodEnd, clockAt: at });
  }
}

function ensurePendingMembership(db, ctx, { planKey, billingPeriod, at }) {
  let membership = membershipRow(db, ctx.household.id);
  if (membership && LIVE_MEMBERSHIP.includes(membership.status)) {
    if (membership.status === 'pending_payment') {
      run(db, 'UPDATE membership SET planKey = ?, billingPeriod = ?, updatedAt = ? WHERE id = ?', [planKey, billingPeriod, at, membership.id]);
      return get(db, 'SELECT * FROM membership WHERE id = ?', membership.id);
    }
    const err = conflict('ALREADY_SUBSCRIBED', 'An active membership already exists for this household', { membershipId: membership.id, status: membership.status });
    err.status = 409; throw err;
  }
  const id = randomId('mem');
  run(db, `INSERT INTO membership(id, householdId, planKey, billingPeriod, scenarioKey, catalogVersion, status, startAt, currentPeriodStart, nextDueAt, cancelAt, pauseUntil, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, 'pending_payment', ?, NULL, NULL, NULL, NULL, ?, ?)`, [
    id, ctx.household.id, planKey, billingPeriod, BREAKTHROUGH_SCENARIO, CONSUMER_CATALOG_VERSION, at, at, at,
  ]);
  return get(db, 'SELECT * FROM membership WHERE id = ?', id);
}

// ---------------------------------------------------------------- routes

// POST /api/v2/consumer/memberships/checkout
export async function createMembershipCheckout(db, ctx, body, at) {
  requireObject(body);
  exactFields(body, ['scenarioKey', 'planKey', 'quoteId', 'billingPeriod']);
  const scenarioKey = body.scenarioKey ?? BREAKTHROUGH_SCENARIO;
  if (scenarioKey === ADJUDICATED_SCENARIO) {
    throw conflict('USE_LEGACY_CHECKOUT', 'Adjudicated tariffs are purchased via /api/checkout', { descriptor: adjudicatedDescriptor() });
  }
  if (scenarioKey !== BREAKTHROUGH_SCENARIO) throw badInput('Unknown scenarioKey', { field: 'scenarioKey' });
  const planKey = requireString(body.planKey, 'planKey', 1, 40);
  const plan = planById(BREAKTHROUGH_SCENARIO, planKey);
  if (!plan || !plan.recurring) throw badInput('Plan does not support subscription checkout', { field: 'planKey' });
  const billingPeriod = body.billingPeriod ?? 'month';
  if (plan.billingPeriods && !plan.billingPeriods.includes(billingPeriod)) {
    throw badInput('billingPeriod not supported for plan', { field: 'billingPeriod', allowed: plan.billingPeriods });
  }
  let quoteRow = null;
  if (body.quoteId !== undefined && body.quoteId !== null) {
    quoteRow = get(db, 'SELECT * FROM consumer_quote WHERE id = ?', requireString(body.quoteId, 'quoteId', 1, 120));
    if (!quoteRow || quoteRow.ownerKey !== ctx.ownerKey) throw notFound('Quote not found');
    if (quoteRow.expiresAt <= at) throw conflict('QUOTE_EXPIRED', 'Membership quote expired');
    if (quoteRow.consumedAt !== null) throw conflict('QUOTE_CONSUMED', 'Membership quote already consumed');
    if (quoteRow.recommendedPlan && quoteRow.recommendedPlan !== planKey) {
      throw badInput('planKey differs from the quote recommendation', { field: 'planKey', recommendedPlan: quoteRow.recommendedPlan });
    }
  }
  const amountKop = billingPeriod === 'year' ? (plan.yearPriceKop ?? plan.priceKop * 12) : plan.priceKop;
  const membership = ensurePendingMembership(db, ctx, { planKey, billingPeriod, at });
  const checkout = await createCheckoutRow(db, ctx, {
    purpose: 'membership', planKey, quoteId: quoteRow?.id ?? null, membershipId: membership.id,
    amountKop, description: `Подписка «${plan.name}» (${billingPeriod === 'year' ? 'год' : 'месяц'}) — сценарий ${BREAKTHROUGH_SCENARIO}`,
    recurringConsent: true, at, transportIdemKey: ctx.idemKey,
  });
  if (quoteRow) run(db, 'UPDATE consumer_quote SET consumedAt = ? WHERE id = ?', [at, quoteRow.id]);
  return { checkout: checkoutView(checkout), membership: membershipView(db, membershipRow(db, ctx.household.id)) };
}

// POST /api/v2/consumer/packages/once — one-time 79 ₽ package.
export async function createOncePackageCheckout(db, ctx, body, at) {
  requireObject(body ?? {});
  exactFields(body ?? {}, []);
  const checkout = await createCheckoutRow(db, ctx, {
    purpose: 'once_package', planKey: 'once', amountKop: 7900,
    description: 'Пакет «По случаю»: продление хранения 30 дней + пакетная переадресация',
    recurringConsent: false, at, transportIdemKey: ctx.idemKey,
  });
  return { checkout: checkoutView(checkout) };
}

// POST /api/v2/consumer/memberships/:id/early-activation — 30 ₽ co-pay checkout.
export async function createEarlyActivationCheckout(db, ctx, membershipId, body, at) {
  requireObject(body ?? {});
  exactFields(body ?? {}, []);
  const membership = get(db, 'SELECT * FROM membership WHERE id = ? AND householdId = ?', membershipId, ctx.household.id);
  if (!membership) throw notFound('Membership not found');
  if (membership.planKey !== 'start') throw conflict('NOT_ALLOWED', 'Досрочная активация доступна только на тарифе «Старт»');
  if (tokenBalance(db, membership.id) >= 3000) {
    throw conflict('NOT_ALLOWED', 'Vested tokens already cover a physical service', { vestedMilli: tokenBalance(db, membership.id) });
  }
  const existing = get(db, "SELECT * FROM consumer_checkout WHERE membershipId = ? AND purpose = 'early_activation' AND status IN ('created','pending') ORDER BY createdAt DESC LIMIT 1", membership.id);
  if (existing) return { checkout: checkoutView(existing), replayed: true };
  const checkout = await createCheckoutRow(db, ctx, {
    purpose: 'early_activation', planKey: 'start', membershipId: membership.id, amountKop: 3000,
    description: 'Досрочная активация физической услуги (+30 ₽)',
    recurringConsent: false, at, transportIdemKey: ctx.idemKey,
  });
  return { checkout: checkoutView(checkout) };
}

// POST /api/v2/consumer/c2c/access — standalone C2C protected-session purchase (99 ₽).
export async function createC2cAccessCheckout(db, ctx, body, at) {
  requireObject(body ?? {});
  exactFields(body ?? {}, []);
  const checkout = await createCheckoutRow(db, ctx, {
    purpose: 'c2c_access', planKey: null, amountKop: 9900,
    description: 'C2C-защищённая сессия: опись ф. 107, контрольный вес ±5%, версионированное соглашение',
    recurringConsent: false, at, transportIdemKey: ctx.idemKey,
  });
  return { checkout: checkoutView(checkout) };
}

// POST /api/v2/consumer/checkouts/:id/sync — reconcile consumer checkout with E4 payment state.
export async function syncConsumerCheckout(db, ctx, checkoutId, at) {
  const checkout = get(db, 'SELECT * FROM consumer_checkout WHERE id = ? AND householdId = ?', checkoutId, ctx.household.id);
  if (!checkout) throw notFound('Checkout not found');
  const synced = await syncCheckout(db, checkout, ctx, { at });
  return { checkout: checkoutView(synced) };
}

// GET /api/v2/consumer/memberships/current — refresh-safe DB state + lazy sync.
export async function getCurrentMembership(db, ctx, at) {
  await syncPendingCheckouts(db, ctx.household.id, ctx, at);
  const membership = membershipRow(db, ctx.household.id);
  const checkouts = all(db, 'SELECT * FROM consumer_checkout WHERE householdId = ? ORDER BY createdAt DESC LIMIT 10', ctx.household.id);
  return {
    membership: membershipView(db, membership),
    pendingCheckouts: checkouts.filter((c) => !SETTLED_CHECKOUT.includes(c.status)).map(checkoutView),
    recentCheckouts: checkouts.slice(0, 5).map(checkoutView),
    catalogVersion: CONSUMER_CATALOG_VERSION,
  };
}

// POST /api/v2/consumer/memberships/:id/cancel — immediate cancel, ст. 32 ЗоЗПП.
export async function cancelMembership(db, ctx, membershipId, at) {
  const membership = get(db, 'SELECT * FROM membership WHERE id = ? AND householdId = ?', membershipId, ctx.household.id);
  if (!membership) throw notFound('Membership not found');
  if (['canceled', 'withdrawn', 'expired'].includes(membership.status)) {
    return { membership: membershipView(db, membership), alreadyCanceled: true };
  }
  if (membership.scenarioKey !== BREAKTHROUGH_SCENARIO) {
    throw conflict('NOT_ALLOWED', 'Only breakthrough-scenario memberships cancel through this endpoint');
  }
  // Pro-rata refund of the unused part via E4 refundPayment (verified payments only).
  let refund = null;
  const paidCheckout = get(db, "SELECT * FROM consumer_checkout WHERE membershipId = ? AND purpose = 'membership' AND status = 'succeeded' ORDER BY settledAt DESC LIMIT 1", membership.id);
  const period = get(db, "SELECT * FROM membership_period WHERE membershipId = ? AND status = 'paid' ORDER BY ordinal DESC LIMIT 1", membership.id);
  if (paidCheckout?.paymentId) {
    try {
      const service = billingService(ctx);
      const payment = service.getPayment(db, paidCheckout.paymentId);
      if (payment.status === 'succeeded' && payment.refundedAmountKop < payment.amountKop && period) {
        const totalMs = Math.max(1, period.endAt - period.startAt);
        const unusedMs = Math.max(0, period.endAt - at);
        const unusedKop = Math.floor((payment.amountKop - payment.refundedAmountKop) * unusedMs / totalMs);
        if (unusedKop > 0) {
          const refundResult = await service.refundPayment(db, paidCheckout.paymentId, {
            amountKop: unusedKop, reason: 'consumer_cancel_art32', idempotencyKey: `consumer-refund-${paidCheckout.id}-${membership.id}`.slice(0, 80),
          }, { at });
          refund = { amountKop: unusedKop, refundId: refundResult?.refund?.id ?? null, status: refundResult?.refund?.status ?? 'pending' };
        }
      }
    } catch (error) {
      refund = { error: error?.code ?? 'REFUND_FAILED', message: error?.message ?? 'Refund could not be initiated' };
    }
  }
  return await tx(db, async () => {
    run(db, "UPDATE membership SET status = 'canceled', cancelAt = ?, updatedAt = ? WHERE id = ?", [at, at, membership.id]);
    run(db, "UPDATE membership_period SET status = 'void' WHERE membershipId = ? AND status = 'paid'", [membership.id]);
    voidEntitlements(db, { membershipId: membership.id, clockAt: at });
    return { membership: membershipView(db, get(db, 'SELECT * FROM membership WHERE id = ?', membership.id)), refund, canceledAt: iso(at) };
  });
}

// POST /api/v2/consumer/memberships/:id/services/activate — vested token → entitlement,
// or early co-pay → entitlement once the checkout is E4-verified.
export async function activateService(db, ctx, membershipId, body, at) {
  requireObject(body ?? {});
  exactFields(body ?? {}, ['checkoutId', 'reservedByType', 'reservedById']);
  const membership = get(db, 'SELECT * FROM membership WHERE id = ? AND householdId = ?', membershipId, ctx.household.id);
  if (!membership) throw notFound('Membership not found');
  let checkoutId = body.checkoutId ?? null;
  if (checkoutId) {
    const checkout = get(db, 'SELECT * FROM consumer_checkout WHERE id = ? AND householdId = ?', checkoutId, ctx.household.id);
    if (!checkout) throw notFound('Checkout not found');
    const synced = await syncCheckout(db, checkout, ctx, { at });
    if (synced.status !== 'succeeded') {
      return { activated: false, checkout: checkoutView(synced), reason: 'payment_not_verified' };
    }
  }
  const result = activatePhysicalService(db, {
    householdId: ctx.household.id, membershipId, checkoutId,
    reservedByType: body.reservedByType ?? null, reservedById: body.reservedById ?? null, clockAt: at,
  });
  return { activated: true, mode: result.mode, entitlement: result.entitlement };
}

// GET /api/v2/consumer/entitlements — token accounts + entitlement list.
export async function getEntitlements(db, ctx, at) {
  await syncPendingCheckouts(db, ctx.household.id, ctx, at);
  return { ...entitlementsView(db, ctx.household.id), catalogVersion: CONSUMER_CATALOG_VERSION };
}
