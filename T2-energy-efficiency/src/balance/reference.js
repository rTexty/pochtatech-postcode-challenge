// Executable semantic reference data (KF-T2-05 / DC-T2-03): stream entry point.
//
// Lead wiring contract (docs/balance/architecture.md):
//   migrate(db)                      additive, idempotent schema for reference_* tables
//   run({db,user,operation,body,command,refresh,signal})
//
// `command(allowedKeys, authorizeUser, worker)` is the lead's binding of the
// existing atomic idempotent command helper. authorizeUser runs under the write
// lock and must re-check live scopes; worker receives the existing transaction
// ctx and returns {entityId, version, result}. Read operations never mutate and
// are evaluated inside readTx.
//
// The stream is split along its natural boundaries:
//   reference-store.js     schema, revision clock, revision-scoped read models
//   reference-catalog.js   definition language, unit algebra, compiled catalog
//   reference-evaluate.js  region sweep: complete aggregates, bounded page
//   reference-preview.js   sandbox preview, impact and the preview hash
//
// The definition language is declarative JSON only. It is never evaluated as
// JavaScript: expressions are a closed AST (field/const/arithmetic/comparison/
// conditional/coalesce) type-checked with exact rational unit algebra.

import { activeGrants, hasCapability, requireCapability } from '../auth.js';
import { parseJson, readTx } from '../db.js';
import {
  clampLimit, conflictError, forbiddenError, notFoundError, nowIso, randomId, requireIsoDate,
  requireKeys, requireMutationEnvelope, requireNonEmptyString, sha256, validationError,
} from '../util.js';
import {
  BUILT_INS, KEY_PATTERN, MIN_COHORT, ROLE_CATALOG, UNITS, catalogDescriptor, definitionOf, dimensionKey,
  validateAssignedValue, validateDefinition,
} from './reference-catalog.js';
import { evaluateRegion } from './reference-evaluate.js';
import { computePreview, overridesForDraft, resolverFor } from './reference-preview.js';
import {
  accessibleFacilityIds, catalogAt, clockDate, draftRows, eventIds, loadDraft, parseAsOf, parseRevision,
  priorPublishedDefinition, revisionNow, versionRows,
} from './reference-store.js';

export { migrate } from './reference-store.js';

// ---------------------------------------------------------------------------
// Scope helpers
// ---------------------------------------------------------------------------

function requireRegion(user, region) {
  if (user.region !== region) throw notFoundError('reference catalog is outside the authorized region');
  return region;
}

function requireRegionGrant(db, user, region, capability) {
  requireRegion(user, region);
  requireCapability(db, user, capability, { region });
}

function regionAccess(db, user, region) {
  if (user.region !== region) return false;
  const facilityIds = new Set(db.prepare('SELECT id FROM facilities WHERE region=?').all(region).map((row) => row.id));
  return activeGrants(db, user.id).some((grant) => {
    const scope = grant.scope ?? {};
    const regions = scope.region === undefined ? [] : Array.isArray(scope.region) ? scope.region : [scope.region];
    if (regions.length && !regions.includes(region)) return false;
    const ids = [...(Array.isArray(scope.facilityId) ? scope.facilityId : scope.facilityId ? [scope.facilityId] : []),
      ...(Array.isArray(scope.facilities) ? scope.facilities : [])];
    if (ids.length && !ids.some((id) => facilityIds.has(id))) return false;
    return true;
  });
}

function requireCatalogRead(db, user, region) {
  requireRegion(user, region);
  if (!regionAccess(db, user, region)) throw forbiddenError('missing regional reference access');
}

function refreshedUser(refresh, fallback) {
  if (typeof refresh !== 'function') return fallback;
  const next = refresh();
  if (next && typeof next.then === 'function') return fallback;
  return next || fallback;
}

async function sessionUser(refresh, fallback) {
  if (typeof refresh !== 'function') return fallback;
  const next = await refresh();
  return next || fallback;
}

function enforceFacilityPage(body) {
  if (body.facilityIds !== undefined && (!Array.isArray(body.facilityIds) || body.facilityIds.length > 2000)) {
    throw validationError('facilityIds', 'expected up to 2000 facility identifiers');
  }
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

function opCatalog(db, user, body) {
  requireKeys(body, ['asOf', 'revision', 'key', 'operationId', 'expectedVersion']);
  const region = requireRegion(user, user.region);
  const asOf = parseAsOf(body.asOf, db);
  const revision = parseRevision(body.revision, db);
  return readTx(db, () => {
    requireCatalogRead(db, user, region);
    const catalog = catalogAt(db, region, asOf, revision);
    const items = catalogDescriptor(catalog).filter((item) => !body.key || item.key === body.key);
    return {
      region, asOf, revision,
      items,
      roles: ROLE_CATALOG,
      units: Object.entries(UNITS).map(([unit, spec]) => ({ unit, label: spec.label, dimension: dimensionKey(spec.dim) })),
      builtIns: Object.values(BUILT_INS).map(({ key, scalar, unit, role }) => ({ key, scalar, unit, role })),
      minimumCohortSize: MIN_COHORT,
    };
  });
}

function opHistory(db, user, body) {
  requireKeys(body, ['asOf', 'revision', 'key', 'operationId', 'expectedVersion']);
  const region = requireRegion(user, user.region);
  const asOf = parseAsOf(body.asOf, db);
  const revision = parseRevision(body.revision, db);
  return readTx(db, () => {
    requireCatalogRead(db, user, region);
    const rows = versionRows(db, region, revision)
      .filter((row) => !body.key || row.key === body.key)
      .map((row) => ({
        id: row.id, key: row.key, version: row.version, kind: row.kind, label: row.label,
        effectiveFrom: row.effective_from, effectiveTo: row.effective_to_effective ?? null,
        state: row.state, reason: row.reason, actorId: row.actor_id, approverId: row.approver_id,
        previewHash: row.preview_hash, recordedRevision: row.seq,
        successorId: row.successor_id ?? null, archivedReason: row.archive_reason ?? null,
        definition: definitionOf(row),
        eventIds: eventIds(db, row.id),
      }));
    const drafts = draftRows(db, region)
      .filter((row) => !body.key || row.key === body.key)
      .map((row) => ({ id: row.id, key: row.key, version: row.version, kind: row.kind, label: row.label,
        effectiveFrom: row.effective_from, effectiveTo: row.effective_to, state: row.state,
        reason: row.reason, actorId: row.actor_id, definition: definitionOf(row) }));
    return { region, asOf, revision, versions: rows, drafts };
  });
}

function opDraft(db, ctx, user, body) {
  const region = requireRegion(user, user.region);
  requireIsoDate(body.effectiveFrom, 'effectiveFrom');
  if (body.effectiveTo !== undefined && body.effectiveTo !== null && requireIsoDate(body.effectiveTo, 'effectiveTo') <= body.effectiveFrom) {
    throw validationError('effectiveTo', 'must follow start');
  }
  requireNonEmptyString(body.label, 'label', 200);
  requireNonEmptyString(body.reason, 'reason', 500);
  requireNonEmptyString(body.key, 'key', 48);
  if (!KEY_PATTERN.test(body.key)) throw validationError('key', 'expected lower_snake_case key');
  if (Object.hasOwn(BUILT_INS, body.key)) throw validationError('key', 'key is reserved by a built-in dimension');
  if (!['field', 'derived'].includes(body.kind)) throw validationError('kind', 'expected field or derived');
  if (body.expectedVersion !== 0) throw conflictError('expectedVersion', 'create uses version zero');
  const catalog = catalogAt(db, region, body.effectiveFrom, ctx.seq);
  const draft = {
    key: body.key, kind: body.kind, definition_json: JSON.stringify(body.definition),
    effective_from: body.effectiveFrom, effective_to: body.effectiveTo ?? null,
  };
  const definition = validateDefinition(body.definition, {
    kind: body.kind, key: body.key, resolver: resolverFor(catalog, draft),
  });
  const prior = priorPublishedDefinition(db, region, body.key);
  if (prior && prior.target !== definition.target) {
    throw validationError('definition.target', 'target cannot change across versions');
  }
  const version = db.prepare(`SELECT COALESCE(MAX(version),0)+1 AS version FROM (
      SELECT version FROM reference_versions WHERE region=? AND key=?
      UNION ALL SELECT version FROM reference_drafts WHERE region=? AND key=?)`)
    .get(region, body.key, region, body.key).version;
  const id = randomId('rfd');
  db.prepare(`INSERT INTO reference_drafts(id,region,key,version,kind,label,effective_from,effective_to,definition_json,reason,state,actor_id,preview_hash,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,'draft',?,NULL,?)`)
    .run(id, region, body.key, version, body.kind, body.label, body.effectiveFrom, body.effectiveTo ?? null,
      JSON.stringify(definition), body.reason, user.id, nowIso());
  ctx.emit({ type: 'entity.created', entityId: id, entityVersion: version, actorId: user.id, grant: 'config.write',
    scope: { region, key: body.key }, payload: { kind: body.kind, version } });
  return { entityId: id, version, result: { draftId: id, key: body.key, version, state: 'draft', definition } };
}

function previewContext(db, user, body) {
  const region = requireRegion(user, user.region);
  const draft = loadDraft(db, region, body.draftId);
  const asOf = body.asOf === undefined || body.asOf === null ? draft.effective_from : requireIsoDate(body.asOf, 'asOf');
  const revision = parseRevision(body.revision, db);
  const limit = clampLimit(body.limit, 500, 2000);
  enforceFacilityPage(body);
  return { region, draft, asOf, revision, limit, facilityIds: body.facilityIds, overrides: overridesForDraft(body.overrides) };
}

function opPreview(db, user, body, signal) {
  requireKeys(body, ['draftId', 'asOf', 'revision', 'limit', 'facilityIds', 'overrides', 'operationId', 'expectedVersion']);
  const context = previewContext(db, user, body);
  return readTx(db, () => {
    requireRegionGrant(db, user, context.region, 'config.write');
    const preview = computePreview(db, { ...context, signal });
    return { draftId: context.draft.id, key: context.draft.key, version: context.draft.version,
      asOf: context.asOf, revision: context.revision, ...preview };
  });
}

function opImpact(db, user, body, signal) {
  requireKeys(body, ['draftId', 'asOf', 'revision', 'limit', 'facilityIds', 'overrides', 'operationId', 'expectedVersion']);
  const context = previewContext(db, user, body);
  return readTx(db, () => {
    requireRegionGrant(db, user, context.region, 'config.write');
    const preview = computePreview(db, { ...context, signal });
    return { draftId: context.draft.id, key: context.draft.key, version: context.draft.version,
      asOf: context.asOf, revision: context.revision,
      valid: preview.valid, errors: preview.errors, impact: preview.impact, invariants: preview.invariants,
      before: preview.before, after: preview.after };
  });
}

function opPublish(db, ctx, user, body, signal) {
  const region = requireRegion(user, user.region);
  const draft = loadDraft(db, region, body.draftId);
  requireRegionGrant(db, user, region, 'config.publish');
  if (draft.state !== 'draft') throw conflictError('state', 'already published');
  if (body.expectedVersion !== draft.version) throw conflictError('expectedVersion', 'stale draft version');
  requireNonEmptyString(body.previewHash, 'previewHash', 128);
  const revision = ctx.seq - 1;
  // Replay the preview for the whole region. Aggregates decide validity, so a
  // one-row page is enough: the page size never influences the hash.
  const preview = computePreview(db, {
    region, draft, asOf: draft.effective_from, revision,
    limit: 1, facilityIds: null, overrides: [], signal,
  });
  if (!preview.valid) {
    const err = conflictError('previewHash', 'draft fails preview invariants');
    err.details = { errors: preview.errors };
    throw err;
  }
  if (preview.previewHash !== body.previewHash) {
    const err = conflictError('previewHash', 'stale or mismatched preview hash; re-run preview over the whole region');
    err.details = { field: 'previewHash', expected: preview.previewHash,
      evaluatedScope: preview.invariants.evaluatedScope };
    throw err;
  }
  const overlapping = versionRows(db, region, revision)
    .filter((row) => row.state === 'published' && row.key === draft.key)
    .filter((row) => draft.effective_from < (row.effective_to_effective ?? '9999-12-31') &&
      row.effective_from < (draft.effective_to ?? '9999-12-31'));
  let predecessorId = null;
  if (body.predecessorId !== undefined && body.predecessorId !== null) {
    if (overlapping.length !== 1 || overlapping[0].id !== body.predecessorId) {
      throw conflictError('predecessorId', 'predecessor must be the single overlapping publication');
    }
    const candidate = overlapping[0];
    if (candidate.effective_to_effective || candidate.effective_from >= draft.effective_from || candidate.version >= draft.version) {
      throw conflictError('predecessorId', 'predecessor cannot be closed by this draft');
    }
    predecessorId = candidate.id;
  } else if (overlapping.length) {
    throw conflictError('predecessorId', 'an overlapping publication must be closed explicitly');
  }
  const id = `rfv-${draft.key}-${draft.version}-${sha256(draft.id).slice(0, 8)}`;
  const publishedAt = nowIso();
  db.prepare(`INSERT INTO reference_versions(id,region,key,version,kind,label,effective_from,effective_to,definition_json,reason,state,actor_id,approver_id,preview_hash,created_at,published_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,'published',?,?,?,?,?,?)`)
    .run(id, region, draft.key, draft.version, draft.kind, draft.label, draft.effective_from, draft.effective_to ?? null,
      draft.definition_json, draft.reason, draft.actor_id, user.id, preview.previewHash, draft.created_at, publishedAt, ctx.seq);
  db.prepare("UPDATE reference_drafts SET state='published' WHERE id=?").run(draft.id);
  const eventId = ctx.emit({ type: 'reference.published', entityId: id, entityVersion: draft.version, actorId: user.id,
    grant: 'config.publish', scope: { region, key: draft.key },
    payload: { draftId: draft.id, previewHash: preview.previewHash, predecessorId,
      effectiveFrom: draft.effective_from, effectiveTo: draft.effective_to ?? null } });
  if (predecessorId) {
    db.prepare('INSERT INTO reference_closures(predecessor_id,successor_id,effective_to,event_id,seq) VALUES(?,?,?,?,?)')
      .run(predecessorId, id, draft.effective_from, eventId, ctx.seq);
  }
  return { entityId: id, version: draft.version,
    result: { versionId: id, key: draft.key, version: draft.version, predecessorId, state: 'published',
      effectiveFrom: draft.effective_from, previewHash: preview.previewHash } };
}

function opArchive(db, ctx, user, body) {
  const region = requireRegion(user, user.region);
  const row = db.prepare('SELECT * FROM reference_versions WHERE id=? AND region=?').get(body.versionId, region);
  if (!row) throw notFoundError('unknown reference version');
  requireRegionGrant(db, user, region, 'config.publish');
  if (body.expectedVersion !== row.version) throw conflictError('expectedVersion', 'stale version');
  requireNonEmptyString(body.reason, 'reason', 500);
  const closure = db.prepare('SELECT 1 FROM reference_closures WHERE predecessor_id=?').get(row.id);
  if (closure) throw conflictError('state', 'version is already closed by a successor');
  const archived = db.prepare('SELECT 1 FROM reference_archives WHERE version_id=?').get(row.id);
  if (archived) throw conflictError('state', 'version is already archived');
  const effectiveFrom = body.effectiveFrom === undefined || body.effectiveFrom === null
    ? clockDate(db) : requireIsoDate(body.effectiveFrom, 'effectiveFrom');
  if (effectiveFrom < row.effective_from) throw validationError('effectiveFrom', 'archive date must not precede the version');
  const eventId = ctx.emit({ type: 'reference.archived', entityId: row.id, entityVersion: row.version, actorId: user.id,
    grant: 'config.publish', scope: { region, key: row.key }, payload: { effectiveTo: effectiveFrom, reason: body.reason } });
  db.prepare('INSERT INTO reference_archives(version_id,effective_to,reason,event_id,seq) VALUES(?,?,?,?,?)')
    .run(row.id, effectiveFrom, body.reason, eventId, ctx.seq);
  return { entityId: row.id, version: row.version,
    result: { versionId: row.id, key: row.key, state: 'archived', effectiveTo: effectiveFrom } };
}

function targetRow(db, targetKind, targetId) {
  return targetKind === 'facility'
    ? db.prepare('SELECT f.id,f.region FROM facilities f WHERE f.id=?').get(targetId)
    : db.prepare('SELECT e.id,f.region,f.id AS facility_id FROM equipment e JOIN facilities f ON f.id=e.facility_id WHERE e.id=?').get(targetId);
}

function opAssign(db, ctx, user, body) {
  const targetKind = body.targetKind;
  if (!['facility', 'equipment'].includes(targetKind)) throw validationError('targetKind', 'expected facility or equipment');
  const target = targetRow(db, targetKind, body.targetId);
  if (!target) throw notFoundError('unknown reference target');
  const region = requireRegion(user, target.region);
  const facilityId = targetKind === 'facility' ? target.id : target.facility_id;
  const capability = targetKind === 'facility' ? 'branch.edit' : 'equipment.write';
  requireCapability(db, user, capability, { region, facilityId });
  if (body.expectedVersion !== 0) throw conflictError('expectedVersion', 'create uses version zero');
  requireIsoDate(body.effectiveFrom, 'effectiveFrom');
  if (body.effectiveTo !== undefined && body.effectiveTo !== null && requireIsoDate(body.effectiveTo, 'effectiveTo') <= body.effectiveFrom) {
    throw validationError('effectiveTo', 'must follow start');
  }
  requireNonEmptyString(body.reason, 'reason', 500);
  requireNonEmptyString(body.key, 'key', 48);
  const revision = revisionNow(db);
  const catalog = catalogAt(db, region, body.effectiveFrom, revision);
  const definitionRow = catalog.get(body.key);
  if (!definitionRow) throw notFoundError('unknown or not effective reference definition');
  if (body.versionId !== definitionRow.id) throw conflictError('versionId', 'assignment must pin the definition effective on effectiveFrom');
  if (definitionOf(definitionRow).target !== targetKind) throw validationError('targetKind', 'definition targets another entity kind');
  const definition = validateDefinition(definitionOf(definitionRow), {
    kind: definitionRow.kind, key: body.key, resolver: resolverFor(catalog, null),
  });
  const checked = validateAssignedValue(definition, body.value, body.unit);
  const overlap = db.prepare(`SELECT id FROM reference_assignments
    WHERE target_kind=? AND target_id=? AND key=? AND effective_from<?
      AND (effective_to IS NULL OR effective_to>?)`)
    .get(targetKind, body.targetId, body.key, body.effectiveTo ?? '9999-12-31', body.effectiveFrom);
  if (overlap) throw conflictError('effectiveFrom', 'overlapping assignment for this target and key');
  const id = randomId('rfa');
  db.prepare(`INSERT INTO reference_assignments(id,region,target_kind,target_id,key,version_id,scalar,value_json,unit,effective_from,effective_to,reason,actor_id,created_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, region, targetKind, body.targetId, body.key, definitionRow.id, checked.scalar,
      JSON.stringify(checked.value), checked.unit, body.effectiveFrom, body.effectiveTo ?? null,
      body.reason, user.id, nowIso(), ctx.seq);
  ctx.emit({ type: 'entity.created', entityId: id, entityVersion: 1, actorId: user.id, grant: capability,
    scope: { region, facilityId, key: body.key },
    payload: { targetKind, targetId: body.targetId, versionId: definitionRow.id } });
  return { entityId: id, version: 1,
    result: { assignmentId: id, targetKind, targetId: body.targetId, key: body.key,
      versionId: definitionRow.id, value: checked.value, unit: checked.unit,
      effectiveFrom: body.effectiveFrom, effectiveTo: body.effectiveTo ?? null } };
}

function opAssignments(db, user, body) {
  requireKeys(body, ['targetKind', 'targetId', 'asOf', 'revision', 'key', 'operationId', 'expectedVersion']);
  if (!['facility', 'equipment'].includes(body.targetKind)) throw validationError('targetKind', 'expected facility or equipment');
  const target = targetRow(db, body.targetKind, body.targetId);
  if (!target) throw notFoundError('unknown reference target');
  const region = requireRegion(user, target.region);
  const facilityId = body.targetKind === 'facility' ? target.id : target.facility_id;
  const asOf = parseAsOf(body.asOf, db);
  const revision = parseRevision(body.revision, db);
  return readTx(db, () => {
    if (!hasCapability(db, user.id, 'branch.read', { region, facilityId }) &&
        !hasCapability(db, user.id, 'equipment.write', { region, facilityId })) {
      requireCapability(db, user, 'branch.read', { region, facilityId });
    }
    const rows = db.prepare(`SELECT * FROM reference_assignments
      WHERE target_kind=? AND target_id=? AND region=? AND seq<=?
        AND effective_from<=? AND (effective_to IS NULL OR effective_to>?)
        AND (? IS NULL OR key=?)
      ORDER BY key, effective_from, seq`)
      .all(body.targetKind, body.targetId, region, revision, asOf, asOf, body.key ?? null, body.key ?? null)
      .map((row) => {
        const definitionRow = db.prepare('SELECT * FROM reference_versions WHERE id=?').get(row.version_id);
        return { id: row.id, key: row.key, versionId: row.version_id, scalar: row.scalar,
          value: parseJson(row.value_json, null), unit: row.unit,
          effectiveFrom: row.effective_from, effectiveTo: row.effective_to, reason: row.reason,
          actorId: row.actor_id, recordedRevision: row.seq,
          effectiveAt: asOf, definition: definitionRow ? definitionOf(definitionRow) : null };
      });
    return { targetKind: body.targetKind, targetId: body.targetId, region, asOf, revision, items: rows };
  });
}

function opEvaluate(db, user, body, signal) {
  requireKeys(body, ['asOf', 'revision', 'limit', 'facilityIds', 'operationId', 'expectedVersion']);
  const region = requireRegion(user, user.region);
  const asOf = parseAsOf(body.asOf, db);
  const revision = parseRevision(body.revision, db);
  const limit = clampLimit(body.limit, 200, 1000);
  enforceFacilityPage(body);
  return readTx(db, () => {
    requireCatalogRead(db, user, region);
    const accessible = accessibleFacilityIds(db, user, region);
    return evaluateRegion(db, { region, asOf, revision, limit, facilityIds: body.facilityIds,
      overrides: [], accessible, signal });
  });
}

function opSnapshot(db, ctx, user, body, signal) {
  const region = requireRegion(user, user.region);
  requireRegionGrant(db, user, region, 'config.write');
  if (body.expectedVersion !== 0) throw conflictError('expectedVersion', 'create uses version zero');
  const asOf = parseAsOf(body.asOf, db);
  const revision = body.revision === undefined || body.revision === null ? ctx.seq - 1 : parseRevision(body.revision, db);
  if (revision > ctx.seq - 1) throw validationError('revision', 'must not exceed the pre-command revision');
  const limit = clampLimit(body.limit, 1000, 2000);
  const evaluation = evaluateRegion(db, { region, asOf, revision, limit, facilityIds: null, overrides: [], signal });
  const manifest = {
    region, asOf, revision, limit,
    catalog: evaluation.catalog.map((item) => ({ key: item.key, versionId: item.versionId, version: item.version })),
    facilityCount: evaluation.coverage.facilitiesAggregated,
    equipmentCount: evaluation.coverage.equipmentAggregated,
    facilitiesListed: evaluation.coverage.facilitiesListed,
    coverage: evaluation.coverage,
    digest: evaluation.digest,
  };
  const id = randomId('rfe');
  db.prepare(`INSERT INTO reference_evaluations(id,region,as_of,revision,kind,manifest_json,result_json,digest,actor_id,created_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, region, asOf, revision, 'catalog_evaluation', JSON.stringify(manifest), JSON.stringify(evaluation),
      evaluation.digest, user.id, nowIso(), ctx.seq);
  ctx.emit({ type: 'reference.evaluation.issued', entityId: id, entityVersion: 1, actorId: user.id,
    grant: 'config.write', scope: { region }, payload: { asOf, revision, digest: evaluation.digest } });
  return { entityId: id, version: 1, result: { evaluationId: id, region, asOf, revision, digest: evaluation.digest, manifest } };
}

function opReport(db, user, body, signal) {
  requireKeys(body, ['evaluationId', 'operationId', 'expectedVersion']);
  return readTx(db, () => {
    const row = db.prepare('SELECT * FROM reference_evaluations WHERE id=?').get(body.evaluationId);
    if (!row || row.region !== user.region) throw notFoundError('unknown reference evaluation');
    requireRegionGrant(db, user, row.region, 'config.write');
    const stored = parseJson(row.result_json, {});
    const manifest = parseJson(row.manifest_json, {});
    // The digest covers the complete aggregate, not the stored page, so a
    // report reproduces byte-identical totals at any page size.
    const recomputed = evaluateRegion(db, { region: row.region, asOf: row.as_of, revision: row.revision,
      limit: manifest.limit ?? 1000, facilityIds: null, overrides: [], signal });
    return { evaluationId: row.id, region: row.region, asOf: row.as_of, revision: row.revision,
      digest: row.digest, verified: recomputed.digest === row.digest,
      manifest, result: stored, issuedAt: row.created_at, actorId: row.actor_id };
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const MUTATION_KEYS = {
  draft: ['key', 'kind', 'label', 'definition', 'effectiveFrom', 'effectiveTo', 'reason'],
  publish: ['draftId', 'previewHash', 'predecessorId'],
  archive: ['versionId', 'effectiveFrom', 'reason'],
  assign: ['targetKind', 'targetId', 'key', 'versionId', 'value', 'unit', 'effectiveFrom', 'effectiveTo', 'reason'],
  snapshot: ['asOf', 'revision', 'limit'],
};

export async function run({ db, user, operation, body, command, refresh, signal }) {
  const actor = await sessionUser(refresh, user);
  if (!actor) throw forbiddenError('session required');
  if (typeof operation !== 'string' || !operation) throw notFoundError('unknown reference operation');
  switch (operation) {
    case 'catalog':
      return opCatalog(db, actor, body ?? {});
    case 'history':
      return opHistory(db, actor, body ?? {});
    case 'preview':
      return opPreview(db, actor, body ?? {}, signal);
    case 'impact':
      return opImpact(db, actor, body ?? {}, signal);
    case 'assignments':
      return opAssignments(db, actor, body ?? {});
    case 'evaluate':
      return opEvaluate(db, actor, body ?? {}, signal);
    case 'report':
      return opReport(db, actor, body ?? {}, signal);
    case 'draft':
    case 'publish':
    case 'archive':
    case 'assign':
    case 'snapshot': {
      if (typeof command !== 'function') throw new Error('reference mutations require the command helper');
      const allowed = MUTATION_KEYS[operation];
      requireMutationEnvelope(body, allowed);
      const region = actor.region;
      const authorize = (live) => {
        const current = refreshedUser(refresh, live);
        if (current.id !== actor.id) throw forbiddenError('session user changed');
        if (operation === 'draft' || operation === 'snapshot') {
          requireCapability(db, current, 'config.write', { region });
        } else if (operation === 'publish' || operation === 'archive') {
          requireCapability(db, current, 'config.publish', { region });
        } else if (operation === 'assign') {
          const targetKind = body.targetKind;
          if (!['facility', 'equipment'].includes(targetKind)) throw validationError('targetKind', 'expected facility or equipment');
          const target = targetRow(db, targetKind, body.targetId);
          if (!target) throw notFoundError('unknown reference target');
          requireRegion(current, target.region);
          const facilityId = targetKind === 'facility' ? target.id : target.facility_id;
          requireCapability(db, current, targetKind === 'facility' ? 'branch.edit' : 'equipment.write',
            { region: target.region, facilityId });
        }
      };
      return command(allowed, authorize, (ctx) => {
        if (operation === 'draft') return opDraft(db, ctx, actor, body);
        if (operation === 'publish') return opPublish(db, ctx, actor, body, signal);
        if (operation === 'archive') return opArchive(db, ctx, actor, body);
        if (operation === 'assign') return opAssign(db, ctx, actor, body);
        return opSnapshot(db, ctx, actor, body, signal);
      });
    }
    default:
      throw notFoundError('unknown reference operation');
  }
}

export const REFERENCE_ROLES = ROLE_CATALOG;
export const REFERENCE_UNITS = UNITS;
export const REFERENCE_MIN_COHORT = MIN_COHORT;
