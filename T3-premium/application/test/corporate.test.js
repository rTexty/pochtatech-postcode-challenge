import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXTURE_CLOCK,
  assertError,
  assertSuccess,
  count,
  idempotencyKey,
  loginAs,
  row,
  rows,
  startProduct
} from '../tests/independent/harness.mjs';
import { utcFromMoscow } from '../src/util.js';

const BREAKTHROUGH = 'breakthrough-2026-12-demo';
const ADJUDICATED = 'adjudicated-2026-11';
const REQUIRED_BY = '2026-11-28T07:05:00.000Z';

function intakeBody(sourceRef, overrides = {}) {
  return {
    scenarioKey: BREAKTHROUGH,
    locationId: 'loc-a',
    sourceRef,
    orderRef: `order-${sourceRef}`,
    sku: 'sku-coat',
    itemIdentity: 'coat-identity-1',
    quantity: 1,
    declaredCondition: 'unopened',
    declaredWeightGram: 1000,
    buyerRefundStatus: 'pending',
    postalServiceFeeKop: 50000,
    acceptanceEvidenceRef: `evidence-intake-${sourceRef}`,
    ...overrides
  };
}

function candidateOrder(overrides = {}) {
  return {
    orderRef: 'candidate-order-1',
    sku: 'sku-coat',
    itemIdentity: 'coat-identity-1',
    deliveryLocationId: 'loc-a',
    requiredBy: REQUIRED_BY,
    originalReturnCostKop: 72000,
    localFulfillmentCostKop: 4500,
    operatorCostKop: 7500,
    operatorAvoidedCostKop: 0,
    capacityUnits: 1,
    ...overrides
  };
}

async function corporatePost(session, route, body, label) {
  const result = await session.raw('POST', route, { body, key: idempotencyKey(label) });
  return assertSuccess(result, label);
}

async function intake(session, sourceRef, overrides = {}) {
  return corporatePost(session, '/api/v2/corporate/returns/intake', intakeBody(sourceRef, overrides), 'corporate-intake');
}

async function gradeAndHold(session, returnId) {
  await corporatePost(session, `/api/v2/corporate/returns/${returnId}/grade`, {
    grade: 'A',
    measuredWeightGram: 1000,
    declaredWeightGram: 1000,
    evidenceRefs: [`evidence-grade-${returnId}`],
    quarantine: false
  }, 'corporate-grade');
  await corporatePost(session, `/api/v2/corporate/returns/${returnId}/merchant-decision`, {
    decision: 'local_hold',
    reason: 'Seller authorized local resale hold'
  }, 'corporate-decision');
}

async function createHeldReturn(session, sourceRef, overrides = {}) {
  const created = await intake(session, sourceRef, overrides);
  await gradeAndHold(session, created.id);
  return created;
}

function billingKinds(lines) {
  return Object.fromEntries(lines.map((line) => [line.operationKind, line.amountKop]));
}

test('[corporate] persistent return lifecycle settles independent states and traceable billing lines', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'ledger-owner');
  const body = intakeBody('rma-lifecycle-1');
  const key = idempotencyKey('corporate-intake-replay');
  const first = await owner.raw('POST', '/api/v2/corporate/returns/intake', { body, key });
  const replay = await owner.raw('POST', '/api/v2/corporate/returns/intake', { body, key });
  assert.equal(first.status, 201, first.text);
  assert.equal(replay.status, 201, replay.text);
  assert.equal(replay.text, first.text, 'transport idempotency must replay the exact receipt');

  const created = assertSuccess(first, 'return intake');
  assert.equal(created.created, true);
  assert.equal(created.priceVersion, BREAKTHROUGH);
  assert.deepEqual(created.states, {
    postalAcceptance: 'accepted',
    merchantGoodsDecision: 'pending',
    buyerRefundExternal: 'pending',
    postalServiceBilling: 'unbilled'
  });
  assert.equal(created.integrationMode, 'simulated_postal_integration_unavailable');

  await gradeAndHold(owner, created.id);
  const interception = await corporatePost(owner, `/api/v2/corporate/returns/${created.id}/interception`, {
    candidateOrder: candidateOrder()
  }, 'corporate-interception');
  assert.equal(interception.status, 'reserved');
  assert.deepEqual(interception.failureReasons, []);
  assert.equal(interception.eligibility.capacity.limit, 30);
  assert.equal(interception.eligibility.capacity.required, 1);
  assert.equal(interception.merchantBenefitKop, 48500);
  assert.equal(interception.operatorContributionKop, 11500);

  const dispatched = await corporatePost(owner, `/api/v2/corporate/returns/${created.id}/dispatch`, {
    trackingRef: 'simulated-local-track-1'
  }, 'corporate-dispatch');
  assert.equal(dispatched.states.postalAcceptance, 'completed');
  assert.equal(dispatched.states.merchantGoodsDecision, 'local_hold');
  assert.equal(dispatched.states.buyerRefundExternal, 'pending', 'external buyer refund remains separate from postal billing');
  assert.equal(dispatched.states.postalServiceBilling, 'reconciled');
  assert.equal(dispatched.fulfillmentPath, 'local_interception');
  assert.equal(dispatched.physicalIntegration.mode, 'simulated_postal_integration_unavailable');
  assert.deepEqual(billingKinds(dispatched.billingLines), {
    postal_service: 50000,
    grading: 4500,
    interception: 19000
  });
  assert.ok(dispatched.billingLines.every((line) => line.immutableAfterIssue === true));

  const corporateLines = rows(ctx, `SELECT * FROM invoice_line WHERE invoiceId = 'inv-nov' AND originType LIKE 'corporate_%' ORDER BY originType`);
  assert.equal(corporateLines.length, 3);
  const distinctOrigins = new Set(corporateLines.map((line) => `${line.originType}:${line.originId}`));
  assert.equal(distinctOrigins.size, corporateLines.length, 'originType+originId deduplicates charges');
  assert.equal(count(ctx, 'corporate_billing_link', 'invoiceId = ?', 'inv-nov'), 3);
  assert.equal(row(ctx, `SELECT status FROM return_tracking_link WHERE returnId = ? AND direction = 'original_reverse'`, created.id).status, 'closed');
  assert.equal(row(ctx, `SELECT status FROM return_tracking_link WHERE returnId = ? AND direction = 'local_forward'`, created.id).status, 'simulated');
  assert.ok(count(ctx, 'return_status_event', 'returnId = ?', created.id) >= 5);
  assert.ok(count(ctx, 'return_evidence', 'returnId = ?', created.id) >= 4);

  const listed = assertSuccess(await owner.raw('GET', '/api/v2/corporate/returns?status=completed&q=rma-lifecycle-1'), 'return queue search');
  assert.equal(listed.totalVisible, 1);
  assert.equal(listed.rows[0].id, created.id);
  assert.equal(listed.rows[0].grade.grade, 'A');
  assert.equal(listed.rows[0].merchantDecision.decision, 'local_hold');
  assert.equal(listed.rows[0].interception.status, 'dispatched');
  assert.ok(listed.rows[0].history.length >= 5);
  assert.deepEqual(listed.rows[0].history[0].toStatus, 'initiated');
  assert.ok(listed.rows[0].history.some((event) => event.reason === 'service_completed_and_reconciled'));

  const reconciliation = assertSuccess(await owner.raw('GET', '/api/v2/corporate/billing/reconciliation?periodId=per-ledger-nov'), 'billing reconciliation');
  assert.equal(reconciliation.scenarioSeparation.ordinaryPostalRevenueKop, 50000);
  assert.equal(reconciliation.scenarioSeparation.incrementalCorporateServiceRevenueKop, 23500);
  assert.equal(reconciliation.scenarioSeparation.hypotheticalRevenueIncluded, false);
  assert.equal(reconciliation.rows.length, 3);
  assert.ok(reconciliation.rows.every((line) => line.priceVersion === BREAKTHROUGH && line.priceRowId));
  assert.equal(row(ctx, 'SELECT amountKop FROM price_row WHERE id = ? AND version = ?', 'row-corporate-grading-demo', BREAKTHROUGH).amountKop, 4500);
  assert.equal(row(ctx, 'SELECT amountKop FROM price_row WHERE id = ? AND version = ?', 'row-corporate-interception-demo', BREAKTHROUGH).amountKop, 19000);
  assert.equal(row(ctx, 'SELECT status FROM price_book WHERE version = ?', BREAKTHROUGH).status, 'pending');

  const csv = await owner.raw('GET', '/api/v2/corporate/billing/reconciliation?periodId=per-ledger-nov&format=csv');
  assert.equal(csv.status, 200, csv.text);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.text, /postal_service,500|postal_service/);
  assert.match(csv.text, /interception/);
});

test('[corporate] interception rejects machine-readable failures and ordinary fallback remains billable', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'ledger-owner');
  const created = await createHeldReturn(owner, 'rma-fallback-1');

  const rejected = await corporatePost(owner, `/api/v2/corporate/returns/${created.id}/interception`, {
    candidateOrder: candidateOrder({
      sku: 'sku-other',
      requiredBy: '2026-11-26T07:05:00.000Z',
      originalReturnCostKop: 50000,
      localFulfillmentCostKop: 49000,
      operatorCostKop: 25000,
      operatorAvoidedCostKop: 0
    })
  }, 'corporate-rejected-interception');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.fallback, 'ordinary_return');
  const codes = rejected.failureReasons.map((failure) => failure.code);
  assert.ok(codes.includes('SKU_MISMATCH'));
  assert.ok(codes.includes('TIME_LIMIT_INCOMPATIBLE'));
  assert.ok(codes.includes('ECONOMICS_NOT_POSITIVE'));
  assert.ok(codes.includes('OPERATOR_CONTRIBUTION_NOT_POSITIVE'));

  const released = await corporatePost(owner, `/api/v2/corporate/returns/${created.id}/release`, {
    reason: 'Interception ineligible; preserve ordinary reverse path'
  }, 'corporate-release');
  assert.equal(released.fulfillmentPath, 'ordinary_return');
  assert.equal(released.states.postalServiceBilling, 'reconciled');
  assert.equal(released.states.buyerRefundExternal, 'pending');
  assert.deepEqual(billingKinds(released.billingLines), { postal_service: 50000, grading: 4500 });
  assert.equal(count(ctx, 'corporate_billing_link', 'operationKind = ?', 'interception'), 0);

  const adjudicated = await createHeldReturn(owner, 'rma-adjudicated-1', { scenarioKey: ADJUDICATED });
  assert.equal(adjudicated.priceVersion, 'book-2026-11-demo');
  const demoRejected = await corporatePost(owner, `/api/v2/corporate/returns/${adjudicated.id}/interception`, {
    candidateOrder: candidateOrder()
  }, 'corporate-adjudicated-interception');
  assert.equal(demoRejected.status, 'rejected');
  assert.ok(demoRejected.failureReasons.some((failure) => failure.code === 'SCENARIO_NOT_COMMERCIALIZED'));
  const adjudicatedRelease = await corporatePost(owner, `/api/v2/corporate/returns/${adjudicated.id}/release`, {
    reason: 'Adjudicated scenario preserves ordinary postal path'
  }, 'corporate-adjudicated-release');
  assert.deepEqual(billingKinds(adjudicatedRelease.billingLines), { postal_service: 50000 });
  assert.ok(!adjudicatedRelease.billingLines.some((line) => ['grading', 'interception'].includes(line.operationKind)));
});

test('[corporate] local interception capacity is enforced instead of reporting unconditional success', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'ledger-owner');
  const created = await createHeldReturn(owner, 'rma-capacity-1', { quantity: 30 });
  const rejected = await corporatePost(owner, `/api/v2/corporate/returns/${created.id}/interception`, {
    candidateOrder: candidateOrder({ capacityUnits: 1 })
  }, 'corporate-capacity');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.fallback, 'ordinary_return');
  const capacityFailure = rejected.failureReasons.find((failure) => failure.code === 'CAPACITY_UNAVAILABLE');
  assert.ok(capacityFailure, JSON.stringify(rejected.failureReasons));
  assert.equal(capacityFailure.details.limit, 30);
  assert.equal(capacityFailure.details.remaining, 0);
});

test('[corporate] weight discrepancy quarantines exceptions and blocks resale/release until dispute resolution', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'ledger-owner');
  const created = await intake(owner, 'rma-quarantine-1');
  const grade = await corporatePost(owner, `/api/v2/corporate/returns/${created.id}/grade`, {
    grade: 'C',
    measuredWeightGram: 1150,
    declaredWeightGram: 1000,
    evidenceRefs: ['evidence-weight-discrepancy-1'],
    quarantine: false,
    weightDiscrepancyQuarantineThresholdGram: 100
  }, 'corporate-quarantine-grade');
  assert.equal(grade.quarantined, true);
  assert.equal(grade.discrepancyGram, 150);

  const conflictingGrade = await owner.raw('POST', `/api/v2/corporate/returns/${created.id}/grade`, {
    body: { grade: 'A', measuredWeightGram: 1000, declaredWeightGram: 1000, evidenceRefs: ['evidence-weight-discrepancy-1'], quarantine: false },
    key: idempotencyKey('corporate-grade-conflict')
  });
  assertError(conflictingGrade, 409, 'CONFLICT', 'immutable grade conflict');

  const localHold = await owner.raw('POST', `/api/v2/corporate/returns/${created.id}/merchant-decision`, {
    body: { decision: 'local_hold', reason: 'attempt resale of quarantined item' },
    key: idempotencyKey('quarantine-local-hold')
  });
  assertError(localHold, 409, 'NOT_ALLOWED', 'quarantined local hold');
  const dispute = await corporatePost(owner, `/api/v2/corporate/returns/${created.id}/merchant-decision`, {
    decision: 'dispute_quarantine',
    reason: 'Weight discrepancy requires seller dispute review'
  }, 'quarantine-dispute');
  assert.equal(dispute.decision, 'dispute_quarantine');
  const release = await owner.raw('POST', `/api/v2/corporate/returns/${created.id}/release`, {
    body: { reason: 'attempt ordinary release during dispute' },
    key: idempotencyKey('quarantine-release')
  });
  assertError(release, 409, 'NOT_ALLOWED', 'quarantined release');
  const queued = assertSuccess(await owner.raw('GET', '/api/v2/corporate/returns?status=quarantined&q=rma-quarantine-1'), 'quarantine queue');
  assert.equal(queued.totalVisible, 1);
  assert.equal(queued.rows[0].grade.quarantined, true);
});

test('[corporate] RBAC and tenant isolation protect returns while finance retains read-only reconciliation', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'ledger-owner');
  const created = await intake(owner, 'rma-security-1');

  const finance = await loginAs(ctx, 'seller-finance');
  assertError(await finance.raw('POST', `/api/v2/corporate/returns/${created.id}/grade`, {
    body: { grade: 'A', measuredWeightGram: 1000, declaredWeightGram: 1000, evidenceRefs: ['finance-forbidden'], quarantine: false },
    key: idempotencyKey('finance-grade')
  }), 403, 'FORBIDDEN', 'finance mutation');
  const reconciliation = assertSuccess(await finance.raw('GET', '/api/v2/corporate/billing/reconciliation'), 'finance reconciliation read');
  assert.equal(reconciliation.scenarioSeparation.settledOnly, true);

  const foreignOwner = await loginAs(ctx, 'seller-admin');
  assertError(await foreignOwner.raw('POST', `/api/v2/corporate/returns/${created.id}/grade`, {
    body: { grade: 'A', measuredWeightGram: 1000, declaredWeightGram: 1000, evidenceRefs: ['foreign-forbidden'], quarantine: false },
    key: idempotencyKey('foreign-grade')
  }), 404, 'NOT_FOUND', 'foreign tenant mutation');

  const operator = await loginAs(ctx, 'seller-dispatch');
  assertError(await operator.raw('POST', '/api/v2/corporate/returns/intake', {
    body: intakeBody('rma-operator-out-of-scope', { locationId: 'loc-b' }),
    key: idempotencyKey('operator-intake')
  }), 403, 'FORBIDDEN', 'operator outside scoped location');
  assertError(await operator.raw('GET', '/api/v2/corporate/returns?locationId=loc-b'), 403, 'FORBIDDEN', 'operator queue outside scoped location');
  const visible = assertSuccess(await operator.raw('GET', '/api/v2/corporate/returns?q=rma-security-1'), 'operator scoped queue');
  assert.equal(visible.totalVisible, 1);
});

function addFlexSlot(ctx, slotId, hour) {
  ctx.db.prepare('INSERT INTO slot(id, branchId, startAt, endAt, capacity, planScope, cutoffAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(slotId, 'branch-a', utcFromMoscow(2026, 11, 30, hour), utcFromMoscow(2026, 11, 30, hour + 1), 1, 'business', utcFromMoscow(2026, 11, 29, 18));
}

async function bookFlexWindow(owner, slotId, jobRef) {
  return corporatePost(owner, '/api/windows', {
    slotId,
    locationId: 'loc-a',
    parcelId: null,
    jobRef,
    items: 15,
    acceptOverage: false
  }, 'business-window');
}

test('[corporate] flexibility credits settle only for qualifying operational events, never selection alone', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'ledger-owner');
  ['slot-flex-none', 'slot-flex-qualified', 'slot-flex-adjudicated'].forEach((slotId, index) => addFlexSlot(ctx, slotId, 9 + index * 2));

  const noEventOffer = await corporatePost(owner, '/api/v2/corporate/flexibility/offers', {
    scenarioKey: BREAKTHROUGH,
    locationId: 'loc-a',
    slotId: 'slot-flex-none'
  }, 'flex-offer-none');
  const qualifiedOffer = await corporatePost(owner, '/api/v2/corporate/flexibility/offers', {
    scenarioKey: BREAKTHROUGH,
    locationId: 'loc-a',
    slotId: 'slot-flex-qualified'
  }, 'flex-offer-qualified');
  const adjudicatedOffer = await corporatePost(owner, '/api/v2/corporate/flexibility/offers', {
    scenarioKey: ADJUDICATED,
    locationId: 'loc-a',
    slotId: 'slot-flex-adjudicated'
  }, 'flex-offer-adjudicated');
  assert.equal(noEventOffer.creditAmountKop, 12000);
  assert.equal(adjudicatedOffer.creditAmountKop, 0);

  const noEventWindow = await bookFlexWindow(owner, 'slot-flex-none', 'flex-job-none');
  const qualifiedWindow = await bookFlexWindow(owner, 'slot-flex-qualified', 'flex-job-qualified');
  const adjudicatedWindow = await bookFlexWindow(owner, 'slot-flex-adjudicated', 'flex-job-adjudicated');

  const selectionOnly = await corporatePost(owner, `/api/v2/corporate/flexibility/offers/${noEventOffer.id}/commit`, {
    reservationId: noEventWindow.id,
    qualifyingEvent: null
  }, 'flex-commit-none');
  assert.equal(selectionOnly.status, 'committed_no_credit');
  assert.equal(selectionOnly.credit, null);
  assert.ok(selectionOnly.creditRejectedReasons.includes('QUALIFYING_EVENT_MISSING'));
  assert.equal(selectionOnly.selectionAloneEarnsNoCredit, true);

  const qualified = await corporatePost(owner, `/api/v2/corporate/flexibility/offers/${qualifiedOffer.id}/commit`, {
    reservationId: qualifiedWindow.id,
    qualifyingEvent: {
      type: 'route_consolidation',
      ref: 'route-ops-event-1',
      occurredAt: FIXTURE_CLOCK,
      evidenceRef: 'evidence-route-consolidation-1'
    }
  }, 'flex-commit-qualified');
  assert.equal(qualified.status, 'credit_settled');
  assert.equal(qualified.credit.amountKop, 12000);
  assert.equal(qualified.credit.invoiceLine.amountKop, -12000);
  assert.equal(qualified.credit.invoiceLine.operationKind, 'flexibility_credit');

  const adjudicated = await corporatePost(owner, `/api/v2/corporate/flexibility/offers/${adjudicatedOffer.id}/commit`, {
    reservationId: adjudicatedWindow.id,
    qualifyingEvent: {
      type: 'route_consolidation',
      ref: 'route-ops-event-2',
      occurredAt: FIXTURE_CLOCK,
      evidenceRef: 'evidence-route-consolidation-2'
    }
  }, 'flex-commit-adjudicated');
  assert.equal(adjudicated.status, 'committed_no_credit');
  assert.ok(adjudicated.creditRejectedReasons.includes('SCENARIO_NOT_COMMERCIALIZED'));

  assert.equal(count(ctx, 'flexibility_credit'), 1);
  const creditLines = rows(ctx, `SELECT * FROM invoice_line WHERE originType = 'corporate_flexibility_credit'`);
  assert.equal(creditLines.length, 1);
  assert.equal(creditLines[0].amountKop, -12000);
  const reconciliation = assertSuccess(await owner.raw('GET', '/api/v2/corporate/billing/reconciliation?periodId=per-ledger-nov'), 'flex reconciliation');
  assert.equal(reconciliation.scenarioSeparation.flexibilityCreditsKop, -12000);
});

test('[corporate] issued invoice lines remain immutable and corrections post as new traceable lines', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'ledger-owner');
  const admin = await loginAs(ctx, 'post-admin');
  const created = await createHeldReturn(owner, 'rma-immutable-1');
  await corporatePost(owner, `/api/v2/corporate/returns/${created.id}/interception`, {
    candidateOrder: candidateOrder()
  }, 'immutable-interception');
  const dispatched = await corporatePost(owner, `/api/v2/corporate/returns/${created.id}/dispatch`, {
    trackingRef: 'immutable-local-track'
  }, 'immutable-dispatch');
  const postalLine = dispatched.billingLines.find((line) => line.operationKind === 'postal_service');
  assert.ok(postalLine);

  const resolved = await admin.raw('POST', '/api/windows/win-a20/resolve', {
    body: { disposition: 'served', actualAt: '2026-11-27T06:30:00.000Z', evidenceCode: 'fixture_served' },
    key: idempotencyKey('close-win-a20')
  });
  assert.equal(resolved.status, 200, resolved.text);
  const advanced = await admin.advance('2026-12-01T00:00:01.000Z');
  assert.equal(advanced.status, 200, advanced.text);
  assert.equal(row(ctx, 'SELECT status FROM invoice WHERE id = ?', 'inv-nov').status, 'issued');
  const before = rows(ctx, 'SELECT id, amountKop, originType, originId, priceRowId FROM invoice_line WHERE invoiceId = ? ORDER BY id', 'inv-nov');
  assert.ok(before.some((line) => line.id === postalLine.invoiceLineId));

  const correction = await corporatePost(owner, '/api/v2/corporate/billing/corrections', {
    originalInvoiceLineId: postalLine.invoiceLineId,
    amountKop: -5000,
    kind: 'correction',
    reason: 'Weight evidence correction after invoice issue'
  }, 'billing-correction');
  assert.equal(correction.originalInvoiceImmutable, true);
  assert.notEqual(correction.invoiceId, 'inv-nov');
  assert.equal(correction.amountKop, -5000);
  assert.equal(correction.operationKind, 'correction');
  assert.equal(row(ctx, 'SELECT type FROM invoice_line WHERE id = ?', correction.invoiceLineId).type, 'credit');

  const after = rows(ctx, 'SELECT id, amountKop, originType, originId, priceRowId FROM invoice_line WHERE invoiceId = ? ORDER BY id', 'inv-nov');
  assert.deepEqual(after, before, 'issued invoice lines must not be mutated in place');
  assert.throws(
    () => ctx.db.prepare('UPDATE invoice_line SET amountKop = amountKop + 1 WHERE id = ?').run(postalLine.invoiceLineId),
    /Issued invoice lines are immutable/
  );
  const link = row(ctx, 'SELECT * FROM corporate_billing_link WHERE invoiceLineId = ?', correction.invoiceLineId);
  assert.equal(link.operationKind, 'correction');
  assert.equal(link.amountKop, -5000);
  assert.equal(link.priceVersion, BREAKTHROUGH);
  const reconciliation = assertSuccess(await owner.raw('GET', '/api/v2/corporate/billing/reconciliation'), 'correction reconciliation');
  assert.ok(reconciliation.rows.some((line) => line.operationKind === 'correction' && line.amountKop === -5000));
});

test('[shared regression] adjudicated Home checkout charges 29 RUB once and refresh preserves activated rights', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const quote = assertSuccess(await home.quoteHome('spread'), 'home quote');
  assert.equal(quote.version, 'book-2026-11-demo');
  assert.equal(quote.periods[0].feeKop, 2900);

  const key = idempotencyKey('home-shared-checkout');
  const first = assertSuccess(await home.checkout(quote.id, { key }), 'home checkout');
  const replay = assertSuccess(await home.checkout(quote.id, { key }), 'home checkout replay');
  assert.deepEqual(replay, first);
  assert.equal(first.chargedKop, 2900);
  assert.equal(first.status, 'active');

  const viewOne = assertSuccess(await home.raw('GET', '/api/home'), 'home rights first refresh');
  const viewTwo = assertSuccess(await home.raw('GET', '/api/home'), 'home rights second refresh');
  assert.equal(viewTwo.subscription.status, 'active');
  assert.equal(viewTwo.period.feeKop, 2900);
  assert.deepEqual(viewTwo.allowances.map((allowance) => `${allowance.kind}:${allowance.remaining}`).sort(), viewOne.allowances.map((allowance) => `${allowance.kind}:${allowance.remaining}`).sort());
  assert.equal(viewTwo.payments.filter((payment) => payment.kind === 'charge' && payment.amountKop === 2900).length, 1);
  assert.equal(count(ctx, 'subscription', "ownerId = 'hh-demo'"), 1);
});
