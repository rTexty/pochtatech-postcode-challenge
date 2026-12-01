// Runnable HTTP example of the planning investment wave: offer, programme, written
// agreement, actual paired work verification, conditional tranche release.
// Everything after bootstrap runs through the public HTTP surface with a session
// cookie and CSRF header, against a fresh synthetic database.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/server.js';
import { exerciseMeasurement, grantFixtureAssignee } from '../src/measurement-fixture.js';
import { dataOf, login, mutate, rawRequest } from '../test/helpers.js';

const DEMO_NOW = '2026-01-01T00:00:00.000Z';
const PLANNING_ACCOUNTS = [
  ['u-regional-n', ['planning.read', 'planning.write', 'planning.approve', 'evidence.write']],
  ['u-checker-n', ['planning.read', 'planning.approve']],
  ['u-poster-n', ['planning.read', 'planning.approve']],
  ['u-ops-n', ['planning.read', 'planning.write']],
];

export function grantPlanning(db, { region = 'north' } = {}) {
  const insert = db.prepare(`INSERT OR IGNORE INTO grants(id,user_id,capability,scope_json,valid_from,created_at,seq)
    VALUES (?, ?, ?, ?, ?, ?, 0)`);
  for (const [userId, capabilities] of PLANNING_ACCOUNTS) {
    for (const capability of capabilities) {
      insert.run(`planning-example-${userId}-${capability}`, userId, capability,
        JSON.stringify({ region }), DEMO_NOW, DEMO_NOW);
    }
  }
}

function signedAgreementPdf() {
  const lines = ['%PDF-1.4', '1 0 obj', '<< /Type /Catalog /Pages 2 0 R >>', 'endobj',
    '2 0 obj', '<< /Type /Pages /Count 0 /Kids [] >>', 'endobj', 'trailer', '<< /Size 3 /Root 1 0 R >>', '%%EOF', ''];
  return Buffer.from(lines.join('\n')).toString('base64');
}

const PAIRS = [-16, -15, -14, -13, -12, -11, -11, -10, -9, -8, -7, -6]
  .map((effectPercent, index) => ({ month: `2026-${String(index + 1).padStart(2, '0')}`, effectPercent, baseline: 100 }));

function proposal(overrides = {}) {
  return {
    region: 'north', facilityId: 'N-TWIN', accountId: 'ACC-TWIN-W', resource: 'water',
    measure: 'leak-repair', contractor: 'aqua', title: 'Fixture leak repair', capexK: 450000,
    baselineAnnualK: 12000000, promisedEffectPercent: '10', teamMinutes: 120, mandatory: false,
    verificationPairs: 12, materialityPercent: '8', state: 'approved', ...overrides,
  };
}

export async function runPlanningWave({ port }) {
  process.env.BALANCE_MEASUREMENT_DEMO ??= '1';
  const [regional, checker, poster, ops] = await Promise.all(
    ['regional-n', 'checker-n', 'poster-n', 'ops-n'].map((name) => login(port, name)));
  const steps = [];
  const step = (name, detail) => { steps.push({ step: name, ...detail }); return detail; };
  const post = (auth, path, body, expectedVersion = 0) =>
    mutate(port, auth, path, body, expectedVersion);
  const read = (auth, path, body) =>
    rawRequest(port, 'POST', path, { cookie: auth.cookie, csrf: auth.csrf, body });

  const offer = dataOf(await post(regional, '/balance/planning/proposal-create', proposal()));
  const later = dataOf(await post(regional, '/balance/planning/proposal-create', proposal({
    facilityId: 'N-A', accountId: 'ACC-A-W', title: 'Fixture second wave repair', capexK: 900000,
    baselineAnnualK: 4000000, promisedEffectPercent: '8', teamMinutes: 80,
  })));
  step('offer', { proposalId: offer.entityId, version: offer.version, state: offer.result.state,
    expectedAnnualK: offer.result.expectedAnnualK, rho: offer.result.rho, rhoSource: offer.result.rhoSource });

  const portfolio = dataOf(await read(regional, '/balance/planning/portfolio',
    { region: 'north', budgetK: 2000000, teams: 1 }));
  step('compare', { selected: portfolio.selected.map((item) => item.proposalId),
    capexK: portfolio.totals.capexK, capacityMinutes: portfolio.capacityMinutes,
    deferred: portfolio.deferred.length });

  const program = dataOf(await post(regional, '/balance/planning/program-create', {
    region: 'north', title: 'Fixture investment wave', budgetK: 2000000, teams: 1, holdbackPercent: '30',
    horizonYears: 3, proposalIds: [offer.entityId, later.entityId],
    waves: [[offer.entityId], [later.entityId]],
  })).result;
  step('program', { programId: program.programId, waves: program.waves.map((wave) => ({
    wave: wave.wave, proposals: wave.proposalIds.length, holdbackK: wave.holdbackK, state: wave.state })) });

  const estimate = dataOf(await post(ops, '/balance/planning/program-verify', {
    programId: program.programId, proposalId: offer.entityId, pairs: PAIRS, materialityPercent: 8,
  })).result;
  step('estimate', { basis: estimate.basis, state: estimate.state,
    releaseEligible: estimate.releaseEligible, estimateAnnualK: estimate.estimateAnnualK });

  const estimateOnly = await post(poster, '/balance/planning/program-release', {
    programId: program.programId, proposalId: offer.entityId, reason: 'self-reported estimate only',
  });
  step('release-refused-by-estimate', { status: estimateOnly.status, code: estimateOnly.payload.error.code });

  const upload = await rawRequest(port, 'POST', '/evidence', {
    cookie: regional.cookie, csrf: regional.csrf,
    body: { operationId: `planning-example-agreement-${offer.entityId}`, expectedVersion: 0,
      parentKind: 'account', parentId: 'ACC-TWIN-W', kind: 'agreement', date: '2026-11-01',
      fileName: 'agreement.pdf', mime: 'application/pdf', base64: signedAgreementPdf(),
      signer: 'Сергей Мельников', documentRef: `planning-example/${offer.entityId}` },
  });
  const evidenceId = dataOf(upload).entityId;
  step('contract-document', { evidenceId });

  const agreement = dataOf(await post(regional, '/balance/planning/agreement-create', {
    programId: program.programId, proposalId: offer.entityId, approvedAmountK: 450000,
    holdbackPercent: '30', evidenceId,
  })).result;
  step('contract-drafted', { agreementId: agreement.agreementId, holdbackK: agreement.holdbackK,
    baseK: agreement.baseK, state: agreement.state });

  const approved = dataOf(await post(checker, '/balance/planning/agreement-approve', {
    agreementId: agreement.agreementId, reason: 'signed scoped contract',
  }, 1)).result;
  step('contract-approved', { agreementId: approved.agreementId, version: approved.version,
    approvedBy: approved.approvedBy });

  const measured = await exerciseMeasurement({ port, login, mutate, rawRequest, dataOf });
  const workState = measured.result.state;
  const workVerificationId = measured.detail?.verification?.id ?? null;
  step('actual-measurement', { workId: measured.workId, state: workState, workVerificationId });

  const bound = dataOf(await post(ops, '/balance/planning/program-bind-verification', {
    programId: program.programId, proposalId: offer.entityId, workId: measured.workId,
  })).result;
  step('verification-bound', { basis: bound.basis, state: bound.state, releaseEligible: bound.releaseEligible,
    realizedAnnualK: bound.realizedAnnualK, rho: bound.rho, rhoSamples: bound.rhoSamples });

  const creatorRelease = await post(regional, '/balance/planning/program-release', {
    programId: program.programId, proposalId: offer.entityId, reason: 'creator self-release',
  });
  step('release-refused-by-creator', { status: creatorRelease.status, code: creatorRelease.payload.error.code });

  const release = dataOf(await post(poster, '/balance/planning/program-release', {
    programId: program.programId, proposalId: offer.entityId, agreementVersion: approved.version,
    reason: 'independent release after frozen confirmed measurement',
  })).result;
  step('release', { releaseId: release.releaseId, amountK: release.amountK, agreementVersion: release.agreementVersion,
    workId: release.workId, approverId: release.approverId, verifierId: release.verifierId,
    waveReleasedK: release.waveReleasedK, waveState: release.waveState });

  const detail = dataOf(await read(checker, '/balance/planning/program-get', { programId: program.programId }));
  step('program-read', { waves: detail.waves.map((wave) => ({ wave: wave.wave, state: wave.state,
    releasedK: wave.releasedK, holdbackK: wave.holdbackK })),
    agreements: detail.agreements.length, releases: detail.releases.length,
    verifications: detail.verifications.map((row) => `${row.basis}:${row.state}`) });

  const afterRelease = dataOf(await read(regional, '/balance/planning/portfolio',
    { region: 'north', budgetK: 2000000, teams: 1 }));
  step('portfolio-after-release', {
    selected: afterRelease.selected.map((item) => item.proposalId),
    deferred: afterRelease.deferred.map((item) => ({ proposalId: item.proposalId, reason: item.reason })),
  });

  return { steps, proposalId: offer.entityId, programId: program.programId, releaseId: release.releaseId };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = mkdtempSync(join(tmpdir(), 'planning-example-'));
  const app = createApp({ dbFile: join(dir, 'planning-example.sqlite'), mode: 'demo', seedScale: 0 });
  try {
    grantPlanning(app.db);
    grantFixtureAssignee(app.db);
    await new Promise((resolve, reject) => app.server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const summary = await runPlanningWave({ port });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
    try { app.db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
}
