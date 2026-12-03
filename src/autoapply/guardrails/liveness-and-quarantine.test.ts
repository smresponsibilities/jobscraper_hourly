import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AtsEgressGate } from './ats-rate-limiter.js';
import { checkJobUrlLiveness, sweepBatchLiveness } from './liveness-sweeper.js';
import { isHostReadyForRequest, markHostOutcome } from '../session-pool.js';

void test('TKT-1001: checkJobUrlLiveness detects closed Greenhouse JSON, HTTP 404, and Breezy HTML closed markers without browser', async () => {
  const closedGh = await checkJobUrlLiveness(
    'greenhouse',
    'https://boards.greenhouse.io/acme/jobs/999',
    {
      fetcher: () =>
        Promise.resolve({ status: 404, ok: false, url: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs/999' }),
    }
  );
  assert.equal(closedGh.live, false);
  assert.equal(closedGh.reason, 'job_closed');

  const closedBreezy = await checkJobUrlLiveness(
    'breezy',
    'https://acme.breezy.hr/p/abc123',
    {
      fetcher: () =>
        Promise.resolve({
          status: 200,
          ok: true,
          text: () => Promise.resolve('<html><body>Sorry, this position has been filled and is closed.</body></html>'),
        }),
    }
  );
  assert.equal(closedBreezy.live, false);
  assert.equal(closedBreezy.reason, 'closed_posting_marker');

  const openBreezy = await checkJobUrlLiveness(
    'breezy',
    'https://acme.breezy.hr/p/open123',
    {
      fetcher: () =>
        Promise.resolve({
          status: 200,
          ok: true,
          text: () => Promise.resolve('<html><body><h1>Software Engineer</h1><form>Apply</form></body></html>'),
        }),
    }
  );
  assert.equal(openBreezy.live, true);
});

void test('TKT-1001: ATS CAPTCHA quarantine locks ATS for 12h after 3 challenges and visual_captcha locks host for 24h', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt-1001-quarantine-'));
  try {
    const gate = new AtsEgressGate('smartrecruiters', path.join(tmpDir, 'egress'));
    const now = 1_700_000_000_000;
    gate.recordCaptchaChallenge(now);
    gate.recordCaptchaChallenge(now + 60_000);
    assert.equal(gate.checkAllowed(now + 120_000).reason, 'cooldown_active');
    const st3 = gate.recordCaptchaChallenge(now + 120_000);
    assert.ok(st3.cooldownUntilMs >= now + 120_000 + 12 * 60 * 60_000);

    const hostHealthPath = path.join(tmpDir, 'host-health.json');
    const leverUrl = 'https://jobs.lever.co/drivetrain/abc-123';
    assert.equal(isHostReadyForRequest(leverUrl, 45_000, hostHealthPath), true);
    markHostOutcome(leverUrl, 'visual_captcha', hostHealthPath);
    assert.equal(isHostReadyForRequest(leverUrl, 45_000, hostHealthPath), false);
    const saved = JSON.parse(fs.readFileSync(hostHealthPath, 'utf8')) as Record<string, { backoffUntil: number }>;
    assert.ok((saved['jobs.lever.co/drivetrain']?.backoffUntil ?? 0) >= Date.now() + 23 * 60 * 60_000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test('TKT-1101: sweepBatchLiveness filters closed jobs concurrently and preserves open jobs', async () => {
  const jobs = [
    { id: '1', ats: 'greenhouse', url: 'https://boards.greenhouse.io/a/jobs/1' },
    { id: '2', ats: 'lever', url: 'https://jobs.lever.co/b/closed' },
    { id: '3', ats: 'ashby', url: 'https://jobs.ashbyhq.com/c/3' },
  ];
  const swept = await sweepBatchLiveness(jobs, 2, (_ats, url) =>
    Promise.resolve(url.includes('closed') ? { live: false, reason: 'job_closed' } : { live: true })
  );
  assert.deepEqual(
    swept.live.map((j) => j.id).sort(),
    ['1', '3']
  );
  assert.deepEqual(swept.closed.map((c) => c.job.id), ['2']);
  assert.equal(swept.closed[0]?.reason, 'job_closed');
});
