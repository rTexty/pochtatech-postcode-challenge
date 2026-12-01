import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  attemptStartProduct,
  startOnDb,
  startProduct,
  productModule,
  loginAs,
  idempotencyKey,
  newSession,
  count,
  FIXTURE_CLOCK
} from './harness.mjs';


test('[blocker B1] fresh product boots on an empty database', async () => {
  const attempt = await attemptStartProduct({ bootstrap: false });
  const cleanup = () => {
    fs.rmSync(attempt.dir, { recursive: true, force: true });
  };
  try {
    assert.equal(
      attempt.error,
      null,
      `makeServer must create a fresh seeded database. Observed: ${attempt.error?.code ?? ''} ${attempt.error?.message ?? ''}`
    );
    await attempt.ctx.stop();
  } finally {
    cleanup();
  }
});

test('[blocker B2] product SQLite helpers bind positional array parameters', async () => {
  const dbModule = await productModule('dbModule', { bootstrap: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-param-'));
  const db = dbModule.openDatabase(path.join(dir, 'probe.sqlite'));
  try {
    assert.doesNotThrow(() => {
      dbModule.run(db, 'INSERT INTO meta(key, value) VALUES (?, ?)', ['probe-key', 'probe-value']);
    }, `node:sqlite must accept the array form used by src/db.js on Node ${process.version}`);
    assert.equal(dbModule.get(db, 'SELECT value FROM meta WHERE key = ?', ['probe-key']).value, 'probe-value');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('[blocker B3] a committed request writes an INTEGER receipt atomically', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const key = idempotencyKey('receipt');
  const first = await home.quoteHome('spread', { key });
  const repeat = await home.quoteHome('spread', { key });
  assert.equal(first.status, 200);
  assert.equal(first.text, repeat.text);
  const receipt = ctx.db.prepare('SELECT typeof(createdAt) AS type, createdAt FROM request_receipt WHERE idempotencyKey = ?').get(key);
  assert.equal(receipt.type, 'integer');
  assert.ok(Number.isSafeInteger(receipt.createdAt));
  assert.equal(count(ctx, 'quote'), 1);
});

const runtime = test;

runtime('[gap] GET /api/session is implemented with session shape', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const result = await admin.raw('GET', '/api/session');
  assert.equal(result.status, 200, `GET /api/session must return the session shape, got ${result.status} ${result.text}`);
  assert.equal(result.json.data.role, 'post_admin');
  assert.ok(result.json.data.csrfToken);
  assert.equal(result.json.data.clockAt, FIXTURE_CLOCK);
});

runtime('[gap] POST /api/telemetry accepts mapped domain events', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const result = await home.raw('POST', '/api/telemetry', {
    body: { type: 'offer_rendered', subjectId: 'hh-demo' },
    key: idempotencyKey('telemetry')
  });
  assert.equal(result.status, 200, result.text);
  const bad = await home.raw('POST', '/api/telemetry', { body: { type: 'offer_rendered', subjectId: 'six-A' }, key: idempotencyKey('telemetry') });
  assert.equal(bad.status, 400, 'historical subject cannot receive live telemetry');
});

runtime('[gap] login enforces the documented Idempotency-Key requirement', async (t) => {
  const ctx = await startProduct(t);
  const session = await newSession(ctx);
  const result = await session.raw('POST', '/api/login', { body: { fixtureKey: 'home-demo' } });
  assert.equal(result.status, 400, `every POST requires Idempotency-Key per API_CONTRACT; login returned ${result.status}`);
  assert.equal(result.json.error.code, 'INVALID_INPUT');
});

test('[seed] restart seeds once and preserves fixture counts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-restart-seed-'));
  const dbPath = path.join(dir, 't3.sqlite');
  const first = await startOnDb(t, dbPath);
  assert.equal(count(first, 'actor'), 8);
  assert.equal(count(first, 'price_row'), 14);
  assert.equal(count(first, 'slot'), 45);
  await first.stop();
  const second = await startOnDb(t, dbPath);
  assert.equal(count(second, 'actor'), 8, 'restart must not duplicate actors');
  assert.equal(count(second, 'price_row'), 14, 'restart must not duplicate price rows');
  assert.equal(count(second, 'slot'), 45, 'restart must not duplicate slots');
  const admin = await loginAs(second, 'post-admin');
  assert.equal((await admin.raw('GET', '/api/catalog')).status, 200);
  fs.rmSync(dir, { recursive: true, force: true });
});
