import { get, run } from '../db.js';
import { checkoutQuote } from '../operations.js';
import { scopedActor } from '../session-events.js';
import { badInput, conflict, notFound } from '../util.js';
import { activateLegacyHomeRenewal } from './renewal.js';

export function serverQuoteFromStoredQuote(db, quoteId, { actorId, scenarioKey = 'adjudicated-2026-11' } = {}) {
  if (scenarioKey !== 'adjudicated-2026-11') {
    throw conflict('SCENARIO_ISOLATION', 'The breakthrough demo pricing scenario is not valid for the adjudicated backend checkout contract', { scenarioKey });
  }
  const quote = get(db, 'SELECT * FROM quote WHERE id = ?', quoteId);
  if (!quote) throw notFound('Расчёт не найден');
  if (actorId && quote.actorId !== actorId) throw notFound('Расчёт не найден или принадлежит другой сессии');
  if (quote.consumedAt !== null) throw conflict('INVOICE_OPEN', 'Расчёт уже использован для checkout', { quoteId });
  const output = JSON.parse(quote.outputJson);
  if (quote.outcome !== 'buy' || output.outcome !== 'buy') throw conflict('STALE_QUOTE', 'Quote is not a positive purchase quote', { quoteId });
  const homeFee = quote.plan === 'home' ? get(db, `SELECT amountKop FROM price_row WHERE id = 'row-home-fee' AND version = ?`, quote.version)?.amountKop : null;
  const amountKop = quote.plan === 'home' ? homeFee : output.feeKop;
  if (!Number.isSafeInteger(amountKop) || amountKop <= 0) throw conflict('STALE_QUOTE', 'Stored quote has no positive server-calculated fee', { quoteId });
  const book = get(db, 'SELECT * FROM price_book WHERE version = ?', quote.version);
  return {
    id: quote.id,
    amountKop,
    currency: 'RUB',
    scenarioKey,
    ownerType: quote.plan === 'home' ? 'household' : 'firm',
    ownerId: quote.ownerKey,
    description: quote.plan === 'home' ? 'Почта Премиум Дом — 1 месяц' : 'Почта Премиум Бизнес — стартовый период',
    expiresAt: quote.expiresAt,
    termsVersion: book?.termsVersion ?? quote.version,
    priceVersion: quote.version
  };
}

export function createLegacyEntitlementActivator() {
  return ({ db, payment, now }) => {
    if (payment.purpose === 'membership_renewal') return activateLegacyHomeRenewal({ db, payment, now });
    if (payment.purpose !== 'membership_initial') {
      throw conflict('PAYMENT_ACTIVATION_UNCONFIGURED', 'This payment purpose requires an explicit subscription-domain activation hook', { paymentId: payment.id, purpose: payment.purpose });
    }
    const actor = scopedActor(db, payment.actorId);
    if (!actor) throw conflict('PAYMENT_ACTIVATION_ACTOR_MISSING', 'The paying actor no longer has an active scoped seat', { paymentId: payment.id });
    const ownerKey = payment.ownerId;
    const result = checkoutQuote(db, {
      quoteId: payment.quoteId,
      termsVersion: payment.metadata?.termsVersion,
      acceptRecurring: true
    }, actor, ownerKey, now);
    if (!result?.subscriptionId) throw conflict('PAYMENT_ACTIVATION_FAILED', 'Domain checkout did not return subscription activation evidence', { paymentId: payment.id });
    run(db, 'UPDATE subscription SET recurringConsent = 0, updatedAt = ? WHERE id = ?', [now, result.subscriptionId]);
    return { activated: true, domain: { ...result, providerManagedRenewal: true } };
  };
}

export function validateCheckoutClientInput(input) {
  if (Object.hasOwn(input, 'amountKop') || Object.hasOwn(input, 'amount') || Object.hasOwn(input, 'currency')) {
    throw badInput('Payment amount and currency are server-authoritative and must not be supplied by the client', { rule: 'server_authoritative_amount' });
  }
}
