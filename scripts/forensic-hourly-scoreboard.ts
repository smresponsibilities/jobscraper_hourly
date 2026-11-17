import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

interface RunEntry {
  jobId?: string;
  company?: string;
  provider?: string;
  lane?: string;
  status?: string;
  reason?: string;
  fieldsFilled?: number;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}

function classifyForensicBucket(reason: string): string {
  const r = String(reason || '').toLowerCase();
  if (!r || r === 'applied' || r === 'submitted' || /submission confirmation observed|application submitted/i.test(r)) return '0_APPLIED_SUCCESS';
  if (/previous submit may have reached|submit clicked/i.test(r)) return '1_AMBIGUOUS_DISPATCH';
  if (/timed out during form filling|timed out after \d+ms|job timed out or runner closed/i.test(r)) return '2_STEP_OR_FILL_TIMEOUT';
  if (/validation or field errors require review/i.test(r)) return '3_FORM_VALIDATION_ERROR';
  if (/browser operation timed out|browser operation failed/i.test(r)) return '4_BROWSER_OP_TIMEOUT';
  if (/login needs browser review|login needs mailbox/i.test(r)) return '5_AUTH_OR_LOGIN_BLOCKER';
  if (/captcha_deferred|solver_unreachable|turnstile|visual_grid/i.test(r)) return '6_CAPTCHA_DEFERRED';
  if (/next did not change the form/i.test(r)) return '7_WIZARD_NEXT_STALLED';
  if (/no application fields observed|no supported submit control/i.test(r)) return '8_ZERO_FIELDS_OR_NO_SUBMIT';
  if (/unconfirmed_form_disappearance|form unmounted/i.test(r)) return '9_UNCONFIRMED_DISAPPEARANCE';
  return '10_OTHER_OR_SKIPPED';
}

function main(): void {
  const dbPath = path.resolve('state/autoapply/portal-review/queue.sqlite');
  const db = new DatabaseSync(dbPath);
  const statusTotals = db.prepare('SELECT status, COUNT(*) as cnt FROM applications GROUP BY status').all();
  const currentParked = db.prepare("SELECT json_extract(payload, '$.reason') as r, COUNT(*) as c FROM applications WHERE status IN ('paused_for_review', 'failed') GROUP BY r ORDER BY c DESC").all() as Array<{ r: string; c: number }>;
  db.close();

  const beforeFile = path.resolve('state/autoapply/portal-review/forensic-baseline-before.json');
  const beforeData = fs.existsSync(beforeFile) ? JSON.parse(fs.readFileSync(beforeFile, 'utf8')) : { buckets: [] };

  const beforeByBucket: Record<string, number> = {};
  for (const row of beforeData.buckets || []) {
    const b = classifyForensicBucket(row.r || '');
    beforeByBucket[b] = (beforeByBucket[b] || 0) + Number(row.c || 0);
  }
  const afterByBucket: Record<string, number> = {};
  for (const row of currentParked) {
    const b = classifyForensicBucket(row.r || '');
    afterByBucket[b] = (afterByBucket[b] || 0) + Number(row.c || 0);
  }

  console.log('================================================================================');
  console.log('  1. SQLITE QUEUE SCOREBOARD & BEFORE vs. AFTER FORENSIC ERROR BUCKETS          ');
  console.log('================================================================================');
  console.log('QUEUE_STATUS_TOTALS:', JSON.stringify(statusTotals));
  const allBuckets = [
    '1_AMBIGUOUS_DISPATCH',
    '2_STEP_OR_FILL_TIMEOUT',
    '3_FORM_VALIDATION_ERROR',
    '4_BROWSER_OP_TIMEOUT',
    '5_AUTH_OR_LOGIN_BLOCKER',
    '6_CAPTCHA_DEFERRED',
    '7_WIZARD_NEXT_STALLED',
    '8_ZERO_FIELDS_OR_NO_SUBMIT',
    '9_UNCONFIRMED_DISAPPEARANCE',
  ];
  console.log('BUCKET                        | BEFORE PARKED/FAILED | CURRENT PARKED/FAILED | DELTA');
  console.log('------------------------------|----------------------|-----------------------|-------');
  for (const b of allBuckets) {
    const bef = beforeByBucket[b] || 0;
    const aft = afterByBucket[b] || 0;
    const delta = aft - bef;
    console.log(`${b.padEnd(29)} | ${String(bef).padStart(20)} | ${String(aft).padStart(21)} | ${(delta <= 0 ? '' : '+') + delta}`);
  }

  const histPath = path.resolve('state/autoapply/portal-review/run-history.jsonl');
  if (!fs.existsSync(histPath)) return;
  const lines = fs.readFileSync(histPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  const entries: RunEntry[] = lines.map(l => { try { return JSON.parse(l) as RunEntry; } catch { return {}; } });

  // Group last 24 hours hour-by-hour
  const byHour = new Map<string, { tried: number; applied: number; fieldsFilled: number; failed: number; paused: number; skipped: number; buckets: Record<string, number> }>();
  for (const e of entries.slice(-600)) {
    const ts = e.finishedAt || e.startedAt || '';
    if (!ts || ts.length < 13) continue;
    const hourKey = ts.slice(0, 13) + ':00Z';
    const row = byHour.get(hourKey) || { tried: 0, applied: 0, fieldsFilled: 0, failed: 0, paused: 0, skipped: 0, buckets: {} };
    row.tried++;
    row.fieldsFilled += Number(e.fieldsFilled || 0);
    if (e.status === 'applied' || e.status === 'submitted') row.applied++;
    else if (e.status === 'failed') row.failed++;
    else if (e.status === 'paused_for_review') row.paused++;
    else row.skipped++;
    const b = classifyForensicBucket(e.reason || '');
    row.buckets[b] = (row.buckets[b] || 0) + 1;
    byHour.set(hourKey, row);
  }

  console.log('\n================================================================================');
  console.log('  2. HOUR-BY-HOUR JOBS TRIED, FIELDS FILLED, APPLIED & BUCKET BREAKDOWN         ');
  console.log('================================================================================');
  console.log('HOUR (UTC)       | TRIED | APPLIED | FIELDS_FILLED | PAUSED | FAILED | TOP_OUTCOMES');
  console.log('-----------------|-------|---------|---------------|--------|--------|-------------');
  const sortedHours = [...byHour.keys()].sort().slice(-18);
  for (const h of sortedHours) {
    const r = byHour.get(h)!;
    const topB = Object.entries(r.buckets).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k.replace(/^\d+_/, '')}:${v}`).join(', ');
    console.log(`${h.padEnd(16)} | ${String(r.tried).padStart(5)} | ${String(r.applied).padStart(7)} | ${String(r.fieldsFilled).padStart(13)} | ${String(r.paused).padStart(6)} | ${String(r.failed).padStart(6)} | ${topB}`);
  }
}

main();
