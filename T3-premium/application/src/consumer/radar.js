// Postal activity radar (E2 read model): one honest feed aggregating the
// household's storage deadlines, family missions, postcard pipeline, C2C
// sessions, membership period end and beacon alerts. Read-only; no invented
// postal statuses — every item cites its source row.

import { get, all } from '../db.js';
import { resolveHousehold, syncPendingCheckouts, membershipView } from './memberships.js';
import { iso, DAY_MS } from '../util.js';

const STORAGE_WARNING_MS = 7 * DAY_MS;

export async function radarView(db, ctx, clockAt) {
  const household = resolveHousehold(db, ctx.actor);
  await syncPendingCheckouts(db, household.id, ctx, clockAt);

  const alerts = [];
  const items = [];

  // Storage deadlines on arrived parcels.
  const parcels = all(db, `SELECT p.id, p.status, p.storageEndsAt, p.branchId, r.label AS recipientLabel
    FROM parcel p JOIN household_recipient r ON r.id = p.recipientId
    WHERE p.householdId = ? AND p.status IN ('arrived','storage') ORDER BY p.storageEndsAt`, household.id);
  for (const p of parcels) {
    const daysLeft = Math.ceil((p.storageEndsAt - clockAt) / DAY_MS);
    items.push({
      kind: 'parcel_storage', id: p.id, recipientLabel: p.recipientLabel,
      storageEndsAt: iso(p.storageEndsAt), daysLeft, branchId: p.branchId,
    });
    if (p.storageEndsAt - clockAt <= STORAGE_WARNING_MS && p.storageEndsAt > clockAt) {
      alerts.push({ level: 'warning', code: 'STORAGE_DEADLINE', message: `Хранение истекает через ${daysLeft} дн. — продлите или заберите отправление.`, refId: p.id });
    } else if (p.storageEndsAt <= clockAt) {
      alerts.push({ level: 'critical', code: 'STORAGE_EXPIRED', message: 'Срок хранения истёк — отправление может быть возвращено отправителю.', refId: p.id });
    }
  }

  // Family missions in flight.
  const missions = all(db, "SELECT * FROM family_mission WHERE householdId = ? AND status IN ('requested','cooling_hold','accepted','in_progress') ORDER BY createdAt DESC", household.id);
  for (const m of missions) {
    items.push({
      kind: 'family_mission', id: m.id, missionKind: m.kind, status: m.status,
      label: m.label, cod: m.cod === 1, amountKop: m.amountKop,
      holdUntil: m.holdUntil ? iso(m.holdUntil) : null,
      coolingHoldActive: m.holdUntil !== null && m.holdUntil > clockAt,
    });
    if (m.holdUntil !== null && m.holdUntil > clockAt) {
      alerts.push({ level: 'info', code: 'MISSION_COOLING_HOLD', message: `Миссия «${m.label}» на паузе до ${iso(m.holdUntil)} (защитная задержка).`, refId: m.id });
    }
  }

  // Postcards in the proof pipeline.
  const postcards = all(db, "SELECT * FROM postcard_order WHERE householdId = ? AND status NOT IN ('canceled','mailed') ORDER BY createdAt DESC", household.id);
  for (const o of postcards) {
    items.push({ kind: 'postcard', id: o.id, status: o.status, recipientLabel: o.recipientLabel, version: o.version });
    if (o.status === 'proof_pending') {
      alerts.push({ level: 'action', code: 'POSTCARD_PROOF_PENDING', message: 'Открытка ожидает подтверждения макета перед печатью.', refId: o.id });
    }
  }

  // C2C sessions needing attention.
  const c2c = all(db, "SELECT * FROM c2c_session WHERE (sellerHouseholdId = ? OR buyerHouseholdId = ?) AND status NOT IN ('closed','cancelled') ORDER BY createdAt DESC", household.id, household.id);
  for (const s of c2c) {
    const weight = s.weightJson ? JSON.parse(s.weightJson) : null;
    items.push({ kind: 'c2c_session', id: s.id, status: s.status, role: s.sellerHouseholdId === household.id ? 'seller' : 'buyer', weightWithinTolerance: weight ? weight.withinTolerance : null });
    if (weight && !weight.withinTolerance) {
      alerts.push({ level: 'warning', code: 'C2C_WEIGHT_DISCREPANCY', message: 'Контрольный вес вне ±5 % — сделка помечена для проверки.', refId: s.id });
    }
  }

  // Membership period end + token balance.
  const membership = get(db, 'SELECT * FROM membership WHERE householdId = ? ORDER BY createdAt DESC LIMIT 1', household.id);
  const membershipData = membership ? membershipView(db, membership) : null;
  const period = membership ? get(db, "SELECT * FROM membership_period WHERE membershipId = ? AND status = 'paid' ORDER BY ordinal DESC LIMIT 1", membership.id) : null;
  if (period) {
    items.push({ kind: 'membership_period', id: period.id, plan: membership.planKey, endAt: iso(period.endAt), daysLeft: Math.ceil((period.endAt - clockAt) / DAY_MS), status: membership.status });
    if (period.endAt - clockAt <= 3 * DAY_MS && membership.status === 'active') {
      alerts.push({ level: 'info', code: 'PERIOD_ENDING', message: `Период подписки заканчивается через ${Math.ceil((period.endAt - clockAt) / DAY_MS)} дн.`, refId: period.id });
    }
  }

  // Beacon alerts: COD missions above member threshold.
  const beaconMembers = all(db, "SELECT fm.id, fm.displayLabel, fm.beaconThresholdKop FROM family_member fm WHERE fm.householdId = ? AND fm.status = 'active' AND fm.beaconThresholdKop IS NOT NULL", household.id);
  for (const bm of beaconMembers) {
    const heavy = get(db, "SELECT COUNT(*) AS n FROM family_mission WHERE memberId = ? AND cod = 1 AND amountKop > ? AND status IN ('requested','cooling_hold','accepted','in_progress')", bm.id, bm.beaconThresholdKop).n;
    if (heavy > 0) {
      alerts.push({ level: 'critical', code: 'BEACON_ALERT', message: `Маячок: у ${bm.displayLabel} активна COD-миссия выше порога ${bm.beaconThresholdKop} коп. — возможный риск мошенничества.`, refId: bm.id });
      items.push({ kind: 'beacon_alert', id: bm.id, memberLabel: bm.displayLabel, thresholdKop: bm.beaconThresholdKop, openCodMissions: heavy });
    }
  }

  alerts.sort((a, b) => ({ critical: 0, warning: 1, action: 2, info: 3 }[a.level] - { critical: 0, warning: 1, action: 2, info: 3 }[b.level]));

  return {
    generatedAt: iso(clockAt),
    householdId: household.id,
    alerts,
    items,
    membership: membershipData ? { id: membershipData.id, plan: membershipData.plan, status: membershipData.status } : null,
    evidenceClass: 'synthetic',
  };
}
