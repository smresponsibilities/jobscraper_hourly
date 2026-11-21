import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { syncGitHubActionsPillars } from '../../scripts/sync-github-actions-pillars.js';

test('hourly hunt imports open roles without inventing employer dates or reopening existing rows', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hunt-sync-'));
  const previous = process.cwd();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  try {
    git('init', '-b', 'main');
    const base = { company: 'Example', title: 'Software Engineer Intern', location: 'Bengaluru, India', firstSeen: new Date().toISOString() };
    writeFileSync(path.join(root, 'jobs.json'), JSON.stringify([
      { ...base, url: 'https://jobs.ashbyhq.com/example/open' },
      { ...base, company: 'Closed', url: 'https://jobs.ashbyhq.com/closed/closed', closedAt: new Date().toISOString() },
    ]));
    mkdirSync(path.join(root, 'web/public/data'), { recursive: true });
    writeFileSync(path.join(root, 'web/public/data/offices.json'), '{}');
    writeFileSync(path.join(root, 'companies.json'), '{}');
    git('add', 'jobs.json', 'web/public/data/offices.json', 'companies.json');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture');
    git('branch', 'data');
    git('remote', 'add', 'origin', root);
    const delayedUpload = path.join(root, 'delayed-upload.cjs');
    writeFileSync(delayedUpload, "const {spawn}=require('node:child_process'); setTimeout(()=>{ const child=spawn('git',['upload-pack',process.argv[2]],{stdio:'inherit'}); child.on('error',()=>process.exit(1)); child.on('exit',code=>process.exit(code??1)); },250);");
    git('config', 'remote.origin.uploadpack', `"${process.execPath.replaceAll('\\', '/')}" "${delayedUpload.replaceAll('\\', '/')}"`);
    process.chdir(root);
    const db = new DatabaseSync('queue.sqlite');
    db.exec('CREATE TABLE applications(candidate_id TEXT,id TEXT PRIMARY KEY,canonical_key TEXT,normalized_url TEXT,status TEXT,payload TEXT,UNIQUE(candidate_id,canonical_key))');
    db.prepare('INSERT INTO applications VALUES(?,?,?,?,?,?)').run('fixture', 'existing', 'existing', 'https://jobs.ashbyhq.com/existing/1', 'paused_for_review', '{}');
    let ticks = 0;
    const ticker = setInterval(() => { ticks++; }, 10);
    let result;
    try { result = await syncGitHubActionsPillars('queue.sqlite'); }
    finally { clearInterval(ticker); }
    assert.ok(ticks >= 3, 'Git sync must leave the browser worker event loop responsive');
    assert.equal(result.fetched, true);
    assert.equal(result.newJobsIngested, 1);
    const row = db.prepare("SELECT payload FROM applications WHERE status='queued'").get() as { payload: string };
    assert.equal(JSON.parse(row.payload).postedAt, '');
    assert.equal(JSON.parse(row.payload).isHourlyFresh, false);
    assert.equal((await syncGitHubActionsPillars('queue.sqlite')).newJobsIngested, 0);
    assert.equal(db.prepare("SELECT status FROM applications WHERE id='existing'").get()?.status, 'paused_for_review');
    db.close();
  } finally { process.chdir(previous); rmSync(root, { recursive: true, force: true }); }
});
