import {
  addDecimal,
  cmpDecimal,
  decimalFromInt,
  decimalToNumber,
  decimalToString,
  divDecimal,
  exactMoneySum,
  localDateToUtcInstant,
  mulDecimal,
  parseDecimal,
  rational,
  roundHalfUp,
  subDecimal,
  validationError,
} from './util.js';
import { parseJson } from './db.js';
import { findRolloverWitness, replacementWitness } from './meter-history.js';

export function allocateAmount(amountK, shares) {
  const payers = Object.keys(shares).sort();
  if (!payers.length) return {};
  let total = rational(0n);
  const parsed = {};
  for (const payer of payers) {
    parsed[payer] = parseDecimal(String(shares[payer]), `shares.${payer}`);
    if (parsed[payer].num < 0n) throw validationError('payers', 'shares must be nonnegative');
    total = addDecimal(total, parsed[payer]);
  }
  if (cmpDecimal(total, rational(1n)) !== 0) throw validationError('payers', 'shares must total 1');
  const sign = amountK < 0 ? -1 : 1;
  const absolute = Math.abs(amountK);
  const amount = decimalFromInt(absolute);
  const initial = {};
  const remainders = [];
  let floorSum = 0;
  for (const payer of payers) {
    const exact = mulDecimal(amount, parsed[payer]);
    const floor = Number(exact.num / exact.den);
    initial[payer] = floor;
    floorSum += floor;
    remainders.push({ payer, rem: subDecimal(exact, decimalFromInt(floor)) });
  }
  let left = absolute - floorSum;
  remainders.sort((a, b) => {
    const cmp = cmpDecimal(b.rem, a.rem);
    return cmp || a.payer.localeCompare(b.payer);
  });
  for (const item of remainders) {
    if (!left) break;
    initial[item.payer] += 1;
    left -= 1;
  }
  const out = {};
  for (const payer of payers) out[payer] = sign * initial[payer];
  return out;
}

function readingSegments(db, meterId, from, to, revision) {
  return db.prepare(`SELECT s.*, CASE WHEN retirement.seq<=? THEN retirement.effective_at
      WHEN close.seq>? THEN NULL ELSE s.to_instant END AS effective_end
    FROM meter_segments s LEFT JOIN meter_segment_changes opened ON opened.segment_id=s.id
    LEFT JOIN meter_segment_changes close ON close.previous_id=s.id
    LEFT JOIN meter_retirements retirement ON retirement.segment_id=s.id
    WHERE s.meter_id=? AND s.state='active' AND COALESCE(opened.seq,0)<=?
    AND s.from_instant<=? AND (s.to_instant IS NULL OR s.to_instant>=? OR close.seq>?)
    ORDER BY s.from_instant,s.id`).all(revision, revision, meterId, revision, to, from, revision);
}

function meterDelta(segment, start, end, hasWitness = false) {
  const a = parseDecimal(start, 'reading.value');
  const b = parseDecimal(end, 'reading.value');
  let delta = subDecimal(b, a);
  if (delta.num < 0n) {
    const modulus = segment.rollover_modulus ? parseDecimal(segment.rollover_modulus) : null;
    if (!modulus || a.num < 0n || b.num < 0n || cmpDecimal(a, modulus) >= 0 || cmpDecimal(b, modulus) >= 0 ||
        !hasWitness) {
      throw validationError('intervalRefs', 'negative delta without documented single rollover');
    }
    delta = addDecimal(modulus, delta);
  }
  const factor = parseDecimal(segment.factor);
  if (factor.num <= 0n) throw validationError('intervalRefs', 'positive meter factor required');
  return mulDecimal(delta, factor);
}

function quantityAcrossSegments(db, meter, from, to, revision) {
  const segments = readingSegments(db, meter.id, from.observed_at, to.observed_at, revision)
    .filter((segment) => !segment.effective_end || segment.effective_end > from.observed_at);
  if (!segments.length || segments[0].from_instant > from.observed_at ||
      (segments.at(-1).effective_end && segments.at(-1).effective_end < to.observed_at)) {
    throw validationError('intervalRefs', 'meter segments do not cover the reading interval');
  }
  let quantity = rational(0n);
  let startValue = from.value;
  const evidenceIds = [];
  for (const [index, segment] of segments.entries()) {
    const next = segments[index + 1];
    if (!next) {
      if (index && to.observed_at === segment.from_instant && cmpDecimal(parseDecimal(to.value), parseDecimal(startValue)) !== 0) {
        throw validationError('intervalRefs', 'boundary reading does not match the witnessed opening value');
      }
      const rollover = index === 0 && cmpDecimal(parseDecimal(to.value), parseDecimal(startValue)) < 0 &&
        findRolloverWitness(db, meter, parseJson(to.evidence_json, []), from, to);
      quantity = addDecimal(quantity, meterDelta(segment, startValue, to.value, Boolean(rollover)));
      if (rollover) evidenceIds.push(rollover.id);
      break;
    }
    if (segment.effective_end !== next.from_instant) throw validationError('intervalRefs', 'meter segment overlap or gap');
    const closing = replacementWitness(db, meter, next.closing_evidence_id, 'meter_closing', next.from_instant);
    const opening = replacementWitness(db, meter, next.opening_evidence_id, 'meter_opening', next.from_instant);
    quantity = addDecimal(quantity, meterDelta(segment, startValue, closing.value));
    startValue = opening.value;
    evidenceIds.push(closing.id, opening.id);
  }
  return { quantity, evidenceIds };
}

export function quantityForInterval(db, ref, { revision = Number.MAX_SAFE_INTEGER } = {}) {
  const resolveReading = (id) => db.prepare(`WITH RECURSIVE revisions AS (
    SELECT * FROM readings WHERE id=? AND seq<=? UNION ALL
    SELECT r.* FROM readings r JOIN revisions old ON r.supersedes_id=old.id WHERE r.seq<=?)
    SELECT * FROM revisions WHERE status IN ('accepted','corrected') AND hold_code IS NULL ORDER BY seq DESC LIMIT 1`)
    .get(id, revision, revision);
  const from = resolveReading(ref.fromReadingId);
  const to = resolveReading(ref.toReadingId);
  if (!from || !to || from.meter_id !== ref.meterId || to.meter_id !== ref.meterId) {
    throw validationError('intervalRefs', 'admitted reading endpoints required on this meter');
  }
  if (from.register !== ref.register || to.register !== ref.register) throw validationError('intervalRefs.register', 'register mismatch');
  if (from.observed_at >= to.observed_at) throw validationError('intervalRefs', 'reading endpoints must be chronological');
  const meter = db.prepare('SELECT * FROM meters WHERE id=?').get(ref.meterId);
  if (!meter || from.unit !== meter.unit || to.unit !== meter.unit) throw validationError('intervalRefs', 'meter unit mismatch');
  return { ...quantityAcrossSegments(db, meter, from, to, revision),
    from: { ...from, status: 'accepted' }, to: { ...to, status: 'accepted' }, estimated: false };
}

function tariffVersions(db, accountId, fromDate, toDate, revision) {
  return db.prepare(`SELECT * FROM terms_versions WHERE account_id=? AND kind='tariff' AND state='published' AND seq<=? AND effective_from<? AND (effective_to IS NULL OR effective_to>?) ORDER BY effective_from,version`)
    .all(accountId, revision, toDate, fromDate).map((row) => ({ ...row, terms: parseJson(row.terms_json, {}) }));
}

function chooseTier(tiers) {
  return [...tiers].sort((a, b) => {
    if (a.through === null) return 1;
    if (b.through === null) return -1;
    return cmpDecimal(parseDecimal(String(a.through)), parseDecimal(String(b.through)));
  });
}

export function priceTieredQuantity(quantityInput, tiersInput, carriedInput = rational(0n)) {
  let remaining = typeof quantityInput?.num === 'bigint' ? quantityInput : parseDecimal(String(quantityInput), 'quantity');
  let carried = typeof carriedInput?.num === 'bigint' ? carriedInput : parseDecimal(String(carriedInput), 'carried');
  if (cmpDecimal(remaining, rational(0n)) < 0) throw validationError('quantity', 'negative usage');
  const tiers = chooseTier(tiersInput);
  if (!tiers.length) throw validationError('tariff.energy.tiers', 'missing tiers');
  let previous = null;
  for (const tier of tiers) {
    if (tier.through !== null) {
      const bound = parseDecimal(String(tier.through), 'tier.through');
      if (bound.num < 0n || (previous && cmpDecimal(bound, previous) <= 0)) throw validationError('tariff.energy.tiers', 'tier bounds must ascend');
      previous = bound;
    }
    if (parseDecimal(String(tier.rateK), 'tier.rateK').num < 0n) throw validationError('tier.rateK', 'rate must be nonnegative');
  }
  let amount = rational(0n);
  const parts = [];
  for (const [tierIndex, tier] of tiers.entries()) {
    if (cmpDecimal(remaining, rational(0n)) <= 0) break;
    const rate = parseDecimal(String(tier.rateK), 'tier.rateK');
    let capacity = null;
    if (tier.through !== null) {
      const bound = parseDecimal(String(tier.through), 'tier.through');
      capacity = subDecimal(bound, carried);
      if (cmpDecimal(capacity, rational(0n)) <= 0) continue;
    }
    const use = capacity === null || cmpDecimal(remaining, capacity) <= 0 ? remaining : capacity;
    const line = mulDecimal(use, rate);
    amount = addDecimal(amount, line);
    parts.push({ tierIndex, quantity: decimalToString(use), rateK: decimalToString(rate), amountK: roundHalfUp(line) });
    remaining = subDecimal(remaining, use);
    carried = addDecimal(carried, use);
  }
  if (cmpDecimal(remaining, rational(0n)) > 0) throw validationError('tariff.energy.tiers', 'unbounded final tier missing');
  return { amount, roundedK: roundHalfUp(amount), parts, carried };
}

function tariffForInstant(versions, instant, zone, forcedTariffId = null) {
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: zone }).format(new Date(instant));
  const matching = versions.filter((row) => (forcedTariffId ? row.id === forcedTariffId : !row.terms.compareOnly) && row.effective_from <= date && (!row.effective_to || row.effective_to > date));
  return matching.at(-1) || null;
}

export function replayInvoice(db, invoiceId, { forcedTariffId = null, revision = Number.MAX_SAFE_INTEGER } = {}) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id=? AND seq<=?').get(invoiceId, revision);
  if (!invoice) throw validationError('invoiceId', 'unknown invoice', 'not_found', 404);
  const lines = db.prepare('SELECT * FROM invoice_lines WHERE invoice_id=? ORDER BY line_key').all(invoiceId);
  const versions = tariffVersions(db, invoice.account_id, invoice.period_from, invoice.period_to, revision);
  const outLines = [];
  const facility = db.prepare(`SELECT fv.time_zone FROM accounts a JOIN facility_versions fv ON fv.facility_id=a.facility_id
    LEFT JOIN facility_version_publications opened ON opened.version_id=fv.id
    LEFT JOIN facility_version_publications closed ON closed.previous_id=fv.id
    WHERE a.id=? AND fv.state='published' AND COALESCE(opened.seq,fv.seq)<=? AND fv.effective_from<=?
      AND (fv.effective_to IS NULL OR fv.effective_to>? OR closed.seq>?)
    ORDER BY fv.version DESC LIMIT 1`).get(invoice.account_id, revision, invoice.period_from, invoice.period_from, revision);
  const zone = facility?.time_zone;
  const forced = versions.find((version) => version.id === forcedTariffId);
  const carriedByRegister = new Map();
  const coveredIntervals = new Set();
  const usedVersions = new Map();
  let replayedK = 0;
  for (const line of lines) {
    const refs = forced?.terms.comparisonProfile?.[line.line_key] ?? parseJson(line.interval_refs_json, []);
    const lineParts = [];
    let quantityTotal = rational(0n);
    const exactParts = new Map();
    let lineHold = null;
    try {
      if (!zone || !refs.length) throw validationError('intervalRefs', 'billing zone and admitted reading intervals required');
      const firstBoundary = localDateToUtcInstant(invoice.period_from, zone);
      const lastBoundary = localDateToUtcInstant(invoice.period_to, zone);
      const intervals = refs.map((ref) => ({ ref, usage: quantityForInterval(db, ref, { revision }), meter: db.prepare('SELECT * FROM meters WHERE id=?').get(ref.meterId) }));
      const byRegister = Map.groupBy(intervals, ({ ref }) => `${ref.meterId}:${ref.register}`);
      for (const sequence of byRegister.values()) {
        sequence.sort((a, b) => a.usage.from.observed_at.localeCompare(b.usage.from.observed_at));
        if (sequence[0].usage.from.observed_at !== firstBoundary || sequence.at(-1).usage.to.observed_at !== lastBoundary ||
            sequence.some((item, index) => index && sequence[index - 1].usage.to.id !== item.usage.from.id)) {
          throw validationError('intervalRefs', 'intervals do not continuously cover the local billing period');
        }
      }
      intervals.sort((a, b) => a.usage.from.observed_at.localeCompare(b.usage.from.observed_at));
      for (const item of intervals) {
        quantityTotal = addDecimal(quantityTotal, item.usage.quantity);
        if (item.meter.account_id !== invoice.account_id || item.meter.unit !== line.unit || item.meter.boundary !== 'own') {
          throw validationError('intervalRefs', 'meter is outside the invoice account, unit or supported boundary');
        }
        const endDate = new Intl.DateTimeFormat('sv-SE', { timeZone: zone }).format(new Date(item.usage.to.observed_at));
        if (item.meter.verification_due && endDate > item.meter.verification_due) throw validationError('intervalRefs', 'meter verification expired');
        const intervalKey = `${item.usage.from.id}:${item.usage.to.id}`;
        if (coveredIntervals.has(intervalKey)) throw validationError('intervalRefs', 'duplicate billed interval');
        coveredIntervals.add(intervalKey);
        const version = tariffForInstant(versions, item.usage.from.observed_at, zone, forcedTariffId);
        if (!version) throw validationError('tariff', 'missing dated tariff version');
        if (version.effective_to && item.usage.to.observed_at > localDateToUtcInstant(version.effective_to, zone)) {
          throw validationError('tariff', 'missing endpoint at dated tariff boundary');
        }
        usedVersions.set(version.id, version);
        const energy = version.terms.energy;
        const registerRule = energy?.registers?.find((r) => r.register === item.ref.register);
        if (!registerRule) throw validationError('tariff.energy.registers', 'register is unsupported');
        const accumulation = energy.accumulation || 'slice';
        const registerKey = `${item.ref.meterId}:${item.ref.register}`;
        const key = accumulation === 'billing_period' ? registerKey : `${version.id}:${registerKey}`;
        const carried = carriedByRegister.get(key) || rational(0n);
        const priced = priceTieredQuantity(item.usage.quantity, registerRule.tiers, carried);
        carriedByRegister.set(key, priced.carried);
        for (const part of priced.parts) {
          const partKey = `${version.id}:${registerKey}:${part.tierIndex}`;
          const exact = mulDecimal(parseDecimal(part.quantity), parseDecimal(part.rateK));
          exactParts.set(partKey, addDecimal(exactParts.get(partKey) ?? rational(0n), exact));
        }
        lineParts.push({
          meterId: item.ref.meterId,
          register: item.ref.register,
          fromReadingId: item.usage.from.id,
          toReadingId: item.usage.to.id,
          quantity: decimalToString(item.usage.quantity),
          unit: line.unit,
          tariffVersionId: version.id,
          tierParts: priced.parts,
          ...(item.usage.evidenceIds.length ? { meterEvidenceIds: item.usage.evidenceIds } : {}),
        });
      }
    } catch (err) {
      lineHold = { code: err.code || 'unsupported', message: err.message, details: err.details || null };
    }
    const rounded = lineHold ? null : exactMoneySum([...exactParts.values()].map(roundHalfUp));
    if (rounded !== null) replayedK = exactMoneySum([replayedK, rounded]);
    outLines.push({
      id: line.id,
      lineKey: line.line_key,
      component: line.component,
      supplierQuantity: line.quantity,
      quantity: lineHold ? null : decimalToString(quantityTotal),
      unit: line.unit,
      billedK: line.amount_k,
      replayedK: rounded,
      hold: lineHold,
      intervalParts: lineParts,
      sourceRefs: [
        { kind: 'invoice_line', id: line.id, version: invoice.version, evidenceId: invoice.evidence_id },
        ...lineParts.map((part) => ({ kind: 'reading_interval', id: `${part.fromReadingId}:${part.toReadingId}`, version: invoice.version, evidenceId: null })),
      ],
    });
  }
  let vatK = 0;
  let fixedK = 0;
  let demandK = 0;
  const chargeRules = [...usedVersions.values()].map(({ terms }) => ({ fixedK: terms.fixedK ?? '0', demand: terms.demand ?? null, vat: terms.vat }));
  let invoiceHold = null;
  try {
    const charge = chargeRules[0];
    if (!charge?.vat || chargeRules.some((rule) => JSON.stringify(rule) !== JSON.stringify(charge))) {
      throw validationError('tariff', 'unsupported invoice charge basis');
    }
    fixedK = roundHalfUp(parseDecimal(String(charge.fixedK), 'fixedK'));
    if (charge.demand) {
      const demand = charge.demand;
      const evidence = db.prepare('SELECT * FROM evidence WHERE id=?').get(demand.evidenceId ?? '');
      const determinant = parseJson(evidence?.claims_json, []).find((claim) => claim.kind === 'billed_demand' &&
        claim.accountId === invoice.account_id && claim.invoiceNumber === invoice.invoice_number &&
        claim.periodFrom === invoice.period_from && claim.periodTo === invoice.period_to &&
        cmpDecimal(parseDecimal(claim.billedKw), parseDecimal(demand.billedKw)) === 0);
      if (!evidence?.reviewed_by || evidence.kind !== 'billed_demand' || evidence.parent_kind !== 'account' ||
          evidence.parent_id !== invoice.account_id || !determinant) {
        throw validationError('demand', 'reviewed billed-demand determinant for this supplier invoice required');
      }
      const excess = subDecimal(parseDecimal(demand.billedKw), parseDecimal(demand.includedKw));
      demandK = excess.num > 0n ? roundHalfUp(mulDecimal(excess, parseDecimal(demand.rateKPerKw))) : 0;
    }
    const energyK = replayedK;
    replayedK = exactMoneySum([energyK, fixedK, demandK]);
    if (charge.vat.mode === 'exclusive') {
      const bases = { energy: energyK, all: replayedK, energy_and_fixed: exactMoneySum([energyK, fixedK]) };
      if (!Object.hasOwn(bases, charge.vat.taxableGroup)) throw validationError('vat', 'supported taxable group required');
      vatK = roundHalfUp(mulDecimal(decimalFromInt(bases[charge.vat.taxableGroup]), parseDecimal(charge.vat.rate, 'vat.rate')));
      replayedK = exactMoneySum([replayedK, vatK]);
    } else if (charge.vat.mode !== 'inclusive') throw validationError('vat', 'unknown VAT basis');
  } catch (error) {
    invoiceHold = { code: error.code, message: error.message };
  }
  const billedK = exactMoneySum(lines.map((line) => line.amount_k));
  const held = Boolean(invoiceHold) || !outLines.length || outLines.some((line) => line.hold);
  return {
    invoiceId,
    accountId: invoice.account_id,
    periodFrom: invoice.period_from,
    periodTo: invoice.period_to,
    billedK,
    replayedK: held ? null : replayedK,
    reproductionState: held ? 'held' : 'replayed',
    invoiceHold,
    demandK,
    vatK,
    fixedK,
    lines: outLines,
    sourceRefs: [{ kind: 'invoice', id: invoice.id, version: invoice.version, evidenceId: invoice.evidence_id }],
  };
}

export function payerShares(db, accountId, date, { revision = Number.MAX_SAFE_INTEGER, through = null } = {}) {
  const row = db.prepare(`SELECT * FROM terms_versions WHERE account_id=? AND kind='rights' AND state='published' AND seq<=? AND effective_from<=? AND (effective_to IS NULL OR effective_to>?) ORDER BY effective_from DESC,version DESC LIMIT 1`)
    .get(accountId, revision, date, date);
  if (!row || (through && row.effective_to && row.effective_to < through)) return null;
  const terms = parseJson(row.terms_json, {});
  const shares = {};
  for (const payer of terms.payers || []) shares[payer.payer] = payer.share;
  return { id: row.id, version: row.version, terms, shares, lease: terms.lease };
}

export function allocateInvoiceAmounts(db, invoiceId, replay, options) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id=?').get(invoiceId);
  const rights = payerShares(db, invoice.account_id, invoice.period_from, { ...options, through: invoice.period_to });
  if (!rights) return { billed: {}, replayed: {}, rights: null };
  const lines = replay.lines.map((line) => ({
    id: line.id,
    billed: allocateAmount(line.billedK, rights.shares),
    replayed: line.replayedK === null ? {} : allocateAmount(line.replayedK, rights.shares),
  }));
  const sumShares = (parts) => Object.fromEntries(Object.keys(rights.shares).map((payer) =>
    [payer, exactMoneySum(parts.map((part) => part[payer] ?? 0))]));
  const extra = ['fixedK', 'demandK', 'vatK'].map((key) => replay[key] ?? 0).filter((amount) => amount !== 0);
  return {
    billed: sumShares(lines.map((line) => line.billed)),
    replayed: replay.replayedK === null ? {} : sumShares([
      ...lines.map((line) => line.replayed), ...extra.map((amount) => allocateAmount(amount, rights.shares)),
    ]),
    rights,
    lines,
  };
}

export function decomposition({ billedDeltaK, physicalK, priceK, readingErrorK, shares = null, sharesStable = true }) {
  const unresolvedBeforePayer = billedDeltaK - physicalK - priceK - readingErrorK;
  const buckets = {
    physical: physicalK,
    price: priceK,
    reading_error: readingErrorK,
    other_payer: 0,
    unresolved: unresolvedBeforePayer,
  };
  if (shares && sharesStable) {
    let landlord = 0;
    for (const [key, amount] of [['physical', physicalK], ['price', priceK], ['reading_error', readingErrorK]]) {
      const allocated = allocateAmount(amount, shares);
      landlord += allocated.landlord || 0;
      buckets[key] -= allocated.landlord || 0;
    }
    buckets.other_payer = landlord;
  } else if (shares && !sharesStable) {
    buckets.unresolved = billedDeltaK;
    buckets.physical = 0;
    buckets.price = 0;
    buckets.reading_error = 0;
    buckets.other_payer = 0;
  }
  buckets.sum = buckets.physical + buckets.price + buckets.reading_error + buckets.other_payer + buckets.unresolved;
  return buckets;
}

export function simpleBill(units, rateK) {
  return roundHalfUp(mulDecimal(parseDecimal(String(units), 'units'), parseDecimal(String(rateK), 'rateK')));
}

export function compareNightTariff({ nightShare, flatRate = '0.975', dayRate = '1.15', nightRate = '0.65' }) {
  const s = parseDecimal(String(nightShare), 'nightShare');
  if (cmpDecimal(s, rational(0n)) < 0 || cmpDecimal(s, rational(1n)) > 0) throw validationError('nightShare', 'must be in [0,1]');
  const flat = parseDecimal(String(flatRate), 'flatRate');
  const day = parseDecimal(String(dayRate), 'dayRate');
  const night = parseDecimal(String(nightRate), 'nightRate');
  if (day.num < 0n || night.num < 0n) throw validationError('rates', 'rates must be nonnegative');
  if (cmpDecimal(flat, rational(0n)) <= 0) throw validationError('flatRate', 'must be positive');
  const zoned = addDecimal(mulDecimal(s, night), mulDecimal(subDecimal(rational(1n), s), day));
  const difference = subDecimal(zoned, flat);
  const relative = mulDecimal(divDecimal(difference, flat), decimalFromInt(100));
  const denominator = subDecimal(night, day);
  let breakEven = null;
  if (cmpDecimal(denominator, rational(0n)) !== 0) {
    const candidate = divDecimal(subDecimal(flat, day), denominator);
    if (cmpDecimal(candidate, rational(0n)) >= 0 && cmpDecimal(candidate, rational(1n)) <= 0) breakEven = decimalToString(candidate);
  }
  return {
    zonedRate: decimalToString(zoned),
    flatRate: decimalToString(flat),
    differenceRate: decimalToString(difference),
    relativePercent: decimalToNumber(relative),
    breakEvenShare: breakEven,
    verdict: cmpDecimal(difference, rational(0n)) > 0 ? 'loses' : cmpDecimal(difference, rational(0n)) < 0 ? 'wins' : 'tie',
  };
}

export function compareCapacity({ capacityRate, energySpread, billedKw, annualKwh }) {
  const c = parseDecimal(String(capacityRate), 'capacityRate');
  const spread = parseDecimal(String(energySpread), 'energySpread');
  const kw = parseDecimal(String(billedKw), 'billedKw');
  const kwh = parseDecimal(String(annualKwh), 'annualKwh');
  if (cmpDecimal(kw, rational(0n)) <= 0) throw validationError('billedKw', 'must be strictly positive');
  if (cmpDecimal(kwh, rational(0n)) < 0 || cmpDecimal(c, rational(0n)) < 0) throw validationError('capacity', 'rates and consumption must be nonnegative');
  const annualHours = divDecimal(kwh, kw);
  let threshold = null;
  if (cmpDecimal(spread, rational(0n)) > 0) threshold = divDecimal(mulDecimal(decimalFromInt(12), c), spread);
  const savingPerKwYear = threshold ? subDecimal(mulDecimal(spread, kwh), mulDecimal(mulDecimal(decimalFromInt(12), c), kw)) : rational(0n);
  return {
    annualHours: decimalToNumber(annualHours),
    thresholdHours: threshold ? decimalToNumber(threshold) : null,
    positiveBreakEven: threshold !== null,
    savingPerKwYear: decimalToString(savingPerKwYear),
    verdict: threshold ? (cmpDecimal(annualHours, threshold) > 0 ? 'wins' : cmpDecimal(annualHours, threshold) < 0 ? 'loses' : 'tie') : 'none',
  };
}

const T95 = {
  1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571,
  6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228,
  11: 2.201, 12: 2.179, 13: 2.160, 14: 2.145, 15: 2.131,
  16: 2.120, 17: 2.110, 18: 2.101, 19: 2.093, 20: 2.086,
  21: 2.080, 22: 2.074, 23: 2.069, 24: 2.064, 25: 2.060,
  26: 2.056, 27: 2.052, 28: 2.048, 29: 2.045, 30: 2.042,
};

function conditionalResearchMde() {
  const cv = 0.08;
  const critical = 1.96 + 0.84;
  const mde = (baselineMonths, postMonths) =>
    Number((100 * critical * cv * Math.sqrt(1 / baselineMonths + 1 / postMonths)).toFixed(1));
  return { cv8_12x12Percent: mde(12, 12), cv8_6x12Percent: mde(6, 12), cvPercent: 8,
    model: 'independent normal model, two-sided 5% significance and 80% target power' };
}

export function pairedVerification(pairs, materialityPercent, { confounded = false, serviceCurtailed = false, dependent = false } = {}) {
  if (!Array.isArray(pairs)) throw validationError('pairs', 'expected array');
  const materiality = Number(materialityPercent);
  if (!Number.isFinite(materiality) || materiality <= 0) throw validationError('materiality', 'must be positive');
  const missing = [];
  const months = new Set();
  if (pairs.length < 12) missing.push('fewer than 12 independent matched pairs');
  for (const [index, pair] of pairs.entries()) {
    if (!pair || typeof pair.month !== 'string') missing.push(`pair ${index}: missing month`);
    else if (months.has(pair.month)) missing.push(`pair ${index}: duplicated month`);
    if (pair?.month) months.add(pair.month);
    if (!Number.isFinite(pair?.effectPercent)) missing.push(`pair ${index}: missing paired effect`);
    if (pair?.baseline !== undefined && !(pair.baseline > 0)) missing.push(`pair ${index}: nonpositive treated baseline`);
  }
  if (confounded) missing.push('known confound or uncontrolled weather/hours/occupancy/offset/meter change');
  if (serviceCurtailed) missing.push('service parity is not demonstrated');
  if (dependent) missing.push('suspected serial dependence');
  const values = pairs.map((pair) => pair?.effectPercent).filter(Number.isFinite);
  if (missing.length) {
    return {
      state: 'insufficient',
      missing,
      effectMeanPercent: null,
      lowerPercent: null,
      upperPercent: null,
      mde: conditionalResearchMde(),
    };
  }
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  const sd = Math.sqrt(variance);
  const t = T95[values.length - 1] || 1.96;
  const margin = t * sd / Math.sqrt(values.length);
  const lower = mean - margin;
  const upper = mean + margin;
  let state = 'insufficient';
  if (upper < -materiality) state = 'confirmed';
  else if (lower <= 0 && upper >= 0) state = 'insufficient';
  else state = 'effect_size_not_confirmed';
  return {
    state,
    missing: [],
    effectMeanPercent: mean,
    lowerPercent: lower,
    upperPercent: upper,
    materialityPercent: materiality,
    mde: conditionalResearchMde(),
  };
}

export function f3Value({ probability, dispatchWinK = 160000, dispatchLossK = -140000, reconcileWinK = -20000, reconcileLossK = 280000, perfectWinK = 160000, perfectLossK = 280000 }) {
  const p = Number(probability);
  const dispatch = p * dispatchWinK + (1 - p) * dispatchLossK;
  const reconcile = p * reconcileWinK + (1 - p) * reconcileLossK;
  const best = Math.max(dispatch, reconcile, 0);
  const perfect = p * perfectWinK + (1 - p) * perfectLossK;
  return {
    dispatchEVK: Math.round(dispatch),
    reconcileEVK: Math.round(reconcile),
    bestCurrentEVK: Math.round(best),
    perfectInformationGrossEVK: Math.round(perfect),
    perfectInformationIncrementK: Math.round(perfect - best),
  };
}

export function constructedCheckBoundary(probability) {
  const p = parseDecimal(String(probability), 'probability');
  if (p.num < 0n || p.num > p.den) throw validationError('probability', 'must be in [0,1]');
  const value = subDecimal(mulDecimal(decimalFromInt(10000), p), decimalFromInt(2000));
  return { valueK: roundHalfUp(value), breakEven: 0.2, positive: value.num > 0n, tie: value.num === 0n };
}
