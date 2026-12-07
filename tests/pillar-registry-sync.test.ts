import assert from 'node:assert/strict';
import test from 'node:test';
import { missingBoards, registrySyncCounts } from '../scripts/sync-github-actions-pillars.js';
import type { Company } from '../src/types.js';

test('registry sync preserves local boards and adds each distinct remote site once', () => {
  const board: Company = { ats: 'workday', token: 'tenant', site: 'US', name: 'Local', industry: 'tech' };
  const india = { ...board, site: 'India' };
  assert.deepEqual(missingBoards([board], [india, { ...board, token: 'TENANT' }, india]), [india]);
  assert.throws(() => missingBoards({} as Company[], [india]));
});

test('P1: registry merge counts added, duplicate and rejected rows separately', () => {
  const local: Company[] = [{ ats: 'workday', token: 'tenant', site: 'US', name: 'Local', industry: 'tech' }];
  const remote = [
    { ats: 'workday', token: 'tenant', site: 'US', name: 'Local copy', industry: 'tech' },
    { ats: 'workday', token: 'TENANT', site: 'US', name: 'casing dup', industry: 'tech' },
    { ats: 'greenhouse', token: 'gh-board', site: 'US', name: 'New GH', industry: 'tech' },
    { ats: 'greenhouse', token: 'gh-board', site: 'US', name: 'New GH repeat', industry: 'tech' },
    { ats: '', token: 'x', site: 'US', name: 'bad ats', industry: 'tech' },
    { ats: 'lever', token: '   ', site: 'US', name: 'blank token', industry: 'tech' },
  ] as unknown as Company[];
  const counts = registrySyncCounts(local, remote);
  assert.equal(counts.added, 1);
  assert.deepEqual(counts.additions.map(b => b.token), ['gh-board']);
  assert.equal(counts.duplicates, 3);
  assert.equal(counts.rejected, 2);
  assert.deepEqual(missingBoards(local, remote).map(b => b.token), ['gh-board']);
});
