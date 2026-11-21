import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LOW_RAM_CHROMIUM_ARGS } from './runner.js';
import {
  evaluateSystemHealthAndAdaptiveLanes,
  ContinuousRamAndHealthWatchdog,
  reapZombieChromeProcesses,
  scrubBrowserCachesAndTempDirs,
  computeRecommendedLanes,
} from './health-and-ram-watchdog.js';

test('GEN-311: LOW_RAM_CHROMIUM_ARGS caps memory and processes', () => {
  assert.ok(LOW_RAM_CHROMIUM_ARGS.includes('--renderer-process-limit=2'), 'must limit renderer processes');
  assert.ok(LOW_RAM_CHROMIUM_ARGS.includes('--js-flags=--max-old-space-size=384'), 'must cap V8 old space to 384MB');
  assert.ok(LOW_RAM_CHROMIUM_ARGS.includes('--disable-gpu'), 'must disable GPU');
  assert.ok(LOW_RAM_CHROMIUM_ARGS.includes('--headless=new'), 'must default to new headless');
  assert.ok(LOW_RAM_CHROMIUM_ARGS.includes('--aggressive-cache-discard'), 'must discard cache aggressively');
});

test('GEN-312: evaluateSystemHealthAndAdaptiveLanes returns valid snapshot and writes state file', () => {
  const snapshot = evaluateSystemHealthAndAdaptiveLanes(false);
  assert.ok(snapshot.totalRamGb > 0, 'totalRamGb should be > 0');
  assert.ok(snapshot.freeRamGb >= 0, 'freeRamGb should be >= 0');
  assert.ok(snapshot.usedRamPct >= 0 && snapshot.usedRamPct <= 100, 'usedRamPct should be between 0 and 100');
  assert.ok(snapshot.recommendedLaneCount >= 1 && snapshot.recommendedLaneCount <= 6, 'recommendedLaneCount between 1 and 6');
  assert.ok(['OPTIMAL_SCALE_UP', 'NORMAL', 'THROTTLE_DOWN_LOW_RAM', 'CRITICAL_RAM_RECOVERY'].includes(snapshot.healthStatus));

  const jsonPath = path.resolve('state/autoapply/ram-health.json');
  assert.ok(fs.existsSync(jsonPath), 'state/autoapply/ram-health.json must exist');
  const diskData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(diskData.totalRamGb, snapshot.totalRamGb);
});

test('GEN-313: ContinuousRamAndHealthWatchdog lifecycle and adaptive methods', () => {
  const watchdog = new ContinuousRamAndHealthWatchdog(60_000);
  watchdog.start();
  const lanes = watchdog.getRecommendedLanes();
  assert.ok(lanes >= 1 && lanes <= 6, 'lanes must be between 1 and 6');

  const snap = watchdog.getSnapshot();
  assert.ok(snap.timestamp, 'snapshot must have timestamp');

  // Verify inter-chunk cleanup does not throw
  const cleanedSnap = watchdog.performInterChunkFullCleanup();
  assert.ok(cleanedSnap.timestamp, 'cleaned snapshot must have timestamp');
  watchdog.stop();
});

test('GEN-314: ContinuousRamAndHealthWatchdog wired into marathon, drain and scoreboard scripts', () => {
  const marathonSrc = fs.readFileSync('scripts/run-overnight-marathon.ts', 'utf8');
  assert.ok(marathonSrc.includes('ContinuousRamAndHealthWatchdog'), 'marathon must import and use ContinuousRamAndHealthWatchdog');
  assert.ok(marathonSrc.includes('ramWatchdog.getRecommendedLanes()'), 'marathon must check recommended lanes');
  assert.ok(marathonSrc.includes('performInterChunkFullCleanup'), 'marathon must call performInterChunkFullCleanup');

  const drainSrc = fs.readFileSync('scripts/drain-backfill-and-hourly.ts', 'utf8');
  assert.ok(drainSrc.includes('ContinuousRamAndHealthWatchdog'), 'drain must import and use ContinuousRamAndHealthWatchdog');
  assert.ok(drainSrc.includes('ramWatchdog.getRecommendedLanes()'), 'drain must check recommended lanes');
  assert.ok(drainSrc.includes('performInterChunkFullCleanup'), 'drain must call performInterChunkFullCleanup');

  const scoreboardSrc = fs.readFileSync('scripts/watch-live-scoreboard.ts', 'utf8');
  assert.ok(scoreboardSrc.includes('evaluateSystemHealthAndAdaptiveLanes'), 'scoreboard must call evaluateSystemHealthAndAdaptiveLanes');

  const dashboardSrc = fs.readFileSync('scripts/dashboard-server.ts', 'utf8');
  assert.ok(dashboardSrc.includes('/api/ram-health'), 'dashboard must expose /api/ram-health');
});

test('GEN-426: Recalibrated lane thresholds for 7.36 GB host and verify boundary conditions', () => {
  // Daytime mode (sleepMode=false): strictly 1 lane
  const daytime = computeRecommendedLanes(1.17, 85.0, 0, false);
  assert.equal(daytime.recommendedLaneCount, 1, 'Daytime mode must run strict 1 lane');

  // Overnight sleep mode (sleepMode=true) on 7.36 GB host:
  // 1.17 GB free RAM (< 1.8 GB) runs 1 lane in THROTTLE_DOWN_LOW_RAM mode
  const at117Gb = computeRecommendedLanes(1.17, 85.0, 0, true);
  assert.equal(at117Gb.recommendedLaneCount, 1, '1.17 GB free RAM must run 1 lane on 7.36 GB host');
  assert.equal(at117Gb.healthStatus, 'THROTTLE_DOWN_LOW_RAM');

  // CRITICAL_RAM_RECOVERY: emergency floor when freeRamGb < 0.8 OR usedRamPct >= 95
  const critLowRam = computeRecommendedLanes(0.44, 80.0, 0, true);
  assert.equal(critLowRam.recommendedLaneCount, 1);
  assert.equal(critLowRam.healthStatus, 'CRITICAL_RAM_RECOVERY');

  const critHighUsed = computeRecommendedLanes(1.5, 95.0, 0, true);
  assert.equal(critHighUsed.recommendedLaneCount, 1);
  assert.equal(critHighUsed.healthStatus, 'CRITICAL_RAM_RECOVERY');

  // THROTTLE_DOWN_LOW_RAM: when freeRamGb < 1.8
  const throttleLowRam = computeRecommendedLanes(1.4, 80.0, 0, true);
  assert.equal(throttleLowRam.recommendedLaneCount, 1);
  assert.equal(throttleLowRam.healthStatus, 'THROTTLE_DOWN_LOW_RAM');

  // NORMAL: 1.8 GB - 3.2 GB free RAM (up to 3.5 GB) runs 2 lanes
  const normalLower = computeRecommendedLanes(2.0, 70.0, 0, true);
  assert.equal(normalLower.recommendedLaneCount, 2);
  assert.equal(normalLower.healthStatus, 'NORMAL');

  const normalUpper = computeRecommendedLanes(3.2, 60.0, 0, true);
  assert.equal(normalUpper.recommendedLaneCount, 2);
  assert.equal(normalUpper.healthStatus, 'NORMAL');

  // OPTIMAL_SCALE_UP: when freeRamGb > 3.5 GB -> 3 lanes (hard cap = 3; never 4 on 8 GB RAM!)
  const optimal = computeRecommendedLanes(3.8, 50.0, 0, true);
  assert.equal(optimal.recommendedLaneCount, 3);
  assert.equal(optimal.healthStatus, 'OPTIMAL_SCALE_UP');

  // Chrome process overload: remainingChromeCount > 30 throttles to 1 lane
  const throttledByChromeCount = computeRecommendedLanes(2.5, 70.0, 35, true);
  assert.equal(throttledByChromeCount.recommendedLaneCount, 1);
  assert.equal(throttledByChromeCount.healthStatus, 'THROTTLE_DOWN_LOW_RAM');

  // Windows Working-Set trimmer & cache scrubber executes safely without throwing
  const scrubbed = scrubBrowserCachesAndTempDirs();
  assert.ok(typeof scrubbed === 'number' && scrubbed >= 0, 'scrubBrowserCachesAndTempDirs must return non-negative number');
});
