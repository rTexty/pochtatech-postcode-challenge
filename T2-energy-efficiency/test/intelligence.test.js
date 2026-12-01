import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, login, rawRequest, mutate, dataOf } from './helpers.js';
import * as core from '../src/balance/intelligence-core.js';

// Controlled cohort: 9 north facilities, 6 monthly electricity periods.
// Cluster intensity base rises 8..13; T-08 spikes x3 in the last period;
// T-09 records zero visitors (security signature). Heat: 3 winter periods,
// T-08 collapses (freeze hypothesis).
const PERIODS = [
  ['2025-09-01', '2025-10-01', 8],
  ['2025-10-01', '2025-11-01', 9],
  ['2025-11-01', '2025-12-01', 10],
  ['2025-12-01', '2026-01-01', 11],
  ['2026-01-01', '2026-02-01', 12],
  ['2026-02-01', '2026-03-01', 13],
];
const HEAT_PERIODS = [
  ['2025-10-01', '2025-11-01', 1.5],
  ['2025-11-01', '2025-12-01', 1.8],
  ['2025-12-01', '2026-01-01', 2.1],
];
const ELECTRIC_F = [0.95, 1.0, 1.02, 0.98, 1.05, 0.97, 1.01, 1.0, 1.0]; // T-01..T-09

function addFacility(db, id, area = 100) {
  db.prepare(`INSERT INTO facilities(id,region,type_key,status,current_version,created_at,created_seq)
    VALUES(?,?,'post-office','active',1,'2026-01-01T00:00:00.000Z',1)`).run(id, 'north');
  db.prepare(`INSERT INTO facility_versions(id,facility_id,version,name,climate_band,type_version_id,address,area_m2,floors,hours_json,time_zone,responsible_json,photo_id,effective_from,effective_to,state,reason,actor_id,approver_id,custom_values_json,created_at,seq,supersedes_version)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`fv-${id}-1`, id, 1, `Facility ${id}`, 'Dfb', 'cv-branch-post-1', 'test addr', String(area), 1,
      '{}', 'Europe/Moscow', '[]', null, '2026-01-01', null, 'published', 'test fixture',
      'u-manager-n', 'u-regional-n', '{}', '2026-01-01T00:00:00.000Z', 1, null);
}

function addFact(db, facilityId, resource, from, to, quantity, { payableK = null, visitors = 100, area = 100, unit = 'kWh' } = {}) {
  db.prepare(`INSERT INTO network_facts(facility_id,period_from,period_to,resource,quantity,unit,payable_k,visitors,area_m2,applicable,valid,exclusion_reasons_json,synthetic)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(facilityId, from, to, resource, String(quantity), unit, payableK, visitors, String(area), 1, 1, '[]', 1);
}

function seedIntel(db) {
  const ids = Array.from({ length: 9 }, (_, i) => `T-${String(i + 1).padStart(2, '0')}`);
  for (const id of ids) addFacility(db, id);
  ids.forEach((id, i) => {
    const spike = id === 'T-08';
    PERIODS.forEach(([from, to, base], t) => {
      const intensity = base * ELECTRIC_F[i] * (spike && t === PERIODS.length - 1 ? 3 : 1);
      const qty = intensity * 100;
      addFact(db, id, 'electricity', from, to, qty, { payableK: Math.round(qty * 500), visitors: id === 'T-09' ? 0 : 100 + t });
    });
    // Heat series (3 winter periods); T-08 collapses in the last period.
    HEAT_PERIODS.forEach(([from, to, base], t) => {
      const fi = [1.0, 1.02, 0.98, 1.01, 0.99, 1.0, 1.02, 1.0, 1.0][i];
      const collapse = id === 'T-08' && t === HEAT_PERIODS.length - 1;
      const qty = collapse ? base * 100 * 0.15 : base * fi * 100;
      addFact(db, id, 'heat', from, to, qty, { unit: 'Gcal', visitors: 100, payableK: Math.round(qty * 200000) });
    });
  });
}

async function intel(port, auth, op, body) {
  return rawRequest(port, 'POST', `/balance/intelligence/${op}`, { cookie: auth.cookie, csrf: auth.csrf, body });
}

test('core statistics: ols, BH-FDR, EB shrink, ENG posterior', () => {
  const fit = core.ols([1, 2, 3, 4, 5], [2, 4, 5, 4, 6]);
  assert.ok(fit && fit.n === 5 && fit.slope > 0);
  const rejected = core.bhRejected([0.001, 0.5, 0.9, 0.04], 0.1);
  assert.deepEqual(rejected, [true, false, false, true]);
  const shrunk = core.ebShrinkSlopes([
    { slope: 1, se: 0.1, group: 'g' }, { slope: 1.1, se: 0.1, group: 'g' },
    { slope: 0.9, se: 0.1, group: 'g' }, { slope: 5, se: 0.1, group: 'g' },
  ]);
  assert.equal(shrunk.length, 4);
  assert.ok(shrunk[3].slope < 5, 'outlier slope shrunk toward group');
  const eng = core.expectedNetGain({ signalK: 5_000_000, billK: 50_000_000 });
  assert.ok(eng.pFault > 0 && eng.pFault <= 1);
  const none = core.expectedNetGain({ signalK: 0, billK: 50_000_000 });
  assert.equal(none.pFault, 0);
});

test('scan detects the spiking facility under FDR and persists findings', async (t) => {
  const { port, app } = await startTestApp(t);
  seedIntel(app.db);
  const regional = await login(port, 'regional-n');
  const res = await intel(port, regional, 'scan', { region: 'north', resource: 'electricity' });
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  const data = dataOf(res);
  assert.ok(data.familySize >= 9, `familySize ${data.familySize}`);
  const hit = data.findings.find((f) => f.facilityId === 'T-08');
  assert.ok(hit, 'expected T-08 finding');
  assert.equal(hit.direction, 'over');
  assert.equal(hit.epistemic, 'inferred');
  assert.equal(hit.confirmed, false);
  assert.ok(hit.zScore > 3, `zScore ${hit.zScore}`);
  assert.ok(data.findings.every((f) => f.facilityId !== 'T-09' || f.direction !== 'over'), 'T-09 stable');

  // scan is a pure calculation: mutation envelope keys are rejected.
  const write = await intel(port, regional, 'scan', {
    region: 'north', resource: 'electricity', persist: true,
    operationId: 'scan-persist-1', expectedVersion: 0,
  });
  assert.equal(write.status, 400, JSON.stringify(write.payload));
});

test('investigate creates an ordinary triage case, idempotent, optionally with work', async (t) => {
  const { port, app } = await startTestApp(t);
  seedIntel(app.db);
  const manager = await login(port, 'manager-n');
  const body = {
    facilityId: 'T-08', resource: 'electricity',
    periodFrom: '2026-02-01', periodTo: '2026-03-01',
    hypothesis: 'unexplained_overconsumption',
    work: { typeVersionId: 'cv-work-maintenance-1', teamId: 'team-north-1', assigneeId: 'u-ops-n',
      scheduledAt: '2026-12-10T10:00:00.000Z', dueAt: '2026-12-10T12:00:00.000Z', minutes: 120, skill: 'electrical' },
  };
  const opId = 'investigate-1';
  const res = await mutate(port, manager, '/balance/intelligence/investigate', body, 0, opId);
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  const receipt = dataOf(res);
  const caseId = receipt.result.caseId;
  assert.ok(caseId);
  assert.ok(receipt.result.workId);
  const row = app.db.prepare('SELECT * FROM cases WHERE id=?').get(caseId);
  assert.equal(row.status, 'triage');
  assert.equal(row.facility_id, 'T-08');
  assert.equal(row.payer, 'unknown');
  const work = app.db.prepare('SELECT * FROM work WHERE case_id=?').get(caseId);
  assert.equal(work.state, 'planned');
  // Idempotent replay returns the same receipt.
  const replay = await mutate(port, manager, '/balance/intelligence/investigate', body, 0, opId);
  assert.equal(dataOf(replay).result.caseId, caseId);
  // Case is visible through the ordinary cases API.
  const view = await rawRequest(port, 'GET', `/cases/${caseId}`, { cookie: manager.cookie });
  assert.equal(view.status, 200);
  assert.equal(dataOf(view).status, 'triage');
});

test('capability checks: employee sees empty scan, security gated, hr scoped', async (t) => {
  const { port, app } = await startTestApp(t);
  seedIntel(app.db);
  const employee = await login(port, 'employee-n');
  const empty = await intel(port, employee, 'scan', { region: 'north', resource: 'electricity' });
  assert.equal(empty.status, 200);
  assert.equal(dataOf(empty).findings.length, 0);

  const security = await login(port, 'security-n');
  const denied = await intel(port, security, 'security', { region: 'north' });
  assert.equal(denied.status, 403);
  app.db.prepare(`INSERT INTO grants(id,user_id,capability,scope_json,valid_from,created_at,seq)
    VALUES('gr-sec-read','u-security-n','security.read','{"region":"north"}','2026-01-01','2026-01-01',1)`).run();
  const allowed = await intel(port, security, 'security', { region: 'north' });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.payload));
  const sdata = dataOf(allowed);
  const baseload = sdata.findings.find((f) => f.facilityId === 'T-09');
  assert.ok(baseload, 'expected T-09 baseload hypothesis');
  assert.equal(baseload.classification, 'hypothesis_only');
  assert.equal(baseload.confirmed, false);

  const hr = await login(port, 'hr-n');
  const hrRes = await intel(port, hr, 'hr', { region: 'north' });
  assert.equal(hrRes.status, 200, JSON.stringify(hrRes.payload));
  const hdata = dataOf(hrRes);
  assert.ok(hdata.temperatureRisk.count >= 1, 'expected staffed freeze hypothesis');
  assert.ok(hdata.workload.teams.length >= 1);
});

test('inverse risk flags the winter collapse as freeze hypothesis', async (t) => {
  const { port, app } = await startTestApp(t);
  seedIntel(app.db);
  const manager = await login(port, 'manager-n');
  const res = await intel(port, manager, 'risk', { region: 'north', resource: 'heat' });
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  const hit = dataOf(res).findings.find((f) => f.facilityId === 'T-08');
  assert.ok(hit, 'expected T-08 heat finding');
  assert.equal(hit.hypothesis, 'FREEZE_BURST_HAZARD');
  assert.equal(hit.epistemic, 'inferred');
  assert.ok(hit.sanpinContext, 'staffed facility gets SanPin context');
});

test('baseline, compare and twin return scoped facility context', async (t) => {
  const { port, app } = await startTestApp(t);
  seedIntel(app.db);
  const manager = await login(port, 'manager-n');
  const base = await intel(port, manager, 'baseline', { facilityId: 'T-01', resource: 'electricity' });
  assert.equal(base.status, 200);
  assert.equal(dataOf(base).points.length, 6);

  const cmp = await intel(port, manager, 'compare', {
    facilityIds: ['T-01', 'T-02'], resource: 'electricity',
    periodFrom: '2026-02-01', periodTo: '2026-03-01',
  });
  assert.equal(cmp.status, 200);
  const rows = dataOf(cmp).facilities;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.available));

  const twin = await intel(port, manager, 'twin', { facilityId: 'T-01' });
  assert.equal(twin.status, 200);
  const nodes = dataOf(twin).nodes;
  assert.equal(nodes[0].kind, 'facility');
  assert.equal(nodes[0].id, 'T-01');
});
