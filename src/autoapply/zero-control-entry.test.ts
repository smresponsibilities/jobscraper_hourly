import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'patchright';
import {
  AutoApplyRunner,
  ensureSmartRecruitersApplicationStarted,
} from './runner.js';
import {
  INTERACTIVE_CONTROL_SELECTOR,
  countInteractiveControlsNative,
} from './widgets.js';

test('AP-ENTRY-03 Scope 1: Playwright locators pierce open shadow roots of <spl-input> and <oc-input>', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    // Setup a SmartRecruiters-like DOM with 14 shadow-DOM inputs inside <spl-input> and <oc-input>
    await page.setContent(`
      <!DOCTYPE html>
      <html>
        <body>
          <div id="app">
            <spl-input id="c1"></spl-input>
            <spl-input id="c2"></spl-input>
            <spl-input id="c3"></spl-input>
            <spl-input id="c4"></spl-input>
            <spl-input id="c5"></spl-input>
            <spl-input id="c6"></spl-input>
            <spl-input id="c7"></spl-input>
            <oc-input id="c8"></oc-input>
            <oc-input id="c9"></oc-input>
            <oc-input id="c10"></oc-input>
            <oc-input id="c11"></oc-input>
            <oc-input id="c12"></oc-input>
            <oc-input id="c13"></oc-input>
            <oc-input id="c14"></oc-input>
          </div>
          <script>
            ['c1','c2','c3','c4','c5','c6','c7'].forEach(id => {
              const el = document.getElementById(id);
              const shadow = el.attachShadow({ mode: 'open' });
              shadow.innerHTML = '<input type="text" name="' + id + '" value="" placeholder="Field ' + id + '">';
            });
            ['c8','c9','c10','c11'].forEach(id => {
              const el = document.getElementById(id);
              const shadow = el.attachShadow({ mode: 'open' });
              shadow.innerHTML = '<textarea name="' + id + '"></textarea>';
            });
            ['c12','c13','c14'].forEach(id => {
              const el = document.getElementById(id);
              const shadow = el.attachShadow({ mode: 'open' });
              shadow.innerHTML = '<select name="' + id + '"><option value="1">Option 1</option></select>';
            });
          </script>
        </body>
      </html>
    `);

    // Verify document.querySelectorAll fails to pierce shadow roots
    const legacyCount = await page.evaluate(() => {
      return document.querySelectorAll('input:not([type="hidden"]), textarea, select, [role="combobox"]').length;
    });
    assert.equal(legacyCount, 0, 'Brittle document.querySelectorAll must return 0 for shadow-DOM components');

    // Verify Playwright native locator pierces open shadow roots
    const nativeCount = await page.locator(INTERACTIVE_CONTROL_SELECTOR).count();
    assert.equal(nativeCount, 14, 'Playwright locator must pierce shadow roots and find all 14 inputs');

    const helperCount = await countInteractiveControlsNative(page);
    assert.equal(helperCount, 14, 'countInteractiveControlsNative helper must find all 14 controls');
  } finally {
    await browser.close();
  }
});

test('AP-ENTRY-03 Scope 2: Challenge Interstitial Fast-Exit (<500ms) with reviewKind: challenge', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    // Simulate DataDome captcha-delivery.com interstitial
    await page.setContent(`
      <!DOCTYPE html>
      <html>
        <head><title>Bot Check</title></head>
        <body>
          <iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=test_datadome_cid" style="width:300px;height:200px;"></iframe>
        </body>
      </html>
    `);

    const runner = new AutoApplyRunner();
    (runner as any).page = page;

    const start = Date.now();
    const result = await (runner as any).waitForRenderedControls(10_000);
    const elapsedMs = Date.now() - start;

    assert.equal(result, 'challenge', 'waitForRenderedControls must return "challenge" for DataDome iframe');
    assert.ok(elapsedMs < 500, `Challenge fast-exit must complete in <500ms (took ${elapsedMs}ms)`);
  } finally {
    await browser.close();
  }
});

test('AP-ENTRY-03 Scope 2b: Cloudflare Turnstile challenge iframe exits in <500ms', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <!DOCTYPE html>
      <html>
        <body>
          <iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2" style="width:300px;height:100px;"></iframe>
        </body>
      </html>
    `);

    const runner = new AutoApplyRunner();
    (runner as any).page = page;

    const start = Date.now();
    const result = await (runner as any).waitForRenderedControls(10_000);
    const elapsedMs = Date.now() - start;

    assert.equal(result, 'challenge', 'waitForRenderedControls must return "challenge" for Turnstile iframe');
    assert.ok(elapsedMs < 500, `Challenge fast-exit must complete in <500ms (took ${elapsedMs}ms)`);
  } finally {
    await browser.close();
  }
});

test('AP-ENTRY-03 Scope 3: Workday SPA Transition Settle waits for wizard buttons before sampling gates', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    // Simulate Workday route transition: starts with an empty document shell, then mounts wizard button after 350ms
    await page.setContent(`
      <!DOCTYPE html>
      <html>
        <body>
          <main id="shell"></main>
          <script>
            setTimeout(() => {
              const main = document.getElementById('shell');
              main.innerHTML = '<button data-automation-id="applyManually" style="display:block;width:100px;height:40px;">Apply Manually</button>';
            }, 350);
          </script>
        </body>
      </html>
    `);

    const runner = new AutoApplyRunner();
    (runner as any).page = page;

    const start = Date.now();
    const settled = await (runner as any).waitForEntryControls(5000);
    const elapsedMs = Date.now() - start;

    assert.equal(settled, true, 'waitForEntryControls must settle once wizard action button is mounted');
    assert.ok(elapsedMs >= 300, `Must wait for SPA transition before settling (waited ${elapsedMs}ms)`);
    assert.ok(elapsedMs < 3000, `Must resolve within reasonable timeout (took ${elapsedMs}ms)`);
  } finally {
    await browser.close();
  }
});

test('AP-ENTRY-03 Scope 4: SmartRecruiters Direct Route Transition resolves UUID from API and preserves Referer', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    let refererReceived = '';
    let targetNavigated = '';

    await context.route('https://api.smartrecruiters.com/**', route => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': '*',
        },
        body: JSON.stringify({
          id: '8a9b1c2d-3e4f-4a5b-6c7d-8e9f0a1b2c3d',
          name: 'Staff Software Engineer',
        }),
      });
    });

    await context.route('https://www.smartrecruiters.com/oneclick-ui/**', route => {
      targetNavigated = route.request().url();
      refererReceived = route.request().headers()['referer'] || '';
      return route.fulfill({
        contentType: 'text/html',
        body: `
          <html>
            <body>
              <div id="sr-root">
                <spl-input id="email"></spl-input>
                <spl-input id="name"></spl-input>
              </div>
              <script>
                ['email', 'name'].forEach(id => {
                  const el = document.getElementById(id);
                  const sr = el.attachShadow({ mode: 'open' });
                  sr.innerHTML = '<input type="text" name="' + id + '">';
                });
              </script>
            </body>
          </html>
        `,
      });
    });

    await context.route('https://jobs.smartrecruiters.com/AcmeCorp/**', route => {
      return route.fulfill({
        contentType: 'text/html',
        body: `
          <html>
            <head><title>Job Overview</title></head>
            <body>
              <h1>Staff Software Engineer</h1>
            </body>
          </html>
        `,
      });
    });

    const overviewUrl = 'https://jobs.smartrecruiters.com/AcmeCorp/744000012345678-staff-software-engineer';
    await page.goto(overviewUrl);

    const started = await ensureSmartRecruitersApplicationStarted(page, overviewUrl);
    assert.equal(started, true, 'SmartRecruiters application must start cleanly');
    assert.equal(
      targetNavigated,
      'https://www.smartrecruiters.com/oneclick-ui/company/AcmeCorp/publication/8a9b1c2d-3e4f-4a5b-6c7d-8e9f0a1b2c3d',
      'Must navigate directly to resolved publication UUID'
    );
    assert.ok(
      refererReceived.includes('jobs.smartrecruiters.com'),
      `Referer header must be preserved across direct route transition (received: ${refererReceived})`
    );
  } finally {
    await browser.close();
  }
});
