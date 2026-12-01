// Family circle of care (KF-T3-01/KF-T3-02): payer invites members, every
// member grants scoped consents (152-ФЗ prospective revocation), missions run
// under cooling-hold for sensitive COD errands, and the anti-fraud beacon arms
// only with explicit consent + family-plan entitlement.

import { randomId, randomToken, sha256, requireObject, exactFields, requireString, requireEnum, requireInt, requireBool, badInput, conflict, forbidden, notFound, iso } from '../util.js';
import { get, all, run, tx } from '../db.js';
import { BREAKTHROUGH_SCENARIO } from './catalog.js';
import { resolveHousehold, syncPendingCheckouts } from './memberships.js';
import { grantEntitlement } from './entitlements.js';

export const CONSENT_PURPOSES = ['missions', 'postcards', 'care', 'beacon', 'tracking_visibility'];
export const CONSENT_VERSION = 'family-consent-2026-12-01';
export const MISSION_KINDS = ['pickup_proxy', 'care_visit', 'postcard_for', 'errand'];
export const COOLING_HOLD_MS = 2 * 60 * 60 * 1000; // «Семейный маячок»: sensitive COD missions hold 2h
export const MAX_FAMILY_MEMBERS = 4;

function memberView(db, member) {
  if (!member) return null;
  const consents = all(db, 'SELECT * FROM family_consent WHERE memberId = ? ORDER BY createdAt DESC', member.id);
  const missions = all(db, 'SELECT * FROM family_mission WHERE memberId = ? ORDER BY createdAt DESC LIMIT 20', member.id);
  return {
    id: member.id,
    memberKind: member.memberKind,
    recipientId: member.recipientId,
    displayLabel: member.displayLabel,
    status: member.status,
    beaconThresholdKop: member.beaconThresholdKop,
    privacyScope: JSON.parse(member.privacyScopeJson ?? '{}'),
    inviteExpiresAt: member.inviteExpiresAt ? iso(member.inviteExpiresAt) : null,
    createdAt: iso(member.createdAt),
    respondedAt: member.respondedAt ? iso(member.respondedAt) : null,
    consents: consents.map((c) => ({
      id: c.id, purpose: c.purpose, granted: c.granted === 1,
      scope: JSON.parse(c.scopeJson ?? '{}'), version: c.version,
      supersededAt: c.supersededAt ? iso(c.supersededAt) : null, createdAt: iso(c.createdAt),
    })),
    missions: missions.map(missionView),
  };
}

function missionView(m) {
  return {
    id: m.id, memberId: m.memberId, householdId: m.householdId, kind: m.kind,
    parcelId: m.parcelId, label: m.label, cod: m.cod === 1, amountKop: m.amountKop,
    status: m.status, holdUntil: m.holdUntil ? iso(m.holdUntil) : null,
    result: m.resultJson ? JSON.parse(m.resultJson) : null,
    createdAt: iso(m.createdAt), updatedAt: iso(m.updatedAt),
  };
}

function activeConsent(db, memberId, purpose) {
  return get(db, "SELECT * FROM family_consent WHERE memberId = ? AND purpose = ? AND granted = 1 AND supersededAt IS NULL ORDER BY createdAt DESC LIMIT 1", memberId, purpose);
}

function requireConsent(db, memberId, purpose, clockAt) {
  const consent = activeConsent(db, memberId, purpose);
  if (!consent) {
    const err = conflict('CONSENT_REQUIRED', `Member has not granted '${purpose}' consent`, { purpose });
    err.status = 403; throw err;
  }
  return consent;
}

export async function familyView(db, ctx, clockAt) {
  const household = resolveHousehold(db, ctx.actor);
  await syncPendingCheckouts(db, household.id, ctx, clockAt).catch(() => {});
  const members = all(db, 'SELECT * FROM family_member WHERE householdId = ? ORDER BY createdAt', household.id);
  const missions = all(db, 'SELECT * FROM family_mission WHERE householdId = ? ORDER BY createdAt DESC LIMIT 50', household.id);
  const beaconEntitlement = get(db, "SELECT * FROM service_entitlement WHERE householdId = ? AND kind = 'beacon' AND status = 'available' ORDER BY createdAt DESC LIMIT 1", household.id);
  return {
    members: members.map((m) => memberView(db, m)),
    missions: missions.map(missionView),
    beaconEntitlement: beaconEntitlement ? { id: beaconEntitlement.id, status: beaconEntitlement.status, expiresAt: beaconEntitlement.expiresAt ? iso(beaconEntitlement.expiresAt) : null } : null,
    limits: { maxMembers: MAX_FAMILY_MEMBERS, consentVersion: CONSENT_VERSION, coolingHoldMs: COOLING_HOLD_MS },
  };
}

// POST /api/v2/consumer/family/invitations — payer invites a member.
export async function createInvitation(db, ctx, body, clockAt) {
  requireObject(body);
  exactFields(body, ['displayLabel', 'memberKind', 'recipientId', 'beaconThresholdKop', 'privacyScope']);
  const household = resolveHousehold(db, ctx.actor);
  const displayLabel = requireString(body.displayLabel, 'displayLabel', 1, 120);
  const memberKind = body.memberKind ?? 'external';
  requireEnum(memberKind, 'memberKind', ['recipient', 'external']);
  let recipientId = null;
  if (memberKind === 'recipient') {
    recipientId = requireString(body.recipientId, 'recipientId', 1, 120);
    const recipient = get(db, 'SELECT * FROM household_recipient WHERE id = ? AND householdId = ?', recipientId, household.id);
    if (!recipient) throw notFound('Recipient not found in this household');
  }
  const count = get(db, 'SELECT COUNT(*) AS n FROM family_member WHERE householdId = ? AND status != \'revoked\'', household.id).n;
  if (count >= MAX_FAMILY_MEMBERS) throw conflict('FAMILY_LIMIT', `Family circle is limited to ${MAX_FAMILY_MEMBERS} members`, { maxMembers: MAX_FAMILY_MEMBERS });
  const beaconThresholdKop = body.beaconThresholdKop === undefined || body.beaconThresholdKop === null ? null : requireInt(body.beaconThresholdKop, 'beaconThresholdKop', 0, 100000000);
  const privacyScope = body.privacyScope && typeof body.privacyScope === 'object' ? body.privacyScope : {};
  const token = randomToken();
  const id = randomId('fmem');
  const inviteExpiresAt = clockAt + 7 * 24 * 60 * 60 * 1000;
  run(db, `INSERT INTO family_member(id, householdId, memberKind, recipientId, displayLabel, inviteTokenHash, inviteExpiresAt, status, privacyScopeJson, beaconThresholdKop, createdAt, respondedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL)`, [
    id, household.id, memberKind, recipientId, displayLabel, sha256(token), inviteExpiresAt,
    JSON.stringify(privacyScope), beaconThresholdKop, clockAt,
  ]);
  return { member: memberView(db, get(db, 'SELECT * FROM family_member WHERE id = ?', id)), inviteToken: token, inviteExpiresAt: iso(inviteExpiresAt) };
}

// POST /api/v2/consumer/family/invitations/accept — invitee accepts and grants consents.
export async function acceptInvitation(db, ctx, body, clockAt) {
  requireObject(body);
  exactFields(body, ['token', 'consents', 'displayLabel']);
  const token = requireString(body.token, 'token', 10, 200);
  const tokenHash = sha256(token);
  const member = get(db, 'SELECT * FROM family_member WHERE inviteTokenHash = ? AND status = \'pending\'', tokenHash);
  if (!member) throw notFound('Invitation not found or already used');
  if (member.inviteExpiresAt !== null && member.inviteExpiresAt <= clockAt) {
    run(db, "UPDATE family_member SET status = 'revoked' WHERE id = ?", [member.id]);
    throw conflict('INVITE_EXPIRED', 'Invitation link has expired');
  }
  const consents = Array.isArray(body.consents) ? body.consents : [];
  for (const c of consents) {
    requireObject(c);
    exactFields(c, ['purpose', 'granted', 'scope']);
    requireEnum(c.purpose, 'consents.purpose', CONSENT_PURPOSES);
    requireBool(c.granted, 'consents.granted');
  }
  const displayLabel = typeof body.displayLabel === 'string' ? body.displayLabel.slice(0, 120) : member.displayLabel;
  return await tx(db, async () => {
    run(db, "UPDATE family_member SET status = 'active', displayLabel = ?, respondedAt = ?, inviteTokenHash = NULL WHERE id = ?",
      [displayLabel, clockAt, member.id]);
    for (const c of consents) {
      run(db, 'INSERT INTO family_consent(id, memberId, purpose, scopeJson, granted, version, supersededAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)', [
        randomId('fcons'), member.id, c.purpose, JSON.stringify({ ...(c.scope ?? {}), acceptedByActorId: ctx.actor.id, acceptedHouseholdId: ctx.actor.householdId ?? null }), c.granted ? 1 : 0, CONSENT_VERSION, clockAt,
      ]);
    }
    return { member: memberView(db, get(db, 'SELECT * FROM family_member WHERE id = ?', member.id)) };
  });
}

// POST /api/v2/consumer/family/members/:id/consent — update one consent scope (prospective revocation).
export async function updateConsent(db, ctx, memberId, body, clockAt) {
  requireObject(body);
  exactFields(body, ['purpose', 'granted', 'scope']);
  const household = resolveHousehold(db, ctx.actor);
  const member = get(db, 'SELECT * FROM family_member WHERE id = ? AND householdId = ?', memberId, household.id);
  if (!member) throw notFound('Family member not found');
  requireEnum(body.purpose, 'purpose', CONSENT_PURPOSES);
  requireBool(body.granted, 'granted');
  const scope = body.scope && typeof body.scope === 'object' ? body.scope : {};
  return await tx(db, async () => {
    run(db, 'UPDATE family_consent SET supersededAt = ? WHERE memberId = ? AND purpose = ? AND supersededAt IS NULL', [clockAt, member.id, body.purpose]);
    run(db, 'INSERT INTO family_consent(id, memberId, purpose, scopeJson, granted, version, supersededAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)', [
      randomId('fcons'), member.id, body.purpose, JSON.stringify({ ...scope, updatedByActorId: ctx.actor.id }), body.granted ? 1 : 0, `${CONSENT_VERSION}+${clockAt}`, clockAt,
    ]);
    return { member: memberView(db, get(db, 'SELECT * FROM family_member WHERE id = ?', member.id)) };
  });
}

// POST /api/v2/consumer/family/members/:id/status — pause/resume/revoke member.
export async function setMemberStatus(db, ctx, memberId, body, clockAt) {
  requireObject(body);
  exactFields(body, ['status']);
  const household = resolveHousehold(db, ctx.actor);
  const member = get(db, 'SELECT * FROM family_member WHERE id = ? AND householdId = ?', memberId, household.id);
  if (!member) throw notFound('Family member not found');
  const status = requireEnum(body.status, 'status', ['active', 'paused', 'revoked']);
  return await tx(db, async () => {
    if (status === 'revoked') {
      run(db, 'UPDATE family_consent SET supersededAt = ? WHERE memberId = ? AND supersededAt IS NULL', [clockAt, member.id]);
      run(db, "UPDATE family_mission SET status = 'cancelled', updatedAt = ? WHERE memberId = ? AND status IN ('requested','cooling_hold','accepted','in_progress')", [clockAt, member.id]);
    }
    run(db, 'UPDATE family_member SET status = ?, respondedAt = COALESCE(respondedAt, ?) WHERE id = ?', [status, clockAt, member.id]);
    return { member: memberView(db, get(db, 'SELECT * FROM family_member WHERE id = ?', member.id)) };
  });
}

// POST /api/v2/consumer/family/missions — request a mission for an active member.
export async function createMission(db, ctx, body, clockAt) {
  requireObject(body);
  exactFields(body, ['memberId', 'kind', 'label', 'parcelId', 'cod', 'amountKop']);
  const household = resolveHousehold(db, ctx.actor);
  const member = get(db, 'SELECT * FROM family_member WHERE id = ? AND householdId = ?', body.memberId, household.id);
  if (!member) throw notFound('Family member not found');
  if (member.status !== 'active') throw conflict('NOT_ALLOWED', 'Member is not active', { status: member.status });
  const kind = requireEnum(body.kind, 'kind', MISSION_KINDS);
  const label = requireString(body.label, 'label', 1, 200);
  const cod = body.cod === true || body.cod === 1;
  const amountKop = body.amountKop === undefined || body.amountKop === null ? null : requireInt(body.amountKop, 'amountKop', 0, 100000000);
  if (cod) {
    requireConsent(db, member.id, 'missions', clockAt);
    if (member.beaconThresholdKop !== null && amountKop !== null && amountKop > member.beaconThresholdKop) {
      requireConsent(db, member.id, 'beacon', clockAt);
    }
  } else {
    requireConsent(db, member.id, 'missions', clockAt);
  }
  const consent = activeConsent(db, member.id, 'missions');
  const holdUntil = cod ? clockAt + COOLING_HOLD_MS : null;
  const status = cod ? 'cooling_hold' : 'requested';
  const id = randomId('fmis');
  run(db, `INSERT INTO family_mission(id, memberId, householdId, kind, parcelId, label, cod, amountKop, consentId, status, holdUntil, resultJson, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`, [
    id, member.id, household.id, kind, body.parcelId ?? null, label, cod ? 1 : 0, amountKop, consent?.id ?? null, status, holdUntil, clockAt, clockAt,
  ]);
  return { mission: missionView(get(db, 'SELECT * FROM family_mission WHERE id = ?', id)) };
}

// POST /api/v2/consumer/family/missions/:id/respond — member-side or payer-side transition.
export async function respondMission(db, ctx, missionId, body, clockAt) {
  requireObject(body);
  exactFields(body, ['action', 'result']);
  const household = resolveHousehold(db, ctx.actor);
  const mission = get(db, 'SELECT * FROM family_mission WHERE id = ? AND householdId = ?', missionId, household.id);
  if (!mission) throw notFound('Mission not found');
  const action = requireEnum(body.action, 'action', ['accept', 'start', 'complete', 'cancel', 'reject']);
  const allowed = {
    requested: ['accept', 'cancel', 'reject'],
    cooling_hold: ['accept', 'cancel', 'reject'],
    accepted: ['start', 'cancel'],
    in_progress: ['complete', 'cancel'],
  };
  const from = mission.status;
  if (!(allowed[from] ?? []).includes(action)) {
    throw conflict('INVALID_TRANSITION', `Cannot '${action}' a mission in status '${from}'`, { status: from });
  }
  if (action === 'accept' && mission.holdUntil !== null && mission.holdUntil > clockAt) {
    throw conflict('COOLING_HOLD', 'Mission is inside the cooling hold window', { holdUntil: iso(mission.holdUntil) });
  }
  const next = { accept: 'accepted', start: 'in_progress', complete: 'completed', cancel: 'cancelled', reject: 'rejected' }[action];
  run(db, 'UPDATE family_mission SET status = ?, resultJson = COALESCE(?, resultJson), updatedAt = ? WHERE id = ?', [
    next, body.result ? JSON.stringify(body.result).slice(0, 4000) : null, clockAt, mission.id,
  ]);
  return { mission: missionView(get(db, 'SELECT * FROM family_mission WHERE id = ?', mission.id)) };
}
