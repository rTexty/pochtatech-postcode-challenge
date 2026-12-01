import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { commandTx, openDatabase } from '../src/db.js';
import { verificationForWork } from '../src/verification.js';
import { canonicalize, operationFingerprint, requireMutationEnvelope } from '../src/util.js';
import { PLANNING_CAPABILITIES, PLANNING_OPERATIONS, migrate, run } from '../src/balance/planning.js';
import { measurementLadder, optimizePortfolio } from '../src/balance/planning-core.js';

const NOW = '2026-12-05T09:00:00.000Z';
const GRANT_SEQ = 1000;
let fixtureSeq = 0;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'planning-test-'));
  const app = createApp({ dbFile: path.join(dir, 'planning.sqlite'), seedScale: 0 });
  const db = app.db;
  migrate(db);
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const now = '2026-01-01T00:00:00.000Z';
  let index = 0;
  const grant = (userId, capability, scope) => {
    index += 1;
    db.prepare(`INSERT INTO grants(id,user_id,capability,scope_json,valid_from,valid_to,revoked_at,revoked_reason,
      created_by,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(`planning-grant-${GRANT_SEQ + index}`, userId, capability, JSON.stringify(scope), now, null, null, null, 'test', now, 100);
  };
  for (const user of ['u-regional-n', 'u-ops-n', 'u-maker-n']) {
    grant(user, 'planning.read', { region: 'north' });
    grant(user, 'planning.write', { region: 'north' });
  }
  grant('u-checker-n', 'planning.read', { region: 'north' });
  grant('u-checker-n', 'planning.approve', { region: 'north' });
  grant('u-regional-n', 'planning.approve', { region: 'north' });
  grant('u-ops-n', 'planning.approve', { region: 'north' });
  grant('u-employee-n', 'planning.read', { facilityId: 'N-03' });
  const user = (id) => db.prepare('SELECT * FROM users WHERE id=?').get(id);
  let operations = 0;
  const call = async (userId, operation, body = {}) => {
    const actor = user(userId);
    const command = (allowed, authorize, worker) => {
      requireMutationEnvelope(body, allowed);
      return commandTx(db, {
        operationId: body.operationId,
        fingerprint: operationFingerprint(`planning/${operation}`, canonicalize(body)),
        actorId: actor.id,
        authorize() { authorize(actor); },
      }, worker);
    };
    return run({ db, user: actor, operation, body, command, refresh: () => actor });
  };
  const nextOp = () => `planning-test-${++operations}-${Date.now()}`;
  return { app, db, grant, user, call, nextOp };
}

function proposalBody(overrides = {}) {
  return {
    region: 'north', facilityId: 'N-A', accountId: 'ACC-A-W', resource: 'water', measure: 'leak-repair',
    contractor: 'aqua', title: 'Leak repair', capexK: 450000, baselineAnnualK: 12000000,
    promisedEffectPercent: '10', teamMinutes: 120, mandatory: false, verificationPairs: 12,
    materialityPercent: '8', state: 'approved', ...overrides,
  };
}

function proposalRow(db, id) {
  return db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(id);
}

function addAgreementEvidence(db, proposal, { reviewedBy = 'u-checker-n', signer = 'Сергей Мельников', scopeOverride = null } = {}) {
  fixtureSeq += 1;
  const id = `ev-agreement-${fixtureSeq}`;
  const scope = scopeOverride ?? {
    region: proposal.region,
    facilityId: proposal.facility_id,
    ...(proposal.account_id ? { accountId: proposal.account_id } : {}),
  };
  const parentKind = proposal.account_id ? 'account' : 'facility';
  const parentId = proposal.account_id ?? proposal.facility_id;
  db.prepare(`INSERT INTO evidence(id,parent_kind,parent_id,kind,date,file_name,mime,bytes,digest,signer,
    document_ref,scope_json,claims_json,reviewed_by,reviewed_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, parentKind, parentId, 'agreement', '2026-11-01', 'agreement.pdf', 'application/pdf',
    Buffer.from('signed agreement'), `digest-${id}`, signer, id, JSON.stringify(scope), '[]',
    reviewedBy, reviewedBy ? '2026-11-02T00:00:00.000Z' : null, NOW,
  );
  return id;
}

function addWorkVerification(db, proposal, effectPercent, { reviewedBy = 'u-regional-n' } = {}) {
  fixtureSeq += 1;
  const workId = `work-verify-${fixtureSeq}`;
  const treatedMeterId = `m-verify-${fixtureSeq}-treated`;
  const controlMeterId = `m-verify-${fixtureSeq}-control`;
  const insertMeter = db.prepare(`INSERT INTO meters(id,facility_id,account_id,resource,register,unit,boundary,
    verification_due,state,version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  insertMeter.run(treatedMeterId, proposal.facility_id, proposal.account_id, proposal.resource, 'main', 'm3',
    'own', '2027-01-15', 'active', 1, NOW);
  insertMeter.run(controlMeterId, 'N-B', 'ACC-B-W', 'water', 'main', 'm3', 'own', '2027-01-15', 'active', 1, NOW);
  db.prepare(`INSERT INTO work(id,version,facility_id,type_version_id,equipment_id,case_id,team_id,assignee_id,
    scheduled_at,due_at,minutes,skill,mandatory_reason,custom_values_json,state,created_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    workId, 1, proposal.facility_id, 'cv-work-repair-1', null, null, 'team-north-1', 'u-ops-n',
    '2026-11-20T09:00:00.000Z', '2026-11-20T12:00:00.000Z', 60, 'plumbing', null, '{}', 'verified', NOW, 900 + fixtureSeq,
  );
  const evidenceId = `ev-work-${fixtureSeq}`;
  db.prepare(`INSERT INTO evidence(id,parent_kind,parent_id,kind,date,file_name,mime,bytes,digest,signer,
    document_ref,scope_json,claims_json,reviewed_by,reviewed_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    evidenceId, 'work', workId, 'verification_fixture', '2026-11-19', 'protocol.pdf', 'application/pdf',
    Buffer.from('frozen protocol'), `digest-${evidenceId}`, 'Марина Орлова', evidenceId,
    JSON.stringify({ region: proposal.region, facilityId: proposal.facility_id }), '[]',
    reviewedBy, '2026-11-19T12:00:00.000Z', NOW,
  );
  const protocol = {
    approvedAt: '2025-12-01', preFrom: '2025-01', preTo: '2026-01', postFrom: '2026-01', postTo: '2027-01',
    treatedMeterId, controlMeterId, serviceMinimum: 1, materialityPercent: 8, unit: 'm3',
  };
  const observations = Array.from({ length: 12 }, (_, i) => {
    const month = (year) => `${year}-${String(i + 1).padStart(2, '0')}`;
    const sample = (date, treated) => ({ id: `${workId}-${date}`, month: date, treated, control: 100,
      service: 1, exposure: 1, treatedMeterId, controlMeterId });
    return { pre: sample(month(2025), 100), post: sample(month(2026), 100 + effectPercent) };
  });
  db.prepare('INSERT INTO verification_protocols(work_id,evidence_id,protocol_json,observations_json) VALUES(?,?,?,?)')
    .run(workId, evidenceId, JSON.stringify(protocol), JSON.stringify(observations));
  const work = db.prepare('SELECT * FROM work WHERE id=?').get(workId);
  const { result } = verificationForWork(db, work);
  db.prepare(`INSERT INTO verifications(id,work_id,frozen_json,state,effect_mean,lower,upper,materiality,mde_json,
    reason,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    `ver-${workId}`, workId, JSON.stringify(protocol), result.state,
    result.effectMeanPercent === null ? null : String(result.effectMeanPercent),
    result.lowerPercent === null ? null : String(result.lowerPercent),
    result.upperPercent === null ? null : String(result.upperPercent),
    '8', JSON.stringify(result.mde), result.missing?.join('; ') || null, NOW, 900 + fixtureSeq,
  );
  db.prepare(`INSERT INTO work_events(id,work_id,action,actor_id,at,reason,evidence_json,details_json,seq)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    `we-${workId}`, workId, 'verify', 'u-ops-n', NOW, 'frozen protocol verified', JSON.stringify([evidenceId]), '{}',
    900 + fixtureSeq,
  );
  return { workId, evidenceId, protocol, result };
}

const PAIRS = [-16, -15, -14, -13, -12, -11, -11, -10, -9, -8, -7, -6]
  .map((effect, index) => ({ month: `2026-${String(index + 1).padStart(2, '0')}`, effectPercent: effect, baseline: 100 }));

test('portfolio core reserves mandatory work and respects budget and crew capacity', () => {
  const items = [
    { id: 'leak', capexK: 450000, expectedAnnualK: 1200000, teamMinutes: 120, mandatory: false },
    { id: 'automation', capexK: 18500000, expectedAnnualK: 7200000, teamMinutes: 480, mandatory: false },
    { id: 'verification', capexK: 2560000, expectedAnnualK: 120000, teamMinutes: 60, mandatory: true },
  ];
  const feasible = optimizePortfolio(items, { budgetK: 20000000, capacityMinutes: 240, horizonYears: 3 });
  assert.equal(feasible.feasible, true);
  assert.deepEqual(feasible.selected.map((item) => item.id), ['verification', 'leak']);
  assert.deepEqual(feasible.deferred, [{ id: 'automation', reason: 'budget_exhausted' }]);
  assert.equal(feasible.totals.capexK, 3010000);
  assert.equal(feasible.totals.expectedAnnualK, 1320000);
  assert.equal(feasible.totals.expectedNetK, 950000);
  assert.equal(feasible.totals.teamMinutes, 180);

  const overBudget = optimizePortfolio(items, { budgetK: 1000000, capacityMinutes: 240, horizonYears: 3 });
  assert.equal(overBudget.feasible, false);
  assert.deepEqual(overBudget.selected, []);
  assert.equal(overBudget.deficits.budgetK, 1560000);

  const noCrew = optimizePortfolio(items, { budgetK: 20000000, capacityMinutes: 30, horizonYears: 3 });
  assert.equal(noCrew.feasible, false);
  assert.equal(noCrew.deficits.capacityMinutes, 30);
});

test('portfolio operation uses persistent scoped proposals and rejects double counting', async (t) => {
  const { call, nextOp, db } = setup(t);
  const stronger = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0, ...proposalBody(),
  });
  const duplicate = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ promisedEffectPercent: '4', title: 'Weaker duplicate' }),
  });
  const automation = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ facilityId: 'N-B', accountId: 'ACC-B-W', measure: 'automation', contractor: 'hvac',
      title: 'Automation', capexK: 18500000, baselineAnnualK: 60000000, promisedEffectPercent: '12', teamMinutes: 480 }),
  });
  const mandatory = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ facilityId: 'N-14', accountId: 'ACC-14-W', measure: 'meter-verification', contractor: 'metrology',
      title: 'Verification', capexK: 2560000, baselineAnnualK: 12000000, promisedEffectPercent: '1', teamMinutes: 60, mandatory: true }),
  });

  const result = await call('u-regional-n', 'portfolio', { region: 'north', budgetK: 20000000, teams: 1, teamHoursPerMonth: 4 });
  const selectedIds = result.selected.map((item) => item.proposalId);
  assert.ok(selectedIds.includes(stronger.result.proposalId));
  assert.ok(!selectedIds.includes(duplicate.result.proposalId));
  assert.ok(selectedIds.includes(mandatory.result.proposalId));
  assert.equal(new Set(selectedIds).size, selectedIds.length);
  assert.equal(result.deferred.find((item) => item.proposalId === duplicate.result.proposalId).reason, 'duplicate_active_proposal');
  assert.equal(result.deferred.find((item) => item.proposalId === automation.result.proposalId).reason, 'budget_exhausted');
  assert.equal(result.totals.capexK, result.selected.reduce((sum, item) => sum + item.capexK, 0));

  db.prepare(`INSERT INTO planning_proposals(id,version,region,facility_id,account_id,resource,measure,contractor,title,
    capex_k,baseline_annual_k,promised_effect_percent,team_minutes,mandatory,required_skill,verification_pairs,
    materiality_percent,state,evidence_json,created_by,created_at,updated_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'pp-south-hidden', 1, 'south', 'S-01', null, 'electricity', 'south-measure', 'x', 'South',
    100000, 1000000, '10', 60, 0, 'x', 12, '8', 'approved', '[]', 'u-regional-n', NOW, NOW, 50,
  );
  const northOnly = await call('u-regional-n', 'portfolio', { region: 'north', budgetK: 20000000, teams: 4 });
  assert.ok(!northOnly.selected.some((item) => item.proposalId === 'pp-south-hidden'));

  const local = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ facilityId: 'N-03', accountId: 'ACC-N03-W', measure: 'local-repair', title: 'Local repair' }),
  });
  const facilityScoped = await call('u-employee-n', 'portfolio', { region: 'north', budgetK: 20000000, teams: 4 });
  assert.deepEqual(facilityScoped.selected.map((item) => item.proposalId), [local.result.proposalId]);

  const infeasible = await call('u-regional-n', 'portfolio', { region: 'north', budgetK: 100000, teams: 4 });
  assert.equal(infeasible.feasible, false);
  assert.ok(infeasible.deficits.budgetK > 0);
});

test('tariff scenario replays dated terms, splits price from physical and checks entitlement', async (t) => {
  const { call } = setup(t);
  const result = await call('u-regional-n', 'tariff', { accountId: 'OCT-1', alternativeId: 'tv-OCT-1-tariff-alt' });
  assert.equal(result.current.replayedK, 52000);
  assert.equal(result.alternative.replayedK, 41400);
  assert.equal(result.comparison.priceK, 10600);
  assert.equal(result.comparison.physicalK, 0);
  assert.equal(result.eligibilityGates[0].allowed, true);

  const boundary = await call('u-regional-n', 'tariff', {
    accountId: 'OCT-1',
    boundary: { appliedRateK: '344179', contractRateK: '276595', quantity: '1', vatRatePercent: '20' },
  });
  assert.equal(boundary.boundary.baseK, 67584);
  assert.equal(boundary.boundary.vatK, 13517);
  assert.equal(boundary.boundary.correctionK, 81101);

  const night = await call('u-regional-n', 'tariff', {
    accountId: 'OCT-1', nightShare: '0.12062', flatRate: '0.975', dayRate: '1.15', nightRate: '0.65',
  });
  assert.equal(night.night.breakEvenShare, '0.35');
  assert.ok(Math.abs(night.night.relativePercent - 11.763) < 0.01);

  await assert.rejects(call('u-regional-n', 'tariff', { accountId: 'OCT-1', alternativeId: 'missing' }),
    (error) => error.status === 404);
  await assert.rejects(call('u-ops-n', 'tariff', { accountId: 'OCT-1' }), (error) => error.status === 404);
});

test('measurement ladder reports minimum detectable effects honestly', () => {
  const ladder = measurementLadder({ effectPercent: 6.5 });
  const monthly = ladder.rows.find((row) => row.frequency === 'monthly');
  const weekly = ladder.rows.find((row) => row.frequency === 'weekly');
  assert.equal(monthly.mdsPercent, 9.15);
  assert.equal(monthly.detectable, false);
  assert.equal(weekly.mdsPercent, 4.4);
  assert.equal(weekly.detectable, true);
  assert.equal(ladder.recommendedFrequency, 'weekly');
});

test('self-reported pairs are estimates; release requires agreement, frozen work verification and independent approval', async (t) => {
  const { call, nextOp, db } = setup(t);
  const cheap = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0, ...proposalBody(),
  });
  const capital = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ facilityId: 'N-B', accountId: 'ACC-B-W', measure: 'automation', contractor: 'hvac',
      title: 'Automation', capexK: 18500000, baselineAnnualK: 60000000, promisedEffectPercent: '12', teamMinutes: 480 }),
  });
  const program = await call('u-regional-n', 'program-create', {
    operationId: nextOp(), expectedVersion: 0, region: 'north', title: 'Evidence committee', budgetK: 25000000,
    teams: 2, holdbackPercent: '30', proposalIds: [cheap.result.proposalId, capital.result.proposalId],
    waves: [[cheap.result.proposalId], [capital.result.proposalId]],
  });
  const programId = program.result.programId;
  assert.equal(program.result.totals.holdbackK, 5685000);

  const estimate = await call('u-ops-n', 'program-verify', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    pairs: PAIRS, materialityPercent: 8,
  });
  assert.equal(estimate.result.basis, 'self_reported_estimate');
  assert.equal(estimate.result.releaseEligible, false);
  assert.equal(estimate.result.rho, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_rho').get().n, 0);
  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    reason: 'estimate only',
  }), (error) => error.status === 409 && error.code === 'verification_not_bound');

  const cheapRow = proposalRow(db, cheap.result.proposalId);
  const agreementEvidence = addAgreementEvidence(db, cheapRow);
  const agreementOp = nextOp();
  const agreement = await call('u-regional-n', 'agreement-create', {
    operationId: agreementOp, expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    approvedAmountK: 450000, holdbackPercent: '30', evidenceId: agreementEvidence,
  });
  const agreementReplay = await call('u-regional-n', 'agreement-create', {
    operationId: agreementOp, expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    approvedAmountK: 450000, holdbackPercent: '30', evidenceId: agreementEvidence,
  });
  assert.deepEqual(agreementReplay.result, agreement.result);
  assert.equal(agreement.result.holdbackK, 135000);
  assert.equal(agreement.result.baseK, 315000);
  assert.equal(agreement.result.state, 'draft');
  const approved = await call('u-checker-n', 'agreement-approve', {
    operationId: nextOp(), expectedVersion: 1, agreementId: agreement.result.agreementId,
  });
  assert.equal(approved.result.state, 'approved');
  assert.equal(approved.result.version, 2);
  assert.equal(approved.result.approvedBy, 'u-checker-n');

  const work = addWorkVerification(db, cheapRow, -11);
  db.prepare('UPDATE verifications SET frozen_json=? WHERE work_id=?').run('{}', work.workId);
  await assert.rejects(call('u-ops-n', 'program-bind-verification', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId, workId: work.workId,
  }), (error) => error.status === 409 && error.code === 'verification_mismatch');
  db.prepare('UPDATE verifications SET frozen_json=? WHERE work_id=?').run(JSON.stringify(work.protocol), work.workId);
  const bindOp = nextOp();
  const bound = await call('u-ops-n', 'program-bind-verification', {
    operationId: bindOp, expectedVersion: 0, programId, proposalId: cheap.result.proposalId, workId: work.workId,
  });
  const bindReplay = await call('u-ops-n', 'program-bind-verification', {
    operationId: bindOp, expectedVersion: 0, programId, proposalId: cheap.result.proposalId, workId: work.workId,
  });
  assert.deepEqual(bindReplay.result, bound.result);
  assert.equal(bound.result.basis, 'work_verification');
  assert.equal(bound.result.state, 'confirmed');
  assert.equal(bound.result.releaseEligible, true);
  assert.equal(bound.result.rho, '1.1000');
  assert.equal(bound.result.rhoConfirmed, 1);
  assert.equal(bound.result.rhoFailed, 0);

  db.prepare('UPDATE planning_agreements SET holdback_k=? WHERE id=?').run(400000, agreement.result.agreementId);
  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    reason: 'bounded check',
  }), (error) => error.status === 409 && error.code === 'release_exceeds_wave_holdback');
  db.prepare('UPDATE planning_agreements SET holdback_k=?, approved_amount_k=? WHERE id=?')
    .run(500000, 600000, agreement.result.agreementId);
  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    reason: 'funded value check',
  }), (error) => error.status === 409 && error.code === 'release_exceeds_funded_value');
  db.prepare('UPDATE planning_agreements SET holdback_k=?, approved_amount_k=? WHERE id=?')
    .run(135000, 450000, agreement.result.agreementId);

  await assert.rejects(call('u-regional-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    reason: 'creator self-approval',
  }), (error) => error.status === 403 && error.code === 'independent_approval_required');
  await assert.rejects(call('u-ops-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    reason: 'verifier self-approval',
  }), (error) => error.status === 403 && error.code === 'independent_approval_required');

  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    agreementVersion: 1, reason: 'stale agreement version',
  }), (error) => error.status === 409 && error.code === 'agreement_version_mismatch');
  const releaseOp = nextOp();
  const release = await call('u-checker-n', 'program-release', {
    operationId: releaseOp, expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    agreementVersion: 2, reason: 'independent checker approved contract and frozen evidence',
  });
  assert.equal(release.result.amountK, 135000);
  assert.equal(release.result.agreementId, agreement.result.agreementId);
  assert.equal(release.result.agreementVersion, 2);
  assert.equal(release.result.workId, work.workId);
  assert.equal(release.result.workVerificationId, `ver-${work.workId}`);
  assert.equal(release.result.waveState, 'released');
  const replay = await call('u-checker-n', 'program-release', {
    operationId: releaseOp, expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    agreementVersion: 2, reason: 'independent checker approved contract and frozen evidence',
  });
  assert.deepEqual(replay.result, release.result);
  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId,
    reason: 'duplicate release',
  }), (error) => error.status === 409 && error.code === 'already_released');
  await assert.rejects(call('u-regional-n', 'proposal-freeze', {
    operationId: nextOp(), expectedVersion: 1, proposalId: cheap.result.proposalId, reason: 'late freeze',
  }), (error) => error.status === 409 && error.code === 'already_released');
  await assert.rejects(call('u-ops-n', 'program-bind-verification', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: cheap.result.proposalId, workId: work.workId,
  }), (error) => error.status === 409 && error.code === 'already_bound');

  const capitalRow = proposalRow(db, capital.result.proposalId);
  const failedWork = addWorkVerification(db, capitalRow, 2);
  const failed = await call('u-ops-n', 'program-bind-verification', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: capital.result.proposalId, workId: failedWork.workId,
  });
  assert.equal(failed.result.state, 'effect_size_not_confirmed');
  assert.equal(failed.result.releaseEligible, false);
  assert.equal(failed.result.realizedAnnualK, -1200000);
  assert.equal(failed.result.rho, '-0.1667');
  assert.equal(failed.result.rhoFailed, 1);
  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: capital.result.proposalId,
    reason: 'failed verification',
  }), (error) => error.status === 409 && error.code === 'verification_not_confirmed');

  const failedView = (await call('u-regional-n', 'proposals', { region: 'north' })).items
    .find((row) => row.proposalId === capital.result.proposalId);
  assert.equal(failedView.rho, '-0.1667');
  assert.ok(failedView.expectedAnnualK < 0);
  const unassigned = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ facilityId: 'N-14', accountId: 'ACC-14-W', measure: 'automation', contractor: 'hvac',
      title: 'Unassigned failed measure', capexK: 100000, baselineAnnualK: 60000000, promisedEffectPercent: '12' }),
  });
  const honest = await call('u-regional-n', 'portfolio', { region: 'north', budgetK: 20000000, teams: 4 });
  assert.ok(!honest.selected.some((row) => row.proposalId === unassigned.result.proposalId));
  assert.equal(honest.deferred.find((row) => row.proposalId === unassigned.result.proposalId).reason, 'nonpositive_net_benefit');

  const detail = await call('u-checker-n', 'program-get', { programId });
  assert.equal(detail.proposals.length, 2);
  assert.equal(detail.agreements.length, 1);
  assert.equal(detail.releases.length, 1);
  assert.equal(detail.verifications.filter((row) => row.basis === 'work_verification').length, 2);
  assert.equal(detail.releases[0].agreementVersion, 2);
});

test('agreement evidence, amounts and approval are validated and versioned', async (t) => {
  const { call, nextOp, db } = setup(t);
  const proposal = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0, ...proposalBody(),
  });
  const program = await call('u-regional-n', 'program-create', {
    operationId: nextOp(), expectedVersion: 0, region: 'north', title: 'Agreement checks', budgetK: 1000000,
    teams: 1, holdbackPercent: '30', proposalIds: [proposal.result.proposalId], waves: [[proposal.result.proposalId]],
  });
  const programId = program.result.programId;
  const row = proposalRow(db, proposal.result.proposalId);

  const wrongScope = addAgreementEvidence(db, row, { scopeOverride: { region: 'south', facilityId: 'N-A', accountId: 'ACC-A-W' } });
  await assert.rejects(call('u-regional-n', 'agreement-create', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: proposal.result.proposalId,
    approvedAmountK: 450000, holdbackPercent: '30', evidenceId: wrongScope,
  }), (error) => error.status === 422);

  const unsigned = addAgreementEvidence(db, row, { signer: null });
  await assert.rejects(call('u-regional-n', 'agreement-create', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: proposal.result.proposalId,
    approvedAmountK: 450000, holdbackPercent: '30', evidenceId: unsigned,
  }), (error) => error.status === 422);

  const evidenceId = addAgreementEvidence(db, row, { reviewedBy: null });
  await assert.rejects(call('u-regional-n', 'agreement-create', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: proposal.result.proposalId,
    approvedAmountK: 999999, holdbackPercent: '30', evidenceId,
  }), (error) => error.status === 422);
  await assert.rejects(call('u-regional-n', 'agreement-create', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: proposal.result.proposalId,
    approvedAmountK: 450000, holdbackPercent: '90', evidenceId,
  }), (error) => error.status === 422);

  const agreement = await call('u-regional-n', 'agreement-create', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: proposal.result.proposalId,
    approvedAmountK: 450000, holdbackPercent: '30', evidenceId,
  });
  assert.equal(agreement.result.state, 'draft');
  assert.equal(db.prepare('SELECT reviewed_by FROM evidence WHERE id=?').get(evidenceId).reviewed_by, null);
  db.prepare('UPDATE planning_agreements SET holdback_k=? WHERE id=?').run(400000, agreement.result.agreementId);
  await assert.rejects(call('u-checker-n', 'agreement-approve', {
    operationId: nextOp(), expectedVersion: 1, agreementId: agreement.result.agreementId,
  }), (error) => error.status === 409 && error.code === 'agreement_exceeds_wave_holdback');
  db.prepare('UPDATE planning_agreements SET holdback_k=? WHERE id=?').run(135000, agreement.result.agreementId);
  await assert.rejects(call('u-regional-n', 'agreement-approve', {
    operationId: nextOp(), expectedVersion: 1, agreementId: agreement.result.agreementId,
  }), (error) => error.status === 403 && error.code === 'independent_approval_required');
  const approved = await call('u-checker-n', 'agreement-approve', {
    operationId: nextOp(), expectedVersion: 1, agreementId: agreement.result.agreementId,
  });
  assert.equal(approved.result.state, 'approved');
  assert.equal(approved.result.version, 2);
  assert.equal(db.prepare('SELECT reviewed_by FROM evidence WHERE id=?').get(evidenceId).reviewed_by, 'u-checker-n');
  await assert.rejects(call('u-checker-n', 'agreement-approve', {
    operationId: nextOp(), expectedVersion: 2, agreementId: agreement.result.agreementId,
  }), (error) => error.status === 409);
  await assert.rejects(call('u-regional-n', 'agreement-create', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: proposal.result.proposalId,
    approvedAmountK: 450000, holdbackPercent: '30', evidenceId,
  }), (error) => error.status === 409 && error.code === 'agreement_exists');
});

test('rho is region-scoped, aggregates exact money and records failed interventions', async (t) => {
  const { call, nextOp, db } = setup(t);
  const p1 = await call('u-regional-n', 'proposal-create', { operationId: nextOp(), expectedVersion: 0, ...proposalBody() });
  const p2 = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ facilityId: 'N-B', accountId: 'ACC-B-W', title: 'Second leak' }),
  });
  const p3 = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ facilityId: 'N-14', accountId: 'ACC-14-W', title: 'Third leak' }),
  });
  const p4 = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ facilityId: 'N-03', accountId: 'ACC-N03-W', title: 'Unassigned leak' }),
  });
  db.prepare(`INSERT INTO planning_rho(region,measure,contractor,samples,confirmed,failed,promised_k,realized_k,
    rho,updated_at,seq) VALUES('south','leak-repair','aqua',1,1,0,1000000,500000,'0.5000',?,10)`).run(NOW);

  const before = await call('u-regional-n', 'proposals', { region: 'north' });
  assert.equal(before.items.find((row) => row.proposalId === p4.result.proposalId).rho, '1');
  assert.equal(before.items.find((row) => row.proposalId === p4.result.proposalId).rhoSource, 'no_history');

  const program = await call('u-regional-n', 'program-create', {
    operationId: nextOp(), expectedVersion: 0, region: 'north', title: 'Rho aggregation', budgetK: 2000000,
    teams: 2, holdbackPercent: '30', proposalIds: [p1.result.proposalId, p2.result.proposalId, p3.result.proposalId],
    waves: [[p1.result.proposalId], [p2.result.proposalId], [p3.result.proposalId]],
  });
  const programId = program.result.programId;
  const work1 = addWorkVerification(db, proposalRow(db, p1.result.proposalId), -11);
  await call('u-ops-n', 'program-bind-verification', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: p1.result.proposalId, workId: work1.workId,
  });
  const work2 = addWorkVerification(db, proposalRow(db, p2.result.proposalId), 2);
  await call('u-ops-n', 'program-bind-verification', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId: p2.result.proposalId, workId: work2.workId,
  });

  const north = db.prepare("SELECT * FROM planning_rho WHERE region='north' AND measure='leak-repair' AND contractor='aqua'").get();
  assert.equal(north.samples, 2);
  assert.equal(north.confirmed, 1);
  assert.equal(north.failed, 1);
  assert.equal(north.promised_k, 2400000);
  assert.equal(north.realized_k, 1080000);
  assert.equal(north.rho, '0.4500');
  const south = db.prepare("SELECT * FROM planning_rho WHERE region='south' AND measure='leak-repair' AND contractor='aqua'").get();
  assert.equal(south.rho, '0.5000');

  const after = await call('u-regional-n', 'proposals', { region: 'north' });
  assert.equal(after.items.find((row) => row.proposalId === p4.result.proposalId).rho, '0.4500');
  assert.equal(after.items.find((row) => row.proposalId === p4.result.proposalId).rhoSource, 'verified_history');
  const portfolio = await call('u-regional-n', 'portfolio', { region: 'north', budgetK: 20000000, teams: 4 });
  assert.deepEqual(portfolio.selected.map((row) => row.proposalId), [p4.result.proposalId]);
  assert.equal(portfolio.selected[0].rho, '0.4500');
  assert.equal(portfolio.selected[0].expectedAnnualK, 540000);
});

test('program updates cannot change pinned amounts; program read endpoints return saved records', async (t) => {
  const { call, nextOp, db } = setup(t);
  const proposal = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0, ...proposalBody(),
  });
  const program = await call('u-regional-n', 'program-create', {
    operationId: nextOp(), expectedVersion: 0, region: 'north', title: 'Pinned program', budgetK: 1000000,
    teams: 1, holdbackPercent: '30', proposalIds: [proposal.result.proposalId], waves: [[proposal.result.proposalId]],
  });
  const programId = program.result.programId;
  const list = await call('u-regional-n', 'programs', { region: 'north' });
  assert.ok(list.items.some((row) => row.programId === programId));
  const before = await call('u-regional-n', 'program-get', { programId });
  assert.equal(before.proposals.length, 1);
  assert.equal(before.pinned.waves[0].holdbackK, 135000);
  assert.equal(before.waves[0].holdbackK, 135000);

  await assert.rejects(call('u-regional-n', 'program-update', {
    operationId: nextOp(), expectedVersion: 1, programId, holdbackPercent: '50',
  }), (error) => error.status === 400);
  await assert.rejects(call('u-regional-n', 'program-update', {
    operationId: nextOp(), expectedVersion: 1, programId, budgetK: 2000000,
  }), (error) => error.status === 400);

  const updated = await call('u-regional-n', 'program-update', {
    operationId: nextOp(), expectedVersion: 1, programId, title: 'Renamed program', state: 'active',
  });
  assert.equal(updated.result.version, 2);
  assert.equal(updated.result.state, 'active');
  const after = await call('u-regional-n', 'program-get', { programId });
  assert.equal(after.title, 'Renamed program');
  assert.equal(after.waves[0].holdbackK, 135000);
  assert.equal(after.pinned.waves[0].holdbackK, 135000);

  db.prepare('UPDATE planning_waves SET holdback_k=999999 WHERE program_id=?').run(programId);
  await assert.rejects(call('u-regional-n', 'program-update', {
    operationId: nextOp(), expectedVersion: 2, programId, title: 'Tampered',
  }), (error) => error.status === 409 && error.code === 'pinned_financials_changed');
});

test('freezing capital conserves reserve and removes it from funding', async (t) => {
  const { call, nextOp } = setup(t);
  const proposal = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0, ...proposalBody({ capexK: 18500000 }),
  });
  const frozen = await call('u-regional-n', 'proposal-freeze', {
    operationId: nextOp(), expectedVersion: 1, proposalId: proposal.result.proposalId,
    reason: 'cheap repair restored baseline on the control window',
  });
  assert.equal(frozen.result.state, 'frozen');
  assert.equal(frozen.result.conservedReserveK, 18500000);
  const result = await call('u-regional-n', 'portfolio', { region: 'north', budgetK: 30000000, teams: 4 });
  assert.ok(!result.selected.some((item) => item.proposalId === proposal.result.proposalId));
  assert.equal(result.totals.conservedReserveK, 18500000);
});

test('proposal updates are versioned and approved economics are immutable', async (t) => {
  const { call, nextOp } = setup(t);
  const created = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0, ...proposalBody({ state: 'draft' }),
  });
  const updated = await call('u-regional-n', 'proposal-update', {
    operationId: nextOp(), expectedVersion: 1, proposalId: created.result.proposalId,
    capexK: 500000, state: 'approved', reason: 'procurement quote',
  });
  assert.equal(updated.result.version, 2);
  assert.equal(updated.result.capexK, 500000);
  await assert.rejects(call('u-regional-n', 'proposal-update', {
    operationId: nextOp(), expectedVersion: 2, proposalId: created.result.proposalId, capexK: 600000,
  }), (error) => error.status === 409);
});

test('scenario keeps winter sensitivity read-only and uses real heat facts', async (t) => {
  const { call, nextOp, db } = setup(t);
  await call('u-regional-n', 'proposal-create', { operationId: nextOp(), expectedVersion: 0, ...proposalBody() });
  const before = db.prepare('SELECT COUNT(*) AS n FROM planning_proposals').get().n;
  const scenario = await call('u-regional-n', 'scenario', {
    region: 'north', budgetK: 20000000, teams: 2,
    tariff: { accountId: 'OCT-1', alternativeId: 'tv-OCT-1-tariff-alt' },
    measurement: { effectPercent: 6.5 },
    winter: { deltaPercent: '-15', contractLimitK: 800000 },
  });
  assert.equal(scenario.tariff.comparison.priceK, 10600);
  assert.equal(scenario.ladder.rows.find((row) => row.frequency === 'monthly').mdsPercent, 9.15);
  assert.equal(scenario.winter.heatBaselineK, 700000);
  assert.equal(scenario.winter.stressedHeatK, 595000);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_proposals').get().n, before);
});

test('MPI cliff is priced only from supplied contractual assumptions', async (t) => {
  const { call } = setup(t);
  const priced = await call('u-regional-n', 'mpi', { region: 'north', asOf: '2027-01-20', penaltyPerDayK: 10000 });
  const overdue = priced.items.find((item) => item.meterId === 'm-14-water');
  assert.equal(overdue.overdueDays, 5);
  assert.equal(overdue.cliffK, 50000);
  const unpriced = await call('u-regional-n', 'mpi', { region: 'north', asOf: '2027-01-20' });
  assert.equal(unpriced.items.find((item) => item.meterId === 'm-14-water').cliffK, null);
});

test('portfolio can be invoked inside an outer read transaction (tool path)', async (t) => {
  const { db, call, nextOp } = setup(t);
  await call('u-regional-n', 'proposal-create', { operationId: nextOp(), expectedVersion: 0, ...proposalBody() });
  const { readTx } = await import('../src/db.js');
  const result = await readTx(db, () => call('u-regional-n', 'portfolio', { region: 'north', budgetK: 20000000, teams: 2 }));
  assert.equal(result.totals.count, 1);
});

test('release cannot be approved by the reviewed-evidence reviewer', async (t) => {
  const { call, nextOp, db } = setup(t);
  const proposal = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0, ...proposalBody(),
  });
  const program = await call('u-regional-n', 'program-create', {
    operationId: nextOp(), expectedVersion: 0, region: 'north', title: 'Evidence reviewer gate', budgetK: 1000000,
    teams: 1, holdbackPercent: '30', proposalIds: [proposal.result.proposalId], waves: [[proposal.result.proposalId]],
  });
  const row = proposalRow(db, proposal.result.proposalId);
  const evidenceId = addAgreementEvidence(db, row);
  const agreement = await call('u-regional-n', 'agreement-create', {
    operationId: nextOp(), expectedVersion: 0, programId: program.result.programId,
    proposalId: proposal.result.proposalId, approvedAmountK: 450000, holdbackPercent: '30', evidenceId,
  });
  await call('u-checker-n', 'agreement-approve', {
    operationId: nextOp(), expectedVersion: 1, agreementId: agreement.result.agreementId,
  });
  const work = addWorkVerification(db, row, -11, { reviewedBy: 'u-checker-n' });
  await call('u-ops-n', 'program-bind-verification', {
    operationId: nextOp(), expectedVersion: 0, programId: program.result.programId,
    proposalId: proposal.result.proposalId, workId: work.workId,
  });
  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId: program.result.programId,
    proposalId: proposal.result.proposalId, reason: 'evidence reviewer self-release',
  }), (error) => error.status === 403 && error.code === 'independent_approval_required');
});

test('migrate upgrades a legacy non-regional rho without mixing history', () => {
  const db = openDatabase(':memory:');
  db.exec(`CREATE TABLE planning_rho (
    measure TEXT NOT NULL, contractor TEXT NOT NULL, samples INTEGER NOT NULL, promised_k INTEGER NOT NULL,
    realized_k INTEGER NOT NULL, rho TEXT NOT NULL, updated_at TEXT NOT NULL, seq INTEGER NOT NULL,
    PRIMARY KEY(measure, contractor)) STRICT;
    INSERT INTO planning_rho VALUES('leak-repair','aqua',1,1000000,500000,'0.5000','2026-01-01',1);
    CREATE TABLE planning_verifications (
      id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, program_id TEXT NOT NULL, wave INTEGER NOT NULL,
      state TEXT NOT NULL, effect_mean_percent TEXT, lower_percent TEXT, upper_percent TEXT,
      materiality_percent TEXT NOT NULL, mds_json TEXT NOT NULL, pairs_json TEXT NOT NULL,
      confounded INTEGER NOT NULL, actor_id TEXT NOT NULL, created_at TEXT NOT NULL, seq INTEGER NOT NULL,
      UNIQUE(proposal_id)) STRICT;`);
  migrate(db);
  const columns = db.prepare('PRAGMA table_info(planning_rho)').all().map((row) => row.name);
  assert.ok(columns.includes('region'));
  assert.ok(columns.includes('confirmed'));
  assert.ok(columns.includes('failed'));
  assert.ok(db.prepare("SELECT name FROM sqlite_schema WHERE name='planning_rho_legacy'").get());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_rho').get().n, 0);
  const verificationSchema = db.prepare("SELECT sql FROM sqlite_schema WHERE name='planning_verifications'").get().sql;
  assert.ok(!/UNIQUE\s*\(\s*proposal_id\s*\)/i.test(verificationSchema));
  assert.ok(verificationSchema.includes('work_verification_id'));
  db.close();
});

test('unknown operations and missing grants fail closed', async (t) => {
  const { call } = setup(t);
  await assert.rejects(call('u-regional-n', 'does-not-exist', {}), (error) => error.status === 404);
  await assert.rejects(call('u-hr-n', 'portfolio', { region: 'north', budgetK: 1, teams: 1 }),
    (error) => error.status === 403);
  await assert.rejects(call('u-regional-n', 'proposal-create', {
    operationId: 'bad-money', expectedVersion: 0, ...proposalBody({ capexK: 1.5 }),
  }), (error) => error.status === 422);
});

async function fundedProgram(t, { proposalOverrides = {}, programOverrides = {} } = {}) {
  const context = setup(t);
  const proposal = await context.call('u-regional-n', 'proposal-create', {
    operationId: context.nextOp(), expectedVersion: 0, ...proposalBody(proposalOverrides),
  });
  const program = await context.call('u-regional-n', 'program-create', {
    operationId: context.nextOp(), expectedVersion: 0, region: 'north', title: 'Gate program',
    budgetK: 2000000, teams: 1, holdbackPercent: '30',
    proposalIds: [proposal.result.proposalId], waves: [[proposal.result.proposalId]],
    ...programOverrides,
  });
  return { ...context, proposalId: proposal.result.proposalId, programId: program.result.programId,
    row: proposalRow(context.db, proposal.result.proposalId) };
}

async function approvedAgreement(context) {
  const evidenceId = addAgreementEvidence(context.db, context.row);
  const draft = await context.call('u-regional-n', 'agreement-create', {
    operationId: context.nextOp(), expectedVersion: 0, programId: context.programId,
    proposalId: context.proposalId, approvedAmountK: 450000, holdbackPercent: '30', evidenceId,
  });
  return { evidenceId, draft: draft.result };
}

async function confirmedBinding(context) {
  const work = addWorkVerification(context.db, context.row, -11);
  const bound = await context.call('u-ops-n', 'program-bind-verification', {
    operationId: context.nextOp(), expectedVersion: 0, programId: context.programId,
    proposalId: context.proposalId, workId: work.workId,
  });
  return { work, bound: bound.result };
}

test('release refuses a missing, drafted or unscoped written agreement', async (t) => {
  const context = await fundedProgram(t);
  const { call, nextOp, db, programId, proposalId } = context;
  const { work } = await confirmedBinding(context);

  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId, reason: 'no contract yet',
  }), (error) => error.status === 409 && error.code === 'agreement_required');

  const { evidenceId, draft } = await approvedAgreement(context);
  assert.equal(draft.state, 'draft');
  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId, reason: 'draft contract',
  }), (error) => error.status === 409 && error.code === 'agreement_not_approved');

  await call('u-checker-n', 'agreement-approve', {
    operationId: nextOp(), expectedVersion: 1, agreementId: draft.agreementId,
  });
  const agreementRelease = {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId, agreementVersion: 2,
    reason: 'approved contract, frozen evidence',
  };
  db.prepare('UPDATE planning_agreements SET facility_id=? WHERE id=?').run('N-B', draft.agreementId);
  await assert.rejects(call('u-checker-n', 'program-release', agreementRelease),
    (error) => error.status === 409 && error.code === 'agreement_scope_mismatch');
  db.prepare('UPDATE planning_agreements SET facility_id=? WHERE id=?').run(context.row.facility_id, draft.agreementId);

  db.prepare('UPDATE evidence SET reviewed_by=NULL, reviewed_at=NULL WHERE id=?').run(evidenceId);
  await assert.rejects(call('u-checker-n', 'program-release', agreementRelease),
    (error) => error.status === 422 && /independently reviewed/.test(error.message));
  db.prepare('UPDATE evidence SET reviewed_by=?, reviewed_at=? WHERE id=?')
    .run('u-checker-n', NOW, evidenceId);

  await assert.rejects(call('u-hr-n', 'program-release', agreementRelease),
    (error) => error.status === 403 && /missing grant/.test(error.message));
  context.grant('u-poster-n', 'planning.approve', { region: 'south' });
  await assert.rejects(call('u-poster-n', 'program-release', agreementRelease),
    (error) => error.status === 403 && /missing grant/.test(error.message));

  const released = await call('u-checker-n', 'program-release', agreementRelease);
  assert.equal(released.result.amountK, 135000);
  assert.equal(released.result.workId, work.workId);
  assert.equal(released.result.agreementVersion, 2);
});

test('release re-checks the frozen work verification against its frozen evidence', async (t) => {
  const context = await fundedProgram(t);
  const { call, nextOp, db, programId, proposalId } = context;
  const { work, bound } = await confirmedBinding(context);
  const { draft } = await approvedAgreement(context);
  await call('u-checker-n', 'agreement-approve', {
    operationId: nextOp(), expectedVersion: 1, agreementId: draft.agreementId,
  });
  const release = {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId, reason: 'frozen evidence release',
  };

  const decoy = addWorkVerification(db, context.row, -9);
  db.prepare('UPDATE planning_verifications SET work_verification_id=? WHERE id=?')
    .run(`ver-${decoy.workId}`, bound.verificationId);
  await assert.rejects(call('u-checker-n', 'program-release', release),
    (error) => error.status === 409 && error.code === 'verification_mismatch');
  db.prepare('UPDATE planning_verifications SET work_verification_id=? WHERE id=?')
    .run(`ver-${work.workId}`, bound.verificationId);

  const stored = db.prepare('SELECT observations_json, protocol_json FROM verification_protocols WHERE work_id=?')
    .get(work.workId);
  const observations = JSON.parse(stored.observations_json);
  observations[0].post.treated -= 40;
  db.prepare('UPDATE verification_protocols SET observations_json=? WHERE work_id=?')
    .run(JSON.stringify(observations), work.workId);
  await assert.rejects(call('u-checker-n', 'program-release', release),
    (error) => error.status === 409 && error.code === 'verification_mismatch');
  db.prepare('UPDATE verification_protocols SET observations_json=? WHERE work_id=?')
    .run(stored.observations_json, work.workId);

  db.prepare('UPDATE verification_protocols SET protocol_json=? WHERE work_id=?')
    .run(JSON.stringify({ ...JSON.parse(stored.protocol_json), materialityPercent: 4 }), work.workId);
  await assert.rejects(call('u-checker-n', 'program-release', release),
    (error) => error.status === 409 && error.code === 'verification_mismatch');
  db.prepare('UPDATE verification_protocols SET protocol_json=? WHERE work_id=?')
    .run(stored.protocol_json, work.workId);

  db.prepare('UPDATE evidence SET reviewed_by=NULL WHERE id=?').run(work.evidenceId);
  await assert.rejects(call('u-checker-n', 'program-release', release),
    (error) => error.status === 409 && error.code === 'verification_mismatch');
  db.prepare('UPDATE evidence SET reviewed_by=? WHERE id=?').run('u-regional-n', work.evidenceId);

  const released = await call('u-checker-n', 'program-release', release);
  assert.equal(released.result.waveState, 'released');
});

test('a program proposal without any verification cannot be released', async (t) => {
  const context = await fundedProgram(t);
  const { call, nextOp, db, programId, proposalId } = context;
  const { draft } = await approvedAgreement(context);
  await call('u-checker-n', 'agreement-approve', {
    operationId: nextOp(), expectedVersion: 1, agreementId: draft.agreementId,
  });
  await call('u-ops-n', 'program-verify', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId, pairs: PAIRS, materialityPercent: 8,
  });
  db.prepare('DELETE FROM planning_verifications WHERE proposal_id=?').run(proposalId);
  await assert.rejects(call('u-checker-n', 'program-release', {
    operationId: nextOp(), expectedVersion: 0, programId, proposalId, reason: 'nothing measured',
  }), (error) => error.status === 409 && error.code === 'verification_required');
});

test('independent release excludes the program creator and the frozen verifier', async (t) => {
  const context = setup(t);
  for (const capability of ['planning.read', 'planning.write', 'planning.approve']) {
    context.grant('u-manager-n', capability, { region: 'north' });
  }
  const proposal = await context.call('u-regional-n', 'proposal-create', {
    operationId: context.nextOp(), expectedVersion: 0, ...proposalBody(),
  });
  const proposalId = proposal.result.proposalId;
  const program = await context.call('u-manager-n', 'program-create', {
    operationId: context.nextOp(), expectedVersion: 0, region: 'north', title: 'Two hands program',
    budgetK: 2000000, teams: 1, holdbackPercent: '30', proposalIds: [proposalId], waves: [[proposalId]],
  });
  const programId = program.result.programId;
  const row = proposalRow(context.db, proposalId);
  const work = addWorkVerification(context.db, row, -11);
  context.db.prepare("UPDATE work_events SET actor_id='u-maker-n' WHERE work_id=? AND action='verify'")
    .run(work.workId);
  await context.call('u-ops-n', 'program-bind-verification', {
    operationId: context.nextOp(), expectedVersion: 0, programId, proposalId, workId: work.workId,
  });
  const { draft } = await approvedAgreement({ ...context, row, programId, proposalId });
  await context.call('u-checker-n', 'agreement-approve', {
    operationId: context.nextOp(), expectedVersion: 1, agreementId: draft.agreementId,
  });
  context.grant('u-maker-n', 'planning.approve', { region: 'north' });
  const release = {
    operationId: context.nextOp(), expectedVersion: 0, programId, proposalId, reason: 'independent release',
  };

  await assert.rejects(context.call('u-regional-n', 'program-release', release),
    (error) => error.status === 403 && error.code === 'independent_approval_required');
  await assert.rejects(context.call('u-manager-n', 'program-release', release),
    (error) => error.status === 403 && error.code === 'independent_approval_required');
  await assert.rejects(context.call('u-ops-n', 'program-release', release),
    (error) => error.status === 403 && error.code === 'independent_approval_required');
  await assert.rejects(context.call('u-maker-n', 'program-release', release),
    (error) => error.status === 403 && error.code === 'independent_approval_required');
  const released = await context.call('u-checker-n', 'program-release', release);
  assert.equal(released.result.verifierId, 'u-maker-n');
  assert.equal(released.result.binderId, 'u-ops-n');
});

test('rho history stays regional and separates measure and contractor', async (t) => {
  const context = setup(t);
  const { call, nextOp, db, grant } = context;
  db.prepare(`INSERT INTO users(id,login,name,role,password_hash,salt,region,created_at)
    VALUES('u-regional-s','regional-s','Юлия Северова','regional','-','-','south',?)`).run(NOW);
  grant('u-regional-s', 'planning.read', { region: 'south' });
  grant('u-regional-s', 'planning.write', { region: 'south' });

  const north = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0, ...proposalBody(),
  });
  const south = await call('u-regional-s', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ region: 'south', facilityId: 'S-01', accountId: null, contractor: 'aqua' }),
  });
  const northProgram = await call('u-regional-n', 'program-create', {
    operationId: nextOp(), expectedVersion: 0, region: 'north', title: 'North rho', budgetK: 1000000,
    teams: 1, holdbackPercent: '30', proposalIds: [north.result.proposalId], waves: [[north.result.proposalId]],
  });
  const southProgram = await call('u-regional-s', 'program-create', {
    operationId: nextOp(), expectedVersion: 0, region: 'south', title: 'South rho', budgetK: 1000000,
    teams: 1, holdbackPercent: '30', proposalIds: [south.result.proposalId], waves: [[south.result.proposalId]],
  });

  const northWork = addWorkVerification(db, proposalRow(db, north.result.proposalId), -11);
  await call('u-ops-n', 'program-bind-verification', {
    operationId: nextOp(), expectedVersion: 0, programId: northProgram.result.programId,
    proposalId: north.result.proposalId, workId: northWork.workId,
  });
  const southWork = addWorkVerification(db, proposalRow(db, south.result.proposalId), -16);
  await call('u-regional-s', 'program-bind-verification', {
    operationId: nextOp(), expectedVersion: 0, programId: southProgram.result.programId,
    proposalId: south.result.proposalId, workId: southWork.workId,
  });

  const rows = db.prepare('SELECT * FROM planning_rho ORDER BY region, contractor, measure').all();
  assert.deepEqual(rows.map((row) => [row.region, row.contractor, row.measure, row.rho]),
    [['north', 'aqua', 'leak-repair', '1.1000'], ['south', 'aqua', 'leak-repair', '1.6000']]);
  const northView = (await call('u-regional-n', 'proposals', { region: 'north' })).items
    .find((item) => item.proposalId === north.result.proposalId);
  const southView = (await call('u-regional-s', 'proposals', { region: 'south' })).items
    .find((item) => item.proposalId === south.result.proposalId);
  assert.equal(northView.rho, '1.1000');
  assert.equal(southView.rho, '1.6000');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_rho').get().n, 2);

  const other = await call('u-regional-n', 'proposal-create', {
    operationId: nextOp(), expectedVersion: 0,
    ...proposalBody({ facilityId: 'N-B', accountId: 'ACC-B-W', contractor: 'other-aqua', title: 'Other contractor' }),
  });
  const otherRow = (await call('u-regional-n', 'proposals', { region: 'north' })).items
    .find((item) => item.proposalId === other.result.proposalId);
  assert.equal(otherRow.rho, '1');
  assert.equal(otherRow.rhoSource, 'no_history');
  const southOutOfReach = await call('u-regional-n', 'portfolio', { region: 'south', budgetK: 1000, teams: 1 })
    .then(() => null, (error) => error);
  assert.equal(southOutOfReach.status, 403);
});

test('documented operations, capabilities and modules match the stream', async () => {
  const raw = fs.readFileSync(new URL('../docs/balance/planning.json', import.meta.url), 'utf8');
  const doc = JSON.parse(raw);
  assert.deepEqual(doc.operations.map((operation) => operation.name).sort(), [...PLANNING_OPERATIONS].sort());
  assert.deepEqual(doc.capabilities.map((capability) => capability.name).sort(), [...PLANNING_CAPABILITIES].sort());
  assert.equal(doc.contract.module, 'src/balance/planning.js');
  assert.ok(Array.isArray(doc.contract.modules) && doc.contract.modules.length >= 8);
  for (const entry of doc.contract.modules) {
    const file = entry.split(' — ')[0];
    assert.ok(fs.existsSync(new URL('../' + file, import.meta.url)), file);
  }
  const release = doc.operations.find((operation) => operation.name === 'program-release');
  const codes = release.errors.map((error) => error.code);
  for (const code of ['verification_required', 'verification_not_bound', 'verification_not_confirmed',
    'verification_mismatch', 'agreement_required', 'agreement_not_approved', 'agreement_scope_mismatch',
    'independent_approval_required', 'already_released', 'release_exceeds_wave_holdback']) {
    assert.ok(codes.includes(code), code);
  }
});
