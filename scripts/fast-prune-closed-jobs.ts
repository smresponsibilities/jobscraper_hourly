/**
 * Bulk Fast Pruner for Closed / Expired Jobs
 * Sweeps state/autoapply/portal-review/queue.sqlite and detects closed or
 * experience-gated jobs via fast public APIs (SmartRecruiters, Greenhouse, Lever, Ashby, Workday CXS)
 * WITHOUT launching Playwright or Chromium.
 */
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fastApiPreflightCheck } from '../src/autoapply/tiered-fetcher.js';

const execFileAsync = promisify(execFile);

const DB_PATH = 'state/autoapply/portal-review/queue.sqlite';
const CONCURRENCY = 25;

const customFetcher = async (url: string, init?: any) => {
  if (url.includes('/wday/cxs/')) {
    try {
      const { stdout } = await execFileAsync('curl.exe', ['-s', '-i', '--max-time', '8', url]);
      const statusMatch = /HTTP\/\S+\s+(\d+)/i.exec(stdout);
      const status = statusMatch && statusMatch[1] ? parseInt(statusMatch[1], 10) : 500;
      const parts = stdout.split(/\r?\n\r?\n/);
      const body = parts.slice(1).join('\n\n');
      return {
        status,
        ok: status >= 200 && status < 300,
        json: async () => {
          try { return JSON.parse(body); } catch { return {}; }
        }
      };
    } catch {
      return { status: 500, ok: false, json: async () => ({}) };
    }
  }
  return fetch(url, init);
};

interface JobRow {
  id: string;
  normalized_url: string;
  payload: string;
}

async function main() {
  console.log(`[PRUNER] Opening ${DB_PATH}...`);
  const db = new DatabaseSync(DB_PATH);

  const rows = db.prepare(
    "SELECT id, normalized_url, payload FROM applications WHERE status = 'queued'"
  ).all() as unknown as JobRow[];

  console.log(`[PRUNER] Found ${rows.length} queued jobs to preflight check...`);

  const updateStmt = db.prepare(`
    UPDATE applications 
    SET status = 'skipped', 
        last_error = ?,
        payload = json_set(payload, '$.skipReason', ?)
    WHERE id = ?
  `);

  let scanned = 0;
  let prunedClosed = 0;
  let prunedSenior = 0;
  let keptEligible = 0;

  const runJob = async (row: JobRow) => {
    try {
      const res = await fastApiPreflightCheck(row.normalized_url, {
        fetcher: customFetcher,
        timeoutMs: 8000,
      });

      scanned++;
      if (res.status === 'skipped') {
        const reason = res.reason || 'job_closed';
        if (reason === 'job_closed') prunedClosed++;
        else prunedSenior++;

        updateStmt.run(reason, reason, row.id);
        console.log(`[PRUNED] [${reason}] ${row.normalized_url}`);
      } else {
        keptEligible++;
      }
    } catch (err: any) {
      scanned++;
      keptEligible++;
    }

    if (scanned % 50 === 0 || scanned === rows.length) {
      console.log(`[PROGRESS] ${scanned}/${rows.length} checked | Pruned Closed: ${prunedClosed} | Pruned Senior: ${prunedSenior} | Eligible: ${keptEligible}`);
    }
  };

  // Run in concurrency pool
  const pool: Promise<void>[] = [];
  for (const row of rows) {
    const p = runJob(row).then(() => {
      pool.splice(pool.indexOf(p), 1);
    });
    pool.push(p);
    if (pool.length >= CONCURRENCY) {
      await Promise.race(pool);
    }
  }
  await Promise.all(pool);

  console.log(`\n========================================`);
  console.log(`[PRUNER FINISHED]`);
  console.log(`Total scanned: ${scanned}`);
  console.log(`Pruned Closed: ${prunedClosed}`);
  console.log(`Pruned Senior/Exceeds Experience: ${prunedSenior}`);
  console.log(`Total Pruned: ${prunedClosed + prunedSenior}`);
  console.log(`Remaining Eligible in Queue: ${keptEligible}`);
  console.log(`========================================\n`);
}

main().catch(console.error);
