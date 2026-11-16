import { classifyAtsField } from '../src/autoapply/classifier.js';
import { resolveCandidateAnswer } from '../src/autoapply/answers.js';
import { loadProfile } from '../src/autoapply/profile.js';

const profile = loadProfile('state/autoapply/portal-review/candidate.json');

const info = {
  id: "question_e22c270c-03f4-471f-a674-dcc0a13f22c8",
  name: "",
  questionTitle: "8. What is your expected Annual salary?",
  label: "",
  ariaLabel: "",
  placeholder: "",
  fieldDescription: "",
  tag: "input",
  type: "number",
  required: true,
  combobox: false,
};

const classification = classifyAtsField({ ...info, widgetKind: undefined });
console.log('Classification:', classification);

const answerContext = {
  url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364',
  question: info.questionTitle || info.label,
  aliases: [info.label, info.name, info.id, info.ariaLabel].filter(Boolean),
  fieldType: info.type,
  options: undefined,
  isRequired: info.required,
  attemptNumber: 1
};

const dynamic = resolveCandidateAnswer(classification.category, profile, answerContext);
console.log('Dynamic answer:', dynamic);
