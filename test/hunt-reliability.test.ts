import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AtsCircuit, backoffMs } from '../src/hunt-health.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mapLimitByKey, readBoundedResponse, boundedFetch } from '../src/fetchers/util.js';
import { initState, enqueue, pending, acknowledge } from '../scripts/hunt-state.js';
import { selectBoards } from '../src/select-boards.js';
import type { Company, Job } from '../src/types.js';

test('10,000 boards: bounded global and host concurrency; discard 500k synthetic postings', async () => {
  const boards=Array.from({length:10000},(_,i)=>i);
  let active=0, peak=0, raw=0; const per=new Map<number,number>();
  const results=await mapLimitByKey(boards,i=>String(i%100),()=>2,async i=>{
    const key=i%100; active++; peak=Math.max(peak,active);
    per.set(key,(per.get(key)??0)+1); assert.ok(per.get(key)!<=2);
    await Promise.resolve();
    const postings=Array.from({length:50},(_,j)=>({title:'job '+j,html:'<p>'+('x'.repeat(4096))+i+j+'</p>'}));
    raw+=postings.length;
    const count=postings.filter(p=>p.title==='job 0').length;
    active--; per.set(key,per.get(key)!-1); return count;
  },32,64);
  assert.equal(raw,500000); assert.equal(results.length,10000); assert.ok(peak<=64);
  assert.ok(process.memoryUsage().heapUsed<300*1024*1024);
});
test('response byte cap rejects an oversized decompressed body', async()=>{
  assert.equal(await readBoundedResponse(new Response('abc'),3),'abc');
  await assert.rejects(readBoundedResponse(new Response('abcd'),3),/byte limit/);
});
test('outbox survives SMTP failure until acknowledgement, deduplicates retries',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'hunt-outbox-'));
  const dbPath=path.join(dir,'state.db');
  try {
    let db=new DatabaseSync(dbPath); initState(db);
    const job={id:'job-1',title:'Engineer'} as Job;
    enqueue(db,[job]); enqueue(db,[job]);
    assert.equal(pending(db).length,1);
    // SMTP failed: process exits before acknowledgement.
    db.close(); db=new DatabaseSync(dbPath);
    assert.deepEqual(pending(db),[job]);
    acknowledge(db,[job.id]); enqueue(db,[job]);
    db.close(); db=new DatabaseSync(dbPath);
    assert.equal(pending(db).length,0); db.close();
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('cold floor, hard cap and expiry',()=>{
  const now=Date.parse('2026-11-30T00:00:00Z');
  const boards=Array.from({length:16458},(_,i)=>({name:String(i),ats:'greenhouse',token:String(i),industry:'tech',lastIndiaAt:i<7994?new Date(now).toISOString():undefined} as Company));
  const pick=selectBoards(boards,{},8000,now);
  assert.equal(pick.polling.length,8000); assert.equal(pick.cold,3200);
  assert.equal(selectBoards(boards,{},8000,now+4*86400000).hot,0);
});

test('local HTTP scale: 10,000 boards, 500,000 postings, bounded decoded bodies', {timeout:120000}, async()=>{
  const body=JSON.stringify(Array.from({length:50},(_,i)=>({title:'job '+i,html:'<p>'+('x'.repeat(1024))+'</p>'})));
  const server=createServer((_req,res)=>{res.setHeader('content-type','application/json');res.end(body);});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const address=server.address(); assert.ok(address && typeof address!=='string');
  const url='http://127.0.0.1:'+address.port;
  let count=0, peak=0;
  try {
    const results=await mapLimitByKey(Array.from({length:10000},(_,i)=>i),i=>String(i%100),()=>2,async i=>{
      const response=await fetch(url+'/'+i);
      const rows=JSON.parse(await readBoundedResponse(response)) as {title:string}[];
      count+=rows.length; peak=Math.max(peak,process.memoryUsage().heapUsed);
      return rows.filter(j=>j.title==='job 0').length;
    },32,64);
    assert.equal(count,500000); assert.equal(results.length,10000);
    assert.ok(peak<300*1024*1024,'sampled peak heap '+peak);
    console.log('HTTP scale sampled peak heap MiB:',Math.ceil(peak/1048576));
  } finally {server.closeAllConnections(); server.close();}
});
test('circuit pauses only blocked lane; backoff bounded; pin and cooldown honored',()=>{
  const circuit=new AtsCircuit();
  for(let i=0;i<19;i++)circuit.record('workable',i<7);
  assert.equal(circuit.isOpen('workable'),false);
  circuit.record('workable',false);
  assert.equal(circuit.isOpen('workable'),true);
  assert.equal(circuit.isOpen('greenhouse'),false);
  assert.equal(backoffMs(1),1800000); assert.equal(backoffMs(100),86400000);
  const now=Date.now();
  const boards=['a','b','c'].map(token=>({name:token,ats:'greenhouse',token,industry:'tech'} as Company));
  const selected=selectBoards(boards,{'greenhouse:a:':{backoffUntil:new Date(now+1000).toISOString()}},2,now,new Set(['greenhouse:a:','greenhouse:b:']));
  assert.equal(selected.pinned,1); assert.equal(selected.polling[0]?.token,'b'); assert.ok(!selected.polling.some(c=>c.token==='a'));
});

test('transport semaphore holds until body drain across nested adapter fan-out', {timeout:30000}, async()=>{
  let active=0,peak=0;
  const server=createServer((_req,res)=>{
    active++; peak=Math.max(peak,active);
    res.writeHead(200,{'content-type':'application/json'});res.write('[');
    setTimeout(()=>{active--;res.end('1]');},20);
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const address=server.address();assert.ok(address&&typeof address!=='string');
  try {
    const url='http://127.0.0.1:'+address.port;
    const rows=await Promise.all(Array.from({length:200},()=>boundedFetch(url).then(r=>r.json())));
    assert.equal(rows.length,200);assert.ok(peak<=64,'peak '+peak);
    console.log('Transport test max simultaneous HTTP bodies:',peak);
  } finally {server.closeAllConnections();server.close();}
});
