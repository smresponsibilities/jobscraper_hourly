import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectDiversifiedMultiLaneChunk } from '../../scripts/run-overnight-marathon.js';
import type { AutoaplyJobItem } from './types.js';

test('batch selects other ready tenants instead of repeated cooldown candidates', () => {
  const job = (id: string, tenant: string, company: string) => ({
    id, company, title: 'Software Engineer', location: 'Bengaluru, India',
    jobUrl: `https://boards.greenhouse.io/${tenant}/jobs/${id}`,
    status: 'queued',
  } as AutoaplyJobItem);
  const jobs = [job('1', 'first', 'FirstProduct'), job('2', 'first', 'FirstProduct'),
    job('3', 'second', 'SecondProduct'), job('4', 'third', 'FirstProduct'),
    job('5', 'cooling', 'CoolingProduct')];
  assert.deepEqual(selectDiversifiedMultiLaneChunk(jobs, 5, url => !url.includes('/cooling/')).map(item => item.id), ['1', '3']);
  assert.equal(jobs[1]?.status, 'queued', 'duplicates remain available for later batches');
});
