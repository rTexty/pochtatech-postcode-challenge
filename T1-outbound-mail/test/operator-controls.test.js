import assert from 'node:assert/strict';
import test from 'node:test';
import { assertError, assertOk, closeAndPrint, preparePartialRelease, scanAndPlace, startApp } from '../tests/independent/harness.mjs';
import {
  paperObservation, paperDisposition, paperHistory, pendingCue, scannerEnter,
  retainedObservation, partialEntries, binUpdate, reopenBin, searchParams,
} from '../public/operator-controls.js';

async function sessions(fx) {
  return Object.fromEntries(await Promise.all(['operator', 'supervisor', 'courier']
    .map(async role => [role, await fx.login(role)])));
}

function fields(values) {
  const form = new FormData();
  for (const [key, value] of Object.entries(values)) form.set(key, value);
  return form;
}

async function query(fx, actor, url) {
  const result = await fx.request(url, { session: actor });
  assert.equal(result.status, 200, url);
  return result.body.data ?? result.body;
}

function mark(doc, attempt, location, binToken = '', pages = '1') {
  return fields({ observedDocId: doc.docId, observedRevision: doc.revision,
    observedAttemptId: attempt, location, binToken, pageNumbers: pages });
}
const inspected = fields({ queueStopped: 'true', printContextClosed: 'true', inspectedTray: 'true',
  inspectedDestination: 'true', inspectedJobOutput: 'true', basis: 'Учебный осмотр' });

function observePaper(fx, actor, doc, attempt, facts, copies) {
  return fx.cmd(actor, 'observe', paperObservation(attempt, facts, copies), { expected: { docRevision: doc.revision } });
}
function account(fx, actor, doc, attempt, disposition, observations, copyId = '') {
  const form = fields({ disposition, copyId, basis: 'Учёт по учебному осмотру' });
  for (const id of observations) form.append('observationId', id);
  return fx.cmd(actor, 'paperDisposition', paperDisposition(attempt, form), { expected: { docRevision: doc.revision } });
}
async function claim(fx, actor, doc, mode, priorCopyId = null) {
  const job = assertOk(await fx.cmd(actor, 'print', { docId: doc.docId, mode, priorCopyId },
    { expected: { docRevision: doc.revision } }));
  const out = await fx.request(job.claimPath, { method: 'POST', body: { commandId: job.attemptId }, session: actor });
  assert.equal(out.status, 200);
  assert.ok(out.text.includes(job.attemptId));
  return job.attemptId;
}

test('paper controls preserve A as the physical mark during inspection of B and block pickup', async t => {
  const fx = await startApp(t);
  const actors = await sessions(fx);
  const { operator, supervisor, courier } = actors;
  const { approval, docs } = await preparePartialRelease(fx, { sessions: actors });
  const doc = docs.find(row => row.bin);
  const details = await query(fx, supervisor, '/doc/' + doc.docId);
  const document = { docId: doc.docId, revision: details.document.revision };
  const old = details.effective;
  const audit = await query(fx, supervisor, '/audit');
  const history = paperHistory(audit.events, old.attemptId, details.attempts.find(a => a.attemptId === old.attemptId).claimedAt);
  assertOk(await account(fx, supervisor, document, old.attemptId, 'removed', history.map(w => w.id), old.copyId));
  const replacement = await claim(fx, operator, document, 'replacement', old.copyId);
  const seen = assertOk(await observePaper(fx, supervisor, document, replacement, inspected,
    [mark(document, old.attemptId, 'attached', details.document.inputs.bin.token)]));
  const copy = (await query(fx, supervisor, '/doc/' + doc.docId)).copies.find(row => row.attemptId === replacement);
  assert.equal(copy.observedAttemptId, old.attemptId);
  assertError(await account(fx, supervisor, document, replacement, 'effective', [seen.observationId], copy.copyId), 422, 'PAPER_MISMATCH');
  assertError(await fx.cmd(courier, 'handoff', { mode: 'partial', registeredName: courier.displayName,
    approvalId: approval.approvalId, exclusions: [] }), 422, 'NOT_READY');
});

test('zero and multiple copies carry independent facts through the real paper routes', async t => {
  const fx = await startApp(t);
  const { operator, supervisor, courier } = await sessions(fx);
  const { bin, result } = await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  const revised = (await fx.shift(operator)).bins.find(row => row.binId === bin.binId);
  const detail = await query(fx, operator, '/bin/' + bin.binId);
  const inventory = assertOk(await fx.cmd(supervisor, 'observe', { kind: 'inventory', subjectId: bin.binId,
    evidence: { binToken: bin.token, itemIds: [result.item.itemId], fitObserved: true, seal: 'Учебная пломба',
      grossG: bin.tareG + detail.placements.find(row => row.active).weightG } }, { expected: { binRevisions: { [bin.binId]: revised.revision } } }));
  const closed = assertOk(await fx.cmd(operator, 'close', { binId: bin.binId, observationId: inventory.observationId }, { expected: { binRevisions: { [bin.binId]: revised.revision } } }));
  const doc = { docId: closed.labelDocId, revision: closed.revision };
  const attempt = await claim(fx, operator, doc, 'original');
  assert.throws(() => paperObservation(attempt, fields({ basis: 'осмотр' }), []));
  const first = assertOk(await observePaper(fx, supervisor, doc, attempt, inspected, [])).observationId;
  const same = assertOk(await observePaper(fx, supervisor, doc, attempt, inspected, [])).observationId;
  assertError(await account(fx, supervisor, doc, attempt, 'no_output', [first, same]), 422, 'PRINT_UNCERTAIN');
  const open = fields(Object.fromEntries(inspected));
  open.set('printContextClosed', 'false');
  open.set('inspectedTray', 'false');
  const incomplete = assertOk(await observePaper(fx, courier, doc, attempt, open, [])).observationId;
  assertError(await account(fx, supervisor, doc, attempt, 'no_output', [first, incomplete]), 422, 'PRINT_UNCERTAIN');
  const second = assertOk(await observePaper(fx, courier, doc, attempt, inspected, [])).observationId;
  assert.equal(assertOk(await account(fx, supervisor, doc, attempt, 'no_output', [first, second])).inspectionStatus, 'accounted');

  const replacement = await claim(fx, operator, doc, 'replacement');
  const witnesses = [mark(doc, replacement, 'attached', bin.token), mark(doc, replacement, 'tray', '', '1, 2')];
  const recorded = assertOk(await observePaper(fx, courier, doc, replacement, inspected, witnesses)).observationId;
  const copies = (await query(fx, supervisor, '/doc/' + doc.docId)).copies.filter(row => row.attemptId === replacement);
  assert.equal(copies.length, 2);
  const effective = copies.find(copy => copy.location === 'attached');
  const extra = copies.find(copy => copy.location === 'tray');
  assert.deepEqual(extra.pageNumbers, [1, 2]);
  assertError(await account(fx, supervisor, doc, replacement, 'effective', [recorded], effective.copyId), 422, 'PRINT_UNCERTAIN');
  assertOk(await account(fx, supervisor, doc, replacement, 'removed', [recorded], extra.copyId));
  assert.equal(assertOk(await account(fx, supervisor, doc, replacement, 'effective', [recorded], effective.copyId)).inspectionStatus, 'accounted');

  const user = operator;
  const binBefore = (await fx.shift(user)).bins.find(row => row.binId === bin.binId);
  const match = await query(fx, user, '/search?' + searchParams(fields({ q: doc.docId, kind: 'label', from: '2026-11-27', to: '2026-11-28' })));
  assert.equal(match.results[0].id, doc.docId);
  assert.equal((await query(fx, user, '/search?' + searchParams(fields({ q: doc.docId, from: '2026-11-28' })))).results.length, 0);
  assert.equal((await query(fx, user, '/search?' + searchParams(fields({ q: doc.docId, to: '2026-11-27' })))).results.length, 0);
  const reopen = reopenBin(binBefore.binId, fields({ reason: '  Повторный пересчёт  ' }));
  assertError(await fx.cmd(user, 'reopen', reopen), 403, 'FORBIDDEN_ROLE');
  assertOk(await fx.cmd(supervisor, 'reopen', reopen, { expected: { binRevisions: { [bin.binId]: binBefore.revision } } }));
  assert.equal((await query(fx, user, '/bin/' + bin.binId)).bin.revision, binBefore.revision + 1);
  assert.equal((await query(fx, user, '/doc/' + doc.docId)).document.status, 'superseded');
});

test('floor controller restores cue and guards displaced scanner Enter before explicit place', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const binsBefore = (await fx.shift(operator)).bins;
  const empty = binsBefore.find(bin => bin.state === 'open' && bin.purpose === 'dispatch');
  const edit = binUpdate(fields({ token: empty.token, model: empty.model, containerDir: empty.containerDir,
    waybillDir: empty.waybillDir, number: empty.number, location: 'Стеллаж проверки, полка 8' }), empty);
  assertOk(await fx.cmd(operator, 'saveBin', edit));
  const updated = await fx.shift(operator);
  assert.equal(updated.bins.find(bin => bin.binId === empty.binId).location, edit.location);
  assert.equal(updated.bins.length, binsBefore.length);
  assert.equal(updated.bins.find(bin => bin.binId === empty.binId).revision, empty.revision + 1);
  const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }));
  const reloaded = await fx.shift(operator);
  const audit = await query(fx, operator, '/audit');
  const restored = pendingCue(reloaded, audit.events, operator.actorId);
  assert.equal(restored.item.identifier, 'DEMO-01');
  assert.equal(restored.decision.decisionId, scan.decision.decisionId);
  assert.equal(restored.decision.leaseUntil, scan.decision.leaseUntil);
  assert.equal(restored.canConfirm, true);
  const supervisor = await fx.login('supervisor');
  assert.equal(pendingCue(await fx.shift(supervisor), audit.events, supervisor.actorId).canConfirm, false);
  assert.equal(pendingCue({ ...reloaded, clockAt: restored.decision.leaseUntil }, audit.events, operator.actorId).canConfirm, false);
  const scanner = {}, confirm = {};
  assert.equal(scannerEnter({ key: 'Enter', target: confirm }, scanner), true);
  assert.equal(scannerEnter({ key: 'Enter', target: scanner }, scanner), false);
  assert.equal(scannerEnter({ key: ' ', target: confirm }, scanner), false);
  assert.equal((await fx.shift(operator)).counts.placementConfirmations, 0);
  const bin = reloaded.bins.find(row => row.binId === restored.decision.chosenBinId);
  assertOk(await fx.cmd(operator, 'place', { decisionId: restored.decision.decisionId, binToken: bin.token }, { expected: { binRevisions: { [bin.binId]: bin.revision } } }));
  assert.equal((await fx.shift(operator)).pendingDecision, null);
});

test('retention controls bind each location and evidence and exclude the approving witness', async t => {
  const fx = await startApp(t);
  const { operator, supervisor, courier } = await sessions(fx);
  await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  const shift = await fx.shift(courier);
  const shelf = shift.bins.find(bin => bin.purpose === 'shelf');
  const shelfItem = shift.due.find(item => item.identifier === 'DEMO-15');
  const stage = assertOk(await fx.cmd(operator, 'decide', { legId: shelfItem.legId, purpose: 'stage', targetBinId: shelf.binId },
    { expected: { legRevision: shelfItem.legRevision } }));
  assertOk(await fx.cmd(operator, 'place', { decisionId: stage.decision.decisionId, binToken: shelf.token },
    { expected: { binRevisions: { [shelf.binId]: shelf.revision } } }));
  const shelfInventory = assertOk(await fx.cmd(courier, 'observe', { kind: 'inventory', subjectId: shelf.binId,
    evidence: { binToken: shelf.token, itemIds: [shelfItem.itemId], grossG: shelf.tareG, seal: 'ПОЛКА', fitObserved: false } },
    { expected: { binRevisions: { [shelf.binId]: shelf.revision + 1 } } }));
  const pickup = await query(fx, supervisor, '/pickup');
  for (const [index, item] of pickup.unresolved.entries()) {
    if (!item.holds.length) assertOk(await fx.cmd(operator, 'refer', { subjectKind: 'leg', subjectId: item.legId,
      code: 'INDEX_MISSING', ownerId: supervisor.actorId, dueAt: shift.cutoffAt, basis: 'Учебное исключение' }));
    if (item.itemId === shelfItem.itemId) continue;
    const leg = shift.due.find(row => row.legId === item.legId);
    const entered = fields({ location: index % 2 ? 'Сейф Б' : 'Шкаф А', basis: 'Личный осмотр' });
    assertOk(await fx.cmd(courier, 'observe', retainedObservation(item, entered), { expected: { legRevision: leg.legRevision } }));
  }
  const before = await query(fx, supervisor, '/pickup');
  const manifest = partialEntries(before.unresolved, 'Распоряжение смены', supervisor.actorId);
  assert.deepEqual(new Set(manifest.map(row => row.location)), new Set(['Шкаф А', 'Сейф Б', 'shelf-observed']));
  assert.equal(manifest.find(row => row.itemId === shelfItem.itemId).segregationObservationId, shelfInventory.observationId);
  assert.deepEqual(partialEntries(before.unresolved, 'Распоряжение смены', courier.actorId).map(row => row.location), ['shelf-observed']);
  const until = '2026-11-27T17:30:00.000Z';
  const policy = assertOk(await fx.cmd(supervisor, 'enablePartial', { basis: 'Учебная политика', validUntil: until }));
  const args = { expiresAt: until, policyId: policy.policyId };
  assertError(await fx.cmd(supervisor, 'approvePartial', { ...args, entries: manifest.map(row => ({ ...row, location: 'Шкаф А' })) }), 422, 'PARTIAL_MANIFEST_INVALID');
  const approved = assertOk(await fx.cmd(supervisor, 'approvePartial', { ...args, entries: manifest }));
  await closeAndPrint(fx, { operator, supervisor });
  const handoff = assertOk(await fx.cmd(courier, 'handoff', { mode: 'partial', approvalId: approved.approvalId,
    registeredName: courier.displayName, exclusions: [] }));
  const locations = rows => Object.fromEntries(rows.map(row => [row.itemId, [row.location, row.segregationObservationId]]));
  assert.deepEqual(locations(handoff.passport.exclusionManifest), locations(manifest));
});
