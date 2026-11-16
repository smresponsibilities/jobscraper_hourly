import fs from 'node:fs';

let runner = fs.readFileSync('src/autoapply/runner.ts', 'utf8');

const target = `          const srOpts = await input.evaluate((el, uuid) => {
            const win = el.ownerDocument.defaultView || (window as any);
            const oc = win?.__OC_CONTEXT__ || (window as any)?.__OC_CONTEXT__;
            const q = oc?.screeningConfiguration?.questions?.find((x: any) => x.id?.toLowerCase() === uuid);
            const values = q?.fields?.[0]?.values || q?.questionsFields?.[0]?.questionsFieldValues || [];
            return values.map((v: any) => v.label).filter(Boolean);
          }, qUuid).catch(() => []);`;

const replacement = `          const srOpts = await input.evaluate((el, uuid) => {
            const doc = el.ownerDocument || document;
            try {
              for (const s of Array.from(doc.querySelectorAll('script'))) {
                const text = s.textContent || '';
                const idx = text.indexOf('__OC_CONTEXT__');
                if (idx === -1) continue;
                const start = text.indexOf('{', idx);
                if (start === -1) continue;
                let depth = 0, end = -1;
                for (let i = start; i < text.length; i++) {
                  if (text[i] === '{') depth++;
                  else if (text[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
                }
                if (end !== -1) {
                  const ctx = JSON.parse(text.slice(start, end + 1));
                  const qs = ctx?.screeningConfiguration?.questions || [];
                  const q = qs.find((x: any) => x.id?.toLowerCase() === uuid);
                  const values = q?.fields?.[0]?.values || q?.questionsFields?.[0]?.questionsFieldValues || [];
                  return values.map((v: any) => v.label).filter(Boolean);
                }
              }
            } catch {}
            return [];
          }, qUuid).catch(() => []);`;

if (runner.includes(target)) {
  runner = runner.replace(target, replacement);
  console.log('Replaced target with replacement');
} else if (runner.includes(target.replace(/\n/g, '\r\n'))) {
  runner = runner.replace(target.replace(/\n/g, '\r\n'), replacement.replace(/\n/g, '\r\n'));
  console.log('Replaced target (CRLF) with replacement');
}

fs.writeFileSync('src/autoapply/runner.ts', runner, 'utf8');
console.log('Done!');
