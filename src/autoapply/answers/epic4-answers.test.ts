import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveFormerEmployeeAnswer,
  resolveReferralNameAnswer,
  resolveDisciplineAnswer,
  resolveTotalExperienceYears,
  matchRegionStateOption,
  type MinimalProfileShape,
} from './profile-defaults.js';
import { evaluateSocialFieldSkip } from './social-skip.js';
import { resolveDeterministicUnknownQuestion, isHumanOnlyPrompt } from './qa-bank-rules.js';
import { resolveCandidateAnswer } from '../answers.js';
import { validateProfile } from '../profile.js';
import type { CandidateExtendedProfile } from '../types.js';

const SPARSE_PROFILE: MinimalProfileShape = {
  personal: { city: 'Bangalore', state: 'Karnataka', country: 'India' },
  professional: {
    skills: ['TypeScript', 'Playwright', 'Node.js'],
    noticePeriodDays: 30,
    totalYearsExperience: undefined,
  },
  education: [{ school: 'IIT', degree: 'B.Tech', fieldOfStudy: '' }],
  experience: [{ company: 'Morgan Stanley', title: 'Technology Apprentice', startDate: '2024-06', endDate: '2025-06' }],
  workAuthorization: { formerEmployee: undefined },
  declarations: { relativesAtCompany: undefined },
};

void test('TKT-401: nullish profile fields coerce safely instead of falling through', () => {
  assert.equal(resolveFormerEmployeeAnswer(SPARSE_PROFILE), 'No');
  assert.equal(resolveReferralNameAnswer(SPARSE_PROFILE, true), 'N/A');
  assert.equal(resolveReferralNameAnswer(SPARSE_PROFILE, false), undefined);
  assert.equal(resolveDisciplineAnswer(SPARSE_PROFILE), 'B.Tech');
  assert.equal(resolveTotalExperienceYears(SPARSE_PROFILE), '1');
});

void test('TKT-401: Indian state alias matching resolves KA / NCT of Delhi variants', () => {
  assert.equal(matchRegionStateOption('Karnataka', ['Select', 'MH', 'KA', 'TN']), 'KA');
  assert.equal(matchRegionStateOption('Delhi', ['Select', 'NCT of Delhi', 'Goa']), 'NCT of Delhi');
});

void test('TKT-402: social skip ignores required screening questions but skips optional Twitter URLs', () => {
  const screening = evaluateSocialFieldSkip({
    label: 'Do you share technical content on Twitter/X or LinkedIn?',
    name: 'q_social',
    id: 'q1',
    controlType: 'select',
    required: true,
  });
  assert.equal(screening.shouldSkip, false);

  const optionalUrl = evaluateSocialFieldSkip({
    label: 'Twitter URL',
    name: 'twitter_url',
    id: 'tw',
    controlType: 'url',
    required: false,
  });
  assert.equal(optionalUrl.shouldSkip, true);
});

void test('TKT-403: deterministic QA-bank answers top unknowns and refuses to fabricate absent skills', () => {
  const net = resolveDeterministicUnknownQuestion({
    question: 'Do you have dedicated highspeed internet?',
    descriptor: 'internet',
    controlType: 'select',
    required: true,
    options: ['Select', 'Yes', 'No'],
    profile: SPARSE_PROFILE,
  });
  assert.equal(net.matched, true);
  assert.equal(net.answer, 'Yes');

  const loc = resolveDeterministicUnknownQuestion({
    question: 'Please write where you are currently located. Example: Bangalore, India',
    descriptor: 'location',
    controlType: 'text',
    required: true,
    options: [],
    profile: SPARSE_PROFILE,
  });
  assert.equal(loc.answer, 'Bangalore, India');

  const cert = resolveDeterministicUnknownQuestion({
    question: 'I certify that the facts set forth in this application are true and complete.',
    descriptor: 'certify',
    controlType: 'checkbox',
    required: true,
    options: [],
    profile: SPARSE_PROFILE,
  });
  assert.equal(cert.answer, true);

  // Anti-fabrication: Kubernetes is NOT in SPARSE_PROFILE.professional.skills -> must be 'No'
  const absentSkill = resolveDeterministicUnknownQuestion({
    question: 'Do you have expert-level knowledge of Kubernetes?',
    descriptor: 'kubernetes',
    controlType: 'select',
    required: true,
    options: ['Select', 'Yes', 'No'],
    profile: SPARSE_PROFILE,
  });
  assert.equal(absentSkill.matched, true);
  assert.equal(absentSkill.answer, 'No');

  // Grounded positive: TypeScript IS in SPARSE_PROFILE.professional.skills -> 'Yes'
  const presentSkill = resolveDeterministicUnknownQuestion({
    question: 'Do you have expert-level knowledge of TypeScript?',
    descriptor: 'typescript',
    controlType: 'select',
    required: true,
    options: ['Select', 'Yes', 'No'],
    profile: SPARSE_PROFILE,
  });
  assert.equal(presentSkill.matched, true);
  assert.equal(presentSkill.answer, 'Yes');
});

void test('TKT-604: currency-aware compensation resolves INR and never fabricates absent USD/hourly rates', () => {
  const richProfile: MinimalProfileShape = {
    ...SPARSE_PROFILE,
    professional: {
      ...SPARSE_PROFILE.professional,
      workPreference: 'hybrid',
    },
    compensation: {
      expectedSalaryINR: 1200000,
      monthlySalaryINR: 100000,
      currency: 'INR',
    },
    languages: ['English', 'Hindi'],
  };

  const payRate = resolveDeterministicUnknownQuestion({
    question: 'What is your desired rate of pay?✱',
    descriptor: 'rate of pay',
    controlType: 'text',
    required: true,
    options: [],
    profile: richProfile,
  });
  assert.equal(payRate.matched, true);
  assert.equal(payRate.answer, '1200000 INR');

  const monthly = resolveDeterministicUnknownQuestion({
    question: 'What is your monthly salary requirement?✱',
    descriptor: 'monthly salary',
    controlType: 'text',
    required: true,
    options: [],
    profile: richProfile,
  });
  assert.equal(monthly.matched, true);
  assert.equal(monthly.answer, '100000 INR/month');

  const usdHourly = resolveDeterministicUnknownQuestion({
    question: 'What hourly rate in USD do you require?',
    descriptor: 'hourly usd',
    controlType: 'text',
    required: true,
    options: [],
    profile: richProfile,
  });
  assert.equal(usdHourly.matched, false);

  const usdAnnual = resolveDeterministicUnknownQuestion({
    question: 'Expected annual compensation in USD?',
    descriptor: 'annual usd',
    controlType: 'text',
    required: true,
    options: [],
    profile: richProfile,
  });
  assert.equal(usdAnnual.matched, false);

  const cityCheck = resolveDeterministicUnknownQuestion({
    question: 'Are you currently living in Hyderabad?✱',
    descriptor: 'hyderabad',
    controlType: 'select',
    required: true,
    options: ['Yes', 'No'],
    profile: richProfile,
  });
  assert.equal(cityCheck.matched, true);
  assert.equal(cityCheck.answer, 'No');

  const workModel = resolveDeterministicUnknownQuestion({
    question: 'Working Model Preference✱',
    descriptor: 'working model',
    controlType: 'select',
    required: true,
    options: [
      'Select...',
      'Residing in Bangalore and willing to work in a hybrid mode',
      'Residing outside Bangalore and willing to relocate and work in a hybrid mode',
      'Remote opportunities only',
    ],
    profile: richProfile,
  });
  assert.equal(workModel.matched, true);
  assert.equal(workModel.answer, 'Residing in Bangalore and willing to work in a hybrid mode');

  const langs = resolveDeterministicUnknownQuestion({
    question: 'Which additional language(s) do you speak at a professional level?✱',
    descriptor: 'languages',
    controlType: 'text',
    required: false,
    options: [],
    profile: richProfile,
  });
  assert.equal(langs.matched, true);
  assert.equal(langs.answer, 'English, Hindi');

  const startup = resolveDeterministicUnknownQuestion({
    question: 'Please provide the role, company name and short description of impact in each startup experience.',
    descriptor: 'startup',
    controlType: 'textarea',
    required: true,
    options: [],
    profile: richProfile,
  });
  assert.equal(startup.matched, true);
  assert.match(String(startup.answer), /Morgan Stanley.*not a startup/i);

  const validSample = {
    personal: { firstName: 'Test', email: 'test@example.com', country: 'India' },
    professional: { totalYearsExperience: 1, noticePeriodDays: 30, willingToRelocate: true, workPreference: 'hybrid' },
    workAuthorization: { authorizedInCountry: true, requiresSponsorshipNowOrFuture: false, formerEmployee: false, hasNonCompete: false, hasSecurityClearance: false, felonyConviction: false },
    eeo: { gender: 'Prefer not to say', raceOrEthnicity: 'Prefer not to say', isHispanicLatino: false, veteranStatus: 'Prefer not to say', disabilityStatus: 'Prefer not to say' },
    education: [],
    experience: [],
    compensation: { expectedSalaryINR: 1200000, monthlySalaryINR: 100000, currency: 'INR' },
  };
  assert.doesNotThrow(() => validateProfile(validSample));
  assert.throws(() => validateProfile({ ...validSample, compensation: { expectedSalaryINR: -5 } }), /nonnegative number/);
});

void test('TKT-704: current salary, EEO disclosure, accommodations plural, and honest IT-ops negatives', () => {
  const richProfile: MinimalProfileShape = {
    ...SPARSE_PROFILE,
    compensation: {
      expectedSalaryINR: 1200000,
      currentSalaryINR: 1044000,
      variablePayINR: 0,
      currency: 'INR',
    },
    applicationPreferences: { demographicDisclosure: 'prefer_not_to_disclose' },
    referralSources: ['LinkedIn'],
  };

  assert.equal(
    resolveDeterministicUnknownQuestion({
      question: 'Current fixed salary plus any other benefits?*',
      descriptor: 'fixed salary',
      controlType: 'textarea',
      required: true,
      options: [],
      profile: richProfile,
    }).answer,
    '1044000 INR'
  );
  assert.equal(
    resolveDeterministicUnknownQuestion({
      question: 'Current Variable Remuneration*',
      descriptor: 'variable remuneration',
      controlType: 'text',
      required: true,
      options: [],
      profile: richProfile,
    }).answer,
    '0 INR'
  );
  assert.equal(
    resolveDeterministicUnknownQuestion({
      question: 'Ethnic Identity*',
      descriptor: 'ethnic identity',
      controlType: 'text',
      required: true,
      options: [],
      profile: richProfile,
    }).answer,
    'Prefer not to say'
  );
  assert.equal(
    resolveDeterministicUnknownQuestion({
      question: 'Ethnic Identity*',
      descriptor: 'ethnic identity',
      controlType: 'text',
      required: true,
      options: [],
      profile: SPARSE_PROFILE,
    }).matched,
    false
  );
  assert.equal(
    resolveDeterministicUnknownQuestion({
      question: 'Do you require any reasonable accommodations or additional support during the recruitment process?*',
      descriptor: 'accommodations',
      controlType: 'select',
      required: true,
      options: ['Yes', 'No'],
      profile: richProfile,
    }).answer,
    'No'
  );
  assert.equal(
    resolveDeterministicUnknownQuestion({
      question: 'Have you integrated monitoring tools with ServiceNow or another ticketing system?*',
      descriptor: 'servicenow',
      controlType: 'select',
      required: true,
      options: ['Yes', 'No'],
      profile: richProfile,
    }).answer,
    'No'
  );
  assert.equal(
    resolveDeterministicUnknownQuestion({
      question: 'Please select the primary reason.✱',
      descriptor: 'primary reason',
      controlType: 'select-one',
      required: true,
      options: ['Select...', 'Indeed', 'LinkedIn'],
      profile: richProfile,
    }).answer,
    'LinkedIn'
  );
});

void test('TKT-803: named-company affiliation resolves grounded Yes/No, fails closed when empty, and tags human-only prompts', () => {
  const richCandidate = {
    ...SPARSE_PROFILE,
    personal: { ...SPARSE_PROFILE.personal, firstName: 'Aarav', email: 'aarav@example.test' },
  } as unknown as CandidateExtendedProfile;
  const emptyExpCandidate = {
    ...richCandidate,
    experience: [],
  } as unknown as CandidateExtendedProfile;

  assert.equal(
    resolveCandidateAnswer('unknown', richCandidate, {
      url: 'https://boards.greenhouse.io/fivetran/jobs/1',
      question: 'Have you ever provided services to Fivetran as a consultant?',
      fieldType: 'select-one',
      options: ['Select...', 'Yes', 'No'],
    }).value,
    'No'
  );
  assert.equal(
    resolveCandidateAnswer('unknown', richCandidate, {
      url: 'https://jobs.lever.co/perforce/1',
      question: 'Are you a prior employee or contractor of Perforce?✱',
      fieldType: 'select-one',
      options: ['Select...', 'Yes', 'No'],
    }).value,
    'No'
  );
  assert.equal(
    resolveCandidateAnswer('former_employee', richCandidate, {
      url: 'https://huron.wd1.myworkdayjobs.com/en-US/Huron/job/1',
      question: 'Have you previously worked for Huron Consulting Group, in any of our offices?',
      fieldType: 'text',
    }).value,
    'No'
  );
  assert.equal(
    resolveCandidateAnswer('former_employee', richCandidate, {
      url: 'https://morganstanley.wd5.myworkdayjobs.com/en-US/MS/job/1',
      question: 'Have you previously worked for Morgan Stanley?',
      fieldType: 'text',
    }).value,
    'Yes'
  );
  // Empty experience must remain unresolved (fails closed)
  assert.equal(
    resolveCandidateAnswer('former_employee', emptyExpCandidate, {
      url: 'https://example.test/job',
      question: 'Have you previously worked for Huron Consulting Group?',
      fieldType: 'text',
    }).value,
    undefined
  );

  // Research survey fallback + cover letter grounded summary
  assert.equal(
    resolveDeterministicUnknownQuestion({
      question: 'For research purposes only and unrelated to your application, please select the three factors *',
      descriptor: 'survey',
      controlType: 'text',
      required: true,
      options: [],
      profile: SPARSE_PROFILE,
    }).matched,
    true
  );
  assert.equal(
    resolveDeterministicUnknownQuestion({
      question: 'Cover Letter',
      descriptor: 'cover_letter',
      controlType: 'text',
      required: true,
      options: [],
      profile: SPARSE_PROFILE,
    }).matched,
    true
  );

  // Genuine human-only prompts never fabricate and tag needs_human_input
  const videoRes = resolveCandidateAnswer('unknown', richCandidate, {
    url: 'https://jobs.ashbyhq.com/co/1',
    question: 'Video (1-1.5 minutes, link via Loom, YouTube or similar): What is one technical skill you learned?',
    fieldType: 'text',
    isRequired: true,
  });
  assert.equal(videoRes.value, undefined);
  assert.equal(videoRes.reason, 'needs_human_input');
  assert.equal(isHumanOnlyPrompt('Tell me about a time you balanced speed vs. accuracy?*', SPARSE_PROFILE), true);
  assert.equal(isHumanOnlyPrompt('Have you worked with SQL and Python pipelines?', { ...SPARSE_PROFILE, professional: { skills: ['SQL'] } }), true);
  // PASS-2 (2026-12-04): anti-bot console-code prompts never emit a code
  // headless; they must park human-only instead of burning fill budget.
  assert.equal(isHumanOnlyPrompt('What is the application code found in the browser console at https://metabase.com/jobs (to help us filter out robots)?*', SPARSE_PROFILE), true);
  assert.equal(isHumanOnlyPrompt('Enter the code shown in your browser console to continue*', SPARSE_PROFILE), true);
  assert.equal(isHumanOnlyPrompt('How often do you use your browser console for debugging?*', SPARSE_PROFILE), false);
});
