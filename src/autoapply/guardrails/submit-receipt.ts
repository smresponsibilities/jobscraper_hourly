// src/autoapply/guardrails/submit-receipt.ts
// Ticket SUBMIT-RECEIPT-01: bounded post-submit receipt verification.
// Kills the 53s post-submit hang: attach BEFORE clicking Submit, then wait at
// most `waitMs` for a network POST/PUT receipt, a DOM confirmation, or a
// confirmation URL redirect. Negative guards: a CAPTCHA iframe or a visible
// validation error mounted after the click disqualifies a DOM confirmation.
import type { Page, Response } from 'patchright';

export type ReceiptSource = 'network_post' | 'dom_confirmation' | 'url_redirect' | 'none';

export interface SubmitReceiptResult {
  verified: boolean;
  source: ReceiptSource;
  url?: string;
  status?: number;
  detail?: string;
}

const CAPTCHA_IFRAME_RE = /hcaptcha\.com|challenges\.cloudflare\.com|recaptcha\/api2|captcha-delivery\.com/i;
const VALIDATION_ERROR_RE = /(?:please\s+(?:fix|enter|select|complete)|is\s+required|required\s+field|invalid\s+(?:email|phone|url)|enter\s+a\s+valid)/i;
const CONFIRMATION_TEXT_RE =
  /(?:thank(?:s| you)? for (?:applying|your application|submitting|your interest)|your application (?:has been|was) (?:submitted|received)|application (?:received|submitted successfully)|we have received your application|application submitted|successfully submitted)/i;
const CONFIRMATION_URL_RE = /(?:\/confirmation|\/thank(?:s|[-_]?you)|\/application[-_]?submitted|\/submitted)(?:\/|$|\?|#)|[?&](?:submitted|applied|confirmation)=(?:true|1)\b/i;

function isSubmitMethod(method: string | undefined): boolean {
  return method === 'POST' || method === 'PUT';
}

function matchesAtsEndpoint(ats: string, url: string): boolean {
  const a = (ats || '').toLowerCase();
  const u = url.toLowerCase();
  if (a === 'greenhouse') return /(?:greenhouse\.io\/(?:[^/]+\/)?jobs\/\d+|greenhouse\.io\/embed\/job_app|greenhouse\.io\/[^/]+\/applications|\/applications\b|gh_jid=)/i.test(u);
  if (a === 'lever') return /\/apply\b/i.test(u) || /lever\.co/.test(u);
  if (a === 'ashby') return /\/api\/non-user-graphql\b/i.test(u) || /ashbyhq\.com/.test(u);
  if (a === 'breezy') return /\/apply\b/i.test(u) || /breezy\.hr/.test(u);
  if (a === 'workday') return /\/(?:submit|apply)\b/i.test(u) || /myworkdayjobs\.com/.test(u);
  return /\/(?:applications|apply|submit)(?:\/|$|\?|#)/i.test(u);
}

export interface SubmitReceiptWatch {
  /** Wait up to timeoutMs for a verified receipt. Never throws. */
  waitForReceipt(timeoutMs: number): Promise<SubmitReceiptResult>;
  /** Detach listeners; safe to call more than once. */
  dispose(): void;
  source(): ReceiptSource;
}

export function attachSubmitReceiptInterceptor(page: Page, ats: string): SubmitReceiptWatch {
  let verified = false;
  let source: ReceiptSource = 'none';
  let networkUrl: string | undefined;
  let networkStatus: number | undefined;
  let networkDetail: string | undefined;
  const submittedAt = Date.now();

  const onResponse = (response: Response): void => {
    if (verified) return;
    try {
      const req = response.request();
      const method = req.method();
      if (!isSubmitMethod(method)) return;
      if (!matchesAtsEndpoint(ats, response.url())) return;
      const status = response.status();
      if (![200, 201, 202, 302, 303].includes(status)) return;

      if (ats === 'ashby' && /\/api\/non-user-graphql\b/i.test(response.url())) {
        // Ashby GraphQL: only the `createApplication` mutation result carrying
        // an application id is a verified receipt. Queries, candidate upserts
        // and prefetch mutations return bodies without errors too, so
        // body-without-errors alone over-counted non-submission calls and
        // mis-fired on `errors: []` responses that DO create the application.
        void response
          .text()
          .then((raw: string) => {
            if (verified) return;
            try {
              const body = JSON.parse(raw) as {
                errors?: unknown;
                data?: Record<string, unknown>;
              };
              const nonEmpty = (x: unknown): boolean => (Array.isArray(x) ? x.length > 0 : Boolean(x));
              if (nonEmpty(body.errors) || Object.values(body.data ?? {}).some(v => v !== null && typeof v === 'object' && 'validationErrors' in v && nonEmpty(v.validationErrors))) return;
              // PASS-3: Ashby also submits through submitApplicationFormAction
              // (run-J log: `{"data":{"submitApplicationFormAction":
              // {"applicationFormResult":{"__typename":"FormSubmitSuccess…"}}}}`)
              // and reports nested data.application / result shapes. Walk the
              // data object for an application id, or a FormSubmitSuccess
              // typename under a submit-named key (draft-save mutations must
              // NOT verify, so the typename alone is not enough). Any non-empty
              // validationErrors still rejects the receipt.
              const findApplicationId = (node: unknown, key: string, depth: number): string | number | undefined => {
                if (!node || typeof node !== 'object' || depth > 5) return undefined;
                const rec = node as Record<string, unknown>;
                if ((typeof rec.applicationId === 'string' && rec.applicationId.trim()) || (typeof rec.applicationId === 'number' && Number.isFinite(rec.applicationId))) return rec.applicationId;
                const app = rec.application as Record<string, unknown> | undefined;
                if (app && typeof app === 'object' && ((typeof app.id === 'string' && app.id.trim()) || (typeof app.id === 'number' && Number.isFinite(app.id)))) return app.id;
                if (typeof rec.__typename === 'string' && /formsubmitsuccess/i.test(rec.__typename) && /submit/i.test(key)) return 'form_submit_success';
                for (const [k, v] of Object.entries(rec)) {
                  const hit = findApplicationId(v, `${key}.${k}`, depth + 1);
                  if (hit !== undefined) return hit;
                }
                return undefined;
              };
              const applicationId = findApplicationId(body.data, '', 0);
              if (!applicationId) return;
              verified = true;
              source = 'network_post';
              networkUrl = response.url();
              networkStatus = status;
              networkDetail = `ashby createApplication ${status} applicationId:${String(applicationId).slice(0, 16)}`;
            } catch (err) {
              // Unparseable body is never a receipt; the DOM/URL guards decide.
              void err;
            }
          })
          .catch(() => 0);
        return;
      }
      if (ats === 'greenhouse' && /\/applications\b/i.test(response.url())) {
        // Greenhouse: the applications POST resolves with an
        // `application_submission` payload (JSON endpoint) or a redirect to
        // /confirmation (form post). Read the body once, best effort — the
        // surviving DOM/URL guards confirm the other shapes.
        void response
          .text()
          .then((raw: string) => {
            if (verified) return;
            if (/application_submission|"status"\s*:\s*"submitted"|successfully submitted/i.test(raw.slice(0, 4000))) {
              verified = true;
              source = 'network_post';
              networkUrl = response.url();
              networkStatus = status;
              networkDetail = `greenhouse applications ${status}`;
            }
          })
          .catch(() => 0);
        return;
      }
      if (!/error|invalid|failed|"(?:isSuccess|success)"\s*:\s*false/i.test(JSON.stringify(response.headers()).slice(0, 400))) {
        verified = true;
        source = 'network_post';
        networkUrl = response.url();
        networkStatus = status;
        networkDetail = `${method} ${status}`;
      }
    } catch (err) {
      // Never treat a malformed response as a receipt; the DOM/URL guards decide.
      void err;
    }
  };

  page.on('response', onResponse);

  async function checkDom(): Promise<SubmitReceiptResult | null> {
    if (page.isClosed()) return null;
    try {
      const state = await page.evaluate(
        ([confRe, validRe, captchaRe]) => {
          const confirmTextRe = new RegExp(confRe, 'i');
          const validationRe = new RegExp(validRe, 'i');
          const captchaFrameRe = new RegExp(captchaRe, 'i');
          const captchaMounted =
            Array.from(document.querySelectorAll('iframe')).some(f => captchaFrameRe.test(f.src || '')) ||
            Boolean(document.querySelector('.h-captcha, .cf-turnstile, .g-recaptcha, [data-sitekey], [data-turnstile-sitekey]'));
          if (captchaMounted) return { captchaMounted: true, visibleError: false, visibleInputs: 0, confirmText: '' };
          const visibleError = Array.from(
            document.querySelectorAll<HTMLElement>('[aria-invalid="true"], input:invalid, select:invalid, textarea:invalid, [role="alert"], .error-message, .field-error')
          ).some(el => el.getClientRects().length > 0 && validationRe.test((el.textContent || '').slice(0, 200)));
          if (visibleError) return { captchaMounted: false, visibleError: true, visibleInputs: 0, confirmText: '' };
          const visibleInputs = Array.from(
            document.querySelectorAll<HTMLElement>('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea')
          ).filter(el => el.getClientRects().length > 0).length;
          const bodyTxt = (document.body?.innerText || '').slice(0, 4000);
          const confirmMatch = bodyTxt.match(confirmTextRe);
          return { captchaMounted: false, visibleError: false, visibleInputs, confirmText: confirmMatch ? confirmMatch[0] : '' };
        },
        [CONFIRMATION_TEXT_RE.source, VALIDATION_ERROR_RE.source, CAPTCHA_IFRAME_RE.source] as const
      ).catch(() => null);
      if (!state) return null;
      if (state.captchaMounted) return null; // Negative guard: never confirm under a mounted challenge.
      if (state.visibleError) return null; // Negative guard: validation error after click is not a receipt.
      if (state.confirmText) return { verified: true, source: 'dom_confirmation', url: page.url(), detail: state.confirmText.slice(0, 160) };
      if (state.visibleInputs <= 1 && Date.now() - submittedAt > 1_500) {
        return { verified: true, source: 'dom_confirmation', url: page.url(), detail: 'submit button detached, form unmounted' };
      }
      return null;
    } catch {
      return null;
    }
  }

  async function waitForReceipt(timeoutMs: number): Promise<SubmitReceiptResult> {
    const deadline = Date.now() + Math.max(1_000, timeoutMs);
    while (Date.now() < deadline) {
      if (verified) return { verified: true, source, url: networkUrl ?? page.url(), status: networkStatus, detail: networkDetail };
      const url = page.isClosed() ? '' : page.url();
      if (CONFIRMATION_URL_RE.test(url)) {
        source = 'url_redirect';
        return { verified: true, source, url };
      }
      const dom = await checkDom();
      if (dom) {
        source = dom.source;
        return dom;
      }
      await page.waitForTimeout(250).catch(() => 0);
      if (page.isClosed()) break;
    }
    return { verified: false, source, url: page.isClosed() ? undefined : page.url(), detail: 'no receipt within budget' };
  }

  return {
    waitForReceipt,
    source: () => source,
    dispose: () => {
      try {
        page.off('response', onResponse);
      } catch (err) {
        // Page already closed; listeners die with it.
        void err;
      }
    },
  };
}