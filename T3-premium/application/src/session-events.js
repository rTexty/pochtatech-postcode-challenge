import { all, get, run } from './db.js';
import { recordEvent } from './operations.js';
import { badInput, exactFields, forbidden, randomId, requireBool, requireEnum, requireString, sha256 } from './util.js';

export function scopedActor(db, id) {
  const actor = id ? get(db, 'SELECT * FROM actor WHERE id = ?', id) : null;
  if (!actor?.firmId) return actor;
  const seat = get(db, 'SELECT role FROM firm_seat WHERE actorId = ? AND firmId = ? AND enabled = 1', actor.id, actor.firmId);
  return seat ? { ...actor, role: seat.role } : null;
}

export function locationGrants(db, actor) {
  if (!actor?.firmId || actor.role === 'firm_finance') return [];
  return all(db, `SELECT fl.locationId FROM firm_location fl JOIN location l ON l.id = fl.locationId
    WHERE fl.firmId = ? AND fl.authorized = 1 AND l.active = 1
    AND (? = 'firm_owner' OR EXISTS (SELECT 1 FROM firm_actor_location g WHERE g.firmId = fl.firmId
    AND g.locationId = fl.locationId AND g.actorId = ?)) ORDER BY fl.locationId`, actor.firmId, actor.role, actor.id).map((row) => row.locationId);
}

export function waitlistChoice(db, input, clockAt) {
  exactFields(input, ['fixtureUnitId', 'feedbackConsent', 'marketingConsent', 'consentVersion']);
  const unitId = requireString(input.fixtureUnitId, 'fixtureUnitId', 16, 16, /^wl-synthetic-00[1-6]$/);
  const consentVersion = requireString(input.consentVersion, 'consentVersion', 1, 80, /^[\w.-]+$/);
  const previous = get(db, 'SELECT * FROM waitlist WHERE unitId = ?', unitId);
  for (const [purpose, field] of [['feedback', 'feedbackConsent'], ['marketing', 'marketingConsent']]) {
    requireBool(input[field], field);
    const choice = Number(input[field]);
    if (previous?.[field] === choice && previous.consentVersion === consentVersion) continue;
    const id = randomId('consent');
    run(db, 'INSERT INTO consent VALUES (?, ?, ?, ?, ?, ?)', id, unitId, purpose, consentVersion, choice, clockAt);
    recordEvent(db, { type: 'consent_changed', unitId, subjectId: id, occurrenceKey: id, at: clockAt, data: { to: input[field], purpose } });
  }
  run(db, `INSERT INTO waitlist VALUES (?, ?, ?, ?, ?) ON CONFLICT(unitId) DO UPDATE SET
    feedbackConsent = excluded.feedbackConsent, marketingConsent = excluded.marketingConsent, consentVersion = excluded.consentVersion`,
  unitId, clockAt, Number(input.feedbackConsent), Number(input.marketingConsent), consentVersion);
  if (!previous) recordEvent(db, { type: 'waitlist_joined', unitId, subjectId: unitId, occurrenceKey: 'joined', at: clockAt });
  return { unitId, joined: !previous, fixtureUnitId: unitId, status: 'waitlisted', feedbackConsent: input.feedbackConsent, marketingConsent: input.marketingConsent, consentVersion };
}

export function saveTelemetry(db, input, actor, clockAt, session) {
  exactFields(input, ['type', 'subjectId']);
  requireEnum(input.type, 'type', ['offer_rendered', 'terms_viewed', 'checkout_started']);
  requireString(input.subjectId, 'subjectId', 1, 120);
  if (!actor) {
    if (input.type === 'checkout_started' || input.subjectId !== 'anonymous') {
      throw badInput('Anonymous telemetry accepts only offer or terms exposure with the anonymous marker', { field: 'subjectId', rule: 'anonymous_scope' });
    }
    const pseudonym = `anon-${sha256(session.idHash).slice(0, 32)}`;
    return { eventId: recordEvent(db, { type: input.type, unitId: null, subjectId: pseudonym, occurrenceKey: `anonymous-${input.type}`, at: clockAt }) };
  }
  const unitId = actor.householdId ?? actor.firmId;
  const assignment = unitId && get(db, "SELECT * FROM assignment WHERE unitId = ? AND source = 'demo' AND assignedAt <= ? ORDER BY assignedAt DESC LIMIT 1", unitId, clockAt);
  if (!assignment) throw forbidden('Telemetry requires a mapped demo assignment');
  if (input.subjectId !== unitId && !get(db, 'SELECT id FROM quote WHERE id = ? AND actorId = ?', input.subjectId, actor.id)) {
    throw badInput('Telemetry subject is outside the session', { field: 'subjectId', rule: 'session_scope' });
  }
  return { eventId: recordEvent(db, { type: input.type, actorId: actor.id, unitId, subjectId: input.subjectId, occurrenceKey: `telemetry-${assignment.cycle}`, at: clockAt }) };
}
