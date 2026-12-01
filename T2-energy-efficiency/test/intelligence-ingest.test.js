import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { startTestApp, login, rawRequest, mutate, dataOf } from './helpers.js';

// Facility fixture helpers (test-only SQL; product writes go through HTTP).
function addFacility(db, id, region = 'north', area = 100) {
  db.prepare(`INSERT INTO facilities(id,region,type_key,status,current_version,created_at,created_seq)
    VALUES(?,?,?,'active',1,'2026-01-01T00:00:00.000Z',1)`).run(id, region, 'post-office');
  db.prepare(`INSERT INTO facility_versions(id,facility_id,version,name,climate_band,type_version_id,address,area_m2,floors,hours_json,time_zone,responsible_json,photo_id,effective_from,effective_to,state,reason,actor_id,approver_id,custom_values_json,created_at,seq,supersedes_version)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`fv-${id}-1`, id, 1, `Facility ${id}`, 'Dfb', 'cv-branch-post-1', 'test addr', String(area), 1,
      '{}', 'Europe/Moscow', '[]', null, '2026-01-01', null, 'published', 'test fixture',
      'u-manager-n', 'u-regional-n', '{}', '2026-01-01T00:00:00.000Z', 1, null);
}

const INGEST_PATH = '/balance/intelligence/ingest';
const SCAN_PATH = '/balance/intelligence/scan';
const RISK_PATH = '/balance/intelligence/risk';

function obs(facilityId, overrides = {}) {
  return {
    facilityId,
    resource: 'electricity',
    periodFrom: '2026-10-01',
    periodTo: '2026-11-01',
    quantity: '100',
    unit: 'kWh',
    source: 'meter-interval',
    synthetic: false,
    ...overrides,
  };
}

async function ingest(port, auth, observations, region = 'north', opId = `ing-${crypto.randomUUID()}`) {
  return mutate(port, auth, INGEST_PATH, { region, observations }, 0, opId);
}

test('ingest upserts measured facts + context, audits, preserves financials', async (t) => {
  const { port, app } = await startTestApp(t);
  addFacility(app.db, 'I-01');
  addFacility(app.db, 'I-02');
  const ops = await login(port, 'ops-n');

  const finBefore = app.db.prepare(`SELECT (SELECT COUNT(*) FROM invoices) i, (SELECT COUNT(*) FROM adjustments) a,
    (SELECT COUNT(*) FROM entries) e`).get();

  const first = await ingest(port, ops, [obs('I-01', {
    quantity: '123.45', payableK: 61725, visitors: 80, areaM2: '150',
    hdd: 420.5, weatherSource: 'open-meteo', timeZone: 'Europe/Moscow',
    activity: { footfall: 950 },
  }), obs('I-02')]);
  assert.equal(first.status, 200, JSON.stringify(first.payload));
  const receipt = dataOf(first);
  assert.equal(receipt.result.observations, 2);
  assert.equal(receipt.result.factsUpserted, 2);
  assert.equal(receipt.result.hddCount, 1);

  const fact = app.db.prepare('SELECT * FROM network_facts WHERE facility_id=?').get('I-01');
  assert.equal(fact.quantity, '123.45');
  assert.equal(fact.payable_k, 61725);
  assert.equal(fact.visitors, 80);
  assert.equal(fact.unit, 'kWh');
  const ctx = app.db.prepare('SELECT * FROM intelligence_fact_context WHERE facility_id=?').get('I-01');
  assert.equal(ctx.source, 'meter-interval');
  assert.equal(ctx.hdd, 420.5);
  assert.equal(ctx.weather_source, 'open-meteo');
  assert.equal(ctx.time_zone, 'Europe/Moscow');
  assert.equal(ctx.ingested_by, 'u-ops-n');
  const evt = app.db.prepare(`SELECT * FROM events WHERE type='intelligence.facts.ingested'`).get();
  assert.ok(evt, 'ingest audit event emitted');
  assert.equal(JSON.parse(evt.payload_json).observations, 2);

  // Partial-update upsert: quantity changes, payableK omitted → preserved.
  const second = await ingest(port, ops, [obs('I-01', { quantity: '200' })]);
  assert.equal(second.status, 200, JSON.stringify(second.payload));
  const fact2 = app.db.prepare('SELECT * FROM network_facts WHERE facility_id=?').get('I-01');
  assert.equal(fact2.quantity, '200');
  assert.equal(fact2.payable_k, 61725, 'omitted payableK preserved on conflict');
  assert.equal(app.db.prepare('SELECT COUNT(*) c FROM network_facts WHERE facility_id=?').get('I-01').c, 1);

  // Idempotent replay: same operationId returns same receipt, no new rows.
  const opId = 'ing-replay-1';
  const body = { region: 'north', observations: [obs('I-02', { quantity: '50' })] };
  const r1 = await mutate(port, ops, INGEST_PATH, body, 0, opId);
  const r2 = await mutate(port, ops, INGEST_PATH, body, 0, opId);
  assert.equal(dataOf(r1).result.factsUpserted, dataOf(r2).result.factsUpserted);
  assert.equal(app.db.prepare(`SELECT COUNT(*) c FROM network_facts WHERE facility_id='I-02'`).get().c, 1);

  const finAfter = app.db.prepare(`SELECT (SELECT COUNT(*) FROM invoices) i, (SELECT COUNT(*) FROM adjustments) a,
    (SELECT COUNT(*) FROM entries) e`).get();
  assert.deepEqual(finAfter, finBefore, 'historical financial records unchanged');
});

test('ingest enforces capability, scope and validation', async (t) => {
  const { port, app } = await startTestApp(t);
  addFacility(app.db, 'V-01');
  const south = app.db.prepare(`SELECT id FROM facilities WHERE region='south' AND status='active' LIMIT 1`).get();
  const ops = await login(port, 'ops-n');
  const employee = await login(port, 'employee-n');
  const manager = await login(port, 'manager-n');

  assert.equal((await ingest(port, employee, [obs('V-01')])).status, 403, 'employee lacks import.write');
  assert.equal((await ingest(port, manager, [obs('V-01')])).status, 403, 'manager lacks import.write');
  if (south) {
    const wrongRegion = await ingest(port, ops, [obs(south.id)], 'north');
    assert.equal(wrongRegion.status, 422, JSON.stringify(wrongRegion.payload));
  }
  const badPeriod = await ingest(port, ops, [obs('V-01', { periodFrom: '2026-11-01', periodTo: '2026-10-01' })]);
  assert.equal(badPeriod.status, 422);
  const noSource = await ingest(port, ops, [obs('V-01', { source: undefined })]);
  assert.equal(noSource.status, 422);
  const negQty = await ingest(port, ops, [obs('V-01', { quantity: '-5' })]);
  assert.equal(negQty.status, 422);
  const hddNoSrc = await ingest(port, ops, [obs('V-01', { hdd: 100 })]);
  assert.equal(hddNoSrc.status, 422, 'hdd requires weatherSource');
  const badTz = await ingest(port, ops, [obs('V-01', { timeZone: 'Mars/Olympus' })]);
  assert.equal(badTz.status, 422);
  const unknown = await ingest(port, ops, [obs('NOPE-1')]);
  assert.equal(unknown.status, 404);
  const extraKey = await ingest(port, ops, [{ ...obs('V-01'), hack: true }]);
  assert.equal(extraKey.status, 400);
});

test('winter risk and investigate run on HTTP-ingested facts', async (t) => {
  const { port, app } = await startTestApp(t);
  const ids = ['W-01', 'W-02', 'W-03', 'W-04', 'W-05', 'W-06'];
  for (const id of ids) addFacility(app.db, id);
  const ops = await login(port, 'ops-n');
  const manager = await login(port, 'manager-n');

  // Three monthly heat periods; W-03 collapses in the latest (freeze hypothesis).
  const heatPeriods = [
    ['2025-10-01', '2025-11-01', 1.5],
    ['2025-11-01', '2025-12-01', 1.8],
    ['2025-12-01', '2026-01-01', 2.1],
  ];
  const observations = [];
  for (const id of ids) {
    heatPeriods.forEach(([from, to, base], i) => {
      const collapse = id === 'W-03' && i === heatPeriods.length - 1;
      observations.push({
        facilityId: id, resource: 'heat', periodFrom: from, periodTo: to,
        quantity: String(collapse ? base * 100 * 0.15 : base * 100),
        unit: 'Gcal', payableK: 1000, visitors: 100, source: 'invoice-aggregate',
        hdd: 300 + i * 50, weatherSource: 'open-meteo',
      });
    });
  }
  // Batch limit is 500; 18 observations fit in one call.
  const ing = await ingest(port, ops, observations);
  assert.equal(ing.status, 200, JSON.stringify(ing.payload));

  const risk = await rawRequest(port, 'POST', RISK_PATH, {
    cookie: manager.cookie, csrf: manager.csrf, body: { region: 'north', resource: 'heat' },
  });
  assert.equal(risk.status, 200, JSON.stringify(risk.payload));
  const hit = dataOf(risk).findings.find((f) => f.facilityId === 'W-03');
  assert.ok(hit, 'expected W-03 freeze hypothesis from ingested data');
  assert.equal(hit.hypothesis, 'FREEZE_BURST_HAZARD');

  const inv = await mutate(port, manager, '/balance/intelligence/investigate', {
    facilityId: 'W-03', resource: 'heat',
    periodFrom: '2025-12-01', periodTo: '2026-01-01',
    hypothesis: hit.hypothesis,
  }, 0, 'inv-winter-1');
  assert.equal(inv.status, 200, JSON.stringify(inv.payload));
  const caseId = dataOf(inv).result.caseId;
  const row = app.db.prepare('SELECT * FROM cases WHERE id=?').get(caseId);
  assert.equal(row.status, 'triage');
  assert.equal(row.facility_id, 'W-03');
  dataOf(await mutate(port,manager,'/balance/field/mode',{facilityId:'W-03',effectiveAt:'2025-11-01T00:00:00Z',mode:'conserved',
    readyBy:'2026-04-01',ownerId:'u-manager-n',source:'Documented seasonal closure',requiredResources:['heat'],workIds:[]}));
  const closed=dataOf(await rawRequest(port,'POST',RISK_PATH,{...manager,body:{region:'north',resource:'heat'}}));
  assert.ok(!closed.findings.some(f=>f.facilityId==='W-03' && f.hypothesis==='FREEZE_BURST_HAZARD'));
  dataOf(await ingest(port,ops,[{...observations.find(x=>x.facilityId==='W-03' && x.periodFrom==='2025-12-01'),quantity:'0'}]));
  const standby=dataOf(await rawRequest(port,'POST',RISK_PATH,{...manager,body:{region:'north',resource:'heat'}}));
  assert.ok(standby.findings.some(f=>f.facilityId==='W-03' && f.hypothesis==='STANDBY_SERVICE_REVIEW' && f.evidence.operatingModeVersion===1));
});

test('scan prefers measured HDD model and discloses coverage', async (t) => {
  const { port, app } = await startTestApp(t);
  const ids = Array.from({ length: 8 }, (_, i) => `H-${String(i + 1).padStart(2, '0')}`);
  for (const id of ids) addFacility(app.db, id);
  const ops = await login(port, 'ops-n');
  const regional = await login(port, 'regional-n');

  // intensity = 0.4 + 0.002*hdd; H-08 spikes x2.5 in the last period.
  const hdd = [300, 340, 380, 420, 460, 500];
  const periods = [
    ['2025-09-01', '2025-10-01'], ['2025-10-01', '2025-11-01'], ['2025-11-01', '2025-12-01'],
    ['2025-12-01', '2026-01-01'], ['2026-01-01', '2026-02-01'], ['2026-02-01', '2026-03-01'],
  ];
  const observations = [];
  ids.forEach((id, i) => {
    periods.forEach(([from, to], t) => {
      const intensity = 0.4 + 0.002 * hdd[t] * (id === 'H-08' && t === periods.length - 1 ? 2.5 : 1);
      observations.push({
        facilityId: id, resource: 'electricity', periodFrom: from, periodTo: to,
        quantity: String(intensity * 100), unit: 'kWh', visitors: 50 + t,
        source: 'meter-interval', hdd: hdd[t], weatherSource: 'open-meteo',
      });
    });
  });
  const ing = await ingest(port, ops, observations);
  assert.equal(ing.status, 200, JSON.stringify(ing.payload));

  const res = await rawRequest(port, 'POST', SCAN_PATH, {
    cookie: regional.cookie, csrf: regional.csrf,
    body: { region: 'north', resource: 'electricity' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  const data = dataOf(res);
  assert.ok(data.coverage.weather.hddPoints >= 40, `hddPoints ${data.coverage.weather.hddPoints}`);
  assert.ok(data.coverage.models.hdd >= 1, `models ${JSON.stringify(data.coverage.models)}`);
  const hit = data.findings.find((f) => f.facilityId === 'H-08');
  assert.ok(hit, 'expected H-08 finding');
  assert.equal(hit.model, 'hdd');
  assert.equal(hit.direction, 'over');
});

test('restricted facilities never leak into cohort aggregates', async (t) => {
  const { port, app } = await startTestApp(t);
  const ids = ['P-01', 'P-02', 'P-03', 'P-04', 'P-05', 'P-06'];
  for (const id of ids) addFacility(app.db, id);
  const ops = await login(port, 'ops-n');
  const employee = await login(port, 'employee-n');

  // Cohort where P-06 spikes; only P-01..P-05 + P-06 visible to ops.
  const periods = [
    ['2025-09-01', '2025-10-01', 8], ['2025-10-01', '2025-11-01', 9],
    ['2025-11-01', '2025-12-01', 10], ['2025-12-01', '2026-01-01', 11],
    ['2026-01-01', '2026-02-01', 12], ['2026-02-01', '2026-03-01', 13],
  ];
  const observations = [];
  ids.forEach((id, i) => {
    periods.forEach(([from, to, base], t) => {
      const spike = id === 'P-06' && t === periods.length - 1;
      observations.push({
        facilityId: id, resource: 'electricity', periodFrom: from, periodTo: to,
        quantity: String(base * (0.95 + i * 0.01) * 100 * (spike ? 3 : 1)),
        unit: 'kWh', visitors: 50, source: 'meter-interval',
      });
    });
  });
  const ing = await ingest(port, ops, observations);
  assert.equal(ing.status, 200, JSON.stringify(ing.payload));

  // Grant employee-n visibility of exactly one facility.
  app.db.prepare(`INSERT INTO grants(id,user_id,capability,scope_json,valid_from,created_at,seq)
    VALUES('gr-emp-p01','u-employee-n','network.read','{"facilityId":"P-01"}','2026-01-01','2026-01-01',1)`).run();

  const scoped = await rawRequest(port, 'POST', SCAN_PATH, {
    cookie: employee.cookie, csrf: employee.csrf,
    body: { region: 'north', resource: 'electricity' },
  });
  assert.equal(scoped.status, 200, JSON.stringify(scoped.payload));
  const sdata = dataOf(scoped);
  assert.equal(sdata.coverage.cohort.restricted, true, 'cohort restriction disclosed');
  assert.ok(sdata.coverage.cohort.medianSize <= 1, `medianSize ${sdata.coverage.cohort.medianSize}`);
  assert.ok(!sdata.findings.some((f) => f.facilityId === 'P-06'), 'restricted spike invisible');
  assert.ok(sdata.findings.every((f) => f.facilityId === 'P-01'), 'only visible facility reported');
  assert.ok(sdata.findings.every((f) => f.cohortRestricted || f.model !== 'signature_eb'),
    'no cluster-proxy model on a restricted cohort');
});

test('full-scale scan over the seeded 38k cohort stays bounded', async (t) => {
  const { port } = await startTestApp(t, { seedScale: 38000 });
  const regional = await login(port, 'regional-n');
  const started = performance.now();
  const res = await rawRequest(port, 'POST', SCAN_PATH, {
    cookie: regional.cookie, csrf: regional.csrf,
    body: { region: 'north', resource: 'electricity' },
  });
  const elapsedMs = Math.round(performance.now() - started);
  assert.equal(res.status, 200, JSON.stringify(res.payload).slice(0, 500));
  const data = dataOf(res);
  console.log(`[scale-scan] facilitiesVisible=${data.coverage?.facilitiesVisible} ` +
    `familySize=${data.familySize} findings=${data.findings.length} elapsedMs=${elapsedMs}`);
  assert.ok(data.coverage.facilitiesVisible > 20000, `expected ~30k visible, got ${data.coverage.facilitiesVisible}`);
  assert.ok(elapsedMs < 60000, `scan exceeded worker budget: ${elapsedMs}ms`);
});

test('imported monetary observations require account grants in the baseline and the ordinary network API',async t=>{
  const {app,port}=await startTestApp(t);
  addFacility(app.db,'F-PRIVATE');
  const ops=await login(port,'ops-n'),manager=await login(port,'manager-n');
  const periodFrom='2025-11-01',periodTo='2025-12-01';
  dataOf(await ingest(port,ops,[{facilityId:'F-PRIVATE',resource:'heat',periodFrom,periodTo,unit:'Gcal',quantity:'10',payableK:123456,source:'supplier file'}]));
  const baseline=dataOf(await rawRequest(port,'POST','/balance/intelligence/baseline',{...manager,body:{facilityId:'F-PRIVATE',resource:'heat'}}));
  assert.equal(baseline.points[0].payableK,null);
  assert.equal(baseline.payableRestricted,true);
  const list=dataOf(await rawRequest(port,'GET','/network?resource=heat&periodFrom='+periodFrom+'&periodTo='+periodTo,manager));
  const row=list.items.find(item=>item.facilityId==='F-PRIVATE');
  assert.equal(row.quantity,'10');
  assert.equal(row.payableK,null);
});
