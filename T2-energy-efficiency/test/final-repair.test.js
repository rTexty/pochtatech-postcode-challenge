import test from 'node:test';
import assert from 'node:assert/strict';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';
import { allocateInvoiceAmounts, quantityForInterval, replayInvoice } from '../src/domain.js';

test('settlement snapshots enforce live payer scope at issue, replay and download', async (t) => {
  const { app, port } = await startTestApp(t);
  const actor = await login(port, 'regional-n');
  const issue = (format, key) => mutate(port, actor, '/reports', { kind: 'settlements', format, context: {} }, 0, key);
  const old = dataOf(await issue('csv', 'broad')).result.reportId;
  app.db.prepare("UPDATE grants SET scope_json=? WHERE user_id=? AND capability='accounts.read'")
    .run(JSON.stringify({ region: 'north', accountId: 'P1', payer: 'post' }), 'u-regional-n');
  assert.equal((await rawRequest(port, 'GET', '/reports/' + old, actor)).status, 403);
  assert.equal((await rawRequest(port, 'GET', '/reports/' + old + '/download', actor)).status, 403);
  assert.equal((await issue('csv', 'broad')).status, 403);
  const adjustment = dataOf(await rawRequest(port, 'GET', '/adjustments/p1-rev-01', actor));
  assert.equal(adjustment.approval.id, 'ap-p1-rev-01');
  assert.equal(Object.hasOwn(adjustment.approval, 'pin_json'), false);
  assert.equal((await rawRequest(port, 'GET', '/evidence/ev-p1-credit-landlord/download', actor)).status, 404);
  for (const format of ['csv', 'xlsx']) {
    const id = dataOf(await issue(format, 'narrow-' + format)).result.reportId;
    const metadata = dataOf(await rawRequest(port, 'GET', '/reports/' + id, actor));
    assert.deepEqual(metadata.manifest.rowIds, ['en-p1-credit']);
    const binary = await rawRequest(port, 'GET', '/reports/' + id + '/download', actor);
    assert.equal(binary.status, 200);
    const contents = binary.payload.toString();
    assert.match(contents, /en-p1-credit/);
    assert.doesNotMatch(contents, /en-p2-credit-l|en-p1-credit-l/);
  }
});

test('out-of-scope comparison and owner are refused; B cannot approve adjustment on lease and flow', async (t) => {
  const { app, port } = await startTestApp(t);
  const manager = await login(port, 'manager-n');
  assert.equal((await rawRequest(port, 'GET', '/accounts/ACC-B-W/compare', manager)).status, 404);
  const count = () => app.db.prepare('SELECT COUNT(*) AS n FROM cases').get().n;
  const before = count();
  assert.equal((await mutate(port, manager, '/cases', { invoiceId: 'inv-b-current', ownerId: 'u-employee-s' })).status, 403);
  assert.equal(count(), before);
  const route = '/cases/case-b-water/action';
  dataOf(await mutate(port, manager, route, { action: 'attach_evidence', evidenceIds: ['ev-b-flow', 'ev-b-lease'] }, 1));
  dataOf(await mutate(port, manager, route, { action: 'propose', disposition: 'adjust' }, 2));
  assert.equal((await mutate(port, manager, route, { action: 'approve' }, 3)).status, 422);
  assert.equal(app.db.prepare("SELECT status FROM cases WHERE id='case-b-water'").get().status, 'decision_pending');
});

test('empty checker attestation cannot approve a reversal and foreign photo cannot prove billed demand', async (t) => {
  const { app, port } = await startTestApp(t);
  const maker = await login(port, 'maker-n');
  const checker = await login(port, 'checker-n');
  const adjustment = dataOf(await mutate(port, maker, '/adjustments', {
    invoiceLineId: 'il-P1-energy', payer: 'post', amountK: -1, reason: 'evidence gate', reversesEntryId: 'en-p1-credit', evidenceIds: [],
  }));
  assert.equal((await mutate(port, checker, '/adjustments/' + adjustment.entityId + '/approve', { evidenceIds: [] }, 1)).status, 422);
  const rows = app.db.prepare("SELECT id,terms_json FROM terms_versions WHERE account_id='P1' AND kind='tariff'").all();
  for (const row of rows) {
    const terms = { ...JSON.parse(row.terms_json), demand: { billedKw: '10', includedKw: '0', rateKPerKw: '100', evidenceId: 'ev-branch-photo-n03' } };
    app.db.prepare('UPDATE terms_versions SET terms_json=? WHERE id=?').run(JSON.stringify(terms), row.id);
  }
  assert.equal(replayInvoice(app.db, 'inv-P1-202611').reproductionState, 'held');
});

test('payer rollup independently rounds every billed and replayed invoice line', async (t) => {
  const { app } = await startTestApp(t);
  const allocation = allocateInvoiceAmounts(app.db, 'inv-P1-202611', {
    billedK: 4, replayedK: 2,
    lines: [{ id: 'a', billedK: 2, replayedK: 1 }, { id: 'b', billedK: 2, replayedK: 1 }],
  });
  assert.deepEqual(allocation.billed, { post: 2, landlord: 2 });
  assert.deepEqual(allocation.replayed, { post: 2, landlord: 0 });
});

test('network aggregates disjoint meters and triage values the eligible twin above B', async (t) => {
  const { port } = await startTestApp(t);
  const regional = await login(port, 'regional-n');
  const ops = await login(port, 'ops-n');
  const network = dataOf(await rawRequest(port, 'GET', '/network?limit=200', regional));
  const finance = network.items.find((row) => row.facilityId === 'N-FIN');
  assert.deepEqual([finance.coverage.valid, finance.quantity, finance.payableK], [true, '400', 233800]);
  const cases = dataOf(await rawRequest(port, 'GET', '/triage', ops)).items;
  assert.equal(cases.find((row) => row.caseId === 'case-b-water').score, null);
  assert.ok(cases.find((row) => row.caseId === 'case-twin-water').score > 0);
});

test('meter replacement uses witnessed close/open values and historical corrections stay pinned', async (t) => {
  const { app, port } = await startTestApp(t);
  const ops = await login(port, 'ops-n');
  const regional = await login(port, 'regional-n');
  const meterId = 'm-P1-e';
  const route = '/meters/' + meterId;
  const boundary = '2026-11-10T21:00:00.000Z';
  const keys = { from: boundary, to: null, factor: '2', closingEvidenceId: 'ev-branch-photo-n03', openingEvidenceId: 'ev-branch-photo-n03' };
  assert.equal((await mutate(port, ops, route + '/segments', keys, 1)).status, 422);
  for (const [side, value] of [['closing', '1030'], ['opening', '1035']]) {
    const kind = 'meter_' + side;
    const out = dataOf(await mutate(port, ops, '/evidence', { parentKind: 'meter', parentId: meterId, kind,
      date: '2026-11-11', fileName: side + '.pdf', mime: 'application/pdf',
      base64: Buffer.from('%PDF-1.4\nSynthetic test witness\n%%EOF').toString('base64'),
      signer: 'test witness', documentRef: 'test fixture ' + side,
      claims: [{ kind, meterId, register: 'day', unit: 'kWh', observedAt: boundary, value }],
    }));
    keys[side + 'EvidenceId'] = out.result.evidenceId;
  }
  const path = '/invoices/inv-P1-202611';
  const before = dataOf(await rawRequest(port, 'GET', path, regional));
  dataOf(await mutate(port, ops, route + '/segments', keys, 1));
  const live = dataOf(await rawRequest(port, 'GET', path, regional));
  assert.equal(live.lines[0].quantity, '160');
  assert.equal(live.reproductionState, 'replayed');
  const pinned = dataOf(await rawRequest(port, 'GET', path + '?revision=' + before.revision, regional));
  assert.equal(pinned.lines[0].quantity, before.lines[0].quantity);
  const readings = dataOf(await rawRequest(port, 'GET', route + '/readings?revision=' + before.revision, ops));
  assert.ok(readings.items.some((row) => row.id === 'rd-P1-1115'));
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM meter_segment_changes').get().n, 1);
});


test('historical explainer returns observed quantities, with live permissions for both payer cases', async (t) => {
  const { port } = await startTestApp(t);
  const manager = await login(port, 'manager-n');
  const foreign = await login(port, 'employee-s');
  dataOf(await mutate(port, manager, '/cases/case-b-water/action', { action: 'attach_evidence', evidenceIds: ['ev-b-flow', 'ev-b-lease'] }, 1));
  for (const [facilityId, payer, bucket] of [['N-B', 'landlord', 'other_payer'], ['N-TWIN', 'post', 'physical']]) {
    const body = { facilityId, resource: 'water', periodFrom: '2026-11-01', periodTo: '2026-12-01',
      asOf: '2026-12-05T12:00:00Z', intent: 'bill_increase' };
    const item = dataOf(await mutate(port, manager, '/explain', body));
    assert.deepEqual([item.payer, item.physicalQuantity, item.buckets.find((row) => row.key === bucket).amountK],
      [payer, '30', 300000]);
    assert.equal((await mutate(port, foreign, '/explain', body)).status, 404);
  }
});

test('branch type pin controls filters and refuses a different schema kind', async (t) => {
  const { port } = await startTestApp(t);
  const it = await login(port, 'it-n');
  const manager = await login(port, 'manager-n');
  const draft = dataOf(await mutate(port, it, '/config', {
    kind: 'branch', key: 'parcel-point', label: 'Parcel point', effectiveFrom: '2026-12-01',
    definition: { target: 'branch', type: 'object', fields: [] }, reason: 'synthetic typed filter',
  }));
  const route = '/config/' + draft.entityId + '/action';
  const preview = dataOf(await mutate(port, it, route, { action: 'preview' }, draft.version));
  const published = dataOf(await mutate(port, it, route, { action: 'publish', previewHash: preview.result.previewHash }, draft.version));
  const body = { region: 'north', typeVersionId: published.entityId, address: 'Fixture street', areaM2: 100, floors: 1,
    hours: {}, timeZone: 'Europe/Moscow', effectiveFrom: '2026-12-01', reason: 'filter regression', name: 'Parcel', climateBand: 'Dfb' };
  const branch = dataOf(await mutate(port, manager, '/branches', body));
  const filtered = dataOf(await rawRequest(port, 'GET', '/branches?region=north&type=parcel-point', manager));
  assert.deepEqual(filtered.items.map((item) => item.id), [branch.entityId]);
  assert.equal((await mutate(port, manager, '/branches', { ...body, typeVersionId: 'cv-work-cleaning-1' })).status, 422);
});


test('meter rollover needs a signed one-wrap witness with the actual endpoint values', async (t) => {
  const { app, port } = await startTestApp(t);
  const ops = await login(port, 'ops-n');
  const meter = dataOf(await mutate(port, ops, '/meters', {
    facilityId: 'N-03', accountId: 'ACC-N03-W', resource: 'water', register: 'main', unit: 'm3', boundary: 'own',
  }));
  const meterId = meter.entityId;
  const route = '/meters/' + meterId;
  const from = '2026-12-01T09:00:00.000Z', to = '2026-12-02T09:00:00.000Z';
  dataOf(await mutate(port, ops, route + '/segments', { from, factor: '1', rolloverModulus: '1000' }, meter.version));
  const base = { register: 'main', unit: 'm3', source: 'manual' };
  const start = dataOf(await mutate(port, ops, route + '/readings', { ...base, observedAt: from, value: '990' }, 2));
  const held = dataOf(await mutate(port, ops, route + '/readings', { ...base, observedAt: to, value: '10' }, 2));
  assert.equal(held.result.status, 'held');
  const kind = 'meter_rollover';
  const proof = dataOf(await mutate(port, ops, '/evidence', { parentKind: 'meter', parentId: meterId, kind,
    date: '2026-12-02', fileName: 'wrap.pdf', mime: 'application/pdf',
    base64: Buffer.from('%PDF-1.4\nSynthetic one-wrap witness\n%%EOF').toString('base64'),
    signer: 'test witness', documentRef: 'test wrap',
    claims: [{ kind, meterId, register: 'main', unit: 'm3', from, to, fromValue: '990', toValue: '10', wrapCount: 1 }],
  }));
  const accepted = dataOf(await mutate(port, ops, route + '/readings', { ...base, observedAt: to, value: '10',
    supersedesId: held.entityId, evidenceIds: [proof.entityId] }, 2));
  assert.deepEqual([accepted.result.status, accepted.result.delta, accepted.result.holdCode], ['accepted', '20', null]);
  const { quantity } = quantityForInterval(app.db, { meterId, register: 'main', fromReadingId: start.entityId, toReadingId: accepted.entityId });
  assert.equal(quantity.num / quantity.den, 20n);
});
