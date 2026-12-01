import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PRODUCT_ROOT } from './harness.mjs';

const canonical = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'canonical.js')).href);
const auditModule = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'audit.js')).href);
const { canonicalize, digestCanonical, sha256Text } = canonical;
const { verifyAuditObject } = auditModule;

const STREAM = 'stream-independent-001';
const BATCH = 'batch-independent-001';
const AT_SEED = Date.parse('2026-11-27T10:00:00.000Z');
const AT_HANDOFF = Date.parse('2026-11-27T11:00:00.000Z');
const ZERO = '0'.repeat(64);

function hashEvent(event) {
  const { hash, ...unsigned } = event;
  return sha256Text(canonicalize(unsigned));
}

function makePassport() {
  const body = {
    schema: 1,
    office: '114000',
    batchId: BATCH,
    batchRevision: 7,
    cutoffAt: '2026-11-27T18:00:00.000Z',
    streamId: STREAM,
    planId: 'plan-independent-v1',
    planDigest: 'a'.repeat(64),
    policyId: 'demo-v1',
    policyDigest: 'b'.repeat(64),
    evidenceSeq: 1,
    evidenceHash: ZERO,
    due: [
      { itemId: 'I:DEMO-01', legId: 'L-1', disposition: 'released', decisionIds: ['D-1'], factIds: [] },
      { itemId: 'I:DEMO-02', legId: 'L-2', disposition: 'released', decisionIds: ['D-2'], factIds: [] },
    ],
    held: [],
    bins: [
      {
        binId: 'B-1', token: 'BIN-B04', revision: 3, containerDir: 'У-2', waybillDir: 'Н-2', itemCount: 1,
        itemIds: ['I:DEMO-01'], labelDocId: 'DOC-L-1', labelRevision: 3, labelRenderHash: 'c'.repeat(64),
        copyId: 'C-1', inventoryObservationId: 'O-1',
      },
      {
        binId: 'B-2', token: 'BIN-B07', revision: 3, containerDir: 'У-3', waybillDir: 'Н-3', itemCount: 1,
        itemIds: ['I:DEMO-02'], labelDocId: 'DOC-L-2', labelRevision: 3, labelRenderHash: 'd'.repeat(64),
        copyId: 'C-2', inventoryObservationId: 'O-2',
      },
    ],
    form23a: { docId: 'DOC-F-1', revision: 1, renderHash: 'e'.repeat(64), copyId: 'C-3' },
    handoff: {
      receiptId: 'RCPT-1', actorId: 'actor-courier', registeredName: 'Курьер Демо',
      handedAt: '2026-11-27T11:00:00.000Z', fixture: true, mode: 'full', approvalId: null,
    },
  };
  body.certificateDigest = digestCanonical(body);
  return body;
}

// Rebuilds every hash and the passport digest so that a mutation cannot be
// caught by a naive checksum check alone. This models an attacker with database
// write access, which the offline verifier is supposed to constrain.
function seal(audit) {
  audit.events.forEach((event, index) => { event.seq = index + 1; });
  const handoffIndex = audit.events.findIndex((event) => event.type === 'HANDOFF_RECORDED');
  let prev = ZERO;
  for (let index = 0; index < audit.events.length; index += 1) {
    const event = audit.events[index];
    event.prevHash = prev;
    event.hash = hashEvent(event);
    prev = event.hash;
    if (index === handoffIndex) {
      const passport = event.payload.result.passport;
      passport.evidenceSeq = index;
      passport.evidenceHash = audit.events[index - 1].hash;
      delete passport.certificateDigest;
      passport.certificateDigest = digestCanonical(passport);
      event.payload.result.certificateDigest = passport.certificateDigest;
      event.hash = hashEvent(event);
      prev = event.hash;
      audit.passport = passport;
    }
  }
  return audit;
}

function makeAudit() {
  const seed = {
    schema: 1, streamId: STREAM, seq: 1, at: AT_SEED, actorId: 'system', role: 'system',
    commandId: 'seed-independent', type: 'SEED_LOADED', batchId: BATCH, policyId: 'demo-v1', fixture: 1,
    payload: { input: { scenarioId: 'baseline' }, result: { streamId: STREAM }, changes: [] }, prevHash: ZERO,
  };
  seed.hash = hashEvent(seed);
  const passport = makePassport();
  passport.evidenceHash = seed.hash;
  delete passport.certificateDigest;
  passport.certificateDigest = digestCanonical(passport);
  const handoff = {
    schema: 1, streamId: STREAM, seq: 2, at: AT_HANDOFF, actorId: 'actor-courier', role: 'C',
    commandId: 'handoff-independent', type: 'HANDOFF_RECORDED', batchId: BATCH, policyId: 'demo-v1', fixture: 1,
    payload: {
      input: { type: 'handoff', commandId: 'handoff-independent', batchId: BATCH, expected: { batchRevision: 7 }, args: { mode: 'full' } },
      result: { receiptId: 'RCPT-1', certificateDigest: passport.certificateDigest, passport },
      changes: [],
    },
    prevHash: seed.hash,
  };
  handoff.hash = hashEvent(handoff);
  return {
    schema: 1,
    streamId: STREAM,
    exportedAt: '1970-01-01T00:00:00.000Z',
    inputs: {
      stream: { streamId: STREAM, scenarioId: 'baseline', datasetKey: 'sample', datasetLabel: 'Учебный набор', seedDigest: 'f'.repeat(64) },
      plans: [{ planId: 'plan-independent-v1', digest: 'a'.repeat(64), sourceDigest: 'f'.repeat(64), effectiveFrom: 0, effectiveTo: null, fixture: 1, active: 1, createdAt: AT_SEED }],
      policies: [{ policyId: 'demo-v1', digest: 'b'.repeat(64), json: { policyId: 'demo-v1', leaseSeconds: 120 }, createdAt: AT_SEED }],
    },
    events: [seed, handoff],
    artifacts: {},
    passport,
  };
}

function qrFor(passport) {
  return `SMENA1:${passport.batchId}:${passport.batchRevision}:${passport.certificateDigest}`;
}

function clone(audit) { return structuredClone(audit); }

test('C5: a rehashed passport and a seed stub cannot stand in for an actual handoff export', () => {
  const audit = makeAudit();
  assert.equal(verifyAuditObject(audit).ok, false);
  assert.equal(verifyAuditObject(audit, qrFor(audit.passport)).ok, false);
});

test('verifier rejects a QR from a different stream, a hash break and an artifact byte change', () => {
  const wrongQr = verifyAuditObject(makeAudit(), `SMENA1:${BATCH}:7:${'9'.repeat(64)}`);
  assert.equal(wrongQr.ok, false);
  assert.ok(wrongQr.errors.some((error) => /QR text/.test(error)));

  const broken = clone(makeAudit());
  broken.events[1].payload.result.receiptId = 'RCPT-FORGED';
  const brokenResult = verifyAuditObject(broken);
  assert.equal(brokenResult.ok, false);
  assert.ok(brokenResult.errors.some((error) => /hash mismatch/.test(error)));

  const artifact = clone(makeAudit());
  artifact.artifacts['f'.repeat(64)] = Buffer.from('<html>tampered</html>', 'utf8').toString('base64');
  const artifactResult = verifyAuditObject(artifact);
  assert.equal(artifactResult.ok, false);
  assert.ok(artifactResult.errors.some((error) => /render byte hash mismatch/.test(error)));
});

test('verifier rejects duplicate released items and a non-adjacent evidence anchor even after rehashing', () => {
  const duplicate = clone(makeAudit());
  duplicate.passport.bins[1].itemIds = ['I:DEMO-01'];
  seal(duplicate);
  const duplicateResult = verifyAuditObject(duplicate);
  assert.equal(duplicateResult.ok, false);
  assert.ok(duplicateResult.errors.some((error) => /duplicate item/.test(error)));

  const anchor = clone(makeAudit());
  anchor.passport.evidenceSeq = 0;
  seal(anchor);
  // seal rewrites evidenceSeq to the true preceding sequence, so force the
  // out-of-prefix anchor after sealing and recompute only the digest.
  const handoff = anchor.events.find((event) => event.type === 'HANDOFF_RECORDED');
  handoff.payload.result.passport.evidenceSeq = 0;
  delete handoff.payload.result.passport.certificateDigest;
  handoff.payload.result.passport.certificateDigest = digestCanonical(handoff.payload.result.passport);
  handoff.payload.result.certificateDigest = handoff.payload.result.passport.certificateDigest;
  handoff.hash = hashEvent(handoff);
  const anchorResult = verifyAuditObject(anchor);
  assert.equal(anchorResult.ok, false);
  assert.ok(anchorResult.errors.some((error) => /evidenceSeq/.test(error) || /evidenceHash/.test(error)));
});

test('verifier rejects more than one terminal handoff in a stream', () => {
  const audit = clone(makeAudit());
  const second = structuredClone(audit.events[1]);
  second.commandId = 'handoff-second';
  second.payload.result.receiptId = 'RCPT-2';
  second.payload.result.passport.handoff.receiptId = 'RCPT-2';
  second.payload.result.passport.certificateDigest = digestCanonical((() => {
    const { certificateDigest, ...rest } = second.payload.result.passport;
    return rest;
  })());
  second.payload.result.certificateDigest = second.payload.result.passport.certificateDigest;
  audit.events.push(second);
  seal(audit);
  const result = verifyAuditObject(audit);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /more than one handoff/.test(error)));
});

// The following four cases encode C5's requirement that a rehashed but
// logically invalid historical decision must not verify. They are expected to
// fail while the verifier only checks the chain, not the transition semantics.
test('C5: a disappeared due item must fail even when every hash is recomputed', () => {
  const audit = clone(makeAudit());
  audit.passport.due = audit.passport.due.filter((row) => row.itemId !== 'I:DEMO-02');
  seal(audit);
  const result = verifyAuditObject(audit);
  assert.equal(result.ok, false, 'a release claiming fewer due items than the anchored roster must not verify');
});

test('C5: missing readiness evidence (no effective 23а copy) must fail even after rehashing', () => {
  const audit = clone(makeAudit());
  audit.passport.form23a = { ...audit.passport.form23a, copyId: null };
  seal(audit);
  const result = verifyAuditObject(audit);
  assert.equal(result.ok, false, 'readiness violations must be errors, not advisory counters');
  assert.equal(result.counters.readinessViolations, 1);
});

test('C5: an unauthorized role in the anchored prefix must fail even after rehashing', () => {
  const audit = clone(makeAudit());
  audit.events[0].role = 'C';
  seal(audit);
  const result = verifyAuditObject(audit);
  assert.equal(result.ok, false, 'a courier cannot author the seed authority event');
});

test('C5: an omitted policy snapshot must fail even after rehashing', () => {
  const audit = clone(makeAudit());
  audit.inputs.policies = [];
  seal(audit);
  const result = verifyAuditObject(audit);
  assert.equal(result.ok, false, 'verification without the referenced policy snapshot must not project defaults');
});
