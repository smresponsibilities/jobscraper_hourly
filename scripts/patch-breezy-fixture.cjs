// scripts/patch-breezy-fixture.cjs — one-shot (2026-12-07): mirror the live
// DOM in the fixture (prompt = preceding <h3> sibling, input has no id), per
// out/workhorse-breezy-capture.json.
const fs = require('node:fs');
const file = 'tests/breezy-retention.test.ts';
let src = fs.readFileSync(file, 'utf8');
const markupRe = /<label for="section_1747783397549_question_0">[^<]*<\/label>\r?\n\s*<input id="section_1747783397549_question_0" name="section_1747783397549_question_0" autocomplete="off">/;
if (!markupRe.test(src)) { console.error('markup anchor not found'); process.exit(1); }
src = src.replace(markupRe, [
  '      <!-- Mirrors the 2026-12-07 live capture: no id, no label element, no',
  '           aria — the prompt is a preceding <h3> sibling. -->',
  '      <h3>Where are you currently based (City, Country)? *</h3>',
  '      <input name="section_1747783397549_question_0" autocomplete="off">',
].join('\n'));
const oldJs = "const q0 = document.getElementById('section_1747783397549_question_0');";
if (!src.includes(oldJs)) { console.error('js anchor not found'); process.exit(1); }
src = src.replace(oldJs, "const q0 = document.querySelector('input[name=\"section_1747783397549_question_0\"]');");
src = src.replace("frame.locator('#section_1747783397549_question_0')", "frame.locator('input[name=\"section_1747783397549_question_0\"]')");
fs.writeFileSync(file, src);
console.log('fixture patched');
