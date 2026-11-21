import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'patchright';
import { healDomValidationErrors } from './validation-healer.js';

test('DOM validation recovery does not truncate an Indian PIN to satisfy a US ZIP rule', { timeout: 45000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<label for="postal">Postal Code</label><input id="postal" value="560100" aria-invalid="true" aria-describedby="postal-error"><span id="postal-error">Postal code must be 5 digits</span>');
    await healDomValidationErrors(page);
    assert.equal(await page.locator('#postal').inputValue(), '560100');
  } finally { await browser.close(); }
});
