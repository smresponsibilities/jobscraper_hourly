import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { isSupportedDirectAtsJobUrl } from '../src/autoapply/priority-scheduler.js';
import { unwrapDirectAtsApplicationUrl } from '../src/autoapply/url-unwrapper.js';
import { evaluateCandidateJobFit } from '../src/autoapply/candidate-fit-filter.js';
import { employerPublishedAt, isEmployerHourlyFresh } from '../src/sources/realtime-ats-delta-fetcher.js';

const runGit = promisify(execFile);

interface RawScrapedJob {
  title?: string;
  company?: string;
  location?: string;
  url?: string;
  applyUrl?: string;
  ats?: string;
}

function inferAtsProvider(url: string): string {
  if (/greenhouse\.io/i.test(url)) return 'greenhouse';
  if (/ashbyhq\.com/i.test(url)) return 'ashby';
  if (/lever\.co/i.test(url)) return 'lever';
  if (/breezy\.hr/i.test(url)) return 'breezy';
  if (/smartrecruiters\.com/i.test(url)) return 'smartrecruiters';
  if (/teamtailor\.com/i.test(url)) return 'teamtailor';
  if (/recruitee\.com/i.test(url)) return 'recruitee';
  if (/workable\.com/i.test(url)) return 'workable';
  if (/myworkdayjobs\.com|myworkdaysite\.com/i.test(url)) return 'workday';
  return 'other';
}

async function loadCandidateJobArrays(fetchLatest: boolean): Promise<RawScrapedJob[]> {
  const results: RawScrapedJob[] = [];
  const localHuntPath = 'out/matches.json';
  if (fs.existsSync(localHuntPath)) {
    try {
      const stat = fs.statSync(localHuntPath);
      if (Date.now() - stat.mtimeMs <= 6 * 3600_000) {
        const parsed = JSON.parse(fs.readFileSync(localHuntPath, 'utf8'));
        const arr = Array.isArray(parsed) ? parsed : Array.isArray((parsed as any)?.jobs) ? (parsed as any).jobs : [];
        if (arr.length > 0) results.push(...arr);
      }
    } catch {}
  }
  // 1. Fetch latest origin/main non-destructively
  if (fetchLatest) try {
    await runGit('git', ['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main', '+refs/heads/data:refs/remotes/origin/data', '--quiet', '--no-tags'], {
      windowsHide: true,
      timeout: 45000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
      },
    });
  } catch {}

  const candidatePaths = [
    'data/jobs.json',
    'web/public/data/jobs.json',
    'jobs.json',
  ];

  for (const relPath of candidatePaths) {
    if (relPath === 'data/jobs.json' && fetchLatest) {
      try {
        const res = await fetch('https://raw.githubusercontent.com/smresponsibilities/jobscraper_hourly/data/jobs.json', {
          signal: AbortSignal.timeout(12000),
        });
        if (res.ok) {
          const parsed = await res.json();
          const arr = Array.isArray(parsed) ? parsed : Array.isArray((parsed as any)?.jobs) ? (parsed as any).jobs : [];
          if (arr.length > 0) {
            results.push(...arr);
            break;
          }
        }
      } catch {}
    }

    // Try git show origin/data:jobs.json or origin/main:<path>
    try {
      const { stdout: gitRaw } = await runGit('git', ['show', relPath === 'data/jobs.json' ? 'origin/data:jobs.json' : 'origin/main:' + relPath], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 10000,
        windowsHide: true,
      });
      const parsed = JSON.parse(gitRaw);
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.jobs) ? parsed.jobs : [];
      if (arr.length > 0) {
        results.push(...arr);
        break;
      }
    } catch {}

    if (fs.existsSync(relPath)) {
      try {
        const localRaw = fs.readFileSync(relPath, 'utf8');
        const parsed = JSON.parse(localRaw);
        const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.jobs) ? parsed.jobs : [];
        if (arr.length > 0) {
          results.push(...arr);
          break;
        }
      } catch {}
    }
  }
  return results;
}

interface HourlySyncResult {
  inspected: number;
  insertedFresh: number;
  boostedExisting: number;
}

export async function syncHourlyFreshJobsFromOriginMain(
  dbPath?: string,
  { fetchLatest = true }: { fetchLatest?: boolean } = {}
): Promise<HourlySyncResult> {
  const targets = (dbPath ? [dbPath] : ['state/autoapply/portal-review/queue.sqlite', 'data/queue.sqlite'])
    .filter(target => fs.existsSync(target));
  if (!targets.length) return { inspected: 0, insertedFresh: 0, boostedExisting: 0 };
  const rawJobs = await loadCandidateJobArrays(fetchLatest);
  const total = { inspected: rawJobs.length, insertedFresh: 0, boostedExisting: 0 };
  if (!rawJobs.length) return total;
  for (const target of targets) {
    const result = syncJobsIntoDatabase(target, rawJobs);
    total.insertedFresh += result.insertedFresh;
    total.boostedExisting += result.boostedExisting;
  }
  return total;
}

function syncJobsIntoDatabase(targetDbPath: string, rawJobs: RawScrapedJob[]): HourlySyncResult {
  const db = new DatabaseSync(targetDbPath);
  db.exec('PRAGMA busy_timeout = 15000; PRAGMA journal_mode = WAL;');

  try {
    const hasAppsTable = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='applications'").all() as any[]).length > 0;
  const hasJobsTable = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'").all() as any[]).length > 0;

  let insertedFresh = 0;
  let boostedExisting = 0;

  if (hasAppsTable) {
    const existingRows = db.prepare("SELECT id, normalized_url, status, payload FROM applications").all() as any[];
    const existingByUrl = new Map<string, { id: string; status: string; payload: any }>();
    for (const row of existingRows) {
      if (row.normalized_url) {
        let p: any = {};
        try { p = JSON.parse(row.payload); } catch {}
        existingByUrl.set(String(row.normalized_url).trim(), { id: row.id, status: row.status, payload: p });
      }
    }

    const candidateId = (() => { try { const c = JSON.parse(fs.readFileSync('state/autoapply/portal-review/candidate.json', 'utf8')); return require('node:crypto').createHash('sha256').update(String(c.personal?.email || '').trim().toLowerCase()).digest('hex').slice(0, 20); } catch { return '2e533f7f49798b955338'; } })();
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO applications (candidate_id, id, canonical_key, normalized_url, status, payload)
      VALUES (?, ?, ?, ?, 'queued', ?)
    `);
    const skipWorkdaySync = process.env.SYNC_SKIP_WORKDAY === '1' || (process.env.FORCE_WORKDAY_HARVEST !== '1' && fs.existsSync('STOP_AUTOAPPLY.flag'));
    db.exec('BEGIN TRANSACTION');
    for (const raw of rawJobs) {
      if ((raw as any).closedAt) continue;
      const rawUrl = String(raw.applyUrl || raw.url || '').trim();
      if (!rawUrl) continue;
      const unwrappedUrl = unwrapDirectAtsApplicationUrl(rawUrl);
      if (!isSupportedDirectAtsJobUrl(unwrappedUrl)) continue;
      if (skipWorkdaySync && /myworkday(?:jobs|site)\.com/i.test(unwrappedUrl)) continue;

      const fit = evaluateCandidateJobFit({
        company: raw.company,
        title: raw.title,
        location: raw.location,
        url: unwrappedUrl,
      });
      if (!fit.allowed) continue;

      const existing = existingByUrl.get(unwrappedUrl) || existingByUrl.get(rawUrl);
      if (existing) {
        continue;
      }

      const jobId = 'autoaply_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      const ats = raw.ats || inferAtsProvider(unwrappedUrl);
      const publishedAt = employerPublishedAt(raw as Record<string, unknown>) || '';
      const isFresh = isEmployerHourlyFresh(publishedAt);
      const payload = {
        id: jobId,
        externalJobId: '',
        title: String(raw.title || 'Software Engineer').trim(),
        company: String(raw.company || 'Unknown').trim(),
        jobUrl: unwrappedUrl,
        url: unwrappedUrl,
        jobBoard: 'direct_ats',
        location: String(raw.location || 'India').trim(),
        postedAt: publishedAt,
        status: 'queued',
        isHourlyFresh: isFresh,
        is_hourly_fresh: isFresh ? 2 : 0,
        priorityBonus: fit.priorityBonus,
        ats,
      };

      try {
        insertStmt.run(candidateId, jobId, `${ats}:${payload.company}:${jobId}`, unwrappedUrl, JSON.stringify(payload));
        existingByUrl.set(unwrappedUrl, { id: jobId, status: 'queued', payload });
        insertedFresh++;
        try {
          const hourlyFile = path.resolve('state/autoapply/portal-review/hourly-discoveries.jsonl');
          fs.mkdirSync(path.dirname(hourlyFile), { recursive: true });
          fs.appendFileSync(hourlyFile, JSON.stringify(payload) + '\n', 'utf8');
        } catch {}
      } catch {}
    }
    db.exec('COMMIT');
  }

  if (hasJobsTable) {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    const existingRows = db.prepare("SELECT id, url, status, is_hourly_fresh FROM jobs").all() as any[];
    const existingByUrl = new Map<string, { id: number; status: string; is_hourly_fresh?: number }>();
    for (const row of existingRows) {
      if (row.url) existingByUrl.set(String(row.url).trim(), row);
    }

    const hasLocationCol = cols.has('location');
    const hasAtsCol = cols.has('ats');
    const hasHourlyFreshCol = cols.has('is_hourly_fresh');

    db.exec('BEGIN TRANSACTION');
    for (const raw of rawJobs) {
      const rawUrl = String(raw.applyUrl || raw.url || '').trim();
      if (!rawUrl) continue;
      const unwrappedUrl = unwrapDirectAtsApplicationUrl(rawUrl);
      if (!isSupportedDirectAtsJobUrl(unwrappedUrl)) continue;

      const fit = evaluateCandidateJobFit({
        company: raw.company,
        title: raw.title,
        location: raw.location,
        url: unwrappedUrl,
      });
      if (!fit.allowed) continue;

      const existing = existingByUrl.get(unwrappedUrl) || existingByUrl.get(rawUrl);
      if (existing) {
        continue;
      }

      try {
        const insertCols = ['company', 'title', 'url', 'status'];
        const insertVals: any[] = [
          String(raw.company || 'Unknown').trim(),
          String(raw.title || 'Software Engineer').trim(),
          unwrappedUrl,
          'queued',
        ];
        if (hasLocationCol) {
          insertCols.push('location');
          insertVals.push(String(raw.location || 'India').trim());
        }
        if (hasAtsCol) {
          insertCols.push('ats');
          insertVals.push(raw.ats || inferAtsProvider(unwrappedUrl));
        }
        if (hasHourlyFreshCol) {
          insertCols.push('is_hourly_fresh');
          insertVals.push(0);
        }
        const placeholders = insertCols.map(() => '?').join(', ');
        db.prepare(`INSERT OR IGNORE INTO jobs (${insertCols.join(', ')}) VALUES (${placeholders})`).run(...insertVals);
        existingByUrl.set(unwrappedUrl, { id: -1, status: 'queued', is_hourly_fresh: 0 });
        insertedFresh++;
      } catch {}
    }
    db.exec('COMMIT');
  }

  return { inspected: rawJobs.length, insertedFresh, boostedExisting };
  } finally {
    try { db.close(); } catch {}
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()) {
  console.log('Hourly origin/main sync result:', await syncHourlyFreshJobsFromOriginMain());
}
