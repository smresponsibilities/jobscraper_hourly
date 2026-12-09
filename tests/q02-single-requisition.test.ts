// tests/q02-single-requisition.test.ts
// T4 / Q-02 fixture matrix with a fake dispatch counter. Run:
//   node --import tsx --test tests/q02-single-requisition.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { runSingleRequisition } from '../scripts/lib/q02-single-requisition.js';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'q02-'));
}

function makeDb(root: string): string {
  const dbPath = path.join(root, 'queue.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE applications (id TEXT PRIMARY KEY, normalized_url TEXT, status TEXT, payload TEXT, owner TEXT)');
  db.close();
  return dbPath;
}

function insertRow(dbPath: string, id: string, status: string, payload: Record<string, unknown>): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('INSERT INTO applications (id, normalized_url, status, payload) VALUES (?, ?, ?, ?)')
      .run(id, `https://jobs.lever.co/exampleco/${id}`, status, JSON.stringify(payload));
  } finally {
    db.close();
  }
}

function readRow(dbPath: string, id: string): { status: string; payload: Record<string, unknown> } {
  const db = new DatabaseSync(dbPath, { readOnly: true });

  try {
    const row = db.prepare('SELECT status, payload FROM applications WHERE id = ?').get(id) as { status: string; payload: string };
    return { status: row.status, payload: JSON.parse(row.payload) };
  } finally {
    db.close();
  }
}

test('T4: stale ready row, uncertain dispatch and unapproved attestation all send zero', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    const registry = path.join(root, 'attempted-job-ids.json');
    fs.writeFileSync(registry, '{"jobIds":{"old":{"status":"applied"}},"normalizedUrls":{},"updatedAt":"x"}', 'utf8');
    insertRow(dbPath, 'stale-row', 'queued', { company: 'StaleCo' });

    const stale = await runSingleRequisition(
      { jobId: 'stale-row', url: 'https://jobs.lever.co/exampleco/stale-row' },
      { dbPath, dispatch: async () => { throw new Error('must not dispatch'); }, readyObservedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(), attemptedRegistryPath: registry }
    );
    assert.equal(stale.decision, 'skipped_stale');
    assert.equal(stale.sends, 0);

    const missing = await runSingleRequisition(
      { jobId: 'ghost-row', url: 'https://jobs.lever.co/exampleco/ghost-row' },
      { dbPath, dispatch: async () => { throw new Error('must not dispatch'); }, attemptedRegistryPath: registry }
    );
    assert.equal(missing.decision, 'skipped_row_missing');
    assert.equal(missing.sends, 0);

    insertRow(dbPath, 'uncertain-row', 'paused_for_review', { submissionAttempted: true, reason: 'submit clicked; no receipt observed' });
    const uncertain = await runSingleRequisition(
      { jobId: 'uncertain-row', url: 'https://jobs.lever.co/exampleco/uncertain-row' },
      { dbPath, dispatch: async () => { throw new Error('must not dispatch'); }, attemptedRegistryPath: registry }
    );
    assert.equal(uncertain.decision, 'skipped_uncertain_dispatch');
    assert.equal(uncertain.sends, 0);

    insertRow(dbPath, 'attest-row', 'queued', { requiresAttestation: true });
    const attest = await runSingleRequisition(
      { jobId: 'attest-row', url: 'https://jobs.lever.co/exampleco/attest-row' },
      { dbPath, dispatch: async () => { throw new Error('must not dispatch'); }, requiresAttestation: true, attestationApproved: false, attemptedRegistryPath: registry }
    );
    assert.equal(attest.decision, 'skipped_unapproved_attestation');
    assert.equal(attest.sends, 0);

    for (const decision of [stale, missing, uncertain, attest]) assert.equal(decision.historyUnchanged, true, 'attempt history must be preserved on every zero-send path');
    assert.equal(fs.readFileSync(registry, 'utf8'), '{"jobIds":{"old":{"status":"applied"}},"normalizedUrls":{},"updatedAt":"x"}');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T4: valid fresh row dispatches exactly once with confirmation; repeat cannot send again', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'fresh-row', 'queued', { company: 'FreshCo' });
    let sends = 0;
    const outcome = await runSingleRequisition(
      { jobId: 'fresh-row', url: 'https://jobs.lever.co/exampleco/fresh-row' },
      { dbPath, dispatch: async () => { sends++; return { receipt: { url: 'https://example.test/confirmation', verifiedAt: new Date().toISOString() } }; } }
    );
    assert.equal(outcome.decision, 'dispatched_confirmed');
    assert.equal(outcome.sends, 1);
    assert.equal(sends, 1);
    const row = readRow(dbPath, 'fresh-row');
    assert.equal(row.status, 'applied');
    assert.ok(row.payload.receipt);

    const repeat = await runSingleRequisition(
      { jobId: 'fresh-row', url: 'https://jobs.lever.co/exampleco/fresh-row' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null }; } }
    );
    assert.equal(repeat.decision, 'skipped_already_applied');
    assert.equal(repeat.sends, 0);
    assert.equal(sends, 1, 'repeated confirmation must never re-send');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T4: unconfirmed dispatch stays non-applied and blocks a second send', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'unconf-row', 'queued', { company: 'UnconfCo' });
    let sends = 0;
    const first = await runSingleRequisition(
      { jobId: 'unconf-row', url: 'https://jobs.lever.co/exampleco/unconf-row' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null }; } }
    );
    assert.equal(first.decision, 'dispatched_unconfirmed');
    assert.equal(first.sends, 1);
    const row = readRow(dbPath, 'unconf-row');
    assert.equal(row.status, 'queued', 'no employer confirmation means no applied status');
    assert.equal(row.payload.submissionAttempted, true, 'dispatch intent is persisted');

    const second = await runSingleRequisition(
      { jobId: 'unconf-row', url: 'https://jobs.lever.co/exampleco/unconf-row' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null }; } }
    );
    assert.equal(second.decision, 'skipped_uncertain_dispatch');
    assert.equal(second.sends, 0);
    assert.equal(sends, 1, 'uncertain dispatch must never auto-retry');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P6: a run that parks BEFORE any submit click is pre_submit_blocked, not an uncertain send', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'circuit-row', 'queued', { company: 'SupplyHouse' });
    let sends = 0;
    const first = await runSingleRequisition(
      { jobId: 'circuit-row', url: 'https://boards.greenhouse.io/exampleco/jobs/1' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null, submissionAttempted: false, status: 'blocked_circuit_break', reason: '[CIRCUIT_BREAK:STEP_TIMEOUT_EXCEEDED] Step 1 exceeded 180000ms at 58 fields.' }; } }
    );
    assert.equal(first.decision, 'pre_submit_blocked');
    assert.equal(first.sends, 1, 'the runner executed once');
    assert.equal(sends, 1, 'zero employer sends (fake dispatcher counted)');
    const row = readRow(dbPath, 'circuit-row');
    assert.equal(row.status, 'queued', 'row stays non-applied');
    assert.equal(row.payload.submissionAttempted, false, 'dispatch intent rolled back — no send happened');
    assert.equal(row.payload.submissionPhase, 'q02_pre_submit_blocked');
    assert.notEqual(row.payload.reason, 'q02_dispatch_unconfirmed', 'no uncertain marker on a pre-submit failure');

    // The row is retryable: the next run may dispatch (the underlying fill
    // defect is what must be fixed, not blocked by a false uncertain marker).
    const second = await runSingleRequisition(
      { jobId: 'circuit-row', url: 'https://boards.greenhouse.io/exampleco/jobs/1' },
      { dbPath, dispatch: async () => { sends++; return { receipt: { url: 'https://example.test/ok', verifiedAt: new Date().toISOString() } }; } }
    );
    assert.equal(second.decision, 'dispatched_confirmed');
    assert.equal(sends, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P6: phantom click (submissionAttempted with zero network requests) rolls back and retries', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'phantom-row', 'queued', { company: 'Teachforall' });
    let sends = 0;
    const first = await runSingleRequisition(
      { jobId: 'phantom-row', url: 'https://boards.greenhouse.io/exampleco/jobs/2' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null, submissionAttempted: true, networkDispatchCount: 0, status: 'submitted', reason: '' }; } }
    );
    assert.equal(first.decision, 'pre_submit_blocked', 'a click with zero network requests never dispatched — not an uncertain send');
    assert.equal(first.sends, 1, 'the runner executed once');
    const row = readRow(dbPath, 'phantom-row');
    assert.equal(row.status, 'queued', 'row stays non-applied');
    assert.equal(row.payload.submissionAttempted, false, 'intent rolled back — nothing left the page');
    assert.equal(row.payload.submissionPhase, 'q02_pre_submit_phantom_click');
    assert.equal(row.payload.reason, 'q02_phantom_click_zero_network_requests');

    const second = await runSingleRequisition(
      { jobId: 'phantom-row', url: 'https://boards.greenhouse.io/exampleco/jobs/2' },
      { dbPath, dispatch: async () => { sends++; return { receipt: { url: 'https://example.test/ok', verifiedAt: new Date().toISOString() } }; } }
    );
    assert.equal(second.decision, 'dispatched_confirmed', 'the row is retryable — healed fields get another attempt');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P6: a real send with captured requests but no receipt stays uncertain (phantom rule must not swallow it)', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'real-send-row', 'queued', { company: 'RealSendCo' });
    const first = await runSingleRequisition(
      { jobId: 'real-send-row', url: 'https://jobs.lever.co/exampleco/real-send-row' },
      { dbPath, dispatch: async () => ({ receipt: null, submissionAttempted: true, networkDispatchCount: 2, status: 'submitted', reason: '' }) }
    );
    assert.equal(first.decision, 'dispatched_unconfirmed', 'captured POSTs + no receipt = ambiguous send, T1 marker stays');
    const row = readRow(dbPath, 'real-send-row');
    assert.equal(row.payload.submissionAttempted, true, 'intent NOT rolled back for a real send');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P6: validation-park outcome without a click is pre_submit_blocked; captcha-deferred stays uncertain', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'valid-row', 'queued', { company: 'ValidationCo' });
    const validation = await runSingleRequisition(
      { jobId: 'valid-row', url: 'https://jobs.lever.co/exampleco/valid-row' },
      { dbPath, dispatch: async () => ({ receipt: null, submissionAttempted: false, status: 'paused_for_review', reason: 'Validation or field errors require review' }) }
    );
    assert.equal(validation.decision, 'pre_submit_blocked', 'validation park without a click never dispatched');
    assert.equal(readRow(dbPath, 'valid-row').payload.submissionAttempted, false);

    insertRow(dbPath, 'captcha-row', 'queued', { company: 'CaptchaCo' });
    const captcha = await runSingleRequisition(
      { jobId: 'captcha-row', url: 'https://jobs.lever.co/exampleco/captcha-row' },
      { dbPath, dispatch: async () => ({ receipt: null, submissionAttempted: false, hitlPopupOpened: true, networkDispatchCount: 0, status: 'paused_for_review', reason: 'captcha_deferred:solver_unreachable' }) }
    );
    assert.equal(captcha.decision, 'dispatched_unconfirmed', 'captcha-deferred WITH a popup is ambiguous (the popup may have submitted)');
    assert.equal(readRow(dbPath, 'captcha-row').payload.submissionAttempted, true, 'intent marker stays for reconciliation');
    const repeat = await runSingleRequisition(
      { jobId: 'captcha-row', url: 'https://jobs.lever.co/exampleco/captcha-row' },
      { dbPath, dispatch: async () => { throw new Error('must not dispatch'); } }
    );
    assert.equal(repeat.decision, 'skipped_uncertain_dispatch');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P6: captcha deferred with NO popup, no click, zero requests is pre_submit_blocked (workday entry fast-exit class)', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'wd-challenge-row', 'queued', { company: 'Ncr' });
    let sends = 0;
    const first = await runSingleRequisition(
      { jobId: 'wd-challenge-row', url: 'https://ncr.myworkdayjobs.com/exampleco/job/1' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null, submissionAttempted: false, hitlPopupOpened: false, networkDispatchCount: 0, status: 'paused_for_review', reason: 'CAPTCHA needs browser review' }; } }
    );
    assert.equal(first.decision, 'pre_submit_blocked', 'entry fast-exit with no popup and zero requests never dispatched');
    const row = readRow(dbPath, 'wd-challenge-row');
    assert.equal(row.payload.submissionAttempted, false, 'intent rolled back');
    assert.equal(row.payload.submissionPhase, 'q02_pre_submit_captcha_deferred');
    const second = await runSingleRequisition(
      { jobId: 'wd-challenge-row', url: 'https://ncr.myworkdayjobs.com/exampleco/job/1' },
      { dbPath, dispatch: async () => { sends++; return { receipt: { url: 'https://example.test/ok', verifiedAt: new Date().toISOString() } }; } }
    );
    assert.equal(second.decision, 'dispatched_confirmed', 'row is retryable');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P6: a submit click without a receipt is uncertain; an unknown outcome stays uncertain (fail-safe)', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'clicked-row', 'queued', { company: 'ClickCo' });
    let sends = 0;
    const clicked = await runSingleRequisition(
      { jobId: 'clicked-row', url: 'https://boards.greenhouse.io/exampleco/jobs/2' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null, submissionAttempted: true, status: 'paused_for_review', reason: 'Submit clicked; validation or client error observed. Verify the outcome before retrying.' }; } }
    );
    assert.equal(clicked.decision, 'dispatched_unconfirmed');
    assert.equal(readRow(dbPath, 'clicked-row').payload.submissionAttempted, true, 'uncertain dispatch keeps its intent marker');
    const repeat = await runSingleRequisition(
      { jobId: 'clicked-row', url: 'https://boards.greenhouse.io/exampleco/jobs/2' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null }; } }
    );
    assert.equal(repeat.decision, 'skipped_uncertain_dispatch', 'a second wrapper cannot re-send an uncertain dispatch');
    assert.equal(sends, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T4/ATS-10: a fill-only (persistIntent:false) run leaves the shared row untouched', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'fillonly-row', 'queued', { company: 'FillCo' });
    let sends = 0;
    const outcome = await runSingleRequisition(
      { jobId: 'fillonly-row', url: 'https://jobs.lever.co/exampleco/fillonly-row' },
      { dbPath, persistIntent: false, dispatch: async () => { sends++; return { receipt: null }; } }
    );
    assert.equal(outcome.decision, 'dispatched_unconfirmed');
    assert.equal(outcome.sends, 1, 'the runner still executed exactly once');
    assert.equal(outcome.validationOnly, true, 'the outcome is labelled validation-only, not a dispatch');
    const row = readRow(dbPath, 'fillonly-row');
    assert.equal(row.status, 'queued');
    assert.equal(row.payload.submissionAttempted, undefined, 'no dispatch intent may be written by a fill-only pass');
    assert.equal(row.payload.submissionPhase, undefined);
    assert.equal(row.payload.reason, undefined, 'no unconfirmed marker on a validation-only run');
    // The row must remain fully evaluable: a repeat run is not blocked.
    const repeat = await runSingleRequisition(
      { jobId: 'fillonly-row', url: 'https://jobs.lever.co/exampleco/fillonly-row' },
      { dbPath, persistIntent: false, dispatch: async () => { sends++; return { receipt: null }; } }
    );
    assert.equal(repeat.decision, 'dispatched_unconfirmed');
    assert.equal(repeat.sends, 1);
    assert.equal(sends, 2, 'fill-only passes are repeatable by design (no dispatch happened)');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P6: an unrelated HTTP 200 without employer confirmation records zero receipts and never marks applied', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath, 'http200-row', 'queued', { company: 'Http200Co' });
    let sends = 0;
    // The dispatch POST completed with HTTP 200 (network success), but the
    // response carried no employer confirmation — an unrelated 200 is not a
    // receipt. Zero receipts must be counted and the row must stay non-applied.
    const outcome = await runSingleRequisition(
      { jobId: 'http200-row', url: 'https://jobs.lever.co/exampleco/http200-row' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null, submissionAttempted: true, status: 'completed', reason: 'POST completed with HTTP 200; no employer confirmation in the response' }; } }
    );
    assert.equal(outcome.decision, 'dispatched_unconfirmed', 'a bare HTTP 200 without a receipt is an uncertain send, not a confirmation');
    assert.equal(outcome.sends, 1);
    const row = readRow(dbPath, 'http200-row');
    assert.equal(row.status, 'queued', 'unrelated HTTP 200 must never mark the row applied');
    assert.equal(row.payload.receipt, undefined, 'no receipt may be recorded from an unrelated 200');
    assert.equal(row.payload.submissionAttempted, true, 'the dispatch intent marker stays for reconciliation');
    const repeat = await runSingleRequisition(
      { jobId: 'http200-row', url: 'https://jobs.lever.co/exampleco/http200-row' },
      { dbPath, dispatch: async () => { sends++; return { receipt: null }; } }
    );
    assert.equal(repeat.decision, 'skipped_uncertain_dispatch', 'the uncertain marker blocks a second send');
    assert.equal(sends, 1, 'exactly one send ever happened');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Q02 refuses a row owned by another worker without dispatching', async () => {
  const root = tempRoot();
  try {
    const dbPath = makeDb(root);
    insertRow(dbPath,'owned','queued',{});
    const db = new DatabaseSync(dbPath);
    try { db.prepare("UPDATE applications SET owner='another-worker' WHERE id='owned'").run(); } finally { db.close(); }
    let sends=0;
    const result=await runSingleRequisition({jobId:'owned',url:'https://jobs.lever.co/exampleco/owned'},{dbPath,dispatch:async()=>{sends++;return {receipt:null};}});
    assert.equal(sends,0);
    assert.equal(result.decision,'skipped_uncertain_dispatch');
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('Q02 late receipt cannot overwrite a changed intent or live owner', async () => {
  const root=tempRoot();
  try {
    const dbPath=makeDb(root);
    insertRow(dbPath,'changed','queued',{});
    const result=await runSingleRequisition({jobId:'changed',url:'https://jobs.lever.co/exampleco/changed'},{dbPath,dispatch:async()=>{
      const db=new DatabaseSync(dbPath);
      try {db.prepare("UPDATE applications SET owner='successor', payload=json_set(payload,'$.q02IntentId','new-intent') WHERE id='changed'").run();}finally{db.close();}
      return {receipt:{url:'https://example.test/confirmation',verifiedAt:new Date().toISOString()}};
    }});
    assert.equal(result.decision,'dispatched_unconfirmed');
    assert.equal(readRow(dbPath,'changed').status,'queued');
    assert.equal(readRow(dbPath,'changed').payload.q02IntentId,'new-intent');
    assert.equal(readRow(dbPath,'changed').payload.receipt,undefined);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('Q02 two overlapping calls cannot dispatch the same intent twice', async () => {
  const root=tempRoot();
  try {
    const dbPath=makeDb(root);insertRow(dbPath,'race','queued',{});
    const job={jobId:'race',url:'https://jobs.lever.co/exampleco/race'};
    let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});
    let sends=0;
    const first=runSingleRequisition(job,{dbPath,dispatch:async()=>{sends++;await wait;return {receipt:null};}});
    const second=await runSingleRequisition(job,{dbPath,dispatch:async()=>{sends++;return {receipt:null};}});
    release();await first;
    assert.equal(sends,1);assert.equal(second.sends,0);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
