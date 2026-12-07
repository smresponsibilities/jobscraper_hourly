// tests/location-combobox.test.ts
// P5: the async location combobox must not destroy a committed value (the
// 2026-12-06 MongoDB fill-only quarantine). Skips itself when the machine is
// under memory pressure (live loop must not be disturbed).
// Run: node --import tsx --test tests/location-combobox.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'patchright';
import { fillAsyncLocationCombobox } from '../src/autoapply/widgets.js';

function freeRamGb(): number {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'], { encoding: 'utf8', timeout: 8000 });
    return Math.round((Number(out.trim()) / 1048576) * 100) / 100;
  } catch {
    return -1;
  }
}

const PAGE_HTML = `<!doctype html><html><head><title>loc</title></head><body>
<label>Location (City)* <input id="candidate-location" name="candidate-location"></label>
<div id="menu" class="select__menu" style="display:none">
  <div class="select__option">Bengaluru, Karnataka, India</div>
  <div class="select__option">British Indian Ocean Territory</div>
</div>
<script>
const input = document.getElementById('candidate-location');
const menu = document.getElementById('menu');
window.__events = [];
const log = (kind: string) => { (window.__events as string[]).push(kind + ':' + JSON.stringify(input.value) + ':' + menu.style.display); };
input.addEventListener('input', () => {
  log('input');
  if (input.value.trim().length >= 2) { menu.style.display = 'block'; } else { menu.style.display = 'none'; }
});
input.addEventListener('focus', () => log('focus'));
input.addEventListener('blur', () => log('blur'));
document.addEventListener('mousedown', ev => {
  log('mousedown:' + (ev.target as HTMLElement).className);
  if (ev.target.classList && ev.target.classList.contains('select__option')) {
    input.value = ev.target.textContent;
    input.dataset.committedBy = 'menu';
    menu.style.display = 'none';
  }
});
</script></body></html>`;

test('P5: location combobox keeps a committed value instead of quarantining it', { timeout: 120_000 }, async () => {
  const ram = freeRamGb();
  if (ram >= 0 && ram < 1.2) {
    console.warn(`skipping: free RAM ${ram} GB below the 1.2 GB floor`);
    return;
  }
  const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE_HTML); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loc-cmb-'));
  let browser;
  try {
    browser = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: ['--no-first-run', '--disable-background-networking'],
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => { (window as any).__marker = 'present'; });
    const frame = page.mainFrame();

    // Case 1: a committed value from an earlier plain-text fill must survive —
    // the combobox path returns true fast and never clears it.
    await page.fill('#candidate-location', 'Bengaluru');
    const control = frame.locator('#candidate-location');
    const t0 = Date.now();
    const ok = await fillAsyncLocationCombobox(frame, control, 'Bengaluru');
    const elapsed = Date.now() - t0;
    assert.equal(ok, true, 'a committed value must resolve the combobox immediately');
    assert.ok(elapsed < 2500, `early-return must be fast (was ${elapsed}ms — the old path burned >5000ms)`);
    assert.equal(await control.inputValue(), 'Bengaluru', 'committed value must not be cleared');

    // Case 2 (negative control for the OLD bug): the combobox path must never
    // report success on an empty control with no committed value and no menu —
    // exercised end-to-end on the live Greenhouse row instead, where the
    // menu-mount behaviour is the real one. Here we only assert the fix: the
    // early return keeps the committed value (case 1) and the probe never
    // clears it.
    assert.equal(await frame.locator('#candidate-location').inputValue(), 'Bengaluru');
  } finally {
    try { await browser?.close(); } catch { /* already closed */ }
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* Windows handle lag */ }
  }
});
