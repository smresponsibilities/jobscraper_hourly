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
