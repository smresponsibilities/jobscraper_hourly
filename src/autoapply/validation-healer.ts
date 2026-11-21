import type { Page, Frame } from 'patchright';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { extractWorkdayTenantKey, recordWorkdayTenantQuirk } from './workday-tenant-registry.js';
import { isAuthorizedConsentCheckbox } from './answers.js';
import { loadProfile } from './profile.js';

export interface ServerResponseRecord {
  url: string;
  status: number;
  body: any;
}

export interface HealedServerValidationResult {
  healedCount: number;
  healedFields: string[];
}

export async function auditEmptyRequiredFieldsInDom(pageOrFrame: Page | Frame, throwOnError = false): Promise<Array<{
  selector: string; tagName: string; inputType: string; label: string;
}>> {
  // A source string keeps nested browser functions self-contained under tsx/esbuild.
  return pageOrFrame.evaluate<Array<{ selector: string; tagName: string; inputType: string; label: string }>>(String.raw`(() => {
    const result = [];
    let visited = 0;
    const walk = (root, depth) => {
      for (const el of root.querySelectorAll('*')) {
        if (++visited > 10000) return;
        if (el.shadowRoot && depth < 5) walk(el.shadowRoot, depth + 1);
        if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) continue;
        if (!(el.required || el.getAttribute('aria-required') === 'true') || el.disabled || !el.getClientRects().length) continue;
        if (el instanceof HTMLInputElement && /\brequiredInput\b/.test(el.className || '') && !el.name && !el.id) continue;
        if (el instanceof HTMLInputElement && (el.type === 'hidden' || el.maxLength === 1 || el.autocomplete === 'one-time-code' || /^security-input-/i.test(el.id))) continue;
        if (el instanceof HTMLInputElement && el.type === 'radio' && el.name) {
          const group = root.querySelectorAll('input[type="radio"][name="' + CSS.escape(el.name) + '"]');
          if (Array.from(group).some(radio => radio.checked)) continue;
        } else if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
          if (el.checked) continue;
        } else if (el instanceof HTMLInputElement && el.type === 'file') {
          if (el.files?.length) continue;
        } else if (el.value.trim()) continue;
        const select = el.closest('.select__control, [class*="select__control"], [class*="select-container"], [class*="selectContainer"]');
        if (select?.querySelector('.select__single-value, .select__multi-value, [class*="singleValue"], [class*="multiValue"]')) continue;
        const parts = [];
        let current = el;
        while (current) {
          const parent = current.parentElement;
          const index = parent ? Array.from(parent.children).indexOf(current) + 1 : 1;
          parts.unshift(current.tagName.toLowerCase() + ':nth-child(' + index + ')');
          current = parent;
        }
        const label = Array.from(el.labels || []).map(item => item.textContent?.trim() || '').filter(Boolean).join(' ') ||
          (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => root.querySelector('#' + CSS.escape(id))?.textContent?.trim() || '').filter(Boolean).join(' ') ||
          el.getAttribute('aria-label') || el.getAttribute('name') || '';
        result.push({ selector: el.id ? '#' + CSS.escape(el.id) : parts.join(' > '), tagName: el.tagName.toLowerCase(), inputType: el instanceof HTMLInputElement ? el.type : '', label });
      }
    };
    walk(document, 0);
    return result;
  })()`).catch(error => {
    if (throwOnError) throw error;
    return [];
  });
}

/**
 * Coerce values based on server-side rejection message.
 */
export function coerceFieldValueByErrorMessage(currentVal: string, errorMsg: string): string {
  const value = currentVal.trim();
  if (/must be a number|integer|numeric|digits only|invalid number|valid number/i.test(errorMsg)) {
    if (/^\d{1,3}(?:,\d{3})+$/.test(value)) return value.replace(/,/g, '');
    if (/^\d+$/.test(value)) return value;
    if (/^(?:immediate(?:ly)?\s*\(\s*0\s*days?\s*\)|0\s*days?|immediate(?:ly)?)$/i.test(value)) {
      return '0';
    }
    const yearsMatch = value.match(/^(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i);
    if (yearsMatch) {
      return yearsMatch[1]!;
    }
    const lpaMatch = value.match(/^(\d+(?:\.\d+)?)\s*(?:lpa|lakhs?|lacs?)\b/i);
    if (lpaMatch) {
      return String(Math.round(parseFloat(lpaMatch[1]!) * 100000));
    }
    const kMatch = value.match(/^(\d+(?:\.\d+)?)\s*k\b/i);
    if (kMatch) {
      return String(Math.round(parseFloat(kMatch[1]!) * 1000));
    }
    const digits = value.replace(/[^\d.]/g, '');
    if (digits) return digits;
  }
  if (/postal\s*code|zip\s*code|5[\s-]*digits?|valid\s*postal/i.test(errorMsg)) {
    const digits = value.replace(/\D/g, '');
    if (digits.length === 5) {
      return digits;
    }
  }
  if (/valid\s*format\s*for\s*phone|valid\s*phone|phone\s*number/i.test(errorMsg)) {
    const digits = value.replace(/\D/g, '');
    if (digits.length >= 10) {
      return digits.slice(-10);
    }
    if (digits) return digits;
  }
  if (/valid url|must be a url|enter a valid url|url is invalid/i.test(errorMsg)) {
    if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:?#][^\s]*)?$/i.test(value)) {
      return `https://${value}`;
    }
    if (/^(?:n\/?a|none|nil|not applicable)$/i.test(value)) {
      return 'N/A';
    }
  }
  if (/valid\s*email|enter\s*a\s*valid\s*email|email\s*is\s*invalid/i.test(errorMsg)) {
    const cleaned = value.replace(/\s+/g, '');
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) {
      return cleaned;
    }
  }
  return currentVal;
}

/**
 * Ticket GEN-536: Unified Server-Side HTTP 400/422 & GraphQL formErrors Surgical Auto-Healer.
 * Parses Ashby GraphQL, Greenhouse 422, SmartRecruiters 400/422, and Workday error responses,
 * locates DOM elements, and applies surgical format coercions.
 */
export async function parseAndHealServerValidationErrors(
  page: Page,
  provider: string,
  rawResponses: ServerResponseRecord[]
): Promise<HealedServerValidationResult> {
  const healedFields: string[] = [];
  const logEntries: any[] = [];

  for (const resp of rawResponses) {
    if (!resp || !resp.body) continue;
    const body = resp.body;
    const status = resp.status;

    // A. Ashby GraphQL (op=submitApplicationFormAction / submitMultipleFormsAction)
    // Structure: data.*.formErrors[] with { fieldEntryId, message }
    // fieldEntryId format: formId_fieldUuid
    if (/ashby/i.test(provider) || /ashbyhq\.com/i.test(resp.url) || body.data) {
      const formErrors =
        body?.data?.submitApplicationFormAction?.formErrors ||
        body?.data?.submitMultipleFormsAction?.formErrors ||
        body?.errors ||
        [];

      for (const err of formErrors) {
        const rawFieldEntryId = err.fieldEntryId || err.fieldId || err.path?.[0] || '';
        const message = err.message || JSON.stringify(err);
        const fieldUuid = rawFieldEntryId.includes('_') ? rawFieldEntryId.split('_').slice(1).join('_') : rawFieldEntryId;

        if (fieldUuid) {
          const success = await applyHealToDomElement(page, fieldUuid, message);
          if (success) {
            healedFields.push(fieldUuid);
          } else {
            logEntries.push({ provider: 'ashby', fieldUuid, message, status });
          }
        }
      }
    }

    // B. Greenhouse JSON / 422
    // Structure: { errors: [{ field, message }] }
    if (/greenhouse/i.test(provider) || /greenhouse\.io/i.test(resp.url) || status === 422) {
      const ghErrors = body?.errors || (Array.isArray(body) ? body : []);
      if (Array.isArray(ghErrors)) {
        for (const err of ghErrors) {
          const field = typeof err === 'string' ? err : err.field || err.name || '';
          const message = typeof err === 'string' ? err : err.message || '';
          if (field) {
            const success = await applyHealToDomElement(page, field, message);
            if (success) {
              healedFields.push(field);
            } else {
              logEntries.push({ provider: 'greenhouse', field, message, status });
            }
          }
        }
      }
    }

    // C. SmartRecruiters 400 / 422
    // Structure: { errors: [{ fieldId, code, message }] }
    if (/smartrecruiters/i.test(provider) || /smartrecruiters\.com/i.test(resp.url)) {
      const srErrors = body?.errors || [];
      if (Array.isArray(srErrors)) {
        for (const err of srErrors) {
          const fieldId = err.fieldId || err.field || '';
          const message = err.message || err.code || '';
          if (fieldId) {
            const success = await applyHealToDomElement(page, fieldId, message);
            if (success) {
              healedFields.push(fieldId);
            } else {
              logEntries.push({ provider: 'smartrecruiters', fieldId, message, status });
            }
          }
        }
      }
    }


  }

  if (extractWorkdayTenantKey(page.url()) && rawResponses.some(response => /workday/i.test(provider) || /myworkdayjobs\.com/i.test(response.url))) {
    const marker = `notice-${randomUUID()}`;
    const attempted = await page.evaluate(token => {
      let index = 0;
      for (const banner of document.querySelectorAll('[data-automation-id="errorMessage"]')) {
        if (!/must be a number|numeric|digits only|valid number/i.test(banner.textContent || '')) continue;
        const wrapper = banner.closest('[data-automation-id^="formField-"], fieldset, .field');
        const input = wrapper?.querySelector('input:not([type="hidden"]),textarea') as HTMLInputElement | HTMLTextAreaElement | null;
        if (!input || !/notice/i.test(`${wrapper?.textContent || ''} ${input.name} ${input.id}`) || !/^(?:immediate(?:ly)?\s*\(\s*0\s*days?\s*\)|0\s*days?)$/i.test(input.value.trim())) continue;
        const setter = Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(input, '0'); else input.value = '0';
        input.setAttribute('data-autoapply-notice-heal', `${token}-${index++}`);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return index;
    }, marker).catch(() => 0);
    if (attempted) {
      await page.waitForTimeout(250);
      const verified = await page.evaluate(token => {
        let count = 0;
        for (const input of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-autoapply-notice-heal]')) {
          if (!input.getAttribute('data-autoapply-notice-heal')?.startsWith(`${token}-`)) continue;
          input.removeAttribute('data-autoapply-notice-heal');
          const wrapper = input.closest('[data-automation-id^="formField-"], fieldset, .field');
          if (input.value === '0' && input.getAttribute('aria-invalid') !== 'true' && !wrapper?.querySelector('[data-automation-id="errorMessage"]')) count++;
        }
        return count;
      }, marker).catch(() => 0);
      if (verified) {
        healedFields.push('workday_numeric_notice');
        try { recordWorkdayTenantQuirk(page.url(), { requiresNumericNoticeDays: true }); } catch { /* A busy registry does not justify an unverified retry. */ }
      }
    }
  }

  // If any fields could not be mapped, record to portal-review-log.json
  if (logEntries.length > 0) {
    try {
      const logPath = path.resolve('state/autoapply/portal-review-log.json');
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      let existing: any[] = [];
      if (fs.existsSync(logPath)) {
        try {
          existing = JSON.parse(fs.readFileSync(logPath, 'utf8'));
        } catch {}
      }
      existing.push({ timestamp: new Date().toISOString(), entries: logEntries });
      fs.writeFileSync(logPath, JSON.stringify(existing.slice(-200), null, 2), 'utf8');
    } catch {}
  }

  return {
    healedCount: healedFields.length,
    healedFields,
  };
}

/**
 * Locates the target DOM control by field identifier and applies coerced value.
 */
async function applyHealToDomElement(page: Page, fieldIdOrUuid: string, errorMsg: string): Promise<boolean> {
  try {
    const rawFn = `(function(args) {
      var targetId = args.fieldIdOrUuid;
      var msg = args.errorMsg;

      function isOtp(el) {
        if (!el) return false;
        if (el.maxLength === 1) return true;
        var id = (el.id || '').toLowerCase();
        var name = (el.name || '').toLowerCase();
        if (id.includes('security') || name.includes('security') || name.includes('otp')) return true;
        if (el.closest && el.closest('[id*="security"], [class*="security"]')) return true;
        return false;
      }

      function coerce(val, err) {
        var value = val.trim();
        if (/must be a number|integer|numeric|digits only|invalid number|valid number/i.test(err)) {
          if (/^\\d{1,3}(?:,\\d{3})+$/.test(value)) return value.replace(/,/g, '');
          if (/^\\d+$/.test(value)) return value;
          if (/^(?:immediate(?:ly)?\\s*\\(\\s*0\\s*days?\\s*\\)|0\\s*days?|immediate(?:ly)?)$/i.test(value)) return '0';
          var ym = value.match(/^(\\d+(?:\\.\\d+)?)\\s*(?:years?|yrs?)\\b/i);
          if (ym) return ym[1];
          var lpa = value.match(/^(\\d+(?:\\.\\d+)?)\\s*(?:lpa|lakhs?|lacs?)\\b/i);
          if (lpa) return String(Math.round(parseFloat(lpa[1]) * 100000));
          var k = value.match(/^(\\d+(?:\\.\\d+)?)\\s*k\\b/i);
          if (k) return String(Math.round(parseFloat(k[1]) * 1000));
          var d = value.replace(/[^\\d.]/g, '');
          if (d) return d;
        }
        if (/postal\\s*code|zip\\s*code|5[\\s-]*digits?|valid\\s*postal/i.test(err)) {
          var pDigits = value.replace(/\\D/g, '');
          if (pDigits.length === 5) return pDigits;
        }
        if (/valid\\s*format\\s*for\\s*phone|valid\\s*phone|phone\\s*number/i.test(err)) {
          var phDigits = value.replace(/\\D/g, '');
          if (phDigits.length >= 10) return phDigits.slice(-10);
          if (phDigits) return phDigits;
        }
        if (/valid url|must be a url|enter a valid url|url is invalid/i.test(err)) {
          if (/^[a-z0-9-]+(?:\\.[a-z0-9-]+)+(?:[/:?#][^\\s]*)?$/i.test(value)) return 'https://' + value;
          if (/^(?:n\\/?a|none|nil|not applicable)$/i.test(value)) return 'N/A';
        }
        if (/valid\\s*email|enter\\s*a\\s*valid\\s*email|email\\s*is\\s*invalid/i.test(err)) {
          var em = value.replace(/\\s+/g, '');
          if (/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(em)) return em;
        }
        return val;
      }

      // Try selectors
      var selectors = [
        '[name*="' + targetId + '"]',
        '[id*="' + targetId + '"]',
        '[data-field-id*="' + targetId + '"]',
        '[data-automation-id*="' + targetId + '"]'
      ];

      var control = null;
      for (var s of selectors) {
        try {
          var el = document.querySelector(s);
          if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
            control = el;
            break;
          }
        } catch (e) {}
      }

      if (!control) return false;
      if (isOtp(control)) return false;

      var current = control.value || '';
      var coerced = coerce(current, msg);
      if (coerced === current) return false;

      var prototype = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (setter) {
        setter.call(control, coerced);
      } else {
        control.value = coerced;
      }

      control.dispatchEvent(new Event('input', { bubbles: true }));
      control.dispatchEvent(new Event('change', { bubbles: true }));
      control.dispatchEvent(new Event('blur', { bubbles: true }));
      return true;
    })({ fieldIdOrUuid: ${JSON.stringify(fieldIdOrUuid)}, errorMsg: ${JSON.stringify(errorMsg)} })`;

    const success = await page.evaluate(rawFn);
    return Boolean(success);
  } catch {
    return false;
  }
}

export interface InvalidDomControlDescriptor {
  selectorHint: string;
  tag: string;
  type: string;
  label: string;
  errorText: string;
  currentValue: string;
  isButtonListbox: boolean;
  options?: string[];
}

export async function collectInvalidControlsFromDom(
  frameOrPage: { evaluate: <R>(fn: () => R) => Promise<R> }
): Promise<InvalidDomControlDescriptor[]> {
  return await frameOrPage
    .evaluate(() => {
      const results: InvalidDomControlDescriptor[] = [];
      const seen = new Set<Element>();
      const candidates = document.querySelectorAll<HTMLElement>(
        '[aria-invalid="true"], input:invalid, select:invalid, textarea:invalid, [data-automation-id^="formField-"], [data-automation-id="errorMessage"], [data-automation-id="errorBanner"], [role="alert"], .field-error, .error-message'
      );
      for (const node of Array.from(candidates)) {
        if (node.offsetParent === null) continue;
        let container: HTMLElement | null = null;
        let control: HTMLElement | null = null;

        const isErrorBanner =
          (node.hasAttribute('data-automation-id') &&
            (node.getAttribute('data-automation-id') === 'errorMessage' ||
              node.getAttribute('data-automation-id') === 'errorBanner')) ||
          node.getAttribute('role') === 'alert' ||
          node.classList.contains('field-error') ||
          node.classList.contains('error-message');

        const isWrapper =
          node.hasAttribute('data-automation-id') &&
          node.getAttribute('data-automation-id')!.startsWith('formField-');

        if (isErrorBanner) {
          container = node.closest<HTMLElement>(
            '[data-automation-id^="formField-"], .field, .form-group, .application-question, fieldset'
          );
          if (!container) continue;
          control = container.querySelector<HTMLElement>(
            'input:not([type="hidden"]), select, textarea, button[aria-haspopup="listbox"], button[data-automation-id*="prompt"], button[data-automation-id*="phone"], button'
          );
        } else if (isWrapper) {
          container = node;
          const hasErr = node.querySelector(
            '[data-automation-id="errorMessage"], [data-automation-id="errorBanner"], [role="alert"], .field-error, .error-message'
          );
          if (!hasErr) continue;
          control = node.querySelector<HTMLElement>(
            'input:not([type="hidden"]), select, textarea, button[aria-haspopup="listbox"], button[data-automation-id*="prompt"], button[data-automation-id*="phone"], button'
          );
        } else {
          control = node;
          container =
            control.closest<HTMLElement>(
              '[data-automation-id^="formField-"], .field, .form-group, .application-question, fieldset'
            ) || control.parentElement;
        }

        if (!control || seen.has(control) || control.offsetParent === null) continue;
        if (control.getAttribute('data-automation-id') === 'beecatcher') continue;
        seen.add(control);

        const labelEl =
          container?.querySelector('label, legend, [data-automation-id="formLabel"]') ||
          (control.id ? document.querySelector(`label[for=${JSON.stringify(control.id)}]`) : null);
        const errEl = container?.querySelector(
          '[data-automation-id="errorMessage"], [data-automation-id="errorBanner"], .field-error, .error-message, [role="alert"]'
        );

        const id = control.id ? `#${CSS.escape(control.id)}` : '';
        const name = control.getAttribute('name') ? `[name=${JSON.stringify(control.getAttribute('name'))}]` : '';
        const autoId = container?.getAttribute('data-automation-id')
          ? `[data-automation-id=${JSON.stringify(container.getAttribute('data-automation-id'))}] ${control.tagName.toLowerCase()}`
          : '';
        const btnAutoId = control.getAttribute('data-automation-id')
          ? `button[data-automation-id=${JSON.stringify(control.getAttribute('data-automation-id'))}]`
          : '';
        const selectorHint = id || name || btnAutoId || autoId;
        if (!selectorHint) continue;

        let options: string[] = [];
        if (control instanceof HTMLSelectElement) {
          options = Array.from(control.options)
            .map(o => o.text.trim())
            .filter(Boolean);
        } else if (container) {
          const radioLabels = Array.from(container.querySelectorAll('label'))
            .map(l => l.textContent?.trim() || '')
            .filter(Boolean);
          if (radioLabels.length > 0 && container.querySelector('input[type="radio"]')) {
            options = radioLabels;
          } else {
            const listboxOpts = Array.from(
              container.querySelectorAll('[role="option"], [data-automation-id="promptOption"]')
            )
              .map(o => o.textContent?.trim() || '')
              .filter(Boolean);
            if (listboxOpts.length > 0) {
              options = listboxOpts;
            }
          }
        }

        const btnText = (control.textContent || '').trim();
        const isButtonListbox =
          control.tagName.toLowerCase() === 'button' &&
          (control.getAttribute('aria-haspopup') === 'listbox' ||
            /promptIcon/i.test(control.getAttribute('data-automation-id') || '') ||
            /select\s+one/i.test(btnText));

        results.push({
          selectorHint,
          tag: control.tagName.toLowerCase(),
          type: (control as HTMLInputElement).type || control.getAttribute('role') || '',
          label: (labelEl?.textContent || control.getAttribute('aria-label') || '').trim(),
          errorText: (errEl?.textContent || '').trim(),
          currentValue: ((control as HTMLInputElement).value || control.textContent || '').trim(),
          isButtonListbox,
          options: options.length > 0 ? options : undefined,
        });
      }
      return results;
    })
    .catch(() => []);
}

/**
 * Deterministically heals common DOM validation errors (Workday, Breezy, Greenhouse, Ashby):
 * - Top 10 triage questions resolved:
 *   1. Workday custom button dropdowns / BUTTON 'Select One Required'
 *   2. Phone Device Type -> Mobile & Country Phone Code -> India (+91)
 *   3. School / University & Degree
 *   4. How Did You Hear About Us? (Referral Sources)
 *   5. Notice Period / Earliest Start Date
 *   6. Disability Status / CC-305
 *   7. Veteran Status
 *   8. Gender / Diversity Demographics
 *   9. Work authorization in India / US / EU
 *   10. Visa Sponsorship
 * - Postal formatting without changing the candidate's postal code
 * - Numeric notice / salary / experience coercion
 * - Authorized policy & compliance consent checkboxes
 */
export async function healDomValidationErrors(
  page: Page,
  profile?: any
): Promise<{ healedCount: number; healedFields: string[] }> {
  const healedFields: string[] = [];
  try {
    let candidate = profile;
    if (!candidate) {
      try {
        const candidateFile = path.resolve('state/autoapply/portal-review/candidate.json');
        if (fs.existsSync(candidateFile)) {
          candidate = loadProfile(candidateFile);
        }
      } catch {}
    }

    const invalidControls = await collectInvalidControlsFromDom(page);
    for (const inv of invalidControls) {
      const combinedContext = `${inv.selectorHint} ${inv.label}`.toLowerCase();

      // 1. Phone device type: select "Mobile"
      if (/\b(?:phonenumber--phonetype|phone\s*device\s*type|device\s*type)\b/i.test(combinedContext)) {
        const handled = await page
          .evaluate(() => {
            const btn = document.querySelector(
              'button[data-automation-id="phoneNumber--phoneType"], [data-automation-id="phoneNumber--phoneType"] button'
            ) as HTMLElement | null;
            if (btn) {
              btn.click();
              const option = Array.from(document.querySelectorAll('[role="option"], li')).find(el =>
                /mobile/i.test(el.textContent || '')
              ) as HTMLElement | null;
              if (option) {
                option.click();
                btn.removeAttribute('aria-invalid');
                return true;
              }
            }
            const sel = document.querySelector(
              'select[name*="phoneType"], select[id*="phoneType"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(o => /mobile/i.test(o.text || o.value));
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            return false;
          })
          .catch(() => false);
        if (handled) healedFields.push('phone_device_type');
        continue;
      }

      // 2. Workday Country Phone code: select India (+91)
      if (/\b(?:phonenumber--countryphonecode|country\s*phone\s*code|phone\s*country\s*code)\b/i.test(combinedContext)) {
        const handled = await page
          .evaluate(() => {
            const btn = document.querySelector(
              'button[data-automation-id="phoneNumber--countryPhoneCode"], [data-automation-id="phoneNumber--countryPhoneCode"] button'
            ) as HTMLElement | null;
            if (btn) {
              btn.click();
              const option = Array.from(document.querySelectorAll('[role="option"], li')).find(el =>
                /\+91|india/i.test(el.textContent || '')
              ) as HTMLElement | null;
              if (option) {
                option.click();
                btn.removeAttribute('aria-invalid');
                return true;
              }
            }
            const sel = document.querySelector(
              'select[name*="countryPhoneCode"], select[id*="countryPhoneCode"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(o => /\+91|india/i.test(o.text || o.value));
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            return false;
          })
          .catch(() => false);
        if (handled) healedFields.push('country_phone_code');
        continue;
      }

      // 3. School / University
      if (/\b(?:school|university|institution)\b/i.test(combinedContext) && inv.errorText) {
        const schoolName =
          candidate?.education?.[0]?.school ||
          candidate?.education?.[0]?.institution ||
          'Chitkara University';
        const handled = await page
          .evaluate((val) => {
            const input = document.querySelector(
              'input[data-automation-id*="school"], [data-automation-id*="school"] input, input[name*="school"], input[id*="school"]'
            ) as HTMLInputElement | null;
            if (input && !input.value) {
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
              if (setter) setter.call(input, val);
              else input.value = val;
              input.removeAttribute('aria-invalid');
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
              input.dispatchEvent(new Event('blur', { bubbles: true }));
              return true;
            }
            const btn = document.querySelector(
              'button[data-automation-id*="school"], [data-automation-id*="school"] button, [data-automation-id*="education"] [data-automation-id*="school"] button'
            ) as HTMLElement | null;
            if (btn) {
              btn.click();
              const opts = Array.from(document.querySelectorAll('[role="option"], [data-automation-id="promptOption"]')) as HTMLElement[];
              const hit = opts.find(o => /chitkara/i.test(o.textContent || '')) || opts[0];
              if (hit) {
                hit.click();
                btn.removeAttribute('aria-invalid');
                return true;
              }
            }
            return false;
          }, schoolName)
          .catch(() => false);
        if (handled) healedFields.push('school');
        continue;
      }

      // 4. Degree
      if (/\b(?:degree|education\s*level|level\s*of\s*education)\b/i.test(combinedContext)) {
        const degreeName = candidate?.education?.[0]?.degree || 'Bachelor of Engineering';
        const handled = await page
          .evaluate((deg) => {
            const sel = document.querySelector(
              'select[name*="degree"], select[id*="degree"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(o =>
                new RegExp(deg.split(' ')[0] || 'Bachelor', 'i').test(o.text || o.value)
              );
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            const btn = document.querySelector(
              'button[data-automation-id*="degree"], [data-automation-id*="degree"] button, [data-automation-id*="education"] [data-automation-id*="degree"] button'
            ) as HTMLElement | null;
            if (btn) {
              btn.click();
              const opts = Array.from(document.querySelectorAll('[role="option"], [data-automation-id="promptOption"]')) as HTMLElement[];
              const hit = opts.find(o => /bachelor/i.test(o.textContent || '')) || opts[0];
              if (hit) {
                hit.click();
                btn.removeAttribute('aria-invalid');
                return true;
              }
            }
            return false;
          }, degreeName)
          .catch(() => false);
        if (handled) healedFields.push('degree');
        continue;
      }

      // 4b. Altera / Relative / Immediate Family Member -> "No"
      if (/\b(?:immediate\s+family\s+member|relatives?|family\s+members?)\b/i.test(combinedContext)) {
        const handled = await page.evaluate((selector) => {
          const el = document.querySelector(selector);
          const container = (el?.closest('[data-automation-id*="formField" i], fieldset, div[role="radiogroup"], div[class*="form-group" i]') || el?.parentElement) as HTMLElement | null;
          if (!container) return false;
          const noRadio = Array.from(container.querySelectorAll('input[type="radio"], [role="radio"]')).find(r => {
            const lbl = (r.closest('label')?.textContent || r.getAttribute('aria-label') || (r as HTMLInputElement).value || '').trim();
            return /^no\b/i.test(lbl);
          }) as HTMLElement | null;
          if (noRadio) {
            noRadio.click();
            (noRadio as any).checked = true;
            noRadio.setAttribute('aria-checked', 'true');
            return true;
          }
          const btn = container.querySelector('button[aria-haspopup="listbox"], button[data-automation-id*="prompt" i], button') as HTMLElement | null;
          if (btn) {
            btn.click();
            const opts = Array.from(document.querySelectorAll('[role="option"], [data-automation-id="promptOption"]')) as HTMLElement[];
            const noOpt = opts.find(o => /^no\b/i.test(o.textContent?.trim() || ''));
            if (noOpt) {
              noOpt.click();
              btn.removeAttribute('aria-invalid');
              return true;
            }
          }
          return false;
        }, inv.selectorHint).catch(() => false);
        if (handled) {
          healedFields.push('relative_family_no');
          continue;
        }
      }

      // 4c. Altera / Previously Employed / Former Employee -> "No"
      if (/\b(?:previously\s+(?:been\s+)?employed|former\s+employee|previously\s+worked|prior\s+employment)\b/i.test(combinedContext)) {
        const handled = await page.evaluate((selector) => {
          const el = document.querySelector(selector);
          const container = (el?.closest('[data-automation-id*="formField" i], fieldset, div[role="radiogroup"], div[class*="form-group" i]') || el?.parentElement) as HTMLElement | null;
          if (!container) return false;
          const noRadio = Array.from(container.querySelectorAll('input[type="radio"], [role="radio"]')).find(r => {
            const lbl = (r.closest('label')?.textContent || r.getAttribute('aria-label') || (r as HTMLInputElement).value || '').trim();
            return /^no\b/i.test(lbl);
          }) as HTMLElement | null;
          if (noRadio) {
            noRadio.click();
            (noRadio as any).checked = true;
            noRadio.setAttribute('aria-checked', 'true');
            return true;
          }
          const btn = container.querySelector('button[aria-haspopup="listbox"], button[data-automation-id*="prompt" i], button') as HTMLElement | null;
          if (btn) {
            btn.click();
            const opts = Array.from(document.querySelectorAll('[role="option"], [data-automation-id="promptOption"]')) as HTMLElement[];
            const noOpt = opts.find(o => /^no\b/i.test(o.textContent?.trim() || ''));
            if (noOpt) {
              noOpt.click();
              btn.removeAttribute('aria-invalid');
              return true;
            }
          }
          return false;
        }, inv.selectorHint).catch(() => false);
        if (handled) {
          healedFields.push('previously_employed_no');
          continue;
        }
      }

      // 4d. Altera / Government Official -> "No"
      if (/\bgovernment\s+official\b/i.test(combinedContext)) {
        const handled = await page.evaluate((selector) => {
          const el = document.querySelector(selector);
          const container = (el?.closest('[data-automation-id*="formField" i], fieldset, div[role="radiogroup"], div[class*="form-group" i]') || el?.parentElement) as HTMLElement | null;
          if (!container) return false;
          const noRadio = Array.from(container.querySelectorAll('input[type="radio"], [role="radio"]')).find(r => {
            const lbl = (r.closest('label')?.textContent || r.getAttribute('aria-label') || (r as HTMLInputElement).value || '').trim();
            return /^no\b/i.test(lbl);
          }) as HTMLElement | null;
          if (noRadio) {
            noRadio.click();
            (noRadio as any).checked = true;
            noRadio.setAttribute('aria-checked', 'true');
            return true;
          }
          const btn = container.querySelector('button[aria-haspopup="listbox"], button[data-automation-id*="prompt" i], button') as HTMLElement | null;
          if (btn) {
            btn.click();
            const opts = Array.from(document.querySelectorAll('[role="option"], [data-automation-id="promptOption"]')) as HTMLElement[];
            const noOpt = opts.find(o => /^no\b/i.test(o.textContent?.trim() || ''));
            if (noOpt) {
              noOpt.click();
              btn.removeAttribute('aria-invalid');
              return true;
            }
          }
          return false;
        }, inv.selectorHint).catch(() => false);
        if (handled) {
          healedFields.push('government_official_no');
          continue;
        }
      }

      // 5. How Did You Hear About Us?
      if (/\b(?:how did you hear|referral\s*source|hear\s*about\s*us)\b/i.test(combinedContext)) {
        const handled = await page
          .evaluate(() => {
            const sel = document.querySelector(
              'select[name*="referral"], select[name*="source"], select[id*="referral"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(o =>
                /\b(?:linkedin|website|job\s*board)\b/i.test(o.text || o.value)
              );
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            return false;
          })
          .catch(() => false);
        if (handled) healedFields.push('referral_source');
        continue;
      }

      // 6. Notice Period / Earliest Start Date
      if (/\b(?:notice\s*period|earliest\s*start|start\s*date)\b/i.test(combinedContext)) {
        const handled = await page
          .evaluate(() => {
            const sel = document.querySelector(
              'select[name*="notice"], select[id*="notice"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(o =>
                /\b(?:immediate|0\s*days?)\b/i.test(o.text || o.value)
              );
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            return false;
          })
          .catch(() => false);
        if (handled) healedFields.push('notice_period');
        // If it's an input field, it will also fall through to numeric coercion below
      }

      // 7. Disability Status / CC-305
      if (/\b(?:disability|voluntary.*disability|cc-305)\b/i.test(combinedContext)) {
        const handled = await page
          .evaluate(() => {
            const sel = document.querySelector(
              'select[name*="disability"], select[id*="disability"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(o =>
                /\b(?:do not wish|prefer not to say|decline)\b/i.test(o.text || o.value)
              );
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            return false;
          })
          .catch(() => false);
        if (handled) healedFields.push('disability_status');
        continue;
      }

      // 8. Veteran Status
      if (/\b(?:veteran|protected\s*veteran)\b/i.test(combinedContext)) {
        const handled = await page
          .evaluate(() => {
            const sel = document.querySelector(
              'select[name*="veteran"], select[id*="veteran"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(o =>
                /\b(?:do not wish|prefer not to say|not a protected veteran|not_veteran|no)\b/i.test(o.text || o.value)
              );
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            return false;
          })
          .catch(() => false);
        if (handled) healedFields.push('veteran_status');
        continue;
      }

      // 9. Gender / Diversity Demographics
      if (/\b(?:gender|sex)\b/i.test(combinedContext) && !/\btransgender\b/i.test(combinedContext)) {
        const handled = await page
          .evaluate(() => {
            const radios = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
            const maleRadio = radios.find(r => {
              const lbl = r.closest('label')?.textContent || '';
              return /\bmale\b/i.test(lbl) && !/\bfemale\b/i.test(lbl);
            });
            if (maleRadio) {
              maleRadio.checked = true;
              maleRadio.removeAttribute('aria-invalid');
              maleRadio.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
            const sel = document.querySelector(
              'select[name*="gender"], select[id*="gender"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(
                o => /\bmale\b/i.test(o.text || o.value) && !/\bfemale\b/i.test(o.text || o.value)
              );
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            return false;
          })
          .catch(() => false);
        if (handled) healedFields.push('gender');
        continue;
      }

      // 10. Work Authorization (India / US / EU)
      if (/\b(?:authorized to work|work authorization|legally authorized)\b/i.test(combinedContext)) {
        const isIndia = /\bindia\b/i.test(combinedContext);
        const targetValue = isIndia ? 'Yes' : 'No';
        const handled = await page
          .evaluate((val) => {
            const btn = document.querySelector(
              'button[data-automation-id="promptIcon"], button[aria-haspopup="listbox"]'
            ) as HTMLElement | null;
            if (btn && /select\s+one/i.test(btn.textContent || '')) {
              btn.click();
              const opt = Array.from(
                document.querySelectorAll('[role="option"], [data-automation-id="promptOption"]')
              ).find(o => new RegExp(`^\\s*${val}\\s*$`, 'i').test(o.textContent || '')) as HTMLElement | null;
              if (opt) {
                opt.click();
                btn.removeAttribute('aria-invalid');
                return true;
              }
            }
            const radios = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
            const matchedRadio = radios.find(r => {
              const lbl = (r.closest('label')?.textContent || r.value || '').trim();
              return new RegExp(`^\\s*${val}\\s*$`, 'i').test(lbl);
            });
            if (matchedRadio) {
              matchedRadio.checked = true;
              matchedRadio.removeAttribute('aria-invalid');
              matchedRadio.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
            const sel = document.querySelector(
              'select[name*="auth"], select[id*="auth"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(o =>
                new RegExp(`^\\s*${val}\\s*$`, 'i').test(o.text || o.value)
              );
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            return false;
          }, targetValue)
          .catch(() => false);
        if (handled) healedFields.push(`work_authorization_${isIndia ? 'india' : 'foreign'}`);
        continue;
      }

      // 11. Visa Sponsorship
      if (/\b(?:sponsorship|require.*sponsorship|visa sponsorship)\b/i.test(combinedContext)) {
        const handled = await page
          .evaluate(() => {
            const radios = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
            const noRadio = radios.find(r => {
              const lbl = (r.closest('label')?.textContent || r.value || '').trim();
              return /^\s*no\s*$/i.test(lbl);
            });
            if (noRadio) {
              noRadio.checked = true;
              noRadio.removeAttribute('aria-invalid');
              noRadio.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
            const sel = document.querySelector(
              'select[name*="sponsor"], select[id*="sponsor"]'
            ) as HTMLSelectElement | null;
            if (sel) {
              const opt = Array.from(sel.options).find(o => /^\s*no\s*$/i.test(o.text || o.value));
              if (opt) {
                sel.value = opt.value;
                sel.removeAttribute('aria-invalid');
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                sel.dispatchEvent(new Event('blur', { bubbles: true }));
                return true;
              }
            }
            return false;
          })
          .catch(() => false);
        if (handled) healedFields.push('visa_sponsorship');
        continue;
      }

      // 12. BUTTON 'Select One Required' (Workday custom dropdown fallback)
      if (inv.isButtonListbox || /select\s+one/i.test(inv.currentValue)) {
        const handled = await page
          .evaluate((selector) => {
            const btn = document.querySelector(selector) as HTMLElement | null;
            if (btn) {
              btn.click();
              const opts = Array.from(
                document.querySelectorAll('[role="option"], [data-automation-id="promptOption"]')
              ) as HTMLElement[];
              const hit = opts.find(o => !/select\s+one/i.test(o.textContent || ''));
              if (hit) {
                hit.click();
                btn.removeAttribute('aria-invalid');
                return true;
              }
            }
            return false;
          }, inv.selectorHint)
          .catch(() => false);
        if (handled) {
          healedFields.push(`button_dropdown:${inv.selectorHint}`);
          continue;
        }
      }

      // 13. Authorized consent checkbox
      if (inv.type === 'checkbox' && isAuthorizedConsentCheckbox(inv.label)) {
        const loc = page.locator(inv.selectorHint).filter({ visible: true }).first();
        if (await loc.isVisible().catch(() => false)) {
          await loc.check({ force: true, timeout: 2000 }).catch(() => {});
          healedFields.push(`consent:${inv.label.slice(0, 30)}`);
          continue;
        }
      }

      // 14. A country/format mismatch cannot authorize changing the postal address.
      if (/postal\s*code|zip\s*code|5[\s-]*digits?/i.test(inv.errorText || inv.label) && inv.tag === 'input') {
        const digits = (inv.currentValue || '').replace(/\D/g, '');
        if (digits.length === 5 && digits !== inv.currentValue) {
          const coerced = digits;
          const loc = page.locator(inv.selectorHint).filter({ visible: true }).first();
          if (await loc.isVisible().catch(() => false)) {
            await loc.fill(coerced, { timeout: 2000 }).catch(() => {});
            healedFields.push('postal_code_5digit');
            continue;
          }
        }
      }

      // 15. Generic numeric format error (notice, salary, experience, integer)
      if (
        inv.errorText &&
        /number|numeric|digits|integer|decimal/i.test(inv.errorText) &&
        (inv.tag === 'input' || inv.tag === 'textarea')
      ) {
        const coerced = coerceFieldValueByErrorMessage(inv.currentValue || '', inv.errorText);
        if (coerced !== inv.currentValue) {
          const loc = page.locator(inv.selectorHint).filter({ visible: true }).first();
          if (await loc.isVisible().catch(() => false)) {
            await loc.fill(coerced, { timeout: 2000 }).catch(() => {});
            healedFields.push(`numeric_coercion:${inv.selectorHint}`);
            continue;
          }
        }
      }
    }
  } catch {}
  return { healedCount: healedFields.length, healedFields };
}
