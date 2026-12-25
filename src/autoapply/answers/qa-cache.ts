import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LlmFieldDecision } from './llm-field-resolver.js';

export interface QaCacheKeyInput {
  question: string;
  controlType: string;
  options: string[];
  profileHash: string;
}

function cleanCacheLabel(question: string): string {
  return String(question || '')
    .replace(/[\u200b-\u200d\ufeff]+/g, ' ')
    .replace(/^[\s*✱:]+|[\s*✱:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function decisionDisplayValue(options: string[], decision: LlmFieldDecision): string {
  if (decision.action === 'select_indices') {
    const opts = Array.isArray(options) ? options : [];
    return (decision.optionIndices ?? [])
      .filter((i) => Number.isInteger(i) && i >= 0 && i < opts.length)
      .map((i) => String(opts[i] ?? '').trim())
      .filter(Boolean)
      .join(', ');
  }
  if (decision.action === 'fill_text') return String(decision.textValue ?? '').trim();
  return String(decision.action ?? '');
}

/** Reject poisoned, ambiguous, or contradictory Q&A decisions from entering or replaying cache. */
export function isQaCacheEntrySafe(
  question: string,
  options: string[],
  decision: LlmFieldDecision | null | undefined
): boolean {
  if (!decision || decision.action === 'park_human_only') return false;
  const ql = cleanCacheLabel(question).toLowerCase();
  if (!ql || ql.replace(/[^a-z0-9]/g, '').length < 3) return false;
  if (/^(?:personal\s+details\s*[-–—]?\s*field|field|question|select|choose|option|unknown|other|to|rg|please\s+specify|another\s+location|work\s*history|experience\s*work\s*history|100ms|neuron\s*7|fingerprint)$/.test(ql)) {
    return false;
  }
  const opts = Array.isArray(options) ? options : [];
  if (opts.length >= 2 && decision.action === 'fill_text') return false;
  const vl = decisionDisplayValue(opts, decision).toLowerCase();
  if (!vl) return false;
  if (/(?:no\s+portfolio\s+url|no\s+url\s+provided|no\s+urls\s+to\s+provide|job\s+application\s+pipeline)/.test(vl)) {
    return false;
  }
  if (
    /\b(?:python|java|sql|pyspark|spark|kafka|snowflake|typescript|javascript|react|node\.?js|spring\s*boot)\b/.test(ql) &&
    !/(?:\b\d+\s*\+(?=\s|$)|\b\d+\s+years?\b|\bat\s+least\s+\d+\b|\b(?:over|more\s+than)\s+\d+\b|certif|non-)/.test(ql) &&
    /^(?:no|0|none|false)$/.test(vl)
  ) {
    return false;
  }
  if (/notice\s*period/.test(ql) && /\bserving\b/.test(vl)) {
    return false;
  }
  if (
    decision.action === 'fill_text' &&
    vl.length > 100 &&
    (vl.length > 140 ||
      /(?:why\s+do\s+you\s+want|excites\s+you|distinct\s+experiences|something\s+you\s+shipped|anything\s+else|summary|achieve)/.test(ql))
  ) {
    return false;
  }
  if (
    /(?:text\s*messag|sms|whatsapp|marketing|promotional)/.test(ql) &&
    /(?:opt[\s-]?in|consent|receive|agree|subscribe|expedite)/.test(ql) &&
    /^(?:yes|true|i agree|agree|opt[\s-]?in)$/.test(vl)
  ) {
    return false;
  }
  if (
    /^(?:website|portfolio|personal\s+website|other\s+website|your\s+website)\b/.test(ql) &&
    !/password|login|username/.test(ql) &&
    /^(?:none|n\/a|na|-|nil)$/.test(vl)
  ) {
    return false;
  }
  if (
    /(?:your|candidate|primary|contact)?\s*(?:phone|mobile)\s*(?:number)?$/.test(ql) &&
    !/(?:employer|supervisor|reference|manager|emergency)/.test(ql) &&
    /^(?:none|n\/a|na|-)$/.test(vl)
  ) {
    return false;
  }
  if (
    /legally\s+(?:eligible|authorized).*(?:\bus\b|u\.s\.|united\s+states|\buk\b|united\s+kingdom|canada|europe|\beu\b)/.test(ql) &&
    /^(?:yes|true)$/.test(vl)
  ) {
    return false;
  }
  return true;
}

/** Persistent SQLite cache for verified LLM field resolution decisions. */
export class QaSemanticCache {
  private readonly db: DatabaseSync;

  constructor(dbPath = path.resolve(process.cwd(), 'state/autoapply/qa-cache.sqlite')) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS qa_cache (
        cache_key TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        options_json TEXT NOT NULL,
        decision_json TEXT NOT NULL,
        provider TEXT NOT NULL,
        hits INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_hit_at TEXT NOT NULL
      );
    `);
  }

  static buildKey(params: QaCacheKeyInput): string {
    const normQ = cleanCacheLabel(params.question).toLowerCase();
    const normOpts = params.options.map((o) => cleanCacheLabel(o).toLowerCase()).join('|');
    return crypto
      .createHash('sha256')
      .update(`${params.profileHash}::${params.controlType}::${normQ}::${normOpts}`)
      .digest('hex');
  }

  get(cacheKey: string): LlmFieldDecision | null {
    const row = this.db
      .prepare('SELECT question, options_json, decision_json FROM qa_cache WHERE cache_key = ?')
      .get(cacheKey) as { question?: string; options_json?: string; decision_json?: string } | undefined;
    if (!row?.decision_json) return null;

    try {
      const parsed = JSON.parse(row.decision_json) as LlmFieldDecision;
      const opts = JSON.parse(row.options_json ?? '[]') as string[];
      if (!isQaCacheEntrySafe(row.question ?? '', Array.isArray(opts) ? opts : [], parsed)) {
        return null;
      }
      this.db
        .prepare('UPDATE qa_cache SET hits = hits + 1, last_hit_at = ? WHERE cache_key = ?')
        .run(new Date().toISOString(), cacheKey);
      return parsed;
    } catch (err) {
      console.warn('[qa-cache] failed parsing cached decision:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  set(
    cacheKey: string,
    question: string,
    options: string[],
    decision: LlmFieldDecision,
    provider: string
  ): void {
    if (decision.action === 'park_human_only' || decision.confidence < 0.75) return;
    if (!isQaCacheEntrySafe(question, options, decision)) return;
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO qa_cache (cache_key, question, options_json, decision_json, provider, hits, created_at, last_hit_at)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          decision_json = excluded.decision_json,
          provider = excluded.provider,
          last_hit_at = excluded.last_hit_at
      `)
      .run(cacheKey, question, JSON.stringify(options), JSON.stringify(decision), provider, now, now);
  }

  stats(): { entries: number; totalHits: number } {
    const row = this.db
      .prepare('SELECT COUNT(*) AS entries, COALESCE(SUM(hits), 0) AS totalHits FROM qa_cache')
      .get() as { entries?: number; totalHits?: number } | undefined;
    return {
      entries: Number(row?.entries ?? 0),
      totalHits: Number(row?.totalHits ?? 0),
    };
  }

  close(): void {
    this.db.close();
  }
}
