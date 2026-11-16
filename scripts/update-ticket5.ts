import fs from 'node:fs';

// 1. Update src/autoapply/preflight.ts
let pf = fs.readFileSync('src/autoapply/preflight.ts', 'utf8');

// Remove amazon.jobs, workatastartup.com, ycombinator.com from UNSUPPORTED_PROPRIETARY_PORTAL_REGEX
pf = pf.replace(
  'jobs.apple.com|amazon.jobs|careers.microsoft.com',
  'jobs.apple.com|careers.microsoft.com'
);
pf = pf.replace(
  'eightfold.ai|ycombinator.com|workatastartup.com|linkedin.com',
  'eightfold.ai|linkedin.com'
);

// In blockedHostOrUrl, ensure Google is blocked and YC is unblocked
pf = pf.replace(
  'const blockedHostOrUrl = /(?:oraclecloud\\.com',
  'const blockedHostOrUrl = /(?:google\\.com\\/about\\/careers|careers\\.google\\.com|oraclecloud\\.com'
);
pf = pf.replace(
  'eightfold.ai|ycombinator.com|workatastartup.com|linkedin.com',
  'eightfold.ai|linkedin.com'
);

// Add Amazon and YC clauses to isSupportedDirectAtsJobUrl
const teamtailorClause = `  // 10. Teamtailor
  if (host.endsWith('.teamtailor.com') && /\\/jobs\\/[a-z0-9-]+/i.test(path)) {
    return true;
  }`;

const newClauses = `  // 10. Teamtailor
  if (host.endsWith('.teamtailor.com') && /\\/jobs\\/[a-z0-9-]+/i.test(path)) {
    return true;
  }

  // 11. Amazon Jobs (Ticket 5)
  if (host === 'amazon.jobs' || host.endsWith('.amazon.jobs')) {
    const parts = path.split('/').filter(Boolean);
    return parts.some(p => p.toLowerCase() === 'jobs') && parts.length >= 2;
  }

  // 12. Work at a Startup (YC) (Ticket 5)
  if (host === 'workatastartup.com' || host.endsWith('.workatastartup.com') || host === 'ycombinator.com') {
    const parts = path.split('/').filter(Boolean);
    return parts.some(p => p.toLowerCase() === 'jobs' || p.toLowerCase() === 'companies') && parts.length >= 2;
  }`;

if (!pf.includes('Amazon Jobs (Ticket 5)')) {
  if (pf.includes(teamtailorClause)) {
    pf = pf.replace(teamtailorClause, newClauses);
  } else {
    // CRLF fallback
    pf = pf.replace(teamtailorClause.replace(/\n/g, '\r\n'), newClauses.replace(/\n/g, '\r\n'));
  }
}

fs.writeFileSync('src/autoapply/preflight.ts', pf, 'utf8');
console.log('src/autoapply/preflight.ts successfully updated for Ticket 5');

// 2. Update src/autoapply/wizard.ts
let wiz = fs.readFileSync('src/autoapply/wizard.ts', 'utf8');

const teamtailorStrategy = `  teamtailor: {
    domains: ['teamtailor.com'],
    form: 'form[action*="/apply"], form[action*="/jobs/"], .teamtailor-form',
    marker: /teamtailor|tt-candidate/i,
    submit: 'button[type="submit"], input[type="submit"], button.apply-button',
  },`;

const newStrategies = `  teamtailor: {
    domains: ['teamtailor.com'],
    form: 'form[action*="/apply"], form[action*="/jobs/"], .teamtailor-form',
    marker: /teamtailor|tt-candidate/i,
    submit: 'button[type="submit"], input[type="submit"], button.apply-button',
  },
  amazon: {
    domains: ['amazon.jobs'],
    form: '#apply-form, form[action*="/apply"], [data-test-component="apply-form"]',
    marker: /amazon\\.jobs|apply-form/i,
    submit: 'button[type="submit"], input[type="submit"], #apply-button, button:has-text("Submit Application")',
  },
  workatastartup: {
    domains: ['workatastartup.com', 'ycombinator.com'],
    form: '#application-form, form[action*="/apply"], form',
    marker: /workatastartup\\.com|ycombinator\\.com/i,
    submit: 'button[type="submit"], input[type="submit"], button:has-text("Apply")',
  },`;

if (!wiz.includes('amazon: {')) {
  if (wiz.includes(teamtailorStrategy)) {
    wiz = wiz.replace(teamtailorStrategy, newStrategies);
  } else {
    wiz = wiz.replace(teamtailorStrategy.replace(/\n/g, '\r\n'), newStrategies.replace(/\n/g, '\r\n'));
  }
}

fs.writeFileSync('src/autoapply/wizard.ts', wiz, 'utf8');
console.log('src/autoapply/wizard.ts successfully updated for Ticket 5');
