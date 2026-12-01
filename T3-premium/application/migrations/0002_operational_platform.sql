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
