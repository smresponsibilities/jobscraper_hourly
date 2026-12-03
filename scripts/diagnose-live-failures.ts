import fs from 'node:fs';
import path from 'node:path';

interface RunHistoryRow {
  ts?: string;
  timestamp?: string;
  startedAt?: string;
  finishedAt?: string;
  ats?: string;
  provider?: string;
  lane?: string;
  company?: string;
  url?: string;
  status?: string;
  reason?: string;
  error?: string;
  phaseOfFailure?: string;
  lastVerifiedProgress?: string;
  fieldsFound?: number;
  fieldsFilled?: number;
  failureBundleDir?: string;
  failedActions?: Array<{ label?: string; fieldKey?: string; question?: string; reason?: string; error?: string }>;
}

const HISTORY_PATH = path.resolve(
  process.cwd(),
  process.env.RUN_HISTORY_PATH ?? 'state/autoapply/portal-review/run-history.jsonl'
);
const LIMIT = Number(process.env.DIAG_LIMIT ?? '100');

function bucketReason(row: RunHistoryRow): string {
  const blob = `${row.status ?? ''} ${row.reason ?? ''} ${row.error ?? ''} ${row.phaseOfFailure ?? ''}`.toLowerCase();
  if (/enospc|no space left/.test(blob)) return 'INFRA_DISK_FULL';
  if (/captcha|turnstile|challenge|cloudflare/.test(blob)) return 'CAPTCHA_OR_WAF';
  if (/login|sign.?in|password|verification|create.?account|bad_password/.test(blob)) return 'AUTH_OR_LOGIN';
  if (/circuit_break/.test(blob)) {
    if (/step_timeout_exceeded/.test(blob)) return 'CIRCUIT_BREAK_STEP_TIMEOUT';
    return 'CIRCUIT_BREAKER';
  }
  if (/timeout|timed out|exceeded/.test(blob)) return 'TIMEOUT_OR_STALL';
  if (/validation|required|field error|unfilled/.test(blob)) return 'VALIDATION_OR_UNFILLED';
  if (/closed|expired|no longer/.test(blob)) return 'JOB_CLOSED';
  if (/applied|submitted|ready/.test(blob)) return 'SUCCESS_OR_DRYRUN_READY';
  return `OTHER:${(row.status || 'unknown').slice(0, 32)}`;
}

function main(): void {
  if (!fs.existsSync(HISTORY_PATH)) {
    console.error(`Missing ${HISTORY_PATH}`);
    process.exit(1);
  }

  const lines = fs.readFileSync(HISTORY_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
  const recent: RunHistoryRow[] = [];
  for (const line of lines.slice(-LIMIT)) {
    try {
      recent.push(JSON.parse(line) as RunHistoryRow);
    } catch {
      // Skip partial line
    }
  }

  const byAtsBucket = new Map<string, number>();
  const byBucket = new Map<string, number>();
  const failedFieldCounts = new Map<string, number>();
  const lastProgressCounts = new Map<string, number>();

  for (const row of recent) {
    const ats = (row.ats || row.provider || row.lane || 'unknown').toLowerCase();
    const bucket = bucketReason(row);
    byBucket.set(bucket, (byBucket.get(bucket) ?? 0) + 1);
    const key = `${ats} :: ${bucket}`;
    byAtsBucket.set(key, (byAtsBucket.get(key) ?? 0) + 1);

    if (bucket !== 'SUCCESS_OR_DRYRUN_READY' && bucket !== 'JOB_CLOSED' && row.lastVerifiedProgress) {
      const pKey = `${ats} | ${bucket} | ${row.lastVerifiedProgress.slice(0, 70)}`;
      lastProgressCounts.set(pKey, (lastProgressCounts.get(pKey) ?? 0) + 1);
    }

    for (const act of row.failedActions ?? []) {
      const label = act.label || act.question || act.fieldKey || 'unknown';
      const fKey = `${ats} | ${label.slice(0, 60)} | ${act.reason || act.error || 'err'}`;
      failedFieldCounts.set(fKey, (failedFieldCounts.get(fKey) ?? 0) + 1);
    }
  }

  console.log(`\n=== Last ${recent.length} Live Daemon Runs — Failure Pareto ===`);
  console.table(
    [...byBucket.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([bucket, count]) => ({
        Bucket: bucket,
        Count: count,
        Share: `${((count / Math.max(1, recent.length)) * 100).toFixed(1)}%`,
      }))
  );

  console.log('\n=== Breakdown by ATS x Failure Bucket ===');
  console.table(
    [...byAtsBucket.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)
      .map(([k, count]) => {
        const [ats, bucket] = k.split(' :: ');
        return { ATS: ats, Bucket: bucket, Count: count };
      })
  );

  if (lastProgressCounts.size > 0) {
    console.log('\n=== Top 15 Last Verified Progress on Non-Success Runs ===');
    console.table(
      [...lastProgressCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([k, count]) => {
          const [ats, bucket, progress] = k.split(' | ');
          return { ATS: ats, Bucket: bucket, LastProgress: progress, Count: count };
        })
    );
  }

  if (failedFieldCounts.size > 0) {
    console.log('\n=== Top 15 Live Failed Widget/Field Actions ===');
    console.table(
      [...failedFieldCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([k, count]) => {
          const [ats, field, reason] = k.split(' | ');
          return { ATS: ats, Field: field, Reason: reason, Count: count };
        })
    );
  }
}

main();
