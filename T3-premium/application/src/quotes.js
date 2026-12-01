import { all, get } from './db.js';
import { PRICE_VERSION } from './seed.js';
import {
  MINUTE_MS,
  addMonthsClampedMoscow,
  badInput,
  exactFields,
  iso,
  parseIso,
  randomId,
  requireEnum,
  requireInt,
  requireString,
  roundHalfUpRatio,
  serviceDateMoscow,
  startOfNextMoscowMonth
} from './util.js';
import { creditMath } from './model.js';
import { firmLocation, moscowCollectionCutoff, quotaYear } from './scopes.js';

export const COMPARATORS = {
  'ordinary-final-basket': {
    id: 'ordinary-final-basket',
    label: 'Обычные разовые действия без подписки',
    baselineKop: null,
    evidence: 'Сопоставимый обычный сценарий с теми же посылками, временем и платными действиями; почтовые расходы не скидкируются.'
  },
  'metered-business': {
    id: 'metered-business',
    label: 'Обычный поместоечный сбор без обёртки',
    baselineKop: null,
    evidence: 'Тот же набор окон и тарифов, оплата только за обслуженные или доказанные платные пустые выезды.'
  },
  'existing-equivalent': {
    id: 'existing-equivalent',
    label: 'Уже включённое договорное право',
    baselineKop: 0,
    existingEquivalent: true,
    evidence: 'Серверный фикстурный признак существующего покрывающего договора.'
  }
};

export function currentPriceBook(db, clockAt) {
  return get(db, `SELECT * FROM price_book WHERE effectiveAt <= ? ORDER BY effectiveAt DESC, publishedAt DESC, rowid DESC LIMIT 1`, clockAt);
}

export function priceBookByVersion(db, version) {
  return get(db, 'SELECT * FROM price_book WHERE version = ?', version);
}

function rowById(db, id, version) {
  return get(db, 'SELECT * FROM price_row WHERE id = ? AND version = ?', id, version);
}

function validateHomeInput(input) {
  exactFields(input, ['version', 'startAt', 'months', 'jobs', 'comparatorId', 'avoidedCostKopByJob']);
  requireString(input.version, 'version', 1, 120);
  requireString(input.startAt, 'startAt', 10, 80);
  requireInt(input.months, 'months', 1, 12);
  requireString(input.comparatorId, 'comparatorId', 1, 120);
  if (!['ordinary-final-basket', 'existing-equivalent'].includes(input.comparatorId)) throw badInput('unrecognized comparator', { field: 'comparatorId', rule: 'unknown_comparator' });
  if (!Array.isArray(input.jobs) || input.jobs.length < 1 || input.jobs.length > 100) throw badInput('jobs must contain 1–100 rows', { field: 'jobs', rule: 'length' });
  if (!input.avoidedCostKopByJob || typeof input.avoidedCostKopByJob !== 'object' || Array.isArray(input.avoidedCostKopByJob)) throw badInput('avoidedCostKopByJob must be an object', { field: 'avoidedCostKopByJob', rule: 'object' });
  const refs = new Set();
  const storageRefs = new Set();
  input.jobs.forEach((job, index) => {
    exactFields(job, ['jobRef', 'period', 'service', 'quantity', 'priceRowId', 'branchId']);
    requireString(job.jobRef, `jobs[${index}].jobRef`, 1, 120);
    if (refs.has(job.jobRef)) throw badInput('repeated jobRef is invalid', { field: `jobs[${index}].jobRef`, rule: 'duplicate_jobRef' });
    refs.add(job.jobRef);
    if (job.service === 'storage') storageRefs.add(job.jobRef);
    requireInt(job.period, `jobs[${index}].period`, 1, input.months);
    requireEnum(job.service, `jobs[${index}].service`, ['parcel', 'packaging', 'storage', 'pickup']);
    requireInt(job.quantity, `jobs[${index}].quantity`, 1, 1000);
    requireString(job.priceRowId, `jobs[${index}].priceRowId`, 1, 120);
    requireString(job.branchId, `jobs[${index}].branchId`, 1, 120);
    if (!Object.prototype.hasOwnProperty.call(input.avoidedCostKopByJob, job.jobRef) && job.service === 'storage') {
      throw badInput('storage rows require an explicit avoided cost or null unknown marker', { field: `avoidedCostKopByJob.${job.jobRef}`, rule: 'missing_avoided_cost' });
    }
  });
  for (const key of Object.keys(input.avoidedCostKopByJob)) {
    if (!storageRefs.has(key)) throw badInput('unused/unknown job reference in avoided cost map', { field: `avoidedCostKopByJob.${key}`, rule: 'unused_jobRef' });
    const value = input.avoidedCostKopByJob[key];
    // The only documented final-fixture user value is 95 RUB per comparable
    // storage/time errand. Larger caller-entered savings are outside the
    // approved business bound rather than evidence of a larger benefit.
    if (value !== null) requireInt(value, `avoidedCostKopByJob.${key}`, 0, 9500);
  }
}

function quoteReason(code, period = null, details = {}) {
  return { code, period, details };
}

function homeOutcomeAndReasons({ stale, hardDecline, conditional, economics, periodCapBinding, existingEquivalent }) {
  const reasons = [];
  if (stale.length) return { outcome: 'stale', reasons: stale };
  if (existingEquivalent) hardDecline.unshift(quoteReason('EXISTING_EQUIVALENT', null, { comparatorId: 'existing-equivalent' }));
  if (hardDecline.length) return { outcome: 'decline', reasons: hardDecline };
  if (conditional.length) return { outcome: 'conditional', reasons: conditional };
  if (economics.buyerNetKop <= 0) hardDecline.push(quoteReason('BUYER_NET_NONPOSITIVE', null, { buyerNetKop: economics.buyerNetKop }));
  if (economics.operatorNetKop <= 0) hardDecline.push(quoteReason('OPERATOR_NET_NONPOSITIVE', null, { operatorNetKop: economics.operatorNetKop }));
  if (hardDecline.length) return { outcome: 'decline', reasons: hardDecline };
  if (periodCapBinding) reasons.push(quoteReason('PERIOD_CAP_BINDING', null, { note: 'extra same-kind occasions in a paid month receive no additional allowance' }));
  reasons.push(quoteReason('ELIGIBLE', null, { support: 'verified-for-fixture' }));
  return { outcome: 'buy', reasons };
}

const homeCashKinds = ['storage', 'packaging'];

function homeBenefitCandidates(jobs, rows, avoidedCosts, discount, hard, conditional) {
  const candidates = [];
  const freeStorage = [];
  const unknownByPeriod = new Map();
  const markUnknown = (job, code, details) => {
    conditional.push(quoteReason(code, job.period, details));
    const kinds = unknownByPeriod.get(job.period) ?? [];
    unknownByPeriod.set(job.period, new Set([...kinds, job.service]));
  };

  for (const job of jobs) {
    const kind = job.service;
    if (!homeCashKinds.includes(kind)) continue;
    const eligibleRow = rows.get(job.jobRef);
    if (!eligibleRow) continue;
    const { row, branch } = eligibleRow;
    const benefitKop = kind === 'storage' ? avoidedCosts[job.jobRef] : discount;
    const details = { jobRef: job.jobRef, branchId: job.branchId };
    if (benefitKop === null) {
      markUnknown(job, 'VALUE_UNKNOWN', { jobRef: job.jobRef, input: 'avoidedCostKopByJob' });
    }
    const verified = branch.coverageStatus === 'verified' && branch.rightsStatus === 'verified';
    if (branch.coverageStatus === 'unsupported' || branch.rightsStatus === 'denied') {
      hard.push(quoteReason('RIGHTS_DENIED', job.period, details));
    } else if (verified && branch.slackStatus === 'full') {
      hard.push(quoteReason('CAPACITY_FULL', job.period, details));
    } else if (kind === 'packaging' && (discount === 0 || row.amountKop < discount)) {
      continue;
    } else if (kind === 'storage' && benefitKop === 0) {
      freeStorage.push(job);
    } else if (!verified) {
      markUnknown(job, 'RIGHTS_UNKNOWN', details);
    } else if (branch.slackStatus === 'unknown') {
      markUnknown(job, 'CAPACITY_UNKNOWN', details);
    } else if (benefitKop !== null) {
      candidates.push({ jobRef: job.jobRef, kind, period: job.period, benefitKop });
    }
  }

  const storageHasValue = candidates.some(job => job.kind === 'storage') || [...unknownByPeriod.values()].some(kinds => kinds.has('storage'));
  if (!storageHasValue) {
    for (const { jobRef, period } of freeStorage) {
      hard.push(quoteReason('VALUE_GATE', period, { jobRef, note: 'equivalent ordinary storage workflow leaves zero incremental value' }));
    }
  }
  return { candidates, unknownByPeriod };
}

function bestHomeBenefit(jobs) {
  return jobs.reduce((best, job) => !best || job.benefitKop > best.benefitKop ? job : best, null);
}

export function computeHomeQuote(db, input, clockAt, quoteId = randomId('quote-home')) {
  validateHomeInput(input);
  const startAt = parseIso(input.startAt, 'startAt');
  const requestedBook = priceBookByVersion(db, input.version);
  const currentBook = currentPriceBook(db, clockAt);
  const comparator = COMPARATORS[input.comparatorId];
  const existingEquivalent = comparator.existingEquivalent === true;
  const staleReasons = [];
  if (!requestedBook || !currentBook || input.version !== currentBook.version) {
    staleReasons.push(quoteReason('PRICE_VERSION', null, { requestedVersion: input.version, currentVersion: currentBook?.version ?? null }));
  }
  const hard = [];
  const conditional = [];
  const rows = new Map();
  const ordinaryByPeriod = Array(input.months).fill(0);
  const unknownOrdinaryPeriods = new Set();
  let postageKop = 0;
  let ordinaryServicesKop = 0;
  let storageCostViolation = false;
  let remedyViolation = false;
  for (const job of input.jobs) {
    const row = rowById(db, job.priceRowId, input.version);
    const serviceAt = addMonthsClampedMoscow(startAt, job.period - 1);
    const branch = get(db, 'SELECT * FROM branch WHERE id = ?', job.branchId);
    if (!row || row.service !== job.service || row.territory !== 'fixture-home' || row.effectiveFrom > serviceAt || row.effectiveTo !== null && row.effectiveTo <= serviceAt) {
      staleReasons.push(quoteReason('OUT_OF_SCOPE_RATE', job.period, { jobRef: job.jobRef, priceRowId: job.priceRowId, service: job.service }));
      continue;
    }
    const quantityInScope = job.quantity >= row.minItems && job.quantity <= row.maxItems;
    if (!quantityInScope) {
      staleReasons.push(quoteReason('OUT_OF_SCOPE_RATE', job.period, { jobRef: job.jobRef, quantity: job.quantity, minItems: row.minItems, maxItems: row.maxItems }));
    }
    const branchInScope = branch && branch.validFrom <= serviceAt && (branch.validTo === null || branch.validTo > serviceAt)
      && (job.service !== 'parcel' || branch.territory === 'fixture-moscow');
    if (!branchInScope) {
      staleReasons.push(quoteReason('OUT_OF_SCOPE_RATE', job.period, { jobRef: job.jobRef, branchId: job.branchId, reason: 'unknown fixture branch' }));
    }
    if (quantityInScope && branchInScope) rows.set(job.jobRef, { row, branch });
    const ordinaryPerUnit = job.service === 'storage' ? input.avoidedCostKopByJob[job.jobRef] : row.amountKop;
    if (ordinaryPerUnit === null) {
      unknownOrdinaryPeriods.add(job.period);
      continue;
    }
    const ordinaryKop = ordinaryPerUnit * job.quantity;
    if (job.service === 'parcel') postageKop += ordinaryKop;
    else ordinaryServicesKop += ordinaryKop;
    ordinaryByPeriod[job.period - 1] += ordinaryKop;
  }
  const storageCostRow = rowById(db, 'row-home-storage-cost', input.version);
  const remedyRow = rowById(db, 'row-home-remedy', input.version);
  if (!storageCostRow || storageCostRow.amountKop > 1200) storageCostViolation = true;
  if (!remedyRow || remedyRow.amountKop > 600) remedyViolation = true;
  if (storageCostViolation || remedyViolation) {
    staleReasons.push(quoteReason('PRICE_VERSION', null, { storageCostViolation, remedyViolation, policy: 'affected offer must be blocked before checkout' }));
  }

  const sortedJobs = [...input.jobs].sort((a, b) => (a.period - b.period) || a.jobRef.localeCompare(b.jobRef));
  const discount = rowById(db, 'row-home-packaging', input.version)?.amountKop ?? 0;
  const { candidates, unknownByPeriod } = homeBenefitCandidates(sortedJobs, rows, input.avoidedCostKopByJob, discount, hard, conditional);
  const monthRows = Array.from({ length: input.months }, (_, index) => {
    const period = index + 1;
    const unknownKinds = unknownByPeriod.get(period);
    const groups = homeCashKinds.map(kind => candidates.filter(job => job.period === period && job.kind === kind));
    // Linked calendar controls share a period. Each service has its own allowance and eligibility.
    const selected = groups.map((jobs, i) => unknownKinds?.has(homeCashKinds[i]) ? null : bestHomeBenefit(jobs));
    const jobs = selected.filter(Boolean).sort((a, b) => a.jobRef.localeCompare(b.jobRef));
    const buyerBenefitKop = jobs.reduce((sum, job) => sum + job.benefitKop, 0);
    const remaining = i => unknownKinds?.has(homeCashKinds[i]) ? null : selected[i] ? 0 : 1;
    return { period, feeKop: 2900, buyerBenefitKop, buyerNetKop: buyerBenefitKop - 2900, jobs,
      capBinding: groups.some(group => group.length > 1),
      remainingByKind: { storage: remaining(0), packaging: remaining(1), pickup: 1, remedy: 1 } };
  });
  const benefitJobs = monthRows.flatMap(month => month.jobs);
  const feeKop = input.months * 2900;
  const ceilingKop = monthRows.reduce((sum, row) => sum + row.buyerBenefitKop, 0);
  const floorKop = input.months * 2500;
  const buyerNetKop = ceilingKop - feeKop;
  const operatorNetKop = feeKop - floorKop;
  const jointKop = buyerNetKop + operatorNetKop;
  let cumulative = 0;
  const cumulativeRows = monthRows.map((row) => {
    cumulative += row.buyerNetKop;
    return { period: row.period, cumulativeKop: cumulative };
  });
  let paybackPeriod = null;
  for (let i = 0; i < cumulativeRows.length; i += 1) {
    if (cumulativeRows.slice(i).every((row) => row.cumulativeKop >= 0)) {
      paybackPeriod = cumulativeRows[i].period;
      break;
    }
  }
  const benefitOccasions = benefitJobs.filter((x) => x.kind === 'storage').length;
  const confirmedOrdinaryKop = postageKop + ordinaryServicesKop - (existingEquivalent ? ceilingKop : 0);
  const spreadGeneralizedKop = postageKop + ordinaryServicesKop + feeKop - ceilingKop;
  const clusteredBenefitKop = homeCashKinds.reduce((sum, kind) =>
    sum + (bestHomeBenefit(candidates.filter(job => job.kind === kind))?.benefitKop ?? 0), 0);
  const clusteredGeneralizedKop = postageKop + ordinaryServicesKop + feeKop - clusteredBenefitKop;
  if (![postageKop + ordinaryServicesKop, confirmedOrdinaryKop, spreadGeneralizedKop, clusteredGeneralizedKop, ceilingKop, jointKop].every(Number.isSafeInteger)) {
    throw badInput('Quote amounts exceed safe integer range', { field: 'jobs', rule: 'safe_integer' });
  }
  const outcomeData = homeOutcomeAndReasons({
    stale: staleReasons,
    hardDecline: hard,
    conditional,
    economics: { buyerNetKop, operatorNetKop },
    periodCapBinding: monthRows.some(month => month.capBinding),
    existingEquivalent
  });
  const valueUnknown = unknownByPeriod.size > 0 || unknownOrdinaryPeriods.size > 0;
  const ordinaryGeneralizedKop = unknownOrdinaryPeriods.size || (existingEquivalent && valueUnknown) ? null : confirmedOrdinaryKop;
  const priceRowIds = [...new Set(input.jobs.map((job) => job.priceRowId).concat(['row-home-fee', 'row-home-storage-cost', 'row-home-packaging', 'row-home-pickup-cost', 'row-home-remedy']))];
  return {
    id: quoteId,
    quoteId,
    plan: 'home',
    scenarioKey: 'adjudicated-2026-11',
    outcome: outcomeData.outcome,
    version: input.version,
    expiresAt: iso(clockAt + 30 * MINUTE_MS),
    reasons: outcomeData.reasons,
    feeKop,
    buyerNetKop: valueUnknown ? null : existingEquivalent ? -feeKop : buyerNetKop,
    estimatedBuyerBenefitKop: valueUnknown ? null : existingEquivalent ? 0 : ceilingKop,
    verifiedSavingsKop: 0,
    savingsTruth: {
      verifiedSavingsKop: 0,
      estimatedBenefitKop: valueUnknown ? null : existingEquivalent ? 0 : ceilingKop,
      includesCallerAssumptions: true,
      estimateIsNotVerifiedSavings: true
    },
    operatorNetKop,
    jointKop: valueUnknown ? null : existingEquivalent ? -feeKop + operatorNetKop : jointKop,
    floorKop,
    ceilingKop: valueUnknown ? null : existingEquivalent ? 0 : ceilingKop,
    comparator: {
      id: comparator.id,
      label: comparator.label,
      baselineKop: ordinaryGeneralizedKop,
      evidence: comparator.evidence
    },
    paybackPeriod: outcomeData.outcome === 'buy' ? paybackPeriod : null,
    periods: monthRows.map(({ jobs, capBinding, ...row }, index) => {
      const ordinaryUnknown = unknownOrdinaryPeriods.has(row.period);
      const monthUnknown = ordinaryUnknown || unknownByPeriod.has(row.period);
      const ordinary = ordinaryUnknown || (existingEquivalent && monthUnknown) || staleReasons.length
        ? null : ordinaryByPeriod[index] - (existingEquivalent ? row.buyerBenefitKop : 0);
      const buyerNet = monthUnknown ? null : existingEquivalent ? -row.feeKop : row.buyerNetKop;
      return {
        ...row,
        startAt: iso(addMonthsClampedMoscow(startAt, index)),
        endAt: iso(addMonthsClampedMoscow(startAt, index + 1)),
        ordinaryGeneralizedKop: ordinary,
        subscribedGeneralizedKop: ordinary === null || buyerNet === null ? null : ordinary - buyerNet,
        buyerBenefitKop: monthUnknown ? null : existingEquivalent ? 0 : row.buyerBenefitKop,
        buyerNetKop: buyerNet
      };
    }),
    priceRowIds,
    evidence: {
      postageKop,
      ordinaryGeneralizedKop,
      spreadGeneralizedKop: valueUnknown ? null : spreadGeneralizedKop,
      clusteredGeneralizedKop: valueUnknown ? null : clusteredGeneralizedKop,
      benefitOccasions,
      support: 'verified-for-fixture only; production rights remain open',
      avoidedCost: {
        evidenceClass: 'assumption',
        inputField: 'avoidedCostKopByJob',
        source: 'caller_input',
        documentedMaximumKop: 9500,
        verifiedSavings: false,
        statement: 'user-entered or synthetic assumption accepted only for eligible storage rows within the documented 95 RUB fixture bound; it is not observed savings or verified external evidence'
      },
      allocation: 'least generalized cost for the stated calendar assuming the highest-value eligible use of each monthly allowance; benefitJobs lists only resolved components',
      remedy: 'zero base monetary value in quote; service remedy is a separate bounded ledger',
      checkout: 'monthly only; annual prepayment comparisons are admin scenarios'
    },
    inputSummary: { startAt: input.startAt, months: input.months, benefitJobs }
  };
}

function validateBusinessInput(input) {
  exactFields(input, ['version', 'locations', 'existingContract', 'savedMinutes', 'hourlyCostKop', 'lossPerMissKop', 'missBp', 'comparisonId']);
  requireString(input.version, 'version', 1, 120);
  if (!Array.isArray(input.locations) || input.locations.length < 1 || input.locations.length > 100) throw badInput('locations must contain 1–100 rows', { field: 'locations', rule: 'length' });
  requireEnum(input.existingContract, 'existingContract', ['covered', 'absent', 'unknown']);
  for (const field of ['savedMinutes', 'hourlyCostKop', 'lossPerMissKop']) {
    if (input[field] !== null) requireInt(input[field], field, 0, Number.MAX_SAFE_INTEGER);
  }
  requireInt(input.missBp, 'missBp', 0, 10000);
  requireString(input.comparisonId, 'comparisonId', 1, 120);
  if (!['metered-business', 'existing-equivalent'].includes(input.comparisonId)) throw badInput('unrecognized comparator', { field: 'comparisonId', rule: 'unknown_comparator' });
  const locationRefs = new Set();
  const slotRefs = new Set();
  input.locations.forEach((location, index) => {
    exactFields(location, ['locationId', 'slotIds', 'itemsPerWindow']);
    requireString(location.locationId, `locations[${index}].locationId`, 1, 120);
    if (locationRefs.has(location.locationId)) throw badInput('duplicate locations are invalid', { field: `locations[${index}].locationId`, rule: 'duplicate_location' });
    locationRefs.add(location.locationId);
    if (!Array.isArray(location.slotIds) || location.slotIds.length < 1) throw badInput('slotIds must be a non-empty array', { field: `locations[${index}].slotIds`, rule: 'length' });
    requireInt(location.itemsPerWindow, `locations[${index}].itemsPerWindow`, 1, 1000);
    for (const slotId of location.slotIds) {
      requireString(slotId, `locations[${index}].slotIds[]`, 1, 120);
      if (slotRefs.has(slotId)) throw badInput('duplicate slots are invalid', { field: `locations[${index}].slotIds`, rule: 'duplicate_slot' });
      slotRefs.add(slotId);
    }
  });
}

export function businessRateRow(db, version, items, serviceAt) {
  if (items < 1 || items > 30) return null;
  const rows = all(db, `SELECT * FROM price_row WHERE version = ? AND service = 'collection' AND minItems <= ? AND maxItems >= ? AND territory = 'fixture-moscow' AND vatBasis = 'excluding_vat_demo_basis' AND effectiveFrom <= ? AND (effectiveTo IS NULL OR effectiveTo > ?) ORDER BY minItems DESC`, version, items, items, serviceAt, serviceAt);
  return rows[0] ?? null;
}

export function computeBusinessQuote(db, input, clockAt, firm, quoteId = randomId('quote-business')) {
  validateBusinessInput(input);
  const stale = [];
  const hard = [];
  const conditional = [];
  const currentBook = currentPriceBook(db, clockAt);
  if (!currentBook || input.version !== currentBook.version) {
    stale.push(quoteReason('PRICE_VERSION', null, { requestedVersion: input.version, currentVersion: currentBook?.version ?? null }));
  }
  if (!firm) throw badInput('firm context is required for a business quote', { rule: 'firm_scope' });
  const existingEquivalent = firm.contractFlag === 'covered' || input.existingContract === 'covered' || COMPARATORS[input.comparisonId].existingEquivalent === true;
  if (existingEquivalent) hard.push(quoteReason('EXISTING_EQUIVALENT', null, { firmFlag: firm.contractFlag, disclosed: input.existingContract }));
  if (firm.contractFlag === 'unknown' || input.existingContract === 'unknown') conditional.push(quoteReason('RIGHTS_UNKNOWN', null, { firmFlag: firm.contractFlag, disclosed: input.existingContract }));

  const periodStart = startOfNextMoscowMonth(clockAt);
  const periodEnd = addMonthsClampedMoscow(periodStart, 1);
  let windows = 0;
  let meterKop = 0;
  const priceRowIds = new Set(['row-wrapper-first', 'row-wrapper-additional']);
  const slotDetails = [];
  const locationIds = input.locations.map((x) => x.locationId);
  for (const locationInput of input.locations) {
    const location = firmLocation(db, firm.id, locationInput.locationId);
    if (!location || !location.active) {
      hard.push(quoteReason('RIGHTS_DENIED', null, { locationId: locationInput.locationId, reason: 'unknown or inactive fixture location' }));
      continue;
    }
    if (location.authorized !== 1) {
      hard.push(quoteReason('RIGHTS_DENIED', null, { locationId: location.id, firmId: firm.id }));
      continue;
    }
    const branch = get(db, 'SELECT * FROM branch WHERE id = ?', location.branchId);
    if (!branch || branch.coverageStatus === 'unsupported' || branch.territory !== 'fixture-moscow') {
      stale.push(quoteReason('OUT_OF_SCOPE_RATE', null, { locationId: location.id, branchId: location.branchId, territory: branch?.territory ?? null }));
      continue;
    }
    if (branch.rightsStatus === 'denied') hard.push(quoteReason('RIGHTS_DENIED', null, { locationId: location.id, branchId: branch.id }));
    if (branch.coverageStatus === 'unknown' || branch.rightsStatus === 'unknown') conditional.push(quoteReason('RIGHTS_UNKNOWN', null, { locationId: location.id, branchId: branch.id }));
    if (branch.slackStatus === 'full') hard.push(quoteReason('CAPACITY_FULL', null, { locationId: location.id, branchId: branch.id }));
    if (branch.slackStatus === 'unknown') conditional.push(quoteReason('CAPACITY_UNKNOWN', null, { locationId: location.id, branchId: branch.id }));
    if (locationInput.slotIds.length > location.collectionLimit) {
      hard.push(quoteReason('CAPACITY_FULL', null, { locationId: location.id, limit: location.collectionLimit, requested: locationInput.slotIds.length }));
    }
    for (const slotId of locationInput.slotIds) {
      const slot = get(db, 'SELECT * FROM slot WHERE id = ?', slotId);
      if (!slot || slot.branchId !== branch.id || !['business', 'both'].includes(slot.planScope)) {
        stale.push(quoteReason('OUT_OF_SCOPE_RATE', null, { slotId, locationId: location.id, reason: 'slot is not a business fixture slot at this branch' }));
        continue;
      }
      if (slot.startAt < periodStart || slot.endAt > periodEnd) {
        stale.push(quoteReason('OUT_OF_SCOPE_RATE', null, { slotId, periodStart: iso(periodStart), periodEnd: iso(periodEnd), reason: 'slots must be inside one prospective billing period' }));
      }
      if (branch.validFrom > slot.startAt || branch.validTo !== null && branch.validTo <= slot.startAt) {
        stale.push(quoteReason('OUT_OF_SCOPE_RATE', null, { slotId, reason: 'branch verification outside service date' }));
      }
      const cutoffAt = moscowCollectionCutoff(slot);
      if (clockAt >= cutoffAt) {
        stale.push(quoteReason('OUT_OF_SCOPE_RATE', null, { slotId, cutoffAt: iso(cutoffAt), clockAt: iso(clockAt), reason: 'prior-day request cutoff before 18:00 Moscow was missed' }));
      }
      const serviceRow = businessRateRow(db, input.version, locationInput.itemsPerWindow, slot.startAt);
      if (!serviceRow) {
        stale.push(quoteReason('OUT_OF_SCOPE_RATE', null, { slotId, serviceDate: serviceDateMoscow(slot.startAt), itemsPerWindow: locationInput.itemsPerWindow }));
        continue;
      }
      priceRowIds.add(serviceRow.id);
      const occupancy = get(db, `SELECT COUNT(*) AS count FROM reservation WHERE slotId = ? AND status IN ('booked','served','operator_miss','seller_fault')`, slot.id).count;
      const remaining = slot.capacity - occupancy;
      if (remaining <= 0) hard.push(quoteReason('CAPACITY_FULL', null, { slotId, capacity: slot.capacity }));
      windows += 1;
      meterKop += serviceRow.amountKop;
      if (!Number.isSafeInteger(meterKop)) throw badInput('Meter exceeds safe integer range', { field: 'locations', rule: 'safe_integer' });
      slotDetails.push({ slotId, locationId: location.id, startAt: iso(slot.startAt), endAt: iso(slot.endAt), remainingCapacity: remaining, rateKop: serviceRow.amountKop, priceRowId: serviceRow.id, items: locationInput.itemsPerWindow });
    }
  }

  const year = quotaYear(db, firm.id, 'firm', periodStart);
  const usedCredits = get(db, `SELECT COUNT(*) AS count FROM credit c JOIN reservation r ON r.id = c.reservationId
    WHERE r.ownerId = ? AND c.contractYear = ? AND c.status = 'posted'`, firm.id, year).count;
  const yearRemaining = Math.max(0, 12 - usedCredits);
  const unresolved = get(db, `SELECT COUNT(*) AS count FROM reservation r JOIN period p ON p.id = r.periodId
    WHERE r.ownerId = ? AND r.plan = 'business' AND r.status = 'booked' AND p.contractYear = ? AND (SELECT COUNT(*) FROM credit c WHERE c.periodId = p.id AND c.status = 'posted') < 2`, firm.id, year).count;
  if (unresolved > 0 && yearRemaining > 0) conditional.push(quoteReason('CAPACITY_UNKNOWN', null, { unresolvedCommitments: unresolved, note: 'old unresolved commitments may consume the annual credit balance' }));

  const locationCount = input.locations.length;
  const wrapperKop = 90000 + 45000 * (locationCount - 1);
  const credit = creditMath({ windows, missBp: input.missBp, periodRemaining: 2, yearRemaining, creditKop: 50000 });
  const expectedCreditKop = credit.expectedKop;
  let adminSavingKop = null;
  if (input.savedMinutes !== null && input.hourlyCostKop !== null) {
    const product = input.savedMinutes * input.hourlyCostKop;
    if (!Number.isSafeInteger(product)) throw badInput('Quote amounts exceed safe integer range', { field: 'hourlyCostKop', rule: 'safe_integer' });
    adminSavingKop = roundHalfUpRatio(product, 60);
  }
  if (input.savedMinutes === null || input.hourlyCostKop === null) conditional.push(quoteReason('VALUE_UNKNOWN', null, { fields: ['savedMinutes', 'hourlyCostKop'].filter((x) => input[x] === null) }));
  const disruptionValueKop = 0; // live base scenario keeps m0=m1; disruption sensitivities belong to the admin model
  const ceilingKop = (adminSavingKop ?? 0) + disruptionValueKop + expectedCreditKop;
  if (!Number.isSafeInteger(ceilingKop) || !Number.isSafeInteger(meterKop + wrapperKop)) throw badInput('Quote amount exceeds safe integer range', { field: 'locations', rule: 'safe_integer' });
  const servicingKop = 12000;
  const reservationKop = 15000;
  const floorKop = expectedCreditKop + servicingKop + reservationKop;
  const buyerNetKop = ceilingKop - wrapperKop;
  const operatorNetKop = wrapperKop - floorKop;
  if (input.savedMinutes !== null && input.savedMinutes < 120 && disruptionValueKop <= 30000) {
    hard.push(quoteReason('VALUE_GATE', null, { savedMinutes: input.savedMinutes, requiredMinutes: 120, disruptionValueKop }));
  }
  if (adminSavingKop !== null && buyerNetKop <= 0) hard.push(quoteReason('BUYER_NET_NONPOSITIVE', null, { buyerNetKop }));
  if (operatorNetKop <= 0) hard.push(quoteReason('OPERATOR_NET_NONPOSITIVE', null, { operatorNetKop }));

  let outcome = 'buy';
  let reasons = [];
  if (stale.length) {
    outcome = 'stale';
    reasons = stale;
  } else if (hard.length) {
    outcome = 'decline';
    reasons = hard;
  } else if (conditional.length) {
    outcome = 'conditional';
    reasons = conditional;
  } else {
    reasons = [quoteReason('ELIGIBLE', null, { comparisonId: input.comparisonId, residualValue: 'admin saving plus expected service credit transfer' })];
  }
  const comparator = COMPARATORS[existingEquivalent ? 'existing-equivalent' : input.comparisonId];
  const knownCeiling = existingEquivalent ? 0 : adminSavingKop === null ? null : ceilingKop;
  const knownBuyerNet = knownCeiling === null ? null : knownCeiling - wrapperKop;
  return {
    id: quoteId,
    quoteId,
    plan: 'business',
    scenarioKey: 'adjudicated-2026-11',
    outcome,
    version: input.version,
    expiresAt: iso(clockAt + 30 * MINUTE_MS),
    reasons,
    feeKop: wrapperKop,
    buyerNetKop: knownBuyerNet,
    operatorNetKop,
    jointKop: knownBuyerNet === null ? null : knownBuyerNet + operatorNetKop,
    floorKop,
    ceilingKop: knownCeiling,
    comparator: {
      id: comparator.id,
      label: comparator.label,
      baselineKop: meterKop,
      evidence: comparator.evidence
    },
    paybackPeriod: outcome === 'buy' ? 1 : null,
    periods: [{ period: 1, startAt: iso(periodStart), endAt: iso(periodEnd), feeKop: wrapperKop, buyerBenefitKop: knownCeiling, buyerNetKop: knownBuyerNet, remainingByKind: { periodCredits: 2, contractYearCredits: yearRemaining } }],
    priceRowIds: [...priceRowIds],
    evidence: {
      rateScope: 'observed prior-day courier collection row, 11–30 pieces at 920 RUB per collection excluding VAT, with a separate pallet row not conflated; fixture Moscow and the 2026-06-25 bound are illustrative because the order link is unavailable, an older indexed rendering showed 800 RUB, and effective date, contract, address, capacity and VAT treatment beyond exclusion are unverified; 31–50 and same-day are outside this demo',
      wrapper: 'fictional coordination fee: 90000 + 45000 × additional locations',
      meteredParity: 'gross scheduled meter is indicative and not incremental Post revenue',
      expectedCredit: 'same rounded expected capped transfer is included on both buyer and operator sides',
      reliabilityDelta: 'zero in live base scenario',
      acquisition: 'unknown/excluded',
      timeAndDisruptionInputs: 'savedMinutes, hourlyCostKop, lossPerMissKop and missBp are user-entered planning assumptions unless separately evidenced; outputs are modeled sensitivity, never observed savings',
      evidenceClass: 'assumption'
    },
    meterKop,
    totalBeforeVatKop: wrapperKop + meterKop,
    creditExposure: {
      uncappedKop: credit.uncappedKop,
      expectedKop: expectedCreditKop,
      worstKop: credit.worstKop,
      postedKop: 0,
      reserveKop: credit.policyReserveKop
    },
    inputSummary: {
      periodStart: iso(periodStart),
      periodEnd: iso(periodEnd),
      windows,
      locations: locationCount,
      itemsPerWindow: input.locations.map((x) => x.itemsPerWindow),
      slots: slotDetails,
      savedMinutes: input.savedMinutes,
      hourlyCostKop: input.hourlyCostKop,
      missBp: input.missBp
    }
  };
}

export function positiveBusinessQuoteInput(slotIds) {
  const byBranch = [
    slotIds.filter((_, index) => index % 3 === 0),
    slotIds.filter((_, index) => index % 3 === 1),
    slotIds.filter((_, index) => index % 3 === 2)
  ];
  return {
    version: PRICE_VERSION,
    locations: [
      { locationId: 'loc-a', slotIds: byBranch[0], itemsPerWindow: 15 },
      { locationId: 'loc-b', slotIds: byBranch[1], itemsPerWindow: 15 },
      { locationId: 'loc-c', slotIds: byBranch[2], itemsPerWindow: 15 }
    ],
    existingContract: 'absent',
    savedMinutes: 120,
    hourlyCostKop: 90000,
    lossPerMissKop: 20000,
    missBp: 200,
    comparisonId: 'metered-business'
  };
}

export function homeBasketJobs(mode = 'spread') {
  const jobs = [];
  for (let i = 1; i <= 8; i += 1) {
    jobs.push({ jobRef: `parcel-${i}`, period: i, service: 'parcel', quantity: 1, priceRowId: i <= 6 ? 'row-postage-31311' : 'row-postage-51277', branchId: 'branch-a' });
  }
  const servicePeriods = mode === 'cluster' ? [2, 2, 2, 2] : [2, 5, 8, 11];
  servicePeriods.forEach((period, index) => {
    jobs.push({ jobRef: `storage-${index + 1}`, period, service: 'storage', quantity: 1, priceRowId: 'row-home-service-storage', branchId: 'branch-a' });
    jobs.push({ jobRef: `packaging-${index + 1}`, period, service: 'packaging', quantity: 1, priceRowId: 'row-home-service-packaging', branchId: 'branch-a' });
  });
  return jobs;
}

export function homeQuoteInput(mode = 'spread', startAtIso, version = PRICE_VERSION) {
  const jobs = homeBasketJobs(mode);
  const avoided = {};
  for (const job of jobs.filter((x) => x.service === 'storage')) avoided[job.jobRef] = mode === 'zero-value' ? 0 : 9500;
  return {
    version,
    startAt: startAtIso,
    months: 12,
    jobs,
    comparatorId: 'ordinary-final-basket',
    avoidedCostKopByJob: avoided
  };
}
