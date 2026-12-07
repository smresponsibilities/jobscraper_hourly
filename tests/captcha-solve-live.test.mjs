// tests/captcha-solve-live.test.mjs
// LIVE captcha vision test (POST-RUN-100 "TEST IT"): a local hCaptcha-shaped
// 3x3 grid page, real Chrome, the REAL vision chain (makeVisionSolver with the
// production env — Gemini primary, OmniRoute pooled fallback). Asserts the
// solver returns clicks on the correct tiles, then clicks them in the page and
// verifies the page state. Zero employer contact, zero submission.
// Run: node --import tsx --test tests/captcha-solve-live.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'patchright';
import { makeVisionSolver } from '../scripts/lib/captcha-vision-core.mjs';

// Load .env like the agent does (runner passes it via spawn; tests load direct).
for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
  const m = /^([A-Z_]+)=(.*)$/.exec(line);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}

import { execFileSync } from 'node:child_process';

function freeRamGb() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    return Math.round((Number(out.trim()) / 1048576) * 100) / 100;
  } catch { return -1; }
}

// 9 tiles: index 1 and 7 are buses; the rest are distractors.
const TILES = ['🌳', '🚌', '🐱', '🏠', '🚗', '🐶', '🚌', '☂️', '🚲'];

function pageHtml() {
  return `<!doctype html><html><head><title>captcha-live</title><style>
  body { font-family: sans-serif; background: #fff; margin: 0; padding: 10px; }
  .challenge { font-size: 18px; margin: 8px 0; }
  .grid { display: grid; grid-template-columns: repeat(3, 110px); gap: 6px; }
  .tile { width: 110px; height: 110px; display: flex; align-items: center; justify-content: center;
          font-size: 52px; background: #f0f0f0; border: 2px solid #ccc; cursor: pointer; }
  .tile.selected { border-color: #1866d2; background: #dce9ff; }
  </style></head><body>
  <div class="challenge">Please select all images containing a BUS</div>
  <div class="grid" id="grid">
  ${TILES.map((t, i) => `<div class="tile" data-tile="${i}" data-kind="${t}">${t}</div>`).join('\n  ')}
  </div>
  <script>
  document.querySelectorAll('.tile').forEach(t => t.addEventListener('click', () => t.classList.toggle('selected')));
  </script></body></html>`;
}

test('captcha vision: the solver picks the BUS tiles on a live local grid and the clicks land', { timeout: 180_000 }, async () => {
  const ram = freeRamGb();
  if (ram >= 0 && ram < 1.2) { console.warn(`skipping: free RAM ${ram} GB below 1.2 GB floor`); return; }
  assert.ok(process.env.GEMINI_API_KEY || process.env.OPENROUTER_API_KEY, 'no vision provider key configured');

  const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(pageHtml()); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'captcha-live-'));
  let browser;
  try {
    browser = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome', headless: true, args: ['--no-first-run', '--disable-background-networking'],
    });
    const page = await browser.newPage();
    await page.setViewportSize({ width: 560, height: 480 });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    const shot = await page.screenshot({ type: 'png' });
    const base64 = Buffer.from(shot).toString('base64');

    const solver = makeVisionSolver({
      fetchImpl: fetch,
      geminiKey: process.env.GEMINI_API_KEY,
      openRouterKey: process.env.OPENROUTER_API_KEY,
      openRouterModel: process.env.CAPTCHA_FALLBACK_MODEL,
      openRouterBase: process.env.CAPTCHA_FALLBACK_BASE_URL,
      extras: process.env.OMNIROUTE_BASE_URL ? [{
        name: 'omniroute',
        url: `${process.env.OMNIROUTE_BASE_URL.replace(/\/$/, '')}/chat/completions`,
        headers: process.env.OMNIROUTE_API_KEY ? { Authorization: `Bearer ${process.env.OMNIROUTE_API_KEY}` } : {},
        model: process.env.CAPTCHA_FALLBACK_MODEL || process.env.OMNIROUTE_MODEL || 'auto/best-vision',
      }] : [],
      log: (...a) => console.log('[captcha-live]', ...a),
    });

    const plan = await solver(base64, 'image/png');
    console.log('solver plan:', JSON.stringify({ provider: plan.provider, challengeText: plan.challengeText, clicks: plan.clicks, done: plan.done }));
    assert.ok(plan.clicks.length > 0, 'the solver must return tile clicks for a visible grid');
    assert.match(plan.challengeText, /bus/i, 'the solver must read the challenge text');

    for (const c of plan.clicks) await page.mouse.click(c.x, c.y);
    const selectedKinds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.tile.selected')).map(t => t.dataset.kind));
    console.log('selected tiles:', JSON.stringify(selectedKinds));
    assert.ok(selectedKinds.length > 0, 'at least one tile must be selected after the solve');
    assert.ok(selectedKinds.every(k => k === '🚌'), `every selected tile must be a bus (got ${JSON.stringify(selectedKinds)})`);
  } finally {
    try { await browser?.close(); } catch { /* closed */ }
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* Windows handle lag */ }
  }
});

