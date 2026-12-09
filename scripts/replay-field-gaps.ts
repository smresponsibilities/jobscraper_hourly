import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import { classifyAtsField } from '../src/autoapply/classifier.js';
import { resolveCandidateAnswer } from '../src/autoapply/answers.js';
import { QaSemanticCache } from '../src/autoapply/answers/qa-cache.js';
import {
  resolveUnresolvedFieldsBatch,
  type LlmFieldDecision,
  type ResolverControlType,
  type UnresolvedPageField,
} from '../src/autoapply/answers/llm-field-resolver.js';
import type { CandidateExtendedProfile } from '../src/autoapply/types.js';

interface FailedActionEntry {
  question?: string;
  category?: string;
  error?: string;
}

interface DomGapFieldEntry {
  tag?: string;
  type?: string;
  name?: string;
  label?: string;
  required?: boolean;
  invalid?: boolean;
  validationMessage?: string;
  options?: string[];
}

interface FieldGapLogRow {
  runId?: string;
  ts?: string;
  ats: string;
  company?: string;
  url?: string;
  step?: number;
  failedActions?: FailedActionEntry[];
  domGapFields?: DomGapFieldEntry[];
  // Legacy / flat FieldGapRecord fallback fields
  question?: string;
  label?: string;
  name?: string;
  id?: string;
  controlType?: string;
  category?: string;
  required?: boolean;
  status?: string;
  options?: string[];
  reason?: string;
}

interface NormalizedGapItem {
  ats: string;
  url: string;
  company?: string;
  question: string;
  name: string;
  id: string;
  controlType: string;
  category: string;
  options: string[];
}

interface BaselineMetrics {
  generatedAt: string;
  sourceFile: string;
  sourceSha256: string;
  totalRows: number;
  requiredFailures: number;
  unknownRequiredFailures: number;
  resolvedByReplay: number;
  replayResolutionRate: number;
  byAts: Record<string, { requiredFailures: number; unknownFailures: number; resolvedByReplay: number }>;
  topUnresolvedQuestions: Array<{ question: string; count: number }>;
}

const GAPS_PATH = path.resolve(process.cwd(), process.env.FIELD_GAPS_PATH ?? 'out/field-gaps.jsonl');
const BASELINE_PATH = path.resolve(process.cwd(), 'tests/baselines/field-gaps.baseline.json');

// Minimal deterministic profile used for reproducible offline replay.
// Deliberately leaves optional workAuthorization booleans undefined to catch null-leak regressions.
const REPLAY_PROFILE: CandidateExtendedProfile = {
  skills: ['TypeScript', 'Playwright', 'Node.js', 'SQL'],
  personal: {
    firstName: 'Aarav',
    lastName: 'Sharma',
    email: 'aarav.sharma@example.com',
    phone: '+91-9876543210',
    city: 'Bangalore',
    state: 'Karnataka',
    country: 'India',
    postalCode: '560001',
  },
  professional: {
    skills: ['TypeScript', 'Playwright', 'Node.js', 'SQL'],
    noticePeriodDays: 30,
    totalYearsExperience: undefined,
    workPreference: 'hybrid',
  },
  compensation: {
    expectedSalaryINR: 1200000,
    currentSalaryINR: 1044000,
    variablePayINR: 0,
    monthlySalaryINR: 100000,
    currency: 'INR',
  },
  languages: ['English', 'Hindi'],
  unlistedSkillYears: 0,
  referralSources: ['LinkedIn', 'Job Board'],
  applicationPreferences: {
    demographicDisclosure: 'prefer_not_to_disclose',
  },
  education: [
    {
      school: 'Indian Institute of Technology',
      degree: 'B.Tech',
      fieldOfStudy: '', // Deliberately blank to verify TKT-401 fallback
    },
  ],
  experience: [
    {
      company: 'Morgan Stanley',
      title: 'Technology Apprentice',
      startDate: '2024-06',
      endDate: '2025-05',
      current: false,
    },
  ],
  workAuthorization: {
    formerEmployee: undefined, // Deliberately undefined to catch === false bugs
  },
  declarations: {
    relativesAtCompany: undefined,
  },
  eeo: {},
} as unknown as CandidateExtendedProfile;

// Skills explicitly NOT in REPLAY_PROFILE.skills — must never resolve to "Yes"
const ABSENT_SKILLS = ['kubernetes', 'rust', 'cobol', 'sap abap', 'salesforce apex'];

const evidenceOnly = process.argv.includes('--private-evidence');

function evidenceCommit(): string {
  // A report must identify the checked-out implementation, not a dirty worktree.
  execFileSync('git', ['diff', '--quiet', 'HEAD', '--'], {stdio:'ignore'});
  return execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
}

function normalizeQuestionText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isNonEmptyAnswer(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === 'boolean') return true;
  if (typeof val === 'number') return !Number.isNaN(val);
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  return false;
}

function detectFabrication(question: string, answer: unknown): string | null {
  const qLower = question.toLowerCase();
  const ansLower = String(answer ?? '').trim().toLowerCase();
  const isAffirmative = ansLower === 'yes' || ansLower === 'true';
  if (!isAffirmative) return null;

  for (const absent of ABSENT_SKILLS) {
    if (qLower.includes(absent)) {
      return `Fabricated affirmative "${ansLower}" for absent skill "${absent}" on question: "${question}"`;
    }
  }
  return null;
}

function expandRowToRequiredFailures(rec: FieldGapLogRow): NormalizedGapItem[] {
  const ats = (rec.ats || 'unknown').toLowerCase();
  const url = rec.url || 'https://neutral.invalid';
  const company = rec.company || undefined;

  if (Array.isArray(rec.failedActions)) {
    const domByLabel = new Map<string, DomGapFieldEntry>();
    for (const df of rec.domGapFields ?? []) {
      const key = normalizeQuestionText(df.label || df.name || '').toLowerCase();
      if (key && !domByLabel.has(key)) domByLabel.set(key, df);
    }

    const items: NormalizedGapItem[] = [];
    for (const fa of rec.failedActions) {
      const question = normalizeQuestionText(fa.question || '');
      const domMatch = domByLabel.get(question.replace(/\*$/, '').trim().toLowerCase())
        ?? domByLabel.get(question.toLowerCase());
      items.push({
        ats,
        url,
        company,
        question,
        name: domMatch?.name ?? '',
        id: '',
        controlType: domMatch?.type || domMatch?.tag || 'text',
        category: fa.category || 'unknown',
        options: domMatch?.options ?? [],
      });
    }
    return items;
  }

  const isRequiredFailure = rec.required === true && (rec.status === 'failed' || rec.status === 'unfilled');
  if (!isRequiredFailure) return [];

  return [
    {
      ats,
      url,
      company,
      question: normalizeQuestionText(rec.question || rec.label || rec.name || rec.id || ''),
      name: rec.name ?? '',
      id: rec.id ?? '',
      controlType: rec.controlType ?? 'text',
      category: rec.category ?? 'unknown',
      options: rec.options ?? [],
    },
  ];
}

function readJsonl(filePath: string): {rows: FieldGapLogRow[]; sourceSha256: string} {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Field gaps log not found at ${filePath}. Run at least one baseline batch first.`);
  }
  // Hash and parse the same immutable byte snapshot, never re-read an active log.
  const bytes = fs.readFileSync(filePath);
  const rows: FieldGapLogRow[] = [];
  const lines = bytes.toString('utf8').split(/\r?\n/);
  for (let index=0; index<lines.length; index++) {
    const trimmed = lines[index]?.trim();
    if (!trimmed) continue;
    try { rows.push(JSON.parse(trimmed) as FieldGapLogRow); }
    catch { throw new Error(`Malformed JSONL at row ${index+1}`); }
  }
  return {rows, sourceSha256: crypto.createHash('sha256').update(bytes).digest('hex')};
}

function normalizeControlTypeForLlm(rawType: string): ResolverControlType {
  const lower = (rawType || 'text').toLowerCase();
  if (lower === 'textarea') return 'textarea';
  if (lower === 'select' || lower === 'select-one') return 'select';
  if (lower === 'combobox') return 'combobox';
  if (lower === 'radio') return 'radio';
  if (lower === 'checkbox') return 'checkbox';
  if (lower === 'date') return 'date';
  return 'text';
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  if (evidenceOnly && (args.size !== 2 || !args.has('--min-rate=91'))) throw new Error('Private evidence requires exactly --private-evidence --min-rate=91');
  const commit = evidenceOnly ? evidenceCommit() : null;
  const freezeMode = args.has('--freeze');
  const dumpUnresolved = args.has('--dump-unresolved');
  const useLlm = args.has('--use-llm');
  if (useLlm) {
    try { process.loadEnvFile(); } catch {}
  }
  const minResolutionArg = [...args].find((a) => a.startsWith('--min-rate='));
  const minTargetRate = minResolutionArg ? Number(minResolutionArg.split('=')[1]) : null;

  if (minTargetRate !== null && (!Number.isFinite(minTargetRate) || minTargetRate < 0 || minTargetRate > 100)) throw new Error('Invalid minimum replay rate');
  const {rows, sourceSha256} = readJsonl(GAPS_PATH);
  if (!rows.length) throw new Error('Empty replay corpus cannot certify recovery');
  const byAts: BaselineMetrics['byAts'] = {};
  const unresolvedCounts = new Map<string, number>();
  const unresolvedByAts = new Map<string, Map<string, { category: string; controlType: string; options: string[]; count: number }>>();
  const fabrications: string[] = [];

  let requiredFailures = 0;
  let unknownRequiredFailures = 0;
  let resolvedByReplay = 0;
  let humanOnlyCount = 0;

  interface ReplayCandidate {
    ats: string;
    rec: NormalizedGapItem;
    category: string;
    answerValue: unknown;
    resolvedReason?: string;
    fieldKey: string;
  }
  const evaluated: ReplayCandidate[] = [];
  const pendingLlm = new Map<string, UnresolvedPageField>();

  for (const row of rows) {
    const failures = expandRowToRequiredFailures(row);
    for (const rec of failures) {
      requiredFailures++;
      const ats = rec.ats;
      byAts[ats] ??= { requiredFailures: 0, unknownFailures: 0, resolvedByReplay: 0 };
      byAts[ats].requiredFailures++;

      if (rec.category === 'unknown') {
        unknownRequiredFailures++;
        byAts[ats].unknownFailures++;
      }

      const question = rec.question;
      let category = rec.category || 'unknown';
      let answerValue: unknown;
      let resolvedReason: string | undefined;
      try {
        const classified = classifyAtsField({
          label: question,
          name: rec.name || question,
          id: rec.id,
          type: rec.controlType,
          options: rec.options,
        });
        category = classified?.category ?? 'unknown';

        const resolved = resolveCandidateAnswer(category, REPLAY_PROFILE, {
          url: rec.url,
          company: rec.company,
          question,
          fieldType: rec.controlType,
          isRequired: true,
          options: rec.options,
        });
        answerValue = resolved?.value;
        resolvedReason = resolved?.reason;
      } catch {
        answerValue = undefined;
      }

      const fieldKey = `${ats}::${normalizeControlTypeForLlm(rec.controlType)}::${question.toLowerCase()}::${rec.options.join('|')}`;
      if (useLlm && !isNonEmptyAnswer(answerValue) && resolvedReason !== 'needs_human_input' && !pendingLlm.has(fieldKey)) {
        pendingLlm.set(fieldKey, {
          fieldKey,
          label: question,
          controlType: normalizeControlTypeForLlm(rec.controlType),
          required: true,
          options: rec.options,
        });
      }

      evaluated.push({ ats, rec, category, answerValue, resolvedReason, fieldKey });
    }
  }

  let llmCacheHits = 0;
  let llmCalls = 0;
  let llmProviderUsed: string | null = null;
  const llmDecisions = new Map<string, LlmFieldDecision>();
  if (useLlm && pendingLlm.size > 0) {
    const cache = new QaSemanticCache();
    try {
      const batchRes = await resolveUnresolvedFieldsBatch({
        profile: REPLAY_PROFILE,
        jobContext: { ats: 'multi' },
        fields: [...pendingLlm.values()],
        cache,
      });
      llmCacheHits = batchRes.cacheHits;
      llmCalls = batchRes.llmCalls;
      llmProviderUsed = batchRes.providerUsed;
      for (const [k, v] of batchRes.decisions.entries()) {
        llmDecisions.set(k, v);
      }
    } finally {
      cache.close();
    }
  }

  for (const item of evaluated) {
    const { ats, rec, category, fieldKey } = item;
    const question = rec.question;
    let answerValue = item.answerValue;
    let resolvedReason = item.resolvedReason;

    if (useLlm && !isNonEmptyAnswer(answerValue) && resolvedReason !== 'needs_human_input') {
      const llm = llmDecisions.get(fieldKey);
      if (llm) {
        if (llm.action === 'select_indices' && llm.optionIndices && llm.optionIndices.length > 0) {
          answerValue = llm.optionIndices.map((idx) => rec.options[idx]).filter(Boolean).join(', ');
        } else if (llm.action === 'fill_text' && llm.textValue) {
          answerValue = llm.textValue;
        } else if (llm.action === 'park_human_only') {
          resolvedReason = 'needs_human_input';
        }
      }
    }

    const fabrication = detectFabrication(question, answerValue);
    if (fabrication) {
      fabrications.push(fabrication);
    }

    if (isNonEmptyAnswer(answerValue)) {
      resolvedByReplay++;
      const bucket = byAts[ats];
      if (bucket) {
        bucket.resolvedByReplay++;
      }
    } else {
      if (resolvedReason === 'needs_human_input') {
        humanOnlyCount++;
      }
      const key = question.slice(0, 110) || '<empty-question>';
      unresolvedCounts.set(key, (unresolvedCounts.get(key) ?? 0) + 1);
      let atsMap = unresolvedByAts.get(ats);
      if (!atsMap) {
        atsMap = new Map();
        unresolvedByAts.set(ats, atsMap);
      }
      const atsKey = `${category} | ${question}`;
      const prev = atsMap.get(atsKey);
      if (prev) {
        prev.count++;
        if (prev.options.length === 0 && rec.options.length > 0) {
          prev.options = rec.options.slice(0, 8);
        }
      } else {
        atsMap.set(atsKey, {
          category,
          controlType: rec.controlType,
          options: rec.options.slice(0, 8),
          count: 1,
        });
      }
    }
  }
  if (useLlm) {
    console.log(`[bench:gaps --use-llm] cacheHits=${llmCacheHits}, llmCalls=${llmCalls}, provider=${llmProviderUsed ?? 'none'}`);
  }

  if (requiredFailures === 0) throw new Error('No required failures in replay corpus; cannot certify recovery');
  const replayResolutionRate = Number(((resolvedByReplay / requiredFailures) * 100).toFixed(2));

  const topUnresolvedQuestions = [...unresolvedCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([question, count]) => ({ question, count }));

  const current: BaselineMetrics = {
    generatedAt: new Date().toISOString(),
    sourceFile: path.relative(process.cwd(), GAPS_PATH).replace(/\\/g, '/'),
    sourceSha256,
    totalRows: rows.length,
    requiredFailures,
    unknownRequiredFailures,
    resolvedByReplay,
    replayResolutionRate,
    byAts,
    topUnresolvedQuestions,
  };

  if (!evidenceOnly) {
  console.log('\n=== Offline field-gaps.jsonl Replay Report ===');
  console.table(
    Object.entries(byAts).map(([ats, stats]) => ({
      ATS: ats,
      'Req Failures': stats.requiredFailures,
      'Historical Unknown': stats.unknownFailures,
      'Resolved Now': stats.resolvedByReplay,
      'Recovery %':
        stats.requiredFailures > 0
          ? `${((stats.resolvedByReplay / stats.requiredFailures) * 100).toFixed(1)}%`
          : '100%',
    }))
  );
  const autoAnswerable = Math.max(0, requiredFailures - humanOnlyCount);
  const autoRecoveryRate =
    autoAnswerable > 0 ? ((resolvedByReplay / autoAnswerable) * 100).toFixed(2) : '100.00';
  console.log(
    `Total required failures: ${requiredFailures} | Historical unknown: ${unknownRequiredFailures} | Resolved now: ${resolvedByReplay} (${replayResolutionRate}%) | Human-only paused: ${humanOnlyCount} | Auto-answerable recovery: ${resolvedByReplay}/${autoAnswerable} (${autoRecoveryRate}%)`
  );

  }
  if (dumpUnresolved) {
    console.log('\n=== Unresolved Required Fields by ATS ===');
    for (const [ats, items] of [...unresolvedByAts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const total = [...items.values()].reduce((acc, x) => acc + x.count, 0);
      console.log(`\n--- ${ats} (${total} unresolved) ---`);
      for (const [label, info] of [...items.entries()].sort((a, b) => b[1].count - a[1].count)) {
        const optNote = info.options.length > 0 ? ` opts=${JSON.stringify(info.options)}` : '';
        console.log(`  [${info.count}x] (${info.controlType}) ${label}${optNote}`);
      }
    }
  }

  if (fabrications.length > 0) {
    console.error('\n[FAIL] Anti-fabrication violation(s) detected:');
    if (!evidenceOnly) for (const f of fabrications) console.error(`  - ${f}`);
    process.exit(1);
  }

  if (freezeMode) {
    fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(current, null, 2) + '\n', 'utf8');
    console.log(`\n[FROZEN] Baseline saved to ${BASELINE_PATH}`);
    return;
  }

  if (!fs.existsSync(BASELINE_PATH)) {
    console.error(`\n[FAIL] Missing baseline at ${BASELINE_PATH}. Run with --freeze once first.`);
    process.exit(1);
  }

  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) as BaselineMetrics;
  if (current.sourceSha256 !== baseline.sourceSha256 || current.requiredFailures !== baseline.requiredFailures || current.totalRows !== baseline.totalRows) {
    throw new Error('Replay corpus differs from frozen baseline; compare the same dataset, or explicitly review and freeze a new baseline locally');
  }
  const delta = current.resolvedByReplay - baseline.resolvedByReplay;
  if (!evidenceOnly) console.log(
    `Baseline comparison: ${baseline.resolvedByReplay} -> ${current.resolvedByReplay} (${delta >= 0 ? '+' : ''}${delta} fields)`
  );

  if (current.resolvedByReplay < baseline.resolvedByReplay) {
    console.error(
      `[FAIL] Regression detected: resolved fields dropped from ${baseline.resolvedByReplay} to ${current.resolvedByReplay}.`
    );
    process.exit(1);
  }

  if (minTargetRate !== null && current.resolvedByReplay * 100 < minTargetRate * current.requiredFailures) {
    console.error(
      `[FAIL] Replay recovery rate ${current.replayResolutionRate}% is below gate ${minTargetRate}%.`
    );
    process.exit(1);
  }

  if (evidenceOnly) {
    if (commit !== evidenceCommit()) throw new Error('Worktree changed during benchmark');
    console.log(JSON.stringify({schema:1, kind:'private-frozen-field-gap-replay', commit, sourceSha256, totalRows:current.totalRows, requiredFailures, baselineResolved:baseline.resolvedByReplay, resolvedByReplay, replayResolutionRate, minimumRate:91, fabrications:0, verdict:'PASS'}));
  } else console.log('[PASS] Offline replay gate passed with zero regressions and zero fabrications.');
}

main().catch((err) => {
  if (evidenceOnly) console.error('[ERROR] Private replay not certified; inspect locally without --private-evidence. Do not share raw logs.');
  else console.error('[ERROR]', err);
  process.exit(1);
});
