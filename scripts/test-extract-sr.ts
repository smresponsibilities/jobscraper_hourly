import fs from 'node:fs';

const html = fs.readFileSync('state/autoapply/frame-0.html', 'utf8');

function extractSrQuestions(sourceText: string) {
  const idx = sourceText.indexOf('__OC_CONTEXT__');
  if (idx === -1) return [];
  const start = sourceText.indexOf('{', idx);
  if (start === -1) return [];
  let depth = 0;
  let end = -1;
  for (let i = start; i < sourceText.length; i++) {
    if (sourceText[i] === '{') depth++;
    else if (sourceText[i] === '}') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) return [];
  try {
    const parsed = JSON.parse(sourceText.slice(start, end + 1));
    return parsed?.screeningConfiguration?.questions || [];
  } catch {
    return [];
  }
}

const questions = extractSrQuestions(html);
console.log(`Extracted ${questions.length} questions:`);
for (const q of questions) {
  console.log(`- ${q.id}: ${q.label} (${q.type})`);
}
