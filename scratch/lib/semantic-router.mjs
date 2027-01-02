import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '../..');
export const DEFAULT_VEC_DB = path.join(REPO_ROOT, 'state/autoapply/qa-cache.sqlite');
export const DEFAULT_PROTOTYPES_PATH = path.join(REPO_ROOT, 'state/autoapply/semantic-prototypes-v1.json');
export const DEFAULT_BGE_PROTOTYPES_PATH = path.join(REPO_ROOT, 'state/autoapply/semantic-prototypes-bge-v1.json');
export const GEMINI_EMBED_MODEL = 'gemini-embedding-001';
export const GEMINI_EMBED_DIM = 256;
export const BGE_EMBED_MODEL = 'bge-m3';
export const BGE_EMBED_DIM = 1024;

const MAX_MEM_VEC_CACHE = 2000;
const _memVecCache = new Map();
const _prototypesByPath = new Map();
let _geminiCooldownUntil = 0;
let _bgeCooldownUntil = 0;

function getFreeInferenceApiKey() {
  if (process.env.FREEINFERENCE_API_KEY) return process.env.FREEINFERENCE_API_KEY;
  try {
    const p = JSON.parse(fs.readFileSync('C:/Users/sm/.cline/data/settings/providers.json', 'utf8'));
    return p?.providers?.['free-inference']?.settings?.apiKey || '';
  } catch { return ''; }
}

function ensureEnvLoaded() {
  if (process.env.GEMINI_API_KEY && process.env.FREEINFERENCE_API_KEY) return;
  const envPath = path.join(REPO_ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.+?)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  } catch {}
}

export function cleanSemanticText(str) {
  return String(str || '')
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\bback[\s-]+end\b/gi, 'backend')
    .replace(/\bfront[\s-]+end\b/gi, 'frontend')
    .replace(/\bfull[\s-]+stack\b/gi, 'fullstack')
    .replace(/\bco[\s-]+founder\b/gi, 'cofounder')
    .replace(/\bagentic[\s-]+ai\b/gi, 'agentic ai')
    .replace(/[*†✱]+/g, ' ')
    .replace(/\((?:required|optional)\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripTitleBoilerplate(title) {
  return cleanSemanticText(title)
    .replace(/^job\s+application\s+for\s+/i, '')
    .replace(/\s+at\s+[^|–-]+$/i, '')
    .trim();
}

export function normalizeVector(arr) {
  const out = arr instanceof Float32Array ? new Float32Array(arr) : Float32Array.from(arr);
  let sumSq = 0;
  for (let i = 0; i < out.length; i++) sumSq += out[i] * out[i];
  const norm = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

export function dotCosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function hashText(str) {
  return crypto.createHash('sha256').update(cleanSemanticText(str).toLowerCase()).digest('hex').slice(0, 32);
}

/**
 * Canonical Q&A intents mapped strictly to deterministic candidate.json facts.
 */
export const QA_INTENT_SPECS = {
  notice_period: [
    'What is your notice period with your current employer?',
    'How much notice do you need to provide to your current employer?',
    'How soon can you join or start working if selected?',
    'What is your availability to join?',
  ],
  currently_serving_notice: [
    'Are you currently serving a notice period?',
    'Have you resigned and are you already on notice period?',
  ],
  former_employee: [
    'Have you ever worked for or been previously employed by this company?',
    'Have you previously applied, interned, or held employment history with this company?',
    'SpaceX or affiliate employment history',
  ],
  conflict_of_interest: [
    'Do you have any relatives, friends, or personal relationships working at this company?',
    'Do you have any conflict of interest or are you a government official?',
  ],
  privacy_consent: [
    'Do you consent to the applicant privacy policy and personal data processing notice?',
    'Job applicant data protection and privacy notice acknowledgement',
    'I certify and acknowledge the candidate privacy statement',
  ],
  followup_sms_consent: [
    'Do you consent to receiving recruiting SMS, WhatsApp, or follow-up text communications?',
    'Consent to receive text messages or calls regarding application status',
  ],
  background_check_consent: [
    'Do you consent to a pre-employment background check and reference verification?',
    'Are you willing to undergo a background screening check upon offer?',
  ],
  assessment_willingness: [
    'Are you willing to take a technical assessment or coding test as part of the interview process?',
    'Would you be comfortable completing a take-home coding exercise?',
  ],
  full_or_part_time: [
    'Are you interested in a full-time or a part-time position?',
    'What type of employment schedule are you seeking: full-time or part-time?',
  ],
  education_degree_level: [
    'What is your highest level of education?',
    'What academic degree have you earned or completed?',
  ],
  education_major: [
    'What is your field of study, major, or specialization?',
    'Which branch or discipline did you graduate in?',
  ],
  work_auth_india: [
    'Are you legally authorized to work in India without restriction?',
    'Do you have the legal right to work in India?',
  ],
  visa_sponsorship_foreign: [
    'Will you now or in the future require visa sponsorship for employment?',
    'Do you require H-1B or work permit sponsorship?',
  ],
  relocation_india: [
    'Are you willing to relocate or commute to an office location?',
    'Are you open to relocating for this role?',
  ],
  work_arrangement_mode: [
    'What is your preferred work arrangement: remote, hybrid, or in-office?',
    'Are you comfortable working in a hybrid on-site schedule?',
  ],
  expected_salary: [
    'What is your expected annual base salary or CTC compensation?',
    'What are your desired salary expectations?',
  ],
  current_salary: [
    'What is your current annual salary or current CTC compensation?',
    'What is your present total compensation?',
  ],
  current_company: [
    'What company or organization do you currently work at?',
    'Please share the name of your current employer',
  ],
  referral_source: [
    'How did you hear about this job opportunity?',
    'Where did you learn about or find this role?',
  ],
  publications_honest: [
    'Have you published any peer-reviewed research papers, journal articles, or patents?',
    'Please share links to your Google Scholar, arXiv publications, or patents',
  ],
  conditional_please_specify: [
    'If you answered Yes above, please specify the details',
    'If yes to the previous question, please provide dates or details, otherwise N/A',
  ],
  narrative_essay_open: [
    'Tell us about a distributed system, architecture, or technical project you built',
    'Describe the most challenging engineering bug or performance problem you solved',
    'Explain why you are excited to join our company and engineering team',
    'Walk us through how you designed, scaled, or optimized a production backend or AI pipeline',
  ],
  ai_tools_experience: [
    'Which best describes your experience building AI-powered tools, agents, or LLM workflows?',
    'Describe your familiarity with generative AI, RAG, and agentic systems',
  ],
  observability_experience: [
    'Which option best describes your experience with observability, monitoring, Grafana, or Splunk in production?',
    'What experience do you have with logging, metrics, alerting, and production observability tools?',
  ],
  disciplinary_resignation_no: [
    'Were you ever discharged, terminated, or asked to resign from a previous employer?',
    'Have you ever been dismissed or terminated for cause from any role?',
  ],
  prior_job_responsibilities: [
    'What are or were your primary job responsibilities and key duties in your role?',
    'Briefly summarize your responsibilities at your previous or current job',
  ],
  reason_leaving_role: [
    'What is your reason for leaving your last job or seeking a new opportunity?',
    'If currently employed or previously employed, why are you looking for a change?',
  ],
  recent_job_title: [
    'What is your current or most recent job title or role designation?',
    'Your Job Title at your previous or current company',
  ],
  nda_confidentiality_agree: [
    'I acknowledge that all information regarding the company, products, financial data, and trade secrets disclosed during the interview process is confidential',
    'Confidentiality agreement and non-disclosure acknowledgement for interview candidates',
  ],
  itar_export_control_no: [
    'This position requires ITAR US export control authorization; are you a US citizen?',
    'This position requires access to information and technology subject to US ITAR or EAR export control regulations; are you a US Person?',
    'Are you a US citizen, permanent resident, refugee, or asylee under 8 USC for export compliance?',
  ],
  government_clearance_none: [
    'Do you currently hold an active US government or DoD security clearance (Secret, Top Secret, Public Trust)?',
    'Please select your current security clearance status',
  ],
  other_language_none: [
    'What is your level of French, Spanish, German, or Portuguese proficiency?',
    'Rate your conversational and written fluency in Spanish or French',
  ],
  english_hindi_proficient: [
    'How do you classify your English skills speaking, reading, and writing?',
    'What is your proficiency level in English and Hindi languages?',
  ],
  prior_org_industry: [
    'Which industry did your most recent organization belong to?',
    'What is your current or previous employer industry sector?',
  ],
  prior_org_size: [
    'What is the employee headcount or size of your latest organization?',
    'How large was the company where you most recently worked?',
  ],
  individual_contributor_capacity: [
    'In your last roles, in what capacity did you work: Individual contributor or People leader?',
    'Have you worked primarily as an Individual Contributor or Manager?',
  ],
  salary_period_annual: [
    'Choose your salary period (Annual, Yearly, Monthly, or Hourly)',
    'Select gross or net annual compensation period and currency INR',
  ],
  communication_preference_email: [
    'How should we contact or communicate with you regarding your application?',
    'Preferred communication method email phone call',
  ],
  team_area_engineering: [
    'Which functional areas, departments, or role families are you most interested in?',
    'Select the engineering team or technical area you want to join',
  ],
  available_start_date_immediate: [
    'If you join our company, what is your available start date?',
    'When can you start working with us full time?',
  ],
  non_us_state_not_in_us: [
    'In which US State or Canadian Province do you currently reside?',
    'Select your state of residence or Not in the US',
  ],
};

export const ROLE_ARCHETYPE_SPECS = {
  DATA_ENGINEERING: [
    'Data Engineer ETL PySpark Apache Spark Kafka Snowflake Data Warehouse Pipelines Hive',
    'Real-time Event Streaming Data Infrastructure Platform Engineer SQL Python Analytics Engineer',
  ],
  AI_ML_SYSTEMS: [
    'Machine Learning Engineer AI Engineer LLM RAG Agents Agentic AI AI Builder TensorFlow Scikit-learn XGBoost NLP',
    'Applied AI Inference Evaluation Modeling Python Quantitative Alpha Research Researcher',
  ],
  BACKEND_DISTRIBUTED: [
    'Backend Developer Back-end Engineer Software Engineer Java Spring Boot Python Microservices REST APIs Distributed Systems',
    'Core Platform Services APIs PostgreSQL OAuth RBAC Risk Technology Business Systems Automation',
  ],
  FULLSTACK_REACT: [
    'Full Stack Fullstack Software Engineer React TypeScript Next.js Node.js Express Frontend Backend',
    'Product Web Application Engineer UI State WebSockets Angular JavaScript',
  ],
  DEVOPS_CLOUD_PLATFORM: [
    'DevOps Site Reliability Engineer SRE Cloud Infrastructure Jenkins CI/CD Azure GCP Linux',
    'Observability Grafana Splunk Deployment Automation Security AppSec Platform Engineer',
  ],
  SYSTEMS_LOWLEVEL: [
    'C++ Systems Software Engineer Low Latency Multithreading High Performance Computing',
    'Quantitative Systems Kernel Memory Optimization Rust WebAssembly',
  ],
  ANDROID: [
    'Android Mobile Software Engineer Kotlin Jetpack Compose Mobile App SDK',
  ],
  GENERAL_SWE: [
    'Software Development Engineer SDE-1 New Grad Intern Algorithms Data Structures',
    'Founding Associate Software Engineer Generalist Product Engineering Member of Technical Staff',
  ],
};

export const CANDIDATE_PROFILE_ANCHORS = [
  'Software Engineer Python Java PySpark Apache Spark Kafka Azure Snowflake SQL Jenkins Liquibase Backend Distributed ETL',
  'Full Stack AI Engineer Spring Boot React Node.js TypeScript TensorFlow Scikit-learn XGBoost RAG Observability Grafana Splunk',
];

export const OUT_OF_STACK_ROLE_ANCHORS = [
  'Embedded Firmware RTOS Microcontroller Bare Metal 5G RAN Telecom Hardware Driver',
  'Salesforce SAP Workday ERP Functional Configuration CRM Billing Support',
  'Credit Analytics Underwriting Risk Banking AVP Assurance Audit Compliance',
  'System Administrator Helpdesk NOC Computer Repair Operator Field Engineering Supervisor',
  'GTM Go To Market Sales Business Development Executive Creative Artist Music Video Editor',
  'Semiconductor ASIC VLSI Layout Power Distribution Outside Plant Hardware Architect',
];

export const TITLE_POS_EXAMPLES = [
  'Software Engineer Backend Back-end Distributed Systems Python Java',
  'Full Stack Fullstack Software Developer TypeScript React Node.js',
  'Data Engineer PySpark Kafka Snowflake ETL Pipelines',
  'Machine Learning Engineer AI LLM Agentic AI RAG Python',
  'Forward Deployed Software Engineer AI Builder Research Systems',
  'Quantitative Python Developer Quantitative Researcher Trading Risk Systems',
  'Site Reliability Engineer DevOps Cloud Kubernetes CI/CD',
  'Android Mobile Software Developer Kotlin Jetpack Compose',
  'Application Security Software Engineer AppSec',
  'Graduate Software Development Engineer SDE-1 Intern New Grad QA SDET',
];

export const TITLE_NEG_EXAMPLES = [
  'AI Tutor Medicine Biology Chemistry Data Annotator',
  'YouTube Video Creator Editor Graphics Motion Designer CG Artist',
  'Civil Structural Engineer Rail Construction Estimator Architect Drafter',
  'PLC Automation Commissioning Field Engineering Supervisor Electrical Protection Engineer',
  'Salesforce CRM Administrator Functional Consultant ERP SAP',
  'Sales Account Executive BDR Business Development Representative',
  'GTM Go To Market Revenue Operations HubSpot Specialist',
  'System Administrator IT Support Service Desk Helpdesk Computer Operator Repair Technician',
  'Recruiter Talent Acquisition HR People Operations',
  'PMO Project Coordinator Scrum Master Program Manager Business Analyst Non-Tech',
  'Accountant Finance Audit Budget Cost Analyst Underwriter Treasurer Payroll Tax',
  'High Voltage Power Electronics PCB ASIC VLSI Semiconductor Test Wafer Hardware Engineer',
  'Registered Nurse Clinician Physician Anesthesiologist Dietitian Pharmacist Therapist',
  'Technical Writer Documentation Copy Commissioning Editor Grant Writer',
  'CPU Circuit Silicon Verification SoC Power Mechatronics Robotics Control Engineer',
  'Field Service Hardware Outside Plant Telecom Maintenance Mechanic Repair Technician',
  'Customer Support Technical Support Representative Call Center',
  'System Safety Mechanical Reliability Aerospace Petroleum Engineer',
  'AI Deployment Strategist Business Consultant Logistics Supply Chain Freight Forwarder',
  'Client Assurance Analyst Security Questionnaires GRC TPRM Compliance',
  'Co-Founder Cofounder CMO CFO CPTO Chief Marketing Officer Venture Business',
  'Music Programmer Sound Game Engine Gameplay Character Technical Director Animator',
  'Credit Analytics Risk Underwriting Banking AVP Finance',
  'Network Operations Center NOC L1 Monitoring Support Technician',
];

function openVecDb(dbPath = DEFAULT_VEC_DB) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  db.exec(`CREATE TABLE IF NOT EXISTS vec_cache (
    model TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    norm_text TEXT NOT NULL,
    vec BLOB NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (model, text_hash)
  );`);
  return db;
}

function bufferToFloat32(buf) {
  const bytes = Uint8Array.from(buf);
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
}

function float32ToBuffer(f32) {
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function putMemCache(key, vec) {
  if (_memVecCache.size >= MAX_MEM_VEC_CACHE) {
    const firstKey = _memVecCache.keys().next().value;
    if (firstKey !== undefined) _memVecCache.delete(firstKey);
  }
  _memVecCache.set(key, vec);
}

async function fetchGeminiEmbeddings(texts, apiKey) {
  if (Date.now() < _geminiCooldownUntil) throw new Error('Gemini embed cooldown active (429)');
  const out = [];
  for (let i = 0; i < texts.length; i += 60) {
    if (i > 0) await new Promise((r) => setTimeout(r, 400));
    const chunk = texts.slice(i, i + 60);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBED_MODEL}:batchEmbedContents?key=${encodeURIComponent(apiKey)}`;
    let data = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          requests: chunk.map((text) => ({
            model: `models/${GEMINI_EMBED_MODEL}`,
            content: { parts: [{ text: cleanSemanticText(text).slice(0, 600) }] },
            taskType: 'SEMANTIC_SIMILARITY',
            outputDimensionality: GEMINI_EMBED_DIM,
          })),
        }),
      });
      if (res.ok) {
        data = await res.json();
        break;
      }
      if (res.status === 429) {
        _geminiCooldownUntil = Date.now() + 90_000;
        throw new Error('Gemini embed HTTP 429');
      }
      if (res.status === 503 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw new Error(`Gemini embed HTTP ${res.status}`);
    }
    const embs = data?.embeddings || [];
    if (embs.length !== chunk.length) throw new Error('Gemini embed length mismatch');
    for (const e of embs) out.push(normalizeVector(e.values));
  }
  return out;
}

async function fetchBgeEmbeddings(texts, apiKey) {
  if (Date.now() < _bgeCooldownUntil) throw new Error('BGE embed cooldown active');
  const out = [];
  for (let i = 0; i < texts.length; i += 32) {
    if (i > 0) await new Promise((r) => setTimeout(r, 450));
    const chunk = texts.slice(i, i + 32).map((t) => cleanSemanticText(t).slice(0, 600));
    const res = await fetch('https://freeinference.org/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(12_000),
      body: JSON.stringify({ model: BGE_EMBED_MODEL, input: chunk }),
    });
    if (!res.ok) {
      if (res.status === 429 || res.status >= 500) _bgeCooldownUntil = Date.now() + 90_000;
      throw new Error(`FreeInference embed HTTP ${res.status}`);
    }
    const data = await res.json();
    const embs = (data?.data || []).map((d) => d.embedding);
    if (embs.length !== chunk.length) throw new Error('FreeInference embed length mismatch');
    for (const e of embs) out.push(normalizeVector(e));
  }
  return out;
}

/**
 * Batch-embed strings with persistent SQLite + LRU Float32 cache (supports gemini:256 and bge-m3:1024).
 */
export async function embedTextsCached(texts, { dbPath = DEFAULT_VEC_DB, offlineOnly = false, embedFn = null, backend = 'gemini' } = {}) {
  const isBge = backend === 'bge-m3';
  const expectedDim = isBge ? BGE_EMBED_DIM : GEMINI_EMBED_DIM;
  const modelKey = isBge ? `${BGE_EMBED_MODEL}:${BGE_EMBED_DIM}` : `${GEMINI_EMBED_MODEL}:${GEMINI_EMBED_DIM}`;
  const cleaned = texts.map((t) => cleanSemanticText(t));
  const hashes = cleaned.map((t) => hashText(t));
  const result = new Array(cleaned.length).fill(null);
  const missingIdx = [];
  const missingTexts = [];

  let db = null;
  try {
    db = openVecDb(dbPath);
    const sel = db.prepare('SELECT vec FROM vec_cache WHERE model = ? AND text_hash = ?');
    for (let i = 0; i < cleaned.length; i++) {
      if (!cleaned[i]) continue;
      const mKey = `${modelKey}:${hashes[i]}`;
      const mem = _memVecCache.get(mKey);
      if (mem) {
        result[i] = mem;
        continue;
      }
      const row = sel.get(modelKey, hashes[i]);
      if (row?.vec) {
        const f32 = normalizeVector(bufferToFloat32(row.vec));
        if (f32.length === expectedDim) {
          putMemCache(mKey, f32);
          result[i] = f32;
          continue;
        }
      }
      missingIdx.push(i);
      missingTexts.push(cleaned[i]);
    }

    const noModel = offlineOnly || process.env.AUTOAPPLY_NO_MODEL === '1' || process.env.AUTOAPPLY_SEMANTIC_OFFLINE === '1';
    if (missingTexts.length && !noModel) {
      ensureEnvLoaded();
      let fetched = null;
      if (typeof embedFn === 'function') {
        fetched = await embedFn(missingTexts);
      } else if (isBge) {
        const bgeKey = getFreeInferenceApiKey();
        if (bgeKey) {
          try { fetched = await fetchBgeEmbeddings(missingTexts, bgeKey); } catch { fetched = null; }
        }
      } else if (process.env.GEMINI_API_KEY) {
        try {
          fetched = await fetchGeminiEmbeddings(missingTexts, process.env.GEMINI_API_KEY);
        } catch {
          fetched = null;
        }
      }
      if (Array.isArray(fetched) && fetched.length === missingTexts.length) {
        const ins = db.prepare(`INSERT INTO vec_cache (model, text_hash, norm_text, vec, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(model, text_hash) DO UPDATE SET vec = excluded.vec`);
        const nowIso = new Date().toISOString();
        for (let k = 0; k < missingIdx.length; k++) {
          const idx = missingIdx[k];
          const vec = normalizeVector(fetched[k]);
          if (vec.length !== expectedDim) continue;
          result[idx] = vec;
          putMemCache(`${modelKey}:${hashes[idx]}`, vec);
          try {
            ins.run(modelKey, hashes[idx], cleaned[idx].slice(0, 300), float32ToBuffer(vec), nowIso);
          } catch {}
        }
      }
    }
  } finally {
    if (db) try { db.close(); } catch {}
  }
  return result;
}

function loadPrototypesSync(prototypesPath = DEFAULT_PROTOTYPES_PATH) {
  const cached = _prototypesByPath.get(prototypesPath);
  if (cached) return cached;
  if (!fs.existsSync(prototypesPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(prototypesPath, 'utf8'));
    if (parsed?.dim && Array.isArray(parsed?.intents) && parsed.intents.length) {
      const obj = {
        ...parsed,
        intents: parsed.intents.map((it) => ({ ...it, vec: Float32Array.from(it.vec) })),
        titlePos: (parsed.titlePos || []).map((t) => ({ ...t, vec: Float32Array.from(t.vec) })),
        titleNeg: (parsed.titleNeg || []).map((t) => ({ ...t, vec: Float32Array.from(t.vec) })),
        roleArchetypes: (parsed.roleArchetypes || []).map((r) => ({ ...r, vec: Float32Array.from(r.vec) })),
        profilePos: (parsed.profilePos || []).map((p) => ({ ...p, vec: Float32Array.from(p.vec) })),
        profileNeg: (parsed.profileNeg || []).map((n) => ({ ...n, vec: Float32Array.from(n.vec) })),
      };
      _prototypesByPath.set(prototypesPath, obj);
      return obj;
    }
  } catch {}
  return null;
}

/**
 * Load or build compact semantic prototype JSONs (supports backend: 'gemini' or 'bge-m3').
 */
export async function ensureSemanticPrototypes({ prototypesPath = DEFAULT_PROTOTYPES_PATH, backend = 'gemini', rebuild = false } = {}) {
  const isBge = backend === 'bge-m3';
  const targetPath = isBge && prototypesPath === DEFAULT_PROTOTYPES_PATH ? DEFAULT_BGE_PROTOTYPES_PATH : prototypesPath;
  const expectedDim = isBge ? BGE_EMBED_DIM : GEMINI_EMBED_DIM;
  if (!rebuild) {
    const loaded = loadPrototypesSync(targetPath);
    if (loaded?.roleArchetypes?.length && loaded.dim === expectedDim) return loaded;
  }
  ensureEnvLoaded();
  if (!isBge && !process.env.GEMINI_API_KEY) return loadPrototypesSync(targetPath);
  if (isBge && !getFreeInferenceApiKey()) return loadPrototypesSync(targetPath);

  const existingByText = new Map();
  const prev = loadPrototypesSync(targetPath);
  if (prev && prev.dim === expectedDim) {
    for (const arr of [prev.intents, prev.titlePos, prev.titleNeg, prev.roleArchetypes, prev.profilePos, prev.profileNeg]) {
      for (const entry of (arr || [])) {
        if (entry?.text && entry?.vec?.length === expectedDim) {
          existingByText.set(cleanSemanticText(entry.text).toLowerCase(), entry.vec);
        }
      }
    }
  }

  const allItems = [];
  for (const [intent, examples] of Object.entries(QA_INTENT_SPECS)) {
    for (const ex of examples) allItems.push({ kind: 'intent', intent, text: ex });
  }
  for (const t of TITLE_POS_EXAMPLES) allItems.push({ kind: 'titlePos', text: t });
  for (const t of TITLE_NEG_EXAMPLES) allItems.push({ kind: 'titleNeg', text: t });
  for (const [arch, examples] of Object.entries(ROLE_ARCHETYPE_SPECS)) {
    for (const ex of examples) allItems.push({ kind: 'roleArchetype', arch, text: ex });
  }
  for (const t of CANDIDATE_PROFILE_ANCHORS) allItems.push({ kind: 'profilePos', text: t });
  for (const t of OUT_OF_STACK_ROLE_ANCHORS) allItems.push({ kind: 'profileNeg', text: t });

  const vecs = allItems.map((it) => existingByText.get(cleanSemanticText(it.text).toLowerCase()) || null);
  const missIdx = [];
  const missTexts = [];
  vecs.forEach((v, i) => { if (!v) { missIdx.push(i); missTexts.push(allItems[i].text); } });
  if (missTexts.length) {
    const fetched = await embedTextsCached(missTexts, { backend }).catch(() => []);
    for (let k = 0; k < missIdx.length; k++) {
      if (fetched[k]?.length === expectedDim) vecs[missIdx[k]] = fetched[k];
    }
  }
  if (vecs.some((v) => !v)) return prev;
  const pack = {
    version: 2,
    model: isBge ? BGE_EMBED_MODEL : GEMINI_EMBED_MODEL,
    dim: expectedDim,
    builtAt: new Date().toISOString(),
    intents: [],
    titlePos: [],
    titleNeg: [],
    roleArchetypes: [],
    profilePos: [],
    profileNeg: [],
  };
  for (let i = 0; i < allItems.length; i++) {
    const it = allItems[i];
    const vecArr = Array.from(vecs[i], (v) => Number(v.toFixed(5)));
    if (it.kind === 'intent') pack.intents.push({ intent: it.intent, text: it.text, vec: vecArr });
    else if (it.kind === 'titlePos') pack.titlePos.push({ text: it.text, vec: vecArr });
    else if (it.kind === 'titleNeg') pack.titleNeg.push({ text: it.text, vec: vecArr });
    else if (it.kind === 'roleArchetype') pack.roleArchetypes.push({ arch: it.arch, text: it.text, vec: vecArr });
    else if (it.kind === 'profilePos') pack.profilePos.push({ text: it.text, vec: vecArr });
    else pack.profileNeg.push({ text: it.text, vec: vecArr });
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify(pack), 'utf8');
  _prototypesByPath.delete(targetPath);
  return loadPrototypesSync(targetPath);
}

async function resolveVectorsAndProtos(texts, { dbPath = DEFAULT_VEC_DB, prototypesPath = DEFAULT_PROTOTYPES_PATH, offlineOnly = false, embedFn = null } = {}) {
  if (offlineOnly || process.env.AUTOAPPLY_NO_MODEL === '1' || process.env.AUTOAPPLY_SEMANTIC_OFFLINE === '1') {
    return { backend: 'offline', protos: null, vecs: new Array(texts.length).fill(null) };
  }
  ensureEnvLoaded();
  if (typeof embedFn === 'function') {
    const protos = await ensureSemanticPrototypes({ prototypesPath, backend: 'gemini' }).catch(() => null);
    const vecs = protos ? await embedTextsCached(texts, { dbPath, offlineOnly: false, embedFn, backend: 'gemini' }).catch(() => new Array(texts.length).fill(null)) : new Array(texts.length).fill(null);
    return { backend: 'gemini', protos, vecs };
  }
  // 1. Prefer Gemini 256d when v2 roleArchetypes exist & not in 429 cooldown
  const gemProtos = loadPrototypesSync(prototypesPath);
  if (gemProtos?.roleArchetypes?.length && process.env.GEMINI_API_KEY && Date.now() >= _geminiCooldownUntil) {
    const vecs = await embedTextsCached(texts, { dbPath, backend: 'gemini' }).catch(() => []);
    if (vecs.some(Boolean)) return { backend: 'gemini', protos: gemProtos, vecs };
  }
  // 2. Fallback to BGE-M3 1024d (freeinference.org) when Gemini hits 429 or v2 missing
  const bgeProtos = loadPrototypesSync(DEFAULT_BGE_PROTOTYPES_PATH) || await ensureSemanticPrototypes({ backend: 'bge-m3' }).catch(() => null);
  if (bgeProtos?.roleArchetypes?.length && getFreeInferenceApiKey() && Date.now() >= _bgeCooldownUntil) {
    const vecs = await embedTextsCached(texts, { dbPath, backend: 'bge-m3' }).catch(() => []);
    if (vecs.some(Boolean)) return { backend: 'bge-m3', protos: bgeProtos, vecs };
  }
  return { backend: 'offline', protos: null, vecs: new Array(texts.length).fill(null) };
}

/**
 * Pure-JS zero-network SIF-salience word + bigram + char-3gram sparse tokenizer (Arora et al. ICLR 2017).
 */
const LOW_SALIENCE_TOKENS = new Set(['engineer', 'developer', 'software', 'applied', 'remote', 'global', 'years', 'experience', 'work', 'role', 'position', 'job', 'team', 'company', 'this', 'your', 'with', 'for', 'the', 'and', 'you', 'are', 'in', 'to', 'of', 'a', 'or']);
const HIGH_SALIENCE_TOKENS = new Set(['cmo', 'cfo', 'cpto', 'coo', 'cro', 'cofounder', 'noc', 'avp', 'assurance', 'credit', 'music', 'tutor', 'salesforce', 'plc', 'civils', 'gtm', 'sysadmin', 'administrator', 'supervisor', 'pyspark', 'kafka', 'snowflake', 'grafana', 'splunk', 'liquibase', 'jenkins', 'resign', 'discharged', 'observability', 'notice', 'sponsorship', 'itar', 'export', 'clearance', 'confidential', 'period', 'backend', 'fullstack', 'frontend', 'devops', 'sre', 'appsec']);

function charNgramTokens(str) {
  const clean = cleanSemanticText(str).toLowerCase();
  const s = ` ${clean} `;
  const map = new Map();
  const words = clean.replace(/[^a-z0-9+.#-]+/g, ' ').split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const wt = HIGH_SALIENCE_TOKENS.has(w) ? 2.6 : LOW_SALIENCE_TOKENS.has(w) ? 0.5 : 1.5;
    map.set(`w:${w}`, (map.get(`w:${w}`) || 0) + wt);
    if (i + 1 < words.length) {
      map.set(`b:${w}_${words[i + 1]}`, (map.get(`b:${w}_${words[i + 1]}`) || 0) + 2.4);
    }
  }
  for (let i = 0; i <= s.length - 3; i++) {
    const g = s.slice(i, i + 3);
    map.set(`g:${g}`, (map.get(`g:${g}`) || 0) + 0.7);
  }
  return map;
}

/**
 * ColBERT-style late-interaction MaxSim stack alignment over verified vs out-of-stack skill facets.
 */
const VERIFIED_STACK_FACETS = [
  { re: /\b(?:pyspark|apache\s+spark|spark|kafka|snowflake|azure|hive|etl|data\s+warehouse|data\s+pipeline)\b/i, w: 32 },
  { re: /\b(?:python|java|spring\s*boot|microservices|rest\s+api|distributed\s+systems|oauth|rbac|liquibase)\b/i, w: 32 },
  { re: /\b(?:react|node\.?js|typescript|javascript|angular|express|websockets?|full[\s-]?stack)\b/i, w: 26 },
  { re: /\b(?:tensorflow|scikit-?learn|xgboost|machine\s+learning|llm|rag|ai\s+agent|genai|applied\s+ai)\b/i, w: 28 },
  { re: /\b(?:gcp|jenkins|ci\/cd|grafana|splunk|linux|observability|sql|mongodb|mysql)\b/i, w: 22 },
  { re: /\b(?:c\+\+|kotlin|jetpack\s*compose|android|systems|multithreading)\b/i, w: 18 },
];
const MISMATCH_STACK_FACETS = [
  { re: /\b(?:embedded|firmware|rtos|microcontroller|5g\s+ran|bare[\s-]?metal|verilog|vhdl|fpga|asic|wafer|semiconductor|outside[\s-]*plant|protection\s+engineer)\b/i, w: 85 },
  { re: /\b(?:salesforce|sap|workday|servicenow|hubspot|oracle\s+erp|dynamics\s*365)\b/i, w: 90 },
  { re: /\b(?:cofounder|co-?founder|cmo|cfo|cpto|coo|credit\s+analytics|client\s+assurance|music\s+programmer|\bavp\b|\bnoc\b|\bgtm\b|go[\s-]*to[\s-]*market|system(?:s)?\s+administrator|field\s+engineering\s+supervisor|gameplay\s+programmer|sound\s+programmer|character\s+technical\s+director)\b/i, w: 110 },
];

export function computeRoleStackMaxSim(text) {
  let score = 0;
  for (const f of VERIFIED_STACK_FACETS) if (f.re.test(text)) score += f.w;
  for (const m of MISMATCH_STACK_FACETS) if (m.re.test(text)) score -= m.w;
  return score;
}

function sparseCosine(a, b) {
  if (!a.size || !b.size) return 0;
  let dot = 0, na = 0, nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of small) {
    const bv = big.get(k);
    if (bv) dot += v * bv;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/**
 * Guard against vague generic labels ("Additional information", "Comments") hijacking semantic intent/QA matching.
 */
export function isVagueGenericLabel(label) {
  const clean = cleanSemanticText(label).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length < 4) return true;
  return /^(?:additional information|additional comments|comments|other|notes|details|description|summary|unknown|field|question|select|choose|enter value)$/.test(clean);
}

/**
 * Classify unseen Q&A questions into canonical candidate-truth intents using cached embeddings (+ BGE-M3 + offline SIF fallback).
 */
export async function classifyQuestionIntentsBatch(questions, { dbPath = DEFAULT_VEC_DB, prototypesPath = DEFAULT_PROTOTYPES_PATH, offlineOnly = false, embedFn = null } = {}) {
  const { backend, protos, vecs } = await resolveVectorsAndProtos(questions, { dbPath, prototypesPath, offlineOnly, embedFn });
  const isBge = backend === 'bge-m3';

  return questions.map((rawQ, idx) => {
    const cleanQ = cleanSemanticText(rawQ);
    if (!cleanQ || isVagueGenericLabel(cleanQ)) {
      return { intent: null, similarity: 0, margin: 0, method: 'abstained_vague' };
    }
    const qVec = vecs[idx];
    const qSparse = charNgramTokens(cleanQ);
    if (qVec && protos?.intents?.length && qVec.length === protos.dim) {
      const intentBest = new Map();
      for (const proto of protos.intents) {
        const denseS = dotCosine(qVec, proto.vec);
        const lexS = sparseCosine(qSparse, charNgramTokens(proto.text));
        const s = 0.85 * denseS + 0.15 * lexS;
        if (s > (intentBest.get(proto.intent) ?? -1)) intentBest.set(proto.intent, s);
      }
      const ranked = [...intentBest.entries()].sort((a, b) => b[1] - a[1]);
      const [topIntent, topSim] = ranked[0] || [null, 0];
      const secondSim = ranked[1]?.[1] ?? 0;
      const margin = topSim - secondSim;
      const isNarrativeLabel = /\b(?:tell us about|describe|walk us through|explain how|most challenging|built at|project|why are you excited|why do you want)\b/i.test(cleanQ);
      const minSim = topIntent === 'conditional_please_specify' ? (isBge ? 0.65 : 0.78) : (isBge ? 0.58 : 0.72);
      if (topIntent === 'narrative_essay_open' || (isNarrativeLabel && topIntent !== 'former_employee' && topIntent !== 'publications_honest')) {
        return { intent: null, similarity: Number(topSim.toFixed(4)), margin: Number(margin.toFixed(4)), topCandidate: 'narrative_essay_open', method: `${backend}_essay_abstain` };
      }
      if (topIntent && topSim >= minSim && margin >= 0.025) {
        return { intent: topIntent, similarity: Number(topSim.toFixed(4)), margin: Number(margin.toFixed(4)), method: backend };
      }
      return { intent: null, similarity: Number((topSim || 0).toFixed(4)), margin: Number(margin.toFixed(4)), topCandidate: topIntent, method: `${backend}_abstained` };
    }

    // Offline pure-JS SIF + bigram + char-3gram prototype fallback
    const intentBest = new Map();
    for (const [intent, examples] of Object.entries(QA_INTENT_SPECS)) {
      for (const ex of examples) {
        const s = sparseCosine(qSparse, charNgramTokens(ex));
        if (s > (intentBest.get(intent) ?? -1)) intentBest.set(intent, s);
      }
    }
    const ranked = [...intentBest.entries()].sort((a, b) => b[1] - a[1]);
    const [topIntent, topSim] = ranked[0] || [null, 0];
    const secondSim = ranked[1]?.[1] ?? 0;
    const margin = topSim - secondSim;
    const isNarrativeLabel = /\b(?:tell us about|describe|walk us through|explain how|most challenging|built at|project|why are you excited|why do you want)\b/i.test(cleanQ);
    if (topIntent === 'narrative_essay_open' || (isNarrativeLabel && topIntent !== 'former_employee' && topIntent !== 'publications_honest')) {
      return { intent: null, similarity: Number((topSim || 0).toFixed(4)), margin: Number(margin.toFixed(4)), topCandidate: 'narrative_essay_open', method: 'offline_essay_abstain' };
    }
    if (topIntent && topSim >= 0.56 && margin >= 0.04) {
      return { intent: topIntent, similarity: Number(topSim.toFixed(4)), margin: Number(margin.toFixed(4)), method: 'offline_idf' };
    }
    return { intent: null, similarity: Number((topSim || 0).toFixed(4)), margin: Number(margin.toFixed(4)), method: 'offline_abstained' };
  });
}

/**
 * Semantic Job Title classification (SWE/Data/ML/DevOps vs Non-Tech) across Gemini / BGE-M3 / offline SIF.
 */
export async function classifyJobTitlesBatch(titles, { dbPath = DEFAULT_VEC_DB, prototypesPath = DEFAULT_PROTOTYPES_PATH, offlineOnly = false, embedFn = null } = {}) {
  const cleanedTitles = titles.map((t) => stripTitleBoilerplate(t));
  const { backend, protos, vecs } = await resolveVectorsAndProtos(cleanedTitles, { dbPath, prototypesPath, offlineOnly, embedFn });
  const isBge = backend === 'bge-m3';

  return cleanedTitles.map((cleanTitle, idx) => {
    const qVec = vecs[idx];
    const qSparse = charNgramTokens(cleanTitle);
    if (qVec && protos?.titlePos?.length && protos?.titleNeg?.length && qVec.length === protos.dim) {
      let posMax = -1, negMax = -1, bestPos = '', bestNeg = '';
      for (const p of protos.titlePos) {
        const s = 0.85 * dotCosine(qVec, p.vec) + 0.15 * sparseCosine(qSparse, charNgramTokens(p.text));
        if (s > posMax) { posMax = s; bestPos = p.text; }
      }
      for (const n of protos.titleNeg) {
        const s = 0.85 * dotCosine(qVec, n.vec) + 0.15 * sparseCosine(qSparse, charNgramTokens(n.text));
        if (s > negMax) { negMax = s; bestNeg = n.text; }
      }
      const margin = posMax - negMax;
      const facetScore = computeRoleStackMaxSim(cleanTitle);
      const negFloor = isBge ? 0.52 : 0.78;
      const isSemanticNonTech = facetScore <= -80 || (negMax >= negFloor && margin <= -0.02) || (isBge && margin <= -0.055);
      return {
        title: cleanTitle,
        allowed: !isSemanticNonTech,
        posSim: Number(posMax.toFixed(4)),
        negSim: Number(negMax.toFixed(4)),
        margin: Number(margin.toFixed(4)),
        matchedNeg: isSemanticNonTech ? bestNeg : null,
        method: backend,
      };
    }

    // Offline lightweight SIF + bigram + facet MaxSim fallback
    let posMax = 0, negMax = 0;
    for (const p of TITLE_POS_EXAMPLES) posMax = Math.max(posMax, sparseCosine(qSparse, charNgramTokens(p)));
    for (const n of TITLE_NEG_EXAMPLES) negMax = Math.max(negMax, sparseCosine(qSparse, charNgramTokens(n)));
    const margin = posMax - negMax;
    const facetScore = computeRoleStackMaxSim(cleanTitle);
    const isSemanticNonTech = facetScore <= -80 || (negMax >= 0.40 && margin <= -0.08) || (negMax >= 0.25 && margin <= -0.10);
    return {
      title: cleanTitle,
      allowed: !isSemanticNonTech,
      posSim: Number(posMax.toFixed(4)),
      negSim: Number(negMax.toFixed(4)),
      margin: Number(margin.toFixed(4)),
      method: 'offline_idf',
    };
  });
}

/**
 * Grounded resolver for multi-checkbox questions (subdomains, engineering areas, languages, cloud platforms, locations).
 */
export function resolveGroundedMultiCheckbox(questionLabel, choiceLabel, candidate = {}) {
  const q = cleanSemanticText(questionLabel).toLowerCase();
  const c = cleanSemanticText(choiceLabel).toLowerCase();
  if (!q || !c) return null;

  const isMultiDomainQ = /\b(subdomains?|areas?\s+of\s+(?:engineering|interest|expertise|focus)|programming\s+languages?|languages?\s+(?:do\s+you|you\s+feel|used)|cloud\s+(?:infrastructure\s+)?platforms?|tech(?:nology)?\s+stack|technologies|skills?|frameworks?)\b/i.test(q);
  const isLocationMultiQ = /\b(locations?|offices?|preferred\s+.*office)\b/i.test(q);

  if (isLocationMultiQ) {
    const match = /\b(bengaluru|bangalore|india|remote)\b/i.test(c) && !/\b(usa|united\s+states|uk|london|new\s+york|san\s+francisco|california|austin|seattle|singapore|canada|dubai|germany|berlin)\b/i.test(c);
    return { matched: match, rule: 'semantic.multiCheckbox.location' };
  }

  if (!isMultiDomainQ) return null;

  const verifiedSkills = new Set(
    [...(candidate.skills || []), ...(candidate.professional?.skills || [])].map((s) => cleanSemanticText(s).toLowerCase())
  );
  // Explicit grounded domain/tech capabilities proven by candidate.json experience + projects + skills
  const groundedPatterns = [
    /\b(python|java|scala|kotlin|c\+\+|sql|javascript|js)\b/i,
    /\b(spring\s*boot|react|node\.?js|express|django|flask|angular|jetpack\s*compose)\b/i,
    /\b(pyspark|spark|kafka|snowflake|azure|gcp|google\s+cloud|hive|mongodb|mysql|sqlite|etl|data\s+(?:engineering|pipelines?|warehous(?:e|ing)|infrastructure|analytics))\b/i,
    /\b(tensorflow|scikit-?learn|pandas|numpy|xgboost|machine\s+learning|applied\s+ai|ai\s+systems?|ml\s+systems?|mlops|ai\s+agents?|llm|rag)\b/i,
    /\b(backend|back-?end|distributed\s+systems?|api|microservices?|full[\s-]?stack|fullstack|software\s+engineering|platform\s+engineering|cloud\s+engineering|systems?|devsecops|oauth|rbac|ci\/cd|jenkins|grafana|splunk|linux|unix|git|websockets?)\b/i,
  ];
  const unverifiedBlock = /\b(rust|golang|\bgo\b|ruby|php|swift|flutter|dart|c#|dotnet|\.net|aws|amazon\s+web\s+services|kubernetes|k8s|terraform|ios|sap|salesforce|selenium|matlab|r\s+programming|haskell|elixir|clojure|perl|indesign|photoshop|illustrator|figma|tableau|hardware|embedded|firmware|verilog|vhdl|fpga|asic|robotics|blockchain|solidity|unity|unreal|product\s+management|sales|marketing)\b/i;

  if (unverifiedBlock.test(c)) return { matched: false, rule: 'semantic.multiCheckbox.unverifiedFalse' };
  const exactSkill = verifiedSkills.has(c) || [...verifiedSkills].some((sk) => sk.length >= 3 && (c === sk || new RegExp(`(?:^|[^a-z0-9])${sk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i').test(c)));
  const patternMatch = groundedPatterns.some((re) => re.test(c));
  return { matched: Boolean(exactSkill || patternMatch), rule: (exactSkill || patternMatch) ? 'semantic.multiCheckbox.groundedTrue' : 'semantic.multiCheckbox.groundedFalse' };
}

/**
 * Synchronously pick best role resume archetype using cached 256-dim vector (when in RAM) + sparse hybrid similarity.
 */
export function pickBestRoleArchetypeSync(context = {}, { prototypesPath = DEFAULT_PROTOTYPES_PATH } = {}) {
  const rawText = cleanSemanticText(`${stripTitleBoilerplate(context?.title || '')} ${String(context?.description || '').slice(0, 320)}`);
  if (!rawText) return { role: 'MASTER', score: 0, margin: 0, method: 'empty' };
  const protos = loadPrototypesSync(prototypesPath);
  const qSparse = charNgramTokens(rawText);
  const mKey = `${GEMINI_EMBED_MODEL}:${GEMINI_EMBED_DIM}:${hashText(rawText)}`;
  const cachedVec = _memVecCache.get(mKey) || null;

  const archBest = new Map();
  if (cachedVec && protos?.roleArchetypes?.length) {
    for (const r of protos.roleArchetypes) {
      const s = 0.8 * dotCosine(cachedVec, r.vec) + 0.2 * sparseCosine(qSparse, charNgramTokens(r.text));
      if (s > (archBest.get(r.arch) ?? -1)) archBest.set(r.arch, s);
    }
  } else {
    for (const [arch, examples] of Object.entries(ROLE_ARCHETYPE_SPECS)) {
      for (const ex of examples) {
        const s = sparseCosine(qSparse, charNgramTokens(ex));
        if (s > (archBest.get(arch) ?? -1)) archBest.set(arch, s);
      }
    }
  }
  const ranked = [...archBest.entries()].sort((a, b) => b[1] - a[1]);
  const [role, bestScore] = ranked[0] || ['GENERAL_SWE', 0];
  const secondScore = ranked[1]?.[1] ?? 0;
  return {
    role: bestScore >= 0.22 ? role : 'GENERAL_SWE',
    score: Number((bestScore || 0).toFixed(4)),
    margin: Number(((bestScore || 0) - secondScore).toFixed(4)),
    method: cachedVec ? 'hybrid_vec256' : 'offline_idf',
  };
}

/**
 * Batch semantic role archetype + candidate profile alignment ranking (hybrid dense 256-dim + lexical sparse).
 */
export async function classifyRoleArchetypesBatch(jobs, { dbPath = DEFAULT_VEC_DB, prototypesPath = DEFAULT_PROTOTYPES_PATH, offlineOnly = false, embedFn = null } = {}) {
  const inputs = jobs.map((j) => cleanSemanticText(`${stripTitleBoilerplate(j?.title || '')} ${String(j?.description || '').slice(0, 320)}`));
  const { backend, protos, vecs } = await resolveVectorsAndProtos(inputs, { dbPath, prototypesPath, offlineOnly, embedFn });
  const isBge = backend === 'bge-m3';

  return inputs.map((text, idx) => {
    if (!text) return { bestArchetype: 'MASTER', profileFitBonus: 0, posSim: 0, negSim: 0, method: 'empty' };
    const qVec = vecs[idx];
    const qSparse = charNgramTokens(text);
    const facetMaxSim = computeRoleStackMaxSim(text);

    if (qVec && protos?.roleArchetypes?.length && qVec.length === protos.dim) {
      const archBest = new Map();
      for (const r of protos.roleArchetypes) {
        const s = 0.8 * dotCosine(qVec, r.vec) + 0.2 * sparseCosine(qSparse, charNgramTokens(r.text));
        if (s > (archBest.get(r.arch) ?? -1)) archBest.set(r.arch, s);
      }
      const rankedArch = [...archBest.entries()].sort((a, b) => b[1] - a[1]);
      let posMax = -1;
      for (const p of (protos.profilePos || [])) posMax = Math.max(posMax, dotCosine(qVec, p.vec));
      let negMax = -1;
      for (const n of (protos.profileNeg || [])) negMax = Math.max(negMax, dotCosine(qVec, n.vec));
      const margin = posMax - negMax;
      const embBonus = Math.round(margin * (isBge ? 900 : 1800));
      const profileFitBonus = Math.max(-160, Math.min(240, embBonus + facetMaxSim));
      const oosFloor = isBge ? 0.58 : 0.85;
      return {
        bestArchetype: rankedArch[0]?.[0] || 'GENERAL_SWE',
        archetypeScore: Number((rankedArch[0]?.[1] || 0).toFixed(4)),
        profileFitBonus,
        facetMaxSim,
        posSim: Number((posMax > 0 ? posMax : 0).toFixed(4)),
        negSim: Number((negMax > 0 ? negMax : 0).toFixed(4)),
        margin: Number(margin.toFixed(4)),
        outOfStack: facetMaxSim <= -80 || (negMax >= oosFloor && margin <= -0.03),
        method: `${backend}_role`,
      };
    }

    const syncRes = pickBestRoleArchetypeSync({ title: text }, { prototypesPath });
    let posMax = 0, negMax = 0;
    for (const p of CANDIDATE_PROFILE_ANCHORS) posMax = Math.max(posMax, sparseCosine(qSparse, charNgramTokens(p)));
    for (const n of OUT_OF_STACK_ROLE_ANCHORS) negMax = Math.max(negMax, sparseCosine(qSparse, charNgramTokens(n)));
    const margin = posMax - negMax;
    const profileFitBonus = Math.max(-160, Math.min(240, Math.round(margin * 350) + facetMaxSim));
    return {
      bestArchetype: syncRes.role,
      archetypeScore: syncRes.score,
      profileFitBonus,
      facetMaxSim,
      posSim: Number(posMax.toFixed(4)),
      negSim: Number(negMax.toFixed(4)),
      margin: Number(margin.toFixed(4)),
      outOfStack: facetMaxSim <= -80 || (negMax >= 0.40 && margin <= -0.10),
      method: 'offline_role',
    };
  });
}

if (process.argv[1] === __filename && process.argv.includes('--build-prototypes')) {
  const bgeIdx = process.argv.indexOf('--backend');
  const backend = bgeIdx >= 0 && process.argv[bgeIdx + 1] ? process.argv[bgeIdx + 1] : 'both';
  const out = {};
  if (backend === 'gemini' || backend === 'both') {
    const res = await ensureSemanticPrototypes({ backend: 'gemini', rebuild: true }).catch(() => null);
    out.gemini = { built: Boolean(res?.roleArchetypes?.length), intents: res?.intents?.length || 0, roles: res?.roleArchetypes?.length || 0, bytes: fs.existsSync(DEFAULT_PROTOTYPES_PATH) ? fs.statSync(DEFAULT_PROTOTYPES_PATH).size : 0 };
  }
  if (backend === 'bge-m3' || backend === 'both') {
    const resB = await ensureSemanticPrototypes({ backend: 'bge-m3', rebuild: true }).catch(() => null);
    out.bgeM3 = { built: Boolean(resB?.roleArchetypes?.length), intents: resB?.intents?.length || 0, roles: resB?.roleArchetypes?.length || 0, bytes: fs.existsSync(DEFAULT_BGE_PROTOTYPES_PATH) ? fs.statSync(DEFAULT_BGE_PROTOTYPES_PATH).size : 0 };
  }
  console.log(JSON.stringify(out, null, 2));
}
