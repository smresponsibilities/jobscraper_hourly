import { classifyAtsField } from '../src/autoapply/classifier.js';
import { resolveCandidateAnswer } from '../src/autoapply/answers.js';
import { loadProfile } from '../src/autoapply/profile.js';

const profile = loadProfile('state/autoapply/portal-review/candidate.json');

// Test Gender question
const qGender = "6. What is your Gender?";
const classGender = classifyAtsField({
  label: qGender,
  name: "question_3de90dd9",
  id: "question_3de90dd9",
  type: "text",
  combobox: true,
  options: ['Male', 'Female', 'Do not wish to disclose']
});
console.log('qGender class:', classGender);

const ansGender = resolveCandidateAnswer(classGender.category, profile, {
  question: qGender,
  url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364',
  options: ['Male', 'Female', 'Do not wish to disclose']
});
console.log('ansGender result:', ansGender);

// Test Salary question
const qSalary = "8. What is your expected Annual salary?";
const classSalary = classifyAtsField({
  label: qSalary,
  name: "question_e22c270c",
  id: "question_e22c270c",
  type: "text",
  combobox: false
});
console.log('qSalary class:', classSalary);

const ansSalary = resolveCandidateAnswer(classSalary.category, profile, {
  question: qSalary,
  url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364'
});
console.log('ansSalary result:', ansSalary);
