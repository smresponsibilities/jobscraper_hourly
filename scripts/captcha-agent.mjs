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

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
for (const line of fs.readFileSync(path.join(repo, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}

const argv = process.argv.slice(2);
const get = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const titleHint = (get('--title-hint', 'AUTOAPPLY-HITL') || '').toLowerCase();
const rounds = Number(get('--rounds', '8'));
const interval = Number(get('--interval', '6000'));
const MCP_BIN = get('--mcp', 'D:/computerusemcp/bin/computer-use-mcp.js');

class McpClient {
  constructor() {
    this.proc = spawn(process.execPath, [MCP_BIN], { stdio: ['pipe', 'pipe', 'inherit'] });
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
  call(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`MCP ${method} timeout`)); } }, 30_000);
    });
  }
  async init() {
    await this.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'autoapply-captcha-agent', version: '1.0' } });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }
  tool(name, args = {}) { return this.call('tools/call', { name, arguments: args }); }
  static text(result) { return (result?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n'); }
  static images(result) { return (result?.content || []).filter(c => c.type === 'image').map(c => ({ mime: c.mimeType, data: c.data })); }
  stop() { try { this.proc.kill(); } catch {} }
}

async function geminiVision(base64Png, mime) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY missing');
  const prompt = 'This is a screenshot of a browser window showing a visual captcha challenge (pick the images/tiles matching a prompt, then a verify button). Return STRICT JSON only: {"clicks":[{"x":<int>,"y":<int>}],"done":<boolean>} where x,y are window-relative pixel coordinates of each tile to click IN ORDER, and done=true only if no captcha grid is visible in the screenshot.';
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: 'You solve visual captchas from screenshots. Output strict JSON, no prose.' }] },
      contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: mime || 'image/png', data: base64Png } }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 300, responseMimeType: 'application/json' },
    }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '{}';
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const j = JSON.parse(cleaned);
  return { clicks: Array.isArray(j.clicks) ? j.clicks : [], done: j.done === true };
}

const mcp = new McpClient();
await mcp.init();

let solvedWindow = null;
for (let round = 1; round <= rounds; round++) {
  await new Promise(r => setTimeout(r, round === 1 ? 3000 : interval));
  const windowsRaw = McpClient.text(await mcp.tool('list_windows'));
  let windows = [];
  try { windows = JSON.parse(windowsRaw); } catch {}
  const candidates = windows.filter(w => /chrome/i.test(w.app || '') && String(w.title || '').toLowerCase().includes(titleHint));
  const target = candidates[candidates.length - 1];
  if (!target) { console.log(`[captcha-agent] round ${round}: no window matching "${titleHint}"`); continue; }
  solvedWindow = target;
  const state = await mcp.tool('get_window_state', { window_id: target.id, include_screenshot: true, include_text: false });
  const shot = McpClient.images(state)[0];
  if (!shot) { console.log(`[captcha-agent] round ${round}: no screenshot`); continue; }
  let plan;
  try { plan = await geminiVision(shot.data, shot.mime); } catch (err) { console.log(`[captcha-agent] round ${round}: vision failed: ${err.message}`); continue; }
  console.log(`[captcha-agent] round ${round}: clicks=${plan.clicks.length} done=${plan.done}`);
  if (plan.done && round > 1) { console.log('[captcha-agent] grid cleared; exiting success'); break; }
  for (const c of plan.clicks) {
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
    await mcp.tool('click_window', { window_id: target.id, x: Math.round(c.x), y: Math.round(c.y) });
    await new Promise(r => setTimeout(r, 700));
  }
}
mcp.stop();
console.log(`[captcha-agent] finished${solvedWindow ? ` (window ${solvedWindow.id})` : ''}`);
process.exit(0);