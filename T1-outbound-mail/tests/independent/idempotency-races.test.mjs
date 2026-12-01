import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { assertError, assertOk, bootstrapBlocker, skipReason, startApp } from './harness.mjs';

const blocker = await bootstrapBlocker();
const skip = skipReason(blocker);

function gated(name, fn) {
  test(name, { skip }, fn);
}

async function scanBody(fx, session, { identifier, commandId, mode = 'wedge' }) {
  const shift = await fx.shift(session);
  return { batchId: shift.batchId, batchRevision: shift.revision, body: { type: 'scan', commandId, batchId: shift.batchId, expected: {}, args: { identifier, mode } } };
}

gated('an identical retry returns the original receipt and a changed input under the same key is KEY_REUSED', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const { body } = await scanBody(fx, operator, { identifier: 'DEMO-01', commandId: 'idem-scan-1' });

  const first = await fx.request('/cmd', { method: 'POST', body, session: operator });
  assert.equal(first.status, 200, first.text);
  const firstResult = first.body.data.result;
  assert.equal(firstResult.outcome, 'certified');

  const shiftAfterFirst = await fx.shift(operator);
  const replay = await fx.request('/cmd', { method: 'POST', body, session: operator });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, first.body, 'an identical retry must return the original receipt byte for byte');
  const shiftAfterReplay = await fx.shift(operator);
  assert.equal(shiftAfterReplay.counts.scanSubmissions, shiftAfterFirst.counts.scanSubmissions, 'retry must not add an event');
  assert.equal(shiftAfterReplay.lastAction.seq, shiftAfterFirst.lastAction.seq);

  const changed = await fx.request('/cmd', {
    method: 'POST',
    body: { ...body, args: { identifier: 'DEMO-02', mode: 'wedge' } },
    session: operator,
  });
  assertError(changed, 409, 'KEY_REUSED', 'changed input under the same key');
  const shiftAfterChanged = await fx.shift(operator);
  assert.equal(shiftAfterChanged.counts.scanSubmissions, shiftAfterFirst.counts.scanSubmissions, 'KEY_REUSED must not mutate state');
  assert.equal(shiftAfterChanged.counts.firstScans, 1);
});

gated('a rejected command is cached and replayed without creating a second rejection event', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }, { commandId: 'reject-scan' }), 'scan');
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === scan.decision.chosenBinId);
  const body = {
    type: 'place',
    commandId: 'reject-place',
    batchId: shift.batchId,
    expected: { batchRevision: shift.revision, binRevisions: { [bin.binId]: bin.revision } },
    args: { decisionId: scan.decision.decisionId, binToken: 'WRONG-TOKEN' },
  };
  const first = await fx.request('/cmd', { method: 'POST', body, session: operator });
  assertError(first, 422, 'TOKEN_MISMATCH', 'wrong bin token');
  const eventsAfterFirst = (await fx.request('/audit', { session: operator })).body.events.length;
  const replay = await fx.request('/cmd', { method: 'POST', body, session: operator });
  assert.equal(replay.status, 422);
  assert.deepEqual(replay.body, first.body);
  const eventsAfterReplay = (await fx.request('/audit', { session: operator })).body.events.length;
  assert.equal(eventsAfterReplay, eventsAfterFirst, 'a retry must not append another COMMAND_REJECTED');
  const placement = (await fx.request(`/bin/${encodeURIComponent(bin.binId)}`, { session: operator })).body.data.placements.filter((row) => row.active);
  assert.equal(placement.length, 0, 'a rejected place must not leave a placement');
});

gated('command keys are scoped per actor: two actors may use the same key value', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const a = await scanBody(fx, operator, { identifier: 'DEMO-02', commandId: 'shared-key' });
  const b = await scanBody(fx, supervisor, { identifier: 'DEMO-03', commandId: 'shared-key' });
  const resA = await fx.request('/cmd', { method: 'POST', body: a.body, session: operator });
  const resB = await fx.request('/cmd', { method: 'POST', body: b.body, session: supervisor });
  assert.equal(resA.status, 200, resA.text);
  assert.equal(resB.status, 200, resB.text);
  assert.equal(resA.body.data.result.item.identifier, 'DEMO-02');
  assert.equal(resB.body.data.result.item.identifier, 'DEMO-03');
});

gated('a lost place response is replay-safe: same key returns the same placement, different key cannot double-place', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-04', mode: 'wedge' }, { commandId: 'lost-scan' }), 'scan');
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === scan.decision.chosenBinId);
  const body = {
    type: 'place', commandId: 'lost-place', batchId: shift.batchId,
    expected: { batchRevision: shift.revision, binRevisions: { [bin.binId]: bin.revision } },
    args: { decisionId: scan.decision.decisionId, binToken: bin.token },
  };
  const first = await fx.request('/cmd', { method: 'POST', body, session: operator });
  assert.equal(first.status, 200, first.text);
  const placementId = first.body.data.result.placementId;
  const retry = await fx.request('/cmd', { method: 'POST', body, session: operator });
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, first.body, 'lost-response retry must not create a second placement');

  const binAfter = (await fx.request(`/bin/${encodeURIComponent(bin.binId)}`, { session: operator })).body.data;
  const active = binAfter.placements.filter((row) => row.active);
  assert.equal(active.length, 1);
  assert.equal(active[0].placementId, placementId);

  const differentKey = await fx.request('/cmd', { method: 'POST', body: { ...body, commandId: 'lost-place-2' }, session: operator });
  assertError(differentKey, 409, 'PHYSICAL_ACTION_CLOSED', 'the cue is already closed');
  const binAfterSecond = (await fx.request(`/bin/${encodeURIComponent(bin.binId)}`, { session: operator })).body.data;
  assert.equal(binAfterSecond.placements.filter((row) => row.active).length, 1);
});

gated('racing sessions for one item produce one custody cue and no double placement', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const base = await scanBody(fx, operator, { identifier: 'DEMO-05', commandId: 'race-op-scan' });
  const opBody = base.body;
  const supBody = { ...opBody, commandId: 'race-sup-scan' };

  const [opRes, supRes] = await Promise.all([
    fx.request('/cmd', { method: 'POST', body: opBody, session: operator }),
    fx.request('/cmd', { method: 'POST', body: supBody, session: supervisor }),
  ]);
  assert.equal(opRes.status, 200, opRes.text);
  assert.equal(supRes.status, 200, supRes.text);
  const outcomes = [opRes.body.data.result.outcome, supRes.body.data.result.outcome].sort();
  assert.deepEqual(outcomes, ['certified', 'duplicate'], 'exactly one session may win the custody cue');
  const winner = opRes.body.data.result.outcome === 'certified'
    ? { session: operator, result: opRes.body.data.result }
    : { session: supervisor, result: supRes.body.data.result };

  const shift = await fx.shift(winner.session);
  const bin = shift.bins.find((row) => row.binId === winner.result.decision.chosenBinId);
  const place = {
    type: 'place', commandId: 'race-place', batchId: shift.batchId,
    expected: { batchRevision: shift.revision, binRevisions: { [bin.binId]: bin.revision } },
    args: { decisionId: winner.result.decision.decisionId, binToken: bin.token },
  };
  const [p1, p2] = await Promise.all([
    fx.request('/cmd', { method: 'POST', body: place, session: winner.session }),
    fx.request('/cmd', { method: 'POST', body: { ...place, commandId: 'race-place-2' }, session: winner.session }),
  ]);
  assert.deepEqual([p1.status, p2.status].sort(), [200, 409], `expected one winner, got ${p1.status}/${p2.status}: ${p1.text} | ${p2.text}`);
  const failed = p1.status === 409 ? p1 : p2;
  assert.equal(failed.body.error.code, 'PHYSICAL_ACTION_CLOSED');
  const binDetail = (await fx.request(`/bin/${encodeURIComponent(bin.binId)}`, { session: winner.session })).body.data;
  const placements = binDetail.placements.filter((row) => row.active && row.itemId === 'I:DEMO-05');
  assert.equal(placements.length, 1, 'only the winning commitment may survive');

  const loserSession = winner.session === operator ? supervisor : operator;
  const stolen = await fx.request('/cmd', {
    method: 'POST',
    body: { ...place, commandId: 'race-stolen' },
    session: loserSession,
  });
  assert.ok([403, 409].includes(stolen.status), `loser must not take over: ${stolen.status} ${stolen.text}`);
});

gated('a deliberate duplicate scan is a new counted action but never a second placement', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-07', mode: 'wedge' }, { commandId: 'dup-scan-1' }), 'first scan');
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === scan.decision.chosenBinId);
  assertOk(await fx.cmd(operator, 'place', { decisionId: scan.decision.decisionId, binToken: bin.token }, {
    commandId: 'dup-place', expected: { binRevisions: { [bin.binId]: bin.revision } },
  }), 'place');
  const before = await fx.shift(operator);
  const duplicate = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-07', mode: 'wedge' }, { commandId: 'dup-scan-2' }), 'duplicate scan');
  assert.equal(duplicate.outcome, 'duplicate');
  assert.equal(duplicate.placement.itemId, 'I:DEMO-07');
  const after = await fx.shift(operator);
  assert.equal(after.counts.scanSubmissions, before.counts.scanSubmissions + 1);
  assert.equal(after.counts.firstScans, before.counts.firstScans, 'a duplicate is not a first scan');
  assert.equal(after.counts.placementConfirmations, before.counts.placementConfirmations);
});
