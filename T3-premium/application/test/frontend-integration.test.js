/**
 * E5 frontend-integration tests (owner: E5).
 *
 * These tests drive the real HTTP API through the exact client module the
 * browser bundle uses (`implementation/frontend/src/api.js`). They assert the
 * properties the UI depends on:
 *   - the session/CSRF contract and role-based authorization
 *   - server-authoritative prices (the client never sends a sum)
 *   - an explicit recurring-terms acceptance before any payment
 *   - idempotent replay that cannot create a second subscription or payment
 *   - honest error envelopes for unsupported contracts
 *   - retry behaviour of the client for reads and for writes with a stable key
 *
 * The suite boots the real server against a temporary copy of the SQLite
 * fixture, so it never touches `data/t3.sqlite` used by the running demo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApi, ApiError, isDenied, isUnavailable } from '../frontend/src/api.js';

const IMPL = resolve(import.meta.dirname, '..');

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

/** Cookie jar + cookie-preserving transport for Node. */
function nodeTransport() {
  const jar = new Map();
  const seen = [];
  const transport = async (method, url, { body, headers }) => {
    const cookie = [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
    const response = await fetch(url, {
      method,
      headers: { ...headers, ...(cookie ? { cookie } : {}) },
      body
    });
    for (const header of response.headers.getSetCookie?.() ?? []) {
      const [pair] = header.split(';');
      const index = pair.indexOf('=');
      jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const text = await response.text();
    seen.push({ method, url: new URL(url).pathname, idempotencyKey: headers['idempotency-key'], body });
    return { status: response.status, headers: Object.fromEntries(response.headers.entries()), text };
  };
  transport.seen = seen;
  return transport;
}

let server;
let base;
let dbDir;

test.before(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'e5-frontend-'));
  const dbPath = join(dbDir, 'fixture.sqlite');
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['src/server.js'], {
    cwd: IMPL,
    env: { ...process.env, PREMIUM_DB: dbPath, PORT: String(port), HOST: '127.0.0.1' },
    stdio: 'ignore'
  });
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/v2/ready`);
      if (response.status === 200) return;
    } catch {
      /* wait */
    }
    await sleep(150);
  }
  throw new Error('server did not start');
});

test.after(() => {
  server?.kill('SIGTERM');
  if (dbDir && existsSync(dbDir)) rmSync(dbDir, { recursive: true, force: true });
});

function client() {
  const transport = nodeTransport();
  return { api: createApi({ base, transport }), transport };
}

test('session bootstrap returns a CSRF token and no actor', async () => {
  const { api } = client();
  const session = await api.session();
  assert.equal(session.actorId, null);
  assert.ok(session.csrfToken && session.csrfToken.length > 10, 'csrf token present');
  assert.match(session.clockAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('fixture login establishes an actor and rotates the CSRF token', async () => {
  const { api } = client();
  const anonymous = await api.session();
  const logged = await api.login('home-demo');
  assert.equal(logged.householdId, 'hh-demo');
  assert.equal(logged.role, 'household');
  assert.notEqual(logged.csrfToken, anonymous.csrfToken, 'server rotated the token on login');
});

test('unknown fixture profile is a 404 envelope, not a silent success', async () => {
  const { api } = client();
  await api.session();
  const error = await api.login('no-such-profile').catch((caught) => caught);
  assert.ok(error instanceof ApiError);
  assert.equal(error.code, 'NOT_FOUND');
  assert.equal(error.status, 404);
});

test('writes without the CSRF token are rejected by the server', async () => {
  const transport = nodeTransport();
  const api = createApi({ base, transport });
  await api.session();
  const response = await transport('POST', `${base}/api/waitlist`, {
    headers: { 'content-type': 'application/json', 'idempotency-key': 'no-csrf-1' },
    body: JSON.stringify({ email: 'x@example.test' })
  });
  assert.equal(response.status, 403);
  assert.match(response.text, /FORBIDDEN/);
});

test('the client refuses to POST without an idempotency key', async () => {
  const { api } = client();
  await assert.rejects(() => api.post('/api/quotes/home', { preset: 'spread' }), /Idempotency-Key/);
});

test('an accepted quote carries only server money and no client sum', async () => {
  const { api, transport } = client();
  await api.session();
  await api.login('home-demo');
  const quote = await api.post('/api/quotes/home', { preset: 'spread' }, { idem: 'e5-test-quote-1' });
  assert.equal(quote.plan, 'home');
  assert.ok(Number.isInteger(quote.feeKop) && quote.feeKop > 0, 'integer kopecks');
  assert.equal(quote.periods.length, 12);
  const sent = transport.seen.filter((entry) => entry.url === '/api/quotes/home').at(-1);
  assert.deepEqual(JSON.parse(sent.body), { preset: 'spread' }, 'the request carries no price');
});

test('checkout demands explicit recurring consent', async () => {
  const { api } = client();
  await api.session();
  await api.login('home-demo');
  const quote = await api.post('/api/quotes/home', { preset: 'spread' }, { idem: 'e5-test-consent-quote' });
  const error = await api
    .post('/api/checkout', { quoteId: quote.id, termsVersion: quote.termsVersion, acceptRecurring: false }, { idem: 'e5-test-consent-pay' })
    .catch((caught) => caught);
  assert.ok(error instanceof ApiError);
  assert.equal(error.code, 'INVALID_INPUT');
  assert.match(error.message, /булево|boolean|recurring/i);
});

test('checkout rejects an injected price field', async () => {
  const { api } = client();
  await api.session();
  await api.login('home-demo');
  const quote = await api.post('/api/quotes/home', { preset: 'spread' }, { idem: 'e5-test-price-quote' });
  const error = await api
    .post('/api/checkout', { quoteId: quote.id, termsVersion: quote.termsVersion, acceptRecurring: true, chargedKop: 1 }, { idem: 'e5-test-price-pay' })
    .catch((caught) => caught);
  assert.ok(error instanceof ApiError);
  assert.equal(error.code, 'INVALID_INPUT');
});

test('payment activates entitlements exactly once and is replay-safe', async () => {
  const { api } = client();
  await api.session();
  await api.login('home-demo');
  const quote = await api.post('/api/quotes/home', { preset: 'spread' }, { idem: 'e5-test-activate-quote' });
  const payload = { quoteId: quote.id, termsVersion: quote.termsVersion, acceptRecurring: true };
  const first = await api.post('/api/checkout', payload, { idem: 'e5-test-activate-pay' });
  assert.equal(first.status, 'active');
  assert.equal(first.chargedKop, 2900);

  const replay = await api.post('/api/checkout', payload, { idem: 'e5-test-activate-pay' });
  assert.equal(replay.subscriptionId, first.subscriptionId, 'same key replays the original receipt');

  const home = await api.get('/api/home');
  assert.equal(home.subscription.id, first.subscriptionId);
  assert.equal(home.payments.length, 1, 'exactly one payment row exists');
  assert.ok(home.allowances.length >= 4, 'entitlements were granted');
  assert.equal(home.hasPaidAccess, true);

  const second = await api
    .post('/api/checkout', payload, { idem: 'e5-test-activate-pay-other' })
    .catch((caught) => caught);
  assert.ok(second instanceof ApiError, 'a different key cannot buy twice');
  assert.equal(second.status, 409);
});

test('cross-workspace reads are denied by the server', async () => {
  const { api } = client();
  await api.session();
  await api.login('home-demo');
  const error = await api.get('/api/company').catch((caught) => caught);
  assert.ok(isDenied(error), 'denial is recognised by the shared helper');
  assert.equal(error.status, 403);
});

test('workspace reads are tenant scoped for a scoped operator', async () => {
  const { api } = client();
  await api.session();
  await api.login('seller-dispatch');
  const company = await api.get('/api/company');
  assert.deepEqual(company.locations.map((location) => location.id), ['loc-a'], 'operator only sees the granted site');
  assert.equal(company.invoices.length, 0, 'operator receives no invoice data');
  assert.deepEqual(company.bookingSlots.map(({ locationId, slotId }) => ({ locationId, slotId })), [
    { locationId: 'loc-a', slotId: 'slot-journey-flex' }
  ]);

  const error = await api
    .post('/api/returns', { locationId: 'loc-b', sourceRef: 'fixture-return-001', status: 'received' }, { idem: 'e5-test-scope-1' })
    .catch((caught) => caught);
  assert.ok(error instanceof ApiError);
  assert.equal(error.status, 403);
});

test('owner-only mutation is refused for a finance role', async () => {
  const { api } = client();
  await api.session();
  await api.login('seller-finance');
  assert.deepEqual((await api.get('/api/company')).bookingSlots, []);
  const error = await api
    .post('/api/company/locations/loc-a', { collectionLimit: 10 }, { idem: 'e5-test-limit-1' })
    .catch((caught) => caught);
  assert.ok(error instanceof ApiError);
  assert.equal(error.code, 'FORBIDDEN');
});

test('unpublished v2 contracts surface as honest unavailable, not fake success', async () => {
  const { api } = client();
  await api.session();
  await api.login('home-demo');
  for (const path of ['/api/v2/postcards', '/api/v2/entitlements', '/api/v2/memberships/current']) {
    const error = await api.get(path, { attempts: 1 }).catch((caught) => caught);
    assert.ok(isUnavailable(error), `${path} must be unavailable`);
    assert.equal(error.status, 404);
  }
});

test('reads retry a transient network failure', async () => {
  let calls = 0;
  const inner = nodeTransport();
  const flaky = async (method, url, init) => {
    calls += 1;
    if (calls === 1) throw new Error('ECONNRESET');
    return inner(method, url, init);
  };
  const api = createApi({ base, transport: flaky });
  const session = await api.session();
  assert.ok(session.csrfToken);
  assert.equal(calls, 2, 'one retry happened for the GET');
});

test('writes retry with the same idempotency key and are replayed, not duplicated', async () => {
  const inner = nodeTransport();
  const keys = [];
  let injected = false;
  const flaky = async (method, url, init) => {
    const key = init.headers?.['idempotency-key'];
    keys.push(key);
    if (url.includes('/api/quotes/home') && !injected) {
      injected = true;
      throw new Error('ECONNRESET');
    }
    return inner(method, url, init);
  };
  const api = createApi({ base, transport: flaky });
  await api.session();
  const quote = await api.post('/api/quotes/home', { preset: 'spread' }, { idem: 'e5-retry-quote' });
  assert.ok(quote.id, 'the quote exists after the retry');
  assert.deepEqual(keys.filter((key) => key === 'e5-retry-quote'), ['e5-retry-quote', 'e5-retry-quote'], 'the retry reused the same key');
  const quoteCalls = inner.seen.filter((entry) => entry.url === '/api/quotes/home');
  assert.equal(quoteCalls.length, 1, 'the server executed the quote once');
  assert.equal(quoteCalls[0].idempotencyKey, 'e5-retry-quote');
});

test('E5 text exports preserve all rows and Cyrillic beyond the diagnostic preview', async () => {
  const csv = 'kind,label\r\n' + 'window,Доставка\r\n'.repeat(30) + 'total,Итого\r\n';
  const client = createApi({ transport: async (method, url, request) => {
    assert.equal(method, 'GET');
    assert.equal(url, '/api/reports?format=csv');
    assert.equal(request.headers.accept, 'text/csv');
    return { status: 200, headers: {}, text: csv };
  } });
  assert.ok(csv.length > 400);
  assert.equal(await client.text('/api/reports?format=csv'), csv);
});
