// Reference persistence and revision-scoped read models.
//
// The schema is additive and idempotent. Published versions and issued
// evaluations are immutable at the SQL level; closures and archive dates live
// in separate append-only tables so an as-of evaluation stays reproducible.
// Reads here always honour a (revision, asOf) pair: a later publication must
// not rewrite what an earlier revision saw.

import { activeGrants, scopeMatches } from '../auth.js';
import { getMeta, parseJson } from '../db.js';
import { notFoundError, nowIso, requireInteger, requireIsoDate } from '../util.js';

export function migrate(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS reference_drafts (
  id TEXT PRIMARY KEY,
  region TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  definition_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  preview_hash TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(region, key, version)
) STRICT;
CREATE INDEX IF NOT EXISTS reference_drafts_key ON reference_drafts(region, key, state);

CREATE TABLE IF NOT EXISTS reference_versions (
  id TEXT PRIMARY KEY,
  region TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  definition_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  approver_id TEXT,
  preview_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  published_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE(region, key, version)
) STRICT;
CREATE INDEX IF NOT EXISTS reference_versions_key ON reference_versions(region, key, state);

CREATE TABLE IF NOT EXISTS reference_closures (
  predecessor_id TEXT PRIMARY KEY REFERENCES reference_versions(id),
  successor_id TEXT NOT NULL UNIQUE REFERENCES reference_versions(id),
  effective_to TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS reference_archives (
  version_id TEXT PRIMARY KEY REFERENCES reference_versions(id),
  effective_to TEXT NOT NULL,
  reason TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS reference_assignments (
  id TEXT PRIMARY KEY,
  region TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  key TEXT NOT NULL,
  version_id TEXT NOT NULL REFERENCES reference_versions(id),
  scalar TEXT NOT NULL,
  value_json TEXT NOT NULL,
  unit TEXT,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  reason TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS reference_assignments_target ON reference_assignments(target_kind, target_id, key);
CREATE INDEX IF NOT EXISTS reference_assignments_region ON reference_assignments(region, key);

CREATE TABLE IF NOT EXISTS reference_evaluations (
  id TEXT PRIMARY KEY,
  region TEXT NOT NULL,
  as_of TEXT NOT NULL,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS reference_evaluations_region ON reference_evaluations(region, as_of);

CREATE TRIGGER IF NOT EXISTS reference_version_immutable_update BEFORE UPDATE ON reference_versions
BEGIN SELECT RAISE(ABORT,'published reference versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS reference_version_immutable_delete BEFORE DELETE ON reference_versions
BEGIN SELECT RAISE(ABORT,'published reference versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS reference_evaluation_immutable_update BEFORE UPDATE ON reference_evaluations
BEGIN SELECT RAISE(ABORT,'issued reference evaluations are immutable'); END;
CREATE TRIGGER IF NOT EXISTS reference_evaluation_immutable_delete BEFORE DELETE ON reference_evaluations
BEGIN SELECT RAISE(ABORT,'issued reference evaluations are immutable'); END;
`);
}

// ---------------------------------------------------------------------------
// Revision clock
// ---------------------------------------------------------------------------

export function revisionNow(db) {
  return Number(getMeta(db, 'commitSeq', '0'));
}

export function clockDate(db) {
  return getMeta(db, 'demoClock', nowIso()).slice(0, 10);
}

export function parseAsOf(value, db) {
  return value === undefined || value === null ? clockDate(db) : requireIsoDate(value, 'asOf');
}

export function parseRevision(value, db) {
  const current = revisionNow(db);
  if (value === undefined || value === null) return current;
  return requireInteger(Number(value), 'revision', { min: 0, max: current });
}

// ---------------------------------------------------------------------------
// Publications and drafts
// ---------------------------------------------------------------------------

export function versionRows(db, region, revision) {
  return db.prepare(`SELECT v.*,
      c.effective_to AS closed_to, c.successor_id, c.event_id AS closure_event_id,
      a.effective_to AS archived_to, a.reason AS archive_reason, a.event_id AS archive_event_id
    FROM reference_versions v
    LEFT JOIN reference_closures c ON c.predecessor_id=v.id AND c.seq<=?
    LEFT JOIN reference_archives a ON a.version_id=v.id AND a.seq<=?
    WHERE v.region=? AND v.seq<=?
    ORDER BY v.key, v.version`).all(revision, revision, region, revision)
    .map((row) => ({ ...row, effective_to_effective: row.closed_to ?? row.archived_to ?? row.effective_to }));
}

export function catalogAt(db, region, asOf, revision) {
  const map = new Map();
  for (const row of versionRows(db, region, revision)) {
    if (row.state !== 'published') continue;
    if (row.effective_from > asOf) continue;
    if (row.effective_to_effective && asOf >= row.effective_to_effective) continue;
    const existing = map.get(row.key);
    if (!existing || existing.effective_from < row.effective_from ||
        (existing.effective_from === row.effective_from && existing.version < row.version)) {
      map.set(row.key, row);
    }
  }
  return map;
}

export function draftRows(db, region) {
  return db.prepare('SELECT * FROM reference_drafts WHERE region=? AND state=? ORDER BY created_at, id')
    .all(region, 'draft');
}

export function loadDraft(db, region, draftId) {
  const draft = db.prepare('SELECT * FROM reference_drafts WHERE id=? AND region=?').get(draftId, region);
  if (!draft) throw notFoundError('unknown reference draft');
  return draft;
}

export function priorPublishedDefinition(db, region, key) {
  const row = db.prepare('SELECT definition_json FROM reference_versions WHERE region=? AND key=? ORDER BY version DESC LIMIT 1')
    .get(region, key);
  return row ? parseJson(row.definition_json, {}) : null;
}

export function eventIds(db, id) {
  return db.prepare('SELECT id FROM events WHERE entity_id=? ORDER BY seq,ordinal').all(id).map((row) => row.id);
}

// ---------------------------------------------------------------------------
// Target snapshots
// ---------------------------------------------------------------------------

// Facility versions are mutable in the legacy lifecycle: publishing a successor
// rewrites the predecessor's effective_to. A true as-of revision therefore
// reconstructs the publication state from facility_version_publications (seq)
// instead of trusting the current row. Seeded published versions have no
// publication row and are treated as published from the seed revision.
export function facilitySnapshot(db, region, asOf, { facilityIds, revision }) {
  const rows = db.prepare(`SELECT f.id, f.region, v.id AS version_id, v.name, v.area_m2, v.floors, v.version,
      v.effective_from, v.effective_to, v.state, v.seq,
      p.seq AS published_seq,
      successor.effective_from AS successor_from, successor.seq AS successor_seq,
      later.seq AS later_seq
    FROM facilities f
    JOIN facility_versions v ON v.facility_id=f.id
    LEFT JOIN facility_version_publications p ON p.version_id=v.id
    LEFT JOIN facility_version_publications sp ON sp.previous_id=v.id AND sp.seq<=?
    LEFT JOIN facility_versions successor ON successor.id=sp.version_id
    LEFT JOIN facility_version_publications later ON later.previous_id=v.id AND later.seq>?
    WHERE f.region=? AND v.seq<=?
    ORDER BY f.id, v.version DESC`).all(revision, revision, region, revision);
  const byId = new Map();
  for (const row of rows) {
    const publishedAtRevision = row.published_seq !== null && row.published_seq !== undefined
      ? row.published_seq <= revision
      : row.state === 'published';
    if (!publishedAtRevision) continue;
    const effectiveTo = row.successor_seq !== null && row.successor_seq !== undefined
      ? row.successor_from
      : row.later_seq !== null && row.later_seq !== undefined ? null : row.effective_to;
    if (row.effective_from > asOf) continue;
    if (effectiveTo && asOf >= effectiveTo) continue;
    const existing = byId.get(row.id);
    if (!existing || existing.version < row.version) {
      byId.set(row.id, { id: row.id, name: row.name, region: row.region, areaM2: row.area_m2,
        floors: row.floors, facilityVersion: row.version });
    }
  }
  let list = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  if (facilityIds) {
    const wanted = new Set(facilityIds);
    list = list.filter((row) => wanted.has(row.id));
  }
  return list;
}

export function equipmentSnapshot(db, region, { facilityIds, revision }) {
  const rows = db.prepare(`SELECT e.id, e.facility_id, f.region, e.version
    FROM equipment e JOIN facilities f ON f.id=e.facility_id
    WHERE f.region=? AND e.seq<=? ORDER BY e.id`).all(region, revision);
  const wanted = facilityIds ? new Set(facilityIds) : null;
  const list = wanted ? rows.filter((row) => wanted.has(row.facility_id)) : rows;
  return list.map((row) => ({ id: row.id, facilityId: row.facility_id, region: row.region, equipmentVersion: row.version }));
}

export function accessibleFacilityIds(db, user, region) {
  if (user.region !== region) return new Set();
  const grants = activeGrants(db, user.id);
  return new Set(db.prepare('SELECT id FROM facilities WHERE region=?').all(region)
    .filter((facility) => grants.some((grant) => scopeMatches(grant.scope, { region, facilityId: facility.id })))
    .map((facility) => facility.id));
}

export function assignmentsAt(db, region, asOf, revision) {
  const rows = db.prepare(`SELECT * FROM reference_assignments
    WHERE region=? AND seq<=? AND effective_from<=? AND (effective_to IS NULL OR effective_to>?)
    ORDER BY target_kind, target_id, key, effective_from, seq`).all(region, revision, asOf, asOf);
  const map = new Map();
  for (const row of rows) {
    const id = `${row.target_kind}\u0000${row.target_id}\u0000${row.key}`;
    const existing = map.get(id);
    if (!existing || existing.effective_from < row.effective_from ||
        (existing.effective_from === row.effective_from && existing.seq < row.seq)) map.set(id, row);
  }
  return map;
}
