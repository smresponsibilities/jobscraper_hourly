// src/autoapply/workday-entry.ts
import type { Page } from 'patchright';
import { safeOp } from './workday/safe-op.js';

export interface WorkdayEntryOptions {
  onActivity?: (stage: string) => void;
}

export interface WorkdayEntryResult {
  enteredWizard: boolean;
  jobClosed: boolean;
  entryMethod:
    | 'already_in_wizard'
    | 'use_last_app'
    | 'apply_manually_btn'
    | 'autofill_resume_btn'
    | 'direct_url_fallback'
    | 'closed'
    | 'rate_limited';
  rateLimited?: boolean;
}

export async function ensureWorkdayApplicationStarted(
  page: Page,
  options?: WorkdayEntryOptions
): Promise<WorkdayEntryResult> {
  options?.onActivity?.('init');
  const currentUrl = page.url();
  if (!currentUrl.toLowerCase().includes('myworkdayjobs.com')) {
    return { enteredWizard: true, jobClosed: false, entryMethod: 'already_in_wizard' };
  }

  const checkRateLimitedOrMaintenance = async (): Promise<boolean> => {
    const url = page.url().toLowerCase();
    if (url.includes('maintenance-page') || url.includes('/maintenance')) {
      return true;
    }
    return await page
      .evaluate(() => {
        const title = (document.title || '').toLowerCase();
        const txt = (document.body?.innerText || '').toLowerCase();
        return /too many requests|429\s+too\s+many\s+requests|rate\s+limit(?:ed)?|undergoing scheduled maintenance|service is temporarily unavailable/i.test(
          title + ' ' + txt
        );
      })
      .catch(() => false);
  };

  const checkJobClosed = async (): Promise<boolean> => {
    return await page
      .evaluate(() => {
        const txt = (document.body?.innerText || '').toLowerCase();
        return /job is no longer available|page you are looking for doesn't exist|position has been filled|no longer accepting applications|job requisition has been closed|this job has expired|requisition is closed/i.test(
          txt
        );
      })
      .catch(() => false);
  };

  if (await checkRateLimitedOrMaintenance()) {
    options?.onActivity?.('rate_limited');
    return { enteredWizard: false, jobClosed: false, entryMethod: 'rate_limited', rateLimited: true };
  }

  options?.onActivity?.('check_session_modal');
  // Ticket GEN-99: Dismiss "Are You Still With Us?" session timeout modal if present
  const isSessionModal = await page.evaluate(() => {
    const txt = (document.body?.innerText || '').toLowerCase();
    return /are you still with us\??|session is about to expire/i.test(txt);
  }).catch(() => false);
  if (isSessionModal) {
    const sessionBtn = page.locator(
      'button:has-text("Continue"), button:has-text("Yes"), button:has-text("I\'m still here"), [data-automation-id="sessionTimeoutContinueButton"], [data-automation-id="dialogKeepAliveButton"]'
    ).first();
    await safeOp(() => sessionBtn.click({ timeout: 2000 }));
  }

  options?.onActivity?.('wait_controls');
  // 1. Wait for Workday SPA client to mount controls, posting header, or closed banner (Ticket GEN-67)
  const initialControl = page.locator?.(
    '[data-automation-id="adventureButton"], [data-automation-id="applyButton"], [data-automation-id="jobPostingHeader"], [data-automation-id="signInContent"], [data-automation-id="createAccountContent"], [data-automation-id="bottom-navigation-next-button"], [data-automation-id="legalNoticeAcceptButton"], [data-automation-id="applyAdventurePage"], [data-automation-id="autofillWithResume"], [data-automation-id="applyManually"], button:has-text("Apply"), button:has-text("Accept Cookies")'
  );
  if (initialControl) {
    await safeOp(() => initialControl.first().waitFor({ state: 'visible', timeout: 8000 }));
  }

  if (await checkRateLimitedOrMaintenance()) {
    options?.onActivity?.('rate_limited');
    return { enteredWizard: false, jobClosed: false, entryMethod: 'rate_limited', rateLimited: true };
  }

  options?.onActivity?.('check_closed');
  if (await checkJobClosed()) {
    return { enteredWizard: false, jobClosed: true, entryMethod: 'closed' };
  }

  // 2. Check if we are already on the auth screen or form wizard
  const hasWizardOrAuth = async (): Promise<boolean> => {
    const url = page.url();
    const isApplyRoute = /\/apply(?:[/?#]|$)/i.test(url);
    const utilitySignIn = page.locator('[data-automation-id="utilityButtonSignIn"]').filter({ visible: true }).first();
    if (isApplyRoute && await utilitySignIn.isVisible().catch(() => false)) {
      const inputs = await page.locator('input[type="email"], input[type="password"], input[autocomplete="email"]').filter({ visible: true }).count().catch(() => 0);
      if (inputs === 0) {
        await safeOp(() => utilitySignIn.click({ timeout: 2500 }));
        await page.waitForTimeout(1000);
      }
    }
    if (!isApplyRoute) {
      const overviewApplyVisible = await page
        .locator('[data-automation-id="adventureButton"], [data-automation-id="applyButton"]')
        .filter({ visible: true })
        .count()
        .catch(() => 0);
      if (overviewApplyVisible > 0) return false;
    }
    const count = await page.locator(
      '[data-automation-id="signInContent"], [data-automation-id="createAccountContent"], [data-automation-id="signInSubmitButton"], [data-automation-id="createAccountSubmitButton"], [data-automation-id="SignInWithEmailButton"], [data-automation-id="bottom-navigation-next-button"], [data-automation-id^="formField-"], input[type="email"]:not([data-automation-id="beecatcher"]), input[autocomplete="email"]:not([data-automation-id="beecatcher"]), input[type="password"]:not([data-automation-id="beecatcher"])'
    ).filter({ visible: true }).count().catch(() => 0);
    return count > 0;
  };

  options?.onActivity?.('check_wizard_or_auth');
  if (await hasWizardOrAuth()) {
    return { enteredWizard: true, jobClosed: false, entryMethod: 'already_in_wizard' };
  }

  options?.onActivity?.('dismiss_cookie');
  // 3. Dismiss any Workday cookie / legal notice banner first
  const cookieAccept = page
    .locator(
      'button[data-automation-id="legalNoticeAcceptButton"], button:has-text("Accept Cookies"), button:has-text("Accept All")'
    )
    .first();
  if (await cookieAccept.isVisible().catch(() => false)) {
    await safeOp(() => cookieAccept.click({ timeout: 2000 }));
    await page.waitForTimeout(1200);
  }

  options?.onActivity?.('click_apply');
  // 4. Click "Apply" button on Job Overview page
  const applyBtn = page
    .locator(
      '[data-automation-id="adventureButton"], [data-automation-id="applyButton"], a[data-automation-id="adventureButton"], button:has-text("Apply"), a:has-text("Apply"), button:has-text("Apply to Job"), a:has-text("Apply to Job"), button:has-text("Apply Now"), a:has-text("Apply Now"), a[href*="/apply"]'
    )
    .first();

  if (await applyBtn.isVisible().catch(() => false)) {
    await safeOp(() => applyBtn.scrollIntoViewIfNeeded());
    await safeOp(() => applyBtn.click({ timeout: 4000 }));
    // The start chooser is the usual result of clicking Apply, and it takes a
    // while to paint; waiting only for form fields made the chooser look absent.
    await safeOp(() =>
      page
        .locator('[data-automation-id="applyAdventurePage"], [data-automation-id="applyManually"], [data-automation-id="useMyLastApplication"], [data-automation-id="autofillWithResume"], [data-automation-id="signInContent"], [data-automation-id="createAccountContent"], [data-automation-id^="formField-"], input[type="email"], input[type="password"]')
        .first()
        .waitFor({ state: 'visible', timeout: 10_000 })
    );
  } else {
    // If no Apply button is visible on a Workday overview page, check again if closed
    if (await checkRateLimitedOrMaintenance()) {
      options?.onActivity?.('rate_limited');
      return { enteredWizard: false, jobClosed: false, entryMethod: 'rate_limited', rateLimited: true };
    }
    if (await checkJobClosed()) {
      return { enteredWizard: false, jobClosed: true, entryMethod: 'closed' };
    }
  }

  options?.onActivity?.('click_start_choice');
  // 5. Handle "Start Your Application" Modal (Use My Last Application -> Apply Manually -> Autofill with Resume)
  const modalOptions: Array<{ selector: string; method: WorkdayEntryResult['entryMethod'] }> = [
    {
      selector:
        '[data-automation-id="useMyLastApplication"], a:has-text("Use My Last Application"), button:has-text("Use My Last Application"), [role="button"]:has-text("Use My Last Application"), [data-automation-id*="useMyLastApplication" i]',
      method: 'use_last_app',
    },
    {
      selector:
        '[data-automation-id="applyManually"], a:has-text("Apply Manually"), button:has-text("Apply Manually"), [role="button"]:has-text("Apply Manually"), [data-automation-id*="applyManually" i], [data-automation-id="applyOption-applyManually"]',
      method: 'apply_manually_btn',
    },
    {
      selector:
        '[data-automation-id="autofillWithResume"], a:has-text("Autofill with Resume"), button:has-text("Autofill with Resume"), [role="button"]:has-text("Autofill with Resume"), [data-automation-id*="autofillWithResume" i], [data-automation-id="applyOption-autofillWithResume"]',
      method: 'autofill_resume_btn',
    },
  ];

  // "Start Your Application" can appear before the Apply click (direct /apply
  // entry) or after it, so the choice is made on demand rather than once.
  const clickStartChoice = async (): Promise<WorkdayEntryResult['entryMethod'] | undefined> => {
    for (const opt of modalOptions) {
      const loc = page.locator(opt.selector).first();
      if (await loc.isVisible().catch(() => false)) {
        await safeOp(() => loc.click({ timeout: 4000 }));
        await page.waitForTimeout(2500);
        const wizardCookie = page
          .locator('button[data-automation-id="legalNoticeAcceptButton"], button:has-text("Accept Cookies")')
          .first();
        if (await wizardCookie.isVisible().catch(() => false)) {
          await safeOp(() => wizardCookie.click({ timeout: 2000 }));
          await page.waitForTimeout(1500);
        }
        if (await hasWizardOrAuth()) return opt.method;
      }
    }
    return undefined;
  };

  const chosen = await clickStartChoice();
  if (chosen) return { enteredWizard: true, jobClosed: false, entryMethod: chosen };

  // 6. Re-enter from the posting first. A direct /apply/applyManually load is a
  // dead shell on tenants that require the chooser click (observed on lnw.wd5:
  // no inputs, no auth content, for over 25s), so the fallback URL comes last.
  if (!(await hasWizardOrAuth())) {
    options?.onActivity?.('reenter_posting');
    const cleanBase = currentUrl.split('?')[0]!.replace(/\/apply(?:\/.*)?$/i, '').replace(/\/+$/, '');
    const dismissCookie = async () => {
      const accept = page.locator('button[data-automation-id="legalNoticeAcceptButton"], button:has-text("Accept Cookies")').first();
      if (await accept.isVisible().catch(() => false)) {
        await safeOp(() => accept.click({ timeout: 2000 }));
        await page.waitForTimeout(1000);
      }
    };
    if (/\/job\//i.test(cleanBase)) {
      await safeOp(() => page.goto(cleanBase, { waitUntil: 'domcontentloaded', timeout: 12_000 }));
      if (await checkRateLimitedOrMaintenance()) {
        options?.onActivity?.('rate_limited');
        return { enteredWizard: false, jobClosed: false, entryMethod: 'rate_limited', rateLimited: true };
      }
      if (await checkJobClosed()) {
        options?.onActivity?.('closed');
        return { enteredWizard: false, jobClosed: true, entryMethod: 'closed' };
      }
      await page.waitForTimeout(1_500);
      await dismissCookie();
      const retryApply = page.locator('[data-automation-id="adventureButton"], [data-automation-id="applyButton"], button:has-text("Apply")').first();
      await safeOp(() => retryApply.waitFor({ state: 'visible', timeout: 8_000 }));
      if (await retryApply.isVisible().catch(() => false)) {
        await safeOp(() => retryApply.click({ timeout: 4000 }));
        await safeOp(() =>
          page
            .locator('[data-automation-id="applyAdventurePage"], [data-automation-id="applyManually"], [data-automation-id="autofillWithResume"], [data-automation-id="useMyLastApplication"], [data-automation-id="signInContent"]')
            .first()
            .waitFor({ state: 'visible', timeout: 8_000 })
        );
        const retried = await clickStartChoice();
        if (retried) return { enteredWizard: true, jobClosed: false, entryMethod: retried };
        if (await hasWizardOrAuth()) return { enteredWizard: true, jobClosed: false, entryMethod: 'already_in_wizard' };
      }

      options?.onActivity?.('direct_manual_url');
      const directManualUrl = `${cleanBase}/apply/applyManually`;
      await safeOp(() => page.goto(directManualUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 }));
      await page.waitForTimeout(1_500);
      await dismissCookie();
      if (await checkRateLimitedOrMaintenance()) {
        options?.onActivity?.('rate_limited');
        return { enteredWizard: false, jobClosed: false, entryMethod: 'rate_limited', rateLimited: true };
      }
      if (await checkJobClosed()) {
        return { enteredWizard: false, jobClosed: true, entryMethod: 'closed' };
      }
      if (await hasWizardOrAuth()) {
        return { enteredWizard: true, jobClosed: false, entryMethod: 'direct_url_fallback' };
      }
      const afterFallback = await clickStartChoice();
      if (afterFallback) return { enteredWizard: true, jobClosed: false, entryMethod: afterFallback };
    }
  }

  if (await checkRateLimitedOrMaintenance()) {
    options?.onActivity?.('rate_limited');
    return { enteredWizard: false, jobClosed: false, entryMethod: 'rate_limited', rateLimited: true };
  }

  if (await checkJobClosed()) {
    return { enteredWizard: false, jobClosed: true, entryMethod: 'closed' };
  }

  options?.onActivity?.('utility_sign_in');
  // GEN-109: If Workday landed on /applyManually or /apply without opening the Sign In modal,
  // click [data-automation-id="utilityButtonSignIn"] so the auth fields mount immediately.
  const utilitySignInVisible = await page
    .locator('[data-automation-id="utilityButtonSignIn"]')
    .first()
    .isVisible()
    .catch(() => false);
  const authOrFormMounted = await page
    .locator(
      '[data-automation-id="formField-email"] input, [data-automation-id="email"], input[type="password"], [data-automation-id="bottom-navigation-next-button"]'
    )
    .first()
    .isVisible()
    .catch(() => false);

  if (utilitySignInVisible && !authOrFormMounted) {
    await safeOp(() =>
      page
        .locator('[data-automation-id="utilityButtonSignIn"]')
        .first()
        .click({ timeout: 5000 })
    );
    await safeOp(() =>
      page
        .locator(
          '[data-automation-id="formField-email"] input, [data-automation-id="email"], input[type="password"], [data-automation-id="createAccountLink"]'
        )
        .first()
        .waitFor({ state: 'visible', timeout: 7000 })
    );
  }

  options?.onActivity?.('settle_wait');
  // Tenants paint the sign-in form well after the apply route settles: observed
  // 19s on lnw.wd5. Concluding early reported the account screen as "no submit
  // control found", so give the step a bounded chance to arrive.
  const settleDeadline = Date.now() + 12_000;
  while (Date.now() < settleDeadline) {
    if (await checkRateLimitedOrMaintenance()) {
      options?.onActivity?.('rate_limited');
      return { enteredWizard: false, jobClosed: false, entryMethod: 'rate_limited', rateLimited: true };
    }
    if (await checkJobClosed()) {
      options?.onActivity?.('closed');
      return { enteredWizard: false, jobClosed: true, entryMethod: 'closed' };
    }
    if (await hasWizardOrAuth()) {
      return { enteredWizard: true, jobClosed: false, entryMethod: 'already_in_wizard' };
    }
    await page.waitForTimeout(1_000);
  }

  return { enteredWizard: await hasWizardOrAuth(), jobClosed: false, entryMethod: 'direct_url_fallback' };
}

/**
 * GEN-111: SmartRecruiters "I'm interested" / #st-apply entry gate handler with trusted CDP click and Referer.
 */
export async function ensureSmartRecruitersApplicationStarted(
  page: Page,
  originalEntryUrl?: string
): Promise<boolean> {
  const url = page.url();
  if (!/smartrecruiters\.com/i.test(url)) {
    return false;
  }

  const countShadowAndLightInputs = async (): Promise<number> => {
    return await page
      .evaluate(() => {
        const countInRoot = (root: Document | ShadowRoot | Element): number => {
          let total = root.querySelectorAll(
            'input:not([type="hidden"]), textarea, select, [role="combobox"], input[type="file"]'
          ).length;
          const all = root.querySelectorAll('*');
          for (const el of Array.from(all)) {
            const sr = (el as HTMLElement).shadowRoot;
            if (sr) total += countInRoot(sr);
          }
          return total;
        };
        return countInRoot(document);
      })
      .catch(() => 0);
  };

  const waitForOneClickInputs = async (timeoutMs = 10000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await countShadowAndLightInputs()) >= 2) {
        return true;
      }
      await safeOp(() => page.waitForTimeout(350));
    }
    return false;
  };

  // If already on /oneclick-ui/ and inputs are mounted (no DataDome block), we are ready
  if (/\/oneclick-ui\//i.test(page.url())) {
    const hasDataDome = await page
      .locator('iframe[src*="captcha-delivery.com"], iframe[src*="datadome"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (!hasDataDome && (await waitForOneClickInputs(4000))) {
      return true;
    }
    // If DataDome blocked a direct /oneclick-ui/ load and we have the public overview URL, go back to overview
    if (originalEntryUrl && !/\/oneclick-ui\//i.test(originalEntryUrl)) {
      await safeOp(() =>
        page.goto(originalEntryUrl, { waitUntil: 'domcontentloaded', timeout: 20000, referer: 'https://www.google.com/' })
      );
    }
  }

  // Dismiss cookie banner if present so it doesn't intercept the click on a#st-apply
  const cookieBtn = page.locator('#onetrust-accept-btn-handler, button:has-text("Accept All")').first();
  if (await cookieBtn.isVisible().catch(() => false)) {
    await safeOp(() => cookieBtn.click({ timeout: 2500 }));
  }

  // Ensure a#st-apply opens in the SAME tab to preserve Referer and cookies
  await safeOp(() =>
    page.evaluate(() => {
      const links = document.querySelectorAll(
        'a#st-apply, a[data-test="apply-button"], a[href*="/oneclick-ui/"]'
      );
      for (const a of Array.from(links)) {
        a.removeAttribute('target');
      }
    })
  );

  // Ticket GEN-160: SmartRecruiters a.js-oneclick + in-page location.assign(href) Referer Fallback
  const applySelectors = [
    'a#st-apply',
    'a.js-oneclick',
    '[data-test="apply-button"]',
    'a[href*="/oneclick-ui/"]',
    'a:has-text("I\'m interested")',
    'button:has-text("I\'m interested")',
    'oc-button:has-text("I\'m interested")',
  ];

  for (const sel of applySelectors) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      await safeOp(() => loc.scrollIntoViewIfNeeded());
      await safeOp(() => loc.click({ timeout: 6000 }));
      break;
    }
  }

  // Wait up to 3500ms for URL transition to /oneclick-ui/
  await safeOp(() => page.waitForTimeout(1000));
  if (!/\/oneclick-ui\//i.test(page.url())) {
    const triggeredInPageAssign = await page
      .evaluate(() => {
        const a = document.querySelector<HTMLAnchorElement>(
          'a#st-apply, a.js-oneclick, a[data-test="apply-button"], a[href*="/oneclick-ui/"]'
        );
        if (a && a.href && /\/oneclick-ui\//i.test(a.href)) {
          a.removeAttribute('target');
          a.click();
          setTimeout(() => {
            if (!window.location.href.includes('/oneclick-ui/')) {
              window.location.assign(a.href);
            }
          }, 600);
          return true;
        }
        return false;
      })
      .catch(() => false);

    if (triggeredInPageAssign) {
      await safeOp(() =>
        page.waitForURL((u) => /\/oneclick-ui\//i.test(u.toString()), { timeout: 8000 })
      );
    }
  }

  return await waitForOneClickInputs(15000);
}
