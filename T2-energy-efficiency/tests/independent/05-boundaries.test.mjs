import test from 'node:test';
import assert from 'node:assert/strict';
import { login, request, startApp } from './harness.mjs';

test('unauthenticated and malformed requests fail closed with documented codes', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);

  const anonymous = await request(port, 'GET', '/today');
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.payload.error.code, 'session_required');

  const unknown = await request(port, 'GET', '/does-not-exist');
  assert.equal(unknown.status, 401, 'unauthenticated callers learn nothing about routes');

  const employee = await login(port, 'employee-n');
  const unknownAuthed = await request(port, 'GET', '/does-not-exist', { cookie: employee.cookie });
  assert.equal(unknownAuthed.status, 404);
  assert.equal(unknownAuthed.payload.error.code, 'not_found');

  const noCsrf = await request(port, 'POST', '/meters/m-n03-water/readings', {
    cookie: employee.cookie,
    body: { operationId: 'no-csrf', expectedVersion: 1, register: 'main', observedAt: '2026-12-01T09:00:00.000Z', value: '1001', unit: 'm3', source: 'manual', evidenceIds: [], supersedesId: null },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.payload.error.code, 'forbidden');

  const unknownField = await request(port, 'POST', '/meters/m-n03-water/readings', {
    cookie: employee.cookie,
    csrf: employee.csrf,
    body: { operationId: 'unknown-field', expectedVersion: 1, register: 'main', observedAt: '2026-12-01T09:00:00.000Z', value: '1001', unit: 'm3', source: 'manual', evidenceIds: [], supersedesId: null, role: 'regional' },
  });
  assert.equal(unknownField.status, 400);
  assert.equal(unknownField.payload.error.code, 'malformed_input');
  assert.equal(unknownField.payload.error.details.field, 'role');

  const malformed = await fetch(`http://127.0.0.1:${port}/api/meters/m-n03-water/readings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: employee.cookie, 'x-csrf-token': employee.csrf },
    body: '{ not json',
  });
  assert.equal(malformed.status, 400);

  const missingEnvelope = await request(port, 'POST', '/meters/m-n03-water/readings', {
    cookie: employee.cookie,
    csrf: employee.csrf,
    body: { register: 'main', observedAt: '2026-12-01T09:00:00.000Z', value: '1001', unit: 'm3', source: 'manual', evidenceIds: [], supersedesId: null },
  });
  assert.equal(missingEnvelope.status, 400);
});

test('session origin and login throttling are enforced before credentials are checked', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const crossOrigin = await request(port, 'POST', '/session', {
    body: { login: 'employee-n', password: 'balans-demo-7302' },
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(crossOrigin.status, 403);
  const sameOrigin = await request(port, 'POST', '/session', {
    body: { login: 'employee-n', password: 'balans-demo-7302' },
    headers: { origin: `http://127.0.0.1:${port}` },
  });
  assert.equal(sameOrigin.status, 200);

  const statuses = [];
  for (let i = 0; i < 6; i += 1) {
    const res = await request(port, 'POST', '/session', { body: { login: 'poster2-n', password: 'wrong-password' } });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.equal(statuses[5], 403, 'the sixth failed attempt inside the window must be throttled');
});

test('opaque cursors and dataset identifiers are validated, never surfaced as internal errors', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const regional = await login(port, 'regional-n');

  const malformedCursor = await request(port, 'GET', '/branches?limit=2&cursor=%40%40%40', { cookie: regional.cookie });
  assert.equal(malformedCursor.status, 400, `malformed cursor must be a client error, got ${malformedCursor.status} ${JSON.stringify(malformedCursor.payload)}`);

  const forgedCursor = await request(port, 'GET', '/branches?limit=2&cursor=eyJvZmZzZXQiOiJub3QtYS1udW1iZXIifQ', { cookie: regional.cookie });
  assert.ok([400, 409].includes(forgedCursor.status), `a cursor with a foreign payload must be rejected, got ${forgedCursor.status}`);

  const unknownDataset = await request(port, 'GET', '/evidence-replays/not-a-dataset', { cookie: regional.cookie });
  assert.ok([400, 404].includes(unknownDataset.status), `unknown replay dataset must be a client error, got ${unknownDataset.status} ${JSON.stringify(unknownDataset.payload)}`);

  const wrongKind = await request(port, 'POST', '/reports', {
    cookie: regional.cookie,
    csrf: regional.csrf,
    body: { operationId: 'bad-kind', expectedVersion: 0, context: {}, kind: 'nope', format: 'csv' },
  });
  assert.equal(wrongKind.status, 422);
  assert.equal(wrongKind.payload.error.details.field, 'kind');

  const wrongFormat = await request(port, 'POST', '/reports', {
    cookie: regional.cookie,
    csrf: regional.csrf,
    body: { operationId: 'bad-format', expectedVersion: 0, context: {}, kind: 'network', format: 'pdf' },
  });
  assert.equal(wrongFormat.status, 422);
  assert.equal(wrongFormat.payload.error.details.field, 'format');
});

test('branch draft input is schema-validated before it is persisted', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const manager = await login(port, 'manager-n');
  const res = await request(port, 'POST', '/branches', {
    cookie: manager.cookie,
    csrf: manager.csrf,
    body: {
      operationId: 'branch-invalid-types',
      expectedVersion: 0,
      region: 'north',
      typeVersionId: 'cv-branch-post-1',
      address: 'ул. Тестовая, 1',
      areaM2: 'not-a-number',
      floors: 0,
      hours: { mon: 'nine' },
      responsibleIds: ['u-nobody'],
      timeZone: 'Mars/Olympus',
      effectiveFrom: '2026-12-01',
      reason: 'negative input probe',
      name: 'ОПС Тест',
      climateBand: 'Dfb',
    },
  });
  assert.equal(
    res.status,
    422,
    `malformed area/hours/timezone must be rejected with 422 before persistence, got ${res.status} ${JSON.stringify(res.payload?.error || res.payload?.data?.result)}`,
  );
});
