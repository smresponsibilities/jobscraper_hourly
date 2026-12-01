import type { Frame, Locator } from 'patchright';
import { safeOp, type SafeOpResult } from './safe-op.js';

export type WorkdayControlKind =
  | 'select'
  | 'radiogroup'
  | 'spinbutton'
  | 'listbox'
  | 'checkbox'
  | 'text';

export interface ResolvedWorkdayControl {
  kind: WorkdayControlKind;
  locator: Locator;
  wrapper?: Locator;
}

/** TKT-301: Resolves a formField-* wrapper OR raw name/id down to the actual interactive control. */
export async function resolveWorkdayControl(
  scope: Frame | Locator,
  fieldKey: string
): Promise<ResolvedWorkdayControl | null> {
  const wrapperCandidates = [
    scope.locator(`[data-automation-id="formField-${fieldKey}"]`).first(),
    scope.locator(`[data-automation-id="${fieldKey}"]`).first(),
  ];

  for (const wrapper of wrapperCandidates) {
    if ((await wrapper.count()) === 0) continue;

    const metaRes = await safeOp(() =>
      wrapper.evaluate((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || '',
        type: el.getAttribute('type') || '',
      }))
    );

    if (metaRes.ok && metaRes.value) {
      const { tag, role, type } = metaRes.value;
      if (role === 'spinbutton') return { kind: 'spinbutton', locator: wrapper };
      if (tag === 'select') return { kind: 'select', locator: wrapper };
      if (tag === 'input' || tag === 'textarea') {
        return { kind: type === 'checkbox' ? 'checkbox' : 'text', locator: wrapper };
      }
    }

    const childChecks: Array<[WorkdayControlKind, string]> = [
      ['select', 'select'],
      ['radiogroup', '[role="radiogroup"]'],
      ['spinbutton', '[role="spinbutton"]'],
      ['listbox', 'button[aria-haspopup="listbox"], [data-automation-id="multiselectInputContainer"] input'],
      ['checkbox', 'input[type="checkbox"]'],
      ['text', 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea'],
    ];

    for (const [kind, selector] of childChecks) {
      const child = wrapper.locator(selector).first();
      if ((await child.count()) > 0) {
        return { kind, locator: child, wrapper };
      }
    }
  }

  const fallbacks: Array<[WorkdayControlKind, string]> = [
    ['select', `select[name="${fieldKey}"], select[id="${fieldKey}"]`],
    ['checkbox', `input[type="checkbox"][name="${fieldKey}"], input[type="checkbox"][id="${fieldKey}"]`],
    ['text', `input[name="${fieldKey}"], input[id="${fieldKey}"], textarea[name="${fieldKey}"]`],
  ];

  for (const [kind, selector] of fallbacks) {
    const loc = scope.locator(selector).first();
    if ((await loc.count()) > 0) return { kind, locator: loc };
  }

  return null;
}

/** TKT-302: Viewport-safe spinbutton setter with React native prototype setter + readback verification. */
export async function setWorkdaySpinbuttonValue(
  locator: Locator,
  rawValue: string
): Promise<SafeOpResult<string>> {
  const normalized = rawValue.trim();

  const tier1 = await safeOp(() =>
    locator.evaluate((el, val) => {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      (el as HTMLElement).focus();

      if (el instanceof HTMLInputElement) {
        const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        if (desc?.set) desc.set.call(el, val);
        else el.value = val;
        el.setAttribute('aria-valuenow', val);
      } else {
        el.setAttribute('aria-valuenow', val);
        el.textContent = val;
      }

      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));

      return el instanceof HTMLInputElement
        ? el.value
        : el.getAttribute('aria-valuenow') || el.textContent?.trim() || '';
    }, normalized)
  );

  if (tier1.ok && tier1.value && tier1.value.includes(normalized)) {
    return { ok: true, value: tier1.value };
  }

  const tier2 = await safeOp(async () => {
    await locator.evaluate((el) => {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      (el as HTMLElement).focus();
    });
    const page = locator.page();
    await page.keyboard.press('Control+A');
    await page.keyboard.type(normalized, { delay: 15 });
    await page.keyboard.press('Tab');
    return locator.evaluate((el) =>
      el instanceof HTMLInputElement
        ? el.value
        : el.getAttribute('aria-valuenow') || el.textContent?.trim() || ''
    );
  });

  if (tier2.ok && tier2.value && tier2.value.includes(normalized)) {
    return { ok: true, value: tier2.value };
  }

  return {
    ok: false,
    reason: 'readback_mismatch',
    detail: `Expected spinbutton "${normalized}", read "${tier2.value ?? tier1.value ?? ''}"`,
  };
}

export async function fillWorkdaySpinbuttonDate(
  container: Locator,
  month: string,
  year: string
): Promise<SafeOpResult<{ month: string; year: string }>> {
  const mLoc = container
    .locator('[data-automation-id="dateSectionMonth-input"], [role="spinbutton"][aria-label*="Month" i]')
    .first();
  const yLoc = container
    .locator('[data-automation-id="dateSectionYear-input"], [role="spinbutton"][aria-label*="Year" i]')
    .first();

  if ((await mLoc.count()) === 0 || (await yLoc.count()) === 0) {
    return { ok: false, reason: 'not_visible', detail: 'Month or Year spinbutton not found' };
  }

  const mRes = await setWorkdaySpinbuttonValue(mLoc, month.padStart(2, '0'));
  if (!mRes.ok) return { ok: false, reason: mRes.reason, detail: mRes.detail };

  const yRes = await setWorkdaySpinbuttonValue(yLoc, year);
  if (!yRes.ok) return { ok: false, reason: yRes.reason, detail: yRes.detail };

  return { ok: true, value: { month: mRes.value!, year: yRes.value! } };
}
