// scripts/capture-breezy-wipe-cycle.cjs — P5 capture v4 (2026-12-07):
// reproduce the live wipe on the Inallmedia Breezy form and test whether the
// runner's rescue re-commit survives it. Sequence (fill-only, zero submit):
//   1. open the posting, click Apply, wait for question_0
//   2. commit a value via the native setter (+ input/change/blur)
//   3. selectOption on the paired question_1 select (the hypothesised wipe trigger)
//   4. watch question_0 (value / :invalid / connected) with a MutationObserver
//   5. re-commit exactly like the runner's RETENTION-RESCUE and watch 12s more
// Output: out/workhorse-breezy-wipe-cycle.json
const fs = require('node:fs');
const { chromium } = require('patchright');

const URL = 'https://inallmedia-llc.breezy.hr/p/f55530f5f008-2128-data-engineer';
const VALUE = 'Bengaluru, Karnataka, India';

const COMMIT = (val) => `(() => {
  const target = document.querySelector('input[name="section_1747783397549_question_0"]');
  if (!target) return 'missing';
  const proto = target instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  try {
    const tracker = target._valueTracker;
    if (tracker && typeof tracker.setValue === 'function') tracker.setValue('');
  } catch {}
  if (setter) setter.call(target, ${JSON.stringify(val)});
  else target.value = ${JSON.stringify(val)};
  target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  target.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
  return String(target.value ?? '');
})()`;

(async () => {
  const os = require('node:os');
  const path = require('node:path');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'breezy-wipe-'));
  const browser = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome', headless: true, args: ['--no-first-run', '--disable-background-networking'],
  });
  const result = { at: new Date().toISOString(), url: URL, steps: [] };
  const step = (name, data) => { result.steps.push({ name, ...data }); console.log(name, JSON.stringify(data)); };
  try {
    const page = await browser.newPage();
    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(6000);
    const hasForm = await page.evaluate(() => !!document.querySelector('input[name="section_1747783397549_question_0"]')).catch(() => false);
    if (!hasForm) {
      const clicked = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button, a')].find(b => /apply/i.test(String(b.textContent || '')));
        if (btn) { btn.click(); return String(btn.textContent || '').trim().slice(0, 40); }
        return null;
      }).catch(() => null);
      result.applyClicked = clicked;
      await page.waitForTimeout(6000);
    }
    // Observer BEFORE touching anything: count question_0 node replacements and
    // attribute mutations inside its section.
    await page.evaluate(() => {
      window.__wipeStats = { replaced: 0, attrMutations: 0 };
      const anchor = document.querySelector('input[name="section_1747783397549_question_0"]');
      const fieldset = anchor?.closest('fieldset') || anchor?.parentElement;
      if (!fieldset) return;
      new MutationObserver((muts) => {
        for (const m of muts) {
          for (const n of Array.from(m.removedNodes || [])) {
            if (n.nodeType === 1 && n.matches?.('input[name="section_1747783397549_question_0"]')) window.__wipeStats.replaced++;
          }
          if (m.type === 'attributes' && m.target?.matches?.('input[name="section_1747783397549_question_0"]')) window.__wipeStats.attrMutations++;
        }
      }).observe(fieldset, { subtree: true, childList: true, attributes: true });
    }).catch(() => {});
    const snap = async (label) => {
      const s = await page.evaluate(() => {
        const el = document.querySelector('input[name="section_1747783397549_question_0"]');
        return {
          value: el ? String(el.value ?? '') : '(gone)',
          invalid: el ? el.matches(':invalid') : null,
          connected: el ? el.isConnected : false,
          stats: window.__wipeStats || null,
        };
      }).catch(() => ({ error: true }));
      step(label, s);
    };
    await snap('baseline');
    // 2. initial commit (the fill-phase commit).
    const c1 = await page.evaluate(COMMIT(VALUE)).catch(e => 'ERR ' + e.message);
    step('commit1', { committed: c1 });
    await page.waitForTimeout(1500);
    await snap('after-commit-1.5s');
    // 3. the paired select — the hypothesised wipe trigger.
    const sel = await page.evaluate(() => {
      const s = document.querySelector('select[name="section_1747783397549_question_1"]');
      if (!s) return null;
      const opt = [...s.options].find(o => o.value && !o.disabled);
      if (!opt) return null;
      s.value = opt.value;
      s.dispatchEvent(new Event('input', { bubbles: true }));
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return opt.value;
    }).catch(e => 'ERR ' + e.message);
    step('select-question-1', { selected: sel });
    await page.waitForTimeout(500);
    await snap('after-select+500ms');
    await page.waitForTimeout(1500);
    await snap('after-select+2000ms');
    await page.waitForTimeout(3000);
    await snap('after-select+5000ms');
    // 4. the rescue re-commit.
    const c2 = await page.evaluate(COMMIT(VALUE)).catch(e => 'ERR ' + e.message);
    step('commit2-rescue', { committed: c2 });
    for (const ms of [2000, 4000, 6000, 8000, 10000, 12000]) {
      await page.waitForTimeout(2000);
      await snap(`rescue+${ms}ms`);
    }
    fs.writeFileSync('out/workhorse-breezy-wipe-cycle.json', JSON.stringify(result, null, 2));
  } catch (err) {
    result.error = String(err && err.stack || err);
    fs.writeFileSync('out/workhorse-breezy-wipe-cycle.json', JSON.stringify(result, null, 2));
    console.error(result.error);
    process.exitCode = 1;
  } finally {
    try { await browser.close(); } catch { /* closed */ }
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* Windows handle lag */ }
  }
})();
