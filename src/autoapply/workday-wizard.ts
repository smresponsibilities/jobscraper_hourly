// src/autoapply/workday-wizard.ts
import type { Frame, Locator, Page } from 'patchright';
import type { StepCircuitBreaker } from './guardrails/circuit-breaker.js';
import {
  evaluateWorkdayLoopAndRecover,
  type FastPassResult,
  type LoopRecoveryResult,
} from './workday/loop-guards.js';
import { safeOp, type StructuredFieldGap } from './workday/safe-op.js';
import { fillWorkdaySpinbuttonDate } from './workday/controls.js';
import { runWorkdayStepRouted } from './workday/step-router.js';
import type { FieldAnswerResolver } from './workday/steps/app-questions.js';

export interface WorkdayFastPassContext {
  resumePdfPath?: string;
  resolveAnswer?: FieldAnswerResolver;
  experience?: Array<{ company: string; title: string; current?: boolean }>;
  breaker?: StepCircuitBreaker;
  onGap?: (gap: StructuredFieldGap) => void;
}

export async function fillWorkdaySpinbuttonDates(frame: Frame): Promise<number> {
  let filled = 0;
  // Workday split dates use [data-automation-id="dateSectionMonth-input"] and [data-automation-id="dateSectionYear-input"]
  const dateFields = frame.locator('[data-automation-id^="formField-"]').filter({
    has: frame.locator('[data-automation-id="dateSectionMonth-input"], [data-automation-id="dateSectionYear-input"]'),
  });

  const count = await dateFields.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const field = dateFields.nth(i);
    const text = (await field.innerText().catch(() => '')).toLowerCase();
    const headingText = (await frame.locator('h1, h2, [data-automation-id="pageHeaderTitle"]').allTextContents().catch(() => [])).join(' ').toLowerCase();
    const fullContext = `${text} ${headingText}`;

    const inEducation = await field.evaluate((el) => Boolean(el.id?.startsWith('education-') || el.querySelector('[id^="education-"]') || el.closest('[data-automation-id="educationSection"], [data-automation-id*="education" i], [class*="education" i]'))).catch(() => false);
    const inWorkExp = await field.evaluate((el) => Boolean(el.id?.startsWith('workExperience-') || el.querySelector('[id^="workExperience-"]') || el.closest('[data-automation-id="workExperienceSection"], [data-automation-id*="workExperience" i], [class*="experience" i], [class*="employment" i]'))).catch(() => false);

    const isEducation = !inWorkExp && (inEducation || (/education|school|university|degree/i.test(text) && !/self[-_\s]*identify|disability|signature/i.test(text)) || (/education|school|university|degree/i.test(headingText) && !/work\s*experience|employment|job/i.test(headingText)));
    const isStart = /from|start/i.test(text);
    const isSignatureOrToday = !isEducation && !inWorkExp && (/self[-_\s]*identify|disability|signature|today|date\s+signed/i.test(fullContext) || (/date/i.test(text) && !/from|to|start|end/i.test(text)));

    const now = new Date();
    let month = '08';
    let day = '05';
    let year = '2025';

    if (isSignatureOrToday) {
      month = String(now.getMonth() + 1).padStart(2, '0');
      day = String(now.getDate()).padStart(2, '0');
      year = String(now.getFullYear());
    } else if (isEducation) {
      // Graduation: 08/2026 for Chitkara University; Start: 08/2022
      month = '08';
      year = isStart ? '2022' : '2026';
    } else if (inWorkExp || /work\s*experience|employment|job/i.test(fullContext)) {
      // Work experience (Morgan Stanley: Aug 2025 - Aug 2026) -> Start: 08/2025
      month = '08';
      year = isStart ? '2025' : '2026';
    } else {
      month = '08';
      year = isStart ? '2025' : '2026';
    }

    const mInput = field.locator('[data-automation-id="dateSectionMonth-input"]').first();
    const yInput = field.locator('[data-automation-id="dateSectionYear-input"]').first();
    const hasRealDomLocator = typeof (mInput as { evaluate?: unknown }).evaluate === 'function';

    if (hasRealDomLocator) {
      const mVal = ((await safeOp(() => mInput.inputValue())).value ?? '').trim();
      const yVal = ((await safeOp(() => yInput.inputValue())).value ?? '').trim();
      const sameMonth = /^\d+$/.test(mVal) && /^\d+$/.test(month) && Number(mVal) === Number(month);
      const needsFill = !mVal || mVal === 'MM' || !yVal || yVal === 'YYYY' || (inWorkExp && (!sameMonth || yVal !== year));
      if (needsFill) {
        const spinRes = await fillWorkdaySpinbuttonDate(field, month, year);
        if (spinRes.ok) filled += 2;
      }
    } else {
      if (await mInput.isVisible().catch(() => false)) {
        const val = (await mInput.inputValue().catch(() => '')).trim();
        const sameMonth = /^\d+$/.test(val) && /^\d+$/.test(month) && Number(val) === Number(month);
        if (!val || val === 'MM' || (inWorkExp && !sameMonth)) {
          await safeOp(() => mInput.click({ force: true, timeout: 1500 }));
          await safeOp(() => mInput.pressSequentially(month, { delay: 30 }));
          filled++;
        }
      }
      if (await yInput.isVisible().catch(() => false)) {
        const val = (await yInput.inputValue().catch(() => '')).trim();
        if (!val || val === 'YYYY' || (inWorkExp && !isSignatureOrToday && val !== year && val.length <= 4)) {
          await safeOp(() => yInput.click({ timeout: 1500 }));
          await safeOp(() => yInput.pressSequentially(year, { delay: 30 }));
          filled++;
        }
      }
    }

    const dInput = field.locator('[data-automation-id="dateSectionDay-input"]').first();
    if (await dInput.isVisible().catch(() => false)) {
      const val = await dInput.inputValue().catch(() => '');
      if (!val || val === 'DD') {
        await safeOp(() => dInput.click({ timeout: 1500 }));
        await safeOp(() => dInput.pressSequentially(day, { delay: 30 }));
        filled++;
      }
    }

    // Handle unified spinbutton date inputs (MM/YYYY or MM/DD/YYYY)
    const unifiedInput = field.locator('input[role="spinbutton"], input[data-automation-id*="date" i]').first();
    if (await unifiedInput.isVisible().catch(() => false)) {
      const cur = (await unifiedInput.inputValue().catch(() => '')).trim();
      if (!cur || /^(?:mm|yyyy)/i.test(cur)) {
        const dateVal = isSignatureOrToday ? `${month}/${day}/${year}` : `${month}/${year}`;
        await safeOp(() => unifiedInput.click({ timeout: 1500 }));
        await safeOp(() => unifiedInput.fill(dateVal));
        filled++;
      }
    }
  }

  return filled;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function fillWorkdaySelectInputFast(
  frame: Frame | Page,
  containerSelector: string | Locator,
  searchTerm: string,
  fallbackTerm?: string | string[]
): Promise<boolean> {
  try {
    const page: Page = 'page' in frame && typeof frame.page === 'function' ? frame.page() : (frame as Page);
    const container: Locator =
      typeof containerSelector === 'string'
        ? frame.locator(containerSelector).first()
        : containerSelector.first();

    if (!(await container.isVisible().catch(() => false))) return false;

    // Skip if already has a selected pill!
    if ((await container.locator('[data-automation-id="selectedItem"]').count().catch(() => 0)) > 0) {
      return true;
    }

    const control = container.locator('button[aria-haspopup="listbox"], input[role="combobox"], [data-automation-id="searchBox"], input[data-uxi-widget-type="selectinput"], button[role="combobox"], input').first();
    if (typeof (control as { count?: unknown }).count === 'function') {
      if ((await control.count().catch(() => 0)) === 0) return false;
    } else if (!(await control.isVisible().catch(() => false))) {
      return false;
    }

    const trySelect = async (targetText: string): Promise<boolean> => {
      if (typeof (control as { scrollIntoViewIfNeeded?: unknown }).scrollIntoViewIfNeeded === 'function') {
        await safeOp(() => control.scrollIntoViewIfNeeded());
      }
      await safeOp(() => control.click({ force: true }));
      const isInputCtrl =
        typeof (control as { evaluate?: unknown }).evaluate === 'function'
          ? await control.evaluate((el: Element) => el.tagName.toLowerCase() === 'input').catch(() => false)
          : false;
      if (isInputCtrl) {
        await safeOp(() => control.fill(''));
        await safeOp(() => control.fill(targetText));
        await safeOp(() => control.press('Enter'));
        await page.waitForTimeout(450);
      } else {
        await page.waitForTimeout(200);
      }

      const popup = page.locator('[data-automation-id="popupWrapper"], [role="listbox"], [data-automation-id="activeListContainer"]').first();
      if (typeof popup.waitFor === 'function') {
        await popup.waitFor({ state: 'visible', timeout: 3500 }).catch(() => null);
      }

      const isPlaceholderTxt = (t: string) => /^(?:loading\.{0,3}|searching\.{0,3}|no\s+items?\.?|no\s+options?|no\s+results?|select\s+one|select\.{0,3}|--)$/i.test(t.trim());

      // Direct item match
      const directOption = page
        .locator('[data-automation-id="promptOption"], [role="option"]')
        .filter({ hasText: targetText })
        .first();
      const directTxt =
        typeof (directOption as { innerText?: unknown }).innerText === 'function'
          ? (await directOption.innerText().catch(() => '')).trim()
          : targetText;

      if ((await directOption.count().catch(() => 0)) > 0 && directTxt && !isPlaceholderTxt(directTxt)) {
        if (typeof (directOption as { scrollIntoViewIfNeeded?: unknown }).scrollIntoViewIfNeeded === 'function') {
          await safeOp(() => directOption.scrollIntoViewIfNeeded());
        }
        await safeOp(() => directOption.click({ force: true }));
      } else {
        // Typeahead Fallback: type first 4-5 chars to filter virtualized items
        const searchInput = page.locator('[data-automation-id="popupWrapper"] input[type="text"], [data-automation-id="popupWrapper"] input[role="searchbox"]').first();
        if ((await searchInput.count().catch(() => 0)) > 0 && (await searchInput.isVisible().catch(() => false))) {
          await safeOp(() => searchInput.fill(targetText.slice(0, 4)));
        } else if (!isInputCtrl) {
          await safeOp(() => page.keyboard.type(targetText.slice(0, 4), { delay: 40 }));
          await safeOp(() => page.keyboard.press('Enter'));
        }
        await page.waitForTimeout(300);

        const filteredOption = page
          .locator('[data-automation-id="promptOption"], [role="option"]')
          .filter({ hasText: new RegExp(escapeRegex(targetText.slice(0, 4)), 'i') })
          .first();
        const filteredTxt =
          typeof (filteredOption as { innerText?: unknown }).innerText === 'function'
            ? (await filteredOption.innerText().catch(() => '')).trim()
            : targetText;

        if ((await filteredOption.count().catch(() => 0)) > 0 && (await filteredOption.isVisible().catch(() => false)) && filteredTxt && !isPlaceholderTxt(filteredTxt)) {
          await safeOp(() => filteredOption.click({ force: true }));
        }
      }

      await page.waitForTimeout(200);
      if ((await container.locator('[data-automation-id="selectedItem"]').count().catch(() => 0)) === 0) {
        const childOpts = page
          .locator('[data-automation-id="promptOption"], [role="option"]')
          .filter({ visible: true });
        const childCount = await childOpts.count().catch(() => 0);
        for (let ci = 0; ci < childCount; ci++) {
          const childOpt = childOpts.nth(ci);
          const cTxt =
            typeof (childOpt as { innerText?: unknown }).innerText === 'function'
              ? ((await childOpt.innerText().catch(() => '')) || '').trim()
              : '';
          if (cTxt && !isPlaceholderTxt(cTxt)) {
            await safeOp(() => childOpt.click({ force: true }));
            await page.waitForTimeout(200);
            break;
          }
        }
      }
      await safeOp(() => page.keyboard.press('Escape'));
      return (await container.locator('[data-automation-id="selectedItem"]').count().catch(() => 0)) > 0;
    };

    if (await trySelect(searchTerm)) return true;
    const fallbacks = Array.isArray(fallbackTerm) ? fallbackTerm : (fallbackTerm ? [fallbackTerm] : []);
    for (const fb of fallbacks) {
      if (await trySelect(fb)) return true;
    }
    return false;
  } catch (err) {
    console.warn('[WORKDAY_SELECT_FAST] Dropdown selection warning:', err);
    return false;
  }
}

export interface WorkdayStepLoopState {
  lastStepHash: string;
  consecutiveCount: number;
}

export async function checkWorkdayStepLoopAndRecover(
  pageOrFrame: Page | Frame,
  frameOrState: Frame | WorkdayStepLoopState,
  maybeState?: WorkdayStepLoopState,
  ctx?: WorkdayFastPassContext
): Promise<LoopRecoveryResult & { errorMessages: string[] }> {
  const frame: Frame =
    maybeState !== undefined
      ? (frameOrState as Frame)
      : 'mainFrame' in pageOrFrame
        ? pageOrFrame.mainFrame()
        : pageOrFrame;
  const loopState: WorkdayStepLoopState =
    maybeState !== undefined ? maybeState : (frameOrState as WorkdayStepLoopState);

  const recovery = await evaluateWorkdayLoopAndRecover(frame, loopState, (target) =>
    runWorkdayStepFastPass(target, ctx)
  );

  const errorMessages: string[] = [];
  if (recovery.loopDetected) {
    const targetScope = pageOrFrame;
    const errorLocators = targetScope.locator(
      '[data-automation-id="errorMessage"], [data-automation-id="errorWidget"], [data-automation-id*="error" i], [aria-invalid="true"]'
    );
    const countRes = await safeOp(() => errorLocators.count());
    const count = countRes.ok && typeof countRes.value === 'number' ? countRes.value : 0;
    for (let i = 0; i < count; i++) {
      const txtRes = await safeOp(() => errorLocators.nth(i).innerText());
      const txt = txtRes.ok && txtRes.value ? txtRes.value.trim() : '';
      if (txt) errorMessages.push(txt);
    }
  }

  return { ...recovery, errorMessages };
}

export async function runWorkdayStepFastPass(
  frame: Frame,
  resumeOrCtx?: string | WorkdayFastPassContext
): Promise<FastPassResult> {
  const ctx: WorkdayFastPassContext | undefined =
    typeof resumeOrCtx === 'string' ? { resumePdfPath: resumeOrCtx } : resumeOrCtx;

  const currentUrl = typeof (frame as { url?: unknown }).url === 'function' ? frame.url() : '';
  if (!currentUrl.toLowerCase().includes('myworkdayjobs.com')) {
    return { attempted: 0, filled: 0, errors: 0 };
  }

  return runWorkdayStepRouted(frame, {
    resolveAnswer: ctx?.resolveAnswer ?? (() => ({ category: 'unknown', answer: undefined })),
    experience: ctx?.experience,
    breaker: ctx?.breaker,
    onGap: ctx?.onGap,
  });
}
