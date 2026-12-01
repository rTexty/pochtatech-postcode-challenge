import { chromium } from 'playwright-core';
import fs from 'node:fs';
const out = 'unslop-audit';
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: '/Applications/Chromium.app/Contents/MacOS/Chromium', headless: true });
async function login(user) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'ru-RU' });
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:7302/re/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 10000 });
  await page.locator('input').nth(0).fill(user);
  await page.locator('input[type=password]').fill('balans-demo-7302');
  await page.getByRole('button', { name: 'Войти в рабочее место' }).click();
  await page.waitForTimeout(1600);
  return { ctx, page };
}
async function shot(page, name, hash, sel = 'main') {
  if (hash) { await page.goto(`http://127.0.0.1:7302/re/#${hash}`, { waitUntil: 'domcontentloaded' }); }
  await page.waitForSelector(sel, { timeout: 9000 }).catch(() => {});
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/${name}.png` });
}
{
  const { ctx, page } = await login('manager-n');
  await shot(page, 'm-welcome', null, '.welcome-panel');
  await shot(page, 'm-network', '/network');
  await shot(page, 'm-cases', '/cases');
  await shot(page, 'm-case', '/cases/case-b-water');
  await shot(page, 'm-shift', '/shift');
  await shot(page, 'm-work', '/work');
  await ctx.close();
}
{
  const { ctx, page } = await login('poster-n');
  await shot(page, 'p-landing', null);
  await shot(page, 'p-finance', '/finance');
  await shot(page, 'p-audit', '/audit');
  await ctx.close();
}
{
  const { ctx, page } = await login('employee-n');
  await shot(page, 'e-shift', '/shift');
  await ctx.close();
}
{
  const { ctx, page } = await login('it-n');
  await shot(page, 'it-config', '/config');
  await ctx.close();
}
console.log('audit shots done');
await browser.close();
