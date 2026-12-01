import type { Frame } from 'patchright';
import { safeOp } from './safe-op.js';

/** TKT-203: Targeted Workday chrome/overlay blocklist replacing blanket formField- exclusion. */
export const WORKDAY_CHROME_BLOCKLIST_SELECTOR = [
  '[data-automation-id="responsiveMonikerPrompt"]',
  '[data-automation-id="activeListContainer"]',
  '[data-automation-id="searchBox"]',
  '[data-automation-id="wd-popup"]',
  '[data-automation-id="globalSearchInput"]',
  'header[data-automation-id="banner"]',
  'nav[data-automation-id="navigationHeader"]',
].join(',');

export interface HydrationResult {
  hydrated: boolean;
  elapsedMs: number;
  visibleControls: number;
}

/** TKT-201: Wait for Workday SPA shell to detach spinners and mount interactive controls. */
export async function ensureWorkdayFormHydrated(
  frame: Frame,
  timeoutMs = 15_000
): Promise<HydrationResult> {
  const started = Date.now();

  await safeOp(() =>
    frame
      .locator('[data-automation-id="loadingSpinner"], [aria-busy="true"]')
      .first()
      .waitFor({ state: 'detached', timeout: Math.min(timeoutMs, 10_000) })
  );

  const remaining = Math.max(1_000, timeoutMs - (Date.now() - started));
  const ready = await safeOp(() =>
    frame
      .locator(
        '[data-automation-id^="formField-"], input:not([type="hidden"]), select, textarea, [data-automation-id="bottom-navigation-next-button"]'
      )
      .first()
      .waitFor({ state: 'visible', timeout: remaining })
  );

  const countRes = await safeOp(() =>
    frame.evaluate((chromeSelector) => {
      return Array.from(
        document.querySelectorAll('input:not([type="hidden"]), select, textarea, [role="spinbutton"], [role="radiogroup"]')
      ).filter((el) => {
        if (el.closest(chromeSelector)) return false;
        if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false;
        return (el as HTMLElement).offsetParent !== null;
      }).length;
    }, WORKDAY_CHROME_BLOCKLIST_SELECTOR)
  );

  return {
    hydrated: Boolean(ready.ok && (countRes.value ?? 0) > 0),
    elapsedMs: Date.now() - started,
    visibleControls: countRes.value ?? 0,
  };
}

export type FieldAttemptOutcome = 'filled' | 'failed' | 'skipped';

/** TKT-202: Outcome-aware attempt tracker so recovery retries failed dropdowns cleanly. */
export class FieldAttemptRegistry {
  private readonly states = new Map<string, FieldAttemptOutcome>();

  resetAll(): void {
    this.states.clear();
  }

  clearFailedForRecovery(): number {
    let cleared = 0;
    for (const [key, outcome] of this.states.entries()) {
      if (outcome === 'failed') {
        this.states.delete(key);
        cleared++;
      }
    }
    return cleared;
  }

  record(refKey: string, outcome: FieldAttemptOutcome): void {
    this.states.set(refKey, outcome);
  }

  shouldSkip(refKey: string, isBlankRequiredBasic: boolean): boolean {
    const state = this.states.get(refKey);
    if (!state) return false;
    if (state === 'failed') return !isBlankRequiredBasic;
    return true;
  }

  getState(refKey: string): FieldAttemptOutcome | undefined {
    return this.states.get(refKey);
  }
}
