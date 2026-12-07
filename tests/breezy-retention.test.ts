// tests/breezy-retention.test.ts
// P5 Breezy acceptance (POST-RUN-100 ticket): local ATS-shaped page with two
// similarly named section-question controls and a rerender that clears a
// free-typed city on blur (the Inallmedia question_0 behavior). Only the
// intended value must persist, and the location routing must engage from the
// DOM label even though the adapter passes a section-local id with no label.
// Skips itself under memory pressure (the live loop must not be disturbed).
// Run: node --import tsx --test tests/breezy-retention.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'patchright';
import { isLocationAutocompleteField, recommitControlValue } from '../src/autoapply/widgets.js';

function freeRamGb(): number {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'], { encoding: 'utf8', timeout: 8000 });
    return Math.round((Number(out.trim()) / 1048576) * 100) / 100;
  } catch {
    return -1;
  }
}

const PAGE_HTML = `<!doctype html><html><head><title>breezy-like</title></head><body>
<form>
  <fieldset>
    <legend>Additional questions</legend>
          <!-- Mirrors the 2026-12-07 live capture: no id, no label element, no
           aria — the prompt is a preceding <h3> sibling. -->
      <h3>Where are you currently based (City, Country)? *</h3>
      <input name="section_1747783397549_question_0" autocomplete="off">
    <div id="q0-menu" style="display:none">
      <div class="breezy-option">Bengaluru, Karnataka, India</div>
      <div class="breezy-option">Mumbai, Maharashtra, India</div>
    </div>
    <label for="section_1747783397549_question_1">Preferred working shift? *</label>
    <input id="section_1747783397549_question_1" name="section_1747783397549_question_1" autocomplete="off">
  </fieldset>
</form>
<script>
const q0 = document.querySelector('input[name="section_1747783397549_question_0"]');
const q1 = document.getElementById('section_1747783397549_question_1');
const menu = document.getElementById('q0-menu');
window.__cleared = [];
q0.addEventListener('input', () => { menu.style.display = q0.value.trim().length >= 2 ? 'block' : 'none'; });
q0.addEventListener('blur', () => {
  // Breezy's city widget: a typed value that was never selected from the
  // dropdown is discarded shortly after blur (rerender clears the field).
  setTimeout(() => {
    if (q0.dataset.committedBy !== 'menu' && q0.value.trim().length > 0) {
      window.__cleared.push(q0.value);
      q0.value = '';
      menu.style.display = 'none';
    }
  }, 250);
});
document.addEventListener('mousedown', (ev) => {
  const t = ev.target;
  if (t.classList && t.classList.contains('breezy-option')) {
    q0.value = t.textContent;
    q0.dataset.committedBy = 'menu';
    menu.style.display = 'none';
  }
});
// WAI-ARIA combobox: Enter commits the currently highlighted (first) option.
q0.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && menu.style.display === 'block') {
    const option = menu.querySelector('.breezy-option');
    if (option) {
      q0.value = option.textContent;
      q0.dataset.committedBy = 'menu';
      menu.style.display = 'none';
    }
  }
});
q1.addEventListener('blur', () => {}); // normal control: value persists
</script></body></html>`;

// Mirrors the runner-phase wipe isolated on 2026-12-07 (capture v3 + breezy7/8
// logs): a plain load never clears question_0 — the wipe is triggered by the
// runner's own later interaction with the paired question_1 SELECT, whose
// change handler re-renders the question section and rebuilds question_0 from
// framework state that never received the committed value. The rebuilt input
// has no id and loses any injected data-autoapply-* attributes (the locator
// the fill phase remembered can no longer resolve it), which is why the fix
// must re-commit the LIVE invalid control by name.
const PAGE_HTML2 = `<!doctype html><html><head><title>breezy-like-2</title></head><body>
<form>
  <fieldset>
    <legend>Additional questions</legend>
    <h3>Where are you currently based (City, Country)? *</h3>
    <input name="section_1747783397549_question_0" autocomplete="off" required>
    <label for="section_1747783397549_question_1">Preferred working shift? *</label>
    <select id="section_1747783397549_question_1" name="section_1747783397549_question_1" required>
      <option value="">Choose…</option>
      <option>Night shift</option>
      <option>Morning shift</option>
    </select>
  </fieldset>
</form>
<script>
const fieldset = document.querySelector('fieldset');
document.getElementById('section_1747783397549_question_1').addEventListener('change', () => {
  // Framework-state re-render: rebuild question_0 empty, dropping runtime attributes.
  const old = fieldset.querySelector('input[name="section_1747783397549_question_0"]');
  if (!old) return;
  const fresh = document.createElement('input');
  fresh.name = 'section_1747783397549_question_0';
  fresh.autocomplete = 'off';
  fresh.required = true;
  old.replaceWith(fresh);
  window.__rebuilt = (window.__rebuilt || 0) + 1;
});
</script></body></html>`;

test('P5 Breezy: the runner-phase section re-render wipes question_0, and the name-matched live-control re-commit restores it', { timeout: 120_000 }, async () => {
  const ram = freeRamGb();
  if (ram >= 0 && ram < 1.2) {
    console.warn(`skipping: free RAM ${ram} GB below the 1.2 GB floor`);
    return;
  }
  const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE_HTML2); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'breezy-ret2-'));
  let browser;
  try {
    browser = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: ['--no-first-run', '--disable-background-networking'],
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    const frame = page.mainFrame();
    const value = 'Bengaluru, Karnataka, India';
    const q0 = frame.locator('input[name="section_1747783397549_question_0"]');
    const q1 = frame.locator('#section_1747783397549_question_1');

    // Fill phase: the committed value lands (native-setter commit, as the runner does).
    assert.equal(await recommitControlValue(q0, value), true, 'the initial commit must hold on a live control');

    // The paired select re-renders the section: question_0 is rebuilt empty.
    await q1.selectOption('Night shift');
    await page.waitForTimeout(200);

    // Defect reproduction (negative control): the rebuilt control is empty and
    // browser-native validation flags it — the exact "Please fill out this
    // field" park from the live Inallmedia rows.
    assert.equal(await q0.inputValue(), '', 'the section re-render wiped the committed value (defect reproduced)');
    assert.equal(await q0.evaluate((el) => (el as HTMLInputElement).matches(':invalid')), true, 'the rebuilt required control is invalid while empty');

    // Fix path (positive): the runner's validation rescue re-commits the LIVE
    // invalid control located by name — not the stale remembered element.
    assert.equal(await recommitControlValue(q0, value, false), true, 'the live-control re-commit must hold on the rebuilt element');
    assert.equal(await q0.inputValue(), value, 'the intended value persists after the rescue');
    assert.equal(await q0.evaluate((el) => (el as HTMLInputElement).matches(':invalid')), false, 'the rebuilt control validates after the rescue');
    assert.equal(await q1.inputValue(), 'Night shift', 'the sibling select keeps its own value — only the intended value was re-committed');

    // Guard: a re-commit against a control that no longer exists fails safe.
    await q0.evaluate((el) => el.remove());
    assert.equal(await recommitControlValue(q0, value), false, 'a stale locator must fail safe instead of stalling');
  } finally {
    try { await browser?.close(); } catch { /* already closed */ }
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* Windows handle lag */ }
  }
});

test('P5 Breezy: section-question routing reads the DOM label and the selected city persists past the rerender', { timeout: 120_000 }, async () => {
  const ram = freeRamGb();
  if (ram >= 0 && ram < 1.2) {
    console.warn(`skipping: free RAM ${ram} GB below the 1.2 GB floor`);
    return;
  }
  const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE_HTML); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'breezy-ret-'));
  let browser;
  try {
    browser = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: ['--no-first-run', '--disable-background-networking'],
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    const frame = page.mainFrame();
    const q0 = frame.locator('input[name="section_1747783397549_question_0"]');
    const q1 = frame.locator('#section_1747783397549_question_1');

    // Routing: the section-local id carries no location hint, so the label read
    // must decide — question_0 is a city prompt, question_1 is not.
    assert.equal(await isLocationAutocompleteField(frame, q0, 'section_1747783397549_question_0', ''), true, 'question_0 must route as a location autocomplete from its DOM label');
    assert.equal(await isLocationAutocompleteField(frame, q1, 'section_1747783397549_question_1', ''), false, 'the similarly named non-location control must not route as location');

    // Defect reproduction: the old generic fill + blur loses the value.
    await q0.fill('Bengaluru, Karnataka, India');
    await q1.fill('Night shift');
    await q0.blur();
    await page.waitForTimeout(450);
    assert.equal(await q0.inputValue(), '', 'the page clears a free-typed city after blur (defect reproduced)');

    // Fix path: re-commit + ArrowDown/Enter selects the suggestion; the value
    // persists past the rerender window while the sibling control keeps its own value.
    await q0.fill('Bengaluru');
    await q0.press('ArrowDown');
    await q0.press('Enter');
    await q0.blur();
    await page.waitForTimeout(450);
    assert.equal(await q0.inputValue(), 'Bengaluru, Karnataka, India', 'the selected suggestion persists past the rerender');
    assert.equal(await q1.inputValue(), 'Night shift', 'the similarly named sibling keeps its own value');
  } finally {
    try { await browser?.close(); } catch { /* already closed */ }
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* Windows handle lag */ }
  }
});
