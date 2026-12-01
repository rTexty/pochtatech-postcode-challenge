import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTORS, assertError, bootstrapBlocker, skipReason, startApp } from './harness.mjs';

const blocker = await bootstrapBlocker();
const skip = skipReason(blocker);

function gated(name, fn) {
  test(name, { skip }, fn);
}

gated('unauthenticated reads and writes are rejected with 401 and no state change', async (t) => {
  const fx = await startApp(t);
  for (const pathname of ['/shift', '/pickup', '/search?q=DEMO-01', '/item/I:DEMO-01', '/bin/B04', '/doc/DOC-1', '/audit', '/passport/RCPT-1']) {
    const res = await fx.request(pathname);
    assert.equal(res.status, 401, `${pathname}: ${res.text}`);
    assert.equal(res.body.error.code, 'NO_SESSION');
  }
  const write = await fx.request('/cmd', { method: 'POST', body: { type: 'scan', commandId: 'anon', batchId: 'x', expected: {}, args: { identifier: 'DEMO-01', mode: 'wedge' } } });
  assert.equal(write.status, 401);
  const session = await fx.login('operator');
  const shift = await fx.shift(session);
  assert.equal(shift.counts.scanSubmissions, 0, 'an unauthenticated command must not be recorded');
});

gated('login rejects unknown accounts and wrong passwords and issues a HttpOnly SameSite=Strict cookie', async (t) => {
  const fx = await startApp(t);
  for (const [username, password] of [['operator', 'wrong'], ['nobody', 'nobody-demo'], ['', '']]) {
    const res = await fx.request('/login', { method: 'POST', body: { username, password } });
    assert.equal(res.status, 401, `${username}: ${res.text}`);
    assert.equal(res.body.error.code, 'BAD_CREDENTIALS');
    assert.equal(res.headers.getSetCookie?.().length ?? 0, 0);
  }
  const session = await fx.login('operator');
  assert.equal(session.role, 'O');
  assert.equal(session.actorId, 'actor-operator');
  assert.equal(session.office, '114000');
  assert.match(session.setCookie, /HttpOnly/i);
  assert.match(session.setCookie, /SameSite=Strict/i);
  assert.match(session.setCookie, /Path=\//);
  assert.match(session.setCookie, /Max-Age=28800/);

  const fresh = await fx.request('/session', { session });
  assert.equal(fresh.status, 200, '/session must revalidate the stored session');
  assert.equal(fresh.body.data.actorId, session.actorId);
  assert.equal(fresh.body.data.csrfToken, session.csrfToken);
});

gated('writes require a valid CSRF token and a same-origin request', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const shift = await fx.shift(operator);
  const body = { type: 'scan', commandId: 'csrf-probe', batchId: shift.batchId, expected: {}, args: { identifier: 'DEMO-01', mode: 'wedge' } };

  const missing = await fx.request('/cmd', { method: 'POST', body, session: operator, csrf: false });
  assertError(missing, 403, 'CSRF', 'missing csrf');

  const wrong = await fx.request('/cmd', { method: 'POST', body, session: operator, csrf: false, headers: { 'x-csrf-token': 'wrong-token' } });
  assertError(wrong, 403, 'CSRF', 'wrong csrf');

  const foreign = await fx.request('/cmd', { method: 'POST', body, session: operator, origin: 'https://evil.example' });
  assertError(foreign, 403, 'CSRF', 'foreign origin');

  const crossOriginPort = await fx.request('/cmd', { method: 'POST', body, session: operator, origin: `http://127.0.0.1:${Number(new URL(fx.base).port) + 1}` });
  assertError(crossOriginPort, 403, 'CSRF', 'different port origin');

  const sameOrigin = await fx.request('/cmd', { method: 'POST', body: { ...body, commandId: 'csrf-probe-ok' }, session: operator, origin: fx.base });
  assert.equal(sameOrigin.status, 200, sameOrigin.text);

  const read = await fx.request('/shift', { session: operator });
  assert.equal(read.status, 200, 'reads do not require CSRF');
});

gated('forged roles cannot execute supervisor-only or courier-only transitions', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const courier = await fx.login('courier');

  const operatorSupervisorOnly = [
    ['advance', { seconds: 1 }],
    ['activatePlan', { planId: 'plan-does-not-exist' }],
    ['approvePartial', { entries: [], expiresAt: '2026-11-27T17:00:00.000Z' }],
    ['reopen', { binId: 'missing', reason: 'forged' }],
    ['device', { attemptId: 'missing', status: 'failed' }],
    ['paperDisposition', { attemptId: 'missing', disposition: 'voided', observationIds: ['x'] }],
  ];
  for (const [type, args] of operatorSupervisorOnly) {
    const out = await fx.cmd(operator, type, args, { commandId: `forged-${type}` });
    assertError(out, 403, 'FORBIDDEN_ROLE', `operator → ${type}`);
  }

  const courierOperatorActions = [
    ['scan', { identifier: 'DEMO-01', mode: 'wedge' }],
    ['decide', { legId: 'missing', purpose: 'dispatch' }],
  ];
  for (const [type, args] of courierOperatorActions) {
    const out = await fx.cmd(courier, type, args, { commandId: `courier-${type}` });
    assertError(out, 403, 'FORBIDDEN_ROLE', `courier → ${type}`);
  }

  const supervisorHandoff = await fx.cmd(supervisor, 'handoff', { mode: 'full', registeredName: ACTORS.supervisor.displayName }, { commandId: 'supervisor-handoff' });
  assertError(supervisorHandoff, 403, 'FORBIDDEN_ROLE', 'supervisor → handoff');

  const operatorHandoff = await fx.cmd(operator, 'handoff', { mode: 'full', registeredName: ACTORS.operator.displayName }, { commandId: 'operator-handoff' });
  assertError(operatorHandoff, 403, 'FORBIDDEN_ROLE', 'operator → handoff');

  const courierShiftWrites = await fx.cmd(courier, 'place', { decisionId: 'missing', binToken: 'x' }, { commandId: 'courier-place' });
  assertError(courierShiftWrites, 403, 'FORBIDDEN_ROLE', 'courier → place');
});

gated('supervisor may perform operator actions but the physical cue stays bound to its actor', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');

  const scan = await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }, { commandId: 'bound-cue-scan' });
  assert.equal(scan.status, 200, scan.body && JSON.stringify(scan.body));
  const decision = scan.body.data.result.decision;
  const current = await fx.shift(supervisor);
  const bin = current.bins.find((row) => row.binId === decision.chosenBinId);
  assert.ok(bin);

  const stolen = await fx.cmd(supervisor, 'place', { decisionId: decision.decisionId, binToken: bin.token }, {
    commandId: 'bound-cue-supervisor',
    expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(stolen, 403, 'CUE_OWNED_BY_OTHER_ACTOR', 'supervisor cannot confirm operator cue');

  const supervisorScan = await fx.cmd(supervisor, 'scan', { identifier: 'DEMO-02', mode: 'wedge' }, { commandId: 'supervisor-scan' });
  assert.equal(supervisorScan.status, 200, 'S expands O for scan');
  assert.equal(supervisorScan.body.data.result.outcome, 'certified');
  const ownDecision = supervisorScan.body.data.result.decision;
  const shift2 = await fx.shift(supervisor);
  const ownBin = shift2.bins.find((row) => row.binId === ownDecision.chosenBinId);
  const placed = await fx.cmd(supervisor, 'place', { decisionId: ownDecision.decisionId, binToken: ownBin.token }, {
    commandId: 'supervisor-place-own',
    expected: { binRevisions: { [ownBin.binId]: ownBin.revision } },
  });
  assert.equal(placed.status, 200, placed.body && JSON.stringify(placed.body));
});

gated('logout revokes the session immediately for both reads and writes', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const windows = [];

  const badLogout = await fx.request('/logout', { method: 'POST', body: {}, session: operator, csrf: false });
  assertError(badLogout, 403, 'CSRF', 'logout needs CSRF');
  const stillValid = await fx.request('/session', { session: operator });
  assert.equal(stillValid.status, 200);

  const logout = await fx.request('/logout', { method: 'POST', body: {}, session: operator });
  assert.equal(logout.status, 200, logout.text);
  const afterRead = await fx.request('/session', { session: operator });
  assertError(afterRead, 401, 'NO_SESSION', 'revoked session read');
  const afterWrite = await fx.request('/cmd', { method: 'POST', body: { type: 'scan', commandId: 'revoked', batchId: 'x', expected: {}, args: { identifier: 'DEMO-01', mode: 'wedge' } }, session: operator });
  assertError(afterWrite, 401, 'NO_SESSION', 'revoked session write');
  assert.equal(windows.length, 0);
});

gated('malformed JSON bodies are contractually 400, not an internal error', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const malformed = await fx.request('/cmd', { method: 'POST', rawBody: '{"type":', session: operator });
  assert.equal(malformed.status, 400, `malformed JSON: ${malformed.text}`);
  assert.equal(malformed.body.ok, false);
});

gated('static file serving refuses path traversal and serves only the public root', async (t) => {
  const fx = await startApp(t);
  const index = await fx.request('/');
  assert.equal(index.status, 200);
  assert.match(index.text, /Смена · тест/);
  for (const attempt of ['/../src/server.js', '/%2e%2e/src/server.js', '/..%2fsrc%2fserver.js', '/%2e%2e%2fsrc%2faudit.js']) {
    const res = await fx.request(attempt);
    assert.ok([403, 404].includes(res.status), `${attempt}: ${res.status} ${res.text.slice(0, 80)}`);
    assert.ok(!/import http from/.test(res.text), `${attempt}: source leaked`);
  }
});
