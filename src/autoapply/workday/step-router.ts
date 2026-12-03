import type { Frame } from 'patchright';
import type { StepCircuitBreaker } from '../guardrails/circuit-breaker.js';
import { answerToString, safeOp, type StructuredFieldGap } from './safe-op.js';
import { resolveWorkdayControl, setWorkdaySpinbuttonValue } from './controls.js';
import {
  reconcileWorkExperienceRows,
  WORK_EXPERIENCE_PRESENCE_SELECTOR,
  type WorkExperienceTarget,
} from './additive-guard.js';
import { WORKDAY_CHROME_BLOCKLIST_SELECTOR } from './hydration-and-scope.js';
import { fillWorkdaySelectQuestions, type FieldAnswerResolver } from './steps/app-questions.js';
import type { FastPassResult } from './loop-guards.js';

export type WorkdayStepKind =
  | 'my_information'
  | 'my_experience'
  | 'application_questions'
  | 'voluntary_disclosures'
  | 'self_identify'
  | 'review'
  | 'unknown';

export interface DiscoveredWorkdayField {
  fieldKey: string;
  parentAutomationId: string | null;
  tag: string;
  type: string;
  name: string;
  id: string;
  role: string;
  label: string;
  required: boolean;
  currentValue: string;
}

/** TKT-305: Classifies active Workday step before running any fill logic. */
export async function detectWorkdayStep(frame: Frame): Promise<WorkdayStepKind> {
  const res = await safeOp(() =>
    frame.evaluate((workExpSel) => {
      const header = (
        document.querySelector('[data-automation-id="pageHeader"]')?.textContent ||
        document.querySelector('[data-automation-id="progressBarActiveStep"]')?.textContent ||
        document.querySelector('h1, h2')?.textContent ||
        ''
      )
        .toLowerCase()
        .trim();

      const hasWorkExp = document.querySelectorAll(workExpSel).length > 0;
      const hasNameFields = document.querySelectorAll('[data-automation-id*="legalName"]').length > 0;
      const hasSubmitBtn = /submit/i.test(
        document.querySelector('[data-automation-id="bottom-navigation-next-button"]')?.textContent || ''
      );
      return { header, hasWorkExp, hasNameFields, hasSubmitBtn };
    }, WORK_EXPERIENCE_PRESENCE_SELECTOR)
  );

  if (!res.ok || !res.value) return 'unknown';
  const { header, hasWorkExp, hasNameFields, hasSubmitBtn } = res.value;

  if (/review\b/.test(header) || (hasSubmitBtn && !hasNameFields && !hasWorkExp)) return 'review';
  if (/my\s+information|personal\s+information|contact\s+information/.test(header) || hasNameFields) return 'my_information';
  if (/my\s+experience|work\s+experience|education/.test(header) || hasWorkExp) return 'my_experience';
  if (/application\s+questions|additional\s+questions|questionnaire/.test(header)) return 'application_questions';
  if (/voluntary\s+disclosures|eeo|equal\s+employment/.test(header)) return 'voluntary_disclosures';
  if (/self[\s-]*identify|disability/.test(header)) return 'self_identify';
  return 'unknown';
}

/** TKT-306: Stage 1 DOM snapshot — discovers rendered controls before classifying or filling. */
export async function discoverWorkdayFields(frame: Frame): Promise<DiscoveredWorkdayField[]> {
  const res = await safeOp(() =>
    frame.evaluate((chromeSelector) => {
      return Array.from(
        document.querySelectorAll('input:not([type="hidden"]), select, textarea, [role="spinbutton"]')
      )
        .filter((el) => {
          if (el.closest(chromeSelector)) return false;
          if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false;
          if ((el as HTMLElement).offsetParent !== null) return true;
          return el instanceof HTMLInputElement && el.type === 'checkbox' && Boolean(el.closest('label')?.offsetParent);
        })
        .reduce<Array<DiscoveredWorkdayField>>((acc, el, idx) => {
          const wrapper = el.closest('[data-automation-id^="formField-"]');
          const parentAutomationId = wrapper?.getAttribute('data-automation-id') ?? null;
          const name = el.getAttribute('name') || '';
          const id = el.id || '';
          const type = el.getAttribute('type') || el.tagName.toLowerCase();
          const fieldKey =
            (parentAutomationId ? parentAutomationId.replace(/^formField-/, '') : '') || name || id || `field-${idx}`;

          if (type === 'radio') {
            if (acc.some((item) => item.type === 'radio' && item.fieldKey === fieldKey)) {
              return acc;
            }
            const groupRoot = wrapper || el.closest('fieldset') || el.parentElement;
            const peers = groupRoot
              ? Array.from(groupRoot.querySelectorAll<HTMLInputElement>('input[type="radio"]'))
              : [el as HTMLInputElement];
            const alreadyChecked = peers.some((p) => p.checked);
            const groupLabelEl =
              wrapper?.querySelector('legend, [data-automation-id="richText"], label') ||
              el.closest('fieldset')?.querySelector('legend');
            const label = (groupLabelEl?.textContent || el.getAttribute('aria-label') || name || '').replace(/\s+/g, ' ').trim();
            acc.push({
              fieldKey,
              parentAutomationId,
              tag: el.tagName.toLowerCase(),
              type: 'radio',
              name,
              id,
              role: el.getAttribute('role') || '',
              label,
              required:
                el.hasAttribute('required') ||
                el.getAttribute('aria-required') === 'true' ||
                Boolean(wrapper?.querySelector('[aria-required="true"]')) ||
                label.includes('*'),
              currentValue: alreadyChecked ? 'checked' : '',
            });
            return acc;
          }

          const labelEl =
            (id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null) ||
            wrapper?.querySelector('label') ||
            el.closest('label');
          let label = (labelEl?.textContent || el.getAttribute('aria-label') || name || '').replace(/\s+/g, ' ').trim();
          const bareLabel = label.replace(/[\s*?✱]+$/g, '').trim();
          if (bareLabel.length < 10 && (/^(?:field|attach|from|to|overall|answer|value|input)$/i.test(bareLabel) || bareLabel.length < 4)) {
            const container = el.closest(
              'fieldset, [role="group"], section, [data-automation-id*="Section"], [data-automation-id*="workExperience"], [data-automation-id*="education"], [data-automation-id*="language"]'
            );
            const headingEl = container?.querySelector(
              'legend, h2, h3, h4, [data-automation-id="richText"], [data-automation-id*="Header"], [data-automation-id*="sectionTitle"]'
            );
            const heading = (headingEl?.textContent || '').replace(/\s+/g, ' ').trim();
            if (heading && heading.length >= 3 && heading.length <= 140 && heading.toLowerCase() !== label.toLowerCase()) {
              label = label ? `${heading} — ${label}` : heading;
            }
          }

          acc.push({
            fieldKey,
            parentAutomationId,
            tag: el.tagName.toLowerCase(),
            type,
            name,
            id,
            role: el.getAttribute('role') || '',
            label,
            required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true' || label.includes('*'),
            currentValue:
              el instanceof HTMLInputElement && el.type === 'checkbox'
                ? String(el.checked)
                : ((el as HTMLInputElement).value ?? el.getAttribute('aria-valuenow') ?? ''),
          });
          return acc;
        }, []);
    }, WORKDAY_CHROME_BLOCKLIST_SELECTOR)
  );
  return res.ok && res.value ? res.value : [];
}

/**
 * TKT-305 + TKT-306: Step-aware Workday pass replacing the 601-line shotgun monolith.
 * Note: Callers pass `onGap` so production appends to runner's report/field-gaps.jsonl
 * while unit/fixture tests inspect gaps in memory with zero disk side effects.
 */
export async function runWorkdayStepRouted(
  frame: Frame,
  opts: {
    resolveAnswer: FieldAnswerResolver;
    experience?: WorkExperienceTarget[];
    breaker?: StepCircuitBreaker;
    onGap?: (gap: StructuredFieldGap) => void;
  }
): Promise<FastPassResult & { stepKind: WorkdayStepKind }> {
  const stepKind = await detectWorkdayStep(frame);
  const totals: FastPassResult = { attempted: 0, filled: 0, errors: 0 };

  // Review step is strictly read-only
  if (stepKind === 'review') {
    return { ...totals, stepKind };
  }

  // Only run work-experience reconciliation on My Experience
  if (stepKind === 'my_experience' && opts.experience && opts.experience.length > 0) {
    await reconcileWorkExperienceRows(frame, opts.experience, opts.breaker);
  }

  // Native <select> handler on all non-review steps
  const selRes = await fillWorkdaySelectQuestions(frame, opts.resolveAnswer, opts.onGap);
  totals.attempted += selRes.attempted;
  totals.filled += selRes.filled;
  totals.errors += selRes.errors;

  // DOM-discovery-first fill for all remaining discovered fields
  const discovered = await discoverWorkdayFields(frame);
  for (const field of discovered) {
    if (field.tag === 'select') continue;
    if (field.currentValue && field.currentValue !== 'false') continue;

    totals.attempted++;
    const { category, answer } = opts.resolveAnswer({
      fieldKey: field.fieldKey,
      label: field.label,
      name: field.name,
      id: field.id,
      controlType: field.role === 'spinbutton' ? 'spinbutton' : field.type,
      required: field.required,
      options: [],
    });

    const answerStr = answerToString(answer);
    if (answerStr.trim() === '') {
      if (field.required) {
        totals.errors++;
        opts.onGap?.({
          fieldKey: field.fieldKey,
          label: field.label,
          controlType: field.type,
          category,
          required: field.required,
          reason: 'no_answer',
        });
      }
      continue;
    }

    if (field.type === 'radio') {
      const targetNorm = /^(true|yes)$/i.test(answerStr.trim())
        ? 'yes'
        : /^(false|no)$/i.test(answerStr.trim())
          ? 'no'
          : answerStr.trim().toLowerCase();
      const radioRes = await safeOp(async () => {
        const scope = field.parentAutomationId
          ? frame.locator(`[data-automation-id="${field.parentAutomationId}"]`).first()
          : frame.locator(`input[type="radio"][name="${field.name}"]`).first().locator('xpath=ancestor::fieldset[1]');
        const radioChoice = scope
          .locator('label, [role="radio"]')
          .filter({ hasText: new RegExp(`^\\s*${targetNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') })
          .first();
        if ((await radioChoice.count()) > 0) {
          await radioChoice.click({ force: true });
          return true;
        }
        const byVal = scope.locator(`input[type="radio"][value="${targetNorm}"], input[type="radio"][value="${targetNorm === 'yes' ? 'true' : 'false'}"]`).first();
        if ((await byVal.count()) > 0) {
          await byVal.click({ force: true });
          return true;
        }
        return false;
      });
      if (radioRes.ok && radioRes.value) totals.filled++;
      else {
        totals.errors++;
        opts.onGap?.({
          fieldKey: field.fieldKey,
          label: field.label,
          controlType: 'radio',
          category,
          required: field.required,
          reason: radioRes.reason ?? 'option_not_found',
          detail: radioRes.detail,
        });
      }
      continue;
    }

    const control = await resolveWorkdayControl(frame, field.fieldKey);
    if (!control) {
      totals.errors++;
      opts.onGap?.({
        fieldKey: field.fieldKey,
        label: field.label,
        controlType: field.type,
        category,
        required: field.required,
        reason: 'not_visible',
      });
      continue;
    }

    if (control.kind === 'spinbutton') {
      const spinRes = await setWorkdaySpinbuttonValue(control.locator, answerStr);
      if (spinRes.ok) totals.filled++;
      else {
        totals.errors++;
        opts.onGap?.({
          fieldKey: field.fieldKey,
          label: field.label,
          controlType: 'spinbutton',
          category,
          required: field.required,
          reason: spinRes.reason ?? 'readback_mismatch',
          detail: spinRes.detail,
        });
      }
      continue;
    }

    if (control.kind === 'checkbox') {
      const wantChecked = answer === true || /^(yes|true)$/i.test(answerStr.trim());
      if (wantChecked) {
        const chkRes = await safeOp(async () => {
          await control.locator.check({ force: true });
          return control.locator.isChecked();
        });
        if (chkRes.ok && chkRes.value) totals.filled++;
        else {
          totals.errors++;
          opts.onGap?.({
            fieldKey: field.fieldKey,
            label: field.label,
            controlType: 'checkbox',
            category,
            required: field.required,
            reason: chkRes.reason ?? 'readback_mismatch',
            detail: chkRes.detail,
          });
        }
      }
      continue;
    }

    const textVal = answerStr;
    const fillRes = await safeOp(async () => {
      await control.locator.fill(textVal);
      return (await control.locator.inputValue()).trim() === textVal.trim();
    });

    if (fillRes.ok && fillRes.value) {
      totals.filled++;
    } else {
      totals.errors++;
      opts.onGap?.({
        fieldKey: field.fieldKey,
        label: field.label,
        controlType: field.type,
        category,
        required: field.required,
        reason: fillRes.reason ?? 'readback_mismatch',
        detail: fillRes.detail,
      });
    }
  }

  return { ...totals, stepKind };
}
