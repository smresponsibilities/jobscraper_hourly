// src/autoapply/hitl-popup.ts
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from 'patchright';
import { recordLearnedSuccess } from './self-learning.js';

let activeHitlPopupOpen = false;

export interface HitlInterventionResult {
  intervened: boolean;
  captchaSolved: boolean;
  token?: string;
  learnedFields: Array<{ question: string; value: string }>;
}

export async function runOnDemandHumanPopup(params: {
  url: string;
  storageStatePath?: string;
  reason: 'visual_captcha' | 'missing_required_fields';
  missingQuestions?: string[];
  timeoutMs?: number;
  pageToAssist?: Page;
  prefillFields?: Array<{ name: string; value: string }>;
  resumePath?: string;
}): Promise<HitlInterventionResult> {
  // PASS-3 (2026-12-05): the popup used to be blocked whenever stdin wasn't a
  // TTY (gate/drain run via Start-Process), which is exactly when captchas
  // appear. With AUTOAPPLY_CAPTCHA_AGENT=1 the computer-use agent
  // (scripts/captcha-agent.mjs) drives the popup window instead of a human,
  // so the TTY guard no longer applies. The disable flag still wins unless
  // the agent is enabled.
  const captchaAgentEnabled = process.env.AUTOAPPLY_CAPTCHA_AGENT === '1';
  const skip = (why: string) => {
    console.log(`[hitl] popup skipped: ${why}`);
    return { intervened: false, captchaSolved: false, learnedFields: [] };
  };
  if (activeHitlPopupOpen) return skip('another popup holds the mutex (concurrent captcha lane)');
  if (process.env.AUTOAPPLY_DISABLE_HITL_POPUP === '1' && !captchaAgentEnabled) return skip('AUTOAPPLY_DISABLE_HITL_POPUP=1');
  if (process.env.DRY_RUN === '1') return skip('DRY_RUN');
  if (!process.stdin?.isTTY && !captchaAgentEnabled) return skip('non-TTY and captcha agent disabled');
  if (captchaAgentEnabled && params.reason === 'visual_captcha') {
    // 2026-12-05: silent returns here made every failed popup invisible.
    console.log(`[hitl] opening popup for ${params.url.slice(0, 80)} (agent mode, ${Math.round((params.timeoutMs ?? 75_000) / 1000)}s budget)`);
  }
  activeHitlPopupOpen = true;

  const timeoutMs = params.timeoutMs ?? 75_000; // Auto-closes in 75s if human is AFK
  let popupBrowser = null;
  try {
    // Launch a single compact visible intervention window
    popupBrowser = await Promise.race([
      chromium.launch({
        headless: false,
        // 2026-12-05: bundled chromium was never installed at the playwright
        // cache (E:\DevCaches\playwright), so EVERY popup launch failed and
        // every lever grid deferred silently. System Chrome via channel is
        // what the sidecar and gate already use.
        channel: 'chrome',
        args: ['--window-size=560,760', '--window-position=680,60', '--disable-blink-features=AutomationControlled'],
      }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('HITL popup launch timeout')), 5000)),
    ]).catch(err => {
      console.log(`[hitl] popup LAUNCH FAILED: ${err.message.slice(0, 120)}`);
      throw err;
    });
    const context = await popupBrowser.newContext({
      viewport: { width: 540, height: 680 },
      ...(params.storageStatePath ? { storageState: params.storageStatePath } : {}),
    });
    const page = await context.newPage();
    // 2026-12-05: the popup window vanished ~6-9s after the prefilled submit
    // in live tests. Log page crash/close and browser disconnect so the next
    // run names which one killed it.
    page.on('crash', () => console.log('[hitl] popup page CRASHED (renderer gone — likely OOM under RAM pressure)'));
    page.on('close', () => console.log('[hitl] popup page closed'));
    context.browser()?.on?.('disconnected', () => console.log('[hitl] popup browser disconnected'));
    // 2026-12-05: the prefilled popup form SUBMITS and lever navigates — the
    // navigation wiped the AUTOAPPLY-HITL title marker, so the computer-use
    // agent went blind ("no window matching") exactly when the captcha step
    // appeared. Re-tag the title after every navigation.
    page.on('framenavigated', () => {
      page.evaluate(() => {
        if (!document.title.startsWith('AUTOAPPLY-HITL')) {
          document.title = 'AUTOAPPLY-HITL | ' + document.title;
        }
      }).catch(() => {});
    });
    await page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});

    // 2026-12-05: lever renders its captcha only after a FILLED form is
    // submitted, so a blank popup never surfaces a grid for the agent. Copy
    // the main page's filled values in, then click submit — the grid appears
    // in the popup where the computer-use agent can solve it.
    if (params.prefillFields?.length || params.resumePath) {
      let resumeAttached = false;
      if (params.resumePath && fs.existsSync(params.resumePath)) {
        // 2026-12-05: file inputs cannot be set via JS value setters — the
        // popup's prefilled form went out WITHOUT a resume and lever bounced
        // it on validation, so the grid never appeared. Playwright's
        // setInputFiles does a real attachment on the popup page.
        resumeAttached = await page.setInputFiles('input[type="file"]', params.resumePath, { timeout: 10_000 }).then(() => true).catch(() => false);
        console.log(`[hitl] popup resume attach: ${resumeAttached ? 'ok' : 'FAILED'} (${path.basename(params.resumePath)})`);
      }
      await page.evaluate((fields) => {
        let filled = 0;
        for (const f of fields) {
          const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[name="${f.name}"], #${CSS && CSS.escape ? CSS.escape(f.name) : f.name}`);
          if (!el) continue;
          try {
            const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, f.value); else el.value = f.value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            filled++;
          } catch {}
        }
        (window as any).__hitlPrefilled = filled;
        const submit = document.querySelector('button[type="submit"], input[type="submit"], button[class*="submit" i], .apply-btn');
        if (submit) (submit as HTMLElement).click();
      }, params.prefillFields).catch(() => {});
      // Only submit when the resume is verifiably attached — a prefilled
      // submission without the resume bounces on lever validation and would
      // send a resume-less application if it did not.
      const canSubmit = !params.resumePath || resumeAttached;
      if (!canSubmit) {
        console.log('[hitl] popup submit SKIPPED: resume not attached — would submit without resume');
      } else {
        await page.evaluate(() => {
          const submit = document.querySelector('button[type="submit"], input[type="submit"], button[class*="submit" i], .apply-btn');
          if (submit) (submit as HTMLElement).click();
        }).catch(() => {});
        console.log('[hitl] popup form submitted (prefilled' + (resumeAttached ? '+resume' : '') + ') — captcha step should render');
      }
    }

    // PASS-3: with the captcha agent enabled, hand the visible window to the
    // desktop computer-use MCP solver (scripts/captcha-agent.mjs) — it finds
    // this window by its AUTOAPPLY-HITL title marker and clicks the grid via
    // Gemini vision. Detached: the poll below still detects the token.
    if (captchaAgentEnabled && params.reason === 'visual_captcha') {
      try {
        const { spawn } = await import('node:child_process');
        const agentPath = path.resolve('scripts/captcha-agent.mjs');
        if (fs.existsSync(agentPath)) {
          const agent = spawn(process.execPath, [agentPath, '--title-hint', 'autoapply-hitl', '--rounds', '8'], { cwd: path.resolve('.'), detached: true, stdio: 'ignore' });
          agent.unref();
        }
      } catch {}
    }

    // Inject floating yellow banner + DOM change spy so anything the human types is auto-learned!
    await page.evaluate(
      ({ reasonText, missingList, maxSec }) => {
        (window as any).__name = (window as any).__name || ((fn: any) => fn);
        (window as any).__humanLearnedInputs = {};
        const banner = document.createElement('div');
        banner.id = 'autoapply-hitl-banner';
        document.title = 'AUTOAPPLY-HITL | ' + document.title;
        banner.style.cssText =
          'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#fef08a;color:#1e293b;padding:10px 14px;font-family:sans-serif;font-size:13px;font-weight:700;border-bottom:3px solid #f59e0b;box-shadow:0 4px 12px rgba(0,0,0,0.2);';
        banner.innerText =
          `🔔 AUTOAPPLY NEEDS 1 QUICK ACTION (${maxSec}s before auto-close): ` +
          (reasonText === 'visual_captcha'
            ? 'Please solve the CAPTCHA puzzle below.'
            : `Please fill: ${missingList.join(', ')} (Bot will auto-learn your answer!)`);
        document.body.prepend(banner);

        if (reasonText === 'visual_captcha') {
          const capTarget = document.querySelector('iframe[src*="captcha" i], iframe[src*="turnstile" i], iframe[src*="challenge" i], [class*="captcha" i], [id*="captcha" i]');
          if (capTarget) {
            (capTarget as HTMLElement).style.outline = '4px solid #f59e0b';
            (capTarget as HTMLElement).style.boxShadow = '0 0 15px rgba(245, 158, 11, 0.7)';
            capTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        } else if (missingList.length > 0) {
          const invalids = Array.from(document.querySelectorAll<HTMLElement>('input:invalid, select:invalid, textarea:invalid, [aria-invalid="true"]'));
          let firstScrolled = false;
          for (const inv of invalids) {
            inv.style.outline = '4px solid #f59e0b';
            inv.style.boxShadow = '0 0 15px rgba(245, 158, 11, 0.7)';
            if (!firstScrolled) {
              inv.scrollIntoView({ behavior: 'smooth', block: 'center' });
              firstScrolled = true;
            }
          }
        }

        document.addEventListener(
          'change',
          e => {
            const t = e.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
            if (!t || !t.value) return;
            const box = t.closest('[data-autoapply-cluster], fieldset, .field, div');
            const label =
              box?.querySelector('label, legend')?.textContent?.trim() ||
              t.getAttribute('aria-label') ||
              t.name ||
              t.id ||
              '';
            if (label && t.value.trim()) {
              (window as any).__humanLearnedInputs[label] = t.value.trim();
            }
          },
          true
        );
      },
      {
        reasonText: params.reason,
        missingList: params.missingQuestions || [],
        maxSec: Math.round(timeoutMs / 1000),
      }
    ).catch(() => {});

    // Poll every 1.5s for CAPTCHA token completion, confirmation receipt, or window close
    const start = Date.now();
    let solved = false;
    while (Date.now() - start < timeoutMs) {
      if (page.isClosed()) break;
      const status = await page
        .evaluate(() => {
          const cap = document.querySelector<HTMLTextAreaElement | HTMLInputElement>(
            '[name="h-captcha-response"], [name="g-recaptcha-response"], [name="cf-turnstile-response"]'
          );
          const hasToken = Boolean(cap && cap.value && cap.value.trim().length > 20);
          const bodyTxt = (document.body?.innerText || '').toLowerCase();
          const isSubmitted =
            /\b(thank you for applying|application submitted|received your application|application has been sent)\b/i.test(
              bodyTxt
            );
          return {
            hasToken,
            token: hasToken && cap ? cap.value : '',
            isSubmitted,
            learned: (window as any).__humanLearnedInputs || {},
          };
        })
        .catch(() => ({ hasToken: false, token: '', isSubmitted: false, learned: {} }));

      // Persist any newly typed human answers into semantic-memory.json immediately!
      const learnedEntries = Object.entries((status.learned as Record<string, string>) || {});
      for (const [qText, val] of learnedEntries) {
        recordLearnedSuccess(qText, 'human_intervened_learned', val, 1.0);
      }

      if (status.hasToken || status.isSubmitted) {
        solved = true;
        return {
          intervened: true,
          captchaSolved: status.hasToken,
          token: status.token || undefined,
          learnedFields: learnedEntries.map(([question, value]) => ({ question, value })),
        };
      }
      await new Promise(r => setTimeout(r, 1500));
    }
    return { intervened: solved, captchaSolved: solved, learnedFields: [] };
  } catch {
    return { intervened: false, captchaSolved: false, learnedFields: [] };
  } finally {
    if (popupBrowser) {
      if (params.storageStatePath) {
        try {
          const contexts = (popupBrowser as any).contexts?.() || [];
          if (contexts.length > 0) {
            await contexts[0].storageState({ path: params.storageStatePath }).catch(() => {});
          }
        } catch {}
      }
      await (popupBrowser as any).close().catch(() => {});
    }
    activeHitlPopupOpen = false;
  }
}
