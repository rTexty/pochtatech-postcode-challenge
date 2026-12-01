import { parseJson } from '../db.js';
import { hasCapability, requireCapability } from '../auth.js';
import { assertExpectedVersion } from '../services.js';
import {
  assertSafeMoney,
  clampLimit,
  cmpDecimal,
  conflictError,
  decimalFromInt,
  decimalToString,
  divDecimal,
  exactMoneySum,
  mulDecimal,
  notFoundError,
  parseDecimal,
  randomId,
  requireInteger,
  requireKeys,
  requireMutationEnvelope,
  requireNonEmptyString,
  roundHalfUp,
  stableStringify,
  validationError,
} from '../util.js';
import {
  READ_ENVELOPE,
  assignedProposalIds,
  proposalView,
  releasedProposalIds,
  requirePlanning,
  scopeOfProposal,
} from './planning-context.js';
import { agreementView, releaseView, verificationView } from './planning-assurance.js';

function pinnedFinancials(program, waves) {
  return {
    region: program.region,
    budgetK: program.budget_k,
    teams: program.teams,
    teamHoursPerMonth: program.team_hours_per_month,
    holdbackPercent: program.holdback_percent,
    horizonYears: program.horizon_years,
    waves: waves.map((wave) => ({
      wave: wave.wave,
      proposalIds: parseJson(wave.proposal_ids_json, []),
      capexK: wave.capex_k,
      baseK: wave.base_k,
      holdbackK: wave.holdback_k,
    })),
  };
}

export function programDetail(db, user, program) {
  requireCapability(db, user, 'planning.read', { region: program.region });
  const waves = db.prepare('SELECT * FROM planning_waves WHERE program_id=? ORDER BY wave').all(program.id);
  const ids = waves.flatMap((wave) => parseJson(wave.proposal_ids_json, []));
  const proposals = ids.map((id) => db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(id))
    .filter((row) => row && hasCapability(db, user.id, 'planning.read', scopeOfProposal(row)))
    .map((row) => proposalView(db, row));
  const visible = new Set(proposals.map((row) => row.proposalId));
  return {
    ...programView(db, program),
    pinned: parseJson(program.pinned_json, {}),
    proposals,
    agreements: db.prepare('SELECT * FROM planning_agreements WHERE program_id=? ORDER BY seq').all(program.id)
      .filter((row) => visible.has(row.proposal_id)).map(agreementView),
    verifications: db.prepare('SELECT * FROM planning_verifications WHERE program_id=? ORDER BY seq').all(program.id)
      .filter((row) => visible.has(row.proposal_id)).map(verificationView),
    releases: db.prepare('SELECT * FROM planning_releases WHERE program_id=? ORDER BY seq').all(program.id)
      .filter((row) => visible.has(row.proposal_id)).map(releaseView),
  };
}

export function createProgram({ db, user, body, command }) {
  const allowed = ['region', 'title', 'budgetK', 'teams', 'teamHoursPerMonth', 'holdbackPercent', 'horizonYears',
    'proposalIds', 'waves', 'waveCount'];
  requireMutationEnvelope(body, allowed);
  const region = requireNonEmptyString(body.region, 'region', 40);
  const title = requireNonEmptyString(body.title, 'title', 200);
  const budgetK = assertSafeMoney(requireInteger(body.budgetK, 'budgetK', { min: 0 }));
  const teams = requireInteger(body.teams, 'teams', { min: 1, max: 500 });
  const teamHoursPerMonth = requireInteger(body.teamHoursPerMonth ?? 160, 'teamHoursPerMonth', { min: 1, max: 744 });
  const horizonYears = requireInteger(body.horizonYears ?? 3, 'horizonYears', { min: 1, max: 30 });
  const holdback = parseDecimal(String(body.holdbackPercent ?? '30'), 'holdbackPercent');
  if (holdback.num <= 0n || cmpDecimal(holdback, decimalFromInt(100)) > 0) throw validationError('holdbackPercent', 'must be in (0,100]');
  if (!Array.isArray(body.proposalIds) || !body.proposalIds.length) throw validationError('proposalIds', 'expected a non-empty array');
  const proposalIds = [...new Set(body.proposalIds)];
  if (proposalIds.length !== body.proposalIds.length) throw validationError('proposalIds', 'duplicate proposal ids');
  const rows = proposalIds.map((id) => {
    const row = db.prepare('SELECT * FROM planning_proposals WHERE id=?').get(id);
    if (!row) throw notFoundError(`unknown proposal ${id}`);
    return row;
  });
  for (const row of rows) {
    if (row.region !== region) throw validationError('region', `proposal ${row.id} is outside the program region`);
    if (row.state !== 'approved') throw validationError('proposalIds', `proposal ${row.id} is not approved`);
  }
  const alreadyAssigned = assignedProposalIds(db);
  for (const row of rows) {
    if (alreadyAssigned.has(row.id)) throw validationError('proposalIds', `proposal ${row.id} is already assigned to a program`);
  }
  const alreadyReleased = releasedProposalIds(db);
  for (const row of rows) {
    if (alreadyReleased.has(row.id)) throw validationError('proposalIds', `proposal ${row.id} is already funded`);
  }
  const totalCapexK = exactMoneySum(rows.map((row) => row.capex_k));
  if (totalCapexK > budgetK) throw validationError('budgetK', 'program budget does not cover the selected proposals');
  const capacityMinutes = teams * teamHoursPerMonth * 60;
  let waveIds;
  if (body.waves !== undefined) {
    if (!Array.isArray(body.waves) || body.waves.some((wave) => !Array.isArray(wave) || !wave.length)) {
      throw validationError('waves', 'expected a non-empty array of non-empty proposal-id arrays');
    }
    waveIds = body.waves;
    if (waveIds.some((wave) => wave.some((id) => typeof id !== 'string' || !id))) {
      throw validationError('waves', 'expected proposal id strings');
    }
    const flat = waveIds.flat();
    if (flat.length !== proposalIds.length || new Set(flat).size !== proposalIds.length ||
        !proposalIds.every((id) => flat.includes(id))) {
      throw validationError('waves', 'waves must partition proposalIds exactly once');
    }
  } else {
    const waveCount = body.waveCount === undefined ? Math.min(3, rows.length)
      : requireInteger(body.waveCount, 'waveCount', { min: 1, max: 20 });
    if (waveCount > rows.length) throw validationError('waveCount', 'cannot exceed the number of proposals');
    const meta = (row) => db.prepare(`SELECT facility_versions.climate_band, facility_versions.area_m2 FROM facilities
      JOIN facility_versions ON facility_versions.facility_id=facilities.id AND facility_versions.version=facilities.current_version
      WHERE facilities.id=?`).get(row.facility_id) ?? {};
    const ordered = [...rows].sort((a, b) => String(meta(a).climate_band ?? '').localeCompare(String(meta(b).climate_band ?? ''), 'en') ||
      Number(meta(b).area_m2 ?? 0) - Number(meta(a).area_m2 ?? 0) || a.id.localeCompare(b.id, 'en'));
    waveIds = Array.from({ length: waveCount }, () => []);
    ordered.forEach((row, index) => waveIds[index % waveCount].push(row.id));
  }
  const waveRows = waveIds.map((ids) => {
    const waveRowsIn = ids.map((id) => rows.find((row) => row.id === id));
    const minutes = waveRowsIn.reduce((sum, row) => sum + row.team_minutes, 0);
    if (minutes > capacityMinutes) throw validationError('waves', 'a wave exceeds crew capacity');
    const capexK = exactMoneySum(waveRowsIn.map((row) => row.capex_k));
    const holdbackK = exactMoneySum(waveRowsIn.map((row) =>
      roundHalfUp(divDecimal(mulDecimal(decimalFromInt(row.capex_k), holdback), decimalFromInt(100)))));
    return { ids, capexK, holdbackK, baseK: exactMoneySum([capexK, -holdbackK]), minutes };
  });
  const scope = { region };
  return command(allowed, (liveUser) => {
    requirePlanning(db, liveUser, 'planning.write', scope);
    for (const row of rows) {
      const fresh = db.prepare('SELECT state,region FROM planning_proposals WHERE id=?').get(row.id);
      if (!fresh || fresh.state !== 'approved' || fresh.region !== region) {
        throw conflictError('proposalIds', `proposal ${row.id} is no longer fundable`, 'proposal_changed');
      }
      requirePlanning(db, liveUser, 'planning.write', scopeOfProposal(row));
    }
  }, (ctx) => {
    const id = randomId('pg');
    const version = 1;
    const pinned = {
      region, budgetK, teams, teamHoursPerMonth, holdbackPercent: decimalToString(holdback), horizonYears,
      waves: waveRows.map((wave, index) => ({ wave: index + 1, proposalIds: wave.ids, capexK: wave.capexK,
        baseK: wave.baseK, holdbackK: wave.holdbackK })),
    };
    db.prepare(`INSERT INTO planning_programs(id,version,region,title,budget_k,teams,team_hours_per_month,holdback_percent,
      horizon_years,state,pinned_json,created_by,created_at,updated_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, version, region, title, budgetK, teams, teamHoursPerMonth, decimalToString(holdback), horizonYears, 'planned',
      JSON.stringify(pinned), user.id, ctx.at, ctx.at, ctx.seq,
    );
    const insertWave = db.prepare(`INSERT INTO planning_waves(id,program_id,wave,proposal_ids_json,capex_k,base_k,holdback_k,
      released_k,state,seq) VALUES(?,?,?,?,?,?,?,?,?,?)`);
    waveRows.forEach((wave, index) => {
      insertWave.run(randomId('pw'), id, index + 1, JSON.stringify(wave.ids), wave.capexK, wave.baseK, wave.holdbackK, 0, 'planned', ctx.seq);
    });
    ctx.emit({ type: 'planning.program.created', entityId: id, entityVersion: version, actorId: user.id,
      grant: 'planning.write', scope, payload: { budgetK, teams, waves: waveRows.length, capexK: totalCapexK } });
    const program = db.prepare('SELECT * FROM planning_programs WHERE id=?').get(id);
    return { entityId: id, version, result: programView(db, program) };
  });
}

export function programView(db, program) {
  const waves = db.prepare('SELECT * FROM planning_waves WHERE program_id=? ORDER BY wave').all(program.id).map((wave) => ({
    waveId: wave.id,
    wave: wave.wave,
    proposalIds: parseJson(wave.proposal_ids_json, []),
    capexK: wave.capex_k,
    baseK: wave.base_k,
    holdbackK: wave.holdback_k,
    releasedK: wave.released_k,
    state: wave.state,
  }));
  return {
    programId: program.id,
    version: program.version,
    region: program.region,
    title: program.title,
    budgetK: program.budget_k,
    teams: program.teams,
    teamHoursPerMonth: program.team_hours_per_month,
    holdbackPercent: program.holdback_percent,
    horizonYears: program.horizon_years,
    state: program.state,
    pinned: parseJson(program.pinned_json, {}),
    createdBy: program.created_by,
    waves,
    totals: {
      capexK: exactMoneySum(waves.map((wave) => wave.capexK)),
      baseK: exactMoneySum(waves.map((wave) => wave.baseK)),
      holdbackK: exactMoneySum(waves.map((wave) => wave.holdbackK)),
      releasedK: exactMoneySum(waves.map((wave) => wave.releasedK)),
    },
  };
}

export function programUpdate({ db, user, body, command }) {
  const allowed = ['programId', 'title', 'state', 'reason'];
  requireMutationEnvelope(body, allowed);
  const programId = requireNonEmptyString(body.programId, 'programId', 160);
  const program = db.prepare('SELECT * FROM planning_programs WHERE id=?').get(programId);
  if (!program) throw notFoundError('unknown program');
  const scope = { region: program.region };
  return command(allowed, (liveUser) => {
    requirePlanning(db, liveUser, 'planning.write', scope);
  }, (ctx) => {
    const row = db.prepare('SELECT * FROM planning_programs WHERE id=?').get(programId);
    assertExpectedVersion(row, body.expectedVersion);
    const waves = db.prepare('SELECT * FROM planning_waves WHERE program_id=? ORDER BY wave').all(programId);
    const pinned = parseJson(row.pinned_json, {});
    const current = pinnedFinancials(row, waves);
    if (stableStringify(current) !== stableStringify(pinned)) {
      throw conflictError('programId', 'pinned financial terms changed; create a new program', 'pinned_financials_changed');
    }
    const state = body.state ?? row.state;
    const transitions = {
      planned: ['planned', 'active', 'held', 'closed'],
      active: ['active', 'held', 'closed'],
      held: ['held', 'active', 'closed'],
      closed: ['closed'],
    };
    if (!transitions[row.state]?.includes(state)) {
      throw validationError('state', `cannot move ${row.state} to ${state}`);
    }
    const title = body.title === undefined ? row.title : requireNonEmptyString(body.title, 'title', 200);
    const version = row.version + 1;
    db.prepare('UPDATE planning_programs SET title=?, state=?, version=?, updated_at=?, seq=? WHERE id=?')
      .run(title, state, version, ctx.at, ctx.seq, programId);
    ctx.emit({ type: 'planning.program.updated', entityId: programId, entityVersion: version, actorId: user.id,
      grant: 'planning.write', scope, payload: { from: row.state, to: state, title } });
    return { entityId: programId, version, result: programView(db, db.prepare('SELECT * FROM planning_programs WHERE id=?').get(programId)) };
  });
}

export function programsList(db, user, body) {
  requireKeys(body, [...READ_ENVELOPE, 'region', 'limit']);
  const region = requireNonEmptyString(body.region ?? user.region, 'region', 40);
  requireCapability(db, user, 'planning.read', { region });
  const limit = clampLimit(body.limit, 50, 100);
  const rows = db.prepare('SELECT * FROM planning_programs WHERE region=? ORDER BY id').all(region);
  return { region, items: rows.slice(0, limit).map((program) => programView(db, program)), total: rows.length };
}

export function programGet(db, user, body) {
  requireKeys(body, [...READ_ENVELOPE, 'programId']);
  const programId = requireNonEmptyString(body.programId, 'programId', 160);
  const program = db.prepare('SELECT * FROM planning_programs WHERE id=?').get(programId);
  if (!program) throw notFoundError('unknown program');
  return programDetail(db, user, program);
}
