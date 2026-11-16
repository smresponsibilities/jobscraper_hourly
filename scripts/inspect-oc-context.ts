import fs from 'node:fs';

const html = fs.readFileSync('state/autoapply/frame-0.html', 'utf8');
const scriptStart = html.indexOf('<script>window.__OC_CONTEXT__ = ');
if (scriptStart !== -1) {
  const jsonStart = scriptStart + '<script>window.__OC_CONTEXT__ = '.length;
  let depth = 0;
  let jsonEnd = -1;
  for (let i = jsonStart; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') {
      depth--;
      if (depth === 0) {
        jsonEnd = i;
        break;
      }
    }
  }

  const jsonStr = html.slice(jsonStart, jsonEnd + 1);
  const ctx = JSON.parse(jsonStr);
  console.log('Top keys:', Object.keys(ctx));
  const questions = ctx.screeningConfiguration?.questions || [];
  console.log(`Found ${questions.length} questions in screeningConfiguration:`);
  for (const q of questions) {
    console.log(`\nQuestion ID: ${q.id} | Type: ${q.type} | Req: ${q.required}`);
    console.log(`Label: "${q.label}"`);
    if (q.fields) {
      for (const f of q.fields) {
        console.log(`  Field ${f.name} (${f.type}):`, f.values?.map((v: any) => `"${v.label}" (${v.fieldValue || v.id})`));
      }
    }
  }
} else {
  console.log('window.__OC_CONTEXT__ not found');
}
