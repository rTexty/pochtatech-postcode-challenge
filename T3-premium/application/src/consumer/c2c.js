// C2C protected sessions (KF-T3-02): seller drafts an item, invites a buyer by
// token, both sides file the versioned declaration (form 107/119), a control
// weight check enforces the ±5 % rule (Приказ № 308-п context), and a
// versioned agreement closes the deal. Every transition is audited in
// c2c_event. Access requires a c2c_access entitlement or an active family plan.

import { randomId, randomToken, sha256, requireObject, exactFields, requireString, requireEnum, requireInt, requireBool, badInput, conflict, forbidden, notFound, iso } from '../util.js';
import { get, all, run, tx } from '../db.js';
import { BREAKTHROUGH_SCENARIO, WEIGHT_TOLERANCE_BP } from './catalog.js';
import { resolveHousehold, syncPendingCheckouts } from './memberships.js';
import { reserveEntitlement, releaseEntitlement } from './entitlements.js';

export const DECLARATION_FORMS = ['107', '119'];
export const AGREEMENT_VERSION = 'c2c-agreement-2026-12-01';

const TRANSITIONS = {
  draft: ['invite', 'cancel'],
  invited: ['accept', 'cancel'],
  accepted: ['declare', 'item', 'cancel'],
  declared: ['weigh', 'declare', 'cancel'],
  weighed: ['agreement', 'weigh', 'dispute', 'cancel'],
  agreed: ['close', 'dispute'],
  disputed: ['close', 'cancel'],
};

function audit(db, sessionId, actorId, type, data, clockAt) {
  run(db, 'INSERT INTO c2c_event(id, sessionId, actorId, type, dataJson, createdAt) VALUES (?, ?, ?, ?, ?, ?)', [
    randomId('cev'), sessionId, actorId, type, JSON.stringify(data ?? {}), clockAt,
  ]);
}

function sessionView(db, session, actorHouseholdId) {
  if (!session) return null;
  const role = session.sellerHouseholdId === actorHouseholdId ? 'seller' : session.buyerHouseholdId === actorHouseholdId ? 'buyer' : null;
  const events = all(db, 'SELECT type, dataJson, actorId, createdAt FROM c2c_event WHERE sessionId = ? ORDER BY createdAt', session.id);
  return {
    id: session.id, role, status: session.status,
    sellerHouseholdId: session.sellerHouseholdId, buyerHouseholdId: session.buyerHouseholdId,
    item: JSON.parse(session.itemJson ?? '{}'),
    declaration: JSON.parse(session.declarationJson ?? '{}'),
    weight: session.weightJson ? JSON.parse(session.weightJson) : null,
    agreement: session.agreementJson ? JSON.parse(session.agreementJson) : null,
    entitlementId: session.entitlementId, draftVersion: session.draftVersion,
    evidence: JSON.parse(session.evidenceJson ?? '[]'),
    createdAt: iso(session.createdAt), updatedAt: iso(session.updatedAt),
    events: events.map((e) => ({ type: e.type, data: JSON.parse(e.dataJson ?? '{}'), actorId: e.actorId, createdAt: iso(e.createdAt) })),
  };
}

function scopedSession(db, sessionId, householdId) {
  const session = get(db, 'SELECT * FROM c2c_session WHERE id = ?', sessionId);
  if (!session || (session.sellerHouseholdId !== householdId && session.buyerHouseholdId !== householdId)) {
    throw notFound('C2C session not found');
  }
  return session;
}

function assertTransition(session, action, clockAt) {
  const allowed = TRANSITIONS[session.status] ?? [];
  if (!allowed.includes(action)) {
    throw conflict('INVALID_TRANSITION', `Cannot '${action}' a session in status '${session.status}'`, { status: session.status });
  }
}

// Access gate: family plan active OR available c2c_access entitlement.
function requireC2cAccess(db, ctx, sessionRow, clockAt) {
  const membership = get(db, "SELECT * FROM membership WHERE householdId = ? AND status = 'active' AND planKey = 'family' ORDER BY createdAt DESC LIMIT 1", ctx.household.id);
  if (membership) return { mode: 'family_plan', membershipId: membership.id };
  const ent = get(db, "SELECT * FROM service_entitlement WHERE householdId = ? AND kind = 'c2c_access' AND status = 'available' ORDER BY createdAt DESC LIMIT 1", ctx.household.id);
  if (ent && (ent.expiresAt === null || ent.expiresAt > clockAt)) return { mode: 'entitlement', entitlement: ent };
  const err = conflict('C2C_ACCESS_REQUIRED', 'C2C-защищённая сессия требует тариф «Семья и Сделки» или разовый доступ за 99 ₽', { hint: 'POST /api/v2/consumer/c2c/access' });
  err.status = 402; throw err;
}

export async function listC2cSessions(db, ctx, clockAt) {
  const household = resolveHousehold(db, ctx.actor);
  await syncPendingCheckouts(db, household.id, ctx, clockAt);
  const rows = all(db, 'SELECT * FROM c2c_session WHERE sellerHouseholdId = ? OR buyerHouseholdId = ? ORDER BY createdAt DESC LIMIT 50', household.id, household.id);
  return { sessions: rows.map((s) => sessionView(db, s, household.id)) };
}

export async function getC2cSession(db, ctx, sessionId, clockAt) {
  const household = resolveHousehold(db, ctx.actor);
  return { session: sessionView(db, scopedSession(db, sessionId, household.id), household.id) };
}

// POST /api/v2/consumer/c2c/sessions — seller creates a draft.
export async function createC2cSession(db, ctx, body, clockAt) {
  requireObject(body ?? {});
  exactFields(body ?? {}, ['item', 'entitlementId']);
  const household = resolveHousehold(db, ctx.actor);
  const item = body.item && typeof body.item === 'object' ? body.item : {};
  const id = randomId('c2c');
  let entitlementId = null;
  return await tx(db, async () => {
    const access = requireC2cAccess(db, ctx, null, clockAt);
    if (access.mode === 'entitlement' && !body.entitlementId) {
      const ent = reserveEntitlement(db, access.entitlement.id, household.id, 'c2c_session', id, clockAt);
      entitlementId = ent.id;
    } else if (body.entitlementId) {
      const ent = reserveEntitlement(db, body.entitlementId, household.id, 'c2c_session', id, clockAt);
      if (ent.kind !== 'c2c_access') throw conflict('NOT_ALLOWED', 'Entitlement is not a C2C access', { kind: ent.kind });
      entitlementId = ent.id;
    }
    run(db, `INSERT INTO c2c_session(id, sellerHouseholdId, sellerActorId, buyerHouseholdId, buyerActorId, inviteTokenHash, status, itemJson, evidenceJson, declarationJson, weightJson, agreementJson, draftVersion, entitlementId, createdAt, updatedAt)
      VALUES (?, ?, ?, NULL, NULL, NULL, 'draft', ?, '[]', '{}', NULL, NULL, 1, ?, ?, ?)`, [
      id, household.id, ctx.actor.id, JSON.stringify(item).slice(0, 8000), entitlementId, clockAt, clockAt,
    ]);
    audit(db, id, ctx.actor.id, 'created', { accessMode: access.mode }, clockAt);
    return { session: sessionView(db, get(db, 'SELECT * FROM c2c_session WHERE id = ?', id), household.id) };
  });
}

// POST /api/v2/consumer/c2c/sessions/:id/invite — issue buyer invite token.
export async function inviteC2cSession(db, ctx, sessionId, body, clockAt) {
  requireObject(body ?? {});
  exactFields(body ?? {}, []);
  const household = resolveHousehold(db, ctx.actor);
  const session = scopedSession(db, sessionId, household.id);
  if (session.sellerHouseholdId !== household.id) throw forbidden('Only the seller can invite a buyer');
  assertTransition(session, 'invite', clockAt);
  const token = randomToken();
  run(db, "UPDATE c2c_session SET status = 'invited', inviteTokenHash = ?, updatedAt = ? WHERE id = ?", [sha256(token), clockAt, session.id]);
  audit(db, session.id, ctx.actor.id, 'invited', {}, clockAt);
  return { session: sessionView(db, get(db, 'SELECT * FROM c2c_session WHERE id = ?', session.id), household.id), inviteToken: token };
}

// POST /api/v2/consumer/c2c/sessions/:id/accept — buyer accepts via token.
export async function acceptC2cSession(db, ctx, sessionId, body, clockAt) {
  requireObject(body);
  exactFields(body, ['token']);
  const household = resolveHousehold(db, ctx.actor);
  const session = get(db, 'SELECT * FROM c2c_session WHERE id = ?', sessionId);
  if (!session) throw notFound('C2C session not found');
  if (session.status !== 'invited' || !session.inviteTokenHash || session.inviteTokenHash !== sha256(requireString(body.token, 'token', 10, 200))) {
    throw notFound('Invitation not found or already used');
  }
  if (session.sellerHouseholdId === household.id) throw conflict('NOT_ALLOWED', 'Seller cannot accept own session');
  run(db, "UPDATE c2c_session SET status = 'accepted', buyerHouseholdId = ?, buyerActorId = ?, updatedAt = ? WHERE id = ?", [household.id, ctx.actor.id, clockAt, session.id]);
  audit(db, session.id, ctx.actor.id, 'accepted', { buyerHouseholdId: household.id }, clockAt);
  return { session: sessionView(db, get(db, 'SELECT * FROM c2c_session WHERE id = ?', session.id), household.id) };
}

// POST /api/v2/consumer/c2c/sessions/:id/item — update item draft (pre-declaration).
export async function updateC2cItem(db, ctx, sessionId, body, clockAt) {
  requireObject(body);
  exactFields(body, ['item']);
  const household = resolveHousehold(db, ctx.actor);
  const session = scopedSession(db, sessionId, household.id);
  assertTransition(session, 'item', clockAt);
  const item = requireObject(body.item);
  const version = session.draftVersion + 1;
  run(db, 'UPDATE c2c_session SET itemJson = ?, draftVersion = ?, updatedAt = ? WHERE id = ?', [JSON.stringify(item).slice(0, 8000), version, clockAt, session.id]);
  audit(db, session.id, ctx.actor.id, 'item_updated', { draftVersion: version }, clockAt);
  return { session: sessionView(db, get(db, 'SELECT * FROM c2c_session WHERE id = ?', session.id), household.id) };
}

// POST /api/v2/consumer/c2c/sessions/:id/declare — file declaration form 107/119.
export async function declareC2cSession(db, ctx, sessionId, body, clockAt) {
  requireObject(body);
  exactFields(body, ['form', 'fields']);
  const household = resolveHousehold(db, ctx.actor);
  const session = scopedSession(db, sessionId, household.id);
  assertTransition(session, 'declare', clockAt);
  const form = requireEnum(body.form, 'form', DECLARATION_FORMS);
  const fields = requireObject(body.fields ?? {});
  const role = session.sellerHouseholdId === household.id ? 'seller' : 'buyer';
  const declaration = { form, role, fields: JSON.parse(JSON.stringify(fields)), declaredByActorId: ctx.actor.id, declaredAt: iso(clockAt), version: `${AGREEMENT_VERSION}:decl-${role}` };
  const existing = JSON.parse(session.declarationJson ?? '{}');
  const merged = { ...existing, [role]: declaration };
  run(db, "UPDATE c2c_session SET declarationJson = ?, status = 'declared', updatedAt = ? WHERE id = ?", [JSON.stringify(merged), clockAt, session.id]);
  audit(db, session.id, ctx.actor.id, 'declared', { form, role }, clockAt);
  return { session: sessionView(db, get(db, 'SELECT * FROM c2c_session WHERE id = ?', session.id), household.id) };
}

// POST /api/v2/consumer/c2c/sessions/:id/weigh — control weight vs declared weight, ±5 % rule.
export async function weighC2cSession(db, ctx, sessionId, body, clockAt) {
  requireObject(body);
  exactFields(body, ['controlWeightGrams', 'declaredWeightGrams']);
  const household = resolveHousehold(db, ctx.actor);
  const session = scopedSession(db, sessionId, household.id);
  assertTransition(session, 'weigh', clockAt);
  const control = requireInt(body.controlWeightGrams, 'controlWeightGrams', 1, 100000000);
  const declared = body.declaredWeightGrams === undefined || body.declaredWeightGrams === null
    ? control
    : requireInt(body.declaredWeightGrams, 'declaredWeightGrams', 1, 100000000);
  const deltaGrams = control - declared;
  // |Δ| / control ≤ 5 % → within tolerance (basis points of control weight).
  const deltaBp = Math.round(Math.abs(deltaGrams) * 10000 / control);
  const withinTolerance = deltaBp <= WEIGHT_TOLERANCE_BP;
  const weight = { controlWeightGrams: control, declaredWeightGrams: declared, deltaGrams, deltaBp, toleranceBp: WEIGHT_TOLERANCE_BP, withinTolerance, weighedByActorId: ctx.actor.id, weighedAt: iso(clockAt) };
  const evidence = JSON.parse(session.evidenceJson ?? '[]');
  evidence.push({ type: 'control_weight', ...weight });
  run(db, 'UPDATE c2c_session SET weightJson = ?, evidenceJson = ?, status = ?, updatedAt = ? WHERE id = ?', [
    JSON.stringify(weight), JSON.stringify(evidence), withinTolerance ? 'weighed' : 'weighed', clockAt, session.id,
  ]);
  audit(db, session.id, ctx.actor.id, 'weighed', { deltaBp, withinTolerance }, clockAt);
  const view = sessionView(db, get(db, 'SELECT * FROM c2c_session WHERE id = ?', session.id), household.id);
  if (!withinTolerance) {
    view.weightDiscrepancy = { deltaBp, toleranceBp: WEIGHT_TOLERANCE_BP, message: 'Контрольный вес отклоняется более чем на ±5 % — сделка помечена для проверки, подписание соглашения заблокировано до повторного взвешивания.' };
  }
  return { session: view };
}

// POST /api/v2/consumer/c2c/sessions/:id/agreement — sign versioned agreement.
export async function agreeC2cSession(db, ctx, sessionId, body, clockAt) {
  requireObject(body);
  exactFields(body, ['termsAccepted']);
  const household = resolveHousehold(db, ctx.actor);
  const session = scopedSession(db, sessionId, household.id);
  assertTransition(session, 'agreement', clockAt);
  requireBool(body.termsAccepted, 'termsAccepted');
  const weight = session.weightJson ? JSON.parse(session.weightJson) : null;
  if (weight && !weight.withinTolerance) {
    throw conflict('WEIGHT_DISCREPANCY', 'Agreement is blocked until the control weight is within ±5 %', { deltaBp: weight.deltaBp });
  }
  const declaration = JSON.parse(session.declarationJson ?? '{}');
  const bothDeclared = declaration.seller && declaration.buyer;
  if (!bothDeclared) throw conflict('DECLARATION_INCOMPLETE', 'Both parties must file declarations before agreement', { missing: !declaration.seller ? 'seller' : 'buyer' });
  const agreement = { version: AGREEMENT_VERSION, acceptedByActorId: ctx.actor.id, acceptedHouseholdId: household.id, acceptedAt: iso(clockAt), weightSnapshot: weight };
  const existing = session.agreementJson ? JSON.parse(session.agreementJson) : {};
  const role = session.sellerHouseholdId === household.id ? 'seller' : 'buyer';
  const merged = { ...existing, [role]: agreement, version: AGREEMENT_VERSION };
  const bothSigned = merged.seller && merged.buyer;
  run(db, 'UPDATE c2c_session SET agreementJson = ?, status = ?, updatedAt = ? WHERE id = ?', [
    JSON.stringify(merged), bothSigned ? 'agreed' : session.status, clockAt, session.id,
  ]);
  audit(db, session.id, ctx.actor.id, 'agreement_accepted', { version: AGREEMENT_VERSION, role }, clockAt);
  return { session: sessionView(db, get(db, 'SELECT * FROM c2c_session WHERE id = ?', session.id), household.id) };
}

// POST /api/v2/consumer/c2c/sessions/:id/close|cancel|dispute — terminal transitions.
export async function transitionC2cSession(db, ctx, sessionId, action, body, clockAt) {
  requireObject(body ?? {});
  exactFields(body ?? {}, ['reason']);
  const household = resolveHousehold(db, ctx.actor);
  const session = scopedSession(db, sessionId, household.id);
  assertTransition(session, action, clockAt);
  const next = { close: 'closed', cancel: 'cancelled', dispute: 'disputed' }[action];
  return await tx(db, async () => {
    run(db, 'UPDATE c2c_session SET status = ?, updatedAt = ? WHERE id = ?', [next, clockAt, session.id]);
    if (['cancelled', 'disputed'].includes(next) && session.entitlementId) {
      releaseEntitlement(db, session.entitlementId, clockAt);
      run(db, 'UPDATE c2c_session SET entitlementId = NULL WHERE id = ?', [session.id]);
    }
    audit(db, session.id, ctx.actor.id, action, { reason: typeof body.reason === 'string' ? body.reason.slice(0, 300) : null }, clockAt);
    return { session: sessionView(db, get(db, 'SELECT * FROM c2c_session WHERE id = ?', session.id), household.id) };
  });
}
