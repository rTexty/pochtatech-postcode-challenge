import { mayReadAccountMetadata, mayReadMeter, mayReadCase, caseScope } from './data-access.js';
import { receiveInvoice, attestAdjustmentEvidence } from './services.js';
import { balanceOperation } from './balance/router.js';
import { accountTermsHistory, civilDate, configHistory, configPredecessor, currentRevocableGrants, facilityApplicability, grantManagement, isCurrentGrant,
  meterRetirement, meterSegmentHistory, requireEffectiveType, retireMeter } from './lifecycle.js';
import { admittedReadingsAt, checkReplacementNeighbors, replacementWitness } from './meter-history.js';
import { verificationForWork } from './verification.js';
import { authorizeMeasurement, changeMeasurement, measurementContext, measurementDetail, measurementKinds,
  measurementNow, measurementRecord, rejectDuplicateMeasurementUpload, validateMeasurementInstrument, verifyMeasurement } from './measurement.js';
import { caseActions, caseAt, caseComparison, caseRecommendation, snapshotCase } from './case-evidence.js';
import { operationalBrief } from './briefing.js';
import { buildReport } from './report-builder.js';
import { draftTerms, publishTerms } from './terms.js';
import {authorizePacket,initializeSettlementGroup,settlementPacket} from './settlement-group.js';
import { capabilitiesFor, createSession, currentSession, loginRateLimited, recordLoginFailure, revokeSession, validateCsrf, requireCapability, requireFacilityScope, requireAccountScope, landingFor, activeGrants, scopeMatches, hashPassword, hasCapability } from './auth.js';
import { appendDenial, commandTx, getMeta, parseJson, readTx, setMeta } from './db.js';
import { replayG3 } from './g3.js';
import { replayInvoice, allocateInvoiceAmounts, pairedVerification, decomposition, payerShares } from './domain.js';
import {
  adjustmentAction,
  approveAdjustment,
  assertExpectedVersion,
  buildReportArtifact,
  createAdjustment,
  evidenceRow,
  entitlementCap,
  financeScope,
  lineContext,
  insertReading,
  latestReadingBefore,
  networkRows,
  postAdjustment,
  previewReading,
  tariffCompare,
  validateCustomValues,
  validateEvidenceUpload,
  validateImportRows,
  validateWorkBooking,
} from './services.js';
import {
  apiError,
  canonicalize,
  clampLimit,
  conflictError,
  decodeCursor,
  forbiddenError,
  jsonResponse,
  malformedError,
  notFoundError,
  operationFingerprint,
  parseDecimal,
  cmpDecimal,
  randomId,
  requireIsoDate,
  requireIsoInstant,
  requireInteger,
  requireKeys,
  requireMutationEnvelope,
  requireNonEmptyString,
  sha256,
  stableStringify,
  validationError,
  nowIso,
} from './util.js';

function resourceUnit(db, resource) {
  requireNonEmptyString(resource,'resource',80);
  const date = getMeta(db,'demoClock',nowIso()).slice(0,10);
  const row = db.prepare(`SELECT definition_json FROM config_versions WHERE kind='resource' AND key=? AND state='published'
    AND effective_from<=? AND (effective_to IS NULL OR effective_to>?) ORDER BY version DESC LIMIT 1`).get(resource,date,date);
  const standard = new Map([['electricity','kWh'],['heat','Gcal'],['water','m3'],['gas','m3']]);
  const unit = row ? parseJson(row.definition_json,{}).unit : standard.get(resource);
  if (!unit) throw validationError('resource','unknown resource unit');
  return unit;
}

function validateBranchDraft(body) {
  requireIsoDate(body.effectiveFrom, 'effectiveFrom');
  if (body.effectiveTo && requireIsoDate(body.effectiveTo, 'effectiveTo') <= body.effectiveFrom) {
    throw validationError('effectiveTo', 'must be after start');
  }
  if (parseDecimal(String(body.areaM2), 'areaM2').num <= 0n) throw validationError('areaM2', 'must be positive');
  requireInteger(body.floors, 'floors', { min: 1 });
  for (const key of ['name','address','climateBand','reason']) requireNonEmptyString(body[key],key,500);
  requireKeys(body.hours,['mon','tue','wed','thu','fri','sat','sun']);
  for (const windows of Object.values(body.hours)) {
    if (!Array.isArray(windows) || windows.length>24) throw validationError('hours','invalid daily intervals');
    let end='';
    for (const window of windows) {
      requireKeys(window,['from','to']);
      const clock = value => typeof value==='string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
      if (!clock(window.from) || !(clock(window.to) || window.to==='24:00') || window.from<end || window.from>=window.to) {
        throw validationError('hours','supply ordered non-overlapping local opening intervals');
      }
      end=window.to;
    }
  }
  if (typeof body.timeZone !== 'string' || !body.timeZone) throw validationError('timeZone', 'expected IANA time zone');
  try { new Intl.DateTimeFormat('en', { timeZone: body.timeZone }); }
  catch { throw validationError('timeZone', 'expected IANA time zone'); }
}

function readBody(req, max = 7 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > max) {
        reject(validationError('body', 'request too large', 'payload_too_large', 413));
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(malformedError('JSON object expected'));
        const pending=[[body,0]];
        let fields=0;
        while (pending.length) {
          const [container,depth]=pending.pop();
          if (depth>48) return reject(malformedError('JSON nesting exceeds 48 levels'));
          const keys=Object.keys(container);
          fields+=keys.length;
          if (fields>150000) return reject(malformedError('JSON object exceeds field limit'));
          for (const key of keys) {
            if (['__proto__','constructor','prototype'].includes(key)) return reject(malformedError('reserved property name'));
            if (container[key] && typeof container[key]==='object') pending.push([container[key],depth+1]);
          }
        }
        resolve(body);
      } catch { reject(malformedError('JSON body expected')); }
    });
    req.on('error', reject);
  });
}

function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch { return false; }
}

function sessionData(db, auth) {
  return {
    userId: auth.user.id,
    login: auth.user.login,
    name: auth.user.name,
    role: auth.user.role,
    region: auth.user.region,
    landing: landingFor(auth.user) === '/network' && !hasCapability(db, auth.user.id, 'network.read') ? '/today' : landingFor(auth.user),
    capabilities: capabilitiesFor(db, auth.user.id),
    csrfToken: auth.session.csrf_token,
  };
}

function cookieFor(token, req, clear = false) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `balance_sid=${clear ? '' : encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${clear ? 0 : 28800}${secure}`;
}

function visibleEvidence(db, user, row) {
  const scope = parseJson(row.scope_json, {});
  if (!hasCapability(db, user.id, 'evidence.read', scope)) return false;
  if (measurementKinds.has(row.kind)) {
    try {
      const work = measurementContext(db, row.parent_id);
      const plan = row.kind === 'measurement_plan' ? row.claims[0] : measurementRecord(db, work.id)?.protocol;
      authorizeMeasurement(db, user, work, plan, 'evidence.read', row.kind !== 'measurement_plan');
    } catch (error) {
      if ([403, 404, 422].includes(error.status)) return false;
      throw error;
    }
  }
  if (row.parent_kind !== 'invoice_line') return true;
  const line = lineContext(db, row.parent_id);
  const payers = new Set(row.claims.map((claim) => claim.payer).filter(Boolean));
  return (payers.size ? [...payers] : ['post', 'landlord']).every((payer) =>
    hasCapability(db, user.id, 'accounts.read', financeScope(line, payer)));
}

function reportGrantNames(kind) {
  if (kind === 'evidence_replay') return ['replay.read', 'replay.export'];
  if (kind === 'settlements') return ['report.create', 'export', 'finance.settlements.export'];
  if (kind === 'network' || kind === 'energy_performance') return ['report.create', 'export', 'network.read'];
  return ['report.create', 'export'];
}

function authorizeReportSnapshot(db, user, report) {
  const grants = activeGrants(db,user.id);
  function check(cap,scope) {
    if (!grants.some(grant=>grant.capability===cap && scopeMatches(grant.scope,scope))) throw forbiddenError('missing grant: '+cap);
  }
  const manifest = parseJson(report.manifest_json, {});
  if (report.kind === 'settlement_group') {
    authorizePacket(db, user, report.target_id, true);
    if (Array.isArray(manifest.readScopes)) {
      for (const scope of manifest.readScopes) {
        for (const cap of ['accounts.read', 'finance.packet.read', 'finance.packet.export']) {
          check(cap,scope);
        }
      }
    } else throw forbiddenError('report has no pinned scope');
    return manifest;
  }
  if (manifest.region !== user.region) throw forbiddenError('report is outside authorized region');
  for (const cap of reportGrantNames(report.kind)) check(cap,{region:manifest.region});
  const rowCaps = {
    settlements: ['accounts.read', 'finance.settlements.export'],
    invoice: ['accounts.read'],
    network: ['network.read'],
    energy_performance: ['network.read'],
  }[report.kind];
  if (rowCaps) {
    if (!Array.isArray(manifest.readScopes)) throw forbiddenError('report has no pinned scope');
    for (const scope of manifest.readScopes) {
      if (report.kind === 'network' && scope.accountId) check('accounts.read',scope);
      else for (const cap of rowCaps) check(cap,scope);
    }
  }
  return manifest;
}

function requireInvoiceRead(db, user, account) {
  const region = db.prepare('SELECT region FROM facilities WHERE id=?').get(account.facility_id)?.region;
  if (!['post', 'landlord'].every((payer) => hasCapability(db, user.id, 'accounts.read',
    financeScope({ ...account, account_id: account.id, region }, payer)))) throw notFoundError('unknown invoice');
}

function caseAdjustmentGate(db, item, payer, evidenceIds) {
  const rights = payerShares(db, item.account_id, item.period_from, { through: item.period_to });
  if (!rights?.terms.payers.some((right) => right.payer === payer && right.canAdjust && right.canPost)) {
    throw validationError('disposition', 'signed payer adjustment and posting rights required');
  }
  for (const id of evidenceIds) {
    const evidence = evidenceRow(db, id);
    if (evidence.parent_kind !== 'invoice_line' || !evidence.reviewed_by ||
        !db.prepare('SELECT id FROM invoice_lines WHERE id=? AND invoice_id=?').get(evidence.parent_id, item.invoice_id)) continue;
    const entitlement = entitlementCap(db, evidence.parent_id, payer);
    const line = entitlement.replay.lines.find((row) => row.id === evidence.parent_id);
    const claim = evidence.claims.find((claim) => claim.accountId === item.account_id && claim.invoiceLineId === line.id &&
      claim.payer === payer && claim.periodFrom === item.period_from && claim.periodTo === item.period_to &&
      claim.unit === line.unit && cmpDecimal(parseDecimal(claim.quantity), parseDecimal(line.quantity)) === 0 &&
      Number.isSafeInteger(claim.amountK) && Math.sign(claim.amountK) === entitlement.sign &&
      Math.sign(entitlement.remainingK) === entitlement.sign && Math.abs(claim.amountK) <= Math.abs(entitlement.remainingK));
    if (claim) return { key: 'signed_adjustment', allowed: true, invoiceLineId: line.id, evidenceId: id, rightsId: rights.id };
  }
  throw validationError('disposition', 'reviewed instrument matching a collectible invoice line required');
}

function queryRevision(db, query) {
  const current = Number(getMeta(db, 'commitSeq', '0'));
  if (query.asOf !== undefined) {
    if (query.revision !== undefined) throw validationError('asOf', 'supply either revision or asOf');
    const asOf = requireIsoInstant(query.asOf, 'asOf');
    return db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE at<=?').get(asOf).seq;
  }
  if (query.revision === undefined) return current;
  if (!/^\d+$/.test(query.revision)) throw validationError('revision', 'expected commit sequence');
  return requireInteger(Number(query.revision), 'revision', { min: 0, max: current });
}







function scopedBranchVersion(db, user, version) {
  const schema = db.prepare('SELECT definition_json FROM config_versions WHERE id=?').get(version.type_version_id);
  const fields = parseJson(schema?.definition_json, {}).fields ?? [];
  const values = parseJson(version.custom_values_json, {});
  const allowed = Object.fromEntries(fields.filter((field) => (!field.roles?.length || field.roles.includes(user.role)) &&
    Object.hasOwn(values, field.id ?? field.key)).map((field) => [field.id ?? field.key, values[field.id ?? field.key]]));
  return { ...version, custom_values_json: JSON.stringify(allowed) };
}



function branchType(db, id, date) {
  return requireEffectiveType(db, id, 'branch', date).key;
}

function auditEvent(db, user, row, canManageGrant) {
  const scope = parseJson(row.scope_json, {});
  const payload = parseJson(row.payload_json, {});
  const finance = /^(adjustment|settlement)\./.test(row.type) || row.grant?.startsWith('finance.');
  const report = row.type.startsWith('report.');
  const facility = row.type !== 'grant.changed' && scope.facilityId &&
    db.prepare('SELECT region FROM facilities WHERE id=?').get(scope.facilityId);
  if (row.type === 'grant.changed') {
    const recipient = db.prepare('SELECT u.region FROM grants g JOIN users u ON u.id=g.user_id WHERE g.id=?').get(row.entity_id);
    if (!canManageGrant?.(scope, recipient?.region)) return null;
  } else if (row.type !== 'access.denied' && (scope.region ?? facility?.region ?? user.region) !== user.region) return null;
  const payers = row.type.startsWith('settlement.') ? [scope.payer] : ['post', 'landlord'];
  const mayRead = finance && scope.accountId && scope.payer && payers.every((payer) =>
    hasCapability(db, user.id, 'accounts.read', { ...scope, payer, region: scope.region ?? facility?.region,
      resource: db.prepare('SELECT resource FROM accounts WHERE id=?').get(scope.accountId)?.resource }));
  return { id: row.id, seq: row.seq, ordinal: row.ordinal, at: row.at, type: row.type, entityId: row.entity_id,
    entityVersion: row.entity_version, actorId: row.actor_id, grant: row.grant,
    operationId: row.operation_id, scope: report || (finance && !mayRead) ? {} : scope,
    payload: report || (finance && !mayRead) ? { redacted: true } : payload };
}

export function createApiHandler({ db, productRoot }) {
  initializeSettlementGroup(db);
  async function command(req, auth, target, body, allowed, capability, scope, worker, authorizeMeasurementCommand) {
    requireMutationEnvelope(body, allowed);
    validateCsrf(auth, req);
    if (!sameOrigin(req)) throw forbiddenError('cross-origin command');
    if (typeof capability !== 'function') requireCapability(db, auth.user, capability, scope);
    const fingerprint = operationFingerprint(target, canonicalize(body));
    return commandTx(db, { operationId: body.operationId, fingerprint, actorId: auth.user.id, authorize() {
      const live = currentSession(db, req);
      validateCsrf(live, req);
      if (typeof capability === 'function') capability(live.user);
      else requireCapability(db, live.user, capability, scope);
      if (authorizeMeasurementCommand) {
        const prior = db.prepare('SELECT actor_id FROM operations WHERE operation_id=?').get(body.operationId);
        if (prior && prior.actor_id !== live.user.id) throw forbiddenError('measurement operation belongs to another actor');
        authorizeMeasurementCommand(live.user);
      }
      if (target.startsWith('adjustments')) requireCapability(db, live.user, 'accounts.read', scope);
      if (target === 'reports/settlement-group') authorizePacket(db, live.user, body.targetId, true);
      if (target === 'reports') {
        for (const cap of reportGrantNames(body.kind)) requireCapability(db, live.user, cap, scope);
      }
      if (target === 'reports' || target === 'reports/settlement-group') {
        const issued = db.prepare('SELECT r.* FROM operations o JOIN reports r ON r.id=o.entity_id WHERE o.operation_id=? AND o.fingerprint=? AND r.kind=?')
          .get(body.operationId, fingerprint, body.kind);
        if (issued) authorizeReportSnapshot(db, live.user, issued);
      }
    } }, worker);
  }

  function cursorPage(items, query, map = (x) => x, binding = null) {
    const limit = clampLimit(query.limit, 50, 200);
    const cursor = decodeCursor(query.cursor);
    if (cursor && binding && cursor.binding !== binding) throw malformedError('cursor scope or revision changed');
    const offset = cursor?.offset ?? 0;
    const page = items.slice(offset, offset + limit).map(map);
    const next = { offset: offset + limit, ...(binding ? { binding } : {}) };
    const nextCursor = next.offset < items.length ? Buffer.from(JSON.stringify(next)).toString('base64url') : null;
    return { items: page, nextCursor, total: items.length };
  }

  function lifecyclePage(items, query, user, scope, revision) {
    const binding = sha256(stableStringify({ userId: user.id, scope, revision, ids: items.map((row) => row.id) }));
    return cursorPage(items, query, undefined, binding);
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const path = url.pathname.replace(/^\/api/, '') || '/';
    const parts = path.split('/').filter(Boolean);
    const query = Object.fromEntries(url.searchParams.entries());
    let auth = currentSession(db, req);
    try {
      if (parts[0] === 'session') {
        if (req.method === 'POST') {
          if (!sameOrigin(req)) throw forbiddenError('cross-origin session creation');
          const body = requireKeys(await readBody(req), ['login', 'password']);
          requireNonEmptyString(body.login, 'login', 80);
          requireNonEmptyString(body.password, 'password', 200);
          const ip = req.socket.remoteAddress || 'local';
          if (loginRateLimited(db, body.login, ip)) throw forbiddenError('too many failed sign-in attempts');
          const user = db.prepare('SELECT * FROM users WHERE login=?').get(body.login);
          if (!user || hashPassword(body.password, user.salt) !== user.password_hash) {
            recordLoginFailure(db, body.login, ip);
            const err = new Error('invalid login or password');
            err.status = 401; err.code = 'invalid_credentials'; err.details = { reason: 'invalid credentials' };
            throw err;
          }
          const created = createSession(db, user, req);
          const data = sessionData(db, { user, session: { csrf_token: created.csrfToken } });
          return jsonResponse(res, 200, { data }, { 'set-cookie': cookieFor(created.token, req) });
        }
        if (!auth) {
          const err = new Error('session required'); err.status = 401; err.code = 'session_required'; err.details = { reason: 'session required' }; throw err;
        }
        if (req.method === 'GET') return jsonResponse(res, 200, { data: sessionData(db, auth) });
        if (req.method === 'DELETE') {
          validateCsrf(auth, req);
          revokeSession(db, auth.session.id);
          res.writeHead(204, { 'set-cookie': cookieFor('', req, true) });
          return res.end();
        }
      }
      if (!auth && parts[0] === 'demo-context' && req.method === 'GET') {
        if (!String(getMeta(db, 'fixtureId', '')).startsWith('T2-FIXTURE-')) throw notFoundError('demo context unavailable');
        const users = db.prepare("SELECT login,name,role FROM users WHERE region IN ('north','south') ORDER BY CASE role WHEN 'regional' THEN 1 WHEN 'manager' THEN 2 WHEN 'employee' THEN 3 WHEN 'operations' THEN 4 WHEN 'finance' THEN 5 ELSE 9 END, login").all()
          .map((row) => ({ login: row.login, name: row.name, role: row.role }));
        return jsonResponse(res, 200, { data: { users, passwordHint: 'balans-demo-7302', generatedAt: getMeta(db, 'demoClock', nowIso()) } });
      }
      if (parts[0] === 'balance' && parts.length === 3 && req.method === 'POST') {
        const [, name, operation] = parts;
        const external = name === 'collaboration' && operation.startsWith('external-');
        if (!sameOrigin(req)) throw forbiddenError('cross-origin request');
        if (!external && !auth) throw validationError('session','session required','session_required',401);
        const refresh = () => {
          if (external) throw forbiddenError('external token has no session authority');
          const live = currentSession(db, req);
          validateCsrf(live, req);
          return live.user;
        };
        if (!external) refresh();
        const body = await readBody(req);
        const abort = new AbortController();
        const cancel = () => abort.abort();
        res.once('close', cancel);
        try {
          const data = await balanceOperation({ db, name, operation, body, refresh, signal:abort.signal,
            headers:{cookie:req.headers.cookie,'x-csrf-token':req.headers['x-csrf-token']},
            user:external ? null : refresh(),
            command:(allowed, authorize, worker) => {
              refresh();
              return command(req, auth, 'balance/'+name+'/'+operation, body, allowed, authorize, null, worker, () => {});
            }
          });
          return jsonResponse(res,200,{data});
        } finally { res.off('close',cancel); }
      }
      if (!auth) {
        const err = new Error('session required'); err.status = 401; err.code = 'session_required'; err.details = { reason: 'session required' }; throw err;
      }

      if (req.method === 'GET' && parts[0] === 'brief') {
        return jsonResponse(res, 200, { data: readTx(db, () => operationalBrief(db, auth.user, query)) });
      }

      if (req.method === 'POST' && parts[0] === 'report-query') {
        validateCsrf(auth, req);
        if (!sameOrigin(req)) throw forbiddenError('cross-origin report query');
        const body = await readBody(req);
        return jsonResponse(res, 200, { data: readTx(db, () => buildReport(db, auth.user, body)) });
      }

      if (req.method === 'GET' && parts[0] === 'reports-saved') {
        return jsonResponse(res, 200, { data: readTx(db, () => JSON.parse(getMeta(db, `savedReports:${auth.user.id}`, '[]'))) });
      }

      if (req.method === 'POST' && parts[0] === 'reports-saved') {
        validateCsrf(auth, req);
        if (!sameOrigin(req)) throw forbiddenError('cross-origin report save');
        const body = await readBody(req);
        if (!body?.title || !body?.reportState) throw Object.assign(new Error('Для сохранения нужны название и состояние отчёта'), { status: 400 });
        return jsonResponse(res, 200, { data: commandTx(db, { operationId: null, fingerprint: null, actorId: auth.user.id }, () => {
          const key = `savedReports:${auth.user.id}`;
          const list = JSON.parse(getMeta(db, key, '[]'));
          const entry = { title: String(body.title).slice(0, 200), reportState: body.reportState, prompt: String(body.prompt || '').slice(0, 500), savedAt: getMeta(db, 'demoClock', nowIso()) };
          const next = [entry, ...list.filter((item) => item.title !== entry.title)].slice(0, 20);
          setMeta(db, key, JSON.stringify(next));
          return { saved: entry, total: next.length };
        }) });
      }

      if (req.method === 'GET' && parts[0] === 'today') {
        const now = getMeta(db, 'demoClock', nowIso());
        const grants = activeGrants(db, auth.user.id);
        const facilityIds = [...new Set(grants.flatMap((g) => [g.scope.facilityId, ...(Array.isArray(g.scope.facilities) ? g.scope.facilities : [])].filter(Boolean)))];
        const region = auth.user.region;
        const facilities = facilityIds.length ? facilityIds : db.prepare('SELECT id FROM facilities WHERE region=? ORDER BY id LIMIT 20').all(region).map((r) => r.id);
        const meters = db.prepare(`SELECT * FROM meters WHERE facility_id IN (${facilities.map(() => '?').join(',') || "''"})`).all(...facilities);
        const dueReadings = meters.filter((meter) => meter.state === 'active' && mayReadMeter(db, auth.user, meter)).map((meter) => {
          const last = db.prepare(`SELECT * FROM readings WHERE meter_id=? AND status='accepted' ORDER BY observed_at DESC LIMIT 1`).get(meter.id);
          return { meterId: meter.id, facilityId: meter.facility_id, resource: meter.resource, register: meter.register, unit: meter.unit, meterVersion: meter.version, previousValue: last?.value ?? null, due: true };
        });
        const workRows = db.prepare(`SELECT w.*, f.region FROM work w JOIN facilities f ON f.id=w.facility_id
          WHERE w.assignee_id=? OR w.team_id IN (SELECT team_id FROM work WHERE assignee_id=?) ORDER BY w.due_at`).all(auth.user.id,auth.user.id)
          .filter(w=>activeGrants(db,auth.user.id).some(grant=>scopeMatches(grant.scope,{region:w.region,facilityId:w.facility_id}))).slice(0,50);
        const reminders = workRows.filter((w) => !['reviewed', 'awaiting_verification', 'verified', 'verification_insufficient'].includes(w.state)).map((w) => ({
          workId: w.id, version: w.version, typeVersionId: w.type_version_id, dueAt: w.due_at, scheduledAt: w.scheduled_at, state: w.state,
          assigneeId: w.assignee_id, mine: w.assignee_id === auth.user.id,
          allowedActions: [
            ...(w.state === 'planned' && w.assignee_id === auth.user.id ? ['acknowledge'] : []),
            ...((w.state === 'planned' || w.state === 'acknowledged') && w.assignee_id === auth.user.id ? ['complete'] : []),
          ],
          overdue: w.due_at < now, upcoming48h: w.due_at <= new Date(new Date(now).getTime() + 48 * 3600e3).toISOString(), mandatory: Boolean(w.mandatory_reason),
        }));
        return jsonResponse(res, 200, { data: { actor: auth.user.login, now, dueReadings, reminders, allowedActions: ['reading.submit', 'work.acknowledge', 'work.complete'] } });
      }

      if (req.method === 'GET' && parts[0] === 'branches' && parts.length === 1) {
        let rows = db.prepare(`SELECT facilities.*, facility_versions.name,facility_versions.address,facility_versions.area_m2,facility_versions.photo_id,facility_versions.version AS fv_version FROM facilities JOIN facility_versions ON facility_versions.facility_id=facilities.id AND facility_versions.version=facilities.current_version ORDER BY facilities.id`).all();
        const grants = activeGrants(db, auth.user.id);
        rows = rows.filter(row => grants.some(grant => scopeMatches(grant.scope,{region:row.region,facilityId:row.id})));
        if (query.region) rows = rows.filter((r) => r.region === query.region);
        if (query.type) rows = rows.filter((r) => r.type_key === query.type);
        return jsonResponse(res, 200, { data: cursorPage(rows, query, (r) => ({ id: r.id, region: r.region, type: r.type_key, status: r.status, version: r.version ?? r.current_version, name: r.name, address: r.address, areaM2: r.area_m2, photoId: r.photo_id })) });
      }

      if (parts[0] === 'branches' && parts[1] && req.method === 'GET' && parts.length === 2) {
        const facility = requireFacilityScope(db, auth.user, parts[1]);
        const versions = db.prepare('SELECT * FROM facility_versions WHERE facility_id=? ORDER BY version').all(facility.id)
          .map((version) => scopedBranchVersion(db, auth.user, version));
        const current = versions.find((v) => v.version === facility.current_version) || versions.at(-1);
        const meters = db.prepare('SELECT * FROM meters WHERE facility_id=?').all(facility.id)
          .filter((meter) => mayReadMeter(db, auth.user, meter))
          .map((meter) => ({ ...meter, retirement: meter.state === 'retired' ? meterRetirement(db, meter.id) : null }));
        const effectiveOn = query.effectiveOn === undefined ? civilDate(getMeta(db, 'demoClock', nowIso()), current.time_zone)
          : requireIsoDate(query.effectiveOn, 'effectiveOn');
        const applicability = facilityApplicability(db, facility, effectiveOn);
        const work = db.prepare('SELECT id,type_version_id,state,scheduled_at,due_at,minutes,skill,assignee_id FROM work WHERE facility_id=? ORDER BY due_at').all(facility.id);
        const cases = db.prepare('SELECT id,facility_id,account_id,status,payer,delta_k,resource,period_from,period_to FROM cases WHERE facility_id=?').all(facility.id)
          .filter((item) => mayReadCase(db, auth.user, item));
        const visitors = db.prepare('SELECT * FROM visitors WHERE facility_id=? ORDER BY period_from').all(facility.id);
        return jsonResponse(res, 200, { data: { id: facility.id, region: facility.region, type: facility.type_key, status: facility.status, version: facility.current_version, current, versions, meters, work, cases, visitors, applicability, applicabilityDate: effectiveOn, tabs: ['Обзор', 'Счётчики', 'Работы', 'Аналитика', 'История'], sourceRefs: [{ kind: 'facility_version', id: current.id, version: current.version, evidenceId: current.photo_id }] } });
      }

      if (parts[0] === 'branches' && req.method === 'POST' && parts.length === 1) {
        const body = await readBody(req);
        return jsonResponse(res, 200, { data: await command(req, auth, 'branches', body, ['region', 'typeVersionId', 'address', 'areaM2', 'floors', 'hours', 'responsibleIds', 'photoId', 'timeZone', 'effectiveFrom', 'effectiveTo', 'reason', 'name', 'climateBand', 'customValues'], 'branch.create', { region: body.region }, (ctx) => {
          validateBranchDraft(body);
          const count = db.prepare("SELECT COUNT(*) AS n FROM facilities WHERE region='north'").get().n;
          const nextId = (n) => `N-${String(n).padStart(2, '0')}`;
          let n = count + 1;
          while (body.region === 'north' && db.prepare('SELECT id FROM facilities WHERE id=?').get(nextId(n))) n++;
          const id = body.region === 'north' ? nextId(n) : randomId('br');
          const type = branchType(db, body.typeVersionId, body.effectiveFrom);
          if (body.photoId) throw validationError('photoId', 'attach the photo after creating the branch draft');
          const custom = validateCustomValues(db, body.typeVersionId, body.customValues || {});
          db.prepare('INSERT INTO facilities(id,region,type_key,status,current_version,created_at,created_seq) VALUES(?,?,?,?,?,?,?)').run(id, body.region, type, 'draft', 1, nowIso(), ctx.seq);
          const draftId = randomId('fv');
          db.prepare(`INSERT INTO facility_versions(id,facility_id,version,name,climate_band,type_version_id,address,area_m2,floors,hours_json,time_zone,responsible_json,photo_id,effective_from,effective_to,state,reason,actor_id,approver_id,custom_values_json,created_at,seq,supersedes_version)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(draftId, id, 1, body.name, body.climateBand, body.typeVersionId, body.address, String(body.areaM2), body.floors, JSON.stringify(body.hours), body.timeZone, JSON.stringify(body.responsibleIds || []), null, body.effectiveFrom, body.effectiveTo || null, 'draft', body.reason, auth.user.id, null, JSON.stringify(custom), nowIso(), ctx.seq, null);
          ctx.emit({ type: 'entity.created', entityId: id, entityVersion: 1, actorId: auth.user.id, grant: 'branch.create', scope: { region: body.region, facilityId: id }, payload: { draftId, reason: body.reason } });
          return { entityId: id, version: 1, result: { branchId: id, draftId, state: 'draft' } };
        }) });
      }

      if (parts[0] === 'branches' && parts[1] && parts[2] === 'version' && req.method === 'POST') {
        const body = await readBody(req);
        const facility = requireFacilityScope(db, auth.user, parts[1]);
        return jsonResponse(res, 200, { data: await command(req, auth, `branches/${facility.id}/version`, body, ['region', 'typeVersionId', 'address', 'areaM2', 'floors', 'hours', 'responsibleIds', 'photoId', 'timeZone', 'effectiveFrom', 'effectiveTo', 'reason', 'name', 'climateBand', 'customValues', 'draftId'], 'branch.edit', { facilityId: facility.id, region: facility.region }, (ctx) => {
          validateBranchDraft(body);
          const type = branchType(db, body.typeVersionId, body.effectiveFrom);
          const currentDraft = db.prepare('SELECT * FROM facility_versions WHERE facility_id=? ORDER BY version DESC LIMIT 1').get(facility.id);
          if (body.region && body.region !== facility.region) throw validationError('region', 'branch region is fixed');
          if (body.draftId && (currentDraft.id !== body.draftId || currentDraft.state !== 'draft')) throw conflictError('draftId', 'draft is no longer current');
          assertExpectedVersion(currentDraft, body.expectedVersion);
          if (body.photoId) {
            const ev = evidenceRow(db, body.photoId);
            if (ev.parent_kind !== 'branch' || ev.parent_id !== facility.id || !ev.mime.startsWith('image/')) throw validationError('photoId', 'photo must belong to this branch');
          }
          const custom = validateCustomValues(db, body.typeVersionId, body.customValues || {});
          if (currentDraft.state === 'draft') db.prepare("UPDATE facility_versions SET state='superseded' WHERE id=?").run(currentDraft.id);
          const version = currentDraft.version + 1;
          const draftId = randomId('fv');
          db.prepare(`INSERT INTO facility_versions(id,facility_id,version,name,climate_band,type_version_id,address,area_m2,floors,hours_json,time_zone,responsible_json,photo_id,effective_from,effective_to,state,reason,actor_id,approver_id,custom_values_json,created_at,seq,supersedes_version)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(draftId, facility.id, version, body.name, body.climateBand, body.typeVersionId, body.address, String(body.areaM2), body.floors, JSON.stringify(body.hours), body.timeZone, JSON.stringify(body.responsibleIds || []), body.photoId || null, body.effectiveFrom, body.effectiveTo || null, 'draft', body.reason, auth.user.id, null, JSON.stringify(custom), nowIso(), ctx.seq, currentDraft.version);
          db.prepare("UPDATE facilities SET current_version=?, type_key=CASE WHEN status='draft' THEN ? ELSE type_key END WHERE id=?").run(version, type, facility.id);
          ctx.emit({ type: 'entity.updated', entityId: facility.id, entityVersion: version, actorId: auth.user.id, grant: 'branch.edit', scope: { region: facility.region, facilityId: facility.id }, payload: { draftId, replacesDraftId: body.draftId || currentDraft.id } });
          return { entityId: facility.id, version, result: { draftId, state: 'draft' } };
        }) });
      }

      if (parts[0] === 'branches' && parts[1] && parts[2] === 'publish' && req.method === 'POST') {
        const body = await readBody(req);
        const facility = requireFacilityScope(db, auth.user, parts[1]);
        return jsonResponse(res, 200, { data: await command(req, auth, `branches/${facility.id}/publish`, body, ['draftId'], 'branch.publish', { facilityId: facility.id, region: facility.region }, (ctx) => {
          const draft = db.prepare('SELECT * FROM facility_versions WHERE id=? AND facility_id=?').get(body.draftId, facility.id);
          assertExpectedVersion(draft, body.expectedVersion);
          if (draft.state !== 'draft' || draft.version !== facility.current_version) throw conflictError('draftId', 'draft is not pending');
          const overlaps = db.prepare(`SELECT id FROM facility_versions WHERE facility_id=? AND state='published' AND effective_from<? AND (effective_to IS NULL OR effective_to>?)`).all(facility.id, draft.effective_to || '9999-12-31', draft.effective_from);
          const predecessors = db.prepare(`SELECT id FROM facility_versions WHERE facility_id=? AND state='published'
            AND effective_to IS NULL AND effective_from<?`).all(facility.id, draft.effective_from);
          if (predecessors.length > 1 || overlaps.some((row) => !predecessors.some((prior) => prior.id === row.id))) throw conflictError('effectiveFrom', 'overlapping approved branch version');
          for (const prior of predecessors) db.prepare('UPDATE facility_versions SET effective_to=? WHERE id=?').run(draft.effective_from, prior.id);
          db.prepare(`UPDATE facility_versions SET state='published', approver_id=? WHERE id=?`).run(auth.user.id, draft.id);
          db.prepare('INSERT INTO facility_version_publications(version_id,previous_id,seq) VALUES(?,?,?)')
            .run(draft.id, predecessors[0]?.id ?? null, ctx.seq);
          const type = branchType(db, draft.type_version_id, draft.effective_from);
          db.prepare(`UPDATE facilities SET status='active', current_version=?, type_key=? WHERE id=?`).run(draft.version, type, facility.id);
          ctx.emit({ type: 'branch.published', entityId: facility.id, entityVersion: draft.version, actorId: auth.user.id, grant: 'branch.publish', scope: { region: facility.region, facilityId: facility.id }, payload: { draftId: draft.id, photoId: draft.photo_id, reason: draft.reason } });
          return { entityId: facility.id, version: draft.version, result: { approvedVersionId: draft.id, state: 'published' } };
        }) });
      }

      if (parts[0] === 'branches' && parts[1] && parts[2] === 'visitors' && req.method === 'POST') {
        const body = await readBody(req);
        const facility = requireFacilityScope(db, auth.user, parts[1]);
        return jsonResponse(res, 200, { data: await command(req, auth, `branches/${facility.id}/visitors`, body, ['periodFrom', 'periodTo', 'count', 'reason', 'evidenceIds'], 'visitors.write', { facilityId: facility.id, region: facility.region }, (ctx) => {
          requireIsoDate(body.periodFrom, 'periodFrom'); requireIsoDate(body.periodTo, 'periodTo');
          if (body.count === null && !body.reason) throw validationError('reason', 'missingness reason required when count is null');
          if (body.count !== null && (!Number.isInteger(body.count) || body.count < 0)) throw validationError('count', 'nonnegative integer required');
          const overlap = db.prepare('SELECT * FROM visitors WHERE facility_id=? AND period_from<? AND period_to>?').all(facility.id, body.periodTo, body.periodFrom);
          if (overlap.some((r) => r.period_from !== body.periodFrom || r.period_to !== body.periodTo)) throw conflictError('periodFrom', 'overlapping visitor entry');
          const version = overlap.length ? Math.max(...overlap.map((r) => r.version)) + 1 : 1;
          const id = randomId('vis');
          db.prepare('INSERT INTO visitors(id,facility_id,period_from,period_to,count,reason,evidence_json,version,actor_id,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, facility.id, body.periodFrom, body.periodTo, body.count, body.reason || null, JSON.stringify(body.evidenceIds || []), version, auth.user.id, nowIso(), ctx.seq);
          ctx.emit({ type: 'entity.created', entityId: id, entityVersion: version, actorId: auth.user.id, grant: 'visitors.write', scope: { facilityId: facility.id, region: facility.region }, payload: { count: body.count, reason: body.reason } });
          return { entityId: id, version, result: { visitorsId: id } };
        }) });
      }

      if (parts[0] === 'evidence' && parts.length === 1 && req.method === 'POST') {
        const body = await readBody(req);
        const upload = validateEvidenceUpload(db, body);
        const isMeasurement = measurementKinds.has(body.kind);
        const work = isMeasurement && measurementContext(db, body.parentId);
        const scope = isMeasurement ? { ...upload.scope, accountId: work.account_id, resource: work.resource } : upload.scope;
        return jsonResponse(res, 200, { data: await command(req, auth, 'evidence', body, ['parentKind', 'parentId', 'kind', 'date', 'fileName', 'mime', 'base64', 'signer', 'documentRef', 'scope', 'claims'], 'evidence.write', scope, (ctx) => {
          if (isMeasurement) {
            if (body.expectedVersion !== 0) throw conflictError('expectedVersion', 'new instrument requires version zero');
            if (body.scope !== undefined) throw validationError('scope', 'measurement scope is derived from the work and protocol');
            validateMeasurementInstrument(db, body, work, measurementNow(ctx));
            rejectDuplicateMeasurementUpload(db, body, sha256(upload.bytes));
          }
          const id = randomId('ev');
          db.prepare(`INSERT INTO evidence(id,parent_kind,parent_id,kind,date,file_name,mime,bytes,digest,signer,document_ref,scope_json,claims_json,reviewed_by,reviewed_at,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(id, body.parentKind, body.parentId, body.kind, body.date, body.fileName, body.mime, upload.bytes, sha256(upload.bytes), body.signer || null, body.documentRef || null, JSON.stringify(scope), JSON.stringify(upload.claims), null, null, nowIso());
          ctx.emit({ type: 'entity.created', entityId: id, entityVersion: 1, actorId: auth.user.id, grant: 'evidence.write', scope: upload.scope, payload: { digest: sha256(upload.bytes), kind: body.kind, parentKind: body.parentKind, parentId: body.parentId } });
          return { entityId: id, version: 1, result: { evidenceId: id, digest: sha256(upload.bytes) } };
        }, isMeasurement ? (user) => {
          const plan = body.kind === 'measurement_plan' ? body.claims?.[0] : measurementRecord(db, work.id)?.protocol;
          authorizeMeasurement(db, user, work, plan, 'evidence.write', body.kind !== 'measurement_plan');
        } : undefined) });
      }

      if (parts[0]==='evidence' && parts.length===3 && parts[2]==='attest' && req.method==='POST') {
        const body=await readBody(req);
        const evidence=evidenceRow(db,parts[1]);
        if (evidence.parent_kind!=='invoice_line') throw notFoundError('invoice instrument required');
        const line=lineContext(db,evidence.parent_id);
        const scope=financeScope(line,body.payer);
        const authorize=user=>{
          requireCapability(db,user,'accounts.read',scope);
          requireCapability(db,user,'finance.approve',scope);
          const uploaded=db.prepare("SELECT actor_id FROM events WHERE entity_id=? AND type='entity.created' AND grant='evidence.write'").get(evidence.id);
          if (!uploaded || uploaded.actor_id===user.id) throw forbiddenError('an independent instrument reviewer is required');
        };
        return jsonResponse(res,200,{data:await command(req,auth,'evidence/'+evidence.id+'/attest',body,['payer','amountK'],authorize,null,ctx=>{
          if (body.expectedVersion!==0 || evidence.reviewed_by) throw conflictError('expectedVersion','instrument already reviewed');
          if (!['post','landlord'].includes(body.payer) || !Number.isSafeInteger(body.amountK)) throw validationError('claim','payer and exact amount required');
          const proof=attestAdjustmentEvidence(db,{payer:body.payer,amount_k:body.amountK},line,evidence.id,auth.user.id);
          ctx.emit({type:'evidence.attested',entityId:evidence.id,entityVersion:1,actorId:auth.user.id,scope,grant:'finance.approve',payload:{digest:proof.digest}});
          return {entityId:evidence.id,version:1,result:{reviewer:proof.reviewer,digest:proof.digest}};
        })});
      }

      if (parts[0] === 'evidence' && parts[1] && req.method === 'GET') {
        const row = evidenceRow(db, parts[1]);
        if (!visibleEvidence(db, auth.user, row)) throw notFoundError('unknown or out-of-scope evidence');
        if (query.download === '1' || parts[2] === 'download') {
          res.writeHead(200, {
            'content-type': row.mime,
            'content-length': row.bytes.length,
            'content-disposition': `attachment; filename="${String(row.file_name).replace(/[\r\n"\\]/g, '_').replace(/[^\x20-\x7E]/g, '_')}"`,
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          });
          return res.end(row.bytes);
        }
        return jsonResponse(res, 200, { data: { id: row.id, parentKind: row.parent_kind, parentId: row.parent_id, kind: row.kind, date: row.date, fileName: row.file_name, mime: row.mime, digest: row.digest, signer: row.signer, documentRef: row.document_ref, claims: row.claims, reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at } });
      }

      if (parts[0] === 'meters' && req.method === 'POST' && parts.length === 1) {
        const body = await readBody(req);
        const facility = requireFacilityScope(db, auth.user, body.facilityId);
        return jsonResponse(res, 200, { data: await command(req, auth, 'meters', body, ['facilityId', 'accountId', 'resource', 'register', 'unit', 'boundary', 'verificationDue'], 'meter.manage', { facilityId: facility.id, region: facility.region }, (ctx) => {
          if (body.unit !== resourceUnit(db,body.resource)) throw validationError('unit','incompatible resource unit');
          requireNonEmptyString(body.register,'register',80);
          requireNonEmptyString(body.boundary,'boundary',160);
          if (body.verificationDue) requireIsoDate(body.verificationDue,'verificationDue');
          if (body.accountId && !db.prepare('SELECT id FROM accounts WHERE id=? AND facility_id=? AND resource=?')
            .get(body.accountId, facility.id, body.resource)) throw notFoundError('unknown meter account');
          const id = randomId('m');
          db.prepare('INSERT INTO meters(id,facility_id,account_id,resource,register,unit,boundary,verification_due,state,version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, facility.id, body.accountId || null, body.resource, body.register, body.unit, body.boundary, body.verificationDue || null, 'active', 1, nowIso());
          ctx.emit({ type: 'entity.created', entityId: id, entityVersion: 1, actorId: auth.user.id, grant: 'meter.manage', scope: { facilityId: facility.id, resource: body.resource }, payload: { accountId: body.accountId } });
          return { entityId: id, version: 1, result: { meterId: id, state: 'active' } };
        }) });
      }

      if (parts[0] === 'meters' && parts.length === 3 && parts[2] === 'segments' && req.method === 'GET') {
        const data = readTx(db, () => {
          const meter = db.prepare('SELECT * FROM meters WHERE id=?').get(parts[1]);
          if (!meter || !mayReadMeter(db, auth.user, meter)) throw notFoundError('unknown or out-of-scope meter');
          return meterSegmentHistory(db, meter, queryRevision(db, query));
        });
        const page = lifecyclePage(data.items, query, auth.user, { meterId: parts[1] }, data.revision);
        return jsonResponse(res, 200, { data: { ...data, ...page } });
      }

      if (parts[0] === 'meters' && parts.length === 3 && parts[2] === 'retire' && req.method === 'POST') {
        const body = await readBody(req);
        const meter = db.prepare('SELECT * FROM meters WHERE id=?').get(parts[1]);
        if (!meter || !mayReadMeter(db, auth.user, meter)) throw notFoundError('unknown or out-of-scope meter');
        const facility = db.prepare('SELECT region,id FROM facilities WHERE id=?').get(meter.facility_id);
        const scope = { region: facility.region, facilityId: facility.id, accountId: meter.account_id, resource: meter.resource };
        return jsonResponse(res, 200, { data: await command(req, auth, `meters/${meter.id}/retire`, body,
          ['reason', 'closingEvidenceId'], 'meter.manage', scope, (ctx) => {
            const current = db.prepare('SELECT * FROM meters WHERE id=?').get(meter.id);
            assertExpectedVersion(current, body.expectedVersion);
            return retireMeter(db, ctx, auth.user, current, scope, body,
              (final) => insertReading(db, ctx, auth.user, current, final));
          }) });
      }

      if (parts[0] === 'meters' && parts[1] && parts[2] === 'segments' && req.method === 'POST') {
        const body = await readBody(req);
        const meter = db.prepare('SELECT * FROM meters WHERE id=?').get(parts[1]);
        if (!meter) throw notFoundError('unknown meter');
        const facility = requireFacilityScope(db, auth.user, meter.facility_id);
        const scope = { region: facility.region, facilityId: facility.id, accountId: meter.account_id, resource: meter.resource };
        return jsonResponse(res, 200, { data: await command(req, auth, `meters/${meter.id}/segments`, body, ['from', 'to', 'factor', 'rolloverModulus', 'closingEvidenceId', 'openingEvidenceId'], 'meter.manage', scope, (ctx) => {
          const current = db.prepare('SELECT * FROM meters WHERE id=?').get(meter.id);
          assertExpectedVersion(current, body.expectedVersion);
          if (current.state !== 'active') throw conflictError('state', 'meter already retired');
          const from = requireIsoInstant(body.from, 'from');
          const to = body.to ? requireIsoInstant(body.to, 'to') : null;
          if ((to && to <= from) || parseDecimal(body.factor, 'factor').num <= 0n) throw validationError('factor', 'positive factor and valid segment window required');
          const overlaps = db.prepare(`SELECT * FROM meter_segments WHERE meter_id=? AND from_instant<?
            AND (to_instant IS NULL OR to_instant>?) AND state='active'`).all(meter.id, to ?? '9999-12-31', from);
          if (overlaps.some((segment) => segment.to_instant || segment.from_instant >= from) || overlaps.length > 1) throw conflictError('from', 'overlapping meter segment');
          if (body.rolloverModulus !== undefined && body.rolloverModulus !== null &&
              parseDecimal(body.rolloverModulus, 'rolloverModulus').num <= 0n) throw validationError('rolloverModulus', 'positive modulus required');
          if (overlaps.length) {
            const closing = replacementWitness(db, current, body.closingEvidenceId, 'meter_closing', from, { reviewed: false });
            const opening = replacementWitness(db, current, body.openingEvidenceId, 'meter_opening', from, { reviewed: false });
            checkReplacementNeighbors(db, current, from, closing.value, opening.value);
            for (const witness of [closing, opening]) {
              if (db.prepare('SELECT id FROM meter_segments WHERE closing_evidence_id=? OR opening_evidence_id=?').get(witness.id, witness.id)) {
                throw conflictError('evidenceIds', 'meter witness is already used');
              }
              db.prepare('UPDATE evidence SET reviewed_by=COALESCE(reviewed_by,?), reviewed_at=COALESCE(reviewed_at,?) WHERE id=?')
                .run(auth.user.id, nowIso(), witness.id);
            }
            db.prepare('UPDATE meter_segments SET to_instant=? WHERE id=?').run(from, overlaps[0].id);
          } else if (body.closingEvidenceId || body.openingEvidenceId) {
            throw validationError('evidenceIds', 'replacement requires a predecessor meter segment');
          }
          const id = randomId('seg');
          db.prepare('INSERT INTO meter_segments(id,meter_id,from_instant,to_instant,factor,rollover_modulus,closing_evidence_id,opening_evidence_id,state,version) VALUES(?,?,?,?,?,?,?,?,?,?)')
            .run(id, meter.id, from, to, String(body.factor), body.rolloverModulus ? String(body.rolloverModulus) : null, body.closingEvidenceId || null, body.openingEvidenceId || null, 'active', 1);
          db.prepare('INSERT INTO meter_segment_changes(segment_id,previous_id,seq) VALUES(?,?,?)').run(id, overlaps[0]?.id ?? null, ctx.seq);
          db.prepare('UPDATE meters SET version=version+1 WHERE id=?').run(meter.id);
          ctx.emit({ type: 'entity.updated', entityId: meter.id, entityVersion: meter.version + 1, actorId: auth.user.id, grant: 'meter.manage', scope: { facilityId: meter.facility_id }, payload: { segmentId: id, meterId: meter.id, replacesSegmentId: overlaps[0]?.id ?? null } });
          return { entityId: meter.id, version: meter.version + 1, result: { segmentId: id, state: 'active' } };
        }) });
      }

      if (parts[0] === 'meters' && parts[1] && parts[2] === 'readings' && req.method === 'GET') {
        const meter = db.prepare('SELECT * FROM meters WHERE id=?').get(parts[1]);
        if (!meter) throw notFoundError('unknown meter');
        if (!mayReadMeter(db, auth.user, meter)) throw notFoundError('unknown or out-of-scope meter');
        const revision = queryRevision(db, query);
        const rows = query.revision === undefined && query.asOf === undefined
          ? db.prepare('SELECT * FROM readings WHERE meter_id=? ORDER BY observed_at,seq').all(meter.id)
          : admittedReadingsAt(db, meter.id, revision);
        const operationFor = db.prepare(`SELECT operation_id FROM events
          WHERE entity_id=? AND operation_id IS NOT NULL ORDER BY seq DESC,ordinal DESC LIMIT 1`);
        const page = cursorPage(rows, query, (r) => ({ id: r.id, register: r.register, observedAt: r.observed_at,
          value: r.value, unit: r.unit, source: r.source, evidenceIds: parseJson(r.evidence_json, []),
          status: r.status, holdCode: r.hold_code, supersedesId: r.supersedes_id, version: r.version,
          actorId: r.actor_id, operationId: operationFor.get(r.id)?.operation_id ?? null }));
        return jsonResponse(res, 200, { data: { ...page, revision } });
      }

      if (parts[0] === 'meters' && parts[1] && parts[2] === 'preview' && req.method === 'POST') {
        const body = requireKeys(await readBody(req), ['operationId', 'expectedVersion', 'register', 'observedAt', 'value', 'unit', 'source', 'evidenceIds', 'supersedesId']);
        validateCsrf(auth, req);
        const data = readTx(db, () => {
          const meter = db.prepare('SELECT * FROM meters WHERE id=?').get(parts[1]);
          if (!meter) throw notFoundError('unknown meter');
          requireFacilityScope(db, auth.user, meter.facility_id);
          requireCapability(db, auth.user, 'reading.submit', { facilityId: meter.facility_id, region: requireFacilityScope(db, auth.user, meter.facility_id).region, accountId: meter.account_id, resource: meter.resource });
          return previewReading(db, meter, body);
        });
        return jsonResponse(res, 200, { data });
      }

      if (parts[0] === 'meters' && parts[1] && parts[2] === 'readings' && req.method === 'POST') {
        const body = await readBody(req);
        const meter = db.prepare('SELECT * FROM meters WHERE id=?').get(parts[1]);
        if (!meter) throw notFoundError('unknown meter');
        requireFacilityScope(db, auth.user, meter.facility_id);
        return jsonResponse(res, 200, { data: await command(req, auth, `meters/${meter.id}/readings`, body, ['register', 'observedAt', 'value', 'unit', 'source', 'evidenceIds', 'supersedesId'], 'reading.submit', { facilityId: meter.facility_id, region: requireFacilityScope(db, auth.user, meter.facility_id).region, accountId: meter.account_id, resource: meter.resource }, (ctx) => {
          const current = db.prepare('SELECT * FROM meters WHERE id=?').get(meter.id);
          assertExpectedVersion(current, body.expectedVersion);
          const inserted = insertReading(db, ctx, auth.user, current, body);
          return { entityId: inserted.reading.id, version: inserted.reading.version, result: { readingId: inserted.reading.id, status: inserted.reading.status, duplicate: inserted.duplicate, priorValue: inserted.preview?.priorValue ?? null, delta: inserted.preview?.delta ?? null, projectedCostK: inserted.preview?.projectedCostK ?? null, costEstimate: inserted.preview?.costEstimate ?? null, holdCode: inserted.reading.holdCode || inserted.preview?.holdCode || null } };
        }) });
      }

      if (parts[0] === 'imports' && req.method === 'POST' && parts.length === 1) {
        const body = await readBody(req);
        return jsonResponse(res, 200, { data: await command(req, auth, 'imports', body, ['fileName', 'csvText'], 'import.write', { region: auth.user.region }, (ctx) => {
          requireNonEmptyString(body.fileName, 'fileName', 240);
          const rows = validateImportRows(db, String(body.csvText || ''), auth.user);
          const digest = sha256(body.csvText);
          const id = randomId('imp');
          db.prepare('INSERT INTO import_batches(id,file_name,digest,csv_text,status,revision,version,actor_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
            .run(id, body.fileName, digest, body.csvText, 'previewed', 1, 1, auth.user.id, nowIso());
          const ins = db.prepare('INSERT INTO import_rows(id,batch_id,row_index,meter_id,register,observed_at,value,unit,state,errors_json,reading_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
          rows.forEach((row, index) => ins.run(randomId('impr'), id, index + 1, row.meterId, row.register, row.observedAt, row.value, row.unit, row.state, JSON.stringify(row.errors), null));
          ctx.emit({ type: 'entity.created', entityId: id, entityVersion: 1, actorId: auth.user.id, grant: 'import.write', scope: { region: auth.user.region }, payload: { digest, rows: rows.length, invalid: rows.filter((r) => r.state !== 'valid').length } });
          return { entityId: id, version: 1, result: { batchId: id, digest, rows, revision: 1 } };
        }) });
      }

      if (parts[0] === 'imports' && parts[1] && req.method === 'GET') {
        const batch = db.prepare('SELECT * FROM import_batches WHERE id=?').get(parts[1]);
        if (!batch || batch.actor_id !== auth.user.id) throw notFoundError('unknown import');
        const rows = db.prepare('SELECT * FROM import_rows WHERE batch_id=? ORDER BY row_index').all(batch.id).map((r) => ({ ...r, errors: parseJson(r.errors_json, []) }));
        return jsonResponse(res, 200, { data: { id: batch.id, fileName: batch.file_name, digest: batch.digest, status: batch.status, revision: batch.revision, version: batch.version, rows, counts: parseJson(batch.counts_json, null) } });
      }

      if (parts[0] === 'imports' && parts[1] && parts[2] === 'commit' && req.method === 'POST') {
        const body = await readBody(req);
        const batch = db.prepare('SELECT * FROM import_batches WHERE id=?').get(parts[1]);
        if (!batch || batch.actor_id !== auth.user.id) throw notFoundError('unknown import');
        return jsonResponse(res, 200, { data: await command(req, auth, `imports/${batch.id}/commit`, body, ['digest'], 'import.write', { region: auth.user.region }, (ctx) => {
          const currentBatch = db.prepare('SELECT * FROM import_batches WHERE id=?').get(batch.id);
          assertExpectedVersion(currentBatch, body.expectedVersion);
          if (batch.digest !== body.digest) throw conflictError('digest', 'digest does not match preview');
          if (currentBatch.status === 'committed') throw conflictError('state', 'batch already committed');
          const rows = validateImportRows(db, batch.csv_text, auth.user);
          if (rows.some((row) => row.state !== 'valid')) throw validationError('csvText', 'invalid or conflicting row blocks the entire batch', 'validation_failed', 422);
          const readingIds = [];
          const updateRow = db.prepare('UPDATE import_rows SET state=?, reading_id=? WHERE batch_id=? AND row_index=?');
          rows.forEach((row, index) => {
            const meter = db.prepare('SELECT * FROM meters WHERE id=?').get(row.meterId);
            const inserted = insertReading(db, ctx, auth.user, meter, { register: row.register, observedAt: row.observedAt, value: row.value, unit: row.unit, source: 'import', evidenceIds: [] }, 'import');
            const readingId = inserted.reading.id;
            if (!inserted.duplicate) readingIds.push(readingId);
            updateRow.run(inserted.duplicate ? 'duplicate' : 'committed', readingId, batch.id, index + 1);
          });
          const counts = { rows: rows.length, committed: readingIds.length, duplicates: rows.length - readingIds.length };
          db.prepare('UPDATE import_batches SET status=?, revision=revision+1, version=version+1, committed_at=?, counts_json=? WHERE id=?')
            .run('committed', nowIso(), JSON.stringify(counts), batch.id);
          ctx.emit({ type: 'import.committed', entityId: batch.id, entityVersion: batch.version + 1, actorId: auth.user.id, grant: 'import.write', scope: { region: auth.user.region }, payload: { digest: batch.digest, counts, readingIds } });
          return { entityId: batch.id, version: batch.version + 1, result: { counts, readingIds, digest: batch.digest } };
        }) });
      }

      if (parts[0] === 'accounts' && parts.length === 1 && req.method === 'POST') {
        const body = await readBody(req);
        const facility = requireFacilityScope(db, auth.user, body.facilityId);
        const scope = {region:facility.region,facilityId:facility.id,resource:body.resource};
        return jsonResponse(res,200,{data:await command(req,auth,'accounts',body,
          ['facilityId','resource','supplier','contract'],'account.create',scope,ctx => {
            if (body.expectedVersion !== 0) throw conflictError('expectedVersion','new account requires version zero');
            resourceUnit(db,body.resource);
            requireNonEmptyString(body.supplier,'supplier',200);
            requireNonEmptyString(body.contract,'contract',200);
            const id = randomId('acct');
            db.prepare('INSERT INTO accounts(id,facility_id,resource,supplier,contract,state,version,created_at) VALUES(?,?,?,?,?,?,1,?)')
              .run(id,facility.id,body.resource,body.supplier,body.contract,'active',nowIso());
            ctx.emit({type:'account.created',entityId:id,entityVersion:1,actorId:auth.user.id,grant:'account.create',scope});
            return {entityId:id,version:1,result:{accountId:id}};
          })});
      }

      if (parts[0] === 'accounts' && req.method === 'GET' && parts.length === 1) {
        let rows = db.prepare('SELECT accounts.*, facilities.region FROM accounts JOIN facilities ON facilities.id=accounts.facility_id ORDER BY accounts.id').all();
        rows = rows.filter((row) => mayReadAccountMetadata(db, auth.user, row));
        if (query.facilityId) rows = rows.filter((r) => r.facility_id === query.facilityId);
        if (query.resource) rows = rows.filter((r) => r.resource === query.resource);
        return jsonResponse(res, 200, { data: cursorPage(rows, query, (r) => ({ id: r.id, facilityId: r.facility_id, resource: r.resource, supplier: r.supplier, contract: r.contract, state: r.state, version: r.version })) });
      }

      if (parts[0] === 'accounts' && parts[1] && req.method === 'GET' && parts.length === 2) {
        const account = requireAccountScope(db, auth.user, parts[1]);
        if (!mayReadAccountMetadata(db, auth.user, account)) throw notFoundError('unknown account');
        return jsonResponse(res, 200, { data: account });
      }

      if (parts[0] === 'accounts' && parts[1] && parts[2] === 'invoices' && req.method === 'GET') {
        const account = requireAccountScope(db, auth.user, parts[1]);
        if (!mayReadAccountMetadata(db, auth.user, account)) throw notFoundError('unknown account');
        const rows = db.prepare('SELECT * FROM invoices WHERE account_id=? ORDER BY period_from').all(account.id);
        return jsonResponse(res, 200, { data: cursorPage(rows, query, (r) => ({ id: r.id, periodFrom: r.period_from, periodTo: r.period_to, invoiceNumber: r.invoice_number, status: r.status, version: r.version })) });
      }

      if (parts[0] === 'accounts' && parts[1] && parts[2] === 'invoices' && req.method === 'POST') {
        const body = await readBody(req);
        const account = requireAccountScope(db, auth.user, parts[1]);
        return jsonResponse(res, 200, { data: await command(req, auth, `accounts/${account.id}/invoices`, body, ['periodFrom', 'periodTo', 'invoiceNumber', 'evidenceId', 'lines'], 'reading.submit', { accountId: account.id, facilityId: account.facility_id, region: requireFacilityScope(db, auth.user, account.facility_id).region, resource: account.resource }, (ctx) => {
          return receiveInvoice(db,ctx,auth.user,account,body);
        }) });
      }

      if (parts[0] === 'settlement-groups' && parts.length === 2 && req.method === 'GET') {
        return jsonResponse(res, 200, { data: readTx(db, () => settlementPacket(db, auth.user, parts[1])) });
      }
      if (parts[0] === 'invoices' && parts[1] && req.method === 'GET') {
        const invoice = db.prepare('SELECT * FROM invoices WHERE id=?').get(parts[1]);
        if (!invoice) throw notFoundError('unknown invoice');
        requireAccountScope(db, auth.user, invoice.account_id);
        const revision = queryRevision(db, query);
        if (invoice.seq > revision) throw notFoundError('unknown invoice at revision');
        const financeLine = db.prepare('SELECT id FROM invoice_lines WHERE invoice_id=? ORDER BY id LIMIT 1').get(invoice.id);
        const line = financeLine ? lineContext(db, financeLine.id) : null;
        const permitted = line ? ['post', 'landlord'].filter((payer) => activeGrants(db, auth.user.id).some((grant) =>
          grant.capability === 'accounts.read' && scopeMatches(grant.scope, financeScope(line, payer)))) : [];
        if (!permitted.length) throw notFoundError('unknown invoice');
        const replay = replayInvoice(db, invoice.id, { revision });
        const allocation = allocateInvoiceAmounts(db, invoice.id, replay, { revision });
        const allocations = permitted.length === 2 ? allocation : {
          billed: Object.fromEntries(Object.entries(allocation.billed).filter(([payer]) => permitted.includes(payer))),
          replayed: Object.fromEntries(Object.entries(allocation.replayed).filter(([payer]) => permitted.includes(payer))),
        };
        const entries = db.prepare('SELECT * FROM entries WHERE invoice_line_id IN (SELECT id FROM invoice_lines WHERE invoice_id=?) AND seq<=? ORDER BY posted_at,id').all(invoice.id, revision)
          .filter((entry) => permitted.includes(entry.payer))
          .map((r) => ({ id: r.id, accountId: r.account_id, invoiceLineId: r.invoice_line_id, payer: r.payer, amountK: r.amount_k, reversesEntryId: r.reverses_entry_id, postedAt: r.posted_at, evidenceId: r.evidence_id }));
        return jsonResponse(res, 200, { data: { ...(permitted.length === 2 ? replay : { invoiceId: invoice.id, accountId: invoice.account_id, periodFrom: invoice.period_from, periodTo: invoice.period_to, reproductionState: replay.reproductionState }), status: invoice.status, version: invoice.version, revision, allocations, entries, rejections: permitted.length === 2 ? replay.lines.filter((l) => l.hold).map((l) => l.hold) : [] } });
      }

      if (parts[0] === 'accounts' && parts[1] && parts[2] === 'terms' && req.method === 'POST') {
        const body = await readBody(req);
        const account = requireAccountScope(db, auth.user, parts[1]);
        const region = db.prepare('SELECT region FROM facilities WHERE id=?').get(account.facility_id).region;
        const scope = { region, accountId: account.id, facilityId: account.facility_id, resource: account.resource };
        if (parts.length === 3) return jsonResponse(res, 200, { data: await command(req, auth, `accounts/${account.id}/terms`, body,
          ['kind', 'effectiveFrom', 'effectiveTo', 'evidenceIds', 'terms', 'reason'], 'terms.write', scope,
          (ctx) => draftTerms(db, ctx, auth.user, account, body)) });
        if (parts.length === 4 && parts[3] === 'publish') return jsonResponse(res, 200, { data: await command(req, auth, `accounts/${account.id}/terms/publish`, body,
          ['draftId'], 'terms.publish', scope, (ctx) => publishTerms(db, ctx, auth.user, account, body)) });
      }

      if (parts[0] === 'accounts' && parts.length === 3 && ['terms', 'tariffs'].includes(parts[2]) && req.method === 'GET') {
        const data = readTx(db, () => {
          const account = requireAccountScope(db, auth.user, parts[1]);
          requireInvoiceRead(db, auth.user, account);
          const region = db.prepare('SELECT region FROM facilities WHERE id=?').get(account.facility_id).region;
          const scope = financeScope({ ...account, region, account_id: account.id });
          const kind = parts[2] === 'tariffs' ? 'tariff' : query.kind ?? 'rights';
          const rows = accountTermsHistory(db, auth.user, account, scope, kind, query.effectiveOn);
          return lifecyclePage(rows, query, auth.user, { accountId: account.id, kind, effectiveOn: query.effectiveOn ?? null },
            getMeta(db, 'commitSeq', '0'));
        });
        return jsonResponse(res, 200, { data });
      }

      if (parts[0] === 'accounts' && parts[1] && parts[2] === 'compare' && req.method === 'GET') {
        const account = requireAccountScope(db, auth.user, parts[1]);
        requireInvoiceRead(db, auth.user, account);
        return jsonResponse(res, 200, { data: tariffCompare(db, account.id, query) });
      }

      if (parts[0] === 'adjustments' && req.method === 'POST' && parts.length === 1) {
        const body = await readBody(req);
        const line = lineContext(db, body.invoiceLineId);
        requireAccountScope(db, auth.user, line.account_id);
        return jsonResponse(res, 200, { data: await command(req, auth, 'adjustments', body, ['invoiceLineId', 'payer', 'amountK', 'evidenceIds', 'reason', 'reversesEntryId', 'caseId'], 'finance.propose', financeScope(line, body.payer), (ctx) => createAdjustment(db, ctx, auth.user, body)) });
      }

      if (parts[0] === 'adjustments' && parts[1] && req.method === 'GET' && parts.length === 2) {
        const row = db.prepare('SELECT * FROM adjustments WHERE id=?').get(parts[1]);
        if (!row) throw notFoundError('unknown adjustment');
        const line = lineContext(db, row.invoice_line_id);
        requireAccountScope(db, auth.user, line.account_id);
        requireCapability(db, auth.user, 'accounts.read', financeScope(line, row.payer));
        const approvalRow = db.prepare('SELECT * FROM approvals WHERE adjustment_id=? ORDER BY seq DESC LIMIT 1').get(row.id);
        const fullRead = ['post', 'landlord'].every((payer) => hasCapability(db, auth.user.id, 'accounts.read', financeScope(line, payer)));
        const approval = approvalRow && (fullRead ? approvalRow : { id: approvalRow.id,
          checker_id: approvalRow.checker_id, created_at: approvalRow.created_at });
        const entries = db.prepare('SELECT * FROM entries WHERE adjustment_id=?').all(row.id);
        return jsonResponse(res, 200, { data: { ...row, evidenceIds: parseJson(row.evidence_json, []), approval, entries } });
      }

      if (parts[0] === 'adjustments' && parts[1] && parts[2] === 'approve' && req.method === 'POST') {
        const body = await readBody(req);
        const adjustment = db.prepare('SELECT * FROM adjustments WHERE id=?').get(parts[1]);
        if (!adjustment) throw notFoundError('unknown adjustment');
        const line = lineContext(db, adjustment.invoice_line_id);
        requireAccountScope(db, auth.user, line.account_id);
        return jsonResponse(res, 200, { data: await command(req, auth, `adjustments/${adjustment.id}/approve`, body, ['evidenceIds', 'reason'], 'finance.approve', financeScope(line, adjustment.payer), (ctx) => approveAdjustment(db, ctx, auth.user, adjustment.id, body)) });
      }

      if (parts[0] === 'adjustments' && parts[1] && parts[2] === 'post' && req.method === 'POST') {
        const body = await readBody(req);
        const adjustment = db.prepare('SELECT * FROM adjustments WHERE id=?').get(parts[1]);
        if (!adjustment) throw notFoundError('unknown adjustment');
        const line = lineContext(db, adjustment.invoice_line_id);
        requireAccountScope(db, auth.user, line.account_id);
        return jsonResponse(res, 200, { data: await command(req, auth, `adjustments/${adjustment.id}/post`, body, ['approvalId', 'settlementEvidenceId', 'documentLineKey'], 'finance.post', financeScope(line, adjustment.payer), (ctx) => postAdjustment(db, ctx, auth.user, adjustment.id, body)) });
      }

      if (parts[0] === 'adjustments' && parts[1] && parts[2] === 'action' && req.method === 'POST') {
        const body = await readBody(req);
        const adjustment = db.prepare('SELECT * FROM adjustments WHERE id=?').get(parts[1]);
        if (!adjustment) throw notFoundError('unknown adjustment');
        const line = lineContext(db, adjustment.invoice_line_id);
        requireAccountScope(db, auth.user, line.account_id);
        return jsonResponse(res, 200, { data: await command(req, auth, `adjustments/${adjustment.id}/action`, body, ['action', 'reason', 'evidenceIds'], 'finance.approve', financeScope(line, adjustment.payer), (ctx) => adjustmentAction(db, ctx, auth.user, adjustment.id, body)) });
      }

      if (parts[0] === 'cases' && req.method === 'POST' && parts.length === 1) {
        const body = await readBody(req);
        return jsonResponse(res, 200, { data: await command(req, auth, 'cases', body, ['invoiceId', 'compareInvoiceId', 'ownerId', 'dueAt'], 'case.manage', { region: auth.user.region }, (ctx) => {
          const invoice = db.prepare('SELECT * FROM invoices WHERE id=?').get(body.invoiceId);
          if (!invoice) throw notFoundError('unknown invoice');
          const account = requireAccountScope(db, auth.user, invoice.account_id);
          const facility = requireFacilityScope(db, auth.user, account.facility_id);
          requireCapability(db, auth.user, 'case.manage', { region: facility.region, facilityId: facility.id, accountId: account.id });
          const ownerId = body.ownerId ?? auth.user.id;
          const owner = db.prepare('SELECT * FROM users WHERE id=?').get(ownerId);
          if (owner?.region !== facility.region || !hasCapability(db, ownerId, 'case.manage',
            { region: facility.region, facilityId: facility.id, accountId: account.id, resource: account.resource })) {
            throw forbiddenError('owner lacks case authority for this account');
          }
          const id = randomId('case');
          const comparison = caseComparison(db, { id, invoice_id: invoice.id }, body.compareInvoiceId);
          const { deltaK: delta, buckets } = comparison;
          db.prepare(`INSERT INTO cases(id,version,facility_id,account_id,invoice_id,compare_invoice_id,resource,period_from,period_to,status,disposition,payer,delta_k,buckets_json,candidates_json,owner_id,due_at,created_at,updated_at,seq)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(id, 1, account.facility_id, account.id, invoice.id, body.compareInvoiceId || null, account.resource, invoice.period_from, invoice.period_to, body.compareInvoiceId ? 'new' : 'evidence_requested', null, comparison.payer, delta, JSON.stringify(buckets), '[]', ownerId, body.dueAt || null, nowIso(), nowIso(), ctx.seq);
          snapshotCase(db, id, ctx.at, ctx.seq);
          ctx.emit({ type: 'case.transitioned', entityId: id, entityVersion: 1, actorId: auth.user.id, grant: 'case.manage', scope: { facilityId: account.facility_id, accountId: account.id }, payload: { from: null, to: body.compareInvoiceId ? 'new' : 'evidence_requested' } });
          return { entityId: id, version: 1, result: { caseId: id, status: body.compareInvoiceId ? 'new' : 'evidence_requested' } };
        }) });
      }

      if (parts[0] === 'cases' && parts[1] && req.method === 'GET' && parts.length === 2) {
        const item = db.prepare('SELECT * FROM cases WHERE id=?').get(parts[1]);
        if (!item) throw notFoundError('unknown case');
        if (!mayReadCase(db, auth.user, item)) throw notFoundError('unknown or out-of-scope case');
        const buckets = parseJson(item.buckets_json, []);
        const snapshot = db.prepare('SELECT snapshot_json FROM case_revisions WHERE case_id=? AND version=?').get(item.id, item.version);
        const stored = parseJson(snapshot?.snapshot_json, {});
        const physicalQuantity = stored.physicalQuantity ?? null;
        const owner = db.prepare('SELECT id,login,name FROM users WHERE id=?').get(item.owner_id);
        const invoiceLineIds = db.prepare('SELECT id FROM invoice_lines WHERE invoice_id IN (?,?)').all(item.invoice_id, item.compare_invoice_id || '').map((line) => line.id);
        const evidenceRows = db.prepare(`SELECT * FROM evidence WHERE (parent_kind='case' AND parent_id=?) OR (parent_kind='account' AND parent_id=?) OR (parent_kind='invoice_line' AND parent_id IN (${invoiceLineIds.map(() => '?').join(',') || "''"})) ORDER BY date,id`)
          .all(item.id, item.account_id, ...invoiceLineIds)
          .map((row) => ({ ...row, claims: parseJson(row.claims_json, []) }))
          .filter((row) => visibleEvidence(db, auth.user, row))
          .map((row) => ({ id: row.id, parentKind: row.parent_kind, parentId: row.parent_id, kind: row.kind, date: row.date,
            fileName: row.file_name, mime: row.mime, digest: row.digest, signer: row.signer, documentRef: row.document_ref,
            reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at, claims: row.claims }));
        const facilityVersion = db.prepare('SELECT name FROM facility_versions WHERE facility_id=? AND version=(SELECT current_version FROM facilities WHERE id=?)').get(item.facility_id, item.facility_id);
        const linkedWork = db.prepare('SELECT id,version,type_version_id,state,scheduled_at,due_at,minutes,skill,assignee_id,team_id FROM work WHERE case_id=? ORDER BY due_at').all(item.id)
          .map((work) => ({ id: work.id, version: work.version, typeVersionId: work.type_version_id, state: work.state, scheduledAt: work.scheduled_at, dueAt: work.due_at, minutes: work.minutes, skill: work.skill, assigneeId: work.assignee_id, teamId: work.team_id }));
        return jsonResponse(res, 200, { data: { id: item.id, version: item.version, facilityId: item.facility_id, facilityName: facilityVersion?.name ?? null, accountId: item.account_id, invoiceId: item.invoice_id, compareInvoiceId: item.compare_invoice_id, resource: item.resource, periodFrom: item.period_from, periodTo: item.period_to, status: item.status, disposition: item.disposition, payer: item.payer, deltaK: item.delta_k, ownerId: item.owner_id, ownerName: owner?.name ?? null, ownerLogin: owner?.login ?? null, dueAt: item.due_at, work: linkedWork, evidence: evidenceRows, physicalQuantity, recommendation: caseRecommendation(db, item), allowedActions: (caseActions[item.status] ?? []).filter((action) => action === 'refer'
          ? item.payer === 'landlord' && hasCapability(db, auth.user.id, 'case.refer', caseScope(db, item))
          : hasCapability(db, auth.user.id, 'case.manage', caseScope(db, item)) &&
            !(action === 'close' && item.status === 'approved' && item.disposition === 'adjust')), buckets, candidates: parseJson(item.candidates_json, []), nextAction: { key: 'request_evidence', label: 'Запросить поверку/доказательство', costK: 1200, sourceRefs: [] }, gates: stored.gates ?? [], sourceRefs: [{ kind: 'case', id: item.id, version: item.version, evidenceId: null }] } });
      }

      if (parts[0] === 'cases' && parts[1] && parts[2] === 'action' && req.method === 'POST') {
        const body = await readBody(req);
        const item = db.prepare('SELECT * FROM cases WHERE id=?').get(parts[1]);
        if (!item) throw notFoundError('unknown case');
        const capability = body.action === 'refer' ? 'case.refer' : 'case.manage';
        return jsonResponse(res, 200, { data: await command(req, auth, `cases/${item.id}/action`, body, ['action', 'reason', 'evidenceIds', 'disposition', 'recipientId', 'workId', 'compareInvoiceId', 'ownerId', 'dueAt'], capability, { facilityId: item.facility_id, region: requireFacilityScope(db, auth.user, item.facility_id).region, accountId: item.account_id, resource: item.resource }, (ctx) => {
          assertExpectedVersion(db.prepare('SELECT * FROM cases WHERE id=?').get(item.id), body.expectedVersion);
          if (!(caseActions[item.status] || []).includes(body.action)) throw conflictError('action', `action ${body.action} is invalid from ${item.status}`);
          let status = item.status;
          let disposition = item.disposition;
          let payer = item.payer;
          let delta = item.delta_k;
          let buckets = parseJson(item.buckets_json, []);
          let referralId = null;
          let gates = [];
          const previous = db.prepare("SELECT payload_json FROM events WHERE entity_id=? AND type='case.transitioned' ORDER BY seq").all(item.id);
          const priorEvidence = previous.flatMap((event) => parseJson(event.payload_json, {}).evidenceIds || []);
          const evidenceIds = [...new Set([...priorEvidence, ...(body.evidenceIds || [])])];
          for (const id of body.evidenceIds || []) {
            const evidence = evidenceRow(db, id);
            if (!((evidence.parent_kind === 'case' && evidence.parent_id === item.id) ||
                  (evidence.parent_kind === 'account' && evidence.parent_id === item.account_id) ||
                  (evidence.parent_kind === 'invoice_line' && db.prepare('SELECT id FROM invoice_lines WHERE id=? AND invoice_id=?')
                    .get(evidence.parent_id, item.invoice_id)))) {
              throw validationError('evidenceIds', 'evidence is outside the case and account');
            }
          }
          if (body.action === 'assign') {
            if (!body.ownerId) throw validationError('ownerId', 'required');
            const owner = db.prepare('SELECT * FROM users WHERE id=?').get(body.ownerId);
            if (!owner || owner.region !== auth.user.region || !hasCapability(db, owner.id, 'case.manage', caseScope(db, item))) {
              throw validationError('ownerId', 'owner lacks case authority for this scope');
            }
            if (body.dueAt) requireIsoInstant(body.dueAt, 'dueAt');
            db.prepare('UPDATE cases SET owner_id=?, due_at=?, version=version+1, updated_at=? WHERE id=?')
              .run(body.ownerId, body.dueAt || null, nowIso(), item.id);
            snapshotCase(db, item.id, ctx.at, ctx.seq, evidenceIds, gates);
            ctx.emit({ type: 'case.assigned', entityId: item.id, entityVersion: item.version + 1, actorId: auth.user.id, grant: capability, scope: { facilityId: item.facility_id, accountId: item.account_id }, payload: { ownerId: body.ownerId, dueAt: body.dueAt || null, reason: body.reason || null } });
            return { entityId: item.id, version: item.version + 1, result: { state: status, ownerId: body.ownerId, dueAt: body.dueAt || null } };
          }
          if (body.action === 'triage') status = 'triage';
          if (body.action === 'request_evidence') status = 'evidence_requested';
          if (body.action === 'attach_evidence') {
            if (!(body.evidenceIds || []).length && !body.compareInvoiceId) throw validationError('evidenceIds', 'case evidence required');
            if (body.compareInvoiceId && item.compare_invoice_id && item.compare_invoice_id !== body.compareInvoiceId) throw conflictError('compareInvoiceId', 'comparison is already pinned');
            const comparison = caseComparison(db, item, body.compareInvoiceId || item.compare_invoice_id, evidenceIds);
            ({ payer, buckets, deltaK: delta } = comparison);
            status = 'evidenced';
          } else if (body.compareInvoiceId) throw validationError('compareInvoiceId', 'use attach_evidence');
          if (body.action === 'propose') {
            if (!['adjust', 'tariff', 'physical', 'decline'].includes(body.disposition)) throw validationError('disposition', 'required');
            status = 'decision_pending'; disposition = body.disposition;
          }
          if (body.action === 'approve') {
            if (!disposition) throw conflictError('disposition', 'no proposed disposition');
            if (disposition === 'decline' && !body.reason) throw validationError('reason', 'decline requires a reason');
            if (disposition === 'physical') {
              const work = db.prepare('SELECT * FROM work WHERE id=? AND case_id=? AND facility_id=?').get(body.workId ?? '', item.id, item.facility_id);
              if (!work || !['awaiting_verification', 'verified'].includes(work.state) || caseRecommendation(db, item)?.eligibility !== 'propose_physical') throw validationError('workId', 'authorized payer and approved work required');
            }
            if (disposition === 'tariff') {
              const account = db.prepare('SELECT id FROM accounts WHERE id=?').get(item.account_id);
              const alternatives = db.prepare("SELECT id,terms_json FROM terms_versions WHERE account_id=? AND kind='tariff' AND state='published'").all(account.id);
              const allowed = alternatives.some((row) => parseJson(row.terms_json, {}).compareOnly &&
                tariffCompare(db, account.id, { alternativeId: row.id, periodFrom: item.period_from, periodTo: item.period_to })
                  .eligibilityGates.some((gate) => gate.allowed && evidenceIds.includes(gate.sourceRefs[0]?.evidenceId)));
              if (!allowed) throw validationError('disposition', 'signed actionable switching terms required');
            }
            if (disposition === 'adjust') {
              const comparison = caseComparison(db, item, item.compare_invoice_id, evidenceIds);
              if (comparison.payer !== payer) throw validationError('disposition', 'case payer has changed');
              const scope = caseAdjustmentGate(db, item, payer, evidenceIds);
              gates = [scope];
            }
            status = disposition === 'decline' ? 'declined' : 'approved';
          }
          if (body.action === 'refer') {
            if (!body.recipientId) throw validationError('recipientId', 'required');
            if (payer !== 'landlord') throw validationError('payer', 'landlord referral requires landlord payer');
            const clause = evidenceIds.map((id) => evidenceRow(db, id)).find((row) =>
              row.parent_kind === 'account' && row.parent_id === item.account_id && row.kind === 'lease' && row.reviewed_by);
            if (!clause) throw validationError('evidenceIds', 'reviewed landlord clause required');
            referralId = randomId('ref');
            db.prepare('INSERT INTO case_referrals(id,case_id,recipient_id,evidence_id,actor_id,created_at,seq) VALUES(?,?,?,?,?,?,?)')
              .run(referralId, item.id, body.recipientId, clause.id, auth.user.id, ctx.at, ctx.seq);
            status = 'referred';
          }
          if (body.action === 'escalate' || body.action === 'abandon') {
            if (!body.reason) throw validationError('reason', 'required');
            status = body.action === 'escalate' ? 'escalated' : 'abandoned';
          }
          if (body.action === 'close') {
            if (item.status === 'approved' && disposition === 'adjust') throw conflictError('action', 'finance posting required before closure');
            if (item.status === 'approved' && disposition === 'physical' &&
                !db.prepare("SELECT id FROM work WHERE case_id=? AND state='verified'").get(item.id)) {
              throw conflictError('action', 'physical verification required before closure');
            }
            status = 'closed';
          }
          db.prepare('UPDATE cases SET status=?, disposition=?, payer=?, delta_k=?, buckets_json=?, compare_invoice_id=COALESCE(?,compare_invoice_id), version=version+1, updated_at=? WHERE id=?')
            .run(status, disposition, payer, delta, JSON.stringify(buckets), body.compareInvoiceId || null, nowIso(), item.id);
          snapshotCase(db, item.id, ctx.at, ctx.seq, evidenceIds, gates);
          ctx.emit({ type: 'case.transitioned', entityId: item.id, entityVersion: item.version + 1, actorId: auth.user.id, grant: capability, scope: { facilityId: item.facility_id, accountId: item.account_id }, payload: { action: body.action, from: item.status, to: status, reason: body.reason || null, evidenceIds: body.evidenceIds || [], disposition, gates, recipientId: body.recipientId || null } });
          return { entityId: item.id, version: item.version + 1, result: { state: status, disposition, gates, referralId } };
        }) });
      }

      if (parts[0] === 'cases' && parts[2] === 'referrals' && parts.length === 4 && req.method === 'GET') {
        const row = db.prepare('SELECT r.*,c.facility_id,c.account_id,c.resource FROM case_referrals r JOIN cases c ON c.id=r.case_id WHERE r.id=? AND r.case_id=?').get(parts[3], parts[1]);
        if (!row) throw notFoundError('unknown referral');
        if (!mayReadCase(db, auth.user, row)) throw notFoundError('unknown or out-of-scope referral');
        return jsonResponse(res, 200, { data: { id: row.id, caseId: row.case_id, payer: 'landlord', recipientId: row.recipient_id,
          evidenceId: row.evidence_id, actorId: row.actor_id, createdAt: row.created_at,
          amountK: parseJson(db.prepare('SELECT buckets_json FROM cases WHERE id=?').get(row.case_id).buckets_json, []).find((bucket) => bucket.key === 'other_payer')?.amountK ?? null } });
      }

      if (parts[0] === 'explain' && req.method === 'POST') {
        const body = requireKeys(await readBody(req), ['operationId', 'expectedVersion', 'facilityId', 'resource', 'periodFrom', 'periodTo', 'asOf', 'intent']);
        validateCsrf(auth, req);
        const facility = requireFacilityScope(db, auth.user, body.facilityId);
        const scope = { facilityId: facility.id, region: facility.region, resource: body.resource };
        requireCapability(db, auth.user, 'explain.read', scope);
        requireIsoDate(body.periodFrom, 'periodFrom');
        requireIsoDate(body.periodTo, 'periodTo');
        const asOf = body.asOf ? requireIsoInstant(body.asOf, 'asOf') : null;
        const candidates = db.prepare('SELECT * FROM cases WHERE facility_id=? AND resource=? AND period_from=? AND period_to=? ORDER BY seq DESC,id')
          .all(body.facilityId, body.resource, body.periodFrom, body.periodTo);
        const item = candidates.map((candidate) => caseAt(db, candidate.id, asOf ?? getMeta(db, 'demoClock', nowIso())))
          .filter(Boolean).sort((a, b) => (b.snapshotRevision ?? b.seq) - (a.snapshotRevision ?? a.seq))[0];
        if (!item) {
          const invoices = db.prepare('SELECT invoices.id FROM invoices JOIN accounts ON accounts.id=invoices.account_id WHERE accounts.facility_id=? AND accounts.resource=? AND invoices.period_from=? AND invoices.period_to=?').all(body.facilityId, body.resource, body.periodFrom, body.periodTo);
          const readings = db.prepare('SELECT readings.id FROM readings JOIN meters ON meters.id=readings.meter_id WHERE meters.facility_id=? AND meters.resource=? AND readings.observed_at<=?').all(body.facilityId, body.resource, asOf ?? getMeta(db, 'demoClock', nowIso()));
          return jsonResponse(res, 200, { data: { state: 'insufficient', candidates: [], check: null, payer: null, nextAction: { key: 'create_case', label: 'Создать дело', costK: 0, sourceRefs: [] }, available: [...invoices.map((r) => ({ kind: 'invoice', id: r.id, version: 1, evidenceId: null })), ...readings.map((r) => ({ kind: 'reading', id: r.id, version: 1, evidenceId: null }))], sourceRefs: [] } });
        }
        return jsonResponse(res, 200, { data: { state: item.status, version: item.version, revision: item.snapshotRevision ?? item.seq, asOf, physicalQuantity: item.physicalQuantity ?? null, deltaK: item.delta_k, buckets: parseJson(item.buckets_json, []), candidates: parseJson(item.candidates_json, []), check: { label: 'Независимое повторное снятие показания', costK: 1200, sourceRefs: [] }, payer: item.payer, nextAction: { key: 'request_evidence', label: 'Запросить доказательство', costK: 1200, sourceRefs: [] }, available: [{ kind: 'case', id: item.id, version: item.version, evidenceId: null }], sourceRefs: [{ kind: 'case', id: item.id, version: item.version, evidenceId: null }] } });
      }

      if (parts[0] === 'work' && req.method === 'POST' && parts.length === 1) {
        const body = await readBody(req);
        return jsonResponse(res, 200, { data: await command(req, auth, 'work', body, ['facilityId', 'typeVersionId', 'equipmentId', 'caseId', 'teamId', 'assigneeId', 'scheduledAt', 'dueAt', 'minutes', 'skill', 'mandatoryReason', 'customValues'], 'work.create', { facilityId: body.facilityId, region: auth.user.region }, (ctx) => {
          const facility = requireFacilityScope(db, auth.user, body.facilityId);
          requireCapability(db, auth.user, 'work.create', { region: facility.region, facilityId: facility.id });
          for (const [key, table] of [['equipmentId', 'equipment'], ['caseId', 'cases']]) {
            if (body[key] && !db.prepare(`SELECT id FROM ${table} WHERE id=? AND facility_id=?`).get(body[key], facility.id)) throw notFoundError('unknown work parent');
          }
          validateWorkBooking(db, body);
          const zone = db.prepare('SELECT time_zone FROM facility_versions WHERE facility_id=? AND version=?')
            .get(facility.id, facility.current_version)?.time_zone;
          requireEffectiveType(db, body.typeVersionId, 'work', civilDate(body.scheduledAt, zone));
          const custom = validateCustomValues(db, body.typeVersionId, body.customValues || {});
          const id = randomId('work');
          db.prepare(`INSERT INTO work(id,version,facility_id,type_version_id,equipment_id,case_id,team_id,assignee_id,scheduled_at,due_at,minutes,skill,mandatory_reason,custom_values_json,state,created_at,seq)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(id, 1, body.facilityId, body.typeVersionId, body.equipmentId || null, body.caseId || null, body.teamId, body.assigneeId || null, body.scheduledAt, body.dueAt, body.minutes, body.skill, body.mandatoryReason || null, JSON.stringify(custom), 'planned', nowIso(), ctx.seq);
          ctx.emit({ type: 'work.transitioned', entityId: id, entityVersion: 1, actorId: auth.user.id, grant: 'work.create', scope: { facilityId: body.facilityId }, payload: { from: null, to: 'planned' } });
          return { entityId: id, version: 1, result: { workId: id, state: 'planned' } };
        }) });
      }

      if (parts[0] === 'work' && req.method === 'GET' && parts.length === 1) {
        const rows = db.prepare('SELECT * FROM work ORDER BY scheduled_at').all().filter((w) => { try { requireFacilityScope(db, auth.user, w.facility_id); return true; } catch { return false; } });
        return jsonResponse(res, 200, { data: cursorPage(rows, query, (w) => ({ id: w.id, version: w.version, facilityId: w.facility_id, typeVersionId: w.type_version_id, teamId: w.team_id, assigneeId: w.assignee_id, scheduledAt: w.scheduled_at, dueAt: w.due_at, minutes: w.minutes, skill: w.skill, mandatoryReason: w.mandatory_reason, state: w.state })) });
      }

      if (parts[0] === 'work' && parts[1] && req.method === 'GET' && parts.length === 2) {
        const w = db.prepare('SELECT * FROM work WHERE id=?').get(parts[1]);
        if (!w) throw notFoundError('unknown work');
        requireFacilityScope(db, auth.user, w.facility_id);
        const events = db.prepare('SELECT * FROM work_events WHERE work_id=? ORDER BY seq').all(w.id).map((e) => ({ ...e, evidenceIds: parseJson(e.evidence_json, []), details: parseJson(e.details_json, {}) }));
        const verification = db.prepare('SELECT * FROM verifications WHERE work_id=? ORDER BY seq DESC LIMIT 1').get(w.id);
        const record = measurementRecord(db, w.id);
        const measurement = measurementDetail(db, auth.user, w, events, verification, record);
        const hidden = !measurement && record?.protocol?.live;
        const journal = hidden ? events.map((event) => event.action === 'verify' ? { ...event, details_json: '{}', details: {} } : event) : events;
        return jsonResponse(res, 200, { data: { ...w, customValues: parseJson(w.custom_values_json, {}), journal,
          verification: hidden ? null : verification, measurement } });
      }

      if (parts[0] === 'work' && parts[2] === 'measurement' && parts.length === 3 && req.method === 'POST') {
        const body = await readBody(req);
        const w = measurementContext(db, parts[1]);
        const scope = { facilityId: w.facility_id, region: w.region, accountId: w.account_id, resource: w.resource };
        return jsonResponse(res, 200, { data: await command(req, auth, `work/${w.id}/measurement`, body,
          ['action', 'evidenceIds'], 'work.review', scope, (ctx) => changeMeasurement(db, auth.user, w.id, body, ctx),
          (user) => {
            const plan = measurementRecord(db, w.id)?.protocol;
            authorizeMeasurement(db, user, w, plan?.live ? plan : null, 'work.review', true);
          }) });
      }

      if (parts[0] === 'work' && parts[1] && parts[2] === 'action' && req.method === 'POST') {
        const body = await readBody(req);
        const w = db.prepare('SELECT * FROM work WHERE id=?').get(parts[1]);
        if (!w) throw notFoundError('unknown work');
        const cap = body.action === 'review' ? 'work.review' : body.action === 'verify' ? 'work.verify' : body.action === 'complete' ? 'work.complete' : body.action === 'schedule' ? 'work.schedule' : 'work.acknowledge';
        const facility = requireFacilityScope(db, auth.user, w.facility_id);
        const candidate = body.action === 'verify' && measurementRecord(db, w.id)?.protocol?.live;
        const workScope = candidate ? measurementContext(db, w.id) : null;
        const scope = { facilityId: w.facility_id, region: facility.region,
          ...(workScope ? { accountId: workScope.account_id, resource: workScope.resource } : {}) };
        return jsonResponse(res, 200, { data: await command(req, auth, `work/${w.id}/action`, body, ['action', 'reason', 'evidenceIds', 'scheduledAt', 'assigneeId', 'verificationInputs'], cap, scope, (ctx) => {
          const liveWork = db.prepare('SELECT * FROM work WHERE id=?').get(w.id);
          assertExpectedVersion(liveWork, body.expectedVersion);
          const record = measurementRecord(db, w.id);
          let state = liveWork.state;
          let verification = null;
          if (body.action === 'schedule') {
            if (!['planned','acknowledged','scheduled'].includes(liveWork.state)) throw conflictError('state','completed work cannot be rescheduled');
            if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='field_bookings'").get() &&
                db.prepare('SELECT 1 FROM field_bookings WHERE work_id=?').get(w.id)) throw conflictError('trip','release the trip reservation before rescheduling');
            if (record?.protocol?.live) throw conflictError('state', 'work with a frozen measurement protocol cannot be rescheduled');
            if (!body.scheduledAt) throw validationError('scheduledAt', 'required');
            validateWorkBooking(db, { ...w, scheduledAt: body.scheduledAt, assigneeId: body.assigneeId || w.assignee_id, teamId: w.team_id, minutes: w.minutes, dueAt: w.due_at }, w.id);
            if (w.mandatory_reason && body.scheduledAt > w.due_at) throw conflictError('scheduledAt', 'mandatory work cannot move past deadline');
            db.prepare('UPDATE work SET scheduled_at=?, assignee_id=? WHERE id=?').run(body.scheduledAt, body.assigneeId || w.assignee_id, w.id);
            state = 'planned';
          } else if (body.action === 'acknowledge') {
            if (w.assignee_id !== auth.user.id) throw forbiddenError('only the assignee can acknowledge this work');
            if (!['planned', 'acknowledged'].includes(w.state)) throw conflictError('state', 'work can no longer be acknowledged');
            state = 'acknowledged';
          } else if (body.action === 'complete') {
            if (w.assignee_id !== auth.user.id) throw forbiddenError('only the assignee can complete this work');
            if (!['planned', 'acknowledged'].includes(w.state)) throw conflictError('state', 'work can no longer be completed');
            if (!(body.evidenceIds || []).length || !(body.evidenceIds || []).every((id) => {
              const evidence = evidenceRow(db, id);
              return evidence.parent_kind === 'work' && evidence.parent_id === w.id && ['image/jpeg', 'image/png'].includes(evidence.mime);
            })) throw validationError('evidenceIds', 'completion requires a photo for this work');
            state = 'completed';
          } else if (body.action === 'review') {
            if (w.state !== 'completed') throw conflictError('state', 'completion required before review');
            const completion = db.prepare(`SELECT * FROM work_events WHERE work_id=? AND action='complete' ORDER BY at DESC LIMIT 1`).get(w.id);
            if (completion?.actor_id === auth.user.id) throw forbiddenError('independent reviewer required');
            state = w.case_id ? 'awaiting_verification' : 'reviewed';
          } else if (body.action === 'verify') {
            if (!['awaiting_verification', 'verification_insufficient'].includes(w.state)) throw conflictError('state', 'approved completed work is required');
            const liveProtocol = record?.protocol?.live;
            if (liveProtocol && (body.verificationInputs != null || body.evidenceIds != null &&
                (!Array.isArray(body.evidenceIds) || body.evidenceIds.length))) {
              throw validationError('verificationInputs', 'use only the frozen protocol and admitted evidence');
            }
            const { protocol, result } = liveProtocol
              ? { protocol: record.protocol, result: verifyMeasurement(db, record, measurementNow(ctx)) }
              : verificationForWork(db, liveWork);
            verification = result;
            const vid = randomId('ver');
            db.prepare('INSERT INTO verifications(id,work_id,frozen_json,state,effect_mean,lower,upper,materiality,mde_json,reason,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
              .run(vid, w.id, JSON.stringify(protocol), result.state, result.effectMeanPercent === null ? null : String(result.effectMeanPercent), result.lowerPercent === null ? null : String(result.lowerPercent), result.upperPercent === null ? null : String(result.upperPercent), String(protocol?.materialityPercent ?? 9), JSON.stringify(result.mde), result.missing?.join('; ') || null, nowIso(), ctx.seq);
            state = result.state === 'confirmed' ? 'verified' : 'verification_insufficient';
          } else throw validationError('action', 'unsupported');
          db.prepare('UPDATE work SET state=?, version=version+1 WHERE id=?').run(state, w.id);
          const eventId = randomId('we');
          db.prepare('INSERT INTO work_events(id,work_id,action,actor_id,at,reason,evidence_json,details_json,seq) VALUES(?,?,?,?,?,?,?,?,?)')
            .run(eventId, w.id, body.action, auth.user.id, nowIso(), body.reason || null, JSON.stringify(body.evidenceIds || []), JSON.stringify(verification ? { evidenceId: verification.evidenceId ?? null, ...(record?.protocol?.live ? { verification } : {}) } : {}), ctx.seq);
          ctx.emit({ type: 'work.transitioned', entityId: w.id, entityVersion: w.version + 1, actorId: auth.user.id, grant: cap, scope: { facilityId: w.facility_id }, payload: { action: body.action, from: w.state, to: state, reason: body.reason || null, evidenceIds: body.evidenceIds || [] } });
          return { entityId: w.id, version: w.version + 1, result: { state, verification } };
        }, body.action === 'verify' ? (user) => {
          const plan = measurementRecord(db, w.id)?.protocol;
          if (plan?.live) authorizeMeasurement(db, user, measurementContext(db, w.id), plan, 'work.verify', true);
        } : undefined) });
      }

      if (parts[0] === 'work-options' && req.method === 'GET') {
        requireCapability(db, auth.user, 'work.create', { region: auth.user.region });
        const types = db.prepare("SELECT id,key,label,definition_json FROM config_versions WHERE kind='work' AND state='published' ORDER BY CASE key WHEN 'repair' THEN 0 ELSE 1 END, key").all()
          .map((row) => ({ id: row.id, key: row.key, label: row.label, skills: parseJson(row.definition_json, {}).skills || [] }));
        const assignees = db.prepare(`SELECT DISTINCT u.id,u.login,u.name,u.role FROM users u JOIN grants g ON g.user_id=u.id
          WHERE u.region=? AND g.revoked_at IS NULL AND g.capability IN ('work.acknowledge','work.complete') ORDER BY CASE u.role WHEN 'operations' THEN 0 WHEN 'employee' THEN 1 ELSE 2 END, u.name`).all(auth.user.region);
        const teams = db.prepare(`SELECT DISTINCT w.team_id AS id FROM work w JOIN facilities f ON f.id=w.facility_id WHERE f.region=? ORDER BY w.team_id`).all(auth.user.region).map((row) => row.id);
        const now = new Date(getMeta(db, 'demoClock', nowIso()));
        const isoAfter = (hours) => new Date(now.getTime() + hours * 3600e3).toISOString();
        const repair = types.find((type) => type.key === 'repair') || types[0] || null;
        const defaults = {
          typeVersionId: repair?.id || null,
          assigneeId: assignees[0]?.id || null,
          teamId: teams[0] || null,
          scheduledAt: isoAfter(24),
          dueAt: isoAfter(48),
          minutes: 120,
          skill: repair?.skills?.[0] || 'general',
        };
        return jsonResponse(res, 200, { data: { types, assignees, teams, defaults, generatedAt: now.toISOString() } });
      }

      if (parts[0] === 'workload' && req.method === 'GET') {
        requireCapability(db, auth.user, 'workload.read', { region: auth.user.region });
        const rows = db.prepare(`SELECT w.team_id,w.skill,w.state,w.due_at,w.minutes FROM work w JOIN facilities f ON f.id=w.facility_id WHERE f.region=? AND w.state NOT IN ('verified','cancelled')`).all(auth.user.region);
        const teams = Object.create(null);
        for (const row of rows) {
          teams[row.team_id] ||= { teamId: row.team_id, plannedMinutes: 0, overdue: 0, skills: Object.create(null) };
          teams[row.team_id].plannedMinutes += row.minutes;
          if (row.due_at < getMeta(db, 'demoClock', nowIso())) teams[row.team_id].overdue += 1;
          teams[row.team_id].skills[row.skill] = (teams[row.team_id].skills[row.skill] || 0) + row.minutes;
        }
        return jsonResponse(res, 200, { data: { items: Object.values(teams), nextCursor: null, total: Object.keys(teams).length } });
      }

      if (parts[0] === 'triage' && req.method === 'GET') {
        const detailedCaps = ['triage.read', 'case.manage'];
        const queueCaps = [...detailedCaps, 'triage.queue.read'];
        if (!activeGrants(db, auth.user.id).some((grant) => queueCaps.includes(grant.capability))) {
          throw forbiddenError('missing grant: triage.read');
        }
        const visible = (facilityId, accountId, resource) => queueCaps.some((cap) =>
          hasCapability(db, auth.user.id, cap, { region: auth.user.region, facilityId, accountId, resource }));
        const rows = db.prepare('SELECT * FROM cases WHERE status NOT IN (?,?)').all('closed', 'abandoned').filter((c) =>
          visible(c.facility_id, c.account_id, c.resource) && db.prepare('SELECT region FROM facilities WHERE id=?').get(c.facility_id)?.region === auth.user.region);
        const work = db.prepare(`SELECT w.* FROM work w JOIN facilities f ON f.id=w.facility_id
          WHERE f.region=? AND w.state IN ('planned','scheduled','acknowledged','awaiting_verification') ORDER BY due_at,id`).all(auth.user.region).filter((w) => visible(w.facility_id));
        const items = rows.map((c) => {
          const scope = caseScope(db, c);
          const details = detailedCaps.some((cap) => hasCapability(db, auth.user.id, cap, scope));
          const rec = details ? caseRecommendation(db, c) : null;
          const booking = work.find((w) => w.case_id === c.id && !w.mandatory_reason);
          const score = rec?.eligibility === 'propose_physical' && booking?.minutes > 0 ? rec.netK * 60 / booking.minutes : null;
          return { caseId: c.id, facilityId: c.facility_id, deltaK: details ? c.delta_k : null,
            payer: details ? c.payer : null, status: c.status, canOpen: mayReadCase(db, auth.user, c),
            score, mandatory: false, nextCheckCostK: null };
        }).sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.caseId.localeCompare(b.caseId));
        const mandatory = work.filter((w) => w.mandatory_reason).map((w) =>
          ({ workId: w.id, caseId: w.case_id, facilityId: w.facility_id, dueAt: w.due_at, mandatory: true, reason: w.mandatory_reason }));
        return jsonResponse(res, 200, { data: { items, mandatory, nextCursor: null, total: items.length } });
      }

      if (parts[0] === 'network' && req.method === 'GET') {
        const region = query.region || auth.user.region;
        const resource = query.resource || 'electricity';
        if (!activeGrants(db, auth.user.id).some((grant) => grant.capability === 'network.read' &&
          scopeMatches({ ...grant.scope, facilityId: undefined, facilities: undefined }, { region, resource }))) {
          throw forbiddenError('missing grant: network.read');
        }
        return jsonResponse(res, 200, { data: readTx(db, () => networkRows(db, auth.user, query)) });
      }

      if (parts[0] === 'evidence-replays' && parts[1] && req.method === 'GET') {
        requireCapability(db, auth.user, 'replay.read', { region: auth.user.region });
        if (!['primary', 'reserve'].includes(parts[1])) throw notFoundError('unknown replay dataset');
        return jsonResponse(res, 200, { data: replayG3(productRoot, parts[1]) });
      }

      if (parts[0] === 'config' && req.method === 'GET') {
        const revision = queryRevision(db, query);
        const versions = configHistory(db, revision);
        const mayWrite = hasCapability(db, auth.user.id, 'config.write', { region: auth.user.region });
        const drafts = db.prepare('SELECT * FROM config_drafts WHERE actor_id=? ORDER BY created_at')
          .all(auth.user.id).filter(() => mayWrite).map((r) => ({ ...r, definition: parseJson(r.definition_json, {}) }));
        return jsonResponse(res, 200, { data: { versions, revision, selectionDate: getMeta(db, 'demoClock', nowIso()).slice(0, 10), drafts: query.revision === undefined && query.asOf === undefined ? drafts : [] } });
      }

      if (parts[0] === 'config' && req.method === 'POST' && parts.length === 1) {
        const body = await readBody(req);
        return jsonResponse(res, 200, { data: await command(req, auth, 'config', body, ['kind', 'key', 'label', 'effectiveFrom', 'effectiveTo', 'definition', 'reason'], 'config.write', { region: auth.user.region }, (ctx) => {
          requireIsoDate(body.effectiveFrom, 'effectiveFrom');
          if (body.effectiveTo != null && requireIsoDate(body.effectiveTo, 'effectiveTo') <= body.effectiveFrom) {
            throw validationError('effectiveTo', 'must follow start');
          }
          const version = db.prepare(`SELECT COALESCE(MAX(version),0)+1 AS version FROM (
            SELECT version FROM config_versions WHERE kind=? AND key=?
            UNION ALL SELECT version FROM config_drafts WHERE kind=? AND key=?
          )`).get(body.kind, body.key, body.kind, body.key).version;
          const id = randomId('cfgd');
          db.prepare('INSERT INTO config_drafts(id,kind,key,version,label,effective_from,effective_to,definition_json,reason,state,actor_id,preview_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, body.kind, body.key, version, body.label, body.effectiveFrom, body.effectiveTo || null, JSON.stringify(body.definition), body.reason, 'draft', auth.user.id, null, nowIso());
          ctx.emit({ type: 'entity.created', entityId: id, entityVersion: version, actorId: auth.user.id, grant: 'config.write', scope: { region: auth.user.region }, payload: { kind: body.kind, key: body.key } });
          return { entityId: id, version, result: { draftId: id, state: 'draft' } };
        }) });
      }

      if (parts[0] === 'config' && parts[1] && parts[2] === 'action' && req.method === 'POST') {
        const body = await readBody(req);
        const draft = db.prepare('SELECT * FROM config_drafts WHERE id=?').get(parts[1]);
        const published = draft ? null : db.prepare('SELECT * FROM config_versions WHERE id=?').get(parts[1]);
        const target = draft || published;
        if (!target) throw notFoundError('unknown config');
        return jsonResponse(res, 200, { data: await command(req, auth, `config/${target.id}/action`, body, ['action', 'previewHash', 'reason', 'predecessorId'], body.action === 'preview' ? 'config.write' : 'config.publish', { region: auth.user.region }, (ctx) => {
          const live = db.prepare(draft ? 'SELECT * FROM config_drafts WHERE id=?' : 'SELECT * FROM config_versions WHERE id=?').get(target.id);
          assertExpectedVersion(live, body.expectedVersion);
          if (body.action === 'preview') {
            if (!draft || live.state !== 'draft') throw conflictError('state', 'only pending drafts can be previewed');
            const hash = sha256(stableStringify({ kind: live.kind, key: live.key, version: live.version,
              label: live.label, effectiveFrom: live.effective_from, effectiveTo: live.effective_to, reason: live.reason,
              definition: parseJson(live.definition_json, {}) }));
            db.prepare('UPDATE config_drafts SET preview_hash=? WHERE id=?').run(hash, target.id);
            return { entityId: target.id, version: target.version, result: { previewHash: hash, state: 'previewed' } };
          }
          if (body.action === 'publish') {
            if (!draft || live.state !== 'draft') throw conflictError('state', 'already published');
            const hash = live.preview_hash;
            if (!hash || hash !== body.previewHash) throw conflictError('previewHash', 'stale or missing preview hash');
            const predecessorId = configPredecessor(db, live, body.predecessorId);
            const id = `cv-${draft.kind}-${draft.key}-${draft.version}-${sha256(draft.id).slice(0, 8)}`;
            db.prepare(`INSERT INTO config_versions(id,kind,key,version,label,effective_from,effective_to,definition_json,reason,state,actor_id,approver_id,preview_hash,created_at,published_at,retired_at,seq)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
              .run(id, draft.kind, draft.key, draft.version, draft.label, draft.effective_from, draft.effective_to, draft.definition_json, draft.reason, 'published', draft.actor_id, auth.user.id, hash, nowIso(), nowIso(), null, ctx.seq);
            db.prepare(`UPDATE config_drafts SET state='published' WHERE id=?`).run(draft.id);
            const eventId = ctx.emit({ type: 'config.published', entityId: id, entityVersion: draft.version, actorId: auth.user.id,
              grant: 'config.publish', scope: { region: auth.user.region }, payload: { draftId: draft.id, previewHash: hash,
                predecessorId, effectiveFrom: draft.effective_from, reason: draft.reason } });
            if (predecessorId) db.prepare(`INSERT INTO config_closures(predecessor_id,successor_id,effective_to,event_id,seq)
              VALUES(?,?,?,?,?)`).run(predecessorId, id, draft.effective_from, eventId, ctx.seq);
            return { entityId: id, version: draft.version, result: { configVersionId: id, predecessorId, state: 'published' } };
          }
          if (body.action === 'retire') {
            if (!published || live.state !== 'published') throw conflictError('state', 'only published version can retire');
            db.prepare(`UPDATE config_versions SET state='retired', retired_at=? WHERE id=?`).run(nowIso(), published.id);
            ctx.emit({ type: 'config.retired', entityId: published.id, entityVersion: published.version, actorId: auth.user.id, grant: 'config.publish', scope: { region: auth.user.region }, payload: { reason: body.reason || null } });
            return { entityId: published.id, version: published.version, result: { state: 'retired' } };
          }
          throw validationError('action', 'expected preview, publish or retire');
        }) });
      }

      if (parts[0] === 'equipment' && req.method === 'GET') {
        let rows = db.prepare('SELECT * FROM equipment ORDER BY id').all();
        if (query.facilityId) rows = rows.filter((r) => r.facility_id === query.facilityId);
        rows = rows.filter((r) => { try { requireFacilityScope(db, auth.user, r.facility_id); return true; } catch { return false; } });
        const fields = url.searchParams.getAll('field');
        for (const spec of fields) {
          const [fieldId, op, ...rest] = spec.split(':');
          const value = rest.join(':');
          if (op !== 'eq') throw validationError('field', 'only eq filters are supported');
          rows = rows.filter((row) => String(parseJson(row.custom_values_json, {})[fieldId]) === value);
        }
        return jsonResponse(res, 200, { data: cursorPage(rows, query, (r) => ({ id: r.id, facilityId: r.facility_id, typeVersionId: r.type_version_id, customValues: parseJson(r.custom_values_json, {}), version: r.version })) });
      }

      if (parts[0] === 'equipment' && req.method === 'POST') {
        const body = await readBody(req);
        return jsonResponse(res, 200, { data: await command(req, auth, 'equipment', body, ['facilityId', 'typeVersionId', 'customValues'], 'equipment.write', { facilityId: body.facilityId, region: auth.user.region }, (ctx) => {
          const facility = requireFacilityScope(db, auth.user, body.facilityId);
          requireCapability(db, auth.user, 'equipment.write', { region: facility.region, facilityId: facility.id });
          requireEffectiveType(db, body.typeVersionId, null, getMeta(db, 'demoClock', nowIso()).slice(0, 10));
          const custom = validateCustomValues(db, body.typeVersionId, body.customValues || {});
          const id = randomId('eq');
          db.prepare('INSERT INTO equipment(id,facility_id,type_version_id,custom_values_json,version,created_at,seq) VALUES(?,?,?,?,?,?,?)')
            .run(id, body.facilityId, body.typeVersionId, JSON.stringify(custom), 1, nowIso(), ctx.seq);
          ctx.emit({ type: 'entity.created', entityId: id, entityVersion: 1, actorId: auth.user.id, grant: 'equipment.write', scope: { facilityId: body.facilityId }, payload: { typeVersionId: body.typeVersionId } });
          return { entityId: id, version: 1, result: { equipmentId: id } };
        }) });
      }

      if (parts[0] === 'reports' && req.method === 'POST') {
        const body = await readBody(req);
        if (body.kind==='settlement_group') {
          const invoices=authorizePacket(db,auth.user,body.targetId,true);
          const scope={region:invoices[0].region,accountId:invoices[0].account_id,facilityId:invoices[0].facility_id,payer:'post',resource:invoices[0].resource};
          const receipt=await command(req,auth,'reports/settlement-group',body,['context','kind','format','targetId'],'finance.packet.export',scope,ctx=>{
            const built=buildReportArtifact(db,productRoot,auth.user,body);
            const id=randomId('rep'),revision=Number(getMeta(db,'commitSeq','0')),asOf=getMeta(db,'demoClock',nowIso());
            const manifest = { group: body.targetId, accountIds: invoices.map((invoice) => invoice.account_id), requiredGrants: [],
              totals: built.totals, riderComparison: built.riderComparison, readScopes: invoices.flatMap((invoice) =>
                ['post', 'landlord'].map((payer) => financeScope(invoice, payer))), rowIds: built.rows.map((row) => row.id) };
            db.prepare('INSERT INTO reports(id,kind,format,context_json,target_id,revision,as_of,manifest_json,artifact,sha256,actor_id,fixture_id,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,body.kind,body.format,JSON.stringify(body.context||{}),body.targetId,revision,asOf,JSON.stringify(manifest),built.artifact,built.sha256,auth.user.id,built.fixtureId,nowIso(),ctx.seq);
            ctx.emit({type:'report.created',entityId:id,entityVersion:1,actorId:auth.user.id,grant:'finance.packet.export',scope,payload:{group:body.targetId,rowCount:built.rows.length,sha256:built.sha256}});
            return {entityId:id,version:1,result:{reportId:id,snapshotId:id,sha256:built.sha256,bytes:built.artifact.length}};
          });
          return jsonResponse(res,200,{data:receipt});
        }
        return jsonResponse(res, 200, { data: await command(req, auth, 'reports', body, ['context', 'kind', 'format', 'targetId'], body.kind === 'evidence_replay' ? 'replay.export' : 'export', { region: auth.user.region }, (ctx) => {
          const built = buildReportArtifact(db, productRoot, auth.user, body);
          const id = randomId('rep');
          const revision = Number(getMeta(db, 'commitSeq', '0'));
          const asOf = getMeta(db, 'demoClock', nowIso());
          db.prepare('INSERT INTO reports(id,kind,format,context_json,target_id,revision,as_of,manifest_json,artifact,sha256,actor_id,fixture_id,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, body.kind, body.format, JSON.stringify(body.context || {}), body.targetId || null, revision, asOf, JSON.stringify({ requiredGrants: reportGrantNames(body.kind), region: auth.user.region, sourceDigest: built.sourceDigest, totals: built.totals, readScopes: built.readScopes, rowIds: built.rows.map((r) => r.id || r.entryId || r.facilityId || `${r.packetId}:${r.rowIndex}`) }), built.artifact, built.sha256, auth.user.id, built.fixtureId, nowIso(), ctx.seq);
          ctx.emit({ type: 'report.created', entityId: id, entityVersion: 1, actorId: auth.user.id, grant: 'export', scope: { region: auth.user.region }, payload: { kind: body.kind, format: body.format, sha256: built.sha256, revision } });
          return { entityId: id, version: 1, result: { reportId: id, snapshotId: id, sha256: built.sha256, bytes: built.artifact.length } };
        }) });
      }

      if (parts[0] === 'reports' && parts[1] && req.method === 'GET') {
        const { report, manifest } = readTx(db, () => {
          const report = db.prepare('SELECT * FROM reports WHERE id=?').get(parts[1]);
          if (!report) throw notFoundError('unknown report');
          const manifest = authorizeReportSnapshot(db, auth.user, report);
          return { report, manifest };
        });
        if (query.download === '1' || parts[2] === 'download') {
          commandTx(db, { operationId: null, fingerprint: null, actorId: auth.user.id }, (ctx) => {
            ctx.emit({ type: 'report.downloaded', entityId: report.id, entityVersion: 1, actorId: auth.user.id, grant: 'export', scope: { region: auth.user.region }, payload: { sha256: report.sha256, format: report.format } });
            return { entityId: report.id, version: 1, result: null };
          });
          const mime = report.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
          res.writeHead(200, { 'content-type': mime, 'content-length': report.artifact.length, 'content-disposition': `attachment; filename="${report.id}.${report.format}"`, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
          return res.end(report.artifact);
        }
        return jsonResponse(res, 200, { data: { id: report.id, kind: report.kind, format: report.format, revision: report.revision, asOf: report.as_of, manifest, sha256: report.sha256, fixtureId: report.fixture_id, bytes: report.artifact.length, provenance: { actorId: report.actor_id, createdAt: report.created_at } } });
      }

      if (parts[0] === 'demo' && parts[1] === 'clock' && req.method === 'POST') {
        if (getMeta(db,'runtimeMode') === 'operational') throw notFoundError('demo clock unavailable');
        const body = await readBody(req);
        return jsonResponse(res, 200, { data: await command(req, auth, 'demo/clock', body, ['now'], 'demo.clock', { region: auth.user.region }, (ctx) => {
          const version = Number(getMeta(db, 'demoClockVersion', '0'));
          if (body.expectedVersion !== version) throw conflictError('expectedVersion', 'stale demo clock version');
          const now = requireIsoInstant(body.now, 'now');
          setMeta(db, 'demoClock', now);
          setMeta(db, 'demoClockVersion', String(version + 1));
          return { entityId: 'demo-clock', version: body.expectedVersion + 1, result: { now, remindersRefreshed: true } };
        }) });
      }

      if (parts[0] === 'audit' && req.method === 'GET') {
        const rows = readTx(db, () => {
          requireCapability(db, auth.user, 'audit.read', { region: auth.user.region });
          const canManageGrant = grantManagement(db, auth.user);
          return db.prepare(`SELECT * FROM events WHERE (? IS NULL OR entity_id=?)
            ORDER BY seq DESC,ordinal DESC LIMIT 200`).all(query.entityId ?? null, query.entityId ?? null)
            .map((row) => auditEvent(db, auth.user, row, canManageGrant)).filter(Boolean);
        });
        return jsonResponse(res, 200, { data: cursorPage(rows.reverse(), query) });
      }

      if (parts[0] === 'grants' && parts.length === 1 && req.method === 'GET') {
        const region = auth.user.region;
        if (query.region !== undefined && query.region !== region) throw forbiddenError('grant directory is outside permitted region');
        const data = readTx(db, () => {
          const canManage = grantManagement(db, auth.user);
          if (!canManage) throw forbiddenError('missing grant: grant.manage');
          const filters = Object.fromEntries(['actor', 'capability', 'accountId', 'payer'].map((key) =>
            [key, query[key] === undefined ? null : requireNonEmptyString(query[key], key, 100)]));
          return lifecyclePage(currentRevocableGrants(db, region, canManage, filters), query, auth.user,
            { region, ...filters }, getMeta(db, 'commitSeq', '0'));
        });
        return jsonResponse(res, 200, { data });
      }

      if (parts[0] === 'grants' && req.method === 'POST' && parts.length === 1) {
        const body = await readBody(req);
        return jsonResponse(res, 200, { data: await command(req, auth, 'grants', body, ['userId', 'capability', 'scope', 'validTo', 'reason'], 'grant.manage', { region: auth.user.region }, (ctx) => {
          if (/^(finance\.|replay\.|export$)/.test(body.capability) && body.userId === auth.user.id) throw forbiddenError('security cannot assign privileged rights to itself');
          const recipient = db.prepare('SELECT region FROM users WHERE id=?').get(body.userId);
          if (body.capability !== 'visitors.write' || recipient?.region !== auth.user.region ||
              stableStringify(body.scope) !== stableStringify({ region: auth.user.region })) throw forbiddenError('delegated template does not include this scope or capability');
          requireNonEmptyString(body.reason, 'reason');
          const now = nowIso();
          const validTo = body.validTo == null || body.validTo === '' ? null : requireIsoInstant(body.validTo, 'validTo');
          if (validTo && validTo <= now) throw validationError('validTo', 'grant expiry must be in the future');
          const id = randomId('gr');
          db.prepare('INSERT INTO grants(id,user_id,capability,scope_json,valid_from,valid_to,revoked_at,revoked_reason,created_by,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, body.userId, body.capability, JSON.stringify(body.scope || {}), now, validTo, null, null, auth.user.id, now, ctx.seq);
          ctx.emit({ type: 'grant.changed', entityId: id, entityVersion: 1, actorId: auth.user.id, grant: 'grant.manage', scope: body.scope || {}, payload: { action: 'create', userId: body.userId, capability: body.capability, reason: body.reason } });
          return { entityId: id, version: 1, result: { grantId: id } };
        }) });
      }

      if (parts[0] === 'grants' && parts[1] && parts[2] === 'revoke' && parts.length === 3 && req.method === 'POST') {
        const body = await readBody(req);
        const grantId = parts[1];
        const lookup = db.prepare('SELECT g.*,u.region FROM grants g JOIN users u ON u.id=g.user_id WHERE g.id=?');
        const authorize = (user) => {
          const canManage = grantManagement(db, user);
          if (!canManage) throw forbiddenError('missing grant: grant.manage');
          const grant = lookup.get(grantId);
          if (!grant) throw notFoundError('unknown grant');
          if (!canManage(parseJson(grant.scope_json), grant.region)) throw forbiddenError('grant is outside delegated scope');
        };
        return jsonResponse(res, 200, { data: await command(req, auth, `grants/${grantId}/revoke`, body, ['reason'], authorize, null, (ctx) => {
          const grant = lookup.get(grantId);
          if (!isCurrentGrant(grant) || ![0, 1].includes(body.expectedVersion)) throw conflictError('expectedVersion', 'active grant version required');
          requireNonEmptyString(body.reason, 'reason');
          db.prepare('UPDATE grants SET revoked_at=?, revoked_reason=? WHERE id=?').run(nowIso(), body.reason, grantId);
          ctx.emit({ type: 'grant.changed', entityId: grantId, entityVersion: 2, actorId: auth.user.id, grant: 'grant.manage', scope: parseJson(grant.scope_json), payload: { action: 'revoke', userId: grant.user_id, capability: grant.capability, reason: body.reason } });
          return { entityId: grantId, version: 2, result: { revoked: true } };
        }) });
      }

      throw notFoundError('unknown route');
    } catch (err) {
      if ([401, 403, 404].includes(err.status)) {
        appendDenial(db, { actorId: auth?.user?.id || null, route: `${req.method} ${url.pathname}`, reason: err.code || 'denied', capability: err.details?.capability || null });
      }
      return apiError(res, err);
    }
  }

  return handle;
}
