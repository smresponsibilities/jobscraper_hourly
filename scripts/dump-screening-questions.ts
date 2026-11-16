import fs from 'node:fs';

const html = fs.readFileSync('state/autoapply/frame-0.html', 'utf8');
const target = '951820d0-132f-4abb-90a9-4dfe6c231ade';
const idx = html.indexOf(target);

let arrStart = -1;
for (let i = idx; i >= 0; i--) {
  if (html[i] === '[' && html.slice(i, i + 10).includes('{')) {
    arrStart = i;
    break;
  }
}

if (arrStart !== -1) {
  let depth = 0;
  let arrEnd = -1;
  for (let i = arrStart; i < html.length; i++) {
    if (html[i] === '[') depth++;
    else if (html[i] === ']') {
      depth--;
      if (depth === 0) {
        arrEnd = i;
        break;
      }
    }
  }

  const arrStr = html.slice(arrStart, arrEnd + 1);
  try {
    const list = JSON.parse(arrStr);
    console.log(`Found ${list.length} questions:`);
    for (const q of list) {
      console.log(`- ID: ${q.id} | Type: ${q.type} | Required: ${q.required}`);
      console.log(`  Label: ${q.label}`);
      if (q.fields) {
        console.log(`  Fields:`, q.fields.map((f: any) => ({ name: f.name, type: f.type, label: f.label, values: f.values })));
      }
    }
  } catch (err: any) {
    console.error('Failed to parse:', err.message);
  }
} else {
  console.log('Array start not found');
}
