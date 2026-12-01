import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { migrateBalance } from './balance/router.js';
import { createApiHandler } from './api.js';
import { productRootFrom, syncAssets, syncDataFixtures } from './assets.js';
import { getMeta, setMeta, openDatabase } from './db.js';
import { extendDemo, seedIfNeeded } from './seed.js';

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.ttf', 'font/ttf'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

function securityHeaders(extra = {}) {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'",
    ...extra,
  };
}

function staticFile(root, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const normalized = path.normalize(rel).replace(/^([/\\])+/, '');
  const file = path.resolve(root, normalized);
  if (!file.startsWith(path.resolve(root) + path.sep)) return null;
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  return file;
}

export function createApp({ dbFile = null, productRoot = productRootFrom(import.meta.url), seedScale, mode = process.env.BALANCE_MODE || (seedScale === undefined || process.env.NODE_ENV === 'production' ? 'operational' : 'demo') } = {}) {
  syncAssets(productRoot);
  if (mode === 'demo') syncDataFixtures(productRoot);
  const file = dbFile || process.env.BALANCE_DB || path.join(productRoot, 'var', 'balance.sqlite');
  if (!['operational','demo'].includes(mode)) throw Error('BALANCE_MODE must be demo or operational');
  const db = openDatabase(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const stored = getMeta(db, 'runtimeMode') || (getMeta(db, 'seedVersion') ? 'demo' : mode);
    if (mode !== stored) throw Error('database mode mismatch: ' + stored);
    setMeta(db,'runtimeMode',mode);
    db.exec('COMMIT');
    migrateBalance(db);
    if (mode === 'demo') {
      seedIfNeeded(db, productRoot, { scale:seedScale ?? 38000 });
      extendDemo(db);
    }
  } catch (error) { db.close(); throw error; }
  const logRequests = mode === 'operational' || process.env.BALANCE_LOG_REQUESTS === '1';
  const api = createApiHandler({ db, productRoot });
  const readiness = db.prepare("SELECT 1 FROM balance_schema_versions WHERE name='assistant' AND version>=1");
  const publicRoot = path.join(productRoot, 'public');

  const server = http.createServer(async (req, res) => {
    const supplied = req.headers['x-request-id'];
    const requestId = typeof supplied === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(supplied) ? supplied : randomUUID();
    const started = performance.now();
    res.setHeader('x-request-id',requestId);
    if (logRequests) res.once('finish',()=>console.info(JSON.stringify({event:'http.request',at:new Date().toISOString(),requestId,
      method:req.method,service:req.url.startsWith('/api/')?'api':req.url.startsWith('/health/')?'health':'static',
      status:res.statusCode,durationMs:Math.round(performance.now()-started)})));
    try {
      if (req.method === 'GET' && ['/health/live','/health/ready'].includes(req.url)) {
        let status='live';
        if (req.url === '/health/ready') {
          try { status=readiness.get() ? 'ready' : 'unavailable'; }
          catch { status='unavailable'; }
        }
        res.writeHead(status==='unavailable'?503:200,securityHeaders({'content-type':'application/json','cache-control':'no-store'}));
        return res.end(JSON.stringify({status}));
      }
      if (req.url.startsWith('/api/')) return await api(req, res);
      const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname === '/re' || url.pathname === '/re/' ? '/re/index.html' : url.pathname;
      const filePath = staticFile(publicRoot, pathname) || staticFile(publicRoot, '/index.html');
      if (!filePath) {
        res.writeHead(404, securityHeaders({ 'content-type': 'text/plain; charset=utf-8' }));
        return res.end('not found');
      }
      const ext = path.extname(filePath).toLowerCase();
      const bytes = fs.readFileSync(filePath);
      res.writeHead(200, securityHeaders({
        'content-type': MIME.get(ext) || 'application/octet-stream',
        'content-length': bytes.length,
        'cache-control': ext === '.ttf' || ext === '.jpg' ? 'public, max-age=3600' : 'no-store',
      }));
      return res.end(bytes);
    } catch (err) {
      res.writeHead(500, securityHeaders({ 'content-type': 'text/plain; charset=utf-8' }));
      return res.end('internal error');
    }
  });
  return { server, db, dbFile: file, productRoot };
}

export async function startServer(options = {}) {
  const app = createApp(options);
  const host = process.env.BALANCE_HOST || options.host || '127.0.0.1';
  const port = Number(process.env.BALANCE_PORT ?? options.port ?? 7302);
  try {
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(port, host, () => {
        app.server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    app.db.close();
    throw error;
  }
  const address = app.server.address();
  console.log(`Баланс listening on http://${host}:${address.port}`);
  return { ...app, host, port: address.port };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  startServer().then(({server, db}) => {
    const stop = () => server.close(() => db.close());
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
