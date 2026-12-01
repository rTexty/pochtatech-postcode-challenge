import test from 'node:test';
import assert from 'node:assert/strict';
import { auditEvents, login, mutate, request, startApp } from './harness.mjs';

test('forged role claims in body or headers never raise authority', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const employee = await login(port, 'employee-n');
  const branch = {
    region: 'north',
    typeVersionId: 'cv-branch-post-1',
    address: 'ул. Подделка, 1',
    areaM2: 100,
    floors: 1,
    hours: { mon: [{ from: '09:00', to: '18:00' }] },
    responsibleIds: [],
    timeZone: 'Europe/Moscow',
    effectiveFrom: '2026-12-01',
    reason: 'forged role probe',
    name: 'ОПС Подделка',
    climateBand: 'Dfb',
  };
  const forgedHeaders = await request(port, 'POST', '/branches', {
    cookie: employee.cookie,
    csrf: employee.csrf,
    body: { operationId: 'forged-headers', expectedVersion: 0, ...branch },
    headers: {
      'x-role': 'regional',
      'x-user-id': 'u-regional-n',
      'x-grants': 'branch.create,branch.publish,finance.post',
      authorization: 'Bearer fixture-token',
    },
  });
  assert.equal(forgedHeaders.status, 403);
  assert.equal(forgedHeaders.payload.error.code, 'forbidden');
  assert.equal(forgedHeaders.payload.error.details.capability, 'branch.create');

  const forgedCookie = await request(port, 'GET', '/today', { cookie: 'balance_sid=forged-token-value' });
  assert.equal(forgedCookie.status, 401);
});

test('separated duties: manager drafts a branch, regional publishes it, foreign scope cannot see it', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const manager = await login(port, 'manager-n');
  const regional = await login(port, 'regional-n');
  const employee = await login(port, 'employee-n');
  const south = await login(port, 'employee-s');

  const created = await mutate(port, manager, '/branches', {
    region: 'north',
    typeVersionId: 'cv-branch-post-1',
    address: 'ул. Новая, 7',
    areaM2: 120,
    floors: 1,
    hours: { mon: [{ from: '09:00', to: '18:00' }], tue: [{ from: '09:00', to: '18:00' }], wed: [], thu: [], fri: [], sat: [], sun: [] },
    responsibleIds: ['u-employee-n'],
    timeZone: 'Europe/Moscow',
    effectiveFrom: '2026-12-01',
    reason: 'new branch',
    name: 'ОПС Новая',
    climateBand: 'Dfb',
  }, 0, 'branch-create-ind');
  assert.equal(created.status, 200, JSON.stringify(created.payload));
  const { branchId, draftId } = created.payload.data.result;

  const managerPublish = await mutate(port, manager, `/branches/${branchId}/publish`, { draftId }, 1, 'branch-publish-manager');
  assert.equal(managerPublish.status, 403, 'the author of the draft must not publish it');

  const published = await mutate(port, regional, `/branches/${branchId}/publish`, { draftId }, 1, 'branch-publish-regional');
  assert.equal(published.status, 200, JSON.stringify(published.payload));
  assert.equal(published.payload.data.result.state, 'published');

  const read = await request(port, 'GET', `/branches/${branchId}`, { cookie: regional.cookie });
  assert.equal(read.status, 200);
  assert.equal(read.payload.data.current.state, 'published');
  assert.equal(read.payload.data.current.area_m2, '120');

  assert.equal((await request(port, 'GET', `/branches/${branchId}`, { cookie: employee.cookie })).status, 404);
  assert.equal((await request(port, 'GET', `/branches/${branchId}`, { cookie: south.cookie })).status, 404);
});

test('scoped existence is hidden and denials are audited with route and actor', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const employee = await login(port, 'employee-n');
  const south = await login(port, 'employee-s');
  const security = await login(port, 'security-n');

  assert.equal((await request(port, 'GET', '/branches/S-01', { cookie: employee.cookie })).status, 404);
  assert.equal((await request(port, 'GET', '/meters/m-n03-water/readings', { cookie: south.cookie })).status, 404);
  assert.equal((await request(port, 'GET', '/evidence/ev-branch-photo-n03', { cookie: south.cookie })).status, 404);
  assert.equal((await request(port, 'GET', '/evidence/ev-branch-photo-n03?download=1', { cookie: south.cookie })).status, 404);
  assert.equal((await request(port, 'GET', '/evidence/ev-branch-photo-n03', { cookie: employee.cookie })).status, 200);

  const audit = await auditEvents(port, security);
  assert.equal(audit.status, 200);
  const denied = audit.payload.data.items.filter((event) => event.type === 'access.denied');
  assert.ok(denied.length >= 4, 'each denied read appends a separate audit event');
  assert.ok(denied.some((event) => String(event.payload.attemptedRoute).includes('/branches/S-01')));
  assert.ok(denied.some((event) => String(event.payload.attemptedRoute).includes('/evidence/ev-branch-photo-n03')));
  assert.ok(denied.every((event) => !JSON.stringify(event.payload).includes('balance_sid')));
});

test('session revocation is immediate and a new session gets a fresh CSRF token', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const first = await login(port, 'employee-n');
  const second = await login(port, 'employee-n');
  assert.notEqual(first.csrf, second.csrf);
  const loggedOut = await request(port, 'DELETE', '/session', { cookie: first.cookie, csrf: first.csrf });
  assert.equal(loggedOut.status, 204);
  assert.equal((await request(port, 'GET', '/today', { cookie: first.cookie })).status, 401);
  assert.equal((await request(port, 'GET', '/today', { cookie: second.cookie })).status, 200);
});

test('an advertised capability must authorize its documented command', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const security = await login(port, 'security-n');
  assert.ok(
    security.session.capabilities.some((grant) => grant.capability === 'grant.manage'),
    'seed must advertise grant.manage for security-n',
  );
  const granted = await mutate(port, security, '/grants', {
    userId: 'u-manager-n',
    capability: 'visitors.write',
    scope: { region: 'north' },
    validTo: null,
    reason: 'delegated north visitor entry',
  }, 0, 'grant-delegate-ind');
  assert.equal(
    granted.status,
    200,
    `security-n advertises grant.manage but the delegated grant command returned ${granted.status}: ${JSON.stringify(granted.payload?.error)}`,
  );
  const grantId = granted.payload?.data?.result?.grantId;
  const revoked = await mutate(port, security, `/grants/${grantId}/revoke`, { reason: 'no longer needed' }, 0, 'grant-revoke-ind');
  assert.equal(revoked.status, 200, JSON.stringify(revoked.payload));
});

test('finance separation keeps propose, approve and post on distinct humans', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const maker = await login(port, 'maker-n');
  const checker = await login(port, 'checker-n');
  const created = await mutate(port, maker, '/adjustments', {
    invoiceLineId: 'il-P1-energy',
    payer: 'post',
    amountK: -1050,
    evidenceIds: ['ev-p1-debit'],
    reason: 'separation probe',
    reversesEntryId: 'en-p1-credit',
  }, 0, 'adj-sep-ind');
  assert.equal(created.status, 200, JSON.stringify(created.payload));
  const adjustmentId = created.payload.data.result.adjustmentId;
  const selfApprove = await mutate(port, maker, `/adjustments/${adjustmentId}/approve`, { evidenceIds: [], reason: 'self' }, 1, 'adj-sep-self');
  assert.equal(selfApprove.status, 403, 'the proposer holds no approve grant');
  const proposeByChecker = await request(port, 'POST', '/adjustments', {
    cookie: checker.cookie,
    csrf: checker.csrf,
    body: { operationId: 'adj-sep-checker', expectedVersion: 0, invoiceLineId: 'il-P1-energy', payer: 'post', amountK: -1050, evidenceIds: [], reason: 'x', reversesEntryId: 'en-p1-credit' },
  });
  assert.equal(proposeByChecker.status, 403, 'the approver holds no propose grant');
  const approved = await mutate(port, checker, `/adjustments/${adjustmentId}/approve`, { evidenceIds: [], reason: 'independent check' }, 1, 'adj-sep-approve');
  assert.equal(approved.status, 200, JSON.stringify(approved.payload));
});
