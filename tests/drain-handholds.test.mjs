// tests/drain-handholds.test.mjs
// T3 fixtures: exclusive claims across concurrent drains, live-owner lock is
// never taken over, dead-owner lock is reclaimed, dispositions append without
// overwriting detailed outcomes. Run: node --import tsx --test tests/drain-handholds.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const DRAIN = path.resolve('scripts/drain-handholds.ts');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'drain-handholds-'));
}

function writeLedger(root, entries, { bom = false } = {}) {
  const struckPath = path.join(root, 'struck.jsonl');
  const body = entries.map(e => JSON.stringify(e)).join('\n') + '\n';
  fs.writeFileSync(struckPath, bom ? '\uFEFF' + body : body, 'utf8');
  return struckPath;
}

function makeEntry(root, name, { reason = 'PARKED_FORM_STATE_DIVERGENCE: whole form aria-invalid', legacy = false } = {}) {
  const sessionDir = path.join(root, 'session-' + name);
  fs.mkdirSync(sessionDir, { recursive: true });
  if (legacy) fs.writeFileSync(path.join(sessionDir, 'HANDHELD-OUTCOME.json'), JSON.stringify({ attemptId: `${name}:123`, verdictNote: 'legacy detailed outcome' }), 'utf8');
  return {
    id: name,
    url: `https://jobs.lever.co/exampleco/req-${name}`,
    company: 'Example ' + name,
    ats: 'lever',
    externalJobId: 'req-' + name,
    reason,
    sessionDir,
  };
}

function runDrain(root, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', DRAIN], {
      env: {
        ...process.env,
        STRUCK_LEDGER_PATH: path.join(root, 'struck.jsonl'),
        HANDHELD_LEDGER_PATH: path.join(root, 'handheld.jsonl'),
        DRAIN_LOCK_PATH: path.join(root, 'drain.lock'),
        DRAIN_MAX: '10',
        ...extraEnv,
      },
      windowsHide: true,
    });
    let stdout = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stdout += d; });
    child.on('exit', code => resolve({ code, stdout }));
  });
}

test('T3: two concurrent claims for the same ledger — precisely one wins, disposition appended, detail preserved', { timeout: 240_000 }, async () => {
  const root = tempRoot();
  try {
    const e1 = makeEntry(root, 'alpha');
    const e2 = makeEntry(root, 'bravo');
    const legacy = makeEntry(root, 'legacy', { legacy: true });
    writeLedger(root, [e2, e1, legacy]);

    // Concurrent claimant: holds the same lock while the drain starts.
    const holderSource = `import {acquireWorkerLock,releaseWorkerLock} from ${JSON.stringify(new URL('file://' + path.resolve('src/autoapply/worker-lock.ts').replace(/\\\\/g, '/')).href)};
      const ok = acquireWorkerLock(process.argv[1], pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } });
      console.log(ok ? 'holder:acquired' : 'holder:refused');
      setTimeout(() => { releaseWorkerLock(process.argv[1]); process.exit(0); }, 6000);`;
    const holder = spawn(process.execPath, ['--import', 'tsx', '-e', holderSource, path.join(root, 'drain.lock')], { windowsHide: true });
    let holderOut = '';
    holder.stdout.on('data', d => { holderOut += d; });

    const refused = await runDrain(root);
    await new Promise(resolve => holder.on('exit', resolve));
    assert.match(holderOut, /holder:acquired/);
    assert.equal(refused.code, 0);
    assert.match(refused.stdout, /another drain holds a live lock/, 'the second concurrent claim must lose');

    // Once the first claim releases, the drain owns the ledger exclusively.
    const winner = await runDrain(root);
    assert.equal(winner.code, 0);
    assert.doesNotMatch(winner.stdout, /another drain holds a live lock/);

    // Both rerunnable entries dispositioned; the legacy detailed outcome was
    // NOT overwritten by a 4-field disposition (it is already resolved).
    for (const entry of [e1, e2]) {
      const disposition = JSON.parse(fs.readFileSync(path.join(entry.sessionDir, 'HANDHELD-DISPOSITION.json'), 'utf8'));
      assert.equal(disposition.verdict, 'PARKED_FORM_STATE_DIVERGENCE');
      assert.equal(disposition.attemptId, undefined, 'no detailed outcome existed for a fresh session');
      assert.match(disposition.requisitionKey, /lever:exampleco:req-/);
      assert.equal(fs.existsSync(path.join(entry.sessionDir, 'HANDHELD-OUTCOME.json')), false);
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(legacy.sessionDir, 'HANDHELD-OUTCOME.json'), 'utf8')).verdictNote, 'legacy detailed outcome');
    assert.equal(fs.existsSync(path.join(legacy.sessionDir, 'HANDHELD-DISPOSITION.json')), false);

    const ledger = fs.readFileSync(path.join(root, 'handheld.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(ledger.length, 2, 'each rerunnable entry dispositioned exactly once');
    assert.ok(ledger.every(row => row.requisitionKey.includes('lever:exampleco:req-')));
    assert.equal(fs.existsSync(path.join(root, 'drain.lock')), false, 'lock released after run');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P7: restarting an unchanged handoff re-dispositions nothing; a new attempt (new evidence) permits one retry', { timeout: 240_000 }, async () => {
  const root = tempRoot();
  try {
    // PARKED_FORM_STATE_DIVERGENCE is the deterministic no-browser park class —
    // the restart/retry semantics under test, not the handhold rerun itself.
    const e1 = makeEntry(root, 'original');
    writeLedger(root, [e1]);
    const first = await runDrain(root);
    assert.equal(first.code, 0);
    const dispositionPath = path.join(e1.sessionDir, 'HANDHELD-DISPOSITION.json');
    assert.ok(fs.existsSync(dispositionPath), 'the original attempt is dispositioned');
    const disposition1 = fs.readFileSync(dispositionPath, 'utf8');
    const ledger1 = fs.readFileSync(path.join(root, 'handheld.jsonl'), 'utf8');

    // Restart with UNCHANGED input: the disposition marker must block
    // reprocessing — the original failure and any pending-receipt status stay
    // exactly as recorded, and no second ledger line appears.
    const second = await runDrain(root);
    assert.equal(second.code, 0);
    assert.doesNotMatch(second.stdout, /PARKED Example original/, 'the unchanged handoff is not re-parked');
    assert.equal(fs.readFileSync(dispositionPath, 'utf8'), disposition1, 'the original disposition is immutable across a restart');
    assert.equal(fs.readFileSync(path.join(root, 'handheld.jsonl'), 'utf8'), ledger1, 'no second ledger line for the unchanged handoff');

    // Supply the missing fact: a NEW attempt in a NEW session (new evidence) —
    // only then may the requisition retry, exactly once.
    const e2 = makeEntry(root, 'retry-with-new-fact');
    writeLedger(root, [e2, e1]);
    const third = await runDrain(root);
    assert.equal(third.code, 0);
    assert.ok(fs.existsSync(path.join(e2.sessionDir, 'HANDHELD-DISPOSITION.json')), 'the new-evidence retry runs');
    const ledger3 = fs.readFileSync(path.join(root, 'handheld.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(ledger3.length, 2, 'one disposition for the original attempt, one for the new attempt');
    assert.equal(fs.readFileSync(dispositionPath, 'utf8'), disposition1, 'the original failure is still preserved after the retry');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T3: live-owner lock is never taken over; dead-owner lock is reclaimed', { timeout: 240_000 }, async () => {
  const root = tempRoot();
  try {
    const liveEntry = makeEntry(root, 'live-owner');
    writeLedger(root, [liveEntry]);
    fs.writeFileSync(path.join(root, 'drain.lock'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8');
    const refused = await runDrain(root);
    assert.equal(refused.code, 0);
    assert.match(refused.stdout, /another drain holds a live lock/);
    assert.equal(fs.existsSync(path.join(liveEntry.sessionDir, 'HANDHELD-DISPOSITION.json')), false, 'live-owner case must not be taken over');

    fs.writeFileSync(path.join(root, 'drain.lock'), JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }), 'utf8');
    const reclaimed = await runDrain(root);
    assert.equal(reclaimed.code, 0);
    assert.doesNotMatch(reclaimed.stdout, /another drain holds a live lock/);
    assert.ok(fs.existsSync(path.join(liveEntry.sessionDir, 'HANDHELD-DISPOSITION.json')), 'dead-owner lock IS taken over within one cycle');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T3: BOM-ledged struck files still parse and process', { timeout: 240_000 }, async () => {
  const root = tempRoot();
  try {
    const entry = makeEntry(root, 'bom-entry');
    writeLedger(root, [entry], { bom: true });
    const result = await runDrain(root);
    assert.equal(result.code, 0);
    assert.ok(fs.existsSync(path.join(entry.sessionDir, 'HANDHELD-DISPOSITION.json')), 'BOM ledger entry must still be dispositioned');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
