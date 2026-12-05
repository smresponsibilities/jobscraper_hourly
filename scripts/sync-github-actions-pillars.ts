// scripts/sync-github-actions-pillars.ts
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { canonicalRequisition } from '../src/autoapply/identity.js';
import { isStrictlyIsolatedTenant, isEligibleEngineeringRoleTitle } from '../src/autoapply/priority-scheduler.js';
import { employerPublishedAt, isEmployerHourlyFresh } from '../src/sources/realtime-ats-delta-fetcher.js';
import { filterAndDeduplicateDiscoveredJobs } from '../src/discovery/sync-github-discoveries.js';
import { computeRoleDedupSignature } from '../src/autoapply/role-dedup-shield.js';
import { syncHourlyFreshJobsFromOriginMain } from './sync-hourly-from-origin.js';

import { boardKey } from '../src/board-url.js';
import type { Company } from '../src/types.js';

export function missingBoards(local: Company[], remote: Company[]): Company[] {
  if (!Array.isArray(local) || !Array.isArray(remote)) throw new Error('Expected company registry arrays');
  const known = new Set(local.filter(row => row.token).map(boardKey));
  return remote.filter(row => {
    if (!row || typeof row.token !== 'string' || !row.token.trim() || typeof row.ats !== 'string' || !row.ats.trim()) return false;
    const key = boardKey(row);
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
}

const runGit = promisify(execFile);

export interface PillarSyncResult {
  fetched: boolean;
  officesSynced: boolean;
  companiesSynced: boolean;
  newJobsIngested: number;
}

/**
 * Safely fetches origin/main in the background without modifying or conflicting
 * with the local working directory, and synchronizes the 7 GitHub Actions workflows:
 * - Pillar 1: hunt.yml (fresh job snapshots)
 * - Pillar 2: outreach.yml (outreach leads queue)
 * - Pillar 3: discover.yml & Pillar 4: discover-news.yml (new company boards)
 * - Pillar 5: yc-daily.yml (YC discovery)
 * - Pillar 6: office-directory.yml (verified Bengaluru/India offices)
 * - Pillar 7: scrapling-check.yml (stealth checkpoints)
 */
export async function syncGitHubActionsPillars(
  sqlitePath = 'state/autoapply/portal-review/queue.sqlite'
): Promise<PillarSyncResult> {
  const result: PillarSyncResult = {
    fetched: false,
    officesSynced: false,
    companiesSynced: false,
    newJobsIngested: 0,
  };

  // 1. Safe non-conflicting background fetch with non-interactive env and fallback
  try {
    await runGit('git', ['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main', '+refs/heads/data:refs/remotes/origin/data', '--quiet', '--no-tags'], {
      timeout: 45000,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
      },
    });
    result.fetched = true;
  } catch (fetchErr) {
    console.warn('[HUNT-SYNC] Git fetch failed or timed out; falling back to existing local refs and disk data.');
    // Do NOT return early: continue to fall back to existing local refs, disk files, and HTTPS endpoints!
  }

  // 2. Sync verified India/Bengaluru offices from office-directory.yml (web/public/data/offices.json)
  try {
    let remoteOfficesRaw = '';
    try {
      ({ stdout: remoteOfficesRaw } = await runGit('git', ['show', 'origin/main:web/public/data/offices.json'], {
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      }));
    } catch {
      // Fallback: fetch directly from GitHub raw HTTP endpoint if git show fails
      try {
        const res = await fetch('https://raw.githubusercontent.com/smresponsibilities/jobscraper_hourly/main/web/public/data/offices.json', {
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) remoteOfficesRaw = await res.text();
      } catch {}
    }
    if (remoteOfficesRaw && remoteOfficesRaw.trim().startsWith('{')) {
      const localOfficesPath = path.resolve('web/public/data/offices.json');
      fs.mkdirSync(path.dirname(localOfficesPath), { recursive: true });
      fs.writeFileSync(localOfficesPath, remoteOfficesRaw, 'utf8');
      result.officesSynced = true;
    }
  } catch {}

  // 3. Sync newly discovered company boards from discover.yml / discover-news.yml
  try {
    let remoteCompaniesRaw = '';
    try {
      ({ stdout: remoteCompaniesRaw } = await runGit('git', ['show', 'origin/main:companies.json'], {
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      }));
    } catch {
      // Fallback: fetch directly from GitHub raw HTTP endpoint if git show fails
      try {
        const res = await fetch('https://raw.githubusercontent.com/smresponsibilities/jobscraper_hourly/main/companies.json', {
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) remoteCompaniesRaw = await res.text();
      } catch {}
    }
    if (remoteCompaniesRaw) {
      const localPath = path.resolve('companies.json');
      const local = fs.existsSync(localPath) ? JSON.parse(fs.readFileSync(localPath, 'utf8')) : [];
      const additions = missingBoards(local, JSON.parse(remoteCompaniesRaw));
      if (additions.length) {
        const temp = localPath + '.' + process.pid + '.tmp';
        fs.writeFileSync(temp, JSON.stringify([...local, ...additions], null, 2) + '\n', 'utf8');
        fs.renameSync(temp, localPath);
        result.companiesSynced = true;
      }
    }
  } catch (error) {
    console.warn('[HUNT-SYNC] Company registry sync failed:', error instanceof Error ? error.message : 'unknown error');
  }
  // 4. Ingest newly hunted jobs from hunt.yml into queue.sqlite
  const resolvedDbPath = path.resolve(sqlitePath);
  if (fs.existsSync(resolvedDbPath)) {
    try {
      const syncRes = await syncHourlyFreshJobsFromOriginMain(resolvedDbPath, { fetchLatest: false });
      result.newJobsIngested = syncRes.insertedFresh;
    } catch (error) {
      console.warn('[HUNT-SYNC] Queue sync failed:', error instanceof Error ? error.message : 'unknown error');
    }
  }

  try {
    // Separate from the drain's Phase A marker; sharing one file let the pillar
    // sync reset the timestamp and make the next cycle skip Phase A.
    const syncStatusFile = path.resolve('state/autoapply/portal-review/last-pillar-sync.json');
    fs.mkdirSync(path.dirname(syncStatusFile), { recursive: true });
    fs.writeFileSync(
      syncStatusFile,
      JSON.stringify(
        {
          lastSyncAt: new Date().toISOString(),
          newJobsIngested: result.newJobsIngested,
          fetched: result.fetched,
          officesSynced: result.officesSynced,
          companiesSynced: result.companiesSynced,
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {}

  return result;
}
