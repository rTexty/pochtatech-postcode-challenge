// Region evaluation (KF-T2-05 / DC-T2-03).
//
// Two facts are deliberately separate:
//   * aggregates are complete - every facility and equipment row in the
//     authorized scope contributes to counts, cohort sizes, warnings and the
//     digest, whatever the page size;
//   * the response is bounded - at most `limit` target rows and a fixed-size
//     sample of cohort members, warnings and invalid assignments travel over
//     the wire.
//
// One pass over the scope evaluates every target for one catalog (evaluate,
// snapshot, report) or for a before/after catalog pair (preview, impact), so a
// 38 000 facility region costs O(targets x keys) with no per-target JSON
// parsing, dependency sorting or override scanning. The digest streams through
// a hash and never depends on the page size.

import crypto from 'node:crypto';
import { parseJson } from '../db.js';
import { stableStringify } from '../util.js';
import { buildTargetEvaluation, compileCatalog, MIN_COHORT } from './reference-catalog.js';
import { assignmentsAt, catalogAt, equipmentSnapshot, facilitySnapshot } from './reference-store.js';

// Bounded evidence lists: exact totals survive, the samples stay small enough
// for a browser payload at network scale.
const SAMPLE_LIMIT = 200;
const ABORT_INTERVAL = 256;

function indexOverrides(overrides) {
  const byTarget = new Map();
  for (const override of overrides ?? []) {
    const kind = override.targetKind ?? 'facility';
    const id = `${kind}\u0000${override.targetId}`;
    if (!byTarget.has(id)) byTarget.set(id, new Map());
    byTarget.get(id).set(override.key, override);
  }
  return byTarget;
}

function overridesFor(index, kind, id) {
  const entry = index.get(`${kind}\u0000${id}`);
  return entry ? [...entry.values()] : [];
}

function valuesFor(compiled, assignments, kind, id) {
  const values = {};
  for (const entry of compiled.entries) {
    const assignment = assignments.get(`${kind}\u0000${id}\u0000${entry.key}`);
    if (assignment) {
      values[entry.key] = { status: 'ok', value: parseJson(assignment.value_json, null), unit: assignment.unit,
        assignmentId: assignment.id, versionId: assignment.version_id };
    }
  }
  return values;
}

function createAccumulator(compiled, { limit, region, asOf, revision }) {
  return {
    compiled,
    limit,
    facilities: [],
    equipment: [],
    facilitiesSwept: 0,
    equipmentSwept: 0,
    cohortSizes: new Map(),
    cohortSamples: new Map(),
    warnings: [],
    warningsTotal: 0,
    invalid: [],
    invalidTotal: 0,
    invalidByKey: new Map(),
    changed: new Map(),
    noBasis: new Map(),
    migration: [],
    migrationTotal: 0,
    digest: crypto.createHash('sha256').update(
      `reference-evaluation\u0000${region}\u0000${asOf}\u0000${revision}\u0000` +
      stableStringify(compiled.descriptor.map(({ key, versionId, kind }) => ({ key, versionId, kind }))),
    ),
  };
}

function sampleWarning(acc, warning) {
  acc.warningsTotal += 1;
  if (acc.warnings.length < SAMPLE_LIMIT) acc.warnings.push(warning);
}

function sampleInvalid(acc, item) {
  acc.invalidTotal += 1;
  acc.invalidByKey.set(item.key, (acc.invalidByKey.get(item.key) ?? 0) + 1);
  if (acc.invalid.length < SAMPLE_LIMIT) acc.invalid.push(item);
}

function signature(kind, target, evaluation) {
  return `\u0000${kind}\u0000${target.id}\u0000${target.areaM2 ?? ''}\u0000${target.floors ?? ''}` +
    `\u0000${evaluation.cohortKey ?? '∅'}\u0000${JSON.stringify(evaluation.values)}\u0000${JSON.stringify(evaluation.roles)}`;
}

function absorbFacility(acc, target, evaluation) {
  acc.facilitiesSwept += 1;
  if (acc.facilities.length < acc.limit) {
    acc.facilities.push({ id: target.id, name: target.name, areaM2: target.areaM2, floors: target.floors, ...evaluation });
  }
  if (evaluation.cohortKey !== null) {
    acc.cohortSizes.set(evaluation.cohortKey, (acc.cohortSizes.get(evaluation.cohortKey) ?? 0) + 1);
    const sample = acc.cohortSamples.get(evaluation.cohortKey);
    if (!sample) acc.cohortSamples.set(evaluation.cohortKey, [target.id]);
    else if (sample.length < SAMPLE_LIMIT) sample.push(target.id);
  }
  for (const denominator of evaluation.roles.denominators) {
    if (denominator.status === 'no_basis') {
      sampleWarning(acc, { code: 'no_basis', targetKind: 'facility', targetId: target.id, key: denominator.key,
        reason: denominator.reason });
    }
  }
  for (const [key, result] of Object.entries(evaluation.roles.derived)) {
    if (result.status === 'no_basis') {
      sampleWarning(acc, { code: 'no_basis', targetKind: 'facility', targetId: target.id, key, reason: result.reason });
    }
  }
  for (const invalid of evaluation.invalid) {
    sampleInvalid(acc, { targetKind: 'facility', targetId: target.id, ...invalid });
  }
  acc.digest.update(signature('facility', target, evaluation));
}

function absorbEquipment(acc, target, evaluation) {
  acc.equipmentSwept += 1;
  if (acc.equipment.length < acc.limit) {
    acc.equipment.push({ id: target.id, facilityId: target.facilityId, ...evaluation });
  }
  for (const invalid of evaluation.invalid) {
    sampleInvalid(acc, { targetKind: 'equipment', targetId: target.id, ...invalid });
  }
  acc.digest.update(signature('equipment', target, evaluation));
}

// One pass over the authorized scope, shared by the single-catalog
// evaluation and the paired before/after preview.
function sweep(db, options, handleFacility, handleEquipment) {
  const { region, asOf, revision, facilityIds, overrides, accessible, catalogs, signal } = options;
  const assignments = assignmentsAt(db, region, asOf, revision);
  const scopedIds = accessible
    ? (facilityIds ? facilityIds.filter((id) => accessible.has(id)) : [...accessible])
    : facilityIds;
  const facilityRows = facilitySnapshot(db, region, asOf, { facilityIds: scopedIds, revision });
  const overrideIndex = indexOverrides(overrides);
  const facilityById = new Map();
  const evaluate = (compiled, kind, id, target) => buildTargetEvaluation(compiled, target,
    valuesFor(compiled, assignments, kind, id), overridesFor(overrideIndex, kind, id));
  let visited = 0;
  for (const target of facilityRows) {
    facilityById.set(target.id, target);
    handleFacility(target, catalogs.map((compiled) => evaluate(compiled, 'facility', target.id, target)));
    visited += 1;
    if (visited % ABORT_INTERVAL === 0) signal?.throwIfAborted?.();
  }
  let equipmentVisited = 0;
  if (handleEquipment && catalogs.some((compiled) => compiled.equipmentEntries.length)) {
    for (const item of equipmentSnapshot(db, region, { facilityIds: scopedIds, revision })) {
      const facility = facilityById.get(item.facilityId) ?? { id: item.facilityId };
      handleEquipment(item, catalogs.map((compiled) => evaluate(compiled, 'equipment', item.id, { ...facility, id: item.id })));
      equipmentVisited += 1;
      if (equipmentVisited % ABORT_INTERVAL === 0) signal?.throwIfAborted?.();
    }
  }
  return { facilitiesTotal: facilityRows.length, equipmentTotal: equipmentVisited };
}

function summarize(acc, totals) {
  const cohorts = [...acc.cohortSizes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, size]) => {
    const sample = acc.cohortSamples.get(key) ?? [];
    return { key, size, facilityIds: sample, membersTruncated: size > sample.length };
  });
  const belowMinimum = cohorts.filter((cohort) => cohort.size > 0 && cohort.size < MIN_COHORT);
  const facilitiesTruncated = acc.facilitiesSwept > acc.facilities.length;
  const equipmentTruncated = acc.equipmentSwept > acc.equipment.length;
  const coverage = {
    facilitiesTotal: acc.facilitiesSwept,
    facilitiesAggregated: acc.facilitiesSwept,
    facilitiesListed: acc.facilities.length,
    facilitiesEvaluated: acc.facilities.length,
    facilitiesTruncated,
    equipmentTotal: acc.equipmentSwept,
    equipmentAggregated: acc.equipmentSwept,
    equipmentListed: acc.equipment.length,
    equipmentEvaluated: acc.equipment.length,
    equipmentTruncated,
    // Aggregation always covers the whole authorized scope; only the row
    // listing is paged. Publication keys off this aggregate completeness.
    fullCoverage: acc.facilitiesSwept === totals.facilitiesTotal && acc.equipmentSwept === totals.equipmentTotal,
    pageLimit: acc.limit,
  };
  acc.digest.update('\u0000\u0001aggregate\u0000');
  acc.digest.update(stableStringify({
    cohorts: cohorts.map((cohort) => [cohort.key, cohort.size]),
    belowMinimum: belowMinimum.map((cohort) => [cohort.key, cohort.size]),
    facilities: acc.facilitiesSwept,
    equipment: acc.equipmentSwept,
    warnings: acc.warningsTotal,
    invalidAssignments: acc.invalidTotal,
  }));
  return {
    cohorts,
    belowMinimum,
    coverage,
    totals: {
      facilitiesListed: acc.facilities.length,
      facilitiesTotal: acc.facilitiesSwept,
      facilitiesTruncated,
      equipmentListed: acc.equipment.length,
      equipmentTotal: acc.equipmentSwept,
      equipmentTruncated,
    },
    digest: acc.digest.digest('hex'),
  };
}

export function evaluateRegion(db, { region, asOf, revision, limit, facilityIds, overrides, accessible, catalogOverride, signal }) {
  const compiled = compileCatalog(catalogOverride ?? catalogAt(db, region, asOf, revision));
  const acc = createAccumulator(compiled, { limit, region, asOf, revision });
  const totals = sweep(db, { region, asOf, revision, facilityIds, overrides, accessible,
    catalogs: [compiled], signal },
  (target, [evaluation]) => absorbFacility(acc, target, evaluation),
  (target, [evaluation]) => absorbEquipment(acc, target, evaluation));
  const summary = summarize(acc, totals);
  return {
    region, asOf, revision,
    catalog: compiled.descriptor,
    facilities: acc.facilities,
    equipment: acc.equipment,
    cohorts: summary.cohorts,
    minCohortSize: MIN_COHORT,
    belowMinimum: summary.belowMinimum,
    warnings: acc.warnings,
    warningsTotal: acc.warningsTotal,
    invalidAssignments: acc.invalid,
    invalidAssignmentsTotal: acc.invalidTotal,
    coverage: summary.coverage,
    totals: summary.totals,
    digest: summary.digest,
  };
}

// Paired evaluation: one pass over the scope with the before and the after
// catalog, so preview impact is exact at network scale instead of being
// inferred from whatever slice the page happened to show.
export function compareRegion(db, { region, asOf, revision, limit, facilityIds, overrides, beforeCatalog, afterCatalog, signal }) {
  const beforeCompiled = compileCatalog(beforeCatalog);
  const afterCompiled = compileCatalog(afterCatalog);
  const before = createAccumulator(beforeCompiled, { limit, region, asOf, revision });
  const after = createAccumulator(afterCompiled, { limit, region, asOf, revision });
  const totals = sweep(db, { region, asOf, revision, facilityIds, overrides, accessible: null,
    catalogs: [beforeCompiled, afterCompiled], signal },
  (target, [prior, next]) => {
    absorbFacility(before, target, prior);
    absorbFacility(after, target, next);
    if ((prior.cohortKey ?? null) !== (next.cohortKey ?? null)) {
      after.migrationTotal += 1;
      if (after.migration.length < SAMPLE_LIMIT) {
        after.migration.push({ facilityId: target.id, from: prior.cohortKey ?? null, to: next.cohortKey ?? null });
      }
    }
    for (const entry of afterCompiled.derivedEntries) {
      const previous = prior.values[entry.key];
      const current = next.values[entry.key];
      if (!previous || previous.status !== 'ok' || !current || current.status !== 'ok' || previous.value !== current.value) {
        after.changed.set(entry.key, (after.changed.get(entry.key) ?? 0) + 1);
      }
      if (current?.status === 'no_basis') after.noBasis.set(entry.key, (after.noBasis.get(entry.key) ?? 0) + 1);
    }
  },
  (target, [prior, next]) => {
    absorbEquipment(before, target, prior);
    absorbEquipment(after, target, next);
  });
  const beforeSummary = summarize(before, totals);
  const afterSummary = summarize(after, totals);
  const changedValues = {};
  for (const entry of afterCompiled.derivedEntries) {
    changedValues[entry.key] = { changed: after.changed.get(entry.key) ?? 0, noBasis: after.noBasis.get(entry.key) ?? 0 };
  }
  return {
    catalog: afterCompiled.descriptor,
    facilities: after.facilities,
    equipment: after.equipment,
    before: { digest: beforeSummary.digest, cohorts: beforeSummary.cohorts, belowMinimum: beforeSummary.belowMinimum,
      totals: beforeSummary.totals, coverage: beforeSummary.coverage },
    after: { digest: afterSummary.digest, cohorts: afterSummary.cohorts, belowMinimum: afterSummary.belowMinimum,
      totals: afterSummary.totals, coverage: afterSummary.coverage },
    impact: {
      cohortMigration: after.migration,
      cohortMigrationTotal: after.migrationTotal,
      cohortsBefore: beforeSummary.cohorts,
      cohortsAfter: afterSummary.cohorts,
      belowMinimumBefore: beforeSummary.belowMinimum,
      belowMinimumAfter: afterSummary.belowMinimum,
      changedValues,
      invalidAssignments: after.invalid,
      invalidAssignmentsTotal: after.invalidTotal,
      invalidByKey: Object.fromEntries(after.invalidByKey),
      warnings: after.warnings,
      warningsTotal: after.warningsTotal,
    },
    coverage: afterSummary.coverage,
  };
}
