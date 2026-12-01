import { chromium } from 'playwright-core';
import fs from 'node:fs';

const executablePath = process.env.CHROMIUM_PATH || '/Applications/Chromium.app/Contents/MacOS/Chromium';
const base = process.env.BALANCE_URL || 'http://127.0.0.1:7302';
const root = `${base.replace(/\/$/, '')}/re/`;
const out = new URL('../evidence/reconstruction/', import.meta.url).pathname;
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath, headless: true });
const apiResponses = [];

async function sessionFor(login) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'ru-RU' });
  const page = await context.newPage();
  page.on('response', (res) => { if (res.url().includes('/api/') && res.status() >= 400) apiResponses.push(`${res.status()} ${res.url()}`); });
  await page.goto(root, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 10000 });
  if (login === 'manager-n') await page.screenshot({ path: `${out}/00-login.png` });
  await page.locator('input').nth(0).fill(login);
  await page.locator('input[type=password]').fill('balans-demo-7302');
  await page.getByRole('button', { name: 'Войти в рабочее место' }).click();
  await page.waitForSelector('.app-shell', { timeout: 10000 });
  return { context, page };
}
async function shot(page, name, path, selector) {
  await page.goto(`${root}#${path}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(selector, { timeout: 10000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/${name}.png` });
}
{
  const { context, page } = await sessionFor('manager-n');
  await shot(page, '01-brief', '/today', '.watts-page');
  await page.getByRole('button', { name: 'Далее' }).click();
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${out}/01-report-library.png` });
  await shot(page, '01-network', '/network', '.network-focus');
  await shot(page, '02-branch', '/branches/N-B', '.resource-matrix');
  await shot(page, '03-case', '/cases/case-b-water', '.evidence-chain');
  await context.close();
}
{
  const { context, page } = await sessionFor('poster-n');
  await shot(page, '04-finance', '/finance', '.data-table');
  await context.close();
}
{
  const { context, page } = await sessionFor('employee-n');
  await shot(page, '05-shift', '/shift', '.reading-row');
  await context.close();
}
{
  const { context, page } = await sessionFor('it-n');
  await shot(page, '06-config', '/config', '.config-editor');
  await context.close();
}
console.log(JSON.stringify({ apiResponses, screenshots: fs.readdirSync(out).filter((x) => x.endsWith('.png')) }, null, 2));
await browser.close();
