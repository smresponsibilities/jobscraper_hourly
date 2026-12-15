import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BlockError, classifyFailure, classifyOkBody, headOf } from './block.js';
import { scraplingFetch, scraplingJson } from './scrapling.js';
import { Semaphore, globalHttpSemaphore } from './concurrency.js';
import { route, FallbackError } from './routing.js';

const run = promisify(execFile);

/**
 * Guarded date conversion, shared by every adapter that reads a date field an
 * ATS controls. Both shapes the APIs actually send can fail: a garbled string
 * and an out-of-range epoch number each make `new Date(...).toISOString()`
 * throw `RangeError: Invalid time value` rather than return something falsy,
 * and one bad value in one posting would make that whole board look dead for
 * the rest of the eviction clock. This lives here rather than in one adapter
 * because it is the single most-repeated correctness rule in the fetchers —
 * see the "recurring bug class" section of HANDOFF.md.
 */
export function safeIso(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Identify the bot honestly. Boards are far more tolerant of a named client. */
export const UA =
  'jobscraper-next/1.0 (personal job alert bot; +https://github.com/topics/job-scraper)';

/** A real browser's UA, for the curl-impersonation path below — the opposite
 * choice from `UA` above, deliberately: this path exists specifically to
 * pass as a real browser, not to self-identify as a bot. */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/**
 * Shells out to system `curl` instead of Node's `fetch`, for the rare board
 * behind Cloudflare-grade bot detection that fingerprints the TLS/HTTP2
 * handshake itself, not just headers — Node's OpenSSL-based fetch gets
 * rejected outright regardless of what headers you send, while curl's
 * handshake (via the system's own TLS library) passes. `curl` is
 * preinstalled on GitHub's runners, no new dependency.
 *
 * First proven necessary for Darwinbox, generalized here so a second
 * adapter hitting the same wall doesn't have to re-derive this from
 * scratch. If a future board's Cloudflare deployment gets strict enough
 * that even plain curl starts failing, the documented next step is
 * `curl-impersonate` (a curl build patched to match a specific browser's
 * *exact* TLS fingerprint, not just its headers) — not built speculatively
 * here, since no currently-tracked board has needed it.
 */
export async function curlJson<T>(
  url: string,
  options: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string } = {},
): Promise<T> {
  const { method = 'GET', headers = {}, body } = options;
  const args = ['-s', '--max-time', '30'];
  if (method === 'POST') args.push('-X', 'POST');
  for (const [key, value] of Object.entries({ 'User-Agent': BROWSER_UA, ...headers })) {
    args.push('-H', `${key}: ${value}`);
  }
  if (body !== undefined) args.push('-d', body);
  args.push(url);

  return globalHttpSemaphore.run(async () => {
    const { stdout } = await run('curl', args, { maxBuffer: 15 * 1024 * 1024 });
    return JSON.parse(stdout) as T;
  });
}

// Bound decompressed response bytes before allocating a JSON string.
export async function readBoundedResponse(res: Response, maxBytes = 15 * 1024 * 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error('Response exceeds byte limit: ' + maxBytes);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    reader.releaseLock();
  }
}

/** All direct HTTP adapter requests hold the shared permit until the decoded
 * response is drained or cancelled. The returned response is bounded and
 * preserves status, headers and final URL; adapters only consume text/JSON.
 * No permit is held during retry sleeps. */
export async function boundedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const caller = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  return globalHttpSemaphore.run(async () => {
    const timeout = AbortSignal.timeout(60_000);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    const upstream = await fetch(input, { ...init, signal });
    const text = await readBoundedResponse(upstream);
    const noBody = [204, 205, 304].includes(upstream.status);
    const response = new Response(noBody ? null : text, {
      status: upstream.status, statusText: upstream.statusText, headers: upstream.headers,
    });
    Object.defineProperties(response, {
      url: { value: upstream.url }, redirected: { value: upstream.redirected },
      type: { value: upstream.type },
    });
    return response;
  }, caller ?? undefined);
}

const RETRY_STATUS = new Set([429, 503]);
const MAX_ATTEMPTS = 3;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retries 429/503 with backoff, honouring `Retry-After` when the host sends it.
 *
 * Worth doing rather than letting the board fail: a 429 is not a broken board,
 * but `recordFailure` cannot tell the difference, so a burst of them starts the
 * DROP_AFTER_FAILING_DAYS clock on perfectly healthy companies. Whole Workday
 * pods were being rate-limited at once, so this would have quietly evicted them
 * three days later.
 */
export async function getJson<T>(url: string, init?: RequestInit & { adapter?: string }): Promise<T> {
  const method = (init?.method || 'GET') as 'GET' | 'POST';
  const headers = { 'user-agent': UA, accept: 'application/json', ...(init?.headers as Record<string, string> ?? {}) };
  const body = init?.body as string | undefined;

  return route({
    adapter: init?.adapter,
    method,
    isReadOnlyPost: method === 'POST',
    primaryName: 'scrapling',
    secondaryName: 'fetch',
    primary: async () => {
      return scraplingJson<T>(url, { method, headers, body, timeout: 30 });
    },
    secondary: async () => {
      let lastError: Error | undefined;

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        let res: Response;
        try {
          res = await boundedFetch(url, {
            ...init,
            headers,
            signal: AbortSignal.timeout(30_000),
          });
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          if (attempt === MAX_ATTEMPTS - 1) throw lastError;
          await sleep(1000 * 2 ** attempt);
          continue;
        }

        const text = await res.text();

        if (res.ok) {
          try {
            return JSON.parse(text) as T;
          } catch {
            const verdict = classifyOkBody(headOf(text));
            if (verdict) throw new BlockError(verdict, res.status, url);
            throw new Error(`unparseable 200 body for ${url}: ${text.slice(0, 120)}`);
          }
        }

        const verdict = classifyFailure(res.status, headOf(text));
        lastError = verdict ? new BlockError(verdict, res.status, url) : new Error(`${res.status} ${res.statusText} for ${url}`);
        if (!RETRY_STATUS.has(res.status) || attempt === MAX_ATTEMPTS - 1) throw lastError;

        const after = Number(res.headers.get('retry-after'));
        const backoff = Number.isFinite(after) && after > 0
          ? Math.min(after * 1000, 15_000)
          : 1000 * 2 ** attempt;
        await sleep(backoff);
      }

      throw lastError ?? new Error(`failed for ${url}`);
    }
  });
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

/** ATS descriptions arrive as escaped HTML. We only need plain text for regex. */
export function toPlainText(html: string): string {
  return html
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&[a-z]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Runs tasks grouped by rate-limit domain, each group with its own cap, all
 * groups in parallel.
 *
 * A single global cap is the wrong shape for this workload. 981 of 1,394 boards
 * are Greenhouse and share one API host, and 93 Workday boards share the wd5
 * pod — so a global cap of 9 could still land 9 simultaneous requests on wd5
 * and get every one of them 429'd, which is exactly what happened. Capping
 * per-host instead lets total throughput go *up* (many hosts at once) while
 * each individual host sees less pressure than before.
 *
 * `maxBuckets` bounds how many host groups run at once, and exists for one
 * caller: a full SuccessFactors import spans 1,289 distinct hostnames, so
 * without a ceiling the per-host cap alone would open ~1,300 concurrent XML
 * feeds, each with a 180-second timeout and a multi-megabyte body. The hourly
 * run passes nothing and keeps its old behaviour, where the board budget
 * already bounds the bucket count.
 */
export async function mapLimitByKey<T, R>(
  items: readonly T[],
  keyOf: (item: T) => string,
  limitFor: (key: string) => number,
  fn: (item: T) => Promise<R>,
  maxBuckets?: number,
  maxInFlight?: number,
): Promise<R[]> {
  const buckets = new Map<string, { item: T; index: number }[]>();
  items.forEach((item, index) => {
    const key = keyOf(item);
    const bucket = buckets.get(key);
    if (bucket) bucket.push({ item, index });
    else buckets.set(key, [{ item, index }]);
  });

  const results: R[] = new Array(items.length);
  const groups = [...buckets.entries()];
  const global = maxInFlight === undefined ? undefined : new Semaphore(maxInFlight);
  await mapLimit(groups, maxBuckets ?? groups.length, ([key, entries]) =>
    mapLimit(entries, limitFor(key), async ({ item, index }) => {
      results[index] = await (global ? global.run(() => fn(item)) : fn(item));
    }),
  );
  return results;
}

/** Run tasks with bounded concurrency so we never open 60 sockets at once. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

