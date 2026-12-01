import {norm} from './routing.js';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDatabase(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}

export function migrate(db) {
  db.function('route_norm',{deterministic:true},norm);
  db.exec(`
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stream (
  streamId TEXT PRIMARY KEY,
  scenarioId TEXT NOT NULL,
  datasetKey TEXT NOT NULL,
  datasetLabel TEXT NOT NULL,
  seedDigest TEXT NOT NULL,
  clockAt INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS actor (
  actorId TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  passwordHash TEXT NOT NULL,
  displayName TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('O','S','C')),
  office TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session (
  sessionId TEXT PRIMARY KEY,
  actorId TEXT NOT NULL REFERENCES actor(actorId),
  csrfToken TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS item (
  itemId TEXT PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  organizerRecordId TEXT,
  fixture INTEGER NOT NULL,
  kind TEXT,
  category TEXT,
  method TEXT,
  origin TEXT,
  weightG INTEGER,
  shortName TEXT,
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS leg (
  legId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  itemId TEXT NOT NULL REFERENCES item(itemId),
  type TEXT NOT NULL CHECK(type IN ('accepted','redirected','returned')),
  revision INTEGER NOT NULL DEFAULT 1,
  sourceRecordId TEXT,
  effectiveFrom INTEGER,
  receivedAt INTEGER,
  fixture INTEGER NOT NULL,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS leg_item_idx ON leg(itemId, streamId);
CREATE TABLE IF NOT EXISTS fact (
  factId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  legId TEXT NOT NULL REFERENCES leg(legId),
  field TEXT NOT NULL,
  value TEXT,
  source TEXT NOT NULL,
  recordId TEXT,
  revision INTEGER NOT NULL,
  effectiveFrom INTEGER,
  effectiveTo INTEGER,
  receivedAt INTEGER,
  verification TEXT NOT NULL CHECK(verification IN ('asserted','verified','conflicting','absent')),
  actorId TEXT,
  basis TEXT,
  supersedesFactIds TEXT NOT NULL DEFAULT '[]',
  fixture INTEGER NOT NULL,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fact_leg_idx ON fact(legId, field, revision);
CREATE TABLE IF NOT EXISTS plan (
  planId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  digest TEXT NOT NULL,
  sourceDigest TEXT NOT NULL,
  effectiveFrom INTEGER,
  effectiveTo INTEGER,
  fixture INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plan_row (
  planId TEXT NOT NULL REFERENCES plan(planId),
  rowId TEXT NOT NULL,
  office TEXT NOT NULL,
  class TEXT,
  kind TEXT,
  category TEXT,
  grade TEXT,
  method TEXT,
  countriesJson TEXT NOT NULL,
  rangesJson TEXT NOT NULL,
  containerDir TEXT NOT NULL,
  waybillDir TEXT NOT NULL,
  rawJson TEXT NOT NULL,
  PRIMARY KEY(planId,rowId)
);
CREATE INDEX IF NOT EXISTS plan_observable_key ON plan_row(planId,route_norm(office),route_norm(kind),route_norm(category),route_norm(method));
CREATE TABLE IF NOT EXISTS policy (
  policyId TEXT NOT NULL,
  streamId TEXT NOT NULL,
  json TEXT NOT NULL,
  digest TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY(policyId,streamId)
);
CREATE TABLE IF NOT EXISTS batch (
  batchId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  office TEXT NOT NULL,
  cutoffAt INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  frozenInputHash TEXT,
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS due (
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  legId TEXT NOT NULL REFERENCES leg(legId),
  itemId TEXT NOT NULL REFERENCES item(itemId),
  enteredAt INTEGER NOT NULL,
  reason TEXT NOT NULL,
  sourceFactIds TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK(status IN ('candidate','due','successor','withdrawal','storage')),
  successorLegId TEXT,
  PRIMARY KEY(batchId, legId)
);
CREATE INDEX IF NOT EXISTS due_batch_item_idx ON due(batchId,itemId);
CREATE UNIQUE INDEX IF NOT EXISTS due_one_current_leg_per_item ON due(batchId,itemId) WHERE status<>'successor';
CREATE UNIQUE INDEX IF NOT EXISTS due_one_predecessor_per_successor ON due(batchId,successorLegId) WHERE successorLegId IS NOT NULL;
CREATE TABLE IF NOT EXISTS bin (
  binId TEXT PRIMARY KEY,
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  token TEXT NOT NULL,
  floorOrder INTEGER NOT NULL,
  location TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('dispatch','shelf')),
  containerDir TEXT,
  waybillDir TEXT,
  contentType TEXT,
  type TEXT,
  model TEXT NOT NULL,
  number TEXT,
  seal TEXT,
  dimensionsMm TEXT NOT NULL,
  capacityG INTEGER NOT NULL,
  tareG INTEGER NOT NULL,
  grossG INTEGER,
  weightMode TEXT NOT NULL CHECK(weightMode IN ('calculated','measured')),
  state TEXT NOT NULL CHECK(state IN ('open','closed')),
  revision INTEGER NOT NULL DEFAULT 1,
  allocationEpoch INTEGER NOT NULL DEFAULT 1,
  createdAt INTEGER NOT NULL,
  UNIQUE(batchId,token)
);
CREATE TABLE IF NOT EXISTS decision (
  decisionId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  legId TEXT NOT NULL REFERENCES leg(legId),
  itemId TEXT NOT NULL REFERENCES item(itemId),
  actorId TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('dispatch','stage','move','remove')),
  eligibility TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  candidatePairsJson TEXT NOT NULL,
  binIdsJson TEXT NOT NULL,
  chosenBinId TEXT,
  leaseUntil INTEGER,
  dependenciesJson TEXT NOT NULL,
  targetBinId TEXT,
  placementId TEXT,
  state TEXT NOT NULL DEFAULT 'live',
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS decision_item_idx ON decision(itemId,batchId,createdAt);
CREATE TABLE IF NOT EXISTS reservation (
  reservationId TEXT PRIMARY KEY,
  decisionId TEXT NOT NULL REFERENCES decision(decisionId),
  itemId TEXT NOT NULL REFERENCES item(itemId),
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  binIdsJson TEXT NOT NULL,
  maxWeightG INTEGER,
  existingPlacementId TEXT,
  disposition TEXT NOT NULL CHECK(disposition IN ('live','converted','cancelled','expired')),
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER
);
CREATE INDEX IF NOT EXISTS reservation_live_idx ON reservation(batchId,disposition);
CREATE TABLE IF NOT EXISTS pending_action (
  decisionId TEXT PRIMARY KEY REFERENCES decision(decisionId),
  itemId TEXT NOT NULL REFERENCES item(itemId),
  actorId TEXT NOT NULL,
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  purpose TEXT NOT NULL,
  binIdsJson TEXT NOT NULL,
  placementId TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','uncertain','resolved')),
  createdAt INTEGER NOT NULL,
  leaseUntil INTEGER,
  resolvedAt INTEGER,
  resolutionId TEXT
);
CREATE INDEX IF NOT EXISTS pending_item_idx ON pending_action(itemId,state);
CREATE TABLE IF NOT EXISTS placement (
  placementId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  itemId TEXT NOT NULL REFERENCES item(itemId),
  legId TEXT NOT NULL REFERENCES leg(legId),
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  binId TEXT NOT NULL REFERENCES bin(binId),
  decisionId TEXT REFERENCES decision(decisionId),
  confirmedAt INTEGER NOT NULL,
  actorId TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('dispatch','staged')),
  active INTEGER NOT NULL,
  observationId TEXT,
  reversalEventId TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_placement_per_stream_item ON placement(streamId,itemId) WHERE active=1;
DROP INDEX IF EXISTS one_active_placement_per_item;
CREATE INDEX IF NOT EXISTS placement_bin_idx ON placement(binId,active);
CREATE TABLE IF NOT EXISTS hold (
  holdId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  subjectKind TEXT NOT NULL,
  subjectId TEXT NOT NULL,
  code TEXT NOT NULL,
  requiredEvidenceJson TEXT NOT NULL,
  ownerId TEXT NOT NULL,
  dueAt INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','resolved')),
  openingEventId TEXT,
  resolutionEventId TEXT,
  basis TEXT,
  createdAt INTEGER NOT NULL,
  resolvedAt INTEGER
);
CREATE INDEX IF NOT EXISTS hold_batch_status_idx ON hold(batchId,status);
CREATE TABLE IF NOT EXISTS incident (
  incidentId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  batchId TEXT NOT NULL,
  receiptId TEXT,
  subjectKind TEXT NOT NULL,
  subjectId TEXT NOT NULL,
  code TEXT NOT NULL,
  physicalCustody TEXT NOT NULL CHECK(physicalCustody IN ('observed','unknown')),
  detailsJson TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS document (
  docId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('label','form23a')),
  subjectId TEXT NOT NULL,
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('current','superseded')),
  templateId TEXT NOT NULL,
  inputsJson TEXT NOT NULL,
  inputDigest TEXT NOT NULL,
  renderHash TEXT NOT NULL,
  renderBytes BLOB NOT NULL,
  pageCount INTEGER NOT NULL,
  generatedAt INTEGER NOT NULL,
  UNIQUE(kind,subjectId,revision)
);
CREATE INDEX IF NOT EXISTS document_batch_idx ON document(batchId,kind,status);
CREATE TABLE IF NOT EXISTS print_attempt (
  attemptId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  docId TEXT NOT NULL REFERENCES document(docId),
  renderHash TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('original','replacement','archive')),
  requestedAt INTEGER NOT NULL,
  claimedAt INTEGER,
  deviceStatus TEXT NOT NULL CHECK(deviceStatus IN ('none','spooled','ack','failed','unknown')),
  possibleOutput INTEGER NOT NULL DEFAULT 1,
  inspectionStatus TEXT NOT NULL DEFAULT 'unresolved',
  actorId TEXT NOT NULL,
  printerSlot TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('requested','claimed','cancelled','accounted','escalated')),
  cancelledAt INTEGER
);
CREATE INDEX IF NOT EXISTS print_attempt_slot_idx ON print_attempt(printerSlot,state);
CREATE TABLE IF NOT EXISTS copy (
  copyId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  attemptId TEXT REFERENCES print_attempt(attemptId),
  docId TEXT REFERENCES document(docId),
  renderHash TEXT,
  observedDocId TEXT,
  observedRevision INTEGER,
  pageNumbersJson TEXT NOT NULL,
  location TEXT NOT NULL,
  observationId TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK(disposition IN ('unaccounted','effective','voided','removed','archive','no_output','escalated')),
  observedAttemptId TEXT,
  binToken TEXT,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS copy_doc_idx ON copy(docId,disposition);
CREATE TABLE IF NOT EXISTS observation (
  observationId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  actorId TEXT NOT NULL,
  role TEXT NOT NULL,
  at INTEGER NOT NULL,
  subjectKind TEXT NOT NULL,
  subjectId TEXT NOT NULL,
  boundRevisionsJson TEXT NOT NULL,
  kind TEXT NOT NULL,
  evidenceJson TEXT NOT NULL,
  fixture INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS observation_subject_idx ON observation(subjectKind,subjectId,at);
CREATE TABLE IF NOT EXISTS receipt (
  receiptId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  revision INTEGER NOT NULL,
  cutoffAt INTEGER NOT NULL,
  handedAt INTEGER NOT NULL,
  actorId TEXT NOT NULL,
  registeredName TEXT NOT NULL,
  binIdsJson TEXT NOT NULL,
  evidenceSeq INTEGER NOT NULL,
  evidenceHash TEXT NOT NULL,
  certificateDigest TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('full','partial')),
  approvalId TEXT,
  fixture INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_terminal_receipt_per_batch ON receipt(batchId);
CREATE TABLE IF NOT EXISTS partial_policy (
 batchId TEXT PRIMARY KEY REFERENCES batch(batchId),
 policyId TEXT NOT NULL,
 approvedBy TEXT NOT NULL REFERENCES actor(actorId),
 basis TEXT NOT NULL, validFrom INTEGER NOT NULL, validUntil INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS partial_approval (
  approvalId TEXT PRIMARY KEY,
  streamId TEXT NOT NULL,
  batchId TEXT NOT NULL REFERENCES batch(batchId),
  batchRevision INTEGER NOT NULL,
  planId TEXT NOT NULL,
  ledgerHash TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  actorId TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  entriesJson TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','used','expired','superseded'))
);
CREATE TABLE IF NOT EXISTS event (
  streamId TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  actorId TEXT NOT NULL,
  role TEXT NOT NULL,
  commandId TEXT NOT NULL,
  type TEXT NOT NULL,
  batchId TEXT,
  policyId TEXT,
  fixture INTEGER NOT NULL,
  payloadJson TEXT NOT NULL,
  prevHash TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY(streamId,seq)
);
CREATE TABLE IF NOT EXISTS command_receipt (
  actorId TEXT NOT NULL,
  streamId TEXT NOT NULL,
  key TEXT NOT NULL,
  normalizedHash TEXT NOT NULL,
  status INTEGER NOT NULL,
  responseJson TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY(actorId,streamId,key)
);
`);
}

export function one(db, sql, ...params) {
  return db.prepare(sql).get(...params);
}

export function all(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

export function run(db, sql, ...params) {
  return db.prepare(sql).run(...params);
}

export function immediateTransaction(db, fn) {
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

export function nextSeq(db, streamId) {
  const row = one(db, 'SELECT COALESCE(MAX(seq),0)+1 AS seq FROM event WHERE streamId=?', streamId);
  return row.seq;
}

export function tableCount(db, table, where = '', params = []) {
  return one(db, `SELECT COUNT(*) AS n FROM ${table} ${where}`, ...params).n;
}
