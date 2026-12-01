import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXTURE_CLOCK,
  startProduct,
  loginAs,
  newSession,
  idempotencyKey,
  businessQuoteInput,
  assertSuccess,
  assertError,
  assertInvoiceConservation,
  assertPaymentConservation,
  count,
  row
} from './harness.mjs';

const runtime = test;

const COLLECTION_SLOTS = ['slot-b01', 'slot-b04', 'slot-b07', 'slot-b10'];

async function seller(ctx) {
  return loginAs(ctx, 'seller-admin');
}

async function admin(ctx) {
  return loginAs(ctx, 'post-admin');
}

async function customQuote(ctx, options, session = null) {
  const actor = session ?? await seller(ctx);
  const catalog = await actor.catalog();
  const body = businessQuoteInput({ version: catalog.version, ...options });
  const result = await actor.quoteBusiness(body);
  return { actor, catalog, body, result };
}

async function subscribedBusiness(ctx, slotIds = ['slot-b01', 'slot-b04']) {
  const actor = await seller(ctx);
  const catalog = await actor.catalog();
  const body = businessQuoteInput({ version: catalog.version, slotIds });
  const quote = assertSuccess(await actor.quoteBusiness(body), 'business quote');
  const checkout = assertSuccess(await actor.checkout(quote.id), 'business checkout');
  return { actor, catalog, quote, checkout, ...checkout };
}

function firmPayments(ctx) {
  return row(ctx, `SELECT COUNT(*) AS count FROM payment p
    JOIN period pe ON pe.id = p.periodId
    JOIN subscription s ON s.id = pe.subscriptionId
    WHERE s.ownerId = 'firm-prospect'`).count;
}

const firmSubscriptions = (ctx) => count(ctx, 'subscription', "ownerId = 'firm-prospect'");
const firmInvoices = (ctx) => count(ctx, 'invoice', "firmId = 'firm-prospect'");
const firmReservations = (ctx) => count(ctx, 'reservation', "ownerId = 'firm-prospect'");

async function windowFor(actor, slotId) {
  const company = assertSuccess(await actor.raw('GET', '/api/company'), 'company');
  const window = company.windows.find((entry) => entry.slotId === slotId);
  assert.ok(window, `window for ${slotId} must exist`);
  return window;
}

async function resolve(adminSession, windowId, disposition, evidenceCode, actualAt = null) {
  return adminSession.raw('POST', `/api/windows/${windowId}/resolve`, {
    body: { disposition, actualAt, evidenceCode },
    key: idempotencyKey('resolve')
  });
}

runtime('[business] positive preset reproduces the 20-collection anchors', async (t) => {
  const ctx = await startProduct(t);
  const actor = await seller(ctx);
  const quote = assertSuccess(await actor.quoteBusiness({ preset: 'positive' }), 'positive preset');
  assert.deepEqual(
    {
      outcome: quote.outcome,
      fee: quote.feeKop,
      meter: quote.meterKop,
      total: quote.totalBeforeVatKop,
      buyer: quote.buyerNetKop,
      operator: quote.operatorNetKop,
      floor: quote.floorKop,
      ceiling: quote.ceilingKop,
      uncapped: quote.creditExposure.uncappedKop,
      expected: quote.creditExposure.expectedKop,
      worst: quote.creditExposure.worstKop,
      reserve: quote.creditExposure.reserveKop,
      posted: quote.creditExposure.postedKop,
      payback: quote.paybackPeriod,
      windows: quote.inputSummary.windows
    },
    {
      outcome: 'buy',
      fee: 180000,
      meter: 1840000,
      total: 2020000,
      buyer: 19615,
      operator: 133385,
      floor: 46615,
      ceiling: 199615,
      uncapped: 20000,
      expected: 19615,
      worst: 100000,
      reserve: 29423,
      posted: 0,
      payback: 1,
      windows: 20
    }
  );
});

runtime('[business] 10-item band uses 51000 and 31 items are stale', async (t) => {
  const ctx = await startProduct(t);
  const actor = await seller(ctx);
  const catalog = await actor.catalog();
  const ten = assertSuccess(await actor.quoteBusiness(businessQuoteInput({
    version: catalog.version,
    slotIds: ['slot-b01', 'slot-b04', 'slot-b07', 'slot-b10', 'slot-b13', 'slot-b16', 'slot-b19'],
    itemsPerWindow: 10
  })), '10-item quote');
  assert.equal(ten.meterKop, 357000);
  assert.equal(ten.outcome, 'buy');
  assert.ok(ten.priceRowIds.includes('row-collection-1-10'));

  const thirtyOne = assertSuccess(await actor.quoteBusiness(businessQuoteInput({
    version: catalog.version,
    slotIds: ['slot-b01'],
    itemsPerWindow: 31
  })), '31-item quote');
  assert.equal(thirtyOne.outcome, 'stale');
  assert.ok(thirtyOne.reasons.some((reason) => reason.code === 'OUT_OF_SCOPE_RATE'));

  const invalid = await actor.quoteBusiness(businessQuoteInput({ version: catalog.version, itemsPerWindow: 0 }));
  assertError(invalid, 400, 'INVALID_INPUT', 'zero items');
  const huge = await actor.quoteBusiness(businessQuoteInput({ version: catalog.version, itemsPerWindow: 1001 }));
  assertError(huge, 400, 'INVALID_INPUT', '1001 items');
});

runtime('[business] covered, unknown and low-value presets produce decline and conditional', async (t) => {
  const ctx = await startProduct(t);
  const actor = await seller(ctx);

  const covered = assertSuccess(await actor.quoteBusiness({ preset: 'covered' }), 'covered');
  assert.equal(covered.outcome, 'decline');
  assert.ok(covered.reasons.some((reason) => reason.code === 'EXISTING_EQUIVALENT'));

  const unknown = assertSuccess(await actor.quoteBusiness({ preset: 'unknown' }), 'unknown');
  assert.equal(unknown.outcome, 'conditional');
  assert.ok(unknown.reasons.some((reason) => ['RIGHTS_UNKNOWN', 'CAPACITY_UNKNOWN'].includes(reason.code)));

  const low = assertSuccess(await actor.quoteBusiness({ preset: 'lowvalue' }), 'low value');
  assert.equal(low.outcome, 'decline');
  assert.ok(low.reasons.some((reason) => ['VALUE_GATE', 'BUYER_NET_NONPOSITIVE'].includes(reason.code)));

  const catalog = await actor.catalog();
  const gate = assertSuccess(await actor.quoteBusiness(businessQuoteInput({
    version: catalog.version,
    slotIds: ['slot-b01'],
    savedMinutes: 119
  })), 'value gate');
  assert.equal(gate.outcome, 'decline');
  assert.ok(gate.reasons.some((reason) => reason.code === 'VALUE_GATE'));

  assertError(await actor.quoteBusiness(businessQuoteInput({ version: catalog.version, comparisonId: 'nope' })), 400, 'INVALID_INPUT', 'unknown comparator');
});

runtime('[gap] existing-equivalent comparator alone declines the quote', async (t) => {
  const ctx = await startProduct(t);
  const actor = await seller(ctx);
  const catalog = await actor.catalog();
  const quote = assertSuccess(await actor.quoteBusiness(businessQuoteInput({
    version: catalog.version,
    slotIds: ['slot-b01'],
    comparisonId: 'existing-equivalent'
  })), 'existing-equivalent comparator');
  assert.equal(quote.outcome, 'decline', 'a feasible equivalent bundled in an existing contract must decline');
  assert.ok(quote.reasons.some((reason) => reason.code === 'EXISTING_EQUIVALENT'));
});

runtime('[business] prior-day cutoff is strict at 18:00 Moscow', async (t) => {
  const before = await startProduct(t);
  const beforeActor = await seller(before);
  const beforeAdmin = await admin(before);
  assertSuccess(await beforeAdmin.advance('2026-11-30T14:59:59.000Z'), 'advance before cutoff');
  const beforeCatalog = await beforeActor.catalog();
  const beforeQuote = assertSuccess(await beforeActor.quoteBusiness(businessQuoteInput({
    version: beforeCatalog.version,
    slotIds: ['slot-b01']
  })), 'quote before cutoff');
  assert.equal(beforeQuote.outcome, 'buy');

  const at = await startProduct(t);
  const atActor = await seller(at);
  const atAdmin = await admin(at);
  assertSuccess(await atAdmin.advance('2026-11-30T15:00:00.000Z'), 'advance to cutoff');
  const atCatalog = await atActor.catalog();
  const atQuote = assertSuccess(await atActor.quoteBusiness(businessQuoteInput({
    version: atCatalog.version,
    slotIds: ['slot-b01']
  })), 'quote at cutoff');
  assert.equal(atQuote.outcome, 'stale');
  assert.ok(atQuote.reasons.some((reason) => reason.code === 'OUT_OF_SCOPE_RATE'));
});

runtime('[gap] a custom Business body without version is rejected, not replaced by the preset', async (t) => {
  const ctx = await startProduct(t);
  const actor = await seller(ctx);
  const body = businessQuoteInput({ slotIds: ['slot-b01'] });
  delete body.version;
  const result = await actor.quoteBusiness(body);
  assert.equal(result.status, 400, `a custom body without version must not silently become the 20-slot preset: ${result.status} ${result.text}`);
});

runtime('[business] checkout is atomic and a slot lost after quote produces no partial sale', async (t) => {
  const ctx = await startProduct(t);
  const { actor, checkout } = await subscribedBusiness(ctx, ['slot-b01', 'slot-b04']);
  assert.equal(checkout.chargedKop, 90000);
  assert.ok(checkout.invoiceId);
  assert.equal(firmSubscriptions(ctx), 1);
  assert.equal(firmPayments(ctx), 1);
  assert.equal(firmInvoices(ctx), 1);
  assert.equal(firmReservations(ctx), 2);
  const invoice = assertInvoiceConservation(ctx, checkout.invoiceId);
  assert.equal(invoice.invoice.status, 'draft');
  assert.equal(invoice.total, 90000);

  const catalog = await actor.catalog();
  const secondQuote = assertSuccess(await actor.quoteBusiness(businessQuoteInput({
    version: catalog.version,
    slotIds: ['slot-b01', 'slot-b04']
  })), 'second quote');
  const lost = await actor.checkout(secondQuote.id);
  assertError(lost, 409, 'STALE_QUOTE', 'slots lost before checkout');
  assert.equal(firmSubscriptions(ctx), 1);
  assert.equal(firmPayments(ctx), 1);
  assert.equal(firmInvoices(ctx), 1);
  assert.equal(firmReservations(ctx), 2);
});

runtime('[business] concurrent checkouts for the same slots create one lifecycle', async (t) => {
  const ctx = await startProduct(t);
  const actor = await seller(ctx);
  const catalog = await actor.catalog();
  const body = businessQuoteInput({ version: catalog.version, slotIds: ['slot-b01', 'slot-b04'] });
  const first = assertSuccess(await actor.quoteBusiness(body), 'first quote');
  const second = assertSuccess(await actor.quoteBusiness(body), 'second quote');
  const [left, right] = await Promise.all([
    actor.checkout(first.id, { key: idempotencyKey('checkout') }),
    actor.checkout(second.id, { key: idempotencyKey('checkout') })
  ]);
  assert.deepEqual([left.status, right.status].sort(), [201, 409]);
  const loser = left.status === 409 ? left : right;
  assert.equal(loser.json.error.code, 'STALE_QUOTE');
  assert.equal(firmSubscriptions(ctx), 1);
  assert.equal(firmPayments(ctx), 1);
  assert.equal(firmInvoices(ctx), 1);
  assert.equal(firmReservations(ctx), 2);
});

runtime('[business] exact win-a20 slice, replay and conflict', async (t) => {
  const ctx = await startProduct(t);
  const adminSession = await admin(ctx);
  const finance = await loginAs(ctx, 'seller-finance');
  const payload = { disposition: 'operator_miss', actualAt: null, evidenceCode: 'fixture_no_arrival' };
  const key = idempotencyKey('resolve');
  const resolved = await adminSession.raw('POST', '/api/windows/win-a20/resolve', { body: payload, key });
  assert.deepEqual(resolved.json.data, {
    id: 'win-a20',
    disposition: 'operator_miss',
    chargeKop: 0,
    credit: { id: 'credit-a20', amountKop: 50000, status: 'posted' },
    invoiceId: 'inv-nov',
    invoiceTotalKop: 1878000,
    remainingCredits: { period: 1, contractYear: 11 }
  });
  const invoice = assertSuccess(await finance.raw('GET', '/api/invoices/inv-nov'), 'invoice');
  assert.equal(invoice.status, 'draft');
  assert.equal(invoice.totalKop, 1878000);
  assert.equal(invoice.lines.length, 21);
  assert.equal(invoice.netDueKop, 1698000);
  assert.equal(invoice.simulatedPayoutKop, 0);
  assertInvoiceConservation(ctx, 'inv-nov');

  const report = assertSuccess(await finance.raw('GET', '/api/reports'), 'report');
  assert.deepEqual(report.counts, { windows: 20, returns: 1, credits: 1 });
  assert.equal(report.meteredKop, 1748000);
  assert.equal(report.creditsKop, -50000);

  const replay = await adminSession.raw('POST', '/api/windows/win-a20/resolve', { body: payload, key });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.json, resolved.json);
  const differentKey = await adminSession.raw('POST', '/api/windows/win-a20/resolve', { body: payload, key: idempotencyKey('resolve') });
  assert.equal(differentKey.status, 200);
  assert.deepEqual(differentKey.json.data, resolved.json.data);
  assert.equal(count(ctx, 'credit'), 1);
  assert.equal(row(ctx, "SELECT COUNT(*) AS count FROM invoice_line WHERE type = 'credit'").count, 1);

  const conflict = await resolve(adminSession, 'win-a20', 'served', 'fixture_served', '2026-11-27T07:10:00.000Z');
  assertError(conflict, 409, 'WINDOW_FINAL', 'conflicting finalized report');
  const wrongEvidence = await resolve(adminSession, 'win-a20', 'operator_miss', 'fixture_served', null);
  assertError(wrongEvidence, 400, 'INVALID_INPUT', 'evidence mismatch');
  const anonymous = await newSession(ctx);
  assertError(await anonymous.raw('POST', '/api/windows/win-a20/resolve', { body: payload, key: idempotencyKey('resolve') }), 401, 'UNAUTHORIZED', 'anonymous resolve');
});

runtime('[business] served window boundaries and operator-miss timing are enforced', async (t) => {
  const ctx = await startProduct(t);
  const { actor } = await subscribedBusiness(ctx, ['slot-b01', 'slot-b04']);
  const adminSession = await admin(ctx);
  const b01 = await windowFor(actor, 'slot-b01');
  const b04 = await windowFor(actor, 'slot-b04');

  assertSuccess(await adminSession.advance('2026-12-01T07:30:00.000Z'), 'advance into b01');
  assertError(await resolve(adminSession, b01.id, 'operator_miss', 'fixture_no_arrival'), 409, 'NOT_DUE', 'miss before end');
  assertError(await resolve(adminSession, b01.id, 'served', 'fixture_served', '2026-12-01T08:00:00.000Z'), 400, 'INVALID_INPUT', 'served at end');
  const served = await resolve(adminSession, b01.id, 'served', 'fixture_served', '2026-12-01T07:00:00.000Z');
  assertSuccess(served, 'served at start');
  assert.equal(served.json.data.chargeKop, 92000);

  assertSuccess(await adminSession.advance('2026-12-22T12:00:00.000Z'), 'advance past b04');
  const miss = await resolve(adminSession, b04.id, 'operator_miss', 'fixture_no_arrival');
  assertSuccess(miss, 'operator miss after end');
  assert.equal(miss.json.data.credit.amountKop, 50000);
  const invoice = assertSuccess(await actor.raw('GET', `/api/invoices/${served.json.data.invoiceId}`), 'invoice');
  assert.equal(invoice.totalKop, 132000);
  assert.equal(invoice.lines.filter((line) => line.type === 'meter').length, 1);
  assert.equal(invoice.lines.filter((line) => line.type === 'credit').length, 1);
  assertInvoiceConservation(ctx, served.json.data.invoiceId);
});

runtime('[business] two credits post per period, the third is cap-exhausted, outage is unbilled', async (t) => {
  const ctx = await startProduct(t);
  const { actor, checkout } = await subscribedBusiness(ctx, COLLECTION_SLOTS);
  const adminSession = await admin(ctx);
  assertSuccess(await adminSession.advance('2026-12-22T12:00:00.000Z'), 'advance past windows');

  const outcomes = [];
  for (const slotId of ['slot-b01', 'slot-b04', 'slot-b07']) {
    const window = await windowFor(actor, slotId);
    outcomes.push(assertSuccess(await resolve(adminSession, window.id, 'operator_miss', 'fixture_no_arrival'), `miss ${slotId}`));
  }
  assert.deepEqual(outcomes.map((entry) => entry.credit.status), ['posted', 'posted', 'cap_exhausted']);
  assert.deepEqual(outcomes.map((entry) => entry.credit.amountKop), [50000, 50000, 0]);
  assert.deepEqual(outcomes[2].remainingCredits, { period: 0, contractYear: 10 });

  const outageWindow = await windowFor(actor, 'slot-b10');
  const outage = assertSuccess(await resolve(adminSession, outageWindow.id, 'declared_outage', 'fixture_outage'), 'outage');
  assert.equal(outage.chargeKop, 0);
  assert.equal(outage.credit, null);

  const draft = assertSuccess(await actor.raw('GET', `/api/invoices/${checkout.invoiceId}`), 'draft invoice');
  assert.equal(draft.status, 'draft');
  assert.equal(draft.totalKop, -10000);
  assert.equal(draft.netDueKop, -100000);
  assert.equal(draft.simulatedPayoutKop, 0);
  assert.equal(draft.lines.length, 3);
  assertInvoiceConservation(ctx, checkout.invoiceId);

  assertSuccess(await adminSession.advance('2027-01-01T00:00:00.000Z'), 'close period');
  const issued = assertSuccess(await actor.raw('GET', `/api/invoices/${checkout.invoiceId}`), 'issued invoice');
  assert.equal(issued.status, 'issued');
  assert.equal(issued.totalKop, -10000);
  assert.equal(issued.netDueKop, -100000);
  assert.equal(issued.simulatedPayoutKop, 100000);
  assert.equal(issued.lines.length, 3);
  assertInvoiceConservation(ctx, checkout.invoiceId);
  const report = assertSuccess(await actor.raw('GET', `/api/reports?periodId=${checkout.periodId}`), 'report');
  assert.deepEqual(report.counts, { windows: 4, returns: 0, credits: 2 });
  assert.equal(report.meteredKop, 0);
  assert.equal(report.creditsKop, -100000);
});

runtime('[business] invoice waits for the last resolution and then issues in that transaction', async (t) => {
  const ctx = await startProduct(t);
  const { actor, checkout } = await subscribedBusiness(ctx, ['slot-b01', 'slot-b04']);
  const adminSession = await admin(ctx);
  const windows = {
    b01: await windowFor(actor, 'slot-b01'),
    b04: await windowFor(actor, 'slot-b04')
  };
  assertSuccess(await adminSession.advance('2026-12-22T12:00:00.000Z'), 'advance past windows');
  assertSuccess(await resolve(adminSession, windows.b01.id, 'served', 'fixture_served', '2026-12-01T07:10:00.000Z'), 'first served');
  assertSuccess(await adminSession.advance('2027-01-15T00:00:00.000Z'), 'close period with one unresolved');
  const draft = assertSuccess(await actor.raw('GET', `/api/invoices/${checkout.invoiceId}`), 'draft');
  assert.equal(draft.status, 'draft');
  assert.equal(draft.totalKop, 182000);

  const last = assertSuccess(await resolve(adminSession, windows.b04.id, 'served', 'fixture_served', '2026-12-04T06:10:00.000Z'), 'last served');
  assert.equal(last.invoiceTotalKop, 274000);
  const issued = assertSuccess(await actor.raw('GET', `/api/invoices/${checkout.invoiceId}`), 'issued');
  assert.equal(issued.status, 'issued');
  assert.equal(issued.totalKop, 274000);
  assert.equal(issued.lines.length, 3);
  assert.equal(issued.netDueKop, 184000);
  assertInvoiceConservation(ctx, checkout.invoiceId);
});

runtime('[business] closing the period races the last resolution without double issuance', async (t) => {
  const ctx = await startProduct(t);
  const { actor, checkout } = await subscribedBusiness(ctx, ['slot-b01', 'slot-b04']);
  const adminSession = await admin(ctx);
  const b01 = await windowFor(actor, 'slot-b01');
  const b04 = await windowFor(actor, 'slot-b04');
  assertSuccess(await adminSession.advance('2026-12-22T12:00:00.000Z'), 'advance past windows');
  assertSuccess(await resolve(adminSession, b01.id, 'served', 'fixture_served', '2026-12-01T07:10:00.000Z'), 'first served');

  const [close, lastResolve] = await Promise.all([
    adminSession.advance('2027-01-01T00:00:00.000Z', { key: idempotencyKey('clock') }),
    resolve(adminSession, b04.id, 'served', 'fixture_served', '2026-12-04T06:10:00.000Z')
  ]);
  assert.equal(close.status, 200);
  assert.equal(lastResolve.status, 200);
  const issued = assertSuccess(await actor.raw('GET', `/api/invoices/${checkout.invoiceId}`), 'issued');
  assert.equal(issued.status, 'issued');
  assert.equal(issued.totalKop, 274000);
  assert.equal(issued.lines.length, 3);
  assertInvoiceConservation(ctx, checkout.invoiceId);
  assert.equal(row(ctx, 'SELECT COUNT(*) AS count FROM invoice WHERE id = ?', checkout.invoiceId).count, 1);
});

runtime('[business] historical invoice prices stay frozen after a new price book', async (t) => {
  const ctx = await startProduct(t);
  const actor = await seller(ctx);
  const adminSession = await admin(ctx);
  const finance = await loginAs(ctx, 'seller-finance');
  const catalog = await actor.catalog();
  assertSuccess(await adminSession.raw('POST', '/api/admin/catalog', {
    body: { baseVersion: catalog.version, effectiveAt: FIXTURE_CLOCK, changes: [{ rowId: 'row-collection-11-30', amountKop: 100000, source: 'probe' }] },
    key: idempotencyKey('catalog')
  }), 'publish higher collection rate');

  const frozen = assertSuccess(await finance.raw('GET', '/api/invoices/inv-nov'), 'frozen invoice');
  assert.equal(frozen.totalKop, 1928000);
  assert.ok(frozen.lines.filter((line) => line.type === 'meter').every((line) => line.amountKop === 92000));

  const newCatalog = await actor.catalog();
  const quote = assertSuccess(await actor.quoteBusiness(businessQuoteInput({
    version: newCatalog.version,
    slotIds: COLLECTION_SLOTS
  })), 'new price quote');
  assert.equal(quote.meterKop, 400000);
  assert.ok(quote.priceRowIds.includes('row-collection-11-30'));
});

runtime('[gap] finance report reconciles wrapper, meter and credits without losing fees', async (t) => {
  const ctx = await startProduct(t);
  const { actor, checkout } = await subscribedBusiness(ctx, ['slot-b01', 'slot-b04', 'slot-b07']);
  const adminSession = await admin(ctx);
  assertSuccess(await adminSession.advance('2026-12-22T12:00:00.000Z'), 'advance past windows');
  const b01 = await windowFor(actor, 'slot-b01');
  const b04 = await windowFor(actor, 'slot-b04');
  const b07 = await windowFor(actor, 'slot-b07');
  assertSuccess(await resolve(adminSession, b01.id, 'served', 'fixture_served', '2026-12-01T07:10:00.000Z'), 'served b01');
  assertSuccess(await resolve(adminSession, b04.id, 'served', 'fixture_served', '2026-12-04T06:10:00.000Z'), 'served b04');
  assertSuccess(await resolve(adminSession, b07.id, 'operator_miss', 'fixture_no_arrival'), 'miss b07');

  const invoice = assertSuccess(await actor.raw('GET', `/api/invoices/${checkout.invoiceId}`), 'invoice');
  assert.equal(invoice.totalKop, 224000);
  assertInvoiceConservation(ctx, checkout.invoiceId);

  const report = assertSuccess(await actor.raw('GET', `/api/reports?periodId=${checkout.periodId}`), 'report');
  assert.deepEqual(report.counts, { windows: 3, returns: 0, credits: 1 });
  assert.equal(report.meteredKop, 184000);
  assert.equal(report.creditsKop, -50000);
  assert.equal(report.feesKop, 90000, 'the wrapper fee must be reported so the export reconciles to the invoice');
  assert.equal(report.feesKop + report.meteredKop + report.creditsKop, invoice.totalKop);

  const csv = await actor.raw('GET', `/api/reports?periodId=${checkout.periodId}&format=csv`);
  assert.equal(csv.status, 200);
  assert.ok(csv.text.startsWith('kind,reference,locationId,occurredAt,amountKop,status'));
  const dataLines = csv.text.split('\r\n').filter(Boolean).slice(1);
  assert.equal(dataLines.length, 5, 'three windows, one credit and the wrapper must appear in the CSV');
});

runtime('[business] changed terms require explicit renewal and renew only the wrapper', async (t) => {
  const ctx = await startProduct(t);
  const { actor, subscriptionId } = await subscribedBusiness(ctx, ['slot-b01']);
  const ops = await admin(ctx);
  const catalog = await actor.catalog();
  assertSuccess(await ops.raw('POST', '/api/admin/catalog', {
    body: { baseVersion: catalog.version, effectiveAt: '2026-12-25T00:00:00.000Z',
      changes: [{ rowId: 'row-collection-11-30', amountKop: 93000, source: 'renewal regression' }] },
    key: idempotencyKey('publish')
  }), 'publish next rate book');
  await ops.advance('2027-01-01T00:00:00.000Z');
  const terms = await actor.terms();
  const renewed = assertSuccess(await actor.raw('POST', `/api/sub/${subscriptionId}`, {
    body: { action: 'renew', length: null, termsVersion: terms }, key: idempotencyKey('renew')
  }), 'business renew');
  assert.equal(renewed.status, 'active');
  assert.equal(firmPayments(ctx), 2);
  assert.equal(firmInvoices(ctx), 2);
  assert.equal(firmReservations(ctx), 1);
  assertError(await actor.raw('POST', `/api/sub/${subscriptionId}`, {
    body: { action: 'withdraw', length: null, termsVersion: null }, key: idempotencyKey('withdraw')
  }), 409, 'NOT_DUE', 'business withdraw');
});

runtime('[business] global payment, allowance and invoice conservation holds after sales', async (t) => {
  const ctx = await startProduct(t);
  await subscribedBusiness(ctx, COLLECTION_SLOTS);
  const adminSession = await admin(ctx);
  assertSuccess(await adminSession.advance('2026-12-22T12:00:00.000Z'), 'advance');
  const sellerActor = await seller(ctx);
  for (const slotId of COLLECTION_SLOTS) {
    const window = await windowFor(sellerActor, slotId);
    assertSuccess(await resolve(adminSession, window.id, 'operator_miss', 'fixture_no_arrival'), `resolve ${slotId}`);
  }
  assertPaymentConservation(ctx);
});
