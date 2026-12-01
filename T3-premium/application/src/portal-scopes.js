import { all, get, run } from './db.js';
import { locationGrants } from './session-events.js';
import { firmLocation } from './scopes.js';
import { conflict, exactFields, forbidden, iso, notFound } from './util.js';

export function familyRecipient(db, actor, recipientId) {
  if (!actor?.householdId) throw forbidden('Household role required');
  const recipient = get(db, 'SELECT id,label FROM household_recipient WHERE id = ? AND householdId = ?', recipientId, actor.householdId);
  if (!recipient) throw notFound('Recipient is outside the household');
  const parcels = all(db, 'SELECT id,recipientId,status,branchId,storageEndsAt,timeline FROM parcel WHERE recipientId = ? AND householdId = ? ORDER BY id', recipientId, actor.householdId);
  return { ...recipient, parcels: parcels.map(withTimeline) };
}

export function trackedParcel(db, actor, parcelId) {
  if (!actor?.householdId) throw forbidden('Household role required');
  const parcel = get(db, 'SELECT id,recipientId,status,branchId,storageEndsAt,timeline FROM parcel WHERE id = ? AND householdId = ?', parcelId, actor.householdId);
  if (!parcel) throw notFound('Parcel is outside the household');
  return withTimeline(parcel);
}

function withTimeline(parcel) {
  return { ...parcel, timeline: JSON.parse(parcel.timeline) };
}

export function companyLocation(db, actor, locationId, at) {
  if (!actor?.firmId) throw forbidden('Company role required');
  const location = firmLocation(db, actor.firmId, locationId);
  if (!location?.active || location.authorized !== 1 || (actor.role === 'firm_operator' && !locationGrants(db, actor).includes(locationId))) {
    throw notFound('Location is outside company scope');
  }
  const used = get(db, `SELECT COUNT(*) AS count FROM reservation r JOIN period p ON p.id = r.periodId
    WHERE r.locationId = ? AND r.ownerId = ? AND r.plan = 'business' AND r.status != 'released' AND p.startAt <= ? AND p.endAt > ?`,
  locationId, actor.firmId, at, at).count;
  return { ...location, used, remaining: Math.max(0, location.collectionLimit - used) };
}

export function scopedWindow(db, actor, id) {
  const window = get(db, 'SELECT r.*,s.startAt,s.endAt FROM reservation r JOIN slot s ON s.id = r.slotId WHERE r.id = ?', id);
  if (!window) throw notFound('Window is outside your scope');
  if (window.plan === 'home' && actor?.householdId === window.ownerId) return window;
  if (window.plan === 'business' && actor?.firmId === window.ownerId && locationGrants(db, actor).includes(window.locationId)) return window;
  throw notFound('Window is outside your scope');
}

export function releaseWindow(db, window, input, at) {
  exactFields(input, []);
  const state = { id: window.id, plan: window.plan, slotId: window.slotId, status: 'released' };
  if (window.status === 'released') return { ...state, releasedAt: window.finalizedAt === null ? null : iso(window.finalizedAt) };
  if (window.status !== 'booked' || window.startAt <= at) throw conflict('WINDOW_FINAL', 'Only a future booked window can be released');
  run(db, "UPDATE reservation SET status = 'released', finalizedAt = ? WHERE id = ?", at, window.id);
  if (window.plan === 'home') {
    run(db, "UPDATE benefit_entry SET status = 'void' WHERE vintageId = ? AND kind = 'pickup' AND jobRef = ?", window.vintageId, window.jobRef);
    run(db, `UPDATE allowance SET remaining = MIN(cap, remaining + 1), status = 'available' WHERE vintageId = ? AND kind = 'pickup'
      AND EXISTS (SELECT 1 FROM period WHERE id = ? AND vintageStatus = 'open' AND startAt <= ? AND endAt > ?)`,
    window.vintageId, window.vintageId, at, at);
  }
  return { ...state, releasedAt: iso(at) };
}
