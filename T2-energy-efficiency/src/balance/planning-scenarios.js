import { parseJson } from '../db.js';
import { hasCapability } from '../auth.js';
import {
  allocateInvoiceAmounts,
  compareCapacity,
  compareNightTariff,
  payerShares,
  replayInvoice,
} from '../domain.js';
import {
  addDecimal,
  assertSafeMoney,
  clampLimit,
  cmpDecimal,
  decimalFromInt,
  decimalToString,
  divDecimal,
  exactMoneySum,
  fixedClockNow,
  mulDecimal,
  notFoundError,
  parseDecimal,
  requireInteger,
  requireIsoDate,
  requireKeys,
  requireNonEmptyString,
  roundHalfUp,
  subDecimal,
  validationError,
} from '../util.js';
import { measurementLadder, mulMoneyInt, optimizePortfolio } from './planning-core.js';
import {
  FUNDABLE_STATES,
  READ_ENVELOPE,
  accountContext,
  assignedProposalIds,
  proposalView,
  releasedProposalIds,
  requireInvoiceMoneyRead,
  requirePlanning,
  requireRegionPlanning,
  scopedProposals,
} from './planning-context.js';

export function portfolio(db, user, body) {
  requireKeys(body, [...READ_ENVELOPE, 'region', 'budgetK', 'teams', 'teamHoursPerMonth', 'horizonYears', 'includeDrafts', 'resource', 'facilityIds']);
  const region = requireNonEmptyString(body.region ?? user.region, 'region', 40);
  requireRegionPlanning(db, user, 'planning.read', region);
  const budgetK = assertSafeMoney(requireInteger(body.budgetK, 'budgetK', { min: 0 }));
  const teams = requireInteger(body.teams, 'teams', { min: 0, max: 500 });
  const teamHoursPerMonth = requireInteger(body.teamHoursPerMonth ?? 160, 'teamHoursPerMonth', { min: 1, max: 744 });
  const horizonYears = requireInteger(body.horizonYears ?? 3, 'horizonYears', { min: 1, max: 30 });
  if (body.includeDrafts !== undefined && typeof body.includeDrafts !== 'boolean') throw validationError('includeDrafts', 'expected boolean');
  const includeDrafts = body.includeDrafts !== false;
  if (body.facilityIds !== undefined && (!Array.isArray(body.facilityIds) || body.facilityIds.some((id) => typeof id !== 'string'))) {
    throw validationError('facilityIds', 'expected an array of facility ids');
  }
  const states = includeDrafts ? FUNDABLE_STATES : ['approved'];
  const committed = assignedProposalIds(db);
  const released = releasedProposalIds(db);
  const candidates = scopedProposals(db, user, region, states)
    .filter((row) => !body.resource || row.resource === body.resource)
    .filter((row) => !body.facilityIds || body.facilityIds.includes(row.facility_id));
  const blocked = [];
  const rows = [];
  for (const row of candidates) {
    if (released.has(row.id)) blocked.push({ row, reason: 'already_released' });
    else if (committed.has(row.id)) blocked.push({ row, reason: 'already_committed' });
    else rows.push(row);
  }

  const entries = rows.map((row) => ({ row, item: proposalView(db, row, { horizonYears }) }));
  const groups = new Map();
  for (const entry of entries) {
    const key = `${entry.row.facility_id}|${entry.row.account_id ?? ''}|${entry.row.measure}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const duplicates = [];
  const unique = [];
  for (const group of groups.values()) {
    group.sort((a, b) => Number(b.row.mandatory) - Number(a.row.mandatory) ||
      b.item.expectedNetK - a.item.expectedNetK || b.row.updated_at.localeCompare(a.row.updated_at, 'en') ||
      a.row.id.localeCompare(b.row.id, 'en'));
    unique.push(group[0]);
    for (const entry of group.slice(1)) duplicates.push({ id: entry.row.id, reason: 'duplicate_active_proposal', item: entry.item });
  }

  const capacityMinutes = teams * teamHoursPerMonth * 60;
  const optimized = optimizePortfolio(unique.map((entry) => ({ ...entry.item, id: entry.row.id })),
    { budgetK, capacityMinutes, horizonYears });
  const selected = optimized.selected.map(({ id, ...item }) => ({ ...item }));
  const entryById = new Map(unique.map((entry) => [entry.row.id, entry.item]));
  const deferredMap = new Map();
  for (const entry of blocked) {
    deferredMap.set(entry.row.id, { reason: entry.reason, item: proposalView(db, entry.row, { horizonYears }) });
  }
  for (const entry of duplicates) deferredMap.set(entry.id, { reason: entry.reason, item: entry.item });
  for (const entry of optimized.deferred) {
    deferredMap.set(entry.id, { reason: entry.reason, item: entryById.get(entry.id) });
  }
  const deferred = [...deferredMap.entries()].map(([proposalId, entry]) => ({
    ...(entry.item ?? { proposalId }), proposalId, reason: entry.reason,
  }));
  const frozen = scopedProposals(db, user, region, ['frozen']);
  const conservedReserveK = exactMoneySum(frozen.map((row) => row.capex_k));

  return {
    region,
    budgetK,
    teams,
    teamHoursPerMonth,
    capacityMinutes,
    horizonYears,
    includeDrafts,
    feasible: optimized.feasible,
    method: optimized.method,
    selected,
    deferred,
    totals: { ...optimized.totals, conservedReserveK },
    constraints: optimized.constraints,
    deficits: optimized.deficits,
    assumptions: [
      'Expected annual effect = baselineAnnualK × promisedEffectPercent/100 × rho; rho defaults to 1 when no verified history exists.',
      `Expected net benefit is undiscounted over ${horizonYears} years: expectedAnnualK × ${horizonYears} − capexK.`,
      `Crew capacity = teams × teamHoursPerMonth × 60 = ${capacityMinutes} minutes for the planning period.`,
      'Mandatory safety and verification proposals are reserved before discretionary work and are never silently dropped.',
      'Selection is a deterministic greedy benefit-per-constrained-resource heuristic with one-for-one swaps, not a claim of global optimality.',
      'Proposals sharing facility, account and measure are treated as duplicate interventions; only the strongest is funded.',
      'All monetary values are integer kopecks; no simulation writes to invoices, ledger entries or work records.',
    ],
    sourceRefs: [
      ...selected.map((item) => ({ kind: 'planning_proposal', id: item.proposalId, version: item.version, evidenceId: null })),
      ...frozen.map((row) => ({ kind: 'planning_proposal', id: row.id, version: row.version, evidenceId: null })),
    ],
  };
}

function resolveInvoice(db, accountId, body) {
  if (body.invoiceId) {
    const invoice = db.prepare('SELECT * FROM invoices WHERE id=? AND account_id=?').get(body.invoiceId, accountId);
    if (!invoice) throw notFoundError('unknown invoice for this account');
    return invoice;
  }
  const invoice = db.prepare(`SELECT * FROM invoices WHERE account_id=?
    AND (? IS NULL OR period_from=?) AND (? IS NULL OR period_to=?) ORDER BY period_to DESC,id LIMIT 1`)
    .get(accountId, body.periodFrom ?? null, body.periodFrom ?? null, body.periodTo ?? null, body.periodTo ?? null);
  if (!invoice) throw notFoundError('no invoice for comparison');
  return invoice;
}

function boundaryCorrection(body) {
  const boundary = body.boundary;
  if (!boundary || typeof boundary !== 'object' || Array.isArray(boundary)) throw validationError('boundary', 'expected an object');
  requireKeys(boundary, ['appliedRateK', 'contractRateK', 'quantity', 'vatRatePercent', 'priorCorrectionsK']);
  const applied = parseDecimal(String(boundary.appliedRateK), 'boundary.appliedRateK');
  const contract = parseDecimal(String(boundary.contractRateK), 'boundary.contractRateK');
  const quantity = parseDecimal(String(boundary.quantity), 'boundary.quantity');
  if (applied.num < 0n || contract.num < 0n || quantity.num < 0n) throw validationError('boundary', 'rates and quantity must be nonnegative');
  const baseK = roundHalfUp(mulDecimal(subDecimal(applied, contract), quantity));
  const vatRate = boundary.vatRatePercent === undefined ? decimalFromInt(0)
    : divDecimal(parseDecimal(String(boundary.vatRatePercent), 'boundary.vatRatePercent'), decimalFromInt(100));
  if (vatRate.num < 0n || cmpDecimal(vatRate, decimalFromInt(1)) > 0) throw validationError('boundary.vatRatePercent', 'must be in [0,100]');
  const vatK = roundHalfUp(mulDecimal(decimalFromInt(baseK), vatRate));
  const priorCorrectionsK = boundary.priorCorrectionsK === undefined ? 0
    : assertSafeMoney(requireInteger(boundary.priorCorrectionsK, 'boundary.priorCorrectionsK'));
  const correctionK = exactMoneySum([baseK, vatK, -priorCorrectionsK]);
  return {
    appliedRateK: decimalToString(applied),
    contractRateK: decimalToString(contract),
    quantity: decimalToString(quantity),
    baseK,
    vatK,
    priorCorrectionsK,
    correctionK,
    direction: baseK > 0 ? 'overpayment' : baseK < 0 ? 'underpayment' : 'tie',
    assumption: 'Rates and quantities are caller-supplied contractual inputs; no legal entitlement is inferred.',
  };
}

export function tariffScenario(db, user, body) {
  requireKeys(body, [...READ_ENVELOPE, 'accountId', 'invoiceId', 'periodFrom', 'periodTo', 'alternativeId', 'nightShare',
    'flatRate', 'dayRate', 'nightRate', 'capacityRate', 'energySpread', 'billedKw', 'annualKwh', 'boundary']);
  const account = accountContext(db, body.accountId);
  const scope = { region: account.region, facilityId: account.facility_id, accountId: account.id, resource: account.resource };
  requirePlanning(db, user, 'planning.read', scope);
  requireInvoiceMoneyRead(db, user, account);
  const invoice = resolveInvoice(db, account.id, body);
  const current = replayInvoice(db, invoice.id);
  const rights = payerShares(db, account.id, invoice.period_from, { through: invoice.period_to });
  const currentAllocation = rights ? allocateInvoiceAmounts(db, invoice.id, current, {}) : null;

  let alternative = null;
  let alternativeTerms = null;
  let alternativeAllocation = null;
  let eligibility = null;
  let comparable = false;
  let priceK = null;
  if (body.alternativeId) {
    alternativeTerms = db.prepare(`SELECT * FROM terms_versions WHERE id=? AND account_id=? AND kind='tariff' AND state='published'`)
      .get(body.alternativeId, account.id);
    if (!alternativeTerms) throw notFoundError('unknown alternative tariff for this account');
    alternative = replayInvoice(db, invoice.id, { forcedTariffId: body.alternativeId });
    alternativeAllocation = rights ? allocateInvoiceAmounts(db, invoice.id, alternative, {}) : null;
    eligibility = parseJson(alternativeTerms.terms_json, {}).eligibility ?? null;
    comparable = current.reproductionState === 'replayed' && alternative.reproductionState === 'replayed' &&
      current.lines.every((line, index) => line.quantity === alternative.lines[index]?.quantity &&
        line.unit === alternative.lines[index]?.unit);
    priceK = comparable ? exactMoneySum([current.replayedK, -alternative.replayedK]) : null;
  }

  const evidenceReviewed = Array.isArray(eligibility?.evidenceIds) && eligibility.evidenceIds.length > 0 && eligibility.evidenceIds.every((id) => {
    const evidence = db.prepare('SELECT reviewed_by,parent_kind,parent_id FROM evidence WHERE id=?').get(id);
    return evidence?.reviewed_by && evidence.parent_kind === 'account' && evidence.parent_id === account.id;
  });
  const canSwitch = Boolean(rights?.terms.payers.some((payer) => payer.canSwitch));
  const noticeOk = Boolean(eligibility?.noticeSatisfiedOn) && eligibility.noticeSatisfiedOn <= invoice.period_from;
  const switchCostK = Number.isSafeInteger(eligibility?.switchCostK) ? eligibility.switchCostK : null;
  const entitlementAllowed = Boolean(comparable && evidenceReviewed && eligibility?.zoneScheduleId && eligibility?.transmissionId &&
    noticeOk && canSwitch && switchCostK !== null && priceK !== null && priceK > switchCostK);

  let night = null;
  if (body.nightShare !== undefined) {
    if (body.flatRate === undefined || body.dayRate === undefined || body.nightRate === undefined) {
      throw validationError('nightRate', 'provide flatRate, dayRate and nightRate together with nightShare');
    }
    night = compareNightTariff({ nightShare: String(body.nightShare), flatRate: String(body.flatRate),
      dayRate: String(body.dayRate), nightRate: String(body.nightRate) });
  }
  let capacity = null;
  if ([body.capacityRate, body.energySpread, body.billedKw, body.annualKwh].some((value) => value !== undefined)) {
    if ([body.capacityRate, body.energySpread, body.billedKw, body.annualKwh].some((value) => value === undefined)) {
      throw validationError('capacityRate', 'provide capacityRate, energySpread, billedKw and annualKwh together');
    }
    capacity = compareCapacity({ capacityRate: String(body.capacityRate), energySpread: String(body.energySpread),
      billedKw: String(body.billedKw), annualKwh: String(body.annualKwh) });
  }
  const boundary = body.boundary === undefined ? null : boundaryCorrection(body);

  return {
    accountId: account.id,
    facilityId: account.facility_id,
    region: account.region,
    resource: account.resource,
    invoiceId: invoice.id,
    periodFrom: invoice.period_from,
    periodTo: invoice.period_to,
    current: {
      billedK: current.billedK,
      replayedK: current.replayedK,
      reproductionState: current.reproductionState,
      holds: current.invoiceHold ? [current.invoiceHold] : current.lines.filter((line) => line.hold).map((line) => line.hold),
      allocation: currentAllocation ? { billed: currentAllocation.billed, replayed: currentAllocation.replayed } : null,
      sourceRefs: current.sourceRefs,
    },
    alternative: alternative ? {
      tariffVersionId: alternativeTerms.id,
      tariffVersion: alternativeTerms.version,
      replayedK: alternative.replayedK,
      reproductionState: alternative.reproductionState,
      allocation: alternativeAllocation ? { billed: alternativeAllocation.billed, replayed: alternativeAllocation.replayed } : null,
      holds: alternative.invoiceHold ? [alternative.invoiceHold] : alternative.lines.filter((line) => line.hold).map((line) => line.hold),
      sourceRefs: alternative.sourceRefs,
    } : null,
    comparison: alternative ? {
      comparable,
      priceK,
      physicalK: 0,
      switchCostK,
      netAfterSwitchCostK: priceK === null || switchCostK === null ? null : exactMoneySum([priceK, -switchCostK]),
      note: 'Counterfactual at unchanged metered quantities: the difference is price-only and is not a booked saving.',
    } : null,
    eligibilityGates: alternative ? [{
      code: 'signed_entitlement',
      allowed: entitlementAllowed,
      reason: entitlementAllowed ? 'dated signed entitlement, reviewed evidence and positive net at matched usage'
        : 'signed eligibility, reviewed evidence, notice date, usage match or economic gate incomplete',
      sourceRefs: [{ kind: 'terms', id: alternativeTerms.id, version: alternativeTerms.version,
        evidenceId: eligibility?.evidenceIds?.[0] ?? null }],
    }] : [],
    rights: rights ? {
      termsId: rights.id,
      version: rights.version,
      lease: rights.lease ?? null,
      payers: (rights.terms.payers ?? []).map((payer) => ({ payer: payer.payer, share: payer.share,
        canSwitch: payer.canSwitch === true, canAdjust: payer.canAdjust === true, canPost: payer.canPost === true })),
    } : null,
    night,
    capacity,
    boundary,
    assumptions: [
      'Tariff replay uses published, dated terms and admitted reading intervals only.',
      'Alternative tariffs are evaluated on the same physical consumption; no meter or invoice is modified.',
      'Caller-supplied night shares and capacity parameters are scenario assumptions, not inferred load profiles.',
    ],
    sourceRefs: current.sourceRefs,
  };
}

export function measurementLadderOp(db, user, body) {
  requireKeys(body, [...READ_ENVELOPE, 'effectPercent', 'cvPercent', 'baselineMonths', 'postMonths', 'alphaPercent', 'powerPercent',
    'autocorrelation', 'frequencies', 'region']);
  return measurementLadder(body);
}

export function mpiCliff(db, user, body) {
  requireKeys(body, [...READ_ENVELOPE, 'region', 'asOf', 'penaltyPerDayK', 'dueSoonDays', 'limit']);
  const region = requireNonEmptyString(body.region ?? user.region, 'region', 40);
  requireRegionPlanning(db, user, 'planning.read', region);
  const asOf = body.asOf === undefined ? fixedClockNow(db).slice(0, 10) : requireIsoDate(body.asOf, 'asOf');
  const dueSoonDays = requireInteger(body.dueSoonDays ?? 45, 'dueSoonDays', { min: 0, max: 365 });
  const penaltyPerDayK = body.penaltyPerDayK === undefined ? null
    : assertSafeMoney(requireInteger(body.penaltyPerDayK, 'penaltyPerDayK', { min: 0 }));
  const limit = clampLimit(body.limit, 200, 500);
  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const rows = db.prepare(`SELECT meters.*, facilities.region FROM meters JOIN facilities ON facilities.id=meters.facility_id
    WHERE facilities.region=? AND meters.state='active' AND meters.verification_due IS NOT NULL
    ORDER BY meters.verification_due, meters.id LIMIT ?`).all(region, limit)
    .filter((row) => hasCapability(db, user.id, 'planning.read',
      { region, facilityId: row.facility_id, accountId: row.account_id, resource: row.resource }));
  const items = rows.map((row) => {
    const daysToDue = Math.round((Date.parse(`${row.verification_due}T00:00:00Z`) - asOfMs) / 86400000);
    const overdueDays = daysToDue < 0 ? -daysToDue : 0;
    const cliffK = overdueDays && penaltyPerDayK !== null ? mulMoneyInt(penaltyPerDayK, overdueDays) : null;
    return {
      meterId: row.id,
      facilityId: row.facility_id,
      accountId: row.account_id,
      resource: row.resource,
      register: row.register,
      verificationDue: row.verification_due,
      daysToDue,
      overdueDays,
      state: overdueDays > 0 ? 'overdue' : daysToDue <= dueSoonDays ? 'due_soon' : 'ok',
      cliffK,
      sourceRefs: [{ kind: 'meter', id: row.id, version: row.version, evidenceId: null }],
    };
  });
  return {
    region,
    asOf,
    dueSoonDays,
    penaltyPerDayK,
    items,
    totals: {
      overdue: items.filter((item) => item.state === 'overdue').length,
      dueSoon: items.filter((item) => item.state === 'due_soon').length,
      knownCliffK: exactMoneySum(items.map((item) => item.cliffK ?? 0)),
    },
    assumption: penaltyPerDayK === null
      ? 'No penalty rate supplied: dates are returned without a fabricated monetary cliff.'
      : 'Cliff value = caller-supplied penaltyPerDayK × overdue days; it is a contractual assumption, not an inferred tariff.',
  };
}

function winterSensitivity(db, body, region) {
  requireKeys(body.winter, ['deltaPercent', 'contractLimitK']);
  const delta = parseDecimal(String(body.winter.deltaPercent), 'winter.deltaPercent');
  if (cmpDecimal(delta, decimalFromInt(-100)) < 0 || cmpDecimal(delta, decimalFromInt(100)) > 0) {
    throw validationError('winter.deltaPercent', 'must be in [-100,100]');
  }
  const contractLimitK = body.winter.contractLimitK === undefined ? null
    : assertSafeMoney(requireInteger(body.winter.contractLimitK, 'winter.contractLimitK', { min: 0 }));
  const latest = db.prepare(`SELECT MAX(network_facts.period_to) AS period FROM network_facts
    JOIN facilities ON facilities.id=network_facts.facility_id
    WHERE facilities.region=? AND network_facts.resource='heat'`).get(region).period;
  if (!latest) {
    return { available: false, reason: 'no heat network facts for this region', deltaPercent: decimalToString(delta) };
  }
  const rows = db.prepare(`SELECT network_facts.payable_k FROM network_facts
    JOIN facilities ON facilities.id=network_facts.facility_id
    WHERE facilities.region=? AND network_facts.resource='heat' AND network_facts.period_to=?
    AND network_facts.payable_k IS NOT NULL`).all(region, latest);
  const baselineK = exactMoneySum(rows.map((row) => row.payable_k));
  const factor = addDecimal(decimalFromInt(1), divDecimal(delta, decimalFromInt(100)));
  const stressedK = roundHalfUp(mulDecimal(decimalFromInt(baselineK), factor));
  return {
    available: true,
    periodTo: latest,
    deltaPercent: decimalToString(delta),
    heatBaselineK: baselineK,
    stressedHeatK: stressedK,
    deltaK: exactMoneySum([stressedK, -baselineK]),
    contractLimitK,
    withinLimit: contractLimitK === null ? null : stressedK <= contractLimitK,
    assumption: 'Linear sensitivity on the latest observed heat payable; no weather-normalized physical model is inferred.',
  };
}

export function scenario(db, user, body) {
  requireKeys(body, [...READ_ENVELOPE, 'region', 'budgetK', 'teams', 'teamHoursPerMonth', 'horizonYears', 'includeDrafts',
    'resource', 'facilityIds', 'tariff', 'winter', 'measurement']);
  const region = requireNonEmptyString(body.region ?? user.region, 'region', 40);
  requireRegionPlanning(db, user, 'planning.read', region);
  const portfolioResult = portfolio(db, user, {
    region, budgetK: body.budgetK, teams: body.teams, teamHoursPerMonth: body.teamHoursPerMonth,
    horizonYears: body.horizonYears, includeDrafts: body.includeDrafts, resource: body.resource,
    facilityIds: body.facilityIds,
  });
  const tariff = body.tariff === undefined ? null : tariffScenario(db, user, body.tariff);
  const ladder = body.measurement === undefined ? null : measurementLadder(body.measurement);
  const winter = body.winter === undefined ? null : winterSensitivity(db, body, region);
  return {
    region,
    portfolio: portfolioResult,
    tariff,
    ladder,
    winter,
    isolation: 'Scenario execution is read-only: no invoice, ledger, work, tariff or proposal row is written.',
    assumptions: portfolioResult.assumptions,
  };
}
