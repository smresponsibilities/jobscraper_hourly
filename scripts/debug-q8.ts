import { classifyAtsField } from '../src/autoapply/classifier.js';
import { resolveCandidateAnswer } from '../src/autoapply/answers.js';
import { loadProfile } from '../src/autoapply/profile.js';

const p = loadProfile('state/autoapply/portal-review/candidate.json');

const info = {
  tag: 'input',
  type: 'number',
  id: 'question_e22c270c-03f4-471f-a674-dcc0a13f22c8',
  name: '',
  label: '',
  questionTitle: '8. What is your expected Annual salary?',
  ariaLabel: '',
  placeholder: '',
  fieldDescription: '',
  required: true
};

const classification = classifyAtsField(info as any);
console.log('Classification:', classification);

const ans = resolveCandidateAnswer(classification.category, p, {
  question: info.questionTitle,
  fieldType: info.type,
  url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364',
  company: 'BoschGroup',
  isRequired: true
});
console.log('Resolved answer:', ans);
