// Local-only Greenhouse/Ashby/Lever/SR/Workday autofill content script.
// Never sends external requests and never clicks Submit.
(function () {
  function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); }

  function labelFor(el) {
    const parts = [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.name, el.id];
    if (el.id) {
      const lb = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lb) parts.unshift(lb.innerText);
    }
    const wrap = el.closest('.field, fieldset, .application-field, [class*="field" i], [data-automation-id^="formField-"]');
    if (wrap) {
      const hd = wrap.querySelector('label, legend, .label, [class*="question" i]');
      if (hd) parts.unshift(hd.innerText);
    }
    return norm(parts.filter(Boolean).join(' '));
  }

  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function pickValue(hint, p) {
    const fullName = `${p.firstName || ''} ${p.lastName || ''}`.trim();
    if (/\b(?:prefix|salutation)\b/.test(hint)) return 'Mr.';
    if (/\bfirst[\s_-]?name\b/.test(hint)) return p.firstName;
    if (/\blast[\s_-]?name\b|\bsurname\b/.test(hint)) return p.lastName;
    if (/\b(?:full[\s_-]?name|legal[\s_-]?name|your name)\b/.test(hint) && !/company|school|father|refer/.test(hint)) return fullName;
    if (/\be-?mail\b/.test(hint)) return p.email;
    if (/\b(?:phone|mobile|telephone)\b/.test(hint) && !/country/.test(hint)) return p.phone;
    if (/\blinkedin\b/.test(hint)) return p.linkedin;
    if (/\bgithub\b/.test(hint)) return p.github;
    if (/\b(?:portfolio|website|personal site)\b/.test(hint)) return p.portfolio;
    if (/\b(?:location|city)\b/.test(hint)) return p.location;
    if (/\b(?:school|university|college)\b/.test(hint)) return p.school;
    if (/\bdegree\b/.test(hint)) return p.degree;
    if (/\bnotice\b/.test(hint)) return p.notice || 'Immediate';
    if (/\bexpected\b.*\b(?:ctc|salary|compensation)\b/.test(hint) && p.expectedCtc) return p.expectedCtc;
    if (/\bpronouns?\b/.test(hint)) return 'He/Him';
    return '';
  }

  function runFill(profile) {
    let filled = 0;
    const inputs = document.querySelectorAll('input:not([type="hidden"]):not([type="file"]):not([type="submit"]):not([type="button"]), textarea, select');
    for (const el of inputs) {
      const tag = el.tagName.toLowerCase();
      const type = (el.type || 'text').toLowerCase();
      const hint = labelFor(el);

      if (type === 'checkbox') {
        if (/\b(?:privacy|consent|acknowledge|data\s+processing)\b/.test(hint) && !/\b(?:sms|marketing|newsletter|promotional)\b/.test(hint)) {
          if (!el.checked) { el.click(); filled++; }
        }
        continue;
      }

      if (type === 'radio') continue;
      if (String(el.value || '').trim()) continue;

      const val = pickValue(hint, profile || {});
      if (!val) continue;

      if (tag === 'select') {
        const want = norm(val);
        const opt = [...el.options].find((o) => {
          const t = norm(o.text).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
          return t && !/^(select|choose|--)/.test(t) && (t === want || t.includes(want) || want.includes(t));
        });
        if (opt) { el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); filled++; }
      } else {
        setNativeValue(el, val);
        filled++;
      }
    }
    return { filled };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'GH_AUTOFILL_RUN') {
      sendResponse(runFill(msg.profile));
    }
  });
})();
