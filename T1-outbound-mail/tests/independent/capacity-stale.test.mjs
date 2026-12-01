import test from 'node:test';
import assert from 'node:assert/strict';
import { assertError, assertOk, bootstrapBlocker, skipReason, startApp } from './harness.mjs';

const blocker = await bootstrapBlocker();
const skip = skipReason(blocker);

function gated(name, fn) {
  test(name, { skip }, fn);
}

function binArgs(bin, overrides = {}) {
  return {
    binId: bin.binId,
    token: bin.token,
    floorOrder: bin.floorOrder,
    location: bin.location,
    purpose: bin.purpose,
    containerDir: bin.containerDir,
    waybillDir: bin.waybillDir,
    contentType: bin.contentType,
    type: bin.type,
    model: bin.model,
    number: bin.number,
    seal: bin.seal,
    grossG: bin.grossG,
    weightMode: bin.weightMode,
    ...overrides,
  };
}

async function verifyWeight(fx, supervisor, identifier, grams) {
  const item = (await fx.request(`/item/${encodeURIComponent(`I:${identifier}`)}`, { session: supervisor })).body.data;
  const out = await fx.cmd(supervisor, 'verify', {
    legId: item.item.legId,
    field: 'weightG',
    value: grams,
    basis: `independent fixture: verified ${grams} g`,
    recordId: `ind-${identifier}-weight`,
  }, { commandId: `verify-weight-${identifier}-${grams}`, expected: { legRevision: item.item.legRevision } });
  return assertOk(out, `verify weight ${identifier}`);
}

async function redirectB04Away(fx, operator) {
  const shift = await fx.shift(operator);
  const b04 = shift.bins.find((bin) => bin.binId.endsWith(':B04'));
  assert.ok(b04);
  const out = await fx.cmd(operator, 'saveBin', binArgs(b04, { containerDir: 'У-9', waybillDir: 'Н-9' }), { commandId: 'redirect-b04' });
  assertOk(out, 'redirect B04 away from У-2/Н-2');
  return b04;
}

async function createSmallBin(fx, operator, { token = 'BIN-SMALL', floorOrder = 0, containerDir = 'У-2', waybillDir = 'Н-2', model = 'training-small' } = {}) {
  const out = await fx.cmd(operator, 'saveBin', {
    binId: null, token, floorOrder, location: 'тестовая зона', purpose: 'dispatch',
    containerDir, waybillDir, contentType: 'Письменная корреспонденция', type: 'Мешок',
    model, number: token.slice(-2), seal: null, grossG: null, weightMode: 'calculated',
  }, { commandId: `create-${token}` });
  return assertOk(out, `create bin ${token}`);
}

async function scanAndPlaceInto(fx, { operator, identifier, commandPrefix, expectOutcome = 'certified' }) {
  const scan = await fx.cmd(operator, 'scan', { identifier, mode: 'wedge' }, { commandId: `scan-${commandPrefix}` });
  const result = assertOk(scan, `scan ${identifier}`);
  assert.equal(result.outcome, expectOutcome, `scan ${identifier}: ${JSON.stringify(result)}`);
  if (expectOutcome !== 'certified') return { scan: result };
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === result.decision.chosenBinId);
  const placed = await fx.cmd(operator, 'place', { decisionId: result.decision.decisionId, binToken: bin.token }, {
    commandId: `place-${commandPrefix}`,
    expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  return { scan: result, bin, placement: assertOk(placed, `place ${identifier}`) };
}

gated('two 600 g offers cannot both reserve a 1,000 g bin, and the winner occupies 600 g exactly once', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  await verifyWeight(fx, supervisor, 'DEMO-01', 600);
  await verifyWeight(fx, supervisor, 'DEMO-04', 600);
  await redirectB04Away(fx, operator);
  const small = await createSmallBin(fx, operator);

  const first = await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-01', commandPrefix: 'cap-01' });
  assert.equal(first.scan.decision.chosenBinId, small.binId, 'the only matching bin must be the 1,000 g bin');
  const secondScan = await fx.cmd(operator, 'scan', { identifier: 'DEMO-04', mode: 'wedge' }, { commandId: 'cap-scan-04' });
  const second = assertOk(secondScan, 'second 600 g offer');
  assert.equal(second.outcome, 'held');
  assert.equal(second.decision.reason, 'NO_CAPACITY');
  assert.equal(second.decision.state, 'blocked');
  assert.deepEqual(second.decision.binIds, []);

  const detail = (await fx.request(`/bin/${encodeURIComponent(small.binId)}`, { session: operator })).body.data;
  const active = detail.placements.filter((row) => row.active);
  assert.equal(active.length, 1);
  assert.equal(active[0].weightG, 600);
  const shift = await fx.shift(operator);
  const usage = shift.bins.find((row) => row.binId === small.binId).capacityUsage;
  assert.equal(usage.usedG, 600, `a placed item must not be counted twice, got ${JSON.stringify(usage)}`);
});

gated('400 g plus 600 g fills a 1,000 g bin exactly without conversion double counting', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  await verifyWeight(fx, supervisor, 'DEMO-01', 400);
  await verifyWeight(fx, supervisor, 'DEMO-04', 600);
  await redirectB04Away(fx, operator);
  const small = await createSmallBin(fx, operator);

  await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-01', commandPrefix: 'limit-01' });
  const second = await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-04', commandPrefix: 'limit-04' });
  assert.equal(second.scan.decision.chosenBinId, small.binId);
  const shift = await fx.shift(operator);
  const usage = shift.bins.find((row) => row.binId === small.binId).capacityUsage;
  assert.equal(usage.usedG, 1000, 'converted reservation and placed weight must be counted once per item');
  const detail = (await fx.request(`/bin/${encodeURIComponent(small.binId)}`, { session: operator })).body.data;
  assert.equal(detail.placements.filter((row) => row.active).length, 2);
});

gated('capacity freed by a cued removal allows the next offer', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  await verifyWeight(fx, supervisor, 'DEMO-01', 600);
  await verifyWeight(fx, supervisor, 'DEMO-04', 600);
  await redirectB04Away(fx, operator);
  await createSmallBin(fx, operator);
  const placed = await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-01', commandPrefix: 'free-01' });

  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === placed.bin.binId);
  const item = (await fx.request('/item/I:DEMO-01', { session: operator })).body.data;
  const decide = assertOk(await fx.cmd(operator, 'decide', {
    legId: item.item.legId,
    purpose: 'remove',
    placementId: placed.placement.placementId,
  }, { commandId: 'remove-cue', expected: { legRevision: item.item.legRevision } }), 'decide remove');
  const removed = assertOk(await fx.cmd(operator, 'remove', {
    decisionId: decide.decision.decisionId, placementId: placed.placement.placementId, binToken: bin.token,
  }, { commandId: 'remove-confirm', expected: { binRevisions: { [bin.binId]: bin.revision } } }), 'remove');

  const retry = await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-04', commandPrefix: 'free-04' });
  assert.equal(retry.scan.decision.chosenBinId, placed.bin.binId);
  const detail = (await fx.request(`/bin/${encodeURIComponent(placed.bin.binId)}`, { session: operator })).body.data;
  assert.deepEqual(detail.placements.filter((row) => row.active).map((row) => row.itemId), ['I:DEMO-04']);
  assert.ok(removed.placementId);
});

gated('stale bin and batch revisions fail atomically without a placement', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const first = await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-11', commandPrefix: 'stale-11' });
  const secondScan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-08', mode: 'wedge' }, { commandId: 'stale-scan-08' }), 'scan 08');
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === secondScan.decision.chosenBinId);
  const staleBin = await fx.cmd(operator, 'place', { decisionId: secondScan.decision.decisionId, binToken: bin.token }, {
    commandId: 'stale-place-bin',
    expected: { binRevisions: { [bin.binId]: first.bin.revision } },
  });
  assertError(staleBin, 409, 'STALE_BIN_REVISION', 'stale bin revision');
  const detail = (await fx.request(`/bin/${encodeURIComponent(bin.binId)}`, { session: operator })).body.data;
  assert.equal(detail.placements.filter((row) => row.active && row.itemId === 'I:DEMO-08').length, 0);

  const staleBatch = await fx.cmd(operator, 'place', { decisionId: secondScan.decision.decisionId, binToken: bin.token }, {
    commandId: 'stale-place-batch',
    batchRevision: shift.revision - 1,
    expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(staleBatch, 409, 'STALE_BATCH_REVISION', 'stale batch revision');
});

gated('an expired lease fails the placement and persists a physical-action blocker', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-10', mode: 'wedge' }, { commandId: 'lease-scan' }), 'scan');
  assert.equal(scan.outcome, 'certified');
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === scan.decision.chosenBinId);
  assertOk(await fx.cmd(supervisor, 'advance', { seconds: 121 }, { commandId: 'lease-advance' }), 'advance past lease');

  const stale = await fx.cmd(operator, 'place', { decisionId: scan.decision.decisionId, binToken: bin.token }, {
    commandId: 'lease-place', expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(stale, 409, 'LEASE_EXPIRED', 'expired cue');
  const detail = (await fx.request(`/bin/${encodeURIComponent(bin.binId)}`, { session: operator })).body.data;
  assert.equal(detail.placements.filter((row) => row.active && row.itemId === 'I:DEMO-10').length, 0);
  const pickup = (await fx.request('/pickup', { session: supervisor })).body.data;
  assert.equal(pickup.ready, false);
  assert.ok(pickup.reasons.some((reason) => reason.code === 'PENDING_PHYSICAL_ACTION'), JSON.stringify(pickup.reasons));
  const after = await fx.shift(operator);
  assert.equal(after.pendingDecision.state, 'live', 'the expired cue is retained, not silently cancelled');
});

gated('plan activation between scan and place invalidates the commitment', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const reset = assertOk(await fx.cmd(supervisor, 'reset', { scenarioId: 'rehearsal' }, { commandId: 'reset-rehearsal' }), 'reset rehearsal');
  const streamId = reset.streamId;
  const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-02', mode: 'wedge' }, { commandId: 'plan-scan' }), 'scan');
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === scan.decision.chosenBinId);

  assertOk(await fx.cmd(supervisor, 'activatePlan', { planId: `plan-${streamId}-v2` }, { commandId: 'activate-v2' }), 'activate plan v2');

  const staleRevision = await fx.cmd(operator, 'place', { decisionId: scan.decision.decisionId, binToken: bin.token }, {
    commandId: 'plan-place-stale', batchRevision: shift.revision, expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(staleRevision, 409, 'STALE_BATCH_REVISION', 'plan activation bumps the batch revision');

  const fresh = await fx.cmd(operator, 'place', { decisionId: scan.decision.decisionId, binToken: bin.token }, {
    commandId: 'plan-place-fresh', expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(fresh, 409, 'STALE_DEPENDENCY', 'the recorded decision is blocked after plan activation');
  const detail = (await fx.request(`/bin/${encodeURIComponent(bin.binId)}`, { session: operator })).body.data;
  assert.equal(detail.placements.filter((row) => row.active).length, 0);
});

gated('a verified fact correction between scan and place blocks the stale commitment', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-13', mode: 'wedge' }, { commandId: 'fact-scan' }), 'scan');
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === scan.decision.chosenBinId);
  const item = (await fx.request('/item/I:DEMO-13', { session: supervisor })).body.data;
  assertOk(await fx.cmd(supervisor, 'verify', {
    legId: item.item.legId, field: 'weightG', value: 21, basis: 'independent fixture correction', recordId: 'ind-13',
  }, { commandId: 'fact-correction', expected: { legRevision: item.item.legRevision } }), 'verify correction');

  const place = await fx.cmd(operator, 'place', { decisionId: scan.decision.decisionId, binToken: bin.token }, {
    commandId: 'fact-place', expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(place, 409, 'STALE_DEPENDENCY', 'fact correction blocks the cue');
  const decision = (await fx.request('/item/I:DEMO-13', { session: operator })).body.data.decision;
  assert.equal(decision.state, 'blocked');
});

gated('a route change after a recorded move cue cannot commit a second placement', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const placed = await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-14', commandPrefix: 'move-14' });
  const shift = await fx.shift(operator);
  const target = assertOk(await fx.cmd(operator, 'saveBin', {
    binId: null, token: 'BIN-B07B', floorOrder: 50, location: 'тестовая зона', purpose: 'dispatch',
    containerDir: 'У-3', waybillDir: 'Н-3', contentType: 'Письменная корреспонденция', type: 'Мешок',
    model: 'training-large', number: 'B7B', seal: null, grossG: null, weightMode: 'calculated',
  }, { commandId: 'create-move-target' }), 'create move target');
  const item = (await fx.request('/item/I:DEMO-14', { session: operator })).body.data;
  const cue = assertOk(await fx.cmd(operator, 'decide', {
    legId: item.item.legId, purpose: 'move', placementId: placed.placement.placementId, targetBinId: target.binId,
  }, { commandId: 'move-cue', expected: { legRevision: item.item.legRevision } }), 'move cue');
  assert.equal(cue.outcome, 'certified');

  assertOk(await fx.cmd(supervisor, 'verify', {
    legId: item.item.legId, field: 'destinationIndex', value: '500000',
    basis: 'independent fixture: route changed after move cue', recordId: 'ind-route-change',
  }, { commandId: 'move-route-change', expected: { legRevision: item.item.legRevision } }), 'route change');

  const move = await fx.cmd(operator, 'move', {
    decisionId: cue.decision.decisionId, placementId: placed.placement.placementId,
    fromToken: placed.bin.token, toToken: 'BIN-B07B',
  }, { commandId: 'move-confirm', expected: { binRevisions: { [placed.bin.binId]: (await fx.shift(operator)).bins.find((b) => b.binId === placed.bin.binId).revision, [target.binId]: (await fx.shift(operator)).bins.find((b) => b.binId === target.binId).revision } } });
  assertError(move, 409, 'STALE_DEPENDENCY', 'stale move cue');

  const source = (await fx.request(`/bin/${encodeURIComponent(placed.bin.binId)}`, { session: operator })).body.data;
  const destination = (await fx.request(`/bin/${encodeURIComponent(target.binId)}`, { session: operator })).body.data;
  assert.equal(source.placements.filter((row) => row.active && row.itemId === 'I:DEMO-14').length, 1);
  assert.equal(destination.placements.filter((row) => row.active).length, 0, 'no second placement may be committed');
});

gated('a committed cue and its lock survive a restart; the expired lock is not silently re-offered', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const scan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-15', mode: 'wedge' }, { commandId: 'restart-scan' }), 'scan');
  const shift = await fx.shift(operator);
  const bin = shift.bins.find((row) => row.binId === scan.decision.chosenBinId);

  await fx.restart();
  const place = await fx.cmd(operator, 'place', { decisionId: scan.decision.decisionId, binToken: bin.token }, {
    commandId: 'restart-place', expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertOk(place, 'persisted cue must remain confirmable after restart');

  const secondScan = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-05', mode: 'wedge' }, { commandId: 'restart-scan-2' }), 'second scan');
  const shift2 = await fx.shift(operator);
  const bin2 = shift2.bins.find((row) => row.binId === secondScan.decision.chosenBinId);
  assertOk(await fx.cmd(supervisor, 'advance', { seconds: 121 }, { commandId: 'restart-advance' }), 'expire');
  await fx.restart();
  const expired = await fx.cmd(operator, 'place', { decisionId: secondScan.decision.decisionId, binToken: bin2.token }, {
    commandId: 'restart-place-expired', expected: { binRevisions: { [bin2.binId]: (await fx.shift(operator)).bins.find((b) => b.binId === bin2.binId).revision } },
  });
  assertError(expired, 409, 'LEASE_EXPIRED', 'expired cue after restart');
  const pickup = (await fx.request('/pickup', { session: supervisor })).body.data;
  assert.ok(pickup.reasons.some((reason) => reason.code === 'PENDING_PHYSICAL_ACTION'), JSON.stringify(pickup.reasons));
});

gated('close requires an independent positive fit witness and a measured net within tolerance', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  await verifyWeight(fx, supervisor, 'DEMO-01', 1000);
  await redirectB04Away(fx, operator);
  const small = await createSmallBin(fx, operator);
  const placed = await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-01', commandPrefix: 'close-01' });
  const bin = (await fx.shift(operator)).bins.find((row) => row.binId === small.binId);
  const baseEvidence = { binToken: bin.token, itemIds: ['I:DEMO-01'], seal: 'SEAL-CLOSE', fitObserved: true };

  const duplicateItems = await fx.cmd(supervisor, 'observe', {
    kind: 'inventory', subjectId: bin.binId, evidence: { ...baseEvidence, itemIds: ['I:DEMO-01', 'I:DEMO-01'], grossG: 1200 },
  }, { commandId: 'close-dup-items', expected: { binRevisions: { [bin.binId]: bin.revision } } });
  assertError(duplicateItems, 400, 'MALFORMED', 'duplicate inventory item ids');

  const selfWitness = await fx.cmd(operator, 'observe', {
    kind: 'inventory', subjectId: bin.binId, evidence: { ...baseEvidence, grossG: 1200 },
  }, { commandId: 'close-self-observe', expected: { binRevisions: { [bin.binId]: bin.revision } } });
  const selfObs = assertOk(selfWitness, 'operator self observation');
  const selfClose = await fx.cmd(operator, 'close', { binId: bin.binId, observationId: selfObs.observationId }, {
    commandId: 'close-self', expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(selfClose, 422, 'WITNESS_NOT_INDEPENDENT', 'placer cannot witness own bin');

  const noFit = assertOk(await fx.cmd(supervisor, 'observe', {
    kind: 'inventory', subjectId: bin.binId, evidence: { ...baseEvidence, grossG: 1200, fitObserved: false },
  }, { commandId: 'close-nofit-observe', expected: { binRevisions: { [bin.binId]: bin.revision } } }), 'no-fit observation');
  const noFitClose = await fx.cmd(operator, 'close', { binId: bin.binId, observationId: noFit.observationId }, {
    commandId: 'close-nofit', expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(noFitClose, 422, 'FIT_NOT_OBSERVED', 'fit must be witnessed');

  const overweight = assertOk(await fx.cmd(supervisor, 'observe', {
    kind: 'inventory', subjectId: bin.binId, evidence: { ...baseEvidence, grossG: bin.tareG + 1001 },
  }, { commandId: 'close-over-observe', expected: { binRevisions: { [bin.binId]: bin.revision } } }), 'overweight observation');
  const overweightClose = await fx.cmd(operator, 'close', { binId: bin.binId, observationId: overweight.observationId }, {
    commandId: 'close-over', expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(overweightClose, 422, 'OVERWEIGHT_ACTUAL', 'actual net above capacity');

  const within = assertOk(await fx.cmd(supervisor, 'observe', {
    kind: 'inventory', subjectId: bin.binId, evidence: { ...baseEvidence, grossG: bin.tareG + 980 },
  }, { commandId: 'close-980-observe', expected: { binRevisions: { [bin.binId]: bin.revision } } }), 'within-tolerance observation');
  const closed = assertOk(await fx.cmd(operator, 'close', { binId: bin.binId, observationId: within.observationId }, {
    commandId: 'close-980', expected: { binRevisions: { [bin.binId]: bin.revision } },
  }), 'close within 20 g tolerance');
  assert.ok(closed.labelDocId);
  const shift = await fx.shift(operator);
  assert.equal(shift.bins.find((row) => row.binId === small.binId).state, 'closed');
});

gated('out-of-scale weight mismatches are rejected and leave the bin open', async (t) => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  await verifyWeight(fx, supervisor, 'DEMO-01', 1000);
  await redirectB04Away(fx, operator);
  const small = await createSmallBin(fx, operator, { model: 'training-medium', token: 'BIN-MEDIUM' });
  await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-01', commandPrefix: 'weight-01' });
  const bin = (await fx.shift(operator)).bins.find((row) => row.binId === small.binId);
  const observation = assertOk(await fx.cmd(supervisor, 'observe', {
    kind: 'inventory', subjectId: bin.binId,
    evidence: { binToken: bin.token, itemIds: ['I:DEMO-01'], seal: 'SEAL-WEIGHT', fitObserved: true, grossG: bin.tareG + 1021 },
  }, { commandId: 'weight-1021-observe', expected: { binRevisions: { [bin.binId]: bin.revision } } }), 'observe');
  const close = await fx.cmd(operator, 'close', { binId: bin.binId, observationId: observation.observationId }, {
    commandId: 'weight-1021-close', expected: { binRevisions: { [bin.binId]: bin.revision } },
  });
  assertError(close, 422, 'WEIGHT_MISMATCH', 'net differs by 21 g');
  const shift = await fx.shift(operator);
  assert.equal(shift.bins.find((row) => row.binId === small.binId).state, 'open');
});

gated('a verified heavier occupied weight survives fact expiry and still blocks excess capacity', async t => {
  const fx = await startApp(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  await verifyWeight(fx, supervisor, 'DEMO-01', 600);
  await verifyWeight(fx, supervisor, 'DEMO-04', 400);
  await redirectB04Away(fx, operator);
  const bin = await createSmallBin(fx, operator);
  await scanAndPlaceInto(fx, { operator, identifier: 'DEMO-01', commandPrefix: 'conservative-weight' });
  const shift = await fx.shift(supervisor);
  const item = (await fx.request('/item/I:DEMO-01', { session: supervisor })).body.data.item;
  assertOk(await fx.cmd(supervisor, 'verify', {
    legId: item.legId, field: 'weightG', value: 900,
    effectiveTo: new Date(Date.parse(shift.clockAt) + 1_000).toISOString(), basis: 'synthetic scale correction',
  }, { expected: { legRevision: item.legRevision } }));
  assertOk(await fx.cmd(supervisor, 'advance', { seconds: 2 }));
  assert.equal((await fx.shift(operator)).bins.find(row => row.binId === bin.binId).capacityUsage.usedG, 900);
  const next = assertOk(await fx.cmd(operator, 'scan', { identifier: 'DEMO-04', mode: 'wedge' }));
  assert.equal(next.outcome, 'held');
  assert.equal(next.decision.reason, 'NO_CAPACITY');
});
