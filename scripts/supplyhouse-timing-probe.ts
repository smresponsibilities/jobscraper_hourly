// scripts/supplyhouse-timing-probe.ts — P5 SupplyHouse browser-proven timing
// (post-run-100 ticket): a local 58-required-control form (the live row's step
// size) filled submission-disabled at a controlled per-fill pace, twice — 5 s
// and 8 s per fill, the ticket's named cases. Reports per-control fill time,
// slowest control, step duration, and the breaker budget math
// (base 90s + 4s/field vs the historical 180s cap vs the earned cap).
// Zero employer contact: the page is served from 127.0.0.1.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'patchright';

const FIELD_COUNT = 58;

function pageHtml(): string {
  return `<!doctype html><html><head><title>supplyhouse-like</title></head><body>
<form id="app">
  <h2>Application form (58 controls)</h2>
  ${Array.from({ length: FIELD_COUNT }, (_, i) => `<label>Control ${i + 1} <input id="f${i}" name="f${i}" required></label>`).join('\n  ')}
  <button type="button" id="next">Next</button>
</form>
</body></html>`;
}

function freeRamGb(): number {
  try {
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    return Math.round((Number(out.trim()) / 1048576) * 100) / 100;
  } catch { return -1; }
}

interface PassResult { paceMs: number; totalMs: number; slowest: { id: string; ms: number }; meanMs: number; budgetBaseMs: number; budgetCap180: number; cap180Verdict: string; earnedCapVerdict: string; }

async function runPass(paceMs: number): Promise<PassResult> {
  const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(pageHtml()); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `sh-${paceMs}-`));
  const times: Array<{ id: string; ms: number }> = [];
  let browser;
  try {
    browser = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true, args: ['--no-first-run', '--disable-background-networking'] });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    const stepStart = Date.now();
    for (let i = 0; i < FIELD_COUNT; i++) {
      const t0 = Date.now();
      await page.fill(`#f${i}`, `value-${i}`, { timeout: 5000 });
      const fillMs = Date.now() - t0;
      times.push({ id: `f${i}`, ms: fillMs });
      const remaining = paceMs - fillMs;
      if (remaining > 0) await page.waitForTimeout(remaining);
    }
    const totalMs = Date.now() - stepStart;
    // Next click: submission-disabled form, button does nothing — the ticket's
    // fill-only rule (never click a real Submit; this local Next is inert).
    await page.click('#next', { timeout: 3000 });
    const slowest = times.reduce((a, b) => (b.ms > a.ms ? b : a));
    const meanMs = Math.round(times.reduce((s, t) => s + t.ms, 0) / times.length);
    const budgetBaseMs = 90_000 + 4_000 * FIELD_COUNT; // base + per-field accrual
    const cap180 = 180_000;
    return {
      paceMs,
      totalMs,
      slowest,
      meanMs,
      budgetBaseMs,
      budgetCap180: cap180,
      cap180Verdict: totalMs > cap180 ? `old cap kills the step at ${Math.round(totalMs / 1000)}s of progressing fills (the live 87snbn failure)` : 'fits under the old 180s cap',
      earnedCapVerdict: totalMs < budgetBaseMs * 2 ? 'earned budget (progressingStepCapMs) keeps the step alive' : 'exceeds even the earned window',
    };
  } finally {
    try { await browser?.close(); } catch { /* closed */ }
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* Windows handle lag */ }
  }
}

(async () => {
  const result: { at: string; freeRamGbAtStart: number; passes: PassResult[]; error?: string } = { at: new Date().toISOString(), freeRamGbAtStart: freeRamGb(), passes: [] };
  try {
    if (result.freeRamGbAtStart >= 0 && result.freeRamGbAtStart < 1.35) throw new Error(`free RAM ${result.freeRamGbAtStart} GB below the 1.35 GB floor; live loop protection`);
    for (const pace of [5_000, 8_000]) {
      const pass = await runPass(pace);
      result.passes.push(pass);
      console.log(`pace=${pace / 1000}s total=${(pass.totalMs / 1000).toFixed(1)}s slowest=${pass.slowest.id}@${pass.slowest.ms}ms mean=${pass.meanMs}ms`);
      console.log(`  ${pass.cap180Verdict}`);
    }
    fs.writeFileSync('out/workhorse-supplyhouse-timing.json', JSON.stringify(result, null, 2));
  } catch (err) {
    result.error = String(err instanceof Error ? err.message : err);
    fs.writeFileSync('out/workhorse-supplyhouse-timing.json', JSON.stringify(result, null, 2));
    console.error(result.error);
    process.exitCode = result.error.includes('RAM') ? 2 : 1;
  }
})();
