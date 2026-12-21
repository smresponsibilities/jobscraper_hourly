// Stub Q-02 dispatcher for tests/submit-100-wrapper.test.mjs (P3 batch-resume
// acceptance). The wrapper spawns: node --import tsx <this file> --job <id>.
// Env: STUB_MODE = ok|record|slow, STUB_RECORD = invocation ledger path,
// STUB_SLEEP_MS = delay before exit (slow mode).
const fs = require('node:fs');
const jobIdx = process.argv.indexOf('--job');
const jobId = jobIdx >= 0 ? process.argv[jobIdx + 1] : 'unknown';
const mode = process.env.STUB_MODE || 'ok';
const record = () => {
  if (process.env.STUB_RECORD) fs.appendFileSync(process.env.STUB_RECORD, JSON.stringify({ id: jobId, at: new Date().toISOString() }) + '\n');
};
const writeDecision = () => {
  if (mode === 'recaptcha_428') {
    fs.writeSync(1, `[Q02] runner outcome: paused_for_review (captcha_deferred:recaptcha_enterprise_428) in 1s\n`);
    fs.writeSync(1, `[Q02] decision=dispatched_unconfirmed sends=1 historyPreserved=true: recaptcha_enterprise_428\n`);
    return;
  }
  fs.writeSync(1, `[Q02] runner outcome: paused_for_review (Validation or field errors require review) in 1s\n`);
  fs.writeSync(1, `[Q02] FILL-ONLY validation pass complete (submit=false; nothing dispatched; shared row untouched): decision=pre_submit_blocked sends=1 historyPreserved=true: runner parked before any submit click (Validation or field errors require review); no dispatch happened, intent rolled back, row retryable\n`);
};
if (mode === 'slow') {
  setTimeout(() => {
    record();
    writeDecision();
    process.exit(0);
  }, Number(process.env.STUB_SLEEP_MS || 8000));
} else {
  record();
  writeDecision();
  process.exit(0);
}
