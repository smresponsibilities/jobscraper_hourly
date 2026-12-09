// tests/gate-receipts.test.ts
// T1/T2 fixtures: receipt evidence survives a failed applied write, partial
// evidence merges only for the same attempt, struck predicate recognizes
// timeouts. Run: node --import tsx --test tests/gate-receipts.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  preserveReceiptEvidence,
  markAppliedStrict,
  mergePartialEvidence,
  hasCurrentPartial,
  isStruckResult,
  STRUCK_RE,
  claimJobForGate,
  renewGateClaim,
  releaseGateClaim,
  parkGateClaim,
  settlePreDispatch,
} from '../scripts/lib/gate-receipts.js';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gate-receipts-'));
}

function seedSession(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content, 'utf8');
}

test('T1: receipt evidence is copied before any deletion could run', () => {
  const root = tempRoot();
  try {
    const session = path.join(root, 'session');
    seedSession(session, {
      'checkpoint.json': '{"applicationUrl":"https://example.test/apply"}',
      'partial-report.json': '{"fieldsFound":25,"fieldsFilled":25}',
    });
    const receiptsRoot = path.join(root, 'receipts');
    const dest = preserveReceiptEvidence(session, receiptsRoot, 'job-1:1700000000000');
    assert.ok(dest && fs.existsSync(path.join(dest, 'checkpoint.json')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dest, 'partial-report.json'), 'utf8')).fieldsFound, 25);
    // Original session untouched (the caller decides deletion order).
    assert.ok(fs.existsSync(path.join(session, 'checkpoint.json')));
    // Exactly-once: a second call must not duplicate or overwrite.
    fs.writeFileSync(path.join(dest, 'reconciliation-marker.txt'), 'kept', 'utf8');
    assert.equal(preserveReceiptEvidence(session, receiptsRoot, 'job-1:1700000000000'), dest);
    assert.equal(fs.readFileSync(path.join(dest, 'reconciliation-marker.txt'), 'utf8'), 'kept');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T1: unwritable receipt root returns undefined instead of throwing', () => {
  const root = tempRoot();
  try {
    const session = path.join(root, 'session');

    seedSession(session, { 'checkpoint.json': '{}' });
    const notADir = path.join(root, 'blocker.txt');
    fs.writeFileSync(notADir, 'x', 'utf8');
    assert.equal(preserveReceiptEvidence(session, notADir, 'job-1:1700000000000'), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const fixtureReceipt={url:'https://example.test/confirmation',text:'Application submitted',verifiedAt:'2026-12-09T00:00:00Z'};
test('T1: strict receipt commit requires observed receipt and exact gate ownership',()=>{
  const root=tempRoot();
  try{
    const dbPath=makeQueueDb(root);
    insertQueueRow(dbPath,'job-1','queued');
    assert.equal(claimJobForGate(dbPath,'job-1','gate-1').claimed,true);
    assert.equal(markAppliedStrict(dbPath,'job-1','gate-2',fixtureReceipt).committed,false);
    assert.equal(markAppliedStrict(dbPath,'job-1','gate-1',undefined).committed,false);
    assert.equal(markAppliedStrict(dbPath,'job-1','gate-1',{...fixtureReceipt,existing:true}).committed,false);
    assert.equal(markAppliedStrict(dbPath,'absent','gate-1',fixtureReceipt).committed,false);
    assert.equal(markAppliedStrict(dbPath,'job-1','gate-1',fixtureReceipt).committed,true);
    const check=new DatabaseSync(dbPath,{readOnly:true});
    try{
      const row=check.prepare('SELECT status,payload,owner FROM applications WHERE id=?').get('job-1') as {status:string;payload:string;owner:string|null};
      assert.equal(row.status,'applied');assert.equal(row.owner,null);
      assert.deepEqual(JSON.parse(row.payload).receipt,fixtureReceipt);
      assert.equal(JSON.parse(row.payload).gateDispatchIntent,undefined);
    }finally{check.close();}
    assert.equal(markAppliedStrict(dbPath,'job-1','gate-1',fixtureReceipt).committed,false);
    assert.equal(markAppliedStrict(path.join(root,'missing-dir','queue.sqlite'),'job-1','gate-1',fixtureReceipt).committed,false);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('T2: same-attempt partial merges into a synthesized zero-field timeout report', () => {
  const root = tempRoot();
  try {
    const session = path.join(root, 'session');
    const startMs = Date.now() - 30_000;
    seedSession(session, {
      'partial-report.json': JSON.stringify({
        jobId: 'job-9',
        updatedAt: new Date(Date.now() - 5_000).toISOString(),
        fieldsFound: 7,
        fieldsFilled: 3,
        unmappedFields: 1,
        stepsTraversed: 2,
        fillMs: 41_000,
        actions: [{ question: 'notice period', status: 'filled' }],
        logs: ['last progress: form entry'],
        lastVerifiedProgress: '3 fields filled',
      }),
    });
    const report: Record<string, unknown> = { fieldsFound: 0, fieldsFilled: 0, unmappedFields: 0, actions: [], logs: [] };
    const merged = mergePartialEvidence(session, `job-9:${startMs}`, report);
    assert.equal(merged.merged, true);
    assert.equal(report.fieldsFound, 7);
    assert.equal(report.fieldsFilled, 3);
    assert.equal(report.unmappedFields, 1);
    assert.equal((report.actions as unknown[]).length, 1);
    assert.equal(report.lastVerifiedProgress, '3 fields filled');
    assert.ok(hasCurrentPartial(session, `job-9:${startMs}`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T2: stale-attempt and foreign-job partials are rejected (negative controls)', () => {
  const root = tempRoot();
  try {
    const session = path.join(root, 'session');
    const startMs = Date.now();
    seedSession(session, {
      'partial-report.json': JSON.stringify({
        jobId: 'job-9',
        updatedAt: new Date(startMs - 60 * 60_000).toISOString(),
        fieldsFound: 7,
        fieldsFilled: 3,
      }),
    });
    const stale = mergePartialEvidence(session, `job-9:${startMs}`, { fieldsFound: 0, fieldsFilled: 0 });
    assert.equal(stale.merged, false);
    assert.equal(stale.reason, 'stale_attempt');
    assert.equal(hasCurrentPartial(session, `job-9:${startMs}`), false);

    seedSession(session, {
      'partial-report.json': JSON.stringify({ jobId: 'other-job', updatedAt: new Date().toISOString(), fieldsFound: 9, fieldsFilled: 9 }),
    });
    const foreign = mergePartialEvidence(session, `job-9:${startMs}`, { fieldsFound: 0, fieldsFilled: 0 });
    assert.equal(foreign.merged, false);
    assert.equal(foreign.reason, 'job_mismatch');
    // Unparseable partial is rejected, not fatal.
    fs.writeFileSync(path.join(session, 'partial-report.json'), '{not json', 'utf8');
    assert.equal(mergePartialEvidence(session, `job-9:${startMs}`, {}).reason, 'partial_unreadable');
    // Missing partial is a no-op.
    assert.equal(mergePartialEvidence(path.join(root, 'absent'), `job-9:${startMs}`, {}).merged, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T2: struck predicate keeps the unchanged-Next row and now the timeout row', () => {
  const unchangedNext = { status: 'paused_for_review', reason: 'Next did not change the form (10/13 fields filled)', fieldsFilled: 10 };
  assert.equal(isStruckResult(unchangedNext, false), true);
  const timeout = { status: 'failed', reason: 'Prove-100 Megaport timed out after 120000ms (last progress: form entry)', fieldsFilled: 3 };
  assert.equal(isStruckResult(timeout, false), true);
  assert.ok(STRUCK_RE.test(timeout.reason));
  // Negative controls: replaced rows, zero-fill rows and submitted rows are not struck.
  assert.equal(isStruckResult({ ...timeout }, true), false);
  assert.equal(isStruckResult({ status: 'failed', reason: 'timed out', fieldsFilled: 0 }, false), false);
  assert.equal(isStruckResult({ status: 'submitted', reason: 'confirmation observed', fieldsFilled: 5 }, false), false);
  assert.equal(isStruckResult({ status: 'paused_for_review', reason: 'captcha_deferred:visual_grid_unsolved', fieldsFilled: 4 }, false), false);
});

// ---------------------------------------------------------------------------
// P3: cross-process claim atomicity fixtures.
// ---------------------------------------------------------------------------

function makeQueueDb(root: string): string {
  const dbPath = path.join(root, 'queue.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE applications (
    candidate_id TEXT, id TEXT PRIMARY KEY, canonical_key TEXT, normalized_url TEXT,
    status TEXT, payload TEXT, owner TEXT, expires INTEGER, last_error TEXT
  );
  CREATE TABLE workers (owner TEXT PRIMARY KEY, pid INTEGER NOT NULL, expires INTEGER NOT NULL);`);
  db.close();
  return dbPath;
}

function insertQueueRow(dbPath: string, id: string, status: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('INSERT INTO applications (candidate_id, id, status, payload) VALUES (?, ?, ?, ?)')
      .run('cand', id, status, JSON.stringify({ company: 'X' }));
  } finally {
    db.close();
  }
}

function rowStatus(dbPath: string, id: string): { status: string; owner: string | null } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT status, owner FROM applications WHERE id = ?').get(id) as { status: string; owner: string | null };
  } finally {
    db.close();
  }
}

test('P3: exactly one concurrent claim wins; release restores the original status', () => {
  const root = tempRoot();
  try {
    const dbPath = makeQueueDb(root);
    insertQueueRow(dbPath, 'job-a', 'queued');
    insertQueueRow(dbPath, 'job-b', 'paused_for_review');
    const first = claimJobForGate(dbPath, 'job-a', 'gate-1');
    assert.equal(first.claimed, true);
    assert.equal(first.originalStatus, 'queued');
    const second = claimJobForGate(dbPath, 'job-a', 'gate-2');
    assert.equal(second.claimed, false, 'a claimed row must not be claimable again');
    assert.equal(second.originalStatus, 'applying');
    assert.equal(rowStatus(dbPath, 'job-a').status, 'applying');

    // paused_for_review rows are claimable too (the gate re-evaluates them).
    assert.equal(claimJobForGate(dbPath, 'job-b', 'gate-1').claimed, true);

    // Terminal rows are never claimable.
    insertQueueRow(dbPath, 'job-applied', 'applied');
    assert.equal(claimJobForGate(dbPath, 'job-applied', 'gate-1').claimed, false);

    // Release restores the exact pre-claim status and clears the lease.
    assert.equal(releaseGateClaim(dbPath, 'job-a', 'gate-1', 'queued'), true);
    const restored = rowStatus(dbPath, 'job-a');
    assert.equal(restored.status, 'queued');
    assert.equal(restored.owner, null);
    // A different owner cannot release someone else's claim.
    assert.equal(releaseGateClaim(dbPath, 'job-b', 'gate-2', 'paused_for_review'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P3: release never clobbers a committed applied write; lease clearing works', () => {
  const root = tempRoot();
  try {
    const dbPath = makeQueueDb(root);
    insertQueueRow(dbPath, 'job-c', 'queued');
    assert.equal(claimJobForGate(dbPath, 'job-c', 'gate-1').claimed, true);
    // The applied write (markAppliedStrict) runs while the claim is held.
    const committed = markAppliedStrict(dbPath, 'job-c', 'gate-1', fixtureReceipt);
    assert.deepEqual(committed, { committed: true });
    const row = rowStatus(dbPath, 'job-c');
    assert.equal(row.status, 'applied');
    assert.equal(row.owner, null);
    // Release after the applied write must NOT restore 'queued'.
    assert.equal(releaseGateClaim(dbPath, 'job-c', 'gate-1', 'queued'), false);
    assert.equal(rowStatus(dbPath, 'job-c').status, 'applied');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P3: lease renewal extends expires and registers a live worker', () => {
  const root = tempRoot();
  try {
    const dbPath = makeQueueDb(root);
    insertQueueRow(dbPath, 'job-d', 'queued');
    assert.equal(claimJobForGate(dbPath, 'job-d', 'gate-renew').claimed, true);
    assert.equal(renewGateClaim(dbPath, 'gate-renew'), true);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT expires FROM applications WHERE id = ?').get('job-d') as { expires: number };
      const worker = db.prepare('SELECT pid, expires FROM workers WHERE owner = ?').get('gate-renew') as { pid: number; expires: number };
      assert.ok(row.expires > Date.now() + 60_000, 'renewal pushed the lease into the future');
      assert.equal(worker.pid, process.pid);
      assert.ok(worker.expires > Date.now() + 60_000);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('gate cannot claim Q02 intents and parked gate intents cannot be reclaimed',()=>{
 const root=tempRoot();
 try{
  const dbPath=makeQueueDb(root);
  insertQueueRow(dbPath,'q02','queued');
  const db=new DatabaseSync(dbPath);
  try{db.prepare("UPDATE applications SET payload=json_set(payload,'$.q02IntentId','q02-op','$.submissionPhase','q02_dispatch_sent','$.submissionAttempted',json('true')) WHERE id=?").run('q02');}finally{db.close();}
  assert.equal(claimJobForGate(dbPath,'q02','gate-1').claimed,false);
  insertQueueRow(dbPath,'gate','queued');
  assert.equal(claimJobForGate(dbPath,'gate','gate-1').claimed,true);
  assert.equal(parkGateClaim(dbPath,'gate','gate-2'),false);
  assert.equal(parkGateClaim(dbPath,'gate','gate-1'),true);
  assert.deepEqual(rowStatus(dbPath,'gate'),{status:'paused_for_review',owner:null});
  assert.equal(claimJobForGate(dbPath,'gate','gate-2').claimed,false);
  assert.equal(renewGateClaim(dbPath,'gate-1'),false);
  assert.equal(releaseGateClaim(dbPath,'gate','gate-1','queued'),false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('handhold claim rejects a stale ledger URL even when the row ID matches',()=>{
 const root=tempRoot();
 try{
  const dbPath=makeQueueDb(root);
  insertQueueRow(dbPath,'handhold','queued');
  const db=new DatabaseSync(dbPath);
  try{
    db.prepare("UPDATE applications SET normalized_url=?,payload=json_set(payload,'$.jobUrl',?) WHERE id=?").run('https://example.test/new','https://example.test/new','handhold');
  }finally{db.close();}
  assert.equal(claimJobForGate(dbPath,'handhold','owner-a','https://example.test/old').claimed,false);
  assert.deepEqual(rowStatus(dbPath,'handhold'),{status:'queued',owner:null});
  assert.equal(claimJobForGate(dbPath,'handhold','owner-a','https://example.test/new').claimed,true);
  assert.equal(claimJobForGate(dbPath,'handhold','owner-b','https://example.test/new').claimed,false);
  assert.equal(parkGateClaim(dbPath,'handhold','owner-a'),true);
  assert.equal(claimJobForGate(dbPath,'handhold','owner-b','https://example.test/new').claimed,false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('drain pre-dispatch settlement requires exact owner and consumes claim once',()=>{
 const root=tempRoot();
 try{
  const dbPath=makeQueueDb(root);
  insertQueueRow(dbPath,'drain','queued');
  assert.equal(claimJobForGate(dbPath,'drain','drain-a').claimed,true);
  assert.equal(settlePreDispatch(dbPath,'drain','drain-b','queued','wrong worker'),false);
  assert.equal(rowStatus(dbPath,'drain').status,'applying');
  assert.equal(settlePreDispatch(dbPath,'drain','drain-a','queued','verified pre-dispatch deferral'),true);
  assert.deepEqual(rowStatus(dbPath,'drain'),{status:'queued',owner:null});
  assert.equal(settlePreDispatch(dbPath,'drain','drain-a','failed','stale callback'),false);
  assert.equal(claimJobForGate(dbPath,'drain','drain-b').claimed,true);
  assert.equal(settlePreDispatch(dbPath,'drain','drain-a','skipped','stale callback'),false);
  assert.equal(parkGateClaim(dbPath,'drain','drain-b'),true);
  assert.equal(settlePreDispatch(dbPath,'drain','drain-b','queued','ambiguous replay'),false);
  assert.equal(claimJobForGate(dbPath,'drain','drain-c').claimed,false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('receipt preservation rejects an existing incomplete bundle or sanitized identity collision',()=>{
  const root=tempRoot();
  try{
    const session=path.join(root,'session');
    seedSession(session,{'checkpoint.json':'{}'});
    const receipts=path.join(root,'receipts');
    seedSession(path.join(receipts,'job-1'),{'checkpoint.json':'partial'});
    assert.equal(preserveReceiptEvidence(session,receipts,'job:1'),undefined);
    assert.equal(fs.readFileSync(path.join(receipts,'job-1','checkpoint.json'),'utf8'),'partial');
    const complete=preserveReceiptEvidence(session,receipts,'job:2');
    assert.ok(complete);
    assert.equal(preserveReceiptEvidence(session,receipts,'job:2'),complete);
    assert.equal(preserveReceiptEvidence(session,receipts,'job-2'),undefined);
    assert.equal(preserveReceiptEvidence(session,receipts,'..'),undefined);
    assert.ok(!fs.readdirSync(receipts).some(name=>name.startsWith('.receipt-stage-')));
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
