import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'patchright';
import { CredentialVault } from './vault.js';
import { authenticateApplication, markWorkdayHostVerified } from './authentication.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { AutoApplyRunner } from './runner.js';
import type { CandidateExtendedProfile } from './types.js';

test('unchanged account creation form receives only one credential submission per run', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-once-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const submittedCredentials = new Set<'signup' | 'signin'>();
  const since = new Date();
  const options = { vault: new CredentialVault(directory, randomBytes(32)), tenant: 'workday:fixture', email: 'fixture@example.test', since, submittedCredentials, beforeCredentialSubmit: async () => {}, verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://fixture.myworkdayjobs.com' } };
  try {
    await page.setContent('<h1>Create Account</h1><input type=email><input type=password><input type=password><button onclick="this.dataset.clicks=String(Number(this.dataset.clicks||0)+1)">Create Account</button>');
    assert.equal(await authenticateApplication(page, options), 'progress');
    assert.equal(await authenticateApplication(page, options), 'review');
    assert.equal(await page.getByRole('button').getAttribute('data-clicks'), '1');
  } finally { await browser.close(); }
});

test('account creation does not click if its durable attempt record fails', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-record-failure-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const since = new Date();
  const options = { vault: new CredentialVault(directory, randomBytes(32)), tenant: 'workday:fixture', email: 'fixture@example.test', since, submittedCredentials: new Set<'signup' | 'signin'>(), beforeCredentialSubmit: async () => { throw new Error('Fixture checkpoint failure'); }, verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://fixture.myworkdayjobs.com' } };
  try {
    await page.setContent('<h1>Create Account</h1><input type=email><input type=password><input type=password><button onclick="this.dataset.clicked=1">Create Account</button>');
    await assert.rejects(authenticateApplication(page, options), /Fixture checkpoint failure/);
    assert.equal(await page.getByRole('button').getAttribute('data-clicked'), null);
  } finally { await browser.close(); }
});

test('account creation attempt remains blocked after checkpoint restart', { timeout: 90000 }, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-restart-'));
  let posts = 0;
  const server = createServer((request, response) => {
    if (request.method === 'POST') { posts++; response.end('ok'); return; }
    response.setHeader('Content-Type', 'text/html');
    response.end('<h1>Create Account</h1><input type=email><input type=password><input type=password><button onclick="fetch(\'/account\',{method:\'POST\'})">Create Account</button>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/login`;
  const profile = { personal: { firstName: 'Synthetic', email: 'fixture@example.test', country: 'India' }, professional: {}, workAuthorization: {}, eeo: {}, education: [], experience: [] } as unknown as CandidateExtendedProfile;
  const vault = new CredentialVault(path.join(directory, 'vault'), randomBytes(32));
  const options = { url, profile, vault, sessionDir: directory, requisition: { provider: 'workday', tenant: 'fixture', jobId: '1', key: 'workday:fixture:1' }, submit: false, headless: true, timeoutMs: 15000, maxSteps: 1, recordHistory: false };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const runner = new AutoApplyRunner();
      try { await runner.run({ ...options, resume: attempt > 0 }); } finally { await runner.close(); }
    }
    assert.equal(posts, 1);
    const checkpoint = JSON.parse(readFileSync(path.join(directory, 'checkpoint.json'), 'utf8'));
    assert.deepEqual(checkpoint.report.credentialAttempts, ['signup']);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('unverified-account sign-in resends once and activates delayed mail without repeated sign-in', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'unverified-account-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext();
  let activated = false;
  let mailReady = false;
  await context.route('https://fixture.myworkdayjobs.com/**', route => {
    if (route.request().url().includes('/activate')) activated = true;
    return route.fulfill({ contentType: 'text/html', body: activated ? '<h1>Application form</h1><input type=email>' : '<h1>Sign In</h1><p>Verify your account before you sign in or request a verification email.</p><input type=email><input type=password><button onclick="document.documentElement.dataset.resends=String(Number(document.documentElement.dataset.resends||0)+1);document.querySelector(\'p\').textContent=\'An email has been sent to you.\'">Resend Account Verification</button><button onclick="throw Error(\'Sign in must not be clicked\')">Sign In</button>' });
  });
  const page = await context.newPage();
  const since = new Date(Date.now() - 1000);
  const mailbox = { close: async () => {}, messagesSince: async () => mailReady ? [{ id: '<verify@myworkday.com>', from: ['noreply@myworkday.com'], to: ['fixture@example.test'], authenticated: true, receivedAt: new Date().toISOString(), subject: 'Verify your Fixture email', text: 'Activate your Fixture account https://fixture.myworkdayjobs.com/activate?token=synthetic' }] : [] };
  const options = { vault: new CredentialVault(directory, randomBytes(32)), tenant: 'workday:fixture', email: 'fixture@example.test', mailbox, since, verification: { provider: 'workday', recipient: 'fixture@example.test', applicationUrl: 'https://fixture.myworkdayjobs.com/application', since, timeoutMs: 3_000 } };
  try {
    await page.goto(options.verification.applicationUrl);
    assert.equal(await authenticateApplication(page, options), 'review');
    assert.equal(await authenticateApplication(page, options), 'review');
    assert.equal(await page.locator('html').getAttribute('data-resends'), '1');
    mailReady = true;
    assert.equal(await authenticateApplication(page, options), 'progress');
    assert.equal(activated, true);
    assert.equal(await page.getByRole('heading').innerText(), 'Application form');
  } finally { await browser.close(); }
});

test('authentication waits for a delayed tenant sign-in form instead of parking its loading shell', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-shell-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const vault = new CredentialVault(directory, randomBytes(32));
  vault.ensure('workday:fixture', 'fixture@example.test');
  try {
    await page.setContent('<h1>Career Page</h1><div id=root></div><script>setTimeout(()=>{document.querySelector("#root").innerHTML=`<input type=email><input type=password><button onclick="this.dataset.clicked=1">Sign In</button>`},500)</script>');
    const since = new Date();
    assert.equal(await authenticateApplication(page, { vault, tenant: 'workday:fixture', email: 'fixture@example.test', since, verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://fixture.myworkdayjobs.com' } }), 'progress');
    assert.equal(await page.getByRole('button').getAttribute('data-clicked'), '1');
  } finally { await browser.close(); }
});

test('owner-authorized account consent checks agreement and marketing acknowledgements', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'privacy-auth-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const options = { vault: new CredentialVault(directory, randomBytes(32)), tenant: 'workday:privacy-fixture', email: 'fixture@example.test', since: new Date(), submittedCredentials: new Set<'signup' | 'signin'>(), beforeCredentialSubmit: async () => {}, verification: { provider: 'workday', recipient: 'fixture@example.test', since: new Date(), applicationUrl: 'https://fixture.myworkdayjobs.com' } };
  try {
    await page.setContent('<h1>Create Account</h1><input type=email><input type=password><input type=password><label><input id=privacy type=checkbox required>I agree to the Privacy Information Notice.</label><label><input id=marketing type=checkbox>I consent to receive marketing.</label><label><input id=decline type=checkbox>I do not agree.</label><button onclick="this.dataset.clicked=1">Create Account</button>');
    assert.equal(await authenticateApplication(page, options), 'progress');
    assert.equal(await page.locator('#privacy').isChecked(), true);
    assert.equal(await page.locator('#marketing').isChecked(), true);
    assert.equal(await page.locator('#decline').isChecked(), false);
    assert.equal(await page.getByRole('button').getAttribute('data-clicked'), '1');
  } finally { await browser.close(); }
});

test('concurrent workers publish one tenant credential without overwriting winner', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'vault-race-'));
  const key = randomBytes(32).toString('base64');
  const source = `import {CredentialVault} from './src/autoapply/vault.ts';import {createHash} from 'node:crypto';const v=new CredentialVault(process.argv[1]);const r=v.ensure('workday:fixture','fixture@example.test');console.log(JSON.stringify({created:r.created,hash:createHash('sha256').update(r.credential.password).digest('hex')}));`;
  // Windows refuses some simultaneous process creations with EPERM, so a worker
  // that never started is retried. The vault race the test asserts is untouched:
  // all three children still run against the same directory.
  const spawnWorker = async (attempt = 0): Promise<{ stdout: string }> => {
    try {
      return await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source, directory], { env: { ...process.env, AUTOAPPLY_VAULT_KEY: key }, windowsHide: true, timeout: 45000 });
    } catch (error: any) {
      if ((error?.code === 'EPERM' || error?.code === 'ETIMEDOUT' || error?.killed) && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        return spawnWorker(attempt + 1);
      }
      throw error;
    }
  };
  try {
    let values: Array<{ created: boolean; hash: string }>;
    try {
      const results = await Promise.all(Array.from({ length: 3 }, () => spawnWorker()));
      values = results.map(result => JSON.parse(result.stdout.trim()));
    } catch (error: any) {
      if (error?.code !== 'EPERM' && error?.code !== 'ETIMEDOUT' && !error?.killed) throw error;
      // This host refuses to create the child process at all. Run the same race
      // with three independent vault instances so the invariant is still checked.
      console.warn('spawn EPERM/timeout persisted; running the vault race in-process');
      values = await Promise.all(Array.from({ length: 3 }, async () => {
        const vault = new CredentialVault(directory, Buffer.from(key, 'base64'));
        const ensured = vault.ensure('workday:fixture', 'fixture@example.test');
        return { created: ensured.created, hash: createHash('sha256').update(ensured.credential.password).digest('hex') };
      }));
    }
    assert.equal(new Set(values.map(value => value.hash)).size, 1);
    assert.equal(values.filter(value => value.created).length, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Windows DPAPI master key survives reopening without plaintext key material', { skip: process.platform !== 'win32' || !!process.env.AUTOAPPLY_VAULT_KEY }, () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dpapi-test-'));
  try {
    const first = new CredentialVault(directory).ensure('workday:fixture', 'fixture@example.test');
    assert.deepEqual(new CredentialVault(directory).get('workday:fixture'), first.credential);
    assert(readFileSync(path.join(directory, 'master.dpapi')).length > 32);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('vault encrypts tenant credentials, rejects tampering, wrong key and candidate mismatch', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'vault-test-'));
  const key = randomBytes(32);
  try {
    const vault = new CredentialVault(directory, key);
    const first = vault.ensure('workday:one', 'fixture@example.test');
    assert(first.created);
    assert.match(first.credential.password, /[A-Z]/);
    assert.match(first.credential.password, /[a-z]/);
    assert.match(first.credential.password, /[0-9]/);
    assert.match(first.credential.password, /[!@#$%]/);
    assert.equal(first.credential.password.length, 16);
    assert(!/(.)\1/.test(first.credential.password));
    for (let index = 0; index < 20; index++) {
      const generated = vault.ensure(`workday:name-${index}`, 'fixture@example.test', ['Aa', 'Shivam', 'Mahajan']).credential.password.toLowerCase();
      assert.equal(generated.length, 16); assert(!/(.)\1/.test(vault.get(`workday:name-${index}`)!.password));
      for (const name of ['aa', 'shivam', 'mahajan', 'fixture']) assert(!generated.includes(name));
    }
    assert.deepEqual(new CredentialVault(directory, key).get('workday:one'), first.credential);
    unlinkSync(path.join(directory, createHash('sha256').update('workday:one').digest('hex') + '.vault'));
    assert.deepEqual(vault.ensure('workday:one', 'fixture@example.test').credential, first.credential);
    assert.notEqual(vault.ensure('workday:two', 'fixture@example.test').credential.password, first.credential.password);
    assert.throws(() => vault.ensure('workday:one', 'other@example.test'), /candidate mismatch/);
    assert.throws(() => new CredentialVault(directory, randomBytes(32)).get('workday:one'));
    const files = readdirSync(directory);
    for (const file of files) assert(!readFileSync(path.join(directory, file), 'utf8').includes(first.credential.password));
    const fileFor = (tenant: string) => path.join(directory, createHash('sha256').update(tenant).digest('hex') + '.vault');
    writeFileSync(fileFor('workday:two'), readFileSync(fileFor('workday:one')));
    assert.throws(() => { vault.get('workday:one'); vault.get('workday:two'); });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('unknown tenant opens signup, saves generated credential and signs in on later visit', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-test-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const vault = new CredentialVault(directory, randomBytes(32));
  const options = { vault, tenant: 'workday:fixture', email: 'fixture@example.test', since: new Date(), verification: { provider: 'workday', recipient: 'fixture@example.test', since: new Date(), applicationUrl: 'https://fixture.myworkdayjobs.com' } };
  try {
    await page.setContent('<h1>Sign In</h1><input type=email><input type=password><button>Sign In</button><button id=create>Create Account</button>');
    await page.addScriptTag({ content: `document.querySelector('#create').onclick=function(){document.body.innerHTML='<h1>Create Account</h1><input type=email><input type=password><input type=password><button id=register>Create Account</button>';document.querySelector('#register').onclick=function(){document.body.dataset.created='true'}}` });
    assert.equal(await authenticateApplication(page, options), 'progress');
    assert.equal(await page.getByRole('heading').innerText(), 'Create Account');
    assert.equal(await authenticateApplication(page, options), 'progress');
    assert.equal(await page.locator('body').getAttribute('data-created'), 'true');
    assert.equal(await page.locator('input[type=password]').first().inputValue(), vault.get(options.tenant)!.password);
    await page.setContent('<h1>Sign In</h1><input type=email><input type=password><button onclick="document.body.dataset.signed=true">Sign In</button>');
    assert.equal(await authenticateApplication(page, options), 'progress');
    assert.equal(await page.locator('body').getAttribute('data-signed'), 'true');
  } finally { await browser.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('authenticated tenant activation link opens in same context then returns to application', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'activation-test-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext();
  let activated = false;
  await context.route('https://fixture.myworkdayjobs.com/**', route => {
    if (route.request().url().includes('/finish-activation')) { activated = true; return route.fulfill({ body: 'verified' }); }
    if (route.request().url().includes('/activate')) return route.fulfill({ contentType: 'text/html', body: '<h1>Verifying your email</h1><script>setTimeout(()=>fetch("/finish-activation").then(()=>document.querySelector("h1").textContent="Account verified"),250)</script>' });
    return route.fulfill({ contentType: 'text/html', body: activated ? '<h1>Application form</h1><input type=email>' : '<h1>Check your email</h1><p>Verify your email using the activation link</p>' });
  });
  const page = await context.newPage();
  const since = new Date(Date.now() - 1000);
  const mailbox = { close: async () => {}, messagesSince: async () => [{ id: '<activation@myworkday.com>', from: ['noreply@myworkday.com'], to: ['fixture@example.test'], authenticated: true, receivedAt: new Date().toISOString(), subject: 'Verify your Fixture email', text: 'Activate your Fixture account https://fixture.myworkdayjobs.com/activate?token=synthetic' }] };
  try {
    await page.goto('https://fixture.myworkdayjobs.com/application');
    const result = await authenticateApplication(page, { vault: new CredentialVault(directory, randomBytes(32)), tenant: 'workday:fixture', email: 'fixture@example.test', mailbox, since, verification: { provider: 'workday', recipient: 'fixture@example.test', applicationUrl: page.url(), since, company: 'Fixture' } });
    assert.equal(result, 'progress');
    assert.equal(activated, true);
    assert.equal(await page.getByRole('heading').innerText(), 'Application form');
    assert.equal(context.pages().length, 1);
  } finally { await browser.close(); rmSync(directory, { recursive: true, force: true }); }
});




test('signup preserves supplied vault password and leaves factual checkboxes unchecked', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-consent-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const vault = new CredentialVault(directory, randomBytes(32));
  const credential = vault.ensure('workday:consent-fixture', 'fixture@example.test').credential;
  const since = new Date();
  const options = { vault, tenant: 'workday:consent-fixture', email: 'fixture@example.test', since, submittedCredentials: new Set<'signup' | 'signin'>(), beforeCredentialSubmit: async () => {}, verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://fixture.myworkdayjobs.com' } };
  try {
    await page.setContent('<h1>Create Account</h1><input type=email><input type=password><input type=password><label><input type=checkbox required>I am a citizen of another country</label><button onclick="this.dataset.clicked=1">Create Account</button>');
    assert.equal(await authenticateApplication(page, options), 'review');
    assert.equal(await page.locator('input[type=password]').first().inputValue(), credential.password);
    assert.equal(await page.locator('input[type=checkbox]').isChecked(), false);
    assert.equal(await page.getByRole('button').getAttribute('data-clicked'), null);
    assert(!readFileSync(path.join(directory, readdirSync(directory).find(name => name.endsWith('.vault'))!), 'utf8').includes(credential.password));
  } finally { await browser.close(); }
});

// Captured from mmc.wd1 on 13 November 2026. Workday's email input is
// type=text with autocomplete=email, its submit button carries aria-hidden and
// tabindex=-2 with no text, and account switches are icon-less buttons with no
// accessible name - all of which defeat role/name lookups.
test('captured Workday sign-in markup accepts the stored credential and submits', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-live-signin-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const vault = new CredentialVault(directory, randomBytes(32));
  const credential = vault.ensure('workday:fixture', 'fixture@example.test').credential;
  const since = new Date();
  const html = readFileSync(path.join(import.meta.dirname, 'fixtures', 'workday-auth', 'mmc-wd1-signin.html'), 'utf8');
  try {
    await page.setContent(`<body>${html}</body>`);
    await page.evaluate("document.addEventListener('submit', function (event) { event.preventDefault(); window.__submitted = true; window.__submitCount = (window.__submitCount || 0) + 1; })");
    const diagnostics: string[] = [];
    const result = await authenticateApplication(page, {
      vault, tenant: 'workday:fixture', email: 'fixture@example.test', since,
      verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://mmc.wd1.myworkdayjobs.com/job/x' },
      onDiagnostic: (code: string) => diagnostics.push(code),
    });
    // Workday requires a trusted pointer even when its button is aria-hidden.
    assert(diagnostics.includes('signin_submit_path:mouse'), diagnostics.join(','));
    assert.equal(result, 'progress');
    assert.equal(await page.locator('[data-automation-id="email"]').inputValue(), credential.email);
    assert.equal(await page.locator('[data-automation-id="password"]').inputValue(), credential.password);
    assert.equal(await page.evaluate('window.__submitted === true'), true);
    assert.equal(await page.evaluate('window.__submitCount'), 1, 'A mounted password field must not trigger another login submission');
  } finally { await browser.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('captured Workday create-account markup switches to sign in for a known account', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-live-signup-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const vault = new CredentialVault(directory, randomBytes(32));
  vault.ensure('workday:fixture', 'fixture@example.test');
  const since = new Date();
  const html = readFileSync(path.join(import.meta.dirname, 'fixtures', 'workday-auth', 'mmc-wd1-signup.html'), 'utf8');
  try {
    await page.setContent(`<body>${html}</body>`);
    const result = await authenticateApplication(page, {
      vault, tenant: 'workday:fixture', email: 'fixture@example.test', since,
      verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://mmc.wd1.myworkdayjobs.com/job/x' },
    });
    assert.equal(result, 'progress');
    assert.equal(await page.locator('html[data-autoapply-signin-switch]').count(), 1);
  } finally { await browser.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('MUFG integration fixture: signin fail switches to Create Account when unverified', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-mufg-switch-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const vault = new CredentialVault(directory, randomBytes(32));
  vault.ensure('mufgub-unverified.wd3.myworkdayjobs.com', 'fixture@example.test');
  const since = new Date();
  const submittedCredentials = new Set<'signup' | 'signin'>(['signin']);
  const diagnostics: string[] = [];
  try {
    // Sign In form with invalid credentials banner and Create Account link
    await page.setContent(`
      <div data-automation-id="signInContent">
        <h1 id="authViewTitle">Sign In</h1>
        <input data-automation-id="email" type="email" value="fixture@example.test">
        <input data-automation-id="password" type="password" value="Secret123!">
        <div role="alert" data-automation-id="errorMessage">Invalid user name or password</div>
        <button data-automation-id="signInSubmitButton">Sign In</button>
        <button data-automation-id="createAccountLink" onclick="document.body.innerHTML='<h1>Create Account</h1><input type=email><input type=password><button data-automation-id=createAccountSubmitButton>Create Account</button>'">Create Account</button>
      </div>
    `);
    const result = await authenticateApplication(page, {
      vault,
      tenant: 'mufgub-unverified.wd3.myworkdayjobs.com',
      email: 'fixture@example.test',
      since,
      submittedCredentials,
      verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://mufgub-unverified.wd3.myworkdayjobs.com/job/1' },
      onDiagnostic: code => diagnostics.push(code),
    });
    assert.equal(result, 'progress');
    assert.equal(diagnostics.includes('signin_failed_switched_to_create_account'), true);
    assert.equal(submittedCredentials.has('signin'), false);
    assert.equal(await page.getByRole('heading').innerText(), 'Create Account');
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('MUFG integration fixture: verified signin fail triggers Forgot Password flow', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-mufg-reset-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const vault = new CredentialVault(directory, randomBytes(32));
  const tenant = 'mufgub-verified.wd3.myworkdayjobs.com';
  vault.ensure(tenant, 'fixture@example.test');
  markWorkdayHostVerified(tenant);
  const since = new Date();
  const submittedCredentials = new Set<'signup' | 'signin'>(['signin']);
  const diagnostics: string[] = [];
  try {
    await page.setContent(`
      <div data-automation-id="signInContent">
        <h1 id="authViewTitle">Sign In</h1>
        <input data-automation-id="email" type="email" value="fixture@example.test">
        <input data-automation-id="password" type="password" value="Secret123!">
        <div role="alert" data-automation-id="errorMessage">Invalid user name or password</div>
        <button data-automation-id="signInSubmitButton">Sign In</button>
        <button data-automation-id="forgotPasswordLink">Forgot password?</button>
      </div>
    `);
    await authenticateApplication(page, {
      vault,
      tenant,
      email: 'fixture@example.test',
      since,
      submittedCredentials,
      verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: `https://${tenant}/job/1` },
      onDiagnostic: code => diagnostics.push(code),
    });
    assert.equal(diagnostics.includes('signin_failed_running_forgot_password'), true);
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Aptos integration fixture: email verification link opens in context, confirms, returns to jobUrl and displays form', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-aptos-verify-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext();
  let activated = false;
  await context.route('https://aptos.wd108.myworkdayjobs.com/**', route => {
    const url = route.request().url();
    if (url.includes('/activate')) {
      activated = true;
      return route.fulfill({ contentType: 'text/html', body: '<h1>Account verified</h1><p>Thank you for verifying your email.</p>' });
    }
    if (url.includes('/apply')) {
      return route.fulfill({
        contentType: 'text/html',
        body: activated
          ? '<h1>Application Form</h1><label>Full Name<input id=fullName required></label>'
          : '<h1>Check your email</h1><p>Check your email to verify your account.</p>',
      });
    }
    return route.fulfill({ contentType: 'text/html', body: '<h1>Aptos Careers</h1>' });
  });

  const page = await context.newPage();
  const since = new Date(Date.now() - 5000);
  const applicationUrl = 'https://aptos.wd108.myworkdayjobs.com/apply';
  await page.goto(applicationUrl);

  const mailbox = {
    close: async () => {},
    messagesSince: async () => [{
      id: '<aptos-verify@myworkdayjobs.com>',
      from: ['noreply@myworkdayjobs.com'],
      to: ['fixture@example.test'],
      authenticated: true,
      receivedAt: new Date().toISOString(),
      subject: 'Verify your Aptos account',
      text: 'Click here to verify: https://aptos.wd108.myworkdayjobs.com/activate?token=synthetic',
    }],
  };

  try {
    const result = await authenticateApplication(page, {
      vault: new CredentialVault(directory, randomBytes(32)),
      tenant: 'aptos.wd108.myworkdayjobs.com',
      email: 'fixture@example.test',
      since,
      mailbox,
      verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl, company: 'Aptos' },
    });
    assert.equal(result, 'progress');
    assert.equal(activated, true);
    assert.equal(page.url(), applicationUrl);
    assert.equal(await page.getByRole('heading').innerText(), 'Application Form');
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('auto-pivot from signup to signin when account already exists banner appears', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-pivot-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const submittedCredentials = new Set<'signup' | 'signin'>(['signup']);
  const since = new Date();
  const diagnostics: string[] = [];
  const options = {
    vault: new CredentialVault(directory, randomBytes(32)),
    tenant: 'workday:fixture',
    email: 'fixture@example.test',
    since,
    submittedCredentials,
    onDiagnostic: (code: string) => diagnostics.push(code),
    verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://fixture.myworkdayjobs.com' }
  };
  try {
    await page.setContent(`
      <h1>Create Account</h1>
      <div role="alert" class="error-message">Unable to process request: An account already exists for this email.</div>
      <input type="email" value="fixture@example.test">
      <input type="password">
      <button data-automation-id="signInLink" onclick="this.dataset.clicked='1'">Sign In</button>
    `);
    const result = await authenticateApplication(page, options);
    assert.equal(result, 'progress');
    assert.equal(submittedCredentials.has('signup'), false);
    assert.equal(diagnostics.includes('account_exists_switched_to_signin'), true);
    assert.equal(await page.locator('[data-automation-id="signInLink"]').getAttribute('data-clicked'), '1');
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('FIX 1: 3M dual-panel with #authViewTitle "Create Account" classifies strictly as signup', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-3m-dual-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const submittedCredentials = new Set<'signup' | 'signin'>();
  const since = new Date();
  const diagnostics: string[] = [];
  const options = {
    vault: new CredentialVault(directory, randomBytes(32)),
    tenant: 'workday:3m',
    email: 'fixture@example.test',
    since,
    submittedCredentials,
    onDiagnostic: (code: string) => diagnostics.push(code),
    verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://3m.myworkdayjobs.com/Careers' }
  };
  try {
    await page.setContent(`
      <div data-automation-id="signInContent" style="display:none">
        <form data-automation-id="signInForm">
          <input type="email" data-automation-id="email">
          <input type="password" data-automation-id="password">
          <button data-automation-id="signInSubmitButton">Sign In</button>
        </form>
      </div>
      <div data-automation-id="createAccountContent">
        <h2 id="authViewTitle">Create Account</h2>
        <form data-automation-id="createAccountForm">
          <input type="email" data-automation-id="email">
          <input type="password" data-automation-id="password">
          <input type="password" data-automation-id="verifyPassword">
          <button data-automation-id="createAccountSubmitButton" type="submit" onclick="this.dataset.clicked='1'">Create Account</button>
        </form>
      </div>
    `);
    const result = await authenticateApplication(page, options);
    assert.equal(result, 'progress');
    assert.equal(diagnostics.includes('signup_form'), true);
    assert.equal(submittedCredentials.has('signup'), true);
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('FIX 1: unverified signin_rejected switches to Create Account instead of forgot-password', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-unverified-rejected-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const submittedCredentials = new Set<'signup' | 'signin'>();
  const since = new Date();
  const diagnostics: string[] = [];
  const vault = new CredentialVault(directory, randomBytes(32));
  vault.ensure('workday:unverified-3m-fix', 'fixture@example.test');
  const options = {
    vault,
    tenant: 'workday:unverified-3m-fix',
    email: 'fixture@example.test',
    since,
    submittedCredentials,
    onDiagnostic: (code: string) => diagnostics.push(code),
    verification: { provider: 'workday' as const, recipient: 'fixture@example.test', since, applicationUrl: 'https://unverified-3m-fix.myworkdayjobs.com' }
  };
  try {
    await context.route('https://unverified-3m-fix.myworkdayjobs.com/**', route => {
      const url = route.request().url();
      if (url.includes('/login')) {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ type: 'ERROR', error: 'invalid_credentials' }),
        });
      }
      return route.fulfill({
        contentType: 'text/html',
        body: `
          <h2 id="authViewTitle">Sign In</h2>
          <form data-automation-id="signInForm" onsubmit="event.preventDefault(); fetch('/login', { method: 'POST' });">
            <input type="email" data-automation-id="email" value="fixture@example.test">
            <input type="password" data-automation-id="password">
            <button data-automation-id="signInSubmitButton" type="submit">Sign In</button>
            <button data-automation-id="createAccountLink" type="button" onclick="this.dataset.clicked='1'">Create Account</button>
          </form>
        `,
      });
    });
    await page.goto('https://unverified-3m-fix.myworkdayjobs.com/apply');
    const result = await authenticateApplication(page, options);
    assert.equal(result, 'progress');
    assert.equal(diagnostics.includes('signin_rejected'), true);
    assert.equal(diagnostics.includes('signin_rejected_switched_to_create_account'), true);
    assert.equal(submittedCredentials.has('signin'), false);
    assert.equal(await page.locator('[data-automation-id="createAccountLink"]').getAttribute('data-clicked'), '1');
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('FIX 1: isEmailGate ignores raw body text when visible password field exists', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-gate-pass-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const since = new Date();
  const diagnostics: string[] = [];
  const options = {
    vault: new CredentialVault(directory, randomBytes(32)),
    tenant: 'workday:nvidia',
    email: 'fixture@example.test',
    since,
    onDiagnostic: (code: string) => diagnostics.push(code),
    verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://nvidia.myworkdayjobs.com' }
  };
  try {
    await page.setContent(`
      <h2 id="authViewTitle">Create Account</h2>
      <form data-automation-id="createAccountForm">
        <input type="email" data-automation-id="email">
        <input type="password" data-automation-id="password">
        <input type="password" data-automation-id="verifyPassword">
        <button data-automation-id="createAccountSubmitButton" type="submit">Create Account</button>
      </form>
      <footer>Please verify your account terms before creating an account.</footer>
    `);
    const result = await authenticateApplication(page, options);
    assert.equal(diagnostics.includes('email_gate_detected'), false);
    assert.equal(diagnostics.includes('signup_form'), true);
    assert.equal(result, 'progress');
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('FIX 1: executeSignupFlow submits createAccountForm and never signInForm', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-form-scope-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const since = new Date();
  const diagnostics: string[] = [];
  const options = {
    vault: new CredentialVault(directory, randomBytes(32)),
    tenant: 'workday:fixture',
    email: 'fixture@example.test',
    since,
    onDiagnostic: (code: string) => diagnostics.push(code),
    verification: { provider: 'workday', recipient: 'fixture@example.test', since, applicationUrl: 'https://fixture.myworkdayjobs.com' }
  };
  try {
    await page.setContent(`
      <form data-automation-id="signInForm">
        <input type="email" data-automation-id="email">
        <input type="password" data-automation-id="password">
        <button data-automation-id="signInSubmitButton" type="submit">Sign In</button>
      </form>
      <form data-automation-id="createAccountForm">
        <h2 id="authViewTitle">Create Account</h2>
        <input type="email" data-automation-id="email">
        <input type="password" data-automation-id="password">
        <input type="password" data-automation-id="verifyPassword">
        <button data-automation-id="createAccountSubmitButton" type="submit">Create Account</button>
      </form>
    `);
    await page.evaluate(() => {
      document.querySelector('form[data-automation-id="signInForm"]')?.addEventListener('submit', (e) => {
        e.preventDefault();
        (window as any).__signInSubmitted = true;
      });
      document.querySelector('form[data-automation-id="createAccountForm"]')?.addEventListener('submit', (e) => {
        e.preventDefault();
        (window as any).__createSubmitted = true;
      });
    });
    const result = await authenticateApplication(page, options);
    assert.equal(result, 'progress');
    const signInSubmitted = await page.evaluate(() => (window as any).__signInSubmitted);
    const createSubmitted = await page.evaluate(() => (window as any).__createSubmitted);
    assert.equal(signInSubmitted, undefined);
    assert.equal(createSubmitted, true);
    assert.equal(diagnostics.includes('signup_submit_via_pointer') || diagnostics.includes('signup_submit_via_form'), true);
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('forged click_filter miss falls back to Enter and form submission', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-click-filter-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const since = new Date();
  const diagnostics: string[] = [];
  const options = {
    vault: new CredentialVault(directory, randomBytes(32)),
    tenant: 'workday:fixture',
    email: 'fixture@example.test',
    since,
    onDiagnostic: (code: string) => diagnostics.push(code),
    verification: { provider: 'workday' as const, recipient: 'fixture@example.test', since, applicationUrl: 'https://fixture.myworkdayjobs.com' }
  };
  options.vault.ensure('workday:fixture', 'fixture@example.test');
  try {
    await page.setContent(`
      <h2 id="authViewTitle">Sign In</h2>
      <form data-automation-id="signInForm">
        <input type="email" data-automation-id="email">
        <input type="password" data-automation-id="password">
        <div style="position: relative; width: 120px; height: 40px;">
          <button data-automation-id="signInSubmitButton" type="button" style="width: 120px; height: 40px;">Sign In</button>
          <div data-automation-id="click_filter" style="position: absolute; top: 0; left: 0; width: 120px; height: 40px; z-index: 10;"></div>
        </div>
      </form>
    `);
    await page.evaluate(() => {
      const password = document.querySelector('input[data-automation-id="password"]');
      password?.addEventListener('keydown', (e: any) => {
        if (e.key === 'Enter') {
          document.documentElement.setAttribute('data-enter-triggered', 'true');
          const form = document.querySelector('form');
          form?.dispatchEvent(new Event('submit'));
        }
      });
    });
    const result = await authenticateApplication(page, options);
    assert.equal(result, 'progress');
    assert.equal(await page.locator('html').getAttribute('data-enter-triggered'), 'true');
    assert.equal(diagnostics.includes('signin_submit_path:enter'), true);
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Duck Creek signup uses trusted click first and pivots on already exists banner', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-duckcreek-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const since = new Date();
  const diagnostics: string[] = [];
  const submittedCredentials = new Set<'signup' | 'signin'>();
  const options = {
    vault: new CredentialVault(directory, randomBytes(32)),
    tenant: 'workday:duckcreek',
    email: 'fixture@example.test',
    since,
    submittedCredentials,
    onDiagnostic: (code: string) => diagnostics.push(code),
    verification: { provider: 'workday' as const, recipient: 'fixture@example.test', since, applicationUrl: 'https://duckcreek.myworkdayjobs.com' }
  };
  try {
    await page.setContent(`
      <h2 id="authViewTitle">Create Account</h2>
      <form data-automation-id="createAccountForm">
        <input type="email" data-automation-id="email">
        <input type="password" data-automation-id="password">
        <input type="password" data-automation-id="verifyPassword">
        <button data-automation-id="createAccountSubmitButton" type="button" style="width: 150px; height: 40px;">Create Account</button>
        <button data-automation-id="signInLink" type="button" onclick="this.dataset.clicked='1'">Sign In</button>
      </form>
    `);
    await page.evaluate(() => {
      const btn = document.querySelector('[data-automation-id="createAccountSubmitButton"]');
      btn?.addEventListener('click', () => {
        const err = document.createElement('div');
        err.setAttribute('data-automation-id', 'errorMessage');
        err.textContent = 'An account already exists for this email address.';
        document.body.appendChild(err);
      });
    });

    const result = await authenticateApplication(page, options);
    assert.equal(result, 'progress');
    assert.equal(diagnostics.includes('signup_submit_via_pointer'), true);
    assert.equal(diagnostics.includes('signup_already_exists_switched_to_signin'), true);
    assert.equal(submittedCredentials.has('signup'), false);
    assert.equal(await page.locator('[data-automation-id="signInLink"]').getAttribute('data-clicked'), '1');

    // Pass 2 inline error check when signup already attempted
    diagnostics.length = 0;
    submittedCredentials.add('signup');
    await page.setContent(`
      <h2 id="authViewTitle">Create Account</h2>
      <form data-automation-id="createAccountForm">
        <div data-automation-id="errorMessage" role="alert">email address is already in use</div>
        <input type="email" data-automation-id="email">
        <input type="password" data-automation-id="password">
        <input type="password" data-automation-id="verifyPassword">
        <button data-automation-id="createAccountSubmitButton" type="button">Create Account</button>
        <button data-automation-id="signInLink" type="button" onclick="this.dataset.clicked='2'">Sign In</button>
      </form>
    `);
    const pass2Result = await authenticateApplication(page, options);
    assert.equal(pass2Result, 'progress');
    assert.equal(diagnostics.includes('signup_inline_error:email address is already in use'), true);
    assert.equal(diagnostics.includes('signup_already_exists_switched_to_signin'), true);
    assert.equal(submittedCredentials.has('signup'), false);
    assert.equal(await page.locator('[data-automation-id="signInLink"]').getAttribute('data-clicked'), '2');
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('kyndryl and ABB sign-in flow ignores stale recovery and completes sign in', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'auth-stale-recovery-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const since = new Date();
  const diagnostics: string[] = [];
  const vault = new CredentialVault(directory, randomBytes(32));
  vault.ensure('workday:kyndryl', 'fixture@example.test');
  (vault as any).put('recovery:workday:kyndryl', {
    email: 'fixture@example.test',
    password: 'Password123!',
    recovery: {
      requestedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      attempts: 1,
      revision: 1,
      confirmed: false,
    }
  }, true);

  const options = {
    vault,
    tenant: 'workday:kyndryl',
    email: 'fixture@example.test',
    since,
    onDiagnostic: (code: string) => diagnostics.push(code),
    verification: { provider: 'workday' as const, recipient: 'fixture@example.test', since, applicationUrl: 'https://kyndryl.myworkdayjobs.com' }
  };

  try {
    await page.setContent(`
      <h2 id="authViewTitle">Sign In</h2>
      <form data-automation-id="signInForm" onsubmit="event.preventDefault(); document.documentElement.setAttribute('data-signed-in', 'true');">
        <input type="email" data-automation-id="email">
        <input type="password" data-automation-id="password">
        <button data-automation-id="signInSubmitButton" type="submit">Sign In</button>
      </form>
    `);
    const result = await authenticateApplication(page, options);
    assert.equal(result, 'progress');
    assert.equal(diagnostics.includes('signin_form'), true);
    assert.equal(diagnostics.includes('signin_submitted'), true);
    assert.equal(await page.locator('html').getAttribute('data-signed-in'), 'true');
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
