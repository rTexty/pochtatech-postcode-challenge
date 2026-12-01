import { run } from './db.js';
import { randomId, sha256 } from './util.js';

export function writeAuditEvent(db, {
  actorId = null,
  sessionIdHash = null,
  method = 'POST',
  resource = '/',
  action = null,
  outcome = 'success',
  status = 200,
  idempotencyKey = null,
  requestHash = null,
  details = {}
}) {
  const safeDetails = JSON.stringify(details ?? {});
  const id = randomId('audit');
  run(db, `INSERT INTO audit_event(
    id, occurredAt, actorId, sessionIdHash, method, resource, action, outcome, status,
    idempotencyKey, requestHash, detailsJson
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, Date.now(), actorId, sessionIdHash, method, resource, action ?? resource, outcome, status,
    idempotencyKey, requestHash, safeDetails);
  return id;
}

export function writeAuditEventSafely(db, input) {
  try {
    return writeAuditEvent(db, input);
  } catch {
    return null;
  }
}

export function auditRequestHash(input) {
  return input === undefined ? null : sha256(JSON.stringify(input));
}
