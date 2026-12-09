// src/autoapply/hitl-popup.ts
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from 'patchright';
import { recordLearnedSuccess } from './self-learning.js';

let activeHitlPopupOpen = false;

export interface HitlInterventionResult {
  intervened: boolean;
  captchaSolved: boolean;
  submitted?: boolean;
  submittedUrl?: string;
  token?: string;
  learnedFields: Array<{ question: string; value: string }>;
}

export function sanitizeMissingQuestionLabels(rawList?: string[]): string[] {
  if (!rawList?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawList) {
    let s = String(raw || '').replace(/[\u2731*]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) continue;
    // Reject internal DOM IDs, UUIDs, Lever card keys, Breezy section keys, and generic placeholders.
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) ||
      /^(?:question|section|field|spl|oc|cards)[_[\]-]/i.test(s) ||
      /^_?systemfield_/i.test(s) ||
      /^(?:text|email|tel|url|number|textarea|select|select-one|checkbox|radio|file)\|/i.test(s) ||
      /^(?:question|field|unknown|input|value|answer)$/i.test(s) ||
      (!/\s/.test(s) && /^[a-z0-9_-]{16,}$/i.test(s))
    ) {
      continue;
    }
    if (!/\s/.test(s) && /[_-]/.test(s)) {
      s = s.replace(/[_-]+/g, ' ').trim();
    }
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s.length > 90 ? s.slice(0, 87) + '...' : s);
  }
  return out;
}

export async function runOnDemandHumanPopup(params: {
  url: string;
  storageStatePath?: string;
  reason: 'visual_captcha' | 'missing_required_fields';
  missingQuestions?: string[];
  timeoutMs?: number;
  pageToAssist?: Page;
  prefillFields?: Array<{ name: string; value: string; type?: string; checked?: boolean }>;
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
  if (!process.stdin?.isTTY && !(captchaAgentEnabled && params.reason === 'visual_captcha')) {
    return skip(`non-TTY and agent handles visual_captcha only (${params.reason})`);
  }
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
      }).catch(() => { console.warn('[hitl] title marker unavailable'); });
    });
    await page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => { console.warn('[hitl] navigation not confirmed'); });

    // 2026-12-05: lever renders its captcha only after a FILLED form is
    // submitted, so a blank popup never surfaces a grid for the agent. Copy
    // the main page's filled values in, then click submit — the grid appears
    // in the popup where the computer-use agent can solve it.
    let applyUrlAtSubmit = '';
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
          const esc = (s: string) => (CSS && CSS.escape ? CSS.escape(s) : s);
          if (f.type === 'radio' || f.type === 'checkbox') {
            if (!f.checked) continue;
            const els = Array.from(document.querySelectorAll<HTMLInputElement>(`[name="${esc(f.name)}"]`));
            const target = els.find(el => el.value === f.value) || document.getElementById(f.name) as HTMLInputElement | null;
            if (!target) continue;
            try {
              if (!target.checked) target.click();
              if (!target.checked) {
                target.checked = true;
                target.dispatchEvent(new Event('input', { bubbles: true }));
                target.dispatchEvent(new Event('change', { bubbles: true }));
              }
              filled++;
            } catch { console.warn('[hitl] optional field operation failed'); }
            continue;
          }
          const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[name="${esc(f.name)}"], #${esc(f.name)}`);
          if (!el) continue;
          try {
            const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, f.value); else el.value = f.value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            filled++;
          } catch { console.warn('[hitl] prefill field operation failed'); }
        }
        (window as any).__hitlPrefilled = filled;
      }, params.prefillFields || []).catch(() => { console.warn('[hitl] prefill evaluation failed'); });
      // Allow resume upload / React bindings to settle before clicking submit once.
      await page.waitForTimeout(1000).catch(() => { console.warn('[hitl] popup wait interrupted'); });
      applyUrlAtSubmit = page.url();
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
        }).catch(() => { console.warn('[hitl] submit outcome uncertain'); });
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
          const agent = spawn(process.execPath, [agentPath, '--title-hint', 'autoapply-hitl', '--rounds', '20', '--interval', '12000'], { cwd: path.resolve('.'), detached: true, stdio: 'ignore' });
          agent.unref();
        }
      } catch { console.warn('[hitl] optional helper unavailable'); }
    }

    // Dismiss blocking cookie/privacy banners in the popup so the form/captcha stays clear.
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, [role="button"]')) as HTMLElement[];
      for (const b of btns) {
        const txt = (b.innerText || b.textContent || '').trim();
        if (/^(?:dismiss|accept all|got it|close)$/i.test(txt) && b.closest('[class*="cookie" i], [class*="privacy" i], [id*="cookie" i], [id*="privacy" i], [class*="consent" i]')) {
          b.click();
          break;
        }
      }
    }).catch(() => {});

    // Inject in-flow banner (never position:fixed over page headers) + DOM change spy.
    const cleanMissingList = sanitizeMissingQuestionLabels(params.missingQuestions);
    await page.evaluate(
      ({ reasonText, missingList, maxSec, agentMode }) => {
        (window as any).__name = (window as any).__name || ((fn: any) => fn);
        (window as any).__humanLearnedInputs = {};
        if (!document.title.startsWith('AUTOAPPLY-HITL')) {
          document.title = 'AUTOAPPLY-HITL | ' + document.title;
        }
        if (!document.getElementById('autoapply-hitl-banner')) {
          const banner = document.createElement('div');
          banner.id = 'autoapply-hitl-banner';
          banner.style.cssText =
            'position:relative;display:block;width:100%;box-sizing:border-box;background:#fef08a;color:#1e293b;padding:8px 12px;margin-bottom:8px;font-family:sans-serif;font-size:12px;font-weight:700;line-height:1.35;border-bottom:2px solid #f59e0b;';
          const actionText =
            reasonText === 'visual_captcha'
              ? (agentMode ? 'Auto-solving CAPTCHA below...' : 'Please solve the CAPTCHA puzzle below.')
              : missingList.length > 0
                ? `Please fill: ${missingList.join(', ')} (Bot will auto-learn your answer!)`
                : 'Please fill the highlighted required field(s) below (Bot will auto-learn your answer!)';
          banner.innerText = `AUTOAPPLY (${maxSec}s): ${actionText}`;
          document.body.prepend(banner);
        }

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
        missingList: cleanMissingList,
        maxSec: Math.round(timeoutMs / 1000),
        agentMode: captchaAgentEnabled,
      }
    ).catch(() => {});

    // Poll every 1.5s for CAPTCHA token completion, confirmation receipt, or window close
    const start = Date.now();
    let solved = false;
    while (Date.now() - start < timeoutMs) {
      if (page.isClosed()) {
        console.log(`[hitl] popup poll exited: page closed after ${Math.round((Date.now() - start) / 1000)}s`);
        break;
      }
      const status = await page
        .evaluate((applyUrl) => {
          if (!document.title.startsWith('AUTOAPPLY-HITL')) {
            document.title = 'AUTOAPPLY-HITL | ' + document.title;
          }
          const cap = document.querySelector<HTMLTextAreaElement | HTMLInputElement>(
            '[name="h-captcha-response"], [name="g-recaptcha-response"], [name="cf-turnstile-response"]'
          );
          const hasToken = Boolean(cap && cap.value && cap.value.trim().length > 20);
          const bodyTxt = (document.body?.innerText || '').toLowerCase();
          const hasSubmitBtn = Boolean(document.querySelector('form button[type="submit"], #application-form button[type="submit"]'));
          // CONFIRM-WIDE (2026-12-08): the old pattern missed lever's actual
          // confirmation text ("thanks for applying" — no "thank you"). Use the
          // proven submit-receipt regex breadth + navigation: after the popup's
          // submit click, a redirect away from the apply URL means the POST was
          // accepted (headed clean-context clients pass reCAPTCHA scoring
          // silently — the grid often never renders at all).
          const CONFIRM_TEXT_RE = /thank(?:s| you)? for (?:applying|your application|submitting|your interest)|your application (?:has been|was) (?:submitted|received)|application (?:received|submitted successfully)|we (?:have |'ve )?received your application|we got your application|application submitted|successfully submitted/i;
          const navigatedAway = !!applyUrl && location.href.split('#')[0] !== String(applyUrl).split('#')[0];
          const isSubmitted =
            (!hasSubmitBtn && CONFIRM_TEXT_RE.test(bodyTxt)) || navigatedAway;
          return {
            hasToken,
            token: hasToken && cap ? cap.value : '',
            isSubmitted,
            url: location.href,
            learned: (window as any).__humanLearnedInputs || {},
          };
        }, applyUrlAtSubmit)
        .catch(() => ({ hasToken: false, token: '', isSubmitted: false, url: '', learned: {} }));

      // Persist any newly typed human answers into semantic-memory.json immediately!
      const learnedEntries = Object.entries((status.learned as Record<string, string>) || {});
      for (const [qText, val] of learnedEntries) {
        recordLearnedSuccess(qText, 'human_intervened_learned', val, 1.0);
      }

      if (status.hasToken || status.isSubmitted) {
        solved = true;
        console.log(`[hitl] popup resolved in ${Math.round((Date.now() - start) / 1000)}s: hasToken=${status.hasToken} isSubmitted=${status.isSubmitted}`);
        return {
          intervened: true,
          captchaSolved: status.hasToken,
          submitted: status.isSubmitted && !status.hasToken,
          submittedUrl: status.url || undefined,
          token: status.token || undefined,
          learnedFields: learnedEntries.map(([question, value]) => ({ question, value })),
        };
      }
      await new Promise(r => setTimeout(r, 1500));
    }
    if (!solved && !page.isClosed()) {
      console.log(`[hitl] popup timed out after ${Math.round((Date.now() - start) / 1000)}s without token or receipt`);
    }
    return { intervened: solved, captchaSolved: solved, learnedFields: [] };
  } catch (err) {
    console.log(`[hitl] popup error: ${err instanceof Error ? err.message.slice(0, 140) : String(err)}`);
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
      await (popupBrowser as any).close().catch(() => { console.warn('[hitl] popup close failed'); });
    }
    activeHitlPopupOpen = false;
  }
}
