import crypto from 'node:crypto';
import { appendDenial, parseJson } from './db.js';
import { forbiddenError, notFoundError, nowIso, randomId, sha256 } from './util.js';

export const DEMO_PASSWORD = 'balans-demo-7302';

export function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

export function makePasswordRecord(login, password = DEMO_PASSWORD) {
  const salt = `demo-salt-${login}`;
  return { salt, hash: hashPassword(password, salt) };
}

function timingEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

export function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0) out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

export function loginRateLimited(db, login, ip) {
  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const row = db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE login=? AND ip=? AND at>?').get(login, ip, since);
  return row.n >= 5;
}

export function recordLoginFailure(db, login, ip) {
  db.prepare('INSERT INTO login_failures(login,ip,at) VALUES(?,?,?)').run(login, ip, nowIso());
}

export function createSession(db, user, req) {
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(32).toString('base64url');
  const id = randomId('ses');
  const now = nowIso();
  const expires = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO sessions(id,user_id,token_hash,csrf_hash,csrf_token,created_at,expires_at,ip) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, user.id, sha256(token), sha256(csrf), csrf, now, expires, req.socket.remoteAddress || null);
  return { id, token, csrfToken: csrf, expiresAt: expires };
}

export function currentSession(db, req) {
  const token = parseCookies(req).balance_sid;
  if (!token) return null;
  const row = db.prepare('SELECT * FROM sessions WHERE token_hash=? AND revoked_at IS NULL').get(sha256(token));
  if (!row || row.expires_at <= nowIso()) return null;
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(row.user_id);
  if (!user) return null;
  return { session: row, user, csrfToken: row.csrf_token };
}

export function validateCsrf(auth, req) {
  const token = req.headers['x-csrf-token'];
  if (!auth || !token || !timingEqual(sha256(String(token)), auth.session.csrf_hash)) {
    throw forbiddenError('CSRF token is missing or invalid');
  }
}

export function revokeSession(db, sessionId) {
  db.prepare('UPDATE sessions SET revoked_at=? WHERE id=?').run(nowIso(), sessionId);
}

export function activeGrants(db, userId) {
  const now = nowIso();
  return db.prepare(`SELECT * FROM grants WHERE user_id=? AND valid_from<=? AND (valid_to IS NULL OR valid_to>?) AND revoked_at IS NULL`)
    .all(userId, now, now)
    .map((row) => ({ ...row, scope: parseJson(row.scope_json, {}) }));
}

function scopeValueMatches(grantValue, requestedValue) {
  if (grantValue === undefined || grantValue === null) return true;
  if (Array.isArray(requestedValue)) {
    const requested = requestedValue;
    return Array.isArray(grantValue) ? requested.some((value) => grantValue.includes(value)) : requested.includes(grantValue);
  }
  if (Array.isArray(grantValue)) return grantValue.includes(requestedValue);
  return grantValue === requestedValue;
}

export function scopeMatches(grantScope, requested = {}) {
  if (!grantScope || typeof grantScope !== 'object') return true;
  for (const key of ['region', 'facilityId', 'accountId', 'payer', 'resource']) {
    if (grantScope[key] !== undefined && !scopeValueMatches(grantScope[key], requested[key])) return false;
  }
  if (grantScope.accounts !== undefined && !scopeValueMatches(grantScope.accounts, requested.accountId)) return false;
  if (grantScope.facilities !== undefined && !scopeValueMatches(grantScope.facilities, requested.facilityId)) return false;
  return true;
}

export function hasCapability(db, userId, capability, requested = {}) {
  return activeGrants(db, userId).some((grant) => grant.capability === capability && scopeMatches(grant.scope, requested));
}

export function capabilitiesFor(db, userId) {
  return activeGrants(db, userId).map((grant) => ({ id: grant.id, capability: grant.capability, scope: grant.scope, validTo: grant.valid_to }));
}

export function requireCapability(db, user, capability, requested = {}) {
  if (hasCapability(db, user.id, capability, requested)) return true;
  const err = forbiddenError(`missing grant: ${capability}`);
  err.details = { capability, reason: 'missing grant' };
  throw err;
}

export function anyFacilityAccess(db, userId, facility) {
  return activeGrants(db, userId).some((grant) => scopeMatches(grant.scope, { region: facility.region, facilityId: facility.id }));
}

export function requireFacilityScope(db, user, facilityId) {
  const facility = db.prepare('SELECT * FROM facilities WHERE id=?').get(facilityId);
  if (!facility || !anyFacilityAccess(db, user.id, facility)) throw notFoundError('unknown or out-of-scope facility');
  return facility;
}

export function requireAccountScope(db, user, accountId) {
  const account = db.prepare('SELECT * FROM accounts WHERE id=?').get(accountId);
  if (!account) throw notFoundError('unknown or out-of-scope account');
  const facility = db.prepare('SELECT * FROM facilities WHERE id=?').get(account.facility_id);
  const scope = { region: facility?.region, facilityId: account.facility_id, accountId: account.id, resource: account.resource };
  const access = activeGrants(db, user.id).some((grant) =>
    [undefined, 'post', 'landlord'].some((payer) => scopeMatches(grant.scope, { ...scope, payer })));
  if (!access) throw notFoundError('unknown or out-of-scope account');
  return account;
}

export function denyAndThrow(db, { actorId = null, route, reason, scope = {}, capability = null }, err) {
  appendDenial(db, { actorId, route, reason, scope, capability });
  throw err;
}

export function landingFor(user) {
  if (user.login.startsWith('employee')) return '/today';
  if (user.login.startsWith('manager')) return '/today';
  if (user.login.startsWith('maker') || user.login.startsWith('checker') || user.login.startsWith('poster')) return '/tariffs';
  if (user.login.startsWith('it')) return '/config';
  if (user.login.startsWith('security')) return '/audit';
  return '/network';
}
