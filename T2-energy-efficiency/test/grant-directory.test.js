import assert from 'node:assert/strict';
import test from 'node:test';
import { grantsPanel } from '../public/terms-desk.js';
import { scopedGrant } from '../public/interface-data.js';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';

const read = (port, auth, path) => rawRequest(port, 'GET', path, auth);
const search = '/grants?actor=maker-n&capability=finance.propose&accountId=P1';
const financeAccounts = ['P1', 'P2', 'P3', 'P4', 'OCT-1'];

test('security desk discovers and revokes the seeded finance grant before F1 posts', async (t) => {
  const { app, port } = await startTestApp(t);
  const [security, maker, poster, foreign] = await Promise.all(
    ['security-n', 'maker-n', 'poster-n', 'employee-s'].map((name) => login(port, name)));
  const proposal = { invoiceLineId: 'il-P1-energy', payer: 'post', amountK: -1050,
    evidenceIds: ['ev-p1-debit'], reason: 'Maker authority regression', reversesEntryId: 'en-p1-credit' };
  const propose = (key) => mutate(port, maker, '/adjustments', proposal, 0, key);
  assert.equal((await propose('pf-01-maker-replay')).status, 200);
  const ledger = () => app.db.prepare('SELECT * FROM entries ORDER BY id').all();
  const before = ledger();

  const { items } = dataOf(await read(port, security, search));
  assert.equal(items.length, 1);
  const [grant] = items;
  assert.equal(grant.userId, 'u-maker-n');
  assert.equal(grant.login, 'maker-n');
  assert.equal(grant.capability, 'finance.propose');
  assert.equal(grant.region, 'north');
  assert.deepEqual(grant.scope, { accounts: financeAccounts });
  assert.equal(dataOf(await read(port, security, search.replace('maker-n', 'u-maker-n'))).total, 1);
  assert.equal((await read(port, foreign, search)).status, 403);

  assert.equal((await fetch('http://127.0.0.1:' + port + security.session.landing)).status, 200);
  const session = { ...security.session, region: 'north' };
  const bound = new Map();
  let searchRoute;
  let auditRoute;
  const panel = (params = new URLSearchParams()) => grantsPanel({
    session, has: (cap, scope) => scopedGrant(session, cap, scope),
    esc: String, params,
    api: async (path) => dataOf(await read(port, security, path)), table: () => '',
    field: (label, key, value, options) => options?.options?.map(([, text]) => text).join('\n') ?? label,
    bindForm: (selector, handler) => bound.set(selector, handler),
    navTo: (route) => { searchRoute = route; },
    mutate: async (...args) => dataOf(await mutate(port, security, ...args)),
    refresh: (_message, _receipt, route) => { auditRoute = route; },
  });
  (await panel()).bind();
  await bound.get('#grantSearch')({ actor: 'maker-n', capability: 'finance.propose', accountId: 'P1' });
  assert.equal(searchRoute, search.replace('/grants', '/audit'));
  const { html, bind } = await panel(new URLSearchParams(searchRoute.split('?')[1]));
  assert.match(html, /maker-n.*finance\.propose.*Север.*P1, P2, P3, P4, OCT-1/);
  bind();
  const revokePath = '/grants/' + grant.id + '/revoke';
  const reason = 'Maker no longer authorized';
  assert.equal((await mutate(port, foreign, revokePath, { reason }, grant.version)).status, 403);
  await bound.get('#grantRevoke')({ grantId: grant.id, reason });
  assert.equal(auditRoute, '/audit?entityId=' + grant.id);
  const event = dataOf(await read(port, security, auditRoute)).items.find((row) => row.type === 'grant.changed');
  assert.equal(event.actorId, 'u-security-n');
  assert.deepEqual(event.scope, grant.scope);
  assert.deepEqual(event.payload, { action: 'revoke', userId: 'u-maker-n', capability: 'finance.propose', reason });
  assert.equal(dataOf(await read(port, security, search)).total, 0);
  assert.equal((await propose('pf-01-maker-fresh')).status, 403);
  assert.equal((await propose('pf-01-maker-replay')).status, 403);
  const post = await mutate(port, poster, '/adjustments/p1-rev-01/post', {
    approvalId: 'ap-p1-rev-01', settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1',
  }, 2, 'pf-01-stale-post');
  assert.equal(post.status, 409);
  assert.match(JSON.stringify(post.payload.error), /maker authority is stale/);
  assert.deepEqual(ledger(), before);
});

test('grant lookup, revoke and audit honor live account, payer and region coverage', async (t) => {
  const { app, port } = await startTestApp(t);
  const security = await login(port, 'security-n');
  const db = app.db;
  db.exec(`INSERT INTO accounts SELECT 'S-ACCOUNT','S-01',resource,supplier,contract,state,version,created_at
    FROM accounts WHERE id='P1'`);
  const insert = db.prepare(`INSERT INTO grants
    (id,user_id,capability,scope_json,valid_from,valid_to,revoked_at,created_by,created_at,seq)
    VALUES (?,?,'finance.propose',?,'2026-01-01T00:00:00.000Z',?,?,'seed','2026-01-01T00:00:00.000Z',1)`);
  const fixture = (id, scope, user = 'u-maker-n', validTo = null, revokedAt = null) =>
    insert.run(id, user, JSON.stringify(scope), validTo, revokedAt);
  const p1 = { accountId: 'P1', payer: 'post' };
  fixture('pf-01-compatible', p1);
  fixture('pf-01-array', { accounts: ['P1'], payer: 'post' });
  fixture('pf-01-landlord', { ...p1, payer: 'landlord' });
  fixture('pf-01-p2', { ...p1, accountId: 'P2' });
  fixture('pf-01-foreign-actor', p1, 'u-employee-s');
  fixture('pf-01-mixed-regions', { region: 'north', accounts: ['P1', 'S-ACCOUNT'], payer: 'post' });
  fixture('pf-01-foreign-account', { ...p1, region: 'north', accountId: 'S-ACCOUNT' });
  const past = '2026-01-02T00:00:00.000Z';
  fixture('pf-01-expired', p1, 'u-maker-n', past);
  fixture('pf-01-revoked', p1, 'u-maker-n', null, past);

  const revoke = (id, key) => mutate(port, security, '/grants/' + id + '/revoke', { reason: 'Scoped revoke' }, 1, key);
  const broad = dataOf(await read(port, security, '/grants?capability=finance.propose')).items;
  for (const id of ['pf-01-mixed-regions', 'pf-01-foreign-account', 'pf-01-foreign-actor']) {
    assert.ok(!broad.some((row) => row.id === id), id);
    assert.equal((await revoke(id)).status, 403, id);
  }
  const facilityScope = { region: 'north', facilityId: ['N-03', 'N-05'] };
  fixture('pf-01-facilities', facilityScope);
  const facilityGrant = dataOf(await revoke('pf-01-facilities'));
  const facilityAudit = dataOf(await read(port, security, '/audit?entityId=pf-01-facilities'));
  assert.deepEqual(facilityAudit.items.map(({ id, scope }) => ({ id, scope })),
    [{ id: facilityGrant.eventIds[0], scope: facilityScope }]);
  const issue = (capability) => mutate(port, security, '/grants', {
    capability, userId: 'u-security-n', scope: { region: 'north' }, reason: 'Escalation probe',
  });
  for (const capability of ['finance.propose', 'accounts.read', 'export']) {
    assert.equal((await issue(capability)).status, 403);
  }
  db.prepare("UPDATE grants SET scope_json=? WHERE user_id='u-security-n' AND capability='grant.manage'")
    .run(JSON.stringify({ region: 'north', accounts: ['P1', 'S-ACCOUNT'], payer: 'post' }));
  const list = search + '&payer=post&limit=1';
  const first = dataOf(await read(port, security, list));
  assert.equal(first.total, 2);
  assert.equal(first.items[0].id, 'pf-01-array');
  assert.ok(first.nextCursor);
  const next = list + '&cursor=' + encodeURIComponent(first.nextCursor);
  assert.equal(dataOf(await read(port, security, next)).items[0].id, 'pf-01-compatible');
  assert.equal((await read(port, security, next.replace('payer=post', 'payer=landlord'))).status, 400);
  assert.equal(dataOf(await read(port, security, search.replace('P1', 'S-ACCOUNT'))).total, 0);
  for (const id of ['pf-01-landlord', 'pf-01-p2', 'pf-01-mixed-regions', 'pf-01-foreign-account']) {
    assert.equal((await revoke(id)).status, 403, id);
  }
  assert.equal((await revoke('pf-01-expired')).status, 409);
  assert.equal((await issue('visitors.write')).status, 403);
  const receipt = dataOf(await revoke('pf-01-compatible', 'pf-01-allowed'));
  assert.deepEqual(dataOf(await revoke('pf-01-compatible', 'pf-01-allowed')), receipt);
  assert.equal((await read(port, security, next)).status, 400);
  const audit = '/audit?entityId=pf-01-compatible';
  assert.deepEqual(dataOf(await read(port, security, audit)).items.map((row) => row.id), receipt.eventIds);
  db.prepare("UPDATE grants SET scope_json=? WHERE user_id='u-security-n' AND capability='grant.manage'")
    .run(JSON.stringify({ region: 'north', accountId: 'P2', payer: 'post' }));
  assert.equal((await revoke('pf-01-compatible', 'pf-01-allowed')).status, 403);
  assert.deepEqual(dataOf(await read(port, security, audit)).items, []);
});
