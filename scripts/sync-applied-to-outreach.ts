import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  pickRoleTailoredProjectsSummary,
  canSendOutreachToTarget,
  loadOutreachLedger,
} from '../src/outreach/outreach-ledger.js';

export const POISON_EMAIL_PREFIXES = new Set([
  'security',
  'privacy',
  'legal',
  'abuse',
  'dmca',
  'compliance',
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'postmaster',
  'hostmaster',
  'webmaster',
  'billing',
  'sales',
  'support',
  'help',
  'press',
  'media',
  'mediainquiries',
  'media-inquiries',
  'pr',
  'investor',
  'ir',
  'unsubscribe',
  'bounce',
  'news',
  'newsroom',
  'newsletter',
  'alerts',
  'notifications',
  'editorial',
  'pressroom',
  'feedback',
  'exemptions',
  'expert',
  'premium',
  'investors',
  'cybersecurity',
  'licensing',
  'opeds',
  'myturn',
  'life',
  'personalfinance',
  'biopharmabd',
  'international',
  'info',
  'contact',
  'general',
  'hello',
  'office',
  'admin',
  'marketing',
  'pressreleases',
  'subscriptions',
  'advertising',
  'sponsorships',
  'editorialboard',
  'corrections',
  'letters',
  'reprints',
  'syndication',
  'inquiries',
  'getintouch',
  'marketplace',
  'osa-3p',
  'partners',
  'partnerships',
  'vendor',
  'vendors',
  'procurement',
  'accounts',
  'finance',
  'customerservice',
  'customercare',
  'concierge',
  'reception',
  'frontdesk',
  'mail',
  'training',
  'globaltraining',
  'education',
  'academy',
  'events',
  'webinars',
  'webinar',
  'community',
  'forum',
  'blog',
  'shop',
  'store',
  'orders',
  'returns',
  'shipping',
]);

export function isSafeOutreachEmailSyntax(email: string): boolean {
  const cleaned = String(email || '').trim().toLowerCase();
  const match = cleaned.match(/^([a-z0-9._%+-]+)@([a-z0-9.-]+\.[a-z]{2,})$/);
  if (!match || !match[1] || !match[2]) return false;
  const localPart = match[1];
  const domain = match[2];
  if (/^u00[0-9a-f]{2}/i.test(localPart)) return false;
  const normalizedPrefix = localPart.split('+')[0] || '';
  if (POISON_EMAIL_PREFIXES.has(normalizedPrefix)) return false;
  if (/^(?:security|privacy|legal|abuse|noreply|no-reply|donotreply|(?:media|press|rankings)[._-]?inquiries)/i.test(localPart)) return false;
  if (/(?:example\.com|test\.com|localhost|sentry\.io|greenhouse\.io|ashbyhq\.com|lever\.co|breezy\.hr|smartrecruiters\.com|recruitee\.com|teamtailor\.com|workable\.com|myworkdayjobs\.com|news\.ycombinator\.com|ycombinator\.com|github\.com|linkedin\.com|msn\.com|outlook\.com|hotmail\.com|live\.com|gmail\.com|googlemail\.com|yahoo\.com|icloud\.com|me\.com|aol\.com|proton\.me|protonmail\.com)$/i.test(domain)) {
    return false;
  }
  return true;
}

export async function verifyDomainHasMx(domain: string): Promise<boolean> {
  try {
    const records = await dns.promises.resolveMx(domain);
    return Array.isArray(records) && records.length > 0;
  } catch {
    return false;
  }
}

export function composeAppliedFollowUpPitch(company: string, roleTitle: string): {
  subject: string;
  body: string;
} {
  const cleanCompany = company.trim() || 'your engineering team';
  const cleanRole = roleTitle.trim() || 'Software Engineer';
  const tailoredProjects = pickRoleTailoredProjectsSummary(cleanRole);
  return {
    subject: `${cleanRole} at ${cleanCompany} — Shivam Mahajan`.slice(0, 62),
    body: [
      `Hi ${cleanCompany} Engineering & Recruiting Team,`,
      ``,
      `I applied for the ${cleanRole} role at ${cleanCompany} and wanted to share a quick snapshot:`,
      ``,
      `• Morgan Stanley (Technology Apprentice, Aug 2025 – Aug 2026, Bengaluru): Built CIAM data warehouse pipelines with Apache Kafka, PySpark, Apache Spark, Hive, and Azure Snowflake (5M+ events reconciled with zero row loss, mTLS/OAuth 2.0/RBAC) and Java Spring Boot REST APIs.`,
      `• Projects (https://shivammahajan.com/projects/): ${tailoredProjects}.`,
      `• Education: B.E. CSE, Chitkara University (9.35 / 10.0 CGPA), 2,700+ algorithmic problems solved.`,
      ``,
      `Based in Bengaluru with immediate availability — open to a quick look at my resume?`,
      ``,
      `Best regards,`,
      `Shivam Mahajan`,
      `Portfolio: https://shivammahajan.com`,
      `LinkedIn: https://www.linkedin.com/in/mahajanshivam`,
      `GitHub: https://github.com/smresponsibilities`,
    ].join('\n'),
  };
}

export function syncAppliedJobsToOutreachTargets(dbPath?: string): number {
  const dbPaths = dbPath
    ? [dbPath]
    : [
        'state/autoapply/portal-review/queue.sqlite',
        'data/queue.sqlite',
      ].filter((p) => fs.existsSync(p));

  if (dbPaths.length === 0) return 0;

  const ledger = loadOutreachLedger();
  const targets: any[] = [];
  const seenUrls = new Set<string>();

  for (const resolvedDbPath of dbPaths) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(resolvedDbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 5000;');

      const hasAppsTable = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='applications'").all() as any[]).length > 0;
      const hasJobsTable = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'").all() as any[]).length > 0;

      if (hasAppsTable) {
        const rows = db.prepare("SELECT id, normalized_url, payload FROM applications WHERE status = 'applied' ORDER BY rowid DESC").all() as any[];
        for (const r of rows) {
          try {
            const p = JSON.parse(r.payload);
            const comp = p.company || 'Company';
            const title = p.title || 'Software Engineer';
            const jobUrl = String(p.jobUrl || p.url || r.normalized_url || '').trim();
            const normKey = jobUrl.toLowerCase().replace(/\/$/, '');
            if (normKey && seenUrls.has(normKey)) continue;
            if (normKey) seenUrls.add(normKey);

            const pitch = composeAppliedFollowUpPitch(comp, title);
            const eligibility = canSendOutreachToTarget('', comp, ledger);
            targets.push({
              id: r.id,
              company: comp,
              title,
              jobUrl: jobUrl || r.normalized_url,
              appliedAt: p.appliedAt || new Date().toISOString(),
              subject: pitch.subject,
              body: pitch.body,
              canSend: eligibility.allowed,
              cooldownReason: eligibility.reason,
            });
          } catch {}
        }
      }
      if (hasJobsTable) {
        const rows = db.prepare("SELECT company, title, url FROM jobs WHERE status = 'applied'").all() as any[];
        for (const r of rows) {
          const comp = r.company || 'Company';
          const title = r.title || 'Software Engineer';
          const jobUrl = String(r.url || '').trim();
          const normKey = jobUrl.toLowerCase().replace(/\/$/, '');
          if (normKey && seenUrls.has(normKey)) continue;
          if (normKey) seenUrls.add(normKey);

          const pitch = composeAppliedFollowUpPitch(comp, title);
          const eligibility = canSendOutreachToTarget('', comp, ledger);
          targets.push({
            company: comp,
            title,
            jobUrl,
            appliedAt: new Date().toISOString(),
            subject: pitch.subject,
            body: pitch.body,
            canSend: eligibility.allowed,
            cooldownReason: eligibility.reason,
          });
        }
      }
    } catch (err: any) {
      if (!/database is locked/i.test(err?.message || '')) {
        console.warn('[OUTREACH SYNC NOTICE]', err?.message || err);
      }
    } finally {
      try { db?.close(); } catch {}
    }
  }

  const outPath = path.resolve('state/autoapply/applied-outreach-targets.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ updatedAt: new Date().toISOString(), count: targets.length, targets }, null, 2), 'utf8');
  return targets.length;
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()) {
  const count = syncAppliedJobsToOutreachTargets();
  console.log(`Synced ${count} verified applied jobs to state/autoapply/applied-outreach-targets.json`);
}
