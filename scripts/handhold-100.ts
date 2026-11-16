process.env.AUTOAPPLY_DISABLE_HITL_POPUP = '1';
import { DatabaseSync } from 'node:sqlite';
import { AutoApplyRunner } from '../src/autoapply/runner.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';
import fs from 'node:fs';

interface JobResult {
  index: number;
  id: string;
  company: string;
  title: string;
  url: string;
  ats: string;
  status: string;
  reason: string;
  fieldsFound: number;
  fieldsFilled: number;
  unmappedQuestions: string[];
  failedActions: Array<{ question: string; error?: string; status: string }>;
  durationMs: number;
}

async function main() {
  const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite');
  const profile = loadProfile('state/autoapply/portal-review/candidate.json');
  const mailbox = mailboxFromEnvironment();

  console.log('Mailbox loaded:', mailbox ? 'YES (IMAP live)' : 'NO');

  // Interleave jobs across ATS providers to ensure balanced execution
  const techPattern = `AND (
    payload LIKE '%developer%'
    OR payload LIKE '%engineer%'
    OR payload LIKE '%data%'
    OR payload LIKE '%backend%'
    OR payload LIKE '%frontend%'
    OR payload LIKE '%software%'
    OR payload LIKE '%full stack%'
    OR payload LIKE '%cloud%'
    OR payload LIKE '%devops%'
  )`;

  // Bosch Job 11 specifically as the first target
  const boschRow = db.prepare(`SELECT id, payload FROM applications WHERE id = 'hunt_1794518710746_36od07'`).all() as any[];

  const ghRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%greenhouse.io%' ${techPattern} LIMIT 10`).all() as any[];
  const leverRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%lever.co%' ${techPattern} LIMIT 12`).all() as any[];
  const ashbyRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%ashbyhq.com%' ${techPattern} LIMIT 5`).all() as any[];
  const srRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%smartrecruiters.com%' AND id != 'hunt_1794518710746_36od07' ${techPattern} LIMIT 20`).all() as any[];
  const wdRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%myworkdayjobs.com%' ${techPattern} LIMIT 60`).all() as any[];

  // Interleave
  const rows: any[] = [];
  if (boschRow.length > 0) rows.push(boschRow[0]);

  const maxLen = Math.max(ghRows.length, leverRows.length, ashbyRows.length, srRows.length, wdRows.length);
  for (let i = 0; i < maxLen; i++) {
    if (ghRows[i]) rows.push(ghRows[i]);
    if (leverRows[i]) rows.push(leverRows[i]);
    if (ashbyRows[i]) rows.push(ashbyRows[i]);
    if (srRows[i]) rows.push(srRows[i]);
    if (wdRows[i]) rows.push(wdRows[i]);
    if (rows.length >= 100) break;
  }

  console.log(`Starting handhold execution of ${rows.length} relevant tech jobs (live submit mode)...\n`);

  const results: JobResult[] = [];
  const unmappedFrequency: Record<string, number> = {};
  const statusCounts: Record<string, number> = {};
  const reasonCounts: Record<string, number> = {};

  let totalFilledFields = 0;
  let totalObservedFields = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const p = JSON.parse(row.payload || '{}');
    const company = p.company || 'Unknown';
    const title = p.title || 'Unknown';
    const url = p.jobUrl;

    const startTime = Date.now();
    console.log(`\n========================================`);
    console.log(`[Job ${i + 1}/${rows.length}] [${company}] ${title}`);
    console.log(`URL: ${url}`);
    console.log(`========================================`);

    const runner = new AutoApplyRunner();
    try {
      const report = await runner.run({
        url,
        jobId: row.id,
        profile,
        mailbox,
        dryRun: false,
        submit: true, // LIVE SUBMISSION
        mode: 'stealth',
        timeoutMs: 300000,
        onPhase: (phase, step) => console.log(`  [Phase] ${phase} ${step ?? ''}`),
      });

      const durationMs = Date.now() - startTime;
      const unmapped = report.actions
        .filter(a => a.status === 'failed' && a.error === 'Required answer is missing')
        .map(a => String(a.question || ''));

      const failed = report.actions
        .filter(a => a.status === 'failed' || a.status === 'needs_review')
        .map(a => ({ question: String(a.question || ''), error: a.error, status: a.status }));

      for (const q of unmapped) {
        unmappedFrequency[q] = (unmappedFrequency[q] || 0) + 1;
      }

      statusCounts[report.status] = (statusCounts[report.status] || 0) + 1;
      const rKey = report.reason || 'none';
      reasonCounts[rKey] = (reasonCounts[rKey] || 0) + 1;

      totalFilledFields += report.fieldsFilled || 0;
      totalObservedFields += report.fieldsFound || 0;

      const res: JobResult = {
        index: i + 1,
        id: row.id,
        company,
        title,
        url,
        ats: report.ats,
        status: report.status,
        reason: String(report.reason || ''),
        fieldsFound: report.fieldsFound || 0,
        fieldsFilled: report.fieldsFilled || 0,
        unmappedQuestions: unmapped,
        failedActions: failed,
        durationMs,
      };
      results.push(res);

      console.log(`  -> Result: status=${report.status} | fieldsFilled=${report.fieldsFilled}/${report.fieldsFound} | unmapped=${unmapped.length} (${durationMs}ms)`);
      if (report.status === 'submitted') {
        try {
          db.prepare("UPDATE applications SET status = 'applied' WHERE id = ?").run(row.id);
          console.log(`  -> [DB] Job ${row.id} marked status='applied' in queue.sqlite!`);
        } catch (e: any) {
          console.error(`  -> [DB] Update failed: ${e.message}`);
        }
      }
      if (unmapped.length > 0) {
        console.log(`     Unmapped:`, unmapped);
      }
      if (report.reason && report.status !== 'submitted') {
        console.log(`     Reason: ${report.reason}`);
      }
    } catch (err: any) {
      console.log(`  -> Runner error: ${err.message}`);
      results.push({
        index: i + 1,
        id: row.id,
        company,
        title,
        url,
        ats: 'unknown',
        status: 'error',
        reason: err.message,
        fieldsFound: 0,
        fieldsFilled: 0,
        unmappedQuestions: [],
        failedActions: [],
        durationMs: Date.now() - startTime,
      });
    } finally {
      await runner.close().catch(() => {});
    }

    // Save checkpoint after EVERY job
    try {
      fs.writeFileSync(
        'state/autoapply/portal-review/handhold-100-results.json',
        JSON.stringify(
          {
            completed: i + 1,
            total: rows.length,
            totalObservedFields,
            totalFilledFields,
            statusCounts,
            reasonCounts,
            unmappedFrequency,
            results,
          },
          null,
          2
        ),
        'utf8'
      );
    } catch {}
  }

  console.log('\n========================================');
  console.log('HANDHOLD 100 BATCH COMPLETE');
  console.log('========================================');
  console.log(`Total Fields Observed: ${totalObservedFields}`);
  console.log(`Total Fields Filled: ${totalFilledFields}`);
  console.log('Statuses:', statusCounts);
  console.log('Top Reasons:', reasonCounts);
  console.log('Top Unmapped Questions:', Object.entries(unmappedFrequency).sort((a, b) => b[1] - a[1]));
}

main().catch(console.error);
