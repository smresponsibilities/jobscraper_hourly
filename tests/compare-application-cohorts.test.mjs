import assert from 'node:assert/strict';
import test from 'node:test';
import {compare} from '../scripts/compare-application-cohorts.mjs';
const row=(id,ready)=>({job:{externalJobId:id}, readyToSubmit:ready,receiptVerified:false});
const r=(...results)=>({results,criteria:[{name:'readyToSubmitRate'}]});
test('a gain on a different job cannot hide a regression',()=>{
 const result=compare(r(row('a',true),row('b',false)),r(row('b',true),row('a',false)));
 assert.deepEqual(result.losses,[{key:'id:a',field:'readyToSubmit'}]);
 assert.equal(result.gains.length,1);
});
test('refuses mismatched, duplicate and empty cohorts',()=>{
 assert.throws(()=>compare(r(row('a',false)),r(row('b',false))));
 assert.throws(()=>compare(r(row('a',true),row('a',false)),r(row('a',true))));
 assert.throws(()=>compare(r(),r()));
});

test('refuses cross-mode comparisons',()=>{ const a=r(row('a',true)); assert.throws(()=>compare(a,{...a,criteria:[{name:'receiptVerifiedRate'}]}),/modes/); });

// COHORT-01 additions: identity-based pairing and manifest verification.
const urow=(id,url,ready)=>({job:{externalJobId:id,url},readyToSubmit:ready,receiptVerified:false});
const manifestOf=(...entries)=>({manifest:{requisitions:entries}});

test('COHORT-01: different tenants sharing externalJobId 42 must fail pairing',()=>{
 assert.throws(()=>compare(
   r(urow('42','https://tenant-a.invalid/jobs/42',false)),
   r(urow('42','https://tenant-b.invalid/jobs/42',false))),/Different cohorts/);
});

test('COHORT-01: equivalent verified aliases pair as one requisition',()=>{
 const result=compare(
  r(urow('42','https://tenant-a.invalid/jobs/42?utm_source=feed',true)),
  r(urow('42','https://tenant-a.invalid/jobs/42',false)));
 assert.equal(result.compared,1);
 assert.deepEqual(result.losses,[{key:'https://tenant-a.invalid/jobs/42',field:'readyToSubmit'}]);
});

test('COHORT-01: two reports omitting the same tenth job cannot pass with a manifest',()=>{
 const jobs=Array.from({length:9},(_,i)=>`https://tenant.invalid/jobs/${i}`);
 const tenth='https://tenant.invalid/jobs/9';
 const before={results:jobs.map((u,i)=>urow(String(i),u,false)),criteria:[{name:'readyToSubmitRate'}],manifest:{requisitions:[...jobs.map(u=>({url:u})),{url:tenth}]}};
 const after={...before,results:jobs.map((u,i)=>urow(String(i),u,i===0))};
 assert.throws(()=>compare(before,after),/missing from baseline results and has no disposition/);
});

test('COHORT-01: a blocked tenth job with a recorded disposition stays in the denominator',()=>{
 const jobs=Array.from({length:9},(_,i)=>`https://tenant.invalid/jobs/${i}`);
 const blocked={url:'https://tenant.invalid/jobs/blocked',disposition:'replaced:captcha'};
 const results=jobs.map((u,i)=>urow(String(i),u,i===0));
 const before={results,criteria:[{name:'readyToSubmitRate'}],manifest:{requisitions:[...jobs.map(u=>({url:u})),blocked]}};
 const after={...before};
 const result=compare(before,after);
 assert.equal(result.compared,9);
 assert.equal(result.denominator,10);
 assert.equal(result.manifestVerified,true);
 assert.deepEqual(result.losses,[]);
});

test('COHORT-01: a result row absent from the manifest is invalid input',()=>{
 const before={results:[urow('1','https://tenant.invalid/jobs/1',false)],criteria:[{name:'readyToSubmitRate'}],manifest:{requisitions:[{url:'https://tenant.invalid/jobs/1'}]}};
 const after={results:[urow('1','https://tenant.invalid/jobs/1',false),urow('2','https://tenant.invalid/jobs/2',false)],criteria:[{name:'readyToSubmitRate'}],manifest:{requisitions:[{url:'https://tenant.invalid/jobs/1'}]}};
 assert.throws(()=>compare(before,after),/not present in manifest/);
});

test('COHORT-01: manifest on only one report is invalid; historical comparisons stay inspectable but unverified',()=>{
 const a={results:[urow('1','https://tenant.invalid/jobs/1',false)],criteria:[{name:'readyToSubmitRate'}]};
 const withManifest={...a,manifest:{requisitions:[{url:'https://tenant.invalid/jobs/1'}]}};
 assert.throws(()=>compare(withManifest,a),/Manifest present on only one report/);
 const plain=compare(a,a);
 assert.equal(plain.manifestVerified,false);
 assert.equal(plain.compared,1);
});

test('COHORT-01: profile revision pins provenance — mismatch and half-pinned are invalid, match passes',()=>{
 const mk=(rev)=>({results:[urow('1','https://tenant.invalid/jobs/1',false)],criteria:[{name:'readyToSubmitRate'}],manifest:{profileRevision:rev,requisitions:[{url:'https://tenant.invalid/jobs/1'}]}});
 assert.throws(()=>compare(mk('rev-a'),mk('rev-b')),/Different profile revisions/);
 assert.throws(()=>compare(mk('rev-a'),{results:mk('rev-a').results,criteria:mk('rev-a').criteria,manifest:{requisitions:mk('rev-a').manifest.requisitions}}),/Profile revision present on only one manifest/);
 const ok=compare(mk('rev-a'),mk('rev-a'));
 assert.equal(ok.manifestVerified,true);
 assert.equal(ok.compared,1);
});
