import fs from 'node:fs';
import path from 'node:path';

export interface OutreachSentRecord {
  email: string;
  company: string;
  roleTitle: string;
  sentAt: string;
  messageId?: string;
}

export interface OutreachLedgerState {
  records: OutreachSentRecord[];
}

const DEFAULT_LEDGER_PATH = path.resolve('state/outreach/sent-ledger.json');
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export function loadOutreachLedger(ledgerPath = DEFAULT_LEDGER_PATH): OutreachLedgerState {
  if (!fs.existsSync(ledgerPath)) {
    return { records: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    return { records: Array.isArray(parsed?.records) ? parsed.records : [] };
  } catch {
    return { records: [] };
  }
}

export function canSendOutreachToTarget(
  email: string,
  company: string,
  ledger: OutreachLedgerState,
  maxDailySends = 40
): { allowed: boolean; reason?: string } {
  const crossCheck = isTargetOrDomainContactedAcrossAllLedgers(email, company);
  if (crossCheck.blocked) {
    return { allowed: false, reason: crossCheck.reason };
  }
  const now = Date.now();
  const cleanEmail = email.trim().toLowerCase();
  const cleanCompany = company.trim().toLowerCase();
  const domain = cleanEmail.includes('@') ? cleanEmail.split('@')[1]!.trim().toLowerCase() : '';

  let sendsLast24h = 0;
  for (const r of ledger.records) {
    const ts = Date.parse(r.sentAt) || 0;
    if (now - ts <= ONE_DAY_MS) {
      sendsLast24h++;
    }
    if (now - ts <= THIRTY_DAYS_MS) {
      if (r.email.trim().toLowerCase() === cleanEmail) {
        return { allowed: false, reason: 'recipient_contacted_within_30d' };
      }
      if (domain && r.email.trim().toLowerCase().endsWith(`@${domain}`)) {
        return { allowed: false, reason: 'domain_contacted_within_30d' };
      }
      if (r.company.trim().toLowerCase() === cleanCompany) {
        return { allowed: false, reason: 'company_contacted_within_30d' };
      }
    }
  }

  if (sendsLast24h >= maxDailySends) {
    return { allowed: false, reason: `daily_cap_reached_${maxDailySends}` };
  }

  return { allowed: true };
}

export function canSendOutreachToDomain(
  domain: string,
  ledger: OutreachLedgerState
): { allowed: boolean; reason?: string } {
  const cleanDomain = domain.trim().toLowerCase().replace(/^@/, '');
  const now = Date.now();
  for (const r of ledger.records) {
    const ts = Date.parse(r.sentAt) || 0;
    if (now - ts <= THIRTY_DAYS_MS) {
      const recEmail = r.email.trim().toLowerCase();
      if (recEmail.endsWith(`@${cleanDomain}`)) {
        return { allowed: false, reason: 'domain_contacted_within_30d' };
      }
    }
  }
  return { allowed: true };
}

export function isDomainOnCooldown(domain: string, ledgerPath: string, cooldownDays = 30): boolean {
  if (!fs.existsSync(ledgerPath)) return false;
  try {
    const raw = fs.readFileSync(ledgerPath, 'utf-8');
    const entries = JSON.parse(raw);
    const cleanDomain = domain.trim().toLowerCase().replace(/^@/, '');
    const cutoff = Date.now() - (cooldownDays * 24 * 60 * 60 * 1000);

    const list = Array.isArray(entries)
      ? entries
      : Array.isArray((entries as any)?.records)
      ? (entries as any).records
      : [];

    return list.some((entry: any) => {
      const entryDomain = (entry.domain || (entry.email ? entry.email.split('@')[1] : '') || '').toLowerCase().trim();
      if (entryDomain === cleanDomain) {
        const sentTime = new Date(entry.sentAt).getTime();
        return sentTime > cutoff;
      }
      return false;
    });
  } catch {
    return false;
  }
}

export function recordOutreachSent(
  record: OutreachSentRecord,
  ledgerPath = DEFAULT_LEDGER_PATH
): void {
  const state = loadOutreachLedger(ledgerPath);
  state.records.push(record);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify(state, null, 2));
}

export function pickRoleTailoredProjectsSummary(roleTitle: string): string {
  const t = String(roleTitle || '').toLowerCase();
  if (/\b(?:ml|machine\s+learning|ai|data\s+scientist|nlp|llm|research|eval)\b/.test(t)) {
    return 'Chaincode (AI coding validation platform with 15+ REST APIs at 95%+ accuracy; placed 3rd out of 200+ engineering teams at HackIndia) and Fertilizer Recommendation ML Microservice (production Python/XGBoost/Scikit-Learn REST API)';
  }
  if (/\b(?:data\s+engineer|analytics|database|etl|warehouse|clickhouse|spark|kafka)\b/.test(t)) {
    return 'ClickHouse Data Ingestion Tool (bidirectional OLAP-to-CSV pipeline with real-time schema mapping and batch validation) and Shopify Insights (PostgreSQL analytics & cohort retention platform)';
  }
  if (/\b(?:mobile|android|kotlin)\b/.test(t)) {
    return 'Productivity Caller (native Kotlin & Jetpack Compose Android priority voice-call reminder app with an NLP task parser) and QuizDeck (500 concurrent players at 31ms latency)';
  }
  if (/\b(?:systems|infra|platform|devops|rust|wasm|c\+\+)\b/.test(t)) {
    return "SM'S DEX & Terminal Wordle Engine (2.4 KB native C99 WebAssembly polynomial-hash engine, Rust OS pointer utility, and automated GitHub Actions CI validator) and ClickHouse Data Ingestion Tool";
  }
  return 'QuizDeck (real-time WebSocket engine stress-tested for 500 concurrent users at 31ms average latency), ClickHouse Data Ingestion Tool, and Chaincode (placed 3rd out of 200+ teams at HackIndia)';
}

export function matchCandidateProjectToCompanyStack(stackOrDescription: string): {
  projectTitle: string;
  narrative: string;
} {
  const s = String(stackOrDescription || '').toLowerCase();
  if (/\b(?:clickhouse|kafka|distributed(?:\s+systems)?|spark|olap|etl)\b/i.test(s)) {
    return {
      projectTitle: 'ClickHouse Data Ingestion Pipeline (5M+ rows)',
      narrative: 'Engineered high-throughput OLAP data ingestion pipeline processing 5,000,000+ records with Kafka streaming and batch validation.',
    };
  }
  if (/\b(?:real-?time|websockets?|react|node(?:\.js)?)\b/i.test(s)) {
    return {
      projectTitle: 'QuizDeck Real-Time Learning Platform (500 players, 31ms)',
      narrative: 'Architected distributed WebSocket game engine supporting 500 concurrent players with 31ms average round-trip latency.',
    };
  }
  if (/\b(?:machine\s+learning|ml\b|python|xgboost|ai\b)\b/i.test(s)) {
    return {
      projectTitle: 'Fertilizer Recommendation Microservice (XGBoost)',
      narrative: 'Built predictive machine learning microservice utilizing XGBoost and FastAPI delivering real-time recommendation inference.',
    };
  }
  return {
    projectTitle: 'QuizDeck Real-Time Learning Platform (500 players, 31ms)',
    narrative: 'Fullstack distributed application with WebSocket synchronization and real-time state management.',
  };
}

export const DEFAULT_APPLIED_OUTREACH_TARGETS_PATH = path.resolve('state/autoapply/applied-outreach-targets.json');

export interface AppliedOutreachTarget {
  company: string;
  domain: string;
  targetRole?: string;
  contactEmail?: string;
  matchedProject: string;
  mxVerified: boolean;
  discoveredAt: string;
}

export function saveAppliedOutreachTarget(
  target: AppliedOutreachTarget,
  filePath = DEFAULT_APPLIED_OUTREACH_TARGETS_PATH
): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let existing: AppliedOutreachTarget[] = [];
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed)) existing = parsed;
      } catch {}
    }
    existing.push(target);
    fs.writeFileSync(filePath, JSON.stringify(existing, null, 2), 'utf8');
  } catch {}
}

const ALL_LEDGER_PATHS = [
  path.resolve('state/contacted.json'),
  path.resolve('state/outreach/outreach-ledger.json'),
  path.resolve('state/outreach/sent-ledger.json'),
];

export function isTargetOrDomainContactedAcrossAllLedgers(
  email: string,
  companyDomain: string,
  cooldownDays = 30,
  nowMs = Date.now()
): { blocked: boolean; reason?: string } {
  const normEmail = email.trim().toLowerCase();
  const normDomain = companyDomain.trim().toLowerCase().replace(/^www\./, '');
  const cutoffMs = nowMs - cooldownDays * 24 * 60 * 60 * 1000;

  for (const ledgerFile of ALL_LEDGER_PATHS) {
    if (!fs.existsSync(ledgerFile)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
      const entries: Array<Record<string, unknown>> = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.sent)
        ? raw.sent
        : Array.isArray(raw?.entries)
        ? raw.entries
        : Object.values(raw || {});

      for (const item of entries) {
        if (!item || typeof item !== 'object') continue;
        const sentEmail = String(item.email || item.to || item.recipient || '').trim().toLowerCase();
        const sentDomain = sentEmail.includes('@')
          ? sentEmail.split('@')[1]!
          : String(item.domain || '').trim().toLowerCase();
        const tsRaw = item.sentAt || item.timestamp || item.createdAt || item.date;
        const tsMs = typeof tsRaw === 'number' ? tsRaw : typeof tsRaw === 'string' ? Date.parse(tsRaw) : NaN;

        if (sentEmail && sentEmail === normEmail) {
          return { blocked: true, reason: `exact_email_already_contacted_in_${path.basename(ledgerFile)}` };
        }
        if (normDomain && sentDomain === normDomain && (!Number.isNaN(tsMs) ? tsMs >= cutoffMs : true)) {
          return { blocked: true, reason: `domain_on_cooldown_in_${path.basename(ledgerFile)}` };
        }
      }
    } catch {}
  }
  return { blocked: false };
}
