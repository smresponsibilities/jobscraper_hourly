const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {corpusDigest,extractEvidence}=require('../scripts/certify-private-field-gaps.cjs');
test('synthetic metadata regression only: reject wrong bytes, duplicate evidence and extra fields',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'private-gap-'));
  try{
    const file=path.join(dir,'fixture');
    fs.writeFileSync(file,'test bytes only');
    const digest=crypto.createHash('sha256').update('test bytes only').digest('hex');
    const baseline={sourceSha256:digest,totalRows:130,requiredFailures:315,resolvedByReplay:39};
    const commit='a'.repeat(40);
    const report={schema:1,kind:'private-frozen-field-gap-replay',commit,sourceSha256:digest,totalRows:130,requiredFailures:315,baselineResolved:39,resolvedByReplay:287,replayResolutionRate:91.11,minimumRate:91,fabrications:0,verdict:'PASS'};
    assert.equal(corpusDigest(file,baseline),digest);
    assert.deepEqual(extractEvidence('ignored diagnostic\n'+JSON.stringify(report),baseline,commit),report);
    assert.throws(()=>extractEvidence(JSON.stringify(report)+'\n'+JSON.stringify(report),baseline,commit));
    assert.throws(()=>extractEvidence(JSON.stringify({...report,question:'never share'}),baseline,commit));
    assert.throws(()=>extractEvidence(JSON.stringify({...report,resolvedByReplay:286,replayResolutionRate:90.79}),baseline,commit));
    fs.appendFileSync(file,'changed');
    assert.throws(()=>corpusDigest(file,baseline));
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
