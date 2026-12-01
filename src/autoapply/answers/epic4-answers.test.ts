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
import { resolveDeterministicUnknownQuestion } from './qa-bank-rules.js';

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
