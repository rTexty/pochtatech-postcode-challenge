import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { conflictError, fixedClockNow, nowIso, randomId, sha256 } from './util.js';

export function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  migrateApprovalHistory(db);
  return db;
}

export function migrate(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  login TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  region TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  capability TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  revoked_at TEXT,
  revoked_reason TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS grants_user ON grants(user_id, capability);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  csrf_hash TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  ip TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS login_failures (
  login TEXT NOT NULL,
  ip TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS facilities (
  id TEXT PRIMARY KEY,
  region TEXT NOT NULL,
  type_key TEXT NOT NULL,
  status TEXT NOT NULL,
  current_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS facilities_region_type ON facilities(region, type_key);

CREATE TABLE IF NOT EXISTS facility_versions (
  id TEXT PRIMARY KEY,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  climate_band TEXT NOT NULL,
  type_version_id TEXT NOT NULL,
  address TEXT NOT NULL,
  area_m2 TEXT NOT NULL,
  floors INTEGER NOT NULL,
  hours_json TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  responsible_json TEXT NOT NULL,
  photo_id TEXT,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  state TEXT NOT NULL,
  reason TEXT,
  actor_id TEXT NOT NULL,
  approver_id TEXT,
  custom_values_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  supersedes_version INTEGER,
  UNIQUE(facility_id, version)
) STRICT;

CREATE TABLE IF NOT EXISTS visitors (
  id TEXT PRIMARY KEY,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  period_from TEXT NOT NULL,
  period_to TEXT NOT NULL,
  count INTEGER,
  reason TEXT,
  evidence_json TEXT NOT NULL,
  version INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS visitors_facility_period ON visitors(facility_id, period_from, period_to);

CREATE TABLE IF NOT EXISTS facility_version_publications (
  version_id TEXT PRIMARY KEY REFERENCES facility_versions(id),
  previous_id TEXT UNIQUE REFERENCES facility_versions(id),
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS config_drafts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  label TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  definition_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  preview_hash TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS config_versions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  label TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  definition_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  approver_id TEXT,
  preview_hash TEXT,
  created_at TEXT NOT NULL,
  published_at TEXT,
  retired_at TEXT,
  seq INTEGER NOT NULL,
  UNIQUE(kind, key, version)
) STRICT;
CREATE INDEX IF NOT EXISTS config_versions_key ON config_versions(kind, key, state);

CREATE TABLE IF NOT EXISTS equipment (
  id TEXT PRIMARY KEY,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  type_version_id TEXT NOT NULL,
  custom_values_json TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS equipment_facility ON equipment(facility_id);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  resource TEXT NOT NULL,
  supplier TEXT NOT NULL,
  contract TEXT NOT NULL,
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS accounts_facility_resource ON accounts(facility_id, resource);

CREATE TABLE IF NOT EXISTS terms_versions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL,
  version INTEGER NOT NULL,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  evidence_json TEXT NOT NULL,
  terms_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  approver_id TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE(account_id, kind, version)
) STRICT;

CREATE TABLE IF NOT EXISTS meters (
  id TEXT PRIMARY KEY,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  account_id TEXT REFERENCES accounts(id),
  resource TEXT NOT NULL,
  register TEXT NOT NULL,
  unit TEXT NOT NULL,
  boundary TEXT NOT NULL,
  verification_due TEXT,
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS meters_facility ON meters(facility_id, resource);

CREATE TABLE IF NOT EXISTS meter_segments (
  id TEXT PRIMARY KEY,
  meter_id TEXT NOT NULL REFERENCES meters(id),
  from_instant TEXT NOT NULL,
  to_instant TEXT,
  factor TEXT NOT NULL,
  rollover_modulus TEXT,
  closing_evidence_id TEXT,
  opening_evidence_id TEXT,
  state TEXT NOT NULL,
  version INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS meter_segment_changes (
  segment_id TEXT PRIMARY KEY REFERENCES meter_segments(id),
  previous_id TEXT UNIQUE REFERENCES meter_segments(id),
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS readings (
  id TEXT PRIMARY KEY,
  meter_id TEXT NOT NULL REFERENCES meters(id),
  register TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  value TEXT NOT NULL,
  unit TEXT NOT NULL,
  source TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  status TEXT NOT NULL,
  hold_code TEXT,
  actor_id TEXT NOT NULL,
  supersedes_id TEXT,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_live_reading ON readings(meter_id, register, observed_at) WHERE status = 'accepted';
CREATE INDEX IF NOT EXISTS readings_meter_time ON readings(meter_id, register, observed_at);

CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  digest TEXT NOT NULL,
  csv_text TEXT NOT NULL,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  version INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  committed_at TEXT,
  counts_json TEXT,
  receipt_json TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS import_rows (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES import_batches(id),
  row_index INTEGER NOT NULL,
  meter_id TEXT NOT NULL,
  register TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  value TEXT NOT NULL,
  unit TEXT NOT NULL,
  state TEXT NOT NULL,
  errors_json TEXT NOT NULL,
  reading_id TEXT,
  UNIQUE(batch_id, row_index)
) STRICT;

CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  period_from TEXT NOT NULL,
  period_to TEXT NOT NULL,
  invoice_number TEXT NOT NULL,
  evidence_id TEXT,
  status TEXT NOT NULL,
  version INTEGER NOT NULL,
  received_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE(account_id, period_from, period_to, invoice_number)
) STRICT;

CREATE TABLE IF NOT EXISTS invoice_lines (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  line_key TEXT NOT NULL,
  quantity TEXT NOT NULL,
  unit TEXT NOT NULL,
  amount_k INTEGER NOT NULL,
  interval_refs_json TEXT NOT NULL,
  prior_corrections_json TEXT NOT NULL,
  component TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(invoice_id, line_key)
) STRICT;

CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  account_id TEXT REFERENCES accounts(id),
  invoice_id TEXT REFERENCES invoices(id),
  compare_invoice_id TEXT REFERENCES invoices(id),
  resource TEXT NOT NULL,
  period_from TEXT NOT NULL,
  period_to TEXT NOT NULL,
  status TEXT NOT NULL,
  disposition TEXT,
  payer TEXT NOT NULL,
  delta_k INTEGER,
  buckets_json TEXT NOT NULL,
  candidates_json TEXT NOT NULL,
  owner_id TEXT,
  due_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS case_revision_facts (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  version INTEGER NOT NULL,
  buckets_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS adjustments (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  case_id TEXT REFERENCES cases(id),
  invoice_line_id TEXT NOT NULL REFERENCES invoice_lines(id),
  payer TEXT NOT NULL,
  amount_k INTEGER NOT NULL,
  evidence_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  reverses_entry_id TEXT,
  state TEXT NOT NULL,
  dispute_reason TEXT,
  maker_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  adjustment_id TEXT NOT NULL REFERENCES adjustments(id),
  evidence_json TEXT NOT NULL,
  checker_id TEXT NOT NULL,
  pin_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS approvals_adjustment ON approvals(adjustment_id,seq);

CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  adjustment_id TEXT REFERENCES adjustments(id),
  approval_id TEXT REFERENCES approvals(id),
  invoice_line_id TEXT NOT NULL REFERENCES invoice_lines(id),
  account_id TEXT NOT NULL,
  period_from TEXT NOT NULL,
  period_to TEXT NOT NULL,
  payer TEXT NOT NULL,
  amount_k INTEGER NOT NULL,
  reverses_entry_id TEXT REFERENCES entries(id),
  posted_at TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  document_identity TEXT NOT NULL,
  issuer_id TEXT NOT NULL,
  document_number TEXT NOT NULL,
  document_version TEXT NOT NULL,
  document_line_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE(document_identity),
  UNIQUE(adjustment_id)
) STRICT;
CREATE INDEX IF NOT EXISTS entries_line_payer ON entries(invoice_line_id, payer);
CREATE INDEX IF NOT EXISTS entries_original ON entries(reverses_entry_id);

CREATE TABLE IF NOT EXISTS costs (
  id TEXT PRIMARY KEY,
  payer TEXT NOT NULL,
  amount_k INTEGER NOT NULL,
  evidence_id TEXT,
  group_key TEXT,
  account_id TEXT,
  period_from TEXT,
  period_to TEXT,
  kind TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  parent_kind TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  date TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes BLOB NOT NULL,
  digest TEXT NOT NULL,
  signer TEXT,
  document_ref TEXT,
  scope_json TEXT NOT NULL,
  claims_json TEXT NOT NULL,
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS work (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  type_version_id TEXT NOT NULL,
  equipment_id TEXT REFERENCES equipment(id),
  case_id TEXT REFERENCES cases(id),
  team_id TEXT NOT NULL,
  assignee_id TEXT REFERENCES users(id),
  scheduled_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  skill TEXT NOT NULL,
  mandatory_reason TEXT,
  custom_values_json TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS work_team_due ON work(team_id, due_at);
CREATE INDEX IF NOT EXISTS work_slot ON work(team_id, assignee_id, scheduled_at);

CREATE TABLE IF NOT EXISTS work_events (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES work(id),
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  at TEXT NOT NULL,
  reason TEXT,
  evidence_json TEXT NOT NULL,
  details_json TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS verifications (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES work(id),
  frozen_json TEXT NOT NULL,
  state TEXT NOT NULL,
  effect_mean TEXT,
  lower TEXT,
  upper TEXT,
  materiality TEXT NOT NULL,
  mde_json TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  format TEXT NOT NULL,
  context_json TEXT NOT NULL,
  target_id TEXT,
  revision INTEGER NOT NULL,
  as_of TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  artifact BLOB NOT NULL,
  sha256 TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  fixture_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS operations (
  operation_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  entity_version INTEGER NOT NULL,
  actor_id TEXT,
  grant TEXT,
  operation_id TEXT,
  scope_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  UNIQUE(seq, ordinal)
) STRICT;
CREATE INDEX IF NOT EXISTS events_entity ON events(entity_id, seq);
CREATE INDEX IF NOT EXISTS events_type ON events(type, seq);

CREATE TABLE IF NOT EXISTS finance_claim_caps (
  invoice_line_id TEXT NOT NULL REFERENCES invoice_lines(id),
  payer TEXT NOT NULL,
  cap_k INTEGER NOT NULL,
  PRIMARY KEY (invoice_line_id,payer)
) STRICT;

CREATE TRIGGER IF NOT EXISTS ledger_entry_immutable_update BEFORE UPDATE ON entries
BEGIN SELECT RAISE(ABORT,'posted ledger entries are immutable'); END;
CREATE TRIGGER IF NOT EXISTS ledger_entry_immutable_delete BEFORE DELETE ON entries
BEGIN SELECT RAISE(ABORT,'posted ledger entries are immutable'); END;

CREATE TABLE IF NOT EXISTS verification_protocols (
  work_id TEXT PRIMARY KEY REFERENCES work(id),
  evidence_id TEXT NOT NULL REFERENCES evidence(id),
  protocol_json TEXT NOT NULL,
  observations_json TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS measurement_instruments (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence(id),
  work_id TEXT NOT NULL REFERENCES work(id),
  digest TEXT NOT NULL UNIQUE,
  document_key TEXT NOT NULL UNIQUE
) STRICT;
CREATE INDEX IF NOT EXISTS measurement_instruments_work ON measurement_instruments(work_id);

CREATE TABLE IF NOT EXISTS measurement_sources (
  source_key TEXT PRIMARY KEY,
  evidence_id TEXT NOT NULL REFERENCES evidence(id)
) STRICT;

CREATE TABLE IF NOT EXISTS case_revisions (
  case_id TEXT NOT NULL REFERENCES cases(id),
  version INTEGER NOT NULL,
  as_of TEXT NOT NULL,
  seq INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  PRIMARY KEY(case_id,version)
) STRICT;

CREATE TABLE IF NOT EXISTS case_referrals (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  recipient_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL REFERENCES evidence(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS network_facts (
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  period_from TEXT NOT NULL,
  period_to TEXT NOT NULL,
  resource TEXT NOT NULL,
  quantity TEXT,
  unit TEXT NOT NULL,
  payable_k INTEGER,
  visitors INTEGER,
  area_m2 TEXT,
  applicable INTEGER NOT NULL,
  valid INTEGER NOT NULL,
  exclusion_reasons_json TEXT NOT NULL,
  synthetic INTEGER NOT NULL,
  PRIMARY KEY(facility_id, period_from, period_to, resource)
) STRICT;

CREATE TABLE IF NOT EXISTS meter_retirements (
  meter_id TEXT PRIMARY KEY REFERENCES meters(id),
  segment_id TEXT UNIQUE REFERENCES meter_segments(id),
  effective_at TEXT NOT NULL,
  effective_date TEXT NOT NULL,
  final_reading_id TEXT REFERENCES readings(id),
  final_observed_at TEXT,
  final_value TEXT,
  evidence_id TEXT UNIQUE REFERENCES evidence(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  version INTEGER NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  seq INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS config_closures (
  predecessor_id TEXT PRIMARY KEY REFERENCES config_versions(id),
  successor_id TEXT NOT NULL UNIQUE REFERENCES config_versions(id),
  effective_to TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  seq INTEGER NOT NULL
) STRICT;

CREATE VIEW IF NOT EXISTS config_effective_versions AS
  SELECT v.id,v.kind,v.key,v.version,v.state,v.effective_from,v.definition_json,
    COALESCE(c.effective_to,v.effective_to) AS effective_to
  FROM config_versions v LEFT JOIN config_closures c ON c.predecessor_id=v.id;

`);
}

function migrateApprovalHistory(db) {
  const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE name='approvals'").get().sql;
  if (!schema.includes('UNIQUE(adjustment_id)')) return;
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE approvals_history (
        id TEXT PRIMARY KEY, adjustment_id TEXT NOT NULL REFERENCES adjustments(id),
        evidence_json TEXT NOT NULL, checker_id TEXT NOT NULL, pin_json TEXT NOT NULL,
        created_at TEXT NOT NULL, seq INTEGER NOT NULL
      ) STRICT;
      INSERT INTO approvals_history SELECT * FROM approvals;
      DROP TABLE approvals;
      ALTER TABLE approvals_history RENAME TO approvals;
      CREATE INDEX approvals_adjustment ON approvals(adjustment_id,seq);
    `);
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('approval migration violates foreign keys');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
  }
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  return row ? row.value : fallback;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
}

export function nextSeq(db) {
  const current = Number(getMeta(db, 'commitSeq', '0'));
  const next = current + 1;
  setMeta(db, 'commitSeq', String(next));
  return next;
}

export function beginImmediate(db) {
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    if (![5, 6].includes(error.errcode & 255)) throw error;
    const busy = new Error('database is busy; retry the same operation');
    busy.status = 503;
    busy.code = 'database_busy';
    throw busy;
  }
}

export function commandTx(db, command, callback) {
  beginImmediate(db);
  const events = [];
  let committed = false;
  try {
    command.authorize?.();
    if (command.operationId) {
      const existing = findOperation(db, command.operationId);
      if (existing) {
        if (existing.fingerprint !== command.fingerprint) throw conflictError('operationId', 'same operation id carries a different payload', 'idempotency_conflict');
        db.exec('COMMIT');
        committed = true;
        return existing.receipt;
      }
    }
    const seq = nextSeq(db);
    const at = fixedClockNow(db);
    const ctx = {
      seq,
      at,
      emit({ id = null, type, entityId, entityVersion = 0, actorId = null, grant = null, scope = {}, payload = {} }) {
        const ordinal = events.length + 1;
        const eventId = id || `evt-${seq}-${ordinal}`;
        events.push({
          id: eventId,
          seq,
          ordinal,
          at,
          type,
          entityId,
          entityVersion,
          actorId,
          grant,
          operationId: command?.operationId || null,
          scope,
          payload,
        });
        return eventId;
      },
    };
    const out = callback(ctx);
    const receipt = {
      operationId: command.operationId,
      entityId: out.entityId,
      version: out.version,
      result: out.result ?? null,
      eventIds: events.map((event) => event.id),
    };
    if (command.operationId) {
      db.prepare('INSERT INTO operations(operation_id,fingerprint,receipt_json,entity_id,actor_id,created_at,seq) VALUES(?,?,?,?,?,?,?)')
        .run(command.operationId, command.fingerprint, JSON.stringify(receipt), out.entityId, command.actorId, nowIso(), seq);
    }
    const insertEvent = db.prepare(`INSERT INTO events(id,seq,ordinal,at,type,entity_id,entity_version,actor_id,grant,operation_id,scope_json,payload_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const event of events) {
      insertEvent.run(
        event.id,
        event.seq,
        event.ordinal,
        event.at,
        event.type,
        event.entityId,
        event.entityVersion,
        event.actorId,
        event.grant,
        event.operationId,
        JSON.stringify(event.scope),
        JSON.stringify(event.payload),
      );
    }
    db.exec('COMMIT');
    committed = true;
    return receipt;
  } finally {
    if (!committed) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    }
  }
}

export function readTx(db, callback) {
  db.exec('BEGIN');
  try {
    const out = callback();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export function appendDenial(db, { actorId = null, route, reason, scope = {}, capability = null }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      beginImmediate(db);
      const seq = nextSeq(db);
      const id = randomId('evt-denied');
      db.prepare(`INSERT INTO events(id,seq,ordinal,at,type,entity_id,entity_version,actor_id,grant,operation_id,scope_json,payload_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, seq, 1, fixedClockNow(db), 'access.denied', route, 0, actorId, capability, null, JSON.stringify(scope), JSON.stringify({ attemptedRoute: route, reason }));
      db.exec('COMMIT');
      return id;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      if (!String(err.message).includes('database is locked')) throw err;
    }
  }
  return null;
}

export function findOperation(db, operationId) {
  const row = db.prepare('SELECT receipt_json,fingerprint FROM operations WHERE operation_id=?').get(operationId);
  return row ? { receipt: JSON.parse(row.receipt_json), fingerprint: row.fingerprint } : null;
}

export function parseJson(text, fallback = null) {
  if (text === null || text === undefined) return fallback;
  return JSON.parse(text);
}

export function rowVersion(db, table, id) {
  const row = db.prepare(`SELECT version FROM ${table} WHERE id=?`).get(id);
  return row?.version ?? null;
}

export function digestFile(buf) {
  return sha256(buf);
}
