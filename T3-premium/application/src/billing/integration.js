import { get } from '../db.js';
import { badInput, exactFields, forbidden, notFound, requireBool, requireEnum, requireString, sha256, validateIdempotencyKey } from '../util.js';
import { createBillingService } from './service.js';
import { createBillingProvider } from './runtime.js';
import { serverQuoteFromStoredQuote, validateCheckoutClientInput } from './quote-adapter.js';
import { createConsumerEntitlementActivator } from '../consumer/memberships.js';

function namespacedPaymentKey(principal, idempotencyKey) {
  validateIdempotencyKey(idempotencyKey);
  return `pay-${sha256(`${principal}:${idempotencyKey}`).slice(0, 60)}`;
}

function actorOwner(actor) {
  if (!actor) throw forbidden('Оплата доступна только после входа в демонстрационную учётную запись');
  if (actor.householdId) return { ownerType: 'household', ownerId: actor.householdId };
  if (actor.firmId) return { ownerType: 'firm', ownerId: actor.firmId };
  throw forbidden('У актёра нет платёжного домохозяйства или фирмы');
}

export function createIntegratedBillingService(config, options = {}) {
  return createBillingService({
    provider: createBillingProvider(config, options),
    activationHandler: options.activationHandler ?? createConsumerEntitlementActivator()
  });
}

export async function createCheckoutSessionForActor(db, config, input, { actor, principal, idempotencyKey, clockAt, ...options }) {
  validateCheckoutClientInput(input);
  exactFields(input, ['quoteId', 'returnUrl', 'recurringConsent']);
  requireString(input.quoteId, 'quoteId', 1, 120);
  requireBool(input.recurringConsent, 'recurringConsent');
  const owner = actorOwner(actor);
  const serverQuote = serverQuoteFromStoredQuote(db, input.quoteId, { actorId: actor.id });
  if (serverQuote.ownerType !== owner.ownerType || serverQuote.ownerId !== owner.ownerId) throw notFound('Расчёт не найден или принадлежит другой сессии');
  const baseUrl = config.payment.appBaseUrl;
  const returnUrl = input.returnUrl ?? (baseUrl ? new URL('/billing/return', baseUrl).toString() : null);
  if (!returnUrl) throw badInput('returnUrl is required when APP_BASE_URL is not configured', { field: 'returnUrl', rule: 'required_or_app_base_url' });
  const service = createIntegratedBillingService(config, options);
  return service.createCheckoutSession(db, {
    serverQuote,
    actorId: actor.id,
    returnUrl,
    idempotencyKey: namespacedPaymentKey(principal, idempotencyKey),
    recurringConsent: input.recurringConsent,
    purpose: 'membership_initial',
    subscriptionId: null,
    invoiceId: null,
    activationKey: `membership:${serverQuote.id}`,
    metadata: { apiContract: 'api-contract-2026-12-01-e1-1' },
    paymentMethodId: null
  }, { at: clockAt });
}

export function assertPaymentVisible(db, paymentId, actor) {
  const row = get(db, 'SELECT ownerType, ownerId FROM payment_intent WHERE id = ?', paymentId);
  if (!row) throw notFound('Платёж не найден');
  const owner = actorOwner(actor);
  if (row.ownerType !== owner.ownerType || row.ownerId !== owner.ownerId) throw notFound('Платёж не найден');
  return row;
}

export async function reconcilePaymentForActor(db, config, paymentId, { actor, clockAt, ...options }) {
  assertPaymentVisible(db, paymentId, actor);
  return createIntegratedBillingService(config, options).reconcilePayment(db, paymentId, { at: clockAt });
}

export function simulatePaymentForActor(db, config, paymentId, input, { actor, clockAt, ...options }) {
  exactFields(input, ['outcome']);
  requireEnum(input.outcome, 'outcome', ['succeeded', 'failed', 'canceled']);
  assertPaymentVisible(db, paymentId, actor);
  return createIntegratedBillingService(config, options).simulateOfflinePayment(db, paymentId, input, { at: clockAt });
}

export async function refundPaymentForActor(db, config, paymentId, input, { actor, principal, idempotencyKey, clockAt, ...options }) {
  exactFields(input, ['amountKop', 'reason']);
  assertPaymentVisible(db, paymentId, actor);
  return createIntegratedBillingService(config, options).refundPayment(db, paymentId, {
    amountKop: input.amountKop,
    reason: input.reason ?? null,
    idempotencyKey: namespacedPaymentKey(principal, idempotencyKey)
  }, { at: clockAt });
}

export async function handleBillingWebhook(db, config, payload, { clockAt, ...options }) {
  return createIntegratedBillingService(config, { ...options, activationHandler: options.activationHandler ?? createConsumerEntitlementActivator() }).handleWebhook(db, payload, { at: clockAt });
}

export { createHomeRenewalCharge, renewalPeriodKey, RENEWAL_HOOK_CONTRACT_VERSION } from './renewal.js';
