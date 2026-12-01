import assert from 'node:assert/strict';
import test from 'node:test';
import { dataOf, login, mutate, startTestApp } from './helpers.js';

const demoAt = '2026-12-01T09:00:00.000Z';

function observation(value, unit = 'm3', register = 'main', observedAt = demoAt) {
  return { value, unit, register, observedAt, source: 'manual', evidenceIds: [] };
}

async function preview(port, actor, meter, reading) {
  return dataOf(await mutate(port, actor, `/meters/${meter}/preview`, reading, 1));
}

async function save(port, actor, meter, reading) {
  return dataOf(await mutate(port, actor, `/meters/${meter}/readings`, reading, 1)).result;
}

test('S3/C3 employee previews and saves four scoped synthetic estimates without posting charges', async (t) => {
  const { port, app } = await startTestApp(t);
  const employee = await login(port, 'employee-n');
  const south = await login(port, 'employee-s');
  const accountTables = ['invoices', 'entries', 'costs'];
  const accountingCounts = () => accountTables.map((table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  const before = accountingCounts();
  const fixtures = [
    ['water', 'W', '1100', 'm3', 'main', '1000', '100', 10000, 1000000],
    ['e', 'E', '100', 'kWh', 'day', '0', '100', 500, 50000],
    ['heat', 'H', '2', 'Gcal', 'main', '0', '2', 200000, 400000],
    ['gas', 'G', '10', 'm3', 'main', '0', '10', 700, 7000],
  ];
  for (const [key, suffix, value, unit, register, opening, quantity, rateK, amountK] of fixtures) {
    const meter = `m-n03-${key}`;
    const body = observation(value, unit, register);
    const p = await preview(port, employee, meter, body);
    assert.deepEqual([p.priorValue, p.delta, p.projectedCostK], [opening, quantity, amountK], meter);
    assert.deepEqual(p.costEstimate, {
      status: 'priced', reason: null, quantity, unit, from: '2026-11-01T00:00:00.000Z', to: demoAt,
      timeZone: 'Europe/Moscow', rateK: String(rateK), synthetic: true,
      termsId: `tv-ACC-N03-${suffix}-reading-demo`, termsVersion: 1,
      effectiveFrom: '2026-11-01', effectiveTo: '2027-01-01', evidenceIds: [`ev-n03-reading-terms-${suffix}`],
      segmentId: `seg-${meter}-1`, factor: '1', openingReadingId: p.priorReadingId,
    });
    const result = await save(port, employee, meter, body);
    assert.deepEqual([result.status, result.projectedCostK, result.costEstimate], ['accepted', amountK, p.costEstimate]);
    if (key === 'gas') {
      const duplicate = await save(port, employee, meter, { ...body, value: '10.0' });
      assert.equal(duplicate.readingId, result.readingId);
      assert.equal(duplicate.duplicate, true);
      assert.deepEqual(duplicate.costEstimate, p.costEstimate);
    }
  }
  const ops = await login(port, 'ops-n');
  const csvText = ['meter_id,register,observed_at,value,unit', `m-n03-water,main,${demoAt},1100,m3`].join('\n');
  const batch = dataOf(await mutate(port, ops, '/imports', { fileName: 'duplicate-water.csv', csvText }));
  const { batchId, digest } = batch.result;
  const imported = dataOf(await mutate(port, ops, `/imports/${batchId}/commit`, { digest }, batch.version));
  assert.deepEqual(imported.result.counts, { rows: 1, committed: 0, duplicates: 1 });
  assert.deepEqual(accountingCounts(), before);
  const denied = await mutate(port, south, '/meters/m-n03-gas/preview', observation('10'), 1);
  assert.equal(denied.status, 404);
});

test('historical estimates use local dates, including the exact end boundary and the meter multiplier', async (t) => {
  const { port, app } = await startTestApp(t);
  const ops = await login(port, 'ops-n');
  const meter = 'm-a-water';
  app.db.prepare("UPDATE meter_segments SET factor='2.5' WHERE meter_id=?").run(meter);

  const october = await preview(port, ops, meter, observation('1130.002', 'm3', 'main', '2026-10-31T20:59:59.999Z'));
  assert.equal(october.delta, '100.002');
  assert.equal(october.costEstimate.quantity, '250.005');
  assert.equal(october.costEstimate.termsId, 'tv-ACC-A-W-tariff-1');
  assert.equal(october.projectedCostK, 2500050);

  const boundary = await preview(port, ops, meter, observation('1130', 'm3', 'main', '2026-11-01T00:00:00+03:00'));
  assert.equal(boundary.projectedCostK, 2500000);
  const tooLate = await preview(port, ops, meter, observation('1230', 'm3', 'main', '2026-11-30T21:00:00.001Z'));
  assert.equal(tooLate.projectedCostK, null);
  assert.equal(tooLate.costEstimate.reason, 'tariff_missing');

  const november = await preview(port, ops, meter, observation('1130.001', 'm3', 'main', '2026-11-01T00:00:01+03:00'));
  assert.equal(november.costEstimate.termsId, 'tv-ACC-A-W-tariff-2');
  assert.equal(november.projectedCostK, 33);
});

test('accepted readings carry precise unpriced reasons and a known physical quantity', async (t) => {
  const { port, app } = await startTestApp(t);
  const employee = await login(port, 'employee-n');
  const meter = 'm-n03-gas';
  const termId = 'tv-ACC-N03-G-reading-demo';
  const terms = JSON.parse(app.db.prepare('SELECT terms_json FROM terms_versions WHERE id=?').get(termId).terms_json);
  const setTerms = (definition) => app.db.prepare('UPDATE terms_versions SET terms_json=? WHERE id=?').run(JSON.stringify(definition), termId);
  const baseRule = terms.energy.registers[0];
  const check = async (reason, reading = observation('10'), quantity = '10') => {
    const p = await preview(port, employee, meter, reading);
    assert.equal(p.projectedCostK, null);
    assert.equal(p.costEstimate.reason, reason);
    assert.equal(p.costEstimate.quantity, quantity);
    return p.costEstimate;
  };
  setTerms({ ...terms, energy: { ...terms.energy, registers: [
    { ...baseRule, tiers: [{ through: '5', rateK: '700' }, { through: null, rateK: '800' }] },
  ] } });
  await check('tariff_tiers');
  for (const changes of [{ fixedK: '100' }, { vat: { ...terms.vat, mode: 'exclusive', rate: '0.2' } }, { demand: { rateKPerKw: '20' } }]) {
    setTerms({ ...terms, ...changes });
    await check('tariff_components');
  }
  setTerms({ ...terms, unit: 'kWh' });
  await check('tariff_unit');
  setTerms({ ...terms, energy: { ...terms.energy, registers: [{ ...baseRule, register: 'night' }] } });
  await check('tariff_register');
  setTerms(terms);
  app.db.prepare('UPDATE terms_versions SET effective_to=? WHERE id=?').run('2026-12-01', termId);
  const unpriced = await check('tariff_boundary');
  const result = await save(port, employee, meter, observation('10'));
  assert.deepEqual([result.status, result.projectedCostK, result.costEstimate], ['accepted', null, unpriced]);

  app.db.prepare("DELETE FROM terms_versions WHERE id=?").run(termId);
  await check('tariff_missing', observation('11', 'm3', 'main', '2026-12-02T09:00:00.000Z'), '1');
  await check('opening_missing', observation('10', 'm3', 'main', '2026-10-01T09:00:00.000Z'), null);
  await check('register_mismatch', observation('10', 'm3', 'night'), null);
});

test('overlapping tariffs and uncovered segment changes leave an observation unpriced', async (t) => {
  const { port, app } = await startTestApp(t);
  const employee = await login(port, 'employee-n');
  const meter = 'm-n03-gas';
  const termId = 'tv-ACC-N03-G-reading-demo';
  const addVersion = (id, version, definition) => app.db.prepare(`
    INSERT INTO terms_versions
    SELECT ?,account_id,kind,?,effective_from,effective_to,evidence_json,?,reason,state,actor_id,approver_id,created_at,seq
    FROM terms_versions WHERE id=?`).run(id, version, JSON.stringify(definition), termId);
  const terms = JSON.parse(app.db.prepare('SELECT terms_json FROM terms_versions WHERE id=?').get(termId).terms_json);
  addVersion('comparison-only', 2, { ...terms, compareOnly: true });
  assert.equal((await preview(port, employee, meter, observation('10'))).projectedCostK, 7000);
  addVersion('ambiguous-version', 3, terms);
  const ambiguous = await preview(port, employee, meter, observation('10'));
  assert.deepEqual([ambiguous.projectedCostK, ambiguous.costEstimate.reason], [null, 'tariff_ambiguous']);
  app.db.prepare("DELETE FROM terms_versions WHERE id='ambiguous-version'").run();
  app.db.prepare('UPDATE terms_versions SET terms_json=? WHERE id=?')
    .run(JSON.stringify({ ...terms, energy: { ...terms.energy, accumulation: 'billing_period' } }), termId);
  const missingLoad = await preview(port, employee, meter, observation('10'));
  assert.deepEqual([missingLoad.projectedCostK, missingLoad.costEstimate.reason], [null, 'tariff_load']);

  const segmentEnd = '2026-11-20T00:00:00.000Z';
  app.db.prepare('UPDATE meter_segments SET to_instant=? WHERE meter_id=?').run(segmentEnd, meter);
  const missing = await preview(port, employee, meter, observation('10'));
  assert.deepEqual([missing.projectedCostK, missing.costEstimate.reason], [null, 'meter_segment_missing']);
  app.db.prepare(`INSERT INTO meter_segments(id,meter_id,from_instant,factor,state,version)
    VALUES('second-segment',?,?,'2','active',1)`).run(meter, segmentEnd);
  const crossed = await save(port, employee, meter, observation('10'));
  assert.deepEqual([crossed.status, crossed.projectedCostK, crossed.costEstimate.reason], ['accepted', null, 'meter_segment_boundary']);
});
