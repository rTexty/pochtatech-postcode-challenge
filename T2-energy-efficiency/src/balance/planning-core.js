import {
  exactMoneySum,
  requireInteger,
  validationError,
} from '../util.js';

const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER);

export function mulMoneyInt(amountK, factor) {
  const out = BigInt(amountK) * BigInt(factor);
  if (out > SAFE_MAX || out < SAFE_MIN) throw validationError('amountK', 'integer overflow');
  return Number(out);
}

export function sumMinutes(values) {
  return values.reduce((sum, value) => sum + requireInteger(value, 'teamMinutes', { min: 0 }), 0);
}

/**
 * Deterministic constrained portfolio selection.
 *
 * Constraints are hard: the budget (integer kopecks) and crew minutes. Mandatory
 * safety/verification proposals are reserved first and are never silently
 * dropped; if they do not fit, the whole portfolio is reported infeasible.
 * Discretionary work is ranked by expected net benefit per unit of constrained
 * resource, then improved with deterministic one-for-one swaps. This is an
 * explicit heuristic, not a claim of global optimality.
 */
export function optimizePortfolio(items, { budgetK, capacityMinutes, horizonYears }) {
  requireInteger(budgetK, 'budgetK', { min: 0 });
  requireInteger(capacityMinutes, 'capacityMinutes', { min: 0 });
  requireInteger(horizonYears, 'horizonYears', { min: 1, max: 30 });

  const enriched = items.map((item) => {
    const capexK = requireInteger(item.capexK, 'capexK', { min: 0 });
    const annualK = requireInteger(item.expectedAnnualK, 'expectedAnnualK');
    const teamMinutes = requireInteger(item.teamMinutes, 'teamMinutes', { min: 0 });
    return { ...item, capexK, expectedAnnualK: annualK, teamMinutes,
      expectedNetK: exactMoneySum([mulMoneyInt(annualK, horizonYears), -capexK]) };
  });

  const mandatory = enriched.filter((item) => item.mandatory);
  const mandatoryCapexK = exactMoneySum(mandatory.map((item) => item.capexK));
  const mandatoryMinutes = sumMinutes(mandatory.map((item) => item.teamMinutes));
  const constraints = {
    budgetK,
    capacityMinutes,
    usedCapexK: 0,
    usedMinutes: 0,
    remainingBudgetK: budgetK,
    remainingMinutes: capacityMinutes,
  };
  const emptyTotals = { capexK: 0, expectedAnnualK: 0, expectedNetK: 0, teamMinutes: 0, count: 0 };

  if (mandatoryCapexK > budgetK || mandatoryMinutes > capacityMinutes) {
    return {
      feasible: false,
      selected: [],
      deferred: enriched.map((item) => ({ id: item.id, reason: item.mandatory ? 'mandatory_not_funded' : 'portfolio_infeasible' })),
      totals: emptyTotals,
      constraints,
      deficits: {
        budgetK: Math.max(0, mandatoryCapexK - budgetK),
        capacityMinutes: Math.max(0, mandatoryMinutes - capacityMinutes),
        mandatoryCapexK,
        mandatoryMinutes,
      },
      method: 'mandatory_reservation_then_greedy_ratio',
    };
  }

  const selected = [...mandatory];
  let usedCapexK = mandatoryCapexK;
  let usedMinutes = mandatoryMinutes;
  const reasons = new Map();
  const discretionary = enriched.filter((item) => !item.mandatory);
  const capacityShadow = capacityMinutes > 0 ? budgetK / capacityMinutes : 0;
  const score = (item) => (item.expectedNetK > 0
    ? item.expectedNetK / (item.capexK + item.teamMinutes * capacityShadow + 1)
    : Number.NEGATIVE_INFINITY);
  const order = [...discretionary].sort((a, b) => score(b) - score(a) ||
    b.expectedNetK - a.expectedNetK || a.id.localeCompare(b.id, 'en'));

  const fits = (item) => usedCapexK + item.capexK <= budgetK && usedMinutes + item.teamMinutes <= capacityMinutes;
  for (const item of order) {
    if (item.expectedNetK <= 0) {
      reasons.set(item.id, 'nonpositive_net_benefit');
      continue;
    }
    if (fits(item)) {
      selected.push(item);
      usedCapexK += item.capexK;
      usedMinutes += item.teamMinutes;
    } else {
      reasons.set(item.id, item.capexK > budgetK - usedCapexK ? 'budget_exhausted' : 'capacity_exhausted');
    }
  }

  let improved = true;
  while (improved) {
    improved = false;
    for (const outgoing of selected.filter((item) => !item.mandatory)) {
      const replacement = order.find((item) => !selected.includes(item) && item.expectedNetK > outgoing.expectedNetK &&
        usedCapexK - outgoing.capexK + item.capexK <= budgetK &&
        usedMinutes - outgoing.teamMinutes + item.teamMinutes <= capacityMinutes);
      if (!replacement) continue;
      selected.splice(selected.indexOf(outgoing), 1);
      selected.push(replacement);
      usedCapexK = usedCapexK - outgoing.capexK + replacement.capexK;
      usedMinutes = usedMinutes - outgoing.teamMinutes + replacement.teamMinutes;
      reasons.set(outgoing.id, 'swapped_out');
      reasons.delete(replacement.id);
      improved = true;
      break;
    }
  }

  const selectedIds = new Set(selected.map((item) => item.id));
  const deferred = enriched.filter((item) => !selectedIds.has(item.id))
    .map((item) => ({ id: item.id, reason: reasons.get(item.id) ?? 'not_selected' }));

  const totals = {
    capexK: exactMoneySum(selected.map((item) => item.capexK)),
    expectedAnnualK: exactMoneySum(selected.map((item) => item.expectedAnnualK)),
    expectedNetK: exactMoneySum(selected.map((item) => item.expectedNetK)),
    teamMinutes: sumMinutes(selected.map((item) => item.teamMinutes)),
    count: selected.length,
  };
  return {
    feasible: true,
    selected,
    deferred,
    totals,
    constraints: {
      budgetK,
      capacityMinutes,
      usedCapexK: totals.capexK,
      usedMinutes: totals.teamMinutes,
      remainingBudgetK: budgetK - totals.capexK,
      remainingMinutes: capacityMinutes - totals.teamMinutes,
    },
    deficits: { budgetK: 0, capacityMinutes: 0 },
    method: 'mandatory_reservation_then_greedy_ratio_with_swaps',
  };
}

const FREQUENCY_PER_YEAR = { monthly: 12, quarterly: 4, weekly: 52, daily: 365 };
const Z_ALPHA = { 1: 2.575829, 5: 1.959964, 10: 1.644854 };
const Z_POWER = { 80: 0.841621, 90: 1.281552 };

function positiveNumber(value, field, { max = Number.POSITIVE_INFINITY } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > max) {
    throw validationError(field, `expected a positive number${Number.isFinite(max) ? ` <= ${max}` : ''}`);
  }
  return number;
}

/**
 * Measurement-frequency ladder based on the ASHRAE Guideline 14 / IPMVP
 * two-sample normal approximation used by the product research:
 * MDS = 100 * (z_{1-a/2} + z_power) * CV * sqrt(1/n1 + 1/n2).
 * Autocorrelation reduces effective sample size to n(1-rho)/(1+rho).
 */
export function measurementLadder({
  effectPercent,
  cvPercent = 8,
  baselineMonths = 12,
  postMonths = 12,
  alphaPercent = 5,
  powerPercent = 80,
  autocorrelation = 0,
  frequencies = ['monthly', 'weekly', 'daily'],
}) {
  const effect = positiveNumber(effectPercent, 'effectPercent', { max: 100 });
  const cv = positiveNumber(cvPercent, 'cvPercent', { max: 100 });
  const baseline = positiveNumber(baselineMonths, 'baselineMonths', { max: 120 });
  const post = positiveNumber(postMonths, 'postMonths', { max: 120 });
  const rho = Number(autocorrelation);
  if (!Number.isFinite(rho) || rho < 0 || rho > 0.9) throw validationError('autocorrelation', 'must be in [0,0.9]');
  const alpha = Number(alphaPercent);
  const power = Number(powerPercent);
  if (!Z_ALPHA[alpha]) throw validationError('alphaPercent', 'supported values: 1, 5, 10');
  if (!Z_POWER[power]) throw validationError('powerPercent', 'supported values: 80, 90');
  const critical = Z_ALPHA[alpha] + Z_POWER[power];
  if (!Array.isArray(frequencies) || !frequencies.length) throw validationError('frequencies', 'expected a non-empty array');
  for (const frequency of frequencies) {
    if (!FREQUENCY_PER_YEAR[frequency]) throw validationError('frequencies', `unsupported frequency: ${frequency}`);
  }

  const effective = (samples) => (rho > 0 ? samples * (1 - rho) / (1 + rho) : samples);
  const requiredPairs = Math.ceil(2 * ((critical * cv) / effect) ** 2 * (rho > 0 ? (1 + rho) / (1 - rho) : 1));
  const rows = frequencies.map((frequency) => {
    const perYear = FREQUENCY_PER_YEAR[frequency];
    const baselineSamples = Math.max(2, Math.round(baseline * perYear / 12));
    const postSamples = Math.max(2, Math.round(post * perYear / 12));
    const mds = 100 * critical * (cv / 100) * Math.sqrt(1 / effective(baselineSamples) + 1 / effective(postSamples));
    const mdsPercent = Number(mds.toFixed(2));
    return {
      frequency,
      baselineSamples,
      postSamples,
      mdsPercent,
      detectable: effect >= mdsPercent,
      headroomPercent: Number((effect - mdsPercent).toFixed(2)),
    };
  });

  return {
    effectPercent: effect,
    cvPercent: cv,
    baselineMonths: baseline,
    postMonths: post,
    alphaPercent: alpha,
    powerPercent: power,
    autocorrelation: rho,
    criticalValue: Number(critical.toFixed(6)),
    requiredPairsForEffect: requiredPairs,
    rows,
    recommendedFrequency: rows.filter((row) => row.detectable)
      .sort((a, b) => b.mdsPercent - a.mdsPercent)[0]?.frequency ?? null,
    method: 'two-sample normal MDS with autocorrelation-adjusted effective sample size',
    limitation: 'Monthly aggregates cannot prove small effects quickly; the ladder states the minimum detectable effect honestly.',
  };
}
