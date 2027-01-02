import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImapFlow } from 'imapflow';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const ENV_PATH = path.join(ROOT_DIR, '.env');
export const USED_OTP_CODES_FILE = path.join(ROOT_DIR, 'state', 'autoapply', 'portal-review', 'used-otp-codes.json');
const IMAP_LOCK_FILE = path.join(ROOT_DIR, 'state', 'autoapply', 'portal-review', '.imap-poll.lock');

export const COMMON_8_LETTER_WORDS = /^(?:security|position|software|engineer|location|linkedin|question|required|optional|uploaded|attached|personal|graduate|bachelor|internal|external|complete|continue|verified|customer|platform|database|frontend|template|document|response|received|applying|greenhouse|dharmesh|mahajan|bengaluru|password|company|candidate|submit|reviewing)$/i;

let _inProcLock = Promise.resolve();

/**
 * Load missing environment variables from the workspace .env file into process.env
 * without overwriting already exported values or logging secrets.
 */
export function loadDotEnv(envPath = ENV_PATH) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export function getImapConfig() {
  loadDotEnv();
  const host = process.env.IMAP_HOST || 'imap.gmail.com';
  const port = Number(process.env.IMAP_PORT || 993);
  const user = process.env.IMAP_USER || process.env.AUTOAPPLY_EMAIL || process.env.EMAIL_USER || '';
  const pass = process.env.IMAP_PASSWORD || process.env.IMAP_PASS || process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS || '';
  return {
    configured: Boolean(host && port && user && pass),
    host,
    port,
    user,
    pass,
  };
}

export function loadConsumedOtpCodes(filePath = USED_OTP_CODES_FILE) {
  const set = new Set();
  try {
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(data)) {
        for (const item of data) {
          if (typeof item === 'string' && item.trim()) {
            set.add(item.trim());
          }
        }
      }
    }
  } catch {}
  return set;
}

export function recordConsumedOtpCode(code, filePath = USED_OTP_CODES_FILE) {
  const clean = String(code || '').trim();
  if (!clean) return;
  const set = loadConsumedOtpCodes(filePath);
  set.add(clean);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(Array.from(set).slice(-80), null, 2), 'utf8');
  } catch {}
}

/**
 * Decode RFC-2045 Quoted-Printable MIME soft line breaks and hex bytes.
 */
export function decodeQuotedPrintableMime(raw) {
  if (!raw) return '';
  const withoutSoftBreaks = String(raw).replace(/=(?:\r\n|\r|\n)/g, '');
  const decoded = withoutSoftBreaks.replace(/(?:=[0-9A-F]{2})+/g, (match) => {
    try {
      const bytes = [];
      for (let i = 0; i < match.length; i += 3) {
        bytes.push(parseInt(match.slice(i + 1, i + 3), 16));
      }
      return Buffer.from(bytes).toString('utf8');
    } catch {
      return match;
    }
  });
  return decoded.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&');
}

/**
 * Extract a Greenhouse 6-to-8 char verification code from decoded MIME content.
 */
export function extractSecurityOtpFromMime(decoded) {
  const cleanDecoded = String(decoded || '').replace(/&nbsp;/gi, ' ');

  const tagMatches = [
    ...cleanDecoded.matchAll(
      /<(?:h1|h2|h3|h4|strong|b|code|td|p|div|span)[^>]*>\s*([A-Za-z0-9]{6,8})\s*<\/(?:h1|h2|h3|h4|strong|b|code|td|p|div|span)>/gi
    ),
  ];
  for (const m of tagMatches) {
    const cand = m[1].trim();
    if (!COMMON_8_LETTER_WORDS.test(cand) && (/\d/.test(cand) || (/[a-z]/.test(cand) && /[A-Z]/.test(cand)))) {
      return cand;
    }
  }

  const bodyWithoutHtml = cleanDecoded
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');

  const phraseMatch =
    bodyWithoutHtml.match(/(?:application form|paste this[^:]{0,40}|security code[^:]{0,40}|verification code[^:]{0,40}|code is)[:\s]+([A-Za-z0-9]{6,8})\b/i) ||
    bodyWithoutHtml.match(/\b([0-9]{6,8})\b/);

  if (phraseMatch?.[1] && !COMMON_8_LETTER_WORDS.test(phraseMatch[1])) {
    return phraseMatch[1].trim();
  }
  return undefined;
}

async function withCrossProcessImapLock(fn, lockFile = IMAP_LOCK_FILE) {
  const run = async () => {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const deadline = Date.now() + 25_000;
    let fd = null;
    while (Date.now() < deadline) {
      try {
        fd = fs.openSync(lockFile, 'wx');
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
        break;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          try {
            const st = fs.statSync(lockFile);
            if (Date.now() - st.mtimeMs > 45_000) {
              fs.unlinkSync(lockFile);
              continue;
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        break;
      }
    }
    try {
      return await fn();
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
        try { fs.unlinkSync(lockFile); } catch {}
      }
    }
  };
  const next = _inProcLock.then(run, run);
  _inProcLock = next.catch(() => {});
  return next;
}

/**
 * Poll IMAP INBOX for a fresh unconsumed Greenhouse verification code.
 */
export async function pollGreenhouseOtp({ companyHint = '', sinceMs = Date.now() - 120_000, maxWaitMs = 28_000, markConsumed = true } = {}) {
  const cfg = getImapConfig();
  if (!cfg.configured) {
    return { found: false, reason: 'IMAP_NOT_CONFIGURED' };
  }

  const deadline = Date.now() + maxWaitMs;
  const minEpoch = sinceMs - 10_000;

  while (Date.now() < deadline) {
    const result = await withCrossProcessImapLock(async () => {
      const consumed = loadConsumedOtpCodes();
      const client = new ImapFlow({
        host: cfg.host,
        port: cfg.port,
        secure: true,
        auth: { user: cfg.user, pass: cfg.pass },
        logger: false,
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 30_000,
      });
      client.on('error', () => {});

      try {
        await client.connect();
        const lock = await client.getMailboxLock('INBOX');
        try {
          const total = client.mailbox ? client.mailbox.exists : 0;
          if (total <= 0) return null;

          const searchSince = new Date(Date.now() - 20 * 60 * 1000);
          let uids = [];
          try {
            const res = await client.search({ since: searchSince }, { uid: true });
            if (Array.isArray(res)) uids = res;
          } catch {}

          const messages = [];
          if (uids.length > 0) {
            for (const uid of uids.slice(-15).reverse()) {
              try {
                const msg = await client.fetchOne(String(uid), { envelope: true, source: true }, { uid: true });
                if (!msg) continue;
                const dt = msg.envelope?.date ? new Date(msg.envelope.date) : new Date();
                if (dt.getTime() < minEpoch) continue;
                messages.push({
                  date: dt,
                  subject: String(msg.envelope?.subject || ''),
                  sourceText: msg.source ? msg.source.toString('utf8') : '',
                });
              } catch {}
            }
          } else {
            const startSeq = Math.max(1, total - 12);
            for await (const msg of client.fetch(`${startSeq}:*`, { envelope: true, source: true })) {
              const dt = msg.envelope?.date ? new Date(msg.envelope.date) : new Date();
              if (dt.getTime() < minEpoch) continue;
              messages.push({
                date: dt,
                subject: String(msg.envelope?.subject || ''),
                sourceText: msg.source ? msg.source.toString('utf8') : '',
              });
            }
          }

          const hint = String(companyHint || '').trim().toLowerCase();
          messages.sort((a, b) => {
            if (hint) {
              const am = a.subject.toLowerCase().includes(hint) || a.sourceText.toLowerCase().includes(hint);
              const bm = b.subject.toLowerCase().includes(hint) || b.sourceText.toLowerCase().includes(hint);
              if (am && !bm) return -1;
              if (!am && bm) return 1;
            }
            return b.date.getTime() - a.date.getTime();
          });

          for (const m of messages) {
            if (!/verify|verification|security code|confirmation|confirm your email|greenhouse|one-time|passcode/i.test(`${m.subject} ${m.sourceText.slice(0, 2000)}`)) {
              continue;
            }
            const decoded = decodeQuotedPrintableMime(m.sourceText);
            const otpCode = extractSecurityOtpFromMime(decoded);
            if (!otpCode || consumed.has(otpCode)) continue;
            if (markConsumed) recordConsumedOtpCode(otpCode);
            return { found: true, otpCode, subject: m.subject };
          }
        } finally {
          lock.release();
        }
      } catch {
        return null;
      } finally {
        await client.logout().catch(() => {
          try { client.close(); } catch {}
        });
      }
      return null;
    });

    if (result?.found) return result;
    if (Date.now() + 3500 < deadline) {
      await new Promise((r) => setTimeout(r, 3500));
    } else {
      break;
    }
  }

  return { found: false, reason: 'OTP_TIMEOUT' };
}

/**
 * Extract Workday verification activation URL or OTP code from decoded MIME content.
 */
export function extractWorkdayVerificationFromMime(decoded) {
  const clean = String(decoded || '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&');
  const urlMatches = [...clean.matchAll(/https?:\/\/[^\s"'<>]+\.myworkday(?:jobs|site)\.com\/[^\s"'<>]+/gi)]
    .map((m) => m[0].replace(/[),.]+$/, ''));
  const activationUrl = urlMatches.find((u) => /activate|verify|confirm|token=|email/i.test(u) && !/\.(?:png|jpg|svg|css|js|ico)\b/i.test(u)) || null;
  const otpCode = extractSecurityOtpFromMime(clean) || null;
  return { activationUrl, otpCode };
}

/**
 * Poll IMAP INBOX for a fresh unconsumed Workday verification link or OTP code.
 */
export async function pollWorkdayVerificationEmail({ hostHint = '', sinceMs = Date.now() - 180_000, maxWaitMs = 28_000, markConsumed = true } = {}) {
  const cfg = getImapConfig();
  if (!cfg.configured) {
    return { found: false, reason: 'IMAP_NOT_CONFIGURED' };
  }
  const tenantSlug = String(hostHint || '').split('.')[0].toLowerCase();
  const deadline = Date.now() + maxWaitMs;
  const minEpoch = sinceMs - 10_000;

  while (Date.now() < deadline) {
    const result = await withCrossProcessImapLock(async () => {
      const consumed = loadConsumedOtpCodes();
      const client = new ImapFlow({
        host: cfg.host,
        port: cfg.port,
        secure: true,
        auth: { user: cfg.user, pass: cfg.pass },
        logger: false,
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 30_000,
      });
      client.on('error', () => {});
      try {
        await client.connect();
        const lock = await client.getMailboxLock('INBOX');
        try {
          const total = client.mailbox ? client.mailbox.exists : 0;
          if (total <= 0) return null;
          const resUids = await client.search({ since: new Date(Date.now() - 20 * 60 * 1000) }, { uid: true }).catch(() => []);
          const uids = Array.isArray(resUids) ? resUids : [];
          const messages = [];
          for (const uid of uids.slice(-15).reverse()) {
            try {
              const msg = await client.fetchOne(String(uid), { envelope: true, source: true }, { uid: true });
              if (!msg) continue;
              const dt = msg.envelope?.date ? new Date(msg.envelope.date) : new Date();
              if (dt.getTime() < minEpoch) continue;
              messages.push({
                date: dt,
                subject: String(msg.envelope?.subject || ''),
                sourceText: msg.source ? msg.source.toString('utf8') : '',
              });
            } catch {}
          }
          messages.sort((a, b) => b.date.getTime() - a.date.getTime());
          for (const m of messages) {
            const hay = `${m.subject} ${m.sourceText.slice(0, 3000)}`.toLowerCase();
            if (!/workday|verify|activate|one-time|passcode|verification code/i.test(hay)) continue;
            if (tenantSlug && !hay.includes(tenantSlug) && !/workday/.test(hay)) continue;
            const decoded = decodeQuotedPrintableMime(m.sourceText);
            const { activationUrl, otpCode } = extractWorkdayVerificationFromMime(decoded);
            const key = activationUrl || otpCode;
            if (!key || consumed.has(key)) continue;
            if (markConsumed) recordConsumedOtpCode(key);
            return { found: true, activationUrl, otpCode, subject: m.subject };
          }
        } finally {
          lock.release();
        }
      } catch {
        return null;
      } finally {
        await client.logout().catch(() => { try { client.close(); } catch {} });
      }
      return null;
    });
    if (result?.found) return result;
    if (Date.now() + 3500 < deadline) await new Promise((r) => setTimeout(r, 3500));
    else break;
  }
  return { found: false, reason: 'WORKDAY_VERIFICATION_TIMEOUT' };
}

/**
 * Populate Greenhouse split security-input-0..7 or single security code box via CDP
 * across top document and same-origin iframes, returning fresh Submit button coords if present.
 */
export async function injectGreenhouseSecurityOtp(cdp, otpCode) {
  const clean = String(otpCode || '').trim();
  if (!clean) return { ok: false, reason: 'EMPTY_OTP' };

  const res = await cdp.evalJs(`(() => {
    const otp = ${JSON.stringify(clean)};
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    const setBox = (box, val) => {
      try { box.focus(); } catch {}
      try { box._valueTracker && box._valueTracker.setValue('__prev__'); } catch {}
      if (nativeSetter) nativeSetter.call(box, val);
      else box.value = val;
      box.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      box.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    };

    const runInDoc = (doc, offsetX = 0, offsetY = 0) => {
      const splitBoxes = [...doc.querySelectorAll(
        'input[id^="security-input-"], input[id^="security-code-"], .security-code-input input, fieldset input[maxlength="1"], #security-code input'
      )].filter((el) => el.offsetParent !== null);

      let filledMode = null;
      if (splitBoxes.length >= 4) {
        const chars = otp.split('');
        splitBoxes.forEach((box, idx) => setBox(box, chars[idx] ?? ''));
        try {
          const dt = new DataTransfer();
          dt.setData('text/plain', otp);
          splitBoxes[0]?.dispatchEvent(new ClipboardEvent('paste', {
            clipboardData: dt, bubbles: true, cancelable: true, composed: true,
          }));
        } catch {}
        filledMode = 'split:' + splitBoxes.length;
      } else {
        const single = doc.querySelector(
          '#security-code, input#security-code, input[name*="security_code" i], input[id*="security_code" i], input[id*="security-code" i], input[placeholder*="security code" i]'
        );
        if (single && single.offsetParent !== null) {
          setBox(single, otp);
          filledMode = 'single';
        }
      }

      if (filledMode) {
        const btns = [...doc.querySelectorAll('button, input[type="submit"], [role="button"]')].filter((b) => b.offsetParent !== null && !b.disabled);
        const sub = btns.find((b) => /^(submit application|submit|verify|continue)$/i.test(String(b.innerText || b.value || '').trim())) ||
          btns.find((b) => /submit|verify/i.test(String(b.innerText || b.value || '')));
        let submitPt = null;
        if (sub) {
          sub.scrollIntoView({ behavior: 'auto', block: 'center' });
          const r = sub.getBoundingClientRect();
          submitPt = { cx: Math.round(offsetX + r.left + r.width / 2), cy: Math.round(offsetY + r.top + r.height / 2) };
        }
        return { ok: true, mode: filledMode, submitPt };
      }

      for (const fr of doc.querySelectorAll('iframe')) {
        try {
          const d = fr.contentDocument;
          if (!d) continue;
          const frRect = fr.getBoundingClientRect();
          const nested = runInDoc(d, offsetX + frRect.left, offsetY + frRect.top);
          if (nested?.ok) return nested;
        } catch {}
      }
      return null;
    };

    return JSON.stringify(runInDoc(document, 0, 0) || { ok: false, reason: 'NO_OTP_INPUT_FOUND' });
  })()`, { timeout: 6000 }).catch(() => null);

  try {
    return typeof res === 'string' ? JSON.parse(res) : (res || { ok: false, reason: 'EVAL_FAILED' });
  } catch {
    return { ok: false, reason: 'PARSE_FAILED' };
  }
}
