import { get } from '../db.js';
import { postSubscriptionAction } from '../operations.js';
import { currentPriceBook } from '../quotes.js';
import { scopedActor } from '../session-events.js';
import { calendarOrdinal } from '../scopes.js';
import { addMoscowCalendarDays, conflict, exactFields, requireString } from '../util.js';

export const RENEWAL_HOOK_CONTRACT_VERSION = 'home-renewal-hook-2026-12-01-e4-1';
export const ADJUDICATED_HOME_RENEWAL_KOP = 2900;

export function renewalPeriodKey(subscription) {
  return String(calendarOrdinal(subscription.startAt, subscription.nextDueAt));
}

export function renewalServerQuote(db, subscription, at) {
  const book = currentPriceBook(db, at);
  if (!book) throw conflict('STALE_QUOTE', 'No active price book exists for the adjudicated Home renewal');
  return {
    id: `renewal-quote:${subscription.id}:${renewalPeriodKey(subscription)}`.slice(0, 120),
    amountKop: ADJUDICATED_HOME_RENEWAL_KOP,
    currency: 'RUB',
    scenarioKey: 'adjudicated-2026-11',
    ownerType: 'household',
    ownerId: subscription.ownerId,
    description: 'Почта Премиум Дом — продление на 1 месяц',
    expiresAt: addMoscowCalendarDays(subscription.nextDueAt, 7),
    termsVersion: book.termsVersion,
    priceVersion: book.version
  };
}

export function renewableHomeSubscription(db, subscriptionId, actor, at) {
  requireString(subscriptionId, 'subscriptionId', 1, 120);
  const subscription = get(db, 'SELECT * FROM subscription WHERE id = ?', subscriptionId);
  if (!subscription || subscription.ownerType !== 'household' || subscription.plan !== 'home' || subscription.ownerId !== actor?.householdId) {
    throw conflict('RENEWAL_NOT_DUE', 'Adjudicated Home renewal subscription was not found for this household', { subscriptionId });
  }
  if (subscription.cancelAt !== null || ['canceled', 'expired', 'withdrawn'].includes(subscription.status)) {
    throw conflict('SUBSCRIPTION_CANCELED', 'Canceled or ended subscriptions cannot be charged for renewal', { subscriptionId, status: subscription.status });
  }
  if (!['active', 'grace'].includes(subscription.status)) {
    throw conflict('RENEWAL_NOT_DUE', 'Subscription is not in a renewable state', { subscriptionId: subscription.id, status: subscription.status, nextDueAt: subscription.nextDueAt });
  }
  if (at < subscription.nextDueAt) throw conflict('RENEWAL_NOT_DUE', 'Adjudicated Home renewal cannot be charged before its due boundary', { subscriptionId: subscription.id, nextDueAt: subscription.nextDueAt });
  if (at > addMoscowCalendarDays(subscription.nextDueAt, 7)) throw conflict('NOT_DUE', 'The explicit renewal grace window has ended', { subscriptionId });
  return subscription;
}

export async function createHomeRenewalCharge(db, billingService, input, { at = Date.now() } = {}) {
  exactFields(input, ['subscriptionId', 'actor', 'returnUrl', 'periodKey', 'metadata']);
  const subscription = renewableHomeSubscription(db, input.subscriptionId, input.actor, at);
  const naturalPeriodKey = renewalPeriodKey(subscription);
  if ((input.periodKey ?? naturalPeriodKey) !== naturalPeriodKey) {
    throw conflict('RENEWAL_PERIOD_MISMATCH', 'Renewal period key does not match the subscription due period', { subscriptionId: subscription.id, expectedPeriodKey: naturalPeriodKey });
  }
  return billingService.createRenewalCharge(db, {
    serverQuote: renewalServerQuote(db, subscription, at),
    actorId: input.actor.id,
    returnUrl: input.returnUrl,
    subscriptionId: subscription.id,
    periodKey: naturalPeriodKey,
    metadata: {
      ...(input.metadata ?? {}),
      hookContractVersion: RENEWAL_HOOK_CONTRACT_VERSION,
      adjudicatedHomeRenewal: 'true',
      dueAt: String(subscription.nextDueAt)
    }
  }, { at });
}

export function activateLegacyHomeRenewal({ db, payment, now }) {
  if (!payment.subscriptionId) throw conflict('RENEWAL_SUBSCRIPTION_MISSING', 'Verified renewal payment has no local subscription association', { paymentId: payment.id });
  const subscription = get(db, 'SELECT * FROM subscription WHERE id = ?', payment.subscriptionId);
  if (!subscription || subscription.ownerType !== payment.ownerType || subscription.ownerId !== payment.ownerId || subscription.plan !== 'home') {
    throw conflict('PAYMENT_VERIFICATION_MISMATCH', 'Renewal payment subscription association does not match the frozen owner', { paymentId: payment.id });
  }
  if (subscription.cancelAt !== null || ['canceled', 'expired', 'withdrawn'].includes(subscription.status)) {
    throw conflict('SUBSCRIPTION_CANCELED', 'Subscription ended before verified renewal activation; no rights were granted', { paymentId: payment.id, subscriptionId: subscription.id });
  }
  const actor = scopedActor(db, payment.actorId);
  if (!actor) throw conflict('PAYMENT_ACTIVATION_ACTOR_MISSING', 'The renewing actor no longer has an active scoped seat', { paymentId: payment.id });
  const book = currentPriceBook(db, now);
  if (!book) throw conflict('STALE_QUOTE', 'No active price book exists for Home renewal activation');
  const result = postSubscriptionAction(db, subscription.id, { action: 'renew', length: null, termsVersion: book.termsVersion }, actor, now);
  const ledgerPayment = result.paymentId ? get(db, 'SELECT * FROM payment WHERE id = ?', result.paymentId) : null;
  if (!result.paymentId || !ledgerPayment?.periodId) throw conflict('PAYMENT_ACTIVATION_FAILED', 'Consumer renewal hook did not return period/payment evidence', { paymentId: payment.id, subscriptionId: subscription.id });
  return {
    activated: true,
    hookContractVersion: RENEWAL_HOOK_CONTRACT_VERSION,
    domain: {
      ...result,
      subscriptionId: subscription.id,
      periodId: ledgerPayment.periodId,
      ledgerPaymentId: result.paymentId
    }
  };
}
