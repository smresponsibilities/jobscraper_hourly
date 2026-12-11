// scripts/lib/captcha-vision-core.mjs
// Provider-agnostic vision-solving core for the captcha agent (2026-12-07).
// Extracted from scripts/captcha-agent.mjs so the chain is unit-testable with
// an injected fetcher. SOTA alignment (research round 2026-12-07): structured
// two-field output (challenge text + tile coordinates) grounds the VLM before
// it answers ??? plain "click the tiles" prompts fail on small grids.
export const CAPTCHA_PROMPT = 'This is a screenshot of a browser window showing a visual captcha challenge (pick the images/tiles matching a prompt, then a verify button). First read the challenge text verbatim into challenge_text. Then return STRICT JSON only: {"challenge_text":"<verbatim prompt>","grid_visible":true|false,"clicks":[{"x":<int>,"y":<int>}],"done":<boolean>} where x,y are window-relative pixel coordinates of each tile to click IN ORDER, grid_visible=false and done=true only if no captcha grid is visible in the screenshot.';

export function parseVisionPlan(text) {
  if (typeof text !== 'string') throw new Error('vision response is not text');
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = cleaned.indexOf('{');
  if (start < 0) throw new Error('no JSON object in vision response');
  // Balanced-brace scan: the model may append prose AFTER the JSON object.
  let depth = 0; let inStr = false; let esc = false; let end = -1;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') depth++;
    if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  if (end < 0) throw new Error('unterminated JSON object in vision response');
  const j = JSON.parse(cleaned.slice(start, end));
  return {
    challengeText: typeof j.challenge_text === 'string' ? j.challenge_text.slice(0, 300) : '',
    gridVisible: j.grid_visible !== false,
    clicks: Array.isArray(j.clicks) ? j.clicks.filter(c => Number.isFinite(c?.x) && Number.isFinite(c?.y)) : [],
    done: j.done === true,
  };
}

function openAiBody(model, prompt, base64Png, mime) {
  return {
    model,
    messages: [{ role: 'user', content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: `data:${mime || 'image/png'};base64,${base64Png}` } },
    ] }],
    max_tokens: 400,
    temperature: 0,
  };
}

async function postJson(url, headers, body, fetchImpl, timeoutMs) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function makeVisionSolver({ fetchImpl = fetch, geminiKey, openRouterKey, openRouterModel = 'nvidia/nemotron-3.5-super-vl:free', openRouterBase = 'https://openrouter.ai/api/v1', timeoutMs = 45_000, log = () => {}, extras = [] } = {}) {
  async function geminiVision(base64Png, mime) {
    if (!geminiKey) throw new Error('GEMINI_API_KEY missing');
    let lastErr;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const data = await postJson(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${encodeURIComponent(geminiKey)}`,
          {},
          {
            systemInstruction: { parts: [{ text: 'You solve visual captchas from screenshots. Output strict JSON, no prose.' }] },
            contents: [{ role: 'user', parts: [{ text: CAPTCHA_PROMPT }, { inline_data: { mime_type: mime || 'image/png', data: base64Png } }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 400, responseMimeType: 'application/json' },
          },
          fetchImpl,
          timeoutMs,
        );
        const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '{}';
        return parseVisionPlan(text);
      } catch (err) {
        lastErr = err;
        const busy = /HTTP 503|HTTP 429/.test(err.message);
        if (!busy || attempt === 2) break;
        await new Promise(r => setTimeout(r, 2500));
      }
    }
    throw lastErr;
  }

  async function openRouterVision(base64Png, mime) {
    if (!openRouterKey) throw new Error('OPENROUTER_API_KEY missing');
    const data = await postJson(
      `${openRouterBase.replace(/\/$/, '')}/chat/completions`,
      { Authorization: `Bearer ${openRouterKey}` },
      { ...openAiBody(openRouterModel, CAPTCHA_PROMPT, base64Png, mime), response_format: { type: 'json_object' } },
      fetchImpl,
      timeoutMs,
    );
    const text = data.choices?.[0]?.message?.content || '{}';
    return parseVisionPlan(text);
  }

  // Agent reach tool: one call, every configured vision provider in order ???
  // gemini (retry on 503/429) ??? OpenRouter free vision ??? extras (OmniRoute /
  // FreeLLMAPI / any OpenAI-compatible endpoint passed by the caller).
  return async function solveVision(base64Png, mime) {
    const chain = [];
    if (geminiKey) chain.push({ name: 'gemini', run: geminiVision });
    if (openRouterKey) chain.push({ name: `openrouter/${openRouterModel}`, run: openRouterVision });
    for (const extra of extras) {
      chain.push({
        name: extra.name,
        run: async (b64, mime) => {
          const data = await postJson(extra.url, extra.headers || {}, openAiBody(extra.model || 'auto', CAPTCHA_PROMPT, b64, mime), fetchImpl, timeoutMs);
          const text = data.choices?.[0]?.message?.content || '{}';
          return parseVisionPlan(text);
        },
      });
    }
    let lastErr;
    for (const link of chain) {
      try {
        const plan = await link.run(base64Png, mime);
        plan.provider = link.name;
        return plan;
      } catch (err) {
        lastErr = err;
        log(`[captcha-agent] provider ${link.name} failed: ${err.message}`);
      }
    }
    throw lastErr || new Error('no vision provider configured');
  };
}

