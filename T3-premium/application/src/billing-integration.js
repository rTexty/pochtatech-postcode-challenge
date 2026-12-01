import { get } from './db.js';
import { badInput, exactFields, notFound, problem, requireEnum, requireString } from './util.js';
import { createBillingProvider } from './billing/runtime.js';
import { createBillingService } from './billing/service.js';
import { serverQuoteFromStoredQuote, validateCheckoutClientInput } from './billing/quote-adapter.js';
import { createConsumerEntitlementActivator } from './consumer/memberships.js';
import { createHomeRenewalCharge } from './billing/renewal.js';

export function isBillingMutationPath(pathname) {
  return pathname === '/api/v2/billing/checkout-sessions' || pathname === '/api/v2/billing/renewals/home' || /^\/api\/v2\/billing\/payments\/[^/]+\/(reconcile|simulate|refund)$/.test(pathname);
}

export function isBillingReadPath(pathname) {
  return pathname === '/api/v2/billing/payments' || /^\/api\/v2\/billing\/payments\/[^/]+$/.test(pathname);
}

export function integratedBillingService(config) {
  try {
    const provider = createBillingProvider(config);
    return createBillingService({ provider, activationHandler: createConsumerEntitlementActivator() });
  } catch (error) {
    if (error?.code === 'PAYMENT_CONFIGURATION' || /credentials|configuration/i.test(error?.message ?? '')) {
      throw problem(503, 'PAYMENT_CONFIGURATION', error.message, {
        missingConfigurationKeys: error.missingConfigurationKeys ?? config?.payment?.missingPaymentKeys ?? [],
        productionEnabled: false,
        silentFallback: false
      });
    }
    throw error;
  }
}

export function scopedPaymentRow(db, paymentId, actor) {
  requireString(paymentId, 'paymentId', 1, 160);
  const row = get(db, 'SELECT * FROM payment_intent WHERE id = ?', paymentId);
  if (!row) throw notFound('Платёж не найден');
  const ownerId = actor?.householdId ?? actor?.firmId ?? null;
  if (!actor || row.ownerId !== ownerId) throw notFound('Платёж не найден');
  return row;
}

function returnUrlFor(input, config, requestBaseUrl) {
  if (input.returnUrl !== undefined) return requireString(input.returnUrl, 'returnUrl', 8, 1000);
  const base = config.payment.appBaseUrl ?? requestBaseUrl;
  return new URL('/billing/return', base).toString();
}

export async function executeBillingMutation(db, pathname, input, actor, clockAt, transportIdempotencyKey, config, requestBaseUrl) {
  const service = integratedBillingService(config);
  if (pathname === '/api/v2/billing/checkout-sessions') {
    validateCheckoutClientInput(input);
    exactFields(input, ['quoteId', 'scenarioKey', 'returnUrl', 'recurringConsent', 'purpose', 'subscriptionId', 'invoiceId', 'activationKey', 'metadata', 'paymentMethodId']);
    const quoteId = requireString(input.quoteId, 'quoteId', 1, 160);
    const scenarioKey = input.scenarioKey ?? 'adjudicated-2026-11';
    const serverQuote = serverQuoteFromStoredQuote(db, quoteId, { actorId: actor.id, scenarioKey });
    const ownerId = actor.householdId ?? actor.firmId;
    if (serverQuote.ownerId !== ownerId) throw notFound('Расчёт не найден или принадлежит другой сессии');
    const purpose = input.purpose ?? 'membership_initial';
    requireEnum(purpose, 'purpose', ['membership_initial', 'membership_renewal', 'service']);
    return service.createCheckoutSession(db, {
      serverQuote,
      actorId: actor.id,
      returnUrl: returnUrlFor(input, config, requestBaseUrl),
      idempotencyKey: transportIdempotencyKey,
      recurringConsent: input.recurringConsent === true,
      purpose,
      subscriptionId: input.subscriptionId ?? null,
      invoiceId: input.invoiceId ?? null,
      activationKey: input.activationKey ?? `membership:${quoteId}:${transportIdempotencyKey}`,
      metadata: input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata) ? input.metadata : {},
      paymentMethodId: input.paymentMethodId ?? null
    }, { at: clockAt });
  }

  if (pathname === '/api/v2/billing/renewals/home') {
    exactFields(input, ['subscriptionId', 'returnUrl', 'periodKey', 'metadata']);
    if (!actor.householdId) throw problem(403, 'FORBIDDEN', 'Home renewal requires a household account');
    return createHomeRenewalCharge(db, service, {
      subscriptionId: input.subscriptionId,
      actor,
      returnUrl: returnUrlFor(input, config, requestBaseUrl),
      periodKey: input.periodKey,
      metadata: input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata) ? input.metadata : {}
    }, { at: clockAt });
  }

  const match = pathname.match(/^\/api\/v2\/billing\/payments\/([^/]+)\/(reconcile|simulate|refund)$/);
  if (!match) return null;
  const paymentId = decodeURIComponent(match[1]);
  const action = match[2];
  scopedPaymentRow(db, paymentId, actor);
  if (action === 'reconcile') {
    exactFields(input, []);
    return service.reconcilePayment(db, paymentId, { at: clockAt });
  }
  if (action === 'simulate') {
    exactFields(input, ['outcome']);
    return service.simulateOfflinePayment(db, paymentId, input, { at: clockAt });
  }
  exactFields(input, ['amountKop', 'reason', 'idempotencyKey']);
  if (input.idempotencyKey !== undefined && input.idempotencyKey !== transportIdempotencyKey) {
    throw badInput('Nested refund idempotencyKey must equal the transport Idempotency-Key or be omitted', { field: 'idempotencyKey', rule: 'transport_aligned' });
  }
  return service.refundPayment(db, paymentId, {
    amountKop: input.amountKop,
    reason: input.reason,
    idempotencyKey: transportIdempotencyKey
  }, { at: clockAt });
}

export function scopedPaymentView(db, pathname, actor, config) {
  const service = integratedBillingService(config);
  if (pathname === '/api/v2/billing/payments') {
    const ownerType = actor.householdId ? 'household' : 'firm';
    const ownerId = actor.householdId ?? actor.firmId;
    return { rows: service.paymentHistory(db, { ownerType, ownerId, limit: 50 }) };
  }
  const match = pathname.match(/^\/api\/v2\/billing\/payments\/([^/]+)$/);
  if (!match) return null;
  const paymentId = decodeURIComponent(match[1]);
  scopedPaymentRow(db, paymentId, actor);
  return service.getPayment(db, paymentId);
}
