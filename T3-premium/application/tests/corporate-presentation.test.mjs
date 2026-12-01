import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  startProduct,
  loginAs,
  idempotencyKey,
  businessQuoteInput,
  assertSuccess,
  assertError,
  row
} from './independent/harness.mjs';

const slotIds = Array.from({ length: 20 }, (_, i) => `slot-b${String(i + 1).padStart(2, '0')}`);

async function checkoutTwenty(ctx) {
  const owner = await loginAs(ctx, 'seller-admin');
  const catalog = await owner.catalog();
  const byBranch = Object.fromEntries(['branch-a', 'branch-b', 'branch-c'].map((branch) => [
    branch,
    catalog.fixtureSlots.filter((slot) => slot.branchId === branch && slotIds.includes(slot.id)).map((slot) => slot.id)
  ]));
  const body = {
    ...businessQuoteInput({ version: catalog.version }),
    locations: [
      { locationId: 'loc-a', slotIds: byBranch['branch-a'], itemsPerWindow: 15 },
      { locationId: 'loc-b', slotIds: byBranch['branch-b'], itemsPerWindow: 15 },
      { locationId: 'loc-c', slotIds: byBranch['branch-c'], itemsPerWindow: 15 }
    ]
  };
  assert.equal(body.locations.reduce((sum, location) => sum + location.slotIds.length, 0), 20);
  const quote = assertSuccess(await owner.quoteBusiness(body), 'twenty-window quote');
  assert.equal(quote.outcome, 'buy');
  assert.equal(quote.feeKop, 180000);
  assert.equal(quote.meterKop, 1840000);
  assert.equal(quote.creditExposure.expectedKop, 19615);
  const checkout = assertSuccess(await owner.checkout(quote.id), 'twenty-window checkout');
  return { owner, quote, checkout };
}

test('[corporate] owner sees actual membership state and pending bill-on-service estimate', async (t) => {
  const ctx = await startProduct(t);
  const { owner, checkout } = await checkoutTwenty(ctx);

  const company = (await owner.raw('GET', '/company')).text;
  assert.match(company, /Состояние членства/);
  assert.match(company, /<strong>Действует<\/strong>/);
  assert.match(company, /оплаченный период 01\.12\.2026/);
  assert.match(company, /Следующее запланированное продление · 01\.01\.2027/);
  assert.match(company, /не финализировано 20 окон/);

  const invoice = assertSuccess(await owner.raw('GET', `/api/invoices/${checkout.invoiceId}`), 'draft invoice api');
  assert.equal(invoice.unresolvedCount, 20);
  assert.equal(invoice.unresolvedEstimateKop, 1840000);
  assert.equal(invoice.netDueKop, 0);
  assert.equal(invoice.lines.filter((line) => line.type === 'meter').length, 0);

  const invoiceHtml = (await owner.raw('GET', `/company/invoice/${checkout.invoiceId}`)).text;
  assert.match(invoiceHtml, /Нефинализированные выезды/);
  assert.match(invoiceHtml, /20 окон уже забронированы/);
  assert.match(invoiceHtml, /не подлежат оплате до выполнения/);
  assert.match(invoiceHtml, /Условная оценка по применимому тарифу · 18\s400,00\s₽/);
});

test('[corporate] pause and cancellation state do not promise unsupported debits', async (t) => {
  const ctx = await startProduct(t);
  const { owner, checkout } = await checkoutTwenty(ctx);
  const admin = await loginAs(ctx, 'post-admin');
  assertSuccess(await admin.advance('2026-12-01T00:00:00.000Z'), 'advance into paid period');

  const paused = assertSuccess(await owner.raw('POST', `/api/sub/${checkout.subscriptionId}`, {
    body: { action: 'pause', length: 1, termsVersion: null }, key: idempotencyKey('pause')
  }), 'schedule pause');
  assert.equal(paused.status, 'active');
  const pausedHtml = (await owner.raw('GET', '/company')).text;
  assert.match(pausedHtml, /Пауза запланирована на 1 мес/);
  assert.doesNotMatch(pausedHtml, /Следующее запланированное продление/);

  const resumed = assertSuccess(await owner.raw('POST', `/api/sub/${checkout.subscriptionId}`, {
    body: { action: 'resume', length: null, termsVersion: null }, key: idempotencyKey('resume')
  }), 'resume');
  assert.equal(resumed.status, 'active');
  const canceled = assertSuccess(await owner.raw('POST', `/api/sub/${checkout.subscriptionId}`, {
    body: { action: 'cancel', length: null, termsVersion: null }, key: idempotencyKey('cancel')
  }), 'cancel renewal');
  assert.equal(canceled.status, 'active');
  const canceledHtml = (await owner.raw('GET', '/company')).text;
  assert.match(canceledHtml, /Продление отключено; списание не запланировано/);
  assert.match(canceledHtml, /Доступ действует до 01\.01\.2027/);
  assert.doesNotMatch(canceledHtml, /Следующее запланированное продление/);
});

test('[corporate] zero-pending renewal invoice is a control and operator remains scoped out', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const finance = await loginAs(ctx, 'seller-finance');
  assertSuccess(await admin.advance('2026-12-01T00:00:01.000Z'), 'renew ledger business period');
  const renewalInvoice = row(ctx, `SELECT i.id FROM invoice i JOIN period p ON p.id = i.periodId JOIN subscription s ON s.id = p.subscriptionId WHERE s.id = 'sub-ledger' ORDER BY p.ordinal DESC LIMIT 1`);
  assert.ok(renewalInvoice?.id);
  const invoice = assertSuccess(await finance.raw('GET', `/api/invoices/${renewalInvoice.id}`), 'zero-pending invoice');
  assert.equal(invoice.unresolvedCount, 0);
  assert.equal(invoice.unresolvedEstimateKop, 0);
  const html = (await finance.raw('GET', `/company/invoice/${renewalInvoice.id}`)).text;
  assert.match(html, /Нефинализированных выездов в этом периоде нет/);
  assert.doesNotMatch(html, /Условная оценка по применимому тарифу/);

  const operator = await loginAs(ctx, 'seller-dispatch');
  assertError(await operator.raw('GET', `/api/invoices/${renewalInvoice.id}`), 403, 'FORBIDDEN', 'operator invoice scope');
});

test('[corporate] default buyer residue is qualified as transfer and zero-credit control does not invent saving', async (t) => {
  const ctx = await startProduct(t);
  const { owner, quote } = await checkoutTwenty(ctx);
  assert.equal(quote.feeKop, 180000);
  assert.equal(quote.buyerNetKop, 19615);
  assert.equal(quote.creditExposure.expectedKop, quote.buyerNetKop);

  const catalog = await owner.catalog();
  const body = businessQuoteInput({ version: catalog.version, slotIds: ['slot-b01'], missBp: 0 });
  const zero = assertSuccess(await owner.quoteBusiness(body, { key: idempotencyKey('zero-credit') }), 'zero-credit quote');
  assert.equal(zero.creditExposure.expectedKop, 0);
  assert.equal(zero.buyerNetKop, 90000);
  assert.equal(zero.outcome, 'decline');

  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(source, /полностью компенсируют друг друга/);
  assert.match(source, /не независимую экономию/);
});
