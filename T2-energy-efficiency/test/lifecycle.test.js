import assert from 'node:assert/strict';
import test from 'node:test';
import { quantityForInterval } from '../src/domain.js';
import { decimalToString } from '../src/util.js';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';

const read = (port, auth, path) => rawRequest(port, 'GET', path, auth);
const reading = (observedAt, value) => ({ register: 'main', observedAt, value, unit: 'm3', source: 'manual', evidenceIds: [] });

test('meter retirement closes the live register and preserves pinned segments and reading receipts', async (t) => {
  const { app, port } = await startTestApp(t);
  const ops = await login(port, 'ops-n');
  const employee = await login(port, 'employee-n');
  const foreign = await login(port, 'employee-s');
  const installed = dataOf(await mutate(port, ops, '/meters', {
    facilityId: 'N-03', resource: 'water', register: 'main', unit: 'm3', boundary: 'own',
  }));
  const path = '/meters/' + installed.entityId;
  const start = new Date(Date.now() - 3600000).toISOString();
  const initial = dataOf(await mutate(port, ops, path + '/segments', { from: start, factor: '2' }, 1));
  const prior = reading(new Date(Date.now() - 120000).toISOString(), '40');
  const original = dataOf(await mutate(port, employee, path + '/readings', prior, 2, 'lifecycle-original-reading'));
  const earlier = dataOf(await mutate(port, employee, path + '/readings',
    reading(new Date(Date.now() - 180000).toISOString(), '35'), 2));
  const before = dataOf(await read(port, employee, path + '/segments'));
  const interval = { meterId: installed.entityId, register: 'main', fromReadingId: earlier.entityId, toReadingId: original.entityId };
  const historic = quantityForInterval(app.db, interval, { revision: before.revision });
  assert.equal(decimalToString(historic.quantity), '10');
  assert.equal(before.items[0].id, initial.result.segmentId);
  assert.equal(before.items[0].effectiveTo, null);
  assert.equal((await read(port, foreign, path + '/segments')).status, 404);
  assert.equal((await mutate(port, foreign, path + '/retire', { reason: 'Foreign' }, 2)).status, 404);
  assert.equal((await mutate(port, employee, path + '/retire', { reason: 'Unauthorized' }, 2)).status, 403);
  assert.equal((await mutate(port, ops, path + '/retire', { reason: 'Retire' }, 1)).status, 409);
  assert.equal((await mutate(port, ops, path + '/retire', { reason: 'Retire' }, 2)).status, 422);

  const observedAt = new Date().toISOString();
  const upload = async (value) => dataOf(await mutate(port, ops, '/evidence', {
    parentKind: 'meter', parentId: installed.entityId, kind: 'meter_closing', date: observedAt.slice(0, 10),
    signer: 'Inspector', documentRef: 'Closure', fileName: 'closure.pdf', mime: 'application/pdf',
    base64: Buffer.from('%PDF-1.4\nSigned closure').toString('base64'),
    claims: [{ kind: 'meter_closing', meterId: installed.entityId, register: 'main', unit: 'm3', observedAt, value }],
  })).result.evidenceId;
  const badProof = await upload('39');
  assert.equal((await mutate(port, ops, path + '/retire', { reason: 'Retire', closingEvidenceId: badProof }, 2)).status, 422);
  assert.equal(app.db.prepare('SELECT reviewed_by FROM evidence WHERE id=?').get(badProof).reviewed_by, null);
  assert.equal(dataOf(await read(port, employee, path + '/readings')).total, 2);
  assert.equal(dataOf(await read(port, employee, path + '/segments')).retirement, null);

  const postBoundary = reading(new Date(Date.now() + 60000).toISOString(), '50');
  const csvText = 'meter_id,register,observed_at,value,unit\n' +
    installed.entityId + ',main,' + postBoundary.observedAt + ',50,m3';
  const batch = dataOf(await mutate(port, ops, '/imports', { fileName: 'boundary.csv', csvText }));
  assert.equal(batch.result.rows[0].state, 'valid');
  const finalProof = await upload('45');
  const body = { reason: 'Retire', closingEvidenceId: finalProof };
  const retired = dataOf(await mutate(port, ops, path + '/retire', body, 2, 'lifecycle-retirement'));
  assert.equal(retired.version, 3);
  assert.equal(retired.result.finalValue, '45');
  assert.ok(Date.parse(retired.result.effectiveAt) >= Date.parse(observedAt));
  assert.deepEqual(dataOf(await mutate(port, ops, path + '/retire', body, 2, 'lifecycle-retirement')), retired);
  assert.equal((await mutate(port, ops, path + '/retire', body, 3)).status, 409);
  assert.equal((await mutate(port, employee, path + '/readings', postBoundary, 3)).status, 409);
  assert.equal((await mutate(port, employee, path + '/preview', postBoundary, 3)).status, 409);
  assert.equal((await mutate(port, ops, path + '/segments', { from: postBoundary.observedAt, factor: '2' }, 3)).status, 409);
  const commit = '/imports/' + batch.entityId + '/commit';
  assert.equal((await mutate(port, ops, commit, { digest: batch.result.digest }, batch.version)).status, 422);
  assert.equal(dataOf(await read(port, ops, '/imports/' + batch.entityId)).status, 'previewed');
  assert.deepEqual(dataOf(await mutate(port, employee, path + '/readings', prior, 2, 'lifecycle-original-reading')), original);
  assert.deepEqual(dataOf(await read(port, employee, path + '/segments?revision=' + before.revision)), before);
  const after = dataOf(await read(port, employee, path + '/segments'));
  assert.equal(after.items[0].effectiveTo, retired.result.effectiveAt);
  assert.equal(after.retirement.eventId, retired.eventIds.at(-1));
  assert.deepEqual(dataOf(await read(port, employee, path + '/readings')).items.map((row) => row.value), ['35', '40', '45']);
  assert.deepEqual(quantityForInterval(app.db, interval, { revision: before.revision }), historic);
  assert.equal(decimalToString(quantityForInterval(app.db, { ...interval, toReadingId: retired.result.finalReadingId }).quantity), '20');
  assert.equal((await mutate(port, employee, path + '/readings', reading(prior.observedAt, '46'), 3)).status, 422);
  assert.ok(!dataOf(await read(port, employee, '/today')).dueReadings.some((row) => row.meterId === installed.entityId));
  assert.equal(dataOf(await read(port, employee, '/branches/N-03')).meters.find((row) => row.id === installed.entityId).state, 'retired');
});

test('unused meter can retire without a fabricated reading and stays addressable in its facility', async (t) => {
  const { port } = await startTestApp(t);
  const ops = await login(port, 'ops-n');
  const installed = dataOf(await mutate(port, ops, '/meters', {
    facilityId: 'N-03', resource: 'water', register: 'main', unit: 'm3', boundary: 'own',
  }));
  const path = '/meters/' + installed.entityId;
  const retired = dataOf(await mutate(port, ops, path + '/retire', { reason: 'Unused meter removed' }, 1));
  assert.equal(retired.result.finalReadingId, null);
  assert.equal(dataOf(await read(port, ops, path + '/readings')).total, 0);
  assert.equal(dataOf(await read(port, ops, path + '/segments')).retirement.reason, 'Unused meter removed');
});

test('rights drafts require an independent reviewer with both payer scopes', async (t) => {
  const { app, port } = await startTestApp(t);
  const [maker, reviewer, poster, employee] = await Promise.all(['maker-n', 'regional-n', 'poster-n', 'employee-s'].map((name) => login(port, name)));
  const path = '/accounts/P1/terms';
  const history = path + '?kind=rights';
  const draft = dataOf(await mutate(port, maker, path, {
    kind: 'rights', effectiveFrom: '2027-01-01', effectiveTo: '2027-02-01', reason: 'New instrument',
    evidenceIds: ['ev-terms-generic'], terms: { boundary: 'branch', lease: 'variable',
      payers: [{ payer: 'post', share: '1', canAdjust: true, canPost: true, canSwitch: false, canRepair: false }] },
  }));
  for (const auth of [maker, poster]) assert.ok(!dataOf(await read(port, auth, history)).items.some((row) => row.id === draft.entityId));
  assert.equal((await read(port, employee, history)).status, 404);
  const pending = dataOf(await read(port, reviewer, history)).items.find((row) => row.id === draft.entityId);
  assert.equal(pending.state, 'draft');
  assert.deepEqual(pending.eventIds, draft.eventIds);
  assert.equal((await mutate(port, reviewer, path + '/publish', { draftId: draft.entityId }, draft.version + 1)).status, 409);
  const published = dataOf(await mutate(port, reviewer, path + '/publish', { draftId: draft.entityId }, draft.version));
  const row = dataOf(await read(port, poster, history + '&effectiveOn=2027-01-31')).items[0];
  assert.equal(row.state, 'published');
  assert.equal(row.approverId, 'u-regional-n');
  assert.deepEqual(row.eventIds, [...draft.eventIds, ...published.eventIds]);
  assert.equal(dataOf(await read(port, poster, history + '&effectiveOn=2027-02-01')).total, 0);
  app.db.prepare("UPDATE grants SET scope_json=? WHERE capability='accounts.read' AND user_id='u-poster-n'")
    .run(JSON.stringify({ accounts: ['P1'], payer: 'post' }));
  assert.equal((await read(port, poster, history)).status, 404);
});

test('directory handoff is explicit, atomic and keeps the predecessor snapshot', async (t) => {
  const { app, port } = await startTestApp(t);
  const it = await login(port, 'it-n');
  const predecessor = 'cv-resource-gas-1';
  const before = dataOf(await read(port, it, '/config'));
  const save = async (from, to = null) => {
    const draft = dataOf(await mutate(port, it, '/config', { kind: 'resource', key: 'gas', label: 'Газ',
      effectiveFrom: from, effectiveTo: to, reason: 'Policy change', definition: { unit: 'm3', applicability: 'explicit' } }));
    const path = '/config/' + draft.entityId + '/action';
    const preview = dataOf(await mutate(port, it, path, { action: 'preview' }, draft.version));
    return { path, version: draft.version, body: { action: 'publish', previewHash: preview.result.previewHash } };
  };
  const first = await save('2027-03-01');
  assert.equal((await mutate(port, it, first.path, first.body, first.version)).status, 409);
  assert.equal((await mutate(port, it, first.path, { ...first.body, predecessorId: 'cv-resource-water-1' }, first.version)).status, 409);
  assert.equal(app.db.prepare('SELECT effective_to FROM config_versions WHERE id=?').get(predecessor).effective_to, null);
  const published = dataOf(await mutate(port, it, first.path, { ...first.body, predecessorId: predecessor }, first.version));
  const now = dataOf(await read(port, it, '/config'));
  const old = now.versions.find((row) => row.id === predecessor);
  assert.equal(old.effective_to, '2027-03-01');
  assert.equal(old.successor_id, published.entityId);
  assert.equal(app.db.prepare('SELECT effective_to FROM config_versions WHERE id=?').get(predecessor).effective_to, null);
  const historical = dataOf(await read(port, it, '/config?revision=' + before.revision));
  assert.equal(historical.versions.find((row) => row.id === predecessor).effective_to, null);
  assert.ok(!historical.versions.some((row) => row.id === published.entityId));
  const overlapping = await save('2027-02-01', '2027-04-01');
  assert.equal((await mutate(port, it, overlapping.path, { ...overlapping.body, predecessorId: published.entityId }, overlapping.version)).status, 409);
});

test('grant directory and regional triage use live scoped permissions; missing gas stays unknown', async (t) => {
  const { app, port } = await startTestApp(t);
  const [admin, employee, regional] = await Promise.all(['security-n', 'employee-n', 'regional-n'].map((name) => login(port, name)));
  const enterVisitors = () => mutate(port, employee, '/branches/N-03/visitors', {
    periodFrom: '2027-02-01', periodTo: '2027-03-01', count: 20, reason: 'Visitor register',
  });
  assert.equal((await enterVisitors()).status, 403);
  const issued = dataOf(await mutate(port, admin, '/grants', {
    userId: 'u-employee-n', capability: 'visitors.write', scope: { region: 'north' }, reason: 'Visitor duty',
  }));
  assert.equal((await read(port, employee, '/grants')).status, 403);
  assert.equal((await read(port, admin, '/grants?region=south')).status, 403);
  const grants = dataOf(await read(port, admin, '/grants')).items;
  const start = dataOf(await read(port, admin, '/grants?limit=1'));
  assert.ok(start.nextCursor);
  const next = '/grants?' + new URLSearchParams({ cursor: start.nextCursor, limit: '1' });
  assert.equal(dataOf(await read(port, admin, next)).items.length, 1);
  assert.ok(grants.every((row) => row.region === 'north'));
  const visitorGrants = dataOf(await read(port, admin, '/grants?capability=visitors.write')).items;
  assert.ok(visitorGrants.some((row) => row.id === issued.entityId));
  assert.ok(visitorGrants.every((row) => row.scope.region === 'north' && row.capability === 'visitors.write'));
  assert.deepEqual(grants.find((row) => row.id === issued.entityId).eventIds, issued.eventIds);
  assert.equal((await enterVisitors()).status, 200);
  const revokePath = '/grants/' + issued.entityId + '/revoke';
  const revoked = dataOf(await mutate(port, admin, revokePath, { reason: 'Duty ended' }, 1));
  assert.equal((await enterVisitors()).status, 403);
  assert.equal((await mutate(port, admin, revokePath, { reason: 'Duplicate revoke' }, 1)).status, 409);
  assert.ok(!dataOf(await read(port, admin, '/grants')).items.some((row) => row.id === issued.entityId));
  assert.equal((await read(port, admin, next)).status, 400);
  assert.deepEqual(dataOf(await read(port, admin, '/audit?entityId=' + issued.entityId)).items.map((row) => row.id), [...issued.eventIds, ...revoked.eventIds]);
  const queue = dataOf(await read(port, regional, '/triage'));
  assert.ok(queue.items.length);
  assert.ok(queue.items.every((row) => row.facilityId.startsWith('N-') && row.deltaK === null));
  assert.equal((await read(port, regional, '/cases/' + queue.items[0].caseId)).status, 404);
  assert.equal((await read(port, employee, '/triage')).status, 403);
  const gas = async (id) => dataOf(await read(port, regional, '/branches/' + id + '?effectiveOn=2026-11-10')).applicability.gas;
  assert.equal((await gas('N-05')).state, 'not_applicable');
  assert.equal((await gas('N-14')).state, 'unknown');
  assert.equal((await gas('N-03')).state, 'applicable');
  app.db.prepare("UPDATE grants SET revoked_at=? WHERE user_id='u-regional-n' AND capability='triage.queue.read'").run(new Date().toISOString());
  assert.equal((await read(port, regional, '/triage')).status, 403);
});
