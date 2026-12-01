import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { login, mutate, rawRequest, startTestApp } from './helpers.js';

const contract = JSON.parse(fs.readFileSync(new URL('../docs/balance/core-api.json', import.meta.url), 'utf8'));
const operations = contract.operations;
const byId = new Map(operations.map((operation) => [operation.id, operation]));

function concretePath(operation) {
  return operation.path.replace(/:([A-Za-z]+)/g, (_, name) => operation.probe?.path?.[name] ?? 'x');
}

function probeBody(operation) {
  if (operation.probe?.body !== undefined) return operation.probe.body;
  return operation.method === 'GET' ? undefined : {};
}

function withQuery(path, query) {
  const entries = Object.entries(query ?? {}).filter(([, value]) => value !== undefined);
  return entries.length ? `${path}?${new URLSearchParams(entries).toString()}` : path;
}

function dataOfResult(operation, payload) {
  if (operation.resultAt === 'data.result') return payload.data.result;
  return payload.data;
}

function assertDocumentedKeys(operation, value) {
  if (operation.result.type === 'array') {
    assert.ok(Array.isArray(value), `${operation.id}: expected an array`);
    return;
  }
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${operation.id}: expected an object`);
  for (const key of Object.keys(operation.result)) {
    assert.ok(Object.hasOwn(value, key), `${operation.id}: documented result field ${key} is missing`);
  }
}

test('the contract is internally consistent and covers only real core routes', () => {
  assert.ok(operations.length >= 70, `expected the full legacy surface, got ${operations.length}`);
  const identities = new Set();
  for (const operation of operations) {
    const identity = `${operation.method} ${operation.path}`;
    assert.ok(!identities.has(identity), `duplicate operation ${identity}`);
    identities.add(identity);
    assert.ok(!operation.path.startsWith('/balance'), `${operation.id} is an extension stream route`);
    assert.ok(['session', 'public'].includes(operation.auth), `${operation.id}: invalid auth`);
    assert.ok(['data', 'data.result', 'none'].includes(operation.resultAt), `${operation.id}: invalid resultAt`);
    assert.ok(Array.isArray(operation.errors) && operation.errors.length, `${operation.id}: errors required`);
    if (operation.method !== 'GET') {
      assert.equal(operation.csrf, operation.id !== 'session.login', `${operation.id}: CSRF flag`);
    }
    for (const [field, spec] of Object.entries(operation.body ?? {})) {
      assert.ok(spec && typeof spec.type === 'string', `${operation.id}.body.${field}: type required`);
    }
    for (const [field, spec] of Object.entries(operation.query ?? {})) {
      assert.ok(spec && typeof spec.type === 'string', `${operation.id}.query.${field}: type required`);
    }
    if (operation.example?.actor) assert.ok(['it-n', 'manager-n', 'ops-n', 'regional-n', 'security-n', 'employee-n', 'maker-n', 'checker-n', 'poster-n', 'hr-n'].includes(operation.example.actor));
  }
  assert.deepEqual(operations.filter((operation) => operation.auth === 'public').map((operation) => operation.id).sort(),
    ['demo-context', 'session.login']);
  const expectedRoutes = [
    'POST /session', 'GET /session', 'DELETE /session', 'GET /demo-context',
    'GET /brief', 'POST /report-query', 'GET /reports-saved', 'POST /reports-saved', 'GET /today',
    'GET /branches', 'GET /branches/:id', 'POST /branches', 'POST /branches/:id/version',
    'POST /branches/:id/publish', 'POST /branches/:id/visitors',
    'POST /evidence', 'POST /evidence/:id/attest', 'GET /evidence/:id', 'GET /evidence/:id/download',
    'POST /meters', 'GET /meters/:id/segments', 'POST /meters/:id/retire', 'POST /meters/:id/segments',
    'GET /meters/:id/readings', 'POST /meters/:id/preview', 'POST /meters/:id/readings',
    'POST /imports', 'GET /imports/:id', 'POST /imports/:id/commit',
    'POST /accounts', 'GET /accounts', 'GET /accounts/:id', 'GET /accounts/:id/invoices', 'POST /accounts/:id/invoices',
    'GET /settlement-groups/:id', 'GET /invoices/:id',
    'POST /accounts/:id/terms', 'POST /accounts/:id/terms/publish', 'GET /accounts/:id/terms',
    'GET /accounts/:id/tariffs', 'GET /accounts/:id/compare',
    'POST /adjustments', 'GET /adjustments/:id', 'POST /adjustments/:id/approve',
    'POST /adjustments/:id/post', 'POST /adjustments/:id/action',
    'POST /cases', 'GET /cases/:id', 'POST /cases/:id/action', 'GET /cases/:id/referrals/:referralId',
    'POST /explain',
    'POST /work', 'GET /work', 'GET /work/:id', 'POST /work/:id/measurement', 'POST /work/:id/action',
    'GET /work-options', 'GET /workload', 'GET /triage',
    'GET /network', 'GET /evidence-replays/:dataset',
    'GET /config', 'POST /config', 'POST /config/:id/action',
    'GET /equipment', 'POST /equipment',
    'POST /reports', 'GET /reports/:id', 'GET /reports/:id/download',
    'POST /demo/clock', 'GET /audit', 'GET /grants', 'POST /grants', 'POST /grants/:id/revoke',
  ];
  assert.deepEqual([...identities].sort(), [...expectedRoutes].sort(),
    'the contract must cover every legacy core route exactly once');
  assert.ok(contract.excluded.some((line) => line.includes('/api/balance/')));
  assert.equal(byId.get('accounts.create').method, 'POST');
  assert.equal(byId.get('accounts.create').grant, 'account.create');
});

test('every documented route is reachable and no imaginary route exists', async (t) => {
  const { port } = await startTestApp(t, { seedScale: 0 });
  const session = await login(port, 'it-n');
  for (const operation of operations) {
    if (operation.id === 'session.login') {
      const res = await rawRequest(port, 'POST', '/session', { body: { login: 'it-n', password: 'balans-demo-7302' } });
      assert.equal(res.status, 200);
      assertDocumentedKeys(operation, res.payload.data);
      continue;
    }
    if (operation.id === 'demo-context') {
      const res = await rawRequest(port, 'GET', '/demo-context');
      assert.equal(res.status, 200);
      assertDocumentedKeys(operation, res.payload.data);
      continue;
    }
    if (operation.id === 'session.logout') {
      const throwaway = await login(port, 'it-n');
      const res = await rawRequest(port, 'DELETE', '/session', { cookie: throwaway.cookie, csrf: throwaway.csrf });
      assert.equal(res.status, 204);
      continue;
    }
    const res = await rawRequest(port, operation.method, withQuery(concretePath(operation), operation.probe?.query), {
      cookie: session.cookie,
      csrf: operation.csrf ? session.csrf : null,
      body: probeBody(operation),
    });
    const unknown = res.status === 404 && res.payload?.error?.message === 'unknown route';
    assert.equal(unknown, false, `${operation.id} (${operation.method} ${operation.path}) is not routed: ${JSON.stringify(res.payload)}`);
  }

  const fake = await rawRequest(port, 'GET', '/not-a-real-route', { cookie: session.cookie });
  assert.equal(fake.status, 404);
  assert.equal(fake.payload.error.message, 'unknown route');
  const fakePost = await rawRequest(port, 'POST', '/not-a-real-route', { cookie: session.cookie, csrf: session.csrf, body: {} });
  assert.equal(fakePost.status, 404);
  assert.equal(fakePost.payload.error.message, 'unknown route');

  for (const operation of operations.filter((item) => item.auth === 'session').slice(0, 12)) {
    const res = await rawRequest(port, operation.method, concretePath(operation), { body: probeBody(operation) });
    assert.equal(res.status, 401, `${operation.id} must require a session`);
  }
});

test('documented results match successful responses for the representative surface', async (t) => {
  const { port } = await startTestApp(t, { seedScale: 0 });
  const users = Object.fromEntries(await Promise.all(
    ['it-n', 'manager-n', 'ops-n', 'regional-n', 'security-n', 'hr-n', 'employee-n', 'maker-n']
      .map(async (name) => [name, await login(port, name)]),
  ));
  const probes = [
    { id: 'today', user: 'employee-n' },
    { id: 'brief', user: 'manager-n' },
    { id: 'branches.list', user: 'manager-n' },
    { id: 'config.list', user: 'it-n' },
    { id: 'equipment.list', user: 'it-n' },
    { id: 'reports-saved.list', user: 'it-n' },
    { id: 'work-options', user: 'manager-n' },
    { id: 'network', user: 'regional-n', query: { resource: 'electricity', periodFrom: '2026-11-01', periodTo: '2026-12-01', compareFrom: '2026-10-01', compareTo: '2026-11-01' } },
    { id: 'grants.list', user: 'security-n' },
    { id: 'audit.list', user: 'security-n' },
    { id: 'triage', user: 'regional-n' },
    { id: 'workload', user: 'hr-n' },
    { id: 'meters.readings.list', user: 'ops-n', path: { id: 'm-n03-water' } },
    { id: 'accounts.list', user: 'maker-n' },
    { id: 'accounts.get', user: 'maker-n', path: { id: 'P1' } },
    { id: 'accounts.invoices.list', user: 'maker-n', path: { id: 'P1' } },
  ];
  for (const probe of probes) {
    const operation = byId.get(probe.id);
    assert.ok(operation, `missing contract operation ${probe.id}`);
    const path = operation.path.replace(/:([A-Za-z]+)/g, (_, name) => probe.path?.[name] ?? operation.probe?.path?.[name] ?? 'x');
    const res = await rawRequest(port, operation.method, withQuery(path, probe.query), {
      cookie: users[probe.user].cookie,
      csrf: operation.csrf ? users[probe.user].csrf : null,
      body: probe.body,
    });
    assert.equal(res.status, 200, `${probe.id}: ${JSON.stringify(res.payload)}`);
    assertDocumentedKeys(operation, dataOfResult(operation, res.payload));
  }
});

test('the new accounts.create route is typed, scoped and rejects malformed input', async (t) => {
  const { port } = await startTestApp(t, { seedScale: 0 });
  const ops = await login(port, 'ops-n');
  const manager = await login(port, 'manager-n');
  const created = await mutate(port, ops, '/accounts', {
    facilityId: 'N-03', resource: 'water', supplier: 'Водоканал', contract: 'Д-2026/17',
  });
  assert.equal(created.status, 200);
  const accountId = created.payload.data.result.accountId;
  assert.equal(typeof accountId, 'string');
  assert.deepEqual(Object.keys(created.payload.data.result), ['accountId']);

  const read = await rawRequest(port, 'GET', `/accounts/${accountId}`, { cookie: ops.cookie });
  assert.equal(read.status, 200);
  assert.equal(read.payload.data.id, accountId);
  assert.equal(read.payload.data.resource, 'water');
  assert.equal(read.payload.data.facility_id, 'N-03');

  const missingSupplier = await mutate(port, ops, '/accounts', { facilityId: 'N-03', resource: 'water', contract: 'C-1' });
  assert.equal(missingSupplier.status, 422);
  const unknownField = await mutate(port, ops, '/accounts', {
    facilityId: 'N-03', resource: 'water', supplier: 'S', contract: 'C', region: 'south',
  });
  assert.equal(unknownField.status, 400);
  const staleVersion = await mutate(port, ops, '/accounts', {
    facilityId: 'N-03', resource: 'water', supplier: 'S', contract: 'C',
  }, 1);
  assert.equal(staleVersion.status, 409);
  const noGrant = await mutate(port, manager, '/accounts', {
    facilityId: 'N-03', resource: 'water', supplier: 'S', contract: 'C',
  });
  assert.equal(noGrant.status, 403);
});

test('CSRF is enforced on documented mutation and query operations', async (t) => {
  const { port } = await startTestApp(t, { seedScale: 0 });
  const it = await login(port, 'it-n');
  const cases = [
    ['POST', '/config', { operationId: 'csrf-config', expectedVersion: 0 }],
    ['POST', '/demo/clock', { operationId: 'csrf-clock', expectedVersion: 0, now: '2026-12-06T00:00:00.000Z' }],
    ['POST', '/reports-saved', { title: 'x', reportState: {} }],
    ['POST', '/explain', {}],
  ];
  for (const [method, path, body] of cases) {
    const res = await rawRequest(port, method, path, { cookie: it.cookie, body });
    assert.equal(res.status, 403, `${method} ${path} must require CSRF`);
    assert.equal(res.payload.error.code, 'forbidden');
  }
});
