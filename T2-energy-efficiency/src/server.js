import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createApiHandler } from './api.js';
import { productRootFrom, syncAssets, syncDataFixtures } from './assets.js';
import { openDatabase } from './db.js';
import { seedIfNeeded } from './seed.js';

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

export function createApp({ dbFile = null, productRoot = productRootFrom(import.meta.url), seedScale = 38000 } = {}) {
  syncAssets(productRoot);
  syncDataFixtures(productRoot);
  const file = dbFile || process.env.BALANCE_DB || path.join(productRoot, 'var', 'balance.sqlite');
  const db = openDatabase(file);
  seedIfNeeded(db, productRoot, { scale: seedScale });
  const api = createApiHandler({ db, productRoot });
  const publicRoot = path.join(productRoot, 'public');

  const server = http.createServer(async (req, res) => {
    try {
      if (req.url.startsWith('/api/')) return await api(req, res);
      const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      const filePath = staticFile(publicRoot, url.pathname) || staticFile(publicRoot, '/index.html');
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
  const port = Number(process.env.BALANCE_PORT || options.port || 7302);
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, host, resolve);
  });
  const address = app.server.address();
  console.log(`Баланс listening on http://${host}:${address.port}`);
  return { ...app, host, port: address.port };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  startServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
