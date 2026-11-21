import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { requeueKilledRuns } from '../../scripts/requeue-killed-runs.js';

test('killed-run recovery preserves current statuses, receipt evidence and retry limits', () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'requeue-'));
  const db = new DatabaseSync(path.join(root, 'queue.sqlite'));
  try {
    db.exec(`CREATE TABLE applications(candidate_id TEXT,id TEXT,status TEXT,payload TEXT,owner TEXT,expires INTEGER,PRIMARY KEY(candidate_id,id));
      CREATE TABLE application_events(candidate_id TEXT,job_id TEXT,phase TEXT);`);
    const insert = db.prepare('INSERT INTO applications VALUES(?,?,?,?,NULL,NULL)');
    const histories: object[] = [];
    const rows = [
      ['retry', 'failed', { retryCount: 1 }],
      ['applied', 'applied', {}],
      ['review', 'paused_for_review', {}],
      ['applying', 'applying', {}],
      ['receipt', 'failed', { receipt: { url: 'https://example.test/thanks' } }],
      ['clicked', 'failed', { submissionAttempted: true }],
      ['dispatched', 'failed', { submission: { phase: 'dispatched' } }],
      ['limit', 'failed', { retryCount: 3 }],
      ['legacy-limit', 'failed', { retry_count: 3 }],
      ['ambiguous', 'failed', { reasonCode: 'AMBIGUOUS_DISPATCH' }],
      ['receipt-review', 'failed', { reviewKind: 'receipt' }],
      ['interrupted', 'failed', { reason: 'Submit clicked but interrupted; verify employer receipt before retrying' }],
      ['event', 'failed', {}],
      ['bad', 'failed', null],
      ['historical-receipt', 'failed', {}],
      ['newer-review', 'failed', {}],
      ['shared', 'failed', {}],
    ] as const;
    for (const [id, status, payload] of rows) {
      insert.run('fixture', id, status, payload === null ? 'invalid json' : JSON.stringify({ ...payload, status }));
      histories.push({jobId:id, provider:'greenhouse',status:'failed',reason:'Runner timed out',receiptVerified:id==='historical-receipt'});
    }
    histories.push({jobId:'newer-review',provider:'greenhouse',status:'paused_for_review',reason:'Verify receipt'});
    insert.run('another', 'shared', 'applied', '{}');
    db.prepare('INSERT INTO application_events VALUES(?,?,?)').run('fixture','event','submit_clicked');
    fs.writeFileSync(path.join(root,'run-history.jsonl'),histories.map(row=>JSON.stringify(row)).join('\n'));
    const attempts = JSON.stringify({retry:2, applied:1});
    fs.writeFileSync(path.join(root,'job-attempts.json'),attempts);
    fs.writeFileSync(path.join(root,'attempted-job-ids.json'),attempts);
    assert.deepEqual(requeueKilledRuns(root),{requeuedCount:1,jobIds:['retry']});
    assert.equal(JSON.parse(String(db.prepare("SELECT payload FROM applications WHERE id='retry'").get()?.payload)).retryCount,2);
    for (const [id,status] of rows.filter(([id])=>id!=='retry')) {
      assert.equal(db.prepare('SELECT status FROM applications WHERE candidate_id=? AND id=?').get('fixture',id)?.status,status,id);
    }
    assert.equal(fs.readFileSync(path.join(root,'job-attempts.json'),'utf8'),attempts);
    assert.equal(fs.readFileSync(path.join(root,'attempted-job-ids.json'),'utf8'),attempts);
    assert.equal(requeueKilledRuns(root).requeuedCount,0);
  } finally { db.close(); fs.rmSync(root,{recursive:true,force:true}); }
});
