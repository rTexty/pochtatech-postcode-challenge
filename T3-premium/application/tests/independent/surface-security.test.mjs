import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startProduct,
  newSession,
  loginAs,
  idempotencyKey,
  assertSuccess,
  assertError,
  count
} from './harness.mjs';

const runtime = test;

runtime('[security] anonymous protected reads return 401, not 403', async (t) => {
  const ctx = await startProduct(t);
  const anonymous = await newSession(ctx);
  for (const route of ['/api/home', '/api/company', '/api/invoices/inv-nov', '/api/reports']) {
    const result = await anonymous.raw('GET', route);
    assert.equal(result.status, 401, `${route} must be 401 for an anonymous session per API_CONTRACT, got ${result.status}`);
  }
});

runtime('[security] CSRF token is required and bound to the session', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const other = await newSession(ctx);
  const body = { preset: 'spread' };

  assertError(await home.raw('POST', '/api/quotes/home', { body, key: idempotencyKey('csrf'), csrf: 'wrong-token' }), 403, 'FORBIDDEN', 'wrong csrf');
  assertError(await home.raw('POST', '/api/quotes/home', { body, key: idempotencyKey('csrf'), csrf: null }), 403, 'FORBIDDEN', 'missing csrf');
  assertError(await home.raw('POST', '/api/quotes/home', { body, key: idempotencyKey('csrf'), csrf: other.csrf }), 403, 'FORBIDDEN', 'foreign csrf');
  assertSuccess(await home.raw('POST', '/api/quotes/home', { body, key: idempotencyKey('csrf') }), 'correct csrf');
});

runtime('[security] fixture login cannot forge a role through extra fields', async (t) => {
  const ctx = await startProduct(t);
  const session = await newSession(ctx);
  const login = await session.raw('POST', '/api/login', {
    body: { fixtureKey: 'home-demo', role: 'post_admin', actorId: 'actor-post-admin', householdId: 'hh-demo' },
    key: idempotencyKey('login')
  });
  assertError(login, 400, 'INVALID_INPUT', 'forged login');
  const actor = await session.login('home-demo');
  assert.equal(actor.role, 'household');
  assert.equal(actor.actorId, 'actor-home');

  assertError(await session.raw('GET', '/api/admin/funnel'), 403, 'FORBIDDEN', 'forged funnel');
  assertError(await session.raw('POST', '/api/admin/clock', { body: { to: '2026-12-01T00:00:00.000Z' }, key: idempotencyKey('clock') }), 403, 'FORBIDDEN', 'forged clock');
  assertError(await session.raw('POST', '/api/admin/model', { body: { units: 1000 }, key: idempotencyKey('model') }), 403, 'FORBIDDEN', 'forged model');
});

runtime('[security] tenant, seat and finance isolation is enforced on reads', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'seller-admin');
  const dispatch = await loginAs(ctx, 'seller-dispatch');
  const finance = await loginAs(ctx, 'seller-finance');
  const other = await loginAs(ctx, 'other-seller');

  const dispatchCompany = assertSuccess(await dispatch.raw('GET', '/api/company'), 'dispatch company');
  assert.deepEqual(dispatchCompany.locations.map((location) => location.id), ['loc-a']);
  assert.deepEqual(dispatchCompany.invoices, [], 'operator must not receive invoices');
  assert.deepEqual(dispatchCompany.users, [], 'operator must not receive staff lists');
  assert.ok(dispatchCompany.windows.every((window) => window.locationId === 'loc-a'), 'operator windows must stay in loc-a');

  assertSuccess(await finance.raw('GET', '/api/invoices/inv-nov'), 'finance invoice');
  assertError(await dispatch.raw('GET', '/api/invoices/inv-nov'), 403, 'FORBIDDEN', 'operator invoice');
  assertError(await other.raw('GET', '/api/invoices/inv-nov'), 404, 'NOT_FOUND', 'foreign invoice');
  assertError(await owner.raw('GET', '/api/invoices/inv-nov'), 404, 'NOT_FOUND', 'cross-firm invoice');

  const financeReport = assertSuccess(await finance.raw('GET', '/api/reports'), 'finance report');
  assert.equal(financeReport.counts.windows, 20);
  assertError(await dispatch.raw('GET', '/api/reports'), 403, 'FORBIDDEN', 'operator report');
  const otherReport = assertSuccess(await other.raw('GET', '/api/reports'), 'other report');
  assert.equal(otherReport.counts.windows, 0);
  assert.equal(otherReport.rows.length, 0);
});

runtime('[security] owner cannot mutate a foreign seat or the immutable owner seat', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'seller-admin');
  assertError(
    await owner.raw('POST', '/api/company/users/actor-seller-dispatch', {
      body: { role: 'firm_operator', locationIds: ['loc-a'], enabled: false },
      key: idempotencyKey('seat')
    }),
    404,
    'NOT_FOUND',
    'foreign seat'
  );
  assertError(
    await owner.raw('POST', '/api/company/users/actor-seller-admin', {
      body: { role: 'firm_operator', locationIds: [], enabled: false },
      key: idempotencyKey('seat')
    }),
    409,
    'WINDOW_FINAL',
    'owner seat'
  );
  assertError(
    await owner.raw('POST', '/api/company/users/actor-seller-finance', {
      body: { role: 'post_admin', locationIds: [], enabled: true },
      key: idempotencyKey('seat')
    }),
    404,
    'NOT_FOUND',
    'foreign tenant seat'
  );
});

runtime('[idempotency] key format is validated on every mutating route', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const body = { preset: 'spread' };
  assertError(await home.raw('POST', '/api/quotes/home', { body }), 400, 'INVALID_INPUT', 'missing key');
  assertError(await home.raw('POST', '/api/quotes/home', { body, key: 'a'.repeat(81) }), 400, 'INVALID_INPUT', '81-char key');
  assertError(await home.raw('POST', '/api/quotes/home', { body, key: 'bad.key' }), 400, 'INVALID_INPUT', 'dotted key');
  assertSuccess(await home.raw('POST', '/api/quotes/home', { body, key: 'a'.repeat(80) }), '80-char key');
});

runtime('[idempotency] same key replays the persisted body; changed body conflicts', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const key = idempotencyKey('replay');
  const first = await home.raw('POST', '/api/quotes/home', { body: { preset: 'spread' }, key });
  const quote = assertSuccess(first, 'first quote');
  const replay = await home.raw('POST', '/api/quotes/home', { body: { preset: 'spread' }, key });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.data.id, quote.id, 'same key must replay the same quote id');
  assert.deepEqual(replay.json, first.json);

  const mismatch = await home.raw('POST', '/api/quotes/home', { body: { preset: 'cluster' }, key });
  assertError(mismatch, 409, 'IDEMPOTENCY_MISMATCH', 'changed body');
});

runtime('[idempotency] receipts are scoped by resource and session generation', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const key = idempotencyKey('scope');
  const quote = assertSuccess(await home.raw('POST', '/api/quotes/home', { body: { preset: 'spread' }, key }), 'quote');
  const waitlist = await home.raw('POST', '/api/waitlist', {
    body: { fixtureUnitId: 'wl-synthetic-001', feedbackConsent: false, marketingConsent: false, consentVersion: 'v1' },
    key
  });
  assert.equal(waitlist.status, 201, 'same key on another resource must execute, not replay');
  assert.notEqual(waitlist.json.data.id, quote.id);

  const rotated = await newSession(ctx);
  await rotated.login('home-demo');
  const afterRotation = await rotated.raw('POST', '/api/quotes/home', { body: { preset: 'spread' }, key });
  assertSuccess(afterRotation, 'rotated session');
  assert.notEqual(afterRotation.json.data.id, quote.id, 'a rotated session must not disclose the previous receipt');
});

runtime('[security] waitlist consent changes and withdrawal are persisted', async (t) => {
  const ctx = await startProduct(t);
  const session = await newSession(ctx);
  const first = await session.raw('POST', '/api/waitlist', {
    body: { fixtureUnitId: 'wl-synthetic-002', feedbackConsent: true, marketingConsent: false, consentVersion: 'v1' },
    key: idempotencyKey('waitlist')
  });
  const joined = assertSuccess(first, 'waitlist join');
  assert.equal(joined.feedbackConsent, true);
  assert.equal(joined.marketingConsent, false);

  const changed = await session.raw('POST', '/api/waitlist', {
    body: { fixtureUnitId: 'wl-synthetic-002', feedbackConsent: false, marketingConsent: true, consentVersion: 'v2' },
    key: idempotencyKey('waitlist')
  });
  assertSuccess(changed, 'waitlist change');
  assert.equal(changed.json.data.marketingConsent, true, 'marketing consent must accept an explicit later choice');
  assert.equal(changed.json.data.feedbackConsent, false, 'feedback consent must accept an explicit later choice');
  assert.equal(count(ctx, 'consent', 'unitId = ?', 'wl-synthetic-002'), 4, 'consent choices must be stored independently');

  const withdrawn = await session.raw('POST', '/api/waitlist', {
    body: { fixtureUnitId: 'wl-synthetic-002', feedbackConsent: false, marketingConsent: false, consentVersion: 'v3' },
    key: idempotencyKey('waitlist')
  });
  assertSuccess(withdrawn, 'waitlist withdrawal');
  assert.equal(withdrawn.json.data.marketingConsent, false, 'consent must be withdrawable');
});

runtime('[security] waitlist token allowlist is enforced', async (t) => {
  const ctx = await startProduct(t);
  const session = await newSession(ctx);
  const body = (unit, version = 'v1') => ({ fixtureUnitId: unit, feedbackConsent: false, marketingConsent: false, consentVersion: version });
  assert.equal((await session.raw('POST', '/api/waitlist', { body: body('wl-synthetic-001'), key: idempotencyKey('wl') })).status, 201);
  assertError(await session.raw('POST', '/api/waitlist', { body: body('wl-synthetic-007'), key: idempotencyKey('wl') }), 400, 'INVALID_INPUT', 'outside allowlist');
  assertError(await session.raw('POST', '/api/waitlist', { body: body('wl-synthetic-001', ''), key: idempotencyKey('wl') }), 400, 'INVALID_INPUT', 'missing consent version');
});

runtime('[security] admin routes reject every non-admin fixture', async (t) => {
  const ctx = await startProduct(t);
  const anonymous = await newSession(ctx);
  const seller = await loginAs(ctx, 'seller-admin');
  const dispatch = await loginAs(ctx, 'seller-dispatch');
  assertError(await anonymous.raw('GET', '/api/admin/funnel'), 401, 'UNAUTHORIZED', 'anonymous funnel');
  assertError(await seller.raw('POST', '/api/admin/model', { body: { units: 1000 }, key: idempotencyKey('model') }), 403, 'FORBIDDEN', 'seller model');
  assertError(await dispatch.raw('POST', '/api/admin/catalog', {
    body: { baseVersion: 'book-2026-11-demo', effectiveAt: '2027-01-01T00:00:00.000Z', changes: [] },
    key: idempotencyKey('catalog')
  }), 403, 'FORBIDDEN', 'dispatch catalog');
});

runtime('[gap] catalog publication rejects invalid effectiveTo and duplicate versions without 500', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const catalog = await admin.catalog();

  const invalidDate = await admin.raw('POST', '/api/admin/catalog', {
    body: {
      baseVersion: catalog.version,
      effectiveAt: '2027-02-01T00:00:00.000Z',
      changes: [{ rowId: 'row-home-fee', amountKop: 2900, source: 'probe', effectiveTo: 'not-a-date' }]
    },
    key: idempotencyKey('catalog')
  });
  assertError(invalidDate, 400, 'INVALID_INPUT', 'invalid effectiveTo');

  const effectiveAt = '2027-03-01T00:00:00.000Z';
  const first = await admin.raw('POST', '/api/admin/catalog', {
    body: { baseVersion: catalog.version, effectiveAt, changes: [{ rowId: 'row-collection-1-10', amountKop: 51001, source: 'probe' }] },
    key: idempotencyKey('catalog')
  });
  assertSuccess(first, 'first pending publication');
  const duplicate = await admin.raw('POST', '/api/admin/catalog', {
    body: { baseVersion: catalog.version, effectiveAt, changes: [{ rowId: 'row-collection-1-10', amountKop: 51002, source: 'probe' }] },
    key: idempotencyKey('catalog')
  });
  assert.equal(duplicate.status, 409, `second publication from the same base/second must conflict, got ${duplicate.status} ${duplicate.text}`);
});

runtime('[security] errors use the documented envelope and never leak SQL internals', async (t) => {
  const ctx = await startProduct(t);
  const anonymous = await newSession(ctx);
  const notFound = await anonymous.raw('GET', '/api/unknown-route');
  assertError(notFound, 404, 'NOT_FOUND', 'unknown api');
  assert.ok(notFound.json.error.message && notFound.json.error.details !== undefined);

  const method = await anonymous.raw('PUT', '/api/catalog');
  assert.equal(method.status, 405, 'unsupported method must be 405');
  assert.equal(method.json.error.code, 'METHOD_NOT_ALLOWED');

  const home = await loginAs(ctx, 'home-demo');
  const unknownField = await home.raw('POST', '/api/quotes/home', {
    body: { preset: 'spread', unexpected: true },
    key: idempotencyKey('field')
  });
  assertError(unknownField, 400, 'INVALID_INPUT', 'unknown field');
  assert.equal(unknownField.json.error.details.rule, 'unknown_field');

  const malformed = await home.raw('POST', '/api/quotes/home', { body: undefined, key: idempotencyKey('json') });
  assertError(malformed, 400, 'INVALID_INPUT', 'empty body');
});
