// Independent black-box harness for the T2 product.
//
// Two entry paths are supported on purpose:
//   * native  - createApp() from the product source boots;
//   * shim    - the product cannot boot at all (see REPORT.md §B1). In that case
//               an isolated copy of src/ is built under the OS temp directory, a
//               single documented one-line repair is applied *to the copy only*,
//               and the server is started from there. The product tree is never
//               modified. Every test that consumes this harness reports which
//               path was used, and 00-boot asserts the native path separately.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PRODUCT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
export const PASSWORD = 'balans-demo-7302';

const SHIM_BEFORE = '  return { directory: dest, copied };';
const SHIM_AFTER = '  return { directory: destDir, copied };';

let bootCache = null;

// Copies only what the server needs to boot: source, static shell and the
// reference fixtures that assets.js/g3.js read through ../reference.
function buildShimTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't2-shim-'));
  const productDir = path.join(root, 'product');
  fs.mkdirSync(productDir, { recursive: true });
  fs.cpSync(path.join(PRODUCT_ROOT, 'src'), path.join(productDir, 'src'), { recursive: true });
  fs.cpSync(path.join(PRODUCT_ROOT, 'public'), path.join(productDir, 'public'), { recursive: true });
  if (fs.existsSync(path.join(PRODUCT_ROOT, 'data'))) {
    fs.cpSync(path.join(PRODUCT_ROOT, 'data'), path.join(productDir, 'data'), { recursive: true });
  }
  const assetsSource = path.join(PRODUCT_ROOT, 'src', 'assets.js');
  const patched = fs.readFileSync(assetsSource, 'utf8');
  if (!patched.includes(SHIM_BEFORE)) {
    throw new Error('shim anchor missing in src/assets.js: the startup defect was repaired or the file changed; re-read REPORT.md');
  }
  fs.writeFileSync(path.join(productDir, 'src', 'assets.js'), patched.replace(SHIM_BEFORE, SHIM_AFTER));

  const reference = path.join(root, 'reference');
  fs.mkdirSync(path.join(reference, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(reference, 'tracks', 'T2', 'experiments', 'G3', 'reserve'), { recursive: true });
  const copies = [
    ['assets/branch.jpg', 'assets/branch.jpg'],
    ['assets/GolosText.ttf', 'assets/GolosText.ttf'],
    ['assets/Golos-OFL.txt', 'assets/Golos-OFL.txt'],
    ['synthetic-bills.json', 'synthetic-bills.json'],
    ['tracks/T2/experiments/G3/cases.json', 'tracks/T2/experiments/G3/cases.json'],
    ['tracks/T2/experiments/G3/reserve/cases.json', 'tracks/T2/experiments/G3/reserve/cases.json'],
  ];
  for (const [from, to] of copies) {
    const source = path.join(PRODUCT_ROOT, '..', 'reference', from);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(reference, to));
  }
  return { root, productDir };
}

export async function boot() {
  if (bootCache) return bootCache;
  try {
    const mod = await import(new URL('../../src/server.js', import.meta.url).href);
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 't2-boot-'));
    let app;
    try {
      app = mod.createApp({ dbFile: path.join(probeDir, 'probe.sqlite'), seedScale: 0 });
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }
    await closeApp(app);
    bootCache = {
      mode: 'native',
      factory: async (options) => mod.createApp(options),
      detail: 'createApp() started from the product tree',
    };
  } catch (error) {
    const shim = buildShimTree();
    const mod = await import(new URL(`file://${path.join(shim.productDir, 'src', 'server.js')}`).href);
    bootCache = {
      mode: 'shim',
      factory: async (options) => mod.createApp(options),
      detail: `${error.name}: ${error.message}`,
      shimRoot: shim.root,
      productDir: shim.productDir,
    };
  }
  return bootCache;
}

export async function closeApp(app) {
  if (!app) return;
  if (app.server?.listening) await new Promise((resolve) => app.server.close(resolve));
  try { app.db.close(); } catch { /* already closed */ }
}

// Starts a server on an ephemeral port against a throwaway SQLite file and
// registers teardown on the test context.
export async function startApp(t, { seedScale = 0, dbFile = null, keepDb = false } = {}) {
  const booted = await boot();
  const dir = dbFile ? path.dirname(dbFile) : fs.mkdtempSync(path.join(os.tmpdir(), 't2-app-'));
  const file = dbFile || path.join(dir, 'balance.sqlite');
  const app = await booted.factory({ dbFile: file, seedScale });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const port = app.server.address().port;
  if (t) {
    t.after(async () => {
      await closeApp(app);
      if (!keepDb && !dbFile) fs.rmSync(dir, { recursive: true, force: true });
    });
  }
  return { app, port, dbFile: file, dir, mode: booted.mode, bootError: booted.detail };
}

export function request(port, method, route, { cookie, csrf, body, headers = {}, raw = false } = {}) {
  const outgoing = { ...headers };
  if (body !== undefined) outgoing['content-type'] = 'application/json';
  if (cookie) outgoing.cookie = cookie;
  if (csrf) outgoing['x-csrf-token'] = csrf;
  return fetch(`http://127.0.0.1:${port}/api${route}`, {
    method,
    headers: outgoing,
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (res) => {
    const type = res.headers.get('content-type') || '';
    if (raw) return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
    const payload = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, payload };
  });
}

export async function login(port, name, password = PASSWORD) {
  const res = await request(port, 'POST', '/session', { body: { login: name, password } });
  if (res.status !== 200) throw new Error(`login failed for ${name}: ${res.status} ${JSON.stringify(res.payload)}`);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  return { cookie, csrf: res.payload.data.csrfToken, session: res.payload.data, name };
}

let opCounter = 0;
export function opId(prefix = 'ind') {
  opCounter += 1;
  return `${prefix}-${process.pid}-${opCounter}-${crypto.randomUUID().slice(0, 8)}`;
}

export function mutate(port, actor, route, body, expectedVersion = 0, operationId = opId()) {
  return request(port, 'POST', route, {
    cookie: actor.cookie,
    csrf: actor.csrf,
    body: { operationId, expectedVersion, ...body },
  });
}

export function dataOf(res, label = 'response') {
  if (res.status !== 200) throw new Error(`${label}: expected 200, got ${res.status} ${JSON.stringify(res.payload)}`);
  return res.payload.data;
}

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Minimal RFC 4180 reader written from the wire format, independent of
// src/util.js, so exports are verified by a separate implementation.
export function parseCsvBuffer(buf) {
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  row.push(cell);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  const [header, ...rest] = rows;
  return rest.map((cells) => Object.fromEntries(header.map((key, index) => [key, cells[index] ?? ''])));
}

// Reads a stored (uncompressed) OOXML workbook into a cell grid without
// importing the product writer. Cell kinds are preserved: n = numeric, s = text.
export function readXlsxGrid(buf) {
  const files = new Map();
  let offset = 0;
  while (offset + 30 <= buf.length) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) break;
    const method = buf.readUInt16LE(offset + 8);
    if (method !== 0) throw new Error('independent reader only supports stored OOXML entries');
    const size = buf.readUInt32LE(offset + 18);
    const nameLength = buf.readUInt16LE(offset + 26);
    const extraLength = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const start = offset + 30 + nameLength + extraLength;
    files.set(name, buf.subarray(start, start + size));
    offset = start + size;
  }
  const sheet = files.get('xl/worksheets/sheet1.xml');
  if (!sheet) throw new Error('workbook has no xl/worksheets/sheet1.xml');
  const xml = sheet.toString('utf8');
  const grid = [];
  for (const rowMatch of xml.matchAll(/<row[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = {};
    for (const cellMatch of rowMatch[2].matchAll(/<c r="([A-Z]+)(\d+)"([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cellMatch[3];
      const inner = cellMatch[4];
      const text = inner.match(/<t[^>]*>([\s\S]*?)<\/t>/);
      const value = inner.match(/<v>([\s\S]*?)<\/v>/);
      cells[cellMatch[1]] = {
        column: cellMatch[1],
        text: text ? decodeXml(text[1]) : null,
        numeric: value ? Number(value[1]) : null,
        kind: /t="inlineStr"/.test(attrs) ? 'text' : 'number',
      };
    }
    grid.push({ row: Number(rowMatch[1]), cells });
  }
  return { grid, files };
}

function decodeXml(value) {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

export function columnOf(gridRow, index) {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function sheetRows(grid) {
  // Row 1 is the header; a trailing annotation row has a single cell in column A.
  const [header, ...body] = grid;
  const keys = Object.entries(header.cells).sort((a, b) => a[0].localeCompare(b[0])).map(([, cell]) => cell.text);
  const records = body
    .filter((row) => Object.keys(row.cells).length === keys.length)
    .map((row) => {
      const record = {};
      keys.forEach((key, index) => {
        const cell = row.cells[columnOf(null, index)];
        record[key] = cell ? (cell.kind === 'text' ? cell.text : cell.numeric) : null;
      });
      return record;
    });
  return { keys, records };
}

export function auditEvents(port, actor, limit = 200) {
  return request(port, 'GET', `/audit?limit=${limit}`, { cookie: actor.cookie });
}

// Opening the fixture database directly is used only to shrink or revoke
// seeded authority: the API exposes no working grant command (REPORT.md §B3),
// while the advertised invariant is the server's live reauthorization.
export async function withDirectDb(dbFile, callback) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    return callback(db);
  } finally {
    db.close();
  }
}

export const referenceRoot = path.resolve(PRODUCT_ROOT, '..', 'reference');
