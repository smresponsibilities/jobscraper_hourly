// kit-upload-dt.mjs — DataTransfer-based file attach (node reads the file, base64 into eval, JS builds the File).
// Usage: node scratch/kit-upload-dt.mjs <tabId> <filePath> [selector]
import { connectCdp } from './lib/cdp.mjs';
import fs from 'node:fs';

const TAB_ID = process.argv[2] || '';
const FILE = process.argv[3] || '';
const SEL = process.argv[4] || 'input[type=file]';
const tabs = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const tab = tabs.find((t) => t.id === TAB_ID);
if (!tab) { console.log('TAB_NOT_FOUND'); process.exit(1); }
if (!fs.existsSync(FILE)) { console.log('NO_FILE: ' + FILE); process.exit(1); }
const cdp = await connectCdp(tab.webSocketDebuggerUrl, 20000);

const b64 = fs.readFileSync(FILE).toString('base64');
const fileName = FILE.split(/[\\/]/).pop();

const res = await cdp.evalJs(`(async () => {
  const inputs = [...document.querySelectorAll(${JSON.stringify(SEL)})].filter((e) => e.offsetParent !== null);
  const inp = inputs[0];
  if (!inp) return JSON.stringify({ ok: false, reason: 'no file input' });
  const bin = atob(${JSON.stringify(b64)});
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], ${JSON.stringify(fileName)}, { type: 'application/pdf' }));
  inp.files = dt.files;
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.dispatchEvent(new Event('change', { bubbles: true }));
  return JSON.stringify({ ok: (inp.files?.length || 0) > 0, count: inp.files?.length || 0, name: inp.files[0]?.name });
})()`, { timeout: 15000 });
console.log('DT_ATTACH:', res);
