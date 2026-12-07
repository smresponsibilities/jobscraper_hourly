// scripts/debug-breezy-routing.cjs — one-shot probe: load the same fixture
// markup as tests/breezy-retention.test.ts and print what
// isLocationAutocompleteField's evaluate actually returns.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('patchright');

const testSrc = fs.readFileSync('tests/breezy-retention.test.ts', 'utf8');
const m = testSrc.match(/const PAGE_HTML = `([\s\S]*?)`;/);
if (!m) { console.error('PAGE_HTML not found in test'); process.exit(1); }
const html = m[1].replace(/\\`/g, '`');

(async () => {
  const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(html); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'breezy-dbg-'));
  const browser = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true, args: ['--no-first-run'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
  const q0 = page.locator('input[name="section_1747783397549_question_0"]');
  const raw = await q0.evaluate((el) => {
    const target = el;
    const direct = (target.id && document.querySelector(`label[for="${CSS.escape(target.id)}"]`)) || target.closest('label');
    let heading = '';
    let sib = target.previousElementSibling;
    const sibLog = [];
    for (let i = 0; sib && i < 4; i++) {
      sibLog.push(sib.tagName + ':' + String(sib.textContent || '').trim().slice(0, 50));
      if (/^H[1-6]$/.test(sib.tagName)) { heading = sib.textContent || ''; break; }
      sib = sib.previousElementSibling;
    }
    return { id: target.id, direct: direct ? String(direct.textContent).trim().slice(0, 60) : null, heading, sibLog };
  });
  console.log('RAW=' + JSON.stringify(raw));
  const { isLocationAutocompleteField } = await import('./../src/autoapply/widgets.js');
  console.log('routing=' + await isLocationAutocompleteField(page.mainFrame(), q0, 'section_1747783397549_question_0', ''));
  // Replicate the function's exact race to isolate race-loss vs logic.
  const t0 = Date.now();
  const raced = await Promise.race([
    q0.evaluate((el) => {
      const target = el;
      let heading = '';
      let sib = target.previousElementSibling;
      for (let i = 0; sib && i < 4; i++) {
        if (/^H[1-6]$/.test(sib.tagName)) { heading = sib.textContent || ''; break; }
        sib = sib.previousElementSibling;
      }
      return String(heading || '').trim();
    }).catch(() => 'EVAL-THREW'),
    new Promise((resolve) => setTimeout(() => resolve('RACE-LOST'), 500)),
  ]);
  console.log('raced="' + raced + '" elapsed=' + (Date.now() - t0) + 'ms');
  await browser.close();
  server.close();
  fs.rmSync(profileDir, { recursive: true, force: true });
})().catch(e => { console.error('fatal: ' + (e && e.message || e)); process.exit(1); });
