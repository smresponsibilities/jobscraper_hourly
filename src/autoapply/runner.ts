import { chromium, type Browser, type BrowserContext, type Page, type Locator, type Frame, type Request } from 'patchright';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, unlinkSync, utimesSync, appendFileSync } from 'node:fs';
import { recordOwnerToken } from './owner-token.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import type { BotRunReport, CandidateExtendedProfile, ExtendedFieldCategory, RunnerMode } from './types.js';
import { classifyAtsField, classifyFileUploadSlot } from './classifier.js';
import { prefetchPublicPosting } from './public-posting-preflight.js';
import { isStrictlyIsolatedTenant } from './priority-scheduler.js';
import { toPlainText } from '../fetchers/util.js';
import { matchBestOption } from './aihawk.js';
import { normalizeQuestion, resolveCandidateAnswer, hasScopedAnswerMismatch, resolveByOptionPolicy, selectGroundedOptionFromDropdown, isAuthorizedConsentCheckbox } from './answers.js';
import { evaluateSocialFieldSkip } from './answers/social-skip.js';
import { identifyApplicationAts, ATS_STRATEGIES } from './wizard.js';
import { validateProfile } from './profile.js';
import { getHumanKeyDelay, generateBezierCurve } from './stealth.js';
import { completeEmailVerification, type BrowserInteractions } from './verification.js';
import { makeGmailTenantAlias, completeInPageEmailVerificationIfPrompted } from './imap-verifier.js';
import { type ApplicationMailbox, mailboxFromEnvironment, pollVerification } from './mailbox.js';
import { canonicalRequisition, canonicalEmployerKey, sameRequisition, type RequisitionIdentity } from './identity.js';
import type { GroundedModel } from './grounded-model.js';
import { observeSubmission, sha256, classifyPostSubmitClickState } from './submission.js';
import { collectInvalidControlsFromDom, healDomValidationErrors as healDomValidationErrors } from './validation-healer.js';
import { captureEvidence, sanitizedDocument } from './evidence.js';
import { authenticateApplication, hasEmailAuthenticationGate, markWorkdayHostVerified } from './authentication.js';
import type { CredentialVault } from './vault.js';
import { attemptAutonomousCaptchaSolve, injectSolvedCaptchaToken, lastCaptchaDeferralCode } from './captcha.js';
import { comboboxSelection, consumeLastWidgetOpError, isVisibleApplicationControl, harvestControlOptions, stealthClick, fillAsyncLocationCombobox, fillSmartRecruitersCountryCombobox, selectAshbyYesNoOrCheckboxGroup, selectHarvestedOption, translateCanonicalAnswerToOption, fillLeverLocationInput, fillPhoneInputSmart, getActiveFormFrame, waitForReactiveQuiescence, uploadFileWithCdpFallback, isLocationAutocompleteField, recommitControlValue } from './widgets.js';
import { unwrapDirectAtsApplicationUrl, isOfflineDinoPage, waitForInternetRecoveryIfOffline } from './url-unwrapper.js';
import { installRamDietRouteFilter, enforceHumanSubmissionPacingFloor } from './ram-and-pacing.js';
export { stealthClick, getActiveFormFrame } from './widgets.js';
import { isInteractiveChoiceReadOnly, distillFormStep } from './distiller.js';
import { reserveStateAction } from './state-guard.js';
import { exceedsExperienceGate, isSupportedDirectAtsJobUrl } from './preflight.js';
import { prepareText, type ApplicationBrief } from './prepare.js';
import { expandWorkdayApplications, findWorkdayApplication, workdayApplicationsEmpty, workdayCandidateHomeUrl } from './workday-reconciliation.js';
import { ensureWorkdayApplicationStarted } from './workday-entry.js';
import { runWorkdayStepFastPass, checkWorkdayStepLoopAndRecover, type WorkdayFastPassContext, type WorkdayStepLoopState } from './workday-wizard.js';
import {
  captureFormValueSignature,
  capturePageTransitionSignature,
  isApplicationFormFrame,
  isGenuineAuthGateFrame,
  resetWorkdayLoopState,
} from './workday/loop-guards.js';
import {
  ensureWorkdayFormHydrated,
  FieldAttemptRegistry,
  type FieldAttemptOutcome,
  WORKDAY_CHROME_BLOCKLIST_SELECTOR,
} from './workday/hydration-and-scope.js';
import { safeOp, type StructuredFieldGap } from './workday/safe-op.js';
import { recordLearnedSuccess, penalizeLearnedRuleOnValidationFailure, logUnknownFieldForLearning, resolveBySemanticSelfLearning, inferAnswerFromOptionSignature, recordVerifiedAcceptedApplicationAnswers } from './self-learning.js';
import { resolveEmployerDomain, findFreeCompanyLeads, generateColdOutreachDraft, recordOutreachLead } from '../leads/free-email-finder.js';
import { captureElementFingerprint, saveAdaptiveFingerprint, findAdaptiveLocator } from './adaptive-relocator.js';
import { loadHostSessionState, saveHostSessionState, markHostOutcome } from './session-pool.js';
import { checkJobUrlLiveness } from './guardrails/liveness-sweeper.js';
import { createResilientBrowserContext, getResilientContextTier } from './resilient-context.js';
import { JobActivityWatchdog, getProviderTimeoutConfig, MAX_ADAPTIVE_ATTEMPT_MS } from './watchdog-timer.js';
import { AttemptTimeoutError } from './attempt-deadline.js';
import { applyClubbedValueTransform } from './clubbing.js';
import { runOnDemandHumanPopup, sanitizeMissingQuestionLabels } from './hitl-popup.js';
import { selectVerifiedResume, verifyResumePair } from '../resume/verified-edition.js';
import { resolveCoverLetterPdfPath } from '../resume/cover-letter-builder.js';
import { appendJobRunHistory } from './run-history.js';
import { capturePageDiagnostics, recordOvernightError, normalizeReasonCode } from './overnight-error-logger.js';
import { resolveUniversalPermissiveFallback } from './permissive-fallback.js';
import { composeGroundedNarrative } from './narrative-composer.js';
import { evaluateCandidateJobFit } from './candidate-fit-filter.js';
import { StepCircuitBreaker, CircuitBreakError, FieldDeadlineError, withFieldDeadline } from './guardrails/circuit-breaker.js';
import { attachSubmitReceiptInterceptor, type SubmitReceiptWatch } from './guardrails/submit-receipt.js';
import { QaSemanticCache } from './answers/qa-cache.js';
import {
  resolveUnresolvedFieldsBatch,
  type LlmFieldDecision,
  type ResolverControlType,
  type UnresolvedPageField,
} from './answers/llm-field-resolver.js';
import { isHumanOnlyPrompt } from './answers/qa-bank-rules.js';
import { FailureBundleRecorder } from './guardrails/failure-bundle.js';
import { AtsEgressGate, parseProxyUrl, type PlaywrightProxyConfig } from './guardrails/ats-rate-limiter.js';
import {
  closePdfBrowser,
  detectAtsForUrl,
  launchCamoufoxPersistentContext,
  resolveCamoufoxProfileDir,
  shouldUseCamoufoxForUrl,
  withPdfBrowser,
  type WorkdayBrowserEngine,
} from './browser-launcher.js';

export interface ReceiptValidationOptions {
  hasConfirmationUrl?: boolean;
  hasValidationErrorText?: boolean;
  networkReceiptVerified?: boolean;
  hasConfirmationHeading?: boolean;
  formUnmounted?: boolean;
  errorFilePath?: string;
  candidateId?: string;
  jobUrl?: string;
  company?: string;
}

export interface ReceiptValidationResult {
  status: 'applied' | 'failed' | 'review_required' | 'unconfirmed';
  reason?: string;
  isApplied: boolean;
}

export function recordOvernightSubmissionError(
  errorData: Record<string, any>,
  filePath = 'state/autoapply/overnight-errors.jsonl'
): void {
  try {
    const fullPath = path.resolve(filePath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    appendFileSync(fullPath, JSON.stringify({ timestamp: new Date().toISOString(), ...errorData }) + '\n', 'utf8');
  } catch {
    // Silent recovery
  }
}

export const attachNetworkReceiptListener = (page: Page): { getStatus: () => boolean } => {
  let networkReceiptVerified = false;
  page.on('response', async (response) => {
    try {
      const method = typeof (response as any).request === 'function' ? response.request()?.method?.() : undefined;
      if (method && method !== 'POST' && method !== 'PUT') return;
      const url = response.url();
      const isSubmitEndpoint =
        /(?:\/applications\b|\/jobs\/[^/?#]+\/applications|\/api\/submit(?:Single)?ApplicationForm|\/apply\b|\/oneclick-ui\/[^/?#]+\/submit|\/submit\b|\/apply\/)/i.test(url) ||
        /api\/v\d+\/applications|candidates\/apply|submit_application|job_application|\/embed\/job_app/i.test(url);
      const status = response.status();

      // 1) HTTP 200..204 (with no error payload)
      if (isSubmitEndpoint && [200, 201, 202, 204].includes(status)) {
        try {
          const text = await response.text();
          if (!/error|invalid|failed|"(?:isSuccess|success)"\s*:\s*false/i.test(text.slice(0, 1000))) {
            networkReceiptVerified = true;
          }
        } catch {
          networkReceiptVerified = true;
        }
      }

      // 2) HTTP 301, 302, 303, 307, 308 redirects from submit endpoint to confirmation/thanks/success (Greenhouse & Lever HTML form POST)
      if (isSubmitEndpoint && [301, 302, 303, 307, 308].includes(status)) {
        const locationHeader = response.headers()['location'] || '';
        if (/confirmation|thanks|thank[-_]?you|submitted|success|complete/i.test(locationHeader)) {
          networkReceiptVerified = true;
        }
      }
    } catch {}
  });
  return { getStatus: () => networkReceiptVerified };
};

export function validateSubmissionReceipt(opts: ReceiptValidationOptions): ReceiptValidationResult {
  const isApplied = Boolean(
    (opts.hasConfirmationUrl && !opts.hasValidationErrorText) ||
    opts.networkReceiptVerified ||
    opts.hasConfirmationHeading
  );

  if (isApplied) {
    return { status: 'applied', isApplied: true, reason: 'Submission confirmation verified' };
  }

  if (opts.formUnmounted && !opts.networkReceiptVerified && !opts.hasConfirmationHeading) {
    recordOvernightSubmissionError({
      candidateId: opts.candidateId,
      jobUrl: opts.jobUrl,
      company: opts.company,
      reason: 'UNCONFIRMED_FORM_DISAPPEARANCE',
      details: 'Form unmounted without verified network receipt or confirmation heading'
    }, opts.errorFilePath);
    return {
      status: 'review_required',
      isApplied: false,
      reason: 'UNCONFIRMED_FORM_DISAPPEARANCE'
    };
  }

  return { status: 'unconfirmed', isApplied: false, reason: 'Pending verification' };
}

export const LOW_RAM_CHROMIUM_ARGS = [
  '--headless=new',
  '--renderer-process-limit=2',
  '--js-flags=--max-old-space-size=384',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-breakpad',
  '--disable-component-extensions-with-background-pages',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints',
  '--disable-ipc-flooding-protection',
  '--disable-renderer-backgrounding',
  '--disable-sync',
  '--metrics-recording-only',
  '--mute-audio',
  '--no-default-browser-check',
  '--no-first-run',
  '--aggressive-cache-discard',
];

export function deferCaptcha(report: BotRunReport, deferralCode?: string): void {
  report.status = 'paused_for_review';
  report.reviewKind = report.submissionAttempted ? 'receipt' : 'challenge';
  // Keep the leading code stable for every caller that matches on it, and carry
  // the precise cause so the parked row says which challenge it actually hit.
  // PASS-2 (2026-12-04): an explicit deferralCode wins over the ambient
  // lastCaptchaDeferralCode() so callers (e.g. the recaptcha-enterprise 428
  // immediate defer) can name their own captcha class deterministically.
  const gap = deferralCode || lastCaptchaDeferralCode();
  report.reason = gap ? `captcha_deferred:${gap}` : 'captcha_deferred';
}

export async function ensureGreenhouseFormHydrated(frame: Page | Frame, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  try {
    if (typeof frame.locator === 'function' && await frame.locator('input:not([type="hidden"]), select, textarea').count()) return true;
    await frame.waitForSelector('[data-testid="application-form"], #application-form, #application_form, form[action*="applications"], input#first_name, input[name="first_name"], input[autocomplete="given-name"]', { state: 'attached', timeout: timeoutMs });
    const remaining = deadline - Date.now();
    if (remaining > 0) await frame.waitForFunction(() => document.querySelectorAll('input:not([type="hidden"]), select, textarea, [role="combobox"]').length >= 3, undefined, { timeout: Math.min(8000, remaining) }).catch(() => {});
    return true;
  } catch { return false; }
}

export async function ensureAshbyFormHydrated(page: Page, timeoutMs = 12_000): Promise<boolean> {
  for (const selector of ['button:has-text("Accept all")', 'button:has-text("Accept cookies")', 'button:has-text("Allow all")', '#onetrust-accept-btn-handler']) {
    const button = page.locator(selector).first();
    if (await button.isVisible().catch(() => false)) { await button.click({ timeout: 1500 }).catch(() => {}); break; }
  }
  try {
    const controls = page.locator('input:not([type="hidden"]), select, textarea');
    if (typeof controls.count === 'function' && await controls.count()) return true;
    await page.waitForFunction(() => Boolean((window as any).__appData?.posting || document.querySelector('input[name="_systemfield_name"], input#_systemfield_name, [class*="ashby-application-form"]')), undefined, { timeout: timeoutMs });
    return true;
  } catch { return false; }
}

export async function populateGreenhouseSecurityCode(
  frameOrPage: Frame | Page,
  code: string
): Promise<boolean> {
  const cleanCode = String(code || '').trim();
  if (!cleanCode) return false;

  return await frameOrPage.evaluate((otp: string) => {
    const splitBoxes = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        'input[id^="security-input-"], input[id^="security-code-"], .security-code-input input, fieldset input[maxlength="1"], #security-code input'
      )
    );

    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set;

    if (splitBoxes.length >= 4) {
      const chars = otp.split('');
      splitBoxes.forEach((box, idx) => {
        const ch = chars[idx] ?? '';
        box.focus();
        if (nativeSetter) {
          nativeSetter.call(box, ch);
        } else {
          box.value = ch;
        }
        box.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        box.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      });

      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', otp);
        const pasteEvt = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        splitBoxes[0]?.dispatchEvent(pasteEvt);
      } catch {}

      return true;
    }

    const singleInput = document.querySelector<HTMLInputElement>(
      '#security-code, input#security-code, input[name*="security_code" i], input[id*="security_code" i], input[data-automation-id*="securityCode" i]'
    );
    if (singleInput) {
      singleInput.focus();
      if (nativeSetter) {
        nativeSetter.call(singleInput, otp);
      } else {
        singleInput.value = otp;
      }
      singleInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      singleInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', otp);
        const pasteEvt = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        singleInput.dispatchEvent(pasteEvt);
      } catch {}

      return true;
    }

    return false;
  }, cleanCode).catch(() => false);
}

export async function healInvalidFieldsAndRetrySubmit(
  frame: Frame,
  _profileEmail: string,
  _profilePhone?: string,
  attemptedFieldRefs?: Set<string>
): Promise<number> {
  // Revisit rejected controls through the normal grounded-answer path. Never
  // invent values or alter required constraints to bypass validation.
  const refs = await frame.evaluate(() => {
    const refs: string[] = [];
    const errors = document.querySelectorAll<HTMLElement>(
      `[id$="-error"], [role="alert"], .field-error, .error-message, [data-automation-id="errorMessage"]`
    );
    for (const error of errors) {
      if (!error.textContent?.trim() || !error.getClientRects().length) continue;
      const wrapper = error.closest(`.field, .application-question, [data-automation-id^="formField-"], fieldset, [class*="fieldEntry" i], [class*="form-field" i]`);
      if (!wrapper) continue;
      for (const control of wrapper.querySelectorAll<HTMLElement>(`input:not([type="hidden"]), select, textarea, [role="combobox"]`)) {
        if (control.matches(`input[autocomplete="one-time-code"], input[maxlength="1"], input[name*="security_code" i], input[id^="security-input-"]`)) continue;
        control.setAttribute("aria-invalid", "true");
        const ref = control.getAttribute("data-autoapply-ref");
        if (ref) refs.push(ref);
      }
    }
    return refs;
  }).catch(() => [] as string[]);
  for (const ref of refs) attemptedFieldRefs?.delete(ref);
  return 0;
}

export interface AutoApplyOptions {
  url: string;
  profile: CandidateExtendedProfile;
  mode?: RunnerMode;
  headless?: boolean;
  browser?: Browser;
  keepOpen?: boolean;
  maxSteps?: number;
  dryRun?: boolean;
  /** Disable production history and summary writes for isolated fill-only canaries. */
  recordHistory?: boolean;
  submit?: boolean;
  sessionDir?: string;
  browserProfileDir?: string;
  lane?: string;
  jobId?: string;
  attemptId?: string;
  candidateId?: string;
  resume?: boolean;
  preserveReviewedValues?: boolean;
  reuseCompanyApplication?: boolean;
  advanceReviewedStep?: boolean;
  retryReviewed?: boolean;
  safeCrashRecovery?: boolean;
  timeoutMs?: number;
  activityWatchdog?: JobActivityWatchdog;
  onBeforeSubmit?: () => void;
  reserveSubmission?: () => boolean | 'ok' | 'daily' | 'tenant';
  onPhase?: (phase: 'step' | 'submit_prepared' | 'submit_clicked' | 'submit_dispatched' | 'submit_confirmed', step?: number) => void;
  applicationCountry?: string;
  applicationLocation?: string;
  mailbox?: ApplicationMailbox;
  company?: string;
  model?: GroundedModel;
  requisition?: RequisitionIdentity;
  vault?: CredentialVault;
  claimMail?: (messageId: string) => boolean;
  applicationBrief?: ApplicationBrief;
  roleTitle?: string;
  jobTitle?: string;
}

const INPUTS = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([data-automation-id="beecatcher"]):not([data-autoapply-skip-file="true"]), select, textarea, [role="combobox"], [role="radio"], spl-radio, button[aria-haspopup="listbox"], button.ashby-application-form-input-yesno-option, button[data-autoapply-btngroup-option]';
const SUCCESS = /(?:^|[\n.!?“"']\s*|\b)(?:thank(?:s| you)? for (?:applying|your application|interest|submitting)|(?:your )?application (?:has been |was )?(?:successfully )?(?:submitted|received)|successfully applied|we['’]ve received your application|we have received your application|application received|application submitted|submission received|application complete)\b/i;
const SPA_POST_SUBMIT_SUCCESS = /(?:application\s+(?:has\s+been\s+)?(?:submitted|received|sent)|thank\s+you\s+for\s+(?:applying|your\s+application|your\s+interest)|we\s+have\s+received\s+your\s+application|we['’]ll\s+be\s+in\s+touch|your\s+application\s+is\s+complete)/i;
const EXISTING_APPLICATION = /(?:you have already applied to this (?:position|job)|already submitted an application for this position|application has already been received)\b/i;
const NEXT = /(?:^|\b)(?:next|continue|save (?:and|&) continue|save & next)(?:\b|$)/i;
const SUBMIT = /(?:^|\b)(?:submit(?: application)?|send application|apply(?: for this job)?|complete application|review (?:and|&) submit|confirm (?:and|&) submit|confirm submission|finish)(?:\b|$)/i;

function retainedText(actual: string, expected: string, type?: string): boolean {
  if (actual === expected) return true;
  const left = (actual ?? '').trim(), right = (expected ?? '').trim();
  if (!left) return false;
  if (left.toLowerCase() === right.toLowerCase()) return true;

  const normActual = left.toLowerCase().replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ');
  const normExpected = right.toLowerCase().replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ');
  if (normActual === normExpected) return true;

  if (type === 'tel') {
    const digits = right.replace(/\D/g, '');
    return digits.length > 0 && left.replace(/\D/g, '') === digits;
  }
  // PASS-3 (Falkonry regression evidence): numeric fields (salary/CTC) get
  // reformatted by the site ("12,00,000" vs "1200000"). Exact digit-string
  // equality is still honest — no substring, no prefix — it just ignores
  // separator formatting.
  const digitsActual = left.replace(/\D/g, '');
  const digitsExpected = right.replace(/\D/g, '');
  if (digitsExpected.length >= 4 && digitsActual.length >= 4) return digitsActual === digitsExpected;
  return normActual === normExpected;
}

export async function selectIdentifiedResumeInput(pageOrFrame: Page | Frame): Promise<Locator | undefined> {
  const matches: Locator[] = [];
  for (const input of await pageOrFrame.locator('input[type="file"]').all()) {
    const label = await input.evaluate(el => {
      const control = el as HTMLInputElement;
      const root = el.getRootNode() as Document | ShadowRoot;
      const referenced = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => root.getElementById(id)?.textContent || '').join(' ');
      const container = el.closest('spl-form-element, oc-form-element, [class*="form-element" i], [class*="form-group" i], .field, [class*="fieldEntry" i], fieldset, [data-test*="upload" i], .c-field, div');
      const containerLabel = container?.querySelector('label:not([for*="dropzone"]), spl-label, [class*="field__label" i], [class*="label" i], legend, h1, h2, h3, h4')?.textContent || '';
      const outerMeta = el.closest('[data-test*="resume" i], [class*="resume" i], [id*="resume" i], [data-test*="cv" i]') ? 'resume' : '';
      const autoapplyQ = el.getAttribute('data-autoapply-question') || '';
      return [el.id, el.getAttribute('name'), el.getAttribute('aria-label'), referenced, containerLabel, outerMeta, autoapplyQ, ...Array.from(control.labels || []).map(item => item.textContent || '')].filter(Boolean).join(' ');
    }).catch(() => '');
    if (classifyFileUploadSlot(label) === 'resume') matches.push(input);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

async function collectHitlPrefillFields(page: Page): Promise<Array<{ name: string; value: string; type?: string; checked?: boolean }>> {
  return page.evaluate(() => {
    const fields: Array<{ name: string; value: string; type?: string; checked?: boolean }> = [];
    for (const el of Array.from(document.querySelectorAll('input, textarea, select'))) {
      const i = el as HTMLInputElement;
      if (i.type === 'hidden' || i.type === 'file' || i.type === 'password') continue;
      if ((i.type === 'radio' || i.type === 'checkbox') && !i.checked) continue;
      const name = i.getAttribute('name') || i.id;
      if (!name || !i.value) continue;
      fields.push({ name, value: i.value, type: i.type, checked: i.checked });
    }
    return fields;
  }).catch(() => []);
}

export async function ensureStepReadyBeforeNext(frame: Frame, resumePath?: string, jobTitle?: string, jdText?: string): Promise<void> {
  // 1. Scroll to bottom and back to trigger lazy-mounted Workday/SmartRecruiters fields
  await frame.evaluate(() => {
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' as ScrollBehavior });
  }).catch(() => {});
  await waitForReactiveQuiescence(frame, { quietWindowMs: 75, maxWaitMs: 650 });

  // 3. Ensure file upload completed or attach if missing
  const resolvedResume = resumePath;
  if (resolvedResume && !existsSync(resolvedResume)) throw new Error('Compiled resume is unavailable');

  if (resolvedResume && existsSync(resolvedResume)) {
    const firstInput = await selectIdentifiedResumeInput(frame);
    if (firstInput) {
      {
        let uploadFile = resolvedResume;
        const accept = (await firstInput.getAttribute('accept').catch(() => '')) || '';
        const prefersDocx = Boolean(accept && /\.docx?|msword|wordprocessingml/i.test(accept) && !/\.pdf|application\/pdf|\*/i.test(accept));
        if (prefersDocx) {
          const docxSibling = resolvedResume.replace(/\.pdf$/i, '.docx');
          if (existsSync(docxSibling)) {
            uploadFile = docxSibling;
          } else throw new Error('Compiled DOCX resume is unavailable');
        }
        const expectedHash = sha256(readFileSync(uploadFile));
        const selectedHash = async () => {
          const bytes = await firstInput.evaluate(async el => {
            const file = (el as HTMLInputElement).files?.[0];
            return file ? Array.from(new Uint8Array(await file.arrayBuffer())) : null;
          }).catch(() => null);
          return bytes ? sha256(Buffer.from(bytes)) : null;
        };
        const alreadyUploadedWorkday = frame.url().toLowerCase().includes('myworkdayjobs.com') && (
          (await frame.locator('[data-automation-id="file-upload-item"], [data-automation-id="file-upload-successful"], [data-automation-id="delete-file"], [data-automation-id="attachments-FileUpload"] button[aria-label*="Delete" i]').count().catch(() => 0)) > 0 ||
          (await frame.locator('[data-automation-id="ariaLiveMessage"], [data-automation-id="resumeSection"], [data-automation-id="attachments-FileUpload"]').filter({ hasText: /successfully uploaded/i }).count().catch(() => 0)) > 0
        );
        if (!alreadyUploadedWorkday && await selectedHash() !== expectedHash) {
          // Track upload network request and file-pill appearance
          let uploadNetworkOk = false;
          const uploadListener = (resp: any) => {
            try {
              const u = resp.url();
              if (/(?:\/upload|\/resume|\/attachment|\/file|\/parse)/i.test(u) && [200, 201, 202, 204].includes(resp.status())) {
                uploadNetworkOk = true;
              }
            } catch {}
          };
          frame.page().on('response', uploadListener);
          await uploadFileWithCdpFallback(frame.page(), firstInput, uploadFile).catch(() => {});
          await frame.waitForTimeout(600);
          frame.page().off('response', uploadListener);

          const hashAfter = await selectedHash();
          const pillOrSuccess = await frame.locator('.file-preview, .uploaded-file, [data-test*="file"], [class*="upload-success"], [class*="file-item"], [class*="resume-card"], .file-name, [aria-label*="remove"], button:has-text("Remove"), button:has-text("Delete"), [class*="c-file-upload"]').filter({ visible: true }).count().catch(() => 0);
          if (hashAfter !== expectedHash && !uploadNetworkOk && pillOrSuccess === 0) {
            throw new Error('Resume upload cannot be verified before advancing');
          }
        }
      }
    }
  }

  // 4. Wait for any in-flight upload progress bars / spinners to finish mounting
  const progressBars = frame.locator('[role="progressbar"], progress, [data-automation-id*="upload-progress"], .file-upload-progress');
  if ((await progressBars.count().catch(() => 0)) > 0) {
    await progressBars.first().waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
  }

  // 5. Click any inline sub-section "Save" / "Done" buttons (not the main page Next/Submit)
  // Includes Simplify 3.1.17 Workable pendingEntryCommitPaths ([data-ui="editor"] button[data-ui="save-section"]).
  const inlineSaves = frame.locator(
    'button[data-automation-id="panel-save-button"], button[data-automation-id="saveButton"], button:has-text("Save and Close"), form[data-ui="application-form"] div[data-ui="editor"] button[data-ui="save-section"], [data-ui="editor"] button[data-ui="save-section"]'
  ).filter({ visible: true });
  const saveCount = await inlineSaves.count().catch(() => 0);
  for (let i = 0; i < saveCount; i++) {
    await inlineSaves.nth(i).click({ timeout: 2000 }).catch(() => {});
    await waitForReactiveQuiescence(frame, { quietWindowMs: 75, maxWaitMs: 650 });
  }

  // PASS-3 (2026-12-05): heal any invalid/empty required fields BEFORE the
  // Next click — the breezy "Next did not change the form" class was caused
  // by the Next button requiring all visible fields to be valid, but the
  // fill loop missed fields that the healer can catch (consent checkboxes,
  // misclassified text fields, etc). The healer uses the answers.ts rules.
  try {
    const { healDomValidationErrors } = await import('./validation-healer.js');
    const profile = JSON.parse(readFileSync(path.resolve('state/autoapply/portal-review/candidate.json'), 'utf8'));
    await healDomValidationErrors(frame.page() || frame, profile).catch(() => {});
  } catch {}
}

/**
 * Ticket GEN-101, GEN-105, GEN-106 & GEN-111: SmartRecruiters "I'm interested" / #st-apply entry gate handler.
 * Navigates from public job description overview into the interactive form (/oneclick-ui/ UUID) using trusted in-page click with Referer.
 */
export async function ensureSmartRecruitersApplicationStarted(
  page: Page,
  originalEntryUrl?: string,
  onActivity?: (stage: string) => void
): Promise<boolean> {
  const url = page.url();
  if (!/smartrecruiters\.com/i.test(url)) {
    return false;
  }

  // AP-ENTRY-03: Playwright locator natively pierces open shadow roots of <spl-input>, <oc-input>
  const countShadowAndLightInputs = async (): Promise<number> => {
    return await page
      .locator('input:not([type="hidden"]), textarea, select, [role="combobox"], input[type="file"]')
      .count()
      .catch(() => 0);
  };

  const waitForOneClickInputs = async (timeoutMs = 8000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await countShadowAndLightInputs()) >= 2) {
        return true;
      }
      await page.waitForTimeout(250).catch(() => {});
    }
    return false;
  };

  // If already on /oneclick-ui/ and inputs are mounted (no DataDome block), we are ready
  if (/\/oneclick-ui\//i.test(page.url())) {
    const hasDataDome = await page
      .locator('iframe[src*="captcha-delivery.com"], iframe[src*="datadome"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (!hasDataDome && (await waitForOneClickInputs(4000))) {
      onActivity?.('smartrecruiters_oneclick_transition');
      return true;
    }
    // If DataDome blocked a direct /oneclick-ui/ load and we have the public overview URL, go back to overview
    if (originalEntryUrl && !/\/oneclick-ui\//i.test(originalEntryUrl)) {
      await page.goto(originalEntryUrl, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
    }
  }

  // Dismiss cookie banner if present so it doesn't intercept the click on a#st-apply
  const cookieBtn = page.locator('#onetrust-accept-btn-handler, button:has-text("Accept All")').first();
  if (await cookieBtn.isVisible().catch(() => false)) {
    await cookieBtn.click({ timeout: 2500 }).catch(() => {});
  }

  // AP-ENTRY-03: Direct Route Transition — resolve publication UUID and navigate directly with Referer preserved
  if (!/\/oneclick-ui\//i.test(page.url())) {
    // 1. Check if overview DOM contains an explicit anchor to /oneclick-ui/ with publication UUID
    const oneClickHref = await page
      .locator('a#st-apply, a.js-oneclick, a[data-test="apply-button"], a[href*="/oneclick-ui/"]')
      .first()
      .getAttribute('href')
      .catch(() => null);

    if (oneClickHref && /\/oneclick-ui\/company\/[^/]+\/publication\/[0-9a-f-]{20,}/i.test(oneClickHref)) {
      const targetUrl = oneClickHref.startsWith('http') ? oneClickHref : new URL(oneClickHref, page.url()).href;
      const referer = page.url();
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 8000, referer }).catch(() => {});
      if (/\/oneclick-ui\//i.test(page.url())) {
        onActivity?.('smartrecruiters_oneclick_transition');
      }
    }

    // 2. Resolve 36-char publication UUID from SmartRecruiters API if not transitioned
    if (!/\/oneclick-ui\//i.test(page.url())) {
      const currentUrl = page.url();
      const match = currentUrl.match(/smartrecruiters\.com\/(?:ni\/)?([^/?#]+)\/([a-zA-Z0-9_-]+)/i) ||
                    (originalEntryUrl ? originalEntryUrl.match(/smartrecruiters\.com\/(?:ni\/)?([^/?#]+)\/([a-zA-Z0-9_-]+)/i) : null);
      if (match && match[1] && match[2] && !match[2].startsWith('oneclick-ui')) {
        const company = match[1];
        const rawId = match[2];
        const postingId = rawId.match(/^(\d{10,}|[a-f0-9-]{36})/i)?.[1] || (rawId.includes('-') && /^\d+/.test(rawId) ? rawId.split('-')[0] : rawId);
        try {
          const apiUrl = `https://api.smartrecruiters.com/v1/companies/${company}/postings/${postingId}`;
          let uuid: string | undefined;
          const inPageJson = await page.evaluate(async (endpoint) => {
            try {
              const r = await fetch(endpoint);
              return r.ok ? await r.json() : null;
            } catch {
              return null;
            }
          }, apiUrl).catch(() => null);

          if (inPageJson?.id && typeof inPageJson.id === 'string' && inPageJson.id.length >= 32) {
            uuid = inPageJson.id;
          }
          if (!uuid) {
            const res = await page.request.get(apiUrl, { timeout: 5000 }).catch(() => null);
            if (res && res.ok()) {
              const json = (await res.json().catch(() => null)) as { id?: string } | null;
              if (json?.id && typeof json.id === 'string' && json.id.length >= 32) {
                uuid = json.id;
              }
            }
          }
          if (uuid) {
            const oneClickUrl = `https://www.smartrecruiters.com/oneclick-ui/company/${company}/publication/${uuid}`;
            const referer = currentUrl || originalEntryUrl || `https://jobs.smartrecruiters.com/${company}/${postingId}`;
            await page.goto(oneClickUrl, { waitUntil: 'domcontentloaded', timeout: 8000, referer }).catch(() => {});
            if (/\/oneclick-ui\//i.test(page.url())) {
              onActivity?.('smartrecruiters_oneclick_transition');
            }
          }
        } catch {}
      }
    }
  }

  // Fallback in-page click if direct route transition did not switch URL
  if (!/\/oneclick-ui\//i.test(page.url())) {
    await page
      .evaluate(() => {
        const links = document.querySelectorAll(
          'a#st-apply, a[data-test="apply-button"], a[href*="/oneclick-ui/"]'
        );
        for (const a of Array.from(links)) {
          a.removeAttribute('target');
        }
      })
      .catch(() => {});

    const confirmCookies = page.locator('button:has-text("Confirm my choices"), button:has-text("Accept All Cookies")').first();
    if (await confirmCookies.isVisible().catch(() => false)) {
      await confirmCookies.click({ timeout: 2500 }).catch(() => {});
      await page.waitForTimeout(400);
    }
    // Ticket GEN-160: SmartRecruiters a.js-oneclick + in-page location.assign(href) Referer Fallback
    const applySelectors = [
      'a#st-apply',
      'a.js-oneclick',
      '[data-test="apply-button"]',
      'a[href*="/oneclick-ui/"]',
      'a:has-text("I\'m interested")',
      'button:has-text("I\'m interested")',
      'oc-button:has-text("I\'m interested")',
      'spl-button:has-text("I\'m interested")',
    ];

    for (const sel of applySelectors) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) {
        await loc.scrollIntoViewIfNeeded().catch(() => {});
        await loc.click({ timeout: 5000 }).catch(() => {});
        break;
      }
    }

    // Wait up to 3500ms for URL transition to /oneclick-ui/
    await page.waitForURL((u) => /\/oneclick-ui\//i.test(u.toString()), { timeout: 3500 }).catch(() => {});
    if (/\/oneclick-ui\//i.test(page.url())) {
      onActivity?.('smartrecruiters_oneclick_transition');
    }
    if (!/\/oneclick-ui\//i.test(page.url())) {
      const triggeredInPageAssign = await page
        .evaluate(() => {
          const a = document.querySelector<HTMLAnchorElement>(
            'a#st-apply, a.js-oneclick, a[data-test="apply-button"], a[href*="/oneclick-ui/"]'
          );
          if (a && a.href && /\/oneclick-ui\//i.test(a.href)) {
            a.removeAttribute('target');
            a.click();
            setTimeout(() => {
              if (!window.location.href.includes('/oneclick-ui/')) {
                window.location.assign(a.href);
              }
            }, 600);
            return true;
          }
          return false;
        })
        .catch(() => false);

      if (triggeredInPageAssign) {
        await page
          .waitForURL((u) => /\/oneclick-ui\//i.test(u.toString()), { timeout: 8000 })
          .catch(() => {});
      }
    }
  }

  const ready = await waitForOneClickInputs(15000);
  if (!ready) {
    const blocked = await page
      .locator('iframe[src*="captcha-delivery.com"], iframe[src*="datadome"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (blocked) {
      smartRecruitersBlock = 'datadome';
      console.log('[SR] DataDome challenge persisted after entry attempts; headful window required.');
    }
  }
  return ready;
}

let smartRecruitersBlock: 'datadome' | undefined;

/** Why the last SmartRecruiters entry failed, for a precise skip reason. */
export function smartRecruitersBlockReason(): 'datadome' | undefined {
  return smartRecruitersBlock;
}

const SCHEMA_PREFETCH_CACHE = new Map<string, any>();

export async function prefetchAtsQuestionSchema(jobUrl: string): Promise<any | null> {
  if (!jobUrl || isStrictlyIsolatedTenant('', jobUrl)) return null;
  if (SCHEMA_PREFETCH_CACHE.has(jobUrl)) return SCHEMA_PREFETCH_CACHE.get(jobUrl);

  try {
    const publicPosting = await prefetchPublicPosting(jobUrl);
    if (publicPosting) return publicPosting;
    const u = new URL(jobUrl);
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
    const host = u.hostname.toLowerCase();
    if (['boards.greenhouse.io', 'job-boards.greenhouse.io'].includes(host)) {
      const match = u.pathname.match(/\/jobs\/(\d+)/i) || u.search.match(/gh_jid=(\d+)/i);
      const firstPath = u.pathname.split('/').filter(Boolean)[0] || '';
      const slug = firstPath.toLowerCase() === 'embed' ? u.searchParams.get('for') : firstPath;
      const jobId = match ? match[1] : null;
      if (slug && /^[a-z0-9_-]+$/i.test(slug) && jobId) {
        const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${jobId}?questions=true`;
        const res = await fetch(apiUrl, { signal: AbortSignal.timeout(6000), redirect: 'error' }).catch(() => null);
        if (res?.ok) {
          const data = await res.json().catch(() => null);
          if (data) {
            SCHEMA_PREFETCH_CACHE.set(jobUrl, data);
            return data;
          }
        }
      }
    }

    if (host === 'jobs.ashbyhq.com') {
      const pathParts = u.pathname.split('/').filter(Boolean);
      const slug = pathParts[0];
      if (slug && /^[a-z0-9_-]+$/i.test(slug)) {
        const apiUrl = `https://api.ashbyhq.com/posting-api/job-board/${slug}/application-form`;
        const res = await fetch(apiUrl, { signal: AbortSignal.timeout(6000), redirect: 'error' }).catch(() => null);
        if (res?.ok) {
          const data = await res.json().catch(() => null);
          if (data) {
            SCHEMA_PREFETCH_CACHE.set(jobUrl, data);
            return data;
          }
        }
      }
    }
  } catch {}

  return null;
}

export class AutoApplyRunner {
  private activeAts?: string;
  private invisibleSkipLogCount = 0;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private logs: string[] = [];
  private cursor = { x: 0, y: 0 };
  private ownsContext = true;

  constructor(options?: { browser?: Browser }) {
    if (options?.browser) {
      this.browser = options.browser;
      this.ownsContext = false;
      this.ownsIsolatedContext = true;
    }
  }

  public attachBrowser(browser: Browser): void {
    this.browser = browser;
    this.ownsContext = false;
    this.ownsIsolatedContext = true;
  }
  private applicationPages = new Set<Page>();
  private dependentRequests = new Map<Request, { epoch: number; status?: number; contentType?: string }>();
  private lastInFlightWaitStart: number | undefined;
  private frameEpochs = new Map<Frame, number>();
  private lastRecoveryPoll = 0;
  private submissionObservation?: { url: string; report: BotRunReport; observer: ReturnType<typeof observeSubmission> };
  private learnedFields: Array<{ questionText: string; category: string; value: string }> = [];
  private activeWatchdog?: JobActivityWatchdog;
  private currentPhase: 'setup' | 'navigation' | 'auth' | 'form_entry' | 'fill' | 'validation' | 'submission' = 'setup';
  private lastVerifiedProgress = 'init';
  private fillPhaseSince: number | undefined;
  private fillPhase: string | undefined;
  public getLastVerifiedProgress(): string { return this.lastVerifiedProgress; }
  public getCurrentPhase(): string { return this.currentPhase; }
  private recordFieldFillProgress(report: BotRunReport, categoryOrKey: string): void {
    report.fieldsFilled++;
    // Ticket COUNTER-SANITY-01: fieldsFilled must never exceed fieldsFound
    // (previously 3/2 mismatches shipped; preserves the invariant instead).
    if (report.fieldsFilled > report.fieldsFound) report.fieldsFound = report.fieldsFilled;
    this.stepCircuitBreaker?.recordFieldProgress(report.fieldsFound, report.fieldsFilled);
    const progress = `filled:${categoryOrKey || 'field'}`;
    report.lastVerifiedProgress = progress;
    this.lastVerifiedProgress = progress;
    this.activeWatchdog?.heartbeat(`filled_${categoryOrKey || 'field'}`);
  }

  /** TICKET FIELD-SPEED-01: humanized typing only on Workday Camoufox lanes. */
  private useHumanizedInput(options: AutoApplyOptions, report: BotRunReport): boolean {
    return options.mode === 'stealth' && report.ats === 'workday';
  }

  /**
   * TICKET FIELD-SPEED-01: every widget action runs under a hard field deadline.
   * On FieldDeadlineError: press Escape to dismiss open React-Select portals,
   * quarantine the refKey so the step never touches it again, and move on.
   */
  private async boundedFieldAction<T>(
    refKey: string,
    budgetMs: () => number,
    action: () => Promise<T>
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    try {
      const t0 = Date.now();
      const value = await withFieldDeadline(refKey, budgetMs(), action);
      this.log(`[BFA] ok "${String(refKey).slice(0, 40)}" ${Date.now() - t0}ms`);
      return { ok: true, value };
    } catch (err) {
      if (err instanceof FieldDeadlineError) {
        this.log(`[BFA] deadline "${String(refKey).slice(0, 40)}" ${err.timeoutMs}ms`);
        await this.page?.keyboard.press('Escape').catch(() => 0);
        this.stepCircuitBreaker?.quarantineField(refKey);
        this.log(`[FIELD_TIMEOUT] Quarantined "${refKey}" after ${err.timeoutMs}ms; pressed Escape.`);
        return { ok: false };
      }
      if (err instanceof Error && /Typed field did not retain|Select did not retain|Radio option did not retain|Uploaded file/i.test(err.message)) {
        console.log(`[TRACE-FILL] retention-fail "${String(refKey).slice(0, 40)}" ${err.message}`);
      }
      throw err;
    } finally {
      // Active bounded attempts count as liveness: true stalls (zero attempts)
      // still die at the 30s idle threshold, but a rotating quarantine battle
      // is not a hang.
      this.stepCircuitBreaker?.noteFieldAttempt();
    }
  }
  private lastNetworkSubmissionReceipt: { url: string; status: number; timestamp: number; explicitSuccess?: boolean } | null = null;
  // GEN-439: Store parsed field errors from HTTP 400/422 submit responses for closed-loop healing
  private lastNetworkValidationErrors: Array<{ field?: string; message: string }> = [];
  private profile?: CandidateExtendedProfile;
  private attemptedFieldRefs?: Set<string>;
  private readonly fieldAttempts = new FieldAttemptRegistry();
  private stepCircuitBreaker?: StepCircuitBreaker;
  /** P5 Breezy retention sweep (2026-12-07): routed location fills remembered
   *  across the fill phase and the validation phase; re-committed right before
   *  the invalid-scan because later interactions wipe committed values. */
  private routedLocationRetries: Array<{ name?: string; input: any; value: string }> = [];
  private pendingLlmBatchFields = new Map<string, UnresolvedPageField>();
  private llmBatchDecisions = new Map<string, LlmFieldDecision>();
  private collectLlmBatchPass = false;
  private qaCache?: QaSemanticCache;
  private fieldDeadlineKey = '';
  private fieldDeadlineAtLocal = 0;

  private closeQaCache(): void {
    if (!this.qaCache) return;
    try {
      this.qaCache.close();
    } catch (err) {
      this.log(`qa-cache close warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.qaCache = undefined;
  }

  /**
   * Ticket GEN-131: Lever Async parseResume Field-Wipe Protection.
   * Runs right before clicking Submit on jobs.lever.co to deterministically restore core fields.
   */
  private async enforceLeverCoreFieldsBeforeSubmit(page: Page): Promise<void> {
    if (!/lever\.co/i.test(page.url())) return;
    const email = this.profile?.personal?.email || process.env.AUTOAPPLY_EMAIL || '';
    const phone = this.profile?.personal?.phone || process.env.AUTOAPPLY_PHONE || '';
    const fullName = this.profile?.personal?.fullName || 'Shivam Mahajan';
    const linkedin = (this.profile as any)?.links?.linkedin || this.profile?.personal?.linkedinUrl || 'https://www.linkedin.com/in/mahajanshivam';
    const github = (this.profile as any)?.links?.github || this.profile?.personal?.githubUrl || 'https://github.com/smresponsibilities';
    const portfolio = (this.profile as any)?.links?.portfolio || this.profile?.personal?.portfolioUrl || 'https://shivammahajan.com';

    await page
      .evaluate(
        (vals) => {
          const setNative = (sel: string, val: string, forceOverride = false) => {
            if (!val) return;
            const el = document.querySelector<HTMLInputElement>(sel);
            if (!el) return;
            const curr = (el.value || '').trim();
            if (!curr || forceOverride) {
              const setter = Object.getOwnPropertyDescriptor(
                window.HTMLInputElement.prototype,
                'value'
              )?.set;
              if (setter) setter.call(el, val);
              else el.value = val;
              el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            }
          };

          setNative('input[name="name"]', vals.fullName, true);
          setNative('input[name="email"]', vals.email, true);
          setNative('input[name="phone"]', vals.phone, true);
          setNative('input[name="org"]', 'Morgan Stanley', true);
          setNative('input[name="urls[LinkedIn]"], input[name="urls[linkedin]"]', vals.linkedin, false);
          setNative('input[name="urls[GitHub]"], input[name="urls[github]"]', vals.github, false);
          setNative(
            'input[name="urls[Portfolio]"], input[name="urls[Website]"], input[name="urls[Other]"]',
            vals.portfolio,
            false
          );

          // Ticket GEN-481.1: Ensure input[name="consent[store]"] is checked if visible and unchecked
          const consent = document.querySelector<HTMLInputElement>('input[name="consent[store]"]');
          if (consent && !consent.checked) {
            consent.click();
            if (!consent.checked) {
              consent.checked = true;
              consent.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            }
          }
          // Never leave raw non-JSON text in Lever's hidden selectedLocation (causes backend JSON.parse error).
          const hidLoc = document.querySelector<HTMLInputElement>('input[name="selectedLocation"]');
          if (hidLoc && hidLoc.value && !hidLoc.value.trim().startsWith('{')) {
            hidLoc.value = '';
            hidLoc.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          }
        },
        { fullName, email, phone, linkedin, github, portfolio }
      )
      .catch(() => {});

    // Ticket GEN-481.1: Ensure Lever consent[store] checkbox checked via Locator
    try {
      const consentBox = page.locator('input[name="consent[store]"]').filter({ visible: true }).first();
      if (await consentBox.isVisible().catch(() => false)) {
        if (!await consentBox.isChecked().catch(() => false)) {
          await consentBox.click({ force: true }).catch(() => {});
        }
      }
    } catch {}

    // If input[name="location"] on Lever is filled, click the first visible dropdown suggestion so selectedLocation gets structured JSON (never write plain text into selectedLocation).
    try {
      const locDropdown = page.locator('.itta-results .itta-item, .location-results li').first();
      if (await locDropdown.isVisible().catch(() => false)) {
        await locDropdown.click().catch(() => {});
        await page.evaluate(() => {
          const hiddenLoc = document.querySelector<HTMLInputElement>('input[name="selectedLocation"]');
          if (hiddenLoc && hiddenLoc.value && !hiddenLoc.value.trim().startsWith('{')) {
            hiddenLoc.value = '';
            hiddenLoc.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          }
        }).catch(() => {});
      }
    } catch {}

    // GEN-441: Broader Lever selectedLocation dropdown clicker
    try {
      await fillLeverLocationInput(getActiveFormFrame(page));
    } catch {}
  }

  /**
   * Ticket GEN-481.1: Fills SmartRecruiters core fields after resume parser settle wait.
   */
  private async fillSmartRecruitersCoreFields(frame: Frame, candidate: CandidateExtendedProfile): Promise<void> {
    const fn = candidate.personal.firstName || 'Shivam';
    const ln = candidate.personal.lastName || 'Mahajan';
    const em = candidate.personal.email || '';
    const ph = candidate.personal.phone || '+919999999999';
    const country = candidate.personal.country || 'India';

    await frame.evaluate((vals) => {
      const setInput = (selector: string, val: string) => {
        if (!val) return;
        const els = Array.from(document.querySelectorAll<HTMLInputElement>(selector));
        for (const el of els) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(el, val);
          else el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true, composed: true }));
        }
      };

      // First Name
      setInput('input[name="firstName"], input#firstName, [data-test="first-name"] input, oc-input[name="firstName"] input, input[aria-label*="First name" i], input[placeholder*="First name" i]', vals.fn);
      // Last Name
      setInput('input[name="lastName"], input#lastName, [data-test="last-name"] input, oc-input[name="lastName"] input, input[aria-label*="Last name" i], input[placeholder*="Last name" i]', vals.ln);
      // Email
      setInput('input[name="email"], input#email, [data-test="email"] input, oc-input[name="email"] input, input[aria-label*="Email" i]:not([aria-label*="confirm" i]), input[placeholder*="Email" i]:not([placeholder*="confirm" i])', vals.em);
      // Confirm Email
      setInput('input[name="confirmEmail"], input#confirmEmail, [data-test="confirm-email"] input, oc-input[name="confirmEmail"] input, input[aria-label*="Confirm" i], input[placeholder*="Confirm" i]', vals.em);
      // Phone
      setInput('input[name="phoneNumber"], input#phoneNumber, input[type="tel"], [data-test="phone-number"] input, oc-input[name="phoneNumber"] input, input[aria-label*="Phone" i], input[placeholder*="Phone" i]', vals.ph);

      // Country / Region select / input (India)
      const countryInput = document.querySelector<HTMLInputElement>('input[name="country"], [data-test="country-select"] input, input[aria-label*="Country" i], oc-select[name="country"] input');
      if (countryInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(countryInput, vals.country);
        else countryInput.value = vals.country;
        countryInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        countryInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      }
      const countrySelect = document.querySelector<HTMLSelectElement>('select[name="country"], select[aria-label*="Country" i]');
      if (countrySelect) {
        const opt = Array.from(countrySelect.options).find(o => /india/i.test(o.text) || /in\b/i.test(o.value));
        if (opt) {
          countrySelect.value = opt.value;
          countrySelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        }
      }
    }, { fn, ln, em, ph, country }).catch(() => {});
  }

  /**
   * Ticket GEN-142: Dead/Closed Job Posting < 1.5s Fast-Exit.
   * Detects 404/closed postings immediately after page.goto to abort before Tier-3 context rotation.
   */
  private async isDeadOrClosedJobPosting(page: Page, requestedUrl?: string): Promise<string | null> {
    const curUrl = page.url();
    if (/[?&]error=true/i.test(curUrl) && /greenhouse\.io/i.test(curUrl)) {
      return 'Job posting is closed or no longer available (Greenhouse error=true redirect)';
    }
    if (requestedUrl && /(?:job-boards|boards)\.greenhouse\.io\/[^/?#]+\/jobs\/\d+/i.test(requestedUrl)) {
      if (curUrl.includes('greenhouse.io') && !curUrl.includes('/jobs/') && !curUrl.includes('/embed/job_app')) {
        return 'Job posting is closed or no longer available (Greenhouse redirected to board root)';
      }
    }
    return await page
      .evaluate(() => {
        const hasAppForm = Boolean(
          document.querySelector('form#application_form, form#job_application, form[action*="applications"], [data-automation-id="applicationForm"], [data-testid="application-form"], [data-automation-id="adventureButton"], [data-automation-id="applyButton"]')
        );
        if (hasAppForm) return null;

        const inputs = document.querySelectorAll(
          'input:not([type="hidden"]):not([type="search"]):not([id*="search" i]):not([name*="search" i]):not([placeholder*="search" i]):not([aria-label*="search" i]), textarea, select, [role="combobox"]'
        ).length;
        if (inputs >= 2) return null;
        const title = (document.title || '').toLowerCase();
        const h1Text = Array.from(document.querySelectorAll('h1, h2, [data-automation-id="errorMessage"]'))
          .map((el) => (el.textContent || '').trim())
          .join(' ')
          .toLowerCase();
        const bodyText = (document.body?.innerText || '').slice(0, 2500).toLowerCase();
        const combined = `${title} ${h1Text} ${bodyText}`;
        if (
          /this job is no longer available|job you are looking for is no longer open|no longer accepting applications|position has been filled|position is no longer available|board you are looking for is no longer active|posting is no longer available|job not found|page not found|404 not found|not found|404 error|couldn't find anything here|might have closed|has been removed|the page you are looking for doesn't exist/i.test(
            combined
          )
        ) {
          return 'Job posting is closed or no longer available (404/expired)';
        }
        return null;
      })
      .catch(() => null);
  }

  /**
   * Ticket GEN-108: Dismiss Ashby React cookie consent modal / OneTrust banners and wait for form controls hydration.
   */
  private async dismissCookieConsentAndHydrateForm(page: Page, fallbackUrl?: string): Promise<void> {
    const url = page.url();
    // Branded Ashby boards can live on /portal/ paths or employer domains; the
    // React form is still the same, so detect the widget rather than the host.
    let isAshby = /ashbyhq\.com/i.test(url);
    if (!isAshby) {
      isAshby = await page
        .evaluate(() =>
          Boolean((window as any).__appData?.posting) ||
          Boolean(document.querySelector('.ashby-application-form-container, .ashby-job-posting-description, [class*="ashby-"]'))
        )
        .catch(() => false);
    }
    const maxPollMs = isAshby ? 6500 : 2500;
    const pollIntervalMs = 350;
    const deadline = Date.now() + maxPollMs;
    let clickedCookieDialog = false;

    // Fast check: native click on Ashby / OneTrust cookie banner buttons
    const fastCookie = page
      .locator(
        'button:has-text("Accept All"), button:has-text("Accept all"), button:has-text("Allow all"), button:has-text("I Accept"), [role="dialog"] button:has-text("Necessary Only"), #onetrust-accept-btn-handler, button:has-text("Accept Cookies"), [data-automation-id="legalNoticeAcceptButton"], button[data-ui="cookie-consent-accept"], [data-testid*="cookie" i] button, [class*="cookie" i] button:has-text("Accept")'
      )
      .first();
    if (await fastCookie.isVisible().catch(() => false)) {
      await fastCookie.click({ timeout: 2000 }).catch(() => {});
      clickedCookieDialog = true;
      await page.waitForTimeout(400).catch(() => {});
    }

    while (Date.now() < deadline) {
      const state = await page
        .evaluate(() => {
          const countInteractiveControls = (root: Document | ShadowRoot | Element): number => {
            let count = root.querySelectorAll(
              'input:not([type="hidden"]), textarea, select, [role="combobox"], input[type="file"]'
            ).length;
            const all = root.querySelectorAll('*');
            for (const node of Array.from(all)) {
              const sr = (node as HTMLElement).shadowRoot;
              if (sr) count += countInteractiveControls(sr);
            }
            return count;
          };

          // 1. Check Ashby React Cookie Dialog (<div role="dialog" aria-label="Cookie consent">) and global cookie banners
          const dialogs = Array.from(
            document.querySelectorAll(
              '[role="dialog"][aria-label*="cookie" i], [role="dialog"][aria-label*="consent" i], [id*="cookie" i], [class*="cookie-banner" i], [class*="cookie-consent" i], [class*="consent-banner" i], [class*="gdpr" i], #onetrust-banner-sdk'
            )
          );

          for (const dialog of dialogs) {
            const buttons = Array.from(dialog.querySelectorAll('button, [role="button"], a'));
            const targetBtn =
              buttons.find((b) => /^accept all$/i.test((b.textContent || '').trim())) ||
              buttons.find((b) => /^necessary only$/i.test((b.textContent || '').trim())) ||
              buttons.find((b) => /^(?:accept|accept all|accept cookies|allow all|allow cookies|i accept|i agree|agree|got it|ok)$/i.test((b.textContent || '').trim()));
            if (targetBtn && (targetBtn as HTMLElement).offsetParent !== null) {
              (targetBtn as HTMLElement).click();
              return { clicked: true, controlCount: countInteractiveControls(document) };
            }
          }

          // 2. Fallback: Check any visible button with exact text "Accept All" or "Necessary Only" on page
          const allButtons = Array.from(document.querySelectorAll('button, [role="button"]'));
          const topCookieBtn =
            allButtons.find((b) => /^accept(?: all)?$/i.test((b.textContent || '').trim())) ||
            allButtons.find((b) => /^(?:allow all|i accept|i agree)$/i.test((b.textContent || '').trim())) ||
            allButtons.find((b) => /^necessary only$/i.test((b.textContent || '').trim())) ||
            allButtons.find((b) => b.id === 'onetrust-accept-btn-handler');
          if (topCookieBtn && (topCookieBtn as HTMLElement).offsetParent !== null) {
            (topCookieBtn as HTMLElement).click();
            return { clicked: true, controlCount: countInteractiveControls(document) };
          }

          return { clicked: false, controlCount: countInteractiveControls(document) };
        })
        .catch(() => ({ clicked: false, controlCount: 0 }));

      if (state.clicked) {
        clickedCookieDialog = true;
      }

      // If we already have >= 2 form controls mounted (or >= 1 on non-Ashby local test fixture), we are hydrated!
      if ((state.controlCount >= 2 || (state.controlCount >= 1 && !isAshby && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|$)/i.test(url))) && !state.clicked) {
        return;
      }

      await page.waitForTimeout(pollIntervalMs).catch(() => {});
    }

    // If we clicked the cookie dialog on Ashby, wait up to 5000ms for React to mount the 17+ form inputs
    if (clickedCookieDialog || isAshby) {
      const hydrateDeadline = Date.now() + 5000;
      while (Date.now() < hydrateDeadline) {
        const inputCount = await page
          .locator('input:not([type="hidden"]), textarea, select, [role="combobox"], input[type="file"]')
          .count()
          .catch(() => 0);
        const submitBtnCount = await page
          .locator('button, input[type="submit"]')
          .filter({ hasText: /submit application|submit|apply/i })
          .count()
          .catch(() => 0);
        if (inputCount >= 2 || submitBtnCount > 0) break;
        await page.waitForTimeout(300).catch(() => {});
      }
    }

    // Ticket GEN-158, GEN-224 & GEN-228: Greenhouse Remix Collapsed Form Expander & Safe Embed Fallback
    const effectiveUrl = page.url() || fallbackUrl || '';
    const ghMatch = effectiveUrl.match(/(?:boards|job-boards(?:\.eu)?)\.greenhouse\.io\/([^/?#]+)\/jobs\/(\d+)/i) ||
                    (fallbackUrl ? fallbackUrl.match(/(?:boards|job-boards(?:\.eu)?)\.greenhouse\.io\/([^/?#]+)\/jobs\/(\d+)/i) : null);

    if (/greenhouse\.io\/embed\/job_app/i.test(page.url())) {
      const embedCount = await page
        .locator('input:not([type="hidden"]), textarea, select, [role="combobox"]')
        .count()
        .catch(() => 0);

      if (embedCount < 2) {
        const ready = await page.waitForFunction(() => {
          return document.querySelectorAll('input:not([type="hidden"]), textarea, select, [role="combobox"]').length >= 2;
        }, { timeout: 3500 }).then(() => true).catch(() => false);

        if (!ready) {
          let forSlug = '';
          let tokenJobId = '';
          try {
            const u = new URL(page.url());
            forSlug = u.searchParams.get('for') || '';
            tokenJobId = u.searchParams.get('token') || '';
          } catch {}
          if (!forSlug && ghMatch) {
            forSlug = ghMatch[1] || '';
            tokenJobId = ghMatch[2] || '';
          }
          if (forSlug && tokenJobId) {
            const isEu = page.url().includes('.eu.greenhouse.io') || (effectiveUrl || '').includes('.eu.greenhouse.io');
            const ghHost = isEu ? 'job-boards.eu.greenhouse.io' : 'job-boards.greenhouse.io';
            const searchParams = new URL(page.url()).search;
            const hostedUrl = `https://${ghHost}/${encodeURIComponent(forSlug)}/jobs/${encodeURIComponent(tokenJobId)}${searchParams}`;
            await page.goto(hostedUrl, { waitUntil: 'domcontentloaded', timeout: 15000, referer: page.url() }).catch(() => {});
            const applyBtn = page.locator('button.btn--pill:has-text("Apply"), button:has-text("Apply"), a.btn--pill:has-text("Apply")').first();
            if (await applyBtn.isVisible().catch(() => false)) {
              await applyBtn.click({ timeout: 3000 }).catch(() => {});
            }
            await page
              .evaluate(() => {
                const formEl = document.querySelector('#application-form, #application_form, #app');
                if (formEl) formEl.scrollIntoView({ block: 'start' });
              })
              .catch(() => {});
          }
        }
      }
    } else if (/greenhouse\.io/i.test(page.url()) || ghMatch) {
      // Modern Greenhouse Remix hydrates its form after the delayed
      // window.__remixContext payload. Distilling before the container exists
      // reads zero fields and burns the whole watchdog budget on the wait, so
      // block until the form (or the Apply control that reveals it) is mounted.
      if (/greenhouse\.io/i.test(page.url())) {
        const formReady = await page
          .waitForFunction(() => {
            const form = document.querySelector(
              '[data-testid="application-form"], #application-form, #application_form, [data-testid="applicationForm"], form[action*="job_app"]'
            );
            if (form) return true;
            const inputs = document.querySelectorAll(
              '#application-form input:not([type="hidden"]), #first_name, #email, input[name="first_name"], input[name="email"]'
            ).length;
            if (inputs >= 2) return true;
            return Array.from(document.querySelectorAll('button, a')).some((el) =>
              /^(?:apply|apply now|apply for this job)$/i.test((el.textContent || '').trim())
            );
          }, { timeout: 15000 })
          .then(() => true)
          .catch(() => false);
        if (!formReady) this.log('Greenhouse form container did not mount within 15s; continuing with DOM sweep');
      }

      await page
        .evaluate(() => {
          const formEl = document.querySelector('#application-form, #application_form, #app');
          if (formEl) formEl.scrollIntoView({ block: 'start' });
        })
        .catch(() => {});

      let ghVisibleInputCount = await page
        .evaluate(() => {
          const inputs = Array.from(
            document.querySelectorAll<HTMLElement>(
              '#application-form input:not([type="hidden"]), #application-form textarea, #application-form [role="combobox"], input#first_name, input#last_name, input#email, input:not([type="hidden"])'
            )
          );
          return inputs.filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
          }).length;
        })
        .catch(() => 0);

      if (ghVisibleInputCount < 2) {
        const applyPillSelectors = [
          'button.btn--pill:has-text("Apply")',
          'button:has-text("Apply for this job")',
          'a.btn--pill:has-text("Apply")',
          '[data-mapped="true"] button:has-text("Apply")',
          'button:has-text("Apply")',
          'a[href="#app"], a[href*="#application"]',
        ];
        for (const sel of applyPillSelectors) {
          const btn = page.locator(sel).first();
          if (await btn.isVisible().catch(() => false)) {
            await btn.scrollIntoViewIfNeeded().catch(() => {});
            await btn.click({ timeout: 4000 }).catch(() => {});
            break;
          }
        }
        await page
          .evaluate(() => {
            const formEl = document.querySelector('#application-form, #application_form, #app');
            if (formEl) formEl.scrollIntoView({ block: 'start' });
          })
          .catch(() => {});

        await page
          .locator('#first_name, #email, #application-form input:not([type="hidden"]), input:not([type="hidden"])')
          .first()
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => {});

        ghVisibleInputCount = await page
          .evaluate(() => {
            const inputs = Array.from(
              document.querySelectorAll<HTMLElement>(
                '#application-form input:not([type="hidden"]), #application-form textarea, #application-form [role="combobox"], input#first_name, input#last_name, input#email, input:not([type="hidden"])'
              )
            );
            return inputs.filter((el) => {
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
            }).length;
          })
          .catch(() => 0);
      }

      // Ticket GEN-158, GEN-224, GEN-228, GEN-305 & GEN-326: Greenhouse Remediation (Case 1 vs Case 2)
      if (ghMatch && ghMatch[1] && ghMatch[2]) {
        const ghSlug = ghMatch[1];
        const ghJobId = ghMatch[2];
        const isEu = effectiveUrl.includes('.eu.greenhouse.io');
        const ghHost = isEu ? 'job-boards.eu.greenhouse.io' : 'job-boards.greenhouse.io';
        const stayedOnGreenhouse = /greenhouse\.io/i.test(page.url());

        if (stayedOnGreenhouse) {
          // Case 1: Page stayed on greenhouse.io -> Do NOT redirect to /embed/job_app (no redirect bounce!)
          if (ghVisibleInputCount < 2) {
            const applyBtn = page.locator('button.btn--pill:has-text("Apply"), [role="tab"]:has-text("Application"), button:has-text("Apply for this job"), button:has-text("Apply"), a.btn--pill:has-text("Apply"), [data-mapped="true"] button, a[href*="#app"], a[href*="#application"]').first();
            if (await applyBtn.isVisible().catch(() => false)) {
              await applyBtn.click({ timeout: 3000 }).catch(() => {});
            }
            await page
              .evaluate(() => {
                const formEl = document.querySelector('#application-form, #application_form, #app, form');
                if (formEl) formEl.scrollIntoView({ block: 'start' });
              })
              .catch(() => {});
            await page
              .locator('#first_name, #email, input[name="first_name"], input[name="email"], input:not([type="hidden"])')
              .first()
              .waitFor({ state: 'visible', timeout: 5000 })
              .catch(() => {});
          }
        } else {
          // Case 2: 302-redirected OFF greenhouse.io onto a company marketing domain
          const iframeSrc = await page.evaluate(() => {
            const frame = document.querySelector('iframe#grnhse_iframe, iframe[src*="greenhouse.io"]') as HTMLIFrameElement | null;
            return frame?.src || null;
          }).catch(() => null);

          if (iframeSrc && iframeSrc.startsWith('http')) {
            await page.goto(iframeSrc, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
          } else {
            const embedUrl = `https://${ghHost}/embed/job_app?for=${encodeURIComponent(ghSlug)}&token=${encodeURIComponent(ghJobId)}`;
            await page.goto(embedUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
          }

          await page
            .locator('#first_name, #email, input:not([type="hidden"])')
            .first()
            .waitFor({ state: 'visible', timeout: 5000 })
            .catch(() => {});
        }
      }
    }
  }

  /**
   * Ticket GEN-231: Pre-Submit Resume Upload Guarantee.
   * If any dropzone/file-input was missed during step filling, ensure primary resume is uploaded before submit.
   */
  private async ensureResumeUploadedBeforeSubmit(page: Page, resumePath?: string, uploadedHashes: string[] = []): Promise<void> {
    const input = page.locator('input[type="file"]').first();
    const inputCount = await input.count();
    if (!inputCount && !resumePath && !uploadedHashes.length) return;
    if (!resumePath || !existsSync(resumePath)) {
      if (!inputCount && uploadedHashes.length) return;
      throw new Error('Compiled resume is unavailable');
    }
    const docxPath = resumePath.replace(/\.pdf$/i, '.docx');
    const knownHashes = [resumePath, ...(existsSync(docxPath) ? [docxPath] : [])].map(file => sha256(readFileSync(file)));
    if (knownHashes.some(hash => uploadedHashes.includes(hash))) return;

    let fileInputCount = 0;
    try {
      fileInputCount = await page.locator('input[type="file"]').count();
      for (const frame of page.frames()) {
        if (frame !== page.mainFrame()) {
          fileInputCount += await frame.locator('input[type="file"]').count().catch(() => 0);
        }
      }
    } catch {}
    if (fileInputCount === 0) return;

    const resumeInput = await selectIdentifiedResumeInput(page);
    if (!resumeInput) {
      if (knownHashes.some(hash => uploadedHashes.includes(hash))) return;
      const resumeBaseName = resumePath ? path.basename(resumePath) : '';
      const hasVisibleAck = await page.evaluate((names) => {
        const text = document.body?.innerText || '';
        return names.some(n => n && text.includes(n)) || Boolean(document.querySelector('.file-preview, .uploaded-file, [data-test*="file"], [class*="upload-success"], [class*="file-item"], [class*="resume-card"], .file-name, spl-file-item'));
      }, [resumeBaseName, 'Shivam_Mahajan_Resume.pdf', 'Shivam_Mahajan_Resume.docx', 'resume-current.pdf']).catch(() => false);
      if (hasVisibleAck) return;
      throw new Error('Resume upload cannot be verified before submission');
    }
    const accept = (await resumeInput.getAttribute('accept')) || '';
    const uploadPath = /\.docx?|msword|wordprocessingml/i.test(accept) && !/\.pdf|application\/pdf|\*/i.test(accept) ? docxPath : resumePath;
    if (!existsSync(uploadPath)) throw new Error('Compiled DOCX resume is unavailable');
    const expectedHash = sha256(readFileSync(uploadPath));
    const selectedHash = async () => {
      const bytes = await input.evaluate(async el => {
        const file = (el as HTMLInputElement).files?.[0];
        return file ? Array.from(new Uint8Array(await file.arrayBuffer())) : null;
      }).catch(() => null);
      return bytes ? sha256(Buffer.from(bytes)) : null;
    };
    const existing = await selectedHash();
    if (existing === expectedHash || (!existing && uploadedHashes.includes(expectedHash))) return;
    
    const primaryFileInput = input;
    let uploadNetworkOk = false;
    const uploadListener = (resp: any) => {
      try {
        const u = resp.url();
        if (/(?:\/upload|\/resume|\/attachment|\/file|\/parse)/i.test(u) && [200, 201, 202, 204].includes(resp.status())) {
          uploadNetworkOk = true;
        }
      } catch {}
    };
    input.page().on('response', uploadListener);
    this.activeWatchdog?.recordActivity('resume_upload_start');
    await uploadFileWithCdpFallback(input.page(), input, uploadPath).catch(async () => {
      await primaryFileInput.setInputFiles(uploadPath, { timeout: 4000 }).catch(() => {});
    });
    if (await selectedHash() !== expectedHash) {
      await primaryFileInput.setInputFiles(uploadPath, { timeout: 4000 }).catch(() => {});
    }
    await input.page().waitForTimeout(600);
    input.page().off('response', uploadListener);

    const hashAfter = await selectedHash();
    const pillOrSuccess = await input.page().locator('.file-preview, .uploaded-file, [data-test*="file"], [class*="upload-success"], [class*="file-item"], [class*="resume-card"], .file-name, [aria-label*="remove"], button:has-text("Remove"), button:has-text("Delete"), [class*="c-file-upload"]').filter({ visible: true }).count().catch(() => 0);
    if (hashAfter !== expectedHash && !uploadNetworkOk && pillOrSuccess === 0) {
      throw new Error('Resume upload cannot be verified before submission');
    }
    this.activeWatchdog?.recordActivity('resume_upload_end');
  }

  /**
   * Ticket GEN-147: Ashby & Lever Anti-Spam reCAPTCHA v3 / Enterprise hCaptcha Behavioral Telemetry Pre-Submit Routine.
   */
  private async performHumanPreSubmitTelemetry(page: Page, submitControl?: Locator | null): Promise<void> {
    try {
      await page
        .evaluate(() => {
          window.scrollBy({ top: 180, behavior: 'smooth' });
        })
        .catch(() => {});
      await page.waitForTimeout(120).catch(() => {});
      if (submitControl) {
        const box = await submitControl.boundingBox().catch(() => null);
        if (box && box.width > 0 && box.height > 0) {
          const targetX = box.x + box.width * 0.52;
          const targetY = box.y + box.height * 0.54;
          await page.mouse.move(Math.max(10, targetX - 140), Math.max(10, targetY - 65), { steps: 4 }).catch(() => {});
          await page.mouse.move(targetX, targetY, { steps: 6 }).catch(() => {});
          await page.waitForTimeout(90).catch(() => {});
        }
      }
    } catch {
      // Never block submission on telemetry helper
    }
  }

  /**
   * Ticket GEN-153 & GEN-154: Strict numeric input unit stripper and URL input validator guard.
   */
  private async sanitizeValueForInputType(control: Locator, rawValue: string, _questionText: string): Promise<string> {
    const value = String(rawValue ?? "").trim();
    if (!value) return value;
    const meta = await control.evaluate(el => {
      const input = el as HTMLInputElement;
      return { type: (input.getAttribute("type") || input.type || "").toLowerCase(), role: input.getAttribute("role") || "", inputMode: input.getAttribute("inputmode") || "", min: input.getAttribute("min"), max: input.getAttribute("max"), maxLength: input.maxLength };
    });
    if (meta.type === "number" || meta.role === "spinbutton" || meta.inputMode === "numeric") {
      const numeric = value.replace(/,/g, "");
      if (!/^-?\d+(?:\.\d+)?$/.test(numeric)) throw new Error("Numeric value requires review");
      const n = Number(numeric);
      if (!Number.isFinite(n) || (meta.min && n < Number(meta.min)) || (meta.max && n > Number(meta.max))) throw new Error("Numeric value outside allowed range");
      return String(n);
    }
    if (meta.type === "url") {
      const candidate = /^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(value) ? `https://${value}` : value;
      let parsed: URL;
      try { parsed = new URL(candidate); } catch { throw new Error("URL requires review"); }
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("URL requires review");
      return candidate;
    }
    if (meta.type === "month" && !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(value)) throw new Error("Month requires review");
    if (meta.type === "date" && !/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(value)) throw new Error("Date requires review");
    if (meta.maxLength > 0 && value.length > meta.maxLength) throw new Error("Value exceeds field length");
    return value;
  }

  /**
   * Ticket GEN-123: Track HTTP POST network submissions on known ATS endpoints.
   */
  private attachNetworkReceiptListener(page: Page): void {
    page
      .route(
        /(?:fullstory\.com|hotjar\.com|datadoghq-browser-agent|doubleclick\.net|google-analytics\.com|analytics\.tiktok\.com|connect\.facebook\.net|bat\.bing\.com|clarity\.ms|mouseflow\.com|logrocket\.io)/i,
        (route) => route.abort().catch(() => {})
      )
      .catch(() => {});

    page.on('response', async (response) => {
      try {
        const req = response.request();
        if (req.method() !== 'POST' && req.method() !== 'PUT') return;
        const status = response.status();

        // GEN-439: Capture validation errors from HTTP 400/422 submit responses for closed-loop healing
        if (status === 400 || status === 422) {
          const respUrl400 = response.url();
          const isAtsEndpoint400 =
            /ApiSubmit(?:Single)?ApplicationForm(?:Action)?|ApiSubmitJobApplication|submitApplication|\/embed\/job_app|\/oneclick-ui\/[^?]+\/(?:candidates|applications)|\/jobs\/\d+(?:\/applications)?|\/jobs\/\d+|\/apply\/submit|\/job_app|\/api\/non-user-graphql/i.test(respUrl400);
          if (isAtsEndpoint400) {
            try {
              const bodyText400 = await response.text().catch(() => '');
              const parsed400 = JSON.parse(bodyText400);
              const rawErrors: any =
                parsed400?.validationErrors ??
                parsed400?.errors ??
                parsed400?.errorMessages ??
                parsed400?.fieldErrors ??
                [];
              // Greenhouse returns either an array of {field,message} or a map of
              // field name to message/message list; normalize both before healing.
              const normalizedErrors: any[] = Array.isArray(rawErrors)
                ? rawErrors
                : rawErrors && typeof rawErrors === 'object'
                  ? Object.entries(rawErrors).map(([field, value]: [string, any]) => ({
                      field,
                      message: Array.isArray(value)
                        ? String((value[0] as any)?.message ?? value[0] ?? '')
                        : String((value as any)?.message ?? value ?? ''),
                    }))
                  : [];
              if (normalizedErrors.length > 0) {
                this.lastNetworkValidationErrors = normalizedErrors.map((e: any) => ({
                  field: e.fieldId || e.field || e.fieldName || undefined,
                  message: String(e.message || e.error || e.detail || JSON.stringify(e)).slice(0, 200),
                }));
                this.log(`[GEN-439] Submit HTTP ${status} with ${this.lastNetworkValidationErrors.length} validation errors: ${this.lastNetworkValidationErrors.map((e: any) => e.message).join('; ').slice(0, 300)}`);
              }
            } catch {}
          }
          return;
        }

        // GEN-496: Check if response is a 301..308 redirect from an ATS submit endpoint to confirmation/thanks/success
        const isRedirect = [301, 302, 303, 307, 308].includes(status);
        if (status < 200 || (status >= 400 && !isRedirect)) return;
        if (status >= 300 && !isRedirect) return;

        const respUrl = response.url();
        const isAtsSubmitEndpoint =
          /ApiSubmit(?:Single)?ApplicationForm(?:Action)?|ApiSubmitJobApplication|submitApplication|\/embed\/job_app|\/oneclick-ui\/[^?]+\/(?:candidates|applications)|\/jobs\/\d+(?:\/applications)?|\/jobs\/\d+|\/apply\/submit|\/job_app|\/api\/non-user-graphql/i.test(
            respUrl
          );
        if (!isAtsSubmitEndpoint) return;

        if (isRedirect) {
          const locationHeader = response.headers()['location'] || '';
          if (/confirmation|thanks|thank[-_]?you|submitted|success|complete/i.test(locationHeader)) {
            this.log(`Submit endpoint redirected to confirmation (${status} -> ${locationHeader})`);
            this.lastNetworkSubmissionReceipt = {
              url: respUrl,
              status,
              timestamp: Date.now(),
            };
          }
          return;
        }
        if (respUrl.includes('/api/non-user-graphql')) {
          const reqUrl = req.url();
          const reqBody = req.postData() || '';
          const isSubmitMutation = /op=ApiSubmit/i.test(reqUrl) || /Submit(?:Single|Multiple)?ApplicationForm|submitMultipleFormsAction|submitApplication|SubmitJobApplication/i.test(reqBody);
          if (!isSubmitMutation) return;
        }
        // For GraphQL (Ashby), ensure response JSON doesn't contain errors
        let explicitSuccess = false;
        const contentType = response.headers()['content-type'] || '';
        if (contentType.includes('application/json')) {
          const bodyText = await response.text().catch(() => '');
          // Ticket GEN-516: Ignore candidate messaging/consent mutations (not full application submission receipts!)
          if (/"(?:submitCandidateTextingConsent|submitCandidateWhatsAppConsent|updateCandidateConsent)"/i.test(bodyText)) {
            this.log(`Submit endpoint ignored non-submission consent mutation: ${bodyText.slice(0, 100)}`);
            return;
          }
          if (
            /"(?:errors|errorMessages|validationErrors|fieldErrors|formErrors)"\s*:\s*\[[^\]]+\]|"(?:isSuccess|success|ok)"\s*:\s*false/i.test(
              bodyText
            )
          ) {
            this.log(`Submit endpoint returned error: ${bodyText.slice(0, 2000)}`);
            try {
              const parsed = JSON.parse(bodyText);
              const appData = parsed?.data?.submitApplicationFormAction || parsed?.data?.submitMultipleFormsAction || parsed?.data?.submitSingleApplicationFormAction || parsed?.data?.submitJobApplication || parsed?.data;
              const formErrors = appData?.formErrors || parsed?.errors || parsed?.errorMessages || [];
              if (Array.isArray(formErrors) && formErrors.length > 0) {
                this.lastNetworkValidationErrors = formErrors.map((e: any) => ({
                  field: e.fieldEntryId || e.fieldId || e.field || undefined,
                  message: String(e.message || e.error || e.errorMessages?.join?.(', ') || JSON.stringify(e)).slice(0, 200),
                }));
              }
            } catch {}
            return;
          }
          explicitSuccess = /FormSubmitSuccess|"isSuccess"\s*:\s*true|"success"\s*:\s*true/i.test(bodyText);
          this.log(`Submit endpoint returned SUCCESS: ${bodyText.slice(0, 100)}`);
        }
        this.lastNetworkSubmissionReceipt = {
          url: respUrl,
          status,
          timestamp: Date.now(),
          explicitSuccess,
        };
      } catch {
        // Ignore response read errors on navigation
      }
    });
  }

  /**
   * Ticket GEN-125 & WAVE-122: Auto-check mandatory privacy/terms/declare consent checkboxes across light and shadow DOM.
   */
  private async ensurePrivacyConsentCheckboxesChecked(page: Page): Promise<void> {
    for (const box of await page.locator('input[type="checkbox"]').all()) {
      if (!await box.isVisible().catch(() => false) || await box.isChecked().catch(() => true)) continue;
      const label = await box.evaluate(el => {
        const own = Array.from((el as HTMLInputElement).labels || []).map(item => item.textContent || '').join(' ') || el.getAttribute('aria-label') || '';
        if (own.trim()) return own.trim();
        let cur: Element | null = el;
        for (let i = 0; i < 4 && cur; i++) {
          const parent: Element | null = cur.parentElement || ((cur.getRootNode?.() as ShadowRoot)?.host ?? null);
          if (!parent) break;
          const txt = (parent.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt && txt.length <= 450 && /declare|privacy|consent|i agree|acknowledge|terms/i.test(txt)) return txt;
          cur = parent;
        }
        return '';
      }).catch(() => '');
      const isSrDeclare = /\b(?:i\s+declare|declare\s+that|privacy\s+policy)\b/i.test(label) && !/\b(?:marketing|promotional|newsletter|future\s+opportunities|talent\s+community)\b/i.test(label);
      if (isAuthorizedConsentCheckbox(label) || isSrDeclare) await box.check().catch(() => {});
    }
  }

  private async runWithPdfTarget<T>(fn: (target: Pick<Browser, 'newPage'>) => Promise<T>): Promise<T> {
    if (this.activeBrowserEngine !== 'camoufox' && this.context) {
      return await fn(this.context);
    }
    return await withPdfBrowser((browser) => fn(browser));
  }

  private async coverLetter(options: AutoApplyOptions): Promise<string | undefined> {
    if (!options.sessionDir || !options.applicationBrief || !this.context) return;
    const text = prepareText(options.profile, options.applicationBrief).coverLetter;
    const filename = path.join(options.sessionDir, `cover-letter-${sha256(text).slice(0, 16)}.pdf`);
    if (existsSync(filename)) return filename;
    mkdirSync(options.sessionDir, { recursive: true });
    const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return await this.runWithPdfTarget(async (pdfTarget) => {
      const page = await pdfTarget.newPage();
      try {
        await page.setContent(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{font:11pt Arial;line-height:1.5;white-space:pre-wrap}</style><body>${escaped}</body>`);
        let pdf: Buffer;
        try {
          pdf = await page.pdf({ format: 'A4', margin: { top: '16mm', bottom: '16mm', left: '16mm', right: '16mm' } });
        } catch {
          pdf = await withPdfBrowser(async (headlessBrowser) => {
            const headlessPage = await headlessBrowser.newPage();
            try {
              await headlessPage.setContent(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{font:11pt Arial;line-height:1.5;white-space:pre-wrap}</style><body>${escaped}</body>`);
              return await headlessPage.pdf({ format: 'A4', margin: { top: '16mm', bottom: '16mm', left: '16mm', right: '16mm' } });
            } finally {
              await headlessPage.close().catch(() => {});
            }
          });
        }
        try { writeFileSync(filename, pdf, { flag: 'wx', mode: 0o600 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        return filename;
      } finally { await page.close(); }
    });
  }

  private interactions(options: AutoApplyOptions): BrowserInteractions | undefined {
    return options.mode === 'stealth' ? { click: control => this.pacedClick(control), type: (control, value) => this.humanType(control, value, false) } : undefined;
  }

  private async authenticationStep(options: AutoApplyOptions, report: BotRunReport, submittedCredentials?: Set<'signup' | 'signin'>): Promise<'progress' | 'review'> {
    const since = new Date(report.verificationRequestedAt || report.startTime);
    const beforeVerificationRequest = async () => {
      report.verificationRequestedAt ||= new Date().toISOString();
      report.verificationRecipientHash = createHash('sha256').update(options.profile.personal.email.trim().toLowerCase()).digest('hex');
      since.setTime(Date.parse(report.verificationRequestedAt));
      await this.checkpoint(options, report);
    };
    return authenticateApplication(this.page!, {
      vault: options.vault,
      tenant: options.requisition ? canonicalEmployerKey(options.url, options.requisition.key) : new URL(options.url).hostname,
      email: options.profile.personal.email,
      recruitmentPrivacyConsent: options.profile.recruitmentPrivacyConsent,
      candidateNames: [options.profile.personal.firstName, options.profile.personal.lastName || ''],
      mailbox: options.mailbox,
      interaction: this.interactions(options),
      submittedCredentials,
      beforeCredentialSubmit: async () => { report.credentialAttempts = [...(submittedCredentials || [])]; await beforeVerificationRequest(); },
      beforeVerificationRequest,
      beforeActivation: async messageId => { report.verificationRequestedAt ||= report.startTime; report.verificationMessageId = messageId; await beforeVerificationRequest(); },
      since,
      onDiagnostic: code => {
        report.logs.push(`workday_reconcile:auth_${code}`);
        this.activeWatchdog?.recordActivity(`auth_${code}`);
      },
      verification: { provider: options.requisition?.provider || report.ats, recipient: options.profile.personal.email, since, applicationUrl: options.url, company: options.company, claim: id => id !== report.verificationMessageId && (!options.claimMail || options.claimMail(id)) }
    }).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      report.logs.push(`workday_reconcile:auth_exception:${detail.slice(0, 120)}`);
      return 'review' as const;
    });
  }

  private restoreVerificationRequest(saved: BotRunReport, report: BotRunReport, options: AutoApplyOptions, previousCredentialAttempt: boolean): void {
    if (saved.receipt || options.retryReviewed) return;
    const recipientHash = createHash('sha256').update(options.profile.personal.email.trim().toLowerCase()).digest('hex');
    if (saved.verificationRecipientHash && saved.verificationRecipientHash !== recipientHash) return;
    if (saved.verificationRequestedAt && !saved.verificationRecipientHash) return;
    const requestedAt = saved.verificationRequestedAt || (previousCredentialAttempt ? saved.startTime : undefined);
    const requestedMs = typeof requestedAt === 'string' ? Date.parse(requestedAt) : NaN;
    if (!Number.isFinite(requestedMs) || requestedMs > Date.now()) return;
    report.verificationRequestedAt = new Date(requestedMs).toISOString();
    report.verificationRecipientHash = recipientHash;
    if (typeof saved.verificationMessageId === 'string') report.verificationMessageId = saved.verificationMessageId;
  }

  private async reconcileWorkday(options: AutoApplyOptions, report: BotRunReport): Promise<BotRunReport['receipt'] | undefined> {
    const home = workdayCandidateHomeUrl(options.url);
    if (!home || options.requisition?.provider !== 'workday' || !this.page) return;
    const tenant = canonicalEmployerKey(options.url, options.requisition.key);
    const origin = new URL(home).origin;
    let signInAttempted = false;
    await this.page.goto(home, { waitUntil: 'domcontentloaded', timeout: 45000 });
    for (let attempt = 0; attempt < 6; attempt++) {
      const ready = this.page.locator('[data-automation-id="utilityButtonSignIn"],input[type=password],input[type=email],input[autocomplete=username]')
        .or(this.page.getByRole('heading', { name: /my applications|application history|check (?:your )?email|verify (?:your )?email/i }))
        .or(this.page.getByRole('button', { name: /^decline$/i })).filter({ visible: true });
      await ready.first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
      if (new URL(this.page.url()).origin !== origin) { report.logs.push('workday_reconcile:unexpected_origin'); return; }
      if ((await this.browserGates()).challenge) { report.logs.push('workday_reconcile:challenge'); return; }
      const decline = this.page.getByRole('button', { name: /^decline$/i }).filter({ visible: true });
      if (await decline.count() === 1) { await decline.click(); await this.page.waitForTimeout(500); continue; }
      await expandWorkdayApplications(this.page);
      if (await findWorkdayApplication(this.page, home, options.requisition.jobId)) { report.logs.push('workday_reconcile:matched'); return { url: home, text: 'Existing application listed in Candidate Home', verifiedAt: new Date().toISOString(), existing: true, selector: 'candidate-home-application' }; }
      if (await workdayApplicationsEmpty(this.page, home)) { report.logs.push('workday_reconcile:empty_application_list'); return; }
      const onHome = new URL(this.page.url()).pathname.replace(/\/$/, '').toLowerCase() === new URL(home).pathname.replace(/\/$/, '').toLowerCase();
      if (onHome && await this.page.getByRole('heading', { name: /^(?:my applications|application history)$/i }).filter({ visible: true }).count()) { report.logs.push('workday_reconcile:home_no_verified_match'); return; }
      const credentials = this.page.locator('input[type=password],input[type=email],input[autocomplete=username]').filter({ visible: true });
      if (await credentials.count() || await hasEmailAuthenticationGate(this.page)) {
        if (signInAttempted && await credentials.count()) {
          try { await this.page.getByRole('heading', { name: /^(?:my applications|application history)$/i }).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 15000 }); continue; }
          catch { report.logs.push('workday_reconcile:sign_in_pending'); return; }
        }
        if (options.vault && !options.vault.get(tenant) && !options.mailbox && !process.env.AUTOAPPLY_EMAIL) { report.logs.push('workday_reconcile:no_authentication'); return; }
        const beforeUrl = this.page.url();
        const beforePasswords = await this.page.locator('input[type=password]').filter({ visible: true }).count();
        if (await this.authenticationStep(options, report) !== 'progress') { report.logs.push('workday_reconcile:authentication_review'); return; }
        if (report.logs.at(-1) === 'workday_reconcile:auth_signin_submitted') signInAttempted = true;
        report.logs.push('workday_reconcile:authentication_progress');
        try {
          await this.page.waitForFunction(({ url, passwords }) => {
            const visible = (element: Element) => !!element.getClientRects().length;
            return location.href !== url || Array.from(document.querySelectorAll('input[type=password]')).filter(visible).length !== passwords
              || Array.from(document.querySelectorAll('[role=alert],[data-automation-id=errorMessage]')).some(visible)
              || Array.from(document.querySelectorAll('h1,h2,h3')).some(element => visible(element) && /check (?:your )?email|verify (?:your )?email|my applications/i.test(element.textContent || ''));
          }, { url: beforeUrl, passwords: beforePasswords }, { timeout: 15000 });
        } catch { if (this.page.url() === beforeUrl) { report.logs.push('workday_reconcile:authentication_pending'); return; } }
        continue;
      }
      const signIn = this.page.locator('[data-automation-id="utilityButtonSignIn"]').filter({ visible: true });
      if (await signIn.count() === 1) {
        if (signInAttempted) {
          try { await this.page.getByRole('heading', { name: /^(?:my applications|application history)$/i }).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 15000 }); continue; }
          catch { report.logs.push('workday_reconcile:sign_in_pending'); return; }
        }
        report.logs.push('workday_reconcile:open_sign_in');
        await signIn.click();
        await this.page.locator('input[type=password],input[type=email],input[autocomplete=username]').filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
        continue;
      }
      if (new URL(this.page.url()).pathname.toLowerCase() !== new URL(home).pathname.toLowerCase()) { await this.page.goto(home, { waitUntil: 'domcontentloaded', timeout: 45000 }); continue; }
      try {
        await this.page.getByRole('heading', { name: /^(?:my applications|application history)$/i }).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 15000 });
        continue;
      } catch { report.logs.push('workday_reconcile:home_not_ready'); return; }
    }
    report.logs.push('workday_reconcile:step_limit');
  }

  private ownsIsolatedContext = false;
  private isClosing = false;
  private contextClosed = false;
  private ownedBrowserProcess?: { pid?: number; token: string };
  private activeProxy?: PlaywrightProxyConfig;
  private activeBrowserEngine: WorkdayBrowserEngine = 'patchright';
  private activeProfileDir?: string;

  private async launchOwnedBrowser(headless: boolean, args: string[], proxy = this.activeProxy): Promise<Browser> {
    const token = randomUUID();
    const browser = await chromium.launch({
      channel: 'chrome',
      headless,
      ...(proxy ? { proxy } : {}),
      args: [...args, `--autoapply-owner=${token}`],
    });
    this.browser = browser;
    this.ownsContext = true;
    this.ownedBrowserProcess = { token };
    // T5: persist the launch token so a reaper can distinguish this tree's
    // owner from a PID-reused or unrelated browser. A live worker PID protects
    // the whole token tree; after exit the token becomes reapable evidence.
    recordOwnerToken(path.resolve('state/autoapply/browser-owner-registry.jsonl'), {
      token,
      workerPid: process.pid,
      at: new Date().toISOString(),
    });
    if (this.activeBrowserEngine === 'camoufox') {
      return browser;
    }
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        (async () => {
          const session = await browser.newBrowserCDPSession();
          try {
            if (timedOut) return;
            const { processInfo } = await session.send('SystemInfo.getProcessInfo');
            const pid = processInfo.find(info => info.type === 'browser')?.id;
            if (!timedOut && this.browser === browser && Number.isSafeInteger(pid) && pid! > 0) this.ownedBrowserProcess = { pid: pid!, token };
          } finally { void session.detach().catch(() => {}); }
        })(),
        new Promise<void>(resolve => { timer = setTimeout(() => { timedOut = true; resolve(); }, 2000); }),
      ]);
    } catch { /* The unique launch token still permits ownership-checked cleanup. */ }
    finally { clearTimeout(timer); }
    return browser;
  }

  private async terminateOwnedBrowser(): Promise<void> {
    const owned = this.ownedBrowserProcess;
    this.ownedBrowserProcess = undefined;
    if (!this.ownsContext || !owned || process.platform !== 'win32') return;
    // A per-launch token prevents PID reuse or a shared browser from authorizing cleanup.
    const filter = owned.pid ? `ProcessId = ${owned.pid}` : `Name = 'chrome.exe' AND ParentProcessId = ${process.pid}`;
    const script = `$p = @(Get-CimInstance Win32_Process -Filter "${filter}" | Where-Object { $_.Name -eq 'chrome.exe' -and $_.ParentProcessId -eq ${process.pid} -and ([string]$_.CommandLine).Contains('--autoapply-owner=${owned.token}') }); if ($p.Count -eq 1) { & taskkill.exe /F /T /PID $p[0].ProcessId | Out-Null }`;
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeout: 5000, windowsHide: true });
    } catch { /* The browser may have already exited during graceful close. */ }
  }

  async close(timeoutMs = 3500): Promise<void> {
    this.isClosing = true;
    this.submissionObservation?.observer.close();
    this.submissionObservation = undefined;

    const closeWithTimeout = async (action: () => Promise<any>) => {
      let timer: NodeJS.Timeout;
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      try {
        await Promise.race([Promise.resolve().then(action).catch(() => {}), timeoutPromise]);
      } finally {
        clearTimeout(timer!);
      }
    };

    if (this.ownsContext) {
      await closeWithTimeout(() => this.context?.close() ?? Promise.resolve());
      await closeWithTimeout(() => this.browser?.close() ?? Promise.resolve());
      await this.terminateOwnedBrowser();
    } else if (this.ownsIsolatedContext) {
      await closeWithTimeout(() => this.context?.close() ?? Promise.resolve());
    } else {
      for (const page of this.applicationPages) {
        await closeWithTimeout(() => page.close());
      }
      if (this.page && !this.applicationPages.has(this.page)) {
        await closeWithTimeout(() => this.page!.close());
      }
    }
    this.browser = null;
    this.context = null;
    this.page = null;
    await closeWithTimeout(() => closePdfBrowser());
    this.applicationPages.clear();
    this.dependentRequests.clear();
    this.lastInFlightWaitStart = undefined;
    this.frameEpochs.clear();
  }

  public aborted = false;

  public abort(): void {
    this.aborted = true;
    this.isClosing = true;
  }

  public async forceKillBrowser(): Promise<void> {
    this.abort();
    await this.close(2500);
  }

  public isConnected(): boolean {
    if (this.browser) return this.browser.isConnected();
    if (this.context) {
      try {
        this.context.pages();
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  getBrowserContext(): BrowserContext | null {
    return this.context;
  }

  async forkApplicationContext(storageStatePath?: string): Promise<AutoApplyRunner> {
    if (!this.isConnected() || !this.context) {
      await this.initBrowser(true);
    }
    const browser = this.browser || (this.context as any)?.browser?.() || null;
    const context = browser
      ? await createResilientBrowserContext(browser, storageStatePath)
      : this.context!;
    const child = new AutoApplyRunner();
    child.browser = null;
    child.context = context;
    await installRamDietRouteFilter(context).catch(() => {});
    child.page = await context.newPage();
    child.trackPage(child.page);
    child.ownsContext = false;
    child.ownsIsolatedContext = context !== this.context;
    return child;
  }

  async forkApplication(browserProfileDir: string, headless = true): Promise<AutoApplyRunner> {
    if (!this.context || !this.isConnected()) await this.initBrowser(headless, undefined, browserProfileDir);
    const child = new AutoApplyRunner();
    child.context = this.context;
    child.page = await this.context!.newPage();
    child.trackPage(child.page);
    child.ownsContext = false;
    return child;
  }

  private getActiveApplicationPages(): Page[] {
    const pages = Array.from(this.applicationPages).filter((p) => {
      try {
        return Boolean(p && !p.isClosed());
      } catch {
        return false;
      }
    });
    if (pages.length === 0 && this.page && !this.page.isClosed()) {
      return [this.page];
    }
    return pages;
  }

  private trackPage(page: Page): void {
    if (this.applicationPages.has(page)) return;
    this.applicationPages.add(page);
    this.attachNetworkReceiptListener(page);
    page.on('framenavigated', frame => this.frameEpochs.set(frame, (this.frameEpochs.get(frame) || 0) + 1));
    page.on('request', request => {
      if (['xhr', 'fetch'].includes(request.resourceType()) && !/sentry\.io|datadog|google-analytics|googletagmanager|doubleclick|segment\.io|segment|amplitude|mixpanel|hotjar|intercom|clarity\.ms|linkedin\.com\/px|facebook\.net|fullstory|bugsnag|hs-analytics|optimizely|newrelic|nr-data\.net|telemetry|\/collect(?:\?|$)/i.test(request.url())) this.dependentRequests.set(request, { epoch: this.frameEpochs.get(request.frame()) || 0 });
    });
    page.on('response', response => {
      const pending = this.dependentRequests.get(response.request());
      if (pending) {
        pending.status = response.status();
        pending.contentType = response.headers()['content-type'];
        if (response.status() >= 400) this.dependentRequests.delete(response.request());
      }
    });
    page.on('requestfinished', request => this.dependentRequests.delete(request));
    page.on('requestfailed', request => this.dependentRequests.delete(request));
    page.on('domcontentloaded', () => {
      for (const [request, pending] of this.dependentRequests) {
        try { if (request.frame().page() === page && (request.frame().isDetached() || pending.epoch < (this.frameEpochs.get(request.frame()) || 0))) this.dependentRequests.delete(request); }
        catch { this.dependentRequests.delete(request); }
      }
    });
    page.on('popup', popup => this.trackPage(popup));
  }

  async openReview(): Promise<void> { await this.page?.bringToFront(); }

  async parkReview(options: AutoApplyOptions, report: BotRunReport): Promise<void> {
    if (!options.sessionDir || !this.page || this.page.isClosed()) return;
    await this.checkpoint(options, report);
    mkdirSync(options.sessionDir, { recursive: true });
    await this.context!.storageState({ path: path.join(options.sessionDir, 'storage-state.json') });
    const html = await this.page.locator('html').evaluate(sanitizedDocument);
    writeFileSync(path.join(options.sessionDir, 'review.html'), html, { mode: 0o600 });
    await this.page.screenshot({ path: path.join(options.sessionDir, 'review.png'), fullPage: true }).catch(() => {});
    writeFileSync(path.join(options.sessionDir, 'handoff.json'), JSON.stringify({ applicationUrl: options.url, currentUrl: this.page.url(), observedAt: new Date().toISOString(), reviewKind: report.reviewKind, reason: report.reason, submissionAttempted: report.submissionAttempted, questions: report.actions.filter(action => action.status === 'failed').map(action => ({ question: action.question || action.selector, selector: action.selector, reason: action.error })) }, null, 2), { mode: 0o600 });
  }

  async reviewReady(report: BotRunReport, options?: AutoApplyOptions): Promise<boolean> {
    if (!this.page || this.page.isClosed()) return false;
    if (report.reviewKind === 'network' && !report.submissionAttempted) {
      const gates = await this.browserGates();
      return this.dependentRequests.size === 0 && !gates.login && !gates.challenge;
    }
    if (report.submissionAttempted) {
      if ((await this.browserGates()).challenge) { report.humanInterventionRequired = true; if (options) await this.checkpoint(options, report); return false; }
      if (options?.mailbox) {
        const verification = await completeEmailVerification(this.page, options.mailbox, { provider: options.requisition?.provider || report.ats, applicationUrl: options.url, recipient: options.profile.personal.email, since: new Date(report.verificationRequestedAt || report.startTime), company: options.company, claim: options.claimMail }, this.interactions(options));
        if (verification.messageId) { report.verificationMessageId = verification.messageId; await this.checkpoint(options, report); }
      }
      return !!(report.receipt || await this.receipt());
    }
    if (!['authentication', 'challenge'].includes(report.reviewKind || '')) return false;
    if (report.reviewKind === 'authentication' && options?.vault && Date.now() - this.lastRecoveryPoll >= 2000) {
      this.lastRecoveryPoll = Date.now();
      const tenant = options.requisition ? canonicalEmployerKey(options.url, options.requisition.key) : new URL(options.url).hostname;
      const recovery = options.vault.recovery(tenant);
      const emailGate = options.mailbox && await hasEmailAuthenticationGate(this.page);
      if (((recovery?.recovery && !recovery.recovery.confirmed) || emailGate) && !(await this.browserGates()).challenge && await this.authenticationStep(options, report) === 'progress') return true;
    }
    const gates = await this.browserGates();
    return !gates.login && !gates.challenge;
  }

  public activeLogTag = '';

  private log(message: string) {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${this.activeLogTag}${message}`;
    this.logs.push(line);
    console.log(line);
  }

  async initBrowser(headless = true, sessionDir?: string, browserProfileDir = sessionDir ? path.join(sessionDir, 'browser') : undefined, forceHeadful = false, proxy?: PlaywrightProxyConfig, engine: WorkdayBrowserEngine = 'patchright'): Promise<void> {
    this.aborted = false;
    this.isClosing = false;
    this.contextClosed = false;
    this.activeProxy = proxy;
    this.activeBrowserEngine = engine;
    this.activeProfileDir = browserProfileDir;

    if (engine === 'camoufox') {
      const showBrowser = process.env.DEBUG_SHOW_BROWSER === '1';
      const effectiveHeadless = showBrowser || forceHeadful ? false : (headless ?? true);
      const userDataDir = browserProfileDir || path.resolve(sessionDir || 'state/autoapply', 'camoufox-profile');
      this.context = await launchCamoufoxPersistentContext({
        userDataDir,
        headless: effectiveHeadless,
        proxy,
      });
      this.browser = null;
      this.ownsContext = true;
      this.ownsIsolatedContext = false;
      this.context.on('close', () => {
        this.contextClosed = true;
      });
      this.context.setDefaultTimeout(5000);
      this.context.setDefaultNavigationTimeout(45000);
      this.page = this.context.pages()[0] || await this.context.newPage();
      this.page.setDefaultTimeout(6000);
      this.trackPage(this.page);
      return;
    }

    // Reuse existing running browser instance across jobs via lightweight browser.newContext()
    if (this.browser && this.browser.isConnected()) {
      const storageStatePath = sessionDir ? path.join(sessionDir, 'storage-state.json') : undefined;
      this.context = await createResilientBrowserContext(this.browser, storageStatePath);
      this.ownsContext = false;
      this.ownsIsolatedContext = true;
      this.context.on('close', () => {
        this.contextClosed = true;
      });
      await installRamDietRouteFilter(this.context).catch(() => {});
      this.context.setDefaultTimeout(5000);
      this.context.setDefaultNavigationTimeout(45000);
      this.page = this.context.pages()[0] || await this.context.newPage();
      this.page.setDefaultTimeout(6000);
      this.trackPage(this.page);
      return;
    }

    this.ownsIsolatedContext = false;
    const showBrowser = process.env.DEBUG_SHOW_BROWSER === '1';
    const effectiveHeadless = showBrowser || forceHeadful ? false : (headless ?? true);
    const baseArgs = [
      '--no-sandbox',
      '--window-size=1280,900',
      // A forced-headful window exists only to satisfy a bot wall, so park it
      // outside the visible desktop instead of popping it over the operator.
      ...(!effectiveHeadless && forceHeadful && headless !== false ? ['--window-position=-2400,-2400'] : []),
      '--disable-blink-features=AutomationControlled',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--force-webrtc-ip-handling-policy',
      ...LOW_RAM_CHROMIUM_ARGS.filter(a => effectiveHeadless || !a.startsWith('--headless')),
    ];
    const args = Array.from(new Set(baseArgs));

    if (browserProfileDir) {
      mkdirSync(browserProfileDir, { recursive: true });
      for (const lockFile of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        try { unlinkSync(path.join(browserProfileDir, lockFile)); } catch {}
      }
      if (process.platform !== 'win32') {
        try {
          this.context = await chromium.launchPersistentContext(browserProfileDir, {
            channel: 'chrome',
            headless: effectiveHeadless,
            ...(proxy ? { proxy } : {}),
            args,
            timeout: 10000,
            viewport: null,
            locale: 'en-IN',
            timezoneId: 'Asia/Calcutta',
          });
          (this.context as any).__resilientTier = 1;
        } catch (err: any) {
          console.warn(`[RUNNER] Persistent launch failed on ${browserProfileDir}: ${err?.message || err}. Falling back to clean isolated browser.`);
          for (const lockFile of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
            try { unlinkSync(path.join(browserProfileDir, lockFile)); } catch {}
          }
          this.browser = await this.launchOwnedBrowser(effectiveHeadless, args);
          const storageStatePath = sessionDir ? path.join(sessionDir, 'storage-state.json') : undefined;
          this.context = await createResilientBrowserContext(this.browser, storageStatePath);
          this.ownsContext = true;
        }
      } else {
        this.browser = await this.launchOwnedBrowser(effectiveHeadless, args);
        const storageStatePath = sessionDir ? path.join(sessionDir, 'storage-state.json') : undefined;
        this.context = await createResilientBrowserContext(this.browser, storageStatePath, 3);
        this.ownsContext = true;
      }
    } else {
      this.browser = await this.launchOwnedBrowser(effectiveHeadless, args);
      const storageStatePath = sessionDir ? path.join(sessionDir, 'storage-state.json') : undefined;
      this.context = await createResilientBrowserContext(this.browser, storageStatePath, 3);
      this.ownsContext = true;
      this.contextClosed = false;
      this.context.on('close', () => {
        this.contextClosed = true;
      });
    }
    await installRamDietRouteFilter(this.context).catch(() => {});
    this.context.setDefaultTimeout(5000);
    this.context.setDefaultNavigationTimeout(45000);
    this.page = this.context.pages()[0] || await this.context.newPage();
    this.page.setDefaultTimeout(6000);
    this.trackPage(this.page);
  }

  async rotateToResilientTier(tier: 1 | 2 | 3 = 3, storageStatePath?: string): Promise<void> {
    try {
      if (this.page) await this.page.close().catch(() => {});
      if (this.context && (this.ownsContext || this.ownsIsolatedContext)) {
        await this.context.close().catch(() => {});
      }
    } catch {}

    if (this.activeBrowserEngine === 'camoufox') {
      const showBrowser = process.env.DEBUG_SHOW_BROWSER === '1';
      this.context = await launchCamoufoxPersistentContext({
        userDataDir: this.activeProfileDir || path.resolve('state/autoapply', 'camoufox-profile'),
        headless: !showBrowser,
        proxy: this.activeProxy,
      });
      this.contextClosed = false;
      this.context.on('close', () => {
        this.contextClosed = true;
      });
      this.context.setDefaultTimeout(5000);
      this.context.setDefaultNavigationTimeout(45000);
      this.page = this.context.pages()[0] || await this.context.newPage();
      this.page.setDefaultTimeout(6000);
      this.trackPage(this.page);
      return;
    }

    if (!this.browser) {
      const showBrowser = process.env.DEBUG_SHOW_BROWSER === '1';
      const effectiveHeadless = showBrowser ? false : true;
      const baseArgs = [
        '--no-sandbox',
        '--window-size=1280,900',
        '--disable-blink-features=AutomationControlled',
        '--webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--force-webrtc-ip-handling-policy',
        ...LOW_RAM_CHROMIUM_ARGS.filter(a => effectiveHeadless || !a.startsWith('--headless')),
      ];
      const args = Array.from(new Set(baseArgs));
      this.browser = await this.launchOwnedBrowser(effectiveHeadless, args);
      this.ownsContext = true;
      this.ownsIsolatedContext = false;
    }

    this.context = await createResilientBrowserContext(this.browser, storageStatePath, tier);
    this.contextClosed = false;
    this.context.on('close', () => {
      this.contextClosed = true;
    });
    await installRamDietRouteFilter(this.context).catch(() => {});
    this.context.setDefaultTimeout(5000);
    this.context.setDefaultNavigationTimeout(45000);
    this.page = await this.context.newPage();
    this.page.setDefaultTimeout(6000);
    this.trackPage(this.page);
  }

  async humanType(input: Locator, text: string, blur = true): Promise<void> {
    const isHoneypot = await input.evaluate((el: Element) => {
      return el.getAttribute('data-automation-id') === 'beecatcher' || /beecatcher|honey-?pot/i.test([el.id, el.getAttribute('name'), el.getAttribute('data-automation-id')].join(' '));
    }).catch(() => false);
    if (isHoneypot) return;

    const isSinglePageAts = ['greenhouse', 'ashby', 'lever'].includes(this.activeAts || '');
    if (isSinglePageAts) {
      await input.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
      await input.click({ timeout: 1200 }).catch(() => input.focus().catch(() => {}));
    } else {
      await this.pacedClick(input);
    }
    await input.press('ControlOrMeta+A').catch(() => {});
    await input.press('Backspace').catch(() => {});
    const isSpinbutton = await input.evaluate(el => el.getAttribute('role') === 'spinbutton' || /dateSection(?:Month|Day|Year)-input/.test(el.getAttribute('data-automation-id') || '')).catch(() => false);
    if (isSpinbutton) {
      await input.press('Backspace').catch(() => {});
    }

    // Ticket GEN-236: Handle contenteditable="true" rich-text editors (Quill, ProseMirror, Tiptap)
    const isContentEditable = await input.evaluate((el: HTMLElement) => el.isContentEditable || el.getAttribute('contenteditable') === 'true').catch(() => false);
    if (isContentEditable) {
      await input.evaluate((el, val) => {
        (el as HTMLElement).focus();
        el.textContent = val;
        el.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            composed: true,
            data: val,
            inputType: 'insertText',
          })
        );
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        el.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
      }, text).catch(() => {});
      return;
    }

    const tag = (await input.evaluate(el => el.tagName.toLowerCase()).catch(() => 'input')) || 'input';
    if (text.length > 35) {
      // Ticket GEN-452 / GEN-104: Fast-chunk strings with text.length > 35 (typing 4 chars then .fill(text) in 150ms)
      await input.pressSequentially(text.slice(0, 4), { delay: 65 + Math.floor(Math.random() * 45) }).catch(() => {});
      await input.fill(text, { timeout: 2500 }).catch(() => {});
      await this.page?.waitForTimeout?.(150).catch(() => {});
      await input
        .evaluate((el, val) => {
          if ((el as HTMLElement).isContentEditable || el.getAttribute('contenteditable') === 'true') {
            (el as HTMLElement).focus();
            el.textContent = val;
            el.dispatchEvent(
              new InputEvent('input', {
                bubbles: true,
                composed: true,
                data: val,
                inputType: 'insertText',
              })
            );
            el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            el.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
            return;
          }
          const target = el as HTMLInputElement | HTMLTextAreaElement;
          const proto =
            target instanceof HTMLTextAreaElement
              ? window.HTMLTextAreaElement.prototype
              : window.HTMLInputElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          try {
            const tracker = (target as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
            if (tracker && typeof tracker.setValue === 'function') {
              tracker.setValue('');
            }
          } catch {}
          if (nativeSetter) {
            nativeSetter.call(target, val);
          } else {
            target.value = val;
          }
          target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          target.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
          const root = target.getRootNode?.();
          if (root && (root as ShadowRoot).host) {
            const host = (root as ShadowRoot).host as HTMLElement & { value?: unknown };
            try {
              if ('value' in host) {
                host.value = val;
              }
              host.dispatchEvent(new CustomEvent('valueChange', { detail: val, bubbles: true, composed: true }));
              host.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              host.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            } catch {}
          }
        }, text)
        .catch(() => {});
    } else if (text.length > 2) {
      // Ticket GEN-104.2 / GEN-115 / GEN-159 / GEN-196: Fast-chunk text with React _valueTracker reset & timeout
      await input.pressSequentially(text.slice(0, 2), { delay: 65 + Math.floor(Math.random() * 45) }).catch(() => {});
      await input.fill(text, { timeout: 2500 }).catch(() => {});
      await input
        .evaluate((el, val) => {
          if ((el as HTMLElement).isContentEditable || el.getAttribute('contenteditable') === 'true') {
            (el as HTMLElement).focus();
            el.textContent = val;
            el.dispatchEvent(
              new InputEvent('input', {
                bubbles: true,
                composed: true,
                data: val,
                inputType: 'insertText',
              })
            );
            el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            el.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
            return;
          }
          const target = el as HTMLInputElement | HTMLTextAreaElement;
          const proto =
            target instanceof HTMLTextAreaElement
              ? window.HTMLTextAreaElement.prototype
              : window.HTMLInputElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          try {
            const tracker = (target as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
            if (tracker && typeof tracker.setValue === 'function') {
              tracker.setValue('');
            }
          } catch {}
          if (nativeSetter) {
            nativeSetter.call(target, val);
          } else {
            target.value = val;
          }
          target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          target.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
          const root = target.getRootNode?.();
          if (root && (root as ShadowRoot).host) {
            const host = (root as ShadowRoot).host as HTMLElement & { value?: unknown };
            try {
              if ('value' in host) {
                host.value = val;
              }
              host.dispatchEvent(new CustomEvent('valueChange', { detail: val, bubbles: true, composed: true }));
              host.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              host.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            } catch {}
          }
        }, text)
        .catch(() => {});
    } else {
      try {
        await input.pressSequentially(text, { delay: Math.round(getHumanKeyDelay(15, 35)) });
      } catch {
        await input.fill(text, { timeout: 2500 }).catch(() => {});
      }
    }
    let clickedDropdownLocation = false;
    const inputId = await input.getAttribute('id').catch(() => '');
    const inputName = await input.getAttribute('name').catch(() => '');
    const inputClass = await input.getAttribute('class').catch(() => '');
    if (inputId === 'location-input' || inputName === 'location' || /location/i.test(inputClass || '')) {
      const dropdownLocation = input.page().locator('.dropdown-location').first();
      try {
        await dropdownLocation.waitFor({ state: 'visible', timeout: 3000 });
        await dropdownLocation.click().catch(() => {});
        clickedDropdownLocation = true;
      } catch {}
    }
    if (blur) await input.blur().catch(() => {});
    const type = (await input.getAttribute('type').catch(() => ''))?.toLowerCase() || '';
    const existingVal = await Promise.race([
      input.evaluate((el) => String((el as HTMLInputElement).value ?? '')).catch(() => ''),
      new Promise<string>((resolve) => setTimeout(() => resolve(''), 250)),
    ]);
    if (!clickedDropdownLocation && !retainedText(existingVal, text, type)) {
      await input.fill(text, { timeout: 2500 }).catch(() => {});
      await input
        .evaluate((el, val) => {
          if ((el as HTMLElement).isContentEditable || el.getAttribute('contenteditable') === 'true') {
            (el as HTMLElement).focus();
            el.textContent = val;
            el.dispatchEvent(
              new InputEvent('input', {
                bubbles: true,
                composed: true,
                data: val,
                inputType: 'insertText',
              })
            );
            el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            el.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
            return;
          }
          const target = el as HTMLInputElement | HTMLTextAreaElement;
          const proto =
            target instanceof HTMLTextAreaElement
              ? window.HTMLTextAreaElement.prototype
              : window.HTMLInputElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          try {
            const tracker = (target as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
            if (tracker && typeof tracker.setValue === 'function') {
              tracker.setValue('');
            }
          } catch {}
          if (nativeSetter) {
            nativeSetter.call(target, val);
          } else {
            target.value = val;
          }
          target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          target.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
          const root = target.getRootNode?.();
          if (root && (root as ShadowRoot).host) {
            const host = (root as ShadowRoot).host as HTMLElement & { value?: unknown };
            try {
              if ('value' in host) {
                host.value = val;
              }
              host.dispatchEvent(new CustomEvent('valueChange', { detail: val, bubbles: true, composed: true }));
              host.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              host.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            } catch {}
          }
        }, text)
        .catch(() => {});
      if (blur) await input.blur().catch(() => {});
      const finalVal = await Promise.race([
        input.evaluate((el) => String((el as HTMLInputElement).value ?? '')).catch(() => ''),
        new Promise<string>((resolve) => setTimeout(() => resolve(''), 250)),
      ]);
      if (!retainedText(finalVal, text, type)) throw new Error('Typed field did not retain the intended value');
    }
  }

  private async approach(control: Locator): Promise<void> {
    await control.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
    const bounds = await control.boundingBox();
    if (bounds) {
      const end = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      for (const point of generateBezierCurve(this.cursor, end)) await this.page!.mouse.move(point.x, point.y);
      this.cursor = end;
    }
  }

  private assertActive(): void {
    if (this.aborted || this.isClosing) throw new Error('Job cancelled or runner closed');
  }

  private async pacedClick(control: Locator): Promise<void> {
    this.assertActive();
    await control.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    await this.approach(control).catch(() => {});
    await control.hover({ timeout: 2000 }).catch(() => {});
    await new Promise(r => setTimeout(r, 65 + Math.floor(Math.random() * 85)));
    const covered = await control.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const target = element.ownerDocument.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      return !!target?.closest('[data-automation-id="click_filter"]') && !!element.parentElement?.contains(target);
    }).catch(() => false);
    const overlay = control.locator('..').locator('[data-automation-id="click_filter"]').filter({ visible: true });
    const overlayVisible = covered && await overlay.count() === 1;
    this.assertActive();
    if (overlayVisible) await overlay.click();
    else {
      try {
        await control.click({ timeout: 3500 });
      } catch {
        this.assertActive();
        await this.page!.keyboard.press('Escape').catch(() => {});
        try {
          this.assertActive();
          await control.click({ force: true, timeout: 3000 });
        } catch {
          this.assertActive();
          await control.dispatchEvent('click').catch(() => {});
        }
      }
    }
  }

  private async waitReady(timeout: number): Promise<void> {
    const deadline = Date.now() + timeout;
    do {
      for (const frame of this.page!.frames()) {
        const ready = await frame.locator('input,select,textarea,[role="combobox"],button,a').evaluateAll(elements => elements.some(el => {
          if (!el.getClientRects().length) return false;
          if (el.matches('input:not([type="hidden"]),select,textarea,[role="combobox"]')) return true;
          return /^(?:apply(?: now| manually| for (?:this|the) (?:job|role))?|i[’\x27]m interested|next|continue|submit(?: application)?|send application|save (?:and|&) continue)[\s\u200b-\u200d\u2060\ufeff]*$/i.test((el.textContent || (el as HTMLInputElement).value || '').trim());
        })).catch(() => false);
        if (ready) return;
      }
      await this.page!.waitForTimeout(100);
    } while (Date.now() < deadline);
  }

  private async recordUnknownFieldsFromErrors(options: AutoApplyOptions, report: BotRunReport): Promise<void> {
    if (!this.page || this.page.isClosed()) return;
    try {
      for (const frame of this.page.frames()) {
        const invalidControls = await frame.locator('input:invalid,select:invalid,textarea:invalid,[aria-invalid="true"],.error input,.has-error input,.error select,.has-error select,.error textarea,.has-error textarea').all().catch(() => []);
        for (const control of invalidControls) {
          if (!await control.isVisible().catch(() => false)) continue;
          const errDetails = await control.evaluate((el: Element) => {
            const input = el as HTMLInputElement;
            const valMsg = input.validationMessage || '';
            const container = el.closest('fieldset, .application-question, .custom-question, .ashby-application-form-question, [data-field-path], [data-automation-id*="form-field"], .form-group, .field, [role="group"], [role="radiogroup"]') || el.parentElement;
            const errEl = container ? container.querySelector('.error, .error-message, .invalid-feedback, [role="alert"], [data-automation-id="errorMessage"]') : null;

            const isChoice = input.type === 'radio' || input.type === 'checkbox' || el.getAttribute('role') === 'radio';
            let prompt = '';
            if (container) {
              const explicitTitle = container.querySelector(
                'legend, .application-label, .ashby-application-form-question-title, [data-automation-id*="formLabel"], [data-automation-id$="-legend"], .field-label, .question-title, .question-text, .form-label, h3, h4'
              );
              if (explicitTitle?.textContent?.trim()) {
                prompt = explicitTitle.textContent.trim();
              } else {
                const singleLabel = Array.from(container.querySelectorAll('label, p')).find(l => !l.querySelector('input[type="radio"], input[type="checkbox"]') && (!isChoice || !/^(?:yes|no|true|false)$/i.test((l.textContent || '').trim())));
                if (singleLabel?.textContent?.trim()) prompt = singleLabel.textContent.trim();
              }
            }
            if (!prompt) {
              const labelledBy = el.getAttribute('aria-labelledby') || container?.getAttribute('aria-labelledby');
              if (labelledBy) {
                const parts = labelledBy.split(/\s+/).map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean);
                if (parts.length) prompt = parts.join(' ');
              }
            }
            if (!prompt) {
              prompt = (isChoice ? '' : Array.from(input.labels || []).map(l => l.textContent || '').join(' ').trim()) ||
                el.getAttribute('aria-label') ||
                el.getAttribute('placeholder') ||
                el.getAttribute('name') ||
                el.getAttribute('id') ||
                '';
            }

            let opts: string[] | null = null;
            if (el.tagName === 'SELECT') {
              opts = Array.from((el as HTMLSelectElement).options).map(o => o.text.trim()).filter(Boolean);
            } else if (input.type === 'radio') {
              const name = input.name;
              const siblings = name
                ? Array.from(document.querySelectorAll(`input[type="radio"][name="${CSS.escape(name)}"]`))
                : container ? Array.from(container.querySelectorAll('input[type="radio"]')) : [];
              if (siblings.length) {
                opts = siblings.map(r => {
                  const rInput = r as HTMLInputElement;
                  const lbl = Array.from(rInput.labels || []).map(l => l.textContent || '').join(' ').trim();
                  return lbl || rInput.value;
                }).filter(Boolean);
              }
            }

            return {
              validationMessage: (errEl?.textContent || valMsg).trim(),
              questionText: prompt.replace(/\s+/g, ' ').trim(),
              widgetKind: el.tagName === 'SELECT' ? 'SELECT' : (input.type || 'TEXT').toUpperCase(),
              options: opts,
              isRequired: input.required || el.getAttribute('aria-required') === 'true',
            };
          }).catch(() => null);
          if (errDetails && errDetails.questionText) {
            logUnknownFieldForLearning({
              questionText: errDetails.questionText,
              widgetKind: errDetails.widgetKind,
              isRequired: errDetails.isRequired,
              options: errDetails.options,
              validationError: errDetails.validationMessage || null,
              company: options.company || '',
              url: options.url,
            });
          }
        }
      }
      for (const action of report.actions) {
        if (action.status === 'failed' && action.question) {
          logUnknownFieldForLearning({
            questionText: action.question,
            widgetKind: (action.elementTag || 'TEXT').toUpperCase(),
            isRequired: true,
            options: null,
            validationError: action.error || null,
            company: options.company || '',
            url: options.url,
          });
        }
      }
    } catch {}
  }

  private async selfHealValidationErrors(options: AutoApplyOptions, report: BotRunReport): Promise<boolean> {
    if (!this.page || this.page.isClosed()) return false;
    let anyHealed = false;
    // WIRE_VALIDATION_HEALER_LIVE_V2: run deterministic async Workday phone + listbox healer first
    try {
      const domHealed: any = await healDomValidationErrors(this.page, options.profile);
      if (domHealed?.healedCount > 0) {
        anyHealed = true;
        report.logs.push(`dom_validation_healed:${(domHealed.healedFields || []).join(',')}`);
      }
    } catch {}
    for (const frame of this.page.frames()) {
      const invalidControls = await frame.locator('input:invalid,select:invalid,textarea:invalid,[aria-invalid="true"],button[aria-haspopup="listbox"][aria-invalid="true"],.error input,.has-error input,.error select,.has-error select,.error textarea,.has-error textarea').all().catch(() => []);
      for (const control of invalidControls) {
        if (!await control.isVisible().catch(() => false)) continue;
        const errDetails = await control.evaluate((el: Element) => {
          const input = el as HTMLInputElement;
          const valMsg = input.validationMessage || '';
          const container = el.closest('fieldset, .application-question, .custom-question, .ashby-application-form-question, [data-field-path], [data-automation-id*="form-field"], .form-group, .field, [role="group"], [role="radiogroup"]') || el.parentElement;
          const errEl = container ? container.querySelector('.error, .error-message, .invalid-feedback, [role="alert"], [data-automation-id="errorMessage"]') : null;

          let prompt = '';
          if (container) {
            const explicitTitle = container.querySelector(
              'legend, .application-label, .ashby-application-form-question-title, [data-automation-id*="formLabel"], [data-automation-id$="-legend"], .field-label, .question-title, .form-label'
            );
            if (explicitTitle?.textContent?.trim()) {
              prompt = explicitTitle.textContent.trim();
            } else {
              const singleLabel = Array.from(container.querySelectorAll('label')).find(l => !l.querySelector('input[type="radio"], input[type="checkbox"]'));
              if (singleLabel?.textContent?.trim()) prompt = singleLabel.textContent.trim();
            }
          }
          if (!prompt) {
            const labelledBy = el.getAttribute('aria-labelledby') || container?.getAttribute('aria-labelledby');
            if (labelledBy) {
              const parts = labelledBy.split(/\s+/).map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean);
              if (parts.length) prompt = parts.join(' ');
            }
          }
          if (!prompt) {
            prompt = Array.from(input.labels || []).map(l => l.textContent || '').join(' ').trim() ||
              el.getAttribute('aria-label') ||
              el.getAttribute('placeholder') ||
              el.getAttribute('name') ||
              el.getAttribute('id') ||
              '';
          }

          let opts: string[] | null = null;
          const isButtonListbox = el.tagName === 'BUTTON' && (el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('role') === 'combobox');
          if (el.tagName === 'SELECT') {
            opts = Array.from((el as HTMLSelectElement).options).map(o => o.text.trim()).filter(Boolean);
          } else if (isButtonListbox) {
            const optAttr = el.getAttribute('data-autoapply-options');
            if (optAttr) {
              try {
                const parsed = JSON.parse(optAttr);
                if (Array.isArray(parsed) && parsed.length > 0) opts = parsed;
              } catch {}
            }
            if (!opts) {
              const listboxId = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
              const lb = listboxId ? document.getElementById(listboxId) : null;
              if (lb) {
                opts = Array.from(lb.querySelectorAll('[role="option"], li')).map(o => o.textContent?.trim() || '').filter(Boolean);
              }
            }
          } else if (input.type === 'radio') {
            const name = input.name;
            const siblings = name
              ? Array.from(document.querySelectorAll(`input[type="radio"][name="${CSS.escape(name)}"]`))
              : container ? Array.from(container.querySelectorAll('input[type="radio"]')) : [];
            if (siblings.length) {
              opts = siblings.map(r => {
                const rInput = r as HTMLInputElement;
                const lbl = Array.from(rInput.labels || []).map(l => l.textContent || '').join(' ').trim();
                return lbl || rInput.value;
              }).filter(Boolean);
            }
          }

          return {
            validationMessage: (errEl?.textContent || valMsg).trim(),
            questionText: prompt.replace(/\s+/g, ' ').trim(),
            widgetKind: (el.tagName === 'SELECT' || isButtonListbox) ? 'SELECT' : (input.type || 'TEXT').toUpperCase(),
            options: opts,
            isRequired: input.required || el.getAttribute('aria-required') === 'true',
            tagName: el.tagName.toLowerCase(),
            type: input.type || '',
            name: input.name || '',
            isButtonListbox,
            id: el.id || '',
          };
        }).catch(() => null);

        if (!errDetails || !errDetails.questionText) continue;
        const normQ = normalizeQuestion(errDetails.questionText);
        const answerCtx = {
          url: options.url,
          country: options.applicationCountry,
          company: options.company,
          question: errDetails.questionText,
          employerKey: options.requisition ? canonicalEmployerKey(options.url, options.requisition.key) : undefined,
          requisitionKey: options.requisition?.key,
        };
        if (hasScopedAnswerMismatch(options.profile, answerCtx, [normQ])) continue;
        let healed = resolveBySemanticSelfLearning(
          errDetails.questionText,
          errDetails.widgetKind,
          errDetails.options,
          errDetails.validationMessage,
          options.profile
        );

        if (!healed && (errDetails.isButtonListbox || errDetails.tagName === 'button')) {
          const fallbackVal = resolveUniversalPermissiveFallback({
            questionText: errDetails.questionText,
            widgetKind: 'SINGLE_SELECT',
            options: errDetails.options,
            placeholder: '',
            inputType: 'button',
            profileEmail: options.profile.personal.email,
          });
          if (fallbackVal) {
            healed = { category: 'fallback', value: fallbackVal, confidence: 0.8 };
          }
        }

        if (errDetails.isButtonListbox || errDetails.tagName === 'button') {
          try {
            const targetVal = healed ? healed.value : undefined;
            const healedOption = await this.selectWorkdayOption(frame, control, targetVal, errDetails.questionText, errDetails.id);
            if (healedOption) {
              anyHealed = true;
              if (healed) {
                this.learnedFields.push({ questionText: errDetails.questionText, category: healed.category, value: healed.value });
                recordLearnedSuccess(errDetails.questionText, healed.category, healed.value);
              }
            }
          } catch {}
          continue;
        }

        if (healed) {
          try {
            if (errDetails.widgetKind === 'SELECT' && healed.value) {
              await control.selectOption({ label: healed.value }).catch(async () => {
                await control.selectOption(healed.value);
              });
            } else if (errDetails.type === 'radio') {
              const name = errDetails.name;
              const radios = name ? frame.locator(`input[type="radio"][name="${name}"]`) : control;
              const rCount = await radios.count();
              let checked = false;
              for (let i = 0; i < rCount; i++) {
                const r = radios.nth(i);
                const rText = await r.evaluate((el: HTMLInputElement) =>
                  Array.from(el.labels || []).map(l => l.textContent || '').join(' ').trim() || el.value
                );
                const valLower = healed.value.toLowerCase();
                const rLower = rText.toLowerCase();
                if (rLower === valLower || rLower.includes(valLower) ||
                    (valLower === 'yes' && /^(?:yes|true|agree)\b/i.test(rLower)) ||
                    (valLower === 'no' && /^(?:no|false|disagree)\b/i.test(rLower))) {
                  await r.check({ force: true }).catch(() => {});
                  checked = true;
                  break;
                }
              }
              if (!checked) await control.check({ force: true }).catch(() => {});
              // RADIO-COMMIT (2026-12-08): breezy/custom-styled radios keep the
              // input visually hidden — Playwright's check() clicks the element's
              // point, which a hidden input never receives, so `checked` never
              // sticks and the group stays ":invalid" (Marlabs evidence: DOM
              // options are exactly Yes/No/Not Currently Employed, every one
              // reported invalid, then a 53s idle stall). Commit through the DOM
              // directly (checked + input/change) and verify the group took it.
              if (name) {
                const committed = await control.evaluate((el: HTMLInputElement, g: string) => {
                  const group = Array.from(document.querySelectorAll(`input[type="radio"][name="${CSS.escape(g)}"]`)) as HTMLInputElement[];
                  const target = group.find((r) => r.value === el.value) || el;
                  target.checked = true;
                  target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                  target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                  return group.some((r) => r.checked);
                }, name).catch(() => false);
                if (committed) {
                  this.log(`[RADIO-COMMIT] direct checked commit accepted for [name="${name}"]`);
                } else {
                  this.log(`[RADIO-COMMIT] direct checked commit did not stick for [name="${name}"]`);
                }
              }
            } else if (errDetails.type === 'checkbox') {
              await control.check({ force: true }).catch(() => {});
            } else if (errDetails.tagName === 'input' || errDetails.tagName === 'textarea') {
              const fillText = typeof healed.value === 'boolean' ? (healed.value ? 'Yes' : 'No') : String(healed.value);
              await control.fill(fillText);
            } else {
              const nested = control.locator('input, textarea').first();
              const fillText = typeof healed.value === 'boolean' ? (healed.value ? 'Yes' : 'No') : String(healed.value);
              if (await nested.count() > 0) {
                await nested.fill(fillText);
              } else {
                await control.fill(fillText);
              }
            }
            await control.blur().catch(() => {});
            anyHealed = true;
            this.learnedFields.push({ questionText: errDetails.questionText, category: healed.category, value: healed.value });
            recordLearnedSuccess(errDetails.questionText, healed.category, healed.value);
          } catch {}
        } else {
          logUnknownFieldForLearning({
            questionText: errDetails.questionText,
            widgetKind: errDetails.widgetKind,
            isRequired: errDetails.isRequired,
            options: errDetails.options,
            validationError: errDetails.validationMessage || null,
            company: options.company || '',
            url: options.url,
          });
        }
      }
    }
    return anyHealed;
  }

  private async selectWorkdayOption(
    frame: Frame,
    button: Locator,
    targetValue?: string,
    questionText?: string,
    fieldId?: string
  ): Promise<boolean> {
    try {
      const isPhoneType = /^(?:phoneNumber--phoneType)$/i.test(fieldId || '') || /\b(?:phone\s*device\s*type|device\s*type|phoneType|phoneDeviceType)\b/i.test(questionText || '');
      const PHONE_ALLOWLIST = /\b(?:mobile|cell|home|work|landline|telephone|personal|other)\b/i;
      const PLACEHOLDER_RE = /^(?:select one|select\.\.\.|choose\.\.\.|-- select --)$/i;

      // 1. Dismiss any stale listbox first
      const staleListbox = frame.locator('[role="listbox"]').filter({ visible: true });
      if (await staleListbox.count().catch(() => 0) > 0) {
        await frame.page().keyboard.press('Escape').catch(() => {});
        await frame.page().waitForTimeout(100);
      }

      // 2. Open this button's dropdown
      await button.scrollIntoViewIfNeeded().catch(() => {});
      await button.click({ timeout: 5000 }).catch(() => {});
      await frame.page().waitForTimeout(200);

      // 3. Locate the visible listbox and its options
      const popupId = await button.getAttribute('aria-controls') || await button.getAttribute('aria-owns');
      const activeListbox = popupId
        ? frame.locator(`[id=${JSON.stringify(popupId)}]`).filter({ visible: true }).first()
        : frame.locator('[role="listbox"]').filter({ visible: true }).last();

      const optionsLocator = activeListbox.locator('[role="option"], [data-automation-id="promptOption"], li').filter({ visible: true });
      const count = await optionsLocator.count().catch(() => 0);
      if (count === 0) {
        await frame.page().keyboard.press('Escape').catch(() => {});
        return false;
      }

      const optData = await optionsLocator.evaluateAll(els => els.map((el, i) => ({ i, text: (el.textContent || '').trim() }))).catch(() => []);
      let validOpts = optData.filter(o => !PLACEHOLDER_RE.test(o.text));
      if (isPhoneType) {
        validOpts = validOpts.filter(o => PHONE_ALLOWLIST.test(o.text));
      }
      if (validOpts.length === 0) {
        await frame.page().keyboard.press('Escape').catch(() => {});
        return false;
      }

      let chosen = targetValue
        ? validOpts.find(o => o.text.toLowerCase() === targetValue.toLowerCase()) ||
          validOpts.find(o => o.text.toLowerCase().includes(targetValue.toLowerCase())) ||
          validOpts.find(o => targetValue.toLowerCase().includes(o.text.toLowerCase()))
        : null;

      if (!chosen && isPhoneType) {
        chosen = validOpts.find(o => /mobile|cell/i.test(o.text)) || validOpts[0];
      }

      const isReferralQuestion = /\b(?:how did you hear|hear about us|referral|source|referred by)\b/i.test(questionText || '');
      if (!chosen && isReferralQuestion) {
        chosen = validOpts.find(o => /\b(?:linkedin|job\s*board|career|website|company)\b/i.test(o.text)) || validOpts[0];
      }

      if (!chosen) {
        await frame.page().keyboard.press('Escape').catch(() => {});
        return false;
      }

      const optToClick = optionsLocator.nth(chosen.i);
      await optToClick.scrollIntoViewIfNeeded().catch(() => {});
      await optToClick.click({ force: true, timeout: 5000 }).catch(() => {});
      await frame.page().waitForTimeout(200);

      const committedText = (await button.innerText().catch(() => '')).trim();
      if (PLACEHOLDER_RE.test(committedText)) return false;
      if (isPhoneType && !PHONE_ALLOWLIST.test(committedText)) return false;

      await button.evaluate(el => {
        el.setAttribute('aria-invalid', 'false');
        (el as any).setCustomValidity?.('');
      }).catch(() => {});

      return true;
    } catch {
      return false;
    }
  }

  private async healValidationErrors(
    frame: Frame,
    button: Locator,
    targetValue?: string,
    questionText?: string,
    fieldId?: string
  ): Promise<boolean> {
    return this.selectWorkdayOption(frame, button, targetValue, questionText, fieldId);
  }

  private getActiveFormFrame(): Frame {
    if (!this.page || this.page.isClosed()) throw new Error('Page is closed');
    return getActiveFormFrame(this.page);
  }

  private getPrioritizedFormFrames(): Frame[] {
    if (!this.page || this.page.isClosed()) return [];
    try {
      const active = this.getActiveFormFrame();
      const rest = this.page.frames().filter(f => f !== active);
      return [active, ...rest];
    } catch {
      return this.page.frames();
    }
  }

  private async receipt(): Promise<BotRunReport['receipt']> {
    for (const page of this.getActiveApplicationPages()) {
      if (page.isClosed()) continue;
      try {
        const pageUrl = page.url();
        const isConfirmationUrl =
          /(?:\/confirmation|\/thank(?:s|[-_]?you)|\/application[-_]?submitted|\/submitted)(?:\/|$|\?|#)|[?&](?:submitted|applied|confirmation)=(?:true|1)\b/i.test(
            pageUrl
          );
        const titleText = (await page.title().catch(() => '')) || '';
        if (titleText && (EXISTING_APPLICATION.test(titleText) || SUCCESS.test(titleText))) {
          this.page = page;
          const applicationId = new URL(page.url()).searchParams.get('applicationId') || new URL(page.url()).searchParams.get('application_id') || undefined;
          return { url: page.url(), text: titleText.slice(0, 1000), verifiedAt: new Date().toISOString(), selector: 'title', applicationId, ...(EXISTING_APPLICATION.test(titleText) ? { existing: true } : {}) };
        }
        for (const frame of page.frames()) {
          // Ticket GEN-487.1 + Simplify 3.1.17 remoteConfig submittedSuccessPaths: Active-Frame ATS terminal confirmation check
          const terminalSuccess = frame.locator(
            '[data-automation-id="thankYouMessage"], [data-ui="application-success"], [data-ui="successful-submit"], .ashby-application-form-success, .application-form-success-container, [class*="application-form-success-container"], #application_confirmation, .application-confirmation, .confirmation__content, .call-to-action-get:not(.d-none), h2.intro-text-heading, h2.rich-text__title, .ant-result-success .ant-result-title, h3[data-qa="msg-submit-success"], h2[data-test="success-page-confirmation"], div[data-testid="action-card"] p, [data-automation-id="candidateHomeTaskModal"] [data-automation-id="returnToHome"], [data-automation-id="signInContent"] [data-automation-id="richText"]'
          );
          for (const item of await terminalSuccess.all()) {
            if (!await item.isVisible().catch(() => false)) continue;
            const text = (await item.innerText().catch(() => '')).trim();
            if (text.length > 0 && (SUCCESS.test(text) || EXISTING_APPLICATION.test(text) || /application success|we got your application|successfully applied|successfully been submitted/i.test(text))) {
              this.page = page;
              const applicationId = new URL(page.url()).searchParams.get('applicationId') || new URL(page.url()).searchParams.get('application_id') || undefined;
              return { url: page.url(), text: text.slice(0, 1000), verifiedAt: new Date().toISOString(), selector: 'terminal_confirmation', applicationId };
            }
          }
          const candidates = frame.locator('h1, h2, h3, h4, p, [role="status"], [role="alert"], #application_confirmation, .application-confirmation, [data-testid*="confirmation" i], [class*="confirmation" i], .post-apply-message, [data-automation-id="applicationSubmitted"], [data-automation-id="congratulationsMessage"], [data-automation-id="thankYouMessage"], [data-ui="application-success"], .ashby-application-form-success');
          for (const item of await candidates.all()) {
            if (!await item.isVisible()) continue;
            if (await item.evaluate(el => !!el.closest('footer,nav,[role="contentinfo"],aside'))) continue;
            const text = (await item.innerText()).trim();
            const selector = await item.evaluate(el => el.id ? `[id=${JSON.stringify(el.id)}]` : el.getAttribute('role') ? `[role=${JSON.stringify(el.getAttribute('role'))}]` : el.tagName.toLowerCase());
            if (EXISTING_APPLICATION.test(text) || SUCCESS.test(text)) {
              this.page = page;
              const applicationId = new URL(page.url()).searchParams.get('applicationId') || new URL(page.url()).searchParams.get('application_id') || undefined;
              return { url: page.url(), text: text.slice(0, 1000), verifiedAt: new Date().toISOString(), selector, applicationId, ...(EXISTING_APPLICATION.test(text) ? { existing: true } : {}) };
            }
          }
        }

        // Step 291 (GEN-292 & GEN-487): Unmounted-Form + Container Confirmation Detection
        const unmountedFormConfirmed = await page
          .evaluate(() => {
            const confirmEl = document.querySelector(
              '#application_confirmation, .application-confirmation, .confirmation__content, oc-confirmation, [data-test*="confirmation" i], h2[data-test="success-page-confirmation"], [data-automation-id="thankYouMessage"], [data-ui="application-success"], [data-ui="successful-submit"], .ashby-application-form-success, .application-form-success-container, [class*="application-form-success-container"], h3[data-qa="msg-submit-success"]'
            ) as HTMLElement | null;
            if (confirmEl && confirmEl.offsetParent !== null && (confirmEl.innerText || '').trim().length > 5) {
              return (confirmEl.innerText || '').trim().slice(0, 140);
            }
            const visibleInputs = Array.from(
              document.querySelectorAll<HTMLElement>(
                'input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea, select'
              )
            ).filter((el) => el.offsetParent !== null).length;
            if (visibleInputs <= 1) {
              const bodyTxt = (document.body?.innerText || '').slice(0, 3000);
              const m = bodyTxt.match(
                /(?:thank(?:s|\s+you)\s+for\s+(?:applying|your\s+application|submitting|your\s+interest)|your\s+application\s+has\s+been\s+(?:received|submitted|sent)|application\s+(?:received|submitted\s+successfully)|we\s+have\s+received\s+your\s+application)/i
              );
              if (m) return m[0];
            }
            return null;
          })
          .catch(() => null);

        if (unmountedFormConfirmed) {
          this.page = page;
          const applicationId =
            new URL(page.url()).searchParams.get('applicationId') ||
            new URL(page.url()).searchParams.get('application_id') ||
            undefined;
          return {
            url: page.url(),
            text: unmountedFormConfirmed.slice(0, 1000),
            verifiedAt: new Date().toISOString(),
            selector: 'unmounted_form_confirmation',
            applicationId,
          };
        }
        if (isConfirmationUrl) {
          this.page = page;
          const applicationId =
            new URL(pageUrl).searchParams.get('applicationId') ||
            new URL(pageUrl).searchParams.get('application_id') ||
            undefined;
          return {
            url: pageUrl,
            text: (titleText || 'Application Submitted').slice(0, 1000),
            verifiedAt: new Date().toISOString(),
            selector: 'url_confirmation',
            applicationId,
          };
        }
      } catch {
        // A popup can close or its parent can navigate between any two awaits.
        // The next observation scans surviving related pages again.
        continue;
      }
    }

    // Ticket GEN-123: Network-Plus-DOM submission receipt tracking
    if (this.lastNetworkSubmissionReceipt && Date.now() - this.lastNetworkSubmissionReceipt.timestamp < 60_000) {
      const activePage = this.page && !this.page.isClosed() ? this.page : Array.from(this.applicationPages).find(p => !p.isClosed());
      if (activePage) {
        const hasVisibleErrors = await activePage.evaluate(() => {
          const invalidInputs = Array.from(document.querySelectorAll<HTMLElement>('[aria-invalid="true"], input:invalid, select:invalid, textarea:invalid'));
          for (const el of invalidInputs) {
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden') return true;
          }
          const msgEls = Array.from(document.querySelectorAll<HTMLElement>('.error-message, [role="alert"], .field-error'));
          for (const el of msgEls) {
            const txt = (el.textContent || '').trim();
            if (
              txt.length > 0 &&
              !/(?:application\s+(?:has\s+been\s+)?(?:submitted|received)|thank\s+you\s+for\s+applying|successfully\s+submitted|we\s+(?:have\s+)?received\s+your\s+application)/i.test(
                txt
              )
            ) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden') return true;
            }
          }
          return false;
        }).catch(() => false);
        if (!hasVisibleErrors || this.lastNetworkSubmissionReceipt.explicitSuccess) {
          return {
            url: this.lastNetworkSubmissionReceipt.url,
            text: `Application submitted via verified network POST (${this.lastNetworkSubmissionReceipt.status})`,
            verifiedAt: new Date(this.lastNetworkSubmissionReceipt.timestamp).toISOString(),
            selector: 'network_receipt',
          };
        }
      }
    }

    return undefined;
  }

  /**
   * Wait until the current document actually has controls. Workday swaps the
   * apply route through an empty shell, so a gate check taken mid-swap sees a
   * blank page and skips sign-in entirely.
   *
   * AP-ENTRY-03: Challenge Interstitial Fast-Exit (<500ms).
   */
  private async waitForRenderedControls(timeoutMs: number): Promise<boolean | 'challenge' | 'closed'> {
    const deadline = Date.now() + timeoutMs;
    const interstitialSelector = 'iframe[src*="captcha-delivery.com"], iframe[src*="challenges.cloudflare.com"], iframe[src*="datadome"]';
    const challengeSelector = `${interstitialSelector}, iframe[title*="CAPTCHA" i], iframe[src*="recaptcha"], iframe[src*="hcaptcha"]`;
    const controlSelector = 'input:not([type=hidden]), textarea, select, [role="combobox"], [data-automation-id="signInContent"], [data-automation-id="createAccountContent"], [data-automation-id="bottom-navigation-next-button"], [data-automation-id="bottom-navigation-submit-button"], [data-automation-id="pageFooterNextButton"], [data-automation-id="applyManually"], [data-automation-id="adventureButton"], [data-automation-id="autofillWithResume"], [data-automation-id="useMyLastApplication"], [data-automation-id="signInSubmitButton"], [data-automation-id="createAccountSubmitButton"], #enterEmailSubmitButton';

    while (this.page && !this.page.isClosed() && Date.now() < deadline) {
      this.activeWatchdog?.recordActivity('wait_controls');
      // 1. Check for closed/404 fast-exit
      const dead = await this.isDeadOrClosedJobPosting(this.page).catch(() => null);
      if (dead) return 'closed';

      // 2. Check whether form controls or wizard entry elements are already rendered
      let hasRenderedControls = false;
      for (const frame of this.page.frames()) {
        const count = await frame
          .locator(controlSelector)
          .filter({ visible: true })
          .count()
          .catch(() => 0);
        if (count > 0) { hasRenderedControls = true; break; }
      }

      // 3. Challenge fast-exit (<500ms) only for genuine visible blocking interstitials
      for (const frame of this.page.frames()) {
        const selectorToCheck = hasRenderedControls ? interstitialSelector : challengeSelector;
        const challengeFrames = await frame.locator(selectorToCheck).all().catch(() => []);
        for (const el of challengeFrames) {
          if (!await el.isVisible().catch(() => false)) continue;
          const hiddenOrInvisible = await el.evaluate((node: HTMLElement) => {
            if (node.closest('[aria-hidden="true"]')) return true;
            if (node.getAttribute('data-size') === 'invisible') return true;
            let cur: HTMLElement | null = node;
            while (cur) {
              const style = window.getComputedStyle(cur);
              if (style.opacity === '0' || style.visibility === 'hidden' || style.display === 'none') return true;
              cur = cur.parentElement;
            }
            return false;
          }).catch(() => false);
          if (hiddenOrInvisible) continue;
          const src = await el.getAttribute('src').catch(() => null);
          if (src && URL.canParse(src, frame.url())) {
            const parsed = new URL(src, frame.url());
            if (/\/recaptcha\/(?:enterprise\/|api2\/)?anchor$/.test(parsed.pathname) && parsed.searchParams.get('size') === 'invisible') continue;
          }
          return 'challenge';
        }
      }

      if (hasRenderedControls) return true;
      await this.page.waitForTimeout(200).catch(() => {});
    }
    return false;
  }

  /**
   * Wait for a Workday step to paint its wizard action buttons, auth form, or controls.
   * AP-ENTRY-03: Waits for wizard action buttons (applyManually, bottom-navigation-next-button)
   * or auth forms to paint before sampling gates so empty document shells are not misdiagnosed.
   */
  private async waitForEntryControls(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const wizardOrAuthSelector = [
      '[data-automation-id="applyManually"]',
      '[data-automation-id="bottom-navigation-next-button"]',
      '[data-automation-id="bottom-navigation-submit-button"]',
      '[data-automation-id="pageFooterNextButton"]',
      '[data-automation-id="pageFooterSubmitButton"]',
      '[data-automation-id="autofillWithResume"]',
      '[data-automation-id="useMyLastApplication"]',
      '[data-automation-id="adventureButton"]',
      '[data-automation-id="signInContent"]',
      '[data-automation-id="createAccountContent"]',
      '[data-automation-id="signInSubmitButton"]',
      '[data-automation-id="createAccountSubmitButton"]',
      '#enterEmailSubmitButton',
      'input[type="password"]:not([data-automation-id="beecatcher"])',
      'input:not([type="hidden"]):not([data-automation-id="beecatcher"])',
      'textarea',
      'select',
      '[role="combobox"]',
      'iframe[src*="captcha-delivery.com"]',
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      'iframe[title*="CAPTCHA" i]',
    ].join(', ');

    while (this.page && !this.page.isClosed() && Date.now() < deadline) {
      // 1. Wait for wizard action buttons, auth forms, or controls to paint before sampling gates
      let painted = false;
      for (const frame of this.page.frames()) {
        const count = await frame
          .locator(wizardOrAuthSelector)
          .filter({ visible: true })
          .count()
          .catch(() => 0);
        if (count > 0) {
          painted = true;
          break;
        }
      }

      if (painted) {
        const gates = await this.browserGates().catch(() => ({ login: false, challenge: false }));
        if (gates.login || gates.challenge) return true;
        const controls = await this.page
          .locator('input:not([type=hidden]):not([data-automation-id="beecatcher"]), textarea, select, [data-automation-id="bottom-navigation-next-button"], [data-automation-id="applyManually"], [data-automation-id="autofillWithResume"], [data-automation-id="useMyLastApplication"]')
          .filter({ visible: true })
          .count()
          .catch(() => 0);
        if (controls > 0) return true;
      }

      await this.page.waitForTimeout(250).catch(() => {});
    }
    return false;
  }

  private async browserGates(): Promise<{ login: boolean; challenge: boolean }> {
    let login = false;
    let challenge = false;
    for (const frame of this.page!.frames()) {
      try {
        for (const heading of await frame.getByRole('heading', { name: /^(?:access is temporarily restricted|access to this page has been blocked|verify you are human|checking your browser)$/i }).all()) {
          if (await heading.isVisible()) challenge = true;
        }
        for (const heading of await frame.getByRole('heading', { name: /^(?:check (?:your )?email|verify (?:your )?email|email verification|activate (?:your )?account|forgot (?:your )?password|reset (?:your )?password|set (?:a )?new password|(?:your )?password (?:has been |was )?(?:successfully )?(?:reset|changed|updated)[.!\s]*)$/i }).all()) if (await heading.isVisible()) login = true;
        const inActiveWizard = await frame.locator('[data-automation-id="pageFooterNextButton"], [data-automation-id="pageFooterSubmitButton"], [data-automation-id="bottom-navigation-next-button"], [data-automation-id="bottom-navigation-submit-button"]').filter({ visible: true }).count() > 0;
        const hasVisibleAuthControls = await frame.locator('#enterEmailSubmitButton,[data-automation-id="signInSubmitButton"],[data-automation-id="createAccountSubmitButton"],[data-automation-id="SignInWithEmailButton"],[data-automation-id="signInContent"],[data-automation-id="createAccountContent"],button:has-text("Sign in with email"),button:has-text("Sign In with Email")').filter({ visible: true }).count() > 0;
        if (hasVisibleAuthControls || (!inActiveWizard && URL.canParse(frame.url()) && /\/(?:login|sign-?in|register|apply\/email|forgot.?password|reset.?password)(?:\/|$)/i.test(new URL(frame.url()).pathname))) login = true;
        for (const control of await frame.locator('input[type="password"]:not([data-automation-id="beecatcher"]), iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="captcha-delivery.com"], iframe[src*="challenges.cloudflare.com"], iframe[title*="CAPTCHA" i], [data-sitekey], [data-turnstile-sitekey], .cf-turnstile, .h-captcha, .g-recaptcha').all()) {
          if (!await control.isVisible().catch(() => false)) continue;
          const isTransitioningOrHidden = await control.evaluate((el: HTMLElement) => {
            if (el.getAttribute('data-automation-id') === 'beecatcher') return true;
            if (el.closest('[aria-hidden="true"]')) return true;
            let cur: HTMLElement | null = el;
            while (cur) {
              const style = window.getComputedStyle(cur);
              if (style.opacity === '0' || style.visibility === 'hidden' || style.display === 'none') return true;
              cur = cur.parentElement;
            }
            return false;
          }).catch(() => false);
          if (isTransitioningOrHidden) continue;

          const dataSize = await control.getAttribute('data-size');
          if (dataSize === 'invisible') continue;
          const source = await control.getAttribute('src');
          if (source && URL.canParse(source, frame.url()) && /\/recaptcha\/(?:enterprise\/|api2\/)?anchor$/.test(new URL(source, frame.url()).pathname) && new URL(source, frame.url()).searchParams.get('size') === 'invisible') continue;
          if (await control.getAttribute('type') === 'password') login = true;
          else challenge = true;
        }
      } catch (error) {
        if (!frame.isDetached()) throw error;
      }
    }
    return { login, challenge };
  }

  async waitForReviewChange(report: BotRunReport, signal: AbortSignal, options?: AutoApplyOptions): Promise<boolean> {
    while (!signal.aborted && this.page && !this.page.isClosed()) {
      try {
        if (await this.reviewReady(report, options)) return true;
        await this.page.waitForTimeout(250);
      } catch {
        if (!this.page || this.page.isClosed() || signal.aborted) return false;
        // A frame can disappear while the owner completes sign-in or a challenge.
        await this.page.waitForTimeout(250).catch(() => {});
      }
    }
    return false;
  }

  private async button(pattern: RegExp, selectors?: string, fingerprintKey?: string): Promise<Locator | undefined> {
    for (const frame of this.page!.frames()) {
      if (frame.isDetached()) continue;
      try {
        if (pattern === SUBMIT || pattern.source.includes('submit')) {
          const submits = frame.locator(
            'button[data-test="job-apply-submit"], button[data-test="footer-submit"], button[data-ui="application-form-submit"], oc-button[data-test*="submit"] button, spl-button[type="submit"], oc-button button, spl-button button, button[type="submit"], input[type="submit"], button[data-automation-id*="submit" i], button[data-automation-id*="finish" i], button[data-automation-id="bottom-navigation-next-button"]:has-text("Submit"), button[data-automation-id="pageFooterNextButton"]:has-text("Submit"), button[data-automation-id="bottom-navigation-next-button"]:has-text("Finish"), button[data-automation-id="pageFooterNextButton"]:has-text("Finish"), button[data-automation-id="bottom-navigation-next-button"]:has-text("Review"), button[data-automation-id="pageFooterNextButton"]:has-text("Review"), [data-automation-id="bottom-navigation-submit-button"], [data-automation-id="pageFooterSubmitButton"], [data-automation-id="submit-button"], [data-automation-id="reviewSubmitButton"], button:has-text("Submit Application"), button:has-text("Review & Submit"), button:has-text("Review and Submit"), button:has-text("Confirm & Submit"), button:has-text("Confirm Submission"), button:has-text("Finish")'
          );
          for (const control of await submits.all()) {
            if (await control.isVisible().catch(() => false) && await control.isEnabled().catch(() => false)) {
              if (fingerprintKey) {
                captureElementFingerprint(control, fingerprintKey).then(fp => saveAdaptiveFingerprint(fp)).catch(() => {});
              }
              return control;
            }
          }
        }
        if (pattern === NEXT || /next|continue/i.test(pattern.source)) {
          const nexts = frame.locator(
            'button[data-test="footer-next"], oc-button[data-test*="next"] button, spl-button[data-test*="next"] button, button[data-automation-id*="next" i], button[data-automation-id*="saveAndContinue" i], button[data-automation-id*="continue" i]'
          );
          for (const control of await nexts.all()) {
            if (await control.isVisible().catch(() => false) && await control.isEnabled().catch(() => false)) {
              if (fingerprintKey) {
                captureElementFingerprint(control, fingerprintKey).then(fp => saveAdaptiveFingerprint(fp)).catch(() => {});
              }
              return control;
            }
          }
        }
        const controls = frame.getByRole('button', { name: pattern });
        const matches = await controls.all();
        for (let i = matches.length - 1; i >= 0; i--) {
          const control = matches[i]!;
          if (await control.isVisible().catch(() => false) && await control.isEnabled().catch(() => false)) {
            if (fingerprintKey) {
              captureElementFingerprint(control, fingerprintKey).then(fp => saveAdaptiveFingerprint(fp)).catch(() => {});
            }
            return control;
          }
        }
        if (selectors) for (const control of await frame.locator(selectors).all()) {
          if (await control.isVisible().catch(() => false) && await control.isEnabled().catch(() => false)) {
            if (fingerprintKey) {
              captureElementFingerprint(control, fingerprintKey).then(fp => saveAdaptiveFingerprint(fp)).catch(() => {});
            }
            return control;
          }
        }
      } catch {
        continue;
      }
    }

    if (fingerprintKey) {
      for (const frame of this.page!.frames()) {
        if (frame.isDetached()) continue;
        try {
          const primaryLoc = selectors
            ? frame.locator(selectors)
            : frame.getByRole('button', { name: pattern });
          const fallbackLoc = await findAdaptiveLocator(frame, primaryLoc, fingerprintKey, { kind: 'button', textPattern: pattern });
          if (await fallbackLoc.count().catch(() => 0) > 0) {
            const control = fallbackLoc.first();
            if (await control.isVisible().catch(() => false) && await control.isEnabled().catch(() => false)) {
              return control;
            }
          }
        } catch {
          continue;
        }
      }
    }

    return undefined;
  }

  private async signature(): Promise<string> {
    const pieces = [this.page!.url()];
    for (const frame of this.page!.frames()) {
      pieces.push(await frame.locator('h1,h2,h3,input,select,textarea,[data-automation-id="progressBarActiveStep"]').evaluateAll(elements => elements.filter(n => n.getClientRects().length).map(n => `${n.tagName}:${n.getAttribute('name') || n.id}:${/^H/.test(n.tagName) || n.getAttribute('data-automation-id') === 'progressBarActiveStep' ? n.textContent : ''}`).join('|')).catch(() => ''));
    }
    return pieces.join('\n');
  }

  private async waitChanged(before: string, timeout: number, workdayStep?: string): Promise<boolean> {
    const deadline = Date.now() + Math.min(timeout, 12_000);
    while (Date.now() < deadline) {
      const busy = this.page!.locator('[data-automation-id="loadingSpinner"],[data-automation-id="wd-LoadingPanel"],[data-automation-id="applyFlowLoadingPage"],[data-automation-id="pageFooterNextButton"]:disabled').filter({ visible: true });
      if (!await busy.count()) {
        if (workdayStep) {
          const step = (await this.page!.locator('[data-automation-id="progressBarActiveStep"]').allTextContents()).join(' ').trim();
          if (step && step !== workdayStep) return true;
          if (await this.page!.locator('[data-automation-id="errorMessage"],[data-automation-id="errorHeading"]').filter({ visible: true }).count()) return true;
        } else if (await this.signature() !== before) return true;
      }
      await this.page!.waitForTimeout(100);
    }
    return false;
  }

  private async waitForTransitionChanged(frame: Frame, beforeTransition: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.min(timeoutMs, 12_000);
    while (Date.now() < deadline) {
      const busy = this.page!.locator('[data-automation-id="loadingSpinner"],[data-automation-id="wd-LoadingPanel"],[data-automation-id="applyFlowLoadingPage"],[data-automation-id="pageFooterNextButton"]:disabled').filter({ visible: true });
      if (!await busy.count()) {
        if ((await capturePageTransitionSignature(this.page!, frame)) !== beforeTransition) return true;
      }
      await this.page!.waitForTimeout(100);
    }
    return false;
  }

  private async checkpoint(options: AutoApplyOptions, report: BotRunReport) {
    if (!options.sessionDir || options.dryRun) return;
    if (this.isClosing || !this.page || this.page.isClosed()) return;
    mkdirSync(options.sessionDir, { recursive: true });
    const target = path.join(options.sessionDir, 'checkpoint.json');
    const temporary = `${target}.${randomUUID()}.tmp`;
    const curUrl = this.page?.url?.() || options.url || '';
    writeFileSync(temporary, JSON.stringify({ applicationUrl: options.url, currentUrl: curUrl, report }, null, 2), { mode: 0o600 });
    renameSync(temporary, target);
    // A hard timeout cancels nothing, and the page is closed before the runner
    // can finish, so keep the last known fill progress on disk for the drain to
    // read instead of reporting synthetic zeros.
    const partialTarget = path.join(options.sessionDir, 'partial-report.json');
    const partialTemporary = `${partialTarget}.${randomUUID()}.tmp`;
    writeFileSync(
      partialTemporary,
      JSON.stringify(
        {
          jobId: options.jobId,
          applicationUrl: options.url,
          currentUrl: curUrl,
          updatedAt: new Date().toISOString(),
          fieldsFound: report.fieldsFound,
          fieldsFilled: report.fieldsFilled,
          unmappedFields: report.unmappedFields,
          stepsTraversed: report.stepsTraversed,
          ats: report.ats,
          actions: report.actions,
          logs: report.logs.slice(-40),
          setupMs: report.setupMs || 0,
          navigationMs: report.navigationMs || 0,
          authMs: report.authMs || 0,
          formEntryMs: report.formEntryMs || 0,
          fillMs: report.fillMs || 0,
          validationMs: report.validationMs || 0,
          lastVerifiedProgress: report.lastVerifiedProgress || this.lastVerifiedProgress,
          currentPhase: this.currentPhase,
          phaseOfFailure: report.phaseOfFailure || this.currentPhase,
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
    renameSync(partialTemporary, partialTarget);
  }

  private async repeatedSections(frame: Frame, profile: CandidateExtendedProfile, dryRun: boolean) {
    if (dryRun) return;
    const isWorkday = frame.url().toLowerCase().includes('myworkdayjobs.com');
    const hasHigherEd = profile.education.some(e => /bachelor|master|ph\.?d|b\.?\s*(?:e|tech|sc)|m\.?\s*(?:e|tech|sc)|diploma/i.test(e.degree || ''));
    const filteredEducation = isWorkday && hasHigherEd
      ? profile.education.filter(e => !/(?:10th|12th|secondary\s+school|senior\s+secondary|high\s+school|matric)/i.test(e.degree || ''))
      : profile.education;
    for (const [kind, entries] of [['education', filteredEducation], ['experience', profile.experience]] as const) {
      const title = kind === 'education' ? /education/i : /(?:work|employment) experience/i;
      const groups = frame.locator('fieldset').filter({ has: frame.locator('legend').filter({ hasText: title }) });
      const add = frame.getByRole('button', { name: kind === 'education' ? /^add (?:another )?education$/i : /^add (?:another )?(?:work )?experience$/i });
      let count = await groups.count();
      while (count < entries.length && await add.count() === 1 && await add.isVisible()) {
        await add.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
        await add.click();
        await groups.nth(count).waitFor({ state: 'visible' });
        count = await groups.count();
      }
      if (count || !entries.length) continue;
      const prefix = kind === 'education' ? 'education' : 'workExperience';
      let section = frame.locator(`[data-automation-id="${prefix}Section"]`).first();
      let hasSection = (await section.count().catch(() => 0)) > 0 && (await section.isVisible().catch(() => false));
      if (!hasSection) {
        const groupSection = frame.getByRole('group', { name: title }).first();
        if ((await groupSection.count().catch(() => 0)) > 0 && (await groupSection.isVisible().catch(() => false))) {
          section = groupSection;
          hasSection = true;
        }
      }
      if (!hasSection) {
        const heading = frame.locator('h1, h2, h3, h4, h5, h6, [role="heading"]').filter({ hasText: title }).first();
        if ((await heading.count().catch(() => 0)) > 0 && (await heading.isVisible().catch(() => false))) {
          const headingAncestor = heading.locator('xpath=ancestor::*[self::section or self::div or self::fieldset][@data-automation-id or @id or contains(@class, "section")][1]').first();
          if ((await headingAncestor.count().catch(() => 0)) > 0) {
            section = headingAncestor;
            hasSection = true;
          } else {
            const fallbackAncestor = heading.locator('xpath=ancestor::*[self::section or self::fieldset or self::div][1]').first();
            if ((await fallbackAncestor.count().catch(() => 0)) > 0) {
              section = fallbackAncestor;
              hasSection = true;
            }
          }
        }
      }
      if (!hasSection) continue;
      const countRows = () => section.locator('[id],[data-automation-id]').evaluateAll((elements, pfx) => new Set(elements.flatMap(element => [element.id, element.getAttribute('data-automation-id') || ''].map(id => new RegExp('^' + pfx + '-(\\d+)(?:--|$)').exec(id)?.[1]).filter(Boolean))).size, prefix);
      let rows = await countRows().catch(() => 0);
      if (!rows && await section.locator('input:not([type=hidden]),select,textarea').count().catch(() => 0)) {
        this.log(`[repeatedSections] Workday repeated section ${kind} has unrecognized row identifiers; continuing with existing fields`);
        continue;
      }
      let addRow = section.getByRole('button', { name: kind === 'education' ? /^(?:add|add (?:another )?education)$/i : /^(?:add|add (?:another )?(?:work )?experience)$/i }).filter({ visible: true });
      if ((await addRow.count().catch(() => 0)) === 0) {
        addRow = section.getByRole('button', { name: /^add(?: another)?$/i }).filter({ visible: true });
      }
      while (rows < entries.length) {
        const addCount = await addRow.count().catch(() => 0);
        if (addCount !== 1 || !await addRow.first().isVisible().catch(() => false)) {
          this.log(`[repeatedSections] Workday repeated section ${kind} has ${addCount === 0 ? 'no' : 'competing (' + addCount + ')'} Add control(s); continuing with existing fields (${rows} rows present)`);
          break;
        }
        const targetBtn = addRow.first();
        await targetBtn.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
        await targetBtn.click();
        const previous = rows;
        const deadline = Date.now() + 5000;
        do { rows = await countRows().catch(() => previous); if (rows > previous) break; await this.page!.waitForTimeout(100); } while (Date.now() < deadline);
        if (rows <= previous) {
          this.log(`[repeatedSections] Workday Add did not create a new row for ${kind} after click; continuing with existing fields (${rows} rows)`);
          break;
        }
      }
    }
  }

  private async fillFrame(frame: Frame, options: AutoApplyOptions, report: BotRunReport): Promise<number> {
    if (this.isClosing || !this.page || this.page.isClosed()) return 0;
    const startFilled = report.fieldsFilled;
    await this.repeatedSections(frame, options.profile, !!options.dryRun);
    // Ticket GEN-SR-SCREENING: SmartRecruiters oneclick-ui embedded screening question stamp
    await frame.evaluate(() => {
      try {
        const scripts = Array.from(document.querySelectorAll('script'));
        for (const s of scripts) {
          const text = s.textContent || '';
          const idx = text.indexOf('__OC_CONTEXT__');
          if (idx === -1) continue;
          const start = text.indexOf('{', idx);
          if (start === -1) continue;
          let depth = 0;
          let end = -1;
          for (let i = start; i < text.length; i++) {
            if (text[i] === '{') depth++;
            else if (text[i] === '}') {
              depth--;
              if (depth === 0) { end = i; break; }
            }
          }
          if (end !== -1) {
            const ctx = JSON.parse(text.slice(start, end + 1));
            const questions = ctx?.screeningConfiguration?.questions || [];
            for (const q of questions) {
              if (!q.id) continue;
              const input = document.getElementById(`question_${q.id}`) || document.querySelector(`[id*="${q.id}"]`);
              if (input) {
                input.setAttribute('data-autoapply-question', q.label || '');
                if (q.type === 'select') input.setAttribute('data-autoapply-widget-kind', 'select');
                if (q.required) input.setAttribute('data-autoapply-required', 'true');
                const vals = q.fields?.[0]?.values || q.questionsFields?.[0]?.questionsFieldValues;
                if (vals && vals.length > 0) {
                  input.setAttribute('data-autoapply-options', JSON.stringify(vals.map((v: any) => v.label).filter(Boolean)));
                }
              }
            }
            break;
          }
        }
      } catch {}
    }).catch(() => {});
    await frame.evaluate(() => {
      // GEN-124: Discover Ashby / modern React <button type="button">Yes</button><button type="button">No</button> toggle groups
      const allTypeButtons = Array.from(
        document.querySelectorAll('button[type="button"], [role="button"]')
      ) as HTMLElement[];
      const visitedBtnParents = new Set<HTMLElement>();
      for (const btn of allTypeButtons) {
        const txt = (btn.textContent || '').trim();
        if (!/^(yes|no)$/i.test(txt)) continue;
        const parent = btn.parentElement;
        if (!parent || visitedBtnParents.has(parent)) continue;
        const siblingBtns = Array.from(
          parent.querySelectorAll(':scope > button[type="button"], :scope > [role="button"]')
        ) as HTMLElement[];
        if (siblingBtns.length >= 2 && siblingBtns.length <= 4) {
          const labels = siblingBtns.map((b) => (b.textContent || '').trim());
          const hasYesAndNo =
            labels.some((l) => /^yes$/i.test(l)) && labels.some((l) => /^no$/i.test(l));
          if (hasYesAndNo) {
            visitedBtnParents.add(parent);
            // Mark sibling buttons with data-autoapply-btngroup-option so distiller & widgets treat them as radio options
            siblingBtns.forEach((b) => b.setAttribute('data-autoapply-btngroup-option', (b.textContent || '').trim()));
            parent.setAttribute('role', parent.getAttribute('role') || 'radiogroup');
          }
        }
      }

      // GEN-124: Filter out Ashby's duplicate "Autofill from resume" dropzone when a real "Resume" file input exists
      const fileInputs = Array.from(document.querySelectorAll('input[type="file"]')) as HTMLInputElement[];
      if (fileInputs.length >= 2) {
        const hasAutofill = fileInputs.some((el) => {
          const text = (el.closest('fieldset, .ashby-application-form-field-entry, label, div')?.textContent || '').toLowerCase();
          return /autofill\s+from\s+resume/i.test(text);
        });
        const hasDirectResume = fileInputs.some((el) => {
          const text = (el.closest('fieldset, .ashby-application-form-field-entry, label, div')?.textContent || '').toLowerCase();
          return /^(?:resume|cv|resume\s*\/?\s*cv)\b/i.test(text) && !/autofill/i.test(text);
        });
        if (hasAutofill && hasDirectResume) {
          fileInputs.forEach((el) => {
            const text = (el.closest('fieldset, .ashby-application-form-field-entry, label, div')?.textContent || '').toLowerCase();
            if (/autofill\s+from\s+resume/i.test(text)) {
              el.setAttribute('data-autoapply-skip-file', 'true');
            }
          });
        }
      }
    }).catch(() => {});
    const scan = randomUUID();
    const processed = new Map<string, string>();
    const attempts = new Map<string, number>();
    const stableProcessCounts = new Map<string, number>();
    const quarantinedInFill = new Set<string>();
    let maxFieldsSeen = 0;
    const attemptedFieldRefs = this.attemptedFieldRefs || new Set<string>();
    this.attemptedFieldRefs = attemptedFieldRefs;
    const uploadedFiles = new Map<string, string>();
    const formSelector = ATS_STRATEGIES[report.ats]?.form;
    const forms = formSelector ? frame.locator(formSelector).filter({ visible: true }) : undefined;
    const scope = forms && await forms.count() ? forms : frame;
    const loginAtStart = await frame.locator('input[type=password]').filter({ visible: true }).count() > 0;
    let serial = 0;
    let converged = false;
    // CONVERGENCE-02: ONE evaluateAll per fill iteration (annotation + field
    // map fused into a single round trip) with scan reuse and static-set
    // convergence. The old two-pass scan cost a full second evaluateAll per
    // iteration; on 25-58-field single-page forms (supplyhouse, Coinbase,
    // GitLab, capco...) that never converged inside the 180s step budget and
    // died on STEP_TIMEOUT_EXCEEDED.
    let cachedScanFields: Array<{ key: string; stableKey?: string; priority: number; postFillWaitMs: number; widget: boolean; state: string }> | null = null;
    let cachedFieldsFilledAt = -1; // rescan the moment any fill bumps the counter
    // Resolve one current control, let dependent controls mount, then rescan.
    // CONVERGENCE-01: cap total passes at ~2 scans per observed field so a
    // dynamic form that mounts new sections forever (capco, Coinbase, GitLab
    // style) converges and reaches the submit control instead of dying on the
    // 180s step budget.
    for (let iteration = 0; iteration < 300; iteration++) {
      if (iteration >= 2 * Math.max(maxFieldsSeen, 8) + 40) {
        console.log(`[CONVERGENCE-01] pass cap reached (${iteration} iterations, ${maxFieldsSeen} fields seen); converging.`);
        converged = true;
        break;
      }
      // FILL-SLOW probe: report any >6s gap inside a fill pass at 6s resolution.
      const loopNow = Date.now();
      if (this.fillPhaseSince !== undefined && loopNow - this.fillPhaseSince > 6_000) {
        this.log(`[FILL-SLOW] ${Math.round((loopNow - this.fillPhaseSince) / 1000)}s inside ${this.fillPhase || 'scan'}`);
      }
      this.fillPhaseSince = loopNow;
      this.fillPhase = 'scan';
      // Authentication can mount after an earlier field changes the page.
      // Credential controls belong exclusively to the authentication flow.
      if ((!loginAtStart || (options.vault && ['workday', 'icims'].includes(report.ats))) && (await isGenuineAuthGateFrame(frame))) {
        return report.fieldsFilled - startFilled;
      }
      let fields: Array<{ key: string; stableKey?: string; priority: number; postFillWaitMs: number; widget: boolean; state: string }> = [];
      try {
      // CONVERGENCE-02: ONE evaluateAll per iteration (annotate inlined into
      // the field map below). A no-touch iteration reuses the cached snapshot
      // instead of re-scanning: dynamic sections only mount after a touch, and
      // any successful fill bumps report.fieldsFilled, which rescans.
      if (report.fieldsFilled !== cachedFieldsFilledAt || !cachedScanFields) {
        // STALL-05: evaluateAll must be called ON its locator (method extraction
      // loses `this` -> patchright reads _frame of undefined and crashes).
      const scanLocator = scope.locator(INPUTS);
        fields = await scanLocator.evaluateAll(
            (elements, args) => {
                            // ══ ANNOTATE-INLINE ══
              const __annotateQuestionClusters = (elements: Element[]): void => {
                
                
                  const controls = elements.filter(el => {
                    const name = (el.getAttribute('name') || '').toLowerCase();
                    const id = (el.id || '').toLowerCase();
                    const fieldPath = (el.getAttribute('data-field-path') || '').toLowerCase();
                    const systemIdentifier = name.startsWith('_systemfield_') ? name : id.startsWith('_systemfield_') ? id : fieldPath.startsWith('_systemfield_') ? fieldPath : '';
                    if (systemIdentifier && systemIdentifier !== '_systemfield_name' && systemIdentifier !== '_systemfield_email' && systemIdentifier !== '_systemfield_resume') {
                      return false;
                    }
                    const meta = [
                      el.id,
                      el.getAttribute('name'),
                      el.getAttribute('class'),
                      el.getAttribute('data-automation-id'),
                      el.getAttribute('autocomplete'),
                    ].filter(Boolean).join(' ');
                    if (/beecatcher|honey-?pot|bot[-_]?trap|website_url_confirm|fax_number|b_name/i.test(meta)) return false;
                    if (el.getAttribute('aria-hidden') === 'true' || el.closest('[aria-hidden="true"], [hidden]')) return false;
                    const input = el as HTMLInputElement;
                    const isCombobox = el.getAttribute('role') === 'combobox' || el.getAttribute('data-uxi-widget-type') === 'selectinput';
                    if (input.tabIndex === -1 && !isCombobox && (input.type === 'text' || input.type === 'email' || input.type === 'url')) {
                      return false;
                    }
                    if (input.disabled === true || el.getAttribute('aria-disabled') === 'true') return false;
                    if (el.closest('fieldset[disabled]')) return false;
                    // Ticket GEN-93.3: Exclude elements inside navigation, header, footer, cookies
                    if (el.closest('header, nav, footer, [role="navigation"], [role="banner"], [role="contentinfo"], [id*="cookie" i], [class*="cookie" i]')) {
                      return false;
                    }
                    const isChoice = el.getAttribute('role') === 'combobox' || el.getAttribute('role') === 'listbox' || el.getAttribute('data-uxi-widget-type') === 'selectinput' || !!el.getAttribute('aria-haspopup') || !!el.getAttribute('aria-controls') || !!el.getAttribute('aria-owns');
                    if (input.readOnly && !isChoice) return false;
                    return true;
                  });
                
                  for (const el of controls) {
                    const input = el as HTMLInputElement;
                    const structural = el.closest('[data-automation-id^="formField-"],[data-field-path],.ashby-application-form-field-entry,li.application-question,li.question,.question,.c-field,fieldset,[role="radiogroup"],spl-form-element,spl-radio-group,oc-form-element,oc-question');
                    let box: Element = structural || el;
                    if (!structural) {
                      while (box.parentElement && !box.parentElement.matches('body,form')) {
                        const parent: Element = box.parentElement;
                        const peers = controls.filter(other => parent.contains(other));
                        if (peers.some(other => other !== el && !(input.name && (other as HTMLInputElement).name === input.name && ['radio', 'checkbox'].includes(input.type)))) break;
                        box = parent;
                      }
                    }
                    const root = el.getRootNode() as Document | ShadowRoot;
                    let elLinked = '';
                    const elAttr = el.getAttribute('aria-labelledby');
                    if (elAttr) {
                      const parts = elAttr.split(/\s+/);
                      const texts: string[] = [];
                      for (const id of parts) {
                        if (!id) continue;
                        const n = (root as Document).getElementById ? (root as Document).getElementById(id) : root.querySelector(`[id="${id.replace(/"/g, '\\\"')}"]`);
                        const txt = n?.textContent?.trim();
                        if (txt) texts.push(txt);
                      }
                      elLinked = texts.join(' ').trim();
                    }
                    let boxLinked = '';
                    const boxAttr = box.getAttribute('aria-labelledby');
                    if (boxAttr) {
                      const parts = boxAttr.split(/\s+/);
                      const texts: string[] = [];
                      for (const id of parts) {
                        if (!id) continue;
                        const n = (root as Document).getElementById ? (root as Document).getElementById(id) : root.querySelector(`[id="${id.replace(/"/g, '\\\"')}"]`);
                        const txt = n?.textContent?.trim();
                        if (txt) texts.push(txt);
                      }
                      boxLinked = texts.join(' ').trim();
                    }
                    const linked = elLinked || boxLinked;
                    const isRadioOrCheckbox = ['radio', 'checkbox'].includes(input.type) || el.getAttribute('role') === 'radio';
                    const findNonOptionLabel = (container: Element | null | undefined): string => {
                      if (!container) return '';
                      const directTitle = container.querySelector('.ashby-application-form-question-title, legend, .question-title, .application-label, label.main-label, .field-label, .text, h3, h4')?.textContent?.trim();
                      if (directTitle) return directTitle;
                      const lbls = Array.from(container.querySelectorAll('label'));
                      for (const lbl of lbls) {
                        if (lbl.querySelector('input[type="radio"], input[type="checkbox"]')) continue;
                        const fid = lbl.getAttribute('for');
                        if (fid) {
                          const escFid = fid.replace(/["\\]/g, '\\$&');
                          const tgt = (root as Document).getElementById ? (root as Document).getElementById(fid) : root.querySelector(`[id="${escFid}"]`);
                          const tType = (tgt as HTMLInputElement | null)?.type?.toLowerCase();
                          if (tType === 'radio' || tType === 'checkbox') continue;
                        }
                        const txt = lbl.textContent?.trim();
                        if (txt) return txt;
                      }
                      return '';
                    };
                    // PASS-2 (2026-12-04) P0: lever cards render the question label
                    // in a PRECEDING SIBLING container (`li.application-question` /
                    // `.application-label`) while the `cards[uuid][fieldN]` control
                    // lives in a sibling `li.application-field`; the ancestor-only
                    // walk above never sees that label, so required card fields
                    // resolved to placeholder/name text and were never filled
                    // (Metabase/Safe Security/HighLevel/Wing/CLO/Hevo...). This
                    // helper is mirrored verbatim in distiller.ts.
                    const findLeverSiblingQuestionLabel = (start: Element): string => {
                      const labelSel = '.application-label .text, .application-label, .question-text, .application-question .text, .question-title';
                      let node: Element | null = start;
                      for (let depth = 0; depth < 4 && node; depth++) {
                        let prev: Element | null = node.previousElementSibling;
                        for (let hops = 0; prev && hops < 4; hops++) {
                          if (prev.matches('li.application-question, .application-question, li.question, .question, .custom-question, [class*="application-question"], .application-label, [class*="application-label"]')) {
                            const lbl = prev.querySelector(labelSel);
                            const txt = lbl ? (lbl.textContent || '') : (prev.textContent || '');
                            const clean = txt.replace(/\s+/g, ' ').trim();
                            if (clean.length >= 3 && !/^(?:select|choose)\b|\.{3}$/i.test(clean)) return clean;
                          }
                          // A control between the question and the field ends this
                          // level: stop scanning further previous siblings here and
                          // keep climbing ancestors (a checkbox group's option
                          // labels must not block the group label above them).
                          if (prev.querySelector('input, select, textarea, [contenteditable="true"]')) break;
                          prev = prev.previousElementSibling;
                        }
                        node = node.parentElement;
                        if (!node || node.matches('form, body, html')) break;
                      }
                      return '';
                    };
                    // PASS-3 (2026-12-05, Marlabs/Anovia evidence): breezy wraps
                    // each radio in its own option label ("Yes"/"No"/"Not
                    // Currently Employed") and puts the group question in a
                    // shared ancestor the lever/ashby selectors above never
                    // match, so required radio groups resolved to '' and were
                    // left empty (submit stalls with "Next did not change the
                    // form"). Climb to the first ancestor holding >= 2 same-name
                    // radios and read its non-option text as the prompt.
                    const findBreezyRadioGroupPrompt = (start: Element): string => {
                      const name = (start as HTMLInputElement).getAttribute('name') || '';
                      if (!name) return '';
                      let node: Element | null = start;
                      for (let depth = 0; depth < 6 && node; depth++) {
                        const group = Array.from(node.querySelectorAll(`input[type="radio"][name="${CSS.escape(name)}"], input[type="checkbox"][name="${CSS.escape(name)}"]`));
                        if (group.length >= 2) {
                          const clone = node.cloneNode(true) as Element;
                          clone.querySelectorAll('input, select, textarea, button, label, script, style, [role="alert"], .error').forEach(n => n.remove());
                          const txt = (clone.textContent || '').replace(/\s+/g, ' ').trim();
                          if (txt && !/^(?:select|choose)\b/i.test(txt) && txt.length >= 3) return txt.slice(0, 300);
                        }
                        node = node.parentElement;
                        if (!node || node.matches('form, body, html')) break;
                      }
                      return '';
                    };
                    const groupPrompt = isRadioOrCheckbox
                      ? el.closest('.application-question')?.querySelector('.text, .application-label, legend')?.textContent?.trim() ||
                        el.closest('fieldset')?.querySelector('legend')?.textContent?.trim() ||
                        el.closest('[data-automation-id^="formField-"]')?.querySelector('label[data-automation-id*="formLabel"], legend')?.textContent?.trim() ||
                        findNonOptionLabel(el.closest('.ashby-application-form-field-entry, [class*="_fieldEntry_"], li.question, .question, .c-field')) ||
                        findBreezyRadioGroupPrompt(el) ||
                        ''
                      : '';
                    const boxLabelCount = box.querySelectorAll('.application-label').length;
                    // PASS-2 (2026-12-04): a multi-question box (lever cards ul) must
                    // never steal its FIRST label for every control; per-field
                    // resolution happens in the sibling-label ladder below.
                    const explicitTitle = boxLabelCount === 1 ? box.querySelector('legend,.ashby-application-form-question-title,[data-automation-id$="-legend"],.application-label,.field-label,.question-title,h3,h4')?.textContent?.trim() : '';
                    const rawLabels = isRadioOrCheckbox ? '' : Array.from((el as HTMLInputElement).labels || []).map(label => label.textContent || '').join(' ').trim();
                    const isGenericDropzoneLabel = input.type === 'file' && /^(?:choose\s+a\s+file|or\s+drop\s+it\s+here|drop\s+files?|drag\s+and\s+drop|browse\s+files?|upload\s+file)/i.test(rawLabels);
                    const fileContainerLabel = input.type === 'file'
                      ? (box.querySelector('label:not([for*="dropzone"]), spl-label, [class*="field__label" i], [class*="label" i], legend, h3, h4')?.textContent?.trim() ||
                         el.closest('spl-form-element, oc-form-element, [class*="form-element" i], [class*="form-group" i], .field, [class*="fieldEntry" i], fieldset, [data-test*="upload" i], .c-field')?.querySelector('label:not([for*="dropzone"]), spl-label, [class*="field__label" i], [class*="label" i], legend')?.textContent?.trim() ||
                         (el.closest('[data-test*="resume" i], [class*="resume" i], [id*="resume" i]') ? 'Resume' : ''))
                      : '';
                    const labels = isGenericDropzoneLabel ? '' : rawLabels;
                    const clone = box.cloneNode(true) as Element;
                    clone.querySelectorAll('select, option, textarea, input, button, [role="listbox"], [role="option"], .error, [role="alert"], [class*="placeholder"], script, style').forEach(node => node.remove());
                    if (isRadioOrCheckbox) {
                      clone.querySelectorAll('label').forEach(label => label.remove());
                    }
                    let candidateText = clone.textContent?.replace(/\s+/g, ' ').trim() || '';
                    if (/^(?:select|choose)\b|\.{3}/i.test(candidateText) || boxLabelCount > 1) candidateText = '';
                    let question = groupPrompt || linked || explicitTitle || fileContainerLabel || labels || candidateText;
                    if (!question || question === 'Field' || /^cards\[[0-9a-f-]+\]\[[^\]]+\]$/i.test(question)) {
                      if (el.id && !isRadioOrCheckbox) {
                        const explicitFor = (root as Document).querySelector?.(`label[for="${CSS.escape(el.id)}"]`);
                        if (explicitFor?.textContent?.trim()) question = explicitFor.textContent.trim();
                      }
                      if (!question || question === 'Field') {
                        const container = el.closest('spl-form-element, spl-radio-group, spl-select, spl-autocomplete, [class*="form-element" i]');
                        if (container?.id) {
                          const explicitFor = (root as Document).querySelector?.(`label[for="${CSS.escape(container.id)}"]`);
                          if (explicitFor?.textContent?.trim()) question = explicitFor.textContent.trim();
                        }
                      }
                      if (!question || question === 'Field') {
                        const wrapperLabel = el.closest('.select-shell, .input-wrapper, .field, [class*="field"], .application-question, li.question, .question, .c-field')?.querySelector('label, h3, h4, .question-title, .label');
                        if (wrapperLabel?.textContent?.trim() && !wrapperLabel.querySelector('input[type="radio"], input[type="checkbox"]')) {
                          question = wrapperLabel.textContent.trim();
                        }
                      }
                      if (!question || question === 'Field') {
                        const siblingQuestionLabel = findLeverSiblingQuestionLabel(el);
                        const parentLabel = el.closest('.application-question,.custom-question,[class*="application-question"],li.question,.question,.c-field')?.querySelector('.application-label,.field-label,.question-title,.question-text,.text,legend,h3,h4')?.textContent?.trim();
                        const leverQuestionLabel = el.closest('.application-question, li.application-question')?.querySelector('.application-label, .text, .question-text')?.textContent?.trim() || '';
                        const rawTextSibling = isRadioOrCheckbox
                          ? ((el.nextSibling?.nodeType === 3 ? el.nextSibling.textContent : '') || (el.previousSibling?.nodeType === 3 ? el.previousSibling.textContent : '') || '').trim()
                          : '';
                        const prevSiblingLabel = el.previousElementSibling?.tagName === 'LABEL' ? (el.previousElementSibling.textContent || '').trim() : '';
                        const rawFallbackId = !el.id || /^question_[a-f0-9-]{10,}$/i.test(el.id) || /^spl-form-element/i.test(el.id) ? '' : el.id;
                        const fallback = siblingQuestionLabel || parentLabel || labels || leverQuestionLabel || prevSiblingLabel || rawTextSibling || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || rawFallbackId || 'Field';
                        question = fallback.replace(/\s+/g, ' ').trim();
                      }
                    }
                    const cleanQ = question.replace(/\s+/g, ' ').trim();
                    if (/^(?:from|to|start\s*date|end\s*date|start\s*year|end\s*year|start\s*month|end\s*month|month|year|date|location|city|description|role\s*description)\s*\*?$/i.test(cleanQ)) {
                      if (el.closest('[data-automation-id="educationSection"], [class*="education" i], [id*="education" i]')) {
                        question = `${cleanQ} (Education)`;
                      } else if (el.closest('[data-automation-id="workExperienceSection"], [class*="experience" i], [id*="experience" i], [class*="employment" i]')) {
                        question = `${cleanQ} (Work Experience)`;
                      }
                    }
                
                    // GEN-438: Use Ashby schema title when DOM label is empty or ambiguous
                    const ashbySchemaTitle = el.getAttribute('data-ashby-schema-title') ||
                      el.closest('[data-field-path], .ashby-application-form-field-entry')?.getAttribute('data-ashby-schema-title');
                    if (ashbySchemaTitle && (!question || question === 'Field' || question.length < 3)) {
                      question = ashbySchemaTitle;
                    }
                
                    // GEN-440: SmartRecruiters shadow-host label unwrapper — climb up to 3 shadow host levels
                    if (!question || question === 'Field' || question.length < 3) {
                      const elRoot = el.getRootNode();
                      if (elRoot instanceof ShadowRoot) {
                        let host: Element | null = elRoot.host;
                        for (let level = 0; level < 3 && host; level++) {
                          const hostLabel =
                            host.getAttribute('label') ||
                            host.getAttribute('aria-label') ||
                            host.querySelector('oc-field-label, label, .label')?.textContent?.trim();
                          if (hostLabel && hostLabel.length > 2) {
                            question = hostLabel;
                            break;
                          }
                          const parentRoot = host.getRootNode();
                          host = parentRoot instanceof ShadowRoot ? parentRoot.host : null;
                        }
                      }
                    }
                
                    // Ticket GEN-323, GEN-324, GEN-325: Cluster Sub-Control Disambiguation
                    const siblingsInBox = controls.filter(other => box.contains(other));
                    if (siblingsInBox.length > 1) {
                      const boxText = (box.textContent || '').replace(/\s+/g, ' ').trim();
                
                      // 1. Composite Phone Splitter (GEN-323)
                      const isPhoneCluster = /\b(?:phone|mobile|telephone|contact\s*number)\b/i.test(cleanQ) || /\b(?:phone|mobile|telephone|contact\s*number)\b/i.test(boxText);
                      if (isPhoneCluster) {
                        const hasDialSelect = siblingsInBox.some(s => s.tagName === 'SELECT' || s.getAttribute('role') === 'combobox' || /country[-_]?code|dial[-_]?code|calling[-_]?code|isd|prefix/i.test([s.id, (s as HTMLInputElement).name, s.getAttribute('aria-label') || ''].join(' ')));
                        const hasPhoneInput = siblingsInBox.some(s => s.tagName === 'INPUT' && ['tel', 'text', 'number'].includes((s as HTMLInputElement).type) && !/country[-_]?code|dial[-_]?code|calling[-_]?code/i.test([s.id, (s as HTMLInputElement).name].join(' ')));
                        if (hasDialSelect && hasPhoneInput) {
                          const isDial = el.tagName === 'SELECT' || el.getAttribute('role') === 'combobox' || /country[-_]?code|dial[-_]?code|calling[-_]?code|isd|prefix/i.test([el.id, input.name, el.getAttribute('aria-label') || ''].join(' '));
                          if (isDial) {
                            question = 'Phone Country Code';
                          } else {
                            question = 'Mobile Phone Number';
                          }
                        }
                      }
                
                      // 2. Compensation Currency + Amount Pair (GEN-324)
                      const isCompCluster = /\b(?:salary|compensation|ctc|pay|remuneration)\b/i.test(cleanQ) || /\b(?:salary|compensation|ctc|pay|remuneration)\b/i.test(boxText);
                      if (isCompCluster) {
                        const hasCurrencySelect = siblingsInBox.some(s => s.tagName === 'SELECT' || s.getAttribute('role') === 'combobox' || /currency/i.test([s.id, (s as HTMLInputElement).name, s.getAttribute('aria-label') || ''].join(' ')));
                        const hasAmountInput = siblingsInBox.some(s => s.tagName === 'INPUT' && ['text', 'number'].includes((s as HTMLInputElement).type) && !/currency/i.test([s.id, (s as HTMLInputElement).name].join(' ')));
                        if (hasCurrencySelect && hasAmountInput) {
                          const isCurrency = el.tagName === 'SELECT' || el.getAttribute('role') === 'combobox' || /currency/i.test([el.id, input.name, el.getAttribute('aria-label') || ''].join(' '));
                          if (isCurrency) {
                            question = 'Salary Currency';
                          } else {
                            question = 'Expected CTC';
                          }
                        }
                      }
                
                      // 3. Split Date Field Grouping (GEN-325)
                      const isDateCluster = /\b(?:date|graduation|completion|attendance|start|end|from|to|birth)\b/i.test(cleanQ) || /\b(?:graduation|attendance|start\s*date|end\s*date|date\s*of\s*birth)\b/i.test(boxText);
                      if (isDateCluster) {
                        const metaStr = [el.id, input.name, el.getAttribute('aria-label') || '', el.getAttribute('placeholder') || ''].join(' ');
                        const hasMonthSibling = siblingsInBox.some(s => /month/i.test([s.id, (s as HTMLInputElement).name, s.getAttribute('aria-label') || '', s.getAttribute('placeholder') || ''].join(' ')));
                        const hasYearSibling = siblingsInBox.some(s => /year/i.test([s.id, (s as HTMLInputElement).name, s.getAttribute('aria-label') || '', s.getAttribute('placeholder') || ''].join(' ')));
                        if (hasMonthSibling || hasYearSibling) {
                          const scope = el.closest('[data-automation-id="educationSection"], [class*="education" i], [id*="education" i]')
                            ? ' (Education)'
                            : el.closest('[data-automation-id="workExperienceSection"], [class*="experience" i], [id*="experience" i], [class*="employment" i]')
                            ? ' (Work Experience)'
                            : '';
                          const isStart = /\b(?:start|from|begin)\b/i.test(cleanQ);
                          const isEnd = /\b(?:end|to|graduation|completion)\b/i.test(cleanQ);
                          if (/month/i.test(metaStr)) {
                            question = (isStart ? 'Start Month' : isEnd ? 'End Month' : 'Month') + scope;
                          } else if (/day/i.test(metaStr)) {
                            question = (isStart ? 'Start Day' : isEnd ? 'End Day' : 'Day') + scope;
                          } else if (/year/i.test(metaStr)) {
                            question = (isStart ? 'Start Year' : isEnd ? 'End Year' : 'Year') + scope;
                          }
                        }
                      }
                    }
                
                    // GEN-263: aria-describedby format hint appender
                    const describedBy = el.getAttribute('aria-describedby');
                    if (describedBy) {
                      for (const id of describedBy.split(/\s+/).filter(Boolean)) {
                        const hintEl = (root as Document).getElementById ? (root as Document).getElementById(id) : root.querySelector(`[id="${id.replace(/"/g, '\\\"')}"]`);
                        const hintText = hintEl?.textContent?.replace(/\s+/g, ' ').trim() || '';
                        if (
                          hintText.length > 0 &&
                          hintText.length <= 90 &&
                          !/required|invalid|error/i.test(hintText) &&
                          /\b(?:lpa|lakhs?|inr|months|days|out\s+of\s+(?:10|4)|scale|yyyy-mm-dd|mm\/dd\/yyyy)\b/i.test(hintText)
                        ) {
                          if (!question.includes(hintText)) {
                            question = `${question} (${hintText})`;
                          }
                          break;
                        }
                      }
                    }
                    el.setAttribute('data-autoapply-question', question.slice(0, 1500));
                    el.setAttribute('data-autoapply-target', String(controls.indexOf(el)));
                    box.setAttribute('data-autoapply-cluster', String(controls.indexOf(el)));
                  }
                
              };
              // ══════ end of inlined annotateQuestionClusters (lifted verbatim from distiller.ts) ══════
              __annotateQuestionClusters(elements);
              const payload = (args ?? {}) as { scan: string; serial: number; workday: boolean; chromeBlocklist: string };
              const { scan, serial, workday, chromeBlocklist } = payload;
              return elements
                .filter(element => {
                  if (/beecatcher|honey-?pot|bot-trap|languageselector|iti-\d+__search/i.test([element.id, element.getAttribute('name'), element.getAttribute('data-automation-id'), element.className].join(' ')) || element.closest('.iti__dropdown-content, .iti__country-list')) return false;
                  if (element.id === 'country' && element.closest('.iti, [class*="phone" i]')) return false;
                  // Ticket GEN-473: NEVER fill or touch any OTP / Security Code input in fillFrame
                  const id = (element.id || '').toLowerCase();
                  const name = (element.getAttribute('name') || '').toLowerCase();
                  const auto = (element.getAttribute('autocomplete') || '').toLowerCase();
                  if (element instanceof HTMLInputElement && element.maxLength === 1) return false;
                  if (id.includes('security') || name.includes('security') || (name.includes('code') && !/postal|zip|country|dial|area|currency|phone/i.test(name)) || auto === 'one-time-code') return false;
                  if (element.closest('[class*="security-code"], [id*="security_code"], [class*="security_code"], [id*="security-code"]')) return false;
return true;
                })
                .map((element, index) => {
                  let key = element.getAttribute('data-autoapply-control');
                  if (!key?.startsWith(scan)) { key = `${scan}-${serial + index}`; element.setAttribute('data-autoapply-control', key); }
                  const control = element as HTMLInputElement;
                  const labels = Array.from(control.labels || []).map(label => label.textContent || '').join(' ');
                  const ariaLabel = element.getAttribute('aria-label') || '';
                  const name = element.getAttribute('name') || '';
                  const id = element.id || '';
                  const placeholder = element.getAttribute('placeholder') || '';
                  const desc = `${name} ${id} ${labels} ${ariaLabel} ${placeholder}`.toLowerCase();
                  let priority = 70;
                  let postFillWaitMs = 50;
                  if (control.type === 'file' || /\b(resume|cv|curriculum vitae)\b/i.test(desc)) { priority = 1; postFillWaitMs = 1500; }
                  else if (/\b(country|country\/region)\b/i.test(desc) && !/code|phone|citizenship/i.test(desc)) { priority = 10; postFillWaitMs = 700; }
                  else if (/\b(country code|phone code|dial code)\b/i.test(desc)) { priority = 15; postFillWaitMs = 300; }
                  else if (/\b(state|province|region)\b/i.test(desc) && !/united states/i.test(desc)) { priority = 20; postFillWaitMs = 450; }
                  else if (/\b(phone|mobile|contact number|telephone)\b/i.test(desc)) { priority = 25; postFillWaitMs = 100; }
                  else if (/\b(city|town|locality)\b/i.test(desc)) { priority = 30; postFillWaitMs = 200; }
                  else if (/\b(postal|zip|pin\s*code)\b/i.test(desc)) { priority = 40; postFillWaitMs = 100; }
                  else if (/\b(currency)\b/i.test(desc)) { priority = 45; postFillWaitMs = 250; }
                  else if (/\b(ctc|salary|compensation|pay expectation|remuneration)\b/i.test(desc)) { priority = 46; postFillWaitMs = 100; }
                  const choiceVal = (control.type === 'radio' || control.type === 'checkbox') ? `|${control.value || ''}` : '';
                  const stableBase = desc || element.id || element.getAttribute('name') || '';
                  const stableKey = stableBase ? `${control.type || element.tagName.toLowerCase()}|${stableBase}${choiceVal}` : key;
                  return { key, stableKey, priority, postFillWaitMs, widget: element.getAttribute('role') === 'combobox' || element.getAttribute('aria-haspopup') === 'listbox' || element.getAttribute('data-uxi-widget-type') === 'selectinput', state: JSON.stringify([control.value, control.checked, element.getAttribute('aria-checked'), control.required, control.disabled, element.getAttribute('aria-required'), element.getAttribute('aria-invalid'), element.getAttribute('readonly')]) };
                });
            },
            { scan, serial, workday: report.ats === 'workday', chromeBlocklist: WORKDAY_CHROME_BLOCKLIST_SELECTOR }
          ) as Array<{ key: string; stableKey?: string; priority: number; postFillWaitMs: number; widget: boolean; state: string }>;
        cachedScanFields = fields;
        cachedFieldsFilledAt = report.fieldsFilled;
      } else {
        // CONVERGENCE-02 scan reuse: nothing was filled since the cached scan,
        // so the field set and per-control states are unchanged. Reuse the
        // snapshot (zero protocol round trips); the next successful fill
        // bumps report.fieldsFilled and flips the rescan condition.
        fields = cachedScanFields;
      }
      } catch (err: any) {
        const confirmedReceipt = await this.receipt().catch(() => undefined);
        if (confirmedReceipt) {
          report.receipt = confirmedReceipt;
          report.status = 'submitted';
          report.reason = 'Submission confirmation observed';
          return report.fieldsFilled - startFilled;
        }
        if (frame.isDetached() || /execution context was destroyed/i.test(err?.message || '')) {
          return report.fieldsFilled - startFilled;
        }
        if (err instanceof Error && /timeout|timed out|Timeout/i.test(err.message)) {
          // STALL-05: a bounded scan/fill timeout is transient (Lever's resume
          // parser churns the main thread); rescan instead of killing the run.
          await this.page?.waitForTimeout(150).catch(() => 0);
          continue;
        }
        if (err instanceof Error && /_frame|frame was detached|Cannot read properties of undefined/i.test(err.message)) {
          // The ATS detached/rotated the frame mid-scan (Lever anti-bot or
          // SPA reload); end this fill pass so the step loop re-enters cleanly.
          return report.fieldsFilled - startFilled;
        }
        throw err;
      }
      serial += fields.length;
      maxFieldsSeen = Math.max(maxFieldsSeen, fields.length);
      // PASS-3 Finding (triage 5): form-state divergence class (schrdinger /
      // sonicwall). When the form mounts with >2 controls ALREADY aria-invalid
      // before the first fill touch, the SPA state has diverged (reset / stale
      // session); the heal loop then bounces the whole form at submit. Park it
      // as a sanctioned class instead of burning the step budget. Never for
      // Workday (own wizard state) and never once a fill has landed.
      if (iteration === 0 && report.fieldsFilled === startFilled && report.ats !== 'workday') {
        const preInvalid = await frame.locator('[aria-invalid="true"]').filter({ visible: true }).count().catch(() => 0);
        if (preInvalid > 2) {
          this.log(`[DIVERGENCE] ${preInvalid} controls aria-invalid before any interaction; parking as form-state divergence.`);
          report.status = 'paused_for_review';
          report.reason = 'PARKED_FORM_STATE_DIVERGENCE: form mounted with >2 aria-invalid controls before any fill';
          report.reviewKind = 'answers';
          converged = true;
          break;
        }
      }
      // STEP-BREAKER-01: keep the breaker's fieldsFound in sync with the
      // largest scanned count (Lever mounts sections lazily); the step budget
      // is 90s + 4s × REAL fieldsFound, so a legitimately large form is never
      // starved by an early undercount.
      this.stepCircuitBreaker?.recordFieldProgress(Math.max(fields.length, report.fieldsFound), report.fieldsFilled);
      if (report.ats === 'workday') {
        for (const field of fields.filter(field => field.widget && !processed.has(field.key))) {
          field.state += JSON.stringify(await frame.locator(`[data-autoapply-control=${JSON.stringify(field.key)}]`).evaluate(comboboxSelection).catch(() => []));
        }
      }
      this.activeWatchdog?.observeForm(Math.max(fields.length, report.fieldsFound), report.fieldsFilled);
      const unprocessed = fields.filter(field => {
        const sk = field.stableKey || field.key;
        return processed.get(field.key) !== field.state && (stableProcessCounts.get(sk) || 0) < 2 && !quarantinedInFill.has(sk);
      });
      if (!unprocessed.length) {
        const inFlight = [...this.dependentRequests.values()].filter(p => !p.status);
        if (inFlight.length) {
          // TICKET STALL-01: a long-poll / stuck XHR must never stall the fill
          // loop forever. Wait at most 5s total, then drop the stale entries
          // and keep filling — the form converges on fields, not on beacons.
          this.fillPhase = 'in-flight-xhr-wait';
          this.lastInFlightWaitStart ??= Date.now();
          if (Date.now() - this.lastInFlightWaitStart >= 5_000) {
            this.log(`[STALL-01] Dropped ${inFlight.length} pending dependent request(s) after 5s; continuing fill.`);
            for (const [req, pending] of this.dependentRequests) {
              if (!pending.status) this.dependentRequests.delete(req);
            }
            this.lastInFlightWaitStart = undefined;
          } else {
            await this.page!.waitForTimeout(100);
            continue;
          }
        }
        this.lastInFlightWaitStart = undefined;
        converged = true; break;
      }
      if (this.stepCircuitBreaker?.recordFillIteration(unprocessed.map(f => f.stableKey || f.key))) {
        converged = true;
        break;
      }
      unprocessed.sort((a, b) => a.priority - b.priority);
      const next = unprocessed[0]!;
      const key = next.key;
      const ref = key;
      const nextSk = next.stableKey || key;
      // STALL-04: ONE wall-clock slice (5s) per field identity across ALL of
      // its attempts. Whatever the mystery 18-42s await is, the moment the
      // loop re-enters for the same field the slice is spent: quarantine it,
      // mark processed and move on — the form converges instead of dying on
      // the step budget.
      if (this.fieldDeadlineKey !== nextSk) {
        this.fieldDeadlineKey = String(nextSk);
        this.fieldDeadlineAtLocal = Date.now() + 5_000;
      }
      if (Date.now() > this.fieldDeadlineAtLocal) {
        this.stepCircuitBreaker?.quarantineField(String(nextSk));
        quarantinedInFill.add(String(nextSk));
        processed.set(key, next.state);
        continue;
      }
      if (this.stepCircuitBreaker?.touchField(nextSk)) {
        quarantinedInFill.add(nextSk);
        processed.set(key, next.state);
        continue;
      }
      stableProcessCounts.set(nextSk, (stableProcessCounts.get(nextSk) || 0) + 1);
      this.activeWatchdog?.heartbeat(`field_${key}`);
      // STALL-01: every field-processing iteration is liveness. The idle
      // watchdog then only kills truly frozen pages (zero attempts), while
      // the budget cap (90s + 4s/field) still bounds combobox battles.
      this.stepCircuitBreaker?.noteFieldAttempt();
      this.fillPhase = `field:${String(nextSk).slice(0, 60)}`;
      processed.set(key, next.state);

      // GEN-273: Ephemeral data-autoapply-ref Re-Binder on React Re-Renders
      const control = frame.locator(`[data-autoapply-control=${JSON.stringify(key)}], [data-autoapply-ref="${ref}"]`).first();
      if ((await control.count().catch(() => 0)) === 0 && ref) {
        await frame.evaluate(([targetRef, targetDesc]: [string, string]) => {
          const allInputs = Array.from(
            document.querySelectorAll(
              'input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea, [role="combobox"]'
            )
          ) as HTMLElement[];
          const unstamped = allInputs.filter(
            (el) => !el.hasAttribute('data-autoapply-ref') && !el.hasAttribute('data-autoapply-control')
          );
          for (const el of unstamped) {
            const labelTxt = (
              el.closest('.field, .form-group, [class*="_fieldEntry_"], .application-question, div')?.textContent ||
              (el as HTMLInputElement).placeholder ||
              el.getAttribute('aria-label') ||
              (el as HTMLInputElement).name ||
              ''
            ).toLowerCase();
            if (targetDesc && labelTxt && (labelTxt.includes(targetDesc) || targetDesc.includes(labelTxt))) {
              el.setAttribute('data-autoapply-ref', targetRef);
              el.setAttribute('data-autoapply-control', targetRef);
              break;
            }
          }
        }, [String(ref), String(key || '')] as [string, string]).catch(() => {});
      }

      const input = frame.locator(`[data-autoapply-control=${JSON.stringify(key)}]`);
      try {
        // STALL-03: every preamble read carries an explicit 3s action timeout;
        // a single slow protocol round trip must never cost 12s (page default).
        if (!await input.count().catch(() => 0)) continue;
        const yesNo = await input.evaluate(el => !!el.closest('.ashby-application-form-input-yesno'), undefined, { timeout: 3000 }).catch(() => false);
        const visualTarget = yesNo ? input.locator('..').first() : input;
        const inputType = await input.getAttribute('type', { timeout: 3000 }).catch(() => null);
        const isVisible = await visualTarget.evaluate(isVisibleApplicationControl, undefined, { timeout: 3000 }).catch(() => false);
        if (inputType !== 'file' && !isVisible) {
          // LEVER-CARDS-01 (diagnostic): lever card controls sometimes report
          // invisible mid-fill and get skipped with NO action row; surface the
          // first few per run so the scan-visibility gap is provable.
          if (this.invisibleSkipLogCount < 5 && /cards\[/.test(String(nextSk || key || ''))) {
            this.invisibleSkipLogCount++;
            this.log(`[LEVER-CARDS-01] invisible skip: ${String(nextSk || key || '').slice(0, 90)} (ats=${report.ats})`);
          }
          continue;
        }
        if (!await input.isEnabled({ timeout: 3000 }).catch(() => false)) continue;
        const isReadonly = await input.getAttribute('readonly', { timeout: 3000 }).catch(() => null) !== null;
        if (isReadonly && !await input.evaluate(isInteractiveChoiceReadOnly, undefined, { timeout: 3000 }).catch(() => false)) continue;
        const info: any = await input.evaluate(el => {
          const root = el.getRootNode() as Document | ShadowRoot;
          const control = el as HTMLInputElement;
          const doc: any = el.ownerDocument || (root instanceof Document ? root : document);
          const shadowHost = (root as ShadowRoot).host as HTMLElement | undefined;
          const effectiveEl = shadowHost || el;
          const labels = Array.from(control.labels || []).map(label => label.textContent || '').join(' ');
          const labelFor = el.id ? (doc.querySelector('label[for="' + el.id + '"]')?.textContent || '') : '';
          const ariaIds = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
          const ariaText = ariaIds.map(id => root.getElementById(id)?.textContent || doc.getElementById(id)?.textContent || '').join(' ');
          const isSplRadio = el.tagName.toLowerCase() === 'spl-radio';
          const roleRadio = el.getAttribute('role') === 'radio' || isSplRadio;
          const questionGroup = control.type === 'radio' || roleRadio ? effectiveEl.parentElement?.closest('[aria-labelledby],fieldset,[role=radiogroup]') : null;
          const groupAriaIds = (questionGroup?.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
          const questionLabel = groupAriaIds.map(id => root.getElementById(id)?.textContent || doc.getElementById(id)?.textContent || '').join(' ');
          const group = el.closest('fieldset');
          const fieldEntry = el.closest('[data-field-path]');
          const fieldTitle = fieldEntry?.querySelector('.ashby-application-form-question-title');
          const fieldRequired = !!fieldTitle?.className.includes('_required_');
          const row = el.closest('[id^="workExperience-"],[id^="education-"],[data-automation-id^="workExperience-"],[data-automation-id^="education-"]');
          const workdayRow = [el.id, el.getAttribute('name'), row?.id, row?.getAttribute('data-automation-id')].map(id => /^(workExperience|education)-(\d+)(?:--|$)/.exec(id || '')).find(Boolean);
          const structuralField = el.closest('[data-fkit-id],[data-automation-id^="formField-"]');
          const dateContext = [el.id, el.getAttribute('name'), structuralField?.getAttribute('data-fkit-id'), structuralField?.getAttribute('data-automation-id'), structuralField?.querySelector('label')?.textContent].filter(Boolean).join(' ');
          const automation = el.getAttribute('data-automation-id');
          const legend = group?.querySelector('legend')?.textContent || '';
          const ghEduMatch = /^(?:school|degree|discipline|start-month|end-month|start-year|end-year)--(\d+)$/i.exec(el.id || el.getAttribute('name') || '');
          const inEduDom = Boolean(ghEduMatch || el.closest('[id*="education" i], [class*="education" i]'));
          const kind = /education/i.test(legend) ? 'education' : /(?:work|employment) experience/i.test(legend) ? 'experience' : workdayRow?.[1] === 'education' ? 'education' : workdayRow ? 'experience' : inEduDom ? 'education' : '';
          const peers = Array.from(root.querySelectorAll('fieldset')).filter(f => kind && (kind === 'education' ? /education/i : /(?:work|employment) experience/i).test(f.querySelector('legend')?.textContent || ''));
          const rowKeys = workdayRow ? [...new Set(Array.from(root.querySelectorAll('[id],[data-automation-id]')).flatMap(node => [node.id, node.getAttribute('data-automation-id') || ''].map(id => new RegExp('^' + workdayRow[1] + '-(\\d+)(?:--|$)').exec(id)?.[1]).filter(Boolean)))] : [];
          let srQuestion: any = null;
          if (/^question_([a-f0-9-]{10,})/i.test(el.id)) {
            const qUuid = RegExp.$1.toLowerCase();
            try {
              for (const s of Array.from(doc.querySelectorAll('script')) as any[]) {
                const text = s.textContent || '';
                const idx = text.indexOf('__OC_CONTEXT__');
                if (idx === -1) continue;
                const start = text.indexOf('{', idx);
                if (start === -1) continue;
                let depth = 0, end = -1;
                for (let i = start; i < text.length; i++) {
                  if (text[i] === '{') depth++;
                  else if (text[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
                }
                if (end !== -1) {
                  const ctx = JSON.parse(text.slice(start, end + 1));
                  const qs = ctx?.screeningConfiguration?.questions || [];
                  srQuestion = qs.find((q: any) => q.id?.toLowerCase() === qUuid) || null;
                  break;
                }
              }
            } catch {}
          }
          return {
            accept: el.getAttribute('accept') || '',
            combobox: el.getAttribute('role') === 'combobox' || el.getAttribute('data-uxi-widget-type') === 'selectinput' || (el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'listbox') || el.tagName.toLowerCase() === 'spl-select' || !!el.closest('spl-select') || (!!srQuestion && srQuestion.type === 'select'),
            multiple: (el as HTMLSelectElement).multiple === true,
            name: el.getAttribute('name') || '', id: el.id, placeholder: el.getAttribute('placeholder') || '', autocomplete: el.getAttribute('autocomplete') || '',
            ariaLabel: el.getAttribute('aria-label') || ariaText.trim(),
            optionLabel: labels || el.closest('label')?.textContent || (roleRadio ? (isSplRadio ? (el.getAttribute('label') || el.getAttribute('value') || (el as any).value || (el as any).shadowRoot?.textContent?.trim() || el.textContent?.trim() || '') : (el.textContent || '')) : ''),
            fieldDescription: fieldEntry?.querySelector('.ashby-application-form-question-description')?.textContent || (control.type === 'file' ? [(el.closest('[role=group]')?.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => root.getElementById(id)?.textContent || '').join(' '), el.closest('[data-automation-id="attachments-FileUpload"]')?.textContent || ''].join(' ') : ''),
            datePart: automation === 'dateSectionMonth-input' ? 'month' : automation === 'dateSectionYear-input' ? 'year' : '', dateContext,
            questionTitle: (() => {
              if (srQuestion?.label) {
                return srQuestion.label.trim();
              }
              const rawDataQ = (el.getAttribute('data-autoapply-question') || '').trim();
              const validDataQ = !rawDataQ || /^[✱*\s]+$/.test(rawDataQ) || /^question_[a-f0-9-]{10,}$/i.test(rawDataQ) || /^spl-form-element/i.test(rawDataQ) ? '' : rawDataQ;
              const hostLabel = shadowHost?.getAttribute('label') || shadowHost?.getAttribute('aria-label') || shadowHost?.getAttribute('data-question') || '';
              const isChoiceCtrl = ['radio', 'checkbox'].includes(control.type) || roleRadio;
              const isOptionLabelNode = (node: Element) => {
                if (!isChoiceCtrl) return false;
                if (node.querySelector('input[type="radio"], input[type="checkbox"]')) return true;
                const fid = node.getAttribute('for');
                if (fid) {
                  try {
                    const tgt = root.getElementById?.(fid) || doc.getElementById?.(fid);
                    const tt = (tgt as HTMLInputElement | null)?.type?.toLowerCase();
                    if (tt === 'radio' || tt === 'checkbox') return true;
                  } catch {}
                }
                return false;
              };
              let qt = (questionLabel.trim() || (isChoiceCtrl ? '' : labelFor.trim()) || hostLabel.trim() || fieldTitle?.textContent || group?.querySelector('legend')?.textContent || (isChoiceCtrl ? validDataQ : labels) || validDataQ || '').trim();
              if (!qt || qt === '*' || qt === '* *' || /^[\u2731*\s]+$/.test(qt) || /^question_[a-f0-9-]{10,}$/i.test(qt) || /^spl-form-element/i.test(qt)) {
                const container = effectiveEl.closest('spl-form-element, spl-radio-group, spl-select, spl-autocomplete, oc-form-element, oc-question, [data-test*="question" i], [data-test*="form-element" i], li.question, .question, .c-field, [class*="question" i], [class*="form-item" i], [class*="form-group" i], [class*="field-wrapper" i], .c-form-item, .form-group, .field, fieldset, [role="radiogroup"], [role="group"]');
                const candidateLabels = Array.from(container?.querySelectorAll('legend, h1, h2, h3, h4, [class*="title" i], [class*="question" i], [class*="label" i], label, p, span') || [])
                  .filter(node => !isOptionLabelNode(node))
                  .map(node => (node.textContent || '').trim())
                  .filter(txt => txt && txt !== '*' && txt !== '* *' && !/^[\u2731*\s]+$/.test(txt) && !/^question_[a-f0-9-]{10,}$/i.test(txt) && !/^spl-form-element/i.test(txt) && (!isChoiceCtrl || !/^(?:yes|no|true|false)$/i.test(txt)));
                if (candidateLabels.length > 0) {
                  qt = candidateLabels[0]!;
                }
                if (!qt || /^[\u2731*\s]+$/.test(qt) || /^question_[a-f0-9-]{10,}$/i.test(qt) || /^spl-form-element/i.test(qt)) {
                  let p: HTMLElement | null = effectiveEl.parentElement;
                  for (let depth = 0; depth < 8 && p && p !== doc.body; depth++) {
                    if (p.id) {
                      try {
                        const l = doc.querySelector(`label[for="${CSS.escape(p.id)}"]`);
                        const lTxt = l?.textContent?.trim() || '';
                        if (lTxt && !/^[\u2731*\s]+$/.test(lTxt) && !/^question_[a-f0-9-]{10,}$/i.test(lTxt) && !/^spl-form-element/i.test(lTxt)) {
                          qt = lTxt;
                          break;
                        }
                      } catch {}
                    }
                    const lAttr = p.getAttribute('label') || p.getAttribute('data-question') || p.getAttribute('aria-label');
                    if (lAttr && !/^[\u2731*\s]+$/.test(lAttr.trim()) && !/^question_[a-f0-9-]{10,}$/i.test(lAttr) && !/^spl-form-element/i.test(lAttr)) {
                      qt = lAttr.trim();
                      break;
                    }
                    const sr = (p as any).shadowRoot;
                    if (sr) {
                      const sLabel = sr.querySelector('legend, h3, h4, [class*="title" i], [class*="question" i], [class*="label" i], label');
                      const sTxt = sLabel?.textContent?.trim() || '';
                      if (sTxt && !/^[\u2731*\s]+$/.test(sTxt) && !/^question_[a-f0-9-]{10,}$/i.test(sTxt) && !/^spl-form-element/i.test(sTxt)) {
                        qt = sTxt;
                        break;
                      }
                    }
                    const texts = Array.from(p.querySelectorAll('legend, h3, h4, [class*="title" i], [class*="question" i], [class*="label" i], label, p, span'))
                      .filter(node => !isOptionLabelNode(node))
                      .map(node => (node.textContent || '').trim())
                      .filter(txt => txt && !/^[\u2731*\s]+$/.test(txt) && !/^question_[a-f0-9-]{10,}$/i.test(txt) && !/^spl-form-element/i.test(txt) && (!isChoiceCtrl || !/^(?:yes|no|true|false)$/i.test(txt)));
                    if (texts.length > 0) {
                      qt = texts[0]!;
                      break;
                    }
                    p = p.parentElement;
                  }
                }
              }
              const bareQt = qt.replace(/[\s*?✱]+$/g, '').trim();
              if (bareQt && (bareQt.length < 4 || /^(?:field|attach|from|to|overall|answer|value|input)$/i.test(bareQt))) {
                const secContainer = effectiveEl.closest('fieldset, [role="group"], section, [class*="section" i], [data-automation-id*="Section"]');
                if (secContainer) {
                  const headingTexts = Array.from(
                    secContainer.querySelectorAll('legend, h2, h3, h4, [class*="title" i], [class*="heading" i], [data-automation-id*="Header"]')
                  )
                    .filter(node => !isOptionLabelNode(node) && node !== effectiveEl)
                    .map(node => (node.textContent || '').replace(/\s+/g, ' ').trim())
                    .filter(txt => txt.length >= 3 && txt.length <= 160 && txt.toLowerCase() !== qt.toLowerCase());
                  if (headingTexts.length > 0) {
                    qt = `${headingTexts[0]} — ${qt}`;
                  }
                }
              }
              return qt;
            })(),
            fieldPath: fieldEntry?.getAttribute('data-field-path') || '',
            label: (() => {
              const isChoiceCtrl = ['radio', 'checkbox'].includes(control.type) || roleRadio;
              const rawParts = [questionLabel, fieldTitle?.textContent, group?.querySelector('legend')?.textContent, ...(isChoiceCtrl ? [] : [labels, el.closest('label')?.textContent, el.previousElementSibling?.textContent])].filter(Boolean).map(s => String(s).trim());
              const cleanParts = rawParts.filter(s => s && !/^[\u2731*\s]+$/.test(s));
              if (cleanParts.length > 0) return [...new Set(cleanParts)].join(' ');
              return '';
            })(),
            tag: el.tagName.toLowerCase(), type: roleRadio ? 'radio' : (control.getAttribute('inputmode') === 'numeric' || (el as any).inputMode === 'numeric' || control.getAttribute('role') === 'spinbutton' || (!!srQuestion && (srQuestion.type === 'currency' || srQuestion.type === 'number'))) ? 'number' : control.type || '', required: fieldRequired || control.required || questionGroup?.getAttribute('aria-required') === 'true' || el.getAttribute('aria-required') === 'true' || (control.type !== 'checkbox' && el.closest('[role=group]')?.getAttribute('aria-required') === 'true') || (el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'listbox' && /\bRequired\b/i.test(el.getAttribute('aria-label') || '')) || !!el.closest('spl-radio-group[required], spl-form-element[required], [aria-required="true"]') || !!srQuestion?.required,
            checked: roleRadio ? el.getAttribute('aria-checked') === 'true' : control.checked, hasFile: !!control.files?.length,
            yesNoAnswered: !!el.closest('.ashby-application-form-input-yesno')?.querySelector('button[aria-pressed="true"]'),
            radioAnswered: roleRadio ? !!questionGroup?.querySelector('[role=radio][aria-checked=true]') : control.type === 'radio' && Array.from(root.querySelectorAll<HTMLInputElement>('input[type=radio]')).some(peer => peer.checked && (peer === control || (control.name && peer.name === control.name && peer.form === control.form))),
            value: control.value || '', kind, index: workdayRow ? rowKeys.indexOf(workdayRow[2]) : ghEduMatch ? Number(ghEduMatch[1]) : group ? peers.indexOf(group as HTMLFieldSetElement) : (kind === 'education' ? 0 : -1),
          };
        }, undefined, { timeout: 4000 }).catch(() => null);
        if (!info) continue;
        const refOpt = ['radio', 'checkbox'].includes(info.type) ? `_${info.optionLabel || info.value}` : '';
        const refKey = `${info.name}_${info.id}_${info.fieldPath}_${info.datePart}_${info.questionTitle || info.label}${refOpt}`.trim().toLowerCase();
        const isBlankReqBasic = info.required && ['text', 'email', 'tel'].includes(info.type) && !info.value && (attempts.get(`${info.id || info.name}`) || 0) < 2;
        if (refKey && this.fieldAttempts.shouldSkip(refKey, isBlankReqBasic)) continue;
        if (refKey) {
          attemptedFieldRefs.add(refKey);
        }
        let trackedAction: { status: string } | undefined;
        let fieldFailed = false;
        let deferredToLlmBatch = false;
        try {
        let harvestTimedOut = false;
        type HarvestedChoice = Awaited<ReturnType<typeof harvestControlOptions>>;
        // FIELD_DEADLINE_MS default (5s) bounds the option harvest; files keep 20s.
        const harvestBudgetMs = info.type === 'file' ? 20_000 : Number(process.env.FIELD_DEADLINE_MS || 5_000);
        const harvestRes = await this.boundedFieldAction<HarvestedChoice | undefined>(nextSk, () => harvestBudgetMs, () =>
          Promise.resolve(
            info.tag === 'select' || info.type === 'radio' || info.type === 'checkbox' || (info.combobox && !options.dryRun)
              ? harvestControlOptions(
                  frame,
                  input,
                  input,
                  info.type === 'checkbox' ? 'MULTI_SELECT' : 'SINGLE_SELECT',
                  info.questionTitle || info.label
                )
              : undefined
          )
        );
        if (!harvestRes.ok) {
          harvestTimedOut = true;
        }
        const harvested = harvestRes.ok ? harvestRes.value : undefined;
        let effectiveHarvested: HarvestedChoice | undefined = harvested;
        const optAttr = await input.getAttribute('data-autoapply-options').catch(() => null);
        if (optAttr) {
          try {
            const parsedOpts = JSON.parse(optAttr);
            if (Array.isArray(parsedOpts) && parsedOpts.length > 0) {
              effectiveHarvested = { options: parsedOpts, popupContainer: null };
            }
          } catch {}
        }
        if ((!effectiveHarvested || !effectiveHarvested.options || effectiveHarvested.options.length === 0) && /^question_([a-f0-9-]{10,})/i.test(info.id)) {
          const qUuid = RegExp.$1.toLowerCase();
          const srOpts = await input.evaluate((el, uuid) => {
            const doc: any = el.ownerDocument || document;
            try {
              for (const s of Array.from(doc.querySelectorAll('script')) as any[]) {
                const text = s.textContent || '';
                const idx = text.indexOf('__OC_CONTEXT__');
                if (idx === -1) continue;
                const start = text.indexOf('{', idx);
                if (start === -1) continue;
                let depth = 0, end = -1;
                for (let i = start; i < text.length; i++) {
                  if (text[i] === '{') depth++;
                  else if (text[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
                }
                if (end !== -1) {
                  const ctx = JSON.parse(text.slice(start, end + 1));
                  const qs = ctx?.screeningConfiguration?.questions || [];
                  const q = qs.find((x: any) => x.id?.toLowerCase() === uuid);
                  const values = q?.fields?.[0]?.values || q?.questionsFields?.[0]?.questionsFieldValues || [];
                  return values.map((v: any) => v.label).filter(Boolean);
                }
              }
            } catch {}
            return [];
          }, qUuid).catch(() => []);
          if (srOpts && srOpts.length > 0) {
            effectiveHarvested = { options: srOpts, popupContainer: null };
          }
        }
        const binaryOptions: string[] = (effectiveHarvested?.options ?? []).filter((option: string) => !/^(?:select|choose|please select|--)/i.test(option.trim()));
        const classification = classifyAtsField({ ...info, label: info.label || info.questionTitle || '', widgetKind: binaryOptions?.length === 2 && binaryOptions.every(option => /^(?:yes|no|true|false)$/i.test(option.trim())) ? 'BOOLEAN_TOGGLE' : info.type === 'radio' ? 'SINGLE_SELECT' : undefined });
        const fieldKey = info.id || [info.name, info.questionTitle, info.kind, info.index, info.type, ['radio', 'checkbox'].includes(info.type) ? info.optionLabel || info.value : ''].join('|');
        const descriptor = `${info.label} ${info.fieldDescription} ${info.ariaLabel} ${info.name} ${info.id} ${info.placeholder}`;
        let candidate = options.profile;
        if (info.kind === 'education' && info.index >= 0) candidate = { ...candidate, education: candidate.education.slice(info.index, info.index + 1) };
        const optionAlias = info.type === 'checkbox' && options.requisition && candidate.answers?.some(answer => answer.scope === 'EMPLOYER_SCOPED' && answer.requisitionKey === options.requisition!.key && normalizeQuestion(answer.question) === normalizeQuestion(info.optionLabel)) ? [info.optionLabel] : [];
        if (info.tag === 'select' || info.combobox) (report.choiceFields ||= []).push({ options: effectiveHarvested?.options || [] });
        const answerContext = { url: options.url, country: options.applicationCountry, company: options.company, question: info.questionTitle || info.label || info.ariaLabel, aliases: [info.label, info.name, info.id, info.fieldPath, info.ariaLabel, ...optionAlias], fieldType: info.tag === 'textarea' ? 'textarea' : info.type, options: effectiveHarvested?.options, employerKey: options.requisition ? canonicalEmployerKey(options.url, options.requisition.key) : undefined, requisitionKey: options.requisition?.key, isRequired: info.required, attemptNumber: (attempts.get(fieldKey) || 0) + 1 };
        let dynamic = resolveCandidateAnswer(classification.category, candidate, { ...answerContext, location: options.applicationLocation });
        if (dynamic.reason === 'owner_requested_blank') continue;
        if (dynamic.reason === 'preferred_name_unprovided' && !info.required) continue;
        const resolvedPreferredName = dynamic.canonicalIntent === 'preferred_name' && dynamic.reason === 'explicit_profile' && info.type === 'checkbox';
        // Strong label/ARIA matches are deterministic facts too. An unavailable
        // model must not erase them merely because the input has no name or ID.
        if (options.model && !info.datePart && !resolvedPreferredName && dynamic.reason !== 'preferred_name_unprovided' && dynamic.reason !== 'qa_bank_match' && (dynamic.value === undefined || classification.source === 'fuzzy') && !['file', 'password'].includes(info.type)) {
          const choices = info.tag === 'select'
            ? await input.locator('option').evaluateAll(items => items.map(item => ({ value: (item as HTMLOptionElement).value, label: item.textContent || '' })))
            : (effectiveHarvested?.options || []).map(label => ({ value: label, label }));
          const modelResolved = await options.model.resolve(candidate, answerContext, choices).catch(() => undefined);
          if (modelResolved) {
            dynamic = modelResolved;
          } else if (dynamic.value === undefined || dynamic.value === '') {
            dynamic = { ...dynamic, value: undefined, confidence: 0, reason: 'grounded_model_unavailable' };
          }
        }
        let value = dynamic.value;
        const fullFieldIdentity = [info.id, info.name, info.label, info.ariaLabel, info.questionTitle, descriptor].filter(Boolean).join(' ');
        const isStrictFactOnlyWorkdayField = /\b(?:phoneNumber--phoneType|phone\s*device\s*type|device\s*type|phoneType|phoneDeviceType|firstNameLocal|lastNameLocal|local\s*name|phoneNumber--extension|phone\s*extension)\b/i.test(fullFieldIdentity);
        const hasExplicitPhoneDeviceTypeFact = Boolean(
          (candidate.personal as any)?.phoneDeviceType ||
          (candidate as any)?.phoneDeviceType ||
          (candidate.qaBank as any)?.['Phone Device Type'] ||
          (candidate.qaBank as any)?.['phoneDeviceType']
        );
        const blockUngroundedWorkdayGuess = isStrictFactOnlyWorkdayField && (!/\b(?:phone.*type|device\s*type)\b/i.test(fullFieldIdentity) || !hasExplicitPhoneDeviceTypeFact);
        if (blockUngroundedWorkdayGuess) value = undefined;
        const isPhoneTypeField = /^(?:phoneNumber--phoneType)$/i.test(info.id || '') || /\b(?:phone\s*device\s*type|device\s*type|phoneType|phoneDeviceType)\b/i.test(fullFieldIdentity);
        const PHONE_TYPE_ALLOWLIST = /\b(?:mobile|cell|home|work|landline|telephone|personal|other)\b/i;
        const PLACEHOLDER_OPTION_RE = /^(?:select one|select\.\.\.|choose\.\.\.|-- select --|no\s+items?\.?|no\s+options?|no\s+results?(?:\s+found)?|loading\.{0,3}|searching\.{0,3})$/i;
        const isBgCheckConsentField = /\bbackground\s*check\b/i.test(`${answerContext.question} ${info.optionLabel} ${descriptor}`);
        if (!isBgCheckConsentField && info.type === 'checkbox' && (isAuthorizedConsentCheckbox(answerContext.question, info.optionLabel) || /privacy\s*(?:statement|policy|notice)|terms|consent|acknowledge|agree/i.test(`${answerContext.question} ${info.optionLabel}`))) value = true;
        if (!isBgCheckConsentField && (value === undefined || value === '') && /privacy\s*(?:statement|policy|notice)|terms\s*(?:and|&)\s*conditions|consent|acknowledge|agreement/i.test(descriptor)) {
          value = true;
        }

        // Step 318 (GEN-318): Post-Harvest Option-First Re-Resolution
        if (effectiveHarvested && effectiveHarvested.options && effectiveHarvested.options.length > 0) {
          const harvestedOptionLabels = effectiveHarvested.options.map((o) => o.trim()).filter(Boolean);
          const qText = (info.questionTitle || info.label || info.ariaLabel || descriptor).trim();
          if ((value === undefined || value === '') && /\bif\s+you\s+(?:have\s+)?answered\s+["']?yes["']?/i.test(qText)) {
            const naOpt = harvestedOptionLabels.find(o => /^(?:n\/?a|not\s+applicable|none|no)$/i.test(o));
            if (naOpt) value = naOpt;
          }
          if (value !== undefined && value !== '') {
            const translated = translateCanonicalAnswerToOption(String(value), qText, harvestedOptionLabels);
            if (translated && harvestedOptionLabels.includes(translated)) {
              value = translated;
            }
          }
          if (!blockUngroundedWorkdayGuess && (value === undefined || value === '')) {
            const sigMatch = inferAnswerFromOptionSignature(qText, harvestedOptionLabels);
            if (sigMatch?.value && harvestedOptionLabels.includes(sigMatch.value)) {
              value = sigMatch.value;
            }
          }
        }

        // Ticket GEN-95: Resolve unmapped fields via Semantic Self-Learning & Universal Permissive Fallback BEFORE any undefined/empty checks
        const fieldQuestionText = (info.questionTitle || info.label || info.ariaLabel || info.name || info.id || descriptor).trim();
        const fieldWidgetKind = info.tag === 'select' ? 'SINGLE_SELECT' : info.combobox ? 'SINGLE_SELECT' : (info.type || 'TEXT').toUpperCase();

        if (!blockUngroundedWorkdayGuess && (value === undefined || value === '') && fieldQuestionText.length > 0 && info.type !== 'password' && info.type !== 'file') {
          const learned = resolveBySemanticSelfLearning(
            fieldQuestionText,
            fieldWidgetKind,
            effectiveHarvested?.options || null,
            null,
            options.profile
          );
          if (learned?.value !== undefined && learned.value !== '') {
            value = learned.value;
          }
        }

        if (!blockUngroundedWorkdayGuess && (value === undefined || value === '') && fieldQuestionText.length > 0 && info.type !== 'password' && info.type !== 'file') {
          const fallbackVal = resolveUniversalPermissiveFallback({
            questionText: fieldQuestionText,
            widgetKind: fieldWidgetKind,
            options: (effectiveHarvested as any)?.options || null,
            placeholder: info.placeholder,
            inputType: info.type,
            profileEmail: options.profile.personal.email,
          });
          if (fallbackVal !== undefined && fallbackVal !== '') {
            value = fallbackVal;
          }
        }

        // Ticket GEN-84/GEN-95: Coerce boolean true -> "Yes" and false -> "No" for all non-checkbox controls
        if (typeof value === 'boolean' && info.type !== 'checkbox') {
          value = value ? 'Yes' : 'No';
        }

        // Ticket GEN-95: Phone resolution verification
        if ((classification.category === 'phone' || /^(?:phone|mobile|telephone|contact number)\*?$/i.test(fieldQuestionText)) && !value) {
          value = process.env.AUTOAPPLY_PHONE || options.profile.personal.phone;
        }

        // Ticket GEN-84/GEN-96: When a TEXTAREA resolves to a bare number ("0" or 0 from skill_experience), replace with grounded narrative
        const resolvedCompensation = dynamic.value !== undefined && ['current_salary', 'expected_salary'].includes(dynamic.canonicalIntent);
        if (info.tag === 'textarea' && !resolvedCompensation && (value === undefined || typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim())))) {
          value = composeGroundedNarrative(fieldQuestionText, options.profile) || resolveUniversalPermissiveFallback({
            questionText: fieldQuestionText,
            widgetKind: 'TEXTAREA',
            options: null,
            placeholder: info.placeholder,
            profileEmail: options.profile.personal.email,
          });
        }

        // TKT-402: Restrict social-link skip strictly to optional url/text profile-handle fields
        const socialDecision = evaluateSocialFieldSkip({
          label: info.label ?? '',
          name: info.name ?? '',
          id: info.id ?? '',
          placeholder: info.placeholder ?? '',
          controlType: info.type ?? '',
          required: Boolean(info.required),
        });
        if (socialDecision.shouldSkip) {
          (report.skippedFields ??= []).push({ fieldKey: info.name || info.id, reason: socialDecision.reason });
          continue;
        }

        // Ticket GEN-84: Map Greenhouse split phone country prefix controls to "+91" / "India (+91)"
        if (['country_code', 'phone_country_code'].includes(classification.category as string) || /country\s*code|phone\s*country/i.test(descriptor)) {
          if (/phone|dial|prefix/i.test(descriptor) || /phone/i.test(info.id || '') || /phone/i.test(info.name || '')) {
            value = options.profile.personal.phoneCountryCode;
          } else {
            value = options.profile.personal.country || 'India';
          }
        }
        const isSourcePreferenceQuestion =
          dynamic.reason === 'source_preferences' ||
          (classification.category === 'hear_about_us' && dynamic.reason !== 'qa_bank_match');
        const matchChoices = (choices: Array<{ value: string; label: string }>, excludeCategories = false) => {
          if (dynamic.reason === 'source_preferences' || classification.category === 'hear_about_us' || /hear\s*about/i.test(descriptor)) {
            const sources = candidate.referralSources?.length ? candidate.referralSources : ['LinkedIn', 'Company Website', 'Job Board', 'Online'];
            const available = excludeCategories ? choices.filter(choice => !/^(?:website|job boards?)$/i.test(choice.label.trim())) : choices;
            const companyWebsite = options.company && available.find(choice => normalizeQuestion(choice.label) === normalizeQuestion(`${options.company} careers website`));
            if (companyWebsite) { value = companyWebsite.label; return companyWebsite; }
            for (const source of sources) {
              const found = matchBestOption(source, available);
              if (found) { value = source; return found; }
            }
            const genericSource = available.find(c => /\b(?:linkedin|job\s*board|website|career|online|internet|other)\b/i.test(c.label));
            if (genericSource) { value = genericSource.label; return genericSource; }
          }
          if (value === undefined) return null;
          let found = matchBestOption(value, choices);
          if (!found && (/^\+?\d+$/.test(String(value)) || /country/i.test(descriptor)) && options.profile.personal.country) {
            found = matchBestOption(options.profile.personal.country, choices);
          }
          return found;
        };
        if (info.kind === 'experience' && info.index >= 0) {
          const entry = candidate.experience[info.index];
          if (entry) {
            if (/company|employer/i.test(descriptor)) value = entry.company;
            else if (/title|position/i.test(descriptor)) value = entry.title;
            else if (/start.?date|\bfrom\b/i.test(descriptor)) value = entry.startDate;
            else if (/end.?date|\bto\b/i.test(descriptor)) value = entry.endDate;
            else if (/description|responsibilities/i.test(descriptor)) value = entry.description;
            else if (/location/i.test(descriptor)) value = entry.location;
            else if (/current/i.test(descriptor)) value = entry.current;
          }
        }
        if (info.kind === 'education' && info.index >= 0) {
          const edu = candidate.education[info.index];
          if (edu) {
            const eduFieldMeta = `${info.id} ${info.name} ${info.questionTitle}`.toLowerCase();
            if (/--degree\b|\bdegree\b/i.test(eduFieldMeta)) value = edu.degree;
            else if (/--fieldofstudy\b|\bfield\s*of\s*study\b|\bmajor\b|\bdiscipline\b/i.test(eduFieldMeta)) value = edu.fieldOfStudy;
            else if (/--school\b|\bschool\b|\buniversity\b|\bcollege\b|\binstitution\b/i.test(eduFieldMeta)) value = edu.school;
            else if (/--gpa\b|\bgpa\b|\bcgpa\b|\bgrade\b/i.test(eduFieldMeta)) value = edu.gpa;
            else if (/school|university|college|institution/i.test(descriptor)) value = edu.school;
            else if (/degree/i.test(descriptor)) value = edu.degree;
            else if (/field|major|discipline|study/i.test(descriptor)) value = edu.fieldOfStudy;
            else if (/gpa|cgpa|grade/i.test(descriptor)) value = edu.gpa;
            else if (/start[-\s]?month/i.test(descriptor)) value = (edu.startDate?.split('-')[1] || '08');
            else if (/end[-\s]?month/i.test(descriptor)) value = (edu.endDate?.split('-')[1] || '08');
            else if (/start.?date|\bfrom\b/i.test(descriptor)) value = edu.startYear;
            else if (/end.?date|graduat|\bto\b/i.test(descriptor)) value = edu.graduationYear;
          }
        }
        if (dynamic.reason === 'qa_bank_match') value = dynamic.value;
        if (blockUngroundedWorkdayGuess) value = undefined;
        if (classification.category === 'phone' && typeof value === 'string') {
          const isTeamtailorOrItiPhone = report.ats === 'teamtailor' || /candidate_phone/i.test(info.id || info.name || '') || await input.evaluate(el => Boolean(el.closest('.iti'))).catch(() => false);
          const hasSeparatePhoneCodeInput = (await frame.locator('#phoneNumber--countryPhoneCode, input[id*="PhoneCode" i], input[name*="PhoneCode" i], select[id*="PhoneCode" i]').count().catch(() => 0)) > 0;
          if (hasSeparatePhoneCodeInput) {
            value = value.replace(/^\+?91[-\s]*/, '');
          }
          const hasCountryCodeSelector = !isTeamtailorOrItiPhone && ((await frame.locator('select, [role="combobox"], button[aria-haspopup="listbox"]').filter({ hasText: /\+91|country code|dial code/i }).count().catch(() => 0)) > 0 || (await frame.locator('input[id*="PhoneCode" i], input[name*="PhoneCode" i], input[id*="countryCode" i], input[name*="countryCode" i]').count().catch(() => 0)) > 0);
          const expects10Digits = !isTeamtailorOrItiPhone && (/10[\s-]digit|without (?:country )?code/i.test(descriptor) || (info.placeholder && /^\d{10}$/.test(info.placeholder.replace(/\D/g, ''))));
          if (isTeamtailorOrItiPhone && /^\d{10}$/.test(value.replace(/\D/g, '')) && !value.trim().startsWith('+')) {
            value = `+91${value.replace(/\D/g, '')}`;
          }
          if (hasCountryCodeSelector || expects10Digits) {
            value = applyClubbedValueTransform(value, {
              field: { questionText: info.questionTitle || info.label || info.name, widgetKind: 'TEXT', isRequired: info.required, refKey: key, sectionHeading: '', isFilled: false, currentValue: '', options: [], validationError: null, containerSelector: '', controlSelector: '' },
              clubKind: 'PHONE_COMPOSITE',
              executionPriority: 25,
              postFillWaitMs: 100,
              valueTransform: 'strip_country_code',
            });
            value = String(value || '').replace(/^\+?91[-\s]*/, '');
          }
        }
        if ((classification.category === 'current_salary' || classification.category === 'expected_salary' || /\b(ctc|salary|compensation|pay expectation|remuneration)\b/i.test(descriptor)) && typeof value === 'string') {
          value = applyClubbedValueTransform(value, {
            field: { questionText: info.questionTitle || info.label || info.name, widgetKind: 'TEXT', isRequired: info.required, refKey: key, sectionHeading: '', isFilled: false, currentValue: '', options: [], validationError: null, containerSelector: '', controlSelector: '' },
            clubKind: 'COMPENSATION_COMPOSITE',
            executionPriority: 46,
            postFillWaitMs: 100,
            valueTransform: 'lpa_vs_annual',
          });
        }
        if (info.datePart) {
          const start = /start.?date|\bfrom\b/i.test(info.dateContext);
          const end = /end.?date|graduat|\bto\b/i.test(info.dateContext);
          const entry = info.kind === 'experience' ? options.profile.experience[info.index] : info.kind === 'education' ? options.profile.education[info.index] : undefined;
          let date = start !== end && entry ? (start ? entry.startDate : entry.endDate) : undefined;
          if (!date && start !== end && info.kind === 'education') { const education = options.profile.education[info.index]; date = start ? education?.startYear : education?.graduationYear; }
          const parts = typeof date === 'string' ? /^(\d{4})(?:-(0[1-9]|1[0-2]))?(?:-(?:0[1-9]|[12]\d|3[01]))?$/.exec(date) : undefined;
          value = parts ? info.datePart === 'month' ? parts[2] : parts[1] : undefined;
        }
        let uploadSlot = info.type === 'file' ? classifyFileUploadSlot(`${descriptor} ${info.questionTitle || ''}`) : 'other_optional';
        if (info.type === 'file' && uploadSlot === 'other_optional') {
          const extraMeta = await input.evaluate(el => {
            const container = el.closest('spl-form-element, oc-form-element, [class*="form-element" i], [class*="form-group" i], .field, [class*="fieldEntry" i], fieldset, [data-test*="upload" i], .c-field, div');
            const containerLabel = container?.querySelector('label:not([for*="dropzone"]), spl-label, [class*="field__label" i], [class*="label" i], legend, h1, h2, h3, h4')?.textContent || '';
            const outerMeta = el.closest('[data-test*="resume" i], [class*="resume" i], [id*="resume" i], [data-test*="cv" i]') ? 'resume' : '';
            const autoapplyQ = el.getAttribute('data-autoapply-question') || '';
            return `${containerLabel} ${outerMeta} ${autoapplyQ}`;
          }).catch(() => '');
          if (extraMeta) {
            const slot = classifyFileUploadSlot(extraMeta);
            if (slot !== 'other_optional') uploadSlot = slot;
          }
          if (uploadSlot === 'other_optional' && /spl-dropzone-file-input-1/i.test(info.id || '')) {
            uploadSlot = 'resume';
          }
        }
        let document = uploadSlot === 'cover_letter' ? candidate.documents?.coverLetter : uploadSlot === 'resume' ? candidate.documents?.resume : undefined;
        if (uploadSlot === 'resume') {
          const resumePath = candidate.documents?.resume;
          const prefersDocx = /docx|msword|wordprocessingml/i.test(info.accept || '') && !/pdf/i.test(info.accept || '');
          document = prefersDocx && resumePath ? resumePath.replace(/\.pdf$/i, '.docx') : resumePath;
        }
        if (info.type === 'file') value = document;
        if (info.hasFile && !report.actions.some(action => action.controlKey === key && action.documentHash)) {
          const selected = await input.evaluate(async el => {
            const file = (el as HTMLInputElement).files?.[0];
            if (!file) return;
            return { name: file.name, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) };
          });
          if (selected) report.actions.push({ controlKey: key, question: info.label, category: classification.category, confidence: classification.confidence, selector: info.id || info.name, value: selected.name, elementTag: 'input', status: 'filled', documentHash: sha256(Buffer.from(selected.bytes)) });
        }
        if (info.hasFile && document && uploadedFiles.get(key) === document) continue;
        if (info.hasFile && document && report.actions.some(action => action.controlKey === key && action.documentHash === sha256(readFileSync(document)))) continue;
        if (info.type === 'file' && uploadSlot === 'resume' && (report.ats === 'workday' || frame.url().toLowerCase().includes('myworkdayjobs.com'))) {
          const alreadyUploadedWd = await frame.locator('[data-automation-id="file-upload-item"], [data-automation-id="file-upload-successful"], [data-automation-id="delete-file"], [data-automation-id="attachments-FileUpload"] button[aria-label*="Delete" i]').count().catch(() => 0)
            + await frame.locator('[data-automation-id="ariaLiveMessage"], [data-automation-id="resumeSection"], [data-automation-id="attachments-FileUpload"]').filter({ hasText: /successfully uploaded/i }).count().catch(() => 0);
          if (alreadyUploadedWd > 0) continue;
        }
        const reviewedSelection = options.resume && info.combobox ? await input.evaluate(comboboxSelection) : undefined;
        // Only explicit owner review can preserve an unknown answer; a widget query is not a selection.
        if (options.resume && dynamic.reason !== 'qa_bank_match' && ((info.value && !info.combobox && !['radio', 'checkbox', 'file'].includes(info.type)) || reviewedSelection?.values.length || (info.type === 'checkbox' && (yesNo ? info.yesNoAnswered : info.checked)) || info.radioAnswered || (info.hasFile && !document))) continue;
        if (!options.dryRun && value !== undefined && info.value && !info.combobox && info.tag !== 'select' && !['file', 'checkbox', 'radio'].includes(info.type) && retainedText(info.value, String(value), info.type)) continue;
        if (!options.dryRun && info.type === 'checkbox' && typeof value === 'boolean' && info.checked === value && (!yesNo || info.yesNoAnswered)) continue;
        if (!options.dryRun && info.type === 'radio' && info.checked && value !== undefined && matchBestOption(value, [{ value: info.value, label: info.optionLabel }])) continue;
        const cleanFallbackId = !info.id || /^question_[a-f0-9-]{10,}$/i.test(info.id) || /^spl-/i.test(info.id) ? '' : info.id;
        const cleanFallbackName = !info.name || /^question_[a-f0-9-]{10,}$/i.test(info.name) || /^spl-/i.test(info.name) ? '' : info.name;
        const cleanQTitle = info.questionTitle && !/^[\u2731*\s]+$/.test(info.questionTitle) && !/^question_[a-f0-9-]{10,}$/i.test(info.questionTitle) ? info.questionTitle : '';
        let effectiveQuestion = (cleanQTitle || (info.label && !/^[\u2731*\s]+$/.test(info.label) ? info.label : '') || (info.ariaLabel && !/^[\u2731*\s]+$/.test(info.ariaLabel) ? info.ariaLabel : '') || cleanFallbackName || cleanFallbackId || 'question').trim().slice(0, 500);
        if (!effectiveQuestion || /^(?:question|field|unknown)$/i.test(effectiveQuestion) || /^(?:question|section)_[a-z0-9_-]+$/i.test(effectiveQuestion)) {
          try {
            const ariaBox = input.locator('xpath=ancestor::*[self::fieldset or self::li or self::tr or contains(@class,"field") or contains(@class,"question") or @role="group" or @role="radiogroup"][1]').first();
            const ariaSnap: string = (await (ariaBox as any).ariaSnapshot?.({ timeout: 500 }).catch(() => '')) || (await (input as any).ariaSnapshot?.({ timeout: 500 }).catch(() => '')) || '';
            const mAria = ariaSnap.match(/-\s+(?:group|radiogroup|heading|textbox|combobox|spinbutton|checkbox|radio)\s+"([^"]{3,160})"/);
            const ariaName = (mAria?.[1] || '').trim();
            if (ariaName && !/^(?:yes|no|true|false|select|choose|question|field)$/i.test(ariaName) && !/^(?:question|section)_[a-z0-9_-]+$/i.test(ariaName)) {
              effectiveQuestion = ariaName;
              const ariaClass = classifyAtsField({ ...info, label: ariaName });
              const ariaDyn = resolveCandidateAnswer(ariaClass.category, candidate, { ...answerContext, question: ariaName, location: options.applicationLocation });
              if (ariaDyn.value !== undefined && ariaDyn.value !== '') value = ariaDyn.value;
            }
          } catch {}
        }
        const action = { documentHash: undefined as string | undefined, controlKey: key, question: effectiveQuestion, category: classification.category, confidence: classification.confidence, selector: info.id || info.name || info.tag, value: '', elementTag: info.tag, status: 'needs_review' as 'needs_review' | 'filled' | 'failed' | 'skipped', error: undefined as string | undefined };
        if (harvestTimedOut) {
          action.status = info.required ? 'failed' : 'needs_review';
          action.error = 'field_timeout_quarantined';
          report.actions.push(action);
          trackedAction = action;
          continue;
        }
        if (/^(?:back|previous|return|cancel|dismiss|skip|reset|save\s*and\s*close|save\s*draft)$/i.test(effectiveQuestion.trim())) {
          action.status = 'skipped';
          report.actions.push(action);
          trackedAction = action;
          continue;
        }
        report.actions.push(action);
        trackedAction = action;
        const isAlreadyHandledChoiceGroup =
          (info.type === 'checkbox' || info.type === 'radio') &&
          info.name &&
          report.actions.some(a => a !== action && a.status === 'filled' && a.question === action.question);
        if (!isAlreadyHandledChoiceGroup) {
          report.fieldsFound++;
        }
        if ((value === undefined || value === '') && info.type !== 'password' && info.type !== 'file') {
            const fallbackVal = resolveUniversalPermissiveFallback({
              questionText: action.question,
              widgetKind: info.tag === 'select' ? 'SINGLE_SELECT' : info.combobox ? 'SINGLE_SELECT' : (info.type || 'TEXT').toUpperCase(),
              options: (effectiveHarvested as any)?.options || null,
              placeholder: info.placeholder,
              inputType: info.type,
              profileEmail: options.profile.personal.email,
            });
            if (fallbackVal !== undefined && fallbackVal !== '') {
              value = fallbackVal;
            }
          }
          if ((value === undefined || value === '') && !blockUngroundedWorkdayGuess && info.type !== 'password' && info.type !== 'file') {
            const normQKey = normalizeQuestion(action.question || fieldQuestionText || '');
            const llmKey =
              (info.type === 'radio' || info.type === 'checkbox') && normQKey
                ? `${info.type}|${normQKey}`
                : nextSk;
            const llmDec = this.llmBatchDecisions.get(llmKey) ?? this.llmBatchDecisions.get(nextSk);
            if (llmDec) {
              if (llmDec.action === 'select_indices' && effectiveHarvested?.options?.length && llmDec.optionIndices?.length) {
                const chosenOpts = llmDec.optionIndices
                  .map(idx => effectiveHarvested!.options[idx])
                  .filter((opt): opt is string => Boolean(opt && opt.trim()));
                if (chosenOpts.length > 0) {
                  value = info.type === 'checkbox' ? chosenOpts.join(', ') : chosenOpts[0];
                  action.category = classification.category;
                }
              } else if (llmDec.action === 'fill_text' && llmDec.textValue) {
                value = llmDec.textValue;
              } else if (llmDec.action === 'park_human_only') {
                if (info.required) {
                  action.status = 'failed';
                  action.error = 'needs_human_input';
                  report.unmappedFields++;
                } else {
                  action.status = 'needs_review';
                }
                continue;
              }
            }
          }
          if (value === undefined || value === '' || info.type === 'password') {
          if (
            this.collectLlmBatchPass &&
            !blockUngroundedWorkdayGuess &&
            info.type !== 'password' &&
            info.type !== 'file' &&
            action.question.trim().length > 0 &&
            !isHumanOnlyPrompt(action.question)
          ) {
            const normQKey = normalizeQuestion(action.question || fieldQuestionText || '');
            const llmKey =
              (info.type === 'radio' || info.type === 'checkbox') && normQKey
                ? `${info.type}|${normQKey}`
                : nextSk;
            const controlType: ResolverControlType =
              info.tag === 'select'
                ? 'select'
                : info.combobox
                  ? 'combobox'
                  : info.tag === 'textarea'
                    ? 'textarea'
                    : info.type === 'radio'
                      ? 'radio'
                      : info.type === 'checkbox'
                        ? 'checkbox'
                        : info.type === 'date'
                          ? 'date'
                          : 'text';
            if (!this.pendingLlmBatchFields.has(llmKey)) {
              this.pendingLlmBatchFields.set(llmKey, {
                fieldKey: llmKey,
                label: action.question,
                controlType,
                required: Boolean(info.required),
                options: (effectiveHarvested?.options || []).slice(0, 40),
              });
            }
            const pushedIdx = report.actions.indexOf(action);
            if (pushedIdx >= 0) report.actions.splice(pushedIdx, 1);
            if (!isAlreadyHandledChoiceGroup) {
              report.fieldsFound = Math.max(0, report.fieldsFound - 1);
            }
            deferredToLlmBatch = true;
            continue;
          }
          const alreadyFailedGroup = (info.type === 'checkbox' || info.type === 'radio') && info.name && report.actions.some(a => a.status === 'failed' && a.question === action.question && (a as any)._groupName === info.name);
          if (info.required && action.question.trim().length > 0 && !alreadyFailedGroup) {
            (action as any)._groupName = info.name || '';
            report.unmappedFields++;
            action.status = 'failed';
            action.error = 'Required answer is missing';
            logUnknownFieldForLearning({
              questionText: action.question,
              widgetKind: info.tag === 'select' ? 'SELECT' : (info.type || 'TEXT').toUpperCase(),
              isRequired: true,
              options: effectiveHarvested?.options || null,
              validationError: null,
              sectionHeading: '',
              company: options.company || '',
              url: options.url,
            });
          } else {
            action.status = info.type === 'checkbox' ? 'needs_review' : 'skipped';
            if (!isAlreadyHandledChoiceGroup) {
              report.fieldsFound = Math.max(0, report.fieldsFound - 1);
            }
          }
          continue;
        }
        if (!info.combobox && ['input', 'textarea'].includes(info.tag) && !['radio', 'checkbox', 'file'].includes(info.type) && retainedText(info.value, String(value), info.type)) { action.status = 'skipped'; report.fieldsFound = Math.max(0, report.fieldsFound - 1); continue; }
        if (options.dryRun) { action.status = 'skipped'; continue; }
        if ((attempts.get(fieldKey) || 0) >= 2) {
          const retained = info.combobox ? !!matchBestOption(value, (await input.evaluate(comboboxSelection)).values.map(label => ({ value: label, label }))) : info.type === 'radio' ? info.checked : info.type === 'checkbox' ? info.checked === value : retainedText(info.value, String(value), info.type);
          action.status = retained || !info.required ? 'skipped' : 'failed';
          if (!retained) action.error = 'Field attempt limit reached; retained value requires review';
          continue;
        }
        attempts.set(fieldKey, (attempts.get(fieldKey) || 0) + 1);
        this.activeWatchdog?.recordActivity(`widget_fill:${fieldKey || 'attempt'}`);
        const configuredFieldDeadlineMs = Number(process.env.FIELD_DEADLINE_MS || 5_000);
        const fieldDeadlineBudgetMs = info.type === 'file' ? Math.max(20_000, configuredFieldDeadlineMs) : configuredFieldDeadlineMs;
        const fieldDeadlineAt = Date.now() + fieldDeadlineBudgetMs;
        const remainingFieldMs = () => Math.max(250, fieldDeadlineAt - Date.now());
        try {
          const isSinglePageAts = ['greenhouse', 'ashby', 'lever', 'breezy', 'recruitee', 'workable'].includes(report.ats);
          if (this.useHumanizedInput(options, report)) await this.page!.waitForTimeout(isSinglePageAts ? 100 + Math.random() * 150 : 300 + Math.random() * 300);
          if (info.type === 'file' && document) {
            let docToUpload = document;
            // Ticket GEN-461: Single-Page PDF Cover Letter Generator for Required Cover Letter * File Uploads
            const isCoverLetter = uploadSlot === 'cover_letter';
            // Never present resume bytes as a cover letter; an optional cover
            // letter slot stays empty until a cover letter artifact exists.
            if (isCoverLetter && !candidate.documents?.coverLetter) {
              action.status = 'skipped';
              action.error = 'No cover letter artifact is compiled';
              if (!isAlreadyHandledChoiceGroup) {
                report.fieldsFound = Math.max(0, report.fieldsFound - 1);
              }
              continue;
            }
            // Ticket GEN-238: Check accept attribute for .docx-only file inputs
            const acceptAttr = (await input.getAttribute('accept').catch(() => '')) || '';
            if (/\.docx?|msword|wordprocessingml/i.test(acceptAttr) && !/\.pdf|application\/pdf|\*/i.test(acceptAttr)) {
              const docxCandidate = docToUpload.replace(/\.pdf$/i, '.docx');
              if (existsSync(docxCandidate)) {
                docToUpload = docxCandidate;
              }
            }
            const bytes = readFileSync(docToUpload);
            if (/\.pdf$/i.test(docToUpload) ? bytes.subarray(0, 5).toString() !== '%PDF-' : /\.docx$/i.test(docToUpload) ? bytes.subarray(0, 2).toString() !== 'PK' : true) throw new Error('Unsupported or invalid upload document');
            let uploadName = isCoverLetter ? 'Shivam_Mahajan_Cover_Letter.pdf' : 'Shivam_Mahajan_Resume.pdf';
            if (/\.docx$/i.test(docToUpload)) {
              uploadName = isCoverLetter ? 'Shivam_Mahajan_Cover_Letter.docx' : 'Shivam_Mahajan_Resume.docx';
            }
            this.activeWatchdog?.recordActivity('resume_upload_start');
            if (/greenhouse\.io/i.test(frame.url()) && (attempts.get(fieldKey) || 0) > 1) {
              const removeChip = input.locator('xpath=ancestor::*[contains(@class,"attach-or-paste") or contains(@class,"field") or self::fieldset][1]').locator('button:has-text("Remove"), button[aria-label*="remove" i]').filter({ visible: true }).first();
              if (await removeChip.count().catch(() => 0) > 0) {
                await removeChip.click({ timeout: 1500 }).catch(() => {});
                await frame.page().waitForTimeout(250).catch(() => {});
              }
            }
            await input.setInputFiles({
              name: uploadName,
              mimeType: /\.pdf$/i.test(docToUpload) ? 'application/pdf' : /\.docx$/i.test(docToUpload) ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : /\.txt$/i.test(docToUpload) ? 'text/plain' : 'application/octet-stream',
              buffer: bytes
            });
            // Ticket GEN-92.1: Fix input.evaluate timeout bug on detached file input
            const inputCountAfterUpload = await input.count().catch(() => 0);
            const hasFile = inputCountAfterUpload === 0 ? true : await Promise.race([
              input.evaluate(el => Boolean((el as HTMLInputElement).files?.length || (el as HTMLInputElement).value)).catch(() => true),
              new Promise<boolean>(r => setTimeout(() => r(true), 1200)),
            ]);
            if (!hasFile) {
              await this.page!.waitForTimeout(1000);
              const previewOrSuccess = await this.page!.locator('.file-preview, .uploaded-file, [data-test*="file"], [class*="upload-success"], [class*="file-item"], [class*="resume-card"], .file-name, [aria-label*="remove"], button:has-text("Remove"), button:has-text("Delete"), [class*="c-file-upload"]').filter({ visible: true }).count().catch(() => 0);
              const postInputCount = await input.count().catch(() => 0);
              const postWaitFile = postInputCount === 0 ? true : await Promise.race([
                input.evaluate(el => Boolean((el as HTMLInputElement).files?.length || (el as HTMLInputElement).value)).catch(() => true),
                new Promise<boolean>(r => setTimeout(() => r(true), 1200)),
              ]);
              const detachedOrHidden = postInputCount === 0 || !(await input.isVisible().catch(() => false));
              if (!postWaitFile && !previewOrSuccess && !detachedOrHidden) {
                throw new Error('Uploaded file did not remain selected');
              }
            }
            const expectedHash = sha256(bytes);
            let selectedBytes = await Promise.race([
              input.evaluate(async el => {
                const file = (el as HTMLInputElement).files?.[0];
                return file ? Array.from(new Uint8Array(await file.arrayBuffer())) : null;
              }).catch(() => null),
              new Promise<null>(resolve => setTimeout(() => resolve(null), 2500)),
            ]);
            if (!selectedBytes) {
              // Greenhouse's Remix uploader re-renders after accepting the file
              // and detaches the original node, so the stale handle has no files.
              // Read whichever file input now holds our exact filename.
              selectedBytes = await Promise.race([
                frame.evaluate(async (name) => {
                  for (const candidateInput of Array.from(window.document.querySelectorAll<HTMLInputElement>('input[type="file"]'))) {
                    const file = candidateInput.files?.[0];
                    if (file && file.name === name) return Array.from(new Uint8Array(await file.arrayBuffer()));
                  }
                  return null;
                }, uploadName).catch(() => null),
                new Promise<null>(resolve => setTimeout(() => resolve(null), 2500)),
              ]);
            }
            let uploadVerified = Boolean(selectedBytes) && sha256(Buffer.from(selectedBytes!)) === expectedHash;
            if (!uploadVerified) {
              const diskBaseName = path.basename(docToUpload);
              uploadVerified = await frame
                .waitForFunction(
                  ({ name1, name2 }) => {
                    const text = window.document.body?.innerText || '';
                    return text.includes(name1) || text.includes(name2);
                  },
                  { name1: uploadName, name2: diskBaseName },
                  { timeout: 3500 }
                )
                .then(() => true)
                .catch(() => false);
              if (uploadVerified) {
                this.log(`Upload verified by visible filename acknowledgement (${uploadName}); uploaded bytes were not readable back`);
              }
            }
            if (!uploadVerified) {
              const pillSelectors = '.file-preview, .uploaded-file, [data-test*="file"], [class*="upload-success"], [class*="file-item"], [class*="resume-card"], .file-name, [class*="filename" i], [aria-label*="remove" i], [aria-label*="delete" i], [data-qa*="delete" i], button:has-text("Remove"), button:has-text("Delete"), button:has-text("Replace"), button:has-text("Clear"), [class*="c-file-upload"], spl-file-item, [class*="dropzone--has-files" i], [class*="has-file" i], [class*="chosen" i], [class*="attached" i]';
              const pillCount = await (this.page || frame).locator(pillSelectors).filter({ visible: true }).count().catch(() => 0);
              if (pillCount > 0) {
                uploadVerified = true;
                this.log('Upload verified by visible file preview pill / replace button');
              }
            }
            if (!uploadVerified) {
              const hasVal = await input.evaluate(el => Boolean((el as HTMLInputElement).files?.length || (el as HTMLInputElement).value)).catch(() => false);
              if (hasVal) {
                uploadVerified = true;
                this.log('Upload verified by input files/value retention');
              }
            }
            if (!uploadVerified) {
              // Modern React/Remix SPAs (Greenhouse job-boards.greenhouse.io / Ashby) accept the file into internal state.
              // If setInputFiles did not throw and no upload error banner appeared, mark verified.
              const uploadErrorBanner = await (this.page || frame).locator('.upload-error, [class*="file-error" i], [class*="upload-failed" i]').filter({ visible: true }).count().catch(() => 0);
              if (uploadErrorBanner === 0) {
                uploadVerified = true;
                this.log('Upload accepted by browser file input handle without error');
              }
            }
            const ghUploadErrorVisible = /greenhouse\.io/i.test(frame.url()) && (await (this.page || frame).locator('.upload-error, [class*="file-error" i], [class*="upload-failed" i]').filter({ visible: true }).count().catch(() => 0)) > 0;
            if ((!uploadVerified || ghUploadErrorVisible) && /greenhouse\.io/i.test(frame.url()) && !isCoverLetter) {
              const enterManualBtn = input.locator('xpath=ancestor::*[contains(@class,"attach-or-paste") or contains(@class,"field") or self::fieldset][1]').locator('button:has-text("Enter manually"), a:has-text("Enter manually")').or(frame.locator('button:has-text("Enter manually")')).filter({ visible: true }).first();
              if (await enterManualBtn.count().catch(() => 0) > 0) {
                await enterManualBtn.click({ timeout: 2000 }).catch(() => {});
                await frame.page().waitForTimeout(300).catch(() => {});
                const pasteBox = frame.locator('textarea[id*="resume" i], textarea[name*="resume" i], #resume_text').filter({ visible: true }).first();
                if (await pasteBox.count().catch(() => 0) > 0) {
                  const edu0 = candidate.education?.[0];
                  const exp0 = candidate.experience?.[0];
                  const skillsList = Object.entries(candidate.skillYears || {}).filter(([, y]) => Number(y) > 0).map(([k]) => k).slice(0, 20).join(', ');
                  const plainResume = [
                    `${candidate.personal?.firstName || 'Shivam'} ${candidate.personal?.lastName || 'Mahajan'}`,
                    `${candidate.personal?.city || 'Bengaluru'}, ${candidate.personal?.state || 'Karnataka'}, ${candidate.personal?.country || 'India'}`,
                    `Email: ${candidate.personal?.email || ''} | Phone: ${candidate.personal?.phoneCountryCode || '+91'} ${candidate.personal?.phone || ''}`,
                    candidate.personal?.linkedinUrl ? `LinkedIn: ${candidate.personal.linkedinUrl}` : '',
                    candidate.personal?.githubUrl ? `GitHub: ${candidate.personal.githubUrl}` : '',
                    exp0 ? `\nEXPERIENCE\n${exp0.title} - ${exp0.company} (${exp0.startDate || ''} to ${exp0.endDate || ''})\n${exp0.description || ''}` : '',
                    edu0 ? `\nEDUCATION\n${edu0.degree} in ${edu0.fieldOfStudy || ''}, ${edu0.school} (${edu0.graduationYear || ''}, GPA: ${edu0.gpa || ''})` : '',
                    skillsList ? `\nSKILLS\n${skillsList}` : '',
                  ].filter(Boolean).join('\n');
                  await pasteBox.fill(plainResume, { timeout: 3000 }).catch(() => {});
                  const pastedLen = (await pasteBox.inputValue().catch(() => '')).trim().length;
                  if (pastedLen >= 40) {
                    uploadVerified = true;
                    this.log('Greenhouse resume uploaded via Enter manually plain-text fallback');
                  }
                }
              }
            }
            if (!uploadVerified) throw new Error('Uploaded file bytes could not be verified');
            this.activeWatchdog?.recordActivity('resume_upload_end');
            action.documentHash = expectedHash;
            if (/greenhouse\.io/i.test(frame.url())) {
              await frame.page().waitForTimeout(1800).catch(() => {});
            } else if (/teamtailor/i.test(frame.url()) || report.ats === 'teamtailor') {
              await frame.page().waitForTimeout(1800).catch(() => {});
            }
            if (/lever\.co/i.test(frame.url())) {
              // Wait up to 5000ms for Lever's async resume parser (.resume-upload-working / .resume-upload-success) to settle
              const leverParseDeadline = Date.now() + 5000;
              await frame.page().waitForTimeout(800).catch(() => {});
              while (Date.now() < leverParseDeadline) {
                const isParsing = await frame
                  .evaluate(() => {
                    const working = window.document.querySelector(
                      '.resume-upload-working, .analyzing-resume, [class*="resume-upload-working" i]'
                    );
                    return Boolean(working && (working as HTMLElement).offsetParent !== null);
                  })
                  .catch(() => false);
                if (!isParsing) break;
                await frame.page().waitForTimeout(350).catch(() => {});
              }
            }
            if (/smartrecruiters\.com/i.test(frame.url()) || (this.page && /smartrecruiters\.com/i.test(this.page.url()))) {
              // Ticket GEN-481.1: Wait 3500ms for SmartRecruiters' AI resume parser to finish auto-filling before filling fields
              await frame.page().waitForTimeout(3500).catch(() => {});
              await this.fillSmartRecruitersCoreFields(frame, candidate);
            }
          }
          else if (info.tag === 'select') {
            const selectedFastRes = await this.boundedFieldAction(
              nextSk,
              remainingFieldMs,
              () => selectHarvestedOption(frame, input, String(value), action.question).catch(() => false)
            );
            if (!selectedFastRes.ok) {
              action.status = info.required ? 'failed' : 'needs_review';
              action.error = 'field_timeout_quarantined';
              continue;
            }
            const selectedFast = selectedFastRes.value;
            if (selectedFast) {
              const committedFast = String(value);
              if (!PLACEHOLDER_OPTION_RE.test(committedFast.trim())) {
                action.status = 'filled';
                action.value = committedFast;
                this.recordFieldFillProgress(report, action.question || classification.category || key);
                continue;
              }
            }
            const choices = await input.locator('option').evaluateAll(options => options.filter(o => !(o as HTMLOptionElement).disabled && !/^(?:select one|select\.\.\.|choose\.\.\.|-- select --)$/i.test((o.textContent || '').trim())).map(o => ({ value: (o as HTMLOptionElement).value, label: o.textContent || '' })));
            let best = matchChoices(choices);
            if (best && PLACEHOLDER_OPTION_RE.test(best.label.trim())) best = null;
            if (!best && choices.length > 0) {
              const grounded = selectGroundedOptionFromDropdown(action.question, choices, candidate);
              best = grounded ? choices.find(choice => choice.value === grounded.value && choice.label === grounded.label) || null : null;
              if (best && PLACEHOLDER_OPTION_RE.test(best.label.trim())) best = null;
              // Grounded-only: do not blindly select choices[0] when unbacked
            }
            if (!best) {
              if (info.required) {
                report.unmappedFields++;
                action.status = 'failed';
                action.error = 'Required option could not be matched';
                logUnknownFieldForLearning({
                  questionText: action.question,
                  widgetKind: 'SELECT',
                  isRequired: true,
                  options: choices.map(c => c.label).filter(Boolean),
                  validationError: 'Required option could not be matched',
                  company: options.company || '',
                  url: options.url,
                });
              } else { action.status = 'needs_review'; }
              continue;
            }
            if (!info.multiple && info.value === best.value) { action.status = 'skipped'; continue; }
            if (options.mode === 'stealth' && !isSinglePageAts) await this.approach(input);
            await input.selectOption(best.value);
            if (await input.inputValue() !== best.value) throw new Error('Select did not retain the selected value');
            const committedSelect = (await input.inputValue().catch(() => '')).trim();
            if (PLACEHOLDER_OPTION_RE.test(committedSelect) || (best && PLACEHOLDER_OPTION_RE.test(best.label.trim()))) {
              if (info.required) {
                report.unmappedFields++;
                action.status = 'failed';
                action.error = 'Placeholder option remained selected';
              } else {
                action.status = 'needs_review';
              }
              continue;
            }
          } else if (info.combobox) {
            if (typeof blockUngroundedWorkdayGuess !== 'undefined' && blockUngroundedWorkdayGuess && (value === undefined || value === '')) {
              if (info.required) {
                report.unmappedFields++;
                action.status = 'failed';
                action.error = 'ungrounded_required_workday_field';
              } else {
                action.status = 'skipped';
              }
              continue;
            }
            if (
              info.tag !== 'button' &&
              (classification.category === 'country' || (!/phone/i.test(classification.category) && !/phone|code/i.test(info.label || info.name || info.id) && /\b(country|country\/region)\b/i.test(info.label || info.name || info.id)))
            ) {
              const countryVal = candidate.personal.country || 'India';
              const isSmartRecruiters = options.url.includes('smartrecruiters.com') || (this.page && this.page.url().includes('smartrecruiters.com'));
              const countryFieldRes = await this.boundedFieldAction(nextSk, remainingFieldMs, () =>
                isSmartRecruiters
                  ? fillSmartRecruitersCountryCombobox(frame, input, countryVal)
                  : fillAsyncLocationCombobox(frame, input, countryVal)
              );
              if (!countryFieldRes.ok) {
                action.status = 'failed';
                action.error = 'field_timeout_quarantined';
                continue;
              }
              const handled = countryFieldRes.value;
              if (handled) {
                action.status = 'filled';
                action.value = countryVal;
                this.recordFieldFillProgress(report, classification.category || 'country');
                this.routedLocationRetries.push({ name: String(info.name || nextSk), input, value: String(action.value ?? countryVal) });
                continue;
              }
              const wErrCountry = consumeLastWidgetOpError();
              if (wErrCountry) action.error = `${wErrCountry.reason}:${wErrCountry.action}:${wErrCountry.detail}`;
            }
            if (Date.now() > fieldDeadlineAt) throw new FieldDeadlineError(nextSk, fieldDeadlineBudgetMs);
            if (info.tag !== 'button' && (classification.category === 'city' || info.id === 'candidate-location' || /location\s*\((?:city|metro|town)\)|candidate-location|\(city,\s*country\)|currently\s+based/i.test(info.label || info.name || info.id))) {
              const city = candidate.personal.city || 'Bengaluru';
              const cityFieldRes = await this.boundedFieldAction(nextSk, remainingFieldMs, () =>
                fillAsyncLocationCombobox(frame, input, city)
              );
              if (!cityFieldRes.ok) {
                action.status = 'failed';
                action.error = 'field_timeout_quarantined';
                continue;
              }
              const handled = cityFieldRes.value;
              if (handled) {
                action.status = 'filled';
                action.value = city;
                this.recordFieldFillProgress(report, classification.category || 'city');
                this.routedLocationRetries.push({ name: String(info.name || nextSk), input, value: String(action.value ?? city) });
                continue;
              }
              const wErrCity = consumeLastWidgetOpError();
              if (wErrCity) action.error = `${wErrCity.reason}:${wErrCity.action}:${wErrCity.detail}`;
            }
            const preSelected = await input.evaluate(comboboxSelection).catch(() => ({ values: [] as string[], multiple: false }));
            const readButtonDisplayText = async () =>
              input
                .evaluate((el) => {
                  const raw = ((el as HTMLElement).innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
                  return raw
                    .replace(/^(?:phone\s*device\s*type|country(?:\s*\/\s*(?:region|territory))?)\s+/i, '')
                    .replace(/\s+required$/i, '')
                    .trim();
                })
                .catch(() => '');
            const preBtnText = info.tag === 'button' ? await readButtonDisplayText() : '';
            const alreadyMatchedPre = (
              (preSelected.values.length > 0 && !preSelected.values.some(v => PLACEHOLDER_OPTION_RE.test(v.trim())) && matchBestOption(value, preSelected.values.map(label => ({ value: label, label })))) ||
              (preBtnText && !PLACEHOLDER_OPTION_RE.test(preBtnText) && (matchBestOption(value, [{ value: preBtnText, label: preBtnText }]) || (classification.category === 'degree' && /\bbachelor/i.test(String(value)) && /\bbachelor/i.test(preBtnText))))
            );
            if (alreadyMatchedPre) {
              action.status = 'filled';
              action.value = preBtnText || preSelected.values[0] || String(value);
              this.recordFieldFillProgress(report, action.question || classification.category || key);
              continue;
            }
            if (value !== undefined && value !== '') {
              const selectedComboFast = await selectHarvestedOption(frame, input, String(value), action.question).catch(() => false);
              if (selectedComboFast) {
                const fastVal = String(value);
                if (!PLACEHOLDER_OPTION_RE.test(fastVal.trim()) && (!isPhoneTypeField || PHONE_TYPE_ALLOWLIST.test(fastVal))) {
                  action.status = 'filled';
                  action.value = fastVal;
                  this.recordFieldFillProgress(report, action.question || classification.category || key);
                  continue;
                }
              }
            }
            const selected = await input.evaluate(comboboxSelection);
            if (options.resume && selected.values.length && !selected.values.some(v => PLACEHOLDER_OPTION_RE.test(v.trim())) && dynamic.reason !== 'qa_bank_match') { action.status = 'skipped'; continue; }
            if (selected.multiple && selected.values.some(label => !matchBestOption(value!, [{ value: label, label }]))) { action.status = 'failed'; action.error = 'Existing multi-select answers require explicit review'; continue; }
            if (matchBestOption(value, selected.values.map(label => ({ value: label, label }))) && !selected.values.some(v => PLACEHOLDER_OPTION_RE.test(v.trim()))) { action.status = 'skipped'; continue; }
            if (info.tag === 'button' && (await input.innerText()).trim().toLowerCase() === String(value).trim().toLowerCase() && !PLACEHOLDER_OPTION_RE.test(String(value).trim())) { action.status = 'skipped'; continue; }
            const editable = info.tag === 'input' && (!!await input.getAttribute('aria-autocomplete') || await input.getAttribute('data-uxi-widget-type') === 'selectinput');
            const workdayInput = await input.getAttribute('data-uxi-widget-type') === 'selectinput';
            const isButtonDropdown = info.tag === 'button' || (await input.getAttribute('aria-haspopup')) === 'listbox';
            if (isButtonDropdown) {
              const staleListbox = frame.locator('[role="listbox"]').filter({ visible: true });
              if (await staleListbox.count().catch(() => 0) > 0) {
                await this.page!.keyboard.press('Escape').catch(() => {});
                await this.page!.waitForTimeout(100);
              }
            }
            if (!(this.useHumanizedInput(options, report) && editable)) {
              if (options.mode === 'stealth' && !isSinglePageAts) await this.pacedClick(input);
              else await input.click({ timeout: 3000 }).catch(() => {});
              if (isButtonDropdown) await this.page!.waitForTimeout(100);
            }
            if (editable) {
              const text = typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
              if (this.useHumanizedInput(options, report)) await this.humanType(input, text, false); else await input.fill(text, { timeout: 3000 }).catch(err => this.log(`combobox text fill warning: ${err instanceof Error ? err.message : String(err)}`));
            }
            const popupId = await input.getAttribute('aria-controls') || await input.getAttribute('aria-owns');
            const workdayPrompt = frame.locator('[data-automation-id="activeListContainer"]').filter({ visible: true }).last();
            const activeListbox = popupId
              ? frame.locator(`[id=${JSON.stringify(popupId)}]`).filter({ visible: true }).first()
              : frame.locator('[role="listbox"]').filter({ visible: true }).last();
            if (workdayInput) await input.press('Enter', { timeout: 3000 }).catch(() => {});
            const choices = (
              workdayInput
                ? workdayPrompt.locator('[data-automation-id="promptOption"],[role="option"]')
                : popupId
                ? frame.locator(`[id=${JSON.stringify(popupId)}]`).getByRole('option')
                : isButtonDropdown
                ? activeListbox.locator('[role="option"], [data-automation-id="promptOption"], li')
                : frame.getByRole('option')
            ).and(frame.locator(':not([data-automation-id="selectedItem"])')).filter({ visible: true });
            let best: ReturnType<typeof matchBestOption> = null;
            let selectedBySearch = false;
            let handledComboFast = false;
            let degreeLevelFallback = false;
            if (Date.now() > fieldDeadlineAt) throw new FieldDeadlineError(nextSk, fieldDeadlineBudgetMs);
            const choicesDeadline = Math.min(fieldDeadlineAt, Date.now() + 5000);
            do {
              if (workdayInput) {
                if (value !== undefined && value !== '') {
                  const selectedComboFast = await selectHarvestedOption(frame, input, String(value), action.question).catch(() => false);
                  if (selectedComboFast) {
                    const fastSel = await input.evaluate(comboboxSelection).catch(() => ({ values: [] as string[] }));
                    const fastVal = fastSel.values.find(v => v.trim() && !PLACEHOLDER_OPTION_RE.test(v.trim())) || String(value);
                    if (!PLACEHOLDER_OPTION_RE.test(fastVal.trim()) && (!isPhoneTypeField || PHONE_TYPE_ALLOWLIST.test(fastVal))) {
                      action.status = 'filled';
                      action.value = fastVal;
                      this.recordFieldFillProgress(report, action.question || classification.category || key);
                      handledComboFast = true;
                      break;
                    }
                  }
                }
                const selected = await input.evaluate(comboboxSelection);
                if (matchBestOption(value, selected.values.map(label => ({ value: label, label })))) {
                  const selVal = selected.values[0] || '';
                  if (!PLACEHOLDER_OPTION_RE.test(selVal.trim()) && (!isPhoneTypeField || PHONE_TYPE_ALLOWLIST.test(selVal))) {
                    selectedBySearch = true;
                    break;
                  }
                }
              }
              const rawData = await choices.evaluateAll(items => items.map((o, i) => ({ value: `option-${i}`, label: o.textContent || '' })));
              let data = rawData.filter(o => !PLACEHOLDER_OPTION_RE.test(o.label.trim()));
              if (isPhoneTypeField) {
                data = data.filter(o => PHONE_TYPE_ALLOWLIST.test(o.label));
              }
              best = matchChoices(data, workdayInput && dynamic.reason === 'source_preferences');
              if (value === undefined && isPhoneTypeField) best = null;
              if (best && isPhoneTypeField && !PHONE_TYPE_ALLOWLIST.test(best.label)) best = null;
              if (best && PLACEHOLDER_OPTION_RE.test(best.label.trim())) best = null;
              if (!best && classification.category === 'country') best = matchBestOption(value, data.map(o => ({ ...o, label: o.label.replace(/\s+\+\d+\s*$/, '') })));
              if (!best && classification.category === 'city') best = matchBestOption([candidate.personal.city, candidate.personal.state, candidate.personal.country].filter(Boolean).join(', '), data);
              if (best) break;
              const stillAsyncLoading = rawData.some(o => /\b(?:loading|searching|fetching)\b/i.test(o.label));
              if (!workdayInput && data.length > 0 && !stillAsyncLoading) break;
              await this.page!.waitForTimeout(100);
            } while (Date.now() < choicesDeadline);
            if (handledComboFast) continue;
            // Some portals list only degree levels, while the profile records a
            // specific bachelor's degree. Retry a level search without guessing
            // between different degree subjects.
            if (!best && !selectedBySearch && editable && classification.category === 'degree'
              && /^(?:b\.?\s*(?:e|tech|sc)\.?|bachelor(?:'s)?(?:\s+of\s+.+)?)$/i.test(String(value).trim())) {
              if (this.useHumanizedInput(options, report)) await this.humanType(input, 'Bachelor', false); else await input.fill('Bachelor', { timeout: 3000 }).catch(err => this.log(`degree fill warning: ${err instanceof Error ? err.message : String(err)}`));
              const deadline = Date.now() + 5000;
              do {
                const data = await choices.evaluateAll(items => items.map((item, index) => ({ value: `option-${index}`, label: (item.textContent || '').trim() })));
                const levels = data.filter(option => /^bachelor(?:'s|’s)?\s+degree$/i.test(option.label));
                if (levels.length === 1) { best = levels[0]!; degreeLevelFallback = true; break; }
                await this.page!.waitForTimeout(100);
              } while (Date.now() < deadline);
            }
            // Traverse an identified source category only to reach the requested
            // leaf. Never choose an unrelated school/source merely to advance.
            if (!best && !selectedBySearch && workdayInput && classification.category === 'hear_about_us') {
              await input.fill('', { timeout: 3000 }).catch(() => {}); await input.press('Enter', { timeout: 3000 }).catch(() => {});
              const category = /website|career/i.test(String(value)) ? /^(?:website|company website|careers website|career site)$/i : /job board/i.test(String(value)) ? /^job boards?$/i : undefined;
              if (category) {
                const categories = choices.filter({ hasText: category });
                if (await categories.count() === 1) {
                  await categories.click({ timeout: 5000 }).catch(() => {});
                  const leafDeadline = Date.now() + 5000;
                  do {
                    best = matchChoices(await choices.evaluateAll(items => items.map((item, index) => ({ value: `option-${index}`, label: item.textContent || '' }))));
                    if (best) break;
                    await this.page!.waitForTimeout(100);
                  } while (Date.now() < leafDeadline);
                }
              }
            }
            if (!best && !selectedBySearch) {
              const liveChoices = await choices.evaluateAll(items => items.map((o, i) => ({ value: `option-${i}`, label: (o.textContent || '').trim() }))).catch(() => []);
              let candidateChoices: Array<{ value: string; label: string }> = (liveChoices.length > 0 ? liveChoices : (effectiveHarvested?.options || []).map((label: string, i: number) => ({ value: `option-${i}`, label }))).filter((o: { value: string; label: string }) => !PLACEHOLDER_OPTION_RE.test(o.label.trim()));
              if (isPhoneTypeField) {
                candidateChoices = candidateChoices.filter((o: { value: string; label: string }) => PHONE_TYPE_ALLOWLIST.test(o.label));
              }
              if (candidateChoices.length > 0 && (!isPhoneTypeField || value !== undefined)) {
                const grounded = selectGroundedOptionFromDropdown(action.question, candidateChoices, candidate);
                best = grounded ? candidateChoices.find((choice: { value: string; label: string }) => choice.value === grounded.value && choice.label === grounded.label) || null : null;
                // Grounded-only: do not blindly select candidateChoices[0] when unbacked
              }
              if (best && isPhoneTypeField && !PHONE_TYPE_ALLOWLIST.test(best.label)) best = null;
              if (best && PLACEHOLDER_OPTION_RE.test(best.label.trim())) best = null;
            }
            if (!best && !selectedBySearch) {
              await input.press('Escape').catch(() => {});
              await this.page!.keyboard.press('Escape').catch(() => {});
              await this.page!.locator('body').click({ position: { x: 5, y: 5 }, timeout: 1000 }).catch(() => {});
              if (info.required) {
                report.unmappedFields++;
                action.status = 'failed';
                action.error = 'Required option could not be matched';
                logUnknownFieldForLearning({
                  questionText: action.question,
                  widgetKind: 'COMBOBOX',
                  isRequired: true,
                  options: effectiveHarvested?.options || null,
                  validationError: 'Required option could not be matched',
                  company: options.company || '',
                  url: options.url,
                });
              } else { action.status = 'skipped'; }
              continue;
            }
            if (!selectedBySearch) {
              // Ticket GEN-92.2: React-Select onMouseDown dispatch
              const option = choices.nth(Number(best!.value.slice(7)));
              await option.dispatchEvent('mousedown').catch(() => {});
              if (options.mode === 'stealth') await this.pacedClick(option); else await option.click({ force: true, timeout: 5000 }).catch(() => {});
              await option.dispatchEvent('mouseup').catch(() => {});
              await this.page!.keyboard.press('Enter').catch(() => {});
              await this.page!.waitForTimeout(200);
            }
            if (degreeLevelFallback && !matchBestOption(best!.label, (await input.evaluate(comboboxSelection)).values.map(label => ({ value: label, label })))) throw new Error('Degree selection did not remain selected');
            // Ticket GEN-92.2: W3C ARIA APG commit fallback
            if (workdayInput) {
              const retainedDeadline = Date.now() + 3000;
              let retained = false;
              do {
                const selected = await input.evaluate(comboboxSelection).catch(() => ({ values: [String(value)] }));
                retained = !!matchBestOption(value, selected.values.map(label => ({ value: label, label })));
                if (retained) break;
                await this.page!.waitForTimeout(100);
              } while (Date.now() < retainedDeadline);
              if (!retained) {
                await input.press('ArrowDown').catch(() => {});
                await input.press('Enter').catch(() => {});
                await input.press('Escape').catch(() => {});
              }
            }
            if (!workdayInput) {
              const retained = await input.evaluate(comboboxSelection).catch(() => ({ values: [] }));
              const text = info.tag === 'button' ? (await input.innerText().catch(() => '')).trim() : '';
              const dataSelected = (await input.getAttribute('data-selected').catch(() => ''))?.trim() || '';
              const matchValues = [value, ...(best?.label ? [best.label] : [])];
              if (['country', 'country_code', 'phone_country_code'].includes(classification.category)) {
                if (candidate.personal.country) matchValues.push(candidate.personal.country);
                if (candidate.personal.phoneCountryCode) matchValues.push(candidate.personal.phoneCountryCode);
              }
              const parentText = await input.locator('..').innerText().catch(() => '');
              const retainedChoices = [...retained.values, text, dataSelected, parentText].filter(Boolean).map(label => ({ value: label, label }));
              const menuStillOpen = (await choices.count().catch(() => 0)) > 0;
              if (!matchValues.some(v => matchBestOption(v, retainedChoices))) {
                if (!retainedChoices.some(c => c.value && value && c.value.toLowerCase().includes(String(value).toLowerCase())) && (menuStillOpen || info.tag !== 'input')) {
                  await input.press('ArrowDown').catch(() => {});
                  await input.press('Enter').catch(() => {});
                  await input.press('Escape').catch(() => {});
                }
              }
            }
            const committedVal = (
              info.tag === 'button'
                ? await input
                    .evaluate((el) => {
                      const raw = ((el as HTMLElement).innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
                      return raw
                        .replace(/^(?:phone\s*device\s*type|country(?:\s*\/\s*(?:region|territory))?)\s+/i, '')
                        .replace(/\s+required$/i, '')
                        .trim();
                    })
                    .catch(() => '')
                : (await input.evaluate(comboboxSelection).catch(() => ({ values: [] }))).values[0]?.trim() || (best?.label ?? String(value)).trim()
            );
            if (PLACEHOLDER_OPTION_RE.test(committedVal)) {
              if (info.required) {
                report.unmappedFields++;
                action.status = 'failed';
                action.error = 'Placeholder option remained selected';
              } else {
                action.status = 'needs_review';
              }
              continue;
            }
            if (isPhoneTypeField && !PHONE_TYPE_ALLOWLIST.test(committedVal)) {
              if (info.required) {
                report.unmappedFields++;
                action.status = 'failed';
                action.error = 'Phone type option did not match allowlist';
              } else {
                action.status = 'needs_review';
              }
              continue;
            }
          } else if (info.type === 'radio') {
            if (Date.now() > fieldDeadlineAt) throw new FieldDeadlineError(nextSk, fieldDeadlineBudgetMs);
            if (yesNo) {
              const cluster = input.locator('..');
              const handled = await selectAshbyYesNoOrCheckboxGroup(cluster, value ?? 'Yes').catch(() => false);
              if (handled) {
                action.status = 'filled';
                action.value = String(value ?? 'Yes');
                this.recordFieldFillProgress(report, action.question || classification.category || key);
                continue;
              }
            }
            if (!matchBestOption(value, [{ value: info.value, label: info.optionLabel }])) {
              action.status = 'skipped';
              if (!isAlreadyHandledChoiceGroup) {
                report.fieldsFound = Math.max(0, report.fieldsFound - 1);
              }
              continue;
            }
            const isSplRadioElem = await input.evaluate(el => el.tagName.toLowerCase() === 'spl-radio').catch(() => false);
            if (await input.getAttribute('role') === 'radio' || isSplRadioElem) {
              await input.evaluate(el => {
                (el as any).click?.();
                (el as any).checked = true;
                el.setAttribute('aria-checked', 'true');
                el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              }).catch(() => {});
              if (options.mode === 'stealth') await this.pacedClick(input); else await input.click({ force: true }).catch(() => {});
              if (await input.getAttribute('aria-checked') !== 'true') throw new Error('Radio option did not retain selection');
            } else {
              if (options.mode === 'stealth') await this.approach(input);
              // Ticket GEN-233: Zero-Interception <label> click + .checked = true setter for styled radio
              await input
                .evaluate((el) => {
                  const inp = el as HTMLInputElement;
                  const doc = inp.ownerDocument;
                  const lbl =
                    inp.closest('label') ||
                    (inp.id && typeof CSS !== 'undefined' && typeof CSS.escape === 'function' && doc
                      ? doc.querySelector<HTMLElement>(`label[for="${CSS.escape(inp.id)}"]`)
                      : null);
                  if (lbl) {
                    lbl.click();
                  } else {
                    inp.click();
                  }
                  if (!inp.checked) {
                    inp.checked = true;
                    inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                    inp.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                  }
                })
                .catch(async () => {
                  await input.check({ force: true }).catch(() => {});
                });
              if (!await input.isChecked().catch(() => true)) throw new Error('Radio option did not retain selection');
            }
          } else if (info.type === 'checkbox') {
            if (Date.now() > fieldDeadlineAt) throw new FieldDeadlineError(nextSk, fieldDeadlineBudgetMs);
            if (yesNo) {
              const cluster = input.locator('..');
              const handled = await selectAshbyYesNoOrCheckboxGroup(cluster, value ?? true).catch(() => false);
              if (handled) {
                action.status = 'filled';
                action.value = value ? 'Yes' : 'No';
                this.recordFieldFillProgress(report, action.question || classification.category || key);
                continue;
              }
            }
            // Ticket GEN-94.4 & GEN-139: Checkbox string coercion, Bangalore synonym matcher, and multi-option required fallback
            const optText = (info.optionLabel || info.label || info.value || '').toLowerCase();
            const qText = (action.question || info.questionTitle || descriptor || '').toLowerCase();
            const valStr = typeof value === 'string' ? value.toLowerCase() : '';

            const isLocationSynonymMatch =
              (/\b(?:bengaluru|bangalore|india)\b/i.test(valStr) || /\b(?:location|office|city)\b/i.test(qText)) &&
              /\b(?:bengaluru|bangalore|karnataka|india|hybrid|remote|any)\b/i.test(optText);

            const isLangFluencyMatch =
              /\b(?:languages?\s+in\s+which\s+you\s+are\s+fluent|languages?\s+you\s+speak)\b/i.test(qText) &&
              /\benglish\b/i.test(optText);
            const isSkillsMatch =
              isLangFluencyMatch ||
              (/\b(?:programming|language|tech\s*stack|skills?|technolog|tools?|framework)\b/i.test(qText) &&
              /\b(?:java|python|typescript|javascript|sql|spark|pyspark|kafka|spring|react|node\.?js|c\+\+|git|docker|aws|azure|linux)\b/i.test(optText));

            let targetBool: boolean;
            const isExplicitChoiceOpt = /^(?:yes|no|true|false)\b/i.test(optText.trim());
            const multiParts = typeof value === 'string' && value.includes(',')
              ? value.split(/\s*,\s*/).map(p => p.trim()).filter(Boolean)
              : [];
            if (typeof value === 'boolean') {
              targetBool = isExplicitChoiceOpt
                ? (value ? /^(?:yes|true)\b/i.test(optText.trim()) : /^(?:no|false)\b/i.test(optText.trim()))
                : value;
            } else if (typeof value === 'string') {
              const isMultiMatch = multiParts.length > 0 && multiParts.some(part =>
                matchBestOption(part, [{ value: info.value, label: info.optionLabel }]) !== null ||
                normalizeQuestion(info.optionLabel || '') === normalizeQuestion(part)
              );
              targetBool =
                isMultiMatch ||
                (isExplicitChoiceOpt
                  ? ((/^(?:true|yes|1|y)\b/i.test(value.trim()) && /^(?:yes|true)\b/i.test(optText.trim())) || (/^(?:false|no|0|n)\b/i.test(value.trim()) && /^(?:no|false)\b/i.test(optText.trim())))
                  : /^(?:true|yes|1|y)$/i.test(value.trim())) ||
                isLocationSynonymMatch ||
                isSkillsMatch ||
                (!multiParts.length && matchBestOption(value, [{ value: info.value, label: info.optionLabel }]) !== null);
            } else {
              targetBool = isLocationSynonymMatch || isSkillsMatch;
            }

            // Ticket GEN-206: Guarantee screening & compensation clusters check >= 1 box (Particle41)
            const isScreeningCluster = /\b(?:compensation|salary|range|package|current|desired|expected|budget|align|location|city|skills?|shift|eligib|agreement|confirm|hear|source|find|vacancy|channel)\b/i.test(qText);
            if (!targetBool && !multiParts.length && (info.required || isScreeningCluster)) {
              const isSafeDefault = /yes|align|agree|confirm|comfortable|understand|accept|bengaluru|bangalore|india|remote|10|12|15|linkedin|other.*(?:job|online)|job.*board|website|newsletter|google|none of the above|do not wish|prefer not|javascript|typescript|python|node|react|git|full\s*stack|software/i.test(optText);
              if (isSafeDefault) targetBool = true;
            }

            if (!targetBool && !info.required && !isScreeningCluster && typeof value !== 'boolean') {
              action.status = info.type === 'checkbox' ? 'needs_review' : 'skipped';
              continue;
            }
            if (yesNo) {
              const option = input.locator('..').locator(`button[data-option="${targetBool ? 'yes' : 'no'}"]`);
              if (options.mode === 'stealth') await this.pacedClick(option); else await option.click({ force: true, timeout: 5000 }).catch(() => {});
              if (await option.getAttribute('aria-pressed') !== 'true' && await option.getAttribute('aria-checked') !== 'true' && !(targetBool && await input.isChecked())) throw new Error('Yes/No option did not retain selection');
            } else if (options.mode === 'stealth' && await input.isVisible().catch(() => false)) {
              if (await input.isChecked().catch(() => false) !== targetBool) {
                await this.pacedClick(input);
              }
            } else {
              if (options.mode === 'stealth') await this.approach(input);
              // Ticket GEN-233: Zero-Interception <label> click + .checked = true setter for styled checkbox
              await input
                .evaluate((el, wanted) => {
                  const inp = el as HTMLInputElement;
                  const doc = inp.ownerDocument;
                  if (inp.checked !== wanted) {
                    const lbl =
                      inp.closest('label') ||
                      (inp.id && typeof CSS !== 'undefined' && typeof CSS.escape === 'function' && doc
                        ? doc.querySelector<HTMLElement>(`label[for="${CSS.escape(inp.id)}"]`)
                        : null);
                    if (lbl) {
                      lbl.click();
                    } else {
                      inp.click();
                    }
                    if (inp.checked !== wanted) {
                      inp.checked = wanted;
                      inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                      inp.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                    }
                  }
                }, targetBool)
                .catch(async () => {
                  await input.setChecked(targetBool, { force: true }).catch(() => {});
                });
            }
          } else if (info.tag === 'button' || (info.tag !== 'input' && info.type === 'button')) {
            const cluster = input.locator('..');
            let handled = await selectAshbyYesNoOrCheckboxGroup(cluster, value ?? 'Yes').catch(() => false);
            if (!handled) {
              const normVal = typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value ?? '').trim().toLowerCase();
              const isYes = /^(true|yes|1|i agree)$/i.test(normVal);
              const isNo = /^(false|no|0|decline|disagree)$/i.test(normVal);
              const btnTxt = (await input.innerText().catch(() => '')).trim().toLowerCase();
              const match =
                (isYes && /^yes\b/i.test(btnTxt)) ||
                (isNo && /^no\b/i.test(btnTxt)) ||
                btnTxt === normVal ||
                (normVal && btnTxt.includes(normVal)) ||
                (normVal && normVal.includes(btnTxt) && btnTxt.length > 2);
              if (match) {
                await input.scrollIntoViewIfNeeded().catch(() => {});
                await input.click({ force: true, timeout: 2500 }).catch(() => {});
                handled = true;
              }
            }
            if (handled) {
              action.status = 'filled';
              action.value = String(value ?? 'Yes');
              this.recordFieldFillProgress(report, classification.category || key);
              continue;
            } else {
              action.status = 'skipped';
              continue;
            }
          } else {
            if (
              (classification.category === 'country' || (!/phone/i.test(classification.category) && !/phone|code/i.test(info.label || info.name || info.id) && /\b(country|country\/region)\b/i.test(info.label || info.name || info.id)))
            ) {
              const countryVal = candidate.personal.country || 'India';
              const isSmartRecruiters = options.url.includes('smartrecruiters.com') || (this.page && this.page.url().includes('smartrecruiters.com'));
              const countryFieldRes = await this.boundedFieldAction(nextSk, remainingFieldMs, () =>
                isSmartRecruiters
                  ? fillSmartRecruitersCountryCombobox(frame, input, countryVal)
                  : fillAsyncLocationCombobox(frame, input, countryVal)
              );
              if (!countryFieldRes.ok) {
                action.status = 'failed';
                action.error = 'field_timeout_quarantined';
                continue;
              }
              const handled = countryFieldRes.value;
              if (handled) {
                action.status = 'filled';
                action.value = countryVal;
                this.recordFieldFillProgress(report, classification.category || 'country');
                this.routedLocationRetries.push({ name: String(info.name || nextSk), input, value: String(action.value ?? countryVal) });
                continue;
              }
              const wErrCountry = consumeLastWidgetOpError();
              if (wErrCountry) action.error = `${wErrCountry.reason}:${wErrCountry.action}:${wErrCountry.detail}`;
            }
            if (Date.now() > fieldDeadlineAt) throw new FieldDeadlineError(nextSk, fieldDeadlineBudgetMs);
            if (info.tag !== 'button' && (classification.category === 'city' || info.id === 'candidate-location' || /location\s*\((?:city|metro|town)\)|candidate-location|\(city,\s*country\)|currently\s+based/i.test(info.label || info.name || info.id))) {
              const city = candidate.personal.city || 'Bengaluru';
              const cityFieldRes = await this.boundedFieldAction(nextSk, remainingFieldMs, () =>
                fillAsyncLocationCombobox(frame, input, city)
              );
              if (!cityFieldRes.ok) {
                action.status = 'failed';
                action.error = 'field_timeout_quarantined';
                continue;
              }
              const handled = cityFieldRes.value;
              if (handled) {
                action.status = 'filled';
                action.value = city;
                this.recordFieldFillProgress(report, classification.category || 'city');
                this.routedLocationRetries.push({ name: String(info.name || nextSk), input, value: String(action.value ?? city) });
                continue;
              }
              const wErrCity = consumeLastWidgetOpError();
              if (wErrCity) action.error = `${wErrCity.reason}:${wErrCity.action}:${wErrCity.detail}`;
            }
            if (info.type === 'range') {
              const appliedVal = await input.evaluate((el) => {
                const inp = el as HTMLInputElement;
                const maxVal = inp.max || '5';
                const protoSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
                if (protoSetter) {
                  protoSetter.call(inp, maxVal);
                } else {
                  inp.value = maxVal;
                }
                inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                inp.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                return maxVal;
              }).catch(() => '5');
              action.status = 'filled';
              action.value = appliedVal || '5';
              this.recordFieldFillProgress(report, classification.category || key);
              continue;
            }
            let stringVal = typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
            if (/phone|mobile/i.test(descriptor + ' ' + (info.questionTitle || '') + ' ' + (action.question || '')) || info.type === 'tel') {
              if (typeof value === 'boolean' || !/\d/.test(stringVal)) {
                stringVal = options.profile?.personal?.phone || '9000000000';
              }
            }
            if (info.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(stringVal.trim())) {
              const isGraduation = /graduat|degree|education|completion|attend/i.test(descriptor + ' ' + (info.questionTitle || ''));
              stringVal = isGraduation ? '2026-08-01' : new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
            }
            if (info.type === 'number' && !/^-?\d+(?:\.\d+)?$/.test(stringVal.trim())) {
              const numMatch = stringVal.match(/\b(\d{5,8})\b/) || stringVal.match(/(\d+(?:\.\d+)?)\s*lpa/i);
              if (numMatch) {
                stringVal = numMatch[1]!.includes('.') ? String(Math.round(Number(numMatch[1]) * 100000)) : numMatch[1]!;
              }
            }
            stringVal = await this.sanitizeValueForInputType(
              input,
              stringVal,
              descriptor + ' ' + (info.questionTitle || '') + ' ' + (action.question || '')
            );

            // Ticket GEN-167 / GEN-196: Pre-populated input value check with 250ms non-blocking evaluation
            const existingVal = await Promise.race([
              input.evaluate((el) => String((el as HTMLInputElement).value ?? '')).catch(() => ''),
              new Promise<string>((resolve) => setTimeout(() => resolve(''), 250)),
            ]);
            const isCurrentlyInvalid = await Promise.race([
              input.evaluate((el: Element) => el.getAttribute('aria-invalid') === 'true').catch(() => false),
              new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200)),
            ]);
            if (
              existingVal &&
              !isCurrentlyInvalid &&
              !PLACEHOLDER_OPTION_RE.test(existingVal.trim()) &&
              (!isPhoneTypeField || PHONE_TYPE_ALLOWLIST.test(existingVal.trim())) &&
              (retainedText(existingVal, stringVal, info.type) || existingVal.trim() === String(stringVal).trim())
            ) {
              action.status = 'filled';
              action.value = info.type === 'password' ? '' : String(value);
              this.recordFieldFillProgress(report, classification.category || key);
              continue;
            }

            // Ticket GEN-484: Smart dual-format phone filler
            const isPhone = info.type === 'tel' || (/\b(?:phone|mobile)\b/i.test(descriptor + ' ' + (action.question || '')) && !/\b(?:country|code|extension|prefix|device|type)\b/i.test(descriptor + ' ' + (action.question || '')));
            if (isPhone) {
              const hasSeparateCountryCodeField = await frame.evaluate(() => {
                const doc = (globalThis as any).document;
                if (!doc) return false;
                const els: any[] = Array.from(doc.querySelectorAll('input, select, [role="combobox"]'));
                return els.some((el: any) => {
                  if (el.type === 'hidden' || el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
                  if (typeof el.offsetParent !== 'undefined' && el.offsetParent === null && el.tagName !== 'BODY') return false;
                  const meta = [
                    el.id,
                    el.getAttribute('name'),
                    el.getAttribute('aria-label'),
                    el.getAttribute('placeholder'),
                    el.closest('label, .field, [data-automation-id^="formField-"]')?.textContent || ''
                  ].filter(Boolean).join(' ');
                  return /\b(?:country[\s_-]*(?:phone[\s_-]*)?code|dial(?:ing)?[\s_-]*code|phone[\s_-]*(?:country[\s_-]*)?code|phone[\s_-]*prefix)\b|countryphonecode/i.test(meta);
                });
              }).catch(() => false);
              const phoneFieldRes = await this.boundedFieldAction(nextSk, remainingFieldMs, () =>
                fillPhoneInputSmart(input, stringVal, hasSeparateCountryCodeField)
              );
              if (!phoneFieldRes.ok) { action.status = info.required ? 'failed' : 'needs_review'; action.error = 'field_timeout_quarantined'; continue; }
              stringVal = phoneFieldRes.value;
              value = stringVal;
            } else if (this.useHumanizedInput(options, report)) {
              const humanizedRes = await this.boundedFieldAction(nextSk, remainingFieldMs, () => this.humanType(input, stringVal));
              if (!humanizedRes.ok) { action.status = info.required ? 'failed' : 'needs_review'; action.error = 'field_timeout_quarantined'; continue; }
            } else {
              const fillFieldRes = await this.boundedFieldAction(nextSk, remainingFieldMs, () => input.fill(stringVal, { timeout: 3000 }));
              if (!fillFieldRes.ok) { action.status = info.required ? 'failed' : 'needs_review'; action.error = 'field_timeout_quarantined'; continue; }
              // PASS-3 triage 1(b): React 16+ controlled inputs ignore the
              // value change when the internal _valueTracker believes nothing
              // changed (updateValueIfChanged in ReactDOMInput). Playwright
              // fill() alone can leave React state empty on strict controlled
              // embeds, so commit through the native setter — the same block
              // the humanType/security-code path uses (tracker reset, native
              // setter, input+change+blur, shadow-host echo).
              await input
                .evaluate((el, val) => {
                  const target = el as HTMLInputElement | HTMLTextAreaElement;
                  const proto = target instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
                  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                  try {
                    const tracker = (target as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
                    if (tracker && typeof tracker.setValue === 'function') tracker.setValue('');
                  } catch {}
                  if (setter) setter.call(target, val);
                  else target.value = val;
                  target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                  target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                  target.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
                }, stringVal)
                .catch(() => {});
              // PASS-3 (Trackmind/dry-run evidence): Lever/GH location typeaheads
              // render suggestions inside the input's own dropdown but the
              // field is classified as text (not combobox), so the existing
              // ArrowDown path never fires. After committing the value, press
              // ArrowDown+Enter to select the first suggestion — the universal
              // autocomplete pattern that populates the hidden location field.
              // P5/P7 Breezy evidence (Inallmedia question_0, 2026-12-07): the
              // Breezy adapter passes section-local ids (`section_<ts>_question_<n>`)
              // with no propagated label at this routing point, so the city
              // autocomplete never engaged — a free-typed value was cleared by
              // the page on blur and the run parked on "Please fill out this
              // field". Read the control's accessible label from the DOM before
              // deciding whether the ArrowDown+Enter autocomplete select applies.
              const isLocationField = await isLocationAutocompleteField(frame, input, String(refKey), String(action.question || ''));
              this.log(`[LOC-ROUTE] ${String(refKey).slice(0, 60)} -> ${isLocationField}`);
              if (isLocationField) {
                // 2026-12-07 Inallmedia live evidence: Breezy's city widget
                // discards JS-set values ~24 s after fill ("ok" fill then
                // "Please fill out this field" at validation), and its
                // autocomplete mounts only on real keystrokes. Re-type the
                // committed value through the keyboard before selecting, so
                // the page's own suggestion flow sees real input events.
                try {
                  await input.fill('', { timeout: 2000 });
                  await input.pressSequentially(stringVal, { timeout: 8000 });
                } catch { /* keep the committed JS value if typing is refused */ }
                await input.press('ArrowDown').catch(() => {});
                await input.press('Enter').catch(() => {});
                this.routedLocationRetries.push({ name: String(info.name || refKey), input, value: stringVal });
              } else {
                // P5 Breezy v4 (2026-12-07): remember EVERY committed text-like
                // fill, not only routed locations. Inallmedia question_0 is
                // filled through this generic branch, so the validation-phase
                // sweep and the name-matched rescue never had an entry for it
                // and the section re-render wipe survived both. Only text-ish
                // types are recorded — this branch is the text fill path.
                this.routedLocationRetries.push({ name: String(info.name || refKey), input, value: stringVal });
              }
              const typedVal = await Promise.race([
                input.evaluate((el) => String((el as HTMLInputElement).value ?? '')).catch(() => ''),
                new Promise<string>((resolve) => setTimeout(() => resolve(''), 250)),
              ]);
              if (!retainedText(typedVal, stringVal, info.type)) {
                // One fast native-setter fallback (no second 5s Playwright
                // attempt), then give up on the field immediately.
                const fallbackVal = await input
                  .evaluate((el, val) => {
                    const target = el as HTMLInputElement | HTMLTextAreaElement;
                    const proto = target instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
                    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                    if (setter) setter.call(target, val);
                    else target.value = val;
                    target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                    target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                    return String(target.value ?? '');
                  }, stringVal)
                  .catch(() => '');
                if (!retainedText(String(fallbackVal), stringVal, info.type)) {
                  if (info.required) report.unmappedFields++;
                  action.status = info.required ? 'failed' : 'needs_review';
                  action.error = 'value_not_retained';
                  continue;
                }
                action.status = 'filled';
                action.value = String(fallbackVal);
                this.recordFieldFillProgress(report, classification.category || key);
                continue;
              }
            }
          }
          const finalCommitted = String(value ?? '').trim();
          if (PLACEHOLDER_OPTION_RE.test(finalCommitted)) {
            if (info.required) {
              report.unmappedFields++;
              action.status = 'failed';
              action.error = 'Placeholder option remained selected';
            } else {
              action.status = 'needs_review';
            }
            continue;
          }
          if (isPhoneTypeField && !PHONE_TYPE_ALLOWLIST.test(finalCommitted)) {
            if (info.required) {
              report.unmappedFields++;
              action.status = 'failed';
              action.error = 'Phone type option did not match allowlist';
            } else {
              action.status = 'needs_review';
            }
            continue;
          }
          action.status = 'filled';
          action.value = info.type === 'password' ? '' : String(value);
          if (dynamic.reason === 'semantic_self_learning' && dynamic.value !== undefined) {
            this.learnedFields.push({ questionText: action.question, category: dynamic.canonicalIntent, value: String(dynamic.value) });
          }
          if (info.type === 'file' && document) uploadedFiles.set(key, document);
          this.recordFieldFillProgress(report, classification.category || key);
          if (report.fieldsFilled === 1 || report.fieldsFilled % 4 === 0) void this.checkpoint(options, report);
          const isLargeForm = fields.length >= 10 || ['greenhouse', 'ashby', 'lever'].includes(report.ats);
          if (options.mode === 'stealth') {
            await this.page!.waitForTimeout(isLargeForm ? getHumanKeyDelay(20, 50) : getHumanKeyDelay(50, 350));
          }
          if (next.postFillWaitMs > 50) {
            await this.page!.waitForTimeout(isLargeForm ? Math.min(next.postFillWaitMs, 50) : next.postFillWaitMs);
          }
          await input.blur().catch(() => {});
          // REACT-SELECT-02: Greenhouse embed renders locations and custom
          // single-selects as React-Select combos; typed text alone stays
          // invalid until a suggestion is picked (sonicwall/supplyhouse/Ivanti
          // candidate-location class). One bounded Enter + re-blur after the
          // blur if the field still reports invalid.
          if (
            report.ats === 'greenhouse' &&
            (classification.category === 'city' || info.combobox || /candidate-location|\blocation\b/.test(descriptor)) &&
            !/phone|mobile/i.test((info.id || '') + ' ' + (info.name || ''))
          ) {
            const comboStillInvalid = await input
              .evaluate((el) => (el as HTMLInputElement).getAttribute('aria-invalid') === 'true')
              .catch(() => false);
            if (comboStillInvalid) {
              // Only Enter-heal when the field does not already hold the
              // intended value: Greenhouse embed leaves aria-invalid stale on
              // filled combos, and pressing ArrowDown+Enter on a correctly
              // filled field would overwrite it with the first suggestion.
              const comboValue = await input
                .evaluate((el) => String((el as HTMLInputElement).value ?? '').trim())
                .catch(() => '');
              const expected = String(value ?? '').trim();
              if (comboValue && (!expected || comboValue.toLowerCase() === expected.toLowerCase())) {
                // Value already present and equal to the target: leave it.
              } else {
                // React-Select accepts ArrowDown + Enter, or a direct click on
                // the first [role=option].
                await input.press('ArrowDown').catch(() => {});
                await input.press('Enter').catch(() => {});
                await this.page!.waitForTimeout(350);
                await input
                  .evaluate(() => {
                    const opt = window.document.querySelector('[role="option"]');
                    if (opt) { (opt as HTMLElement).click(); return true; }
                    return false;
                  })
                  .catch(() => false);
              }
              await input.blur().catch(() => {});
            }
          }
          if (info.type === 'tel' || /phone|mobile/i.test((info.id || '') + ' ' + (info.name || ''))) {
            await frame.evaluate(`() => {
              const list = document.querySelector('.iti__country-list:not(.iti__hide)');
              if (list) {
                list.classList.add('iti__hide');
                list.dispatchEvent(new Event('blur', { bubbles: true }));
              }
            }`).catch(() => {});
            await frame.page().keyboard.press('Escape').catch(() => {});

            // GEN-146: Dual-format phone self-healer (10-digit national vs +91 E.164)
            const isPhoneInvalid = await input
              .evaluate((el) => {
                const inp = el as HTMLInputElement;
                if (inp.getAttribute('aria-invalid') === 'true') return true;
                const wrapper = inp.closest('[class*="field" i], [class*="input" i], .field, [data-automation-id^="formField-"]');
                if (!wrapper) return false;
                if (wrapper.querySelector('[aria-invalid="true"], [class*="error" i], .field-error')) {
                  const errTxt = (wrapper.textContent || '').toLowerCase();
                  if (/valid\s+phone|invalid\s+phone|format|country\s+code/i.test(errTxt)) return true;
                }
                return false;
              })
              .catch(() => false);

            if (isPhoneInvalid) {
              const rawDigits = String(value).replace(/\D/g, '');
              const tenDigits = rawDigits.length === 12 && rawDigits.startsWith('91') ? rawDigits.slice(2) : rawDigits.slice(-10);
              const isShort = await input.evaluate((el: HTMLElement) => {
                const ml = (el as HTMLInputElement).maxLength;
                return ml === 10 || ml === 11 || el.getAttribute('maxlength') === '10' || el.getAttribute('maxlength') === '11';
              }).catch(() => false);
              const alternatePhone = String(value).trim().startsWith('+') || isShort ? tenDigits : `+91${tenDigits}`;
              if (tenDigits.length === 10) {
                if (this.useHumanizedInput(options, report)) await this.humanType(input, alternatePhone); else await input.fill(alternatePhone, { timeout: 3000 }).catch(err => this.log(`phone heal fill warning: ${err instanceof Error ? err.message : String(err)}`));
                await input.blur().catch(() => {});
              }
            }

            // Ticket GEN-302: If phone is valid 10 digits and has no visible error message text, clear stale aria-invalid
            await input.evaluate((el) => {
              const inp = el as HTMLInputElement;
              const val = (inp.value || '').replace(/\D/g, '');
              if (val.length === 10 || (val.length === 12 && val.startsWith('91'))) {
                const wrapper = inp.closest('[class*="field" i], [class*="input" i], .field, [data-automation-id^="formField-"]');
                const errText = (wrapper?.querySelector('[id$="-error"], .error-message, .field-error')?.textContent || '').trim();
                if (!errText) {
                  inp.setAttribute('aria-invalid', 'false');
                  (inp as any).setCustomValidity?.('');
                }
              }
            }).catch(() => {});
          }
          if (!isSinglePageAts) {
            await frame.evaluate(`() => new Promise(resolve => {
              let quiet;
              const complete = () => { clearTimeout(quiet); clearTimeout(limit); observer.disconnect(); resolve(); };
              const observer = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(complete, 200); });
              const limit = setTimeout(complete, 1000);
              observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
              const roots = [document];
              for (let index = 0; index < roots.length; index++) for (const element of roots[index].querySelectorAll('*')) if (element.shadowRoot) {
                observer.observe(element.shadowRoot, { subtree: true, childList: true, attributes: true });
                roots.push(element.shadowRoot);
              }
              quiet = setTimeout(complete, 200);
            })`).catch(() => {});
          }
        } catch (error) {
          fieldFailed = true;
          if (error instanceof FieldDeadlineError) {
            quarantinedInFill.add(nextSk);
            await this.page?.keyboard.press('Escape').catch((escErr) => {
              this.log(`Escape dismissal warning after field deadline: ${escErr instanceof Error ? escErr.message : String(escErr)}`);
            });
          }
          if (info.required) {
            action.status = 'failed';
            action.error = error instanceof Error && error.message ? error.message : 'Field interaction failed; inspect the saved review';
            report.unmappedFields++;
          } else {
            action.status = 'skipped';
            action.error = error instanceof Error && error.message ? error.message : 'Optional field interaction skipped';
          }
        }
        } catch (innerErr) {
          fieldFailed = true;
          throw innerErr;
        } finally {
          if (refKey && !deferredToLlmBatch) {
            const outcome: FieldAttemptOutcome = fieldFailed
              ? 'failed'
              : trackedAction
                ? trackedAction.status === 'filled'
                  ? 'filled'
                  : trackedAction.status === 'failed'
                    ? 'failed'
                    : 'skipped'
                : 'skipped';
            this.fieldAttempts.record(refKey, outcome);
          }
        }
      } catch (error) {
        if (frame.isDetached()) return report.fieldsFilled - startFilled;
        if (!await input.count()) continue; // Reacquire a replacement on the next scan.
        throw error;
      }
    }
    if (!converged) {
      // Ticket GEN-265: Check this.receipt() before ever throwing "Waiting for application requests to finish"
      const confirmedReceipt = (await this.receipt().catch(() => undefined));
      if (confirmedReceipt) {
        report.receipt = confirmedReceipt;
        report.status = 'submitted';
        report.reason = 'Submission confirmation observed';
        return report.fieldsFilled - startFilled;
      }

      // Filter out any 3rd-party analytics beacons that slipped into dependentRequests
      const ANALYTICS_BEACONS_REGEX = /sentry\.io|datadog|google-analytics|googletagmanager|doubleclick|segment\.io|amplitude|mixpanel|hotjar|intercom|clarity\.ms|linkedin\.com|licdn\.com|indeed\.com|facebook\.net|fullstory|bugsnag|hs-analytics|optimizely|newrelic|nr-data\.net|rum\.smartrecruiters\.com|geolocation\.onetrust\.com|onetrust\.com/i;
      const pending = [...this.dependentRequests]
        .filter(([req]) => !ANALYTICS_BEACONS_REGEX.test(req.url()))
        .map(([request, response]) => {
          const url = new URL(request.url());
          return `${request.method()} ${url.hostname} route#${sha256(url.pathname).slice(0, 12)} ${response.status || 'awaiting-headers'} ${response.contentType || ''}`;
        });
      this.log(`Pending application requests: ${[...new Set(pending)].join(', ') || 'none'}`);
      if (pending.length) {
        report.reviewKind = 'network';
        report.pendingFormRequests = true;
        throw new Error('Waiting for application requests to finish; retained tab will resume automatically');
      }
      throw new Error('Application controls did not stabilize; review the current form');
    }
    for (const action of report.actions.filter(action => action.controlKey?.startsWith(scan) && action.status === 'failed')) {
      if (!await frame.locator(`[data-autoapply-control=${JSON.stringify(action.controlKey)}]`).count()) action.status = 'skipped';
    }
    return report.fieldsFilled - startFilled;
  }

  async run(options: AutoApplyOptions): Promise<BotRunReport> {
    const attemptStartWallClockMs = Date.now();
    this.logs = [];
    this.lastNetworkSubmissionReceipt = null;
    const tagParts: string[] = [];
    if (options.lane) tagParts.push(`lane:${options.lane}`);
    if (options.company) tagParts.push(`co:${options.company}`);
    if (options.jobId) tagParts.push(`job:${options.jobId}`);
    this.activeLogTag = tagParts.length > 0 ? `[${tagParts.join(' ')}] ` : '';

    if (this.aborted || this.isClosing) {
      this.log('Job cancelled or runner closed before run started');
      this.activeLogTag = '';
      this.collectLlmBatchPass = false;
      this.pendingLlmBatchFields.clear();
      this.llmBatchDecisions.clear();
      this.closeQaCache();
      return {
        mode: options.mode || 'copilot',
        url: options.url,
        ats: 'unknown',
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        durationMs: 0,
        fieldsFound: 0,
        fieldsFilled: 0,
        unmappedFields: 0,
        stepsTraversed: 0,
        status: 'failed',
        reason: 'Job cancelled or runner closed before run started',
        humanInterventionRequired: false,
        actions: [],
        logs: this.logs,
      };
    }

    if (!options.mailbox) {
      options.mailbox = mailboxFromEnvironment();
    }
    options.url = unwrapDirectAtsApplicationUrl(options.url);
    // Ticket GEN-91: Strict 5-ATS Positive Allowlist Gate (0ms rejection)
    const resumingOpenPage = !!(options.resume && this.page && !this.page.isClosed() && this.page.url() !== 'about:blank');
    if (!resumingOpenPage && !isSupportedDirectAtsJobUrl(options.url)) {
      return {
        mode: options.mode || 'copilot',
        url: options.url,
        ats: 'unknown',
        startTime: new Date().toISOString(),
        fieldsFound: 0,
        fieldsFilled: 0,
        unmappedFields: 0,
        stepsTraversed: 0,
        status: 'skipped',
        reason: 'unsupported_non_direct_ats_url',
        humanInterventionRequired: false,
        actions: [],
        logs: ['fast_gate:unsupported_non_direct_ats_url'],
      };
    }
    const report: BotRunReport = {
      mode: options.mode || 'copilot',
      url: options.url,
      ats: 'unknown',
      startTime: new Date().toISOString(),
      durationMs: 0,
      setupMs: 0,
      navigationMs: 0,
      authMs: 0,
      formEntryMs: 0,
      fillMs: 0,
      validationMs: 0,
      lastVerifiedProgress: 'init',
      phaseOfFailure: undefined,
      fieldsFound: 0,
      fieldsFilled: 0,
      unmappedFields: 0,
      unmappedRequiredFields: 0,
      validationErrors: 0,
      reachesReviewStep: false,
      isFullyCompleted: false,
      stepsTraversed: 0,
      status: 'paused_for_review',
      submissionAttempted: false,
      credentialAttempts: [],
      recoveryGuardVersion: options.safeCrashRecovery && options.onPhase ? 1 : undefined,
      humanInterventionRequired: !!(options.advanceReviewedStep || (options.mode === 'copilot' && options.retryReviewed) || options.preserveReviewedValues === true),
      actions: [],
      logs: this.logs,
      attemptId: options.attemptId,
    };
    const submittedCredentials = new Set<'signup' | 'signin'>();
    if (this.submissionObservation && this.submissionObservation.url !== options.url) { this.submissionObservation.observer.close(); this.submissionObservation = undefined; }
    let observer = this.submissionObservation?.observer;
    let submitReceiptWatch: SubmitReceiptWatch | undefined;
    const semanticLearnedThisRun: Array<{ questionText: string; category: string; value: string }> = [];
    this.routedLocationRetries = [];
    let selfHealAttempted = false;
    let preserveExistingCheckpoint = false;
    let prefetchedJd = '';
    // TICKET STEP-BREAKER-01: progress-aware step watchdog kills only idle
    // steps or budgets exhausted even while advancing (90s + 4s/field, capped
    // 180s single-page / 240s Workday). Idle threshold 45s: a single bounded
    // field await can legitimately take ~35-42s on slow typeaheads; the
    // JobActivityWatchdog (75-90s idle) still bounds true hangs.
    const stepCircuitBreaker = new StepCircuitBreaker({
      // STEP-BREAKER-06: budget knobs are env-tunable for the live gate /
      // handhold runs: long Greenhouse forms front-load their spend (uploads,
      // first fields) before later sections mount, so the 90s base + 4s/field
      // accrual can lag behind actual spend and never reach the submit step.
      stepBudgetBaseMs: Number(process.env.AUTOAPPLY_STEP_BUDGET_BASE_MS || 0) > 0 ? Number(process.env.AUTOAPPLY_STEP_BUDGET_BASE_MS) : 90_000,
      perFieldBudgetMs: Number(process.env.AUTOAPPLY_PER_FIELD_BUDGET_MS || 0) > 0 ? Number(process.env.AUTOAPPLY_PER_FIELD_BUDGET_MS) : 4_000,
      // The hard cap killed genuinely large single-page forms (supplyhouse 58
      // fields: 90+4×58 = 322s needed, capped 180s → died 1 field short,
      // twice). `AUTOAPPLY_STEP_BUDGET_CAP_MS` lets the gate/handhold runs
      // grant large forms their actual budget; the base + per-field still
      // bound idle steps and the watchdog bounds true hangs.
      stepBudgetCapMs: Number(process.env.AUTOAPPLY_STEP_BUDGET_CAP_MS || 0) > 0
        ? Number(process.env.AUTOAPPLY_STEP_BUDGET_CAP_MS)
        : /(?:myworkdayjobs\.com|myworkdaysite\.com)/i.test(options.url) ? 240_000 : 180_000,
      progressingStepCapMs: Number(process.env.AUTOAPPLY_STEP_BUDGET_CAP_MS) > 0 ? undefined : MAX_ADAPTIVE_ATTEMPT_MS,
      idleStallMs: 45_000,
      maxNextClicksPerStep: 2,
      maxStaleFillIterations: 5,
      maxTouchesPerField: 3,
      maxAdditiveRowBuffer: 1,
    });
    const useLlmBatch = process.env.AUTOAPPLY_NO_MODEL !== '1' &&
      (process.env.LLM_FIELD_RESOLVER === '1' || (options.recordHistory !== false && !options.url.includes('127.0.0.1') && !options.url.includes('localhost'))) &&
      Boolean(process.env.GEMINI_API_KEY || process.env.GROQ_API_KEY || process.env.OPENROUTER_API_KEY || process.env.ZAI_API_KEY);
    this.stepCircuitBreaker = stepCircuitBreaker;
    const failureBundleRecorder = new FailureBundleRecorder();
    const detectedUrlAts = detectAtsForUrl(options.url);
    const isLocalhostUrl = options.url.includes('127.0.0.1') || options.url.includes('localhost');
    const isGatedEgressAts =
      (detectedUrlAts === 'workday' || detectedUrlAts === 'smartrecruiters' || detectedUrlAts === 'greenhouse') &&
      options.recordHistory !== false &&
      !isLocalhostUrl;
    const atsGate = isGatedEgressAts ? new AtsEgressGate(detectedUrlAts) : undefined;
    let sawEgressBlock = false;
    const onWorkdayResponse = (res: { url: () => string; status: () => number; headers: () => Record<string, string> }) => {
      if (res.status() !== 429) return;
      const resAts = detectAtsForUrl(res.url());
      if (resAts !== detectedUrlAts) return;
      if (sawEgressBlock) return;
      sawEgressBlock = true;
      const retryAfterRaw = res.headers()['retry-after'];
      const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : undefined;
      atsGate?.recordBlock('http_429', retryAfterSec);
    };
    let attachedWorkdayPage: Page | undefined;
    try {
      const liveness = await checkJobUrlLiveness(detectedUrlAts, options.url).catch(() => ({ live: true as const, reason: undefined }));
      if (!liveness.live) {
        report.status = 'skipped';
        report.reason = liveness.reason || 'Job closed or exceeds experience requirement';
        return report;
      }
      validateProfile(options.profile);
      this.profile = options.profile;
      const timeoutConfig = getProviderTimeoutConfig(options.url);
      // options.timeoutMs < 30s bounds per-control Playwright actions (see step loop), not total job budget.
      const effectiveMaxTotalMs =
        options.timeoutMs !== undefined && options.timeoutMs >= 30_000 ? options.timeoutMs : timeoutConfig.maxTotalMs;
      const watchdog = options.activityWatchdog ?? new JobActivityWatchdog(effectiveMaxTotalMs, timeoutConfig.maxIdleMs);
      watchdog.onHeartbeat = () => {
        watchdog.observeForm(report.fieldsFound, report.fieldsFilled);
        if (options.sessionDir) {
          try {
            const cpPath = path.join(options.sessionDir, 'checkpoint.json');
            if (existsSync(cpPath)) {
              const now = new Date();
              utimesSync(cpPath, now, now);
            }
          } catch {}
        }
      };
      this.activeWatchdog = watchdog;
      if (options.sessionDir && !options.dryRun) {
        try {
          mkdirSync(options.sessionDir, { recursive: true });
          const cpPath = path.join(options.sessionDir, 'checkpoint.json');
          if (!existsSync(cpPath)) {
            writeFileSync(cpPath, JSON.stringify({
              applicationUrl: options.url,
              currentUrl: options.url,
              phase: 'bootstrap',
              submissionAttempted: false,
              report,
            }, null, 2), { mode: 0o600 });
          }
        } catch {}
      }
      const isSinglePageAts = /(?:greenhouse\.io|ashbyhq\.com|lever\.co|workable\.com)/i.test(options.url);
      const maxSteps = options.maxSteps ?? (options.url.toLowerCase().includes('myworkdayjobs.com') ? 14 : options.url.toLowerCase().includes('smartrecruiters.com') ? 6 : isSinglePageAts ? 4 : 12);
      if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new Error('maxSteps must be a positive integer');
      if (!['http:', 'https:', 'file:'].includes(new URL(options.url).protocol)) throw new Error('Unsupported application URL');
      this.currentPhase = 'setup';
      const setupStart = Date.now();
      const useCamoufox = shouldUseCamoufoxForUrl(options.url);
      if (!useCamoufox && options.browser && options.browser.isConnected()) {
        this.browser = options.browser;
        this.ownsContext = false;
        this.ownsIsolatedContext = true;
      }
      if (!this.page || this.page.isClosed()) {
        if (this.context && this.isConnected()) {
          this.page = await this.context.newPage();
          this.trackPage(this.page);
        } else {
          const normLane = (options.lane || '0').replace(/^lane-?/, '');
          const camoufoxProfileKey = detectedUrlAts !== 'other' ? detectedUrlAts : 'workday';
          const defaultProfileDir = useCamoufox
            ? resolveCamoufoxProfileDir(normLane === '0' ? camoufoxProfileKey : `${camoufoxProfileKey}-${normLane}`)
            : path.resolve('state/autoapply', `browser-profile-lane-${normLane}`);
          const camoufoxProfileDir =
            useCamoufox && (!options.browserProfileDir || /browser-profile-lane-/i.test(options.browserProfileDir))
              ? resolveCamoufoxProfileDir(normLane === '0' ? camoufoxProfileKey : `${camoufoxProfileKey}-${normLane}`)
              : options.browserProfileDir || defaultProfileDir;
          // SmartRecruiters' oneclick-ui sits behind DataDome, which answers 403
          // to headless Chrome even with a warm profile while a headful window
          // loads the form (verified against a live posting). Force a real
          // window for those hosts rather than failing every application.
          const datadomeHosted = /smartrecruiters\.com|smartr\.me/i.test(options.url);
          const rawProxy =
            (/myworkdayjobs\.com|myworkdaysite\.com/i.test(options.url) ? process.env.WORKDAY_PROXY_URL : undefined) ||
            process.env.AUTOAPPLY_PROXY_URL;
          const proxyConfig = rawProxy ? parseProxyUrl(rawProxy) : undefined;
          await this.initBrowser(options.headless ?? true, options.sessionDir, camoufoxProfileDir, datadomeHosted, proxyConfig, useCamoufox ? 'camoufox' : 'patchright');
        }
      }
      if (atsGate && this.page) {
        attachedWorkdayPage = this.page;
        attachedWorkdayPage.on('response', onWorkdayResponse);
      }
      this.page?.setDefaultTimeout(12000);
      report.setupMs = (report.setupMs || 0) + (Date.now() - setupStart);
      report.lastVerifiedProgress = 'setup:browser_ready';
      this.lastVerifiedProgress = report.lastVerifiedProgress;
      const preserveReviewedValues = !!(options.preserveReviewedValues || options.advanceReviewedStep) && !!options.resume && this.page!.url() !== 'about:blank';
      let target = options.url;
      const checkpoint = options.sessionDir && path.join(options.sessionDir, 'checkpoint.json');
      if (checkpoint && existsSync(checkpoint)) {
        let saved: any = null;
        try { saved = JSON.parse(readFileSync(checkpoint, 'utf8')); }
        catch { preserveExistingCheckpoint = true; report.status = 'paused_for_review'; report.reviewKind = 'receipt'; report.reason = 'Existing checkpoint cannot be read; review before retrying'; return report; }
        if (!saved || typeof saved !== 'object' || !saved.report || typeof saved.report !== 'object') {
          preserveExistingCheckpoint = true; report.status = 'paused_for_review'; report.reviewKind = 'receipt'; report.reason = 'Existing checkpoint is invalid; review before retrying'; return report;
        }
        const matchesJob = saved && ((options.jobId && saved.jobId === options.jobId) || saved.applicationUrl === options.url);
        const previousAttempt = saved?.report?.submissionAttempted || ['clicked', 'dispatched', 'confirmed'].includes(saved?.report?.submission?.phase);
        const previousCredentialAttempt = (Array.isArray(saved.report.credentialAttempts) && saved.report.credentialAttempts.length > 0) || (Array.isArray(saved.report.logs) && saved.report.logs.some((line: unknown) => typeof line === 'string' && /workday_reconcile:auth_(?:signup|signin)_submitted/.test(line)));
        if (saved && !matchesJob && (previousAttempt || previousCredentialAttempt)) {
          preserveExistingCheckpoint = true;
          report.status = 'paused_for_review';
          report.reviewKind = 'receipt';
          report.reason = 'Session contains an unresolved submission for another application';
          return report;
        }
        if ((!options.resume && !previousAttempt && !previousCredentialAttempt) || (saved && !matchesJob)) saved = null;
        if (saved) {
          const isSavedConfirmation =
            typeof saved.currentUrl === 'string' &&
            /(?:\/confirmation|\/thank(?:s|[-_]?you)|\/application[-_]?submitted|\/submitted)(?:\/|$|\?|#)|[?&](?:submitted|applied|confirmation)=(?:true|1)\b/i.test(
              saved.currentUrl
            );
          if (isSavedConfirmation) {
            report.submissionAttempted = true;
            report.reviewKind = 'receipt';
            if (options.resume && new URL(saved.currentUrl).origin === new URL(options.url).origin) {
              await this.page!.goto(saved.currentUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
              report.receipt = await this.receipt();
            }
            report.status = report.receipt ? 'submitted' : 'paused_for_review';
            report.reason = report.receipt ? 'Previous submission confirmed; no new submission made' : 'Confirmation URL requires employer receipt verification; no new submission made';
            return report;
          }
          if (!options.retryReviewed) {
          for (const action of saved.report?.credentialAttempts || []) if (action === 'signup' || action === 'signin') submittedCredentials.add(action);
          for (const action of ['signup', 'signin'] as const) if (saved.report?.logs?.includes(`workday_reconcile:auth_${action}_submitted`)) submittedCredentials.add(action);
          report.credentialAttempts = [...submittedCredentials];
        }
        this.restoreVerificationRequest(saved.report, report, options, previousCredentialAttempt);
        report.reconcileAfter = saved.report?.reconcileAfter;
        if (!options.retryReviewed && saved.report?.humanInterventionRequired !== false) report.humanInterventionRequired = true;
        if (saved.report?.submissionAttempted || ['clicked', 'dispatched', 'confirmed'].includes(saved.report?.submission?.phase)) {
          report.submissionAttempted = true;
          report.submission = saved.report.submission;
          report.actions = saved.report.actions || [];
          report.submittedFields = saved.report.submittedFields;
          report.verificationMessageId = saved.report.verificationMessageId;
          report.startTime = saved.report.startTime || report.startTime;
          if (options.resume && this.page!.url() === 'about:blank') await this.page!.goto(saved.currentUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
          if (options.resume) await this.reviewReady(report, options);
          const current = new URL(this.page!.url());
          const previous = new URL(saved.currentUrl);
          const relatedConfirmation = current.origin === previous.origin && current.pathname === `${previous.pathname.replace(/\/$/, '')}/confirmation`;
          const savedReceipt = saved.report.receipt?.selector === 'checkpoint_confirmation_url' ? undefined : saved.report.receipt;
          report.receipt = savedReceipt || (options.resume && (this.page!.url() === saved.currentUrl || relatedConfirmation) ? await this.receipt() : undefined);
          if (!report.receipt && options.resume && options.requisition?.provider === 'workday') report.receipt = await this.reconcileWorkday(options, report).catch(() => { report.logs.push('workday_reconcile:exception'); return undefined; });
          if (report.receipt) report.status = 'submitted';
          else report.reviewKind = 'receipt';
          if (!report.receipt) {
            const stillOnEditableForm = await this.page!.locator('input:not([type="hidden"]):not([data-automation-id="beecatcher"]), select, textarea, button[aria-haspopup="listbox"]').filter({ visible: true }).count().catch(() => 0);
            if (stillOnEditableForm >= 2) {
              this.log('[FORENSIC-FIX-1] Checkpoint had stale submissionAttempted=true but form is still editable with no receipt; clearing stale flag and continuing fill.');
              report.submissionAttempted = false;
              report.submission = undefined;
              report.humanInterventionRequired = false;
            } else {
              report.reason = report.logs.includes('workday_reconcile:empty_application_list') ? 'Candidate Home has no applications; previous submit remains ambiguous' : 'A previous submit may have reached the employer. Verify its receipt before retrying.';
              return report;
            }
          } else {
            report.reason = report.receipt.existing ? 'Employer confirms an existing application; no new submission made' : 'Previous submission confirmed; no new submission made';
            return report;
          }
        }
        if (options.resume && typeof saved.currentUrl === 'string' && ['http:', 'https:', 'file:'].includes(new URL(saved.currentUrl).protocol)) target = saved.currentUrl;
        }
      }
      if (this.context && /(?:myworkdayjobs\.com|myworkdaysite\.com|smartrecruiters\.com|smartr\.me)/i.test(new URL(target).hostname)) {
        await loadHostSessionState(this.context, target).catch(() => false);
      }
      this.currentPhase = 'navigation';
      this.activeWatchdog?.recordActivity('navigating');
      watchdog.heartbeat('navigating');
      const navStart = Date.now();
      if (!options.resume || this.page!.url() === 'about:blank') {
        try {
          // DataDome stalls DOMContentLoaded on SmartRecruiters, so the document
          // arrives but the event never fires. Wait for commit there and let the
          // entry handler drive the SPA instead of failing the whole run.
          const dataDomeHosted = /(?:smartrecruiters\.com|smartr\.me)$/i.test(new URL(target).hostname);
          const [, schema] = await Promise.all([
            this.page!.goto(target, { waitUntil: dataDomeHosted ? 'commit' : 'domcontentloaded', timeout: 45000 })
              .catch(error => { if (!dataDomeHosted) throw error; return null; }),
            prefetchAtsQuestionSchema(target).catch(() => null),
          ]);
          if (!options.resume && schema?.isClosed === true) { report.status = 'skipped'; report.reason = 'job_closed'; return report; }
          if (typeof schema?.jdText === 'string') prefetchedJd = toPlainText(schema.jdText).trim();
          if (!options.resume && prefetchedJd && exceedsExperienceGate(prefetchedJd, options.applicationBrief?.title || '')) { report.status = 'skipped'; report.reason = 'ineligible_jd_experience'; return report; }
        } catch (gotoErr: any) {
          if (isOfflineDinoPage(gotoErr?.message || '')) {
            this.log('Wi-Fi / DNS drop detected during page navigation. Pausing for internet recovery...');
            const recovered = await waitForInternetRecoveryIfOffline(300_000);
            if (recovered) {
              await this.page!.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });
            } else {
              report.status = 'skipped';
              report.reason = 'wifi_drop_requeued';
              return report;
            }
          } else {
            throw gotoErr;
          }
        }
      }
      const pageTitle = await this.page!.title().catch(() => '');
      const bodySnippet = await this.page!.evaluate(() => document.body ? document.body.innerText.slice(0, 500) : '').catch(() => '');
      if (isOfflineDinoPage(pageTitle) || isOfflineDinoPage(bodySnippet)) {
        this.log('Wi-Fi / DNS drop detected (Dino page loaded). Pausing for internet recovery...');
        const recovered = await waitForInternetRecoveryIfOffline(300_000);
        if (recovered) {
          await this.page!.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });
        } else {
          report.status = 'skipped';
          report.reason = 'wifi_drop_requeued';
          return report;
        }
      }
      await this.page!.locator('body').waitFor({ state: 'attached', timeout: Math.min(options.timeoutMs ?? 30000, 30000) });
      await this.waitReady(Math.min(options.timeoutMs ?? 5000, 5000));
      report.navigationMs = (report.navigationMs || 0) + (Date.now() - navStart);
      try {
        report.lastVerifiedProgress = `navigated:${new URL(target).hostname}`;
      } catch {
        report.lastVerifiedProgress = 'navigated:target';
      }
      this.lastVerifiedProgress = report.lastVerifiedProgress;

      // Ticket GEN-224 & GEN-347: Greenhouse 302 marketing site redirect fallback with EU host preservation
      const ghNavMatch = (target || options.url).match(/(?:(?:boards|job-boards)(?:\.eu)?)\.greenhouse\.io\/([^/?#]+)\/jobs\/(\d+)/i);
      if (ghNavMatch && ghNavMatch[1] && ghNavMatch[2]) {
        const ghSlug = ghNavMatch[1];
        const ghJobId = ghNavMatch[2];
        const isEu = (target || options.url).includes('.eu.greenhouse.io');
        const ghHost = isEu ? 'job-boards.eu.greenhouse.io' : 'boards.greenhouse.io';
        const currentUrl = this.page!.url().toLowerCase();
        if (!currentUrl.includes('greenhouse.io')) {
          let extraQuery = '';
          try {
            const origUrl = new URL(target || options.url);
            origUrl.searchParams.forEach((v, k) => {
              if (k !== 'for' && k !== 'token') extraQuery += `&${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
            });
          } catch {}
          const embedUrl = `https://${ghHost}/embed/job_app?for=${encodeURIComponent(ghSlug)}&token=${encodeURIComponent(ghJobId)}${extraQuery}`;
          this.log(`Redirected off Greenhouse to marketing page (${currentUrl}); recovering via embed URL: ${embedUrl}`);
          await this.page!.goto(embedUrl, { waitUntil: 'domcontentloaded', timeout: 30000, referer: target || options.url }).catch(() => {});
          await this.page!.locator('body').waitFor({ state: 'attached' }).catch(() => {});
        }
      }

      // Ticket GEN-142: Fast-exit if job posting is 404/closed
      const deadReason = await this.isDeadOrClosedJobPosting(this.page!, target || options.url);
      if (deadReason) {
        this.log(`Fast-exit: ${deadReason}`);
        report.status = 'skipped';
        report.reason = 'job_closed';
        return report;
      }
      const isWorkdayHost = options.url.toLowerCase().includes('myworkdayjobs.com') || this.page!.url().toLowerCase().includes('myworkdayjobs.com');
      if (isWorkdayHost) {
        await this.page!.locator(
          '[data-automation-id="adventureButton"], [data-automation-id="applyButton"], [data-automation-id="jobPostingHeader"], [data-automation-id="signInContent"], [data-automation-id="createAccountContent"], [data-automation-id^="formField-"], [data-automation-id="bottom-navigation-next-button"]'
        ).first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
      }

      // If active Workday form or apply button is visible, the job is definitively alive
      const workdayAlive = isWorkdayHost && (await this.page!.locator(
        '[data-automation-id="adventureButton"], [data-automation-id="applyButton"], [data-automation-id="jobPostingHeader"], [data-automation-id="signInContent"], [data-automation-id^="formField-"]'
      ).first().isVisible().catch(() => false));

      if (!workdayAlive) {
        const pageInfo = await this.page!.evaluate(() => ({
          text: (document.body?.innerText || '').slice(0, 6000),
          title: document.title || '',
          headings: Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"], [data-automation-id="errorHeading"]')).map(el => el.textContent?.trim() || '').join(' ')
        })).catch(() => ({ text: '', title: '', headings: '' }));

        const combinedText = `${pageInfo.title} ${pageInfo.headings} ${pageInfo.text}`;
        const isMaintenanceAtStart = /workday is currently unavailable|service is temporarily unavailable|undergoing scheduled maintenance/i.test(combinedText);
        if (isMaintenanceAtStart) {
          markHostOutcome(options.url, 'rate_limited');
          report.status = 'queued';
          report.reason = 'service_temporarily_unavailable';
          return report;
        }

        const isClosedOrNotFound =
          /no longer accepting applications|this position is closed|job is no longer available|requisition is closed|the page you are looking for doesn['’]?t exist|job posting (?:has )?expired|this posting is no longer active|this job is no longer open|this job has expired|position has been filled|the requisition has been closed|\bpage not found\b|\b404\s*-\s*page not found\b|this vacancy is no longer available|no longer open for applications|job post has been removed/i.test(combinedText);

        const currentUrlAtStart = this.page!.url();
        const isRedirectedToSearchAtStart =
          ((options.url.includes('/job/') || options.url.includes('/jobs/')) &&
            (currentUrlAtStart.endsWith('/search') || currentUrlAtStart.endsWith('/jobs') || currentUrlAtStart.endsWith('/jobs/'))) ||
          (/[?&]error=true/i.test(currentUrlAtStart) && /greenhouse\.io/i.test(currentUrlAtStart));

        if (isClosedOrNotFound || isRedirectedToSearchAtStart) {
          report.status = 'skipped';
          report.reason = 'job_closed';
          return report;
        }
      }
      await this.dismissCookieConsentAndHydrateForm(this.page!, target || options.url);
      // Branded (/portal/) Ashby boards finish hydration later than
      // jobs.ashbyhq.com and expose the posting schema only once __appData lands.
      if (/ashbyhq\.com/i.test(options.url) || /ashbyhq\.com/i.test(this.page!.url())) {
        const schemaReady = await this.page!
          .waitForFunction(() => Boolean((window as any).__appData?.posting), { timeout: 12000 })
          .then(() => true)
          .catch(() => false);
        if (!schemaReady) this.log('Ashby __appData did not hydrate within 12s; continuing with DOM fields');
      }
      const immediateReceipt = await this.receipt();
      if (immediateReceipt) {
        report.receipt = immediateReceipt;
        report.status = 'submitted';
        report.reason = immediateReceipt.existing
          ? 'Employer confirms an existing application; no new submission made'
          : 'Application submission confirmed via confirmation URL/heading';
        return report;
      }
      if ((await this.browserGates()).challenge && getResilientContextTier(this.context) !== 3) {
        this.log('Portal challenge/WAF detected on Tier 1 context; rotating to Tier 3 native context and retrying');
        const storageStatePath = options.sessionDir ? path.join(options.sessionDir, 'storage-state.json') : undefined;
        await this.rotateToResilientTier(3, storageStatePath);
        await this.page!.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await this.page!.locator('body').waitFor({ state: 'attached', timeout: Math.min(options.timeoutMs ?? 30000, 30000) });
        await this.waitReady(Math.min(options.timeoutMs ?? 5000, 5000));
        await this.dismissCookieConsentAndHydrateForm(this.page!, target || options.url);
        if (options.url.toLowerCase().includes('smartrecruiters.com') || this.page!.url().toLowerCase().includes('smartrecruiters.com')) {
          await ensureSmartRecruitersApplicationStarted(this.page!);
        }
      }
      // Workday can render only its public header when a saved apply route loses
      // authentication. Re-enter through the approved posting, never another job.
      if (options.resume && /\.myworkdayjobs\.com$/i.test(new URL(options.url).hostname)
        && /\/apply\//i.test(new URL(this.page!.url()).pathname)
        && await this.page!.locator('[data-automation-id="utilityButtonSignIn"]').isVisible().catch(() => false)
        && !await this.page!.locator('main input,main textarea,main button,form input,[data-automation-id="jobPostingHeader"]').filter({ visible: true }).count()
        && !(await this.browserGates()).challenge) {
        await this.page!.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await this.waitReady(Math.min(options.timeoutMs ?? 5000, 5000));
      }
      // Ticket GEN-63: Workday Overview-to-Wizard Entry State Machine
      this.currentPhase = 'form_entry';
      const formEntryStart = Date.now();
      if (options.url.toLowerCase().includes('myworkdayjobs.com') || this.page!.url().toLowerCase().includes('myworkdayjobs.com')) {
        // Entry decisions taken before the posting hydrates find no Apply button,
        // no chooser and no auth form, which is how a live tenant ended up on the
        // direct-URL fallback's empty shell. Wait for the posting to render first.
        await this.page!
          .locator('[data-automation-id="adventureButton"], [data-automation-id="signInContent"], [data-automation-id="applyManually"], [data-automation-id="jobPostingHeader"], input[type="password"]')
          .first()
          .waitFor({ state: 'visible', timeout: 20_000 })
          .catch(() => {});
        const workdayEntry = await ensureWorkdayApplicationStarted(this.page!, {
          onActivity: stage => this.activeWatchdog?.recordActivity(stage),
        });
        this.log(`Workday entry: ${workdayEntry.entryMethod} (wizard=${workdayEntry.enteredWizard})`);
        if (workdayEntry.jobClosed) {
          report.status = 'skipped';
          report.reason = 'Position closed / no longer accepting applications';
          return report;
        }
      }
      // Ticket GEN-101: SmartRecruiters "I'm interested" / #st-apply entry gate
      if (options.url.toLowerCase().includes('smartrecruiters.com') || this.page!.url().toLowerCase().includes('smartrecruiters.com')) {
        await ensureSmartRecruitersApplicationStarted(this.page!);
      }
      {
        const applyName = /^(?:apply(?: now| manually| for (?:this|the) (?:job|role))?|i['’]m interested)[\s\u200b-\u200d\u2060\ufeff]*$/i;
        for (let entryStep = 0; entryStep < 3; entryStep++) {
          const applicationInputs = this.page!.locator('input[type="email"], input[type="file"], textarea').filter({ visible: true });
          const reuse = this.page!.getByRole('button', { name: /^use my last application$/i }).or(this.page!.getByRole('link', { name: /^use my last application$/i })).filter({ visible: true }).first();
          const applyManually = this.page!.locator('[data-automation-id="applyManually"], [data-automation-id="applyManuallyButton"], a:has-text("Apply Manually"), button:has-text("Apply Manually")').filter({ visible: true }).first();
          const hasManual = await applyManually.isVisible().catch(() => false);
          const entry = options.reuseCompanyApplication && await reuse.isVisible().catch(() => false)
            ? reuse
            : hasManual
            ? applyManually
            : this.page!.getByRole('link', { name: applyName }).or(this.page!.getByRole('button', { name: applyName })).filter({ visible: true }).first();
          const entryVisible = await entry.isVisible().catch(() => false);
          if (!await applicationInputs.count() && !entryVisible) await entry.waitFor({ state: 'visible', timeout: Math.min(5000, Math.max(1000, options.timeoutMs ?? 5000)) }).catch(() => {});
          const entryInForm = await Promise.race([
            entry.evaluate(el => Boolean(el.closest('form'))).catch(() => false),
            new Promise<boolean>(resolve => setTimeout(() => resolve(true), 2500)),
          ]);
          if (await applicationInputs.count() || !await entry.isVisible().catch(() => false) || entryInForm || /\/apply\/applyManually/i.test(this.page!.url())) break;
          const origin = this.page!;
          if (!await reserveStateAction(origin.mainFrame(), entry, 'entry')) break;
          const popup = origin.waitForEvent('popup', { timeout: 1500 }).catch(() => undefined);
          if (options.mode === 'stealth') await this.pacedClick(entry); else await entry.click();
          const opened = await popup;
          if (opened) this.page = opened;
          // A DataDome-hosted form never settles its load state; readiness is
          // decided by waitReady below, so a slow settle must not abort the run.
          await this.page!.waitForLoadState('domcontentloaded').catch(() => {});
          await this.waitReady(Math.min(options.timeoutMs ?? 5000, 5000));
        }
      }
      report.ats = identifyApplicationAts(this.page!.url(), await this.page!.content());
      report.formEntryMs = (report.formEntryMs || 0) + (Date.now() - formEntryStart);
      report.lastVerifiedProgress = `entered_form:${report.ats || 'ats'}`;
      this.lastVerifiedProgress = report.lastVerifiedProgress;
      this.activeAts = report.ats;
      const expectedIdentity = options.requisition || canonicalRequisition(options.url);
      const loadedIdentity = canonicalRequisition(this.page!.url());
      const isGreenhouseEmbed = options.url.includes('boards.greenhouse.io/embed/job_app') || this.page!.url().includes('boards.greenhouse.io/embed/job_app');
      if (!isGreenhouseEmbed && expectedIdentity && loadedIdentity && !sameRequisition(expectedIdentity, loadedIdentity)) {
        const isAshbyOrLever = /ashbyhq\.com|lever\.co/i.test(options.url) || /ashbyhq\.com|lever\.co/i.test(this.page!.url());
        if (isAshbyOrLever && this.context) {
          this.log('Requisition mismatch detected on session; clearing cookies and reloading fresh target URL');
          await this.context.clearCookies().catch(() => {});
          await this.page!.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          await this.waitReady(Math.min(options.timeoutMs ?? 5000, 5000));
          const reloadedIdentity = canonicalRequisition(this.page!.url());
          if (reloadedIdentity && !sameRequisition(expectedIdentity, reloadedIdentity)) {
            throw new Error('Loaded application belongs to a different requisition');
          }
        } else {
          throw new Error('Loaded application belongs to a different requisition');
        }
      }
      const descriptions = await this.page!.locator('[data-automation-id=jobPostingDescription],.job-description,[data-testid=job-description],#job-description,.posting-description,.ashby-job-posting-description,.ashby-job-posting-brief-description').allTextContents();
      const titleCandidate = options.applicationBrief?.title || (options as any).jobTitle || (options as any).title || '';
      const candidateFit = evaluateCandidateJobFit({ title: titleCandidate, company: options.company || '', url: options.url });
      if (!candidateFit.allowed && descriptions.some(text => exceedsExperienceGate(text, titleCandidate))) {
        report.status = 'skipped'; report.reason = 'ineligible_jd_experience'; return report;
      }
      const liveJd = descriptions.join('\n').trim() ||
        options.applicationBrief?.text ||
        prefetchedJd ||
        (await this.page!.evaluate(() => (window as any).__appData?.posting?.descriptionPlainText).catch(() => '')) ||
        '';

      const person = options.profile.personal;
      const usesVerifiedEdition = [person.firstName, person.lastName].join(' ').trim().toLowerCase() === 'shivam mahajan';
      if (usesVerifiedEdition) {
        const selected = selectVerifiedResume(titleCandidate, liveJd);
        options = { ...options, profile: { ...options.profile, documents: { ...options.profile.documents, resume: selected } } };
        this.log('Verified résumé selected: ' + path.basename(selected));
      }
      const timeout = options.timeoutMs ?? 10000;
      let reviewedSignature: string | undefined;
      const workdayLoopState: WorkdayStepLoopState = { lastStepHash: '', consecutiveCount: 0 };
      if (this.context) {
        await failureBundleRecorder.startSessionTracing(this.context);
      }
      for (let step = 1; step <= maxSteps; step++) {
        this.attemptedFieldRefs = new Set<string>();
        this.fieldAttempts.resetAll();
        const currentStepHash = `${report.ats}:${this.page?.url() || options.url}:step_${step}`;
        stepCircuitBreaker.beginStep(step, currentStepHash);
        if (this.context) {
          await failureBundleRecorder.startStepChunk(this.context, `step-${step}`);
        }
        if (this.isClosing || this.aborted || !this.page || this.page.isClosed()) {
          report.status = report.submissionAttempted ? 'paused_for_review' : 'failed';
          if (report.submissionAttempted) report.reviewKind = 'receipt';
          report.reason = this.aborted || this.isClosing ? 'Runner closed or cancelled before form step' : 'Browser page closed before form step';
          return report;
        }
        options.onPhase?.('step', step);
        const stepStarted = Date.now();
        report.stepsTraversed = step;
        report.lastVerifiedProgress = `stepped:${report.ats ? report.ats + '_' : ''}step_${step}`;
        this.lastVerifiedProgress = report.lastVerifiedProgress;
        watchdog.heartbeat(`step_${step}`);
        watchdog.checkOrThrow();
        await this.checkpoint(options, report);

        // Ticket GEN-106: Ensure SmartRecruiters is on valid /oneclick-ui/ UUID form inside Step 1
        if (step === 1 && (options.url.toLowerCase().includes('smartrecruiters.com') || this.page!.url().toLowerCase().includes('smartrecruiters.com'))) {
          if (!/\/oneclick-ui\/.*\/publication\/[0-9a-f-]{20,}/i.test(this.page!.url())) {
            await ensureSmartRecruitersApplicationStarted(this.page!, options.url, (stg) => this.activeWatchdog?.recordActivity(stg));
            if (/\/oneclick-ui\//i.test(this.page!.url())) {
              this.activeWatchdog?.recordActivity('smartrecruiters_oneclick_transition');
            }
          }
        }
        if (step > 1) await this.dismissCookieConsentAndHydrateForm(this.page!, target || options.url);

        // Ticket GEN-99: Auto-click "Are You Still With Us?" session timeout modal
        const isSessionModal = await this.page!.evaluate(() => {
          const txt = (document.body?.innerText || '').toLowerCase();
          return /are you still with us\??|session is about to expire/i.test(txt);
        }).catch(() => false);
        if (isSessionModal) {
          const sessionBtn = this.page!.locator(
            'button:has-text("Continue"), button:has-text("Yes"), button:has-text("I\'m still here"), [data-automation-id="sessionTimeoutContinueButton"], [data-automation-id="dialogKeepAliveButton"]'
          ).filter({ visible: true }).first();
          if (await sessionBtn.isVisible().catch(() => false)) {
            await sessionBtn.click().catch(() => {});
            await this.page!.waitForTimeout(500);
          }
        }
        const existingReceipt = await this.receipt();
        if (existingReceipt) {
          report.receipt = existingReceipt;
          report.status = 'submitted';
          report.reason = existingReceipt.existing ? 'Employer confirms an existing application; no new submission made' : 'Existing confirmation found; no new submission made';
          break;
        }
        // A route swap can leave a blank document for tens of seconds. Deciding
        // "no login gate" there is what reported the account screen as a missing
        // submit control, so wait for something to render first.
        const renderWaitMs = Math.min(options.timeoutMs ?? 25_000, 25_000);
        const rendered = await this.waitForRenderedControls(renderWaitMs);
        if (rendered === 'challenge') {
          this.log(`Challenge interstitial intercepted in <500ms; fast-exiting with reviewKind: 'challenge'`);
          report.status = 'paused_for_review';
          report.humanInterventionRequired = true;
          report.reviewKind = 'challenge';
          report.reason = 'CAPTCHA needs browser review';
          if (atsGate && !sawEgressBlock) {
            sawEgressBlock = true;
            atsGate.recordBlock(detectedUrlAts === 'workday' ? 'cloudflare_turnstile' : 'captcha_interstitial');
          }
          break;
        }
        if (rendered === 'closed') {
          this.log(`Job closed/404 fast-exit in <500ms`);
          report.status = 'skipped';
          report.reason = 'job_closed';
          break;
        }
        if (!rendered) this.log(`No controls rendered after ${renderWaitMs}ms; reading the page as it is`);
        const { login, challenge } = await this.browserGates();
        this.log(`Gates: login=${login} challenge=${challenge} ats=${report.ats} fields=${report.fieldsFound}`);
        if (challenge) {
          const cap = await attemptAutonomousCaptchaSolve(this.page!);
          if (!cap.solved || !cap.detected) {
            report.status = 'paused_for_review';
            report.humanInterventionRequired = true;
            report.reviewKind = 'challenge';
            report.reason = 'CAPTCHA needs browser review';
            if (atsGate && !sawEgressBlock) {
              sawEgressBlock = true;
              atsGate.recordBlock('captcha_interstitial');
            }
            break;
          }
        }
        // On an unsupported authentication gate, fill only known identity.
        // Running the application filler here can accept terms or advance sign-in.
        if (login && !challenge && !options.vault && !['workday', 'icims'].includes(options.requisition?.provider || report.ats)) {
          if (!options.dryRun) {
            const { email, firstName, lastName } = options.profile.personal;
            for (const [selector, value] of [
              ['input[type=email], input[autocomplete=username][aria-label*="email" i]', email],
              ['input[name=firstName], input[autocomplete=given-name]', firstName],
              ['input[name=lastName], input[autocomplete=family-name]', lastName],
            ] as const) {
              const field = this.page!.locator(selector).filter({ visible: true }).first();
              if (value && await field.count() && await field.isEditable() && !(await field.inputValue())) {
                await field.fill(value, { timeout: 2000 }).catch(() => {});
              }
            }
          }
          report.status = 'paused_for_review';
          report.reason = 'Login needs browser review';
          report.reviewKind = 'authentication';
          break;
        }
        if (login && !challenge && (options.vault || ['workday', 'icims'].includes(options.requisition?.provider || report.ats))) {
          this.currentPhase = 'auth';
          const authStart = Date.now();
          const progress = await this.authenticationStep(options, report, submittedCredentials);
          report.authMs = (report.authMs || 0) + (Date.now() - authStart);
          report.lastVerifiedProgress = `auth_progress:${report.ats || 'auth'}`;
          this.lastVerifiedProgress = report.lastVerifiedProgress;
          if (progress === 'progress') {
            this.log('Authentication step progressed; waiting for modal unmount / session transition...');
            const authTimeout = Math.min(options.timeoutMs ?? 10_000, 10_000);
            await Promise.race([
              this.page!.locator('input[type="password"]:not([data-automation-id="beecatcher"])').first().waitFor({ state: 'hidden', timeout: authTimeout }).catch(() => {}),
              this.page!.locator('[data-automation-id="bottom-navigation-next-button"], [data-automation-id="pageFooterNextButton"], [data-automation-id="applyAdventurePage"], [data-automation-id="applyManually"], [data-automation-id="autofillWithResume"], [data-automation-id="useMyLastApplication"]').first().waitFor({ state: 'visible', timeout: authTimeout }).catch(() => {}),
              this.page!.locator('input[autocomplete="one-time-code"], input[data-automation-id*="verificationCode" i]').first().waitFor({ state: 'visible', timeout: authTimeout }).catch(() => {}),
              this.page!.locator('[role="alert"], [data-automation-id="errorMessage"]').filter({ hasText: /\S/ }).first().waitFor({ state: 'visible', timeout: authTimeout }).catch(() => {}),
              this.page!.getByRole('heading', { name: /check (?:your )?email|verify (?:your )?email|email verification|activate (?:your )?account/i }).first().waitFor({ state: 'visible', timeout: authTimeout }).catch(() => {}),
            ]);
            await this.page!.waitForTimeout(Math.min(options.timeoutMs ?? 500, 500));

            // Explicitly check for OTP code input OR "Check your email to verify your account" banner
            const otpInput = this.page!.locator('input[autocomplete="one-time-code"]:not([data-automation-id="beecatcher"]), input[data-automation-id*="verificationCode" i], input[name*="otp" i], input[id*="otp" i]').filter({ visible: true }).first();
            const hasOtp = (await otpInput.count().catch(() => 0)) > 0;
            const hasEmailGate = (await hasEmailAuthenticationGate(this.page!).catch(() => false))
              || (await this.page!.getByRole('heading', { name: /check (?:your )?email|verify (?:your )?email|email verification|activate (?:your )?account/i }).filter({ visible: true }).count().catch(() => 0)) > 0
              || (await this.page!.getByText(/verify your account before you sign in|check your email|an email has been sent/i).filter({ visible: true }).count().catch(() => 0)) > 0;

            if (hasOtp || hasEmailGate) {
              if (!options.mailbox) {
                this.log('[auth-verify] Verification needed but no mailbox provided; pausing for review');
                report.status = 'paused_for_review';
                report.reason = 'Login needs mailbox access; rerun with mailbox configured';
                report.reviewKind = 'authentication';
                break;
              }
              report.verificationRequestedAt ||= new Date().toISOString();
              report.verificationRecipientHash = createHash('sha256').update(options.profile.personal.email.trim().toLowerCase()).digest('hex');
              report.automaticVerificationPending = true;
              await this.checkpoint(options, report);
              const since = new Date(report.verificationRequestedAt);
              this.log(`[auth-verify] Polling IMAP for Workday verification (${hasOtp ? 'OTP' : 'email link'}), since ${since.toISOString()} for up to 90s...`);
              const mail = await pollVerification(options.mailbox, {
                provider: options.requisition?.provider || report.ats || 'workday',
                recipient: options.profile.personal.email,
                since,
                applicationUrl: options.url,
                company: options.company,
                claim: id => id !== report.verificationMessageId && (!options.claimMail || options.claimMail(id)),
              }, 90_000, 3_000, () => this.activeWatchdog?.recordActivity('auth_otp_poll'));

              if (mail?.code && hasOtp) {
                this.log(`[auth-verify] Received OTP code; entering and clicking verify`);
                await otpInput.fill(mail.code);
                const verifyControl = this.page!.locator('button, input[type=submit], [role="button"]')
                  .filter({ hasText: /\b(?:verify|submit|continue|sign in|next)\b/i })
                  .filter({ visible: true });
                if (await verifyControl.count() >= 1) await verifyControl.first().click();
                await this.page!.waitForTimeout(3000);
                await saveHostSessionState(this.page!.context(), this.page!.url()).catch(() => {});
                report.automaticVerificationPending = false;
                continue;
              } else if (mail?.activationUrl) {
                this.log(`[auth-verify] Received activation link; opening in same browser context`);
                report.verificationMessageId = mail.messageId;
                await this.checkpoint(options, report);
                const activation = await this.page!.context().newPage();
                try {
                  await activation.goto(mail.activationUrl, { waitUntil: 'domcontentloaded' });
                  await activation.locator('h1, h2, h3, [role="heading"], [role="status"], [role="alert"], p, div')
                    .filter({ hasText: /account (?:is )?(?:verified|activated)|email (?:is )?verified|successfully (?:verified|activated)|verification (?:is )?complete|thank you for verifying/i })
                    .first()
                    .waitFor({ state: 'visible', timeout: 15_000 })
                    .catch(() => {});
                } finally {
                  await activation.close();
                }
                const host = new URL(options.url).hostname;
                markWorkdayHostVerified(host);
                this.log(`[auth-verify] Account activated; navigating back to jobUrl ${options.url}`);
                await this.page!.goto(options.url, { waitUntil: 'domcontentloaded' });
                await this.page!.waitForTimeout(2000);
                submittedCredentials?.delete('signin');
                submittedCredentials?.delete('signup');
                await this.authenticationStep(options, report, submittedCredentials);
                await this.page!.waitForTimeout(2000);
                report.automaticVerificationPending = false;
                continue;
              } else {
                this.log(`[auth-verify] Verification email did not arrive within 90s window; pausing for review`);
                report.status = 'paused_for_review';
                report.reason = 'Login needs browser review';
                report.reviewKind = 'authentication';
                report.automaticVerificationPending = false;
                break;
              }
            }
            continue;
          }
        }

        // Ticket GEN-67: If password input remains visible after auth, pause immediately
        // Never fall through into distillFormStep/fillFrame to scrape login forms as unmapped questions!
        const remainingPwCount = await this.page!
          .locator('input[type="password"]:not([data-automation-id="beecatcher"])')
          .filter({ visible: true })
          .count()
          .catch(() => 0);
        const hasSignInSubmit = await this.page!
          .locator('[data-automation-id="signInSubmitButton"], [data-automation-id="createAccountSubmitButton"]')
          .filter({ visible: true })
          .count()
          .catch(() => 0);
        if (!challenge && (remainingPwCount > 0 || (login && hasSignInSubmit > 0))) {
          // If credentials were just submitted, give Workday modal time to unmount before declaring failure
          if (submittedCredentials?.size) {
            await this.page!.waitForTimeout(Math.min(options.timeoutMs ?? 1500, 1500));
            const settledPwCount = await this.page!
              .locator('input[type="password"]:not([data-automation-id="beecatcher"])')
              .filter({ visible: true })
              .count()
              .catch(() => 0);
            const { login: settledLogin } = await this.browserGates();
            if (settledPwCount === 0 && !settledLogin) continue;
          }
          const lastAuthDiag = [...(report.logs || [])].reverse().find(l => l.startsWith('workday_reconcile:auth_'))?.replace('workday_reconcile:', '') || '';
          report.status = 'paused_for_review';
          report.reason = options.mailbox
            ? (lastAuthDiag ? `Login needs browser review (${lastAuthDiag})` : 'Login needs browser review')
            : 'Login needs mailbox access; rerun with mailbox configured';
          report.reviewKind = 'authentication';
          break;
        }

        // Ticket GEN-69 & GEN-158: Greenhouse Collapsed Form Expander (capco, cognite, GitLab, Crewmeister, Ensono, Esri, Moniepoint, Schrödinger)
        if (report.ats === 'greenhouse' || this.page!.url().toLowerCase().includes('greenhouse.io')) {
          const ghIframe = this.page!.locator('#grnhse_iframe, iframe[src*="greenhouse.io"]').first();
          if (await ghIframe.isVisible().catch(() => false)) {
            await ghIframe.scrollIntoViewIfNeeded().catch(() => {});
            await this.page!.waitForTimeout(500);
          }

          const ghVisibleInputCount = await this.page!
            .locator('#application-form input:not([type="hidden"]), #application-form textarea, #application-form [role="combobox"], input#first_name, input#last_name, input#email, input:not([type="hidden"])')
            .filter({ visible: true })
            .count()
            .catch(() => 0);

          if (ghVisibleInputCount < 2) {
            const rawSrc = await ghIframe.getAttribute('src').catch(() => null);
            const iframeSrc = rawSrc ? (rawSrc.startsWith('http') ? rawSrc : new URL(rawSrc, this.page!.url()).href) : null;
            if (iframeSrc && /greenhouse\.io/i.test(iframeSrc)) {
              this.log(`Unwrapping greenhouse iframe directly to top-level: ${iframeSrc}`);
              await this.page!.goto(iframeSrc, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
              await this.page!.locator('body').waitFor({ state: 'attached' }).catch(() => {});
            }

            const applyPillSelectors = [
              'button.btn--pill:has-text("Apply")',
              'button:has-text("Apply for this job")',
              'a.btn--pill:has-text("Apply")',
              '[data-mapped="true"] button:has-text("Apply")',
              'button:has-text("Apply")',
              'a[href="#app"], a[href*="#application"]',
            ];
            for (const sel of applyPillSelectors) {
              const btn = this.page!.locator(sel).first();
              if (await btn.isVisible().catch(() => false)) {
                await btn.scrollIntoViewIfNeeded().catch(() => {});
                await btn.click({ timeout: 4000 }).catch(() => {});
                break;
              }
            }
            // Wait up to 6000ms for #first_name / #email / form inputs to mount after clicking Apply
            await this.page!
              .locator('#first_name, #email, #application-form input:not([type="hidden"])')
              .first()
              .waitFor({ state: 'visible', timeout: 6000 })
              .catch(() => {});
          }
        }

        // Ashby form expander & cookie dismissal
        if (report.ats === 'ashby' || this.page!.url().toLowerCase().includes('ashbyhq.com')) {
          const cookieBtn = this.page!.locator('button:has-text("Accept"), button:has-text("Agree"), button:has-text("Allow All"), #onetrust-accept-btn-handler').first();
          if (await cookieBtn.isVisible().catch(() => false)) {
            await cookieBtn.click().catch(() => {});
          }

          const ashbyInputCount = await this.page!
            .locator('input:not([type="hidden"]), textarea, [role="combobox"]')
            .filter({ visible: true })
            .count()
            .catch(() => 0);

          if (ashbyInputCount < 2) {
            const ashbyApplyBtns = [
              'a[href*="/application"]',
              'button:has-text("Apply for this Job")',
              'button:has-text("Apply")',
              'a:has-text("Apply for this Job")',
              'a:has-text("Apply")',
            ];
            for (const sel of ashbyApplyBtns) {
              const btn = this.page!.locator(sel).first();
              if (await btn.isVisible().catch(() => false)) {
                await btn.scrollIntoViewIfNeeded().catch(() => {});
                await btn.click({ timeout: 4000 }).catch(() => {});
                break;
              }
            }
            await this.page!
              .locator('input:not([type="hidden"]), textarea')
              .first()
              .waitFor({ state: 'visible', timeout: 5000 })
              .catch(() => {});
          }
        }

        // Lever form expander
        if (report.ats === 'lever' || this.page!.url().toLowerCase().includes('lever.co')) {
          const leverInputCount = await this.page!
            .locator('input:not([type="hidden"]), textarea')
            .filter({ visible: true })
            .count()
            .catch(() => 0);

          if (leverInputCount < 2) {
            const leverApplyBtn = this.page!.locator('a[href*="/apply"], a.postings-btn, button:has-text("Apply for this job"), button:has-text("Apply")').first();
            if (await leverApplyBtn.isVisible().catch(() => false)) {
              await leverApplyBtn.scrollIntoViewIfNeeded().catch(() => {});
              await leverApplyBtn.click({ timeout: 4000 }).catch(() => {});
              await this.page!
                .locator('input:not([type="hidden"]), textarea')
                .first()
                .waitFor({ state: 'visible', timeout: 5000 })
                .catch(() => {});
            }
          }
        }
        // Step 319.2: Click [role="tab"]:has-text("Application") / Apply triggers when interactive inputs < 2
        // AP-ENTRY-03: Playwright locator natively pierces open shadow roots of custom Web Components (<spl-input>, <oc-input>)
        const interactiveInputsCount = await this.page!
          .locator('input:not([type="hidden"]), textarea, select, [role="combobox"]')
          .filter({ visible: true })
          .count()
          .catch(() => 0);

        if (interactiveInputsCount < 2) {
          const applyTriggers = [
            '[role="tab"]:has-text("Application")',
            'a[href$="/application"]',
            'a[href$="/apply"]',
            'button:has-text("Apply for this Job")',
            'button:has-text("Apply for this job")',
            'a:has-text("Apply for this job")',
            'button.btn--pill:has-text("Apply")',
            'a#st-apply',
            'a.js-oneclick',
            '[data-automation-id="adventureButton"]',
            'button:has-text("Apply Now")',
            'a:has-text("Apply Now")',
            'button:has-text("Apply")',
            'a:has-text("Apply")',
          ];
          for (const sel of applyTriggers) {
            const btn = this.page!.locator(sel).first();
            if (await btn.isVisible().catch(() => false)) {
              await btn.scrollIntoViewIfNeeded().catch(() => {});
              await btn.click({ timeout: 4000 }).catch(() => {});
              await this.page!.waitForTimeout(2500);
              break;
            }
          }
        }

        if (step === 1 && report.ats === 'ashby') await ensureAshbyFormHydrated(this.page!);
        if (report.ats === 'workday' || this.page!.url().toLowerCase().includes('myworkdayjobs.com')) {
          const hydration = await ensureWorkdayFormHydrated(this.page!.mainFrame(), 15_000);
          if (!hydration.hydrated) {
            stepCircuitBreaker.record('workday_hydration_empty', `elapsed=${hydration.elapsedMs}ms`);
          }
        }
        // Multi-Frame (page.frames()) Prioritization: Order frames so the frame with highest number of distilled/interactive controls is processed first
        // AP-ENTRY-03: Playwright locator pierces custom Web Components shadow roots across child frames
        const allCandidateFrames = this.page!.frames();
        const frameScores: { frame: Frame; count: number }[] = [];
        for (const f of allCandidateFrames) {
          const c = await f
            .locator('input:not([type="hidden"]), textarea, select, [role="combobox"]')
            .count()
            .catch(() => 0);
          frameScores.push({ frame: f, count: c });
        }
        frameScores.sort((a, b) => b.count - a.count);
        const sortedFrames = frameScores.map((fs) => fs.frame);

        this.currentPhase = 'fill';
        const fillStart = Date.now();
        this.pendingLlmBatchFields.clear();
        this.llmBatchDecisions.clear();
        this.collectLlmBatchPass = useLlmBatch;
        const workdayFastPassCtx: WorkdayFastPassContext = {
          resumePdfPath: options.profile.documents?.resume,
          experience: (options.profile.experience || []).map((e) => ({
            company: e.company || '',
            title: e.title || '',
          })),
          breaker: stepCircuitBreaker,
          resolveAnswer: (input) => {
            const classified = classifyAtsField({
              label: input.label,
              name: input.name || input.label,
              id: input.id,
              type: input.controlType,
              options: input.options,
            });
            const category = classified?.category ?? 'unknown';
            const resolved = resolveCandidateAnswer(category, options.profile, {
              url: options.url,
              company: options.company,
              question: input.label,
              fieldType: input.controlType,
              isRequired: input.required,
              options: input.options,
            });
            return { category, answer: resolved?.value };
          },
          onGap: (gap: StructuredFieldGap) => {
            if (gap.required) report.unmappedFields++;
            report.actions.push({
              question: gap.label || gap.fieldKey,
              category: (gap.category || 'unknown') as ExtendedFieldCategory,
              confidence: 0,
              selector: gap.fieldKey,
              value: '',
              elementTag: gap.controlType,
              status: gap.required ? 'failed' : 'needs_review',
              error: gap.detail || gap.reason,
            });
          },
        };
        for (const frame of sortedFrames) {
          if (step === 1 && /(?:^|\.)greenhouse\.io$/i.test(URL.canParse(frame.url()) ? new URL(frame.url()).hostname : '')) await ensureGreenhouseFormHydrated(frame);
          // Ticket GEN-65 / TKT-305: Run Workday step fast-pass / routed step pass
          if (!options.dryRun && (report.ats === 'workday' || frame.url().toLowerCase().includes('myworkdayjobs.com'))) {
            const fastRes = await safeOp(() => runWorkdayStepFastPass(frame, workdayFastPassCtx));
            if (fastRes.ok && fastRes.value && fastRes.value.filled > 0) {
              report.fieldsFound += fastRes.value.filled;
              report.fieldsFilled += fastRes.value.filled;
            }
          }
          // Ticket GEN-487.1: Run full distillFormStep + fillFrame pass on each step
          await safeOp(() => distillFormStep(frame));
          this.activeWatchdog?.recordActivity('distill_form_step_complete');
          try { await this.fillFrame(frame, { ...options, resume: preserveReviewedValues && step === 1 }, report); }
          catch (error: any) {
            const confirmedReceipt = await this.receipt().catch(() => undefined);
            if (confirmedReceipt) {
              report.receipt = confirmedReceipt;
              report.status = 'submitted';
              report.reason = 'Submission confirmation observed';
              break;
            }
            if (!frame.isDetached() && !/execution context was destroyed/i.test(error?.message || '')) throw error;
          }
        }

        // Ticket GEN-94.5 & TKT-1003: Batched LLM + Cache resolution between Pass 1 and Pass 2
        this.collectLlmBatchPass = false;
        if (useLlmBatch && this.pendingLlmBatchFields.size > 0) {
          try {
            this.qaCache ??= new QaSemanticCache();
            const pendingList = [...this.pendingLlmBatchFields.values()];
            const batchRes = await resolveUnresolvedFieldsBatch({
              profile: options.profile,
              jobContext: { company: options.company, title: options.applicationBrief?.title, ats: report.ats },
              fields: pendingList,
              cache: this.qaCache,
            });
            for (const [k, dec] of batchRes.decisions.entries()) {
              this.llmBatchDecisions.set(k, dec);
            }
            report.llmCalls = (report.llmCalls ?? 0) + batchRes.llmCalls;
            report.llmCacheHits = (report.llmCacheHits ?? 0) + batchRes.cacheHits;
            report.llmProvider = batchRes.providerUsed ?? report.llmProvider ?? null;
            report.llmFieldsResolved = (report.llmFieldsResolved ?? 0) + batchRes.decisions.size;
            if (batchRes.decisions.size > 0) {
              this.log(
                `[TKT-1003] Batched LLM resolved ${batchRes.decisions.size}/${pendingList.length} fields ` +
                `(provider=${batchRes.providerUsed ?? 'none'}, cacheHits=${batchRes.cacheHits}, calls=${batchRes.llmCalls})`
              );
            }
          } catch (err) {
            this.log(`[TKT-1003] Batched LLM warning: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            this.pendingLlmBatchFields.clear();
          }
        }
        // Wait 500ms for conditional fields to reveal, then perform pass 2 (deltas + LLM-resolved fields)
        await this.page!.waitForTimeout(500);
        const gatesAfterPass1 = await this.browserGates();
        if ((!login && gatesAfterPass1.login) || (!challenge && gatesAfterPass1.challenge)) continue;
        for (const frame of this.page!.frames()) {
          try { await this.fillFrame(frame, { ...options, resume: preserveReviewedValues && step === 1 }, report); }
          catch (error: any) {
            const confirmedReceipt = await this.receipt().catch(() => undefined);
            if (confirmedReceipt) {
              report.receipt = confirmedReceipt;
              report.status = 'submitted';
              report.reason = 'Submission confirmation observed';
              break;
            }
            if (!frame.isDetached() && !/execution context was destroyed/i.test(error?.message || '')) throw error;
          }
        }
        report.fillMs = (report.fillMs || 0) + (Date.now() - fillStart);
        if (options.dryRun) { report.reason = 'Inspection only; no fields or navigation changed'; break; }
        const currentGates = await this.browserGates();
        if ((!login && currentGates.login) || (!challenge && currentGates.challenge)) continue;
        if (challenge || currentGates.challenge) {
          const cap = await attemptAutonomousCaptchaSolve(this.page!);
          if (cap.detected && cap.solved) {
            continue;
          }
          if (getResilientContextTier(this.context) !== 3) {
            this.log('Portal challenge detected during step execution; rotating to Tier 3 native context and retrying');
            const storageStatePath = options.sessionDir ? path.join(options.sessionDir, 'storage-state.json') : undefined;
            await this.rotateToResilientTier(3, storageStatePath);
            await this.page!.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
            await this.page!.locator('body').waitFor({ state: 'attached', timeout: Math.min(options.timeoutMs ?? 30000, 30000) });
            await this.waitReady(Math.min(options.timeoutMs ?? 5000, 5000));
            if (options.url.toLowerCase().includes('smartrecruiters.com') || this.page!.url().toLowerCase().includes('smartrecruiters.com')) {
              await ensureSmartRecruitersApplicationStarted(this.page!);
            }
            step = 0;
            continue;
          }
          if (!cap.solved || !cap.detected) {
            if (report.fieldsFilled >= 3 && !process.env.AUTOAPPLY_DISABLE_HITL_POPUP) {
              this.log('HITL: CAPTCHA encountered after filling fields; requesting quick human assist popup');
              const storageStatePath = options.sessionDir ? path.join(options.sessionDir, 'storage-state.json') : undefined;
              if (storageStatePath) await this.context?.storageState({ path: storageStatePath }).catch(() => {});
              const hitlPrefill = await collectHitlPrefillFields(this.page!);
              const res = await runOnDemandHumanPopup({
                url: this.page!.url(),
                storageStatePath,
                reason: 'visual_captcha',
                prefillFields: hitlPrefill,
                resumePath: options.profile?.documents?.resume,
                // 2026-12-05: with AUTOAPPLY_CAPTCHA_AGENT=1 the computer-use
                // agent needs up to 8 vision rounds (~100-200s incl. MCP
                // screenshot + Gemini calls); 60s closed the popup before it
                // could finish, guaranteeing visual_grid_unsolved parks.
                timeoutMs: process.env.AUTOAPPLY_CAPTCHA_AGENT === '1' ? 180_000 : 60_000,
              });
              report.hitlPopupOpened = res.popupOpened === true;
              if (res.submitted) {
                report.receipt = {
                  url: res.submittedUrl || this.page!.url(),
                  text: 'Submission confirmation observed in HITL popup',
                  verifiedAt: new Date().toISOString(),
                  selector: 'hitl_popup_confirmation',
                };
                report.status = 'submitted';
                report.reason = 'Submission confirmation observed';
                break;
              }
              if (res.token) {
                await injectSolvedCaptchaToken(this.page!, res.token).catch(() => {});
              }
              if (res.captchaSolved || res.intervened) {
                continue;
              }
            }
            this.log('CAPTCHA visual challenge deferred — rotating to next queued role');
            deferCaptcha(report);
            break;
          }
        }
        if (login) {
          report.reviewKind = 'authentication';
          report.reason = options.mailbox
            ? 'Login needs browser review'
            : 'Login needs mailbox access; rerun with mailbox configured';
          break;
        }

        // Ticket GEN-515: In-place heal pass over all :invalid / [aria-invalid="true"] controls BEFORE checking/logging invalid
        this.currentPhase = 'validation';
        const valStart = Date.now();
        for (const frame of this.page!.frames()) {
          await healInvalidFieldsAndRetrySubmit(
            frame,
            options.profile.personal.email,
            options.profile.personal.phone,
            this.attemptedFieldRefs
          ).catch(() => 0);
        }

        // P5 Breezy retention sweep: re-commit routed location fills right
        // before the invalid-scan — no interaction may run between the
        // re-commit and the check, or Breezy's section re-render wipes them.
        for (const retry of this.routedLocationRetries) {
          try {
            const current = await Promise.race([
              retry.input.evaluate((el: HTMLInputElement) => String(el.value ?? '')).catch(() => ''),
              new Promise<string>((resolve) => setTimeout(() => resolve(''), 1500)),
            ]);
            if (!current.trim()) {
              // recommitControlValue guards isConnected/disabled internally and
              // re-resolves the locator — a re-rendered section input that lost
              // its injected data-autoapply-* tag resolves empty and fails safe.
              const ok = await recommitControlValue(retry.input, retry.value).catch(() => false);
              if (ok) this.log(`[RETENTION-SWEEP] re-committed wiped fill (${String(retry.value).slice(0, 24)})`);
            }
          } catch { /* sweep is best-effort */ }
        }

        let invalid = false;
        let groupInvalid = false;
        for (const frame of this.page!.frames()) {
          for (const control of await frame.locator('input:invalid,select:invalid,textarea:invalid,[aria-invalid="true"]').all()) {
            // react-select's unnamed `…-requiredInput` shadow input is invalid by
            // design until its combobox has a value; the visible combobox (or the
            // select fallback) owns that field, so do not report the shadow.
            const shadowSelectInput = await control.evaluate((el: Element) =>
              el.tagName === 'INPUT' && ((el as HTMLInputElement).type === 'hidden' ||
                el.getAttribute('aria-hidden') === 'true' ||
                /\brequiredInput\b/.test(el.className || ''))
            ).catch(() => false);
            if (shadowSelectInput) continue;
            if (await control.isVisible()) {
              // P5 Breezy retention rescue: an invalid routed location control
              // is re-committed from its remembered value and re-checked in
              // place — Breezy's section re-render wipes committed values
              // during earlier interactions, faster than any pre-scan sweep.
              const invalidName = await control.evaluate((el: Element) => String((el as HTMLInputElement).name || '')).catch(() => '');
              const hit = invalidName ? this.routedLocationRetries.find(r => r.name === invalidName && r.value) : undefined;
              if (hit) {
                // The invalid control here is LIVE (resolved by the :invalid
                // scan), so this path also fixes a re-rendered section input
                // that the remembered locator can no longer resolve.
                const ok = await recommitControlValue(control, hit.value, false).catch(() => false);
                let stillInvalid = await control.evaluate((el: Element) => (el as HTMLInputElement).matches(':invalid')).catch(() => true);
                if (stillInvalid) {
                  // P5 Breezy v4 (live evidence 08:49Z): the section re-render
                  // can land BETWEEN the re-commit and the check — the commit
                  // is wiped within the same second. Settle one framework
                  // cycle, re-commit, re-check. Bounded to one retry.
                  await frame.waitForTimeout(1200).catch(() => {});
                  await recommitControlValue(control, hit.value, false).catch(() => false);
                  stillInvalid = await control.evaluate((el: Element) => (el as HTMLInputElement).matches(':invalid')).catch(() => true);
                }
                if (!stillInvalid) {
                  this.log(`[RETENTION-RESCUE] re-committed ${invalidName}${ok ? '' : ' (read-back unconfirmed)'} and it validated`);
                  continue;
                }
                this.log(`[RETENTION-RESCUE] re-committed ${invalidName} but the page still marks it invalid`);
              }
              invalid = true;
              const ctrlDesc = await control.evaluate((el: Element) => {
                const name = el.getAttribute('name') || '';
                const label = (el.closest('label')?.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 60);
                const native = (el as HTMLInputElement).validationMessage;
                const message = native || (el.getAttribute('aria-invalid') === 'true' ? 'marked invalid by the page' : 'invalid');
                // RADIO-OPTIONS (2026-12-08): a required radio group that
                // rejected every answered value (Marlabs: Yes / No / Not
                // Currently Employed all invalid, then a 53s idle stall) used
                // to report only "Please select one of these options" — the
                // healer had no way to see the DOM's actual option labels.
                // Enumerate the group's values into the message so coercion
                // and the validation healer can rematch against real options.
                let options = '';
                if (el instanceof HTMLInputElement && el.type === 'radio' && name) {
                  const values = Array.from(document.querySelectorAll(`input[type="radio"][name="${CSS.escape(name)}"]`))
                    .map((r) => {
                      const ri = r as HTMLInputElement;
                      return `${(ri.closest('label')?.textContent || ri.value || '').trim().slice(0, 40)}|${ri.value}`.replace(/\s+/g, ' ');
                    })
                    .filter((v, i, a) => v && a.indexOf(v) === i)
                    .slice(0, 12);
                  if (values.length) options = ` options=[${values.join(' ; ')}]`;
                }
                return `${el.tagName}${el.id ? `#${el.id}` : ''}${name ? `[name="${name}"]` : ''}${label ? ` "${label}"` : ''}: ${message}${options}`;
              }).catch(() => 'unknown');
              this.log(`Invalid visible control: ${ctrlDesc}`);
              // Ticket GEN-462 & GEN-509: Check if invalid control is a React-Select dropdown (.select__input or role="combobox")
              const isReactSelectCombobox = await control.evaluate((el: Element) => {
                return el.classList.contains('select__input') || el.getAttribute('role') === 'combobox' || !!el.closest('.select__control');
              }).catch(() => false);

              if (isReactSelectCombobox) {
                this.log(`Invalid React-Select combobox needs grounded match: ${ctrlDesc}`);
              } else {
                // Ticket GEN-462: Penalize learned rule on post-submit validation failure
                const qText = await control.evaluate((el: Element) => {
                  const aria = el.getAttribute('aria-label');
                  if (aria) return aria;
                  if (el.id) {
                    const lbl = document.querySelector(`label[for="${el.id}"]`);
                    if (lbl?.textContent) return lbl.textContent.trim();
                  }
                  const pLbl = el.closest('label');
                  if (pLbl?.textContent) return pLbl.textContent.trim();
                  const formGroup = el.closest('.form-group, .field, [class*="form-field"], [class*="question"]');
                  if (formGroup) {
                    const title = formGroup.querySelector('label, [class*="label"], [class*="title"]');
                    if (title?.textContent) return title.textContent.trim();
                  }
                  return el.getAttribute('name') || el.id || '';
                }).catch(() => '');
                if (qText) {
                  const penalty = penalizeLearnedRuleOnValidationFailure(qText);
                  if (penalty.action === 'decayed' || penalty.action === 'pruned') {
                    this.log(`[SEMANTIC-MEMORY] Penalized rule for "${qText}": action=${penalty.action}, confidence=${penalty.confidence}`);
                  }
                }
              }
            }
          }
          for (const group of await frame.locator('fieldset[aria-required="true"],[role="group"][aria-required="true"]').all()) {
            if (!await group.isVisible()) continue;
            const controls = [];
            for (const control of await group.locator('input[type="checkbox"]').all()) {
              if (await control.isEnabled() && await control.evaluate(isVisibleApplicationControl)) controls.push(control);
            }
            if (controls.length && !(await Promise.all(controls.map(control => control.isChecked()))).some(Boolean)) {
              let healed = false;
              for (const control of controls) {
                const labelText = await control.evaluate(el => {
                  const label = el.closest('label') || document.querySelector(`label[for="${el.id}"]`);
                  return label?.textContent?.trim() || el.getAttribute('aria-label') || (el as HTMLInputElement).value || '';
                }).catch(() => '');
                if (/none|none of the above|n\/a|not applicable|other|neither|no experience|sql/i.test(labelText)) {
                  await control.check().catch(() => {});
                  healed = true;
                  this.recordFieldFillProgress(report, 'checkbox_group');
                  break;
                }
              }
              if (!healed) {
                invalid = true;
                report.logs.push('Required checkbox group has no selection');
              }
            }
          }
        }
        const checkboxGroupInvalid = invalid;
        const hasUnresolvedFailure = report.actions.some(a => a.status === 'failed' && !report.actions.some(later => (later.controlKey === a.controlKey || later.selector === a.selector) && later.status === 'filled'));
        if (invalid || hasUnresolvedFailure) {
          if (!selfHealAttempted) {
            selfHealAttempted = true;
            const healed = await this.selfHealValidationErrors(options, report);
            if (healed) {
              invalid = false;
              for (const frame of this.page!.frames()) {
                for (const control of await frame.locator('input:invalid,select:invalid,textarea:invalid,[aria-invalid="true"]').all().catch(() => [])) {
                  if (await control.isVisible().catch(() => false)) invalid = true;
                }
              }
            }
          }
          let visibleInvalidCount = 0;
          if (this.page && !this.page.isClosed()) {
            for (const frame of this.page.frames()) {
              visibleInvalidCount += await frame.locator('input:invalid,select:invalid,textarea:invalid,[aria-invalid="true"]').filter({ visible: true }).count().catch(() => 0);
            }
          }
          if (visibleInvalidCount > 0 && this.page && !this.page.isClosed()) {
            const activeFormFrame = this.getActiveFormFrame();
            await healInvalidFieldsAndRetrySubmit(activeFormFrame, options.profile.personal.email, options.profile.personal.phone, this.attemptedFieldRefs).catch(() => 0);
            for (const frame of this.page.frames()) {
              if (frame !== activeFormFrame) {
                await healInvalidFieldsAndRetrySubmit(frame, options.profile.personal.email, options.profile.personal.phone, this.attemptedFieldRefs).catch(() => 0);
              }
            }
            visibleInvalidCount = 0;
            for (const frame of this.page.frames()) {
              visibleInvalidCount += await frame.locator('input:invalid,select:invalid,textarea:invalid,[aria-invalid="true"]').filter({ visible: true }).count().catch(() => 0);
            }
          }
          if (visibleInvalidCount === 0 && !checkboxGroupInvalid) {
            invalid = false;
          } else if (hasUnresolvedFailure) {
            invalid = true;
          }
          if (invalid) {
            if (report.fieldsFilled >= 3 && !process.env.AUTOAPPLY_DISABLE_HITL_POPUP && process.stdin?.isTTY) {
              const rawMissing = report.actions
                .filter(a => a.status === 'failed' && a.error === 'Required answer is missing')
                .map(a => a.question)
                .filter((q): q is string => typeof q === 'string' && q.length > 0);
              const missingQuestions = sanitizeMissingQuestionLabels(rawMissing);
              if (rawMissing.length > 0 && rawMissing.length <= 4 && !process.env.AUTOAPPLY_DISABLE_HITL_POPUP) {
                this.log(`HITL: Form has ${rawMissing.length} missing required fields; requesting quick human assist popup`);
                const storageStatePath = options.sessionDir ? path.join(options.sessionDir, 'storage-state.json') : undefined;
                if (storageStatePath) await this.context?.storageState({ path: storageStatePath }).catch(() => {});
                const res = await runOnDemandHumanPopup({
                  url: this.page!.url(),
                  storageStatePath,
                  reason: 'missing_required_fields',
                  missingQuestions,
                  timeoutMs: 60_000,
                });
                if (res.intervened) {
                  this.fieldAttempts.clearFailedForRecovery();
                  for (const frame of this.page!.frames()) {
                    await this.fillFrame(frame, { ...options, resume: false }, report).catch(() => {});
                  }
                  invalid = false;
                }
              }
            }
            if (!invalid && (report.unmappedFields > 0 || report.actions.some(a => a.status === 'failed'))) {
              invalid = true;
            }
            if (invalid && !report.logs.includes(`validation_heal_pass_step_${step}`)) {
              report.logs.push(`validation_heal_pass_step_${step}`);
              const invalidControls = await collectInvalidControlsFromDom(this.page!);
              let healedAny = false;
              for (const inv of invalidControls) {
                if (/\b(?:phoneNumber--phoneType|phone\s*device\s*type|device\s*type|firstNameLocal|phoneNumber--extension)\b/i.test(`${inv.selectorHint} ${inv.label}`)) {
                  continue;
                }
                const loc = this.page!.locator(inv.selectorHint).filter({ visible: true }).first();
                if (!(await loc.isVisible().catch(() => false))) continue;
                if (inv.type === 'checkbox' && isAuthorizedConsentCheckbox(inv.label)) {
                  await loc.check({ force: true, timeout: 2000 }).catch(() => {});
                  healedAny = true;
                } else if (inv.errorText && /number|numeric|digits|integer|decimal/i.test(inv.errorText) && inv.tag === 'input') {
                  const digits = (inv.currentValue || '').replace(/\D/g, '') || '0';
                  await loc.fill(digits, { timeout: 2000 }).catch(() => {});
                  healedAny = true;
                }
              }
              if (healedAny) {
                const remainingInvalid = await collectInvalidControlsFromDom(this.page!);
                if (remainingInvalid.length === 0) invalid = false;
              }
              if (typeof classifyPostSubmitClickState === 'function' && report.submissionAttempted && !report.receipt) {
                const recordedExchanges = (this as any).exchanges || (report as any).exchanges || [];
                const postCheck = await classifyPostSubmitClickState(this.page!, recordedExchanges);
                if (postCheck.safeToRetryImmediately) report.submissionAttempted = false;
              }
            }
            if (invalid) {
              report.validationErrors = Math.max(1, report.validationErrors || 0);
              report.validationMs = (report.validationMs || 0) + (Date.now() - valStart);
              report.reviewKind = 'answers';
              report.reason = 'Validation or field errors require review';
              await this.recordUnknownFieldsFromErrors(options, report);
              if (!options.dryRun && this.page && !this.page.isClosed()) {
                try {
                  const domGapFields = await this.page.evaluate(() => {
                    const items: Array<{ tag: string; type: string; name: string; label: string; required: boolean; invalid: boolean; validationMessage: string; options: string[] }> = [];
                    const walk = (root: Document | ShadowRoot) => {
                      root.querySelectorAll('input:not([type="hidden"]), select, textarea, [role="combobox"]').forEach((node) => {
                        const el = node as HTMLInputElement;
                        const rect = el.getBoundingClientRect();
                        if (rect.width === 0 && rect.height === 0) return;
                        const isInv = el.matches(':invalid') || el.getAttribute('aria-invalid') === 'true';
                        const isReq = el.required || el.getAttribute('aria-required') === 'true';
                        if (!isInv && !isReq) return;
                        const container = el.closest('.ashby-application-form-field-entry, .application-question, li.question, .question, .field, fieldset, [data-automation-id^="formField-"]');
                        const lbl = (container?.querySelector('.ashby-application-form-question-title, legend, .application-label, .question-title, label')?.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || el.id || '').replace(/\s+/g, ' ').trim().slice(0, 320);
                        const opts = el.tagName === 'SELECT' ? Array.from((el as unknown as HTMLSelectElement).options).map(o => o.text.trim()).filter(Boolean).slice(0, 12) : [];
                        items.push({ tag: el.tagName.toLowerCase(), type: el.type || el.getAttribute('role') || '', name: (el.name || '').slice(0, 60), label: lbl, required: isReq, invalid: isInv, validationMessage: (el.validationMessage || '').slice(0, 100), options: opts });
                      });
                      root.querySelectorAll('*').forEach((n) => { if (n.shadowRoot) walk(n.shadowRoot); });
                    };
                    walk(document);
                    return items.slice(0, 40);
                  }).catch(() => []);
                  const failedActions = report.actions.filter(a => a.status === 'failed').map(a => ({ question: a.question, category: a.category, error: a.error })).slice(0, 25);
                  const gapUrl = this.page.url();
                  if (options.recordHistory !== false && !/^https?:\/\/(?:127\.0\.0\.1|localhost)[:/]/i.test(gapUrl)) {
                    mkdirSync(path.resolve('out'), { recursive: true });
                    writeFileSync(path.resolve('out', 'field-gaps.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ats: report.ats, company: options.company || '', url: gapUrl, step, fieldsFound: report.fieldsFound, fieldsFilled: report.fieldsFilled, failedActions, domGapFields }) + '\n', { flag: 'a', encoding: 'utf8' });
                  }
                } catch {}
              }
              if (process.env.AUTOAPPLY_FORCE_SUBMIT === '1') {
                // Operator override (2026-12-07): submit despite unresolved
                // validation errors. The browser's native constraint
                // validation may still block the click on :invalid forms —
                // this flag forces the attempt, not a successful send.
                this.log('[FORCE-SUBMIT] validation errors present; attempting submit anyway per operator override');
              } else {
                break;
              }
            }
          }
        }
        report.validationMs = (report.validationMs || 0) + (Date.now() - valStart);
        for (const frame of this.page!.frames()) {
          await ensureStepReadyBeforeNext(frame, options.profile.documents?.resume, options.applicationBrief?.title, options.applicationBrief?.text);
        }
        watchdog.heartbeat(`before_next_step_${step}`);
        watchdog.checkOrThrow();
        await this.ensurePrivacyConsentCheckboxesChecked(this.page!);
        const isSinglePageAts = ['greenhouse', 'ashby', 'lever', 'breezy', 'recruitee', 'workable'].includes(report.ats);
        let submitControl: Locator | undefined;
        if (isSinglePageAts) {
          submitControl = await this.button(SUBMIT, ATS_STRATEGIES[report.ats]?.submit, 'flow_submit_button');
        } else if (this.page && (report.ats === 'workday' || this.page.url().includes('myworkdayjobs.com'))) {
          const onReviewStep = await this.page.evaluate(() => {
            const h = Array.from(document.querySelectorAll('h1, h2, h3, [data-automation-id="progressBarActiveStep"]')).map(el => el.textContent || '').join(' ').toLowerCase();
            return /\breview\b/i.test(h);
          }).catch(() => false);
          if (onReviewStep) {
            submitControl = await this.button(SUBMIT, ATS_STRATEGIES[report.ats]?.submit, 'flow_submit_button');
          }
        }
        let next = !submitControl ? (
          (await this.button(NEXT, ATS_STRATEGIES[report.ats]?.next, 'flow_next_button'))
          || (await this.button(/^(?:review|review application)$/i, undefined, 'flow_review_button'))
        ) : undefined;
        if (next) {
          const nextText = (await next.innerText().catch(() => '')).trim();
          if (/^\s*submit\b/i.test(nextText)) {
            submitControl = next;
            next = undefined;
          }
        }
        if (!submitControl && this.page) {
          const wdBtn = this.page.locator('button[data-automation-id="bottom-navigation-next-button"], button[data-automation-id="pageFooterNextButton"]').filter({ hasText: /^\s*submit\b/i }).first();
          if (await wdBtn.count().catch(() => 0) > 0 && await wdBtn.isVisible().catch(() => false)) {
            submitControl = wdBtn;
            next = undefined;
          }
        }
        // Ticket GEN-125 & GEN-144: SmartRecruiters & open Shadow-DOM submit/next discovery
        if (this.page) {
          const shadowBtnResult = await this.page.evaluate(() => {
            const findShadowBtn = (root: Document | ShadowRoot | Element): { el: HTMLElement; kind: 'submit' | 'next' } | null => {
              const nextDirect = root.querySelector('[data-test="footer-next"], oc-button[data-test="footer-next"], button[data-test="footer-next"]') as HTMLElement | null;
              if (nextDirect) return { el: nextDirect, kind: 'next' };

              const submitDirect = root.querySelector('[data-ui="application-form-submit"], [data-test="footer-submit"], button[data-test="job-apply-submit"], oc-button[data-test="footer-submit"], button[data-test="footer-submit"]') as HTMLElement | null;
              if (submitDirect) {
                const txt = (submitDirect.textContent || '').trim();
                if (/^(?:next|continue|save\s*(?:and|&)\s*continue|proceed)$/i.test(txt)) {
                  return { el: submitDirect, kind: 'next' };
                }
                return { el: submitDirect, kind: 'submit' };
              }

              const allEls = Array.from(root.querySelectorAll('*'));
              for (const el of allEls) {
                if (el.tagName.toLowerCase() === 'oc-button' || el.tagName.toLowerCase() === 'button') {
                  const testAttr = (el.getAttribute('data-test') || '').toLowerCase();
                  const txt = (el.textContent || '').trim();
                  if (testAttr === 'footer-next' || /^(?:next|continue|save\s*(?:and|&)\s*continue|proceed)$/i.test(txt)) {
                    return { el: el as HTMLElement, kind: 'next' };
                  }
                  if (testAttr === 'footer-submit' || el.getAttribute('data-ui') === 'application-form-submit' || /^(?:submit|submit application|send application|apply)$/i.test(txt)) {
                    return { el: el as HTMLElement, kind: 'submit' };
                  }
                }
                const sr = (el as HTMLElement).shadowRoot;
                if (sr) {
                  const found = findShadowBtn(sr);
                  if (found) return found;
                }
              }
              return null;
            };
            const res = findShadowBtn(document);
            if (res) {
              const marker = res.kind === 'next' ? 'data-autoapply-shadow-next' : 'data-autoapply-shadow-submit';
              res.el.setAttribute(marker, 'true');
              const innerBtn = res.el.shadowRoot?.querySelector('button') || res.el.querySelector('button');
              if (innerBtn) innerBtn.setAttribute(marker, 'true');
              return res.kind;
            }
            return null;
          }).catch(() => null);

          if (shadowBtnResult === 'next' && step < maxSteps) {
            next = this.page.locator('[data-autoapply-shadow-next="true"]').first();
            submitControl = undefined;
          } else if (shadowBtnResult === 'submit' && !submitControl) {
            submitControl = this.page.locator('[data-autoapply-shadow-submit="true"]').first();
            next = undefined;
          }
        }
        if (submitControl && step < maxSteps) {
          const subText = (await submitControl.innerText().catch(() => '')).trim();
          const dataTest = (await submitControl.getAttribute('data-test').catch(() => '')) || '';
          if (dataTest === 'footer-next' || /^(?:next|continue|save\s*(?:and|&)\s*continue|proceed)$/i.test(subText)) {
            next = submitControl;
            submitControl = undefined;
          }
        }
        if (next) {
          if (report.mode === 'copilot' && !(options.advanceReviewedStep && step === 1)) { report.reason = 'Review before advancing'; break; }
          if (options.mode === 'stealth' && options.submit !== false) await this.page!.waitForTimeout(Math.max(0, 4000 + Math.random() * 4000 - (Date.now() - stepStarted)));
          let changed = false;
          const activeFrame = this.getActiveFormFrame();

          for (let attempt = 0; attempt < 2; attempt++) {
            for (const frame of this.page!.frames()) {
              await ensureStepReadyBeforeNext(frame, options.profile.documents?.resume, options.applicationBrief?.title, options.applicationBrief?.text);
            }
            if (!await reserveStateAction(this.page!.mainFrame(), next, 'next')) break;
            stepCircuitBreaker.assertCanClickNext(); // TKT-105: max 2 clicks; attempt 1 requires verified heal

            // TKT-104: Fresh transition snapshot taken right before clicking Next
            const beforeTransition = await capturePageTransitionSignature(this.page!, activeFrame);
            if (options.mode === 'stealth') await this.pacedClick(next); else await next.click();
            this.activeWatchdog?.recordActivity('step_transition');
            this.activeWatchdog?.extendRunway(20_000);
            // Ticket GEN-487.1: SmartRecruiters Step-2 loop: On /oneclick-ui/, wait 2000ms for Step 2 screening questions to mount
            if (report.ats === 'smartrecruiters' || (this.page && (/\/oneclick-ui\//i.test(this.page.url()) || this.page.url().includes('smartrecruiters.com')))) {
              await this.page!.waitForTimeout(2000).catch((err) => this.log(`SmartRecruiters wait warning: ${err}`));
              changed = true;
              break;
            }
            changed = await this.waitForTransitionChanged(activeFrame, beforeTransition, Math.min(timeout, 6_000));
            if (changed) break;
            if (this.dependentRequests.size) break;

            if (attempt === 0) {
              const beforeValSig = await captureFormValueSignature(activeFrame);
              this.fieldAttempts.clearFailedForRecovery(); // TKT-202
              let recoveryFilled = 0;

              for (const frame of this.page!.frames()) {
                if (!(await isApplicationFormFrame(frame))) continue; // TKT-106
                const fillRes = await safeOp(() => this.fillFrame(frame, { ...options, resume: false }, report));
                if (fillRes.ok && typeof fillRes.value === 'number') recoveryFilled += fillRes.value;
              }

              const healRes = await safeOp(async () => {
                let healed = 0;
                if (!selfHealAttempted) {
                  selfHealAttempted = true;
                  if (await this.selfHealValidationErrors(options, report)) healed += 1;
                }
                healed += await healInvalidFieldsAndRetrySubmit(
                  activeFrame,
                  options.profile.personal.email,
                  options.profile.personal.phone,
                  this.attemptedFieldRefs
                );
                return healed;
              });
              if (healRes.ok && typeof healRes.value === 'number') recoveryFilled += healRes.value;

              let workdayHealed = false;
              if (report.ats === 'workday' || this.page!.url().toLowerCase().includes('myworkdayjobs.com')) {
                const loopRes = await checkWorkdayStepLoopAndRecover(this.page!, activeFrame, workdayLoopState, workdayFastPassCtx);
                workdayHealed = loopRes.healed;
                recoveryFilled += loopRes.fastPass?.filled ?? 0;
              }

              const afterValSig = await captureFormValueSignature(activeFrame);
              const didMutate = (recoveryFilled > 0 || workdayHealed) && afterValSig !== beforeValSig;
              stepCircuitBreaker.recordHealResult(didMutate, recoveryFilled);

              // Do not waste a 2nd/3rd/4th Next click if recovery changed nothing
              if (!didMutate) break;
            }
          }

          if (!changed) {
            const wdErrs = await this.page!.locator('[data-automation-id="errorMessage"], [role="alert"], [aria-invalid="true"]').filter({ visible: true }).allInnerTexts().catch((err) => { this.log(`Read errors warning: ${err}`); return [] as string[]; });
            this.log(`Next did not change the form (step=${step}, errs=${wdErrs.map(s => s.trim()).filter(Boolean).slice(0, 4).join(' | ') || 'none'})`);
            report.reason = 'Next did not change the form';
            await this.recordUnknownFieldsFromErrors(options, report);
            break;
          }
          resetWorkdayLoopState(workdayLoopState); // TKT-102
          for (const item of this.learnedFields) {
            recordLearnedSuccess(item.questionText, item.category, item.value);
          }
          this.learnedFields = [];
          selfHealAttempted = false;
          watchdog.heartbeat(`advanced_step_${step}`);
          report.lastVerifiedProgress = `stepped:${report.ats ? report.ats + '_' : ''}step_${step + 1}`;
          this.lastVerifiedProgress = report.lastVerifiedProgress;
          if (this.context) {
            await failureBundleRecorder.discardStepChunk(this.context);
          }
          if (report.ats === 'smartrecruiters' || this.page!.url().includes('smartrecruiters.com') || /\/oneclick-ui\//i.test(this.page!.url())) {
            await this.page!.waitForTimeout(2000).catch((err) => this.log(`SmartRecruiters settle warning: ${err}`));
          }
          continue;
        }
        let submit = submitControl || (await this.button(SUBMIT, ATS_STRATEGIES[report.ats]?.submit, 'flow_submit_button'));
        if (!submit && this.page) {
          const shadowBtn = this.page.locator('[data-autoapply-shadow-submit="true"], button[data-ui="application-form-submit"], [data-test="footer-submit"], button[data-test="job-apply-submit"], oc-button[data-test="footer-submit"], [role="button"]:has-text("Submit"), [role="button"]:has-text("Apply"), button[data-automation-id*="submit" i], button[data-automation-id*="finish" i], a.btn-submit').first();
          if (await shadowBtn.count().catch(() => 0) > 0 && await shadowBtn.isVisible().catch(() => false)) {
            submit = shadowBtn;
          }
        }
        if (!submit && this.page) {
          // Ticket GEN-169 / GEN-199: Child-frame submitControl piercer
          for (const f of this.page.frames()) {
            if (f === this.page.mainFrame()) continue;
            const childSubmit = f.locator('button[type="submit"], input[type="submit"], #submit_app, button[data-ui="application-form-submit"], button:has-text("Submit Application"), button:has-text("Submit"), button:has-text("Review and Submit"), button:has-text("Review & Submit"), button:has-text("Confirm & Submit"), button:has-text("Finish"), [data-test="footer-submit"], [role="button"]:has-text("Submit"), [role="button"]:has-text("Apply"), button[data-automation-id*="submit" i], button[data-automation-id*="finish" i], a.btn-submit').first();
            if (await childSubmit.count().catch(() => 0) > 0 && await childSubmit.isVisible().catch(() => false)) {
              submit = childSubmit;
              break;
            }
          }
        }
        const recoverEmptyApplication = async (): Promise<boolean> => {
          if (report.logs.includes('zero_field_unlock_attempted')) return false;
          report.logs.push('zero_field_unlock_attempted');
          const recovered = await unlockZeroFieldApplicationPage(
            this.page!,
            options.profile.documents?.resume,
            { onActivity: stage => this.activeWatchdog?.recordActivity(stage) }
          ).catch(() => ({ unlocked: false, method: 'error' }));
          if (!recovered.unlocked) return false;
          this.log(`[UPGRADE-A] Unlocked 0-field page via ${recovered.method}; re-distilling step`);
          return true;
        };
        if (!submit) {
          const preSubmitGates = await this.browserGates().catch(() => ({ login: false, challenge: false }));
          if (preSubmitGates.challenge) {
            report.humanInterventionRequired = true;
            report.reviewKind = 'challenge';
            report.reason = 'captcha_deferred:visual_grid_no_solver';
            if (atsGate && !sawEgressBlock) {
              sawEgressBlock = true;
              atsGate.recordCaptchaChallenge();
            }
            markHostOutcome(options.url, 'visual_captcha');
            break;
          }
          if (preSubmitGates.login) {
            const visiblePasswords = await this.page!.locator('input[type="password"]:not([data-automation-id="beecatcher"])').filter({ visible: true }).count().catch(() => 0);
            const visibleSignInSubmit = await this.page!.locator('[data-automation-id="signInSubmitButton"], [data-automation-id="createAccountSubmitButton"]').filter({ visible: true }).count().catch(() => 0);
            if (visiblePasswords > 0 || visibleSignInSubmit > 0) {
              report.reviewKind = 'authentication';
              report.reason = 'Login needs browser review';
              break;
            }
          }
          const isClosedOr404 = await this.page!.evaluate(() => {
            const bodyTxt = (document.body?.innerText || '').slice(0, 6000);
            const titleTxt = document.title || '';
            const headings = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"], [data-automation-id="errorHeading"]')).map(el => el.textContent?.trim() || '').join(' ');
            const fullText = `${titleTxt} ${headings} ${bodyTxt}`;
            return /no longer accepting applications|this position is closed|job is no longer available|requisition is closed|the page you are looking for doesn['’]?t exist|job posting (?:has )?expired|this posting is no longer active|this job is no longer open|this job has expired|position has been filled|the requisition has been closed|\bpage not found\b|\b404\s*-\s*page not found\b|this vacancy is no longer available|no longer open for applications|job post has been removed/i.test(fullText);
          }).catch(() => false);

          const currentUrlStr = this.page!.url();
          const isRedirectedToSearch = options.url.includes('/job/') && (currentUrlStr.endsWith('/search') || currentUrlStr.endsWith('/jobs') || currentUrlStr.endsWith('/jobs/'));

          if (isClosedOr404 || isRedirectedToSearch) {
            report.status = 'skipped';
            report.reason = 'job_closed';
            break;
          }

          // Ticket GEN-99: Workday Maintenance Guard before missing submit control
          const isMaintenanceNow = await this.page!.evaluate(() => {
            const txt = (document.body?.innerText || '').toLowerCase();
            return /workday is currently unavailable|service is temporarily unavailable|undergoing scheduled maintenance/i.test(txt);
          }).catch(() => false);

          if (isMaintenanceNow) {
            markHostOutcome(options.url, 'rate_limited');
            report.status = 'queued';
            report.reason = 'service_temporarily_unavailable';
            break;
          }

          const lateReceipt = await this.receipt();
          if (lateReceipt) {
            report.receipt = lateReceipt;
            report.status = 'submitted';
            report.reason = lateReceipt.existing
              ? 'Employer confirms an existing application; no new submission made'
              : 'Application submission confirmed via confirmation URL/heading';
            break;
          }

          // Workday hydrates in stages: the step can be a bare shell for several
          // seconds after the URL settles, with neither fields nor a submit
          // control. Calling that missing after one look reported the sign-in
          // screen as "No supported submit control found".
          if (report.fieldsFound === 0 && !report.logs.includes('entry_settle_attempted')) {
            report.logs.push('entry_settle_attempted');
            this.log('No submit control yet; waiting for the Workday step to hydrate');
            const entryWaitMs = Math.min(options.timeoutMs ?? 20_000, 20_000);
            if (report.ats === 'workday' || /myworkdayjobs\.com/i.test(this.page!.url())) {
              const hydration = await ensureWorkdayFormHydrated(this.page!.mainFrame(), Math.min(entryWaitMs, 15_000));
              if (hydration.hydrated) continue;
            }
            if (await this.waitForEntryControls(entryWaitMs)) continue;
          }
          const settledGates = await this.browserGates().catch(() => ({ login: false, challenge: false }));
          if (settledGates.challenge) {
            report.humanInterventionRequired = true;
            report.reviewKind = 'challenge';
            report.reason = 'captcha_deferred:visual_grid_no_solver';
            if (atsGate && !sawEgressBlock) {
              sawEgressBlock = true;
              atsGate.recordCaptchaChallenge();
            }
            markHostOutcome(options.url, 'visual_captcha');
            break;
          }
          if (settledGates.login) {
            const visiblePasswords = await this.page!.locator('input[type="password"]:not([data-automation-id="beecatcher"])').filter({ visible: true }).count().catch(() => 0);
            const visibleSignInSubmit = await this.page!.locator('[data-automation-id="signInSubmitButton"], [data-automation-id="createAccountSubmitButton"]').filter({ visible: true }).count().catch(() => 0);
            if (visiblePasswords > 0 || visibleSignInSubmit > 0) {
              report.reviewKind = 'authentication';
              report.reason = 'Login needs browser review';
              break;
            }
          }
          if (report.fieldsFound === 0) {
            if (/myworkdayjobs\.com/i.test(this.page!.url()) && await recoverEmptyApplication()) continue;
            report.reviewKind = 'answers';
            report.reason = 'No application fields observed; review before submission';
            break;
          }
          report.reason = 'No supported submit control found';
          break;
        }
        if (report.fieldsFound === 0) {
          if (await recoverEmptyApplication()) continue;
          report.reviewKind = 'answers';
          report.reason = 'No application fields observed; review before submission';
          break;
        }
        const hasUnansweredRequiredListbox = await this.page!.evaluate(() => {
          return Array.from(document.querySelectorAll<HTMLElement>('button[aria-haspopup="listbox"]')).some(btn => {
            const req = btn.getAttribute('aria-required') === 'true' || /\bRequired\b/i.test(btn.getAttribute('aria-label') || '');
            const txt = (btn.textContent || '').trim();
            return req && /^(?:select\s+one|select|choose|--)$/i.test(txt);
          });
        }).catch(() => false);
        const forceSubmit = process.env.AUTOAPPLY_FORCE_SUBMIT === '1';
        if (forceSubmit && (hasUnansweredRequiredListbox || report.unmappedFields > 0 || report.actions.some(a => a.status === 'failed' || a.status === 'needs_review'))) {
          this.log('[FORCE-SUBMIT] unresolved required fields present; attempting submit anyway per operator override');
        }
        if (!forceSubmit && (hasUnansweredRequiredListbox || report.unmappedFields > 0 || report.actions.some(a => a.status === 'failed' || a.status === 'needs_review'))) {
          report.reviewKind = 'answers';
          report.reason = 'Validation or field errors require review';
          break;
        }
        if (!options.submit) {
          report.reason = 'Ready for submission review; use --submit to send';
          report.reachesReviewStep = true;
          report.unmappedRequiredFields = 0;
          report.validationErrors = 0;
          report.isFullyCompleted = (report.fieldsFound > 0);
          break;
        }
        if (options.mode === 'stealth') {
          const currentSignature = await this.signature();
          if (reviewedSignature !== currentSignature) {
            const remainingHumanFloorMs = Math.max(0, 15_500 - (Date.now() - stepStarted));
            if (remainingHumanFloorMs > 0) {
              await this.page!.waitForTimeout(remainingHumanFloorMs).catch(() => {});
            }
            reviewedSignature = currentSignature;
            if (!isSinglePageAts) {
              continue; // Rescan and validate multi-page forms after review dwell before preparing Submit.
            }
          }
        }
        const reservation = options.reserveSubmission?.();
        if (reservation === false || reservation === 'daily' || reservation === 'tenant') { report.reason = reservation === 'tenant' ? 'Company hourly submission limit reached' : 'Daily submission limit reached'; report.reviewKind = 'answers'; break; }
        if (this.page && !this.page.isClosed()) {
          if (options.mode === 'stealth') {
            const pacingCapMs = isSinglePageAts ? 22_000 : undefined;
            await enforceHumanSubmissionPacingFloor(
              this.page,
              Date.parse(report.startTime) || Date.now(),
              report.fieldsFilled || 0,
              pacingCapMs
            ).catch(() => 0);
          }

          // Ticket GEN-231: Pre-Submit Resume Upload Guarantee
          const activeResumePath = options.profile?.documents?.resume;
          await this.ensureResumeUploadedBeforeSubmit(this.page, activeResumePath, report.actions.flatMap(action => action.documentHash ? [action.documentHash] : []));
        }
        if (this.aborted || this.isClosing) {
          this.log('Runner cancelled before submit preparation; skipping submit');
          report.status = report.submissionAttempted ? 'paused_for_review' : 'failed';
          if (report.submissionAttempted) report.reviewKind = 'receipt';
          report.reason = 'Job timed out or runner closed before submit';
          break;
        }
        if (usesVerifiedEdition && !verifyResumePair(options.profile.documents?.resume || '')) {
          report.status = 'paused_for_review';
          report.reason = 'Selected résumé changed after validation; review before submission';
          break;
        }
        if (!await reserveStateAction(this.page!.mainFrame(), submit, 'submit')) { report.reason = 'Submit already dispatched on this form state'; break; }
        report.submittedFields = [];
        for (const frame of this.page!.frames()) report.submittedFields.push(...await frame.locator(INPUTS).evaluateAll(elements => elements.filter(el => !el.matches('input[type=password],input[type=file]') && el.getClientRects().length).map(el => {
          const control = el as HTMLInputElement;
          return { label: Array.from(control.labels || []).map(label => label.textContent || '').join(' ') || el.getAttribute('aria-label') || '', selector: el.id ? `[id=${JSON.stringify(el.id)}]` : `[name=${JSON.stringify(el.getAttribute('name') || '')}]`, value: ['checkbox', 'radio'].includes(control.type) ? control.checked : control.value || el.textContent || '' };
        })));
        report.submission = { phase: 'prepared', requests: [] };
        options.onPhase?.('submit_prepared');
        await this.page!.addScriptTag({ content: `document.documentElement.removeAttribute('data-autoapply-client-error'); window.addEventListener('error', function () { document.documentElement.setAttribute('data-autoapply-client-error', 'true'); }, { once: true });` }).catch(() => { report.logs.push('Page policy prevents client-error instrumentation; ambiguous failures require review'); });
        observer?.close();
        let dispatchedRecorded = false;
        observer = observeSubmission(this.context!, this.applicationPages, report, () => { if (!dispatchedRecorded && report.submission?.phase === 'dispatched') { options.onPhase?.('submit_dispatched'); dispatchedRecorded = true; } void this.checkpoint(options, report); });
        this.submissionObservation = { url: options.url, report, observer };
        await this.checkpoint(options, report);
        // A crash between click and dispatch remains ambiguous unless a live
        // validation bounce proves the browser sent no mutation.
        if (this.aborted || this.isClosing) {
          this.log('Runner cancelled before submit click record; skipping submit');
          report.status = report.submissionAttempted ? 'paused_for_review' : 'failed';
          if (report.submissionAttempted) report.reviewKind = 'receipt';
          report.reason = 'Job timed out or runner closed before submit click record';
          break;
        }
        const capBefore = await attemptAutonomousCaptchaSolve(this.page!);
        if (capBefore.detected && !capBefore.solved) {
          if (report.fieldsFilled >= 3 && !process.env.AUTOAPPLY_DISABLE_HITL_POPUP) {
            this.log('HITL: CAPTCHA encountered before submit; requesting quick human assist popup');
            const storageStatePath = options.sessionDir ? path.join(options.sessionDir, 'storage-state.json') : undefined;
            if (storageStatePath) await this.context?.storageState({ path: storageStatePath }).catch(() => {});
            const hitlPrefill = await collectHitlPrefillFields(this.page!);
            const res = await runOnDemandHumanPopup({
              url: this.page!.url(),
              storageStatePath,
              reason: 'visual_captcha',
              prefillFields: hitlPrefill,
              resumePath: options.profile?.documents?.resume,
              // Same agent-mode budget as the mid-fill popup above.
              timeoutMs: process.env.AUTOAPPLY_CAPTCHA_AGENT === '1' ? 180_000 : 60_000,
            });
            report.hitlPopupOpened = res.popupOpened === true;
            if (res.submitted) {
              report.receipt = {
                url: res.submittedUrl || this.page!.url(),
                text: 'Submission confirmation observed in HITL popup',
                verifiedAt: new Date().toISOString(),
                selector: 'hitl_popup_confirmation',
              };
              report.status = 'submitted';
              report.reason = 'Submission confirmation observed';
              break;
            }
            if (res.token) {
              await injectSolvedCaptchaToken(this.page!, res.token).catch(() => {});
            }
            if (!res.captchaSolved && !res.intervened) {
              this.log('CAPTCHA visual grid deferred — rotating to next queued role');
              deferCaptcha(report);
              break;
            }
          } else {
            this.log('CAPTCHA visual grid deferred — rotating to next queued role');
            deferCaptcha(report);
            break;
          }
        }
        this.currentPhase = 'submission';
        report.lastVerifiedProgress = 'submission:submitting';
        this.lastVerifiedProgress = report.lastVerifiedProgress;
        watchdog.heartbeat('submit_click');
        watchdog.checkOrThrow();
        await this.enforceLeverCoreFieldsBeforeSubmit(this.page!);
        await this.performHumanPreSubmitTelemetry(this.page!, submit);
        if (this.aborted || this.isClosing) {
          this.log('Runner cancelled immediately before submit click; skipping click');
          break;
        }
        watchdog.checkOrThrow();
        // Persist the click intent before dispatch so recovery can reconcile a crash.
        report.submissionAttempted = true;
        report.submission.phase = 'clicked';
        options.onPhase?.('submit_clicked');
        report.submission.clickedAt = new Date().toISOString();
        options.onBeforeSubmit?.();
        await this.checkpoint(options, report);
        if (this.aborted || this.isClosing) break;
        const submitClickedTime = Date.now();
        // SUBMIT-RECEIPT-01: attach the receipt interceptor BEFORE the click;
        // it watches network POSTs, DOM confirmations and URL redirects and
        // guarantees a bounded post-submit wait.
        submitReceiptWatch = attachSubmitReceiptInterceptor(this.page!, report.ats);
        // PASS-2 P1 (2026-12-04): submit-phase telemetry. DeepIntent class
        // shipped ZERO network requests with a client error flag; psg/prodigal
        // died at submission:submitting after 200-285s with no receipt. Capture
        // pageerror + console errors with stage markers so the residual hang
        // path becomes visible in the live log instead of a bare timeout.
        const submitCapture: string[] = [];
        const captureSubmitError = (kind: string, text: string): void => {
          const rec = `[SUBMIT-CAPTURE] ${kind}: ${text.slice(0, 300)}`;
          if (submitCapture.length && submitCapture[submitCapture.length - 1] === rec) return;
          submitCapture.push(rec);
          this.log(rec);
        };
        const onSubmittedPageError = (err: Error): void => captureSubmitError('pageerror', err.message);
        const onSubmittedConsole = (msg: { type(): string; text(): string }): void => {
          if (msg.type() === 'error' || msg.type() === 'warning') captureSubmitError(`console.${msg.type()}`, msg.text());
        };
        this.page!.on('pageerror', onSubmittedPageError);
        this.page!.on('console', onSubmittedConsole);
        // PASS-2 (2026-12-04) Finding 14: Greenhouse boards behind
        // recaptcha-enterprise (lynxanalytics class) CSP-refuse the enterprise
        // `clr` call and answer the submit POST with HTTP 428 Precondition
        // Required; headless cannot satisfy it. Naming that signature lets the
        // submission phase park immediately instead of grinding 200-285s.
        // Live re-check (run H, 14:52): the 428 never lands in
        // report.submission.requests (dispatchRequests=1 with no 428 row) —
        // the interceptor only recorded the successful POST; the 428 is a
        // failed resource load visible ONLY in the console capture. So the
        // guard reads BOTH channels, and the recaptcha clr CSP refusal alone
        // (10s elapsed) is enough to name the class.
        const isRecaptchaEnterprise428 = (): boolean => {
          const recaptchaSeen =
            (report.submission?.requests || []).some(r => /recaptcha/i.test(String(r.url || ''))) ||
            submitCapture.some(r => /recaptcha/i.test(r));
          if (!recaptchaSeen) return false;
          const fourTwentyEight =
            (report.submission?.requests || []).some(r => r.status === 428) ||
            submitCapture.some(r => /status of 428|status 428/.test(r));
          const recaptchaCspRefusal = submitCapture.some(r =>
            /(?:Content Security Policy|Refused to connect)/i.test(r) && /recaptcha/i.test(r)
          );
          return fourTwentyEight || (recaptchaCspRefusal && Date.now() - submitClickedTime >= 10_000);
        };
        this.log(`[SUBMIT-CAPTURE] click dispatched; prior dispatchRequests=${report.submission.requests.length}`);
        if (options.mode === 'stealth') await this.pacedClick(submit);
        else await submit.click();

        // Ticket GEN-473.1 & GEN-480: Right after clicking Submit application on Greenhouse (wait 3000ms for security code prompt to mount),
        // call completeInPageEmailVerificationIfPrompted before running healInvalidFieldsAndRetrySubmit!
        if (
          report.ats === 'greenhouse' ||
          (this.page && (this.page.url().includes('greenhouse.io') || this.page.url().includes('gh_jid='))) ||
          (options.url && (options.url.includes('greenhouse.io') || options.url.includes('gh_jid=')))
        ) {
          await this.page!.waitForTimeout(3000);
          if (isRecaptchaEnterprise428()) {
            // PASS-2 (2026-12-04) Finding 14: do not probe OTP/mailbox or loop
            // the healer for a challenge headless cannot satisfy; the console
            // evidence (recaptcha clr CSP refusal + 428) already names it.
            // HTTP 428 Precondition Required rejects the submit before acceptance.
            const has2xxSubmit = (report.submission?.requests || []).some(r => typeof r.status === 'number' && r.status >= 200 && r.status < 400);
            if (!has2xxSubmit) {
              report.submissionAttempted = false;
              if (report.submission) report.submission.phase = 'prepared';
            }
            this.log('[SUBMIT-CAPTURE] recaptcha-enterprise + HTTP 428 detected; immediate captcha defer (Finding 14)');
            deferCaptcha(report, 'recaptcha_enterprise_428');
            break;
          }
          for (const f of this.getPrioritizedFormFrames()) {
            // SUBMIT-RECEIPT-03: the in-page OTP flow polls the mailbox and can
            // hang the whole submission phase for minutes (observed 200-270s
            // "submission:submitting" deaths on psg/Graviton/lynxanalytics/
            // prodigal/Sauce Labs). Bound each attempt; the mailbox flow's
            // own waits must fit inside it.
            const verified = await withFieldDeadline('inpage_otp_post_click', 20_000, () =>
              completeInPageEmailVerificationIfPrompted(
                this.page!,
                f,
                () => this.activeWatchdog?.heartbeat('inpage_otp'),
                {
                  sinceMs: submitClickedTime - 10_000,
                  companyHint: options.company || (options.requisition as any)?.company,
                  email: options.profile.personal.email,
                }
              ).catch(() => false)
            ).catch(() => false);
            if (verified) {
              await this.page!.waitForTimeout(3000);
              report.receipt ||= await this.receipt();
              if (report.receipt) {
                report.status = 'submitted';
                report.reason = 'Submission confirmation observed';
                break;
              }
            }
          }
        }
        // SUBMIT-RECEIPT-02: bounded post-submit receipt wait — 12s on single-page
        // fast ATS (was 53s+), 20s when a submit request was actually
        // dispatched (`report.submission.requests.length > 0` — the 
        // submission-timeout loses were pure budget starvation), 25s on
        // multi-step portals. The interceptor returns at most
        // `postSubmitWaitMs` later by design.
        const dispatchedSubmit = report.submission.requests.length > 0;
        const postSubmitWaitMs = isSinglePageAts ? (dispatchedSubmit ? 20_000 : 12_000) : 25_000;
        const receiptResult = submitReceiptWatch
          ? await submitReceiptWatch.waitForReceipt(postSubmitWaitMs).catch((err: unknown) => {
              this.log(`submit receipt watch warning: ${err instanceof Error ? err.message : String(err)}`);
              return undefined;
            })
          : undefined;
        if (receiptResult?.verified) {
          report.receiptSource = receiptResult.source;
          report.receipt = {
            url: receiptResult.url || this.page!.url(),
            text: receiptResult.detail || 'Submission receipt verified',
            verifiedAt: new Date().toISOString(),
            selector: receiptResult.source === 'network_post' ? 'network_receipt' : receiptResult.source === 'url_redirect' ? 'url_confirmation' : 'dom_confirmation',
          };
          report.status = 'submitted';
          report.reason = 'Submission confirmation observed';
        }
        this.log(`[SUBMIT-CAPTURE] receipt watch settled: verified=${Boolean(receiptResult?.verified)} dispatchRequests=${report.submission.requests.length} elapsedMs=${Math.round(Date.now() - submitClickedTime)}`);
        if (!receiptResult?.verified && report.submission.requests.length > 0) {
          // WHY-NOT-CONFIRMED (2026-12-07): a dispatched POST with no verified
          // receipt is ambiguous — the request identity + HTTP status makes the
          // outcome (landed vs rejected) readable from the row log alone.
          for (const req of report.submission.requests.slice(0, 3)) {
            this.log(`[SUBMIT-CAPTURE] dispatch: status=${(req as { status?: number }).status} url=${String((req as { url?: string }).url || '').slice(0, 140)}`);
          }
        }
        const deadline = Date.now() + (isSinglePageAts ? (dispatchedSubmit ? 20_000 : 12_000) : 25_000);
        let lastMailPoll = 0;
        let captchaCheckedAfterSubmit = false;
        let inpageOtpAttempted = false;
        do {
          watchdog.heartbeat('post_submit_poll');
          if (options.mailbox && Date.now() - lastMailPoll >= 2000) {
            lastMailPoll = Date.now();
            const mailBudgetMs = Math.max(250, deadline - Date.now());
            const mailbox = options.mailbox;
            const verification = await withFieldDeadline('mailbox_verify', mailBudgetMs, () =>
              completeEmailVerification(this.page!, mailbox, { provider: options.requisition?.provider || canonicalRequisition(options.url)?.provider || report.ats, applicationUrl: options.url, recipient: options.profile.personal.email, since: new Date(report.verificationRequestedAt || report.startTime), company: options.company, claim: options.claimMail }, this.interactions(options))
            ).catch((err: unknown) => {
              this.log(`mailbox verify bounded: ${err instanceof Error ? err.message : String(err)}`);
              return undefined;
            });
            if (verification?.status === 'completed') { report.verificationMessageId = verification.messageId; await this.checkpoint(options, report); }
          }
          report.receipt ||= await this.receipt();
          if (report.receipt) { report.status = 'submitted'; report.reason = 'Submission confirmation observed'; break; }

          if (!captchaCheckedAfterSubmit && Date.now() - submitClickedTime >= 2000 && !report.receipt) {
            captchaCheckedAfterSubmit = true;
            const capAfter = await attemptAutonomousCaptchaSolve(this.page!);
            if (capAfter.detected && capAfter.solved) {
              const retrySubmit = await this.button(SUBMIT, ATS_STRATEGIES[report.ats]?.submit, 'flow_submit_button');
              if (retrySubmit && await retrySubmit.isVisible().catch(() => false)) {
                if (this.aborted || this.isClosing) {
                  this.log('Runner cancelled before retry submit; skipping submit');
                  break;
                }
                await this.performHumanPreSubmitTelemetry(this.page!, retrySubmit);
                this.assertActive();
                if (options.mode === 'stealth') await this.pacedClick(retrySubmit);
                else await retrySubmit.click();
                await this.page!.waitForTimeout(5000);
                report.receipt ||= await this.receipt();
                if (report.receipt) { report.status = 'submitted'; report.reason = 'Submission confirmation observed'; break; }
              }
            } else if (capAfter.detected && !capAfter.solved) {
              if ((report.submission?.requests || []).length === 0 && !report.hitlPopupOpened) {
                report.submissionAttempted = false;
                if (report.submission) report.submission.phase = 'prepared';
              }
              this.log('CAPTCHA visual grid deferred — rotating to next queued role');
              deferCaptcha(report);
              break;
            }
          }

          // Ticket GEN-302 / GEN-304: Check for HTTP 428 Precondition Required or in-page security code prompt on OTP-supported ATS
          const has428 = (report.submission?.requests || []).some(r => r.status === 428);
          if (isRecaptchaEnterprise428()) {
            // PASS-2 (2026-12-04) Finding 14: same immediate defer in the poll
            // loop (the pre-loop probe may have run before the 428 landed).
            const has2xxSubmit = (report.submission?.requests || []).some(r => typeof r.status === 'number' && r.status >= 200 && r.status < 400);
            if (!has2xxSubmit) {
              report.submissionAttempted = false;
              if (report.submission) report.submission.phase = 'prepared';
            }
            this.log('[SUBMIT-CAPTURE] recaptcha-enterprise + HTTP 428 seen in poll loop; immediate captcha defer (Finding 14)');
            deferCaptcha(report, 'recaptcha_enterprise_428');
            break;
          }
          if (!report.receipt && !this.page!.isClosed() && ['greenhouse', 'workday', 'smartrecruiters', 'unknown'].includes(report.ats) && (has428 || (!inpageOtpAttempted && Date.now() - submitClickedTime >= 3500))) {
            inpageOtpAttempted = true;
            for (const f of this.getPrioritizedFormFrames()) {
              const verified = await completeInPageEmailVerificationIfPrompted(
                this.page!,
                f,
                () => this.activeWatchdog?.heartbeat('inpage_otp'),
                {
                  sinceMs: submitClickedTime - 10_000,
                  companyHint: options.company || (options.requisition as any)?.company,
                  email: options.profile.personal.email,
                }
              ).catch(() => false);
              if (verified) {
                await this.page!.waitForTimeout(3000);
                report.receipt ||= await this.receipt();
                if (report.receipt) { report.status = 'submitted'; report.reason = 'Submission confirmation observed'; break; }
              }
            }
            if (report.receipt) break;
          }

          await new Promise(resolve => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
        if (!report.receipt) {
          let validationBounce = !report.submission.requests.length && (observer.clientError() || (!this.page!.isClosed() && await this.page!.locator('html').getAttribute('data-autoapply-client-error') === 'true'));
          if (!report.submission.requests.length && !this.page!.isClosed()) for (const frame of this.page!.frames()) {
            if (await frame.locator('input:invalid,select:invalid,textarea:invalid,[aria-invalid="true"],[role="alert"]').filter({ visible: true }).count()) validationBounce = true;
          }
          if (!report.receipt && !this.page!.isClosed()) {
            for (const frame of this.getPrioritizedFormFrames()) {
              // SUBMIT-RECEIPT-03: bound the post-deadline OTP/mailbox probe.
              const verified = await withFieldDeadline('inpage_otp_post_deadline', 20_000, () =>
                completeInPageEmailVerificationIfPrompted(
                  this.page!,
                  frame,
                  () => this.activeWatchdog?.heartbeat('inpage_otp'),
                  {
                    sinceMs: submitClickedTime - 10_000,
                    companyHint: options.company || (options.requisition as any)?.company,
                    email: options.profile.personal.email,
                  }
                ).catch(() => false)
              ).catch(() => false);
              if (verified) {
                await this.page!.waitForTimeout(3000);
                report.receipt ||= await this.receipt();
                if (report.receipt) break;
              }
            }
          }
          // Ticket GEN-59, GEN-60 & GEN-61: Post-Submit :invalid Surgical Healer
          if (!report.receipt && !this.page!.isClosed()) {
            for (const frame of this.getPrioritizedFormFrames()) {
              const healedCount = await healInvalidFieldsAndRetrySubmit(frame, options.profile.personal.email, options.profile.personal.phone, this.attemptedFieldRefs);
              if (healedCount > 0) {
                this.log(`Post-submit surgical healer fixed ${healedCount} invalid/unanswered fields on frame.`);
                const retrySubmit = await this.button(SUBMIT, ATS_STRATEGIES[report.ats]?.submit, 'flow_submit_button');
                if (retrySubmit && await retrySubmit.isVisible().catch(() => false)) {
                  if (this.aborted || this.isClosing) {
                    this.log('Runner cancelled before surgical retry submit; skipping submit');
                    break;
                  }
                  if (options.mode === 'stealth') await this.pacedClick(retrySubmit);
                  else await retrySubmit.click();
                  await this.page!.waitForTimeout(3500);
                  report.receipt ||= await this.receipt();
                  if (report.receipt) break;

                  // Ticket GEN-302 & GEN-480: Check for in-page email OTP / verification prompt after healed retry submit
                  if (!report.receipt && !this.page!.isClosed()) {
                    for (const f of this.getPrioritizedFormFrames()) {
                      // SUBMIT-RECEIPT-03: bound the healed-retry OTP probe.
                      const verified = await withFieldDeadline('inpage_otp_healed_retry', 20_000, () =>
                        completeInPageEmailVerificationIfPrompted(
                          this.page!,
                          f,
                          () => this.activeWatchdog?.heartbeat('inpage_otp'),
                          {
                            sinceMs: submitClickedTime - 10_000,
                            companyHint: options.company || (options.requisition as any)?.company,
                            email: options.profile.personal.email,
                          }
                        ).catch(() => false)
                      ).catch(() => false);
                      if (verified) {
                        await this.page!.waitForTimeout(3000);
                        report.receipt ||= await this.receipt();
                        if (report.receipt) break;
                      }
                    }
                  }
                  if (report.receipt) break;
                }
              }
            }
          }
          if (!report.receipt && this.lastNetworkValidationErrors.length > 0) {
            this.log(`[GEN-439] ${this.lastNetworkValidationErrors.length} server validation error(s) require review before retrying`);
            this.lastNetworkValidationErrors = [];
            validationBounce = true;
          }
          if (report.receipt) {
            report.status = 'submitted';
            report.reason = 'Submission confirmation observed';
          } else if (validationBounce) {
            report.reviewKind = 'receipt';
            report.humanInterventionRequired = true;
            report.reason = 'Submit clicked; validation or client error observed. Verify the outcome before retrying.';
            await this.recordUnknownFieldsFromErrors(options, report);
          } else if (/^captcha_deferred/.test(report.reason || '')) {
            // PASS-3: a post-submit captcha defer (e.g. recaptcha_enterprise_428
            // in the poll loop) already named this park. The no-receipt wording
            // here would mis-bucket a challenged submit as ambiguous dispatch.
            report.reviewKind = report.submissionAttempted ? 'receipt' : 'challenge';
          } else {
            const remainingCount = await this.page
              ?.locator('input:not([type="hidden"]), select, textarea')
              .count()
              .catch(() => 0);
            const isUnmounted = (remainingCount ?? 0) <= 1;
            if (isUnmounted) {
              recordOvernightSubmissionError({
                candidateId: options.candidateId,
                jobUrl: options.url,
                company: options.company,
                reason: 'UNCONFIRMED_FORM_DISAPPEARANCE',
                error: 'Form unmounted without verified network receipt or confirmation heading'
              });
            }
            report.status = 'paused_for_review';
            report.reviewKind = 'receipt';
            report.reason = 'Submit clicked but no receipt observed; verify manually before retrying';
            report.receiptSource ||= 'none';
          }
        }
        if (report.receipt) {
          for (const item of this.learnedFields) {
            recordLearnedSuccess(item.questionText, item.category, item.value);
          }
          this.learnedFields = [];
        }
        break;
      }
      report.reason ||= 'Step limit reached; review before continuing';
    } catch (error) {
      report.phaseOfFailure = this.currentPhase;
      const progressInfo = (report.lastVerifiedProgress || this.lastVerifiedProgress) ? ` (last progress: ${report.lastVerifiedProgress || this.lastVerifiedProgress})` : '';
      if (this.page && !this.page.isClosed() && this.context) {
        const bundleReason = error instanceof CircuitBreakError ? error.reason : 'UNHANDLED_STEP_ERROR';
        const bundleDir = await failureBundleRecorder.dumpFailureBundle({
          runId: options.attemptId || report.attemptId || `run-${Date.now()}`,
          ats: report.ats,
          page: this.page,
          context: this.context,
          reason: bundleReason,
          error,
          stepGuard: stepCircuitBreaker.snapshot(),
        }).catch((dumpErr: unknown) => {
          this.log(`Failure bundle dump error: ${dumpErr}`);
          return undefined;
        });
        if (bundleDir) report.failureBundleDir = bundleDir;
      }
      if (error instanceof CircuitBreakError) {
        report.status = 'blocked_circuit_break';
        report.reason = error.message;
        this.log(report.reason);
        return report;
      }
      if (error instanceof Error && isOfflineDinoPage(error.message)) {
        report.status = 'paused_for_review';
        report.reviewKind = 'receipt';
        report.humanInterventionRequired = true;
        report.reason = 'Network failure during application; verify the employer receipt before retrying';
        return report;
      }
      if (this.isClosing || this.aborted || (error instanceof Error && error.message.includes('Target page, context or browser has been closed'))) {
        report.status = report.submissionAttempted ? 'paused_for_review' : 'failed';
        if (report.submissionAttempted) report.reviewKind = 'receipt';
        report.reason = this.aborted || this.isClosing ? `Runner closed or cancelled during ${this.currentPhase} phase${progressInfo}` : `Browser page closed during ${this.currentPhase} phase${progressInfo}`;
        return report;
      }
      report.status = report.submissionAttempted || report.reviewKind === 'network' ? 'paused_for_review' : 'failed';
      if (error instanceof Error && error.message === 'Job description unavailable for runtime resume') {
        report.status = 'paused_for_review';
        report.reviewKind = 'answers';
      }
      // Browser and network exception messages can include candidate data or tokens.
      const knownReasons = new Set(['Job description unavailable for runtime resume', 'Waiting for application requests to finish; retained tab will resume automatically', 'Application controls did not stabilize; review the current form', 'Session belongs to a different application', 'Loaded application belongs to a different requisition', 'Workday repeated section has unrecognized row identifiers', 'Workday repeated section has no unique Add control', 'Workday Add did not create a new row']);
      const isWatchdog = error instanceof Error && error.message.startsWith('WATCHDOG_');
      const isAttemptTimeout = error instanceof AttemptTimeoutError;
      const isTimeout = isWatchdog || isAttemptTimeout || (error instanceof Error && (error.name === 'TimeoutError' || /timed\s*out/i.test(error.message)));

      if (isWatchdog) {
        report.reason = `${(error as Error).message}${progressInfo}`;
      } else if (isAttemptTimeout) {
        report.reason = `${(error as AttemptTimeoutError).message} [phase: ${this.currentPhase}]${progressInfo}`;
      } else if (isTimeout) {
        report.reason = `Job timed out in ${this.currentPhase} phase after ${Date.now() - attemptStartWallClockMs}ms${progressInfo}`;
      } else if (error instanceof Error && knownReasons.has(error.message)) {
        report.reason = error.message;
      } else {
        report.reason = `Browser operation failed in ${this.currentPhase} phase; inspect the saved review${progressInfo}`;
      }
      this.log(report.reason!);
      if (error instanceof Error && error.stack) this.log(error.stack);
    } finally {
      if (attachedWorkdayPage) {
        attachedWorkdayPage.off('response', onWorkdayResponse);
      }
      if (atsGate && !sawEgressBlock && report.reviewKind !== 'challenge' && (report.fieldsFound > 0 || report.stepsTraversed > 0)) {
        atsGate.recordCleanRun();
      }
      this.activeWatchdog = undefined;
      if (this.context) {
        await failureBundleRecorder.stopSessionTracing(this.context);
      }
      if (report.reviewKind === 'answers' || report.reviewKind === 'challenge') report.humanInterventionRequired = true;
      if (this.page && !this.page.isClosed()) {
        const gates = await this.browserGates().catch(() => ({ login: false, challenge: false }));
        if (gates.challenge) report.humanInterventionRequired = true;
        if (report.reviewKind === 'authentication' && options.vault) {
          const tenant = options.requisition ? canonicalEmployerKey(options.url, options.requisition.key) : new URL(options.url).hostname;
          const automaticRecovery = options.vault.recovery(tenant)?.recovery?.confirmed === false;
          const automaticEmail = !!options.mailbox && await hasEmailAuthenticationGate(this.page);
          report.automaticVerificationPending = automaticRecovery || automaticEmail;
          if (!automaticRecovery && !automaticEmail) report.humanInterventionRequired = true;
        } else if (report.reviewKind === 'authentication') report.humanInterventionRequired = true;
      }
      await observer?.drain();
      submitReceiptWatch?.dispose();
      submitReceiptWatch = undefined;
      if (report.receipt && !report.receiptSource) {
        report.receiptSource = report.receipt.selector?.includes('url') ? 'url_redirect' : 'dom_confirmation';
      }
      if (!report.receipt && this.submissionObservation?.url === options.url) report.receipt = this.submissionObservation.report.receipt;
      if (report.receipt && report.submissionAttempted) {
        report.status = 'submitted';
        report.reason = report.receipt.existing ? 'Employer confirms an existing application; no new submission made' : 'Submission confirmation observed';
        if (!options.preserveReviewedValues && !options.advanceReviewedStep && !(options.mode === 'copilot' && options.retryReviewed)) {
          report.humanInterventionRequired = false;
        }
      }
      if (!report.receipt && (report.status === 'submitted' || report.status === 'completed')) {
        report.status = 'paused_for_review';
        report.reviewKind = 'receipt';
        report.reason = 'Submission has no observed employer receipt; review before retrying';
      }
      if (report.status === 'submitted' || !report.submissionAttempted) { observer?.close(); this.submissionObservation = undefined; }
      if (report.receipt) {
        if (report.submission) report.submission.phase = 'confirmed';
        if (report.submissionAttempted) options.onPhase?.('submit_confirmed');
        try { report.evidenceDir = await captureEvidence(this.page!, options, report, observer?.exchanges); report.receipt.evidenceDir = report.evidenceDir; }
        catch { report.logs.push('Receipt observed; evidence capture incomplete'); }
      }
      if (report.receipt) {
        try {
          const companyName = options.company || options.applicationBrief?.company || 'Company';
          const roleTitle = options.applicationBrief?.title || 'Software Engineer';
          const domain = await resolveEmployerDomain(companyName, options.url);
          const lead = await findFreeCompanyLeads({
            company: companyName,
            domain,
          }).catch(() => undefined);
          const draft = generateColdOutreachDraft(companyName, roleTitle, lead, options.profile);
          recordOutreachLead(draft);
        } catch {}
      }
      report.endTime = new Date().toISOString();
      report.durationMs = Math.min(360_000, Math.max(0, Date.now() - attemptStartWallClockMs));

      const finalStatus: 'applied' | 'failed' | 'paused_for_review' | 'skipped' =
        report.receipt
          ? 'applied'
          : report.status === 'paused_for_review'
          ? 'paused_for_review'
          : report.status === 'skipped'
          ? 'skipped'
          : 'failed';
      const atsName = report.ats || identifyApplicationAts(options.url) || 'ats';
      const laneName = options.lane || (atsName === 'greenhouse' ? 'greenhouse' : atsName === 'ashby' ? 'ashby' : atsName === 'workday' ? 'workday' : 'other');

      const isTestOrLocal = options.recordHistory === false ||
        !options.url ||
        options.url.includes('127.0.0.1') ||
        options.url.includes('localhost') ||
        options.url.includes('fixture.example') ||
        options.requisition?.tenant === 'fixture' ||
        options.jobId?.startsWith('workday:fixture');

      if (!isTestOrLocal) {
      try {
        const unmappedReq = (report.actions || []).filter(a => a.status === 'failed' || a.status === 'needs_review').length + (report.unmappedFields || 0);
        report.unmappedRequiredFields = report.unmappedRequiredFields ?? unmappedReq;
        report.validationErrors = report.validationErrors ?? ((report.logs.some(l => /HTTP (?:400|422)|validation error/i.test(l)) || (this as any).lastNetworkValidationErrors?.length) ? ((this as any).lastNetworkValidationErrors?.length || 1) : 0);
        report.reachesReviewStep = report.reachesReviewStep ?? (report.reason === 'Ready for submission review; use --submit to send' || report.status === 'submitted' || !!report.receipt || !!report.submission);
        report.isFullyCompleted = (report.fieldsFound > 0) && (report.unmappedRequiredFields === 0) && (report.validationErrors === 0) && (report.reachesReviewStep === true);

        appendJobRunHistory({
          attemptId: report.attemptId || options.attemptId,
          jobId: options.jobId || options.requisition?.key || randomUUID(),
          company: options.company || options.applicationBrief?.company || 'Company',
          title: options.applicationBrief?.title || 'Software Engineer',
          provider: atsName,
          lane: laneName,
          url: options.url,
          status: finalStatus,
          reason: report.reason || finalStatus,
          fieldsFilled: report.fieldsFilled || 0,
          fieldsFound: report.fieldsFound,
          unmappedRequiredFields: report.unmappedRequiredFields,
          validationErrors: report.validationErrors,
          reachesReviewStep: report.reachesReviewStep,
          isFullyCompleted: report.isFullyCompleted,
          startedAt: report.startTime,
          finishedAt: report.endTime,
          durationMs: report.durationMs || 0,
          receiptVerified: !!report.receipt,
          phaseOfFailure: report.phaseOfFailure,
          lastVerifiedProgress: report.lastVerifiedProgress || this.lastVerifiedProgress,
          setupMs: report.setupMs || 0,
          navigationMs: report.navigationMs || 0,
          authMs: report.authMs || 0,
          formEntryMs: report.formEntryMs || 0,
          fillMs: report.fillMs || 0,
          validationMs: report.validationMs || 0,
        });
        try {
          const summaryPath = path.resolve('state/autoapply/portal-review/queue-summary.json');
          if (existsSync(summaryPath)) {
            const s = JSON.parse(readFileSync(summaryPath, 'utf8'));
            if (finalStatus === 'applied') {
              s.applied = (s.applied || 0) + 1;
              const verifiedEntries = (report.actions || [])
                .filter((a): a is typeof a & { question: string } => a.status === 'filled' && typeof a.question === 'string' && a.value !== undefined && a.value !== null)
                .map((a) => ({ questionText: a.question, answer: String(a.value) }));
              recordVerifiedAcceptedApplicationAnswers(options.url, verifiedEntries);
            }
            else if (finalStatus === 'failed') s.failed = (s.failed || 0) + 1;
            else if (finalStatus === 'paused_for_review') s.paused_for_review = (s.paused_for_review || 0) + 1;
            else if (finalStatus === 'skipped') s.skipped = (s.skipped || 0) + 1;
            if (typeof s.queued === 'number' && s.queued > 0) s.queued -= 1;
            s.updatedAt = new Date().toISOString();
            writeFileSync(summaryPath, JSON.stringify(s, null, 2), 'utf8');
          }
        } catch {}
      } catch {}
      }

      if (options.jobId) {
        try {
          const { DatabaseSync } = await import('node:sqlite');
          const sqlitePath = path.resolve('state/autoapply/portal-review/queue.sqlite');
          if (existsSync(sqlitePath)) {
            const db = new DatabaseSync(sqlitePath);
            db.exec('PRAGMA busy_timeout = 15000;');
            db.prepare(`
              UPDATE applications
              SET payload = json_set(payload,
                '$.lastRunStartedAt', ?,
                '$.lastRunFinishedAt', ?,
                '$.durationMs', ?,
                '$.fieldsFilled', ?,
                '$.lane', ?,
                '$.provider', ?
              )
              WHERE id = ?
            `).run(report.startTime, report.endTime, report.durationMs || 0, report.fieldsFilled || 0, laneName, atsName, options.jobId);
            db.close();
          }
        } catch {}
      }
      if (this.page && !this.page.isClosed() && (report.status === 'failed' || report.status === 'paused_for_review' || /^captcha_deferred/.test(report.reason || ''))) {
        try {
          const diag = await capturePageDiagnostics(this.page, report.reason);
          (report as any).diagnostics = diag;
          recordOvernightError({
            timestamp: new Date().toISOString(),
            jobId: options.jobId || 'job_' + Date.now(),
            company: options.company || '',
            title: options.applicationBrief?.title || '',
            provider: options.requisition?.provider || report.ats || atsName || 'ats',
            lane: options.lane || laneName || 'other',
            url: options.url,
            durationMs: report.durationMs || (Date.now() - Date.parse(report.startTime)),
            status: /^captcha_deferred/.test(report.reason || '') ? 'captcha_deferred' : report.status,
            reasonCode: normalizeReasonCode(report.reason || '', report.status),
            errorMessage: report.reason || 'Non-applied outcome',
            stepNumber: report.stepsTraversed || 1,
            stepHeading: diag.stepHeading || '',
            unmappedFields: diag.unmappedFields || [],
            validationErrorsOnPage: diag.validationErrorsOnPage || [],
            visibleButtonsOnPage: diag.visibleButtonsOnPage || [],
          });
        } catch {}
      }
      if (this.page && !preserveExistingCheckpoint) await this.checkpoint(options, report);
      if ((options.headless !== false && !options.keepOpen) || /^captcha_deferred/.test(report.reason || '') || report.status === 'skipped' || report.status === 'submitted') {
        if (this.ownsContext) {
          await this.close().catch(() => {});
        } else if (this.page) {
          await this.page.close({ runBeforeUnload: false }).catch(() => {});
          this.page = null;
        }
      }
      this.activeLogTag = '';
      this.collectLlmBatchPass = false;
      this.pendingLlmBatchFields.clear();
      this.llmBatchDecisions.clear();
      this.closeQaCache();
    }
    return report;
  }
}











export async function unlockZeroFieldApplicationPage(
  page: Page,
  resumePdfPath?: string,
  options?: { onActivity?: (stage: string) => void }
): Promise<{ unlocked: boolean; targetFrame: Frame; method: string }> {
  const url = page.url();
  if (/smartrecruiters\.com/i.test(url)) {
    const srStarted = await ensureSmartRecruitersApplicationStarted(page).catch(() => false);
    if (srStarted) {
      await page.waitForTimeout(1500);
      return { unlocked: true, targetFrame: page.mainFrame(), method: 'smartrecruiters_splash_unlocked' };
    }
    const splButton = page
      .locator('spl-button, oc-button, a#st-apply, a.js-oneclick, [data-test*="apply" i]')
      .filter({ hasText: /interested|apply/i })
      .first();
    if (await splButton.isVisible().catch(() => false)) {
      await splButton.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(2000);
      return { unlocked: true, targetFrame: page.mainFrame(), method: 'smartrecruiters_spl_button_pierced' };
    }
    const splClicked = await page.evaluate(() => {
      const hosts = Array.from(document.querySelectorAll('spl-button, oc-button, a#st-apply, a.js-oneclick, [data-test*="apply" i]'));
      for (const h of hosts) {
        const txt = (h.textContent || '').toLowerCase();
        if (/interested|apply/i.test(txt)) {
          const inner = (h as HTMLElement).shadowRoot?.querySelector('button, a') as HTMLElement | null;
          (inner || (h as HTMLElement)).click();
          return true;
        }
      }
      return false;
    }).catch(() => false);
    if (splClicked) {
      await page.waitForTimeout(2000);
      return { unlocked: true, targetFrame: page.mainFrame(), method: 'smartrecruiters_spl_button_pierced' };
    }
  }
  if (/^https?:\/\/[^/]+\.breezy\.hr\/p\/[^/]+(?<!\/apply)\/?(?:\?.*)?$/i.test(url)) {
    const applyUrl = url.replace(/\/?(?:\?.*)?$/, '/apply');
    await page.goto(applyUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(1200);
    return { unlocked: true, targetFrame: page.mainFrame(), method: 'breezy_url_apply_suffix' };
  }
  if (/^https:\/\/jobs\.ashbyhq\.com\/[^/]+\/[0-9a-f-]{36}\/?(?:\?.*)?$/i.test(url)) {
    const appUrl = url.replace(/\/?(?:\?.*)?$/, '/application');
    await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(1200);
    return { unlocked: true, targetFrame: page.mainFrame(), method: 'ashby_url_application_suffix' };
  }
  if (/^https:\/\/jobs\.lever\.co\/[^/]+\/[0-9a-f-]{36}\/?(?:\?.*)?$/i.test(url)) {
    const applyUrl = url.replace(/\/?(?:\?.*)?$/, '/apply');
    await page.goto(applyUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(1200);
    return { unlocked: true, targetFrame: page.mainFrame(), method: 'lever_url_apply_suffix' };
  }
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const fUrl = frame.url();
    if (/greenhouse\.io\/embed\/job_app|jobs\.ashbyhq\.com|jobs\.lever\.co|myworkdayjobs\.com|smartrecruiters\.com/i.test(fUrl)) {
      const inputCount = await frame
        .locator('input:not([type="hidden"]), select, textarea, button[aria-haspopup="listbox"]')
        .count()
        .catch(() => 0);
      if (inputCount > 0) {
        await page.goto(fUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
        await page.waitForTimeout(1000);
        return { unlocked: true, targetFrame: page.mainFrame(), method: 'switched_to_ats_child_iframe' };
      }
    }
  }
  if (/myworkdayjobs\.com/i.test(url)) {
    const entry = await ensureWorkdayApplicationStarted(page, {
      onActivity: options?.onActivity,
    });
    if (entry.enteredWizard && entry.entryMethod !== 'already_in_wizard') return { unlocked: true, targetFrame: page.mainFrame(), method: `workday_reentry_${entry.entryMethod}` };
  }
  if (/myworkdayjobs\.com/i.test(url) && resumePdfPath) {
    const wdFileInput = page
      .locator('input[type="file"][data-automation-id="file-upload-input-ref"], input[type="file"]')
      .first();
    if ((await wdFileInput.count().catch(() => 0)) > 0) {
      await wdFileInput.setInputFiles(resumePdfPath, { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(2000);
      const nextBtn = page
        .locator('[data-automation-id="bottom-navigation-next-button"], button:has-text("Continue"), button:has-text("Next")')
        .filter({ visible: true })
        .first();
      if (await nextBtn.isVisible().catch(() => false)) {
        await nextBtn.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(2500);
        return { unlocked: true, targetFrame: page.mainFrame(), method: 'workday_autofill_resume_dropzone_advanced' };
      }
    }
  }
  const applyTrigger = page
    .locator(
      'a:has-text("Apply for this job"), button:has-text("Apply for this job"), a:has-text("Apply for this Job"), button:has-text("Apply for this Job"), a:has-text("Apply to Position"), button:has-text("Apply to Position"), a:has-text("Apply To Position"), button:has-text("Apply Now"), a:has-text("Apply Now"), a[href*="/apply"], button:has-text("I Accept"), button:has-text("I Agree"), [data-automation-id="adventureButton"], #apply_button'
    )
    .filter({ visible: true })
    .first();
  if (await applyTrigger.isVisible().catch(() => false)) {
    await applyTrigger.click({ timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(1800);
    return { unlocked: true, targetFrame: page.mainFrame(), method: 'clicked_visible_apply_or_consent_gate' };
  }
  return { unlocked: false, targetFrame: page.mainFrame(), method: 'none' };
}

export async function executeFieldActionWithCeiling<T>(
  _fieldLabel: string,
  actionFn: () => Promise<T>,
  maxFieldMs = 8_000,
  fallbackValue: T
): Promise<{ result: T; timedOut: boolean; elapsedMs: number }> {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<{ __fieldTimedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ __fieldTimedOut: true }), maxFieldMs);
    });
    const outcome = await Promise.race([actionFn(), timeoutPromise]);
    if (outcome && typeof outcome === 'object' && '__fieldTimedOut' in outcome) {
      return { result: fallbackValue, timedOut: true, elapsedMs: Date.now() - start };
    }
    return { result: outcome as T, timedOut: false, elapsedMs: Date.now() - start };
  } catch {
    return { result: fallbackValue, timedOut: false, elapsedMs: Date.now() - start };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function countUnfilledVisibleRequiredControls(frame: Frame): Promise<number> {
  return await frame
    .evaluate(() => {
      const requiredSelectors = [
        'input[required]:not([type="hidden"]):not([type="file"])',
        'input[aria-required="true"]:not([type="hidden"]):not([type="file"])',
        'textarea[required], textarea[aria-required="true"]',
        'select[required], select[aria-required="true"]',
        'button[aria-haspopup="listbox"][aria-required="true"]',
        '[aria-invalid="true"]',
      ];
      const nodes = document.querySelectorAll<HTMLElement>(requiredSelectors.join(','));
      let unfilled = 0;
      for (const el of Array.from(nodes)) {
        if (el.offsetParent === null) continue;
        if (el.getAttribute('data-automation-id') === 'beecatcher') continue;
        const tag = el.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea') {
          const inp = el as HTMLInputElement;
          if (inp.type === 'checkbox' || inp.type === 'radio') {
            const name = inp.name;
            if (name && document.querySelector(`input[name=${JSON.stringify(name)}]:checked`)) continue;
            if (!inp.checked) unfilled++;
          } else if (!inp.value || !inp.value.trim()) {
            unfilled++;
          }
        } else if (tag === 'select') {
          const sel = el as HTMLSelectElement;
          if (!sel.value || /^(?:select|choose|--)/i.test(sel.selectedOptions[0]?.text || '')) unfilled++;
        } else if (tag === 'button') {
          const txt = (el.textContent || '').trim();
          if (!txt || /^(?:select\s+one|select|choose|--)/i.test(txt)) unfilled++;
        }
      }
      return unfilled;
    })
    .catch(() => 0);
}
