import {projectedRows} from './plan-lookup.js';
import { parseJson, iso, collapseWhitespace } from './canonical.js';
import { all, one } from './db.js';
import { binMatchesPair, matchPlanRows, norm } from './routing.js';

export class DomainError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function fail(status, code, message, details = {}) {
  throw new DomainError(status, code, message, details);
}

export function factValueParser(field, value) {
  if (value === null || value === undefined) return null;
  if (field === 'weightG') {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (field === 'active') return String(value) === 'true';
  if (field === 'dimensionsMm') {
    try {
      const parsed = JSON.parse(value);
      if (!parsed || typeof parsed !== 'object') return null;
      const dims = { l: Number(parsed.l), w: Number(parsed.w), h: Number(parsed.h) };
      return Object.values(dims).every((n) => Number.isSafeInteger(n) && n > 0) ? dims : null;
    } catch {
      return null;
    }
  }
  return String(value);
}

const FIELD_AUTHORITY = {
  identifier: ['registration', 'supervisor', 'incoming', 'measurement', 'operator'],
  office: ['registration', 'supervisor', 'incoming', 'operator'],
  kind: ['registration', 'supervisor', 'incoming', 'operator'],
  category: ['registration', 'supervisor', 'incoming', 'operator'],
  method: ['registration', 'supervisor', 'incoming', 'operator'],
  class: ['registration', 'supervisor', 'incoming', 'operator'],
  grade: ['registration', 'supervisor', 'incoming', 'operator'],
  country: ['registration', 'supervisor', 'incoming', 'operator'],
  expiryAt: ['registration', 'supervisor', 'incoming', 'operator'],
  destinationIndex: ['incoming', 'supervisor', 'registration', 'operator'],
  active: ['incoming', 'supervisor', 'registration', 'operator'],
  weightG: ['measurement', 'registration', 'supervisor', 'operator'],
  dimensionsMm: ['measurement', 'registration', 'supervisor', 'operator'],
  address: ['registration', 'incoming', 'supervisor', 'operator'],
};

function sourceRank(field, source) {
  const list = FIELD_AUTHORITY[field] ?? ['registration', 'incoming', 'measurement', 'supervisor', 'operator'];
  const index = list.indexOf(source);
  return index === -1 ? list.length + 10 : index;
}

export function activeFactState(db, legId, now) {
  const rows = all(db, 'SELECT * FROM fact WHERE legId=? ORDER BY field ASC, revision DESC, createdAt DESC', legId);
  const current = rows.filter(row => (row.receivedAt === null || row.receivedAt <= now)
    && (row.effectiveFrom === null || row.effectiveFrom <= now)
    && (row.effectiveTo === null || now < row.effectiveTo));
  const superseded = new Set(current.filter(row => row.verification === 'verified').flatMap(row =>
    parseJson(row.supersedesFactIds, []).filter(id => rows.some(target => target.factId === id
      && target.field === row.field && target.revision < row.revision))));
  const byField = new Map();
  for (const row of current) {
    if (superseded.has(row.factId)) continue;
    if (!byField.has(row.field)) byField.set(row.field, []);
    byField.get(row.field).push(row);
  }
  const values = {};
  const conflicts = {};
  const provenance = {};
  const asserted = {};
  const absent = {};
  for (const [field, fieldRows] of byField.entries()) {
    const verified = fieldRows.filter((row) => row.verification === 'verified');
    const assertedRows = fieldRows.filter((row) => row.verification === 'asserted');
    if (assertedRows.length) asserted[field] = assertedRows.map((row) => ({ factId: row.factId, value: row.value, actorId: row.actorId, basis: row.basis }));
    if (!verified.length) {
      if (fieldRows.some((row) => row.verification === 'absent')) absent[field] = true;
      values[field] = null;
      continue;
    }
    let bestRank = Infinity;
    for (const row of verified) bestRank = Math.min(bestRank, sourceRank(field, row.source));
    const best = verified.filter((row) => sourceRank(field, row.source) === bestRank);
    const distinct = new Map();
    for (const row of best) {
      const key = row.value === null ? '<null>' : String(row.value);
      if (!distinct.has(key)) distinct.set(key, []);
      distinct.get(key).push(row);
    }
    if (distinct.size > 1) {
      conflicts[field] = [...distinct.values()].flat().map((row) => ({
        factId: row.factId,
        value: row.value,
        source: row.source,
        revision: row.revision,
        recordId: row.recordId,
      }));
      values[field] = null;
      provenance[field] = conflicts[field].map((row) => row.factId);
      continue;
    }
    const row = best[0];
    values[field] = factValueParser(field, row.value);
    provenance[field] = [row.factId];
  }
  return { values, conflicts, provenance, asserted, absent, rows, current: current.filter(row => !superseded.has(row.factId)) };
}

export function parseDims(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function fitsWithRotation(itemDims, binDims) {
  if (!itemDims || !binDims) return false;
  const item = [Number(itemDims.l), Number(itemDims.w), Number(itemDims.h)].sort((a, b) => a - b);
  const bin = [Number(binDims.l), Number(binDims.w), Number(binDims.h)].sort((a, b) => a - b);
  return [...item, ...bin].every(n => Number.isSafeInteger(n) && n > 0)
    && item.every((size, axis) => size <= bin[axis]);
}

export function pendingForBin(db, batchId, binId, excludeItemId = null) {
  return all(db, `SELECT * FROM pending_action WHERE batchId=? AND state IN ('pending','uncertain')`, batchId)
    .find(row => row.itemId !== excludeItemId && parseJson(row.binIdsJson, []).includes(binId));
}

export function supportedWeight(db, legId, now, previous = null) {
  const facts = activeFactState(db, legId, now);
  const weights = facts.current.filter(row => row.field === 'weightG' && row.verification === 'verified')
    .map(row => factValueParser('weightG', row.value));
  const bounds = [...weights, previous].filter(Number.isSafeInteger);
  return bounds.length ? Math.max(...bounds) : null;
}

export function placementWeight(db, placement, now) {
  const reserved = one(db, 'SELECT maxWeightG FROM reservation WHERE decisionId=?', placement.decisionId);
  const confirmed = supportedWeight(db, placement.legId, now, reserved?.maxWeightG);
  const active = latestLeg(db, placement.streamId, placement.itemId);
  return active && active.legId !== placement.legId
    ? supportedWeight(db, active.legId, now, confirmed) : confirmed;
}

export function capacityUsage(db, batchId, binId, now, excludeItemId = null) {
  const weights = new Map();
  let unknown = false;
  function include(itemId, weight) {
    if (itemId === excludeItemId) return;
    if (!Number.isSafeInteger(weight)) unknown = true;
    else weights.set(itemId, Math.max(weights.get(itemId) ?? 0, weight));
  }
  for (const row of all(db, 'SELECT * FROM placement WHERE batchId=? AND binId=? AND active=1', batchId, binId)) {
    include(row.itemId, placementWeight(db, row, now));
  }
  const reservations = all(db, `SELECT r.*,d.legId FROM reservation r JOIN decision d USING(decisionId)
    WHERE r.batchId=? AND r.disposition='live' AND (r.expiresAt IS NULL OR r.expiresAt>?)`, batchId, now);
  for (const row of reservations) {
    if (parseJson(row.binIdsJson, []).includes(binId)) include(row.itemId, supportedWeight(db, row.legId, now, row.maxWeightG));
  }
  return { usedG: [...weights.values()].reduce((sum, weight) => sum + weight, 0), unknown, itemIds: [...weights.keys()].sort() };
}

export function currentPlan(db, streamId, now) {
  return one(db, `SELECT * FROM plan WHERE streamId=? AND active=1
    AND (effectiveFrom IS NULL OR effectiveFrom<=?) AND (effectiveTo IS NULL OR effectiveTo>?)
    ORDER BY effectiveFrom DESC, planId DESC LIMIT 1`, streamId, now, now);
}

export function legEligibility(leg, values, now) {
  if (values.active !== true) return values.active === false ? 'inactive' : 'unknown';
  if (leg.type !== 'accepted') return ['redirected', 'returned'].includes(leg.type) ? 'due' : 'unknown';
  const expiry = Date.parse(values.expiryAt);
  return !Number.isFinite(expiry) ? 'unknown' : expiry <= now ? 'due' : 'storage';
}

export function evaluateLeg(db, { stream, batch, leg, now, purpose = 'dispatch', targetBinId = null, excludeItemId = null, commitmentBin = null }) {
  const item = one(db, 'SELECT * FROM item WHERE itemId=?', leg.itemId);
  const plan = currentPlan(db, stream.streamId, now);
  const factState = activeFactState(db, leg.legId, now);
  const values = { ...factState.values };
  const currentIncoming = factState.current.filter(row => row.field === 'destinationIndex' && row.source === 'incoming');
  const stale = factState.rows.some(row => row.field === 'destinationIndex' && row.source === 'incoming'
    && row.verification === 'verified' && row.receivedAt <= now && row.effectiveTo !== null && row.effectiveTo <= now);
  const incomingMissing = leg.type !== 'accepted' && !currentIncoming.some(row => row.verification === 'verified')
    && (!currentIncoming.some(row => row.verification === 'absent') || stale)
    && !factState.current.some(row => row.field === 'destinationIndex' && row.source === 'supervisor' && row.verification === 'verified');
  if (incomingMissing) values.destinationIndex = null;
  const factIds = [...new Set(Object.values(factState.provenance).flat())].sort();
  const rows = plan ? projectedRows(db, plan.planId, values).map(row => ({
    ...row, countries: parseJson(row.countriesJson, []), ranges: parseJson(row.rangesJson, []),
  })) : [];
  const route = matchPlanRows(rows, values, { projectMissingIndex: true });
  const eligibility = legEligibility(leg, values, now);
  const weight = supportedWeight(db, leg.legId, now);
  const dimensions = values.dimensionsMm;
  const base = { factState, factIds, item, plan, eligibility, pairs: route.pairs, weightG: weight };
  const reason = !plan ? 'NO_CURRENT_PLAN'
    : Object.keys(factState.conflicts).length ? 'CONFLICT'
    : values.active !== true ? 'LEG_UNVERIFIED'
    : eligibility === 'unknown' ? 'EXPIRY_UNKNOWN'
    : route.missing.includes('destinationIndex') ? stale ? 'SOURCE_STALE' : 'INDEX_MISSING'
    : !route.pairs.length ? 'NO_MATCH'
    : route.blankCountryBlocks || route.countryUnproven ? 'CONFLICT'
    : route.pairs.length > 1 ? 'AMBIGUOUS_PAIR' : null;
  const held = code => ({ ...base, outcome: 'held', reason: code, bins: [] });
  if ((eligibility === 'storage' || eligibility === 'inactive') && purpose !== 'stage') {
    return { ...base, outcome: 'storage', reason: null, bins: [] };
  }
  const enrolled = one(db, 'SELECT status FROM due WHERE batchId=? AND legId=?', batch.batchId, leg.legId);
  const eligible = eligibility === 'due' && enrolled?.status === 'due' && values.identifier === item.identifier;
  const canDispatch = eligible && !reason;
  const canStage = purpose === 'stage' || (purpose === 'dispatch' && reason === 'AMBIGUOUS_PAIR');
  if (!canDispatch && !canStage) return held(reason ?? 'LEG_UNVERIFIED');
  if (!Number.isSafeInteger(weight) || !dimensions || values.identifier !== item.identifier) return held('NO_FIT');

  const bins = commitmentBin ? [commitmentBin] : all(db,
    "SELECT * FROM bin WHERE batchId=? AND state='open' ORDER BY floorOrder,binId", batch.batchId);
  const stage = canStage && (purpose === 'stage' || !canDispatch);
  const commonDirections = route.pairs.length > 0 && route.pairs.every(pair => norm(pair.containerDir) === norm(route.pairs[0].containerDir));
  const physical = bins.filter(bin => (!targetBinId || bin.binId === targetBinId)
    && fitsWithRotation(dimensions, parseDims(bin.dimensionsMm))
    && (stage ? bin.purpose === 'shelf' || (eligible && !route.missing.length && commonDirections && norm(bin.containerDir) === norm(route.pairs[0].containerDir))
      : bin.purpose === 'dispatch' && binMatchesPair(bin, route.pairs[0])));
  let blocked = false;
  const candidates = physical.filter(bin => {
    if (commitmentBin) return true;
    const usage = capacityUsage(db, batch.batchId, bin.binId, now, excludeItemId);
    if (usage.unknown || usage.usedG + weight > bin.capacityG) return false;
    if (pendingForBin(db, batch.batchId, bin.binId, excludeItemId)) { blocked = true; return false; }
    return true;
  });
  if (!candidates.length) return held(blocked ? 'PENDING_PHYSICAL_ACTION' : physical.length ? 'NO_CAPACITY' : 'NO_FIT');
  return { ...base, outcome: stage ? 'stage_offer' : 'certified', reason: stage ? reason : null, bins: candidates, chosenBin: candidates[0] };
}

export function latestLeg(db, streamId, itemId) {
  return one(db, `SELECT l.* FROM leg l WHERE l.streamId=? AND l.itemId=? AND NOT EXISTS (
    SELECT 1 FROM due d WHERE d.legId=l.legId AND d.status='successor'
  ) ORDER BY l.createdAt DESC,l.rowid DESC LIMIT 1`, streamId, itemId);
}

export function openHold(db, batchId, subjectKind, subjectId, code) {
  return one(db, `SELECT * FROM hold WHERE batchId=? AND subjectKind=? AND subjectId=? AND code=? AND status='open'`, batchId, subjectKind, subjectId, code);
}

export function publicFactChips(db, legId, now) {
  const state = activeFactState(db, legId, now);
  const chips = [];
  for (const row of state.rows) {
    if (!['identifier', 'office', 'kind', 'category', 'method', 'class', 'grade', 'country', 'destinationIndex', 'active', 'expiryAt', 'weightG', 'dimensionsMm'].includes(row.field)) continue;
    chips.push({
      factId: row.factId, legId: row.legId,
      field: row.field,
      value: row.value,
      source: row.source,
      verification: row.verification,
      revision: row.revision,
      fixture: row.fixture === 1,
      label: row.fixture === 1 ? 'Вымышленное поле' : 'Данные организатора',
    });
  }
  return chips;
}

export function itemStatus(db, batchId, itemId) {
  const placement = one(db, `SELECT p.*,b.token FROM placement p JOIN bin b ON b.binId=p.binId WHERE p.batchId=? AND p.itemId=? AND p.active=1`, batchId, itemId);
  if (placement) return placement.mode === 'staged' ? `На полке · не для отгрузки` : `Уже в ${placement.token}`;
  const hold = one(db, `SELECT code FROM hold WHERE batchId=? AND subjectId IN (SELECT legId FROM leg WHERE itemId=?) AND status='open' ORDER BY createdAt DESC LIMIT 1`, batchId, itemId);
  if (hold) return 'Удержано';
  return 'Не размещено';
}
