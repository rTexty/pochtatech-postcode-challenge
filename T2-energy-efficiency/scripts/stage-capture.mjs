// Parameterized stage capture: node scripts/stage-capture.mjs <stage-dir>
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const stage = process.argv[2] || '00-baseline';
const out = `design-evolution/${stage}`;
fs.mkdirSync(out, { recursive: true });
const executablePath = '/Applications/Chromium.app/Contents/MacOS/Chromium';
const root = 'http://127.0.0.1:7302/re/';
const browser = await chromium.launch({ executablePath, headless: true });
const manifest = [];
async function sessionFor(login, viewport) {
  const context = await browser.newContext({ viewport, locale: 'ru-RU' });
  const page = await context.newPage();
  await page.goto(root, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 15000 });
  if (login) {
    await page.locator('input').nth(0).fill(login);
    await page.locator('input[type=password]').fill('balans-demo-7302');
    await page.getByRole('button', { name: 'Войти в рабочее место' }).click();
    await page.waitForSelector('.app-shell', { timeout: 15000 });
  }
  return { context, page };
}
async function shot(page, name, note) {
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/${name}.png` });
  manifest.push({ file: `${name}.png`, note, viewport: page.viewportSize(), at: new Date().toISOString() });
}
const dt = { width: 1440, height: 960 };
const mb = { width: 390, height: 844 };
// login
{
  const { context, page } = await sessionFor(null, dt);
  await shot(page, '00-login-desktop', 'route /re/ login, unauthenticated');
  await context.close();
}
// manager journeys
{
  const { context, page } = await sessionFor('manager-n', dt);
  await page.waitForSelector('.welcome-panel', { timeout: 10000 }).catch(() => {});
  await shot(page, '02-builder-welcome-desktop', 'report builder empty/welcome state (no modal — welcome IS the intro)');
  await page.getByText('Сравни начисления по объектам').first().click().catch(() => {});
  await page.waitForSelector('.report-table tbody tr', { timeout: 10000 }).catch(() => {});
  await shot(page, '03-report-built-desktop', 'generated comparison report with chat transcript');
  await page.locator('.chat-input textarea').first().fill('Добавь разницу и график, оставь только первые 10 строк');
  await page.locator('.chat-input button.primary').first().click();
  await page.waitForSelector('.report-chart', { timeout: 10000 }).catch(() => {});
  await shot(page, '04-report-refined-desktop', 'iteratively refined report: difference column + chart + top-10');
  // clarification flow
  await page.getByRole('button', { name: 'Новый отчёт' }).first().click().catch(() => {});
  await page.waitForTimeout(300);
  await page.locator('.builder-chat textarea, .ask-box textarea').first().fill('Найди пропуски данных по объектам');
  await page.locator('.builder-chat .input-foot button.primary, .ask-box button').first().click();
  await page.waitForSelector('.choice-list button', { timeout: 10000 }).catch(() => {});
  await shot(page, '05-clarification-desktop', 'clarifying question state with resource choices');
  // other routes
  const routes = [
    ['06-network-desktop', '/network', '.network-focus, .data-table, main'],
    ['07-case-desktop', '/cases/case-b-water', '.evidence-chain, main'],
  ];
  for (const [name, hash, sel] of routes) {
    await page.goto(`${root}#${hash}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(sel, { timeout: 10000 }).catch(() => {});
    await shot(page, name, `route #${hash}`);
  }
  await context.close();
}
// finance + employee + mobile
{
  const { context, page } = await sessionFor('poster-n', dt);
  await page.goto(`${root}#/finance`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('main', { timeout: 10000 }).catch(() => {});
  await shot(page, '08-finance-desktop', 'route #/finance poster role');
  await context.close();
}
{
  const { context, page } = await sessionFor('employee-n', dt);
  await page.goto(`${root}#/shift`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('main', { timeout: 10000 }).catch(() => {});
  await shot(page, '09-shift-desktop', 'route #/shift employee role');
  await context.close();
}
{
  const { context, page } = await sessionFor('manager-n', mb);
  await page.waitForSelector('.welcome-panel', { timeout: 10000 }).catch(() => {});
  await shot(page, '10-builder-welcome-mobile', 'mobile 390px builder welcome');
  await page.goto(`${root}#/network`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('main', { timeout: 10000 }).catch(() => {});
  await shot(page, '11-network-mobile', 'mobile 390px network');
  await context.close();
}
fs.writeFileSync(`${out}/manifest.json`, JSON.stringify(manifest, null, 2));
console.log(`captured ${manifest.length} shots to ${out}`);
await browser.close();
