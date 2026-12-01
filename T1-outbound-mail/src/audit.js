import { canonicalize, digestCanonical, parseJson, sha256Text } from './canonical.js';
import { all, immediateTransaction, one, openDatabase } from './db.js';
import { claimPrint, executeCommand, resetCommand } from './commands.js';
import { currentStream, loadSeedFile, seedPathFor, seedScenario } from './seed.js';
import { DomainError } from './facts.js';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

function eventEnvelope(row) {
  return {
    schema: 1,
    streamId: row.streamId,
    seq: row.seq,
    at: row.at,
    actorId: row.actorId,
    role: row.role,
    commandId: row.commandId,
    type: row.type,
    batchId: row.batchId,
    policyId: row.policyId,
    fixture: row.fixture,
    payload: parseJson(row.payloadJson, {}),
    prevHash: row.prevHash,
  };
}

function eventRows(db, streamId) {
  return all(db, 'SELECT * FROM event WHERE streamId=? ORDER BY seq', streamId)
    .map(row => ({ ...eventEnvelope(row), hash: row.hash }));
}

function streamSnapshot(db, stream) {
  const { streamId, scenarioId, datasetKey, datasetLabel, seedDigest } = stream;
  const plans = all(db, 'SELECT planId,digest,sourceDigest,effectiveFrom,effectiveTo,fixture,active,createdAt FROM plan WHERE streamId=? ORDER BY planId', streamId);
  const policies = all(db, 'SELECT policyId,json,digest,createdAt FROM policy WHERE streamId=? ORDER BY policyId', streamId);
  const docs = all(db, 'SELECT docId,templateId,inputDigest,inputsJson,renderHash,renderBytes FROM document WHERE streamId=? ORDER BY docId', streamId);
  return {
    stream: { streamId, scenarioId, datasetKey, datasetLabel, seedDigest },
    plans: plans.map(plan => ({ ...plan, rows: all(db, 'SELECT * FROM plan_row WHERE planId=? ORDER BY rowId', plan.planId) })),
    policies: policies.map(row => ({ ...row, json: parseJson(row.json, {}) })),
    documents: docs.map(({ renderBytes, inputsJson, ...doc }) => ({ ...doc, inputs: parseJson(inputsJson, {}) })),
    artifacts: Object.fromEntries(docs.map(doc => [doc.renderHash, Buffer.from(doc.renderBytes).toString('base64')])),
  };
}

export function exportAudit(db, streamId) {
  db.exec('SAVEPOINT export_audit');
  try {
    return buildAudit(db, streamId);
  } finally {
    db.exec('RELEASE export_audit');
  }
}

function buildAudit(db, streamId) {
  const stream = one(db, 'SELECT rowid AS ordinal,* FROM stream WHERE streamId=?', streamId);
  if (!stream) throw new Error('Unknown audit stream');
  const events = eventRows(db, streamId);
  const { artifacts, ...inputs } = streamSnapshot(db, stream);
  const history = all(db, 'SELECT streamId FROM stream WHERE rowid<? ORDER BY rowid', stream.ordinal)
    .map(row => ({ streamId: row.streamId, events: eventRows(db, row.streamId) }));
  const passport = events.find(event => event.type === 'HANDOFF_RECORDED')?.payload.result.passport ?? null;
  return { schema: 1, streamId, exportedAt: new Date(0).toISOString(), inputs, history, events, artifacts, passport };
}

const DEFAULT_SEED_ROOT = fileURLToPath(new URL('../', import.meta.url));
const equal = (a, b) => canonicalize(a) === canonicalize(b);

function replayEvent(db, event, seedBundle) {
  const actor = one(db, 'SELECT * FROM actor WHERE actorId=?', event.actorId);
  if (!actor || actor.role !== event.role) throw new Error('actor or role differs from local grants');
  const input = event.payload.input;
  if (event.type === 'PRINT_CLAIMED' || event.type === 'PRINT_CANCELLED') {
    try {
      claimPrint(db, { attemptId: input.attemptId, actor, commandId: input.commandId });
    } catch (error) {
      if (!(error instanceof DomainError) || event.type !== 'PRINT_CANCELLED' || error.code !== 'PRINT_UNCERTAIN') throw error;
    }
  } else if (event.type === 'RESET_RECORDED') {
    if (resetCommand(db, actor, input, seedBundle).status !== 200) throw new Error('reset refused');
  } else {
    executeCommand(db, actor, input);
  }
}

function replayStream(db, { streamId, events }, seedBundle, releaseCounters = null) {
  if (currentStream(db)?.streamId !== streamId || !events.length) throw new Error('missing or unordered stream genesis');
  for (const [index, event] of events.entries()) {
    try {
      const reset = event.type === 'RESET_RECORDED';
      if (reset && index !== events.length - 1) throw new Error('reset must terminate its stream');
      if (index > 0) replayEvent(db, event, seedBundle);
      const derived = one(db, 'SELECT * FROM event WHERE streamId=? AND seq=?', streamId, index + 1);
      if (!derived || !equal({ ...eventEnvelope(derived), hash: derived.hash }, event)) {
        if (releaseCounters && event.type === 'HANDOFF_RECORDED' && derived?.type === 'COMMAND_REJECTED') {
          const result = parseJson(derived.payloadJson, {}).result;
          if (result?.code === 'NOT_READY') {
            releaseCounters.readinessViolations += 1;
            releaseCounters.unaccountedCopiesAtRelease = one(db,
              "SELECT COUNT(*) AS n FROM copy WHERE streamId=? AND disposition='unaccounted'", streamId).n;
          }
        }
        throw new Error('event differs from executed input or derived outcome');
      }
    } catch (error) {
      throw new Error(`replay ${streamId} event ${index + 1}: ${error.message}`);
    }
  }
}

function verifyReplay(audit, seedRoot, counters) {
  const datasetKey = audit.inputs?.stream?.datasetKey;
  if (!['sample', 'surrogate', 'organizer'].includes(datasetKey) || !Array.isArray(audit.history)) {
    throw new Error('missing replay seed or stream history');
  }
  let seedBundle;
  try {
    seedBundle = { ...loadSeedFile(seedPathFor(seedRoot, datasetKey)), datasetKey };
  } catch {
    throw new Error('trusted local seed is missing or invalid');
  }
  if (seedBundle.digest !== audit.inputs.stream.seedDigest) throw new Error('local seed digest differs from export');
  const db = openDatabase(':memory:');
  try {
    immediateTransaction(db, () => seedScenario(db, seedBundle));
    for (const history of audit.history) replayStream(db, history, seedBundle);
    replayStream(db, audit, seedBundle, counters);
    const stream = one(db, 'SELECT * FROM stream WHERE streamId=?', audit.streamId);
    const { artifacts, ...inputs } = streamSnapshot(db, stream);
    if (!equal(inputs, audit.inputs)) throw new Error('replayed source, plan, policy or document inputs differ');
    if (!equal(artifacts, audit.artifacts)) throw new Error('replayed document artifacts differ');
  } finally {
    db.close();
  }
}

export function verifyAuditObject(audit, qrText = null, { seedRoot = DEFAULT_SEED_ROOT } = {}) {
  try {
    return verifyAudit(audit, qrText, seedRoot);
  } catch {
    return { ok: false, errors: ['export contains malformed evidence'], warnings: [], counters: {} };
  }
}

function verifyAudit(audit, qrText, seedRoot) {
  const errors = [];
  const warnings = [];
  if (!audit || audit.schema !== 1 || typeof audit.streamId !== 'string' || !Array.isArray(audit.events)) {
    return { ok: false, errors: ['export schema/stream/events malformed'], warnings, counters: {} };
  }
  let prev = '0'.repeat(64);
  let last = null;
  for (const [index, event] of audit.events.entries()) {
    if (event.streamId !== audit.streamId) errors.push(`event ${index + 1}: stream mismatch`);
    if (event.seq !== index + 1) errors.push(`event ${index + 1}: non-monotonic seq ${event.seq}`);
    if (event.prevHash !== prev) errors.push(`event ${event.seq}: previous hash mismatch`);
    const { hash, ...unsigned } = event;
    const recomputed = crypto.createHash('sha256').update(canonicalize(unsigned), 'utf8').digest('hex');
    if (hash !== recomputed) errors.push(`event ${event.seq}: hash mismatch`);
    if (!event.actorId || !event.role || !event.commandId || !event.type) errors.push(`event ${event.seq}: missing actor/role/command/type`);
    if (event.seq > 1 && event.at < audit.events[index - 1].at) errors.push(`event ${event.seq}: time moved backwards`);
    prev = hash;
    last = event;
  }
  for (const [renderHash, base64] of Object.entries(audit.artifacts ?? {})) {
    const bytes = Buffer.from(base64, 'base64');
    const actual = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actual !== renderHash) errors.push(`artifact ${renderHash}: render byte hash mismatch`);
    if (!bytes.toString('utf8').includes('Демонстрация')) warnings.push(`artifact ${renderHash}: demo marking not visible`);
  }
  const handoffs = audit.events.filter((event) => event.type === 'HANDOFF_RECORDED');
  const counters = {
    readinessViolations: 0,
    duplicateActivePlacements: 0,
    unaccountedCopiesAtRelease: 0,
    handoffCount: handoffs.length,
  };
  if (handoffs.length > 1) errors.push('more than one handoff in stream');
  const receiptEvent = handoffs[0];
  let passport = audit.passport;
  if (receiptEvent) {
    const sealed=receiptEvent.payload?.result?.passport;
    if (!sealed || !audit.passport || canonicalize(sealed)!==canonicalize(audit.passport)) errors.push('detached passport differs from handoff event');
    passport = sealed ?? passport;
    if (!passport) errors.push('handoff event carries no passport');
    if (passport) {
      if (passport.evidenceSeq !== receiptEvent.seq - 1) errors.push('passport evidenceSeq is not the immediately preceding event');
      const anchored = audit.events[passport.evidenceSeq - 1];
      if (!anchored || anchored.hash !== passport.evidenceHash) errors.push('passport evidenceHash does not match anchored event');
      const { certificateDigest, ...unsignedPassport } = passport;
      if (digestCanonical(unsignedPassport) !== certificateDigest) errors.push('passport digest mismatch');
      if (!passport.due?.length) errors.push('passport has no due ledger');
      if (!passport.bins?.length) errors.push('passport has no outgoing bins');
      if (!passport.form23a?.copyId) counters.readinessViolations += 1;
      const itemIds = [];
      for (const bin of passport.bins ?? []) {
        if (!bin.copyId || !bin.inventoryObservationId) counters.readinessViolations += 1;
        itemIds.push(...(bin.itemIds ?? []));
      }
      const excluded=passport.exclusionManifest??[];
      const released=(passport.due??[]).filter(x=>x.disposition==='released').map(x=>x.itemId);
      const held=(passport.due??[]).filter(x=>x.disposition==='excluded-held').map(x=>x.itemId);
      const sameSet=(a,b)=>canonicalize([...a].sort())===canonicalize([...b].sort());
      const active = (passport.due ?? []).filter(row => row.disposition !== 'fulfilled-by-successor');
      if (!sameSet(released,itemIds)||!sameSet(held,excluded.map(e=>e.itemId))||released.length+held.length!==active.length) errors.push('dispatch and held partition differs from roster');
      if (new Set(active.map(row => row.itemId)).size !== active.length) errors.push('repeated active item in due ledger');
      if (passport.handoff?.mode==='partial' && (!passport.partialPolicy || !excluded.length || excluded.some(e=>!e.ownerId||!e.reason||!e.authorizedBy||e.policyId!==passport.partialPolicy.policyId))) errors.push('missing partial authorization');
      if (passport.handoff?.mode==='full' && excluded.length) errors.push('full release excludes due items');
      if (!audit.inputs?.plans?.some(plan=>plan.planId===passport.planId&&plan.digest===passport.planDigest)) errors.push('exported plan version mismatch');
      for(const h of [passport.form23a?.renderHash,...(passport.bins??[]).map(x=>x.labelRenderHash)]) if(!h||!Object.hasOwn(audit.artifacts??{},h)) errors.push('missing effective document bytes');
      if (counters.readinessViolations) errors.push('release lacks effective paper or inventory evidence');
      const duplicates = itemIds.length - new Set(itemIds).size;
      counters.duplicateActivePlacements = duplicates;
      if (duplicates) errors.push('duplicate item appears in released bins');
      const expectedQr = `SMENA1:${passport.batchId}:${passport.batchRevision}:${certificateDigest}`;
      if (qrText !== null) {
        if (qrText !== expectedQr) errors.push('supplied QR text does not match independently recomputed receipt QR');
      } else {
        warnings.push('Внутренняя проверка согласованности: independent QR text was not supplied');
      }
    }
  } else if (qrText !== null) {
    errors.push('QR supplied but export has no handoff receipt');
  }
  const printClaims = audit.events.filter((event) => event.type === 'PRINT_CLAIMED').length;
  const printRequests = audit.events.filter((event) => event.type === 'PRINT_REQUESTED').length;
  if (printClaims > printRequests) errors.push('more print claims than requests');
  if (!receiptEvent && audit.passport !== null) errors.push('detached passport without recorded handoff');
  if (!errors.length) {
    try { verifyReplay(audit, seedRoot, counters); }
    catch (error) { errors.push(error.message); }
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    counters,
    streamId: audit.streamId,
    receiptId: passport?.handoff?.receiptId ?? null,
    mode: qrText !== null ? 'transfer-qr' : 'internal-consistency',
    terminalHash: last?.hash ?? null,
  };
}
