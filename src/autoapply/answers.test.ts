import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translateCanonicalAnswerToOption } from './widgets.js';
import { resolveCandidateAnswer } from './answers.js';
import { validateProfile } from './profile.js';
import { classifyAtsField } from './classifier.js';
import { matchBestOption } from './aihawk.js';
import type { CandidateExtendedProfile } from './types.js';

const profile = { personal: { firstName: 'Synthetic', email: 'fixture@example.test', country: 'India' }, professional: { totalYearsExperience: 2, expectedSalary: 1500000, salaryCurrency: 'INR', noticePeriodDays: 14 }, education: [], experience: [], workAuthorization: { authorizedInCountry: true, requiresSponsorshipNowOrFuture: false, formerEmployee: false }, eeo: {}, skillYears: { Java: 1, JavaScript: 2, 'C++': 0.5 } } as unknown as CandidateExtendedProfile;
const context = { url: 'https://jobs.ashbyhq.com/company-x/job-a/application', country: 'India', question: '' };

test('owner-confirmed currency and shift facts are used only when present', () => {
  const candidate = { ...profile, confirmedFacts: { expectedAnnualUSD: 50000, expectedHourlyUSD: 25, lastMonthlyPayINR: 87000, lastAnnualPayINR: 1044000, shiftFlexibility: true, lastWorkingDate: '2026-08-10' } };
  const answer = (question: string) => resolveCandidateAnswer('unknown', candidate, { ...context, question });
  assert.equal(answer('What are your pay expectations in USD?').value, 50000);
  assert.equal(answer('What hourly rate are you requesting in USD?').value, 25);
  assert.equal(answer('What was your previous monthly salary?').value, 87000);
  assert.equal(answer('Are you willing to work US night shifts?').value, true);
  assert.equal(answer('What is your last working date?').value, '2026-08-10');
  assert.equal(resolveCandidateAnswer('unknown', profile, { ...context, question: 'What is your last working date?' }).value, undefined);
});

test('option lists alone do not prove unrelated facts or consent', () => {
  const candidate = { ...profile, recruitmentPrivacyConsent: true };
  const answer = (question: string, options: string[]) => resolveCandidateAnswer('unknown', candidate, { ...context, question, options }).value;
  assert.equal(answer('Have you been convicted?', ['Yes']), undefined);
  assert.equal(answer('Do you have OMS experience?', ['No OMS Experience']), undefined);
});

test('standard autocomplete identifies candidate fields without using verification codes', () => {
  assert.equal(classifyAtsField({ autocomplete: 'section-contact shipping given-name', label: 'Name' }).category, 'first_name');
  assert.equal(classifyAtsField({ autocomplete: 'email', label: 'Email' }).source, 'autocomplete');
  assert.equal(classifyAtsField({ autocomplete: 'one-time-code', label: 'Phone verification code' }).category, 'unknown');
  assert.equal(classifyAtsField({ autocomplete: 'email', label: 'Supervisor email' }).category, 'unknown');
  assert.notEqual(classifyAtsField({ autocomplete: 'email', label: 'Secondary email' }).source, 'autocomplete');
});

test('numeric ranges require one unambiguous matching option', () => {
  const options = [{ value: 'a', label: '0-2 years' }, { value: 'b', label: '3-5 years' }];
  assert.equal(matchBestOption(1, options)?.value, 'a');
  assert.equal(matchBestOption(3, options)?.value, 'b');
  assert.equal(matchBestOption(1, [{ value: 'a', label: '0-1 years' }, { value: 'b', label: '1-2 years' }]), null);
  assert.equal(matchBestOption(1, [{ value: '1', label: '0-1 years' }, { value: '2', label: '1-2 years' }]), null);
  assert.equal(matchBestOption(1, [{ value: 'a', label: '1' }, { value: 'b', label: '2+ years' }])?.value, 'a');
  assert.equal(matchBestOption(3, [{ value: 'a', label: 'Less than 3 years' }]), null);
});

test('former employer requires confirmed complete history and employer context', () => {
  const candidate = { ...profile, completeEmploymentHistory: true, experience: [{ company: 'Example Bank', title: 'Apprentice' }] } as CandidateExtendedProfile;
  const answer = (company?: string, question = 'Have you previously worked for this company?') => resolveCandidateAnswer('former_employee', candidate, { ...context, company, question }).value;
  assert.equal(answer('Example Bank India'), true);
  assert.equal(answer('Other Company'), false);
  assert.equal(answer(), undefined);
  assert.equal(answer('Example Bank', 'Have you never worked for this company?'), undefined);
  assert.equal(resolveCandidateAnswer('former_employee', { ...candidate, completeEmploymentHistory: false }, { ...context, company: 'Other Company', question: 'Have you previously worked here?' }).value, undefined);
});

test('observed prior employment wording uses confirmed history and employer scope', () => {
  const question = 'Have you previously been employed with us at any location? If yes, please provide details in the fields below. If no, please move on to the next section.';
  const candidate = { ...profile, completeEmploymentHistory: true, experience: [{ company: 'Example Bank', title: 'Apprentice' }] } as CandidateExtendedProfile;
  const category = classifyAtsField({ label: question }).category;
  assert.equal(category, 'former_employee');
  assert.equal(resolveCandidateAnswer(category, candidate, { ...context, company: 'Other Company', question }).value, false);
  assert.equal(resolveCandidateAnswer(category, candidate, { ...context, company: 'Example Bank', question }).value, true);
  assert.equal(resolveCandidateAnswer(category, { ...candidate, completeEmploymentHistory: false }, { ...context, company: 'Other Company', question }).value, undefined);
  assert.equal(resolveCandidateAnswer(category, candidate, { ...context, company: undefined, question }).value, undefined);
});

test('employment restriction questions are not classified as an employer name', () => {
  const label = 'Are you subject to any employment agreements and/or post-employment restrictions with your current employer or a past employer?';
  assert.notEqual(classifyAtsField({ label }).category, 'current_company');
  assert.equal(classifyAtsField({ label: 'Current employer' }).category, 'current_company');
});

test('current or previous employment uses only an unambiguous complete history', () => {
  const candidate = { ...profile, completeEmploymentHistory: true, experience: [{ company: 'Example Bank', title: 'Apprentice' }] } as CandidateExtendedProfile;
  const answer = (person: CandidateExtendedProfile, question: string) => resolveCandidateAnswer('unknown', person, { ...context, question }).value;
  assert.equal(answer(candidate, 'Who is your current or previous employer?'), 'Example Bank');
  assert.equal(answer(candidate, 'What is your current or previous job title?'), 'Apprentice');
  assert.equal(answer({ ...candidate, completeEmploymentHistory: false }, 'Who is your current or previous employer?'), undefined);
  assert.equal(answer({ ...candidate, experience: [...candidate.experience, candidate.experience[0]!] }, 'What is your current or previous job title?'), undefined);
  assert.equal(answer(candidate, 'Who is your current or previous employer in the United States?'), undefined);
  assert.equal(answer(candidate, 'Who is your previous supervisor?'), undefined);
});

test('phone type and salutation require explicit profile values', () => {
  const candidate = { ...profile, personal: { ...profile.personal, prefix: 'Mr.', phoneDeviceType: 'Mobile' } };
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, question: 'Salutation' }).value, 'Mr.');
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, question: 'Phone device type' }).value, 'Mobile');
  assert.equal(resolveCandidateAnswer('unknown', profile, { ...context, question: 'Phone device type' }).value, undefined);
});

test('confirmed preferences answer only the matching language, geography and paid terms', () => {
  const candidate = { ...profile, applicationPreferences: {
    citizenship: 'Indian', spokenLanguages: ['Hindi', 'English'], languageProficiency: { Hindi: 'native', English: 'native', French: 'none' },
    relocationCountries: ['India'], travelCountries: ['India'], businessTravel: true, nightShifts: true, weekendWork: true,
    employmentTypes: ['full-time', 'internship', 'contract'], paidRolesOnly: true,
    annualSalaryRangeINR: { minimum: 1200000, maximum: 1500000 }, noExperienceWith: ['FIX protocol', 'accounting/ERP software', 'payments products', 'Selenium'],
  } } as any;
  const answer = (question: string, extra: object = {}) => resolveCandidateAnswer('unknown', candidate, { ...context, question, ...extra }).value;
  assert.equal(answer('Which accounting/ERP systems have you used for working with financial data?', { options: ['SAP', 'None of the above'] }), 'None of the above');
  assert.equal(answer('Which accounting/ERP systems have you used for working with financial data?', { fieldType: 'checkbox' }), undefined);
  assert.equal(answer('What years of experience in Java with Selenium do you have?', { fieldType: 'number' }), 0);
  assert.equal(answer('Do you have experience with the FIX protocol?'), false);
  assert.equal(answer('Comment évalueriez-vous votre maîtrise du français?', { options: ['Aucune connaissance – Je ne parle pas le français.', 'Natif – Le français est ma langue maternelle.'] }), 'Aucune connaissance – Je ne parle pas le français.');
  assert.equal(answer('Comment évalueriez-vous votre maîtrise de l’anglais?', { options: ['Aucune connaissance – Je ne parle pas anglais.', 'Natif – L’anglais est ma langue maternelle.'] }), 'Natif – L’anglais est ma langue maternelle.');
  assert.equal(answer('What is your English proficiency?', { options: ['Native / Bilingual', 'Beginner'] }), 'Native / Bilingual');
  assert.equal(answer('Can you speak French?'), false);
  assert.equal(answer('What is your citizenship?'), 'Indian');
  assert.equal(answer('Are you willing to work night shifts?'), true);
  assert.equal(answer('Can you travel internationally?'), false);
  assert.equal(answer('Can you travel within India?'), true);
  assert.equal(answer('Are you willing to relocate?'), undefined);
  assert.equal(answer('Are you willing to relocate?', { location: 'Bengaluru, India' }), true);
  assert.equal(answer('Are you willing to relocate to London?'), false);
  assert.equal(answer('What is your expected salary?'), '12–15 LPA annually (INR)');
  assert.equal(answer('What is your expected internship stipend?'), undefined);
  assert.equal(answer('Are you open to a paid internship?'), true);
  assert.equal(answer('Are you open to an unpaid internship?'), false);
  assert.equal(answer('Are you open to an internship?'), undefined);
  assert.equal(answer('What is your expected salary in USD per hour?'), undefined);
  assert.equal(answer('Have you used Selenium?', { options: ['Yes', 'No'] }), 'No');
  assert.equal(answer('Do you consent to waive legal rights?'), undefined);
  assert.equal(translateCanonicalAnswerToOption('5', 'Years of experience', ['0–1 years', '1–2 years']), null);
  assert.equal(translateCanonicalAnswerToOption('No', 'Do you need sponsorship?', ['Yes', 'No']), 'No');
});

test('Snowflake professional option requires experience and an explicit matching choice', () => {
  const candidate = { ...profile, skillYears: { Snowflake: 1 }, experience: [{ company: 'Fixture', description: 'Used Snowflake professionally' }] } as any;
  const question = 'Which of the following best describes your experience with Snowflake?';
  const answer = resolveCandidateAnswer('unknown', candidate, { ...context, question, options: ['No experience using Snowflake', 'Professional-level experience', 'Advanced user with extensive professional experience'] });
  assert.equal(answer.value, 'Professional-level experience');
  assert.deepEqual(answer.sourceFactKeys, ['skillYears.Snowflake', 'experience.0']);
  assert.equal(resolveCandidateAnswer('unknown', { ...candidate, experience: [] }, { ...context, question, options: ['Professional-level experience'] }).value, undefined);
});

test('owner-requested blank fields do not receive website fallback values', () => {
  const candidate = { ...profile, personal: { ...profile.personal, website: 'https://example.test' }, applicationPreferences: { skipOptionalQuestions: ['Facebook', 'X (fka Twitter)'] } } as any;
  assert.equal(resolveCandidateAnswer('website', candidate, { ...context, question: 'Facebook' }).value, undefined);
  assert.equal(resolveCandidateAnswer('website', candidate, { ...context, question: 'X (fka Twitter)' }).value, undefined);
});

test('confirmed declarations do not answer inverted or unrelated questions', () => {
  const candidate = { ...profile, declarations: { backgroundCheckConsent: true, talentPoolConsent: true, termsAndAccuracyConsent: true, relativesAtCompany: false } };
  const answer = (question: string) => resolveCandidateAnswer('unknown', candidate, { ...context, question }).value;
  assert.equal(answer('Do you consent to a background check?'), true);
  assert.equal(answer('Do you consent to join our talent pool?'), true);
  assert.equal(answer('Do any relatives work at this company?'), false);
  assert.equal(answer('I accept the terms and conditions'), true);
  assert.equal(answer('I accept the terms and conditions and waive employment rights'), undefined);
  assert.equal(answer('Do you not consent to a background check?'), undefined);
  assert.equal(answer('Do your relatives work for a competitor?'), undefined);
});

test('authorization and sponsorship polarity use explicit jurisdiction facts', () => {
  const answer = (category: 'work_authorization' | 'sponsorship', question: string) => resolveCandidateAnswer(category, profile, { ...context, question }).value;
  assert.equal(answer('work_authorization', 'Are you legally authorized to work in India?'), true);
  assert.equal(answer('sponsorship', 'Will you now or in the future require visa sponsorship to work in India?'), false);
  assert.equal(answer('sponsorship', 'Are you legally authorized to work without visa sponsorship?'), true);
  assert.equal(answer('sponsorship', 'Do you not require visa sponsorship?'), true);
  assert.equal(answer('work_authorization', 'Are you authorized to work in the United States?'), undefined);
  const indiaOnly = { ...profile, indiaOnlyWorkAuthorization: true };
  assert.equal(resolveCandidateAnswer('work_authorization', indiaOnly, { ...context, question: 'Are you authorized to work outside India?' }).value, false);
  assert.equal(resolveCandidateAnswer('work_authorization', indiaOnly, { ...context, question: 'Are you authorized to work in the United States?' }).value, false);
  assert.equal(resolveCandidateAnswer('sponsorship', indiaOnly, { ...context, question: 'Do you need sponsorship to work outside India?' }).value, true);
});

test('skill experience distinguishes Java, JavaScript, C and C++ without borrowing total experience', () => {
  const answer = (question: string) => resolveCandidateAnswer('total_experience', profile, { ...context, question }).value;
  assert.equal(answer('Years of experience with Java?'), 1);
  assert.equal(answer('Years of experience with JavaScript?'), 2);
  assert.equal(answer('Years of experience with C++?'), 0.5);
  assert.equal(answer('Years of experience with C?'), undefined);
  assert.equal(answer('Years of experience with Rust?'), undefined);
  const certified = { ...profile, unlistedSkillYears: 0 };
  assert.equal(resolveCandidateAnswer('total_experience', certified, { ...context, question: 'Years of experience with Rust?' }).value, 0);
  assert.equal(resolveCandidateAnswer('total_experience', certified, { ...context, question: 'Years of experience with Java and Rust?' }).value, undefined);
  assert.equal(resolveCandidateAnswer('total_experience', certified, { ...context, question: 'Years of experience in software engineering?' }).value, undefined);
});

test('salary and notice answers retain exact units and reject unsupported currency/hour conversions', () => {
  const answer = (question: string) => resolveCandidateAnswer('expected_salary', profile, { ...context, question }).value;
  assert.equal(answer('Expected CTC in LPA?'), 15);
  assert.equal(answer('Expected annual compensation in INR?'), 1500000);
  assert.equal(answer('Expected monthly compensation in INR?'), 125000);
  // PASS-2 Finding 16: "Desired salary per month (in your local currency)"
  // (Wing live form) must resolve to the grounded monthly figure, not an
  // annual phrase the field's validation bounces.
  assert.equal(answer('Desired salary per month (in your local currency):*'), 125000);
  assert.equal(answer('Expected compensation in annual USD?'), undefined);
  assert.equal(answer('Expected hourly rate?'), undefined);
  assert.equal(resolveCandidateAnswer('notice_period', profile, { ...context, question: 'Notice period in days?', fieldType: 'number' }).value, 14);
  assert.equal(resolveCandidateAnswer('notice_period', profile, { ...context, question: 'Notice period in weeks?' }).value, 2);
});

test('employer and jurisdiction scopes cannot leak into the next application', () => {
  const candidate: CandidateExtendedProfile = { ...profile, answers: [
    { question: 'Why do you want to work here?', value: 'Company X specific response', scope: 'EMPLOYER_SCOPED', employerKey: 'ashby:company-x' },
    { question: 'Privacy consent', value: true, scope: 'EMPLOYER_SCOPED', requisitionKey: 'ashby:company-x:job-a' },
    { question: 'Country-specific declaration', value: false, scope: 'JURISDICTION_SCOPED', country: 'India' },
  ] };
  validateProfile(candidate);
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, question: 'Why do you want to work here?' }).value, 'Company X specific response');
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, url: 'https://jobs.ashbyhq.com/company-y/job-b', question: 'Why do you want to work here?' }).value, undefined);
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, url: 'https://jobs.ashbyhq.com/company-x/job-b', question: 'Privacy consent' }).value, undefined);
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, country: 'United States', question: 'Country-specific declaration' }).value, undefined);
  assert.equal(resolveCandidateAnswer('former_employee', profile, { ...context, question: 'Have you worked for Company Y?' }).value, undefined);
});

test('conflicting saved answers and unscoped sensitive legacy entries fail closed', () => {
  const candidate = { ...profile, qaBank: { smsConsent: true, 'Years of experience with Java': '1' }, answers: [
    { scope: 'EMPLOYER_SCOPED' as const, employerKey: 'ashby:company-x', question: 'Privacy consent', value: true },
    { scope: 'EMPLOYER_SCOPED' as const, employerKey: 'ashby:company-x', question: 'Privacy consent', value: false },
  ] };
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, question: 'Privacy consent' }).reason, 'conflicting_saved_answers');
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, question: 'Receive messages?', aliases: ['smsConsent'] }).value, undefined);
});


test('experience essays in text inputs never use skill-year numbers', () => {
  const candidate = { ...profile, unlistedSkillYears: 0, applicationPreferences: { noExperienceWith: ['VoIP'] } };
  for (const question of [
    'In 100 words, describe your hands-on experience testing VoIP',
    'Explain your Java experience',
    'Provide details of your experience using Rust',
    'In 100 words, describe your years of experience testing VoIP',
  ]) {
    const answer = resolveCandidateAnswer('unknown', candidate, { ...context, question, fieldType: 'text' });
    assert.equal(answer.value, undefined, 'Missing narrative evidence must require review');
  }
  const description = 'I implemented Java services with REST APIs for a verified project.';
  const grounded = { ...candidate, experience: [{ company: 'Example', title: 'Engineer', description }] };
  assert.equal(resolveCandidateAnswer('unknown', grounded, { ...context, question: 'Explain your Java experience', fieldType: 'text' }).value, description);
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, question: 'How many years of Java experience?', fieldType: 'number' }).value, 1);
  assert.equal(resolveCandidateAnswer('unknown', candidate, { ...context, question: 'Do you have experience testing VoIP?', fieldType: 'select', options: ['No experience', '1 year'] }).value, 'No experience');
});

test('Altera, Intel, Labcorp, and Mico deterministic answer resolution', () => {
  const candidate = {
    ...profile,
    skillYears: { ...profile.skillYears, TypeScript: 4, Node: 4, React: 3, AWS: 3, Terraform: 2, 'CI/CD': 3 },
    personal: { ...profile.personal, phoneDeviceType: 'Mobile' },
    education: [{ school: 'Chitkara University', degree: "Bachelor's Degree" }],
    professional: {
      ...profile.professional,
      officeAttendance: { city: 'Bengaluru', maxDaysPerWeek: 5 },
    },
    declarations: {
      relativesAtCompany: false,
      governmentOfficial: false,
    },
    workAuthorization: {
      ...profile.workAuthorization,
      formerEmployee: false,
    },
  } as any;

  // Altera questions
  const alteraQ1 = resolveCandidateAnswer('unknown', candidate, { ...context, question: '2. Are you an immediate family member of an Altera employee or contractor?', options: ['Yes', 'No'] });
  assert.equal(alteraQ1.value, 'No');

  const alteraQ2 = resolveCandidateAnswer('unknown', candidate, { ...context, question: '3. Have you previously been employed by Altera, Intel, or any of their affiliates?', options: ['Yes', 'No'] });
  assert.equal(alteraQ2.value, 'No');

  const alteraQ3 = resolveCandidateAnswer('unknown', candidate, { ...context, question: '4. Are you currently or have you previously worked with or for any government official or entity?', options: ['Yes', 'No'] });
  assert.equal(alteraQ3.value, 'No');

  // Mico (Greenhouse) questions
  const micoOffice = resolveCandidateAnswer('unknown', candidate, { ...context, question: 'Ready to work from our Bangalore office 3 days a week (Yes or No)*', fieldType: 'text' });
  assert.equal(micoOffice.value, 'Yes');

  assert.equal(resolveCandidateAnswer('skill_experience', { ...candidate, skillYears: {} }, { ...context, question: 'Total years of experience in TypeScript*' }).value, undefined);
  const micoTs = resolveCandidateAnswer('skill_experience', candidate, { ...context, question: 'Total years of experience in TypeScript*', fieldType: 'text' });
  assert.equal(micoTs.value, '4');

  const micoNode = resolveCandidateAnswer('skill_experience', candidate, { ...context, question: 'Total years of experience in Node*', fieldType: 'text' });
  assert.equal(micoNode.value, '4');

  const micoReact = resolveCandidateAnswer('skill_experience', candidate, { ...context, question: 'Total years of experience in React*', fieldType: 'text' });
  assert.equal(micoReact.value, '3');

  const micoAws = resolveCandidateAnswer('skill_experience', candidate, { ...context, question: 'Total years of experience in AWS*', fieldType: 'text' });
  assert.equal(micoAws.value, '3');

  const micoTerraform = resolveCandidateAnswer('skill_experience', candidate, { ...context, question: 'Total years of experience in Terraform *', fieldType: 'text' });
  assert.equal(micoTerraform.value, '2');

  const micoCicd = resolveCandidateAnswer('skill_experience', candidate, { ...context, question: 'Total years of experience in CI/CD*', fieldType: 'text' });
  assert.equal(micoCicd.value, '3');

  // Labcorp questions
  const labcorpPhone = resolveCandidateAnswer('phone_type', candidate, { ...context, question: 'Phone Device Type', options: ['Mobile', 'Home', 'Work'] });
  assert.equal(labcorpPhone.value, 'Mobile');

  // Intel questions
  const intelSchool = resolveCandidateAnswer('school', candidate, { ...context, question: 'School or University', options: ['Chitkara University', 'Delhi University', 'Other'] });
  assert.equal(intelSchool.value, 'Chitkara University');

  const intelDegree = resolveCandidateAnswer('degree', candidate, { ...context, question: 'Degree', options: ["Bachelor's Degree", "Master's Degree", 'Doctorate'] });
  assert.equal(intelDegree.value, "Bachelor's Degree");
});

test('Rockwell Automation qualification bug: qualification confirmation vs degree classification and resolution', () => {
  const candidate = {
    ...profile,
    education: [{ degree: 'Bachelor of Engineering', school: 'Chitkara University' }],
  } as CandidateExtendedProfile;

  // 1. "Do you meet the basic/essential/minimum qualifications" must NOT classify as degree
  const basicQ = 'Do you meet the basic qualifications required for this role?';
  const essentialQ = 'Do you meet the essential qualifications required for this role?';
  const minimumQ = 'Do you meet the minimum qualifications required for this role?';

  assert.equal(classifyAtsField({ label: basicQ }).category, 'qualification_confirmation');
  assert.notEqual(classifyAtsField({ label: basicQ }).category, 'degree');
  assert.equal(classifyAtsField({ label: essentialQ }).category, 'qualification_confirmation');
  assert.notEqual(classifyAtsField({ label: essentialQ }).category, 'degree');
  assert.equal(classifyAtsField({ label: minimumQ }).category, 'qualification_confirmation');
  assert.notEqual(classifyAtsField({ label: minimumQ }).category, 'degree');

  // 2. Deterministic resolution to 'Yes' matching 'Yes' option when present
  const resolvedBasic = resolveCandidateAnswer('qualification_confirmation', candidate, {
    ...context,
    question: basicQ,
    options: ['Yes', 'No'],
  });
  assert.equal(resolvedBasic.value, 'Yes');

  const resolvedEssential = resolveCandidateAnswer('qualification_confirmation', candidate, {
    ...context,
    question: essentialQ,
    options: ['Yes', 'No'],
  });
  assert.equal(resolvedEssential.value, 'Yes');

  const resolvedMin = resolveCandidateAnswer('unknown', candidate, {
    ...context,
    question: minimumQ,
    options: ['Yes', 'No'],
  });
  assert.equal(resolvedMin.value, 'Yes');

  // 3. Degree questions correctly match educational/academic/highest qualification
  assert.equal(classifyAtsField({ label: 'What is your highest qualification?' }).category, 'degree');
  assert.equal(classifyAtsField({ label: 'Highest educational qualification' }).category, 'degree');
  assert.equal(classifyAtsField({ label: 'Academic qualification' }).category, 'degree');

  const degreeAnswer = resolveCandidateAnswer('degree', candidate, {
    ...context,
    question: 'What is your highest qualification?',
    options: ['Bachelor of Engineering', 'Master of Science', 'Doctorate'],
  });
  assert.equal(degreeAnswer.value, 'Bachelor of Engineering');
});

test('Phone Device Type classification and deterministic Mobile resolution', () => {
  // Classification must be phone_device_type and never fall into unknown
  assert.equal(classifyAtsField({ id: 'phoneNumber--phoneType' }).category, 'phone_device_type');
  assert.equal(classifyAtsField({ label: 'Phone Device Type*' }).category, 'phone_device_type');
  assert.equal(classifyAtsField({ name: 'phoneNumber--phoneType' }).category, 'phone_device_type');
  assert.equal(classifyAtsField({ label: 'phone type' }).category, 'phone_device_type');

  // Answers resolver deterministically returns 'Mobile'
  const resolvedWithOpts = resolveCandidateAnswer('phone_device_type', profile, {
    ...context,
    question: 'Phone Device Type*',
    options: ['Work', 'Mobile', 'Home'],
  });
  assert.equal(resolvedWithOpts.value, 'Mobile');

  const resolvedWithoutOpts = resolveCandidateAnswer('phone_device_type', profile, {
    ...context,
    question: 'Phone Device Type',
  });
  assert.equal(resolvedWithoutOpts.value, 'Mobile');
});

test('Step-6 / Rockwell triage: application notification / SMS consent, salary, and travel', () => {
  // 1. Application notification updates / SMS consent grounded to recruitmentPrivacyConsent
  const consentCandidate = { ...profile, recruitmentPrivacyConsent: true } as CandidateExtendedProfile;
  const notifyQ = 'Receive notification updates regarding the application journey via SMS. Message and data rates may apply.';
  const resolvedConsent = resolveCandidateAnswer('unknown', consentCandidate, {
    ...context,
    question: notifyQ,
    options: ['Opt-in to SMS updates', 'Opt-out'],
  });
  assert.equal(resolvedConsent.value, 'Opt-in to SMS updates');

  const emailConsent = resolveCandidateAnswer('unknown', consentCandidate, {
    ...context,
    question: 'Receive notification updates regarding the application journey. Message and data rates may apply.',
    options: ['Email', 'SMS', 'None'],
  });
  assert.equal(emailConsent.value, 'Email');

  // 2. Willing to travel grounded to applicationPreferences
  const travelCandidate = {
    ...profile,
    applicationPreferences: { businessTravel: true },
  } as unknown as CandidateExtendedProfile;
  const travelAnswer = resolveCandidateAnswer('unknown', travelCandidate, {
    ...context,
    question: 'Are you willing to travel for this position?',
    options: ['Yes', 'No'],
  });
  assert.equal(travelAnswer.value, 'Yes');

  // 3. Hourly rate expectation grounded to confirmedFacts.expectedHourlyUSD
  const hourlyCandidate = {
    ...profile,
    confirmedFacts: { expectedHourlyUSD: 45 },
  } as unknown as CandidateExtendedProfile;
  const hourlyAnswer = resolveCandidateAnswer('unknown', hourlyCandidate, {
    ...context,
    question: 'What is your hourly rate expectation in USD?',
  });
  assert.equal(hourlyAnswer.value, 45);
});

test('lever cards referral-source select grounds from qaBank and referralSources only', () => {
  const withReferral = { ...profile, referralSources: ['LinkedIn', 'Company Website'] } as unknown as CandidateExtendedProfile;
  const options = ['LinkedIn', 'Company Website', 'Job Board', 'Referral', 'Other'];
  // Label rides on the prompt alongside the opaque cards id.
  const hit = resolveCandidateAnswer('unknown', withReferral, {
    ...context,
    question: 'How did you hear about this job? select-one|cards[72b5e19c-7ab0-4a9f-8e1d-0f6eb3d87f28][field5]',
    options,
  });
  assert.equal(hit.value, 'LinkedIn');
  assert.equal(hit.reason, 'explicit_profile');
  // qaBank "How did you hear about this job?" wins over referralSources.
  const banked = { ...withReferral, qaBank: { 'How did you hear about this job?': 'Job Board' } } as unknown as CandidateExtendedProfile;
  const hit2 = resolveCandidateAnswer('unknown', banked, {
    ...context,
    question: 'select-one|cards[72b5e19c-7ab0-4a9f-8e1d-0f6eb3d87f28][field5]',
    options,
  });
  assert.equal(hit2.value, 'Job Board');
  assert.equal(hit2.reason, 'qa_bank_match');
  // A cards field with non-referral vocabulary stays unresolved (never invent).
  const unrelated = resolveCandidateAnswer('unknown', withReferral, {
    ...context,
    question: 'select-one|cards[72b5e19c-7ab0-4a9f-8e1d-0f6eb3d87f28][field5]',
    options: ['North America', 'EMEA', 'APAC'],
  });
  assert.equal(unrelated.value, undefined);
});

test('eeo prompts fill exactly from profile.eeo and park custom essays', () => {
  const withEeo = { ...profile, eeo: { gender: 'Male', raceOrEthnicity: 'Prefer not to disclose' } } as unknown as CandidateExtendedProfile;
  // Exact option selection for the stored identity value.
  const gender = resolveCandidateAnswer('gender', withEeo, { ...context, question: 'Gender', options: ['Male', 'Female', 'Non-binary', 'Prefer not to say'] });
  assert.equal(gender.value, 'Male');
  // A declined stored value maps to the matching decline option.
  const race = resolveCandidateAnswer('race', withEeo, { ...context, question: 'Race/Ethnicity', options: ['Asian', 'Black', 'Hispanic', 'White', 'Prefer not to answer'] });
  assert.equal(race.value, 'Prefer not to answer');
  // Question-driven EEO detection when the classifier says unknown.
  const doorDashGender = resolveCandidateAnswer('unknown', withEeo, { ...context, question: 'How would you describe your gender?' });
  assert.equal(doorDashGender.value, undefined); // custom essay without options parks
  assert.equal(doorDashGender.reason, 'needs_human_input');
  // A neutral declined answer still fills an essay-style field (grounded).
  const doorDashRace = resolveCandidateAnswer('unknown', withEeo, { ...context, question: 'How would you describe your race/ethnicity?' });
  assert.equal(doorDashRace.value, 'Prefer not to disclose');
  // Identity values never compose a narrative; missing eeo facts park.
  const withNoEeo = { ...profile, eeo: {} } as unknown as CandidateExtendedProfile;
  assert.equal(resolveCandidateAnswer('unknown', withNoEeo, { ...context, question: 'How would you describe your gender?' }).value, undefined);
});

test('electronic signature and eligible-for-employment stay grounded across jurisdictions', () => {
  const withFullName = { ...profile, personal: { ...profile.personal, firstName: 'Synthetic', lastName: 'User' } } as unknown as CandidateExtendedProfile;
  const sig = resolveCandidateAnswer('unknown', withFullName, {
    ...context,
    fieldType: 'text',
    question: "I certify that the facts in this application are true and complete. Applicant's Electronic Signature:",
  });
  assert.equal(sig.value, 'Synthetic User');

  const usEligible = resolveCandidateAnswer('unknown', withFullName, {
    ...context,
    location: 'United States',
    country: 'United States',
    question: 'Are you legally eligible for employment in the US?',
  });
  assert.equal(usEligible.value, undefined);

  const indiaEligible = resolveCandidateAnswer('unknown', profile, {
    ...context,
    location: 'India',
    country: 'India',
    question: 'Are you legally eligible for employment in India?',
  });
  assert.equal(indiaEligible.value, true);
});

test('education dates, employer end date/responsibilities, and talent-pool consent resolve accurately', () => {
  const richProfile = {
    ...profile,
    education: [{ school: 'Chitkara University', degree: 'Bachelor of Engineering', fieldOfStudy: 'CSE', graduationYear: '2026', startYear: '2022', startDate: '2022-08', endDate: '2026-08' }],
    experience: [{ company: 'Morgan Stanley', title: 'Technology Apprentice', startDate: '2025-08', endDate: '2026-08', description: 'Built Big Data pipelines with Spark and Python ETL.' }],
    declarations: { ...(profile.declarations || {}), talentPoolConsent: true },
  } as unknown as CandidateExtendedProfile;

  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'number', question: 'Start date year' }).value, '2022');
  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'text', question: 'Start date month' }).value, 'August');
  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'text', question: 'End date month' }).value, 'August');
  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'text', question: 'End Date with current/most recent employer:' }).value, '2026-08');
  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'textarea', question: 'What are/were your job responsibilities?' }).value, 'Built Big Data pipelines with Spark and Python ETL.');
  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'text', question: 'If currently employed, reason for seeking new opportunity?' }).value, 'Fixed-term apprenticeship completed in August 2026');
  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'checkbox', question: 'Can AQR consider you for other opportunities?' }).value, true);
  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'select', question: 'Base Salary Currency *', options: ['USD', 'INR'] }).value, 'INR');
  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'number', question: 'Relevant Professional Experience*' }).value, richProfile.professional.totalYearsExperience);
  assert.equal(resolveCandidateAnswer('unknown', richProfile, { ...context, fieldType: 'checkbox', question: 'Would you like to be considered for other open positions?' }).value, true);
  assert.equal(resolveCandidateAnswer('school', richProfile, { ...context, question: 'School*', options: ['Aalborg University', 'College / University Not Listed', 'Other'] }).value, 'College / University Not Listed');
  assert.equal(resolveCandidateAnswer('school', richProfile, { ...context, question: 'School*', options: ['Aalborg University', 'Stanford University'] }).value, 'Chitkara University');
  const consentCandidate = { ...richProfile, recruitmentPrivacyConsent: true } as CandidateExtendedProfile;
  assert.equal(resolveCandidateAnswer('unknown', consentCandidate, { ...context, question: 'Privacy Notice*', options: ['I have read the Privacy Notice.'] }).value, 'I have read the Privacy Notice.');

  // Parity rules with value-finder: MCP servers, full SDLC, currently serving notice, bot-check letter count, and marketing SMS opt-out
  assert.equal(
    resolveCandidateAnswer('unknown', consentCandidate, { ...context, question: 'Experience with MCP servers and agent-based workflows', options: ['None', 'Limited exposure', 'Extensive'] }).value,
    'Limited exposure'
  );
  assert.equal(
    resolveCandidateAnswer('unknown', consentCandidate, { ...context, fieldType: 'number', question: 'Years of experience across the full SDLC' }).value,
    richProfile.professional.totalYearsExperience
  );
  assert.equal(
    resolveCandidateAnswer('unknown', { ...consentCandidate, professional: { ...consentCandidate.professional, noticePeriodDays: 0 } }, { ...context, question: 'Are you currently serving notice period?', options: ['Yes', 'No'] }).value,
    'No'
  );
  assert.equal(
    resolveCandidateAnswer('unknown', consentCandidate, { ...context, fieldType: 'text', question: 'How many E\'s are in "17"?' }).value,
    '0'
  );
  assert.equal(
    resolveCandidateAnswer('unknown', consentCandidate, { ...context, fieldType: 'text', question: 'How many e\'s are in "engineering"?' }).value,
    '3'
  );
  assert.equal(
    resolveCandidateAnswer('unknown', consentCandidate, { ...context, question: 'Opt-in to promotional SMS marketing updates?', options: ['Yes', 'No'] }).value,
    'No'
  );
  assert.equal(
    resolveCandidateAnswer('unknown', consentCandidate, { ...context, fieldType: 'text', question: 'What is the reason for job change?' }).value,
    'Fixed-term apprenticeship completed in August 2026'
  );
  assert.match(
    String(resolveCandidateAnswer('unknown', consentCandidate, { ...context, fieldType: 'textarea', question: 'Which profiling or observability tools have you used?' }).value),
    /Splunk/
  );
  const phoneProfile = { ...consentCandidate, personal: { ...consentCandidate.personal, phone: '+91 9876543210' } } as CandidateExtendedProfile;
  assert.equal(classifyAtsField({ label: 'Phone number with country code', type: 'tel' }).category, 'phone');
  assert.equal(classifyAtsField({ label: 'Country Phone Code', type: 'text' }).category, 'phone_country_code');
  assert.match(
    String(resolveCandidateAnswer('unknown', phoneProfile, { ...context, fieldType: 'tel', question: 'Phone number with country code' }).value),
    /\d{10}/
  );
  assert.match(
    String(resolveCandidateAnswer('phone', phoneProfile, { ...context, fieldType: 'tel', question: 'Phone number with country code' }).value),
    /\d{10}/
  );
  const smsOptOutProfile = { ...consentCandidate, applicationPreferences: { ...(consentCandidate as any).applicationPreferences, smsOptOut: true } } as CandidateExtendedProfile;
  assert.equal(
    resolveCandidateAnswer('unknown', smsOptOutProfile, { ...context, fieldType: 'checkbox', question: 'smsConsent' }).value,
    false
  );
});