import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Retry only current failed attempts with no submission evidence. */
export function requeueKilledRuns(
  stateDir = path.resolve('state/autoapply/portal-review')
): { requeuedCount: number; jobIds: string[] } {
  const historyPath = path.join(stateDir, 'run-history.jsonl');
  const dbPath = path.join(stateDir, 'queue.sqlite');
  if (!fs.existsSync(historyPath) || !fs.existsSync(dbPath)) return { requeuedCount: 0, jobIds: [] };

  const latest = new Map<string, Record<string, any>>();
  for (const line of fs.readFileSync(historyPath, 'utf8').trim().split('\n').filter(Boolean).slice(-40)) {
    try {
      const attempt = JSON.parse(line);
      if (typeof attempt?.jobId === 'string' && attempt.jobId) latest.set(attempt.jobId, attempt);
    } catch { /* Malformed history cannot authorize a retry. */ }
  }

  const db = new DatabaseSync(dbPath);
  const jobIds: string[] = [];
  try {
    db.exec('PRAGMA busy_timeout=15000;');
    // Without the event ledger, absence of submit evidence cannot be established.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='application_events'").get()) {
      return { requeuedCount: 0, jobIds };
    }
    const update = db.prepare(`
      UPDATE applications
      SET status='queued', payload=json_set(json_remove(payload, '$.error', '$.reason'),
        '$.status', 'queued', '$.retryCount', ?), owner=NULL, expires=NULL
      WHERE candidate_id=? AND id=? AND status='failed' AND payload=?
        AND NOT EXISTS (
          SELECT 1 FROM application_events e
          WHERE e.candidate_id=applications.candidate_id AND e.job_id=applications.id
            AND e.phase IN ('submit_clicked', 'submit_dispatched', 'submit_confirmed')
        )
    `);
    for (const [id, attempt] of latest) {
      if (attempt.status !== 'failed' || attempt.receiptVerified || attempt.receipt || attempt.submissionAttempted ||
          !/timed out|runner closed/i.test(String(attempt.reason || attempt.error || '')) ||
          !/greenhouse|smartrecruiters|workday|ashby|lever/i.test(String(attempt.provider || attempt.lane || attempt.url || ''))) continue;
      const rows = db.prepare("SELECT candidate_id,status,payload FROM applications WHERE id=?").all(id) as { candidate_id: string; status: string; payload: string }[];
      // History has no candidate id: never guess which candidate owns a shared id.
      if (rows.length !== 1 || rows[0]!.status !== 'failed') continue;
      const row = rows[0]!;
      let payload: any;
      try { payload = JSON.parse(row.payload); } catch { continue; }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
      const retries = Number(payload.retryCount ?? payload.retry_count ?? 0);
      if (!Number.isInteger(retries) || retries < 0 || retries >= 3 || payload.receipt || payload.receiptVerified ||
          payload.submissionAttempted || ['clicked', 'dispatched', 'confirmed'].includes(payload.submission?.phase) ||
          payload.reasonCode === 'AMBIGUOUS_DISPATCH' || payload.reviewKind === 'receipt' ||
          /verify.*receipt|ambiguous.*dispatch|submit.*interrupted/i.test(String(payload.reason || payload.error || ''))) continue;
      if (update.run(retries + 1, row.candidate_id, id, row.payload).changes > 0) jobIds.push(id);
    }
  } finally {
    db.close();
  }
  // Applied-only registry entries and cumulative attempt counters must survive retries.
  console.log(`[REQUEUE_KILLED] Requeued ${jobIds.length} failed jobs without submission evidence.`);
  return { requeuedCount: jobIds.length, jobIds };
}

if (process.argv[1] && process.argv[1].endsWith('requeue-killed-runs.ts')) {
  requeueKilledRuns();
}
