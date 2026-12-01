import type { Frame } from 'patchright';
import { answerToString, safeOp, type StructuredFieldGap } from '../safe-op.js';
import type { FastPassResult } from '../loop-guards.js';

export type FieldAnswerResolver = (input: {
  fieldKey: string;
  label: string;
  name: string;
  id: string;
  controlType: string;
  required: boolean;
  options: string[];
}) => { category: string; answer: unknown };

function matchSelectOption(
  options: Array<{ value: string; text: string }>,
  answer: string
): { value: string; text: string } | null {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = norm(answer);
  if (!target) return null;

  const valid = options.filter((o) => o.value !== '' && !/^select\b|^choose\b|^--/i.test(o.text.trim()));
  return (
    valid.find((o) => norm(o.text) === target || norm(o.value) === target) ||
    valid.find((o) => norm(o.text).includes(target) || target.includes(norm(o.text))) ||
    null
  );
}

/** TKT-304: Handles Visa-style native <select> questions with post-write readback verification. */
export async function fillWorkdaySelectQuestions(
  frame: Frame,
  resolveAnswer: FieldAnswerResolver,
  onGap?: (gap: StructuredFieldGap) => void
): Promise<FastPassResult> {
  const result: FastPassResult = { attempted: 0, filled: 0, errors: 0 };

  const scan = await safeOp(() =>
    frame.evaluate(() => {
      return Array.from(document.querySelectorAll<HTMLSelectElement>('select'))
        .filter((sel) => sel.offsetParent !== null && !sel.disabled)
        .map((sel, idx) => {
          const labelEl =
            (sel.id ? document.querySelector(`label[for="${CSS.escape(sel.id)}"]`) : null) ||
            sel.closest('[data-automation-id^="formField-"]')?.querySelector('label') ||
            sel.closest('div')?.querySelector('label');
          const label = (labelEl?.textContent || sel.getAttribute('aria-label') || sel.name || '').replace(/\s+/g, ' ').trim();
          const options = Array.from(sel.options).map((o) => ({
            value: o.value,
            text: (o.textContent || '').replace(/\s+/g, ' ').trim(),
          }));
          return {
            id: sel.id,
            name: sel.name,
            fieldKey: sel.name || sel.id || `wd-select-${idx}`,
            label,
            required: sel.required || sel.getAttribute('aria-required') === 'true' || label.includes('*'),
            currentValue: sel.value,
            options,
          };
        });
    })
  );

  if (!scan.ok || !scan.value) return result;

  for (const q of scan.value) {
    if (q.currentValue && !/^select\b/i.test(q.currentValue)) continue;
    result.attempted++;

    const { category, answer } = resolveAnswer({
      fieldKey: q.fieldKey,
      label: q.label,
      name: q.name,
      id: q.id,
      controlType: 'select',
      required: q.required,
      options: q.options.map((o) => o.text).filter(Boolean),
    });

    const answerStr = answerToString(answer);
    if (answerStr.trim() === '') {
      result.errors++;
      onGap?.({ fieldKey: q.fieldKey, label: q.label, controlType: 'select', category, required: q.required, reason: 'no_answer' });
      continue;
    }

    const matched = matchSelectOption(q.options, answerStr);
    if (!matched) {
      result.errors++;
      onGap?.({ fieldKey: q.fieldKey, label: q.label, controlType: 'select', category, required: q.required, reason: 'option_not_found' });
      continue;
    }

    const selector = q.id ? `select#${q.id.replace(/([^\w-])/g, '\\$1')}` : `select[name="${q.name}"]`;
    const loc = frame.locator(selector).first();
    const selRes = await safeOp(async () => {
      await loc.selectOption({ value: matched.value });
      return (await loc.evaluate((el) => (el as HTMLSelectElement).value)) === matched.value;
    });

    if (selRes.ok && selRes.value) {
      result.filled++;
    } else {
      result.errors++;
      onGap?.({
        fieldKey: q.fieldKey,
        label: q.label,
        controlType: 'select',
        category,
        required: q.required,
        reason: selRes.reason ?? 'readback_mismatch',
        detail: selRes.detail,
      });
    }
  }

  return result;
}
