import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const previousDirectory = process.cwd();
const root = mkdtempSync(path.join(tmpdir(), 'verification-window-'));
process.chdir(root);
const { AutoApplyRunner } = await import('./runner.js');
const { CredentialVault } = await import('./vault.js');
const { verificationFromMail } = await import('./mailbox.js');
after(() => { process.chdir(previousDirectory); try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {} });
const email = 'fixture@example.test';
const recipientHash = createHash('sha256').update(email).digest('hex');
const profile = { personal: { firstName: 'Fixture', lastName: 'User', email, country: 'India' }, professional: {}, workAuthorization: {}, eeo: {}, education: [], experience: [] };
const applicationUrl = 'https://fixture.wd1.myworkdayjobs.com/careers/job/Engineer_R1/apply';
const options = { url: applicationUrl, profile, requisition: { provider: 'workday', tenant: 'fixture', jobId: 'R1', key: 'workday:fixture:R1' }, submit: false };

test('pending verification restores its own request time, not the new run clock', () => {
  const runner = new AutoApplyRunner() as any;
  const old = new Date(Date.now() - 140 * 60_000).toISOString();
  const startTime = new Date().toISOString();
  const report = { startTime };
  runner.restoreVerificationRequest({ startTime: old, verificationRequestedAt: old, verificationRecipientHash: recipientHash }, report, options, true);
  assert.equal(report.startTime, startTime);
  assert.equal((report as any).verificationRequestedAt, old);
  for (const saved of [
    { startTime: old },
    { startTime: old, verificationRequestedAt: old, verificationRecipientHash: 'different-candidate' },
    { startTime: old, verificationRequestedAt: old },
    { startTime: old, receipt: { text: 'Already submitted' } },
    { startTime: new Date(Date.now() + 60_000).toISOString() },
  ]) {
    const rejected = { startTime };
    runner.restoreVerificationRequest(saved, rejected, options, false);
    assert.equal((rejected as any).verificationRequestedAt, undefined);
  }
  const legacy = { startTime };
  runner.restoreVerificationRequest({ startTime: old, credentialAttempts: ['signin'] }, legacy, options, true);
  assert.equal((legacy as any).verificationRequestedAt, old, 'legacy recovery needs explicit credential dispatch evidence');
});

test('a retry activates the 138-minute-old pending email once without another credential dispatch', { timeout: 90000 }, async () => {
  const runner = new AutoApplyRunner() as any;
  const requestedAt = new Date(Date.now() - 140 * 60_000).toISOString();
  const receivedAt = new Date(Date.now() - 138 * 60_000).toISOString();
  const mail = { id: 'pending-workday-verification', authenticated: true, from: ['noreply@otp.workday.com'], to: [email], receivedAt, subject: 'Verify your account', text: 'Activate your account: https://fixture.wd1.myworkdayjobs.com/careers/activate/synthetic' };
  let activations = 0;
  let showGate = true;
  let credentialPosts = 0;
  let querySince = 0;
  const claims = new Set<string>();
  const report = { startTime: new Date().toISOString(), credentialAttempts: ['signin'], logs: [], actions: [], fieldsFilled: 0 };
  runner.restoreVerificationRequest({ startTime: requestedAt, credentialAttempts: ['signin'] }, report, options, true);
  await runner.initBrowser(true);
  try {
    await runner.getBrowserContext().route('https://fixture.wd1.myworkdayjobs.com/**', (route: any) => {
      if (route.request().method() === 'POST') credentialPosts++;
      if (route.request().url().includes('/activate/')) { activations++; showGate = false; return route.fulfill({ contentType: 'text/html', body: '<h1>Account verified</h1>' }); }
      return route.fulfill({ contentType: 'text/html', body: !showGate ? '<h1>Application form</h1><label>First name<input type=text></label>' : '<h1>Check your email</h1><p>Verify your email using the activation link.</p>' });
    });
    await runner.page.goto(applicationUrl);
    const request = { ...options, sessionDir: path.join(root, 'activation-checkpoint'), mailbox: { close: async () => {}, messagesSince: async (since: Date) => { querySince = since.getTime(); return Date.parse(mail.receivedAt) >= since.getTime() ? [mail] : []; } }, claimMail: (id: string) => { if (claims.has(id)) return false; claims.add(id); return true; } };
    assert.equal(await runner.authenticationStep(request, report, new Set(['signin'])), 'progress');
    assert.equal(querySince, Date.parse(requestedAt));
    assert.equal(activations, 1);
    assert.equal(credentialPosts, 0);
    assert.equal(await runner.page.getByRole('heading').innerText(), 'Application form');
    assert.equal(runner.getBrowserContext().pages().length, 1);
    const saved = JSON.parse(readFileSync(path.join(request.sessionDir, 'checkpoint.json'), 'utf8')).report;
    assert.equal(saved.verificationMessageId, mail.id, 'link consumption is durable before navigation');
    const retryReport = { startTime: new Date().toISOString(), logs: [], actions: [] };
    runner.restoreVerificationRequest(saved, retryReport, options, true);
    showGate = true;
    await runner.page.goto(applicationUrl);
    assert.equal(await runner.authenticationStep({ ...request, claimMail: undefined }, retryReport, new Set(['signin'])), 'review');
    assert.equal(activations, 1, 'the same pending link is not reopened after a checkpoint restart');
    assert.equal(credentialPosts, 0);
    const verification = { provider: 'workday', recipient: email, since: new Date(requestedAt), applicationUrl };
    assert.equal(verificationFromMail({ ...mail, receivedAt: new Date(Date.parse(requestedAt) - 1).toISOString() }, verification), undefined);
    assert.equal(verificationFromMail({ ...mail, to: ['other@example.test'] }, verification), undefined);
    assert.equal(verificationFromMail({ ...mail, authenticated: false }, verification), undefined);
    assert.equal(verificationFromMail({ ...mail, text: 'Activate: https://other.wd1.myworkdayjobs.com/careers/activate/synthetic' }, verification), undefined);
  } finally { await runner.close(); }
});

test('credential dispatch checkpoints the new verification request before clicking', { timeout: 90000 }, async () => {
  const runner = new AutoApplyRunner() as any;
  const vault = new CredentialVault(path.join(root, 'vault'), randomBytes(32));
  vault.ensure('workday:fixture', email);
  const sessionDir = path.join(root, 'request-checkpoint');
  let posts = 0;
  await runner.initBrowser(true);
  try {
    await runner.getBrowserContext().route('https://fixture.wd1.myworkdayjobs.com/**', (route: any) => {
      if (route.request().method() === 'POST') { posts++; return route.fulfill({ body: '{}' }); }
      return route.fulfill({ contentType: 'text/html', body: '<h1>Sign In</h1><input type=email><input type=password><button data-automation-id=signInSubmitButton onclick="fetch(\'/login\',{method:\'POST\'}).then(()=>document.body.innerHTML=\'<h1>Application form</h1>\')">Sign In</button>' });
    });
    await runner.page.goto(applicationUrl);
    const report = { startTime: new Date(Date.now() - 60_000).toISOString(), logs: [], fieldsFilled: 0, fieldsFound: 0, unmappedFields: 0, stepsTraversed: 0, actions: [] };
    assert.equal(await runner.authenticationStep({ ...options, vault, sessionDir }, report, new Set()), 'progress');
    const saved = JSON.parse(readFileSync(path.join(sessionDir, 'checkpoint.json'), 'utf8')).report;
    assert.ok(Date.parse(saved.verificationRequestedAt) > Date.parse(report.startTime));
    assert.equal(saved.verificationRecipientHash, recipientHash);
    assert.deepEqual(saved.credentialAttempts, ['signin']);
    assert.equal(posts, 1);
  } finally { await runner.close(); }
});
