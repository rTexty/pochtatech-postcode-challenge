import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { executeCommand } from '../src/commands.js';
import { openDatabase, one } from '../src/db.js';
import { loadSeedFile, seedScenario } from '../src/seed.js';
import { verifyAuditObject } from '../src/audit.js';
import { assertError, assertOk, auditOf, closeAndPrint, preparePartialRelease, scanAndPlace, startApp } from '../tests/independent/harness.mjs';

function successorInput(db, predecessorLegId, sourceRecordId, destinationIndex = '100000') {
  const fact = one(db, "SELECT factId FROM fact WHERE legId=? AND field='identifier'", predecessorLegId);
  return { predecessorLegId, type: 'redirected', destinationIndex, sourceRecordId,
    basis: 'synthetic route notice', evidenceFactIds: [fact.factId] };
}

test('claimed archive paper blocks pickup and historical documents remain searchable', async t => {
  const fx = await startApp(t);
  const sessions = Object.fromEntries(await Promise.all(['operator', 'supervisor', 'courier']
    .map(async role => [role, await fx.login(role)])));
  const { operator, supervisor, courier } = sessions;
  const oldLeg = (await fx.request('/item/DEMO-16', { session: supervisor })).body.data.item.legId;
  const held = assertOk(await fx.cmd(supervisor, 'supersedeLeg', successorInput(fx.app.db, oldLeg, 'synthetic-held-notice', '999999'),
    { expected: { legRevision: 1 } }));
  assert.equal(assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-16', mode: 'wedge' })).outcome, 'held');
  const { approval, docs } = await preparePartialRelease(fx, { sessions });
  const { docId } = docs[0];
  const { document } = (await fx.request('/doc/' + docId, { session: operator })).body.data;
  const expected = { docRevision: document.revision };
  const job = assertOk(await fx.cmd(operator, 'print', { docId, mode: 'archive' }, { expected }));
  assert.equal((await fx.request(job.claimPath, { method: 'POST', session: operator, body: { commandId: 'archive-claim' } })).status, 200);
  const transfer = { mode: 'partial', approvalId: approval.approvalId, registeredName: courier.displayName };
  const blocked = assertError(await fx.cmd(courier, 'handoff', transfer), 422, 'NOT_READY');
  assert.ok(blocked.details.reasons.some(reason => reason.code === 'PRINT_UNCERTAIN'));
  const observed = assertOk(await fx.cmd(supervisor, 'observe', {
    kind: 'paper', subjectId: job.attemptId,
    evidence: { attemptId: job.attemptId, printContextClosed: true, queueStopped: true, basis: 'synthetic terminal inspection',
      copies: [{ observedDocId: docId, observedRevision: document.revision, observedAttemptId: job.attemptId, location: 'tray', pageNumbers: [1] }] },
  }, { expected }));
  const copy = one(fx.app.db, 'SELECT copyId FROM copy WHERE observationId=?', observed.observationId);
  assertOk(await fx.cmd(supervisor, 'paperDisposition', {
    attemptId: job.attemptId, copyId: copy.copyId, observationIds: [observed.observationId], disposition: 'archive', basis: 'synthetic archive set filed',
  }, { expected }));
  const receipt = assertOk(await fx.cmd(courier, 'handoff', transfer));
  assert.equal(receipt.passport.due.length, 19);
  assert.equal(receipt.passport.bins.flatMap(bin => bin.itemIds).length, 15);
  assert.deepEqual(receipt.passport.due.filter(row => row.itemId === held.itemId).map(row => row.disposition).sort(),
    ['excluded-held', 'fulfilled-by-successor']);
  assert.equal(receipt.passport.exclusionManifest.filter(row => row.itemId === held.itemId).length, 1);
  assert.equal(receipt.passport.exclusionManifest.find(row => row.itemId === held.itemId).legId, held.legId);
  const qr = (await fx.request(receipt.passportPath, { session: courier })).body.data.qrText;
  assertOk(await fx.cmd(supervisor, 'reset', { scenarioId: 'baseline' }));
  const archived = await fx.request('/search?kind=label&q=' + encodeURIComponent(docId), { session: operator });
  assert.equal(archived.body.data.results[0]?.id, docId);
  assert.equal(archived.body.data.results[0]?.status, 'archived');
  assert.equal((await fx.request('/search?kind=label&from=garbage', { session: operator })).status, 400);
  assert.equal((await fx.request('/search?kind=label&from=2026-02-30', { session: operator })).status, 400);
  const reprint = assertOk(await fx.cmd(operator, 'print', { docId, mode: 'archive' }, { expected }));
  const archive = await fx.request(reprint.claimPath, { method: 'POST', session: operator, body: { commandId: 'historic-archive-claim' } });
  assert.equal(archive.status, 200);
  assert.match(archive.text, /Архивная копия/);
  assert.equal((await fx.request('/pickup', { session: courier })).body.data.counts.unresolvedPrints, 1);
  const nextAudit = verifyAuditObject(await auditOf(fx, supervisor));
  assert.equal(nextAudit.ok, true, nextAudit.errors.join(' | '));
  const historicalAudit = (await fx.request('/audit?batchId=' + receipt.passport.batchId, { session: courier })).body;
  const verified = verifyAuditObject(historicalAudit, qr);
  assert.equal(verified.ok, true, verified.errors.join(' | '));
});

test('successor links retain the confirmed placement and reject historical and foreign evidence', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const { result, bin, placement } = await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  const predecessor = result.item.legId;
  const args = successorInput(fx.app.db, predecessor, 'synthetic-route-notice-1');
  const foreignLeg = (await fx.request('/item/DEMO-02', { session: supervisor })).body.data.item.legId;
  const foreignEvidence = successorInput(fx.app.db, foreignLeg, 'synthetic-foreign-notice').evidenceFactIds;
  const expected = { legRevision: 1 };
  assertError(await fx.cmd(operator, 'supersedeLeg', args, { expected }), 403, 'FORBIDDEN_ROLE');
  assertError(await fx.cmd(supervisor, 'supersedeLeg', { ...args, evidenceFactIds: foreignEvidence }, { expected }), 422, 'SUCCESSOR_EVIDENCE_INVALID');
  const next = assertOk(await fx.cmd(supervisor, 'supersedeLeg', args, { expected }));
  const duplicate = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }));
  assert.equal(duplicate.item.legId, next.legId);
  assert.equal(duplicate.placement.placementId, placement.placementId);
  assert.equal(duplicate.placement.legId, predecessor);
  assert.equal(duplicate.placement.binId, bin.binId);
  assertError(await fx.cmd(supervisor, 'supersedeLeg', { ...args, sourceRecordId: 'synthetic-route-notice-2' }, { expected }), 409, 'LEG_NOT_ACTIVE');
  assertError(await fx.cmd(operator, 'decide', { legId: predecessor, purpose: 'stage' }, { expected }), 409, 'LEG_NOT_ACTIVE');
  const shift = await fx.shift(operator);
  assert.equal(shift.counts.due, 18);
  const legs = shift.due.filter(row => row.itemId === result.item.itemId);
  assert.equal(legs.find(row => row.legId === predecessor).successorLegId, next.legId);
  assert.equal(legs.find(row => row.legId === next.legId).status, 'due');
  const pickup = (await fx.request('/pickup', { session: supervisor })).body.data;
  assert.deepEqual(pickup.unresolved.filter(row => row.itemId === result.item.itemId).map(row => row.legId), [next.legId]);
  const pending = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-02', mode: 'wedge' }));
  assert.equal(pending.outcome, 'certified');
  assertError(await fx.cmd(supervisor, 'supersedeLeg', successorInput(fx.app.db, foreignLeg, 'synthetic-pending-notice'), { expected }),
    409, 'PENDING_PHYSICAL_ACTION');
  assertError(await fx.cmd(supervisor, 'reset', { scenarioId: 'baseline' }), 409, 'PENDING_PHYSICAL_ACTION');
  assert.equal((await fx.shift(operator)).pendingDecision.decisionId, pending.decision.decisionId);
  const verified = verifyAuditObject(await auditOf(fx, supervisor));
  assert.equal(verified.ok, true, verified.errors.join(' | '));
});

test('full handoff releases a successor chain once after a fresh physical action', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const courier = await fx.login('courier');
  const rehearsal = assertOk(await fx.cmd(supervisor, 'reset', { scenarioId: 'rehearsal' }));
  assertOk(await fx.cmd(supervisor, 'activatePlan', { planId: 'plan-' + rehearsal.streamId + '-v2' }));
  const old = await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  const startLeg = old.result.item.legId;
  const replace = async (legId, notice) => assertOk(await fx.cmd(supervisor, 'supersedeLeg',
    successorInput(fx.app.db, legId, notice), { expected: { legRevision: 1 } }));
  const middle = await replace(startLeg, 'synthetic-redirect-1');
  const last = await replace(middle.legId, 'synthetic-redirect-2');
  const removal = assertOk(await fx.cmd(operator, 'decide', { legId: last.legId, purpose: 'remove', placementId: old.placement.placementId },
    { expected: { legRevision: 1 } }));
  const bin = (await fx.shift(operator)).bins.find(row => row.binId === old.bin.binId);
  const removed = assertOk(await fx.cmd(operator, 'remove', { decisionId: removal.decision.decisionId, placementId: old.placement.placementId, binToken: bin.token },
    { expected: { binRevisions: { [bin.binId]: bin.revision } } }));
  assert.equal(removed.placementId, old.placement.placementId);
  const replacement = await scanAndPlace(fx, { operator, identifier: 'DEMO-01', commandPrefix: 'successor-demo01' });
  assert.equal(replacement.placement.placement.legId, last.legId);
  for (let i = 2; i <= 18; i++) {
    const identifier = 'DEMO-' + String(i).padStart(2, '0');
    if (i >= 16) {
      const before = (await fx.request('/item/' + identifier, { session: supervisor })).body.data.item;
      await replace(before.legId, 'synthetic-recovery-' + i);
    }
    await scanAndPlace(fx, { operator, identifier });
  }
  await closeAndPrint(fx, { operator, supervisor });
  const receipt = assertOk(await fx.cmd(courier, 'handoff', { mode: 'full', registeredName: courier.displayName }));
  const positions = receipt.passport.due.filter(row => row.itemId === last.itemId);
  assert.equal(positions.length, 3);
  assert.equal(positions.find(row => row.legId === startLeg).successorLegId, middle.legId);
  assert.equal(positions.find(row => row.legId === middle.legId).successorLegId, last.legId);
  assert.equal(positions.find(row => row.legId === last.legId).disposition, 'released');
  assert.equal(receipt.passport.due.length, 23);
  assert.equal(receipt.passport.bins.flatMap(row => row.itemIds).length, 18);
  assertError(await fx.cmd(supervisor, 'supersedeLeg', successorInput(fx.app.db, last.legId, 'synthetic-post-receipt'),
    { expected: { legRevision: 1 } }), 409, 'BATCH_RELEASED');
  const { qrText, body } = (await fx.request(receipt.passportPath, { session: courier })).body.data;
  assert.deepEqual(body, receipt.passport);
  const verified = verifyAuditObject(await auditOf(fx, courier), qrText);
  assert.equal(verified.ok, true, verified.errors.join(' | '));
});

test('an explicit fictional organizer country governs both route and bin provisioning', async t => {
  const fx = await startApp(t);
  const file = path.join(fx.tempRoot, 'data', 'sample-surrogate.json');
  const seed = JSON.parse(fs.readFileSync(file));
  seed.demo[0].fixture = { ...seed.demo[0].fixture, country: '999' };
  seed.plan = seed.plan.map(row => row.map((value, i) => i === 6 ? '999' : value));
  fs.writeFileSync(file, JSON.stringify(seed));
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const shift = seedScenario(db, { ...loadSeedFile(file), datasetKey: 'organizer' });
  const actor = one(db, "SELECT * FROM actor WHERE role='O'");
  const outcome = executeCommand(db, actor, {
    type: 'scan', commandId: 'overlay-scan', batchId: shift.batchId, args: { identifier: 'DEMO-01', mode: 'wedge' },
  });
  assert.equal(outcome.body.data.result.outcome, 'certified');
});
