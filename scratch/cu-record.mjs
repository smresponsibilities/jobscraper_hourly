// scratch/cu-record.mjs — record a cdp-manual receipt: ledger append + queue applied. Usage: node scratch/cu-record.mjs <id> <company> <title> <confirmationUrl>
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [id, company, title, url] = process.argv.slice(2);
if (!id || !url) { console.error('usage: cu-record.mjs <id> <company> <title> <confirmationUrl>'); process.exit(1); }
const at = new Date().toISOString();
const shot = 'out/manual-cu/receipts/' + id + '.png';
if (!fs.existsSync('D:/Jobscraper-next/out/manual-cu/receipts')) fs.mkdirSync('D:/Jobscraper-next/out/manual-cu/receipts', { recursive: true });
if (fs.existsSync('D:/Jobscraper-next/' + shot)) {
  const line = JSON.stringify({ at, id, company, title, url, confirmationUrl: url, screenshot: shot, outcome: 'applied_confirmed', method: 'cdp-manual', lane: 0 });
  fs.appendFileSync('D:/Jobscraper-next/out/manual-cu/ledger.jsonl', line + '\n');
  console.log('LEDGER_OK');
} else {
  console.log('NO_RECEIPT_PNG - not recording');
  process.exit(1);
}
const db = new DatabaseSync('D:/Jobscraper-next/state/autoapply/portal-review/queue.sqlite');
const r = db.prepare("UPDATE applications SET status='applied', last_error='' WHERE id=? AND status='queued'").run(id);
console.log('QUEUE_UPDATED rows=' + r.changes);
db.close();
