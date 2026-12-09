import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AutoaplyQueueManager } from './autoaply.js';

test('filtered queue reads exclude cached jobs changed by another writer', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'queue-selection-'));
  const config = { statePath: path.join(root, 'queue.json'), candidateId: 'fixture' };
  const reader = new AutoaplyQueueManager(config);
  const writer = new AutoaplyQueueManager(config);
  try {
    const job = reader.enqueue({ externalJobId: '1', title: 'Engineer', company: 'Synthetic', jobUrl: 'https://example.test/jobs/1', postedAt: new Date().toISOString() });
    assert.deepEqual(reader.list('queued').map(item => item.id), [job.id]);
    writer.list('queued');
    writer.skip(job.id, 'closed_at_source');
    assert.deepEqual(reader.list('queued'), []);
    assert.equal(reader.list('skipped')[0]?.id, job.id);
    assert.equal(reader.list()[0]?.status, 'skipped');
  } finally {
    reader.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
});
