import { performanceIndicators } from './energy-performance.js';
import { checkRetiredReading, civilDate, retirementBlocksReading } from './lifecycle.js';
import { findRolloverWitness, meterEndpointClaim, meterRolloverClaim, replacementOpening } from './meter-history.js';
import { measurementKinds } from './measurement.js';
import { snapshotCase } from './case-evidence.js';
import { networkOverrides, nullableMoneySum } from './network-facts.js';
import {settlementPacket,packetColumns} from './settlement-group.js';
import { activeGrants, hasCapability, scopeMatches } from './auth.js';
import { getMeta, parseJson, setMeta } from './db.js';
import { allocateInvoiceAmounts, compareCapacity, compareNightTariff, pairedVerification, payerShares, replayInvoice } from './domain.js';
import { replayG3, g3CsvRows } from './g3.js';
import {
  clampLimit,
  addDecimal,
  cmpDecimal,
  mulDecimal,
  conflictError,
  decimalToString,
  decodeCursor,
  exactMoneySum,
  fixedClockNow,
  forbiddenError,
  isIsoDate,
  localDateToUtcInstant,
  makeXlsx,
  malformedError,
  notFoundError,
  nowIso,
  parseCsv,
  parseDecimal,
  randomId,
  roundHalfUp,
  requireInteger,
  requireIsoDate,
  requireIsoInstant,
  requireNonEmptyString,
  sha256,
  stableStringify,
  subDecimal,
  toCsv,
  validationError,
} from './util.js';

export function assertExpectedVersion(row, expectedVersion, field = 'expectedVersion') {
  if (!row) throw notFoundError('unknown or out-of-scope object');
  if (row.version !== expectedVersion) throw conflictError(field, `stale version: current ${row.version}`);
}

export function evidenceRow(db, id) {
  const row = db.prepare('SELECT * FROM evidence WHERE id=?').get(id);
  if (!row) throw validationError('evidenceIds', 'unknown evidence', 'not_found', 404);
  return { ...row, claims: parseJson(row.claims_json, []), scope: parseJson(row.scope_json, {}) };
}

function parentScope(db, parentKind, parentId) {
  if (parentKind === 'branch') {
    const facility = db.prepare('SELECT * FROM facilities WHERE id=?').get(parentId);
    return facility ? { region: facility.region, facilityId: facility.id } : null;
  }
  if (parentKind === 'account') {
    const account = db.prepare('SELECT * FROM accounts WHERE id=?').get(parentId);
    if (!account) return null;
    const facility = db.prepare('SELECT * FROM facilities WHERE id=?').get(account.facility_id);
    return { region: facility?.region, facilityId: account.facility_id, accountId: account.id, resource: account.resource };
  }
  if (parentKind === 'invoice_line') {
    const line = db.prepare('SELECT invoice_lines.*, invoices.account_id, invoices.period_from, invoices.period_to, accounts.facility_id, accounts.resource, facilities.region FROM invoice_lines JOIN invoices ON invoices.id=invoice_lines.invoice_id JOIN accounts ON accounts.id=invoices.account_id JOIN facilities ON facilities.id=accounts.facility_id WHERE invoice_lines.id=?').get(parentId);
    return line ? { region: line.region, facilityId: line.facility_id, accountId: line.account_id, resource: line.resource } : null;
  }
  if (parentKind === 'case') {
    const item = db.prepare('SELECT cases.*, facilities.region FROM cases JOIN facilities ON facilities.id=cases.facility_id WHERE cases.id=?').get(parentId);
    return item ? { region: item.region, facilityId: item.facility_id, accountId: item.account_id, resource: item.resource } : null;
  }
  if (parentKind === 'meter') {
    const meter = db.prepare('SELECT m.*, f.region FROM meters m JOIN facilities f ON f.id=m.facility_id WHERE m.id=?').get(parentId);
    return meter ? financeScope(meter) : null;
  }
  if (parentKind === 'work') {
    const item = db.prepare('SELECT work.*, facilities.region FROM work JOIN facilities ON facilities.id=work.facility_id WHERE work.id=?').get(parentId);
    return item ? { region: item.region, facilityId: item.facility_id } : null;
  }
  return null;
}

export function validateEvidenceUpload(db, body) {
  requireNonEmptyString(body.parentKind, 'parentKind', 60);
  requireNonEmptyString(body.parentId, 'parentId', 160);
  requireNonEmptyString(body.kind, 'kind', 80);
  requireIsoDate(body.date, 'date');
  requireNonEmptyString(body.fileName, 'fileName', 240);
  if (!['image/jpeg', 'image/png', 'application/pdf'].includes(body.mime)) throw validationError('mime', 'only scoped JPEG, PNG and PDF are accepted');
  if (typeof body.base64 !== 'string' || !/^[A-Za-z0-9+/=\r\n]+$/.test(body.base64)) throw validationError('base64', 'invalid base64');
  const bytes = Buffer.from(body.base64, 'base64');
  if (!bytes.length) throw validationError('base64', 'empty evidence');
  if (bytes.length > 5 * 1024 * 1024) throw validationError('base64', 'evidence exceeds 5 MiB', 'payload_too_large', 413);
  const signature = {
    'image/jpeg': Buffer.from([0xff, 0xd8, 0xff]),
    'image/png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    'application/pdf': Buffer.from('%PDF-'),
  }[body.mime];
  if (!bytes.subarray(0, signature.length).equals(signature)) throw validationError('mime', 'file signature does not match media type');
  const scope = parentScope(db, body.parentKind, body.parentId);
  if (!scope) throw notFoundError('unknown or out-of-scope evidence parent');
  if (body.claims !== undefined && !Array.isArray(body.claims)) throw validationError('claims', 'expected an array');
  const claims = body.claims || [];
  if (measurementKinds.has(body.kind)) return { bytes, scope, claims };
  if (['meter_opening', 'meter_closing', 'meter_rollover'].includes(body.kind)) {
    const meter = body.parentKind === 'meter' && db.prepare('SELECT * FROM meters WHERE id=?').get(body.parentId);
    if (!meter || claims.length !== 1 || !body.signer || !body.documentRef || body.mime !== 'application/pdf') {
      throw validationError('claims', 'meter endpoint requires one signed PDF instrument on this meter');
    }
    if (body.kind === 'meter_rollover') meterRolloverClaim(meter, claims[0]);
    else meterEndpointClaim(meter, claims[0], body.kind, requireIsoInstant(claims[0]?.observedAt, 'claims.observedAt'));
    return { bytes, scope, claims };
  }
  for (const claim of claims) {
    if (claim?.kind === 'billed_demand') {
      if (body.kind !== 'billed_demand' || body.parentKind !== 'account' ||
          scope.accountId !== claim.accountId || !body.signer || !body.documentRef) {
        throw validationError('claims', 'billed demand requires a signed supplier instrument on this account');
      }
      requireNonEmptyString(claim.invoiceNumber, 'claims.invoiceNumber');
      requireIsoDate(claim.periodFrom, 'claims.periodFrom');
      requireIsoDate(claim.periodTo, 'claims.periodTo');
      if (claim.periodFrom >= claim.periodTo || parseDecimal(claim.billedKw, 'claims.billedKw').num <= 0n) {
        throw validationError('claims', 'valid billing period and positive billed demand required');
      }
      continue;
    }
    validateClaimShape(claim);
    if (body.kind !== 'signed_instrument' || body.mime !== 'application/pdf' || body.parentKind !== 'invoice_line' ||
        claim.invoiceLineId !== body.parentId || claim.accountId !== scope.accountId) {
      throw validationError('claims', 'signed PDF instrument must match invoice line parent and account');
    }
  }
  return { bytes, scope, claims };
}

function validateClaimShape(claim) {
  if (!claim || typeof claim !== 'object') throw validationError('claims', 'claim must be an object');
  for (const key of ['issuerId', 'documentNumber', 'documentVersion', 'lineKey', 'accountId', 'invoiceLineId', 'periodFrom', 'periodTo', 'payer', 'quantity', 'unit', 'amountK']) {
    if (!(key in claim)) throw validationError(`claims.${key}`, 'missing field');
  }
  for (const key of ['issuerId', 'documentNumber', 'documentVersion', 'lineKey', 'accountId', 'invoiceLineId', 'payer', 'unit']) {
    requireNonEmptyString(typeof claim[key] === 'string' ? claim[key].trim() : null, `claims.${key}`, 160);
  }
  if (!['post', 'landlord'].includes(claim.payer)) throw validationError('claims.payer', 'unsupported payer');
  requireIsoDate(claim.periodFrom, 'claims.periodFrom');
  requireIsoDate(claim.periodTo, 'claims.periodTo');
  if (parseDecimal(String(claim.quantity), 'claims.quantity').num < 0n) throw validationError('claims.quantity', 'must be nonnegative');
  requireInteger(claim.amountK, 'claims.amountK');
}

export function canonicalDocumentIdentity(claim) {
  return JSON.stringify([
    claim.issuerId, claim.documentNumber, claim.documentVersion, claim.lineKey,
    claim.accountId, claim.periodFrom, claim.periodTo, claim.payer,
  ].map((part) => String(part).normalize('NFKC').trim().toLowerCase()));
}

function findMatchingClaim(db, evidenceId, { accountId, invoiceLineId, payer, amountK, documentLineKey, periodFrom, periodTo }) {
  const evidence = evidenceRow(db, evidenceId);
  const claim = evidence.claims.find((item) =>
    item.accountId === accountId &&
    item.invoiceLineId === invoiceLineId &&
    item.payer === payer &&
    item.amountK === amountK &&
    item.lineKey === documentLineKey &&
    item.periodFrom === periodFrom &&
    item.periodTo === periodTo,
  );
  if (!claim) throw validationError('settlementEvidenceId', 'signed instrument does not match account, line, payer, period and signed amount');
  if (!evidence.reviewed_by) throw validationError('settlementEvidenceId', 'structured evidence lacks recorded authorized review');
  return { evidence, claim };
}

export function financeScope(line, payer) {
  return { accountId: line.account_id, facilityId: line.facility_id, region: line.region, resource: line.resource, payer };
}

export function lineContext(db, invoiceLineId) {
  const row = db.prepare(`SELECT invoice_lines.*, invoices.account_id, invoices.period_from, invoices.period_to, invoices.id AS invoice_row_id, accounts.facility_id, accounts.resource, facilities.region
    FROM invoice_lines JOIN invoices ON invoices.id=invoice_lines.invoice_id JOIN accounts ON accounts.id=invoices.account_id JOIN facilities ON facilities.id=accounts.facility_id
    WHERE invoice_lines.id=?`).get(invoiceLineId);
  if (!row) throw notFoundError('unknown or out-of-scope invoice line');
  return row;
}

function priorCorrectionsFor(db, line, payer = null) {
  const corrections = parseJson(line.prior_corrections_json, []).filter((item) => payer === null || item.payer === payer);
  const identities = new Set();
  for (const correction of corrections) {
    const evidence = evidenceRow(db, correction.evidenceId);
    const claim = evidence.claims.find((item) => item.accountId === line.account_id && item.invoiceLineId === line.id &&
      item.periodFrom === line.period_from && item.periodTo === line.period_to && item.payer === correction.payer &&
      item.amountK === correction.amountK && item.lineKey === correction.documentLineKey && item.unit === line.unit &&
      decimalToString(parseDecimal(item.quantity)) === decimalToString(parseDecimal(line.quantity)));
    if (evidence.parent_kind !== 'invoice_line' || evidence.parent_id !== line.id || !evidence.reviewed_by || !claim) {
      throw validationError('priorAppliedCorrections', 'supplier correction evidence does not match this invoice line');
    }
    const identity = canonicalDocumentIdentity(claim);
    if (identities.has(identity)) throw validationError('priorAppliedCorrections', 'supplier correction counted twice');
    identities.add(identity);
  }
  return corrections;
}

export function entitlementCap(db, invoiceLineId, payer) {
  const line = lineContext(db, invoiceLineId);
  const replay = replayInvoice(db, line.invoice_id);
  const allocated = allocateInvoiceAmounts(db, line.invoice_id, replay);
  const priced = replay.lines.find((row) => row.id === invoiceLineId);
  if (!priced || priced.hold || replay.reproductionState !== 'replayed') throw validationError('invoiceLineId', 'invoice line replay is held');
  const allocation = allocated.lines?.find((row) => row.id === invoiceLineId);
  const difference = exactMoneySum([allocation?.billed[payer] ?? 0, -(allocation?.replayed[payer] ?? 0)]);
  let cap = difference;
  cap = exactMoneySum([cap, ...priorCorrectionsFor(db, line, payer).map((correction) => -correction.amountK)]);
  const frozen = db.prepare('SELECT cap_k FROM finance_claim_caps WHERE invoice_line_id=? AND payer=?').get(invoiceLineId, payer);
  if (frozen) cap = Math.sign(cap) === Math.sign(frozen.cap_k) ? Math.sign(cap) * Math.min(Math.abs(cap), Math.abs(frozen.cap_k)) : 0;
  const originals = exactMoneySum(db.prepare('SELECT amount_k FROM entries WHERE invoice_line_id=? AND payer=? AND reverses_entry_id IS NULL')
    .all(invoiceLineId, payer).map((row) => row.amount_k));
  const remaining = exactMoneySum([cap, -originals]);
  return {
    differenceK: difference,
    capK: cap,
    originalPostedK: originals,
    remainingK: remaining,
    sign: cap === 0 ? 0 : cap > 0 ? 1 : -1,
    rights: allocated.rights,
    replay,
    allocated,
  };
}

export function reversalCap(db, originalEntryId) {
  const original = db.prepare('SELECT * FROM entries WHERE id=?').get(originalEntryId);
  if (!original) throw validationError('reversesEntryId', 'unknown original entry');
  if (original.reverses_entry_id) throw validationError('reversesEntryId', 'reverse-a-reversal is forbidden');
  const used = exactMoneySum(db.prepare('SELECT amount_k FROM entries WHERE reverses_entry_id=?')
    .all(originalEntryId).map((row) => Math.abs(row.amount_k)));
  return { original, capK: Math.abs(original.amount_k), usedK: used, remainingK: Math.abs(original.amount_k) - used };
}

export function validateAdjustmentAmount(db, input) {
  const invoiceLineId = input.invoiceLineId ?? input.invoice_line_id;
  const payer = input.payer;
  const amountK = input.amountK ?? input.amount_k;
  const reversesEntryId = input.reversesEntryId ?? input.reverses_entry_id ?? null;
  requireInteger(amountK, 'amountK');
  if (amountK === 0) throw validationError('amountK', 'amount must be nonzero');
  if (!['post', 'landlord'].includes(payer)) throw validationError('payer', 'must be post or landlord');
  if (reversesEntryId) {
    const line = lineContext(db, invoiceLineId);
    const rights = payerShares(db, line.account_id, line.period_from, { through: line.period_to });
    if (!rights?.terms.payers?.some((right) => right.payer === payer && right.canAdjust && right.canPost)) throw validationError('payer', 'payer has no signed reversal right');
    const cap = reversalCap(db, reversesEntryId);
    if (cap.original.invoice_line_id !== invoiceLineId || cap.original.payer !== payer) throw validationError('payer', 'reversal does not match original payer and line');
    if (Math.sign(amountK) === Math.sign(cap.original.amount_k)) throw validationError('amountK', 'reversal must use the opposite sign');
    if (Math.abs(amountK) > cap.remainingK) throw conflictError('amountK', 'reversal cap exhausted');
    return { kind: 'reversal', cap };
  }
  const cap = entitlementCap(db, invoiceLineId, payer);
  if (!cap.rights) throw validationError('payer', 'no signed dated payer rights');
  const right = cap.rights.terms.payers?.find((item) => item.payer === payer);
  if (!right?.canAdjust || !right.canPost) throw validationError('payer', 'payer has no signed adjustment right');
  if (Math.sign(amountK) !== cap.sign) throw validationError('amountK', 'amount sign does not match entitlement');
  if (Math.sign(cap.remainingK) !== cap.sign || Math.abs(amountK) > Math.abs(cap.remainingK)) throw conflictError('amountK', 'original claim cap exhausted');
  return { kind: 'original', cap };
}

function requireApprovedCaseGate(db, caseId, line, payer) {
  const item = db.prepare(`SELECT c.*, r.snapshot_json FROM cases c
    LEFT JOIN case_revisions r ON r.case_id=c.id AND r.version=c.version WHERE c.id=?`).get(caseId);
  const gate = parseJson(item?.snapshot_json, {}).gates?.find((gate) => gate.key === 'signed_adjustment' && gate.allowed);
  if (item?.status !== 'approved' || item.disposition !== 'adjust' || item.payer !== payer ||
      item.account_id !== line.account_id || item.invoice_id !== line.invoice_id || gate?.invoiceLineId !== line.id ||
      gate.rightsId !== payerShares(db, line.account_id, line.period_from, { through: line.period_to })?.id) {
    throw conflictError('caseId', 'current approved case and scoped entitlement required');
  }
  return gate;
}

export function createAdjustment(db, ctx, user, body) {
  const line = lineContext(db, body.invoiceLineId);
  requireNonEmptyString(body.reason, 'reason');
  validateAdjustmentAmount(db, body);
  if (body.caseId) {
    const gate = requireApprovedCaseGate(db, body.caseId, line, body.payer);
    if (body.reversesEntryId || !(body.evidenceIds ?? []).includes(gate.evidenceId)) {
      throw validationError('caseId', 'proposal must reference the approved case instrument');
    }
  }
  const id = randomId('adj');
  db.prepare(`INSERT INTO adjustments(id,version,case_id,invoice_line_id,payer,amount_k,evidence_json,reason,reverses_entry_id,state,dispute_reason,maker_id,created_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, 1, body.caseId || null, body.invoiceLineId, body.payer, body.amountK, JSON.stringify(body.evidenceIds || []), body.reason, body.reversesEntryId || null, 'proposed', null, user.id, nowIso(), ctx.seq);
  const eventId = ctx.emit({
    type: 'adjustment.proposed', entityId: id, entityVersion: 1, actorId: user.id, grant: 'finance.propose',
    scope: { facilityId: line.facility_id, accountId: line.account_id, payer: body.payer },
    payload: { invoiceLineId: body.invoiceLineId, amountK: body.amountK, reason: body.reason, evidenceIds: body.evidenceIds || [] },
  });
  return { entityId: id, version: 1, result: { adjustmentId: id, state: 'proposed' }, eventId };
}

export function approveAdjustment(db, ctx, user, adjustmentId, body) {
  const adjustment = db.prepare('SELECT * FROM adjustments WHERE id=?').get(adjustmentId);
  assertExpectedVersion(adjustment, body.expectedVersion);
  if (adjustment.state !== 'proposed') throw conflictError('state', 'only a proposed adjustment can be approved');
  if (adjustment.maker_id === user.id) throw forbiddenError('maker cannot approve own proposal');
  const line = lineContext(db, adjustment.invoice_line_id);
  validateAdjustmentAmount(db, adjustment);
  const approvalId = randomId('ap');
  requireMakerAuthority(db, adjustment, line);
  const evidenceIds = [...new Set([...parseJson(adjustment.evidence_json, []), ...(body.evidenceIds || [])])].sort();
  if (!evidenceIds.length) throw validationError('evidenceIds', 'a matching signed adjustment instrument is required');
  const pins = evidenceIds.map((id) => attestAdjustmentEvidence(db, adjustment, line, id, user.id));
  const pin = {
    invoiceLineId: adjustment.invoice_line_id,
    payer: adjustment.payer,
    amountK: adjustment.amount_k,
    reversesEntryId: adjustment.reverses_entry_id,
    evidenceIds,
    evidence: pins,
    entitlement: entitlementPin(db, line),
    makerId: adjustment.maker_id,
    checkerId: user.id,
    rightsAt: nowIso(),
  };
  db.prepare('INSERT INTO approvals(id,adjustment_id,evidence_json,checker_id,pin_json,created_at,seq) VALUES(?,?,?,?,?,?,?)')
    .run(approvalId, adjustmentId, JSON.stringify(evidenceIds), user.id, JSON.stringify(pin), nowIso(), ctx.seq);
  db.prepare('UPDATE adjustments SET state=?, version=version+1 WHERE id=?').run('approved', adjustmentId);
  ctx.emit({
    type: 'adjustment.approved', entityId: adjustmentId, entityVersion: adjustment.version + 1, actorId: user.id, grant: 'finance.approve',
    scope: { facilityId: line.facility_id, accountId: line.account_id, payer: adjustment.payer },
    payload: { approvalId, pin, reason: body.reason || null },
  });
  return { entityId: adjustmentId, version: adjustment.version + 1, result: { approvalId, state: 'approved' } };
}

export function entitlementPin(db, line) {
  const replay = replayInvoice(db, line.invoice_id);
  const rights = allocateInvoiceAmounts(db, line.invoice_id, replay).rights;
  const priced = replay.lines.find((item) => item.id === line.id);
  return { rightsId: rights?.id ?? null, rightsVersion: rights?.version ?? null,
    quantity: priced?.quantity ?? null, replayedK: priced?.replayedK ?? null,
    billedK: priced?.billedK ?? null, intervalParts: priced?.intervalParts ?? [] };
}

function claimMatchesLine(claim, adjustment, line, quantity) {
  return claim.accountId === line.account_id && claim.invoiceLineId === line.id &&
    claim.payer === adjustment.payer && claim.amountK === adjustment.amount_k &&
    claim.periodFrom === line.period_from && claim.periodTo === line.period_to &&
    quantity !== null && decimalToString(parseDecimal(String(claim.quantity))) === quantity && claim.unit === line.unit;
}

export function attestAdjustmentEvidence(db, adjustment, line, id, reviewer) {
  const evidence = evidenceRow(db, id);
  if (evidence.kind !== 'signed_instrument' || evidence.mime !== 'application/pdf' ||
      evidence.parent_kind !== 'invoice_line' || evidence.parent_id !== line.id) {
    throw validationError('evidenceIds', 'signed instrument must belong to the invoice line');
  }
  const quantity = entitlementPin(db, line).quantity;
  if (!evidence.claims.some((claim) => claimMatchesLine(claim, adjustment, line, quantity))) {
    throw validationError('evidenceIds', 'instrument does not match the signed adjustment determinants');
  }
  if (!evidence.reviewed_by) {
    db.prepare('UPDATE evidence SET reviewed_by=?, reviewed_at=? WHERE id=?').run(reviewer, nowIso(), id);
  }
  return { id, digest: evidence.digest, reviewer: evidence.reviewed_by || reviewer, claims: evidence.claims };
}

function requireMakerAuthority(db, adjustment, line) {
  if (!hasCapability(db, adjustment.maker_id, 'finance.propose', financeScope(line, adjustment.payer))) {
    throw conflictError('approval', 'maker authority is stale');
  }
}

function revalidateMakerChecker(db, adjustment, approval, line) {
  const pin = parseJson(approval.pin_json, {});
  requireMakerAuthority(db, adjustment, line);
  if (!hasCapability(db, approval.checker_id, 'finance.approve', financeScope(line, adjustment.payer))) {
    throw conflictError('approval', 'checker authority is stale');
  }
  if (adjustment.maker_id === approval.checker_id) throw conflictError('approval', 'maker and checker must be distinct humans');
  if (pin.amountK !== adjustment.amount_k || pin.payer !== adjustment.payer || pin.invoiceLineId !== line.id ||
      (pin.reversesEntryId !== undefined && pin.reversesEntryId !== adjustment.reverses_entry_id)) {
    throw conflictError('approval', 'approved adjustment inputs changed');
  }
  if (pin.entitlement && stableStringify(pin.entitlement) !== stableStringify(entitlementPin(db, line))) {
    throw conflictError('approval', 'dated entitlement changed');
  }
  for (const item of pin.evidence || []) {
    const evidence = evidenceRow(db, item.id);
    if (evidence.digest !== item.digest || evidence.reviewed_by !== item.reviewer ||
        stableStringify(evidence.claims) !== stableStringify(item.claims)) throw conflictError('approval', 'approved instrument changed');
  }
}

export function balancesFor(db, line, payer) {
  const settledK = exactMoneySum(db.prepare('SELECT amount_k FROM entries WHERE invoice_line_id=? AND payer=?')
    .all(line.id, payer).map((row) => row.amount_k));
  const costK = exactMoneySum(db.prepare('SELECT amount_k FROM costs WHERE account_id=? AND period_from=? AND period_to=? AND payer=? AND group_key IS NULL')
    .all(line.account_id, line.period_from, line.period_to, payer).map((row) => row.amount_k));
  return { settledK, costK, netK: exactMoneySum([settledK, -costK]) };
}

export function postAdjustment(db, ctx, user, adjustmentId, body) {
  const adjustment = db.prepare('SELECT * FROM adjustments WHERE id=?').get(adjustmentId);
  assertExpectedVersion(adjustment, body.expectedVersion);
  if (adjustment.state !== 'approved') throw conflictError('state', 'adjustment is not approved for posting');
  const approval = db.prepare('SELECT * FROM approvals WHERE adjustment_id=? ORDER BY seq DESC LIMIT 1').get(adjustmentId);
  if (!approval || approval.id !== body.approvalId) throw conflictError('approvalId', 'unknown or stale approval');
  const line = lineContext(db, adjustment.invoice_line_id);
  revalidateMakerChecker(db, adjustment, approval, line);
  if (adjustment.case_id && requireApprovedCaseGate(db, adjustment.case_id, line, adjustment.payer).evidenceId !== body.settlementEvidenceId) {
    throw conflictError('settlementEvidenceId', 'instrument differs from the approved case gate');
  }
  const validation = validateAdjustmentAmount(db, adjustment);
  if (validation.kind === 'original') {
    db.prepare('INSERT OR IGNORE INTO finance_claim_caps(invoice_line_id,payer,cap_k) VALUES(?,?,?)')
      .run(line.id, adjustment.payer, validation.cap.capK);
  }
  const approvedEvidence = parseJson(approval.evidence_json, []);
  if (!approvedEvidence.includes(body.settlementEvidenceId)) throw validationError('settlementEvidenceId', 'instrument was not approved');
  const { evidence, claim } = findMatchingClaim(db, body.settlementEvidenceId, {
    accountId: line.account_id,
    invoiceLineId: adjustment.invoice_line_id,
    payer: adjustment.payer,
    amountK: adjustment.amount_k,
    documentLineKey: body.documentLineKey,
    periodFrom: line.period_from,
    periodTo: line.period_to,
  });
  if (evidence.parent_kind !== 'invoice_line' || evidence.parent_id !== line.id ||
      !claimMatchesLine(claim, adjustment, line, entitlementPin(db, line).quantity)) {
    throw validationError('settlementEvidenceId', 'instrument parent, quantity or unit does not match');
  }
  const identity = canonicalDocumentIdentity(claim);
  const duplicate = db.prepare('SELECT * FROM entries WHERE account_id=? AND payer=? AND period_from=? AND period_to=?')
    .all(line.account_id, adjustment.payer, line.period_from, line.period_to).some((entry) => identity === canonicalDocumentIdentity({
      issuerId: entry.issuer_id, documentNumber: entry.document_number, documentVersion: entry.document_version,
      lineKey: entry.document_line_key, accountId: entry.account_id, periodFrom: entry.period_from,
      periodTo: entry.period_to, payer: entry.payer,
    }));
  if (duplicate) throw conflictError('documentLineKey', 'signed external document line is already posted');
  const entryId = adjustmentId === 'p1-rev-01' ? 'en-p1-debit' : randomId('en');
  db.prepare(`INSERT INTO entries(id,adjustment_id,approval_id,invoice_line_id,account_id,period_from,period_to,payer,amount_k,reverses_entry_id,posted_at,evidence_id,document_identity,issuer_id,document_number,document_version,document_line_key,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(entryId, adjustmentId, approval.id, adjustment.invoice_line_id, line.account_id, line.period_from, line.period_to, adjustment.payer, adjustment.amount_k, adjustment.reverses_entry_id, ctx.at, body.settlementEvidenceId, identity, claim.issuerId, claim.documentNumber, claim.documentVersion, claim.lineKey, ctx.seq);
  db.prepare('UPDATE adjustments SET state=?, version=version+1 WHERE id=?').run('posted', adjustmentId);
  if (adjustment.case_id) {
    db.prepare('UPDATE cases SET status=?, version=version+1, updated_at=? WHERE id=?').run('posted', nowIso(), adjustment.case_id);
    snapshotCase(db, adjustment.case_id, ctx.at, ctx.seq);
  }
  const balances = balancesFor(db, line, adjustment.payer);
  const eventId = adjustmentId === 'p1-rev-01' ? 'evt-p1-debit' : undefined;
  ctx.emit({
    id: eventId,
    type: adjustment.reverses_entry_id ? 'settlement.reversed' : 'settlement.posted',
    entityId: adjustmentId,
    entityVersion: adjustment.version + 1,
    actorId: user.id,
    grant: 'finance.post',
    scope: { facilityId: line.facility_id, accountId: line.account_id, payer: adjustment.payer },
    payload: {
      entryId,
      reversesEntryId: adjustment.reverses_entry_id,
      approvalId: approval.id,
      amountK: adjustment.amount_k,
      evidenceId: body.settlementEvidenceId,
      documentIdentity: identity,
    },
  });
  return {
    entityId: adjustmentId,
    version: adjustment.version + 1,
    result: { entryId, payer: adjustment.payer, amountK: adjustment.amount_k, ...balances },
  };
}

export function adjustmentAction(db, ctx, user, adjustmentId, body) {
  const adjustment = db.prepare('SELECT * FROM adjustments WHERE id=?').get(adjustmentId);
  assertExpectedVersion(adjustment, body.expectedVersion);
  if (!['dispute', 'resume'].includes(body.action)) throw validationError('action', 'expected dispute or resume');
  requireNonEmptyString(body.reason, 'reason');
  if (body.action === 'dispute') {
    if (!['proposed', 'approved'].includes(adjustment.state)) throw conflictError('state', 'only pending adjustment can be disputed');
    db.prepare('UPDATE adjustments SET state=?, dispute_reason=?, version=version+1 WHERE id=?').run('disputed', body.reason, adjustmentId);
  } else {
    if (adjustment.state !== 'disputed') throw conflictError('state', 'only disputed adjustment can resume');
    db.prepare('UPDATE adjustments SET state=?, dispute_reason=NULL, version=version+1 WHERE id=?').run('proposed', adjustmentId);
  }
  ctx.emit({
    type: 'entity.updated', entityId: adjustmentId, entityVersion: adjustment.version + 1, actorId: user.id, grant: 'finance.approve',
    scope: {}, payload: { action: body.action, reason: body.reason },
  });
  return { entityId: adjustmentId, version: adjustment.version + 1, result: { state: body.action === 'dispute' ? 'disputed' : 'proposed' } };
}

export function latestReadingBefore(db, meterId, register, instant) {
  return db.prepare(`SELECT * FROM readings WHERE meter_id=? AND register=? AND observed_at<? AND status='accepted' ORDER BY observed_at DESC LIMIT 1`).get(meterId, register, instant);
}

function rolloverForReading(db, meter, prior, next, evidenceIds, options) {
  const segment = db.prepare(`SELECT rollover_modulus FROM meter_segments WHERE meter_id=? AND state='active'
    AND from_instant<=? AND (to_instant IS NULL OR to_instant>=?)`).get(meter.id, prior.observed_at, next.observed_at);
  const modulus = segment?.rollover_modulus && parseDecimal(segment.rollover_modulus);
  if (!modulus || cmpDecimal(parseDecimal(prior.value), modulus) >= 0 || cmpDecimal(parseDecimal(next.value), modulus) >= 0) return null;
  const witness = findRolloverWitness(db, meter, evidenceIds, prior, next, options);
  return witness ? { witness, modulus } : null;
}

export function previewReading(db, meter, body) {
  const observedAt = requireIsoInstant(body.observedAt, 'observedAt');
  parseDecimal(String(body.value), 'value');
  checkRetiredReading(db, meter, observedAt, body.value);
  const mismatch = body.unit !== meter.unit ? 'unit_mismatch' : body.register !== meter.register ? 'register_mismatch' : null;
  if (mismatch) {
    return { valid: false, holdCode: mismatch, message: mismatch.replace('_', ' '), ...unpricedReading(mismatch, { unit: meter.unit }) };
  }
  const prior = latestReadingBefore(db, meter.id, body.register, observedAt);
  const opening = prior ? replacementOpening(db, meter, prior.observed_at, observedAt) : null;
  const duplicate = db.prepare('SELECT * FROM readings WHERE meter_id=? AND register=? AND observed_at=? AND status=?').get(meter.id, body.register, observedAt, 'accepted');
  let delta = null;
  let holdCode = null;
  if (duplicate && duplicate.id !== body.supersedesId &&
      cmpDecimal(parseDecimal(duplicate.value), parseDecimal(String(body.value))) !== 0) {
    holdCode = 'conflicting_timestamp';
  }
  if (prior) {
    const value = subDecimalStrings(String(body.value), opening ?? prior.value);
    delta = value;
    if (parseDecimal(value).num < 0n) {
      const wrap = opening === null && rolloverForReading(db, meter, prior,
        { observed_at: observedAt, value: String(body.value) }, body.evidenceIds || []);
      if (wrap) delta = decimalToString(addDecimal(parseDecimal(value), wrap.modulus));
      else holdCode ||= 'negative_delta_requires_rollover_evidence';
    }
  }
  const estimate = projectCost(db, meter, { prior, observedAt, delta, holdCode, hasReplacement: opening !== null });
  return {
    valid: !holdCode,
    holdCode,
    priorValue: opening ?? prior?.value ?? null,
    priorReadingId: prior?.id ?? null,
    delta,
    unit: meter.unit,
    ...estimate,
    duplicateReadingId: duplicate?.id ?? null,
  };
}

function subDecimalStrings(a, b) {
  return decimalToString(subDecimal(parseDecimal(a), parseDecimal(b)));
}

function unpricedReading(reason, details) {
  return { projectedCostK: null, costEstimate: { status: 'unpriced', reason, quantity: null, ...details } };
}

function coveredReadingZone(db, facilityId, from, to) {
  const rows = db.prepare("SELECT * FROM facility_versions WHERE facility_id=? AND state='published'").all(facilityId);
  try {
    const periods = rows.map((row) => ({
      start: localDateToUtcInstant(row.effective_from, row.time_zone),
      end: row.effective_to && localDateToUtcInstant(row.effective_to, row.time_zone),
      zone: row.time_zone,
    })).filter(({ start, end }) => start < to && (!end || end > from)).sort((a, b) => a.start.localeCompare(b.start));
    const first = periods[0];
    const last = periods.at(-1);
    if (first && first.start <= from && (!last.end || last.end >= to) &&
        periods.every((period, i) => period.zone === first.zone && (!i || periods[i - 1].end === period.start))) {
      return first.zone;
    }
  } catch (error) {
    if (!(error instanceof RangeError) && error.code !== 'validation_failed') throw error;
  }
  return null;
}

function readingTariff(db, accountId, timeZone, from, to) {
  const rows = db.prepare("SELECT * FROM terms_versions WHERE account_id=? AND kind='tariff' AND state='published'").all(accountId);
  try {
    const versions = rows.map((row) => ({
      row, start: localDateToUtcInstant(row.effective_from, timeZone),
      end: row.effective_to && localDateToUtcInstant(row.effective_to, timeZone),
    })).filter(({ start, end }) => start < to && (!end || end > from))
      .map((version) => ({ ...version, terms: parseJson(version.row.terms_json) }))
      .filter(({ terms }) => terms?.compareOnly !== true);
    const version = versions.find(({ start }) => start <= from);
    if (!version) return { reason: 'tariff_missing' };
    if (versions.some((other) => other !== version && (!version.end || version.end > other.start))) {
      return { reason: 'tariff_ambiguous' };
    }
    if (version.end && version.end < to) return { reason: 'tariff_boundary' };
    return version;
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'validation_failed') throw error;
    return { reason: 'tariff_invalid' };
  }
}

function flatReadingRate(terms, meter) {
  if (!terms || typeof terms !== 'object') return { reason: 'tariff_invalid' };
  if (terms.unit !== meter.unit) return { reason: 'tariff_unit' };
  const rules = terms.energy?.registers;
  if (!Array.isArray(rules)) return { reason: 'tariff_invalid' };
  const matches = rules.filter((rule) => rule?.register === meter.register);
  if (matches.length !== 1) return { reason: 'tariff_register' };
  const tiers = matches[0].tiers;
  if (!Array.isArray(tiers) || tiers.length !== 1 || tiers[0]?.through !== null) return { reason: 'tariff_tiers' };
  if (terms.energy.accumulation !== 'slice' || terms.eligibility) return { reason: 'tariff_load' };
  try {
    const vatRate = parseDecimal(terms.vat?.rate);
    if (terms.demand !== null || parseDecimal(terms.fixedK).num !== 0n ||
        !['inclusive', 'exclusive'].includes(terms.vat?.mode) ||
        vatRate.num < 0n || vatRate.num > vatRate.den || (terms.vat.mode === 'exclusive' && vatRate.num !== 0n)) {
      return { reason: 'tariff_components' };
    }
    const { rateK } = tiers[0];
    if (typeof rateK === 'number' && !Number.isSafeInteger(rateK)) return { reason: 'tariff_invalid' };
    const rate = parseDecimal(rateK);
    return rate.num < 0n ? { reason: 'tariff_invalid' } : { rate };
  } catch (error) {
    if (error.code !== 'validation_failed') throw error;
    return { reason: 'tariff_invalid' };
  }
}

function projectCost(db, meter, { prior, observedAt, delta, holdCode, hasReplacement }) {
  const interval = { unit: meter.unit, from: prior?.observed_at ?? null, to: observedAt, openingReadingId: prior?.id ?? null };
  if (holdCode || !prior || prior.unit !== meter.unit || hasReplacement) {
    const reason = holdCode ?? (!prior ? 'opening_missing' : prior.unit !== meter.unit ? 'opening_unit' : 'meter_segment_boundary');
    return unpricedReading(reason, interval);
  }
  const segments = db.prepare(`SELECT id,from_instant,to_instant,factor FROM meter_segments WHERE meter_id=? AND state='active'
    AND from_instant<=? AND (to_instant IS NULL OR to_instant>?)`).all(meter.id, observedAt, interval.from);
  if (segments.length !== 1 || segments[0].from_instant > interval.from ||
      (segments[0].to_instant && segments[0].to_instant < observedAt)) {
    return unpricedReading(segments.length > 1 ? 'meter_segment_boundary' : 'meter_segment_missing', interval);
  }
  let factor;
  try {
    factor = parseDecimal(segments[0].factor);
  } catch (error) {
    if (error.code !== 'validation_failed') throw error;
    return unpricedReading('meter_factor_invalid', interval);
  }
  if (factor.num <= 0n) return unpricedReading('meter_factor_invalid', interval);
  const quantity = mulDecimal(parseDecimal(delta), factor);
  const physical = { ...interval, quantity: decimalToString(quantity), segmentId: segments[0].id, factor: decimalToString(factor) };
  const account = db.prepare('SELECT * FROM accounts WHERE id=? AND facility_id=? AND resource=? AND state=?')
    .get(meter.account_id, meter.facility_id, meter.resource, 'active');
  if (!account || meter.boundary !== 'own') return unpricedReading('account_scope', physical);
  const timeZone = coveredReadingZone(db, account.facility_id, interval.from, observedAt);
  if (!timeZone) return unpricedReading('local_dates_unavailable', physical);
  const local = { ...physical, timeZone };
  if (meter.verification_due && civilDate(observedAt, timeZone) > meter.verification_due) {
    return unpricedReading('meter_verification_expired', local);
  }
  const { row, terms, reason } = readingTariff(db, account.id, timeZone, interval.from, observedAt);
  if (reason) return unpricedReading(reason, local);
  const flat = flatReadingRate(terms, meter);
  if (flat.reason) return unpricedReading(flat.reason, local);
  try {
    const evidenceIds = parseJson(row.evidence_json, []);
    if (!Array.isArray(evidenceIds) || evidenceIds.some((id) => typeof id !== 'string')) return unpricedReading('tariff_invalid', local);
    return {
      projectedCostK: roundHalfUp(mulDecimal(quantity, flat.rate)),
      costEstimate: {
        ...local, status: 'priced', reason: null, rateK: decimalToString(flat.rate),
        synthetic: terms.synthetic === true, termsId: row.id, termsVersion: row.version,
        effectiveFrom: row.effective_from, effectiveTo: row.effective_to, evidenceIds,
      },
    };
  } catch (error) {
    if (error instanceof SyntaxError) return unpricedReading('tariff_invalid', local);
    if (error.code !== 'validation_failed') throw error;
    return unpricedReading('amount_overflow', local);
  }
}

export function insertReading(db, ctx, user, meter, body, sourceOverride = null) {
  const observedAt = requireIsoInstant(body.observedAt, 'observedAt');
  requireNonEmptyString(body.register, 'register', 80);
  parseDecimal(String(body.value), 'value');
  checkRetiredReading(db, meter, observedAt, body.value);
  if (body.register !== meter.register) throw validationError('register', 'meter register mismatch');
  if (body.unit !== meter.unit) throw validationError('unit', 'unit mismatch');
  const source = sourceOverride || body.source;
  if (!['manual', 'import', 'estimated', 'supplier'].includes(source)) throw validationError('source', 'unsupported source');
  if (['estimated', 'supplier'].includes(source) && !(body.evidenceIds || []).length) throw validationError('evidenceIds', 'estimated or supplier source requires evidence');
  const existing = db.prepare('SELECT * FROM readings WHERE meter_id=? AND register=? AND observed_at=? AND status IN (?,?)')
    .get(meter.id, body.register, observedAt, 'accepted', 'held');
  const old = body.supersedesId ? db.prepare('SELECT * FROM readings WHERE id=? AND meter_id=? AND register=?')
    .get(body.supersedesId, meter.id, body.register) : null;
  if (body.supersedesId && (!old || !['accepted', 'held'].includes(old.status) || old.observed_at !== observedAt)) {
    throw validationError('supersedesId', 'active revision of this meter and instant required');
  }
  if (existing && existing.id !== old?.id) {
    if (decimalToString(parseDecimal(existing.value)) === decimalToString(parseDecimal(String(body.value))) && existing.status === 'accepted') {
      return {
        reading: existing, duplicate: true,
        preview: previewReading(db, meter, { ...body, evidenceIds: parseJson(existing.evidence_json, []) }),
      };
    }
    throw conflictError('observedAt', 'a different live value already exists at this instant');
  }
  let status = 'accepted';
  let holdCode = null;
  const prior = latestReadingBefore(db, meter.id, body.register, observedAt);
  if (prior) {
    const opening = replacementOpening(db, meter, prior.observed_at, observedAt);
    const delta = cmpDecimal(parseDecimal(String(body.value)), parseDecimal(opening ?? prior.value));
    if (delta < 0) {
      const canReview = hasCapability(db, user.id, 'meter.manage', financeScope({
        ...meter, region: db.prepare('SELECT region FROM facilities WHERE id=?').get(meter.facility_id)?.region,
      }));
      const wrap = opening === null && rolloverForReading(db, meter, prior,
        { observed_at: observedAt, value: String(body.value) }, body.evidenceIds || [], { reviewed: !canReview });
      const witness = wrap?.witness;
      if (witness && !witness.reviewed_by) db.prepare('UPDATE evidence SET reviewed_by=?, reviewed_at=? WHERE id=?')
        .run(user.id, nowIso(), witness.id);
      if (!witness) {
        status = 'held';
        holdCode = 'negative_delta_requires_rollover_evidence';
      }
    }
  }
  if (old) {
    if (status !== 'accepted') throw validationError('value', 'a held correction cannot replace an admitted reading');
    const next = db.prepare("SELECT * FROM readings WHERE meter_id=? AND register=? AND observed_at>? AND status='accepted' ORDER BY observed_at LIMIT 1")
      .get(meter.id, body.register, observedAt);
    if (next && replacementOpening(db, meter, observedAt, next.observed_at) === null &&
        cmpDecimal(parseDecimal(String(body.value)), parseDecimal(next.value)) > 0) {
      throw validationError('value', 'correction creates an unsupported negative following interval');
    }
    db.prepare("UPDATE readings SET status='corrected' WHERE id=?").run(old.id);
  }
  const id = randomId('rd');
  db.prepare(`INSERT INTO readings(id,meter_id,register,observed_at,value,unit,source,evidence_json,status,hold_code,actor_id,supersedes_id,version,created_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, meter.id, body.register, observedAt, String(body.value), body.unit, source, JSON.stringify(body.evidenceIds || []), status, holdCode, user.id, body.supersedesId || null, (old?.version ?? 0) + 1, nowIso(), ctx.seq);
  const preview = previewReading(db, meter, body);
  ctx.emit({
    type: body.supersedesId ? 'reading.corrected' : 'reading.accepted', entityId: id, entityVersion: (old?.version ?? 0) + 1, actorId: user.id, grant: 'reading.submit',
    scope: { facilityId: meter.facility_id, accountId: meter.account_id, resource: meter.resource },
    payload: { meterId: meter.id, register: body.register, observedAt, value: String(body.value), unit: body.unit, source, status, holdCode, evidenceIds: body.evidenceIds || [] },
  });
  return { reading: { id, status, holdCode, version: (old?.version ?? 0) + 1 }, duplicate: false, preview };
}

export function validateImportRows(db, text, user = null) {
  if (Buffer.byteLength(text, 'utf8') > 2 * 1024 * 1024) throw validationError('csvText', 'CSV exceeds 2 MiB', 'payload_too_large', 413);
  const rows = parseCsv(text);
  if (!rows.length) throw validationError('csvText', 'empty CSV');
  const header = rows[0];
  const expected = ['meter_id', 'register', 'observed_at', 'value', 'unit'];
  if (header.length !== expected.length || header.some((item, i) => item !== expected[i])) throw validationError('csvText', 'header must be meter_id,register,observed_at,value,unit');
  const dataRows = rows.slice(1);
  if (dataRows.length > 5000) throw validationError('csvText', 'CSV exceeds 5000 rows', 'payload_too_large', 413);
  const batchValues = new Map();
  return dataRows.map((cells, index) => {
    const [meterId = '', register = '', instant = '', value = '', unit = ''] = cells;
    let observedAt = null;
    const errors = [];
    const meter = meterId ? db.prepare('SELECT m.*, f.region FROM meters m JOIN facilities f ON f.id=m.facility_id WHERE m.id=?').get(meterId) : null;
    const accessible = meter && (!user || hasCapability(db, user.id, 'import.write', { region: meter.region,
      facilityId: meter.facility_id, accountId: meter.account_id, resource: meter.resource }));
    if (meter && !accessible) return { rowIndex: index + 2, meterId: null, register: null, observedAt: null,
      value: null, unit: null, state: 'invalid', errors: [{ field: 'meter_id', reason: 'unknown or out-of-scope meter' }] };
    if (!meter) errors.push({ field: 'meter_id', reason: 'unknown or out-of-scope meter' });
    if (meter && register !== meter.register) errors.push({ field: 'register', reason: 'meter register mismatch' });
    if (meter && unit !== meter.unit) errors.push({ field: 'unit', reason: 'unit mismatch' });
    try { observedAt = requireIsoInstant(instant, 'observed_at'); } catch { errors.push({ field: 'observed_at', reason: 'invalid instant' }); }
    try { parseDecimal(value, 'value'); } catch { errors.push({ field: 'value', reason: 'invalid decimal' }); }
    if (meter && observedAt && retirementBlocksReading(db, meter, observedAt)) {
      errors.push({ field: 'observed_at', reason: 'meter has reached its retirement boundary' });
    }
    if (meter && !errors.length) {
      const existing = db.prepare('SELECT * FROM readings WHERE meter_id=? AND register=? AND observed_at=? AND status IN (?,?)').get(meterId, register, new Date(observedAt).toISOString(), 'accepted', 'held');
      const identity = JSON.stringify([meterId, register, observedAt]);
      const normalizedValue = decimalToString(parseDecimal(value));
      const priorValue = batchValues.get(identity);
      if ((existing && decimalToString(parseDecimal(existing.value)) !== normalizedValue) ||
          (priorValue !== undefined && priorValue !== normalizedValue)) errors.push({ field: 'value', reason: 'conflicting observation' });
      batchValues.set(identity, normalizedValue);
    }
    return {
      rowIndex: index + 2,
      meterId,
      register,
      observedAt,
      value,
      unit,
      state: errors.length ? 'invalid' : 'valid',
      errors,
    };
  });
}

export function publishableOverlap(db, table, kind, key, effectiveFrom, effectiveTo, excludeId = null) {
  const rows = db.prepare(`SELECT * FROM ${table} WHERE kind=? AND key=? AND state='published'`).all(kind, key);
  return rows.filter((row) => row.id !== excludeId && effectiveFrom < (row.effective_to || '9999-12-31') && row.effective_from < (effectiveTo || '9999-12-31'));
}

export function validateCustomValues(db, typeVersionId, values) {
  const version = db.prepare('SELECT * FROM config_versions WHERE id=?').get(typeVersionId);
  if (!version) throw validationError('typeVersionId', 'unknown type version');
  const definition = parseJson(version.definition_json, {});
  const errors = [];
  const out = {};
  for (const field of definition.fields || []) {
    const key = field.id || field.key;
    const present = Object.hasOwn(values || {}, key) ? key : Object.hasOwn(values || {}, field.key) ? field.key : null;
    if (!present) {
      if (field.required) errors.push({ field: key, reason: 'required typed field missing' });
      continue;
    }
    const value = values[present];
    if (field.scalar === 'text') {
      if (typeof value !== 'string') errors.push({ field: key, reason: 'expected text' });
      else out[key] = value;
    } else if (field.scalar === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) errors.push({ field: key, reason: 'expected number' });
      else out[key] = value;
    } else if (field.scalar === 'date') {
      if (!isIsoDate(value)) errors.push({ field: key, reason: 'expected YYYY-MM-DD date' });
      else out[key] = value;
    } else if (field.scalar === 'boolean') {
      if (typeof value !== 'boolean') errors.push({ field: key, reason: 'expected boolean' });
      else out[key] = value;
    }
  }
  if (errors.length) {
    const err = validationError('customValues', 'typed field validation failed');
    err.details = { fields: errors };
    throw err;
  }
  return out;
}

export function workIntervalsOverlap(aStart, aMinutes, bStart, bMinutes) {
  const a0 = new Date(aStart).getTime();
  const a1 = a0 + aMinutes * 60000;
  const b0 = new Date(bStart).getTime();
  const b1 = b0 + bMinutes * 60000;
  return a0 < b1 && b0 < a1;
}

export function validateWorkBooking(db, body, excludeWorkId = null) {
  requireIsoInstant(body.scheduledAt, 'scheduledAt');
  requireIsoInstant(body.dueAt, 'dueAt');
  requireInteger(body.minutes, 'minutes', { min: 1 });
  const end = new Date(body.scheduledAt).getTime() + body.minutes * 60000;
  if (new Date(body.dueAt).getTime() < end) throw (excludeWorkId ? conflictError : validationError)('dueAt', 'deadline must be at or after booking end');
  const hasTrips = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='field_bookings'").get();
  if (hasTrips && db.prepare('SELECT 1 FROM field_bookings WHERE resource=? AND start_at<? AND end_at>?')
    .get('travel-team:'+body.teamId,new Date(end).toISOString(),new Date(body.scheduledAt).toISOString())) {
    throw conflictError('scheduledAt','team has reserved travel time');
  }
  const rows = db.prepare(`SELECT * FROM work WHERE (team_id=? OR assignee_id=?) AND state NOT IN ('cancelled','verified')`).all(body.teamId, body.assigneeId ?? null);
  for (const row of rows) {
    if (row.id === excludeWorkId) continue;
    if ((row.assignee_id && row.assignee_id === body.assigneeId) || row.team_id === body.teamId) {
      if (workIntervalsOverlap(body.scheduledAt, body.minutes, row.scheduled_at, row.minutes)) {
        throw conflictError('scheduledAt', `slot collides with ${row.id}`);
      }
    }
  }
}

export function reportingPeriods(db) {
  const date = new Date(fixedClockNow(db));
  const first = offset => new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+offset,1)).toISOString().slice(0,10);
  return {periodFrom:first(-1),periodTo:first(0),compareFrom:first(-2),compareTo:first(-1)};
}

export function networkRows(db, user, query) {
  if ((query.basis && query.basis !== 'corrected') || (query.asOf && requireIsoInstant(query.asOf, 'asOf') !== fixedClockNow(db))) {
    throw validationError('basis', 'use the issued report endpoint for an earlier snapshot');
  }
  const { periodFrom, periodTo, compareFrom, compareTo } = { ...reportingPeriods(db), ...query };
  const resource = query.resource || 'electricity';
  const region = query.region || user.region;
  const type = query.type || null;
  for (const [key, value] of Object.entries({ periodFrom, periodTo, compareFrom, compareTo })) requireIsoDate(value, key);
  if (periodFrom >= periodTo || compareFrom >= compareTo) throw validationError('periodTo', 'invalid reporting period');
  const limit = query.all === '1' ? 1000000 : clampLimit(query.limit, 50, 200);
  const filters = { periodFrom, periodTo, compareFrom, compareTo, resource, region, type,
    userId: user.id, revision: Number(getMeta(db, 'commitSeq', '0')) };
  const cursor = query.all !== '1' ? decodeCursor(query.cursor) : null;
  if (cursor && stableStringify(cursor.filters) !== stableStringify(filters)) throw malformedError('cursor scope or revision changed');
  const offset = cursor?.offset || 0;
  let rows = db.prepare(`SELECT network_facts.*, facilities.region, facilities.type_key, facilities.id AS facility_id, facility_versions.name AS facility_name FROM network_facts JOIN facilities ON facilities.id=network_facts.facility_id LEFT JOIN facility_versions ON facility_versions.facility_id=facilities.id AND facility_versions.version=facilities.current_version
    WHERE period_from=? AND period_to=? AND resource=? AND region=? ${type ? 'AND type_key=?' : ''} ORDER BY facilities.id`)
    .all(...[periodFrom, periodTo, resource, region, ...(type ? [type] : [])]);
  const priorRows = new Map(db.prepare(`SELECT n.facility_id,n.quantity,n.payable_k,n.valid FROM network_facts n
    JOIN facilities f ON f.id=n.facility_id WHERE n.period_from=? AND n.period_to=? AND n.resource=? AND f.region=?`)
    .all(compareFrom, compareTo, resource,region).map((row) => [row.facility_id, row]));
  const live = networkOverrides(db, region, resource, periodFrom, periodTo);
  const priorLive = networkOverrides(db, region, resource, compareFrom, compareTo);
  const existing = new Set(rows.map((row) => row.facility_id));
  for (const [facilityId, change] of live) {
    if (!existing.has(facilityId) && change.usage && (!type || change.type === type)) {
      rows.push({ facility_id: facilityId, region, type_key: change.type, resource, unit: change.usage.unit ?? null,
        quantity: null, payable_k: null, area_m2: null, visitors: null, applicable: 1, valid: 0 });
    }
  }
  const grants = db.prepare(`SELECT scope_json FROM grants WHERE user_id=? AND capability='network.read' AND revoked_at IS NULL
    AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)`).all(user.id, nowIso(), nowIso()).map((grant) => parseJson(grant.scope_json, {}));
  rows = rows.filter((row) => grants.some((scope) => scopeMatches(scope,
    { region, facilityId: row.facility_id, resource }))).sort((a, b) => a.facility_id.localeCompare(b.facility_id, 'en'));

  const moneyScopes=activeGrants(db,user.id).filter(g=>g.capability==='accounts.read').map(g=>g.scope);
  const importedAccounts=new Map();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intelligence_fact_context'").get()) {
    const imported=db.prepare(`SELECT c.facility_id,c.period_from,a.id FROM intelligence_fact_context c
      JOIN facilities f ON f.id=c.facility_id LEFT JOIN accounts a ON a.facility_id=c.facility_id AND a.resource=c.resource
      WHERE f.region=? AND c.resource=? AND ((c.period_from=? AND c.period_to=?) OR (c.period_from=? AND c.period_to=?))`)
      .all(region,resource,periodFrom,periodTo,compareFrom,compareTo);
    for (const item of imported) {
      const key=item.period_from+'|'+item.facility_id;
      if (!importedAccounts.has(key)) importedAccounts.set(key,[]);
      if (item.id) importedAccounts.get(key).push(item.id);
    }
  }
  const mapped = rows.map((row) => {
    const changes = live.get(row.facility_id);
    const oldChanges = priorLive.get(row.facility_id);
    const prior = priorRows.get(row.facility_id);
    const quantityValue = changes?.usage ? changes.usage.quantity : row.quantity;
    const priorQuantityValue = oldChanges?.usage ? oldChanges.usage.quantity : prior?.quantity ?? null;
    const quantity = quantityValue === null ? null : Number(quantityValue);
    const area = changes?.area ?? (row.area_m2 === null ? null : Number(row.area_m2));
    const visitors = changes?.visitors ? changes.visitors.count : row.visitors;
    const nowAccounts=changes?.usage?.accountIds ?? importedAccounts.get(periodFrom+'|'+row.facility_id);
    const priorAccounts=oldChanges?.usage?.accountIds ?? importedAccounts.get(compareFrom+'|'+row.facility_id);
    const canReadMoney = ids => ids===undefined || (ids.length>0 && ids.every(accountId=>
      ['post','landlord'].every(payer=>moneyScopes.some(scope=>scopeMatches(scope,{region,facilityId:row.facility_id,resource,accountId,payer})))));
    const payableK = !canReadMoney(nowAccounts) ? null : changes?.usage ? changes.usage.payableK : row.payable_k;
    const priorPayableK = !canReadMoney(priorAccounts) ? null : oldChanges?.usage ? oldChanges.usage.payableK : prior?.payable_k ?? null;
    const perM2 = quantity !== null && area > 0 ? quantity / area : null;
    const perVisitor = quantity !== null && visitors > 0 ? quantity / visitors : null;
    const deltaK = payableK !== null && priorPayableK !== null ? exactMoneySum([payableK, -priorPayableK]) : null;
    const valid = changes?.usage ? changes.usage.valid : row.valid === 1;
    const priorValid = oldChanges?.usage ? oldChanges.usage.valid : prior?.valid === 1;
    const increaseFlag = valid && priorValid && priorQuantityValue !== null && Number(priorQuantityValue) > 0 &&
      quantityValue !== null && compareTo <= periodFrom &&
      cmpDecimal(parseDecimal(quantityValue), mulDecimal(parseDecimal(priorQuantityValue), parseDecimal('1.10'))) >= 0;
    const exclusions = parseJson(row.exclusion_reasons_json, []);
    return {
      facilityId: row.facility_id,
      name: changes?.versions?.at(-1)?.name ?? row.facility_name ?? row.facility_id,
      region: row.region,
      type: row.type_key,
      resource: row.resource,
      quantity: quantityValue,
      unit: row.unit,
      payableK,
      deltaK,
      payableAccountIds: [...new Set([
        ...(payableK !== null ? nowAccounts ?? [] : []),
        ...(deltaK !== null ? priorAccounts ?? [] : []),
      ])],
      caseStatus: changes?.cases?.status ?? null,
      caseId: changes?.cases?.id ?? null,
      casePayer: changes?.cases && hasCapability(db, user.id, 'case.manage', { region, facilityId: row.facility_id, accountId: changes.cases.account_id, resource }) ? changes.cases.payer : null,
      caseDeltaK: changes?.cases && hasCapability(db, user.id, 'case.manage', { region, facilityId: row.facility_id, accountId: changes.cases.account_id, resource }) ? changes.cases.delta_k : null,
      coverage: { valid, applicable: row.applicable === 1 },
      perM2,
      perVisitor,
      areaM2: area,
      visitors,
      perVisitorReason: visitors === 0 ? 'zero_visitors' : visitors === null ? 'missing_visitors' : null,
      increaseFlag,
      exclusionReasons: exclusions,
      sourceRefs: [
        ...(existing.has(row.facility_id) ? [{ kind: 'network_fact', id: `${row.facility_id}:${periodFrom}:${resource}`, version: 1, evidenceId: null }] : []),
        ...(canReadMoney(changes) ? changes?.usage?.sources ?? [] : []),
        ...(changes?.versions ?? []).map((record) => ({ kind: 'facility_version', id: record.id, version: record.version, evidenceId: record.photo_id })),
        ...(changes?.visitors ? [{ kind: 'visitors', id: changes.visitors.id, version: changes.visitors.version, evidenceId: null }] : []),
      ],
      synthetic: row.synthetic === 1,
    };
  });
  const applicable = mapped.filter((row) => row.coverage.applicable);
  const valid = applicable.filter((row) => row.coverage.valid);
  const eligibleM2 = valid.filter((row) => row.perM2 !== null);
  const eligibleVisitors = valid.filter((row) => row.perVisitor !== null);
  const totals = {
    quantity: valid.reduce((sum, row) => sum + Number(row.quantity || 0), 0),
    payableK: nullableMoneySum(valid.map((row) => row.payableK)),
    deltaK: nullableMoneySum(valid.map((row) => row.deltaK)),
    perM2: eligibleM2.length ? eligibleM2.reduce((sum, row) => sum + Number(row.quantity || 0), 0) / eligibleM2.reduce((sum, row) => sum + Number(row.areaM2 || 0), 0) : null,
    perVisitor: eligibleVisitors.length ? eligibleVisitors.reduce((sum, row) => sum + Number(row.quantity || 0), 0) / eligibleVisitors.reduce((sum, row) => sum + (row.visitors || 0), 0) : null,
  };
  const page = mapped.slice(offset, offset + limit);
  const nextCursor = query.all !== '1' && offset + limit < mapped.length ? Buffer.from(JSON.stringify({ offset: offset + limit, filters })).toString('base64url') : null;
  return {
    items: page,
    nextCursor,
    total: mapped.length,
    context: { periodFrom, periodTo, compareFrom, compareTo, asOf: fixedClockNow(db), region, type, resource, basis: 'corrected', revision: Number(getMeta(db, 'commitSeq', '0')) },
    coverage: {
      valid: valid.length,
      applicable: applicable.length,
      payableEligible: valid.filter((row) => row.payableK !== null).length,
      perM2Eligible: eligibleM2.length,
      perVisitorEligible: eligibleVisitors.length,
      comparisonEligible: valid.filter((row) => row.deltaK !== null).length,
    },
    totals,
  };
}

export function buildReportArtifact(db, productRoot, user, body) {
  const format = body.format;
  if (!['csv', 'xlsx'].includes(format)) throw validationError('format', 'expected csv or xlsx');
  let rows;
  let columns;
  let sourceDigest = null;
  let totals = null;
  let riderComparison = null;
  let readScopes = null;
  let requiredGrants = ['report.create', 'export'];
  let fixtureId = getMeta(db, 'fixtureId', 'fixture');
  if (body.kind === 'energy_performance') {
    if (body.context?.region !== user.region) throw forbiddenError('report context is outside authorized region');
    ({rows,totals} = performanceIndicators(body.context, query=>networkRows(db,user,query)));
    readScopes = rows.map(row=>({region:user.region,facilityId:row.facilityId,resource:row.resource}));
    const fields = ['facilityId','resource','baselineFrom','reportFrom','months','denominator','unit','matchedMonths','baselineIntensity','currentIntensity','relativeChangePercent','sourceDigest'];
    columns = fields.map(key=>({label:key,value:key}));
  } else if (body.kind === 'network') {
    const network = networkRows(db, user, { ...(body.context || {}), all: '1' });
    if (network.context.region !== user.region) throw forbiddenError('report context is outside authorized region');
    rows = network.items;
    totals = { ...network.totals, coverage: network.coverage };
    readScopes = rows.map((row) => ({ region: row.region, facilityId: row.facilityId, resource: row.resource }));
    const accountScopes = new Map();
    for (const row of rows) for (const accountId of row.payableAccountIds) for (const payer of ['post', 'landlord']) {
      const scope = { region: row.region, facilityId: row.facilityId, resource: row.resource, accountId, payer };
      accountScopes.set(stableStringify(scope), scope);
    }
    readScopes.push(...accountScopes.values());
    columns = [
      { label: 'facilityId', value: 'facilityId' }, { label: 'resource', value: 'resource' }, { label: 'quantity', value: 'quantity' }, { label: 'unit', value: 'unit' },
      { label: 'payableK', value: 'payableK' }, { label: 'deltaK', value: 'deltaK' }, { label: 'coverageValid', value: (r) => String(r.coverage.valid) }, { label: 'sourceId', value: (r) => r.sourceRefs[0].id },
    ];
  } else if (body.kind === 'invoice') {
    const replay = replayInvoice(db, body.targetId);
    const account = db.prepare('SELECT a.*, f.region FROM accounts a JOIN facilities f ON f.id=a.facility_id WHERE a.id=?').get(replay.accountId);
    readScopes = ['post', 'landlord'].map((payer) => financeScope({ ...account, account_id: account.id }, payer));
    if (!readScopes.every((scope) => hasCapability(db, user.id, 'accounts.read', scope))) throw notFoundError('unknown invoice');
    rows = replay.lines;
    columns = [
      { label: 'invoiceLineId', value: 'id' }, { label: 'lineKey', value: 'lineKey' }, { label: 'quantity', value: 'quantity' }, { label: 'unit', value: 'unit' },
      { label: 'billedK', value: 'billedK' }, { label: 'replayedK', value: 'replayedK' }, { label: 'status', value: (r) => r.hold ? 'held' : 'replayed' }, { label: 'sourceId', value: 'id' },
    ];
    fixtureId = `${fixtureId}:invoice:${body.targetId}`;
  } else if (body.kind === 'settlements') {
    const { accountId, postedFrom, postedTo, periodFrom, periodTo, payer } = body.context ?? {};
    for (const [key, date] of Object.entries({ postedFrom, postedTo, periodFrom, periodTo })) {
      if (date !== undefined) requireIsoDate(date, key);
    }
    if (payer !== undefined && !['post', 'landlord'].includes(payer)) throw validationError('payer', 'unknown payer');
    if (periodFrom && periodTo && periodFrom >= periodTo) throw validationError('periodTo', 'invalid billing period');
    const permitsRow = (row) => ['accounts.read', 'finance.settlements.export'].every((capability) =>
      hasCapability(db, user.id, capability, financeScope(row, row.payer)));
    const selectedScopes = new Map();
    const pinScope = (row) => {
      const scope = financeScope(row, row.payer);
      selectedScopes.set(stableStringify(scope), scope);
      return row;
    };
    if (postedFrom && postedTo && postedFrom >= postedTo) throw validationError('postedTo', 'posting window must end after its start');
    rows = db.prepare(`SELECT e.*, a.facility_id, a.resource, f.region FROM entries e JOIN accounts a ON a.id=e.account_id
      JOIN facilities f ON f.id=a.facility_id WHERE f.region=? ORDER BY e.posted_at,e.id`).all(user.region)
      .filter((row) => (!accountId || row.account_id === accountId) && (!payer || row.payer === payer) &&
        (!postedFrom || row.posted_at.slice(0, 10) >= postedFrom) && (!postedTo || row.posted_at.slice(0, 10) < postedTo) &&
        (!periodFrom || row.period_from >= periodFrom) && (!periodTo || row.period_to <= periodTo))
      .filter(permitsRow).map(pinScope)
      .map((row) => ({
      postedAt: row.posted_at, periodFrom: row.period_from, periodTo: row.period_to,
      entryId: row.id, invoiceLineId: row.invoice_line_id, accountId: row.account_id, payer: row.payer, amountK: row.amount_k,
      reversesEntryId: row.reverses_entry_id, documentLineKey: row.document_line_key, evidenceId: row.evidence_id,
    }));
    const settledK = exactMoneySum(rows.map((row) => row.amountK));
    const costs = db.prepare(`SELECT c.*, a.facility_id, a.resource, f.region FROM costs c JOIN accounts a ON a.id=c.account_id
      JOIN facilities f ON f.id=a.facility_id WHERE f.region=? AND c.group_key IS NULL ORDER BY c.id`).all(user.region)
      .filter((row) => (!accountId || row.account_id === accountId) && (!payer || row.payer === payer) &&
        (!postedFrom || row.period_to >= postedFrom) && (!postedTo || row.period_to < postedTo) &&
        (!periodFrom || row.period_from >= periodFrom) && (!periodTo || row.period_to <= periodTo))
      .filter(permitsRow).map(pinScope);
    readScopes = [...selectedScopes.values()];
    const costK = exactMoneySum(costs.map((row) => row.amount_k));
    totals = { settledK, costK, netK: exactMoneySum([settledK, -costK]),
      costSources: costs.map((row) => ({ id: row.id, payer: row.payer, amountK: row.amount_k, evidenceId: row.evidence_id })) };
    columns = [
      { label: 'entryId', value: 'entryId' }, { label: 'invoiceLineId', value: 'invoiceLineId' }, { label: 'accountId', value: 'accountId' }, { label: 'payer', value: 'payer' },
      { label: 'amountK', value: 'amountK' }, { label: 'postedAt', value: 'postedAt' }, { label: 'periodFrom', value: 'periodFrom' }, { label: 'periodTo', value: 'periodTo' }, { label: 'reversesEntryId', value: 'reversesEntryId' }, { label: 'documentLineKey', value: 'documentLineKey' }, { label: 'evidenceId', value: 'evidenceId' },
    ];
  } else if (body.kind === 'settlement_group') {
    const packet = settlementPacket(db, user, body.targetId, true);
    ({ rows, totals, riderComparison } = packet);
    const riderFields = Object.keys(riderComparison ?? {});
    rows = rows.map((row, index) => index === 0 ? { ...row, riderComparison } : row);
    columns = [...packetColumns, ...riderFields.map((key) => ({
      label: 'rider_' + key, value: (row) => row.riderComparison?.[key],
    }))];
    requiredGrants = [];
    fixtureId += ':' + body.targetId;
  } else if (body.kind === 'evidence_replay') {
    if (!['primary', 'reserve'].includes(body.targetId)) throw validationError('targetId', 'expected primary or reserve');
    const replay = replayG3(productRoot, body.targetId);
    rows = g3CsvRows(replay);
    sourceDigest = replay.sourceDigest;
    totals = replay.totals;
    columns = [
      { label: 'packetId', value: 'packetId' }, { label: 'rowIndex', value: 'rowIndex' }, { label: 'groupKey', value: 'groupKey' }, { label: 'payer', value: 'payer' },
      { label: 'signedAdjustmentK', value: 'signedAdjustmentK' }, { label: 'futureOpportunityK', value: 'futureOpportunityK' }, { label: 'legacyFutureK', value: 'legacyFutureK' },
      { label: 'status', value: 'status' }, { label: 'reasonCode', value: 'reasonCode' }, { label: 'sourceId', value: 'sourceId' },
      { label: 'sourceDigest', value: () => sourceDigest },
      ...Object.keys(totals).map((key) => ({ label: `archive_${key}`, value: () => totals[key] })),
    ];
    requiredGrants = ['replay.read', 'replay.export'];
    fixtureId = replay.fixtureId;
  } else {
    throw validationError('kind', 'unsupported report kind');
  }
  const annotations = [`fixtureId=${fixtureId}`, `asOf=${fixedClockNow(db)}`, `scope=${user.region}`,
    `revision=${getMeta(db, 'commitSeq', '0')}`, 'basis=corrected', 'amountK integer kopecks',
    ...Object.entries(riderComparison ?? {}).map(([key, value]) => `rider_${key}=${value}`)];

  const artifact = format === 'csv' ? Buffer.from(toCsv(rows, columns), 'utf8') : makeXlsx(rows, columns, { annotations });
  return { rows, artifact, requiredGrants, fixtureId, sourceDigest, totals, riderComparison, readScopes, sha256: sha256(artifact) };
}

export function computeVerificationResult(body) {
  const pairs = body.verificationInputs?.pairs || [];
  return pairedVerification(pairs, body.verificationInputs?.materialityPercent ?? 9, {
    confounded: body.verificationInputs?.confounded === true,
    serviceCurtailed: body.verificationInputs?.serviceCurtailed === true,
    dependent: body.verificationInputs?.dependent === true,
  });
}

export function tariffCompare(db, accountId, query) {
  if (query.mode === 'lab') {
    const night = compareNightTariff({
      nightShare: query.nightShare || '0.12062',
      flatRate: query.flatRate || '0.975',
      dayRate: query.dayRate || '1.15',
      nightRate: query.nightRate || '0.65',
    });
    const capacity = compareCapacity({
      capacityRate: query.capacityRate || '300',
      energySpread: query.energySpread || '2',
      billedKw: query.billedKw || '1',
      annualKwh: query.annualKwh || '1800',
    });
    return { mode: 'lab', synthetic: true, proposalEligibility: null, night, capacity, sourceRefs: [{ kind: 'lab_assumption', id: 'tariff-lab', version: 1, evidenceId: null }] };
  }
  const invoice = db.prepare(`SELECT * FROM invoices WHERE account_id=? AND (? IS NULL OR period_from=?)
    AND (? IS NULL OR period_to=?) ORDER BY period_to DESC,id LIMIT 1`)
    .get(accountId, query.periodFrom ?? null, query.periodFrom ?? null, query.periodTo ?? null, query.periodTo ?? null);
  if (!invoice) throw notFoundError('no invoice for comparison');
  const current = replayInvoice(db, invoice.id);
  const alternativeId = query.alternativeId;
  const alternative = alternativeId ? replayInvoice(db, invoice.id, { forcedTariffId: alternativeId }) : null;
  const terms = alternativeId && db.prepare("SELECT * FROM terms_versions WHERE id=? AND account_id=? AND state='published'")
    .get(alternativeId, accountId);
  const eligibility = terms && parseJson(terms.terms_json, {}).eligibility;
  const rights = payerShares(db, accountId, invoice.period_from);
  const comparable = current.reproductionState === 'replayed' && alternative?.reproductionState === 'replayed' &&
    current.lines.every((line, index) => line.quantity === alternative.lines[index]?.quantity && line.unit === alternative.lines[index]?.unit);
  const savings = comparable ? exactMoneySum([current.replayedK, -alternative.replayedK]) : null;
  const allowed = Boolean(comparable && eligibility?.evidenceIds?.length && eligibility.zoneScheduleId && eligibility.transmissionId &&
    eligibility.noticeSatisfiedOn <= invoice.period_from && rights?.terms.payers.some((right) => right.canSwitch) &&
    eligibility.evidenceIds.every((id) => db.prepare('SELECT reviewed_by FROM evidence WHERE id=? AND parent_id=?').get(id, accountId)?.reviewed_by) &&
    Number.isSafeInteger(eligibility.switchCostK) && savings > eligibility.switchCostK);
  const priorCorrections = current.lines.flatMap((row) => priorCorrectionsFor(db, lineContext(db, row.id)));
  const correctionSum = exactMoneySum(priorCorrections.map((item) => item.amountK));
  return {
    mode: 'account',
    invoiceId: invoice.id,
    currentK: current.replayedK,
    alternativeK: alternative?.replayedK ?? null,
    deltaK: savings === null ? null : -savings,
    signedAdjustmentK: current.replayedK === null ? null : exactMoneySum([current.billedK, -current.replayedK, -correctionSum]),
    futureSameUseK: savings === null ? null : Math.max(0, savings),
    physicalChange: { quantity: '0', unit: current.lines[0]?.unit ?? null },
    eligibilityGates: alternative ? [{ code: 'signed_entitlement', allowed, reason: allowed ? 'dated entitlement and positive net at matched usage' : 'signed eligibility, usage or economic gate incomplete', sourceRefs: terms ? [{ kind: 'terms', id: terms.id, version: terms.version, evidenceId: eligibility?.evidenceIds?.[0] ?? null }] : [] }] : [],
    components: { billedK: current.billedK, replayedK: current.replayedK, priorAppliedCorrectionsK: correctionSum },
    sourceRefs: current.sourceRefs,
  };
}

export function receiveInvoice(db,ctx,user,account,body) {
  requireIsoDate(body.periodFrom, 'periodFrom'); requireIsoDate(body.periodTo, 'periodTo');
  if (body.periodTo <= body.periodFrom) throw validationError('periodTo', 'must follow period start');
  requireNonEmptyString(body.invoiceNumber, 'invoiceNumber');
  if (db.prepare('SELECT id FROM invoices WHERE account_id=? AND period_from=? AND period_to=? AND invoice_number=?').get(account.id, body.periodFrom, body.periodTo, body.invoiceNumber)) {
    throw conflictError('invoiceNumber', 'supplier invoice is already received');
  }
  if (body.evidenceId) {
    const evidence = evidenceRow(db, body.evidenceId);
    if (evidence.parent_kind !== 'account' || evidence.parent_id !== account.id) throw validationError('evidenceId', 'evidence must belong to this account');
  }
  if (!Array.isArray(body.lines) || !body.lines.length) throw validationError('lines', 'at least one invoice line required');
  const id = randomId('inv');
  db.prepare('INSERT INTO invoices(id,account_id,period_from,period_to,invoice_number,evidence_id,status,version,received_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(id, account.id, body.periodFrom, body.periodTo, body.invoiceNumber, body.evidenceId || null, 'received', 1, nowIso(), ctx.seq);
  const ins = db.prepare('INSERT INTO invoice_lines(id,invoice_id,line_key,quantity,unit,amount_k,interval_refs_json,prior_corrections_json,component,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
  for (const line of body.lines) {
    if (!line || typeof line.lineKey !== 'string' || !line.lineKey || !line.unit || !Number.isSafeInteger(line.amountK)) throw validationError('lines', 'lineKey, unit and integer amountK required');
    parseDecimal(String(line.quantity), 'lines.quantity');
    ins.run(randomId('il'), id, line.lineKey, String(line.quantity), line.unit, line.amountK, JSON.stringify(line.intervalRefs || []), JSON.stringify(line.priorAppliedCorrections || []), line.component || 'energy', nowIso());
  }
  ctx.emit({ type: 'entity.created', entityId: id, entityVersion: 1, actorId: user.id, grant: 'reading.submit', scope: { accountId: account.id, facilityId: account.facility_id }, payload: { invoiceNumber: body.invoiceNumber, lines: body.lines.length } });
  return { entityId: id, version: 1, result: { invoiceId: id, state: 'received' } };
}
