import fs from 'node:fs';

// 1. Update distiller.ts
let distiller = fs.readFileSync('src/autoapply/distiller.ts', 'utf8');

const targetDistiller = `    const explicitTitle = box.querySelector('legend,.ashby-application-form-question-title,[data-automation-id$="-legend"],.application-label,.field-label')?.textContent?.trim();
    const labels = isRadioOrCheckbox ? '' : Array.from((el as HTMLInputElement).labels || []).map(label => label.textContent || '').join(' ').trim();
    const clone = box.cloneNode(true) as Element;`;

const replacementDistiller = `    const explicitTitle = box.querySelector('legend,.ashby-application-form-question-title,[data-automation-id$="-legend"],.application-label,.field-label')?.textContent?.trim();
    const rawLabels = isRadioOrCheckbox ? '' : Array.from((el as HTMLInputElement).labels || []).map(label => label.textContent || '').join(' ').trim();
    const isGenericDropzoneLabel = input.type === 'file' && /^(?:choose\\s+a\\s+file|or\\s+drop\\s+it\\s+here|drop\\s+files?|drag\\s+and\\s+drop|browse\\s+files?|upload\\s+file)/i.test(rawLabels);
    const fileContainerLabel = input.type === 'file'
      ? (box.querySelector('label:not([for*="dropzone"]), spl-label, [class*="field__label" i], [class*="label" i], legend, h3, h4')?.textContent?.trim() ||
         el.closest('spl-form-element, oc-form-element, [class*="form-element" i], [class*="form-group" i], .field, [class*="fieldEntry" i], fieldset, [data-test*="upload" i], .c-field')?.querySelector('label:not([for*="dropzone"]), spl-label, [class*="field__label" i], [class*="label" i], legend')?.textContent?.trim() ||
         (el.closest('[data-test*="resume" i], [class*="resume" i], [id*="resume" i]') ? 'Resume' : ''))
      : '';
    const labels = isGenericDropzoneLabel ? '' : rawLabels;
    const clone = box.cloneNode(true) as Element;`;

if (!distiller.includes(targetDistiller)) {
  // Try CRLF
  const targetCRLF = targetDistiller.replace(/\n/g, '\r\n');
  const replacementCRLF = replacementDistiller.replace(/\n/g, '\r\n');
  if (distiller.includes(targetCRLF)) {
    distiller = distiller.replace(targetCRLF, replacementCRLF);
    console.log('distiller.ts matched with CRLF');
  } else {
    console.error('Target not found in distiller.ts');
  }
} else {
  distiller = distiller.replace(targetDistiller, replacementDistiller);
  console.log('distiller.ts matched with LF');
}

// Also update question line in distiller
const targetQ = `let question = groupPrompt || linked || explicitTitle || labels || candidateText;`;
const replacementQ = `let question = groupPrompt || linked || explicitTitle || fileContainerLabel || labels || candidateText;`;

if (distiller.includes(targetQ)) {
  distiller = distiller.replace(targetQ, replacementQ);
  console.log('distiller question line matched');
} else if (distiller.includes(targetQ.replace(/\n/g, '\r\n'))) {
  distiller = distiller.replace(targetQ.replace(/\n/g, '\r\n'), replacementQ.replace(/\n/g, '\r\n'));
  console.log('distiller question line matched CRLF');
}

fs.writeFileSync('src/autoapply/distiller.ts', distiller, 'utf8');

// 2. Update runner.ts
let runner = fs.readFileSync('src/autoapply/runner.ts', 'utf8');

// Update selectIdentifiedResumeInput
const targetSelect = `export async function selectIdentifiedResumeInput(pageOrFrame: Page | Frame): Promise<Locator | undefined> {
  const matches: Locator[] = [];
  for (const input of await pageOrFrame.locator('input[type="file"]').all()) {
    const label = await input.evaluate(el => {
      const control = el as HTMLInputElement;
      const root = el.getRootNode() as Document | ShadowRoot;
      const referenced = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean).map(id => root.getElementById(id)?.textContent || '').join(' ');
      return [el.id, el.getAttribute('name'), el.getAttribute('aria-label'), referenced, ...Array.from(control.labels || []).map(item => item.textContent || '')].filter(Boolean).join(' ');
    }).catch(() => '');
    if (classifyFileUploadSlot(label) === 'resume') matches.push(input);
  }
  return matches.length === 1 ? matches[0] : undefined;
}`;

const replacementSelect = `export async function selectIdentifiedResumeInput(pageOrFrame: Page | Frame): Promise<Locator | undefined> {
  const matches: Locator[] = [];
  for (const input of await pageOrFrame.locator('input[type="file"]').all()) {
    const label = await input.evaluate(el => {
      const control = el as HTMLInputElement;
      const root = el.getRootNode() as Document | ShadowRoot;
      const referenced = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean).map(id => root.getElementById(id)?.textContent || '').join(' ');
      const container = el.closest('spl-form-element, oc-form-element, [class*="form-element" i], [class*="form-group" i], .field, [class*="fieldEntry" i], fieldset, [data-test*="upload" i], .c-field, div');
      const containerLabel = container?.querySelector('label:not([for*="dropzone"]), spl-label, [class*="field__label" i], [class*="label" i], legend, h1, h2, h3, h4')?.textContent || '';
      const outerMeta = el.closest('[data-test*="resume" i], [class*="resume" i], [id*="resume" i], [data-test*="cv" i]') ? 'resume' : '';
      const autoapplyQ = el.getAttribute('data-autoapply-question') || '';
      return [el.id, el.getAttribute('name'), el.getAttribute('aria-label'), referenced, containerLabel, outerMeta, autoapplyQ, ...Array.from(control.labels || []).map(item => item.textContent || '')].filter(Boolean).join(' ');
    }).catch(() => '');
    if (classifyFileUploadSlot(label) === 'resume') matches.push(input);
  }
  return matches.length === 1 ? matches[0] : undefined;
}`;

if (runner.includes(targetSelect)) {
  runner = runner.replace(targetSelect, replacementSelect);
  console.log('runner.ts selectIdentifiedResumeInput matched LF');
} else if (runner.includes(targetSelect.replace(/\n/g, '\r\n'))) {
  runner = runner.replace(targetSelect.replace(/\n/g, '\r\n'), replacementSelect.replace(/\n/g, '\r\n'));
  console.log('runner.ts selectIdentifiedResumeInput matched CRLF');
} else {
  console.error('Target selectIdentifiedResumeInput not found');
}

// Update ensureResumeUploadedBeforeSubmit
const targetEnsure = `    const input = await selectIdentifiedResumeInput(page);
    if (!input) {
      if (knownHashes.some(hash => uploadedHashes.includes(hash))) return;
      throw new Error('Resume upload cannot be verified before submission');
    }`;

const replacementEnsure = `    if (knownHashes.some(hash => uploadedHashes.includes(hash))) return;
    const input = await selectIdentifiedResumeInput(page);
    if (!input) {
      throw new Error('Resume upload cannot be verified before submission');
    }`;

if (runner.includes(targetEnsure)) {
  runner = runner.replace(targetEnsure, replacementEnsure);
  console.log('runner.ts ensureResumeUploadedBeforeSubmit matched LF');
} else if (runner.includes(targetEnsure.replace(/\n/g, '\r\n'))) {
  runner = runner.replace(targetEnsure.replace(/\n/g, '\r\n'), replacementEnsure.replace(/\n/g, '\r\n'));
  console.log('runner.ts ensureResumeUploadedBeforeSubmit matched CRLF');
} else {
  console.error('Target ensureResumeUploadedBeforeSubmit not found');
}

// Update uploadSlot resolution in filling loop
const targetUploadSlot = `        const uploadSlot = info.type === 'file' ? classifyFileUploadSlot(descriptor) : 'other_optional';`;
const replacementUploadSlot = `        let uploadSlot = info.type === 'file' ? classifyFileUploadSlot(\`\${descriptor} \${info.questionTitle || ''}\`) : 'other_optional';
        if (info.type === 'file' && uploadSlot === 'other_optional') {
          const extraMeta = await input.evaluate(el => {
            const container = el.closest('spl-form-element, oc-form-element, [class*="form-element" i], [class*="form-group" i], .field, [class*="fieldEntry" i], fieldset, [data-test*="upload" i], .c-field, div');
            const containerLabel = container?.querySelector('label:not([for*="dropzone"]), spl-label, [class*="field__label" i], [class*="label" i], legend, h1, h2, h3, h4')?.textContent || '';
            const outerMeta = el.closest('[data-test*="resume" i], [class*="resume" i], [id*="resume" i], [data-test*="cv" i]') ? 'resume' : '';
            const autoapplyQ = el.getAttribute('data-autoapply-question') || '';
            return \`\${containerLabel} \${outerMeta} \${autoapplyQ}\`;
          }).catch(() => '');
          if (extraMeta) {
            const slot = classifyFileUploadSlot(extraMeta);
            if (slot !== 'other_optional') uploadSlot = slot;
          }
          if (uploadSlot === 'other_optional' && /spl-dropzone-file-input-1/i.test(info.id || '')) {
            uploadSlot = 'resume';
          }
        }`;

if (runner.includes(targetUploadSlot)) {
  runner = runner.replace(targetUploadSlot, replacementUploadSlot);
  console.log('runner.ts uploadSlot matched LF');
} else if (runner.includes(targetUploadSlot.replace(/\n/g, '\r\n'))) {
  runner = runner.replace(targetUploadSlot.replace(/\n/g, '\r\n'), replacementUploadSlot.replace(/\n/g, '\r\n'));
  console.log('runner.ts uploadSlot matched CRLF');
} else {
  console.error('Target uploadSlot not found');
}

fs.writeFileSync('src/autoapply/runner.ts', runner, 'utf8');
console.log('Done!');
