import { fastApiPreflightCheck, type FastApiPreflightOptions } from '../tiered-fetcher.js';

const CLOSED_BODY_RE =
  /(job\s+(?:is\s+)?no\s+longer\s+(?:available|open)|posting\s+(?:has\s+been\s+)?(?:closed|removed|filled)|this\s+position\s+has\s+been\s+filled|sorry,\s+we\s+couldn'?t\s+find|the\s+page\s+you\s+requested\s+does\s+not\s+exist|no\s+longer\s+accepting\s+applications|this\s+job\s+is\s+no\s+longer\s+open)/i;

export interface LivenessCheckResult {
  live: boolean;
  reason?: string;
  description?: string;
  title?: string;
  retry?: boolean;
}

/**
 * Checks whether a job URL is still live without launching Chromium.
 * Reuses fastApiPreflightCheck for JSON-backed ATS boards and falls back to a 5s HTML closed-marker probe.
 */
export async function checkJobUrlLiveness(
  ats: string,
  url: string,
  options: FastApiPreflightOptions = {}
): Promise<LivenessCheckResult> {
  const preflight = await fastApiPreflightCheck(url, options);
  if (preflight.status === 'skipped') {
    return {
      live: false,
      reason: preflight.reason || 'job_closed',
      description: preflight.description,
      title: preflight.title,
    };
  }
  if (preflight.status === 'retry') {
    return {
      live: true,
      retry: true,
      reason: preflight.reason,
    };
  }

  const lowerAts = (ats || '').toLowerCase();
  if (
    preflight.reason !== 'browser_verification_required' ||
    !['greenhouse', 'lever', 'ashby', 'breezy', 'workable', 'recruitee'].includes(lowerAts)
  ) {
    return {
      live: true,
      description: preflight.description,
      title: preflight.title,
    };
  }

  try {
    const fetchFn = (options.fetcher || fetch) as (
      input: string,
      init?: RequestInit
    ) => Promise<{ status: number; text?: () => Promise<string> }>;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 5_000);
    const res = await fetchFn(url, {
      redirect: 'follow',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    });
    if (res.status === 404 || res.status === 410) {
      return { live: false, reason: `http_${res.status}` };
    }
    const html = (await (typeof res.text === 'function' ? res.text() : Promise.resolve(''))).slice(0, 32_000);
    if (CLOSED_BODY_RE.test(html)) {
      return { live: false, reason: 'closed_posting_marker' };
    }
    return { live: true };
  } catch (err) {
    console.warn('[liveness-sweeper] probe fell back to open:', err instanceof Error ? err.message : String(err));
    return { live: true };
  }
}

/**
 * Concurrently sweeps queued job URLs with HTTP liveness checks before opening browsers.
 */
export async function sweepBatchLiveness<T extends { id: string | number; ats: string; url: string }>(
  jobs: T[],
  concurrency = 6,
  checkFn: (ats: string, url: string) => Promise<LivenessCheckResult> = checkJobUrlLiveness
): Promise<{ live: T[]; closed: Array<{ job: T; reason: string }> }> {
  const live: T[] = [];
  const closed: Array<{ job: T; reason: string }> = [];
  if (jobs.length === 0) return { live, closed };

  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < jobs.length) {
      const idx = cursor++;
      const job = jobs[idx];
      if (!job) break;
      try {
        const res = await checkFn(job.ats, job.url);
        if (res.live) {
          live.push(job);
        } else {
          closed.push({ job, reason: res.reason ?? 'closed' });
        }
      } catch (err) {
        console.warn('[liveness-sweeper] batch probe fell back to open:', err instanceof Error ? err.message : String(err));
        live.push(job);
      }
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, jobs.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { live, closed };
}
