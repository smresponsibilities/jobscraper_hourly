// tests/captcha-vision.test.mjs
// Captcha vision-core tests (POST-RUN-100 "make tests for captcha"): the
// provider-fallback reach tool + the strict-JSON plan parser. Fully offline —
// the fetcher is injected. Run: node --import tsx --test tests/captcha-vision.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeVisionSolver, parseVisionPlan, CAPTCHA_PROMPT } from '../scripts/lib/captcha-vision-core.mjs';

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const PNG = 'aGVsbG8='; // arbitrary base64

test('parseVisionPlan: strict JSON, fenced JSON, prose-wrapped, and malformed all behave', () => {
  const strict = parseVisionPlan('{"challenge_text":"pick a cat","grid_visible":true,"clicks":[{"x":10,"y":20}],"done":false}');
  assert.equal(strict.challengeText, 'pick a cat');
  assert.equal(strict.gridVisible, true);
  assert.deepEqual(strict.clicks, [{ x: 10, y: 20 }]);
  assert.equal(strict.done, false);

  const fenced = parseVisionPlan('```json\n{"clicks":[],"done":true}\n```');
  assert.deepEqual(fenced.clicks, []);
  assert.equal(fenced.done, true);

  const wrapped = parseVisionPlan('Here is the plan:\n{"clicks":[{"x":1,"y":2}],"done":false}\nThank you.');
  assert.deepEqual(wrapped.clicks, [{ x: 1, y: 2 }]);

  assert.throws(() => parseVisionPlan('no json here'), /no JSON object/);
  assert.throws(() => parseVisionPlan(undefined), /not text/);
  // Non-numeric clicks are dropped, not fatal.
  const dirty = parseVisionPlan('{"clicks":[{"x":"a"},{"x":5,"y":6}],"done":false}');
  assert.deepEqual(dirty.clicks, [{ x: 5, y: 6 }]);
});

test('reach tool: gemini success returns a grounded plan; 503 retries then falls back to the OpenRouter provider', async () => {
  const calls = [];
  const goodGemini = (url) => {
    calls.push(url);
    return jsonResponse(200, { candidates: [{ content: { parts: [{ text: '{"challenge_text":"pick a bus","grid_visible":true,"clicks":[{"x":30,"y":40}],"done":false}' }] } }] });
  };
  const solver = makeVisionSolver({ fetchImpl: goodGemini, geminiKey: 'g-key' });
  const plan = await solver(PNG, 'image/png');
  assert.equal(plan.provider, 'gemini');
  assert.equal(plan.challengeText, 'pick a bus');
  assert.equal(calls.length, 1, 'one provider call on success');
  assert.match(calls[0], /gemini-flash-lite-latest/);
  assert.match(CAPTCHA_PROMPT, /challenge_text/, 'the prompt must ground the VLM on the challenge text');

  // 503 twice on gemini → the openrouter fallback answers; retry order asserted.
  const seq = [];
  const flaky = (url) => {
    seq.push(url);
    if (url.includes('gemini')) {
      if (seq.filter(u => u.includes('gemini')).length < 2) return jsonResponse(503, {});
      return jsonResponse(503, {});
    }
    return jsonResponse(200, { choices: [{ message: { content: '{"clicks":[{"x":1,"y":1}],"done":false}' } }] });
  };
  const solver2 = makeVisionSolver({ fetchImpl: flaky, geminiKey: 'g', openRouterKey: 'o', openRouterModel: 'nvidia/nemotron-3.5-super-vl:free' });
  const plan2 = await solver2(PNG, 'image/png');
  assert.equal(plan2.provider, 'openrouter/nvidia/nemotron-3.5-super-vl:free');
  assert.equal(seq.filter(u => u.includes('gemini')).length, 2, 'gemini retried once before falling back');
  assert.equal(seq.filter(u => u.includes('openrouter')).length, 1);
});

test('reach tool: all providers failing throws the last error; no providers configured throws immediately', async () => {
  const solver = makeVisionSolver({ fetchImpl: () => jsonResponse(500, {}), geminiKey: 'g', openRouterKey: 'o' });
  await assert.rejects(() => solver(PNG), /HTTP 500/);
  const empty = makeVisionSolver({ fetchImpl: jsonResponse(200, {}), log: () => {} });
  await assert.rejects(() => empty(PNG), /no vision provider configured/);
});

test('reach tool: extra OpenAI-compatible endpoint (OmniRoute/FreeLLMAPI) is used when configured', async () => {
  const seen = [];
  const solver = makeVisionSolver({
    fetchImpl: (url) => { seen.push(url); return jsonResponse(200, { choices: [{ message: { content: '{"clicks":[],"done":true}' } }] }); },
    log: () => {},
    extras: [{ name: 'omniroute', url: 'http://127.0.0.1:20128/v1/chat/completions', headers: { Authorization: 'Bearer local' }, model: 'auto/best-vision' }],
  });
  const plan = await solver(PNG, 'image/png');
  assert.equal(plan.provider, 'omniroute');
  assert.match(seen[0], /127\.0\.0\.1:20128/);
});
