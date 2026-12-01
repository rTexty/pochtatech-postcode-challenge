import { hasCapability, requireCapability } from './auth.js';
import { parseJson } from './db.js';
import { pairedVerification } from './domain.js';
import { conflictError, forbiddenError, notFoundError, nowIso, requireBoolean, requireIsoDate,
  requireKeys, requireNonEmptyString, validationError } from './util.js';

export const measurementKinds = new Set(['measurement_plan', 'measurement_observations', 'measurement_service']);
const approvedStates = ['awaiting_verification', 'verification_insufficient'];
const risks = ['weather', 'hours', 'occupancy', 'offset', 'meterChange', 'controlIntervention', 'serialDependence'];
const numeric = (value, field, min = 0, max = 1e12) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (value > 0 && value < 0.000001)) {
    throw validationError(field, 'measurement value outside allowed range');
  }
  return value;
};
const label = (value, field) => requireNonEmptyString(typeof value === 'string' ? value.trim() : null, field, 240);
const identity = (value) => value.normalize('NFKC').trim().toLowerCase();
const firstDay = (month) => month + '-01';
const instant = (date) => date + 'T00:00:00.000Z';
const monthNumber = (month) => {
  if (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month)) throw validationError('month', 'expected YYYY-MM');
  requireIsoDate(firstDay(month), 'month');
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1;
};
const nextMonth = (month) => {
  const n = monthNumber(month) + 1;
  return `${String(Math.floor(n / 12)).padStart(4, '0')}-${String(n % 12 + 1).padStart(2, '0')}`;
};
const within = (month, from, to) => month >= from && month < to;
const meterScope = (m) => ({ region: m.region, facilityId: m.facility_id, accountId: m.account_id, resource: m.resource });
const evidenceKey = (row) => JSON.stringify([identity(row.signer), identity(row.document_ref)]);
const clockSource = () => process.env.BALANCE_MEASUREMENT_DEMO === '1' ? 'demo' : 'server';
export const measurementNow = (ctx) => clockSource() === 'demo' ? ctx.at : nowIso();

function checkClock(protocol) {
  if (protocol.clockSource !== clockSource()) throw conflictError('clock', 'measurement clock mode changed');
}

export function measurementContext(db, workId) {
  const context = db.prepare(`SELECT w.*, c.resource, c.account_id, f.region
    FROM work w JOIN cases c ON c.id=w.case_id AND c.facility_id=w.facility_id
    JOIN config_versions cv ON cv.id=w.type_version_id AND cv.kind='work' AND cv.key='repair'
    JOIN facilities f ON f.id=w.facility_id WHERE w.id=?`).get(workId);
  if (!context) throw notFoundError('case-linked repair required');
  return context;
}

export function measurementRecord(db, workId) {
  const record = db.prepare('SELECT * FROM verification_protocols WHERE work_id=?').get(workId);
  return record && { ...record, protocol: parseJson(record.protocol_json, null), samples: parseJson(record.observations_json, []) };
}

function meterScopes(db, work, plan) {
  const getMeter = db.prepare(`SELECT m.*, f.region FROM meters m JOIN facilities f ON f.id=m.facility_id WHERE m.id=?`);
  const meters = [plan.treatedMeterId, plan.controlMeterId].map((id) => getMeter.get(label(id, 'meterId')));
  if (meters.some((meter) => !meter)) throw notFoundError('unknown measurement meter');
  const [treated, control] = meters;
  if (treated.facility_id !== work.facility_id || treated.account_id !== work.account_id ||
      control.facility_id === work.facility_id || control.region !== work.region || control.account_id === work.account_id ||
      !control.account_id || treated.register !== control.register ||
      meters.some((m) => m.resource !== work.resource || m.unit !== plan.unit || m.boundary !== 'own' || m.state !== 'active')) {
    throw validationError('meters', 'case meter and independent matched control require compatible native units and scope');
  }
  return meters;
}

export function authorizeMeasurement(db, user, work, plan, capability, frozen = false) {
  const scopes = plan ? (frozen ? plan.meterScopes : meterScopes(db, work, plan).map(meterScope)) :
    [{ region: work.region, facilityId: work.facility_id, accountId: work.account_id, resource: work.resource }];
  for (const scope of scopes) {
    requireCapability(db, user, capability, scope);
    if (capability !== 'evidence.write') requireCapability(db, user, 'evidence.read', scope);
  }
}

const planFields = ['treatedMeterId', 'controlMeterId', 'unit', 'preFrom', 'preTo', 'postFrom', 'postTo',
  'admitBy', 'materialityPercent', 'serviceMinimum', 'serviceMetric', 'exposureMetric', 'matchRationale'];
const sampleValues = ['month', 'treated', 'control'];
const observationFields = [...sampleValues, 'treatedSourceRef', 'controlSourceRef'];
const serviceFields = [...sampleValues, 'sourceRef', 'treatedExposure', 'controlExposure', 'risks'];

function validatePlan(db, work, claim) {
  for (const key of ['unit', 'serviceMetric', 'exposureMetric', 'matchRationale']) label(claim[key], key);
  const [preFrom, preTo, postFrom, postTo] = ['preFrom', 'preTo', 'postFrom', 'postTo'].map((key) => monthNumber(claim[key]));
  if (preTo - preFrom !== 12 || postTo - postFrom !== 12 || postFrom < preTo || (postFrom - preFrom) % 12 !== 0) {
    throw validationError('periods', 'two disjoint 12-month windows with the same calendar months required');
  }
  requireIsoDate(claim.admitBy, 'admitBy');
  const grace = (Date.parse(claim.admitBy) - Date.parse(firstDay(claim.postTo))) / 86400000;
  if (grace < 0 || grace > 45) throw validationError('admitBy', 'deadline must be within 45 days of the end of the post window');
  numeric(claim.materialityPercent, 'materialityPercent', 0.001, 100);
  numeric(claim.serviceMinimum, 'serviceMinimum', 0.000001);
  meterScopes(db, work, claim);
}

function validateRows(body, claim, protocol) {
  if (!['pre', 'post'].includes(claim.phase) || !Array.isArray(claim.rows) || !claim.rows.length || claim.rows.length > 12) {
    throw validationError('rows', 'pre or post phase and one to twelve monthly rows required');
  }
  const service = body.kind === 'measurement_service';
  const fields = service ? serviceFields : observationFields;
  const from = protocol[claim.phase + 'From'];
  const to = protocol[claim.phase + 'To'];
  const months = new Set();
  const refs = new Set();
  for (const row of claim.rows) {
    requireKeys(row, fields);
    monthNumber(row.month);
    if (!within(row.month, from, to) || firstDay(nextMonth(row.month)) > body.date || months.has(row.month)) {
      throw validationError('rows', 'distinct closed months within the frozen window required');
    }
    months.add(row.month);
    for (const value of service ? [row.sourceRef] : [row.treatedSourceRef, row.controlSourceRef]) {
      const ref = identity(label(value, 'sourceRef'));
      if (refs.has(ref)) throw validationError('rows', 'distinct source references required');
      refs.add(ref);
    }
    numeric(row.treated, 'treated');
    numeric(row.control, 'control', service ? 0 : 0.000001);
    if (service) validateService(row, protocol);
  }
}

function validateService(row, protocol) {
  numeric(row.treated, 'treated service', protocol.serviceMinimum);
  numeric(row.control, 'control service', protocol.serviceMinimum);
  numeric(row.treatedExposure, 'treatedExposure', 0.000001);
  numeric(row.controlExposure, 'controlExposure', 0.000001);
  if (row.treatedExposure !== row.controlExposure) throw validationError('exposure', 'treated and control exposure must match');
  requireKeys(row.risks, risks);
  for (const risk of risks) {
    if (requireBoolean(row.risks[risk], risk)) throw validationError('risks', 'known confound or suspected dependence: ' + risk);
  }
}

export function validateMeasurementInstrument(db, body, work, at) {
  if (body.parentKind !== 'work' || body.parentId !== work.id || body.mime !== 'application/pdf' || !Array.isArray(body.claims) || body.claims.length !== 1) {
    throw validationError('claims', 'one PDF instrument claim must be bound to this work');
  }
  label(body.signer, 'signer');
  label(body.documentRef, 'documentRef');
  requireIsoDate(body.date, 'date');
  if (body.date > at.slice(0, 10)) throw validationError('date', 'future measurement instrument');
  const [claim] = body.claims;
  const isPlan = body.kind === 'measurement_plan';
  requireKeys(claim, ['kind', 'workId', 'caseId', ...(isPlan ? planFields : ['protocolId', 'phase', 'unit', 'rows'])]);
  if (claim.kind !== body.kind || claim.workId !== work.id || claim.caseId !== work.case_id) {
    throw validationError('claims', 'instrument claim must match its work, case and kind');
  }
  if (isPlan) {
    validatePlan(db, work, claim);
    if (at >= instant(firstDay(claim.postFrom))) throw validationError('postFrom', 'protocol must be approved before the post window');
    return claim;
  }
  const record = measurementRecord(db, work.id);
  if (!record?.protocol?.live || claim.protocolId !== record.evidence_id || claim.unit !== record.protocol.unit) {
    throw validationError('protocolId', 'instrument must use the approved protocol and its native unit');
  }
  const plan = record.protocol;
  checkClock(plan);
  if ((claim.phase === 'pre' && at >= instant(firstDay(plan.postFrom))) || at.slice(0, 10) > plan.admitBy ||
      (claim.phase === 'post' && body.date < plan.approvedAt.slice(0, 10))) {
    throw validationError('date', 'measurement instrument missed the frozen admission window');
  }
  validateRows(body, claim, plan);
  return plan;
}

export function rejectDuplicateMeasurementUpload(db, body, digest) {
  const key = evidenceKey({ signer: body.signer, document_ref: body.documentRef });
  const prior = db.prepare(`SELECT 1 FROM evidence WHERE parent_kind='work' AND parent_id=?
    AND kind IN ('measurement_plan','measurement_observations','measurement_service') AND digest=?`).get(body.parentId, digest);
  if (prior || db.prepare('SELECT 1 FROM measurement_instruments WHERE digest=? OR document_key=?').get(digest, key)) {
    throw conflictError('evidence', 'instrument has already been uploaded or admitted');
  }
}

function getInstrument(db, work, id) {
  label(id, 'evidenceId');
  const row = db.prepare(`SELECT e.*, o.actor_id AS uploaded_by FROM evidence e
    JOIN operations o ON o.entity_id=e.id WHERE e.id=? AND e.parent_kind='work' AND e.parent_id=?`).get(id, work.id);
  if (!row || !measurementKinds.has(row.kind)) throw notFoundError('unknown or unbound measurement instrument');
  return { ...row, parentKind: row.parent_kind, parentId: row.parent_id, documentRef: row.document_ref, claims: parseJson(row.claims_json, []) };
}

function reviewInstrument(db, user, work, row, at) {
  if (row.uploaded_by === user.id) throw forbiddenError('independent instrument reviewer required');
  if (row.reviewed_by || db.prepare('SELECT 1 FROM measurement_instruments WHERE digest=? OR document_key=?').get(row.digest, evidenceKey(row))) {
    throw conflictError('evidenceIds', 'instrument has already been admitted');
  }
  db.prepare('INSERT INTO measurement_instruments(evidence_id,work_id,digest,document_key) VALUES(?,?,?,?)')
    .run(row.id, work.id, row.digest, evidenceKey(row));
  db.prepare('UPDATE evidence SET reviewed_by=?, reviewed_at=? WHERE id=?').run(user.id, at, row.id);
}

function meterChanged(db, meter, plan) {
  const segments = db.prepare(`SELECT from_instant, to_instant FROM meter_segments WHERE meter_id=? AND state='active'
    AND from_instant<? AND (to_instant IS NULL OR to_instant>?)`)
    .all(meter.id, instant(firstDay(plan.postTo)), instant(firstDay(plan.preFrom)));
  return segments.length > 1 || segments.some((row) => row.to_instant && row.to_instant < instant(firstDay(plan.postTo)));
}

function approvePlan(db, work, user, row, record, ctx) {
  if (record) throw conflictError('protocol', 'the approved protocol is frozen');
  if (row.kind !== 'measurement_plan') throw validationError('evidenceIds', 'a plan instrument is required');
  const at = measurementNow(ctx);
  const claim = validateMeasurementInstrument(db, row, work, at);
  authorizeMeasurement(db, user, work, claim, 'work.review');
  const dateColumn = clockSource() === 'demo' ? 'COALESCE(ev.at,w.at)' : 'w.at';
  const getWorkEvent = db.prepare(`SELECT ${dateColumn} AS at, w.actor_id FROM work_events w
    LEFT JOIN events ev ON ev.seq=w.seq AND ev.entity_id=w.work_id AND ev.type='work.transitioned'
    WHERE w.work_id=? AND w.action=? ORDER BY w.seq DESC LIMIT 1`);
  const completion = getWorkEvent.get(work.id, 'complete');
  const review = getWorkEvent.get(work.id, 'review');
  if (!completion || !review || completion.actor_id === review.actor_id ||
      completion.at < instant(firstDay(claim.preTo)) || completion.at > review.at || review.at > at) {
    throw validationError('periods', 'baseline must end before independently reviewed completion and post must follow approval');
  }
  if (completion.actor_id === user.id) throw forbiddenError('work executor cannot approve the measurement plan');
  const meters = meterScopes(db, work, claim);
  if (meters.some((meter) => meterChanged(db, meter, claim))) {
    throw validationError('meters', 'registered meter or segment change crosses the measurement windows');
  }
  reviewInstrument(db, user, work, row, at);
  const protocol = { ...claim, live: true, approvedAt: at, approvedAtServer: clockSource() === 'demo' ? nowIso() : at, clockSource: clockSource(), approvedBy: user.id, evidenceId: row.id,
    completedAt: completion.at, completionReviewedAt: review.at, meterScopes: meters.map(meterScope),
    meterVersions: meters.map((meter) => ({ id: meter.id, version: meter.version })) };
  db.prepare('INSERT INTO verification_protocols(work_id,evidence_id,protocol_json,observations_json) VALUES(?,?,?,?)')
    .run(work.id, row.id, JSON.stringify(protocol), '[]');
  return { protocol };
}

function admitSamples(db, work, user, rows, record, ctx) {
  if (!record?.protocol?.live) throw validationError('protocol', 'approved measurement protocol required');
  const observed = rows.find((r) => r.kind === 'measurement_observations');
  const service = rows.find((r) => r.kind === 'measurement_service');
  if (!observed || !service) throw validationError('evidenceIds', 'an observation and a service instrument are required');
  const at = measurementNow(ctx);
  for (const row of rows) validateMeasurementInstrument(db, row, work, at);
  const [measure] = observed.claims;
  const [checks] = service.claims;
  const byMonth = new Map(checks.rows.map((row) => [row.month, row]));
  if (measure.phase !== checks.phase || measure.rows.length !== byMonth.size || measure.rows.some((row) => !byMonth.has(row.month))) {
    throw validationError('rows', 'observation and service instruments must cover the same phase and months');
  }
  const phase = measure.phase;
  const priorMonths = new Set(record.samples.filter((sample) => sample.phase === phase).map((sample) => sample.month));
  const additions = measure.rows.map((row) => {
    if (priorMonths.has(row.month)) throw conflictError('rows', 'month has already been admitted');
    const check = byMonth.get(row.month);
    if (phase === 'post') {
      const pre = record.samples.find((sample) => sample.phase === 'pre' && sample.month.slice(5) === row.month.slice(5));
      if (!pre || pre.exposure !== check.treatedExposure || pre.treatedService > check.treated || pre.controlService > check.control) {
        throw validationError('rows', 'matching baseline, equal exposure and service parity required');
      }
    }
    const sources = [
      [observed, record.protocol.treatedMeterId, row.treatedSourceRef],
      [observed, record.protocol.controlMeterId, row.controlSourceRef],
      [service, work.facility_id, check.sourceRef],
    ];
    for (const [instrument, scopeId, sourceRef] of sources) {
      const key = JSON.stringify([instrument.kind, scopeId, identity(sourceRef)]);
      if (db.prepare('SELECT 1 FROM measurement_sources WHERE source_key=?').get(key)) {
        throw conflictError('sourceRef', 'measurement source has already been admitted');
      }
      db.prepare('INSERT INTO measurement_sources(source_key,evidence_id) VALUES(?,?)').run(key, instrument.id);
    }
    return { ...row, id: observed.id + ':' + row.month, phase, exposure: check.treatedExposure,
      treatedService: check.treated, controlService: check.control, serviceSourceRef: check.sourceRef,
      evidenceIds: [observed.id, service.id] };
  });
  for (const row of rows) reviewInstrument(db, user, work, row, at);
  const samples = [...record.samples, ...additions];
  db.prepare('UPDATE verification_protocols SET observations_json=? WHERE work_id=?').run(JSON.stringify(samples), work.id);
  return { phase, admitted: additions.length, total: samples.length };
}

export function changeMeasurement(db, user, workId, body, ctx) {
  const work = measurementContext(db, workId);
  if (work.version !== body.expectedVersion) throw conflictError('expectedVersion', 'stale work version');
  if (!approvedStates.includes(work.state)) throw conflictError('state', 'independent completion review required');
  const record = measurementRecord(db, workId);
  const count = body.action === 'approve' ? 1 : body.action === 'admit' ? 2 : 0;
  if (!count || !Array.isArray(body.evidenceIds) || body.evidenceIds.length !== count || new Set(body.evidenceIds).size !== count) {
    throw validationError('evidenceIds', 'approve requires one distinct instrument and admit requires two');
  }
  const rows = body.evidenceIds.map((id) => getInstrument(db, work, id));
  const result = body.action === 'approve' ? approvePlan(db, work, user, rows[0], record, ctx) :
    admitSamples(db, work, user, rows, record, ctx);
  const version = work.version + 1;
  db.prepare('UPDATE work SET version=? WHERE id=?').run(version, workId);
  ctx.emit({ type: `work.measurement.${body.action}`, entityId: workId, entityVersion: version, actorId: user.id, grant: 'work.review',
    scope: { facilityId: work.facility_id, region: work.region }, payload: { evidenceIds: body.evidenceIds } });
  return { entityId: workId, version, result };
}

export function verifyMeasurement(db, record, at) {
  const { protocol, samples } = record;
  checkClock(protocol);
  const pre = samples.filter((row) => row.phase === 'pre');
  const post = samples.filter((row) => row.phase === 'post').sort((a, b) => a.month.localeCompare(b.month));
  const baseline = pre.reduce((sum, row) => sum + row.treated, 0) / pre.length;
  const evidenceIds = [...new Set([record.evidence_id, ...samples.flatMap((row) => row.evidenceIds)])];
  const provenance = { evidenceId: record.evidence_id, evidenceIds, approvedAt: protocol.approvedAt, unit: protocol.unit,
    materialityPercent: protocol.materialityPercent, pairCount: post.length, checkedAt: at };
  const recordedChange = protocol.meterVersions.some(({ id, version }) => {
    const meter = db.prepare('SELECT id,version,state FROM meters WHERE id=?').get(id);
    return !meter || meter.state !== 'active' || meter.version !== version || meterChanged(db, meter, protocol);
  });
  if (recordedChange || at < instant(firstDay(protocol.postTo)) || pre.length !== 12 || post.length !== 12 || !(baseline > 0)) {
    const missing = [
      ...(recordedChange ? ['meter registration or segment changed after approval'] : []),
      ...(pre.length !== 12 || post.length !== 12 ? ['fewer than 12 independent matched pairs'] : []),
      ...(at < instant(firstDay(protocol.postTo)) ? ['post window is still open'] : []),
      ...(pre.length === 12 && !(baseline > 0) ? ['positive treated baseline required'] : []),
    ];
    return { ...pairedVerification([], protocol.materialityPercent), ...provenance, missing };
  }
  const pairs = post.map((row) => {
    const before = pre.find((candidate) => candidate.month.slice(5) === row.month.slice(5));
    return { month: row.month, baseline, effectPercent: 100 * ((row.treated - row.control) - (before.treated - before.control)) / baseline };
  });
  const result = pairedVerification(pairs, protocol.materialityPercent);
  const missing = result.state === 'confirmed' ? [] : result.state === 'effect_size_not_confirmed' ?
    ['95% interval does not clear the frozen materiality threshold'] : ['95% interval includes zero'];
  if (result.state === 'insufficient') {
    return { ...result, ...provenance, missing, effectMeanPercent: null, lowerPercent: null, upperPercent: null };
  }
  return { ...result, ...provenance, missing, observationIds: [...pre, ...post].map((row) => row.id),
    readingRefs: [...pre, ...post].flatMap((row) => [row.treatedSourceRef, row.controlSourceRef]), baseline,
    effectNative: result.effectMeanPercent * baseline / 100,
    intervalNative: [result.lowerPercent * baseline / 100, result.upperPercent * baseline / 100] };
}

function resultFromRow(verification) {
  if (!verification) return null;
  const decimal = (value) => value === null ? null : Number(value);
  const reasons = verification.reason ? [verification.reason] : {
    effect_size_not_confirmed: ['95% interval does not clear the frozen materiality threshold'],
    insufficient: ['95% interval includes zero'],
  }[verification.state] ?? [];
  return { state: verification.state, effectMeanPercent: decimal(verification.effect_mean),
    lowerPercent: decimal(verification.lower), upperPercent: decimal(verification.upper),
    materialityPercent: Number(verification.materiality), mde: parseJson(verification.mde_json, null), missing: reasons };
}

function pendingInstruments(db, user, work, record) {
  return db.prepare(`SELECT e.id,e.kind,e.date,e.signer,e.document_ref AS documentRef,e.digest,e.claims_json,o.actor_id AS uploadedBy
    FROM evidence e JOIN operations o ON o.entity_id=e.id
    WHERE e.parent_kind='work' AND e.parent_id=? AND e.reviewed_by IS NULL AND
    e.kind IN ('measurement_plan','measurement_observations','measurement_service') ORDER BY o.seq DESC LIMIT 50`).all(work.id)
    .flatMap(({ claims_json, ...row }) => {
      const claim = parseJson(claims_json, [])[0];
      if (!claim || (record ? row.kind === 'measurement_plan' : row.kind !== 'measurement_plan')) return [];
      try { authorizeMeasurement(db, user, work, record?.protocol ?? claim, 'work.review', Boolean(record)); }
      catch (error) { if ([403, 404, 422].includes(error.status)) return []; throw error; }
      return [{ ...row, claim, own: row.uploadedBy === user.id }];
    });
}

function measurementMeters(db, user, work) {
  return db.prepare(`SELECT m.*, f.region FROM meters m JOIN facilities f ON f.id=m.facility_id
    WHERE (m.account_id=? OR (m.facility_id<>? AND f.region=?)) AND m.account_id IS NOT NULL
    AND m.state='active' AND m.resource=? AND m.boundary='own' ORDER BY m.facility_id,m.id`)
    .all(work.account_id, work.facility_id, work.region, work.resource)
    .filter((m) => hasCapability(db, user.id, 'evidence.write', meterScope(m)))
    .map((m) => ({ id: m.id, facilityId: m.facility_id, unit: m.unit, register: m.register, treated: m.facility_id === work.facility_id }));
}

export function measurementDetail(db, user, work, events, verification, record) {
  if (record && !record.protocol?.live) {
    const scope = { facilityId: work.facility_id,
      region: db.prepare('SELECT region FROM facilities WHERE id=?').get(work.facility_id)?.region };
    if (!hasCapability(db, user.id, 'evidence.read', scope)) return null;
    return { protocol: record.protocol, verification: resultFromRow(verification), evidence: [{ id: record.evidence_id }],
      canVerify: approvedStates.includes(work.state) && hasCapability(db, user.id, 'work.verify', scope) };
  }
  let context;
  try {
    context = measurementContext(db, work.id);
    authorizeMeasurement(db, user, context, record?.protocol, 'evidence.read', Boolean(record));
  } catch (error) {
    if ([403, 404, 422].includes(error.status)) return null;
    throw error;
  }
  const can = (capability) => {
    try { authorizeMeasurement(db, user, context, record?.protocol, capability, Boolean(record)); return true; }
    catch (error) { if (error.status === 403) return false; throw error; }
  };
  const evidence = db.prepare(`SELECT id,kind,date,signer,document_ref AS documentRef,digest,reviewed_by AS reviewedBy,reviewed_at AS reviewedAt
    FROM evidence WHERE parent_kind='work' AND parent_id=? AND id IN
    (SELECT evidence_id FROM measurement_instruments WHERE work_id=?) ORDER BY reviewed_at,id`).all(work.id, work.id);
  const editable = approvedStates.includes(work.state);
  const canReview = editable && can('work.review');
  const canUpload = editable && can('evidence.write');
  return { protocol: record?.protocol ?? null, evidence, samples: record?.samples ?? [],
    verification: events.filter((event) => event.action === 'verify').at(-1)?.details?.verification ?? resultFromRow(verification),
    pending: canReview ? pendingInstruments(db, user, context, record) : [],
    meters: canUpload && !record ? measurementMeters(db, user, context) : [],
    canReview, canVerify: editable && can('work.verify'), canUpload };
}
