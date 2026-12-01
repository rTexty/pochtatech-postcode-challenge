import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { startTestApp, rawRequest, login, mutate, dataOf } from './helpers.js';
import { exerciseMeasurement, fixtureInstrument, grantFixtureAssignee } from '../src/measurement-fixture.js';

process.env.BALANCE_MEASUREMENT_DEMO = '1';

async function launch(t) {
  const { app, port } = await startTestApp(t);
  grantFixtureAssignee(app.db);
  return { app, port, run: (options) => exerciseMeasurement({ port, login, mutate, rawRequest, dataOf, ...options }) };
}

function expect(response, status, message) {
  assert.equal(response.status, status, JSON.stringify(response.payload));
  if (message) assert.match(response.payload.error.message, message);
}

// Exercise the module's normal mounting path with the work DTO and a small DOM surface.
async function mountedWorkText(source, work) {
  const nodes = [];
  const make = (tag) => {
    const el = { tag, textContent: '', children: [], attributes: {}, isConnected: true };
    el.setAttribute = (key, value) => { el.attributes[key] = value; };
    el.append = (...children) => el.children.push(...children);
    el.replaceChildren = (...children) => { el.children = children; };
    return el;
  };
  const heading = { textContent: 'Ремонт ' + work.id };
  const main = { querySelector(selector) {
    if (selector === '.pagehead h1') return heading;
    if (selector === '.contextbar, .pagehead') return { after: (section) => nodes.push(section) };
    return null;
  } };
  const document = { createElement: make, getElementById: (id) => id === 'main' ? main : null };
  await runInNewContext(source + '\nmount()', { document, location: { pathname: '/work/' + work.id },
    fetch: async (path) => new Response(JSON.stringify({ data: path === '/api/session' ? {} : work })) });
  const text = (el) => typeof el === 'string' ? el : [el.textContent, ...el.children.map(text)].join(' ');
  return nodes.map(text).join(' ');
}

test('new case-linked repair admits 12 independent pairs and exposes reviewed provenance through work detail', async (t) => {
  const { app, port, run } = await launch(t);
  const runResult = await run({ async checkpoint(phase, c) {
    const { send, commit, manager, ops, employee, reviewed, measurementPath, actionPath, workPath } = c;
    if (phase === 'reviewed') {
      const crossScope = { ...c.plan, claims: [{ ...c.plan.claims[0], controlMeterId: 'm-a-water' }] };
      app.db.prepare("UPDATE grants SET scope_json=? WHERE user_id='u-ops-n' AND capability='evidence.write'")
        .run(JSON.stringify({ facilities: ['N-TWIN', 'N-03'] }));
      expect(await send(ops, '/evidence', crossScope), 403, /missing grant/);
      expect(await send(ops, '/evidence', { ...c.plan, scope: { facilityId: 'N-A' } }), 422, /derived/);
      expect(await send(ops, '/evidence', { ...c.plan, claims: [{ ...c.plan.claims[0], workId: 'other-work' }] }), 422, /match/);
      expect(await send(ops, '/evidence', { ...c.plan, claims: [{ ...c.plan.claims[0], preFrom: ['2025-01'] }] }), 422, /YYYY-MM/);
      expect(await send(ops, '/evidence', { ...c.plan, claims: [{ ...c.plan.claims[0], approvedAt: '2025-01-01' }] }), 400, /unrecognized/);
      expect(await send(ops, '/evidence', { ...c.plan, date: '2026-12-06' }), 422, /future/);
      expect(await send(ops, '/evidence', { ...c.plan, parentKind: 'case', parentId: 'case-twin-water' }), 404);
      expect(await send(manager, measurementPath, { action: 'approve', evidenceIds: ['ev-work-repair-verified-s8'] },
        reviewed.version), 404, /unbound/);
    }
    if (phase === 'uploaded') {
      assert.equal((await commit(ops, '/evidence', c.plan, 0, c.planUploadOp)).result.evidenceId, c.planId);
      expect(await send(manager, '/evidence', c.plan, 0, c.planUploadOp), 403, /another actor/);
      expect(await send(manager, '/evidence', c.plan), 409, /already been uploaded/);
      const planClaim = { ...c.plan.claims[0], matchRationale: 'Second instrument with separate review required.' };
      const sameUploader = await commit(manager, '/evidence', fixtureInstrument(planClaim, c.plan.date, '-own'));
      expect(await send(manager, measurementPath, { action: 'approve', evidenceIds: [sameUploader.result.evidenceId] },
        reviewed.version), 403, /independent/);
      expect(await send(employee, measurementPath, c.approvalBody, reviewed.version), 403);
      expect(await send(manager, measurementPath, c.approvalBody, reviewed.version - 1), 409, /stale/);
      const detail = dataOf(await rawRequest(port, 'GET', workPath, { cookie: manager.cookie }));
      assert.equal(detail.measurement.pending.length, 2);
      assert.equal(detail.measurement.pending.find((row) => row.id === c.planId).own, false);
    }
    if (phase === 'approved') {
      const replay = await commit(manager, measurementPath, c.approvalBody, reviewed.version, c.approvalOp);
      assert.deepEqual(replay, c.approved);
      expect(await send(manager, measurementPath, { ...c.approvalBody, action: 'admit' }, reviewed.version, c.approvalOp),
        409, /different payload/);
      expect(await send(manager, measurementPath, c.approvalBody, c.approved.version), 409, /frozen/);
      expect(await send(ops, actionPath, { action: 'verify', verificationInputs: { materialityPercent: 1 } }, c.approved.version),
        422, /frozen protocol/);
      const [future] = c.collect('post', [0], '2027-02-01');
      expect(await send(ops, '/evidence', future), 422, /future/);
    }
    if (phase === 'post-uploaded') {
      const [observation, service] = c.collect('post', [0], '2028-01-02', '-negatives');
      const serviceClaim = service.claims[0];
      const row = serviceClaim.rows[0];
      const brokenService = (changes, tag) => fixtureInstrument({ ...serviceClaim, rows: [{ ...row, ...changes }] }, service.date, tag);
      expect(await send(ops, '/evidence', brokenService({ risks: { ...row.risks, serialDependence: true } }, '-dependence')), 422, /dependence/);
      expect(await send(ops, '/evidence', brokenService({ treatedExposure: 180 }, '-exposure')), 422, /exposure/);
      expect(await send(ops, '/evidence', brokenService({ treated: 999 }, '-service')), 422, /outside allowed/);
      expect(await send(ops, '/evidence', { ...observation, claims: [{ ...observation.claims[0], unit: 'liters' }] }), 422, /native unit/);
      const tooEarly = { ...observation, date: '2027-01-10' };
      expect(await send(ops, '/evidence', tooEarly), 422, /closed months/);
      const [candidateObs, candidateService] = c.collect('post', [0, 1], '2028-01-02', '-paired-exposure');
      const [first, second] = candidateService.claims[0].rows;
      const mixed = fixtureInstrument({ ...candidateService.claims[0],
        rows: [first, { ...second, treatedExposure: 180, controlExposure: 180 }] }, candidateService.date, '-paired-exposure');
      const mismatch = await c.upload([candidateObs, mixed]);
      expect(await send(manager, measurementPath, mismatch, c.baseline.version), 422, /equal exposure/);
    }
    if (phase === 'post-admitted') {
      assert.deepEqual(await commit(manager, measurementPath, c.post, c.baseline.version, c.admissionOp), c.admitted);
      expect(await send(manager, measurementPath, c.post, c.admitted.version), 409, /already been admitted/);
      const db = app.db;
      db.prepare("UPDATE grants SET scope_json=? WHERE user_id='u-manager-n' AND capability='work.review'")
        .run(JSON.stringify({ facilityId: 'N-TWIN' }));
      expect(await send(manager, measurementPath, c.approvalBody, reviewed.version, c.approvalOp), 403, /missing grant/);
      db.prepare("UPDATE grants SET scope_json=? WHERE user_id='u-ops-n' AND capability='evidence.read'")
        .run(JSON.stringify({ facilityId: 'N-TWIN' }));
      expect(await send(ops, actionPath, { action: 'verify' }, c.admitted.version), 403, /missing grant/);
      expect(await rawRequest(port, 'GET', '/evidence/' + c.approved.result.protocol.evidenceId, { cookie: ops.cookie }), 404);
      const scoped = dataOf(await rawRequest(port, 'GET', workPath, { cookie: ops.cookie }));
      assert.equal(scoped.measurement, null);
      db.prepare("UPDATE grants SET scope_json=? WHERE user_id='u-ops-n' AND capability='evidence.read'")
        .run(JSON.stringify({ region: 'north' }));
    }
  } });
  const { result, detail } = runResult;
  assert.equal(result.state, 'verified');
  assert.equal(result.verification.effectMeanPercent, -11);
  assert.ok(Math.abs(result.verification.upperPercent - (-8.9908)) < 0.001);
  assert.equal(result.verification.materialityPercent, 8);
  assert.equal(result.verification.effectNative, -11);
  assert.equal(result.verification.observationIds.length, 24);
  assert.equal(result.verification.readingRefs.length, 48);
  assert.equal(detail.measurement.verification.effectMeanPercent, -11);
  assert.equal(detail.measurement.protocol.approvedAt, '2026-12-05T09:00:00.000Z');
  assert.ok(Math.abs(Date.parse(detail.measurement.protocol.approvedAtServer) - Date.now()) < 60_000);
  assert.equal(detail.measurement.evidence.length, 5);
  assert.ok(detail.measurement.evidence.every((entry) => entry.digest.length === 64 && entry.reviewedBy === 'u-manager-n'));
  assert.equal(app.db.prepare('SELECT COUNT(*) AS count FROM measurement_sources').get().count, 72);
  const base = 'http://127.0.0.1:' + port;
  assert.match(await (await fetch(base + '/work/' + runResult.workId)).text(), /src="\/measurement.js"/);
  const asset = await (await fetch(base + '/measurement.js')).text();
  const rendered = await mountedWorkText(asset, detail);
  assert.match(rendered, /Проверка эффекта ремонта/);
  assert.match(rendered, /95% доверительный интервал.*-13,00923 % … -8,99077 %/);
  assert.match(rendered, /Порог материальности 8 %/);
  assert.match(rendered, /Допущенные документы.*SHA-256.*Исходные записи по месяцам/);
});

test('11 pairs give no interval, and late instruments cannot be admitted or backdated', async (t) => {
  const { run } = await launch(t);
  const result = await run({ count: 11, async checkpoint(phase, c) {
    if (phase !== 'post-admitted') return;
    const last = c.collect('post', [11], '2028-01-02', '-late');
    const batch = await c.upload(last);
    await c.commit(c.it, '/demo/clock', { now: '2028-02-11T00:00:00.000Z' }, 1);
    expect(await c.send(c.manager, c.measurementPath, batch, c.admitted.version), 422, /admission window/);
    expect(await c.send(c.ops, '/evidence', last[0]), 422, /admission window/);
    const [lateBaseline] = c.collect('pre', [0], '2026-01-01', '-late');
    expect(await c.send(c.ops, '/evidence', lateBaseline), 422, /admission window/);
  } });
  assert.equal(result.result.state, 'verification_insufficient');
  assert.equal(result.result.verification.pairCount, 11);
  assert.equal(result.result.verification.effectMeanPercent, null);
  assert.equal(result.result.verification.upperPercent, null);
  assert.match(result.result.verification.missing.join(), /fewer than 12/);
});

test('a reviewed work cannot freeze an instrument after the post window has begun', async (t) => {
  const { run } = await launch(t);
  const c = await run({ stopAfter: 'uploaded' });
  await c.commit(c.it, '/demo/clock', { now: '2027-01-01T00:00:00.000Z' });
  expect(await c.send(c.manager, c.measurementPath, c.approvalBody, c.reviewed.version), 422, /before the post window/);
});

test('a registered control meter change after approval withholds the estimate', async (t) => {
  const { app, run } = await launch(t);
  const result = await run({ checkpoint(phase) {
    if (phase === 'post-admitted') app.db.prepare("UPDATE meters SET version=version+1 WHERE id='m-n03-water'").run();
  } });
  assert.equal(result.result.state, 'verification_insufficient');
  assert.equal(result.result.verification.effectMeanPercent, null);
  assert.match(result.result.verification.missing.join(), /meter registration/);
});

test('the live calculation preserves the 9 percent boundary hold', async (t) => {
  const { run } = await launch(t);
  const result = await run({ materialityPercent: 9 });
  const check = result.result.verification;
  assert.equal(check.state, 'effect_size_not_confirmed');
  assert.equal(check.materialityPercent, 9);
  assert.ok(check.upperPercent > -9 && check.upperPercent < -8.99);
});

test('default mode stamps approval with server wall time regardless of the fixture clock', async (t) => {
  const { run } = await launch(t);
  const c = await run({ stopAfter: 'uploaded' });
  const now = new Date();
  const year = now.getUTCFullYear();
  const claim = { ...c.plan.claims[0], preFrom: (year - 1) + '-01', preTo: year + '-01',
    postFrom: (year + 1) + '-01', postTo: (year + 2) + '-01', admitBy: (year + 2) + '-02-01',
    matchRationale: 'Wall-clock study on the synthetic offices.' };
  delete process.env.BALANCE_MEASUREMENT_DEMO;
  try {
    const uploaded = await c.commit(c.ops, '/evidence', fixtureInstrument(claim, now.toISOString().slice(0, 10), '-live-clock'));
    const approved = await c.commit(c.manager, c.measurementPath, { action: 'approve', evidenceIds: [uploaded.result.evidenceId] },
      c.reviewed.version);
    const { protocol } = approved.result;
    assert.equal(protocol.clockSource, 'server');
    assert.equal(protocol.approvedAt, protocol.approvedAtServer);
    assert.ok(Math.abs(Date.parse(protocol.approvedAt) - now.getTime()) < 60_000);
  } finally {
    process.env.BALANCE_MEASUREMENT_DEMO = '1';
  }
});
