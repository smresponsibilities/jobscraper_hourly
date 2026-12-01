import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const apply = process.argv.includes('--apply');
const dbPath = path.resolve('state/autoapply/portal-review/queue.sqlite');
const db = new DatabaseSync(dbPath, { open: true, readOnly: !apply });

const rows = db.prepare(`
  SELECT candidate_id, id, normalized_url, status, last_error, payload
  FROM applications
  WHERE normalized_url LIKE '%greenhouse%' AND status = 'paused_for_review'
`).all() as Array<{ candidate_id: string; id: string; normalized_url: string; status: string; last_error: string | null; payload: string }>;

const eligible = rows.filter(r => {
  try {
    const p = JSON.parse(r.payload || '{}');
    if (p.submissionAttempted === true || p.receiptVerified === true || p.submission?.attempted === true) return false;
    const filled = Number(p.fieldsFilled ?? p.report?.fieldsFilled ?? 0);
    if (filled !== 0) return false;
    const rk = String(p.reviewKind ?? p.report?.reviewKind ?? '');
    const rsn = String(p.reason ?? p.reviewReason ?? p.error ?? p.lastError ?? r.last_error ?? '');
    return rk === 'challenge' || /captcha/i.test(rsn);
  } catch {
    return false;
  }
});

console.log(`[REQUEUE-GH] Found ${eligible.length} safe zero-submit-attempt Greenhouse false-challenge row(s) (scanned ${rows.length}). Mode: ${apply ? 'APPLY' : 'DRY-RUN'}`);
for (const r of eligible.slice(0, 10)) {
  let title = '', company = '';
  try { const p = JSON.parse(r.payload); title = p.title || ''; company = p.company || ''; } catch {}
  console.log(`  - ${company} | ${title} | ${r.normalized_url}`);
}
if (eligible.length > 10) console.log(`  ... and ${eligible.length - 10} more`);

if (!apply) {
  console.log('[REQUEUE-GH] Dry-run complete. Re-run with --apply to move these rows back to queued.');
  process.exit(0);
}

db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000; BEGIN IMMEDIATE;');
try {
  const stmt = db.prepare(`
    UPDATE applications
    SET status = 'queued',
        last_error = NULL,
        payload = json_set(
          payload,
          '$.status', 'queued',
          '$.reviewKind', null,
          '$.reason', null,
          '$.reviewReason', null,
          '$.error', null,
          '$.lastError', null,
          '$.last_error', null,
          '$.requeuedReason', 'requeued_zero_submit_greenhouse_false_challenge'
        )
    WHERE candidate_id = ? AND id = ? AND status = 'paused_for_review'
  `);
  let updated = 0;
  for (const r of eligible) {
    const res = stmt.run(r.candidate_id, r.id);
    updated += Number(res.changes || 0);
  }
  db.exec('COMMIT;');
  console.log(`[REQUEUE-GH] SUCCESS: Safely requeued ${updated} Greenhouse row(s) to queued.`);
} catch (err) {
  db.exec('ROLLBACK;');
  throw err;
}
