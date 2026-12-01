import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, getClock, tx } from './db.js';
import { seedDatabase, PRICE_VERSION, TERMS_VERSION } from './seed.js';
import {
  actorFixtureLogin,
  catalogView,
  checkoutQuote,
  companyView,
  familyView,
  homeView,
  invoiceView,
  postBenefit,
  postReturn,
  postSubscriptionAction,
  postWindow,
  processClock,
  publishCatalog,
  reportView,
  recordEvent,
  resolveWindow,
  updateFirmUser,
  updateLocationLimit
} from './operations.js';
import { businessRateRow, computeBusinessQuote, computeHomeQuote, currentPriceBook, homeQuoteInput, positiveBusinessQuoteInput, priceBookByVersion } from './quotes.js';
import { computeAdminModel, computeHomeTermsScenario, scalePreset, creditMath } from './model.js';
import { computeFunnel } from './funnel.js';
import { all, get, run, MIGRATIONS } from './db.js';
import { canonicalize, csvEscape, conflict, iso, exactFields, requireEnum, requireString, parseIso, problem, randomToken, sha256, validateIdempotencyKey } from './util.js';
import { companyLocation, familyRecipient, releaseWindow, scopedWindow, trackedParcel } from './portal-scopes.js';
import { locationGrants, saveTelemetry, scopedActor, waitlistChoice } from './session-events.js';
import { moscowCollectionCutoff, scopedSubscription, verifiedBranchAt } from './scopes.js';
import { writeAuditEvent, writeAuditEventSafely } from './audit.js';
import { loadConfig, paymentProviderView } from './config.js';
import { corporateV2Mutation, corporateV2Query } from './corporate/routes.js';
import { executeBillingMutation, isBillingMutationPath, isBillingReadPath, scopedPaymentView } from './billing-integration.js';
import { consumerMutation, consumerQuery, isConsumerMutationPath, isConsumerReadPath } from './consumer/index.js';
import { billingReturnPage, offlineCheckoutPage } from './payment-pages.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC_DIR = join(ROOT, 'public');
const DATA_DIR = join(ROOT, 'data');
const DB_PATH = process.env.PREMIUM_DB || process.env.T3_DB_PATH || join(DATA_DIR, 't3.sqlite');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.map': 'application/json', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8' };

const API_CONTRACT_VERSION = 'api-contract-2026-12-01-e1-1';
const COMMERCIAL_SCENARIOS = ['adjudicated-2026-11', 'breakthrough-2026-12-demo'];

function structuredLog(level, event, fields = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), level, event, service: 'pochta-premium-t3', ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
}

function healthPayload() {
  return {
    status: 'ok',
    service: 'pochta-premium-t3',
    contractVersion: API_CONTRACT_VERSION,
    at: new Date().toISOString()
  };
}

function readinessPayload(db) {
  const checks = {};
  try {
    get(db, 'SELECT 1 AS ok');
    checks.database = 'ok';
  } catch (error) {
    checks.database = `failed:${error.code ?? 'error'}`;
  }
  try {
    const rows = all(db, 'SELECT id FROM schema_migration ORDER BY id');
    const ids = new Set(rows.map((row) => row.id));
    const missing = MIGRATIONS.filter((migration) => !ids.has(migration.id)).map((migration) => migration.id);
    checks.migrations = missing.length ? `missing:${missing.join(',')}` : 'ok';
  } catch (error) {
    checks.migrations = `failed:${error.code ?? 'error'}`;
  }
  try {
    const clockAt = getClock(db);
    checks.fixtureClock = Number.isFinite(clockAt) ? 'ok' : 'failed';
    checks.priceBook = currentPriceBook(db, clockAt)?.version ? 'ok' : 'missing';
  } catch (error) {
    checks.fixtureClock = `failed:${error.code ?? 'error'}`;
    checks.priceBook = checks.priceBook ?? 'unknown';
  }
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
    checks.writeTransaction = 'ok';
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    checks.writeTransaction = `failed:${error.code ?? 'error'}`;
  }
  const ready = Object.values(checks).every((value) => value === 'ok');
  return { status: ready ? 'ready' : 'not_ready', checks, schemaVersion: MIGRATIONS.at(-1)?.id ?? null, contractVersion: API_CONTRACT_VERSION };
}

function versionPayload(db) {
  const sqliteLocation = typeof db?.location === 'function' ? db.location() : null;
  const persistent = typeof sqliteLocation === 'string' && sqliteLocation.length > 0 && sqliteLocation !== ':memory:';
  return {
    service: 'pochta-premium-t3',
    contractVersion: API_CONTRACT_VERSION,
    schemaVersion: MIGRATIONS.at(-1)?.id ?? null,
    migrations: MIGRATIONS.map(({ id, title }) => ({ id, title })),
    commercialScenarios: COMMERCIAL_SCENARIOS.map((scenarioKey) => ({ scenarioKey, status: scenarioKey === 'adjudicated-2026-11' ? 'implemented-authoritative' : 'versioned-demonstration' })),
    node: process.version,
    database: { engine: 'sqlite', storageKind: persistent ? 'file' : 'memory', persistent, productionManagedService: false }
  };
}

function auditAction(pathname) {
  if (pathname === '/api/login') return 'auth.login';
  if (pathname === '/api/logout') return 'auth.logout';
  if (pathname.startsWith('/api/admin/')) return `admin.${pathname.split('/').filter(Boolean).at(-1)}`;
  if (pathname.startsWith('/api/quotes/')) return 'quote.create';
  if (pathname === '/api/checkout') return 'checkout.simulated';
  if (pathname.startsWith('/api/sub/')) return 'subscription.lifecycle';
  if (pathname.startsWith('/api/company/')) return 'company.configuration';
  if (pathname === '/api/returns') return 'returns.intake';
  if (pathname.startsWith('/api/windows')) return 'windows.lifecycle';
  if (pathname.startsWith('/api/benefits/')) return 'benefits.lifecycle';
  return 'api.mutation';
}

export function resetDemo(path = DB_PATH) {
  rmSync(path, { force: true });
  rmSync(`${path}-wal`, { force: true });
  rmSync(`${path}-shm`, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  const db = openDatabase(path);
  seedDatabase(db);
  db.close();
}

export function openSeededDb(path = DB_PATH) {
  const db = openDatabase(path);
  seedDatabase(db);
  return db;
}

function send(res, status, body, headers = {}) {
  const isHtml = typeof body === 'string' && body.startsWith('<!doctype');
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': isHtml ? 'text/html; charset=utf-8' : headers['content-type'] ?? 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'",
    'x-frame-options': 'DENY',
    ...headers
  });
  res.end(data);
}

function sendError(res, error) {
  const busy = error.errcode === 5 || error.errcode === 6;
  const status = error.statusCode ?? error.status ?? (busy ? 503 : 500);
  const code = status === 500 ? 'INTERNAL' : busy ? 'BUSY' : error.code ?? 'INVALID_INPUT';
  send(res, status, { error: { code, message: status === 500 ? 'Internal error' : busy ? 'Retry the request' : error.message, details: error.details ?? {} } });
}

function parseCookies(header = '') {
  const result = {};
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (!['pp_session', 'pp_csrf'].includes(key)) continue;
    try { result[key] = decodeURIComponent(rest.join('=')); } catch { return {}; }
  }
  return result;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw problem(413, 'REQUEST_TOO_LARGE', 'Request body exceeds the 65536-byte demo limit');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type && !['application/json', 'application/x-www-form-urlencoded'].includes(type)) {
    throw problem(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json or application/x-www-form-urlencoded');
  }
  if (type === 'application/json') {
    if (!raw) return { input: {}, transport: 'json' };
    try { return { input: JSON.parse(raw), transport: 'json' }; } catch { throw problem(400, 'INVALID_INPUT', 'Malformed JSON'); }
  }
  const params = new URLSearchParams(raw);
  const input = {};
  for (const [key, value] of params) if (input[key] === undefined) input[key] = value;
  return { input, transport: 'form' };
}

function normalizeInput(input) {
  const output = {};
  const stringFields = new Set(['quoteId', 'slotId', 'jobRef', 'sourceRef', 'fixtureUnitId', 'fixtureKey', 'version', 'termsVersion', 'effectiveAt', 'startAt', 'actualAt', 'to', 'disposition', 'evidenceCode', 'preset', 'parcelId', 'locationId', 'entryId', 'action', 'baseVersion', 'changesJson', 'variant', 'correlation']);
  for (const [key, value] of Object.entries(input)) {
    if (key === '_csrf' || key === '_idem') continue;
    if ((key === 'feedbackConsent' || key === 'marketingConsent' || key === 'acceptRecurring') && value === 'on') output[key] = true;
    else if (value === '') output[key] = null;
    else if (value === 'true') output[key] = true;
    else if (value === 'false') output[key] = false;
    else if (/^-?\d+$/.test(value) && !stringFields.has(key)) output[key] = Number(value);
    else output[key] = value;
  }
  return output;
}

function hashSecret(value) {
  return sha256(String(value));
}

function createSession(db, actorId = null) {
  const sid = randomToken();
  const csrf = randomToken();
  const generation = Number(get(db, `INSERT INTO meta VALUES ('sessionGeneration', (SELECT COALESCE(MAX(generation),0) + 1 FROM session))
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value`).value);
  run(db, 'INSERT INTO session(idHash, actorId, csrfHash, expiresAt, generation, createdAt) VALUES (?, ?, ?, ?, ?, ?)', [hashSecret(sid), actorId, hashSecret(csrf), Date.now() + 12 * 60 * 60 * 1000, generation, Date.now()]);
  return { idHash: hashSecret(sid), sid, csrfToken: csrf, actorId, generation };
}

function getSession(db, req) {
  const cookies = parseCookies(req.headers.cookie);
  if (!cookies.pp_session || !cookies.pp_csrf) return null;
  const row = get(db, 'SELECT * FROM session WHERE idHash = ?', hashSecret(cookies.pp_session));
  if (!row || row.expiresAt < Date.now() || row.csrfHash !== hashSecret(cookies.pp_csrf)) return null;
  const actor = scopedActor(db, row.actorId);
  return { ...row, actor, csrfToken: cookies.pp_csrf };
}

function sessionShape(db, session, clockAt) {
  const actor = session.actor;
  return { actorId: actor?.id ?? null, role: actor?.role ?? null, csrfToken: session.csrfToken,
    clockAt: iso(clockAt), householdId: actor?.householdId ?? null, firmId: actor?.firmId ?? null, locationIds: locationGrants(db, actor) };
}

function requireActor(actor, actorId) {
  if (!actor) throw problem(actorId ? 403 : 401, actorId ? 'FORBIDDEN' : 'UNAUTHORIZED', actorId ? 'Seat disabled' : 'Sign in to continue');
}

function authorizeMutation(db, actor, pathname, input, actorId) {
  if (actorId) requireActor(actor, actorId);
  if (/^\/api\/(checkout|benefits|sub|company|returns|windows|admin)(?:\/|$)/.test(pathname) || /^\/api\/v2\/(billing\/(checkout-sessions|payments|renewals)|corporate|consumer)(?:\/|$)/.test(pathname)) requireActor(actor, actorId);
  if (pathname.startsWith('/api/admin/') || validateWindowPath(pathname)) {
    if (actor?.role !== 'post_admin') throw problem(403, 'FORBIDDEN', 'Post admin required');
  }
  if (pathname.startsWith('/api/company/') || pathname === '/api/checkout' && actor?.firmId) {
    if (actor?.role !== 'firm_owner') throw problem(403, 'FORBIDDEN', 'Firm owner required');
  }
  const subscriptionTarget = pathname.match(/^\/api\/sub\/([^/]+)$/);
  if (subscriptionTarget) scopedSubscription(db, decodeURIComponent(subscriptionTarget[1]), actor);
  const companyTarget = pathname.match(/^\/api\/company\/(locations|users)\/([^/]+)$/);
  if (companyTarget) {
    const id = decodeURIComponent(companyTarget[2]);
    const hasTarget = companyTarget[1] === 'locations' ? locationGrants(db, actor).includes(id) : Boolean(get(db, 'SELECT 1 FROM firm_seat WHERE actorId = ? AND firmId = ?', id, actor.firmId));
    if (!hasTarget) throw problem(404, 'NOT_FOUND', 'Company object is outside firm scope');
  }
  if ((pathname === '/api/windows' || pathname === '/api/returns') && actor?.firmId) {
    if (!locationGrants(db, actor).includes(input.locationId)) throw problem(403, 'FORBIDDEN', 'Location outside active grants');
  }
}

function sessionCookies(session) {
  return [
    `pp_session=${encodeURIComponent(session.sid)}; Path=/; HttpOnly; SameSite=Lax`,
    `pp_csrf=${encodeURIComponent(session.csrfToken)}; Path=/; HttpOnly; SameSite=Lax`
  ];
}

function ensureSession(db, req) {
  const existing = getSession(db, req);
  if (existing) return { session: existing, setCookies: [] };
  const session = createSession(db, null);
  return { session: { ...session, actor: null }, setCookies: sessionCookies(session) };
}

function requireCsrf(session, rawInput, req) {
  const token = req.headers['x-csrf-token'] ?? rawInput._csrf;
  if (!session || token !== session.csrfToken) throw problem(403, 'FORBIDDEN', 'Недействительный CSRF token');
}

function wantsHtml(req, transport) {
  return transport === 'form' && String(req.headers.accept ?? '').includes('text/html');
}

function redirectFor(pathname, result = {}, actor = null) {
  if (pathname === '/api/login' || pathname === '/api/logout') return '/';
  if (pathname === '/api/windows') return result.plan==='business'?'/company':'/account';
  if (pathname.endsWith('/cancel') && pathname.startsWith('/api/windows/')) return result.plan === 'business' ? '/company' : '/account';
  if (pathname.startsWith('/api/windows/') || pathname.startsWith('/api/admin')) return '/admin';
  if (pathname.startsWith('/api/company') || pathname.startsWith('/api/returns') || result.invoiceId) return '/company';
  if (pathname.startsWith('/api/sub')) return actor?.firmId ? '/company' : '/account';
  if (pathname.startsWith('/api/benefits') || pathname === '/api/checkout') return '/account';
  return '/';
}

function persistQuote(db, output, input, ownerKey, actorId, clockAt) {
  const canonicalInput = canonicalize(input);
  const book = priceBookByVersion(db, output.version);
  output = { ...output, termsVersion: book?.termsVersion ?? null };
  run(db, 'INSERT INTO quote(id, ownerKey, actorId, plan, version, createdAt, expiresAt, inputCanonical, inputHash, outputJson, outcome, consumedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)', [output.id, ownerKey, actorId, output.plan, book?.version ?? currentPriceBook(db, clockAt).version, clockAt, Date.parse(output.expiresAt), canonicalInput, sha256(canonicalInput), JSON.stringify(output), output.outcome]);
  return output;
}

function validateWindowPath(pathname) {
  return /^\/api\/windows\/[^/]+\/resolve$/.test(pathname);
}

function csvForReport(report) {
  const escapeCsv = (value, index) => index === 4 ? `"${value}"` : csvEscape(value);
  return 'kind,reference,locationId,occurredAt,amountKop,status\r\n' + report.rows.map((row) => [row.kind, row.reference, row.locationId, row.occurredAt, row.amountKop, row.status].map(escapeCsv).join(',')).join('\r\n') + '\r\n';
}

function defaultHomeActions() {
  return Array.from({ length: 12 }, (_, i) => ({ mode: 'active', storage: i % 3 === 1 ? 'current' : 'none', packaging: i % 3 === 1, pickup: i % 4 === 2, missed: false }));
}

function pageBookingSlots(db, period, plan, clockAt, version) {
  if (!period) return [];
  return all(db, `SELECT s.*, s.capacity - (SELECT COUNT(*) FROM reservation r WHERE r.slotId = s.id
    AND r.status IN ('booked','served','operator_miss','seller_fault')) AS remainingCapacity FROM slot s
    WHERE s.planScope IN (?, 'both') AND s.startAt > ? AND s.startAt >= ? AND s.endAt <= ?
    AND remainingCapacity > 0
    ORDER BY s.startAt`, plan, clockAt, period.startAt, period.endAt).filter(slot => {
    const branch = get(db, 'SELECT * FROM branch WHERE id = ?', slot.branchId);
    if (!verifiedBranchAt(branch, slot.startAt)) return false;
    return plan === 'home' || (branch.territory === 'fixture-moscow' && clockAt < moscowCollectionCutoff(slot)
      && [1,11].some(items => businessRateRow(db, version, items, slot.startAt)));
  }).map(slot => ({ ...slot, startAt: iso(slot.startAt), endAt: iso(slot.endAt) }));
}

function accountPageData(db, actor, clockAt) {
  const data = homeView(db, actor, clockAt);
  const family = familyView(db, actor);
  const pickups = all(db, `SELECT r.id, r.status, r.parcelId, r.vintageId, s.startAt, s.endAt FROM reservation r
    JOIN slot s ON s.id = r.slotId WHERE r.ownerId = ? AND r.plan = 'home' ORDER BY s.startAt`, actor.householdId);
  const accepted = data.subscription && priceBookByVersion(db, data.subscription.version);
  return { ...data, clockAt, pickups, parcels: family.parcels,
    recipientNames: Object.fromEntries(family.recipients.map(r => [r.id, r.label])),
    acceptedTermsVersion: accepted?.termsVersion ?? null,
    slots: pageBookingSlots(db, data.hasPaidAccess ? data.period : null, 'home', clockAt) };
}

function historyPageData(db, actor, clockAt) {
  const data = homeView(db, actor, clockAt);
  const reversibleStorage = data.hasPaidAccess ? all(db, `SELECT b.id FROM benefit_entry b
    JOIN benefit_effect e ON e.entryId = b.id JOIN parcel p ON p.id = b.parcelId
    WHERE b.vintageId = ? AND b.kind = 'storage' AND b.status = 'fulfilled' AND e.undoAuthorized = 1
    AND p.householdId = ? AND p.status = 'arrived' AND p.storageEndsAt > ?
    AND NOT EXISTS (SELECT 1 FROM benefit_entry r WHERE r.originalEntryId = b.id)
    AND NOT EXISTS (SELECT 1 FROM reservation r JOIN slot s ON s.id = r.slotId
      WHERE r.parcelId = p.id AND r.status = 'booked' AND s.startAt >= e.previousStorageEndsAt)`,
    data.period.id, actor.householdId, clockAt) : [];
  return { ...data, reversibleStorage: new Set(reversibleStorage.map(entry => entry.id)) };
}

function quoteLocations(db, actor) {
  const firmId = actor?.role === 'firm_owner' ? actor.firmId : 'firm-prospect';
  return all(db, `SELECT l.id, l.label, l.branchId FROM location l JOIN firm_location f ON f.locationId = l.id
    WHERE f.firmId = ? AND f.authorized = 1 AND l.active = 1 ORDER BY l.id`, firmId);
}

export function makeServer({ dbPath = DB_PATH, port = 7303, host = '127.0.0.1', config = null } = {}) {
  const runtimeConfig = config ?? loadConfig(process.env, ROOT);
  const db = openSeededDb(dbPath);
  const server = createServer(async (req, res) => {
    const auditContext = { method: req.method, resource: req.url ?? '/', actorId: null, sessionIdHash: null, mutationAttempted: false };
    try {
      const url = new URL(req.url, `http://${host}:${port}`);
      const pathname = url.pathname;
      auditContext.resource = pathname;

      if (req.method === 'GET' && ['/healthz', '/api/v2/health'].includes(pathname)) {
        return send(res, 200, { data: healthPayload() });
      }
      if (req.method === 'GET' && ['/readyz', '/api/v2/ready'].includes(pathname)) {
        const readiness = readinessPayload(db);
        return send(res, readiness.status === 'ready' ? 200 : 503, { data: readiness });
      }
      if (req.method === 'GET' && pathname === '/api/v2/meta/version') {
        return send(res, 200, { data: versionPayload(db) });
      }
      if (req.method === 'GET' && pathname === '/api/v2/billing/payment-providers') {
        return send(res, 200, { data: paymentProviderView(runtimeConfig) });
      }

      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        const { session, setCookies } = ensureSession(db, req);
        const headers = setCookies.length ? { 'set-cookie': setCookies } : {};
        const clockAt = getClock(db);
        const pages = await import('./pages.js');
        const offlineMatch = pathname.match(/^\/offline-checkout\/([^/]+)$/);
        if (offlineMatch) {
          const providerPaymentId = decodeURIComponent(offlineMatch[1]);
          const payment = get(db, 'SELECT * FROM payment_intent WHERE providerPaymentId = ?', providerPaymentId);
          if (!payment) return send(res, 404, '<!doctype html><html lang="ru"><body><main><h1>Учебный платёж не найден</h1><p>Сервер не знает этот offline payment id.</p></main></body></html>', headers);
          return send(res, 200, offlineCheckoutPage(payment), headers);
        }
        if (pathname === '/billing/return') return send(res, 200, billingReturnPage(), headers);
        if (pathname === '/ecosystem' || pathname === '/ecosystem/') return send(res, 302, '', { location: '/ecosystem/index.html' });
        if (pathname === '/') return send(res, 200, pages.landingPage(session, clockAt), headers);
        if (pathname === '/plans') return send(res, 200, pages.plansPage(session), headers);
        if (pathname === '/calculator') {
          const recipients = session.actor?.householdId ? familyView(db, session.actor).recipients : [
            { id: 'self', label: 'Я' }, { id: 'relative-1', label: 'Близкий 1' }, { id: 'relative-2', label: 'Близкий 2' }
          ];
          return send(res, 200, pages.calculatorPage(session, clockAt, catalogView(db, clockAt), recipients), headers);
        }
        if (pathname === '/business/quote') return send(res, 200, pages.businessQuotePage(session, clockAt, catalogView(db, clockAt), quoteLocations(db, session.actor)), headers);
        if (pathname === '/account') return send(res, 200, session.actor?.householdId ? pages.accountPage(session, accountPageData(db, session.actor, clockAt)) : pages.loginRequiredPage(session, 'Домашний кабинет'), headers);
        if (pathname === '/account/family') return send(res, 200, session.actor?.householdId ? pages.familyPage(session, familyView(db, session.actor)) : pages.loginRequiredPage(session, 'Семейный портал'), headers);
        if (pathname === '/account/history') return send(res, 200, session.actor?.householdId ? pages.historyPage(session, historyPageData(db, session.actor, clockAt)) : pages.loginRequiredPage(session, 'История'), headers);
        if (pathname === '/company') {
          if (!session.actor?.firmId) return send(res, 200, pages.loginRequiredPage(session, 'Корпоративный портал'), headers);
          const data = companyView(db, session.actor);
          const slots = session.actor.role === 'firm_finance' ? [] : pageBookingSlots(db, data.period, 'business', clockAt, data.subscription?.version);
          return send(res, 200, pages.companyPage(session, { ...data, clockAt, slots }), headers);
        }
        if (pathname.startsWith('/company/invoice/')) return send(res, 200, session.actor?.firmId ? pages.invoicePage(session, invoiceView(db, decodeURIComponent(pathname.split('/').pop()), session.actor)) : pages.loginRequiredPage(session, 'Invoice'), headers);
        if (pathname === '/admin') {
          if (session.actor?.role !== 'post_admin') return send(res, 200, pages.loginRequiredPage(session, 'Административный портал'), headers);
          const funnel = computeFunnel(db, { experimentId: 'g3-reconstructed-six', cycle: 'cycle-1', asOf: url.searchParams.get('asOf') });
          const census = computeFunnel(db, { experimentId: 'demo-census', cycle: 'demo', asOf: url.searchParams.get('asOf') });
          const windows = all(db, `SELECT r.id, r.plan, r.parcelId, r.locationId, s.startAt, s.endAt
            FROM reservation r JOIN slot s ON s.id = r.slotId WHERE r.status = 'booked' AND s.startAt <= ?
            ORDER BY s.startAt DESC LIMIT 100`, clockAt);
          return send(res, 200, pages.adminPage(session, {
            funnel, census, clockAt, windows, homeActions: defaultHomeActions(), book: currentPriceBook(db, clockAt)
          }), headers);
        }
        const staticPath = resolve(PUBLIC_DIR, '.' + decodeURIComponent(pathname));
        if (staticPath.startsWith(PUBLIC_DIR + sep) && existsSync(staticPath) && MIME[extname(staticPath)]) {
          const type = MIME[extname(staticPath)] ?? 'application/octet-stream';
          return send(res, 200, readFileSync(staticPath), { ...headers, 'content-type': type, 'cache-control': 'public, max-age=3600' });
        }
        return send(res, 404, '<!doctype html><html lang="ru"><body><main><h1>Страница не найдена</h1><p><a href="/">На главную</a></p></main></body></html>', headers);
      }

      const { input: rawInput, transport } = await readBody(req);
      if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) throw problem(400, 'INVALID_INPUT', 'Expected a request object', { field: 'body', rule: 'object' });
      const parsedInput = transport === 'form' ? normalizeInput(rawInput) : rawInput;
      const input = transport === 'form' && pathname === '/api/waitlist' ? { feedbackConsent: false, marketingConsent: false, ...parsedInput } : parsedInput;
      const { session, setCookies } = ensureSession(db, req);
      auditContext.sessionIdHash = session.idHash;
      auditContext.actorId = session.actor?.id ?? null;
      auditContext.mutationAttempted = req.method === 'POST';
      let actor = session.actor ?? null;
      let clockAt = getClock(db);
      const cookieHeaders = setCookies.length ? { 'set-cookie': setCookies } : {};

      if (req.method === 'GET' && pathname.startsWith('/api/')) {
        if (pathname === '/api/session') return send(res, 200, { data: sessionShape(db, session, clockAt) }, cookieHeaders);
        if (pathname === '/api/catalog') return send(res, 200, { data: catalogView(db, clockAt, url.searchParams.get('version')) }, cookieHeaders);
        if (/^\/api\/(home|family|company|invoices|reports|admin)(?:\/|$)/.test(pathname) || /^\/api\/v2\/(?:corporate|billing\/payments|consumer)(?:\/|$)/.test(pathname)) requireActor(actor, session.actorId);
        if (pathname === '/api/home') return send(res, 200, { data: homeView(db, actor, clockAt) }, cookieHeaders);
        if (pathname === '/api/family') return send(res, 200, { data: familyView(db, actor) }, cookieHeaders);
        const familyEntity = pathname.match(/^\/api\/family\/(recipients|parcels)\/([^/]+)$/);
        if (familyEntity) {
          const view = familyEntity[1] === 'recipients' ? familyRecipient : trackedParcel;
          return send(res, 200, { data: view(db, actor, decodeURIComponent(familyEntity[2])) }, cookieHeaders);
        }
        const companySite = pathname.match(/^\/api\/company\/locations\/([^/]+)$/);
        if (companySite) return send(res, 200, { data: companyLocation(db, actor, decodeURIComponent(companySite[1]), clockAt) }, cookieHeaders);
        if (pathname === '/api/company') {
          const data = companyView(db, actor);
          const paidPeriod = data.period?.vintageStatus === 'open' && data.period.paidAt !== null &&
            data.period.startAt <= clockAt && clockAt < data.period.endAt;
          const locations = data.locations.filter((location) => location.active && data.locationIdsPurchased.includes(location.id));
          const items = 15;
          const slots = actor.role === 'firm_finance' || !paidPeriod ? []
            : pageBookingSlots(db, data.period, 'business', clockAt, data.subscription.version);
          const bookingSlots = slots.flatMap((slot) => {
            const rate = businessRateRow(db, data.subscription.version, items, Date.parse(slot.startAt));
            if (!rate) return [];
            return locations.filter((location) => location.branchId === slot.branchId).map((location) => ({
              slotId: slot.id, locationId: location.id, startAt: slot.startAt, endAt: slot.endAt,
              items, rateKop: rate.amountKop, priceRowId: rate.id, remainingCapacity: slot.remainingCapacity
            }));
          });
          return send(res, 200, { data: { ...data, bookingSlots } }, cookieHeaders);
        }
        if (pathname.startsWith('/api/invoices/')) return send(res, 200, { data: invoiceView(db, decodeURIComponent(pathname.split('/').pop()), actor) }, cookieHeaders);
        if (pathname === '/api/reports') {
          const report = reportView(db, actor, url.searchParams.get('periodId'));
          if (url.searchParams.get('format') === 'csv') return send(res, 200, csvForReport(report), { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="finance-report.csv"' });
          return send(res, 200, { data: report }, cookieHeaders);
        }
        if (pathname === '/api/admin/funnel') {
          if (actor?.role !== 'post_admin') return send(res, 403, { error: { code: 'FORBIDDEN', message: 'Funnel admin доступен только post_admin', details: {} } }, cookieHeaders);
          const experimentId = url.searchParams.get('experiment') ?? 'g3-reconstructed-six';
          const cycle = url.searchParams.get('cycle') ?? (experimentId === 'demo-census' ? 'demo' : 'cycle-1');
          return send(res, 200, { data: computeFunnel(db, { experimentId, cycle, asOf: url.searchParams.get('asOf') }) }, cookieHeaders);
        }
        if (isBillingReadPath(pathname)) {
          return send(res, 200, { data: scopedPaymentView(db, pathname, actor, runtimeConfig) }, cookieHeaders);
        }
        if (isConsumerReadPath(pathname)) {
          const consumerRead = await consumerQuery(db, pathname, actor, clockAt, url.searchParams);
          return send(res, 200, { data: consumerRead }, cookieHeaders);
        }
        const corporateRead = pathname.startsWith('/api/v2/corporate/') ? corporateV2Query(db, pathname, actor, url.searchParams) : null;
        if (corporateRead) {
          if (corporateRead.csv !== null && corporateRead.csv !== undefined) {
            return send(res, 200, corporateRead.csv, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="corporate-reconciliation.csv"' });
          }
          return send(res, 200, { data: corporateRead.data }, cookieHeaders);
        }
        return send(res, 404, { error: { code: 'NOT_FOUND', message: 'API route not found', details: {} } }, cookieHeaders);
      }
      if (req.method !== 'POST') return send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed', details: {} } }, cookieHeaders);

      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host ?? url.host}`) throw problem(403, 'FORBIDDEN', 'Cross-origin writes are unavailable');
      requireCsrf(session, rawInput, req);
      const idemKey = req.headers['idempotency-key'] ?? rawInput._idem;
      validateIdempotencyKey(idemKey);
      const principal = `${session.generation}:${session.idHash}:${actor?.id ?? 'anonymous'}`;
      if (pathname === '/api/login' || pathname === '/api/logout') {
        const login = pathname === '/api/login';
        exactFields(input, login ? ['fixtureKey'] : []);
        const logged = tx(db, () => {
          const identity = login ? actorFixtureLogin(db, requireString(input.fixtureKey, 'fixtureKey', 1, 80)) : null;
          if (login && !identity) throw problem(404, 'NOT_FOUND', 'Fixture login not found');
          const loggedActor = scopedActor(db, identity?.id);
          if (identity && !loggedActor) throw problem(403, 'FORBIDDEN', 'Seat disabled');
          run(db, 'DELETE FROM session WHERE idHash = ?', session.idHash);
          const rotated = { ...createSession(db, loggedActor?.id), actor: loggedActor };
          const receiptBody = { data: { actorId: loggedActor?.id ?? null, role: loggedActor?.role ?? null } };
          const loginRequestHash = sha256(canonicalize(input));
          writeAuditEvent(db, {
            actorId: loggedActor?.id ?? null,
            sessionIdHash: rotated.idHash,
            method: req.method,
            resource: pathname,
            action: auditAction(pathname),
            outcome: 'success',
            status: 200,
            idempotencyKey: idemKey,
            requestHash: loginRequestHash,
            details: { role: loggedActor?.role ?? null }
          });
          run(db, 'INSERT INTO request_receipt VALUES (?, ?, ?, ?, ?, ?, ?, ?)', principal, req.method, pathname, idemKey, loginRequestHash, 200, JSON.stringify(receiptBody), Date.now());
          return rotated;
        });
        const headers = { 'set-cookie': sessionCookies(logged), location: '/' };
        if (wantsHtml(req, transport)) return send(res, 303, '', headers);
        return send(res, 200, { data: { ...sessionShape(db, logged, clockAt), ...(login ? { fixtureKey: logged.actor.fixtureKey, demo: true } : { loggedOut: true }) } }, headers);
      }

      if (isBillingMutationPath(pathname)) {
        actor = scopedActor(db, session.actorId);
        clockAt = getClock(db);
        authorizeMutation(db, actor, pathname, input, session.actorId);
        const billingCanonicalInput = canonicalize(input);
        const billingRequestHash = sha256(billingCanonicalInput);
        const existingBillingReceipt = get(db, 'SELECT * FROM request_receipt WHERE principal = ? AND method = ? AND resource = ? AND idempotencyKey = ?', principal, req.method, pathname, idemKey);
        if (existingBillingReceipt) {
          if (existingBillingReceipt.requestHash !== billingRequestHash) throw conflict('IDEMPOTENCY_MISMATCH', 'Idempotency key was already used with a different payload');
          tx(db, () => writeAuditEvent(db, {
            actorId: actor?.id ?? null,
            sessionIdHash: session.idHash,
            method: req.method,
            resource: pathname,
            action: auditAction(pathname),
            outcome: 'success',
            status: existingBillingReceipt.status,
            idempotencyKey: idemKey,
            requestHash: billingRequestHash,
            details: { replayed: true, paymentBoundary: 'provider_or_simulation_result_replayed' }
          }));
          return send(res, existingBillingReceipt.status, JSON.parse(existingBillingReceipt.body), cookieHeaders);
        }
        const requestBaseUrl = `http://${req.headers.host ?? `${host}:${port}`}`;
        const billingResult = await executeBillingMutation(db, pathname, input, actor, clockAt, idemKey, runtimeConfig, requestBaseUrl);
        const billingResponseBody = { data: billingResult };
        const billingStatus = pathname === '/api/v2/billing/checkout-sessions' && billingResult?.idempotentReplay !== true ? 201 : 200;
        tx(db, () => {
          writeAuditEvent(db, {
            actorId: actor?.id ?? null,
            sessionIdHash: session.idHash,
            method: req.method,
            resource: pathname,
            action: auditAction(pathname),
            outcome: 'success',
            status: billingStatus,
            idempotencyKey: idemKey,
            requestHash: billingRequestHash,
            details: { paymentProvider: runtimeConfig.payment.provider, paymentMode: runtimeConfig.payment.mode, productionEnabled: false }
          });
          run(db, 'INSERT INTO request_receipt(principal, method, resource, idempotencyKey, requestHash, status, body, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [principal, req.method, pathname, idemKey, billingRequestHash, billingStatus, JSON.stringify(billingResponseBody), Date.now()]);
        });
        return send(res, billingStatus, billingResponseBody, cookieHeaders);
      }

      if (isConsumerMutationPath(pathname)) {
        actor = scopedActor(db, session.actorId);
        clockAt = getClock(db);
        authorizeMutation(db, actor, pathname, input, session.actorId);
        const consumerCanonicalInput = canonicalize(input);
        const consumerRequestHash = sha256(consumerCanonicalInput);
        const existingConsumerReceipt = get(db, 'SELECT * FROM request_receipt WHERE principal = ? AND method = ? AND resource = ? AND idempotencyKey = ?', principal, req.method, pathname, idemKey);
        if (existingConsumerReceipt) {
          if (existingConsumerReceipt.requestHash !== consumerRequestHash) throw conflict('IDEMPOTENCY_MISMATCH', 'Idempotency key was already used with a different payload');
          tx(db, () => writeAuditEvent(db, {
            actorId: actor?.id ?? null,
            sessionIdHash: session.idHash,
            method: req.method,
            resource: pathname,
            action: auditAction(pathname),
            outcome: 'success',
            status: existingConsumerReceipt.status,
            idempotencyKey: idemKey,
            requestHash: consumerRequestHash,
            details: { replayed: true, consumerNamespace: 'stable' }
          }));
          return send(res, existingConsumerReceipt.status, JSON.parse(existingConsumerReceipt.body), cookieHeaders);
        }
        const requestBaseUrl = `http://${req.headers.host ?? `${host}:${port}`}`;
        const consumerResult = await consumerMutation(db, pathname, input, actor, clockAt, {
          idemKey,
          config: runtimeConfig,
          returnBaseUrl: requestBaseUrl,
          billingService: null
        });
        const consumerResponseBody = { data: consumerResult };
        const consumerCreated = [
          '/api/v2/consumer/memberships/checkout',
          '/api/v2/consumer/packages/once',
          '/api/v2/consumer/c2c/access',
          '/api/v2/consumer/family/invitations',
          '/api/v2/consumer/family/missions',
          '/api/v2/consumer/postcards',
          '/api/v2/consumer/c2c/sessions'
        ].includes(pathname);
        const consumerStatus = consumerCreated ? 201 : 200;
        tx(db, () => {
          writeAuditEvent(db, {
            actorId: actor?.id ?? null,
            sessionIdHash: session.idHash,
            method: req.method,
            resource: pathname,
            action: auditAction(pathname),
            outcome: 'success',
            status: consumerStatus,
            idempotencyKey: idemKey,
            requestHash: consumerRequestHash,
            details: { consumerNamespace: 'stable', scenarioKey: consumerResult?.scenarioKey ?? null }
          });
          run(db, 'INSERT INTO request_receipt(principal, method, resource, idempotencyKey, requestHash, status, body, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [principal, req.method, pathname, idemKey, consumerRequestHash, consumerStatus, JSON.stringify(consumerResponseBody), Date.now()]);
        });
        return send(res, consumerStatus, consumerResponseBody, cookieHeaders);
      }

      const canonicalInput = canonicalize(input);
      const requestHash = sha256(canonicalInput);
      db.exec('BEGIN IMMEDIATE');
      try {
      actor = scopedActor(db, session.actorId);
      clockAt = getClock(db);
      authorizeMutation(db, actor, pathname, input, session.actorId);
      const cancelWindow = pathname.match(/^\/api\/windows\/([^/]+)\/cancel$/);
      const window = cancelWindow ? scopedWindow(db, actor, decodeURIComponent(cancelWindow[1])) : null;
      const existing = get(db, 'SELECT * FROM request_receipt WHERE principal = ? AND method = ? AND resource = ? AND idempotencyKey = ?', principal, req.method, pathname, idemKey);
      if (existing) {
        if (existing.requestHash !== requestHash) throw conflict('IDEMPOTENCY_MISMATCH', 'Idempotency key was already used with a different payload');
        const body = JSON.parse(existing.body);
        writeAuditEvent(db, {
          actorId: actor?.id ?? null,
          sessionIdHash: session.idHash,
          method: req.method,
          resource: pathname,
          action: auditAction(pathname),
          outcome: 'success',
          status: existing.status,
          idempotencyKey: idemKey,
          requestHash,
          details: { replayed: true }
        });
        db.exec('COMMIT');
        if (wantsHtml(req, transport)) return send(res, 303, '', { location: redirectFor(pathname, body.data, actor) });
        return send(res, existing.status, body, cookieHeaders);
      }

      let domainResult;
      let domainCreated = false;
      const execute = () => {
        if (pathname.startsWith('/api/admin') && actor?.role !== 'post_admin') throw problem(403, 'FORBIDDEN', 'Admin model/catalog/clock доступны только post_admin');
        const corporateMutation = pathname.startsWith('/api/v2/corporate/') ? corporateV2Mutation(db, pathname, input, actor, clockAt) : null;
        if (pathname === '/api/quotes/home') {
          let qInput = input;
          if (input.preset !== undefined) {
            exactFields(input, ['preset']);
            requireEnum(input.preset, 'preset', ['spread', 'cluster', 'zero-value']);
            qInput = homeQuoteInput(input.preset, iso(clockAt), currentPriceBook(db, clockAt).version);
          }
          const ownerKey = actor?.householdId ?? session.idHash;
          domainResult = persistQuote(db, computeHomeQuote(db, qInput, clockAt), qInput, ownerKey, actor?.id ?? null, clockAt);
        } else if (pathname === '/api/quotes/business') {
          const slotIds = Array.from({ length: 20 }, (_, i) => `slot-b${String(i + 1).padStart(2, '0')}`);
          if (input.preset !== undefined) {
            exactFields(input, ['preset', 'savedMinutes', 'hourlyCostKop', 'missBp']);
            requireEnum(input.preset, 'preset', ['positive', 'covered', 'unknown', 'lowvalue']);
          }
          let qInput = { ...positiveBusinessQuoteInput(slotIds), version: currentPriceBook(db, clockAt).version };
          if (input.preset === 'covered') qInput.existingContract = 'covered';
          if (input.preset === 'unknown') {
            qInput.locations = [{ locationId: 'loc-unknown', slotIds: ['slot-unknown-01'], itemsPerWindow: 15 }];
          }
          if (input.preset === 'lowvalue') {
            qInput.locations = qInput.locations.map((x) => ({ ...x, slotIds: x.slotIds.slice(0, 1) }));
            qInput.locations = qInput.locations.slice(0, 2);
            qInput.savedMinutes = 0;
            qInput.hourlyCostKop = 0;
            qInput.missBp = 0;
          }
          if (input.preset === undefined) qInput = input;
          else {
            if (typeof input.savedMinutes === 'number') qInput.savedMinutes = input.savedMinutes;
            if (typeof input.hourlyCostKop === 'number') qInput.hourlyCostKop = input.hourlyCostKop;
            if (typeof input.missBp === 'number') qInput.missBp = input.missBp;
          }
          const scopedFirmId = actor?.role === 'firm_owner' ? actor.firmId : null;
          const firmId = scopedFirmId ?? 'firm-prospect';
          const firm = get(db, 'SELECT * FROM firm WHERE id = ?', firmId);
          const ownerKey = scopedFirmId ?? session.idHash;
          domainResult = persistQuote(db, computeBusinessQuote(db, qInput, clockAt, firm), qInput, ownerKey, actor?.id ?? null, clockAt);
        } else if (pathname === '/api/checkout') {
          const ownerKey = actor?.firmId ?? actor?.householdId ?? 'anonymous';
          domainResult = checkoutQuote(db, input, actor, ownerKey, clockAt);
        } else if (pathname === '/api/waitlist') {
          domainResult = waitlistChoice(db, input, clockAt);
        } else if (pathname === '/api/telemetry') {
          domainResult = saveTelemetry(db, input, actor, clockAt, session);
        } else if (/^\/api\/benefits\/(storage|packaging)$/.test(pathname)) {
          domainResult = postBenefit(db, pathname.split('/').pop(), input, actor, clockAt);
        } else if (pathname === '/api/windows') {
          domainResult = postWindow(db, input, actor, clockAt);
        } else if (window) {
          domainResult = releaseWindow(db, window, input, clockAt);
        } else if (validateWindowPath(pathname)) {
          domainResult = resolveWindow(db, decodeURIComponent(pathname.split('/')[3]), input, actor, clockAt);
        } else if (/^\/api\/sub\/[^/]+$/.test(pathname)) {
          domainResult = postSubscriptionAction(db, decodeURIComponent(pathname.split('/')[3]), input, actor, clockAt);
        } else if (/^\/api\/company\/locations\/[^/]+$/.test(pathname)) {
          domainResult = updateLocationLimit(db, decodeURIComponent(pathname.split('/')[4]), input, actor);
        } else if (/^\/api\/company\/users\/[^/]+$/.test(pathname)) {
          domainResult = updateFirmUser(db, decodeURIComponent(pathname.split('/')[4]), input, actor);
        } else if (corporateMutation) {
          domainResult = corporateMutation.result;
          domainCreated = corporateMutation.created === true;
        } else if (pathname === '/api/v2/billing/checkout-sessions' || /^\/api\/v2\/billing\/payments\/[^/]+\/(reconcile|simulate|refund)$/.test(pathname)) {
          const missing = runtimeConfig.payment.missingPaymentKeys ?? [];
          if (runtimeConfig.payment.provider === 'yookassa' && missing.length) {
            throw problem(503, 'PAYMENT_CONFIGURATION', 'YooKassa sandbox is selected but server-side configuration is incomplete', { missingConfigurationKeys: missing, productionEnabled: false });
          }
          throw problem(501, 'PAYMENT_ADAPTER_NOT_IMPLEMENTED', 'Payment adapter implementation is assigned to E4; no silent fallback is available', {
            selectedProvider: runtimeConfig.payment.provider,
            selectedMode: runtimeConfig.payment.mode,
            productionEnabled: false,
            silentFallback: false
          });
        } else if (pathname === '/api/returns') {
          domainResult = postReturn(db, input, actor, clockAt);
        } else if (pathname === '/api/admin/clock') {
          exactFields(input, ['to']);
          domainResult = processClock(db, parseIso(input.to, 'to'));
        } else if (pathname === '/api/admin/catalog') {
          let changes = input.changes;
          if (typeof input.changesJson === 'string' && changes === undefined) {
            try { changes = JSON.parse(input.changesJson); } catch { throw problem(400, 'INVALID_INPUT', 'Malformed rate changes', { field: 'changes', rule: 'json' }); }
          }
          const publishInput = { ...input, changes };
          delete publishInput.changesJson;
          domainResult = publishCatalog(db, publishInput, actor, clockAt);
        } else if (pathname === '/api/admin/model') {
          const units = input.units ?? 1000;
          const preset = scalePreset(units);
          exactFields(input, Object.keys(preset).filter((key) => key !== 'homeCount'));
          const settings = { ...preset, baseMissBp: input.missBp ?? preset.missBp, ...input };
          const model = computeAdminModel(settings);
          const credit = settings.correlation === 'depot' || settings.firmCount === 0 ? {
            remainingPeriod: settings.remainingPeriodCredits,
            remainingYear: settings.remainingYearCredits,
            uncappedKop: model.uncappedKop,
            expectedKop: model.cappedExpectedCreditKop,
            worstKop: model.worstCreditKop,
            policyReserveKop: model.reserveKop
          } : {
            ...creditMath({ windows: settings.windowsPerFirm, missBp: settings.missBp,
              periodRemaining: settings.remainingPeriodCredits, yearRemaining: settings.remainingYearCredits }),
            ...(settings.missBp === 0 ? { worstKop: 0 } : {})
          };
          domainResult = {
            ...model, units, firmCount: settings.firmCount, locationCount: settings.locationCount, credit, creditScope: settings.correlation === 'depot' ? 'affected_firms_aggregate' : 'per_firm', model,
            grossSubscriptionMrrKop: model.wrapperMrrKop + model.homeMrrKop,
            ...(units === 0 ? { zeroAdoptionKop: model.profitKop, netWithFixedOverheadKop: model.profitKop } : {})
          };
        } else if (pathname === '/api/admin/model/home-terms') {
          exactFields(input, ['variant', 'actions']);
          domainResult = computeHomeTermsScenario({ variant: input.variant ?? 'monthly', actions: input.actions === undefined ? defaultHomeActions() : input.actions });
        } else {
          throw problem(404, 'NOT_FOUND', 'API route not found');
        }
      };

        execute();
        if (pathname.startsWith('/api/quotes/')) recordEvent(db, { type: 'calculator_run', actorId: actor?.id ?? null, unitId: actor?.householdId ?? actor?.firmId ?? null, subjectId: domainResult.id, occurrenceKey: domainResult.id, data: { to: domainResult.outcome }, at: clockAt });
        const responseBody = { data: domainResult };
        const status = (domainCreated || ['/api/checkout', '/api/windows', '/api/admin/catalog'].includes(pathname) || (pathname === '/api/waitlist' && domainResult.joined) || (pathname === '/api/returns' && domainResult.created)) ? 201 : 200;
        writeAuditEvent(db, {
          actorId: actor?.id ?? null,
          sessionIdHash: session.idHash,
          method: req.method,
          resource: pathname,
          action: auditAction(pathname),
          outcome: 'success',
          status,
          idempotencyKey: idemKey,
          requestHash,
          details: { simulated: true }
        });
        run(db, 'INSERT INTO request_receipt(principal, method, resource, idempotencyKey, requestHash, status, body, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [principal, req.method, pathname, idemKey, requestHash, status, JSON.stringify(responseBody), Date.now()]);
        db.exec('COMMIT');
        if (wantsHtml(req, transport)) return send(res, 303, '', { location: redirectFor(pathname, domainResult, actor) });
        return send(res, status, responseBody, cookieHeaders);
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    } catch (error) {
      const exposedError = error instanceof URIError ? problem(400, 'INVALID_INPUT', 'Invalid path encoding', { field: 'path', rule: 'encoding' }) : error;
      const busy = exposedError.errcode === 5 || exposedError.errcode === 6;
      const status = exposedError.statusCode ?? exposedError.status ?? (busy ? 503 : 500);
      const code = status === 500 ? 'INTERNAL' : busy ? 'BUSY' : exposedError.code ?? 'INVALID_INPUT';
      if (auditContext.mutationAttempted) {
        writeAuditEventSafely(db, {
          actorId: auditContext.actorId,
          sessionIdHash: auditContext.sessionIdHash,
          method: auditContext.method,
          resource: auditContext.resource,
          action: auditAction(auditContext.resource),
          outcome: status >= 500 ? 'error' : 'rejected',
          status,
          details: { code }
        });
      }
      if (status >= 500) structuredLog('error', 'request.failed', { method: auditContext.method, resource: auditContext.resource, code, error: exposedError.message });
      sendError(res, exposedError);
    }
  });
  return { server, db };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  if (process.argv.includes('--reset')) resetDemo(config.dbPath);
  const { server, db } = makeServer({ dbPath: config.dbPath, port: config.port, host: config.host });
  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    structuredLog('info', 'server.shutdown_started', { signal });
    server.close(() => {
      try { db.close(); } catch {}
      structuredLog('info', 'server.shutdown_complete', { signal });
      process.exit(0);
    });
    setTimeout(() => {
      structuredLog('error', 'server.shutdown_timeout', { signal });
      process.exit(1);
    }, 5000).unref();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  server.listen(config.port, config.host, () => {
    structuredLog('info', 'server.listening', { host: config.host, port: config.port, environment: config.environment });
    structuredLog('info', 'server.fixture_versions', { termsVersion: TERMS_VERSION, priceVersion: PRICE_VERSION, contractVersion: API_CONTRACT_VERSION });
  });
}
