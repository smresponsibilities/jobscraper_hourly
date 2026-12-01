import type { Frame, Page } from 'patchright';
import { safeOp } from './safe-op.js';

export interface WorkdayLoopState {
  lastStepHash: string;
  consecutiveCount: number;
}

export interface FastPassResult {
  attempted: number;
  filled: number;
  errors: number;
}

export interface LoopRecoveryResult {
  stepHash: string;
  loopDetected: boolean;
  healed: boolean;
  fastPass?: FastPassResult;
}

/** TKT-102: Reset loop state unconditionally once a step advances. */
export function resetWorkdayLoopState(state: WorkdayLoopState): void {
  state.consecutiveCount = 0;
  state.lastStepHash = '';
}

/** TKT-103: Structural step hash — replaces constant fallback on no-header tenants. */
export async function computeWorkdayStepHash(frame: Frame): Promise<string> {
  if (typeof (frame as { evaluate?: unknown }).evaluate !== 'function') {
    const locRes = await safeOp(() =>
      frame
        .locator('[data-automation-id="pageHeader"], [data-automation-id="progressBarActiveStep"], [data-automation-id="pageHeaderTitle"]')
        .allInnerTexts()
    );
    const text = locRes.ok && Array.isArray(locRes.value)
      ? locRes.value.map((t) => t.trim()).filter(Boolean).join(' | ')
      : '';
    if (text) return text;
    const mockUrl = typeof (frame as { url?: unknown }).url === 'function' ? frame.url() : 'mock';
    return `unreadable:${mockUrl}:${Date.now()}`;
  }

  const res = await safeOp(() =>
    frame.evaluate(() => {
      const header =
        document.querySelector('[data-automation-id="pageHeader"]')?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const activeStep =
        document.querySelector('[data-automation-id="progressBarActiveStep"]')?.textContent?.replace(/\s+/g, ' ').trim() || '';

      if (header || activeStep) {
        return `hdr:${header}|prog:${activeStep}`;
      }

      const fieldIds = Array.from(document.querySelectorAll('[data-automation-id^="formField-"]'))
        .map((el) => el.getAttribute('data-automation-id') || '')
        .filter(Boolean)
        .sort()
        .slice(0, 20)
        .join(',');

      const inputNames = Array.from(document.querySelectorAll('input[name], select[name], textarea[name]'))
        .map((el) => el.getAttribute('name') || '')
        .filter(Boolean)
        .sort()
        .slice(0, 15)
        .join(',');

      const cta =
        document.querySelector('[data-automation-id="bottom-navigation-next-button"]')?.textContent?.trim() || '';

      return `struct:${location.pathname}${location.search}|ff:${fieldIds}|in:${inputNames}|cta:${cta}`;
    })
  );

  const frameUrl = typeof (frame as { url?: unknown }).url === 'function' ? frame.url() : '';
  return res.ok && res.value ? res.value : `unreadable:${frameUrl}:${Date.now()}`;
}

/** TKT-101: Value-level signature verifying FastPass actually mutated form state. */
export async function captureFormValueSignature(frame: Frame): Promise<string> {
  const res = await safeOp(() =>
    frame.evaluate(() => {
      const els = Array.from(
        document.querySelectorAll('input, select, textarea, [role="spinbutton"], [role="combobox"]')
      );
      return els
        .map((el, idx) => {
          const key = el.getAttribute('name') || el.id || `i${idx}`;
          if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
            return `${key}=${el.checked ? '1' : '0'}`;
          }
          if (el instanceof HTMLInputElement && el.type === 'password') {
            return `${key}=${el.value.length > 0 ? '<set>' : ''}`;
          }
          const val = (el as HTMLInputElement).value ?? el.getAttribute('aria-valuenow') ?? el.textContent?.trim() ?? '';
          return `${key}=${val}`;
        })
        .join('|');
    })
  );
  return res.ok && res.value !== undefined ? res.value : '';
}

/** TKT-104: Structural transition signature unaffected by input edits or error banners. */
export async function capturePageTransitionSignature(page: Page, frame: Frame): Promise<string> {
  const stepHash = await computeWorkdayStepHash(frame);
  const res = await safeOp(() =>
    frame.evaluate(() => {
      const headings = Array.from(document.querySelectorAll('h1, h2, [data-automation-id="pageHeader"]'))
        .map((h) => h.textContent?.replace(/\s+/g, ' ').trim() || '')
        .filter(Boolean)
        .slice(0, 5)
        .join('|');
      const controlCount = document.querySelectorAll('input, select, textarea, [role="radiogroup"]').length;
      return `${location.pathname}${location.search}::${headings}::n=${controlCount}`;
    })
  );
  return `${page.url()}::${stepHash}::${res.value ?? ''}`;
}

/** TKT-101 + TKT-102 + TKT-103: Loop detector with verified-mutation healing. */
export async function evaluateWorkdayLoopAndRecover(
  frame: Frame,
  state: WorkdayLoopState,
  runRecoveryPass: (target: Frame) => Promise<FastPassResult>,
  threshold = 2
): Promise<LoopRecoveryResult> {
  const stepHash = await computeWorkdayStepHash(frame);

  if (stepHash === state.lastStepHash) {
    state.consecutiveCount += 1;
  } else {
    state.lastStepHash = stepHash;
    state.consecutiveCount = 1;
  }

  if (state.consecutiveCount < threshold) {
    return { stepHash, loopDetected: false, healed: false };
  }

  const beforeValSig = await captureFormValueSignature(frame);
  const passRes = await safeOp(() => runRecoveryPass(frame));
  const afterValSig = await captureFormValueSignature(frame);

  const fastPass: FastPassResult =
    passRes.ok && passRes.value ? passRes.value : { attempted: 0, filled: 0, errors: 1 };

  const healed = fastPass.filled > 0 && afterValSig !== beforeValSig;
  return { stepHash, loopDetected: true, healed, fastPass };
}

const EXCLUDED_FRAME_URL_RE =
  /(recaptcha|hcaptcha|turnstile|arkoselabs|googletagmanager|doubleclick|segment\.io|hotjar|\/login\b|\/signin\b|\/auth\b)/i;

const CONFIRMATION_TEXT_RE =
  /(application\s+(has\s+been\s+)?submitted|thank\s+you\s+for\s+applying|we\s+have\s+received\s+your\s+application)/i;

/** TKT-106: Excludes auth, captcha, analytics, detached, and confirmation frames. */
export async function isApplicationFormFrame(frame: Frame): Promise<boolean> {
  if (frame.isDetached()) return false;
  if (EXCLUDED_FRAME_URL_RE.test(frame.url())) return false;

  const inspect = await safeOp(() =>
    frame.evaluate((confirmPattern) => {
      const bodyText = (document.body?.innerText || '').slice(0, 1500);
      if (new RegExp(confirmPattern, 'i').test(bodyText)) return false;

      const appFields = document.querySelectorAll('[data-automation-id^="formField-"]').length;
      const pwd = document.querySelector<HTMLInputElement>('input[type="password"]');
      const pwdVisible = Boolean(pwd && pwd.offsetParent !== null);
      const hasAuthIdentifier = Boolean(
        pwd?.closest('form')?.querySelector(
          'input[type="email"], input[autocomplete="email"], input[autocomplete="username"], input[name*="user" i], input[name*="email" i]'
        )
      );
      if (pwdVisible && hasAuthIdentifier && appFields <= 3) return false;

      return (
        document.querySelectorAll(
          'input:not([type="hidden"]), select, textarea, [role="radiogroup"], [role="combobox"], [role="spinbutton"]'
        ).length > 0
      );
    }, CONFIRMATION_TEXT_RE.source)
  );

  return Boolean(inspect.ok && inspect.value);
}

/** TKT-107: Returns true only for a visible same-frame login gate, never hidden modals. */
export async function isGenuineAuthGateFrame(frame: Frame): Promise<boolean> {
  const res = await safeOp(() =>
    frame.evaluate(() => {
      const visiblePwd = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]')).find(
        (el) => {
          if (!el.offsetParent) return false;
          const style = window.getComputedStyle(el);
          return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
        }
      );
      if (!visiblePwd) return false;

      const form = visiblePwd.closest('form');
      const hasIdentity = Boolean(
        form?.querySelector(
          'input[type="email"], input[autocomplete="email"], input[autocomplete="username"], input[name*="email" i], input[name*="user" i]'
        )
      );
      const appFieldCount = document.querySelectorAll('[data-automation-id^="formField-"]').length;
      return hasIdentity && appFieldCount <= 3;
    })
  );

  return Boolean(res.ok && res.value);
}
