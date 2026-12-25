// scratch/cu.mjs â€” multi-command CDP driver for 9333. Usage:
//   node scratch/cu.mjs tabs
//   node scratch/cu.mjs close <match>
//   node scratch/cu.mjs shot <match> <out.png>
//   node scratch/cu.mjs enum <match>
//   node scratch/cu.mjs fill <match> <idx> <text>
//   node scratch/cu.mjs sel  <match> <idx> <substr>
//   node scratch/cu.mjs click <match> <idx>
//   node scratch/cu.mjs checkid <match> <id> [true|false]
//   node scratch/cu.mjs upload <match> <filePath> [inputId]
//   node scratch/cu.mjs submit <match> [buttonRegex]
//   node scratch/cu.mjs js <match> <expr>
//   node scratch/cu.mjs url <match>
//   node scratch/cu.mjs nav <match> <url>
import fs from 'node:fs';
import path from 'node:path';
import { closeTab, connectCdp, listTargets, pickTarget, captureTabScreenshot } from './lib/cdp.mjs';

const PORT = 9333;
const [cmd, match, a3, a4] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENUM = `(() => {
  const vis = (e) => e.offsetParent !== null || e.getClientRects().length > 0;
  const lab = (e) => {
    let t = '';
    const id = e.id;
    if (id) { const l = document.querySelector('label[for="' + CSS.escape(id) + '"]'); if (l) t = l.innerText; }
    if (!t) { const p = e.closest('label'); if (p) t = p.innerText; }
    if (!t) { const w = e.closest('.field, .question, li, .form-field, div'); if (w) { const h = w.querySelector('label, .label, h3, .question'); t = h ? h.innerText : w.innerText.slice(0, 120); } }
    return (t || '').replace(/\\s+/g, ' ').trim().slice(0, 110);
  };
  const out = [];
  [...document.querySelectorAll('input,textarea,select,button,[role=combobox],[role=listbox]')].forEach((e, i) => {
    if (!vis(e)) return;
    const r = e.getBoundingClientRect();
    const o = { i, tag: e.tagName.toLowerCase(), x: Math.round(r.x + Math.min(140, r.width / 2)), y: Math.round(r.y + Math.max(10, r.height / 2)), w: Math.round(r.width), label: lab(e) };
    if (e.tagName === 'INPUT') { o.type = e.type; o.name = e.name || ''; o.ph = (e.placeholder || '').slice(0, 40); o.val = (e.value || '').slice(0, 30); o.req = e.required || e.getAttribute('aria-invalid') === 'true'; }
    if (e.tagName === 'TEXTAREA') { o.val = (e.value || '').slice(0, 30); o.req = e.required; }
    if (e.tagName === 'SELECT') { o.opts = [...e.options].slice(0, 30).map((op) => op.text.trim()); o.sel = e.selectedIndex; o.val = e.value; }
    if (e.tagName === 'BUTTON') o.txt = (e.innerText || '').replace(/\\s+/g, ' ').slice(0, 40);
    out.push(o);
  });
  return JSON.stringify({ url: location.href, title: document.title.slice(0, 90), n: out.length, controls: out, errors: [...document.querySelectorAll('[class*=error], [aria-invalid=true]')].map((e) => (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60)).filter(Boolean).slice(0, 8) });
})()`;

const RECT = (idx) => `(() => {
  const vis = (e) => e.offsetParent !== null || e.getClientRects().length > 0;
  const els = [...document.querySelectorAll('input,textarea,select,button,[role=combobox],[role=listbox]')].filter(vis);
  const f = els[${idx}];
  if (!f) return JSON.stringify({ found: false });
  f.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = f.getBoundingClientRect();
  return JSON.stringify({ found: true, x: Math.round(r.x + Math.min(140, r.width / 2)), y: Math.round(r.y + Math.max(10, r.height / 2)), tag: f.tagName.toLowerCase(), type: f.type || '' });
})()`;

const tabs = await listTargets(PORT);
if (cmd === 'tabs') {
  console.log(JSON.stringify(tabs.filter((t) => t.type === 'page').map((t) => ({ id: t.id, title: (t.title || '').slice(0, 60), url: t.url })), null, 2));
  process.exit(0);
}
let tab = pickTarget(tabs, { targetId: match, match });
if (!tab) {
  const needle = String(match || '').toLowerCase();
  tab = tabs.find((t) => t.type === 'iframe' && (t.id === match || String(t.url || '').toLowerCase().includes(needle))) || null;
}
if (!tab) { console.log('TAB_NOT_FOUND'); process.exit(1); }
if (cmd === 'close') {
  await closeTab(tab.id, PORT);
  console.log('CLOSED ' + tab.id);
  process.exit(0);
}
const cdp = await connectCdp(tab.webSocketDebuggerUrl, 20000);

if (cmd === 'shot') {
  const ok = await captureTabScreenshot(a3, { port: PORT, targetId: tab.id });
  console.log(ok ? 'SHOT_OK ' + a3 : 'SHOT_FAIL');
} else if (cmd === 'enum') {
  console.log(await cdp.evalJs(ENUM, { timeout: 15000 }));
} else if (cmd === 'url') {
  console.log(await cdp.evalJs('location.href', { timeout: 8000 }));
} else if (cmd === 'nav') {
  await cdp.send('Page.navigate', { url: a3 }, 15000);
  await sleep(2500);
  console.log('NAV_OK');
} else if (cmd === 'fill') {
  const rect = JSON.parse(await cdp.evalJs(RECT(Number(a3)), { timeout: 8000 }));
  if (!rect.found) { console.log('NOFIELD'); process.exit(1); }
  const expr = `(() => {
    const vis = (e) => e.offsetParent !== null || e.getClientRects().length > 0;
    const els = [...document.querySelectorAll('input,textarea,select,button,[role=combobox],[role=listbox]')].filter(vis);
    const f = els[${Number(a3)}];
    if (!f) return 'GONE';
    if (f.tagName === 'SELECT') return 'IS_SELECT';
    const proto = f.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    f.focus();
    setter.call(f, ${JSON.stringify(a4 || '')});
    f.dispatchEvent(new Event('input', { bubbles: true }));
    f.dispatchEvent(new Event('change', { bubbles: true }));
    f.blur();
    return 'SET:' + (f.value || '').slice(0, 60);
  })()`;
  console.log(await cdp.evalJs(expr, { timeout: 10000 }));
} else if (cmd === 'sel') {
  const expr = `(() => {
    const vis = (e) => e.offsetParent !== null || e.getClientRects().length > 0;
    const els = [...document.querySelectorAll('input,textarea,select,button,[role=combobox],[role=listbox]')].filter(vis);
    const f = els[${Number(a3)}];
    if (!f || f.tagName !== 'SELECT') return 'NOT_SELECT';
    const want = ${JSON.stringify(a4 || '')}.toLowerCase();
    const opt = [...f.options].find((op) => op.text.trim().toLowerCase().includes(want));
    if (!opt) return 'NO_OPT';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    f.focus();
    setter.call(f, opt.value);
    f.dispatchEvent(new Event('input', { bubbles: true }));
    f.dispatchEvent(new Event('change', { bubbles: true }));
    f.blur();
    return 'SEL:' + f.selectedOptions[0].text.trim().slice(0, 60);
  })()`;
  console.log(await cdp.evalJs(expr, { timeout: 10000 }));
} else if (cmd === 'fillid') {
  const expr = `(() => {
    const f = document.getElementById(${JSON.stringify(a3)});
    if (!f || f.offsetParent === null && f.getClientRects().length === 0) return 'GONE';
    const proto = f.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    f.focus();
    setter.call(f, ${JSON.stringify(a4 || '')});
    f.dispatchEvent(new Event('input', { bubbles: true }));
    f.dispatchEvent(new Event('change', { bubbles: true }));
    f.blur();
    return 'SET:' + (f.value || '').slice(0, 60);
  })()`;
  console.log(await cdp.evalJs(expr, { timeout: 10000 }));
} else if (cmd === 'click') {
  const rect = JSON.parse(await cdp.evalJs(RECT(Number(a3)), { timeout: 8000 }));
  if (!rect.found) { console.log('NOFIELD'); process.exit(1); }
  await sleep(400);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none', clickCount: 0 }, 8000);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, 8000);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, 8000);
  await sleep(900);
  console.log('CLICKED ' + JSON.stringify(rect));
} else if (cmd === 'fillname') {
  const expr = `(() => {
    const els = [...document.getElementsByName(${JSON.stringify(a3)})].filter((e) => e.offsetParent !== null || e.getClientRects().length > 0);
    const f = els[0];
    if (!f) return 'GONE';
    const proto = f.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    f.focus();
    setter.call(f, ${JSON.stringify(a4 || '')});
    f.dispatchEvent(new Event('input', { bubbles: true }));
    f.dispatchEvent(new Event('change', { bubbles: true }));
    f.blur();
    return 'SET:' + (f.value || '').slice(0, 50);
  })()`;
  console.log(await cdp.evalJs(expr, { timeout: 10000 }));
} else if (cmd === 'typeid') {
  const expr = `(() => {
    const f = document.getElementById(${JSON.stringify(a3)});
    if (!f) return JSON.stringify({ found: false });
    f.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = f.getBoundingClientRect();
    return JSON.stringify({ found: true, x: Math.round(r.x + Math.min(140, r.width / 2)), y: Math.round(r.y + Math.max(10, r.height / 2)) });
  })()`;
  const rect = JSON.parse(await cdp.evalJs(expr, { timeout: 8000 }));
  if (!rect.found) { console.log('NOFIELD'); process.exit(1); }
  await sleep(400);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none', clickCount: 0 }, 8000);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, 8000);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, 8000);
  await sleep(300);
  const text = a4 || '';
  for (const ch of text) {
    const vk = ch.toUpperCase().charCodeAt(0);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, 6000);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, 6000);
    await sleep(35);
  }
  await sleep(600);
  console.log('TYPED:' + text.slice(0, 40));
} else if (cmd === 'pickopt') {
  const expr = `(() => {
    const o = [...document.querySelectorAll('[role=option],[id^=react-select-] li, [class*=menu] [class*=option]')].find((e) => e.getClientRects().length > 0 && ${JSON.stringify(a4 || '')}.toLowerCase() && e.textContent.trim().toLowerCase().includes(${JSON.stringify((a4 || '').toLowerCase())}));
    if (!o) return JSON.stringify({ found: false, n: [...document.querySelectorAll('[role=option]')].length });
    o.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    const r = o.getBoundingClientRect();
    return JSON.stringify({ found: true, x: Math.round(r.x + Math.min(140, r.width / 2)), y: Math.round(r.y + Math.max(10, r.height / 2)), txt: o.textContent.trim().slice(0, 50) });
  })()`;
  const rect = JSON.parse(await cdp.evalJs(expr, { timeout: 8000 }));
  if (!rect.found) { console.log('NO_OPT ' + JSON.stringify(rect)); process.exit(1); }
  await sleep(300);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none', clickCount: 0 }, 8000);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, 8000);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, 8000);
  await sleep(700);
  const chk = await cdp.evalJs(`(() => {
    const f = document.getElementById(${JSON.stringify(a3)});
    return JSON.stringify({ val: (f?.value || '').slice(0, 40), shown: (f?.closest('[data-value]')?.getAttribute('data-value') || '').slice(0, 40) });
  })()`, { timeout: 8000 });
  console.log('PICKED ' + JSON.stringify(rect.txt) + ' ' + chk);
} else if (cmd === 'checkid') {
  const want = a4 === undefined ? null : !/^false|0$/i.test(String(a4));
  const expr = `(() => {
    const f = document.getElementById(${JSON.stringify(a3)});
    if (!f) return 'GONE';
    if (${want === null ? 'true' : `Boolean(f.checked) !== ${Boolean(want)}`}) f.click();
    return 'CHECKED:' + Boolean(f.checked);
  })()`;
  console.log(await cdp.evalJs(expr, { timeout: 8000 }));
} else if (cmd === 'upload') {
  const abs = path.resolve(a3 || '');
  if (!fs.existsSync(abs)) { console.log('FILE_MISSING ' + abs); process.exit(1); }
  await cdp.send('DOM.enable', {}, 4000);
  const evalRes = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const targetId = ${JSON.stringify(a4 || '')};
      const roots = [document];
      const walk = (r) => { for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } if (el.tagName === 'IFRAME') { try { if (el.contentDocument) { roots.push(el.contentDocument); walk(el.contentDocument); } } catch {} } } };
      walk(document);
      const all = roots.flatMap((r) => [...r.querySelectorAll('input[type="file"]')]);
      if (targetId) {
        const direct = all.find((x) => x.id === targetId || x.name === targetId);
        if (direct) return direct;
      }
      const isCover = (x) => /cover[-_ ]?letter/i.test([x.id, x.name, x.getAttribute('aria-label') || ''].join(' ')) || Boolean(x.closest('[data-field*="cover" i], [id*="cover" i], [class*="cover" i]'));
      const isAvatar = (x) => /\\b(?:avatar|photo|headshot|profile[-_ ]?pic)\\b/i.test([x.id, x.name, x.accept || ''].join(' ')) || ((x.accept || '').includes('image/') && !(x.accept || '').includes('pdf'));
      const pool = all.filter((x) => !isAvatar(x) && !isCover(x));
      return pool.find((x) => /resume|cv/i.test([x.id, x.name, x.getAttribute('aria-label') || ''].join(' ')) || Boolean(x.closest('spl-dropzone, [data-test*="resume" i], [class*="resume" i], [id*="resume" i]'))) || pool[0] || all[0] || null;
    })()`,
    returnByValue: false,
    userGesture: true,
  }, 6000);
  const objectId = evalRes?.result?.objectId;
  if (!objectId) { console.log('NO_FILE_INPUT'); process.exit(1); }
  await cdp.send('DOM.setFileInputFiles', { objectId, files: [abs] }, 8000);
  await sleep(600);
  console.log('UPLOADED ' + path.basename(abs));
} else if (cmd === 'submit') {
  const pat = a3 || '^(submit|submit application|apply now|send application|send)$';
  const rectJson = await cdp.evalJs(`(() => {
    const re = new RegExp(${JSON.stringify(pat)}, 'i');
    const btns = [...document.querySelectorAll('button, input[type="submit"], [role="button"]')].filter((b) => !b.disabled && (b.offsetParent !== null || b.getClientRects().length > 0));
    const b = btns.find((x) => re.test(String(x.innerText || x.value || '').trim())) || btns.find((x) => /submit|send application/i.test(String(x.innerText || x.value || '')));
    if (!b) return JSON.stringify({ found: false });
    b.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = b.getBoundingClientRect();
    return JSON.stringify({ found: true, text: (b.innerText || b.value || '').trim().slice(0, 40), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) });
  })()`, { timeout: 8000 });
  const rect = JSON.parse(rectJson);
  if (!rect.found) { console.log('NO_SUBMIT_BUTTON'); process.exit(1); }
  await sleep(300);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.cx, y: rect.cy, button: 'none', clickCount: 0 }, 6000);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.cx, y: rect.cy, button: 'left', clickCount: 1 }, 6000);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.cx, y: rect.cy, button: 'left', clickCount: 1 }, 6000);
  await sleep(2200);
  console.log(await cdp.evalJs(`JSON.stringify({ clicked: ${JSON.stringify(rect.text)}, url: location.href, errors: [...document.querySelectorAll('[class*=error], [aria-invalid=true]')].map((e) => (e.innerText || '').trim().slice(0, 80)).filter(Boolean).slice(0, 6), snippet: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 260) })`, { timeout: 10000 }));
} else if (cmd === 'js') {
  console.log(String(await cdp.evalJs(a3, { timeout: 15000 })).slice(0, 4000));
}
cdp.close();
