import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'patchright';
import { authenticateApplication, runWorkdayForgotPasswordFlow } from './authentication.js';
import { CredentialVault } from './vault.js';

for (const accepted of [true, false]) {
  test(`Workday reset ${accepted ? 'confirms and replaces' : 'rejects without replacing'} saved credential`, { timeout: 30000 }, async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'workday-reset-'));
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage();
    const key = randomBytes(32);
    const vault = new CredentialVault(directory, key);
    const tenant = 'workday:reset-fixture';
    const email = 'fixture@example.test';
    const previous = vault.ensure(tenant, email).credential.password;
    const applicationUrl = 'https://fixture.myworkdayjobs.com/application';
    let requests = 0;
    let resets = 0;
    await page.route('https://fixture.myworkdayjobs.com/**', route => {
      if (route.request().url().includes('/password-reset')) {
        return route.fulfill({ contentType: 'text/html', body: `<h1>Password Reset</h1><input type=password><input type=password><button data-automation-id=passwordResetSubmitButton onclick="fetch('/reset-complete',{method:'POST'}).then(()=>document.body.innerHTML='<h1>${accepted ? 'Your password has been reset. You may now sign in.' : 'Password does not meet requirements'}</h1>')">Reset Password</button>` });
      }
      if (route.request().url().includes('/reset-complete')) {
        resets++;
        return route.fulfill({ body: '{}' });
      }
      return route.fulfill({ contentType: 'text/html', body: '<h1>Sign In</h1><button data-automation-id=forgotPasswordLink onclick="document.body.innerHTML=\'<h1>Forgot Password</h1><input data-automation-id=email><button data-automation-id=forgotPasswordSubmitButton onclick=&quot;fetch(\\\'/reset-request\\\',{method: \\\'POST\\\'})&quot;>Submit</button>\'">Forgot Password</button>' });
    });
    const mailbox = {
      close: async () => {},
      messagesSince: async () => [{ id: 'reset-message', authenticated: true, from: ['noreply@myworkday.com'], to: [email], receivedAt: new Date().toISOString(), subject: 'Reset your password', text: 'Reset password: https://fixture.myworkdayjobs.com/password-reset?token=fixture' }],
    };
    page.on('request', request => { if (request.url().endsWith('/reset-request')) requests++; });
    const options = { tenant, email, newPassword: previous, vault, mailbox, verification: { provider: 'workday', recipient: email, since: new Date(), applicationUrl } };
    try {
      await page.goto(applicationUrl);
      assert.equal(await runWorkdayForgotPasswordFlow(page, options), accepted);
      assert.equal(requests, 1);
      assert.equal(resets, 1);
      assert.equal(vault.recovery(tenant)?.recovery?.confirmed, accepted);
      if (accepted) {
        assert.notEqual(vault.get(tenant)?.password, previous);
        assert.equal(page.url(), applicationUrl);
      } else {
        assert.equal(vault.get(tenant)?.password, previous);
        await page.goto(applicationUrl);
        await runWorkdayForgotPasswordFlow(page, { ...options, vault: new CredentialVault(directory, key) });
        assert.equal(requests, 1, 'Pending recovery must not send another reset request');
        assert.equal(resets, 1, 'Ambiguous reset must not submit again after navigation');
      }
    } finally {
      await browser.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('Workday reset without mailbox preserves credential and sends nothing', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<button data-automation-id=forgotPasswordLink onclick="throw Error(\'must not click\')">Forgot Password</button>');
    assert.equal(await runWorkdayForgotPasswordFlow(page, { tenant: 'fixture', email: 'fixture@example.test', newPassword: 'unused', verification: { provider: 'workday', recipient: 'fixture@example.test', since: new Date(), applicationUrl: 'https://fixture.myworkdayjobs.com/application' } }), false);
    assert.equal(await page.locator('html[data-autoapply-forgot-pw-attempted]').count(), 0);
  } finally { await browser.close(); }
});

test('Workday trusted pointer sends one login request when Enter would do nothing', { timeout: 90000 }, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workday-pointer-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const vault = new CredentialVault(directory, randomBytes(32));
  const tenant = 'workday:pointer-fixture';
  const email = 'fixture@example.test';
  vault.ensure(tenant, email);
  let posts = 0;
  const applicationUrl = 'https://fixture.myworkdayjobs.com/application';
  await page.route('https://fixture.myworkdayjobs.com/**', route => {
    if (route.request().method() === 'POST') {
      posts++;
      return route.fulfill({ body: '{}' });
    }
    return route.fulfill({ contentType: 'text/html', body: '<h1>Sign In</h1><form onsubmit="event.preventDefault()"><input type=email><input type=password onkeydown="if(event.key===\'Enter\')event.preventDefault()"><button type=button data-automation-id=signInSubmitButton onclick="if(event.isTrusted)fetch(\'/login\',{method:\'POST\'})">Sign In</button></form>' });
  });
  const since = new Date();
  const options = { vault, tenant, email, since, submittedCredentials: new Set<'signup' | 'signin'>(), verification: { provider: 'workday', recipient: email, since, applicationUrl } };
  try {
    await page.goto(applicationUrl);
    assert.equal(await authenticateApplication(page, options), 'progress');
    assert.equal(posts, 1);
    assert.equal(await authenticateApplication(page, options), 'review');
    assert.equal(posts, 1);
  } finally {
    await browser.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
