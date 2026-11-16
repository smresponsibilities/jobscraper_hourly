import { createHash } from 'node:crypto';
import type { BrowserContext, Page, Request, Response } from 'patchright';
import type { BotRunReport } from './types.js';
import { submissionConfirmation, terminalProvider, type SubmissionExchange } from './network-proof.js';

export const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** Observe only this application's pages. Other parked jobs share the context. */
export function observeSubmission(context: BrowserContext, pages: Set<Page>, report: BotRunReport, persist: () => void) {
  const requests = new Map<Request, NonNullable<BotRunReport['submission']>['requests'][number] & { payloadBase64?: string }>();
  const pending = new Set<Promise<void>>();
  const exchanges: SubmissionExchange[] = [];
  let clientError = false;
  const onPageError = () => { clientError = true; };
  for (const page of pages) page.on('pageerror', onPageError);
  const belongs = (request: Request) => { try { return pages.has(request.frame().page()); } catch { return false; } };
  const onRequest = (request: Request) => {
    if (!report.submission || report.submission.phase === 'prepared' || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) || !belongs(request)) return;
    // Telemetry cannot establish that an application payload was dispatched.
    if (/analytics|telemetry|\/collect(?:\?|$)|sentry|datadog|segment/i.test(request.url())) return;
    const postData = request.postDataBuffer() || Buffer.alloc(0);
    const payloadBase64 = postData.toString('base64');
    const record = { url: request.url().split('#')[0]!, method: request.method(), dispatchedAt: new Date().toISOString(), payloadHash: sha256(postData), payloadBase64 };
    requests.set(request, record);
    report.submission.requests.push(record);
    report.submission.phase = 'dispatched';
    persist();
  };
  const onResponse = (response: Response) => {
    const record = requests.get(response.request());
    if (!record) return;
    const task = (async () => {
      record.status = response.status();
      const headers = await response.allHeaders();
      record.headersHash = sha256(JSON.stringify(headers));
      const body = await response.body().catch(() => undefined);
      if (body) record.responseHash = sha256(body);
      if (terminalProvider(record.url)) {
        const payloadBase64 = record.payloadBase64 || response.request().postDataBuffer()?.toString('base64') || '';
        const exchange: SubmissionExchange = { request: { url: record.url, method: record.method, payloadHash: record.payloadHash, payloadBase64 }, response: { url: response.url(), status: response.status(), headers, bodyBase64: body?.toString('base64') || '', bodyAvailable: !!body } };
        exchanges.push(exchange);
        const confirmation = submissionConfirmation(exchange);
        if (confirmation) report.receipt = { url: response.url(), text: 'Employer submission API confirmed application', verifiedAt: new Date().toISOString(), selector: 'network:submission-response', applicationId: confirmation.applicationId, ...(confirmation.existing ? { existing: true } : {}) };
      }
      persist();
    })().catch(() => {}).finally(() => pending.delete(task));
    pending.add(task);
  };
  context.on('request', onRequest);
  context.on('response', onResponse);
  return { exchanges, clientError: () => clientError, drain: async () => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([Promise.allSettled([...pending]), new Promise(resolve => { timeout = setTimeout(resolve, 5000); })]); }
    finally { clearTimeout(timeout); }
  }, close: () => { context.off('request', onRequest); context.off('response', onResponse); for (const page of pages) page.off('pageerror', onPageError); } };
}

export interface SubmitClickVerification {
  networkPostDispatched: boolean;
  rejectedByClientOr4xx: boolean;
  confirmedByServer2xx: boolean;
  safeToRetryImmediately: boolean;
  reason: string;
}

export async function classifyPostSubmitClickState(
  pageOrFrame: { evaluate: <R>(fn: () => R) => Promise<R> },
  exchangesSinceClick: Array<{ method?: string; url: string; status: number; responseBody?: unknown }>
): Promise<SubmitClickVerification> {
  const submitExchanges = exchangesSinceClick.filter((ex) =>
    /POST|PUT|PATCH/i.test(ex.method || 'POST') &&
    !/telemetry|analytics|sentry|datadog|segment|cloudflare|challenge/i.test(ex.url)
  );
  const has2xxMutation = submitExchanges.some((ex) => {
    if (ex.status < 200 || ex.status >= 400) return false;
    const body = String(ex.responseBody || '');
    if (/^\s*\{.*"errors"\s*:\s*\[/s.test(body) && !/"applicationId"|"submitApplicationForm"\s*:\s*\{\s*"id"/i.test(body)) {
      return false;
    }
    return true;
  });
  const hasVisibleDomValidationError = await pageOrFrame
    .evaluate(() => {
      const invalidInputs = document.querySelectorAll(
        '[aria-invalid="true"], input:invalid, select:invalid, textarea:invalid, [data-automation-id="errorMessage"], .field-error, .error-message, [class*="fieldError" i], [role="alert"]'
      );
      for (const el of Array.from(invalidInputs)) {
        const htmlEl = el as HTMLElement;
        if (htmlEl.offsetParent !== null && (htmlEl.innerText || htmlEl.getAttribute('aria-label') || '').trim().length > 0) {
          return true;
        }
      }
      return false;
    })
    .catch(() => false);

  if (submitExchanges.length === 0) {
    return {
      networkPostDispatched: false,
      rejectedByClientOr4xx: hasVisibleDomValidationError,
      confirmedByServer2xx: false,
      safeToRetryImmediately: hasVisibleDomValidationError,
      reason: hasVisibleDomValidationError ? 'submit_blocked_by_client_validation_no_network_post' : 'no_exchanges_captured',
    };
  }
  if (!has2xxMutation && hasVisibleDomValidationError) {
    return {
      networkPostDispatched: true,
      rejectedByClientOr4xx: true,
      confirmedByServer2xx: false,
      safeToRetryImmediately: true,
      reason: 'submit_rejected_by_server_4xx_or_graphql_validation_error',
    };
  }
  return {
    networkPostDispatched: true,
    rejectedByClientOr4xx: false,
    confirmedByServer2xx: has2xxMutation,
    safeToRetryImmediately: false,
    reason: has2xxMutation ? 'submit_2xx_observed' : 'submit_ambiguous_network_state',
  };
}
