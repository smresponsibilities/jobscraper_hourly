import fs from 'node:fs';

let runner = fs.readFileSync('src/autoapply/runner.ts', 'utf8');

// Replace the srQuestion lookup block with script parser from doc
const oldSrLookup = `          let srQuestion: any = null;
          if (/^question_([a-f0-9-]{10,})/i.test(el.id)) {
            const qUuid = RegExp.$1.toLowerCase();
            try {
              const win = doc.defaultView || (window as any);
              const oc = win?.__OC_CONTEXT__ || (window as any)?.__OC_CONTEXT__;
              const ocQuestions = oc?.screeningConfiguration?.questions;
              if (Array.isArray(ocQuestions)) {
                srQuestion = ocQuestions.find((q: any) => q.id?.toLowerCase() === qUuid) || null;
              }
            } catch {}
          }`;

const newSrLookup = `          let srQuestion: any = null;
          if (/^question_([a-f0-9-]{10,})/i.test(el.id)) {
            const qUuid = RegExp.$1.toLowerCase();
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
                  srQuestion = qs.find((q: any) => q.id?.toLowerCase() === qUuid) || null;
                  break;
                }
              }
            } catch {}
          }`;

if (runner.includes(oldSrLookup)) {
  runner = runner.replace(oldSrLookup, newSrLookup);
  console.log('Updated srQuestion script extraction in runner.ts');
} else if (runner.includes(oldSrLookup.replace(/\n/g, '\r\n'))) {
  runner = runner.replace(oldSrLookup.replace(/\n/g, '\r\n'), newSrLookup.replace(/\n/g, '\r\n'));
  console.log('Updated srQuestion script extraction (CRLF) in runner.ts');
}

// Ensure validDataQ and srQuestion.label take absolute priority in questionTitle
const oldQTitle = `            questionTitle: (() => {
              if (srQuestion?.label) {
                return srQuestion.label.trim();
              }
              const rawDataQ = (el.getAttribute('data-autoapply-question') || '').trim();
              const validDataQ = !rawDataQ || /^[✱*\\s]+$/.test(rawDataQ) || /^question_[a-f0-9-]{10,}$/i.test(rawDataQ) || /^spl-form-element/i.test(rawDataQ) ? '' : rawDataQ;`;

const newQTitle = `            questionTitle: (() => {
              const rawDataQ = (el.getAttribute('data-autoapply-question') || '').trim();
              const validDataQ = !rawDataQ || /^[✱*\\s]+$/.test(rawDataQ) || /^question_[a-f0-9-]{10,}$/i.test(rawDataQ) || /^spl-form-element/i.test(rawDataQ) ? '' : rawDataQ;
              if (validDataQ) return validDataQ;
              if (srQuestion?.label) return srQuestion.label.trim();`;

if (runner.includes(oldQTitle)) {
  runner = runner.replace(oldQTitle, newQTitle);
  console.log('Updated questionTitle priority in runner.ts');
} else if (runner.includes(oldQTitle.replace(/\n/g, '\r\n'))) {
  runner = runner.replace(oldQTitle.replace(/\n/g, '\r\n'), newQTitle.replace(/\n/g, '\r\n'));
  console.log('Updated questionTitle priority (CRLF) in runner.ts');
}

fs.writeFileSync('src/autoapply/runner.ts', runner, 'utf8');
console.log('Done!');
