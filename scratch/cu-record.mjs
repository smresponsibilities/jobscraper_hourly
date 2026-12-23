// scratch/cu-record.mjs — record a cdp-manual receipt via canonical recordManualConfirmation.
// Usage: node scratch/cu-record.mjs <id> <company> <title> <confirmationUrl> [screenshot]
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { recordManualConfirmation } from './record-manual-confirm.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const DB_PATH = path.join(REPO_ROOT, 'state/autoapply/portal-review/queue.sqlite');

const [id, company, title, url, explicitShot] = process.argv.slice(2);
if (!id || !url) {
  console.error('usage: cu-record.mjs <id> <company> <title> <confirmationUrl> [screenshot]');
  process.exit(1);
}

const shotRel = explicitShot || `out/manual-cu/receipts/${id}.png`;
const res = recordManualConfirmation(id, url, shotRel, company || '', title || '');
if (!res.ok) {
  console.error(res.message);
  process.exit(res.code || 1);
}

// Backfill payload receipt if row had been marked applied by an older writer without payload.receipt
if (res.alreadyApplied && fs.existsSync(path.resolve(REPO_ROOT, shotRel))) {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 15000');
  try {
    const row = db.prepare('SELECT id, payload FROM applications WHERE id = ?').get(res.id);
    let p = {};
    try { p = JSON.parse(row?.payload || '{}'); } catch {}
    if (!p.receipt) {
      const now = new Date().toISOString();
      p.receipt = {
        source: 'manual_computer_use_confirmation',
        at: now,
        confirmationUrl: `${String(url).replace(/\/?$/, '')}/confirmation`,
        screenshot: shotRel,
        method: 'cdp-manual-computer-use',
      };
      p.submissionAttempted = true;
      p.submissionPhase = p.submissionPhase || 'q02_dispatch_sent';
      p.appliedAt = p.appliedAt || now;
      db.prepare('UPDATE applications SET payload = ? WHERE id = ?').run(JSON.stringify(p), row.id);
    }
  } finally {
    try { db.close(); } catch {}
  }
}

console.log(res.message);
