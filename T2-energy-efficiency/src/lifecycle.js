import { activeGrants, hasCapability, scopeMatches } from './auth.js';
import { parseJson } from './db.js';
import { replacementOpening, replacementWitness } from './meter-history.js';
import { cmpDecimal, conflictError, nowIso, parseDecimal, requireIsoDate, requireIsoInstant,
  requireNonEmptyString, validationError } from './util.js';

export function civilDate(instant, timeZone = 'UTC') {
  const parts = new Intl.DateTimeFormat('en', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(instant));
  return ['year', 'month', 'day'].map((type) => parts.find((part) => part.type === type).value).join('-');
}

export function meterRetirement(db, meterId, revision = Number.MAX_SAFE_INTEGER) {
  const row = db.prepare('SELECT * FROM meter_retirements WHERE meter_id=? AND seq<=?').get(meterId, revision);
  return row ? {
    effectiveAt: row.effective_at, effectiveDate: row.effective_date, segmentId: row.segment_id,
    finalReadingId: row.final_reading_id, finalObservedAt: row.final_observed_at, finalValue: row.final_value,
    closingEvidenceId: row.evidence_id, actorId: row.actor_id, reason: row.reason, version: row.version, eventId: row.event_id,
  } : null;
}

export function retirementBlocksReading(db, meter, observedAt) {
  const retirement = meterRetirement(db, meter.id);
  return retirement ? observedAt >= (retirement.finalObservedAt ?? retirement.effectiveAt) : meter.state === 'retired';
}

export function meterSegmentHistory(db, meter, revision) {
  const retirement = meterRetirement(db, meter.id, revision);
  const rows = db.prepare(`SELECT s.*, opened.seq, opened.previous_id,
    CASE WHEN closed.seq>? THEN NULL ELSE s.to_instant END AS segment_end,
    CASE WHEN closed.seq<=? THEN successor.closing_evidence_id END AS replacement_evidence_id
    FROM meter_segments s LEFT JOIN meter_segment_changes opened ON opened.segment_id=s.id
    LEFT JOIN meter_segment_changes closed ON closed.previous_id=s.id
    LEFT JOIN meter_segments successor ON successor.id=closed.segment_id
    WHERE s.meter_id=? AND COALESCE(opened.seq,1)<=? ORDER BY s.from_instant,s.id`)
    .all(revision, revision, meter.id, revision);
  const items = rows.map((row) => {
    const retiredHere = retirement?.segmentId === row.id;
    return { id: row.id, version: row.version, effectiveFrom: row.from_instant,
      effectiveTo: retiredHere ? retirement.effectiveAt : row.segment_end, factor: row.factor, rolloverModulus: row.rollover_modulus,
      predecessorId: row.previous_id, openingEvidenceId: row.opening_evidence_id,
      closingEvidenceId: retiredHere ? retirement.closingEvidenceId : row.replacement_evidence_id,
      recordedRevision: row.seq ?? 1 };
  });
  return { items, nextCursor: null, total: items.length, revision, retirement };
}

function closeMeterRegister(db, user, meter, segment, body, effectiveAt, insertFinal) {
  const proofId = requireNonEmptyString(body.closingEvidenceId, 'closingEvidenceId');
  const evidence = db.prepare(`SELECT claims_json FROM evidence WHERE id=? AND parent_kind='meter'
    AND parent_id=? AND kind='meter_closing'`).get(proofId, meter.id);
  if (!evidence) throw validationError('closingEvidenceId', 'matching signed meter endpoint required');
  const [claim] = parseJson(evidence?.claims_json, []);
  const observedAt = requireIsoInstant(claim?.observedAt, 'closingEvidenceId');
  const witness = replacementWitness(db, meter, proofId, 'meter_closing', observedAt, { reviewed: false });
  if (observedAt < segment.from_instant || observedAt > effectiveAt || db.prepare(`SELECT 1 FROM readings
    WHERE meter_id=? AND observed_at>? LIMIT 1`).get(meter.id, observedAt)) {
    throw validationError('closingEvidenceId', 'final observation must be in the retiring segment after previous observations');
  }
  if (db.prepare('SELECT 1 FROM meter_segments WHERE closing_evidence_id=? OR opening_evidence_id=?').get(proofId, proofId)) {
    throw conflictError('closingEvidenceId', 'meter witness is already used');
  }
  const opening = segment.opening_evidence_id
    ? replacementWitness(db, meter, segment.opening_evidence_id, 'meter_opening', segment.from_instant).value : null;
  if (opening !== null && cmpDecimal(parseDecimal(witness.value), parseDecimal(opening)) < 0 &&
      !db.prepare("SELECT 1 FROM readings WHERE meter_id=? AND status='accepted' AND observed_at>=? AND observed_at<?")
        .get(meter.id, segment.from_instant, observedAt)) {
    throw validationError('closingEvidenceId', 'final observation is below the witnessed opening value');
  }
  db.prepare('UPDATE evidence SET reviewed_by=COALESCE(reviewed_by,?), reviewed_at=COALESCE(reviewed_at,?) WHERE id=?')
    .run(user.id, effectiveAt, proofId);
  const result = insertFinal({ register: meter.register, observedAt, value: witness.value, unit: meter.unit,
    source: 'manual', evidenceIds: [proofId] });
  if (result.reading.status !== 'accepted') throw validationError('closingEvidenceId', 'final observation could not be admitted');
  return { readingId: result.reading.id, observedAt, value: witness.value, proofId };
}

export function retireMeter(db, ctx, user, meter, scope, body, insertFinal) {
  if (meter.state !== 'active' || meterRetirement(db, meter.id)) throw conflictError('state', 'meter already retired');
  const reason = requireNonEmptyString(typeof body.reason === 'string' ? body.reason.trim() : body.reason, 'reason');
  const effectiveAt = nowIso();
  const facilityVersions = db.prepare(`SELECT time_zone,effective_from,effective_to FROM facility_versions
    WHERE facility_id=? AND state='published' ORDER BY effective_from DESC,version DESC`).all(meter.facility_id);
  const zone = facilityVersions.find((row) => {
    const date = civilDate(effectiveAt, row.time_zone);
    return row.effective_from <= date && (!row.effective_to || date < row.effective_to);
  })?.time_zone ?? facilityVersions[0]?.time_zone;
  const effectiveDate = civilDate(effectiveAt, zone);
  if (db.prepare('SELECT 1 FROM meter_segments WHERE meter_id=? AND from_instant>=?').get(meter.id, effectiveAt) ||
      db.prepare('SELECT 1 FROM readings WHERE meter_id=? AND observed_at>=?').get(meter.id, effectiveAt)) {
    throw conflictError('state', 'meter already has data at or after the server retirement boundary');
  }
  const segment = db.prepare(`SELECT * FROM meter_segments WHERE meter_id=? AND state='active' AND from_instant<?
    AND (to_instant IS NULL OR to_instant>?)`).get(meter.id, effectiveAt, effectiveAt);
  if (!segment && body.closingEvidenceId) throw validationError('closingEvidenceId', 'there is no current segment to close');
  if (!segment && db.prepare(`SELECT 1 FROM readings r WHERE r.meter_id=? AND NOT EXISTS (
    SELECT 1 FROM meter_segments s WHERE s.meter_id=r.meter_id AND s.state='active'
      AND s.from_instant<=r.observed_at AND s.to_instant>=r.observed_at) LIMIT 1`).get(meter.id)) {
    throw conflictError('state', 'unsegmented readings must be covered before retirement');
  }
  const final = segment ? closeMeterRegister(db, user, meter, segment, body, effectiveAt, insertFinal) : null;
  const version = meter.version + 1;
  const result = { state: 'retired', effectiveAt, effectiveDate, segmentId: segment?.id ?? null,
    finalReadingId: final?.readingId ?? null, finalObservedAt: final?.observedAt ?? null, finalValue: final?.value ?? null,
    closingEvidenceId: final?.proofId ?? null, reason };
  const eventId = ctx.emit({ type: 'entity.updated', entityId: meter.id, entityVersion: version, actorId: user.id,
    grant: 'meter.manage', scope, payload: { action: 'retire', from: 'active', ...result } });
  db.prepare(`INSERT INTO meter_retirements (meter_id,segment_id,effective_at,effective_date,final_reading_id,final_observed_at,
    final_value,evidence_id,actor_id,reason,version,event_id,seq) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(meter.id, result.segmentId, effectiveAt, effectiveDate, result.finalReadingId, result.finalObservedAt,
      result.finalValue, result.closingEvidenceId, user.id, reason, version, eventId, ctx.seq);
  db.prepare("UPDATE meters SET state='retired',version=? WHERE id=?").run(version, meter.id);
  return { entityId: meter.id, version, result };
}

export function checkRetiredReading(db, meter, observedAt, value) {
  if (retirementBlocksReading(db, meter, observedAt)) throw conflictError('observedAt', 'meter has reached its retirement boundary');
  const retirement = meter.state === 'retired' && meterRetirement(db, meter.id);
  if (!retirement?.finalValue) return;
  const segment = db.prepare('SELECT from_instant FROM meter_segments WHERE id=?').get(retirement.segmentId);
  if (observedAt >= segment.from_instant && !replacementOpening(db, meter, observedAt, retirement.finalObservedAt) &&
      cmpDecimal(parseDecimal(value), parseDecimal(retirement.finalValue)) > 0) {
    throw validationError('value', 'observation exceeds the admitted retirement endpoint');
  }
}

export function configHistory(db, revision) {
  return db.prepare(`SELECT v.*, c.effective_to AS closed_to, c.successor_id, c.event_id AS closure_event_id
    FROM config_versions v LEFT JOIN config_closures c ON c.predecessor_id=v.id AND c.seq<=?
    WHERE v.seq<=? ORDER BY v.kind,v.key,v.version`).all(revision, revision)
    .map(({ closed_to, ...row }) => ({ ...row, effective_to: closed_to ?? row.effective_to, definition: parseJson(row.definition_json, {}) }));
}

export function configPredecessor(db, draft, requestedId) {
  const menuId = parseJson(draft.definition_json, {}).menuId;
  const overlapping = db.prepare(`SELECT * FROM config_effective_versions WHERE kind=? AND key=? AND state='published'
    AND (? IS NULL OR effective_from<?) AND (effective_to IS NULL OR effective_to>?)`)
    .all(draft.kind, draft.key, draft.effective_to, draft.effective_to, draft.effective_from)
    .filter((row) => parseJson(row.definition_json, {}).menuId === menuId);
  const [candidate] = overlapping;
  if (!requestedId && overlapping.length === 0) return null;
  if (overlapping.length !== 1 || requestedId !== candidate.id || candidate.effective_to ||
      candidate.effective_from >= draft.effective_from || candidate.version >= draft.version) {
    throw conflictError('effectiveFrom', 'overlapping effective versions or invalid predecessor');
  }
  return candidate.id;
}

export function requireEffectiveType(db, id, kind, date) {
  const row = db.prepare(`SELECT * FROM config_effective_versions WHERE id=? AND (? IS NULL OR kind=?) AND state='published'
    AND effective_from<=? AND (effective_to IS NULL OR effective_to>?)`).get(id ?? '', kind, kind, date, date);
  if (!row) throw validationError('typeVersionId', 'published type effective on the applicable date required');
  return row;
}

export function accountTermsHistory(db, user, account, scope, kind, effectiveOn) {
  if (!['rights', 'tariff'].includes(kind)) throw validationError('kind', 'expected rights or tariff');
  if (effectiveOn !== undefined) requireIsoDate(effectiveOn, 'effectiveOn');
  const reviewer = hasCapability(db, user.id, 'terms.publish', scope);
  return db.prepare(`SELECT * FROM terms_versions WHERE account_id=? AND kind=?
    AND (? IS NULL OR (effective_from<=? AND (effective_to IS NULL OR effective_to>?)))
    ORDER BY effective_from,version`).all(account.id, kind, effectiveOn ?? null, effectiveOn ?? null, effectiveOn ?? null)
    .filter((row) => row.state === 'published' || (row.state === 'draft' && reviewer && row.actor_id !== user.id))
    .map((row) => ({ id: row.id, version: row.version, effectiveFrom: row.effective_from, effectiveTo: row.effective_to,
      state: row.state, terms: parseJson(row.terms_json, {}), evidenceIds: parseJson(row.evidence_json, []),
      reason: row.reason, actorId: row.actor_id, approverId: row.approver_id, recordedAt: row.created_at,
      recordedRevision: row.seq, eventIds: entityEventIds(db, row.id, ['entity.created', 'terms.published']) }));
}

function entityEventIds(db, id, types) {
  return db.prepare('SELECT id,type FROM events WHERE entity_id=? ORDER BY seq,ordinal').all(id)
    .filter((row) => types.includes(row.type)).map((row) => row.id);
}

const grantScopeKeys = new Set(['region', 'facilityId', 'facilities', 'accountId', 'accounts', 'payer', 'resource']);

function scopeValues(value) {
  return value == null ? [] : Array.isArray(value) ? value : [value];
}

function scopeIds(scope, singular, plural) {
  return [...new Set([...scopeValues(scope[singular]), ...scopeValues(scope[plural])])];
}

function grantScopeContexts(scope, { account, facility }, defaultRegion) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      Object.entries(scope).some(([key, value]) => !grantScopeKeys.has(key) ||
        scopeValues(value).some((entry) => typeof entry !== 'string' || !entry))) return [];
  const regions = scopeValues(scope.region);
  const accounts = scopeIds(scope, 'accountId', 'accounts');
  const facilities = scopeIds(scope, 'facilityId', 'facilities');
  const resources = scopeValues(scope.resource);
  const payers = scopeValues(scope.payer);

  // Account and facility IDs establish their own region, even when the grant specifies a region.
  const locations = accounts.length ? accounts.map((id) => account.get(id)) :
    facilities.length ? facilities.map((id) => facility.get(id)) :
      (regions.length ? regions : [defaultRegion]).map((region) => ({ region }));

  // Reject extra scope values that would disclose locations outside the resolved target.
  const supported = (key, values) => values.every((value) => locations.some((location) => location?.[key] === value));
  if (!supported('region', regions) || !supported('facilityId', facilities) ||
      (accounts.length && !supported('resource', resources))) return [];

  return locations.flatMap((location) => {
    if (!location?.region) return [null];
    return (location.resource ? [location.resource] : resources.length ? resources : [undefined]).flatMap((resource) =>
      (payers.length ? payers : [undefined]).map((payer) => {
        const context = { ...location, resource, payer };
        return scopeMatches(scope, context) ? context : null;
      }));
  });
}

export function grantManagement(db, user) {
  const locations = {
    account: db.prepare(`SELECT a.id AS accountId,a.facility_id AS facilityId,a.resource,f.region
      FROM accounts a JOIN facilities f ON f.id=a.facility_id WHERE a.id=?`),
    facility: db.prepare('SELECT id AS facilityId,region FROM facilities WHERE id=?'),
  };
  const managers = activeGrants(db, user.id).filter(({ capability, scope }) => capability === 'grant.manage' &&
    grantScopeContexts(scope, locations, user.region).some((context) => context?.region === user.region));
  if (!managers.length) return null;
  return (scope, recipientRegion) => {
    if (recipientRegion !== user.region) return false;
    const contexts = grantScopeContexts(scope, locations);
    return contexts.length > 0 && managers.some((manager) =>
      contexts.every((context) => context?.region === user.region && scopeMatches(manager.scope, context)));
  };
}

export function isCurrentGrant(row, now = nowIso()) {
  return row.revoked_at === null && row.valid_from <= now && (row.valid_to === null || row.valid_to > now);
}

export function currentRevocableGrants(db, region, canManage, filters) {
  const now = nowIso();
  const { actor, capability, accountId, payer } = filters;
  return db.prepare(`SELECT g.*,u.login,u.name,u.region FROM grants g JOIN users u ON u.id=g.user_id
    WHERE u.region=? AND (? IS NULL OR u.login=? OR u.id=?) AND (? IS NULL OR g.capability=?)
    AND g.revoked_at IS NULL AND g.valid_from<=? AND (g.valid_to IS NULL OR g.valid_to>?)
    ORDER BY u.login,g.id`).all(region, actor, actor, actor, capability, capability, now, now)
    .flatMap((row) => {
      const scope = parseJson(row.scope_json);
      if (!canManage(scope, row.region)) return [];
      if (accountId && !scopeIds(scope, 'accountId', 'accounts').includes(accountId)) return [];
      if (payer && !scopeValues(scope.payer).includes(payer)) return [];
      return [{ id: row.id, version: 1, userId: row.user_id, login: row.login, name: row.name, capability: row.capability,
        region: row.region, scope, validFrom: row.valid_from, validTo: row.valid_to, createdBy: row.created_by,
        eventIds: entityEventIds(db, row.id, ['grant.changed']) }];
    });
}

export function facilityApplicability(db, facility, effectiveOn) {
  const facts = db.prepare(`SELECT * FROM network_facts WHERE facility_id=? AND period_from<=? AND period_to>?`)
    .all(facility.id, effectiveOn, effectiveOn);
  const resources = db.prepare(`SELECT key FROM config_effective_versions WHERE kind='resource' AND state='published'
    AND effective_from<=? AND (effective_to IS NULL OR effective_to>?) ORDER BY key`).all(effectiveOn, effectiveOn);
  const zone = db.prepare(`SELECT time_zone FROM facility_versions WHERE facility_id=? AND state='published'
    AND effective_from<=? AND (effective_to IS NULL OR effective_to>?) ORDER BY version DESC LIMIT 1`)
    .get(facility.id, effectiveOn, effectiveOn)?.time_zone ?? 'UTC';
  const installed = new Set(db.prepare(`SELECT m.resource,m.created_at,MIN(s.from_instant) AS first_segment
    FROM meters m LEFT JOIN meter_segments s ON s.meter_id=m.id LEFT JOIN meter_retirements r ON r.meter_id=m.id
    WHERE m.facility_id=? AND (m.state='active' OR r.effective_date>=?) GROUP BY m.id`)
    .all(facility.id, effectiveOn).filter((row) => civilDate(row.first_segment ?? row.created_at, zone) <= effectiveOn).map((row) => row.resource));
  return Object.fromEntries(resources.map(({ key }) => {
    const fact = facts.find((row) => row.resource === key);
    const confirmedNA = fact?.applicable === 0 && parseJson(fact.exclusion_reasons_json, []).includes(key + '_not_applicable');
    const state = confirmedNA ? 'not_applicable' : fact?.applicable === 1 || installed.has(key) ? 'applicable' : 'unknown';
    const fromFact = confirmedNA || fact?.applicable === 1;
    return [key, { state, source: fromFact ? 'network_fact' : installed.has(key) ? 'meter_registry' : null,
      effectiveFrom: fromFact ? fact.period_from : null, effectiveTo: fromFact ? fact.period_to : null }];
  }));
}
