import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'patchright';
import {
  consumeLastWidgetOpError,
  fillAsyncLocationCombobox,
  fillLeverLocationInput,
  verifyChoiceReadBack,
} from '../widgets.js';

void test('TKT-703: fillAsyncLocationCombobox fails closed with structured error when control rejects writes', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<input id="city" type="text" value="" readonly />');
    const control = page.locator('#city');
    // Force click/type failure using a proxy on locator methods
    const throwingControl = new Proxy(control, {
      get(target: typeof control, key: PropertyKey) {
        if (key === 'pressSequentially' || key === 'press' || key === 'fill') {
          return () => Promise.reject(new Error('Timeout 2500ms exceeded'));
        }
        const raw = Reflect.get(target, key, target) as unknown;
        if (typeof raw === 'function') {
          return (...args: unknown[]) => (raw as (...a: unknown[]) => unknown).apply(target, args);
        }
        return raw;
      },
    });
    const ok = await fillAsyncLocationCombobox(page.mainFrame(), throwingControl, 'Bengaluru');
    assert.equal(ok, false);
    assert.equal(await control.inputValue(), '', 'Failed input must remain unfilled');
    const err = consumeLastWidgetOpError();
    assert.ok(err);
    assert.equal(err.reason, 'timeout');
  } finally {
    await browser.close();
  }
});

void test('TKT-703: fillLeverLocationInput returns false when selectedLocation remains empty on empty dropdown', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://jobs.lever.co/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `
          <form>
            <input name="location" id="location-input" type="text" value="" />
            <input name="selectedLocation" type="hidden" value="" />
          </form>
          <script>
            document.getElementById('location-input').addEventListener('input', (e) => {
              // Simulate Lever clearing unconfirmed location on invalid dropdown selection
              e.target.dataset.uncommitted = 'true';
            });
            document.getElementById('location-input').addEventListener('keydown', (e) => {
              if (e.key === 'Enter') {
                e.target.value = '';
              }
            });
          </script>
        `,
      });
    });
    await page.goto('https://jobs.lever.co/acme/123/apply');
    const ok = await fillLeverLocationInput(page.mainFrame());
    assert.equal(ok, false);
    assert.equal(await verifyChoiceReadBack(page.locator('#location-input'), page.locator('#location-input')), false);
  } finally {
    await browser.close();
  }
});
