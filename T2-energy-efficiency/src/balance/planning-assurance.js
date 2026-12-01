import { parseJson } from '../db.js';
import { pairedVerification } from '../domain.js';
import { measurementNow, measurementRecord, verifyMeasurement } from '../measurement.js';
import { assertExpectedVersion } from '../services.js';
import { verificationForWork } from '../verification.js';
import {
  assertSafeMoney,
  cmpDecimal,
  conflictError,
  decimalFromInt,
  decimalToString,
  divDecimal,
  exactMoneySum,
  forbiddenError,
  mulDecimal,
  notFoundError,
  parseDecimal,
  randomId,
  requireInteger,
  requireMutationEnvelope,
  requireNonEmptyString,
  roundHalfUp,
  stableStringify,
  validationError,
} from '../util.js';
import {
  engineeringAnnualK,
  evidenceIdsInput,
  requirePlanning,
  scopeOfProposal,
  updateRho,
  waveForProposal,
} from './planning-context.js';

export function agreementView(row) {
  return {
    agreementId: row.id,
    version: row.version,
    programId: row.program_id,
    proposalId: row.proposal_id,
    region: row.region,
    facilityId: row.facility_id,
    accountId: row.account_id,
    resource: row.resource,
    approvedAmountK: row.approved_amount_k,
    holdbackPercent: row.holdback_percent,
    holdbackK: row.holdback_k,
    baseK: row.base_k,
    evidenceId: row.evidence_id,
    state: row.state,
    createdBy: row.created_by,
    approvedBy: row.approved_by,
    createdAt: row.created_at,
    approvedAt: row.approved_at,
  };
}

export function verificationView(row) {
  return {
    verificationId: row.id,
    proposalId: row.proposal_id,
    programId: row.program_id,
    wave: row.wave,
    basis: row.basis,
    state: row.state,
    effectMeanPercent: row.effect_mean_percent === null ? null : Number(row.effect_mean_percent),
    lowerPercent: row.lower_percent === null ? null : Number(row.lower_percent),
    upperPercent: row.upper_percent === null ? null : Number(row.upper_percent),
    materialityPercent: row.materiality_percent,
    workId: row.work_id,
    workVerificationId: row.work_verification_id,
    agreementId: row.agreement_id,
    releaseEligible: row.release_eligible === 1,
    realizedAnnualK: row.basis === 'work_verification' ? row.realized_annual_k : null,
    estimateAnnualK: row.basis === 'self_reported_estimate' ? row.realized_annual_k : null,
    actorId: row.actor_id,
    createdAt: row.created_at,
  };
}

export function releaseView(row) {
  return {
    releaseId: row.id,
    programId: row.program_id,
    proposalId: row.proposal_id,
    verificationId: row.verification_id,
    agreementId: row.agreement_id,
    agreementVersion: row.agreement_version,
    workId: row.work_id,
    workVerificationId: row.work_verification_id,
    amountK: row.amount_k,
    approverId: row.approver_id,
    verifierId: row.verifier_id,
    evidenceIds: parseJson(row.evidence_json, []),
    reason: row.reason,
    createdAt: row.created_at,
  };
}

export function validateAgreementEvidence(db, proposal, evidenceId, { requireReview = true } = {}) {
  const evidence = db.prepare('SELECT * FROM evidence WHERE id=?').get(evidenceId);
  if (!evidence) throw notFoundError('unknown agreement evidence');
  if (!['agreement', 'contract'].includes(evidence.kind)) {
    throw validationError('evidenceId', 'a written agreement or contract is required');
  }
  if (requireReview && !evidence.reviewed_by) {
    throw validationError('evidenceId', 'agreement evidence must be independently reviewed');
  }
  if (!evidence.signer) throw validationError('evidenceId', 'a signed agreement is required');
  const scope = parseJson(evidence.scope_json, {});
  if (scope.region !== proposal.region || scope.facilityId !== proposal.facility_id) {
    throw validationError('evidenceId', 'agreement evidence is outside the proposal scope');
  }
  if (proposal.account_id && scope.accountId !== proposal.account_id) {
    throw validationError('evidenceId', 'agreement evidence is outside the proposal account');
  }
  if (proposal.account_id) {
    if (evidence.parent_kind !== 'account' || evidence.parent_id !== proposal.account_id) {
      throw validationError('evidenceId', 'agreement evidence must be attached to the proposal account');
    }
  } else if (!['branch', 'facility'].includes(evidence.parent_kind) || evidence.parent_id !== proposal.facility_id) {
    throw validationError('evidenceId', 'agreement evidence must be attached to the proposal facility');
  }
  return evidence;
}

/**
 * Replays a frozen work verification from its own evidence.
 *
 * Two frozen protocol shapes exist in the product: the legacy work protocol and
 * the measurement instrument protocol. Each is replayed by the verifier that
 * produced it, so a stored confirmation is only trusted when the same evidence
 * reproduces it now.
 */
function replayWorkVerification(db, work, at) {
  const record = db.prepare('SELECT * FROM verification_protocols WHERE work_id=?').get(work.id);
  if (!record) return null;
  const measurement = measurementRecord(db, work.id);
  if (measurement?.protocol?.live === true) {
    return { protocol: measurement.protocol, result: verifyMeasurement(db, measurement, measurementNow({ at })) };
  }
  return verificationForWork(db, work);
}

export function loadWorkVerification(db, proposal, workId, at) {
  const work = db.prepare('SELECT * FROM work WHERE id=?').get(workId);
  if (!work) throw notFoundError('unknown work');
  if (work.facility_id !== proposal.facility_id) {
    throw validationError('workId', 'work is outside the proposal facility');
  }
  if (work.state !== 'verified') throw conflictError('workId', 'work must be in the verified state', 'work_not_verified');
  const stored = db.prepare('SELECT * FROM verifications WHERE work_id=? ORDER BY seq DESC LIMIT 1').get(work.id);
  if (!stored?.frozen_json) throw conflictError('workId', 'a frozen work verification is required', 'work_verification_required');
  const frozen = parseJson(stored.frozen_json, null);
  const recomputed = replayWorkVerification(db, work, at);
  if (!recomputed) throw conflictError('workId', 'a frozen verification protocol is required', 'work_verification_required');
  if (!frozen || !recomputed.protocol || stableStringify(frozen) !== stableStringify(recomputed.protocol)) {
    throw conflictError('workId', 'stored protocol does not match the frozen evidence', 'verification_mismatch');
  }
  if (recomputed.result.state !== stored.state) {
    throw conflictError('workId', 'stored verification does not match the frozen evidence', 'verification_mismatch');
  }
  if (stored.effect_mean !== null && recomputed.result.effectMeanPercent !== null &&
      Math.abs(Number(stored.effect_mean) - recomputed.result.effectMeanPercent) > 1e-9) {
    throw conflictError('workId', 'stored effect does not match the frozen evidence', 'verification_mismatch');
  }
  const record = db.prepare('SELECT * FROM verification_protocols WHERE work_id=?').get(work.id);
  const evidence = db.prepare("SELECT * FROM evidence WHERE id=? AND parent_kind='work' AND parent_id=?")
    .get(record.evidence_id, work.id);
  if (!evidence?.reviewed_by) {
    throw conflictError('workId', 'independently reviewed meter evidence is required', 'evidence_not_reviewed');
  }
  const protocol = recomputed.protocol;
  if (!protocol?.treatedMeterId || !protocol?.controlMeterId || protocol.treatedMeterId === protocol.controlMeterId) {
    throw conflictError('workId', 'independent treated and control meters are required', 'meter_evidence_required');
  }
  const treated = db.prepare('SELECT * FROM meters WHERE id=?').get(protocol.treatedMeterId);
  if (!treated || treated.facility_id !== proposal.facility_id || treated.resource !== proposal.resource ||
      (proposal.account_id && treated.account_id !== proposal.account_id)) {
    throw conflictError('workId', 'treated meter is outside the proposal scope', 'meter_evidence_required');
  }
  const control = db.prepare('SELECT * FROM meters WHERE id=?').get(protocol.controlMeterId);
  if (!control) throw conflictError('workId', 'control meter is missing', 'meter_evidence_required');
  const verifyEvent = db.prepare("SELECT * FROM work_events WHERE work_id=? AND action='verify' ORDER BY seq DESC, at DESC LIMIT 1")
    .get(work.id);
  return { work, stored, recomputed, evidence, protocol, treated, control, verifierId: verifyEvent?.actor_id ?? null };
}

export function refreshWaveState(db, programId, wave, seq) {
  const ids = parseJson(wave.proposal_ids_json, []);
  const bound = db.prepare(`SELECT proposal_id,state FROM planning_verifications
    WHERE program_id=? AND basis='work_verification'`).all(programId);
  const states = new Map(bound.map((row) => [row.proposal_id, row.state]));
  const relevant = ids.filter((id) => states.has(id));
  const allConfirmed = ids.length > 0 && ids.every((id) => states.get(id) === 'confirmed');
  const anyHeld = relevant.some((id) => states.get(id) !== 'confirmed');
  const state = wave.state === 'released' ? 'released' : allConfirmed ? 'verified'
    : anyHeld ? 'held' : relevant.length ? 'active' : (wave.state === 'held' ? 'held' : 'planned');
  if (state !== wave.state) db.prepare('UPDATE planning_waves SET state=?, seq=? WHERE id=?').run(state, seq, wave.id);
  return state;
}

export function programVerify({ db, user, body, command }) {
  const allowed = ['programId', 'proposalId', 'pairs', 'materialityPercent', 'confounded', 'serviceCurtailed',
    'dependent', 'evidenceIds', 'reason'];
  requireMutationEnvelope(body, allowed);
  const programId = requireNonEmptyString(body.programId, 'programId', 160);
  const proposalId = requireNonEmptyString(body.proposalId, 'proposalId', 160);
  const program = db.prepare('SELECT * FROM planning_programs WHERE id=?').get(programId);
  if (!program) throw notFoundError('unknown program');
  const proposal = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
  if (!proposal) throw notFoundError('unknown proposal');
  const wave = waveForProposal(db, programId, proposalId);
  if (!wave) throw notFoundError('proposal is not part of this program');
  if (!Array.isArray(body.pairs)) throw validationError('pairs', 'expected matched observation pairs');
  const evidenceIds = evidenceIdsInput(body);
  const materialityPercent = body.materialityPercent === undefined ? Number(proposal.materiality_percent)
    : Number(body.materialityPercent);
  const scope = scopeOfProposal(proposal);
  return command(allowed, (liveUser) => {
    requirePlanning(db, liveUser, 'planning.write', scope);
  }, (ctx) => {
    const result = pairedVerification(body.pairs, materialityPercent, {
      confounded: body.confounded === true,
      serviceCurtailed: body.serviceCurtailed === true,
      dependent: body.dependent === true,
    });
    const estimateEffectPercent = result.effectMeanPercent === null ? null
      : Number((-result.effectMeanPercent).toFixed(4));
    const estimateAnnualK = estimateEffectPercent === null ? null : roundHalfUp(divDecimal(
      mulDecimal(decimalFromInt(proposal.baseline_annual_k), parseDecimal(String(estimateEffectPercent))),
      decimalFromInt(100),
    ));
    const verificationId = randomId('pv');
    db.prepare(`INSERT INTO planning_verifications(id,proposal_id,program_id,wave,basis,state,effect_mean_percent,
      lower_percent,upper_percent,materiality_percent,mds_json,pairs_json,confounded,release_eligible,realized_annual_k,
      actor_id,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      verificationId, proposalId, programId, wave.wave, 'self_reported_estimate', result.state,
      result.effectMeanPercent === null ? null : String(result.effectMeanPercent),
      result.lowerPercent === null ? null : String(result.lowerPercent),
      result.upperPercent === null ? null : String(result.upperPercent),
      String(materialityPercent), JSON.stringify(result.mde), JSON.stringify(body.pairs),
      body.confounded === true ? 1 : 0, 0, estimateAnnualK, user.id, ctx.at, ctx.seq,
    );
    ctx.emit({ type: 'planning.estimate.recorded', entityId: verificationId, entityVersion: 1, actorId: user.id,
      grant: 'planning.write', scope,
      payload: { programId, proposalId, evidenceIds, state: result.state, basis: 'self_reported_estimate' } });
    return { entityId: verificationId, version: 1, result: {
      verificationId,
      proposalId,
      programId,
      wave: wave.wave,
      basis: 'self_reported_estimate',
      state: result.state,
      missing: result.missing,
      effectMeanPercent: result.effectMeanPercent,
      lowerPercent: result.lowerPercent,
      upperPercent: result.upperPercent,
      estimateEffectPercent,
      estimateAnnualK,
      rho: null,
      waveState: wave.state,
      releaseEligible: false,
      mde: result.mde,
      note: 'Self-reported pairs are an estimate only; they cannot release funds. Bind an actual frozen confirmed work verification.',
    } };
  });
}

export function programBindVerification({ db, user, body, command }) {
  const allowed = ['programId', 'proposalId', 'workId', 'reason'];
  requireMutationEnvelope(body, allowed);
  const programId = requireNonEmptyString(body.programId, 'programId', 160);
  const proposalId = requireNonEmptyString(body.proposalId, 'proposalId', 160);
  const workId = requireNonEmptyString(body.workId, 'workId', 160);
  const program = db.prepare('SELECT * FROM planning_programs WHERE id=?').get(programId);
  if (!program) throw notFoundError('unknown program');
  const proposal = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
  if (!proposal) throw notFoundError('unknown proposal');
  const wave = waveForProposal(db, programId, proposalId);
  if (!wave) throw notFoundError('proposal is not part of this program');
  const scope = scopeOfProposal(proposal);
  return command(allowed, (liveUser) => {
    requirePlanning(db, liveUser, 'planning.write', scope);
  }, (ctx) => {
    if (db.prepare(`SELECT id FROM planning_verifications WHERE proposal_id=? AND basis='work_verification'`).get(proposalId)) {
      throw conflictError('proposalId', 'proposal already has a bound work verification', 'already_bound');
    }
    const work = loadWorkVerification(db, proposal, workId, ctx.at);
    const state = work.recomputed.result.state;
    if (state === 'insufficient') {
      throw conflictError('workId', 'actual measured effect required', 'work_verification_insufficient');
    }
    const effectMean = work.recomputed.result.effectMeanPercent;
    const realizedEffectPercent = effectMean === null ? null : Number((-effectMean).toFixed(4));
    const pointAnnualK = realizedEffectPercent === null ? 0 : roundHalfUp(divDecimal(
      mulDecimal(decimalFromInt(proposal.baseline_annual_k), parseDecimal(String(realizedEffectPercent))),
      decimalFromInt(100),
    ));
    const confirmed = state === 'confirmed';
    const realizedAnnualK = confirmed ? pointAnnualK : Math.min(0, pointAnnualK);
    const engineeringK = engineeringAnnualK(proposal);
    const rho = updateRho(db, { region: proposal.region, measure: proposal.measure, contractor: proposal.contractor,
      engineeringK, realizedAnnualK, confirmed, at: ctx.at, seq: ctx.seq });
    const verificationId = randomId('pv');
    db.prepare(`INSERT INTO planning_verifications(id,proposal_id,program_id,wave,basis,state,effect_mean_percent,
      lower_percent,upper_percent,materiality_percent,mds_json,pairs_json,confounded,work_id,work_verification_id,
      release_eligible,realized_annual_k,actor_id,created_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      verificationId, proposalId, programId, wave.wave, 'work_verification', state,
      effectMean === null ? null : String(effectMean),
      work.recomputed.result.lowerPercent === null ? null : String(work.recomputed.result.lowerPercent),
      work.recomputed.result.upperPercent === null ? null : String(work.recomputed.result.upperPercent),
      String(work.protocol.materialityPercent ?? proposal.materiality_percent),
      JSON.stringify(work.recomputed.result.mde), '[]', 0, work.work.id, work.stored.id,
      confirmed ? 1 : 0, realizedAnnualK, user.id, ctx.at, ctx.seq,
    );
    const waveState = refreshWaveState(db, programId, wave, ctx.seq);
    ctx.emit({ type: 'planning.work_verification.bound', entityId: verificationId, entityVersion: 1, actorId: user.id,
      grant: 'planning.write', scope,
      payload: { programId, proposalId, workId, workVerificationId: work.stored.id, state, rho: rho.rho } });
    return { entityId: verificationId, version: 1, result: {
      verificationId,
      proposalId,
      programId,
      wave: wave.wave,
      basis: 'work_verification',
      state,
      workId: work.work.id,
      workVerificationId: work.stored.id,
      evidenceId: work.evidence.id,
      treatedMeterId: work.protocol.treatedMeterId,
      controlMeterId: work.protocol.controlMeterId,
      effectMeanPercent: effectMean,
      realizedEffectPercent,
      realizedAnnualK,
      rho: rho.rho,
      rhoSamples: rho.samples,
      rhoConfirmed: rho.confirmed,
      rhoFailed: rho.failed,
      waveState,
      releaseEligible: confirmed,
    } };
  });
}

export function agreementCreate({ db, user, body, command }) {
  const allowed = ['programId', 'proposalId', 'approvedAmountK', 'holdbackPercent', 'evidenceId', 'reason'];
  requireMutationEnvelope(body, allowed);
  const programId = requireNonEmptyString(body.programId, 'programId', 160);
  const proposalId = requireNonEmptyString(body.proposalId, 'proposalId', 160);
  const evidenceId = requireNonEmptyString(body.evidenceId, 'evidenceId', 160);
  const approvedAmountK = assertSafeMoney(requireInteger(body.approvedAmountK, 'approvedAmountK', { min: 1 }));
  const holdback = parseDecimal(String(body.holdbackPercent), 'holdbackPercent');
  if (holdback.num <= 0n || cmpDecimal(holdback, decimalFromInt(100)) > 0) {
    throw validationError('holdbackPercent', 'must be in (0,100]');
  }
  const program = db.prepare('SELECT * FROM planning_programs WHERE id=?').get(programId);
  if (!program) throw notFoundError('unknown program');
  const proposal = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
  if (!proposal) throw notFoundError('unknown proposal');
  const wave = waveForProposal(db, programId, proposalId);
  if (!wave) throw notFoundError('proposal is not part of this program');
  validateAgreementEvidence(db, proposal, evidenceId, { requireReview: false });
  if (approvedAmountK > proposal.capex_k) {
    throw validationError('approvedAmountK', 'agreement cannot exceed the immutable funded value');
  }
  const holdbackK = roundHalfUp(divDecimal(mulDecimal(decimalFromInt(approvedAmountK), holdback), decimalFromInt(100)));
  if (holdbackK <= 0) throw validationError('holdbackPercent', 'conditional tranche is zero');
  if (holdbackK > wave.holdback_k) {
    throw validationError('holdbackPercent', 'agreed holdback exceeds the pinned wave holdback');
  }
  const scope = scopeOfProposal(proposal);
  return command(allowed, (liveUser) => {
    requirePlanning(db, liveUser, 'planning.write', scope);
  }, (ctx) => {
    if (db.prepare('SELECT id FROM planning_agreements WHERE proposal_id=?').get(proposalId)) {
      throw conflictError('proposalId', 'an agreement already exists for this proposal', 'agreement_exists');
    }
    if (db.prepare('SELECT id FROM planning_releases WHERE proposal_id=?').get(proposalId)) {
      throw conflictError('proposalId', 'conditional tranche is already released', 'already_released');
    }
    const fresh = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
    if (!fresh || fresh.state !== 'approved') {
      throw conflictError('proposalId', 'approved proposal required for an agreement', 'proposal_not_fundable');
    }
    validateAgreementEvidence(db, fresh, evidenceId, { requireReview: false });
    const id = randomId('pa');
    db.prepare(`INSERT INTO planning_agreements(id,version,program_id,proposal_id,region,facility_id,account_id,resource,
      approved_amount_k,holdback_percent,holdback_k,base_k,evidence_id,state,created_by,created_at,updated_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, 1, programId, proposalId, fresh.region, fresh.facility_id, fresh.account_id, fresh.resource,
      approvedAmountK, decimalToString(holdback), holdbackK,
      exactMoneySum([approvedAmountK, -holdbackK]), evidenceId, 'draft', user.id, ctx.at, ctx.at, ctx.seq,
    );
    ctx.emit({ type: 'planning.agreement.drafted', entityId: id, entityVersion: 1, actorId: user.id,
      grant: 'planning.write', scope,
      payload: { programId, proposalId, approvedAmountK, holdbackK, evidenceId } });
    return { entityId: id, version: 1, result: agreementView(db.prepare('SELECT * FROM planning_agreements WHERE id=?').get(id)) };
  });
}

export function agreementApprove({ db, user, body, command }) {
  const allowed = ['agreementId', 'reason', 'evidenceIds'];
  requireMutationEnvelope(body, allowed);
  const agreementId = requireNonEmptyString(body.agreementId, 'agreementId', 160);
  const agreement = db.prepare('SELECT * FROM planning_agreements WHERE id=?').get(agreementId);
  if (!agreement) throw notFoundError('unknown agreement');
  const proposal = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(agreement.proposal_id);
  if (!proposal) throw notFoundError('unknown proposal');
  const scope = scopeOfProposal(proposal);
  return command(allowed, (liveUser) => {
    requirePlanning(db, liveUser, 'planning.approve', scope);
  }, (ctx) => {
    const row = db.prepare('SELECT * FROM planning_agreements WHERE id=?').get(agreementId);
    assertExpectedVersion(row, body.expectedVersion);
    if (row.state !== 'draft') throw conflictError('agreementId', 'agreement is not a draft', 'agreement_not_draft');
    if ([proposal.created_by, row.created_by].includes(user.id)) {
      const err = forbiddenError('independent approval required: approver must differ from proposal and agreement creators');
      err.code = 'independent_approval_required';
      throw err;
    }
    validateAgreementEvidence(db, proposal, row.evidence_id, { requireReview: false });
    db.prepare('UPDATE evidence SET reviewed_by=COALESCE(reviewed_by,?), reviewed_at=COALESCE(reviewed_at,?) WHERE id=?')
      .run(user.id, ctx.at, row.evidence_id);
    validateAgreementEvidence(db, proposal, row.evidence_id);
    if (row.approved_amount_k > proposal.capex_k) {
      throw conflictError('agreementId', 'agreement exceeds the immutable funded value', 'agreement_exceeds_funded_value');
    }
    const wave = waveForProposal(db, row.program_id, row.proposal_id);
    if (!wave || row.holdback_k > wave.holdback_k) {
      throw conflictError('agreementId', 'agreement exceeds the pinned wave holdback', 'agreement_exceeds_wave_holdback');
    }
    const version = row.version + 1;
    db.prepare(`UPDATE planning_agreements SET state='approved', version=?, approved_by=?, approved_at=?, updated_at=?, seq=?
      WHERE id=?`).run(version, user.id, ctx.at, ctx.at, ctx.seq, agreementId);
    ctx.emit({ type: 'planning.agreement.approved', entityId: agreementId, entityVersion: version, actorId: user.id,
      grant: 'planning.approve', scope,
      payload: { programId: row.program_id, proposalId: row.proposal_id, approvedAmountK: row.approved_amount_k,
        holdbackK: row.holdback_k, evidenceId: row.evidence_id } });
    return { entityId: agreementId, version, result: agreementView(db.prepare('SELECT * FROM planning_agreements WHERE id=?').get(agreementId)) };
  });
}

export function programRelease({ db, user, body, command }) {
  const allowed = ['programId', 'proposalId', 'agreementVersion', 'evidenceIds', 'reason'];
  requireMutationEnvelope(body, allowed);
  const programId = requireNonEmptyString(body.programId, 'programId', 160);
  const proposalId = requireNonEmptyString(body.proposalId, 'proposalId', 160);
  const reason = requireNonEmptyString(body.reason, 'reason', 500);
  const evidenceIds = evidenceIdsInput(body);
  const program = db.prepare('SELECT * FROM planning_programs WHERE id=?').get(programId);
  if (!program) throw notFoundError('unknown program');
  const proposal = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(proposalId);
  if (!proposal) throw notFoundError('unknown proposal');
  const wave = waveForProposal(db, programId, proposalId);
  if (!wave) throw notFoundError('proposal is not part of this program');
  const scope = scopeOfProposal(proposal);
  return command(allowed, (liveUser) => {
    requirePlanning(db, liveUser, 'planning.approve', scope);
  }, (ctx) => {
    if (db.prepare('SELECT id FROM planning_releases WHERE proposal_id=?').get(proposalId)) {
      throw conflictError('proposalId', 'conditional tranche is already released', 'already_released');
    }
    if (proposal.state !== 'approved') {
      throw conflictError('proposalId', 'proposal is not in a fundable state', 'proposal_not_fundable');
    }
    if (!['planned', 'active'].includes(program.state)) {
      throw conflictError('programId', 'program is held or closed', 'program_not_active');
    }
    const verification = db.prepare(`SELECT * FROM planning_verifications WHERE proposal_id=?
      AND basis='work_verification' ORDER BY seq DESC LIMIT 1`).get(proposalId);
    if (!verification) {
      const estimate = db.prepare(`SELECT id FROM planning_verifications WHERE proposal_id=?
        AND basis='self_reported_estimate' ORDER BY seq DESC LIMIT 1`).get(proposalId);
      if (estimate) {
        throw conflictError('proposalId', 'self-reported estimates cannot release funds; bind an actual work verification',
          'verification_not_bound');
      }
      throw conflictError('proposalId', 'a bound work verification is required before release', 'verification_required');
    }
    if (verification.release_eligible !== 1 || verification.state !== 'confirmed') {
      throw conflictError('proposalId', 'bound work verification is not confirmed', 'verification_not_confirmed');
    }
    const agreement = db.prepare('SELECT * FROM planning_agreements WHERE proposal_id=?').get(proposalId);
    if (!agreement) throw conflictError('proposalId', 'an approved written agreement is required', 'agreement_required');
    if (agreement.program_id !== programId || agreement.state !== 'approved' || !agreement.approved_by ||
        !agreement.approved_at || agreement.version < 2) {
      throw conflictError('proposalId', 'an approved written agreement is required', 'agreement_not_approved');
    }
    if (body.agreementVersion !== undefined) {
      const expected = requireInteger(body.agreementVersion, 'agreementVersion', { min: 1 });
      if (expected !== agreement.version) {
        throw conflictError('agreementVersion', 'agreement version changed', 'agreement_version_mismatch');
      }
    }
    if (agreement.region !== proposal.region || agreement.facility_id !== proposal.facility_id ||
        agreement.resource !== proposal.resource ||
        (proposal.account_id && agreement.account_id !== proposal.account_id)) {
      throw conflictError('proposalId', 'agreement is outside the proposal scope', 'agreement_scope_mismatch');
    }
    validateAgreementEvidence(db, proposal, agreement.evidence_id);
    const work = loadWorkVerification(db, proposal, verification.work_id, ctx.at);
    if (work.stored.state !== 'confirmed' || work.recomputed.result.state !== 'confirmed') {
      throw conflictError('proposalId', 'actual frozen confirmed work verification is required', 'work_verification_not_confirmed');
    }
    if (verification.work_verification_id !== work.stored.id) {
      throw conflictError('proposalId', 'verification binding does not match the frozen work verification', 'verification_mismatch');
    }
    const amountK = agreement.holdback_k;
    if (!Number.isSafeInteger(amountK) || amountK <= 0) {
      throw conflictError('amountK', 'agreed conditional tranche is invalid', 'agreement_amount_invalid');
    }
    if (amountK > agreement.approved_amount_k) {
      throw conflictError('amountK', 'release exceeds the agreed amount', 'release_exceeds_agreement');
    }
    if (amountK > proposal.capex_k) {
      throw conflictError('amountK', 'release exceeds the immutable funded value', 'release_exceeds_funded_value');
    }
    if (amountK > wave.holdback_k) {
      throw conflictError('amountK', 'release exceeds the pinned wave holdback', 'release_exceeds_wave_holdback');
    }
    const releasedK = exactMoneySum([wave.released_k, amountK]);
    if (releasedK > wave.holdback_k) {
      throw conflictError('amountK', 'release exceeds the pinned wave holdback', 'release_exceeds_wave_holdback');
    }
    const forbidden = [proposal.created_by, program.created_by, agreement.created_by,
      verification.actor_id, work.verifierId, work.evidence.reviewed_by].filter(Boolean);
    if (forbidden.includes(user.id)) {
      const err = forbiddenError('independent release required: releaser must differ from the proposal, programme and agreement creators, the verifier, the binder and the evidence reviewer');
      err.code = 'independent_approval_required';
      throw err;
    }
    const releaseId = randomId('pr');
    const verifierId = work.verifierId ?? verification.actor_id;
    db.prepare(`INSERT INTO planning_releases(id,program_id,proposal_id,verification_id,agreement_id,agreement_version,
      work_id,work_verification_id,amount_k,approver_id,verifier_id,evidence_json,reason,created_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      releaseId, programId, proposalId, verification.id, agreement.id, agreement.version, work.work.id,
      work.stored.id, amountK, user.id, verifierId, JSON.stringify(evidenceIds), reason, ctx.at, ctx.seq,
    );
    const waveState = releasedK >= wave.holdback_k ? 'released' : 'verified';
    db.prepare('UPDATE planning_waves SET released_k=?, state=?, seq=? WHERE id=?')
      .run(releasedK, waveState, ctx.seq, wave.id);
    ctx.emit({ type: 'planning.tranche.released', entityId: releaseId, entityVersion: 1, actorId: user.id,
      grant: 'planning.approve', scope,
      payload: { programId, proposalId, amountK, agreementId: agreement.id, agreementVersion: agreement.version,
        workId: work.work.id, workVerificationId: work.stored.id, evidenceIds,
        verifierId, binderId: verification.actor_id } });
    return { entityId: releaseId, version: 1, result: {
      releaseId,
      programId,
      proposalId,
      wave: wave.wave,
      amountK,
      agreementId: agreement.id,
      agreementVersion: agreement.version,
      workId: work.work.id,
      workVerificationId: work.stored.id,
      approverId: user.id,
      verifierId,
      binderId: verification.actor_id,
      evidenceId: work.evidence.id,
      waveReleasedK: releasedK,
      waveHoldbackK: wave.holdback_k,
      waveState,
    } };
  });
}
