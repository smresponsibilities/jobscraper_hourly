import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'patchright';
import { ActiveJobRegistry, reapZombieChromeProcesses } from './health-and-ram-watchdog.js';

test('Windows telemetry counts active Chrome without reaping it', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  ActiveJobRegistry.add('memory-fixture');
  try {
    const stats = reapZombieChromeProcesses(0, true);
    assert.ok(stats.remainingChromeCount > 0);
    assert.ok(stats.chromeWorkingSetMb > 0);
    assert.equal(stats.reapedCount, 0);
    assert.equal(await page.evaluate(() => 1 + 1), 2);
  } finally { ActiveJobRegistry.delete('memory-fixture'); await browser.close(); }
});
