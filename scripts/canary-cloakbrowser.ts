import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'patchright';

const db = new DatabaseSync(path.resolve('state/autoapply/portal-review/queue.sqlite'), { open: true, readOnly: true });
const rows = db.prepare(`
  SELECT normalized_url, payload
  FROM applications
  WHERE status = 'paused_for_review'
    AND (normalized_url LIKE '%greenhouse%' OR normalized_url LIKE '%lever.co%')
`).all() as Array<{ normalized_url: string; payload: string }>;

const targets: Array<{ ats: string; company: string; url: string }> = [];
const seenHosts = new Set<string>();
for (const r of rows) {
  let p: any = {};
  try { p = JSON.parse(r.payload || '{}'); } catch {}
  const rk = String(p.reviewKind || '');
  const rsn = String(p.reason || p.error || '');
  if (rk !== 'challenge' && !/captcha|turnstile/i.test(rsn)) continue;
  const host = new URL(r.normalized_url).hostname;
  if (seenHosts.has(host)) continue;
  seenHosts.add(host);
  targets.push({
    ats: r.normalized_url.includes('lever.co') ? 'lever' : 'greenhouse',
    company: p.company || host,
    url: r.normalized_url.includes('lever.co') && !r.normalized_url.endsWith('/apply')
      ? r.normalized_url.replace(/\/?$/, '/apply')
      : r.normalized_url,
  });
  if (targets.length >= 5) break;
}

if (targets.length === 0) {
  console.log('No paused Greenhouse/Lever CAPTCHA URLs found.');
  process.exit(0);
}

const cloak: any = await import('cloakbrowser');
const cloakBin = await cloak.ensureBinary();
console.log('CloakBrowser binary:', cloak.binaryInfo?.() || cloakBin);

async function probeUrl(mode: string, browser: any, url: string) {
  const t0 = Date.now();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-IN', timezoneId: 'Asia/Calcutta' });
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForTimeout(4500);
    const snap = await page.evaluate(() => {
      const text = (document.body?.innerText || '').toLowerCase();
      const title = (document.title || '').toLowerCase();
      const turnstileFrames = document.querySelectorAll('iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"]').length;
      const hcaptchaFrames = document.querySelectorAll('iframe[src*="hcaptcha.com"], .h-captcha').length;
      const recaptchaFrames = document.querySelectorAll('iframe[src*="recaptcha"], .g-recaptcha').length;
      const cfInterstitial = /just a moment|checking your browser|verify you are human/i.test(title + ' ' + text.slice(0, 600));
      const formInputs = document.querySelectorAll('#application-form input:not([type="hidden"]), #application_form input:not([type="hidden"]), form input[name="name"], form input[name="email"], input#first_name').length;
      const closed = /job not found|no longer accepting|position has been filled|404/i.test(text.slice(0, 800));
      return { cfInterstitial, turnstileFrames, hcaptchaFrames, recaptchaFrames, formInputs, closed };
    });
    const blocked = snap.cfInterstitial || (snap.formInputs === 0 && (snap.turnstileFrames > 0 || snap.hcaptchaFrames > 0));
    const status = snap.closed ? 'CLOSED' : blocked ? 'CHALLENGE_BLOCKED' : snap.formInputs > 0 ? 'FORM_READY' : 'NO_FORM';
    return { mode, status, ms: Date.now() - t0, ...snap };
  } catch (e: any) {
    return { mode, status: 'ERROR', ms: Date.now() - t0, err: String(e?.message || e).slice(0, 70) };
  } finally {
    await context.close().catch(() => {});
  }
}

const bBaseline = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'] });
const bCloakHeadless = await cloak.launch({ headless: true, humanize: true, args: ['--no-sandbox', '--fingerprint=424242'] });
const bCloakOffscreen = await cloak.launch({ headless: false, humanize: true, args: ['--no-sandbox', '--window-position=-2400,-2400', '--fingerprint=424242'] });

try {
  for (const t of targets) {
    console.log(`\n=== [${t.ats.toUpperCase()}] ${t.company} | ${t.url} ===`);
    for (const [label, br] of [
      ['1_Patchright_Headless', bBaseline],
      ['2_Cloak_Headless', bCloakHeadless],
      ['3_Cloak_Offscreen', bCloakOffscreen],
    ] as const) {
      const res = await probeUrl(label, br, t.url);
      console.log(`  ${res.mode.padEnd(22)} -> ${res.status.padEnd(18)} (${res.ms}ms) inputs=${res.formInputs ?? 0} cf=${res.cfInterstitial ?? false} turnstile=${res.turnstileFrames ?? 0} hcap=${res.hcaptchaFrames ?? 0} recap=${res.recaptchaFrames ?? 0}`);
    }
  }
} finally {
  await Promise.allSettled([bBaseline.close(), bCloakHeadless.close(), bCloakOffscreen.close()]);
}
