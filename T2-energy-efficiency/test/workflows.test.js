import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';
import { sha256 } from '../src/util.js';

const readingBody = { register: 'main', observedAt: '2026-12-01T09:00:00.000Z', value: '1100', unit: 'm3', source: 'manual', evidenceIds: [], supersedesId: null };

test('meter preview and manual reading persist accepted reading; negative delta is held', async (t) => {
  const { port } = await startTestApp(t);
  const employee = await login(port, 'employee-n');
  const previewRes = await rawRequest(port, 'POST', '/meters/m-n03-water/preview', {
    cookie: employee.cookie,
    csrf: employee.csrf,
    body: { operationId: 'preview-1', expectedVersion: 1, ...readingBody },
  });
  const preview = dataOf(previewRes);
  assert.equal(preview.valid, true);
  assert.equal(preview.priorValue, '1000');
  assert.equal(preview.delta, '100');
  const posted = await mutate(port, employee, '/meters/m-n03-water/readings', readingBody, 1, 'reading-positive-1');
  assert.equal(posted.status, 200, JSON.stringify(posted.payload));
  assert.equal(posted.payload.data.result.status, 'accepted');
  const negative = await mutate(port, employee, '/meters/m-n03-water/readings', { ...readingBody, observedAt: '2026-12-02T09:00:00.000Z', value: '900' }, 1, 'reading-negative-1');
  assert.equal(negative.status, 200);
  assert.equal(negative.payload.data.result.status, 'held');
  assert.equal(negative.payload.data.result.holdCode, 'negative_delta_requires_rollover_evidence');
  const list = dataOf(await rawRequest(port, 'GET', '/meters/m-n03-water/readings', { cookie: employee.cookie }));
  assert.ok(list.items.some((r) => r.value === '1100' && r.status === 'accepted'));
  assert.ok(list.items.some((r) => r.value === '900' && r.status === 'held'));
});

test('CSV import validates digest, commits atomically and blocks invalid rows', async (t) => {
  const { port, app } = await startTestApp(t);
  const ops = await login(port, 'ops-n');
  const csv = 'meter_id,register,observed_at,value,unit\nm-n03-water,main,2026-12-01T09:00:00.000Z,1100,m3\nm-n03-gas,main,2026-12-01T09:00:00.000Z,10,m3';
  const created = await mutate(port, ops, '/imports', { fileName: 'batch.csv', csvText: csv }, 0, 'import-create-1');
  assert.equal(created.status, 200);
  const { batchId, digest } = created.payload.data.result;
  const wrong = await mutate(port, ops, `/imports/${batchId}/commit`, { digest: 'wrong' }, 1, 'import-wrong-digest');
  assert.equal(wrong.status, 409);
  const committed = await mutate(port, ops, `/imports/${batchId}/commit`, { digest }, 1, 'import-commit-1');
  assert.equal(committed.status, 200, JSON.stringify(committed.payload));
  assert.equal(committed.payload.data.result.counts.committed, 2);
  const replay = await mutate(port, ops, `/imports/${batchId}/commit`, { digest }, 1, 'import-commit-1');
  assert.deepEqual(replay.payload.data, committed.payload.data);
  const invalidCsv = 'meter_id,register,observed_at,value,unit\nmissing,main,2026-12-01T09:00:00.000Z,1,m3';
  const invalid = await mutate(port, ops, '/imports', { fileName: 'bad.csv', csvText: invalidCsv }, 0, 'import-create-bad');
  assert.equal(invalid.status, 200);
  const badCommit = await mutate(port, ops, `/imports/${invalid.payload.data.result.batchId}/commit`, { digest: invalid.payload.data.result.digest }, 1, 'import-commit-bad');
  assert.equal(badCommit.status, 422);
  assert.equal(app.db.prepare(`SELECT COUNT(*) AS n FROM readings WHERE meter_id='missing'`).get().n, 0);
});

test('branch draft/photo/version/publish flow keeps overlap and scoped evidence rules', async (t) => {
  const { port } = await startTestApp(t);
  const manager = await login(port, 'manager-n');
  const regional = await login(port, 'regional-n');
  const base = {
    region: 'north', typeVersionId: 'cv-branch-post-1', address: 'ул. Тестовая, 1', areaM2: 100, floors: 1,
    hours: { mon: [{ from: '09:00', to: '18:00' }] }, responsibleIds: ['u-manager-n'], photoId: null,
    timeZone: 'Europe/Moscow', effectiveFrom: '2026-12-01', effectiveTo: null, reason: 'acceptance fixture', name: 'ОПС Тест', climateBand: 'Dfb', customValues: {},
  };
  const created = await mutate(port, manager, '/branches', base, 0, 'branch-create-acceptance');
  assert.equal(created.status, 200, JSON.stringify(created.payload));
  const branchId = created.payload.data.result.branchId;
  const upload = await mutate(port, manager, '/evidence', {
    parentKind: 'branch', parentId: branchId, kind: 'photo', date: '2026-12-01', fileName: 'photo.jpg', mime: 'image/jpeg', base64: readFileSync(new URL('../public/assets/branch.jpg', import.meta.url)).toString('base64'), signer: 'manager', documentRef: null, scope: null, claims: [],
  }, 0, 'branch-photo-upload');
  assert.equal(upload.status, 200);
  const photoId = upload.payload.data.result.evidenceId;
  const versioned = await mutate(port, manager, `/branches/${branchId}/version`, { ...base, photoId, draftId: created.payload.data.result.draftId }, 1, 'branch-version-photo');
  assert.equal(versioned.status, 200, JSON.stringify(versioned.payload));
  const published = await mutate(port, regional, `/branches/${branchId}/publish`, { draftId: versioned.payload.data.result.draftId }, 2, 'branch-publish-photo');
  assert.equal(published.status, 200, JSON.stringify(published.payload));
  const card = dataOf(await rawRequest(port, 'GET', `/branches/${branchId}`, { cookie: manager.cookie }));
  assert.equal(card.current.photo_id, photoId);
  const south = await login(port, 'employee-s');
  const denied = await rawRequest(port, 'GET', `/branches/${branchId}`, { cookie: south.cookie });
  assert.equal(denied.status, 404);
});

test('water replay examples: tariff-only decomposition, physical consumption and landlord terms', async (t) => {
  const { port } = await startTestApp(t);
  const manager = await login(port, 'manager-n');
  const a = dataOf(await rawRequest(port, 'GET', '/cases/case-a-price', { cookie: manager.cookie }));
  const buckets = Object.fromEntries(a.buckets.map((b) => [b.key, b.amountK]));
  assert.equal(buckets.physical, 0);
  assert.equal(buckets.price, 300000);
  assert.equal(a.buckets.reduce((s, b) => s + b.amountK, 0), a.deltaK);
  const b0 = dataOf(await rawRequest(port, 'GET', '/cases/case-b-water', { cookie: manager.cookie }));
  assert.equal(b0.payer, 'unknown');
  const flow = dataOf(await mutate(port, manager, '/cases/case-b-water/action', {
    action: 'attach_evidence', evidenceIds: ['ev-b-flow'], reason: 'independent flow evidence',
  }, b0.version, 'case-b-flow'));
  const observed = dataOf(await rawRequest(port, 'GET', '/cases/case-b-water', { cookie: manager.cookie }));
  assert.equal(observed.physicalQuantity, '30');
  assert.equal(observed.payer, 'unknown');
  assert.equal(observed.buckets.find(({ key }) => key === 'unresolved').amountK, 300000);
  const attach = await mutate(port, manager, '/cases/case-b-water/action', { action: 'attach_evidence', reason: 'lease controls payer', evidenceIds: ['ev-b-lease'], disposition: null, recipientId: null, workId: null, compareInvoiceId: null }, flow.version, 'case-b-attach');
  assert.equal(attach.status, 200, JSON.stringify(attach.payload));
  const b1 = dataOf(await rawRequest(port, 'GET', '/cases/case-b-water', { cookie: manager.cookie }));
  assert.equal(b1.payer, 'landlord');
  const bucketsB = Object.fromEntries(b1.buckets.map((x) => [x.key, x.amountK]));
  assert.equal(bucketsB.other_payer, 300000);
  assert.equal(b1.buckets.reduce((s, x) => s + x.amountK, 0), b1.deltaK);
});

test('tariff G4 hand reproduction: 570/520/-5/+55 and 414/106 future comparison', async (t) => {
  const { port } = await startTestApp(t);
  const maker = await login(port, 'maker-n');
  const inv = dataOf(await rawRequest(port, 'GET', '/invoices/inv-OCT-1-202610', { cookie: maker.cookie }));
  assert.equal(inv.billedK, 57000);
  assert.equal(inv.replayedK, 52000);
  const compare = dataOf(await rawRequest(port, 'GET', '/accounts/OCT-1/compare?alternativeId=tv-OCT-1-tariff-alt', { cookie: maker.cookie }));
  assert.equal(compare.currentK, 52000);
  assert.equal(compare.alternativeK, 41400);
  assert.equal(compare.signedAdjustmentK, 5500);
  assert.equal(compare.futureSameUseK, 10600);
});

test('network cohort exact test: coverage 3/4, aggregate denominators and н/д semantics', async (t) => {
  const { port } = await startTestApp(t);
  const regional = await login(port, 'regional-n');
  const data = dataOf(await rawRequest(port, 'GET', '/network?resource=electricity&region=north&limit=200', { cookie: regional.cookie }));
  const cohort = Object.fromEntries(data.items.filter((r) => r.facilityId.startsWith('COH-')).map((r) => [r.facilityId, r]));
  assert.equal(data.coverage.valid >= 3, true);
  assert.equal(cohort['COH-A'].perM2, 1);
  assert.equal(cohort['COH-A'].perVisitor, 10);
  assert.equal(cohort['COH-B'].perM2, 0);
  assert.equal(cohort['COH-B'].perVisitor, null);
  assert.equal(cohort['COH-B'].perVisitorReason, 'zero_visitors');
  assert.equal(cohort['COH-C'].perVisitor, null);
  assert.equal(cohort['COH-D'].coverage.valid, false);
  const eligible = data.items.filter((r) => r.facilityId.startsWith('COH-') && r.coverage.valid);
  assert.equal(eligible.reduce((s, r) => s + Number(r.quantity), 0), 150);
});

test('work booking overlap, mandatory conflict and independent completion/review', async (t) => {
  const { port } = await startTestApp(t);
  const ops = await login(port, 'ops-n');
  const base = { facilityId: 'N-03', typeVersionId: 'cv-work-maintenance-1', equipmentId: null, caseId: null, teamId: 'team-north-1', assigneeId: 'u-ops-n', dueAt: '2026-12-05T16:00:00.000Z', minutes: 60, skill: 'electrical', mandatoryReason: null, customValues: {} };
  const overlap = await mutate(port, ops, '/work', { ...base, scheduledAt: '2026-12-05T10:30:00.000Z' }, 0, 'work-overlap');
  assert.equal(overlap.status, 409);
  const boundary = await mutate(port, ops, '/work', { ...base, scheduledAt: '2026-12-05T10:00:00.000Z' }, 0, 'work-boundary-existing');
  assert.equal(boundary.status, 409);
  const allowed = await mutate(port, ops, '/work', { ...base, scheduledAt: '2026-12-07T10:00:00.000Z', dueAt: '2026-12-07T16:00:00.000Z' }, 0, 'work-allowed');
  assert.equal(allowed.status, 200, JSON.stringify(allowed.payload));
  const mandatoryMove = await rawRequest(port, 'POST', '/work/work-verification-1/action', {
    cookie: ops.cookie,
    csrf: ops.csrf,
    body: { operationId: 'work-mandatory-move', expectedVersion: 1, action: 'schedule', reason: 'attempt', evidenceIds: [], scheduledAt: '2026-12-06T12:00:00.000Z', assigneeId: null, verificationInputs: null },
  });
  assert.equal(mandatoryMove.status, 409);
});

test('config typed draft preview publish and retire are historically versioned', async (t) => {
  const { port } = await startTestApp(t);
  const it = await login(port, 'it-n');
  const definition = { target: 'work', type: 'object', mandatory: true, skills: ['safety'], fields: [{ id: 'f-ext', key: 'extinguisher_ok', label: 'Огнетушитель', scalar: 'boolean', required: true, roles: ['operations'] }] };
  const created = await mutate(port, it, '/config', { kind: 'work', key: 'safety-round', label: 'Обход безопасности', effectiveFrom: '2026-12-05', effectiveTo: null, definition, reason: 'test' }, 0, 'config-create');
  assert.equal(created.status, 200);
  const draftId = created.payload.data.result.draftId;
  const preview = await mutate(port, it, `/config/${draftId}/action`, { action: 'preview', previewHash: null, reason: null }, 1, 'config-preview');
  assert.equal(preview.status, 200);
  const hash = preview.payload.data.result.previewHash;
  const stale = await mutate(port, it, `/config/${draftId}/action`, { action: 'publish', previewHash: 'wrong', reason: null }, 1, 'config-publish-stale');
  assert.equal(stale.status, 409);
  const published = await mutate(port, it, `/config/${draftId}/action`, { action: 'publish', previewHash: hash, reason: null }, 1, 'config-publish');
  assert.equal(published.status, 200, JSON.stringify(published.payload));
  const configId = published.payload.data.result.configVersionId;
  const retired = await mutate(port, it, `/config/${configId}/action`, { action: 'retire', previewHash: null, reason: 'done' }, 1, 'config-retire');
  assert.equal(retired.status, 200);
});

test('report snapshot is byte-stable after later correction and download is reauthorized', async (t) => {
  const { port, app } = await startTestApp(t);
  const regional = await login(port, 'regional-n');
  const created = await mutate(port, regional, '/reports', { context: { resource: 'electricity', region: 'north' }, kind: 'network', format: 'csv', targetId: null }, 0, 'report-network-1');
  assert.equal(created.status, 200);
  const reportId = created.payload.data.result.reportId;
  const first = await rawRequest(port, 'GET', `/reports/${reportId}?download=1`, { cookie: regional.cookie });
  assert.equal(first.status, 200);
  const digest1 = sha256(first.payload);
  const ops = await login(port, 'ops-n');
  const reading = await mutate(port, ops, '/meters/m-n03-water/readings', readingBody, 1, 'post-report-reading');
  assert.equal(reading.status, 200);
  const second = await rawRequest(port, 'GET', `/reports/${reportId}?download=1`, { cookie: regional.cookie });
  assert.equal(second.status, 200);
  assert.equal(sha256(second.payload), digest1);
  app.db.prepare('UPDATE grants SET revoked_at=? WHERE user_id=? AND capability=?').run(new Date().toISOString(), 'u-regional-n', 'report.create');
  const denied = await rawRequest(port, 'GET', `/reports/${reportId}?download=1`, { cookie: regional.cookie });
  assert.equal(denied.status, 403);
});

test('restart persistence: posted mutation survives reopening the same SQLite file', async (t) => {
  const first = await startTestApp(t);
  const poster = await login(first.port, 'poster-n');
  const body = { approvalId: 'ap-p1-rev-01', settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' };
  const posted = await mutate(first.port, poster, '/adjustments/p1-rev-01/post', body, 2, 'restart-f1-post');
  assert.equal(posted.status, 200);
  const dbFile = first.dbFile;
  await new Promise((resolve) => first.app.server.close(resolve));
  first.app.db.close();
  const { createApp } = await import('../src/server.js');
  const reopened = createApp({ dbFile, seedScale: 0 });
  await new Promise((resolve, reject) => { reopened.server.once('error', reject); reopened.server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { await new Promise((resolve) => reopened.server.close(resolve)); reopened.db.close(); });
  const port = reopened.server.address().port;
  const poster2 = await login(port, 'poster2-n');
  const replay = await mutate(port, poster2, '/adjustments/p1-rev-01/post', body, 2, 'restart-f1-post');
  assert.equal(replay.status, 200);
  assert.equal(replay.payload.data.result.entryId, 'en-p1-debit');
  assert.equal(reopened.db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE id='en-p1-debit'`).get().n, 1);
});
