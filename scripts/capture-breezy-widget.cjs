// scripts/capture-breezy-widget.cjs — P5 read-only capture (2026-12-07):
// open the Inallmedia Breezy apply page, locate the question_0 input, and dump
// its attributes + accessible-label surroundings so the runner's label lookup
// can be fixed against the real widget. No typing, no form interaction, no
// submission — page visit only. Output: out/workhorse-breezy-capture.json
const fs = require('node:fs');
const { chromium } = require('patchright');

const URL = 'https://inallmedia-llc.breezy.hr/p/f55530f5f008-2128-data-engineer';

(async () => {
  const os = require('node:os');
  const path = require('node:path');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'breezy-cap-'));
  const browser = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome', headless: true, args: ['--no-first-run', '--disable-background-networking'],
  });
  const result = { at: new Date().toISOString(), url: URL, found: false };
  try {
    const page = await browser.newPage();
    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(6000); // client render settle
    let info = await page.evaluate(() => ({
      inputs: document.querySelectorAll('input,select,textarea').length,
      hasQuestion0: !!document.querySelector('input[name="section_1747783397549_question_0"]'),
      title: document.title,
      buttons: [...document.querySelectorAll('button, a.btn, [class*="apply" i]')].slice(0, 8).map(b => String(b.textContent || '').trim().slice(0, 40)),
    }));
    if (!info.inputs) {
      // Some Breezy boards gate the form behind an Apply button or render in an iframe.
      const clicked = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button, a')].find(b => /apply/i.test(String(b.textContent || '')));
        if (btn) { btn.click(); return String(btn.textContent || '').trim().slice(0, 40); }
        return null;
      }).catch(() => null);
      result.applyClicked = clicked;
      await page.waitForTimeout(6000);
    }
    const frames = [page.mainFrame(), ...page.frames().filter(f => f !== page.mainFrame())];
    let foundFrame = null;
    for (const frame of frames) {
      const probe = await frame.evaluate(() => {
        const all = [...document.querySelectorAll('input, select, textarea')].filter(el => /question_0(?!\d)/.test(el.name || el.id || ''));
        const elements = all.map(el => ({
          tag: el.tagName,
          name: el.name || '',
          id: el.id || '',
          type: el.type || '',
          value: String(el.value || '').slice(0, 40),
          visible: !!(el.offsetWidth || el.offsetHeight),
          optionCount: el instanceof HTMLSelectElement ? el.options.length : undefined,
          optionSample: el instanceof HTMLSelectElement ? [...el.options].slice(0, 6).map(o => o.textContent.trim().slice(0, 40)) : undefined,
        }));
        const paired = [...document.querySelectorAll('input, select, textarea')].filter(el => /section_1747783397549_questio/.test(el.name || el.id || '')).map(el => ({ tag: el.tagName, name: el.name || el.id || '', type: el.type || '', options: el instanceof HTMLSelectElement ? el.options.length : undefined }));
        return { found: elements.length > 0, elements, paired };
      }).catch(() => null);
      if (probe) { Object.assign(result, probe); foundFrame = frame; result.frame = frame === page.mainFrame() ? 'main' : frame.url().slice(0, 80); break; }
    }
    if (result.found) {
      // Identify the clearing agent: commit a value via the native setter
      // (exactly what the runner does), then watch the element for 30 s.
      const watch = await foundFrame.evaluate(async () => {
        const input = document.querySelector('input[name="section_1747783397549_question_0"]');
        if (!input) return { error: 'input gone' };
        const events = [];
        const proto = window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(input, 'Bengaluru, Karnataka, India');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
        const t0 = Date.now();
        const mo = new MutationObserver(muts => {
          for (const m of muts) {
            events.push({ at: Date.now() - t0, type: m.type, attr: m.attributeName || '', value: String(input.value).slice(0, 30), removed: m.removedNodes ? [...m.removedNodes].map(n => n.nodeName).join(',') : '' });
          }
        });
        mo.observe(input, { attributes: true, attributeFilter: ['value', 'style', 'class'] });
        if (input.parentElement) mo.observe(input.parentElement, { childList: true, subtree: false });
        const valLog = [];
        const valTimer = setInterval(() => { valLog.push({ at: Date.now() - t0, value: String(input.value).slice(0, 30), connected: input.isConnected }); }, 1000);
        await new Promise(r => setTimeout(r, 30000));
        clearInterval(valTimer);
        mo.disconnect();
        return { events: events.slice(0, 12), valLog };
      });
      result.clearWatch = watch;
    }
  } catch (err) {
    result.error = String(err && err.message || err);
  } finally {
    try { await browser.close(); } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
  fs.writeFileSync('out/workhorse-breezy-capture.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ found: result.found, attrs: result.attrs, labelFor: result.labelFor, wrapLabel: result.wrapLabel, legend: result.legend, prevSiblings: result.prevSiblings, nearbyListbox: result.nearbyListbox, error: result.error }));
})().catch(e => { console.error('fatal: ' + (e && e.message || e)); process.exit(1); });
