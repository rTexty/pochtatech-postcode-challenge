import { annualIndependentCreditProjection, binomialAtLeast, roundHalfUpRatio, badInput, exactFields, requireEnum, requireInt } from './util.js';

export function exactExpectedCreditUnits(windows, missBp, periodRemaining = 2, yearRemaining = 12) {
  const r = Math.max(0, Math.min(periodRemaining, yearRemaining, windows));
  if (!r || !windows || !missBp) return 0;
  let units = 0;
  for (let k = 1; k <= r; k += 1) units += binomialAtLeast(windows, missBp / 10000, k);
  return units;
}

export function creditMath({ windows = 20, missBp = 200, periodRemaining = 2, yearRemaining = 12, creditKop = 50000 }) {
  const units = exactExpectedCreditUnits(windows, missBp, periodRemaining, yearRemaining);
  const expectedKop = roundedAggregate(units, creditKop);
  return {
    remainingPeriod: Math.max(0, periodRemaining),
    remainingYear: Math.max(0, yearRemaining),
    uncappedKop: uncappedCreditKop(windows, missBp, creditKop),
    expectedKop,
    worstKop: Math.max(0, Math.min(periodRemaining, yearRemaining, windows)) * creditKop,
    policyReserveKop: reserveFor(expectedKop)
  };
}

function validateModelInput(input) {
  const intFields = [
    'units', 'firmCount', 'locationCount', 'baseMissBp', 'missBp', 'windowsPerFirm', 'remainingPeriodCredits', 'remainingYearCredits',
    'depotFirms', 'depotMisses', 'homeCostKop', 'firmServiceKop', 'firmReserveCostKop', 'fixedKop', 'steppedKop', 'baselineJobs',
    'billedOrderKop', 'incrementalJobs', 'jobMarginKop', 'postedCreditKop', 'homeRefundLossKop', 'riskKop', 'completedBilledOrders'
  ];
  for (const field of intFields) requireInt(input[field], field, 0, Number.MAX_SAFE_INTEGER);
  if (![0, 1000, 10000, 100000].includes(input.units)) throw badInput('units must be one of 0, 1000, 10000, 100000', { field: 'units', rule: 'enum' });
  if (input.firmCount > input.units) throw badInput('firmCount cannot exceed units', { field: 'firmCount', rule: 'firm_lte_units' });
  if (input.firmCount === 0 && input.locationCount !== 0) throw badInput('locationCount must be zero when there are no firms', { field: 'locationCount', rule: 'zero_locations_without_firms' });
  if (input.firmCount > 0 && input.locationCount < input.firmCount) throw badInput('locationCount must be at least firmCount', { field: 'locationCount', rule: 'locations_cover_firms' });
  if (input.baseMissBp > 10000 || input.missBp > 10000) throw badInput('basis points cannot exceed 10000', { field: 'missBp', rule: 'bp_range' });
  if (input.remainingPeriodCredits > 2) throw badInput('period credit remainder cannot exceed two', { field: 'remainingPeriodCredits', rule: 'cap_range' });
  if (input.remainingYearCredits > 12) throw badInput('year credit remainder cannot exceed twelve', { field: 'remainingYearCredits', rule: 'cap_range' });
  if (input.depotFirms > input.firmCount) throw badInput('depotFirms cannot exceed firmCount', { field: 'depotFirms', rule: 'depot_scope' });
  if (input.depotMisses > input.windowsPerFirm) throw badInput('depotMisses cannot exceed windows per firm', { field: 'depotMisses', rule: 'depot_scope' });
  requireEnum(input.correlation, 'correlation', ['independent', 'depot']);
  for (const nullable of ['cacKop', 'churnBp', 'adminMinutes', 'hourlyCostKop', 'lossPerMissKop']) {
    if (input[nullable] !== null) requireInt(input[nullable], nullable, 0, Number.MAX_SAFE_INTEGER);
  }
  if (input.churnBp > 10000) throw badInput('churnBp exceeds 10000', { field: 'churnBp', rule: 'bp_range' });
  if (typeof input.reserveFunded !== 'boolean') throw badInput('reserveFunded must be boolean', { field: 'reserveFunded', rule: 'boolean' });
}

function roundedAggregate(unitsFloat, creditKop) {
  return safeAmount(Math.round(unitsFloat * creditKop));
}

function uncappedCreditKop(windows, missBp, creditKop, firmCount = 1) {
  const numerator = BigInt(windows) * BigInt(missBp) * BigInt(creditKop) * BigInt(firmCount);
  return safeAmount(Number((numerator + 5000n) / 10000n));
}

function reserveFor(expectedKop) {
  return safeAmount(expectedKop + Math.ceil(expectedKop / 2));
}

function safeAmount(amount) {
  if (!Number.isSafeInteger(amount)) throw badInput('Modeled amounts exceed safe integer range', { field: 'model', rule: 'safe_integer' });
  return amount;
}

function annualDepotProjection(input) {
  const p = input.missBp / 10000;
  const perShock = input.depotFirms > 0 ? Math.min(2, input.depotMisses) : 0;
  const remainingYear = Math.min(12, input.remainingYearCredits);
  const firstShock = Math.min(perShock, input.remainingPeriodCredits);
  const ordinaryCap = Math.min(2, input.windowsPerFirm);
  const firstCap = Math.min(ordinaryCap, input.remainingPeriodCredits);
  const mass = Array(remainingYear + 1).fill(0);
  mass[0] = 1;
  for (let month = 0; month < 12; month += 1) {
    const monthlyExposure = month === 0 ? firstShock : perShock;
    for (let used = remainingYear; used >= 0; used -= 1) {
      const jump = Math.min(remainingYear, used + monthlyExposure);
      if (jump === used) continue;
      mass[jump] += mass[used] * p;
      mass[used] *= 1 - p;
    }
  }
  return {
    expectedKop: roundedAggregate(input.depotFirms * mass.reduce((sum, probability, used) => sum + probability * used, 0), 50000),
    worstKop: p ? input.depotFirms * Math.min(remainingYear, firstShock + 11 * perShock) * 50000 : 0,
    remainingMaximumKop: input.firmCount * Math.min(remainingYear, firstCap + 11 * ordinaryCap) * 50000,
    firstPeriodRemaining: input.remainingPeriodCredits, yearRemaining: remainingYear, horizonMonths: 12,
    contractualMaximumKop: input.firmCount * Math.min(12, Math.min(2, input.windowsPerFirm) * 12) * 50000,
    distribution: mass.map((probability, used) => ({ used, probability })),
    scope: 'affected_firms_aggregate'
  };
}

export function computeAdminModel(input) {
  validateModelInput(input);
  const firms = input.firmCount;
  const homeCount = input.units - firms;
  const wrapperMrrKop = 90000 * firms + 45000 * (input.locationCount - firms);
  const homeMrrKop = homeCount * 2900;

  let expectedUnitsAggregate = 0;
  let worstCreditKop = 0;
  if (input.correlation === 'independent') {
    expectedUnitsAggregate = firms * exactExpectedCreditUnits(input.windowsPerFirm, input.missBp, input.remainingPeriodCredits, input.remainingYearCredits);
    worstCreditKop = (input.missBp > 0 ? firms : 0) * Math.min(input.windowsPerFirm, input.remainingPeriodCredits, input.remainingYearCredits) * 50000;
  } else {
    const affectedCredits = Math.min(input.depotMisses, input.remainingPeriodCredits, input.remainingYearCredits);
    expectedUnitsAggregate = (input.missBp / 10000) * input.depotFirms * affectedCredits;
    worstCreditKop = input.missBp ? input.depotFirms * affectedCredits * 50000 : 0;
  }
  const cappedExpectedCreditKop = roundedAggregate(expectedUnitsAggregate, 50000);
  const uncappedKop = input.correlation === 'independent'
    ? uncappedCreditKop(input.windowsPerFirm, input.missBp, 50000, firms)
    : uncappedCreditKop(input.depotMisses, input.missBp, 50000, input.depotFirms);
  const reserveKop = reserveFor(cappedExpectedCreditKop);
  const fundedReserveKop = input.reserveFunded ? reserveKop : 0;
  const unfundedReserveKop = reserveKop - fundedReserveKop;

  const homeContributionKop = homeCount * Math.max(-Number.MAX_SAFE_INTEGER, 2900 - input.homeCostKop);
  const homeNetKop = homeContributionKop - input.homeRefundLossKop;
  const incrementalJobContributionKop = safeAmount(input.incrementalJobs * input.jobMarginKop);
  const firmCostKop = safeAmount(firms * (input.firmServiceKop + input.firmReserveCostKop));

  function contribution(claimExpenseKop, useHeadlineHome, jobContributionKop = 0) {
    const homeTerm = useHeadlineHome ? Math.min(0, homeNetKop) : homeNetKop;
    return wrapperMrrKop - claimExpenseKop - firmCostKop + homeTerm + jobContributionKop;
  }
  const projectedContributionKop = contribution(cappedExpectedCreditKop, false, incrementalJobContributionKop);
  const realizedContributionKop = contribution(input.postedCreditKop, false);
  const projectedHeadlineContributionKop = contribution(cappedExpectedCreditKop, true, incrementalJobContributionKop);
  const realizedHeadlineContributionKop = contribution(input.postedCreditKop, true);
  const burdenKop = input.fixedKop + input.steppedKop;
  const projectedProfitKop = projectedContributionKop - burdenKop;
  const profitKop = realizedContributionKop - burdenKop;
  const projectedHeadlineProfitKop = projectedHeadlineContributionKop - burdenKop;
  const headlineProfitKop = realizedHeadlineContributionKop - burdenKop;

  const activePayers = input.units;
  let acquisitionKop = null;
  if (input.cacKop !== null && input.churnBp !== null) {
    acquisitionKop = activePayers === 0 ? 0 : roundHalfUpRatio(safeAmount(input.cacKop * activePayers * input.churnBp), 10000);
  } else if (activePayers === 0) {
    acquisitionKop = 0;
  }
  const profitAfterAcquisitionKop = acquisitionKop === null ? null : profitKop - acquisitionKop;
  let ltvKop = null;
  if (input.churnBp !== null && input.churnBp > 0 && activePayers > 0) {
    const perPayerMonth = roundHalfUpRatio(realizedContributionKop, activePayers);
    ltvKop = roundHalfUpRatio(safeAmount(perPayerMonth * 10000), input.churnBp);
  }
  const ltvCac = ltvKop !== null && input.cacKop !== null && input.cacKop > 0 ? roundHalfUpRatio(safeAmount(ltvKop * 10000), input.cacKop) / 10000 : null;
  const aovKop = input.completedBilledOrders > 0 ? roundHalfUpRatio(input.billedOrderKop, input.completedBilledOrders) : null;
  let buyerNetKop = null;
  if (input.adminMinutes !== null && input.hourlyCostKop !== null && firms > 0) {
    const adminValue = safeAmount(firms * roundHalfUpRatio(safeAmount(input.adminMinutes * input.hourlyCostKop), 60));
    const reliabilityDelta = input.baseMissBp - input.missBp;
    if (reliabilityDelta === 0 || input.lossPerMissKop !== null) {
      const avoidedLoss = Math.round(reliabilityDelta / 10000 * input.windowsPerFirm * firms * (input.lossPerMissKop ?? 0));
      buyerNetKop = safeAmount(adminValue - wrapperMrrKop + cappedExpectedCreditKop + avoidedLoss - input.riskKop);
    }
  }

  const annualProjection = input.correlation === 'depot' ? annualDepotProjection(input) : {
    ...annualIndependentCreditProjection({ windowsPerMonth: input.windowsPerFirm, missBp: input.missBp,
      months: 12, periodCap: 2, yearCap: 12, firstPeriodRemaining: input.remainingPeriodCredits,
      yearRemaining: input.remainingYearCredits, creditKop: 50000 }),
    scope: 'per_firm'
  };
  const { expectedKop, worstKop, remainingMaximumKop, contractualMaximumKop } = annualProjection;
  const annualPortfolio = input.correlation === 'depot'
    ? { expectedKop, worstKop, remainingMaximumKop, contractualMaximumKop }
    : {
        expectedKop: roundedAggregate(firms * annualProjection.distribution.reduce((sum, { used, probability }) =>
          sum + used * probability, 0), 50000),
        worstKop: firms * worstKop,
        remainingMaximumKop: firms * remainingMaximumKop,
        contractualMaximumKop: firms * contractualMaximumKop
      };

  const result = {
    homeCount,
    wrapperMrrKop,
    homeMrrKop,
    cappedExpectedCreditKop,
    worstCreditKop,
    contractualMaximumCreditKop: firms * Math.min(input.windowsPerFirm, input.remainingPeriodCredits, input.remainingYearCredits) * 50000,
    postedCreditKop: input.postedCreditKop,
    reserveKop,
    fundedReserveKop,
    unfundedReserveKop,
    worstAboveFundedKop: Math.max(0, worstCreditKop - fundedReserveKop),
    uncappedKop,
    ordinaryMeterKop: input.billedOrderKop,
    aovKop,
    baselineJobs: input.baselineJobs,
    incrementalJobs: input.incrementalJobs,
    completedBilledOrders: input.completedBilledOrders,
    jobsPerPayer: input.units ? input.baselineJobs / input.units : null,
    incrementalJobsPerPayer: input.units ? input.incrementalJobs / input.units : null,
    buyerNetKop,
    incrementalContributionKop: incrementalJobContributionKop,
    incrementalAttribution: { completedBeyondBaseline: null, contributionKop: null, evidence: 'unknown' },
    homeContributionKop,
    homeNetKop,
    projectedContributionKop,
    realizedContributionKop,
    projectedProfitKop,
    profitKop,
    realizedProfitKop: profitKop,
    realizedProfitInterpretation: 'modeled contribution after fixed-cost burden; excludes ordinary metered revenue; not an observed cash result, reserve balance or demand measurement',
    projectedHeadlineProfitKop,
    headlineProfitKop,
    acquisitionKop,
    profitAfterAcquisitionKop,
    ltvKop,
    ltvCac,
    annualCreditProjection: annualProjection,
    annualPortfolioCreditProjection: { ...annualPortfolio, scope: 'portfolio' },
    evidence: {
      mix: 'assumption',
      demand: 'unknown',
      incrementalJobs: 'projection sensitivity: additional completed jobs net of baseline and displacement',
      cacChurn: input.cacKop === null || input.churnBp === null ? 'unknown' : 'assumption',
      reservePolicy: 'design assumption: 1.5× displayed capped expected claims; reserve is cash allocation, not contribution expense',
      postedCredits: 'realized/stress input, separate from forecast expected claims',
      meteredRevenue: 'ordinary metered sales are shown separately and never counted as incremental wrapper revenue',
      correlation: input.correlation === 'depot' ? 'one shared Bernoulli depot shock per model month' : 'independent binomial misses'
    }
  };
  for (const [key, value] of Object.entries(result)) if (key.endsWith('Kop') && value !== null) safeAmount(value);
  return result;
}

export function scalePreset(units) {
  const presets = {
    0: { firmCount: 0, homeCount: 0 },
    1000: { firmCount: 100, homeCount: 900 },
    10000: { firmCount: 1200, homeCount: 8800 },
    100000: { firmCount: 14000, homeCount: 86000 }
  };
  const preset = presets[units];
  if (!preset) throw badInput('unknown scale preset', { field: 'units', rule: 'enum' });
  return {
    units,
    firmCount: preset.firmCount,
    homeCount: preset.homeCount,
    locationCount: preset.firmCount * 3,
    baseMissBp: 200,
    missBp: 200,
    windowsPerFirm: 20,
    remainingPeriodCredits: 2,
    remainingYearCredits: 12,
    correlation: 'independent',
    depotFirms: 0,
    depotMisses: 0,
    homeCostKop: 2500,
    firmServiceKop: 12000,
    firmReserveCostKop: 15000,
    fixedKop: 50000000,
    steppedKop: 0,
    cacKop: null,
    churnBp: null,
    baselineJobs: 0,
    billedOrderKop: 0,
    incrementalJobs: 0,
    jobMarginKop: 0,
    postedCreditKop: preset.firmCount * 2 * 50000,
    homeRefundLossKop: 0,
    adminMinutes: 120,
    hourlyCostKop: 90000,
    lossPerMissKop: 20000,
    riskKop: 0,
    reserveFunded: false,
    completedBilledOrders: 0
  };
}

const HOME_TERMS = {
  monthlyFeeKop: 2900,
  storageKop: 1200,
  packagingKop: 200,
  pickupKop: 200,
  remedyKop: 600,
  servicingKop: 300,
  expectedRemedyBp: 200
};

export const HOME_TERM_VARIANTS = {
  monthly: { priceKop: 2900, annual: false, envelopeKop: null, label: 'Ежемесячно · поддерживается checkout' },
  annual_list: { priceKop: 34800, annual: true, envelopeKop: 27840, label: 'Годовой лист · только сценарий' },
  annual_5pct: { priceKop: 33060, annual: true, envelopeKop: 26448, label: 'Год −5% · только сценарий' },
  annual_10pct: { priceKop: 31320, annual: true, envelopeKop: 25056, label: 'Год −10% · только сценарий' },
  annual_5pct_storage_carry: { priceKop: 33060, annual: true, envelopeKop: 26448, carryStorage: true, label: 'Год −5% с переносом хранения · только сценарий' }
};

export function computeHomeTermsScenario(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badInput('scenario object required', { rule: 'object' });
  exactFields(input, ['variant', 'actions']);
  const variant = requireEnum(input.variant, 'variant', Object.keys(HOME_TERM_VARIANTS));
  if (!Array.isArray(input.actions) || input.actions.length < 1 || input.actions.length > 24) throw badInput('actions must contain 1–24 monthly actions', { field: 'actions', rule: 'length' });
  const config = HOME_TERM_VARIANTS[variant];
  const allocationKop = config.annual ? Math.floor(config.priceKop / 12) : HOME_TERMS.monthlyFeeKop;
  const ledger = [];
  const monthlyRows = [];
  const byCategory = {
    storage: { projectedKop: 0, realizedKop: 0 },
    packaging: { projectedKop: 0, realizedKop: 0 },
    reservation: { projectedKop: 0, realizedKop: 0 },
    remedy: { projectedKop: 0, realizedKop: 0 },
    servicing: { projectedKop: 0, realizedKop: 0 }
  };
  let collectedKop = config.annual ? config.priceKop : 0;
  let earnedKop = 0;
  let refundedKop = 0;
  let activeCount = 0;
  let pausedMonths = 0;
  let canceled = false;
  let carry = null;
  const errors = [];

  for (let monthIndex = 0; monthIndex < input.actions.length; monthIndex += 1) {
    const action = input.actions[monthIndex];
    if (!action || typeof action !== 'object' || Array.isArray(action)) throw badInput('action must be an object', { field: `actions[${monthIndex}]`, rule: 'object' });
    exactFields(action, ['mode', 'storage', 'packaging', 'pickup', 'missed']);
    const mode = requireEnum(action.mode, `actions[${monthIndex}].mode`, ['active', 'pause', 'cancel']);
    const storage = requireEnum(action.storage, `actions[${monthIndex}].storage`, ['none', 'current', 'carry', 'both']);
    for (const boolField of ['packaging', 'pickup', 'missed']) {
      if (typeof action[boolField] !== 'boolean') throw badInput('boolean action flag required', { field: `actions[${monthIndex}].${boolField}`, rule: 'boolean' });
    }
    if (canceled) throw badInput('cancel is terminal; later actions are impossible', { field: `actions[${monthIndex}]`, rule: 'cancel_terminal' });
    if ((mode === 'pause' || mode === 'cancel') && (storage !== 'none' || action.packaging || action.pickup || action.missed)) {
      throw badInput('pause/cancel actions cannot consume benefits', { field: `actions[${monthIndex}]`, rule: 'paused_no_use' });
    }
    if (action.missed && !action.pickup) throw badInput('missed requires a pickup reservation', { field: `actions[${monthIndex}].missed`, rule: 'missed_requires_pickup' });
    if ((storage === 'carry' || storage === 'both') && !config.carryStorage) throw badInput('storage carry is only available in the carry comparison variant', { field: `actions[${monthIndex}].storage`, rule: 'carry_variant' });
    if ((storage === 'carry' || storage === 'both') && !carry) throw badInput('no live carried storage unit is available', { field: `actions[${monthIndex}].storage`, rule: 'carry_unavailable' });

    if (mode === 'pause') {
      pausedMonths += 1;
      if (pausedMonths > 2) throw badInput('at most two paused months are supported in this comparison', { field: `actions[${monthIndex}]`, rule: 'pause_limit' });
      carry = null;
      monthlyRows.push({ month: monthIndex + 1, mode, collectedKop: config.annual && monthIndex === 0 ? config.priceKop : 0, earnedKop: 0, note: 'Пауза: начисления и использование отсутствуют, перенос сгорает' });
      continue;
    }
    if (mode === 'cancel') {
      canceled = true;
      if (config.annual) {
        const unearned = Math.max(0, 12 - activeCount);
        refundedKop = unearned * allocationKop;
      }
      carry = null;
      monthlyRows.push({ month: monthIndex + 1, mode, collectedKop: config.annual && monthIndex === 0 ? config.priceKop : 0, earnedKop: 0, refundKop: refundedKop, note: 'Будущие продления отменены; незаработанная годовая часть возвращена в сценарии' });
      continue;
    }

    activeCount += 1;
    if (config.annual && activeCount > 12) throw badInput('a thirteenth annual earned vintage is impossible', { field: `actions[${monthIndex}]`, rule: 'annual_vintage_limit' });
    if (!config.annual) collectedKop += HOME_TERMS.monthlyFeeKop;
    const vintageId = `v${activeCount}`;
    const fundingKop = allocationKop;
    earnedKop += fundingKop;
    const use = { storage: 0, packaging: 0, reservation: 0, remedy: 0, servicing: HOME_TERMS.servicingKop };
    const attributions = [];
    if (storage === 'current' || storage === 'both') {
      use.storage += HOME_TERMS.storageKop;
      attributions.push({ vintageId, category: 'storage', amountKop: HOME_TERMS.storageKop, unit: 'current' });
    }
    if ((storage === 'carry' || storage === 'both') && carry) {
      const previousIndex = ledger.findIndex(row => row.vintageId === carry.fromVintage);
      const previous = ledger[previousIndex];
      const oldUse = { ...previous.use, storage: previous.use.storage + HOME_TERMS.storageKop };
      const oldEntry = { vintageId: previous.vintageId, category: 'storage', amountKop: HOME_TERMS.storageKop, unit: 'carry', fulfillmentMonth: monthIndex + 1 };
      ledger[previousIndex] = { ...previous, use: oldUse, totalUseKop: previous.totalUseKop + HOME_TERMS.storageKop,
        attributions: [...previous.attributions, oldEntry] };
      byCategory.storage.projectedKop += HOME_TERMS.storageKop;
      byCategory.storage.realizedKop += HOME_TERMS.storageKop;
    }
    if (action.packaging) {
      use.packaging += HOME_TERMS.packagingKop;
      attributions.push({ vintageId, category: 'packaging', amountKop: HOME_TERMS.packagingKop });
    }
    if (action.pickup) {
      use.reservation += HOME_TERMS.pickupKop;
      attributions.push({ vintageId, category: 'reservation', amountKop: HOME_TERMS.pickupKop });
    }
    if (action.missed) {
      use.remedy += HOME_TERMS.remedyKop;
      attributions.push({ vintageId, category: 'remedy', amountKop: HOME_TERMS.remedyKop, realized: true });
    }
    const projectedRemedyKop = action.pickup ? roundHalfUpRatio(HOME_TERMS.remedyKop * HOME_TERMS.expectedRemedyBp, 10000) : 0;
    byCategory.storage.projectedKop += use.storage;
    byCategory.storage.realizedKop += use.storage;
    byCategory.packaging.projectedKop += use.packaging;
    byCategory.packaging.realizedKop += use.packaging;
    byCategory.reservation.projectedKop += use.reservation;
    byCategory.reservation.realizedKop += use.reservation;
    byCategory.remedy.projectedKop += projectedRemedyKop;
    byCategory.remedy.realizedKop += use.remedy;
    byCategory.servicing.projectedKop += use.servicing;
    byCategory.servicing.realizedKop += use.servicing;

    const totalUseKop = Object.values(use).reduce((sum, x) => sum + x, 0);
    if (totalUseKop > 2500) throw badInput('earned vintage cost exceeds the bounded full-cost design', { field: `actions[${monthIndex}]`, rule: 'vintage_cost_cap' });
    ledger.push({
      vintageId,
      activeMonth: monthIndex + 1,
      fundingKop,
      use,
      totalUseKop,
      attributions,
      earnedCashKop: fundingKop,
      cashFulfillmentMonth: monthIndex + 1
    });
    const carriedCash = storage === 'both' || storage === 'carry' ? HOME_TERMS.storageKop : 0;
    monthlyRows.push({ month: monthIndex + 1, mode, collectedKop: config.annual ? (monthIndex === 0 ? config.priceKop : 0) : HOME_TERMS.monthlyFeeKop, earnedKop: fundingKop, totalUseKop, cashFulfillmentKop: totalUseKop + carriedCash, projectedRemedyKop });

    carry = config.carryStorage && (storage === 'none' || storage === 'carry') ? { fromVintage: vintageId } : null;
  }

  const activeFullMonths = activeCount;
  const maximums = {
    serviceKop: 1400 * activeFullMonths,
    reservationKop: 200 * activeFullMonths,
    remedyKop: 600 * activeFullMonths,
    combinedIncludedKop: 2200 * activeFullMonths,
    servicingKop: 300 * activeFullMonths,
    fullCostKop: 2500 * activeFullMonths
  };
  const annualizedMaximums = {
    serviceKop: 16800,
    reservationKop: 2400,
    remedyKop: 7200,
    combinedIncludedKop: 26400,
    servicingKop: 3600,
    fullCostKop: 30000
  };
  const policyEnvelopeKop = config.envelopeKop;
  const policyHeadroomKop = policyEnvelopeKop === null ? null : policyEnvelopeKop - annualizedMaximums.combinedIncludedKop;
  return {
    variant,
    checkoutSupport: variant === 'monthly',
    checkoutNotice: variant === 'monthly' ? 'Только ежемесячный тариф доступен в демонстрационном checkout.' : 'Годовая предоплата показана только как сценарное сравнение и не открывает checkout.',
    collectedKop,
    earnedKop,
    refundedKop,
    remainingDeferredCashKop: Math.max(0, collectedKop - earnedKop - refundedKop),
    allocationPerVintageKop: config.annual ? allocationKop : HOME_TERMS.monthlyFeeKop,
    activeVintages: activeCount,
    monthlyRows,
    vintages: ledger,
    projectedCostByCategory: Object.fromEntries(Object.entries(byCategory).map(([key, value]) => [key, value.projectedKop])),
    realizedCostByCategory: Object.fromEntries(Object.entries(byCategory).map(([key, value]) => [key, value.realizedKop])),
    maximums,
    annualizedMaximums,
    policy: {
      envelopeKop: policyEnvelopeKop,
      combinedIncludedKop: annualizedMaximums.combinedIncludedKop,
      headroomKop: policyHeadroomKop,
      shortfallKop: policyEnvelopeKop === null ? null : Math.max(0, annualizedMaximums.combinedIncludedKop - policyEnvelopeKop),
      minimumAnnualPricePreservingPolicyKop: 33000,
      expectedRemedyAssumptionBp: HOME_TERMS.expectedRemedyBp,
      reserveFundingNotExpense: true
    },
    errors
  };
}
