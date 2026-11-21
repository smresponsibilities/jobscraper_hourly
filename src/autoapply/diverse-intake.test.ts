import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backgroundHarvestPromise, countFastAtsEmployerBreadth, harvestFastAtsJobs, requestFastAtsReplenishment } from '../../scripts/harvest-fast-ats-jobs.js';

test('duplicate-heavy fast ATS queue measures eligible employer breadth', () => {
  const jobs = Array.from({ length: 2025 }, (_, i) => ({ company: 'Prolific', title: 'Software Engineer', location: 'India', jobUrl: `https://boards.greenhouse.io/prolific/jobs/${i}` }));
  jobs.push({ company: 'SecondProduct', title: 'Software Engineer', location: 'India', jobUrl: 'https://boards.greenhouse.io/second/jobs/1' });
  jobs.push({ company: 'ForeignProduct', title: 'Software Engineer', location: 'United States', jobUrl: 'https://boards.greenhouse.io/foreign/jobs/1' });
  jobs.push({ company: 'SeniorProduct', title: 'Senior Software Engineer', location: 'India', jobUrl: 'https://boards.greenhouse.io/senior/jobs/1' });
  jobs.push({ company: 'Prolific', title: 'Software Engineer', location: 'India', jobUrl: 'https://jobs.lever.co/prolific/123' });
  assert.equal(countFastAtsEmployerBreadth(jobs), 2);
});

test('low-memory replenishment shares one serial bounded harvest and preserves duplicate state', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'diverse-intake-'));
  const previousDirectory = process.cwd();
  const dbPath = path.join(directory, 'queue.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE applications(candidate_id TEXT,id TEXT,canonical_key TEXT,normalized_url TEXT,status TEXT,payload TEXT); CREATE TABLE metadata(key TEXT,value TEXT)');
  db.prepare('INSERT INTO applications VALUES(?,?,?,?,?,?)').run('fixture', 'existing', 'greenhouse:board0:123', 'https://boards.greenhouse.io/board0/jobs/123', 'applied', '{}');
  writeFileSync(path.join(directory, 'companies.json'), JSON.stringify(Array.from({ length: 24 }, (_, i) => ({ name: `Product${i}`, ats: 'greenhouse', token: `board${i}` }))));
  let active = 0, maximumActive = 0, requests = 0;
  const fetchMock = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    requests++;
    maximumActive = Math.max(maximumActive, ++active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    const slug = new URL(String(input)).pathname.split('/')[3];
    return Response.json({ jobs: [
      { title: 'Software Engineer', absolute_url: `https://boards.greenhouse.io/${slug}/jobs/123`, location: { name: 'Bengaluru, India' } },
      { title: 'Software Engineer', absolute_url: `https://boards.greenhouse.io/${slug}/jobs/124`, location: { name: 'United States' } },
      { title: 'Senior Software Engineer', absolute_url: `https://boards.greenhouse.io/${slug}/jobs/125`, location: { name: 'India' } },
    ] });
  });
  try {
    process.chdir(directory);
    const first = requestFastAtsReplenishment(dbPath, true);
    assert.equal(requestFastAtsReplenishment(dbPath, true), first);
    assert.equal(backgroundHarvestPromise, first);
    await first;
    assert.equal(backgroundHarvestPromise, null);
    assert.equal(requests, 12);
    assert.equal(maximumActive, 1);
    assert.equal((db.prepare("SELECT count(*) count FROM applications WHERE status='queued'").get() as { count: number }).count, 11);
    assert.equal(db.prepare("SELECT status FROM applications WHERE id='existing'").get()?.status, 'applied');
    assert.equal(JSON.parse(readFileSync('state/autoapply/portal-review/harvest-cursor.json', 'utf8')).nextOffset, 12);
    assert.equal(await harvestFastAtsJobs(dbPath, 1, { lowMemory: true }), 1);
    assert.equal(requests, 13);
    assert.equal(JSON.parse(readFileSync('state/autoapply/portal-review/harvest-cursor.json', 'utf8')).nextOffset, 13);
  } finally {
    process.chdir(previousDirectory);
    fetchMock.mock.restore();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('low-memory harvest stops its cursor at the elapsed HTTP scan budget', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'intake-budget-'));
  const previousDirectory = process.cwd();
  const dbPath = path.join(directory, 'queue.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE applications(candidate_id TEXT,id TEXT,canonical_key TEXT,normalized_url TEXT,status TEXT,payload TEXT); CREATE TABLE metadata(key TEXT,value TEXT)');
  writeFileSync(path.join(directory, 'companies.json'), JSON.stringify(Array.from({ length: 24 }, (_, i) => ({ name: `Product${i}`, ats: 'greenhouse', token: `board${i}` }))));
  let now = 0, requests = 0;
  const clock = mock.method(Date, 'now', () => now);
  const fetchMock = mock.method(globalThis, 'fetch', async () => {
    requests++;
    now += 5000;
    return Response.json({ jobs: [] });
  });
  try {
    process.chdir(directory);
    assert.equal(await harvestFastAtsJobs(dbPath, 120, { lowMemory: true }), 0);
    assert.equal(requests, 9, 'no new request starts after the 45-second budget');
    assert.equal(JSON.parse(readFileSync('state/autoapply/portal-review/harvest-cursor.json', 'utf8')).nextOffset, 9);
  } finally {
    process.chdir(previousDirectory);
    fetchMock.mock.restore();
    clock.mock.restore();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
