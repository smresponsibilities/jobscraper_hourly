// scripts/sync-github-actions-pillars.ts
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { canonicalRequisition } from '../src/autoapply/identity.js';
import { isStrictlyIsolatedTenant, isEligibleEngineeringRoleTitle } from '../src/autoapply/priority-scheduler.js';
import { employerPublishedAt, isEmployerHourlyFresh } from '../src/sources/realtime-ats-delta-fetcher.js';
import { filterAndDeduplicateDiscoveredJobs } from '../src/discovery/sync-github-discoveries.js';
import { computeRoleDedupSignature } from '../src/autoapply/role-dedup-shield.js';
import { syncHourlyFreshJobsFromOriginMain } from './sync-hourly-from-origin.js';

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

  // 1. Safe non-conflicting background fetch
  try {
    execSync('git fetch origin +refs/heads/main:refs/remotes/origin/main +refs/heads/data:refs/remotes/origin/data', {
      timeout: 25000,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    result.fetched = true;
  } catch {
    console.warn('[HUNT-SYNC] Git fetch failed; queue was not refreshed.');
    return result;
  }

  // 2. Sync verified India/Bengaluru offices from office-directory.yml (web/public/data/offices.json)
  try {
    const remoteOfficesRaw = execSync('git show origin/main:web/public/data/offices.json', {
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    if (remoteOfficesRaw && remoteOfficesRaw.trim().startsWith('{')) {
      const localOfficesPath = path.resolve('web/public/data/offices.json');
      fs.mkdirSync(path.dirname(localOfficesPath), { recursive: true });
      fs.writeFileSync(localOfficesPath, remoteOfficesRaw, 'utf8');
      result.officesSynced = true;
    }
  } catch {}

  // 3. Sync newly discovered company boards from discover.yml / discover-news.yml
  try {
    const remoteCompaniesRaw = execSync('git show origin/main:companies.json', {
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    if (remoteCompaniesRaw && remoteCompaniesRaw.trim().startsWith('{')) {
      const localCompaniesPath = path.resolve('companies.json');
      const remoteData = JSON.parse(remoteCompaniesRaw);
      let localData: any = {};
      if (fs.existsSync(localCompaniesPath)) {
        try {
          localData = JSON.parse(fs.readFileSync(localCompaniesPath, 'utf8'));
        } catch {}
      }

      // Merge newly added companies from origin/main
      let merged = false;
      for (const key of Object.keys(remoteData)) {
        if (!localData[key]) {
          localData[key] = remoteData[key];
          merged = true;
        }
      }
      if (merged) {
        fs.writeFileSync(localCompaniesPath, JSON.stringify(localData, null, 2), 'utf8');
        result.companiesSynced = true;
      }
    }
  } catch {}

  // 4. Ingest newly hunted jobs from hunt.yml into queue.sqlite
  const resolvedDbPath = path.resolve(sqlitePath);
  if (fs.existsSync(resolvedDbPath)) {
    try {
      const syncRes = syncHourlyFreshJobsFromOriginMain(resolvedDbPath);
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
