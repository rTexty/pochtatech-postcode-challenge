// Personalized membership optimizer (KF-T3-03).
// Compares free / one-time / start / family trajectories over a horizon using
// integer kopecks only. It never invents postal tariffs: every covered event
// carries a caller-declared ordinary counterfactual cost (outsideKop), and an
// optional assumption-labeled rateCard only annotates parcel events with a
// 308-п dimensional-weight tariff estimate.

import { randomId, canonicalize, sha256, requireInt, badInput, requireEnum, requireObject, exactFields, conflict, iso } from '../util.js';
import { run } from '../db.js';
import {
  BREAKTHROUGH_SCENARIO, CONSUMER_CATALOG_VERSION, BREAKTHROUGH_PLANS,
  billableWeightGrams, EARLY_ACTIVATION_COPAY_KOP,
  TOKEN_MILLI_PER_SERVICE, TOKEN_MILLI_PER_START_PERIOD, TOKEN_MILLI_PER_FAMILY_PERIOD,
  C2C_ACCESS_PRICE_KOP, QUOTE_TTL_MS
} from './catalog.js';

const EVENT_KINDS = ['postcard', 'care_visit', 'storage_extension', 'forwarding', 'c2c_session', 'ordinary_shipment'];
const PLAN_IDS = ['free', 'once', 'start', 'family'];
const SERVICES_PER_TOKEN = TOKEN_MILLI_PER_SERVICE; // 3000 milli = 1 physical service

function normalizeEvents(rawEvents, horizonMonths) {
  if (!Array.isArray(rawEvents) || rawEvents.length === 0 || rawEvents.length > 100) {
    throw badInput('events must be a non-empty array of at most 100 items', { field: 'events', rule: 'array_bounds' });
  }
  return rawEvents.map((event, index) => {
    const field = `events[${index}]`;
    requireObject(event);
    exactFields(event, ['month', 'kind', 'outsideKop', 'parcel', 'label']);
    const month = requireInt(event.month, `${field}.month`, 1, horizonMonths);
    const kind = requireEnum(event.kind, `${field}.kind`, EVENT_KINDS);
    const outsideKop = requireInt(event.outsideKop, `${field}.outsideKop`, 0, 100000000);
    let parcel = null;
    if (event.parcel !== undefined && event.parcel !== null) {
      requireObject(event.parcel);
      exactFields(event.parcel, ['weightGrams', 'dimsCm']);
      const weightGrams = requireInt(event.parcel.weightGrams, `${field}.parcel.weightGrams`, 1, 100000000);
      const dimsCm = event.parcel.dimsCm ?? null;
      const billable = billableWeightGrams(weightGrams, dimsCm);
      parcel = {
        weightGrams, dimsCm, billableWeightGrams: billable,
        volumeCm3: dimsCm ? dimsCm[0] * dimsCm[1] * dimsCm[2] : null,
        dimensionalWeightApplied: dimsCm ? billable > weightGrams : false,
      };
    }
    const label = typeof event.label === 'string' ? event.label.slice(0, 120) : null;
    return { index, month, kind, outsideKop, parcel, label };
  });
}

// Per-month vesting simulation for recurring plans.
// Returns { covered, uncoveredOrdinary, earlyCopayKop, c2cAccessCount }.
function simulateRecurring(planId, events, horizonMonths) {
  const vestPerMonth = planId === 'family' ? TOKEN_MILLI_PER_FAMILY_PERIOD : TOKEN_MILLI_PER_START_PERIOD;
  const byMonth = new Map();
  for (const e of events) {
    if (!byMonth.has(e.month)) byMonth.set(e.month, []);
    byMonth.get(e.month).push(e);
  }
  let balance = 0;
  let earlyUsed = false;
  let earlyCopayKop = 0;
  const covered = [];
  const uncovered = [];
  const monthlyCaps = { care_visit: planId === 'family' ? 1 : 0, c2c_session: planId === 'family' ? 1 : 0 };
  const usedThisMonth = new Map();

  for (let month = 1; month <= horizonMonths; month += 1) {
    balance += vestPerMonth;
    usedThisMonth.clear();
    for (const event of byMonth.get(month) ?? []) {
      let coveredNow = false;
      let note = null;
      if (event.kind === 'postcard') {
        if (balance >= SERVICES_PER_TOKEN) { balance -= SERVICES_PER_TOKEN; coveredNow = true; }
        else if (planId === 'start' && !earlyUsed) {
          earlyUsed = true; earlyCopayKop = EARLY_ACTIVATION_COPAY_KOP; balance = 0; coveredNow = true; note = 'досрочная активация +30 ₽';
        } else { note = 'токены не накоплены — обычный тариф'; }
      } else if (event.kind === 'care_visit') {
        const used = usedThisMonth.get('care_visit') ?? 0;
        if (used < monthlyCaps.care_visit) { usedThisMonth.set('care_visit', used + 1); coveredNow = true; }
        else note = 'месячный лимит визитов исчерпан';
      } else if (event.kind === 'c2c_session') {
        const used = usedThisMonth.get('c2c_session') ?? 0;
        if (used < monthlyCaps.c2c_session) { usedThisMonth.set('c2c_session', used + 1); coveredNow = true; }
        // start/free/once: handled as c2cAccessCount or ordinary below
      }
      if (coveredNow) covered.push({ ...event, planNote: note ?? 'включено в тариф' });
      else uncovered.push({ ...event, planNote: note ?? 'оплачивается обычным тарифом' });
    }
  }
  // c2c sessions not covered by family rights become 99 ₽ one-time accesses on start,
  // ordinary cost on free/once.
  const c2cAccessCount = planId === 'start'
    ? uncovered.filter((e) => e.kind === 'c2c_session').length
    : 0;
  return { covered, uncovered, earlyCopayKop, c2cAccessCount };
}

function evaluatePlan(planId, events, horizonMonths) {
  const covered = [];
  const uncovered = [];
  let earlyCopayKop = 0;
  let c2cAccessCount = 0;
  let onceUsed = { storage_extension: false, forwarding: false };

  if (planId === 'free') {
    uncovered.push(...events);
  } else if (planId === 'once') {
    for (const event of events) {
      if ((event.kind === 'storage_extension' || event.kind === 'forwarding') && !onceUsed[event.kind]) {
        onceUsed[event.kind] = true;
        covered.push({ ...event, planNote: 'включено в разовый пакет' });
      } else {
        uncovered.push({ ...event, planNote: 'оплачивается обычным тарифом' });
      }
    }
  } else {
    const sim = simulateRecurring(planId, events, horizonMonths);
    covered.push(...sim.covered);
    uncovered.push(...sim.uncovered.filter((e) => !(planId === 'start' && e.kind === 'c2c_session')));
    earlyCopayKop = sim.earlyCopayKop;
    c2cAccessCount = sim.c2cAccessCount;
  }

  const coveredKop = covered.reduce((s, e) => s + e.outsideKop, 0);
  const uncoveredOrdinaryKop = uncovered.reduce((s, e) => s + e.outsideKop, 0);
  return { covered, uncovered, coveredKop, uncoveredOrdinaryKop, earlyCopayKop, c2cAccessCount };
}

function optionTotals(planId, evaluation, horizonMonths) {
  const plan = BREAKTHROUGH_PLANS.find((p) => p.id === planId);
  const recurringKop = plan.recurring ? plan.priceKop * horizonMonths : 0;
  const oneTimeKop = planId === 'once' ? plan.priceKop : 0;
  const c2cExtraKop = evaluation.c2cAccessCount * C2C_ACCESS_PRICE_KOP;
  const totalKop = recurringKop + oneTimeKop + evaluation.earlyCopayKop + c2cExtraKop + evaluation.uncoveredOrdinaryKop;
  return {
    id: planId,
    name: plan.name,
    recurringKop,
    oneTimeKop,
    earlyActivationCopayKop: evaluation.earlyCopayKop,
    c2cAccessKop: c2cExtraKop,
    uncoveredOrdinaryKop: evaluation.uncoveredOrdinaryKop,
    coveredBenefitKop: evaluation.coveredKop,
    totalKop,
    detail: plan.detail,
    evidenceClass: 'design',
  };
}

export function computeMembershipQuote(input, clockAt) {
  requireObject(input);
  exactFields(input, ['scenarioKey', 'horizonMonths', 'events', 'rateCard']);
  const scenarioKey = input.scenarioKey ?? BREAKTHROUGH_SCENARIO;
  if (scenarioKey !== BREAKTHROUGH_SCENARIO) {
    throw conflict('SCENARIO_MISMATCH', 'membership quotes support only breakthrough-2026-12-demo; adjudicated tariffs use legacy quote endpoints', { scenarioKey });
  }
  const horizonMonths = input.horizonMonths === undefined ? 12 : requireInt(input.horizonMonths, 'horizonMonths', 1, 12);
  const events = normalizeEvents(input.events, horizonMonths);

  let rateCard = null;
  if (input.rateCard !== undefined && input.rateCard !== null) {
    requireObject(input.rateCard);
    exactFields(input.rateCard, ['baseKop', 'perKgKop', 'minKop', 'label']);
    rateCard = {
      baseKop: requireInt(input.rateCard.baseKop, 'rateCard.baseKop', 0, 100000000),
      perKgKop: requireInt(input.rateCard.perKgKop, 'rateCard.perKgKop', 0, 100000000),
      minKop: requireInt(input.rateCard.minKop, 'rateCard.minKop', 0, 100000000),
      label: typeof input.rateCard.label === 'string' ? input.rateCard.label.slice(0, 120) : 'assumption',
    };
  }

  const annotatedEvents = events.map((event) => {
    if (!event.parcel) return event;
    let estimatedTariffKop = null;
    if (rateCard) {
      const product = event.parcel.billableWeightGrams * rateCard.perKgKop;
      estimatedTariffKop = Math.max(rateCard.minKop, rateCard.baseKop + Math.floor(product / 1000) + (product % 1000 * 2 >= 1000 ? 1 : 0));
    }
    return { ...event, estimatedTariffKop, tariffEvidence: rateCard ? 'assumption' : null };
  });

  const evaluations = Object.fromEntries(PLAN_IDS.map((id) => [id, evaluatePlan(id, annotatedEvents, horizonMonths)]));
  const options = PLAN_IDS.map((id) => optionTotals(id, evaluations[id], horizonMonths));

  const cashFlow = [];
  for (let month = 1; month <= horizonMonths; month += 1) {
    const row = { month };
    for (const id of PLAN_IDS) {
      const plan = BREAKTHROUGH_PLANS.find((p) => p.id === id);
      const feeKop = id === 'once' ? (month === 1 ? plan.priceKop : 0) : plan.recurring ? plan.priceKop : 0;
      const monthEvents = annotatedEvents.filter((e) => e.month === month);
      const ordinaryKop = evaluations[id].uncovered.filter((e) => e.month === month).reduce((s, e) => s + e.outsideKop, 0);
      const c2cKop = id === 'start' ? evaluations[id].uncovered.filter((e) => e.kind === 'c2c_session' && e.month === month).length * C2C_ACCESS_PRICE_KOP : 0;
      const earlyKop = id === 'start' && evaluations[id].earlyCopayKop > 0 && monthEvents.some((e) => e.kind === 'postcard') && !cashFlow.slice(0, month - 1).some((r) => (r.start?.earlyActivationKop ?? 0) > 0) ? evaluations[id].earlyCopayKop : 0;
      row[id] = { feeKop, earlyActivationKop: earlyKop, ordinaryKop, c2cAccessKop: c2cKop, totalKop: feeKop + earlyKop + ordinaryKop + c2cKop };
    }
    cashFlow.push(row);
  }

  const sorted = [...options].sort((a, b) => a.totalKop - b.totalKop);
  const best = sorted[0];
  const subscribeRecommended = best.id === 'start' || best.id === 'family';
  const reasons = [];
  if (!subscribeRecommended) {
    reasons.push(best.id === 'free'
      ? 'Сценарий использования редкий: подписка не окупается, рекомендуется бесплатный режим или разовый пакет.'
      : 'Разовый пакет дешевле любой подписки на этом горизонте.');
  } else {
    const runnerUp = sorted[1];
    reasons.push(`«${best.name}» даёт минимальную совокупную стоимость ${best.totalKop} коп. против ${runnerUp.totalKop} коп. у следующего варианта.`);
    if (evaluations[best.id].coveredKop > 0) reasons.push(`Покрываемая ценность сценариев: ${evaluations[best.id].coveredKop} коп. по объявленным контрфактическим ценам.`);
  }
  if (annotatedEvents.some((e) => e.parcel?.dimensionalWeightApplied)) {
    reasons.push('Хотя бы одно отправление тарифицируется по объёмному весу (Приказ № 308-п): биллингуемый вес превышает физический.');
  }

  return {
    id: randomId('cquote'),
    scenarioKey,
    catalogVersion: CONSUMER_CATALOG_VERSION,
    horizonMonths,
    events: annotatedEvents,
    rateCard,
    options,
    recommendation: {
      plan: best.id,
      subscribeRecommended,
      totalKop: best.totalKop,
      reasons,
      honestNegative: !subscribeRecommended,
    },
    cashFlow,
    evidence: {
      prices: 'design',
      dimensionalWeight: 'verified-rule-308p',
      outsideCosts: 'user-declared',
      tariffEstimate: rateCard ? 'assumption' : null,
    },
    createdAt: iso(clockAt),
    expiresAt: iso(clockAt + QUOTE_TTL_MS),
    outcome: subscribeRecommended ? 'buy' : 'decline',
  };
}

export function persistMembershipQuote(db, output, input, ownerKey, actorId, householdId, clockAt) {
  const canonicalInput = canonicalize(input);
  run(db, `INSERT INTO consumer_quote(id, ownerKey, actorId, householdId, scenarioKey, catalogVersion, inputJson, inputHash, outputJson, outcome, recommendedPlan, expiresAt, consumedAt, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`, [
    output.id, ownerKey, actorId, householdId, output.scenarioKey, output.catalogVersion,
    canonicalInput, sha256(canonicalInput), JSON.stringify(output), output.outcome,
    output.recommendation.plan, Date.parse(output.expiresAt), clockAt,
  ]);
  return output;
}
