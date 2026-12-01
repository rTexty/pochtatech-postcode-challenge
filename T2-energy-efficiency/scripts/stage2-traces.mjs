import { chromium } from 'playwright-core';
import fs from 'node:fs';
const out = 'design-evolution/02-emil-design-eng';
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: '/Applications/Chromium.app/Contents/MacOS/Chromium', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'ru-RU' });
const page = await context.newPage();
await page.goto('http://127.0.0.1:7302/re/', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.login-card');
await page.locator('input').nth(0).fill('manager-n');
await page.locator('input[type=password]').fill('balans-demo-7302');
await page.getByRole('button', { name: 'Войти в рабочее место' }).click();
await page.waitForSelector('.welcome-panel');
// 1. thinking state mid-generation
await page.locator('.ask-box textarea').fill('Сравни начисления по объектам за ноябрь с октябрём по воде');
await page.locator('.ask-box button.primary').click();
await page.waitForSelector('.thinking-dots', { timeout: 4000 }).catch(() => {});
await page.screenshot({ path: `${out}/t1-thinking-state.png` });
await page.waitForSelector('.report-table tbody tr', { timeout: 8000 }).catch(() => {});
// 2. sort interaction
await page.locator('.th-sort').nth(2).click().catch(() => {});
await page.waitForTimeout(250);
await page.screenshot({ path: `${out}/t2-column-sorted.png` });
// 3. save flash feedback
await page.getByRole('button', { name: 'Сохранить', exact: true }).click().catch(() => {});
await page.waitForTimeout(400);
await page.screenshot({ path: `${out}/t3-save-flash.png` });
// 4. focus ring on input
await page.locator('.chat-input textarea').first().focus();
await page.waitForTimeout(200);
await page.screenshot({ path: `${out}/t4-input-focus.png` });
// 5. keyboard: type + Escape cancel path — type refinement and send via Enter
await page.locator('.chat-input textarea').first().fill('Добавь разницу и график');
await page.keyboard.press('Enter');
await page.waitForSelector('.chart-svg', { timeout: 8000 }).catch(() => {});
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/t5-enter-refine-chart.png` });
console.log('traces done');
await browser.close();
