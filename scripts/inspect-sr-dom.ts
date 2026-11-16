import { chromium } from 'playwright';
import fs from 'node:fs';

async function main() {
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: false,
    args: ['--no-sandbox', '--window-position=-2400,-2400'],
  });
  const page = await browser.newPage();

  console.log('Navigating to Bosch...');
  await page.goto('https://jobs.smartrecruiters.com/BoschGroup/744000161220364', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);

  // Click Apply
  const applyBtn = page.locator('a#st-apply, a.js-oneclick, [data-test="apply-button"]').first();
  if (await applyBtn.isVisible()) {
    console.log('Clicking Apply...');
    await applyBtn.click();
    await page.waitForTimeout(3000);
  }

  console.log('Current URL:', page.url());

  // Fill Step 1
  console.log('Filling Step 1...');
  await page.locator('input[name="firstName"], #first-name, input[autocomplete="given-name"]').first().fill('Shivam').catch(() => {});
  await page.locator('input[name="lastName"], #last-name, input[autocomplete="family-name"]').first().fill('Sharma').catch(() => {});
  await page.locator('input[name="email"], #email, input[type="email"]').first().fill('shivam.sharma@example.com').catch(() => {});
  await page.locator('input[name="confirmEmail"], #confirm-email').first().fill('shivam.sharma@example.com').catch(() => {});
  await page.locator('input[name="phoneNumber"], #phone-number, input[type="tel"]').first().fill('+917018626032').catch(() => {});

  // Check consent checkboxes
  const checkboxes = await page.locator('input[type="checkbox"]').all();
  for (const cb of checkboxes) {
    await cb.check({ force: true }).catch(() => {});
  }

  // Click Next
  const nextBtn = page.locator('button[data-test="footer-next"], spl-button[data-test*="next"] button, button:has-text("Next")').first();
  if (await nextBtn.isVisible()) {
    console.log('Clicking Next to Step 2...');
    await nextBtn.click();
    await page.waitForTimeout(4000);
  }

  console.log('Step 2 URL:', page.url());

  // Dump questions on Step 2
  const step2Info = await page.evaluate(() => {
    const formElements = Array.from(document.querySelectorAll('spl-form-element, [id^="question_"], spl-radio-group, spl-select, spl-autocomplete'));
    return formElements.map(el => {
      const shadow = (el as any).shadowRoot;
      return {
        tag: el.tagName,
        id: el.id,
        labelAttr: el.getAttribute('label'),
        ariaLabel: el.getAttribute('aria-label'),
        dataAutoapplyQ: el.getAttribute('data-autoapply-question'),
        outerHTMLPreview: el.outerHTML.slice(0, 300),
        shadowHTMLPreview: shadow ? shadow.innerHTML.slice(0, 300) : null,
        lightText: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 150),
        shadowText: shadow ? (shadow.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 150) : null,
      };
    });
  });

  console.log(`Found ${step2Info.length} elements on Step 2:`);
  fs.writeFileSync('state/autoapply/step2-clean-dump.json', JSON.stringify(step2Info, null, 2), 'utf8');
  console.log('Dump written to state/autoapply/step2-clean-dump.json');

  await browser.close();
}

main().catch(console.error);
