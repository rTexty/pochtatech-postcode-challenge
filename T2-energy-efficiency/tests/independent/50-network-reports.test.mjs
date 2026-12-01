import test from 'node:test';
import assert from 'node:assert/strict';
import { login, mutate, parseCsvBuffer, readXlsxGrid, request, sha256, sheetRows, startApp } from './harness.mjs';

const F1_POST = { approvalId: 'ap-p1-rev-01', settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' };

test('network ratios, exclusion counters and totals reconcile with row-level facts', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const regional = await login(port, 'regional-n');
  const res = await request(port, 'GET', '/network?periodFrom=2026-11-01&periodTo=2026-12-01&compareFrom=2026-10-01&compareTo=2026-11-01&resource=electricity&region=north&all=1', { cookie: regional.cookie });
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  const body = res.payload.data;
  const byId = new Map(body.items.map((row) => [row.facilityId, row]));

  const n03 = byId.get('N-03');
  assert.equal(n03.quantity, '100');
  assert.equal(n03.areaM2, 200);
  assert.equal(n03.perM2, 0.5, 'the dated 100 -> 200 m2 area change halves per-m2 usage');
  assert.equal(n03.perVisitor, 1, 'per-visitor usage is unchanged by the area version');
  assert.equal(n03.deltaK, 0);
  assert.equal(n03.coverage.valid, true);
  assert.equal(n03.coverage.applicable, true);

  const n05 = byId.get('N-05');
  assert.equal(n05.quantity, '0');
  assert.equal(n05.payableK, 0);
  assert.equal(n05.coverage.valid, true, 'real zero use stays eligible');
  assert.equal(n05.perVisitor, null, 'a zero-visitor row is н/д for the visitor ratio');
  assert.equal(n05.perVisitorReason, 'zero_visitors');
  assert.equal(n05.perM2, 0);

  const cohB = byId.get('COH-B');
  assert.equal(cohB.perVisitor, null);
  assert.equal(cohB.perVisitorReason, 'zero_visitors');
  const cohC = byId.get('COH-C');
  assert.equal(cohC.perVisitor, null);
  assert.equal(cohC.perVisitorReason, 'missing_visitors');
  assert.equal(cohC.coverage.valid, true, 'missing visitors does not invalidate the row');
  const cohD = byId.get('COH-D');
  assert.equal(cohD.coverage.valid, false);
  assert.equal(cohD.quantity, null);
  assert.equal(cohD.payableK, null);
  assert.equal(cohD.deltaK, null);

  const applicable = body.items.filter((row) => row.coverage.applicable);
  const valid = applicable.filter((row) => row.coverage.valid);
  assert.equal(body.coverage.applicable, applicable.length);
  assert.equal(body.coverage.valid, valid.length);
  assert.equal(body.totals.quantity, valid.reduce((sum, row) => sum + Number(row.quantity ?? 0), 0));
  assert.equal(body.totals.payableK, valid.reduce((sum, row) => sum + (row.payableK ?? 0), 0));

  const m2Eligible = valid.filter((row) => row.perM2 !== null);
  const expectedPerM2 = m2Eligible.reduce((sum, row) => sum + Number(row.quantity), 0) / m2Eligible.reduce((sum, row) => sum + Number(row.areaM2), 0);
  assert.ok(Math.abs(body.totals.perM2 - expectedPerM2) < 1e-12, 'the aggregate ratio must use matched quantity and area denominators');
  const visitorEligible = valid.filter((row) => row.perVisitor !== null);
  const expectedPerVisitor = visitorEligible.reduce((sum, row) => sum + Number(row.quantity), 0) / visitorEligible.reduce((sum, row) => sum + Number(row.visitors), 0);
  assert.ok(Math.abs(body.totals.perVisitor - expectedPerVisitor) < 1e-12);
  assert.equal(body.coverage.perVisitorEligible, visitorEligible.length);

  assert.equal(body.context.periodFrom, '2026-11-01');
  assert.equal(body.context.basis, 'corrected');
  assert.equal(typeof body.context.revision, 'number');
});

test('a cursor is bound to the filters it was issued for', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const regional = await login(port, 'regional-n');
  const page = await request(port, 'GET', '/network?periodFrom=2026-11-01&periodTo=2026-12-01&resource=electricity&region=north&limit=2', { cookie: regional.cookie });
  assert.equal(page.status, 200);
  const cursor = page.payload.data.nextCursor;
  assert.ok(cursor, 'a filtered list must issue a continuation cursor');
  const reused = await request(port, 'GET', `/network?periodFrom=2026-11-01&periodTo=2026-12-01&resource=water&region=north&limit=2&cursor=${encodeURIComponent(cursor)}`, { cookie: regional.cookie });
  assert.ok(
    [400, 409].includes(reused.status),
    `a cursor issued for another filter set must be rejected instead of silently applied, got ${reused.status} with ${JSON.stringify(reused.payload?.data?.items?.map((row) => row.facilityId))}`,
  );
});

test('issued report artifacts are pinned, reauthorized and byte-stable after a later correction', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const poster = await login(port, 'poster-n');
  const regional = await login(port, 'regional-n');
  const issued = await mutate(port, regional, '/reports', { context: {}, kind: 'settlements', format: 'csv' }, 0, 'pinned-report-ind');
  assert.equal(issued.status, 200, JSON.stringify(issued.payload));
  const reportId = issued.payload.data.result.reportId;
  const first = await request(port, 'GET', `/reports/${reportId}?download=1`, { cookie: regional.cookie, raw: true });
  assert.equal(first.status, 200);
  assert.equal(sha256(first.bytes), issued.payload.data.result.sha256);
  assert.equal(first.bytes.length, issued.payload.data.result.bytes);

  const posted = await mutate(port, poster, '/adjustments/p1-rev-01/post', F1_POST, 2, 'pinned-report-post-ind');
  assert.equal(posted.status, 200, JSON.stringify(posted.payload));

  const again = await request(port, 'GET', `/reports/${reportId}?download=1`, { cookie: regional.cookie, raw: true });
  assert.equal(again.status, 200);
  assert.equal(sha256(again.bytes), sha256(first.bytes), 'the issued artifact must not change when the ledger moves on');

  const fresh = await mutate(port, regional, '/reports', { context: {}, kind: 'settlements', format: 'csv' }, 0, 'pinned-report-fresh-ind');
  assert.notEqual(fresh.payload.data.result.sha256, issued.payload.data.result.sha256, 'a new report must pick up the new entry');
  const freshBytes = await request(port, 'GET', `/reports/${fresh.payload.data.result.reportId}?download=1`, { cookie: regional.cookie, raw: true });
  const freshRows = parseCsvBuffer(freshBytes.bytes);
  assert.ok(freshRows.some((row) => row.entryId === 'en-p1-debit'));

  const foreign = await request(port, 'GET', `/reports/${reportId}?download=1`, { cookie: poster.cookie, raw: true });
  assert.equal(foreign.status, 403, 'manifest grants are re-checked for every download');
  const foreignMeta = await request(port, 'GET', `/reports/${reportId}`, { cookie: poster.cookie });
  assert.equal(foreignMeta.status, 403);
});

test('the documented path-style download endpoint returns the artifact, not the manifest', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const regional = await login(port, 'regional-n');
  const issued = await mutate(port, regional, '/reports', { context: {}, kind: 'settlements', format: 'csv' }, 0, 'path-download-ind');
  const reportId = issued.payload.data.result.reportId;
  const res = await request(port, 'GET', `/reports/${reportId}/download`, { cookie: regional.cookie, raw: true });
  assert.equal(res.status, 200);
  assert.match(
    String(res.headers.get('content-type')),
    /text\/csv/,
    `GET /reports/:id/download must serve the CSV body described by the API contract, got ${res.headers.get('content-type')} starting with ${JSON.stringify(res.bytes.subarray(0, 60).toString('utf8'))}`,
  );
  assert.match(String(res.headers.get('content-disposition')), /attachment/);
});

test('CSV and XLSX surfaces preserve exact signed kopecks and never invent zeros', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const poster = await login(port, 'poster-n');
  const regional = await login(port, 'regional-n');
  assert.equal((await mutate(port, poster, '/adjustments/p1-rev-01/post', F1_POST, 2, 'export-signed-post-ind')).status, 200);

  const csvReport = await mutate(port, regional, '/reports', { context: {}, kind: 'settlements', format: 'csv' }, 0, 'export-signed-csv-ind');
  const csvBytes = await request(port, 'GET', `/reports/${csvReport.payload.data.result.reportId}?download=1`, { cookie: regional.cookie, raw: true });
  const rows = parseCsvBuffer(csvBytes.bytes);
  const debit = rows.find((row) => row.entryId === 'en-p1-debit');
  assert.ok(debit, 'the CSV must carry the posted reversal');
  assert.match(
    debit.amountK,
    /^-?\d+$/,
    `a numeric CSV column must be plain base-10 digits with an optional leading minus, got ${JSON.stringify(debit.amountK)}`,
  );
  assert.equal(Number(debit.amountK), -1050);
  const total = rows.reduce((sum, row) => sum + Number(row.amountK), 0);
  assert.equal(total, 2550 + 850 + 2550 + 850 + 2550 + 850 - 1050 - 350 - 1050, 'row-level CSV sum equals the fixture ledger');

  const xlsxReport = await mutate(port, regional, '/reports', { context: {}, kind: 'settlements', format: 'xlsx' }, 0, 'export-signed-xlsx-ind');
  const xlsxBytes = await request(port, 'GET', `/reports/${xlsxReport.payload.data.result.reportId}?download=1`, { cookie: regional.cookie, raw: true });
  assert.equal(xlsxBytes.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(xlsxBytes.bytes.subarray(0, 2).toString('latin1'), 'PK');
  const { grid } = readXlsxGrid(xlsxBytes.bytes);
  const { records } = sheetRows(grid);
  const xlsxDebit = records.find((row) => row.entryId === 'en-p1-debit');
  assert.ok(xlsxDebit, 'the workbook must carry the same row identity');
  assert.equal(xlsxDebit.amountK, -1050, 'XLSX money must be a numeric cell with the exact signed value');
  const numericCell = grid[records.indexOf(xlsxDebit) + 1].cells.E;
  assert.equal(numericCell.kind, 'number');
  assert.equal(grid.length, rows.length + 1, 'the data worksheet must contain exactly the CSV records and header');
  const { files } = readXlsxGrid(xlsxBytes.bytes);
  const evidence = files.get('xl/worksheets/sheet2.xml').toString('utf8');
  assert.match(evidence, /fixtureId=/);
  assert.match(evidence, /amountK integer kopecks/);

  const networkReport = await mutate(port, regional, '/reports', { context: { region: 'north', resource: 'electricity' }, kind: 'network', format: 'csv' }, 0, 'export-null-net-ind');
  const networkBytes = await request(port, 'GET', `/reports/${networkReport.payload.data.result.reportId}?download=1`, { cookie: regional.cookie, raw: true });
  const networkRows = parseCsvBuffer(networkBytes.bytes);
  const missing = networkRows.find((row) => row.facilityId === 'COH-D');
  assert.equal(missing.quantity, '', 'unknown usage must be an empty cell, not zero');
  assert.equal(missing.payableK, '');
  const zero = networkRows.find((row) => row.facilityId === 'N-05');
  assert.equal(zero.quantity, '0', 'a real zero stays zero');
});

test('38,000 synthetic facilities answer a scoped list plus totals inside two seconds', async (t) => {
  const started = Date.now();
  const { port, mode } = await startApp(t, { seedScale: 38000 });
  const seedMs = Date.now() - started;
  t.diagnostic(`startup mode: ${mode}; seed ${seedMs} ms`);
  const regional = await login(port, 'regional-n');
  const begin = Date.now();
  const res = await request(port, 'GET', '/network?periodFrom=2026-11-01&periodTo=2026-12-01&resource=electricity&region=north&limit=200', { cookie: regional.cookie });
  const elapsed = Date.now() - begin;
  t.diagnostic(`scoped list + totals: ${elapsed} ms over ${res.payload?.data?.total} facilities`);
  assert.equal(res.status, 200);
  assert.ok(res.payload.data.total > 30000, 'the synthetic cohort must be present');
  assert.ok(elapsed <= 2000, `scoped list plus totals took ${elapsed} ms, target is <= 2000 ms`);
  assert.equal(typeof res.payload.data.totals.payableK, 'number');
  assert.equal(typeof res.payload.data.coverage.valid, 'number');
});
