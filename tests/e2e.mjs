// End-to-end test: loads the real extension into Chrome (or Edge) with a throwaway profile,
// types into text boxes on a local test page, and checks underlines, cards and fixes.
// Usage: npm test            (headless)
//        HEADFUL=1 npm test  (watch it run)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { serve } from '../scripts/serve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extPath = process.env.EXT_PATH || path.join(root, 'extension');
const shotDir = process.env.SHOT_DIR || path.join(os.tmpdir(), 'redline-test-shots');
fs.mkdirSync(shotDir, { recursive: true });

function findBrowser() {
  const candidates = [
    process.env.BROWSER,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('No Chrome or Edge found. Set BROWSER=/path/to/chrome.');
  return found;
}

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? '  ✓' : '  ✗'} ${msg}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { timeout = 10000, every = 100 } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(every);
  }
  return last;
}

// Reads the overlay's state from the page (the shadow root is open, so the main world can see it).
const overlay = (page) => page.evaluate(() => {
  const host = document.querySelector('redline-overlay');
  if (!host) return { host: false, marks: [], badge: null, card: null, panel: null };
  const s = host.shadowRoot;
  const vis = (el) => el && el.style.display !== 'none' && el.getBoundingClientRect().width > 0;
  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, h: r.height }; };
  const badge = s.querySelector('.badge');
  const card = s.querySelector('.card');
  const panel = s.querySelector('.panel');
  return {
    host: true,
    clips: [...s.querySelectorAll('.clip')].filter(vis).map(rect),
    marks: [...s.querySelectorAll('.mark')].filter(vis).map((m) => ({ ...rect(m), cls: m.className })),
    badge: vis(badge) ? { text: badge.textContent, cls: badge.className, ...rect(badge) } : null,
    card: card ? { text: card.innerText, buttons: [...card.querySelectorAll('button')].map((b) => ({ text: b.innerText, ...rect(b) })) } : null,
    panel: panel ? { text: panel.innerText, items: [...panel.querySelectorAll('.item')].map((b) => ({ text: b.innerText, ...rect(b) })) } : null,
  };
});

async function hoverUntilCard(page, predicate) {
  const { marks } = await overlay(page);
  for (const m of marks) {
    await page.mouse.move(m.x, m.y + m.h / 2 - 2);
    const st = await until(async () => { const o = await overlay(page); return o.card && o; }, { timeout: 1500 });
    if (st && st.card && predicate(st.card.text)) return st;
    await page.mouse.move(5, 5);
    await sleep(450);
  }
  return null;
}

const server = await serve(0);
const base = `http://127.0.0.1:${server.address().port}`;
const executablePath = findBrowser();
console.log(`Browser: ${executablePath}`);

const browser = await puppeteer.launch({
  executablePath,
  headless: !process.env.HEADFUL,
  pipe: true,
  enableExtensions: [extPath],
  args: ['--no-first-run', '--no-default-browser-check', '--window-size=900,900'],
  defaultViewport: { width: 860, height: 860 },
});

const swErrors = [];
try {
  const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 15000 });
  const extId = new URL(swTarget.url()).host;
  const sw = await swTarget.worker();
  sw.on('console', (m) => { if (m.type() === 'error') swErrors.push(m.text()); });
  console.log(`Extension loaded: ${extId}`);

  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(`${base}/tests/fixture.html`);

  console.log('\nTextarea');
  await page.click('#ta');
  const t0 = Date.now();
  await page.keyboard.type('I has a apple. We goes too the store tomorow.');
  let st = await until(async () => { const o = await overlay(page); return o.marks.length >= 3 && o; }, { timeout: 15000 });
  ok(st && st.marks.length >= 3, `underlines appear (${st ? st.marks.length : 0} marks, ${Date.now() - t0} ms after typing started)`);
  ok(st && st.badge && /^\d+$/.test(st.badge.text), `badge shows a count (${st && st.badge && st.badge.text})`);
  const taBox = await page.$eval('#ta', (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
  ok(st && st.marks.every((m) => m.left >= taBox.left && m.top >= taBox.top && m.left + m.w <= taBox.right && m.top + m.h <= taBox.bottom),
    'underlines sit inside the textarea');
  await page.screenshot({ path: path.join(shotDir, '1-textarea.png') });

  st = await hoverUntilCard(page, (t) => /tomorow/.test(t));
  ok(!!st, 'hovering the misspelling opens a card');
  if (st) {
    await page.screenshot({ path: path.join(shotDir, '2-card.png') });
    const fix = st.card.buttons.find((b) => /tomorrow/.test(b.text));
    ok(!!fix, `card offers "tomorrow" (${st.card.buttons.map((b) => b.text.replace(/\n/g, ' ')).join(' | ')})`);
    if (fix) {
      await page.mouse.click(fix.x, fix.y);
      const value = await until(() => page.$eval('#ta', (el) => (/tomorrow\./.test(el.value) ? el.value : null)), { timeout: 3000 });
      ok(!!value, `clicking the fix updates the text: "${value}"`);
      ok(await page.evaluate(() => document.activeElement.id === 'ta'), 'focus stays in the textarea');
      await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.up('Control');
      ok(await page.$eval('#ta', (el) => /tomorow\./.test(el.value)), 'Ctrl+Z undoes the fix');
      await page.keyboard.down('Control'); await page.keyboard.press('y'); await page.keyboard.up('Control');
    }
  }

  console.log('\nRich text (contenteditable)');
  await page.click('#ce p:last-child');
  const ceBox = await page.$eval('#ce', (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
  st = await until(async () => {
    const o = await overlay(page);
    const b = o.badge;
    return b && /\d/.test(b.text) && b.x > ceBox.left && b.x < ceBox.right && b.y > ceBox.top && b.y < ceBox.bottom && o;
  }, { timeout: 8000 });
  ok(st && st.badge,`badge appears for the editor (${st && st.badge && st.badge.text})`);
  await page.mouse.click(st.badge.x, st.badge.y);
  st = await until(async () => { const o = await overlay(page); return o.panel && o; }, { timeout: 3000 });
  ok(st && st.panel, 'clicking the badge lists suggestions');
  if (st && st.panel) {
    await page.screenshot({ path: path.join(shotDir, '3-panel.png') });
    const item = st.panel.items.find((i) => /definitely/.test(i.text));
    ok(!!item, `list includes "definately → definitely" (${st.panel.items.length} items)`);
    if (item) {
      await page.mouse.click(item.x, item.y);
      const html = await until(() => page.$eval('#ce', (el) => (/definitely/.test(el.innerHTML) ? el.innerHTML : null)), { timeout: 3000 });
      ok(html && /<i>definitely<\/i>/.test(html), 'fix applied inside the italic text, formatting kept');
    }
  }
  st = await overlay(page);
  const inTa = await page.$eval('#ta', (el, marks) => {
    const r = el.getBoundingClientRect();
    return marks.filter((m) => m.top >= r.top && m.top <= r.bottom).length;
  }, st.marks);
  ok(inTa > 0, `the textarea keeps its underlines after clicking into another box (${inTa})`);

  console.log('\nBoxes Redline should leave alone');
  await page.click('#single');
  await sleep(1200);
  st = await overlay(page);
  ok(!st.badge, 'single-line inputs are skipped');
  await page.click('#optout');
  await sleep(1200);
  st = await overlay(page);
  ok(!st.badge, 'data-gramm="false" boxes are skipped');

  console.log('\nLong text in a scrolling box');
  await page.click('#long');
  const para = 'Their are many reasons to write clearly. ';
  await page.$eval('#long', (el, p) => { el.value = p.repeat(60); el.dispatchEvent(new Event('input', { bubbles: true })); }, para);
  st = await until(async () => { const o = await overlay(page); return o.badge && /\d/.test(o.badge.text) && o; }, { timeout: 8000 });
  const longBox = await page.$eval('#long', (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
  ok(st && st.clips.some((c) => c.left >= longBox.left && c.top >= longBox.top && c.left + c.w <= longBox.right && c.top + c.h <= longBox.bottom),
    'underlines are clipped to the visible part of a scrolling box');
  const before = st && st.marks.filter((m) => m.top >= longBox.top && m.top <= longBox.bottom).map((m) => Math.round(m.top));
  await page.$eval('#long', (el) => { el.scrollTop = 60; });
  await sleep(300);
  st = await overlay(page);
  const after = st.marks.filter((m) => m.top >= longBox.top && m.top <= longBox.bottom).map((m) => Math.round(m.top));
  ok(before && after.length && after[0] !== before[0], 'underlines move when the box scrolls');

  console.log('\nIframe');
  const frame = page.frames().find((f) => f !== page.mainFrame());
  if (frame) {
    await frame.click('#inner');
    const fst = await until(() => frame.evaluate(() => {
      const host = document.querySelector('redline-overlay');
      return host ? [...host.shadowRoot.querySelectorAll('.mark')].filter((m) => m.style.display !== 'none').length : 0;
    }), { timeout: 8000 });
    ok(fst > 0, `works inside iframes (${fst} marks)`);
  } else ok(false, 'iframe found');

  console.log('\nSettings');
  await sw.evaluate(() => chrome.storage.local.set({ settings: { enabled: false } }));
  await sleep(600);
  st = await overlay(page);
  ok(st.marks.length === 0 && !st.badge, 'turning Redline off removes everything');
  await sw.evaluate(() => chrome.storage.local.set({ settings: { enabled: true } }));
  await page.click('#ta');
  st = await until(async () => { const o = await overlay(page); return o.marks.length > 0 && o; }, { timeout: 8000 });
  ok(!!st, 'turning it back on restores checking');

  console.log('\nPersonal dictionary');
  await page.$eval('#ta', (el) => { el.value = 'Zorblax is fun.'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  st = await until(async () => { const o = await overlay(page); return o.badge && o.badge.text === '1' && o; }, { timeout: 6000 });
  ok(!!st, 'an unknown word is flagged first');

  const popup = await browser.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForSelector('#words li');
  await popup.click('#dict summary');
  await popup.type('#newWord', 'Zorblax');
  await popup.click('#addWord button');
  const words = await until(() => popup.$$eval('#words li span', (els) => els.map((e) => e.textContent)).then((w) => (w.length ? w : null)), { timeout: 3000 });
  ok(words && words.includes('Zorblax'), 'the popup adds a word to the personal dictionary');
  await popup.screenshot({ path: path.join(shotDir, '4-popup.png') });

  await page.bringToFront();
  st = await until(async () => { const o = await overlay(page); return o.badge && o.badge.text === '✓' && o; }, { timeout: 6000 });
  ok(!!st, 'open boxes re-check right away, and the word is no longer flagged');

  await popup.bringToFront();
  await popup.click('#words li button');
  await popup.close();
  await page.bringToFront();
  st = await until(async () => { const o = await overlay(page); return o.badge && o.badge.text === '1' && o; }, { timeout: 6000 });
  ok(!!st, 'removing the word flags it again');

  console.log('\nSuggestion ranking');
  await page.$eval('#ta', (el) => { el.value = 'The results are suprising, but I mispelled untill now.'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  st = await until(async () => { const o = await overlay(page); return o.badge && o.badge.text === '3' && o; }, { timeout: 6000 });
  ok(!!st, `three misspellings flagged (${st && st.badge && st.badge.text})`);
  if (st) {
    await page.mouse.click(st.badge.x, st.badge.y);
    st = await until(async () => { const o = await overlay(page); return o.panel && o; }, { timeout: 3000 });
    // Each panel row reads "<typo> <top fix>", followed by the explanation.
    const tops = await page.evaluate(() => [...document.querySelector('redline-overlay').shadowRoot.querySelectorAll('.panel .item .row')]
      .map((r) => r.lastElementChild.textContent.trim()));
    ok(tops.includes('surprising') && !tops.includes('sup rising'), `"suprising" → "surprising", not "sup rising" (${tops.join(' / ')})`);
    ok(tops.includes('misspelled'), '"mispelled" → "misspelled", not "mi spelled"');
    ok(tops.includes('until'), '"untill" → "until", not "distill"');
    await page.keyboard.press('Escape');
  }

  console.log('\nWebsite demo (extension installed)');
  const site = await browser.newPage();
  await site.goto(`${base}/`);
  await site.waitForFunction(() => /Ready/.test(document.getElementById('demo-status').textContent), { timeout: 20000 });
  await site.click('textarea');
  const hosts = await until(() => site.evaluate(() => {
    const all = document.querySelectorAll('redline-overlay');
    const marks = [...all].flatMap((h) => [...h.shadowRoot.querySelectorAll('.mark')]).filter((m) => m.style.display !== 'none');
    return marks.length ? { hosts: all.length, marks: marks.length } : null;
  }), { timeout: 8000 });
  ok(hosts && hosts.hosts === 1, `demo runs exactly one checker even with the extension installed (${hosts && hosts.hosts} overlays, ${hosts && hosts.marks} marks)`);
  await site.screenshot({ path: path.join(shotDir, '5-site.png'), fullPage: true });

  ok(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors.join('; ')}` : ''}`);
  ok(swErrors.length === 0, `no background errors${swErrors.length ? `: ${swErrors.join('; ')}` : ''}`);
} catch (err) {
  console.error(err);
  failures++;
} finally {
  await browser.close();
  server.close();
}

console.log(`\nScreenshots: ${shotDir}`);
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
