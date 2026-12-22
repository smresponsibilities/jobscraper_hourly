// Kit: raw CDP mouse click at absolute viewport coords. Usage: node scratch/kit-clickat.mjs <tabId> <x> <y> [verifyName]
import { connectCdp } from './lib/cdp.mjs';

const TAB_ID = process.argv[2] || '';
const X = Number(process.argv[3]);
const Y = Number(process.argv[4]);
const VERIFY = process.argv[5] || '';
const PORT = 9333;

const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const tab = tabs.find((t) => t.id === TAB_ID);
if (!tab) { console.log('TAB_NOT_FOUND'); process.exit(1); }
const cdp = await connectCdp(tab.webSocketDebuggerUrl);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: X, y: Y, button: 'none', clickCount: 0 }, 8000);
await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: X, y: Y, button: 'left', clickCount: 1 }, 8000);
await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: X, y: Y, button: 'left', clickCount: 1 }, 8000);
await sleep(900);
if (VERIFY) {
  const res = await cdp.evalJs(`(() => {
    const c = [...document.querySelectorAll('input[type=checkbox]')].find((x) => (x.name || '').indexOf(${JSON.stringify(VERIFY)}) >= 0);
    return c ? 'CHECKED=' + c.checked + ' invalid=' + c.getAttribute('aria-invalid') : 'GONE';
  })()`);
  console.log(res);
}
cdp.close();
