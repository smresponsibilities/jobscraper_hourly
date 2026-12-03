import { test, expect } from './helpers/autoapply-fixtures.js';
import {
  computeWorkdayStepHash,
  capturePageTransitionSignature,
  isApplicationFormFrame,
  isGenuineAuthGateFrame,
} from '../src/autoapply/workday/loop-guards.js';
import {
  ensureWorkdayFormHydrated,
  WORKDAY_CHROME_BLOCKLIST_SELECTOR,
  FieldAttemptRegistry,
} from '../src/autoapply/workday/hydration-and-scope.js';
import { StepCircuitBreaker } from '../src/autoapply/guardrails/circuit-breaker.js';
import { resolveWorkdayControl, fillWorkdaySpinbuttonDate } from '../src/autoapply/workday/controls.js';
import { reconcileWorkExperienceRows } from '../src/autoapply/workday/additive-guard.js';
import { detectWorkdayStep, discoverWorkdayFields, runWorkdayStepRouted } from '../src/autoapply/workday/step-router.js';
import { ensureWorkdayApplicationStarted } from '../src/autoapply/workday-entry.js';
import { fillWorkdaySelectQuestions } from '../src/autoapply/workday/steps/app-questions.js';
import type { StructuredFieldGap } from '../src/autoapply/workday/safe-op.js';
import {
  isVisibleApplicationControl,
  selectHarvestedOption,
  fillAsyncLocationCombobox,
  verifyChoiceReadBack,
  harvestControlOptions,
} from '../src/autoapply/widgets.js';

test.describe('EPIC-0 Harness Verification', () => {
  test('serves local fixtures over 127.0.0.1 and blocks external requests', async ({ page, loadWorkdayFixture }) => {
    await loadWorkdayFixture('visa-select-questions.html');
    await expect(page.getByRole('heading', { name: 'Application Questions' })).toBeVisible();

    const blocked = await page.evaluate(async () => {
      try {
        await fetch('https://example.com/should-be-blocked');
        return false;
      } catch {
        return true;
      }
    });
    expect(blocked).toBe(true);
  });

  test('delayed-hydration fixture mounts fields strictly after delayMs', async ({ page, loadWorkdayFixture }) => {
    await loadWorkdayFixture('delayed-hydration.html', 'delayMs=400');
    await expect(page.locator('[data-automation-id="loadingSpinner"]')).toBeVisible();
    await expect(page.locator('input[name="legalName--firstName"]')).toBeVisible();
  });

  // Example Red-Green ticket gate: Playwright's test.fail() verifies a bug STILL reproduces
  // before the fix PR lands. Remove test.fail() inside the TKT-303 fix commit so it enforces Green.
  test('TKT-303 scaffold: prepopulated workExperience-6 exists with 0 Add clicks initially', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('prepopulated-work-exp.html');
    await expect(page.locator('[data-automation-id^="workExperience-"]')).toHaveCount(1);
    const clicks = await page.evaluate(() => (window as unknown as { __addWorkClicks: number }).__addWorkClicks);
    expect(clicks).toBe(0);
  });

  test('TKT-103: no-header steps produce distinct structural hashes', async ({ page, loadWorkdayFixture }) => {
    await loadWorkdayFixture('out-of-container-eeo.html');
    const h1 = await computeWorkdayStepHash(page.mainFrame() as never);
    expect(h1).not.toContain('unreadable:');

    await loadWorkdayFixture('infinite-spinner-combobox.html');
    const h2 = await computeWorkdayStepHash(page.mainFrame() as never);
    expect(h2).not.toBe(h1);
  });

  test('TKT-104: value edits do not spoof page transition signature', async ({ page, loadWorkdayFixture }) => {
    await loadWorkdayFixture('out-of-container-eeo.html');
    const before = await capturePageTransitionSignature(page as never, page.mainFrame() as never);
    await page.locator('input[name="legalName--firstName"]').fill('Aarav');
    const after = await capturePageTransitionSignature(page as never, page.mainFrame() as never);
    expect(after).toBe(before);
  });

  test('TKT-106 & TKT-107: filters auth iframe and ignores hidden cookie-modal password input', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('multi-frame-auth-cookie.html');
    expect(await isGenuineAuthGateFrame(page.mainFrame() as never)).toBe(false);
    expect(await isApplicationFormFrame(page.mainFrame() as never)).toBe(true);

    const authFrame = page.frame({ name: 'workday-auth' });
    expect(authFrame).toBeTruthy();
    expect(await isGenuineAuthGateFrame(authFrame as never)).toBe(true);
    expect(await isApplicationFormFrame(authFrame as never)).toBe(false);
  });

  test('TKT-201: waits for delayed Workday hydration and sees mounted inputs', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('delayed-hydration.html', 'delayMs=300');
    const res = await ensureWorkdayFormHydrated(page.mainFrame() as never, 10_000);
    expect(res.hydrated).toBe(true);
    expect(res.visibleControls).toBeGreaterThanOrEqual(2);
  });

  test('TKT-202: FieldAttemptRegistry clears only failed refs for recovery', () => {
    const reg = new FieldAttemptRegistry();
    reg.record('email', 'filled');
    reg.record('countryCombo', 'failed');
    expect(reg.clearFailedForRecovery()).toBe(1);
    expect(reg.shouldSkip('email', false)).toBe(true);
    expect(reg.shouldSkip('countryCombo', false)).toBe(false);
  });

  test('TKT-203: targeted blocklist keeps bare EEO select and consent checkbox while dropping header search', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('out-of-container-eeo.html');
    const ids = await page.evaluate((blocklist) => {
      return Array.from(document.querySelectorAll('input, select, textarea'))
        .filter((el) => !el.closest(blocklist))
        .map((el) => el.id || el.getAttribute('name') || el.getAttribute('data-automation-id'));
    }, WORKDAY_CHROME_BLOCKLIST_SELECTOR);

    expect(ids).toContain('legalName--firstName');
    expect(ids).toContain('eeo-gender');
    expect(ids).toContain('consent-box');
    expect(ids).not.toContain('globalSearchInput');
  });

  test('TKT-204: infinite-spinner combobox quarantines and exits in under 2s while filling adjacent inputs', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('infinite-spinner-combobox.html');
    const breaker = new StepCircuitBreaker({ maxTouchesPerField: 3, maxStaleFillIterations: 5 });
    breaker.beginStep(0, 'combo-test');

    const started = Date.now();
    const filled = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const remaining = ['broken', 'email', 'city'].filter((id) => !filled.has(id));
      const actionable = remaining.filter((id) => !breaker.touchField(id));
      if (actionable.length === 0 || breaker.recordFillIteration(actionable)) break;

      for (const id of actionable) {
        if (id === 'email') {
          await page.locator('#email').fill('aarav@example.com');
          filled.add(id);
        } else if (id === 'city') {
          await page.locator('#city').fill('Bangalore');
          filled.add(id);
        } else {
          await page.locator('#broken').fill('India');
        }
      }
    }

    expect(Date.now() - started).toBeLessThan(2_000);
    await expect(page.locator('#email')).toHaveValue('aarav@example.com');
    await expect(page.locator('#city')).toHaveValue('Bangalore');
    expect(breaker.snapshot().quarantinedFields).toContain('broken');
  });

  test('TKT-301: unwraps formField-legalName--firstName container to inner input', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('delayed-hydration.html', 'delayMs=100');
    await page.locator('input[name="legalName--firstName"]').waitFor({ state: 'visible' });

    const resolved = await resolveWorkdayControl(page.mainFrame() as never, 'legalName--firstName');
    expect(resolved?.kind).toBe('text');
    await resolved!.locator.fill('Aarav');
    await expect(page.locator('input[name="legalName--firstName"]')).toHaveValue('Aarav');
  });

  test('TKT-302: clipped spinbutton sets month/year and dispatches change events', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('clipped-spinbutton.html');
    const res = await fillWorkdaySpinbuttonDate(
      page.locator('[data-automation-id="formField-startDate"]') as never,
      '6',
      '2024'
    );
    expect(res.ok).toBe(true);
    await expect(page.locator('[data-automation-id="dateSectionMonth-input"]')).toHaveValue('06');
    await expect(page.locator('[data-automation-id="dateSectionYear-input"]')).toHaveValue('2024');

    const events = await page.evaluate(
      () => (window as unknown as { __dateChangeEvents: Array<{ label: string; value: string }> }).__dateChangeEvents
    );
    expect(events.length).toBeGreaterThanOrEqual(2);
  });

  test('TKT-303: prepopulated workExperience-6 triggers 0 Add clicks', async ({ page, loadWorkdayFixture }) => {
    await loadWorkdayFixture('prepopulated-work-exp.html');
    const res = await reconcileWorkExperienceRows(page.mainFrame() as never, [
      { company: 'Morgan Stanley', title: 'Technology Apprentice' },
    ]);
    expect(res.existingCount).toBe(1);
    expect(res.addedCount).toBe(0);
    await expect(page.locator('[data-automation-id^="workExperience-"]')).toHaveCount(1);

    const clicks = await page.evaluate(() => (window as unknown as { __addWorkClicks: number }).__addWorkClicks);
    expect(clicks).toBe(0);
  });

  test('TKT-304 & TKT-305: Visa Step 3 detects application_questions and fills native <select>', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('visa-select-questions.html');
    expect(await detectWorkdayStep(page.mainFrame() as never)).toBe('application_questions');

    const res = await fillWorkdaySelectQuestions(page.mainFrame() as never, ({ label }) => {
      if (/authorized/i.test(label)) return { category: 'work_authorization', answer: 'Yes' };
      if (/previously been employed/i.test(label)) return { category: 'former_employee', answer: 'No' };
      return { category: 'unknown', answer: undefined };
    });

    expect(res.attempted).toBe(2);
    expect(res.filled).toBe(2);
    await expect(page.locator('#q1')).toHaveValue('yes');
    await expect(page.locator('#q2')).toHaveValue('no');
  });

  test('TKT-306: DOM discovery fills out-of-container controls and reports unresolved gaps in memory', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('out-of-container-eeo.html');
    const fields = await discoverWorkdayFields(page.mainFrame() as never);
    const keys = fields.map((f) => f.fieldKey);
    expect(keys).toContain('legalName--firstName');
    expect(keys).toContain('gender');
    expect(keys).toContain('consent-box');
    expect(keys).not.toContain('globalSearchInput');

    const gaps: StructuredFieldGap[] = [];
    const routed = await runWorkdayStepRouted(page.mainFrame() as never, {
      resolveAnswer: ({ fieldKey }) => {
        if (fieldKey === 'legalName--firstName') return { category: 'first_name', answer: 'Aarav' };
        if (fieldKey === 'consent-box') return { category: 'certification', answer: true };
        return { category: 'unknown', answer: undefined };
      },
      onGap: (g) => gaps.push(g),
    });

    expect(routed.filled).toBe(2);
    expect(gaps.some((g) => g.fieldKey === 'gender' && g.reason === 'no_answer')).toBe(true);
  });

  test('TKT-601: ensureWorkdayApplicationStarted transitions cleanly when Apply Manually unmounts mid-click', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('apply-manually-transition.html', 'ats=myworkdayjobs.com');
    const result = await ensureWorkdayApplicationStarted(page as never);
    expect(result.enteredWizard).toBe(true);
    expect(result.entryMethod).toBe('apply_manually_btn');
    await expect(page.locator('#fn')).toBeVisible();
  });

  test('TKT-706 (Lever): excludes g-recaptcha / h-captcha / turnstile response textareas from discovered fields', async ({
    page,
    loadFixture,
  }) => {
    await loadFixture('lever/entrata-captcha-filter.html');
    expect(await page.locator('#email-input').evaluate(isVisibleApplicationControl)).toBe(true);
    expect(await page.locator('#comments-box').evaluate(isVisibleApplicationControl)).toBe(true);
    expect(await page.locator('#g-recaptcha-response-03wy').evaluate(isVisibleApplicationControl)).toBe(false);
    expect(await page.locator('#h-captcha-response-03wy').evaluate(isVisibleApplicationControl)).toBe(false);
    expect(await page.locator('#cf-turnstile-response-01').evaluate(isVisibleApplicationControl)).toBe(false);
  });

  test('TKT-706 (Greenhouse): selectHarvestedOption translates numeric month "08" to "August" on month combobox', async ({
    page,
    loadFixture,
  }) => {
    await loadFixture('greenhouse/month-combobox.html');
    const ctrl = page.locator('#end-month--0');
    const ok = await selectHarvestedOption(page.mainFrame() as never, ctrl as never, '08', 'End date month');
    expect(ok).toBe(true);
    await expect(page.locator('#month-val')).toHaveText('August');
  });

  test('TKT-706 (Greenhouse): fillAsyncLocationCombobox selects city option and passes readback check', async ({
    page,
    loadFixture,
  }) => {
    await loadFixture('greenhouse/location-readback.html');
    const ctrl = page.locator('#candidate-location');
    const ok = await fillAsyncLocationCombobox(page.mainFrame() as never, ctrl as never, 'Bengaluru');
    expect(ok).toBe(true);
    expect(await verifyChoiceReadBack(ctrl as never, ctrl as never, 'Bengaluru')).toBe(true);
    await expect(page.locator('#loc-pill')).toContainText('Bengaluru');
  });

  test('TKT-803 (Greenhouse): harvestControlOptions extracts all checkbox group options without clicking', async ({
    page,
    loadFixture,
  }) => {
    await loadFixture('greenhouse/survey-checkbox-group.html');
    const firstCheckbox = page.locator('#research-survey-group input[type="checkbox"]').first();
    const harvested = await harvestControlOptions(
      page.mainFrame() as never,
      firstCheckbox as never,
      firstCheckbox as never,
      'MULTI_SELECT'
    );
    expect(harvested.options).toEqual([
      'Compensation and benefits',
      'Career growth',
      'Engineering culture',
      'Work-life balance',
      'Remote flexibility',
    ]);
  });

  test('TKT-803 (Workday): discoverWorkdayFields climbs enclosing section heading for bare From/To/Overall labels', async ({
    page,
    loadWorkdayFixture,
  }) => {
    await loadWorkdayFixture('bare-section-labels.html');
    const fields = await discoverWorkdayFields(page.mainFrame() as never);
    const labelsByKey = new Map(fields.map((f) => [f.id, f.label]));
    expect(labelsByKey.get('wd-from')).toBe('Work Experience — From*');
    expect(labelsByKey.get('wd-to')).toBe('Work Experience — To*');
    expect(labelsByKey.get('wd-overall')).toBe('Languages — Overall*');
  });
});
