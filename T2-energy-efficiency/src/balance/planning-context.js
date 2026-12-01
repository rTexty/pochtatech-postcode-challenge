import { parseJson, readTx } from '../db.js';
import { activeGrants, hasCapability, requireCapability } from '../auth.js';
import { financeScope } from '../services.js';
import {
  decimalFromInt,
  divDecimal,
  exactMoneySum,
  forbiddenError,
  mulDecimal,
  notFoundError,
  parseDecimal,
  roundHalfUp,
  validationError,
} from '../util.js';
import { mulMoneyInt } from './planning-core.js';

export const PROPOSAL_STATES = new Set(['draft', 'approved', 'frozen', 'closed']);
export const READ_ENVELOPE = ['operationId', 'expectedVersion'];
export const FUNDABLE_STATES = ['draft', 'approved'];

export function withRead(db, callback) {
  try {
    return readTx(db, callback);
  } catch (error) {
    if (String(error?.message).includes('cannot start a transaction within a transaction')) return callback();
    throw error;
  }
}

export function scopeOfProposal(row) {
  return {
    region: row.region,
    facilityId: row.facility_id,
    accountId: row.account_id,
    resource: row.resource,
  };
}

export function accountContext(db, accountId) {
  const row = db.prepare(`SELECT accounts.*, facilities.region FROM accounts
    JOIN facilities ON facilities.id=accounts.facility_id WHERE accounts.id=?`).get(accountId);
  if (!row) throw notFoundError('unknown or out-of-scope account');
  return { ...row, region: row.region, account_id: row.id };
}

export function requireInvoiceMoneyRead(db, user, account) {
  const region = account.region ?? db.prepare('SELECT region FROM facilities WHERE id=?').get(account.facility_id)?.region;
  const ok = ['post', 'landlord'].every((payer) => hasCapability(db, user.id, 'accounts.read',
    financeScope({ ...account, account_id: account.id, region }, payer)));
  if (!ok) throw notFoundError('unknown invoice');
}

export function requirePlanning(db, user, capability, scope) {
  requireCapability(db, user, capability, scope);
}

export function requireRegionPlanning(db, user, capability, region) {
  const allowed = activeGrants(db, user.id).some((grant) => grant.capability === capability &&
    (grant.scope.region === undefined || grant.scope.region === region));
  if (!allowed) throw forbiddenError(`missing grant: ${capability}`);
}

export function evidenceIdsInput(body) {
  const ids = body.evidenceIds ?? [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id)) {
    throw validationError('evidenceIds', 'expected an array of evidence ids');
  }
  return [...new Set(ids)].sort();
}

export function rhoFor(db, region, measure, contractor) {
  const row = db.prepare('SELECT * FROM planning_rho WHERE region=? AND measure=? AND contractor=?')
    .get(region, measure, contractor);
  if (!row) return { rho: '1', source: 'no_history', samples: 0, confirmed: 0, failed: 0 };
  return { rho: row.rho, source: 'verified_history', samples: row.samples,
    confirmed: row.confirmed, failed: row.failed };
}

export function updateRho(db, { region, measure, contractor, engineeringK, realizedAnnualK, confirmed, at, seq }) {
  const prior = db.prepare('SELECT * FROM planning_rho WHERE region=? AND measure=? AND contractor=?')
    .get(region, measure, contractor);
  const samples = (prior?.samples ?? 0) + 1;
  const confirmedCount = (prior?.confirmed ?? 0) + (confirmed ? 1 : 0);
  const failedCount = (prior?.failed ?? 0) + (!confirmed || realizedAnnualK <= 0 ? 1 : 0);
  const promisedK = exactMoneySum([prior?.promised_k ?? 0, engineeringK]);
  const realizedK = exactMoneySum([prior?.realized_k ?? 0, realizedAnnualK]);
  const ratio = promisedK > 0 ? Math.max(-2, Math.min(2, realizedK / promisedK)) : 0;
  db.prepare(`INSERT INTO planning_rho(region,measure,contractor,samples,confirmed,failed,promised_k,realized_k,rho,updated_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(region,measure,contractor) DO UPDATE SET samples=excluded.samples,
    confirmed=excluded.confirmed, failed=excluded.failed, promised_k=excluded.promised_k, realized_k=excluded.realized_k,
    rho=excluded.rho, updated_at=excluded.updated_at, seq=excluded.seq`).run(
    region, measure, contractor, samples, confirmedCount, failedCount, promisedK, realizedK,
    ratio.toFixed(4), at, seq,
  );
  return { rho: ratio.toFixed(4), samples, confirmed: confirmedCount, failed: failedCount,
    promisedK, realizedK };
}

export function engineeringAnnualK(row) {
  return roundHalfUp(divDecimal(
    mulDecimal(decimalFromInt(row.baseline_annual_k), parseDecimal(row.promised_effect_percent)),
    decimalFromInt(100),
  ));
}

export function proposalView(db, row, { horizonYears = 3 } = {}) {
  const engineeringK = engineeringAnnualK(row);
  const rho = rhoFor(db, row.region, row.measure, row.contractor);
  const expectedK = roundHalfUp(mulDecimal(decimalFromInt(engineeringK), parseDecimal(rho.rho)));
  return {
    proposalId: row.id,
    version: row.version,
    region: row.region,
    facilityId: row.facility_id,
    accountId: row.account_id,
    resource: row.resource,
    measure: row.measure,
    contractor: row.contractor,
    title: row.title,
    capexK: row.capex_k,
    baselineAnnualK: row.baseline_annual_k,
    promisedEffectPercent: row.promised_effect_percent,
    engineeringAnnualK: engineeringK,
    rho: rho.rho,
    rhoSource: rho.source,
    rhoSamples: rho.samples,
    rhoConfirmed: rho.confirmed,
    rhoFailed: rho.failed,
    expectedAnnualK: expectedK,
    expectedNetK: exactMoneySum([mulMoneyInt(expectedK, horizonYears), -row.capex_k]),
    teamMinutes: row.team_minutes,
    mandatory: row.mandatory === 1,
    requiredSkill: row.required_skill,
    verificationPairs: row.verification_pairs,
    materialityPercent: row.materiality_percent,
    state: row.state,
    evidenceIds: parseJson(row.evidence_json, []),
    createdBy: row.created_by,
    updatedAt: row.updated_at,
  };
}

export function scopedProposals(db, user, region, states) {
  const placeholders = states.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM planning_proposals WHERE region=? AND state IN (${placeholders}) ORDER BY id`)
    .all(region, ...states)
    .filter((row) => hasCapability(db, user.id, 'planning.read', scopeOfProposal(row)));
}

export function releasedProposalIds(db) {
  return new Set(db.prepare('SELECT proposal_id FROM planning_releases').all().map((row) => row.proposal_id));
}

export function assignedProposalIds(db) {
  const ids = new Set();
  for (const wave of db.prepare('SELECT proposal_ids_json FROM planning_waves').all()) {
    for (const id of parseJson(wave.proposal_ids_json, [])) ids.add(id);
  }
  return ids;
}

export function waveForProposal(db, programId, proposalId) {
  return db.prepare('SELECT * FROM planning_waves WHERE program_id=? ORDER BY wave').all(programId)
    .find((wave) => parseJson(wave.proposal_ids_json, []).includes(proposalId)) ?? null;
}
