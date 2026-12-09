import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium, type Browser } from 'patchright';
import {
  closePdfBrowser,
  isPdfBrowserActive,
  resolveCamoufoxProfileDir,
  resolveWorkdayBrowserEngine,
  withPdfBrowser,
} from '../browser-launcher.js';
import { selectDeadParentAutomationPids } from '../health-and-ram-watchdog.js';
import { compileRuntimeTailoredResumeForJob } from '../../resume/deterministic-builder.js';
import type { CandidateExtendedProfile } from '../types.js';

void test('TKT-602: Workday engine defaults to camoufox and resolves per-lane profile dir', () => {
  const prev = process.env.WORKDAY_BROWSER_ENGINE;
  try {
    delete process.env.WORKDAY_BROWSER_ENGINE;
    assert.equal(resolveWorkdayBrowserEngine(), 'camoufox');
    process.env.WORKDAY_BROWSER_ENGINE = 'patchright';
    assert.equal(resolveWorkdayBrowserEngine(), 'patchright');
    const dir = resolveCamoufoxProfileDir('lane-workday', 'state/autoapply/portal-review');
    assert.ok(dir.endsWith('browser-profile-camoufox-workday'), dir);
  } finally {
    if (prev === undefined) delete process.env.WORKDAY_BROWSER_ENGINE;
    else process.env.WORKDAY_BROWSER_ENGINE = prev;
  }
});

void test('TKT-603: runtime tailored resume PDF builds cleanly on decoupled Chromium helper', async () => {
  // CI uses the public catalogue owner's name (required by the identity guard),
  // with synthetic contacts. Never load a private applicant profile.
  const profile: CandidateExtendedProfile = {
    personal: { firstName: 'Shivam', lastName: 'Mahajan', email: 'fixture@example.test', phone: '9000000000', country: 'India' },
    professional: { totalYearsExperience: 0, noticePeriodDays: 0, willingToRelocate: false, workPreference: 'hybrid' },
    education: [], experience: [],
    workAuthorization: { authorizedInCountry: true, requiresSponsorshipNowOrFuture: false, formerEmployee: false, hasNonCompete: false, hasSecurityClearance: false, felonyConviction: false },
    eeo: { gender: 'Prefer not to say', raceOrEthnicity: 'Prefer not to say', isHispanicLatino: false, veteranStatus: 'Prefer not to say', disabilityStatus: 'Prefer not to say' },
  };
  const helperBrowser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--headless=new'],
  });
  try {
    const tailored = await compileRuntimeTailoredResumeForJob({
      jobId: 'tkt-603-camoufox-pdf-check',
      company: 'Example Corp',
      jobTitle: 'Backend Software Engineer',
      jdText: 'Build distributed TypeScript, Node.js, Kafka, and SQL backend services.',
      browser: helperBrowser,
      profile,
    });
    assert.ok(tailored.pdfPath, 'Expected generated PDF path');
    const bytes = fs.readFileSync(tailored.pdfPath);
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  } finally {
    await helperBrowser.close();
  }
});

void test('TKT-801: withPdfBrowser auto-disposes idle Chromium helper and selectDeadParentAutomationPids spares personal Chrome', async () => {
  await closePdfBrowser();
  let connected = true;
  let closedCount = 0;
  const fakeBrowser = {
    isConnected: () => connected,
    close: () => {
      connected = false;
      closedCount++;
      return Promise.resolve();
    },
  } as unknown as Browser;

  const val = await withPdfBrowser(
    (b) => {
      assert.equal(b, fakeBrowser);
      assert.equal(isPdfBrowserActive(), true);
      return Promise.resolve('compiled-ok');
    },
    { idleMs: 40, launchFn: () => Promise.resolve(fakeBrowser) }
  );
  assert.equal(val, 'compiled-ok');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(closedCount, 1);
  assert.equal(isPdfBrowserActive(), false);

  const livePids = new Set([100]);
  const reaped = selectDeadParentAutomationPids(
    [
      { pid: 201, parentPid: 99999, name: 'camoufox.exe', commandLine: 'camoufox.exe -profile D:\\Jobscraper-next\\state\\autoapply\\portal-review' },
      { pid: 202, parentPid: 99999, name: 'chrome.exe', commandLine: 'chrome.exe --headless=new --user-data-dir=D:\\Jobscraper-next\\state\\autoapply\\browser-profile-lane-0 --autoapply-owner=aaaaaaaa-0000-0000-0000-000000000001' },
      { pid: 203, parentPid: 99999, name: 'chrome.exe', commandLine: 'chrome.exe --profile-directory="Default"' },
      { pid: 204, parentPid: 100, name: 'firefox.exe', commandLine: 'firefox.exe -profile D:\\Jobscraper-next\\state\\autoapply' },
    ],
    livePids, new Set(), new Set(), new Set(['aaaaaaaa-0000-0000-0000-000000000001'])
  );
  assert.deepEqual(reaped, [202]);
});
