import { fastApiPreflightCheck, type FastApiPreflightOptions } from '../tiered-fetcher.js';

const CLOSED_BODY_RE =
  /(job\s+(?:is\s+)?no\s+longer\s+(?:available|open)|posting\s+(?:has\s+been\s+)?(?:closed|removed|filled)|this\s+position\s+has\s+been\s+filled|sorry,\s+we\s+couldn'?t\s+find|the\s+page\s+you\s+requested\s+does\s+not\s+exist|no\s+longer\s+accepting\s+applications|this\s+job\s+is\s+no\s+longer\s+open)/i;

export interface LivenessCheckResult {
  live: boolean;
  reason?: string;
  description?: string;
  title?: string;
  retry?: boolean;
  /** T6/P4: true when `reason` is an eligibility decision (experience gate,
   *  unsupported portal, board root) rather than a definitive closure. Such
   *  rows must never be written as skipped_closed. */
  policySkip?: boolean;
}

/** Definitive closures: the only dispositions that may set skipped_closed.
 *  Everything else a preflight `skipped` can mean is a policy skip. */
export type LivenessDisposition = 'definitive_closed' | 'policy_skip' | 'temporary_failure' | 'live';

const DEFINITIVE_CLOSED_REASONS = new Set(['job_closed', 'http_404', 'http_410', 'closed_posting_marker']);

export function classifyLivenessOutcome(status: string, reason: string | undefined): LivenessDisposition {
  const r = String(reason || '');
  if (status === 'retry') return 'temporary_failure';
  if (status === 'skipped') {
    return DEFINITIVE_CLOSED_REASONS.has(r) ? 'definitive_closed' : 'policy_skip';
  }
  if (status === 'not-live-check') return DEFINITIVE_CLOSED_REASONS.has(r) ? 'definitive_closed' : 'policy_skip';
  return 'live';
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
    const reason = preflight.reason || 'job_closed';
    // P4/T6: only a definitive closure is not-live. Policy skips (exceeds_max_experience,
    // unsupported_proprietary_portal, board_root_not_requisition, invalid_url) keep the
    // row out of the pool via their own disposition instead of a fake closure.
    if (classifyLivenessOutcome('skipped', reason) === 'definitive_closed') {
      return { live: false, reason, description: preflight.description, title: preflight.title };
    }
    return { live: true, reason, policySkip: true, description: preflight.description, title: preflight.title };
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
): Promise<{ live: T[]; closed: Array<{ job: T; reason: string }>; policySkipped: Array<{ job: T; reason: string }> }> {
  const live: T[] = [];
  const closed: Array<{ job: T; reason: string }> = [];
  const policySkipped: Array<{ job: T; reason: string }> = [];
  if (jobs.length === 0) return { live, closed, policySkipped };

  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < jobs.length) {
      const idx = cursor++;
      const job = jobs[idx];
      if (!job) break;
      try {
        const res = await checkFn(job.ats, job.url);
        if (res.policySkip) {
          // T6: eligibility decisions are their own disposition — never a closure.
          policySkipped.push({ job, reason: res.reason ?? 'policy_skip' });
        } else if (res.live) {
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
  return { live, closed, policySkipped };
}
