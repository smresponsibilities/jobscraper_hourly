import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mapLimitByKey, readBoundedResponse } from '../src/fetchers/util.js';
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
  const db=new DatabaseSync(':memory:'); initState(db);
  const job={id:'job-1',title:'Engineer'} as Job;
  enqueue(db,[job]); enqueue(db,[job]);
  assert.equal(pending(db).length,1);
  // SMTP failed: no acknowledgement; the next attempt sees the same row.
  assert.deepEqual(pending(db),[job]);
  acknowledge(db,[job.id]); enqueue(db,[job]);
  assert.equal(pending(db).length,0); db.close();
});
test('cold floor, hard cap and expiry',()=>{
  const now=Date.parse('2026-11-30T00:00:00Z');
  const boards=Array.from({length:16458},(_,i)=>({name:String(i),ats:'greenhouse',token:String(i),industry:'tech',lastIndiaAt:i<7994?new Date(now).toISOString():undefined} as Company));
  const pick=selectBoards(boards,{},8000,now);
  assert.equal(pick.polling.length,8000); assert.equal(pick.cold,3200);
  assert.equal(selectBoards(boards,{},8000,now+4*86400000).hot,0);
});
