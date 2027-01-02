import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import {
  verifyDomainDeliverability,
  discoverGithubOrgCommitContacts,
  discoverPublicWebsiteContacts,
  type DiscoveredContactLead,
} from '../src/outreach/free-contact-discovery.js';
import { syncAppliedJobsToOutreachTargets, isSafeOutreachEmailSyntax } from './sync-applied-to-outreach.js';

export interface EnrichedCompanyOutreach {
  company: string;
  domain: string | null;
  deliverability: {
    hasMx: boolean;
    mxProvider: string;
    hasSpf: boolean;
  } | null;
  contacts: DiscoveredContactLead[];
  jobTitles: string[];
}

export interface EnrichedAppliedOutreachSummary {
  updatedAt: string;
  companiesProcessed: number;
  contactsDiscovered: number;
  companies: EnrichedCompanyOutreach[];
}

const BLOCKED_ENRICH_DOMAINS_RE = /(?:^|\.)(?:msn\.com|outlook\.com|hotmail\.com|live\.com|gmail\.com|googlemail\.com|yahoo\.com|yahoo\.co\.in|rediffmail\.com|icloud\.com|me\.com|aol\.com|proton\.me|protonmail\.com|1point3acres\.com|gutenberg\.org|linkedin\.com|github\.com|facebook\.com|twitter\.com|x\.com|instagram\.com|youtube\.com|wikipedia\.org|glassdoor\.com|indeed\.com|levels\.fyi|crunchbase\.com|ycombinator\.com|greenhouse\.io|ashbyhq\.com|lever\.co|workable\.com|smartrecruiters\.com|myworkdayjobs\.com)$/i;

function domainMatchesCompany(companyName: string, domain: string, clearbitName = ''): boolean {
  if (!domain || BLOCKED_ENRICH_DOMAINS_RE.test(domain)) return false;
  const hostStem = domain.toLowerCase().split('.')[0]?.replace(/[^a-z0-9]/g, '') || '';
  const compClean = companyName.toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/\b(?:inc|llc|ltd|limited|corp|corporation|pvt|private|gmbh|ag|sa|bv|plc|co|group|sector|holdings|technologies|technology|solutions|software|systems|labs|ai|hq|india|north\s+america|apac|emea|global)\b/g, '').replace(/[^a-z0-9]/g, '');
  const cbClean = clearbitName.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!hostStem || compClean.length < 2) return false;
  if (hostStem === compClean) return true;
  if (compClean.length >= 4 && (hostStem.startsWith(compClean) || compClean.startsWith(hostStem))) {
    // Reject near-miss collisions like gehc -> gehco unless Clearbit name also confirms.
    if (Math.abs(hostStem.length - compClean.length) <= 4 || (cbClean && (cbClean.includes(compClean) || compClean.includes(cbClean)))) {
      return true;
    }
  }
  if (compClean.length >= 4 && cbClean && cbClean === compClean) return true;
  return false;
}

export async function resolveCompanyOfficialDomain(companyName: string): Promise<string | null> {
  const cleanName = String(companyName || '').trim();
  if (!cleanName || cleanName.length < 2) return null;

  // 1. Try Clearbit autocomplete API with strict company/domain collision checks
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const url = `https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(cleanName)}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'jobscraper-domain-resolver/1.0',
        Accept: 'application/json',
      },
      signal: ctrl.signal,
    }).catch(() => null);
    clearTimeout(timer);

    if (res && res.ok) {
      const data = (await res.json().catch(() => [])) as Array<{ domain?: string; name?: string }>;
      if (Array.isArray(data)) {
        for (const item of data.slice(0, 5)) {
          const topDomain = String(item?.domain || '').trim().toLowerCase();
          if (topDomain && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(topDomain) && domainMatchesCompany(cleanName, topDomain, String(item?.name || ''))) {
            return topDomain;
          }
        }
      }
    }
  } catch {
    // Non-fatal, try fallback
  }

  // 2. Fallback heuristic: raw + legal/region-stripped slugs + .com/.io/.ai
  const rawSlug = cleanName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const strippedName = cleanName
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(?:inc|llc|ltd|limited|pvt|private|gmbh|ag|sa|bv|plc|co|corp|corporation|group|sector|holdings|india|north\s+america|apac|emea|technologies|technology|solutions|software|systems)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();
  const strippedSlug = strippedName.replace(/\s+/g, '');
  const firstToken = strippedName.split(/\s+/)[0] || '';
  const slugs = Array.from(new Set([rawSlug, strippedSlug, firstToken.length >= 4 ? firstToken : ''].filter((s) => s.length >= 3)));
  if (slugs.length === 0) return null;

  for (const slug of slugs) {
    for (const tld of ['com', 'io', 'ai']) {
      const candidateDomain = `${slug}.${tld}`;
      if (BLOCKED_ENRICH_DOMAINS_RE.test(candidateDomain)) continue;
      if (!domainMatchesCompany(cleanName, candidateDomain)) continue;
      try {
        const records = await dns.promises.resolveMx(candidateDomain);
        if (Array.isArray(records) && records.length > 0) {
          return candidateDomain;
        }
      } catch {}
    }
  }

  return null;
}

export async function enrichAppliedOutreachQueue(
  maxCompanies = 25
): Promise<{ companiesProcessed: number; contactsDiscovered: number }> {
  const targetsPath = path.resolve('state/autoapply/applied-outreach-targets.json');
  if (!fs.existsSync(targetsPath)) {
    syncAppliedJobsToOutreachTargets();
  }

  let targetsData: { targets?: Array<{ company?: string; title?: string }> } = {};
  if (fs.existsSync(targetsPath)) {
    try {
      targetsData = JSON.parse(fs.readFileSync(targetsPath, 'utf8'));
    } catch {}
  }

  const targets = targetsData.targets || [];
  if (targets.length === 0) {
    syncAppliedJobsToOutreachTargets();
    try {
      targetsData = JSON.parse(fs.readFileSync(targetsPath, 'utf8'));
    } catch {}
  }

  const allTargets = targetsData.targets || [];
  const companyJobsMap = new Map<string, string[]>();

  for (const t of allTargets) {
    const c = String(t.company || '').trim();
    if (!c) continue;
    const current = companyJobsMap.get(c) || [];
    if (t.title && !current.includes(t.title)) {
      current.push(t.title);
    }
    companyJobsMap.set(c, current);
  }

  const selectedCompanies = Array.from(companyJobsMap.keys()).slice(0, maxCompanies);
  const enrichedResults: EnrichedCompanyOutreach[] = [];
  let totalContactsDiscovered = 0;

  for (const company of selectedCompanies) {
    if (enrichedResults.length > 0) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const jobTitles = companyJobsMap.get(company) || [];
    const domain = await resolveCompanyOfficialDomain(company);

    let deliverability: { hasMx: boolean; mxProvider: string; hasSpf: boolean } | null = null;
    let contacts: DiscoveredContactLead[] = [];

    if (domain) {
      deliverability = await verifyDomainDeliverability(domain);
      const primaryRole = jobTitles[0] || '';
      const [ghContacts, webContacts] = await Promise.all([
        discoverGithubOrgCommitContacts(company, domain, undefined, primaryRole).catch(() => []),
        discoverPublicWebsiteContacts(company, domain).catch(() => []),
      ]);
      const seen = new Set<string>();
      contacts = [...ghContacts, ...webContacts].filter((c) => {
        if (seen.has(c.email)) return false;
        seen.add(c.email);
        return true;
      });

      if (contacts.length === 0 && deliverability?.hasMx) {
        const talentEmail = `careers@${domain}`;
        if (isSafeOutreachEmailSyntax(talentEmail)) {
          contacts.push({
            name: `${company} Recruiting Team`,
            email: talentEmail,
            role: 'Recruiting / Talent Acquisition',
            company,
            domain,
            source: 'verified_talent_inbox',
            confidence: 0.85,
            mxVerified: true,
          });
        }
      }

      totalContactsDiscovered += contacts.length;
    }

    enrichedResults.push({
      company,
      domain,
      deliverability,
      contacts,
      jobTitles,
    });
  }

  const summary: EnrichedAppliedOutreachSummary = {
    updatedAt: new Date().toISOString(),
    companiesProcessed: selectedCompanies.length,
    contactsDiscovered: totalContactsDiscovered,
    companies: enrichedResults,
  };

  const outPath = path.resolve('state/outreach/enriched-applied-outreach.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), 'utf8');

  return {
    companiesProcessed: selectedCompanies.length,
    contactsDiscovered: totalContactsDiscovered,
  };
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()
) {
  const max = Number(process.argv[2]) || 25;
  enrichAppliedOutreachQueue(max).then(res => {
    console.log(
      `Enriched ${res.companiesProcessed} companies, discovered ${res.contactsDiscovered} contacts -> state/outreach/enriched-applied-outreach.json`
    );
  });
}
