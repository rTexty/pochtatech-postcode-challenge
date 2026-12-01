import { inProcess, request as dispatch } from './dispatch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalize, digestCanonical, normalizeIdentifier } from '../src/canonical.js';
import { parseIndexExpression, pointInRanges, matchPlanRows } from '../src/routing.js';
import { createApp } from '../src/server.js';
import { exportAudit, verifyAuditObject } from '../src/audit.js';
import { one } from '../src/db.js';

test('canonical JSON recursively sorts keys and rejects fractional numbers', () => {
  assert.equal(canonicalize({ z: 1, a: { d: 2, b: [3, { c: 4 }] } }), '{"a":{"b":[3,{"c":4}],"d":2},"z":1}');
  assert.equal(digestCanonical({ b: 1, a: 2 }), digestCanonical({ a: 2, b: 1 }));
  assert.throws(() => canonicalize({ bad: 1.2 }), /safe integer/);
});

test('identifier normalization trims edges but preserves case, zeros and inner characters', () => {
  assert.equal(normalizeIdentifier('  00AB/cd-EF  '), '00AB/cd-EF');
  assert.notEqual(normalizeIdentifier('ab'), normalizeIdentifier('AB'));
});

test('index expressions are strict inclusive six-digit ranges', () => {
  assert.deepEqual(parseIndexExpression('100000'), [{ lo: 100000, hi: 100000, raw: '100000' }]);
  assert.deepEqual(parseIndexExpression('100000..100002'), [{ lo: 100000, hi: 100002, raw: '100000..100002' }]);
  assert.throws(() => parseIndexExpression('2..1'));
  assert.throws(() => parseIndexExpression(''));
  assert.throws(() => parseIndexExpression('abc'));
  assert.equal(pointInRanges('100000', [{ lo: 100000, hi: 100000 }]), true);
  assert.equal(pointInRanges('0100000', [{ lo: 100000, hi: 100000 }]), false);
});

test('country 643 does not match 1643 and blank-country rows remain ambiguity-relevant', () => {
  const rows = [
    { office: '114000', class: 'Внутренняя', kind: 'K', category: 'C', grade: 'G', method: 'M', countries: ['643'], ranges: [{ lo: 100000, hi: 100000 }], containerDir: 'A', waybillDir: 'a' },
    { office: '114000', class: 'Внутренняя', kind: 'K', category: 'C', grade: 'G', method: 'M', countries: [], ranges: [{ lo: 100000, hi: 100000 }], containerDir: 'B', waybillDir: 'b' },
  ];
  const facts = { office: '114000', class: 'Внутренняя', kind: 'K', category: 'C', grade: 'G', method: 'M', country: '643', destinationIndex: '100000' };
  const matched = matchPlanRows(rows, facts);
  assert.equal(matched.pairs.length, 2);
  assert.equal(matched.countryUnproven, true);
  const wrong = matchPlanRows(rows, { ...facts, country: '1643' });
  assert.equal(wrong.pairs.length, 1);
  assert.equal(wrong.pairs[0].containerDir, 'B');
});

async function startFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smena-test-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const app = await createApp({ dbPath, datasetKey: 'sample' });
  if (!inProcess) await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address()?.port ?? 7301}`;
  t.after(async () => {
    if (!inProcess) await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function request(pathname, { method = 'GET', body = null, session = null, csrf = true } = {}) {
    const headers = {};
    if (body !== null) headers['content-type'] = 'application/json';
    if (session) {
      headers.cookie = `sid=${session.sid}`;
      if (csrf) headers['x-csrf-token'] = session.csrfToken;
    }
    const res = await dispatch(app, `${base}${pathname}`, { method, headers, body: body === null ? null : JSON.stringify(body) });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
  }
  async function login(username) {
    const res = await request('/login', { method: 'POST', body: { username, password: `${username}-demo` } });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie') ?? '';
    const sid = cookie.match(/sid=([^;]+)/)?.[1];
    assert.ok(sid);
    return { sid, ...res.body.data };
  }
  async function cmd(session, type, args, expected = {}, commandId = crypto.randomUUID()) {
    const shift = (await request('/shift', { session })).body.data;
    const body = { type, commandId, batchId: shift.batchId, expected: { batchRevision: shift.revision, ...expected }, args };
    return { response: await request('/cmd', { method: 'POST', body, session }), body, shift };
  }
  return { app, base, request, login, cmd };
}

test('HTTP auth, CSRF, scan fixture, idempotency, placement, duplicate scan and lease expiry', async (t) => {
  const fx = await startFixture(t);
  assert.equal((await fx.request('/shift')).status, 401);
  const operator = await fx.login('operator');
  const noCsrf = await fx.request('/cmd', { method: 'POST', body: { type: 'scan', commandId: 'x', batchId: 'x', expected: {}, args: {} }, session: operator, csrf: false });
  assert.equal(noCsrf.status, 403);

  const scan1 = await fx.cmd(operator, 'scan', { identifier: ' DEMO-01 ', mode: 'wedge' }, {}, 'cmd-scan-1');
  assert.equal(scan1.response.status, 200);
  const result = scan1.response.body.data.result;
  assert.equal(result.outcome, 'certified');
  assert.equal(result.item.itemId, 'I:DEMO-01');
  assert.equal(result.item.legRevision, 1);
  assert.equal(result.decision.binIds.length, 1);
  assert.match(result.decision.chosenBinId, /:B04$/);
  assert.equal(result.decision.dependencies.binRevisions[0].allocationEpoch, 2);
  assert.ok(Date.parse(result.decision.leaseUntil) > Date.parse(scan1.shift.clockAt));

  const replay = await fx.cmd(operator, 'scan', { identifier: ' DEMO-01 ', mode: 'wedge' }, {}, 'cmd-scan-1');
  assert.equal(replay.response.status, 200);
  assert.equal(replay.response.body.data.eventSeq, scan1.response.body.data.eventSeq);
  const changed = await fx.cmd(operator, 'scan', { identifier: 'DEMO-02', mode: 'wedge' }, {}, 'cmd-scan-1');
  assert.equal(changed.response.status, 409);
  assert.equal(changed.response.body.error.code, 'KEY_REUSED');

  const bin = scan1.shift.bins.find((row) => row.binId === result.decision.chosenBinId);
  const placed = await fx.cmd(operator, 'place', { decisionId: result.decision.decisionId, binToken: bin.token }, { binRevisions: { [bin.binId]: bin.revision } }, 'cmd-place-1');
  assert.equal(placed.response.status, 200);
  assert.ok(placed.response.body.data.result.placementId);

  const duplicate = await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }, {}, 'cmd-scan-dup');
  assert.equal(duplicate.response.body.data.result.outcome, 'duplicate');

  const scan2 = await fx.cmd(operator, 'scan', { identifier: 'DEMO-02', mode: 'wedge' }, {}, 'cmd-scan-2');
  const decision2 = scan2.response.body.data.result.decision;
  const supervisor = await fx.login('supervisor');
  const adv = await fx.cmd(supervisor, 'advance', { seconds: 121 }, {}, 'cmd-advance-1');
  assert.equal(adv.response.status, 200);
  const bin2 = scan1.shift.bins.find((row) => row.binId === decision2.chosenBinId);
  const stalePlace = await fx.cmd(operator, 'place', { decisionId: decision2.decisionId, binToken: bin2.token }, { binRevisions: { [bin2.binId]: bin2.revision } }, 'cmd-place-expired');
  assert.equal(stalePlace.response.status, 409);
  assert.equal(stalePlace.response.body.error.code, 'LEASE_EXPIRED');
});

test('SQLite persistence survives process-level reopen', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smena-restart-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const first = await createApp({ dbPath, datasetKey: 'sample' });
  const item = one(first.db, 'SELECT * FROM item WHERE identifier=?', 'DEMO-01');
  assert.ok(item);
  first.db.close();
  const second = await createApp({ dbPath, datasetKey: 'sample' });
  const count = one(second.db, 'SELECT COUNT(*) AS n FROM item WHERE identifier=?', 'DEMO-01').n;
  assert.equal(count, 1);
  const events = one(second.db, 'SELECT COUNT(*) AS n FROM event').n;
  assert.equal(events, 1, 'restart must not duplicate the seed event');
  second.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('offline audit verifier accepts a deterministic stream and rejects tampering', async (t) => {
  const fx = await startFixture(t);
  const operator = await fx.login('operator');
  await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }, {}, 'audit-scan');
  const streamId = fx.app.seedBundle ? (await fx.request('/shift', { session: operator })).body.data.stream.streamId : null;
  const audit = exportAudit(fx.app.db, streamId);
  const verified = verifyAuditObject(audit);
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));
  const tampered = structuredClone(audit);
  tampered.events[1].payload.result.outcome = 'unknown';
  const rejected = verifyAuditObject(tampered);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.errors.some((error) => error.includes('hash mismatch')));
});
