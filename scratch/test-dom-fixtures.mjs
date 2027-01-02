// Offline DOM fixture harness for cu-inspect.mjs, cu-fill.mjs, sr-oneclick.mjs, and value-finder.mjs.
// Runs the exact production DOM extraction and button-selection expressions inside headless Chromium
// against local HTML fixtures with zero network access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PAGE_EXTRACT_EXPR, classifyPageState } from './cu-inspect.mjs';
import { FIND_SUBMIT_BTN_EXPR, pickBestSubmitButton } from './cu-fill.mjs';
import { filterSrResumeDropzones } from './lib/sr-oneclick.mjs';
import { matchConsentOption, matchUnlistedSchoolOption, resolveBatch } from './lib/value-finder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function loadFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

async function run() {
  let passed = 0;
  const check = async (name, fn) => {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  };

  console.log('Running offline DOM fixture harness...');
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.route('**/*', (route) => route.abort());
    const page = await context.newPage();

    await check('gh-remix: button precedence, error-echo filter, honeypot skip, array consent, school/consent options', async () => {
      await page.setContent(loadFixture('gh-remix.html'), { waitUntil: 'domcontentloaded' });
      const snap = await page.evaluate(PAGE_EXTRACT_EXPR);

      // Honeypot must be ignored.
      assert.equal(snap.fields.some((f) => f.name === 'hp_website'), false, 'honeypot field must be skipped');

      // Error-echo filter: "Bachelor's Degree" inside .select__control--error must NOT pollute errors[].
      assert.equal(snap.errors.includes("Bachelor's Degree"), false, 'field value echo must be filtered from errors');
      assert.ok(snap.errors.some((e) => /Degree is required/i.test(e)), 'real validation error must be captured');

      // Submit precedence: bottom <button type="submit">Submit application</button> must beat top Apply button.
      const picked = pickBestSubmitButton(snap.buttons);
      assert.equal(picked?.text, 'Submit application', 'pickBestSubmitButton must choose Submit application');
      const liveBtnId = await page.evaluate(`(() => { const b = ${FIND_SUBMIT_BTN_EXPR}(document, ''); return b ? b.id : ''; })()`);
      assert.equal(liveBtnId, 'bottom-submit-btn', 'FIND_SUBMIT_BTN_EXPR must choose bottom-submit-btn');

      // Overlapping fixed bottom banner must be detectable via elementFromPoint so cu-fill falls back to direct b.click().
      const hitCheck = await page.evaluate(`(() => {
        const b = document.getElementById('bottom-submit-btn');
        b.scrollIntoView({ behavior: 'instant', block: 'end' });
        const r1 = b.getBoundingClientRect();
        const top1 = document.elementFromPoint(r1.left + r1.width / 2, r1.top + r1.height / 2);
        return {
          hitOk: Boolean(top1 && (top1 === b || b.contains(top1))),
          topId: top1?.id || '',
        };
      })()`);
      assert.equal(hitCheck.hitOk, false, 'overlapping fixed alert banner must report hitOk=false at bottom scroll');
      assert.equal(hitCheck.topId, 'job-alert-banner');

      // Consent question_123[] checkbox extracts as multi-checkbox and resolves to true.
      const ackField = snap.fields.find((f) => f.name === 'question_123[]');
      assert.ok(ackField, 'question_123[] checkbox must be extracted');
      assert.equal(ackField.isMultiCheckbox, true);
      const resolved = await resolveBatch([ackField], { url: 'https://job-boards.greenhouse.io/acme/jobs/1', title: 'SWE' }, {});
      assert.equal(resolved[0]?.value, true, 'acknowledgement checkbox must resolve to true');

      // Options helpers against GH fixture choices.
      const dpField = snap.fields.find((f) => f.id === 'data_protection');
      assert.ok(dpField);
      assert.equal(matchConsentOption(dpField.options)?.option?.label, 'Confirmed');
      assert.equal(matchUnlistedSchoolOption(['0 - Not Applicable', '0 - Other', 'Stanford University'], 'Chitkara University')?.option?.label, '0 - Other');

      // Placeholder strings ("Select...") inside .select__placeholder must NEVER become combobox labels.
      const selectPlaceholderLeak = snap.fields.filter((f) => /^select\.{0,3}$/i.test(String(f.label || '').trim()));
      assert.equal(selectPlaceholderLeak.length, 0, `placeholder leaked into label: ${JSON.stringify(selectPlaceholderLeak)}`);
      const workCountryCb = snap.fields.find((f) => f.widget === 'combobox' && !f.id);
      assert.ok(workCountryCb && /Work Country/i.test(workCountryCb.label), `expected Work Country label, got: ${workCountryCb?.label}`);

      assert.equal(classifyPageState(snap), 'ACTIVE_FORM');
    });

    await check('workable-apply: submit button survives 75-button slice cap and avatar input is skipped', async () => {
      await page.setContent(loadFixture('workable-apply.html'), { waitUntil: 'domcontentloaded' });
      const snap = await page.evaluate(PAGE_EXTRACT_EXPR);

      // 75 toolbar buttons + 1 submit = 76 (> 60 slice cap); submit must sort to front before slicing.
      assert.equal(snap.buttons.length, 60, 'button list should cap at 60');
      assert.equal(snap.buttons[0]?.text, 'Submit application', 'submit-like button must sort to front before slice cap');
      assert.equal(snap.buttons[0]?.dataUi, 'submit-application');
      assert.equal(pickBestSubmitButton(snap.buttons)?.text, 'Submit application');
      const liveBtnId = await page.evaluate(`(() => { const b = ${FIND_SUBMIT_BTN_EXPR}(document, ''); return b ? b.id : ''; })()`);
      assert.equal(liveBtnId, 'wk-submit');

      // Avatar image file input must be ignored while resume file input is extracted.
      assert.equal(snap.fields.some((f) => f.id === 'avatar'), false, 'avatar image input must be ignored');
      assert.equal(snap.fields.some((f) => f.id === 'resume' && f.type === 'file'), true, 'resume file input must be extracted');
      assert.equal(classifyPageState(snap), 'ACTIVE_FORM');
    });

    await check('ashby-app: invisible/hidden reCAPTCHA ignored, visible bframe detected, id-less combobox & currency select stripped', async () => {
      await page.setContent(loadFixture('ashby-app.html'), { waitUntil: 'domcontentloaded' });
      const snapHidden = await page.evaluate(PAGE_EXTRACT_EXPR);

      assert.equal(snapHidden.captchaDetected, false, 'invisible anchor + hidden bframe must not trigger captchaDetected');
      assert.equal(classifyPageState(snapHidden), 'ACTIVE_FORM');

      // ID-less Ashby combobox extracts label "Location*", widget "combobox", required true.
      const locField = snapHidden.fields.find((f) => f.widget === 'combobox' && !f.id);
      assert.ok(locField, 'id-less Ashby combobox must be extracted');
      assert.ok(/Location/i.test(locField.label), `expected Location label, got: ${locField.label}`);
      assert.equal(locField.required, true);

      // Currency <select> inside <label> must NOT bleed >300-char option list into label.
      const curField = snapHidden.fields.find((f) => f.name === 'currency');
      assert.ok(curField, 'currency select must be extracted');
      assert.ok(!/British Pound|Singapore Dollar/i.test(curField.label), `select options leaked into label: ${curField.label}`);
      assert.ok(/Expected Salary Currency/i.test(curField.label));

      // Showing the bframe must flip captchaDetected to true.
      await page.evaluate(() => {
        document.getElementById('bframe-wrap').style.display = 'block';
      });
      const snapVisible = await page.evaluate(PAGE_EXTRACT_EXPR);
      assert.equal(snapVisible.captchaDetected, true, 'visible reCAPTCHA bframe must trigger captchaDetected');
      assert.equal(classifyPageState(snapVisible), 'CAPTCHA_PRESENT');

      // Native radio checked setter + bubbling input/change event commits state when React ignores plain click.
      const radioCommitted = await page.evaluate(() => {
        const inp = document.createElement('input');
        inp.type = 'radio';
        inp.name = 'lever_q';
        let changed = 0;
        inp.addEventListener('change', () => { changed++; });
        document.body.appendChild(inp);
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set;
        setter.call(inp, true);
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        const ok = inp.checked === true && changed === 1;
        inp.remove();
        return ok;
      });
      assert.equal(radioCommitted, true, 'native radio checked setter must flip state and fire change event');
    });

    await check('sr-oneclick: excludes avatar & autofill container, selects [data-test="resume-upload"]', async () => {
      await page.setContent(loadFixture('sr-oneclick.html'), { waitUntil: 'domcontentloaded' });
      const snap = await page.evaluate(PAGE_EXTRACT_EXPR);

      // PAGE_EXTRACT_EXPR must skip avatar and autofill slots when named resume slot exists.
      assert.equal(snap.fields.some((f) => f.id === 'sr-avatar'), false, 'SR avatar input must be skipped');
      assert.equal(snap.fields.some((f) => f.id === 'sr-autofill'), false, 'SR autofill parser input must be skipped');
      assert.equal(snap.fields.some((f) => f.id === 'sr-resume'), true, 'SR explicit resume input must be kept');

      // filterSrResumeDropzones() must pick only [data-test="resume-upload"].
      const dropzones = await page.evaluate(() =>
        [...document.querySelectorAll('input[type="file"]')].map((el) => {
          const box = el.closest('[data-test], .box');
          return {
            id: el.id,
            name: el.name,
            accept: el.accept,
            dt: box?.getAttribute('data-test') || '',
            className: box?.className || '',
            parentText: (box?.innerText || '').trim(),
            inAvatar: Boolean(el.closest('.avatar-upload')),
            inDrop: Boolean(el.closest('[data-test="resume-upload"]')),
          };
        })
      );
      const picked = filterSrResumeDropzones(dropzones);
      assert.equal(picked.length, 1, 'filterSrResumeDropzones should narrow to explicit resume dropzone');
      assert.equal(picked[0].id, 'sr-resume');
    });

    await context.close();
  } finally {
    await browser.close();
  }

  console.log(`\n${passed} DOM fixture suites passed.`);
}

run().catch((err) => {
  console.error('DOM fixture test failed:', err);
  process.exit(1);
});
