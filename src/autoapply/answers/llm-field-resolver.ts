import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CandidateExtendedProfile } from '../types.js';
import type { MinimalProfileShape } from './profile-defaults.js';
import { QaSemanticCache } from './qa-cache.js';

export type ResolverControlType =
  | 'text'
  | 'textarea'
  | 'select'
  | 'combobox'
  | 'radio'
  | 'checkbox'
  | 'date';

export interface UnresolvedPageField {
  fieldKey: string;
  label: string;
  controlType: ResolverControlType;
  required: boolean;
  options: string[];
}

export interface LlmFieldDecision {
  fieldKey: string;
  action: 'select_indices' | 'fill_text' | 'park_human_only';
  optionIndices?: number[];
  textValue?: string;
  groundedSource: string;
  confidence: number;
}

export interface BatchResolveResult {
  decisions: Map<string, LlmFieldDecision>;
  cacheHits: number;
  llmCalls: number;
  providerUsed: string | null;
}

export interface BatchResolveOptions {
  profile: MinimalProfileShape | CandidateExtendedProfile;
  jobContext: { company?: string; title?: string; ats?: string; description?: string };
  fields: UnresolvedPageField[];
  cache?: QaSemanticCache;
  providersOverride?: Array<{ name: string; run: (userJson: string) => Promise<LlmFieldDecision[]> }>;
}

const SYSTEM_PROMPT = `You are a strictly grounded job-application field resolver.
RULES (ZERO EXCEPTIONS):
1. NEVER fabricate skills, years of experience, visas, OCI status, certifications, security clearances, or prior employment not backed by candidateProfile.
2. When options[] is non-empty, you MUST use action="select_indices" and return valid 0-based integer indices from options[].
   - For radio/select/combobox, return exactly 1 index.
   - For multi-select checkboxes ("areas of expertise", "industries", etc.), return 1 to 4 indices strictly backed by candidateProfile.skills, candidateProfile.professional.skills, or candidateProfile.experience[]. If none match cleanly, pick the closest conservative subset or "Other" / "None".
3. Compute skill presence, experience duration, city residence, notice period, and prior company affiliation strictly from candidateProfile:
   - Notice period / "already on Notice period": use candidateProfile.professional.noticePeriodDays (0 means immediate/serving none unless >0; pick "No" if not currently serving).
   - OCI cardholder / foreign passport questions when candidate is Indian citizen without OCI mentioned: pick "No".
   - If the candidate lacks the requested years or absent skill (like Rust/COBOL/Kubernetes when absent from skills[]), ALWAYS choose the honest negative ("No", "0", "None", "Less than 1 year", "I am not a protected veteran").
   - For India salary questions asking "Gross or net?", choose "Gross" unless candidateProfile specifies net.
   - For preferred work location / city residence questions: compare strictly with candidateProfile.personal.city and candidateProfile.professional.workPreference.
4. For short factual text/textarea questions (e.g., "Do you incorporate AI into your daily coding?", "availability", "preferred working location", brief summary grounded in projects/skills), use action="fill_text" with a concise, truthful 1-2 sentence answer backed ONLY by candidateProfile.skills, experience[], education[], or professional.*.
5. Use action="park_human_only" ONLY for Loom/video links, personal reference contacts, multi-paragraph bespoke essays about unverified domain tools/protocols (e.g., VoIP SIP, SAP Security roles, Trade Lifecycle, smart contract security, compilers/SCA), or holding-offer details.
6. Return ONLY valid JSON: {"decisions":[{"fieldKey":"...","action":"select_indices|fill_text|park_human_only","optionIndices":[0],"textValue":"...","groundedSource":"...","confidence":0.95}]}`;

function sanitizeProfileForPrompt(profile: MinimalProfileShape | CandidateExtendedProfile): Record<string, unknown> {
  const rec = profile as Record<string, unknown>;
  const personal = (rec.personal as Record<string, unknown> | undefined) ?? {};
  const professional = (rec.professional as Record<string, unknown> | undefined) ?? {};
  const workAuth = (rec.workAuthorization as Record<string, unknown> | undefined) ?? {};
  const declarations = (rec.declarations as Record<string, unknown> | undefined) ?? {};
  const compensation = (rec.compensation as Record<string, unknown> | undefined) ?? {};
  const prefs = (rec.applicationPreferences as Record<string, unknown> | undefined) ?? {};
  const topSkills: unknown[] = Array.isArray(rec.skills) ? (rec.skills as unknown[]) : [];
  const profSkills: unknown[] = Array.isArray(professional.skills) ? (professional.skills as unknown[]) : [];
  const skills = [...topSkills, ...profSkills].filter(
    (item, idx, arr): item is string => typeof item === 'string' && Boolean(item.trim()) && arr.indexOf(item) === idx
  );

  return {
    personal: {
      city: personal.city,
      state: personal.state,
      country: personal.country,
      website: personal.website,
      portfolioUrl: personal.portfolioUrl,
      linkedinUrl: personal.linkedinUrl,
      githubUrl: personal.githubUrl,
    },
    professional: {
      currentCompany: professional.currentCompany,
      currentTitle: professional.currentTitle,
      totalYearsExperience: professional.totalYearsExperience,
      noticePeriodDays: professional.noticePeriodDays,
      willingToRelocate: professional.willingToRelocate,
      workPreference: professional.workPreference,
      expectedSalary: professional.expectedSalary,
      currentSalary: professional.currentSalary,
      salaryCurrency: professional.salaryCurrency,
      primaryDiscipline: professional.primaryDiscipline,
      summary: professional.summary,
      skills,
    },
    compensation,
    workAuthorization: {
      ...workAuth,
    },
    declarations,
    applicationPreferences: prefs,
    eeo: rec.eeo ?? {},
    languages: rec.languages ?? [],
    unlistedSkillYears: rec.unlistedSkillYears ?? 0,
    skillYears: rec.skillYears ?? {},
    experience: Array.isArray(rec.experience)
      ? (rec.experience as unknown[]).slice(0, 6).map((item) => {
          const e = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          return {
            company: e.company,
            title: e.title,
            startDate: e.startDate,
            endDate: e.endDate,
            current: e.current,
          };
        })
      : [],
    education: Array.isArray(rec.education)
      ? (rec.education as unknown[]).slice(0, 4).map((item) => {
          const ed = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          return {
            school: ed.school,
            degree: ed.degree,
            fieldOfStudy: ed.fieldOfStudy,
          };
        })
      : [],
  };
}

export function computeProfileHash(profile: MinimalProfileShape | CandidateExtendedProfile): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(sanitizeProfileForPrompt(profile)))
    .digest('hex')
    .slice(0, 16);
}

function buildUserPayload(
  profile: MinimalProfileShape | CandidateExtendedProfile,
  jobContext: { company?: string; title?: string; ats?: string; description?: string },
  fields: UnresolvedPageField[]
): string {
  const indexedFields = fields.map((f) => ({
    fieldKey: f.fieldKey,
    label: f.label,
    controlType: f.controlType,
    required: f.required,
    options: f.options.map((opt, idx) => `[${idx}] ${opt}`),
  }));
  return JSON.stringify({
    jobContext: {
      company: jobContext.company,
      title: jobContext.title,
      ats: jobContext.ats,
    },
    candidateProfile: sanitizeProfileForPrompt(profile),
    fields: indexedFields,
  });
}

function parseJsonResponse(rawText: string): { decisions?: LlmFieldDecision[] } {
  const cleaned = rawText.trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  return JSON.parse(cleaned || '{}') as { decisions?: LlmFieldDecision[] };
}

export function validateDecision(raw: LlmFieldDecision, field: UnresolvedPageField): LlmFieldDecision | null {
  if (!raw || raw.fieldKey !== field.fieldKey) return null;
  if (typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence) || raw.confidence < 0.72) return null;

  if (raw.action === 'select_indices') {
    const valid = (raw.optionIndices ?? []).filter(
      (i) => Number.isInteger(i) && i >= 0 && i < field.options.length
    );
    if (valid.length === 0) return null;
    const isMulti = field.controlType === 'checkbox';
    const indices = isMulti ? [...new Set(valid)].slice(0, 4) : [valid[0]!];
    return { ...raw, optionIndices: indices };
  }

  if (raw.action === 'fill_text') {
    if (!raw.textValue || raw.textValue.trim().length === 0) return null;
    return { ...raw, textValue: raw.textValue.trim() };
  }

  if (raw.action === 'park_human_only') return raw;
  return null;
}

async function callGemini(userJson: string, apiKey: string, model = 'gemini-flash-lite-latest'): Promise<LlmFieldDecision[]> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: userJson }] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
      },
    }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
  return parseJsonResponse(text).decisions ?? [];
}

async function callOpenAiCompatible(
  endpoint: string,
  model: string,
  apiKey: string,
  userJson: string,
  useJsonObjectFormat = true
): Promise<LlmFieldDecision[]> {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      model,
      temperature: 0,
      ...(useJsonObjectFormat ? { response_format: { type: 'json_object' } } : {}),
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userJson },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Provider HTTP ${res.status}`);
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = data.choices?.[0]?.message?.content ?? '{}';
  return parseJsonResponse(text).decisions ?? [];
}

async function withZaiConcurrencySlot<T>(fn: () => Promise<T>): Promise<T> {
  const maxConcurrent = Math.max(1, Number(process.env.AUTOAPPLY_ZAI_MAX_CONCURRENT || 2));
  const slotDir = path.resolve('state/autoapply/zai-slots');
  fs.mkdirSync(slotDir, { recursive: true });
  const staleMs = 25_000;
  let acquiredFile: string | null = null;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && !acquiredFile) {
    const now = Date.now();
    try {
      for (const name of fs.readdirSync(slotDir)) {
        if (!name.endsWith('.lock')) continue;
        const full = path.join(slotDir, name);
        const st = fs.statSync(full);
        if (now - st.mtimeMs > staleMs) fs.unlinkSync(full);
      }
    } catch (cleanupErr) {
      void cleanupErr;
    }
    for (let slot = 0; slot < maxConcurrent; slot++) {
      const candidate = path.join(slotDir, `slot-${slot}.lock`);
      try {
        fs.writeFileSync(candidate, JSON.stringify({ pid: process.pid, at: now }), { flag: 'wx' });
        acquiredFile = candidate;
        break;
      } catch (lockErr) {
        void lockErr;
      }
    }
    if (!acquiredFile) await new Promise((r) => setTimeout(r, 250));
  }
  try {
    return await fn();
  } finally {
    if (acquiredFile) {
      try { fs.unlinkSync(acquiredFile); } catch (unlinkErr) { void unlinkErr; }
    }
  }
}

async function callZaiWithRateLimitRecovery(
  model: string,
  apiKey: string,
  userJson: string
): Promise<LlmFieldDecision[]> {
  return withZaiConcurrencySlot(async () => {
    try {
      return await callOpenAiCompatible('https://api.z.ai/api/paas/v4/chat/completions', model, apiKey, userJson, false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/429/.test(msg)) {
        await new Promise((r) => setTimeout(r, 1400));
        return callOpenAiCompatible('https://api.z.ai/api/paas/v4/chat/completions', model, apiKey, userJson, false);
      }
      throw err;
    }
  });
}

/** Resolves a batch of unresolved ATS form fields using SQLite cache and a
 *  Z.ai GLM flash first failover chain (user-directed free-inference provider),
 *  falling back to Gemini -> Groq -> OpenRouter only when GLM is unavailable. */
export async function resolveUnresolvedFieldsBatch(
  params: BatchResolveOptions
): Promise<BatchResolveResult> {
  const decisions = new Map<string, LlmFieldDecision>();
  if (process.env.AUTOAPPLY_NO_MODEL === '1' || params.fields.length === 0) {
    return { decisions, cacheHits: 0, llmCalls: 0, providerUsed: null };
  }

  const profileHash = computeProfileHash(params.profile);
  const toQuery: Array<{ field: UnresolvedPageField; cacheKey: string }> = [];
  let cacheHits = 0;

  for (const field of params.fields) {
    const cacheKey = QaSemanticCache.buildKey({
      question: field.label,
      controlType: field.controlType,
      options: field.options,
      profileHash,
    });
    const cached = params.cache?.get(cacheKey);
    if (cached) {
      const checked = validateDecision({ ...cached, fieldKey: field.fieldKey }, field);
      if (checked) {
        decisions.set(field.fieldKey, checked);
        cacheHits++;
        continue;
      }
    }
    toQuery.push({ field, cacheKey });
  }

  if (toQuery.length === 0) {
    return { decisions, cacheHits, llmCalls: 0, providerUsed: 'cache' };
  }

  const providers: Array<{ name: string; run: (userJson: string) => Promise<LlmFieldDecision[]> }> =
    params.providersOverride ?? [];

  if (!params.providersOverride) {
    // PASS-3 (2026-12-05, user-directed): the free-inference provider is
    // Z.ai GLM flash and it goes FIRST — this chain previously ran
    // Gemini -> Groq -> OpenRouter/free and only reached zai last, so the
    // "free router" model answered everything (account-gated, no credits).
    if (process.env.ZAI_API_KEY) {
      const apiKey = process.env.ZAI_API_KEY;
      const zaiModels = process.env.AUTOAPPLY_ZAI_MODEL
        ? [process.env.AUTOAPPLY_ZAI_MODEL]
        : ['glm-5.3-flash', 'glm-4.7-flash'];
      for (const m of zaiModels) {
        providers.push({
          name: `zai/${m}`,
          run: (json) => callZaiWithRateLimitRecovery(m, apiKey, json),
        });
      }
    }
    if (process.env.GEMINI_API_KEY) {
      const apiKey = process.env.GEMINI_API_KEY;
      const geminiModels = process.env.AUTOAPPLY_GEMINI_MODEL
        ? [process.env.AUTOAPPLY_GEMINI_MODEL]
        : ['gemini-flash-lite-latest', 'gemini-3-flash-preview'];
      for (const m of geminiModels) {
        providers.push({ name: `gemini/${m}`, run: (json) => callGemini(json, apiKey, m) });
      }
    }
    if (process.env.GROQ_API_KEY) {
      const apiKey = process.env.GROQ_API_KEY;
      const groqModels = process.env.AUTOAPPLY_GROQ_MODEL
        ? [process.env.AUTOAPPLY_GROQ_MODEL]
        : ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
      for (const m of groqModels) {
        providers.push({
          name: `groq/${m}`,
          run: (json) => callOpenAiCompatible('https://api.groq.com/openai/v1/chat/completions', m, apiKey, json, true),
        });
      }
    }
    if (process.env.OPENROUTER_API_KEY) {
      const apiKey = process.env.OPENROUTER_API_KEY;
      const model = process.env.AUTOAPPLY_OPENROUTER_MODEL ?? 'openrouter/free';
      providers.push({
        name: `openrouter/${model}`,
        run: (json) => callOpenAiCompatible('https://openrouter.ai/api/v1/chat/completions', model, apiKey, json, false),
      });
    }
  }

  if (providers.length === 0) {
    return { decisions, cacheHits, llmCalls: 0, providerUsed: null };
  }

  // Batch in slices of <= 16 fields so structured JSON output stays well within output token limits.
  let llmCalls = 0;
  let providerUsed: string | null = null;
  for (let i = 0; i < toQuery.length; i += 16) {
    const chunk = toQuery.slice(i, i + 16);
    const userJson = buildUserPayload(
      params.profile,
      params.jobContext,
      chunk.map((x) => x.field)
    );
    let rawDecisions: LlmFieldDecision[] = [];
    for (const p of providers) {
      llmCalls++;
      try {
        rawDecisions = await p.run(userJson);
        providerUsed = p.name;
        break;
      } catch (err) {
        console.warn(`[llm-field-resolver] ${p.name} failed:`, err instanceof Error ? err.message : String(err));
      }
    }

    const fieldByKey = new Map(chunk.map((x) => [x.field.fieldKey, x]));
    for (const raw of rawDecisions) {
      const entry = fieldByKey.get(raw.fieldKey);
      if (!entry) continue;
      const valid = validateDecision(raw, entry.field);
      if (!valid) continue;
      decisions.set(entry.field.fieldKey, valid);
      params.cache?.set(
        entry.cacheKey,
        entry.field.label,
        entry.field.options,
        valid,
        providerUsed ?? 'unknown'
      );
    }
  }

  return { decisions, cacheHits, llmCalls, providerUsed };
}
