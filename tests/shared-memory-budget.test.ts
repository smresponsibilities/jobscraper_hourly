// tests/shared-memory-budget.test.ts
// P8: one shared RAM budget across gate and drain. Run:
//   node --import tsx --test tests/shared-memory-budget.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  registerMemoryConsumer,
  reserveOwnedMemoryConsumer,
  releaseOwnedMemoryConsumer,
  MIN_SHARED_FREE_RAM_BYTES,
  inspectMemoryReservations,
  reserveMemoryConsumer,
  releaseMemoryConsumer,
  summarizeSharedMemoryBudget,
} from '../src/autoapply/shared-memory-budget.js';

const alive = (pid: number): boolean => pid > 0;

test('P8: admission subtracts other live consumers, allows zero, ignores self', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-budget-'));
  try {
    const registry = path.join(root, 'ram-consumers.json');
    registerMemoryConsumer(registry, 'gate-run', 101, 2);
    registerMemoryConsumer(registry, 'drain-run', 202, 1);

    // A third consumer admits what the machine recommends minus the others.
    const summary = summarizeSharedMemoryBudget(registry, 4, {
      registryPath: registry,
      isPidAlive: pid => pid === 101 || pid === 202,
      selfId: 'worker-3',
    });
    assert.equal(summary.activeLanesFromOtherConsumers, 3);
    assert.equal(summary.admittedLanes, 1, '4 recommended - 3 active elsewhere, ');
    assert.equal(summary.consumers.length, 2);

    // Self-exclusion: the gate registered 2 lanes and must not subtract itself.
    const selfSummary = summarizeSharedMemoryBudget(registry, 4, {
      registryPath: registry,
      isPidAlive: () => true,
      selfId: 'gate-run',
    });
    assert.equal(selfSummary.activeLanesFromOtherConsumers, 1, 'only the drain counts as "other"');
    assert.equal(selfSummary.admittedLanes, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P8: dead consumers are ignored; release removes; zero admission allowed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-budget-'));
  try {
    const registry = path.join(root, 'ram-consumers.json');
    registerMemoryConsumer(registry, 'dead-worker', 99999999, 4);
    const summary = summarizeSharedMemoryBudget(registry, 2, {
      registryPath: registry,
      isPidAlive: () => false,
    });
    assert.equal(summary.admittedLanes, 2, 'a dead consumer must not shrink the budget');
    assert.equal(summary.consumers.length, 0, 'stale dead entries are pruned');

    registerMemoryConsumer(registry, 'live-worker', process.pid, 4);
    const overSubscribed = summarizeSharedMemoryBudget(registry, 1, {
      registryPath: registry,
      isPidAlive: pid => pid === process.pid,
      selfId: 'someone-else',
    });
    assert.equal(overSubscribed.admittedLanes, 0, 'no spare lane must mean zero admission');

    releaseMemoryConsumer(registry, 'live-worker');
    const released = summarizeSharedMemoryBudget(registry, 3, {
      registryPath: registry,
      isPidAlive: pid => pid === process.pid,
    });
    assert.equal(released.consumers.length, 0, 'released + dead entries are not live consumers');
    assert.equal(released.admittedLanes, 3);

    // Re-registering the same id refreshes instead of double-counting.
    registerMemoryConsumer(registry, 'refresh', process.pid, 1);
    registerMemoryConsumer(registry, 'refresh', process.pid, 3);
    const refreshed = summarizeSharedMemoryBudget(registry, 4, {
      registryPath: registry,
      isPidAlive: pid => pid === process.pid,
      selfId: 'other',
    });
    assert.equal(refreshed.activeLanesFromOtherConsumers, 3, 'refresh replaces the lane count');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('atomic reservation cannot over-admit and corrupt state fails closed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-budget-'));
  try {
    const file = path.join(root,'ram.json');
    assert.equal(reserveMemoryConsumer(file,'first',101,1,1,alive),1);
    assert.equal(reserveMemoryConsumer(file,'second',102,1,1,alive),0);
    assert.equal(reserveMemoryConsumer(file,'first',102,3,1,alive),0);
    releaseMemoryConsumer(file,'first',101);
    assert.equal(reserveMemoryConsumer(file,'second',102,2,2,alive),2);
    fs.writeFileSync(file,'broken');
    assert.equal(reserveMemoryConsumer(file,'third',103,3,3,alive),0);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('reservation ownership prevents a stale worker from replacing or releasing a different PID',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ram-owner-'));
  try {
    const file=path.join(root,'ram.json');
    assert.equal(reserveMemoryConsumer(file,'owner',101,1,1,alive),1);
    registerMemoryConsumer(file,'owner',102,1);
    releaseMemoryConsumer(file,'owner',102);
    const current=summarizeSharedMemoryBudget(file,1,{registryPath:file,isPidAlive:alive});
    assert.equal(current.consumers[0]?.pid,101);
    assert.equal(current.admittedLanes,0);
    releaseMemoryConsumer(file,'owner',101);
    assert.equal(reserveMemoryConsumer(file,'next',102,1,1,alive),1);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
test('duplicate registry IDs fail closed',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ram-duplicate-'));
  try {
    const file=path.join(root,'ram.json');
    fs.writeFileSync(file,JSON.stringify({version:1,consumers:[{id:'same',pid:101,lanes:1,at:''},{id:'same',pid:102,lanes:1,at:''}]}));
    assert.equal(reserveMemoryConsumer(file,'new',103,4,1,alive),0);
    assert.equal(summarizeSharedMemoryBudget(file,4,{registryPath:file,isPidAlive:alive}).admittedLanes,0);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('independent processes compete for one lane without over-admission', {timeout:30_000}, async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ram-process-race-'));
  try {
    const file=path.join(root,'ram.json');
    const moduleUrl=new URL('../src/autoapply/shared-memory-budget.ts',import.meta.url).href;
    const script='import { reserveMemoryConsumer } from '+JSON.stringify(moduleUrl)+'; const [file,id]=process.argv.slice(1); console.log(JSON.stringify({pid:process.pid,admitted:reserveMemoryConsumer(file,id,process.pid,1,1,()=>true)}));';
    const run=promisify(execFile);
    // Synthetic liveness keeps reservations visible after child exit. No production
    // process inspection or application launch is performed.
    const children=await Promise.all(Array.from({length:4},(_,i)=>
      run(process.execPath,['--import','tsx','--input-type=module','-e',script,file,'worker-'+i],{timeout:20_000})));
    const results=children.map(child=>JSON.parse(child.stdout.trim()) as {pid:number;admitted:number});
    assert.equal(results.reduce((sum,r)=>sum+r.admitted,0),1);
    const current=summarizeSharedMemoryBudget(file,1,{registryPath:file,isPidAlive:alive});
    assert.equal(current.consumers.length,1);
    assert.equal(current.admittedLanes,0);
    assert.equal(current.consumers[0]?.pid,results.find(r=>r.admitted===1)?.pid);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('owned admission enforces fresh RAM floor and unique release capability',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'owned-ram-'));
 try{
  const file=path.join(root,'ram.json');
  assert.equal(reserveOwnedMemoryConsumer(file,'low',4,1,()=>MIN_SHARED_FREE_RAM_BYTES-1),null);
  assert.equal(reserveOwnedMemoryConsumer(file,'unknown',4,1,()=>NaN),null);
  const high=()=>4*1024**3;
  const first=reserveOwnedMemoryConsumer(file,'owned',1,1,high);
  assert.ok(first);
  assert.equal(reserveOwnedMemoryConsumer(file,'owned',4,1,high),null);
  assert.equal(reserveOwnedMemoryConsumer(file,'other',1,1,high),null);
  assert.equal(releaseOwnedMemoryConsumer({...first,ownerToken:'00000000-0000-0000-0000-000000000000'}),false);
  releaseMemoryConsumer(file,'owned',process.pid);
  registerMemoryConsumer(file,'owned',process.pid,1);
  assert.equal(summarizeSharedMemoryBudget(file,1,{registryPath:file,isPidAlive:()=>false}).admittedLanes,0);
  assert.equal(releaseOwnedMemoryConsumer(first),true);
  const second=reserveOwnedMemoryConsumer(file,'owned',1,1,high);
  assert.ok(second);
  assert.notEqual(second.ownerToken,first.ownerToken);
  assert.equal(releaseOwnedMemoryConsumer(first),false);
  assert.equal(releaseOwnedMemoryConsumer(second),true);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('owned crash reservation remains charged after actual subprocess exits', {timeout:30000}, async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'owned-ram-crash-'));
 try{
  const file=path.join(root,'ram.json');
  const moduleUrl=new URL('../src/autoapply/shared-memory-budget.ts',import.meta.url).href;
  const script='import { reserveOwnedMemoryConsumer } from '+JSON.stringify(moduleUrl)+'; const r=reserveOwnedMemoryConsumer(process.argv[1],"crashed-worker",1,1,()=>4*1024**3); if(!r)process.exit(2); console.log(JSON.stringify(r)); process.exit(0);';
  const result=await promisify(execFile)(process.execPath,['--import','tsx','--input-type=module','-e',script,file],{timeout:15000});
  const reservation=JSON.parse(result.stdout.trim());
  assert.equal(reservation.lanes,1);
  assert.notEqual(reservation.pid,process.pid);
  assert.equal(releaseOwnedMemoryConsumer(reservation),false);
  assert.equal(reserveOwnedMemoryConsumer(file,'replacement',1,1,()=>4*1024**3),null);
  assert.equal(summarizeSharedMemoryBudget(file,1,{registryPath:file,isPidAlive:()=>false}).admittedLanes,0);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

import { classifyProcessBirth, readProcessBirth, observeProcessBirth } from '../src/autoapply/process-birth.js';
test('process birth comparison does not confuse a recycled PID or unavailable probe with a matching process',()=>{
  assert.equal(classifyProcessBirth('win:100','win:100',false),'same_process');
  assert.equal(classifyProcessBirth('win:100','win:101',false),'pid_reused');
  assert.equal(classifyProcessBirth(undefined,'win:101',false),'unknown');
  assert.equal(classifyProcessBirth('win:100',undefined,false),'unknown');
  assert.equal(classifyProcessBirth('win:100',undefined,true),'pid_absent');
  assert.equal(classifyProcessBirth('win:100','win:100',true),'unknown');
  if(process.platform==='win32'||process.platform==='linux'){
    const birth=readProcessBirth(process.pid);
    assert.ok(birth,'current process creation identity must be readable on supported CI');
    assert.equal(observeProcessBirth(process.pid,birth),'same_process');
    assert.equal(observeProcessBirth(process.pid,birth+'-wrong'),'pid_reused');
  }
});
test('reservation reconciliation is read-only even when owner PID is absent or reused',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ram-inspect-'));
  try{
    const file=path.join(root,'registry.json');
    const reservation=reserveOwnedMemoryConsumer(file,'worker-private-id',1,1,()=>4*1024**3);
    assert.ok(reservation);
    const original=fs.readFileSync(file,'utf8');
    for(const status of ['same_process','pid_reused','pid_absent','unknown'] as const){
      const result=inspectMemoryReservations(file,()=>status);
      assert.equal(result.state,'observed');
      assert.deepEqual(result.reservations,[{pid:process.pid,lanes:1,owned:true,birthStatus:status,action:'retain'}]);
      assert.equal(fs.readFileSync(file,'utf8'),original);
      assert.ok(!JSON.stringify(result).includes(reservation.ownerToken));
      assert.ok(!JSON.stringify(result).includes('worker-private-id'));
    }
    assert.equal(releaseOwnedMemoryConsumer(reservation),true);
    fs.writeFileSync(file,'corrupt');
    assert.equal(inspectMemoryReservations(file).state,'unavailable');
    assert.equal(fs.readFileSync(file,'utf8'),'corrupt');
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
