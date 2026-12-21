import type { Frame, Locator, Page } from 'patchright';
import { classifyPlaywrightError, safeOp, type FieldOpErrorReason } from './workday/safe-op.js';

export interface WidgetOpError {
  action: string;
  reason: FieldOpErrorReason;
  detail: string;
  timestampMs: number;
}

let lastWidgetOpError: WidgetOpError | undefined;

export function recordWidgetOpError(action: string, reason: FieldOpErrorReason, detail: string): void {
  lastWidgetOpError = { action, reason, detail, timestampMs: Date.now() };
}

export function consumeLastWidgetOpError(): WidgetOpError | undefined {
  const err = lastWidgetOpError;
  lastWidgetOpError = undefined;
  return err;
}

const onWidgetErr = (action: string) => (reason: FieldOpErrorReason, detail: string) => {
  recordWidgetOpError(action, reason, detail);
};

export interface HarvestedChoiceResult { options: string[]; popupContainer: Locator | null }

export function inferTypeaheadSeed(questionText: string, candidateCity = 'Bengaluru'): string {
  const q = questionText.toLowerCase();
  if (/\b(?:current\s+)?(?:location|city|metro|address|where are you based)\b/i.test(q)) return candidateCity;
  if (/\b(?:country|nation)\b/i.test(q)) return 'India';
  if (/\b(?:school|university|college|institution)\b/i.test(q)) return 'Chitkara';
  if (/\b(?:degree|qualification)\b/i.test(q)) return 'Bachelor';
  if (/\b(?:major|field of study|discipline)\b/i.test(q)) return 'Computer';
  if (/\b(?:referral|hear about|how did you hear|source)\b/i.test(q)) return 'Website';
  if (/\b(?:employer|company|current company|current employer)\b/i.test(q)) return 'Morgan Stanley';
  return 'a';
}

/**
 * AP-ENTRY-03: Playwright-native shadow-piercing interactive control selector.
 * Pierces open Shadow Roots (<spl-input>, <oc-input>, etc.) automatically.
 */
export const INTERACTIVE_CONTROL_SELECTOR =
  'input:not([type="hidden"]), textarea, select, [role="combobox"]';

export async function countInteractiveControlsNative(pageOrFrame: Page | Frame): Promise<number> {
  return await pageOrFrame
    .locator(INTERACTIVE_CONTROL_SELECTOR)
    .count()
    .catch(() => 0);
}

/**
 * Ticket GEN-138: Recursive shadow-piercing helper to find elements tagged with data-autoapply-ref
 * across open Shadow Roots (<spl-input>, <spl-select>, <spl-autocomplete>, etc.)
 */
export function findByRefDeep(root: Document | ShadowRoot | Element, targetRef: string): HTMLElement | null {
  try {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(targetRef) : targetRef.replace(/"/g, '\\"');
    const direct = root.querySelector<HTMLElement>(`[data-autoapply-ref="${escaped}"], [data-autoapply-target="${escaped}"], [data-autoapply-control="${escaped}"]`);
    if (direct) return direct;
    const all = root.querySelectorAll('*');
    for (const node of Array.from(all)) {
      const sr = (node as HTMLElement).shadowRoot;
      if (sr) {
        const found = findByRefDeep(sr, targetRef);
        if (found) return found;
      }
    }
  } catch (err) {
    recordWidgetOpError('find_by_ref_deep', classifyPlaywrightError(err), err instanceof Error ? err.message : String(err));
  }
  return null;
}

export async function verifyChoiceReadBack(
  cluster: Locator,
  control: Locator,
  expectedText?: string
): Promise<boolean> {
  try {
    if (await control.evaluate(el => el.tagName === 'SELECT')) {
      const value = await control.inputValue();
      const selected = control.locator('option:checked');
      const label = (await selected.textContent() || '').trim();
      if (!label || /^(?:select\b|choose\b|--|please\s+select)/i.test(label)) return false;
      return !expectedText || [label, value].some(item => item.trim().toLowerCase() === expectedText.trim().toLowerCase());
    }
    const evalPromise = control.evaluate((el, wanted) => {
      const isPlaceholder = (s: string) => /^(?:select\b|choose\b|--|please\s+select|search\b|type\s+to|none\s+selected|no\s+items?\.?|no\s+options?|no\s+results?(?:\s+found)?|loading\.{0,3}|searching\.{0,3})/i.test(s.trim());

      // 1. Workday button triggers / aria-haspopup="listbox"
      if (el.tagName.toLowerCase() === 'button' || el.getAttribute('aria-haspopup') === 'listbox') {
        const btnText = ((el as HTMLElement).innerText || el.textContent || '').trim();
        if (btnText && !isPlaceholder(btnText)) {
          return true;
        }
      }

      // 2. Native select
      if (el.tagName.toLowerCase() === 'select') {
        const sel = el as HTMLSelectElement;
        const opt = sel.selectedOptions?.[0] || sel.options?.[sel.selectedIndex];
        const optText = (opt?.text || opt?.value || '').trim();
        if (optText && !isPlaceholder(optText)) {
          return true;
        }
      }

      // 3. Climb to enclosing cluster or shell, excluding [role="combobox"] on el itself
      const root =
        el.closest('.select-shell, [class*="select__control"], [class$="-control"], [data-select-container], [data-automation-id="multiSelectContainer"], [data-automation-id^="formField-"], .ashby-application-form-field-entry, [data-autoapply-cluster], .field, fieldset') ||
        el.parentElement;

      // 4. Pills and selected value display elements (React-Select, Ashby, Workday - Ticket GEN-333)
      const pill = root?.querySelector('[data-automation-id="selectedItem"], .select__multi-value__label, .select__single-value, [class*="single-value"], [class*="singleValue"], [class*="multi-value"], [class*="multiValue"], [class*="selected-option"]');
      const pillText = (pill?.textContent || '').trim();
      if (pillText && !isPlaceholder(pillText)) return true;

      // 5. Radio or checkbox groups
      const checkedRadio = root?.querySelector('input[type="radio"]:checked, input[type="checkbox"]:checked, [aria-checked="true"], [aria-pressed="true"], button[data-autoapply-btngroup-option][aria-pressed="true"], button[data-autoapply-btngroup-option][data-state="checked"], button[data-autoapply-btngroup-option][class*="selected"], button[data-autoapply-btngroup-option][class*="active"]');
      if (checkedRadio) return true;

      // 6. Check surrounding text if button or div container (never match raw input value/question text blindly)
      if (wanted && pillText && pillText.toLowerCase().includes(wanted.toLowerCase())) return true;

      const inputVal = ((el as HTMLInputElement).value || '').trim();
      const isWorkdaySelectInput = el.getAttribute('data-uxi-widget-type') === 'selectinput';
      if (!isWorkdaySelectInput && inputVal && !isPlaceholder(inputVal)) {
        // Reject single-char seed leftovers like 'a'
        if (wanted && inputVal.length === 1 && wanted.length > 1) return false;
        return true;
      }
      return false;
    }, expectedText);

    return await Promise.race([
      evalPromise,
      new Promise<boolean>(r => setTimeout(() => r(false), 600)),
    ]);
  } catch {
    return false;
  }
}

/** Open a bounded, control-associated menu before resolving its answer. */
export const ASYNC_LOADING_PLACEHOLDER_REGEX = /^(?:loading\.{0,3}|searching\.{0,3}|fetching\.{0,3}|please\s+wait\.{0,3})$/i;
export const INVALID_OPTION_PLACEHOLDER_REGEX = /^(?:loading\.{0,3}|searching\.{0,3}|no\s+items?\.?|no\s+options?|no\s+results?(?:\s+found)?|type\s+to\s+search|select\.{0,3}|select\s+one|--\s*select\s*--)$/i;

export async function harvestControlOptions(
  frame: Frame,
  clusterOrControl: Locator,
  controlArg?: Locator,
  widgetKind?: string,
  questionTextArg?: string
): Promise<HarvestedChoiceResult> {
  const harvestStart = Date.now();
  const HARVEST_TIMEOUT_MS = 1800;
  const control = controlArg || clusterOrControl;
  const questionText = questionTextArg || await control.getAttribute('data-autoapply-question') || await control.getAttribute('aria-label') || '';

  // Physics 1: Native SELECT
  if (await control.evaluate(el => el.tagName === 'SELECT')) {
    const rawOpts = await control.locator('option').allTextContents();
    const options = rawOpts.map(t => t.trim()).filter(t => Boolean(t) && !INVALID_OPTION_PLACEHOLDER_REGEX.test(t));
    return { options, popupContainer: null };
  }

  // Physics 1: Radio group
  if (await control.evaluate(el => (el as HTMLInputElement).type === 'radio' || el.getAttribute('role') === 'radio')) {
    const options = await control.evaluate(el => {
      const input = el as HTMLInputElement;
      const root = el.getRootNode() as Document | ShadowRoot;
      const group = el.closest('[role=radiogroup]');
      return Array.from(group?.querySelectorAll('[role=radio]') || root.querySelectorAll('input[type=radio]')).filter(peer => group || peer === el || input.name && (peer as HTMLInputElement).name === input.name && (peer as HTMLInputElement).form === input.form).map(peer => Array.from((peer as HTMLInputElement).labels || []).map(label => label.textContent || '').join(' ').trim() || peer.getAttribute('aria-label') || peer.textContent?.trim() || (peer as HTMLInputElement).value);
    });
    return { options, popupContainer: null };
  }

  // Physics 1: Checkbox group (harvest peer option labels ONLY for multi-checkbox groups >= 2 peers)
  if (await control.evaluate(el => (el as HTMLInputElement).type === 'checkbox')) {
    const options = await control.evaluate(el => {
      const input = el as HTMLInputElement;
      const root = el.getRootNode() as Document | ShadowRoot;
      const group = el.closest('fieldset, [role="group"], .field, [class*="question" i]');
      const peers = Array.from((group || root).querySelectorAll('input[type="checkbox"]')).filter(peer =>
        group
          ? !input.name || !(peer as HTMLInputElement).name || (peer as HTMLInputElement).name === input.name
          : Boolean(input.name && (peer as HTMLInputElement).name === input.name && (peer as HTMLInputElement).form === input.form)
      );
      if (peers.length < 2) return [];
      return peers
        .map(peer => {
          const cb = peer as HTMLInputElement;
          const directLabel = Array.from(cb.labels || [])
            .map(l => l.textContent || '')
            .join(' ')
            .trim();
          const wrappedLabel = cb.closest('label')?.textContent?.replace(/\s+/g, ' ').trim() || '';
          const sibLabel = cb.nextElementSibling?.tagName === 'LABEL' ? (cb.nextElementSibling.textContent || '').trim() : '';
          return (directLabel || wrappedLabel || sibLabel || cb.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        })
        .filter(Boolean);
    });
    return {
      options: options.length >= 2 ? [...new Set(options)] : [],
      popupContainer: null,
    };
  }

  // If control already has selected items/pills, preserve without opening menu
  const existingSelection = await control.evaluate(comboboxSelection).catch(() => ({ values: [], multiple: false }));
  if (existingSelection.values.length > 0) {
    return { options: existingSelection.values, popupContainer: null };
  }

  // Physics 2: Click trigger / overlay (close any already-open dropdown first so popups never collide)
  const preOpenListbox = frame.locator('[role="listbox"], [data-automation-id="activeListContainer"]').filter({ visible: true });
  if ((await preOpenListbox.count().catch(() => 0)) > 0) {
    await safeOp(() => frame.page().keyboard.press('Escape'), onWidgetErr('harvest_close_escape'));
    await safeOp(() => frame.locator('body').click({ position: { x: 5, y: 5 }, timeout: 600 }), onWidgetErr('harvest_close_blur'));
    await frame.page().waitForTimeout(80);
  }
  const overlay = control.locator('..').locator('[data-automation-id="click_filter"]').filter({ visible: true });
  if (await overlay.count() === 1) await safeOp(() => overlay.click({ timeout: 800 }), onWidgetErr('harvest_overlay_click'));
  else await safeOp(() => control.click({ timeout: 800 }), onWidgetErr('harvest_control_click'));

  const popupId = await control.getAttribute('aria-controls') || await control.getAttribute('aria-owns');
  let popup = popupId ? frame.locator(`[id=${JSON.stringify(popupId)}]`) : frame.locator('[role=listbox],[data-automation-id="activeListContainer"],[data-automation-id="responsiveMonikerPrompt"],[data-radix-popper-content-wrapper],.MuiAutocomplete-popper,.ant-select-dropdown:not(.ant-select-dropdown-hidden),.select2-dropdown,.chosen-drop').filter({ visible: true });

  // Failure 2B: Ambiguous visible menus -> select last mounted
  if (await popup.count() > 1) {
    popup = popup.last();
  }

  let choices = popup.locator('[role=option],[data-automation-id="promptOption"],.select__option,._option_1svni_32,.itta-item,[data-radix-collection-item],.MuiAutocomplete-option,.MuiMenuItem-root,.ant-select-item-option,[id^="headlessui-listbox-option"],[id*="downshift-"][role="option"],.select2-results__option,.chosen-results li.active-result,.pac-item').filter({ visible: true });
  await safeOp(() => choices.first().waitFor({ state: 'visible', timeout: 500 }), onWidgetErr('harvest_wait_choices'));
  let rawChoices = (await choices.allTextContents()).map(text => text.trim()).filter(Boolean);

  // GEN-274: Wait for async options if "Loading..." / "Searching..." is visible
  if (rawChoices.some(t => ASYNC_LOADING_PLACEHOLDER_REGEX.test(t)) && (Date.now() - harvestStart < HARVEST_TIMEOUT_MS)) {
    await frame.page().waitForTimeout(300);
    rawChoices = (await choices.allTextContents()).map(text => text.trim()).filter(Boolean);
  }
  let options = [...new Set(rawChoices.filter(t => !INVALID_OPTION_PLACEHOLDER_REGEX.test(t)))];

  // Physics 3: Seed-then-harvest typeahead
  const tag = await control.evaluate(el => el.tagName.toLowerCase()).catch(() => '');
  const isReadOnly = await control.evaluate(el => (el as HTMLInputElement).readOnly).catch(() => false);
  const isWorkdaySelectInput = await control.evaluate(el => el.getAttribute('data-uxi-widget-type') === 'selectinput').catch(() => false);

  if (options.length === 0 && tag === 'input' && !isWorkdaySelectInput && (Date.now() - harvestStart < HARVEST_TIMEOUT_MS)) {
    const seed = inferTypeaheadSeed(questionText);
    if (isReadOnly) {
      await safeOp(() => control.click({ timeout: 600 }), onWidgetErr('harvest_seed_click'));
      await safeOp(() => frame.page().keyboard.type(seed, { delay: 20 }), onWidgetErr('harvest_seed_type'));
    } else {
      await safeOp(() => control.fill(seed), onWidgetErr('harvest_seed_fill'));
    }
    await new Promise(resolve => setTimeout(resolve, 250));
    choices = popup.locator('[role=option],[data-automation-id="promptOption"],.select__option,._option_1svni_32,.itta-item,[data-radix-collection-item],.MuiAutocomplete-option,.MuiMenuItem-root,.ant-select-item-option,[id^="headlessui-listbox-option"],[id*="downshift-"][role="option"],.select2-results__option,.chosen-results li.active-result,.pac-item').filter({ visible: true });
    let typeaheadChoices = (await choices.allTextContents()).map(text => text.trim()).filter(Boolean);
    if (typeaheadChoices.some(t => ASYNC_LOADING_PLACEHOLDER_REGEX.test(t)) && (Date.now() - harvestStart < HARVEST_TIMEOUT_MS)) {
      await frame.page().waitForTimeout(300);
      typeaheadChoices = (await choices.allTextContents()).map(text => text.trim()).filter(Boolean);
    }
    options = [...new Set(typeaheadChoices.filter(t => !INVALID_OPTION_PLACEHOLDER_REGEX.test(t)))];

    // CRITICAL FIX (GEN-625): Only clear temporary seed if NO options appeared!
    if (options.length === 0 && !isReadOnly) {
      await safeOp(() => control.fill(''), onWidgetErr('harvest_seed_clear'));
    }
  }

  // Ticket GEN-159: Close button[aria-haspopup="listbox"] after harvesting so another control never collides with its open menu.
  const isBtnListboxHarvest = await control.evaluate(el => el.tagName.toLowerCase() === 'button' && el.getAttribute('aria-haspopup') === 'listbox').catch(() => false);
  if (isBtnListboxHarvest || options.length === 0) {
    await safeOp(() => control.press('Escape'), onWidgetErr('harvest_ctrl_escape'));
    await safeOp(() => frame.page().keyboard.press('Escape'), onWidgetErr('harvest_page_escape'));
    const openMenu = frame.locator('.select__menu, [role="listbox"], [data-automation-id="activeListContainer"]').filter({ visible: true });
    if (await openMenu.count().catch(() => 0) > 0) {
      await safeOp(() => frame.page().keyboard.press('Escape'), onWidgetErr('harvest_menu_escape'));
      await safeOp(() => frame.locator('body').click({ position: { x: 5, y: 5 }, timeout: 800 }), onWidgetErr('harvest_menu_blur'));
    }
    if (isBtnListboxHarvest && (await control.getAttribute('aria-expanded').catch(() => null)) === 'true') {
      await safeOp(() => control.click({ force: true, timeout: 800 }), onWidgetErr('harvest_toggle_close'));
    }
    const popper = frame.locator('[data-popper-placement],[data-behavior-click-outside-close="topmost"]').filter({ visible: true });
    if (await popper.count() > 0) {
      await safeOp(() => frame.locator('body').click({ position: { x: 5, y: 5 }, timeout: 800 }), onWidgetErr('harvest_popper_blur'));
    }
  }
  return { options, popupContainer: popup };
}

export function escapeRegExpSafe(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, (m) => '\\' + m);
}

export function translateCanonicalAnswerToOption(
  canonicalAnswer: string,
  questionText: string,
  optionLabels: string[]
): string | null {
  const foldOpt = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\u00a0/g, ' ').trim().toLowerCase();
  const ans = foldOpt(String(canonicalAnswer || ''));
  const q = foldOpt(String(questionText || ''));
  const opts = optionLabels.map((o) => ({ raw: o, norm: foldOpt(o) })).filter((o) => o.norm !== '');
  if (opts.length === 0 || !ans) return null;

  // 1. Exact case/diacritic-insensitive match
  const exact = opts.find((o) => o.norm === ans);
  if (exact) return exact.raw;

  // 1b. Numeric month ("08" / "8") <-> Month Name ("August" / "Aug")
  const monthNames = [
    ['january', 'jan'],
    ['february', 'feb'],
    ['march', 'mar'],
    ['april', 'apr'],
    ['may', 'may'],
    ['june', 'jun'],
    ['july', 'jul'],
    ['august', 'aug'],
    ['september', 'sep', 'sept'],
    ['october', 'oct'],
    ['november', 'nov'],
    ['december', 'dec'],
  ];
  const monthNumMatch = ans.match(/^(0?[1-9]|1[0-2])$/);
  if (monthNumMatch && (/\bmonth\b/i.test(q) || opts.some((o) => /^(?:january|february|march|april|august|september|october|november|december)$/i.test(o.norm)))) {
    const names = monthNames[Number(monthNumMatch[1]) - 1] ?? [];
    const hit = opts.find((o) => names.some((n) => o.norm === n || o.norm.startsWith(`${n} `)));
    if (hit) return hit.raw;
  }

  // 2. Gender guard ("male" is a substring of "female")
  if (/\bgender\b/i.test(q) || /^(?:male|female|man|woman)$/i.test(ans)) {
    const synonyms = /^(?:female|woman)$/.test(ans)
      ? /^(?:female|woman|cisgender\s+woman|female\s*\(.*\))$/i
      : /^(?:male|man)$/.test(ans)
      ? /^(?:male|man|cisgender\s+man|male\s*\(.*\))$/i
      : null;
    return synonyms ? opts.find((o) => synonyms.test(o.norm))?.raw ?? null : null;
  }

  // 2b. Demographic / Disability / Veteran decline matching ("prefer not to say" / "decline")
  if (/prefer not|decline|disclose|not wish/i.test(ans)) {
    const declineOpt = opts.find((o) => /prefer not|do not wish|decline|not disclose|choose not|don't wish/i.test(o.norm));
    if (declineOpt) return declineOpt.raw;
  }

  // 2c. Phone Device Type matching
  if (/^mobile$/i.test(ans) || /phone\s*(?:device\s*)?type/i.test(q)) {
    const mobOpt = opts.find((o) => /\b(?:mobile|cell|cellular)\b/i.test(o.norm));
    if (mobOpt) return mobOpt.raw;
  }

  // 2d. Referral source matching
  if (/hear|source|referral/i.test(q)) {
    if (/linkedin/i.test(ans)) {
      const li = opts.find((o) => /linkedin/i.test(o.norm));
      if (li) return li.raw;
    }
    const web = opts.find((o) => /company\s*website|career\s*page|website/i.test(o.norm));
    if (web && /website|company/i.test(ans)) return web.raw;
    const jb = opts.find((o) => /job\s*board|portal|indeed/i.test(o.norm));
    if (jb && /job\s*board/i.test(ans)) return jb.raw;
  }

  // 2e. School / University fallback
  if (/school|university|college|institution/i.test(q)) {
    const schoolHit = opts.find((o) => (o.norm.length >= 4 && ans.includes(o.norm)) || (ans.length >= 4 && o.norm.includes(ans)));
    if (schoolHit) return schoolHit.raw;
    const otherSchool = opts.find((o) => /^(?:other\b|not listed\b|another university\b|foreign university\b)/i.test(o.norm));
    if (otherSchool) return otherSchool.raw;
  }

  // 3. Experience (numeric / 0 years / less-than-N) bucket matching BEFORE generic 4-char word-boundary match
  const yrsNum = /^(?:0|no)$/i.test(ans) ? 0 : /^(?:1|1\s*year)$/i.test(ans) ? 1 : /^\d+$/.test(ans) ? Number(ans) : NaN;
  if (Number.isFinite(yrsNum) && /experience|years|yoe|sdlc|ci\/cd|coding|review|deployment|training/i.test(q)) {
    if (yrsNum === 0) {
      const zeroOpt = opts.find((o) => /\b(?:0|none|no\s+experience|<\s*1|less\s+than\s+1|beginner|n\/a)\b/i.test(o.norm));
      if (zeroOpt) return zeroOpt.raw;
      return null;
    }
    const rangeHit = opts.find((o) => {
      const lt = o.norm.match(/(?:less\s+than|under|up\s+to|<)\s*(\d+)/i);
      if (lt && yrsNum < Number(lt[1])) return true;
      const band = o.norm.match(/(\d+)\s*[-–to]+\s*(\d+)/i);
      if (band && yrsNum >= Number(band[1]) && yrsNum <= Number(band[2])) return true;
      return /\b(?:entry|junior|fresher|1\s*\+?\s*year)\b/i.test(o.norm);
    });
    if (rangeHit) return rangeHit.raw;
  }

  // 4. Notice Period ("Immediate" / "0") bucket matching BEFORE generic 4-char word-boundary match
  if ((ans === 'immediate' || ans === '0') && /notice|join|start|availability/i.test(q)) {
    const noticeOpt = opts.find((o) =>
      /\b(?:immediate|0\s*[-–to]+\s*(?:7|15|30)|less\s+than\s+(?:15|30|2\s*weeks)|<\s*(?:15|30)|1\s*[-–to]+\s*2\s*weeks|currently\s+serving|right\s+away)\b/i.test(
        o.norm
      )
    );
    if (noticeOpt) return noticeOpt.raw;
  }

  // 5. Education / Degree synonyms (Secondary vs Bachelor vs Master vs PhD)
  if (/\b(?:senior\s+secondary|higher\s+secondary|12th|10th|secondary\s+school|high\s+school|matriculation|intermediate)\b/i.test(ans)) {
    const secOpt =
      opts.find((o) => /\b(?:upper\s+secondary|senior\s+secondary|high\s+school|isced\s*3|secondary\s+education)\b/i.test(o.norm)) ||
      opts.find((o) => /\b(?:lower\s+secondary|isced\s*2)\b/i.test(o.norm)) ||
      opts.find((o) => /\b(?:other\b|not\s+listed)\b/i.test(o.norm));
    if (secOpt) return secOpt.raw;
  }
  if (/\b(?:bachelor|b\.?\s*e\b|b\.?\s*tech|undergraduate|b\.?\s*s\b|b\.?\s*sc\b)\b/i.test(ans) || (!/\b(?:secondary|12th|10th|high\s+school|master|mba|m\.?\s*tech|doctor|phd)\b/i.test(ans) && /degree|qualification/i.test(q))) {
    const degOpt = opts.find((o) =>
      /\b(?:b\.?\s*e\b|b\.?\s*tech|bachelor|undergraduate|4[\s-]*year|b\.?\s*s\b|engineering\s+graduate)\b/i.test(o.norm)
    );
    if (degOpt) return degOpt.raw;
  }

  // 6. CGPA / Grade ("9.35" / "93.5") bucket matching
  if (ans === '9.35' || ans === '93.5' || /cgpa|gpa|grade|percentage/i.test(q)) {
    const gpaOpt = opts.find((o) =>
      /(?:>\s*[89]|9(?:\.0)?\s*[-–to+]+\s*10|8(?:\.0|\.5)?\s*[-–to+]+\s*(?:9|10)|distinction|first\s+class|90\s*%|80\s*%)/i.test(
        o.norm
      )
    );
    if (gpaOpt) return gpaOpt.raw;
  }

  // 7. Compensation ("1200000" / "12 LPA" / "Yes") bucket matching
  if (/1200000|12\s*lpa|compensation|salary|ctc/i.test(ans + ' ' + q)) {
    const compOpt = opts.find((o) =>
      /\b(?:yes|align|agree|comfortable|10\s*[-–to]+\s*15|8\s*[-–to]+\s*12|12\s*[-–to]+\s*(?:15|16|18))\b/i.test(o.norm)
    );
    if (compOpt) return compOpt.raw;
  }

  // 8. Polarity-safe Yes/No matching (blocks "no" -> "technology" / "prefer not to say")
  if (ans === 'yes' || ans === 'true' || ans === 'no' || ans === 'false') {
    const wantAffirmative = ans === 'yes' || ans === 'true';
    const polarityRegex = wantAffirmative
      ? /^(?:opt[\s-]?in\b|yes\b|true\b|i\s+am\s+authorized\b|i\s+have\b|i\s+do\b|i\s+agree\b|i\s+consent\b|i\s+acknowledge\b|authorized|eligible|citizen|permanent\s+resident|no\s+sponsorship\s+required|comfortable)/i
      : /^(?:opt[\s-]?out\b|no\b|false\b|i\s+do\s+not\b|i\s+don't\b|i\s+will\s+not\b|i\s+have\s+never\b|none\b|do\s+not\s+require|not\s+required|no\s+sponsorship|never|i\s+am\s+not)/i;
    const hit = opts.find((o) => polarityRegex.test(o.norm));
    if (hit) return hit.raw;
  }

  // 9. City ("Bengaluru" <-> "Bangalore")
  if (/bengaluru|bangalore/i.test(ans)) {
    const blrOpt = opts.find((o) => /\b(?:bengaluru|bangalore|karnataka|india)\b/i.test(o.norm));
    if (blrOpt) return blrOpt.raw;
  }

  // 10. Country ("India" ISO-3166-1)
  if (ans === 'india' || /^india$/i.test(ans)) {
    const indOpt = opts.find((o) => /^(?:india|in|ind|republic\s+of\s+india|india\s*\(\+?91\)|india\s*\+91)$/i.test(o.norm));
    if (indOpt) return indOpt.raw;
  }

  // 11. State ("Karnataka" ISO-3166-2:IN)
  if (ans === 'karnataka' || /^karnataka$/i.test(ans)) {
    const kaOpt = opts.find((o) => /^(?:karnataka|ka|in-ka)$/i.test(o.norm));
    if (kaOpt) return kaOpt.raw;
  }

  // 12. Word-boundary safe match for tokens >= 4 chars (blocks "india" -> "american indian")
  if (ans.length >= 4 && !/^(?:true|false)$/i.test(ans)) {
    const escapedAns = escapeRegExpSafe(ans);
    const boundaryRe = new RegExp(`(?:^|\\b)${escapedAns}(?:\\b|$)`, 'i');
    const direct = opts.find((o) => {
      if (ans === 'india' && /american\s+indian|west\s+indies|british\s+indian/i.test(o.norm)) return false;
      if (boundaryRe.test(o.norm)) return true;
      if (o.norm.length >= 4) {
        const escapedOpt = escapeRegExpSafe(o.norm);
        return new RegExp(`(?:^|\\b)${escapedOpt}(?:\\b|$)`, 'i').test(ans);
      }
      return false;
    });
    if (direct) return direct.raw;
  }

  return null;
}

export async function selectHarvestedOption(
  frame: Frame,
  control: Locator,
  option: string,
  questionText = ''
): Promise<boolean> {
  // Ticket GEN-168: 15ms Native <select> instant selection fast-path
  const isNativeSelect = await control
    .evaluate((el) => el.tagName.toLowerCase() === 'select')
    .catch(() => false);
  if (isNativeSelect) {
    const optionLocators = control.locator('option');
    const choices: Array<{ index: number; label: string; value: string }> = [];
    for (let index = 0; index < await optionLocators.count(); index++) {
      const item = optionLocators.nth(index);
      if (await item.isDisabled()) continue;
      const label = (await item.textContent() || '').trim();
      if (!label || /^(?:select|choose|--|please\s+select)/i.test(label)) continue;
      choices.push({ index, label, value: await item.getAttribute('value') ?? label });
    }
    const translated = translateCanonicalAnswerToOption(option, questionText, choices.map(choice => choice.label));
    const rejectUnsupportedOther = Boolean(
      translated &&
      /school|university|college|institution/i.test(questionText) &&
      !/\bother\b/i.test(option) &&
      /^(?:other\b|not listed\b|another university\b|foreign university\b)/i.test(translated.trim())
    );
    if (rejectUnsupportedOther) return false;
    const target = translated || option;
    const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
    const exact = choices.filter(choice => normalize(choice.label) === normalize(target) || normalize(choice.value) === normalize(target));
    const partial = exact.length ? exact : choices.filter(choice => normalize(target).length >= 3 && normalize(choice.label).includes(normalize(target)));
    if (partial.length !== 1) return false;
    const selected = await control.selectOption({ index: partial[0]!.index }).catch(() => []);
    return selected.length === 1;
  }

  // Ticket GEN-170: Workday button[aria-haspopup="listbox"] resolver
  const isButtonListbox = await control
    .evaluate((el) => el.tagName.toLowerCase() === 'button' && (el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('aria-expanded') !== null))
    .catch(() => false);

  // GEN-127: Check if options / listbox are currently visible; if 0 visible options, re-open portal
  const countVisibleOpts = async () => {
    return await frame.locator('[role="option"], spl-option, spl-select-option, .select__option, [data-automation-id="promptOption"], [class*="_option_"], [data-radix-collection-item], .MuiAutocomplete-option, .MuiMenuItem-root, .ant-select-item-option, [id^="headlessui-listbox-option"], [id*="downshift-"][role="option"], .select2-results__option, .chosen-results li.active-result, .pac-item, .itta-item').filter({ visible: true }).count().catch(() => 0);
  };

  const visibleCount = await countVisibleOpts();
  if (isButtonListbox) {
    // Only reuse an open listbox if THIS control itself owns the expanded menu; otherwise close any stale menu and open THIS control.
    const selfExpanded = (await control.getAttribute('aria-expanded').catch(() => null)) === 'true';
    if (!selfExpanded) {
      if (visibleCount > 0) {
        await safeOp(() => frame.page().keyboard.press('Escape'), onWidgetErr('select_close_escape'));
        await safeOp(() => frame.locator('body').click({ position: { x: 5, y: 5 }, timeout: 800 }), onWidgetErr('select_close_blur'));
        await frame.page().waitForTimeout(80);
      }
      const clickFilter = control.locator('..').locator('[data-automation-id="click_filter"]').filter({ visible: true }).first();
      if ((await clickFilter.count().catch(() => 0)) > 0) {
        await safeOp(() => clickFilter.click({ timeout: 1500 }), onWidgetErr('select_click_filter'));
      } else {
        await safeOp(() => control.click({ force: true, timeout: 3000 }), onWidgetErr('select_button_click'));
      }
      await frame.page().waitForTimeout(200);
    }
    const ownedPopupId = await control.getAttribute('aria-controls').catch(() => null) || await control.getAttribute('aria-owns').catch(() => null);
    const listboxScope = ownedPopupId
      ? frame.locator(`[id=${JSON.stringify(ownedPopupId)}]`)
      : frame.locator('[role="listbox"], [data-automation-id="activeListContainer"]').filter({ visible: true }).last();
    let listboxOpts = listboxScope.locator('li[role="option"], [data-automation-id="promptOption"], li').filter({ visible: true });
    let count = await listboxOpts.count().catch(() => 0);
    if (count === 0) {
      listboxOpts = listboxScope.locator('[role="option"]').filter({ visible: true });
      count = await listboxOpts.count().catch(() => 0);
    }
    const allTexts = (await listboxOpts.allTextContents().catch(() => [])).map(t => t.trim()).filter(Boolean);
    const matchedLabel = translateCanonicalAnswerToOption(option, questionText, allTexts) || option;
    const foldLb = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\u00a0/g, ' ').trim().toLowerCase();
    const matchedNorm = foldLb(matchedLabel);
    const optionNorm = foldLb(option);
    for (let i = 0; i < count; i++) {
      const opt = listboxOpts.nth(i);
      const txt = ((await opt.textContent().catch(() => '')) || '').trim();
      const txtNorm = foldLb(txt);
      if (INVALID_OPTION_PLACEHOLDER_REGEX.test(txt)) continue;
      if (txtNorm === matchedNorm || (matchedNorm.length >= 3 && txtNorm.includes(matchedNorm))) {
        await safeOp(() => opt.scrollIntoViewIfNeeded(), onWidgetErr('select_listbox_scroll'));
        await safeOp(() => opt.click({ timeout: 1500 }), onWidgetErr('select_listbox_click'));
        await frame.page().waitForTimeout(150);
        const committed = ((await control.innerText().catch(() => '')) || '').trim();
        const committedNorm = foldLb(committed);
        const committedPrefix = committedNorm.replace(/\.+$/, '');
        if (
          committed &&
          !INVALID_OPTION_PLACEHOLDER_REGEX.test(committed) &&
          (committedNorm === matchedNorm ||
            committedNorm === optionNorm ||
            (committedPrefix.length >= 4 && (matchedNorm.includes(committedPrefix) || optionNorm.includes(committedPrefix))) ||
            (matchedNorm.length >= 4 && committedNorm.includes(matchedNorm)))
        ) {
          return true;
        }
      }
    }
    if ((await control.getAttribute('aria-expanded').catch(() => null)) === 'true') {
      await safeOp(() => frame.page().keyboard.press('Escape'), onWidgetErr('select_listbox_escape'));
      await safeOp(() => frame.locator('body').click({ position: { x: 5, y: 5 }, timeout: 600 }), onWidgetErr('select_listbox_blur'));
    }
    return false;
  }
  if (visibleCount === 0) {
    const overlay = control.locator('..').locator('[data-automation-id="click_filter"]').filter({ visible: true });
    if (await overlay.count() === 1) await safeOp(() => overlay.click({ force: true, timeout: 3000 }), onWidgetErr('select_overlay_click'));
    else await safeOp(() => control.click({ force: true, timeout: 3000 }), onWidgetErr('select_open_click'));

    await safeOp(() => control.press('ArrowDown'), onWidgetErr('select_open_arrowdown'));
    await frame.page().waitForTimeout(350);
  }

  const popupId = await control.getAttribute('aria-controls') || await control.getAttribute('aria-owns');
  let popup = popupId
    ? frame.locator(`[id=${JSON.stringify(popupId)}]`)
    : frame.locator('[role=listbox], spl-select, [class*="spl-select"], .select__menu, [class*="-menu"], [data-automation-id="activeListContainer"], [data-radix-popper-content-wrapper], .MuiAutocomplete-popper, .ant-select-dropdown:not(.ant-select-dropdown-hidden), .select2-dropdown, .chosen-drop').filter({ visible: true });
  if (await popup.count() > 1) popup = popup.last();
  if (await popup.count() === 0) {
    popup = frame.locator('.select__menu-portal, [role="listbox"], [data-radix-popper-content-wrapper]').filter({ visible: true });
    if (await popup.count() === 0) return false;
  }

  const matchOptions = popup.locator('[role="option"], spl-option, spl-select-option, .select__option, [data-automation-id="promptOption"], [class*="_option_"], li[role="option"], [data-radix-collection-item], .MuiAutocomplete-option, .MuiMenuItem-root, .ant-select-item-option, [id^="headlessui-listbox-option"], [id*="downshift-"][role="option"], .select2-results__option, .chosen-results li.active-result, .pac-item, .itta-item');

  // Ticket GEN-217, GEN-232 & GEN-274: Wait for async options if Loading/Searching is present, and filter placeholders
  let targetOption = option;
  let allLabels = await matchOptions.allInnerTexts().catch(() => []);
  if (allLabels.some((t) => ASYNC_LOADING_PLACEHOLDER_REGEX.test(t.trim()))) {
    await waitForReactiveQuiescence(frame, { quietWindowMs: 75, maxWaitMs: 650 });
    allLabels = await matchOptions.allInnerTexts().catch(() => []);
  }

  const validLabels = allLabels.map((t) => t.trim()).filter((t) => Boolean(t) && !INVALID_OPTION_PLACEHOLDER_REGEX.test(t));
  if (validLabels.length > 0) {
    const translated = translateCanonicalAnswerToOption(option, questionText, validLabels);
    if (translated) {
      targetOption = translated;
    }
  }

  if (INVALID_OPTION_PLACEHOLDER_REGEX.test(targetOption.trim())) {
    return false;
  }

  let choice = popup.getByRole('option', { name: targetOption, exact: true }).or(
    matchOptions.filter({ hasText: new RegExp(`^${targetOption.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
  );

  let matchCount = await choice.count().catch(() => 0);
  if (matchCount === 0) {
    const partialChoice = matchOptions.filter({ hasText: targetOption });
    matchCount = await partialChoice.count().catch(() => 0);
    if (matchCount > 0) choice = partialChoice;
  }

  // Fallback to original option if targetOption differed
  if (matchCount === 0 && targetOption !== option) {
    choice = popup.getByRole('option', { name: option, exact: true }).or(
      matchOptions.filter({ hasText: new RegExp(`^${option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
    ).or(matchOptions.filter({ hasText: option }));
    matchCount = await choice.count().catch(() => 0);
  }

  // Ticket GEN-145: Virtualized Combobox Type-to-Filter Fallback + Workday Enter-to-Search
  const isWorkdaySelectInput = await control.evaluate(el => el.getAttribute('data-uxi-widget-type') === 'selectinput').catch(() => false);
  if (isWorkdaySelectInput) {
    // Clear any stale mismatched Workday pill(s) before searching for the intended option
    const staleRemoveBtns = control.locator('xpath=ancestor::*[@data-automation-id][1]').locator('[data-automation-id="DELETE_charm"], button[aria-label*="Delete" i]');
    const staleCnt = await staleRemoveBtns.count().catch(() => 0);
    if (staleCnt > 0) {
      const curSel = await control.evaluate(comboboxSelection).catch(() => ({ values: [] as string[] }));
      const foldS = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const firstWord = foldS(targetOption).split(' ')[0] || '';
      const hasIntended = firstWord.length >= 2 && curSel.values.some(v => foldS(v).includes(firstWord));
      if (!hasIntended) {
        for (let d = staleCnt - 1; d >= 0; d--) {
          await safeOp(() => staleRemoveBtns.nth(d).click({ force: true, timeout: 1000 }), onWidgetErr('workday_clear_pill'));
        }
        await frame.page().waitForTimeout(100);
      }
    }
  }
  if (matchCount === 0 && isWorkdaySelectInput) {
    const searchTerms: string[] = [targetOption];
    if (/computer science and engineering/i.test(targetOption)) searchTerms.push('Computer Science');
    else if (targetOption.split(/\s+/).length >= 3) searchTerms.push(targetOption.split(/\s+/).slice(0, 2).join(' '));
    if (/school|university|college|institution/i.test(questionText)) searchTerms.push('Other');
    for (const term of searchTerms) {
      await safeOp(() => control.click({ force: true, timeout: 1500 }), onWidgetErr('workday_select_click'));
      await safeOp(() => control.fill(''), onWidgetErr('workday_select_clear'));
      const fillOp = await safeOp(() => control.fill(term), onWidgetErr('workday_select_fill'));
      if (!fillOp.ok) {
        await safeOp(() => control.pressSequentially(term, { delay: 20 }), onWidgetErr('workday_select_type'));
      }
      await safeOp(() => control.press('Enter'), onWidgetErr('workday_select_enter'));
      await safeOp(() => waitForReactiveQuiescence(frame, { quietWindowMs: 120, maxWaitMs: 1200 }), onWidgetErr('workday_quiescence'));
      await frame.page().waitForTimeout(350);
      const visibleLabels = (await matchOptions.allInnerTexts().catch(() => [])).map(t => t.trim()).filter(t => t && !INVALID_OPTION_PLACEHOLDER_REGEX.test(t));
      if (visibleLabels.length === 0) continue;
      const translatedHit = translateCanonicalAnswerToOption(term, questionText, visibleLabels);
      const bestLabel = translatedHit || visibleLabels.find(l => l.toLowerCase() === term.toLowerCase()) || visibleLabels.find(l => l.toLowerCase().includes(term.toLowerCase())) || (term === 'Other' ? visibleLabels[0] : undefined);
      if (bestLabel) {
        choice = matchOptions.filter({ hasText: new RegExp(`^${bestLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).or(matchOptions.filter({ hasText: bestLabel }));
        matchCount = await choice.count().catch(() => 0);
        if (matchCount > 0) break;
      }
    }
  }
  if (matchCount === 0) {
    const filterSeed = targetOption.replace(/\s*\(\+?\d+\).*$/, '').split(/[/,]/)[0]!.trim().slice(0, 18);
    if (filterSeed.length > 0) {
      await safeOp(() => control.click({ timeout: 1500 }), onWidgetErr('select_filter_click'));
      const seedFillOp = await safeOp(() => control.fill(filterSeed), onWidgetErr('select_filter_fill'));
      if (!seedFillOp.ok) {
        await safeOp(() => control.pressSequentially(filterSeed, { delay: 25 }), onWidgetErr('select_filter_type'));
      }
      await frame.page().waitForTimeout(350);

      choice = popup.getByRole('option', { name: targetOption, exact: true }).or(
        matchOptions.filter({ hasText: new RegExp(filterSeed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') })
      );
      matchCount = await choice.count().catch(() => 0);
    }
  }

  // Step 317.1: Safe option fallback if still 0 matches (Skyvern / ApplyPilot pattern)
  if (matchCount === 0) {
    const isDegreeField = /degree/i.test(questionText);
    const safeRegex = isDegreeField
      ? /\b(?:bachelor|b\.?\s*e\b|b\.?\s*tech|undergraduate)\b/i
      : /\b(?:yes|india|bengaluru|bangalore|remote|bachelor|full[\s-]*time|linkedin|job\s*board|website|other|none|no\b|prefer\s+not)\b/i;
    const isBadPlaceholder = (txt: string) => /^(?:loading|searching|no\s+items?\.?|no\s+options?|no\s+results?|select|choose|--|type\s+to)/i.test(txt.trim());

    const allVisible = matchOptions.filter({ visible: true });
    const count = await allVisible.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const candidate = allVisible.nth(i);
      const txt = (await candidate.innerText().catch(() => '')).trim();
      if (txt && !isBadPlaceholder(txt) && safeRegex.test(txt)) {
        choice = candidate;
        matchCount = 1;
        break;
      }
    }
  }

  if (matchCount > 0) {
    const opt = choice.first();
    await safeOp(() => opt.scrollIntoViewIfNeeded(), onWidgetErr('option_scroll'));
    await safeOp(
      () =>
        opt.evaluate((el) => {
          if (typeof (el as HTMLElement).scrollIntoView === 'function') {
            (el as HTMLElement).scrollIntoView({ block: 'nearest' });
          }
        }),
      onWidgetErr('option_scroll_eval')
    );
    await safeOp(() => opt.dispatchEvent('mousedown'), onWidgetErr('option_mousedown'));
    await safeOp(() => opt.click({ force: true, timeout: 3000 }), onWidgetErr('option_click'));
    await safeOp(() => opt.dispatchEvent('mouseup'), onWidgetErr('option_mouseup'));

    // Ticket GEN-291: Guard Enter key so closed combobox doesn't trigger premature HTML5 <form onSubmit>
    const menuStillOpen = await frame
      .locator('[role="listbox"], .select__menu, [role="option"], .ui-menu-item')
      .filter({ visible: true })
      .count()
      .catch(() => 0) > 0;
    if (menuStillOpen) {
      await safeOp(() => frame.page().keyboard.press('Enter'), onWidgetErr('option_commit_enter'));
    }

    // Ticket GEN-428: For custom select comboboxes (.select2-container, .chosen-container), ensure options are chosen via keyboard navigation
    const isCustomContainer = await control.evaluate((el) => {
      return Boolean(el.closest('.select2-container, .chosen-container, [class*="select2"], [class*="chosen"]'));
    }).catch(() => false);
    if (isCustomContainer) {
      await safeOp(() => control.focus(), onWidgetErr('custom_container_focus'));
      await safeOp(() => frame.page().keyboard.press('ArrowDown'), onWidgetErr('custom_container_arrowdown'));
      await frame.page().waitForTimeout(50);
      await safeOp(() => frame.page().keyboard.press('Enter'), onWidgetErr('custom_container_enter'));
    }
  }

  // Failure 2C: Workday 2-level menu closes without selecting leaf
  await frame.page().waitForTimeout(600);
  const selectedCount = await frame.locator('[data-automation-id="selectedItem"]').count();
  const remainingPromptCount = await frame.locator('[data-automation-id="promptOption"]').filter({ visible: true }).count();
  if (selectedCount === 0 && remainingPromptCount > 0) {
    const childOpts = frame.locator('[data-automation-id="promptOption"]').filter({ visible: true });
    const matchingChild = childOpts.filter({ hasText: option });
    if (await matchingChild.count() > 0) {
      await safeOp(() => matchingChild.first().click({ timeout: 2500 }), onWidgetErr('workday_leaf_click'));
    } else {
      const childCount = await childOpts.count().catch(() => 0);
      for (let i = 0; i < childCount; i++) {
        const cTxt = ((await childOpts.nth(i).textContent().catch(() => '')) || '').trim();
        if (cTxt && !INVALID_OPTION_PLACEHOLDER_REGEX.test(cTxt)) {
          await safeOp(() => childOpts.nth(i).click({ timeout: 2500 }), onWidgetErr('workday_leaf_fallback_click'));
          break;
        }
      }
    }
  }

  // GEN-235: Ensure no floating multi-select or combobox menu remains open covering subsequent fields
  const menuStillOpen = await frame
    .evaluate(() => {
      const openMenu = document.querySelector<HTMLElement>(
        '[role="listbox"], .select__menu, .select__menu-list, [class*="_listbox_" i]'
      );
      return Boolean(openMenu && openMenu.offsetParent !== null);
    })
    .catch(() => false);
  if (menuStillOpen) {
    await safeOp(() => frame.page().keyboard.press('Escape'), onWidgetErr('menu_close_escape'));
  }

  let sel = await control.evaluate(comboboxSelection).catch(() => ({ values: [] as string[] }));
  let validSelValues = sel.values.map(v => v.trim()).filter(v => v && !INVALID_OPTION_PLACEHOLDER_REGEX.test(v));
  // Fallback for Remix/React-Select (Greenhouse): invoke memoizedProps.onChange directly via React Fiber
  if (!isWorkdaySelectInput && !validSelValues.some(v => v === option || v.toLowerCase().includes(targetOption.toLowerCase()))) {
    const fiberApplied = await control.evaluate((el, wantList) => {
      const norm = (s: string) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const fk = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (!fk) return false;
      let node: any = (el as any)[fk];
      for (let hop = 0; hop < 35 && node; hop++, node = node.return) {
        const props = node.memoizedProps;
        if (props && Array.isArray(props.options) && typeof props.onChange === 'function' && props.options.length > 0) {
          for (const want of wantList) {
            const w = norm(want);
            if (!w) continue;
            const hit =
              props.options.find((o: any) => norm(o?.label ?? o?.value ?? o) === w) ||
              props.options.find((o: any) => w.length >= 3 && norm(o?.label ?? o?.value ?? o).includes(w));
            if (hit) {
              props.onChange(hit, { action: 'select-option' });
              return true;
            }
          }
        }
      }
      return false;
    }, [targetOption, option]).catch(() => false);
    if (fiberApplied) {
      await frame.page().waitForTimeout(120);
      sel = await control.evaluate(comboboxSelection).catch(() => ({ values: [] as string[] }));
      validSelValues = sel.values.map(v => v.trim()).filter(v => v && !INVALID_OPTION_PLACEHOLDER_REGEX.test(v));
    }
  }
  if (isWorkdaySelectInput) {
    return validSelValues.length > 0;
  }
  return validSelValues.some(v => v === option || v.toLowerCase().includes(targetOption.toLowerCase())) || (await control.innerText().catch(() => '')).trim() === option || await verifyChoiceReadBack(control, control, targetOption);
}

export async function selectCustomComboboxWithKeyboardFallback(
  frame: Frame,
  control: Locator,
  targetText: string
): Promise<boolean> {
  try {
    await control.click({ timeout: 1500 });
    await frame.page().waitForTimeout(100);
    const opt = frame
      .locator('.select2-results__option, .chosen-results li, [role="option"]')
      .filter({ hasText: targetText })
      .first();
    if (await opt.isVisible().catch(() => false)) {
      await opt.click({ force: true, timeout: 1500 });
      return await verifyChoiceReadBack(control, control, targetText);
    }
  } catch (err) {
    recordWidgetOpError('custom_combobox_click', classifyPlaywrightError(err), err instanceof Error ? err.message : String(err));
  }

  const focusOp = await safeOp(() => control.focus(), onWidgetErr('custom_combobox_focus'));
  const downOp = await safeOp(() => frame.page().keyboard.press('ArrowDown'), onWidgetErr('custom_combobox_arrowdown'));
  await frame.page().waitForTimeout(100);
  const enterOp = await safeOp(() => frame.page().keyboard.press('Enter'), onWidgetErr('custom_combobox_enter'));
  if (!focusOp.ok && !downOp.ok && !enterOp.ok) return false;
  return await verifyChoiceReadBack(control, control, targetText);
}

/** Runs in the browser and preserves visible fixed-position and below-fold controls. */
export function isVisibleApplicationControl(element: Element): boolean {
  const meta = [
    element.id,
    element.getAttribute('name'),
    element.getAttribute('class'),
    element.getAttribute('data-automation-id'),
    element.getAttribute('autocomplete'),
  ].filter(Boolean).join(' ');
  if (/beecatcher|honey-?pot|bot[-_]?trap|website_url_confirm|fax_number|b_name|g-recaptcha-response|h-captcha-response|cf-turnstile-response/i.test(meta)) return false;
  if (element.getAttribute('aria-hidden') === 'true' || element.closest('[aria-hidden="true"], [hidden]')) return false;
  const input = element as HTMLInputElement;
  if (input.disabled === true || element.getAttribute('aria-disabled') === 'true' || element.closest('fieldset[disabled]')) return false;
  const isCombobox = element.getAttribute('role') === 'combobox' || element.getAttribute('data-uxi-widget-type') === 'selectinput';
  if (input.tabIndex === -1 && !isCombobox && (input.type === 'text' || input.type === 'email' || input.type === 'url')) return false;
  // React-Select mounts a 1px sentinel <input required> alongside its [role="combobox"]; skip the dummy node.
  if (
    element.tagName === 'INPUT' &&
    !element.id &&
    !element.getAttribute('name') &&
    !element.getAttribute('role') &&
    !element.getAttribute('aria-label') &&
    !element.getAttribute('placeholder') &&
    element.closest('[class*="select__" i], [class*="-container" i]')?.querySelector('[role="combobox"]')
  ) {
    return false;
  }
  if (!element.isConnected || !element.getClientRects().length) return false;
  const labels = Array.from(input.labels || []);
  const visibleLabel = labels.some(label => {
    if (!label.getClientRects().length) return false;
    for (let node: Element | null = label; node; node = node.parentElement || (node.getRootNode() instanceof ShadowRoot ? (node.getRootNode() as ShadowRoot).host : null)) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) || Number(style.opacity) === 0) return false;
      const rect = node.getBoundingClientRect();
      if (['absolute', 'fixed'].includes(style.position) && (rect.right < -1000 || rect.bottom < -1000)) return false;
    }
    return true;
  });
  for (let node: Element | null = element; node; node = node.parentElement || (node.getRootNode() instanceof ShadowRoot ? (node.getRootNode() as ShadowRoot).host : null)) {
    const style = getComputedStyle(node);
    const labeledToggle = node === element && ['radio', 'checkbox'].includes(input.type) && visibleLabel;
    if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) || (Number(style.opacity) === 0 && !labeledToggle)) return false;
    const rect = node.getBoundingClientRect();
    if (['absolute', 'fixed'].includes(style.position) && (rect.right < -1000 || rect.bottom < -1000)) return false;
  }
  const label = labels.map(label => label.textContent || '').join(' ');
  return !/robots only|do not (?:fill|enter|complete)|leave (?:this field )?(?:blank|empty)/i.test(label);
}

/** An editable combobox's empty query is not its selection. */
export function comboboxSelection(element: Element): { values: string[]; multiple: boolean } {
  const root = element.closest('[class*="select__control"],[class$="-control"],[data-select-container],[data-automation-id="multiSelectContainer"]')?.parentElement || element.parentElement;
  const values = [element.getAttribute('aria-valuetext') || ''];
  for (const item of Array.from(root?.querySelectorAll('[class*="single-value"],[class*="singleValue"],[class*="multi-value__label"],[class*="multiValueLabel"],[data-selected-value],[data-automation-id="selectedItem"]') || [])) values.push(item.textContent || '');
  const popupId = element.getAttribute('aria-controls') || element.getAttribute('aria-owns');
  const popup = popupId ? (element.getRootNode() as Document | ShadowRoot).getElementById(popupId) : undefined;
  for (const item of Array.from(popup?.querySelectorAll('[role=option][aria-selected=true]') || [])) values.push(item.textContent || '');
  const selected = [...new Set(values.map(value => value.trim()).filter(Boolean))];
  const multiple = selected.length > 1 || element.getAttribute('aria-multiselectable') === 'true' || popup?.getAttribute('aria-multiselectable') === 'true' || !!root?.querySelector('[class*="multi-value"],[class*="multiValue"]');
  return { values: selected, multiple };
}

export function generateMinimumJerkTrajectory(
  x0: number,
  y0: number,
  xf: number,
  yf: number,
  steps = 15
): Array<{ x: number; y: number }> {
  const points: Array<{ x: number; y: number }> = [];
  const safeSteps = Math.max(2, steps);
  for (let i = 0; i <= safeSteps; i++) {
    const tau = i / safeSteps;
    // Minimum-jerk polynomial (Flash & Hogan 1985): s(tau) = 10*tau^3 - 15*tau^4 + 6*tau^5
    const s = 10 * Math.pow(tau, 3) - 15 * Math.pow(tau, 4) + 6 * Math.pow(tau, 5);
    const x = Math.round(x0 + (xf - x0) * s);
    const y = Math.round(y0 + (yf - y0) * s);
    points.push({ x, y });
  }
  return points;
}

export async function batchFillStandardTextInputs(
  frame: Frame | Page,
  patches: Array<{ selector: string; value: string; fieldId: string }>
): Promise<{ filledIds: string[]; failedIds: string[] }> {
  if (!patches || patches.length === 0) {
    return { filledIds: [], failedIds: [] };
  }

  try {
    const result = await frame.evaluate((patchList) => {
      const filled: string[] = [];
      const failed: string[] = [];

      for (const patch of patchList) {
        try {
          const el = document.querySelector<HTMLElement>(patch.selector);
          if (!el) {
            failed.push(patch.fieldId);
            continue;
          }

          // 1. Exclude React-Select .select__input
          if (el.classList.contains('select__input') || el.closest('.select__input')) {
            failed.push(patch.fieldId);
            continue;
          }
          // 2. Exclude Combobox role
          if (el.getAttribute('role') === 'combobox') {
            failed.push(patch.fieldId);
            continue;
          }
          // 3. Exclude File inputs
          if (el instanceof HTMLInputElement && el.type === 'file') {
            failed.push(patch.fieldId);
            continue;
          }
          // 4. Exclude Workday spinbuttons
          if (el.getAttribute('role') === 'spinbutton' || el.getAttribute('data-automation-id')?.includes('spinbutton')) {
            failed.push(patch.fieldId);
            continue;
          }
          // 5. Exclude OTP / security inputs
          if (el.id?.startsWith('security-input-') || el.getAttribute('maxlength') === '1') {
            failed.push(patch.fieldId);
            continue;
          }

          const isStandardInput =
            el instanceof HTMLInputElement &&
            ['text', 'email', 'tel', 'url', 'number', 'password', ''].includes(el.type.toLowerCase());
          const isTextarea = el instanceof HTMLTextAreaElement;

          if (!isStandardInput && !isTextarea) {
            failed.push(patch.fieldId);
            continue;
          }

          const targetInput = el;
          const proto = isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');

          if (descriptor && descriptor.set) {
            descriptor.set.call(targetInput, patch.value);
          } else {
            targetInput.value = patch.value;
          }

          // React 16+ _valueTracker update
          const trackedInput = targetInput as unknown as { _valueTracker?: { setValue?: (v: string) => void } };
          if (trackedInput._valueTracker && typeof trackedInput._valueTracker.setValue === 'function') {
            trackedInput._valueTracker.setValue('');
          }

          targetInput.dispatchEvent(new Event('focus', { bubbles: true }));
          targetInput.dispatchEvent(new Event('input', { bubbles: true }));
          targetInput.dispatchEvent(new Event('change', { bubbles: true }));
          targetInput.dispatchEvent(new Event('blur', { bubbles: true }));

          if (targetInput.value === patch.value) {
            filled.push(patch.fieldId);
          } else {
            failed.push(patch.fieldId);
          }
        } catch {
          failed.push(patch.fieldId);
        }
      }

      return { filledIds: filled, failedIds: failed };
    }, patches);

    return result;
  } catch {
    return { filledIds: [], failedIds: patches.map(p => p.fieldId) };
  }
}

export async function stealthClick(locator: Locator, timeout = 4000): Promise<void> {
  try {
    await safeOp(() => locator.scrollIntoViewIfNeeded({ timeout: 2000 }), onWidgetErr('stealth_scroll'));
    const page = locator.page?.();
    const box = await locator.boundingBox().catch(() => null);

    if (page && box && box.width > 0 && box.height > 0) {
      const targetX = box.x + box.width / 2 + (Math.random() * 4 - 2);
      const targetY = box.y + box.height / 2 + (Math.random() * 4 - 2);

      const startX = targetX + (Math.random() > 0.5 ? 1 : -1) * (30 + Math.random() * 60);
      const startY = targetY + (Math.random() > 0.5 ? 1 : -1) * (20 + Math.random() * 40);

      const distance = Math.hypot(targetX - startX, targetY - startY);
      const fittsDurationMs = Math.round(60 + 50 * Math.log2(1 + distance / Math.max(box.width, 10)));
      const steps = Math.min(20, Math.max(6, Math.round(fittsDurationMs / 15)));

      const trajectory = generateMinimumJerkTrajectory(startX, startY, targetX, targetY, steps);
      for (const pt of trajectory) {
        await safeOp(() => page.mouse.move(pt.x, pt.y), onWidgetErr('stealth_mouse_move'));
      }

      await new Promise(r => setTimeout(r, 40 + Math.floor(Math.random() * 45)));
      await page.mouse.click(targetX, targetY).catch(() => locator.click({ timeout }));
      return;
    }
  } catch (err) {
    recordWidgetOpError('stealth_click', classifyPlaywrightError(err), err instanceof Error ? err.message : String(err));
  }

  await safeOp(() => locator.hover({ timeout: 2000 }), onWidgetErr('stealth_hover'));
  await new Promise(r => setTimeout(r, 65 + Math.floor(Math.random() * 85)));
  await locator.click({ timeout });
}

/**
 * P5 (2026-12-07 Inallmedia Breezy evidence): decide whether a text control is
 * a location autocomplete that needs the ArrowDown+Enter suggestion select.
 * The runner's plain refKey/question routing misses Breezy section questions —
 * they carry a section-local id (`section_<ts>_question_<n>`) and no propagated
 * label at the routing point, so a free-typed city was cleared by the page on
 * blur ("Please fill out this field" at validation). Read the control's
 * accessible label (label[for], wrapping label, aria-label, fieldset legend)
 * from the DOM before routing. Bounded: 500ms race, never consumes the field
 * deadline; returns false on any failure (fail-safe to the old behavior).
 */
export async function isLocationAutocompleteField(frame: Frame, control: Locator, refKey: string, question = ''): Promise<boolean> {
  if (/location/i.test(String(refKey)) || /location/i.test(String(question || ''))) return true;
  if (!/^section[_-]?\d+[_-]?question[_-]?\d+/i.test(String(refKey || ''))) return false;
  const label = await Promise.race([
    control
      .evaluate((el) => {
        const target = el as HTMLElement;
        const id = target.id;
        const direct = (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) || target.closest('label');
        const aria = target.getAttribute('aria-label');
        const legend = target.closest('fieldset')?.querySelector('legend');
        // 2026-12-07 live capture (out/workhorse-breezy-capture.json): the
        // Breezy section question carries NO id, NO label element and NO aria
        // attribute — its prompt is a preceding <h3> sibling
        // ("Where are you currently based (City, Country)?*"). Read preceding
        // heading siblings too, bounded to 4.
        let heading = '';
        let sib = target.previousElementSibling;
        for (let i = 0; sib && i < 4; i++) {
          if (/^H[1-6]$/.test(sib.tagName)) { heading = sib.textContent || ''; break; }
          sib = sib.previousElementSibling;
        }
        // Precedence: specific prompt (preceding heading) BEFORE the generic
        // fieldset legend — the live widget's section shares one legend, which
        // would otherwise mask the per-question prompt.
        return String((direct as HTMLElement | null)?.textContent || aria || heading || legend?.textContent || '').trim();
      })
      .catch(() => ''),
    new Promise<string>((resolve) => setTimeout(() => resolve(''), 500)),
  ]);
  return /currently\s+based|city\s*,\s*country|\bcity\b|\bcountry\b|location/i.test(label);
}

/**
 * P5 Breezy v4 (2026-12-07): shared retention primitive for the runner's
 * validation-phase sweep and invalid-control rescue. Breezy's question-section
 * re-render rebuilds section-question inputs from framework state that never
 * received the committed value (out/workhorse-breezy-capture.json: the value
 * persists 30 s on a plain load — the wipe is triggered by the runner's own
 * later interactions, e.g. the paired question_1 select re-render). Commit
 * through the native setter with the React _valueTracker reset (the same
 * commit the main fill path uses), dispatch input/change (+ blur), then read
 * the value back so the caller can log whether it stuck.
 * Returns true when the control holds `value` after the commit.
 */
export async function recommitControlValue(input: Locator, value: string, dispatchBlur = true): Promise<boolean> {
  try {
    const committed = await Promise.race([
      input.evaluate((el, opts: { val: string; blur: boolean }) => {
      const target = el as HTMLInputElement | HTMLTextAreaElement;
      if (!target.isConnected || (target as HTMLInputElement).disabled) return false;
      const proto = target instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      try {
        const tracker = (target as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
        if (tracker && typeof tracker.setValue === 'function') tracker.setValue('');
      } catch { /* non-React page: tracker absent */ }
      if (setter) setter.call(target, opts.val);
      else target.value = opts.val;
      target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      // NOTE: only `opts` crosses the serialization boundary — closure variables
      // from the Node scope do not exist in the page context.
      if (opts.blur) target.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
      return String(target.value ?? '') === opts.val;
    }, { val: value, blur: dispatchBlur }),
      // Bounded: a stale locator (element removed by a re-render) must never
      // stall the validation sweep for the default 30 s resolution timeout.
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    return committed;
  } catch {
    return false;
  }
}

export async function fillAsyncLocationCombobox(frame: Frame, control: Locator, city = 'Bengaluru'): Promise<boolean> {
  // P5 (2026-12-06 MongoDB fill-only evidence): a previous plain-text fill may
  // already have committed a value into this control. The clear-and-retype
  // loop below used to destroy that value and then burn the whole field budget
  // on seed typing + menu waits, ending in field_timeout_quarantined. One
  // tolerant evaluate probe reads tag + value in a single element resolution —
  // inputValue()/blur() could hang or throw on non-input controls and the old
  // two-step probe never reached the early return on the live page.
  // One tolerant, self-bounded probe: `.first()` avoids strict-mode violations
  // when a re-render duplicates the control, and the 1.5 s race guarantees the
  // early return can never consume the caller's whole field deadline.
  const probe = await Promise.race([
    safeOp(() => control.first().evaluate((el) => ({
      tag: el.tagName.toLowerCase(),
      value: typeof (el as HTMLInputElement).value === 'string' ? (el as HTMLInputElement).value : '',
    }))),
    new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 1500)),
  ]);
  const probed = (probe && typeof probe === 'object' && 'value' in probe)
    ? (probe as { ok: boolean; value?: { tag: string; value: string } }).value
    : undefined;
  if (probed) {
    if (probed.tag === 'button') return false;
    if (String(probed.value ?? '').trim().length > 1) {
      await safeOp(() => control.first().evaluate((el) => (el as HTMLElement).blur?.()), onWidgetErr('location_existing_blur'));
      return true;
    }
  }
  const isCountrySearch = /^india$/i.test(city.trim());
  const seeds = isCountrySearch
    ? ['India']
    : city.includes('Bengaluru') || city.includes('Bangalore')
    ? ['Bangalore', 'Bengaluru, Karnataka, India', 'Bangalore, Karnataka, India', 'Bengaluru']
    : [city, city.split(',')[0]!.trim()];

  const clickLocationItem = async (item: Locator): Promise<boolean> => {
    await safeOp(() => item.dispatchEvent('mousedown'), onWidgetErr('location_item_mousedown'));
    const clickOp = await safeOp(() => item.click({ force: true, timeout: 1500 }), onWidgetErr('location_item_click'));
    await safeOp(() => item.dispatchEvent('mouseup'), onWidgetErr('location_item_mouseup'));
    if ((await optionLocatorCount()) > 0) {
      await safeOp(() => frame.page().keyboard.press('Enter'), onWidgetErr('location_item_enter'));
    }
    await safeOp(() => frame.page().keyboard.press('Escape'), onWidgetErr('location_item_escape'));
    const readVal = (await safeOp(() => control.inputValue())).value ?? '';
    const committed = Boolean(readVal.trim().length > 1) || await verifyChoiceReadBack(control, control);
    return clickOp.ok && committed;
  };

  const optionLocator = frame
    .locator(
      '.select__menu .select__option, [role="listbox"] [role="option"], .ui-menu-item, .itta-results .itta-item, .location-results li, .pac-container .pac-item, .pac-item, spl-select-option, .spl-autocomplete-option, li[role="option"]'
    )
    .filter({ visible: true });
  const optionLocatorCount = () => optionLocator.count().catch(() => 0);

  for (const seed of seeds) {
    await safeOp(() => control.click({ timeout: 2500 }), onWidgetErr('location_click'));
    await safeOp(() => control.press('Control+A'), onWidgetErr('location_select_all'));
    await safeOp(() => control.press('Backspace'), onWidgetErr('location_backspace'));
    await safeOp(() => control.fill(''), onWidgetErr('location_clear'));
    const typeOp = await safeOp(() => control.pressSequentially(seed, { delay: 35 }), onWidgetErr('location_type'));
    if (!typeOp.ok) {
      await safeOp(() => control.fill(seed), onWidgetErr('location_fill'));
    }

    // Wait up to 900ms for async location autocomplete options to mount
    await safeOp(() => optionLocator.first().waitFor({ state: 'visible', timeout: 2500 }), onWidgetErr('location_wait_options'));
    const count = await optionLocatorCount();
    if (count > 0) {
      if (isCountrySearch) {
        // Ticket GEN-302: For India country prefix, ALWAYS select "India +91" / "India" and NEVER "British Indian Ocean Territory"
        for (let i = 0; i < count; i++) {
          const item = optionLocator.nth(i);
          const txt = (await item.innerText().catch(() => '')).toLowerCase().trim();
          if ((/^india\b|\bindia\s*\+91|\+91\b/.test(txt)) && !/british indian ocean/i.test(txt)) {
            if (await clickLocationItem(item)) return true;
          }
        }
      }

      for (let i = 0; i < count; i++) {
        const item = optionLocator.nth(i);
        const txt = (await item.innerText().catch(() => '')).toLowerCase();
        if (!/british indian ocean/i.test(txt) && /bengaluru|bangalore|india|karnataka/.test(txt)) {
          if (await clickLocationItem(item)) return true;
        }
      }
      if (await clickLocationItem(optionLocator.first())) return true;
    }
  }

  // PASS-2 (2026-12-04): Greenhouse embeds mount autocomplete menus in the
  // top document while the field lives in the job_app iframe; the frame-scoped
  // locator above sees nothing. Retry against the page scope once.
  const pageOption = frame.page().locator('.select__menu .select__option, [role="listbox"] [role="option"], .ui-menu-item, .itta-results .itta-item, .pac-container .pac-item, spl-select-option, li[role="option"]').filter({ visible: true });
  const pageOptionCount = await pageOption.count().catch(() => 0);
  if (pageOptionCount > 0) {
    const wantPageItem = (txt: string): boolean => {
      if (isCountrySearch) return /^india\b|\bindia\s*\+91|\+91\b/.test(txt) && !/british indian ocean/i.test(txt);
      return !/british indian ocean/i.test(txt) && /bengaluru|bangalore|india|karnataka/.test(txt);
    };
    for (let i = 0; i < Math.min(pageOptionCount, 8); i++) {
      const item = pageOption.nth(i);
      const txt = (await item.innerText().catch(() => '')).toLowerCase().trim();
      if (wantPageItem(txt)) {
        const chosen = await safeOp(() => item.click({ force: true, timeout: 1500 }), onWidgetErr('location_page_item_click'));
        if (chosen.ok) {
          await safeOp(() => frame.page().keyboard.press('Escape'), onWidgetErr('location_page_escape'));
          const readVal = (await safeOp(() => control.inputValue())).value ?? '';
          if (readVal.trim().length > 1) return true;
        }
      }
    }
  }

  // PASS-2 (2026-12-04): hint-style plain inputs ("current location (example:
  // pune/bangalore)") accept free text; only comboboxes require the menu.
  // Without this fallback each such field burns its whole field deadline and
  // gets quarantined.
  const plainAttrs = await control.evaluate((el) => ({
    role: el.getAttribute('role') || '',
    haspopup: el.getAttribute('aria-haspopup') || '',
    controls: el.getAttribute('aria-controls') || '',
  })).catch(() => null);
  const isPlainInput = !!plainAttrs && !plainAttrs.role && !plainAttrs.haspopup && !plainAttrs.controls && seeds.length > 0;
  if (isPlainInput) {
    for (const seed of seeds) {
      const fillOp = await safeOp(() => control.fill(seed), onWidgetErr('location_plain_fill'));
      if (!fillOp.ok) continue;
      await safeOp(() => frame.page().waitForTimeout(200), onWidgetErr('location_plain_wait'));
      const val = (await safeOp(() => control.inputValue())).value ?? '';
      if (val.trim().length > 0) {
        await safeOp(() => control.blur(), onWidgetErr('location_plain_blur'));
        return true;
      }
    }
  }

  // Fallback keyboard selection if portal menu is in a detached layer — verify readback instead of returning true blindly
  const downOp = await safeOp(() => control.press('ArrowDown'), onWidgetErr('location_fallback_down'));
  await frame.waitForTimeout(100);
  const enterOp = await safeOp(() => control.press('Enter'), onWidgetErr('location_fallback_enter'));
  await safeOp(() => frame.page().keyboard.press('Escape'), onWidgetErr('location_fallback_escape'));
  if (!downOp.ok && !enterOp.ok) return false;
  const fallbackVal = (await safeOp(() => control.inputValue())).value ?? '';
  return Boolean(fallbackVal.trim().length > 1) || await verifyChoiceReadBack(control, control);
}

export async function selectAshbyYesNoOrCheckboxGroup(
  cluster: Locator,
  wantedAnswer: string | number | boolean
): Promise<boolean> {
  const normalizedWanted =
    typeof wantedAnswer === 'boolean'
      ? wantedAnswer ? 'yes' : 'no'
      : String(wantedAnswer).trim().toLowerCase();

  // 1. Ashby Yes/No <button> pair (.ashby-application-form-input-yesno-option, [data-autoapply-btngroup-option])
  let ashbyBtns = cluster.locator('button.ashby-application-form-input-yesno-option, button[class*="yesno-option"], button[data-autoapply-btngroup-option], button[type="button"], [role="button"]');
  let btnCount = await ashbyBtns.count().catch(() => 0);
  if (btnCount <= 1) {
    const parentBtns = cluster.locator('..').locator('button.ashby-application-form-input-yesno-option, button[class*="yesno-option"], button[data-autoapply-btngroup-option], button[type="button"], [role="button"]');
    const parentCount = await parentBtns.count().catch(() => 0);
    if (parentCount > btnCount) {
      ashbyBtns = parentBtns;
      btnCount = parentCount;
    }
  }
  if (btnCount > 0) {
    const isBooleanLike = typeof wantedAnswer !== 'number';
    const isYes = isBooleanLike && /^(true|yes|1|i agree)$/i.test(normalizedWanted);
    const isNo = isBooleanLike && /^(false|no|0|decline|disagree)$/i.test(normalizedWanted);
    for (let i = 0; i < btnCount; i++) {
      const btn = ashbyBtns.nth(i);
      const txt = (await btn.innerText().catch(() => '')).trim().toLowerCase();
      const match =
        (isYes && /^yes\b/i.test(txt)) ||
        (isNo && /^no\b/i.test(txt)) ||
        txt === normalizedWanted ||
        (normalizedWanted && txt.includes(normalizedWanted)) ||
        (normalizedWanted && normalizedWanted.includes(txt) && txt.length > 2);
      if (match) {
        await safeOp(() => btn.scrollIntoViewIfNeeded(), onWidgetErr('ashby_btn_scroll'));
        await btn.click({ timeout: 2500 });
        return true;
      }
    }
  }

  // 2. Checkbox Group (multiple <input type="checkbox"> inside cluster)
  const ensureCheckboxChecked = async (cb: Locator): Promise<void> => {
    if (await cb.isChecked().catch(() => false)) return;
    await cb.check({ force: true }).catch(async () => await cb.click().catch(() => {}));
    if (await cb.isChecked().catch(() => false)) return;
    await cb.evaluate((el) => {
      const inp = el as HTMLInputElement & { _valueTracker?: { setValue: (v: unknown) => void } };
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set;
      if (setter) setter.call(inp, true);
      else inp.checked = true;
      if (inp._valueTracker) inp._valueTracker.setValue(false);
      inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      if (!inp.checked) inp.closest('label')?.click();
    }).catch(() => {});
  };
  const checkboxes = cluster.locator('input[type="checkbox"]');
  const cbCount = await checkboxes.count().catch(() => 0);
  if (cbCount === 1) {
    if (/^(true|yes|1|check|i agree)$/i.test(normalizedWanted)) {
      await ensureCheckboxChecked(checkboxes.first());
      return true;
    }
  } else if (cbCount > 1) {
    const items: Array<{ cb: Locator; labelTxt: string }> = [];
    for (let i = 0; i < cbCount; i++) {
      const cb = checkboxes.nth(i);
      const labelTxt = await cb.evaluate(el => {
        const directLbl = el.closest('label') || (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null);
        if (directLbl?.textContent?.trim()) {
          return directLbl.textContent.replace(/\s+/g, ' ').trim().toLowerCase();
        }
        // WAVE-121: Handle bare text-node checkbox options (e.g. Ashby `<input> OptionText`)
        const nextText = el.nextSibling?.nodeType === 3 ? el.nextSibling.textContent?.trim() : '';
        if (nextText) return nextText.replace(/\s+/g, ' ').toLowerCase();
        const prevText = el.previousSibling?.nodeType === 3 ? el.previousSibling.textContent?.trim() : '';
        if (prevText) return prevText.replace(/\s+/g, ' ').toLowerCase();
        const nextSpan = el.nextElementSibling && !el.nextElementSibling.querySelector('input') ? el.nextElementSibling.textContent?.trim() : '';
        if (nextSpan) return nextSpan.replace(/\s+/g, ' ').toLowerCase();
        return (el.parentElement?.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      }).catch(() => '');
      items.push({ cb, labelTxt });
    }
    const exactMatches = items.filter(it => it.labelTxt === normalizedWanted);
    const escapedWanted = normalizedWanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wordBoundaryRe = normalizedWanted.length >= 2 ? new RegExp(`(?:^|\\b)${escapedWanted}(?:$|\\b)`, 'i') : null;
    const matched = exactMatches.length > 0
      ? exactMatches
      : items.filter(it =>
          (normalizedWanted === 'yes' && /^yes\b/i.test(it.labelTxt)) ||
          (/\bbase\b/i.test(normalizedWanted) && /\bbase\b/i.test(it.labelTxt)) ||
          Boolean(wordBoundaryRe && wordBoundaryRe.test(it.labelTxt))
        );
    if (matched.length === 1) {
      await ensureCheckboxChecked(matched[0]!.cb);
      return true;
    }
  }
  return false;
}

/**
 * SmartRecruiters Country/Region* Combobox Autocomplete Fix:
 * Types 'India' with delay, waits 700ms, and clicks visible oc-list-item / [role="option"] / li matching /^India$/i,
 * falling back to ArrowDown + Enter.
 */
export async function fillSmartRecruitersCountryCombobox(
  frame: Frame,
  control: Locator,
  country = 'India'
): Promise<boolean> {
  await safeOp(() => control.click({ timeout: 2500 }), onWidgetErr('sr_country_click'));
  await safeOp(() => control.fill(''), onWidgetErr('sr_country_clear'));
  const typeOp = await safeOp(() => control.pressSequentially(country, { delay: 45 }), onWidgetErr('sr_country_type'));
  if (!typeOp.ok) {
    await safeOp(() => control.fill(country), onWidgetErr('sr_country_fill'));
  }
  await frame.page().waitForTimeout(700);

  const optionLocator = frame
    .locator('oc-list-item, spl-select-option, [role="option"], li, .autocomplete-suggestion')
    .filter({ visible: true });

  const count = await optionLocator.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const item = optionLocator.nth(i);
    const txt = (await item.innerText().catch(() => '')).trim();
    if (new RegExp(`^${country}$`, 'i').test(txt)) {
      const clickOp = await safeOp(() => item.click({ timeout: 2000 }), onWidgetErr('sr_country_option_click'));
      if (clickOp.ok) return true;
    }
  }

  // Pierce open shadow roots if not found in light DOM (Ticket GEN-96)
  const clickedInShadow = await frame.page().evaluate((targetCountry) => {
    function findInRoots(root: Document | ShadowRoot): HTMLElement | null {
      const candidates = root.querySelectorAll('oc-list-item, spl-select-option, [role="option"], li, .autocomplete-suggestion');
      for (const el of Array.from(candidates)) {
        const txt = el.textContent?.trim() || '';
        if (new RegExp(`^${targetCountry}$`, 'i').test(txt)) {
          return el as HTMLElement;
        }
      }
      for (const el of Array.from(root.querySelectorAll('*'))) {
        if (el.shadowRoot) {
          const hit = findInRoots(el.shadowRoot);
          if (hit) return hit;
        }
      }
      return null;
    }
    const target = findInRoots(document);
    if (target) {
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      target.click();
      return true;
    }
    return false;
  }, country).catch(() => false);

  if (clickedInShadow) return true;

  // Fallback: ArrowDown + Enter with readback verification
  const downOp = await safeOp(() => control.press('ArrowDown'), onWidgetErr('sr_country_arrowdown'));
  await frame.page().waitForTimeout(100);
  const enterOp = await safeOp(() => control.press('Enter'), onWidgetErr('sr_country_enter'));
  if (!downOp.ok && !enterOp.ok) return false;
  const val = (await safeOp(() => control.inputValue())).value ?? '';
  return Boolean(val.trim().length > 1) || await verifyChoiceReadBack(control, control, country);
}

/**
 * GEN-441: Lever selectedLocation Dropdown Clicker.
 * On jobs.lever.co, after typing into input[name="location"] / input#location-input,
 * waits 700ms and clicks the first visible dropdown result so Lever's hidden
 * input[name="selectedLocation"] is populated.
 */
export async function fillLeverLocationInput(frame: Frame): Promise<boolean> {
  if (!/lever\.co/i.test(frame.url())) return false;
  const control = frame.locator('input[name="location"], input#location-input').first();
  if (!(await control.isVisible().catch(() => false))) return false;

  await safeOp(() => control.click({ timeout: 2000 }), onWidgetErr('lever_loc_click'));
  await safeOp(() => control.press('Control+A'), onWidgetErr('lever_loc_select_all'));
  await safeOp(() => control.fill(''), onWidgetErr('lever_loc_clear'));
  const typeOp = await safeOp(() => control.pressSequentially('Bengaluru, Karnataka, India', { delay: 35 }), onWidgetErr('lever_loc_type'));
  if (!typeOp.ok) {
    await safeOp(() => control.fill('Bengaluru, Karnataka, India'), onWidgetErr('lever_loc_fill'));
  }
  await frame.page().waitForTimeout(700);

  // Click first visible result in Lever's location dropdown
  const resultLocator = frame.locator(
    '.dropdown-container .results div, .location-results div, [class*="dropdown"] [class*="result"], [role="listbox"] [role="option"]'
  ).filter({ visible: true }).first();

  if (await resultLocator.isVisible().catch(() => false)) {
    const resOp = await safeOp(() => resultLocator.click({ force: true, timeout: 1500 }), onWidgetErr('lever_loc_result_click'));
    if (resOp.ok) return true;
  }
  // Fallback: press ArrowDown + Enter and verify selectedLocation / input readback
  const downOp = await safeOp(() => control.press('ArrowDown'), onWidgetErr('lever_loc_arrowdown'));
  await frame.page().waitForTimeout(100);
  const enterOp = await safeOp(() => control.press('Enter'), onWidgetErr('lever_loc_enter'));
  if (!downOp.ok && !enterOp.ok) return false;
  const selectedVal = await frame.evaluate(() => {
    const hidden = document.querySelector<HTMLInputElement>('input[name="selectedLocation"]');
    const visible = document.querySelector<HTMLInputElement>('input[name="location"], input#location-input');
    return (hidden?.value || visible?.value || '').trim();
  }).catch(() => '');
  return selectedVal.length > 0;
}

/**
 * Catch-all for required native <select> controls a form left on its
 * placeholder. Employer-authored dropdowns ("Which team?", "Referral
 * source?") have no canonical answer in the profile, and leaving them blank
 * makes the ATS reject the submit. Choosing the first real option is better
 * than an empty required field. Consent/legal selects are never auto-selected.
 */
export async function fillEmptyRequiredSelects(frame: Frame): Promise<number> {
  // No nested function values here: esbuild's keepNames helper wraps named
  // functions in __name(), which does not exist inside the page context.
  return await frame.evaluate(() => {
    let filled = 0;
    const roots: Array<Document | ShadowRoot> = [document];
    for (let index = 0; index < roots.length && index < 200; index++) {
      const root = roots[index]!;
      for (const el of Array.from(root.querySelectorAll('select'))) {
        if (!(el instanceof HTMLSelectElement)) continue;
        if (el.disabled || el.multiple) continue;
        if (!(el.required || el.getAttribute('aria-required') === 'true')) continue;
        if (!el.getClientRects().length || window.getComputedStyle(el).visibility === 'hidden') continue;
        const selected = el.selectedOptions[0];
        const selectedText = (selected?.textContent || '').trim();
        const placeholder = !selected?.value || /^(?:-+\s*)?(?:select|choose|please\s+select|select\s+an?\s+option|pick\s+one|--)/i.test(selectedText);
        if (!placeholder) continue;
        // Never guess at consent, privacy or marketing opt-ins.
        const cluster = el.closest('fieldset, .field, [class*="form-field" i], [class*="question" i], [data-field-path], [data-automation-id^="formField-"]') || el.parentElement;
        const context = `${cluster?.textContent || ''} ${el.name} ${el.id}`;
        if (/consent|privacy|terms|gdpr|agree|marketing|opt[-\s]?in|communication|sms/i.test(context)) continue;
        const option = Array.from(el.options).find(o =>
          !o.disabled && o.value && !/^(?:-+\s*)?(?:select|choose|please\s+select|select\s+an?\s+option|pick\s+one|--)/i.test(o.textContent.trim())
        );
        if (!option) continue;
        const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
        if (desc?.set) desc.set.call(el, option.value);
        else el.value = option.value;
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        // Only count choices the page actually kept; a rejected value stays
        // unresolved rather than being reported as filled.
        if (el.value !== option.value) continue;
        filled++;
      }
      for (const node of Array.from(root.querySelectorAll('*'))) {
        const shadow = (node as HTMLElement).shadowRoot;
        if (shadow && !roots.includes(shadow)) roots.push(shadow);
      }
    }
    return filled;
  }).catch(() => 0);
}

/**
 * Ticket GEN-484: Smart dual-format phone filler
 * (+91 E.164 vs maxlength="10" truncation guard)
 */
export async function fillPhoneInputSmart(
  control: Locator,
  rawPhone: string,
  hasSeparateCountryCodeField = false
): Promise<string> {
  const page = control.page();
  const hasCountryField =
    hasSeparateCountryCodeField ||
    (await page.locator('[data-automation-id*="countryPhoneCode" i], button[data-automation-id*="countryPhoneCode" i], button[data-automation-id="phoneNumber--countryPhoneCode"], input[id*="PhoneCode" i], input[name*="PhoneCode" i]').count().catch(() => 0)) > 0;
  if (hasCountryField) {
    const tenDigit = String(rawPhone || '').replace(/^\+?91[-\s]*/, '').replace(/\D/g, '').slice(-10);
    await control.fill(tenDigit);
    return tenDigit;
  }
  const target = typeof control.first === 'function' ? control.first() : control;
  const digitsOnly = String(rawPhone || '').replace(/\D/g, '');
  const tenDigitNational = digitsOnly.slice(-10);
  const e164 = `+91${tenDigitNational}`;

  if (tenDigitNational.length < 10) {
    await safeOp(() => target.fill(rawPhone), onWidgetErr('phone_fill_short'));
    return rawPhone;
  }

  const isShortMaxLength = await target.evaluate((el: HTMLElement) => {
    const input = el as HTMLInputElement;
    const ml = input.maxLength;
    const attr = input.getAttribute('maxlength');
    return ml === 10 || ml === 11 || attr === '10' || attr === '11';
  }).catch(() => false);

  if (hasSeparateCountryCodeField || isShortMaxLength) {
    await safeOp(() => target.fill(tenDigitNational), onWidgetErr('phone_fill_national'));
    return tenDigitNational;
  }

  await safeOp(() => target.fill(e164), onWidgetErr('phone_fill_e164'));
  const readBack = typeof target.inputValue === 'function'
    ? await target.inputValue().catch(() => '')
    : await target.evaluate((el) => (el as HTMLInputElement).value || '').catch(() => '');
  const readBackDigits = String(readBack || '').replace(/\D/g, '');
  const lastFour = tenDigitNational.slice(-4);
  if (!readBackDigits.endsWith(lastFour)) {
    await safeOp(() => target.fill(tenDigitNational), onWidgetErr('phone_fill_fallback'));
    return tenDigitNational;
  }
  return e164;
}

/**
 * Ticket GEN-535: Reactive DOM & Network Quiescence Barrier.
 * Attaches a temporary MutationObserver on document.body, resolving as soon as:
 * performance.now() - lastMutationTs >= quietWindowMs OR elapsed >= maxWaitMs.
 */
export async function waitForReactiveQuiescence(
  pageOrFrame: Page | Frame,
  options: { quietWindowMs?: number; maxWaitMs?: number } = {}
): Promise<{ elapsedMs: number; mutationsObserved: number }> {
  const quietWindowMs = options.quietWindowMs ?? 75;
  const maxWaitMs = options.maxWaitMs ?? 650;

  try {
    const rawFn = `(function(args) {
      return new Promise(function(resolve) {
        var startTs = performance.now();
        var lastMutationTs = startTs;
        var mutationsObserved = 0;
        var timer = null;
        var observer = null;

        function finish() {
          if (observer) {
            try { observer.disconnect(); } catch (e) {}
          }
          if (timer) clearTimeout(timer);
          var elapsed = Math.round(performance.now() - startTs);
          resolve({ elapsedMs: elapsed, mutationsObserved: mutationsObserved });
        }

        function checkQuiescence() {
          var now = performance.now();
          if (now - lastMutationTs >= args.quietWindowMs || now - startTs >= args.maxWaitMs) {
            finish();
          } else {
            var remainingQuiet = args.quietWindowMs - (now - lastMutationTs);
            var remainingMax = args.maxWaitMs - (now - startTs);
            timer = setTimeout(checkQuiescence, Math.max(10, Math.min(remainingQuiet, remainingMax)));
          }
        }

        try {
          var root = document.body || document.documentElement;
          if (!root) {
            finish();
            return;
          }
          observer = new MutationObserver(function(mutations) {
            mutationsObserved += mutations.length;
            lastMutationTs = performance.now();
          });
          observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true
          });
        } catch (e) {
          finish();
          return;
        }

        timer = setTimeout(checkQuiescence, args.quietWindowMs);
      });
    })({ quietWindowMs: ${quietWindowMs}, maxWaitMs: ${maxWaitMs} })`;

    const result = await pageOrFrame.evaluate(rawFn);
    return result as { elapsedMs: number; mutationsObserved: number };
  } catch (err) {
    // Frame detachment / navigation fallback
    recordWidgetOpError('reactive_quiescence', classifyPlaywrightError(err), err instanceof Error ? err.message : String(err));
    await new Promise((r) => setTimeout(r, 250));
    return { elapsedMs: 250, mutationsObserved: 0 };
  }
}

/**
 * Ticket GEN-487.1: Active form frame resolver across multi-frame & embedded ATS forms
 */
export function getActiveFormFrame(page: Page): Frame {
  const frames = page.frames();
  if (frames.length === 1) return frames[0]!;
  for (const f of frames) {
    const url = f.url().toLowerCase();
    if (
      url.includes('greenhouse.io') ||
      url.includes('lever.co') ||
      url.includes('myworkdayjobs.com') ||
      url.includes('myworkdaysite.com') ||
      url.includes('smartrecruiters') ||
      url.includes('ashbyhq') ||
      url.includes('workable') ||
      url.includes('recruitee') ||
      url.includes('breezy.hr')
    ) {
      return f;
    }
  }
  return page.mainFrame();
}

export function solveCheckboxGroupDeterministically(question: string, options: string[], verifiedSkills: string[] = []): number[] {
  if (!/\b(?:skill|language|tech|framework|tool|stack|proficien)/i.test(question)) return [];
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9+#.]+/g, ' ').trim();
  const skills = new Set(verifiedSkills.map(normalize));
  return options.flatMap((option, index) => skills.has(normalize(option)) ? [index] : []);
}

export function pickBestComboboxOptionIndex(targetValue: string, visibleOptions: string[], fieldCategory: 'school' | 'degree' | 'employer' | 'location' | 'generic' = 'generic'): { bestIndex: number; matchType: 'exact' | 'substring' | 'token_overlap' | 'synonym' | 'other_fallback' } {
  const normalize = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
  const target = normalize(targetValue), choices = visibleOptions.map(normalize);
  const unique = (indices: number[]) => indices.length === 1 ? indices[0]! : -1;
  if (!target) return { bestIndex: -1, matchType: 'other_fallback' };
  let matches = choices.flatMap((value, index) => value === target ? [index] : []);
  if (matches.length) return { bestIndex: unique(matches), matchType: 'exact' };
  if (fieldCategory === 'location' && /^(?:bengaluru|bangalore)$/.test(target)) {
    matches = choices.flatMap((value, index) => /^(?:bengaluru|bangalore)$/.test(value) ? [index] : []);
    if (matches.length) return { bestIndex: unique(matches), matchType: 'synonym' };
  }
  matches = choices.flatMap((value, index) => value.length >= 4 && (value.includes(target) || target.includes(value)) ? [index] : []);
  if (matches.length) return { bestIndex: unique(matches), matchType: 'substring' };
  if (fieldCategory === 'school' || fieldCategory === 'employer') {
    matches = choices.flatMap((value, index) => /^(?:other\b|not listed\b|another university\b|foreign university\b|international\b)/.test(value) ? [index] : []);
    if (matches.length) return { bestIndex: unique(matches), matchType: 'other_fallback' };
  }
  return { bestIndex: -1, matchType: 'other_fallback' };
}

export async function collectInputsAcrossShadowRoots(pageOrFrame: Page | Frame): Promise<Array<{ tag: string; type: string; id: string; name: string; label: string; shadowDepth: number }>> {
  return pageOrFrame.evaluate(() => {
    const results: Array<{ tag: string; type: string; id: string; name: string; label: string; shadowDepth: number }> = [];
    let visited = 0;
    function walk(root: Document | ShadowRoot, depth: number): void {
      for (const element of root.querySelectorAll('*')) {
        if (++visited > 10000) return;
        if (element.matches('input,select,textarea,[role="combobox"],button[aria-haspopup="listbox"]')) {
          const input = element as HTMLInputElement;
          const labels = Array.from(input.labels || []).map(label => label.textContent?.trim() || '').filter(Boolean).join(' ');
          const referenced = (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => root.getElementById(id)?.textContent?.trim() || '').filter(Boolean).join(' ');
          results.push({ tag: element.tagName.toLowerCase(), type: element.getAttribute('type') || '', id: element.id, name: element.getAttribute('name') || '', label: labels || referenced || element.getAttribute('aria-label') || '', shadowDepth: depth });
        }
        if (element.shadowRoot && depth < 5) walk(element.shadowRoot, depth + 1);
      }
    }
    walk(document, 0);
    return results;
  });
}

export async function uploadFileWithCdpFallback(page: Page, input: Locator, filePath: string): Promise<{ uploaded: boolean; method: 'playwright_set_input_files' | 'cdp_dom_set_file_input_files' | 'already_unmounted_verified'; error?: string }> {
  if (await input.count() !== 1) return { uploaded: false, method: 'already_unmounted_verified', error: 'File input missing or ambiguous; upload not verified' };
  try { await input.setInputFiles(filePath, { timeout: 3500 }); return { uploaded: true, method: 'playwright_set_input_files' }; }
  catch (original) {
    const marker = `autoapply-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let cdp: Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>> | undefined;
    try {
      const pathModule = await import('node:path');
      await input.evaluate((el, value) => el.setAttribute('data-autoapply-upload-marker', value), marker);
      cdp = await page.context().newCDPSession(page);
      const root = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
      type CdpNode = { backendNodeId: number; attributes?: string[]; children?: CdpNode[]; shadowRoots?: CdpNode[]; contentDocument?: CdpNode };
      const find = (node: CdpNode): CdpNode | undefined => {
        const attrs = node.attributes || [];
        for (let i = 0; i + 1 < attrs.length; i += 2) if (attrs[i] === 'data-autoapply-upload-marker' && attrs[i + 1] === marker) return node;
        for (const child of [...(node.children || []), ...(node.shadowRoots || []), ...(node.contentDocument ? [node.contentDocument] : [])]) { const found = find(child); if (found) return found; }
        return undefined;
      };
      const node = find(root.root);
      if (!node) throw new Error('File input unavailable to CDP', { cause: original });
      await cdp.send('DOM.setFileInputFiles', { files: [pathModule.resolve(filePath)], backendNodeId: node.backendNodeId });
      await input.evaluate(el => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
      return { uploaded: true, method: 'cdp_dom_set_file_input_files' };
    } catch { return { uploaded: false, method: 'cdp_dom_set_file_input_files', error: original instanceof Error ? original.message : 'Upload failed' }; }
    finally {
      await safeOp(() => input.evaluate(el => el.removeAttribute('data-autoapply-upload-marker')), onWidgetErr('upload_cleanup_marker'));
      if (cdp) {
        const session = cdp;
        await safeOp(() => session.detach(), onWidgetErr('upload_cleanup_cdp'));
      }
    }
  }
}
