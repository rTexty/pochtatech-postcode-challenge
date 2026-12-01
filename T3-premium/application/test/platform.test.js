import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer } from '../src/server.js';
import { MIGRATIONS, all, get } from '../src/db.js';
import { loadConfig, parsePort } from '../src/config.js';
import { startTransport } from '../tests/request-transport.mjs';

async function startPlatformApp(t, config = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pochta-t3-platform-'));
  const dbPath = path.join(dir, 'platform.sqlite');
  const app = makeServer({ dbPath, port: 0, ...(config ? { config } : {}) });
  const transport = await startTransport(app.server);
  t.after(async () => {
    await transport.close();
    try { app.db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { ...app, ...transport, dbPath };
}

function cookieLine(setCookies) {
  const jar = new Map();
  for (const line of setCookies ?? []) {
    const [pair] = line.split(';');
    const index = pair.indexOf('=');
    jar.set(pair.slice(0, index), pair.slice(index + 1));
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

test('platform health, readiness and version endpoints expose operational truth without authentication', async (t) => {
  const app = await startPlatformApp(t);
  const health = await app.fetch(`${app.base}/api/v2/health`);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.data.status, 'ok');
  assert.equal(healthJson.data.contractVersion, 'api-contract-2026-12-01-e1-1');

  const ready = await app.fetch(`${app.base}/api/v2/ready`);
  assert.equal(ready.status, 200);
  const readyJson = await ready.json();
  assert.equal(readyJson.data.status, 'ready');
  assert.deepEqual(Object.values(readyJson.data.checks), Object.values(readyJson.data.checks).map(() => 'ok'));
  assert.equal(readyJson.data.schemaVersion, MIGRATIONS.at(-1).id);

  const version = await app.fetch(`${app.base}/api/v2/meta/version`);
  assert.equal(version.status, 200);
  const versionJson = await version.json();
  assert.deepEqual(versionJson.data.commercialScenarios.map((x) => x.scenarioKey), ['adjudicated-2026-11', 'breakthrough-2026-12-demo']);
  assert.equal(versionJson.data.migrations.length, MIGRATIONS.length);
});

test('schema migrations are recorded exactly once and survive a restart', async (t) => {
  const app = await startPlatformApp(t);
  const rows = all(app.db, 'SELECT id, checksum FROM schema_migration ORDER BY id');
  assert.deepEqual(rows.map((x) => x.id), MIGRATIONS.map((x) => x.id));
  assert.equal(get(app.db, 'PRAGMA user_version').user_version, MIGRATIONS.length);
  assert.ok(get(app.db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_event'"));
  const firstCount = get(app.db, 'SELECT COUNT(*) AS count FROM schema_migration').count;
  app.db.close();
  const restarted = makeServer({ dbPath: app.dbPath, port: 0 });
  t.after(() => restarted.db.close());
  assert.equal(get(restarted.db, 'SELECT COUNT(*) AS count FROM schema_migration').count, firstCount);
});

test('mutation audit log records success, replay and rejected security boundaries', async (t) => {
  const app = await startPlatformApp(t);
  const landing = await app.fetch(`${app.base}/`);
  const csrf = (await landing.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
  const cookies = cookieLine(landing.headers.getSetCookie());
  assert.ok(csrf);

  const rejected = await app.fetch(`${app.base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies, 'idempotency-key': 'platform-rejected-login' },
    body: JSON.stringify({ fixtureKey: 'home-demo' })
  });
  assert.equal(rejected.status, 403);

  const waitlistBody = { fixtureUnitId: 'wl-synthetic-001', feedbackConsent: false, marketingConsent: false, consentVersion: 'platform-test-v1' };
  const waitlist = await app.fetch(`${app.base}/api/waitlist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrf, 'idempotency-key': 'platform-waitlist' },
    body: JSON.stringify(waitlistBody)
  });
  assert.equal(waitlist.status, 201);
  const replay = await app.fetch(`${app.base}/api/waitlist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrf, 'idempotency-key': 'platform-waitlist' },
    body: JSON.stringify(waitlistBody)
  });
  assert.equal(replay.status, 201);

  const login = await app.fetch(`${app.base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrf, 'idempotency-key': 'platform-login' },
    body: JSON.stringify({ fixtureKey: 'home-demo' })
  });
  assert.equal(login.status, 200);

  const audit = all(app.db, 'SELECT action, outcome, status, detailsJson FROM audit_event ORDER BY occurredAt, rowid');
  assert.ok(audit.some((x) => x.action === 'auth.login' && x.outcome === 'rejected' && x.status === 403));
  assert.ok(audit.some((x) => x.action === 'auth.login' && x.outcome === 'success' && x.status === 200));
  assert.ok(audit.some((x) => x.action === 'api.mutation' && x.outcome === 'success' && x.status === 201));
  assert.ok(audit.some((x) => x.action === 'api.mutation' && x.outcome === 'success' && x.detailsJson.includes('replayed')));
  const loginSuccesses = audit.filter((x) => x.action === 'auth.login' && x.outcome === 'success');
  assert.ok(loginSuccesses.length >= 1);
});


test('billing seam exposes mode without secrets and explicit adapter/configuration errors', async (t) => {
  const app = await startPlatformApp(t);
  const providers = await app.fetch(`${app.base}/api/v2/billing/payment-providers`);
  assert.equal(providers.status, 200);
  const providersJson = await providers.json();
  assert.equal(providersJson.data.selectedProvider, 'simulated');
  assert.equal(providersJson.data.productionEnabled, false);
  assert.equal(providersJson.data.silentFallback, false);
  assert.ok(!JSON.stringify(providersJson.data).includes('SECRET_KEY_VALUE'));

  const landing = await app.fetch(`${app.base}/`);
  const csrf = (await landing.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
  const cookies = cookieLine(landing.headers.getSetCookie());
  const anonymous = await app.fetch(`${app.base}/api/v2/billing/checkout-sessions`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrf, 'idempotency-key': 'billing-anonymous' }, body: '{}' });
  assert.equal(anonymous.status, 401);

  const login = await app.fetch(`${app.base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrf, 'idempotency-key': 'billing-login' }, body: JSON.stringify({ fixtureKey: 'home-demo' }) });
  const loggedCookies = cookieLine(login.headers.getSetCookie());
  const loggedCsrf = decodeURIComponent(loggedCookies.split('; ').find((x) => x.startsWith('pp_csrf=')).split('=')[1]);
  const quote = await app.fetch(`${app.base}/api/quotes/home`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: loggedCookies, 'x-csrf-token': loggedCsrf, 'idempotency-key': 'billing-home-quote' }, body: JSON.stringify({ preset: 'spread' }) });
  assert.equal(quote.status, 200, JSON.stringify(await quote.clone().json().catch(() => null)));
  const quoteJson = await quote.json();
  const checkoutBody = JSON.stringify({ quoteId: quoteJson.data.id, recurringConsent: true });
  const checkout = await app.fetch(`${app.base}/api/v2/billing/checkout-sessions`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: loggedCookies, 'x-csrf-token': loggedCsrf, 'idempotency-key': 'billing-checkout-integrated' }, body: checkoutBody });
  assert.equal(checkout.status, 201, JSON.stringify(await checkout.clone().json().catch(() => null)));
  const checkoutJson = await checkout.json();
  assert.equal(checkoutJson.data.payment.provider, 'offline');
  assert.equal(checkoutJson.data.payment.mode, 'offline');
  assert.equal(checkoutJson.data.payment.status, 'pending');
  assert.ok(checkoutJson.data.payment.confirmationUrl.includes('/offline-checkout/'));
  const replay = await app.fetch(`${app.base}/api/v2/billing/checkout-sessions`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: loggedCookies, 'x-csrf-token': loggedCsrf, 'idempotency-key': 'billing-checkout-integrated' }, body: checkoutBody });
  assert.equal(replay.status, 201);
  assert.equal(await replay.text(), JSON.stringify(checkoutJson));
});

test('yookassa sandbox selection reports missing keys by name and forbids production mode', async (t) => {
  const incomplete = loadConfig({ PORT: '7303', HOST: '127.0.0.1', PAYMENT_PROVIDER: 'yookassa', PAYMENT_MODE: 'sandbox' }, '/tmp/example');
  assert.deepEqual(incomplete.payment.missingPaymentKeys, ['YOOKASSA_SHOP_ID', 'YOOKASSA_SECRET_KEY', 'APP_BASE_URL']);
  const app = await startPlatformApp(t, incomplete);

  const landing = await app.fetch(`${app.base}/`);
  const csrf = (await landing.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
  const cookies = cookieLine(landing.headers.getSetCookie());
  const login = await app.fetch(`${app.base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrf, 'idempotency-key': 'billing-login-yk' }, body: JSON.stringify({ fixtureKey: 'home-demo' }) });
  const loggedCookies = cookieLine(login.headers.getSetCookie());
  const loggedCsrf = decodeURIComponent(loggedCookies.split('; ').find((x) => x.startsWith('pp_csrf=')).split('=')[1]);
  const checkout = await app.fetch(`${app.base}/api/v2/billing/checkout-sessions`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: loggedCookies, 'x-csrf-token': loggedCsrf, 'idempotency-key': 'billing-checkout-yk-missing' }, body: '{}' });
  assert.equal(checkout.status, 503);
  const checkoutJson = await checkout.json();
  assert.equal(checkoutJson.error.code, 'PAYMENT_CONFIGURATION');
  assert.deepEqual(checkoutJson.error.details.missingConfigurationKeys, ['YOOKASSA_SHOP_ID', 'YOOKASSA_SECRET_KEY', 'APP_BASE_URL']);
  assert.equal(checkoutJson.error.details.productionEnabled, false);
  assert.throws(() => loadConfig({ PORT: '7303', HOST: '127.0.0.1', PAYMENT_PROVIDER: 'yookassa', PAYMENT_MODE: 'production' }), /Production payment processing is forbidden/);
});

test('environment configuration validates host and port explicitly', () => {
  const config = loadConfig({ PORT: '7304', HOST: '127.0.0.1', T3_DB_PATH: 'data/test.sqlite' }, '/tmp/example');
  assert.equal(config.port, 7304);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.dbPath, path.resolve('/tmp/example', 'data/test.sqlite'));
  assert.throws(() => parsePort('70000'), /TCP port/);
  assert.throws(() => loadConfig({ PORT: '7303', HOST: 'bad host' }), /HOST/);
});
