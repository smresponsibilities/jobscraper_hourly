import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite', { readOnly: true });

console.log('--- STATUS BREAKDOWN ---');
console.log(db.prepare("SELECT status, count(*) as count FROM applications GROUP BY status").all());

console.log('--- FAILED REASONS ---');
console.log(db.prepare("SELECT last_error, count(*) as count FROM applications WHERE status = 'failed' GROUP BY last_error ORDER BY count DESC LIMIT 15").all());

console.log('--- SAMPLE PAYLOADS (PAUSED) ---');
const samplePaused = db.prepare("SELECT payload FROM applications WHERE status = 'paused_for_review' LIMIT 5").all();
for (const row of samplePaused) {
  try {
    const p = JSON.parse((row as any).payload);
    console.log({ id: p.id, title: p.title, url: p.url, reviewKind: p.reviewKind, reason: p.reason, error: p.error });
  } catch {
    console.log(row);
  }
}

console.log('--- SAMPLE PAYLOADS (FAILED) ---');
const sampleFailed = db.prepare("SELECT payload FROM applications WHERE status = 'failed' LIMIT 5").all();
for (const row of sampleFailed) {
  try {
    const p = JSON.parse((row as any).payload);
    console.log({ id: p.id, title: p.title, url: p.url, reason: p.reason, error: p.error });
  } catch {
    console.log(row);
  }
}
