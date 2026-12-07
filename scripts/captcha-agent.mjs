// scripts/captcha-agent.mjs
// PASS-3 (2026-12-05): solves the visual captcha in the AUTOAPPLY HITL popup
// window using the desktop-computer-use MCP server (D:\computerusemcp — Win32
// UIA + GDI screenshots, coordinate clicks) plus a Gemini vision call to pick
// the grid tiles. Spawned by hitl-popup.ts when AUTOAPPLY_CAPTCHA_AGENT=1.
// The HITL popup keeps polling for the captcha token on its own; this agent
// just does the clicking until the grid clears or rounds run out.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeVisionSolver } from './lib/captcha-vision-core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
for (const line of fs.readFileSync(path.join(repo, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}

const argv = process.argv.slice(2);
// 2026-12-05 audit: the gate spawns this agent with stdio:'ignore', which
// swallowed every [captcha-agent] line and every failure — the first live
// grid test was invisible. Self-log everything to out/captcha-agent.log so
// observability no longer depends on the spawner's stdio plumbing.
const LOG_PATH = path.join(repo, 'out', 'captcha-agent.log');
const logStream = fs.createWriteStream(LOG_PATH, { flags: 'a' });
const writeLog = (line) => { try { logStream.write(`[${new Date().toISOString()}] ${line}\n`); } catch {} };
for (const method of ['log', 'error', 'warn']) {
  const original = console[method].bind(console);
  console[method] = (...args) => {
    try { writeLog(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); } catch {}
    try { original(...args); } catch {}
  };
}
process.on('exit', (code) => { try { fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] [captcha-agent] exit code=${code}\n`); } catch {} });
process.on('uncaughtException', (err) => { writeLog(`[captcha-agent] FATAL uncaughtException: ${err && err.stack ? err.stack : err}`); });
process.on('unhandledRejection', (err) => { writeLog(`[captcha-agent] FATAL unhandledRejection: ${err && err.stack ? err.stack : err}`); });
const get = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const titleHint = (get('--title-hint', 'AUTOAPPLY-HITL') || '').toLowerCase();
const rounds = Number(get('--rounds', '8'));
const interval = Number(get('--interval', '6000'));
const MCP_BIN = get('--mcp', 'D:/computerusemcp/bin/computer-use-mcp.js');
writeLog(`[captcha-agent] start pid=${process.pid} rounds=${rounds} interval=${interval}ms titleHint="${titleHint}" mcp=${MCP_BIN} geminiKey=${process.env.GEMINI_API_KEY ? 'present' : 'MISSING'}`);

class McpClient {
  constructor() {
    // stderr is piped (not 'inherit') so the MCP server's own diagnostics
    // ("Server v2.0.0 started", compile logs, crashes) land in our log file
    // even when the gate spawned us with stdio:'ignore'.
    this.proc = spawn(process.execPath, [MCP_BIN], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr?.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) writeLog(`[mcp-server] ${line.trim()}`);
    });
    this.proc.on('error', (err) => writeLog(`[mcp-server] spawn error: ${err.message}`));
    this.proc.on('exit', (code) => writeLog(`[mcp-server] exited code=${code}`));
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.proc.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString();
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
          }
        } catch {}
      }
    });
  }
  call(method, params = {}, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`MCP ${method} timeout after ${timeoutMs}ms`)); } }, timeoutMs);
    });
  }
  async init() {
    await this.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'autoapply-captcha-agent', version: '1.0' } });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }
  tool(name, args = {}, timeoutMs) { return this.call('tools/call', { name, arguments: args }, timeoutMs); }
  static text(result) { return (result?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n'); }
  static images(result) { return (result?.content || []).filter(c => c.type === 'image').map(c => ({ mime: c.mimeType, data: c.data })); }
  stop() { try { this.proc.kill(); } catch {} }
}

const solveVision = makeVisionSolver({
  fetchImpl: fetch,
  geminiKey: process.env.GEMINI_API_KEY,
  openRouterKey: process.env.OPENROUTER_API_KEY,
  openRouterModel: process.env.CAPTCHA_FALLBACK_MODEL,
  openRouterBase: process.env.CAPTCHA_FALLBACK_BASE_URL,
  // Agent reach tool (2026-12-07): route the vision solve through the local
  // OmniRoute pool when configured — auto/best-vision picks a healthy
  // vision-capable provider from the whole fleet.
  extras: process.env.OMNIROUTE_BASE_URL ? [{
    name: 'omniroute',
    url: `${process.env.OMNIROUTE_BASE_URL.replace(/\/$/, '')}/chat/completions`,
    headers: process.env.OMNIROUTE_API_KEY ? { Authorization: `Bearer ${process.env.OMNIROUTE_API_KEY}` } : {},
    model: process.env.CAPTCHA_FALLBACK_MODEL || process.env.OMNIROUTE_MODEL || 'auto/best-vision',
  }] : [],
  log: (...a) => console.log(...a),
});

const mcp = new McpClient();
try {
  await mcp.init();
} catch (err) {
  console.log(`[captcha-agent] MCP init failed: ${err.message}`);
  process.exit(1);
}
writeLog('[captcha-agent] MCP initialized');

let solvedWindow = null;
let sawClicks = false;
for (let round = 1; round <= rounds; round++) {
  await new Promise(r => setTimeout(r, round === 1 ? 3000 : interval));
  let windowsRaw;
  try { windowsRaw = McpClient.text(await mcp.tool('list_windows', {}, 45_000)); } catch (err) { console.log(`[captcha-agent] round ${round}: list_windows failed: ${err.message}`); continue; }
  let windows = [];
  try { windows = JSON.parse(windowsRaw); } catch {}
  const candidates = windows.filter(w => /chrome/i.test(w.app || '') && String(w.title || '').toLowerCase().includes(titleHint));
  const target = candidates[candidates.length - 1];
  if (!target) { console.log(`[captcha-agent] round ${round}: no window matching "${titleHint}"`); continue; }
  solvedWindow = target;
  let state;
  try { state = await mcp.tool('get_window_state', { window_id: target.id, include_screenshot: true, include_text: false }, 60_000); } catch (err) { console.log(`[captcha-agent] round ${round}: get_window_state failed: ${err.message}`); continue; }
  const shot = McpClient.images(state)[0];
  if (!shot) { console.log(`[captcha-agent] round ${round}: no screenshot`); continue; }
  // 2026-12-05: save every round's screenshot — postmortem for vision misses.
  try {
    const shotsDir = path.join(repo, 'out', 'captcha-agent-shots');
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.writeFileSync(path.join(shotsDir, `${Date.now()}-r${round}.jpg`), Buffer.from(shot.data, 'base64'));
  } catch {}
  let plan;
  try { plan = await solveVision(shot.data, shot.mime); } catch (err) { console.log(`[captcha-agent] round ${round}: vision failed: ${err.message}`); continue; }
  console.log(`[captcha-agent] round ${round}: clicks=${plan.clicks.length} done=${plan.done}`);
  // 2026-12-07 (live: Cin7/Incorta/Velaura popups): the grid can render LATE
  // (seconds after popup submit). A first-round "no captcha visible" response
  // used to exit as "grid cleared; exiting success" — blindness, not success.
  // Only a done=true AFTER this agent has actually clicked tiles counts as
  // solved; otherwise keep polling until the rounds run out.
  if (plan.clicks.length > 0) sawClicks = true;
  if (plan.done && sawClicks && round > 1) { console.log('[captcha-agent] grid cleared; exiting success'); break; }
  if (plan.done && !sawClicks) console.log(`[captcha-agent] round ${round}: no captcha visible yet; continuing to poll`);
  for (const c of plan.clicks) {
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
    try { await mcp.tool('click_window', { window_id: target.id, x: Math.round(c.x), y: Math.round(c.y) }); } catch (err) { console.log(`[captcha-agent] round ${round}: click failed: ${err.message}`); break; }
    await new Promise(r => setTimeout(r, 700));
  }
}
mcp.stop();
console.log(`[captcha-agent] finished${solvedWindow ? ` (window ${solvedWindow.id})` : ''}`);
process.exit(0);
