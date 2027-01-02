import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { activateTab, connectCdp, DEFAULT_CDP_PORT, ensureAnchorAndCloseTab, listTargets, navigateTab, pickTarget } from './lib/cdp.mjs';
import { formatBlindReport, inspectTab } from './cu-inspect.mjs';
import { buildQaDocumentation } from '../scripts/document-qa.mjs';
import { isAffirmativeConsentChoice, matchConsentOption, matchOption, matchUnlistedSchoolOption, loadCandidate, resolveBatch, validatePreSubmitQuality } from './lib/value-finder.mjs';
import { getImapConfig, injectGreenhouseSecurityOtp, pollGreenhouseOtp, pollWorkdayVerificationEmail, recordConsumedOtpCode } from './lib/gh-otp.mjs';
import { runSmartRecruitersOneClick } from './lib/sr-oneclick.mjs';
import { captureAndRecordConfirmation } from './record-manual-confirm.mjs';

/**
 * Pick the highest-precedence submit button so top-of-page jump links like
 * `<button type="button">Apply</button>` never outrank `<button type="submit">Submit application</button>`.
 */
export function pickBestSubmitButton(buttons = []) {
  const btns = (Array.isArray(buttons) ? buttons : []).filter((b) => b && !b.disabled && !b.inPhonePicker);
  const txtOf = (b) => String(b.text || b.value || '').trim();
  const typeOf = (b) => String(b.type || '').toLowerCase();
  const uiOf = (b) => String(b.dataUi || '').toLowerCase();
  return (
    btns.find((b) => /^(?:submit application|submit my application|submit|send application|send)$/i.test(txtOf(b))) ||
    btns.find((b) => typeOf(b) === 'submit' && /submit|apply|send|continue|save/i.test(txtOf(b)) && !/search|filter|cancel|clear|reset/i.test(txtOf(b))) ||
    btns.find((b) => /submit application|\bsubmit\b|send application/i.test(txtOf(b)) || /submit|apply-button/i.test(uiOf(b))) ||
    btns.find((b) => /^(?:complete application|finish application|save and continue|continue|verify)$/i.test(txtOf(b))) ||
    btns.find((b) => /^(?:apply now|apply)$/i.test(txtOf(b))) ||
    null
  );
}

export const FIND_SUBMIT_BTN_EXPR = `((doc, hint) => {
  const btns = [...doc.querySelectorAll('button, input[type="submit"], [role="button"], a.button.submit, button.submit, [data-ui*="submit" i], [data-ui*="apply" i], [data-qa*="submit" i]')].filter((x) => !x.disabled && !x.closest('spl-phone-field, [class*="phone"]'));
  const t = (x) => String(x.innerText || x.value || '').trim();
  const ty = (x) => String(x.type || '').toLowerCase();
  const ui = (x) => String(x.getAttribute?.('data-ui') || '').toLowerCase();
  return (
    btns.find((x) => hint && t(x) === hint && !/^apply$/i.test(hint)) ||
    btns.find((x) => /^(?:submit application|submit my application|submit|send application|send)$/i.test(t(x))) ||
    btns.find((x) => ty(x) === 'submit' && /submit|apply|send|continue|save/i.test(t(x)) && !/search|filter|cancel|clear|reset/i.test(t(x))) ||
    btns.find((x) => /submit application|\\bsubmit\\b|send application/i.test(t(x)) || /submit|apply-button/i.test(ui(x))) ||
    btns.find((x) => /^(?:complete application|finish application|save and continue|continue|verify)$/i.test(t(x))) ||
    btns.find((x) => /^(?:apply now|apply)$/i.test(t(x))) ||
    null
  );
})`;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let JS_CLICKS = false;

export const DEFAULT_FILLS_AUDIT_PATH = path.join(__dirname, '..', 'out', 'manual-cu', 'fills.jsonl');

/** Return true for inline 8-box Greenhouse security/verification code inputs. */
export function isOtpSecurityField(field) {
  const hint = `${field?.id || ''} ${field?.name || ''} ${field?.label || ''} ${field?.placeholder || ''}`.toLowerCase();
  if (/postal|zip/.test(hint)) return false;
  if (/^security-input-\d+$/i.test(String(field?.id || ''))) return true;
  return /security[\s_-]?code|verification[\s_-]?code|one[\s_-]?time|\botp\b/i.test(hint);
}

/** Append one bounded fill-audit JSONL entry recording per-question values, rules, and outcomes. */
export function appendFillAuditRecord(record, auditPath = DEFAULT_FILLS_AUDIT_PATH) {
  if (!auditPath || auditPath === false) return false;
  const u = String(record?.url || '').trim();
  if (!record?.rowId && (!u || /^about:blank|^chrome:|^edge:/i.test(u))) return false;
  try {
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });
    fs.appendFileSync(auditPath, JSON.stringify(record) + '\n', 'utf8');
    if (fs.statSync(auditPath).size > 4 * 1024 * 1024) {
      const kept = fs.readFileSync(auditPath, 'utf8').split(/\r?\n/).filter(Boolean).slice(-1500);
      fs.writeFileSync(auditPath, kept.join('\n') + (kept.length ? '\n' : ''), 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

async function dispatchMouseClick(cdp, x, y) {
  const runJsClick = () => cdp.evalJs(`(() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const clickTrusted = (el) => {
        try { el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, button: 0 })); } catch {}
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        try { el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, button: 0 })); } catch {}
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
        el.click();
      };
      const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
      if (!el) return { ok: false, reason: 'elementFromPoint null' };
      const clickable = el.closest('button, a, label, [role="option"], [role="button"], .select__option, input[type="checkbox"], input[type="radio"], .react-select__option, .select__control, [class*="option"]') || el;
      clickTrusted(clickable);
      return { ok: true, node: norm(clickable.innerText || clickable.value || clickable.getAttribute('aria-label') || '').slice(0, 50) };
    })()`, { timeout: 5000 });

  if (JS_CLICKS) return runJsClick();
  try {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 }, 1800);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, 1800);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, 1800);
  } catch {
    return runJsClick();
  }
}

async function ensurePhoneIndiaPrefix(cdp) {
  const res = await cdp.evalJs(`(() => {
    try {
      if (window.iti && typeof window.iti.setCountry === 'function') {
        window.iti.setCountry('in');
        document.querySelector('.iti__tel-input, input[type="tel"]')?.dispatchEvent(new Event('countrychange', { bubbles: true }));
        return 'iti_api';
      }
      const selected = document.querySelector('.iti__selected-flag, .iti__selected-country');
      if (selected) {
        const txt = (selected.title || selected.innerText || '').toLowerCase();
        if (txt.includes('india') && !txt.includes('british') && txt.includes('+91')) return 'already_in';
        selected.click();
        const inItem = document.querySelector('.iti__country[data-country-code="in"], li[data-country-code="in"]');
        if (inItem) {
          inItem.click();
          document.querySelector('.iti__tel-input, input[type="tel"]')?.dispatchEvent(new Event('countrychange', { bubbles: true }));
          return 'clicked_in';
        }
      }
    } catch {}
    return 'none';
  })()`, { timeout: 4000 });
  if (res === 'iti_api' || res === 'clicked_in') await new Promise((r) => setTimeout(r, 120));
  return res;
}

async function injectDataTransferFile(cdp, absFilePath, fieldId = '', isCover = false) {
  const b64 = fs.readFileSync(absFilePath).toString('base64');
  const fileName = path.basename(absFilePath);
  return cdp.evalJs(`(() => {
    const roots = [document];
    const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } if (el.tagName === 'IFRAME') { try { if (el.contentDocument) { roots.push(el.contentDocument); walk(el.contentDocument); } } catch {} } } };
    walk(document);
    const isCoverTarget = ${JSON.stringify(Boolean(isCover))};
    const inputs = roots.flatMap((r) => [...r.querySelectorAll('input[type="file"]')]).filter((el) => {
      const acc = (el.accept || '').toLowerCase();
      const wrapTxt = (el.closest?.('.file-upload, .field, fieldset, .application-field, [data-field], [class*="field" i], li, section')?.querySelector?.('label, legend, .label, h3, h4')?.innerText || '').toLowerCase();
      const meta = [el.id, el.name, el.getAttribute('aria-label') || '', el.className || '', wrapTxt].join(' ').toLowerCase();
      const inResumeDrop = Boolean(el.closest('spl-dropzone, [data-test*="resume" i], [class*="resume" i], [id*="resume" i]') || el.getRootNode()?.host?.tagName === 'SPL-DROPZONE');
      const inCover = /\\bcover[-_ ]?letter\\b/i.test(meta) || Boolean(el.closest('[data-field*="cover" i], [class*="cover" i], [id*="cover" i]'));
      if (!isCoverTarget && inCover && !inResumeDrop) return false;
      if (isCoverTarget && !inCover) return false;
      return !(acc.includes('image/') && !acc.includes('pdf') && !inResumeDrop);
    });
    const inp = (${JSON.stringify(fieldId)} && inputs.find((x) => x.id === ${JSON.stringify(fieldId)})) || inputs.find((x) => !/cover/i.test((x.id || '') + (x.name || ''))) || inputs[0];
    if (!inp) return { ok: false, reason: 'no file input' };
    const bin = atob(${JSON.stringify(b64)});
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const f = new File([bytes], ${JSON.stringify(fileName)}, { type: 'application/pdf' });
    const dt = new DataTransfer();
    dt.items.add(f);
    inp.files = dt.files;
    inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    const dropTarget = inp.closest('[class*="drop"], spl-dropzone') || inp.parentElement;
    if (dropTarget) {
      const dte = new DataTransfer();
      dte.items.add(f);
      try { dropTarget.dispatchEvent(new DragEvent('drop', { bubbles: true, composed: true, dataTransfer: dte })); } catch {}
    }
    return { ok: (inp.files?.length || 0) > 0, count: inp.files?.length || 0 };
  })()`, { timeout: 6000 }).catch(() => ({ ok: false }));
}

export function buildPlainResumeText(candidate) {
  const p = candidate.personal || {};
  const edu = candidate.education?.[0] || {};
  const exp = candidate.experience?.[0] || {};
  return [
    `${p.firstName || 'Shivam'} ${p.lastName || 'Mahajan'} | Bengaluru, India | ${p.email || ''} | ${p.phone || ''}`,
    `Links: linkedin.com/in/mahajanshivam | github.com/smresponsibilities | shivammahajan.com`,
    `Summary: Software and Data Engineer with a 1-year Morgan Stanley apprenticeship, 9.35/10 B.E. CSE CGPA, 2,700+ algorithm problems solved, and a merged MediaWiki pull request.`,
    `Education: ${edu.school || 'Chitkara University'} — ${edu.degree || 'Bachelor of Engineering'} in ${edu.fieldOfStudy || 'Computer Science and Engineering'} (${edu.startYear || '2022'}-${edu.graduationYear || '2026'}, CGPA ${edu.gpa || '9.35'}/10, Dean's List)`,
    `Experience: ${exp.company || 'Morgan Stanley'} — ${exp.title || 'Technology Apprentice'} (${exp.startDate || '2025-08'} to ${exp.endDate || '2026-08'}):`,
    `- Streamed 5M+ customer identity events across Kafka, PySpark, Hive, and Azure Snowflake through 4 workflows spanning 20+ Spark jobs at 0% discrepancy.`,
    `- Automated 135 role-based grants across 7+ Snowflake schemas with Liquibase, Jenkins CI/CD, and Git across a 3-tier architecture.`,
    `- Boosted Python ETL throughput 3.9x across 4 data types by resolving 140-worker contention in 1M-user load tests.`,
    `- Secured Java Spring Boot CIAM REST APIs for 500K+ users across 4 environments with OAuth 2.0, mTLS, RBAC, Splunk, and Grafana.`,
    `Projects: Chaincode (React, TypeScript, Node.js, Solidity; HackIndia 3rd/200+); Productivity Caller (Kotlin, Compose, Hilt, Room; 425+ tests); SM's DEX (Astro, TypeScript, SVG).`,
    `Achievements: Wikimedia Road to Wiki Cohort 1 (MediaWiki PR); 2,700+ solved problems (LeetCode 2,080+, Codeforces 650+); co-founded 1,001 Days of Code (1,315+ day streak).`,
    `Skills: ${(candidate.skills || []).join(', ')}`,
  ].join('\n');
}

export const ITI_CONTAINER_SELECTOR = '.iti, .iti__country-list, .iti__dropdown-content, [id^="iti-"][role="listbox"], [class*="iti__"]';

export function isUploadTriggerLabel(rawTxt) {
  const txt = String(rawTxt || '').replace(/\s+/g, ' ').trim();
  if (!txt) return false;
  if (/\b(?:dropbox|google\s*drive|one\s*drive|icloud|box|enter\s+manually|paste|remove|delete|clear)\b/i.test(txt)) return false;
  if (/^(?:attach|upload|choose(?:\s+a)?\s*file|select(?:\s+a)?\s*file|browse(?:\s*files?)?|add\s+(?:resume|cv|file)|click\s+to\s+upload)(?:\s*(?:your\s+)?(?:resume|cv|file|document)(?:\s*\/\s*(?:cv|resume))?)?$/i.test(txt)) {
    return true;
  }
  return txt.length <= 55 && /\b(?:attach|upload|browse|choose|select)\b/i.test(txt) && /\b(?:resume|cv|file)\b/i.test(txt);
}

async function setFileInput(cdp, field, absFilePath) {
  if (!fs.existsSync(absFilePath)) return { ok: false, reason: `Missing file: ${absFilePath}` };
  await cdp.send('DOM.enable', {}, 4000);
  await cdp.send('DOM.getDocument', { depth: -1, pierce: true }, 6000);

  for (let attempt = 0; attempt < 3; attempt++) {
    const evalRes = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const roots = [document];
        const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } if (el.tagName === 'IFRAME') { try { if (el.contentDocument) { roots.push(el.contentDocument); walk(el.contentDocument); } } catch {} } } };
        walk(document);
        const allInputs = roots.flatMap((r) => [...r.querySelectorAll('input[type="file"]')]);
        const isCover = /cover/i.test(${JSON.stringify(field.label || '')});
        const inputs = allInputs.filter((el) => {
          const acc = (el.accept || '').toLowerCase();
          const wrapTxt = (el.closest?.('.file-upload, .field, fieldset, .application-field, [data-field], [class*="field" i], li, section')?.querySelector?.('label, legend, .label, h3, h4')?.innerText || '').toLowerCase();
          const meta = [el.id, el.name, el.getAttribute('aria-label') || '', el.className || '', wrapTxt].join(' ').toLowerCase();
          const isExplicitResumeSlot = /^_?systemfield_resume$|^resume$/i.test((el.id || '').trim()) || /^_?systemfield_resume$|^resume$/i.test((el.name || '').trim());
          const inResumeDrop = isExplicitResumeSlot || Boolean(el.closest('spl-dropzone, [data-test*="resume" i], [class*="resume" i], [id*="resume" i]') || el.getRootNode()?.host?.tagName === 'SPL-DROPZONE');
          const inAutofill = !isExplicitResumeSlot && (/\\bautofill\\b|\\bapplication\\s+limits\\b/i.test(meta) || Boolean(el.closest('[class*="autofill" i], [data-field*="autofill" i]')));
          if (inAutofill) return false;
          const isImg = acc.includes('image/') && !acc.includes('pdf') && !acc.includes('.doc');
          const isAvatar = /\\b(avatar|photo|headshot|profile[-_ ]?(?:pic|picture|image))\\b/i.test(meta);
          const inCover = /\\bcover[-_ ]?letter\\b/i.test(meta) || Boolean(el.closest('[data-field*="cover" i], [class*="cover" i], [id*="cover" i]'));
          if (!isCover && inCover && !inResumeDrop) return false;
          if (isCover && !inCover) return false;
          return !((isImg || isAvatar) && !inResumeDrop);
        });
        const pool = inputs;
        const targetId = ${JSON.stringify(field.id || '')};
        const targetName = ${JSON.stringify(field.name || '')};
        let found = pool.find((el) => (targetId && el.id === targetId) || (targetName && el.name === targetName));
        if (!found) {
          if (!isCover) {
            found = pool.find((el) => /_systemfield_resume/i.test((el.id || '') + ' ' + (el.name || '')))
              || pool.find((el) => /resume|cv/i.test((el.id || '') + ' ' + (el.name || '') + ' ' + (el.closest?.('.field, fieldset, li')?.querySelector?.('label, legend')?.innerText || '')) || Boolean(el.closest('spl-dropzone, [data-test*="resume" i], [class*="resume" i]')))
              || pool.find((el) => !/cover/i.test((el.id || '') + ' ' + (el.name || '')));
          } else {
            found = pool.find((el) => /cover/i.test((el.id || '') + ' ' + (el.name || '')));
          }
        }
        return found || pool[0] || null;
      })()`,
      returnByValue: false,
      userGesture: true,
    }, 6000);

    const objectId = evalRes?.result?.objectId;
    if (!objectId) continue;
    try {
      await cdp.send('DOM.setFileInputFiles', { files: [absFilePath], objectId }, 6000);
      // Fire React synthetic input/change directly on the exact RemoteObjectId before reconciliation swaps nodes.
      await cdp.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          try {
            this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          } catch {}
        }`,
      }, 3000).catch(() => {});
      const isCoverTarget = /cover/i.test([field.label, field.id, field.name].join(' '));
      const wantBase = path.basename(absFilePath).toLowerCase();
      const checkAttached = async (dispatchEvents = false) => cdp.evalJs(`(() => {
        const roots = [document];
        const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } if (el.tagName === 'IFRAME') { try { if (el.contentDocument) { roots.push(el.contentDocument); walk(el.contentDocument); } } catch {} } } };
        walk(document);
        const isCover = ${JSON.stringify(isCoverTarget)};
        const wantBaseLower = ${JSON.stringify(wantBase)};
        const all = roots.flatMap((r) => [...r.querySelectorAll('input[type="file"]')]).filter((el) => {
          const acc = (el.accept || '').toLowerCase();
          const wrapTxt = (el.closest?.('.file-upload, .field, fieldset, .application-field, [data-field], [class*="field" i], li, section')?.querySelector?.('label, legend, .label, h3, h4')?.innerText || '').toLowerCase();
          const meta = [el.id, el.name, el.getAttribute('aria-label') || '', el.className || '', wrapTxt].join(' ').toLowerCase();
          const inResumeDrop = Boolean(el.closest('spl-dropzone, [data-test*="resume" i], [class*="resume" i], [id*="resume" i]') || el.getRootNode()?.host?.tagName === 'SPL-DROPZONE');
          const inCover = /\\bcover[-_ ]?letter\\b/i.test(meta) || Boolean(el.closest('[data-field*="cover" i], [class*="cover" i], [id*="cover" i]'));
          if (!isCover && inCover && !inResumeDrop) return false;
          if (isCover && !inCover) return false;
          return !(acc.includes('image/') && !acc.includes('pdf') && !acc.includes('.doc') && !inResumeDrop);
        });
        const el = (${JSON.stringify(field.id || '')} && all.find((x) => x.id === ${JSON.stringify(field.id || '')})) || all[0];
        if (${dispatchEvents ? 'true' : 'false'} && el) {
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        }
        const hasAshbyPill = !isCover && Boolean(wantBaseLower) && roots.some((r) => [...r.querySelectorAll('[class*="ashby-application-form-field"] span, [class*="ashby-application-form-field"] p, [class*="ashby-application-form-field"] button, [class*="ashby-application-form-field"] div')].some((n) => {
          if (n.children && n.children.length > 2) return false;
          if (n.closest?.('[data-field*="cover" i], [id*="cover" i], [class*="cover" i]')) return false;
          const wrapLbl = (n.closest?.('[class*="ashby-application-form-field"]')?.querySelector?.('.ashby-application-form-question-title, label')?.textContent || '').toLowerCase();
          if (/cover\\s*letter/.test(wrapLbl)) return false;
          const tl = (n.innerText || n.textContent || '').trim().toLowerCase();
          if (tl.includes(wantBaseLower)) return true;
          return /^(?:BUTTON|A)$/.test(n.tagName) && /^(?:replace|replace\\s+file|upload\\s+another(?:\\s+file)?)$/.test(tl);
        }));
        const hasPill = hasAshbyPill || roots.some((r) => [...r.querySelectorAll('.file-preview, [data-testid*="file" i], [class*="uploaded" i], [class*="filename" i], .file-upload__filename, [class*="file-upload"] button, [class*="file-upload"] a, button[aria-label*="remove" i], button[aria-label*="delete" i], button[aria-label*="replace" i]')].some((n) => {
          if (!isCover && (n.closest?.('[data-field*="cover" i], [id*="cover" i], [class*="cover" i]') || /cover[-_ ]?letter/i.test(n.closest?.('.file-upload, .field, fieldset, section')?.querySelector?.('label, legend, .label')?.innerText || ''))) return false;
          const t = (n.innerText || n.textContent || n.getAttribute?.('aria-label') || '').trim();
          const tl = t.toLowerCase();
          if (wantBaseLower && tl.includes(wantBaseLower)) return true;
          if (/^(?:remove(?:\\s*(?:file|attachment))?|delete(?:\\s*file)?|replace(?:\\s*file)?|clear(?:\\s*file)?)$/i.test(t)) return true;
          return /^[^,\\n]{1,120}\\.(?:pdf|docx?)$/i.test(t) && !/accept|upload|attach|format|allowed|type|required/i.test(tl);
        }));
        const isGhForm = /greenhouse\\.io/i.test(location.hostname) && Boolean(document.querySelector('[class*="file-upload"], [data-provides="resume"], button[aria-label*="Remove" i]'));
        return { hasFiles: Boolean((el?.files?.length || 0) > 0), hasPill, isGhForm };
      })()`, { timeout: 3000 }).catch(() => ({ hasFiles: false, hasPill: false, isGhForm: false }));

      let attachedState = false;
      for (let waitPoll = 0; waitPoll < 10; waitPoll++) {
        await new Promise((r) => setTimeout(r, waitPoll === 0 ? 450 : 400));
        const st = await checkAttached(waitPoll === 0);
        if (st?.hasPill) { attachedState = true; break; }
        if (waitPoll >= 2 && st?.hasFiles && !st?.isGhForm) { attachedState = true; break; }
      }
      if (attachedState) return { ok: true, method: 'setFileInputFiles' };
      const dtFallback = await injectDataTransferFile(cdp, absFilePath, field.id || '', isCoverTarget);
      await new Promise((r) => setTimeout(r, 1100));
      const postDt = await checkAttached(false);
      if (postDt?.hasPill || (postDt?.hasFiles && !postDt?.isGhForm)) {
        return { ok: true, method: dtFallback?.ok ? 'DataTransfer' : 'setFileInputFiles' };
      }
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  const dtRes = await injectDataTransferFile(cdp, absFilePath, field.id || '', /cover/i.test(field.label || ''));
  if (dtRes?.ok) return { ok: true, method: 'DataTransfer' };

  // Fallback absorbed from kit-upload3.mjs: intercept native file chooser triggered by lazy Attach/Upload buttons
  let chooserEnabled = false;
  let onChooser = null;
  try {
    await cdp.send('Page.enable', {}, 4000);
    let resolver = null;
    const chooserPromise = new Promise((resolve) => {
      resolver = resolve;
      setTimeout(() => resolve(null), 5000);
    });
    onChooser = (ev) => resolver && resolver(ev);
    // Chromium's CDP event name is Page.fileChooserOpened (Page.fileChooser never fires).
    cdp.on('Page.fileChooserOpened', onChooser);
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, 4000);
    chooserEnabled = true;
    const btnTarget = await cdp.evalJs(`(() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const matchUploadTrigger = ${isUploadTriggerLabel.toString()};
      const roots = [document];
      const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } if (el.tagName === 'IFRAME') { try { if (el.contentDocument) { roots.push(el.contentDocument); walk(el.contentDocument); } } catch {} } } };
      walk(document);
      const isCoverTarget = ${JSON.stringify(/cover/i.test(field.label || ''))};
      const scored = [];
      for (const e of roots.flatMap((r) => [...r.querySelectorAll('button, a, [role="button"], label')])) {
        const txt = norm(e.innerText || e.textContent || e.getAttribute?.('aria-label') || '');
        if (!matchUploadTrigger(txt)) continue;
        const r = e.getBoundingClientRect();
        if (r.height <= 1 || r.width <= 1) continue;
        const forAttr = e.getAttribute?.('for') || '';
        const fieldWrap = e.closest('fieldset, .field, [data-field], [class*="field" i]');
        const fieldWrapTxt = norm(fieldWrap?.querySelector('label, legend, h1, h2, h3, h4, .label, [class*="label" i]')?.textContent || '');
        const ctx = (e.closest('[data-field], [id], [class]')?.outerHTML?.slice(0, 240) || '') + ' ' + txt + ' ' + forAttr + ' ' + fieldWrapTxt;
        const nearCover = /\\bcover[-_ ]?letter\\b/i.test(ctx) || Boolean(e.closest('[data-field*="cover" i], [id*="cover" i], [class*="cover" i]'));
        const nearAvatar = /\\b(?:avatar|headshot|profile[-_ ]?photo)\\b/i.test(ctx);
        const nearAutofill = /\\bautofill\\b|\\bapplication\\s+limits\\b/i.test(ctx) || Boolean(e.closest('[class*="autofill" i], [data-field*="autofill" i]'));
        const nearResume = !nearAutofill && (/\\b(?:resume|cv)\\b/i.test(ctx) || Boolean(e.closest('[data-field*="resume" i], [id*="resume" i], [class*="resume" i], spl-dropzone')));
        if (nearAutofill) continue;
        if (!isCoverTarget && ((nearCover && !nearResume) || nearAvatar)) continue;
        if (isCoverTarget && !nearCover) continue;
        scored.push({ el: e, score: (nearResume ? 10 : 0) + (e.tagName === 'BUTTON' ? 2 : 0) });
      }
      scored.sort((a, b) => b.score - a.score);
      const b = scored[0]?.el || null;
      if (!b) return null;
      b.scrollIntoView({ behavior: 'instant', block: 'center' });
      const br = b.getBoundingClientRect();
      if (br.width > 1 && br.height > 1) {
        return { cx: Math.round(br.left + br.width / 2), cy: Math.round(br.top + br.height / 2) };
      }
      const evs = { bubbles: true, cancelable: true, button: 0, view: window };
      b.dispatchEvent(new MouseEvent('mousedown', evs));
      b.dispatchEvent(new MouseEvent('mouseup', evs));
      b.dispatchEvent(new MouseEvent('click', evs));
      return { domClicked: true };
    })()`, { timeout: 4000 }).catch(() => null);
    const clicked = Boolean(btnTarget);
    if (btnTarget && typeof btnTarget.cx === 'number' && typeof btnTarget.cy === 'number') {
      await dispatchMouseClick(cdp, btnTarget.cx, btnTarget.cy);
    }
    if (clicked) {
      const chooser = await chooserPromise;
      if (chooser?.backendNodeId) {
        await cdp.send('DOM.setFileInputFiles', { files: [absFilePath], backendNodeId: chooser.backendNodeId }, 6000);
        await new Promise((r) => setTimeout(r, 700));
        return { ok: true, method: 'fileChooserIntercept' };
      }
    }
  } catch {} finally {
    if (onChooser) cdp.off('Page.fileChooserOpened', onChooser);
    if (chooserEnabled) await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }, 3000).catch(() => {});
  }

  return { ok: false, reason: 'setFileInputFiles failed after 3 retries' };
}

async function setStandardControl(cdp, field, val) {
  return cdp.evalJs(`(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const roots = [document];
    const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } if (el.tagName === 'IFRAME') { try { if (el.contentDocument) { roots.push(el.contentDocument); walk(el.contentDocument); } } catch {} } } };
    walk(document);
    const controls = roots.flatMap((r) => [...r.querySelectorAll('input, select, textarea, [role="combobox"]')]);
    const wantId = ${JSON.stringify(field.id || '')};
    const wantName = ${JSON.stringify(field.name || '')};
    const wantLabel = norm(${JSON.stringify(field.choiceLabel || field.label || '')}).toLowerCase();
    const fx = ${field.rect?.x ?? -9999};
    const fy = ${field.rect?.y ?? -9999};
    const dist = (c) => {
      const b = c.getBoundingClientRect();
      return Math.abs(Math.round(b.left) - fx) + Math.abs(Math.round(b.top) - fy);
    };
    const escId = (id) => (window.CSS && CSS.escape ? CSS.escape(id) : String(id).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
    const labelOf = (c) => {
      const lbl = c.closest('label') || (c.id ? roots.map((r) => r.querySelector('label[for="' + escId(c.id) + '"]')).find(Boolean) : null);
      return norm(lbl?.textContent || c.getAttribute('aria-label') || '').toLowerCase();
    };
    let el = null;
    if (wantId) {
      const byId = controls.filter((c) => c.id === wantId);
      if (byId.length === 1) el = byId[0];
      else if (byId.length > 1) {
        const scoped = wantName ? byId.filter((c) => c.name === wantName) : byId;
        el = (scoped.length ? scoped : byId).slice().sort((a, b) => dist(a) - dist(b))[0];
      }
    }
    if (!el && wantName) {
      const byName = controls.filter((c) => c.name === wantName && (c.type || '').toLowerCase() !== 'radio');
      if (byName.length === 1) el = byName[0];
      else if (byName.length > 1) {
        const lblMatches = wantLabel ? byName.filter((c) => labelOf(c) === wantLabel || labelOf(c).includes(wantLabel)) : [];
        const pool = lblMatches.length ? lblMatches : byName;
        el = pool.slice().sort((a, b) => dist(a) - dist(b))[0];
      }
    }
    if (!el) {
      el = controls.find((c) => {
        const b = c.getBoundingClientRect();
        return Math.abs(Math.round(b.left) - fx) <= 8 && Math.abs(Math.round(b.top) - fy) <= 8;
      });
    }
    if (!el) return { ok: false, reason: 'Element not found' };
    el.scrollIntoView({ behavior: 'auto', block: 'center' });
    const tag = el.tagName.toLowerCase();
    const desired = ${JSON.stringify(val)};

    if (tag === 'select') {
      const opts = [...el.options];
      const matchIdx = opts.findIndex((o) => norm(o.text).toLowerCase() === String(desired).toLowerCase() || String(o.value).toLowerCase() === String(desired).toLowerCase());
      if (matchIdx < 0) return { ok: false, reason: 'Select option missing: ' + desired };
      const proto = HTMLSelectElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, opts[matchIdx].value);
      else el.value = opts[matchIdx].value;
      el.selectedIndex = matchIdx;
      if (el._valueTracker) el._valueTracker.setValue('__force_change__');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, actual: norm(el.options[el.selectedIndex]?.text || '') };
    }

    const inputType = (el.type || '').toLowerCase();
    if (inputType === 'checkbox') {
      const want = Boolean(desired);
      if (el.checked !== want) {
        (el.closest('label') || el).click();
        if (el.checked !== want) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set;
          if (setter) setter.call(el, want);
          else el.checked = want;
          if (el._valueTracker) el._valueTracker.setValue(!want);
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        }
      }
      return { ok: el.checked === want, actual: String(el.checked) };
    }

    if (typeof desired === 'boolean') {
      return { ok: false, reason: 'Refusing boolean value for non-checkbox input' };
    }
    el.focus();
    const prev = el.value;
    const strVal = String(desired ?? '');
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, strVal);
    else el.value = strVal;
    if (el._valueTracker) el._valueTracker.setValue(prev === strVal ? '__cu_force__' : prev);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: strVal }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    // Never blur Lever #location-input or SmartRecruiters controls (places/shadow blur handlers wipe committed values).
    const skipBlur = el.id === 'location-input' || el.name === 'location' || /smartrecruiters\.com/i.test(location.hostname);
    if (!skipBlur) el.dispatchEvent(new Event('blur', { bubbles: true }));
    const telMeta = wantLabel + ' ' + wantName + ' ' + wantId;
    const isTelField = inputType === 'tel' || (/\\b(phone|mobile|telephone)\\b/i.test(telMeta) && !/country|code|type|ext/i.test(telMeta));
    const isNumericOrCurrency = inputType === 'number' || /\\b(salary|ctc|compensation|pay|remuneration|notice|days|years?|cgpa|gpa|zip|postal|code)\\b/i.test(telMeta);
    const dWant = strVal.replace(/\\D/g, '');
    const dGot = String(el.value || '').replace(/\\D/g, '');
    const curOf = (s) => (String(s || '').match(/\\b(USD|INR|EUR|GBP|CAD|AUD|SGD|AED|JPY|CNY|CHF)\\b/i)?.[1] || '').toUpperCase();
    const stripCur = (s) => String(s || '').replace(/\\b(?:USD|INR|EUR|GBP|CAD|AUD|SGD|AED|JPY|CNY|CHF|LPA|lakhs?|lacs?|crores?|p\\.?a\\.?|per\\s+annum|per\\s+year|annually)\\b/gi, '').replace(/[$₹€£¥,\\s]/g, '');
    const curWant = curOf(strVal);
    const curGot = curOf(el.value);
    const sWantNum = stripCur(strVal);
    const sGotNum = stripCur(el.value);
    const curOk = !curWant || !curGot || curWant === curGot;
    const okNumeric = Boolean(curOk && sWantNum && sGotNum && /^-?\\d+(?:\\.\\d+)?$/.test(sWantNum) && /^-?\\d+(?:\\.\\d+)?$/.test(sGotNum) && Number(sWantNum) === Number(sGotNum) && (isNumericOrCurrency || /^[$₹€£¥\\d,.\\s-]+(?:\\s*(?:USD|INR|EUR|GBP|CAD|AUD|SGD|AED|JPY|CNY|CHF))?$/i.test(strVal.trim())));
    const okVal = isTelField
      ? Boolean(dGot && dWant && (dGot === dWant || dGot.endsWith(dWant)))
      : (el.value === strVal || norm(el.value) === norm(strVal) || okNumeric);
    return okVal
      ? { ok: true, actual: el.value }
      : { ok: false, reason: 'value_not_retained:' + String(el.value || '').slice(0, 30), actual: el.value };
  })()`, { timeout: 6000 });
}

async function setLeverLocation(cdp, field, val) {
  const selectSnapshot = await cdp.evalJs(`(() => {
    return [...document.querySelectorAll('select')].map((s, idx) => ({ idx, id: s.id || '', name: s.name || '', value: s.value || '' })).filter((x) => x.value);
  })()`, { timeout: 2500 }).catch(() => []);

  for (const query of ['Bengaluru', 'Bangalore']) {
    await cdp.evalJs(`(() => {
      const el = ${field.id ? `document.getElementById(${JSON.stringify(field.id)})` : `document.querySelector('input[name="location"], #location-input')`};
      if (!el) return false;
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(el, ''); else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`, { timeout: 3000 }).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }, 1500).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }, 1500).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, 1500).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, 1500).catch(() => {});

    for (const ch of query) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch }, 2000).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: ch }, 2000).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, 2000).catch(() => {});
      await new Promise((r) => setTimeout(r, 70));
    }

    let picked = null;
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 420));
      picked = await cdp.evalJs(`(() => {
        const opts = [...document.querySelectorAll('.dropdown-location, .dropdown-results .dropdown-option, .dropdown-results li, .dropdown-results div, [role="listbox"] [role="option"], .location-dropdown li, [class*="autocomplete"] li')];
        const match = opts.find((o) => /bengaluru|bangalore/i.test(o.innerText || '')) || opts.find((o) => /india/i.test(o.innerText || ''));
        if (!match) return null;
        match.scrollIntoView({ behavior: 'instant', block: 'center' });
        const r = match.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { text: match.innerText.trim(), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) } : null;
      })()`, { timeout: 3000 }).catch(() => null);
      if (picked) break;
    }

    if (picked?.cx) {
      await dispatchMouseClick(cdp, picked.cx, picked.cy);
      await new Promise((r) => setTimeout(r, 450));
      const hidVal = await cdp.evalJs(`(() => String(document.querySelector('input[name="selectedLocation"]')?.value || ''))()`, { timeout: 2500 }).catch(() => '');
      if (Array.isArray(selectSnapshot) && selectSnapshot.length) {
        await cdp.evalJs(`(() => {
          const snap = ${JSON.stringify(selectSnapshot)};
          const sels = [...document.querySelectorAll('select')];
          for (const item of snap) {
            const s = (item.id && document.getElementById(item.id)) || sels[item.idx];
            if (!s || s.value === item.value) continue;
            s.value = item.value;
            s.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return true;
        })()`, { timeout: 2500 }).catch(() => false);
      }
      if (hidVal.trim().startsWith('{') || query === 'Bangalore') {
        return { ok: true, actual: picked.text, leverLocation: { ...picked, selectedLocationJson: hidVal.trim().startsWith('{') } };
      }
    } else {
      // Keyboard fallback when Lever's autocomplete container uses custom class names.
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 2000).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 2000).catch(() => {});
      await new Promise((r) => setTimeout(r, 450));
      const hidVal = await cdp.evalJs(`(() => String(document.querySelector('input[name="selectedLocation"]')?.value || ''))()`, { timeout: 2500 }).catch(() => '');
      if (hidVal.trim().startsWith('{')) {
        return { ok: true, actual: query, leverLocation: { method: 'arrow_enter', selectedLocationJson: true } };
      }
    }
  }

  const res = await setStandardControl(cdp, field, val || 'Bengaluru, Karnataka, India');
  const hidSynced = await cdp.evalJs(`(() => {
    const hid = document.querySelector('input[name="selectedLocation"]');
    // Never write plain text into Lever's hidden selectedLocation field (must stay empty or JSON).
    if (hid && hid.value && !hid.value.trim().startsWith('{')) {
      hid.value = '';
      hid.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return hid?.value || '';
  })()`, { timeout: 3000 }).catch(() => '');
  return { ok: Boolean(res?.ok), actual: val || 'Bengaluru, Karnataka, India', leverLocation: { hidSynced } };
}

async function setRadioOrToggle(cdp, field, desiredValue) {
  const locateTargets = () => cdp.evalJs(`(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const roots = [document];
    const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } } };
    walk(document);

    const fieldLabel = norm(${JSON.stringify(field.label || '')}).toLowerCase();
    const inQuestionContainer = (el) => {
      if (!fieldLabel) return false;
      let cur = el;
      for (let i = 0; i < 10 && cur; i++) {
        cur = cur.parentElement;
        if (!cur) break;
        const t = norm(cur.innerText || '').toLowerCase();
        if (t.includes(fieldLabel.slice(0, 48))) return true;
        if (cur.matches?.('form, main')) break;
      }
      return false;
    };

    let candidates = [];
    if (${JSON.stringify(field.widget)} === 'radio_group' && ${JSON.stringify(field.name || '')}) {
      for (const r of roots) {
        for (const inp of r.querySelectorAll('input[type="radio"][name="' + CSS.escape(${JSON.stringify(field.name || '')}) + '"]')) {
          const forLbl = inp.id ? r.querySelector('label[for="' + CSS.escape(inp.id) + '"]') : null;
          const lbl = norm(inp.closest('label')?.innerText || forLbl?.innerText || inp.nextElementSibling?.innerText || inp.getAttribute('aria-label') || inp.value);
          candidates.push({ label: lbl, el: inp, clickEl: forLbl || inp.closest('label') || inp, kind: 'radio' });
        }
      }
    } else {
      const wantOpts = ${JSON.stringify(field.options || [])};
      const allBtns = roots.flatMap((r) => [...r.querySelectorAll('button[data-option], button[aria-pressed], .ashby-application-form-field-entry button')]).filter((b) => {
        const bt = norm(b.innerText || b.getAttribute('data-option') || '');
        return bt && !/^(?:attach|upload|remove|delete|clear|submit|apply|cancel|replace|choose\\s+file|browse)/i.test(bt);
      });
      const scopedBtns = fieldLabel ? allBtns.filter(inQuestionContainer) : [];
      const btnPool = scopedBtns.length ? scopedBtns : allBtns.filter((b) => Math.abs(Math.round(b.getBoundingClientRect().top) - ${field.rect?.y ?? -9999}) <= 140);
      for (const btn of btnPool) {
        const t = norm(btn.innerText || btn.getAttribute('data-option') || '');
        if (!wantOpts.length || wantOpts.some((w) => norm(w).toLowerCase() === t.toLowerCase())) {
          candidates.push({ label: t, el: btn, clickEl: btn, kind: 'toggle' });
        }
      }
    }
    return candidates.map((c, idx) => {
      c.clickEl.scrollIntoView({ behavior: 'instant', block: 'center' });
      const r = c.clickEl.getBoundingClientRect();
      const cls = String(c.el.className || '');
      const bg = (() => { try { return getComputedStyle(c.el).backgroundColor || ''; } catch { return ''; } })();
      const pressed = c.el.getAttribute('aria-pressed') === 'true' || c.el.getAttribute('data-selected') === 'true' || c.el.getAttribute('aria-checked') === 'true' || Boolean(c.el.checked) || /(?:^|[\\s_-])(?:active|selected|checked)(?:[\\s_-]|$)/i.test(cls);
      return { idx, label: c.label, pressed, bg, cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
    });
  })()`, { timeout: 5000 });

  for (let attempt = 0; attempt < 3; attempt++) {
    const target = await locateTargets();
    if (!target?.length) {
      const axRadio = field.label ? await tryAccessibilityTreeRect(cdp, `${field.label} ${desiredValue}`).catch(() => null) : null;
      if (axRadio) {
        await dispatchMouseClick(cdp, axRadio.cx, axRadio.cy);
        await new Promise((r) => setTimeout(r, 320));
        return { ok: true, actual: String(desiredValue), method: 'ax_radio_fallback' };
      }
      return { ok: false, reason: 'No radio/toggle candidates found' };
    }
    const m = matchOption(desiredValue, target.map((c) => c.label), field);
    if (!m) return { ok: false, reason: `No radio option match for "${desiredValue}"` };
    const chosen = target[m.option.index];
    if (chosen.pressed) return { ok: true, actual: chosen.label };
    if (attempt === 0) {
      await dispatchMouseClick(cdp, chosen.cx, chosen.cy);
    } else {
      await cdp.evalJs(`(() => {
        const roots = [document];
        const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } } };
        walk(document);
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const want = ${JSON.stringify(String(chosen.label || '').toLowerCase())};
        const fy = ${Number(chosen.cy || 0)};
        const els = roots.flatMap((r) => [...r.querySelectorAll('input[type="radio"], button[data-option], button[aria-pressed], .ashby-application-form-field-entry button')]);
        const hit = els.find((el) => {
          const clickEl = el.closest('label') || el;
          const r = clickEl.getBoundingClientRect();
          const t = norm(clickEl.innerText || el.getAttribute('aria-label') || el.value || '');
          return Math.abs(Math.round(r.top + r.height / 2) - fy) <= 24 || (want && t === want);
        });
        if (!hit) return false;
        const clickEl = hit.closest('label') || hit;
        clickEl.scrollIntoView({ behavior: 'instant', block: 'center' });
        clickEl.click();
        if (hit !== clickEl && !hit.checked) hit.click();
        if (hit.tagName === 'INPUT' && hit.type === 'radio' && !hit.checked) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set;
          if (setter) setter.call(hit, true);
          else hit.checked = true;
          hit.dispatchEvent(new Event('input', { bubbles: true }));
          hit.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return true;
      })()`, { timeout: 3500 }).catch(() => false);
    }
    await new Promise((r) => setTimeout(r, 420));
    const verify = await locateTargets().catch(() => []);
    const chk = verify[m.option.index];
    if (chk?.pressed) return { ok: true, actual: chosen.label };
    if (field.widget === 'toggle_buttons' && chk && chosen.bg && chk.bg && chk.bg !== chosen.bg) {
      return { ok: true, actual: chosen.label, method: 'bg_change' };
    }
  }
  return { ok: false, reason: `Radio/toggle did not commit "${desiredValue}"` };
}

async function setAriaListbox(cdp, field, desiredValue) {
  await cdp.send('Page.bringToFront', {}, 2500).catch(() => {});
  const pt = await cdp.evalJs(`(() => {
    const id = ${JSON.stringify(field.id || '')};
    const aid = ${JSON.stringify(field.automationId || '')};
    let btn = id ? document.getElementById(id) : null;
    if (!btn && aid) btn = document.querySelector('[data-automation-id="' + aid.replace(/"/g, '\\"') + '"] button[aria-haspopup="listbox"], button[data-automation-id="' + aid.replace(/"/g, '\\"') + '"][aria-haspopup="listbox"]');
    if (!btn && ${field.rect ? 'true' : 'false'}) {
      btn = [...document.querySelectorAll('button[aria-haspopup="listbox"]')].find((b) => {
        const r = b.getBoundingClientRect();
        return Math.abs(Math.round(r.left) - ${field.rect?.x ?? -9999}) <= 18 && Math.abs(Math.round(r.top) - ${field.rect?.y ?? -9999}) <= 18;
      });
    }
    if (!btn) return null;
    btn.scrollIntoView({ behavior: 'instant', block: 'center' });
    const r = btn.getBoundingClientRect();
    return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
  })()`, { timeout: 3500 }).catch(() => null);
  if (!pt) return { ok: false, reason: 'aria_listbox button not found' };

  await dispatchMouseClick(cdp, pt.cx, pt.cy);
  let opts = [];
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 180));
    opts = await cdp.evalJs(`(() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      return [...document.querySelectorAll('[role="option"], [role="listbox"] li, [data-automation-id="promptOption"]')]
        .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; })
        .slice(0, 120)
        .map((el, idx) => {
          const r = el.getBoundingClientRect();
          return { idx, label: norm(el.innerText || el.textContent || ''), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
        })
        .filter((o) => o.label && !/^select\\s*(?:one|option)?$/i.test(o.label));
    })()`, { timeout: 3000 }).catch(() => []);
    if (opts.length) break;
  }
  if (!opts.length) {
    await closeOpenMenus(cdp, true);
    return { ok: false, reason: 'No ARIA listbox options rendered' };
  }
  const m = matchOption(desiredValue, opts.map((o) => o.label), field);
  if (!m) {
    await closeOpenMenus(cdp, true);
    return { ok: false, reason: `No ARIA listbox match for "${desiredValue}"` };
  }
  const chosen = opts[m.option.index];
  await dispatchMouseClick(cdp, chosen.cx, chosen.cy);
  await new Promise((r) => setTimeout(r, 220));
  return { ok: true, actual: chosen.label };
}

async function setSpinbutton(cdp, field, desiredValue) {
  const val = String(desiredValue ?? '').trim();
  if (!val) return { ok: false, reason: 'empty_spinbutton_value' };
  const ok = await cdp.evalJs(`(() => {
    const id = ${JSON.stringify(field.id || '')};
    const aid = ${JSON.stringify(field.automationId || '')};
    let el = id ? document.getElementById(id) : null;
    if (!el && aid) el = document.querySelector('[data-automation-id="' + aid.replace(/"/g, '\\"') + '"] [role="spinbutton"], [role="spinbutton"][data-automation-id="' + aid.replace(/"/g, '\\"') + '"]');
    if (!el && ${field.rect ? 'true' : 'false'}) {
      el = [...document.querySelectorAll('[role="spinbutton"]')].find((s) => {
        const r = s.getBoundingClientRect();
        return Math.abs(Math.round(r.left) - ${field.rect?.x ?? -9999}) <= 18 && Math.abs(Math.round(r.top) - ${field.rect?.y ?? -9999}) <= 18;
      });
    }
    if (!el) return false;
    el.scrollIntoView({ behavior: 'instant', block: 'center' });
    el.focus();
    const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (el instanceof HTMLInputElement && s) s.call(el, ${JSON.stringify(val)});
    else el.textContent = ${JSON.stringify(val)};
    el.setAttribute('aria-valuenow', ${JSON.stringify(val)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    return true;
  })()`, { timeout: 3000 }).catch(() => false);
  return ok ? { ok: true, actual: val } : { ok: false, reason: 'spinbutton_not_found' };
}

function loadWorkdayCredential(jobUrl) {
  try {
    const host = new URL(String(jobUrl || '')).hostname.toLowerCase();
    const credPath = path.join(__dirname, '..', 'state', 'autoapply', 'portal-review', 'workday-accounts.json');
    if (!fs.existsSync(credPath)) return null;
    const store = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const entry = store?.[host];
    return entry?.email && entry?.password ? { email: String(entry.email), password: String(entry.password) } : null;
  } catch {
    return null;
  }
}

function saveWorkdayCredential(jobUrl, email, password) {
  try {
    const host = new URL(String(jobUrl || '')).hostname.toLowerCase();
    if (!host || !email || !password) return false;
    const credPath = path.join(__dirname, '..', 'state', 'autoapply', 'portal-review', 'workday-accounts.json');
    fs.mkdirSync(path.dirname(credPath), { recursive: true });
    let store = {};
    if (fs.existsSync(credPath)) {
      try { store = JSON.parse(fs.readFileSync(credPath, 'utf8')) || {}; } catch { store = {}; }
    }
    store[host] = { email: String(email), password: String(password), updatedAt: new Date().toISOString() };
    fs.writeFileSync(credPath, JSON.stringify(store, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

async function tryWorkdayAuthSignIn(cdp, jobUrl, port = DEFAULT_CDP_PORT) {
  let host = '';
  try { host = new URL(String(jobUrl || '')).hostname.toLowerCase(); } catch {}
  const cred = loadWorkdayCredential(jobUrl);
  const cand = loadCandidate();
  const candEmail = String(cand?.personal?.email || process.env.AUTOAPPLY_EMAIL || '').trim();
  const authStartedAt = Date.now() - 10_000;

  await cdp.evalJs(`(() => {
    const ck = document.querySelector('[data-automation-id="legalNoticeAcceptButton"]');
    if (ck) ck.click();
  })()`, { timeout: 2000 }).catch(() => {});

  // 1. Prefer passwordless "Continue with Candidate Profile" if tenant exposes it
  const hasCandidateProfileBtn = await cdp.evalJs(`(() => {
    const btn = [...document.querySelectorAll('button, [role="button"]')].find((b) => /continue with (?:workday )?candidate profile/i.test((b.innerText || '').trim()));
    if (!btn) return false;
    btn.click();
    return true;
  })()`, { timeout: 3000 }).catch(() => false);
  if (hasCandidateProfileBtn && candEmail) {
    await new Promise((r) => setTimeout(r, 1500));
    await cdp.evalJs(`(() => {
      const emailEl = document.querySelector('input[type="email"]:not([data-automation-id="beecatcher"]), input[autocomplete="username"]:not([data-automation-id="beecatcher"])');
      if (emailEl) {
        const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        emailEl.focus();
        if (s) s.call(emailEl, ${JSON.stringify(candEmail)}); else emailEl.value = ${JSON.stringify(candEmail)};
        emailEl.dispatchEvent(new Event('input', { bubbles: true }));
        emailEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const nextBtn = [...document.querySelectorAll('button, input[type="submit"]')].find((b) => /^(?:continue|next|send code|sign in)$/i.test((b.innerText || b.value || '').trim()));
      if (nextBtn) nextBtn.click();
    })()`, { timeout: 3000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 2000));
    const otpMail = await pollWorkdayVerificationEmail({ hostHint: host, sinceMs: authStartedAt, maxWaitMs: 28_000, markConsumed: false }).catch(() => ({ found: false }));
    if (otpMail?.found && otpMail.otpCode) {
      const injected = await cdp.evalJs(`(() => {
        const inp = document.querySelector('input[autocomplete="one-time-code"]:not([data-automation-id="beecatcher"]), input[data-automation-id*="verificationCode" i], input[name*="otp" i], input[id*="otp" i]');
        if (!inp) return false;
        const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        inp.focus();
        if (s) s.call(inp, ${JSON.stringify(otpMail.otpCode)}); else inp.value = ${JSON.stringify(otpMail.otpCode)};
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        const btn = [...document.querySelectorAll('button, input[type="submit"]')].find((b) => /verify|submit|continue|sign in|next/i.test((b.innerText || b.value || '').trim()));
        if (btn) btn.click();
        return true;
      })()`, { timeout: 3000 }).catch(() => false);
      if (injected) recordConsumedOtpCode(otpMail.otpCode);
      await new Promise((r) => setTimeout(r, 3200));
      return { ok: Boolean(injected), mode: injected ? 'candidate_profile_otp' : 'candidate_profile_otp_input_missing' };
    }
  }

  // 2. Stored tenant credentials -> Sign In
  if (cred) {
    await cdp.evalJs(`(() => {
      const link = document.querySelector('[data-automation-id="signInLink"], [data-automation-id="utilityButtonSignIn"]');
      if (link) link.click();
    })()`, { timeout: 2500 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 900));
    const filledCreds = await cdp.evalJs(`(() => {
      const emailEl = document.querySelector('[data-automation-id="email"] input, input[data-automation-id="email"], input[type="email"]:not([data-automation-id="beecatcher"]), input[autocomplete="username"]:not([data-automation-id="beecatcher"])');
      const passEl = document.querySelector('[data-automation-id="password"] input, input[data-automation-id="password"], input[type="password"]:not([data-automation-id="beecatcher"])');
      if (!emailEl || !passEl) return false;
      const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      const setVal = (el, v) => { el.focus(); if (s) s.call(el, v); else el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      setVal(emailEl, ${JSON.stringify(cred.email)});
      setVal(passEl, ${JSON.stringify(cred.password)});
      const btn = document.querySelector('[data-automation-id="signInSubmitButton"], [data-automation-id="click_filter"], button[type="submit"]');
      if (btn) btn.click();
      return Boolean(btn);
    })()`, { timeout: 4000 }).catch(() => false);
    if (filledCreds) {
      await new Promise((r) => setTimeout(r, 3800));
      return { ok: true, mode: 'stored_signin' };
    }
  }

  // 3. No stored credential -> Create Account + save credential + poll IMAP activation/OTP
  if (!candEmail) return { ok: false, reason: 'no_stored_workday_account' };
  const genPassword = process.env.WORKDAY_DEFAULT_PASSWORD || 'Sm#Wd2026!Job';
  const signupSent = await cdp.evalJs(`(() => {
    const createLink = document.querySelector('[data-automation-id="createAccountLink"]');
    if (createLink && !document.querySelector('[data-automation-id="createAccountSubmitButton"]')) createLink.click();
    const emailEl = document.querySelector('[data-automation-id="email"] input, input[data-automation-id="email"], input[type="email"]:not([data-automation-id="beecatcher"]), input[autocomplete="username"]:not([data-automation-id="beecatcher"])');
    const pwEls = [...document.querySelectorAll('input[type="password"]:not([data-automation-id="beecatcher"])')];
    if (!emailEl || pwEls.length < 1) return false;
    const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    const setVal = (el, v) => { el.focus(); if (s) s.call(el, v); else el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); el.dispatchEvent(new FocusEvent('blur', { bubbles: true })); };
    setVal(emailEl, ${JSON.stringify(candEmail)});
    for (const pe of pwEls) setVal(pe, ${JSON.stringify(genPassword)});
    for (const cb of document.querySelectorAll('input[type="checkbox"]')) {
      const txt = (cb.closest('label, [data-automation-id*="checkbox" i], div')?.innerText || '').toLowerCase();
      if (!cb.checked && (/agree|privacy|consent|create account|terms/.test(txt) || cb.required || cb.getAttribute('aria-required') === 'true')) cb.click();
    }
    const sub = document.querySelector('[data-automation-id="createAccountSubmitButton"], [data-automation-id="click_filter"], button[type="submit"]');
    if (!sub) return false;
    sub.click();
    return true;
  })()`, { timeout: 5000 }).catch(() => false);
  if (!signupSent) return { ok: false, reason: cred ? 'workday_signin_inputs_missing' : 'no_stored_workday_account' };
  saveWorkdayCredential(jobUrl, candEmail, genPassword);
  await new Promise((r) => setTimeout(r, 3200));

  const bodyNeedsVerify = await cdp.evalJs(`(() => /check (?:your )?email|verify (?:your )?account|activation link|verification code/i.test(document.body?.innerText || ''))()`, { timeout: 2500 }).catch(() => false);
  if (bodyNeedsVerify && getImapConfig().configured) {
    const mail = await pollWorkdayVerificationEmail({ hostHint: host, sinceMs: authStartedAt, maxWaitMs: 28_000, markConsumed: false }).catch(() => ({ found: false }));
    if (mail?.found && mail.activationUrl) {
      await cdp.evalJs(`(() => { location.href = ${JSON.stringify(mail.activationUrl)}; })()`, { timeout: 3000 }).catch(() => {});
      recordConsumedOtpCode(mail.activationUrl);
      await new Promise((r) => setTimeout(r, 4000));
      if (jobUrl) {
        await cdp.evalJs(`(() => { location.href = ${JSON.stringify(jobUrl)}; })()`, { timeout: 3000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 3500));
      }
      return { ok: true, mode: 'signup_imap_activated' };
    }
    if (mail?.found && mail.otpCode) {
      const injected = await cdp.evalJs(`(() => {
        const inp = document.querySelector('input[autocomplete="one-time-code"]:not([data-automation-id="beecatcher"]), input[data-automation-id*="verificationCode" i]');
        if (!inp) return false;
        const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        inp.focus();
        if (s) s.call(inp, ${JSON.stringify(mail.otpCode)}); else inp.value = ${JSON.stringify(mail.otpCode)};
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        const btn = [...document.querySelectorAll('button, input[type="submit"]')].find((b) => /verify|submit|continue|next/i.test((b.innerText || b.value || '').trim()));
        if (btn) btn.click();
        return true;
      })()`, { timeout: 3000 }).catch(() => false);
      if (injected) recordConsumedOtpCode(mail.otpCode);
      await new Promise((r) => setTimeout(r, 3200));
      return { ok: Boolean(injected), mode: injected ? 'signup_imap_otp' : 'signup_imap_otp_input_missing' };
    }
  }
  return { ok: true, mode: 'signup_submitted' };
}

async function closeOpenMenus(cdp, sendEscape = false) {
  if (sendEscape) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, 2000).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, 2000).catch(() => {});
  }
  await cdp.evalJs(`(() => { try { document.activeElement?.blur?.(); document.body?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); document.body?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); } catch {} })()`, { timeout: 2000 }).catch(() => {});
}

async function readMenuOpts(cdp, fieldId = '') {
  return cdp.evalJs(`(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const isVis = (el) => {
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const itiSel = ${JSON.stringify(ITI_CONTAINER_SELECTOR)};
    const isItiOpt = (el) => Boolean(el && el.closest?.(itiSel));
    const cleanVis = (arr) => arr.filter((o) => !isItiOpt(o) && isVis(o));
    let opts = [];
    const target = ${JSON.stringify(fieldId || '')} ? document.getElementById(${JSON.stringify(fieldId || '')}) : null;
    const ac = target?.getAttribute('aria-controls');
    if (ac) {
      const owned = document.getElementById(ac);
      if (owned && !isItiOpt(owned)) opts = cleanVis([...owned.querySelectorAll('[role="option"], .select__option, [id^="react-select-"][id*="-option-"]')]);
    }
    if (!opts.length && target) {
      const wrap = target.closest('.select__container, .field, [class*="Select"]');
      if (wrap) opts = cleanVis([...wrap.querySelectorAll('.select__menu-list [role="option"], .select__option, [role="listbox"] [role="option"], [id^="react-select-"][id*="-option-"]')]);
    }
    if (!opts.length) {
      opts = cleanVis([...document.querySelectorAll('.select__menu-list [role="option"], .select__option, [class*="select__menu" i] [role="option"], [class*="-menu"] [class*="-option"], [role="listbox"]:not(.iti__country-list) [role="option"], [role="listbox"]:not(.iti__country-list) li, [role="listbox"]:not(.iti__country-list) button, [data-radix-popper-content-wrapper] [role="option"], [id^="downshift-"][role="option"], [id^="react-select-"][id*="-option-"], [id$="-listbox"] li, [id$="-listbox"] [role="option"], [class*="autocomplete" i] [role="option"], [class*="autocomplete" i] li, [class*="suggestion" i] li, [class*="ashby-application-form" i] [role="option"], [class*="ashby-application-form" i] ul li, [class*="ashby" i] [role="option"], [class*="_results_"] button, [class*="_dropdown_"] li, button[class*="_option_"], div[class*="_option_"]')]);
    }
    return opts.map((o, idx) => {
      const r = o.getBoundingClientRect();
      return { idx, label: norm(o.innerText), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), h: r.height };
    }).filter((o) => o.label && !/^(?:no\s+options?|no\s+results?\s+found|loading\.{0,3}|searching\.{0,3}|type\s+to\s+search)$/i.test(o.label));
  })()`, { timeout: 4000 });
}

async function fiberFillByLabel(cdp, labelText, desiredValue) {
  const expr = `(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const needle = norm(${JSON.stringify(String(labelText || '').slice(0, 60))});
    const want = norm(${JSON.stringify(String(desiredValue ?? ''))});
    if (!needle || !want) return JSON.stringify({ ok: false, reason: 'empty-args' });
    const labels = [...document.querySelectorAll('label')].filter((l) => norm(l.innerText).includes(needle.slice(0, 24)));
    const seen = new Set();
    for (const lab of labels.slice(0, 6)) {
      const field = lab.closest('.field, li, div');
      if (!field) continue;
      const ctrl = field.querySelector('.select__control');
      if (!ctrl) continue;
      const cur = norm(ctrl.querySelector('.select__single-value')?.innerText || '');
      if (cur && cur === want) return JSON.stringify({ ok: true, already: true });
      const key = field.getAttribute('class') + '|' + norm(lab.innerText).slice(0, 24);
      if (seen.has(key)) continue;
      seen.add(key);
      const fk = Object.keys(ctrl).find((k) => k.startsWith('__reactFiber$'));
      let f = ctrl[fk];
      for (let hop = 0; hop < 22 && f; hop++) {
        const mp = f.memoizedProps;
        if (mp && Array.isArray(mp.options) && mp.options.length > 0) {
          if (typeof mp.onChange !== 'function') { f = f.return; continue; }
          const opt = mp.options.find((o) => {
            const labRaw = norm((o && o.label) ?? (o && o.value) ?? o).replace(/^\\d+\\s*[.)]\\s*/, '');
            if (labRaw === want) return true;
            if (!labRaw) return false;
            const pref = labRaw.startsWith(want + ' ') || labRaw.startsWith(want + ',') || labRaw.startsWith(want + '.') || labRaw.startsWith(want + '!');
            if (pref) return true;
            return want.length >= 4 && labRaw.startsWith(want);
          });
          if (!opt) { f = f.return; continue; }
          try { mp.onChange(opt, { action: 'select-option' }); } catch (e) { return JSON.stringify({ ok: false, reason: 'onChange:' + e.message.slice(0, 40) }); }
          return JSON.stringify({ ok: true, picked: String(opt.label ?? opt.value).slice(0, 30) });
        }
        f = f.return;
      }
    }
    return JSON.stringify({ ok: false, reason: 'no-fiber-match' });
  })()`;
  const r = await cdp.evalJs(expr, { timeout: 20000 });
  try {
    const j = JSON.parse(r);
    return j;
  } catch { return { ok: false, reason: String(r).slice(0, 50) }; }
}

async function tryReactFiberCombobox(cdp, field, desiredValue) {
  const probe = await cdp.evalJs(`(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const id = ${JSON.stringify(field.id || '')};
    let el = id ? document.getElementById(id) : null;
    if (!el && ${field.rect ? 'true' : 'false'}) {
      el = [...document.querySelectorAll('input, [role="combobox"], .select__control')].find((c) => {
        const b = c.getBoundingClientRect();
        return Math.abs(Math.round(b.left) - ${field.rect?.x ?? -9999}) <= 16 && Math.abs(Math.round(b.top) - ${field.rect?.y ?? -9999}) <= 16;
      });
    }
    const ctrl = el ? (el.closest('.select__control') || el) : null;
    if (!ctrl) return null;
    const fk = Object.keys(ctrl).find((k) => k.startsWith('__reactFiber$'));
    let f = fk ? ctrl[fk] : null;
    for (let hop = 0; hop < 22 && f; hop++) {
      const mp = f.memoizedProps;
      if (mp && Array.isArray(mp.options) && mp.options.length > 0 && typeof mp.onChange === 'function') {
        const labels = mp.options.map((o) => norm((o && o.label) ?? (o && o.value) ?? o));
        return { hop, labels };
      }
      f = f.return;
    }
    return null;
  })()`, { timeout: 4000 }).catch(() => null);

  if (!probe?.labels?.length) return null;
  let m = matchOption(desiredValue, probe.labels, field);
  if (!m && /privacy|consent|declare|acknowledg|terms|agreement/i.test(field.label || '')) {
    m = matchConsentOption(probe.labels);
  }
  if (!m && /school|university|institution|college/i.test(field.label || '')) {
    m = matchUnlistedSchoolOption(probe.labels, desiredValue);
  }
  if (!m && /discipline|major|field of study/i.test(field.label || '')) {
    m = matchOption('Computer Science', probe.labels, field);
  }
  if (!m) return null;

  const commit = await cdp.evalJs(`(() => {
    const id = ${JSON.stringify(field.id || '')};
    let el = id ? document.getElementById(id) : null;
    if (!el && ${field.rect ? 'true' : 'false'}) {
      el = [...document.querySelectorAll('input, [role="combobox"], .select__control')].find((c) => {
        const b = c.getBoundingClientRect();
        return Math.abs(Math.round(b.left) - ${field.rect?.x ?? -9999}) <= 16 && Math.abs(Math.round(b.top) - ${field.rect?.y ?? -9999}) <= 16;
      });
    }
    const ctrl = el ? (el.closest('.select__control') || el) : null;
    if (!ctrl) return { ok: false };
    const fk = Object.keys(ctrl).find((k) => k.startsWith('__reactFiber$'));
    let f = fk ? ctrl[fk] : null;
    for (let hop = 0; hop < 22 && f; hop++) {
      const mp = f.memoizedProps;
      if (mp && Array.isArray(mp.options) && mp.options.length > ${m.option.index} && typeof mp.onChange === 'function') {
        const pickedOpt = mp.options[${m.option.index}];
        mp.onChange(pickedOpt, { action: 'select-option', option: pickedOpt });
        return { ok: true };
      }
      f = f.return;
    }
    return { ok: false };
  })()`, { timeout: 4000 }).catch(() => ({ ok: false }));

  if (!commit?.ok) return null;
  await new Promise((r) => setTimeout(r, 140));
  const verifiedText = await cdp.evalJs(`(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const id = ${JSON.stringify(field.id || '')};
    let el = id ? document.getElementById(id) : null;
    if (!el && ${field.rect ? 'true' : 'false'}) {
      el = [...document.querySelectorAll('input, [role="combobox"], .select__control')].find((c) => {
        const b = c.getBoundingClientRect();
        return Math.abs(Math.round(b.left) - ${field.rect?.x ?? -9999}) <= 16 && Math.abs(Math.round(b.top) - ${field.rect?.y ?? -9999}) <= 16;
      });
    }
    const ctrl = el ? (el.closest('.select__control') || el) : null;
    if (!ctrl) return '';
    return norm(ctrl.querySelector('.select__single-value, [class*="singleValue"]')?.innerText || [...ctrl.querySelectorAll('.select__multi-value__label')].map((x) => x.innerText).join(', '));
  })()`, { timeout: 2500 }).catch(() => '');
  if (!verifiedText) return null;
  return { ok: true, actual: verifiedText, method: 'fiber_match' };
}

const AX_HINTS_PATH = path.join(__dirname, '..', 'state', 'autoapply', 'ax-selector-hints.json');
const AX_HINTS_TTL_MS = 14 * 86400_000;

/** Read a bounded, TTL-checked self-healed AX selector hint (Agentic Plan Caching / Stagehand pattern). */
export function readAxSelectorHint(labelText, hintsPath = AX_HINTS_PATH) {
  const key = String(labelText || '').replace(/\*+$/, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 80);
  if (key.length < 3 || !hintsPath || !fs.existsSync(hintsPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(hintsPath, 'utf8'));
    const hit = data?.[key];
    if (!hit || (Date.now() - Number(hit.ts || 0)) > AX_HINTS_TTL_MS) return null;
    return hit;
  } catch {
    return null;
  }
}

/** Persist a self-healed AX selector hint (bounded to 300 newest entries). */
export function writeAxSelectorHint(labelText, role, name, hintsPath = AX_HINTS_PATH) {
  const key = String(labelText || '').replace(/\*+$/, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 80);
  if (key.length < 3 || !hintsPath || !name) return false;
  try {
    let data = {};
    if (fs.existsSync(hintsPath)) {
      try { data = JSON.parse(fs.readFileSync(hintsPath, 'utf8')) || {}; } catch { data = {}; }
    }
    data[key] = { role: String(role || ''), name: String(name || '').slice(0, 120), ts: Date.now() };
    const entries = Object.entries(data).sort((a, b) => Number(b[1]?.ts || 0) - Number(a[1]?.ts || 0)).slice(0, 300);
    fs.mkdirSync(path.dirname(hintsPath), { recursive: true });
    fs.writeFileSync(hintsPath, JSON.stringify(Object.fromEntries(entries), null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

async function tryAccessibilityTreeRect(cdp, labelText) {
  const targetLbl = String(labelText || '').replace(/\*+$/, '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (targetLbl.length < 3) return null;
  const cachedHint = readAxSelectorHint(targetLbl);
  try {
    await cdp.send('DOM.enable', {}, 3000);
    await cdp.send('Accessibility.enable', {}, 3000);
    const tree = await cdp.send('Accessibility.getFullAXTree', { max_depth: 12 }, 5000);
    const nodes = tree?.result?.nodes || tree?.nodes || [];
    const match = (cachedHint && nodes.find((n) => {
      const role = String(n?.role?.value || '').toLowerCase();
      const name = String(n?.name?.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return role === cachedHint.role && name === cachedHint.name.toLowerCase();
    })) || nodes.find((n) => {
      const role = String(n?.role?.value || '').toLowerCase();
      if (!/textbox|combobox|listbox|checkbox|radio/.test(role)) return false;
      const name = String(n?.name?.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return name && (name === targetLbl || name.startsWith(targetLbl.slice(0, 22)) || targetLbl.startsWith(name.slice(0, 22)));
    });
    if (!match?.backendDOMNodeId) return null;
    const box = await cdp.send('DOM.getBoxModel', { backendNodeId: match.backendDOMNodeId }, 3000);
    const q = box?.result?.model?.border || box?.model?.border;
    if (!Array.isArray(q) || q.length < 8) return null;
    writeAxSelectorHint(targetLbl, String(match?.role?.value || '').toLowerCase(), String(match?.name?.value || '').replace(/\s+/g, ' ').trim());
    return { x: Math.round(q[0]), y: Math.round(q[1]), cx: Math.round((q[0] + q[2]) / 2), cy: Math.round((q[1] + q[5]) / 2) };
  } catch {
    return null;
  }
}

async function setCombobox(cdp, field, desiredValue, opts = {}) {
  if (!opts.skipFiber) {
    const fiberRes = await tryReactFiberCombobox(cdp, field, desiredValue).catch(() => null);
    if (fiberRes?.ok) return fiberRes;
  }

  await cdp.send('Page.bringToFront', {}, 3000).catch(() => {});
  await closeOpenMenus(cdp);
  let coords = await cdp.evalJs(`(() => {
    document.documentElement.style.scrollBehavior = 'auto';
    if (document.body) document.body.style.scrollBehavior = 'auto';
    const roots = [document];
    const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } } };
    walk(document);
    const all = roots.flatMap((r) => [...r.querySelectorAll('input, [role="combobox"], .select__control')]);
    const normLbl = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const wantLbl = normLbl(${JSON.stringify(String(field.label || '').replace(/\*+$/, '').slice(0, 60))});
    const wantName = ${JSON.stringify(field.name || '')};
    const wrapLabelMatch = (c) => {
      if (!wantLbl || wantLbl.length < 3) return false;
      const w = c.closest('[class*="ashby-application-form-field"], .field, fieldset, [class*="Field"], [data-automation-id^="formField-"]');
      if (!w) return false;
      const hd = w.querySelector('.ashby-application-form-question-title, label, legend, [class*="label" i], [class*="question" i]');
      const t = normLbl(hd?.innerText || hd?.textContent || '');
      return Boolean(t && (t === wantLbl || t.startsWith(wantLbl) || wantLbl.startsWith(t)));
    };
    const el = all.find((c) => {
      if (${JSON.stringify(field.id || '')} && c.id === ${JSON.stringify(field.id || '')}) return true;
      if (wantName && c.getAttribute?.('name') === wantName) return true;
      const b = c.getBoundingClientRect();
      return Math.abs(Math.round(b.left) - ${field.rect?.x ?? -9999}) <= 16 && Math.abs(Math.round(b.top) - ${field.rect?.y ?? -9999}) <= 16;
    }) || (wantLbl.length >= 3 ? all.find((c) => c.type !== 'hidden' && c.type !== 'file' && wrapLabelMatch(c)) : null);
    if (!el) return null;
    const clickBox = el.closest('.select__control') || el;
    clickBox.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
    let r = clickBox.getBoundingClientRect();
    if (r.top < 20 || r.bottom > window.innerHeight - 20) {
      window.scrollBy({ top: r.top - window.innerHeight / 2, behavior: 'instant' });
      r = clickBox.getBoundingClientRect();
    }
    const ind = clickBox.querySelector('.select__dropdown-indicator, [class*="indicatorContainer"]');
    const ir = ind ? ind.getBoundingClientRect() : null;
    const innerInput = el.tagName === 'INPUT' ? el : (el.closest('.select__control') || el).querySelector('input');
    return {
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
      icx: ir ? Math.round(ir.left + ir.width / 2) : null,
      icy: ir ? Math.round(ir.top + ir.height / 2) : null,
      inViewport: r.top >= 0 && r.bottom <= window.innerHeight,
      isInput: Boolean(innerInput),
      inputId: innerInput?.id || '',
    };
  })()`, { timeout: 4000 });
  if (!coords) {
    const fb = await fiberFillByLabel(cdp, field.label || field.name || '', desiredValue);
    if (fb?.ok) return { ok: true, actual: fb.picked || desiredValue, rule: 'fiber_by_label' };
    const axRect = await tryAccessibilityTreeRect(cdp, field.label || field.name || '');
    if (axRect) {
      coords = { cx: axRect.cx, cy: axRect.cy, icx: null, icy: null, inViewport: true, isInput: true };
    } else {
      return { ok: false, reason: 'Combobox coords missing' };
    }
  }

  await new Promise((r) => setTimeout(r, 120));
  const settledCoords = await cdp.evalJs(`(() => {
    const id = ${JSON.stringify(field.id || '')};
    const el = id ? document.getElementById(id) : null;
    if (!el) return null;
    const clickBox = el.closest('.select__control') || el;
    const r = clickBox.getBoundingClientRect();
    const ind = clickBox.querySelector('.select__dropdown-indicator, [class*="indicatorContainer"]');
    const ir = ind ? ind.getBoundingClientRect() : null;
    return {
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
      icx: ir ? Math.round(ir.left + ir.width / 2) : null,
      icy: ir ? Math.round(ir.top + ir.height / 2) : null,
      inViewport: r.top >= 0 && r.bottom <= window.innerHeight,
    };
  })()`, { timeout: 2500 }).catch(() => null);
  if (settledCoords && (Math.abs(settledCoords.cx - coords.cx) > 3 || Math.abs(settledCoords.cy - coords.cy) > 3)) {
    coords = { ...coords, ...settledCoords };
  }
  if (coords.inViewport) {
    await dispatchMouseClick(cdp, coords.cx, coords.cy);
    await new Promise((r) => setTimeout(r, 240));
  }

  let menuOpts = await readMenuOpts(cdp, field.id);
  if (!menuOpts?.length && coords.icx !== null && coords.inViewport) {
    await dispatchMouseClick(cdp, coords.icx, coords.icy);
    await new Promise((r) => setTimeout(r, 240));
    menuOpts = await readMenuOpts(cdp, field.id);
  }

  const focusTargetId = coords.inputId || field.id || '';
  const targetFocused = await cdp.evalJs(`(() => {
    const id = ${JSON.stringify(focusTargetId)};
    const el = id ? document.getElementById(id) : null;
    const inp = el?.tagName === 'INPUT' ? el : el?.querySelector?.('input');
    if (!inp) return false;
    inp.focus({ preventScroll: true });
    return document.activeElement === inp;
  })()`, { timeout: 3000 });

  if (!menuOpts?.length && targetFocused) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
    await new Promise((r) => setTimeout(r, 240));
    menuOpts = await readMenuOpts(cdp, field.id);
  }
  const isSchool = /school|university|institution|college/i.test(field.label || '');
  const isConsent = /privacy|consent|declare|acknowledg|terms|agreement/i.test(field.label || '');
  // pickComboMatch must be declared before its first use (was a TDZ bug killing combobox fills)
  const pickComboMatch = (optsList) => {
    const labels = optsList.map((o) => o.label);
    return (
      matchOption(desiredValue, labels, field) ||
      (isConsent ? matchConsentOption(labels) : null) ||
      (isSchool ? matchUnlistedSchoolOption(labels, desiredValue) : null)
    );
  };
  // Virtualized/long .select__menu-list step-scroll fallback absorbed from shin-drive.mjs
  if (!menuOpts?.length || !pickComboMatch(menuOpts)) {
    for (let step = 0; step < 5; step++) {
      await cdp.evalJs(`(() => {
        const list = [...document.querySelectorAll('.select__menu-list, [role="listbox"]')].find((m) => m.getBoundingClientRect().height > 0 && !m.closest(${JSON.stringify(ITI_CONTAINER_SELECTOR)}));
        if (!list) return false;
        list.scrollTop = ${step === 0 ? '0' : 'list.scrollTop + Math.max(180, list.clientHeight)'};
        return true;
      })()`, { timeout: 2500 }).catch(() => false);
      await new Promise((r) => setTimeout(r, 220));
      const scanned = await readMenuOpts(cdp, field.id);
      if (scanned?.length && pickComboMatch(scanned)) {
        menuOpts = scanned;
        break;
      }
    }
  }

  if (!menuOpts?.length) {
    // Remix-CSS react-select single-option dropdowns sometimes ignore unfocused CDP clicks/ArrowDown unless .select__control receives mousedown+mouseup+click.
    await cdp.evalJs(`(() => {
      const id = ${JSON.stringify(field.id || '')};
      const el = id ? document.getElementById(id) : null;
      const box = el?.closest('.select__control') || el;
      if (!box) return false;
      for (const t of ['mousedown', 'mouseup', 'click']) {
        box.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, button: 0 }));
      }
      return true;
    })()`, { timeout: 2500 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 220));
    menuOpts = await readMenuOpts(cdp, field.id);
  }

  if (!menuOpts?.length && isConsent) {
    await new Promise((r) => setTimeout(r, 320));
    menuOpts = await readMenuOpts(cdp, field.id);
    if (!menuOpts?.length && targetFocused) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
      await new Promise((r) => setTimeout(r, 260));
      menuOpts = await readMenuOpts(cdp, field.id);
    }
  }

  if ((!menuOpts?.length || menuOpts.length > 12 || !pickComboMatch(menuOpts)) && coords.isInput) {
    // Re-click control + focus input directly in case initial focus was intercepted by React-Select wrapper
    if (!targetFocused && coords.inViewport) {
      await dispatchMouseClick(cdp, coords.cx, coords.cy);
      await new Promise((r) => setTimeout(r, 150));
      await cdp.evalJs(`(() => {
        const id = ${JSON.stringify(focusTargetId)};
        const el = id ? document.getElementById(id) : null;
        const inp = el?.tagName === 'INPUT' ? el : el?.querySelector?.('input');
        if (inp) inp.focus({ preventScroll: true });
      })()`, { timeout: 2000 }).catch(() => {});
    }
    const needles = [];
    const addNeedle = (s) => {
      const clean = String(s || '').replace(/[,;]+$/g, '').trim().slice(0, 24);
      if (clean && !needles.includes(clean)) needles.push(clean);
    };
    addNeedle(String(desiredValue).split(/[,(]/)[0]);
    if (/discipline|major|field of study/i.test(field.label || '') && /computer science/i.test(String(desiredValue))) {
      addNeedle('Computer Science');
    }
    if (/location|city/i.test(field.label || '')) {
      if (/bengaluru|bangalore/i.test(String(desiredValue))) addNeedle('Bangalore');
      addNeedle('India');
    }
    if (String(desiredValue).includes(' ')) addNeedle(String(desiredValue).split(/[\s,]+/)[0]);
    if (isSchool) { addNeedle('Chitkara'); addNeedle('Not Listed'); addNeedle('Other'); }

    let bestRenderedOpts = menuOpts;
    for (const needle of needles) {
      // Clear previous typeahead needle so consecutive queries never concatenate (e.g. "Chitkara UniversityChitkara").
      await cdp.evalJs(`(() => {
        const raw = ${JSON.stringify(focusTargetId)} ? document.getElementById(${JSON.stringify(focusTargetId)}) : document.activeElement;
        const el = raw?.tagName === 'INPUT' ? raw : (raw?.querySelector?.('input') || document.activeElement);
        if (!el || !('value' in el)) return;
        el.focus({ preventScroll: true });
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(el, ''); else el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`, { timeout: 2500 }).catch(() => {});

      await cdp.send('Input.insertText', { text: needle }, 4000);
      let curOpts = [];
      for (let waitTry = 0; waitTry < 6; waitTry++) {
        await new Promise((r) => setTimeout(r, isSchool || /location|city|where are you|based/i.test(field.label || '') ? 600 : 400));
        curOpts = await readMenuOpts(cdp, field.id);
        if (curOpts?.length && !/loading|searching/i.test(curOpts[0].label)) break;
        if (waitTry === 0 && !curOpts?.length) {
          await cdp.evalJs(`(() => {
            const el = ${JSON.stringify(field.id || '')} ? document.getElementById(${JSON.stringify(field.id || '')}) : document.activeElement;
            if (!el || !('value' in el)) return;
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter && el.value !== ${JSON.stringify(needle)}) setter.call(el, ${JSON.stringify(needle)});
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(needle)} }));
          })()`, { timeout: 2000 }).catch(() => {});
        }
        if (waitTry === 1 && !curOpts?.length) {
          // Async React-Select location typeaheads sometimes require ArrowDown to pop fetched suggestions
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
        }
      }
      if (curOpts?.length) bestRenderedOpts = curOpts;
      if (curOpts?.length && pickComboMatch(curOpts)) {
        menuOpts = curOpts;
        break;
      }
    }
    if (!menuOpts?.length && bestRenderedOpts?.length) menuOpts = bestRenderedOpts;
    if (!menuOpts?.length && needles[0]) {
      // Locate target input by id, name, or rect (never fall back blindly to document.activeElement/body when Ashby omits id).
      const targetFocused = await cdp.evalJs(`(() => {
        const id = ${JSON.stringify(field.id || '')};
        const name = ${JSON.stringify(field.name || '')};
        let el = id ? document.getElementById(id) : null;
        if (!el && name) el = document.querySelector('input[name="' + name.replace(/"/g, '\\"') + '"]');
        if (!el && ${field.rect ? 'true' : 'false'}) {
          el = [...document.querySelectorAll('input, [role="combobox"]')].find((cand) => {
            const b = cand.getBoundingClientRect();
            return Math.abs(Math.round(b.left) - ${field.rect?.x ?? -9999}) <= 18 && Math.abs(Math.round(b.top) - ${field.rect?.y ?? -9999}) <= 18;
          });
        }
        if (!el) {
          const wantLbl = String(${JSON.stringify(String(field.label || '').replace(/\*+$/, '').slice(0, 60))}).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          if (wantLbl.length >= 3) {
            el = [...document.querySelectorAll('input:not([type="hidden"]):not([type="file"]), [role="combobox"]')].find((cand) => {
              const w = cand.closest('[class*="ashby-application-form-field"], .field, fieldset, [class*="Field"], [data-automation-id^="formField-"]');
              const hd = w?.querySelector('.ashby-application-form-question-title, label, legend, [class*="label" i], [class*="question" i]');
              const t = String(hd?.innerText || hd?.textContent || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
              return Boolean(t && (t === wantLbl || t.startsWith(wantLbl) || wantLbl.startsWith(t)));
            }) || null;
          }
        }
        if (!el) return false;
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
        const c = el.closest('.select__control') || el.parentElement;
        if (c) c.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        el.focus({ preventScroll: true });
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter && el.tagName === 'INPUT') setter.call(el, '');
        else if (el.tagName === 'INPUT') el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`, { timeout: 2500 }).catch(() => false);
      if (targetFocused) {
        const probeWord = /location|city|where are you|based/i.test(field.label || '') ? needles[0].split(',')[0].trim() : needles[0];
        await new Promise((r) => setTimeout(r, 320));
        for (const ch of probeWord.slice(0, 18)) {
          const vk = ch.toUpperCase().charCodeAt(0);
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, 2000).catch(() => {});
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, 2000).catch(() => {});
          await new Promise((r) => setTimeout(r, 45));
        }
        for (let wp = 0; wp < 3; wp++) {
          await new Promise((r) => setTimeout(r, wp === 0 ? 700 : 500));
          menuOpts = await readMenuOpts(cdp, field.id);
          if (menuOpts?.length) break;
        }
        if (!menuOpts?.length && /location|city|where are you|based/i.test(field.label || '')) {
          // Keyboard ArrowDown+Enter fallback for Ashby/custom geo popups lacking standard ARIA listbox markup.
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
          await new Promise((r) => setTimeout(r, 240));
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 2000).catch(() => {});
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 2000).catch(() => {});
          await new Promise((r) => setTimeout(r, 380));
          const kbCommitted = await cdp.evalJs(`(() => {
            const id = ${JSON.stringify(field.id || '')};
            const name = ${JSON.stringify(field.name || '')};
            let el = id ? document.getElementById(id) : null;
            if (!el && name) el = document.querySelector('input[name="' + name.replace(/"/g, '\\"') + '"]');
            if (!el && ${field.rect ? 'true' : 'false'}) {
              el = [...document.querySelectorAll('input, [role="combobox"]')].find((cand) => {
                const b = cand.getBoundingClientRect();
                return Math.abs(Math.round(b.left) - ${field.rect?.x ?? -9999}) <= 18 && Math.abs(Math.round(b.top) - ${field.rect?.y ?? -9999}) <= 18;
              });
            }
            if (!el) {
              const wantLbl = String(${JSON.stringify(String(field.label || '').replace(/\*+$/, '').slice(0, 60))}).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
              if (wantLbl.length >= 3) {
                el = [...document.querySelectorAll('input:not([type="hidden"]):not([type="file"]), [role="combobox"]')].find((cand) => {
                  const w = cand.closest('[class*="ashby-application-form-field"], .field, fieldset, [class*="Field"], [data-automation-id^="formField-"]');
                  const hd = w?.querySelector('.ashby-application-form-question-title, label, legend, [class*="label" i], [class*="question" i]');
                  const t = String(hd?.innerText || hd?.textContent || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
                  return Boolean(t && (t === wantLbl || t.startsWith(wantLbl) || wantLbl.startsWith(t)));
                }) || null;
              }
            }
            const ctrl = el ? (el.closest('.select__control, [class*="ashby-application-form-field"]') || el.parentElement) : null;
            const sv = ctrl ? String(ctrl.querySelector('.select__single-value, [class*="singleValue"]')?.innerText || '').trim() : '';
            return sv || String(el?.value || '').trim();
          })()`, { timeout: 2000 }).catch(() => '');
          if (kbCommitted && /bengaluru|bangalore|karnataka|india/i.test(kbCommitted)) {
            return { ok: true, actual: kbCommitted, method: 'typeahead_arrow_enter' };
          }
        }
        if (menuOpts?.length && pickComboMatch(menuOpts) && /location|city/i.test(field.label || '')) {
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 2000).catch(() => {});
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 2000).catch(() => {});
          await new Promise((r) => setTimeout(r, 350));
          const enterCommitted = await cdp.evalJs(`(() => {
            const el = ${JSON.stringify(field.id || '')} ? document.getElementById(${JSON.stringify(field.id || '')}) : null;
            const ctrl = el ? (el.closest('.select__control') || el.parentElement) : null;
            const sv = ctrl ? String(ctrl.querySelector('.select__single-value, [class*="singleValue"]')?.innerText || '').trim() : '';
            return sv || (el && el.value && /bengaluru|bangalore|india/i.test(el.value) ? el.value : '');
          })()`, { timeout: 2000 }).catch(() => '');
          if (enterCommitted && /bengaluru|bangalore|india/i.test(enterCommitted)) {
            return { ok: true, actual: enterCommitted, method: 'typeahead_enter' };
          }
        }
      }
    }
  }

  // Virtualized/long .select__menu-list step-scroll fallback absorbed from shin-drive.mjs
  if (!menuOpts?.length || !pickComboMatch(menuOpts)) {
    for (let step = 0; step < 5; step++) {
      await cdp.evalJs(`(() => {
        const list = [...document.querySelectorAll('.select__menu-list, [role="listbox"]')].find((m) => m.getBoundingClientRect().height > 0 && !m.closest(${JSON.stringify(ITI_CONTAINER_SELECTOR)}));
        if (!list) return false;
        list.scrollTop = ${step === 0 ? '0' : 'list.scrollTop + Math.max(180, list.clientHeight)'};
        return true;
      })()`, { timeout: 2500 }).catch(() => false);
      await new Promise((r) => setTimeout(r, 220));
      const scanned = await readMenuOpts(cdp, field.id);
      if (scanned?.length && pickComboMatch(scanned)) {
        menuOpts = scanned;
        break;
      }
    }
  }

  if (!menuOpts?.length) {
    await closeOpenMenus(cdp);
    return { ok: false, reason: 'No dropdown options rendered' };
  }

  const m = pickComboMatch(menuOpts);
  if (!m) {
    await closeOpenMenus(cdp);
    return { ok: false, reason: `Combobox option mismatch for "${desiredValue}" (saw: ${menuOpts.slice(0, 4).map((o) => o.label).join(' | ')})` };
  }

  const chosen = menuOpts[m.option.index];
  await dispatchMouseClick(cdp, chosen.cx, chosen.cy);
  await new Promise((r) => setTimeout(r, 240));
  // Verify React-Select committed the chip; retry direct DOM option click + keyboard Enter if click left value blank.
  let committed = await cdp.evalJs(`(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const el = ${JSON.stringify(field.id || '')} ? document.getElementById(${JSON.stringify(field.id || '')}) : null;
    const ctrl = el ? (el.closest('.select__control') || el) : null;
    const sv = ctrl ? norm(ctrl.querySelector('.select__single-value, [class*="singleValue"]')?.innerText || '') : '';
    return { hasCtrl: Boolean(ctrl && ctrl.classList?.contains('select__control')), sv };
  })()`, { timeout: 2500 }).catch(() => null);
  if (committed?.hasCtrl && !committed.sv) {
    await cdp.evalJs(`(() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const want = ${JSON.stringify(chosen.label.toLowerCase())};
      const opt = [...document.querySelectorAll('.select__option, [role="option"]')].find((o) => norm(o.innerText).toLowerCase() === want);
      if (opt) {
        opt.scrollIntoView({ behavior: 'instant', block: 'nearest' });
        for (const t of ['mousedown', 'mouseup', 'click']) opt.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, button: 0 }));
      }
    })()`, { timeout: 2500 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 180));
    committed = await cdp.evalJs(`(() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const el = ${JSON.stringify(field.id || '')} ? document.getElementById(${JSON.stringify(field.id || '')}) : null;
      const ctrl = el ? (el.closest('.select__control') || el) : null;
      const sv = ctrl ? norm(ctrl.querySelector('.select__single-value, [class*="singleValue"]')?.innerText || '') : '';
      return { hasCtrl: Boolean(ctrl && ctrl.classList?.contains('select__control')), sv };
    })()`, { timeout: 2500 }).catch(() => null);
  }
  if (committed?.hasCtrl && !committed.sv && targetFocused) {
    await dispatchMouseClick(cdp, coords.cx, coords.cy);
    await new Promise((r) => setTimeout(r, 150));
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, 2000).catch(() => {});
    await new Promise((r) => setTimeout(r, 120));
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 2000).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 2000).catch(() => {});
    await new Promise((r) => setTimeout(r, 180));
    committed = await cdp.evalJs(`(() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const el = ${JSON.stringify(field.id || '')} ? document.getElementById(${JSON.stringify(field.id || '')}) : null;
      const ctrl = el ? (el.closest('.select__control') || el) : null;
      const sv = ctrl ? norm(ctrl.querySelector('.select__single-value, [class*="singleValue"]')?.innerText || '') : '';
      return { hasCtrl: Boolean(ctrl && ctrl.classList?.contains('select__control')), sv };
    })()`, { timeout: 2500 }).catch(() => null);
  }
  if (committed?.hasCtrl && !committed.sv) {
    return { ok: false, reason: `react_select_not_committed: ${chosen.label}` };
  }
  return { ok: true, actual: committed?.sv || chosen.label };
}

/**
 * Fiber commit for GH embed react-select question comboboxes: the blind
 * valueTracker/typing path leaves GH's form store unsynced (WAVE-112 churn:
 * submit blocked with 'This field is required.' despite visible values).
 * Walk the fiber to the react-select node with options+onChange and commit the
 * matching option object natively (same pattern as the country rescue below,
 * WAVE-106). Grounded values only — caller already resolved them.
 */
async function fiberSelectCommit(cdp, field, value) {
  const label = String(field.label || field.name || '').replace(/\s+/g, ' ').trim();
  const want = String(value ?? '').trim();
  if (!label || !want) return { ok: false, reason: 'fiberSelectCommit: no label/value' };
  const isLoc = /location|city/i.test(label);
  const js = [
    '(() => {',
    "  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();",
    '  const label = ' + JSON.stringify(label.toLowerCase()) + ';',
    '  const want = ' + JSON.stringify(want.toLowerCase()) + ';',
    '  const isLoc = ' + JSON.stringify(isLoc) + ';',
    "  let ctrl = null;",
    '  // anchor on the smallest label element matching, then find the control in its field',
    "  const labels = [...document.querySelectorAll('label, .label, [id$=\"-label\"]')];",
    '  let bestLab = null;',
    '  for (const l of labels) {',
    '    const t = norm(l.innerText).toLowerCase();',
    '    if (t === label || (t.length > 6 && t.includes(label)) || (label.length > 6 && label.includes(t))) { if (!bestLab || t.length < norm(bestLab.innerText).length) bestLab = l; }',
    '  }',
    '  if (bestLab) {',
    "    const field = bestLab.closest('.field, li, div') || bestLab.parentElement;",
    '    ctrl = field ? field.querySelector(".select__control") : null;',
    '  }',
    '  if (!ctrl) {',
    '    // fallback: control whose own wrap text is the smallest containing label',
    "    let bestLen = 1e9;",
    "    for (const c of [...document.querySelectorAll('.select__control')]) {",
    '      let w = c.parentElement;',
    '      for (let k = 0; w && k < 10; k++) {',
    '        const t = norm(w.innerText).toLowerCase();',
    '        if (w.children.length && t.includes(label) && t.length < bestLen) { bestLen = t.length; ctrl = c; }',
    '        w = w.parentElement;',
    '      }',
    '    }',
    '  }',
    '  if (!ctrl) return JSON.stringify({ ok: false, reason: "ctrl not found: " + label.slice(0, 30) });',
    '  const vc = ctrl.querySelector(".select__value-container") || ctrl;',
    '  const fk = Object.keys(vc).find((k) => k.startsWith("__reactFiber$"));',
    '  if (!fk) return JSON.stringify({ ok: false, reason: "no fiber" });',
    '  let f = vc[fk];',
    '  for (let hop = 0; hop < 40 && f; hop++) {',
    '    const p = f.memoizedProps;',
    "    if (p && typeof p.onChange === 'function' && Array.isArray(p.options) && p.options.length) {",
    '      let opt = p.options.find((o) => norm(o.label || o.placeName || o.city || o.value || "").toLowerCase() === want);',
    '      if (!opt) { const cands = p.options.filter((o) => norm(o.label || o.placeName || o.city || o.value || "").toLowerCase().includes(want)); if (cands.length) opt = cands.sort((a, b) => norm(a.label || a.placeName || a.city || a.value || "").length - norm(b.label || b.placeName || b.city || b.value || "").length)[0]; }',
    '      if (!opt) return JSON.stringify({ ok: false, reason: "no option for " + want.slice(0, 24), opts: p.options.slice(0, 8).map((o) => norm(o.label || o.placeName || o.city || o.value || "").slice(0, 24)) });',
    '      try { p.onChange(opt, { action: "select-option", option: opt }); return JSON.stringify({ ok: true, actual: norm(opt.label || opt.placeName || opt.city || opt.value || "").slice(0, 60), hop }); } catch (e) { return JSON.stringify({ ok: false, reason: "onChange err: " + e.message.slice(0, 50) }); }',
    '    }',
    '    f = f.return;',
    '  }',
  '    return JSON.stringify({ ok: false, reason: "no onChange+options node" });',
  '})()',
  ].join('\n');
  const res = await cdp.evalJs(js, { timeout: 8000 }).catch((e) => JSON.stringify({ ok: false, reason: 'eval err: ' + e.message.slice(0, 50) }));
  try { return JSON.parse(res); } catch { return { ok: false, reason: 'bad json' }; }
}

/**
 * Execute blind-first form filling, optional submit with Network POST verification, and confirmation recording.
 */
export async function fillTab(opts = {}) {
  JS_CLICKS = Boolean(opts.jsClicks);
  const port = Number(opts.port || DEFAULT_CDP_PORT);
  const targets = await listTargets(port);
  const target = pickTarget(targets, opts);
  if (!target) throw new Error('No page target found on CDP port ' + port);
  await activateTab(target.id, port).catch(() => {});

  let beforeReport = await inspectTab({ ...opts, port, targetId: target.id });
  if (!opts.dryRun && beforeReport.embedUrl && beforeReport.embedUrl !== beforeReport.url && /(?:greenhouse\.io\/embed|ashbyhq\.com|jobs\.lever\.co)/i.test(beforeReport.embedUrl)) {
    await navigateTab(target.id, beforeReport.embedUrl, port).catch(() => {});
    beforeReport = await inspectTab({ ...opts, port, targetId: target.id });
  }
  if (beforeReport.pageState === 'UNKNOWN' || beforeReport.fields.length < 2) {
    const preCdp = await connectCdp(target.webSocketDebuggerUrl).catch(() => null);
    if (preCdp) {
      try {
        if (/myworkday(?:jobs|site)\.com/i.test(beforeReport.url || opts.url || '') && !(beforeReport.buttons || []).some((b) => /^apply$/i.test(b.text.trim()))) {
          for (let h = 0; h < 6; h++) {
            await new Promise((r) => setTimeout(r, 850));
            const hydrated = await preCdp.evalJs(`Boolean(document.querySelector('[data-automation-id="applyManually"], [data-automation-id="adventureButton"], [data-automation-id="createAccountSubmitButton"], [data-automation-id="signInSubmitButton"], [data-automation-id^="formField-"]'))`, { timeout: 2000 }).catch(() => false);
            if (hydrated) break;
          }
        }
        const entered = await preCdp.evalJs(`(() => {
          const u = location.href;
          if (/smartrecruiters\\.com/i.test(u) && !/\\/oneclick-ui\\//i.test(u)) {
            const ck = [...document.querySelectorAll('button')].find((b) => /confirm my choices|accept all cookies/i.test(b.innerText || ''));
            if (ck) ck.click();
            const intr = document.querySelector('a#st-apply, a.js-oneclick, [data-test="apply-button"]') || [...document.querySelectorAll('a, button, spl-button, oc-button')].find((b) => /i.?m interested|apply now/i.test(b.innerText || ''));
            if (intr) { intr.removeAttribute('target'); intr.scrollIntoView({ block: 'center' }); intr.click(); return 'sr_interested'; }
          }
          if (/teamtailor\\.com/i.test(u) || /teamtailor/i.test(${JSON.stringify(opts.url || '')}) || Boolean(document.querySelector('meta[name*="teamtailor" i], [data-controller*="teamtailor" i], link[href*="teamtailor"], script[src*="teamtailor"]'))) {
            const ap = document.querySelector('[data-action*="apply" i], a[href*="#apply"], a[href*="/applications/new"]') || [...document.querySelectorAll('a, button')].find((b) => /^apply(?:\\s+for\\s+this\\s+job|\\s+now)?$/i.test((b.innerText || '').trim()));
            if (ap) { ap.scrollIntoView({ block: 'center' }); ap.click(); return 'teamtailor_apply'; }
          }
          if (/myworkday(?:jobs|site)\\.com/i.test(u)) {
            const wdCookie = document.querySelector('[data-automation-id="legalNoticeAcceptButton"]') || [...document.querySelectorAll('button')].find((b) => /^accept cookies$/i.test((b.innerText || '').trim()));
            if (wdCookie) wdCookie.click();
            const man = document.querySelector('[data-automation-id="applyManually"]');
            if (man) { man.click(); return 'workday_apply_manually'; }
            const wd = document.querySelector('[data-automation-id="adventureButton"]') || [...document.querySelectorAll('a, button')].find((b) => /^apply$/i.test((b.innerText || '').trim()));
            if (wd) { wd.click(); return 'workday_adventure'; }
          }
          if (/\\.breezy\\.hr\\/p\\/[^/]+(?<!\\/apply)\\/?(?:\\?.*)?$/i.test(u)) {
            location.href = u.replace(/\\/?(?:\\?.*)?$/, '/apply');
            return 'breezy_apply_nav';
          }
          if (/jobs\\.ashbyhq\\.com\\/[^/]+\\/[0-9a-f-]{36}(?<!\\/application)\\/?(?:\\?.*)?$/i.test(u)) {
            location.href = u.replace(/\\/?(?:\\?.*)?$/, '/application');
            return 'ashby_app_nav';
          }
          if (/jobs\\.lever\\.co\\/[^/]+\\/[0-9a-f-]{36}(?<!\\/apply)\\/?(?:\\?.*)?$/i.test(u)) {
            location.href = u.replace(/\\/?(?:\\?.*)?$/, '/apply');
            return 'lever_apply_nav';
          }
          return '';
        })()`, { timeout: 6000 }).catch(() => '');
        if (entered) {
          const maxWaitMs = entered.startsWith('sr_') || entered.startsWith('workday_') ? 6000 : 3200;
          const pollDeadline = Date.now() + maxWaitMs;
          while (Date.now() < pollDeadline) {
            await new Promise((r) => setTimeout(r, 900));
            if (entered === 'workday_adventure') {
              await preCdp.evalJs(`(() => { const m = document.querySelector('[data-automation-id="applyManually"]'); if (m) { m.click(); return true; } return false; })()`, { timeout: 2000 }).catch(() => false);
            }
            beforeReport = await inspectTab({ ...opts, port, targetId: target.id });
            if (beforeReport.fields.length >= 3 || ['CLOSED_OR_EXPIRED', 'LOGIN_OR_AUTH_WALL', 'APPLIED_CONFIRMATION'].includes(beforeReport.pageState)) break;
          }
        }
      } finally {
        preCdp.close();
      }
    }
  }
  if (beforeReport.ats === 'workday' && (beforeReport.pageState === 'LOGIN_OR_AUTH_WALL' || (beforeReport.pageState === 'UNKNOWN' && (beforeReport.buttons || []).some((b) => b.automationId === 'utilityButtonSignIn'))) && !opts.dryRun) {
    const authCdp = await connectCdp(target.webSocketDebuggerUrl).catch(() => null);
    if (authCdp) {
      try {
        const authRes = await tryWorkdayAuthSignIn(authCdp, beforeReport.url || opts.url, port);
        if (authRes.ok) {
          beforeReport = await inspectTab({ ...opts, port, targetId: target.id });
        }
      } finally {
        authCdp.close();
      }
    }
  }
  if (['APPLIED_CONFIRMATION', 'CLOSED_OR_EXPIRED', 'LOGIN_OR_AUTH_WALL'].includes(beforeReport.pageState)) {
    let tabClosed = false;
    if (!opts.keepTab && ['APPLIED_CONFIRMATION', 'CLOSED_OR_EXPIRED'].includes(beforeReport.pageState)) {
      const c = await ensureAnchorAndCloseTab(target.id, port).catch(() => ({ closed: false }));
      tabClosed = Boolean(c.closed);
    }
    return { stage: 'skipped_state', tabClosed, beforeReport, filled: [], failed: [], submitted: false };
  }

  // Dedicated SmartRecruiters OneClick Shadow-DOM multi-step wizard parity with cu-run-batch.mjs
  if ((beforeReport.ats === 'smartrecruiters' || /smartrecruiters\.com/i.test(beforeReport.url || '')) && !opts.dryRun && !Object.keys(opts.answers || {}).length) {
    const srRes = await runSmartRecruitersOneClick({ tab: { ...target, url: beforeReport.url || target.url }, submit: Boolean(opts.submit) });
    if (srRes.confirmed && opts.rowId && /\/(?:thanks|success|confirmation|submitted)/i.test(srRes.url || '')) {
      try {
        await captureAndRecordConfirmation({
          rowId: opts.rowId,
          jobUrl: srRes.url,
          port,
          targetId: target.id,
          wsUrl: target.webSocketDebuggerUrl,
        });
      } catch {}
    }
    let tabClosed = false;
    if (!opts.keepTab && srRes.confirmed) {
      const c = await ensureAnchorAndCloseTab(target.id, port).catch(() => ({ closed: false }));
      tabClosed = Boolean(c.closed);
    }
    return {
      stage: 'executed',
      url: srRes.url || beforeReport.url || target.url,
      filledCount: srRes.ok ? 1 : 0,
      failedCount: srRes.ok ? 0 : 1,
      filled: [],
      failed: [],
      beforeReport,
      afterReport: { ...beforeReport, pageState: srRes.pageState || beforeReport.pageState, url: srRes.url || beforeReport.url },
      submitResult: { attempted: Boolean(opts.submit), confirmed: Boolean(srRes.confirmed), reason: srRes.reason, pageState: srRes.pageState, url: srRes.url, tabClosed },
      tabClosed,
    };
  }

  const customMap = opts.answers || {};
  const batchFields = beforeReport.fields;
  const predictions = await resolveBatch(batchFields, {
    url: beforeReport.url,
    title: beforeReport.title,
    location: beforeReport.location,
    employerKey: beforeReport.employerKey,
    description: beforeReport.bodySnippet || '',
  }, { semantic: Boolean(opts.semantic) });

  const plan = [];
  const abstainByKey = new Map();
  const fieldAuditKey = (fld) => `${fld?.name || fld?.id || ''}|${String(fld?.label || '').toLowerCase().replace(/\s+/g, ' ').trim()}`;
  for (let i = 0; i < batchFields.length; i++) {
    const f = batchFields[i];
    if (f.type === 'file') {
      const hasPrimaryResume = batchFields.some((x) => /_systemfield_resume|^resume/i.test(`${x.id || ''} ${x.name || ''}`) || /^resume\b/i.test(x.label || ''));
      const fMeta = `${f.id || ''} ${f.name || ''} ${f.label || ''}`;
      if (hasPrimaryResume && /\bautofill\b|\bapplication\s+limits\b/i.test(fMeta) && !/_systemfield_resume|resume|cv/i.test(fMeta)) {
        continue;
      }
    }
    let override = customMap[String(f.index)] ?? (f.label ? customMap[f.label] : undefined) ?? (f.name ? customMap[f.name] : undefined);
    if (override === undefined) {
      const normalizedLabel = String(f.label || '').replace(/\s+/g, ' ').trim();
      if (normalizedLabel.length >= 2) {
        for (const [k, v] of Object.entries(customMap)) {
          if (typeof v !== 'string' && typeof v !== 'boolean' && typeof v !== 'number') continue;
          const key = String(k).replace(/\s+/g, ' ').trim();
          if (key.length >= 2 && (normalizedLabel === key || normalizedLabel.startsWith(key) || (key.length >= 4 && normalizedLabel.includes(key)))) { override = v; break; }
        }
      }
    }
    const pred = override !== undefined
      ? { value: override, rule: 'operator_answer', confidence: 1, abstained: false }
      : predictions[i];

    // Prevent optional EEO dropdowns from tripping GH embed demographic GDPR consent validation locks (NO-LLM-LEARNINGS #15/#19)
    if (override === undefined && !f.required && beforeReport.ats === 'greenhouse' && /\b(gender|race|ethnicity|hispanic|latino|veteran|disability|lgbtq|sexual orientation|transgender)\b/i.test(f.label || '')) {
      continue;
    }

    if (!f.empty && override === undefined) continue;
    if (!pred || pred.abstained || pred.value === null || pred.value === undefined) {
      if (f.required) abstainByKey.set(fieldAuditKey(f), { rule: pred?.rule || 'abstained', reason: String(pred?.reason || 'no_prediction').slice(0, 120) });
      continue;
    }
    if (f.type === 'checkbox' && f.empty && pred.value === false && override === undefined) {
      if (f.required) abstainByKey.set(fieldAuditKey(f), { rule: pred?.rule || 'checkbox_false', reason: 'required_checkbox_resolved_false' });
      continue;
    }
    if (f.type === 'radio') {
      const choiceText = String(f.choiceLabel || '').trim();
      if (!choiceText || !matchOption(pred.value, [choiceText], f)) continue;
    } else if (f.type === 'checkbox' && (f.isMultiCheckbox || (f.name && f.name.endsWith('[]')))) {
      const choiceText = String(f.choiceLabel || '').trim();
      if (typeof pred.value === 'boolean') {
        const trustedMultiRule = pred.rule === 'operator_answer' || /^(?:semantic\.multiCheckbox|skills\.|location\.|declarations\.consent)/.test(pred.rule || '');
        if (!pred.value || (!trustedMultiRule && !isAffirmativeConsentChoice(choiceText, pred.rule || '')) || (pred.rule === 'declarations.consent' && !isAffirmativeConsentChoice(choiceText, pred.rule))) {
          if (f.required) abstainByKey.set(fieldAuditKey(f), { rule: pred.rule || 'multi_checkbox_guard', reason: `multi_checkbox_skipped:${choiceText.slice(0, 60)}` });
          continue;
        }
      } else if (!choiceText || !matchOption(pred.value, [choiceText], f)) {
        if (f.required) abstainByKey.set(fieldAuditKey(f), { rule: pred.rule || 'multi_checkbox_mismatch', reason: `choice_mismatch:${choiceText.slice(0, 60)}` });
        continue;
      }
    }
    plan.push({
      field: f,
      value: (f.type === 'radio' || (f.type === 'checkbox' && (f.isMultiCheckbox || f.name?.endsWith('[]')))) ? true : pred.value,
      rule: pred.rule,
      source: pred.source || (override !== undefined ? 'operator' : 'rule'),
    });
  }

  // Deduplicate resume upload targets (e.g. Ashby autofill banner + _systemfield_resume) preferring explicit resume input
  let resumePlannedIdx = -1;
  const dedupedPlan = [];
  for (const item of plan) {
    if (item.field.type === 'file' && (item.rule === 'resume_pdf' || item.rule === 'resume_docx')) {
      const isExplicitResume = /_systemfield_resume|\bresume\b|\bcv\b/i.test(`${item.field.id || ''} ${item.field.name || ''} ${item.field.label || ''}`);
      if (resumePlannedIdx < 0) {
        resumePlannedIdx = dedupedPlan.length;
        dedupedPlan.push(item);
      } else if (isExplicitResume) {
        dedupedPlan[resumePlannedIdx] = item;
      }
      continue;
    }
    dedupedPlan.push(item);
  }
  plan.length = 0;
  plan.push(...dedupedPlan);

  if (opts.dryRun) {
    return { stage: 'dry_run', beforeReport, plan, filled: [], failed: [], submitted: false };
  }

  const cdp = await connectCdp(target.webSocketDebuggerUrl);
  const filled = [];
  const failed = [];
  try {
    // Run combobox/select widgets (country/location) before file uploads so React rerenders
    // do not clear #resume; keep file uploads before plain text so autofill parsers do not
    // later overwrite candidate fields.
    const stageOrder = (f) => {
      if (f.widget === 'combobox' || f.widget === 'select' || f.widget === 'aria_listbox' || f.id === 'location-input' || (f.name === 'location' && beforeReport.ats === 'lever')) return 0;
      if (f.type === 'file') return 1;
      if (f.type === 'radio' || f.type === 'checkbox' || f.widget === 'radio_group' || f.widget === 'toggle_buttons') return 3;
      return 2;
    };
    const orderedPlan = plan.map((item, idx) => ({ item, idx })).sort((a, b) => (stageOrder(a.item.field) - stageOrder(b.item.field)) || (a.idx - b.idx)).map((x) => x.item);

    let phoneCountryEnsured = false;
    for (const item of orderedPlan) {
      const f = item.field;
      let res;
      try {
        if (f.type === 'file') {
          // GH embed forms label BOTH file slots "Attach" (label carries no "cover" hint);
          // the plan item's rule (cover_letter_pdf) is the only reliable isCover signal.
          // Without it setFileInput filters the cover input OUT (inCover + !isCover) and
          // the DataTransfer fallback finds no input -> "setFileInputFiles failed after 3 retries".
          const isCoverRule = /cover/i.test(String(item.rule || '')) || /cover/i.test(String(item.value || ''));
          const fieldForUpload = isCoverRule && !/cover/i.test(String(f.label || ''))
            ? { ...f, label: `${f.label || ''} cover letter`, id: /cover/i.test(f.id || '') ? f.id : (f.id || 'cover_letter') }
            : f;
          res = await setFileInput(cdp, fieldForUpload, String(item.value));
        } else if (f.id === 'location-input' || (f.name === 'location' && beforeReport.ats === 'lever')) {
          res = await setLeverLocation(cdp, f, item.value);
        } else if (f.type === 'radio') {
          res = await setRadioOrToggle(cdp, { ...f, widget: 'radio_group' }, f.choiceLabel || item.value);
        } else if (f.widget === 'radio_group' || f.widget === 'toggle_buttons') {
          res = await setRadioOrToggle(cdp, f, item.value);
        } else if (f.widget === 'aria_listbox') {
          res = await setAriaListbox(cdp, f, item.value);
        } else if (f.widget === 'spinbutton') {
          res = await setSpinbutton(cdp, f, item.value);
        } else if (f.widget === 'combobox') {
          res = await setCombobox(cdp, f, item.value);
          if (res?.ok && beforeReport.ats === 'greenhouse') {
            const fiberRes = await fiberSelectCommit(cdp, f, item.value);
            if (fiberRes?.ok) res.actual = fiberRes.actual;
          }
        } else {
          if (f.hasCountryCodeUi && !phoneCountryEnsured) {
            await ensurePhoneIndiaPrefix(cdp);
            phoneCountryEnsured = true;
          }
          res = await setStandardControl(cdp, f, item.value);
          if (!res) res = { ok: false, reason: 'setStandardControl_null' };
          if (!res.ok && /Element not found/i.test(String(res.reason || '')) && f.label) {
            const axRect = await tryAccessibilityTreeRect(cdp, f.label).catch(() => null);
            if (axRect) {
              res = await setStandardControl(cdp, { ...f, rect: { ...(f.rect || {}), x: axRect.x, y: axRect.y } }, item.value).catch(() => res);
            }
          }
          if (!res.ok && (f.type === 'tel' || /phone/i.test(f.label || ''))) {
            const focusedTel = await cdp.evalJs(`(() => {
              const id = ${JSON.stringify(f.id || '')};
              const name = ${JSON.stringify(f.name || '')};
              let el = id ? document.getElementById(id) : null;
              if (!el && name) el = document.querySelector('input[name="' + name.replace(/"/g, '\\"') + '"]');
              if (!el && ${f.rect ? 'true' : 'false'}) {
                el = [...document.querySelectorAll('input[type="tel"], input')].find((c) => {
                  const b = c.getBoundingClientRect();
                  return Math.abs(Math.round(b.left) - ${f.rect?.x ?? -9999}) <= 14 && Math.abs(Math.round(b.top) - ${f.rect?.y ?? -9999}) <= 14;
                });
              }
              if (!el) return false;
              el.scrollIntoView({ behavior: 'instant', block: 'center' });
              el.focus();
              const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
              if (s) s.call(el, ''); else el.value = '';
              el.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`, { timeout: 3000 }).catch(() => false);
            if (focusedTel) {
              for (const ch of String(item.value)) {
                await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch }, 1500).catch(() => {});
                await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: ch }, 1500).catch(() => {});
                await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, 1500).catch(() => {});
                await new Promise((r) => setTimeout(r, 25));
              }
              await new Promise((r) => setTimeout(r, 150));
              const telVal = await cdp.evalJs(`(() => {
                const id = ${JSON.stringify(f.id || '')};
                const name = ${JSON.stringify(f.name || '')};
                let el = id ? document.getElementById(id) : null;
                if (!el && name) el = document.querySelector('input[name="' + name.replace(/"/g, '\\"') + '"]');
                if (!el && ${f.rect ? 'true' : 'false'}) {
                  el = [...document.querySelectorAll('input[type="tel"], input')].find((c) => {
                    const b = c.getBoundingClientRect();
                    return Math.abs(Math.round(b.left) - ${f.rect?.x ?? -9999}) <= 14 && Math.abs(Math.round(b.top) - ${f.rect?.y ?? -9999}) <= 14;
                  });
                }
                return String(el?.value || '');
              })()`, { timeout: 2000 }).catch(() => '');
              if (telVal.replace(/\D/g, '').endsWith(String(item.value).replace(/\D/g, ''))) {
                res = { ok: true, actual: telVal };
              }
            }
          }
        }
      } catch (err) {
        res = { ok: false, reason: 'field_err: ' + (err?.message || String(err)).slice(0, 80) };
      }
      const optsSnap = Array.isArray(f.options) ? f.options.slice(0, 12) : [];
      if (res?.ok) filled.push({ index: f.index, fieldKey: fieldAuditKey(f), label: f.label || f.name, type: f.widget || f.type, options: optsSnap, value: item.value, actual: res.actual || item.value, rule: item.rule, source: item.source || 'rule' });
      else failed.push({ index: f.index, fieldKey: fieldAuditKey(f), label: f.label || f.name, type: f.widget || f.type, options: optsSnap, value: item.value, rule: item.rule, source: item.source || 'rule', reason: res?.reason || 'unknown' });
    }

    // Fiber-walk rescue for react-select Country/Phone-country comboboxes that
    // blind fill cannot touch (no <select>, options live in React fiber props).
    // Ported from scratch/tmp-country-fix.mjs (WAVE-106, 7 confirmed applies).
    // Grounded: candidate resides in Bengaluru, India -> country=India, +91.
    try {
      const rescue = await cdp.evalJs(`(() => {
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const out = [];
        const labels = [...document.querySelectorAll('label')];
        const wanted = labels.filter((l) => /^(country|phone)(\\b|\\:|\\*)/i.test(norm(l.innerText)));
        const seen = new Set();
        const work = [];
        for (const lab of wanted) {
          const field = lab.closest('.field, li, div');
          if (!field) continue;
          const ctrl = field.querySelector('.select__control');
          if (!ctrl) continue;
          if (norm(ctrl.querySelector('.select__single-value')?.innerText || '')) continue; // already has value
          const key = field.getAttribute('class') + '|' + norm(lab.innerText).slice(0, 20);
          if (seen.has(key)) continue;
          seen.add(key);
          work.push({ ctrl, label: norm(lab.innerText) });
        }
        // GH embed also exposes a bare input#country without a nearby label
        const bare = document.querySelector('input#country');
        if (bare) {
          const ctrl = bare.closest('.select__control');
          if (ctrl && !norm(ctrl.querySelector('.select__single-value')?.innerText || '')) {
            work.push({ ctrl, label: 'country' });
          }
        }
        for (const { ctrl, label } of work) {
          const fk = Object.keys(ctrl).find((k) => k.startsWith('__reactFiber$'));
          let f = ctrl[fk];
          let done = 'no-fiber';
          for (let hop = 0; hop < 20 && f; hop++) {
            const mp = f.memoizedProps;
            if (mp && Array.isArray(mp.options) && mp.options.length > 20) {
              if (typeof mp.onChange !== 'function') { f = f.return; continue; }
              const india = mp.options.find((o) => o && o.value === 'in')
                || mp.options.find((o) => /^india\\b/i.test(String(o && o.label || '')))
                || mp.options.find((o) => /india/i.test(String(o && o.label || '') + ' ' + String(o && o.value || '')) && !/ocean|guinea|territor/i.test(String(o && o.label || '')));
              if (!india) { done = 'no-india-option:' + mp.options.length; break; }
              try { mp.onChange(india, { action: 'select-option' }); done = 'ok:' + String(india.label || india.value).slice(0, 24); }
              catch (e) { done = 'err:' + e.message; }
              break;
            }
            f = f.return;
          }
          out.push(label + '=' + done);
        }
        return JSON.stringify(out);
      })()`, { timeout: 20000 });
      let rescued = [];
      try { rescued = JSON.parse(rescue) || []; } catch { rescued = [String(rescue).slice(0, 80)]; }
      for (const r of rescued) {
        if (/=ok:/.test(r)) filled.push({ index: -1, label: r.split('=')[0], value: 'India', actual: r, rule: 'fiber_rescue_country' });
        else if (rescued.length) failed.push({ index: -1, label: r.split('=')[0], value: 'India', reason: r });
      }
    } catch {}

    // Anti-rerender resume verify + fallback attach across GH / Lever / Breezy / SR / Ashby / TT / Recruitee
    // Absorbs gh-pure/gh-pure2/gh-final finding: dropdown/country fills can reset #resume.files before submit.
    if (beforeReport.ats === 'greenhouse' || /greenhouse\.io|jobs\.lever\.co|lever\.-|breezy\.hr|smartrecruiters\.com|jobs\.ashbyhq\.com|teamtailor\.com|recruitee\.com/i.test(beforeReport.url || '')) {
      const plannedResumeItem = plan.find((item) => item.field.type === 'file');
      const plannedResumeBase = plannedResumeItem?.value ? path.basename(String(plannedResumeItem.value)) : '';
      const resumeAttached = await cdp.evalJs(`(() => {
        const roots = [document];
        const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } } };
        walk(document);
        const wantBase = ${JSON.stringify(plannedResumeBase.toLowerCase())};
        const files = roots.flatMap((r) => [...r.querySelectorAll('input[type="file"]')]).filter((el) => {
          const acc = (el.accept || '').toLowerCase();
          const fmeta = [el.id, el.name, el.getAttribute('aria-label') || '', el.className || ''].join(' ').toLowerCase();
          const inDrop = Boolean(el.closest('spl-dropzone, [data-test*="resume" i], [class*="resume" i]') || el.getRootNode()?.host?.tagName === 'SPL-DROPZONE');
          if (/cover[-_ ]?letter/i.test(fmeta) || el.closest('[data-field*="cover" i], [id*="cover" i], [class*="cover" i]')) return false;
          return !(acc.includes('image/') && !acc.includes('pdf') && !inDrop) && !(/avatar|photo|headshot/.test(fmeta) && !inDrop);
        });
        const el = files.find((f) => /resume|cv/i.test([f.id, f.name, f.getAttribute('aria-label') || ''].join(' '))) || files[0] || null;
        const hasRemoveChip = roots.some((r) => [...r.querySelectorAll('.file-preview, [data-testid*="file" i], [class*="uploaded" i], [class*="filename" i], .file-upload__filename, [class*="file-upload"] button, [class*="file-upload"] a, button[aria-label*="remove" i], button[aria-label*="delete" i]')].some((b) => {
          if (b.closest?.('[data-field*="cover" i], [id*="cover" i], [class*="cover" i]')) return false;
          const t = (b.innerText || b.textContent || b.getAttribute?.('aria-label') || '').trim();
          const tl = t.toLowerCase();
          if (wantBase && tl.includes(wantBase)) return true;
          return /^(?:remove(?:\\s*(?:file|attachment))?|delete(?:\\s*file)?|replace(?:\\s*file)?|clear(?:\\s*file)?)$/i.test(t);
        }));
        return JSON.stringify({ present: !!el, id: el?.id || '', name: el?.name || '', fileName: el ? (el.files?.[0]?.name || el.value || '') : '', hasRemoveChip });
      })()`, { timeout: 8000 }).catch(() => '{"present":false}');
      let resInfo = {};
      try { resInfo = JSON.parse(resumeAttached) || {}; } catch {}
      const fileAlreadyFilled = filled.some((x) => x.type === 'file');
      if (!resInfo.fileName && !resInfo.hasRemoveChip && !(fileAlreadyFilled && !resInfo.present)) {
        try {
          const vf = await import('./lib/value-finder.mjs');
          const rp = plannedResumeItem?.value ? String(plannedResumeItem.value) : vf.getResumePath(vf.loadCandidate(), { url: beforeReport.url, title: beforeReport.title });
          if (rp && fs.existsSync(rp)) {
            const targetFileField = plannedResumeItem?.field || { id: resInfo.id || 'resume', name: resInfo.name || '', label: 'resume' };
            const fr = await setFileInput(cdp, targetFileField, rp);
            if (fr?.ok) {
              await new Promise((r) => setTimeout(r, 700));
              filled.push({ index: -1, label: 'resume', value: rp, actual: fr.actual || 'attached', rule: plannedResumeItem ? 'gh_rerender_resume_reattach' : 'gh_embed_resume_attach' });
            } else {
              failed.push({ index: -1, label: 'resume', value: rp, reason: fr?.reason || 'attach failed' });
            }
          }
        } catch (e) {
          failed.push({ index: -1, label: 'resume', value: '', reason: 'resume attach: ' + e.message.slice(0, 60) });
        }
      }
      // Anti-rerender single consent/privacy checkbox restore before final inspect
      const consentPlanned = plan.filter((item) => item.field.type === 'checkbox' && item.value === true && !item.field.isMultiCheckbox);
      for (const cItem of consentPlanned) {
        const isCheckedNow = await cdp.evalJs(`(() => { const el = ${JSON.stringify(cItem.field.id || '')} ? document.getElementById(${JSON.stringify(cItem.field.id || '')}) : null; return el ? Boolean(el.checked) : true; })()`, { timeout: 2000 }).catch(() => true);
        if (!isCheckedNow) {
          await setStandardControl(cdp, cItem.field, true).catch(() => {});
        }
      }
    }

    // Check state after filling + run 1 conditional follow-up pass for dynamically revealed required questions (e.g. Point72 Country/Citizen cascades)
    let afterReport = await inspectTab({ port, targetId: target.id, noMeta: true });
    const groupKeyOf = (f) => f.groupKey || f.name || '';
    const collectUnresolved = (rep) => {
      const checked = new Set(
        rep.fields.filter((f) => (f.type === 'checkbox' || f.type === 'radio') && f.checked && groupKeyOf(f)).map(groupKeyOf)
      );
      return rep.fields.filter(
        (f) => f.empty && f.required && !((f.type === 'checkbox' || f.type === 'radio') && groupKeyOf(f) && checked.has(groupKeyOf(f)))
      );
    };
    let reqUnresolved = collectUnresolved(afterReport);
    if (reqUnresolved.length > 0 && reqUnresolved.length <= 12) {
      const followPreds = await resolveBatch(reqUnresolved, {
        url: afterReport.url || beforeReport.url,
        title: afterReport.title || beforeReport.title,
        location: afterReport.location || beforeReport.location,
        employerKey: beforeReport.employerKey,
        description: beforeReport.bodySnippet || '',
      }, { semantic: Boolean(opts.semantic) }).catch(() => []);
      let filledConditional = 0;
      for (let i = 0; i < reqUnresolved.length; i++) {
        const cf = reqUnresolved[i];
        const cp = followPreds[i];
        if (!cp || cp.abstained || cp.value === null || cp.value === undefined) {
          abstainByKey.set(fieldAuditKey(cf), { rule: cp?.rule || 'cond_abstained', reason: String(cp?.reason || 'no_prediction').slice(0, 120) });
          continue;
        }
        if (cf.type === 'checkbox' && cf.empty && cp.value === false) {
          abstainByKey.set(fieldAuditKey(cf), { rule: cp?.rule || 'cond_checkbox_false', reason: 'required_checkbox_resolved_false' });
          continue;
        }
        let cres;
        try {
          if (cf.widget === 'combobox') {
            cres = await setCombobox(cdp, cf, cp.value);
            if (cres?.ok && afterReport.ats === 'greenhouse') {
              const fiberRes = await fiberSelectCommit(cdp, cf, cp.value);
              if (fiberRes?.ok) cres.actual = fiberRes.actual;
            }
          } else if (cf.type === 'radio' || cf.widget === 'radio_group' || cf.widget === 'toggle_buttons') {
            cres = await setRadioOrToggle(cdp, { ...cf, widget: cf.type === 'radio' ? 'radio_group' : cf.widget }, cf.choiceLabel || cp.value);
          } else if (cf.type === 'file' && cp.value) {
            cres = await setFileInput(cdp, cf, String(cp.value));
          } else if (cf.type !== 'file') {
            cres = await setStandardControl(cdp, cf, cp.value);
          }
        } catch (err) {
          cres = { ok: false, reason: 'cond_err: ' + (err?.message || String(err)).slice(0, 60) };
        }
        if (cres?.ok) {
          filledConditional++;
          filled.push({ index: cf.index, fieldKey: fieldAuditKey(cf), label: cf.label || cf.name, type: cf.widget || cf.type, options: (cf.options || []).slice(0, 12), value: cp.value, actual: cres.actual || cp.value, rule: cp.rule, source: cp.source || 'conditional' });
        } else {
          failed.push({ index: cf.index, fieldKey: fieldAuditKey(cf), label: cf.label || cf.name, type: cf.widget || cf.type, options: (cf.options || []).slice(0, 12), value: cp.value, rule: cp.rule, source: cp.source || 'conditional', reason: cres?.reason || 'conditional_fill_failed' });
        }
      }
      if (filledConditional > 0) {
        await new Promise((r) => setTimeout(r, 300));
        afterReport = await inspectTab({ port, targetId: target.id, noMeta: true });
        reqUnresolved = collectUnresolved(afterReport);
      }
    }

    let submitResult = null;
    if (opts.submit) {
      // WAVE-113 LEVER FIX: cu-fill's location attempt writes plain text into
      // the hidden input[name=selectedLocation]; lever then JSON.parses it on
      // submit and dies with "Unexpected token 'B' ..." (Hevo Data x2, +1
      // confirmed fix). Lever location is optional on most tenants - clear a
      // non-JSON selectedLocation before submitting.
      const isLever = afterReport.ats === 'lever' || /jobs\.lever\.co/i.test(afterReport.url || '');
      const isSr = afterReport.ats === 'smartrecruiters' || /smartrecruiters\.com/i.test(afterReport.url || '');
      if (isSr) {
        // Scroll lazily to render SR bottom footer & tick final privacy/declare checkbox before submit
        await cdp.evalJs(`(() => {
          window.scrollTo({ top: document.body.scrollHeight, behavior: 'auto' });
          const roots = [document];
          const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } } };
          walk(document);
          for (const root of roots) {
            for (const cb of root.querySelectorAll('input[type="checkbox"]')) {
              const ctx = ((cb.closest('label, spl-checkbox, .field, div')?.innerText || '') + ' ' + (cb.getAttribute('aria-label') || '') + ' ' + (root.host?.innerText || '')).toLowerCase();
              if (/privacy|consent|declare|policy|terms|acknowledge/i.test(ctx) && !cb.checked) cb.click();
            }
          }
          return 'ok';
        })()`, { timeout: 5000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 700));
      }
      if (isLever) {
        const plannedLoc = String(plan.find((x) => x.field?.id === 'location-input' || x.field?.name === 'location')?.value || 'Bengaluru, Karnataka, India');
        await cdp.evalJs(`(() => {
          const el = document.getElementsByName('selectedLocation')[0];
          if (el && el.value && el.value.trim().charAt(0) !== '{') {
            el._valueTracker && el._valueTracker.setValue('x');
            const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            s.call(el, '');
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const loc = document.getElementById('location-input') || document.querySelector('input[name="location"]');
          if (loc && !String(loc.value || '').trim()) {
            const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            s.call(loc, ${JSON.stringify(plannedLoc)});
            loc._valueTracker && loc._valueTracker.setValue('__cu_loc__');
            loc.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(plannedLoc)} }));
            loc.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return 'ok';
        })()`, { timeout: 5000 }).catch(() => {});
      }
      const deriveCompanyHint = (u, t) => {
        try {
          const parsed = new URL(String(u || ''));
          const forSlug = parsed.searchParams.get('for');
          if (forSlug) return forSlug;
          const seg = parsed.pathname.split('/').filter(Boolean)[0];
          if (seg && seg !== 'embed') return seg;
        } catch {}
        const atMatch = String(t || '').match(/\bat\s+([A-Za-z0-9 ._-]{2,40})$/i);
        return atMatch ? atMatch[1].trim() : '';
      };

      const measureSubmitButtonPoint = async (btnTextHint, scrollBottomFirst = false) => {
        if (scrollBottomFirst) {
          await cdp.evalJs(`(() => { document.documentElement.style.scrollBehavior = 'auto'; if (document.body) document.body.style.scrollBehavior = 'auto'; window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' }); true; })()`, { timeout: 2500 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 250));
        }
        // First scroll the button into view instantly, then settle 140ms before reading getBoundingClientRect() so smooth-scroll/layout never leaves coords over the Job Alert card.
        await cdp.evalJs(`(() => {
          document.documentElement.style.scrollBehavior = 'auto';
          if (document.body) document.body.style.scrollBehavior = 'auto';
          const pick = ${FIND_SUBMIT_BTN_EXPR};
          const find = (doc) => {
            const b = pick(doc, ${JSON.stringify(btnTextHint || '')});
            if (b) { b.scrollIntoView({ behavior: 'instant', block: 'center' }); return true; }
            for (const el of doc.querySelectorAll('*')) if (el.shadowRoot && find(el.shadowRoot)) return true;
            for (const fr of doc.querySelectorAll('iframe')) { try { if (fr.contentDocument && find(fr.contentDocument)) return true; } catch {} }
            return false;
          };
          return find(document);
        })()`, { timeout: 3000 }).catch(() => false);
        await new Promise((r) => setTimeout(r, 140));
        const rawPt = await cdp.evalJs(`(() => {
          const pick = ${FIND_SUBMIT_BTN_EXPR};
          const find = (doc) => {
            const b = pick(doc, ${JSON.stringify(btnTextHint || '')});
            if (b) {
              const r = b.getBoundingClientRect();
              const cx = Math.round(r.left + r.width / 2);
              const cy = Math.round(r.top + r.height / 2);
              const hit = doc.elementFromPoint ? doc.elementFromPoint(cx, cy) : null;
              const hitOk = !hit || hit === b || b.contains(hit) || hit.contains(b);
              return { cx, cy, hitOk };
            }
            for (const el of doc.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const sres = find(el.shadowRoot);
                if (sres) return sres;
              }
            }
            for (const fr of doc.querySelectorAll('iframe')) {
              try {
                const d = fr.contentDocument;
                if (!d) continue;
                const res = find(d);
                if (res) {
                  const frRect = fr.getBoundingClientRect();
                  res.cx += Math.round(frRect.left);
                  res.cy += Math.round(frRect.top);
                  return res;
                }
              } catch {}
            }
            return null;
          };
          return JSON.stringify(find(document));
        })()`, { timeout: 4000 }).catch(() => 'null');
        try {
          const p = typeof rawPt === 'string' ? JSON.parse(rawPt) : rawPt;
          return p && Number.isFinite(p.cx) && Number.isFinite(p.cy) ? p : null;
        } catch {
          return null;
        }
      };

      let realPostSettledAt = 0;
      const isNonTelemetryPostUrl = (u) => Boolean(u && !/sentry|analytics|datadog|segment|hcaptcha|recaptcha|SetFormValueToFile|Upload|assets?\.|static\.|fonts?|\.png|\.svg|\.css|\.js/i.test(u));
      const waitSubmitOutcome = async () => {
        const deadline = Date.now() + 16000;
        let snap = null;
        while (Date.now() < deadline) {
          const tick = realPostSettledAt > 0 ? 220 : 280;
          await new Promise((r) => setTimeout(r, tick));
          const settledSincePost = realPostSettledAt > 0 && (Date.now() - realPostSettledAt >= 320);
          if (!settledSincePost && (deadline - Date.now()) > 13000 && Date.now() % 900 >= 300) continue;
          snap = await inspectTab({ port, targetId: target.id, noMeta: true }).catch(() => null);
          if (snap?.pageState === 'APPLIED_CONFIRMATION') break;
          if (snap?.securityCodePrompt) break;
          if (snap?.errors?.length) break;
          // Do not abort during mid-navigation blank/UNKNOWN states while confirmation page loads.
          if (settledSincePost && snap && snap.pageState !== 'ACTIVE_FORM' && snap.pageState !== 'UNKNOWN') break;
        }
        return snap;
      };

      const trySolveSecurityCodeGate = async (sinceMs) => {
        if (!getImapConfig().configured) return null;
        const companyHint = deriveCompanyHint(afterReport.url || target.url, afterReport.title);
        const otpRes = await pollGreenhouseOtp({ companyHint, sinceMs, maxWaitMs: 28000, markConsumed: false }).catch(() => null);
        if (!otpRes?.found || !otpRes.otpCode) return null;
        const inj = await injectGreenhouseSecurityOtp(cdp, otpRes.otpCode);
        if (!inj?.ok) return null;
        await new Promise((r) => setTimeout(r, 1100));
        // Guard against OTP rerender wiping attached resume chip or submit coords (NO-LLM-LEARNINGS #221).
        const hasResumeNow = await cdp.evalJs(`(() => {
          const rm = [...document.querySelectorAll('.file-preview, [class*="uploaded" i], [class*="filename" i], button[aria-label*="remove" i], button[aria-label*="delete" i], button[aria-label*="replace" i], [class*="file-upload"] button')].some((b) => {
            if (b.closest?.('[data-field*="cover" i], [id*="cover" i], [class*="cover" i]')) return false;
            const t = (b.innerText || b.textContent || b.getAttribute?.('aria-label') || '').trim();
            const tl = t.toLowerCase();
            if (/^(?:remove(?:\\s*(?:file|attachment))?|delete(?:\\s*file)?|replace(?:\\s*file)?|clear(?:\\s*file)?)$/i.test(t)) return true;
            return /^[^,\\n]{1,120}\\.(?:pdf|docx?)$/i.test(t) && !/accept|upload|attach|format|allowed|type|required/i.test(tl);
          });
          const inp = document.querySelector('input[type="file"]#resume, input[type="file"][name*="resume" i]');
          return Boolean(rm || (inp && inp.files && inp.files.length > 0));
        })()`, { timeout: 2500 }).catch(() => true);
        if (!hasResumeNow) {
          const vf = await import('./lib/value-finder.mjs');
          const rp = vf.getResumePath(vf.loadCandidate(), { url: beforeReport.url, title: beforeReport.title });
          if (rp && fs.existsSync(rp)) {
            await setFileInput(cdp, { id: 'resume', name: 'resume', label: 'resume' }, rp).catch(() => {});
            await new Promise((r) => setTimeout(r, 900));
          }
        }
        let snap = await inspectTab({ port, targetId: target.id, noMeta: true }).catch(() => null);
        if (snap?.pageState !== 'APPLIED_CONFIRMATION') {
          const freshPt = await measureSubmitButtonPoint('', true) || inj.submitPt;
          if (freshPt && Number.isFinite(freshPt.cx) && Number.isFinite(freshPt.cy)) {
            if (freshPt.hitOk === false) {
              await cdp.evalJs(`(() => { const b = ${FIND_SUBMIT_BTN_EXPR}(document, ''); if (b && typeof b.click === 'function') { b.click(); return true; } return false; })()`, { timeout: 3000 }).catch(() => false);
            } else {
              await dispatchMouseClick(cdp, freshPt.cx, freshPt.cy);
            }
            snap = await waitSubmitOutcome();
          }
        }
        // Only mark OTP consumed once the gate actually cleared (prevents burning a valid code on transient submit miss).
        if (snap?.pageState === 'APPLIED_CONFIRMATION' || (snap && !snap.securityCodePrompt)) {
          recordConsumedOtpCode(otpRes.otpCode);
        }
        return snap;
      };

      const plannedResumePath = plan.find((item) => item.field.type === 'file' && !/cover/i.test(String(item.field.label || item.field.name || '')))?.value || '';
      const qualityCheck = validatePreSubmitQuality({ filled, resumePath: plannedResumePath, requireResume: false });
      const nonOtpReqUnresolved = reqUnresolved.filter((f) => !isOtpSecurityField(f));
      const brokenLocCombo = nonOtpReqUnresolved.some((f) =>
        /location|city|country/i.test(`${f.label || ''} ${f.name || ''}`) &&
        failed.some((x) => x.index === f.index && /No dropdown options rendered/i.test(String(x.reason || '')))
      );
      const canSolvePreGate = Boolean(afterReport.securityCodePrompt && nonOtpReqUnresolved.length === 0 && !(afterReport.captchaDetected && !isLever) && getImapConfig().configured);
      if (!qualityCheck.ok) {
        submitResult = {
          attempted: false,
          reason: `PRE_SUBMIT_QUALITY_BLOCK:${qualityCheck.issues.slice(0, 3).join(',')}`,
          qualityIssues: qualityCheck.issues,
        };
      } else if (nonOtpReqUnresolved.length > 0 || (afterReport.securityCodePrompt && !canSolvePreGate) || (afterReport.captchaDetected && !isLever)) {
        submitResult = {
          attempted: false,
          reason: afterReport.securityCodePrompt
            ? 'SECURITY_CODE_GATE'
            : afterReport.captchaDetected && !isLever
            ? 'CAPTCHA_PRESENT'
            : brokenLocCombo
            ? 'BROKEN_COMBOBOX_NO_OPTIONS'
            : `MISSING_REQUIRED:${nonOtpReqUnresolved.length}`,
        };
      } else {
        await cdp.send('Network.enable', {}, 4000);
        const networkPosts = [];
        const submitRespHints = [];
        const bodyReads = [];
        const reqUrls = new Map();
        const onReq = (ev) => {
          if (ev.request?.method === 'POST' || ev.request?.method === 'PUT') {
            reqUrls.set(ev.requestId, { url: ev.request.url, method: ev.request.method });
          }
        };
        const onResp = (ev) => {
          const info = reqUrls.get(ev.requestId);
          if (info) {
            const status = ev.response?.status || 0;
            networkPosts.push({ ...info, status });
            if (status >= 200 && status < 400 && isNonTelemetryPostUrl(info.url)) {
              realPostSettledAt = Date.now();
            }
            if (/api\/non-user-graphql|\/applications(?:\/|$)|\/submit\b|job_app/i.test(info.url) && bodyReads.length < 6) {
              const reqId = ev.requestId;
              const shortUrl = String(info.url || '').split('?')[0].slice(0, 72);
              bodyReads.push(
                cdp.send('Network.getResponseBody', { requestId: reqId }, 2500)
                  .then((rb) => {
                    if (!rb || typeof rb.body !== 'string' || !rb.body || rb.body.length > 65536) return;
                    const raw = rb.base64Encoded ? Buffer.from(rb.body, 'base64').toString('utf8') : rb.body;
                    try {
                      const j = JSON.parse(raw);
                      if (Array.isArray(j?.errors) && j.errors.length) {
                        submitRespHints.push(`${shortUrl} err=${String(j.errors[0]?.message || j.errors[0]).slice(0, 100)}`);
                      } else if (j?.data && typeof j.data === 'object') {
                        const firstKey = Object.keys(j.data)[0] || '';
                        const val = j.data[firstKey];
                        if (val && typeof val === 'object') {
                          const flat = JSON.stringify(val);
                          if (/blocked|recaptcha|captcha|spam|error|invalid|denied|fail|rejected/i.test(flat)) {
                            submitRespHints.push(`${shortUrl} ${firstKey}=${flat.slice(0, 140)}`);
                          } else if (submitRespHints.length < 4 && /submit|apply|create/i.test(firstKey)) {
                            submitRespHints.push(`${shortUrl} ${firstKey}=ok`);
                          }
                        }
                      }
                    } catch {
                      if (/captcha|recaptcha|spam|blocked|error|invalid/i.test(raw)) {
                        submitRespHints.push(`${shortUrl} raw=${raw.replace(/\s+/g, ' ').slice(0, 100)}`);
                      }
                    }
                  })
                  .catch(() => {})
              );
            }
          }
        };
        cdp.on('Network.requestWillBeSent', onReq);
        cdp.on('Network.responseReceived', onResp);

        let postConfirm = null;
        let attemptedSubmit = false;
        let clickPt = null;

        if (canSolvePreGate) {
          attemptedSubmit = true;
          postConfirm = await trySolveSecurityCodeGate(Date.now() - 10 * 60_000);
          if (!postConfirm) {
            postConfirm = await inspectTab({ port, targetId: target.id, noMeta: true }).catch(() => null);
          }
        } else {
          let subBtn = pickBestSubmitButton(afterReport.buttons);
          if (!subBtn) {
            const scrolledPt = await measureSubmitButtonPoint('', true);
            if (scrolledPt && Number.isFinite(scrolledPt.cx) && Number.isFinite(scrolledPt.cy)) {
              subBtn = { text: 'submit', rect: scrolledPt, fallback: true };
            }
          }
          if (!subBtn) {
            cdp.off('Network.requestWillBeSent', onReq);
            cdp.off('Network.responseReceived', onResp);
            submitResult = { attempted: false, reason: 'NO_SUBMIT_BUTTON_FOUND' };
          } else {
            const clickSubmitPoint = async (pt, hint = '') => {
              if (!pt || !Number.isFinite(pt.cx) || !Number.isFinite(pt.cy)) return false;
              if (pt.hitOk === false) {
                return Boolean(await cdp.evalJs(`(() => { const b = ${FIND_SUBMIT_BTN_EXPR}(document, ${JSON.stringify(hint)}); if (b && typeof b.click === 'function') { b.click(); return true; } return false; })()`, { timeout: 3000 }).catch(() => false));
              }
              await dispatchMouseClick(cdp, pt.cx, pt.cy);
              return true;
            };
            const parsedFreshBtn = subBtn.fallback ? subBtn.rect : await measureSubmitButtonPoint(subBtn.text, subBtn.rect.cy > 600);
            clickPt = parsedFreshBtn || subBtn.rect;
            if (!clickPt || !Number.isFinite(clickPt.cx) || !Number.isFinite(clickPt.cy)) {
              cdp.off('Network.requestWillBeSent', onReq);
              cdp.off('Network.responseReceived', onResp);
              submitResult = { attempted: false, reason: 'NO_SUBMIT_BUTTON_FOUND' };
            } else {
              attemptedSubmit = true;
              const submitStartedAt = Date.now();
              await clickSubmitPoint(clickPt, subBtn.text || '');
              postConfirm = await waitSubmitOutcome();
              if (networkPosts.length === 0 && postConfirm && postConfirm.pageState !== 'APPLIED_CONFIRMATION' && !postConfirm.securityCodePrompt && !postConfirm.captchaDetected && !(postConfirm.errors?.length)) {
                const domClicked = await cdp.evalJs(`(() => { const b = ${FIND_SUBMIT_BTN_EXPR}(document, ${JSON.stringify(subBtn.text || '')}); if (b && !b.disabled && typeof b.click === 'function') { b.scrollIntoView({ behavior: 'instant', block: 'center' }); b.click(); return true; } return false; })()`, { timeout: 3000 }).catch(() => false);
                if (domClicked) {
                  realPostSettledAt = 0;
                  postConfirm = await waitSubmitOutcome();
                }
              }

              // Stale Resume/CV HTML5 validation or silent zero-POST after resume attach failure (NO-LLM-LEARNINGS #98/#104, CodeBlack/Glean ML)
              const hasRealSubmitPostBeforeRetry = networkPosts.some((p) => p.status >= 200 && p.status < 400 && !/sentry|analytics|datadog|segment|hcaptcha|recaptcha|SetFormValueToFile|Upload|assets?\.|static\.|fonts?|\.png|\.svg|\.css|\.js/i.test(p.url));
              const hadResumeAttachFailure = failed.some((x) => /resume|\bcv\b|file/i.test(String(x.label || '')));
              const needsResumeRetry = postConfirm && postConfirm.pageState !== 'APPLIED_CONFIRMATION' && (
                (postConfirm.errors || []).some((e) => /resume|cv is required/i.test(e)) ||
                (!hasRealSubmitPostBeforeRetry && hadResumeAttachFailure && !postConfirm.securityCodePrompt && !postConfirm.captchaDetected)
              );
              if (needsResumeRetry) {
                const vf = await import('./lib/value-finder.mjs');
                const cand = vf.loadCandidate();
                const rp = vf.getResumePath(cand, { url: beforeReport.url, title: beforeReport.title });
                const removedChips = await cdp.evalJs(`(() => {
                  const rm = [...document.querySelectorAll('button, [role="button"]')].filter((b) => {
                    if (b.closest?.('[data-field*="cover" i], [id*="cover" i], [class*="cover" i]')) return false;
                    return /^(?:remove(?:\\s*(?:file|attachment))?|delete(?:\\s*file)?|clear(?:\\s*file)?)$/i.test((b.innerText || b.getAttribute?.('aria-label') || '').trim());
                  });
                  for (const b of rm) b.click();
                  return rm.length;
                })()`, { timeout: 2500 }).catch(() => 0);
                if (removedChips > 0) await new Promise((r) => setTimeout(r, 600));
                let reattached = false;
                if (rp && fs.existsSync(rp)) {
                  const retryResumeField = plan.find((item) => item.field?.type === 'file')?.field || { id: 'resume', name: 'resume', label: 'resume' };
                  const cdpFileRes = await setFileInput(cdp, retryResumeField, rp).catch(() => ({ ok: false }));
                  if (cdpFileRes?.ok) {
                    reattached = true;
                    await new Promise((r) => setTimeout(r, 1400));
                  } else {
                    await injectDataTransferFile(cdp, rp, retryResumeField.id || 'resume').catch(() => {});
                  }
                }
                const pastedManually = !reattached && await cdp.evalJs(`(() => {
                  const btn = [...document.querySelectorAll('button, [role="button"]')].find((b) => /enter manually/i.test(b.innerText || ''));
                  if (!btn) return false;
                  btn.click();
                  return true;
                })()`, { timeout: 2500 }).catch(() => false);
                if (pastedManually) {
                  await new Promise((r) => setTimeout(r, 350));
                  const plainTxt = buildPlainResumeText(cand);
                  await cdp.evalJs(`(() => {
                    const ta = [...document.querySelectorAll('textarea')].find((t) => {
                      if (t.closest?.('[data-field*="cover" i], [id*="cover" i], [class*="cover" i]')) return false;
                      return /resume|paste|cv/i.test((t.id || '') + ' ' + (t.name || '') + ' ' + (t.getAttribute('aria-label') || '') + ' ' + (t.placeholder || ''));
                    });
                    if (!ta) return false;
                    ta.focus();
                    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
                    if (setter) setter.call(ta, ${JSON.stringify(plainTxt)});
                    else ta.value = ${JSON.stringify(plainTxt)};
                    if (ta._valueTracker) ta._valueTracker.setValue('');
                    ta.dispatchEvent(new InputEvent('input', { bubbles: true }));
                    ta.dispatchEvent(new Event('change', { bubbles: true }));
                    return true;
                  })()`, { timeout: 3000 }).catch(() => {});
                } else if (!reattached) {
                  await new Promise((r) => setTimeout(r, 600));
                }
                const retryPt = await measureSubmitButtonPoint(subBtn.text, true) || clickPt;
                if (retryPt && Number.isFinite(retryPt.cx)) {
                  realPostSettledAt = 0;
                  await dispatchMouseClick(cdp, retryPt.cx, retryPt.cy);
                  postConfirm = await waitSubmitOutcome();
                }
              }

              // Real-DOM retry for GH Remix react-select fields that rendered via fiber onChange without committing form state (e.g. Zinier "Degree is required.")
              if (postConfirm && postConfirm.pageState !== 'APPLIED_CONFIRMATION' && (postConfirm.errors || []).length) {
                const reqComboErrLabels = (postConfirm.errors || [])
                  .map((e) => String(e || '').trim().match(/^([A-Za-z0-9 ()/_'-]{2,45}?)\s+is\s+required\.?$/i)?.[1] || '')
                  .filter((lbl) => lbl && !/^(?:resume|cv|cover[\s_-]*letter)$/i.test(lbl));
                let retriedDomCombo = 0;
                for (const errLbl of reqComboErrLabels.slice(0, 3)) {
                  const errNorm = errLbl.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
                  const hitPlan = plan.find((pItem) => {
                    if (pItem.field?.widget !== 'combobox') return false;
                    const pNorm = String(pItem.field?.label || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
                    return pNorm && (pNorm === errNorm || pNorm.startsWith(errNorm) || errNorm.startsWith(pNorm));
                  });
                  if (!hitPlan) continue;
                  const domRetry = await setCombobox(cdp, hitPlan.field, hitPlan.value, { skipFiber: true }).catch(() => null);
                  if (domRetry?.ok) retriedDomCombo++;
                }
                if (retriedDomCombo > 0) {
                  await new Promise((r) => setTimeout(r, 400));
                  const retryPt = await measureSubmitButtonPoint(subBtn.text, true) || clickPt;
                  if (retryPt && Number.isFinite(retryPt.cx)) {
                    realPostSettledAt = 0;
                    await clickSubmitPoint(retryPt, subBtn.text || '');
                    postConfirm = await waitSubmitOutcome();
                  }
                }
              }

              // Attach grounded cover-letter PDF if ATS rejects submit for an unflagged cover letter (e.g. Newsweek GH)
              if (postConfirm && postConfirm.pageState !== 'APPLIED_CONFIRMATION' && (postConfirm.errors || []).some((e) => /cover[\s_-]*letter\s+is\s+required/i.test(e))) {
                const vf = await import('./lib/value-finder.mjs');
                const coverPdf = [
                  path.join(vf.REPO_ROOT, 'state/autoapply/portal-review/cover-letter.pdf'),
                  path.join(vf.REPO_ROOT, 'state/autoapply/resumes/Shivam_Mahajan_Cover_Letter.pdf'),
                ].find((cp) => fs.existsSync(cp));
                if (coverPdf) {
                  const coverRes = await setFileInput(cdp, { id: 'cover_letter', name: 'cover_letter', label: 'Cover Letter' }, coverPdf).catch(() => ({ ok: false }));
                  if (coverRes?.ok) {
                    await new Promise((r) => setTimeout(r, 1200));
                    const retryPt = await measureSubmitButtonPoint(subBtn.text, true) || clickPt;
                    if (retryPt && Number.isFinite(retryPt.cx)) {
                      realPostSettledAt = 0;
                      await clickSubmitPoint(retryPt, subBtn.text || '');
                      postConfirm = await waitSubmitOutcome();
                    }
                  }
                }
              }

              // Clear accidental demographic answers if GH embed rejects consent store (NO-LLM-LEARNINGS #15/#19)
              if (postConfirm && postConfirm.pageState !== 'APPLIED_CONFIRMATION' && (postConfirm.errors || []).some((e) => /demographic questions|accept the terms to proceed/i.test(e))) {
                await cdp.evalJs(`(() => {
                  const fields = [...document.querySelectorAll('.field, [class*="field"]')].filter((el) => /gender|race|ethnicity|hispanic|veteran|disability/i.test(el.innerText || ''));
                  for (const fld of fields) {
                    const ctrl = fld.querySelector('.select__control');
                    if (!ctrl) continue;
                    const fk = Object.keys(ctrl).find((k) => k.startsWith('__reactFiber$'));
                    let f = fk ? ctrl[fk] : null;
                    for (let hop = 0; hop < 22 && f; hop++) {
                      if (typeof f.memoizedProps?.onChange === 'function') {
                        try { f.memoizedProps.onChange(null, { action: 'clear' }); } catch {}
                        break;
                      }
                      f = f.return;
                    }
                  }
                })()`, { timeout: 3500 }).catch(() => {});
                await new Promise((r) => setTimeout(r, 300));
                const retryPt = await measureSubmitButtonPoint(subBtn.text, true) || clickPt;
                if (retryPt && Number.isFinite(retryPt.cx)) {
                  realPostSettledAt = 0;
                  await dispatchMouseClick(cdp, retryPt.cx, retryPt.cy);
                  postConfirm = await waitSubmitOutcome();
                }
              }

              // Lever bogus 'File exceeds 100MB' client validation quirk clears on Submit re-click (WAVE-109)
              if (isLever && postConfirm && postConfirm.pageState !== 'APPLIED_CONFIRMATION' && (postConfirm.errors || []).some((e) => /exceeds\s*100\s*mb/i.test(e))) {
                await new Promise((r) => setTimeout(r, 700));
                const retryPt = await measureSubmitButtonPoint(subBtn.text, true) || clickPt;
                if (retryPt && Number.isFinite(retryPt.cx)) {
                  realPostSettledAt = 0;
                  await dispatchMouseClick(cdp, retryPt.cx, retryPt.cy);
                  postConfirm = await waitSubmitOutcome();
                }
              }

              // Greenhouse signals emailed OTP requirement with HTTP 428 before the code inputs always finish painting.
              if (!postConfirm?.securityCodePrompt && postConfirm?.pageState !== 'APPLIED_CONFIRMATION' && networkPosts.some((p) => p.status === 428 && /greenhouse\.io/i.test(p.url))) {
                for (let wp = 0; wp < 4; wp++) {
                  await new Promise((r) => setTimeout(r, 1000));
                  const refreshed = await inspectTab({ port, targetId: target.id, noMeta: true }).catch(() => null);
                  if (refreshed) postConfirm = refreshed;
                  if (postConfirm?.securityCodePrompt || postConfirm?.pageState === 'APPLIED_CONFIRMATION') break;
                }
              }

              // Auto-solve Greenhouse post-submit Email Verification Code via IMAP OTP
              if (postConfirm?.securityCodePrompt) {
                const otpSnap = await trySolveSecurityCodeGate(submitStartedAt);
                if (otpSnap) postConfirm = otpSnap;
              }
            }
          }
        }

        if (attemptedSubmit) {
          cdp.off('Network.requestWillBeSent', onReq);
          cdp.off('Network.responseReceived', onResp);
          if (bodyReads.length) {
            await Promise.race([
              Promise.allSettled(bodyReads),
              new Promise((r) => setTimeout(r, 1500)),
            ]);
          }

          let submitInvalid = [];
          let submitClickHit = '';
          const isZeroPostActive =
            networkPosts.length === 0 &&
            postConfirm?.pageState === 'ACTIVE_FORM' &&
            !(postConfirm?.errors?.length) &&
            !postConfirm?.securityCodePrompt &&
            !postConfirm?.captchaDetected;
          if (isZeroPostActive && clickPt && Number.isFinite(clickPt.cx) && Number.isFinite(clickPt.cy)) {
            const diagRaw = await cdp.evalJs(`(() => {
              const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
              const inv = [];
              for (const el of document.querySelectorAll('input, select, textarea')) {
                if (el.type === 'hidden' || el.disabled) continue;
                if (typeof el.checkValidity === 'function' && !el.checkValidity()) {
                  const lbl = el.getAttribute('aria-label') || el.id || el.name || el.type;
                  inv.push({ field: norm(lbl).slice(0, 40), msg: norm(el.validationMessage || 'invalid').slice(0, 80) });
                }
                if (inv.length >= 4) break;
              }
              const hit = document.elementFromPoint(${Math.round(clickPt.cx)}, ${Math.round(clickPt.cy)});
              const hitDesc = hit ? norm(hit.tagName + (hit.id ? '#' + hit.id : '') + ':' + (hit.innerText || hit.value || hit.getAttribute?.('aria-label') || '')).slice(0, 60) : 'none';
              return JSON.stringify({ inv, hitDesc });
            })()`, { timeout: 3000 }).catch(() => '{}');
            try {
              const diag = JSON.parse(diagRaw || '{}');
              submitInvalid = Array.isArray(diag.inv) ? diag.inv : [];
              submitClickHit = String(diag.hitDesc || '');
            } catch {}

            // Only retry with direct JS button click when literally ZERO POSTs left the browser and HTML5 validity passes (no double-send risk).
            if (submitInvalid.length === 0) {
              const jsClicked = await cdp.evalJs(`(() => {
                const b = ${FIND_SUBMIT_BTN_EXPR}(document, '');
                if (!b) return false;
                b.scrollIntoView({ behavior: 'instant', block: 'center' });
                if (typeof b.click === 'function') b.click();
                else if (typeof b.closest?.('form')?.requestSubmit === 'function') {
                  try { b.closest('form').requestSubmit(b); } catch {}
                }
                return true;
              })()`, { timeout: 3000 }).catch(() => false);
              if (jsClicked) {
                cdp.on('Network.requestWillBeSent', onReq);
                cdp.on('Network.responseReceived', onResp);
                realPostSettledAt = 0;
                postConfirm = await waitSubmitOutcome();
                cdp.off('Network.requestWillBeSent', onReq);
                cdp.off('Network.responseReceived', onResp);
                if (bodyReads.length) {
                  await Promise.race([
                    Promise.allSettled(bodyReads),
                    new Promise((r) => setTimeout(r, 1500)),
                  ]);
                }
              }
            }
          }

          const okPost = networkPosts.find((p) => p.status >= 200 && p.status < 400 && !/sentry|analytics|datadog|segment|hcaptcha|recaptcha|SetFormValueToFile|Upload|assets?\.|static\.|fonts?|\.png|\.svg|\.css|\.js/i.test(p.url));
          const hasExplicitEndpointPost = Boolean(okPost && okPost.status < 400 && /(?:job_app|applications(?:\/|$)|\bapply\b|candidates\/|submit)/i.test(okPost.url));
          const bodyConfirmText = String((postConfirm?.url || '') + ' ' + (postConfirm?.bodySnippet || '')).toLowerCase();
          const hasConfirmSignal = /thank\s+you|application\s+(?:has\s+been\s+|was\s+|is\s+)?(?:submitted|received|sent)|we(?:'ve|\s+have)\s+received|successfully\s+(?:submitted|applied)|already\s+applied|\/thanks\b|\/confirmation\b/i.test(bodyConfirmText);
          const confirmed = postConfirm?.pageState === 'APPLIED_CONFIRMATION' || (hasExplicitEndpointPost && hasConfirmSignal && !(postConfirm?.errors?.length) && postConfirm?.pageState !== 'ACTIVE_FORM' && postConfirm?.pageState !== 'CAPTCHA_PRESENT' && postConfirm?.pageState !== 'SECURITY_CODE_GATE');
          const spamOrCaptchaHint = submitRespHints.find((h) => /recaptcha|captcha|spam|blocked/i.test(h));
          const ghPosts = networkPosts.filter((p) => /greenhouse\.io/i.test(p.url));
          const hadGh428 = ghPosts[ghPosts.length - 1]?.status === 428;
          const submitReason = confirmed
            ? 'CONFIRMED'
            : (postConfirm?.securityCodePrompt
              ? 'SECURITY_CODE_GATE'
              : (hadGh428 && postConfirm?.pageState !== 'APPLIED_CONFIRMATION'
                ? 'SECURITY_CODE_GATE_428'
                : (postConfirm?.captchaDetected
                ? 'CAPTCHA_PRESENT'
                : (postConfirm?.errors?.[0]
                  ? 'SUBMIT_ERROR:' + String(postConfirm.errors[0]).replace(/\s+/g, ' ').slice(0, 80)
                  : (submitInvalid.length
                    ? 'SUBMIT_HTML5_INVALID:' + `${submitInvalid[0].field}:${submitInvalid[0].msg}`.slice(0, 72)
                    : (spamOrCaptchaHint
                      ? 'SUBMIT_BLOCKED:' + spamOrCaptchaHint.slice(0, 80)
                      : (networkPosts.length === 0 && submitClickHit
                        ? 'SUBMIT_ZERO_POST:' + submitClickHit.slice(0, 64)
                        : 'SUBMIT_UNCONFIRMED')))))));
          submitResult = {
            attempted: true,
            confirmed,
            reason: submitReason,
            pageState: postConfirm?.pageState || 'UNKNOWN',
            errors: postConfirm?.errors || [],
            networkPosts,
            submitRespHints: submitRespHints.slice(0, 4),
            submitInvalid,
            submitClickHit,
          };

          if (confirmed && opts.rowId) {
            try {
              const confirmSourceUrl = /^https?:\/\//i.test(postConfirm?.url || '') ? postConfirm.url : (target.url || '');
              const resumeItemForRec = filled.find((x) => x.rule === 'resume_pdf' || x.rule === 'resume_docx')
                || plan.find((x) => x.rule === 'resume_pdf' || x.rule === 'resume_docx');
              const resumePdf = resumeItemForRec?.value ? path.basename(String(resumeItemForRec.value)) : '';
              const rec = await captureAndRecordConfirmation({
                rowId: opts.rowId,
                jobUrl: confirmSourceUrl,
                company: beforeReport.employerKey || '',
                title: beforeReport.title || '',
                resumePdf,
                port,
                targetId: target.id,
                wsUrl: target.webSocketDebuggerUrl,
              });
              submitResult.recorded = Boolean(rec?.ok);
              if (rec?.screenshot) submitResult.screenshot = rec.screenshot;
              if (resumePdf) submitResult.resumePdf = resumePdf;
              if (!rec?.ok) submitResult.recordError = rec?.message || 'record failed';
            } catch (recErr) {
              submitResult.recordError = recErr.message;
            }
          }
          if ((confirmed || postConfirm?.pageState === 'APPLIED_CONFIRMATION') && !opts.keepTab) {
            const c = await ensureAnchorAndCloseTab(target.id, port).catch(() => ({ closed: false }));
            submitResult.tabClosed = Boolean(c.closed);
          }
        }
      }
    }

    const auditResumeItem = filled.find((x) => x.rule === 'resume_pdf' || x.rule === 'resume_docx')
      || plan.find((x) => x.rule === 'resume_pdf' || x.rule === 'resume_docx');
    const auditResumePdf = auditResumeItem?.value ? path.basename(String(auditResumeItem.value)) : '';

    appendFillAuditRecord({
      auditVersion: 2,
      at: new Date().toISOString(),
      rowId: opts.rowId || '',
      company: beforeReport.employerKey || '',
      title: beforeReport.title || '',
      ats: afterReport.ats || beforeReport.ats || '',
      url: target.url,
      resumePdf: auditResumePdf,
      filledCount: filled.length,
      failedCount: failed.length,
      submitted: Boolean(submitResult?.confirmed),
      submitReason: submitResult?.reason || '',
      postPageState: submitResult?.pageState || '',
      submitErrors: (submitResult?.errors || []).slice(0, 3).map((e) => String(e).replace(/\s+/g, ' ').slice(0, 140)),
      submitPosts: (submitResult?.networkPosts || []).slice(0, 8).map((p) => ({ m: p.method, s: p.status, u: String(p.url || '').split('?')[0].slice(0, 100) })),
      submitRespHints: (submitResult?.submitRespHints || []).slice(0, 4),
      submitInvalid: (submitResult?.submitInvalid || []).slice(0, 4),
      submitClickHit: submitResult?.submitClickHit || '',
      items: [
        ...filled.map((x) => ({ index: x.index, fieldKey: x.fieldKey || '', label: x.label, type: x.type || '', options: x.options || [], value: x.actual ?? x.value, planned: x.value, rule: x.rule || '', source: x.source || 'rule', ok: true })),
        ...failed.map((x) => ({ index: x.index, fieldKey: x.fieldKey || '', label: x.label, type: x.type || '', options: x.options || [], planned: x.value, rule: x.rule || '', source: x.source || 'rule', ok: false, reason: x.reason || '' })),
      ],
      reqUnresolved: reqUnresolved.filter((f) => !isOtpSecurityField(f)).map((f) => {
        const ab = abstainByKey.get(fieldAuditKey(f));
        return {
          index: f.index,
          fieldKey: fieldAuditKey(f),
          id: f.id || '',
          name: f.name || '',
          label: f.label || f.name,
          choiceLabel: f.choiceLabel || '',
          isMultiCheckbox: Boolean(f.isMultiCheckbox),
          type: f.widget || f.type,
          options: Array.isArray(f.options) ? f.options.slice(0, 12) : [],
          abstainRule: ab?.rule || '',
          abstainReason: ab?.reason || '',
        };
      }),
    }, opts.auditPath);
    if (!opts.auditPath && opts.documentQa === true) {
      try { buildQaDocumentation(); } catch {}
    }

    // Workday multi-step wizard progression: advance Save & Continue / Next up to 5 steps
    const wdDepth = Number(opts._wdDepth || 0);
    const shouldAdvanceWorkday = Boolean(
      afterReport.ats === 'workday' &&
      opts.submit &&
      !submitResult?.confirmed &&
      submitResult?.attempted &&
      !(submitResult?.errors?.length) &&
      !submitResult?.securityCodePrompt &&
      !submitResult?.captchaDetected &&
      wdDepth < 5 &&
      submitResult?.pageState !== 'APPLIED_CONFIRMATION' &&
      submitResult?.pageState !== 'LOGIN_OR_AUTH_WALL'
    );
    if (shouldAdvanceWorkday) {
      await new Promise((r) => setTimeout(r, 1200));
      cdp.close();
      const nextStep = await fillTab({ ...opts, url: '', targetId: target.id, _wdDepth: wdDepth + 1 });
      return {
        ...nextStep,
        filledCount: filled.length + Number(nextStep?.filledCount || 0),
        failedCount: Number(nextStep?.failedCount || 0),
        wdStepsAdvanced: (Number(nextStep?.wdStepsAdvanced || 0)) + 1,
      };
    }

    return {
      stage: 'executed',
      url: target.url,
      filledCount: filled.length,
      failedCount: failed.length,
      filled,
      failed,
      afterReport,
      submitResult,
    };
  } finally {
    cdp.close();
  }
}

if (process.argv[1] === __filename) {
  const args = process.argv.slice(2);
  const argVal = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : '';
  };
  let answers = {};
  const ansArg = argVal('--answers');
  if (ansArg) {
    answers = fs.existsSync(ansArg) ? JSON.parse(fs.readFileSync(ansArg, 'utf8')) : JSON.parse(ansArg);
  }
  fillTab({
    port: argVal('--port') || DEFAULT_CDP_PORT,
    match: argVal('--match'),
    url: argVal('--url'),
    targetId: argVal('--target'),
    rowId: argVal('--row-id'),
    answers,
    semantic: args.includes('--semantic'),
    jsClicks: args.includes('--js-clicks'),
    dryRun: args.includes('--dry-run'),
    submit: args.includes('--submit'),
    keepTab: args.includes('--keep-tab'),
  })
    .then((res) => {
      if (args.includes('--json')) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`STAGE: ${res.stage} | filled=${res.filledCount ?? 0} failed=${res.failedCount ?? 0}`);
        if (res.filled?.length) console.log('FILLED:', res.filled.map((x) => `[${x.index}] ${x.label}=${JSON.stringify(x.actual)}`).join(' | '));
        if (res.failed?.length) console.log('FAILED:', res.failed.map((x) => `[${x.index}] ${x.label}:${x.reason}`).join(' | '));
        if (res.submitResult) console.log('SUBMIT:', JSON.stringify(res.submitResult));
        if (res.afterReport) console.log('--- POST-FILL INSPECT ---\n' + formatBlindReport(res.afterReport));
      }
      process.exit(0);
    })
    .catch((err) => {
      try { require('node:fs').appendFileSync(path.join(__dirname, '..', 'out', 'cu-fill-crash.txt'), new Date().toISOString() + '\n' + (err.stack || err.message || err) + '\n---\n'); } catch {}
      console.error('cu-fill error:', err.stack || err.message || err);
      process.exit(1);
    });
}
