// scripts/lib/load-dotenv.ts
// PASS-3 root-cause fix (2026-12-05): the repo ships .env but NOTHING loaded
// it — no dotenv import, no --env-file in any start script — so every gate,
// drain and handhold process ran with NO mailbox credentials (IMAP_USER etc.)
// and NO model keys (ZAI_API_KEY etc.). That is the "free model router never
// logged in" failure the user named: the providers were configured in .env
// only, and .env never reached process.env. Idempotent, first-wins (real env
// beats file), never logs values.
import fs from 'node:fs';
import path from 'node:path';

let loaded = false;

export function loadDotenv(rel = '.env'): void {
  if (loaded) return;
  loaded = true;
  try {
    const p = path.resolve(rel);
    if (!fs.existsSync(p)) return;
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      const key = m[1]!;
      let value = (m[2] ?? '').trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined || process.env[key] === '') process.env[key] = value;
    }
  } catch {
    // A broken .env must never take the pipeline down; first-wins env stands.
  }
}