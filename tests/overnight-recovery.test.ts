import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSingleRequisition } from '../scripts/lib/q02-single-requisition.js';

test('overnight recovery boundaries with a fake dispatcher', async () => {
  const dir = mkdtempSync(join(tmpdir(),'overnight-'));
  const dbPath = join(dir,'test.db');
  const db = new DatabaseSync(dbPath);
  const job = { jobId:'fixture',url:'https://example.invalid/jobs/1' };
  const receipt = {url:'https://example.invalid/confirmation'};
  try {
    db.exec("CREATE TABLE applications(id TEXT PRIMARY KEY, normalized_url TEXT,status TEXT,payload TEXT)");
    db.prepare("INSERT INTO applications VALUES(?,?,'queued','{}')").run(job.jobId,job.url);
    const preview = await runSingleRequisition(job,{dbPath,persistIntent:false,dispatch:async()=>({receipt})});
    assert.equal(preview.decision,'validation_receipt_observed');
    assert.equal(db.prepare('SELECT status FROM applications').get()?.status,'queued');
    let sends=0;
    const lost = await runSingleRequisition(job,{dbPath,get requiresAttestation(){
      db.exec("UPDATE applications SET payload='{\"submissionAttempted\":true}'");return false;
    },dispatch:async()=>{sends++;return {receipt};}});
    assert.equal(lost.sends,0);
    assert.equal(sends,0);
    db.exec("UPDATE applications SET payload='{}'");
    const deleted = await runSingleRequisition(job,{dbPath,dispatch:async()=>{
      db.exec('DELETE FROM applications');return {receipt};
    }});
    assert.equal(deleted.decision,'dispatched_unconfirmed');
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
