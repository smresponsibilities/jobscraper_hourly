import path from 'node:path';
import { test as base, expect } from 'playwright/test';
import { startFixtureServer } from './fixture-server.js';

type WorkerFixtures = {
  fixtureBaseUrl: string;
  warmBrowser: void;
};

type TestFixtures = {
  loadWorkdayFixture: (fixtureName: string, query?: string) => Promise<void>;
  loadFixture: (relativePath: string, query?: string) => Promise<void>;
  autoDiagnostics: void;
};

export const test = base.extend<TestFixtures, WorkerFixtures>({
  fixtureBaseUrl: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const server = await startFixtureServer(path.resolve(process.cwd(), 'tests/fixtures'));
      await use(server.baseUrl);
      await server.close();
    },
    { scope: 'worker' },
  ],

  warmBrowser: [
    async ({ browser }, use) => {
      const ctx = await browser.newContext();
      await ctx.newPage();
      await ctx.close();
      await use();
    },
    { scope: 'worker', auto: true, timeout: 90_000 },
  ],

  loadWorkdayFixture: async ({ page, fixtureBaseUrl }, use) => {
    // Hard network fence: block any accidental third-party call so tests stay 100% deterministic
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(fixtureBaseUrl) || url.startsWith('data:') || url.startsWith('about:')) {
        return route.continue();
      }
      return route.abort('blockedbyclient');
    });

    await use(async (fixtureName: string, query = '') => {
      const qs = query ? (query.startsWith('?') ? query : `?${query}`) : '';
      await page.goto(`${fixtureBaseUrl}/workday/${fixtureName}${qs}`, {
        waitUntil: 'domcontentloaded',
      });
    });
  },

  loadFixture: async ({ page, fixtureBaseUrl }, use) => {
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(fixtureBaseUrl) || url.startsWith('data:') || url.startsWith('about:')) {
        return route.continue();
      }
      return route.abort('blockedbyclient');
    });

    await use(async (relativePath: string, query = '') => {
      const qs = query ? (query.startsWith('?') ? query : `?${query}`) : '';
      const cleanRel = relativePath.replace(/^\/+/, '');
      await page.goto(`${fixtureBaseUrl}/${cleanRel}${qs}`, {
        waitUntil: 'domcontentloaded',
      });
    });
  },

  autoDiagnostics: [
    async ({ page }, use, testInfo) => {
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];

      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await use();

      // Teardown runs even on test failure: attach structured DOM & error snapshot to HTML report
      if (testInfo.status !== testInfo.expectedStatus) {
        const domInventory = await page
          .evaluate(() => ({
            url: location.href,
            title: document.title,
            formFields: Array.from(document.querySelectorAll('[data-automation-id^="formField-"]')).map(
              (el) => el.getAttribute('data-automation-id')
            ),
            controls: Array.from(document.querySelectorAll('input, select, textarea, [role="spinbutton"]')).map(
              (el) => ({
                tag: el.tagName.toLowerCase(),
                type: el.getAttribute('type'),
                name: el.getAttribute('name'),
                id: el.id,
                role: el.getAttribute('role'),
                value: (el as HTMLInputElement).value ?? el.getAttribute('aria-valuenow'),
              })
            ),
          }))
          .catch(() => ({ error: 'page-closed' }));

        await testInfo.attach('failure-diagnostics.json', {
          body: Buffer.from(JSON.stringify({ consoleErrors, pageErrors, domInventory }, null, 2)),
          contentType: 'application/json',
        });
      }
    },
    { auto: true },
  ],
});

export { expect };
