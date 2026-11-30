import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { renderEmail, subject } from '../src/email.js';
import { isFreshEnough } from '../src/filter.js';
import type { Job } from '../src/types.js';

const stateFiles = [
  'state/seen.json', 'state/board-state.json', 'state/multiloc.json',
  'state/outage.json', 'state/host-stats.json', 'state/reposts.json',
  'state/board-volumes.json', 'state/volume-drops.json',
  'state/dead-board-slugs.json', 'state/verified-live-boards.json', 'data/jobs.json',
];
export function initState(db: DatabaseSync) {
  db.exec("PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS snapshots (path TEXT PRIMARY KEY, json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS alert_outbox (job_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','sent')), created_at TEXT NOT NULL, sent_at TEXT); CREATE TABLE IF NOT EXISTS harvest_queue (url TEXT PRIMARY KEY, payload_json TEXT NOT NULL, last_seen_at TEXT NOT NULL);");
}
function transaction(db: DatabaseSync, fn: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
}
export function enqueue(db: DatabaseSync, jobs: Job[]) {
  const put = db.prepare("INSERT OR IGNORE INTO alert_outbox VALUES (?, ?, 'pending', ?, NULL)");
  transaction(db, () => { for (const job of jobs) put.run(job.id, JSON.stringify(job), new Date().toISOString()); });
}
export function pending(db: DatabaseSync): Job[] {
  return (db.prepare("SELECT payload_json FROM alert_outbox WHERE status='pending' ORDER BY job_key").all() as {payload_json: string}[]).map(row => JSON.parse(row.payload_json) as Job);
}
export function acknowledge(db: DatabaseSync, ids: string[]) {
  const mark = db.prepare("UPDATE alert_outbox SET status='sent', sent_at=? WHERE job_key=? AND status='pending'");
  transaction(db, () => { for (const id of ids) mark.run(new Date().toISOString(), id); });
}
function snapshot(db: DatabaseSync) {
  const put = db.prepare('INSERT OR REPLACE INTO snapshots VALUES (?,?)');
  transaction(db, () => {
    for (const name of stateFiles) {
      if (!fs.existsSync(name)) continue;
      const json = fs.readFileSync(name, 'utf8'); JSON.parse(json);
      put.run(name, json);
    }
  });
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as {busy:number};
  if (checkpoint.busy !== 0) throw new Error('SQLite checkpoint busy');
}
function hydrate(db: DatabaseSync) {
  const get = db.prepare('SELECT json FROM snapshots WHERE path=?');
  for (const name of stateFiles) {
    const row = get.get(name) as {json: string} | undefined;
    if (!row) continue;
    JSON.parse(row.json);
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name + '.tmp', row.json);
    fs.renameSync(name + '.tmp', name);
  }
}
function main() {
  fs.mkdirSync('state', { recursive: true });
  const db = new DatabaseSync('state/jobscraper.db');
  try {
    if (process.argv[2] === 'verify') {
      const rows = db.prepare('PRAGMA integrity_check').all() as {integrity_check:string}[];
      if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') throw new Error('SQLite integrity check failed');
      for (const table of ['snapshots','alert_outbox','harvest_queue']) {
        if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)) throw new Error('Missing state table '+table);
      }
      console.log('SQLite integrity_check: ok');
      return;
    }
    initState(db);
    switch (process.argv[2]) {
      case 'hydrate': hydrate(db); break;
      case 'snapshot': snapshot(db); break;
      case 'prepare': {
        const receipt = JSON.parse(fs.readFileSync('out/hunt-receipt.json','utf8'));
        if (receipt.emailCount > 0) enqueue(db, JSON.parse(fs.readFileSync('out/matches.json','utf8')));
        const jobs = pending(db);
        fs.writeFileSync('out/outbox-ids.json', JSON.stringify(jobs.map(j=>j.id)));
        const fresh = jobs.filter(j=>isFreshEnough(j.postedAt));
        const stale = jobs.filter(j=>!isFreshEnough(j.postedAt));
        if (jobs.length) fs.writeFileSync('out/email.html', renderEmail(fresh,stale));
        console.log('Outbox pending digest count: '+jobs.length);
        if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'count='+jobs.length+'\nsubject='+subject(fresh,stale).replace(/[\r\n]/g,' ')+'\n');
        break;
      }
      case 'ack': acknowledge(db, JSON.parse(fs.readFileSync('out/outbox-ids.json','utf8'))); break;
      case 'harvest': {
        const rows = JSON.parse(fs.readFileSync('out/harvest-jobs.json','utf8')) as {url:string}[];
        const put = db.prepare('INSERT INTO harvest_queue VALUES (?,?,?) ON CONFLICT(url) DO UPDATE SET payload_json=excluded.payload_json,last_seen_at=excluded.last_seen_at');
        transaction(db, () => { for (const row of rows) { if (!row.url) throw new Error('Missing harvested URL'); put.run(row.url,JSON.stringify(row),new Date().toISOString()); } });
        console.log('Durable harvest rows: '+rows.length);
        break;
      }
      default: throw new Error('Unknown state command');
    }
  } finally { db.close(); }
}
if (process.argv[1] && fileURLToPath(import.meta.url)===path.resolve(process.argv[1])) main();
