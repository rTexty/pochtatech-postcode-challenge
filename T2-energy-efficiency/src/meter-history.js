import { parseJson } from './db.js';
import { cmpDecimal, parseDecimal, requireIsoInstant, validationError } from './util.js';

export function meterEndpointClaim(meter, claim, kind, instant) {
  if (claim?.kind !== kind || claim.meterId !== meter.id || claim.register !== meter.register ||
      claim.unit !== meter.unit || requireIsoInstant(claim.observedAt, 'claims.observedAt') !== instant ||
      parseDecimal(claim.value, 'claims.value').num < 0n) {
    throw validationError('claims', 'meter endpoint must match meter, register, unit and boundary instant');
  }
  return claim.value;
}

export function replacementWitness(db, meter, id, kind, instant, { reviewed = true } = {}) {
  const evidence = db.prepare('SELECT * FROM evidence WHERE id=?').get(id ?? '');
  const claims = parseJson(evidence?.claims_json, []);
  if (evidence?.parent_kind !== 'meter' || evidence.parent_id !== meter.id || evidence.kind !== kind ||
      !evidence.signer || !evidence.document_ref || (reviewed && !evidence.reviewed_by) || claims.length !== 1) {
    throw validationError('evidenceIds', 'matching signed meter endpoint required');
  }
  return { value: meterEndpointClaim(meter, claims[0], kind, instant), id: evidence.id };
}

export function replacementOpening(db, meter, priorAt, observedAt) {
  const segment = db.prepare(`SELECT opening_evidence_id, from_instant FROM meter_segments
    WHERE meter_id=? AND state='active' AND from_instant>? AND from_instant<=?
    AND (to_instant IS NULL OR to_instant>?) ORDER BY from_instant DESC LIMIT 1`)
    .get(meter.id, priorAt, observedAt, observedAt);
  if (!segment?.opening_evidence_id) return null;
  return replacementWitness(db, meter, segment.opening_evidence_id, 'meter_opening', segment.from_instant).value;
}

export function checkReplacementNeighbors(db, meter, instant, closingValue, openingValue) {
  const before = db.prepare(`SELECT value FROM readings WHERE meter_id=? AND status='accepted' AND observed_at<?
    ORDER BY observed_at DESC LIMIT 1`).get(meter.id, instant);
  const after = db.prepare(`SELECT value, observed_at FROM readings WHERE meter_id=? AND status='accepted' AND observed_at>=?
    ORDER BY observed_at LIMIT 1`).get(meter.id, instant);
  if ((before && cmpDecimal(parseDecimal(closingValue), parseDecimal(before.value)) < 0) ||
      (after && (cmpDecimal(parseDecimal(after.value), parseDecimal(openingValue)) < 0 ||
        (after.observed_at === instant && cmpDecimal(parseDecimal(after.value), parseDecimal(openingValue)) !== 0)))) {
    throw validationError('evidenceIds', 'witness values conflict with adjacent admitted observations');
  }
}

export function admittedReadingsAt(db, meterId, revision) {
  return db.prepare(`SELECT * FROM (
    SELECT readings.*, ROW_NUMBER() OVER (PARTITION BY register, observed_at ORDER BY seq DESC, version DESC, id) AS rank
    FROM readings WHERE meter_id=? AND seq<=?
  ) WHERE rank=1 ORDER BY observed_at`).all(meterId, revision).map((row) => ({
    ...row, status: row.status === 'corrected' ? (row.hold_code ? 'held' : 'accepted') : row.status,
  }));
}

export function meterRolloverClaim(meter, claim) {
  const from = requireIsoInstant(claim?.from, 'claims.from');
  const to = requireIsoInstant(claim?.to, 'claims.to');
  if (claim.kind !== 'meter_rollover' || claim.meterId !== meter.id || claim.register !== meter.register ||
      claim.unit !== meter.unit || claim.wrapCount !== 1 || from >= to ||
      parseDecimal(claim.fromValue, 'claims.fromValue').num < 0n || parseDecimal(claim.toValue, 'claims.toValue').num < 0n ||
      cmpDecimal(parseDecimal(claim.toValue), parseDecimal(claim.fromValue)) >= 0) {
    throw validationError('claims', 'one witnessed wrap with matching meter endpoints required');
  }
  return { ...claim, from, to };
}

export function findRolloverWitness(db, meter, ids, from, to, { reviewed = true } = {}) {
  for (const id of ids) {
    const row = db.prepare(`SELECT * FROM evidence WHERE id=? AND parent_kind='meter'
      AND parent_id=? AND kind='meter_rollover'`).get(id, meter.id);
    if (!row?.signer || !row.document_ref || (reviewed && !row.reviewed_by)) continue;
    const [claim] = parseJson(row.claims_json, []);
    const wrap = meterRolloverClaim(meter, claim);
    if (wrap.from === from.observed_at && wrap.to === to.observed_at &&
        cmpDecimal(parseDecimal(wrap.fromValue), parseDecimal(from.value)) === 0 &&
        cmpDecimal(parseDecimal(wrap.toValue), parseDecimal(to.value)) === 0) return row;
  }
  return null;
}
