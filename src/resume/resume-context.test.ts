import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Page } from 'patchright';
import { buildTailoredResumePair } from './deterministic-builder.js';
import type { CandidateExtendedProfile } from '../autoapply/types.js';

test('setup resume reuses its application context and preserves it after success and abort', { timeout: 90000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'resume-context-'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext();
  const application = await context.newPage();
  const profile = {
    personal: { firstName: 'Shivam', lastName: 'Mahajan', email: 'fixture@example.test' },
    professional: {}, experience: [], education: [], workAuthorization: {}, eeo: {},
  } as unknown as CandidateExtendedProfile;
  const job = { title: 'Backend Engineer', description: 'TypeScript, Node.js, distributed systems', company: 'TestCo' };
  const launch = mock.method(chromium, 'launch', async () => { throw new Error('Resume must reuse the existing context'); });
  let createPage: ReturnType<typeof mock.method> | undefined;
  try {
    await application.setContent('<title>Application remains usable</title>');
    const artifacts = await buildTailoredResumePair(job, profile, root, { context });
    const pdf = readFileSync(artifacts.pdfPath);
    const docx = readFileSync(artifacts.docxPath);
    assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
    assert.ok(docx.length > 1000);
    assert.deepEqual(context.pages(), [application], 'only the temporary rendering page closes');
    assert.equal(await application.title(), 'Application remains usable');

    const controller = new AbortController();
    const newPage = context.newPage.bind(context);
    let temporary: Page | undefined;
    createPage = mock.method(context, 'newPage', async () => {
      temporary = await newPage();
      controller.abort();
      return temporary;
    });
    await assert.rejects(buildTailoredResumePair(job, profile, root, { context, signal: controller.signal }), /aborted/);
    assert.equal(temporary?.isClosed(), true);
    assert.deepEqual(readFileSync(artifacts.pdfPath), pdf);
    assert.deepEqual(readFileSync(artifacts.docxPath), docx);
    assert.equal(await application.title(), 'Application remains usable');
    assert.equal(launch.mock.calls.length, 0, 'neither render launches another browser');
    createPage.mock.restore();
    createPage = undefined;
    const probe = await context.newPage();
    await probe.setContent('<title>Context still open</title>');
    assert.equal(await probe.title(), 'Context still open');
    await probe.close();
  } finally {
    createPage?.mock.restore();
    launch.mock.restore();
    await browser.close();
    rmSync(root, { recursive: true, force: true });
  }
});
