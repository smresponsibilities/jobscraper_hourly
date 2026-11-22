import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fastApiPreflightCheck } from './tiered-fetcher.js';

test('a stalled public posting request falls back to browser verification', async () => {
  let aborted = false;
  const fetcher = (_url: string, init?: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
    if (init?.signal?.aborted) return reject(new Error('aborted'));
    const safety = setTimeout(() => reject(new Error('no abort signal')), 1000);
    init?.signal?.addEventListener('abort', () => { aborted = true; clearTimeout(safety); reject(new Error('aborted')); }, { once: true });
  });
  const result = await fastApiPreflightCheck('https://boards.greenhouse.io/fixture/jobs/12345', { fetcher, timeoutMs: 25 });
  assert.equal(result.status, 'eligible');
  assert.equal(result.reason, 'api_fetch_failed');
  assert.equal(aborted, true);
});

test('FIX 2: Workday CXS preflight strips trailing /apply from URL path', async () => {
  let requestedEndpoint = '';
  const fetcher = async (url: string) => {
    requestedEndpoint = url;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        open: true,
        jobPostingInfo: { title: 'Oracle PLSQL Engineer', jobDescription: 'Develop database systems', canApply: true },
      }),
      text: async () => JSON.stringify({
        open: true,
        jobPostingInfo: { title: 'Oracle PLSQL Engineer', jobDescription: 'Develop database systems', canApply: true },
      }),
    };
  };
  const result = await fastApiPreflightCheck(
    'https://example.myworkdayjobs.com/en-US/Careers/job/San-Jose-CA/Oracle-Plsql-Engineer_JR0310299-1/apply',
    { fetcher }
  );
  assert.equal(
    requestedEndpoint,
    'https://example.myworkdayjobs.com/wday/cxs/example/Careers/job/San-Jose-CA/Oracle-Plsql-Engineer_JR0310299-1'
  );
  assert.equal(result.status, 'eligible');
  assert.equal(result.title, 'Oracle PLSQL Engineer');
});

test('FIX 2: Workday CXS preflight skips closed jobs in 200ms when canApply=false or open=false', async () => {
  const fetcher = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      open: false,
      jobPostingInfo: { title: 'Closed Role', canApply: false },
    }),
    text: async () => JSON.stringify({
      open: false,
      jobPostingInfo: { title: 'Closed Role', canApply: false },
    }),
  });
  const result = await fastApiPreflightCheck(
    'https://example.myworkdayjobs.com/en-US/Careers/job/San-Jose-CA/Role_123',
    { fetcher }
  );
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'job_closed');
});

test('FIX 2: Workday CXS preflight defers 503 maintenance response in 200ms', async () => {
  const fetcher = async () => ({
    ok: false,
    status: 503,
    url: 'https://example.myworkdayjobs.com/maintenance-page',
    text: async () => '<html><body>This service is temporarily unavailable / undergoing scheduled maintenance</body></html>',
  });
  const result = await fastApiPreflightCheck(
    'https://example.myworkdayjobs.com/en-US/Careers/job/San-Jose-CA/Role_123',
    { fetcher }
  );
  assert.equal(result.status, 'retry');
  assert.equal(result.reason, 'service_temporarily_unavailable');
  assert.equal(result.httpStatus, 503);
});

test('Workday CXS preflight caps default timeout to 2500ms (never wastes 5000ms)', async () => {
  const start = Date.now();
  let abortedAt = 0;
  const fetcher = async (_url: string, init?: { signal?: AbortSignal }) => {
    return new Promise<never>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        abortedAt = Date.now();
        reject(new Error('aborted'));
      });
    });
  };
  const result = await fastApiPreflightCheck(
    'https://example.myworkdayjobs.com/en-US/Careers/job/San-Jose-CA/Role_123',
    { fetcher }
  );
  assert.equal(result.status, 'eligible');
  assert.equal(result.reason, 'api_fetch_failed');
  const elapsed = abortedAt - start;
  assert.ok(elapsed >= 2400 && elapsed < 4500, `Expected ~2500ms timeout for Workday CXS, took ${elapsed}ms`);
});

test('Workday CXS preflight does NOT skip or defer on HTTP 429 (falls through to Patchright)', async () => {
  const fetcher = async () => ({
    ok: false,
    status: 429,
    statusText: 'Too Many Requests',
    text: async () => '<html><body>429 Too Many Requests</body></html>',
  });
  const result = await fastApiPreflightCheck(
    'https://example.myworkdayjobs.com/en-US/Careers/job/San-Jose-CA/Role_123',
    { fetcher }
  );
  assert.equal(result.status, 'eligible');
  assert.equal(result.reason, 'api_http_429');
  assert.equal(result.httpStatus, 429);
});

test('Workday CXS preflight skips closed jobs on HTTP 403 / 404 / 410', async () => {
  for (const status of [403, 404, 410]) {
    const fetcher = async () => ({
      ok: false,
      status,
      text: async () => 'Not Found',
    });
    const result = await fastApiPreflightCheck(
      'https://example.myworkdayjobs.com/en-US/Careers/job/San-Jose-CA/Role_123',
      { fetcher }
    );
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'job_closed');
    assert.equal(result.httpStatus, status);
  }
});
