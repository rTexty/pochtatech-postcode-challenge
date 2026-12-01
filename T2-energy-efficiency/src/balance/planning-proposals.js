import { parseJson } from '../db.js';
import { assertExpectedVersion } from '../services.js';
import {
  assertSafeMoney,
  clampLimit,
  cmpDecimal,
  conflictError,
  decimalFromInt,
  decimalToString,
  notFoundError,
  parseDecimal,
  randomId,
  requireInteger,
  requireKeys,
  requireMutationEnvelope,
  requireNonEmptyString,
  validationError,
} from '../util.js';
import {
  PROPOSAL_STATES,
  READ_ENVELOPE,
  evidenceIdsInput,
  proposalView,
  requirePlanning,
  requireRegionPlanning,
  scopeOfProposal,
  scopedProposals,
} from './planning-context.js';

export function validateProposalInput(db, body) {
  const region = requireNonEmptyString(body.region, 'region', 40);
  const facility = db.prepare('SELECT * FROM facilities WHERE id=?').get(body.facilityId);
  if (!facility) throw notFoundError('unknown facility');
  if (facility.region !== region) throw validationError('region', 'facility is outside the declared region');
  let account = null;
  if (body.accountId !== undefined && body.accountId !== null) {
    account = db.prepare('SELECT * FROM accounts WHERE id=?').get(body.accountId);
    if (!account) throw notFoundError('unknown account');
    if (account.facility_id !== facility.id) throw validationError('accountId', 'account is outside the facility');
    if (body.resource && body.resource !== account.resource) throw validationError('resource', 'resource differs from the account');
  }
  const resource = requireNonEmptyString(body.resource ?? account?.resource, 'resource', 40);
  const measure = requireNonEmptyString(body.measure, 'measure', 80);
  const contractor = requireNonEmptyString(body.contractor ?? 'unassigned', 'contractor', 120);
  const title = requireNonEmptyString(body.title ?? measure, 'title', 200);
  const capexK = assertSafeMoney(requireInteger(body.capexK, 'capexK', { min: 0 }));
  const baselineAnnualK = assertSafeMoney(requireInteger(body.baselineAnnualK, 'baselineAnnualK', { min: 0 }));
  const promised = parseDecimal(String(body.promisedEffectPercent), 'promisedEffectPercent');
  if (promised.num <= 0n || cmpDecimal(promised, decimalFromInt(100)) > 0) {
    throw validationError('promisedEffectPercent', 'must be in (0,100]');
  }
  const materiality = parseDecimal(String(body.materialityPercent ?? '8'), 'materialityPercent');
  if (materiality.num <= 0n || cmpDecimal(materiality, decimalFromInt(100)) > 0) {
    throw validationError('materialityPercent', 'must be in (0,100]');
  }
  if (body.mandatory !== undefined && typeof body.mandatory !== 'boolean') throw validationError('mandatory', 'expected boolean');
  const teamMinutes = requireInteger(body.teamMinutes, 'teamMinutes', { min: 1 });
  const verificationPairs = requireInteger(body.verificationPairs ?? 12, 'verificationPairs', { min: 1, max: 120 });
  const requiredSkill = requireNonEmptyString(body.requiredSkill ?? measure, 'requiredSkill', 80);
  const state = body.state ?? 'draft';
  if (!['draft', 'approved'].includes(state)) throw validationError('state', 'create state must be draft or approved');
  const evidenceIds = body.evidenceIds ?? [];
  if (!Array.isArray(evidenceIds) || evidenceIds.some((id) => typeof id !== 'string' || !id)) {
    throw validationError('evidenceIds', 'expected an array of evidence ids');
  }
  return {
    region,
    facilityId: facility.id,
    accountId: account?.id ?? null,
    resource,
    measure,
    contractor,
    title,
    capexK,
    baselineAnnualK,
    promisedEffectPercent: decimalToString(promised),
    teamMinutes,
    mandatory: body.mandatory === true,
    requiredSkill,
    verificationPairs,
    materialityPercent: decimalToString(materiality),
    state,
    evidenceIds: [...new Set(evidenceIds)].sort(),
  };
}

export function createProposal({ db, user, body, command }) {
  const allowed = ['region', 'facilityId', 'accountId', 'resource', 'measure', 'contractor', 'title',
    'capexK', 'baselineAnnualK', 'promisedEffectPercent', 'teamMinutes', 'mandatory', 'requiredSkill',
    'verificationPairs', 'materialityPercent', 'state', 'evidenceIds'];
  requireMutationEnvelope(body, allowed);
  const input = validateProposalInput(db, body);
  const scope = { region: input.region, facilityId: input.facilityId, accountId: input.accountId, resource: input.resource };
  return command(allowed, (liveUser) => {
    validateProposalInput(db, body);
    requirePlanning(db, liveUser, 'planning.write', scope);
  }, (ctx) => {
    const id = randomId('pp');
    const version = 1;
    db.prepare(`INSERT INTO planning_proposals(id,version,region,facility_id,account_id,resource,measure,contractor,title,
      capex_k,baseline_annual_k,promised_effect_percent,team_minutes,mandatory,required_skill,verification_pairs,
      materiality_percent,state,evidence_json,created_by,created_at,updated_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, version, input.region, input.facilityId, input.accountId, input.resource, input.measure, input.contractor,
      input.title, input.capexK, input.baselineAnnualK, input.promisedEffectPercent, input.teamMinutes,
      input.mandatory ? 1 : 0, input.requiredSkill, input.verificationPairs, input.materialityPercent,
      input.state, JSON.stringify(input.evidenceIds), user.id, ctx.at, ctx.at, ctx.seq,
    );
    ctx.emit({ type: 'planning.proposal.created', entityId: id, entityVersion: version, actorId: user.id,
      grant: 'planning.write', scope, payload: { measure: input.measure, capexK: input.capexK, state: input.state } });
    const row = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(id);
    return { entityId: id, version, result: proposalView(db, row) };
  });
}

export function updateProposal({ db, user, body, command }) {
  const allowed = ['proposalId', 'capexK', 'baselineAnnualK', 'promisedEffectPercent', 'teamMinutes', 'mandatory',
    'title', 'contractor', 'requiredSkill', 'verificationPairs', 'materialityPercent', 'state', 'reason', 'evidenceIds'];
  requireMutationEnvelope(body, allowed);
  const proposalId = requireNonEmptyString(body.proposalId, 'proposalId', 160);
  const existing = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
  if (!existing) throw notFoundError('unknown proposal');
  const scope = scopeOfProposal(existing);
  return command(allowed, (liveUser) => {
    const fresh = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
    if (!fresh) throw notFoundError('unknown proposal');
    requirePlanning(db, liveUser, 'planning.write', scopeOfProposal(fresh));
  }, (ctx) => {
    const row = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
    assertExpectedVersion(row, body.expectedVersion);
    if (row.state === 'closed') throw conflictError('proposalId', 'closed proposal is immutable');
    const economics = ['capexK', 'baselineAnnualK', 'promisedEffectPercent', 'teamMinutes', 'mandatory'];
    if (row.state !== 'draft' && economics.some((key) => body[key] !== undefined)) {
      throw conflictError('proposalId', 'non-draft proposal economics are immutable; create a new proposal');
    }
    const state = body.state ?? row.state;
    if (!PROPOSAL_STATES.has(state)) throw validationError('state', 'unsupported proposal state');
    const transitions = { draft: ['draft', 'approved', 'closed'], approved: ['approved', 'closed'], frozen: ['frozen'], closed: [] };
    if (!transitions[row.state].includes(state)) throw validationError('state', `cannot move ${row.state} to ${state}`);
    const next = {
      capexK: body.capexK === undefined ? row.capex_k : assertSafeMoney(requireInteger(body.capexK, 'capexK', { min: 0 })),
      baselineAnnualK: body.baselineAnnualK === undefined ? row.baseline_annual_k
        : assertSafeMoney(requireInteger(body.baselineAnnualK, 'baselineAnnualK', { min: 0 })),
      promisedEffectPercent: body.promisedEffectPercent === undefined ? row.promised_effect_percent
        : decimalToString(parseDecimal(String(body.promisedEffectPercent), 'promisedEffectPercent')),
      teamMinutes: body.teamMinutes === undefined ? row.team_minutes
        : requireInteger(body.teamMinutes, 'teamMinutes', { min: 1 }),
      mandatory: body.mandatory === undefined ? row.mandatory === 1 : body.mandatory === true,
      title: body.title === undefined ? row.title : requireNonEmptyString(body.title, 'title', 200),
      contractor: body.contractor === undefined ? row.contractor : requireNonEmptyString(body.contractor, 'contractor', 120),
      requiredSkill: body.requiredSkill === undefined ? row.required_skill
        : requireNonEmptyString(body.requiredSkill, 'requiredSkill', 80),
      verificationPairs: body.verificationPairs === undefined ? row.verification_pairs
        : requireInteger(body.verificationPairs, 'verificationPairs', { min: 1, max: 120 }),
      materialityPercent: body.materialityPercent === undefined ? row.materiality_percent
        : decimalToString(parseDecimal(String(body.materialityPercent), 'materialityPercent')),
      evidenceIds: body.evidenceIds === undefined ? parseJson(row.evidence_json, []) : body.evidenceIds,
    };
    const promised = parseDecimal(next.promisedEffectPercent, 'promisedEffectPercent');
    if (promised.num <= 0n || cmpDecimal(promised, decimalFromInt(100)) > 0) throw validationError('promisedEffectPercent', 'must be in (0,100]');
    const materiality = parseDecimal(next.materialityPercent, 'materialityPercent');
    if (materiality.num <= 0n || cmpDecimal(materiality, decimalFromInt(100)) > 0) throw validationError('materialityPercent', 'must be in (0,100]');
    if (!Array.isArray(next.evidenceIds) || next.evidenceIds.some((id) => typeof id !== 'string' || !id)) {
      throw validationError('evidenceIds', 'expected an array of evidence ids');
    }
    const version = row.version + 1;
    db.prepare(`UPDATE planning_proposals SET version=?, capex_k=?, baseline_annual_k=?, promised_effect_percent=?,
      team_minutes=?, mandatory=?, title=?, contractor=?, required_skill=?, verification_pairs=?, materiality_percent=?,
      state=?, evidence_json=?, updated_at=?, seq=? WHERE id=?`).run(
      version, next.capexK, next.baselineAnnualK, next.promisedEffectPercent, next.teamMinutes, next.mandatory ? 1 : 0,
      next.title, next.contractor, next.requiredSkill, next.verificationPairs, next.materialityPercent, state,
      JSON.stringify([...new Set(next.evidenceIds)].sort()), ctx.at, ctx.seq, proposalId,
    );
    ctx.emit({ type: 'planning.proposal.updated', entityId: proposalId, entityVersion: version, actorId: user.id,
      grant: 'planning.write', scope, payload: { from: row.state, to: state, reason: body.reason ?? null } });
    const updated = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
    return { entityId: proposalId, version, result: proposalView(db, updated) };
  });
}

export function freezeProposal({ db, user, body, command }) {
  const allowed = ['proposalId', 'reason', 'evidenceIds'];
  requireMutationEnvelope(body, allowed);
  const proposalId = requireNonEmptyString(body.proposalId, 'proposalId', 160);
  const existing = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
  if (!existing) throw notFoundError('unknown proposal');
  const reason = requireNonEmptyString(body.reason, 'reason', 500);
  const evidenceIds = evidenceIdsInput(body);
  return command(allowed, (liveUser) => {
    const fresh = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
    if (!fresh) throw notFoundError('unknown proposal');
    requirePlanning(db, liveUser, 'planning.write', scopeOfProposal(fresh));
  }, (ctx) => {
    const row = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
    assertExpectedVersion(row, body.expectedVersion);
    if (row.state === 'frozen') throw conflictError('proposalId', 'proposal is already frozen', 'already_frozen');
    if (row.state === 'closed') throw conflictError('proposalId', 'closed proposal cannot be frozen');
    if (db.prepare('SELECT id FROM planning_releases WHERE proposal_id=?').get(proposalId)) {
      throw conflictError('proposalId', 'a released proposal cannot be frozen', 'already_released');
    }
    const version = row.version + 1;
    db.prepare('UPDATE planning_proposals SET state=?, version=?, updated_at=?, seq=? WHERE id=?')
      .run('frozen', version, ctx.at, ctx.seq, proposalId);
    ctx.emit({ type: 'planning.proposal.frozen', entityId: proposalId, entityVersion: version, actorId: user.id,
      grant: 'planning.write', scope: scopeOfProposal(row),
      payload: { reason, evidenceIds, conservedReserveK: row.capex_k } });
    return { entityId: proposalId, version, result: {
      proposalId, state: 'frozen', version, conservedReserveK: row.capex_k, reason,
    } };
  });
}

export function proposalList(db, user, body) {
  requireKeys(body, [...READ_ENVELOPE, 'region', 'state', 'resource', 'limit']);
  const region = body.region ?? user.region;
  requireNonEmptyString(region, 'region', 40);
  requireRegionPlanning(db, user, 'planning.read', region);
  const states = body.state ? [body.state] : [...PROPOSAL_STATES];
  for (const state of states) if (!PROPOSAL_STATES.has(state)) throw validationError('state', 'unsupported proposal state');
  const limit = clampLimit(body.limit, 100, 200);
  const all = scopedProposals(db, user, region, states)
    .filter((row) => !body.resource || row.resource === body.resource);
  return { region, items: all.slice(0, limit).map((row) => proposalView(db, row)), total: all.length };
}
