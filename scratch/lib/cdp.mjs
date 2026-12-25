import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CDP_PORT = Number(process.env.CDP_PORT || 9333);

/**
 * List Chrome DevTools Protocol targets on localhost.
 */
export async function listTargets(port = DEFAULT_CDP_PORT) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`CDP /json/list failed: HTTP ${res.status}`);
  return res.json();
}

/**
 * Select the best matching page target from CDP target list.
 */
export function pickTarget(targets, { targetId = '', match = '', url = '' } = {}) {
  const pages = (targets || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const tid = String(targetId || '').trim();
  if (tid) {
    const exact = pages.find((t) => t.id === tid);
    if (exact) return exact;
  }
  const needle = String(match || url || '').trim().toLowerCase();
  if (needle) {
    const found = pages.find(
      (t) => String(t.url || '').toLowerCase().includes(needle) || String(t.title || '').toLowerCase().includes(needle)
    );
    if (found) return found;
    try {
      const nu = new URL(needle);
      const normPath = (p) => p.replace(/\/+(?:apply|application|confirmation)?\/?$/i, '').replace(/\/+$/, '');
      const nHost = nu.hostname.toLowerCase();
      const nPath = normPath(nu.pathname.toLowerCase());
      if (nPath.length > 1) {
        const urlMatch = pages.find((t) => {
          try {
            const tu = new URL(t.url || '');
            return tu.hostname.toLowerCase() === nHost && normPath(tu.pathname.toLowerCase()) === nPath;
          } catch {
            return false;
          }
        });
        if (urlMatch) return urlMatch;
      }
    } catch {}
    // Fail closed when an explicit selector does not exist so we never hijack an unrelated ATS tab.
    return null;
  }
  if (tid) return null;
  const atsPattern = /greenhouse\.io|lever\.co|ashbyhq\.com|smartrecruiters\.com|breezy\.hr|myworkday/i;
  const atsTab = pages.find((t) => atsPattern.test(t.url || ''));
  if (atsTab) return atsTab;
  const nonInternal = pages.find((t) => !/^(devtools:|chrome:|chrome-extension:|about:blank)/i.test(t.url || ''));
  return nonInternal || pages[0] || null;
}

/**
 * Open a new tab safely via CDP HTTP PUT /json/new or Target.createTarget.
 */
export async function openTab(url = 'about:blank', port = DEFAULT_CDP_PORT) {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`CDP /json/new failed: HTTP ${res.status}`);
  return res.json();
}

/**
 * Close a tab via CDP /json/close. Caller must ensure an anchor tab stays open.
 */
export async function closeTab(targetId, port = DEFAULT_CDP_PORT) {
  if (!targetId) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) return true;
  } catch {}
  try {
    const vRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (!vRes.ok) return false;
    const v = await vRes.json();
    if (!v?.webSocketDebuggerUrl) return false;
    const browserCdp = await connectCdp(v.webSocketDebuggerUrl, 4000);
    try {
      const closed = await browserCdp.send('Target.closeTarget', { targetId }, 5000);
      return Boolean(closed?.success ?? true);
    } finally {
      browserCdp.close();
    }
  } catch {
    return false;
  }
}

/**
 * Capture a PNG screenshot of a CDP page target to outPath (returns true on success).
 */
export async function captureTabScreenshot(outPath, { port = DEFAULT_CDP_PORT, targetId = '', wsUrl = '' } = {}) {
  if (!outPath) return false;
  let ws = '';
  if (targetId) {
    const targets = await listTargets(port).catch(() => []);
    const t = pickTarget(targets, { targetId });
    ws = t?.webSocketDebuggerUrl || '';
  }
  if (!ws) ws = wsUrl;
  if (!ws) return false;
  const cdp = await connectCdp(ws, 6000).catch(() => null);
  if (!cdp) return false;
  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, 12000);
    const data = shot?.result?.data || shot?.data || '';
    if (!data) return false;
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
    return true;
  } catch {
    return false;
  } finally {
    cdp.close();
  }
}

/**
 * Ensure Chrome keeps an about:blank anchor tab open before closing a finished tab.
 */
export async function ensureAnchorAndCloseTab(targetId, port = DEFAULT_CDP_PORT) {
  if (!targetId) return { closed: false, reason: 'missing_target_id' };
  let pages = [];
  try {
    pages = (await listTargets(port)).filter((t) => t.type === 'page');
  } catch {
    return { closed: await closeTab(targetId, port), reason: 'fallback_close' };
  }
  const others = pages.filter((p) => p.id !== targetId);
  if (others.length === 0) {
    const cur = pages.find((p) => p.id === targetId);
    if (cur && String(cur.url || '').startsWith('about:blank')) {
      return { closed: false, reason: 'anchor_tab' };
    }
    await openTab('about:blank', port).catch(() => {});
  }
  const closed = await closeTab(targetId, port);
  return { closed, reason: closed ? 'closed' : 'close_failed' };
}

/**
 * Bring target tab to front cleanly.
 */
export async function activateTab(targetId, port = DEFAULT_CDP_PORT) {
  if (!targetId) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/activate/${encodeURIComponent(targetId)}`, {
      signal: AbortSignal.timeout(4000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Connect to a CDP page WebSocket with timeout-bounded RPC calls and event hooks.
 */
export async function connectCdp(wsUrl, timeoutMs = 8000) {
  const ws = new WebSocket(wsUrl);
  let seq = 1;
  const pending = new Map();
  const listeners = new Map();

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error(`CDP WebSocket connect timeout: ${wsUrl}`));
    }, timeoutMs);
    timer.unref?.();

    const onOpen = () => {
      clearTimeout(timer);
      ws.removeEventListener('error', onErr);
      resolve();
    };
    const onErr = (ev) => {
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      reject(new Error(`CDP WebSocket error: ${ev?.message || 'failed'}`));
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onErr, { once: true });
  });

  ws.addEventListener('message', async (ev) => {
    let raw = ev.data;
    if (typeof raw !== 'string') raw = await raw.text?.() || String(raw);
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) reject(new Error(`${msg.error.message || 'CDP error'} (${msg.error.code || ''})`));
      else resolve(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) {
        try { fn(msg.params || {}); } catch {}
      }
    }
  });

  ws.addEventListener('close', () => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP socket closed'));
    }
    pending.clear();
  });

  function send(method, params = {}, rpcTimeoutMs = 15000, sessionId = '') {
    if (ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout after ${rpcTimeoutMs}ms: ${method}`));
      }, rpcTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
    });
  }

  function on(method, fn) {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(fn);
  }

  function off(method, fn) {
    listeners.get(method)?.delete(fn);
  }

  async function evalJs(expression, { awaitPromise = true, returnByValue = true, timeout = 12000, sessionId = '' } = {}) {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: true,
    }, timeout, sessionId);
    if (res?.exceptionDetails) {
      const txt = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS eval exception';
      throw new Error(txt);
    }
    return res?.result?.value;
  }

  function close() {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
    }
    pending.clear();
    listeners.clear();
    try { ws.close(); } catch {}
  }

  return { ws, send, on, off, evalJs, close };
}

/**
 * Wait until document readyState is complete and SPA form controls hydrate.
 */
export async function waitForPageReady(cdp, maxWaitMs = 12000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const state = await cdp.evalJs(`(() => ({
        ready: document.readyState,
        inputs: document.querySelectorAll('input,select,textarea,button,[role="combobox"]').length,
        bodyLen: (document.body?.innerText || '').length
      }))()`, { timeout: 4000 });
      if (state && state.ready === 'complete' && (state.inputs >= 2 || state.bodyLen > 120)) {
        await new Promise((r) => setTimeout(r, 450));
        return state;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }
  return { ok: true };
}

export async function navigateTab(targetId, url, port = DEFAULT_CDP_PORT) {
  const targets = await listTargets(port);
  const t = pickTarget(targets, { targetId });
  if (!t?.webSocketDebuggerUrl) throw new Error('Target not found for navigateTab');
  const cdp = await connectCdp(t.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.navigate', { url }, 10000);
    await waitForPageReady(cdp, 12000);
    return true;
  } finally {
    cdp.close();
  }
}
