import fs from 'node:fs';
import path from 'node:path';
import { activateTab, connectCdp, DEFAULT_CDP_PORT, listTargets, pickTarget } from './lib/cdp.mjs';
import { sanitizeUntrustedWebText } from './lib/llm-cache-bridge.mjs';

const __filename = new URL(import.meta.url).pathname.replace(/^\/(\w):/, '$1:');
const __dirname = path.dirname(__filename);

const L = (...lines) => lines.join('\n');
export const PAGE_EXTRACT_EXPR = L(
  '(() => {',
  "  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();",
  "  const vis = (el) => { if (!el || el.nodeType !== 1) return false; if (/requiredInput/i.test(String(el.className || ''))) return false; if (el.getAttribute('aria-hidden') === 'true' && !el.closest('.select__control')) return false; const s = el.ownerDocument.defaultView.getComputedStyle(el); if (!s || s.display === 'none' || s.visibility === 'hidden') return false; if (parseFloat(s.opacity) === 0 && !el.classList.contains('select__input')) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };",
  "  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) }; };",
  '  const collectRoots = (root, out = []) => {',
  '    out.push(root);',
  '    for (const el of root.querySelectorAll("*")) {',
  '      if (el.shadowRoot) collectRoots(el.shadowRoot, out);',
  '      if (el.tagName === "IFRAME") { try { if (el.contentDocument) collectRoots(el.contentDocument, out); } catch {} }',
  '    }',
  '    return out;',
  '  };',
  '  const roots = collectRoots(document);',
  '  const all = roots.flatMap((r) => [...r.querySelectorAll(\'input, select, textarea, [role="combobox"], [role="spinbutton"], button[aria-haspopup="listbox"]\')]);',
  "  const closestShadow = (el, sel) => { let cur = el; while (cur) { const h = cur.closest?.(sel); if (h) return h; cur = cur.getRootNode?.()?.host || null; } return null; };",
  "  const hasNamedFile = all.some((f) => f.type === 'file' && (f.id || f.name || f.getAttribute('aria-label') || f.getAttribute('data-test')));",
  "  const labelFor = (el) => {",
  "    const labelTextOnly = (node) => { if (!node) return ''; if (!node.querySelector || !node.querySelector('select')) return node.innerText || ''; const cl = node.cloneNode(true); cl.querySelectorAll('select, option').forEach((n) => n.remove()); return cl.innerText || cl.textContent || ''; };",
  "    const p = [el.getAttribute('aria-label')];",
  "    const root = el.getRootNode();",
  "    const lby = el.getAttribute('aria-labelledby');",
  "    if (lby) for (const id of lby.split(/\\s+/)) { const ref = (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id); if (ref) p.push(ref.innerText); }",
  "    if (el.id) { const lb = (root.querySelector ? root.querySelector('label[for=\\\"' + CSS.escape(el.id) + '\\\"]') : null) || document.querySelector('label[for=\\\"' + CSS.escape(el.id) + '\\\"]'); if (lb) p.push(lb.innerText); }",
  "    const cl = el.closest('label'); if (cl) p.push(labelTextOnly(cl));",
  "    const prevSib = el.previousElementSibling || el.parentElement?.previousElementSibling || el.parentElement?.parentElement?.previousElementSibling;",
  "    if (prevSib && /^(label|span|p|div|strong|h3|h4)$/i.test(prevSib.tagName) && !/select__placeholder|placeholder/i.test(String(prevSib.className || ''))) p.push(prevSib.innerText);",
  "    const subWrap = el.closest('.sub-field, .column, .input-wrap, .field-row, li > div');",
  "    if (subWrap) { const sl = subWrap.querySelector('label, .label, span'); if (sl && !sl.querySelector('input, select, textarea')) p.push(sl.innerText); }",
  "    const fw = el.closest('[data-automation-id^=\"formField-\"], .field, .application-field, [class*=\"field\"], [class*=\"Field\"], fieldset, [class*=\"Question\"], [class*=\"question\"], [class*=\"ashby-application-form-field\"], .c-field, li.question, .question, spl-form-element, oc-form-element');",
  "    const elType = el.tagName === 'INPUT' ? (el.type || 'text').toLowerCase() : el.tagName.toLowerCase();",
  "    const fwMulti = fw ? fw.querySelectorAll('input:not([type=\"hidden\"]):not([type=\"radio\"]):not([type=\"checkbox\"]), select, textarea, [role=\"combobox\"]').length > 1 : false;",
  "    const fwHasGroupChoices = fw && elType !== 'radio' && elType !== 'checkbox' && elType !== 'file' ? fw.querySelectorAll('input[type=\"checkbox\"], input[type=\"radio\"]').length >= 2 : false;",
  "    const ph = el.getAttribute('placeholder');",
  "    if ((fwMulti || fwHasGroupChoices) && ph && ph.trim().length >= 2) p.push(ph);",
  "    if (fw && fwHasGroupChoices && !ph && !p.some(Boolean)) p.push('Other specify');",
  "    if (fw && !fwHasGroupChoices && (!fwMulti || !ph)) { const hd = fw.querySelector('.ashby-application-form-question-title, label:not([for*=\"dropzone\"]), legend, .question-text, [class*=\"label\"], [class*=\"Label\"], [class*=\"question\"], [class*=\"Question\"], spl-label, p, h3, h4'); if (hd && !hd.querySelector('input[type=\"radio\"], input[type=\"checkbox\"]')) p.push(labelTextOnly(hd)); }",
  "    if (root && root.host) {",
  "      let host = root.host;",
  "      for (let hop = 0; hop < 4 && host; hop++) {",
  "        const hl = host.getAttribute('label') || host.getAttribute('aria-label') || host.querySelector?.('label, spl-label, .label')?.innerText;",
  "        if (hl) { p.push(hl); break; }",
  "        host = host.getRootNode()?.host || null;",
  "      }",
  "    }",
  "    const u = []; for (const t of p) { const n = norm(t); if (!n) continue; if (/^(?:select(?:\\s+(?:one|option|an?\\s+option|value))?|choose(?:\\s+(?:one|option))?|please\\s+select|start\\s+typing|type\\s+to\\s+search|type\\s+here|--+)[.\\s*…]*$/i.test(n)) continue; if (n.length > 300 || /(?:US Dollar|Canadian Dollar|Euro \\(€\\)|Indian Rupee)/i.test(n) && n.length > 100) continue; if (!u.some((x) => x.toLowerCase() === n.toLowerCase())) u.push(n); }",
  "    return u[0] || '';",
  "  };",
  "  const radioGroupLabelFor = (el) => {",
  "    const root = el.getRootNode();",
  "    const nm = el.name || '';",
  "    let node = el.parentElement;",
  "    for (let d = 0; d < 6 && node; d++) {",
  "      const same = nm && root.querySelectorAll ? node.querySelectorAll('input[type=\"' + el.type + '\"][name=\"' + CSS.escape(nm) + '\"]').length : 0;",
  "      if (same >= 2 || node.matches('.c-field, li.question, .question, fieldset, [role=\"radiogroup\"], .ashby-application-form-field-entry, spl-radio-group')) {",
  "        const hdr = node.querySelector('.ashby-application-form-question-title, legend, .question-text, .field-label, .label, p, h3, h4');",
  "        if (hdr && !hdr.querySelector('input') && norm(hdr.innerText) && !/^(yes|no)$/i.test(norm(hdr.innerText))) return norm(hdr.innerText);",
  "        const clone = node.cloneNode(true);",
  "        clone.querySelectorAll('input, select, textarea, button, label, script, style, .error, [role=\"alert\"]').forEach((n) => n.remove());",
  "        const stripped = norm(clone.innerText || clone.textContent || '');",
  "        if (stripped && stripped.length >= 3 && !/^(select|choose)\\b/i.test(stripped)) return stripped.slice(0, 260);",
  "      }",
  "      node = node.parentElement;",
  "      if (!node || node.matches('form, body, html')) break;",
  "    }",
  "    return labelFor(el);",
  "  };",
  "  const choiceLabelFor = (el) => {",
  "    const root = el.getRootNode();",
  "    if (el.id) { const lb = (root.querySelector ? root.querySelector('label[for=\\\"' + CSS.escape(el.id) + '\\\"]') : null) || document.querySelector('label[for=\\\"' + CSS.escape(el.id) + '\\\"]'); if (lb) return norm(lb.innerText); }",
  "    const cl = el.closest('label'); if (cl) return norm(cl.innerText);",
  "    if (el.nextSibling && el.nextSibling.nodeType === 3 && norm(el.nextSibling.nodeValue)) return norm(el.nextSibling.nodeValue);",
  "    if (el.parentElement?.nextSibling && el.parentElement.nextSibling.nodeType === 3 && norm(el.parentElement.nextSibling.nodeValue)) return norm(el.parentElement.nextSibling.nodeValue);",
  "    const sib = el.nextElementSibling || el.previousElementSibling || el.parentElement?.querySelector('span, label');",
  "    return norm(sib?.innerText || el.value || '');",
  "  };",
  '  const fields = [];',
  '  const done = new Set();',
  '  for (const el of all) {',
  '    if (done.has(el)) continue;',
  '    const tag = el.tagName.toLowerCase();',
  "    const role = (el.getAttribute('role') || '').toLowerCase();",
  "    const isAriaListboxBtn = tag === 'button' && el.getAttribute('aria-haspopup') === 'listbox';",
  "    if (isAriaListboxBtn && (el.closest('[data-automation-id=\"utilityButtonBar\"], [data-automation-id=\"utilityButtonBarLanguageMenu\"], spl-phone-field, [class*=\"iti\"]') || /^(utilityMenuButton|navigationItem-)/i.test(el.getAttribute('data-automation-id') || ''))) continue;",
  "    const type = isAriaListboxBtn ? 'aria_listbox' : role === 'spinbutton' ? 'spinbutton' : tag === 'input' ? (el.type || 'text').toLowerCase() : tag;",
  "    if (!isAriaListboxBtn && (type === 'hidden' || type === 'submit' || type === 'button')) continue;",
  "    const hpMeta = ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.className || '')).toLowerCase();",
  "    if (/^hp[_-]/.test((el.name || '').toLowerCase()) || /\\bhoneypot\\b/.test(hpMeta)) continue;",
  '    if (type === "file") {',
  '      const acc = (el.accept || "").toLowerCase();',
  '      const fmeta = [el.id, el.name, el.getAttribute("aria-label") || "", el.className || ""].join(" ").toLowerCase();',
  '      const isExplicitResumeSlot = /^_?systemfield_resume$|^resume$/i.test((el.id || "").trim()) || /^_?systemfield_resume$|^resume$/i.test((el.name || "").trim());',
  '      const isImg = acc.includes("image/") && !acc.includes("pdf") && !acc.includes(".doc");',
  '      const isAvatar = /\\b(avatar|photo|headshot|profile[-_ ]?(?:pic|picture|image))\\b/i.test(fmeta);',
  '      const inResumeDrop = Boolean(el.closest(\'spl-dropzone, [data-test*="resume" i], [class*="resume" i], [id*="resume" i]\') || el.getRootNode()?.host?.tagName === "SPL-DROPZONE");',
  '      let ancTxt = ""; let anc = el.parentElement; for (let k = 0; k < 4 && anc && anc !== document.body; k++) { if (anc.querySelectorAll(\'input[type="file"]\').length > 1) break; ancTxt = (anc.innerText || "").slice(0, 260); anc = anc.parentElement; }',
  '      const wrapHint = ((el.closest(\'[class*="autofill" i], [data-testid*="autofill" i], [data-test*="autofill" i]\') ? "autofill" : "") + " " + ancTxt).toLowerCase();',
  '      if (!isExplicitResumeSlot && (/\\bautofill\\b|application\\s+limits|autofill\\s+from\\s+resume/i.test(fmeta + " " + wrapHint)) && hasNamedFile) continue;',
  '      if ((isImg || isAvatar) && !inResumeDrop) continue;',
  '      if (hasNamedFile && !el.id && !el.name && !el.getAttribute("aria-label") && !el.getAttribute("data-test") && !labelFor(el)) continue;',
  '    }',
  '    if (type !== "file" && !vis(el)) continue;',
  '    done.add(el);',
  "    const cbWrap = (type === 'checkbox') ? el.closest('.field, fieldset, .checkbox-group, .c-field, li.question, [class*=\"checkbox\"], [class*=\"Question\"], [class*=\"Field\"]') : null;",
  "    const cbCount = cbWrap ? cbWrap.querySelectorAll('input[type=\"checkbox\"]').length : 0;",
  "    const isMultiCheckbox = Boolean(type === 'checkbox' && ((el.name && el.name.endsWith('[]')) || cbCount >= 2));",
  "    const groupKey = (type === 'radio' || isMultiCheckbox) ? (el.name || cbWrap?.getAttribute('id') || ('lbl:' + norm((cbWrap?.querySelector('legend, label, .question-text, p, h3, h4')?.innerText || '')).slice(0, 60))) : '';",
  "    const lbl = (type === 'radio' || isMultiCheckbox) ? radioGroupLabelFor(el) : labelFor(el);",
  "    const choiceLbl = (type === 'radio' || type === 'checkbox') ? choiceLabelFor(el) : '';",
  "    const isRS = Boolean(el.closest('.select__control, [class*=\"select__control\"], [class*=\"select__container\"], .select-shell') || el.getAttribute('role') === 'combobox');",
  "    let cur = '';",
  "    if (isRS) {",
  "      const rsBox = el.closest('.select__control, [class*=\"select__control\"], .select-shell, .select__container, .field') || el.parentElement?.closest('div');",
  "      const scope = rsBox === el ? el.parentElement : rsBox;",
  "      const sv = scope?.querySelector('.select__single-value, [class*=\"singleValue\"], [class*=\"single-value\"]')?.innerText || '';",
  "      const mv = [...(scope?.querySelectorAll('.select__multi-value__label, [class*=\"multiValue\"] [class*=\"label\"], [class*=\"chip\"]') || [])].map((x) => norm(x.innerText)).filter(Boolean).join(', ');",
  "      cur = norm(sv || mv);",
  "      if (!cur) {",
  "        const ariaSel = el.getAttribute('aria-valuetext') || el.parentElement?.querySelector('[aria-live]')?.innerText || '';",
  "        const m = norm(ariaSel).match(/^(.+?),?\\s*selected\\.?$/i);",
  "        if (m) cur = norm(m[1]);",
  "      }",
  "    }",
  "    if (cur) {}",
  "    else if (isAriaListboxBtn) { const t = norm(el.innerText || el.getAttribute('aria-label') || ''); cur = /^select\\s*(?:one|option|value)?$|^choose\\b|^--$/i.test(t) ? '' : t; }",
  "    else if (role === 'spinbutton') cur = norm(el.value ?? el.getAttribute('aria-valuenow') ?? '');",
  "    else if (tag === 'select') cur = el.selectedIndex >= 0 ? norm(el.options[el.selectedIndex]?.text || el.value) : '';",
  "    else if (type === 'checkbox' || type === 'radio') cur = el.checked ? (choiceLbl || 'true') : '';",
  "    else if (type === 'file') cur = el.files?.length ? [...el.files].map((f) => f.name).join(', ') : '';",
  "    else cur = norm(el.value || '');",
  "    let opts = [];",
  "    if (tag === 'select') opts = [...el.options].map((o) => norm(o.text)).slice(0, 80);",
  "    else if (isRS) {",
  "      try {",
  "        const ctrl = el.closest('.select__control') || el;",
  "        const fk = Object.keys(ctrl).find((k) => k.startsWith('__reactFiber$'));",
  "        let f = fk ? ctrl[fk] : null;",
  "        for (let hop = 0; hop < 22 && f; hop++) {",
  "          const mp = f.memoizedProps;",
  "          if (mp && Array.isArray(mp.options) && mp.options.length > 0) {",
  "            opts = mp.options.map((o) => norm((o && o.label) ?? (o && o.value) ?? o)).filter(Boolean).slice(0, 260);",
  "            break;",
  "          }",
  "          f = f.return;",
  "        }",
  "      } catch {}",
  "    }",
  "    const rsReqMark = Boolean(isRS && el.closest('.field, [class*=\"field\"]')?.querySelector('input[class*=\"requiredInput\"][required], label [class*=\"required\"], span.asterisk'));",
  "    const req = Boolean(el.required || el.getAttribute('aria-required') === 'true' || rsReqMark || /\\*/.test(lbl) || (type === 'checkbox' && choiceLbl && /\\*/.test(choiceLbl)));",
  "    const automationId = el.getAttribute('data-automation-id') || el.closest('[data-automation-id^=\"formField-\"]')?.getAttribute('data-automation-id') || '';",
  "    fields.push({ index: fields.length, widget: isAriaListboxBtn ? 'aria_listbox' : role === 'spinbutton' ? 'spinbutton' : isRS ? 'combobox' : tag === 'select' ? 'select' : type, tag, type, name: el.name || '', id: el.id || '', automationId, label: lbl, choiceLabel: choiceLbl, isMultiCheckbox, groupKey, ariaLabel: norm(el.getAttribute('aria-label') || ''), placeholder: norm(el.getAttribute('placeholder') || ''), required: req, value: cur, checked: (type === 'checkbox' || type === 'radio') ? Boolean(el.checked) : undefined, empty: (type === 'checkbox' || type === 'radio') ? !el.checked : !cur, invalid: el.getAttribute('aria-invalid') === 'true', options: opts, rect: rect(el) });",
  '  }',
  "  for (const entry of roots.flatMap((r) => [...r.querySelectorAll('.ashby-application-form-field-entry')])) {",
  "    if (entry.querySelector('input:not([type=\"hidden\"]), select, textarea, [role=\"combobox\"]')) continue;",
  "    const titleEl = entry.querySelector('.ashby-application-form-question-title, label');",
  "    const lbl = norm(titleEl?.innerText || titleEl?.textContent || '');",
  '    if (!lbl) continue;',
  "    const optBtns = [...entry.querySelectorAll('button')].filter((b) => {",
  '      if (!vis(b)) return false;',
  "      const bt = norm(b.innerText || b.textContent || '');",
  '      if (!bt || bt.length > 80) return false;',
  '      return !/^(?:attach|upload|remove|delete|clear|submit|apply|cancel|replace|choose\\s+file|browse)/i.test(bt);',
  '    });',
  '    if (optBtns.length < 2 || optBtns.length > 12) continue;',
  "    const opts = optBtns.map((b) => norm(b.innerText || b.textContent || ''));",
  "    const activeBtn = optBtns.find((b) => b.getAttribute('aria-pressed') === 'true' || b.getAttribute('data-selected') === 'true' || b.getAttribute('aria-checked') === 'true' || /(?:^|[\\s_-])(?:active|selected|checked)(?:[\\s_-]|$)/i.test(String(b.className || '')));",
  "    const cur = activeBtn ? norm(activeBtn.innerText || activeBtn.textContent || '') : '';",
  "    const req = Boolean(entry.getAttribute('data-required') === 'true' || entry.getAttribute('aria-required') === 'true' || titleEl?.getAttribute?.('aria-required') === 'true' || /required/i.test(String(titleEl?.className || '')) || /\\*/.test(lbl));",
  "    fields.push({ index: fields.length, widget: 'toggle_buttons', tag: 'button', type: 'toggle_buttons', name: '', id: entry.id || '', automationId: '', label: lbl, choiceLabel: '', isMultiCheckbox: false, groupKey: 'ashby-toggle:' + lbl.slice(0, 60), ariaLabel: lbl, placeholder: '', required: req, value: cur, empty: !cur, invalid: entry.getAttribute('aria-invalid') === 'true', options: opts, rect: rect(optBtns[0]) });",
  '  }',
  '  const rawButtons = roots.flatMap((r) => [...r.querySelectorAll(\'button, [role="button"], input[type="submit"], a#st-apply, a.js-oneclick, a.button.submit, button.submit, a[href*="/apply"], spl-button, oc-button, [data-ui*="submit" i], [data-ui*="apply" i], [data-qa*="submit" i], [data-automation-id="adventureButton"], [data-automation-id="applyManually"], [data-automation-id="bottom-navigation-next-button"]\')]).filter(vis).map((b) => { const inPhonePicker = Boolean(closestShadow(b, \'spl-phone-field, [class*="phone"], [class*="iti"]\')); const rawTxt = b.innerText || b.shadowRoot?.textContent || b.textContent || b.value || b.getAttribute(\'aria-label\') || \'\'; return { text: norm(rawTxt), type: (b.type || \'\').toLowerCase(), automationId: b.getAttribute(\'data-automation-id\') || \'\', dataUi: b.getAttribute(\'data-ui\') || \'\', disabled: Boolean(b.disabled || b.getAttribute(\'aria-disabled\') === \'true\'), inPhonePicker, rect: rect(b) }; }).filter((b) => b.text.length > 0 && b.text.length < 80 && !b.inPhonePicker);',
  '  const isSubLike = (b) => b.type === \'submit\' || /submit|apply|send|continue|save/i.test(b.text) || /submit|apply/i.test(b.dataUi || \'\');',
  '  const buttons = [...rawButtons.filter(isSubLike), ...rawButtons.filter((b) => !isSubLike(b))].slice(0, 60);',
  '  const hiddenSubmit = roots.some((r) => [...r.querySelectorAll(\'button[type="submit"], input[type="submit"], button.submit\')].some((b) => /submit|apply|\\bsend\\b/i.test(norm(b.innerText || b.value || \'\'))));',
  '  const errContainers = roots.flatMap((r) => [...r.querySelectorAll(\'[role="alert"], .field-error, .error-message, .helper-text--error, .label--error, .validation-error, [class*="validationError"]\')]).filter(vis).map((e) => norm(e.innerText)).filter((t) => t.length > 1 && t.length < 300);',
  '  const errInvalid = roots.flatMap((r) => [...r.querySelectorAll(\'[aria-invalid="true"], .select__control--error\')]).filter((e) => vis(e) && !/^(INPUT|SELECT|TEXTAREA)$/i.test(e.tagName) && (e.classList?.contains(\'select__control--error\') || !e.closest?.(\'.select__control\'))).map((e) => norm(e.innerText)).filter((t) => t.length > 1 && t.length < 300 && /required|invalid|please\\s+(?:enter|select|provide|complete|fix|fill)|error|must\\s+be|exceeds|cannot|can\'t|too\\s+(?:short|long)|missing|recaptcha|captcha|not\\s+valid/i.test(t));',
  '  const errors = [...new Set([...errContainers, ...errInvalid])].slice(0, 20);',
  "  const bodyText = norm(document.body?.innerText || '').slice(0, 6000);",
  "  const shadowText = norm(roots.slice(1).map((r) => r.textContent || '').filter(Boolean).join(' ')).slice(0, 6000);",
  "  const fullText = norm(document.title + ' ' + bodyText + ' ' + shadowText);",
  "  const closedDetected = /job posting you are looking for is no longer open|sorry,?\\s*this job has expired|this job has expired|this job is no longer available|no longer accepting applications|position has been filled|form has been expired|session has expired|due to inactivity/i.test(fullText);",
  "  const iframes = [...document.querySelectorAll('iframe')].map((f) => { const r = f.getBoundingClientRect(); const cs = getComputedStyle(f); const fVis = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity || 1) > 0; return { src: f.src || '', title: f.title || '', w: r.width, h: r.height, vis: fVis }; });",
  "  const ghScriptSrc = [...document.querySelectorAll('script[src*=\"greenhouse.io\"]')].map((s) => s.src || '').find((s) => /[?&]for=/.test(s)) || '';",
  '  const captchaDetected = iframes.some((f) => { if (!f.vis) return false; const t = f.src + \' \' + f.title; if (/hcaptcha|turnstile|arkoselabs/i.test(t) && (f.w > 20 || f.h > 20)) return true; if (/recaptcha/i.test(t) && /bframe/i.test(t) && f.w > 180 && f.h > 180) return true; if (/recaptcha\\/(?:api2?|enterprise)\\/anchor/i.test(t) && !/size=invisible/i.test(t) && f.w > 180 && f.h > 50) return true; return false; }) || [...document.querySelectorAll(\'[class*="h-captcha"], [class*="cf-turnstile"], [class*="g-recaptcha"]\')].some((el) => el.getAttribute(\'data-size\') !== \'invisible\' && !/grecaptcha-badge|g-recaptcha-response/i.test(String(el.className || \'\')) && vis(el));',
  '  const securityCodePrompt = /security code|verification code|enter the code|emailed you a code/i.test(bodyText);',
  "  return { url: location.href, title: document.title, fields, buttons, hiddenSubmit, errors, iframes, ghScriptSrc, captchaDetected, securityCodePrompt, closedDetected, bodySnippet: (bodyText || shadowText).slice(0, 1200) };",
  '})()'
);
// __PART2__

export function detectVisibleCaptchaInIframes(iframes = []) {
  return iframes.some((f) => {
    if (!f || !f.vis) return false;
    const t = `${f.src || ''} ${f.title || ''}`;
    if (/hcaptcha|turnstile|arkoselabs/i.test(t) && (f.w > 20 || f.h > 20)) return true;
    if (/recaptcha/i.test(t) && /bframe/i.test(t) && f.w > 180 && f.h > 180) return true;
    if (/recaptcha\/(?:api2?|enterprise)\/anchor/i.test(t) && !/size=invisible/i.test(t) && f.w > 180 && f.h > 50) return true;
    return false;
  });
}

export function classifyPageState(snap) {
  const url = String(snap.url || '').toLowerCase();
  const btnText = (snap.buttons || []).map((b) => b.text || '').join(' ');
  const txt = String((snap.title || '') + ' ' + (snap.bodySnippet || '') + ' ' + btnText).toLowerCase();
  const isGhErrorOrBoardRoot = /greenhouse\.io/i.test(url) && (
    /[?&]error=true\b/i.test(url) ||
    (/^https?:\/\/(?:job-boards|boards)(?:\.eu)?\.greenhouse\.io\/[a-z0-9_-]+\/?(?:\?.*)?$/i.test(url) && !(snap.fields || []).some((f) => f.type === 'file' || f.type === 'email'))
  );
  if (isGhErrorOrBoardRoot) return 'CLOSED_OR_EXPIRED';
  const hasActionBtn = (snap.buttons || []).some((b) => /submit|apply|next|continue|\bsend\b|save and continue/i.test(b.text)) || Boolean(snap.hiddenSubmit);
  const hasResumeInput = (snap.fields || []).some((f) => f.type === 'file' && !/cover/i.test(`${f.name || ''} ${f.id || ''} ${f.label || ''}`));
  const hasSubmitAppBtn = (snap.buttons || []).some((b) => !b.disabled && /submit\s+application|send\s+application|apply\s+now/i.test(b.text));
  const hasForm = ((snap.fields || []).length >= 2 && hasActionBtn) || (snap.fields || []).length >= 4;
  if (/thank you for applying|application submitted|application has been (?:submitted|received)|your application was (?:submitted|received)|we(?:'ve| have) received your application|you have already applied|already applied/i.test(txt) && (!hasForm || (!hasResumeInput && !hasSubmitAppBtn))) return 'APPLIED_CONFIRMATION';
  if ((snap.closedDetected && !hasForm) || /oneclick-ui\/session\/expired/i.test(url) || (/^https?:\/\/[^/]+\.breezy\.hr\/?(?:\?.*)?$/i.test(url) && !hasForm) || (/job posting you are looking for is no longer open|sorry,?\s*this job has expired|this job is no longer available|no longer accepting applications|no longer available|position has been filled|job not found|page not found|\b404\b|form has been expired|session has expired|due to inactivity|this job has expired/i.test(txt) && !hasForm)) return 'CLOSED_OR_EXPIRED';
  const isWorkdayAuth = /myworkday(?:jobs|site)\.com/i.test(url) && /\bcreate account\b/i.test(txt) && /\bsign in\b/i.test(txt) && ((snap.fields || []).length <= 5 || /\bverify new password\b/i.test(txt));
  // Workday apply URLs that render only the careers chrome (Sign In / Search, no form fields) are sign-in-gated, not form failures.
  const isWorkdaySignInWall = /myworkday(?:jobs|site)\.com/i.test(url) && /\bsign in\b/i.test(btnText) && ((snap.fields || []).length <= 1) && !hasActionBtn;
  if (/(?:hackerrank\.com\/test|codesignal\.com|codility\.com\/test|testgorilla\.com)/i.test(url) || isWorkdayAuth || isWorkdaySignInWall || (/sign in to apply|log in to continue|create an account to apply|oneclick-ui|sign in with indeed|hackerrank test login/i.test(txt) && !hasForm)) return 'LOGIN_OR_AUTH_WALL';
  if (snap.securityCodePrompt) return 'SECURITY_CODE_GATE';
  if (snap.captchaDetected) return 'CAPTCHA_PRESENT';
  return hasForm ? 'ACTIVE_FORM' : 'UNKNOWN';
}

const ATS_EMBED_URL_RE = /(?:greenhouse\.io\/embed\/job_app|greenhouse\.io\/[^/]+\/jobs\/\d+|jobs\.lever\.co\/|jobs\.ashbyhq\.com\/|smartrecruiters\.com\/|breezy\.hr\/|teamtailor\.com\/|recruitee\.com\/)/i;

export function deriveCustomEmbedUrl(snap) {
  const iframes = Array.isArray(snap?.iframes) ? snap.iframes : [];
  const embedIframe = iframes.find((f) => ATS_EMBED_URL_RE.test(String(f?.src || '')));
  if (embedIframe?.src) return embedIframe.src;
  const rawUrl = String(snap?.url || '');
  const jidMatch = rawUrl.match(/[?&]gh_jid=(\d+)/i);
  if (jidMatch) {
    const scriptFor = String(snap?.ghScriptSrc || '').match(/[?&]for=([a-z0-9_-]+)/i);
    if (scriptFor?.[1]) {
      const isEu = /\.eu\.greenhouse\.io/i.test(String(snap?.ghScriptSrc || ''));
      return `https://job-boards${isEu ? '.eu' : ''}.greenhouse.io/embed/job_app?for=${encodeURIComponent(scriptFor[1])}&token=${encodeURIComponent(jidMatch[1])}`;
    }
  }
  return '';
}

function inferAtsFromUrl(url) {
  const u = String(url || '');
  if (/jobs\.lever\.co/i.test(u)) return 'lever';
  if (/jobs\.ashbyhq\.com/i.test(u)) return 'ashby';
  if (/breezy\.hr/i.test(u)) return 'breezy';
  if (/smartrecruiters\.com/i.test(u)) return 'smartrecruiters';
  if (/myworkdayjobs\.com|myworkdaysite\.com/i.test(u)) return 'workday';
  if (/teamtailor\.com/i.test(u)) return 'teamtailor';
  if (/recruitee\.com/i.test(u)) return 'recruitee';
  if (/workable\.com/i.test(u)) return 'workable';
  if (/icims\.com/i.test(u)) return 'icims';
  if (/greenhouse|boards\.|job-boards\./i.test(u)) return 'greenhouse';
  return 'other';
}

async function inspectOopifEmbedTarget(port, embedUrl, pageUrl) {
  const tokenMatch = String(embedUrl || pageUrl || '').match(/(?:gh_jid=|token=)(\d+)/i);
  const token = tokenMatch ? tokenMatch[1] : '';
  const matchTarget = (list) => (list || []).find((t) => {
    const u = String(t.url || '');
    if (t.type !== 'iframe') return false;
    if (embedUrl && (u === embedUrl || u.split('?')[0] === embedUrl.split('?')[0])) return !token || u.includes(token);
    if (token && u.includes(token) && ATS_EMBED_URL_RE.test(u)) return true;
    return ATS_EMBED_URL_RE.test(u);
  });

  try {
    const targets = await listTargets(port);
    const hit = matchTarget(targets);
    if (hit?.webSocketDebuggerUrl) {
      const frameCdp = await connectCdp(hit.webSocketDebuggerUrl, 6000);
      try {
        return await frameCdp.evalJs(PAGE_EXTRACT_EXPR, { timeout: 10000 });
      } finally {
        frameCdp.close();
      }
    }
  } catch {}

  try {
    const vRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (!vRes.ok) return null;
    const v = await vRes.json();
    if (!v?.webSocketDebuggerUrl) return null;
    const browserCdp = await connectCdp(v.webSocketDebuggerUrl, 5000);
    try {
      const { targetInfos } = await browserCdp.send('Target.getTargets', {}, 5000);
      const info = matchTarget(targetInfos);
      if (!info?.targetId) return null;
      const att = await browserCdp.send('Target.attachToTarget', { targetId: info.targetId, flatten: true }, 5000);
      const sessionId = att?.sessionId || '';
      if (!sessionId) return null;
      return await browserCdp.evalJs(PAGE_EXTRACT_EXPR, { timeout: 10000, sessionId });
    } finally {
      browserCdp.close();
    }
  } catch {
    return null;
  }
}

const INTERACTIVE_AX_ROLES = /^(?:textbox|combobox|listbox|option|checkbox|radio|spinbutton|switch|button)$/i;

/**
 * Extract compact interactive role+name references from CDP Accessibility.getFullAXTree nodes
 * for zero-vision targeting of custom ARIA comboboxes/listboxes (Greenhouse React-Select / Workday).
 */
export function extractCompactAxControls(axNodes, { limit = 60, includeOptions = true } = {}) {
  const out = [];
  for (const n of axNodes || []) {
    if (n?.ignored) continue;
    const role = String(n?.role?.value || '').trim();
    if (!INTERACTIVE_AX_ROLES.test(role)) continue;
    if (!includeOptions && /^option$/i.test(role)) continue;
    const name = sanitizeUntrustedWebText(n?.name?.value || '', 120);
    const val = sanitizeUntrustedWebText(n?.value?.value || '', 120);
    if (!name && !val) continue;
    const props = {};
    if (Array.isArray(n?.properties)) {
      for (const p of n.properties) {
        if (p?.name === 'expanded' || p?.name === 'checked' || p?.name === 'selected' || p?.name === 'required' || p?.name === 'disabled') {
          if (p.value?.value !== undefined) props[p.name] = p.value.value;
        }
      }
    }
    out.push({
      ref: `ax${out.length}`,
      role: role.toLowerCase(),
      name: name.slice(0, 120),
      ...(val ? { value: val.slice(0, 120) } : {}),
      ...(Object.keys(props).length ? props : {}),
      backendDOMNodeId: n.backendDOMNodeId || null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export async function inspectTab(opts = {}) {
  const port = Number(opts.port || DEFAULT_CDP_PORT);
  const targets = await listTargets(port);
  const target = pickTarget(targets, opts);
  if (!target) throw new Error('No page target found on CDP port ' + port);
  const cdp = await connectCdp(target.webSocketDebuggerUrl);
  try {
    let snap = await cdp.evalJs(PAGE_EXTRACT_EXPR, { timeout: 12000 });
    // AXTree lightweight role+name enrichment when requested, DOM finds 0 fields, or custom ARIA widgets lack labels.
    const hasUnlabeledAria = (snap.fields || []).some((f) => (f.widget === 'combobox' || f.widget === 'aria_listbox') && !f.label);
    if (opts.axTree || hasUnlabeledAria || ((snap.fields || []).length === 0 && !snap.closedDetected)) {
      try {
        const axStart = Date.now();
        const ax = await cdp.send('Accessibility.getFullAXTree', { depth: 10 }, 5000);
        const interactiveAx = extractCompactAxControls(ax?.nodes || [], { limit: 60, includeOptions: Boolean(opts.axTree) });
        if (interactiveAx.length) {
          snap.axControls = interactiveAx;
          snap.axMeta = { totalNodes: (ax?.nodes || []).length, emitted: interactiveAx.length, ms: Date.now() - axStart };
        }
      } catch {}
    }
    let embedUrl = deriveCustomEmbedUrl(snap);
    if ((snap.fields || []).length < 2 && (/[?&]gh_jid=\d+/i.test(snap.url || '') || embedUrl)) {
      if (!embedUrl) {
        await new Promise((r) => setTimeout(r, 900));
        snap = await cdp.evalJs(PAGE_EXTRACT_EXPR, { timeout: 12000 });
        embedUrl = deriveCustomEmbedUrl(snap);
      }
      const iframeSnap = await inspectOopifEmbedTarget(port, embedUrl, snap.url);
      if (iframeSnap && ((iframeSnap.fields || []).length > (snap.fields || []).length || ATS_EMBED_URL_RE.test(iframeSnap.url || ''))) {
        embedUrl = iframeSnap.url || embedUrl;
        snap = {
          ...iframeSnap,
          url: snap.url,
          title: snap.title || iframeSnap.title,
          iframes: [...(snap.iframes || []), ...(iframeSnap.iframes || [])],
        };
      }
    }
    const effectiveUrl = embedUrl || snap.url;
    const ats = inferAtsFromUrl(effectiveUrl) !== 'other' ? inferAtsFromUrl(effectiveUrl) : inferAtsFromUrl(snap.url);
    const empMatch = String(effectiveUrl).match(/greenhouse\.io\/([a-z0-9-]+)/i) || String(embedUrl).match(/[?&]for=([a-z0-9_-]+)/i);
    const employerKey = ats === 'greenhouse' ? (empMatch && empMatch[1] !== 'embed' ? empMatch[1] : (String(embedUrl).match(/[?&]for=([a-z0-9_-]+)/i)?.[1] || '')) : '';
    const hasOopifEmbed = Boolean(embedUrl || (snap.iframes || []).some((f) => /greenhouse\.io|lever\.co|ashbyhq\.com/i.test(f.src || '')));
    const pageTargets = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    const activePage = pageTargets[0] || null;
    const report = {
      ...snap,
      targetId: target.id,
      targetUrl: target.url,
      isForegroundTab: activePage ? activePage.id === target.id : true,
      foregroundTabId: activePage?.id || '',
      foregroundTabUrl: activePage?.url || '',
      ats,
      embedUrl,
      hasOopifEmbed,
      employerKey,
      pageState: classifyPageState({ ...snap, url: effectiveUrl }),
    };
    if (opts.shot) {
      try {
        await activateTab(target.id, port).catch(() => {});
        await cdp.send('Page.bringToFront', {}, 2500).catch(() => {});
        const outDir = path.join(__dirname, '..', 'out', 'manual-cu');
        fs.mkdirSync(outDir, { recursive: true });
        const png = path.join(outDir, 'inspect-' + Date.now() + '.png');
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, 15000);
        const data = shot.result?.data || shot.data || '';
        if (data) {
          fs.writeFileSync(png, Buffer.from(data, 'base64'));
          report.screenshotPath = png;
        }
      } catch (err) {
        report.screenshotError = err?.message || String(err);
      }
    }
    return report;
  } finally {
    cdp.close();
  }
}

export function formatBlindReport(report) {
  const lines = [];
  const tabTag = report.targetId ? ' | TAB: ' + report.targetId + (report.isForegroundTab === false ? ' (BACKGROUND; active=' + report.foregroundTabId + ')' : ' (ACTIVE)') : '';
  lines.push('STATE: ' + (report.pageState || 'UNKNOWN') + ' | ATS: ' + (report.ats || 'other') + tabTag + ' | TITLE: ' + (report.title || ''));
  lines.push('URL: ' + report.url);
  if (report.embedUrl && report.embedUrl !== report.url) lines.push('EMBED_URL: ' + report.embedUrl);
  if (report.captchaDetected) lines.push('WARNING: CAPTCHA iframe/widget detected');
  if (report.securityCodePrompt) lines.push('WARNING: Email/security code gate detected');
  if (report.errors?.length) lines.push('ERRORS: ' + report.errors.join(' | '));
  const fields = report.fields || [];
  const seen = new Set();
  const shown = [];
  for (const f of fields) {
    const key = String(f.index) + ':' + (f.label || f.name || '');
    if (seen.has(key)) continue;
    seen.add(key);
    const tag = '[' + f.index + '] ' + (f.widget || f.type || '') + (f.required ? '*' : '');
    if (f.empty && f.required) shown.push('  UNRES  ' + tag + ' "' + (f.label || f.name) + '"');
    else if (f.empty) shown.push('  SKIP   ' + tag + ' "' + (f.label || f.name) + '"');
    else if (f.widget === 'checkbox' || f.type === 'checkbox') shown.push('  FILLED ' + tag + ' "' + (f.label || f.name) + '" = ' + JSON.stringify(f.value));
    else shown.push('  READY  ' + tag + ' "' + (f.label || f.name) + '" => ' + JSON.stringify(f.value));
  }
  lines.push('FIELDS: total=' + fields.length + ' unresolved=' + fields.filter((f) => f.empty && f.required).length);
  lines.push(...shown.slice(0, 60));
  if ((report.buttons || []).length) lines.push('BUTTONS: ' + report.buttons.slice(0, 8).map((b) => '"' + b.text + '"@' + (b.rect ? b.rect.cx + ',' + b.rect.cy : '')).join(', '));
  if ((report.axControls || []).length) {
    lines.push('AX_REFS: ' + report.axControls.length + (report.axMeta ? ' (' + report.axMeta.ms + 'ms/' + report.axMeta.totalNodes + 'nodes)' : ''));
    for (const ax of report.axControls.slice(0, 12)) {
      lines.push('  ' + ax.ref + ' ' + ax.role + (ax.required ? '*' : '') + ' "' + ax.name + '"' + (ax.value ? ' = ' + JSON.stringify(ax.value) : ''));
    }
  }
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const args = process.argv.slice(2);
  const argVal = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
  inspectTab({ port: Number(argVal('--port') || DEFAULT_CDP_PORT), targetId: argVal('--target'), match: argVal('--match'), url: argVal('--url'), noMeta: args.includes('--no-meta'), shot: args.includes('--shot'), axTree: args.includes('--ax') })
    .then((r) => {
      if (args.includes('--json')) console.log(JSON.stringify(r, null, 2));
      else console.log(formatBlindReport(r));
      if (r.screenshotPath) console.log('SCREENSHOT: ' + r.screenshotPath);
      process.exit(0);
    })
    .catch((err) => { console.error('cu-inspect error:', err.message); process.exit(1); });
}