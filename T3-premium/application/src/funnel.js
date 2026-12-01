import { all, get } from './db.js';
import { DAY_MS, badInput, iso } from './util.js';

function dayIndex(assignedAt, at) {
  return Math.floor((at - assignedAt) / DAY_MS);
}

function readData(event) {
  try { return JSON.parse(event.dataJson); } catch { return {}; }
}

export function computeFunnel(db, { experimentId = 'g3-reconstructed-six', cycle = 'cycle-1', asOf }) {
  const demo = experimentId === 'demo-census';
  const cutoffMs = asOf ? Date.parse(asOf) : demo ? get(db, 'SELECT at FROM clock_state WHERE id = 1').at : Date.parse('2026-03-22T00:00:00.000Z');
  if (!Number.isFinite(cutoffMs)) throw badInput('asOf must be ISO time', { field: 'asOf', rule: 'iso8601' });
  const assignments = all(db, 'SELECT * FROM assignment WHERE experimentId = ? AND cycle = ? AND assignedAt <= ? AND source = ? ORDER BY unitId', experimentId, cycle, cutoffMs, demo ? 'demo' : 'historical_fixture');
  if (!assignments.length) {
    return {
      assigned: 0, exposed: 0, termsViewed: 0, started: 0, simulatedPays: 0, simulatedRenewals: 0,
      grossBuyers: null, netBuyers: null, grossBuyersExposed: null, netBuyersExposed: null,
      mature: null, onTime: null, late: null, canceled: 0, paused: 0, activated: 0, redeemed: 0,
      failedInvites: 0, anonymousExposures: 0, anonymousExposureSessions: 0, source: { experimentId, cycle, label: 'no fixture rows', realSettlement: null }
    };
  }
  const unitMap = new Map(assignments.map((assignment) => [assignment.unitId, assignment]));
  const accepted = all(db, `SELECT * FROM event WHERE cycle = ? AND source = ? AND occurredAt <= ? AND recordedAt <= ?
    ORDER BY occurredAt, eventId`, cycle, demo ? 'demo' : 'historical_fixture', cutoffMs, cutoffMs).filter((event) => {
    const assignment = unitMap.get(event.unitId);
    return assignment && event.assignmentId === `${experimentId}:${event.unitId}:${cycle}` &&
      event.arm === assignment.arm && event.occurredAt >= assignment.assignedAt;
  });
  const byUnit = new Map();
  for (const event of accepted) {
    if (!byUnit.has(event.unitId)) byUnit.set(event.unitId, []);
    byUnit.get(event.unitId).push(event);
  }

  let exposed = 0;
  let termsViewed = 0;
  let started = 0;
  let grossBuyers = 0;
  let netBuyers = 0;
  let grossBuyersExposed = 0;
  let netBuyersExposed = 0;
  let mature = 0;
  let onTime = 0;
  let late = 0;
  let canceled = 0;
  let paused = 0;
  let activated = 0;
  let redeemed = 0;
  let failedInvites = 0;
  let simulatedPays = 0;
  let simulatedRenewals = 0;
  let day90Renewed = 0;
  let day90Mature = 0;

  for (const assignment of assignments) {
    const unitEvents = byUnit.get(assignment.unitId) ?? [];
    const in30 = unitEvents.filter((event) => dayIndex(assignment.assignedAt, event.occurredAt) >= 0 && dayIndex(assignment.assignedAt, event.occurredAt) <= 30);
    const renders = in30.filter((event) => event.type === 'offer_rendered');
    const starts = in30.filter((event) => event.type === 'checkout_started');
    if (renders.length) exposed += 1;
    if (in30.some((event) => event.type === 'terms_viewed')) termsViewed += 1;
    if (starts.length) started += 1;
    if (unitEvents.some((event) => event.type === 'invite_failed')) failedInvites += 1;
    if (unitEvents.some((event) => event.type === 'payment_simulated')) simulatedPays += 1;
    if (unitEvents.some((event) => event.type === 'renewal_simulated')) simulatedRenewals += 1;
    if (unitEvents.some((event) => event.type === 'benefit_activated')) activated += 1;
    if (unitEvents.some((event) => event.type === 'benefit_redeemed')) redeemed += 1;
    if (unitEvents.some((event) => event.type === 'cancel_requested')) canceled += 1;
    if (unitEvents.some((event) => event.type === 'pause_started')) paused += 1;

    if (demo) continue;
    const paymentEvents = in30.filter((event) => event.type === 'payment_settled');
    const firstByPayment = new Map();
    for (const event of paymentEvents) {
      const data = readData(event);
      const paymentId = data.paymentId;
      if (typeof paymentId !== 'string' || !paymentId) continue;
      if (!firstByPayment.has(paymentId) || event.occurredAt < firstByPayment.get(paymentId).occurredAt) firstByPayment.set(paymentId, event);
    }
    const firstPayments = [...firstByPayment.values()].filter((event) => readData(event).firstPayment !== false).sort((a, b) => a.occurredAt - b.occurredAt);
    const first = firstPayments[0];
    if (!first) continue;
    grossBuyers += 1;
    const firstData = readData(first);
    const firstPaymentId = firstData.paymentId ?? first.subjectId;
    const renderedBeforeSettlement = renders.some((event) => event.occurredAt <= first.occurredAt);
    if (renderedBeforeSettlement) grossBuyersExposed += 1;
    const fullRefund = unitEvents.some((event) => {
      if (event.type !== 'refund_settled' || event.occurredAt > cutoffMs) return false;
      const data = readData(event);
      return data.paymentId === firstPaymentId && data.fullRefund === true && event.occurredAt >= first.occurredAt;
    });
    if (!fullRefund) {
      netBuyers += 1;
      if (renderedBeforeSettlement) netBuyersExposed += 1;
    }
    const paidDay = dayIndex(assignment.assignedAt, first.occurredAt);
    const dueDay = Number.isSafeInteger(firstData.dueDay) ? firstData.dueDay : paidDay + 30;
    const cutoffDay = dayIndex(assignment.assignedAt, cutoffMs);
    const renewals = unitEvents.filter((event) => {
      if (event.type !== 'renewal_settled' || dayIndex(assignment.assignedAt, event.occurredAt) < dueDay) return false;
      const data = readData(event);
      return data.firstPaymentId === firstPaymentId && data.dueDay === dueDay;
    });
    if (cutoffDay >= paidDay + 90) {
      day90Mature += 1;
      if (renewals.some((event) => dayIndex(assignment.assignedAt, event.occurredAt) <= paidDay + 90)) day90Renewed += 1;
    }
    if (dueDay + 7 <= cutoffDay) {
      mature += 1;
      const timely = renewals.find((event) => {
        const day = dayIndex(assignment.assignedAt, event.occurredAt);
        return day >= dueDay && day <= dueDay + 7;
      });
      if (timely) {
        onTime += 1;
      } else if (renewals.some((event) => dayIndex(assignment.assignedAt, event.occurredAt) > dueDay + 7)) {
        late += 1;
      }
    }
  }

  const anonymousExposureRow = demo ? get(db, `SELECT COUNT(*) AS events, COUNT(DISTINCT subjectId) AS sessions FROM event
    WHERE source = 'demo' AND cycle = 'demo' AND unitId IS NULL AND subjectId LIKE 'anon-%' AND type = 'offer_rendered' AND occurredAt <= ?`, cutoffMs) : null;

  return {
    assigned: assignments.length,
    exposed,
    termsViewed,
    started,
    simulatedPays,
    simulatedRenewals,
    grossBuyers: demo ? null : grossBuyers,
    netBuyers: demo ? null : netBuyers,
    grossBuyersExposed: demo ? null : grossBuyersExposed,
    netBuyersExposed: demo ? null : netBuyersExposed,
    mature: demo ? null : mature,
    onTime: demo ? null : onTime,
    late: demo ? null : late,
    canceled,
    paused,
    activated,
    redeemed,
    failedInvites,
    anonymousExposures: anonymousExposureRow?.events ?? null,
    anonymousExposureSessions: anonymousExposureRow?.sessions ?? null,
    day90: demo ? null : { mature: day90Mature, renewed: day90Renewed },
    source: {
      experimentId,
      cycle,
      asOf: iso(cutoffMs),
      label: demo ? 'synthetic fixture census' : experimentId === 'g3-reconstructed-six' ? 'reconstructed synthetic regression' : 'historical synthetic replay',
      realSettlement: demo ? null : 'historical_fixture',
      demoSettlementNote: 'Demo payment_simulated and renewal_simulated never enter settlement metrics.'
    }
  };
}

export function expectedSixUnitFunnel() {
  return { assigned: 6, exposed: 5, started: 4, grossBuyers: 3, netBuyers: 2, grossBuyersExposed: 3, netBuyersExposed: 2, mature: 3, onTime: 1, late: 1, canceled: 1, activated: 1, redeemed: 1, failedInvites: 1 };
}
