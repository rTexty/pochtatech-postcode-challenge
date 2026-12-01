import test from 'node:test';
import assert from 'node:assert/strict';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';
import { grantFixtureAssignee } from '../src/measurement-fixture.js';
import { grantPlanning, runPlanningWave } from '../scripts/planning-example.mjs';

function grant(app, userId, capability, scope) {
  app.db.prepare(`INSERT INTO grants(id,user_id,capability,scope_json,valid_from,valid_to,revoked_at,revoked_reason,
    created_by,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`http-${userId}-${capability}`, userId, capability, JSON.stringify(scope),
      '2026-01-01T00:00:00.000Z', null, null, null, 'test', '2026-01-01T00:00:00.000Z', 100);
}

function proposalBody(overrides = {}) {
  return {
    region: 'north', facilityId: 'N-A', accountId: 'ACC-A-W', resource: 'water', measure: 'leak-repair',
    contractor: 'aqua', title: 'Leak repair', capexK: 450000, baselineAnnualK: 12000000,
    promisedEffectPercent: '10', teamMinutes: 120, mandatory: false, verificationPairs: 12,
    materialityPercent: '8', state: 'approved', ...overrides,
  };
}

test('planning stream HTTP flow through the shared balance router', async (t) => {
  const { app, port } = await startTestApp(t);
  grant(app, 'u-regional-n', 'planning.read', { region: 'north' });
  grant(app, 'u-regional-n', 'planning.write', { region: 'north' });
  grant(app, 'u-regional-n', 'planning.approve', { region: 'north' });
  grant(app, 'u-checker-n', 'planning.read', { region: 'north' });
  grant(app, 'u-checker-n', 'planning.approve', { region: 'north' });
  const regional = await login(port, 'regional-n');
  const checker = await login(port, 'checker-n');

  const anonymous = await rawRequest(port, 'POST', '/balance/planning/portfolio', {
    body: { region: 'north', budgetK: 1000, teams: 1 },
  });
  assert.equal(anonymous.status, 401);

  const noCsrf = await rawRequest(port, 'POST', '/balance/planning/portfolio', {
    cookie: regional.cookie, body: { region: 'north', budgetK: 1000, teams: 1 },
  });
  assert.equal(noCsrf.status, 403);

  const unknownStream = await rawRequest(port, 'POST', '/balance/unknown/portfolio', {
    cookie: regional.cookie, csrf: regional.csrf, body: {},
  });
  assert.equal(unknownStream.status, 404);
  const unknownOperation = await rawRequest(port, 'POST', '/balance/planning/does-not-exist', {
    cookie: regional.cookie, csrf: regional.csrf, body: {},
  });
  assert.equal(unknownOperation.status, 404);

  const empty = await rawRequest(port, 'POST', '/balance/planning/portfolio', {
    cookie: regional.cookie, csrf: regional.csrf, body: { region: 'north', budgetK: 1000000, teams: 1 },
  });
  assert.equal(empty.status, 200);
  assert.equal(empty.payload.data.feasible, true);
  assert.deepEqual(empty.payload.data.selected, []);

  const createBody = proposalBody();
  const created = dataOf(await mutate(port, regional, '/balance/planning/proposal-create', createBody));
  assert.equal(created.version, 1);
  assert.equal(created.result.capexK, 450000);
  assert.equal(created.result.state, 'approved');

  const sameOperation = await rawRequest(port, 'POST', '/balance/planning/proposal-create', {
    cookie: regional.cookie, csrf: regional.csrf,
    body: { operationId: created.operationId, expectedVersion: 0, ...createBody },
  });
  assert.equal(sameOperation.status, 200);
  assert.deepEqual(sameOperation.payload.data, created);
  const conflicting = await rawRequest(port, 'POST', '/balance/planning/proposal-create', {
    cookie: regional.cookie, csrf: regional.csrf,
    body: { operationId: created.operationId, expectedVersion: 0, ...createBody, capexK: 999999 },
  });
  assert.equal(conflicting.status, 409);

  const forbidden = await mutate(port, checker, '/balance/planning/proposal-create', proposalBody());
  assert.equal(forbidden.status, 403);

  const portfolio = dataOf(await rawRequest(port, 'POST', '/balance/planning/portfolio', {
    cookie: regional.cookie, csrf: regional.csrf, body: { region: 'north', budgetK: 1000000, teams: 1 },
  }));
  assert.deepEqual(portfolio.selected.map((item) => item.proposalId), [created.entityId]);
  assert.equal(portfolio.totals.capexK, 450000);

  const programReceipt = dataOf(await mutate(port, regional, '/balance/planning/program-create', {
    region: 'north', title: 'HTTP program', budgetK: 1000000, teams: 1, holdbackPercent: '30',
    proposalIds: [created.entityId], waves: [[created.entityId]],
  }));
  const program = programReceipt.result;
  assert.equal(program.waves.length, 1);
  assert.equal(program.waves[0].holdbackK, 135000);
  const fetched = dataOf(await rawRequest(port, 'POST', '/balance/planning/program-get', {
    cookie: regional.cookie, csrf: regional.csrf, body: { programId: program.programId },
  }));
  assert.equal(fetched.programId, program.programId);
  assert.equal(fetched.proposals.length, 1);
  assert.equal(fetched.pinned.waves[0].holdbackK, 135000);
  const listed = dataOf(await rawRequest(port, 'POST', '/balance/planning/programs', {
    cookie: regional.cookie, csrf: regional.csrf, body: { region: 'north' },
  }));
  assert.ok(listed.items.some((item) => item.programId === program.programId));
  const renamed = dataOf(await mutate(port, regional, '/balance/planning/program-update', {
    programId: program.programId, title: 'Renamed over HTTP', state: 'active',
  }, 1));
  assert.equal(renamed.version, 2);
  assert.equal(renamed.result.waves[0].holdbackK, 135000);

  const estimate = dataOf(await mutate(port, regional, '/balance/planning/program-verify', {
    programId: program.programId, proposalId: created.entityId,
    pairs: [-16, -15, -14, -13, -12, -11, -11, -10, -9, -8, -7, -6]
      .map((effect, index) => ({ month: `2026-${String(index + 1).padStart(2, '0')}`, effectPercent: effect, baseline: 100 })),
    materialityPercent: 8,
  })).result;
  assert.equal(estimate.basis, 'self_reported_estimate');
  assert.equal(estimate.releaseEligible, false);
  const blocked = await mutate(port, checker, '/balance/planning/program-release', {
    programId: program.programId, proposalId: created.entityId, reason: 'estimate only',
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.payload.error.code, 'verification_not_bound');
});

test('full investment wave over HTTP: offer, contract, actual verification, independent release', async (t) => {
  const { app, port } = await startTestApp(t);
  grantPlanning(app.db);
  grantFixtureAssignee(app.db);
  const summary = await runPlanningWave({ port });
  const steps = Object.fromEntries(summary.steps.map(({ step, ...rest }) => [step, rest]));

  assert.equal(steps.offer.state, 'approved');
  assert.equal(steps.offer.expectedAnnualK, 1200000);
  assert.equal(steps.offer.rhoSource, 'no_history');
  assert.equal(steps.compare.selected.length, 2);
  assert.equal(steps.compare.capexK, 1350000);
  assert.deepEqual(steps.program.waves.map((wave) => wave.holdbackK), [135000, 270000]);
  assert.equal(steps.estimate.basis, 'self_reported_estimate');
  assert.equal(steps.estimate.releaseEligible, false);
  assert.deepEqual(steps['release-refused-by-estimate'], { status: 409, code: 'verification_not_bound' });
  assert.equal(steps['contract-drafted'].holdbackK, 135000);
  assert.equal(steps['contract-drafted'].baseK, 315000);
  assert.deepEqual(steps['contract-approved'], {
    agreementId: steps['contract-drafted'].agreementId, version: 2, approvedBy: 'u-checker-n',
  });
  assert.equal(steps['actual-measurement'].state, 'verified');
  assert.equal(steps['verification-bound'].state, 'confirmed');
  assert.equal(steps['verification-bound'].releaseEligible, true);
  assert.equal(steps['verification-bound'].realizedAnnualK, 1320000);
  assert.equal(steps['verification-bound'].rho, '1.1000');
  assert.deepEqual(steps['release-refused-by-creator'], { status: 403, code: 'independent_approval_required' });
  assert.equal(steps.release.amountK, 135000);
  assert.equal(steps.release.agreementVersion, 2);
  assert.equal(steps.release.approverId, 'u-poster-n');
  assert.equal(steps.release.verifierId, 'u-ops-n');
  assert.equal(steps.release.waveState, 'released');
  assert.deepEqual(steps['program-read'].waves, [
    { wave: 1, state: 'released', releasedK: 135000, holdbackK: 135000 },
    { wave: 2, state: 'planned', releasedK: 0, holdbackK: 270000 },
  ]);
  assert.equal(steps['program-read'].agreements, 1);
  assert.equal(steps['program-read'].releases, 1);
  assert.deepEqual(steps['program-read'].verifications,
    ['self_reported_estimate:confirmed', 'work_verification:confirmed']);
  assert.deepEqual(steps['portfolio-after-release'].selected, []);
  assert.deepEqual(steps['portfolio-after-release'].deferred.map((item) => item.reason).sort(),
    ['already_committed', 'already_released']);

  const stored = app.db.prepare('SELECT * FROM planning_releases WHERE id=?').get(summary.releaseId);
  assert.equal(stored.amount_k, 135000);
  assert.equal(stored.approver_id, 'u-poster-n');
  assert.equal(stored.verifier_id, 'u-ops-n');
  assert.equal(app.db.prepare("SELECT rho FROM planning_rho WHERE region='north' AND measure='leak-repair' AND contractor='aqua'").get().rho, '1.1000');
  const agreement = app.db.prepare('SELECT * FROM planning_agreements WHERE proposal_id=?').get(summary.proposalId);
  assert.equal(app.db.prepare('SELECT reviewed_by FROM evidence WHERE id=?').get(agreement.evidence_id).reviewed_by, 'u-checker-n');

  const poster = await login(port, 'poster-n');
  const checker = await login(port, 'checker-n');
  const hr = await login(port, 'hr-n');
  const replay = await rawRequest(port, 'POST', '/balance/planning/program-release', {
    cookie: poster.cookie, csrf: poster.csrf,
    body: { operationId: 'planning-example-second-release', expectedVersion: 0, programId: summary.programId,
      proposalId: summary.proposalId, reason: 'second tranche attempt' },
  });
  assert.equal(replay.status, 409);
  assert.equal(replay.payload.error.code, 'already_released');
  const unprivileged = await mutate(port, hr, '/balance/planning/program-release', {
    programId: summary.programId, proposalId: summary.proposalId, reason: 'no planning grant',
  });
  assert.equal(unprivileged.status, 403);
  const noCsrf = await rawRequest(port, 'POST', '/balance/planning/program-get', {
    cookie: checker.cookie, body: { programId: summary.programId },
  });
  assert.equal(noCsrf.status, 403);
  const detail = dataOf(await rawRequest(port, 'POST', '/balance/planning/program-get', {
    cookie: checker.cookie, csrf: checker.csrf, body: { programId: summary.programId },
  }));
  assert.equal(detail.releases[0].amountK, 135000);
  assert.equal(detail.proposals.find((row) => row.proposalId === summary.proposalId).rho, '1.1000');
});
