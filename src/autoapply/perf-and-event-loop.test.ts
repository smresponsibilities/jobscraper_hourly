import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { chromium, type BrowserContext, type Route, type Request } from 'patchright';
import {
  computeRecommendedLanes,
  evaluateSystemHealthAndAdaptiveLanes,
  evaluateSystemHealthAndAdaptiveLanesAsync,
  ContinuousRamAndHealthWatchdog,
  sampleChromeProcessesAsync,
  sampleChromeProcessesSync,
  reapZombieChromeProcesses,
  reapZombieChromeProcessesAsync,
} from './health-and-ram-watchdog.js';
import {
  installRamDietRouteFilter,
  getRecommendedLaneConcurrency,
} from './ram-and-pacing.js';
import { AutoApplyRunner } from './runner.js';

test('Event loop latency: 99th percentile delay stays <50 ms during watchdog checks', async () => {
  // Warm up module resolution and process pipes
  await evaluateSystemHealthAndAdaptiveLanesAsync(false);
  await sampleChromeProcessesAsync();
  await new Promise(resolve => setTimeout(resolve, 50));

  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();

  // Run multiple synchronous and asynchronous watchdog evaluation passes
  for (let i = 0; i < 5; i++) {
    evaluateSystemHealthAndAdaptiveLanes(false);
    computeRecommendedLanes(0.5, 96, 0, false);
    computeRecommendedLanes(2.5, 65, 0, true);
    computeRecommendedLanes(4.0, 40, 0, true);
    getRecommendedLaneConcurrency(4, false);
    getRecommendedLaneConcurrency(4, true);
  }

  // Also verify async watchdog checks run without blocking
  await evaluateSystemHealthAndAdaptiveLanesAsync(false);
  await sampleChromeProcessesAsync();

  // Give event loop a short tick
  await new Promise(resolve => setTimeout(resolve, 30));

  histogram.disable();
  const p99Ms = histogram.percentile(99) / 1e6;
  console.log(`[PERF TEST] Watchdog event loop latency p99: ${p99Ms.toFixed(3)} ms (threshold: < 50 ms)`);

  assert.ok(
    p99Ms < 50,
    `Event loop 99th percentile delay must stay < 50 ms during watchdog checks, got ${p99Ms.toFixed(3)} ms`
  );
});

test('ContinuousRamAndHealthWatchdog starts and stops without event loop starvation', async () => {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();

  const watchdog = new ContinuousRamAndHealthWatchdog(100);
  watchdog.start();

  await new Promise(resolve => setTimeout(resolve, 150));

  const snapshot = watchdog.getSnapshot();
  assert.ok(snapshot.timestamp, 'Snapshot must have valid timestamp');
  assert.ok(typeof snapshot.freeRamGb === 'number');

  watchdog.stop();
  histogram.disable();

  const p99Ms = histogram.percentile(99) / 1e6;
  console.log(`[PERF TEST] Continuous watchdog p99: ${p99Ms.toFixed(3)} ms`);
  assert.ok(p99Ms < 50, `Continuous watchdog p99 must be < 50 ms, got ${p99Ms.toFixed(3)} ms`);
});

test('Watchdog lane guardrails: daytime mode strictly clamped to 1 lane', () => {
  // Daytime mode (sleepModeOverride = false)
  const lowRam = computeRecommendedLanes(0.5, 96, 0, false);
  assert.equal(lowRam.recommendedLaneCount, 1);
  assert.equal(lowRam.healthStatus, 'CRITICAL_RAM_RECOVERY');

  const normalRam = computeRecommendedLanes(2.5, 60, 0, false);
  assert.equal(normalRam.recommendedLaneCount, 1);
  assert.equal(normalRam.healthStatus, 'NORMAL');

  const highRam = computeRecommendedLanes(6.0, 30, 0, false);
  assert.equal(highRam.recommendedLaneCount, 1);
  assert.equal(highRam.healthStatus, 'NORMAL');

  assert.equal(getRecommendedLaneConcurrency(4, false), 1);
});

test('Watchdog lane guardrails: overnight sleep mode thresholds and hard ceiling = 3 lanes', () => {
  // Overnight sleep mode (sleepModeOverride = true)
  // Emergency floor: Free RAM < 0.8 GB -> 1 lane, CRITICAL_RAM_RECOVERY
  const critical = computeRecommendedLanes(0.7, 90, 0, true);
  assert.equal(critical.recommendedLaneCount, 1);
  assert.equal(critical.healthStatus, 'CRITICAL_RAM_RECOVERY');

  // Low RAM: Free RAM < 1.8 GB -> 1 lane, THROTTLE_DOWN_LOW_RAM
  const low = computeRecommendedLanes(1.4, 75, 0, true);
  assert.equal(low.recommendedLaneCount, 1);
  assert.equal(low.healthStatus, 'THROTTLE_DOWN_LOW_RAM');

  // Normal: 1.8 - 3.5 GB free -> max 2 lanes
  const lowerNormal = computeRecommendedLanes(1.8, 70, 0, true);
  assert.equal(lowerNormal.recommendedLaneCount, 2);
  assert.equal(lowerNormal.healthStatus, 'NORMAL');

  const upperNormal = computeRecommendedLanes(3.5, 55, 0, true);
  assert.equal(upperNormal.recommendedLaneCount, 2);
  assert.equal(upperNormal.healthStatus, 'NORMAL');

  // Optimal: > 3.5 GB free -> max 3 lanes
  const optimal = computeRecommendedLanes(4.0, 45, 0, true);
  assert.equal(optimal.recommendedLaneCount, 3);
  assert.equal(optimal.healthStatus, 'OPTIMAL_SCALE_UP');

  // Hard ceiling = 3 lanes even on huge systems
  const huge = computeRecommendedLanes(32.0, 10, 0, true);
  assert.equal(huge.recommendedLaneCount, 3);
  assert.equal(huge.healthStatus, 'OPTIMAL_SCALE_UP');

  // Concurrency helper matches guardrails
  assert.equal(getRecommendedLaneConcurrency(4, true, 4.0), 3); // Capped at 3, never 4
  assert.equal(getRecommendedLaneConcurrency(4, true, 2.5), 2); // 1.8 - 3.5 GB -> 2 lanes
  assert.equal(getRecommendedLaneConcurrency(4, true, 1.2), 1); // < 1.8 GB -> 1 lane
  assert.equal(getRecommendedLaneConcurrency(4, true, 0.5), 1); // < 0.8 GB -> 1 lane
});

test('Playwright context isolation: browser instance reuse across jobs', { timeout: 35000 }, async () => {
  // Launch single shared browser instance
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  assert.ok(browser.isConnected(), 'Browser must be connected');

  try {
    // Job 1 runner attached to shared browser
    const runner1 = new AutoApplyRunner({ browser });
    await runner1.initBrowser(true);

    const context1 = runner1.getBrowserContext();
    assert.ok(context1, 'Job 1 must have its own isolated context');

    // Job 1 runs work in its isolated context
    const page1 = context1.pages()[0] || await context1.newPage();
    await page1.setContent('<html><body><h1>Job 1 Application</h1></body></html>');
    assert.equal(await page1.textContent('h1'), 'Job 1 Application');

    // Close job 1: only context1 closes; shared browser stays alive!
    await runner1.close();
    assert.equal(browser.isConnected(), true, 'Shared browser must remain connected after job 1 finishes');

    // Job 2 runner attached to same shared browser
    const runner2 = new AutoApplyRunner({ browser });
    await runner2.initBrowser(true);

    const context2 = runner2.getBrowserContext();
    assert.ok(context2, 'Job 2 must have its own isolated context');
    assert.notEqual(context1, context2, 'Contexts between jobs must be completely isolated');

    // Job 2 runs work in its isolated context
    const page2 = context2.pages()[0] || await context2.newPage();
    await page2.setContent('<html><body><h1>Job 2 Application</h1></body></html>');
    assert.equal(await page2.textContent('h1'), 'Job 2 Application');

    // Close job 2: shared browser still stays alive!
    await runner2.close();
    assert.equal(browser.isConnected(), true, 'Shared browser must remain connected after job 2 finishes');
  } finally {
    await browser.close();
  }
});

test('installRamDietRouteFilter: blocks trackers, media, fonts, and heavy images while preserving ATS', async () => {
  // Mock Playwright BrowserContext route handler
  type RouteHandler = (route: Route) => void | Promise<void>;
  let registeredHandler: RouteHandler | null = null;

  const mockContext = {
    route: async (_pattern: string, handler: RouteHandler) => {
      registeredHandler = handler;
    },
  } as unknown as BrowserContext;

  await installRamDietRouteFilter(mockContext);
  assert.ok(registeredHandler, 'Route handler must be registered');

  const testCases: Array<{
    url: string;
    resourceType: string;
    expectedAction: 'continue' | 'abort';
    desc: string;
  }> = [
    // Trackers
    { url: 'https://browser-intake-datadoghq.com/api/v2/rum', resourceType: 'xhr', expectedAction: 'abort', desc: 'Datadog RUM' },
    { url: 'https://sentry.io/api/123/envelope/', resourceType: 'fetch', expectedAction: 'abort', desc: 'Sentry' },
    { url: 'https://securepubads.g.doubleclick.net/gampad/ads', resourceType: 'script', expectedAction: 'abort', desc: 'DoubleClick' },
    { url: 'https://www.google-analytics.com/g/collect', resourceType: 'xhr', expectedAction: 'abort', desc: 'Google Analytics' },
    { url: 'https://static.hotjar.com/c/hotjar-123.js', resourceType: 'script', expectedAction: 'abort', desc: 'Hotjar' },

    // Heavy media & fonts
    { url: 'https://cdn.example.com/video/hero.mp4', resourceType: 'media', expectedAction: 'abort', desc: 'Video media' },
    { url: 'https://fonts.example.com/webfont.woff2', resourceType: 'font', expectedAction: 'abort', desc: 'Custom web font' },
    { url: 'https://company.example.com/assets/banner.gif', resourceType: 'image', expectedAction: 'abort', desc: 'Large gif image' },
    { url: 'https://marketing.example.com/promo.png', resourceType: 'image', expectedAction: 'abort', desc: 'Marketing image on non-ATS' },

    // Protected ATS & security domains
    { url: 'https://job-boards.greenhouse.io/embed/job_app?for=test', resourceType: 'document', expectedAction: 'continue', desc: 'Greenhouse' },
    { url: 'https://boards.cdn.greenhouse.io/assets/application.js', resourceType: 'script', expectedAction: 'continue', desc: 'Greenhouse script' },
    { url: 'https://jobs.ashbyhq.com/company/job/application', resourceType: 'document', expectedAction: 'continue', desc: 'Ashby' },
    { url: 'https://jobs.lever.co/company/apply', resourceType: 'document', expectedAction: 'continue', desc: 'Lever' },
    { url: 'https://company.myworkdayjobs.com/en-US/careers/job', resourceType: 'document', expectedAction: 'continue', desc: 'Workday' },
    { url: 'https://challenges.cloudflare.com/turnstile/v0/api.js', resourceType: 'script', expectedAction: 'continue', desc: 'Cloudflare Turnstile' },
    { url: 'https://js.hcaptcha.com/1/api.js', resourceType: 'script', expectedAction: 'continue', desc: 'hCaptcha' },
  ];

  for (const tc of testCases) {
    let actionTaken: 'continue' | 'abort' | null = null;
    const mockRoute = {
      request: () => ({
        url: () => tc.url,
        resourceType: () => tc.resourceType,
      } as unknown as Request),
      continue: () => { actionTaken = 'continue'; },
      abort: () => { actionTaken = 'abort'; },
    } as unknown as Route;

    await (registeredHandler as RouteHandler)(mockRoute);
    assert.equal(
      actionTaken,
      tc.expectedAction,
      `Expected ${tc.expectedAction} for ${tc.desc} (${tc.url}, type: ${tc.resourceType}), got ${actionTaken}`
    );
  }
});
