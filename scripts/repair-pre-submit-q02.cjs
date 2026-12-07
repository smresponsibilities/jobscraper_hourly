// scripts/repair-pre-submit-q02.cjs
// P6 data repair, 7 December 2026: six batch rows were recorded as
// `dispatched_unconfirmed` (q02_dispatch_unconfirmed) although their runner
// logs prove the run parked BEFORE any submit click — circuit break, validation
// park, or form-state divergence, with no [SUBMIT-CAPTURE] click and no HITL
// popup submit. A pre-submit failure is not an uncertain send: clear the
// marker so the rows re-enter the retryable pool. The six genuinely dispatched
// rows (capco, CLO Virtual Fashion, DeepIntent, Hevo Data, Hyde, Merkle
// Science) and MongoDB stay untouched. Guarded: only rows whose CURRENT
// payload still carries reason=q02_dispatch_unconfirmed and status != applied
// are modified; every action is appended to out/q02-pre-submit-repair.jsonl.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');

const ROWS = [
  { id: 'autoaply_1793704774905_87snbn', company: 'supplyhouse', evidence: 'submit100-row log: [CIRCUIT_BREAK:STEP_TIMEOUT_EXCEEDED] Step 1 exceeded 180000ms at 58 fields; no SUBMIT-CAPTURE click; outcome blocked_circuit_break' },
  { id: 'autoaply_1793709496153_r0wb3y', company: 'DoorDash India', evidence: 'submit100-row log: [DIVERGENCE] 6 controls aria-invalid before any interaction; parked as form-state divergence; no submit click' },
  { id: 'autoaply_1793710071279_3jdrkb', company: 'GitLab', evidence: 'submit100-row log: Invalid visible controls (required checkboxes); outcome paused_for_review (Validation or field errors require review); no submit click', guard: "json_extract(payload,'$.submissionPhase')='q02_dispatch_sent' AND json_extract(payload,'$.submissionAttempted')=1 AND status != 'applied' AND payload NOT LIKE '%\"receipt\"%'" },
  { id: 'autoaply_1793713064011_3hkwjw', company: 'Bjak', evidence: 'submit100-row log: Invalid visible controls (2 textareas); outcome paused_for_review (Validation or field errors require review); no submit click' },
  { id: 'autoaply_1793713813626_ytgidm', company: 'Lingaro', evidence: 'submit100-row log: two [FIELD_TIMEOUT] quarantines then Validation or field errors require review; no submit click' },
  { id: 'autoaply_1793708033712_mk6x0v', company: 'Inallmedia Llc', evidence: 'submit100-row log: Invalid visible control question_0 (Please fill out this field); outcome paused_for_review (Validation or field errors require review); no submit click' },
  { id: 'autoaply_1793713899650_1i302y', company: 'Metabase', evidence: 'submit100-row log (second-pass review, 2026-12-07): two card fields "Please fill out this field"; outcome paused_for_review (Validation or field errors require review) in 63.2s; no SUBMIT-CAPTURE click; no HITL popup' },
  { id: 'autoaply_1793716401032_ne0lub', company: 'Zimperium (req row 2)', evidence: 'submit100-row log (2026-12-07): frozen at phone fill from 20:42:04, no output 16 min, no click, no popup; attempt killed after the old shell-spawn wrapper detached; guard = phase guard (runner never reached submit)', guard: "json_extract(payload,'$.submissionPhase')='q02_dispatch_sent' AND json_extract(payload,'$.submissionAttempted')=1 AND status != 'applied' AND payload NOT LIKE '%\"receipt\"%'" },
  { id: 'autoaply_1793716402037_foy411', company: 'Zimperium (req row 3)', evidence: 'submit100-row log (2026-12-07): frozen ~37s after dispatch, no click, no popup; attempt killed; guard = phase guard (runner never reached submit)', guard: "json_extract(payload,'$.submissionPhase')='q02_dispatch_sent' AND json_extract(payload,'$.submissionAttempted')=1 AND status != 'applied' AND payload NOT LIKE '%\"receipt\"%'" },
];
const DB = 'state/autoapply/portal-review/queue.sqlite';
const LEDGER = 'out/q02-pre-submit-repair.jsonl';

function updateWithRetry(id, reason, guard) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const db = new DatabaseSync(DB);
      try {
        const where = guard || "status != 'applied' AND payload LIKE '%q02_dispatch_unconfirmed%'";
        return db.prepare(`UPDATE applications SET payload = json_set(payload, '$.submissionAttempted', json('false'), '$.submissionPhase', 'q02_pre_submit_blocked_repaired', '$.reason', ?) WHERE id = ? AND ${where}`).run(reason, id);
      } finally { db.close(); }
    } catch (err) {
      if (attempt < 5 && /locked|busy/i.test(err.message)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000); continue; }
      throw err;
    }
  }
}

for (const row of ROWS) {
  let record = { at: new Date().toISOString(), id: row.id, company: row.company, action: 'skipped', evidence: row.evidence };
  try {
    const db = new DatabaseSync(DB, { readOnly: true });
    let current;
    try {
      current = db.prepare('SELECT status, payload FROM applications WHERE id = ?').get(row.id);
    } finally { db.close(); }
    if (!current) record.action = 'row_missing';
    else if (current.status === 'applied') record.action = 'skipped_already_applied';
    else if (!current.payload.includes('q02_dispatch_unconfirmed') && !row.guard) record.action = 'skipped_marker_absent';
    else {
      const res = updateWithRetry(row.id, 'q02_pre_submit_repaired (runner never clicked submit; evidence in out/q02-pre-submit-repair.jsonl)', row.guard);
      record.action = res.changes === 1 ? 'repaired' : 'update_matched_zero_rows';
    }
  } catch (err) {
    record.action = 'error';
    record.error = String(err && err.message || err);
  }
  fs.appendFileSync(LEDGER, JSON.stringify(record) + '\n');
  console.log(`${record.action} ${row.id} (${row.company})`);
}
