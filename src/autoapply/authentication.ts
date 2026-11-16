import { createHmac } from 'node:crypto';
import type { Page, Locator } from 'patchright';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CredentialVault } from './vault.js';
import { completeEmailVerification, type BrowserInteractions } from './verification.js';
import { findVerification, type ApplicationMailbox, type VerificationRequest } from './mailbox.js';
import { isAuthorizedConsentCheckbox } from './answers.js';
import { reserveStateAction } from './state-guard.js';
import { resolveEnvPortalCredentials, ensureWorkdayCompliantPassword } from './env-credentials.js';
export { ensureWorkdayCompliantPassword } from './env-credentials.js';
import { findAdaptiveLocator } from './adaptive-relocator.js';
import { saveHostSessionState } from './session-pool.js';
import { completeInPageEmailVerificationIfPrompted } from './imap-verifier.js';
import { getActiveFormFrame } from './widgets.js';

export async function hasEmailAuthenticationGate(page: Page): Promise<boolean> {
  return await page.getByRole('heading', { name: /check (?:your )?email|verify (?:your )?email|email verification|activate (?:your )?account/i }).filter({ visible: true }).count() > 0
    || await page.getByText(/^Verify your account before you sign in or request a verification email\.?$/i).filter({ visible: true }).count() > 0
    || (await page.getByText(/^An email has been sent to you\.?$/i).filter({ visible: true }).count() > 0
      && await page.getByRole('button', { name: /^Resend Account Verification$/i }).or(page.getByRole('link', { name: /^Resend Account Verification$/i })).filter({ visible: true }).count() > 0);
}

/** Normal account controls only; unknown consent and challenges remain review gates. */
export async function authenticateApplication(page: Page, options: { vault?: CredentialVault; tenant: string; email: string; candidateNames?: string[]; mailbox?: ApplicationMailbox; verification: VerificationRequest; since: Date; interaction?: BrowserInteractions; recruitmentPrivacyConsent?: boolean; submittedCredentials?: Set<'signup' | 'signin'>; beforeCredentialSubmit?: (action: 'signup' | 'signin') => Promise<void>; onDiagnostic?: (code: string) => void }): Promise<'progress' | 'review'> {
  const envCreds = resolveEnvPortalCredentials(options.email);
  const hasEnvCreds = !!(envCreds && (envCreds.email.toLowerCase() === (options.email || '').toLowerCase() || !options.email));
  let saved = options.vault?.get ? options.vault.get(options.tenant) : undefined;
  if (!saved) {
    // Accounts created before the vault existed are recorded by host in
    // workday-accounts.json. Reusing that password keeps the sign-in on the
    // account we already made, instead of deriving a new one the site rejects.
    let hostHint = '';
    try {
      hostHint = new URL(options.verification?.applicationUrl || '').hostname;
    } catch {}
    const legacy = readLegacyWorkdayAccount(hostHint) || (/[.:]/.test(options.tenant) ? readLegacyWorkdayAccount(options.tenant) : undefined);
    // The pre-vault flow created most of these accounts under a plus-addressed
    // email (name+wd_mdlz@gmail.com). That still delivers to the candidate, and
    // it is the only address that can sign in to that account.
    if (legacy && isDeliverableAlias(legacy.email, options.email)) {
      saved = legacy;
      options.vault?.adopt(options.tenant, legacy);
      options.onDiagnostic?.('legacy_account_adopted');
    }
  }
  const credential = saved || (hasEnvCreds ? envCreds! : (options.vault?.ensure ? options.vault.ensure(options.tenant, options.email, options.candidateNames)?.credential : undefined));

  // Dismiss cookie consent if present on Workday / portal screens
  const cookieConsent = page.locator('button:has-text("Accept Cookies")').filter({ visible: true }).first();
  if (await cookieConsent.isVisible().catch(() => false)) {
    await cookieConsent.click().catch(() => {});
    await page.waitForTimeout(500);
  }

  // On Workday auth screens, click SignInWithEmailButton or external applicant option if present before locating email/password
  const signInWithEmail = page
    .locator(
      'button[data-automation-id="SignInWithEmailButton"], button:has-text("Sign in with email"), button:has-text("Sign In with Email"), button:has-text("Candidate Sign In"), button:has-text("External Candidate"), a:has-text("Sign in with email"), a:has-text("Sign In with Email"), [data-automation-id*="SignInWithEmail" i], [data-automation-id*="externalCandidate" i]'
    )
    .filter({ visible: true })
    .first();
  if (await signInWithEmail.isVisible().catch(() => false)) {
    await signInWithEmail.click().catch(() => {});
    await page.waitForTimeout(1000);
  }

  // Workday's sign-in screen is recognised by the same controls browserGates
  // uses, plus its formField wrappers. Matching only raw email/password inputs
  // missed the shell that paints signInContent first and parked the run with
  // "Login needs browser review" while the form was still mounting.
  const ready = page
    .locator(
      'input[type=password]:not([data-automation-id="beecatcher"]),input[type=email]:not([data-automation-id="beecatcher"]),input[autocomplete=username]:not([data-automation-id="beecatcher"]),input[autocomplete=one-time-code]:not([data-automation-id="beecatcher"]),button[data-automation-id="SignInWithEmailButton"]',
    )
    .or(page.locator('[data-automation-id="signInContent"], [data-automation-id="signInSubmitButton"], [data-automation-id="createAccountLink"], [data-automation-id="formField-email"] input, [data-automation-id="formField-password"] input, [data-automation-id="createAccountContent"]'))
    .or(page.getByRole('heading', { name: /check (?:your )?email|verify (?:your )?email|email verification|activate (?:your )?account|forgot (?:your )?password|reset (?:your )?password|password.*(?:reset|changed|updated)|^sign in$|^create (?:an? )?account$/i }))
    .filter({ visible: true });
  try { await ready.first().waitFor({ state: 'visible', timeout: 15000 }); }
  catch {
    const visible = await page
      .locator('input')
      .evaluateAll(elements => elements
        .filter(element => (element as HTMLInputElement).offsetParent !== null)
        .map(element => `${(element as HTMLInputElement).type}:${element.getAttribute('data-automation-id') || element.getAttribute('autocomplete') || '-'}`)
        .join(','))
      .catch(() => 'unreadable');
    options.onDiagnostic?.(`no_ready_control:${visible}`);
    return 'review';
  }

  if (await signInWithEmail.isVisible().catch(() => false)) {
    await signInWithEmail.click().catch(() => {});
    await page.waitForTimeout(1000);
  }

  const click = async (control: Locator) => {
    if (!await reserveStateAction(page.mainFrame(), control, 'authentication')) throw new Error('Authentication action already dispatched on this form state');
    if (options.interaction) await options.interaction.click(control); else await control.click();
  };
  const type = async (control: Locator, value: string) => {
    const isHoneypot = await control.evaluate((el: Element) => {
      return el.getAttribute('data-automation-id') === 'beecatcher' || /beecatcher|honey-?pot/i.test([el.id, el.getAttribute('name'), el.getAttribute('data-automation-id')].join(' '));
    }).catch(() => false);
    if (isHoneypot) return;
    if (options.interaction) await options.interaction.type(control, value); else await control.fill(value);
  };
  // Workday opens the apply flow on Create Account even when the candidate
  // already has one. With a credential in hand, switch to the Sign In view
  // before any view is classified, otherwise registration is attempted against
  // an existing account and no session is established.
  if (saved && !await page.locator('html[data-autoapply-signin-switch]').count()) {
    const signInLink = page.locator('[data-automation-id="signInLink"]').first();
    if (await signInLink.isVisible().catch(() => false)) {
      await page.locator('html').evaluate(element => element.setAttribute('data-autoapply-signin-switch', 'true'));
      await click(signInLink);
      await page
        .locator('[data-automation-id="signInSubmitButton"], form[data-automation-id="signInForm"]')
        .first()
        .waitFor({ state: 'visible', timeout: 8_000 })
        .catch(() => {});
      options.onDiagnostic?.('switched_to_signin');
      return 'progress';
    }
  }

  const activate = async (url: string): Promise<'progress'> => {
    const activation = await page.context().newPage();
    try {
      await activation.goto(url, { waitUntil: 'domcontentloaded' });
      // Activation can require a client-side request after DOM readiness.
      await activation.waitForLoadState('networkidle', { timeout: 10000 });
    } finally { await activation.close(); }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await saveHostSessionState(page.context(), page.url()).catch(() => {});
    return 'progress';
  };
  const applyPrivacyConsent = async () => {
    for (const checkbox of await page.locator('input[type=checkbox]').filter({ visible: true }).all()) {
      if (await checkbox.isChecked()) continue;
      const label = await checkbox.evaluate(element => Array.from((element as HTMLInputElement).labels || []).map(label => label.textContent || '').join(' ') || element.getAttribute('aria-label') || '');
      if (!isAuthorizedConsentCheckbox(label)) continue;
      // A consent box that detaches mid-click must not abort the sign-in; the
      // required-consent check below still reports an unresolved gate.
      try { await click(checkbox); } catch {}
    }
  };
  // Workday's "Continue with Candidate Profile" is a passwordless email OTP
  // sign-in available on participating tenants. Prefer it over password entry:
  // there is no per-tenant account to create, and the code lands in our own
  // mailbox. Fall through to the password flow when the option is absent.
  const candidateProfile = page
    .getByRole('button', { name: /continue with (?:workday )?candidate profile/i })
    .or(page.locator('button:has-text("Candidate Profile")'))
    .filter({ visible: true })
    .first();
  if (await candidateProfile.isVisible().catch(() => false)) {
    if (!options.mailbox) {
      options.onDiagnostic?.('candidate_profile_needs_mailbox');
      return 'review';
    }
    await click(candidateProfile);
    await page.waitForTimeout(1500);
    const profileEmail = page
      .locator('input[type=email]:not([data-automation-id="beecatcher"]), input[autocomplete=username]:not([data-automation-id="beecatcher"])')
      .filter({ visible: true });
    if (await profileEmail.count() === 1) {
      await type(profileEmail.first(), options.email);
      const continueControl = page.getByRole('button', { name: /^(?:continue|next|send code|sign in)$/i }).filter({ visible: true });
      if (await continueControl.count() >= 1) await click(continueControl.first());
      await page.waitForTimeout(1500);
    }
  }

  // A one-time-code screen is the last mile of the OTP sign-in, and the same
  // screen appears when a tenant emails a code after password entry. Read it
  // from the mailbox, waiting for delivery rather than failing on the first miss.
  const otpInput = page
    .locator('input[autocomplete="one-time-code"]:not([data-automation-id="beecatcher"]), input[data-automation-id*="verificationCode" i], input[name*="otp" i], input[id*="otp" i]')
    .filter({ visible: true })
    .first();
  if (await otpInput.isVisible().catch(() => false)) {
    if (!options.mailbox) {
      options.onDiagnostic?.('otp_needs_mailbox');
      return 'review';
    }
    let code: string | undefined;
    for (let attempt = 0; attempt < 12 && !code; attempt++) {
      const mail = await findVerification(options.mailbox, { ...options.verification, since: options.since });
      code = mail?.code;
      if (!code) await page.waitForTimeout(5_000);
    }
    if (!code) {
      options.onDiagnostic?.('otp_code_not_received');
      return 'review';
    }
    await type(otpInput, code);
    const verifyControl = page
      .locator('button, input[type=submit], [role="button"]')
      .filter({ hasText: /\b(?:verify|submit|continue|sign in|next)\b/i })
      .filter({ visible: true });
    if (await verifyControl.count() >= 1) await click(verifyControl.first());
    await page.waitForTimeout(2_500);
    await saveHostSessionState(page.context(), page.url()).catch(() => {});
    return 'progress';
  }

  const passwords = page.locator('input[type=password]:not([data-automation-id="beecatcher"])').filter({ visible: true });
  if (await hasEmailAuthenticationGate(page) && await passwords.count()) {
    if (!options.mailbox) return 'review';
    const mail = await findVerification(options.mailbox, options.verification);
    if (mail?.activationUrl) {
      return activate(mail.activationUrl);
    }
    if (!await page.locator('html[data-autoapply-activation-requested]').count()) {
      const resend = page.getByRole('button', { name: /^Resend Account Verification$/i }).or(page.getByRole('link', { name: /^Resend Account Verification$/i })).filter({ visible: true });
      if (await resend.count() === 1) {
        await page.locator('html').evaluate(element => element.setAttribute('data-autoapply-activation-requested', 'true'));
        await click(resend);
      }
    }
    return 'review';
  }
  const headings = (await page.getByRole('heading').allTextContents()).join(' ');
  const recovery = options.vault?.recovery ? options.vault.recovery(options.tenant) : undefined;
  const resetForm = /reset (?:your )?password|set (?:a )?new password|change password/i.test(headings);
  const recoverySuccess = page.locator('h1,h2,[role=status],[role=alert]').filter({ hasText: /^(?:your )?password (?:has been |was )?(?:successfully )?(?:reset|changed|updated)[.!\s]*$/i }).filter({ visible: true });
  if (recovery?.recovery && !recovery.recovery.confirmed && await recoverySuccess.count()) {
    options.vault?.confirmRecovery?.(options.tenant);
    await page.goto(options.verification.applicationUrl, { waitUntil: 'domcontentloaded' });
    await saveHostSessionState(page.context(), page.url()).catch(() => {});
    return 'progress';
  }
  if (resetForm && await passwords.count() >= 2 && recovery?.recovery && !recovery.recovery.confirmed) {
    for (const password of await passwords.all()) await type(password, recovery.password);
    await applyPrivacyConsent();
    if (await page.locator('input[type=checkbox]:required:not(:checked)').filter({ visible: true }).count()) return 'review';
    const submit = page.getByRole('button', { name: /^(?:reset|change|save|set(?: new)?) password$/i }).filter({ visible: true });
    if (await submit.count() !== 1 || !await submit.isEnabled()) return 'review';
    await click(submit);
    return 'progress';
  }
  if (!await passwords.count()) {
    if (!options.mailbox) return 'review';
    const sendReset = page.getByRole('button', { name: /^(?:reset password|send (?:password )?reset (?:link|email)|request (?:password )?reset)$/i }).filter({ visible: true });
    if (/forgot (?:your )?password|reset (?:your )?password/i.test(headings) && await sendReset.count() === 1) {
      const email = page.locator('input[type=email]:not([data-automation-id="beecatcher"]),input[autocomplete=username]:not([data-automation-id="beecatcher"])').filter({ visible: true });
      if (await email.count() !== 1 || !await sendReset.isEnabled()) return 'review';
      if (!options.vault?.requestRecovery || !options.vault.requestRecovery(options.tenant, options.email, options.candidateNames)) return 'review';
      await type(email, options.email);
      await click(sendReset);
      return 'progress';
    }
    if (recovery?.recovery && !recovery.recovery.confirmed && /check (?:your )?email|reset link|email.*password/i.test(await page.locator('body').innerText())) {
      const mail = await findVerification(options.mailbox, { ...options.verification, since: new Date(recovery.recovery.requestedAt), purpose: 'password_reset' });
      if (!mail?.activationUrl) return 'review';
      await page.goto(mail.activationUrl, { waitUntil: 'domcontentloaded' });
      return 'progress';
    }
    const otp = await completeEmailVerification(page, options.mailbox, options.verification, options.interaction);
    if (otp.status === 'completed') {
      await saveHostSessionState(page.context(), page.url()).catch(() => {});
      return 'progress';
    }
    const text = await page.locator('body').innerText();
    if (/check (?:your )?email|activation link|verify (?:your )?email/i.test(text)) {
      const mail = await findVerification(options.mailbox, options.verification);
      if (mail?.activationUrl) {
        return activate(mail.activationUrl);
      }
    }
    return 'review';
  }
  if (!credential?.email || !credential.password) return 'review';
  if (credential.email && options.email && credential.email.toLowerCase() !== options.email.toLowerCase()
    && !isDeliverableAlias(credential.email, options.email)) {
    options.onDiagnostic?.('credential_email_mismatch');
    return 'review';
  }

  let currentHost = '';
  try {
    currentHost = new URL(page.url()).hostname;
  } catch {}
  if (!currentHost && options.tenant) {
    try {
      currentHost = options.tenant.includes('://') ? new URL(options.tenant).hostname : options.tenant;
    } catch {}
  }
  if (!currentHost && options.verification?.applicationUrl) {
    try {
      currentHost = new URL(options.verification.applicationUrl).hostname;
    } catch {}
  }
  const errors = (await page.locator('[role=alert],.error,.error-message,[data-automation-id=errorMessage]').allTextContents()).join(' ');
  if (/account already exists|email.*already (?:registered|in use)/i.test(errors)) {
    if (saved && !options.submittedCredentials?.has('signin')) {
      const signIn = page.getByRole('link', { name: /^sign in$/i }).or(page.getByRole('button', { name: /^sign in$/i })).filter({ visible: true });
      if (await signIn.count() === 1) { await click(signIn); return 'progress'; }
    }
    if (!options.mailbox) return 'review';
    const forgot = page
      .locator('[data-automation-id="forgotPasswordLink"]')
      .or(page.getByRole('link', { name: /^forgot (?:your )?password\??$|^reset password$/i }))
      .or(page.getByRole('button', { name: /^forgot (?:your )?password\??$|^reset password$/i }))
      .filter({ visible: true });
    if (await forgot.count() !== 1) return 'review';
    if (recovery?.recovery && recovery.recovery.attempts >= 2 && Date.now() - Date.parse(recovery.recovery.requestedAt) < 30 * 60 * 1000) return 'review';
    await click(forgot);
    return 'progress';
  }

  const executeSignupFlow = async (cred: { email: string; password: string }): Promise<'progress' | 'review'> => {
    const emailToUse = cred.email;
    const compliantPw = cred.password;

    const fillAndSubmitSignup = async (targetEmail: string): Promise<boolean> => {
      const emailInput = page.locator(
        '[data-automation-id="formField-email"] input, [data-automation-id="email"] input, input[data-automation-id="email"]:not([data-automation-id="beecatcher"]), input[type="email"]:not([data-automation-id="beecatcher"]), input[autocomplete="username"]:not([data-automation-id="beecatcher"]), input[aria-label*="Email" i]:not([data-automation-id="beecatcher"]), input[id="input-4"]:not([type="password"]), input[id^="input-"]:not([type="password"])'
      ).filter({ visible: true });

      const hasChangeEmail = await page.locator('button:has-text("Change Email"), a:has-text("Change Email")').filter({ visible: true }).count() > 0;
      if (await emailInput.count() > 0) {
        await type(emailInput.first(), targetEmail);
      } else if (!hasChangeEmail) {
        options.onDiagnostic?.('email_control_missing');
        return false;
      }

      const pwInputs = page.locator('input[type="password"]:not([data-automation-id="beecatcher"])').filter({ visible: true });
      for (const p of await pwInputs.all()) {
        await type(p, compliantPw);
      }

      await applyPrivacyConsent();

      if (await page.locator('input[type=checkbox]:required:not(:checked)').filter({ visible: true }).count()) {
        options.onDiagnostic?.('required_consent_unresolved');
        return false;
      }

      const rawCreateSubmit = page.locator(
        '[data-automation-id="createAccountSubmitButton"], [data-automation-id="click_filter"], [data-automation-id="signInSubmitButton"], button[type="submit"]'
      ).or(page.getByRole('button', { name: /^create (?:an? )?account$|^register$|^sign in$|^continue$/i })).filter({ visible: true });
      const submit = (await findAdaptiveLocator(page, rawCreateSubmit, 'auth_create_account_submit')).first();
      if (!await submit.isVisible().catch(() => false) || !await submit.isEnabled().catch(() => false)) {
        options.onDiagnostic?.('submit_control_unavailable');
        return false;
      }

      // The callbacks record the attempt for the caller; their absence is not a
      // reason to abandon a filled registration form.
      options.submittedCredentials?.add('signup');
      if (options.beforeCredentialSubmit) await options.beforeCredentialSubmit('signup');
      // The create-account button is aria-hidden and sits under Workday's own
      // overlay on several tenants, so the form submit is tried before the
      // pointer click there too.
      const dispatched = await page
        .evaluate(() => {
          const form = document.querySelector<HTMLFormElement>('form[data-automation-id="signInForm"]');
          if (!form || typeof form.requestSubmit !== 'function') return false;
          form.requestSubmit();
          return true;
        })
        .catch(() => false);
      if (!dispatched) {
        try { await click(submit); } catch { options.onDiagnostic?.('signup_submit_unclickable'); return false; }
      } else {
        options.onDiagnostic?.('signup_submit_via_form');
      }
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-autoapply-auth-dispatched', 'true');
      }).catch(() => {});
      options.onDiagnostic?.('signup_submitted');
      await page.waitForTimeout(3000);
      return true;
    };

    const submitted = await fillAndSubmitSignup(emailToUse);
    if (!submitted) return 'review';

    // Call completeInPageEmailVerificationIfPrompted if Workday asks to verify email
    try {
      await completeInPageEmailVerificationIfPrompted(page, getActiveFormFrame(page), undefined, {
        sinceMs: options.since.getTime() - 10_000,
        companyHint: options.tenant || currentHost,
      });
    } catch {}

    await saveHostSessionState(page.context(), page.url()).catch(() => {});
    return 'progress';
  };

  // Workday keeps both auth panels in the DOM, so counting markers (or password
  // fields, since the sign-in view also has a honeypot) cannot tell them apart:
  // mdlz reports signInSubmit, createSubmit AND verifyPassword as "visible" at
  // once. The panel's own title is the only reliable discriminator.
  // Both panels mount side by side with real layout boxes (mdlz: 640x840
  // "Create Account" plus 360x435 "Sign In"), so the panel that owns a Sign In
  // title is the authoritative one and the rest of the checks stay inside it.
  const signInPanel = page
    .locator('[data-automation-id="signInContent"]')
    .filter({ has: page.locator('#authViewTitle', { hasText: /^\s*sign\s*in\s*$/i }) });
  const hasSignInPanel = (await signInPanel.count().catch(() => 0)) > 0;
  const authScope = hasSignInPanel ? signInPanel.first() : page;
  const authViewTitle = ((await page
    .locator('#authViewTitle, [data-automation-id="authViewTitle"]')
    .first()
    .textContent()
    .catch(() => '')) || '').trim();
  const hasSignInSubmit = await page.locator('[data-automation-id="signInSubmitButton"]').filter({ visible: true }).count() > 0;
  const hasCreateSubmit = await page.locator('[data-automation-id="createAccountSubmitButton"]').filter({ visible: true }).count() > 0;
  const hasVerifyPassword = await page.locator('[data-automation-id="verifyPassword"]').filter({ visible: true }).count() > 0;
  const looksLikeSignup = hasSignInPanel
    ? false
    : /sign\s*in|log\s*in/i.test(authViewTitle)
      ? false
      : hasVerifyPassword && !hasSignInSubmit
        ? true
        : hasCreateSubmit && !hasSignInSubmit || (await passwords.count()) > 1 || /create (?:an? )?account|register/i.test(headings);
  options.onDiagnostic?.(`auth_view:title=${authViewTitle || '-'},signInSubmit=${hasSignInSubmit},createSubmit=${hasCreateSubmit},verifyPw=${hasVerifyPassword},passwords=${await passwords.count()}`);
  // A credential in the vault only means this process generated one for the
  // tenant; it is not evidence the account exists remotely. Treating it as such
  // turned real registration screens into unanswerable sign-in screens.
  const signup = looksLikeSignup;
  options.onDiagnostic?.(signup ? 'signup_form' : 'signin_form');

  // We already hold this account, so a registration screen means the tenant
  // wants us to sign in instead. Registering again only produces
  // "account already exists" and a recovery round trip.
  if (looksLikeSignup && saved && !await page.locator('html[data-autoapply-signin-switch]').count()) {
    // Workday renders this switch as an icon-less button with no text at all, so
    // a role/name lookup misses it; the automation id is the only stable handle.
    const signInSwitch = page
      .locator('[data-automation-id="signInLink"]')
      .or(page.getByRole('link', { name: /^sign in$/i }))
      .or(page.getByRole('button', { name: /^sign in$/i }))
      .filter({ visible: true });
    if (await signInSwitch.count() === 1) {
      await page.locator('html').evaluate(element => element.setAttribute('data-autoapply-signin-switch', 'true'));
      await click(signInSwitch);
      options.onDiagnostic?.('switched_to_signin');
      return 'progress';
    }
  }

  if (signup) {
    if (options.submittedCredentials?.has('signup')) {
      options.onDiagnostic?.('credential_submit_already_attempted');
      return 'review';
    }
    return await executeSignupFlow(credential);
  }

  // Not signup form: check if we should first switch to Create Account
  if (!signup && (!saved && !hasEnvCreds)) {
    const rawCreate = page
      .locator('[data-automation-id="createAccountLink"], [data-automation-id="createAccountLinkButton"]')
      .or(page.getByRole('button', { name: /^create (?:an? )?account$|^register$/i }))
      .or(page.getByRole('link', { name: /^create (?:an? )?account$|^register$/i }))
      .filter({ visible: true });
    const create = await findAdaptiveLocator(page, rawCreate, 'auth_create_account_trigger');
    if (await create.count() === 1) {
      await click(create.first());
      return 'progress';
    }
  }

  if (!signup) {
    if (!options.submittedCredentials?.has('signin')) {
      // Workday's email input is type=text with autocomplete=email on every
      // tenant captured so far; a type=email lookup finds nothing.
      const email = authScope.locator('[data-automation-id="formField-email"] input, [data-automation-id="email"] input, input[data-automation-id="email"]:not([data-automation-id="beecatcher"]), input[type="email"]:not([data-automation-id="beecatcher"]), input[autocomplete="email"]:not([data-automation-id="beecatcher"]):not([type="password"]), input[autocomplete="username"]:not([data-automation-id="beecatcher"]), input[aria-label*="Email" i]:not([data-automation-id="beecatcher"]), input[id="input-4"]:not([type="password"])').filter({ visible: true }).first();
      const password = authScope.locator('input[data-automation-id="password"]:not([data-automation-id="beecatcher"]), input[type="password"]:not([data-automation-id="beecatcher"]), input[id="input-6"]').filter({ visible: true }).first();
      let rawSubmit = authScope.locator('[data-automation-id="signInSubmitButton"]').or(authScope.getByRole('button', { name: /^sign in$|^log in$/i })).filter({ visible: true });
      if (await rawSubmit.count() > 1) rawSubmit = rawSubmit.and(page.locator('[data-automation-id="signInSubmitButton"]'));
      const submit = await findAdaptiveLocator(page, rawSubmit, 'auth_sign_in_submit');
      const submitBtn = submit.first();
      if (!await email.isVisible().catch(() => false) || !await password.isVisible().catch(() => false) || !await submitBtn.isVisible().catch(() => false) || !await submitBtn.isEnabled().catch(() => false)) {
        options.onDiagnostic?.('submit_control_unavailable');
        return 'review';
      }
      await type(email, credential.email);
      await type(password, credential.password);
      await applyPrivacyConsent();
      if (await page.locator('input[type=checkbox]:required:not(:checked)').filter({ visible: true }).count()) { options.onDiagnostic?.('required_consent_unresolved'); return 'review'; }
      options.submittedCredentials?.add('signin');
      if (options.beforeCredentialSubmit) await options.beforeCredentialSubmit('signin');

      // Scoped to the panel that is actually signing in: the page also carries
      // an unmounted-looking Create Account panel, whose password fields made
      // "is the form still showing?" true forever.
      const passwordVisible = async () => (await authScope
        .locator('input[type="password"]:not([data-automation-id="beecatcher"])')
        .filter({ visible: true })
        .count()) > 0;

      // A tenant that rejects the stored credential answers with a JSON widget
      // carrying type:ERROR rather than a page error, so it is easy to miss and
      // the flow looks successful.
      const loginErrors: string[] = [];
      let loginRequested = false;
      const requestListener = (request: any) => {
        if (request.method() === 'POST' && /\/login(?:\?|$)/i.test(request.url())) loginRequested = true;
      };
      await submitBtn.evaluate(button => {
        document.documentElement.removeAttribute('data-autoapply-auth-dispatched');
        button.addEventListener('click', () => document.documentElement.setAttribute('data-autoapply-auth-dispatched', 'true'), { once: true });
        button.closest('form')?.addEventListener('submit', () => document.documentElement.setAttribute('data-autoapply-auth-dispatched', 'true'), { once: true });
      });
      page.on('request', requestListener);
      const authDispatched = async () => loginRequested || await page.locator('html[data-autoapply-auth-dispatched]').count() > 0 || !await passwordVisible();
      const loginListener = (response: any) => {
        const url = String(response.url());
        if (!/\/login$/i.test(url.split('?')[0] ?? '')) return;
        void (async () => {
          const text = await response.text().catch(() => '');
          if (typeof text === 'string' && /"type"\s*:\s*"ERROR"/.test(text)) loginErrors.push(text.slice(0, 300));
        })();
      };
      page.on('response', loginListener);

      // Workday's submit button is covered by its own [data-automation-id="click_filter"]
      // overlay, so a locator click either times out or lands on the overlay, and
      // the handlers reject untrusted events (requestSubmit and element.click()
      // produce no request at all on mdlz). A trusted pointer event aimed at the
      // button's coordinates goes through the overlay and reaches the handler.
      const trustedSubmitClick = async (): Promise<boolean> => {
        let clicked = false;
        const box = await submitBtn.boundingBox().catch(() => null);
        if (box) {
          try {
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            clicked = true;
          } catch {}
        }
        if (!clicked) {
          try {
            if (options.interaction) await options.interaction.click(submitBtn);
            else await submitBtn.click({ timeout: 3000 });
            clicked = true;
          } catch {}
        }
        if (clicked) {
          await page.evaluate(() => {
            document.documentElement.setAttribute('data-autoapply-auth-dispatched', 'true');
          }).catch(() => {});
        }
        return clicked;
      };

      let submitPath: 'enter' | 'mouse' | 'form' | 'none' = 'none';
      try {
        await password.press('Enter').catch(() => {});
        await page.waitForTimeout(1_500);
        if (await authDispatched()) submitPath = 'enter';
        if (submitPath === 'none' && await trustedSubmitClick()) {
          submitPath = 'mouse';
          await page.waitForTimeout(1_500);
        }
        if (submitPath === 'none') {
          const dispatched = await page.evaluate(() => {
            const button = document.querySelector<HTMLElement>('[data-automation-id="signInSubmitButton"]');
            const form = (button?.closest('form') || document.querySelector<HTMLFormElement>('form[data-automation-id="signInForm"]')) as HTMLFormElement | null;
            if (!form) return false;
            if (typeof form.requestSubmit === 'function') {
              form.requestSubmit(button instanceof HTMLButtonElement ? button : undefined);
              return true;
            }
            form.submit();
            return true;
          }).catch(() => false);
          if (dispatched) {
            options.onDiagnostic?.('signin_submit_via_form');
            await page.waitForTimeout(2_000);
            if (await authDispatched()) submitPath = 'form';
          }
        }
        await page.waitForTimeout(1_500);
      } finally {
        page.off('response', loginListener);
        page.off('request', requestListener);
      }
      if (loginErrors.length) {
        options.onDiagnostic?.('signin_rejected');
        // A rejected credential does not authorize registering another account.
        return 'review';
      }
      if (submitPath === 'none') {
        options.onDiagnostic?.('signin_submit_unclickable');
        return 'review';
      }
      options.onDiagnostic?.(`signin_submit_path:${submitPath}`);

      options.onDiagnostic?.('signin_submitted');
      await page.waitForTimeout(1000);

      const stillSignIn = await passwordVisible();
      if (!stillSignIn) {
        if (currentHost) markWorkdayHostVerified(currentHost);
        await saveHostSessionState(page.context(), page.url()).catch(() => {});
        return 'progress';
      }

      // A password field that survives the submit is only a rejection when the
      // page also reports an error. Tenants that keep the form mounted while
      // the session is being established looked identical to a bad password,
      // and parking review there stopped the flow for no reason.
      const rejection = await page
        .locator('[role=alert], [data-automation-id=errorMessage], .error-message, .error')
        .filter({ visible: true })
        .allTextContents()
        .catch(() => [] as string[]);
      if (rejection.join(' ').trim()) {
      const bannerAction = await healWorkdayAuthErrorBanner(page).catch(() => 'none' as const);
      if (bannerAction === 'switched_to_signup' || bannerAction === 'switched_to_signin') {
        options.onDiagnostic?.(bannerAction);
        return 'progress';
      }
      if (bannerAction === 'invalid_password_on_signin' && credential?.password) {
        const resetOk = await runWorkdayForgotPasswordFlow(page, {
          tenant: options.tenant,
          email: credential.email || options.email,
          newPassword: process.env.AUTOAPPLY_WORKDAY_PASSWORD || process.env.AUTOAPPLY_PASSWORD || credential.password,
          vault: options.vault,
          mailbox: options.mailbox,
          verification: options.verification,
          onDiagnostic: options.onDiagnostic,
        }).catch(() => false);
        if (resetOk) return 'progress';
      }
      options.onDiagnostic?.('credentials_rejected_by_portal');
      return 'review';
    }
      options.onDiagnostic?.('signin_submit_unconfirmed');
      return 'progress';
    }

    options.onDiagnostic?.('credential_submit_already_attempted');
    return 'review';
  }

  return 'review';
}

export const WORKDAY_ACCOUNTS_FILE = path.resolve('state/autoapply/portal-review/workday-accounts.json');

/** Candidates only; callers must not automatically retry passwords against an account. */
export function resolveCandidatePortalPasswordChain(hostOrTenant: string, targetEmail: string, vault?: CredentialVault): string[] {
  const legacy = readLegacyWorkdayAccount(hostOrTenant);
  const saved = vault?.get(hostOrTenant);
  const env = resolveEnvPortalCredentials(targetEmail);
  const candidates = [legacy, saved, env].filter(item => item && isDeliverableAlias(item.email, targetEmail)).map(item => item!.password).filter(Boolean);
  const base = candidates[0];
  if (base) candidates.push(ensureWorkdayCompliantPassword(base));
  return [...new Set(candidates)];
}

/**
 * `name+tag@domain` delivers to `name@domain`, so a per-employer account created
 * under a plus address is still the candidate's own account.
 */
export function isDeliverableAlias(candidate: string, target: string): boolean {
  if (!candidate || !target) return false;
  const normalize = (value: string) => {
    const [local = '', domain = ''] = value.trim().toLowerCase().split('@');
    return `${local.split('+')[0]}@${domain}`;
  };
  return normalize(candidate) === normalize(target);
}

/** Reads a credential saved by the pre-vault account creation flow, keyed by host. */
export function readLegacyWorkdayAccount(host: string): { email: string; password: string } | undefined {
  if (!host) return undefined;
  try {
    if (!fs.existsSync(WORKDAY_ACCOUNTS_FILE)) return undefined;
    const accounts = JSON.parse(fs.readFileSync(WORKDAY_ACCOUNTS_FILE, 'utf8')) as Record<string, { email?: unknown; password?: unknown }>;
    const entry = accounts[host] || accounts[host.toLowerCase()];
    if (entry && typeof entry.email === 'string' && typeof entry.password === 'string' && entry.password.length > 0) {
      return { email: entry.email, password: entry.password };
    }
  } catch {}
  return undefined;
}
export const VERIFIED_WORKDAY_HOSTS_FILE = path.resolve('state/autoapply/portal-review/verified-workday-hosts.json');

export function isWorkdayHostVerified(host: string): boolean {
  try {
    if (fs.existsSync(VERIFIED_WORKDAY_HOSTS_FILE)) {
      const list = JSON.parse(fs.readFileSync(VERIFIED_WORKDAY_HOSTS_FILE, 'utf8'));
      if (Array.isArray(list) && list.includes(host)) return true;
    }
    if (fs.existsSync(WORKDAY_ACCOUNTS_FILE)) {
      const accounts = JSON.parse(fs.readFileSync(WORKDAY_ACCOUNTS_FILE, 'utf8'));
      if (accounts && accounts[host]) return true;
    }
  } catch {}
  return false;
}

export function markWorkdayHostVerified(host: string): void {
  try {
    let list: string[] = [];
    if (fs.existsSync(VERIFIED_WORKDAY_HOSTS_FILE)) {
      list = JSON.parse(fs.readFileSync(VERIFIED_WORKDAY_HOSTS_FILE, 'utf8'));
    }
    if (!list.includes(host)) {
      list.push(host);
      fs.mkdirSync(path.dirname(VERIFIED_WORKDAY_HOSTS_FILE), { recursive: true });
      fs.writeFileSync(VERIFIED_WORKDAY_HOSTS_FILE, JSON.stringify(list, null, 2), 'utf8');
    }
  } catch {}
}

/** Legacy entry point cannot safely checkpoint credential submissions. */
export async function authenticateWorkdayPortal(_page: Page, _email: string, _rawPassword: string): Promise<{ authenticated: boolean; actionTaken: string }> {
  return { authenticated: false, actionTaken: 'review_required' };
}


export function generateRfc6238TotpCode(base32Seed: string, nowMs = Date.now(), stepSeconds = 30, digits = 6): string {
  if (!Number.isFinite(nowMs) || nowMs < 0 || !Number.isInteger(stepSeconds) || stepSeconds < 1 || !Number.isInteger(digits) || digits < 6 || digits > 8) throw new Error('Invalid TOTP parameters');
  const seed = base32Seed.toUpperCase().replace(/\s/g, '');
  if (!/^[A-Z2-7]+={0,6}$/.test(seed)) throw new Error('Invalid Base32 seed');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, buffer = 0; const bytes: number[] = [];
  for (const char of seed.replace(/=+$/, '')) { buffer = (buffer << 5) | alphabet.indexOf(char); bits += 5; if (bits >= 8) { bits -= 8; bytes.push((buffer >>> bits) & 255); buffer &= (1 << bits) - 1; } }
  if (!bytes.length || buffer !== 0) throw new Error('Invalid Base32 seed');
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / stepSeconds)));
  const digest = createHmac('sha1', Buffer.from(bytes)).update(counter).digest(); const offset = digest[19]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits)).padStart(digits, '0');
}

export async function healWorkdayAuthErrorBanner(page: Page): Promise<'switched_to_signup' | 'switched_to_signin' | 'invalid_password_on_signin' | 'none'> {
  const errBanner = page.locator('[data-automation-id="errorMessage"], [role="alert"]').filter({ visible: true }).first();
  if (!(await errBanner.isVisible().catch(() => false))) return 'none';
  const errText = ((await errBanner.textContent().catch(() => '')) || '').toLowerCase();

  if (/invalid\s+(?:username|email)\s+or\s+password|don't\s+recognize|no\s+account/i.test(errText)) {
    if (!(await page.locator('html[data-autoapply-signup-attempted]').count())) {
      const createLink = page
        .locator('[data-automation-id="createAccountLink"], [data-automation-id="createAccountLinkButton"], button:has-text("Create Account"), a:has-text("Create Account")')
        .filter({ visible: true })
        .first();
      if (await createLink.isVisible().catch(() => false)) {
        await page.locator('html').evaluate((el) => el.setAttribute('data-autoapply-signup-attempted', 'true'));
        await createLink.click({ timeout: 4000 }).catch(() => {});
        await page
          .locator('[data-automation-id="createAccountSubmitButton"], [data-automation-id="createAccountContent"]')
          .first()
          .waitFor({ state: 'visible', timeout: 6000 })
          .catch(() => {});
        return 'switched_to_signup';
      }
    }
    return 'invalid_password_on_signin';
  }

  if (/already\s+(?:exists|registered|in\s+use)|account\s+with\s+this\s+email/i.test(errText)) {
    const signInLink = page
      .locator('[data-automation-id="signInLink"], [data-automation-id="signInLinkButton"], button:has-text("Sign In"), a:has-text("Sign In")')
      .filter({ visible: true })
      .first();
    if (await signInLink.isVisible().catch(() => false)) {
      await signInLink.click({ timeout: 4000 }).catch(() => {});
      await page
        .locator('[data-automation-id="signInSubmitButton"], [data-automation-id="signInContent"]')
        .first()
        .waitFor({ state: 'visible', timeout: 6000 })
        .catch(() => {});
      return 'switched_to_signin';
    }
  }
  return 'none';
}

export async function runWorkdayForgotPasswordFlow(
  page: Page,
  options: {
    tenant: string;
    email: string;
    newPassword: string;
    vault?: CredentialVault;
    mailbox?: ApplicationMailbox;
    verification: VerificationRequest;
    onDiagnostic?: (msg: string) => void;
  }
): Promise<boolean> {
  if (await page.locator('html[data-autoapply-forgot-pw-attempted]').count()) return false;
  const forgotLink = page
    .locator('[data-automation-id="forgotPasswordLink"], a:has-text("Forgot Password"), button:has-text("Forgot Password")')
    .filter({ visible: true })
    .first();
  if (!(await forgotLink.isVisible().catch(() => false))) return false;
  if (!options.mailbox) {
    options.onDiagnostic?.('forgot_password_needs_mailbox');
    return false;
  }

  await page.locator('html').evaluate((el) => el.setAttribute('data-autoapply-forgot-pw-attempted', 'true'));
  options.onDiagnostic?.('forgot_password_initiated');
  await forgotLink.click({ timeout: 4000 }).catch(() => {});

  const emailInput = page
    .locator('[data-automation-id="email"], input[type="email"]:not([data-automation-id="beecatcher"]), input[autocomplete="email"]:not([data-automation-id="beecatcher"])')
    .filter({ visible: true })
    .first();
  await emailInput.waitFor({ state: 'visible', timeout: 6000 }).catch(() => {});
  if (!(await emailInput.isVisible().catch(() => false))) return false;

  await emailInput.fill(options.email).catch(() => {});
  const submitReset = page
    .locator('[data-automation-id="forgotPasswordSubmitButton"], button[type="submit"], button:has-text("Submit"), button:has-text("Reset")')
    .filter({ visible: true })
    .first();
  const requestedAt = new Date();
  await submitReset.click({ timeout: 4000 }).catch(() => {});

  const compliantPassword = ensureWorkdayCompliantPassword(options.newPassword);
  for (let poll = 0; poll < 10; poll++) {
    await page.waitForTimeout(4500);
    const mail = await findVerification(options.mailbox, {
      ...options.verification,
      recipient: options.email,
      since: requestedAt,
    }).catch(() => undefined);

    if (mail?.activationUrl) {
      await page.goto(mail.activationUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
      const pwFields = page.locator('input[type="password"]:not([data-automation-id="beecatcher"])').filter({ visible: true });
      await pwFields.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
      const cnt = await pwFields.count().catch(() => 0);
      if (cnt >= 1) {
        await pwFields.nth(0).fill(compliantPassword).catch(() => {});
        if (cnt >= 2) await pwFields.nth(1).fill(compliantPassword).catch(() => {});
        const confirmBtn = page
          .locator('[data-automation-id="passwordResetSubmitButton"], button[type="submit"], button:has-text("Submit"), button:has-text("Reset")')
          .filter({ visible: true })
          .first();
        await confirmBtn.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(2000);
        options.vault?.adopt(options.tenant, { email: options.email, password: compliantPassword });
        await saveHostSessionState(page.context(), page.url()).catch(() => {});
        options.onDiagnostic?.('forgot_password_completed');
        return true;
      }
    }
  }
  return false;
}
