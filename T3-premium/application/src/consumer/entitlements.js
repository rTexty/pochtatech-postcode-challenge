// Service-token entitlement ledger (KF-T3-03 vesting).
// milliTokens: 3000 = one physical service. Start vests +1000 per paid month,
// family +3000 per paid month. Early activation on start consumes all vested
// progress and requires the 30 ₽ co-pay checkout settled by E4-verified payment.

import { randomId, iso, badInput, conflict, notFound } from '../util.js';
import { get, all, run } from '../db.js';
import {
  BREAKTHROUGH_SCENARIO, TOKEN_MILLI_PER_SERVICE,
  TOKEN_MILLI_PER_START_PERIOD, TOKEN_MILLI_PER_FAMILY_PERIOD,
  EARLY_ACTIVATION_COPAY_KOP
} from './catalog.js';

export function tokenBalance(db, membershipId) {
  const row = get(db, 'SELECT COALESCE(SUM(milliTokens), 0) AS balance FROM token_ledger WHERE membershipId = ?', membershipId);
  return row.balance;
}

export function ledger(db, { membershipId, periodId = null, kind, milliTokens, refType = null, refId = null, clockAt }) {
  const balance = tokenBalance(db, membershipId) + milliTokens;
  run(db, 'INSERT INTO token_ledger(id, membershipId, periodId, kind, milliTokens, balanceAfter, refType, refId, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [randomId('tled'), membershipId, periodId, kind, milliTokens, balance, refType, refId, clockAt]);
  return balance;
}

// Vest tokens for a paid period. Idempotent via (periodId,'vest') check.
export function vestForPeriod(db, period, clockAt) {
  const membership = get(db, 'SELECT * FROM membership WHERE id = ?', period.membershipId);
  if (!membership || membership.scenarioKey !== BREAKTHROUGH_SCENARIO) return tokenBalance(db, period.membershipId);
  const milli = membership.planKey === 'family' ? TOKEN_MILLI_PER_FAMILY_PERIOD : TOKEN_MILLI_PER_START_PERIOD;
  const already = get(db, "SELECT 1 FROM token_ledger WHERE periodId = ? AND kind = 'vest'", period.id);
  if (already) return tokenBalance(db, membership.id);
  ledger(db, { membershipId: membership.id, periodId: period.id, kind: 'vest', milliTokens: milli, refType: 'membership_period', refId: period.id, clockAt });
  return tokenBalance(db, membership.id);
}

export function entitlementsView(db, householdId) {
  const rows = all(db, `SELECT id, membershipId, checkoutId, kind, units, unit, status, reservedByType, reservedById, expiresAt, createdAt, updatedAt
    FROM service_entitlement WHERE householdId = ? ORDER BY createdAt DESC`, householdId);
  const balances = all(db, `SELECT m.id AS membershipId, m.planKey, m.status, COALESCE(SUM(t.milliTokens),0) AS milliTokens
    FROM membership m LEFT JOIN token_ledger t ON t.membershipId = m.id
    WHERE m.householdId = ? GROUP BY m.id`, householdId);
  return {
    entitlements: rows,
    tokenAccounts: balances.map((b) => ({
      ...b,
      vestedTokens: Math.floor(b.milliTokens / TOKEN_MILLI_PER_SERVICE),
      vestedThirds: Math.floor(b.milliTokens / (TOKEN_MILLI_PER_SERVICE / 3)),
      pendingFraction: b.milliTokens % TOKEN_MILLI_PER_SERVICE,
    })),
  };
}

export function grantEntitlement(db, { householdId, membershipId = null, checkoutId = null, kind, units = 1, unit = 'count', expiresAt = null, clockAt }) {
  const id = randomId('ent');
  run(db, `INSERT INTO service_entitlement(id, householdId, membershipId, checkoutId, kind, units, unit, status, reservedByType, reservedById, expiresAt, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'available', NULL, NULL, ?, ?, ?)`, [id, householdId, membershipId, checkoutId, kind, units, unit, expiresAt, clockAt, clockAt]);
  return get(db, 'SELECT * FROM service_entitlement WHERE id = ?', id);
}

function scopedEntitlement(db, entitlementId, householdId) {
  const row = get(db, 'SELECT * FROM service_entitlement WHERE id = ?', entitlementId);
  if (!row || row.householdId !== householdId) throw notFound('Entitlement not found');
  return row;
}

// Reserve an available entitlement for a domain object (postcard order, c2c session).
export function reserveEntitlement(db, entitlementId, householdId, reservedByType, reservedById, clockAt) {
  const row = scopedEntitlement(db, entitlementId, householdId);
  if (row.status !== 'available') throw conflict('NOT_ALLOWED', 'Entitlement is not available', { status: row.status });
  if (row.expiresAt !== null && row.expiresAt <= clockAt) {
    run(db, "UPDATE service_entitlement SET status = 'expired', updatedAt = ? WHERE id = ?", [clockAt, row.id]);
    throw conflict('NOT_ALLOWED', 'Entitlement expired', { status: 'expired' });
  }
  run(db, "UPDATE service_entitlement SET status = 'reserved', reservedByType = ?, reservedById = ?, updatedAt = ? WHERE id = ?",
    [reservedByType, reservedById, clockAt, row.id]);
  return get(db, 'SELECT * FROM service_entitlement WHERE id = ?', row.id);
}

export function releaseEntitlement(db, entitlementId, clockAt) {
  const row = get(db, 'SELECT * FROM service_entitlement WHERE id = ?', entitlementId);
  if (!row || row.status !== 'reserved') return row;
  run(db, "UPDATE service_entitlement SET status = 'available', reservedByType = NULL, reservedById = NULL, updatedAt = ? WHERE id = ?", [clockAt, row.id]);
  return get(db, 'SELECT * FROM service_entitlement WHERE id = ?', row.id);
}

export function consumeEntitlement(db, entitlementId, clockAt) {
  const row = get(db, 'SELECT * FROM service_entitlement WHERE id = ?', entitlementId);
  if (!row) return null;
  if (row.status === 'used') return row;
  if (row.status !== 'reserved' && row.status !== 'available') {
    throw conflict('NOT_ALLOWED', 'Entitlement cannot be consumed', { status: row.status });
  }
  run(db, "UPDATE service_entitlement SET status = 'used', units = units - 1, updatedAt = ? WHERE id = ?", [clockAt, row.id]);
  return get(db, 'SELECT * FROM service_entitlement WHERE id = ?', row.id);
}

// Activate one physical service from vested tokens (3000 milli) or, on the
// start plan only, via the early-activation co-pay path funded by a settled
// consumer_checkout row referenced by checkoutId.
export function activatePhysicalService(db, { householdId, membershipId, checkoutId = null, reservedByType = null, reservedById = null, clockAt }) {
  const membership = get(db, 'SELECT * FROM membership WHERE id = ?', membershipId);
  if (!membership || membership.householdId !== householdId) throw notFound('Membership not found');
  if (!['active', 'cancel_scheduled'].includes(membership.status)) {
    throw conflict('NOT_ALLOWED', 'Membership is not active', { status: membership.status });
  }
  if (!['start', 'family'].includes(membership.planKey)) {
    throw conflict('NOT_ALLOWED', 'Plan does not vest physical services');
  }
  const balance = tokenBalance(db, membershipId);
  const entitlement = grantEntitlement(db, { householdId, membershipId, kind: 'physical_service', units: 1, clockAt });
  if (balance >= TOKEN_MILLI_PER_SERVICE) {
    ledger(db, { membershipId, kind: 'activate', milliTokens: -TOKEN_MILLI_PER_SERVICE, refType: 'service_entitlement', refId: entitlement.id, clockAt });
    let out = get(db, 'SELECT * FROM service_entitlement WHERE id = ?', entitlement.id);
    if (reservedByType) {
      run(db, "UPDATE service_entitlement SET status='reserved', reservedByType=?, reservedById=?, updatedAt=? WHERE id=?",
        [reservedByType, reservedById, clockAt, entitlement.id]);
      out = get(db, 'SELECT * FROM service_entitlement WHERE id = ?', entitlement.id);
    }
    return { entitlement: out, mode: 'vested' };
  }
  // Early activation path — start plan only, funded by settled co-pay checkout.
  if (membership.planKey !== 'start') {
    run(db, "UPDATE service_entitlement SET status='void', updatedAt=? WHERE id=?", [clockAt, entitlement.id]);
    throw conflict('INSUFFICIENT_TOKENS', 'Insufficient vested tokens for early activation', { vestedMilli: balance });
  }
  if (!checkoutId) {
    run(db, "UPDATE service_entitlement SET status='void', updatedAt=? WHERE id=?", [clockAt, entitlement.id]);
    const err = conflict('EARLY_ACTIVATION_REQUIRED', 'Early activation requires the 30 ₽ co-pay checkout', { vestedMilli: balance, copayKop: EARLY_ACTIVATION_COPAY_KOP });
    err.details.plan = 'start';
    throw err;
  }
  const checkout = get(db, 'SELECT * FROM consumer_checkout WHERE id = ?', checkoutId);
  if (!checkout || checkout.purpose !== 'early_activation' || checkout.status !== 'succeeded' || checkout.householdId !== householdId) {
    run(db, "UPDATE service_entitlement SET status='void', updatedAt=? WHERE id=?", [clockAt, entitlement.id]);
    throw conflict('NOT_ALLOWED', 'Early activation payment is not verified');
  }
  if (balance > 0) ledger(db, { membershipId, kind: 'consume', milliTokens: -balance, refType: 'early_activation', refId: checkoutId, clockAt });
  ledger(db, { membershipId, kind: 'early_copay', milliTokens: TOKEN_MILLI_PER_SERVICE, refType: 'consumer_checkout', refId: checkoutId, clockAt });
  run(db, 'UPDATE service_entitlement SET checkoutId = ? WHERE id = ?', [checkoutId, entitlement.id]);
  let out = get(db, 'SELECT * FROM service_entitlement WHERE id = ?', entitlement.id);
  if (reservedByType) {
    run(db, "UPDATE service_entitlement SET status='reserved', reservedByType=?, reservedById=?, updatedAt=? WHERE id=?",
      [reservedByType, reservedById, clockAt, entitlement.id]);
    out = get(db, 'SELECT * FROM service_entitlement WHERE id = ?', entitlement.id);
  }
  return { entitlement: out, mode: 'early' };
}

// Void available/reserved entitlements tied to a checkout or membership.
export function voidEntitlements(db, { checkoutId = null, membershipId = null, clockAt }) {
  const clause = checkoutId ? 'checkoutId = ?' : 'membershipId = ?';
  const value = checkoutId ?? membershipId;
  const rows = all(db, `SELECT * FROM service_entitlement WHERE ${clause} AND status IN ('available','reserved')`, value);
  for (const row of rows) {
    run(db, "UPDATE service_entitlement SET status = 'void', reservedByType = NULL, reservedById = NULL, updatedAt = ? WHERE id = ?", [clockAt, row.id]);
  }
  return rows.length;
}
