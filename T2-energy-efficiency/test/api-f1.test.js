import test from 'node:test';
import assert from 'node:assert/strict';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';

test('session login, CSRF, logout and scoped 404 denial audit', async (t) => {
  const { port } = await startTestApp(t);
  const bad = await rawRequest(port, 'POST', '/session', { body: { login: 'employee-n', password: 'wrong' } });
  assert.equal(bad.status, 401);
  const employee = await login(port, 'employee-n');
  assert.equal(employee.session.userId, 'u-employee-n');
  assert.ok(employee.session.capabilities.some((g) => g.capability === 'reading.submit'));
  const noCsrf = await rawRequest(port, 'POST', '/meters/m-n03-water/preview', {
    cookie: employee.cookie,
    body: { operationId: 'csrf-check', expectedVersion: 1, register: 'main', observedAt: '2026-12-01T09:00:00.000Z', value: '1010', unit: 'm3', source: 'manual', evidenceIds: [], supersedesId: null },
  });
  assert.equal(noCsrf.status, 403);
  const cross = await rawRequest(port, 'GET', '/branches/S-01', { cookie: employee.cookie });
  assert.equal(cross.status, 404);
  const security = await login(port, 'security-n');
  const audit = dataOf(await rawRequest(port, 'GET', '/audit', { cookie: security.cookie }));
  assert.ok(audit.items.some((e) => e.type === 'access.denied' && String(e.payload.attemptedRoute).includes('/branches/S-01')));
  const out = await rawRequest(port, 'DELETE', '/session', { cookie: employee.cookie, csrf: employee.csrf });
  assert.equal(out.status, 204);
  const after = await rawRequest(port, 'GET', '/today', { cookie: employee.cookie });
  assert.equal(after.status, 401);
});

test('invoice replay reproduces F1 billed/replayed amounts and payer allocation', async (t) => {
  const { port } = await startTestApp(t);
  const poster = await login(port, 'poster-n');
  const inv = dataOf(await rawRequest(port, 'GET', '/invoices/inv-P1-202611', { cookie: poster.cookie }));
  assert.equal(inv.billedK, 61000);
  assert.equal(inv.replayedK, 57600);
  assert.equal(inv.reproductionState, 'replayed');
  assert.equal(inv.allocations.billed.post, 45750);
  assert.equal(inv.allocations.replayed.post, 43200);
  assert.equal(inv.allocations.billed.landlord, 15250);
  assert.equal(inv.allocations.replayed.landlord, 14400);
});

test('binding F1 post slice: exact receipt, replay idempotence, distinct actors and no second event', async (t) => {
  const { port, app } = await startTestApp(t);
  const poster = await login(port, 'poster-n');
  const poster2 = await login(port, 'poster2-n');
  const body = { approvalId: 'ap-p1-rev-01', settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' };
  const first = await mutate(port, poster, '/adjustments/p1-rev-01/post', body, 2, 'f1-post-p1-postal-rev-01');
  assert.equal(first.status, 200, JSON.stringify(first.payload));
  assert.deepEqual(first.payload.data, {
    operationId: 'f1-post-p1-postal-rev-01',
    entityId: 'p1-rev-01',
    version: 3,
    result: { entryId: 'en-p1-debit', payer: 'post', amountK: -1050, settledK: 1500, costK: 400, netK: 1100 },
    eventIds: ['evt-p1-debit'],
  });
  const count = app.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE type='settlement.reversed' AND entity_id='p1-rev-01'`).get().n;
  assert.equal(count, 1);
  const replayed = await mutate(port, poster2, '/adjustments/p1-rev-01/post', body, 2, 'f1-post-p1-postal-rev-01');
  assert.equal(replayed.status, 200);
  assert.deepEqual(replayed.payload.data, first.payload.data);
  const countAfter = app.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE type='settlement.reversed' AND entity_id='p1-rev-01'`).get().n;
  assert.equal(countAfter, 1);
  const conflicting = await mutate(port, poster, '/adjustments/p1-rev-01/post', { ...body, documentLineKey: '2' }, 2, 'f1-post-p1-postal-rev-01');
  assert.equal(conflicting.status, 409);
  assert.equal(conflicting.payload.error.code, 'idempotency_conflict');
  const fresh = await mutate(port, poster, '/adjustments/p1-rev-01/post', body, 3, 'f1-post-fresh-attempt');
  assert.equal(fresh.status, 409);
  assert.equal(app.db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE id='en-p1-debit'`).get().n, 1);
});

test('concurrent attempts to reverse the same capped credit leave exactly one immutable reversal', async (t) => {
  const { port, app } = await startTestApp(t);
  const poster = await login(port, 'poster-n');
  const poster2 = await login(port, 'poster2-n');
  const body = { approvalId: 'ap-p1-rev-01', settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' };
  const [a, b] = await Promise.all([
    mutate(port, poster, '/adjustments/p1-rev-01/post', body, 2, 'f1-race-a'),
    mutate(port, poster2, '/adjustments/p1-rev-01/post', body, 2, 'f1-race-b'),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  assert.equal(app.db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE invoice_line_id='il-P1-energy' AND amount_k=-1050`).get().n, 1);
});

test('F2 seeded payer reversals reconcile across account ledgers', async (t) => {
  const { port } = await startTestApp(t);
  const poster = await login(port, 'poster-n');
  for (const [invoice, line, postNet, landlordNet] of [
    ['inv-P2-202611', 'il-P2-energy', 1500, 850],
    ['inv-P3-202611', 'il-P3-energy', 2550, 500],
  ]) {
    const inv = dataOf(await rawRequest(port, 'GET', `/invoices/${invoice}`, { cookie: poster.cookie }));
    const entries = inv.entries.filter((e) => e.invoiceLineId === line);
    const sum = (payer) => entries.filter((e) => e.payer === payer).reduce((s, e) => s + e.amountK, 0);
    assert.equal(sum('post'), postNet);
    assert.equal(sum('landlord'), landlordNet);
  }
  const p4 = dataOf(await rawRequest(port, 'GET', '/invoices/inv-P4-202611', { cookie: poster.cookie }));
  assert.equal(p4.billedK, 61000);
  assert.equal(p4.replayedK, 61000);
  assert.equal(p4.allocations.billed.post ?? 0, 0);
  assert.equal(p4.allocations.billed.landlord, 61000);
});
