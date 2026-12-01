import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { replayG3 } from '../src/g3.js';
import { createApp } from '../src/server.js';
import { parseCsv, readStoreZip } from '../src/util.js';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';

const F1 = { approvalId: 'ap-p1-rev-01', settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' };
const G3 = new URL('../fixtures/g3-verification/', import.meta.url);

function vectors(path) {
  return fs.readFileSync(new URL(path, G3), 'utf8').trim().split('\n').map(JSON.parse).filter((row) => row.kind === 'bill');
}

test('G3 matches independent archived packet vectors in both modes', () => {
  const root = new URL('..', import.meta.url).pathname;
  const archives = [
    ['primary', 'results/decisions.jsonl', false],
    ['reserve', 'reserve/results/original/decisions.jsonl', false],
    ['reserve', 'reserve/results/guarded/decisions.jsonl', true],
  ];
  for (const [dataset, path, guarded] of archives) {
    const replay = replayG3(root, dataset);
    const rows = Map.groupBy(replay.rows, (row) => row.packetId);
    const packets = new Map(replay.packetSummaries.map((row) => [row.packetId, row]));
    const archive = vectors(path);
    assert.equal(archive.length, 80);
    for (const { id, arm, decision } of archive) {
      const packetRows = rows.get(id);
      const packet = packets.get(id);
      assert.deepEqual(packetRows.map((row) => row.signedAdjustmentK ?? 0), decision.credits, id);
      assert.deepEqual(packetRows.map((row) => row[guarded ? 'futureOpportunityK' : 'legacyFutureK'] ?? 0), decision.menu, id);
      assert.equal(['independent', 'independent_desk', 'desk'].includes(arm) ? packet.independentCostK : packet.costK, decision.cost, id);
    }
  }
});

test('F1 receipt, immutable posted window, export reauthorization and original actor', async (t) => {
  const { app, port } = await startTestApp(t);
  const poster = await login(port, 'poster-n');
  const retry = await login(port, 'poster2-n');
  const regional = await login(port, 'regional-n');
  const receipt = dataOf(await mutate(port, poster, '/adjustments/p1-rev-01/post', F1, 2, 'f1-post-p1-postal-rev-01'));
  t.diagnostic(JSON.stringify(receipt));
  assert.deepEqual(receipt.result, { entryId: 'en-p1-debit', payer: 'post', amountK: -1050, settledK: 1500, costK: 400, netK: 1100 });
  assert.deepEqual(dataOf(await mutate(port, retry, '/adjustments/p1-rev-01/post', F1, 3, 'f1-post-p1-postal-rev-01')), receipt);
  assert.equal(app.db.prepare("SELECT actor_id FROM events WHERE id='evt-p1-debit'").get().actor_id, 'u-poster-n');
  const context = { accountId: 'P1', postedFrom: '2026-12-05', postedTo: '2026-12-06' };
  const reports = [];
  for (const format of ['csv', 'xlsx']) {
    const report = dataOf(await mutate(port, regional, '/reports', { kind: 'settlements', format, context }));
    const result = await rawRequest(port, 'GET', `/reports/${report.entityId}/download`, { cookie: regional.cookie });
    const metadata = dataOf(await rawRequest(port, 'GET', `/reports/${report.entityId}`, { cookie: regional.cookie }));
    assert.deepEqual(metadata.manifest.totals, { settledK: -1050, costK: 0, netK: -1050, costSources: [] });
    t.diagnostic(JSON.stringify({ kind: metadata.kind, format, sha256: metadata.sha256, revision: metadata.revision, rowIds: metadata.manifest.rowIds }));
    assert.equal(result.status, 200);
    if (format === 'csv') {
      const [fields, ...rows] = parseCsv(result.payload.toString());
      assert.equal(rows.length, 1);
      assert.equal(rows[0][fields.indexOf('amountK')], '-1050');
    } else {
      const xml = readStoreZip(result.payload).get('xl/worksheets/sheet1.xml').toString();
      assert.match(xml, /<v>-1050<\/v>/);
      assert.doesNotMatch(xml, /<f[ >]/);
    }
    reports.push(report.entityId);
  }
  app.db.prepare("UPDATE grants SET revoked_at=? WHERE user_id='u-regional-n' AND capability='export'").run(new Date().toISOString());
  for (const id of reports) assert.equal((await rawRequest(port, 'GET', `/reports/${id}/download`, { cookie: regional.cookie })).status, 403);
  app.db.prepare("UPDATE grants SET revoked_at=? WHERE user_id='u-poster2-n' AND capability='finance.post'").run(new Date().toISOString());
  assert.equal((await mutate(port, retry, '/adjustments/p1-rev-01/post', F1, 2, 'f1-post-p1-postal-rev-01')).status, 403);
});

test('entry, receipt and event roll back together on a real SQLite trigger failure and retry after reopen', async (t) => {
  const { app, port, dbFile } = await startTestApp(t);
  const poster = await login(port, 'poster-n');
  const operation = 'f1-atomic-retry';
  app.db.exec(`CREATE TRIGGER test_fail_f1 BEFORE INSERT ON events WHEN NEW.id='evt-p1-debit'
    BEGIN SELECT RAISE(ABORT, 'test-only event write abort'); END;`);
  const failed = await mutate(port, poster, '/adjustments/p1-rev-01/post', F1, 2, operation);
  assert.equal(failed.status, 500);
  assert.equal(app.db.prepare("SELECT id FROM entries WHERE id='en-p1-debit'").get(), undefined);
  assert.equal(app.db.prepare('SELECT operation_id FROM operations WHERE operation_id=?').get(operation), undefined);
  assert.equal(app.db.prepare("SELECT state FROM adjustments WHERE id='p1-rev-01'").get().state, 'approved');
  app.db.exec('DROP TRIGGER test_fail_f1');

  const reopened = createApp({ dbFile, seedScale: 0 });
  await new Promise((resolve, reject) => reopened.server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => reopened.server.close(resolve));
    reopened.db.close();
  });
  const result = dataOf(await mutate(reopened.server.address().port, poster, '/adjustments/p1-rev-01/post', F1, 2, operation));
  assert.deepEqual(result.eventIds, ['evt-p1-debit']);
  assert.equal(reopened.db.prepare('SELECT COUNT(*) AS count FROM events WHERE operation_id=?').get(operation).count, 1);
});

async function contestPostingCap(t, dbFile, poster, paths, prefix) {
  const gate = new SharedArrayBuffer(4);
  let ready = 0;
  return Promise.all(paths.map(({ path, body }, index) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../scripts/sqlite-cap-worker.mjs', import.meta.url), {
      workerData: { dbFile, gate, path, body, session: { cookie: poster.cookie, csrf: poster.csrf }, operationId: `${prefix}-${index}` },
    });
    t.after(() => worker.terminate());
    worker.once('error', reject);
    worker.once('exit', (code) => { if (code) reject(new Error(`cap worker exited with ${code}`)); });
    worker.on('message', (result) => {
      if (!result.ready) return resolve(result);
      ready += 1;
      if (ready === paths.length) {
        const signal = new Int32Array(gate);
        Atomics.store(signal, 0, 1);
        Atomics.notify(signal, 0);
      }
    });
  })));
}

test('two approved reversals with different instruments contend for the same cap', async (t) => {
  const { app, port, dbFile } = await startTestApp(t);
  const [maker, checker, poster, manager] = await Promise.all(['maker-n', 'checker-n', 'poster-n', 'manager-n'].map((user) => login(port, user)));
  const paths = await Promise.all(['RCAP-A', 'RCAP-B'].map(async (documentNumber) => {
    const instrument = dataOf(await mutate(port, manager, '/evidence', {
      parentKind: 'invoice_line', parentId: 'il-P1-energy', kind: 'signed_instrument',
      date: '2026-12-05', fileName: 'synthetic.pdf', mime: 'application/pdf', base64: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64'),
      claims: [{ issuerId: 'supplier-n', documentNumber, documentVersion: '1', lineKey: '1',
        accountId: 'P1', invoiceLineId: 'il-P1-energy', periodFrom: '2026-11-01', periodTo: '2026-12-01',
        payer: 'post', quantity: '100', unit: 'kWh', amountK: -1500 }],
    }));
    const settlementEvidenceId = instrument.entityId;
    const adjustment = dataOf(await mutate(port, maker, '/adjustments', {
      invoiceLineId: 'il-P1-energy', payer: 'post', amountK: -1500, reversesEntryId: 'en-p1-credit',
      evidenceIds: [settlementEvidenceId], reason: 'signed cap test',
    }));
    const path = `/adjustments/${adjustment.entityId}`;
    const approval = dataOf(await mutate(port, checker, `${path}/approve`, { evidenceIds: [settlementEvidenceId] }, 1));
    return { path, body: { approvalId: approval.result.approvalId, settlementEvidenceId, documentLineKey: '1' } };
  }));
  const outcomes = await contestPostingCap(t, dbFile, poster, paths, 'cap-race');
  assert.deepEqual(outcomes.map((result) => result.status).sort(), [200, 409]);
  assert.match(outcomes.find(({ status }) => status === 409).payload.error.details.reason, /cap/);
  assert.deepEqual(app.db.prepare("SELECT amount_k FROM entries WHERE reverses_entry_id='en-p1-credit'").all().map(({ amount_k }) => amount_k), [-1500]);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM events WHERE operation_id LIKE 'cap-race-%'").get().count, 1);
});

test('G3 HTTP and downloaded CSV reproduce both source digests and all row IDs', async (t) => {
  const { port } = await startTestApp(t);
  const regional = await login(port, 'regional-n');
  const maker = await login(port, 'maker-n');
  for (const [dataset, signedK, costK, netK] of [
    ['primary', 1956047, 256450, 1699597], ['reserve', 1944775, 248430, 1696345],
  ]) {
    const archive = dataOf(await rawRequest(port, 'GET', `/evidence-replays/${dataset}`, { cookie: regional.cookie }));
    assert.deepEqual([archive.totals.signedK, archive.totals.enrolledCostK, archive.totals.modeledNetK], [signedK, costK, netK]);
    assert.equal(archive.totals.legacyFutureK - archive.totals.supportedFutureK, 660000);
    const report = dataOf(await mutate(port, regional, '/reports', { kind: 'evidence_replay', format: 'csv', targetId: dataset }));
    const issued = dataOf(await rawRequest(port, 'GET', `/reports/${report.entityId}`, { cookie: regional.cookie }));
    assert.equal(issued.manifest.sourceDigest, archive.sourceDigest);
    const download = await rawRequest(port, 'GET', `/reports/${report.entityId}/download`, { cookie: regional.cookie });
    assert.equal(download.status, 200);
    const [fields, ...rows] = parseCsv(download.payload.toString());
    assert.equal(rows.length, 158);
    for (const [index, row] of rows.entries()) {
      const source = archive.rows[index];
      for (const key of ['packetId', 'rowIndex', 'signedAdjustmentK', 'futureOpportunityK', 'status']) {
        assert.equal(row[fields.indexOf(key)], String(source[key] ?? ''));
      }
      assert.equal(row[fields.indexOf('sourceDigest')], archive.sourceDigest);
    }
    assert.equal((await mutate(port, maker, '/adjustments', { invoiceLineId: archive.rows[0].packetId,
      payer: 'post', amountK: 1, reason: 'archive is read only' })).status, 404);
    t.diagnostic(`${dataset} ${archive.sourceDigest} · 158 rows · ${signedK}/${costK}/${netK} K`);
  }
});

test('a corrected Moscow tariff-boundary reading reprices both adjacent slices and stales approval', async (t) => {
  const { port, app } = await startTestApp(t);
  const ops = await login(port, 'ops-n');
  const poster = await login(port, 'poster-n');
  const before = dataOf(await rawRequest(port, 'GET', '/invoices/inv-P1-202611', { cookie: poster.cookie }));
  assert.equal(before.lines[0].intervalParts[0].toReadingId, 'rd-P1-1115');
  const correction = dataOf(await mutate(port, ops, '/meters/m-P1-e/readings', { register: 'day',
    observedAt: '2026-11-15T00:00:00+03:00', unit: 'kWh', value: '1041', source: 'manual',
    evidenceIds: [], supersedesId: 'rd-P1-1115' }, 1));
  const after = dataOf(await rawRequest(port, 'GET', '/invoices/inv-P1-202611', { cookie: poster.cookie }));
  assert.equal(after.billedK, 61000);
  assert.equal(after.replayedK, 57515);
  assert.deepEqual(after.lines[0].intervalParts.map((part) => part.quantity), ['41', '59']);
  assert.equal(after.lines[0].intervalParts[0].toReadingId, correction.entityId);
  assert.equal(after.lines[0].intervalParts[1].fromReadingId, correction.entityId);
  const historical = dataOf(await rawRequest(port, 'GET', '/invoices/inv-P1-202611?revision=' + before.revision, poster));
  assert.equal(historical.replayedK, 57600);
  assert.equal(historical.lines[0].intervalParts[0].toReadingId, 'rd-P1-1115');
  const denied = await mutate(port, poster, '/adjustments/p1-rev-01/post', F1, 2);
  assert.equal(denied.status, 409);
  assert.match(denied.payload.error.details.reason, /entitlement changed/);
  assert.throws(() => app.db.prepare("UPDATE entries SET amount_k=1 WHERE id='en-p1-credit'").run(), /immutable/);
});

test('authorized variable payer gets the scoped prospective case recommendation', async (t) => {
  const { port } = await startTestApp(t);
  const manager = await login(port, 'manager-n');
  const response = dataOf(await rawRequest(port, 'GET', '/cases/case-twin-water', { cookie: manager.cookie }));
  const { recommendation } = response;
  assert.deepEqual([recommendation.grossK, recommendation.costK, recommendation.netK, recommendation.projectedQuantity],
    [300000, 140000, 160000, '30']);
  assert.equal(recommendation.physicalSavingsConfirmed, false);
  assert.ok(recommendation.sourceRefs.some((source) => source.id === 'ev-twin-repair-plan'));
});

test('explainer keeps the requested B revision after later landlord evidence', async (t) => {
  const { port } = await startTestApp(t);
  const [manager, it] = await Promise.all([login(port, 'manager-n'), login(port, 'it-n')]);
  dataOf(await mutate(port, manager, '/cases/case-b-water/action', { action: 'attach_evidence', evidenceIds: ['ev-b-flow'] }, 1));
  dataOf(await mutate(port, it, '/demo/clock', { now: '2026-12-06T09:00:00Z' }));
  dataOf(await mutate(port, manager, '/cases/case-b-water/action', { action: 'attach_evidence', evidenceIds: ['ev-b-lease'] }, 2));
  const body = { facilityId: 'N-B', resource: 'water', periodFrom: '2026-11-01', periodTo: '2026-12-01', intent: 'bill_increase' };
  const old = dataOf(await mutate(port, manager, '/explain', { ...body, asOf: '2026-12-05T12:00:00Z' }));
  const current = dataOf(await mutate(port, manager, '/explain', body));
  assert.deepEqual([old.version, old.payer, old.buckets.find((row) => row.key === 'unresolved').amountK], [2, 'unknown', 300000]);
  assert.deepEqual([current.version, current.payer, current.buckets.find((row) => row.key === 'other_payer').amountK], [3, 'landlord', 300000]);
});

test('two approved originals with different instruments contend for one 2550K entitlement', async (t) => {
  const { app, port, dbFile } = await startTestApp(t);
  const [maker, checker, poster, manager, ops] = await Promise.all(
    ['maker-n', 'checker-n', 'poster-n', 'manager-n', 'ops-n'].map((user) => login(port, user)));
  const current = dataOf(await rawRequest(port, 'GET', '/invoices/inv-P1-202611', { cookie: poster.cookie }));
  const invoice = dataOf(await mutate(port, ops, '/accounts/P1/invoices', {
    periodFrom: current.periodFrom, periodTo: current.periodTo, invoiceNumber: 'CAP-ORIGINAL-SYNTHETIC',
    lines: [{ lineKey: 'cap', quantity: '100', unit: 'kWh', amountK: 61000,
      intervalRefs: current.lines[0].intervalParts.map(({ meterId, register, fromReadingId, toReadingId }) => ({
        meterId, register, fromReadingId, toReadingId,
      })) }],
  }));
  const line = app.db.prepare('SELECT id FROM invoice_lines WHERE invoice_id=?').get(invoice.entityId).id;
  const paths = await Promise.all(['ORIGINAL-A', 'ORIGINAL-B'].map(async (documentNumber) => {
    const instrument = dataOf(await mutate(port, manager, '/evidence', {
      parentKind: 'invoice_line', parentId: line, kind: 'signed_instrument', date: '2026-12-05',
      fileName: 'synthetic.pdf', mime: 'application/pdf', base64: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64'),
      claims: [{ issuerId: 'supplier-n', documentNumber, documentVersion: '1', lineKey: '1',
        accountId: 'P1', invoiceLineId: line, periodFrom: current.periodFrom, periodTo: current.periodTo,
        payer: 'post', quantity: '100', unit: 'kWh', amountK: 1500 }],
    }));
    const settlementEvidenceId = instrument.entityId;
    const adjustment = dataOf(await mutate(port, maker, '/adjustments', {
      invoiceLineId: line, payer: 'post', amountK: 1500, evidenceIds: [settlementEvidenceId], reason: 'signed original cap test',
    }));
    const path = `/adjustments/${adjustment.entityId}`;
    const approval = dataOf(await mutate(port, checker, `${path}/approve`, { evidenceIds: [settlementEvidenceId] }, 1));
    return { path, body: { approvalId: approval.result.approvalId, settlementEvidenceId, documentLineKey: '1' } };
  }));
  const outcomes = await contestPostingCap(t, dbFile, poster, paths, 'original-race');
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), [200, 409]);
  assert.match(outcomes.find(({ status }) => status === 409).payload.error.details.reason, /cap/);
  assert.deepEqual(app.db.prepare('SELECT amount_k FROM entries WHERE invoice_line_id=?').all(line).map(({ amount_k }) => amount_k), [1500]);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM events WHERE operation_id LIKE 'original-race-%'").get().count, 1);
});
