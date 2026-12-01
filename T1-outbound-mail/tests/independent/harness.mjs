import { inProcess, request as dispatch } from '../../test/dispatch.mjs';
// Independent black-box harness for «Смена» (T1).
//
// Boots the real product entry point (createApp from src/server.js) against an
// isolated temporary root and a fresh SQLite database, then talks to it only
// through HTTP. No product source is modified and nothing is written into the
// repository working tree.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Defaults to the checkout under test. SMENA_PRODUCT_ROOT exists so the suite
// itself can be validated against an out-of-tree mirror without ever modifying
// the checkout; acceptance runs must leave it unset.
export const PRODUCT_ROOT = process.env.SMENA_PRODUCT_ROOT
  ? path.resolve(process.env.SMENA_PRODUCT_ROOT)
  : path.resolve(HERE, '..', '..');
export const IS_MIRROR = Boolean(process.env.SMENA_PRODUCT_ROOT);

const { createApp } = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'server.js')).href);
export { createApp };

export const ACTORS = Object.freeze({
  operator: { username: 'operator', password: 'operator-demo', role: 'O', displayName: 'Оператор Демо' },
  supervisor: { username: 'supervisor', password: 'supervisor-demo', role: 'S', displayName: 'Супервизор Демо' },
  courier: { username: 'courier', password: 'courier-demo', role: 'C', displayName: 'Курьер Демо' },
});

const SAMPLE_SEED = path.join(PRODUCT_ROOT, 'data', 'sample-surrogate.json');

export function fixtureRoot(parent) {
  const tempRoot = path.join(parent, 'root');
  copyFixture(tempRoot);
  return tempRoot;
}

// Boots the product once, without HTTP, on a throwaway root/database. Returns
// null when the checkout starts, otherwise the exact diagnostic. Runtime tests
// use this to distinguish "product defect" from "condition cannot be reached".
export async function bootstrapBlocker() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smena-bootstrap-probe-'));
  try {
    const root = fixtureRoot(dir);
    const app = await createApp({ root, dbPath: path.join(dir, 'probe.sqlite'), datasetKey: 'sample' });
    app.db.close();
    return null;
  } catch (error) {
    return `${error.name}: ${error.message}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function skipReason(blocker) {
  return blocker ? `product bootstrap blocked: ${blocker}` : false;
}

function copyFixture(targetRoot) {
  const dataDir = path.join(targetRoot, 'data');
  const publicDir = path.join(targetRoot, 'public');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.copyFileSync(SAMPLE_SEED, path.join(dataDir, 'sample-surrogate.json'));
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><html lang="ru"><body><h1>Смена · тест</h1></body></html>', 'utf8');
}

// Boots a real HTTP server on a fresh temp root + database. Returns a client
// bundle. Pass { dir } to reuse an existing temp directory (restart tests).
export async function startApp(t, { dir = null, datasetKey = 'sample' } = {}) {
  const tempDir = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'smena-independent-'));
  const tempRoot = path.join(tempDir, 'root');
  const dbPath = path.join(tempDir, 'smena.sqlite');
  if (!fs.existsSync(tempRoot)) copyFixture(tempRoot);

  let app = null;
  let server = null;
  let base = null;
  let closed = false;

  async function boot() {
    app = await createApp({ root: tempRoot, dbPath, datasetKey });
    if (!inProcess) await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${app.server.address()?.port ?? 7301}`;
    server = app.server;
    closed = false;
  }

  async function stop() {
    if (closed) return;
    closed = true;
    if (server && !inProcess) await new Promise((resolve) => server.close(resolve));
    if (app?.db) app.db.close();
    server = null;
    app = null;
  }

  await boot();

  const fx = {
    tempDir,
    tempRoot,
    dbPath,
    get app() { return app; },
    get base() { return base; },
    async request(pathname, { method = 'GET', body = null, session = null, csrf = true, headers = {}, rawBody = null, origin = null } = {}) {
      const outHeaders = { ...headers };
      if (body !== null || rawBody !== null) outHeaders['content-type'] ??= 'application/json';
      if (session) {
        outHeaders.cookie = `sid=${session.sid}`;
        if (csrf) outHeaders['x-csrf-token'] = session.csrfToken;
      }
      if (origin !== null) outHeaders.origin = origin;
      const res = await dispatch(app, `${base}${pathname}`, {
        method,
        headers: outHeaders,
        body: rawBody ?? (body === null ? null : JSON.stringify(body)),
      });
      const type = res.headers.get('content-type') ?? '';
      const text = await res.text();
      let parsed = text;
      if (type.includes('json') && text) {
        try { parsed = JSON.parse(text); } catch { parsed = text; }
      }
      return { status: res.status, headers: res.headers, body: parsed, text };
    },
    async login(username, password = null) {
      const fixture = ACTORS[username];
      assert.ok(fixture, `unknown fixture actor ${username}`);
      const res = await fx.request('/login', { method: 'POST', body: { username: fixture.username, password: password ?? fixture.password } });
      assert.equal(res.status, 200, `login ${username}: ${res.text}`);
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
      const cookie = setCookies.filter(Boolean).join('; ');
      const sid = cookie.match(/sid=([^;]+)/)?.[1];
      assert.ok(sid, `login ${username}: no sid cookie`);
      return { sid: decodeURIComponent(sid), ...res.body.data, setCookie: cookie };
    },
    async shift(session) {
      const res = await fx.request('/shift', { session });
      assert.equal(res.status, 200, `/shift: ${res.text}`);
      return res.body.data;
    },
    // Command helper: reads the current shift unless a fixed batch/revision is
    // supplied (needed for deliberate stale-state and race cases).
    async cmd(session, type, args, { expected = {}, commandId = crypto.randomUUID(), batchId = null, batchRevision = null } = {}) {
      let id = batchId;
      let revision = batchRevision;
      if (id === null || revision === null) {
        const current = await fx.shift(session);
        id ??= current.batchId;
        revision ??= current.revision;
      }
      const body = { type, commandId, batchId: id, expected: { batchRevision: revision, ...expected }, args };
      const res = await fx.request('/cmd', { method: 'POST', body, session });
      return { status: res.status, body: res.body, sent: body };
    },
    async restart() {
      await stop();
      await boot();
      return fx;
    },
    async stop() { await stop(); },
  };

  t.after(async () => {
    await stop();
    if (!dir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  return fx;
}

export function assertOk(out, label = 'command') {
  assert.equal(out.status, 200, `${label}: expected 200, got ${out.status}: ${JSON.stringify(out.body)}`);
  assert.equal(out.body?.ok, true, `${label}: ${JSON.stringify(out.body)}`);
  return out.body.data.result;
}

export function assertStatus(out, status, label = 'command') {
  assert.equal(out.status, status, `${label}: expected ${status}, got ${out.status}: ${JSON.stringify(out.body)}`);
  return out.body;
}

export function assertError(out, status, code, label = 'command') {
  const body = assertStatus(out, status, label);
  assert.equal(body?.ok, false, `${label}: expected ok:false, got ${JSON.stringify(body)}`);
  assert.equal(body.error?.code, code, `${label}: expected ${code}, got ${JSON.stringify(body)}`);
  return body.error;
}

export async function auditOf(fx, session) {
  const res = await fx.request('/audit', { session });
  assert.equal(res.status, 200, `/audit: ${res.text}`);
  return res.body;
}

export function eventTypes(audit) {
  return audit.events.map((event) => event.type);
}

export function binByToken(shift, token) {
  const bin = shift.bins.find((row) => row.token === token);
  assert.ok(bin, `bin ${token} missing`);
  return bin;
}

export function itemIdFor(identifier) {
  return `I:${identifier}`;
}

// Scans and confirms placement of one seeded item. Returns the scan result and
// the confirmed placement payload. Fails the test on any business refusal.
export async function scanAndPlace(fx, { operator, identifier, expectedOutcome = 'certified', commandPrefix = identifier }) {
  const scanned = await fx.cmd(operator, 'scan', { identifier, mode: 'wedge' }, { commandId: `scan-${commandPrefix}` });
  const result = assertOk(scanned, `scan ${identifier}`);
  assert.equal(result.outcome, expectedOutcome, `scan ${identifier}: ${JSON.stringify(result)}`);
  assert.ok(result.decision?.decisionId, `scan ${identifier}: no decision`);
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === result.decision.chosenBinId);
  assert.ok(bin, `scan ${identifier}: chosen bin ${result.decision.chosenBinId} not in shift`);
  const placed = await fx.cmd(operator, 'place', { decisionId: result.decision.decisionId, binToken: bin.token }, {
    commandId: `place-${commandPrefix}`,
    expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  const placement = assertOk(placed, `place ${identifier}`);
  return { result, bin, placement, scanned, placed };
}

// Prepares a partial release of the baseline's 15 clean positions, with 16/17/18
// excused by an active supervisor approval. Mirrors the advertised operator
// path: scan/place, supervisor approval, independent inventory, close, forms,
// controlled print, terminal paper inspection and disposition.
export async function preparePartialRelease(fx, { sessions, approvalExpiresAt = '2026-11-27T17:30:00.000Z', positions = 15 } = {}) {
  const operator = sessions.operator;
  const supervisor = sessions.supervisor;
  const placed = [];
  for (let n = 1; n <= positions; n += 1) {
    const identifier = `DEMO-${String(n).padStart(2, '0')}`;
    placed.push(await scanAndPlace(fx, { operator, identifier }));
  }

  const pickupBefore = (await fx.request('/pickup', { session: supervisor })).body.data;
  const entries = pickupBefore.unresolved.map((row) => ({
    itemId: row.itemId,
    legId: row.legId,
    ownerId: 'actor-supervisor',
    reason: row.holds[0]?.code,
    location: 'зона сортировки',
    basis: 'independent suite: baseline unresolved item excused by supervisor for partial release',
    authorizedBy: 'actor-supervisor',
    authorizedAt: '2026-11-27T16:00:00.000Z',
  }));
  for (const row of entries) {
    const current = pickupBefore.unresolved.find(item => item.itemId === row.itemId);
    const leg = (await fx.request('/item/' + encodeURIComponent(current.itemId), { session: operator })).body.data.item;
    assertOk(await fx.cmd(sessions.courier, 'observe', { kind: 'retained', subjectId: row.itemId,
      evidence: { legId: row.legId, location: row.location, basis: 'synthetic custody witness' } }, { expected: { legRevision: leg.legRevision } }));
  }
  const grant = assertOk(await fx.cmd(supervisor, 'enablePartial', { basis: 'independent fixture policy', validUntil: approvalExpiresAt }));
  const approval = assertOk(await fx.cmd(supervisor, 'approvePartial', { entries, expiresAt: approvalExpiresAt, policyId: grant.policyId }, { commandId: 'approve-partial' }), 'approvePartial');

  const { docs, paper } = await closeAndPrint(fx, sessions);
  return { placed, approval, docs, paper, pickupBefore };
}

export async function closeAndPrint(fx, { operator, supervisor }) {
  const docs = [];
  const shift = await fx.shift(supervisor);
  const dispatchBins = shift.bins.filter((bin) => bin.purpose === 'dispatch');
  for (const bin of dispatchBins) {
    const detail = (await fx.request(`/bin/${encodeURIComponent(bin.binId)}`, { session: supervisor })).body.data;
    const active = detail.placements.filter((row) => row.active);
    if (!active.length) continue;
    const net = active.reduce((sum, row) => sum + row.weightG, 0);
    const inventory = assertOk(await fx.cmd(supervisor, 'observe', {
      kind: 'inventory',
      subjectId: bin.binId,
      evidence: {
        binToken: bin.token,
        itemIds: active.map((row) => row.itemId).sort(),
        grossG: bin.tareG + net,
        seal: `SEAL-${bin.number}`,
        fitObserved: true,
      },
    }, { commandId: `inventory-${bin.binId}`, expected: { binRevisions: { [bin.binId]: bin.revision } } }), `inventory ${bin.token}`);
    const closed = assertOk(await fx.cmd(operator, 'close', { binId: bin.binId, observationId: inventory.observationId }, {
      commandId: `close-${bin.binId}`,
      expected: { binRevisions: { [bin.binId]: bin.revision } },
    }), `close ${bin.token}`);
    docs.push({ docId: closed.labelDocId, kind: 'label', bin, net, itemCount: active.length });
  }
  const form = assertOk(await fx.cmd(operator, 'form23a', {}, { commandId: 'form23a' }), 'form23a');
  docs.push({ docId: form.docId, kind: 'form23a', bin: null });

  const paper = [];
  for (const doc of docs) {
    const info = (await fx.request(`/doc/${encodeURIComponent(doc.docId)}`, { session: operator })).body.data;
    const printed = assertOk(await fx.cmd(operator, 'print', { docId: doc.docId, mode: 'original', priorCopyId: null }, {
      commandId: `print-${doc.docId}`,
      expected: { docRevision: info.document.revision },
    }), `print ${doc.docId}`);
    const claim = await fx.request(printed.claimPath, { method: 'POST', body: { commandId: `claim-${doc.docId}` }, session: operator });
    assert.equal(claim.status, 200, `claim ${doc.docId}: ${claim.text}`);
    const evidence = {
      attemptId: printed.attemptId,
      copies: [{
        observedDocId: doc.docId,
        observedRevision: info.document.revision,
        observedAttemptId: printed.attemptId,
        location: doc.kind === 'label' ? 'attached' : 'pickup',
        pageNumbers: Array.from({ length: info.document.pageCount }, (_, index) => index + 1),
        binToken: doc.bin?.token ?? null,
      }],
      queueStopped: true,
      printContextClosed: true,
      basis: 'independent terminal paper inspection',
    };
    const observation = assertOk(await fx.cmd(supervisor, 'observe', { kind: 'paper', subjectId: printed.attemptId, evidence }, {
      commandId: `paper-observe-${doc.docId}`,
      expected: { docRevision: info.document.revision },
    }), `paper observe ${doc.docId}`);
    const afterObserve = (await fx.request(`/doc/${encodeURIComponent(doc.docId)}`, { session: supervisor })).body.data;
    const copy = afterObserve.copies.find((row) => row.attemptId === printed.attemptId);
    assert.ok(copy, `paper copy for ${doc.docId}`);
    assertOk(await fx.cmd(supervisor, 'paperDisposition', {
      attemptId: printed.attemptId,
      copyId: copy.copyId,
      observationIds: [observation.observationId],
      disposition: 'effective',
      basis: 'exact complete current set attached at its bin / presented at pickup',
    }, { commandId: `paper-disposition-${doc.docId}`, expected: { docRevision: info.document.revision } }), `paper disposition ${doc.docId}`);
    paper.push({ doc, copy, observation, pageCount: info.document.pageCount });
  }

  return { docs, paper };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
