import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { closeTab, connectCdp, DEFAULT_CDP_PORT, ensureAnchorAndCloseTab, navigateTab, openTab, waitForPageReady } from './lib/cdp.mjs';
import { formatBlindReport, inspectTab } from './cu-inspect.mjs';
import { fillTab } from './cu-fill.mjs';
import { cleanupQueue, cleanupScratchFiles, cleanupTabs, recoverVerifiedLiveGhOtpRows } from './cu-cleanup.mjs';
import { buildQaDocumentation } from '../scripts/document-qa.mjs';
import { getImapConfig } from './lib/gh-otp.mjs';
import { captureAndRecordConfirmation } from './record-manual-confirm.mjs';
import { runSmartRecruitersOneClick } from './lib/sr-oneclick.mjs';
import { fetchAtsPostingMetadata, loadCandidate, parseAtsUrl, REPO_ROOT } from './lib/value-finder.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DB_PATH = path.join(REPO_ROOT, 'state/autoapply/portal-review/queue.sqlite');
const PARKED_PATH = path.join(__dirname, 'parked-manual-rows.txt');
const ATTEMPTS_PATH = path.join(__dirname, 'cu-batch-attempts.json');

const ATS_PRIORITY = { greenhouse: 0, lever: 1, ashby: 2, breezy: 3, smartrecruiters: 4, teamtailor: 5, recruitee: 5, workable: 5, icims: 6 };
const INDIA_LOC_RE = /\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|delhi(?:\s*[-/,]?\s*ncr)?|noida|gurgaon|gurugram|chennai|kolkata)\b/i;
const GLOBAL_REMOTE_RE = /\b(worldwide|anywhere|global)\b/i;
const US_STATE_SUFFIX_RE = /(?:,|\s)(?:AL|AK|AZ|AR|CA|CO|CT|DC|DE|FL|GA|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VA|VT|WA|WI|WV|WY)\b/;
const FOREIGN_UPPER_TOKEN_RE = /\b(?:US|UK|GB|EU|CET|CEST|EET|ET|EST|PST|MST|CST|EDT|PDT|CDT|MDT|EMEA|LATAM|APJ|AMER|NAMER|NORAM)\b|\bU\.S\.(?=\s|$|[),:/-])/;
const ISO_FOREIGN_SUFFIX_RE = /(?:,\s*(?:gb|uk|de|fr|nl|au|sg|ie|es|it|se|no|dk|fi|pl|cz|pt|ch|at|be|jp|kr|ph|my|id|vn|br|mx|ar|cl|co|ua|il|za|eg|tr|ro|bg|hu|lt|lv|ee|hr|si|sk|gr))(?=\s|$|,)/i;
const FOREIGN_LOCKED_RE = /\b(?:united states|u\.s\.|usa|us|canada|canadian|mississauga|toronto|vancouver|ontario|montreal|ottawa|calgary|edmonton|winnipeg|halifax|uk|united kingdom|london|europe|european|emea|latam|americas|south america|north america|latin america|america|north\s+central(?:\s+region)?|south\s+central(?:\s+region)?|mid[- ]?atlantic|new\s+england|pacific\s+northwest|tri[- ]state|estonia|slovenia|latvia|croatia|hungary|slovakia|poland|germany|singapore|ksa|saudi|uae|australia|san mateo|east bay|el cerrito|midwest|east coast|massachusetts|california|bucharest|romania|vilnius|kaunas|lithuania|paris|france|québec|quebec|spain|españa|italy|italian|bologna|milan|milano|rome|roma|turin|naples|florence|venice|belgium|brussels|senegal|dakar|costa rica|sofia|bulgaria|warsaw|lisbon|porto|braga|aveiro|portugal|luxembourg|tallinn|riga|krakow|wroclaw|gdansk|brno|zagreb|ljubljana|madrid|barcelona|berlin|munich|amsterdam|netherlands|stockholm|sweden|copenhagen|denmark|dublin|ireland|mexico|brazil|são paulo|sao paulo|buenos aires|argentina|santiago|chile|bogotá|bogota|colombia|lima|peru|helsinki|finland|oslo|norway|prague|czech|budapest|hungary|vienna|austria|zurich|switzerland|tel aviv|israel|dubai|abu dhabi|qatar|doha|egypt|cairo|nigeria|lagos|kenya|nairobi|south africa|cape town|philippines|manila|vietnam|ho chi minh|thailand|bangkok|malaysia|kuala lumpur|indonesia|jakarta|pakistan|karachi|lahore|bangladesh|dhaka|sri lanka|colombo|nepal|kathmandu|alabama|alaska|arizona|arkansas|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new york|new york city|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming|palo alto|mountain view|san francisco|boston|seattle|austin|chicago|denver|atlanta|miami|dallas|philadelphia|sacramento)(?![a-z])/i;
const SENIOR_TITLE_RE = /\b(?:senior|sr\.?|staff|principal|lead|leader|leadership|tech\s+lead|team\s+lead|engineering\s+manager|manager|director|vice\s+president|\bvp\b|head\s+of|chief|cto|cio|ciso|architect|distinguished|fellow|sde\s*(?:iii|3|iv|4)|engineer\s*(?:iii|3|iv|4|v|5)|analyst\s*(?:iii|3|iv|4)|iii|iv|level\s*[45678]|expert|advisor)\b/i;
const JUNIOR_OVERRIDE_RE = /\b(?:intern|internship|apprentice|apprenticeship|new\s+grad|graduate|fresher|trainee|entry[\s-]*level|junior|jr\.?|associate)\b/i;
const TIER1_QUANT_MAANG_RE = /\b(?:point72|squarepoint|imc(?:\s+trading)?|aqr|qube(?:\s+research)?|worldquant|jump\s+trading|jumptrading|hudson\s+river\s+trading|wehrtyou|hrttalentcommunity|akuna(?:\s+capital)?|tower\s+research|jane\s+street|janestreet|drw|five\s+rings|fiverings|xtx\s+markets|citadel|two\s+sigma|twosigma|d\.?\s*e\.?\s*shaw|millennium|balyasny|optiver|radix|susquehanna|sig\.com|openai|anthropic|perplexity|databricks|snowflake|confluent|cloudflare|clickhouse|modal|baseten|together\s*ai|elevenlabs|sarvam|linear|vercel|posthog|supabase|neon|turso|google|meta|microsoft|amazon|nvidia|apple|netflix|figma|scale\s*ai|ramp|notion|adobe|salesforce|cisco|rubrik|harness|browserstack|razorpay|postman|zscaler)\b/i;
const MISMATCH_TITLE_RE = /\b(agent\s+maestro|open\s+application|general\s+application|talent\s+pool|talent\s+community|talent\s+network|always\s+recruiting|future\s+opportunities|speculative\s+application|revenue\s+cycle|pmo|project\s+management\s+office|service\s*desk|help\s*desk|it\s+infrastructure|information\s+security\s+officer|security\s+officer|channel\s+solutions?|gtm\s+systems?|revenue\s+operations|revops|professional\s+services|support\s+escalation|duty\s+engineer|calibration\s+engineer|sage\s+x3|amazon\s+connect|dialogflow|founding\s+design(?:\s+engineer|er)?|business\s+analyst|storyline\s+developer|instructional\s+designer|customer\s+relationship\s+executive|field\s+quality\s+engineer|freelance\s+ai\s+trainer|ai\s+trainers?(?:\s+network|\s+project)?|ai\s+training|language\s+specialist|voice\s+act(?:or|ing)|data\s+annotat(?:or|ion)|linguistic|translator|transcriber|native[- ]language\s+contributor|annotation\s+specialist|operations\s+engineer|linux\s+administrator|actuarial|trade\s+desk\s+support|logic\s+design|gpu\s+logic|labview|eaxle|hv\s+safety|elv\s+design|\bemc\b|infrastructure\s+support|system\s+support|trading\s+system\s+support|detection\s*(?:&|and)\s*response|it\s+engineer|z\/os|zlinux|mainframe|fpga|trust\s*(?:&|and)\s*edge|service\s*now|gainsight|hubspot|marketo|pardot|zuora|anaplan|netsuite|dynamics\s*365|home\s+health|registered\s+nurse|\brn\b|\brcm\b|intake|statistical\s+programmer|quant(?:itative)?\s+trader|\btrader\b|staff|principal|director|vp|vice president|head of|manager|distinguished|architect|senior manager|ios|android|embedded|firmware|hardware|pcb|c\+\+ kernel|salesforce|sap|workday|servicenow|guidewire|warehouse|manufacturing|production associate|assembler|designer|artworker|branding|brand designer|copywriter|creative director|creative associate|creative 2d|springboard|client services|insolvency|internal audit|volunteer|partnership operations|triage associate|do you want to work|graphic|driver|mechanic|technician|nurse|medical|pharmacist|recruiter|hr|human resources|accountant|legal|paralegal|sales|marketing|account executive|customer support|tier\s*1|spacecraft|administration|administrative|billing and invoicing|installer|installers|coordinator|field service|construction|maintenance|welder|electrician|plumber|hvac|janitor|cleaner|cashier|clerk|talent|representative|receptionist|concierge|collector|statistician|specialist|consultant|associate director|behavior analyst|bcba|psychotherapist|physiotherapist|veterinary|veterinarian|therapist|credentialing|controller|assistant|product\s+management|product\s+manager|program\s+management|program\s+manager|project\s+manager|scrum\s+master|product\s+owner|analog\s+(?:and\s+|&\s+)?mixed\s+signal|layout\s+engineer|physical\s+design|epoxy|photonic|photonics|optical\s+engineer|wafer|cleanroom|polymer|rtl\b|asic|vlsi|bridge\s+engineer|bridges|structures?\s+horizontal|plant\s+quality|product\s+certification|power\s+tools|graduate\s+engineer\s+trainee|engineer\s+trainee|civil\s+engineer|structural\s+engineer|mechanical\s+engineer|electrical\s+engineer|process\s+engineer|industrial\s+engineer|chemical\s+engineer|mining\s+engineer|aerospace\s+engineer|automotive\s+engineer|robotics\s+engineer|mechatronics|geotechnical|quantity\s+surveyor|cad|solidworks|revit|erp\s+consultant)\b|(?:^|[\s(/\-])(?:\.net(?:\s+core)?|asp\.net|c#)(?=$|[\s)/,\-])|(?:insolvency|office|sales|hr|benefits|payroll|contracts|clinical|operations)\s+(?:administrator|associate)\b|(?<!security\s|it\s|code\s|system\s)\baudit\b|(?<!software\s|cloud\s|system\s|systems\s|data\s|solution\s|solutions\s|enterprise\s|network\s|platform\s|ai\s|ml\s)\barchitecture\b/i;
const GOOD_TITLE_RE = /\b(software|backend|full.?stack|frontend|ai|ml|machine learning|data|platform|cloud|devops|sde|sdet|swe|mts|sre|site reliability|qa|sdet|automation|security|systems|analytics|engineer|developer|python|java|typescript|react|new grad|apprentice|research)\b/i;

function loadParkedIds() {
  if (!fs.existsSync(PARKED_PATH)) return new Set();
  const ids = new Set();
  for (const line of fs.readFileSync(PARKED_PATH, 'utf8').split(/\r?\n/)) {
if (/\|\s*RECOVERED_AT=/.test(line)) continue; // recovery lane re-opened this row
    const m = line.match(/^(?:autoaply_|harvest_|hunt_)[a-z0-9_]+/i);
    if (m) ids.add(m[0]);
  }
  return ids;
}

export function parkRow(rowId, reason, { dbPath = DB_PATH, fileOnly = false } = {}) {
  fs.appendFileSync(PARKED_PATH, `${rowId} | ${new Date().toISOString()} | ${reason}\n`, 'utf8');
  if (!fileOnly && fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 10000;');
    try {
      db.prepare(`UPDATE applications SET status = 'paused_for_review', owner = NULL, expires = NULL, last_error = ? WHERE id = ? AND status = 'queued' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`).run(String(reason || 'MANUAL_PARKED'), rowId);
    } catch {} finally {
      db.close();
    }
  }
}

export function loadAttemptMap() {
  try {
    if (!fs.existsSync(ATTEMPTS_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(ATTEMPTS_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function bumpAttemptCount(rowId) {
  const m = loadAttemptMap();
  const prev = m[rowId];
  const prevCount = typeof prev === 'number' ? prev : Number(prev?.count || 0);
  const next = prevCount + 1;
  m[rowId] = { count: next, lastAt: Date.now() };
  try {
    fs.writeFileSync(ATTEMPTS_PATH, JSON.stringify(m, null, 2), 'utf8');
  } catch {}
  return next;
}

export function clearAttemptCount(rowId) {
  const m = loadAttemptMap();
  if (!(rowId in m)) return;
  delete m[rowId];
  try {
    fs.writeFileSync(ATTEMPTS_PATH, JSON.stringify(m, null, 2), 'utf8');
  } catch {}
}

/**
 * Park one or more stalled row IDs, clear batch leases, and close matching CDP job tabs.
 */
export async function parkAndCloseRows(rowIds, reason = 'LLM_SKIP_MOVED_NEXT', port = DEFAULT_CDP_PORT) {
  const ids = String(rowIds || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const parked = [];
  let closedTabs = 0;

  let urlsToMatch = [];
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 10000;');
  try {
    db.exec('BEGIN IMMEDIATE');
    const selStmt = db.prepare(`SELECT normalized_url FROM applications WHERE id = ?`);
    const relStmt = db.prepare(`UPDATE applications SET owner = NULL, expires = NULL WHERE id = ? AND status = 'queued'`);
    for (const id of ids) {
      parkRow(id, reason);
      clearAttemptCount(id);
      relStmt.run(id);
      const r = selStmt.get(id);
      if (r?.normalized_url) {
        const parsed = parseAtsUrl(r.normalized_url);
        urlsToMatch.push({ raw: r.normalized_url, jobId: parsed.jobId || '', slug: parsed.slug || '' });
      }
      parked.push(id);
    }
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch {}
  } finally {
    db.close();
  }

  try {
    const res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const tabs = await res.json();
      for (const tab of tabs) {
        if (tab.type !== 'page' || !tab.url) continue;
        const hit = urlsToMatch.some((u) =>
          (u.jobId && tab.url.includes(u.jobId)) || tab.url === u.raw
        );
        if (hit) {
          const c = await ensureAnchorAndCloseTab(tab.id, port).catch(() => ({ closed: false }));
          if (c.closed) closedTabs++;
        }
      }
    }
  } catch {}

  return { parked, reason, closedTabs };
}

export function unparkFixableRows({ includeSr = false, includeOtp = false, includeReady = false } = {}) {
  if (!fs.existsSync(PARKED_PATH)) return { kept: 0, recovered: 0 };
  const lines = fs.readFileSync(PARKED_PATH, 'utf8').split(/\r?\n/);
  // Rows parked more than once already failed recovery once - stop recycling
  // them (WAVE-107): recovering repeat parkers burns batch cycles.
  const parkCount = new Map();
  for (const line of lines) {
    const m = line.match(/^([a-z]+_[0-9a-z_]+)\s*\|/i);
    if (m) parkCount.set(m[1], (parkCount.get(m[1]) || 0) + 1);
  }
  const keep = [];
  let recovered = 0;
  const seenRecovered = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    const rid = (line.match(/^([a-z]+_[0-9a-z_]+)\s*\|/i) || [])[1] || '';
    const isOtpGate = /SECURITY_CODE|EMAIL_CODE|EMAIL_OTP|OTP_OR_IMAP|OTP_GATE_NO_IMAP/i.test(line);
    const isReadyStall = /FILLED_READY_FOR_SUBMIT/i.test(line);
    const isFixableBug = /MISSING_REQUIRED_|NO_SUBMIT_BUTTON_FOUND|gh-drive submit-blocked/i.test(line) ||
      (includeSr && /SR lane unimplemented|SR_INTAKE_BLOCKED|SR_SESSION_RESET/i.test(line)) ||
      (includeOtp && isOtpGate) ||
      (includeReady && isReadyStall);
    const hasHardBlocker = /NON_TECH|FOREIGN|US.?ONLY|US role|US_AUTH|CAPTCHA|SANDBOX|RETEAM|SARVAM|VALPEO|AO Garcia|Knight|Aisles|Ensono|chrome-error|HYBRID_OFFICE|AVAILABILITY|TRAVEL_GATE|UNIVERSITY_DIR|OOPIF|TERMS_STATE|RESUME_STATE|CHIP_CHURN|TOGGLE_RENDER|FORM_RENDER/i.test(line) ||
      (!includeOtp && isOtpGate);
    const notPreviouslyRecovered = !/RECOVERED_AT=/.test(line);
    if (isFixableBug && !hasHardBlocker && rid && notPreviouslyRecovered && (includeSr || includeOtp || includeReady || parkCount.get(rid) === 1) && !seenRecovered.has(rid)) {
      recovered++;
      seenRecovered.add(rid);
      keep.push(line.replace(/\s*$/, '') + ' | RECOVERED_AT=' + new Date().toISOString());
      continue;
      }
      keep.push(line);
  }
  fs.writeFileSync(PARKED_PATH, keep.join('\n') + (keep.length ? '\n' : ''), 'utf8');
  return { kept: keep.length, recovered };
}

/**
 * Select top prioritized fast-ATS eligible rows from queue.sqlite without table locks or stalls.
 */
export function resolveGreenhouseEmbedUrl(rawUrl) {
  const parsed = parseAtsUrl(rawUrl);
  if (parsed.ats !== 'greenhouse' || !parsed.slug || !parsed.jobId) return null;
  const isEu = /\.eu\.greenhouse\.io/i.test(String(rawUrl || ''));
  return `https://job-boards${isEu ? '.eu' : ''}.greenhouse.io/embed/job_app?for=${encodeURIComponent(parsed.slug)}&token=${encodeURIComponent(parsed.jobId)}`;
}

export function shouldAutoRecoverGhOtpOnBatch({ listOnly = false, noReplenish = false, limit = 5, candidateCount = 0, ats = '', eligibleGh = 0, imapConfigured = false } = {}) {
  return Boolean(
    !listOnly &&
    !noReplenish &&
    (Number(limit) > 1 || Number(candidateCount) === 0) &&
    (!ats || /\bgreenhouse\b/i.test(String(ats))) &&
    Number(eligibleGh || 0) < 15 &&
    imapConfigured
  );
}

export function shouldRunEndOfBatchQueueCleanup({ cleanup = false, limit = 5, queueCleanup = false } = {}) {
  return Boolean(cleanup && (Number(limit) > 1 || Boolean(queueCleanup)));
}

export function selectNextCandidates(limit = 20, opts = {}) {
  const includeSr = opts.includeSr !== false;
  const includeWorkday = Boolean(opts.includeWorkday || opts.ats === 'workday');
  const parked = loadParkedIds();
  const attemptMap = opts.ignoreCooldown ? {} : loadAttemptMap();
  const db = new DatabaseSync(opts.dbPath || DB_PATH, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 10000;');
  const diag = { totalQueued: 0, parked: 0, erroredSkipped: 0, cooldownSkipped: 0, skippedPhase: 0, polluter: 0, wrongAts: 0, workdayDeferred: 0, stale: 0, foreignLocked: 0, negScore: 0, eligibleByAts: {} };
  try {
    let wdCount = 0;
    let rows;
    if (!includeWorkday) {
      wdCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM applications WHERE status = 'queued' AND normalized_url LIKE '%myworkdayjobs.com%'`).get()?.n || 0);
      diag.workdayDeferred += wdCount;
      rows = db.prepare(`SELECT id, normalized_url, owner, expires, last_error, payload FROM applications WHERE status = 'queued' AND normalized_url NOT LIKE '%myworkdayjobs.com%'`).all();
    } else {
      rows = db.prepare(`SELECT id, normalized_url, owner, expires, last_error, payload FROM applications WHERE status = 'queued'`).all();
    }
    diag.totalQueued = rows.length + wdCount;
    const scored = [];
    for (const r of rows) {
      if (parked.has(r.id)) { diag.parked++; continue; }
      const lastErr = String(r.last_error || '');
      if (/\b(?:login needs browser review|404\/expired|no longer available|captcha|sr_intake_blocked|security_code_gate|no_submit_button_found|llm_ungrounded)\b/i.test(lastErr)) {
        diag.erroredSkipped++;
        continue;
      }
      const att = attemptMap[r.id];
      const attLastMs = att && typeof att === 'object' ? Number(att.lastAt || 0) : 0;
      if (attLastMs > 0 && (Date.now() - attLastMs) < 30 * 60_000) {
        diag.cooldownSkipped++;
        continue;
      }
      let p = {};
      try { p = JSON.parse(r.payload || '{}'); } catch {}
      const sa = p.submissionAttempted === true && !String(p.submissionPhase || '').startsWith('q02_pre_submit');
      if (sa || p.receipt) { diag.skippedPhase++; continue; }
      if (String(p.reasonCode || p.reason || '').toUpperCase().startsWith('SKIPPED')) { diag.skippedPhase++; continue; }

      // Pre-skip documented recurring pool polluters (docs/NO-LLM-LEARNINGS.md
      // learnings #67/#70/#72): non-tech travel/VA CAPTCHA farms whose rows
      // outrank real candidates every wave and can never be converted honestly.
      const polluterHaystack = `${String(p.company || '')} ${r.normalized_url}`;
      const rawTitle = String(p.title || '');
      if (/aisles?\s*(&|and)?\s*abroad|aisle_and_abroad|careers\s*in\s*travel|destination\s*knot|assist\s*world|knightdivisiontactical|knight\s*division|ao\s*garcia|go\s*rh|cclfg|connor,? clark|vetto|capco|partner\s*sandbox|rsc\s*testing|bug\s*bash/i.test(polluterHaystack) ||
          (/\b(?:alpaca health|allara)\b/i.test(polluterHaystack) && !GOOD_TITLE_RE.test(rawTitle)) ||
          /dev\s*talent\s*network|devfuturetalent|invisible\s+agency|greenhouse\.io\/agency\b|prolific\s+academic|prolificacademicltd/i.test(polluterHaystack) ||
          /\b(?:talent\s+network|always\s+recruiting|freelance\s+ai\s+trainer|ai\s+trainers?\s+(?:network|project)|ai\s+training|language\s+specialist|voice\s+act(?:or|ing))\b/i.test(`${rawTitle} ${polluterHaystack}`)) {
        diag.polluter++;
        continue;
      }

      const parsed = parseAtsUrl(r.normalized_url);
      if (parsed.ats === 'workday' && !includeWorkday) {
        diag.workdayDeferred++;
        continue;
      }
      if (!['greenhouse', 'lever', 'ashby', 'breezy', 'workday', 'teamtailor', 'recruitee', 'workable', 'icims', ...(includeSr ? ['smartrecruiters'] : [])].includes(parsed.ats)) {
        diag.wrongAts++;
        continue;
      }
      const atsFilter = opts.ats ? new Set(String(opts.ats).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) : null;
      if (atsFilter && !atsFilter.has(parsed.ats)) continue;

      const title = String(p.title || '');
      const loc = String(p.location || '');
      const postedStr = String(p.postedAt || p.publishedAt || p.discoveredAt || '');
      const postedMs = Date.parse(postedStr) || 0;
      const boostedMs = Date.parse(String(p.boostedAt || '')) || 0;
      const ageDays = postedMs ? Math.max(0, (Date.now() - postedMs) / 86400_000) : 180;
      const recentlyVerifiedLive = boostedMs && (Date.now() - boostedMs) < 30 * 86400_000;
      if (ageDays > 540 && !recentlyVerifiedLive) { diag.stale++; continue; }

      let score = 0;
      score += (5 - (ATS_PRIORITY[parsed.ats] ?? 5)) * 100;
      const isIndiaLoc = INDIA_LOC_RE.test(loc);
      const isTitleIndia = INDIA_LOC_RE.test(title);
      // Skip rows currently leased by a sibling concurrent batch worker
      const expMs = typeof r.expires === 'number' ? r.expires : Date.parse(String(r.expires || '')) || 0;
      if (r.owner && expMs > Date.now()) continue;
      // Title city/country suffix gate ("Software Engineer - Anaheim", "Data Scientist, United Kingdom")
      const hasTitleCityLock = !isIndiaLoc && !isTitleIndia && ((/(?:^|\s|[a-z0-9])(?:[-\u2013|]|,)\s*[^-\u2013|,]+$/i.test(title) || /\([^)]*\)/.test(title)) && (FOREIGN_LOCKED_RE.test(title) || FOREIGN_UPPER_TOKEN_RE.test(title) || US_STATE_SUFFIX_RE.test(title) || ISO_FOREIGN_SUFFIX_RE.test(title)));
      // "Anywhere in France/Belgium" or "Remote, gb" style strings are NOT global-remote (learnings #36/#119).
      const hasForeignSuffix = ISO_FOREIGN_SUFFIX_RE.test(loc) && !isIndiaLoc;
      const hasForeignToken = FOREIGN_LOCKED_RE.test(loc) || FOREIGN_UPPER_TOKEN_RE.test(loc) || US_STATE_SUFFIX_RE.test(loc);
      const isGlobalRemote = GLOBAL_REMOTE_RE.test(loc) && !hasForeignToken && !hasForeignSuffix && !hasTitleCityLock;
      const isExclusiveLock = /\b(?:us only|u\.s\. only|usa only|canada only|uk only|eu only|must reside in|security clearance|u\.s\. citizen)\b/i.test(loc + ' ' + title);
      const isPlainRemote = /\bremote\b/i.test(loc) && !hasForeignToken && !hasForeignSuffix && !hasTitleCityLock;
      const isRemoteApacOrOpen = Boolean(opts.includeRemote) && /\bremote\b/i.test(loc) && !hasForeignToken && !hasForeignSuffix && !isExclusiveLock && !hasTitleCityLock && !MISMATCH_TITLE_RE.test(title) && GOOD_TITLE_RE.test(title);
      const isForeignLocked = hasTitleCityLock || hasForeignSuffix || (!isIndiaLoc && !isGlobalRemote && !isPlainRemote && !isRemoteApacOrOpen && hasForeignToken);
      if ((isForeignLocked || isExclusiveLock) && !opts.includeForeign) { diag.foreignLocked++; continue; }
      const isSeniorLocked = !opts.includeSenior && !opts.includeMismatched && SENIOR_TITLE_RE.test(title) && !JUNIOR_OVERRIDE_RE.test(title);
      if (isSeniorLocked) { diag.seniorFiltered = (diag.seniorFiltered || 0) + 1; diag.negScore++; continue; }
      const isTitleMismatch = MISMATCH_TITLE_RE.test(title);
      if ((isTitleMismatch || !GOOD_TITLE_RE.test(title)) && !opts.includeMismatched) { diag.negScore++; continue; }
      if (TIER1_QUANT_MAANG_RE.test(`${p.company || ''} ${r.normalized_url || ''}`)) score += 220;
      if (isIndiaLoc) score += 220;
      else if (isGlobalRemote) score += 160;
      else if (isPlainRemote) score += 110;
      else if (isRemoteApacOrOpen) score += 60;
      else if (isForeignLocked) score -= 320;
      else if (!loc.trim()) score += 40;
      if (GOOD_TITLE_RE.test(title)) score += 90;
      if (MISMATCH_TITLE_RE.test(title)) score -= 220;
      if (!opts.includeMismatched && score < 0) { diag.negScore++; continue; }
      if (p.isHourlyFresh || p.is_hourly_fresh || recentlyVerifiedLive) score += 120;
      if (ageDays > 240) score -= 120;
      else if (ageDays > 120) score -= 60;
      score += Math.max(0, 60 - Math.round(ageDays / 4));

      diag.eligibleByAts[parsed.ats] = (diag.eligibleByAts[parsed.ats] || 0) + 1;
      scored.push({
        id: r.id,
        ats: parsed.ats,
        url: r.normalized_url,
        company: String(p.company || parsed.slug),
        title,
        location: loc,
        postedAt: postedStr.slice(0, 10),
        score,
      });
    }
    scored.sort((a, b) => b.score - a.score);
    // Cap per company in one batch so 1 broken/slow company cannot fill all slots
    const coKey = (c) => String(c || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    const companyCounts = new Map();
    const primary = [];
    const overflow = [];
    for (const item of scored) {
      const key = coKey(item.company);
      const count = companyCounts.get(key) || 0;
      if (key && count >= 2) {
        overflow.push(item);
      } else {
        companyCounts.set(key, count + 1);
        primary.push(item);
      }
    }
    const merged = primary.length >= limit ? primary : primary.concat(overflow);
    const out = merged.slice(0, limit);
    out.diag = diag;
    return out;
  } finally {
    db.close();
  }
}

export function replenishSupply() {
  console.log('Running local fast-ATS supply replenishment...');
  const res = spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs'),
    path.join(REPO_ROOT, 'scripts/harvest-100-hourly-jobs.ts'),
  ], {
    cwd: REPO_ROOT,
    env: { ...process.env, HARVEST_MAX_BOARDS: '800', HARVEST_MIN_NEW: '20', HARVEST_MAX_WAVES: '3', HARVEST_SKIP_WORKDAY: '1' },
    encoding: 'utf8',
    timeout: 240_000,
  });
  return { status: res.status, tail: String(res.stdout || res.stderr || '').slice(-1000) };
}

async function markClosedRow(rowId, reason) {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 10000;');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(`UPDATE applications SET status = 'skipped_closed', owner = NULL, expires = NULL, last_error = ? WHERE id = ? AND status = 'queued'`).run(reason, rowId);
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch {}
  } finally {
    db.close();
  }
}

/**
 * Atomically claim a queued row for this batch worker so 2 concurrent chats/batches never process the same row.
 */
function claimBatchRow(rowId, ownerTag, leaseMs = 180_000) {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 10000;');
  const now = Date.now();
  try {
    db.exec('BEGIN IMMEDIATE');
    const r = db.prepare(
      `UPDATE applications SET owner = ?, expires = ? WHERE id = ? AND status = 'queued' AND (owner IS NULL OR typeof(expires) = 'text' OR CAST(expires AS INTEGER) < ?)`
    ).run(ownerTag, now + leaseMs, rowId, now);
    db.exec('COMMIT');
    return Number(r.changes || 0) > 0;
  } catch {
    try { db.exec('ROLLBACK'); } catch {}
    return false;
  } finally {
    db.close();
  }
}

function releaseBatchRow(rowId, ownerTag) {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 10000;');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(`UPDATE applications SET owner = NULL, expires = NULL WHERE id = ? AND owner = ? AND status = 'queued'`).run(rowId, ownerTag);
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch {}
  } finally {
    db.close();
  }
}

/**
 * Process a batch of queued jobs through live liveness preflight -> CDP tab -> blind fill -> inspect/submit.
 */
export async function runBatch(opts = {}) {
  const limit = Number(opts.limit || 5);
  const port = Number(opts.port || DEFAULT_CDP_PORT);
  const includeSr = opts.includeSr !== false;

  let candidates = selectNextCandidates(Math.max(limit * 8, 40), {
    includeSr,
    includeWorkday: Boolean(opts.includeWorkday),
    includeForeign: Boolean(opts.includeForeign),
    includeRemote: Boolean(opts.includeRemote),
    includeMismatched: Boolean(opts.includeMismatched),
    ats: opts.ats,
  });
  if (candidates.length < limit && !opts.includeRemote && !opts.strictLoc) {
    candidates = selectNextCandidates(Math.max(limit * 8, 40), {
      includeSr,
      includeWorkday: Boolean(opts.includeWorkday),
      includeForeign: Boolean(opts.includeForeign),
      includeRemote: true,
      includeMismatched: Boolean(opts.includeMismatched),
      ats: opts.ats,
    });
  }
  if (shouldAutoRecoverGhOtpOnBatch({
    listOnly: opts.listOnly,
    noReplenish: opts.noReplenish,
    limit,
    candidateCount: candidates.length,
    ats: opts.ats,
    eligibleGh: candidates.diag?.eligibleByAts?.greenhouse,
    imapConfigured: getImapConfig().configured,
  })) {
    await recoverVerifiedLiveGhOtpRows({ limit: 40, dbPath: DB_PATH }).catch(() => null);
    candidates = selectNextCandidates(Math.max(limit * 8, 40), {
      includeSr,
      includeWorkday: Boolean(opts.includeWorkday),
      includeForeign: Boolean(opts.includeForeign),
      includeRemote: true,
      includeMismatched: Boolean(opts.includeMismatched),
      ats: opts.ats,
    });
  }
  if (opts.replenish || (!opts.listOnly && !opts.noReplenish && limit > 1 && candidates.length < limit)) {
    const r = replenishSupply();
    console.log(r.tail);
    candidates = selectNextCandidates(Math.max(limit * 8, 40), {
      includeSr,
      includeWorkday: Boolean(opts.includeWorkday),
      includeForeign: Boolean(opts.includeForeign),
      includeRemote: true,
      includeMismatched: Boolean(opts.includeMismatched),
      ats: opts.ats,
    });
  }

  if (opts.listOnly) {
    return { mode: 'list', count: candidates.length, candidates: candidates.slice(0, limit), diag: candidates.diag };
  }

  // Fast URL/closed cleanup at start; deep DOM probing waits for end-of-batch --cleanup so --limit 1 starts <8s
  await cleanupTabs({ port, checkDom: false }).catch(() => {});

  const ownerTag = opts.claimOwner || `cu-batch:${process.pid}:${Date.now()}`;
  const results = [];
  let processed = 0;
  let deadMetaSkips = 0;
  let activeClaimedId = null;
  const onAbortSignal = () => {
    if (activeClaimedId) releaseBatchRow(activeClaimedId, ownerTag);
  };
  process.once('SIGINT', onAbortSignal);
  process.once('SIGTERM', onAbortSignal);

  try {
  for (const cand of candidates) {
    if (processed >= limit) break;
    if (!claimBatchRow(cand.id, ownerTag)) continue;
    activeClaimedId = cand.id;

    let tab = null;
    try {
      const meta = await fetchAtsPostingMetadata(cand.url, limit <= 1 ? 2500 : 4500);
      if (meta.live === false) {
        await markClosedRow(cand.id, 'BATCH_PREFLIGHT_404');
        results.push({ id: cand.id, company: cand.company, title: cand.title, status: 'SKIPPED_CLOSED_API' });
        deadMetaSkips++;
        if (limit <= 1 && deadMetaSkips >= 4) break;
        continue;
      }

      try {
        tab = await openTab(cand.url, port);
      } catch (err) {
        throw new Error(`CDP 9333 unavailable (${err.message}). Launch Chrome debug 9333 first.`);
      }

      const cdp = await connectCdp(tab.webSocketDebuggerUrl);
      try {
        await waitForPageReady(cdp, 12000);
      } finally {
        cdp.close();
      }

      // Dedicated SmartRecruiters OneClick shadow-DOM + declare driver (WAVE-122 v5).
      if (cand.ats === 'smartrecruiters') {
        const srRes = await runSmartRecruitersOneClick({ tab, submit: Boolean(opts.autoSubmit) });
        if (srRes.pageState === 'CLOSED_OR_EXPIRED') {
          await markClosedRow(cand.id, 'DOM_CLOSED');
          if (!opts.keepTabs) await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
          results.push({ id: cand.id, company: cand.company, title: cand.title, status: 'SKIPPED_CLOSED_DOM' });
          continue;
        }
        if (srRes.confirmed) {
          await captureAndRecordConfirmation({
            rowId: cand.id,
            jobUrl: srRes.url || cand.url,
            company: cand.company,
            title: cand.title,
            port,
            targetId: tab.id,
            wsUrl: tab.webSocketDebuggerUrl,
          }).catch(() => {});
          clearAttemptCount(cand.id);
          if (!opts.keepTabs) await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
          results.push({ id: cand.id, company: cand.company, title: cand.title, status: 'SUBMITTED_CONFIRMED' });
          processed++;
          continue;
        }
        if (!opts.keepTabs && ['LOGIN_OR_AUTH_WALL', 'NO_SUBMIT_BUTTON_FOUND', 'SR_INTAKE_BLOCKED'].includes(srRes.reason)) {
          parkRow(cand.id, srRes.reason);
          clearAttemptCount(cand.id);
          await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
          results.push({ id: cand.id, targetId: tab.id, ats: cand.ats, company: cand.company, title: cand.title, url: cand.url, status: srRes.reason, filled: 0 });
          processed++;
          continue;
        }
        const srTries = bumpAttemptCount(cand.id);
        const srStatus = srRes.reason || 'SR_NEEDS_INSPECT';
        if (opts.autoSubmit && !opts.keepTabs && (opts.parkUnres || srTries >= Number(opts.maxRowAttempts || 2))) {
          parkRow(cand.id, `AUTO_PARK_STALLED:${srStatus}`);
          clearAttemptCount(cand.id);
          await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
          results.push({ id: cand.id, ats: cand.ats, company: cand.company, title: cand.title, url: cand.url, status: `AUTO_PARKED_MOVED_NEXT:${srStatus}`, filled: 0 });
          processed++;
          continue;
        }
        results.push({ id: cand.id, targetId: tab.id, ats: cand.ats, company: cand.company, title: cand.title, url: cand.url, status: srStatus, filled: 0 });
        processed++;
        continue;
      }

      if (!opts.json) console.log(`[batch] opened ${cand.id} | ${cand.ats} | ${cand.company} — ${cand.title}`);
      // Ashby postings often render description first; Greenhouse custom ?gh_jid= domains often redirect off-host with 0 form fields
      let pre = await inspectTab({ port, targetId: tab.id, noMeta: true }).catch(() => null);
      if (cand.ats === 'greenhouse') {
        const embedUrl = resolveGreenhouseEmbedUrl(cand.url);
        if (embedUrl) {
          await navigateTab(tab.id, embedUrl, port).catch(() => {});
          await new Promise((r) => setTimeout(r, 1500));
          pre = await inspectTab({ port, targetId: tab.id, noMeta: true }).catch(() => null);
        }
      }
      if (pre?.ats === 'ashby' && pre.fields.length === 0) {
        const clickedApply = await (async () => {
          const c2 = await connectCdp(tab.webSocketDebuggerUrl);
          try {
            return await c2.evalJs(`(() => {
              const btn = [...document.querySelectorAll('a, button')].find((b) => /apply for this job/i.test(b.innerText || ''));
              if (btn) { btn.click(); return true; }
              return false;
            })()`, { timeout: 3000 });
          } catch { return false; } finally { c2.close(); }
        })();
        if (clickedApply) await new Promise((r) => setTimeout(r, 900));
      }

      const fillRes = await fillTab({
        port,
        targetId: tab.id,
        rowId: cand.id,
        semantic: Boolean(opts.semantic),
        jsClicks: Boolean(opts.jsClicks),
        submit: Boolean(opts.autoSubmit),
      });

      const pageState = fillRes.afterReport?.pageState || fillRes.beforeReport?.pageState || 'UNKNOWN';
      if (pageState === 'CLOSED_OR_EXPIRED') {
        await markClosedRow(cand.id, 'DOM_CLOSED');
        if (!fillRes.tabClosed) await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
        results.push({ id: cand.id, company: cand.company, title: cand.title, status: 'SKIPPED_CLOSED_DOM' });
        continue;
      }

      if (pageState === 'LOGIN_OR_AUTH_WALL' || pageState === 'SECURITY_CODE_GATE') {
        if (!opts.keepTabs) {
          parkRow(cand.id, pageState);
          if (!fillRes.tabClosed) await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
        }
        results.push({ id: cand.id, company: cand.company, title: cand.title, status: pageState });
        processed++;
        continue;
      }

      if (fillRes.submitResult?.confirmed || pageState === 'APPLIED_CONFIRMATION') {
        clearAttemptCount(cand.id);
        if (!opts.keepTabs && !fillRes.tabClosed && !fillRes.submitResult?.tabClosed) {
          await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
        }
        results.push({ id: cand.id, company: cand.company, title: cand.title, status: 'SUBMITTED_CONFIRMED' });
        processed++;
        continue;
      }

      const rep = fillRes.afterReport || fillRes.beforeReport;
      const reqUnres = (rep?.fields || []).filter((f) => f.empty && f.required);
      let parkedThisRow = false;
      if (!opts.keepTabs && !fillRes.submitResult?.confirmed && reqUnres.length >= 8) {
        parkRow(cand.id, `MISSING_REQUIRED_${reqUnres.length}`);
        parkedThisRow = true;
      }
      if (!opts.keepTabs && !fillRes.submitResult?.confirmed && fillRes.submitResult?.reason === 'CAPTCHA_PRESENT') {
        parkRow(cand.id, 'CAPTCHA_PRESENT_NON_TECH');
        parkedThisRow = true;
      }
      if (!opts.keepTabs && !fillRes.submitResult?.confirmed && (fillRes.submitResult?.reason === 'NO_SUBMIT_BUTTON_FOUND' || /NO_SUBMIT_BUTTON_FOUND/.test(fillRes.submitResult?.reason || ''))) {
        parkRow(cand.id, 'NO_SUBMIT_BUTTON_FOUND');
        parkedThisRow = true;
      }
      if (!opts.keepTabs && fillRes.submitResult?.reason === 'BROKEN_COMBOBOX_NO_OPTIONS') {
        parkRow(cand.id, 'AUTO_PARK_STALLED:BROKEN_COMBOBOX_NO_OPTIONS');
        parkedThisRow = true;
      }
      if (!opts.keepTabs && fillRes.submitResult?.reason === 'SECURITY_CODE_GATE') {
        parkRow(cand.id, 'SECURITY_CODE_GATE');
        parkedThisRow = true;
      }
      const rowStatus = fillRes.submitResult?.reason || (reqUnres.length ? `NEEDS_${reqUnres.length}_REQUIRED` : 'FILLED_READY_FOR_SUBMIT');
      if (!parkedThisRow && opts.autoSubmit && !opts.keepTabs) {
        const tries = bumpAttemptCount(cand.id);
        if (opts.parkUnres || tries >= Number(opts.maxRowAttempts || 2)) {
          parkRow(cand.id, `AUTO_PARK_STALLED:${rowStatus}`);
          parkedThisRow = true;
        }
      }
      if (parkedThisRow) {
        clearAttemptCount(cand.id);
      }
      if (parkedThisRow && !opts.keepTabs && !fillRes.tabClosed) {
        await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
      }

      results.push({
        id: cand.id,
        targetId: tab.id,
        ats: cand.ats,
        company: cand.company,
        title: cand.title,
        url: cand.url,
        status: parkedThisRow ? `AUTO_PARKED_MOVED_NEXT:${rowStatus}` : rowStatus,
        filled: fillRes.filledCount || 0,
        report: parkedThisRow ? '' : formatBlindReport(rep),
      });
      processed++;
    } catch (rowErr) {
      if (opts.autoSubmit && !opts.keepTabs) {
        const errTries = bumpAttemptCount(cand.id);
        if (opts.parkUnres || errTries >= Number(opts.maxRowAttempts || 2)) {
          parkRow(cand.id, 'AUTO_PARK_ROW_ERROR');
          clearAttemptCount(cand.id);
        }
      }
      if (tab?.id && !opts.keepTabs) {
        await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
      }
      results.push({
        id: cand.id,
        company: cand.company,
        title: cand.title,
        url: cand.url,
        status: 'ROW_ERROR: ' + (rowErr?.message || String(rowErr)).slice(0, 120),
      });
      processed++;
    } finally {
      releaseBatchRow(cand.id, ownerTag);
      if (activeClaimedId === cand.id) activeClaimedId = null;
    }
  }
  } finally {
    process.removeListener('SIGINT', onAbortSignal);
    process.removeListener('SIGTERM', onAbortSignal);
    if (activeClaimedId) releaseBatchRow(activeClaimedId, ownerTag);
  }

  if (!opts.json) console.log(`[batch] finished processed=${processed} results=${results.length}`);
  if (opts.cleanup) {
    await cleanupTabs({ port, maxTabs: 8 }).catch(() => {});
    try { cleanupScratchFiles(); } catch {}
    if (shouldRunEndOfBatchQueueCleanup({ cleanup: opts.cleanup, limit, queueCleanup: opts.queueCleanup })) {
      await cleanupQueue({ probeLiveCount: 0 }).catch(() => {});
    }
  }
  try { buildQaDocumentation(); } catch {}

  let goalSummary = '';
  try {
    goalSummary = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts/goal-status.mjs')], { encoding: 'utf8', timeout: 5000 }).trim();
  } catch {}

  return { mode: 'batch', processed, results, goalSummary };
}

if (process.argv[1] === __filename) {
  process.on('unhandledRejection', (err) => {
    console.error('cu-run-batch unhandledRejection:', err && err.stack ? err.stack : String(err));
  });
  process.on('uncaughtException', (err) => {
    console.error('cu-run-batch uncaughtException:', err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
  const args = process.argv.slice(2);
  const argVal = (flag, def = '') => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
  };
  if (args.includes('--park')) {
    const parkTarget = argVal('--park', '');
    const idx = args.indexOf('--park');
    const explicitReason = args[idx + 2] && !args[idx + 2].startsWith('--') ? args[idx + 2] : 'LLM_SKIP_MOVED_NEXT';
    if (!parkTarget) {
      console.error('Usage: node scratch/cu-run-batch.mjs --park <rowId[,rowId2]> [reason]');
      process.exit(1);
    }
    parkAndCloseRows(parkTarget, explicitReason, Number(argVal('--port', DEFAULT_CDP_PORT)))
      .then((res) => {
        console.log('PARKED_ROWS:', JSON.stringify(res));
        if (!args.includes('--list') && !args.includes('--auto-submit')) process.exit(0);
      })
      .catch((err) => {
        console.error('park error:', err.message);
        process.exit(1);
      });
  }
  if (args.includes('--unpark-fixable') || args.includes('--unpark-sr') || args.includes('--unpark-otp') || args.includes('--unpark-ready')) {
    console.log('UNPARK_FIXABLE:', JSON.stringify(unparkFixableRows({
      includeSr: args.includes('--unpark-sr'),
      includeOtp: args.includes('--unpark-otp'),
      includeReady: args.includes('--unpark-ready'),
    })));
    if (!args.includes('--list') && !args.includes('--auto-submit')) process.exit(0);
  }
  const listOnly = args.includes('--list');
  const limit = Number(argVal('--limit', listOnly ? '15' : '5'));
  if (args.includes('--park') && !args.includes('--list') && !args.includes('--auto-submit')) {
    // Async --park branch handles exit(0)
  } else runBatch({
    limit,
    listOnly,
    replenish: args.includes('--replenish'),
    autoSubmit: args.includes('--auto-submit'),
    parkUnres: args.includes('--park-unres'),
    maxRowAttempts: Number(argVal('--max-row-attempts', '2')),
    cleanup: args.includes('--cleanup'),
    semantic: args.includes('--semantic') || (!listOnly && !args.includes('--no-semantic')),
    jsClicks: args.includes('--cdp-clicks') ? false : true,
    includeWorkday: args.includes('--include-workday'),
    includeSr: args.includes('--no-sr') ? false : true,
    ats: argVal('--ats', '') || undefined,
    includeForeign: args.includes('--include-foreign'),
    includeRemote: args.includes('--include-remote'),
    includeMismatched: args.includes('--include-mismatched'),
    strictLoc: args.includes('--strict-loc'),
    noReplenish: args.includes('--no-replenish'),
    keepTabs: args.includes('--keep-tabs'),
    json: args.includes('--json'),
    queueCleanup: args.includes('--queue-cleanup'),
    claimOwner: argVal('--claim-owner', '') || undefined,
    port: argVal('--port', DEFAULT_CDP_PORT),
  })
    .then((res) => {
      if (args.includes('--json')) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.mode === 'list') {
        console.log(`ELIGIBLE FAST-ATS (${res.candidates.length}):`);
        for (const c of res.candidates) {
          console.log(`- ${c.id} | ${c.ats} | ${c.company} | ${c.title} | ${c.location} | score=${c.score} | ${c.url}`);
        }
        if (res.diag) console.log('POOL_DIAG:', JSON.stringify(res.diag));
      } else {
        for (const r of res.results) {
          console.log(`\n=== ${r.id} (${r.company} — ${r.title}) => ${r.status} [filled=${r.filled || 0}] ===`);
          if (r.report && r.status !== 'SUBMITTED_CONFIRMED') console.log(r.report);
        }
        if (res.goalSummary) console.log('\n' + res.goalSummary);
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error('cu-run-batch error:', err.message);
      process.exit(1);
    });
}
