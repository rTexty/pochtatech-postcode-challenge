import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { startProduct } from '../../tests/independent/harness.mjs';

const out = resolve(process.argv[2] ?? 'ui-journey-evidence');
mkdirSync(out, { recursive: true });
assert.equal(process.env.PAYMENT_PROVIDER, 'simulated');
assert.equal(process.env.PAYMENT_MODE, 'offline_simulation');
assert.notEqual(process.env.T3_DIRECT_TRANSPORT, '1');
const run = await startProduct(null);
const evidence = { port: Number(new URL(run.base).port), mode: process.env.PAYMENT_MODE, checks: {}, browserErrors: [], externalRequests: [] };
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const path = (route) => `${run.base}/ecosystem/index.html#/${route}`;
const db = (sql, ...args) => run.db.prepare(sql).get(...args);
const post = (route) => (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === route;
const consumer = '/api/v2/consumer';
const corporate = '/api/v2/corporate';
let browser;

try {
  // Exercise real export with a non-ASCII ledger reference.
  run.db.prepare("UPDATE return_job SET id = ? WHERE id = 'ret-seed-1'").run('возврат-учебный');
  browser = await chromium.launch({ executablePath: process.env.E5_CHROMIUM });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'ru-RU', acceptDownloads: true });
  await context.route('**/*', (route) => {
    if (route.request().url().startsWith(run.base + '/')) return route.continue();
    evidence.externalRequests.push(route.request().url());
    return route.abort();
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const watch = (tab) => {
    tab.on('pageerror', (e) => evidence.browserErrors.push(e.message));
    tab.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) evidence.browserErrors.push(m.text()); });
    return tab;
  };
  context.on('page', watch);
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const goto = (route) => page.goto(path(route), { waitUntil: 'networkidle' });
  const click = (name, scope = page) => scope.getByRole('button', { name, exact: true }).click();
  const fill = async (inputs, scope = page) => {
    for (const [label, value] of Object.entries(inputs)) await scope.getByLabel(label, { exact: true }).fill(String(value));
  };
  const login = async (key) => {
    await goto('login');
    const response = page.waitForResponse(post('/api/login'));
    await click('Войти', page.locator('article').filter({ hasText: key }));
    assert.equal((await response).status(), 200);
    await page.waitForURL((url) => url.hash !== '#/login');
  };
  const save = async (route, button, scope = page) => {
    const [response] = await Promise.all([page.waitForResponse(post(route)), click(button, scope)]);
    const body = await response.json();
    assert.ok(response.ok(), `${route} ${response.status()} ${JSON.stringify(body.error)}`);
    return body.data;
  };
  const text = (message, scope = page) => scope.getByText(message, { exact: false }).first().waitFor();
  const check = async (name, fn) => {
    try {
      evidence.checks[name] = { ...await fn(), result: 'pass' };
      console.log('PASS', name);
    } catch (error) {
      evidence.checks[name] = { result: 'fail', error: error.message };
      console.log('FAIL', name, error.message);
      await page.screenshot({ path: resolve(out, `failure-${name}.png`) }).catch(() => {});
    }
  };

  const index = await goto('login');
  evidence.csp = index.headers()['content-security-policy'];
  assert.match(evidence.csp, /script-src 'self'/);
  await check('01-family', async () => {
    await login('home-demo');
    await goto('family');
    await fill({ 'Имя близкого': 'Демо-приглашённый' });
    const invited = await save(`${consumer}/family/invitations`, 'Создать приглашение');
    await text(invited.inviteToken);
    await login('home-guest');
    await goto('family');
    await fill({ 'Код приглашения': invited.inviteToken });
    await page.getByLabel('Поручения', { exact: true }).check();
    await save(`${consumer}/family/invitations/accept`, 'Принять приглашение');
    assert.equal(db('SELECT status FROM family_member WHERE id=?', invited.member.id).status, 'active');
    const guestView = await page.request.get(`${run.base}${consumer}/family`);
    assert.deepEqual((await guestView.json()).data.members, []);
    await login('home-demo');
    await goto('family');
    await fill({ 'Описание поручения': 'Учебное поручение' });
    const { mission } = await save(`${consumer}/family/missions`, 'Назначить поручение');
    await page.reload({ waitUntil: 'networkidle' });
    await text('Учебное поручение');
    await save(`${consumer}/family/members/${invited.member.id}/consent`, 'Отозвать согласие · Поручения');
    await text('Для поручения нужен участник');
    const consent = db("SELECT granted FROM family_consent WHERE memberId=? AND purpose='missions' AND supersededAt IS NULL", invited.member.id);
    const persisted = db('SELECT memberId, status FROM family_mission WHERE id=?', mission.id);
    assert.equal(consent.granted, 0);
    assert.equal(persisted.memberId, invited.member.id);
    return { memberId: invited.member.id, consentRevoked: true, missionId: mission.id, missionStatus: persisted.status, guestCannotListOwnerCircle: true };
  });

  await check('02-postcard', async () => {
    await login('home-demo');
    await goto('postcards');
    await fill({ Кому: 'Бабушке', 'Текст открытки': 'С днём рождения!' });
    const { postcard } = await save(`${consumer}/postcards`, 'Сохранить черновик');
    const route = `${consumer}/postcards/${postcard.id}`;
    const first = await save(`${route}/proof`, 'Подготовить макет');
    await text('С днём рождения!');
    await save(`${route}/decision`, 'Отклонить макет');
    await fill({ 'Текст макета': 'Обнимаю и поздравляю!' });
    const revised = await save(`${route}/proof`, 'Подготовить макет');
    await save(`${route}/decision`, 'Утвердить макет');
    await page.reload({ waitUntil: 'networkidle' });
    await text('Обнимаю и поздравляю!');
    const order = db('SELECT status, version FROM postcard_order WHERE id=?', postcard.id);
    assert.equal(order.status, 'approved');
    assert.equal(db('SELECT status FROM postcard_proof WHERE id=?', first.postcard.proofs.at(-1).id).status, 'rejected');
    assert.equal(db('SELECT status FROM postcard_proof WHERE id=?', revised.postcard.proofs.at(-1).id).status, 'approved');
    return { id: postcard.id, ...order };
  });

  await check('03-c2c', async () => {
    await login('home-demo');
    await goto('c2c');
    const { checkout } = await save(`${consumer}/c2c/access`, 'Создать разовый учебный платёж');
    assert.equal(checkout.status, 'pending');
    const [payment] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Открыть учебное подтверждение' }).click()]);
    await click('Подтвердить учебный успех', payment);
    await payment.getByText('Сервер проверил и зафиксировал учебный успех').waitFor();
    await payment.close();
    const synced = await save(`${consumer}/checkouts/${checkout.id}/sync`, 'Проверить оплату на сервере');
    assert.equal(synced.checkout.status, 'succeeded');
    await fill({ 'Название предмета': 'Учебная лампа', 'Стоимость предмета, коп.': 150000 });
    const { session } = await save(`${consumer}/c2c/sessions`, 'Создать черновик сделки');
    const route = `${consumer}/c2c/sessions/${session.id}`;
    const invited = await save(`${route}/invite`, 'Пригласить покупателя');
    await text(invited.inviteToken);
    await login('home-guest');
    await goto('c2c');
    await fill({ 'Номер сделки': session.id, 'Код покупателя': invited.inviteToken });
    await save(`${route}/accept`, 'Войти в сделку');
    await page.getByLabel('Подтверждаю ознакомление с учебной формой 119').check();
    await save(`${route}/declare`, 'Подтвердить форму 119');
    await login('home-demo');
    await goto('c2c');
    await save(`${route}/declare`, 'Подтвердить форму 107');
    await fill({ 'Измеренный вес, г': 1100, 'Заявленный вес, г': 1000 });
    await save(`${route}/weigh`, 'Записать контрольный вес');
    await text('вне допуска ±5 %');
    assert.equal(await page.getByRole('button', { name: 'Подтвердить соглашение' }).count(), 0);
    await fill({ 'Измеренный вес, г': 1050, 'Заявленный вес, г': 1000 });
    await save(`${route}/weigh`, 'Записать контрольный вес');
    await page.getByLabel('Принимаю условия учебной сделки').check();
    await save(`${route}/agreement`, 'Подтвердить соглашение');
    await login('home-guest');
    await goto('c2c');
    await page.getByLabel('Принимаю условия учебной сделки').check();
    await save(`${route}/agreement`, 'Подтвердить соглашение');
    await login('home-demo');
    await goto('c2c');
    await save(`${route}/close`, 'Закрыть учебную сделку');
    await page.reload({ waitUntil: 'networkidle' });
    await text('closed');
    const state = db('SELECT status, declarationJson, agreementJson, weightJson FROM c2c_session WHERE id=?', session.id);
    assert.equal(state.status, 'closed');
    return { id: session.id, status: state.status, forms: Object.values(JSON.parse(state.declarationJson)).map((f) => f.form), agreementVersion: JSON.parse(state.agreementJson).version, weightWithinTolerance: JSON.parse(state.weightJson).withinTolerance };
  });

  const intake = async (source, scenario = 'adjudicated-2026-11') => {
    const details = page.locator('details').filter({ hasText: 'Новый возврат на оценку' });
    await details.locator('summary').click();
    await details.getByLabel('Учебный сценарий').selectOption(scenario);
    await details.getByLabel('Состояние при приёмке').selectOption('unopened');
    await fill({
      'Источник RMA': source, 'Артикул SKU': 'sku-coat', 'Идентификатор предмета': 'coat-identity-1',
      'Заявленный вес возврата, г': 1000, 'Учебная стоимость почтовой операции, коп.': 50000,
      'Ссылка или код акта приёмки': 'fixture-intake'
    }, details);
    const created = await save(`${corporate}/returns/intake`, 'Принять возврат на оценку', details);
    await details.locator('summary').click();
    const row = page.locator('details.journey-record').filter({ has: page.locator('summary', { hasText: source }) });
    await fill({ 'Измеренный вес, г': 1000, 'Вес из декларации, г': 1000, 'Доказательство оценки': 'fixture-grade' }, row);
    const route = `${corporate}/returns/${created.id}`;
    await save(`${route}/grade`, 'Записать оценку', row);
    return { created, row, route };
  };
  const decision = async (route, row, type) => {
    await row.getByLabel('Решение', { exact: true }).selectOption(type);
    await fill({ 'Причина решения': 'Учебное решение мерчанта' }, row);
    return save(`${route}/merchant-decision`, 'Записать решение мерчанта', row);
  };
  await check('04-grading-merchant-and-reconciliation', async () => {
    await login('ledger-owner');
    await goto('business/returns');
    await page.getByLabel(/Источник \(source-ref\)/).fill('fixture-return-007');
    const intakeResponse = page.waitForResponse(post('/api/returns'));
    const received = await save('/api/returns', 'Подтвердить');
    const intakeKey = (await intakeResponse).request().headers()['idempotency-key'];
    await page.getByLabel('Действие', { exact: true }).selectOption('reconciled');
    // Let the server commit both requests, then drop the replies as seen by the browser.
    const lostReplies = [];
    const loseReply = async (route) => {
      const committed = await route.fetch();
      lostReplies.push({ key: route.request().headers()['idempotency-key'], status: committed.status(), body: await committed.text() });
      await route.abort('failed');
    };
    await page.route('**/api/returns', loseReply);
    await click('Подтвердить');
    await page.getByRole('alert').filter({ hasText: 'NETWORK' }).waitFor();
    await page.unroute('**/api/returns', loseReply);
    assert.equal(lostReplies.length, 2);
    assert.equal(db('SELECT status FROM return_job WHERE id=?', received.id).status, 'reconciled');
    const pending = page.waitForResponse(post('/api/returns'));
    await click('Подтвердить');
    const response = await pending;
    const request = response.request();
    const key = request.headers()['idempotency-key'];
    const body = request.postData();
    assert.equal(response.status(), 200, await response.text());
    assert.ok(key.length <= 80);
    assert.notEqual(key, intakeKey);
    for (const lostReply of lostReplies) {
      assert.deepEqual(lostReply, { key, status: 200, body: await response.text() });
    }
    const csrf = (await (await page.request.get(`${run.base}/api/session`)).json()).data.csrfToken;
    const replay = await page.request.post(`${run.base}/api/returns`, { data: body, headers: {
      'idempotency-key': key, 'x-csrf-token': csrf, 'content-type': 'application/json'
    } });
    assert.equal(replay.status(), response.status());
    assert.equal(await replay.text(), await response.text());
    await page.reload({ waitUntil: 'networkidle' });
    const legacyRow = page.getByRole('row').filter({ hasText: 'fixture-return-007' });
    await text('Сверен', legacyRow);
    const persisted = db('SELECT count(*) AS n, status FROM return_job WHERE id=? OR sourceRef=?', received.id, 'fixture-return-007');
    assert.equal(persisted.n, 1);
    assert.equal(persisted.status, 'reconciled');
    assert.equal(db("SELECT count(*) AS n FROM request_receipt WHERE resource='/api/returns' AND idempotencyKey=?", key).n, 1);
    const successAuditCount = db("SELECT count(*) AS n FROM audit_event WHERE resource='/api/returns' AND idempotencyKey=? AND outcome='success' AND json_extract(detailsJson, '$.replayed') IS NULL", key).n;
    assert.equal(successAuditCount, 1);
    const { created, row, route } = await intake('rma-ordinary');
    await decision(route, row, 'return_to_origin');
    await fill({ 'Причина обычного возврата': 'Учебный обычный возврат' }, row);
    await save(`${route}/release`, 'Завершить обычный возврат', row);
    const grade = db('SELECT grade FROM return_grade WHERE returnId=?', created.id);
    const state = db('SELECT fulfillmentPath, merchantDecisionState FROM corporate_return WHERE id=?', created.id);
    assert.equal(grade.grade, 'A');
    assert.equal(state.fulfillmentPath, 'ordinary_return');
    return { ...state, ...grade, id: created.id, reconciliation: { key, keyLength: key.length, requestBody: JSON.parse(body), firstStatus: response.status(), replayStatus: replay.status(), matchingReceiptSha256: sha(await response.body()), lostReplies: lostReplies.length, successAuditCount, ...persisted } };
  });

  await check('05-interception', async () => {
    await goto('business/returns');
    const { created, row, route } = await intake('rma-local', 'breakthrough-2026-12-demo');
    await decision(route, row, 'local_hold');
    await fill({
      'Номер нового заказа': 'fixture-local-order', 'Крайний срок доставки (UTC)': '2026-11-28T07:05',
      'Затраты на обычный возврат, коп.': 72000, 'Локальные затраты мерчанта, коп.': 4500,
      'Локальные затраты оператора, коп.': 7500
    }, row);
    const reserved = await save(`${route}/interception`, 'Проверить перехват', row);
    assert.equal(reserved.status, 'reserved', JSON.stringify(reserved.failureReasons));
    await fill({ 'Учебный трек-номер': 'sim-local-track' }, row);
    await save(`${route}/dispatch`, 'Симулировать локальную отправку', row);
    await page.reload({ waitUntil: 'networkidle' });
    await text('local_interception', row);
    const state = db('SELECT fulfillmentPath, postalAcceptanceStatus, buyerRefundStatus, postalBillingState FROM corporate_return WHERE id=?', created.id);
    assert.deepEqual({ ...state }, { fulfillmentPath: 'local_interception', postalAcceptanceStatus: 'completed', buyerRefundStatus: 'pending', postalBillingState: 'reconciled' });
    return { id: created.id, ...state, interceptionId: reserved.id };
  });

  let reservation;
  let offer;
  await check('06-booking', async () => {
    await login('ledger-owner');
    await goto('business/collections');
    const flex = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Гибкое окно' }) });
    await flex.getByLabel('Учебный сценарий').selectOption('breakthrough-2026-12-demo');
    offer = await save(`${corporate}/flexibility/offers`, 'Запросить гибкое окно', flex);
    reservation = await save('/api/windows', 'Забронировать окно');
    assert.equal(reservation.slotId, offer.slotId);
    const state = db('SELECT status, slotId FROM reservation WHERE id=?', reservation.id);
    assert.equal(state.status, 'booked');
    return { id: reservation.id, ...state };
  });

  await check('07-flexibility', async () => {
    const first = await save(`${corporate}/flexibility/offers/${offer.id}/commit`, 'Зафиксировать выбор гибкого окна');
    assert.equal(first.status, 'committed_no_credit');
    assert.ok(first.creditRejectedReasons.includes('QUALIFYING_EVENT_MISSING'));
    await text('QUALIFYING_EVENT_MISSING');
    const second = await save(`${corporate}/flexibility/offers`, 'Запросить гибкое окно');
    await page.getByLabel('Есть учебное операционное событие').check();
    await fill({ 'Номер события': 'fixture-ops-1', 'Доказательство события': 'fixture-route-proof', 'Время события (UTC)': '2026-11-27T07:05' });
    const result = await save(`${corporate}/flexibility/offers/${second.id}/commit`, 'Зафиксировать выбор гибкого окна');
    assert.equal(result.status, 'credit_settled', JSON.stringify(result.creditRejectedReasons));
    const credit = db('SELECT id, amountKop, reservationId FROM flexibility_credit WHERE offerId=?', second.id);
    assert.equal(credit.amountKop, result.credit.amountKop);
    assert.equal(credit.reservationId, reservation.id);
    assert.equal(result.credit.invoiceLine.amountKop, -credit.amountKop);
    return { selectionOnly: first.status, noEventOffer: offer.id, qualifyingOffer: second.id, ...credit, invoiceLineKop: result.credit.invoiceLine.amountKop };
  });

  await check('08-invoice-and-csv', async () => {
    await goto('business/finance');
    await page.getByRole('button').filter({ hasText: 'inv-nov' }).click();
    await text('К доплате');
    const [response, download] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).search === '?format=csv' && new URL(r.url()).pathname === '/api/reports'),
      page.waitForEvent('download'),
      click('Скачать CSV с сервера')
    ]);
    assert.equal(response.status(), 200);
    const downloadedPath = resolve(out, 'finance-report.csv');
    await download.saveAs(downloadedPath);
    const [expected, actual] = [await response.body(), readFileSync(downloadedPath)];
    assert.ok(expected.length > 400);
    assert.match(actual.toString('utf8'), /возврат-учебный/);
    assert.deepEqual(actual, expected);
    const lastRow = actual.toString('utf8').trimEnd().split('\r\n').at(-1);
    assert.match(lastRow, /^(window|return|fee|credit),[^,]+,[^,]*,[^,]+,"-?[0-9]+",[^,]+$/);
    return { invoiceId: 'inv-nov', bytes: actual.length, responseSha256: sha(expected), downloadSha256: sha(actual), lastRow, cyrillicFixture: 'возврат-учебный' };
  });

  await check('09-admin-model-config', async () => {
    await login('post-admin');
    await goto('admin');
    const scale = page.getByRole('button', { name: /^10\s000 аккаунтов$/ });
    await scale.click();
    await fill({ 'Доля срывов, базисные пункты': 500 });
    const wait = page.waitForResponse((r) => post('/api/admin/model')(r) && r.request().postDataJSON().missBp === 500);
    await click('Пересчитать модель');
    const reply = await wait;
    assert.equal(reply.status(), 200);
    const data = (await reply.json()).data;
    assert.equal(data.units, 10000);
    await text(/расчётный вклад при 10\s000 аккаунтах/);
    const key = reply.request().headers()['idempotency-key'];
    assert.equal(db("SELECT status FROM request_receipt WHERE resource='/api/admin/model' AND idempotencyKey=?", key).status, 200);
    return { inputs: { units: 10000, missBp: 500 }, profitKop: data.profitKop, receipt: key };
  });

  await check('10-home-quote-checkout-and-lifecycle', async () => {
    await login('home-demo');
    await goto('calculator');
    await page.getByRole('radio').nth(2).check();
    await text('От подписки стоит отказаться');
    await goto('checkout');
    await page.getByRole('checkbox').check();
    const reply = page.waitForResponse(post('/api/v2/billing/checkout-sessions'));
    await page.getByRole('button', { name: /Создать платёж/ }).click();
    const intent = await reply;
    const result = (await intent.json()).data;
    assert.ok(intent.ok());
    assert.equal(result.payment.status, 'pending');
    await page.getByRole('link', { name: 'Открыть учебную платёжную страницу' }).click();
    await click('Подтвердить учебный успех');
    await text('Сервер проверил и зафиксировал учебный успех');
    await goto('membership');
    await text('Льготы периода');
    const active = db("SELECT id, status FROM subscription WHERE ownerId='hh-demo' AND plan='home'");
    assert.equal(active.status, 'active');
    await click('Пауза');
    await save(`/api/sub/${active.id}`, 'Подтвердить паузу');
    await page.reload({ waitUntil: 'networkidle' });
    const paused = db('SELECT status, pauseLength, pauseStartOrdinal FROM subscription WHERE id=?', active.id);
    assert.equal(paused.pauseLength, 1);
    assert.equal(paused.pauseStartOrdinal, 2);
    return { paymentId: result.payment.paymentId, subscriptionId: active.id, ...paused };
  });
  await context.tracing.stop({ path: resolve(out, 'browser-trace.zip') });
  assert.deepEqual(evidence.browserErrors, []);
  assert.deepEqual(evidence.externalRequests, []);
  assert.equal(Object.keys(evidence.checks).length, 10);
  assert.equal(Object.values(evidence.checks).filter((entry) => entry.result === 'fail').length, 0);
} finally {
  writeFileSync(resolve(out, 'verification.json'), JSON.stringify(evidence, null, 2) + '\n');
  await browser?.close();
  await run.stop();
  rmSync(run.dataDir, { recursive: true, force: true });
}
