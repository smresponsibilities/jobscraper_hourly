import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { acquireWorkerLock, releaseWorkerLock } from './worker-lock.js';

test('simultaneous stale-lock reclamation permits exactly one live worker', { timeout: 20000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-race-'));
  const lockPath = path.join(root, 'worker.lock');
  fs.writeFileSync(lockPath, JSON.stringify({pid:99999999,startedAt:new Date(0).toISOString()}));
  const moduleUrl = pathToFileURL(path.resolve('src/autoapply/worker-lock.ts')).href;
  const children: ChildProcess[] = [];
  try {
    const ready = [];
    for (let i=0;i<3;i++) {
      const source = `import {acquireWorkerLock,releaseWorkerLock} from ${JSON.stringify(moduleUrl)};
        const file=process.argv[1];
        process.once('message',()=>{
          const acquired=acquireWorkerLock(file,pid=>{try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}});
          process.once('message',()=>{if(acquired)releaseWorkerLock(file);process.disconnect();});
          process.send({acquired,pid:process.pid});
        });
        process.send({ready:true});`;
      const child = spawn(process.execPath,['--import','tsx','--input-type=module','-e',source,lockPath],{stdio:['ignore','ignore','inherit','ipc'],windowsHide:true});
      children.push(child);
      ready.push(once(child,'message'));
    }
    await Promise.all(ready);
    const results = children.map(child=>once(child,'message'));
    for (const child of children) child.send('acquire');
    const claims = (await Promise.all(results)).map(([claim])=>claim as {acquired:boolean;pid:number});
    const owners = claims.filter(claim=>claim.acquired);
    assert.equal(owners.length,1);
    assert.equal(JSON.parse(fs.readFileSync(lockPath,'utf8')).pid,owners[0]!.pid);
    const exits = children.map(child=>once(child,'exit'));
    for (const child of children) child.send('release');
    await Promise.all(exits);
    assert.equal(fs.existsSync(lockPath),false);
    assert.equal(acquireWorkerLock(lockPath,()=>true),true);
    releaseWorkerLock(lockPath);
  } finally {
    for (const child of children) if (child.exitCode===null) child.kill();
    fs.rmSync(root,{recursive:true,force:true});
  }
});
