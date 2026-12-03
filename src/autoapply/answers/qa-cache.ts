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
    const normQ = params.question.toLowerCase().replace(/\s+/g, ' ').trim();
    const normOpts = params.options.map((o) => o.toLowerCase().replace(/\s+/g, ' ').trim()).join('|');
    return crypto
      .createHash('sha256')
      .update(`${params.profileHash}::${params.controlType}::${normQ}::${normOpts}`)
      .digest('hex');
  }

  get(cacheKey: string): LlmFieldDecision | null {
    const row = this.db
      .prepare('SELECT decision_json FROM qa_cache WHERE cache_key = ?')
      .get(cacheKey) as { decision_json?: string } | undefined;
    if (!row?.decision_json) return null;

    this.db
      .prepare('UPDATE qa_cache SET hits = hits + 1, last_hit_at = ? WHERE cache_key = ?')
      .run(new Date().toISOString(), cacheKey);

    try {
      return JSON.parse(row.decision_json) as LlmFieldDecision;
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
