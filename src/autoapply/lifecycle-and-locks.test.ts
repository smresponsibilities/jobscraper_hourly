import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutoApplyRunner } from './runner.js';
import { acquireWorkerLock, releaseWorkerLock as releaseLock } from './worker-lock.js';
import { runWithHardTimeout } from './attempt-deadline.js';
const acquireLock = (file: string) => acquireWorkerLock(file, pid => { try { process.kill(pid, 0); return true; } catch (error: any) { return error.code !== 'ESRCH'; } });
import type { CandidateExtendedProfile } from './types.js';

const mockProfile: CandidateExtendedProfile = {
  personal: { firstName: 'Test', lastName: 'User', email: 'test@example.test', phone: '1234567890', country: 'India' },
  professional: {},
  workAuthorization: {},
  eeo: {},
  education: [],
  experience: [],
} as unknown as CandidateExtendedProfile;

test('worker lock: exclusive acquisition, concurrent claim prevention, and self-PID handling', { timeout: 20000 }, async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'lock-test-'));
  const lockPath = path.join(tempDir, 'worker.lock');

  try {
    // 1. Initial acquisition should succeed exclusively
    const acquired = acquireLock(lockPath);
    assert.equal(acquired, true, 'Initial acquisition must succeed');
    assert.equal(existsSync(lockPath), true, 'Lock file must exist');

    const content1 = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(content1.pid, process.pid, 'Lock must record current PID');

    // 2. Self-PID re-acquisition should succeed and refresh timestamp
    const reacquired = acquireLock(lockPath);
    assert.equal(reacquired, true, 'Self-PID re-acquisition must succeed');

    // 3. Spawn a child node process to test concurrent acquisition refusal
    const workerScript = `
      import { acquireWorkerLock } from './src/autoapply/worker-lock.ts';
      const acquireLock = file => acquireWorkerLock(file, pid => { try { process.kill(pid, 0); return true; } catch(error) { return error.code !== 'ESRCH'; } });
      const lockPath = process.argv[1];
      const res = acquireLock(lockPath);
      process.send({ acquired: res });
      setTimeout(() => {}, 5000);
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', workerScript, lockPath], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });

    const childResult = await new Promise<{ acquired: boolean }>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(new Error('Lock contender exited without a result')));
      child.once('message', (msg: any) => resolve(msg));
    });

    assert.equal(childResult.acquired, false, 'Child worker must fail to acquire live lock owned by parent');

    // Verify lock still belongs to parent
    const contentAfterChild = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(contentAfterChild.pid, process.pid, 'Live lock must not be overwritten by concurrent worker');

    child.kill();

    // 4. Release lock ownership
    releaseLock(lockPath);
    assert.equal(existsSync(lockPath), false, 'Lock file must be removed when released by owner');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('worker lock: stale PID detection and malformed lock fail-safe', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'lock-stale-test-'));
  const lockPath = path.join(tempDir, 'worker.lock');

  try {
    // 1. Stale lock (PID that does not exist)
    const deadPid = 99999999;
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, startedAt: new Date(0).toISOString() }), 'utf8');

    const acquiredAfterStale = acquireLock(lockPath);
    assert.equal(acquiredAfterStale, true, 'Stale lock from dead PID must be cleared and acquired');
    const newContent = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(newContent.pid, process.pid, 'Lock must now belong to current PID');

    releaseLock(lockPath);

    // 2. Malformed JSON lock file must fail safe without throwing or overwriting
    writeFileSync(lockPath, '{malformed_json: true, unterminated...', 'utf8');
    const acquiredMalformed = acquireLock(lockPath);
    assert.equal(acquiredMalformed, false, 'Malformed lock file must fail safe (return false)');

    // 3. Release lock ownership guard: releaseLock must not remove locks owned by others
    writeFileSync(lockPath, JSON.stringify({ pid: 88888888, startedAt: new Date().toISOString() }), 'utf8');
    releaseLock(lockPath);
    assert.equal(existsSync(lockPath), true, 'releaseLock must NOT remove lock owned by another PID');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('deadline: runWithHardTimeout actively executes cancellation callback on expiration', async () => {
  let cancelCalled = false;
  let hangingTimer: NodeJS.Timeout;
  const hangingPromise = new Promise<string>((resolve) => {
    hangingTimer = setTimeout(() => resolve('done'), 10_000);
  });

  await assert.rejects(
    async () => {
      await runWithHardTimeout(
        hangingPromise,
        50,
        'TestTask',
        () => {
          cancelCalled = true;
          clearTimeout(hangingTimer);
        }
      );
    },
    /TestTask timed out after 50ms/
  );

  assert.equal(cancelCalled, true, 'onTimeout cancellation callback must be invoked when deadline expires');
  clearTimeout(hangingTimer!);
});

test('browser safety: forceKillBrowser on child runner does NOT terminate parent browser process', async () => {
  const parent = new AutoApplyRunner();
  try {
    await parent.initBrowser(true);
    assert.equal(parent.isConnected(), true, 'Parent browser must be connected');

    const child = await parent.forkApplicationContext();
    assert.equal(parent.isConnected(), true, 'Parent browser still connected after fork');

    // Child runner ownsContext is false
    await child.forceKillBrowser();

    // Parent browser must still be intact and connected!
    assert.equal(parent.isConnected(), true, 'Parent browser must survive child forceKillBrowser()');
  } finally {
    await parent.close();
  }
});

test('lifecycle: cancelled/aborted runner prevents late submit click', async () => {
  let submitClickedOnServer = false;
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      submitClickedOnServer = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`
      <html>
        <body>
          <form id="app" method="POST" action="/submit">
            <label for="fname">First Name</label>
            <input id="fname" type="text" name="first_name" value="Test" />
            <button id="submit-btn" type="submit">Submit application</button>
          </form>
        </body>
      </html>
    `);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const url = `http://127.0.0.1:${port}/`;

  const runner = new AutoApplyRunner();
  try {
    await runner.initBrowser(true);
    // Explicitly abort before running
    runner.abort();

    const report = await runner.run({
      url,
      profile: mockProfile,
      submit: true,
      headless: true,
    });

    assert.equal(submitClickedOnServer, false, 'Server must never receive a submit POST from an aborted runner');
    assert.equal(report.submissionAttempted ?? false, false, 'submissionAttempted must not be true when aborted before submit');
    assert.equal(report.status, 'failed', 'Report status must be failed when aborted before run/submit');
  } finally {
    await runner.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('logging: stdout tags include lane, company, and jobId', async () => {
  const runner = new AutoApplyRunner();
  const options = {
    url: 'https://example.test/application',
    lane: 'greenhouse',
    company: 'TestCorp',
    jobId: 'job_456',
    profile: mockProfile,
    headless: true,
  };

  runner.abort();
  const report = await runner.run(options);
  assert.ok(report.logs.some(line => line.includes('[lane:greenhouse co:TestCorp job:job_456]') && line.includes('cancelled')));
  assert.equal(runner.activeLogTag, '');
});

test('cancellation during a paced click prevents dispatch and retry fallbacks', async () => {
  for (const abortDuringFirstClick of [false, true]) {
    const runner = new AutoApplyRunner();
    let clicks = 0;
    let dispatched = 0;
    const control: any = {
      scrollIntoViewIfNeeded: async () => {},
      hover: async () => { if (!abortDuringFirstClick) runner.abort(); },
      evaluate: async () => false,
      locator: () => control,
      filter: () => control,
      click: async () => { clicks++; runner.abort(); throw new Error('Interrupted click'); },
      dispatchEvent: async () => { dispatched++; },
    };
    (runner as any).approach = async () => {};
    await assert.rejects((runner as any).pacedClick(control), /cancelled or runner closed/);
    assert.equal(clicks, abortDuringFirstClick ? 1 : 0);
    assert.equal(dispatched, 0, 'Cancellation must disable force-click and synthetic click fallbacks');
  }
});
