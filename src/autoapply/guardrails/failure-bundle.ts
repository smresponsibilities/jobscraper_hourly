import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from 'patchright';
import type { StepGuardSnapshot } from './circuit-breaker.js';

export interface FailureBundleMetadata {
  runId: string;
  ats: string;
  reason: string;
  errorMessage: string;
  capturedAt: string;
  url: string;
  stepGuard: StepGuardSnapshot;
}

export class FailureBundleRecorder {
  private tracingActive = false;
  private chunkActive = false;

  constructor(private readonly outRoot = path.resolve(process.cwd(), 'out/failures')) {}

  async startSessionTracing(context: BrowserContext): Promise<void> {
    if (this.tracingActive || !context?.tracing) return;
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    this.tracingActive = true;
  }

  async startStepChunk(context: BrowserContext, title: string): Promise<void> {
    if (!context?.tracing) return;
    if (!this.tracingActive) await this.startSessionTracing(context);
    if (this.chunkActive) {
      await context.tracing.stopChunk(); // Discard clean previous step chunk
    }
    await context.tracing.startChunk({ title });
    this.chunkActive = true;
  }

  async discardStepChunk(context: BrowserContext): Promise<void> {
    if (!this.chunkActive || !context?.tracing) return;
    await context.tracing.stopChunk();
    this.chunkActive = false;
  }

  async dumpFailureBundle(params: {
    runId: string;
    ats: string;
    page: Page;
    context: BrowserContext;
    reason: string;
    error: unknown;
    stepGuard: StepGuardSnapshot;
  }): Promise<string> {
    const safeRunId = params.runId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const bundleDir = path.join(this.outRoot, `${safeRunId}-step${params.stepGuard.stepIndex}`);
    fs.mkdirSync(bundleDir, { recursive: true });

    // 1. Save time-travel Playwright trace chunk (open with: npx playwright show-trace <path>)
    if (this.chunkActive && params.context?.tracing) {
      await params.context.tracing
        .stopChunk({ path: path.join(bundleDir, 'trace.zip') })
        .catch((err) => console.warn('[failure-bundle] stopChunk failed:', err));
      this.chunkActive = false;
    }

    // 2. Full-page screenshot
    await params.page
      .screenshot({ path: path.join(bundleDir, 'screenshot.png'), fullPage: true })
      .catch((err) => console.warn('[failure-bundle] screenshot failed:', err));

    // 3. Structured DOM & validation error snapshot across all frames
    const framesDump = await Promise.all(
      params.page.frames().map(async (frame) => {
        try {
          const data = await frame.evaluate(() => {
            const errors = Array.from(
              document.querySelectorAll('[data-automation-id="errorMessage"], [role="alert"], .error, [aria-invalid="true"]')
            ).map((el) => ({
              tag: el.tagName.toLowerCase(),
              id: el.id || null,
              text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
            }));

            const fields = Array.from(
              document.querySelectorAll('input, select, textarea, [role="spinbutton"], [role="radiogroup"], button[aria-haspopup="listbox"]')
            ).map((el) => {
              const wrapper = el.closest('[data-automation-id^="formField-"]');
              return {
                tag: el.tagName.toLowerCase(),
                type: el.getAttribute('type'),
                name: el.getAttribute('name'),
                id: el.id || null,
                role: el.getAttribute('role'),
                ariaLabel: el.getAttribute('aria-label'),
                parentAutomationId: wrapper?.getAttribute('data-automation-id') ?? null,
                required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
                visible: Boolean((el as HTMLElement).offsetParent),
                value:
                  el instanceof HTMLInputElement && el.type === 'password'
                    ? '<redacted>'
                    : ((el as HTMLInputElement).value ?? el.getAttribute('aria-valuenow') ?? ''),
              };
            });

            return {
              url: location.href,
              header: document.querySelector('[data-automation-id="pageHeader"]')?.textContent?.trim() ?? null,
              validationErrors: errors,
              fieldCount: fields.length,
              fields,
            };
          });
          return { frameName: frame.name(), ...data };
        } catch (err) {
          return { frameName: frame.name(), url: frame.url(), evaluateError: String(err) };
        }
      })
    );

    fs.writeFileSync(
      path.join(bundleDir, 'dom-snapshot.json'),
      JSON.stringify(framesDump, null, 2) + '\n',
      'utf8'
    );

    // 4. Circuit breaker trace & run metadata
    const meta: FailureBundleMetadata = {
      runId: params.runId,
      ats: params.ats,
      reason: params.reason,
      errorMessage: params.error instanceof Error ? params.error.message : String(params.error),
      capturedAt: new Date().toISOString(),
      url: params.page.url(),
      stepGuard: params.stepGuard,
    };

    fs.writeFileSync(
      path.join(bundleDir, 'step-trace.json'),
      JSON.stringify(meta, null, 2) + '\n',
      'utf8'
    );

    return bundleDir;
  }

  async stopSessionTracing(context: BrowserContext): Promise<void> {
    if (!this.tracingActive || !context?.tracing) return;
    await context.tracing.stop().catch((err) => console.warn('[failure-bundle] tracing.stop failed:', err));
    this.tracingActive = false;
    this.chunkActive = false;
  }
}
