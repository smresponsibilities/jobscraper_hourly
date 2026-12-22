// GH OTP finisher: poll IMAP for the security code, inject, submit. One process.
// Usage: node scratch/gh-otp-finish.mjs <tabId> [companyHint]
import { connectCdp } from './lib/cdp.mjs';
import { pollGreenhouseOtp, injectGreenhouseSecurityOtp, getImapConfig } from './lib/gh-otp.mjs';

const TAB_ID = process.argv[2] || '';
const HINT = process.argv[3] || '';
const cfg = getImapConfig();
if (!cfg.configured) { console.log('IMAP_NOT_CONFIGURED'); process.exit(1); }
const tabs = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const tab = tabs.find((t) => t.id === TAB_ID);
if (!tab) { console.log('TAB_NOT_FOUND'); process.exit(1); }
const c = await connectCdp(tab.webSocketDebuggerUrl, 20000);
console.log('polling imap for otp...');
const otp = await pollGreenhouseOtp({ companyHint: HINT, sinceMs: Date.now() - 1_800_000, maxWaitMs: 55_000 });
const code = otp && otp.found ? String(otp.otpCode) : '';
if (!code || code.length < 6) { console.log('NO_OTP_FOUND'); process.exit(1); }
console.log('OTP acquired: ' + code.slice(0, 2) + '******');
const inj = await injectGreenhouseSecurityOtp(c, code);
console.log('inject: ' + JSON.stringify(inj).slice(0, 120));
const url = await c.evalJs('location.href', 8000);
console.log('url: ' + url);
process.exit(0);
