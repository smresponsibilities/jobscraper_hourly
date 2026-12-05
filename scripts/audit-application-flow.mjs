import fs from 'node:fs';

const { results } = JSON.parse(fs.readFileSync(process.argv[2] ?? 'out/prove-100-report.json', 'utf8'));
if (!Array.isArray(results)) throw new Error('Expected a prove-100 report with results');
const jobs = new Map();
for (const row of results) {
  const key = row.job?.externalJobId || row.job?.url;
  if (!key) throw new Error('Missing job identity');
  const previous = jobs.get(key);
  // Keep a verified receipt across retries. Otherwise use the last reported attempt.
  if (!previous?.receiptVerified) jobs.set(key, row);
}
const groups = {};
for (const row of jobs.values()) {
  const group = groups[row.job.ats] ??= { jobs: 0, zeroFilled: 0, validationBlocked: 0, fullWithoutValidationBlock: 0, ready: 0, dispatchedUnconfirmed: 0, receipts: 0 };
  const blocked = row.validationErrors > 0 || /validation or field errors require review/i.test(row.reason);
  group.jobs++;
  group.zeroFilled += Number(row.fieldsFilled === 0);
  group.validationBlocked += Number(blocked);
  group.fullWithoutValidationBlock += Number(Boolean(row.fullyFilled && !blocked));
  group.ready += Number(Boolean(row.readyToSubmit));
  group.dispatchedUnconfirmed += Number(Boolean(row.submitAttempted && !row.receiptVerified));
  group.receipts += Number(Boolean(row.receiptVerified));
}
console.table(groups);
console.log('Counts overlap. Reconcile every unconfirmed dispatch before retry. Full field counts alone do not prove review or submission.');
