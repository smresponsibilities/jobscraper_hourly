// Test-only preload, intentionally tracked so a clean checkout can run CI.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Each test process gets a separate temporary root; child processes inherit
// its environment. Never write to a developer's normal temp fixture directory.
const base = process.env.JOBSCRAPER_TEST_TMP_BASE || tmpdir();
const root = mkdtempSync(path.join(base, 'jobscraper-test-'));
process.env.JOBSCRAPER_TEST_TMP_BASE = base;
process.env.TMPDIR = root;
process.env.TMP = root;
process.env.TEMP = root;
process.env.AUTOAPPLY_DISABLE_HITL_POPUP = process.env.AUTOAPPLY_DISABLE_HITL_POPUP || '1';

process.on('exit', () => {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch (error) { console.warn('Test temp cleanup failed:', error.message); }
});
