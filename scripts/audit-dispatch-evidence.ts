/** Run locally against a snapshot or the read-only queue. Never updates status or submits. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openQueueDatabase } from '../src/autoapply/queue-connection.js';
import { classifyDispatchEvidence, type EvidenceVerdict } from './lib/dispatch-evidence-audit.js';

const dbPath = path.resolve(process.argv[2] || 'state/autoapply/portal-review/queue.sqlite');
const output = path.resolve(process.argv[3] || 'out/dispatch-evidence-audit.json');
if (!fs.existsSync(dbPath)) throw new Error('Queue database missing; no data was changed');
if (dbPath === output || fs.existsSync(output)) throw new Error('Use a new report path; no existing files are overwritten');
const db = openQueueDatabase(dbPath, true);
const counts: Record<EvidenceVerdict, number> = { recorded_receipt_review: 0, uncertain_dispatch: 0, malformed_payload: 0, no_dispatch_evidence: 0 };
const items: Array<{ rowHash: string; verdict: EvidenceVerdict }> = [];
try {
  const stmt = db.prepare('SELECT id, payload FROM applications');
  for (const row of stmt.iterate()) {
    const verdict = classifyDispatchEvidence(typeof row.payload === 'string' ? row.payload : null);
    counts[verdict]++;
    if (verdict !== 'no_dispatch_evidence') {
      items.push({ rowHash: createHash('sha256').update(String(row.id)).digest('hex'), verdict });
    }
  }
} finally { db.close(); }
fs.mkdirSync(path.dirname(output), {recursive:true});
fs.writeFileSync(output, JSON.stringify({ generatedAt: new Date().toISOString(), independentlyVerified: 0, counts, items },null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({counts, independentlyVerified:0, databaseChanged:false, submitted:0}));
