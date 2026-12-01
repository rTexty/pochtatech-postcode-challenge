import test from 'node:test';
import assert from 'node:assert/strict';
import { login, mutate, request, startApp } from './harness.mjs';

const F1_POST = { approvalId: 'ap-p1-rev-01', settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' };

test('eight simultaneous submissions of one operationId produce one receipt and one effect', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const poster = await login(port, 'poster-n');
  const results = await Promise.all(
    Array.from({ length: 8 }, () => mutate(port, poster, '/adjustments/p1-rev-01/post', F1_POST, 2, 'multi-submit-ind')),
  );
  assert.ok(results.every((res) => res.status === 200), JSON.stringify(results.map((res) => res.status)));
  const receipts = new Set(results.map((res) => JSON.stringify(res.payload.data)));
  assert.equal(receipts.size, 1, 'every accepted submission returns the same receipt');
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE id='en-p1-debit'").get().n, 1);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='settlement.reversed' AND entity_id='p1-rev-01'").get().n, 1);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE operation_id='multi-submit-ind'").get().n, 1);
});

test('distinct operation ids racing the same approved command commit once', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const poster = await login(port, 'poster-n');
  const poster2 = await login(port, 'poster2-n');
  const results = await Promise.all([
    mutate(port, poster, '/adjustments/p1-rev-01/post', F1_POST, 2, 'distinct-op-ind-a'),
    mutate(port, poster2, '/adjustments/p1-rev-01/post', F1_POST, 2, 'distinct-op-ind-b'),
    mutate(port, poster, '/adjustments/p1-rev-01/post', F1_POST, 2, 'distinct-op-ind-c'),
  ]);
  const ok = results.filter((res) => res.status === 200);
  const conflicts = results.filter((res) => res.status === 409);
  assert.equal(ok.length, 1, JSON.stringify(results.map((res) => ({ s: res.status, c: res.payload?.error?.code }))));
  assert.equal(conflicts.length, 2);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE id='en-p1-debit'").get().n, 1);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='settlement.reversed' AND entity_id='p1-rev-01'").get().n, 1);
});

test('two simultaneous bookings for one crew slot leave one planned visit', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const ops = await login(port, 'ops-n');
  const base = {
    facilityId: 'N-03',
    typeVersionId: 'cv-work-cleaning-1',
    equipmentId: null,
    caseId: null,
    teamId: 'team-race-ind',
    assigneeId: 'u-employee-n',
    scheduledAt: '2026-12-09T09:00:00.000Z',
    dueAt: '2026-12-09T12:00:00.000Z',
    minutes: 60,
    skill: 'cleaning',
    mandatoryReason: null,
    customValues: {},
  };
  const [a, b] = await Promise.all([
    mutate(port, ops, '/work', base, 0, 'booking-race-ind-a'),
    mutate(port, ops, '/work', base, 0, 'booking-race-ind-b'),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.payload?.error, b.payload?.error]));
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM work WHERE team_id='team-race-ind'").get().n, 1);
});

test('a manual reading and an import competing for one instant leave a single live observation', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const employee = await login(port, 'employee-n');
  const ops = await login(port, 'ops-n');
  const instant = '2026-12-03T09:00:00.000Z';
  const csv = `meter_id,register,observed_at,value,unit\nm-n03-water,main,${instant},1200,m3`;
  const batch = await mutate(port, ops, '/imports', { fileName: 'race.csv', csvText: csv }, 0, 'import-race-ind');
  assert.equal(batch.status, 200, JSON.stringify(batch.payload));
  const { batchId, digest } = batch.payload.data.result;

  const [manual, commit] = await Promise.all([
    mutate(port, employee, '/meters/m-n03-water/readings', {
      register: 'main', observedAt: instant, value: '1300', unit: 'm3', source: 'manual', evidenceIds: [], supersedesId: null,
    }, 1, 'manual-race-ind'),
    mutate(port, ops, `/imports/${batchId}/commit`, { digest }, 1, 'import-race-commit-ind'),
  ]);
  assert.ok([200, 409, 422].includes(manual.status), `manual writer returned ${manual.status}`);
  assert.ok([200, 409, 422].includes(commit.status), `import commit returned ${commit.status}`);
  assert.notEqual(manual.status, 500);
  assert.notEqual(commit.status, 500);

  const live = app.db.prepare("SELECT value,status FROM readings WHERE meter_id='m-n03-water' AND observed_at=? AND status='accepted'").all(instant);
  assert.equal(live.length, 1, `exactly one accepted observation may exist at an instant, found ${JSON.stringify(live)}`);
  const held = app.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE meter_id='m-n03-water' AND observed_at=? AND status='held'").get(instant).n;
  assert.equal(held, 0);
  const readings = await request(port, 'GET', '/meters/m-n03-water/readings?limit=200', { cookie: employee.cookie });
  const sameInstant = readings.payload.data.items.filter((row) => row.observedAt === instant);
  assert.equal(sameInstant.length, 1, 'the read model shows the same single observation');
});

test('concurrent commits of one import batch commit once', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const ops = await login(port, 'ops-n');
  const csv = 'meter_id,register,observed_at,value,unit\nm-n03-gas,main,2026-12-02T00:00:00.000Z,5,m3';
  const batch = await mutate(port, ops, '/imports', { fileName: 'twice.csv', csvText: csv }, 0, 'import-twice-ind');
  const { batchId, digest } = batch.payload.data.result;
  const results = await Promise.all([
    mutate(port, ops, `/imports/${batchId}/commit`, { digest }, 1, 'import-twice-a'),
    mutate(port, ops, `/imports/${batchId}/commit`, { digest }, 1, 'import-twice-b'),
  ]);
  assert.equal(results.filter((res) => res.status === 200).length, 1, JSON.stringify(results.map((res) => ({ s: res.status, c: res.payload?.error?.code }))));
  assert.equal(results.filter((res) => res.status === 409 || res.status === 422).length, 1);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE meter_id='m-n03-gas' AND value='5'").get().n, 1);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM import_batches WHERE id=?").get(batchId).n, 1);
});

test('double approval race writes one approval row and one state change', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const maker = await login(port, 'maker-n');
  const checker = await login(port, 'checker-n');
  const created = await mutate(port, maker, '/adjustments', {
    invoiceLineId: 'il-P1-energy', payer: 'post', amountK: -1050, evidenceIds: ['ev-p1-debit'], reason: 'approval race', reversesEntryId: 'en-p1-credit',
  }, 0, 'approval-race-adj');
  const adjustmentId = created.payload.data.result.adjustmentId;
  const results = await Promise.all([
    mutate(port, checker, `/adjustments/${adjustmentId}/approve`, { evidenceIds: [], reason: 'a' }, 1, 'approval-race-a'),
    mutate(port, checker, `/adjustments/${adjustmentId}/approve`, { evidenceIds: [], reason: 'b' }, 1, 'approval-race-b'),
  ]);
  assert.equal(results.filter((res) => res.status === 200).length, 1, JSON.stringify(results.map((res) => ({ s: res.status, c: res.payload?.error?.code }))));
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM approvals WHERE adjustment_id=?').get(adjustmentId).n, 1);
  assert.equal(app.db.prepare('SELECT version FROM adjustments WHERE id=?').get(adjustmentId).version, 2);
});

test('concurrent completion of one work item advances state once', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const employee = await login(port, 'employee-n');
  const employee2 = await login(port, 'employee-n');
  const results = await Promise.all([
    mutate(port, employee, '/work/work-cleaning-1/action', { action: 'complete', reason: 'done a', evidenceIds: ['ev-completion-photo'] }, 1, 'work-race-a'),
    mutate(port, employee2, '/work/work-cleaning-1/action', { action: 'complete', reason: 'done b', evidenceIds: ['ev-completion-photo'] }, 1, 'work-race-b'),
  ]);
  assert.equal(results.filter((res) => res.status === 200).length, 1, JSON.stringify(results.map((res) => ({ s: res.status, c: res.payload?.error?.code }))));
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM work_events WHERE work_id='work-cleaning-1' AND action='complete'").get().n, 1);
  assert.equal(app.db.prepare("SELECT state FROM work WHERE id='work-cleaning-1'").get().state, 'completed');
});

test('an unassigned employee cannot complete another person\'s visit', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const employee = await login(port, 'employee-n');
  const res = await mutate(port, employee, '/work/work-maintenance-1/action', { action: 'complete', reason: 'not mine', evidenceIds: ['ev-completion-photo'] }, 1, 'work-not-mine-ind');
  assert.equal(res.status, 403);
  assert.match(String(res.payload.error.message), /assignee/i);
});
