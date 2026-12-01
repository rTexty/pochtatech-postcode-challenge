import { all, run } from './db.js';
import { activeFactState, legEligibility } from './facts.js';

export function rosterBoundaries(db, stream, end) {
  const facts = all(db, "SELECT * FROM fact WHERE streamId=? AND verification='verified'", stream.streamId);
  const plans = all(db, 'SELECT effectiveFrom,effectiveTo FROM plan WHERE streamId=? AND active=1', stream.streamId);
  const times = [...facts, ...plans].flatMap(row => [row.receivedAt, row.effectiveFrom, row.effectiveTo,
    row.field === 'expiryAt' ? Date.parse(row.value) : null]);
  return [...new Set(times.filter(at => Number.isSafeInteger(at) && at > stream.clockAt && at <= end))].sort((a, b) => a - b);
}

export function updateRoster(db, batch, now) {
  let changes = 0;
  const rows = all(db, 'SELECT l.*,d.status FROM due d JOIN leg l USING(legId) WHERE d.batchId=? ORDER BY l.legId', batch.batchId);
  for (const leg of rows) {
    const fact = activeFactState(db, leg.legId, now);
    const eligibility = legEligibility(leg, fact.values, now);
    const retained = ['due', 'withdrawal', 'successor'].includes(leg.status);
    const status = leg.status === 'successor' ? 'successor'
      : eligibility === 'due' ? 'due' : retained ? 'withdrawal'
      : eligibility === 'unknown' ? 'candidate' : 'storage';
    if (status === leg.status) continue;
    const enrolled = !retained && status === 'due';
    run(db, `UPDATE due SET status=?, enteredAt=CASE WHEN ? THEN ? ELSE enteredAt END,
      sourceFactIds=CASE WHEN ? THEN ? ELSE sourceFactIds END WHERE batchId=? AND legId=?`,
    status, Number(enrolled), now, Number(enrolled), JSON.stringify([
      ...(fact.provenance.active ?? []), ...(fact.provenance.expiryAt ?? []),
    ]), batch.batchId, leg.legId);
    changes += 1;
  }
  return changes;
}
