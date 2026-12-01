import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot, closeApp, login, request, startApp, PRODUCT_ROOT } from './harness.mjs';

test('product boots from its own tree and serves the shell plus the API', async (t) => {
  const booted = await boot();
  assert.equal(
    booted.mode,
    'native',
    `createApp() must start from the product source without a repair; observed startup failure: ${booted.detail}`,
  );
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const shell = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(shell.status, 200);
  assert.match(shell.headers.get('content-type') || '', /text\/html/);
  assert.match(shell.headers.get('content-security-policy') || '', /default-src 'self'/);
  const session = await login(port, 'employee-n');
  assert.equal(session.session.userId, 'u-employee-n');
  assert.equal(session.session.landing, '/today');
  assert.ok(session.session.capabilities.length > 0);
});

test('fresh temp database is seeded once and survives a restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2-persist-'));
  const dbFile = path.join(dir, 'balance.sqlite');
  const first = await startApp(t, { dbFile, keepDb: true });
  t.diagnostic(`startup mode: ${first.mode}`);
  const before = await login(first.port, 'poster-n');
  const invoicesBefore = await request(first.port, 'GET', '/accounts/P1/invoices', { cookie: before.cookie });
  assert.equal(invoicesBefore.status, 200);
  assert.equal(invoicesBefore.payload.data.total, 1);
  await closeApp(first.app);

  const second = await startApp(t, { dbFile, keepDb: true });
  const after = await login(second.port, 'poster-n');
  assert.equal(after.session.userId, before.session.userId, 'restart must not reseed users');
  const invoicesAfter = await request(second.port, 'GET', '/accounts/P1/invoices', { cookie: after.cookie });
  assert.equal(invoicesAfter.payload.data.total, 1);
  await closeApp(second.app);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('two disposable databases do not share business state', async (t) => {
  const a = await startApp(t);
  const b = await startApp(t);
  const poster = await login(a.port, 'poster-n');
  const posted = await request(a.port, 'POST', '/adjustments/p1-rev-01/post', {
    cookie: poster.cookie,
    csrf: poster.csrf,
    body: { operationId: 'iso-post', expectedVersion: 2, approvalId: 'ap-p1-rev-01', settlementEvidenceId: 'ev-p1-debit', documentLineKey: '1' },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.payload));
  const other = await login(b.port, 'poster-n');
  const invoice = await request(b.port, 'GET', '/invoices/inv-P1-202611', { cookie: other.cookie });
  assert.equal(invoice.payload.data.entries.filter((row) => row.id === 'en-p1-debit').length, 0);
  assert.ok(fs.existsSync(path.join(PRODUCT_ROOT, 'src', 'server.js')));
});
