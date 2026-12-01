import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { digestCanonical } from '../../src/canonical.js';
import { verifyAuditObject } from '../../src/audit.js';
import assert from 'node:assert/strict';
import { PRODUCT_ROOT, assertError, assertOk, closeAndPrint, preparePartialRelease, scanAndPlace, startApp } from './harness.mjs';

async function actors(fx) {
  return Object.fromEntries(await Promise.all(['operator', 'supervisor', 'courier'].map(async role => [role, await fx.login(role)])));
}

async function inventory(fx, session, bin, itemIds, net, seal = 'TEST-SEAL') {
  return assertOk(await fx.cmd(session, 'observe', {
    kind: 'inventory', subjectId: bin.binId,
    evidence: { binToken: bin.token, itemIds, grossG: net + bin.tareG, seal, fitObserved: true },
  }, { expected: { binRevisions: { [bin.binId]: bin.revision } } }));
}

async function label(fx, { operator, supervisor }) {
  const placed = await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  const bin = (await fx.shift(operator)).bins.find(row => row.binId === placed.bin.binId);
  const detail = (await fx.request('/bin/' + bin.binId, { session: operator })).body.data;
  const observation = await inventory(fx, supervisor, bin, ['I:DEMO-01'], detail.placements.find(row => row.active).weightG);
  const close = assertOk(await fx.cmd(operator, 'close', { binId: bin.binId, observationId: observation.observationId },
    { expected: { binRevisions: { [bin.binId]: bin.revision } } }));
  return { bin, docId: close.labelDocId, docRevision: close.revision };
}

async function requestPrint(fx, actor, doc, mode = 'original') {
  return assertOk(await fx.cmd(actor, 'print', { docId: doc.docId, mode }, { expected: { docRevision: doc.docRevision } }));
}

function claim(fx, actor, job, commandId = 'claim-' + job.attemptId) {
  return fx.request(job.claimPath, { method: 'POST', body: { commandId }, session: actor });
}

async function observedPaper(fx, actor, job, doc, copies, terminal = true, inspection = {}) {
  return assertOk(await fx.cmd(actor, 'observe', {
    kind: 'paper', subjectId: job.attemptId,
    evidence: { attemptId: job.attemptId, copies, printContextClosed: terminal, queueStopped: true, basis: 'synthetic inspection', ...inspection },
  }, { expected: { docRevision: doc.docRevision } })).observationId;
}

async function newestCopy(fx, actor, doc, observationId) {
  const res = await fx.request('/doc/' + doc.docId, { session: actor });
  const row = fx.app.db.prepare('SELECT copyId FROM copy WHERE observationId=?').get(observationId);
  return res.body.data.copies.find(copy => copy.copyId === row.copyId).copyId;
}

function disposition(fx, actor, job, doc, observationIds, choice, copyId = null) {
  return fx.cmd(actor, 'paperDisposition', {
    attemptId: job.attemptId, copyId, observationIds, disposition: choice, basis: 'reviewed synthetic terminal checks',
  }, { expected: { docRevision: doc.docRevision } });
}

test('expired physical cue locks its bin across restart until complete independently observed reconciliation', async t => {
  const fx = await startApp(t);
  const { operator, supervisor, courier } = await actors(fx);
  const first = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }));
  const bin = (await fx.shift(operator)).bins.find(row => row.binId === first.decision.chosenBinId);
  assertOk(await fx.cmd(supervisor, 'advance', { seconds: 120 }));
  await fx.restart();

  const denied = assertOk(await fx.cmd(supervisor, 'scan', { identifier: 'DEMO-04', mode: 'wedge' }));
  assert.equal(denied.decision.reason, 'PENDING_PHYSICAL_ACTION');
  const lease = await fx.cmd(operator, 'place', { decisionId: first.decision.decisionId, binToken: bin.token },
    { expected: { binRevisions: { [bin.binId]: bin.revision } } });
  assertError(lease, 409, 'LEASE_EXPIRED');
  const off = assertOk(await fx.cmd(courier, 'observe', { kind: 'custodyOffBin', subjectId: first.item.itemId,
    evidence: { decisionId: first.decision.decisionId, location: 'review table', basis: 'observed synthetic item' } }));
  const hold = (await fx.shift(supervisor)).holds.find(row => row.code === 'CUSTODY_UNRESOLVED');
  const resolve = evidenceIds => fx.cmd(supervisor, 'resolve', { holdId: hold.holdId, evidenceIds,
    resolution: 'custody_reconciled', basis: 'tested complete scope' });
  assertError(await resolve([off.observationId]), 422, 'CUSTODY_UNRESOLVED');
  const counted = await inventory(fx, courier, bin, [], 0);
  assert.equal(assertOk(await resolve([counted.observationId, off.observationId])).custody.offBin, 'review table');
  const replacement = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }));
  assert.equal(replacement.outcome, 'certified');
  assert.notEqual(replacement.decision.decisionId, first.decision.decisionId);
});

test('print claims race once across sessions and stale unclaimed requests stay cancelled after restart', async t => {
  const fx = await startApp(t);
  const users = await actors(fx);
  const { operator, supervisor } = users;
  const sameActor = await fx.login('operator');
  const doc = await label(fx, users);
  const opts = { expected: { docRevision: doc.docRevision } };
  const outcomes = await Promise.all([operator, sameActor].map(session => fx.cmd(session, 'print', { docId: doc.docId, mode: 'original' }, opts)));
  assert.deepEqual(outcomes.map(row => row.status).sort(), [200, 503]);
  const job = assertOk(outcomes.find(row => row.status === 200));
  const beforeReopen = await fx.shift(supervisor);
  assertOk(await fx.cmd(supervisor, 'reopen', { binId: doc.bin.binId, reason: 'synthetic seal removal' },
    { expected: { binRevisions: { [doc.bin.binId]: doc.bin.revision } } }));
  assert.equal((await claim(fx, operator, job)).status, 409);
  await fx.restart();
  const after = (await fx.request('/doc/' + doc.docId, { session: operator })).body.data;
  assert.equal(after.attempts[0].state, 'cancelled');
  assert.equal(after.attempts[0].claimedAt, null);
  assert.equal((await fx.shift(supervisor)).counts.openPrintAttempts, 0);
  assert.equal((await fx.shift(supervisor)).batchId, beforeReopen.batchId);
  const archived = await requestPrint(fx, operator, doc, 'archive');
  const responses = await Promise.all([claim(fx, operator, archived), claim(fx, sameActor, archived)]);
  assert.deepEqual(responses.map(row => row.status).sort(), [200, 409]);
  assert.match(responses.find(row => row.status === 200).text, /Архивная копия/);
  await fx.restart();
  assert.equal((await claim(fx, operator, archived)).status, 409);
  assert.equal((await fx.shift(supervisor)).counts.openPrintAttempts, 1);
  const witnessed = await observedPaper(fx, supervisor, archived, doc, [{
    observedDocId: doc.docId, observedRevision: doc.docRevision, observedAttemptId: archived.attemptId,
    location: 'attached', binToken: doc.bin.token, pageNumbers: [1],
  }]);
  const copyId = await newestCopy(fx, supervisor, doc, witnessed);
  assertError(await disposition(fx, supervisor, archived, doc, [witnessed], 'effective', copyId), 422, 'PRINT_UNCERTAIN');
  assertOk(await disposition(fx, supervisor, archived, doc, [witnessed], 'archive', copyId));
});

test('paper evidence stays bound to its own terminal attempt, exact sheet identity and later contrary reports', async t => {
  const fx = await startApp(t);
  const users = await actors(fx);
  const { operator, supervisor, courier } = users;
  const doc = await label(fx, users);
  const job = await requestPrint(fx, operator, doc);
  assert.equal((await claim(fx, operator, job)).status, 200);

  const sheet = { observedDocId: doc.docId, observedRevision: doc.docRevision, observedAttemptId: job.attemptId,
    location: 'attached', binToken: doc.bin.token, pageNumbers: [1] };
  const missing = await observedPaper(fx, supervisor, job, doc, [{ ...sheet, observedDocId: null }]);
  const foreign = await newestCopy(fx, supervisor, doc, missing);
  assertError(await disposition(fx, supervisor, job, doc, [missing], 'effective', foreign), 422, 'PAPER_MISMATCH');
  assertOk(await disposition(fx, supervisor, job, doc, [missing], 'voided', foreign));
  const replacement = await requestPrint(fx, operator, doc, 'replacement');
  assert.equal((await claim(fx, operator, replacement)).status, 200);
  const found = await observedPaper(fx, courier, replacement, doc, [{ ...sheet, observedAttemptId: replacement.attemptId }]);
  const copy = await newestCopy(fx, courier, doc, found);
  assertError(await disposition(fx, supervisor, replacement, doc, [missing], 'effective', copy), 404, 'OBSERVATION_NOT_FOUND');
  assertOk(await disposition(fx, supervisor, replacement, doc, [found], 'effective', copy));
  const absent = await observedPaper(fx, supervisor, replacement, doc, []);
  const absentAgain = await observedPaper(fx, supervisor, replacement, doc, []);
  assertError(await disposition(fx, supervisor, replacement, doc, [found, absent, absentAgain], 'no_output'), 422, 'PRINT_UNCERTAIN');
  assert.ok((await fx.shift(supervisor)).counts.openPrintAttempts);
  assert.equal((await fx.request('/doc/' + doc.docId, { session: supervisor })).body.data.effective, null);
  assertError(await disposition(fx, supervisor, replacement, doc, [found], 'removed', copy), 422, 'PRINT_UNCERTAIN');
});

test('reset isolates active placements, old commands and token lookup while historical audit stays available', async t => {
  const fx = await startApp(t);
  const { operator, supervisor } = await actors(fx);
  const placed = await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  const old = await fx.shift(operator);
  assertOk(await fx.cmd(supervisor, 'reset', { scenarioId: 'rehearsal' }));
  const current = await fx.shift(operator);
  assert.notEqual(current.batchId, old.batchId);
  assert.equal((await fx.request('/bin/' + placed.bin.binId, { session: operator })).status, 404);
  const token = (await fx.request('/bin/' + placed.bin.token, { session: operator })).body.data;
  assert.equal(token.bin.batchId, current.batchId);
  assert.equal((await fx.request('/item/I:DEMO-01', { session: operator })).body.data.placement, null);
  const replay = await fx.request('/cmd', { method: 'POST', session: operator, body: placed.scanned.sent });
  assertError(replay, 404, 'BATCH_NOT_FOUND');
  await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  const audit = await fx.request('/audit?batchId=' + old.batchId, { session: operator });
  assert.equal(audit.body.streamId, old.stream.streamId);
  assert.equal(audit.body.events.filter(row => row.type === 'PLACEMENT_SET').length, 1);
});

test('a shelf exclusion needs an independent observation and binds the exact hold and leg', async t => {
  const fx = await startApp(t);
  const { operator, supervisor, courier } = await actors(fx);
  for (let n = 1; n <= 14; n++) await scanAndPlace(fx, { operator, identifier: 'DEMO-' + String(n).padStart(2, '0') });
  const shift = await fx.shift(operator);
  const shelf = shift.bins.find(bin => bin.purpose === 'shelf');
  const item = (await fx.request('/item/I:DEMO-15', { session: operator })).body.data.item;
  const staged = assertOk(await fx.cmd(operator, 'decide', { legId: item.legId, purpose: 'stage', targetBinId: shelf.binId },
    { expected: { legRevision: item.legRevision } }));
  assert.equal(staged.outcome, 'stage_offer');
  assertOk(await fx.cmd(operator, 'place', { decisionId: staged.decision.decisionId, binToken: shelf.token },
    { expected: { binRevisions: { [shelf.binId]: shelf.revision } } }));
  const hold = assertOk(await fx.cmd(supervisor, 'refer', { subjectId: item.legId, subjectKind: 'leg', code: 'STAGED',
    ownerId: 'actor-supervisor', dueAt: shift.cutoffAt, basis: 'retained for training exercise' }));
  const p = (await fx.request('/pickup', { session: supervisor })).body.data;
  const entries = p.unresolved.map(row => ({ itemId: row.itemId, legId: row.legId, ownerId: row.holds[0].ownerId, reason: row.holds[0].code,
    holdId: row.holds[0].holdId, location: row.itemId === item.itemId ? 'shelf-observed' : 'sorting table', basis: 'synthetic segregation' }));
  const expiresAt = new Date(Date.parse(shift.clockAt) + 60_000).toISOString();
  const policy = assertOk(await fx.cmd(supervisor, 'enablePartial', { basis: 'exercise grant', validUntil: expiresAt }));
  const approve = rows => fx.cmd(supervisor, 'approvePartial', { entries: rows, expiresAt, policyId: policy.policyId });
  assertError(await approve(entries), 422, 'PARTIAL_MANIFEST_INVALID');
  const nowShelf = (await fx.shift(operator)).bins.find(bin => bin.binId === shelf.binId);
  const shelfItem = (await fx.request('/bin/' + shelf.binId, { session: operator })).body.data.placements.find(row => row.active);
  await inventory(fx, operator, nowShelf, [item.itemId], shelfItem.weightG);
  assertError(await approve(entries), 422, 'PARTIAL_MANIFEST_INVALID');
  const observed = await inventory(fx, courier, nowShelf, [item.itemId], shelfItem.weightG);
  assertError(await approve(entries.slice(1)), 422, 'PARTIAL_MANIFEST_INVALID');
  assertError(await approve([...entries, entries[0]]), 422, 'PARTIAL_MANIFEST_INVALID');
  assertError(await approve(entries.map(row => row.itemId === item.itemId ? { ...row, ownerId: 'unassigned' } : row)), 422, 'PARTIAL_MANIFEST_INVALID');
  for (const row of entries.filter(row => row.itemId !== item.itemId)) {
    assertOk(await fx.cmd(courier, 'observe', { kind: 'retained', subjectId: row.itemId,
      evidence: { legId: row.legId, location: row.location, basis: 'synthetic custody witness' } }, { expected: { legRevision: 1 } }));
  }
  const approval = assertOk(await approve(entries));
  await closeAndPrint(fx, { operator, supervisor });
  const handoff = assertOk(await fx.cmd(courier, 'handoff', {
    mode: 'partial', approvalId: approval.approvalId, registeredName: courier.displayName,
  }));
  const retained = handoff.passport.exclusionManifest.find(row => row.itemId === item.itemId);
  assert.equal(retained.holdId, hold.holdId);
  assert.equal(retained.legId, item.legId);
  assert.equal(retained.ownerId, 'actor-supervisor');
  assert.equal(retained.deadline, shift.cutoffAt);
  assert.equal(retained.segregationObservationId, observed.observationId);
  assert.equal(retained.authorizedAt, shift.clockAt);
  assert.equal(handoff.passport.partialAuthorization.expiresAt, expiresAt);
  assert.equal(handoff.passport.partialPolicy.policyId, policy.policyId);
  assert.equal(handoff.passport.due.length, 18);
  assert.equal(handoff.passport.bins.flatMap(bin => bin.itemIds).length, 14);
});

test('partial policy expiry retires current 23а and retains its stale paper custody', async t => {
  const fx = await startApp(t);
  const sessions = await actors(fx);
  const { supervisor, courier } = sessions;
  const shift = await fx.shift(supervisor);
  const approvalExpiresAt = new Date(Date.parse(shift.clockAt) + 1_000).toISOString();
  const prep = await preparePartialRelease(fx, { sessions, approvalExpiresAt });
  const form = prep.docs.find(doc => doc.kind === 'form23a');
  assert.equal((await fx.request('/pickup', { session: courier })).body.data.partialReady, true);
  assertOk(await fx.cmd(supervisor, 'advance', { seconds: 1 }));
  assertError(await fx.cmd(courier, 'handoff', { mode: 'partial', approvalId: prep.approval.approvalId, registeredName: courier.displayName }),
    422, 'PARTIAL_APPROVAL_STALE');
  const staleForm = (await fx.request('/doc/' + form.docId, { session: courier })).body.data;
  assert.equal(staleForm.document.status, 'superseded');
  assert.equal(staleForm.copies[0].disposition, 'unaccounted');
});

async function recoverIndex(fx, supervisor, identifier, reason) {
  const item = (await fx.request('/item/' + identifier, { session: supervisor })).body.data;
  const fact = assertOk(await fx.cmd(supervisor, 'verify', {
    legId: item.item.legId, field: 'destinationIndex', value: '100000', basis: 'fictional destination witness',
  }, { expected: { legRevision: item.item.legRevision } }));
  const current = (await fx.request('/item/' + identifier, { session: supervisor })).body.data;
  for (const hold of current.holds.filter(row => row.status === 'open' && row.code === reason)) {
    assertOk(await fx.cmd(supervisor, 'resolve', {
      holdId: hold.holdId, evidenceIds: [fact.factId], resolution: 'source_verified', basis: 'verified indexed route',
    }));
  }
}

test('fictional baseline retains the unmatched eighteenth item and the rehearsal releases all 18 via a fictional plan', async t => {
  const fx = await startApp(t);
  const users = await actors(fx);
  const { operator, supervisor, courier } = users;
  for (const rehearsal of [false, true]) {
    if (rehearsal) assertOk(await fx.cmd(supervisor, 'reset', { scenarioId: 'rehearsal' }));
    const before = await fx.shift(operator);
    for (const id of before.demoOrder.slice(0, 15)) await scanAndPlace(fx, { operator, identifier: id });
    for (const [id, reason] of [['DEMO-16', 'INDEX_MISSING'], ['DEMO-17', 'SOURCE_STALE'], ['DEMO-18', 'INDEX_MISSING']]) {
      const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: id, mode: 'wedge' }));
      assert.equal(scan.decision.reason, reason);
    }
    for (const [id, reason] of [['DEMO-16', 'INDEX_MISSING'], ['DEMO-17', 'SOURCE_STALE']]) {
      await recoverIndex(fx, supervisor, id, reason);
      await scanAndPlace(fx, { operator, identifier: id });
    }
    if (!rehearsal) {
      await recoverIndex(fx, supervisor, 'DEMO-18', 'INDEX_MISSING');
      const unmatched = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-18', mode: 'wedge' }));
      assert.equal(unmatched.decision.reason, 'NO_MATCH');
      assertError(await fx.cmd(courier, 'handoff', { mode: 'full', registeredName: courier.displayName }), 422, 'NOT_READY');
      continue;
    }
    assertOk(await fx.cmd(supervisor, 'activatePlan', { planId: 'plan-' + before.stream.streamId + '-v2' }));
    await recoverIndex(fx, supervisor, 'DEMO-18', 'NO_MATCH');
    await recoverIndex(fx, supervisor, 'DEMO-18', 'INDEX_MISSING');
    await scanAndPlace(fx, { operator, identifier: 'DEMO-18' });
    await closeAndPrint(fx, users);
    const transfer = { mode: 'full', registeredName: courier.displayName };
    const anotherCourier = await fx.login('courier');
    const results = await Promise.all([courier, anotherCourier].map(session => fx.cmd(session, 'handoff', transfer)));
    assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    const receipt = assertOk(results.find(row => row.status === 200));
    assert.equal(receipt.passport.due.length, 18);
    assert.equal(receipt.passport.bins.flatMap(bin => bin.itemIds).length, 18);
    assert.equal(receipt.passport.exclusionManifest.length, 0);
    assertError(await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }), 409, 'BATCH_RELEASED');
    const winning = results.find(row => row.status === 200);
    const replay = await fx.request('/cmd', { method: 'POST', session: courier, body: winning.sent });
    assert.deepEqual(replay.body, winning.body);
    const qr = (await fx.request('/passport/' + receipt.receiptId, { session: courier })).body.data.qrText;
    assertOk(await fx.cmd(supervisor, 'activatePlan', { planId: before.planId }));
    const frozen = (await fx.request('/passport/' + receipt.receiptId, { session: courier })).body.data.body;
    assert.deepEqual(frozen, receipt.passport);
    assertOk(await fx.cmd(supervisor, 'reset', { scenarioId: 'baseline' }));
    const audit = (await fx.request('/audit?batchId=' + receipt.passport.batchId, { session: courier })).body;
    await fx.stop();
    const file = path.join(fx.tempDir, 'rehearsal-audit.json');
    fs.writeFileSync(file, JSON.stringify(audit));
    const cli = spawnSync(process.execPath, [path.join(PRODUCT_ROOT, 'src', 'verify-audit.js'), file, qr], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    assert.equal(JSON.parse(cli.stdout).receiptId, receipt.receiptId);
    assert.equal(verifyAuditObject(audit, qr.replace(/.$/, qr.endsWith('0') ? '1' : '0')).ok, false);
    if (process.env.SMENA_AUDIT_REPLAY_PROBE === '1') probeAudit(audit);
  }
});

test('a clock jump retains an accepted candidate that became due before a scheduled extension', async t => {
  const fx = await startApp(t);
  const { supervisor } = await actors(fx);
  const start = await fx.shift(supervisor);
  const at = Date.parse(start.clockAt);
  const intake = assertOk(await fx.cmd(supervisor, 'intake', { identifier: 'FUTURE-CONTROL', type: 'accepted',
    fields: {}, basis: 'synthetic eligibility controls' }));
  const verify = async (field, value, extra = {}) => {
    const item = (await fx.request('/item/FUTURE-CONTROL', { session: supervisor })).body.data.item;
    return assertOk(await fx.cmd(supervisor, 'verify', { legId: intake.legId, field, value, basis: 'synthetic authority', ...extra },
      { expected: { legRevision: item.legRevision } }));
  };
  await verify('active', true);
  const expiry = await verify('expiryAt', new Date(at + 1_001).toISOString());
  await verify('expiryAt', new Date(at + 90_000).toISOString(), {
    effectiveFrom: new Date(at + 2_001).toISOString(), supersedesFactIds: [expiry.factId],
  });
  await verify('identifier', 'FUTURE-CONTROL');
  assert.equal((await fx.shift(supervisor)).due.find(row => row.legId === intake.legId).status, 'storage');
  assertOk(await fx.cmd(supervisor, 'advance', { seconds: 4 }));
  const retained = (await fx.shift(supervisor)).due.find(row => row.legId === intake.legId);
  assert.equal(retained.status, 'withdrawal');
  assert.equal(retained.enteredAt, at + 1_001);
  assert.ok((await fx.request('/pickup', { session: supervisor })).body.data.unresolved.some(row => row.legId === intake.legId));
});

test('an agreeing recount after a contrary closed-bin inventory requires supervisor resolution', async t => {
  const fx = await startApp(t);
  const users = await actors(fx);
  const { operator, supervisor, courier } = users;
  const doc = await label(fx, users);
  const before = (await fx.request('/bin/' + doc.bin.binId, { session: operator })).body.data;
  const net = before.placements.find(row => row.active).weightG;
  const wrong = await inventory(fx, courier, doc.bin, [], net, before.bin.seal);
  const current = await inventory(fx, courier, doc.bin, ['I:DEMO-01'], net, before.bin.seal);
  const hold = (await fx.shift(supervisor)).holds.find(row => row.code === 'INVENTORY_MISMATCH');
  assert.equal(hold.status, 'open');
  const args = { holdId: hold.holdId, resolution: 'inventory_reconciled', basis: 'supervised synthetic recount' };
  assertError(await fx.cmd(operator, 'resolve', { ...args, evidenceIds: [wrong.observationId, current.observationId] }), 403, 'FORBIDDEN_ROLE');
  assertError(await fx.cmd(supervisor, 'resolve', { ...args, evidenceIds: [current.observationId] }), 422, 'INVENTORY_MISMATCH');
  assertOk(await fx.cmd(supervisor, 'resolve', { ...args, evidenceIds: [wrong.observationId, current.observationId] }));
  assert.equal((await fx.shift(supervisor)).holds.find(row => row.holdId === hold.holdId).status, 'resolved');
});

test('a common container with competing joint pairs offers staging and never seals staged contents', async t => {
  const fx = await startApp(t);
  const { operator, supervisor } = await actors(fx);
  const shift = await fx.shift(operator);
  const plan = shift.planId;
  fx.app.db.prepare(`INSERT INTO plan_row(planId,rowId,office,class,kind,category,grade,method,countriesJson,rangesJson,containerDir,waybillDir,rawJson)
    SELECT planId,'TEST-ALTERNATIVE',office,class,kind,category,grade,method,countriesJson,rangesJson,containerDir,'TEST-WAYBILL',rawJson
      FROM plan_row WHERE planId=? AND rowId='R1'`).run(plan);
  const staged = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }));
  assert.equal(staged.outcome, 'stage_offer');
  assert.equal(staged.decision.purpose, 'stage');
  assert.equal(staged.decision.pairs.length, 2);
  const bin = shift.bins.find(row => row.binId === staged.decision.chosenBinId);
  assert.equal(bin.purpose, 'dispatch');
  const placed = assertOk(await fx.cmd(operator, 'place', { decisionId: staged.decision.decisionId, binToken: bin.token },
    { expected: { binRevisions: { [bin.binId]: bin.revision } } }));
  assert.equal(placed.placement.mode, 'staged');
  const detail = (await fx.request('/bin/' + bin.binId, { session: supervisor })).body.data;
  const counted = await inventory(fx, supervisor, detail.bin, ['I:DEMO-01'], detail.placements.find(row => row.active).weightG);
  assertError(await fx.cmd(operator, 'close', { binId: bin.binId, observationId: counted.observationId },
    { expected: { binRevisions: { [bin.binId]: detail.bin.revision } } }), 422, 'BIN_NOT_CERTIFIABLE');
});

// Opt-in acceptance probe for the director's historical replay verifier.
function probeAudit(audit) {
  const alterations = {
    missingPolicy: forged => { forged.inputs.policies = []; },
    courierPlacement: forged => { forged.events.find(event => event.type === 'PLACEMENT_SET').role = 'C'; },
    missing23aCopy: forged => { forged.passport.form23a.copyId = null; },
    missingDueAndBinMember: forged => {
      const bin = forged.passport.bins[0];
      const itemId = bin.itemIds.pop();
      bin.itemCount--;
      forged.passport.due = forged.passport.due.filter(row => row.itemId !== itemId);
    },
  };
  const undeservedPasses = [];
  for (const [name, alter] of Object.entries(alterations)) {
    const forged = structuredClone(audit);
    alter(forged);
    let prev = '0'.repeat(64);
    for (const event of forged.events) {
      event.prevHash = prev;
      if (event.type === 'HANDOFF_RECORDED') {
        const passport = forged.passport;
        passport.evidenceHash = prev;
        delete passport.certificateDigest;
        passport.certificateDigest = digestCanonical(passport);
        event.payload.result.passport = passport;
        event.payload.result.certificateDigest = passport.certificateDigest;
      }
      delete event.hash;
      event.hash = digestCanonical(event);
      prev = event.hash;
    }
    if (verifyAuditObject(forged).ok) undeservedPasses.push(name);
  }
  assert.deepEqual(undeservedPasses, [], 'C5 mutations accepted on a genuine independently rehashed export');
}

test('a claimed attempt with zero sheets needs two distinct complete terminal inspections', async t => {
  const fx = await startApp(t);
  const users = await actors(fx);
  const { operator, supervisor, courier } = users;
  const doc = await label(fx, users);
  const job = await requestPrint(fx, operator, doc);
  assert.equal((await claim(fx, operator, job)).status, 200);
  const zones = { inspectedTray: true, inspectedDestination: true, inspectedJobOutput: true };
  const first = await observedPaper(fx, supervisor, job, doc, [], true, zones);
  const same = await observedPaper(fx, supervisor, job, doc, [], true, zones);
  assertError(await disposition(fx, supervisor, job, doc, [first, same], 'no_output'), 422, 'PRINT_UNCERTAIN');
  const open = await observedPaper(fx, courier, job, doc, [], false, zones);
  assertError(await disposition(fx, supervisor, job, doc, [first, open], 'no_output'), 422, 'PRINT_UNCERTAIN');
  const incomplete = await observedPaper(fx, courier, job, doc, [], true, { ...zones, inspectedTray: false });
  assertError(await disposition(fx, supervisor, job, doc, [first, incomplete], 'no_output'), 422, 'PRINT_UNCERTAIN');
  const second = await observedPaper(fx, courier, job, doc, [], true, zones);
  assertOk(await disposition(fx, supervisor, job, doc, [first, second], 'no_output'));
  assert.equal((await fx.shift(supervisor)).counts.openPrintAttempts, 0);
  assert.ok((await requestPrint(fx, operator, doc, 'replacement')).attemptId);
});

test('same-bin scan submissions from two actors reserve only the first physical cue', async t => {
  const fx = await startApp(t);
  const { operator, supervisor } = await actors(fx);
  const out = await Promise.all([
    fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }),
    fx.cmd(supervisor, 'scan', { identifier: 'DEMO-04', mode: 'wedge' }),
  ]);
  const decisions = out.map(row => assertOk(row));
  assert.deepEqual(decisions.map(row => row.outcome).sort(), ['certified', 'held']);
  const winner = decisions.find(row => row.outcome === 'certified');
  assert.equal(decisions.find(row => row.outcome === 'held').decision.reason, 'PENDING_PHYSICAL_ACTION');
  const usage = (await fx.shift(supervisor)).bins.find(row => row.binId === winner.decision.chosenBinId).capacityUsage;
  assert.deepEqual(usage.itemIds, [winner.item.itemId]);
  assert.equal(fx.app.db.prepare("SELECT count(*) AS count FROM reservation WHERE disposition='live'").get().count, 1);
});
