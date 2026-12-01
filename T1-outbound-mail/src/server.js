import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDatabase, one, run, immediateTransaction } from './db.js';
import { ensureRuntimeFiles, loadSeedFile, seedPathFor, seedScenario, currentStream } from './seed.js';
import { executeCommand, getShift, getItem, getBin, getDocument, getPickup, search, claimPrint, resetCommand } from './commands.js';
import { DomainError, fail } from './facts.js';
import { exportAudit } from './audit.js';
import { renderPassportHtml } from './documents.js';
import { parseJson } from './canonical.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.ttf', 'font/ttf'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
]);

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key) out[key] = decodeURIComponent(rest.join('='));
  }
  return out;
}

const JSON_BODY_LIMIT = 2_000_000;

function readBody(req, { limit = JSON_BODY_LIMIT } = {}) {
  return new Promise((resolve, reject) => {
    let data = '';
    let bytes = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) {
        tooLarge = true;
        return;
      }
      if (!tooLarge) data += chunk;
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new DomainError(413, 'REQUEST_TOO_LARGE', `Тело запроса превышает ${limit} байт`, { limitBytes: limit }));
        return;
      }
      if (!data) return resolve({});
      try {
        const value = JSON.parse(data);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an object');
        resolve(value);
      } catch { reject(new DomainError(400, 'MALFORMED', 'Ожидается JSON-объект')); }
    });
    req.on('error', reject);
  });
}

function requireJsonMedia(req) {
  const type = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') {
    throw new DomainError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Для изменения данных требуется Content-Type: application/json', { supported: ['application/json'] });
  }
}

function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(text);
}

function sendJson(res, status, body) {
  send(res, status, body, { 'content-type': 'application/json; charset=utf-8' });
}

function errorJson(res, status, code, message, details = {}) {
  sendJson(res, status, { ok: false, error: { code, message, details } });
}

function actorSession(db, req) {
  const sid = cookies(req).sid;
  if (!sid) return null;
  const session = one(db, 'SELECT * FROM session WHERE sessionId=? AND revoked=0', sid);
  if (!session || session.expiresAt <= Date.now()) return null;
  const actor = one(db, 'SELECT * FROM actor WHERE actorId=?', session.actorId);
  return actor ? { actor, session } : null;
}

function requireAuth(db, req, res) {
  const auth = actorSession(db, req);
  if (!auth) {
    errorJson(res, 401, 'NO_SESSION', 'Нужна демонстрационная сессия');
    return null;
  }
  return auth;
}

function csrfValid(req, auth) {
  const origin = req.headers.origin;
  if (origin) {
    try {
      const host = new URL(origin).host;
      if (host !== req.headers.host) return false;
    } catch { return false; }
  }
  return req.headers['x-csrf-token'] === auth.session.csrfToken;
}

function requireWriteAuth(db, req, res) {
  const auth = requireAuth(db, req, res);
  if (!auth) return null;
  if (!csrfValid(req, auth)) {
    errorJson(res, 403, 'CSRF', 'Неверный или отсутствующий CSRF-токен/источник');
    return null;
  }
  return auth;
}

function sessionPayload(actor, session) {
  return { actorId: actor.actorId, username: actor.username, displayName: actor.displayName, role: actor.role, office: actor.office, csrfToken: session.csrfToken };
}

function passportFromEvent(db, receiptId) {
  for (const row of [...allHandoffRows(db)]) {
    const payload = parseJson(row.payloadJson, {});
    const passport = payload.result?.passport;
    if (passport?.handoff?.receiptId === receiptId) return passport;
  }
  return null;
}

function allHandoffRows(db) {
  return db.prepare(`SELECT * FROM event WHERE type='HANDOFF_RECORDED' ORDER BY streamId ASC,seq ASC`).all();
}

function previewHtml(documentRow) {
  const source = Buffer.from(documentRow.renderBytes).toString('utf8');
  const watermark = '<div class="watermark">Предпросмотр · не для отгрузки</div>';
  return source.replace(/(<section class="sheet[^>]*>)/g, `$1${watermark}`);
}

function serveStatic(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const bytes = fs.readFileSync(filePath);
  res.writeHead(200, { 'content-type': MIME.get(ext) ?? 'application/octet-stream', 'cache-control': ext === '.ttf' ? 'public, max-age=86400' : 'no-store' });
  res.end(bytes);
}

export async function createApp({ root = ROOT, datasetKey = process.env.SMENA_SEED ?? 'surrogate', dbPath = process.env.SMENA_DB ?? path.join(root, 'var', 'smena-' + datasetKey + '.sqlite') } = {}) {
  ensureRuntimeFiles(root);
  if (!['organizer','surrogate','sample'].includes(datasetKey)) throw Error('Unknown SMENA_SEED dataset');
  const surrogatePath = seedPathFor(root, 'surrogate');
  if (!fs.existsSync(surrogatePath) && datasetKey !== 'organizer') fs.copyFileSync(path.join(root, 'data', 'sample-surrogate.json'), surrogatePath);
  const seedPath = seedPathFor(root, datasetKey);
  const seedBundle = { ...loadSeedFile(seedPath), datasetKey };
  const db = openDatabase(dbPath);
  const existing = currentStream(db);
  if (existing && (existing.datasetKey !== datasetKey || existing.seedDigest !== seedBundle.digest)) { db.close(); throw Error('Configured data source differs from the persisted shift. Select its original database or start a separate one.'); }
  try {
    immediateTransaction(db, () => {
      const active = currentStream(db);
      if (!active) seedScenario(db, { seed: seedBundle.seed, digest: seedBundle.digest, datasetKey, scenarioId: 'baseline', streamSequence: 1 });
      else if (!one(db, "SELECT 1 FROM batch b JOIN event e ON e.batchId=b.batchId WHERE b.streamId=? AND e.seq=1 AND e.type='SEED_LOADED'", active.streamId)) {
        throw new Error('Persisted stream has no seed genesis. Use a fresh database or restore the original.');
      }
    });
  } catch (error) { db.close(); throw error; }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'POST' && url.pathname === '/login') {
        requireJsonMedia(req);
        const body = await readBody(req);
        const actor = one(db, 'SELECT * FROM actor WHERE username=?', body.username ?? '');
        const digest = crypto.createHash('sha256').update(`smena-demo:${body.password ?? ''}`, 'utf8').digest('hex');
        if (!actor || actor.passwordHash !== digest) return errorJson(res, 401, 'BAD_CREDENTIALS', 'Неверный демонстрационный логин или пароль');
        const sessionId = crypto.randomBytes(24).toString('hex');
        const csrfToken = crypto.randomBytes(24).toString('hex');
        const expiresAt = Date.now() + 8 * 3600 * 1000;
        run(db, 'INSERT INTO session(sessionId,actorId,csrfToken,expiresAt,revoked,createdAt) VALUES(?,?,?,?,0,?)', sessionId, actor.actorId, csrfToken, expiresAt, Date.now());
        return send(res, 200, { ok: true, data: sessionPayload(actor, { csrfToken }) }, {
          'set-cookie': `sid=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`,
        });
      }
      if (req.method === 'GET' && url.pathname === '/session') {
        const auth = requireAuth(db, req, res);
        if (!auth) return;
        return sendJson(res, 200, { ok: true, data: sessionPayload(auth.actor, auth.session) });
      }
      if (req.method === 'POST' && url.pathname === '/logout') {
        if (req.headers['content-type']) requireJsonMedia(req);
        const auth = requireWriteAuth(db, req, res);
        if (!auth) return;
        run(db, 'UPDATE session SET revoked=1 WHERE sessionId=?', auth.session.sessionId);
        return sendJson(res, 200, { ok: true, data: { loggedOut: true } });
      }
      if (req.method === 'POST' && url.pathname === '/cmd') {
        const auth = requireWriteAuth(db, req, res);
        if (!auth) return;
        requireJsonMedia(req);
        const body = await readBody(req);
        const result = body.type === 'reset' ? resetCommand(db, auth.actor, body, seedBundle) : executeCommand(db, auth.actor, body);
        return sendJson(res, result.status, result.body);
      }
      const claimMatch = url.pathname.match(/^\/print\/([^/]+)\/claim$/);
      if (req.method === 'POST' && claimMatch) {
        const auth = requireWriteAuth(db, req, res);
        if (!auth) return;
        requireJsonMedia(req);
        const body = await readBody(req);
        try {
          const html = claimPrint(db, { attemptId: claimMatch[1], actor: auth.actor, commandId: body.commandId });
          return send(res, 200, html);
        } catch (error) {
          if (error instanceof DomainError) return errorJson(res, error.status, error.code, error.message, error.details);
          throw error;
        }
      }
      if (req.method === 'GET' && url.pathname === '/shift') {
        const auth = requireAuth(db, req, res); if (!auth) return;
        return sendJson(res, 200, { ok: true, data: { ...getShift(db, auth.actor), demoOrder: seedBundle.seed.demo.map(x => x.barcode) } });
      }
      if (req.method === 'GET' && url.pathname === '/pickup') {
        const auth = requireAuth(db, req, res); if (!auth) return;
        return sendJson(res, 200, { ok: true, data: getPickup(db, url.searchParams.get('approvalId')) });
      }
      const itemMatch = url.pathname.match(/^\/item\/([^/]+)$/);
      if (req.method === 'GET' && itemMatch) {
        const auth = requireAuth(db, req, res); if (!auth) return;
        const data = getItem(db, decodeURIComponent(itemMatch[1]));
        if (!data) return errorJson(res, 404, 'ITEM_NOT_FOUND', 'Отправление не найдено');
        const source=seedBundle.seed.demo.find(x=>x.barcode===data.item.identifier);
        const demoRegistration=auth.actor.role==='S' && source?.fixtureIndex && source.scenario!=='unmatched'
          ? {value:source.fixtureIndex,recordId:'training-registration-'+source.barcode,label:'Учебная регистрационная карточка назначения'} : null;
        return sendJson(res,200,{ok:true,data:{...data,demoRegistration}});
      }
      const binMatch = url.pathname.match(/^\/bin\/([^/]+)$/);
      if (req.method === 'GET' && binMatch) {
        const auth = requireAuth(db, req, res); if (!auth) return;
        const data = getBin(db, decodeURIComponent(binMatch[1]));
        if (!data) return errorJson(res, 404, 'BIN_NOT_FOUND', 'Ёмкость не найдена');
        return sendJson(res, 200, { ok: true, data });
      }
      const docMatch = url.pathname.match(/^\/doc\/([^/]+)$/);
      if (req.method === 'GET' && docMatch && !url.pathname.endsWith('/view')) {
        const auth = requireAuth(db, req, res); if (!auth) return;
        const data = getDocument(db, decodeURIComponent(docMatch[1]));
        if (!data) return errorJson(res, 404, 'DOCUMENT_NOT_FOUND', 'Документ не найден');
        return sendJson(res, 200, { ok: true, data });
      }
      const docViewMatch = url.pathname.match(/^\/doc\/([^/]+)\/view$/);
      if (req.method === 'GET' && docViewMatch) {
        const auth = requireAuth(db, req, res); if (!auth) return;
        const documentRow = one(db, 'SELECT * FROM document WHERE docId=?', decodeURIComponent(docViewMatch[1]));
        if (!documentRow) return errorJson(res, 404, 'DOCUMENT_NOT_FOUND', 'Документ не найден');
        return send(res, 200, previewHtml(documentRow));
      }
      if (req.method === 'GET' && url.pathname === '/search') {
        const auth = requireAuth(db, req, res); if (!auth) return;
        const data = search(db, Object.fromEntries(url.searchParams.entries()), auth.actor.office);
        return sendJson(res, 200, { ok: true, data });
      }
      const passportMatch = url.pathname.match(/^\/passport\/([^/]+)$/);
      if (req.method === 'GET' && passportMatch) {
        const auth = requireAuth(db, req, res); if (!auth) return;
        const passport = passportFromEvent(db, decodeURIComponent(passportMatch[1]));
        if (!passport) return errorJson(res, 404, 'RECEIPT_NOT_FOUND', 'Квитанция не найдена');
        const digest = passport.certificateDigest;
        return sendJson(res, 200, { ok: true, data: { body: passport, digest, qrText: `SMENA1:${passport.batchId}:${passport.batchRevision}:${digest}` } });
      }
      const passportViewMatch = url.pathname.match(/^\/passport\/([^/]+)\/view$/);
      if (req.method === 'GET' && passportViewMatch) {
        const auth = requireAuth(db, req, res); if (!auth) return;
        const passport = passportFromEvent(db, decodeURIComponent(passportViewMatch[1]));
        if (!passport) return errorJson(res, 404, 'RECEIPT_NOT_FOUND', 'Квитанция не найдена');
        const qr = `SMENA1:${passport.batchId}:${passport.batchRevision}:${passport.certificateDigest}`;
        return send(res, 200, renderPassportHtml(passport, qr));
      }
      if (req.method === 'GET' && url.pathname === '/audit') {
        const auth = requireAuth(db, req, res); if (!auth) return;
        const batchId = url.searchParams.get('batchId');
        const historical = batchId && one(db, 'SELECT streamId FROM batch WHERE batchId=? AND office=?', batchId, auth.actor.office);
        if (batchId && !historical) return errorJson(res, 404, 'BATCH_NOT_FOUND', 'Смена не найдена');
        const audit = exportAudit(db, historical?.streamId ?? currentStream(db).streamId);
        return sendJson(res, 200, audit);
      }
      if (req.method === 'GET') {
        let pathname = decodeURIComponent(url.pathname);
        if (pathname === '/') pathname = '/index.html';
        const publicRoot = path.join(root, 'public');
        const filePath = path.normalize(path.join(publicRoot, pathname));
        if (filePath !== publicRoot && !filePath.startsWith(publicRoot + path.sep)) return errorJson(res, 403, 'FORBIDDEN', 'Недопустимый путь');
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) return serveStatic(res, filePath);
      }
      errorJson(res, 404, 'NOT_FOUND', 'Маршрут не найден');
    } catch (error) {
      if (error instanceof DomainError) return errorJson(res, error.status, error.code, error.message, error.details);
      console.error(error);
      errorJson(res, 500, 'INTERNAL', 'Внутренняя ошибка сервера');
    }
  }

  const server = http.createServer(handle);
  return { server, db, seedBundle, root };
}

export async function start() {
  const app = await createApp();
  const port = Number(process.env.PORT ?? 7301);
  const host = process.env.HOST ?? '127.0.0.1';
  await new Promise((resolve) => app.server.listen(port, host, resolve));
  const address = app.server.address();
  console.log(`Смена слушает http://${address.address}:${address.port} · набор: ${app.seedBundle.datasetKey} · digest ${app.seedBundle.digest}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  start().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
