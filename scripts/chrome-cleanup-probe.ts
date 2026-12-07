// scripts/chrome-cleanup-probe.ts
// CHROME-01 C1/C2 + P5/FORM-01 25-field unchanged-Next capture, in ONE local
// Chrome session (temp profile, --autoapply-owner token, fake dispatch — no
// employer contact, no queue writes).
//   C1: samples before launch / during fill / after context close / after
//       teardown via scripts/measure-chrome-ram.ps1 (private bytes + free RAM).
//   C2: verifies no owned chrome.exe survives teardown and measures close
//       latency. Records owned survivors separately.
//   P5: drives a local two-step form whose Next does NOT advance (step
//       identity recorded before/after, visible validation state captured),
//       plus the negative control where Next DOES advance.
// Run: node --import tsx scripts/chrome-cleanup-probe.ts
import { chromium } from 'patchright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { recordOwnerToken } from '../src/autoapply/owner-token.js';

const ROOT = path.resolve('.');

function freeRamGb(): number {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'], { encoding: 'utf8', timeout: 8000 });
    return Math.round((Number(out.trim()) / 1048576) * 100) / 100;
  } catch {
    return -1;
  }
}

function sample(label: string): void {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'measure-chrome-ram.ps1'), '-Label', label], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { /* sampling is best-effort */ }
}

function ownedChromeCount(token: string): number {
  try {
    const script = `$c = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { ([string]$_.CommandLine).Contains('--autoapply-owner=${token}') }); $c.Count`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 10000 });
    return Number(out.trim()) || 0;
  } catch {
    return -1;
  }
}

const UNCHANGED_NEXT_HTML = `<!doctype html><html><head><title>Probe Fixture</title></head>
<body>
<div id="step-identity">step-1-token</div>
<form id="form" novalidate>
  <div id="step1">
    ${Array.from({ length: 25 }, (_, i) => `<label>Field ${i + 1} <input id="f${i}" required></label>`).join('\n    ')}
    <label>Notice period (exact words required) <textarea id="note" required minlength="40"></textarea></label>
    <button type="button" id="next" onclick="onNext()">Next</button>
  </div>
  <div id="step2" style="display:none">Step 2 content <button type="button" id="noop">noop</button></div>
</form>
<script>
window.__advances = new URLSearchParams(location.search).get('advance') === '1';
window.__stepToken = 'step-1-' + Math.random().toString(36).slice(2, 10);
document.getElementById('step-identity').textContent = window.__stepToken;
function onNext() {
  const invalid = [...document.querySelectorAll('#step1 :invalid')];
  invalid.forEach(el => el.setAttribute('aria-invalid', 'true'));
  const bad = document.getElementById('note');
  if (bad && bad.value.trim().length < 40) { bad.setAttribute('data-error', 'answer too short for the required notice-period prompt'); }
  if (window.__advances && invalid.length === 0) {
    document.getElementById('step1').style.display = 'none';
    document.getElementById('step2').style.display = 'block';
    window.__stepToken = 'step-2-' + Math.random().toString(36).slice(2, 10);
    document.getElementById('step-identity').textContent = window.__stepToken;
  }
}
</script></body></html>`;

async function runFixture(advance: boolean, results: Record<string, unknown>): Promise<void> {
  const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(UNCHANGED_NEXT_HTML); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}/?advance=${advance ? '1' : '0'}`;
  const token = randomUUID();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-profile-'));
  recordOwnerToken(path.join(ROOT, 'state', 'autoapply', 'browser-owner-registry.jsonl'), { token, workerPid: process.pid, at: new Date().toISOString() });
  sample(`probe-${advance ? 'advance' : 'stall'}-before-launch`);
  const t0 = Date.now();
  const browser = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless: true,
    args: [`--autoapply-owner=${token}`, '--no-first-run', '--disable-background-networking'],
  });
  const launchMs = Date.now() - t0;
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 25; i++) await page.fill(`#f${i}`, `value-${i}`);
  // The stall fixture keeps the required textarea invalid (validation capture);
  // the advancing control fills it validly so Next is expected to move the step.
  await page.fill('#note', advance ? 'Two years notice period with three months served' : 'too short');
  await page.click('#note');
  await page.click('#f0');
  sample(`probe-${advance ? 'advance' : 'stall'}-during-fill`);
  const stepBefore = await page.textContent('#step-identity');
  const invalidBefore = await page.locator('#step1 [aria-invalid="true"]').count();
  await page.click('#next');
  await page.waitForTimeout(300);
  const stepAfter = await page.textContent('#step-identity');
  const invalidAfter = await page.locator('#step1 [aria-invalid="true"]').count();
  const noteError = await page.getAttribute('#note', 'data-error');
  sample(`probe-${advance ? 'advance' : 'stall'}-after-next`);
  const tClose = Date.now();
  await browser.close(); // persistent context close == whole browser teardown
  const contextCloseMs = Date.now() - tClose;
  sample(`probe-${advance ? 'advance' : 'stall'}-after-context-close`);
  const browserCloseMs = 0;
  await new Promise(r => setTimeout(r, 800));
  const survivors = ownedChromeCount(token);
  sample(`probe-${advance ? 'advance' : 'stall'}-after-teardown`);
  const key = advance ? 'advance' : 'stall';
  results[key] = {
    url,
    launchMs,
    contextCloseMs,
    browserCloseMs,
    stepBefore,
    stepAfter,
    stepIdentityChanged: stepBefore !== stepAfter,
    invalidControlsAfterBlur: invalidBefore,
    invalidControlsAfterNext: invalidAfter,
    requiredTextareaError: noteError,
    ownedSurvivorsAfterTeardown: survivors,
    freeRamGbAfterTeardown: freeRamGb(),
  };
  server.close();
  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* temp best-effort */ }
}

async function main(): Promise<void> {
  const ram = freeRamGb();
  if (ram >= 0 && ram < 1.2) {
    console.error(`[PROBE] aborting: free RAM ${ram} GB below the 1.2 GB floor (live gate must not be disturbed)`);
    process.exit(2);
  }
  sample('probe-start');
  const results: Record<string, unknown> = { startedAt: new Date().toISOString(), freeRamGbAtStart: ram };
  await runFixture(false, results); // unchanged-Next fixture
  await runFixture(true, results);  // advancing negative control
  results.finishedAt = new Date().toISOString();
  const outPath = path.join(ROOT, 'out', 'chrome-cleanup-probe.json');
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2), 'utf8');
  console.log(`[PROBE] wrote ${outPath}`);
}

main().catch(err => { console.error('[PROBE] fatal:', err instanceof Error ? err.stack : String(err)); process.exit(1); });
