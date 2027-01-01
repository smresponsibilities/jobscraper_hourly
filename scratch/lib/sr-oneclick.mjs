// scratch/lib/sr-oneclick.mjs — SmartRecruiters OneClick shadow-DOM + multi-step wizard driver (WAVE-122 v5).
import fs from 'node:fs';
import { connectCdp } from './cdp.mjs';
import { getResumePath, loadCandidate, matchOption, resolveField } from './value-finder.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Pure helper to prefer [data-test="resume-upload"] and exclude [data-test="apply-with-resume-container"] autofill parser slots.
 */
export function filterSrResumeDropzones(items = []) {
  const arr = Array.isArray(items) ? items : [];
  const nonAvatar = arr.filter((d) => {
    const meta = [d?.dt || '', d?.id || '', d?.name || '', d?.aria || '', d?.className || ''].join(' ').toLowerCase();
    const acc = String(d?.accept || '').toLowerCase();
    if (/\b(avatar|photo|headshot|profile[-_\s]?(?:pic|picture|image))\b/i.test(meta) || d?.inAvatar) return false;
    if (acc.includes('image') && !acc.includes('pdf') && !acc.includes('.doc') && !d?.inDrop) return false;
    return true;
  });
  const explicitResume = nonAvatar.filter((d) => {
    const dt = String(d?.dt || '').toLowerCase();
    const txt = String(d?.parentText || '').toLowerCase();
    return dt.includes('resume-upload') || (!dt.includes('apply-with-resume') && !/easy apply|autofill from resume/i.test(txt));
  });
  return explicitResume.length ? explicitResume : nonAvatar;
}

const OUTCOME_OK_JS = `(() => {
  const url = location.href;
  const txt = String(document.body?.innerText || '').slice(0, 3500);
  const ok = /\\/(?:thanks|success|confirmation|submitted)/i.test(url) || /thank you for applying|application (?:has been )?(?:submitted|received)|we(?:'ve| have) received your application/i.test(txt);
  const expired = /session\\/expired/i.test(url) || /form has been expired|due to inactivity|no longer accepting|sorry,?\\s*this job has expired|this job has expired|this job is no longer available/i.test(txt);
  return { url, ok, expired };
})()`;

async function clickAt(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

/**
 * Collect unanswered custom/screening controls across light + shadow DOM.
 */
async function collectSrCustomFields(cdp) {
  const raw = await cdp.evalJs(`(() => {
    const out = [];
    const seenRadio = new Set();
    let idx = 0;
    const labelFor = (el, root) => {
      const id = el.id || '';
      if (id) {
        const l = root.querySelector('label[for="' + CSS.escape(id) + '"]');
        if (l && (l.textContent || '').trim()) return l.textContent.trim();
      }
      const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || '';
      let cur = el;
      for (let hop = 0; hop < 7 && cur; hop++) {
        const parent = cur.parentElement || cur.getRootNode?.()?.host;
        if (!parent) break;
        const lbl = parent.querySelector('label, legend, [class*="question-label"], [class*="label"], h3, h4');
        const t = lbl ? String(lbl.innerText || lbl.textContent || '').trim() : '';
        if (t && t.length >= 2 && t.length <= 240) return t;
        cur = parent;
      }
      return aria.trim();
    };
    const walk = (root) => {
      for (const el of root.querySelectorAll('input, textarea, select')) {
        if (el.type === 'hidden' || el.type === 'file' || el.disabled) continue;
        if (el.closest?.('[id*="onetrust"], [class*="cookie"]')) continue;
        const b = el.getBoundingClientRect();
        if (b.width <= 0 && b.height <= 0 && el.tagName !== 'SELECT') continue;
        const lbl = labelFor(el, root);
        if (/^(first name|last name|email|confirm your email|city|phone|linkedin)/i.test(lbl)) continue;
        const t = el.tagName === 'SELECT' ? 'select-one' : (el.type || 'text').toLowerCase();
        if (t === 'radio') {
          const rname = el.name || el.getAttribute('aria-label') || ('r_' + idx);
          if (seenRadio.has(rname)) continue;
          seenRadio.add(rname);
          const group = [...root.querySelectorAll('input[type="radio"]')].filter((r) => (r.name || '') === (el.name || ''));
          if (group.some((r) => r.checked)) continue;
          const opts = group.map((r) => ({
            text: (labelFor(r, root) || r.value || '').trim(),
            value: r.value || '',
          }));
          out.push({ tag: idx++, kind: 'radio', name: rname, label: labelFor(el.closest('fieldset') || el, root), options: opts });
          continue;
        }
        if (t === 'checkbox') {
          if (el.checked) continue;
          if (!lbl || /declare|privacy|consent|agree|acknowledge|terms/i.test(lbl)) continue;
          out.push({ tag: idx++, kind: 'checkbox', label: lbl, id: el.id || '', name: el.name || '' });
          continue;
        }
        if (t === 'select-one') {
          const opts = [...el.options].map((o) => ({ value: o.value, text: (o.textContent || '').trim() })).filter((o) => o.text && !/^select|^choose|^--/i.test(o.text));
          if (el.value && !/^$|^select/i.test(el.value)) continue;
          out.push({ tag: idx++, kind: 'select', label: lbl, id: el.id || '', name: el.name || '', options: opts });
          continue;
        }
        if (String(el.value || '').trim()) continue;
        out.push({ tag: idx++, kind: t === 'textarea' || el.tagName === 'TEXTAREA' ? 'textarea' : t, label: lbl, id: el.id || '', name: el.name || '' });
      }
      for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
    };
    walk(document);
    return JSON.stringify(out);
  })()`, { timeout: 6000 }).catch(() => '[]');
  try {
    return JSON.parse(raw || '[]');
  } catch {
    return [];
  }
}

/**
 * Fill screening questions and non-declaration checkboxes on the active SmartRecruiters wizard step.
 */
async function fillSrQuestionsStep(cdp, candidate, tabUrl = '') {
  const fields = await collectSrCustomFields(cdp);
  let applied = 0;

  for (const f of fields) {
    if (!f.label) continue;
    const res = resolveField(
      { label: f.label, type: f.kind, options: f.options || [], name: f.name, id: f.id },
      { url: tabUrl },
      candidate
    );
    if (!res || res.value === undefined || res.value === null || res.value === '') continue;

    if (f.kind === 'checkbox') {
      const wantCheck = res.value === true || /^yes|true|i agree|i confirm|acknowledge/i.test(String(res.value));
      if (!wantCheck) continue;
      const ok = await cdp.evalJs(`(() => {
        const targetLbl = ${JSON.stringify(f.label)};
        let done = false;
        const walk = (r) => {
          if (done) return;
          for (const cb of r.querySelectorAll('input[type="checkbox"]')) {
            const p = cb.closest('label') || cb.parentElement;
            const t = String(p?.innerText || cb.getAttribute('aria-label') || '').trim();
            if (t && (t === targetLbl || t.includes(targetLbl.slice(0, 40)))) {
              if (!cb.checked) cb.click();
              done = true;
              return;
            }
          }
          for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
        };
        walk(document);
        return done;
      })()`, { timeout: 4000 }).catch(() => false);
      if (ok) applied++;
      continue;
    }

    if (f.kind === 'radio' && Array.isArray(f.options) && f.options.length > 0) {
      const matched = matchOption(res.value, f.options, { label: f.label, type: 'radio', name: f.name });
      if (!matched) continue;
      const targetText = String(matched.option?.label || matched.option?.value || '').trim().toLowerCase();
      const ok = await cdp.evalJs(`(() => {
        const rname = ${JSON.stringify(f.name)};
        const wanted = ${JSON.stringify(targetText)};
        let done = false;
        const walk = (r) => {
          if (done) return;
          for (const rb of r.querySelectorAll('input[type="radio"]')) {
            if (rname && rb.name && rb.name !== rname) continue;
            const p = rb.closest('label') || rb.parentElement;
            const t = String(p?.innerText || rb.value || '').trim().toLowerCase();
            if (t === wanted || t.includes(wanted)) {
              rb.click();
              done = true;
              return;
            }
          }
          for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
        };
        walk(document);
        return done;
      })()`, { timeout: 4000 }).catch(() => false);
      if (ok) applied++;
      continue;
    }

    if (f.kind === 'select' && Array.isArray(f.options) && f.options.length > 0) {
      const matched = matchOption(res.value, f.options, { label: f.label, type: 'select', name: f.name, id: f.id });
      if (!matched) continue;
      const targetLabel = String(matched.option?.label || '').trim();
      const targetVal = String(matched.option?.value || targetLabel).trim();
      const ok = await cdp.evalJs(`(() => {
        const fid = ${JSON.stringify(f.id)};
        const fname = ${JSON.stringify(f.name)};
        const val = ${JSON.stringify(targetVal)};
        const lbl = ${JSON.stringify(targetLabel)}.toLowerCase();
        let done = false;
        const walk = (r) => {
          if (done) return;
          for (const sel of r.querySelectorAll('select')) {
            if ((fid && sel.id === fid) || (fname && sel.name === fname)) {
              const opt = [...sel.options].find((o) => o.value === val || (o.text || '').trim().toLowerCase() === lbl);
              sel.value = opt ? opt.value : val;
              sel.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              sel.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
              done = true;
              return;
            }
          }
          for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
        };
        walk(document);
        return done;
      })()`, { timeout: 4000 }).catch(() => false);
      if (ok) applied++;
      continue;
    }

    const strVal = String(res.value).trim();
    if (!strVal) continue;
    const ok = await cdp.evalJs(`(() => {
      const fid = ${JSON.stringify(f.id)};
      const fname = ${JSON.stringify(f.name)};
      const val = ${JSON.stringify(strVal)};
      let done = false;
      const walk = (r) => {
        if (done) return;
        for (const el of r.querySelectorAll('input, textarea')) {
          if (el.type === 'hidden' || el.type === 'file') continue;
          const match = (fid && el.id === fid) || (fname && el.name === fname);
          if (!match) continue;
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          el.focus();
          try { el._valueTracker && el._valueTracker.setValue('__prev__'); } catch {}
          Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true, composed: true }));
          done = true;
          return;
        }
        for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
      };
      walk(document);
      return done;
    })()`, { timeout: 4000 }).catch(() => false);
    if (ok) applied++;
  }

  // WAVE-124: oc-*/spl-* host fields (labels in attributes) on the same step
  try { applied += await fillSplHostFieldsStep(cdp, candidate, tabUrl); } catch {}

  return applied;
}

/**
 * WAVE-124: spl-* host field support. oneclick-ui renders screening controls as oc-x / spl-x
 * web components whose labels live in HOST ATTRIBUTES (label / aria-label / splarialabel)
 * and whose inner <input> lives in the host's shadowRoot — the plain <label>-path matcher
 * never sees them (labels render as "*" via textContent). Collect the unresolved ones.
 */
export async function collectSplHostFields(cdp) {
  const raw = await cdp.evalJs(`(() => {
    const out = [];
    const seen = new Set();
    const isBoilerplateOrVal = (s) => /^(?:fields marked|required|yes|no|inr|usd|eur|gbp|select\\.{0,3}|choose\\.{0,3}|please select.*|\\*+|\\d+\\s*\\/\\s*\\d+)$/i.test(String(s || '').trim());
    const normLabel = (el) => {
      for (const a of ['label', 'aria-label', 'splarialabel']) {
        const v = el.getAttribute ? el.getAttribute(a) : '';
        if (v && String(v).trim() && !isBoilerplateOrVal(v)) return String(v).trim();
      }
      // pass-760: oneclick-ui screening step-2 renders the question text inside the host's
      // shadowRoot (spl-typography-label / label), not in host attributes — attributes may
      // be empty or just '*'. Deep-search the shadowRoot, then nearby ancestors.
      const shadowLabelText = (host) => {
        if (!host || !host.shadowRoot) return '';
        const els = host.shadowRoot.querySelectorAll('label, spl-typography-label, spl-label, .label, [class*="label" i]');
        for (const e of els) {
          const t = String(e.textContent || '').replace(/[\\s*]+$/, '').trim();
          if (t && t.length >= 2 && !/^[\\s*]+$/.test(t) && !isBoilerplateOrVal(t)) return t;
        }
        return '';
      };
      let v = shadowLabelText(el);
      if (v) return v;
      let cur = el.parentElement;
      for (let hop = 0; hop < 4 && cur; hop++) {
        v = shadowLabelText(cur);
        if (v) return v;
        const q = cur.querySelector ? cur.querySelector('[class*="question" i], [class*="form-label" i], legend') : null;
        if (q) {
          const t = String(q.textContent || '').replace(/[\\s*]+$/, '').trim();
          if (t && t.length >= 2 && !isBoilerplateOrVal(t)) return t;
        }
        cur = cur.parentElement;
      }
      // pass-760: oneclick-ui screening step-2 question text renders in the light DOM next to
      // the host (e.g. "Current Company 0/200") while the shadow label is just '*'. Walk the
      // ancestors and use the nearest short innerText — capping length avoids grabbing a whole
      // multi-question form container.
      cur = el.parentElement;
      for (let hop = 0; hop < 4 && cur; hop++) {
        let t = String(cur.innerText || '').replace(/\\s+/g, ' ').trim();
        t = t.replace(/\\s*\\d+\\s*\\/\\s*\\d+\\s*$/, '').replace(/[\\s*]+$/, '').trim();
        if (t && t.length >= 2 && t.length <= 160 && !isBoilerplateOrVal(t)) return t;
        cur = cur.parentElement;
      }
      // pass-761: oneclick-ui screening step-2 renders each question label in the LIGHT DOM
      // directly ABOVE its host, but the containing ancestor holds ALL questions (innerText
      // far exceeds the 160-char cap), so the ancestor walk fails and every label reads '*'.
      // Geometric fix: find the nearest short text block sitting just above the host with
      // horizontal overlap — multi-question containers span the form (gap<0) and are excluded.
      v = (() => {
        const hb = el.getBoundingClientRect();
        const cands = [];
        const scan = (root) => {
          for (const e of root.querySelectorAll('label, span, div, p, legend, spl-typography-label')) {
            if (e.shadowRoot) continue;
            const own = [...(e.childNodes || [])].filter((n) => n.nodeType === 3).map((n) => n.textContent || '').join(' ');
            let t = String(own || e.textContent || '').replace(/\\s+/g, ' ').trim();
            t = t.replace(/\\s*\\d+\\s*[/]\\s*\\d+\\s*$/, '').replace(/[\\s*]+$/, '').trim();
            if (!t || t.length < 2 || t.length > 120 || isBoilerplateOrVal(t)) continue;
            const b = e.getBoundingClientRect();
            if (b.width <= 0 || b.height <= 0 || b.height > 60) continue;
            const overlapX = Math.min(hb.right, b.right) - Math.max(hb.left, b.left);
            if (overlapX < Math.min(b.width, hb.width) * 0.3) continue;
            const gap = hb.top - b.bottom;
            if (gap < -2 || gap > 80) continue;
            cands.push({ t, gap });
          }
          for (const e of root.querySelectorAll('*')) if (e.shadowRoot) scan(e.shadowRoot);
        };
        scan(document);
        cands.sort((a, b) => a.gap - b.gap);
        return cands.length ? cands[0].t : '';
      })();
      if (v) return v;
      return '';
    };
    const isSelectHost = (el, tag) => {
      if (tag === 'spl-select') return true;
      const has = (n) => Boolean(el.getAttribute && el.getAttribute(n));
      return has('ariahaspopup') || has('aria-haspopup') || (has('ariarole') && el.getAttribute('ariarole') === 'combobox') || el.getAttribute('role') === 'combobox';
    };
    const walk = (root, depth) => {
      if (depth > 10) return;
      for (const el of root.querySelectorAll('spl-input, spl-select, [role="combobox"]')) {
        const tag = el.tagName.toLowerCase();
        const b = el.getBoundingClientRect();
        if (b.width <= 0 && b.height <= 0) continue;
        const label = normLabel(el).replace(/[\\s*]+$/, '').trim();
        if (!label || label.length < 2) continue;
        // WAVE-124: identity labels are filled here too — the legacy <label>-path cannot see
        // spl-* hosts at all (labels live in attributes), so excluding them left PhonePe
        // wizard step-1 identity fields permanently empty (SR_WIZARD_MAX_STEPS root cause).
        // pass-760: phone number must ALSO be filled here — PhonePe's tel field is a
        // spl-input host (splarialabel="Phone number") whose label-path instance is UNRES;
        // leaving it empty blocks the wizard's Next button ("Please provide a valid phone number").
        // Country code stays skipped (aria_listbox default works).
        if (/^(country code)$/i.test(label)) continue;
        if (/this field is required/i.test(label)) continue;
        const key = tag + '|' + label + '|' + (el.id || '');
        if (seen.has(key)) continue;
        seen.add(key);
        const val = String(el.getAttribute('value') || '');
        out.push({ tag, label, id: el.id || '', kind: isSelectHost(el, tag) ? 'select' : 'text', value: val });
      }
      for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot, depth + 1);
      // pass-761: oneclick-ui wizard can render inside a same-origin iframe — the shadow-only
      // walk never descended into iframes, which is why collected=0 on PhonePe wizard steps.
      for (const fr of root.querySelectorAll('iframe')) {
        try { if (fr.contentDocument) walk(fr.contentDocument, depth + 1); } catch {}
      }
    };
    walk(document, 0);
    window.__splDbg = (() => {
      let hosts = 0, vis = 0, iframes = 0, splInputs = 0, comboboxes = 0;
      const count = (r, d) => {
        if (d > 10) return;
        for (const el of r.querySelectorAll('spl-input, spl-select')) { hosts++; splInputs++; const b = el.getBoundingClientRect(); if (b.width > 0 || b.height > 0) vis++; }
        for (const el of r.querySelectorAll('[role="combobox"]')) { hosts++; comboboxes++; const b = el.getBoundingClientRect(); if (b.width > 0 || b.height > 0) vis++; }
        iframes += r.querySelectorAll('iframe').length;
        for (const e of r.querySelectorAll('*')) if (e.shadowRoot) count(e.shadowRoot, d + 1);
      };
      count(document, 0);
      let fr = null, frSrc = '', frDoc = false;
      try {
        fr = document.querySelector('iframe');
        if (fr) { frSrc = fr.src || ''; frDoc = !!fr.contentDocument; }
      } catch {}
      return JSON.stringify({ hosts, vis, splInputs, comboboxes, iframes, frSrc, frDoc, url: location.href });
    })();
    return JSON.stringify(out);
  })()`, { timeout: 6000 }).catch((e) => { console.error('COLLECT_ERR:', e && e.message); return '[]'; });
  try { return JSON.parse(raw || '[]'); } catch { return []; }
}

/** pass-761 diagnostic: host/iframe counts from the last collectSplHostFields page pass. */
export async function splDebugCounts(cdp) {
  try {
    const d = await cdp.evalJs('window.__splDbg || "{}"', { timeout: 3000 });
    return JSON.parse(d || '{}');
  } catch { return {}; }
}

/** Fill a spl-input text host by setting its shadowRoot inner input via the native value setter. */
async function fillSplTextInput(cdp, f, val) {
  const ok = await cdp.evalJs(`(() => {
    const fid = ${JSON.stringify(f.id)};
    const label = ${JSON.stringify(f.label)};
    let done = false;
    // pass-760 root-cause fix: the inner <input> is NOT a direct child of the host's
    // shadowRoot — it sits inside nested web components (spl-internal-form-field →
    // spl-typography-label → … → input). A shallow shadowRoot.querySelector() never
    // finds it, which is why PhonePe wizard fills reported filled=0 forever.
    // Deep-search every nested shadowRoot for the first empty editable input/textarea.
    const collectInputs = (root, acc) => {
      if (!root || acc.length >= 64) return acc;
      for (const el of root.querySelectorAll('input:not([type="file"]), textarea')) acc.push(el);
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) collectInputs(el.shadowRoot, acc);
      return acc;
    };
    const walk = (r) => {
      if (done) return;
      for (const host of r.querySelectorAll('spl-input, [role="combobox"]')) {
        const l = (host.getAttribute('label') || host.getAttribute('aria-label') || host.getAttribute('splarialabel') || '').replace(/[\\s*]+$/, '').trim();
        if (!((fid && host.id === fid) || (label && l === label))) continue;
        const inputs = host.shadowRoot ? collectInputs(host.shadowRoot, []) : [];
        const inner = inputs.find((i) => !String(i.value || '').trim()) || inputs[0];
        if (!inner || String(inner.value || '').trim()) { done = true; return; }
        const proto = inner.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        inner.focus();
        try { inner._valueTracker && inner._valueTracker.setValue('__prev__'); } catch {}
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(inner, ${JSON.stringify(val)});
        inner.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        inner.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        inner.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
        done = true;
        return;
      }
      for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
      for (const fr of r.querySelectorAll('iframe')) { try { if (fr.contentDocument) walk(fr.contentDocument); } catch {} }
    };
    walk(document);
    return done;
  })()`, { timeout: 5000 }).catch(() => false);
  return ok === true;
}

/**
 * Fill a spl-select / combobox host: click to open the dropdown, enumerate rendered
 * [role="option"]-style items, click the best match (with a type-to-filter fallback).
 */
async function fillSplSelect(cdp, f, candidate, tabUrl) {
  const res = resolveField({ label: f.label, type: 'select', options: [], name: '', id: f.id }, { url: tabUrl }, candidate);
  let want = res && res.value !== undefined && res.value !== null ? String(res.value).trim() : '';
  if (!want && f.label) return false;

  const listOptionsJs = `(() => {
    const out = [];
    const seen = new Set();
    const nestedText = (el) => {
      let t = String(el.innerText || '').trim();
      if (t) return t;
      const sub = [];
      const w2 = (r2) => {
        for (const e of r2.querySelectorAll('*')) {
          const s = (e.textContent || '').trim();
          if (s && s.length < 120) sub.push(s);
          if (e.shadowRoot) w2(e.shadowRoot);
        }
      };
      if (el.shadowRoot) w2(el.shadowRoot);
      return sub.join(' | ').trim();
    };
    const walk = (r) => {
      for (const el of r.querySelectorAll('[role="option"], spl-select-option, spl-dropdown-item, li')) {
        const t = nestedText(el);
        const b = el.getBoundingClientRect();
        if (!t || t.length > 200 || b.width <= 0 || b.height <= 4) continue;
        const key = (el.getAttribute('value') || '') + '@' + t + '@' + Math.round(b.y);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ text: t, value: el.getAttribute('value') || '', x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) });
      }
      for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
    };
    walk(document);
    return JSON.stringify(out.slice(0, 80));
  })()`;
  const parseOpts = (s) => { try { return JSON.parse(s || '[]'); } catch { return []; } };

  const hostRect = await cdp.evalJs(`(() => {
    const fid = ${JSON.stringify(f.id)};
    const label = ${JSON.stringify(f.label)};
    let host = null;
    const walk = (r) => {
      if (host) return;
      for (const el of r.querySelectorAll('spl-select, spl-input, [role="combobox"]')) {
        const l = (el.getAttribute('label') || el.getAttribute('aria-label') || el.getAttribute('splarialabel') || '').replace(/[\\s*]+$/, '').trim();
        if ((fid && el.id === fid) || (label && l === label)) { host = el; return; }
      }
      for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
    };
    walk(document);
    if (!host) return null;
    host.scrollIntoView({ block: 'center' });
    // Prefer the inner combobox input inside the host's shadowRoot (Syngenta-style
    // city autocomplete: spl-input[label=City] -> shadow input[role=combobox]).
    const inner = host.shadowRoot ? host.shadowRoot.querySelector('input[role="combobox"], input, button[role="combobox"]') : null;
    const b = (inner || host).getBoundingClientRect();
    return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2), isInput: !!inner && inner.tagName === 'INPUT' };
  })()`, { timeout: 5000 }).catch(() => null);
  if (!hostRect) return false;
  await clickAt(cdp, hostRect.x, hostRect.y);
  if (hostRect.isInput) {
    // Text-entry combobox: clear existing value, then insert the wanted text via
    // CDP insertText (per-char key events never reach lit/shadow combobox inputs).
    await sleep(500);
    for (const kc of [{ key: 'a', code: 'KeyA', vk: 65, mods: 2 }, { key: 'Backspace', code: 'Backspace', vk: 8, mods: 0 }]) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: kc.key, code: kc.code, windowsVirtualKeyCode: kc.vk, modifiers: kc.mods }).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: kc.key, windowsVirtualKeyCode: kc.vk, modifiers: kc.mods }).catch(() => {});
      await sleep(60);
    }
    await cdp.send('Input.insertText', { text: want }).catch(() => {});
    await sleep(1500);
  } else {
    await sleep(800);
  }
  let opts = parseOpts(await cdp.evalJs(listOptionsJs, { timeout: 5000 }).catch(() => '[]'));

  if (!opts.length) {
    // Type-to-filter fallback for comboboxes with virtualized option lists
    for (const ch of want.slice(0, 24)) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }).catch(() => {});
      await sleep(40);
    }
    await sleep(900);
    opts = parseOpts(await cdp.evalJs(listOptionsJs, { timeout: 5000 }).catch(() => '[]'));
  }
  if (!opts.length) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' }).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape' }).catch(() => {});
    return false;
  }

  const matched = matchOption(
    want,
    opts.map((o) => ({ text: o.text, value: o.text })),
    { label: f.label, type: 'select', name: '', id: f.id }
  );
  let picked = null;
  if (matched?.option) {
    const wantTxt = String(matched.option.text || matched.option.value || '').trim().toLowerCase();
    picked = opts.find((o) => o.text.trim().toLowerCase() === wantTxt) || null;
  }
  if (!picked) {
    const wl = want.toLowerCase();
    picked = opts.find((o) => o.text.trim().toLowerCase() === wl)
      || (wl.length >= 4 ? opts.find((o) => o.text.trim().toLowerCase().includes(wl)) : null)
      // pass-762: resolved values are often long prose ("Immediate (0 days notice
      // period...)") while dropdown options are short ("Immediately") — also try
      // the reverse containment (want contains the option text).
      || opts.find((o) => { const t = o.text.trim().toLowerCase(); return t.length >= 3 && wl.includes(t); });
  }
  if (!picked) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' }).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape' }).catch(() => {});
    return false;
  }
  await clickAt(cdp, picked.x, picked.y);
  await sleep(500);
  return true;
}

/** Fill unresolved oc-x / spl-x host fields (labels in attributes) on the active wizard step. */
export async function fillSplHostFieldsStep(cdp, candidate, tabUrl = '') {
  let fields = await collectSplHostFields(cdp);
  // pass-761: wizard SPA may render fields after the first collect — retry the collect
  // a couple of times before giving up so "collected=0" isn't a timing artifact.
  for (let retry = 0; retry < 3 && fields.length === 0; retry++) {
    await sleep(1500);
    fields = await collectSplHostFields(cdp);
  }
  const dbg = await splDebugCounts(cdp);
  console.log(`[SPL-DBG] ${JSON.stringify(dbg)}`);
  console.log(`[SPL-STEP] collected=${fields.length} ` + fields.map((f) => `${f.kind}:${f.tag}:${f.label.slice(0, 60)}`).join(' | '));
  let applied = 0;
  for (const f of fields) {
    if (f.kind === 'text') {
      const res = resolveField({ label: f.label, type: 'text', name: '', id: f.id }, { url: tabUrl }, candidate);
      const val = res && res.value !== undefined && res.value !== null ? String(res.value).trim() : '';
      if (!val) { console.log(`[SPL-STEP] NOVAL ${f.label.slice(0, 60)}`); continue; }
      const ok = await fillSplTextInput(cdp, f, val);
      console.log(`[SPL-STEP] text fill=${ok ? 'OK' : 'FAIL'} ${f.label.slice(0, 60)} <= ${val.slice(0, 40)}`);
      if (ok) applied++;
    } else if (f.kind === 'select') {
      const ok = await fillSplSelect(cdp, f, candidate, tabUrl);
      console.log(`[SPL-STEP] select fill=${ok ? 'OK' : 'FAIL'} ${f.label.slice(0, 60)}`);
      if (ok) applied++;
    }
  }
  console.log(`[SPL-STEP] applied=${applied}/${fields.length}`);
  return applied;
}

async function checkDeclareBoxes(cdp) {
  for (let pass = 0; pass < 3; pass++) {
    const declareBox = await cdp.evalJs(`(() => {
      let el = null;
      const walk = (r) => {
        if (el) return;
        for (const cb of r.querySelectorAll('input[type="checkbox"]')) {
          if (cb.checked) continue;
          let cur = cb;
          for (let i = 0; i < 8 && cur; i++) {
            const host = cur.getRootNode?.()?.host || cur.parentElement;
            if (host && /declare|privacy|consent|i agree|acknowledge/i.test(host.innerText || '')) { el = cb; return; }
            cur = host;
          }
        }
        for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
      };
      walk(document);
      if (!el || el.checked) return null;
      el.scrollIntoView({ block: 'center' });
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.x + Math.min(b.width / 2, 12)), y: Math.round(b.y + b.height / 2) };
    })()`, { timeout: 4000 }).catch(() => null);
    if (!declareBox) break;
    await clickAt(cdp, declareBox.x, declareBox.y);
    await sleep(450);
  }
}

// t608: oneclick-ui step-1 required consent checkboxes render as oc-checkbox /
// spl-checkbox hosts (ng-reflect-name="noPolicy", consent-box, etc.) whose inner
// input is inside the shadow root — checkDeclareBoxes' text matching misses them,
// so the form stays .ng-invalid and the footer Next/Submit button is never
// rendered (SR_WIZARD_MAX_STEPS root cause found live on Lendingkart D639938B).
// Click every unchecked consent host in-page, mirroring scratch/sr-nopolicy.mjs.
async function clickConsentCheckboxes(cdp) {
  return await cdp.evalJs(`(() => {
    const out = [];
    const walk = (r) => {
      for (const el of r.querySelectorAll('oc-checkbox, spl-checkbox, input[type="checkbox"]')) {
        const name = el.getAttribute('ng-reflect-name') || el.name || el.id || el.getAttribute('data-test') || el.tagName;
        const checked = el.hasAttribute('checked') || el.checked || /checked/i.test(el.className || '') ||
          (el.shadowRoot && /checked/.test(el.shadowRoot.firstElementChild?.className || ''));
        if (!checked) {
          const inner = el.shadowRoot ? el.shadowRoot.querySelector('input, button, [role="checkbox"], .checkbox') : null;
          try { (inner || el).click(); out.push('clicked:' + name); } catch (e) { out.push('err:' + name); }
        } else out.push('already:' + name);
      }
      for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
    };
    walk(document);
    return out.join(' | ');
  })()`, { timeout: 4000 }).catch(() => '');
}

async function findStepActionButton(cdp, regexSrc) {
  return await cdp.evalJs(`(() => {
    const re = new RegExp(${JSON.stringify(regexSrc)}, 'i');
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const closestShadow = (el, sel) => {
      let cur = el;
      while (cur) {
        const hit = cur.closest?.(sel);
        if (hit) return hit;
        cur = cur.getRootNode?.()?.host || null;
      }
      return null;
    };
    const isDisabledEl = (el) => Boolean(el.disabled || el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true');
    const getButtonText = (el) => {
      const slotText = el.querySelectorAll ? [...el.querySelectorAll('slot')].flatMap((s) => s.assignedNodes?.() || []).map((n) => n.textContent || '').join(' ') : '';
      const raw = norm(el.innerText || el.value || el.getAttribute?.('aria-label') || el.textContent || slotText);
      if (raw) return raw;
      if (el.shadowRoot) {
        const inner = norm(el.shadowRoot.textContent || '');
        if (inner) return inner;
      }
      return '';
    };
    const unwrapClickBox = (el) => {
      if (!el) return null;
      const inner = el.shadowRoot?.querySelector('button') || el.querySelector?.('spl-button')?.shadowRoot?.querySelector('button');
      return inner || el;
    };
    let target = null;
    const cand = [];
    const consider = (el, clickEl) => cand.push({ el, clickEl: clickEl || el });
    const walk = (r) => {
      if (target) return;
      for (const dt of ['footer-submit', 'footer-next', 'submit-application']) {
        const dtHost = r.querySelector('[data-test="' + dt + '"]');
        if (dtHost && !isDisabledEl(dtHost)) {
          const dtClickEl = unwrapClickBox(dtHost);
          if (dtClickEl && !isDisabledEl(dtClickEl)) {
            const dtLbl = getButtonText(dtHost) || getButtonText(dtClickEl);
            const db = dtClickEl.getBoundingClientRect();
            const hb = dtHost.getBoundingClientRect();
            if (re.test(dtLbl) && Math.max(db.height, hb.height) >= 8 && Math.max(db.width, hb.width) >= 20) {
              target = db.height >= 18 ? dtClickEl : dtHost;
              return;
            }
          }
        }
      }
      for (const el of r.querySelectorAll('spl-button, oc-button, [data-test*="submit" i], [data-test*="next" i], button, input[type="submit"], [role="button"]')) {
        if (isDisabledEl(el)) continue;
        if (closestShadow(el, 'spl-phone-field, [class*="phone"], [class*="iti"]')) continue;
        const clickEl = unwrapClickBox(el);
        if (!clickEl || isDisabledEl(clickEl)) continue;
        const b = clickEl.getBoundingClientRect();
        const hb = el.getBoundingClientRect();
        const label = getButtonText(el) || getButtonText(clickEl);
        if (re.test(label) && Math.max(b.height, hb.height) >= 18 && Math.max(b.width, hb.width) >= 25) {
          // t607 fix: oneclick-ui renders stacked duplicate buttons; pick the first whose
          // center is actually hittable (elementFromPoint), else the click is swallowed.
          const cx = Math.round(Math.max(b.x, hb.x) + Math.min(b.width, hb.width) / 2);
          const cy = Math.round(Math.max(b.y, hb.y) + Math.min(b.height, hb.height) / 2);
          const hitEl = document.elementFromPoint(cx, cy);
          const inside = (n) => n && (n === el || n === clickEl || el.contains(n) || clickEl.contains?.(n) || (n.shadowRoot && n.shadowRoot.contains && [...n.shadowRoot.querySelectorAll('*')].includes(hitEl)));
          if (!hitEl || inside(hitEl)) { target = b.height >= 18 ? clickEl : el; return; }
          cand.push({ el, clickEl });
        }
      }
      for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
    };
    walk(document);
    if (!target) {
      for (const c of cand) { target = c.clickEl.getBoundingClientRect().height >= 18 ? c.clickEl : c.el; break; }
    }
    if (!target) return null;
    // t607 fix: smooth-scroll animations make the rect read below land mid-animation,
    // so the dispatched click misses the button (SR wizard never advanced past step 1).
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    const b = target.getBoundingClientRect();
    return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2), label: getButtonText(target) };
  })()`, { timeout: 5000 }).catch(() => null);
}

// t607: coordinate clicks on the oneclick-ui footer wizard buttons do not register
// (host rect != inner button rect; synthetic mouse events get swallowed), while an
// in-page JS click on the host element advances the wizard (verified live on the
// Eurofins oneclick-ui: coord click stayed on step 1, el.click() navigated to /screening).
// jsClickStepActionButton re-runs the finder and clicks the matched element in-page.
async function jsClickStepActionButton(cdp, regexSrc) {
  return await cdp.evalJs(`(() => {
    const re = new RegExp(${JSON.stringify(regexSrc)}, 'i');
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const closestShadow = (el, sel) => {
      let cur = el;
      while (cur) {
        const hit = cur.closest?.(sel);
        if (hit) return hit;
        cur = cur.getRootNode?.()?.host || null;
      }
      return null;
    };
    const isDisabledEl = (el) => Boolean(el.disabled || el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true');
    const getButtonText = (el) => {
      const slotText = el.querySelectorAll ? [...el.querySelectorAll('slot')].flatMap((s) => s.assignedNodes?.() || []).map((n) => n.textContent || '').join(' ') : '';
      const raw = norm(el.innerText || el.value || el.getAttribute?.('aria-label') || el.textContent || slotText);
      if (raw) return raw;
      if (el.shadowRoot) {
        const inner = norm(el.shadowRoot.textContent || '');
        if (inner) return inner;
      }
      return '';
    };
    const unwrapClickBox = (el) => {
      if (!el) return null;
      const inner = el.shadowRoot?.querySelector('button') || el.querySelector?.('spl-button')?.shadowRoot?.querySelector('button');
      return inner || el;
    };
    let target = null;
    const cand = [];
    const walk = (r) => {
      if (target) return;
      for (const dt of ['footer-submit', 'footer-next', 'submit-application']) {
        const dtHost = r.querySelector('[data-test="' + dt + '"]');
        if (dtHost && !isDisabledEl(dtHost)) {
          const dtClickEl = unwrapClickBox(dtHost);
          if (dtClickEl && !isDisabledEl(dtClickEl)) {
            const dtLbl = getButtonText(dtHost) || getButtonText(dtClickEl);
            if (re.test(dtLbl)) { target = dtClickEl; return; }
          }
        }
      }
      for (const el of r.querySelectorAll('spl-button, oc-button, [data-test*="submit" i], [data-test*="next" i], button, input[type="submit"], [role="button"]')) {
        if (isDisabledEl(el)) continue;
        if (closestShadow(el, 'spl-phone-field, [class*="phone"], [class*="iti"]')) continue;
        const clickEl = unwrapClickBox(el);
        if (!clickEl || isDisabledEl(clickEl)) continue;
        const label = getButtonText(el) || getButtonText(clickEl);
        if (re.test(label)) { target = clickEl; return; }
      }
      for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
    };
    walk(document);
    if (!target && cand.length) target = cand[0].clickEl;
    if (!target) return 'none';
    try { target.click(); } catch (e) { return 'click-err'; }
    return 'clicked:' + norm(getButtonText(target)).slice(0, 30);
  })()`, { timeout: 5000 }).catch(() => 'eval-err');
}

/**
 * WAVE-124: attach the resume to the SR dropzone (in-page DataTransfer first, CDP
 * DOM.setFileInputFiles fallback). Safe to call repeatedly — retried inside the wizard
 * loop because oneclick-ui step-2 dropzones render late (SR_COMBOX_RESUME_BLOCKED fix).
 */
async function attachSrResume(cdp, { b64resume, resumePath } = {}) {
  if (!b64resume || !resumePath || !fs.existsSync(resumePath)) return false;
  const resumeFileName = String(resumePath || 'Shivam_Mahajan_Resume.pdf').split(/[\\/]/).pop() || 'Shivam_Mahajan_Resume.pdf';
  const attachedCount = await cdp.evalJs(`(() => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(b64resume)}), (ch) => ch.charCodeAt(0));
    const pdfFile = new File([bytes], ${JSON.stringify(resumeFileName)}, { type: 'application/pdf' });
    const rawCands = [];
    const closestShadow = (el, sel) => {
      let cur = el;
      while (cur) {
        const hit = cur.closest?.(sel);
        if (hit) return hit;
        cur = cur.getRootNode?.()?.host || null;
      }
      return null;
    };
    const walk = (r) => {
      for (const el of r.querySelectorAll('input[type="file"]')) {
        if (el.files && el.files.length > 0) { rawCands.push({ el, dt: 'already-attached' }); return; }
        const accept = String(el.accept || '').toLowerCase();
        const meta = [el.id, el.name, el.getAttribute('aria-label') || '', el.className || ''].join(' ').toLowerCase();
        const dtHost = closestShadow(el, '[data-test="resume-upload"], [data-test="apply-with-resume-container"]');
        const dt = dtHost?.getAttribute?.('data-test') || '';
        const inDrop = Boolean(closestShadow(el, 'spl-dropzone, [data-test*="resume" i], [class*="resume" i]') || el.getRootNode()?.host?.tagName === 'SPL-DROPZONE');
        const inAvatar = Boolean(closestShadow(el, '[class*="avatar" i], [data-test*="avatar" i], [class*="photo" i], [class*="headshot" i]'));
        if ((/\\b(avatar|photo|headshot|profile[-_\\s]?(?:pic|picture|image))\\b/i.test(meta) || inAvatar) && !inDrop) continue;
        if (accept.includes('image') && !accept.includes('pdf') && !accept.includes('.doc') && !inDrop) continue;
        rawCands.push({ el, dt });
      }
      for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
    };
    walk(document);
    if (rawCands.some((c) => c.dt === 'already-attached')) return 1;
    const explicitResume = rawCands.filter((c) => c.dt === 'resume-upload' || c.dt !== 'apply-with-resume-container');
    const targets = (explicitResume.length ? explicitResume : rawCands).map((c) => c.el);
    let attached = 0;
    for (const dz of targets) {
      try {
        const dt = new DataTransfer();
        dt.items.add(pdfFile);
        dz.files = dt.files;
        dz.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        dz.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        const dropBox = dz.closest('[class*="drop"]') || dz.parentElement;
        if (dropBox) {
          const dte = new DataTransfer();
          dte.items.add(pdfFile);
          dropBox.dispatchEvent(new DragEvent('drop', { bubbles: true, composed: true, dataTransfer: dte }));
        }
        if (dz.files && dz.files.length > 0) attached++;
      } catch {}
    }
    return attached;
  })()`, { timeout: 15000 }).catch(() => 0);
  if (attachedCount) return true;
  try {
    await cdp.send('DOM.enable', {}, 4000);
    await cdp.send('DOM.getDocument', { depth: -1, pierce: true }, 6000);
    const srFileObj = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const closestShadow = (el, sel) => { let cur = el; while (cur) { const hit = cur.closest?.(sel); if (hit) return hit; cur = cur.getRootNode?.()?.host || null; } return null; };
        let firstNonAvatar = null;
        let explicitResume = null;
        const walk = (r) => {
          if (explicitResume) return;
          for (const el of r.querySelectorAll('input[type="file"]')) {
            if (el.files && el.files.length > 0) { explicitResume = el; return; }
            const accept = String(el.accept || '').toLowerCase();
            const meta = [el.id, el.name, el.getAttribute('aria-label') || '', el.className || ''].join(' ').toLowerCase();
            const dtHost = closestShadow(el, '[data-test="resume-upload"], [data-test="apply-with-resume-container"]');
            const dt = dtHost?.getAttribute?.('data-test') || '';
            const inDrop = Boolean(closestShadow(el, 'spl-dropzone, [data-test*="resume" i], [class*="resume" i]') || el.getRootNode()?.host?.tagName === 'SPL-DROPZONE');
            const inAvatar = Boolean(closestShadow(el, '[class*="avatar" i], [data-test*="avatar" i], [class*="photo" i], [class*="headshot" i]'));
            if ((/\\b(avatar|photo|headshot)\\b/i.test(meta) || inAvatar || (accept.includes('image') && !accept.includes('pdf'))) && !inDrop) continue;
            if (!firstNonAvatar) firstNonAvatar = el;
            if (dt === 'resume-upload' || dt !== 'apply-with-resume-container') { explicitResume = el; return; }
          }
          for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
        };
        walk(document);
        return explicitResume || firstNonAvatar;
      })()`,
      returnByValue: false,
      userGesture: true,
    }, 5000);
    if (srFileObj?.result?.objectId) {
      await cdp.send('DOM.setFileInputFiles', { files: [resumePath], objectId: srFileObj.result.objectId }, 6000);
      return true;
    }
  } catch {}
  return false;
}

/**
 * Execute the SmartRecruiters OneClick + multi-step wizard flow on an open posting tab.
 */
export async function runSmartRecruitersOneClick({ tab, submit = true } = {}) {
  const cdp = await connectCdp(tab.webSocketDebuggerUrl, 12000);
  const candidate = loadCandidate();
  const p = candidate.personal || {};
  const resumePath = getResumePath(candidate, { url: tab.url || '', title: tab.title || '' });
  const b64resume = resumePath && fs.existsSync(resumePath) ? fs.readFileSync(resumePath).toString('base64') : '';

  try {
    // 1. Cookie banner & "I'm interested" CTA
    await cdp.evalJs(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => /confirm my choices|accept all/i.test(x.innerText || ''));
      if (b) b.click();
    })()`, { timeout: 4000 }).catch(() => {});
    await sleep(700);

    const clickedInterested = await cdp.evalJs(`(() => {
      const b = [...document.querySelectorAll('a, button')].find((x) => /i['’]?m interested|interested|apply now/i.test(x.innerText || ''));
      if (!b) return false;
      b.scrollIntoView({ block: 'center' });
      b.click();
      return true;
    })()`, { timeout: 5000 }).catch(() => false);
    if (clickedInterested) {
      // WAVE-123: oneclick-ui wizard loads via SPA navigation — poll for it instead of a fixed sleep,
      // which was too short and left the driver filling the old posting page (NO_SUBMIT_BUTTON_FOUND, filled=0).
      for (let w = 0; w < 14; w++) {
        await sleep(750);
        const chk = await cdp.evalJs('location.href', { timeout: 3000 }).catch(() => '');
        if (/oneclick-ui/i.test(chk)) {
          // give the wizard's shadow-DOM fields a beat to render
          await sleep(1200);
          break;
        }
      }
    }

    const stateCheck = await cdp.evalJs(`(() => {
      const txt = String(document.body?.innerText || '').slice(0, 3000);
      const hasDropzone = (() => {
        let found = false;
        const walk = (r) => {
          if (found) return;
          if (r.querySelector('input[type="file"], spl-dropzone')) { found = true; return; }
          for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
        };
        walk(document);
        return found;
      })();
      return { url: location.href, hasDropzone, txt: txt.slice(0, 1200) };
    })()`, { timeout: 5000 }).catch(() => ({ url: tab.url || '', hasDropzone: false, txt: '' }));

    if (/session\/expired/i.test(stateCheck.url) || /form has been expired|due to inactivity|no longer accepting/i.test(stateCheck.txt)) {
      return { ok: false, reason: 'CLOSED_OR_EXPIRED', pageState: 'CLOSED_OR_EXPIRED' };
    }
    if (/hackerrank\.com\/test/i.test(stateCheck.url)) {
      return { ok: false, reason: 'LOGIN_OR_AUTH_WALL', pageState: 'LOGIN_OR_AUTH_WALL' };
    }

    // 2. Shadow-DOM identity fields
    const phoneDigits = String(p.phone || '').replace(/^\+?91[\s-]?/, '').replace(/\D/g, '').slice(-10);
    const pairs = [
      ['^first name', p.firstName || 'Shivam'],
      ['^last name', p.lastName || 'Mahajan'],
      ['^email\\*?$', p.email || ''],
      ['^confirm your email', p.email || ''],
      ['^linkedin', p.linkedinUrl || ''],
    ].filter(([, v]) => Boolean(v));

    const fillShadowFields = `(() => {
      const pairs = ${JSON.stringify(pairs)};
      const roots = [];
      const collect = (r) => { roots.push(r); for (const el of r.querySelectorAll('*')) if (el.shadowRoot) collect(el.shadowRoot); };
      collect(document);
      let count = 0;
      for (const root of roots) {
        const labels = [...root.querySelectorAll('label')];
        for (const [src, val] of pairs) {
          const lbl = labels.find((l) => new RegExp(src, 'i').test((l.textContent || '').trim()));
          if (!lbl) continue;
          let el = lbl.htmlFor ? (root.getElementById ? root.getElementById(lbl.htmlFor) : root.querySelector('#' + CSS.escape(lbl.htmlFor))) : null;
          if (!el && lbl.nextElementSibling && /INPUT|TEXTAREA/.test(lbl.nextElementSibling.tagName)) el = lbl.nextElementSibling;
          if (!el || !/^(INPUT|TEXTAREA)$/.test(el.tagName)) continue;
          if (el.value === val) { count++; continue; }
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          el.focus();
          try { el._valueTracker && el._valueTracker.setValue('__prev__'); } catch {}
          Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          el.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
          if (el.value === val) count++;
        }
      }
      return count;
    })()`;

    await cdp.evalJs(fillShadowFields, { timeout: 6000 }).catch(() => 0);
    // Select India (+91) in spl-phone-field country dropdown if present before entering 10-digit tel
    await cdp.evalJs(`(() => {
      const pf = document.querySelector('spl-phone-field');
      if (!pf) return false;
      const roots = [pf, pf.shadowRoot].filter(Boolean);
      for (const r of roots) {
        const opt = [...r.querySelectorAll('spl-select-option, spl-dropdown-item, [role="option"]')].find((o) => /\\+91\\b|\\bindia\\b/i.test(o.textContent || o.getAttribute('label') || '') && !/british/i.test(o.textContent || ''));
        if (opt) { opt.click(); return true; }
      }
      return false;
    })()`, { timeout: 3000 }).catch(() => false);
    await sleep(250);
    await cdp.evalJs(`(() => {
      const walk = (r) => {
        for (const el of r.querySelectorAll('input[type="tel"]')) {
          el.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, ${JSON.stringify(phoneDigits)});
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          el.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
        }
        for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
      };
      walk(document);
    })()`, { timeout: 5000 }).catch(() => {});

    // 3. Resume drop (extracted helper so the wizard loop can retry it on later steps — WAVE-124)
    await attachSrResume(cdp, { b64resume, resumePath });
    await sleep(1600);

    await cdp.evalJs(fillShadowFields, { timeout: 6000 }).catch(() => 0);

    // 4. City autocomplete (if present and empty)
    const cityRect = await cdp.evalJs(`(() => {
      let el = null;
      const walk = (r) => {
        if (el) return;
        for (const lbl of r.querySelectorAll('label')) {
          if (/^city/i.test((lbl.textContent || '').trim()) && lbl.htmlFor) {
            el = (r.getElementById ? r.getElementById(lbl.htmlFor) : r.querySelector('#' + CSS.escape(lbl.htmlFor)));
            if (el) return;
          }
        }
        for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
      };
      walk(document);
      if (!el || el.value) return null;
      el.scrollIntoView({ block: 'center' });
      const rect = el.getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })()`, { timeout: 5000 }).catch(() => null);
    if (cityRect) {
      await clickAt(cdp, cityRect.x, cityRect.y);
      await sleep(300);
      for (const ch of (p.city || 'Bengaluru')) {
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
        await sleep(55);
      }
      await sleep(1800);
      const cityOpt = await cdp.evalJs(`(() => {
        let best = null;
        const walk = (r) => {
          if (best) return;
          for (const el of r.querySelectorAll('spl-dropdown-item, spl-select-option, div, li, span')) {
            const tagL = el.tagName.toLowerCase();
            const cls = String(el.className || '').toLowerCase();
            const t = (el.innerText || el.textContent || '').trim();
            const b = el.getBoundingClientRect();
            if ((tagL.startsWith('spl-') || cls.includes('option') || cls.includes('autocomplete') || el.getAttribute('role') === 'option') && /bengaluru|bangalore/i.test(t) && b.height > 8 && b.height < 180) {
              best = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
              return;
            }
          }
          for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
        };
        walk(document);
        return best;
      })()`, { timeout: 4000 }).catch(() => null);
      if (cityOpt) {
        await clickAt(cdp, cityOpt.x, cityOpt.y);
        await sleep(800);
        await cdp.evalJs(fillShadowFields, { timeout: 5000 }).catch(() => 0);
      }
    }

    // 5. Wizard loop (fills screening questions -> Next steps -> declare checkboxes -> Submit -> /thanks verification)
    let prevStepSig = '';
    let stalledStepCount = 0;
    for (let step = 0; step < 10; step++) {
      await cdp.evalJs(fillShadowFields, { timeout: 5000 }).catch(() => 0);
      const stepFilled = await fillSrQuestionsStep(cdp, candidate, tab.url);

      for (let i = 0; i < 6; i++) {
        await cdp.evalJs('window.scrollBy(0, 900); true', { timeout: 3000 }).catch(() => {});
        await sleep(250);
      }
      await checkDeclareBoxes(cdp);
      await clickConsentCheckboxes(cdp);

      // WAVE-124: retry resume attach each step (step-2 dropzones render late)
      try { await attachSrResume(cdp, { b64resume, resumePath }); } catch {}

      const curStepSig = await cdp.evalJs(`(() => location.pathname + '|' + String(document.body?.innerText || '').slice(0, 260).replace(/\\s+/g, ' '))()`, { timeout: 2500 }).catch(() => '');
      const subPt = await findStepActionButton(cdp, '^submit');
      const nextPt = await findStepActionButton(cdp, '^(?:next|continue)$');

      if (nextPt && !subPt) {
        console.log(`[SR-NAV] step=${step} next@${nextPt.x},${nextPt.y} label="${nextPt.label}" sig=${(curStepSig || '').slice(0, 80)}`);
        if (curStepSig && curStepSig === prevStepSig && stepFilled === 0) {
          stalledStepCount++;
          if (stalledStepCount >= 2) {
            return { ok: false, confirmed: false, reason: 'SR_STEP_STALLED', pageState: 'ACTIVE_FORM', url: await cdp.evalJs('location.href', { timeout: 2000 }).catch(() => tab.url) };
          }
        } else {
          stalledStepCount = 0;
        }
        prevStepSig = curStepSig;
        // t607: JS click (coordinate clicks are swallowed by the oneclick-ui footer buttons)
        const jsRes = await jsClickStepActionButton(cdp, '^(?:next|continue)$');
        if (!/^clicked/.test(String(jsRes))) await clickAt(cdp, nextPt.x, nextPt.y);
        await sleep(2200);
        const mid = await cdp.evalJs(OUTCOME_OK_JS, { timeout: 4000 }).catch(() => ({ url: '', ok: false, expired: false }));
        if (mid.expired) return { ok: false, reason: 'CLOSED_OR_EXPIRED', pageState: 'CLOSED_OR_EXPIRED', url: mid.url };
        if (mid.ok) return { ok: true, confirmed: true, pageState: 'APPLIED_CONFIRMATION', url: mid.url };
        continue;
      }

      if (!subPt) {
        const invalidDiag = await cdp.evalJs(`(() => {
          const invalids = [...document.querySelectorAll('.ng-invalid[data-test], oc-input.ng-invalid, spl-phone-field.ng-invalid, spl-dropzone.ng-invalid')]
            .map((e) => e.getAttribute('data-test') || e.getAttribute('label') || e.tagName.toLowerCase())
            .filter(Boolean);
          const sum = [...document.querySelectorAll('oc-validation-summary, [role="alert"]')].map((e) => (e.innerText || '').trim()).filter(Boolean).join(' | ');
          return { invalids: [...new Set(invalids)].slice(0, 8), sum: sum.slice(0, 160) };
        })()`, { timeout: 3000 }).catch(() => ({ invalids: [], sum: '' }));
        const suffix = invalidDiag.invalids?.length ? `:${invalidDiag.invalids.join(',')}` : (invalidDiag.sum ? `:${invalidDiag.sum.slice(0, 50)}` : '');
      // t608: employer-side outage — "temporarily unavailable ... reiterate your
      // request" banner removes the footer submit button entirely; no driver fix
      // applies. Return a distinct reason so batch filtering can skip these rows
      // instead of looping the wizard 10 steps.
      const bodyText = await cdp.evalJs('String(document.body?.innerText || "")', { timeout: 2500 }).catch(() => '');
      if (/temporarily unavailable|reiterate your request/i.test(bodyText)) {
        return { ok: false, confirmed: false, reason: 'SR_FORM_UNAVAILABLE', pageState: 'ACTIVE_FORM' };
      }
        return { ok: false, confirmed: false, reason: (stateCheck.hasDropzone ? 'SR_INTAKE_BLOCKED' : 'NO_SUBMIT_BUTTON_FOUND') + suffix, pageState: 'ACTIVE_FORM' };
      }
      if (!submit) {
        return { ok: true, confirmed: false, reason: 'FILLED_READY_FOR_SUBMIT', pageState: 'ACTIVE_FORM' };
      }

      // t607: JS click first for the submit button too (same swallowed-coordinate issue)
      const jsSub = await jsClickStepActionButton(cdp, '^submit$');
      if (!/^clicked/.test(String(jsSub))) await clickAt(cdp, subPt.x, subPt.y);
      let outcome = { url: '', ok: false, expired: false };
      for (let w = 0; w < 9; w++) {
        await sleep(750);
        outcome = await cdp.evalJs(OUTCOME_OK_JS, { timeout: 4000 }).catch(() => ({ url: '', ok: false, expired: false }));
        if (outcome.ok || outcome.expired) break;
      }
      if (outcome.ok) {
        return { ok: true, confirmed: true, pageState: 'APPLIED_CONFIRMATION', url: outcome.url };
      }
      if (outcome.expired) {
        return { ok: false, confirmed: false, reason: 'CLOSED_OR_EXPIRED', pageState: 'CLOSED_OR_EXPIRED', url: outcome.url };
      }

      // One validation recovery pass if a late screening field or declare box was revealed on submit
      const extraFilled = await fillSrQuestionsStep(cdp, candidate, tab.url);
      await checkDeclareBoxes(cdp);
      if (extraFilled > 0) continue;

      return { ok: false, confirmed: false, reason: 'SR_NEEDS_INSPECT', pageState: 'ACTIVE_FORM', url: outcome.url };
    }

    return { ok: false, confirmed: false, reason: 'SR_WIZARD_MAX_STEPS', pageState: 'ACTIVE_FORM' };
  } finally {
    try { cdp.close(); } catch {}
  }
}
