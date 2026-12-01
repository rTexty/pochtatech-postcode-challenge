import { all, get, run } from '../db.js';
import { currentPriceBook } from '../quotes.js';
import { currentPaidPeriod, firmLocation, firstLiveSubscription, purchasedLocations, verifiedBranchAt } from '../scopes.js';
import {
  DAY_MS,
  badInput,
  conflict,
  csvRows,
  exactFields,
  forbidden,
  iso,
  notFound,
  parseIso,
  randomId,
  requireEnum,
  requireInt,
  requireString,
  sha256
} from '../util.js';

export const ADJUDICATED_SCENARIO = 'adjudicated-2026-11';
export const BREAKTHROUGH_SCENARIO = 'breakthrough-2026-12-demo';
export const BREAKTHROUGH_PRICE_VERSION = 'breakthrough-2026-12-demo';
export const SIMULATED_POSTAL_MODE = 'simulated_postal_integration_unavailable';

const SCENARIO_COMMERCIALS = {
  [ADJUDICATED_SCENARIO]: {
    gradingFeeKop: 0,
    interceptionFeeKop: 0,
    flexibilityCreditKop: 0,
    commercialized: false,
    evidenceClass: 'design'
  },
  [BREAKTHROUGH_SCENARIO]: {
    gradingFeeKop: 4500,
    interceptionFeeKop: 19000,
    flexibilityCreditKop: 12000,
    commercialized: true,
    evidenceClass: 'design'
  }
};

const PRICE_ROWS = {
  postalService: 'row-corporate-return-postal-service',
  grading: 'row-corporate-grading-demo',
  interception: 'row-corporate-interception-demo',
  flexibilityCredit: 'row-corporate-flexibility-credit-demo'
};

function scenarioKey(value = ADJUDICATED_SCENARIO) {
  const key = value ?? ADJUDICATED_SCENARIO;
  requireEnum(key, 'scenarioKey', [ADJUDICATED_SCENARIO, BREAKTHROUGH_SCENARIO]);
  return key;
}

function commercials(key) {
  return SCENARIO_COMMERCIALS[scenarioKey(key)];
}

function ensureBreakthroughPriceBook(db) {
  const existing = get(db, 'SELECT * FROM price_book WHERE version = ?', BREAKTHROUGH_PRICE_VERSION);
  if (!existing) {
    run(db, `INSERT OR IGNORE INTO price_book(version, effectiveAt, publishedAt, termsVersion, status, actorId)
      VALUES (?, ?, ?, ?, 'pending', NULL)`, BREAKTHROUGH_PRICE_VERSION, 4102444800000, 1796083200000, 'terms-breakthrough-2026-12-demo');
  }
  const rows = [
    [PRICE_ROWS.postalService, 'corporate_return_postal_service', 'Corporate demonstration operations input', 0, 'synthetic', 'Variable ordinary postal reverse-logistics charge. The zero catalog amount is not a tariff; each settled operation carries its own labeled synthetic metered amount.'],
    [PRICE_ROWS.grading, 'corporate_return_grading', 'Breakthrough corporate service design', 4500, 'design', 'Demonstration grading charge for one inspected corporate return; not adjudicated commercial pricing.'],
    [PRICE_ROWS.interception, 'corporate_local_interception', 'Breakthrough corporate service design', 19000, 'design', 'Demonstration local interception processing charge; not adjudicated commercial pricing.'],
    [PRICE_ROWS.flexibilityCredit, 'corporate_flexibility_credit', 'Breakthrough corporate service design', 12000, 'design', 'Demonstration credit magnitude for a verified qualifying operational event; invoice lines post the negative signed amount.']
  ];
  for (const [id, service, source, amountKop, assumptionClass, scope] of rows) {
    run(db, `INSERT OR IGNORE INTO price_row(id, version, service, source, effectiveFrom, effectiveTo, territory, vatBasis, minItems, maxItems, amountKop, evidence, assumptionClass, scope)
      VALUES (?, ?, ?, ?, ?, NULL, 'fixture-moscow', 'excluding_vat_demo_basis', 1, 1000, ?, ?, ?, ?)`,
      id, BREAKTHROUGH_PRICE_VERSION, service, source, 1796083200000, amountKop, source, assumptionClass, scope);
  }
  return get(db, 'SELECT * FROM price_book WHERE version = ?', BREAKTHROUGH_PRICE_VERSION);
}

function scenarioPriceBook(db, key, clockAt) {
  if (key === BREAKTHROUGH_SCENARIO) return ensureBreakthroughPriceBook(db);
  const book = currentPriceBook(db, clockAt);
  if (!book) throw conflict('NOT_ALLOWED', 'Нет активной price book');
  return book;
}

function requireCorporateReader(actor) {
  if (!actor?.firmId || !['firm_owner', 'firm_operator', 'firm_finance'].includes(actor.role)) {
    throw forbidden('Corporate portal доступен только scoped сотрудникам фирмы');
  }
  return actor;
}

function requireCorporateWriter(actor) {
  if (!actor?.firmId || !['firm_owner', 'firm_operator'].includes(actor.role)) {
    throw forbidden('Corporate return mutations доступны owner/scoped operator');
  }
  return actor;
}

function assertLocationAccess(db, actor, locationId, { write = false } = {}) {
  if (write) requireCorporateWriter(actor); else requireCorporateReader(actor);
  requireString(locationId, 'locationId', 1, 120);
  const location = firmLocation(db, actor.firmId, locationId);
  if (!location?.active || location.authorized !== 1) throw forbidden('Локация вне tenant scope или не авторизована');
  if (actor.role === 'firm_operator') {
    const grant = get(db, 'SELECT 1 AS present FROM firm_actor_location WHERE firmId = ? AND actorId = ? AND locationId = ?', actor.firmId, actor.id, locationId);
    if (!grant) throw forbidden('Оператор не имеет scoped grant на локацию');
  }
  if (actor.role === 'firm_finance' && write) throw forbidden('Finance role is read-only for corporate operations');
  return location;
}

function visibleLocationIds(db, actor) {
  requireCorporateReader(actor);
  if (actor.role === 'firm_operator') {
    return all(db, `SELECT fal.locationId FROM firm_actor_location fal
      JOIN firm_location fl ON fl.firmId = fal.firmId AND fl.locationId = fal.locationId AND fl.authorized = 1
      JOIN location l ON l.id = fal.locationId AND l.active = 1
      WHERE fal.firmId = ? AND fal.actorId = ? ORDER BY fal.locationId`, actor.firmId, actor.id).map((row) => row.locationId);
  }
  return all(db, `SELECT fl.locationId FROM firm_location fl JOIN location l ON l.id = fl.locationId AND l.active = 1
    WHERE fl.firmId = ? AND fl.authorized = 1 ORDER BY fl.locationId`, actor.firmId).map((row) => row.locationId);
}

function loadReturn(db, id) {
  const row = get(db, 'SELECT * FROM corporate_return WHERE id = ?', id);
  if (!row) throw notFound('Corporate return не найден');
  return row;
}

function loadScopedReturn(db, id, actor, { write = false } = {}) {
  const row = loadReturn(db, id);
  if (row.firmId !== actor?.firmId) throw notFound('Corporate return не найден');
  assertLocationAccess(db, actor, row.locationId, { write });
  return row;
}

function recordReturnEvent(db, returnId, fromStatus, toStatus, actor, reason, details, at) {
  run(db, `INSERT INTO return_status_event(id, returnId, fromStatus, toStatus, actorId, reason, detailsJson, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, randomId('ret-event'), returnId, fromStatus, toStatus, actor?.id ?? null, reason, JSON.stringify(details ?? {}), at);
}

function addEvidence(db, returnId, kind, ref, note, actor, at) {
  requireString(ref, 'evidenceRef', 1, 240);
  const hash = sha256(`${kind}\n${ref}\n${note ?? ''}`);
  run(db, `INSERT OR IGNORE INTO return_evidence(id, returnId, kind, ref, note, evidenceHash, actorId, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, randomId('ret-evidence'), returnId, kind, ref, note ?? null, hash, actor?.id ?? null, at);
  return hash;
}

function requireEvidenceRefs(value, field = 'evidenceRefs') {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) throw badInput('Нужно от 1 до 10 evidence refs', { field, rule: 'array_length' });
  return value.map((ref, index) => requireString(ref, `${field}[${index}]`, 1, 240));
}

function parseOptionalAmount(value, field, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  return requireInt(value, field, 0, Number.MAX_SAFE_INTEGER);
}

function presentReturn(row) {
  return {
    id: row.id,
    firmId: row.firmId,
    locationId: row.locationId,
    scenarioKey: row.scenarioKey,
    priceVersion: row.priceVersion,
    sourceRef: row.sourceRef,
    orderRef: row.orderRef,
    sku: row.sku,
    itemIdentity: row.itemIdentity,
    quantity: row.quantity,
    declaredCondition: row.declaredCondition,
    states: {
      postalAcceptance: row.postalAcceptanceStatus,
      merchantGoodsDecision: row.merchantDecisionState,
      buyerRefundExternal: row.buyerRefundStatus,
      postalServiceBilling: row.postalBillingState
    },
    fulfillmentPath: row.fulfillmentPath,
    postalServiceFeeKop: row.postalServiceFeeKop,
    serviceCompletedAt: row.serviceCompletedAt === null ? null : iso(row.serviceCompletedAt),
    financialReconciledAt: row.financialReconciledAt === null ? null : iso(row.financialReconciledAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    integrationMode: SIMULATED_POSTAL_MODE,
    evidenceClass: 'synthetic'
  };
}

function gradeOutput(row) {
  return {
    returnId: row.returnId,
    grade: row.grade,
    measuredWeightGram: row.measuredWeightGram,
    declaredWeightGram: row.declaredWeightGram,
    discrepancyGram: row.discrepancyGram,
    quarantined: row.quarantined === 1,
    evidence: JSON.parse(row.evidenceJson),
    gradedBy: row.gradedBy,
    gradedAt: iso(row.gradedAt)
  };
}

function interceptionOutput(row) {
  return {
    id: row.id,
    returnId: row.returnId,
    candidateOrderRef: row.candidateOrderRef,
    deliveryLocationId: row.deliveryLocationId,
    scenarioKey: row.scenarioKey,
    status: row.status,
    eligibility: JSON.parse(row.eligibilityJson),
    failureReasons: JSON.parse(row.failureReasonsJson),
    merchantBenefitKop: row.merchantBenefitKop,
    operatorContributionKop: row.operatorContributionKop,
    originalReturnCostKop: row.originalReturnCostKop,
    localFulfillmentCostKop: row.localFulfillmentCostKop,
    interceptionFeeKop: row.interceptionFeeKop,
    reserveExpiresAt: row.reserveExpiresAt === null ? null : iso(row.reserveExpiresAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    dispatchedAt: row.dispatchedAt === null ? null : iso(row.dispatchedAt),
    integrationMode: SIMULATED_POSTAL_MODE,
    evidenceClass: row.scenarioKey === BREAKTHROUGH_SCENARIO ? 'design' : 'synthetic'
  };
}

function invoiceSum(db, invoiceId) {
  return get(db, 'SELECT COALESCE(SUM(amountKop), 0) AS total FROM invoice_line WHERE invoiceId = ?', invoiceId).total;
}

function billingInvoice(db, firmId, periodId) {
  const invoice = get(db, 'SELECT * FROM invoice WHERE firmId = ? AND periodId = ?', firmId, periodId);
  if (!invoice) throw conflict('NO_OPEN_INVOICE', 'Нет invoice для оплаченного Business period', { firmId, periodId });
  return invoice;
}

function currentBillingContext(db, firmId, clockAt) {
  const subscription = firstLiveSubscription(db, firmId, 'firm', 'business');
  if (!subscription) throw conflict('NOT_DUE', 'Нет активной подписки Business');
  const period = currentPaidPeriod(db, subscription.id, clockAt);
  if (!period) throw conflict('NOT_DUE', 'Нет оплаченного Business period');
  return { subscription, period, invoice: billingInvoice(db, firmId, period.id) };
}

function postInvoiceOperation(db, input) {
  const {
    invoice, locationId, operationKind, signedAmountKop, sourceOperationType, sourceOperationId,
    priceRowId, priceVersion, evidenceClass, clockAt
  } = input;
  requireInt(signedAmountKop, 'amountKop', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const existingLink = get(db, `SELECT * FROM corporate_billing_link WHERE sourceOperationType = ? AND sourceOperationId = ? AND operationKind = ?`, sourceOperationType, sourceOperationId, operationKind);
  if (existingLink) {
    const existingLine = get(db, 'SELECT * FROM invoice_line WHERE id = ?', existingLink.invoiceLineId);
    return { link: existingLink, line: existingLine, invoice: get(db, 'SELECT * FROM invoice WHERE id = ?', existingLink.invoiceId), reused: true };
  }
  if (invoice.status === 'issued') throw conflict('INVOICE_ISSUED', 'Issued invoice lines are immutable; use a correction in a later open invoice', { invoiceId: invoice.id });
  const lineId = randomId('line');
  const originType = `corporate_${operationKind}`;
  const originId = `${sourceOperationType}:${sourceOperationId}`;
  run(db, `INSERT INTO invoice_line(id, invoiceId, type, locationId, amountKop, originType, originId, priceRowId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, lineId, invoice.id, signedAmountKop < 0 ? 'credit' : 'meter', locationId, signedAmountKop, originType, originId, priceRowId);
  run(db, 'UPDATE invoice SET totalKop = ? WHERE id = ? AND status != \'issued\'', invoiceSum(db, invoice.id), invoice.id);
  const linkId = randomId('bill-link');
  run(db, `INSERT INTO corporate_billing_link(id, invoiceId, invoiceLineId, sourceOperationType, sourceOperationId, operationKind, amountKop, priceRowId, priceVersion, evidenceClass, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, linkId, invoice.id, lineId, sourceOperationType, sourceOperationId, operationKind, signedAmountKop, priceRowId, priceVersion, evidenceClass, clockAt);
  return {
    link: get(db, 'SELECT * FROM corporate_billing_link WHERE id = ?', linkId),
    line: get(db, 'SELECT * FROM invoice_line WHERE id = ?', lineId),
    invoice: get(db, 'SELECT * FROM invoice WHERE id = ?', invoice.id),
    reused: false
  };
}

function locationCapacity(db, firmId, locationId) {
  const location = firmLocation(db, firmId, locationId);
  const returnsUsed = get(db, `SELECT COALESCE(SUM(quantity), 0) AS used FROM corporate_return
    WHERE firmId = ? AND locationId = ? AND postalAcceptanceStatus IN ('accepted','graded','local_hold')`, firmId, locationId).used;
  const interceptionUsed = get(db, `SELECT COALESCE(SUM(r.quantity), 0) AS used FROM return_interception i
    JOIN corporate_return r ON r.id = i.returnId
    WHERE i.firmId = ? AND i.deliveryLocationId = ? AND i.status IN ('candidate','reserved')`, firmId, locationId).used;
  const used = returnsUsed + interceptionUsed;
  return { limit: location?.collectionLimit ?? 0, used, remaining: Math.max(0, (location?.collectionLimit ?? 0) - used) };
}

function billingLineOutput(entry) {
  return {
    invoiceId: entry.invoice.id,
    invoiceLineId: entry.line.id,
    operationKind: entry.link.operationKind,
    amountKop: entry.line.amountKop,
    originType: entry.line.originType,
    originId: entry.line.originId,
    priceRowId: entry.line.priceRowId,
    priceVersion: entry.link.priceVersion,
    evidenceClass: entry.link.evidenceClass,
    immutableAfterIssue: true,
    reused: entry.reused
  };
}

function settleReturnBilling(db, corporateReturn, actor, clockAt, completionKind) {
  const context = currentBillingContext(db, corporateReturn.firmId, clockAt);
  const commercial = commercials(corporateReturn.scenarioKey);
  const entries = [];
  entries.push(postInvoiceOperation(db, {
    invoice: context.invoice,
    locationId: corporateReturn.locationId,
    operationKind: 'postal_service',
    signedAmountKop: corporateReturn.postalServiceFeeKop,
    sourceOperationType: 'corporate_return',
    sourceOperationId: corporateReturn.id,
    priceRowId: PRICE_ROWS.postalService,
    priceVersion: corporateReturn.priceVersion,
    evidenceClass: 'synthetic',
    clockAt
  }));
  const grade = get(db, 'SELECT * FROM return_grade WHERE returnId = ?', corporateReturn.id);
  if (grade && corporateReturn.scenarioKey === BREAKTHROUGH_SCENARIO) {
    entries.push(postInvoiceOperation(db, {
      invoice: context.invoice,
      locationId: corporateReturn.locationId,
      operationKind: 'grading',
      signedAmountKop: commercial.gradingFeeKop,
      sourceOperationType: 'corporate_return',
      sourceOperationId: corporateReturn.id,
      priceRowId: PRICE_ROWS.grading,
      priceVersion: corporateReturn.priceVersion,
      evidenceClass: commercial.evidenceClass,
      clockAt
    }));
  }
  if (completionKind === 'local_interception') {
    const interception = get(db, `SELECT * FROM return_interception WHERE returnId = ? AND status IN ('reserved','dispatched') ORDER BY createdAt DESC LIMIT 1`, corporateReturn.id);
    if (interception && corporateReturn.scenarioKey === BREAKTHROUGH_SCENARIO) {
      entries.push(postInvoiceOperation(db, {
        invoice: context.invoice,
        locationId: corporateReturn.locationId,
        operationKind: 'interception',
        signedAmountKop: commercial.interceptionFeeKop,
        sourceOperationType: 'return_interception',
        sourceOperationId: interception.id,
        priceRowId: PRICE_ROWS.interception,
        priceVersion: corporateReturn.priceVersion,
        evidenceClass: commercial.evidenceClass,
        clockAt
      }));
    }
  }
  return entries.map(billingLineOutput);
}

export function intakeReturn(db, input, actor, clockAt) {
  requireCorporateWriter(actor);
  exactFields(input, ['scenarioKey', 'locationId', 'sourceRef', 'orderRef', 'sku', 'itemIdentity', 'quantity', 'declaredCondition', 'declaredWeightGram', 'buyerRefundStatus', 'postalServiceFeeKop', 'acceptanceEvidenceRef', 'evidenceNote']);
  const key = scenarioKey(input.scenarioKey);
  const location = assertLocationAccess(db, actor, input.locationId, { write: true });
  requireString(input.sourceRef, 'sourceRef', 1, 120, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
  if (input.orderRef !== undefined && input.orderRef !== null) requireString(input.orderRef, 'orderRef', 1, 120);
  requireString(input.sku, 'sku', 1, 120);
  requireString(input.itemIdentity, 'itemIdentity', 1, 240);
  requireInt(input.quantity, 'quantity', 1, 1000);
  requireEnum(input.declaredCondition, 'declaredCondition', ['unopened', 'opened', 'damaged', 'unknown']);
  const declaredWeightGram = input.declaredWeightGram === undefined || input.declaredWeightGram === null ? null : requireInt(input.declaredWeightGram, 'declaredWeightGram', 0, 1000000);
  const buyerRefundStatus = input.buyerRefundStatus ?? 'none';
  requireEnum(buyerRefundStatus, 'buyerRefundStatus', ['none', 'pending', 'paid', 'disputed', 'refused']);
  const postalServiceFeeKop = requireInt(input.postalServiceFeeKop, 'postalServiceFeeKop', 0, Number.MAX_SAFE_INTEGER);
  requireString(input.acceptanceEvidenceRef, 'acceptanceEvidenceRef', 1, 240);
  if (input.evidenceNote !== undefined && input.evidenceNote !== null) requireString(input.evidenceNote, 'evidenceNote', 1, 500);

  const existing = get(db, 'SELECT * FROM corporate_return WHERE firmId = ? AND locationId = ? AND sourceRef = ?', actor.firmId, location.id, input.sourceRef);
  if (existing) {
    const same = existing.sku === input.sku && existing.itemIdentity === input.itemIdentity && existing.quantity === input.quantity &&
      existing.scenarioKey === key && existing.postalServiceFeeKop === postalServiceFeeKop;
    if (!same) throw conflict('CONFLICT', 'RMA/sourceRef already exists with different immutable intake facts', { returnId: existing.id, sourceRef: input.sourceRef });
    return { created: false, ...presentReturn(existing) };
  }

  const book = scenarioPriceBook(db, key, clockAt);
  const id = randomId('cret');
  run(db, `INSERT INTO corporate_return(id, firmId, locationId, scenarioKey, priceVersion, sourceRef, orderRef, sku, itemIdentity, quantity,
      declaredCondition, buyerRefundStatus, postalAcceptanceStatus, merchantDecisionState, fulfillmentPath, postalBillingState,
      postalServiceFeeKop, serviceCompletedAt, financialReconciledAt, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', 'pending', 'undecided', 'unbilled', ?, NULL, NULL, ?, ?)`,
    id, actor.firmId, location.id, key, book.version, input.sourceRef, input.orderRef ?? null, input.sku, input.itemIdentity, input.quantity,
    input.declaredCondition, buyerRefundStatus, postalServiceFeeKop, clockAt, clockAt);
  recordReturnEvent(db, id, null, 'initiated', actor, 'return_initiated', { sourceRef: input.sourceRef, declaredWeightGram }, clockAt);
  recordReturnEvent(db, id, 'initiated', 'accepted', actor, 'item_accepted', { locationId: location.id }, clockAt);
  addEvidence(db, id, 'acceptance', input.acceptanceEvidenceRef, input.evidenceNote ?? null, actor, clockAt);
  run(db, `INSERT INTO return_tracking_link(id, returnId, direction, status, trackingRef, integrationMode, createdAt, closedAt)
    VALUES (?, ?, 'original_reverse', 'open', ?, ?, ?, NULL)`, randomId('track'), id, `sim-reverse-${input.sourceRef}`, SIMULATED_POSTAL_MODE, clockAt);
  return { created: true, ...presentReturn(loadReturn(db, id)) };
}

export function gradeReturn(db, returnId, input, actor, clockAt) {
  exactFields(input, ['grade', 'measuredWeightGram', 'declaredWeightGram', 'evidenceRefs', 'quarantine', 'weightDiscrepancyQuarantineThresholdGram']);
  const corporateReturn = loadScopedReturn(db, returnId, actor, { write: true });
  requireEnum(input.grade, 'grade', ['A', 'B', 'C']);
  requireInt(input.measuredWeightGram, 'measuredWeightGram', 0, 1000000);
  const declaredWeightGram = input.declaredWeightGram === undefined || input.declaredWeightGram === null ? null : requireInt(input.declaredWeightGram, 'declaredWeightGram', 0, 1000000);
  const refs = requireEvidenceRefs(input.evidenceRefs);
  const threshold = input.weightDiscrepancyQuarantineThresholdGram === undefined ? 100 : requireInt(input.weightDiscrepancyQuarantineThresholdGram, 'weightDiscrepancyQuarantineThresholdGram', 1, 100000);
  if (typeof input.quarantine !== 'boolean') throw badInput('Ожидалось булево значение', { field: 'quarantine', rule: 'boolean' });
  const discrepancyGram = declaredWeightGram === null ? null : input.measuredWeightGram - declaredWeightGram;
  const quarantined = input.quarantine || (discrepancyGram !== null && Math.abs(discrepancyGram) >= threshold);
  const existing = get(db, 'SELECT * FROM return_grade WHERE returnId = ?', corporateReturn.id);
  const evidenceJson = JSON.stringify({ refs, quarantined, thresholdGram: threshold });
  if (existing) {
    const same = existing.grade === input.grade && existing.measuredWeightGram === input.measuredWeightGram &&
      existing.declaredWeightGram === declaredWeightGram && existing.quarantined === (quarantined ? 1 : 0);
    if (!same) throw conflict('CONFLICT', 'Grade is immutable once recorded; use quarantine exception workflow for disputes', { returnId });
    return { ...gradeOutput(existing), reused: true };
  }
  if (!['accepted', 'graded'].includes(corporateReturn.postalAcceptanceStatus)) throw conflict('NOT_ALLOWED', 'Grade requires an accepted uncompleted return', { status: corporateReturn.postalAcceptanceStatus });
  run(db, `INSERT INTO return_grade(returnId, grade, measuredWeightGram, declaredWeightGram, discrepancyGram, quarantined, evidenceJson, gradedBy, gradedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, corporateReturn.id, input.grade, input.measuredWeightGram, declaredWeightGram, discrepancyGram, quarantined ? 1 : 0, evidenceJson, actor.id, clockAt);
  for (const ref of refs) addEvidence(db, corporateReturn.id, 'condition', ref, `grade ${input.grade}`, actor, clockAt);
  const nextStatus = quarantined ? 'quarantined' : 'graded';
  run(db, 'UPDATE corporate_return SET postalAcceptanceStatus = ?, updatedAt = ? WHERE id = ?', nextStatus, clockAt, corporateReturn.id);
  recordReturnEvent(db, corporateReturn.id, corporateReturn.postalAcceptanceStatus, nextStatus, actor, 'condition_evaluated', { grade: input.grade, discrepancyGram, quarantined }, clockAt);
  return { ...gradeOutput(get(db, 'SELECT * FROM return_grade WHERE returnId = ?', corporateReturn.id)), reused: false };
}

export function merchantDecision(db, returnId, input, actor, clockAt) {
  exactFields(input, ['decision', 'reason']);
  const corporateReturn = loadScopedReturn(db, returnId, actor, { write: true });
  requireEnum(input.decision, 'decision', ['local_hold', 'return_to_origin', 'dispute_quarantine']);
  requireString(input.reason, 'reason', 1, 500);
  const existing = get(db, 'SELECT * FROM merchant_decision WHERE returnId = ?', corporateReturn.id);
  if (existing) {
    if (existing.decision !== input.decision) throw conflict('CONFLICT', 'Seller decision is immutable once recorded', { returnId, decision: existing.decision });
    return { id: existing.id, returnId, decision: existing.decision, reason: existing.reason, createdAt: iso(existing.createdAt), reused: true };
  }
  const grade = get(db, 'SELECT * FROM return_grade WHERE returnId = ?', corporateReturn.id);
  if (!grade) throw conflict('NOT_ALLOWED', 'Seller decision requires recorded condition grade');
  if (input.decision === 'local_hold' && grade.quarantined === 1) throw conflict('NOT_ALLOWED', 'Quarantined item cannot be held for local resale');
  const id = randomId('mdec');
  run(db, 'INSERT INTO merchant_decision(id, returnId, decision, reason, actorId, createdAt) VALUES (?, ?, ?, ?, ?, ?)', id, corporateReturn.id, input.decision, input.reason, actor.id, clockAt);
  const status = input.decision === 'local_hold' ? 'local_hold' : input.decision === 'return_to_origin' ? 'ordinary_return' : 'quarantined';
  const path = input.decision === 'local_hold' ? 'undecided' : input.decision === 'return_to_origin' ? 'ordinary_return' : 'quarantine';
  run(db, 'UPDATE corporate_return SET merchantDecisionState = ?, postalAcceptanceStatus = ?, fulfillmentPath = ?, updatedAt = ? WHERE id = ?', input.decision, status, path, clockAt, corporateReturn.id);
  recordReturnEvent(db, corporateReturn.id, corporateReturn.postalAcceptanceStatus, status, actor, 'seller_decision', { decision: input.decision, reason: input.reason }, clockAt);
  addEvidence(db, corporateReturn.id, 'decision', `merchant-decision:${id}`, input.reason, actor, clockAt);
  return { id, returnId, decision: input.decision, reason: input.reason, createdAt: iso(clockAt), reused: false };
}

function validateCandidateOrder(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badInput('candidateOrder must be an object', { field: 'candidateOrder', rule: 'object' });
  exactFields(input, ['orderRef', 'sku', 'itemIdentity', 'deliveryLocationId', 'requiredBy', 'originalReturnCostKop', 'localFulfillmentCostKop', 'operatorCostKop', 'operatorAvoidedCostKop', 'capacityUnits']);
  requireString(input.orderRef, 'candidateOrder.orderRef', 1, 120);
  requireString(input.sku, 'candidateOrder.sku', 1, 120);
  requireString(input.itemIdentity, 'candidateOrder.itemIdentity', 1, 240);
  requireString(input.deliveryLocationId, 'candidateOrder.deliveryLocationId', 1, 120);
  const requiredBy = parseIso(input.requiredBy, 'candidateOrder.requiredBy');
  return {
    ...input,
    requiredBy,
    originalReturnCostKop: requireInt(input.originalReturnCostKop, 'candidateOrder.originalReturnCostKop', 0, Number.MAX_SAFE_INTEGER),
    localFulfillmentCostKop: requireInt(input.localFulfillmentCostKop, 'candidateOrder.localFulfillmentCostKop', 0, Number.MAX_SAFE_INTEGER),
    operatorCostKop: parseOptionalAmount(input.operatorCostKop, 'candidateOrder.operatorCostKop'),
    operatorAvoidedCostKop: parseOptionalAmount(input.operatorAvoidedCostKop, 'candidateOrder.operatorAvoidedCostKop'),
    capacityUnits: input.capacityUnits === undefined ? null : requireInt(input.capacityUnits, 'candidateOrder.capacityUnits', 1, 1000)
  };
}

function evaluateInterception(db, corporateReturn, grade, decision, candidate, actor, clockAt) {
  const reasons = [];
  const details = {};
  const commercial = commercials(corporateReturn.scenarioKey);
  if (!commercial.commercialized) reasons.push({ code: 'SCENARIO_NOT_COMMERCIALIZED', message: 'Local interception is priced only in breakthrough-2026-12-demo; adjudicated-2026-11 keeps the ordinary return path' });
  if (!grade) reasons.push({ code: 'GRADE_MISSING', message: 'Condition grade is required' });
  if (grade && grade.grade !== 'A') reasons.push({ code: 'RETURN_NOT_GRADE_A', message: 'Only grade A inventory may be locally re-sold' });
  if (grade?.quarantined === 1) reasons.push({ code: 'RETURN_QUARANTINED', message: 'Quarantined inventory must stay out of local fulfillment' });
  if (!decision || decision.decision !== 'local_hold') reasons.push({ code: 'MERCHANT_HOLD_REQUIRED', message: 'Seller must authorize local hold before interception' });
  if (candidate.sku !== corporateReturn.sku) reasons.push({ code: 'SKU_MISMATCH', message: 'SKU does not match' });
  if (candidate.itemIdentity !== corporateReturn.itemIdentity) reasons.push({ code: 'ITEM_IDENTITY_MISMATCH', message: 'Item identity does not match' });

  let deliveryLocation = null;
  try {
    deliveryLocation = assertLocationAccess(db, actor, candidate.deliveryLocationId, { write: true });
  } catch (error) {
    reasons.push({ code: 'DELIVERY_LOCATION_UNAUTHORIZED', message: 'Delivery location is outside seller authorization or operator scope' });
  }
  let capacity = null;
  if (deliveryLocation) {
    const originBranch = get(db, 'SELECT * FROM branch WHERE id = ?', corporateReturn.locationId ? get(db, 'SELECT branchId FROM location WHERE id = ?', corporateReturn.locationId)?.branchId : null);
    const destinationBranch = get(db, 'SELECT * FROM branch WHERE id = ?', deliveryLocation.branchId);
    const compatible = originBranch && destinationBranch && originBranch.territory === destinationBranch.territory && verifiedBranchAt(destinationBranch, clockAt);
    details.originBranchId = originBranch?.id ?? null;
    details.destinationBranchId = destinationBranch?.id ?? null;
    if (!compatible) reasons.push({ code: 'GEOGRAPHY_INCOMPATIBLE', message: 'Local candidate must be in a verified compatible territory' });
    capacity = locationCapacity(db, actor.firmId, deliveryLocation.id);
    const requiredCapacity = candidate.capacityUnits ?? corporateReturn.quantity;
    details.capacity = { ...capacity, required: requiredCapacity };
    if (capacity.remaining < requiredCapacity) reasons.push({ code: 'CAPACITY_UNAVAILABLE', message: 'Insufficient authorized local capacity', details: details.capacity });
  }

  const reserveExpiresAt = clockAt + 2 * DAY_MS;
  details.requiredBy = iso(candidate.requiredBy);
  details.reserveExpiresAt = iso(reserveExpiresAt);
  if (candidate.requiredBy <= clockAt || candidate.requiredBy > reserveExpiresAt) {
    reasons.push({ code: 'TIME_LIMIT_INCOMPATIBLE', message: 'Candidate must be fulfillable inside the 48-hour interception reserve' });
  }

  const interceptionFeeKop = commercial.interceptionFeeKop;
  const merchantBenefitKop = candidate.originalReturnCostKop - candidate.localFulfillmentCostKop - interceptionFeeKop;
  const operatorContributionKop = interceptionFeeKop + candidate.operatorAvoidedCostKop - candidate.operatorCostKop;
  details.economics = { originalReturnCostKop: candidate.originalReturnCostKop, localFulfillmentCostKop: candidate.localFulfillmentCostKop, interceptionFeeKop, merchantBenefitKop, operatorCostKop: candidate.operatorCostKop, operatorAvoidedCostKop: candidate.operatorAvoidedCostKop, operatorContributionKop };
  if (merchantBenefitKop <= 0) reasons.push({ code: 'ECONOMICS_NOT_POSITIVE', message: 'Merchant economic benefit must be positive after the interception fee', details: details.economics });
  if (operatorContributionKop <= 0) reasons.push({ code: 'OPERATOR_CONTRIBUTION_NOT_POSITIVE', message: 'Operator contribution must be positive', details: details.economics });

  return {
    eligible: reasons.length === 0,
    reasons,
    details,
    reserveExpiresAt,
    merchantBenefitKop,
    operatorContributionKop,
    interceptionFeeKop
  };
}

export function createInterception(db, returnId, input, actor, clockAt) {
  exactFields(input, ['candidateOrder']);
  const corporateReturn = loadScopedReturn(db, returnId, actor, { write: true });
  const candidate = validateCandidateOrder(input.candidateOrder);
  const active = get(db, `SELECT * FROM return_interception WHERE returnId = ? AND status IN ('candidate','reserved') ORDER BY createdAt DESC LIMIT 1`, corporateReturn.id);
  if (active) {
    const same = active.candidateOrderRef === candidate.orderRef && active.candidateSku === candidate.sku && active.candidateItemIdentity === candidate.itemIdentity && active.deliveryLocationId === candidate.deliveryLocationId;
    if (!same) throw conflict('CONFLICT', 'An active interception candidate already exists for this return', { interceptionId: active.id });
    return { ...interceptionOutput(active), reused: true, fallback: active.status === 'reserved' ? null : 'ordinary_return' };
  }
  if (!['local_hold', 'ordinary_return'].includes(corporateReturn.postalAcceptanceStatus)) throw conflict('NOT_ALLOWED', 'Interception requires seller local hold after grading', { status: corporateReturn.postalAcceptanceStatus });
  const grade = get(db, 'SELECT * FROM return_grade WHERE returnId = ?', corporateReturn.id);
  const decision = get(db, 'SELECT * FROM merchant_decision WHERE returnId = ?', corporateReturn.id);
  const evaluation = evaluateInterception(db, corporateReturn, grade, decision, candidate, actor, clockAt);
  const id = randomId('rint');
  const status = evaluation.eligible ? 'reserved' : 'rejected';
  run(db, `INSERT INTO return_interception(id, returnId, firmId, candidateOrderRef, candidateSku, candidateItemIdentity, deliveryLocationId, scenarioKey, status,
      eligibilityJson, failureReasonsJson, merchantBenefitKop, operatorContributionKop, originalReturnCostKop, localFulfillmentCostKop, interceptionFeeKop,
      reserveExpiresAt, createdAt, updatedAt, dispatchedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    id, corporateReturn.id, actor.firmId, candidate.orderRef, candidate.sku, candidate.itemIdentity, candidate.deliveryLocationId, corporateReturn.scenarioKey, status,
    JSON.stringify(evaluation.details), JSON.stringify(evaluation.reasons), evaluation.merchantBenefitKop, evaluation.operatorContributionKop,
    candidate.originalReturnCostKop, candidate.localFulfillmentCostKop, evaluation.interceptionFeeKop, evaluation.eligible ? evaluation.reserveExpiresAt : null,
    clockAt, clockAt);
  if (evaluation.eligible) {
    run(db, 'UPDATE corporate_return SET fulfillmentPath = ?, updatedAt = ? WHERE id = ?', 'local_interception', clockAt, corporateReturn.id);
    recordReturnEvent(db, corporateReturn.id, corporateReturn.postalAcceptanceStatus, 'local_hold', actor, 'interception_reserved', { interceptionId: id, candidateOrderRef: candidate.orderRef }, clockAt);
  } else {
    run(db, 'UPDATE corporate_return SET fulfillmentPath = ?, updatedAt = ? WHERE id = ?', 'ordinary_return', clockAt, corporateReturn.id);
    recordReturnEvent(db, corporateReturn.id, corporateReturn.postalAcceptanceStatus, 'ordinary_return', actor, 'interception_rejected_fallback', { interceptionId: id, reasons: evaluation.reasons }, clockAt);
  }
  addEvidence(db, corporateReturn.id, 'interception', `interception-evaluation:${id}`, evaluation.eligible ? 'eligible reserve' : 'ordinary fallback', actor, clockAt);
  return { ...interceptionOutput(get(db, 'SELECT * FROM return_interception WHERE id = ?', id)), reused: false, fallback: evaluation.eligible ? null : 'ordinary_return' };
}

function expireIfNeeded(db, interception, clockAt) {
  if (interception && interception.status === 'reserved' && interception.reserveExpiresAt <= clockAt) {
    run(db, 'UPDATE return_interception SET status = ?, updatedAt = ? WHERE id = ?', 'expired', clockAt, interception.id);
    return get(db, 'SELECT * FROM return_interception WHERE id = ?', interception.id);
  }
  return interception;
}

function closeOriginalAndOpenLocalTracking(db, corporateReturn, trackingRef, clockAt) {
  const original = get(db, `SELECT * FROM return_tracking_link WHERE returnId = ? AND direction = 'original_reverse'`, corporateReturn.id);
  if (original) run(db, `UPDATE return_tracking_link SET status = 'closed', closedAt = ? WHERE id = ?`, clockAt, original.id);
  run(db, `INSERT INTO return_tracking_link(id, returnId, direction, status, trackingRef, integrationMode, createdAt, closedAt)
    VALUES (?, ?, 'local_forward', 'simulated', ?, ?, ?, NULL)
    ON CONFLICT(returnId, direction) DO UPDATE SET status = 'simulated', trackingRef = excluded.trackingRef, integrationMode = excluded.integrationMode`, randomId('track'), corporateReturn.id, trackingRef, SIMULATED_POSTAL_MODE, clockAt);
}

function completeReturn(db, corporateReturn, actor, clockAt, completionKind, billingEntries) {
  const before = loadReturn(db, corporateReturn.id);
  const nextStatus = 'completed';
  run(db, `UPDATE corporate_return SET postalAcceptanceStatus = ?, fulfillmentPath = ?, postalBillingState = 'reconciled',
    serviceCompletedAt = ?, financialReconciledAt = ?, updatedAt = ? WHERE id = ?`, nextStatus, completionKind, clockAt, clockAt, clockAt, corporateReturn.id);
  recordReturnEvent(db, corporateReturn.id, before.postalAcceptanceStatus, nextStatus, actor, 'service_completed_and_reconciled', { completionKind, billingLineIds: billingEntries.map((line) => line.invoiceLineId) }, clockAt);
  addEvidence(db, corporateReturn.id, 'financial', `financial-reconciliation:${corporateReturn.id}`, `${completionKind} immutable billing lines`, actor, clockAt);
  return loadReturn(db, corporateReturn.id);
}

export function dispatchInterception(db, returnId, input, actor, clockAt) {
  exactFields(input, ['trackingRef']);
  const corporateReturn = loadScopedReturn(db, returnId, actor, { write: true });
  if (input.trackingRef !== undefined && input.trackingRef !== null) requireString(input.trackingRef, 'trackingRef', 1, 160);
  let interception = get(db, `SELECT * FROM return_interception WHERE returnId = ? AND status IN ('reserved','dispatched') ORDER BY createdAt DESC LIMIT 1`, corporateReturn.id);
  interception = expireIfNeeded(db, interception, clockAt);
  if (!interception || interception.status !== 'reserved') {
    if (interception?.status === 'dispatched') return { ...presentReturn(loadReturn(db, corporateReturn.id)), interception: interceptionOutput(interception), reused: true };
    throw conflict('NOT_ALLOWED', 'No active unexpired interception reserve exists', { returnId, status: interception?.status ?? null });
  }
  const billingEntries = settleReturnBilling(db, corporateReturn, actor, clockAt, 'local_interception');
  closeOriginalAndOpenLocalTracking(db, corporateReturn, input.trackingRef ?? `sim-local-${interception.candidateOrderRef}`, clockAt);
  run(db, 'UPDATE return_interception SET status = ?, updatedAt = ?, dispatchedAt = ? WHERE id = ?', 'dispatched', clockAt, clockAt, interception.id);
  run(db, 'UPDATE corporate_return SET postalAcceptanceStatus = ?, updatedAt = ? WHERE id = ?', 'local_dispatch', clockAt, corporateReturn.id);
  recordReturnEvent(db, corporateReturn.id, corporateReturn.postalAcceptanceStatus, 'local_dispatch', actor, 'local_dispatch_created', { interceptionId: interception.id, integrationMode: SIMULATED_POSTAL_MODE }, clockAt);
  const completed = completeReturn(db, corporateReturn, actor, clockAt, 'local_interception', billingEntries);
  return {
    ...presentReturn(completed),
    interception: interceptionOutput(get(db, 'SELECT * FROM return_interception WHERE id = ?', interception.id)),
    billingLines: billingEntries,
    physicalIntegration: { mode: SIMULATED_POSTAL_MODE, available: false, evidenceClass: 'synthetic' },
    reused: false
  };
}

export function releaseReturn(db, returnId, input, actor, clockAt) {
  exactFields(input, ['reason']);
  const corporateReturn = loadScopedReturn(db, returnId, actor, { write: true });
  requireString(input.reason, 'reason', 1, 500);
  if (corporateReturn.postalAcceptanceStatus === 'completed') return { ...presentReturn(corporateReturn), reused: true };
  const decision = get(db, 'SELECT * FROM merchant_decision WHERE returnId = ?', corporateReturn.id);
  const rejected = get(db, `SELECT * FROM return_interception WHERE returnId = ? AND status = 'rejected' ORDER BY createdAt DESC LIMIT 1`, corporateReturn.id);
  const active = get(db, `SELECT * FROM return_interception WHERE returnId = ? AND status IN ('candidate','reserved') ORDER BY createdAt DESC LIMIT 1`, corporateReturn.id);
  if (!decision || (decision.decision !== 'return_to_origin' && !rejected && !active)) {
    throw conflict('NOT_ALLOWED', 'Ordinary release requires a return-to-origin decision, expired reserve, or rejected interception fallback');
  }
  if (decision.decision === 'dispute_quarantine') throw conflict('NOT_ALLOWED', 'Quarantined return requires dispute resolution before release');
  if (active) {
    const expired = expireIfNeeded(db, active, clockAt);
    if (expired.status === 'reserved') throw conflict('NOT_ALLOWED', 'Active interception reserve must expire or be explicitly cancelled before release', { interceptionId: active.id, reserveExpiresAt: iso(active.reserveExpiresAt) });
    run(db, 'UPDATE return_interception SET status = ?, updatedAt = ? WHERE id = ?', 'released', clockAt, active.id);
  }
  const billingEntries = settleReturnBilling(db, corporateReturn, actor, clockAt, 'ordinary_return');
  const original = get(db, `SELECT * FROM return_tracking_link WHERE returnId = ? AND direction = 'original_reverse'`, corporateReturn.id);
  if (original) run(db, `UPDATE return_tracking_link SET status = 'closed', closedAt = ? WHERE id = ?`, clockAt, original.id);
  const completed = completeReturn(db, corporateReturn, actor, clockAt, 'ordinary_return', billingEntries);
  return {
    ...presentReturn(completed),
    billingLines: billingEntries,
    fallback: 'ordinary_return',
    physicalIntegration: { mode: SIMULATED_POSTAL_MODE, available: false, evidenceClass: 'synthetic' },
    reused: false
  };
}

export function createFlexibilityOffer(db, input, actor, clockAt) {
  exactFields(input, ['scenarioKey', 'locationId', 'slotId']);
  const key = scenarioKey(input.scenarioKey);
  const commercial = commercials(key);
  const location = assertLocationAccess(db, actor, input.locationId, { write: true });
  requireString(input.slotId, 'slotId', 1, 120);
  const slot = get(db, 'SELECT * FROM slot WHERE id = ?', input.slotId);
  if (!slot) throw notFound('Слот не найден');
  const branch = get(db, 'SELECT * FROM branch WHERE id = ?', location.branchId);
  if (slot.branchId !== location.branchId || !verifiedBranchAt(branch, slot.startAt)) throw conflict('OUT_OF_SCOPE_RATE', 'Слот не принадлежит авторизованной локации');
  if (!['business', 'both'].includes(slot.planScope)) throw conflict('OUT_OF_SCOPE_RATE', 'Слот не предназначен для Business');
  if (slot.cutoffAt <= clockAt) throw conflict('CUTOFF_PASSED', 'Flexibility offer cannot be created after cutoff');
  const occupancy = get(db, `SELECT COUNT(*) AS count FROM reservation WHERE slotId = ? AND status IN ('booked','served','operator_miss','seller_fault')`, slot.id).count;
  if (occupancy >= slot.capacity) throw conflict('CAPACITY_FULL', 'Слот заполнен');
  const book = scenarioPriceBook(db, key, clockAt);
  const id = randomId('flex');
  run(db, `INSERT INTO flexibility_offer(id, firmId, locationId, slotId, scenarioKey, priceVersion, status, creditAmountKop,
      qualifyingEventType, qualifyingEventRef, qualifyingEventAt, evidenceRef, createdAt, committedAt, settledAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, 'offered', ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, ?)`,
    id, actor.firmId, location.id, slot.id, key, book.version, commercial.flexibilityCreditKop, clockAt, clockAt);
  return flexibilityOfferOutput(get(db, 'SELECT * FROM flexibility_offer WHERE id = ?', id));
}

function flexibilityOfferOutput(row, extra = {}) {
  return {
    id: row.id,
    firmId: row.firmId,
    locationId: row.locationId,
    slotId: row.slotId,
    scenarioKey: row.scenarioKey,
    priceVersion: row.priceVersion,
    status: row.status,
    creditAmountKop: row.creditAmountKop,
    qualifyingEvent: row.qualifyingEventType ? {
      type: row.qualifyingEventType,
      ref: row.qualifyingEventRef,
      occurredAt: row.qualifyingEventAt === null ? null : iso(row.qualifyingEventAt),
      evidenceRef: row.evidenceRef
    } : null,
    createdAt: iso(row.createdAt),
    committedAt: row.committedAt === null ? null : iso(row.committedAt),
    settledAt: row.settledAt === null ? null : iso(row.settledAt),
    integrationMode: SIMULATED_POSTAL_MODE,
    evidenceClass: row.scenarioKey === BREAKTHROUGH_SCENARIO ? 'design' : 'synthetic',
    ...extra
  };
}

function validQualifyingEvent(event, clockAt) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return { valid: false, reasons: ['QUALIFYING_EVENT_MISSING'] };
  const reasons = [];
  if (!['route_consolidation', 'capacity_redistribution', 'cutoff_extension'].includes(event.type)) reasons.push('QUALIFYING_EVENT_TYPE_INVALID');
  const occurredAt = event.occurredAt === undefined ? null : parseIso(event.occurredAt, 'qualifyingEvent.occurredAt');
  if (occurredAt === null || occurredAt > clockAt || occurredAt < clockAt - 3 * DAY_MS) reasons.push('QUALIFYING_EVENT_TIME_INVALID');
  if (typeof event.ref !== 'string' || event.ref.length < 1 || event.ref.length > 160) reasons.push('QUALIFYING_EVENT_REF_INVALID');
  if (typeof event.evidenceRef !== 'string' || event.evidenceRef.length < 1 || event.evidenceRef.length > 240) reasons.push('QUALIFYING_EVENT_EVIDENCE_INVALID');
  return { valid: reasons.length === 0, reasons, occurredAt, event };
}

export function commitFlexibilityOffer(db, offerId, input, actor, clockAt) {
  exactFields(input, ['reservationId', 'qualifyingEvent']);
  requireCorporateWriter(actor);
  const offer = get(db, 'SELECT * FROM flexibility_offer WHERE id = ?', offerId);
  if (!offer || offer.firmId !== actor.firmId) throw notFound('Flexibility offer не найден');
  assertLocationAccess(db, actor, offer.locationId, { write: true });
  if (offer.status !== 'offered') return flexibilityOfferOutput(offer, { reused: true });
  requireString(input.reservationId, 'reservationId', 1, 120);
  const reservation = get(db, `SELECT * FROM reservation WHERE id = ? AND ownerId = ? AND plan = 'business' AND locationId = ?`, input.reservationId, actor.firmId, offer.locationId);
  if (!reservation) throw notFound('Business reservation вне tenant/location scope');
  if (reservation.slotId !== offer.slotId) throw conflict('CONFLICT', 'Reservation does not match the offered flexible slot');
  if (reservation.status !== 'booked') throw conflict('WINDOW_FINAL', 'Flexibility can commit only a live booked reservation', { status: reservation.status });
  const qualification = validQualifyingEvent(input.qualifyingEvent, clockAt);
  const commercial = commercials(offer.scenarioKey);
  const creditReasons = [...qualification.reasons];
  if (!commercial.commercialized || offer.creditAmountKop <= 0) creditReasons.push('SCENARIO_NOT_COMMERCIALIZED');

  let credit = null;
  let status = 'committed_no_credit';
  if (qualification.valid && creditReasons.length === 0) {
    const existingCredit = get(db, 'SELECT * FROM flexibility_credit WHERE offerId = ?', offer.id);
    if (!existingCredit) {
      const invoice = billingInvoice(db, actor.firmId, reservation.periodId);
      const creditId = randomId('flexcredit');
      run(db, `INSERT INTO flexibility_credit(id, offerId, reservationId, amountKop, status, periodId, createdAt)
        VALUES (?, ?, ?, ?, 'posted', ?, ?)`, creditId, offer.id, reservation.id, offer.creditAmountKop, reservation.periodId, clockAt);
      const entry = postInvoiceOperation(db, {
        invoice,
        locationId: offer.locationId,
        operationKind: 'flexibility_credit',
        signedAmountKop: -offer.creditAmountKop,
        sourceOperationType: 'flexibility_offer',
        sourceOperationId: offer.id,
        priceRowId: PRICE_ROWS.flexibilityCredit,
        priceVersion: offer.priceVersion,
        evidenceClass: commercial.evidenceClass,
        clockAt
      });
      credit = { id: creditId, amountKop: offer.creditAmountKop, status: 'posted', invoiceLine: billingLineOutput(entry) };
    }
    status = 'credit_settled';
  }

  run(db, `UPDATE flexibility_offer SET status = ?, qualifyingEventType = ?, qualifyingEventRef = ?, qualifyingEventAt = ?, evidenceRef = ?, committedAt = ?, settledAt = ?, updatedAt = ? WHERE id = ?`,
    status, qualification.valid ? qualification.event.type : null, qualification.valid ? qualification.event.ref : null, qualification.valid ? qualification.occurredAt : null,
    qualification.valid ? qualification.event.evidenceRef : null, clockAt, status === 'credit_settled' ? clockAt : null, clockAt, offer.id);
  return flexibilityOfferOutput(get(db, 'SELECT * FROM flexibility_offer WHERE id = ?', offer.id), {
    credit,
    creditRejectedReasons: creditReasons,
    selectionAloneEarnsNoCredit: true
  });
}

export function listCorporateReturns(db, actor, query = {}) {
  requireCorporateReader(actor);
  const limit = query.limit === undefined ? 50 : requireInt(Number(query.limit), 'limit', 1, 100);
  const offset = query.cursor === undefined || query.cursor === null || query.cursor === '' ? 0 : requireInt(Number(query.cursor), 'cursor', 0, Number.MAX_SAFE_INTEGER);
  const allowed = visibleLocationIds(db, actor);
  if (query.locationId) {
    if (!allowed.includes(query.locationId)) throw forbidden('Локация вне tenant scope');
  }
  const locations = query.locationId ? [query.locationId] : allowed;
  if (!locations.length) return { rows: [], nextCursor: null, totalVisible: 0 };
  const clauses = [`r.firmId = ?`, `r.locationId IN (${locations.map(() => '?').join(',')})`];
  const params = [actor.firmId, ...locations];
  if (query.status) {
    requireEnum(query.status, 'status', ['initiated', 'accepted', 'graded', 'local_hold', 'local_dispatch', 'ordinary_return', 'completed', 'quarantined', 'exception']);
    clauses.push('r.postalAcceptanceStatus = ?');
    params.push(query.status);
  }
  if (query.q) {
    requireString(query.q, 'q', 1, 120);
    clauses.push('(r.sourceRef LIKE ? OR r.orderRef LIKE ? OR r.sku LIKE ? OR r.itemIdentity LIKE ?)');
    const needle = `%${query.q}%`;
    params.push(needle, needle, needle, needle);
  }
  const rows = all(db, `SELECT r.* FROM corporate_return r WHERE ${clauses.join(' AND ')} ORDER BY r.updatedAt DESC, r.id DESC LIMIT ? OFFSET ?`, ...params, limit + 1, offset);
  const page = rows.slice(0, limit);
  return {
    rows: page.map((row) => {
      const grade = get(db, 'SELECT * FROM return_grade WHERE returnId = ?', row.id);
      const decision = get(db, 'SELECT * FROM merchant_decision WHERE returnId = ?', row.id);
      const interception = get(db, 'SELECT * FROM return_interception WHERE returnId = ? ORDER BY createdAt DESC LIMIT 1', row.id);
      const evidenceCount = get(db, 'SELECT COUNT(*) AS count FROM return_evidence WHERE returnId = ?', row.id).count;
      const history = all(db, 'SELECT * FROM return_status_event WHERE returnId = ? ORDER BY createdAt, rowid', row.id).map((event) => ({
        id: event.id,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
        actorId: event.actorId,
        reason: event.reason,
        details: JSON.parse(event.detailsJson),
        createdAt: iso(event.createdAt)
      }));
      return {
        ...presentReturn(row),
        grade: grade ? gradeOutput(grade) : null,
        merchantDecision: decision ? { id: decision.id, decision: decision.decision, reason: decision.reason, createdAt: iso(decision.createdAt) } : null,
        interception: interception ? interceptionOutput(interception) : null,
        evidenceCount,
        history
      };
    }),
    nextCursor: rows.length > limit ? String(offset + limit) : null,
    totalVisible: get(db, `SELECT COUNT(*) AS count FROM corporate_return r WHERE ${clauses.join(' AND ')}`, ...params).count
  };
}

export function corporateReconciliationView(db, actor, periodId = null) {
  requireCorporateReader(actor);
  if (!['firm_owner', 'firm_finance'].includes(actor.role)) throw forbidden('Corporate reconciliation доступен owner/finance');
  const invoices = all(db, `SELECT i.*, p.startAt, p.endAt FROM invoice i JOIN period p ON p.id = i.periodId
    WHERE i.firmId = ? AND (? IS NULL OR i.periodId = ?) ORDER BY p.startAt`, actor.firmId, periodId, periodId);
  if (periodId && !invoices.length) throw notFound('Period is outside finance scope');
  const invoiceIds = invoices.map((invoice) => invoice.id);
  const links = invoiceIds.length ? all(db, `SELECT l.*, i.status AS invoiceStatus, i.periodId FROM corporate_billing_link l JOIN invoice i ON i.id = l.invoiceId
    WHERE l.invoiceId IN (${invoiceIds.map(() => '?').join(',')}) ORDER BY l.createdAt, l.id`, ...invoiceIds) : [];
  const wrapperLines = invoiceIds.length ? all(db, `SELECT l.*, i.periodId FROM invoice_line l JOIN invoice i ON i.id = l.invoiceId
    WHERE l.invoiceId IN (${invoiceIds.map(() => '?').join(',')}) AND l.type = 'wrapper'`, ...invoiceIds) : [];
  const sum = (kind) => links.filter((row) => row.operationKind === kind).reduce((total, row) => total + row.amountKop, 0);
  const rows = links.map((row) => ({
    invoiceId: row.invoiceId,
    invoiceLineId: row.invoiceLineId,
    invoiceStatus: row.invoiceStatus,
    periodId: row.periodId,
    sourceOperationType: row.sourceOperationType,
    sourceOperationId: row.sourceOperationId,
    operationKind: row.operationKind,
    amountKop: row.amountKop,
    priceRowId: row.priceRowId,
    priceVersion: row.priceVersion,
    evidenceClass: row.evidenceClass,
    createdAt: iso(row.createdAt),
    immutableAfterIssue: true
  }));
  return {
    scenarioSeparation: {
      ordinaryPostalRevenueKop: sum('postal_service'),
      incrementalMembershipRevenueKop: wrapperLines.reduce((total, row) => total + row.amountKop, 0),
      incrementalCorporateServiceRevenueKop: sum('grading') + sum('interception'),
      flexibilityCreditsKop: sum('flexibility_credit'),
      settledOnly: true,
      hypotheticalRevenueIncluded: false
    },
    counts: { invoices: invoices.length, corporateBillingLines: links.length },
    rows
  };
}

export function corporateReconciliationCsv(view) {
  return csvRows([
    ['invoiceId', 'invoiceLineId', 'invoiceStatus', 'operationKind', 'sourceOperationType', 'sourceOperationId', 'amountKop', 'priceRowId', 'priceVersion', 'evidenceClass', 'createdAt'],
    ...view.rows.map((row) => [row.invoiceId, row.invoiceLineId, row.invoiceStatus, row.operationKind, row.sourceOperationType, row.sourceOperationId, row.amountKop, row.priceRowId, row.priceVersion, row.evidenceClass, row.createdAt])
  ]);
}

export function postBillingCorrection(db, input, actor, clockAt) {
  exactFields(input, ['originalInvoiceLineId', 'amountKop', 'kind', 'reason']);
  requireCorporateReader(actor);
  if (!['firm_owner', 'firm_finance'].includes(actor.role)) throw forbidden('Billing corrections доступны owner/finance');
  requireString(input.originalInvoiceLineId, 'originalInvoiceLineId', 1, 160);
  requireInt(input.amountKop, 'amountKop', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  if (input.amountKop === 0) throw badInput('Correction amount must be non-zero', { field: 'amountKop', rule: 'non_zero' });
  requireEnum(input.kind, 'kind', ['correction', 'reversal']);
  requireString(input.reason, 'reason', 1, 500);
  const originalLink = get(db, 'SELECT * FROM corporate_billing_link WHERE invoiceLineId = ?', input.originalInvoiceLineId);
  if (!originalLink) throw notFound('Corporate billing line не найдена');
  const originalInvoice = get(db, 'SELECT * FROM invoice WHERE id = ?', originalLink.invoiceId);
  if (!originalInvoice || originalInvoice.firmId !== actor.firmId) throw notFound('Corporate billing line не найдена');
  const context = currentBillingContext(db, actor.firmId, clockAt);
  const correctionOperationId = `${originalLink.sourceOperationId}:correction:${sha256(`${input.originalInvoiceLineId}:${input.amountKop}:${input.reason}`).slice(0, 16)}`;
  const entry = postInvoiceOperation(db, {
    invoice: context.invoice,
    locationId: null,
    operationKind: input.kind,
    signedAmountKop: input.amountKop,
    sourceOperationType: originalLink.sourceOperationType,
    sourceOperationId: correctionOperationId,
    priceRowId: originalLink.priceRowId,
    priceVersion: originalLink.priceVersion,
    evidenceClass: originalLink.evidenceClass,
    clockAt
  });
  return { ...billingLineOutput(entry), originalInvoiceLineId: input.originalInvoiceLineId, originalInvoiceImmutable: originalInvoice.status === 'issued', reason: input.reason };
}
