// scripts/patch-retention-pushes.cjs — one-shot (2026-12-07): remember
// country/city combobox fills for the P5 retention sweep at all four sites
// (pass-1 + pass-2, country + city branches) in src/autoapply/runner.ts.
const fs = require('node:fs');
const file = 'src/autoapply/runner.ts';
let src = fs.readFileSync(file, 'utf8');
let count = 0;
for (const cat of ['country', 'city']) {
  const anchor = `this.routedLocationRetries.push({ input, value: String(action.value ?? ${cat === 'country' ? 'countryVal' : 'city'}) });`;
  const withName = `this.routedLocationRetries.push({ name: String(nextSk), input, value: String(action.value ?? ${cat === 'country' ? 'countryVal' : 'city'}) });`;
  const parts = src.split(anchor);
  count += parts.length - 1;
  src = parts.join(withName);
}
fs.writeFileSync(file, src);
console.log('name added to pushes: ' + count);
