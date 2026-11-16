import { isSupportedDirectAtsJobUrl, isUnsupportedProprietaryPortal } from '../src/autoapply/preflight.js';
import { identifyApplicationAts } from '../src/autoapply/wizard.js';

const testCases = [
  { url: 'https://www.amazon.jobs/en/jobs/2612345/software-dev-engineer', expectSupported: true, expectBlocked: false, expectAts: 'amazon' },
  { url: 'https://www.workatastartup.com/jobs/65432', expectSupported: true, expectBlocked: false, expectAts: 'workatastartup' },
  { url: 'https://www.google.com/about/careers/applications/jobs/results/12345', expectSupported: false, expectBlocked: true },
  { url: 'https://careers.google.com/jobs/results/99999', expectSupported: false, expectBlocked: true },
];

for (const tc of testCases) {
  const supported = isSupportedDirectAtsJobUrl(tc.url);
  const blocked = isUnsupportedProprietaryPortal(tc.url);
  const ats = tc.expectAts ? identifyApplicationAts(tc.url) : 'n/a';
  console.log(tc.url);
  console.log('  supported:', supported, '(expected ' + tc.expectSupported + ')');
  console.log('  blocked:', blocked, '(expected ' + tc.expectBlocked + ')');
  if (tc.expectAts) console.log('  ats:', ats, '(expected ' + tc.expectAts + ')');
  if (supported !== tc.expectSupported || blocked !== tc.expectBlocked || (tc.expectAts && ats !== tc.expectAts)) {
    console.error('MISMATCH on', tc.url);
    process.exit(1);
  }
}
console.log('ALL TICKET 5 URL TESTS PASSED!');
