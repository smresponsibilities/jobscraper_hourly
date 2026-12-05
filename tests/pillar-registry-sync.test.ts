import assert from 'node:assert/strict';
import test from 'node:test';
import { missingBoards } from '../scripts/sync-github-actions-pillars.js';
import type { Company } from '../src/types.js';

test('registry sync preserves local boards and adds each distinct remote site once', () => {
  const board: Company = { ats: 'workday', token: 'tenant', site: 'US', name: 'Local', industry: 'tech' };
  const india = { ...board, site: 'India' };
  assert.deepEqual(missingBoards([board], [india, { ...board, token: 'TENANT' }, india]), [india]);
  assert.throws(() => missingBoards({} as Company[], [india]));
});
