import crypto from 'node:crypto';
import { canonicalize, digestCanonical, iso, normalizeIdentifier, parseJson, sha256Text } from './canonical.js';
import { all, immediateTransaction, one, run, tableCount } from './db.js';
import { DomainError, activeFactState, capacityUsage, currentPlan, evaluateLeg, fail, latestLeg, openHold, parseDims, pendingForBin, placementWeight, publicFactChips } from './facts.js';
import { currentStream, nextStreamSequence, seedScenario } from './seed.js';
import { rosterBoundaries, updateRoster } from './roster.js';
import { computePickup, documentEffectiveCopy, ledgerHash, passportBody, validatePartialEntries, releaseScope, releaseBins, formInputs, formMatches, labelMatches } from './readiness.js';
import { makeDocument, renderPrintableDocument } from './documents.js';

const ZERO_HASH = '0'.repeat(64);
const MODEL_CATALOG = {
  'training-small': { capacityG: 1000, tareG: 200, dimensionsMm: { l: 300, w: 250, h: 250 } },
  'training-medium': { capacityG: 5000, tareG: 400, dimensionsMm: { l: 500, w: 400, h: 400 } },
  'training-large': { capacityG: 12000, tareG: 800, dimensionsMm: { l: 600, w: 450, h: 450 } },
  'training-shelf': { capacityG: 20000, tareG: 0, dimensionsMm: { l: 700, w: 500, h: 500 } },
};

export function appendEvent(db, { stream, actor, commandId, type, batchId = null, payload, at = null, policyId = 'demo-v1' }) {
  const seq = one(db, 'SELECT COALESCE(MAX(seq),0)+1 AS seq FROM event WHERE streamId=?', stream.streamId).seq;
  const prev = one(db, 'SELECT hash FROM event WHERE streamId=? ORDER BY seq DESC LIMIT 1', stream.streamId)?.hash ?? ZERO_HASH;
  const eventAt = at ?? stream.clockAt;
  const envelope = {
    schema: 1,
    streamId: stream.streamId,
    seq,
    at: eventAt,
    actorId: actor?.actorId ?? 'system',
    role: actor?.role ?? 'system',
    commandId,
    type,
    batchId,
    policyId,
    fixture: 1,
    payload,
    prevHash: prev,
  };
  const hash = crypto.createHash('sha256').update(canonicalize(envelope), 'utf8').digest('hex');
  run(db, `INSERT INTO event(streamId,seq,at,actorId,role,commandId,type,batchId,policyId,fixture,payloadJson,prevHash,hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    stream.streamId, seq, eventAt, envelope.actorId, envelope.role, commandId, type, batchId, policyId, envelope.fixture,
    JSON.stringify(payload), prev, hash);
  return { ...envelope, hash };
}

function normalizedCommand(body) {
  return canonicalize({
    type: body.type,
    commandId: body.commandId,
    batchId: body.batchId,
    expected: body.expected ?? {},
    args: body.args ?? {},
  });
}

function storeReceipt(db, actor, streamId, key, normalizedHash, status, response) {
  run(db, `INSERT INTO command_receipt(actorId,streamId,key,normalizedHash,status,responseJson,createdAt)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(actorId,streamId,key) DO NOTHING`,
    actor.actorId, streamId, key, normalizedHash, status, JSON.stringify(response), Date.now());
}

function errorBody(code, message, details = {}) {
  return { ok: false, error: { code, message, details } };
}

export function executeCommand(db, actor, body) {
  if (!body || typeof body !== 'object') return { status: 400, body: errorBody('MALFORMED', 'Тело команды должно быть объектом') };
  const { type, commandId, batchId, args } = body;
  if (body.expected != null && (typeof body.expected !== 'object' || Array.isArray(body.expected))) return { status: 400, body: errorBody('MALFORMED', 'expected должен быть объектом') };
  if (typeof type !== 'string' || !type || typeof commandId !== 'string' || !commandId || typeof batchId !== 'string' || !batchId || !args || typeof args !== 'object' || Array.isArray(args)) {
    return { status: 400, body: errorBody('MALFORMED', 'Команда должна содержать type, commandId, batchId и объект args') };
  }
  return immediateTransaction(db, () => {
    const stream = currentStream(db);
    if (!stream) return { status: 503, body: errorBody('NO_STREAM', 'Демонстрационный поток не инициализирован') };
    let normalizedHash;
    try { normalizedHash = sha256Text(normalizedCommand(body)); } catch {
      return { status: 400, body: errorBody('MALFORMED', 'Ожидается канонический JSON с целыми числами') };
    }
    if (!one(db, 'SELECT batchId FROM batch WHERE batchId=? AND streamId=? AND office=?', batchId, stream.streamId, actor.office)) {
      return { status: 404, body: errorBody('BATCH_NOT_FOUND', 'Смена не найдена в текущем потоке') };
    }
    const cached = one(db, 'SELECT * FROM command_receipt WHERE actorId=? AND streamId=? AND key=?', actor.actorId, stream.streamId, commandId);
    if (cached) {
      if (cached.normalizedHash !== normalizedHash) {
        return { status: 409, body: errorBody('KEY_REUSED', 'Ключ команды уже использован с другим вводом', { commandId }) };
      }
      return { status: cached.status, body: parseJson(cached.responseJson, {}), replay: true };
    }

    try {
      db.exec('SAVEPOINT business_command');
      const data = (() => {
        const txStream = one(db, 'SELECT * FROM stream WHERE streamId=?', stream.streamId);
        const txBatch = one(db, 'SELECT * FROM batch WHERE batchId=? AND streamId=?', batchId, stream.streamId);
        if (!txBatch) fail(404, 'BATCH_NOT_FOUND', 'Смена не найдена в текущем потоке');
        const handled = handleCommand(db, { stream: txStream, batch: txBatch, now: txStream.clockAt, actor, type, args, expected: body.expected ?? {}, commandId });
        const latestBatch = one(db, 'SELECT * FROM batch WHERE batchId=?', batchId);
        const event = appendEvent(db, {
          stream: txStream,
          actor,
          commandId,
          type: handled.eventType,
          batchId,
          payload: { input: { type, commandId, batchId, expected: body.expected ?? {}, args }, result: handled.result, changes: handled.changes ?? [] },
          at: txStream.clockAt,
        });
        const response = {
          batchId,
          batchRevision: latestBatch.revision,
          eventSeq: event.seq,
          result: handled.result,
        };
        const responseBody = { ok: true, data: response };
        storeReceipt(db, actor, stream.streamId, commandId, normalizedHash, 200, responseBody);
        return response;
      })();
      db.exec('RELEASE business_command');
      return { status: 200, body: { ok: true, data } };
    } catch (error) {
      db.exec('ROLLBACK TO business_command');
      db.exec('RELEASE business_command');
      const domain = error instanceof DomainError;
      const status = domain ? error.status : 500;
      const code = domain ? error.code : 'INTERNAL';
      const message = domain ? error.message : 'Внутренняя ошибка сервера';
      const details = domain ? error.details : {};
      const bodyOut = errorBody(code, message, details);
      {
        const txStream = one(db, 'SELECT * FROM stream WHERE streamId=?', stream.streamId);
        appendEvent(db, {
          stream: txStream,
          actor,
          commandId,
          type: 'COMMAND_REJECTED',
          batchId,
          payload: { input: { type, commandId, batchId, expected: body.expected ?? {}, args }, result: { code, message, details }, changes: [] },
          at: txStream.clockAt,
        });
        storeReceipt(db, actor, stream.streamId, commandId, normalizedHash, status, bodyOut);
      }
      return { status, body: bodyOut };
    }
  });
}

export function resetCommand(db, actor, body, seedBundle) {
  if (actor.role !== 'S') return { status: 403, body: { ok: false, error: { code: 'FORBIDDEN_ROLE', message: 'Сброс доступен только супервизору', details: {} } } };
  const scenarioId = body.args?.scenarioId;
  if (seedBundle.datasetKey === 'organizer' && scenarioId !== 'baseline') fail(422, 'SCENARIO_NOT_AVAILABLE', 'Учебная приёмка доступна на вымышленном наборе');
  if (!['baseline', 'rehearsal', 'contract'].includes(scenarioId)) return { status: 400, body: { ok: false, error: { code: 'MALFORMED', message: 'scenarioId должен быть baseline, rehearsal или contract', details: {} } } };
  if (typeof body.commandId !== 'string' || !body.commandId) fail(400, 'MALFORMED', 'Нужен commandId');
  let normalizedHash;
  try { normalizedHash = crypto.createHash('sha256').update(canonicalize({ type: body.type, commandId: body.commandId, batchId: body.batchId, expected: body.expected ?? {}, args: body.args ?? {} }), 'utf8').digest('hex'); }
  catch { fail(400, 'MALFORMED', 'Ожидается канонический JSON с целыми числами'); }
  const created = immediateTransaction(db, () => {
    const stream = currentStream(db);
    const cached = one(db, 'SELECT * FROM command_receipt WHERE actorId=? AND streamId=? AND key=?', actor.actorId, stream.streamId, body.commandId);
    if (cached) {
      if (cached.normalizedHash !== normalizedHash) fail(409, 'KEY_REUSED', 'Ключ команды уже использован с другим вводом');
      return parseJson(cached.responseJson, {});
    }
    const batch = one(db, 'SELECT * FROM batch WHERE batchId=? AND streamId=? AND office=?', body.batchId, stream.streamId, actor.office);
    if (!batch) fail(404, 'BATCH_NOT_FOUND', 'Смена не найдена');
    if (batch.revision !== body.expected?.batchRevision) fail(409, 'STALE_BATCH_REVISION', 'Ревизия смены устарела');
    const pending = one(db, "SELECT 1 FROM pending_action WHERE batchId=? AND state IN ('pending','uncertain')", batch.batchId);
    if (pending) fail(409, 'PENDING_PHYSICAL_ACTION', 'Сначала завершите или расследуйте физическое действие');
    const busy = one(db, `SELECT pa.attemptId FROM print_attempt pa WHERE pa.streamId=? AND pa.state IN ('claimed','escalated')`, stream.streamId);
    if (busy || one(db, "SELECT 1 FROM copy WHERE streamId=? AND disposition='unaccounted'", stream.streamId)) fail(409, 'PRINT_UNCERTAIN', 'Сначала расследуйте печатную попытку');
    run(db, "UPDATE print_attempt SET state='cancelled',possibleOutput=0,cancelledAt=? WHERE streamId=? AND state='requested'", stream.clockAt, stream.streamId);
    const streamSequence = nextStreamSequence(db);
    const reset = appendEvent(db, { stream, actor, commandId: body.commandId, type: 'RESET_RECORDED', batchId: batch.batchId,
      payload: { input: { type: 'reset', commandId: body.commandId, batchId: body.batchId, expected: body.expected ?? {}, args: body.args ?? {} },
        result: { scenarioId, streamSequence }, changes: [] } });
    const seeded = seedScenario(db, { ...seedBundle, scenarioId, streamSequence,
      resetAnchor: { streamId: stream.streamId, seq: reset.seq, hash: reset.hash } });
    const result = { clockAt: iso(seeded.clockAt), streamId: seeded.streamId, planId: seeded.planId };
    const response = { ok: true, data: { batchId: seeded.batchId, batchRevision: 1, eventSeq: 1, result } };
    for (const streamId of [stream.streamId, seeded.streamId]) {
      run(db, `INSERT INTO command_receipt(actorId,streamId,key,normalizedHash,status,responseJson,createdAt) VALUES(?,?,?,?,?,?,?) ON CONFLICT(actorId,streamId,key) DO NOTHING`,
        actor.actorId, streamId, body.commandId, normalizedHash, 200, JSON.stringify(response), Date.now());
    }
    return response;
  });
  return { status: 200, body: created };
}

function requireRole(actor, roles, what) {
  const expanded = new Set(roles.flatMap((role) => role === 'O' ? ['O', 'S'] : [role]));
  if (!expanded.has(actor.role)) fail(403, 'FORBIDDEN_ROLE', `${what} недоступно для этой роли`, { required: roles, role: actor.role });
}

function requireBatchRevision(expected, batch, allowEmpty = false) {
  if (allowEmpty && (!expected || Object.keys(expected).length === 0)) return;
  if (!Number.isSafeInteger(expected?.batchRevision) || expected.batchRevision !== batch.revision) {
    fail(409, 'STALE_BATCH_REVISION', 'Ревизия смены устарела', { expected: expected?.batchRevision ?? null, actual: batch.revision });
  }
}

function requireBinRevisions(db, expected, binIds) {
  const supplied = expected?.binRevisions ?? {};
  const actual = {};
  for (const binId of binIds) {
    const bin = one(db, 'SELECT * FROM bin WHERE binId=?', binId);
    actual[binId] = bin?.revision ?? null;
    if (!bin || supplied[binId] !== bin.revision) {
      fail(409, 'STALE_BIN_REVISION', 'Ревизия ёмкости устарела', { binId, expected: supplied[binId] ?? null, actual: bin?.revision ?? null });
    }
  }
  return actual;
}

function requireLegRevision(expected, leg) {
  if (expected?.legRevision !== leg.revision) {
    fail(409, 'STALE_LEG_REVISION', 'Ревизия ноги отправления устарела', { expected: expected?.legRevision ?? null, actual: leg.revision });
  }
}

function requireDocRevision(expected, documentRow) {
  if (expected?.docRevision !== documentRow.revision) {
    fail(409, 'STALE_DOC_REVISION', 'Ревизия документа устарела', { expected: expected?.docRevision ?? null, actual: documentRow.revision });
  }
}

function newId(db, table, prefix, streamId) {
  const n = tableCount(db, table) + 1;
  return `${prefix}-${streamId.replace(/[^a-zA-Z0-9]/g, '').slice(-8)}-${String(n).padStart(6, '0')}`;
}

function publicDecision(row) {
  if (!row) return null;
  return {
    decisionId: row.decisionId,
    eligibility: row.eligibility,
    pairs: parseJson(row.candidatePairsJson, []),
    binIds: parseJson(row.binIdsJson, []),
    chosenBinId: row.chosenBinId,
    leaseUntil: row.leaseUntil === null ? null : iso(row.leaseUntil),
    dependencies: parseJson(row.dependenciesJson, {}),
    reason: row.reason ?? null,
    purpose: row.purpose,
    state: row.state,
  };
}

function publicItem(item, leg) {
  if (!item) return null;
  return {
    itemId: item.itemId,
    identifier: item.identifier,
    legId: leg?.legId ?? null,
    legRevision: leg?.revision ?? null,
    type: leg?.type ?? null,
    source: leg?.sourceRecordId ? 'incoming' : 'manual',
    fixture: item.fixture === 1,
  };
}

function publicHold(row) {
  if (!row) return null;
  return {
    holdId: row.holdId,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    code: row.code,
    requiredEvidence: parseJson(row.requiredEvidenceJson, []),
    ownerId: row.ownerId,
    dueAt: iso(row.dueAt),
    status: row.status,
  };
}

function ensureHold(db, { stream, batch, subjectKind, subjectId, code, evidence, ownerId = 'actor-supervisor', basis = null, now }) {
  const existing = openHold(db, batch.batchId, subjectKind, subjectId, code);
  if (existing) return existing;
  const holdId = newId(db, 'hold', 'H', stream.streamId);
  run(db, `INSERT INTO hold(holdId,streamId,batchId,subjectKind,subjectId,code,requiredEvidenceJson,ownerId,dueAt,status,openingEventId,resolutionEventId,basis,createdAt,resolvedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    holdId, stream.streamId, batch.batchId, subjectKind, subjectId, code, JSON.stringify(evidence), ownerId,
    batch.cutoffAt - 3600000, 'open', null, null, basis, now, null);
  return one(db, 'SELECT * FROM hold WHERE holdId=?', holdId);
}

function evidenceForReason(code) {
  const map = {
    UNKNOWN_ID: ['manual intake or referral'],
    INDEX_MISSING: ['verified current destinationIndex'],
    EXPIRY_UNKNOWN: ['verified expiryAt'],
    LEG_UNVERIFIED: ['verified active leg'],
    AMBIGUOUS_PAIR: ['verified narrowing fact or supervisor route disposition'],
    NO_MATCH: ['applicable plan row'],
    CONFLICT: ['supervisor disposition citing both evidence pieces and recheck'],
    SOURCE_STALE: ['current source revision'],
    NO_FIT: ['verified dimensions and fitting bin'],
    NO_CAPACITY: ['capacity or observed move'],
    RECOUNT_REQUIRED: ['independent inventory observation'],
    PRINT_UNCERTAIN: ['terminal paper inspection'],
    PAPER_MISMATCH: ['current effective paper'],
  };
  return map[code] ?? ['documented evidence'];
}

function dependenciesFor(db, stream, batch, leg, evaluation, bins) {
  return {
    planId: evaluation.plan?.planId ?? null,
    policyId: 'demo-v1',
    legRevision: leg.revision,
    factIds: evaluation.factIds ?? [],
    binRevisions: bins.map((bin) => ({ binId: bin.binId, revision: bin.revision, allocationEpoch: bin.allocationEpoch, token: bin.token })),
    batchRevision: batch.revision,
    observationRowId: one(db, "SELECT COALESCE(MAX(rowid),0) AS last FROM observation").last,
  };
}

function createDecision(db, { stream, batch, actor, leg, evaluation, purpose, now, targetBinId = null, placementId = null }) {
  const successful = evaluation.outcome === 'certified' || evaluation.outcome === 'stage_offer';
  let chosenBin = null;
  if (successful) {
    if (targetBinId) chosenBin = evaluation.bins.find((bin) => bin.binId === targetBinId) ?? null;
    else chosenBin = evaluation.chosenBin ?? evaluation.bins[0] ?? null;
    if (!chosenBin) fail(422, 'NO_FIT', 'Целевая ёмкость недоступна для текущего решения', { targetBinId });
  }
  if (chosenBin) {
    run(db, 'UPDATE bin SET allocationEpoch=allocationEpoch+1 WHERE binId=?', chosenBin.binId);
    chosenBin = one(db, 'SELECT * FROM bin WHERE binId=?', chosenBin.binId);
  }
  const factEnds = (evaluation.factState?.current ?? []).filter(row => evaluation.factIds?.includes(row.factId))
    .map(row => row.effectiveTo).filter(Number.isSafeInteger);
  const planEnd = evaluation.plan?.effectiveTo ?? Infinity;
  const leaseUntil = successful ? Math.min(now + 120000, planEnd, ...factEnds) : null;
  const decisionId = newId(db, 'decision', 'D', stream.streamId);
  const source = placementId ? one(db, 'SELECT b.* FROM bin b JOIN placement p ON p.binId=b.binId WHERE p.placementId=? AND p.batchId=?', placementId, batch.batchId) : null;
  const bins = successful ? [chosenBin, ...(source ? [source] : [])] : [];
  const deps = dependenciesFor(db, stream, batch, leg, evaluation, bins);
  run(db, `INSERT INTO decision(decisionId,streamId,batchId,legId,itemId,actorId,purpose,eligibility,outcome,reason,candidatePairsJson,binIdsJson,chosenBinId,leaseUntil,dependenciesJson,targetBinId,placementId,state,createdAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    decisionId, stream.streamId, batch.batchId, leg.legId, leg.itemId, actor.actorId, purpose,
    successful ? evaluation.eligibility : 'unknown', evaluation.outcome, evaluation.reason ?? null,
    JSON.stringify(evaluation.pairs ?? []), JSON.stringify(bins.map((bin) => bin.binId)), chosenBin?.binId ?? null,
    leaseUntil, JSON.stringify(deps), targetBinId, placementId, successful ? 'live' : 'blocked', now);
  if (successful) {
    const reservationId = newId(db, 'reservation', 'R', stream.streamId);
    run(db, `INSERT INTO reservation(reservationId,decisionId,itemId,batchId,binIdsJson,maxWeightG,existingPlacementId,disposition,createdAt,expiresAt)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      reservationId, decisionId, leg.itemId, batch.batchId, JSON.stringify([chosenBin.binId]), evaluation.weightG ?? null,
      placementId, 'live', now, leaseUntil);
    run(db, `INSERT INTO pending_action(decisionId,itemId,actorId,batchId,purpose,binIdsJson,placementId,state,createdAt,leaseUntil,resolvedAt,resolutionId)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      decisionId, leg.itemId, actor.actorId, batch.batchId, purpose, JSON.stringify(bins.map(bin => bin.binId)), placementId, 'pending', now, leaseUntil, null, null);
  }
  return one(db, 'SELECT * FROM decision WHERE decisionId=?', decisionId);
}

function scanResult(db, { stream, batch, actor, args, now }) {
  requireRole(actor, ['O'], 'Сканирование');
  if (typeof args.identifier !== 'string') fail(400, 'MALFORMED', 'Нужен текстовый идентификатор');
  const identifier = normalizeIdentifier(args.identifier);
  if (!identifier) fail(400, 'MALFORMED', 'Идентификатор пуст');
  const mode = args.mode;
  if (!['wedge', 'printed', 'manual'].includes(mode)) fail(400, 'MALFORMED', 'Режим сканирования должен быть wedge, printed или manual');
  const item = one(db, 'SELECT * FROM item WHERE identifier=?', identifier);
  if (!item) {
    const hold = ensureHold(db, {
      stream, batch, subjectKind: 'identifier', subjectId: identifier, code: 'UNKNOWN_ID',
      evidence: evidenceForReason('UNKNOWN_ID'), ownerId: actor.actorId, basis: `lookup ${mode}`, now,
    });
    return { outcome: 'unknown', item: null, decision: null, placement: null, hold: publicHold(hold) };
  }
  const leg = latestLeg(db, stream.streamId, item.itemId);
  if (!leg) return { outcome: 'unknown', item: publicItem(item, null), decision: null, placement: null, hold: null };
  const activePlacement = one(db, `SELECT p.*,b.token FROM placement p JOIN bin b ON b.binId=p.binId WHERE p.batchId=? AND p.itemId=? AND p.active=1`, batch.batchId, item.itemId);
  if (activePlacement) {
    const decision = one(db, 'SELECT * FROM decision WHERE decisionId=?', activePlacement.decisionId);
    return { outcome: 'duplicate', item: publicItem(item, leg), decision: publicDecision(decision), placement: publicPlacement(activePlacement), hold: null };
  }
  const pending = one(db, `SELECT * FROM pending_action WHERE batchId=? AND itemId=? AND state IN ('pending','uncertain') ORDER BY createdAt DESC LIMIT 1`, batch.batchId, item.itemId);
  if (pending) {
    const decision = one(db, 'SELECT * FROM decision WHERE decisionId=?', pending.decisionId);
    return { outcome: 'duplicate', item: publicItem(item, leg), decision: pending.actorId === actor.actorId ? publicDecision(decision) : null, placement: null, hold: null, pendingActorId: pending.actorId };
  }
  const evaluation = evaluateLeg(db, { stream, batch, leg, now, purpose: 'dispatch' });
  const decision = createDecision(db, { stream, batch, actor, leg, evaluation, purpose: evaluation.outcome === 'stage_offer' ? 'stage' : 'dispatch', now });
  let hold = null;
  if (evaluation.outcome === 'held' || evaluation.outcome === 'stage_offer') {
    hold = ensureHold(db, {
      stream, batch, subjectKind: 'leg', subjectId: leg.legId, code: evaluation.reason ?? 'CONFLICT',
      evidence: evidenceForReason(evaluation.reason ?? 'CONFLICT'), basis: 'Автоматическое удержание при сканировании', now,
    });
  } else if (evaluation.outcome === 'certified') {
    run(db, "UPDATE hold SET status='resolved',resolvedAt=?,resolutionEventId=? WHERE batchId=? AND subjectId=? AND status='open' AND basis='Автоматическое удержание при сканировании' AND code IN ('NO_CAPACITY','NO_FIT','PENDING_PHYSICAL_ACTION')",
      now, decision.decisionId, batch.batchId, leg.legId);
  }
  return {
    outcome: evaluation.outcome,
    item: publicItem(item, leg),
    decision: publicDecision(decision),
    placement: null,
    hold: publicHold(hold),
  };
}

function publicPlacement(row) {
  if (!row) return null;
  return {
    placementId: row.placementId,
    itemId: row.itemId,
    legId: row.legId,
    binId: row.binId,
    token: row.token ?? null,
    decisionId: row.decisionId,
    confirmedAt: iso(row.confirmedAt),
    mode: row.mode,
    active: row.active === 1,
  };
}

function decideResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['O'], 'Решение о размещении');
  const now = stream.clockAt;
  const leg = one(db, 'SELECT * FROM leg WHERE legId=? AND streamId=?', args.legId ?? null, stream.streamId);
  if (!leg) fail(404, 'LEG_NOT_FOUND', 'Нога отправления не найдена');
  requireLegRevision(ctx.expected, leg);
  requireActiveLeg(db, stream, leg);
  if (args.refresh === true) {
    const evaluation = evaluateLeg(db, { stream, batch, leg, now, purpose: 'dispatch' });
    return { outcome: evaluation.outcome, item: publicItem(one(db, 'SELECT * FROM item WHERE itemId=?', leg.itemId), leg), decision: null, placement: null, hold: null, evaluationReason: evaluation.reason ?? null };
  }
  const purpose = args.purpose;
  if (!['dispatch', 'stage', 'move', 'remove'].includes(purpose)) fail(400, 'MALFORMED', 'purpose должен быть dispatch, stage, move или remove');
  if (one(db, "SELECT decisionId FROM pending_action WHERE batchId=? AND itemId=? AND state IN ('pending','uncertain')", batch.batchId, leg.itemId)) {
    fail(409, 'PENDING_PHYSICAL_ACTION', 'У отправления уже есть незавершённое действие');
  }
  if (['dispatch', 'stage'].includes(purpose) && one(db, 'SELECT placementId FROM placement WHERE batchId=? AND itemId=? AND active=1', batch.batchId, leg.itemId)) {
    fail(409, 'DUPLICATE_PLACEMENT', 'Для перемещения нужно указать исходное размещение');
  }
  if (purpose === 'remove') {
    if (!args.placementId) fail(400, 'MALFORMED', 'Для удаления нужен placementId');
    const placement = one(db, 'SELECT * FROM placement WHERE placementId=? AND batchId=? AND active=1', args.placementId ?? null, batch.batchId);
    if (!placement || placement.itemId !== leg.itemId) fail(404, 'PLACEMENT_NOT_FOUND', 'Активное размещение не найдено');
    const decisionId = newId(db, 'decision', 'D', stream.streamId);
    const bin = one(db, 'SELECT * FROM bin WHERE binId=?', placement.binId);
    requireOpenUnlockedBin(db, batch, bin);
    const deps = dependenciesFor(db, stream, batch, leg, { plan: one(db, 'SELECT * FROM plan WHERE streamId=? AND active=1', stream.streamId), factIds: [] }, [bin]);
    run(db, `INSERT INTO decision(decisionId,streamId,batchId,legId,itemId,actorId,purpose,eligibility,outcome,reason,candidatePairsJson,binIdsJson,chosenBinId,leaseUntil,dependenciesJson,targetBinId,placementId,state,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      decisionId, stream.streamId, batch.batchId, leg.legId, leg.itemId, actor.actorId, 'remove', 'due', 'certified', null,
      '[]', JSON.stringify([bin.binId]), bin.binId, now + 120000, JSON.stringify(deps), null, placement.placementId, 'live', now);
    run(db, `INSERT INTO pending_action(decisionId,itemId,actorId,batchId,purpose,binIdsJson,placementId,state,createdAt,leaseUntil,resolvedAt,resolutionId)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, decisionId, leg.itemId, actor.actorId, batch.batchId, 'remove', JSON.stringify([bin.binId]), placement.placementId, 'pending', now, now + 120000, null, null);
    return { outcome: 'certified', item: publicItem(one(db, 'SELECT * FROM item WHERE itemId=?', leg.itemId), leg), decision: publicDecision(one(db, 'SELECT * FROM decision WHERE decisionId=?', decisionId)), placement: null, hold: null };
  }
  let placement = null;
  let excludeItemId = null;
  if (purpose === 'move') {
    if (!args.placementId) fail(400, 'MALFORMED', 'Для перемещения нужен активный placementId');
    placement = one(db, 'SELECT * FROM placement WHERE placementId=? AND batchId=? AND active=1', args.placementId ?? null, batch.batchId);
    if (!placement || placement.itemId !== leg.itemId) fail(404, 'PLACEMENT_NOT_FOUND', 'Активное размещение не найдено');
    if (!args.targetBinId) fail(400, 'MALFORMED', 'Для перемещения нужен targetBinId');
    const source = one(db, 'SELECT * FROM bin WHERE binId=?', placement.binId);
    requireOpenUnlockedBin(db, batch, source);
    if (source.binId === args.targetBinId) fail(422, 'NO_FIT', 'Назначение должно отличаться от источника');
    excludeItemId = leg.itemId;
  }
  const evaluation = evaluateLeg(db, { stream, batch, leg, now, purpose, targetBinId: args.targetBinId ?? null, excludeItemId });
  const decision = createDecision(db, { stream, batch, actor, leg, evaluation, purpose, now, targetBinId: args.targetBinId ?? null, placementId: placement?.placementId ?? null });
  return { outcome: evaluation.outcome, item: publicItem(one(db, 'SELECT * FROM item WHERE itemId=?', leg.itemId), leg), decision: publicDecision(decision), placement: null, hold: null };
}

function requireOpenUnlockedBin(db, batch, bin) {
  if (bin.state !== 'open') fail(422, 'BIN_CLOSED', 'Ёмкость закрыта');
  if (pendingForBin(db, batch.batchId, bin.binId)) fail(409, 'PENDING_PHYSICAL_ACTION', 'Ёмкость закреплена за незавершённым действием');
}

function validateCue(db, { batch, actor, decisionId, now, purposes }) {
  const decision = one(db, 'SELECT * FROM decision WHERE decisionId=? AND batchId=?', decisionId ?? null, batch.batchId);
  if (!decision) fail(404, 'DECISION_NOT_FOUND', 'Решение не найдено');
  if (!purposes.includes(decision.purpose)) fail(422, 'WRONG_PHYSICAL_PURPOSE', 'Команда не соответствует записанному физическому действию');
  if (decision.actorId !== actor.actorId) fail(403, 'CUE_OWNED_BY_OTHER_ACTOR', 'Физическое действие закреплено за другим исполнителем');
  if (decision.state !== 'live') fail(409, 'STALE_DEPENDENCY', 'Решение уже недействительно');
  if (!decision.leaseUntil || now >= decision.leaseUntil) fail(409, 'LEASE_EXPIRED', 'Срок авторизации физического действия истёк');
  const pending = one(db, 'SELECT * FROM pending_action WHERE decisionId=?', decisionId);
  if (!pending || pending.state !== 'pending') fail(409, 'PHYSICAL_ACTION_CLOSED', 'Физическое действие уже закрыто или требует расследования');
  for (const bound of parseJson(decision.dependenciesJson, {}).binRevisions ?? []) {
    const bin = one(db, 'SELECT token,revision FROM bin WHERE binId=? AND batchId=?', bound.binId, batch.batchId);
    if (!bin || bin.revision !== bound.revision || (bound.token && bin.token !== bound.token)) {
      fail(409, 'STALE_DEPENDENCY', 'Физическая ёмкость изменилась после подсказки');
    }
  }
  return { decision, pending };
}

function cueEvidenceMatches(decision, evaluation) {
  const dependencies = parseJson(decision.dependenciesJson, {});
  return dependencies.planId === (evaluation.plan?.planId ?? null)
    && digestCanonical(dependencies.factIds ?? []) === digestCanonical(evaluation.factIds ?? []);
}

function placeResult(db, ctx) {
  const { stream, batch, actor, args, expected } = ctx;
  requireRole(actor, ['O'], 'Подтверждение размещения');
  const now = stream.clockAt;
  const { decision } = validateCue(db, { stream, batch, actor, decisionId: args.decisionId, now, purposes: ['dispatch', 'stage'] });
  const bin = one(db, 'SELECT * FROM bin WHERE binId=?', decision.chosenBinId);
  if (!bin || bin.token !== args.binToken) fail(422, 'TOKEN_MISMATCH', 'Токен ёмкости не совпадает с выданной подсказкой');
  requireBinRevisions(db, expected, [bin.binId]);
  if (bin.state !== 'open') fail(422, 'BIN_CLOSED', 'Ёмкость закрыта');
  const leg = one(db, 'SELECT * FROM leg WHERE legId=?', decision.legId);
  const evaluation = evaluateLeg(db, { stream, batch, leg, now, purpose: decision.purpose, targetBinId: bin.binId, excludeItemId: decision.itemId });
  if (!cueEvidenceMatches(decision, evaluation) || evaluation.outcome !== (decision.purpose === 'dispatch' ? 'certified' : 'stage_offer')) {
    run(db, `UPDATE decision SET state='blocked' WHERE decisionId=?`, decision.decisionId);
    fail(409, 'STALE_DEPENDENCY', 'Маршрут или доказательства изменились до размещения', { reason: evaluation.reason });
  }
  if (!evaluation.bins.some((candidate) => candidate.binId === bin.binId)) {
    run(db, `UPDATE decision SET state='blocked' WHERE decisionId=?`, decision.decisionId);
    fail(409, 'STALE_DEPENDENCY', 'Ёмкость больше не входит в допустимый след решения');
  }
  const usage = capacityUsage(db, batch.batchId, bin.binId, now, decision.itemId);
  const weight = evaluation.weightG;
  if (usage.unknown || !Number.isSafeInteger(weight) || usage.usedG + weight > bin.capacityG) {
    fail(422, 'NO_CAPACITY', 'Агрегатная вместимость была исчерпана до подтверждения');
  }
  const placementId = newId(db, 'placement', 'P', stream.streamId);
  const mode = decision.purpose === 'stage' ? 'staged' : 'dispatch';
  try {
    run(db, `INSERT INTO placement(placementId,streamId,itemId,legId,batchId,binId,decisionId,confirmedAt,actorId,mode,active,observationId,reversalEventId)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      placementId, stream.streamId, decision.itemId, decision.legId, batch.batchId, bin.binId, decision.decisionId, now, actor.actorId, mode, 1, null, null);
  } catch (error) {
    fail(409, 'DUPLICATE_PLACEMENT', 'У отправления уже есть активное физическое размещение');
  }
  run(db, `UPDATE reservation SET disposition='converted',maxWeightG=MAX(maxWeightG,?) WHERE decisionId=? AND disposition='live'`, evaluation.weightG, decision.decisionId);
  run(db, `UPDATE pending_action SET state='resolved',resolvedAt=? WHERE decisionId=?`, now, decision.decisionId);
  run(db, 'UPDATE bin SET revision=revision+1 WHERE binId=?', bin.binId);
  stalePartialScope(db, batch);
  const placement = one(db, 'SELECT p.*,b.token FROM placement p JOIN bin b ON b.binId=p.binId WHERE placementId=?', placementId);
  return { placementId, binIds: [bin.binId], recountRequired: true, placement: publicPlacement(placement) };
}

function moveResult(db, ctx) {
  const { stream, batch, actor, args, expected } = ctx;
  requireRole(actor, ['O'], 'Перемещение');
  const now = stream.clockAt;
  const { decision } = validateCue(db, { stream, batch, actor, decisionId: args.decisionId, now, purposes: ['move'] });
  const placement = one(db, 'SELECT * FROM placement WHERE placementId=? AND batchId=? AND active=1', args.placementId ?? null, batch.batchId);
  if (!placement || placement.placementId !== decision.placementId) fail(404, 'PLACEMENT_NOT_FOUND', 'Активное исходное размещение не найдено');
  const fromBin = one(db, 'SELECT * FROM bin WHERE binId=?', placement.binId);
  const toBin = one(db, 'SELECT * FROM bin WHERE binId=?', decision.chosenBinId);
  if (!fromBin || fromBin.token !== args.fromToken || !toBin || toBin.token !== args.toToken) fail(422, 'TOKEN_MISMATCH', 'Токены источника или назначения не совпадают с инструкцией');
  requireBinRevisions(db, expected, [fromBin.binId, toBin.binId]);
  if (fromBin.state !== 'open' || toBin.state !== 'open') fail(422, 'BIN_CLOSED', 'Целевая ёмкость закрыта');
  const leg = one(db, 'SELECT * FROM leg WHERE legId=?', decision.legId);
  const evaluation = evaluateLeg(db, { stream, batch, leg, now, purpose: 'move', targetBinId: toBin.binId, excludeItemId: decision.itemId });
  if (!cueEvidenceMatches(decision, evaluation) || evaluation.outcome !== 'certified' || !evaluation.bins.some((candidate) => candidate.binId === toBin.binId)) {
    run(db, `UPDATE pending_action SET state='uncertain' WHERE decisionId=?`, decision.decisionId);
    fail(409, 'STALE_DEPENDENCY', 'Маршрут изменился после записанной инструкции перемещения; физическая сохранность требует расследования');
  }
  run(db, 'UPDATE placement SET active=0,reversalEventId=? WHERE placementId=?', decision.decisionId, placement.placementId);
  const newPlacementId = newId(db, 'placement', 'P', stream.streamId);
  run(db, `INSERT INTO placement(placementId,streamId,itemId,legId,batchId,binId,decisionId,confirmedAt,actorId,mode,active,observationId,reversalEventId)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    newPlacementId, stream.streamId, decision.itemId, decision.legId, batch.batchId, toBin.binId, decision.decisionId, now, actor.actorId, 'dispatch', 1, null, null);
  run(db, `UPDATE reservation SET disposition='converted',maxWeightG=MAX(maxWeightG,?) WHERE decisionId=? AND disposition='live'`, evaluation.weightG, decision.decisionId);
  run(db, `UPDATE pending_action SET state='resolved',resolvedAt=? WHERE decisionId=?`, now, decision.decisionId);
  run(db, 'UPDATE bin SET revision=revision+1 WHERE binId IN (?,?)', fromBin.binId, toBin.binId);
  stalePartialScope(db, batch);
  return { placementId: newPlacementId, binIds: [fromBin.binId, toBin.binId], recountRequired: true };
}

function removeResult(db, ctx) {
  const { stream, batch, actor, args, expected } = ctx;
  requireRole(actor, ['O'], 'Изъятие из ёмкости');
  const now = stream.clockAt;
  const { decision } = validateCue(db, { stream, batch, actor, decisionId: args.decisionId, now, purposes: ['remove'] });
  const placement = one(db, 'SELECT * FROM placement WHERE placementId=? AND batchId=? AND active=1', args.placementId ?? null, batch.batchId);
  if (!placement || placement.placementId !== decision.placementId) fail(404, 'PLACEMENT_NOT_FOUND', 'Активное размещение не найдено');
  const bin = one(db, 'SELECT * FROM bin WHERE binId=?', placement.binId);
  if (!bin || bin.token !== args.binToken) fail(422, 'TOKEN_MISMATCH', 'Токен ёмкости не совпадает с инструкцией');
  if (bin.state !== 'open') fail(422, 'BIN_CLOSED', 'Ёмкость закрыта');
  requireBinRevisions(db, expected, [bin.binId]);
  run(db, 'UPDATE placement SET active=0,reversalEventId=? WHERE placementId=?', decision.decisionId, placement.placementId);
  run(db, `UPDATE pending_action SET state='resolved',resolvedAt=? WHERE decisionId=?`, now, decision.decisionId);
  run(db, 'UPDATE bin SET revision=revision+1 WHERE binId=?', bin.binId);
  stalePartialScope(db, batch);
  return { placementId: placement.placementId, binIds: [bin.binId], recountRequired: true };
}

function saveBinResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['O'], 'Ведение ёмкости');
  const now = stream.clockAt;
  if (typeof args.token !== 'string' || !args.token.trim() || args.token.trim() !== args.token
    || (args.floorOrder != null && !Number.isSafeInteger(args.floorOrder)) || (args.grossG != null && (!Number.isSafeInteger(args.grossG) || args.grossG < 0))) {
    fail(400, 'MALFORMED', 'Неверный токен, порядок или вес ёмкости');
  }
  const model = Object.hasOwn(MODEL_CATALOG, args.model) ? MODEL_CATALOG[args.model] : null;
  if (!model) fail(400, 'MALFORMED', 'Неизвестная модель ёмкости; используйте training-small, training-medium, training-large или training-shelf');
  const purpose = args.purpose;
  if (!['dispatch', 'shelf'].includes(purpose)) fail(400, 'MALFORMED', 'purpose должен быть dispatch или shelf');
  if (purpose === 'dispatch' && (!args.containerDir || !args.waybillDir)) fail(400, 'MALFORMED', 'Для отправной ёмкости нужны оба направления');
  if (purpose === 'shelf' && (args.containerDir || args.waybillDir)) fail(400, 'MALFORMED', 'Полка должна быть ненаправленной');
  let bin;
  if (args.binId === null || args.binId === undefined) {
    const binId = newId(db, 'bin', 'B', stream.streamId);
    if (one(db, 'SELECT * FROM bin WHERE batchId=? AND token=?', batch.batchId, args.token)) fail(409, 'DUPLICATE_BIN_TOKEN', 'Физический токен уже используется в этом офисе');
    run(db, `INSERT INTO bin(binId,batchId,token,floorOrder,location,purpose,containerDir,waybillDir,contentType,type,model,number,seal,dimensionsMm,capacityG,tareG,grossG,weightMode,state,revision,allocationEpoch,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      binId, batch.batchId, args.token, args.floorOrder ?? 100, args.location ?? 'не указано', purpose,
      args.containerDir ?? null, args.waybillDir ?? null, args.contentType ?? null, args.type ?? null, args.model,
      args.number ?? null, args.seal ?? null, JSON.stringify(model.dimensionsMm), model.capacityG, model.tareG,
      args.grossG ?? null, args.weightMode ?? 'calculated', 'open', 1, 1, now);
    bin = one(db, 'SELECT * FROM bin WHERE binId=?', binId);
  } else {
    bin = one(db, 'SELECT * FROM bin WHERE binId=? AND batchId=?', args.binId ?? null, batch.batchId);
    if (!bin) fail(404, 'BIN_NOT_FOUND', 'Ёмкость не найдена');
    requireOpenUnlockedBin(db, batch, bin);
    if (one(db, 'SELECT placementId FROM placement WHERE batchId=? AND binId=? AND active=1', batch.batchId, bin.binId)) fail(422, 'BIN_OCCUPIED', 'Сначала освободите ёмкость');
    if (args.token !== bin.token && one(db, 'SELECT * FROM bin WHERE batchId=? AND token=?', batch.batchId, args.token)) fail(409, 'DUPLICATE_BIN_TOKEN', 'Физический токен уже используется');
    run(db, `UPDATE bin SET token=?,floorOrder=?,location=?,purpose=?,containerDir=?,waybillDir=?,contentType=?,type=?,model=?,number=?,seal=?,dimensionsMm=?,capacityG=?,tareG=?,grossG=?,weightMode=?,revision=revision+1 WHERE binId=?`,
      args.token, args.floorOrder ?? bin.floorOrder, args.location ?? bin.location, purpose, args.containerDir ?? null, args.waybillDir ?? null,
      args.contentType ?? null, args.type ?? null, args.model, args.number ?? null, args.seal ?? null,
      JSON.stringify(model.dimensionsMm), model.capacityG, model.tareG, args.grossG ?? null, args.weightMode ?? bin.weightMode, bin.binId);
    bin = one(db, 'SELECT * FROM bin WHERE binId=?', bin.binId);
  }
  stalePartialScope(db, batch);
  return { binId: bin.binId, revision: bin.revision };
}

function observationDifferences(db, batch, bin, evidence) {
  const expected = all(db, `SELECT itemId FROM placement WHERE batchId=? AND binId=? AND active=1 ORDER BY itemId ASC`, batch.batchId, bin.binId).map((row) => row.itemId);
  const actual = [...new Set(evidence.itemIds ?? [])].sort();
  const differences = [];
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    differences.push({ code: 'INVENTORY_MISMATCH', subjectId: bin.binId, expected, actual, evidenceIds: [] });
  }
  return differences;
}

function observeResult(db, ctx) {
  const { stream, batch, actor, args, expected } = ctx;
  requireRole(actor, ['O', 'C'], 'Наблюдение');
  const now = stream.clockAt;
  const kind = args.kind;
  if (!['inventory', 'paper', 'custodyUncertain', 'custodyOffBin', 'retained'].includes(kind)) fail(400, 'MALFORMED', 'Неподдерживаемый вид наблюдения');
  let subjectKind = 'item';
  let subjectId = args.subjectId;
  let bound = {};
  let differences = [];
  if (kind === 'inventory') {
    const evidence = args.evidence ?? {};
    const bin = one(db, 'SELECT * FROM bin WHERE batchId=? AND token=?', batch.batchId, evidence.binToken);
    if (!bin) fail(404, 'BIN_NOT_FOUND', 'Ёмкость с указанным токеном не найдена');
    subjectKind = 'bin';
    subjectId = bin.binId;
    requireBinRevisions(db, expected, [bin.binId]);
    if (one(db, 'SELECT receiptId FROM receipt WHERE batchId=?', batch.batchId)) fail(409, 'BATCH_RELEASED', 'Смена уже передана');
    if (!Array.isArray(evidence.itemIds) || evidence.itemIds.some(id => typeof id !== 'string' || !id) || new Set(evidence.itemIds).size !== evidence.itemIds.length) fail(400, 'MALFORMED', 'itemIds должны быть уникальным массивом');
    if (!Number.isSafeInteger(evidence.grossG) || evidence.grossG < 0) fail(400, 'MALFORMED', 'grossG должен быть неотрицательным целым числом грамм');
    if (typeof evidence.seal !== 'string' || !evidence.seal) fail(400, 'MALFORMED', 'Нужен номер пломбы');
    bound = { binRevision: bin.revision };
    differences = observationDifferences(db, batch, bin, evidence);
  } else if (kind === 'paper') {
    const evidence = args.evidence ?? {};
    const attempt = printResource(db, batch, evidence.attemptId, true);
    if (args.subjectId !== attempt.attemptId) fail(400, 'MALFORMED', 'Наблюдение относится к другой попытке');
    const documentRow = one(db, 'SELECT * FROM document WHERE docId=?', attempt.docId);
    subjectKind = 'printAttempt';
    subjectId = attempt.attemptId;
    requireDocRevision(expected, documentRow);
    if (!Array.isArray(evidence.copies)) fail(400, 'MALFORMED', 'copies должен быть массивом');
    if (typeof evidence.queueStopped !== 'boolean' || typeof evidence.printContextClosed !== 'boolean') {
      fail(400, 'MALFORMED', 'Нужны булевы queueStopped и printContextClosed после терминальной проверки');
    }
    for (const copy of evidence.copies) {
      if (!copy || !['tray', 'attached', 'pickup', 'damaged'].includes(copy.location)) fail(400, 'MALFORMED', 'Недопустимое место бумажной копии');
      if (!Array.isArray(copy.pageNumbers) || !copy.pageNumbers.length || new Set(copy.pageNumbers).size !== copy.pageNumbers.length || copy.pageNumbers.some((n) => !Number.isSafeInteger(n) || n <= 0)) {
        fail(400, 'MALFORMED', 'Номера страниц должны быть уникальными положительными целыми');
      }
    }
    if (one(db, 'SELECT receiptId FROM receipt WHERE batchId=?', batch.batchId) && attempt.mode !== 'archive') fail(409, 'BATCH_RELEASED', 'Смена уже передана');
    bound = { docRevision: documentRow.revision, attemptRevision: attempt.claimedAt ?? null };
  } else if (kind === 'custodyUncertain') {
    const evidence = args.evidence ?? {};
    if (!evidence.itemId || !Array.isArray(evidence.possibleBinIds) || !evidence.basis) fail(400, 'MALFORMED', 'Нужны itemId, possibleBinIds и basis');
    subjectKind = 'item';
    subjectId = evidence.itemId;
    const pending = one(db, `SELECT * FROM pending_action WHERE itemId=? AND batchId=? AND state='pending' ORDER BY createdAt DESC LIMIT 1`, evidence.itemId, batch.batchId);
    if (!pending || pending.actorId !== actor.actorId) fail(422, 'CUSTODY_UNRESOLVED', 'Нужна собственная незавершённая инструкция');
    const bins = parseJson(pending.binIdsJson, []).sort();
    if (digestCanonical([...new Set(evidence.possibleBinIds)].sort()) !== digestCanonical(bins)) fail(422, 'CUSTODY_UNRESOLVED', 'Укажите все ёмкости инструкции');
    run(db, "UPDATE pending_action SET state='uncertain' WHERE decisionId=?", pending.decisionId);
    ensureHold(db, { stream, batch, subjectKind: 'item', subjectId, code: 'CUSTODY_UNRESOLVED', evidence: bins, basis: evidence.basis, now });
  } else if (kind === 'retained') {
    requireRole(actor, ['O', 'C'], 'Наблюдение хранения');
    const evidence = args.evidence ?? {};
    const leg = typeof evidence.legId === 'string' && one(db, 'SELECT l.* FROM due d JOIN leg l USING(legId) WHERE d.batchId=? AND d.legId=? AND d.itemId=?', batch.batchId, evidence.legId,
      typeof subjectId === 'string' ? subjectId : null);
    if (!leg || typeof evidence.location !== 'string' || !evidence.location.trim()
      || evidence.location !== evidence.location.trim() || evidence.location === 'shelf-observed'
      || typeof evidence.basis !== 'string' || !evidence.basis.trim()) fail(400, 'MALFORMED', 'Нужны нога, наблюдаемое место и основание');
    requireActiveLeg(db, stream, leg);
    requireLegRevision(expected, leg);
    if (one(db, 'SELECT 1 FROM receipt WHERE batchId=?', batch.batchId)) fail(409, 'BATCH_RELEASED', 'Смена уже передана');
    const last = one(db, 'SELECT * FROM placement WHERE batchId=? AND itemId=? ORDER BY rowid DESC LIMIT 1', batch.batchId, leg.itemId);
    if (last?.active || last?.actorId === actor.actorId
      || one(db, "SELECT 1 FROM pending_action WHERE batchId=? AND itemId=? AND state IN ('pending','uncertain')", batch.batchId, leg.itemId)
      || one(db, 'SELECT 1 FROM bin WHERE batchId=? AND ? IN (binId,token,number,location)', batch.batchId, evidence.location)) {
      fail(422, 'CUSTODY_UNRESOLVED', 'Нужно независимое наблюдение вне зарегистрированных ёмкостей');
    }
    bound = { legId: leg.legId, legRevision: leg.revision, placementId: last?.placementId ?? null };
  } else {
    const evidence = args.evidence ?? {};
    if (!evidence.decisionId || !evidence.location || !evidence.basis) fail(400, 'MALFORMED', 'Нужны decisionId, location и basis для custodyOffBin');
    subjectKind = 'item';
    subjectId = args.subjectId;
    const pending = one(db, "SELECT * FROM pending_action WHERE decisionId=? AND batchId=? AND itemId=? AND state IN ('pending','uncertain')",
      evidence.decisionId, batch.batchId, subjectId ?? null);
    if (!pending || pending.actorId === actor.actorId || one(db, "SELECT binId FROM bin WHERE batchId=? AND purpose='dispatch' AND (token=? OR binId=?)",
      batch.batchId, evidence.location, evidence.location)) fail(422, 'CUSTODY_UNRESOLVED', 'Нужно независимое наблюдение вне исходящих ёмкостей для этой инструкции');
  }
  const observationId = newId(db, 'observation', 'O', stream.streamId);
  run(db, `INSERT INTO observation(observationId,streamId,actorId,role,at,subjectKind,subjectId,boundRevisionsJson,kind,evidenceJson,fixture)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    observationId, stream.streamId, actor.actorId, actor.role, now, subjectKind, subjectId, JSON.stringify(bound), kind,
    JSON.stringify(args.evidence ?? {}), 1);
  if (kind === 'inventory') {
    const bin = one(db, 'SELECT * FROM bin WHERE binId=?', subjectId);
    const evidence = args.evidence;
    if ((bin.state === 'closed' && (differences.length || evidence.fitObserved !== true
      || evidence.grossG !== bin.grossG || evidence.seal !== bin.seal))
      || (bin.purpose === 'shelf' && differences.length)) {
      ensureHold(db, { stream, batch, subjectKind: 'bin', subjectId, code: 'INVENTORY_MISMATCH',
        evidence: ['contrary and current inventories'], basis: observationId, now });
    }
  }
  if (kind === 'paper') {
    const evidence = args.evidence ?? {};
    const attempt = one(db, 'SELECT * FROM print_attempt WHERE attemptId=?', evidence.attemptId);
    const prior = all(db, "SELECT * FROM observation WHERE streamId=? AND subjectId=? AND kind='paper' AND observationId<>? ORDER BY rowid DESC",
      stream.streamId, attempt.attemptId, observationId).find(row => parseJson(row.boundRevisionsJson, {}).attemptRevision === attempt.claimedAt);
    const priorEvidence = parseJson(prior?.evidenceJson, {});
    const contrary = priorEvidence.queueStopped === true && priorEvidence.printContextClosed === true
      && Boolean(priorEvidence.copies?.length) !== Boolean(evidence.copies.length);
    if (contrary || attempt.state === 'accounted' || (attempt.state === 'cancelled' && evidence.copies.length)) {
      run(db, "UPDATE print_attempt SET state='escalated',inspectionStatus='unresolved' WHERE attemptId=?", attempt.attemptId);
    }
    for (const copy of evidence.copies) {
      const copyId = newId(db, 'copy', 'C', stream.streamId);
      run(db, `INSERT INTO copy(copyId,streamId,attemptId,docId,renderHash,observedDocId,observedRevision,pageNumbersJson,location,observationId,disposition,observedAttemptId,binToken,createdAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        copyId, stream.streamId, attempt.attemptId, attempt.docId,
        attempt.renderHash, copy.observedDocId ?? null, copy.observedRevision ?? null,
        JSON.stringify(copy.pageNumbers), copy.location, observationId, 'unaccounted', copy.observedAttemptId ?? null,
        copy.binToken ?? null, now);
    }
  }
  const shelf = kind === 'inventory' && one(db, "SELECT 1 FROM bin WHERE binId=? AND purpose='shelf'", subjectId);
  if (kind === 'retained' || shelf) {
    const approval = one(db, "SELECT * FROM partial_approval WHERE batchId=? AND status='active'", batch.batchId);
    if (approval && validatePartialEntries(releaseScope(db, batch, approval), parseJson(approval.entriesJson, [])).length) {
      stalePartialScope(db, batch);
    }
  }
  return { observationId, differences };
}

function closeResult(db, ctx) {
  const { stream, batch, actor, args, expected } = ctx;
  requireRole(actor, ['O'], 'Закрытие ёмкости');
  const now = stream.clockAt;
  const bin = one(db, 'SELECT * FROM bin WHERE binId=? AND batchId=?', args.binId ?? null, batch.batchId);
  if (!bin) fail(404, 'BIN_NOT_FOUND', 'Ёмкость не найдена');
  requireBinRevisions(db, expected, [bin.binId]);
  if (bin.state !== 'open') fail(422, 'BIN_CLOSED', 'Ёмкость уже закрыта');
  const observation = one(db, `SELECT * FROM observation WHERE observationId=? AND kind='inventory' AND subjectId=? AND streamId=?`, args.observationId ?? null, bin.binId, stream.streamId);
  if (!observation) fail(404, 'OBSERVATION_NOT_FOUND', 'Наблюдение инвентаризации не найдено для этой ёмкости');
  const currentInventory = one(db, "SELECT observationId FROM observation WHERE streamId=? AND subjectId=? AND kind='inventory' AND json_extract(boundRevisionsJson,'$.binRevision')=? ORDER BY rowid DESC LIMIT 1", stream.streamId, bin.binId, bin.revision);
  if (currentInventory?.observationId !== observation.observationId) fail(409, 'STALE_INVENTORY', 'Нужен текущий пересчёт');
  const evidence = parseJson(observation.evidenceJson, {});
  const bound = parseJson(observation.boundRevisionsJson, {});
  if (bound.binRevision !== bin.revision) fail(409, 'STALE_BIN_REVISION', 'Пересчёт относится к другой ревизии ёмкости');
  if (evidence.binToken !== bin.token) fail(422, 'TOKEN_MISMATCH', 'Пересчёт относится к другому физическому токену');
  if (evidence.fitObserved !== true) fail(422, 'FIT_NOT_OBSERVED', 'Нужен положительный свидетель загруженной и закрываемой ёмкости');
  const placements = all(db, `SELECT p.*,i.weightG FROM placement p JOIN item i ON i.itemId=p.itemId WHERE p.batchId=? AND p.binId=? AND p.active=1 ORDER BY p.itemId ASC`, batch.batchId, bin.binId);
  const expectedIds = placements.map((row) => row.itemId).sort();
  const observedIds = [...new Set(evidence.itemIds ?? [])].sort();
  if (JSON.stringify(expectedIds) !== JSON.stringify(observedIds)) fail(422, 'INVENTORY_MISMATCH', 'Наблюдаемый состав не совпадает с размещениями');
  const confirmers = new Set(placements.map((row) => row.actorId));
  if (confirmers.has(observation.actorId)) fail(422, 'WITNESS_NOT_INDEPENDENT', 'Пересчёт должен выполнить не подтверждавший размещение сотрудник');
  const weights = placements.map(row => placementWeight(db, row, now));
  const expectedNet = weights.reduce((sum, weight) => sum + (weight ?? 0), 0);
  const netObserved = evidence.grossG - bin.tareG;
  if (netObserved < 0 || netObserved > bin.capacityG) fail(422, 'OVERWEIGHT_ACTUAL', 'Фактический вес превышает вместимость или меньше тары');
  if (Math.abs(netObserved - expectedNet) > 20) fail(422, 'WEIGHT_MISMATCH', 'Наблюдаемый вес отличается от ожидаемого более чем на 20 г');
  const pending = all(db, `SELECT * FROM pending_action WHERE batchId=? AND state IN ('pending','uncertain')`, batch.batchId)
    .filter((row) => parseJson(row.binIdsJson, []).includes(bin.binId));
  if (pending.length) fail(422, 'PENDING_PHYSICAL_ACTION', 'Есть незавершённое физическое действие, затрагивающее ёмкость');
  const certified = new Set(releaseScope(db, batch).included.map(item => item.placement.placementId));
  if (bin.purpose !== 'dispatch' || !placements.length || weights.some(weight => weight === null)
    || placements.some(row => row.mode !== 'dispatch' || !certified.has(row.placementId))) {
    fail(422, 'BIN_NOT_CERTIFIABLE', 'Содержимое не подлежит сертификации');
  }
  run(db, 'UPDATE bin SET state=?, seal=?, grossG=? WHERE binId=?', 'closed', evidence.seal, evidence.grossG, bin.binId);
  const labelInput = {
    office: batch.office,
    datasetLabel: stream.datasetLabel,
    date: iso(now).slice(0, 10),
    bin: {
      binId: bin.binId,
      token: bin.token,
      number: bin.number,
      seal: evidence.seal,
      contentType: bin.contentType,
      type: bin.type,
      model: bin.model,
      containerDir: bin.containerDir,
    },
    items: placements.map((row, index) => ({ itemId: row.itemId, weightG: weights[index] })),
    netG: expectedNet,
    grossG: evidence.grossG,
  };
  const existing = one(db, `SELECT * FROM document WHERE kind='label' AND subjectId=? AND revision=?`, bin.binId, bin.revision);
  if (!existing) {
    const docId = newId(db, 'document', 'DOC-L', stream.streamId);
    const doc = makeDocument('label', bin.binId, batch.batchId, bin.revision, 'label-100x70-v1', { ...labelInput, docId }, now);
    run(db, `INSERT INTO document(docId,streamId,kind,subjectId,batchId,revision,status,templateId,inputsJson,inputDigest,renderHash,renderBytes,pageCount,generatedAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      docId, stream.streamId, 'label', bin.binId, batch.batchId, bin.revision, 'current', doc.templateId,
      doc.inputsJson, doc.inputDigest, doc.renderHash, doc.renderBytes, doc.pageCount, now);
  }
  const label = one(db, `SELECT * FROM document WHERE kind='label' AND subjectId=? AND revision=?`, bin.binId, bin.revision);
  return { binId: bin.binId, revision: bin.revision, labelDocId: label.docId };
}

function supersedeDocuments(db, batchId, reason, affected = () => true) {
  const docs = all(db, `SELECT * FROM document WHERE batchId=? AND status='current'`, batchId).filter(affected);
  for (const doc of docs) {
    run(db, `UPDATE document SET status='superseded' WHERE docId=?`, doc.docId);
    run(db, `UPDATE copy SET disposition='unaccounted' WHERE docId=? AND disposition='effective'`, doc.docId);
    const clock = one(db, 'SELECT clockAt FROM stream WHERE streamId=?', doc.streamId).clockAt;
    run(db, "UPDATE print_attempt SET state='cancelled',possibleOutput=0,cancelledAt=? WHERE docId=? AND mode<>'archive' AND state='requested' AND claimedAt IS NULL", clock, doc.docId);
  }
  return docs.map((doc) => ({ table: 'document', key: doc.docId, row: { docId: doc.docId, status: 'superseded', reason } }));
}

function reopenResult(db, ctx) {
  const { batch, actor, args, expected } = ctx;
  requireRole(actor, ['S'], 'Вскрытие ёмкости');
  const bin = one(db, 'SELECT * FROM bin WHERE binId=? AND batchId=?', args.binId ?? null, batch.batchId);
  if (!bin) fail(404, 'BIN_NOT_FOUND', 'Ёмкость не найдена');
  requireBinRevisions(db, expected, [bin.binId]);
  if (bin.state !== 'closed') fail(422, 'BIN_OPEN', 'Ёмкость не закрыта');
  if (!args.reason) fail(400, 'MALFORMED', 'Нужна причина вскрытия');
  run(db, `UPDATE bin SET state='open',revision=revision+1 WHERE binId=?`, bin.binId);
  stalePartialScope(db, batch);
  supersedeDocuments(db, batch.batchId, 'bin reopened', doc => doc.kind === 'form23a' || doc.subjectId === bin.binId);
  return { binId: bin.binId, revision: bin.revision + 1, labelDocId: null };
}

function form23aResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['O'], 'Формирование ф. 23а');
  const now = stream.clockAt;
  const currentApproval = one(db, "SELECT approvalId FROM partial_approval WHERE batchId=? AND status='active' ORDER BY rowid DESC LIMIT 1", batch.batchId);
  const approvalId = args.approvalId ?? currentApproval?.approvalId;
  const approval = approvalId ? validateApprovalForHandoff(db, stream, batch, approvalId, now) : null;
  const scope = releaseScope(db, batch, approval);
  const bins = releaseBins(scope);
  if (!bins.length) fail(422, 'EMPTY_RELEASE', 'Нет непустых ёмкостей для ф. 23а');
  if (one(db, "SELECT decisionId FROM pending_action WHERE batchId=? AND state IN ('pending','uncertain')", batch.batchId)) {
    fail(422, 'PENDING_PHYSICAL_ACTION', 'Сначала нужно завершить или расследовать физические действия');
  }
  if (approval ? validatePartialEntries(scope, scope.approvalEntries).length : scope.unresolved.length) {
    fail(422, 'DUE_UNRESOLVED', 'Не подтверждён полный состав выдачи');
  }
  for (const { binId, exact } of bins) {
    if (!exact) fail(422, 'INVENTORY_MISMATCH', 'Состав ёмкости выходит за пределы выдачи');
    if (one(db, 'SELECT state FROM bin WHERE binId=?', binId).state !== 'closed') fail(422, 'BIN_OPEN', 'Не все исходящие ёмкости закрыты');
  }
  const input = formInputs(db, { stream, batch, now, approval, scope });
  if (input.bins.some(bin => !bin.labelDocId)) fail(422, 'PAPER_MISMATCH', 'Нет текущего ярлыка исходящей ёмкости');
  const inputHash = digestCanonical(input);
  const existing = one(db, "SELECT * FROM document WHERE kind='form23a' AND subjectId=? AND status='current'", batch.batchId);
  if (existing && formMatches(db, existing, { stream, batch, now, approval, scope })) {
    return { docId: existing.docId, revision: existing.revision, renderHash: existing.renderHash };
  }
  const newRevision = (one(db, `SELECT COALESCE(MAX(revision),0)+1 AS revision FROM document WHERE kind='form23a' AND subjectId=?`, batch.batchId).revision);
  supersedeDocuments(db, batch.batchId, 'form inputs changed', doc => doc.kind === 'form23a');
  run(db, 'UPDATE batch SET frozenInputHash=? WHERE batchId=?', inputHash, batch.batchId);
  const docId = newId(db, 'document', 'DOC-F', stream.streamId);
  const doc = makeDocument('form23a', batch.batchId, batch.batchId, newRevision, 'form23a-a4-v1', { ...input, docId }, now);
  run(db, `INSERT INTO document(docId,streamId,kind,subjectId,batchId,revision,status,templateId,inputsJson,inputDigest,renderHash,renderBytes,pageCount,generatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    docId, stream.streamId, 'form23a', batch.batchId, batch.batchId, newRevision, 'current', doc.templateId,
    doc.inputsJson, doc.inputDigest, doc.renderHash, doc.renderBytes, doc.pageCount, now);
  return { docId, revision: newRevision, renderHash: doc.renderHash };
}

function printResource(db, batch, attemptId, allowHistoricalArchive = false) {
  const attempt = one(db, `SELECT pa.*,d.batchId FROM print_attempt pa JOIN document d USING(docId)
    WHERE pa.attemptId=? AND (d.batchId=? OR (?=1 AND pa.mode='archive' AND pa.streamId=?))`,
  attemptId ?? null, batch.batchId, Number(allowHistoricalArchive), batch.streamId);
  if (!attempt) fail(404, 'ATTEMPT_NOT_FOUND', 'Печатная попытка не найдена');
  return attempt;
}

function operationalDocumentCurrent(db, document, stream, batch) {
  if (document.status !== 'current' || one(db, 'SELECT receiptId FROM receipt WHERE batchId=?', batch.batchId)) return false;
  const now = stream.clockAt;
  if (document.kind === 'form23a') {
    const approvalId = parseJson(document.inputsJson, {}).approvalId;
    let approval = null;
    if (approvalId) {
      try { approval = validateApprovalForHandoff(db, stream, batch, approvalId, now); }
      catch (error) { if (error instanceof DomainError) return false; throw error; }
    }
    const scope = releaseScope(db, batch, approval);
    return !(approval ? validatePartialEntries(scope, scope.approvalEntries).length : scope.unresolved.length)
      && !one(db, "SELECT 1 FROM pending_action WHERE batchId=? AND state IN ('pending','uncertain')", batch.batchId)
      && releaseBins(scope).every(row => row.exact) && formMatches(db, document, { stream, batch, now, approval, scope });
  }
  const bin = one(db, "SELECT * FROM bin WHERE binId=? AND batchId=? AND state='closed'", document.subjectId, batch.batchId);
  if (!bin || bin.revision !== document.revision || pendingForBin(db, batch.batchId, bin.binId)) return false;
  if (openHold(db, batch.batchId, 'bin', bin.binId, 'INVENTORY_MISMATCH')) return false;
  const release = releaseBins(releaseScope(db, batch)).find(row => row.binId === bin.binId);
  return release?.exact && labelMatches(document, bin, release.placements);
}

function printerBusy(db) {
  return one(db, `SELECT * FROM print_attempt WHERE printerSlot='printer-1' AND state IN ('requested','claimed','escalated') ORDER BY requestedAt DESC LIMIT 1`);
}

function printResult(db, ctx) {
  const { stream, batch, actor, args, expected } = ctx;
  requireRole(actor, ['O'], 'Запрос печати');
  const now = stream.clockAt;
  const documentRow = one(db, `SELECT d.* FROM document d JOIN batch b USING(batchId) WHERE d.docId=? AND b.office=? AND (d.batchId=? OR ?='archive')`,
    args.docId ?? null, actor.office, batch.batchId, args.mode ?? null);
  if (!documentRow) fail(404, 'DOCUMENT_NOT_FOUND', 'Документ не найден');
  requireDocRevision(expected, documentRow);
  if (!['original', 'replacement', 'archive'].includes(args.mode)) fail(400, 'MALFORMED', 'mode должен быть original, replacement или archive');
  if (args.mode !== 'archive' && !operationalDocumentCurrent(db, documentRow, stream, batch)) fail(422, 'STALE_DOCUMENT', 'Нельзя выпускать оперативную копию заменённого документа');
  const busy = printerBusy(db);
  if (busy) fail(503, 'PRINTER_BUSY', 'Печатающее устройство занято нерасследованной попыткой', { attemptId: busy.attemptId });
  if (args.mode === 'replacement' && args.priorCopyId) {
    const prior = one(db, 'SELECT * FROM copy WHERE copyId=?', args.priorCopyId);
    if (!prior || prior.docId !== documentRow.docId) fail(404, 'COPY_NOT_FOUND', 'Предыдущая копия не найдена');
    if (!['voided', 'removed', 'no_output', 'escalated'].includes(prior.disposition)) {
      fail(422, 'PAPER_MISMATCH', 'Прежняя копия ещё не списана перед заменой');
    }
  }
  if (args.mode !== 'archive') {
    if (one(db, "SELECT 1 FROM copy c JOIN print_attempt pa USING(attemptId) JOIN document d ON d.docId=c.docId WHERE d.batchId=? AND c.disposition='unaccounted' AND pa.mode<>'archive'", batch.batchId)) {
      fail(422, 'PAPER_MISMATCH', 'Сначала учтите ранее выпущенную бумагу');
    }
    if (args.mode === 'replacement' && !args.priorCopyId
      && !one(db, "SELECT 1 FROM print_attempt WHERE docId=? AND mode<>'archive' AND state IN ('accounted','cancelled')", documentRow.docId)) {
      fail(400, 'MALFORMED', 'Замена требует учтённой предыдущей попытки');
    }
    const effective = one(db, `SELECT * FROM copy WHERE docId=? AND disposition='effective'`, documentRow.docId);
    if (effective) fail(422, 'PAPER_MISMATCH', 'Действующая копия уже существует; используйте замену после списания');
  }
  const attemptId = newId(db, 'print_attempt', 'PA', stream.streamId);
  run(db, `INSERT INTO print_attempt(attemptId,streamId,docId,renderHash,mode,requestedAt,claimedAt,deviceStatus,possibleOutput,inspectionStatus,actorId,printerSlot,state,cancelledAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    attemptId, stream.streamId, documentRow.docId, documentRow.renderHash, args.mode, now, null, 'none', 1, 'unresolved', actor.actorId, 'printer-1', 'requested', null);
  return { attemptId, claimPath: `/print/${attemptId}/claim` };
}

export function claimPrint(db, { attemptId, actor, commandId }) {
  if (!commandId || typeof commandId !== 'string') fail(400, 'MALFORMED', 'claim требует commandId');
  const result = immediateTransaction(db, () => {
    const stream = currentStream(db);
    const attempt = one(db, 'SELECT * FROM print_attempt WHERE attemptId=? AND streamId=?', attemptId, stream.streamId);
    if (!attempt) fail(404, 'ATTEMPT_NOT_FOUND', 'Печатная попытка не найдена');
    if (attempt.actorId !== actor.actorId && actor.role !== 'S') fail(403, 'FORBIDDEN_ROLE', 'Печать может забрать только автор запроса или супервизор');
    if (attempt.state !== 'requested' || attempt.claimedAt !== null) fail(409, 'PRINT_UNCERTAIN', 'Повторная выдача печатного тела запрещена');
    const documentRow = one(db, 'SELECT * FROM document WHERE docId=?', attempt.docId);
    if (!documentRow || documentRow.renderHash !== attempt.renderHash) fail(409, 'PRINT_UNCERTAIN', 'Документ изменился до выдачи печати');
    const batch = one(db, 'SELECT * FROM batch WHERE batchId=? AND office=?', documentRow.batchId, actor.office);
    if (!batch) fail(404, 'DOCUMENT_NOT_FOUND', 'Документ не найден');
    const input = { attemptId, commandId, docId: documentRow.docId, docRevision: documentRow.revision, inputDigest: documentRow.inputDigest };
    if (attempt.mode !== 'archive' && (batch.streamId !== stream.streamId || !operationalDocumentCurrent(db, documentRow, stream, batch))) {
      run(db, "UPDATE print_attempt SET state='cancelled',possibleOutput=0,cancelledAt=? WHERE attemptId=?", stream.clockAt, attemptId);
      appendEvent(db, { stream, actor, commandId, type: 'PRINT_CANCELLED', batchId: batch.batchId,
        payload: { input, result: { attemptId, possibleOutput: false }, changes: [] } });
      return null;
    }
    run(db, `UPDATE print_attempt SET claimedAt=?,state='claimed' WHERE attemptId=?`, stream.clockAt, attemptId);
    appendEvent(db, {
      stream, actor, commandId, type: 'PRINT_CLAIMED', batchId: documentRow.batchId,
      payload: { input, result: { attemptId, docId: documentRow.docId, renderHash: attempt.renderHash }, changes: [] },
      at: stream.clockAt,
    });
    const claimed = { ...attempt, claimedAt: stream.clockAt, state: 'claimed' };
    return { documentRow, claimed };
  });
  if (!result) fail(409, 'PRINT_UNCERTAIN', 'Документ был заменён до выдачи печати');
  return renderPrintableDocument(result.documentRow, result.claimed);
}

function deviceResult(db, ctx) {
  const { batch, actor, args } = ctx;
  requireRole(actor, ['S'], 'Регистрация сигнала устройства');
  if (!['none', 'spooled', 'ack', 'failed', 'unknown'].includes(args.status)) fail(400, 'MALFORMED', 'Недопустимый статус устройства');
  const attempt = printResource(db, batch, args.attemptId, true);
  if (one(db, 'SELECT receiptId FROM receipt WHERE batchId=?', batch.batchId) && attempt.mode !== 'archive') fail(409, 'BATCH_RELEASED', 'Смена уже передана');
  run(db, 'UPDATE print_attempt SET deviceStatus=? WHERE attemptId=?', args.status, args.attemptId);
  return { attemptId: args.attemptId, inspectionStatus: attempt.inspectionStatus, effectiveCopyId: null };
}

function exactPageSet(copyRow, documentRow) {
  const expected = Array.from({ length: documentRow.pageCount }, (_, index) => index + 1);
  const actual = parseJson(copyRow.pageNumbersJson, []).slice().sort((a, b) => a - b);
  return JSON.stringify(expected) === JSON.stringify(actual);
}

function paperDispositionResult(db, ctx) {
  const { stream, batch, actor, args, expected } = ctx;
  requireRole(actor, ['S'], 'Учёт бумажной копии');
  const attempt = printResource(db, batch, args.attemptId, true);
  if (one(db, 'SELECT receiptId FROM receipt WHERE batchId=?', batch.batchId) && attempt.mode !== 'archive') fail(409, 'BATCH_RELEASED', 'Смена уже передана');
  const documentRow = one(db, 'SELECT * FROM document WHERE docId=?', attempt.docId);
  requireDocRevision(expected, documentRow);
  const disposition = args.disposition;
  if (!['effective', 'voided', 'removed', 'archive', 'no_output', 'escalated'].includes(disposition)) fail(400, 'MALFORMED', 'Недопустимое disposition');
  if (!Array.isArray(args.observationIds) || !args.observationIds.length) fail(400, 'MALFORMED', 'Нужны observationIds терминальной проверки');
  if (typeof args.basis !== 'string' || !args.basis.trim()) fail(400, 'MALFORMED', 'Нужно основание учёта бумаги');
  const history = all(db, "SELECT * FROM observation WHERE streamId=? AND subjectId=? AND kind='paper' ORDER BY rowid", stream.streamId, attempt.attemptId)
    .filter(row => parseJson(row.boundRevisionsJson, {}).attemptRevision === attempt.claimedAt);
  const cited = new Set(args.observationIds);
  const observations = history.filter(row => cited.has(row.observationId));
  if (observations.length !== cited.size) fail(404, 'OBSERVATION_NOT_FOUND', 'Наблюдение не относится к этой печатной попытке');
  const isTerminal = row => {
    const evidence = parseJson(row.evidenceJson, {});
    return evidence.queueStopped === true && evidence.printContextClosed === true;
  };
  const latest = history.at(-1);
  if (!latest || !cited.has(latest.observationId) || !isTerminal(latest)) {
    fail(422, 'PRINT_UNCERTAIN', 'Нужна текущая терминальная проверка этой попытки');
  }
  if (attempt.state === 'escalated' && history.some(row => !cited.has(row.observationId))) {
    fail(422, 'PRINT_UNCERTAIN', 'Сошлитесь на предыдущее и текущее наблюдения');
  }
  let effectiveCopyId = null;
  if (disposition === 'no_output') {
    if (args.copyId !== null && args.copyId !== undefined) fail(400, 'MALFORMED', 'copyId должен быть null для no_output');
    const zeroWitnesses = observations.filter((observation) => {
      const evidence = parseJson(observation.evidenceJson, {});
      return isTerminal(observation) && evidence.inspectedTray === true && evidence.inspectedDestination === true
        && evidence.inspectedJobOutput === true && Array.isArray(evidence.copies) && evidence.copies.length === 0;
    });
    const distinctActors = new Set(zeroWitnesses.map((observation) => observation.actorId));
    const cancellation = attempt.claimedAt === null && (attempt.state === 'cancelled' || (attempt.state === 'requested' && attempt.deviceStatus === 'failed'));
    if (one(db, "SELECT 1 FROM copy WHERE attemptId=? AND disposition IN ('unaccounted','effective')", attempt.attemptId)) {
      fail(422, 'PRINT_UNCERTAIN', 'Наблюдаемая бумага требует отдельного учёта');
    }
    if (!cancellation && distinctActors.size < 2) fail(422, 'PRINT_UNCERTAIN', 'Отсутствие выхода требует двух независимых проверок лотка, места назначения и очереди');
  } else if (disposition !== 'escalated' || args.copyId) {
    if (!args.copyId) fail(400, 'MALFORMED', 'Нужен copyId для этого disposition');
    const copyRow = one(db, 'SELECT * FROM copy WHERE copyId=?', args.copyId);
    if (!copyRow) fail(404, 'COPY_NOT_FOUND', 'Копия не найдена');
    if (copyRow.attemptId !== attempt.attemptId || !cited.has(copyRow.observationId)) fail(422, 'PAPER_MISMATCH', 'Копия не относится к указанному наблюдению попытки');
    if (disposition === 'effective') {
      if (attempt.mode === 'archive' || attempt.claimedAt === null || !['claimed','escalated'].includes(attempt.state)) {
        fail(422, 'PRINT_UNCERTAIN', 'Действующей может быть только оперативная копия авторизованной попытки');
      }
      if (copyRow.observedAttemptId !== attempt.attemptId || copyRow.observedDocId !== documentRow.docId
        || copyRow.observedRevision !== documentRow.revision || copyRow.renderHash !== attempt.renderHash) {
        fail(422, 'PAPER_MISMATCH', 'Реквизиты бумаги отличаются от реквизитов попытки');
      }
      if (!parseJson(latest.evidenceJson, {}).copies?.length
        || one(db, "SELECT 1 FROM copy WHERE attemptId=? AND disposition='unaccounted' AND copyId<>?", attempt.attemptId, copyRow.copyId)) {
        fail(422, 'PRINT_UNCERTAIN', 'Сначала учтите дополнительные листы и подтвердите наличие комплекта');
      }
      if (!exactPageSet(copyRow, documentRow)) fail(422, 'PAPER_MISMATCH', 'Действующий комплект должен содержать ровно все страницы документа');
      if (documentRow.kind === 'label') {
        const bin = one(db, 'SELECT * FROM bin WHERE binId=?', documentRow.subjectId);
        if (copyRow.location !== 'attached' || copyRow.binToken !== bin?.token) fail(422, 'PAPER_MISMATCH', 'Ярлык должен наблюдаться приложенным к своей ёмкости');
      } else if (copyRow.location !== 'pickup') {
        fail(422, 'PAPER_MISMATCH', 'Ф. 23а должна наблюдаться на месте приёмки');
      }
      if (!operationalDocumentCurrent(db, documentRow, stream, batch)) fail(422, 'STALE_DOCUMENT', 'Заменённый документ не может быть действующим');
      const other = one(db, `SELECT * FROM copy WHERE docId=? AND disposition='effective' AND copyId<>?`, documentRow.docId, copyRow.copyId);
      if (other) fail(422, 'PAPER_MISMATCH', 'У документа уже есть другая действующая копия');
      effectiveCopyId = copyRow.copyId;
    }
    run(db, 'UPDATE copy SET disposition=? WHERE copyId=?', disposition, copyRow.copyId);
  }
  const unaccounted = all(db, `SELECT * FROM copy WHERE attemptId=? AND disposition='unaccounted'`, attempt.attemptId);
  const contradictory = attempt.state === 'escalated' && one(db, "SELECT 1 FROM copy WHERE attemptId=? AND disposition='effective'", attempt.attemptId);
  const state = disposition === 'escalated' || (contradictory && disposition !== 'effective') || unaccounted.length ? 'escalated' : 'accounted';
  run(db, 'UPDATE print_attempt SET inspectionStatus=?,state=?,possibleOutput=? WHERE attemptId=?',
    state === 'escalated' ? 'unresolved' : 'accounted', state, disposition === 'no_output' ? 0 : attempt.possibleOutput, attempt.attemptId);
  return { attemptId: attempt.attemptId, inspectionStatus: state === 'escalated' ? 'unresolved' : 'accounted', effectiveCopyId };
}

function referResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['O'], 'Передача исключения');
  if (!args.subjectId || !args.code || !args.ownerId || !args.dueAt) fail(400, 'MALFORMED', 'Нужны subjectId, code, ownerId и dueAt');
  if (!one(db, 'SELECT actorId FROM actor WHERE actorId=? AND office=?', args.ownerId, batch.office)) fail(422, 'UNKNOWN_OWNER', 'Владелец исключения не относится к этому офису');
  const holdId = newId(db, 'hold', 'H', stream.streamId);
  run(db, `INSERT INTO hold(holdId,streamId,batchId,subjectKind,subjectId,code,requiredEvidenceJson,ownerId,dueAt,status,openingEventId,resolutionEventId,basis,createdAt,resolvedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    holdId, stream.streamId, batch.batchId, args.subjectKind ?? 'item', args.subjectId, args.code,
    JSON.stringify(evidenceForReason(args.code)), args.ownerId, commandTime(args.dueAt), 'open', null, null, args.basis ?? null, stream.clockAt, null);
  if (one(db, 'SELECT legId FROM due WHERE batchId=? AND (legId=? OR itemId=?)', batch.batchId, args.subjectId, args.subjectId)) stalePartialScope(db, batch);
  return { holdId, status: 'open' };
}

function reconcileCustody(db, { stream, batch, actor, args }, hold, observations) {
  requireRole(actor, ['S'], 'Сверка физической сохранности');
  const pending = one(db, `SELECT pa.*,d.legId,d.dependenciesJson FROM pending_action pa JOIN decision d USING(decisionId)
    WHERE pa.batchId=? AND pa.state IN ('pending','uncertain') AND pa.itemId=?`, batch.batchId, hold.subjectId);
  if (!pending) fail(422, 'CUSTODY_UNRESOLVED', 'Нет незавершённой инструкции');
  const boundary = parseJson(pending.dependenciesJson, {}).observationRowId ?? 0;
  const independent = observations.filter(row => row.at >= pending.createdAt && row.ordinal > boundary && row.actorId !== pending.actorId);
  const bins = parseJson(pending.binIdsJson, []);
  const locations = [];
  for (const binId of bins) {
    const bin = one(db, 'SELECT * FROM bin WHERE binId=? AND batchId=?', binId, batch.batchId);
    const latest = all(db, "SELECT rowid AS ordinal,* FROM observation WHERE streamId=? AND subjectId=? AND kind='inventory' ORDER BY rowid DESC", stream.streamId, binId)
      .find(row => parseJson(row.boundRevisionsJson, {}).binRevision === bin.revision);
    const observation = independent.find(row => row.observationId === latest?.observationId);
    if (!observation) fail(422, 'CUSTODY_UNRESOLVED', 'Нужен текущий независимый пересчёт каждой возможной ёмкости', { binId });
    const ids = parseJson(observation.evidenceJson, {}).itemIds;
    const other = all(db, 'SELECT itemId FROM placement WHERE binId=? AND active=1 AND itemId<>? ORDER BY itemId', binId, pending.itemId).map(row => row.itemId);
    if (digestCanonical(ids.filter(id => id !== pending.itemId).sort()) !== digestCanonical(other)) {
      fail(422, 'CUSTODY_UNRESOLVED', 'Пересчёт содержит другие расхождения', { binId });
    }
    if (ids.includes(pending.itemId)) locations.push({ binId, observation });
  }
  const offBin = independent.find(row => row.kind === 'custodyOffBin' && row.subjectId === pending.itemId
    && parseJson(row.evidenceJson, {}).decisionId === pending.decisionId);
  if (locations.length + Number(Boolean(offBin)) !== 1) fail(422, 'CUSTODY_UNRESOLVED', 'Нужно единственное наблюдаемое местонахождение');
  const previous = one(db, 'SELECT * FROM placement WHERE batchId=? AND itemId=? AND active=1', batch.batchId, pending.itemId);
  const observed = locations[0];
  if (previous && previous.binId !== observed?.binId) run(db, 'UPDATE placement SET active=0,reversalEventId=? WHERE placementId=?', hold.holdId, previous.placementId);
  if (observed && previous?.binId !== observed.binId) {
    run(db, `INSERT INTO placement(placementId,streamId,itemId,legId,batchId,binId,decisionId,confirmedAt,actorId,mode,active,observationId)
      VALUES(?,?,?,?,?,?,?,?,?,'staged',1,?)`, newId(db, 'placement', 'P', stream.streamId), stream.streamId,
    pending.itemId, pending.legId, batch.batchId, observed.binId, pending.decisionId, stream.clockAt, observed.observation.actorId, observed.observation.observationId);
  }
  for (const binId of bins) run(db, 'UPDATE bin SET revision=revision+1 WHERE binId=?', binId);
  run(db, "UPDATE reservation SET disposition='cancelled' WHERE decisionId=? AND disposition='live'", pending.decisionId);
  run(db, "UPDATE pending_action SET state='resolved',resolvedAt=?,resolutionId=? WHERE decisionId=?", stream.clockAt, hold.holdId, pending.decisionId);
  return { binId: observed?.binId ?? null, offBin: offBin ? parseJson(offBin.evidenceJson, {}).location : null };
}

function resolveResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['O'], 'Разрешение исключения');
  const hold = one(db, "SELECT * FROM hold WHERE holdId=? AND batchId=?", args.holdId ?? null, batch.batchId);
  if (!hold) fail(404, 'HOLD_NOT_FOUND', 'Удержание не найдено');
  if (hold.status !== 'open') fail(409, 'HOLD_CLOSED', 'Удержание уже закрыто');
  if (!Array.isArray(args.evidenceIds) || !args.evidenceIds.length || !args.resolution || !args.basis) fail(400, 'MALFORMED', 'Разрешение требует evidenceIds, resolution и basis');
  const observations = args.evidenceIds.map(id => one(db, 'SELECT rowid AS ordinal,* FROM observation WHERE observationId=? AND streamId=?', id, stream.streamId)).filter(Boolean);
  let custody = null;
  if (hold.code === 'CUSTODY_UNRESOLVED' || args.resolution === 'custody_reconciled') {
    if (args.resolution !== 'custody_reconciled') fail(422, 'CUSTODY_UNRESOLVED', 'Нужна сверка физической сохранности');
    custody = reconcileCustody(db, ctx, hold, observations);
  } else if (hold.subjectKind === 'bin') {
    requireRole(actor, ['S'], 'Разрешение расхождения инвентаризации');
    const bin = one(db, 'SELECT * FROM bin WHERE batchId=? AND binId=?', batch.batchId, hold.subjectId);
    const latest = one(db, "SELECT * FROM observation WHERE subjectId=? AND kind='inventory' ORDER BY rowid DESC LIMIT 1", bin.binId);
    const evidence = parseJson(latest?.evidenceJson, {});
    const confirmers = all(db, 'SELECT actorId FROM placement WHERE binId=? AND active=1', bin.binId);
    if (!latest || !args.evidenceIds.includes(hold.basis) || !observations.some(row => row.observationId === latest.observationId)
      || confirmers.some(row => row.actorId === latest.actorId) || evidence.fitObserved !== true
      || (bin.state === 'closed' && (evidence.grossG !== bin.grossG || evidence.seal !== bin.seal))
      || observationDifferences(db, batch, bin, evidence).length) {
      fail(422, 'INVENTORY_MISMATCH', 'Нужны противоречивое и новое независимое согласованное наблюдения');
    }
  } else {
    const leg = one(db, 'SELECT * FROM leg WHERE streamId=? AND legId=?', stream.streamId, hold.subjectId)
      ?? latestLeg(db, stream.streamId, hold.subjectId);
    if (!leg) fail(422, 'EVIDENCE_NOT_FOUND', 'Нет подтверждённой ноги отправления');
    const evaluation = evaluateLeg(db, { stream, batch, leg, now: stream.clockAt });
    const state = activeFactState(db, leg.legId, stream.clockAt);
    const required = { SOURCE_STALE: 'destinationIndex', INDEX_MISSING: 'destinationIndex', EXPIRY_UNKNOWN: 'expiryAt' }[hold.code];
    const proven = required ? state.provenance[required] ?? [] : evaluation.factIds;
    if (evaluation.reason === hold.code || !args.evidenceIds.every(id => proven.includes(id))
      || (hold.code === 'NO_MATCH' && !evaluation.pairs.length)) fail(422, 'EVIDENCE_NOT_FOUND', 'Нужны применимые доказательства разрешения для этого отправления');
  }
  run(db, "UPDATE hold SET status='resolved',resolutionEventId=?,basis=?,resolvedAt=? WHERE holdId=?", args.resolution, args.basis, stream.clockAt, hold.holdId);
  if (hold.subjectKind !== 'bin') stalePartialScope(db, batch);
  return { holdId: hold.holdId, status: 'resolved', ...(custody ? { custody } : {}) };
}

function invalidateAfterAuthorityChange(db, { stream, batch, receiptId = null, subjectId = null, code = 'DEPENDENCY_CHANGED' }) {
  const receipt = receiptId ? one(db, 'SELECT * FROM receipt WHERE receiptId=?', receiptId) : one(db, 'SELECT * FROM receipt WHERE batchId=?', batch.batchId);
  if (receipt) {
    const incidentId = newId(db, 'incident', 'INC', stream.streamId);
    run(db, `INSERT INTO incident(incidentId,streamId,batchId,receiptId,subjectKind,subjectId,code,physicalCustody,detailsJson,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      incidentId, stream.streamId, batch.batchId, receipt.receiptId, 'batch', subjectId ?? batch.batchId, code, 'unknown',
      JSON.stringify({ reason: 'authority changed after handoff' }), stream.clockAt);
    return;
  }
  run(db, "UPDATE decision SET state='blocked' WHERE batchId=? AND state='live'", batch.batchId);
  run(db, "UPDATE reservation SET disposition='cancelled' WHERE batchId=? AND disposition='live'", batch.batchId);
  supersedeDocuments(db, batch.batchId, code);
  run(db, "UPDATE partial_approval SET status='superseded' WHERE batchId=? AND status='active'", batch.batchId);
  run(db, 'UPDATE batch SET revision=revision+1 WHERE batchId=?', batch.batchId);
}

function assertVerifyResult(db, ctx, verify) {
  const { stream, batch, actor, args, expected } = ctx;
  requireRole(actor, [verify ? 'S' : 'O'], verify ? 'Проверка факта' : 'Ввод факта');
  const leg = one(db, 'SELECT * FROM leg WHERE legId=? AND streamId=?', args.legId ?? null, stream.streamId);
  if (!leg) fail(404, 'LEG_NOT_FOUND', 'Нога отправления не найдена');
  requireLegRevision(expected, leg);
  requireActiveLeg(db, stream, leg);
  const allowed = new Set(['identifier', 'office', 'kind', 'category', 'method', 'class', 'grade', 'country', 'destinationIndex', 'active', 'expiryAt', 'weightG', 'dimensionsMm', 'address']);
  if (!allowed.has(args.field)) fail(400, 'MALFORMED', 'Неизвестное поле факта');
  if (!args.basis) fail(400, 'MALFORMED', 'Нужно основание факта');
  const now = stream.clockAt;
  const supersedes = args.supersedesFactIds ?? [];
  if (!Array.isArray(supersedes) || (!verify && supersedes.length) || supersedes.some(id =>
    typeof id !== 'string' || !one(db, 'SELECT factId FROM fact WHERE factId=? AND legId=? AND field=?', id, leg.legId, args.field))) {
    fail(400, 'MALFORMED', 'Замена должна ссылаться на тот же факт отправления и поля');
  }
  const from = args.effectiveFrom == null ? 0 : commandTime(args.effectiveFrom);
  const to = args.effectiveTo == null ? null : commandTime(args.effectiveTo);
  if (from === null || (to !== null && to <= from)) fail(400, 'MALFORMED', 'Некорректный интервал факта');
  const released = one(db, 'SELECT 1 FROM receipt WHERE batchId=?', batch.batchId);
  if (!released && verify && args.field === 'weightG') {
    const placement = one(db, 'SELECT * FROM placement WHERE batchId=? AND itemId=? AND active=1', batch.batchId, leg.itemId);
    if (placement) preservePlacementWeight(db, placement, now);
  }
  if ((args.field === 'weightG' && (!Number.isSafeInteger(Number(args.value)) || args.value == null || args.value === '' || Number(args.value) < 0))
    || (args.field === 'destinationIndex' && (typeof args.value !== 'string' || !/^\d{6}$/.test(args.value)))
    || (args.field === 'active' && ![true, false, 'true', 'false'].includes(args.value))
    || (args.field === 'expiryAt' && commandTime(args.value) === null)) fail(400, 'MALFORMED', 'Недопустимое значение факта');
  const factId = newId(db, 'fact', 'F', stream.streamId);
  const value = args.field === 'dimensionsMm' && typeof args.value === 'object' ? JSON.stringify(args.value) : String(args.value ?? '');
  run(db, `INSERT INTO fact(factId,streamId,legId,field,value,source,recordId,revision,effectiveFrom,effectiveTo,receivedAt,verification,actorId,basis,supersedesFactIds,fixture,createdAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    factId, stream.streamId, leg.legId, args.field, value, verify ? 'supervisor' : 'operator', args.recordId ?? `manual-${actor.actorId}`,
    one(db, 'SELECT COALESCE(MAX(revision),0)+1 AS revision FROM fact WHERE legId=? AND field=?', leg.legId, args.field).revision,
    from, to, now,
    verify ? 'verified' : 'asserted', actor.actorId, args.basis, JSON.stringify(supersedes), 1, now);
  if (!released) {
    run(db, 'UPDATE leg SET revision=revision+1 WHERE legId=?', leg.legId);
    if (verify) updateRoster(db, batch, now);
  }
  invalidateAfterAuthorityChange(db, { stream, batch, subjectId: leg.legId, code: 'FACT_CHANGED' });
  const affectedBins = all(db, `SELECT DISTINCT b.binId FROM bin b JOIN placement p ON p.binId=b.binId AND p.active=1 WHERE p.legId=?`, leg.legId).map((row) => row.binId);
  const hold = verify ? null : ensureHold(db, { stream, batch, subjectKind: 'leg', subjectId: leg.legId, code: 'LEG_UNVERIFIED', evidence: ['supervisor verification'], ownerId: 'actor-supervisor', basis: 'operator assertion requires verification', now });
  return { factId, affectedBinIds: affectedBins, holdId: hold?.holdId ?? null };
}

function preservePlacementWeight(db, placement, now) {
  const weight = placementWeight(db, placement, now);
  if (weight !== null) run(db, 'UPDATE reservation SET maxWeightG=MAX(COALESCE(maxWeightG,0),?) WHERE decisionId=?', weight, placement.decisionId);
}

function requireActiveLeg(db, stream, leg) {
  if (latestLeg(db, stream.streamId, leg.itemId)?.legId !== leg.legId) {
    fail(409, 'LEG_NOT_ACTIVE', 'Нога отправления уже заменена');
  }
}

function successorEvidence(db, predecessor, item, args, now) {
  const state = activeFactState(db, predecessor.legId, now);
  const evidence = args.evidenceFactIds;
  const authoritative = new Set(Object.values(state.provenance).flat());
  if (state.values.identifier !== item.identifier || !Array.isArray(evidence)
    || new Set(evidence).size !== evidence.length || !evidence.some(id => state.provenance.identifier?.includes(id))
    || !evidence.every(id => authoritative.has(id))) {
    fail(422, 'SUCCESSOR_EVIDENCE_INVALID', 'Нужны действующие доказательства идентичности и связи с прежней ногой');
  }
  const inherited = ['identifier', 'office', 'kind', 'category', 'method', 'class', 'grade', 'country', 'weightG', 'dimensionsMm'];
  if (state.values.office !== item.office || inherited.some(field => !state.provenance[field]?.length || state.values[field] == null)) {
    fail(422, 'SUCCESSOR_EVIDENCE_INVALID', 'Исходные регистрационные и физические данные не подтверждены');
  }
  return inherited.map(field => ({ field, value: state.values[field], inheritedFactIds: [...state.provenance[field]].sort() }));
}

function supersedeLegResult(db, { stream, batch, actor, args, expected, commandId, now }) {
  requireRole(actor, ['S'], 'Замена ноги отправления');
  const predecessor = one(db, 'SELECT l.*,d.status FROM due d JOIN leg l USING(legId) WHERE d.batchId=? AND d.legId=?', batch.batchId,
    typeof args.predecessorLegId === 'string' ? args.predecessorLegId : null);
  if (!predecessor) fail(404, 'LEG_NOT_FOUND', 'Нога отправления отсутствует в реестре смены');
  requireActiveLeg(db, stream, predecessor);
  requireLegRevision(expected, predecessor);
  if (!['due', 'withdrawal'].includes(predecessor.status)) fail(422, 'PREDECESSOR_NOT_DUE', 'Исходная нога должна быть ранее включена в смену');
  if (one(db, "SELECT 1 FROM pending_action WHERE batchId=? AND itemId=? AND state IN ('pending','uncertain')", batch.batchId, predecessor.itemId)) {
    fail(409, 'PENDING_PHYSICAL_ACTION', 'Сначала завершите или расследуйте физическое действие');
  }
  const { type, destinationIndex, sourceRecordId, basis } = args;
  if (!['accepted', 'redirected', 'returned'].includes(type) || typeof destinationIndex !== 'string' || !/^\d{6}$/.test(destinationIndex)
    || typeof sourceRecordId !== 'string' || !sourceRecordId.trim() || typeof basis !== 'string' || !basis.trim()) {
    fail(400, 'MALFORMED', 'Нужны тип, индекс, номер документа и основание новой ноги');
  }
  const expiry = type === 'accepted' ? commandTime(args.expiryAt) : null;
  if ((type === 'accepted' && (expiry === null || expiry > now)) || (type !== 'accepted' && args.expiryAt != null)) {
    fail(422, 'SUCCESSOR_EVIDENCE_INVALID', 'Новая нога должна подлежать отправке сейчас');
  }
  if (one(db, 'SELECT 1 FROM leg WHERE streamId=? AND sourceRecordId=?', stream.streamId, sourceRecordId.trim())) {
    fail(422, 'SUCCESSOR_EVIDENCE_INVALID', 'Документ новой ноги уже использован');
  }
  const item = one(db, 'SELECT identifier FROM item WHERE itemId=?', predecessor.itemId);
  const inherited = successorEvidence(db, predecessor, { ...item, office: batch.office }, args, now);
  const placement = one(db, `SELECT p.*,b.token,b.state AS binState FROM placement p JOIN bin b USING(binId)
    WHERE p.batchId=? AND p.itemId=? AND p.active=1`, batch.batchId, predecessor.itemId);
  if (placement) preservePlacementWeight(db, placement, now);
  const legId = newId(db, 'leg', 'L', stream.streamId);
  run(db, `INSERT INTO leg(legId,streamId,itemId,type,revision,sourceRecordId,effectiveFrom,receivedAt,fixture,createdAt)
    VALUES(?,?,?,?,1,?,?,?,1,?)`, legId, stream.streamId, predecessor.itemId, type, sourceRecordId.trim(), now, now, now);
  const fresh = [{ field: 'active', value: true }, { field: 'destinationIndex', value: destinationIndex },
    ...(expiry === null ? [] : [{ field: 'expiryAt', value: iso(expiry) }])];
  const factIds = [...inherited, ...fresh].map(({ field, value }) => {
    const factId = newId(db, 'fact', 'F', stream.streamId);
    run(db, `INSERT INTO fact(factId,streamId,legId,field,value,source,recordId,revision,effectiveFrom,effectiveTo,receivedAt,verification,actorId,basis,supersedesFactIds,fixture,createdAt)
      VALUES(?,?,?,?,?,'supervisor',?,1,?,NULL,?,'verified',?,?,'[]',1,?)`, factId, stream.streamId, legId, field,
    typeof value === 'object' ? JSON.stringify(value) : String(value), sourceRecordId.trim(), now, now, actor.actorId, basis.trim(), now);
    return factId;
  });
  run(db, "UPDATE due SET status='successor',successorLegId=? WHERE batchId=? AND legId=?", legId, batch.batchId, predecessor.legId);
  run(db, `INSERT INTO due(batchId,legId,itemId,enteredAt,reason,sourceFactIds,status,successorLegId)
    VALUES(?,?,?,?,?,?,'due',NULL)`, batch.batchId, legId, predecessor.itemId, now, 'verified successor', JSON.stringify(factIds.slice(inherited.length)));
  run(db, "UPDATE hold SET status='resolved',resolvedAt=?,resolutionEventId=? WHERE batchId=? AND subjectKind='leg' AND subjectId=? AND status='open'",
    now, commandId, batch.batchId, predecessor.legId);
  if (placement?.binState === 'closed') {
    run(db, `INSERT INTO incident(incidentId,streamId,batchId,receiptId,subjectKind,subjectId,code,physicalCustody,detailsJson,createdAt)
      VALUES(?,?,?,NULL,'bin',?,'SUCCESSOR_IN_CLOSED_BIN','observed',?,?)`, newId(db, 'incident', 'INC', stream.streamId),
    stream.streamId, batch.batchId, placement.binId, JSON.stringify({ placementId: placement.placementId, predecessorLegId: predecessor.legId, legId }), now);
  }
  invalidateAfterAuthorityChange(db, { stream, batch, subjectId: legId, code: 'LEG_SUPERSEDED' });
  return { itemId: predecessor.itemId, predecessorLegId: predecessor.legId, legId, factIds,
    inheritedEvidence: inherited.map(({ field, inheritedFactIds }) => ({ field, factIds: inheritedFactIds })),
    placement: publicPlacement(placement) };
}

function intakeResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['O'], 'Ручная регистрация');
  if (typeof args.identifier !== 'string') fail(400, 'MALFORMED', 'Нужен текстовый идентификатор');
  const identifier = normalizeIdentifier(args.identifier);
  if (!identifier) fail(400, 'MALFORMED', 'Идентификатор пуст');
  if (one(db, 'SELECT * FROM item WHERE identifier=?', identifier)) fail(409, 'DUPLICATE_IDENTIFIER', 'Такой идентификатор уже существует');
  const type = args.type;
  if (!['accepted', 'redirected', 'returned'].includes(type)) fail(400, 'MALFORMED', 'type должен быть accepted, redirected или returned');
  if (!args.basis) fail(400, 'MALFORMED', 'Нужно основание ручной регистрации');
  const now = stream.clockAt;
  const n = tableCount(db, 'item') + 1;
  const itemId = `I:manual-${stream.streamId}-${n}`;
  run(db, `INSERT INTO item(itemId,identifier,organizerRecordId,fixture,kind,category,method,origin,weightG,shortName,createdAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    itemId, identifier, null, 1, args.fields?.kind ?? null, args.fields?.category ?? null,
    args.fields?.method ?? null, type, Number.isSafeInteger(Number(args.fields?.weightG)) ? Number(args.fields.weightG) : null,
    args.fields?.shortName ?? 'Ручная регистрация', now);
  const legId = `${stream.streamId}:L:manual-${n}`;
  run(db, `INSERT INTO leg(legId,streamId,itemId,type,revision,sourceRecordId,effectiveFrom,receivedAt,fixture,createdAt)
    VALUES(?,?,?,?,?,?,?,?,?,?)`, legId, stream.streamId, itemId, type, 1, `manual-${now}`, 0, now, 1, now);
  for (const [field, value] of Object.entries({ ...args.fields, identifier })) {
    const factId = newId(db, 'fact', 'F', stream.streamId);
    run(db, `INSERT INTO fact(factId,streamId,legId,field,value,source,recordId,revision,effectiveFrom,effectiveTo,receivedAt,verification,actorId,basis,supersedesFactIds,fixture,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      factId, stream.streamId, legId, field, typeof value === 'object' ? JSON.stringify(value) : String(value), 'operator', `manual-${now}`, 1,
      0, null, now, 'asserted', actor.actorId, args.basis, '[]', 1, now);
  }
  run(db, `INSERT INTO due(batchId,legId,itemId,enteredAt,reason,sourceFactIds,status,successorLegId) VALUES(?,?,?,?,?,?,?,?)`,
    batch.batchId, legId, itemId, now, 'manual intake', '[]', 'candidate', null);
  stalePartialScope(db, batch);
  supersedeDocuments(db, batch.batchId, 'candidate added', doc => doc.kind === 'form23a');
  const hold = ensureHold(db, { stream, batch, subjectKind: 'leg', subjectId: legId, code: 'LEG_UNVERIFIED', evidence: ['supervisor verification of identity, leg, source and routing facts'], ownerId: 'actor-supervisor', basis: args.basis, now });
  return { itemId, legId, holdId: hold.holdId };
}

function stalePartialScope(db, batch) {
  const update = run(db, "UPDATE partial_approval SET status='superseded' WHERE batchId=? AND status='active'", batch.batchId);
  if (update.changes) {
    run(db, 'UPDATE batch SET revision=revision+1 WHERE batchId=?', batch.batchId);
    supersedeDocuments(db, batch.batchId, 'release scope changed', doc => doc.kind === 'form23a');
  }
}

function commandTime(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    const day = value.slice(0, 10);
    const midnight = Date.parse(day + 'T00:00:00Z');
    const at = Date.parse(value);
    if (Number.isFinite(at) && Number.isFinite(midnight) && iso(midnight).slice(0, 10) === day) return at;
  }
  fail(400, 'MALFORMED', 'Нужна действительная дата RFC3339 с часовым поясом');
}

function enablePartialPolicy(db,{stream,batch,actor,args}) {
  requireRole(actor,['S'],'Политика частичной выдачи');
  if (typeof args.basis !== 'string' || !args.basis.trim() || !Number.isFinite(commandTime(args.validUntil)) || commandTime(args.validUntil)<=stream.clockAt || commandTime(args.validUntil)>batch.cutoffAt) fail(422,'POLICY_WINDOW','Укажите основание и срок до выемки');
  const policyId = 'PARTIAL-'+batch.batchId+'-'+newId(db,'event','P',stream.streamId);
  run(db,'INSERT INTO partial_policy(batchId,policyId,approvedBy,basis,validFrom,validUntil) VALUES(?,?,?,?,?,?) ON CONFLICT(batchId) DO UPDATE SET policyId=excluded.policyId,approvedBy=excluded.approvedBy,basis=excluded.basis,validFrom=excluded.validFrom,validUntil=excluded.validUntil',batch.batchId,policyId,actor.actorId,args.basis.trim(),stream.clockAt,commandTime(args.validUntil));
  stalePartialScope(db, batch);
  return {policyId,validUntil:iso(commandTime(args.validUntil)),approvedBy:actor.actorId};
}

function approvePartialResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['S'], 'Авторизация частичной приёмки');
  const now = stream.clockAt;
  if (!Number.isFinite(commandTime(args.expiresAt)) || commandTime(args.expiresAt) <= now) fail(400, 'MALFORMED', 'Нужна будущая дата expiresAt');
  if (!Array.isArray(args.entries) || !args.entries.length) fail(400, 'MALFORMED', 'Манифест исключений пуст');
  const scope = releaseScope(db, batch, null);
  const policy=one(db,'SELECT * FROM partial_policy WHERE batchId=? AND validFrom<=? AND validUntil>?',batch.batchId,now,now);
  if (!policy || policy.policyId!==args.policyId || commandTime(args.expiresAt)>policy.validUntil) fail(422,'PARTIAL_POLICY_REQUIRED','Нужна применимая действующая политика частичной выдачи');
  if (!scope.included.length) fail(422,'EMPTY_RELEASE','Нет готовых к выдаче отправлений');
  const entries = args.entries.map(entry => {
    const item = scope.unresolved.find(row => row.itemId === entry?.itemId);
    const hold = item?.holds.find(row => row.ownerId === entry.ownerId && row.code === entry.reason
      && (!entry.holdId || row.holdId === entry.holdId));
    return { itemId: entry?.itemId ?? null, legId: entry?.legId ?? null, ownerId: entry?.ownerId ?? null,
      reason: entry?.reason ?? null, location: entry?.location ?? null, basis: entry?.basis ?? null,
      holdId: entry?.holdId ?? hold?.holdId ?? null, deadline: hold ? iso(hold.dueAt) : null,
      segregationObservationId: entry?.segregationObservationId ?? (entry?.location === 'shelf-observed'
        ? item?.shelfWitness ?? null : item?.retainedWitness?.observationId ?? null),
      authorizedBy: actor.actorId, authorizedAt: iso(now), policyId: policy.policyId };
  });
  const errors = validatePartialEntries(scope, entries);
  if (errors.length) fail(422, 'PARTIAL_MANIFEST_INVALID', 'Манифест не совпадает с нерешённым набором', { errors });
  const activePlan = currentPlan(db, stream.streamId, now);
  if (!activePlan) fail(422, 'NO_CURRENT_PLAN', 'Нет действующего плана');
  const approvalId = newId(db, 'partial_approval', 'PART', stream.streamId);
  run(db, `INSERT INTO partial_approval(approvalId,streamId,batchId,batchRevision,planId,ledgerHash,expiresAt,actorId,createdAt,entriesJson,status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    approvalId, stream.streamId, batch.batchId, batch.revision, activePlan.planId, ledgerHash(db, batch.batchId), commandTime(args.expiresAt), actor.actorId, now,
    JSON.stringify(entries.slice().sort((a, b) => a.legId < b.legId ? -1 : Number(a.legId > b.legId))), 'active');
  run(db,"UPDATE partial_approval SET status='superseded' WHERE batchId=? AND status='active' AND approvalId<>?",batch.batchId,approvalId);
  supersedeDocuments(db, batch.batchId, 'manifest changed', doc => doc.kind === 'form23a');
  return { approvalId, revision: batch.revision };
}

function advanceResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['S'], 'Продвижение учебных часов');
  if (!Number.isSafeInteger(args.seconds) || args.seconds <= 0) fail(400, 'MALFORMED', 'seconds должно быть положительным целым');
  const newClock = stream.clockAt + args.seconds * 1000;
  if (!Number.isSafeInteger(newClock) || newClock > 8.64e15) fail(400, 'MALFORMED', 'Время выходит за допустимый диапазон');
  if (!one(db, 'SELECT receiptId FROM receipt WHERE batchId=?', batch.batchId)) {
    const boundaries = rosterBoundaries(db, stream, newClock);
    const placed = all(db, 'SELECT * FROM placement WHERE batchId=? AND active=1', batch.batchId);
    let rosterChanges = 0;
    for (const at of [...new Set([...boundaries, newClock])]) {
      rosterChanges += updateRoster(db, batch, at);
      for (const row of placed) {
        for (const instant of [at - 1, at]) {
          const weight = placementWeight(db, row, instant);
          if (weight !== null) run(db, 'UPDATE reservation SET maxWeightG=MAX(COALESCE(maxWeightG,0),?) WHERE decisionId=?', weight, row.decisionId);
        }
      }
    }
    const expired = one(db, `SELECT a.approvalId FROM partial_approval a LEFT JOIN partial_policy p USING(batchId)
      WHERE a.batchId=? AND a.status='active' AND (a.expiresAt<=? OR p.validUntil<=?)`, batch.batchId, newClock, newClock);
    if (rosterChanges || expired) stalePartialScope(db, batch);
    if (rosterChanges) supersedeDocuments(db, batch.batchId, 'roster changed', doc => doc.kind === 'form23a');
    for (const pending of all(db, "SELECT * FROM pending_action WHERE batchId=? AND state IN ('pending','uncertain') AND leaseUntil<=?", batch.batchId, newClock)) {
      ensureHold(db, { stream, batch, subjectKind: 'item', subjectId: pending.itemId, code: 'CUSTODY_UNRESOLVED',
        evidence: parseJson(pending.binIdsJson, []), basis: 'Истекла авторизация незавершённой инструкции', now: newClock });
    }
  }
  run(db, 'UPDATE stream SET clockAt=? WHERE streamId=?', newClock, stream.streamId);
  if (!one(db, 'SELECT receiptId FROM receipt WHERE batchId=?', batch.batchId)) {
    const current = { ...stream, clockAt: newClock };
    const currentBatch = one(db, 'SELECT * FROM batch WHERE batchId=?', batch.batchId);
    supersedeDocuments(db, batch.batchId, 'clock changed authority', doc => !operationalDocumentCurrent(db, doc, current, currentBatch));
  }
  run(db, "UPDATE reservation SET disposition='expired' WHERE batchId=? AND disposition='live' AND expiresAt<=?", batch.batchId, newClock);
  return { clockAt: iso(newClock), streamId: stream.streamId, planId: currentPlan(db, stream.streamId, newClock)?.planId ?? null };
}

function activatePlanResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['S'], 'Активация плана');
  const plan = one(db, 'SELECT * FROM plan WHERE streamId=? AND planId=?', stream.streamId, args.planId ?? null);
  if (!plan) fail(404, 'PLAN_NOT_FOUND', 'Предзагруженная версия плана не найдена');
  if ((plan.effectiveFrom !== null && plan.effectiveFrom > stream.clockAt) || (plan.effectiveTo !== null && plan.effectiveTo <= stream.clockAt)) fail(422, 'NO_CURRENT_PLAN', 'Версия плана не действует в этот момент');
  run(db, 'UPDATE plan SET active=0 WHERE streamId=?', stream.streamId);
  run(db, 'UPDATE plan SET active=1 WHERE planId=?', plan.planId);
  invalidateAfterAuthorityChange(db, { stream, batch, subjectId: plan.planId, code: 'PLAN_CHANGED' });
  return { clockAt: iso(stream.clockAt), streamId: stream.streamId, planId: plan.planId };
}

function validateApprovalForHandoff(db, stream, batch, approvalId, now) {
  if (!approvalId) fail(422, 'PARTIAL_APPROVAL_REQUIRED', 'Для частичной приёмки нужен approvalId');
  const approval = one(db, `SELECT * FROM partial_approval WHERE approvalId=? AND batchId=? AND streamId=?`, approvalId, batch.batchId, stream.streamId);
  if (!approval) fail(404, 'APPROVAL_NOT_FOUND', 'Авторизация частичной приёмки не найдена');
  if (approval.status !== 'active') fail(422, 'PARTIAL_APPROVAL_STALE', 'Авторизация частичной приёмки недействительна');
  const policy=one(db,'SELECT * FROM partial_policy WHERE batchId=? AND validFrom<=? AND validUntil>?',batch.batchId,now,now);
  if (!policy || parseJson(approval.entriesJson,[]).some(e=>e.policyId!==policy.policyId)) fail(409,'PARTIAL_POLICY_STALE','Срок или версия политики изменились');
  if (approval.batchRevision !== batch.revision || approval.planId !== currentPlan(db, stream.streamId, now)?.planId || approval.ledgerHash !== ledgerHash(db, batch.batchId) || approval.expiresAt <= now) {
    fail(409, 'PARTIAL_APPROVAL_STALE', 'Авторизация частичной приёмки устарела при изменении реестра, плана или смены');
  }
  return approval;
}

function handoffResult(db, ctx) {
  const { stream, batch, actor, args } = ctx;
  requireRole(actor, ['C'], 'Приёмка смены');
  const now = stream.clockAt;
  if (now > batch.cutoffAt) fail(422, 'CUTOFF_PASSED', 'Контрольный срок приёмки прошёл');
  const existing = one(db, 'SELECT * FROM receipt WHERE batchId=?', batch.batchId);
  if (existing) fail(409, 'BATCH_RELEASED', 'Смена уже имеет терминальную квитанцию', { receiptId: existing.receiptId });
  if (!['full', 'partial'].includes(args.mode)) fail(400, 'MALFORMED', 'mode должен быть full или partial');
  if (args.registeredName !== actor.displayName) fail(403, 'REGISTERED_NAME_MISMATCH', 'registeredName должен совпадать с настроенным именем учётной записи');
  const approval = args.mode === 'partial' ? validateApprovalForHandoff(db, stream, batch, args.approvalId, now) : null;
  const pickup = computePickup(db, { stream, batch, now, approval });
  if (!pickup.ready) fail(422, 'NOT_READY', 'Смена не готова к приёмке', { reasons: pickup.reasons, differences: pickup.differences });
  const anchor = one(db, 'SELECT seq,hash FROM event WHERE streamId=? ORDER BY seq DESC LIMIT 1', stream.streamId);
  const receiptId = newId(db, 'receipt', 'RCPT', stream.streamId);
  const body = passportBody(db, {
    stream, batch, receiptId, actor, registeredName: args.registeredName, now,
    evidenceSeq: anchor.seq, evidenceHash: anchor.hash, mode: args.mode, approvalId: approval?.approvalId ?? null,
  });
  const certificateDigest = digestCanonical(body);
  const finalBody = { ...body, certificateDigest };
  const bins = finalBody.bins.map((bin) => bin.binId);
  run(db, `INSERT INTO receipt(receiptId,streamId,batchId,revision,cutoffAt,handedAt,actorId,registeredName,binIdsJson,evidenceSeq,evidenceHash,certificateDigest,mode,approvalId,fixture)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    receiptId, stream.streamId, batch.batchId, batch.revision, batch.cutoffAt, now, actor.actorId, args.registeredName,
    JSON.stringify(bins), anchor.seq, anchor.hash, certificateDigest, args.mode, approval?.approvalId ?? null, 1);
  for (const row of releaseScope(db, batch, approval).included) {
    run(db, 'UPDATE placement SET active=0 WHERE placementId=?', row.placement.placementId);
  }
  if (approval) run(db, `UPDATE partial_approval SET status='used' WHERE approvalId=?`, approval.approvalId);
  return { receiptId, certificateDigest, passportPath: `/passport/${receiptId}`, passport: { ...finalBody, certificateDigest } };
}

function handleCommand(db, ctx) {
  if (one(db, 'SELECT receiptId FROM receipt WHERE batchId=?', ctx.batch.batchId)) {
    const allowed = ['advance', 'activatePlan', 'verify', 'assert', 'device', 'paperDisposition', 'observe'].includes(ctx.type)
      || (ctx.type === 'print' && ctx.args.mode === 'archive');
    if (!allowed) fail(409, 'BATCH_RELEASED', 'Смена уже передана');
  }
  requireBatchRevision(ctx.expected, ctx.batch, ctx.type === 'scan');
  switch (ctx.type) {
    case 'scan': return { eventType: 'SCAN_RECORDED', result: scanResult(db, ctx) };
    case 'decide': return { eventType: 'DECISION_RECORDED', result: decideResult(db, ctx) };
    case 'supersedeLeg': return { eventType: 'LEG_SUPERSEDED', result: supersedeLegResult(db, ctx) };
    case 'intake': return { eventType: 'ITEM_ASSERTED', result: intakeResult(db, ctx) };
    case 'assert': return { eventType: 'FACT_ASSERTED', result: assertVerifyResult(db, ctx, false) };
    case 'verify': return { eventType: 'FACT_VERIFIED', result: assertVerifyResult(db, ctx, true) };
    case 'refer': return { eventType: 'HOLD_REFERRED', result: referResult(db, ctx) };
    case 'resolve': return { eventType: 'EVIDENCE_RESOLVED', result: resolveResult(db, ctx) };
    case 'saveBin': return { eventType: 'BIN_SAVED', result: saveBinResult(db, ctx) };
    case 'place': return { eventType: 'PLACEMENT_SET', result: placeResult(db, ctx) };
    case 'move': return { eventType: 'PLACEMENT_MOVED', result: moveResult(db, ctx) };
    case 'remove': return { eventType: 'PLACEMENT_REMOVED', result: removeResult(db, ctx) };
    case 'observe': return { eventType: 'OBSERVED', result: observeResult(db, ctx) };
    case 'close': return { eventType: 'BIN_CLOSED', result: closeResult(db, ctx) };
    case 'reopen': return { eventType: 'BIN_REOPENED', result: reopenResult(db, ctx) };
    case 'form23a': return { eventType: 'BATCH_FROZEN', result: form23aResult(db, ctx) };
    case 'print': return { eventType: 'PRINT_REQUESTED', result: printResult(db, ctx) };
    case 'device': return { eventType: 'DEVICE_REPORTED', result: deviceResult(db, ctx) };
    case 'paperDisposition': return { eventType: 'PAPER_DISPOSITIONED', result: paperDispositionResult(db, ctx) };
    case 'handoff': return { eventType: 'HANDOFF_RECORDED', result: handoffResult(db, ctx) };
    case 'advance': return { eventType: 'CLOCK_ADVANCED', result: advanceResult(db, ctx) };
    case 'activatePlan': return { eventType: 'PLAN_ACTIVATED', result: activatePlanResult(db, ctx) };
    case 'enablePartial': return {eventType:'PARTIAL_POLICY_ENABLED',result:enablePartialPolicy(db,ctx)};
    case 'approvePartial': return { eventType: 'PARTIAL_RELEASE_APPROVED', result: approvePartialResult(db, ctx) };
    default: fail(400, 'UNKNOWN_COMMAND', `Неизвестный тип команды ${ctx.type}`);
  }
}

export function getShift(db, actor = null) {
  const stream = currentStream(db);
  if (!stream) return null;
  const batch = one(db, 'SELECT * FROM batch WHERE streamId=? ORDER BY createdAt DESC LIMIT 1', stream.streamId);
  const holds = all(db, `SELECT * FROM hold WHERE batchId=? ORDER BY createdAt DESC`, batch.batchId).map(publicHold);
  const bins = all(db, 'SELECT * FROM bin WHERE batchId=? ORDER BY floorOrder ASC,binId ASC', batch.batchId).map((bin) => ({
    ...bin,
    dimensions: parseDims(bin.dimensionsMm),
    capacityUsage: capacityUsage(db, batch.batchId, bin.binId, stream.clockAt),
  }));
  const due = all(db, `SELECT d.*,i.identifier,l.type,l.revision AS legRevision FROM due d JOIN item i ON i.itemId=d.itemId JOIN leg l ON l.legId=d.legId WHERE d.batchId=? ORDER BY i.identifier ASC,d.status='successor',d.rowid DESC`, batch.batchId)
    .map((row) => ({ ...row, statusText: null }));
  const scanEvents = all(db, `SELECT * FROM event WHERE streamId=? AND type='SCAN_RECORDED' ORDER BY seq ASC`, stream.streamId);
  const dueItems = new Set(due.filter(row => !['candidate','storage'].includes(row.status)).map(row => row.itemId));
  const first = new Map();
  for (const event of scanEvents) {
    const payload = parseJson(event.payloadJson, {});
    const itemId = payload.result?.item?.itemId;
    if (!dueItems.has(itemId)) continue;
    if (!first.has(itemId)) first.set(itemId, payload.result?.outcome === 'certified');
  }
  const placements = tableCount(db, 'event', 'WHERE streamId=? AND type=?', [stream.streamId, 'PLACEMENT_SET']) + tableCount(db, 'event', 'WHERE streamId=? AND type=?', [stream.streamId, 'PLACEMENT_MOVED']);
  const manual = scanEvents.filter((event) => parseJson(event.payloadJson, {}).input?.args?.mode === 'manual').length;
  const lastAction = one(db, 'SELECT * FROM event WHERE streamId=? ORDER BY seq DESC LIMIT 1', stream.streamId);
  const pending = one(db, `SELECT * FROM pending_action WHERE batchId=? AND state IN ('pending','uncertain') ORDER BY createdAt DESC LIMIT 1`, batch.batchId);
  return {
    batchId: batch.batchId,
    revision: batch.revision,
    clockAt: iso(stream.clockAt),
    cutoffAt: iso(batch.cutoffAt),
    planId: one(db, 'SELECT planId FROM plan WHERE streamId=? AND active=1', stream.streamId)?.planId ?? null,
    policyId: 'demo-v1',
    ready: computePickup(db, { stream, batch, now: stream.clockAt }).ready,
    receiptId: one(db, 'SELECT receiptId FROM receipt WHERE batchId=?',batch.batchId)?.receiptId??null,
    released: Boolean(one(db, 'SELECT receiptId FROM receipt WHERE batchId=?', batch.batchId)),
    due,
    holds,
    bins,
    lastAction: lastAction ? { seq: lastAction.seq, type: lastAction.type, at: iso(lastAction.at) } : null,
    pendingDecision: pending && (!actor || pending.actorId === actor.actorId || actor.role === 'S') ? publicDecision(one(db, 'SELECT * FROM decision WHERE decisionId=?', pending.decisionId)) : null,
    counts: {
      due: dueItems.size,
      firstScanCertifications: [...first.values()].filter(Boolean).length,
      firstScans: first.size,
      scanSubmissions: scanEvents.length,
      manualSubmissions: manual,
      placementConfirmations: placements,
      openPrintAttempts: tableCount(db, 'print_attempt', "WHERE streamId=? AND state IN ('requested','claimed','escalated')", [stream.streamId]),
    },
    stream: { streamId: stream.streamId, scenarioId: stream.scenarioId, datasetLabel: stream.datasetLabel, seedDigest: stream.seedDigest },
  };
}

export function getItem(db, id) {
  const stream = currentStream(db);
  const item = one(db, 'SELECT * FROM item WHERE itemId=? OR identifier=?', id, id);
  if (!item) return null;
  const leg = latestLeg(db, stream.streamId, item.itemId);
  const facts = leg ? publicFactChips(db, leg.legId, stream.clockAt) : [];
  const decision = leg ? one(db, 'SELECT * FROM decision WHERE batchId IN (SELECT batchId FROM batch WHERE streamId=?) AND legId=? ORDER BY createdAt DESC LIMIT 1', stream.streamId, leg.legId) : null;
  const placement = one(db, `SELECT p.*,b.token FROM placement p JOIN bin b ON b.binId=p.binId WHERE p.streamId=? AND p.itemId=? AND p.active=1`, stream.streamId, item.itemId);
  const holds = leg ? all(db, `SELECT * FROM hold WHERE subjectId=? ORDER BY createdAt DESC`, leg.legId).map(publicHold) : [];
  const legs = all(db, `SELECT l.*,d.status AS dueStatus,d.successorLegId FROM leg l LEFT JOIN due d USING(legId)
    WHERE l.streamId=? AND l.itemId=? ORDER BY l.rowid DESC`, stream.streamId, item.itemId);
  return { item: publicItem(item, leg), legs, facts, decision: publicDecision(decision), placement: publicPlacement(placement), holds };
}

export function getBin(db, id) {
  const stream = currentStream(db);
  const bin = one(db, 'SELECT b.* FROM bin b JOIN batch ba USING(batchId) WHERE ba.streamId=? AND (b.binId=? OR b.token=?)', stream.streamId, id, id);
  if (!bin) return null;
  const placements = all(db, `SELECT p.*,i.identifier,i.weightG FROM placement p JOIN item i ON i.itemId=p.itemId WHERE p.binId=? ORDER BY p.confirmedAt DESC`, bin.binId)
    .map((row) => ({ ...row, weightG: placementWeight(db, row, stream.clockAt), confirmedAt: iso(row.confirmedAt), active: row.active === 1 }));
  const observations = all(db, `SELECT * FROM observation WHERE subjectId=? ORDER BY at DESC LIMIT 20`, bin.binId)
    .map((row) => ({ ...row, at: iso(row.at), evidence: parseJson(row.evidenceJson, {}), boundRevisions: parseJson(row.boundRevisionsJson, {}) }));
  const label = one(db, `SELECT docId,revision,status,renderHash,generatedAt FROM document WHERE kind='label' AND subjectId=? ORDER BY revision DESC LIMIT 1`, bin.binId);
  return { bin: { ...bin, dimensions: parseDims(bin.dimensionsMm) }, placements, observations, label };
}

export function getDocument(db, id) {
  const documentRow = one(db, 'SELECT docId,streamId,kind,subjectId,batchId,revision,status,templateId,inputsJson,inputDigest,renderHash,pageCount,generatedAt FROM document WHERE docId=?', id);
  if (!documentRow) return null;
  const attempts = all(db, 'SELECT attemptId,mode,requestedAt,claimedAt,deviceStatus,inspectionStatus,state FROM print_attempt WHERE docId=? ORDER BY requestedAt DESC', id)
    .map((row) => ({ ...row, requestedAt: iso(row.requestedAt), claimedAt: row.claimedAt === null ? null : iso(row.claimedAt) }));
  const copies = all(db, 'SELECT copyId,attemptId,observedDocId,observedRevision,pageNumbersJson,location,disposition,observedAttemptId,binToken,createdAt FROM copy WHERE docId=? ORDER BY createdAt DESC', id)
    .map((row) => ({ ...row, pageNumbers: parseJson(row.pageNumbersJson, []), createdAt: iso(row.createdAt) }));
  const effectiveCopyId = documentEffectiveCopy(db, documentRow)?.copyId;
  return { document: { ...documentRow, inputs: parseJson(documentRow.inputsJson, {}), generatedAt: iso(documentRow.generatedAt) },
    attempts, copies, effective: copies.find(copy => copy.copyId === effectiveCopyId) ?? null };
}

export function getPickup(db, selectedApproval = null) {
  const stream = currentStream(db);
  const batch = one(db, 'SELECT * FROM batch WHERE streamId=? ORDER BY createdAt DESC LIMIT 1', stream.streamId);
  const allowed=one(db,'SELECT * FROM partial_policy WHERE batchId=? AND validFrom<=? AND validUntil>?',batch.batchId,stream.clockAt,stream.clockAt);
  const recent=one(db,"SELECT approvalId FROM partial_approval WHERE batchId=? AND status='active' ORDER BY rowid DESC LIMIT 1",batch.batchId);
  let approval=null;
  if(recent && allowed) { try {approval=validateApprovalForHandoff(db,stream,batch,recent.approvalId,stream.clockAt);} catch(e) {if(!(e instanceof DomainError))throw e;} }
  const full=computePickup(db,{stream,batch,now:stream.clockAt});
  const partial = approval ? computePickup(db, { stream, batch, now: stream.clockAt, approval }) : null;
  const state = selectedApproval ? computePickup(db, { stream, batch, now: stream.clockAt,
    approval: validateApprovalForHandoff(db, stream, batch, selectedApproval, stream.clockAt) }) : full;
  return { ...state, partialPolicy: allowed, activeApprovalId: approval?.approvalId ?? null, partialReady: partial?.ready ?? false };
}


function latestFactValue(db, legId, field) {
  const row = one(db, `SELECT value FROM fact WHERE legId=? AND field=? AND verification='verified' ORDER BY revision DESC, createdAt DESC LIMIT 1`, legId, field);
  return row?.value ?? null;
}

function itemLookupRow(db, item, leg, currentStreamId, office, now) {
  const batch = one(db, 'SELECT b.* FROM batch b JOIN due d ON d.batchId=b.batchId WHERE d.legId=?', leg.legId)
    ?? one(db, 'SELECT * FROM batch WHERE streamId=? ORDER BY createdAt DESC LIMIT 1', leg.streamId);
  if (!batch || (office && batch.office !== office)) return null;
  const receipt = one(db, 'SELECT * FROM receipt WHERE batchId=?', batch.batchId);
  const approval = receipt?.approvalId ? one(db, 'SELECT * FROM partial_approval WHERE approvalId=?', receipt.approvalId) : null;
  const approvalEntries = approval ? parseJson(approval.entriesJson, []) : [];
  const physicalPlacement = one(db, `SELECT p.*,b.token,b.location,b.state AS binState,b.purpose AS binPurpose FROM placement p JOIN bin b ON b.binId=p.binId
    WHERE p.streamId=? AND p.itemId=? ORDER BY p.confirmedAt DESC,p.rowid DESC LIMIT 1`, leg.streamId, item.itemId);
  const placement = one(db, `SELECT p.*,b.token,b.location,b.state AS binState,b.purpose AS binPurpose FROM placement p JOIN bin b ON b.binId=p.binId
    WHERE p.streamId=? AND p.itemId=? AND p.legId=? ORDER BY p.confirmedAt DESC,p.rowid DESC LIMIT 1`, leg.streamId, item.itemId, leg.legId);
  const activePlacement = placement?.active === 1 ? placement : null;
  const pending = one(db, `SELECT pa.* FROM pending_action pa JOIN decision d USING(decisionId)
    WHERE pa.batchId=? AND pa.itemId=? AND d.legId=? AND pa.state IN ('pending','uncertain')
    ORDER BY pa.createdAt DESC,pa.rowid DESC LIMIT 1`, batch.batchId, item.itemId, leg.legId);
  const decision = pending
    ? one(db, 'SELECT * FROM decision WHERE decisionId=?', pending.decisionId)
    : one(db, 'SELECT * FROM decision WHERE streamId=? AND legId=? ORDER BY createdAt DESC,rowid DESC LIMIT 1', leg.streamId, leg.legId);
  const holds = all(db, `SELECT * FROM hold WHERE batchId=? AND status='open' AND subjectId IN (?,?) ORDER BY createdAt DESC`, batch.batchId, item.itemId, leg.legId).map(publicHold);
  const receiptBins = receipt ? parseJson(receipt.binIdsJson, []) : [];
  const excluded = approvalEntries.some(entry => entry.itemId === item.itemId);
  const dueRow = one(db, 'SELECT status,successorLegId FROM due WHERE batchId=? AND legId=?', batch.batchId, leg.legId);
  const dueStatus = dueRow?.status;
  const superseded = dueStatus === 'successor';
  const released = Boolean(!superseded && receipt && placement && placement.mode === 'dispatch' && receiptBins.includes(placement.binId));
  const releaseDisposition = receipt ? (superseded ? 'fulfilled-by-successor' : released ? 'released' : excluded ? 'excluded-held' : 'not-released') : null;
  let status = 'due';
  let nextAction = 'scan-or-verify';
  if (superseded) { status = 'superseded'; nextAction = 'superseded-by-successor'; }
  else if (released) { status = 'released'; nextAction = 'archive-or-certificate'; }
  else if (receipt && excluded) { status = 'excluded-held'; nextAction = 'retain-with-owner'; }
  else if (pending) {
    const authorized = decision?.state === 'live' && pending.state === 'pending'
      && Number.isFinite(decision.leaseUntil) && now < decision.leaseUntil;
    const unresolvedAction = 'resolve-pending-physical-action';
    if (decision.purpose === 'remove') { status = 'removal-pending'; nextAction = authorized ? 'confirm-removal' : unresolvedAction; }
    else if (decision.purpose === 'move') { status = 'move-pending'; nextAction = authorized ? 'confirm-move' : unresolvedAction; }
    else {
      status = authorized && decision.outcome === 'certified' ? 'certified-pending' : 'instruction-pending';
      nextAction = authorized ? 'confirm-or-investigate-placement' : unresolvedAction;
    }
  }
  else if (activePlacement) {
    status = activePlacement.mode === 'staged' ? 'staged' : activePlacement.binState === 'closed' ? 'closed-in-bin' : 'placed';
    nextAction = activePlacement.mode === 'staged' ? 'resolve-staging' : activePlacement.binState === 'closed' ? 'verify-documents' : 'close-bin-after-inventory';
  }
  else if (holds.length) { status = 'held'; nextAction = 'resolve-hold'; }
  else if (!activePlacement && physicalPlacement?.active === 1 && physicalPlacement.legId !== leg.legId) {
    status = 'custody-reconciliation';
    nextAction = 'remove-and-reassess';
  }
  else if (dueStatus === 'storage') { status = 'storage'; nextAction = 'wait-or-review-storage'; }
  else if (!dueStatus) { status = 'registered'; nextAction = 'verify-and-enter-roster'; }
  const destinationIndex = latestFactValue(db, leg.legId, 'destinationIndex');
  const lookupLocation = (row, authoritative) => row ? {
    binId: row.binId, binToken: row.token, physical: row.location,
    mode: row.mode, active: row.active === 1, binState: row.binState,
    placementLegId: row.legId, releaseAuthority: authoritative && row.active === 1,
    confirmedAt: iso(row.confirmedAt),
  } : null;
  const location = placement ? lookupLocation(placement, !superseded) : null;
  const proposedBin = pending && ['move', 'dispatch', 'stage'].includes(decision?.purpose)
    ? one(db, 'SELECT binId,token,location,state FROM bin WHERE binId=?', decision.chosenBinId) : null;
  const proposedLocation = proposedBin ? {
    binId: proposedBin.binId, binToken: proposedBin.token, physical: proposedBin.location, state: proposedBin.state,
  } : null;
  const physicalCustody = physicalPlacement ? {
    ...lookupLocation(physicalPlacement, !superseded && physicalPlacement.legId === leg.legId),
    custodyOnly: physicalPlacement.legId !== leg.legId,
  } : null;
  return {
    kind: 'item', id: item.itemId, itemId: item.itemId, identifier: item.identifier,
    legId: leg.legId, legRevision: leg.revision, itemType: leg.type, revision: leg.revision,
    batchId: batch.batchId, streamId: leg.streamId, historical: leg.streamId !== currentStreamId,
    createdAt: leg.createdAt ?? batch.createdAt, destinations: [destinationIndex].filter(Boolean),
    destinationIndex, status, releaseDisposition, receiptId: receipt?.receiptId ?? null,
    location, physicalCustody, proposedLocation, successorLegId: dueRow?.successorLegId ?? null,
    holds, decision: publicDecision(decision), nextAction,
  };
}

function shipmentLookupRows(db, query, stream, office) {
  const rows = [];
  for (const item of all(db, 'SELECT * FROM item WHERE identifier=? OR itemId=? ORDER BY itemId ASC', query.q, query.q)) {
    for (const leg of all(db, 'SELECT * FROM leg WHERE itemId=? ORDER BY createdAt DESC,rowid DESC', item.itemId)) {
      const row = itemLookupRow(db, item, leg, stream.streamId, office, stream.clockAt);
      if (row) rows.push(row);
    }
  }
  return rows;
}

function searchDate(value) {
  if (value == null) return null;
  return commandTime(/^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T00:00:00Z' : value);
}

export function search(db, query, office = null) {
  const stream = currentStream(db);
  const from = searchDate(query.from);
  const to = searchDate(query.to);
  const limit = 50;
  const offset = query.cursor == null ? 0 : /^\d+$/.test(query.cursor) ? Number(query.cursor) : NaN;
  if (!Number.isSafeInteger(offset)) fail(400, 'MALFORMED', 'Недопустимый cursor');
  if (from !== null && to !== null && from >= to) fail(400, 'MALFORMED', 'Некорректный интервал поиска');
  const results = [];
  if (query.q && !query.destination && (!query.kind || query.kind === 'item')) {
    results.push(...shipmentLookupRows(db, query, stream, office));
  }
  for (const bin of all(db, `SELECT b.* FROM bin b JOIN batch ba ON ba.batchId=b.batchId WHERE ba.streamId=? AND (? IS NULL OR ba.office=?)`, stream.streamId, office, office)) {
    const destinations = [bin.containerDir, bin.waybillDir].filter(Boolean);
    const hitText = [bin.binId, bin.token, ...destinations];
    if (query.q && !hitText.includes(query.q)) continue;
    if (query.destination && !destinations.includes(query.destination)) continue;
    if (query.kind && query.kind !== 'bin') continue;
    results.push({ kind: 'bin', id: bin.binId, revision: bin.revision, batchId: bin.batchId, createdAt: bin.createdAt, destinations, status: bin.state });
  }
  for (const doc of all(db, 'SELECT d.* FROM document d JOIN batch b USING(batchId) WHERE (? IS NULL OR b.office=?)', office, office)) {
    const input = parseJson(doc.inputsJson, {});
    const destinations = doc.kind === 'label' ? [input.bin?.containerDir].filter(Boolean) : [...new Set((input.bins ?? []).flatMap((bin) => [bin.containerDir, bin.waybillDir]).filter(Boolean))];
    const memberTokens = doc.kind === 'label' ? [input.bin?.token].filter(Boolean) : (input.bins ?? []).map((bin) => bin.token).filter(Boolean);
    const hitText = [doc.docId, doc.subjectId, ...memberTokens, ...destinations];
    if (query.q && !hitText.includes(query.q)) continue;
    if (query.destination && !destinations.includes(query.destination)) continue;
    if (query.kind && query.kind !== doc.kind) continue;
    results.push({ kind: doc.kind, id: doc.docId, revision: doc.revision, batchId: doc.batchId, createdAt: doc.generatedAt, destinations,
      status: doc.streamId === stream.streamId ? doc.status : 'archived' });
  }
  const filtered = results.filter(row => (from === null || from <= row.createdAt) && (to === null || row.createdAt < to));
  filtered.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const page = filtered.slice(offset, offset + limit);
  return { results: page, nextCursor: offset + limit < filtered.length ? String(offset + limit) : null };
}
