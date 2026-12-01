import { all, get, run, setClock } from './db.js';
import { businessRateRow, computeBusinessQuote, computeHomeQuote, currentPriceBook } from './quotes.js';
import { calendarOrdinal, currentPaidPeriod, ensureQuotaEpoch, firmLocation, firstLiveSubscription, invoiceTotal, latestPeriod, moscowCollectionCutoff, purchasedLocations, quotaYear, scopedSubscription, verifiedBranchAt } from './scopes.js';
import {
  addMoscowCalendarDays,
  addMonthsClampedMoscow,
  badInput,
  conflict,
  forbidden,
  exactFields,
  parseIso,
  iso,
  moscowParts,
  notFound,
  randomId,
  requireBool,
  requireEnum,
  requireInt,
  requireString
} from './util.js';

export function recordEvent(db, { type, actorId = null, unitId = null, subjectId = null, occurrenceKey = null, data = {}, at, source = 'demo', arm = null, cycle = 'demo', serviceClass = null, locationClass = null }) {
  const assignment = get(db, 'SELECT * FROM assignment WHERE unitId = ? AND source = ? AND assignedAt <= ? ORDER BY assignedAt DESC LIMIT 1', unitId, source, at);
  const eventId = randomId(`evt-${type}`);
  run(db, `INSERT OR IGNORE INTO event(eventId, type, version, occurredAt, recordedAt, source, actorId, unitId, assignmentId, arm, cycle, serviceClass, locationClass, subjectId, occurrenceKey, dataJson)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [eventId, type, at, at, source, actorId, unitId, assignment ? `${assignment.experimentId}:${unitId}:${assignment.cycle}` : null, assignment?.arm ?? arm, assignment?.cycle ?? cycle, serviceClass, locationClass, subjectId, occurrenceKey, JSON.stringify({ from: null, to: null, amountKop: null, periodId: null, reasonCode: null, ...data })]);
  return get(db, 'SELECT eventId FROM event WHERE subjectId = ? AND type = ? AND occurrenceKey = ?', subjectId, type, occurrenceKey)?.eventId ?? eventId;
}

export function actorFixtureLogin(db, fixtureKey) {
  return get(db, 'SELECT * FROM actor WHERE fixtureKey = ?', fixtureKey);
}

function periodBoundary(subscription, ordinal) {
  return addMonthsClampedMoscow(subscription.startAt, ordinal);
}

function subsidyOpenProvision(db, householdId) {
  const rows = all(db, `SELECT periodId, SUM(CASE WHEN type = 'reserve' THEN amountKop WHEN type IN ('release','realized_loss') THEN -amountKop ELSE 0 END) AS openKop
    FROM subsidy_entry WHERE householdId = ? AND periodId IS NOT NULL GROUP BY periodId`, householdId);
  return rows.reduce((sum, row) => sum + Math.max(0, row.openKop), 0);
}

function subsidyRollingLoss(db, householdId, clockAt) {
  const since = addMonthsClampedMoscow(clockAt, -12);
  const loss = get(db, `SELECT COALESCE(SUM(amountKop), 0) AS amount FROM subsidy_entry
    WHERE householdId = ? AND type = 'realized_loss' AND createdAt > ? AND createdAt <= ?`, householdId, since, clockAt).amount;
  const remedies = get(db, `SELECT COALESCE(SUM(h.amountKop), 0) AS amount FROM subsidy_entry h
    LEFT JOIN subsidy_entry s ON s.type = 'remedy_settled' AND s.referenceId = h.referenceId
    WHERE h.householdId = ? AND h.type = 'remedy_encumbrance' AND (s.id IS NULL OR
    (s.createdAt > ? AND s.createdAt <= ? AND EXISTS (SELECT 1 FROM home_remedy_payout p WHERE p.reservationId = h.referenceId)))`, householdId, since, clockAt).amount;
  return loss + remedies + subsidyOpenProvision(db, householdId);
}

export function assertHomeSubsidyHeadroom(db, householdId, clockAt) {
  const rolling = subsidyRollingLoss(db, householdId, clockAt);
  if (rolling + 2500 > 12000) {
    throw conflict('SUBSIDY_LIMIT', 'Лимит синтетической субсидии 120 ₽ за rolling 12 месяцев исчерпан', { rollingCommittedKop: rolling, requiredKop: 2500, envelopeKop: 12000 });
  }
}

function createPayment(db, { id = randomId('pay'), periodId, kind, amountKop, originalPaymentId = null, at }) {
  run(db, 'INSERT INTO payment(id, periodId, kind, amountKop, originalPaymentId, simulatedAt) VALUES (?, ?, ?, ?, ?, ?)', [id, periodId, kind, amountKop, originalPaymentId, at]);
  return id;
}

function createAllowances(db, periodId) {
  const rows = [
    ['storage', 1, 1200],
    ['packaging', 1, 200],
    ['pickup', 1, 200],
    ['remedy', 1, 600]
  ];
  for (const [kind, cap, ceiling] of rows) {
    run(db, 'INSERT INTO allowance(vintageId, kind, cap, costCeilingKop, status, remaining) VALUES (?, ?, ?, ?, ?, ?)', [periodId, kind, cap, ceiling, 'available', cap]);
  }
}

function openHomePeriod(db, subscription, ordinal, dueAt, clockAt) {
  assertHomeSubsidyHeadroom(db, subscription.ownerId, clockAt);
  const periodId = randomId('per-home');
  const endAt = periodBoundary(subscription, ordinal);
  run(db, 'INSERT INTO period(id, subscriptionId, ordinal, contractYear, dueAt, startAt, endAt, feeKop, paidAt, vintageStatus) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [periodId, subscription.id, ordinal, quotaYear(db, subscription.ownerId, 'household', dueAt), dueAt, clockAt, endAt, 2900, clockAt, 'open']);
  const paymentId = createPayment(db, { periodId, kind: 'charge', amountKop: 2900, at: clockAt });
  createAllowances(db, periodId);
  run(db, 'INSERT INTO subsidy_entry(id, householdId, periodId, type, amountKop, referenceId, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)', [randomId('subsidyr'), subscription.ownerId, periodId, 'reserve', 2500, paymentId, clockAt]);
  recordEvent(db, { type: 'payment_simulated', actorId: null, unitId: subscription.ownerId, subjectId: paymentId, occurrenceKey: `charge-${periodId}`, data: { amountKop: 2900, periodId }, at: clockAt });
  return { periodId, paymentId, endAt };
}

function createBusinessInvoice(db, { firmId, periodId, version, wrapperKop, paymentId }) {
  const invoiceId = randomId('inv');
  run(db, 'INSERT INTO invoice(id, firmId, periodId, status, version, issuedAt, totalKop, vatBasis, wrapperPaidKop, simulatedPayoutKop) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 0)', [invoiceId, firmId, periodId, 'draft', version, wrapperKop, 'excluding_vat_demo_basis', wrapperKop]);
  run(db, 'INSERT INTO invoice_line(id, invoiceId, type, locationId, amountKop, originType, originId, priceRowId) VALUES (?, ?, ?, NULL, ?, ?, ?, ?)', [randomId('line'), invoiceId, 'wrapper', wrapperKop, 'payment', paymentId, 'row-wrapper-first']);
  return invoiceId;
}

function requireQuoteCheckoutShape(input) {
  exactFields(input, ['quoteId', 'termsVersion', 'acceptRecurring']);
  requireString(input.quoteId, 'quoteId', 1, 120);
  requireString(input.termsVersion, 'termsVersion', 1, 120);
  requireBool(input.acceptRecurring, 'acceptRecurring');
  if (input.acceptRecurring !== true) throw badInput('recurring terms must be explicitly accepted', { field: 'acceptRecurring', rule: 'required_true' });
}

export function checkoutQuote(db, input, actor, ownerKey, clockAt) {
  requireQuoteCheckoutShape(input);
  const quote = get(db, 'SELECT * FROM quote WHERE id = ?', input.quoteId);
  if (!quote || quote.ownerKey !== ownerKey || quote.actorId !== actor?.id) throw notFound('Расчёт не найден или принадлежит другой сессии');
  if (quote.consumedAt !== null) throw conflict('INVOICE_OPEN', 'Расчёт уже использован для checkout', { quoteId: quote.id });
  const output = JSON.parse(quote.outputJson);
  const storedInput = JSON.parse(quote.inputCanonical);
  const book = currentPriceBook(db, clockAt);
  if (!book || quote.version !== book.version || input.termsVersion !== book.termsVersion || quote.expiresAt <= clockAt || output.outcome !== 'buy') {
    throw conflict('STALE_QUOTE', 'Расчёт устарел или не является положительным; выполните перерасчёт', { currentVersion: book?.version ?? null, quoteId: quote.id });
  }
  if (quote.plan === 'home') {
    if (!actor || actor.role !== 'household' || !actor.householdId) throw forbidden('Checkout Home доступен только домохозяйству');
    if (Date.parse(storedInput.startAt) !== quote.createdAt) throw conflict('STALE_QUOTE', 'Для покупки нужен расчёт с началом в текущем периоде', { currentVersion: book.version, quoteId: quote.id });
    const live = firstLiveSubscription(db, actor.householdId, 'household', 'home');
    if (live) throw conflict('TERMS_CHANGED', 'Уже существует активный жизненный цикл Home', { subscriptionId: live.id });
    const fresh = computeHomeQuote(db, { ...storedInput, startAt: iso(clockAt) }, clockAt);
    if (fresh.outcome !== 'buy' || fresh.buyerNetKop !== output.buyerNetKop
      || fresh.operatorNetKop !== output.operatorNetKop || fresh.comparator.baselineKop !== output.comparator.baselineKop
      || JSON.stringify(fresh.inputSummary.benefitJobs) !== JSON.stringify(output.inputSummary.benefitJobs)) {
      throw conflict('STALE_QUOTE', 'Home eligibility or economics changed', { currentVersion: book.version, quoteId: quote.id });
    }
    ensureQuotaEpoch(db, actor.householdId, 'household', clockAt);
    const subscriptionId = randomId('sub-home');
    const p = moscowParts(clockAt);
    run(db, 'INSERT INTO subscription(id, ownerId, ownerType, plan, version, status, originalAnniversaryDay, startAt, nextDueAt, cancelAt, pauseLength, pauseStartOrdinal, pauseOrdinals, recurringConsent, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 1, ?, ?)', [subscriptionId, actor.householdId, 'household', 'home', quote.version, 'active', p.day, clockAt, addMonthsClampedMoscow(clockAt, 1), '[]', clockAt, clockAt]);
    const opened = openHomePeriod(db, { id: subscriptionId, ownerId: actor.householdId, startAt: clockAt }, 1, clockAt, clockAt);
    acceptTerms(db, actor, book, quote.id, clockAt);
    run(db, 'UPDATE quote SET consumedAt = ? WHERE id = ?', [clockAt, quote.id]);
    recordEvent(db, { type: 'checkout_started', actorId: actor.id, unitId: actor.householdId, subjectId: subscriptionId, occurrenceKey: `checkout-${quote.id}`, data: { amountKop: 2900, periodId: opened.periodId }, at: clockAt });
    return { subscriptionId, periodId: opened.periodId, paymentId: opened.paymentId, status: 'active', chargedKop: 2900, nextDueAt: iso(addMonthsClampedMoscow(clockAt, 1)), invoiceId: null };
  }

  if (!actor || actor.role !== 'firm_owner' || !actor.firmId) throw forbidden('Checkout Business доступен только владельцу фирмы');
  const firm = get(db, 'SELECT * FROM firm WHERE id = ?', actor.firmId);
  const recalculated = computeBusinessQuote(db, storedInput, clockAt, firm, quote.id);
  if (recalculated.outcome !== 'buy' || recalculated.inputSummary.periodStart !== output.inputSummary.periodStart || JSON.stringify(recalculated.inputSummary.slots.map(({ remainingCapacity, ...slot }) => slot)) !== JSON.stringify(output.inputSummary.slots.map(({ remainingCapacity, ...slot }) => slot)) || recalculated.buyerNetKop !== output.buyerNetKop || recalculated.operatorNetKop !== output.operatorNetKop) {
    throw conflict('STALE_QUOTE', 'Права, слоты, период или экономика изменились; платёж не создан', { currentVersion: book.version, quoteId: quote.id, outcome: recalculated.outcome });
  }
  const live = firstLiveSubscription(db, actor.firmId, 'firm', 'business');
  if (live) throw conflict('TERMS_CHANGED', 'Уже существует активный жизненный цикл Business', { subscriptionId: live.id });
  const subscriptionId = randomId('sub-business');
  const periodStart = Date.parse(recalculated.inputSummary.periodStart);
  const periodEnd = Date.parse(recalculated.inputSummary.periodEnd);
  const p = moscowParts(periodStart);
  run(db, 'INSERT INTO subscription(id, ownerId, ownerType, plan, version, status, originalAnniversaryDay, startAt, nextDueAt, cancelAt, pauseLength, pauseStartOrdinal, pauseOrdinals, recurringConsent, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 1, ?, ?)', [subscriptionId, actor.firmId, 'firm', 'business', quote.version, 'active', p.day, periodStart, periodEnd, '[]', clockAt, clockAt]);
  ensureQuotaEpoch(db, actor.firmId, 'firm', periodStart);
  for (const { locationId } of storedInput.locations) run(db, 'INSERT INTO subscription_location VALUES (?, ?)', subscriptionId, locationId);
  const periodId = randomId('per-business');
  run(db, 'INSERT INTO period(id, subscriptionId, ordinal, contractYear, dueAt, startAt, endAt, feeKop, paidAt, vintageStatus) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)', [periodId, subscriptionId, quotaYear(db, actor.firmId, 'firm', periodStart), periodStart, periodStart, periodEnd, output.feeKop, clockAt, 'open']);
  const paymentId = createPayment(db, { periodId, kind: 'charge', amountKop: output.feeKop, at: clockAt });
  const invoiceId = createBusinessInvoice(db, { firmId: actor.firmId, periodId, version: quote.version, wrapperKop: output.feeKop, paymentId });
  for (const slotInfo of recalculated.inputSummary.slots) {
    const reservationId = randomId('win');
    const slot = get(db, 'SELECT * FROM slot WHERE id = ?', slotInfo.slotId);
    const occupancy = get(db, `SELECT COUNT(*) AS count FROM reservation WHERE slotId = ? AND status IN ('booked','served','operator_miss','seller_fault')`, slotInfo.slotId).count;
    if (!slot || occupancy >= slot.capacity) throw conflict('CAPACITY_FULL', 'Слот был занят между расчётом и checkout; платёж и частичные резервы не созданы', { slotId: slotInfo.slotId });
    if (slot.startAt < periodStart || slot.endAt > periodEnd) throw conflict('STALE_QUOTE', 'Слот выходит за оплаченный период', { slotId: slotInfo.slotId });
    run(db, `INSERT INTO reservation(id, slotId, plan, ownerType, ownerId, subscriptionId, periodId, vintageId, jobRef, parcelId, locationId, items, priceRowId, amountKop, acceptOverage, status, actualAt, disposition, evidenceCode, createdAt, finalizedAt)
      VALUES (?, ?, 'business', 'firm', ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, 0, 'booked', NULL, NULL, NULL, ?, NULL)`, [reservationId, slotInfo.slotId, actor.firmId, subscriptionId, periodId, `business-${quote.id}-${slotInfo.slotId}`, slotInfo.locationId, slotInfo.items, slotInfo.priceRowId, slotInfo.rateKop, clockAt]);
    bindWindowEvidence(db, reservationId, slotInfo.slotId);
  }
  acceptTerms(db, actor, book, quote.id, clockAt);
    run(db, 'UPDATE quote SET consumedAt = ? WHERE id = ?', [clockAt, quote.id]);
  recordEvent(db, { type: 'payment_simulated', actorId: actor.id, unitId: actor.firmId, subjectId: paymentId, occurrenceKey: `charge-${periodId}`, data: { amountKop: output.feeKop, periodId }, at: clockAt });
  recordEvent(db, { type: 'checkout_started', actorId: actor.id, unitId: actor.firmId, subjectId: subscriptionId, occurrenceKey: `checkout-${quote.id}`, data: { amountKop: output.feeKop, periodId }, at: clockAt });
  return { subscriptionId, periodId, paymentId, status: 'active', chargedKop: output.feeKop, nextDueAt: iso(periodEnd), invoiceId };
}

function acceptTerms(db, actor, book, quoteId, now) {
  const unitId = actor.householdId ?? actor.firmId;
  const existing = get(db, "SELECT id FROM consent WHERE unitId = ? AND purpose = 'service' AND version = ? AND choice = 1", unitId, book.termsVersion);
  if (!existing) {
    const id = randomId('consent');
    run(db, "INSERT INTO consent VALUES (?, ?, 'service', ?, 1, ?)", id, unitId, book.termsVersion, now);
    recordEvent(db, { type: 'consent_changed', actorId: actor.id, unitId, subjectId: id, occurrenceKey: id, data: { to: true, purpose: 'service' }, at: now });
  }
  run(db, 'INSERT INTO terms_acceptance VALUES (?, ?, ?, ?, ?)', randomId('terms'), actor.id, book.termsVersion, quoteId, now);
}

function openBusinessRenewal(db, sub, ordinal, dueAt, now, book) {
  const locationIds = purchasedLocations(db, sub.id);
  const firm = get(db, 'SELECT * FROM firm WHERE id = ?', sub.ownerId);
  if (!locationIds.length || firm.contractFlag !== 'absent' || locationIds.some((id) => {
    const location = firmLocation(db, sub.ownerId, id);
    const branch = location && get(db, 'SELECT * FROM branch WHERE id = ?', location.branchId);
    return !location?.active || location.authorized !== 1 || branch?.territory !== 'fixture-moscow' || !verifiedBranchAt(branch, now);
  })) throw conflict('RIGHTS_DENIED', 'Business renewal requires the same verified locations and rights');
  const periodId = randomId('per-business');
  const endAt = periodBoundary(sub, ordinal);
  const fee = 90000 + 45000 * (locationIds.length - 1);
  run(db, `INSERT INTO period VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
    periodId, sub.id, ordinal, quotaYear(db, sub.ownerId, 'firm', dueAt), dueAt, now, endAt, fee, now);
  const paymentId = createPayment(db, { periodId, kind: 'charge', amountKop: fee, at: now });
  createBusinessInvoice(db, { firmId: sub.ownerId, periodId, version: book.version, wrapperKop: fee, paymentId });
  recordEvent(db, { type: 'payment_simulated', unitId: sub.ownerId, subjectId: paymentId, occurrenceKey: `charge-${periodId}`, data: { amountKop: fee, periodId }, at: now });
  return { periodId, paymentId, endAt };
}

function renewPeriod(db, sub, now, book) {
  const ordinal = calendarOrdinal(sub.startAt, sub.nextDueAt);
  const opened = sub.plan === 'home' ? openHomePeriod(db, sub, ordinal, sub.nextDueAt, now) : openBusinessRenewal(db, sub, ordinal, sub.nextDueAt, now, book);
  run(db, "UPDATE subscription SET status = 'active', nextDueAt = ?, version = ?, updatedAt = ?, pauseOrdinals = '[]', pauseLength = NULL, pauseStartOrdinal = NULL WHERE id = ?", opened.endAt, book.version, now, sub.id);
  recordEvent(db, { type: 'renewal_simulated', unitId: sub.ownerId, subjectId: opened.paymentId, occurrenceKey: `renew-${sub.id}-${ordinal}`,
    data: { periodId: opened.periodId }, at: now });
  return opened;
}

function verifyPauseBudget(db, sub, ordinals) {
  const used = new Map();
  const skips = all(db, `SELECT s.startAt, k.ordinal FROM skipped_ordinal k JOIN subscription s ON s.id = k.subscriptionId
    WHERE s.ownerId = ? AND s.ownerType = ? AND s.plan = ?`, sub.ownerId, sub.ownerType, sub.plan);
  for (const [startAt, ordinal] of [...skips.map((skip) => [skip.startAt, skip.ordinal]), ...ordinals.map((ordinal) => [sub.startAt, ordinal])]) {
    const year = quotaYear(db, sub.ownerId, sub.ownerType, addMonthsClampedMoscow(startAt, ordinal - 1));
    used.set(year, (used.get(year) ?? 0) + 1);
    if (used.get(year) > 2) throw conflict('CAP_EXHAUSTED', 'Only two skipped billing periods per owner quota year');
  }
}

function releaseSubsidyIfOpen(db, periodId, householdId, clockAt, consumedLossKop = 0) {
  const reserve = get(db, `SELECT COALESCE(SUM(CASE WHEN type = 'reserve' THEN amountKop WHEN type IN ('release','realized_loss') THEN -amountKop ELSE 0 END), 0) AS openKop FROM subsidy_entry WHERE periodId = ?`, periodId).openKop;
  if (reserve <= 0) return { realizedKop: 0, releasedKop: 0 };
  const realized = Math.min(reserve, Math.max(0, consumedLossKop));
  const release = reserve - realized;
  if (realized) run(db, 'INSERT INTO subsidy_entry(id, householdId, periodId, type, amountKop, referenceId, createdAt) VALUES (?, ?, ?, ?, ?, NULL, ?)', [randomId('subsidyloss'), householdId, periodId, 'realized_loss', realized, clockAt]);
  if (release) run(db, 'INSERT INTO subsidy_entry(id, householdId, periodId, type, amountKop, referenceId, createdAt) VALUES (?, ?, ?, ?, ?, NULL, ?)', [randomId('subsidyrel'), householdId, periodId, 'release', release, clockAt]);
  return { realizedKop: realized, releasedKop: release };
}

export function postSubscriptionAction(db, subscriptionId, input, actor, clockAt) {
  exactFields(input, ['action', 'length', 'termsVersion']);
  input = { length: null, termsVersion: null, ...input };
  const action = requireEnum(input.action, 'action', ['pause', 'resume', 'renew', 'cancel', 'withdraw']);
  if (input.length !== null) requireInt(input.length, 'length', 1, 2);
  if (input.termsVersion !== null) requireString(input.termsVersion, 'termsVersion', 1, 120);
  if (action === 'pause' && (input.length === null || input.termsVersion !== null)) throw badInput('pause requires length 1–2 and null termsVersion', { field: 'length/termsVersion', rule: 'pause_shape' });
  if (action === 'renew' && (!input.termsVersion || input.length !== null)) throw badInput('renew requires current termsVersion', { field: 'termsVersion', rule: 'required' });
  if (!['pause', 'renew'].includes(action) && (input.length !== null || input.termsVersion !== null)) throw badInput('length/termsVersion must be null for this action', { field: 'length/termsVersion', rule: 'null_required' });
  const sub = scopedSubscription(db, subscriptionId, actor);
  if (action === 'withdraw' && sub.plan !== 'home') throw conflict('NOT_DUE', 'Business withdrawal недоступен в демонстрационной политике');
  const now = clockAt;
  const current = currentPaidPeriod(db, sub.id, now);
  const latest = latestPeriod(db, sub.id);
  let paymentId = null;
  let refundKop = null;
  let effectiveAt = now;
  let status = sub.status;

  if (action === 'cancel') {
    if (sub.status === 'expired' || sub.status === 'withdrawn') throw conflict('NOT_DUE', 'Subscription has already ended');
    effectiveAt = sub.cancelAt ?? current?.endAt ?? (sub.status === 'active' && latest?.startAt > now ? latest.endAt : now);
    status = effectiveAt <= now ? (sub.status === 'withdrawn' ? 'withdrawn' : 'canceled') : sub.status;
    run(db, 'UPDATE subscription SET cancelAt = ?, status = ?, pauseOrdinals = ?, pauseLength = NULL, pauseStartOrdinal = NULL, updatedAt = ? WHERE id = ?', [effectiveAt, status, '[]', now, sub.id]);
    recordEvent(db, { type: 'cancel_requested', actorId: actor.id, unitId: sub.ownerId, subjectId: sub.id, occurrenceKey: `cancel-${sub.id}`, data: { periodId: current?.id ?? null }, at: now });
    if (status === 'canceled') recordEvent(db, { type: 'cancel_effective', unitId: sub.ownerId, subjectId: sub.id, occurrenceKey: `cancel-effective-${sub.id}`, at: effectiveAt });
  }

  if (action === 'withdraw') {
    if (!current) throw conflict('NOT_DUE', 'Withdrawal возможен только внутри оплаченного периода Home');
    const charge = get(db, `SELECT * FROM payment WHERE periodId = ? AND kind = 'charge'`, current.id);
    const existingRefund = get(db, `SELECT * FROM payment WHERE periodId = ? AND kind = 'refund'`, current.id);
    if (!charge || existingRefund) throw conflict('INVOICE_OPEN', 'Возврат за этот период уже выполнен или первичный платёж отсутствует');
    paymentId = createPayment(db, { periodId: current.id, kind: 'refund', amountKop: 2900, originalPaymentId: charge.id, at: now });
    refundKop = 2900;
    run(db, `UPDATE benefit_entry SET status = 'void' WHERE vintageId = ? AND status = 'activated'`, current.id);
    run(db, `UPDATE allowance SET status = 'void', remaining = 0 WHERE vintageId = ?`, current.id);
    const pickups = all(db, `SELECT r.*, s.startAt FROM reservation r JOIN slot s ON s.id = r.slotId
      WHERE vintageId = ? AND r.status = 'booked'`, current.id);
    for (const pickup of pickups) {
      if (pickup.startAt >= now) {
        run(db, "UPDATE reservation SET status = 'released', finalizedAt = ? WHERE id = ?", now, pickup.id);
        run(db, "UPDATE benefit_entry SET status = 'void' WHERE vintageId = ? AND kind = 'pickup' AND jobRef = ?", current.id, pickup.jobRef);
      } else {
        run(db, 'INSERT INTO home_remedy_hold VALUES (?, ?, 600, ?, NULL)', pickup.id, current.id, now);
        run(db, "INSERT INTO subsidy_entry VALUES (?, ?, ?, 'remedy_encumbrance', 600, ?, ?)", randomId('subsidy-hold'), sub.ownerId, current.id, pickup.id, now);
      }
    }
    const fulfilledCost = get(db, `SELECT COALESCE(SUM(costKop), 0) AS cost FROM benefit_entry b WHERE vintageId = ? AND status = 'fulfilled'
      AND NOT EXISTS (SELECT 1 FROM benefit_entry reversal WHERE reversal.originalEntryId = b.id)`, current.id).cost;
    releaseSubsidyIfOpen(db, current.id, sub.ownerId, now, 300 + fulfilledCost);
    run(db, `UPDATE period SET vintageStatus = 'void' WHERE id = ?`, [current.id]);
    run(db, `UPDATE subscription SET status = 'withdrawn', pauseOrdinals = '[]', pauseLength = NULL, pauseStartOrdinal = NULL, updatedAt = ? WHERE id = ?`, [now, sub.id]);
    recordEvent(db, { type: 'refund_simulated', actorId: actor.id, unitId: sub.ownerId, subjectId: paymentId, occurrenceKey: `refund-${current.id}`, data: { amountKop: 2900, periodId: current.id }, at: now });
    status = 'withdrawn';
  }

  if (action === 'pause') {
    if (!current || sub.cancelAt !== null) throw conflict('NOT_DUE', 'Пауза доступна только из оплаченного активного периода');
    const pauseOrdinals = [];
    for (let i = 1; i <= input.length; i += 1) pauseOrdinals.push(current.ordinal + i);
    verifyPauseBudget(db, sub, pauseOrdinals);
    run(db, 'UPDATE subscription SET pauseLength = ?, pauseStartOrdinal = ?, pauseOrdinals = ?, updatedAt = ? WHERE id = ?', [input.length, current.ordinal + 1, JSON.stringify(pauseOrdinals), now, sub.id]);
    effectiveAt = current.endAt;
    recordEvent(db, { type: 'pause_scheduled', actorId: actor.id, unitId: sub.ownerId, subjectId: sub.id, occurrenceKey: `pause-${sub.id}-${current.ordinal + 1}`, data: { periodId: current.id }, at: now });
    status = sub.status;
  }

  if (action === 'resume') {
    if (sub.cancelAt !== null) throw conflict('NOT_DUE', 'Canceled plans cannot resume');
    const pauseOrdinals = JSON.parse(sub.pauseOrdinals || '[]');
    if (!pauseOrdinals.length && sub.status !== 'paused') throw conflict('NOT_DUE', 'Нет запланированной или активной паузы');
    run(db, "UPDATE subscription SET pauseOrdinals = '[]', pauseLength = NULL, pauseStartOrdinal = NULL, updatedAt = ? WHERE id = ?", now, sub.id);
    effectiveAt = sub.nextDueAt;
    status = sub.status;
  }

  if (action === 'renew') {
    const book = currentPriceBook(db, now);
    if (!book || input.termsVersion !== book.termsVersion) throw conflict('TERMS_CHANGED', 'Для продления нужно принять актуальную версию условий', { currentTerms: book?.termsVersion ?? null });
    if (sub.status !== 'grace' || now > addMoscowCalendarDays(sub.nextDueAt, 7)) throw conflict('NOT_DUE', 'Явное продление возможно только внутри 7-дневного grace window');
    if (sub.cancelAt !== null) throw conflict('NOT_DUE', 'Canceled plans cannot renew');
    const opened = renewPeriod(db, sub, now, book);
    paymentId = opened.paymentId;
    acceptTerms(db, actor, book, null, now);
    status = 'active';
    effectiveAt = now;
  }

  return { id: sub.id, status, effectiveAt: iso(effectiveAt), nextDueAt: iso(get(db, 'SELECT nextDueAt FROM subscription WHERE id = ?', sub.id).nextDueAt), paymentId, refundKop };
}

export function postBenefit(db, kind, input, actor, clockAt) {
  exactFields(input, ['action', 'entryId', 'parcelId', 'jobRef']);
  requireEnum(kind, 'kind', ['storage', 'packaging']);
  if (input.action !== 'reverse' && input.entryId != null) throw badInput('entryId is only used on reverse', { field: 'entryId', rule: 'null_required' });
  const action = requireEnum(input.action, 'action', ['activate', 'redeem', 'reverse']);
  if (!actor?.householdId) throw forbidden('Бонусы доступны только домохозяйству');
  const sub = firstLiveSubscription(db, actor.householdId, 'household', 'home');
  if (!sub) throw conflict('NOT_DUE', 'Нет активной подписки Home');
  const vintage = currentPaidPeriod(db, sub.id, clockAt);
  if (!vintage) throw conflict('NOT_DUE', 'Нет открытого оплаченного vintage');
  const allowance = get(db, 'SELECT * FROM allowance WHERE vintageId = ? AND kind = ?', vintage.id, kind);
  if (!allowance) throw notFound('Allowance не найден');

  if (action === 'reverse') {
    requireString(input.entryId, 'entryId', 1, 120);
    const entry = get(db, 'SELECT * FROM benefit_entry WHERE id = ? AND vintageId = ? AND kind = ?', input.entryId, vintage.id, kind);
    if (!entry || entry.status !== 'fulfilled' || get(db, 'SELECT 1 FROM benefit_entry WHERE originalEntryId = ?', entry.id)) throw notFound('Подтверждённая выполненная льгота не найдена');
    if (!entry.parcelId) throw conflict('WINDOW_FINAL', 'Без parcel undo нельзя доказать обратимость');
    const parcel = get(db, 'SELECT * FROM parcel WHERE id = ? AND householdId = ?', entry.parcelId, actor.householdId);
    const effect = get(db, 'SELECT * FROM benefit_effect WHERE entryId = ?', entry.id);
    if ((input.parcelId != null && input.parcelId !== entry.parcelId) || (input.jobRef != null && input.jobRef !== entry.jobRef)) throw notFound('Benefit references do not match');
    if (!parcel || parcel.status !== 'arrived' || parcel.storageEndsAt <= clockAt || !effect?.undoAuthorized) {
      throw conflict('WINDOW_FINAL', 'Нет действующего подтверждения отмены для этой операции');
    }
    if (kind === 'storage') {
      const dependent = get(db, `SELECT 1 FROM reservation r JOIN slot s ON s.id = r.slotId
        WHERE r.parcelId = ? AND r.status = 'booked' AND s.startAt >= ?`, parcel.id, effect.previousStorageEndsAt);
      if (dependent) throw conflict('WINDOW_FINAL', 'A booked pickup depends on the extended storage deadline');
      const timeline = [...JSON.parse(parcel.timeline), { at: iso(clockAt), status: 'storage_reversed', label: 'Продление хранения отменено' }];
      run(db, 'UPDATE parcel SET storageEndsAt = ?, timeline = ? WHERE id = ?', effect.previousStorageEndsAt, JSON.stringify(timeline), parcel.id);
    }
    const reversalId = randomId('benefit-reversal');
    run(db, 'INSERT INTO benefit_entry(id, vintageId, kind, parcelId, jobRef, units, costKop, status, originalEntryId, effectiveAt) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?)', [reversalId, vintage.id, kind, entry.parcelId, entry.jobRef, 'reversed', entry.id, clockAt]);
    run(db, 'UPDATE allowance SET remaining = MIN(cap, remaining + 1), status = CASE WHEN remaining + 1 > 0 THEN \'available\' ELSE status END WHERE vintageId = ? AND kind = ?', [vintage.id, kind]);
    recordEvent(db, { type: 'benefit_reversed', actorId: actor.id, unitId: actor.householdId, subjectId: entry.id, occurrenceKey: `reverse-${entry.id}`, data: { amountKop: entry.costKop, periodId: vintage.id }, at: clockAt });
    return { entryId: reversalId, vintageId: vintage.id, kind, status: 'reversed', remaining: get(db, 'SELECT remaining FROM allowance WHERE vintageId = ? AND kind = ?', vintage.id, kind).remaining, amountKop: entry.costKop, storageEndsAt: kind === 'storage' ? iso(effect.previousStorageEndsAt) : null };
  }

  requireString(input.jobRef, 'jobRef', 1, 120);
  requireString(input.parcelId, 'parcelId', 1, 120);
  const parcel = get(db, 'SELECT * FROM parcel WHERE id = ? AND householdId = ?', input.parcelId, actor.householdId);
  if (!parcel || parcel.branchId !== 'branch-a' && parcel.branchId !== 'branch-b' && parcel.branchId !== 'branch-c') throw notFound('Подходящая синтетическая посылка не найдена');
  const everUsed = get(db, `SELECT * FROM benefit_entry WHERE parcelId = ? AND kind = ?
    AND (units > 0 OR (status = 'activated' AND vintageId = ?)) ORDER BY rowid DESC LIMIT 1`, parcel.id, kind, vintage.id);
  const completing = everUsed?.status === 'activated' && everUsed.vintageId === vintage.id && everUsed.jobRef === input.jobRef;
  if (completing && action === 'activate') return { entryId: everUsed.id, vintageId: vintage.id, kind, status: 'activated', remaining: allowance.remaining, amountKop: 0, storageEndsAt: null };
  if (everUsed && !completing) throw conflict('WINDOW_FINAL', 'Эта работа уже использовала льготу');
  const branch = get(db, 'SELECT * FROM branch WHERE id = ?', parcel.branchId);
  if (!verifiedBranchAt(branch, clockAt) || parcel.status !== 'arrived' || parcel.storageEndsAt <= clockAt
    || (kind === 'storage' && (parcel.eligibleExtensionDays < 1 || parcel.eligibleExtensionDays > 7))) {
    throw conflict('RIGHTS_DENIED', 'Посылка не подтверждает право на льготу');
  }
  if (allowance.remaining <= 0) throw conflict('CAP_EXHAUSTED', 'Льгота этого вида уже исчерпана в текущем vintage');

  const otherActivation = !completing && get(db, `SELECT 1 FROM benefit_entry a JOIN parcel p ON p.id = a.parcelId
    WHERE a.vintageId = ? AND a.kind = ? AND a.status = 'activated' AND p.status = 'arrived' AND p.storageEndsAt > ?
    AND NOT EXISTS (SELECT 1 FROM benefit_entry f WHERE f.vintageId = a.vintageId AND f.kind = a.kind AND f.parcelId = a.parcelId AND f.status = 'fulfilled')`,
  vintage.id, kind, clockAt);
  if (otherActivation) throw conflict('CAP_EXHAUSTED', 'Allowance has an active claim');

  if (kind === 'packaging') {
    const rate = get(db, `SELECT amountKop FROM price_row WHERE id = 'row-home-service-packaging' AND version = ?
      AND effectiveFrom <= ? AND (effectiveTo IS NULL OR effectiveTo > ?)`, sub.version, clockAt, clockAt);
    if (!rate || rate.amountKop < 200) throw conflict('OUT_OF_SCOPE_RATE', 'Packaging price does not cover the funded discount');
  }

  if (action === 'activate') {
    const entryId = randomId('benefit');
    run(db, 'INSERT INTO benefit_entry(id, vintageId, kind, parcelId, jobRef, units, costKop, status, originalEntryId, effectiveAt) VALUES (?, ?, ?, ?, ?, 0, 0, \'activated\', NULL, ?)', [entryId, vintage.id, kind, input.parcelId, input.jobRef, clockAt]);
    run(db, `UPDATE allowance SET status = 'active' WHERE vintageId = ? AND kind = ?`, [vintage.id, kind]);
    recordEvent(db, { type: 'benefit_activated', actorId: actor.id, unitId: actor.householdId, subjectId: entryId, occurrenceKey: `activate-${entryId}`, data: { periodId: vintage.id }, at: clockAt });
    return { entryId, vintageId: vintage.id, kind, status: 'activated', remaining: allowance.remaining, amountKop: 0, storageEndsAt: null };
  }

  if (allowance.status !== 'active' && allowance.status !== 'available') throw conflict('CAP_EXHAUSTED', 'Allowance недоступен');
  const rowId = kind === 'storage' ? 'row-home-storage-cost' : 'row-home-packaging';
  const cost = get(db, `SELECT amountKop FROM price_row WHERE id = ? AND version = ?
    AND effectiveFrom <= ? AND (effectiveTo IS NULL OR effectiveTo > ?)`, rowId, sub.version, clockAt, clockAt)?.amountKop;
  if (cost === undefined) throw conflict('OUT_OF_SCOPE_RATE', 'Missing fulfillment rate');
  if (cost > allowance.costCeilingKop) throw conflict('CAP_EXHAUSTED', 'Cost ceiling blocks fulfillment');
  const entryId = randomId('benefit');
  const storageEndsAt = kind === 'storage' ? addMoscowCalendarDays(parcel.storageEndsAt, parcel.eligibleExtensionDays) : null;
  run(db, "INSERT INTO benefit_entry VALUES (?, ?, ?, ?, ?, 1, ?, 'fulfilled', NULL, ?)", entryId, vintage.id, kind, parcel.id, input.jobRef, cost, clockAt);
  run(db, 'INSERT INTO benefit_effect VALUES (?, ?, ?, ?)', entryId, parcel.storageEndsAt, parcel.timeline, Number(kind === 'storage' && parcel.undoAvailable === 1));
  run(db, `UPDATE allowance SET remaining = remaining - 1, status = CASE WHEN remaining - 1 <= 0 THEN 'exhausted' ELSE 'available' END WHERE vintageId = ? AND kind = ? AND remaining > 0`, [vintage.id, kind]);
  if (kind === 'storage') {
    const timeline = [...JSON.parse(parcel.timeline), { at: iso(clockAt), status: 'storage_extended', label: 'Срок хранения продлён' }];
    run(db, 'UPDATE parcel SET storageEndsAt = ?, timeline = ? WHERE id = ?', storageEndsAt, JSON.stringify(timeline), parcel.id);
  }
  recordEvent(db, { type: 'benefit_redeemed', actorId: actor.id, unitId: actor.householdId, subjectId: entryId, occurrenceKey: `redeem-${entryId}`, data: { amountKop: cost, periodId: vintage.id }, at: clockAt });
  return { entryId, vintageId: vintage.id, kind, status: 'fulfilled', remaining: allowance.remaining - 1, amountKop: cost, storageEndsAt: storageEndsAt === null ? null : iso(storageEndsAt) };
}

function slotRemaining(db, slotId) {
  const slot = get(db, 'SELECT * FROM slot WHERE id = ?', slotId);
  if (!slot) return null;
  const used = get(db, `SELECT COUNT(*) AS count FROM reservation WHERE slotId = ? AND status IN ('booked','served','operator_miss','seller_fault')`, slotId).count;
  return { slot, remaining: slot.capacity - used };
}

export function postWindow(db, input, actor, clockAt) {
  exactFields(input, ['slotId', 'locationId', 'parcelId', 'jobRef', 'items', 'acceptOverage']);
  input = { locationId: null, parcelId: null, items: null, ...input };
  requireString(input.slotId, 'slotId', 1, 120);
  if ((input.locationId === null) === (input.parcelId === null)) throw badInput('locationId and parcelId are mutually exclusive and exactly one is required', { field: 'locationId/parcelId', rule: 'mutually_exclusive' });
  requireString(input.jobRef, 'jobRef', 1, 120);
  const slotInfo = slotRemaining(db, input.slotId);
  if (!slotInfo) throw notFound('Слот не найден');
  const { slot } = slotInfo;
  if (slot.startAt <= clockAt) throw conflict('OUT_OF_SCOPE_RATE', 'The requested window has already started');
  if (input.parcelId !== null) {
    if (!actor?.householdId) throw forbidden('Home reservation доступна только домохозяйству');
    if (input.items !== null || input.acceptOverage !== false) throw badInput('Home reservation requires items null and acceptOverage false', { field: 'items/acceptOverage', rule: 'home_shape' });
    requireString(input.parcelId, 'parcelId', 1, 120);
    const sub = firstLiveSubscription(db, actor.householdId, 'household', 'home');
    if (!sub) throw conflict('NOT_DUE', 'Нет активной подписки Home');
    const vintage = currentPaidPeriod(db, sub.id, clockAt);
    if (!vintage) throw conflict('NOT_DUE', 'Нет оплаченного vintage');
    if (!['home', 'both'].includes(slot.planScope)) throw conflict('OUT_OF_SCOPE_RATE', 'Слот не предназначен для Home');
    if (slot.startAt < vintage.startAt || slot.endAt > vintage.endAt) throw conflict('OUT_OF_SCOPE_RATE', 'Pickup booking must be fully contained in the earned period', { slotId: slot.id, periodId: vintage.id });
    const parcel = get(db, 'SELECT * FROM parcel WHERE id = ? AND householdId = ?', input.parcelId, actor.householdId);
    if (!parcel) throw notFound('Посылка не найдена в семье');
    if (get(db, "SELECT id FROM reservation WHERE ownerId = ? AND plan = 'home' AND (jobRef = ? OR parcelId = ?)", actor.householdId, input.jobRef, parcel.id)) throw conflict('WINDOW_FINAL', 'This pickup job or parcel was already booked');
    const branch = get(db, 'SELECT * FROM branch WHERE id = ?', parcel.branchId);
    if (parcel.status !== 'arrived' || parcel.branchId !== slot.branchId || !verifiedBranchAt(branch, slot.startAt) || parcel.storageEndsAt <= slot.startAt) throw conflict('RIGHTS_DENIED', 'Parcel is not eligible for this pickup window');
    const allowance = get(db, `SELECT * FROM allowance WHERE vintageId = ? AND kind = 'pickup'`, vintage.id);
    if (!allowance || allowance.remaining <= 0) throw conflict('CAP_EXHAUSTED', 'Pickup allowance исчерпан');
    if (slotInfo.remaining <= 0) throw conflict('CAPACITY_FULL', 'Слот заполнен');
    const reservationId = randomId('home-win');
    run(db, `INSERT INTO reservation(id, slotId, plan, ownerType, ownerId, subscriptionId, periodId, vintageId, jobRef, parcelId, locationId, items, priceRowId, amountKop, acceptOverage, status, actualAt, disposition, evidenceCode, createdAt, finalizedAt)
      VALUES (?, ?, 'home', 'household', ?, ?, ?, ?, ?, ?, NULL, NULL, 'row-home-pickup-cost', 0, 0, 'booked', NULL, NULL, NULL, ?, NULL)`, [reservationId, slot.id, actor.householdId, sub.id, vintage.id, vintage.id, input.jobRef, input.parcelId, clockAt]);
    run(db, `UPDATE allowance SET remaining = remaining - 1, status = CASE WHEN remaining - 1 <= 0 THEN 'exhausted' ELSE 'available' END WHERE vintageId = ? AND kind = 'pickup' AND remaining > 0`, [vintage.id]);
    run(db, 'INSERT INTO benefit_entry(id, vintageId, kind, parcelId, jobRef, units, costKop, status, originalEntryId, effectiveAt) VALUES (?, ?, \'pickup\', ?, ?, 1, 200, \'fulfilled\', NULL, ?)', [randomId('benefit-pickup'), vintage.id, input.parcelId, input.jobRef, clockAt]);
    return { id: reservationId, slotId: slot.id, periodId: vintage.id, status: 'booked', amountKop: 0, remaining: slotInfo.remaining - 1 };
  }

  if (!actor?.firmId || !['firm_owner', 'firm_operator'].includes(actor.role)) throw forbidden('Business reservation доступна владельцу или scoped operator');
  requireString(input.locationId, 'locationId', 1, 120);
  requireInt(input.items, 'items', 1, 1000);
  requireBool(input.acceptOverage, 'acceptOverage');
  const sub = firstLiveSubscription(db, actor.firmId, 'firm', 'business');
  if (!sub) throw conflict('NOT_DUE', 'Нет активной подписки Business');
  const period = currentPaidPeriod(db, sub.id, clockAt);
  if (!period) throw conflict('NOT_DUE', 'Нет оплаченного Business period');
  const location = firmLocation(db, actor.firmId, input.locationId);
  if (!location?.active || !purchasedLocations(db, sub.id).includes(location.id)) throw notFound('Локация не входит в оплаченный набор');
  const branch = get(db, 'SELECT * FROM branch WHERE id = ?', location.branchId);
  if (!verifiedBranchAt(branch, slot.startAt) || branch.territory !== 'fixture-moscow' || slot.branchId !== branch.id) throw conflict('OUT_OF_SCOPE_RATE', 'Слот не принадлежит выбранной локации');
  const firmGrant = get(db, 'SELECT authorized FROM firm_location WHERE firmId = ? AND locationId = ?', actor.firmId, location.id);
  if (!firmGrant || firmGrant.authorized !== 1) throw forbidden('Локация не авторизована для фирмы');
  if (actor.role === 'firm_operator') {
    const grant = get(db, 'SELECT * FROM firm_actor_location WHERE firmId = ? AND actorId = ? AND locationId = ?', actor.firmId, actor.id, location.id);
    if (!grant) throw forbidden('Оператор не имеет scoped grant на локацию');
  }
  if (!['business', 'both'].includes(slot.planScope)) throw conflict('OUT_OF_SCOPE_RATE', 'Слот не предназначен для Business');
  if (slot.startAt < period.startAt || slot.endAt > period.endAt) throw conflict('OUT_OF_SCOPE_RATE', 'Business commitment must be fully contained in the earned period');
  if (clockAt >= moscowCollectionCutoff(slot)) throw conflict('OUT_OF_SCOPE_RATE', 'Пропущен cutoff prior-day request');
  const priceRow = businessRateRow(db, sub.version, input.items, slot.startAt);
  if (!priceRow) throw conflict('OUT_OF_SCOPE_RATE', 'Количество вне настроенного диапазона 1–30 или тариф недействителен');
  const usedInPeriod = get(db, `SELECT COUNT(*) AS count FROM reservation WHERE periodId = ? AND locationId = ? AND plan = 'business' AND status != 'released'`, period.id, location.id).count;
  if (usedInPeriod >= location.collectionLimit && !input.acceptOverage) throw conflict('CAPACITY_FULL', 'Лимит collection requests исчерпан; требуется explicit overage acknowledgment', { used: usedInPeriod, limit: location.collectionLimit });
  if (slotInfo.remaining <= 0) throw conflict('CAPACITY_FULL', 'Слот заполнен');
  if (get(db, "SELECT id FROM reservation WHERE ownerId = ? AND plan = 'business' AND jobRef = ?", actor.firmId, input.jobRef)) throw conflict('WINDOW_FINAL', 'This collection job was already booked');
  assertInvoiceMeterHeadroom(db, period, priceRow.amountKop);
  const reservationId = randomId('win');
  run(db, `INSERT INTO reservation(id, slotId, plan, ownerType, ownerId, subscriptionId, periodId, vintageId, jobRef, parcelId, locationId, items, priceRowId, amountKop, acceptOverage, status, actualAt, disposition, evidenceCode, createdAt, finalizedAt)
    VALUES (?, ?, 'business', 'firm', ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, 'booked', NULL, NULL, NULL, ?, NULL)`, [reservationId, slot.id, actor.firmId, sub.id, period.id, input.jobRef, location.id, input.items, priceRow.id, priceRow.amountKop, input.acceptOverage ? 1 : 0, clockAt]);
  bindWindowEvidence(db, reservationId, slot.id);
  return { plan: 'business', id: reservationId, slotId: slot.id, periodId: period.id, status: 'booked', amountKop: priceRow.amountKop, remaining: slotInfo.remaining - 1 };
}

function assertInvoiceMeterHeadroom(db, period, nextAmountKop) {
  const billable = all(db, `SELECT amountKop FROM reservation WHERE periodId = ?
    AND plan = 'business' AND status IN ('booked', 'served', 'seller_fault')`, period.id);
  const maximum = billable.reduce((total, row) => total + BigInt(row.amountKop), BigInt(period.feeKop) + BigInt(nextAmountKop));
  if (maximum > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw conflict('INVOICE_OPEN', 'The booking would exceed the invoice amount range', { periodId: period.id, rule: 'safe_integer' });
  }
}

function bindWindowEvidence(db, reservationId, slotId) {
  const code = { 'slot-b10': 'fixture_outage', 'slot-b16': 'fixture_seller_access', 'slot-b19': 'fixture_force_majeure' }[slotId];
  if (code) run(db, 'INSERT INTO window_evidence VALUES (?, ?)', reservationId, code);
}

const EVIDENCE_FOR_DISPOSITION = {
  served: 'fixture_served',
  operator_miss: 'fixture_no_arrival',
  seller_fault: 'fixture_seller_access',
  declared_outage: 'fixture_outage',
  force_majeure: 'fixture_force_majeure'
};

function maybeIssueInvoice(db, invoiceId, clockAt) {
  const invoice = get(db, 'SELECT * FROM invoice WHERE id = ?', invoiceId);
  if (!invoice || invoice.status !== 'draft') return invoice;
  const period = get(db, 'SELECT * FROM period WHERE id = ?', invoice.periodId);
  const unresolved = get(db, `SELECT COUNT(*) AS count FROM reservation WHERE periodId = ? AND plan = 'business' AND status IN ('booked')`, invoice.periodId).count;
  if (period.endAt <= clockAt && unresolved === 0) {
    const total = invoiceTotal(db, invoiceId);
    const netDue = total - invoice.wrapperPaidKop;
    const payout = Math.max(0, -netDue);
    run(db, `UPDATE invoice SET status = 'issued', issuedAt = ?, totalKop = ?, simulatedPayoutKop = ? WHERE id = ? AND status = 'draft'`, [clockAt, total, payout, invoiceId]);
    recordEvent(db, { type: 'invoice_issued', unitId: invoice.firmId, subjectId: invoiceId, occurrenceKey: `issue-${invoiceId}`, data: { amountKop: total, periodId: invoice.periodId }, at: clockAt });
    return get(db, 'SELECT * FROM invoice WHERE id = ?', invoiceId);
  }
  run(db, `UPDATE invoice SET totalKop = ? WHERE id = ?`, [invoiceTotal(db, invoiceId), invoiceId]);
  return get(db, 'SELECT * FROM invoice WHERE id = ?', invoiceId);
}

function creditCounts(db, firmId, periodId, contractYear) {
  const periodCount = get(db, `SELECT COUNT(*) AS count FROM credit WHERE periodId = ? AND status = 'posted'`, periodId).count;
  const yearCount = get(db, `SELECT COUNT(*) AS count FROM credit c JOIN period p ON p.id = c.periodId JOIN subscription s ON s.id = p.subscriptionId WHERE s.ownerId = ? AND c.contractYear = ? AND c.status = 'posted'`, firmId, contractYear).count;
  return { periodCount, yearCount };
}

export function resolveWindow(db, reservationId, input, actor, clockAt) {
  exactFields(input, ['disposition', 'actualAt', 'evidenceCode']);
  if (actor?.role !== 'post_admin') throw forbidden('Resolve доступен только post_admin');
  const disposition = requireEnum(input.disposition, 'disposition', ['served', 'operator_miss', 'seller_fault', 'declared_outage', 'force_majeure']);
  const evidenceCode = requireEnum(input.evidenceCode, 'evidenceCode', ['fixture_served', 'fixture_no_arrival', 'fixture_seller_access', 'fixture_outage', 'fixture_force_majeure']);
  if (EVIDENCE_FOR_DISPOSITION[disposition] !== evidenceCode) throw badInput('evidenceCode does not match disposition', { field: 'evidenceCode', rule: 'evidence_disposition_match' });
  const reservation = get(db, 'SELECT * FROM reservation WHERE id = ?', reservationId);
  if (!reservation) throw notFound('Бронирование не найдено');
  const slot = get(db, 'SELECT * FROM slot WHERE id = ?', reservation.slotId);
  const actualAt = input.actualAt === null ? null : parseIso(input.actualAt, 'actualAt');
  if (input.actualAt !== null && !Number.isFinite(actualAt)) throw badInput('actualAt must be ISO time or null', { field: 'actualAt', rule: 'iso8601' });
  if (reservation.status !== 'booked') {
    if (reservation.disposition === disposition && reservation.evidenceCode === evidenceCode && (reservation.actualAt ?? null) === actualAt) {
      const saved = get(db, 'SELECT response FROM window_result WHERE reservationId = ?', reservation.id);
      return saved ? JSON.parse(saved.response) : resolutionOutput(db, reservation.id);
    }
    throw conflict('WINDOW_FINAL', 'Финализированное окно нельзя изменить конфликтующим отчётом', { windowId: reservationId, disposition: reservation.disposition });
  }
  if (disposition === 'served') {
    if (actualAt === null || actualAt < slot.startAt || actualAt >= slot.endAt || actualAt > clockAt) {
      throw badInput('served requires actualAt inside [start,end) and at/before fixture clock', { field: 'actualAt', rule: 'served_window' });
    }
  }
  if (disposition === 'operator_miss') {
    if (clockAt < slot.endAt) throw conflict('NOT_DUE', 'Operator miss cannot be final before window end');
    if (actualAt !== null && (actualAt < slot.endAt || actualAt > clockAt)) throw badInput('operator miss actualAt must be null or late, at/before fixture clock', { field: 'actualAt', rule: 'late_or_null' });
  }
  if (['seller_fault', 'declared_outage', 'force_majeure'].includes(disposition) && clockAt < slot.endAt) {
    throw conflict('NOT_DUE', 'Excluded outcome cannot be finalized before window end in this fixture');
  }

  if (['seller_fault', 'declared_outage', 'force_majeure'].includes(disposition) && !get(db, 'SELECT 1 FROM window_evidence WHERE reservationId = ? AND evidenceCode = ?', reservationId, evidenceCode)) {
    throw badInput('No matching evidence for this booking', { field: 'evidenceCode', rule: 'booking_evidence' });
  }
  if (actualAt !== null && actualAt > clockAt) throw badInput('Observation is after the fixture clock', { field: 'actualAt', rule: 'clock' });
  run(db, 'UPDATE reservation SET status = ?, disposition = ?, evidenceCode = ?, actualAt = ?, finalizedAt = ? WHERE id = ?', [disposition, disposition, evidenceCode, actualAt, clockAt, reservationId]);
  recordEvent(db, { type: 'window_finalized', actorId: actor.id, unitId: reservation.ownerId, subjectId: reservationId, occurrenceKey: `final-${reservationId}`, data: { reasonCode: evidenceCode, periodId: reservation.periodId }, at: clockAt });

  let creditOutput = null;
  let invoiceId = null;
  let invoiceTotalKop = null;
  let chargeKop = 0;
  if (reservation.plan === 'business') {
    const invoice = get(db, 'SELECT * FROM invoice WHERE firmId = ? AND periodId = ?', reservation.ownerId, reservation.periodId);
    if (!invoice) throw notFound('Invoice для периода не найден');
    invoiceId = invoice.id;
    if (invoice.status === 'issued') throw conflict('WINDOW_FINAL', 'Issued invoice lines are immutable');
    if (disposition === 'served' || disposition === 'seller_fault') {
      chargeKop = reservation.amountKop;
      run(db, 'INSERT INTO invoice_line(id, invoiceId, type, locationId, amountKop, originType, originId, priceRowId) VALUES (?, ?, \'meter\', ?, ?, \'reservation\', ?, ?)', [randomId('line'), invoice.id, reservation.locationId, reservation.amountKop, reservation.id, reservation.priceRowId]);
    }
    if (disposition === 'operator_miss') {
      const counts = creditCounts(db, reservation.ownerId, reservation.periodId, contractYearForPeriod(db, reservation.periodId));
      const contractYear = contractYearForPeriod(db, reservation.periodId);
      const canPost = counts.periodCount < 2 && counts.yearCount < 12;
      const creditId = reservation.id === 'win-a20' ? 'credit-a20' : `credit-${reservation.id}`;
      run(db, 'INSERT INTO credit(id, reservationId, amountKop, status, periodId, contractYear, reason, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [creditId, reservation.id, canPost ? 50000 : 0, canPost ? 'posted' : 'cap_exhausted', reservation.periodId, contractYear, evidenceCode, clockAt]);
      if (canPost) {
        run(db, 'INSERT INTO invoice_line(id, invoiceId, type, locationId, amountKop, originType, originId, priceRowId) VALUES (?, ?, \'credit\', ?, ?, \'credit\', ?, NULL)', [randomId('line'), invoice.id, reservation.locationId, -50000, creditId]);
        creditOutput = { id: creditId, amountKop: 50000, status: 'posted' };
        recordEvent(db, { type: 'credit_posted', actorId: actor.id, unitId: reservation.ownerId, subjectId: creditId, occurrenceKey: `credit-${reservation.id}`, data: { amountKop: 50000, periodId: reservation.periodId, reasonCode: evidenceCode }, at: clockAt });
      } else {
        creditOutput = { id: creditId, amountKop: 0, status: 'cap_exhausted' };
      }
    }
    const updatedInvoice = maybeIssueInvoice(db, invoice.id, clockAt);
    invoiceTotalKop = updatedInvoice.totalKop;
  } else if (disposition === 'operator_miss') {
    run(db, 'INSERT INTO home_remedy_payout VALUES (?, ?, 600, ?)', reservation.id, reservation.periodId, clockAt);
    run(db, "UPDATE allowance SET remaining = 0, status = 'exhausted' WHERE vintageId = ? AND kind = 'remedy' AND remaining > 0", reservation.periodId);
    const entryId = randomId('benefit-remedy');
    run(db, 'INSERT INTO benefit_entry(id, vintageId, kind, parcelId, jobRef, units, costKop, status, originalEntryId, effectiveAt) VALUES (?, ?, \'remedy\', ?, ?, 1, 600, \'fulfilled\', NULL, ?)', [entryId, reservation.vintageId, reservation.parcelId, reservation.jobRef, clockAt]);
    creditOutput = { id: entryId, amountKop: 600, status: 'posted' };
    recordEvent(db, { type: 'credit_posted', actorId: actor.id, unitId: reservation.ownerId, subjectId: entryId, occurrenceKey: `remedy-${reservation.id}`, data: { amountKop: 600, periodId: reservation.periodId, reasonCode: evidenceCode }, at: clockAt });
  }
  if (reservation.plan === 'home') {
    if (disposition === 'served') {
      const parcel = get(db, 'SELECT id,timeline FROM parcel WHERE id = ? AND householdId = ?', reservation.parcelId, reservation.ownerId);
      const timeline = [...JSON.parse(parcel.timeline), { at: iso(actualAt), status: 'picked_up', label: 'Посылка получена' }];
      run(db, "UPDATE parcel SET status = 'picked_up', timeline = ? WHERE id = ?", JSON.stringify(timeline), parcel.id);
    }
    run(db, 'UPDATE home_remedy_hold SET settledAt = ? WHERE reservationId = ? AND settledAt IS NULL', clockAt, reservationId);
    const hold = get(db, "SELECT id FROM subsidy_entry WHERE type = 'remedy_encumbrance' AND referenceId = ?", reservationId);
    if (hold) run(db, "INSERT INTO subsidy_entry VALUES (?, ?, ?, 'remedy_settled', 600, ?, ?)", randomId('subsidy-settle'), reservation.ownerId, reservation.periodId, reservationId, clockAt);
  }
  const result = { id: reservationId, disposition, chargeKop, credit: creditOutput, invoiceId, invoiceTotalKop,
    remainingCredits: remainingCredits(db, reservation) };
  run(db, 'INSERT INTO window_result VALUES (?, ?)', reservationId, JSON.stringify(result));
  return result;
}

function contractYearForPeriod(db, periodId) {
  return get(db, 'SELECT contractYear FROM period WHERE id = ?', periodId).contractYear;
}

function remainingCredits(db, reservation) {
  if (reservation.plan === 'home') return { period: null, contractYear: null };
  const year = contractYearForPeriod(db, reservation.periodId);
  const counts = creditCounts(db, reservation.ownerId, reservation.periodId, year);
  return { period: Math.max(0, 2 - counts.periodCount), contractYear: Math.max(0, 12 - counts.yearCount) };
}

function resolutionOutput(db, reservationId) {
  const reservation = get(db, 'SELECT * FROM reservation WHERE id = ?', reservationId);
  const credit = get(db, 'SELECT * FROM credit WHERE reservationId = ?', reservationId);
  const invoice = reservation.plan === 'business' ? get(db, 'SELECT * FROM invoice WHERE firmId = ? AND periodId = ?', reservation.ownerId, reservation.periodId) : null;
  const remedy = reservation.plan === 'home' ? get(db, `SELECT * FROM benefit_entry WHERE vintageId = ? AND kind = 'remedy' AND jobRef = ? ORDER BY effectiveAt DESC LIMIT 1`, reservation.vintageId, reservation.jobRef) : null;
  return {
    id: reservation.id,
    disposition: reservation.disposition,
    chargeKop: ['served', 'seller_fault'].includes(reservation.disposition) ? reservation.amountKop : 0,
    credit: credit ? { id: credit.id, amountKop: credit.amountKop, status: credit.status } : remedy ? { id: remedy.id, amountKop: 600, status: 'posted' } : null,
    invoiceId: invoice?.id ?? null,
    invoiceTotalKop: invoice?.totalKop ?? null,
    remainingCredits: remainingCredits(db, reservation)
  };
}

function closePaidPeriods(db, at) {
  const ended = all(db, `SELECT p.*, s.ownerType, s.ownerId FROM period p JOIN subscription s ON s.id = p.subscriptionId
    WHERE p.endAt <= ? AND p.vintageStatus = 'open' ORDER BY p.endAt, p.id`, at);
  for (const period of ended) {
    if (period.ownerType === 'household') {
      run(db, `INSERT OR IGNORE INTO home_remedy_hold SELECT id, periodId, 600, ?, NULL
        FROM reservation WHERE plan = 'home' AND status = 'booked' AND vintageId = ?`, period.endAt, period.id);
      releaseSubsidyIfOpen(db, period.id, period.ownerId, period.endAt);
    }
    run(db, "UPDATE period SET vintageStatus = 'closed' WHERE id = ?", period.id);
    run(db, "UPDATE allowance SET status = 'void', remaining = 0 WHERE vintageId = ?", period.id);
    run(db, `UPDATE benefit_entry AS a SET status = 'void' WHERE vintageId = ? AND status = 'activated'
      AND NOT EXISTS (SELECT 1 FROM benefit_entry f WHERE f.vintageId = a.vintageId AND f.kind = a.kind AND f.parcelId = a.parcelId AND f.status = 'fulfilled')`, period.id);
  }
  for (const invoice of all(db, "SELECT id FROM invoice WHERE status = 'draft' ORDER BY id")) maybeIssueInvoice(db, invoice.id, at);
}

export function processClock(db, newAt) {
  const current = get(db, 'SELECT at FROM clock_state WHERE id = 1').at;
  if (!Number.isSafeInteger(newAt) || newAt <= current) throw badInput('clock may only advance monotonically', { field: 'to', rule: 'monotonic', clockAt: iso(current) });
  const transitions = [];
  while (true) {
    const schedule = all(db, "SELECT * FROM subscription WHERE status IN ('active','paused','grace')").map((sub) => ({
      sub, at: sub.cancelAt ?? (sub.status === 'grace' ? addMoscowCalendarDays(sub.nextDueAt, 7) + 1 : sub.nextDueAt)
    })).filter(({ at }) => at <= newAt).sort((a, b) => a.at - b.at || Number(a.sub.cancelAt === null) - Number(b.sub.cancelAt === null) || a.sub.id.localeCompare(b.sub.id));
    if (!schedule.length) break;
    const { sub, at } = schedule[0];
    closePaidPeriods(db, at);
    if (sub.cancelAt !== null || sub.status === 'grace') {
      const canceled = sub.cancelAt !== null;
      run(db, "UPDATE subscription SET status = ?, pauseOrdinals = '[]', pauseLength = NULL, pauseStartOrdinal = NULL, updatedAt = ? WHERE id = ?", canceled ? 'canceled' : 'expired', at, sub.id);
      const type = canceled ? 'cancel_effective' : 'expired';
      transitions.push({ type, id: sub.id, at: iso(at) });
      recordEvent(db, { type, unitId: sub.ownerId, subjectId: sub.id, occurrenceKey: `${canceled ? 'cancel-effective' : 'expiry'}-${sub.id}`, at });
      continue;
    }
    const ordinal = calendarOrdinal(sub.startAt, at);
    const pending = JSON.parse(sub.pauseOrdinals);
    if (pending.includes(ordinal)) {
      run(db, 'INSERT INTO skipped_ordinal VALUES (?, ?)', sub.id, ordinal);
      const remaining = pending.filter((skip) => skip !== ordinal);
      run(db, `UPDATE subscription SET status = 'paused', pauseOrdinals = ?, pauseLength = ?, pauseStartOrdinal = ?,
        nextDueAt = ?, updatedAt = ? WHERE id = ?`, JSON.stringify(remaining), remaining.length || null,
      remaining[0] ?? null, periodBoundary(sub, ordinal), at, sub.id);
      transitions.push({ type: 'pause_skipped', id: sub.id, at: iso(at) });
      recordEvent(db, { type: 'pause_started', unitId: sub.ownerId, subjectId: sub.id, occurrenceKey: `pause-ordinal-${sub.id}-${ordinal}`, at });
      continue;
    }
    if (sub.status === 'paused') recordEvent(db, { type: 'pause_ended', unitId: sub.ownerId, subjectId: sub.id, occurrenceKey: `resume-${sub.id}-${at}`, at });
    recordEvent(db, { type: 'renewal_due', unitId: sub.ownerId, subjectId: sub.id, occurrenceKey: `due-${sub.id}-${ordinal}`, at });
    const book = currentPriceBook(db, at);
    if (sub.recurringConsent === 1 && book?.version === sub.version) {
      try {
        const opened = renewPeriod(db, sub, at, book);
        transitions.push({ type: 'renewal_simulated', id: opened.paymentId, at: iso(at) });
        continue;
      } catch (error) {
        if (!['SUBSIDY_LIMIT', 'RIGHTS_DENIED'].includes(error.code)) throw error;
      }
    }
    run(db, "UPDATE subscription SET status = 'grace', pauseOrdinals = '[]', pauseLength = NULL, pauseStartOrdinal = NULL, updatedAt = ? WHERE id = ?", at, sub.id);
    transitions.push({ type: 'grace_started', id: sub.id, at: iso(at) });
  }
  closePaidPeriods(db, newAt);
  setClock(db, newAt);
  return { clockAt: iso(newAt), transitions };
}

export { catalogView, companyView, familyView, homeView, invoiceView, postReturn, publishCatalog, reportView,
  updateFirmUser, updateLocationLimit } from './commercial-views.js';
