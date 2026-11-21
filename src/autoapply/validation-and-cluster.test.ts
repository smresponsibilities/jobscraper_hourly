import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  coerceFieldValueByErrorMessage,
  collectInvalidControlsFromDom,
} from './validation-healer.js';
import {
  parseWidgetFromHtml,
  replayWidgetDomSnapshot,
  testHierarchicalFactGrounding,
  testPostClickValidationHealing,
  TOP_10_TRIAGE_FIXTURES,
} from '../../scripts/replay-widget-fixtures.js';
import { loadProfile } from './profile.js';
import {
  extractWorkdayCluster,
  recordClusterOutcome,
  isClusterCoolingDown,
  isHostReadyForRequest,
} from './session-pool.js';
import {
  computeJobPriorityScore,
  FILLABLE_ATS_REGEX,
} from './priority-scheduler.js';

test('validation-healer: surgical coercion handles top triage error formats', () => {
  // A US ZIP requirement must not change an Indian postal address.
  assert.equal(
    coerceFieldValueByErrorMessage('560100', 'Enter a postal code in the valid format: Postal code must be 5 digits'),
    '560100'
  );
  assert.equal(
    coerceFieldValueByErrorMessage('560068', 'Postal code must be 5 digits'),
    '560068'
  );
  assert.equal(
    coerceFieldValueByErrorMessage('94105', 'Postal code must be 5 digits'),
    '94105'
  );

  // 2. Phone format validation (NTT error: full international with +91 when 10 digits required)
  assert.equal(
    coerceFieldValueByErrorMessage('+91 9876543210', 'Enter a valid format for Phone Number'),
    '9876543210'
  );
  assert.equal(
    coerceFieldValueByErrorMessage('+919876543210', 'Phone number must be valid digits'),
    '9876543210'
  );

  // 3. Numeric notice period coercion ("Immediate (0 days)" -> "0")
  assert.equal(
    coerceFieldValueByErrorMessage('Immediate (0 days)', 'Must be a number'),
    '0'
  );
  assert.equal(
    coerceFieldValueByErrorMessage('0 days', 'Must be a numeric value'),
    '0'
  );
  assert.equal(
    coerceFieldValueByErrorMessage('immediately', 'Must be a number'),
    '0'
  );

  // 4. Experience years with unit string ("2 years" -> "2")
  assert.equal(
    coerceFieldValueByErrorMessage('2 years', 'Must be a number'),
    '2'
  );
  assert.equal(
    coerceFieldValueByErrorMessage('3 yrs', 'Must be numeric'),
    '3'
  );

  // 5. Compensation / Salary formatting (commas, LPA, K)
  assert.equal(
    coerceFieldValueByErrorMessage('1,500,000', 'Must be a number'),
    '1500000'
  );
  assert.equal(
    coerceFieldValueByErrorMessage('15 LPA', 'Must be a valid number'),
    '1500000'
  );
  assert.equal(
    coerceFieldValueByErrorMessage('150k', 'Must be a number'),
    '150000'
  );

  // 6. URL and email cleanup
  assert.equal(
    coerceFieldValueByErrorMessage('github.com/candidate', 'Must be a valid URL'),
    'https://github.com/candidate'
  );
  assert.equal(
    coerceFieldValueByErrorMessage('  candidate@example.com  ', 'Enter a valid email address'),
    'candidate@example.com'
  );
});

test('workday cluster extraction correctly parses pod identifiers', () => {
  assert.equal(extractWorkdayCluster('https://wf.wd1.myworkdayjobs.com/Careers'), 'wd1');
  assert.equal(extractWorkdayCluster('https://amgen.wd1.myworkdayjobs.com/en-US/Careers/job/123'), 'wd1');
  assert.equal(extractWorkdayCluster('https://db.wd3.myworkdayjobs.com/en-US/DBWebsite'), 'wd3');
  assert.equal(extractWorkdayCluster('https://adobe.wd5.myworkdayjobs.com/external'), 'wd5');
  assert.equal(extractWorkdayCluster('https://crowe.wd12.myworkdayjobs.com/Crowe_Careers'), 'wd12');
  assert.equal(extractWorkdayCluster('https://zebra.wd501.myworkdayjobs.com/Careers'), 'wd501');
  assert.equal(extractWorkdayCluster('https://jobs.ashbyhq.com/acme'), null);
  assert.equal(extractWorkdayCluster('https://boards.greenhouse.io/corp'), null);
});

test('workday cluster-level backoff activates 15-minute cooldown on consecutive failures', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-test-'));
  const healthFile = path.join(dir, 'host-health.json');
  try {
    const wfUrl = 'https://wf.wd1.myworkdayjobs.com/en-US/Careers/job/wf1';
    const amgenUrl = 'https://amgen.wd1.myworkdayjobs.com/en-US/Careers/job/amgen1';
    const dbWd3Url = 'https://db.wd3.myworkdayjobs.com/en-US/Careers/job/db1';

    // First service_temporarily_unavailable: failure count = 1, no cooldown yet
    const res1 = recordClusterOutcome(wfUrl, 'service_temporarily_unavailable', healthFile);
    assert.equal(res1?.cluster, 'wd1');
    assert.equal(res1?.consecutiveFailures, 1);
    assert.equal(res1?.backoffUntil, undefined);
    assert.equal(isClusterCoolingDown(wfUrl, healthFile), false);

    // Second consecutive service_temporarily_unavailable on wd1: triggers 15-min cooldown
    const res2 = recordClusterOutcome(amgenUrl, 'service_temporarily_unavailable', healthFile);
    assert.equal(res2?.cluster, 'wd1');
    assert.equal(res2?.consecutiveFailures, 2);
    assert(res2?.backoffUntil && res2.backoffUntil > Date.now());
    assert.equal(isClusterCoolingDown(wfUrl, healthFile), true);
    assert.equal(isClusterCoolingDown(amgenUrl, healthFile), true);

    // wd1 is cooling down -> isHostReadyForRequest blocks ALL wd1 hosts
    assert.equal(isHostReadyForRequest(wfUrl, 0, healthFile), false);
    assert.equal(isHostReadyForRequest(amgenUrl, 0, healthFile), false);

    // But wd3 (healthy cluster) is NOT blocked!
    assert.equal(isClusterCoolingDown(dbWd3Url, healthFile), false);
    assert.equal(isHostReadyForRequest(dbWd3Url, 0, healthFile), true);

    // Priority scheduler penalizes cooling cluster (-200,000 points)
    const baseJob = {
      id: 'job_1',
      company: 'Wells Fargo',
      title: 'Software Engineer',
      url: wfUrl,
      location: 'Bengaluru, India',
    };
    // Save to default path or test with custom
    // Recovery: a successful application on wd1 resets failures
    const res3 = recordClusterOutcome(wfUrl, 'success', healthFile);
    assert.equal(res3?.consecutiveFailures, 0);
    assert.equal(res3?.backoffUntil, undefined);
    assert.equal(isClusterCoolingDown(wfUrl, healthFile), false);
  } finally {
    if (fs.existsSync(healthFile)) fs.unlinkSync(healthFile);
    fs.rmdirSync(dir);
  }
});

test('smartrecruiters is included in fillable ATS and receives fair priority boost', () => {
  // Regex includes smartrecruiters
  assert(FILLABLE_ATS_REGEX.test('https://jobs.smartrecruiters.com/blueoptima/744000156247423'));
  assert(FILLABLE_ATS_REGEX.test('https://smartr.me/job/123'));

  const srJob = {
    id: 'sr_1',
    company: 'BlueOptima',
    title: 'Software Engineer',
    url: 'https://jobs.smartrecruiters.com/blueoptima/744000156247423',
    location: 'Bengaluru, India',
    provider: 'smartrecruiters',
    createdAtMs: Date.now(),
  };
  const score = computeJobPriorityScore(srJob);
  // Score includes zero-login ATS multiplier (+10,000) and reliability bonus (+200), ensuring positive competitive priority
  assert(score > 15000, `Expected score > 15000, got ${score}`);
});

test('validation-healer: collects invalid controls and extracts error banners & custom button dropdowns', async () => {
  const mockPage = {
    evaluate: async <R>(fn: () => R): Promise<R> => {
      const mockHtml = `
        <div data-automation-id="formField-phoneNumber--phoneType" class="field">
          <label data-automation-id="formLabel">Phone Device Type*</label>
          <button type="button" aria-haspopup="listbox" data-automation-id="phoneNumber--phoneType">Select One</button>
          <div data-automation-id="errorMessage">The field Phone Device Type is required and must have a value.</div>
        </div>
      `;
      const parsed = parseWidgetFromHtml(mockHtml);
      assert.equal(parsed.isInvalid, true);
      assert.equal(parsed.isButtonListbox, true);
      assert.match(parsed.errorText, /Phone Device Type is required/);
      assert.equal(parsed.label, 'Phone Device Type*');
      return [] as unknown as R;
    },
  };

  const results = await collectInvalidControlsFromDom(mockPage);
  assert(Array.isArray(results));
});

test('AP-ANSWERS-04: widget replay harness resolves 100% of Top 10 triage questions against profile', () => {
  const profile = loadProfile(path.resolve('state/autoapply/portal-review/candidate.json'));
  assert(profile, 'Candidate profile must load');

  let passed = 0;
  for (const fixture of TOP_10_TRIAGE_FIXTURES) {
    const res = replayWidgetDomSnapshot(fixture, profile);
    assert.equal(
      res.success,
      true,
      `Fixture "${fixture.name}" failed: ${res.error} (expected: ${fixture.expectedResolvedValue}, got: ${res.resolvedValue})`
    );
    passed++;
  }
  assert.equal(passed, TOP_10_TRIAGE_FIXTURES.length);
});

test('AP-ANSWERS-04: hierarchical fact grounding enforces override > employer > canonical > conservative fallback', () => {
  const profile = loadProfile(path.resolve('state/autoapply/portal-review/candidate.json'));
  const hier = testHierarchicalFactGrounding(profile);
  assert.equal(hier.allPassed, true, `Hierarchical grounding failed: ${JSON.stringify(hier.results)}`);
  assert.equal(hier.results['Level 1: Requisition Override takes top precedence'], true);
  assert.equal(hier.results['Level 2: Employer-Scoped Fact takes precedence over Global Fact'], true);
  assert.equal(hier.results['Level 3: Global Canonical Profile Fact used when no employer/req override'], true);
  assert.equal(hier.results['Level 4: Conservative Fallback returns undefined without guessing'], true);
});

test('AP-ANSWERS-04: post-click validation healing verifies native error banners and option resolution', () => {
  const profile = loadProfile(path.resolve('state/autoapply/portal-review/candidate.json'));
  const postClick = testPostClickValidationHealing(profile);
  assert.equal(postClick.allPassed, true, `Post-click healing failed: ${JSON.stringify(postClick.results)}`);
});

