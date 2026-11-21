import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AutoApplyRunner } from './runner.js';

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

for (const withPid of [true, false]) test(`owned browser is terminated after both graceful closes hang (CDP PID: ${withPid})`, { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const runner = new AutoApplyRunner();
  await runner.initBrowser(true);
  const state = runner as any;
  const owned = state.ownedBrowserProcess;
  assert.ok(owned?.pid > 0, 'supported browser CDP records an owned browser PID');
  const browser = state.browser;
  const originalClose = browser.close.bind(browser);
  try {
    if (!withPid) state.ownedBrowserProcess = { token: owned.token };
    state.context.close = () => new Promise(() => {});
    browser.close = () => new Promise(() => {});
    const started = Date.now();
    await runner.close(20);
    assert.equal(alive(owned.pid), false);
    assert.ok(Date.now() - started < 10000, 'cleanup remains bounded');
    await runner.close(20);
  } finally { await originalClose().catch(() => {}); }
});

test('closing an isolated application preserves its shared parent browser', { timeout: 30000 }, async () => {
  const parent = new AutoApplyRunner();
  await parent.initBrowser(true);
  try {
    const browser = (parent as any).browser;
    const child = await parent.forkApplicationContext();
    await child.forceKillBrowser();
    assert.equal(browser.isConnected(), true);
    const probe = await browser.newPage();
    await probe.setContent('<title>Parent remains usable</title>');
    assert.equal(await probe.title(), 'Parent remains usable');
    await probe.close();
  } finally { await parent.close(); }
});

test('mismatched launch token cannot terminate a browser', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const runner = new AutoApplyRunner();
  await runner.initBrowser(true);
  const state = runner as any;
  const owned = state.ownedBrowserProcess;
  const browser = state.browser;
  const originalClose = browser.close.bind(browser);
  try {
    state.ownedBrowserProcess = { ...owned, token: 'wrong-owner-token' };
    state.context.close = () => new Promise(() => {});
    browser.close = () => new Promise(() => {});
    await runner.close(20);
    assert.equal(alive(owned.pid), true, 'ownership mismatch must fail closed');
  } finally { await originalClose().catch(() => {}); }
});
