// scratch/kaseya-fill.mjs — fill the Kaseya GH-embed select battery with honest answers.
// Usage: node scratch/kaseya-fill.mjs <tabId>
import { connectCdp } from './lib/cdp.mjs';

const TAB_ID = process.argv[2] || '';
const tabs = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const tab = tabs.find((t) => t.id === TAB_ID);
if (!tab) { console.log('TAB_NOT_FOUND'); process.exit(1); }
const cdp = await connectCdp(tab.webSocketDebuggerUrl);

const res = await cdp.evalJs(`(() => {
  const sels = [...document.querySelectorAll('select')].filter((e) => e.offsetParent !== null);
  const st = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value');
  const out = [];
  function set(i, val) {
    const s = sels[i];
    if (!s) { out.push(i + ':NOSEL'); return; }
    const opt = [...s.options].find((o) => o.text.trim() === val);
    if (!opt) { out.push(i + ':MISS:' + val); return; }
    s.focus();
    st.set.call(s, opt.value || opt.text);
    s.dispatchEvent(new Event('change', { bubbles: true }));
    out.push(i + ':OK:' + (s.value === (opt.value || opt.text) ? s.selectedOptions[0].text.trim().slice(0, 14) : 'FAILED'));
  }
  set(0, 'India');
  set(1, 'Yes');
  set(2, 'No');
  set(3, 'No, Never Employed');
  const dept = [...sels[4].options].find((o) => /Software Engineer/i.test(o.text));
  if (dept) { sels[4].focus(); st.set.call(sels[4], dept.value || dept.text); sels[4].dispatchEvent(new Event('change', { bubbles: true })); out.push('4:OK:SoftwareEng'); }
  set(5, 'No');
  set(6, 'No');
  const vet = [...sels[7].options].find((o) => /not a protected/i.test(o.text));
  if (vet) { sels[7].focus(); st.set.call(sels[7], vet.value || vet.text); sels[7].dispatchEvent(new Event('change', { bubbles: true })); out.push('7:OK:notVet'); }
  const race = [...sels[8].options].find((o) => /Asian/i.test(o.text));
  if (race) { sels[8].focus(); st.set.call(sels[8], race.value || race.text); sels[8].dispatchEvent(new Event('change', { bubbles: true })); out.push('8:OK:Asian'); }
  set(9, 'Male');
  return JSON.stringify(out);
})()`, { timeout: 12000 });
console.log(res);
