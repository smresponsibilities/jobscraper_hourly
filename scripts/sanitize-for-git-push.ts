import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

function loadDotEnv() {
  const envPath = path.resolve('.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
  }
}

loadDotEnv();

const FORBIDDEN_STRINGS = new Set<string>();
const addSecret = (val: unknown, minLen = 6) => {
  if (typeof val !== 'string') return;
  const s = val.trim();
  if (s.length < minLen) return;
  if (/^(true|false|undefined|null|password|secret|example|test@example\.com|changeme)$/i.test(s)) return;
  FORBIDDEN_STRINGS.add(s);
};

// 1. Dynamically load personal PII & credentials from .env (zero hardcoded personal data in git)
const SENSITIVE_ENV_KEYS = [
  'AUTOAPPLY_PASSWORD', 'IMAP_PASSWORD', 'IMAP_PASS', 'GMAIL_APP_PASSWORD', 'SMTP_PASS', 'WORKDAY_PASSWORD',
  'CANDIDATE_PHONE', 'CANDIDATE_EMAIL', 'CANDIDATE_PAN_NUMBER', 'CANDIDATE_AADHAAR_NUMBER',
  'CANDIDATE_FATHER_NAME', 'CANDIDATE_DOB',
];
for (const key of SENSITIVE_ENV_KEYS) addSecret(process.env[key], 6);
for (const [key, val] of Object.entries(process.env)) {
  if (/(?:PASSWORD|PASS|SECRET|TOKEN|API_KEY|PRIVATE_KEY)$/i.test(key)) addSecret(val, 8);
}

// 2. Dynamically load personal PII from local gitignored candidate.json (never hardcoded here)
const candidatePaths = [
  path.resolve('state/autoapply/portal-review/candidate.json'),
  path.resolve('candidate.json'),
];
for (const cpPath of candidatePaths) {
  if (!fs.existsSync(cpPath)) continue;
  try {
    const prof = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
    const p = prof?.personal || {};
    const cf = prof?.confirmedFacts || {};
    for (const v of [
      p.email, p.phone, p.panNumber, p.aadhaarNumber, p.fatherName, p.dateOfBirth, p.dob,
      cf.panNumber, cf.aadhaarNumber, cf.fatherName, cf.dateOfBirth, cf.dob,
    ]) {
      addSecret(v, 6);
    }
    if (typeof p.phone === 'string') {
      const digits = p.phone.replace(/\D/g, '');
      if (digits.length >= 10) addSecret(digits.slice(-10), 10);
    }
  } catch {}
}

console.log(`[PII SANITIZER] Scanning git-tracked files against ${FORBIDDEN_STRINGS.size} dynamic secret/PII string(s) + regex guards...`);

const trackedFilesOutput = execSync('git ls-files', { encoding: 'utf8' });
const files = trackedFilesOutput.split(/\r?\n/).map(f => f.trim()).filter(Boolean);

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.pdf', '.docx', '.zip', '.sqlite', '.db', '.woff', '.woff2', '.ttf', '.eot',
]);

interface Violation { file: string; line: number; kind: string; snippet: string; }
const violations: Violation[] = [];

// 3. Fail-closed if any sensitive local state or .env file is tracked in git
for (const relPath of files) {
  const norm = relPath.replace(/\\/g, '/');
  if (/(^|\/)\.env(\.|$)/i.test(norm) && !/\.env\.example$/i.test(norm)) {
    violations.push({ file: relPath, line: 0, kind: 'tracked_env_file', snippet: 'Sensitive .env file is git-tracked' });
  }
  if (/(^|\/)candidate\.json$/i.test(norm)) {
    violations.push({ file: relPath, line: 0, kind: 'tracked_candidate_profile', snippet: 'Personal candidate.json is git-tracked' });
  }
}

const PAN_LITERAL_RE = /['"][A-Z]{5}\d{4}[A-Z]['"]/
const AADHAAR_LITERAL_RE = /['"]\d{4}[\s-]?\d{4}[\s-]?\d{4}['"]/

for (const relPath of files) {
  const norm = relPath.replace(/\\/g, '/');
  const ext = path.extname(relPath).toLowerCase();
  if (BINARY_EXTS.has(ext)) continue;
  const fullPath = path.resolve(relPath);
  if (!fs.existsSync(fullPath)) continue;
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size > 5_000_000) continue;
    const content = fs.readFileSync(fullPath, 'utf8');
    if (content.slice(0, 1024).includes('\0')) continue;
    const lines = content.split(/\r?\n/);
    const isCodeFile = /^(src|scripts)\//.test(norm) && /\.(ts|js|cjs|mjs|py)$/i.test(norm) && !/\.test\.[tj]s$/i.test(norm);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      for (const secret of FORBIDDEN_STRINGS) {
        if (lineText.includes(secret)) {
          violations.push({ file: relPath, line: i + 1, kind: 'secret_match', snippet: '[REDACTED MATCH]' });
          break;
        }
      }
      if (isCodeFile && norm !== 'scripts/sanitize-for-git-push.ts') {
        if (PAN_LITERAL_RE.test(lineText) && !/example|dummy|placeholder|ABCDE1234F/i.test(lineText)) {
          violations.push({ file: relPath, line: i + 1, kind: 'pan_literal', snippet: '[REDACTED PAN LITERAL]' });
        }
        if (/aadhaar|aadhar|uidai/i.test(lineText) && AADHAAR_LITERAL_RE.test(lineText)) {
          violations.push({ file: relPath, line: i + 1, kind: 'aadhaar_literal', snippet: '[REDACTED AADHAAR LITERAL]' });
        }
      }
    }
  } catch {}
}

if (violations.length > 0) {
  console.error(`[PII SANITIZER] FAIL: Found ${violations.length} PII/password leak(s) in git-tracked files:`);
  for (const v of violations) {
    console.error(`  - ${v.file}:${v.line} [${v.kind}] -> ${v.snippet}`);
  }
  process.exit(1);
}

console.log(`[PII SANITIZER] PASS: 0 PII / phone / password / PAN / Aadhaar leaks across all ${files.length} git-tracked files! Safe for git push.`);
process.exit(0);
