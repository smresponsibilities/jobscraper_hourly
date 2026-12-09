import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gateAdmission, poolFingerprint, readGateCooldown, writeGateCooldown } from '../scripts/lib/gate-admission.js';
import { openQueueDatabase, isQueueBusy } from '../src/autoapply/queue-connection.js';

test('incident: gate admits zero when another worker owns the only lane', () => {
  assert.equal(gateAdmission(2 * 1024 ** 3, 1, 1, 3), 0);
  assert.equal(gateAdmission(4 * 1024 ** 3, 3, 1, 3), 2);
  assert.equal(gateAdmission(0.88 * 1024 ** 3, 4, 0, 2), 0);
  assert.equal(gateAdmission(NaN, 4, 0, 2), 0);
});

test('incident: unchanged pool cooldown persists; new eligible IDs or expiry permit fresh check', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-cooldown-'));
  try {
    const file = path.join(dir, 'cooldown.json');
    const a = poolFingerprint(['b','a'], ['lever','ashby'], 100);
    assert.equal(a, poolFingerprint(['a','b'], ['ashby','lever'], 100));
    const now = 123456;
    writeGateCooldown(file, {fingerprint:a, reason:'no_progress', untilMs:now+1800_000});
    assert.equal(readGateCooldown(file,a,now)?.reason,'no_progress');
    assert.equal(readGateCooldown(file,poolFingerprint(['a','b','c'], ['lever','ashby'], 100),now),undefined);
    assert.equal(readGateCooldown(file,a,now+1800_000),undefined);
    fs.writeFileSync(file,'broken');
    assert.equal(readGateCooldown(file,a,now),undefined);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('incident: busy timeout is applied to every queue connection; only lock errors are retryable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'queue-busy-'));
  const file = path.join(dir,'fixture.sqlite');
  try {
    const writer = openQueueDatabase(file,false,50);
    try {
      writer.exec('CREATE TABLE fixture(id INTEGER PRIMARY KEY)');
      assert.equal((writer.prepare('PRAGMA busy_timeout').get() as {timeout:number}).timeout,50);
      const reader = openQueueDatabase(file,true,100);
      try { assert.equal((reader.prepare('PRAGMA busy_timeout').get() as {timeout:number}).timeout,100); }
      finally {reader.close();}
      assert.equal(isQueueBusy(new Error('database is locked')),true);
      assert.equal(isQueueBusy(new Error('no such table')),false);
      assert.equal(isQueueBusy({errcode:517}),true);
    } finally {writer.close();}
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

import { createRequire } from 'node:module';
const requireLocal=createRequire(import.meta.url);
const {observation}=requireLocal('../scripts/loop-watch.cjs');
const {acquireWrapperLock,releaseWrapperLock,parkBatch}=requireLocal('../scripts/submit-100.cjs');
const {validateEvidence}=requireLocal('../scripts/verify-private-field-gap-evidence.cjs');

test('legacy loop watcher only observes missing, stale, and unavailable workers',()=>{
 for(const [workers,logAgeSec,stop,expected] of [
  [null,null,false,'discovery_unavailable'],
  [{children:1,wrappers:0},1000,false,'wrapper_not_observed'],
  [{children:1,wrappers:1},1000,false,'progress_unverified'],
  [{children:1,wrappers:1},null,false,'progress_unverified'],
  [{children:0,wrappers:0},10,true,'operator_stop'],
  [{children:1,wrappers:1},10,false,'observed']
 ] as const){
  const result=observation({workers,logAgeSec,stop,freeRamMiB:500});
  assert.equal(result.state,expected);assert.deepEqual(result.actions,[]);assert.equal(result.mode,'observe_only');
 }
});
test('wrapper ownership cannot be reclaimed by a different token, PID or corrupt state',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wrapper-fence-'));
 const lock=path.join(dir,'lock');const report=()=>{};
 try{
  assert.equal(acquireWrapperLock(lock,123,'one',report),true);
  const original=fs.readFileSync(lock,'utf8');
  assert.equal(acquireWrapperLock(lock,123,'two',report),false);
  assert.equal(acquireWrapperLock(lock,456,'two',report),false);
  releaseWrapperLock(lock,123,'two');releaseWrapperLock(lock,456,'one');
  assert.equal(fs.readFileSync(lock,'utf8'),original);
  releaseWrapperLock(lock,123,'one');assert.equal(fs.existsSync(lock),false);
  fs.writeFileSync(lock,'corrupt');
  assert.equal(acquireWrapperLock(lock,123,'one',report),false);
  releaseWrapperLock(lock,123,'one');assert.equal(fs.readFileSync(lock,'utf8'),'corrupt');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('timeout stop marker is durable and never overwrites an operator stop',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wrapper-stop-'));
 try{
  const file=path.join(dir,'stop');parkBatch('timeout',file);parkBatch('later',file);
  assert.equal(fs.readFileSync(file,'utf8').trim(),'timeout');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('private evidence verifier rejects wrong revision, corpus, fabricated and below-threshold reports',()=>{
 // Synthetic metadata only exercises the validator, never the real replay gate.
 const commit='a'.repeat(40),sourceSha256='b'.repeat(64);
 const baseline={sourceSha256,totalRows:130,requiredFailures:315,resolvedByReplay:39};
 const valid={schema:1,kind:'private-frozen-field-gap-replay',commit,sourceSha256,totalRows:130,requiredFailures:315,baselineResolved:39,resolvedByReplay:287,replayResolutionRate:91.11,minimumRate:91,fabrications:0,verdict:'PASS'};
 assert.equal(validateEvidence(valid,baseline,commit).valid,true);
 for(const change of [{commit:'c'.repeat(40)},{sourceSha256:'c'.repeat(64)},{fabrications:1},{totalRows:129},{requiredFailures:0},{minimumRate:90},{resolvedByReplay:286,replayResolutionRate:90.79},{replayResolutionRate:100},{privateQuestion:'not permitted'}])assert.throws(()=>validateEvidence({...valid,...change},baseline,commit));
});
