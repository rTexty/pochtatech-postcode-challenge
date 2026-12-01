
const DENOMINATOR = 10000;
const HALF = 5000;
const MISSING = Symbol('missing');

function asInt(value, fallback = 0) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  return fallback;
}
function asBool(value) { return value === true; }
function answersOf(obs) {
  return obs && typeof obs === 'object' && obs.answers && typeof obs.answers === 'object' ? obs.answers : {};
}
function valueOf(obs, field) {
  const answers = answersOf(obs);
  if (Object.prototype.hasOwnProperty.call(answers, field)) return answers[field];
  if (obs && typeof obs === 'object' && Object.prototype.hasOwnProperty.call(obs, field)) return obs[field];
  return MISSING;
}
function firstMissing(obs, fields) {
  const answered = answersOf(obs);
  for (const field of fields) {
    const value = valueOf(obs, field);
    if ((value === MISSING || value === null) && !Object.prototype.hasOwnProperty.call(answered, field)) return field;
  }
  return null;
}
function complete(obs, fields) {
  return fields.every((field) => valueOf(obs, field) !== MISSING && valueOf(obs, field) !== null);
}
export function roundHalfUpRate(product) {
  if (product >= 0) return Math.floor((product + HALF) / DENOMINATOR);
  return -Math.floor((-product + HALF) / DENOMINATOR);
}
export function postageBenefit(months, rateBp, cap) {
  const list = Array.isArray(months) ? months : [];
  let total = 0;
  for (const month of list) total += Math.min(roundHalfUpRate(asInt(month) * rateBp), cap);
  return total;
}
function corridor(ceiling, floor) {
  const lower = Math.max(1, floor + 1);
  const upper = ceiling - 1;
  return { lower, upper, empty: upper < lower };
}
function feeInCorridor(fee, ceiling, floor) {
  const row = corridor(ceiling, floor);
  return !row.empty && row.lower <= fee && fee <= row.upper;
}
function householdZero() {
  return { ceiling: 0, floor: 0, buyer_net: 0, operator_net: 0, offer: false };
}
const HOUSEHOLD_REQUIRED = ['months', 'rate_bp', 'cap', 'pack', 'ordinary_benefit', 'fee', 'cost', 'new_margin'];
function householdValues(obs) {
  const rawMonths = valueOf(obs, 'months');
  const months = Array.isArray(rawMonths) ? rawMonths : [];
  const rateBp = asInt(valueOf(obs, 'rate_bp'));
  const cap = asInt(valueOf(obs, 'cap'));
  const pack = asInt(valueOf(obs, 'pack'));
  const ordinary = asInt(valueOf(obs, 'ordinary_benefit'));
  const extra = asInt(valueOf(obs, 'extra_value'), 0);
  const fee = asInt(valueOf(obs, 'fee'));
  const cost = asInt(valueOf(obs, 'cost'));
  const newMargin = asInt(valueOf(obs, 'new_margin'));
  const postage = postageBenefit(months, rateBp, cap);
  const ceiling = postage + pack + extra - ordinary;
  const floor = cost - newMargin;
  return { months, rateBp, cap, pack, ordinary, extra, fee, cost, newMargin, postage, ceiling, floor };
}
function householdPaid(obs) {
  const done = complete(obs, HOUSEHOLD_REQUIRED);
  const { ceiling, floor, fee } = householdValues(obs);
  return {
    ceiling,
    floor,
    buyer_net: ceiling - fee,
    operator_net: fee - floor,
    offer: done && feeInCorridor(fee, ceiling, floor)
  };
}
function capSurfaces(months, rateBp, floor, pack, extraValue, ordinaryBenefit) {
  return [0, 5000, 10000].map((cap) => {
    const postage = postageBenefit(months, rateBp, cap);
    const ceiling = postage + pack + extraValue - ordinaryBenefit;
    const row = corridor(ceiling, floor);
    return { cap, ceiling, floor, min_fee: row.lower, max_fee: row.upper, corridor_empty: row.empty };
  });
}
function householdDiagnostics(obs) {
  const result = householdPaid(obs);
  const v = householdValues(obs);
  const row = corridor(v.ceiling, v.floor);
  const downsideCeiling = v.postage + v.pack - v.ordinary;
  const downside = corridor(downsideCeiling, v.floor);
  return {
    ...result,
    postage_benefit: v.postage,
    outside_option: v.ordinary,
    corridor_lower: row.lower,
    corridor_upper: row.upper,
    corridor_empty: row.empty,
    required_incremental_value: v.fee + 1,
    incremental_value_shortfall: Math.max(0, v.fee + 1 - v.ceiling),
    outside_option_gain_to_erase_buyer_surplus: Math.max(0, v.ceiling - v.fee),
    cap_surfaces: capSurfaces(v.months, v.rateBp, v.floor, v.pack, v.extra, v.ordinary),
    stressed_downside: { extra_value: 0, ceiling: downsideCeiling, buyer_net: downsideCeiling - v.fee, corridor_empty: downside.empty }
  };
}
function decideHousehold(obs, arm) {
  const normalized = String(arm).trim().toLowerCase().replaceAll('-', '_');
  const ordinary = new Set(['ordinary', 'free', 'incumbent', 'payg', 'pay_per_use', 'exception']);
  const paid = new Set(['menu', 'matched', 'fixed', 'subscription', 'candidate', 'paid', 'benchmark', 'honest', 'household']);
  const diagnostics = new Set(['diagnostic', 'diagnostics', 'report']);
  if (ordinary.has(normalized) || (!paid.has(normalized) && !diagnostics.has(normalized))) return householdZero();
  const missing = firstMissing(obs, HOUSEHOLD_REQUIRED);
  if (missing !== null) return { ask: missing };
  return diagnostics.has(normalized) ? householdDiagnostics(obs) : householdPaid(obs);
}

function ceilDiv(n, d) { return -Math.floor(-n / d); }
function linearBounds(intercept, slope, rhs, operator) {
  if (operator === '>=') {
    if (slope > 0) return { low: ceilDiv(rhs - intercept, slope), high: null, feasible: true };
    if (slope < 0) return { low: null, high: Math.floor((rhs - intercept) / slope), feasible: true };
    return { low: null, high: null, feasible: intercept >= rhs };
  }
  if (slope > 0) return { low: null, high: Math.floor((rhs - intercept) / slope), feasible: true };
  if (slope < 0) return { low: ceilDiv(rhs - intercept, slope), high: null, feasible: true };
  return { low: null, high: null, feasible: intercept <= rhs };
}
function minNonnegativeInteger(constraints) {
  let lower = 0;
  let upper = null;
  for (const constraint of constraints) {
    const row = linearBounds(...constraint);
    if (!row.feasible) return null;
    if (row.low !== null) lower = Math.max(lower, row.low);
    if (row.high !== null) upper = upper === null ? row.high : Math.min(upper, row.high);
  }
  if (upper !== null && lower > upper) return null;
  return lower;
}
export function sellerMinEvents(baseValue, eventSpread, fixed, servicePerEvent) {
  const jointSpread = eventSpread - servicePerEvent;
  return minNonnegativeInteger([
    [baseValue, eventSpread, 2, '>='],
    [baseValue - fixed, jointSpread, 2, '>=']
  ]);
}
export function sellerMinEventsAtFee(baseValue, eventSpread, fixed, servicePerEvent, fee) {
  if (fee < 1) return null;
  return minNonnegativeInteger([
    [baseValue, eventSpread, fee + 1, '>='],
    [fixed, servicePerEvent, fee - 1, '<=']
  ]);
}
function sellerZero() {
  return { ceiling: 0, floor: 0, min_events: null, buyer_net: 0, operator_net: 0, offer: false };
}
const SELLER_REQUIRED = ['events', 'event_value', 'outside_per_event', 'service_per_event', 'base_value', 'fixed', 'fee', 'capacity', 'rights'];
function sellerValues(obs) {
  const events = asInt(valueOf(obs, 'events'));
  const eventValue = asInt(valueOf(obs, 'event_value'));
  const outside = asInt(valueOf(obs, 'outside_per_event'));
  const service = asInt(valueOf(obs, 'service_per_event'));
  const base = asInt(valueOf(obs, 'base_value'));
  const fixed = asInt(valueOf(obs, 'fixed'));
  const fee = asInt(valueOf(obs, 'fee'));
  const capacity = asBool(valueOf(obs, 'capacity'));
  const rights = asBool(valueOf(obs, 'rights'));
  const spread = eventValue - outside;
  return { events, eventValue, outside, service, base, fixed, fee, capacity, rights, spread, ceiling: base + events * spread, floor: fixed + events * service };
}
function sellerPaid(obs) {
  const done = complete(obs, SELLER_REQUIRED);
  const v = sellerValues(obs);
  const authorized = v.capacity && v.rights;
  return {
    ceiling: v.ceiling,
    floor: v.floor,
    min_events: done && authorized ? sellerMinEvents(v.base, v.spread, v.fixed, v.service) : null,
    buyer_net: v.ceiling - v.fee,
    operator_net: v.fee - v.floor,
    offer: done && authorized && feeInCorridor(v.fee, v.ceiling, v.floor)
  };
}
function scaleScenarios(ceiling, floor) {
  const rows = [];
  for (const accounts of [1000, 10000, 100000]) {
    for (const share of [0, 25, 50, 75, 100]) {
      const firmAccounts = Math.floor(accounts * share / 100);
      rows.push({
        accounts,
        firm_share_percent: share,
        firm_accounts: firmAccounts,
        household_accounts: accounts - firmAccounts,
        confirmed_partner_cash: 0,
        ceiling_if_all_firm_accounts_identical: ceiling * firmAccounts,
        floor_if_all_firm_accounts_identical: floor * firmAccounts,
        scenario_only: true,
        forecast: false
      });
    }
  }
  return rows;
}
function sellerDiagnostics(obs) {
  const result = sellerPaid(obs);
  const v = sellerValues(obs);
  const done = complete(obs, SELLER_REQUIRED);
  const authorized = v.capacity && v.rights;
  const row = corridor(v.ceiling, v.floor);
  const downsideCeiling = v.events * v.spread;
  const downside = corridor(downsideCeiling, v.floor);
  return {
    ...result,
    event_spread: v.spread,
    outside_option_per_event: v.outside,
    total_surplus: v.ceiling - v.floor,
    corridor_lower: row.lower,
    corridor_upper: row.upper,
    corridor_empty: row.empty,
    capacity: v.capacity,
    rights: v.rights,
    rights_withheld: !v.rights,
    capacity_withheld: !v.capacity,
    min_events_at_fee: done && authorized ? sellerMinEventsAtFee(v.base, v.spread, v.fixed, v.service, v.fee) : null,
    fixed_acquisition_separation_available: false,
    stressed_downside: { base_value: 0, ceiling: downsideCeiling, buyer_net: downsideCeiling - v.fee, corridor_empty: downside.empty },
    scale_scenarios: scaleScenarios(v.ceiling, v.floor)
  };
}
function decideSeller(obs, arm) {
  const normalized = String(arm).trim().toLowerCase().replaceAll('-', '_');
  const ordinary = new Set(['ordinary', 'free', 'incumbent']);
  const exception = new Set(['exception', 'payg', 'pay_per_use', 'single_event']);
  const paid = new Set(['seller', 'matched', 'fixed', 'recurring', 'coordination', 'contract', 'candidate', 'paid', 'benchmark', 'honest']);
  const diagnostics = new Set(['diagnostic', 'diagnostics', 'report']);
  if (ordinary.has(normalized) || exception.has(normalized) || (!paid.has(normalized) && !diagnostics.has(normalized))) return sellerZero();
  const missing = firstMissing(obs, SELLER_REQUIRED);
  if (missing !== null) return { ask: missing };
  return diagnostics.has(normalized) ? sellerDiagnostics(obs) : sellerPaid(obs);
}

const FUNNEL_KEYS = ['invitation_numerator', 'invitation_denominator', 'purchase_numerator', 'purchase_denominator', 'renewal_numerator', 'renewal_denominator', 'failed_invitations', 'duplicate_events', 'failed_payments', 'refunds', 'active_unused', 'cancellations', 'late_renewals', 'new_contacts'];
function emptyFunnel() { return Object.fromEntries(FUNNEL_KEYS.map((key) => [key, 0])); }
export function funnelReport(events) {
  const report = emptyFunnel();
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    const kind = String(event.type ?? '');
    if (kind === 'duplicate' || event.duplicate === true) { report.duplicate_events += 1; continue; }
    if (['eligible_assignment', 'assignment', 'invitation_assigned'].includes(kind)) report.invitation_denominator += 1;
    else if (['invitation_delivered', 'invite_delivered', 'delivered'].includes(kind)) report.invitation_numerator += 1;
    else if (['invitation_failed', 'nondelivery', 'failed_invitation'].includes(kind)) report.failed_invitations += 1;
    else if (['payment_success', 'purchase', 'paid'].includes(kind)) report.purchase_numerator += 1;
    else if (['payment_failure', 'failed_payment'].includes(kind)) report.failed_payments += 1;
    else if (kind === 'refund') report.refunds += 1;
    else if (['renewal_due', 'due_for_renewal'].includes(kind)) report.renewal_denominator += 1;
    else if (['renewal_success', 'renewal', 'renewed'].includes(kind)) report.renewal_numerator += 1;
    else if (kind === 'late_renewal') { report.late_renewals += 1; report.renewal_numerator += 1; }
    else if (kind === 'active_unused') report.active_unused += 1;
    else if (['cancellation', 'cancelled', 'canceled'].includes(kind)) report.cancellations += 1;
    else if (kind === 'new_contact') report.new_contacts += 1;
  }
  report.purchase_denominator = report.invitation_numerator;
  report.purchase_numerator = Math.max(0, report.purchase_numerator - report.refunds);
  return report;
}
function decideFunnel(obs) {
  const events = Array.isArray(obs?.funnel_events) ? obs.funnel_events : Array.isArray(obs?.events) ? obs.events : null;
  if (events !== null) return funnelReport(events);
  const report = emptyFunnel();
  const source = obs && typeof obs === 'object' ? (obs.funnel && typeof obs.funnel === 'object' ? obs.funnel : obs) : {};
  for (const key of FUNNEL_KEYS) if (Object.prototype.hasOwnProperty.call(source, key)) report[key] = asInt(source[key]);
  return report;
}

export function decide(obs, arm) {
  if (!obs || typeof obs !== 'object') return { offer: false };
  const answers = answersOf(obs);
  if (obs.kind === 'household' || Object.prototype.hasOwnProperty.call(obs, 'months') || Object.prototype.hasOwnProperty.call(answers, 'months')) return decideHousehold(obs, arm);
  if (obs.kind === 'seller' || Object.prototype.hasOwnProperty.call(obs, 'event_value') || Object.prototype.hasOwnProperty.call(answers, 'event_value')) return decideSeller(obs, arm);
  if (obs.kind === 'funnel' || obs.kind === 'instrumentation') return decideFunnel(obs);
  return { offer: false };
}

export const historicalThresholdAudit = {
  source: '../reference/tracks/T3/experiments/G3 (copied into fixtures/g3)',
  buyerAcceptance: { atLeast63Per733: false, note: 'Historical threshold never gates enrollment.' },
  equalityExamples: { equality125: false, passing126: true },
  slopeCostVariants: 'Seller thresholds are computed exactly by integer linear-bound logic in sellerMinEvents.'
};
