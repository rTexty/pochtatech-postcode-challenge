// Draft preview and impact (KF-T2-05 / DC-T2-03).
//
// Preview is a sandbox: it writes nothing and it evaluates the whole authorized
// region for both the published catalog and the catalog with the draft applied.
// Aggregates (counts, cohort sizes, changed values, invalid assignments) are
// exact at network scale; the returned target rows are paged by `limit`.
//
// The preview hash is a function of the semantic inputs and of the evaluated
// scope only - never of the page size - so publication can replay the same
// evaluation and refuse a stale, mismatched or partial-scope preview.

import { parseJson } from '../db.js';
import {
  requireKeys, requireNonEmptyString, sha256, stableStringify, validationError,
} from '../util.js';
import { BUILT_INS, definitionOf, MIN_COHORT, validateDefinition } from './reference-catalog.js';
import { compareRegion } from './reference-evaluate.js';
import { catalogAt, priorPublishedDefinition, revisionNow, versionRows } from './reference-store.js';

export function resolverFor(catalog, draft) {
  const map = new Map([...catalog.entries()].map(([key, row]) => [key, definitionOf(row)]));
  for (const [key, def] of Object.entries(BUILT_INS)) map.set(key, def);
  if (draft) map.set(draft.key, parseJson(draft.definition_json, {}));
  return (key) => map.get(key) ?? null;
}

function validateDraftDefinition(db, region, draft) {
  const definition = parseJson(draft.definition_json, {});
  const catalog = catalogAt(db, region, draft.effective_from, revisionNow(db));
  const validated = validateDefinition(definition, {
    kind: draft.kind,
    key: draft.key,
    resolver: resolverFor(catalog, draft),
  });
  const prior = priorPublishedDefinition(db, region, draft.key);
  if (prior && prior.target !== validated.target) {
    throw validationError('definition.target', 'target cannot change across versions');
  }
  return validated;
}

export function overridesForDraft(overrides) {
  if (overrides === undefined) return [];
  if (!Array.isArray(overrides) || overrides.length > 2000) throw validationError('overrides', 'expected up to 2000 assignment overrides');
  return overrides.map((override, index) => {
    if (!override || typeof override !== 'object' || Array.isArray(override)) throw validationError(`overrides[${index}]`, 'expected object');
    requireKeys(override, ['targetKind', 'targetId', 'key', 'value', 'unit']);
    if (!['facility', 'equipment'].includes(override.targetKind)) throw validationError(`overrides[${index}].targetKind`, 'expected facility or equipment');
    requireNonEmptyString(override.targetId, `overrides[${index}].targetId`, 80);
    requireNonEmptyString(override.key, `overrides[${index}].key`, 48);
    if (!Object.hasOwn(override, 'value')) throw validationError(`overrides[${index}].value`, 'value is required');
    return { targetKind: override.targetKind, targetId: override.targetId, key: override.key,
      value: override.value, unit: override.unit ?? null };
  });
}

function previewScope(facilityIds) {
  return facilityIds ? [...facilityIds].sort() : 'region';
}

export function computePreview(db, { region, draft, asOf, revision, limit, facilityIds, overrides, signal }) {
  const errors = [];
  let definition = null;
  try {
    definition = validateDraftDefinition(db, region, draft);
  } catch (error) {
    errors.push({ code: error.code ?? 'validation_failed', field: error.details?.field ?? 'definition',
      reason: error.details?.reason ?? error.message });
    return { valid: false, errors, previewHash: null, before: null, after: null, impact: null, invariants: null };
  }
  const beforeCatalog = catalogAt(db, region, asOf, revision);
  const afterCatalog = new Map(beforeCatalog);
  afterCatalog.set(draft.key, {
    ...draft,
    definition_json: JSON.stringify(definition),
    id: `draft:${draft.id}`,
    version: draft.version,
    kind: draft.kind,
    effective_from: draft.effective_from,
    effective_to: draft.effective_to,
    effective_to_effective: draft.effective_to ?? null,
  });
  for (const override of overrides) {
    if (!afterCatalog.has(override.key)) {
      errors.push({ code: 'unknown_override_key', field: 'overrides', reason: `unknown field ${override.key}` });
    }
  }
  const comparison = compareRegion(db, { region, asOf, revision, limit, facilityIds, overrides,
    beforeCatalog, afterCatalog, signal });
  const scope = previewScope(facilityIds);
  // A stratifier is under test: every cohort it forms must be usable. Other
  // definitions only fail when they introduce a new degenerate cohort, so a
  // pre-existing data-quality warning never blocks unrelated publication.
  const relevantCohorts = definition.role === 'COHORT_STRATIFIER'
    ? comparison.after.belowMinimum
    : comparison.after.belowMinimum.filter((cohort) => {
      const prior = comparison.before.cohorts.find((item) => item.key === cohort.key);
      return prior?.size !== cohort.size;
    });
  if (relevantCohorts.length) {
    errors.push({ code: 'cohort_below_minimum', field: 'definition.role',
      reason: `cohort ${relevantCohorts.map((cohort) => `${cohort.key} (${cohort.size})`).join(', ')} is below ${MIN_COHORT}` });
  }
  // Counted per key over the whole scope, so a sampled evidence list can never
  // hide a broken existing assignment.
  const invalidForDraft = comparison.impact.invalidByKey[draft.key] ?? 0;
  if (invalidForDraft) {
    errors.push({ code: 'existing_assignments_invalid', field: 'definition.constraints',
      reason: `${invalidForDraft} existing assignment(s) would no longer validate` });
  }
  const aggregates = definition.target === 'facility'
    ? { kind: 'facility', evaluated: comparison.coverage.facilitiesAggregated, total: comparison.coverage.facilitiesTotal,
      fullCoverage: comparison.coverage.facilitiesAggregated === comparison.coverage.facilitiesTotal }
    : { kind: 'equipment', evaluated: comparison.coverage.equipmentAggregated, total: comparison.coverage.equipmentTotal,
      fullCoverage: comparison.coverage.equipmentAggregated === comparison.coverage.equipmentTotal };
  // Defensive: the sweep always aggregates the whole scope. If it ever stopped
  // early, publication must not claim complete coverage.
  if (!comparison.coverage.fullCoverage || !aggregates.fullCoverage) {
    errors.push({ code: 'coverage_incomplete', field: 'coverage',
      reason: `aggregated ${aggregates.evaluated}/${aggregates.total} ${aggregates.kind} rows; ` +
        'publication requires complete aggregation of the definition target' });
  }
  const publicationRows = versionRows(db, region, revision).map((row) => ({
    id: row.id, key: row.key, version: row.version, seq: row.seq,
    effectiveTo: row.effective_to_effective ?? null,
  }));
  const previewHash = errors.length ? null : sha256(stableStringify({
    region, key: draft.key, version: draft.version, kind: draft.kind, definition,
    effectiveFrom: draft.effective_from, effectiveTo: draft.effective_to ?? null,
    asOf, revision, scope, overrides,
  }));
  return {
    valid: errors.length === 0,
    errors,
    previewHash,
    before: { digest: comparison.before.digest, cohorts: comparison.before.cohorts,
      belowMinimum: comparison.before.belowMinimum, totals: comparison.before.totals },
    after: { digest: comparison.after.digest, cohorts: comparison.after.cohorts,
      belowMinimum: comparison.after.belowMinimum, totals: comparison.after.totals },
    impact: comparison.impact,
    invariants: {
      minimumCohortSize: MIN_COHORT,
      cohortMinimumSatisfied: aggregates.fullCoverage && comparison.after.belowMinimum.length === 0,
      targetCoverage: aggregates,
      coverage: comparison.coverage,
      evaluatedScope: scope,
      publishable: scope === 'region' && errors.length === 0,
      historicalVersions: publicationRows.length,
      historicalPublicationDigest: sha256(stableStringify(publicationRows)),
    },
  };
}
