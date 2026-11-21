import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { chromium } from 'patchright';
import { CredentialVault } from './vault.js';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CandidateExtendedProfile } from './types.js';

const originalDirectory = process.cwd();
const fixtureDirectory = mkdtempSync(path.join(tmpdir(), 'workday-entry-suite-'));
process.chdir(fixtureDirectory);
const { AutoApplyRunner, unlockZeroFieldApplicationPage } = await import('./runner.js');
after(() => { process.chdir(originalDirectory); rmSync(fixtureDirectory, { recursive: true, force: true }); });

test('empty Workday page re-enters through Apply and its chooser without submitting', { timeout: 90000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    let submissions = 0;
    await page.route('https://fixture.wd1.myworkdayjobs.com/**', route => {
      if (route.request().method() === 'POST') submissions++;
      if (route.request().url().endsWith('/apply/applyManually')) return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
      return route.fulfill({ contentType: 'text/html', body: `<h1 data-automation-id="jobPostingHeader">Software Engineer</h1><button data-automation-id="adventureButton" onclick="showChooser()">Apply</button><script>function showChooser(){document.body.innerHTML='<button data-automation-id="applyManually" onclick="showForm()">Apply Manually</button>'}function showForm(){document.body.innerHTML='<label>First name<input data-automation-id="formField-firstName"></label><button type="button">Submit application</button>'}</script>` });
    });
    await page.goto('https://fixture.wd1.myworkdayjobs.com/en-US/careers/job/Engineer_R1/apply/applyManually');
    const result = await unlockZeroFieldApplicationPage(page);
    assert.equal(result.unlocked, true);
    assert.match(result.method, /^workday_reentry_/);
    assert.equal(await page.locator('input[data-automation-id=formField-firstName]').count(), 1);
    assert.equal(submissions, 0);
  } finally { await browser.close(); }
});

test('runner recovers the empty post-login shell even without a submit control', { timeout: 120000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'workday-empty-login-'));
  const runner = new AutoApplyRunner();
  const vault = new CredentialVault(root, randomBytes(32));
  const tenant = 'workday:fixture';
  vault.ensure(tenant, 'fixture@example.test');
  let signedIn = false;
  let applicationPosts = 0;
  let chooserClicks = 0;
  try {
    await runner.initBrowser(true);
    await runner.getBrowserContext()!.route('https://fixture.wd1.myworkdayjobs.com/**', route => {
      const request = route.request();
      if (request.method() === 'POST') {
        if (request.url().endsWith('/login')) signedIn = true;
        else applicationPosts++;
        return route.fulfill({ contentType: 'application/json', body: '{}' });
      }
      if (request.url().endsWith('/chooser-click')) { chooserClicks++; return route.fulfill({ body: 'ok' }); }
      return route.fulfill({ contentType: 'text/html', body: signedIn
        ? `<h1 data-automation-id="jobPostingHeader">Software Engineer</h1><button data-automation-id="adventureButton" onclick="document.body.innerHTML='<button data-automation-id=applyManually onclick=showForm()>Apply Manually</button>'">Apply</button><script>function showForm(){fetch('/chooser-click');document.body.innerHTML='<label>First name<input data-automation-id=formField-firstName name=first_name></label><button type=button>Submit application</button>'}</script>`
        : `<h1>Sign In</h1><input type=email><input type=password><button data-automation-id=signInSubmitButton onclick="fetch('/login',{method:'POST'}).then(()=>document.body.innerHTML='<main></main>')">Sign In</button>` });
    });
    // The fixture swaps synchronously; test recovery rather than real SPA settling timers.
    (runner as any).waitForRenderedControls = async () => true;
    (runner as any).waitForEntryControls = async () => false;
    const resume = path.join(root, 'fixture.pdf');
    writeFileSync(resume, '%PDF-1.4\nSynthetic test resume');
    const summary = path.join(fixtureDirectory, 'state/autoapply/portal-review/queue-summary.json');
    mkdirSync(path.dirname(summary), { recursive: true });
    writeFileSync(summary, '{"queued":7}');
    const profile = { personal: { firstName: 'Fixture', lastName: 'User', email: 'fixture@example.test', country: 'India' }, documents: { resume }, professional: {}, workAuthorization: {}, eeo: {}, education: [], experience: [] } as unknown as CandidateExtendedProfile;
    await runner.run({ url: 'https://fixture.wd1.myworkdayjobs.com/en-US/careers/job/Engineer_R1', profile, vault, requisition: { provider: 'workday', tenant: 'fixture', jobId: 'R1', key: 'workday:fixture:R1' }, submit: false, recordHistory: false, maxSteps: 4, timeoutMs: 90000 });
    assert.equal(signedIn, true);
    assert.equal(chooserClicks, 1, 'runner must re-enter the chooser after sign-in');
    assert.equal(applicationPosts, 0);
    assert.equal(readFileSync(summary, 'utf8'), '{"queued":7}');
    assert.equal(existsSync(path.join(path.dirname(summary), 'run-history.jsonl')), false);
  } finally { await runner.close(); rmSync(root, { recursive: true, force: true }); }
});
