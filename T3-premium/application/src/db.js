import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { CORPORATE_SCHEMA_SQL } from './corporate/schema.js';
import { BILLING_SCHEMA_SQL } from './billing/schema.js';
import { CONSUMER_SCHEMA_SQL } from './consumer/schema.js';

export const DEFAULT_DB_PATH = path.resolve(process.cwd(), 'data', 't3.sqlite');

export function resolveDbPath() {
  return process.env.T3_DB_PATH ? path.resolve(process.env.T3_DB_PATH) : DEFAULT_DB_PATH;
}

export function openDatabase(dbPath = resolveDbPath()) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}

const BASELINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS clock_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS household (
  id TEXT PRIMARY KEY,
  displayKey TEXT NOT NULL,
  quotaEpochStart INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS firm (
  id TEXT PRIMARY KEY,
  displayKey TEXT NOT NULL,
  contractFlag TEXT NOT NULL CHECK (contractFlag IN ('covered','absent','unknown')),
  verificationRef TEXT NOT NULL,
  quotaEpochStart INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS actor (
  id TEXT PRIMARY KEY,
  fixtureKey TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('household','firm_owner','firm_operator','firm_finance','post_admin')),
  householdId TEXT REFERENCES household(id) ON DELETE RESTRICT,
  firmId TEXT REFERENCES firm(id) ON DELETE RESTRICT,
  displayLabel TEXT NOT NULL,
  CHECK ((role = 'household' AND householdId IS NOT NULL AND firmId IS NULL) OR (role != 'household' AND householdId IS NULL))
) STRICT;

CREATE TABLE IF NOT EXISTS firm_seat (
  actorId TEXT PRIMARY KEY REFERENCES actor(id) ON DELETE RESTRICT,
  firmId TEXT NOT NULL REFERENCES firm(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('firm_owner','firm_operator','firm_finance')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1))
) STRICT;

CREATE TABLE IF NOT EXISTS session (
  idHash TEXT PRIMARY KEY,
  actorId TEXT REFERENCES actor(id) ON DELETE RESTRICT,
  csrfHash TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  createdAt INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS branch (
  id TEXT PRIMARY KEY,
  territory TEXT NOT NULL,
  city TEXT NOT NULL,
  coverageStatus TEXT NOT NULL CHECK (coverageStatus IN ('verified','unknown','unsupported')),
  rightsStatus TEXT NOT NULL CHECK (rightsStatus IN ('verified','unknown','denied')),
  slackStatus TEXT NOT NULL CHECK (slackStatus IN ('verified','unknown','full')),
  capacityProvenance TEXT NOT NULL,
  validFrom INTEGER NOT NULL,
  validTo INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS location (
  id TEXT PRIMARY KEY,
  branchId TEXT NOT NULL REFERENCES branch(id) ON DELETE RESTRICT,
  label TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  collectionLimit INTEGER NOT NULL CHECK (collectionLimit >= 0),
  termsVersion TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS firm_location (
  firmId TEXT NOT NULL REFERENCES firm(id) ON DELETE RESTRICT,
  locationId TEXT NOT NULL REFERENCES location(id) ON DELETE RESTRICT,
  authorized INTEGER NOT NULL CHECK (authorized IN (0,1)),
  PRIMARY KEY (firmId, locationId)
) STRICT;

CREATE TABLE IF NOT EXISTS firm_actor_location (
  firmId TEXT NOT NULL REFERENCES firm(id) ON DELETE RESTRICT,
  actorId TEXT NOT NULL REFERENCES actor(id) ON DELETE RESTRICT,
  locationId TEXT NOT NULL REFERENCES location(id) ON DELETE RESTRICT,
  PRIMARY KEY (firmId, actorId, locationId)
) STRICT;

CREATE TABLE IF NOT EXISTS household_recipient (
  id TEXT PRIMARY KEY,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  label TEXT NOT NULL,
  UNIQUE (householdId, id)
) STRICT;

CREATE TABLE IF NOT EXISTS parcel (
  id TEXT PRIMARY KEY,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  recipientId TEXT NOT NULL REFERENCES household_recipient(id) ON DELETE RESTRICT,
  status TEXT NOT NULL,
  branchId TEXT NOT NULL REFERENCES branch(id) ON DELETE RESTRICT,
  storageEndsAt INTEGER NOT NULL,
  eligibleExtensionDays INTEGER NOT NULL,
  undoAvailable INTEGER NOT NULL CHECK (undoAvailable IN (0,1)),
  timeline TEXT NOT NULL,
  FOREIGN KEY (householdId, recipientId) REFERENCES household_recipient(householdId, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE IF NOT EXISTS slot (
  id TEXT PRIMARY KEY,
  branchId TEXT NOT NULL REFERENCES branch(id) ON DELETE RESTRICT,
  startAt INTEGER NOT NULL,
  endAt INTEGER NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity >= 0),
  planScope TEXT NOT NULL CHECK (planScope IN ('home','business','both')),
  cutoffAt INTEGER NOT NULL,
  UNIQUE (branchId, startAt, endAt),
  CHECK (startAt < endAt)
) STRICT;

CREATE TABLE IF NOT EXISTS price_book (
  version TEXT PRIMARY KEY,
  effectiveAt INTEGER NOT NULL,
  publishedAt INTEGER NOT NULL,
  termsVersion TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','active','superseded')),
  actorId TEXT REFERENCES actor(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE IF NOT EXISTS price_row (
  id TEXT NOT NULL,
  version TEXT NOT NULL REFERENCES price_book(version) ON DELETE RESTRICT,
  service TEXT NOT NULL,
  source TEXT NOT NULL,
  effectiveFrom INTEGER NOT NULL,
  effectiveTo INTEGER,
  territory TEXT NOT NULL,
  vatBasis TEXT NOT NULL,
  minItems INTEGER NOT NULL,
  maxItems INTEGER NOT NULL,
  amountKop INTEGER NOT NULL,
  evidence TEXT NOT NULL,
  assumptionClass TEXT NOT NULL CHECK (assumptionClass IN ('verified','design','assumption','synthetic')),
  scope TEXT NOT NULL,
  PRIMARY KEY (id, version)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS unique_collection_band ON price_row(version,service,territory,minItems,maxItems,effectiveFrom) WHERE service='collection';

CREATE TABLE IF NOT EXISTS quote (
  id TEXT PRIMARY KEY,
  ownerKey TEXT NOT NULL,
  actorId TEXT REFERENCES actor(id) ON DELETE RESTRICT,
  plan TEXT NOT NULL CHECK (plan IN ('home','business')),
  version TEXT NOT NULL REFERENCES price_book(version) ON DELETE RESTRICT,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  inputCanonical TEXT NOT NULL,
  inputHash TEXT NOT NULL,
  outputJson TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('buy','decline','conditional','stale')),
  consumedAt INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS quote_owner_idx ON quote(ownerKey, plan, createdAt);

CREATE TABLE IF NOT EXISTS terms_acceptance (
  id TEXT PRIMARY KEY,
  actorId TEXT NOT NULL REFERENCES actor(id) ON DELETE RESTRICT,
  termsVersion TEXT NOT NULL,
  quoteId TEXT REFERENCES quote(id) ON DELETE RESTRICT,
  acceptedAt INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS subscription (
  id TEXT PRIMARY KEY,
  ownerId TEXT NOT NULL,
  ownerType TEXT NOT NULL CHECK (ownerType IN ('household','firm')),
  plan TEXT NOT NULL CHECK (plan IN ('home','business')),
  version TEXT NOT NULL REFERENCES price_book(version) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('active','paused','grace','expired','canceled','withdrawn')),
  originalAnniversaryDay INTEGER NOT NULL,
  startAt INTEGER NOT NULL,
  nextDueAt INTEGER NOT NULL,
  cancelAt INTEGER,
  pauseLength INTEGER,
  pauseStartOrdinal INTEGER,
  pauseOrdinals TEXT NOT NULL DEFAULT '[]',
  recurringConsent INTEGER NOT NULL CHECK (recurringConsent IN (0,1)),
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS subscription_owner_idx ON subscription(ownerId, ownerType, plan, status);

CREATE TABLE IF NOT EXISTS period (
  id TEXT PRIMARY KEY,
  subscriptionId TEXT NOT NULL REFERENCES subscription(id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL,
  contractYear INTEGER NOT NULL,
  dueAt INTEGER NOT NULL,
  startAt INTEGER NOT NULL,
  endAt INTEGER NOT NULL,
  feeKop INTEGER NOT NULL CHECK (feeKop >= 0),
  paidAt INTEGER,
  vintageStatus TEXT NOT NULL CHECK (vintageStatus IN ('unpaid','open','closed','void')),
  UNIQUE (subscriptionId, ordinal),
  CHECK (startAt < endAt)
) STRICT;

CREATE TABLE IF NOT EXISTS payment (
  id TEXT PRIMARY KEY,
  periodId TEXT NOT NULL REFERENCES period(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('charge','refund')),
  amountKop INTEGER NOT NULL CHECK (amountKop > 0),
  originalPaymentId TEXT REFERENCES payment(id) ON DELETE RESTRICT,
  simulatedAt INTEGER NOT NULL,
  UNIQUE (periodId, kind)
) STRICT;

CREATE TABLE IF NOT EXISTS allowance (
  vintageId TEXT NOT NULL REFERENCES period(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('storage','packaging','pickup','remedy')),
  cap INTEGER NOT NULL CHECK (cap >= 0),
  costCeilingKop INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('available','active','exhausted','void')),
  remaining INTEGER NOT NULL CHECK (remaining >= 0),
  PRIMARY KEY (vintageId, kind)
) STRICT;

CREATE TABLE IF NOT EXISTS benefit_entry (
  id TEXT PRIMARY KEY,
  vintageId TEXT NOT NULL REFERENCES period(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('storage','packaging','pickup','remedy')),
  parcelId TEXT REFERENCES parcel(id) ON DELETE RESTRICT,
  jobRef TEXT,
  units INTEGER NOT NULL CHECK (units >= 0),
  costKop INTEGER NOT NULL CHECK (costKop >= 0),
  status TEXT NOT NULL CHECK (status IN ('activated','fulfilled','reversed','void')),
  originalEntryId TEXT REFERENCES benefit_entry(id) ON DELETE RESTRICT,
  effectiveAt INTEGER NOT NULL
) STRICT;

DROP INDEX IF EXISTS benefit_job_kind_live_idx;
CREATE INDEX IF NOT EXISTS benefit_parcel_kind_idx ON benefit_entry(parcelId, kind);
CREATE UNIQUE INDEX IF NOT EXISTS benefit_reversal_idx ON benefit_entry(originalEntryId)
  WHERE originalEntryId IS NOT NULL;
CREATE INDEX IF NOT EXISTS benefit_vintage_idx ON benefit_entry(vintageId, kind, effectiveAt);

CREATE TABLE IF NOT EXISTS subsidy_entry (
  id TEXT PRIMARY KEY,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  periodId TEXT REFERENCES period(id) ON DELETE RESTRICT,
  type TEXT NOT NULL CHECK (type IN ('reserve','release','realized_loss','remedy_encumbrance','remedy_settled')),
  amountKop INTEGER NOT NULL CHECK (amountKop >= 0),
  referenceId TEXT,
  createdAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS subsidy_household_time_idx ON subsidy_entry(householdId, createdAt);

CREATE TABLE IF NOT EXISTS reservation (
  id TEXT PRIMARY KEY,
  slotId TEXT NOT NULL REFERENCES slot(id) ON DELETE RESTRICT,
  plan TEXT NOT NULL CHECK (plan IN ('home','business')),
  ownerType TEXT NOT NULL CHECK (ownerType IN ('household','firm')),
  ownerId TEXT NOT NULL,
  subscriptionId TEXT NOT NULL REFERENCES subscription(id) ON DELETE RESTRICT,
  periodId TEXT NOT NULL REFERENCES period(id) ON DELETE RESTRICT,
  vintageId TEXT REFERENCES period(id) ON DELETE RESTRICT,
  jobRef TEXT,
  parcelId TEXT REFERENCES parcel(id) ON DELETE RESTRICT,
  locationId TEXT REFERENCES location(id) ON DELETE RESTRICT,
  items INTEGER,
  priceRowId TEXT NOT NULL,
  amountKop INTEGER NOT NULL,
  acceptOverage INTEGER NOT NULL CHECK (acceptOverage IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('booked','released','served','operator_miss','seller_fault','declared_outage','force_majeure')),
  actualAt INTEGER,
  disposition TEXT CHECK (disposition IN ('served','operator_miss','seller_fault','declared_outage','force_majeure')),
  evidenceCode TEXT CHECK (evidenceCode IN ('fixture_served','fixture_no_arrival','fixture_seller_access','fixture_outage','fixture_force_majeure')),
  createdAt INTEGER NOT NULL,
  finalizedAt INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS reservation_slot_live_idx ON reservation(slotId, status);
CREATE UNIQUE INDEX IF NOT EXISTS reservation_job_live_idx ON reservation(ownerId, plan, jobRef)
  WHERE jobRef IS NOT NULL AND status = 'booked';
CREATE INDEX IF NOT EXISTS reservation_period_idx ON reservation(periodId, plan);

CREATE TABLE IF NOT EXISTS credit (
  id TEXT PRIMARY KEY,
  reservationId TEXT NOT NULL UNIQUE REFERENCES reservation(id) ON DELETE RESTRICT,
  amountKop INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('posted','cap_exhausted','excluded')),
  periodId TEXT NOT NULL REFERENCES period(id) ON DELETE RESTRICT,
  contractYear INTEGER NOT NULL,
  reason TEXT NOT NULL,
  createdAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS credit_period_year_idx ON credit(periodId, contractYear, status);

CREATE TABLE IF NOT EXISTS invoice (
  id TEXT PRIMARY KEY,
  firmId TEXT NOT NULL REFERENCES firm(id) ON DELETE RESTRICT,
  periodId TEXT NOT NULL REFERENCES period(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('draft','issued','blocked')),
  version TEXT NOT NULL REFERENCES price_book(version) ON DELETE RESTRICT,
  issuedAt INTEGER,
  totalKop INTEGER NOT NULL,
  vatBasis TEXT NOT NULL,
  wrapperPaidKop INTEGER NOT NULL,
  simulatedPayoutKop INTEGER NOT NULL,
  UNIQUE (firmId, periodId)
) STRICT;

CREATE TABLE IF NOT EXISTS invoice_line (
  id TEXT PRIMARY KEY,
  invoiceId TEXT NOT NULL REFERENCES invoice(id) ON DELETE RESTRICT,
  type TEXT NOT NULL CHECK (type IN ('wrapper','meter','credit')),
  locationId TEXT REFERENCES location(id) ON DELETE RESTRICT,
  amountKop INTEGER NOT NULL,
  originType TEXT NOT NULL,
  originId TEXT NOT NULL,
  priceRowId TEXT,
  UNIQUE (originType, originId)
) STRICT;

CREATE INDEX IF NOT EXISTS invoice_line_invoice_idx ON invoice_line(invoiceId, type);

CREATE TABLE IF NOT EXISTS return_job (
  id TEXT PRIMARY KEY,
  firmId TEXT NOT NULL REFERENCES firm(id) ON DELETE RESTRICT,
  locationId TEXT NOT NULL REFERENCES location(id) ON DELETE RESTRICT,
  sourceRef TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('received','reconciled')),
  updatedAt INTEGER NOT NULL,
  UNIQUE (firmId, locationId, sourceRef)
) STRICT;

CREATE TABLE IF NOT EXISTS assignment (
  experimentId TEXT NOT NULL,
  unitId TEXT NOT NULL,
  cycle TEXT NOT NULL,
  arm TEXT NOT NULL,
  probability INTEGER NOT NULL,
  assignedAt INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('demo','historical_fixture')),
  PRIMARY KEY (experimentId, unitId, cycle)
) STRICT;

CREATE TABLE IF NOT EXISTS consent (
  id TEXT PRIMARY KEY,
  unitId TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('service','feedback','marketing')),
  version TEXT NOT NULL,
  choice INTEGER NOT NULL CHECK (choice IN (0,1)),
  createdAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS consent_unit_idx ON consent(unitId, purpose, createdAt);

CREATE TABLE IF NOT EXISTS event (
  eventId TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version = 1),
  occurredAt INTEGER NOT NULL,
  recordedAt INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('demo','historical_fixture')),
  actorId TEXT,
  unitId TEXT,
  assignmentId TEXT,
  arm TEXT,
  cycle TEXT,
  serviceClass TEXT,
  locationClass TEXT,
  subjectId TEXT,
  occurrenceKey TEXT,
  dataJson TEXT NOT NULL,
  UNIQUE (subjectId, type, occurrenceKey)
) STRICT;

CREATE INDEX IF NOT EXISTS event_unit_time_idx ON event(unitId, cycle, occurredAt);
CREATE INDEX IF NOT EXISTS event_type_time_idx ON event(type, occurredAt);

CREATE TABLE IF NOT EXISTS request_receipt (
  principal TEXT NOT NULL,
  method TEXT NOT NULL,
  resource TEXT NOT NULL,
  idempotencyKey TEXT NOT NULL,
  requestHash TEXT NOT NULL,
  status INTEGER NOT NULL,
  body TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (principal, method, resource, idempotencyKey)
) STRICT;

CREATE TABLE IF NOT EXISTS owner_quota_epoch (
  ownerId TEXT NOT NULL,
  ownerType TEXT NOT NULL,
  startAt INTEGER NOT NULL,
  PRIMARY KEY (ownerId, ownerType)
) STRICT;
INSERT OR IGNORE INTO owner_quota_epoch
SELECT s.ownerId, s.ownerType, MIN(p.dueAt) FROM period p JOIN subscription s ON s.id = p.subscriptionId
WHERE p.paidAt IS NOT NULL GROUP BY s.ownerId, s.ownerType;

CREATE UNIQUE INDEX IF NOT EXISTS one_live_subscription ON subscription(ownerId, ownerType, plan)
  WHERE status IN ('active','paused','grace');

CREATE TABLE IF NOT EXISTS subscription_location (
  subscriptionId TEXT NOT NULL REFERENCES subscription(id),
  locationId TEXT NOT NULL REFERENCES location(id),
  PRIMARY KEY (subscriptionId,locationId)
) STRICT;
INSERT OR IGNORE INTO subscription_location
SELECT DISTINCT subscriptionId, locationId FROM reservation WHERE plan = 'business' AND locationId IS NOT NULL;

CREATE TABLE IF NOT EXISTS firm_location_quota (
  firmId TEXT NOT NULL,
  locationId TEXT NOT NULL,
  collectionLimit INTEGER NOT NULL CHECK (collectionLimit >= 0),
  PRIMARY KEY (firmId, locationId),
  FOREIGN KEY (firmId,locationId) REFERENCES firm_location(firmId,locationId)
) STRICT;

CREATE TABLE IF NOT EXISTS skipped_ordinal (
  subscriptionId TEXT NOT NULL REFERENCES subscription(id),
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (subscriptionId,ordinal)
) STRICT;
INSERT OR IGNORE INTO skipped_ordinal SELECT subjectId,
  CAST(substr(occurrenceKey, length('pause-ordinal-' || subjectId || '-') + 1) AS INTEGER)
FROM event JOIN subscription ON subscription.id = event.subjectId
WHERE type = 'pause_started' AND occurrenceKey LIKE 'pause-ordinal-%';

CREATE TABLE IF NOT EXISTS benefit_effect (
  entryId TEXT PRIMARY KEY REFERENCES benefit_entry(id),
  previousStorageEndsAt INTEGER,
  previousTimeline TEXT NOT NULL,
  undoAuthorized INTEGER NOT NULL CHECK (undoAuthorized IN (0,1))
) STRICT;

CREATE TABLE IF NOT EXISTS window_result (
  reservationId TEXT PRIMARY KEY REFERENCES reservation(id),
  response TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS return_source (
  firmId TEXT NOT NULL,
  locationId TEXT NOT NULL,
  sourceRef TEXT NOT NULL,
  PRIMARY KEY (firmId,locationId,sourceRef),
  FOREIGN KEY (firmId,locationId) REFERENCES firm_location(firmId,locationId)
) STRICT;
INSERT OR IGNORE INTO window_result
SELECT r.id, json_extract(q.body,'$.data') FROM request_receipt q JOIN reservation r
ON q.resource = '/api/windows/' || r.id || '/resolve' AND json_valid(q.body)
WHERE r.disposition IS NOT NULL AND q.status = 200 AND json_extract(q.body,'$.data.id') = r.id ORDER BY q.rowid;
CREATE TABLE IF NOT EXISTS window_evidence (
  reservationId TEXT NOT NULL REFERENCES reservation(id),
  evidenceCode TEXT NOT NULL,
  PRIMARY KEY (reservationId,evidenceCode)
) STRICT;
CREATE TABLE IF NOT EXISTS home_remedy_hold (
  reservationId TEXT PRIMARY KEY REFERENCES reservation(id),
  periodId TEXT NOT NULL REFERENCES period(id),
  amountKop INTEGER NOT NULL CHECK (amountKop = 600),
  openedAt INTEGER NOT NULL,
  settledAt INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS home_remedy_payout (
  reservationId TEXT PRIMARY KEY REFERENCES reservation(id),
  periodId TEXT NOT NULL REFERENCES period(id),
  amountKop INTEGER NOT NULL CHECK (amountKop = 600),
  paidAt INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS waitlist (
  unitId TEXT PRIMARY KEY,
  joinedAt INTEGER NOT NULL,
  feedbackConsent INTEGER NOT NULL CHECK (feedbackConsent IN (0,1)),
  marketingConsent INTEGER NOT NULL CHECK (marketingConsent IN (0,1)),
  consentVersion TEXT NOT NULL
) STRICT;
`;

const OPERATIONAL_PLATFORM_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS audit_event (
  id TEXT PRIMARY KEY,
  occurredAt INTEGER NOT NULL,
  actorId TEXT,
  sessionIdHash TEXT,
  method TEXT NOT NULL,
  resource TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success','rejected','error')),
  status INTEGER NOT NULL CHECK (status BETWEEN 100 AND 599),
  idempotencyKey TEXT,
  requestHash TEXT,
  detailsJson TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS audit_time_idx ON audit_event(occurredAt, resource);
CREATE INDEX IF NOT EXISTS audit_actor_time_idx ON audit_event(actorId, occurredAt);
CREATE INDEX IF NOT EXISTS audit_outcome_idx ON audit_event(outcome, status, occurredAt);
`;


const E3_CORPORATE_FINAL_ENFORCEMENT_SQL = `
CREATE TRIGGER IF NOT EXISTS corporate_issued_invoice_line_no_update
BEFORE UPDATE ON invoice_line
WHEN EXISTS (SELECT 1 FROM invoice WHERE invoice.id = OLD.invoiceId AND invoice.status = 'issued')
BEGIN
  SELECT RAISE(ABORT, 'Issued invoice lines are immutable');
END;

CREATE TRIGGER IF NOT EXISTS corporate_issued_invoice_line_no_delete
BEFORE DELETE ON invoice_line
WHEN EXISTS (SELECT 1 FROM invoice WHERE invoice.id = OLD.invoiceId AND invoice.status = 'issued')
BEGIN
  SELECT RAISE(ABORT, 'Issued invoice lines are immutable');
END;

CREATE TRIGGER IF NOT EXISTS corporate_billing_link_no_update
BEFORE UPDATE ON corporate_billing_link
BEGIN
  SELECT RAISE(ABORT, 'Corporate billing links are immutable');
END;

CREATE TRIGGER IF NOT EXISTS corporate_billing_link_no_delete
BEFORE DELETE ON corporate_billing_link
BEGIN
  SELECT RAISE(ABORT, 'Corporate billing links are immutable');
END;
`;

export const MIGRATIONS = [
  { id: '0001_baseline_schema', title: 'Adjudicated T3 baseline schema and compatibility backfills', sql: BASELINE_SCHEMA_SQL },
  { id: '0002_operational_platform', title: 'Operational audit event table', sql: OPERATIONAL_PLATFORM_SCHEMA_SQL },
  { id: '0003_e3_corporate_logistics', title: 'E3 corporate returns, interception, flexibility credits and billing traceability', sql: CORPORATE_SCHEMA_SQL },
  { id: '0004_e4_payment_billing', title: 'E4 payment intents, provider events, refunds, bindings and activation receipts', sql: BILLING_SCHEMA_SQL },
  { id: '0005_e3_corporate_final_enforcement', title: 'E3 final immutable billing enforcement forward migration for existing v4 data', sql: E3_CORPORATE_FINAL_ENFORCEMENT_SQL },
  { id: '0006_e2_consumer_v2', title: 'E2 consumer memberships, entitlements, family, postcards and C2C', sql: CONSUMER_SCHEMA_SQL }
];

export function schemaChecksum(sql) {
  return createHash('sha256').update(sql).digest('hex');
}

export function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migration (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    checksum TEXT NOT NULL,
    appliedAt INTEGER NOT NULL
  ) STRICT`);
  const applied = new Set(all(db, 'SELECT id FROM schema_migration').map((row) => row.id));
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    tx(db, () => {
      db.exec(migration.sql);
      run(db, 'INSERT INTO schema_migration(id, title, checksum, appliedAt) VALUES (?, ?, ?, ?)', migration.id, migration.title, schemaChecksum(migration.sql), Date.now());
    });
  }
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

export function get(db, sql, ...params) {
  return db.prepare(sql).get(...(params.length === 1 && Array.isArray(params[0]) ? params[0] : params));
}

export function all(db, sql, ...params) {
  return db.prepare(sql).all(...(params.length === 1 && Array.isArray(params[0]) ? params[0] : params));
}

export function run(db, sql, ...params) {
  return db.prepare(sql).run(...(params.length === 1 && Array.isArray(params[0]) ? params[0] : params));
}

export function nowWallMs() {
  return Date.now();
}

export function getClock(db) {
  const row = get(db, 'SELECT at FROM clock_state WHERE id = 1');
  if (!row) throw new Error('fixture clock is not seeded');
  return row.at;
}

export function setClock(db, at) {
  run(db, 'UPDATE clock_state SET at = ? WHERE id = 1', at);
}
