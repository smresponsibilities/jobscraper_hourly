// tests/submit-100-wrapper.test.mjs
// P3 batch-resume acceptance (POST-RUN-100 ticket) against the REAL wrapper
// scripts/submit-100.cjs with a stub dispatcher (SUBMIT100_RUNNER) and a temp
// queue DB (SUBMIT100_DB). Zero employer contact, zero shared-state writes.
// Run: node --test tests/submit-100-wrapper.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const WRAPPER = 'scripts/submit-100.cjs';
const STUB = 'tests/fixtures/stub-q02-runner.cjs';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'submit100-'));
}

function makeDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE applications (id TEXT PRIMARY KEY, normalized_url TEXT, status TEXT, payload TEXT)');
  const ins = db.prepare('INSERT INTO applications (id, normalized_url, status, payload) VALUES (?, ?, ?, ?)');
  for (const r of rows) ins.run(r.id, r.url, r.status ?? 'queued', JSON.stringify(r.payload ?? {}));
  db.close();
}

function seedLedger(file, count) {
  const lines = [];
  for (let i = 0; i < count; i++) {
    lines.push(JSON.stringify({ at: new Date().toISOString(), id: `seen-${i}`, company: 'SeenCo', ats: 'lever', classification: 'pre_submit_blocked', receiptConfirmed: false, durationMs: 1000, outcome: 'seeded' }));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

function runWrapper(root, extraEnv, resume) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      SUBMIT100_STOP: path.join(root, 'stop'),
      SUBMIT100_RESULTS: path.join(root, 'results.jsonl'),
      SUBMIT100_LOG: path.join(root, 'wrapper.log'),
      SUBMIT100_ROW_LOG_DIR: root,
      SUBMIT100_DEFERRALS: path.join(root, 'deferrals.jsonl'),
      SUBMIT100_LOCK: path.join(root, 'lock'),
      SUBMIT100_DB: path.join(root, 'queue.sqlite'),
      SUBMIT100_RUNNER: STUB,
      SUBMIT100_MIN_RAM_GB: '0',
      STUB_RECORD: path.join(root, 'invocations.jsonl'),
      ...extraEnv,
    };
    const child = spawn(process.execPath, [WRAPPER, ...(resume ? ['--resume-to-receipts'] : [])], { env, cwd: process.cwd() });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 180_000);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

function readInvocations(root) {
  const f = path.join(root, 'invocations.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l).id);
}

function readLedger(root) {
  const f = path.join(root, 'results.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
}

const LEVER_URL = (id) => `https://jobs.lever.co/exampleco/${id}`;

test('P3: a stop file ends the batch before dispatching anything', async () => {
  const root = tempRoot();
  try {
    makeDb(path.join(root, 'queue.sqlite'), [{ id: 'row-a', url: LEVER_URL('row-a') }]);
    fs.writeFileSync(path.join(root, 'stop'), 'operator stop\n');
    const res = await runWrapper(root, {});
    assert.equal(res.code, 0);
    assert.match(res.out, /STOP file detected/);
    assert.deepEqual(readInvocations(root), [], 'zero dispatches after a stop file');
    assert.deepEqual(readLedger(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P3: resume at 99/100 runs exactly one more job and stops at the target', async () => {
  const root = tempRoot();
  try {
    makeDb(path.join(root, 'queue.sqlite'), [
      { id: 'row-99', url: LEVER_URL('row-99') },
      { id: 'row-100', url: LEVER_URL('row-100') },
    ]);
    seedLedger(path.join(root, 'results.jsonl'), 99);
    const res = await runWrapper(root, {}, true);
    assert.equal(res.code, 0);
    const invocations = readInvocations(root);
    assert.equal(invocations.length, 1, `exactly one eligible remaining job runs once (got ${JSON.stringify(invocations)})`);
    assert.match(res.out, /TARGET 100 reached/);
    const ledger = readLedger(root);
    assert.equal(ledger.length, 100, 'the ledger reaches exactly 100 processed rows');
    assert.equal(ledger[99].id, invocations[0]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P3: a second wrapper cannot acquire ownership while the first holds the lock', async () => {
  const root = tempRoot();
  try {
    makeDb(path.join(root, 'queue.sqlite'), [
      { id: 'slow-row', url: LEVER_URL('slow-row') },
      { id: 'later-row', url: LEVER_URL('later-row') },
    ]);
    const first = runWrapper(root, { STUB_MODE: 'slow', STUB_SLEEP_MS: '9000' });
    const lockFile = path.join(root, 'lock');
    const lockDeadline = Date.now() + 12_000;
    while (!fs.existsSync(lockFile) && Date.now() < lockDeadline) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(lockFile), 'first wrapper must create lock file');
    await new Promise(r => setTimeout(r, 150));
    const second = await runWrapper(root, { SUBMIT100_LOG: path.join(root, 'wrapper-b.log') });
    assert.match(second.out, /another wrapper owns the batch/, 'the second wrapper must refuse to own the batch');
    const aResult = await first;
    assert.equal(aResult.code, 0);
    const invocations = readInvocations(root);
    assert.ok(invocations.includes('slow-row'), 'the lock holder keeps working');
    assert.equal(invocations.length, 2, 'only the lock holder dispatched');
    const secondLog = fs.readFileSync(path.join(root, 'wrapper-b.log'), 'utf8');
    assert.match(secondLog, /another wrapper owns the batch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P3: crash after send before the results append — the q02 intent marker protects the row on resume', async () => {
  const root = tempRoot();
  try {
    // 'killed-row' models the crash window: the child persisted its dispatch
    // intent (submissionAttempted=true, exactly what the q02 decision layer
    // writes before trusting a send) and the wrapper died before appending the
    // ledger row. 'intact-row' is a plain eligible job.
    makeDb(path.join(root, 'queue.sqlite'), [
      { id: 'killed-row', url: LEVER_URL('killed-row'), payload: { submissionAttempted: true, submissionPhase: 'q02_dispatch_sent' } },
      { id: 'intact-row', url: LEVER_URL('intact-row') },
    ]);
    const res1 = await runWrapper(root, {}, true);
    assert.equal(res1.code, 0);
    let invocations = readInvocations(root);
    assert.ok(invocations.includes('intact-row'), 'the eligible remaining job runs once');
    assert.ok(!invocations.includes('killed-row'), 'the uncertain row is never re-dispatched after the crash');
    let ledger = readLedger(root);
    assert.ok(!ledger.some(r => r.id === 'killed-row'), 'the ledger has no row for the crashed attempt');
    assert.equal(ledger.filter(r => r.id === 'intact-row').length, 1);

    // Phase 2: with the intent marker cleared (uncertainty resolved), the row
    // becomes eligible again and runs exactly once.
    const db = new DatabaseSync(path.join(root, 'queue.sqlite'));
    db.prepare("UPDATE applications SET payload = ? WHERE id = 'killed-row'")
      .run(JSON.stringify({ company: 'KilledCo' }));
    db.close();
    const res2 = await runWrapper(root, {}, true);
    assert.equal(res2.code, 0);
    invocations = readInvocations(root);
    assert.equal(invocations.filter(id => id === 'killed-row').length, 1, 'the row runs exactly once once its uncertainty is resolved');
    ledger = readLedger(root);
    assert.equal(ledger.filter(r => r.id === 'killed-row').length, 1, 'exactly one ledger row for the resumed job');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P8: the low-memory branch defers without losing IDs and without dispatching', async () => {
  const root = tempRoot();
  try {
    makeDb(path.join(root, 'queue.sqlite'), [
      { id: 'defer-a', url: LEVER_URL('defer-a') },
      { id: 'defer-b', url: LEVER_URL('defer-b') },
    ]);
    // An impossible RAM floor forces every candidate through the deferral
    // branch: wait 30s once, then skip + record — nothing may dispatch and
    // every deferred ID must survive in the durable deferrals file.
    const res = await runWrapper(root, { SUBMIT100_MIN_RAM_GB: '999' }, false);
    assert.equal(res.code, 0);
    assert.deepEqual(readInvocations(root), [], 'zero dispatches while RAM is below the floor');
    const deferrals = path.join(root, 'deferrals.jsonl');
    assert.ok(fs.existsSync(deferrals), 'the deferrals file is written');
    const rows = fs.readFileSync(deferrals, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    const ids = rows.map(r => r.id);
    assert.ok(ids.includes('defer-a'), 'deferred ID survives: defer-a');
    assert.ok(ids.includes('defer-b'), 'deferred ID survives: defer-b');
    for (const row of rows) {
      assert.equal(row.reason, 'ram_below_min');
      assert.ok(typeof row.freeRamGb === 'number');
      assert.ok(row.at, 'each deferral carries a timestamp');
    }
    assert.deepEqual(readLedger(root), [], 'no ledger rows for deferred candidates');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recaptcha_enterprise_428 triggers challenge_wall burn-cap instead of burning 60 rows', async () => {
  const root = tempRoot();
  try {
    const rows = [];
    for (let i = 1; i <= 6; i++) {
      rows.push({
        id: `sp-${i}`,
        url: `https://jobs.lever.co/speechify/${i}`,
        payload: { company: 'Speechify', title: 'Software Engineer' },
      });
    }
    rows.push({
      id: 'good-1',
      url: 'https://jobs.lever.co/goodco/good-1',
      payload: { company: 'GoodCo', title: 'Software Engineer' },
    });
    makeDb(path.join(root, 'queue.sqlite'), rows);
    const res = await runWrapper(root, { STUB_MODE: 'recaptcha_428', SUBMIT100_TARGET: '10' }, false);
    assert.equal(res.code, 0);
    const invocations = readInvocations(root);
    assert.equal(invocations.filter(id => id.startsWith('sp-')).length, 4, 'burn cap stops after 4 zero-confirmed 428 blocks');
    assert.ok(invocations.includes('good-1'), 'unaffected company still dispatches');
    const ledger = readLedger(root);
    assert.ok(ledger.filter(r => r.company === 'Speechify').every(r => r.classification === 'challenge_wall'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
