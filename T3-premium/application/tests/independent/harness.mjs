import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { startTransport } from '../request-transport.mjs';


export const FIXTURE_CLOCK_MS = Date.parse('2026-11-27T07:05:00.000Z');
export const FIXTURE_CLOCK = new Date(FIXTURE_CLOCK_MS).toISOString();
export const HOME_DUE = '2026-12-27T07:05:00.000Z';
export const HOME_DUE_PLUS_7 = '2027-01-03T07:05:00.000Z';
export const HOME_DUE_PLUS_8 = '2027-01-03T07:05:00.001Z';
export const PRICE_VERSION = 'book-2026-11-demo';
export const TERMS_VERSION = 'terms-2026-11-demo';
export const BUSINESS_PERIOD_END = '2026-12-31T21:00:00.000Z';
export const CUTOFF_B01 = '2026-11-30T15:00:00.000Z';


let keySequence = 0;
export function idempotencyKey(prefix = 'key') {
  keySequence += 1;
  return `${prefix}-${process.pid}-${keySequence}-${Date.now().toString(36)}`.slice(0, 80);
}

const env = {
  ...await import('../../src/server.js'),
  seed: await import('../../src/seed.js'),
  model: await import('../../src/model.js'),
  util: await import('../../src/util.js'),
  dbModule: await import('../../src/db.js')
};

export async function productModule(name) {
  return env[name];
}

export async function startOnDb(t, dbPath) {
  const app = env.makeServer({ dbPath, port: 0 });
  const transport = await startTransport(app.server);
  let closed = false;
  const ctx = {
    ...transport,
    dbPath,
    db: app.db,
    server: app.server,
    env,
    async stop() {
      if (closed) return;
      closed = true;
      try { app.db.close(); } catch {}
      app.server.closeAllConnections();
      await transport.close();
    }
  };
  if (t) t.after(async () => { await ctx.stop(); });
  return ctx;
}

export async function startProduct(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-db-'));
  const dbPath = path.join(dir, 't3.sqlite');
  const ctx = await startOnDb(t, dbPath);
  ctx.dataDir = dir;
  if (t) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return ctx;
}

export async function attemptStartProduct() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-db-'));
  const dbPath = path.join(dir, 't3.sqlite');
  try {
    const ctx = await startOnDb(null, dbPath);
    return { ctx, dir, error: null };
  } catch (error) {
    return { ctx: null, dir, error };
  }
}

export class Session {
  constructor(ctx) {
    this.ctx = ctx;
    this.jar = new Map();
    this.csrf = null;
  }

  cookieHeader() {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  absorb(response) {
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(';')[0];
      const index = pair.indexOf('=');
      this.jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const csrf = this.jar.get('pp_csrf');
    if (csrf) this.csrf = decodeURIComponent(csrf);
  }

  async raw(method, route, { body, form, key, csrf, cookies, redirect, headers = {} } = {}) {
    const requestHeaders = {
      cookie: cookies ?? this.cookieHeader(),
      accept: 'application/json',
      ...headers
    };
    if (this.csrf && csrf !== null) requestHeaders['x-csrf-token'] = csrf ?? this.csrf;
    if (key) requestHeaders['idempotency-key'] = key;
    let payload;
    if (form !== undefined) {
      requestHeaders['content-type'] = 'application/x-www-form-urlencoded';
      payload = new URLSearchParams(form).toString();
    } else if (body !== undefined) {
      requestHeaders['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const response = await this.ctx.fetch(`${this.ctx.base}${route}`, { method, headers: requestHeaders, body: payload, redirect });
    this.absorb(response);
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, json, text, headers: response.headers };
  }

  async init() {
    const response = await this.ctx.fetch(`${this.ctx.base}/api/catalog`);
    this.absorb(response);
    await response.text();
    return this;
  }

  async login(fixtureKey, { key = idempotencyKey('login'), csrf = undefined } = {}) {
    const result = await this.raw('POST', '/api/login', { body: { fixtureKey }, key, csrf });
    if (result.status !== 200) {
      throw new Error(`login ${fixtureKey} failed: ${result.status} ${result.text}`);
    }
    return result.json.data;
  }

  async catalog() {
    return (await this.raw('GET', '/api/catalog')).json.data;
  }

  async terms() {
    return (await this.catalog()).termsVersion;
  }

  async quoteHome(preset = 'spread', { key = idempotencyKey('quote-home') } = {}) {
    const result = await this.raw('POST', '/api/quotes/home', { body: { preset }, key });
    return result;
  }

  async quoteBusiness(body, { key = idempotencyKey('quote-business') } = {}) {
    return this.raw('POST', '/api/quotes/business', { body, key });
  }

  async checkout(quoteId, { key = idempotencyKey('checkout'), termsVersion = null } = {}) {
    const terms = termsVersion ?? await this.terms();
    return this.raw('POST', '/api/checkout', { body: { quoteId, termsVersion: terms, acceptRecurring: true }, key });
  }

  async advance(to, { key = idempotencyKey('clock') } = {}) {
    return this.raw('POST', '/api/admin/clock', { body: { to }, key });
  }
}

export async function newSession(ctx) {
  return new Session(ctx).init();
}

export async function loginAs(ctx, fixtureKey) {
  const session = await newSession(ctx);
  await session.login(fixtureKey);
  return session;
}

export function homeSpreadJobs(mode = 'spread') {
  const jobs = [];
  for (let i = 1; i <= 8; i += 1) {
    jobs.push({
      jobRef: `parcel-${i}`,
      period: i,
      service: 'parcel',
      quantity: 1,
      priceRowId: i <= 6 ? 'row-postage-31311' : 'row-postage-51277',
      branchId: 'branch-a'
    });
  }
  const periods = mode === 'cluster' ? [2, 2, 2, 2] : [2, 5, 8, 11];
  periods.forEach((period, index) => {
    jobs.push({ jobRef: `storage-${index + 1}`, period, service: 'storage', quantity: 1, priceRowId: 'row-home-service-storage', branchId: 'branch-a' });
    jobs.push({ jobRef: `packaging-${index + 1}`, period, service: 'packaging', quantity: 1, priceRowId: 'row-home-service-packaging', branchId: 'branch-a' });
  });
  return jobs;
}

export function homeQuoteInput({ startAt = FIXTURE_CLOCK, mode = 'spread', avoided = 9500, months = 12, version = PRICE_VERSION } = {}) {
  const jobs = homeSpreadJobs(mode);
  const avoidedCostKopByJob = {};
  for (const job of jobs.filter((row) => row.service === 'storage')) avoidedCostKopByJob[job.jobRef] = avoided;
  return { version, startAt, months, jobs, comparatorId: 'ordinary-final-basket', avoidedCostKopByJob };
}

export function businessQuoteInput({ version = PRICE_VERSION, locationId = 'loc-a', slotIds = ['slot-b01'], itemsPerWindow = 15, existingContract = 'absent', savedMinutes = 120, hourlyCostKop = 90000, lossPerMissKop = 20000, missBp = 200, comparisonId = 'metered-business' } = {}) {
  return {
    version,
    locations: [{ locationId, slotIds, itemsPerWindow }],
    existingContract,
    savedMinutes,
    hourlyCostKop,
    lossPerMissKop,
    missBp,
    comparisonId
  };
}

export function assertSuccess(result, label = 'request') {
  assert.ok(result.status === 200 || result.status === 201, `${label}: expected 2xx, got ${result.status} ${result.text}`);
  assert.ok(result.json && result.json.data, `${label}: missing {data} envelope: ${result.text}`);
  return result.json.data;
}

export function assertError(result, status, code, label = 'request') {
  assert.equal(result.status, status, `${label}: expected ${status}, got ${result.status} ${result.text}`);
  assert.ok(result.json?.error, `${label}: missing error envelope: ${result.text}`);
  assert.equal(result.json.error.code, code, `${label}: expected code ${code}, got ${result.json.error.code}`);
  return result.json.error;
}

export function rows(ctx, sql, ...params) {
  return ctx.db.prepare(sql).all(...params);
}

export function row(ctx, sql, ...params) {
  return ctx.db.prepare(sql).get(...params);
}

export function count(ctx, table, where = '1 = 1', ...params) {
  return ctx.db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`).get(...params).count;
}

export function assertNoInternalLeak(result, label) {
  assert.notEqual(result.status, 500, `${label}: unhandled 500 ${result.text}`);
}

export function assertInvoiceConservation(ctx, invoiceId) {
  const invoice = row(ctx, 'SELECT * FROM invoice WHERE id = ?', invoiceId);
  assert.ok(invoice, `invoice ${invoiceId} must exist`);
  const lines = rows(ctx, 'SELECT * FROM invoice_line WHERE invoiceId = ?', invoiceId);
  const total = lines.reduce((sum, line) => sum + line.amountKop, 0);
  assert.equal(invoice.totalKop, total, `invoice ${invoiceId}: stored total must equal line sum`);
  const wrapperLines = lines.filter((line) => line.type === 'wrapper');
  assert.equal(wrapperLines.length, 1, `invoice ${invoiceId}: exactly one wrapper line`);
  assert.equal(wrapperLines[0].amountKop, invoice.wrapperPaidKop, `invoice ${invoiceId}: wrapper paid must match wrapper line`);
  if (invoice.status === 'issued') {
    assert.notEqual(invoice.issuedAt, null, `invoice ${invoiceId}: issued invoice needs issuedAt`);
    assert.equal(invoice.simulatedPayoutKop, Math.max(0, -(total - invoice.wrapperPaidKop)), `invoice ${invoiceId}: payout must equal negative net due`);
  } else {
    assert.equal(invoice.simulatedPayoutKop, 0, `invoice ${invoiceId}: payout only on issuance`);
  }
  const postedCredits = rows(ctx, 'SELECT * FROM credit WHERE periodId = ? AND status = ?', invoice.periodId, 'posted');
  const creditLines = lines.filter((line) => line.type === 'credit');
  assert.equal(creditLines.length, postedCredits.length, `invoice ${invoiceId}: one credit line per posted credit`);
  for (const credit of postedCredits) {
    const matches = creditLines.filter((line) => line.originId === credit.id && line.amountKop === -credit.amountKop);
    assert.equal(matches.length, 1, `invoice ${invoiceId}: credit ${credit.id} must have exactly one line`);
  }
  return { invoice, lines, total };
}

export function assertPaymentConservation(ctx) {
  const periods = rows(ctx, 'SELECT * FROM period');
  for (const period of periods) {
    const charges = rows(ctx, 'SELECT * FROM payment WHERE periodId = ? AND kind = ?', period.id, 'charge');
    const refunds = rows(ctx, 'SELECT * FROM payment WHERE periodId = ? AND kind = ?', period.id, 'refund');
    assert.ok(charges.length <= 1, `period ${period.id}: at most one charge`);
    assert.ok(refunds.length <= 1, `period ${period.id}: at most one refund`);
    if (charges[0]) assert.equal(charges[0].amountKop, period.feeKop, `period ${period.id}: charge equals fee`);
    if (refunds[0]) {
      assert.equal(refunds[0].amountKop, charges[0].amountKop, `period ${period.id}: refund equals charge`);
      assert.equal(refunds[0].originalPaymentId, charges[0].id, `period ${period.id}: refund points at charge`);
    }
  }
  const negative = rows(ctx, 'SELECT * FROM allowance WHERE remaining < 0');
  assert.equal(negative.length, 0, 'allowance remaining must never be negative');
  const invoices = rows(ctx, 'SELECT id FROM invoice');
  for (const invoice of invoices) assertInvoiceConservation(ctx, invoice.id);
  return { periods: periods.length };
}

export function outlierAmounts(ctx) {
  const invoice = row(ctx, 'SELECT COUNT(*) AS count FROM invoice WHERE ABS(totalKop) > 9007199254740991');
  const payment = row(ctx, 'SELECT COUNT(*) AS count FROM payment WHERE amountKop > 9007199254740991');
  return { invoices: invoice.count, payments: payment.count };
}

export function openReadOnly(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  return {
    all(sql, ...params) { return db.prepare(sql).all(...params); },
    get(sql, ...params) { return db.prepare(sql).get(...params); },
    close() { db.close(); }
  };
}
