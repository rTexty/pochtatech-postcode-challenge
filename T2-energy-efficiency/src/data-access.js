import { hasCapability } from './auth.js';
import { financeScope } from './services.js';

export function mayReadAccountMetadata(db, user, account) {
  const region = account.region ?? db.prepare('SELECT region FROM facilities WHERE id=?').get(account.facility_id)?.region;
  const scope = financeScope({ ...account, account_id: account.id, region });
  return hasCapability(db, user.id, 'reading.submit', scope) || ['post', 'landlord'].some((payer) =>
    hasCapability(db, user.id, 'accounts.read', { ...scope, payer }));
}

export function caseScope(db, item) {
  return { region: db.prepare('SELECT region FROM facilities WHERE id=?').get(item.facility_id)?.region,
    facilityId: item.facility_id, accountId: item.account_id, resource: item.resource };
}

export function mayReadCase(db, user, item) {
  const scope = caseScope(db, item);
  return ['case.manage', 'case.refer', 'triage.read', 'explain.read'].some((cap) =>
    hasCapability(db, user.id, cap, scope));
}

export function mayReadMeter(db, user, meter) {
  const region = db.prepare('SELECT region FROM facilities WHERE id=?').get(meter.facility_id)?.region;
  const scope = { region, facilityId: meter.facility_id, accountId: meter.account_id, resource: meter.resource };
  return ['reading.submit', 'meter.read', 'meter.manage'].some((cap) => hasCapability(db, user.id, cap, scope)) ||
    (meter.account_id && ['post', 'landlord'].every((payer) => hasCapability(db, user.id, 'accounts.read', { ...scope, payer })));
}
