// Consumer-owned at-due renewal hook for the adjudicated-2026-11 Home
// membership (29 RUB / 2900 kopecks per monthly period).
//
// Implements contract `home-renewal-hook-2026-12-01-e4-1`
// (src/billing/RENEWAL_HOOK_CONTRACT.md): E4 invokes this inside the payment
// verification transaction, only after server-side payment verification, for
// payment.purpose === 'membership_renewal'. It atomically opens exactly one
// next due period with the applicable Home allowances, or throws without
// partial rights. Replay is safe: E4 records payment_activation.paymentId
// exactly once in the same transaction, and a second verified charge for an
// already-renewed ordinal fails the period-key check.
//
// The legacy grace-window path (postSubscriptionAction 'renew') remains the
// fallback inside activateLegacyHomeRenewal; this hook additionally covers the
// pre-due / at-due window the legacy action rejects.

import { get, run } from '../db.js';
import { calendarOrdinal, quotaYear } from '../scopes.js';
import { currentPriceBook } from '../quotes.js';
import { assertHomeSubsidyHeadroom, recordEvent } from '../operations.js';
import { addMoscowCalendarDays, addMonthsClampedMoscow, conflict, iso, randomId } from '../util.js';
import { ADJUDICATED_HOME_RENEWAL_KOP, RENEWAL_HOOK_CONTRACT_VERSION } from '../billing/renewal.js';

const HOME_ALLOWANCE_ROWS = [
  ['storage', 1, 1200],
  ['packaging', 1, 200],
  ['pickup', 1, 200],
  ['remedy', 1, 600],
];

// activationHandler({ db, payment, now }) → contract evidence or throw.
export function activateConsumerHomeRenewal({ db, payment, now }) {
  if (payment.purpose !== 'membership_renewal') {
    throw conflict('RENEWAL_PURPOSE_MISMATCH', 'Consumer renewal hook received a non-renewal payment', { paymentId: payment.id, purpose: payment.purpose });
  }
  if (!payment.subscriptionId) {
    throw conflict('RENEWAL_SUBSCRIPTION_MISSING', 'Verified renewal payment has no local subscription association', { paymentId: payment.id });
  }
  const sub = get(db, 'SELECT * FROM subscription WHERE id = ?', payment.subscriptionId);
  if (!sub || sub.ownerType !== payment.ownerType || sub.ownerId !== payment.ownerId || sub.plan !== 'home' || sub.ownerType !== 'household') {
    throw conflict('PAYMENT_VERIFICATION_MISMATCH', 'Renewal payment subscription association does not match the frozen adjudicated Home owner', { paymentId: payment.id });
  }
  if (sub.cancelAt !== null || ['canceled', 'expired', 'withdrawn', 'paused'].includes(sub.status)) {
    throw conflict('SUBSCRIPTION_CANCELED', 'Subscription ended or is paused before verified renewal activation; no rights were granted', { paymentId: payment.id, subscriptionId: sub.id, status: sub.status });
  }
  if (!['active', 'grace'].includes(sub.status)) {
    throw conflict('RENEWAL_NOT_DUE', 'Subscription is not in a renewable state', { paymentId: payment.id, subscriptionId: sub.id, status: sub.status });
  }
  // The supplied period key must equal the subscription's current due ordinal;
  // after a successful renewal nextDueAt advances, so a replayed or stale
  // charge for the same ordinal cannot open a second period.
  const dueOrdinal = calendarOrdinal(sub.startAt, sub.nextDueAt);
  const suppliedKey = payment.metadata?.renewalPeriodKey ?? payment.metadata?.periodKey ?? null;
  if (suppliedKey !== String(dueOrdinal)) {
    throw conflict('RENEWAL_PERIOD_MISMATCH', 'Renewal period key does not match the subscription due period', { paymentId: payment.id, subscriptionId: sub.id, expectedPeriodKey: String(dueOrdinal), suppliedPeriodKey: suppliedKey });
  }
  if (now > addMoscowCalendarDays(sub.nextDueAt, 7)) {
    throw conflict('NOT_DUE', 'The renewal activation window has ended', { paymentId: payment.id, subscriptionId: sub.id });
  }
  if (payment.amountKop !== ADJUDICATED_HOME_RENEWAL_KOP) {
    throw conflict('PAYMENT_VERIFICATION_MISMATCH', 'Renewal payment amount does not match the frozen adjudicated Home quote', { paymentId: payment.id, amountKop: payment.amountKop });
  }
  const book = currentPriceBook(db, now);
  if (!book) throw conflict('STALE_QUOTE', 'No active price book exists for Home renewal activation');

  // Atomic domain write — runs inside E4's billing transaction.
  assertHomeSubsidyHeadroom(db, sub.ownerId, now);
  const periodId = randomId('per-home');
  const endAt = addMonthsClampedMoscow(sub.startAt, dueOrdinal);
  // Pre-due charges start rights at the due boundary so the paid current
  // period is never overlapped; at/after-due charges start immediately, which
  // matches the legacy grace-window renewal semantics.
  const periodStartAt = Math.max(now, sub.nextDueAt);
  run(db, `INSERT INTO period(id, subscriptionId, ordinal, contractYear, dueAt, startAt, endAt, feeKop, paidAt, vintageStatus)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`, [
    periodId, sub.id, dueOrdinal, quotaYear(db, sub.ownerId, 'household', sub.nextDueAt), sub.nextDueAt, periodStartAt, endAt, ADJUDICATED_HOME_RENEWAL_KOP, now,
  ]);
  const ledgerPaymentId = randomId('pay');
  run(db, `INSERT INTO payment(id, periodId, kind, amountKop, originalPaymentId, simulatedAt) VALUES (?, ?, 'charge', ?, NULL, ?)`, [
    ledgerPaymentId, periodId, ADJUDICATED_HOME_RENEWAL_KOP, now,
  ]);
  for (const [kind, cap, ceiling] of HOME_ALLOWANCE_ROWS) {
    run(db, `INSERT INTO allowance(vintageId, kind, cap, costCeilingKop, status, remaining) VALUES (?, ?, ?, ?, 'available', ?)`, [periodId, kind, cap, ceiling, cap]);
  }
  run(db, `INSERT INTO subsidy_entry(id, householdId, periodId, type, amountKop, referenceId, createdAt) VALUES (?, ?, ?, 'reserve', 2500, ?, ?)`, [
    randomId('subsidyr'), sub.ownerId, periodId, ledgerPaymentId, now,
  ]);
  recordEvent(db, { type: 'payment_simulated', actorId: payment.actorId ?? null, unitId: sub.ownerId, subjectId: ledgerPaymentId, occurrenceKey: `charge-${periodId}`, data: { amountKop: ADJUDICATED_HOME_RENEWAL_KOP, periodId, billingPaymentId: payment.id }, at: now });
  run(db, `UPDATE subscription SET status = 'active', nextDueAt = ?, version = ?, updatedAt = ?, pauseOrdinals = '[]', pauseLength = NULL, pauseStartOrdinal = NULL WHERE id = ?`, [
    endAt, book.version, now, sub.id,
  ]);
  recordEvent(db, { type: 'renewal_simulated', unitId: sub.ownerId, subjectId: ledgerPaymentId, occurrenceKey: `renew-${sub.id}-${dueOrdinal}`, data: { periodId, billingPaymentId: payment.id }, at: now });

  return {
    activated: true,
    hookContractVersion: RENEWAL_HOOK_CONTRACT_VERSION,
    domain: {
      subscriptionId: sub.id,
      periodId,
      ledgerPaymentId,
      paymentId: ledgerPaymentId,
      nextDueAt: iso(endAt),
      status: 'active',
      effectiveAt: iso(now),
    },
  };
}
