import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, get, run } from '../src/db.js';
import { seedDatabase, PRICE_VERSION } from '../src/seed.js';
import { startProduct, loginAs, newSession, idempotencyKey, assertSuccess } from './independent/harness.mjs';

test('[g75] landing exposes demo access, FAQ, comparison and bounded tariff provenance', async (t) => {
  const ctx = await startProduct(t);
  const landingResponse = await ctx.fetch(`${ctx.base}/`);
  const html = await landingResponse.text();
  assert.ok(landingResponse.headers.get('content-security-policy')?.includes("default-src 'self'"));
  assert.equal(landingResponse.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(landingResponse.headers.get('x-frame-options'), 'DENY');
  assert.match(html, /<details class="member-logins demo-access" id="access" open>/);
  assert.match(html, /<section[^>]+id="faq"/);
  assert.match(html, /Частые вопросы/);
  assert.match(html, /Рассчитать и подписаться/);
  assert.match(html, /историческая тарифная строка/i);
  assert.doesNotMatch(html, /Публичный тариф на сбор установлен приказом/);
  const catalog = await (await ctx.fetch(`${ctx.base}/api/catalog`)).json();
  const homeFee = catalog.data.priceRows.find(row => row.id === 'row-home-fee');
  const collection = catalog.data.priceRows.find(row => row.id === 'row-collection-11-30');
  assert.doesNotMatch(homeFee.evidence, /courier collection/i);
  assert.equal(collection.assumptionClass, 'assumption');
  assert.match(collection.evidence, /applicability unverified/i);
  assert.match(collection.scope, /applicability unverified/i);
  assert.match(catalog.data.plans.find(plan => plan.id === 'business').meter, /historical fixture assumptions/i);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 't3-tariff-provenance-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const legacyPath = path.join(scratch, 'legacy.sqlite');
  let legacyDb = openDatabase(legacyPath);
  seedDatabase(legacyDb);
  run(legacyDb, "INSERT INTO quote(id, ownerKey, actorId, plan, version, createdAt, expiresAt, inputCanonical, inputHash, outputJson, outcome, consumedAt) VALUES ('legacy-quote','owner',NULL,'business',?,0,1,'{}','hash','{\"asIssued\":true}','buy',NULL)", PRICE_VERSION);
  const staleEvidence = 'Order 157-п dated 2026-06-10, effective 2026-06-25; Russian Post courier collection table; per collection excluding VAT; fixture coverage only. https://info.pochta.ru/support/corporate-services/courier-sbor';
  for (const id of ['row-collection-1-10', 'row-collection-11-30']) {
    run(legacyDb, 'UPDATE price_row SET source = ?, evidence = ?, assumptionClass = ?, scope = ? WHERE id = ?', staleEvidence, staleEvidence, 'verified', 'Prior-day contracted courier collection in covered fixture city, per collection excluding VAT.', id);
  }
  legacyDb.close();
  legacyDb = openDatabase(legacyPath);
  seedDatabase(legacyDb);
  const migrated = get(legacyDb, 'SELECT * FROM price_row WHERE id = ?', 'row-collection-11-30');
  assert.equal(migrated.assumptionClass, 'assumption');
  assert.match(migrated.evidence, /older indexed rendering showed 800/);
  assert.match(migrated.scope, /historical date applicability unverified/);
  assert.equal(get(legacyDb, 'SELECT outputJson FROM quote WHERE id = ?', 'legacy-quote').outputJson, '{"asIssued":true}');
  legacyDb.close();
});

test('[g75] account, admin and corporate copy explain lifecycle, liabilities and model loss', async (t) => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const quote = await home.quoteHome();
  await home.checkout(quote.json.data.quoteId);
  const account = (await home.raw('GET', '/account')).text;
  assert.match(account, /Шаг 1 — активируйте/);
  assert.match(account, /Шаг 2 — подтвердите/);
  assert.match(account, /Отключение продления отличается от возврата/);

  const admin = await loginAs(ctx, 'post-admin');
  const adminHtml = (await admin.raw('GET', '/admin')).text;
  for (const id of ['admin-economics','admin-household','admin-funnel','admin-catalog','admin-demo-controls']) {
    assert.match(adminHtml, new RegExp(`id="${id}"`));
    assert.match(adminHtml, new RegExp(`href="#${id}"`));
  }
  assert.match(adminHtml, /модельный реализованный вклад/);
  assert.match(adminHtml, /не является наблюдаемым денежным результатом/);
});

test('[g75] request transport returns structured 415 and 413 without mutations', async (t) => {
  const ctx = await startProduct(t);
  const session = await loginAs(ctx, 'home-demo');
  const init = await ctx.fetch(`${ctx.base}/api/catalog`);
  session.absorb(init);
  const baseHeaders = {
    cookie: session.cookieHeader(),
    'x-csrf-token': session.csrf,
    'idempotency-key': idempotencyKey('transport'),
    'content-type': 'text/plain'
  };
  const unsupported = await ctx.fetch(`${ctx.base}/api/quotes/home`, { method: 'POST', headers: baseHeaders, body: 'preset=spread' });
  assert.equal(unsupported.status, 415);
  assert.equal((await unsupported.json()).error.code, 'UNSUPPORTED_MEDIA_TYPE');

  const large = await ctx.fetch(`${ctx.base}/api/quotes/home`, { method: 'POST', headers: { ...baseHeaders, 'content-type': 'application/json', 'idempotency-key': idempotencyKey('large') }, body: JSON.stringify({ preset: 'x'.repeat(70000) }) });
  assert.equal(large.status, 413);
  assert.equal((await large.json()).error.code, 'REQUEST_TOO_LARGE');

  const after = await session.raw('POST', '/api/quotes/home', { body: { preset: 'spread' }, key: idempotencyKey('after') });
  assert.equal(after.status, 200);
  assert.equal(after.json.data.outcome, 'buy');
});


test('[g75] anonymous offer exposure is pseudonymous and outside ITT denominators', async (t) => {
  const ctx = await startProduct(t);
  const guest = await newSession(ctx);
  const first = await guest.raw('POST', '/api/telemetry', { body: { type: 'offer_rendered', subjectId: 'anonymous' }, key: idempotencyKey('anon-exposure') });
  assert.equal(first.status, 200);
  const second = await guest.raw('POST', '/api/telemetry', { body: { type: 'offer_rendered', subjectId: 'anonymous' }, key: idempotencyKey('anon-exposure-repeat') });
  assert.equal(second.status, 200);
  assert.equal(second.json.data.eventId, first.json.data.eventId);

  const admin = await loginAs(ctx, 'post-admin');
  const funnel = assertSuccess(await admin.raw('GET', '/api/admin/funnel?experiment=demo-census'), 'demo funnel');
  assert.equal(funnel.assigned, 4);
  assert.equal(funnel.exposed, 0);
  assert.equal(funnel.anonymousExposureSessions, 1);
  assert.equal(funnel.anonymousExposures, 1);
  const events = ctx.db.prepare("SELECT unitId, actorId, subjectId, type FROM event WHERE type = 'offer_rendered' AND source = 'demo'").all();
  const anonymous = events.filter((event) => event.subjectId?.startsWith('anon-'));
  assert.equal(anonymous.length, 1);
  assert.equal(anonymous[0].unitId, null);
  assert.equal(anonymous[0].actorId, null);
});


test('[g75] business no-windows state gives a recovery action', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  assertSuccess(await admin.advance('2026-12-01T00:00:00.000Z'));
  const seller = await loginAs(ctx, 'seller-admin');
  const html = (await seller.raw('GET', '/business/quote')).text;
  assert.match(html, /Свободных окон нет/);
  assert.match(html, /отдельную исходную ноябрьскую базу/);
  assert.match(html, /href="\/plans"/);
});

test('[g75] quote renderer contains dynamic plain-language outcome and tariff qualification', async () => {
  const source = await import('node:fs/promises').then(fs => fs.readFile('public/app.js', 'utf8'));
  assert.match(source, /Коротко:/);
  assert.match(source, /Инкрементальный вклад оператора/);
  assert.match(source, /один оплаченный месяц/);
  assert.match(source, /Источник календаря/);
  assert.match(source, /готовый пример/);
  assert.match(source, /историческая тарифная строка/);
  assert.doesNotMatch(source, /по приказу № 157-п от 10\.06\.2026/);
});


test('G7.5 household preset source label uses the actual clicked example', () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(source, /event\.submitter\?\.textContent\?\.trim\(\)/);
  assert.doesNotMatch(source, /form\.querySelector\(`\[value="\$\{body\.preset\}"\]`\)/);
  assert.match(source, /Период от начала расчёта/);
});


test('G7.5 finance wording, kopecks and no-windows cues stay aligned', () => {
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const pages = fs.readFileSync(new URL('../src/pages.js', import.meta.url), 'utf8');
  const technical = fs.readFileSync(new URL('../TECHNICAL.md', import.meta.url), 'utf8');
  assert.match(app, /minimumFractionDigits: 2, maximumFractionDigits: 2/);
  assert.match(app, /до затрат на привлечение и постоянных расходов/);
  assert.match(app, /CAC\/churn, если заданы/);
  assert.match(pages, /Перевод учебных часов не создаёт окна и не заменяет отсутствующий период/);
  assert.doesNotMatch(pages, /администратор может перевести учебные часы, после чего обновите страницу/);
  assert.match(technical, /before acquisition\/fixed costs/);
  assert.match(technical, /cacKop\/churnBp/);
  assert.match(technical, /status-independent/);
});
