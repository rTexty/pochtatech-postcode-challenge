import test from 'node:test';
import assert from 'node:assert/strict';
import { login, mutate, request, startApp } from './harness.mjs';

const reading = {
  register: 'main',
  observedAt: '2026-12-01T09:00:00.000Z',
  value: '1100',
  unit: 'm3',
  source: 'manual',
  evidenceIds: [],
  supersedesId: null,
};

test('preview is side-effect free and reports prior value, delta and projected cost', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const employee = await login(port, 'employee-n');
  const before = app.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE meter_id='m-n03-water'").get().n;
  const preview = await request(port, 'POST', '/meters/m-n03-water/preview', {
    cookie: employee.cookie,
    csrf: employee.csrf,
    body: { operationId: 'preview-ind', expectedVersion: 1, ...reading },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.payload));
  assert.equal(preview.payload.data.valid, true);
  assert.equal(preview.payload.data.priorValue, '1000');
  assert.equal(preview.payload.data.delta, '100');
  assert.equal(preview.payload.data.unit, 'm3');
  const after = app.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE meter_id='m-n03-water'").get().n;
  assert.equal(after, before, 'preview must not persist business records');
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='reading.accepted'").get().n, 0, 'preview must not emit domain events');
});

test('wrong unit is held by preview and rejected by commit', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const employee = await login(port, 'employee-n');
  const preview = await request(port, 'POST', '/meters/m-n03-water/preview', {
    cookie: employee.cookie,
    csrf: employee.csrf,
    body: { operationId: 'unit-preview-ind', expectedVersion: 1, ...reading, unit: 'kWh' },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.payload.data.valid, false);
  assert.equal(preview.payload.data.holdCode, 'unit_mismatch');
  const commit = await mutate(port, employee, '/meters/m-n03-water/readings', { ...reading, unit: 'kWh' }, 1, 'unit-commit-ind');
  assert.equal(commit.status, 422);
  assert.equal(commit.payload.error.details.field, 'unit');
});

test('a negative delta without rollover evidence is held, not accepted', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const employee = await login(port, 'employee-n');
  const accepted = await mutate(port, employee, '/meters/m-n03-water/readings', reading, 1, 'negative-first-ind');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.payload.data.result.status, 'accepted');
  const dropped = await mutate(port, employee, '/meters/m-n03-water/readings', {
    ...reading, observedAt: '2026-12-02T09:00:00.000Z', value: '900',
  }, 1, 'negative-second-ind');
  assert.equal(dropped.status, 200);
  assert.equal(dropped.payload.data.result.status, 'held');
  assert.equal(dropped.payload.data.result.holdCode, 'negative_delta_requires_rollover_evidence');
  const row = app.db.prepare("SELECT status,hold_code FROM readings WHERE meter_id='m-n03-water' AND value='900'").get();
  assert.equal(row.status, 'held');
  const list = await request(port, 'GET', '/meters/m-n03-water/readings', { cookie: employee.cookie });
  assert.equal(list.payload.data.items.filter((item) => item.status === 'held').length, 1);
});

test('an identical reading replays without a second row; a conflicting one is a conflict', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const employee = await login(port, 'employee-n');
  const first = await mutate(port, employee, '/meters/m-n03-water/readings', reading, 1, 'dup-first-ind');
  assert.equal(first.status, 200);
  assert.equal(first.payload.data.result.duplicate, false);
  const second = await mutate(port, employee, '/meters/m-n03-water/readings', reading, 1, 'dup-second-ind');
  assert.equal(second.status, 200);
  assert.equal(second.payload.data.result.duplicate, true);
  assert.equal(second.payload.data.result.readingId, first.payload.data.result.readingId);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE meter_id='m-n03-water' AND observed_at=?").get(reading.observedAt).n, 1);

  const conflict = await mutate(port, employee, '/meters/m-n03-water/readings', { ...reading, value: '1500' }, 1, 'dup-conflict-ind');
  assert.equal(conflict.status, 409);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE meter_id='m-n03-water' AND observed_at=?").get(reading.observedAt).n, 1);
});

test('import preview validates every row, commit is digest-bound and all-or-nothing', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const ops = await login(port, 'ops-n');
  const goodCsv = [
    'meter_id,register,observed_at,value,unit',
    'm-n03-gas,main,2026-12-01T00:00:00.000Z,10,m3',
    'm-n03-water,main,2026-12-01T12:00:00.000Z,1100,m3',
  ].join('\n');
  const batch = await mutate(port, ops, '/imports', { fileName: 'good.csv', csvText: goodCsv }, 0, 'import-good-ind');
  assert.equal(batch.status, 200, JSON.stringify(batch.payload));
  const { batchId, digest, rows } = batch.payload.data.result;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.state === 'valid'));

  const wrongDigest = await mutate(port, ops, `/imports/${batchId}/commit`, { digest: 'not-the-digest' }, 1, 'import-wrong-digest-ind');
  assert.equal(wrongDigest.status, 409);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE meter_id='m-n03-gas' AND value='10'").get().n, 0);

  const committed = await mutate(port, ops, `/imports/${batchId}/commit`, { digest }, 1, 'import-good-commit-ind');
  assert.equal(committed.status, 200, JSON.stringify(committed.payload));
  assert.equal(committed.payload.data.result.counts.committed, 2);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE meter_id='m-n03-gas' AND value='10'").get().n, 1);

  const mixed = [
    'meter_id,register,observed_at,value,unit',
    'm-n03-gas,main,2026-12-02T00:00:00.000Z,11,m3',
    'm-n03-gas,day,2026-12-02T01:00:00.000Z,12,m3',
    'm-n03-gas,main,2026-12-02T02:00:00.000Z,13,kWh',
  ].join('\n');
  const mixedBatch = await mutate(port, ops, '/imports', { fileName: 'mixed.csv', csvText: mixed }, 0, 'import-mixed-ind');
  assert.equal(mixedBatch.status, 200);
  assert.equal(mixedBatch.payload.data.result.rows.filter((row) => row.state === 'invalid').length, 2, 'register and unit mismatches are both reported');
  const blocked = await mutate(port, ops, `/imports/${mixedBatch.payload.data.result.batchId}/commit`, { digest: mixedBatch.payload.data.result.digest }, 1, 'import-mixed-commit-ind');
  assert.equal(blocked.status, 422);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE meter_id='m-n03-gas' AND value='11'").get().n, 0, 'one invalid row blocks the whole batch');
});

test('a committed batch cannot be recommitted by a fresh operation', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const ops = await login(port, 'ops-n');
  const csv = 'meter_id,register,observed_at,value,unit\nm-n03-heat,main,2026-12-02T00:00:00.000Z,2,Gcal';
  const batch = await mutate(port, ops, '/imports', { fileName: 'once.csv', csvText: csv }, 0, 'import-once-ind');
  const { batchId, digest } = batch.payload.data.result;
  assert.equal((await mutate(port, ops, `/imports/${batchId}/commit`, { digest }, 1, 'import-once-a')).status, 200);
  const again = await mutate(port, ops, `/imports/${batchId}/commit`, { digest }, 2, 'import-once-b');
  assert.equal(again.status, 409);
});

test('an identical import row is not reported as a new committed observation', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const ops = await login(port, 'ops-n');
  // m-n03-gas already has an accepted '0' reading at this instant in the seed.
  const csv = 'meter_id,register,observed_at,value,unit\nm-n03-gas,main,2026-11-01T00:00:00.000Z,0,m3';
  const batch = await mutate(port, ops, '/imports', { fileName: 'identical.csv', csvText: csv }, 0, 'import-identical-ind');
  assert.equal(batch.status, 200, JSON.stringify(batch.payload));
  const { batchId, digest, rows } = batch.payload.data.result;
  assert.equal(rows[0].state, 'valid');
  const commit = await mutate(port, ops, `/imports/${batchId}/commit`, { digest }, 1, 'import-identical-commit-ind');
  assert.equal(commit.status, 200, JSON.stringify(commit.payload));
  const counts = commit.payload.data.result.counts;
  assert.equal(
    counts.committed,
    0,
    `an identical row writes nothing, so the receipt must not claim a committed observation; got ${JSON.stringify(counts)}`,
  );
  assert.equal(counts.duplicates, 1);
});

test('CSV limits are enforced with a retryable client error', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const ops = await login(port, 'ops-n');
  const header = 'meter_id,register,observed_at,value,unit\n';
  const big = header + Array.from({ length: 5001 }, (_, i) => `m-n03-gas,main,2026-12-0${(i % 9) + 1}T0${i % 10}:00:00.000Z,${i},m3`).join('\n');
  const res = await mutate(port, ops, '/imports', { fileName: 'huge.csv', csvText: big }, 0, 'import-huge-ind');
  assert.equal(res.status, 413);
  assert.equal(res.payload.error.code, 'payload_too_large');
});
