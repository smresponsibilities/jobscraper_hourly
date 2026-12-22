// kit-insert.mjs — focus the Nth visible input and CDP-insert text (IME-style, works when key events don't).
// Usage: node scratch/kit-insert.mjs <tabId> <visibleInputIndex> <text>
import { connectCdp } from './lib/cdp.mjs';

const TAB_ID = process.argv[2] || '';
const IDX = Number(process.argv[3] || 0);
const TEXT = process.argv[4] || '';
const tabs = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const tab = tabs.find((t) => t.id === TAB_ID);
if (!tab) { console.log('TAB_NOT_FOUND'); process.exit(1); }
const cdp = await connectCdp(tab.webSocketDebuggerUrl, 20000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rect = await cdp.evalJs(`(() => {
  const fis = [...document.querySelectorAll('input,textarea')].filter((e) => e.offsetParent !== null);
  const f = fis[${IDX}];
  if (!f) return { found: false };
  f.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = f.getBoundingClientRect();
  return { found: true, x: Math.round(r.x + Math.min(120, r.width / 2)), y: Math.round(r.y + r.height / 2) };
})()`, { timeout: 8000 }).catch(() => ({ found: false }));
if (!rect.found) { console.log('NOFIELD'); process.exit(1); }
console.log('FIELD:', JSON.stringify(rect));
await sleep(400);
await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none', clickCount: 0 }, 6000);
await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, 6000);
await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, 6000);
await sleep(300);
await cdp.send('Input.insertText', { text: TEXT }, 8000);
await sleep(400);
const val = await cdp.evalJs(`(() => {
  const fis = [...document.querySelectorAll('input,textarea')].filter((e) => e.offsetParent !== null);
  return (fis[${IDX}] || {}).value || '';
})()`, { timeout: 6000 }).catch(() => '');
console.log('VALUE=' + String(val).slice(0, 40));
