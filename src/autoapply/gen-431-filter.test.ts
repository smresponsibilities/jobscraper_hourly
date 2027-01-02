import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  NON_TECH_TITLE_REGEX,
  WHITELIST_SOFTWARE_TITLE_REGEX,
  evaluateCandidateJobFit,
} from './candidate-fit-filter.js';
import { scrubNonTechJobs } from '../../scripts/scrub-non-tech-jobs.js';

test('GEN-431: NON_TECH_TITLE_REGEX catches non-tech, operational, sales, and senior management roles', () => {
  const rejectedTitles = [
    'Director of Human Resources',
    'Business Development Representative',
    'Legal Counsel',
    'Engineering Operations Manager',
    'Customer Support Specialist',
    'Corporate Accountant',
    'Head of Talent Acquisition',
    'Clinical Nurse Specialist',
    'Procurement Specialist',
    'Social Media Manager',
    'HVAC Tech',
    'Quality Inspector',
    'Civil Drafter',
    'Structural Drafter',
    'Hardware Technician',
    'Safety Officer',
    'Site Supervisor',
    'Tax Auditor',
  ];

  for (const title of rejectedTitles) {
    assert.ok(
      NON_TECH_TITLE_REGEX.test(title),
      `Expected "${title}" to match NON_TECH_TITLE_REGEX`
    );
  }
});

test('GEN-431: WHITELIST_SOFTWARE_TITLE_REGEX whitelists authentic core SWE/Data/ML roles', () => {
  const whitelistedTitles = [
    'Software Engineer',
    'Backend Engineer',
    'Frontend Developer',
    'Full Stack Engineer',
    'Data Engineer',
    'Data Platform Engineer',
    'Machine Learning Engineer',
    'ML Engineer',
    'AI Engineer',
    'Cloud Engineer',
    'DevOps Engineer',
    'Platform Engineer',
    'SRE',
  ];

  for (const title of whitelistedTitles) {
    assert.ok(
      WHITELIST_SOFTWARE_TITLE_REGEX.test(title),
      `Expected "${title}" to match WHITELIST_SOFTWARE_TITLE_REGEX`
    );
  }
});

test('GEN-431: evaluateCandidateJobFit enforces zero-leak gating with whitelist override', () => {
  // Pure non-tech role -> rejected
  const resNonTech = evaluateCandidateJobFit({
    title: 'Business Development Manager',
    company: 'TechCorp',
    location: 'Bengaluru, India',
  });
  assert.equal(resNonTech.allowed, false, 'Business development must be rejected');

  // Whitelisted tech role with overlapping non-tech token -> allowed
  const resWhitelisted = evaluateCandidateJobFit({
    title: 'Software Engineer - Sales Platform',
    company: 'TechCorp',
    location: 'Bengaluru, India',
  });
  assert.equal(resWhitelisted.allowed, true, 'Software Engineer role must be whitelisted');
  assert.equal(evaluateCandidateJobFit({ title: 'Data Warehouse Engineer', location: 'Bengaluru, India' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ title: 'Software Sales Representative', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Product Management - AI Payments', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Software Developer - .NET Core', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Software Engineer', location: 'Bologna or Remote, Bologna or Remote, hybrid' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Backend Engineer', location: 'US, Remote, Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Fullstack Engineer', location: 'Buenos Aires, Buenos Aires, Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Cloud Security Engineer', location: 'Miami, Miami, Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Software Engineer', location: 'Estonia, Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Agent Maestro', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Open Application', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Gainsight Engineer', company: 'Commvault', location: 'Bangalore, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Service Now - Developer', company: 'dunnhumby', location: 'Gurgaon' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'SOC Engineer II (Mexico)', company: 'dyopath', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'DevOps Engineer - Open Application', company: 'Truelogic', location: 'LatAm, Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'RCM Quality Assurance Specialist', company: 'Amperos', location: 'India (Remote)' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Junior Quantitative Trader', company: 'dvtrading', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'PMO – Value, AI and Measurement', company: 'Wundermanthompson', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Service Desk Engineer, Technology', company: 'Acme', location: 'India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'IT Infrastructure & Information Security Officer', company: 'Acme', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Founding Design Engineer', company: 'cardboard', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Software Developer (Always Recruiting)', company: 'Dev Talent Network', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: '3D Modeling & Python Specialist - Freelance AI Trainer Project', company: 'Invisible Agency', location: 'World Wide - Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'AI Trainers Network - Tamil', company: 'RWS', location: 'India, Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'AI Training - Rideshare Users - Sacramento', company: 'Prolific Academic Ltd', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Channel Solutions Engineer', company: 'netcraft', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'GTM Systems Engineer', company: 'fleetio', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Revenue Operations Engineer', company: 'Acme', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Engineer, Professional Services', company: 'Parallel Wireless', location: 'Bangalore' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Product Support Escalation Engineer', company: 'syndigo', location: 'Bengaluru, Karnataka, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Fortinet Network Security Engineer - North Central region', company: 'GuidePoint', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Operations Engineer', company: 'Human Archive', location: 'Gurgaon, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Linux Administrator/Engineer', company: 'Futureworks', location: 'Hyderabad, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Actuarial Data Scientist', company: 'Acme', location: 'India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Infrastructure Support Engineer (Cloud & Systems)', company: 'eqvilent', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'AI Applied Engineer', company: 'Harness', location: 'U.S. (Remote)' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'DevSecOps Engineer', company: 'eudia', location: 'Washington, DC, Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Duty Engineer @ Ibis Mumbai BKC', company: 'AccorHotel', location: 'Mumbai, MH, in' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Software Engineer - Level II', company: 'Arch', location: 'Quezon City, NCR, ph' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Kajabi Website Development & Automation Virtual Assistant', company: '20four7VA', location: 'Worldwide, Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Backend Software Engineer', company: 'Inallmedia', location: 'Costa Rica, Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'eAxle EMC & HV safety engineer', company: 'BoschGroup', location: 'Bengaluru, Karnataka, in' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'ELV Design Engineer', company: 'Johnson Controls', location: 'Gurgaon-Haryana-India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'GPU Logic Design Engineer', company: 'Intel', location: 'India, Bangalore' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Software Design Engineer - LabVIEW', company: 'Applied', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Software Engineer - LabVIEW', company: 'Applied', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Trade Desk Support Engineer (Night Shift)', company: 'dvtrading', location: 'India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Security Operations Analyst', company: 'Version 1', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'SOC Analyst', company: 'Version 1', location: 'India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Platform Deployment Engineer (Europe)', company: 'Neural Concept', location: '' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Motion Graphic & Gen AI Artist', company: 'JoVE', location: 'India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Full-Stack Marketer', company: 'Nexla', location: 'India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Backend Software Engineer (US Shift)', company: 'SaaS', location: 'India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'AI Venture Builder / Founder in Residence (m/f/d)', company: 'GoStudent', location: 'Global' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Entrepreneur in Residence', company: 'Acme', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Bridge Design Engineer', company: 'ASSYSTEM', location: 'India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Controls Design Engineer', company: 'Wabtec', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'CFD Engineer', company: 'Applus IDIADA', location: 'Pune, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Share Point/ O365 Developer - Pune', company: 'capco', location: 'Pune, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'AI Video Creator & Editor', company: 'creativefabrica', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'YouTube Producer & Editor: Generative AI', company: 'creativefabrica', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Engineer- Civils (Rail)', company: 'AECOM', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'PLC Automation Engineer-ECF2', company: 'BoschGroup', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Service Master Data Analyst - (FTC 12 Months)', company: 'Smiths Group', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Engineer - Product Definition', company: 'Wabtec', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Salesforce Developer', company: 'GeneDx', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'AI Tutor, Medicine - Toxicology', company: 'xAI', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Applied AI Co-Founder / CMO (100 % remote)', company: 'EWOR GmbH', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Agentic AI Co-Founder / CPTO (100 % remote)', company: 'EWOR GmbH', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Cybersecurity Co-Founder / CFO (100 % remote)', company: 'EWOR GmbH', location: 'Remote' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Music Programmer', company: 'Soho House & Co.', location: 'Mumbai, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Client Assurance Analyst (Security Questionnaires)', company: 'AlphaSense', location: 'Bengaluru, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Engineer,NOC', company: 'Consilio', location: 'Bangalore, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Senior Associate - Credit Analytics - CRE', company: 'OakNorth', location: 'Gurugram, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'AVP - Credit Analytics', company: 'OakNorth', location: 'Gurugram, India' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Associate Sr. SDET', company: 'Netspend', location: 'India (Noida)' }).allowed, false);
  assert.equal(evaluateCandidateJobFit({ title: 'Associate Software Engineer', company: 'TechCorp', location: 'Bengaluru, India' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ title: 'Data Engineer - Bridges Analytics', company: 'Acme', location: 'Bengaluru, India' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ title: 'Junior Quant Researcher - ML Alpha Research', company: 'Squarepoint Capital', location: 'Bangalore, India' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ title: 'C++ Software Engineer', company: 'IMC', location: 'Mumbai, India' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ title: 'Quantitative Researcher', company: 'WorldQuant', location: 'Mumbai' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ title: 'Founding Software Engineer', company: 'Startup', location: 'Remote' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ title: 'Cloud Infrastructure Engineer', company: 'Startup', location: 'Bengaluru, India' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ title: 'Software Engineer', location: 'Remote' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ title: 'AI Engineer', location: 'Worldwide, Remote' }).allowed, true);
});

test('GEN-431: scrubNonTechJobs purges non-tech queued rows from SQLite database', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gen431-db-'));
  const testDbPath = path.join(tmpDir, 'queue.sqlite');

  try {
    const db = new DatabaseSync(testDbPath);
    db.exec(`
      CREATE TABLE applications (
        candidate_id TEXT NOT NULL,
        id TEXT NOT NULL PRIMARY KEY,
        canonical_key TEXT,
        normalized_url TEXT NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        owner TEXT,
        expires INTEGER
      );
    `);

    const appNonTech = { id: 'app-1', title: 'HR Operations Lead', company: 'CorpA' };
    const appTech = { id: 'app-2', title: 'Fullstack Engineer', company: 'CorpB' };
    const appSales = { id: 'app-3', title: 'Senior Sales Representative', company: 'CorpC' };

    const insert = db.prepare('INSERT INTO applications VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run('cand', 'app-1', null, 'http://example.com/1', 'queued', JSON.stringify(appNonTech), null, null);
    insert.run('cand', 'app-2', null, 'http://example.com/2', 'queued', JSON.stringify(appTech), null, null);
    insert.run('cand', 'app-3', null, 'http://example.com/3', 'paused_for_review', JSON.stringify(appSales), null, null);
    db.close();

    const { scrubbedApplications } = scrubNonTechJobs(testDbPath);
    assert.equal(scrubbedApplications, 2, 'Should have scrubbed exactly 2 non-tech applications');

    const verifyDb = new DatabaseSync(testDbPath);
    const rows = verifyDb.prepare('SELECT id, status, payload FROM applications').all() as Array<any>;
    verifyDb.close();

    const statusMap = new Map(rows.map(r => [r.id, r.status]));
    assert.equal(statusMap.get('app-1'), 'skipped', 'HR Lead must be set to skipped');
    assert.equal(statusMap.get('app-2'), 'queued', 'Fullstack Engineer must remain queued');
    assert.equal(statusMap.get('app-3'), 'skipped', 'Sales Rep must be set to skipped');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HiringCafe hit converter uses real hit.id IDs and never constructs fake-hash Workable/Teamtailor URLs', async () => {
  const { hiringCafeHitToAtsUrl, canonicalAtsDedupKey } = await import('../../scripts/harvest-best-jobs.js');
  assert.equal(
    hiringCafeHitToAtsUrl({
      source: 'grnhse',
      board_token: '6sense',
      requisition_id: 'a66e1wjt458jsn4q',
      id: 'grnhse___6sense___8258411',
      apply_url: '/applyclick/0/a66e1wjt458jsn4q',
    }),
    'https://boards.greenhouse.io/6sense/jobs/8258411'
  );
  assert.equal(
    hiringCafeHitToAtsUrl({
      source: 'ashby',
      board_token: 'pramaana-labs',
      requisition_id: 'kgcvztvmubsgddxe',
      id: 'ashby___pramaana-labs___6b6893c8-3d96-401f-a90f-e30261bec259',
    }),
    'https://jobs.ashbyhq.com/pramaana-labs/6b6893c8-3d96-401f-a90f-e30261bec259/application'
  );
  assert.equal(
    hiringCafeHitToAtsUrl({
      source: 'teamtailor',
      board_token: 'chalhoubgroup',
      requisition_id: 'y33h81abbskenioh',
      id: 'teamtailor___careers.chalhoubgroup.com___8621347',
    }),
    'https://chalhoubgroup.teamtailor.com/jobs/8621347'
  );
  assert.equal(
    hiringCafeHitToAtsUrl({
      source: 'workable',
      board_token: 'fortanix',
      requisition_id: '6uqhwm9eyi2558js',
      id: 'workable___fortanix___389a1a41-9932-483f-ba3c-0df629a69311',
    }),
    ''
  );
  assert.equal(
    canonicalAtsDedupKey('https://job-boards.greenhouse.io/saigroup/jobs/5460894008?gh_jid=5460894008'),
    canonicalAtsDedupKey('https://boards.greenhouse.io/saigroup/jobs/5460894008')
  );
});

test('Wikipedia occupation leaks & German/EU geo locks rejected cleanly', async () => {
  const { evaluateCandidateJobFit } = await import('./fit-rules.mjs');
  const blocked = [
    { company: 'Zeely Inc.', title: 'System Administrator (IT & Security Operations)', location: 'Remote' },
    { company: 'Kalshi', title: 'GTM - AI', location: 'Remote' },
    { company: 'National Technologies', title: 'Field Engineering Supervisor', location: 'Remote' },
    { company: 'Sicame Group', title: 'Associate Engineer - R&D', location: 'Chennai, Tamil Nadu, India' },
    { company: 'Powerprozesse', title: 'Fullstack-Developer (100% Remote) – Deutsch fließend', location: 'Homeoffice, Bukarest, Rumänien, Remote' },
    { company: 'StudioX', title: 'Gameplay Programmer', location: 'Bengaluru, India' },
    { company: 'Network Connex', title: 'Field Engineer II', location: 'Remote' },
    { company: 'Hudson Manpower', title: 'Transmission Line Design Engineer', location: 'Bengaluru, India' },
  ];
  for (const job of blocked) {
    assert.equal(evaluateCandidateJobFit(job).allowed, false, `Expected rejected: ${job.title}`);
  }
  assert.equal(evaluateCandidateJobFit({ company: 'CLO Virtual Fashion', title: 'Back-end Developer', location: 'Bengaluru' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ company: 'NielsenIQ', title: 'Data Scientist', location: 'Vadodara, GJ, in' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ company: 'Wabtec', title: 'Software Engineer', location: 'Mysore, KA, in' }).allowed, true);
  assert.equal(evaluateCandidateJobFit({ company: 'Acme', title: 'Software Engineer', location: 'Indianapolis, IN' }).allowed, false);
});

test('P2 discovery helpers: HiringCafe worldwide remote, Workable URL support, and 3-digit Getro collectionIds', async () => {
  const { formatHiringCafeLocation } = await import('../../scripts/harvest-best-jobs.js');
  const { extractGetroCollectionId } = await import('../../scripts/harvest-vc-portfolios.js');
  const { isSupportedDirectAtsJobUrl } = await import('./preflight.js');
  const { evaluateCandidateJobFit } = await import('./fit-rules.mjs');

  const wwLoc = formatHiringCafeLocation({ formatted_workplace_location: 'Remote', is_workplace_worldwide_ok: true });
  assert.equal(wwLoc, 'Remote; Global Remote');
  const wwFit = evaluateCandidateJobFit({ company: 'Acme AI', title: 'Software Engineer', location: wwLoc });
  assert.equal(wwFit.allowed, true);
  assert.equal(wwFit.isIndia, false);

  const plainRemote = formatHiringCafeLocation({ formatted_workplace_location: 'Remote', is_workplace_worldwide_ok: false });
  assert.equal(plainRemote, 'Remote');
  const plainFit = evaluateCandidateJobFit({ company: 'Acme AI', title: 'Software Engineer', location: plainRemote });
  assert.ok(wwFit.priorityBonus > plainFit.priorityBonus, 'Global Remote must outrank plain Remote');

  const usLoc = formatHiringCafeLocation({ formatted_workplace_location: 'San Francisco, CA', is_workplace_worldwide_ok: true });
  assert.equal(usLoc, 'San Francisco, CA');
  assert.equal(evaluateCandidateJobFit({ company: 'Acme AI', title: 'Software Engineer', location: usLoc }).allowed, false);

  assert.equal(isSupportedDirectAtsJobUrl('https://apply.workable.com/rokt/j/AB12CD34/apply'), true);
  assert.equal(extractGetroCollectionId('{"networkId":246,"loaded":true}'), '246');
  assert.equal(extractGetroCollectionId('https://cdn.getro.com/collections/858/logo.png'), '858');

  // Deep audit fit leaks + Cyrillic guard
  for (const leak of [
    { company: 'RosaicLabs', title: 'CPU Design Verification Engineer - Full Time', location: 'Bengaluru' },
    { company: 'Acron Aviation', title: 'Engineering Tools & Licensing Administrator', location: 'Bengaluru' },
    { company: 'Hudson Manpower', title: 'Transmission Line Design Engineer | Mumbai', location: 'Mumbai' },
    { company: 'Network Connex', title: 'Field Engineer II', location: 'Bengaluru' },
    { company: 'OneBullEx', title: 'Part-Time Traders – OneInvest Strategy Platform', location: 'Worldwide' },
    { company: 'Weekday AI', title: 'Weapons Systems Operator', location: 'India, Remote' },
    { company: 'Envalior', title: 'Shift Engineer', location: 'Pune, India' },
    { company: 'Envalior', title: 'Quality Assurance Officer', location: 'Gujarat, India' },
    { company: 'Envalior', title: 'Solution Engineer - Quality, Laboratory & OT Systems', location: 'Pune, India' },
    { company: 'Eram Talent', title: 'Project Engineer (EPC)', location: 'Delhi, India' },
    { company: 'mark43', title: 'Software Support Analyst I', location: 'Remote' },
    { company: 'LinuxBean Solution Pvt Ltd', title: 'CMS- Wordpress Developer', location: 'India' },
    { company: 'PHONEPE LIMITED', title: 'Software Engineer, Backend (5-7 years)', location: 'Bengaluru' },
    { company: 'Olsson', title: 'Fire Protection Engineer - Data Centers', location: 'Bengaluru' },
    { company: 'Olsson', title: 'Power Systems Engineer - PSCAD - Data Centers', location: 'Bengaluru' },
    { company: 'Fluidstack', title: 'Cx, QA, & Field, Controls Superintendent', location: 'Remote' },
    { company: 'Pavago', title: 'AI Developer', location: 'South Africa, South Africa, Remote' },
    { company: 'Pavago', title: 'DevOps Engineer', location: 'Honduras, Honduras, Remote' },
    { company: 'Mindera', title: 'Mobile Developer (Android)', location: 'Morocco, Morocco, Remote' },
    { company: 'Mindera', title: 'Junior Shopify Engineer ( 1 - 4 Years )', location: 'Bengaluru, Karnataka, India' },
    { company: 'Mindera', title: 'Microsoft Viva Amplify & Communication Engineer', location: 'Bengaluru, Karnataka, India' },
    { company: 'Infotel Uk', title: 'Adabas DBA', location: 'Bengaluru, Karnataka, India' },
    { company: 'Moxie Labs', title: 'Test - sgupta Software eng', location: 'Bengaluru, Karnataka, India' },
    { company: 'Acme', title: 'Software Engineer', location: 'Salem, Oregon, United States, Remote' },
    { company: 'Acme', title: 'Software Engineer', location: 'Winston-Salem, North Carolina, United States, Remote' },
    { company: 'Acme UA', title: 'Інженер програмного забезпечення', location: 'Remote' },
  ]) {
    assert.equal(evaluateCandidateJobFit(leak).allowed, false, `Expected reject for ${leak.title}`);
  }

  // Outreach consumer-webmail & poison-prefix guards
  const { isSafeOutreachEmailSyntax } = await import('../../scripts/sync-applied-to-outreach.js');
  assert.equal(isSafeOutreachEmailSyntax('talent@msn.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('news@truveta.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('exemptions@ownwell.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('myturn@newsweek.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('life@newsweek.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('personalfinance@newsweek.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('biopharmabd@genedx.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('international@genedx.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('info@vailexa.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('osa-3p@amazon.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('marketplace@gohighlevel.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('getintouch@trackmind.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('inquiries@uvation.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('mail@buspatrol.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('globaltraining@sophos.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('careers@supabase.com'), true);
});
