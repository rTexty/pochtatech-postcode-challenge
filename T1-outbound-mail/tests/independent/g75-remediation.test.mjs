import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, assertOk, assertError, scanAndPlace, preparePartialRelease, closeAndPrint, auditOf } from './harness.mjs';

async function sessions(fx) {
  return Object.fromEntries(await Promise.all(['operator', 'supervisor', 'courier'].map(async role => [role, await fx.login(role)])));
}

async function prepareMoveCue(fx, operator) {
  const placed = await scanAndPlace(fx, { operator, identifier: 'DEMO-14' });
  const target = assertOk(await fx.cmd(operator, 'saveBin', {
    binId: null, token: 'BIN-B07B', floorOrder: 50, location: 'тестовая зона', purpose: 'dispatch',
    containerDir: 'У-3', waybillDir: 'Н-3', contentType: 'Письменная корреспонденция', type: 'Мешок',
    model: 'training-large', number: 'B7B', seal: null, grossG: null, weightMode: 'calculated',
  }), 'create move target');
  const item = (await fx.request('/item/DEMO-14', { session: operator })).body.data;
  const cue = assertOk(await fx.cmd(operator, 'decide', {
    legId: item.item.legId, purpose: 'move', placementId: placed.placement.placementId, targetBinId: target.binId,
  }, { expected: { legRevision: item.item.legRevision } }), 'move decision');
  assert.equal(cue.outcome, 'certified');
  return { placed, target, item, cue };
}

async function searchRow(fx, session, identifier) {
  const rows = (await fx.request('/search?kind=item&q=' + encodeURIComponent(identifier), { session })).body.data.results;
  assert.equal(rows.length, 1, JSON.stringify(rows));
  return rows[0];
}

test('mutation endpoints reject unsupported media types with structured 415 and no mutation', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const shift = await fx.shift(operator);
  const command = { type: 'scan', commandId: 'media-type-probe', batchId: shift.batchId,
    expected: { batchRevision: shift.revision }, args: { identifier: 'DEMO-01', mode: 'wedge' } };
  const plain = await fx.request('/cmd', { method: 'POST', rawBody: JSON.stringify(command), session: operator,
    headers: { 'content-type': 'text/plain' } });
  assertError({ status: plain.status, body: plain.body }, 415, 'UNSUPPORTED_MEDIA_TYPE', 'text/plain command');
  const loginPlain = await fx.request('/login', { method: 'POST', rawBody: JSON.stringify({ username: 'courier', password: 'courier-demo' }),
    headers: { 'content-type': 'text/plain' } });
  assertError({ status: loginPlain.status, body: loginPlain.body }, 415, 'UNSUPPORTED_MEDIA_TYPE', 'text/plain login');
  const audit = await auditOf(fx, operator);
  assert.equal(audit.events.filter(event => event.type === 'SCAN_RECORDED').length, 0);
  const good = await fx.request('/cmd', { method: 'POST', rawBody: JSON.stringify({ ...command, commandId: 'media-type-good' }), session: operator,
    headers: { 'content-type': 'application/json; charset=utf-8' } });
  assert.equal(good.status, 200, good.text);
  assert.equal(good.body.data.result.outcome, 'certified');
});

test('oversized mutation body returns structured 413, no partial mutation, and server remains usable', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const shift = await fx.shift(operator);
  const command = { type: 'scan', commandId: 'oversize-probe', batchId: shift.batchId,
    expected: { batchRevision: shift.revision }, args: { identifier: 'DEMO-01', mode: 'wedge', pad: 'x'.repeat(2_100_000) } };
  const large = await fx.request('/cmd', { method: 'POST', rawBody: JSON.stringify(command), session: operator });
  assertError({ status: large.status, body: large.body }, 413, 'REQUEST_TOO_LARGE', 'oversized command');
  const audit = await auditOf(fx, operator);
  assert.equal(audit.events.filter(event => event.type === 'SCAN_RECORDED').length, 0);
  const after = await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  assert.equal(after.result.outcome, 'certified');
});

test('shipment lookup exposes active, pending, placed and held states with physical location', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  const heldScan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-16', mode: 'wedge' }), 'scan held DEMO-16');
  assert.equal(heldScan.outcome, 'held');

  const placed = (await fx.request('/search?kind=item&q=DEMO-01', { session: operator })).body.data.results;
  assert.equal(placed.length, 1);
  assert.equal(placed[0].kind, 'item');
  assert.equal(placed[0].identifier, 'DEMO-01');
  assert.equal(placed[0].status, 'placed');
  assert.equal(placed[0].location.binToken, 'BIN-B04');
  assert.match(placed[0].location.physical, /стеллаж/);
  assert.ok(placed[0].batchId);
  assert.equal(placed[0].historical, false);

  const held = (await fx.request('/search?kind=item&q=DEMO-16', { session: operator })).body.data.results;
  assert.equal(held.length, 1);
  assert.equal(held[0].status, 'held');
  assert.ok(held[0].holds.length > 0);
  assert.ok(held[0].nextAction.length > 0);

  const generic = (await fx.request('/search?q=DEMO-01', { session: operator })).body.data.results;
  assert.ok(generic.some(row => row.kind === 'item' && row.status === 'placed'));

  const unconfirmed = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-02', mode: 'wedge' }), 'scan unconfirmed DEMO-02');
  assert.equal(unconfirmed.outcome, 'certified');
  const pending = await searchRow(fx, operator, 'DEMO-02');
  const proposedBin = (await fx.shift(operator)).bins.find(row => row.binId === unconfirmed.decision.chosenBinId);
  assert.equal(pending.status, 'certified-pending');
  assert.equal(pending.nextAction, 'confirm-or-investigate-placement');
  assert.equal(pending.location, null);
  assert.equal(pending.physicalCustody, null);
  assert.equal(pending.proposedLocation.binId, proposedBin.binId);
  assert.equal(pending.proposedLocation.binToken, proposedBin.token);
  assert.equal(pending.proposedLocation.state, 'open');
});


test('pending stage instruction exposes only the proposed temporary location', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const shift = await fx.shift(operator);
  fx.app.db.prepare(`INSERT INTO plan_row(planId,rowId,office,class,kind,category,grade,method,countriesJson,rangesJson,containerDir,waybillDir,rawJson)
    SELECT planId,'TEST-LOOKUP-ALTERNATIVE',office,class,kind,category,grade,method,countriesJson,rangesJson,containerDir,'TEST-WAYBILL',rawJson
      FROM plan_row WHERE planId=? AND rowId='R1'`).run(shift.planId);
  const staged = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }), 'stage-offer scan');
  assert.equal(staged.outcome, 'stage_offer');
  assert.equal(staged.decision.purpose, 'stage');
  const pending = await searchRow(fx, operator, 'DEMO-01');
  const proposedBin = (await fx.shift(operator)).bins.find(row => row.binId === staged.decision.chosenBinId);
  assert.equal(pending.status, 'instruction-pending', JSON.stringify(pending));
  assert.equal(pending.nextAction, 'confirm-or-investigate-placement');
  assert.equal(pending.location, null);
  assert.equal(pending.physicalCustody, null);
  assert.equal(pending.proposedLocation.binId, proposedBin.binId);
  assert.equal(pending.proposedLocation.binToken, proposedBin.token);
  const placed = assertOk(await fx.cmd(operator, 'place', { decisionId: staged.decision.decisionId, binToken: proposedBin.token }, {
    expected: { binRevisions: { [proposedBin.binId]: proposedBin.revision } },
  }), 'confirm staged placement');
  assert.equal(placed.placement.mode, 'staged');
  const row = await searchRow(fx, operator, 'DEMO-01');
  assert.equal(row.status, 'staged');
  assert.equal(row.nextAction, 'resolve-staging');
  assert.equal(row.location.binId, proposedBin.binId);
  assert.equal(row.location.active, true);
  assert.equal(row.proposedLocation, null);
});

test('post-release lookup and pickup journal preserve released placement history and archived stream matches', async t => {
  const fx = await startApp(t);
  const actors = await sessions(fx);
  const { approval } = await preparePartialRelease(fx, { sessions: actors });
  const transfer = { mode: 'partial', approvalId: approval.approvalId, registeredName: actors.courier.displayName };
  const receipt = assertOk(await fx.cmd(actors.courier, 'handoff', transfer), 'partial handoff');

  const pickup = (await fx.request('/pickup', { session: actors.courier })).body.data;
  const releasedRow = pickup.due.find(row => row.identifier === 'DEMO-01');
  assert.equal(releasedRow.releaseDisposition, 'released');
  assert.equal(releasedRow.placement?.token, 'BIN-B04');
  const retainedRow = pickup.due.find(row => row.identifier === 'DEMO-16');
  assert.equal(retainedRow.releaseDisposition, 'excluded-held');

  const released = (await fx.request('/search?kind=item&q=DEMO-01', { session: actors.operator })).body.data.results;
  assert.equal(released[0].status, 'released');
  assert.equal(released[0].location.binToken, 'BIN-B04');
  assert.equal(released[0].releaseDisposition, 'released');
  assert.equal(released[0].receiptId, receipt.receiptId);

  assertOk(await fx.cmd(actors.supervisor, 'reset', { scenarioId: 'baseline' }), 'reset after terminal release');
  const matches = (await fx.request('/search?kind=item&q=DEMO-01', { session: actors.operator })).body.data.results;
  assert.ok(matches.length >= 2, JSON.stringify(matches));
  assert.ok(matches.some(row => row.historical === true && row.status === 'released' && row.receiptId === receipt.receiptId));
  assert.ok(matches.some(row => row.historical === false && row.batchId !== receipt.passport.batchId));
});

test('printable label layout keeps metadata and fixture disclaimer in separate boxes', async t => {
  const fx = await startApp(t);
  const actors = await sessions(fx);
  const { docs } = await preparePartialRelease(fx, { sessions: actors });
  const label = docs.find(doc => doc.kind === 'label');
  const info = (await fx.request('/doc/' + label.docId, { session: actors.operator })).body.data;
  assert.equal(info.document.pageCount, 1);
  const html = Buffer.from((await fx.request('/doc/' + label.docId + '/view', { session: actors.operator })).text).toString();
  assert.match(html, /class="demo"/);
  assert.match(html, /class="mark"/);
  assert.match(html, /label-meta/);
  assert.match(html, /@page\{size:100mm 70mm;margin:0\}/);
  assert.equal((html.match(/Предпросмотр · не для отгрузки/g) ?? []).length, 1);
  assert.doesNotMatch(html, /position:fixed/);
  assert.match(html, /code\{font-family:'Golos Text',system-ui,sans-serif;overflow-wrap:anywhere;word-break:break-all\}/);
  assert.match(html, /final-block\{break-inside:avoid;page-break-inside:avoid\}/);
  assert.doesNotMatch(html, /\.a4-page\{@page/);
  const form = docs.find(doc => doc.kind === 'form23a');
  const formHtml = Buffer.from((await fx.request('/doc/' + form.docId + '/view', { session: actors.operator })).text).toString();
  assert.match(formHtml, /@page\{size:A4 portrait;margin:0\}/);
  assert.doesNotMatch(formHtml, /@page\{size:100mm 70mm/);
  assert.doesNotMatch(formHtml, /\.a4-page\{@page/);
});

test('document lookup resolves labels and forms by member-bin physical token without mixing kinds', async t => {
  const fx = await startApp(t);
  const actors = await sessions(fx);
  const { approval, docs } = await preparePartialRelease(fx, { sessions: actors });
  const label = docs.find(doc => doc.kind === 'label' && doc.bin.token === 'BIN-B04');
  const form = docs.find(doc => doc.kind === 'form23a');
  assert.ok(label, 'BIN-B04 label missing from prepared release');

  const search = async (query) => (await fx.request('/search?' + new URLSearchParams(query), { session: actors.operator })).body.data.results;
  const labelHits = await search({ kind: 'label', q: 'BIN-B04' });
  assert.ok(labelHits.some(row => row.id === label.docId && row.status === 'current'), JSON.stringify(labelHits));
  assert.ok(!labelHits.some(row => row.id === form.docId));
  const formHits = await search({ kind: 'form23a', q: 'BIN-B04' });
  assert.deepEqual(formHits.map(row => row.id), [form.docId]);
  assert.equal((await search({ kind: 'label', q: 'BIN-B02' })).length, 0);
  assert.equal((await search({ kind: 'form23a', q: 'BIN-B02' })).length, 0);
  assert.ok((await search({ kind: 'label', q: label.docId })).some(row => row.id === label.docId));
  assert.ok((await search({ kind: 'form23a', q: form.docId, destination: 'У-2' })).some(row => row.id === form.docId));

  const receipt = assertOk(await fx.cmd(actors.courier, 'handoff', { mode: 'partial', approvalId: approval.approvalId, registeredName: actors.courier.displayName }), 'handoff for archive scope');
  assert.ok(receipt.receiptId);
  assertOk(await fx.cmd(actors.supervisor, 'reset', { scenarioId: 'baseline' }), 'reset after terminal release');
  const archivedLabels = await search({ kind: 'label', q: 'BIN-B04' });
  assert.ok(archivedLabels.some(row => row.id === label.docId && row.status === 'archived'), JSON.stringify(archivedLabels));
  const archivedForms = await search({ kind: 'form23a', q: 'BIN-B04' });
  assert.ok(archivedForms.some(row => row.id === form.docId && row.status === 'archived'), JSON.stringify(archivedForms));
  const dated = await search({ kind: 'form23a', q: 'BIN-B04', from: '2026-11-27', to: '2026-11-28' });
  assert.ok(dated.some(row => row.id === form.docId));
});

test('redirected leg lookup separates superseded custody history from successor authority', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const placed = await scanAndPlace(fx, { operator, identifier: 'DEMO-01' });
  assert.equal(placed.result.outcome, 'certified');
  const beforeRows = (await fx.request('/search?kind=item&q=DEMO-01', { session: operator })).body.data.results;
  assert.equal(beforeRows.length, 1);
  assert.equal(beforeRows[0].status, 'placed');
  assert.equal(beforeRows[0].nextAction, 'close-bin-after-inventory');

  const item = (await fx.request('/item/DEMO-01', { session: supervisor })).body.data;
  const predecessor = item.item.legId;
  const identifierFact = item.facts.find(fact => fact.legId === predecessor && fact.field === 'identifier');
  assert.ok(identifierFact, 'identifier fact missing');
  const redirected = assertOk(await fx.cmd(supervisor, 'supersedeLeg', {
    predecessorLegId: predecessor,
    type: 'redirected',
    destinationIndex: '100000',
    sourceRecordId: 'synthetic-successor-redirect',
    basis: 'Учебная повторная маршрутизация',
    evidenceFactIds: [identifierFact.factId],
  }, { expected: { legRevision: item.item.legRevision } }), 'supersede DEMO-01');
  const successor = redirected.legId;
  assert.notEqual(successor, predecessor);

  const pickup = (await fx.request('/pickup', { session: supervisor })).body.data;
  assert.ok(pickup.unresolved.some(row => row.legId === successor && row.reason === 'NOT_PLACED'), JSON.stringify(pickup.unresolved.filter(row => row.identifier === 'DEMO-01')));
  const rows = (await fx.request('/search?kind=item&q=DEMO-01', { session: operator })).body.data.results;
  const successorRow = rows.find(row => row.legId === successor);
  const predecessorRow = rows.find(row => row.legId === predecessor);
  assert.ok(successorRow && predecessorRow, JSON.stringify(rows));
  assert.equal(predecessorRow.status, 'superseded');
  assert.equal(predecessorRow.nextAction, 'superseded-by-successor');
  assert.equal(predecessorRow.successorLegId, successor);
  assert.equal(predecessorRow.location.binToken, 'BIN-B04');
  assert.equal(predecessorRow.location.releaseAuthority, false);
  assert.equal(successorRow.status, 'custody-reconciliation');
  assert.equal(successorRow.nextAction, 'remove-and-reassess');
  assert.equal(successorRow.location, null);
  assert.equal(successorRow.physicalCustody.binToken, 'BIN-B04');
  assert.equal(successorRow.physicalCustody.active, true);
  assert.equal(successorRow.physicalCustody.placementLegId, predecessor);
  assert.ok(!rows.some(row => row.nextAction === 'close-bin-after-inventory'), JSON.stringify(rows));

  const active = (await fx.request('/item/DEMO-01', { session: operator })).body.data.placement;
  const removeDecision = assertOk(await fx.cmd(operator, 'decide', {
    legId: successor,
    purpose: 'remove',
    placementId: active.placementId,
  }, { expected: { legRevision: 1 } }), 'remove decision for successor');
  const pendingRows = (await fx.request('/search?kind=item&q=DEMO-01', { session: operator })).body.data.results;
  const pendingSuccessor = pendingRows.find(row => row.legId === successor);
  const pendingPredecessor = pendingRows.find(row => row.legId === predecessor);
  assert.equal(pendingSuccessor.status, 'removal-pending');
  assert.equal(pendingSuccessor.nextAction, 'confirm-removal');
  assert.equal(pendingSuccessor.decision.purpose, 'remove');
  assert.equal(pendingSuccessor.location, null);
  assert.equal(pendingSuccessor.physicalCustody.binToken, 'BIN-B04');
  assert.equal(pendingSuccessor.physicalCustody.active, true);
  assert.equal(pendingPredecessor.status, 'superseded');
  assert.equal(pendingPredecessor.nextAction, 'superseded-by-successor');
  assert.equal(pendingPredecessor.physicalCustody.binToken, 'BIN-B04');
  const pendingPickup = (await fx.request('/pickup', { session: supervisor })).body.data;
  assert.ok(pendingPickup.unresolved.some(row => row.legId === successor), JSON.stringify(pendingPickup.unresolved.filter(row => row.identifier === 'DEMO-01')));
  const refreshedRows = (await fx.request('/search?kind=item&q=DEMO-01', { session: operator })).body.data.results;
  assert.equal(refreshedRows.find(row => row.legId === successor).status, 'removal-pending');
  const removalShift = await fx.shift(operator);
  const removalBin = removalShift.bins.find(row => row.token === 'BIN-B04');
  assertOk(await fx.cmd(operator, 'remove', {
    decisionId: removeDecision.decision.decisionId,
    placementId: active.placementId,
    binToken: 'BIN-B04',
  }, { expected: { binRevisions: { [removalBin.binId]: removalBin.revision } } }), 'confirm removal');
  const afterRemoval = (await fx.request('/search?kind=item&q=DEMO-01', { session: operator })).body.data.results;
  const removedSuccessor = afterRemoval.find(row => row.legId === successor);
  assert.equal(removedSuccessor.status, 'due');
  assert.equal(removedSuccessor.nextAction, 'scan-or-verify');
  assert.equal(removedSuccessor.location, null);
  assert.equal(removedSuccessor.physicalCustody.active, false);

  const scanAgain = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-01', mode: 'wedge' }), 'scan redirected successor');
  assert.equal(scanAgain.outcome, 'certified');
  assert.equal(scanAgain.item.legId, successor);
  const shift = await fx.shift(operator);
  const bin = shift.bins.find(row => row.binId === scanAgain.decision.chosenBinId);
  assertOk(await fx.cmd(operator, 'place', { decisionId: scanAgain.decision.decisionId, binToken: bin.token }, {
    expected: { binRevisions: { [bin.binId]: bin.revision } },
  }), 'authorized re-placement');
  const afterPlacement = (await fx.request('/search?kind=item&q=DEMO-01', { session: operator })).body.data.results;
  const placedSuccessor = afterPlacement.find(row => row.legId === successor);
  const oldLeg = afterPlacement.find(row => row.legId === predecessor);
  assert.equal(placedSuccessor.status, 'placed');
  assert.equal(placedSuccessor.nextAction, 'close-bin-after-inventory');
  assert.equal(placedSuccessor.location.placementLegId, successor);
  assert.equal(oldLeg.status, 'superseded');
  assert.equal(oldLeg.nextAction, 'superseded-by-successor');

  const courier = await fx.login('courier');
  for (let n = 2; n <= 15; n += 1) {
    await scanAndPlace(fx, { operator, identifier: `DEMO-${String(n).padStart(2, '0')}` });
  }
  const pickupBefore = (await fx.request('/pickup', { session: supervisor })).body.data;
  const entries = pickupBefore.unresolved.map((row) => ({
    itemId: row.itemId,
    legId: row.legId,
    ownerId: 'actor-supervisor',
    reason: row.holds[0]?.code,
    location: 'зона сортировки',
    basis: 'redirected successor terminal test retention witness',
    authorizedBy: 'actor-supervisor',
    authorizedAt: '2026-11-27T16:00:00.000Z',
  }));
  for (const row of entries) {
    const current = pickupBefore.unresolved.find(item => item.itemId === row.itemId);
    const leg = (await fx.request('/item/' + encodeURIComponent(current.itemId), { session: operator })).body.data.item;
    assertOk(await fx.cmd(courier, 'observe', { kind: 'retained', subjectId: row.itemId,
      evidence: { legId: row.legId, location: row.location, basis: 'synthetic custody witness' } }, { expected: { legRevision: leg.legRevision } }));
  }
  const grant = assertOk(await fx.cmd(supervisor, 'enablePartial', { basis: 'redirected successor terminal test policy', validUntil: '2026-11-27T17:30:00.000Z' }));
  const approval = assertOk(await fx.cmd(supervisor, 'approvePartial', { entries, expiresAt: '2026-11-27T17:30:00.000Z', policyId: grant.policyId }), 'approve redirected terminal partial');
  await closeAndPrint(fx, { operator, supervisor });
  const receipt = assertOk(await fx.cmd(courier, 'handoff', { mode: 'partial', approvalId: approval.approvalId, registeredName: courier.displayName }), 'redirected terminal handoff');
  const terminalRows = (await fx.request('/search?kind=item&q=DEMO-01', { session: operator })).body.data.results;
  const terminalSuccessor = terminalRows.find(row => row.legId === successor);
  const terminalPredecessor = terminalRows.find(row => row.legId === predecessor);
  assert.equal(terminalSuccessor.status, 'released');
  assert.equal(terminalSuccessor.releaseDisposition, 'released');
  assert.equal(terminalSuccessor.receiptId, receipt.receiptId);
  assert.equal(terminalSuccessor.nextAction, 'archive-or-certificate');
  assert.equal(terminalPredecessor.status, 'superseded');
  assert.equal(terminalPredecessor.releaseDisposition, 'fulfilled-by-successor');
  assert.equal(terminalPredecessor.nextAction, 'superseded-by-successor');

  assertOk(await fx.cmd(supervisor, 'reset', { scenarioId: 'baseline' }), 'reset after redirected release');
  const historicalRows = (await fx.request('/search?kind=item&q=DEMO-01', { session: operator })).body.data.results;
  assert.ok(historicalRows.some(row => row.legId === successor && row.historical === true && row.status === 'released'), JSON.stringify(historicalRows));
  assert.ok(historicalRows.some(row => row.legId === predecessor && row.historical === true && row.status === 'superseded'), JSON.stringify(historicalRows));
  assert.ok(historicalRows.some(row => row.historical === false && !['released', 'superseded'].includes(row.status)), JSON.stringify(historicalRows));
});

test('pending move and removal keep actual custody separate from proposed destination', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const { placed, target, item, cue } = await prepareMoveCue(fx, operator);
  const pendingRow = await searchRow(fx, operator, 'DEMO-14');
  assert.equal(pendingRow.status, 'move-pending', JSON.stringify(pendingRow));
  assert.equal(pendingRow.nextAction, 'confirm-move');
  assert.equal(pendingRow.location.binId, placed.bin.binId);
  assert.equal(pendingRow.location.binToken, 'BIN-B07');
  assert.equal(pendingRow.location.active, true);
  assert.equal(pendingRow.location.binState, 'open');
  assert.equal(pendingRow.location.placementLegId, item.item.legId);
  assert.equal(pendingRow.physicalCustody.binId, placed.bin.binId);
  assert.equal(pendingRow.physicalCustody.custodyOnly, false);
  assert.equal(pendingRow.proposedLocation.binToken, 'BIN-B07B');
  assert.equal(pendingRow.proposedLocation.binId, target.binId);
  assert.equal(pendingRow.proposedLocation.state, 'open');
  assert.equal(pendingRow.decision.purpose, 'move');
  assert.equal(pendingRow.decision.state, 'live');
  const shift = await fx.shift(operator);
  const revisions = Object.fromEntries([placed.bin.binId, target.binId].map(id => [id, shift.bins.find(b => b.binId === id).revision]));
  const moved = assertOk(await fx.cmd(operator, 'move', {
    decisionId: cue.decision.decisionId, placementId: placed.placement.placementId,
    fromToken: 'BIN-B07', toToken: 'BIN-B07B',
  }, { expected: { binRevisions: revisions } }), 'confirm move');
  const completedRow = await searchRow(fx, operator, 'DEMO-14');
  assert.equal(completedRow.status, 'placed');
  assert.equal(completedRow.nextAction, 'close-bin-after-inventory');
  assert.equal(completedRow.location.binId, target.binId);
  assert.equal(completedRow.location.binToken, 'BIN-B07B');
  assert.equal(completedRow.location.active, true);
  assert.equal(completedRow.physicalCustody.binId, target.binId);
  assert.equal(completedRow.proposedLocation, null);
  const sourceBin = (await fx.request('/bin/' + encodeURIComponent(placed.bin.binId), { session: operator })).body.data;
  const destinationBin = (await fx.request('/bin/' + encodeURIComponent(target.binId), { session: operator })).body.data;
  assert.equal(sourceBin.placements.filter(row => row.active && row.itemId === 'I:DEMO-14').length, 0);
  assert.equal(destinationBin.placements.filter(row => row.active && row.itemId === 'I:DEMO-14').length, 1);

  const removal = assertOk(await fx.cmd(operator, 'decide', {
    legId: item.item.legId, purpose: 'remove', placementId: moved.placementId,
  }, { expected: { legRevision: item.item.legRevision } }), 'current-leg removal decision');
  const removalPending = await searchRow(fx, operator, 'DEMO-14');
  assert.equal(removalPending.status, 'removal-pending', JSON.stringify(removalPending));
  assert.equal(removalPending.nextAction, 'confirm-removal');
  assert.equal(removalPending.location.binId, target.binId);
  assert.equal(removalPending.location.binToken, 'BIN-B07B');
  assert.equal(removalPending.location.active, true);
  assert.equal(removalPending.physicalCustody.binId, target.binId);
  assert.equal(removalPending.proposedLocation, null);
  assert.equal(removalPending.decision.purpose, 'remove');
  const removalShift = await fx.shift(operator);
  const targetRevision = removalShift.bins.find(row => row.binId === target.binId).revision;
  assertOk(await fx.cmd(operator, 'remove', {
    decisionId: removal.decision.decisionId, placementId: moved.placementId, binToken: 'BIN-B07B',
  }, { expected: { binRevisions: { [target.binId]: targetRevision } } }), 'confirm current-leg removal');
  const removed = await searchRow(fx, operator, 'DEMO-14');
  assert.equal(removed.status, 'due');
  assert.equal(removed.nextAction, 'scan-or-verify');
  assert.equal(removed.location.binId, target.binId);
  assert.equal(removed.location.active, false);
  assert.equal(removed.physicalCustody.binId, target.binId);
  assert.equal(removed.physicalCustody.active, false);
  assert.equal(removed.proposedLocation, null);
});

test('expired or invalidated move instruction never reverts lookup to closure guidance', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const { placed, target, item, cue } = await prepareMoveCue(fx, operator);
  assertOk(await fx.cmd(supervisor, 'advance', { seconds: 121 }), 'advance beyond move lease');
  const expired = await searchRow(fx, operator, 'DEMO-14');
  assert.equal(expired.status, 'move-pending', JSON.stringify(expired));
  assert.equal(expired.nextAction, 'resolve-pending-physical-action');
  assert.equal(expired.decision.state, 'live');
  assert.equal(expired.location.binId, placed.bin.binId);
  assert.equal(expired.location.active, true);
  assert.equal(expired.proposedLocation.binId, target.binId);
  assert.ok(expired.holds.some(hold => hold.code === 'CUSTODY_UNRESOLVED'), JSON.stringify(expired.holds));

  assertOk(await fx.cmd(supervisor, 'verify', {
    legId: item.item.legId, field: 'destinationIndex', value: '500000',
    basis: 'independent fixture: route changed after move cue', recordId: 'lookup-route-change',
  }, { expected: { legRevision: item.item.legRevision } }), 'invalidate move cue');
  const invalidated = await searchRow(fx, operator, 'DEMO-14');
  assert.equal(invalidated.status, 'move-pending', JSON.stringify(invalidated));
  assert.equal(invalidated.nextAction, 'resolve-pending-physical-action');
  assert.equal(invalidated.decision.state, 'blocked');
  assert.equal(invalidated.location.binId, placed.bin.binId);
  assert.equal(invalidated.location.active, true);
  assert.equal(invalidated.proposedLocation.binId, target.binId);
  const shift = await fx.shift(operator);
  const stale = await fx.cmd(operator, 'move', {
    decisionId: cue.decision.decisionId, placementId: placed.placement.placementId,
    fromToken: 'BIN-B07', toToken: 'BIN-B07B',
  }, { expected: { binRevisions: Object.fromEntries([placed.bin.binId, target.binId].map(id => [id, shift.bins.find(b => b.binId === id).revision])) } });
  assertError(stale, 409, 'STALE_DEPENDENCY', 'invalid move confirmation');
  const source = (await fx.request('/bin/' + encodeURIComponent(placed.bin.binId), { session: operator })).body.data;
  const destination = (await fx.request('/bin/' + encodeURIComponent(target.binId), { session: operator })).body.data;
  assert.equal(source.placements.filter(row => row.active && row.itemId === 'I:DEMO-14').length, 1);
  assert.equal(destination.placements.filter(row => row.active).length, 0);
});


test('expired ordinary placement instruction is unresolved rather than certifiably confirmable', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-10', mode: 'wedge' }), 'ordinary scan before lease expiry');
  assert.equal(scan.outcome, 'certified');
  assertOk(await fx.cmd(supervisor, 'advance', { seconds: 121 }), 'advance beyond placement lease');
  const row = await searchRow(fx, operator, 'DEMO-10');
  assert.equal(row.status, 'instruction-pending', JSON.stringify(row));
  assert.equal(row.nextAction, 'resolve-pending-physical-action');
  assert.equal(row.location, null);
  assert.equal(row.physicalCustody, null);
  assert.equal(row.proposedLocation.binId, scan.decision.chosenBinId);
  assert.ok(row.holds.some(hold => hold.code === 'CUSTODY_UNRESOLVED'), JSON.stringify(row.holds));
});
