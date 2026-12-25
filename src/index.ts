import { appendFile, mkdir, writeFile, rm, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BoardState, Company, Job, RawJob } from './types.js';
import { FETCHERS } from './fetchers/index.js';
import { mapLimit, mapLimitByKey } from './fetchers/util.js';
import { classify } from './classify.js';
import { isFreshEnough, locationMatches, normalizeForDedup, preScreen, shouldAlert } from './filter.js';
import { renderEmail, subject } from './email.js';
import { rampingCompanies } from './trends.js';
import { updateCatalog, type CatalogEntry } from './catalog.js';
import { CONCURRENCY, BLOCK_HOLD_DAYS, DROP_AFTER_FAILING_DAYS, limitForHost, MULTILOC_MAX_PER_BOARD, rateLimitKey } from './config.js';
import { BlockError, type BlockKind } from './fetchers/block.js';
import { extractBlockKind } from './fetchers/routing.js';
import { boardKey } from './board-url.js';
import { resolvePlaceholderLocations } from './fetchers/workday.js';
import {
  loadCompanies,
  loadBoardState,
  loadBoardVolumes,
  loadHostHistory,
  loadMultiLocations,
  loadOutageState,
  loadReposts,
  loadSeen,
  loadVolumeDrops,
  readJson,
  recordFailure,
  recordSuccess,
  saveBoardState,
  saveBoardVolumes,
  saveCompanies,
  saveHostHistory,
  saveMultiLocations,
  saveOutageState,
  saveReposts,
  saveSeen,
  saveVolumeDrops,
  seedBoardState,
  shouldEvictBoard,
  updateReposts,
} from './state.js';
import { extractSalary } from './salary.js';
import { detectOutage, outageChanges, outageStateFrom } from './outage.js';
import {
  detectVolumeDrops,
  updateVolumeHistory,
  volumeDropChanges,
  volumeDropStateFrom,
  type VolumeDropState,
} from './volume-stats.js';
import { selectBoards } from './select-boards.js';
import { AtsCircuit, blockedForBackoff, backoffMs } from './hunt-health.js';
import { formatHostStats, persistentlySlow, summarizeHostStats, updateHistory, type PollTiming } from './host-stats.js';

const nowIso = new Date().toISOString();
const shadowMode = process.env.SHADOW_MODE === '1';
const dryRun = process.env.DRY_RUN === '1' || shadowMode;

/**
 * Ignores the seen state so every current match counts as new, and persists
 * nothing. Exists so a first-time setup can prove the email secrets work — the
 * genuine first run is silent by design and tells you nothing either way.
 */
const testEmail = process.env.TEST_EMAIL === '1';

import { routingDiagnostics, type RouteDiagnostics } from './fetchers/routing.js';

interface BoardResult {
  company: Company;
  jobs: RawJob[];
  error?: string;
  /** Set when the error was a classified bot wall, not an ordinary failure. */
  blockKind?: BlockKind;
  durationMs: number;
  primaryEngine?: string;
  finalEngine?: string;
  fallbackReason?: string;
}

let currentStage = 'init';
let huntCompleted = false;

async function pollBoard(company: Company, multiLocations: Record<string, string>): Promise<BoardResult> {
  const started = Date.now();
  const parentDiag = routingDiagnostics.getStore();
  const diag: RouteDiagnostics = { forceMode: parentDiag?.forceMode };
  try {
    const jobs = await routingDiagnostics.run(diag, async () => {
      try {
        return await FETCHERS[company.ats].list(company);
      } catch (err: any) {
        if (err?.status === 429 || /429|rate[- ]?limit/i.test(err?.message || '')) {
          const afterSec = Number(err?.headers?.get?.('retry-after')) || 2;
          const waitMs = Math.min(8000, Math.max(1000, afterSec * 1000));
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          return await FETCHERS[company.ats].list(company);
        }
        throw err;
      }
    });
    if (company.ats === 'workday') {
      await resolvePlaceholderLocations(company, jobs, multiLocations, MULTILOC_MAX_PER_BOARD);
    }
    return { 
      company, 
      jobs, 
      durationMs: Date.now() - started,
      primaryEngine: diag.primaryEngine,
      finalEngine: diag.finalEngine,
      fallbackReason: diag.fallbackReason
    };
  } catch (error) {
    const err = error as Error;
    return {
      company,
      jobs: [],
      error: err.message,
      blockKind: extractBlockKind(err) || (diag.failureClass as BlockKind),
      durationMs: Date.now() - started,
      primaryEngine: diag.primaryEngine,
      finalEngine: diag.finalEngine,
      fallbackReason: diag.fallbackReason
    };
  }
}

/**
 * Descriptions are only fetched for jobs we've never seen before. Pulling them
 * for every board every hour would move hundreds of megabytes to learn nothing.
 */
async function enrich(company: Company, job: RawJob): Promise<RawJob> {
  const fetcher = FETCHERS[company.ats];
  if (job.text || !fetcher.enrich) return job;
  try {
    return { ...job, text: await fetcher.enrich(company, job) };
  } catch {
    return job;
  }
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  await rm('out/hunt-receipt.json', { force: true });
  const companies = await loadCompanies();
  /**
   * Poll times and failure streaks live here rather than on the Company rows,
   * so `companies.json` stops being rewritten every run. Seeded from the legacy
   * fields for any board the state file doesn't know — the first run after the
   * split, and any run after a cache eviction.
   */
  const boardState = seedBoardState(await loadBoardState(), companies);
  const nextBoardState: BoardState = { ...boardState };
  const seen = await loadSeen();
  const previousOutage = await loadOutageState();
  const previousHostHistory = await loadHostHistory();
  let reposts = await loadReposts();
  const repostIds = new Set<string>();
  const previousVolumeDrops: VolumeDropState = await loadVolumeDrops();
  const previousBoardVolumes = await loadBoardVolumes();
  const multiLocations = await loadMultiLocations();

  /**
   * The seen state lives in the Actions cache, not in git — at ~150,000 live
   * postings it is ~9.5 MB, and committing that daily would add gigabytes a
   * year. If a cache is ever evicted we start empty, which would otherwise
   * email every currently-open role at once. The committed catalogue is the
   * backup: seed from it and stay silent for one run.
   */
  const coldStart = Object.keys(seen).length === 0;
  if (coldStart) {
    const catalog = await readJson<{ id: string }[]>('data/jobs.json', []);
    for (const entry of catalog) seen[entry.id] = nowIso;
    if (catalog.length > 0) {
      console.log(`cold start: seeded ${catalog.length} ids from the catalogue, suppressing email`);
    }
  }

  const DEFAULT_PINNED_QUANT_AND_TIER1 = [
    'greenhouse:point72:', 'greenhouse:squarepointcapital:', 'greenhouse:imc:',
    'greenhouse:aqr:', 'greenhouse:india:', 'greenhouse:quberesearchandtechnologies:',
    'greenhouse:worldquant:', 'greenhouse:jumptrading:', 'greenhouse:akunacapital:',
    'greenhouse:towerresearchcapital:', 'greenhouse:drweng:', 'greenhouse:wehrtyou:',
    'greenhouse:hrttalentcommunity:', 'greenhouse:janestreet:', 'greenhouse:fiveringsllc:',
    'greenhouse:xtxmarketstechnologies:', 'ashby:openai:', 'greenhouse:anthropic:',
    'greenhouse:databricks:', 'ashby:snowflake:', 'greenhouse:cloudflare:',
    'greenhouse:scaleai:', 'greenhouse:figma:', 'ashby:notion:',
  ];
  const rawPinned = (process.env.HUNT_PINNED_BOARD_KEYS ?? '').trim();
  const pinned = new Set(
    (rawPinned ? rawPinned.split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_PINNED_QUANT_AND_TIER1)
  );
  const selection = selectBoards(companies, boardState, undefined, Date.now(), pinned);
  console.log(
    `polling ${selection.polling.length} of ${companies.length} boards ` +
      `(${selection.hot} hot, ${selection.cold} cold on rotation, ${selection.skipped} waiting)`,
  );
  const multiLocBefore = Object.keys(multiLocations).length;
  const shadowReport: import('./shadow.js').ShadowReportEntry[] = [];
  const { compareShadowResults } = await import('./shadow.js');

  /**
   * Boards not polled this run must survive untouched. `updatedCompanies` is
   * what gets written back over companies.json, so anything missing from it is
   * silently deleted — and with rotation most of the corpus is missing from
   * any single run.
   */
  const evictedKeys = new Set<string>();
  const updatedByBoardKey = new Map<string, Company>();
  const dropped: string[] = [];
  const fresh: { company: Company; job: RawJob }[] = [];
  /**
   * Id -> the board's currently-reported posting date. A Set would be enough to
   * decide "is this still open", but the date is what lets the catalogue notice
   * an employer re-stamping an old requisition to look new. It has to be
   * collected here, before the screening gate below, because a posting already
   * in `seen` short-circuits out of the loop long before its refreshed date
   * would otherwise be read.
   */
  const liveIds = new Map<string, string | undefined>();
  const polledBoards = new Set<string>();
  /**
   * Repost evidence, accumulated across every board and applied once after the
   * loop. It used to be applied per board, which rebuilt the whole ~30k-entry
   * repost state up to `BOARDS_PER_RUN` times a run — but the reason it had to
   * move is correctness, not speed: a tenant's sites share one job-id space, so
   * polling RTX's `search` site alone made `campus`'s ids look absent and
   * stamped them `gone`, and they then came back flagged as reposts the moment
   * `campus` was polled. Batching every polled board into one call means a
   * tenant is only ever judged on the union of its sites' ids.
   */
  const presentIds: string[] = [];
  /** Successful polls per `ats:token`, for the closure guard below. */
  const tenantPolls = new Map<string, number>();
  let totalSeen = 0;
  let screened = 0;

  let peakHeap = process.memoryUsage().heapUsed;
  let peakRss = process.memoryUsage().rss;
  const sampleMemory = () => { const m = process.memoryUsage(); peakHeap = Math.max(peakHeap, m.heapUsed); peakRss = Math.max(peakRss, m.rss); };
  const memoryTimer = setInterval(sampleMemory, 250);
  memoryTimer.unref();
  const collect = (company: Company, jobs: RawJob[]) => {
    const tenant = `${company.ats}:${company.token}`;
    let newRelevant = false;
    const key = boardKey(company);
    nextBoardState[key] = { ...recordSuccess(nowIso), lastNewPostingAt: boardState[key]?.lastNewPostingAt ?? company.lastIndiaAt };
    totalSeen += jobs.length;
    tenantPolls.set(tenant, (tenantPolls.get(tenant) ?? 0) + 1);

    for (const job of jobs) {
      const id = `${company.ats}:${company.token}:${job.externalId}`;
      liveIds.set(id, job.postedAt);

      /**
       * Screen BEFORE recording, not after. A posting that fails location or
       * role screening can never alert, so remembering it buys nothing — and
       * it was ~94% of the corpus, which is the entire reason seen.json
       * reached 9.7 MB at 1,394 boards. Re-screening those every run instead
       * costs a couple of regexes and no HTTP, while the file now grows with
       * *candidates* rather than with total postings. That is what makes a
       * five-figure board count survivable: the Actions cache holds one copy
       * per run, so 100 MB of state would evict itself within days.
       */
      if (!preScreen(job, company)) continue;
      screened++;
      presentIds.push(id);
      if (seen[id] && !testEmail) continue;
      // A previously-live id alerting again while stamped `gone` is a reopened
      // requisition — flagged on the job, not silently treated as brand-new.
      if (reposts[id]?.gone) repostIds.add(id);
      seen[id] = nowIso;
      if (locationMatches(job.location) && !testEmail) newRelevant = true;
      fresh.push({ company, job });
    }
    if (newRelevant) {
      nextBoardState[key]!.lastNewPostingAt = nowIso;
      updatedByBoardKey.set(key, { ...company, lastIndiaAt: nowIso });
    }
  };
  const circuit = new AtsCircuit();
  let lastWorkable = 0;
  currentStage = 'poll';
  const scheduledResults = await mapLimitByKey(selection.polling, rateLimitKey, limitForHost, async (c) => {
    if (circuit.isOpen(c.ats)) return { deferred: true as const, company: c };
    if (c.ats === 'workable') {
      await new Promise(resolve => setTimeout(resolve, Math.max(0, lastWorkable + 1500 + Math.random() * 500 - Date.now())));
      lastWorkable = Date.now();
    }
    const primaryResult = await pollBoard(c, multiLocations);
    circuit.record(c.ats, blockedForBackoff(primaryResult.blockKind, primaryResult.error));
    if (shadowMode && Math.random() < 0.2) { // sample ~20%
      const secondaryResult = await routingDiagnostics.run({ forceMode: 'legacy-only' }, async () => {
        return pollBoard(c, multiLocations);
      });
      shadowReport.push(compareShadowResults(
        c,
        primaryResult.jobs,
        primaryResult.error,
        primaryResult.durationMs,
        secondaryResult.jobs,
        secondaryResult.error,
        secondaryResult.durationMs
      ));
    }
    sampleMemory();
    const { jobs, ...summary } = primaryResult;
    if (!summary.error) collect(c, jobs);
    return { ...summary, count: jobs.length, deferred: false as const };
  }, 32, 64);
  const results = scheduledResults.filter(r => !r.deferred);
  const deferred = scheduledResults.length - results.length;
  if (deferred) console.warn('Circuit breaker deferred '+deferred+' boards; open ATS: '+circuit.openLanes().join(','));
  currentStage = 'reconcile';

  if (shadowMode && shadowReport.length > 0) {
    await mkdir('out', { recursive: true });
    await writeFile('out/shadow-report.json', JSON.stringify(shadowReport, null, 2), 'utf8');
    console.log(`wrote shadow comparison report for ${shadowReport.length} sampled boards`);
  }

  const multiLocResolved = Object.keys(multiLocations).length - multiLocBefore;
  if (multiLocResolved > 0) {
    console.log(`resolved ${multiLocResolved} new workday multi-location postings (${multiLocBefore + multiLocResolved} cached total)`);
  }

  const hostStats = summarizeHostStats(
    results.map((r): PollTiming => ({ 
      key: rateLimitKey(r.company), 
      durationMs: r.durationMs, 
      error: r.error,
      primaryEngine: r.primaryEngine,
      finalEngine: r.finalEngine,
      fallbackReason: r.fallbackReason,
      failureClass: r.blockKind
    })),
  );
  console.log(`slowest hosts this run (p95, worst first):\n${formatHostStats(hostStats)}`);

  // Reconciliation: every board selected must have produced a result, error or
  // not. mapLimitByKey has no reason to drop one, so a shortfall means the
  // polling layer itself misbehaved — say it loudly rather than let the run
  // quietly cover fewer boards than it claims.
  if (scheduledResults.length !== selection.polling.length) {
    throw new Error(
      `RECONCILIATION: ${selection.polling.length - results.length} selected boards produced no result ` +
        `(expected ${selection.polling.length}, got ${results.length})`,
    );
  }

  // Silent partial-loss detection (see volume-stats.ts): only successful polls
  // carry evidence, and only boards polled this run are judged.
  const volumeSamples = results
    .filter((r) => !r.error)
    .map((r) => ({ key: boardKey(r.company), count: r.count }));
  const polledVolumeKeys = new Set(volumeSamples.map((s) => s.key));
  const boardVolumes = updateVolumeHistory(previousBoardVolumes, volumeSamples);
  const volumeDrops = detectVolumeDrops(boardVolumes, polledVolumeKeys);
  const volumeDelta = volumeDropChanges(previousVolumeDrops, volumeDrops, polledVolumeKeys);
  if (volumeDelta.started.length) {
    console.warn(`suspected silent posting drop: ${volumeDelta.started.join(', ')}`);
  }
  if (volumeDelta.recovered.length) {
    console.log(`earlier suspected posting drops cleared: ${volumeDelta.recovered.join(', ')}`);
  }

  const hostHistory = updateHistory(previousHostHistory, hostStats);
  const slowHosts = persistentlySlow(hostHistory);
  if (slowHosts.length > 0) {
    console.warn(
      `consistently among the worst hosts across its last several runs, not just this one: ${slowHosts.join(', ')}`,
    );
  }

  const suspectedOutage = detectOutage(results.map((r) => ({ ats: r.company.ats, error: r.error })));
  if (suspectedOutage.size > 0) {
    console.warn(
      `suspected platform-wide outage this run, not evicting boards on: ${[...suspectedOutage].join(', ')}`,
    );
  }
  const outageDelta = outageChanges(previousOutage, suspectedOutage);
  if (outageDelta.started.length) console.warn(`newly suspected outage: ${outageDelta.started.join(', ')}`);
  if (outageDelta.recovered) console.log('previously suspected outage has cleared');

  for (const { company, error, blockKind } of results) {
    // Only a board polled this run carries evidence about which of its ids are
    // still live; cold rotation means every other board carries none. That is
    // what `polledPrefixes` records.
    if (error) {
      const key = boardKey(company);
      const prior = boardState[key];
      const failed = { ...prior, ...recordFailure(prior, nowIso), lastAttemptAt: nowIso };
      if (blockedForBackoff(blockKind, error)) {
        failed.rateLimitStreak = (prior?.rateLimitStreak ?? 0) + 1;
        failed.backoffUntil = new Date(Date.now()+backoffMs(failed.rateLimitStreak)).toISOString();
        nextBoardState[key] = failed;
        continue; // rate limits and access walls are not proof that a board is dead
      }
      const days = (Date.now() - new Date(failed.failingSince!).getTime()) / 86_400_000;
      console.warn(`  ! ${company.name}: ${error}`);
      /**
       * A classified bot wall holds the eviction clock past the ordinary day-3
       * drop — a board behind a fresh Cloudflare rule is unreachable from the
       * runner's IPs, not dead (the Darwinbox mass-eviction was exactly this,
       * caught too late because every failure looked identical). The outage
       * ratio detector covers the platform-wide case; this covers the single
       * board on an otherwise-healthy ATS. `BLOCK_HOLD_DAYS` bounds the
       * staleness so a permanently walled board still exits eventually.
       */
      const { evict, heldByWall } = shouldEvictBoard(days, blockKind, suspectedOutage.has(company.ats));
      if (evict) {
        dropped.push(company.name);
        evictedKeys.add(key);
        delete nextBoardState[key];
      } else {
        if (heldByWall) {
          console.warn(
            `    bot wall (${blockKind}), holding past day-${DROP_AFTER_FAILING_DAYS} ` +
              `eviction until day-${BLOCK_HOLD_DAYS}`,
          );
        }
        nextBoardState[key] = failed;
      }
      continue;
    }


  }


  /**
   * A tenant's postings may be spread across several sites that are separate
   * rows in companies.json, and catalogue closure is decided per tenant because
   * a job id carries no site. So a tenant only counts as polled when *every*
   * row it has succeeded this run — otherwise polling RTX's `search` site while
   * `REC_RTX_Ext_Gateway` sat out on cold rotation would mark every posting
   * from the other site closed. Missing a closure for a run is recoverable;
   * inventing one is not.
   */
  const tenantRows = new Map<string, number>();
  for (const c of companies) {
    const t = `${c.ats}:${c.token}`;
    tenantRows.set(t, (tenantRows.get(t) ?? 0) + 1);
  }
  for (const [tenant, polls] of tenantPolls) {
    if (polls === tenantRows.get(tenant)) polledBoards.add(tenant);
  }

  // Closure/repost evidence is valid only if every site of the tenant succeeded.
  reposts = updateReposts(reposts, presentIds, new Set([...polledBoards].map(t => `${t}:`)), nowIso);
  const updatedCompanies: Company[] = [];
  for (const c of companies) {
    const key = boardKey(c);
    if (evictedKeys.has(key)) continue;
    updatedCompanies.push(updatedByBoardKey.get(key) ?? c);
  }

  // Already screened above, so every fresh job is a candidate worth enriching —
  // an extra HTTP round trip per posting is only worth paying for those.
  const candidates = fresh;
  console.log(
    `${totalSeen} live postings, ${screened} pass location and role screening ` +
      `(${((100 * screened) / Math.max(totalSeen, 1)).toFixed(1)}% — only these enter seen state), ` +
      `${candidates.length} of them new`,
  );

  currentStage = 'enrich';
  const enriched = await mapLimit(candidates, CONCURRENCY, async ({ company, job }) => ({
    company,
    job: await enrich(company, job),
  }));

  const matches: Job[] = [];
  for (const { company, job } of enriched) {
    const c = classify(job, company.industry);
    const verdict = shouldAlert(job, company, c);
    if (!verdict.keep) continue;
    const salary = extractSalary(job.salary, job.text);
    matches.push({
      ...job,
      id: `${company.ats}:${company.token}:${job.externalId}`,
      company: company.name,
      industry: company.industry,
      minYears: c.minYears,
      maxYears: c.maxYears,
      isIntern: c.isIntern,
      ...(salary ? { salaryMin: salary.minLpa, salaryMax: salary.maxLpa } : {}),
      workMode: c.workMode,
      visa: c.visa || undefined,
      isRepost: repostIds.has(`${company.ats}:${company.token}:${job.externalId}`) || undefined,
    });
  }

  matches.sort((a, b) => a.company.localeCompare(b.company) || a.title.localeCompare(b.title));

  // Large employers post one role as several requisitions — Amazon lists the
  // same job three times under different IDs. They're one application to you,
  // so collapse them. The company name goes through the same normalizer as
  // the title: two tracked entries for one employer that differ only by case
  // or punctuation (the Growe two-boards shape, before canonical renaming)
  // must collapse too. Every original ID still went into `seen`, so the
  // copies are suppressed permanently rather than re-alerting next hour.
  //
  const byRole = new Map<string, Job>();
  for (const job of matches) {
    const key = `${normalizeForDedup(job.company)}|${normalizeForDedup(job.title)}|${normalizeForDedup(job.location)}`;
    const previous = byRole.get(key);
    if (!previous || (job.minYears ?? 99) < (previous.minYears ?? 99)) byRole.set(key, job);
  }
  const deduped = [...byRole.values()];
  const collapsed = matches.length - deduped.length;
  console.log(
    `${deduped.length} match your filters` +
      (collapsed > 0 ? ` (${collapsed} duplicate requisitions collapsed)` : ''),
  );

  if (dropped.length) console.warn(`dropped dead boards: ${dropped.join(', ')}`);

  // A dry run must not persist state, or the next real run would treat every
  // one of these postings as already-seen and stay silent.
  currentStage = 'persist';
  if (!dryRun && !testEmail) {
    await saveCompanies(updatedCompanies);
    await saveBoardState(nextBoardState);
    const prunedCount = await saveSeen(seen);
    if (prunedCount) console.log(`pruned ${prunedCount} expired IDs`);
    await saveOutageState(outageStateFrom(suspectedOutage));
    await saveHostHistory(hostHistory);
    await saveReposts(reposts);
    await saveBoardVolumes(boardVolumes);
    await saveVolumeDrops(volumeDropStateFrom(volumeDrops));
    await saveMultiLocations(multiLocations);
  }

  await mkdir('out', { recursive: true });
  await writeFile('out/matches.json', `${JSON.stringify(deduped, null, 2)}\n`, 'utf8');

  if (!dryRun && !testEmail) {
    const catalog = await updateCatalog({ fresh: deduped, liveIds, polledBoards, now: nowIso });
    console.log(
      `catalog: ${catalog.open} open, ${catalog.closed} newly closed, ` +
        `${catalog.reopened} reopened, ${catalog.pruned} pruned, ` +
        `${catalog.bumped} date-bumped`,
    );
  }

  // "New" means new to this tracker, not newly posted — a company that was
  // just added, or a board recovering after days of errors, makes its entire
  // current listing look "new" even if much of it is months old, and there is
  // no early-mover edge left on a role that's been open 111 days. But the
  // catalogue above is the ONLY other place a match lives, and nothing reads
  // it unless the web UI is deployed — so demoting a stale match out of the
  // urgent section is fine, dropping it from the email entirely is not. It
  // still ships, in its own low-key "backlog" section (see email.ts).
  const freshForEmail = deduped.filter((job) => isFreshEnough(job.postedAt));
  const staleForEmail = deduped.filter((job) => !isFreshEnough(job.postedAt));
  if (staleForEmail.length > 0) {
    console.log(`${staleForEmail.length} matches are 21+ days old — shown as backlog, not urgent`);
  }

  const bootstrap = process.env.HUNT_BOOTSTRAP_RUN === '1';
  const smoke = process.env.DRY_RUN_EMAIL === '1';
  const wroteEmail = deduped.length > 0 && !dryRun && (smoke || (!bootstrap && (!coldStart || testEmail)));

  /**
   * Ramping employers come from the catalogue as it stood BEFORE this run's
   * update — the aggregate view lags one run by design and costs no extra
   * state. Only read when an email will actually be written.
   */
  let ramping: Awaited<ReturnType<typeof rampingCompanies>> = [];
  if (wroteEmail) {
    const previousCatalog = await readJson<CatalogEntry[]>('data/jobs.json', []);
    ramping = rampingCompanies(previousCatalog);
  }
  if (wroteEmail) {
    await writeFile('out/email.html', renderEmail(freshForEmail, staleForEmail, ramping), 'utf8');
  }

  /**
   * `new_count` gates the workflow's email step, and `out/` is gitignored — so
   * it is empty on every fresh runner. Reporting a non-zero count without
   * having written the file points that step at a file that does not exist,
   * which is exactly the "no email arrived even though roles were found" case.
   * The count must therefore track whether the email was actually rendered,
   * not just how many matches were found.
   */
  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    await appendFile(
      output,
      `new_count=${wroteEmail ? deduped.length : 0}\nsubject=${subject(freshForEmail, staleForEmail)}\n` +
        `hour=${new Date().getUTCHours()}\n` +
        `outage_started=${outageDelta.started.join(',')}\n` +
        `outage_recovered=${outageDelta.recovered.join(',')}\n` +
        `volume_dropped=${volumeDelta.started.join(',')}\n` +
        `volume_recovered=${volumeDelta.recovered.join(',')}\n`,
    );
  }
  currentStage = 'receipt';
  clearInterval(memoryTimer);
  sampleMemory();
  const receipt = {
    status: 'completed', commit: process.env.GITHUB_SHA ?? 'local',
    runId: process.env.GITHUB_RUN_ID ?? 'local', attempt: process.env.GITHUB_RUN_ATTEMPT ?? 'local',
    boardsSelected: selection.polling.length, boardsPolled: results.length, boardsDeferred: deferred,
    circuitOpenAts: circuit.openLanes().join(','),
    boardsSucceeded: results.filter(r => !r.error).length,
    boardsFailed: results.filter(r => r.error).length,
    hotSelected: selection.hot, coldSelected: selection.cold, pinnedSelected: selection.pinned,
    hotPolled: results.filter(r=>selection.hotKeys.has(boardKey(r.company))).length,
    coldPolled: results.filter(r=>selection.coldKeys.has(boardKey(r.company))).length,
    pinnedPolled: results.filter(r=>selection.pinnedKeys.has(boardKey(r.company))).length,
    rawPostings: totalSeen, screened, matches: deduped.length,
    freshMatches: freshForEmail.length, emailCount: wroteEmail ? deduped.length : 0,
    sampledPeakHeapMB: Math.ceil(peakHeap / 1048576), sampledPeakRssMB: Math.ceil(peakRss / 1048576),
    peakRssMB: Math.ceil(process.resourceUsage().maxRSS / 1024),
    durationSec: Math.round((Date.now() - startedAt) / 1000), completedAt: new Date().toISOString(),
    perAts: JSON.stringify(Object.fromEntries([...new Set(results.map(r=>r.company.ats))].map(ats=>{const rows=results.filter(r=>r.company.ats===ats);return [ats,{success:rows.filter(r=>!r.error).length,blocked:rows.filter(r=>blockedForBackoff(r.blockKind,r.error)).length,errors:rows.filter(r=>!!r.error).length}];}))),
  };
  if (receipt.boardsPolled === 0 || receipt.boardsSucceeded === 0) throw new Error('No successful board polls');
  await writeFile('out/hunt-receipt.json.tmp', JSON.stringify(receipt, null, 2));
  await rename('out/hunt-receipt.json.tmp', 'out/hunt-receipt.json');
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, '### Hunt receipt\n\n' + Object.entries(receipt).map(([key, value]) => '| ' + key + ' | ' + value + ' |').join('\n').replace(/^/, '| Metric | Value |\n|---|---|\n') + '\n');
  huntCompleted = true;
}

export class PerDomainRateLimiter {
  private domains = new Map<string, { lastRequest: number; cooldownMs: number; errorCount: number }>();
  private defaultCooldownMs: number;

  constructor(defaultCooldownMs = 1000) {
    this.defaultCooldownMs = defaultCooldownMs;
  }

  canRequest(domain: string): boolean {
    const entry = this.domains.get(domain);
    if (!entry) return true;
    return Date.now() - entry.lastRequest >= entry.cooldownMs;
  }

  recordRequest(domain: string): void {
    const entry = this.domains.get(domain) || { lastRequest: 0, cooldownMs: this.defaultCooldownMs, errorCount: 0 };
    entry.lastRequest = Date.now();
    this.domains.set(domain, entry);
  }

  penalize(domain: string, retryAfterSecondsOrMultiplier: number = 60): void {
    const entry = this.domains.get(domain) || { lastRequest: Date.now(), cooldownMs: this.defaultCooldownMs, errorCount: 0 };
    entry.errorCount++;
    if (retryAfterSecondsOrMultiplier <= 10) {
      entry.cooldownMs = Math.min(entry.cooldownMs * retryAfterSecondsOrMultiplier, 60_000);
    } else {
      entry.cooldownMs = Math.min(retryAfterSecondsOrMultiplier * 1000, 300_000);
    }
    entry.lastRequest = Date.now();
    this.domains.set(domain, entry);
  }

  getCooldown(domain: string): number {
    const entry = this.domains.get(domain);
    if (!entry) return 0;
    const remaining = entry.cooldownMs - (Date.now() - entry.lastRequest);
    return Math.max(0, remaining);
  }

  reset(domain: string): void {
    this.domains.delete(domain);
  }
}

const isDirectCliExecution =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectCliExecution) {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 16)) throw new Error('Hunt requires Node >=22.16');
  process.on('beforeExit', () => {
    if (!huntCompleted) {
      console.error('FATAL: event loop drained prematurely at stage=' + currentStage);
      process.exitCode = 1;
    }
  });
  process.on('unhandledRejection', (reason) => {
    console.error('FATAL: unhandled rejection at stage=' + currentStage, reason);
    process.exit(1);
  });
  main().catch((error) => {
    console.error('FATAL at stage=' + currentStage, error);
    process.exit(1);
  });
}

