process.env.AUTOAPPLY_DISABLE_HITL_POPUP = '1';
import { AutoApplyRunner } from '../src/autoapply/runner.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

async function main() {
  const profile = loadProfile('state/autoapply/portal-review/candidate.json');
  const mailbox = mailboxFromEnvironment();
  const runner = new AutoApplyRunner();

  const jobId = 'hunt_1794518710746_36od07';
  const url = 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364';

  try {
    const report = await runner.run({
      url,
      jobId,
      profile,
      mailbox,
      dryRun: false,
      submit: true, // LIVE SUBMISSION
      keepOpen: false,
      mode: 'stealth',
      timeoutMs: 360000,
      onPhase: (phase, step) => console.log(`[PHASE] ${phase} ${step ?? ''}`),
    });

    console.log('\n--- REPORT SUMMARY ---');
    console.log('Status:', report.status);
    console.log('Reason:', report.reason);
    console.log('Fields Found:', report.fieldsFound);
    console.log('Fields Filled:', report.fieldsFilled);
    console.log('Unmapped Fields:', report.unmappedFields);
    console.log('\n--- DETAILED REPORT ACTIONS ---');
    for (const a of report.actions) {
      console.log(`Action: status=${a.status} sel=${a.selector} tag=${a.elementTag} q="${a.question}" val="${a.value}" err=${a.error}`);
    }

    if (report.status === 'submitted') {
      try {
        const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite');
        db.prepare("UPDATE applications SET status = 'applied' WHERE id = ?").run(jobId);
        db.close();
        console.log(`[DB] Updated job ${jobId} to status='applied'`);
      } catch (e: any) {
        console.error('[DB] Failed to update queue status:', e.message);
      }
    }
  } finally {
    await runner.close().catch(() => {});
  }
}

main().catch(console.error);
