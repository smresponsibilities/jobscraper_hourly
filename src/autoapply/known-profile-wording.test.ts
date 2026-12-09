import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveCandidateAnswer } from './answers.js';
import type { CandidateExtendedProfile } from './types.js';

const profile = { personal: {}, professional: { currentSalary: 900000, salaryCurrency: 'INR' }, workAuthorization: { formerEmployee: false }, declarations: { relativesAtCompany: false }, completeEmploymentHistory: true, eeo: {}, education: [], experience: [{ company: 'Example Bank', title: 'Engineer' }] } as unknown as CandidateExtendedProfile;
const employment = 'Are you now or have you ever been employed or contracted by an FIS company?*';
const relatives = 'Do you have any relatives that currently work for FIS?*';
const salary = 'What is your current or most recent salary?*';
const answer = (question: string, candidate = profile) => resolveCandidateAnswer('unknown', candidate, { question, company: 'FIS', url: 'https://fis.wd1.myworkdayjobs.com/careers/job/Engineer_R1', country: 'India' }).value;

test('Workday questionnaire wording uses provided facts, including affirmative declarations', () => {
  assert.equal(answer(employment), false);
  assert.equal(answer(relatives), false);
  assert.equal(Number(answer(salary)), 900000);
  const affirmative = { ...profile, experience: [{ company: 'FIS', title: 'Engineer' }], declarations: { relativesAtCompany: true } } as CandidateExtendedProfile;
  assert.equal(answer(employment, affirmative), true);
  assert.equal(answer(relatives, affirmative), true);
  assert.equal(Number(answer(salary, { ...profile, professional: { ...profile.professional, currentSalary: 0, salaryCurrency: 'INR' } })), 0);
});

test('missing employment, relationship and salary facts stay unresolved', () => {
  const absent = { ...profile, professional: {}, workAuthorization: {}, declarations: {}, completeEmploymentHistory: false } as CandidateExtendedProfile;
  for (const question of [employment, relatives, salary, 'Do you have relatives employed by this company?']) assert.equal(answer(question, absent), undefined);
});

test('preferred-name checkbox requires an explicit preferred name', () => {
  const context = { url: 'https://example.test/jobs/fixture', question: 'I have a preferred name', fieldType: 'checkbox' };
  assert.equal(resolveCandidateAnswer('unknown', profile, context).value, undefined);
  const withName = { ...profile, personal: { ...profile.personal, preferredName: 'Sam' } };
  assert.equal(resolveCandidateAnswer('unknown', withName, context).value, true);
});
