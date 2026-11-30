import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = 'https://openwidgets.smiletelfs.dpdns.org';
const PW = fs.readFileSync(process.env.OW_PW_FILE, 'utf8').trim();
const OUT = process.env.OUT_DIR || 'C:\\Users\\dames\\AppData\\Local\\Temp\\ow';

const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + String(e).slice(0, 300)));

await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
await page.fill('#email', 'messnerd0@gmail.com');
await page.fill('#password', PW);
await page.click('#login-submit');
await page.waitForURL('**/teacher/**', { timeout: 20000 });

// find an existing worksheet activity (prefer MOCK SA)
const activities = await page.evaluate(async () => {
  const res = await fetch('/api/activities', { headers: { accept: 'application/json' } });
  const data = await res.json();
  return (data.activities || []).map((a) => ({ id: a.id, title: a.title, status: a.status }));
});
console.log('activities:', JSON.stringify(activities));
const target = activities.find((a) => /MOCK/i.test(a.title)) || activities[0];
if (!target) throw new Error('no activity found');

await page.goto(`${BASE}/teacher/edit?id=${target.id}`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.editor-studio .studio-header', { timeout: 20000 });
await page.waitForSelector('.palette-button', { timeout: 20000 });
await page.waitForTimeout(1200);
await page.screenshot({ path: `${OUT}/ui-editor-top.png` });
await page.screenshot({ path: `${OUT}/ui-editor-full.png`, fullPage: true });

// scroll to palette and screenshot
await page.evaluate(() => document.querySelector('.studio-palette')?.scrollIntoView());
await page.waitForTimeout(400);
await page.screenshot({ path: `${OUT}/ui-editor-palette.png` });

// open first item card area screenshot
const cardCount = await page.locator('.item-card').count();
console.log('item cards:', cardCount, 'palette buttons:', await page.locator('.palette-button').count());
if (cardCount > 0) {
  await page.locator('.item-card').first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/ui-editor-card.png` });
}

console.log('console errors:', errors.length ? errors : 'none');
await browser.close();
