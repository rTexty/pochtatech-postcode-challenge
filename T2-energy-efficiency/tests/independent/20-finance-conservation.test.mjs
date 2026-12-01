import test from 'node:test';
import assert from 'node:assert/strict';
import { auditEvents, login, mutate, parseCsvBuffer, request, startApp, withDirectDb } from './harness.mjs';

const F1_POST = { approvalId: 'ap-p1-rev-01', settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' };

function entrySums(entries) {
  return entries.reduce((acc, entry) => {
    acc[entry.payer] = (acc[entry.payer] ?? 0) + entry.amountK;
    return acc;
  }, {});
}

test('F1 posting slice conserves payer money exactly across receipt, invoice and audit', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const poster = await login(port, 'poster-n');
  const res = await mutate(port, poster, '/adjustments/p1-rev-01/post', F1_POST, 2, 'f1-exact-ind');
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  assert.deepEqual(res.payload.data, {
    operationId: 'f1-exact-ind',
    entityId: 'p1-rev-01',
    version: 3,
    result: { entryId: 'en-p1-debit', payer: 'post', amountK: -1050, settledK: 1500, costK: 400, netK: 1100 },
    eventIds: ['evt-p1-debit'],
  });

  const invoice = await request(port, 'GET', '/invoices/inv-P1-202611', { cookie: poster.cookie });
  assert.equal(invoice.status, 200);
  const entries = invoice.payload.data.entries;
  const sums = entrySums(entries);
  assert.equal(sums.post, 1500, 'postal settled must equal 2550 credit minus the 1050 partial reversal');
  assert.equal(sums.landlord, 850);
  assert.equal(invoice.payload.data.allocations.replayed.post, 43200);
  assert.equal(invoice.payload.data.allocations.replayed.landlord, 14400);
  assert.equal(invoice.payload.data.billedK, 61000);
  assert.equal(invoice.payload.data.replayedK, 57600);
  assert.equal(sums.post + sums.landlord, 2350, 'combined settled must be 23.50 rubles in kopecks');

  const reversal = entries.find((entry) => entry.id === 'en-p1-debit');
  assert.equal(reversal.amountK, -1050);
  assert.equal(reversal.reversesEntryId, 'en-p1-credit');
  assert.equal(reversal.evidenceId, 'ev-p1-debit');
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE id='en-p1-debit'").get().n, 1);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='settlement.reversed' AND entity_id='p1-rev-01'").get().n, 1);

  const security = await login(port, 'security-n');
  const audit = await auditEvents(port, security);
  const posted = audit.payload.data.items.filter((event) => event.type === 'settlement.reversed' && event.entityId === 'p1-rev-01');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].actorId, 'u-poster-n');
  assert.deepEqual(posted[0].payload, { redacted: true });
  assert.deepEqual(posted[0].scope, {});
});

test('retry by a distinct authorized actor is receipt-only; changed payload and stale state never write', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const poster = await login(port, 'poster-n');
  const poster2 = await login(port, 'poster2-n');
  const first = await mutate(port, poster, '/adjustments/p1-rev-01/post', F1_POST, 2, 'f1-retry-ind');
  assert.equal(first.status, 200);

  const replay = await mutate(port, poster2, '/adjustments/p1-rev-01/post', F1_POST, 2, 'f1-retry-ind');
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.payload.data, first.payload.data);
  const advancedReplay = await mutate(port, poster2, '/adjustments/p1-rev-01/post', F1_POST, 3, 'f1-retry-ind');
  assert.equal(advancedReplay.status, 200, 'optimistic version is excluded from the idempotency fingerprint');
  assert.deepEqual(advancedReplay.payload.data, first.payload.data);

  const changedPayload = await mutate(port, poster, '/adjustments/p1-rev-01/post', { ...F1_POST, documentLineKey: '2' }, 2, 'f1-retry-ind');
  assert.equal(changedPayload.status, 409);
  assert.equal(changedPayload.payload.error.code, 'idempotency_conflict');

  const freshId = await mutate(port, poster, '/adjustments/p1-rev-01/post', F1_POST, 3, 'f1-fresh-ind');
  assert.equal(freshId.status, 409);
  assert.notEqual(freshId.payload.error.code, 'idempotency_conflict');

  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE id='en-p1-debit'").get().n, 1);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='settlement.reversed' AND json_extract(scope_json,'$.accountId')='P1'").get().n, 1);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE operation_id='f1-retry-ind'").get().n, 1);
});

test('two approved reversals racing on one external document line commit exactly one ledger entry', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const maker = await login(port, 'maker-n');
  const checker = await login(port, 'checker-n');
  const poster = await login(port, 'poster-n');
  const body = {
    invoiceLineId: 'il-P1-energy',
    payer: 'post',
    amountK: -1050,
    evidenceIds: ['ev-p1-debit'],
    reason: 'cap race',
    reversesEntryId: 'en-p1-credit',
  };
  const a = await mutate(port, maker, '/adjustments', body, 0, 'cap-race-a');
  const b = await mutate(port, maker, '/adjustments', body, 0, 'cap-race-b');
  assert.equal(a.status, 200, JSON.stringify(a.payload));
  assert.equal(b.status, 200, JSON.stringify(b.payload));
  const approveA = await mutate(port, checker, `/adjustments/${a.payload.data.result.adjustmentId}/approve`, { evidenceIds: [], reason: 'check' }, 1, 'cap-race-a-ap');
  const approveB = await mutate(port, checker, `/adjustments/${b.payload.data.result.adjustmentId}/approve`, { evidenceIds: [], reason: 'check' }, 1, 'cap-race-b-ap');
  assert.equal(approveA.status, 200);
  assert.equal(approveB.status, 200);

  const [ra, rb] = await Promise.all([
    mutate(port, poster, `/adjustments/${a.payload.data.result.adjustmentId}/post`, { approvalId: approveA.payload.data.result.approvalId, settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' }, 2, 'cap-race-post-a'),
    mutate(port, poster, `/adjustments/${b.payload.data.result.adjustmentId}/post`, { approvalId: approveB.payload.data.result.approvalId, settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' }, 2, 'cap-race-post-b'),
  ]);
  const statuses = [ra.status, rb.status].sort();
  assert.deepEqual(statuses, [200, 409], `exactly one reversal may be committed, observed ${JSON.stringify([ra.payload?.error, rb.payload?.error])}`);

  const reversals = app.db.prepare("SELECT id,amount_k FROM entries WHERE reverses_entry_id='en-p1-credit'").all();
  assert.equal(reversals.length, 1, 'the rejected command leaves no ledger entry');
  assert.equal(reversals[0].amount_k, -1050);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='settlement.reversed' AND json_extract(scope_json,'$.accountId')='P1'").get().n, 1);
});

test('dispute freezes posting and resume restores an approvable state', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const maker = await login(port, 'maker-n');
  const checker = await login(port, 'checker-n');
  const poster = await login(port, 'poster-n');
  const created = await mutate(port, maker, '/adjustments', {
    invoiceLineId: 'il-P1-energy', payer: 'post', amountK: -1050, evidenceIds: ['ev-p1-debit'], reason: 'dispute probe', reversesEntryId: 'en-p1-credit',
  }, 0, 'disp-adj-ind');
  const adjustmentId = created.payload.data.result.adjustmentId;
  const approved = await mutate(port, checker, `/adjustments/${adjustmentId}/approve`, { evidenceIds: [], reason: 'ok' }, 1, 'disp-ap-ind');
  assert.equal(approved.status, 200);
  const approvalId = approved.payload.data.result.approvalId;

  const dispute = await mutate(port, checker, `/adjustments/${adjustmentId}/action`, { action: 'dispute', reason: 'нужна повторная проверка' }, 2, 'disp-open-ind');
  assert.equal(dispute.status, 200);
  const postWhileDisputed = await mutate(port, poster, `/adjustments/${adjustmentId}/post`, { approvalId, settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' }, 3, 'disp-post-ind');
  assert.equal(postWhileDisputed.status, 409);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM entries WHERE adjustment_id=?').get(adjustmentId).n, 0);

  const resume = await mutate(port, checker, `/adjustments/${adjustmentId}/action`, { action: 'resume', reason: 'ок' }, 3, 'disp-close-ind');
  assert.equal(resume.status, 200);
  const reapprove = await mutate(port, checker, `/adjustments/${adjustmentId}/approve`, { evidenceIds: [], reason: 're-checked' }, 4, 'disp-reap-ind');
  assert.equal(
    reapprove.status,
    200,
    `after resume the adjustment must be approvable again; got ${reapprove.status} ${JSON.stringify(reapprove.payload?.error)}`,
  );
});

test('live maker authority is revalidated at posting time', async (t) => {
  const { port, mode, dbFile, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const maker = await login(port, 'maker-n');
  const checker = await login(port, 'checker-n');
  const poster = await login(port, 'poster-n');
  const created = await mutate(port, maker, '/adjustments', {
    invoiceLineId: 'il-P1-energy', payer: 'post', amountK: -1050, evidenceIds: ['ev-p1-debit'], reason: 'stale authority probe', reversesEntryId: 'en-p1-credit',
  }, 0, 'stale-adj-ind');
  const adjustmentId = created.payload.data.result.adjustmentId;
  const approved = await mutate(port, checker, `/adjustments/${adjustmentId}/approve`, { evidenceIds: [], reason: 'ok' }, 1, 'stale-ap-ind');
  assert.equal(approved.status, 200);
  await withDirectDb(dbFile, (db) => {
    db.prepare("UPDATE grants SET revoked_at='2026-12-02T00:00:00.000Z' WHERE user_id='u-maker-n' AND capability='finance.propose'").run();
  });
  const denied = await mutate(port, poster, `/adjustments/${adjustmentId}/post`, {
    approvalId: approved.payload.data.result.approvalId, settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1',
  }, 2, 'stale-post-ind');
  assert.equal(denied.status, 409, JSON.stringify(denied.payload));
  assert.match(String(denied.payload.error.details?.reason || denied.payload.error.message), /stale/i);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM entries WHERE adjustment_id=?').get(adjustmentId).n, 0);
});

test('revoking an export grant blocks both a fresh export and an already issued download', async (t) => {
  const { port, mode, dbFile } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const regional = await login(port, 'regional-n');
  const created = await mutate(port, regional, '/reports', { context: {}, kind: 'network', format: 'csv' }, 0, 'revoke-export-ind');
  assert.equal(created.status, 200, JSON.stringify(created.payload));
  const reportId = created.payload.data.result.reportId;
  const before = await request(port, 'GET', `/reports/${reportId}?download=1`, { cookie: regional.cookie, raw: true });
  assert.equal(before.status, 200);
  assert.match(String(before.headers.get('content-type')), /text\/csv/);

  await withDirectDb(dbFile, (db) => {
    db.prepare("UPDATE grants SET revoked_at='2026-12-02T00:00:00.000Z' WHERE user_id='u-regional-n' AND capability='export'").run();
  });
  const after = await request(port, 'GET', `/reports/${reportId}?download=1`, { cookie: regional.cookie, raw: true });
  assert.equal(after.status, 403, 'a stored artifact is reauthorized on every download');
  const fresh = await mutate(port, regional, '/reports', { context: {}, kind: 'network', format: 'csv' }, 0, 'revoke-export-fresh-ind');
  assert.equal(fresh.status, 403, 'scope shrinkage blocks artifact creation');
  const metadata = await request(port, 'GET', `/reports/${reportId}`, { cookie: regional.cookie });
  assert.equal(metadata.status, 403, 'scope shrinkage blocks the stored manifest too');
});

test('settlement export and API agree on every signed kopeck', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const poster = await login(port, 'poster-n');
  const regional = await login(port, 'regional-n');
  const posted = await mutate(port, poster, '/adjustments/p1-rev-01/post', F1_POST, 2, 'csv-conserve-post-ind');
  assert.equal(posted.status, 200);

  const invoice = await request(port, 'GET', '/invoices/inv-P1-202611', { cookie: poster.cookie });
  const apiEntries = invoice.payload.data.entries;
  const report = await mutate(port, regional, '/reports', { context: { accountId: 'P1' }, kind: 'settlements', format: 'csv' }, 0, 'csv-conserve-ind');
  assert.equal(report.status, 200, JSON.stringify(report.payload));
  const download = await request(port, 'GET', `/reports/${report.payload.data.result.reportId}?download=1`, { cookie: regional.cookie, raw: true });
  assert.equal(download.status, 200);
  const rows = parseCsvBuffer(download.bytes);

  assert.equal(rows.length, apiEntries.length, 'one export row per ledger entry');
  const byId = new Map(rows.map((row) => [row.entryId, row]));
  for (const entry of apiEntries) {
    const row = byId.get(entry.id);
    assert.ok(row, `export must carry ${entry.id}`);
    assert.equal(row.payer, entry.payer);
    assert.equal(row.accountId, entry.accountId);
    assert.equal(row.invoiceLineId, entry.invoiceLineId);
    assert.equal(
      row.amountK,
      String(entry.amountK),
      `money cell for ${entry.id} must be a plain base-10 integer with a leading minus when negative, got ${JSON.stringify(row.amountK)}`,
    );
    assert.equal(row.reversesEntryId, entry.reversesEntryId ?? '');
  }
  const csvTotal = rows.reduce((sum, row) => sum + Number(row.amountK), 0);
  const apiTotal = apiEntries.reduce((sum, entry) => sum + entry.amountK, 0);
  assert.equal(csvTotal, apiTotal, 'exported sums must equal the API ledger sum');
});
