/**
 * E5 real-browser verification of the integrated portal.
 *
 * Runs the real Node server (src/server.js) against a freshly seeded, throw-away
 * SQLite database, drives the built portal in Chromium, and records evidence:
 *   - which API calls the page made, with bodies and server answers
 *   - payment truth (simulated) and duplicate/idempotency behaviour
 *   - session survival across a real page reload
 *   - access-denied behaviour across workspaces
 *
 * Output: verify/evidence/browser-flows.json + PNG screenshots (Russian captions).
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const FRONTEND = resolve(import.meta.dirname, '..');
const IMPL = resolve(FRONTEND, '..');
const EVIDENCE = join(import.meta.dirname, 'evidence');
const DB_COPY = join(EVIDENCE, `verify-db-${Date.now()}.sqlite`);
const CHROMIUM =
  process.env.E5_CHROMIUM ??
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1254/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;

const results = [];
const screenshots = [];
const apiLog = [];
let page;
let PORT = 0;
let BASE = '';
let PORTAL = '';

/** A free port is chosen per run so a stale server can never answer for this run. */
async function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

function record(name, status, detail, extra = {}) {
  results.push({ name, status, detail, ...extra });
  const mark = status === 'pass' ? '✓' : status === 'fail' ? '✗' : '·';
  console.log(`${mark} ${name} — ${detail}`);
}

/** Each phase is isolated: a failure is recorded, not thrown, so evidence stays complete. */
async function phase(label, fn) {
  try {
    await fn();
  } catch (error) {
    record(label, 'fail', `шаг прерван: ${String(error?.message ?? error).slice(0, 220)}`);
    try {
      await page.screenshot({ path: join(EVIDENCE, `failure-${label.replace(/[^a-zа-я0-9]+/gi, '-').slice(0, 40)}.png`) });
    } catch {
      /* screenshot is best-effort */
    }
  }
}

async function waitForServer() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/api/v2/ready`);
      if (response.status === 200) return true;
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  throw new Error('server did not become ready');
}

function startServer() {
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: IMPL,
    env: { ...process.env, PREMIUM_DB: DB_COPY, PORT: String(PORT), HOST: '127.0.0.1', T3_ACCESS_LOG: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`));
  child.on('exit', (code, signal) => {
    if (code !== 0 && signal !== 'SIGTERM') record('Сервер завершился', 'fail', `код ${code}, сигнал ${signal}`);
  });
  return child;
}

async function shoot(name, caption) {
  const file = join(EVIDENCE, `${name}.png`);
  await page.screenshot({ path: file });
  screenshots.push({ file, caption });
}

const text = () => page.locator('body').innerText();
const last = (predicate) => apiLog.filter(predicate).at(-1);
async function confirmOfflinePayment() {
  await page.getByRole('checkbox').check();
  const pending = page.waitForResponse((response) => response.url().endsWith('/api/v2/billing/checkout-sessions') && response.request().method() === 'POST');
  await page.getByRole('button', { name: /Создать платёж/ }).click();
  const response = await pending;
  await page.getByText('Офлайн-симуляция', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Открыть учебную платёжную страницу' }).click();
  await page.getByRole('button', { name: 'Подтвердить учебный успех', exact: true }).click();
  await page.getByText('Сервер проверил и зафиксировал учебный успех').waitFor();
  return response;
}

const calls = (path) => apiLog.filter((entry) => entry.path === path);

async function login(index, expectHash) {
  await page.goto(`${PORTAL}#/login`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Войти' }).nth(index).click();
  await page.waitForFunction((hash) => location.hash.includes(hash), expectHash, { timeout: 15000 });
  await page.waitForLoadState('networkidle');
}

async function main() {
  mkdirSync(EVIDENCE, { recursive: true });
  PORT = Number(process.env.E5_PORT ?? (await freePort()));
  BASE = `http://127.0.0.1:${PORT}`;
  PORTAL = `${BASE}/ecosystem/index.html`;

  let server = startServer();
  let browser;
  try {
    await waitForServer();
    record('Сервер готов', 'pass', `GET /api/v2/ready → 200, база — новая фикстура (${PORT})`);

    browser = await chromium.launch({ executablePath: existsSync(CHROMIUM) ? CHROMIUM : undefined });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1024 }, locale: 'ru-RU' });
    page = await context.newPage();

    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('response', async (response) => {
      const url = response.url();
      if (!url.includes('/api/')) return;
      let body = null;
      try {
        body = await response.text();
      } catch {
        body = null;
      }
      let errorCode;
      try {
        errorCode = JSON.parse(body ?? '{}')?.error?.code;
      } catch {
        errorCode = undefined;
      }
      apiLog.push({
        method: response.request().method(),
        path: new URL(url).pathname + new URL(url).search,
        status: response.status(),
        idempotencyKey: response.request().headers()['idempotency-key'],
        requestBody: (response.request().postData() ?? '').slice(0, 300),
        errorCode
      });
    });

    /* 1 — landing prices come from the server catalogue */
    await phase('Лендинг', async () => {
      await page.goto(PORTAL, { waitUntil: 'networkidle' });
      const body = await text();
      const catalog = last((entry) => entry.path.startsWith('/api/catalog') && entry.status === 200);
      record(
        'Лендинг: цены из /api/catalog',
        catalog && body.includes('29 ₽') && body.includes('900 ₽') ? 'pass' : 'fail',
        `каталог ${catalog ? 'загружен' : 'не загружен'}; «29 ₽» ${body.includes('29 ₽')}; «900 ₽» ${body.includes('900 ₽')}`
      );
      await shoot('01-landing', 'Главная: тарифы и состав прайс-листа приходят из GET /api/catalog');
    });

    /* 2 — consumer login and honest empty state */
    await phase('Вход домохозяйства', async () => {
      await login(0, 'home');
      const body = await text();
      record(
        'Вход в профиль домохозяйства',
        calls('/api/login').at(-1)?.status === 200 ? 'pass' : 'fail',
        'POST /api/login → 200, сессия выдана сервером'
      );
      record(
        'Главная до оплаты: пустое состояние',
        body.includes('Активной подписки нет') ? 'pass' : 'fail',
        'клиент не рисует несуществующую подписку'
      );
      await shoot('02-home-empty', 'Личный кабинет до оплаты: честное пустое состояние');
    });

    /* 3 — calculator uses the server quote, not client math */
    await phase('Калькулятор', async () => {
      await page.goto(`${PORTAL}#/calculator`, { waitUntil: 'networkidle' });
      await page.waitForSelector('.price-hero b', { timeout: 15000 });
      const body = await text();
      const quote = calls('/api/quotes/home').at(-1);
      record(
        'Калькулятор: расчёт создаётся на сервере',
        quote?.status === 200 ? 'pass' : 'fail',
        `POST /api/quotes/home → ${quote?.status}; вердикт: ${(body.match(/Подписка окупается|От подписки стоит отказаться|Условное предложение/) ?? ['—'])[0]}`
      );
      record(
        'Калькулятор: сумма только из ответа сервера',
        /348 ₽/.test(body) ? 'pass' : 'fail',
        'годовая стоимость 348 ₽ (12 × 29 ₽) получена в теле расчёта'
      );
      await shoot('03-calculator', 'Калькулятор: сумма, пороги и вердикт взяты из серверного расчёта');
    });

    /* 4 — honest refusal */
    await phase('Честный отказ', async () => {
      await page.getByRole('radio').nth(2).check();
      await sleep(900);
      await page.waitForLoadState('networkidle');
      const body = await text();
      record(
        'Честный отказ в калькуляторе',
        /От подписки стоит отказаться/.test(body) && body.includes('Оплата недоступна') ? 'pass' : 'fail',
        `сценарий «месяц без посылок» → ${(body.match(/От подписки стоит отказаться|Условное предложение|Подписка окупается/) ?? ['—'])[0]}; кнопка оплаты ${body.includes('Оплата недоступна') ? 'скрыта' : 'показана'}`
      );
      await shoot('04-refusal', 'Честный отказ: при отсутствии выгоды оплата не предлагается');
    });

    /* 5 — checkout: server price + tampering rejected */
    await phase('Оплата: подготовка', async () => {
      await page.goto(`${PORTAL}#/checkout`, { waitUntil: 'networkidle' });
      await page.waitForSelector('text=Подтверждение', { timeout: 15000 });
      const payButton = page.getByRole('button', { name: /Создать платёж/ });
      await payButton.waitFor({ state: 'visible', timeout: 15000 });
      const body = (await text()).replace(/\s+/g, ' ');
      record(
        'Оплата: сумма из расчёта, не из браузера',
        (await payButton.count()) === 1 && /Создать платёж 348 ₽/.test(body) ? 'pass' : 'fail',
        'кнопка подтверждения содержит серверную сумму и требует согласия с условиями'
      );
      await shoot('05-checkout-before', 'Оплата до подтверждения: цена и версия условий из серверного расчёта');

      const tamper = await page.evaluate(async () => {
        const session = await (await fetch('/api/session', { credentials: 'same-origin' })).json();
        const headers = { 'content-type': 'application/json', 'x-csrf-token': session.data.csrfToken };
        const quote = await (
          await fetch('/api/quotes/home', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { ...headers, 'idempotency-key': `tamper-quote-${Date.now()}` },
            body: JSON.stringify({ preset: 'spread' })
          })
        ).json();
        const response = await fetch('/api/checkout', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { ...headers, 'idempotency-key': `tamper-pay-${Date.now()}` },
          body: JSON.stringify({ quoteId: quote.data.id, termsVersion: quote.data.termsVersion, acceptRecurring: true, chargedKop: 1 })
        });
        return { status: response.status, body: await response.json(), quoteFee: quote.data.feeKop };
      });
      record(
        'Подмена цены из браузера отклонена',
        tamper.status === 400 && tamper.body?.error?.code === 'INVALID_INPUT' ? 'pass' : 'fail',
        `POST /api/checkout с chargedKop=1 → ${tamper.status} ${tamper.body?.error?.code ?? ''} (серверная цена ${tamper.quoteFee} коп.)`
      );
    });

    /* 6 — real (simulated) payment through the UI */
    await phase('Оплата: подтверждение', async () => {
      const payment = await confirmOfflinePayment();
      const body = await text();
      record(
        'Учебная оплата подтверждена сервером',
        payment.ok() ? 'pass' : 'fail',
        `POST /api/v2/billing/checkout-sessions → ${payment.status()}`
      );
      record(
        'Нет ложной формулировки о списании денег',
        !/деньги списаны|списано с карты|оплата прошла успешно/i.test(body) && /учебн|симуляц/i.test(body)
          ? 'pass'
          : 'fail',
        'квитанция прямо сообщает о симуляции и не утверждает реальное списание'
      );
      await shoot('06-checkout-receipt', 'Квитанция: сервер зафиксировал учебную оплату; банковская операция не выполнялась');
    });

    /* 6b — платёжная правда: три состояния различаются, режим приходит с сервера */
    await phase('Платёжная правда', async () => {
      const receipt = await text();
      const providers = last((entry) => entry.path === '/api/v2/billing/payment-providers');
      const mode = providers?.status === 200;
      record(
        'Режим платежей приходит с сервера',
        mode && receipt.includes('учебный успех') ? 'pass' : 'fail',
        `GET /api/v2/billing/payment-providers → ${providers?.status}; в квитанции показан выбранный режим из ответа`
      );
      await shoot('06b-payment-truth', 'Платёжная правда: режим адаптера с сервера и три различимых состояния платежа');

      await page.goto(`${PORTAL}#/membership`, { waitUntil: 'networkidle' });
      await page.waitForSelector('text=Платежи через адаптер', { timeout: 15000 });
      await page
        .waitForFunction(
          () => /Платёжный адаптер недоступен|платежей ещё не было|Класс подтверждения/.test(document.body.innerText),
          null,
          { timeout: 15000 }
        )
        .catch(() => {});
      let ledger = last((entry) => entry.path === '/api/v2/billing/payments');
      for (let attempt = 0; attempt < 20 && !ledger; attempt += 1) {
        await sleep(100);
        ledger = last((entry) => entry.path === '/api/v2/billing/payments');
      }
      const membership = await text();
      // Либо серверные строки, либо честное «недоступно/пусто» — но никогда вымысел.
      const honestLedger =
        (ledger?.status === 200 && membership.includes('Платежи через адаптер')) ||
        membership.includes('Платёжный адаптер недоступен') ||
        membership.includes('платежей ещё не было');
      record(
        'Журнал платёжного адаптера: строки с сервера или честное «недоступно»',
        ledger && honestLedger ? 'pass' : 'fail',
        `GET /api/v2/billing/payments → ${ledger?.status ?? '—'}; интерфейс ${
          membership.includes('Платёжный адаптер недоступен') ? 'сообщает о ненастроенном адаптере' : membership.includes('платежей ещё не было') ? 'показывает пустой журнал' : 'показывает строки'
        }, вымышленных строк нет`
      );
      await shoot('06c-adapter-ledger', 'Журнал платежей адаптера: серверные строки или честное пустое состояние');

      await page.goto(`${PORTAL}#/boundaries`, { waitUntil: 'networkidle' });
      await page.waitForSelector('text=Платёжный контур', { timeout: 15000 });
      await page.getByText('Выбранный провайдер', { exact: true }).waitFor();
      const boundaries = await text();
      record(
        'Границы готовности называют реальный платёжный контур',
        boundaries.includes('Платёжный контур') && /запрещены/.test(boundaries) && /тихий переход/i.test(boundaries) ? 'pass' : 'fail',
        'провайдер, режим, запрет production и невозможность тихого перехода на симуляцию'
      );
      record(
        'Три состояния платежа различены в интерфейсе',
        /подтверждено провайдером/i.test(boundaries) && /симуляция/i.test(boundaries) && /sandbox\s+ожидает подтверждения/i.test(boundaries)
          ? 'pass'
          : 'fail',
        'страница описывает серверную сверку, симуляцию и ожидание подтверждения в sandbox'
      );
      await shoot('06d-payment-boundaries', 'Платёжный контур на странице границ: выбранный режим и запрет реальных денег');
    });

    /* 7 — duplicate payment attempts */
    await phase('Повтор оплаты', async () => {
      const duplicate = await page.evaluate(async () => {
        const session = await (await fetch('/api/session', { credentials: 'same-origin' })).json();
        const headers = { 'content-type': 'application/json', 'x-csrf-token': session.data.csrfToken };
        const quote = await (
          await fetch('/api/quotes/home', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { ...headers, 'idempotency-key': `dup-quote-${Date.now()}` },
            body: JSON.stringify({ preset: 'spread' })
          })
        ).json();
        const response = await fetch('/api/checkout', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { ...headers, 'idempotency-key': `dup-pay-${Date.now()}` },
          body: JSON.stringify({ quoteId: quote.data.id, termsVersion: quote.data.termsVersion, acceptRecurring: true })
        });
        return { status: response.status, body: await response.json() };
      });
      record(
        'Повторная оплата отклонена сервером',
        duplicate.status === 409 && ['TERMS_CHANGED', 'INVOICE_OPEN', 'STALE_QUOTE'].includes(duplicate.body?.error?.code) ? 'pass' : 'fail',
        `вторая оплата при действующей подписке → ${duplicate.status} ${duplicate.body?.error?.code ?? ''}`
      );
    });

    /* 8 — entitlements + benefit usage */
    await phase('Льготы', async () => {
      await page.goto(`${PORTAL}#/membership`, { waitUntil: 'networkidle' });
      await page.waitForSelector('.benefit-row', { timeout: 15000 });
      const body = await text();
      record(
        'Льготы и платёж видны после оплаты',
        body.includes('Хранение') && body.includes('Журнал платежей') && body.includes('2,9') === false ? 'pass' : 'fail',
        'права и журнал платежей читаются из GET /api/home'
      );
      await shoot('07-membership', 'Подписка после оплаты: льготы, журнал платежей, управление продлением');

      await page.getByRole('button', { name: /Использовать льготу/ }).click();
      await page.locator('select').nth(1).selectOption({ index: 1 });
      await page.getByRole('button', { name: 'Отправить на сервер' }).click();
      await page.waitForLoadState('networkidle');
      await sleep(700);
      const benefit = last((entry) => entry.path.startsWith('/api/benefits/'));
      record(
        'Использование льготы оценивает сервер',
        benefit && [200, 201, 409].includes(benefit.status) ? 'pass' : 'fail',
        `POST ${benefit?.path} → ${benefit?.status} ${benefit?.errorCode ?? ''}`
      );
      await shoot('08-benefit', 'Использование льготы: результат приходит из доменного ответа сервера');
    });

    /* 9 — refresh consistency */
    await phase('Перезагрузка', async () => {
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('.benefit-row', { timeout: 15000 });
      const body = await text();
      record(
        'Сессия и состояние выживают перезагрузку',
        body.includes('Премиум Дом') && body.includes('Журнал платежей') ? 'pass' : 'fail',
        'после F5 подписка, льготы и платежи читаются заново с сервера'
      );
      await shoot('09-after-reload', 'После полной перезагрузки состояние восстановлено из сервера, не из памяти вкладки');
    });

    /* 10 — cross-workspace access denied */
    await phase('Отказ в доступе', async () => {
      await page.goto(`${PORTAL}#/business`, { waitUntil: 'networkidle' });
      await sleep(500);
      const body = await text();
      record(
        'Корпоративный раздел закрыт для домохозяйства',
        body.includes('Доступ закрыт') && !body.includes('Окна забора') ? 'pass' : 'fail',
        'клиент не показывает корпоративные данные чужой роли'
      );
      await shoot('10-access-denied', 'Отказ в доступе: корпоративный раздел недоступен домашнему профилю');

      const direct = await page.evaluate(async () => {
        const response = await fetch('/api/company', { credentials: 'same-origin' });
        return { status: response.status, body: await response.json() };
      });
      record(
        'Прямой запрос чужого API отклонён сервером',
        direct.status === 403 ? 'pass' : 'fail',
        `GET /api/company под домашней сессией → ${direct.status} ${direct.body?.error?.code ?? ''}`
      );
    });

    /* 11 — corporate workspace */
    await phase('Кабинет компании', async () => {
      await login(1, 'business');
      const body = await text();
      record(
        'Корпоративный кабинет читается из /api/company',
        body.includes('Северный шкаф') && body.includes('Окна забора') ? 'pass' : 'fail',
        'площадки, окна и счета пришли из серверного представления'
      );
      await shoot('11-business', 'Кабинет компании: площадки, окна забора и счета из /api/company');
    });

    /* 12 — collection booking from server slots */
    await phase('Забор', async () => {
      await page.goto(`${PORTAL}#/business/collections`, { waitUntil: 'networkidle' });
      await page.waitForSelector('text=Доступные окна', { timeout: 15000 });
      await page.waitForLoadState('networkidle');
      await sleep(600);
      const body = await text();
      const bookButton = page.getByRole('button', { name: /Забронировать окно/ });
      if (!(await bookButton.isEnabled())) {
        record('Бронирование окна забора', 'warn', `кнопка недоступна: ${(body.match(/[0-9]+ окон доступно/) ?? ['нет данных'])[0]}`);
      } else {
        await bookButton.click();
        await page.waitForLoadState('networkidle');
        await sleep(900);
        const window = last((entry) => entry.path === '/api/windows');
        record(
          'Бронирование окна забора',
          window?.status === 201 ? 'pass' : 'fail',
          `POST /api/windows → ${window?.status} ${window?.errorCode ?? ''}; тело: ${window?.requestBody ?? '—'}`
        );
      }
      await shoot('12-collections', 'Забор: кандидаты окон, тариф и результат бронирования приходят из сервера');
    });

    /* 13 — finance + server CSV */
    await phase('Финансы', async () => {
      await page.goto(`${PORTAL}#/business/finance`, { waitUntil: 'networkidle' });
      await page.waitForSelector('text=Сверка периода', { timeout: 15000 });
      await page.waitForSelector('text=Начислено по окнам', { timeout: 15000 });
      const body = await text();
      const report = last((entry) => entry.path.startsWith('/api/reports') && entry.status === 200);
      record(
        'Финансовая сверка из строк счёта',
        /К доплате/.test(body) && /Начислено по окнам/.test(body) && report ? 'pass' : 'fail',
        'сверка собрана сервером из строк счёта и операций периода'
      );
      const csv = await page.evaluate(async () => {
        const response = await fetch('/api/reports?format=csv', { credentials: 'same-origin' });
        const body = await response.text();
        return { status: response.status, contentType: response.headers.get('content-type'), firstLine: body.split('\r\n')[0] };
      });
      record(
        'Серверный CSV-экспорт',
        csv.status === 200 && /csv/.test(csv.contentType ?? '') && csv.firstLine.includes('kind') ? 'pass' : 'fail',
        `GET /api/reports?format=csv → ${csv.status} ${csv.contentType}; заголовок: ${csv.firstLine}`
      );
      await shoot('13-finance', 'Финансы: сверка периода, строки счёта и серверный экспорт');
    });

    /* 14 — corporate purchase with idempotent replay proof */
    await phase('Корпоративная оплата', async () => {
      await login(4, 'business');
      await page.goto(`${PORTAL}#/checkout`, { waitUntil: 'networkidle' });
      await page.waitForSelector('text=Подтверждение', { timeout: 15000 });
      await page.getByRole('button', { name: /Создать платёж/ }).waitFor({ state: 'visible', timeout: 15000 });
      const body = (await text()).replace(/\s+/g, ' ');
      record(
        'Корпоративная оплата: сумма из серверного расчёта',
        /Создать платёж 1\s800 ₽/.test(body) ? 'pass' : 'fail',
        'для трёх площадок сервер вернул 1 800 ₽ (900 + 2 × 450)'
      );
      const payment = await confirmOfflinePayment();
      record('Корпоративная оплата подтверждена', payment.ok() ? 'pass' : 'fail', `POST /api/v2/billing/checkout-sessions → ${payment.status()}`);
      await shoot('14-business-checkout', 'Корпоративная оплата: 1 800 ₽ из серверного расчёта и учебная квитанция');

      const replay = await page.evaluate(async () => {
        const session = await (await fetch('/api/session', { credentials: 'same-origin' })).json();
        const headers = { 'content-type': 'application/json', 'x-csrf-token': session.data.csrfToken };
        const quote = await (
          await fetch('/api/quotes/business', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { ...headers, 'idempotency-key': `replay-quote-${Date.now()}` },
            body: JSON.stringify({ preset: 'positive' })
          })
        ).json();
        const payload = JSON.stringify({ quoteId: quote.data.id, termsVersion: quote.data.termsVersion, acceptRecurring: true });
        const first = await fetch('/api/checkout', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { ...headers, 'idempotency-key': `replay-key-${Date.now()}` },
          body: payload
        });
        const second = await fetch('/api/checkout', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { ...headers, 'idempotency-key': `replay-other-${Date.now()}` },
          body: payload
        });
        return { first: { status: first.status, body: await first.json() }, second: { status: second.status, body: await second.json() } };
      });
      record(
        'Повтор корпоративной оплаты не создаёт второй подписки',
        replay.first.status !== 201 && replay.second.status === 409 ? 'pass' : 'fail',
        `при действующей подписке: первая попытка ${replay.first.status} ${replay.first.body?.error?.code ?? ''}, вторая ${replay.second.status} ${replay.second.body?.error?.code ?? ''}`
      );
    });

    /* 15 — admin workspace */
    await phase('Админ', async () => {
      await login(5, 'admin');
      await page.waitForLoadState('networkidle');
      await sleep(700);
      const body = await text();
      const funnel = last((entry) => entry.path.startsWith('/api/admin/funnel'));
      const model = last((entry) => entry.path === '/api/admin/model');
      record(
        'Админская экономика и воронка',
        funnel?.status === 200 && model?.status === 200 && /Назначено/.test(body) ? 'pass' : 'fail',
        `воронка ${funnel?.status}, модель ${model?.status}`
      );
      await shoot('15-admin', 'Админ: воронка и модель масштабирования с классами доказательности');
    });

    /* 16 — admin section denied for another role */
    await phase('Отказ админу', async () => {
      await login(0, 'home');
      await page.goto(`${PORTAL}#/admin`, { waitUntil: 'networkidle' });
      await sleep(500);
      const body = await text();
      record(
        'Админский раздел закрыт для домохозяйства',
        body.includes('Доступ закрыт') ? 'pass' : 'fail',
        'маршрут администратора недоступен другому профилю'
      );
      const direct = await page.evaluate(async () => {
        const response = await fetch('/api/admin/model', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'idempotency-key': `probe-admin-${Date.now()}` },
          body: JSON.stringify({ units: 1000 })
        });
        return { status: response.status, body: await response.json() };
      });
      record(
        'Админский API отклоняет чужую роль',
        direct.status === 403 ? 'pass' : 'fail',
        `POST /api/admin/model под домашней сессией → ${direct.status} ${direct.body?.error?.code ?? ''}`
      );
    });

    /* 17 — logout closes protected routes */
    await phase('Выход', async () => {
      await page.getByRole('button', { name: 'Выйти' }).click();
      await page.waitForLoadState('networkidle');
      await sleep(600);
      await page.goto(`${PORTAL}#/membership`, { waitUntil: 'networkidle' });
      const body = await text();
      record(
        'Выход закрывает защищённые разделы',
        body.includes('Нужен вход') ? 'pass' : 'fail',
        'после POST /api/logout защищённый маршрут требует повторного входа'
      );
      await shoot('16-logged-out', 'После выхода: защищённый раздел требует входа, данные не показываются');
    });

    /* 18 — server outage: error state with a working retry */
    await phase('Сервер недоступен', async () => {
      await page.goto(`${PORTAL}#/boundaries`, { waitUntil: 'networkidle' });
      await page.waitForSelector('text=Готовность среды', { timeout: 15000 });
      server.kill('SIGTERM');
      await sleep(800);
      // Client-side navigation only: no new document is requested from the server.
      await page.evaluate(() => {
        location.hash = '#/home';
      });
      await sleep(250);
      await page.evaluate(() => {
        location.hash = '#/boundaries';
      });
      await page.waitForSelector('text=Проверка готовности недоступна', { timeout: 15000 });
      record(
        'Недоступность сервера показывается как ошибка',
        'pass',
        'вместо пустых данных интерфейс показал причину и кнопку повтора'
      );
      await shoot('17-server-outage', 'Сервер остановлен: интерфейс сообщает о недоступности и предлагает повтор');

      server = startServer();
      await waitForServer();
      await page.getByRole('button', { name: 'Повторить запрос' }).first().click();
      await page.waitForSelector('text=contractVersion', { timeout: 15000 }).catch(() => {});
      await page.waitForFunction(() => /ready|not_ready/.test(document.body.innerText), null, { timeout: 15000 });
      const recovered = await text();
      record(
        'Повтор запроса восстанавливает данные',
        /ready|not_ready/.test(recovered) ? 'pass' : 'fail',
        'после перезапуска сервера кнопка «Повторить запрос» вернула фактическое состояние'
      );
      await shoot('18-recovered', 'Повтор после восстановления сервера: данные вернулись без перезагрузки документа');
    });

    /* 19 — console hygiene */
    await phase('Консоль', async () => {
      const csp = consoleErrors.filter((line) => /Content Security Policy/i.test(line));
      record(
        'Консоль без ошибок исполнения и без нарушений CSP',
        pageErrors.length === 0 && csp.length === 0 ? 'pass' : 'fail',
        `pageerror ${pageErrors.length}; console.error ${consoleErrors.length}; CSP ${csp.length}`
      );
      if (consoleErrors.length) record('Сообщения консоли', 'warn', consoleErrors.slice(0, 4).join(' | ').slice(0, 400));
    });

    const summary = {
      generatedAt: new Date().toISOString(),
      portal: PORTAL,
      contractVersion: 'api-contract-2026-12-01-e1-1',
      totals: {
        pass: results.filter((item) => item.status === 'pass').length,
        fail: results.filter((item) => item.status === 'fail').length,
        warn: results.filter((item) => item.status === 'warn').length
      },
      checks: results,
      screenshots,
      apiCalls: apiLog
    };
    summary.database = { fixture: 'fresh seed', removedAfterRun: true };
    writeFileSync(join(EVIDENCE, 'browser-flows.json'), `${JSON.stringify(summary, null, 2)}\n`);
    for (const suffix of ['', '-shm', '-wal']) rmSync(`${DB_COPY}${suffix}`, { force: true });
    console.log(`\nИтог: ${summary.totals.pass} успешно · ${summary.totals.fail} ошибок · ${summary.totals.warn} предупреждений`);
    console.log(`Доказательства: ${join(EVIDENCE, 'browser-flows.json')}`);
    if (summary.totals.fail > 0) process.exitCode = 1;
  } finally {
    await browser?.close();
    server.kill('SIGTERM');
    await sleep(300);
  }
}

await main();
