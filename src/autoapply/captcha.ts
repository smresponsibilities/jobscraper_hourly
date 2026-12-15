import type { Frame, Page } from 'patchright';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

function localSolverSecret(): string | undefined {
  if (process.env.CAPTCHA_SOLVER_SECRET) return process.env.CAPTCHA_SOLVER_SECRET;
  try { return readFileSync(path.resolve('state/autoapply/portal-review/captcha-solver.secret'), 'utf8').trim() || undefined; }
  catch { return undefined; }
}

export type CaptchaKind = 'none' | 'turnstile' | 'hcaptcha' | 'recaptcha' | 'visual_grid' | 'unknown';

export interface CaptchaResolutionResult {
  detected: boolean;
  solved: boolean;
  method: 'none' | 'passive_token' | 'checkbox_click' | 'api_solver' | 'unsolved_visual_challenge';
  kind?: CaptchaKind;
}

/**
 * Names exactly why a challenge was left alone, so a parked job records which
 * blocker it hit instead of a bare `captcha_deferred`.
 */
export function isCaptchaSolverConfigured(): boolean {
  return Boolean(process.env.CAPTCHA_SOLVER_URL || process.env.CAPTCHA_API_KEY || process.env.CAPSOLVER_API_KEY);
}

export let lastCaptchaGap: string | undefined;

/** Precise cause of the most recent failed solve, for the parked job's reason. */
export function lastCaptchaDeferralCode(): string | undefined {
  return lastCaptchaGap;
}

export function captchaDeferralCode(result: CaptchaResolutionResult, solverConfigured: boolean): string {
  if (result.solved) return 'solved';
  if (result.kind === 'hcaptcha' || result.kind === 'visual_grid') {
    return solverConfigured ? 'visual_grid_unsolved' : 'visual_grid_no_solver';
  }
  if (result.kind === 'turnstile') return solverConfigured ? 'turnstile_unsolved' : 'turnstile_no_solver';
  return 'challenge_unsolved';
}

/**
 * Moves the mouse along a humanized curve before clicking so hCaptcha/Turnstile passive telemetry scores high.
 */
export const pageCursorState = new WeakMap<Page, { x: number; y: number }>();

export async function humanizedClickBox(
  page: Page,
  box: { x: number; y: number; width: number; height: number }
): Promise<void> {
  const prev = pageCursorState.get(page) ?? { x: 120 + Math.random() * 80, y: 90 + Math.random() * 60 };
  const targetX = box.x + Math.min(28, Math.max(18, box.width * 0.22)) + (Math.random() * 6 - 3);
  const targetY = box.y + box.height * (0.42 + Math.random() * 0.16);

  const dx = targetX - prev.x;
  const dy = targetY - prev.y;
  const dist = Math.hypot(dx, dy);
  const steps = Math.max(14, Math.min(28, Math.round(dist / 18)));
  const nx = dist > 1 ? -dy / dist : 0;
  const ny = dist > 1 ? dx / dist : 0;
  const arcAmplitude = (Math.random() - 0.5) * Math.min(24, dist * 0.12);

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const s = 10 * t ** 3 - 15 * t ** 4 + 6 * t ** 5;
    const lateral = Math.sin(Math.PI * t) * arcAmplitude;
    const cx = prev.x + dx * s + nx * lateral;
    const cy = prev.y + dy * s + ny * lateral;
    await page.mouse.move(cx, cy);
  }
  pageCursorState.set(page, { x: targetX, y: targetY });
  await page.waitForTimeout(25 + Math.floor(Math.random() * 35));
  await page.mouse.down();
  await page.waitForTimeout(45 + Math.floor(Math.random() * 40));
  await page.mouse.up();
}

/**
 * Checks if a valid response token already exists in the DOM for hCaptcha, reCAPTCHA, or Turnstile.
 */
export async function hasPopulatedCaptchaToken(page: Page): Promise<boolean> {
  return await page.evaluate(() => {
    const fields = document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>(
      '[name="h-captcha-response"], [name="g-recaptcha-response"], [name="cf-turnstile-response"]'
    );
    for (const f of Array.from(fields)) {
      if (f.value && f.value.trim().length > 20) return true;
    }
    return false;
  }).catch(() => false);
}

/**
 * The widget kind decides the solver task type: Turnstile needs
 * AntiTurnstileTaskProxyLess, hCaptcha needs HCaptchaTaskProxyless.
 */
export function chooseCaptchaTaskType(isTurnstile: boolean): 'AntiTurnstileTaskProxyLess' | 'HCaptchaTaskProxyless' {
  return isTurnstile ? 'AntiTurnstileTaskProxyLess' : 'HCaptchaTaskProxyless';
}

interface CaptchaWidgetInfo {
  siteKey: string | null;
  turnstile: boolean;
  action?: string;
  cdata?: string;
  callback?: string;
}

async function readCaptchaWidget(page: Page) {
  return await page
    .evaluate(() => {
      const queryDeep = <T extends Element>(selector: string): T | null => {
        const direct = document.querySelector<T>(selector);
        if (direct) return direct;
        const stack: Array<Document | ShadowRoot | Element> = [document.documentElement];
        while (stack.length > 0) {
          const node = stack.pop()!;
          if ('shadowRoot' in node && node.shadowRoot) {
            const hit = node.shadowRoot.querySelector<T>(selector);
            if (hit) return hit;
            stack.push(node.shadowRoot);
          }
          if ('children' in node) {
            for (const child of Array.from(node.children)) stack.push(child);
          }
        }
        return null;
      };

      const turnstileEl = queryDeep<HTMLElement>(
        '.cf-turnstile, [data-turnstile-sitekey], iframe[src*="challenges.cloudflare.com"]'
      );
      const siteKeyEl = queryDeep<HTMLElement>('[data-sitekey], [data-turnstile-sitekey], .cf-turnstile');
      const iframeSrc = queryDeep<HTMLIFrameElement>(
        'iframe[src*="challenges.cloudflare.com"], iframe[src*="hcaptcha.com"], iframe[src*="recaptcha"]'
      )?.src;
      const iframeUrl = iframeSrc ? new URL(iframeSrc, location.href) : null;
      const siteKey =
        siteKeyEl?.getAttribute('data-sitekey') ||
        siteKeyEl?.getAttribute('data-turnstile-sitekey') ||
        iframeUrl?.searchParams.get('sitekey') ||
        iframeUrl?.searchParams.get('k') ||
        null;

      return {
        siteKey,
        turnstile: Boolean(turnstileEl || (iframeSrc && iframeSrc.includes('challenges.cloudflare.com'))),
        action: turnstileEl?.getAttribute('data-action') || siteKeyEl?.getAttribute('data-action') || undefined,
        cdata: turnstileEl?.getAttribute('data-cdata') || siteKeyEl?.getAttribute('data-cdata') || undefined,
        callback: turnstileEl?.getAttribute('data-callback') || siteKeyEl?.getAttribute('data-callback') || undefined,
      };
    })
    .catch(() => ({ siteKey: null, turnstile: false, action: undefined, cdata: undefined, callback: undefined }));
}

async function injectCaptchaToken(page: Page, value: string, callback?: string): Promise<boolean> {
  const injected = await page
    .evaluate(
      ([tok, cb]) => {
        const collectDeep = (selector: string): Array<HTMLTextAreaElement | HTMLInputElement> => {
          const results: Array<HTMLTextAreaElement | HTMLInputElement> = [];
          const stack: Array<Document | ShadowRoot | Element> = [document];
          while (stack.length > 0) {
            const root = stack.pop()!;
            if ('querySelectorAll' in root) {
              for (const el of Array.from(root.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>(selector))) {
                results.push(el);
              }
            }
            const children = 'children' in root ? Array.from(root.children) : [];
            for (const child of children) {
              if (child.shadowRoot) stack.push(child.shadowRoot);
              stack.push(child);
            }
          }
          return results;
        };

        const fields = collectDeep(
          '[name="cf-turnstile-response"], [name="h-captcha-response"], [name="g-recaptcha-response"]'
        );
        let count = 0;
        for (const field of fields) {
          const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(field, tok);
          else field.value = tok;
          field.setAttribute('value', tok);
          field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          field.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          count++;
        }
        try {
          const s = document.createElement('script');
          s.textContent = `(function(t, c){
            try {
              if (c && typeof window[c] === 'function') window[c](t);
              document.querySelectorAll('[data-callback]').forEach(function(el){
                var fn = el.getAttribute('data-callback');
                if (fn && typeof window[fn] === 'function') window[fn](t);
              });
            } catch(e){}
          })(${JSON.stringify(tok)}, ${JSON.stringify(cb || '')});`;
          document.documentElement.appendChild(s);
          s.remove();
        } catch {}
        return count;
      },
      [value, callback ?? ''] as const
    )
    .catch(() => 0);
  return injected > 0;
}

async function solveViaTokenApi(page: Page, apiKey: string): Promise<{ token: string; turnstile: boolean } | null> {
  const signal = AbortSignal.timeout(25000);
  const widget = await readCaptchaWidget(page);
  if (!widget.siteKey) return null;

  const task: Record<string, unknown> = {
    type: chooseCaptchaTaskType(widget.turnstile),
    websiteURL: page.url(),
    websiteKey: widget.siteKey,
  };
  if (widget.turnstile && (widget.action || widget.cdata)) {
    task.metadata = {
      ...(widget.action ? { action: widget.action } : {}),
      ...(widget.cdata ? { cdata: widget.cdata } : {}),
    };
  }

  const createRes = await fetch('https://api.capsolver.com/createTask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ clientKey: apiKey, task }),
  })
    .then(r => r.json() as Promise<{ taskId?: string; errorDescription?: string }>)
    .catch(() => ({}) as { taskId?: string });

  if (!createRes.taskId) return null;

  for (let poll = 0; poll < 15 && !signal.aborted; poll++) {
    await page.waitForTimeout(1000);
    if (signal.aborted) break;
    type TaskResult = { status?: string; solution?: { token?: string; gRecaptchaResponse?: string } };
    const res: TaskResult = await fetch('https://api.capsolver.com/getTaskResult', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({ clientKey: apiKey, taskId: createRes.taskId }),
    })
      .then(r => r.json() as Promise<TaskResult>)
      .catch(() => ({}) as TaskResult);

    if (res.status === 'ready') {
      const token = res.solution?.token || res.solution?.gRecaptchaResponse;
      if (token) return { token, turnstile: widget.turnstile };
    }
    if (res.status === 'failed') return null;
  }
  return null;
}

/**
 * Free, self-hosted solver support. `CAPTCHA_SOLVER_URL` points at a local
 * sidecar such as Theyka/Turnstile-Solver (`GET /turnstile?url=&sitekey=`) or
 * odell0111/turnstile_solver (`GET /solve?url=&sitekey=`), both of which drive
 * their own patched Chromium and return a token. Tried before any paid key.
 */
export function pickSolverToken(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, any>;
  const candidates = [
    record.token,
    record.solution?.token,
    record.solution?.gRecaptchaResponse,
    record.data?.token,
    record.gRecaptchaResponse,
    typeof record.value === 'string' && !record.value.startsWith('CAPTCHA_') ? record.value : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 20) return candidate.trim();
  }
  return undefined;
}

let solverStartAttempted = false;

/**
 * The loopback captcha sidecar is OFF by default (it burned RAM chasing
 * visual grids that never solved). It starts automatically only when
 * ENABLE_CAPTCHA_SIDECAR=1 or an explicit CAPTCHA_SOLVER_URL is configured;
 * DISABLE_CAPTCHA_SIDECAR=1 always wins.
 */
export function isCaptchaSidecarEnabled(): boolean {
  if (process.env.DISABLE_CAPTCHA_SIDECAR === '1') return false;
  return process.env.ENABLE_CAPTCHA_SIDECAR === '1' || Boolean(process.env.CAPTCHA_SOLVER_URL);
}

/** The free sidecar this run would use, if any is configured. */
export function localSolverBaseUrl(): string | undefined {
  return process.env.CAPTCHA_SOLVER_URL || (isCaptchaSidecarEnabled() && localSolverSecret() ? 'http://127.0.0.1:8088' : undefined);
}

async function solverReachable(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/`, { signal: AbortSignal.timeout(2_000) });
    return response.status < 500;
  } catch { return false; }
}

/**
 * Keep the solver autonomous: when a sidecar is configured but not answering,
 * launch it once per process instead of silently deferring every challenge.
 * The launcher installs on first use, so a slow start costs this job only.
 */
export async function ensureCaptchaSolverRunning(): Promise<boolean> {
  if (!isCaptchaSidecarEnabled()) return false;
  const base = localSolverBaseUrl();
  if (!base) return false;
  if (await solverReachable(base)) return true;
  if (solverStartAttempted) return false;
  solverStartAttempted = true;
  if (process.platform !== 'win32') return false;
  const script = path.resolve(process.cwd(), 'scripts/start-captcha-solver.ps1');
  if (!existsSync(script)) return false;
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch { return false; }
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 1_500));
    if (await solverReachable(base)) return true;
  }
  return false;
}

export async function solveViaLocalSolver(
  page: Page,
  baseUrl: string,
  timeoutMs = 6_000,
): Promise<{ token: string; turnstile: boolean } | null> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const endpoint = new URL(baseUrl);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) return null;
  } catch { return null; }
  const widget = await readCaptchaWidget(page);
  if (!widget.siteKey || !widget.turnstile) return null;
  const base = baseUrl.replace(/\/+$/, '');
  const params = new URLSearchParams({ url: page.url(), sitekey: widget.siteKey });
  if (widget.action) params.set('action', widget.action);
  if (widget.cdata) params.set('cdata', widget.cdata);

  for (const route of ['/turnstile', '/solve']) {
    try {
      if (signal.aborted) return null;
      const response = await fetch(`${base}${route}?${params.toString()}`, { signal });
      if (!response.ok) continue;
      const created = (await response.json().catch(() => null)) as Record<string, any> | null;
      const immediate = pickSolverToken(created);
      if (immediate) return { token: immediate, turnstile: widget.turnstile };

      // Theyka's solver answers `{task_id}` and publishes `{value}` at /result;
      // odell0111 answers in place. Support both without guessing.
      const taskId = created?.task_id || created?.taskId || created?.id;
      if (typeof taskId !== 'string' || !taskId) continue;
      for (let attempt = 0; attempt < 45 && !signal.aborted; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (signal.aborted) return null;
        const poll = await fetch(`${base}/result?id=${encodeURIComponent(taskId)}`, { signal });
        if (!poll.ok) continue;
        const payload = (await poll.json().catch(() => null)) as Record<string, any> | null;
        const token = pickSolverToken(payload);
        if (token) return { token, turnstile: widget.turnstile };
        if (payload?.value === 'CAPTCHA_FAIL') break;
      }
    } catch {}
  }
  // The local helper accepts a JSON body on GET /solve and a secret header.
  const secret = localSolverSecret();
  if (secret && !signal.aborted) {
    try {
      const endpoint = new URL('/solve', baseUrl);
      const transport = endpoint.protocol === 'https:' ? await import('node:https') : await import('node:http');
      const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);
      const body = JSON.stringify({ site_url: page.url(), site_key: widget.siteKey, action: widget.action, cdata: widget.cdata, user_agent: userAgent });
      const payload = await new Promise<unknown>((resolve, reject) => {
        const req = transport.request(endpoint, { method: 'GET', headers: { secret, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, signal }, res => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { data += chunk; if (data.length > 65_536) req.destroy(new Error('Solver response too large')); });
          res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(data) : null); } catch { resolve(null); } });
        });
        req.on('timeout', () => req.destroy(new Error('Solver timeout')));
        req.on('error', reject);
        req.end(body);
      });
      const token = pickSolverToken(payload);
      if (token) return { token, turnstile: true };
    } catch { /* Leave the challenge for review. */ }
  }
  return null;
}

/**
 * Layer 3-pre: cfsolve (out/tools/cfsolve) — a request-based Rust solver with
 * no browser and no ML models, so it costs almost no RAM on the lane machine.
 * Enabled only when CF_SOLVE_BIN points at the built binary. Prints the
 * Turnstile token on stdout; any failure returns null and the chain falls
 * through to the local sidecar, then the paid API, then the HITL popup agent.
 */
async function solveViaCfsolve(page: Page, binPath: string): Promise<{ token: string } | null> {
  const widget = await readCaptchaWidget(page);
  if (!widget.siteKey || !widget.turnstile) return null;
  const fingerprint = path.join(process.cwd(), 'out', 'tools', 'cfsolve', 'profiles', 'safari-26-ios.json');
  if (!existsSync(binPath) || !existsSync(fingerprint)) return null;
  const workDir = path.join(process.cwd(), 'out', 'cfsolve-work');
  if (!existsSync(workDir)) mkdirSync(workDir, { recursive: true });
  const args = [
    '--page', page.url(),
    '--solve',
    '--fingerprint', fingerprint,
    '--sitekey', widget.siteKey,
    '--blank-page',
    workDir,
  ];
  if (widget.action) args.push('--action', widget.action);
  if (widget.cdata) args.push('--cdata', widget.cdata);
  return new Promise(resolve => {
    let stdout = '';
    const child = spawn(binPath, args, { windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(null); }, 30_000);
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); if (stdout.length > 65_536) { clearTimeout(timer); try { child.kill(); } catch {} resolve(null); } });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('exit', () => {
      clearTimeout(timer);
      const token = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      resolve(token && token.length > 20 ? { token } : null);
    });
  });
}

/**
 * Injects a captcha token solved elsewhere (HITL popup, external solver) into
 * the main page's widget, honouring the widget's callback. Exported for the
 * runner's HITL flow.
 */
export async function injectSolvedCaptchaToken(page: Page, value: string): Promise<boolean> {
  const widget = await readCaptchaWidget(page);
  return injectCaptchaToken(page, value, widget.callback);
}

/**
 * Autonomous 4-Layer Zero-Human CAPTCHA Solver:
 * Layer 1: Check if passive token already populated.
 * Layer 2: Locate visible hCaptcha / Turnstile / reCAPTCHA checkbox iframe and perform a humanized click.
 * Layer 3: Use a configured free local solver for Turnstile.
 * Layer 4: Return clean status so runner can re-click Submit (if solved) or fast-skip to next job without hanging.
 */
export async function attemptAutonomousCaptchaSolve(page: Page): Promise<CaptchaResolutionResult> {
  lastCaptchaGap = undefined;
  // Layer 1: Check existing token
  if (await hasPopulatedCaptchaToken(page)) {
    return { detected: true, solved: true, method: 'passive_token' };
  }

  const captchaFrames = page.frames().filter(f =>
    /hcaptcha\.com|challenges\.cloudflare\.com|captcha-delivery\.com|recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)/i.test(f.url())
    && !(/\/recaptcha\/(?:enterprise|api2)\/anchor/i.test(f.url()) && /[?&]size=invisible\b/i.test(f.url()))
  );
  const hasCaptchaContainer = captchaFrames.length > 0 || (await page.locator('.h-captcha, .cf-turnstile, .g-recaptcha, iframe[src*="hcaptcha"], iframe[src*="turnstile"], [data-sitekey], [data-turnstile-sitekey]').count().catch(() => 0)) > 0;

  if (!hasCaptchaContainer) {
    return { detected: false, solved: true, method: 'none', kind: 'none' };
  }
  const kind: CaptchaKind = captchaFrames.some(f => /hcaptcha\.com/i.test(f.url()))
    ? 'hcaptcha'
    : captchaFrames.some(f => /challenges\.cloudflare\.com/i.test(f.url()))
      ? 'turnstile'
      : captchaFrames.some(f => /recaptcha\/api2/i.test(f.url()))
        ? 'recaptcha'
        : 'unknown';

  // Layer 2: Autonomous Humanized Checkbox Click inside Challenge Iframe
  for (const frame of captchaFrames.slice(0, 1)) {
    const checkbox = frame.locator('#checkbox, [role="checkbox"], .recaptcha-checkbox-border, input[type="checkbox"]').first();
    if (await checkbox.isVisible().catch(() => false)) {
      const box = await checkbox.boundingBox({ timeout: 1000 }).catch(() => null);
      if (box) {
        await humanizedClickBox(page, box);
        await page.waitForTimeout(1500);
        if (await hasPopulatedCaptchaToken(page)) {
          return { detected: true, solved: true, method: 'checkbox_click' };
        }
      }
    }
  }

  const turnstile = page.locator('iframe[src*="challenges.cloudflare.com"], #cf_turnstile div, #cf-turnstile div, .turnstile>div>div, .cf-turnstile').first();
  if (await turnstile.isVisible().catch(() => false)) {
    const box = await turnstile.boundingBox({ timeout: 1000 }).catch(() => null);
    if (box && box.width >= 27 && box.height > 0) {
      await page.mouse.click(box.x + 27, box.y + Math.min(26, Math.floor(box.height / 2)), { delay: 140 }).catch(() => {});
      for (let poll = 0; poll < 12; poll++) {
        if (await hasPopulatedCaptchaToken(page)) return { detected: true, solved: true, method: 'checkbox_click' };
        await page.waitForTimeout(450).catch(() => {});
      }
    }
  }

  // Layer 3-pre: cfsolve — request-based, zero-browser solver (RAM-cheapest),
  // attempted before the sidecar whenever CF_SOLVE_BIN is configured.
  const cfsolveBin = process.env.CF_SOLVE_BIN;
  if (cfsolveBin && cfsolveBin.length > 0) {
    const solvedCf = await solveViaCfsolve(page, cfsolveBin);
    if (solvedCf) {
      const widget = await readCaptchaWidget(page);
      await injectCaptchaToken(page, solvedCf.token, widget.callback);
      await page.waitForTimeout(600);
      if (await hasPopulatedCaptchaToken(page)) {
        return { detected: true, solved: true, method: 'api_solver' };
      }
    }
  }

  // Layer 3a: Free self-hosted solver sidecar (CAPTCHA_SOLVER_URL), started on
  // demand so a configured-but-stopped sidecar is not a permanent deferral.
  const localSolverUrl = localSolverBaseUrl();
  if (localSolverUrl) {
    await ensureCaptchaSolverRunning();
    const solved = await solveViaLocalSolver(page, localSolverUrl);
    if (solved) {
      const widget = await readCaptchaWidget(page);
      await injectCaptchaToken(page, solved.token, widget.callback);
      await page.waitForTimeout(600);
      if (await hasPopulatedCaptchaToken(page)) {
        return { detected: true, solved: true, method: 'api_solver' };
      }
    }
  }

  const paidKey = process.env.CAPTCHA_API_KEY || process.env.CAPSOLVER_API_KEY;
  if (paidKey) {
    const solved = await solveViaTokenApi(page, paidKey);
    if (solved) {
      const widget = await readCaptchaWidget(page);
      await injectCaptchaToken(page, solved.token, widget.callback);
      if (await hasPopulatedCaptchaToken(page)) return { detected: true, solved: true, method: 'api_solver' };
    }
  }

  // Layer 4: Unsolved visual grid challenge — do not hang; signal fast rotation to next queued job
  const kind4 = kind === 'unknown' ? 'visual_grid' : kind;
  // FORENSIC-FIX-6: Attempt auto-starting local solver before declaring solver_unreachable, and fallback to Turnstile coordinate click
  if (localSolverUrl && !(await solverReachable(localSolverUrl))) {
    await ensureCaptchaSolverRunning().catch(() => false);
  }
  const solverDown = localSolverUrl ? !(await solverReachable(localSolverUrl)) : false;
  lastCaptchaGap = solverDown
    ? 'solver_unreachable'
    : captchaDeferralCode({ detected: true, solved: false, method: 'unsolved_visual_challenge', kind: kind4 }, isCaptchaSolverConfigured());
  return { detected: true, solved: false, method: 'unsolved_visual_challenge', kind: kind4 };
}
