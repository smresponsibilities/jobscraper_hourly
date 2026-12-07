// One local coordinator shared by agents. Job IDs are immutable queue row IDs.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export function run(db, [action, batch, arg, status, evidence]) {
  if (!/^[\w-]{1,80}$/.test(batch || '')) throw Error('Expected a stable batch name');
  db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS jobs(batch TEXT,id TEXT PRIMARY KEY,position INTEGER,state TEXT,token TEXT,evidence TEXT)');
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = () => db.prepare('SELECT id,state FROM jobs WHERE batch=? ORDER BY position').all(batch);
    let result;
    if (action === 'init') {
      const ids = JSON.parse(fs.readFileSync(arg,'utf8').replace(/^\uFEFF/,''));
      if (!Array.isArray(ids) || !ids.length || !ids.every(id=>typeof id==='string' && /^[\w-]{1,128}$/.test(id)) || new Set(ids).size!==ids.length) throw Error('Expected a JSON array of distinct queue IDs');
      const existing = rows();
      if (existing.length && JSON.stringify(existing.map(r=>r.id))!==JSON.stringify(ids)) throw Error('Batch already has a different manifest');
      if (!existing.length) for (const [i,id] of ids.entries()) db.prepare("INSERT INTO jobs(batch,id,position,state) VALUES(?,?,?,'pending')").run(batch,id,i);
      result={target:ids.length};
    } else {
      const list=rows();
      if (!list.length) throw Error('Unknown batch');
      if (action==='next') {
        const active=db.prepare("SELECT id,batch FROM jobs WHERE state='claimed' LIMIT 1").get();
        const next=list.find(r=>r.state==='pending');
        if (active) result={action:'wait',...active};
        else if (!next) result={action:'complete',target:list.length};
        else {
          const token=randomUUID();
          db.prepare("UPDATE jobs SET state='claimed', token=? WHERE id=?").run(token,next.id);
          result={action:'handhold',id:next.id,token};
        }
      } else if(action==='finish') {
        if (!['review_ready','human_needed','uncertain','confirmed','failed'].includes(status) || !evidence || !fs.statSync(evidence).isFile()) throw Error('Expected an outcome and an existing evidence file');
        if (!db.prepare("UPDATE jobs SET state=?,evidence=?,token=NULL WHERE batch=? AND token=? AND state='claimed'").run(status,path.resolve(evidence),batch,arg).changes) throw Error('Stale or incorrect claim');
        result={recorded:status};
      } else if(action==='status') result={target:list.length,counts:Object.fromEntries(db.prepare('SELECT state,count(*) n FROM jobs WHERE batch=? GROUP BY state').all(batch).map(r=>[r.state,r.n]))};
      else throw Error('Expected init, next, finish or status');
    }
    db.exec('COMMIT');
    return result;
  } catch(e){db.exec('ROLLBACK'); throw e;}
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const root=fileURLToPath(new URL('../out/',import.meta.url));
  fs.mkdirSync(root,{recursive:true});
  const db=new DatabaseSync(path.join(root,'agent-handholds.sqlite'));
  try{console.log(JSON.stringify(run(db,process.argv.slice(2))));}catch(e){console.error(e.message);process.exitCode=1;}finally{db.close();}
}
