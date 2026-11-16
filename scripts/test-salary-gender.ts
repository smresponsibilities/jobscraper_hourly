import { resolveCandidateAnswer } from '../src/autoapply/answers.js';
import { loadProfile } from '../src/autoapply/profile.js';

const p = loadProfile('state/autoapply/portal-review/candidate.json');
const ans = resolveCandidateAnswer('expected_salary', p, {
  question: '8. What is your expected Annual salary?',
  fieldType: 'number',
  url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364'
});
console.log('Expected salary resolved:', ans);

const ansGender = resolveCandidateAnswer('gender', p, {
  question: '6. What is your Gender?',
  fieldType: 'select',
  options: ['Male', 'Female', 'Do not wish to disclose'],
  url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364'
});
console.log('Gender resolved:', ansGender);
