import { all, get, run } from './db.js';
import { addMonthsClampedMoscow, moscowParts, notFound } from './util.js';

export function calendarOrdinal(startAt, dueAt) {
  const start = moscowParts(startAt);
  const due = moscowParts(dueAt);
  return (due.year - start.year) * 12 + due.month - start.month + 1;
}

export function quotaYear(db, ownerId, ownerType, at) {
  const epoch = get(db, 'SELECT startAt FROM owner_quota_epoch WHERE ownerId = ? AND ownerType = ?', ownerId, ownerType)?.startAt;
  if (epoch === undefined) return 1;
  const years = Math.max(0, Math.floor((calendarOrdinal(epoch, at) - 1) / 12));
  return years + Number(at >= addMonthsClampedMoscow(epoch, years * 12));
}

export function ensureQuotaEpoch(db, ownerId, ownerType, at) {
  run(db, 'INSERT OR IGNORE INTO owner_quota_epoch VALUES (?, ?, ?)', ownerId, ownerType, at);
}

export function firmLocation(db, firmId, id) {
  return get(db, `SELECT l.id, l.branchId, l.label, l.active, l.termsVersion, fl.authorized,
    COALESCE(quota.collectionLimit,l.collectionLimit) AS collectionLimit
    FROM location l JOIN firm_location fl ON fl.locationId = l.id
    LEFT JOIN firm_location_quota quota ON quota.firmId = fl.firmId AND quota.locationId = fl.locationId
    WHERE fl.firmId = ? AND l.id = ?`, firmId, id);
}

export function purchasedLocations(db, subscriptionId) {
  return all(db, 'SELECT locationId FROM subscription_location WHERE subscriptionId = ? ORDER BY locationId', subscriptionId).map((row) => row.locationId);
}

export function verifiedBranchAt(branch, at) {
  return branch && branch.coverageStatus === 'verified' && branch.rightsStatus === 'verified' && branch.slackStatus === 'verified'
    && branch.validFrom <= at && (branch.validTo === null || at < branch.validTo);
}

export function moscowCollectionCutoff(slot) {
  const { year, month, day } = moscowParts(slot.startAt);
  return Math.min(slot.cutoffAt, Date.UTC(year, month - 1, day - 1, 15));
}

export function firstLiveSubscription(db, ownerId, ownerType, plan) {
  return get(db, `SELECT * FROM subscription WHERE ownerId = ? AND ownerType = ? AND plan = ? AND status IN ('active','paused','grace') ORDER BY createdAt DESC LIMIT 1`, ownerId, ownerType, plan);
}

export function scopedSubscription(db, id, actor) {
  const sub = get(db, 'SELECT * FROM subscription WHERE id = ?', id);
  const owns = sub?.ownerType === 'household'
    ? actor?.householdId === sub.ownerId
    : sub && actor?.firmId === sub.ownerId && actor.role === 'firm_owner';
  if (!owns) throw notFound('Подписка не найдена');
  return sub;
}

export function currentPaidPeriod(db, subscriptionId, clockAt) {
  return get(db, `SELECT * FROM period WHERE subscriptionId = ? AND paidAt IS NOT NULL AND startAt <= ? AND endAt > ? AND vintageStatus = 'open' ORDER BY ordinal DESC LIMIT 1`, subscriptionId, clockAt, clockAt);
}

export function latestPeriod(db, subscriptionId) {
  return get(db, 'SELECT * FROM period WHERE subscriptionId = ? ORDER BY ordinal DESC LIMIT 1', subscriptionId);
}

export function invoiceTotal(db, invoiceId) {
  return get(db, 'SELECT COALESCE(SUM(amountKop), 0) AS total FROM invoice_line WHERE invoiceId = ?', invoiceId).total;
}

