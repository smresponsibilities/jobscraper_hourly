import * as fs from 'node:fs';
import * as path from 'node:path';

export interface PortalCredentials {
  email: string;
  password: string;
  sourceKeyEmail: string;
  sourceKeyPassword: string;
}

export function loadDotEnvIntoProcess(rootDir = process.cwd()): Record<string, string> {
  const candidates = [
    path.join(rootDir, '.env'),
    path.join(rootDir, '.env.local'),
    path.join(rootDir, 'state', 'autoapply', 'portal-review', '.env'),
  ];
  const parsed: Record<string, string> = {};
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      parsed[key] = val;
      if (!process.env[key]) process.env[key] = val;
    }
  }
  return parsed;
}

export function resolveEnvPortalCredentials(fallbackProfileEmail?: string): PortalCredentials | null {
  loadDotEnvIntoProcess();
  const env = process.env;

  // Priority order for Email keys in .env
  const emailPriority = [
    'AUTOAPPLY_EMAIL',
    'WORKDAY_EMAIL',
    'PORTAL_EMAIL',
    'CANDIDATE_EMAIL',
    'APPLICANT_EMAIL',
    'JOB_EMAIL',
    'USER_EMAIL',
    'EMAIL',
    'ALERT_EMAIL_TO',
    'SMTP_USER',
  ];

  // Priority order for Password keys in .env (excluding API keys / SMTP app tokens unless explicitly named password)
  const passwordPriority = [
    'AUTOAPPLY_PASSWORD',
    'WORKDAY_PASSWORD',
    'PORTAL_PASSWORD',
    'CANDIDATE_PASSWORD',
    'APPLICANT_PASSWORD',
    'JOB_PASSWORD',
    'USER_PASSWORD',
    'PASSWORD',
    'PASS',
    'PWD',
  ];

  let email = '';
  let sourceKeyEmail = '';
  for (const k of emailPriority) {
    if (env[k] && env[k]!.includes('@')) {
      email = env[k]!.trim();
      sourceKeyEmail = k;
      break;
    }
  }

  // Fallback scan: any env key containing EMAIL with an '@' value
  if (!email) {
    for (const [k, v] of Object.entries(env)) {
      if (/email/i.test(k) && v && v.includes('@') && !/from|resend|sendgrid/i.test(k)) {
        email = v.trim();
        sourceKeyEmail = k;
        break;
      }
    }
  }

  if (!email && fallbackProfileEmail) {
    email = fallbackProfileEmail.trim();
    sourceKeyEmail = 'candidate.json';
  }

  let password = '';
  let sourceKeyPassword = '';
  for (const k of passwordPriority) {
    if (env[k] && env[k]!.trim().length >= 6) {
      password = env[k]!;
      sourceKeyPassword = k;
      break;
    }
  }

  // Fallback scan: any env key containing PASS or PWD (excluding SMTP_PASS if another exists)
  if (!password) {
    for (const [k, v] of Object.entries(env)) {
      if (/(?:password|passwd|pwd)/i.test(k) && !/smtp|db_|redis|postgres/i.test(k) && v && v.trim().length >= 6) {
        password = v;
        sourceKeyPassword = k;
        break;
      }
    }
  }

  if (!email || !password) return null;
  return { email, password, sourceKeyEmail, sourceKeyPassword };
}

export const WORKDAY_COMPLEXITY_FALLBACK_PASSWORD = 'Wk9#mP4$vL7@nQ2!';

/** Workday passwords require >=12 chars, upper, lower, number, special char, without candidate names. */
export function ensureWorkdayCompliantPassword(rawPassword: string, candidateNames: string[] = ['shivam', 'mahajan']): string {
  const trimmed = String(rawPassword || '').trim();
  if (!trimmed) return WORKDAY_COMPLEXITY_FALLBACK_PASSWORD;
  let pw = trimmed;
  for (const name of candidateNames) {
    const clean = name.trim();
    if (clean.length >= 3) {
      pw = pw.replace(new RegExp(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '');
    }
  }
  if (!pw) return WORKDAY_COMPLEXITY_FALLBACK_PASSWORD;
  if (!/[A-Z]/.test(pw)) pw += 'A';
  if (!/[a-z]/.test(pw)) pw += 'a';
  if (!/[0-9]/.test(pw)) pw += '1';
  if (!/[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(pw)) pw += '!';
  const padPool = WORKDAY_COMPLEXITY_FALLBACK_PASSWORD;
  let idx = 0;
  while (pw.length < 12) {
    const ch = padPool[idx++ % padPool.length]!;
    if (ch !== pw.at(-1)) pw += ch;
  }
  return pw;
}
