import fs from 'node:fs';

// 1. Update candidate.json to include currentSalary
const candPath = 'state/autoapply/portal-review/candidate.json';
const cand = JSON.parse(fs.readFileSync(candPath, 'utf8'));
if (cand.professional && cand.professional.currentSalary === undefined) {
  cand.professional.currentSalary = 600000;
  fs.writeFileSync(candPath, JSON.stringify(cand, null, 2), 'utf8');
  console.log('Added currentSalary to candidate.json');
}

// 2. Update src/autoapply/runner.ts
let runner = fs.readFileSync('src/autoapply/runner.ts', 'utf8');

// 2a. Add spl-radio to INPUTS
if (!runner.includes('[role="radio"], spl-radio,')) {
  runner = runner.replace('[role="radio"],', '[role="radio"], spl-radio,');
  console.log('Added spl-radio to INPUTS in runner.ts');
}

// 2b. In fillFrame evaluateAll filter: skip question_<UUID> proxy inputs inside spl-radio-group
const targetFilter = `          if (workday && element.ownerDocument.querySelector('[data-automation-id^="formField-"]') && (!element.closest('[data-automation-id^="formField-"]') || element.closest('[data-automation-id="responsiveMonikerPrompt"],[data-automation-id="activeListContainer"]'))) return false;
          return true;`;

const replacementFilter = `          if (workday && element.ownerDocument.querySelector('[data-automation-id^="formField-"]') && (!element.closest('[data-automation-id^="formField-"]') || element.closest('[data-automation-id="responsiveMonikerPrompt"],[data-automation-id="activeListContainer"]'))) return false;
          if (/^question_[a-f0-9-]{10,}$/i.test(element.id)) {
            const container = element.closest('spl-form-element, [class*="form-element" i]');
            if (container && container.querySelector('spl-radio-group, spl-radio, [role="radiogroup"]')) {
              return false;
            }
          }
          return true;`;

if (!runner.includes('container.querySelector(\'spl-radio-group, spl-radio, [role="radiogroup"]\')')) {
  runner = runner.replace(targetFilter, replacementFilter);
  if (!runner.includes('container.querySelector(\'spl-radio-group, spl-radio, [role="radiogroup"]\')')) {
    runner = runner.replace(targetFilter.replace(/\n/g, '\r\n'), replacementFilter.replace(/\n/g, '\r\n'));
  }
  console.log('Added radio-group proxy input filter to runner.ts');
}

// 2c. Support spl-radio as roleRadio, optionLabel, radioVal, isRadioChecked
const targetRoleRadio = `          const roleRadio = el.getAttribute('role') === 'radio';`;
const replacementRoleRadio = `          const isSplRadio = el.tagName.toLowerCase() === 'spl-radio';
          const roleRadio = el.getAttribute('role') === 'radio' || isSplRadio;`;

if (!runner.includes('const isSplRadio = el.tagName.toLowerCase() === \'spl-radio\';')) {
  runner = runner.replace(targetRoleRadio, replacementRoleRadio);
  if (!runner.includes('const isSplRadio = el.tagName.toLowerCase() === \'spl-radio\';')) {
    runner = runner.replace(targetRoleRadio.replace(/\n/g, '\r\n'), replacementRoleRadio.replace(/\n/g, '\r\n'));
  }
  console.log('Added isSplRadio roleRadio handling to runner.ts');
}

// 2d. OptionLabel & Value for spl-radio
const targetOptLabel = `optionLabel: labels || el.closest('label')?.textContent || (roleRadio ? el.textContent || '' : ''),`;
const replacementOptLabel = `optionLabel: labels || el.closest('label')?.textContent || (roleRadio ? (isSplRadio ? (el.getAttribute('label') || el.getAttribute('value') || (el as any).value || (el as any).shadowRoot?.textContent?.trim() || el.textContent?.trim() || '') : (el.textContent || '')) : ''),`;

if (!runner.includes('isSplRadio ? (el.getAttribute(\'label\')')) {
  runner = runner.replace(targetOptLabel, replacementOptLabel);
  if (!runner.includes('isSplRadio ? (el.getAttribute(\'label\')')) {
    runner = runner.replace(targetOptLabel.replace(/\n/g, '\r\n'), replacementOptLabel.replace(/\n/g, '\r\n'));
  }
  console.log('Added spl-radio optionLabel to runner.ts');
}

// 2e. Ancestor label climbing in questionTitle
const targetAncestorClimb = `                if (!qt || /^[✱*\\s]+$/.test(qt) || /^question_[a-f0-9-]{10,}$/i.test(qt) || /^spl-form-element/i.test(qt)) {
                  let p: HTMLElement | null = effectiveEl.parentElement;
                  for (let depth = 0; depth < 8 && p && p !== doc.body; depth++) {
                    const texts = Array.from(p.querySelectorAll('label, legend, [class*="label" i], [class*="title" i], [class*="question" i], p, span'))
                      .map(node => (node.textContent || '').trim())
                      .filter(txt => txt && !/^[✱*\\s]+$/.test(txt) && !/^question_[a-f0-9-]{10,}$/i.test(txt) && !/^spl-form-element/i.test(txt));
                    if (texts.length > 0) {
                      qt = texts[0]!;
                      break;
                    }
                    p = p.parentElement;
                  }
                }`;

const replacementAncestorClimb = `                if (!qt || /^[✱*\\s]+$/.test(qt) || /^question_[a-f0-9-]{10,}$/i.test(qt) || /^spl-form-element/i.test(qt)) {
                  let p: HTMLElement | null = effectiveEl.parentElement;
                  for (let depth = 0; depth < 8 && p && p !== doc.body; depth++) {
                    if (p.id) {
                      try {
                        const l = doc.querySelector(\`label[for="\${CSS.escape(p.id)}"]\`);
                        const lTxt = l?.textContent?.trim() || '';
                        if (lTxt && !/^[✱*\\s]+$/.test(lTxt) && !/^question_[a-f0-9-]{10,}$/i.test(lTxt) && !/^spl-form-element/i.test(lTxt)) {
                          qt = lTxt;
                          break;
                        }
                      } catch {}
                    }
                    const lAttr = p.getAttribute('label') || p.getAttribute('data-question') || p.getAttribute('aria-label');
                    if (lAttr && !/^[✱*\\s]+$/.test(lAttr.trim()) && !/^question_[a-f0-9-]{10,}$/i.test(lAttr) && !/^spl-form-element/i.test(lAttr)) {
                      qt = lAttr.trim();
                      break;
                    }
                    const sr = (p as any).shadowRoot;
                    if (sr) {
                      const sLabel = sr.querySelector('label, legend, [class*="label" i], [class*="title" i], [class*="question" i]');
                      const sTxt = sLabel?.textContent?.trim() || '';
                      if (sTxt && !/^[✱*\\s]+$/.test(sTxt) && !/^question_[a-f0-9-]{10,}$/i.test(sTxt) && !/^spl-form-element/i.test(sTxt)) {
                        qt = sTxt;
                        break;
                      }
                    }
                    const texts = Array.from(p.querySelectorAll('label, legend, [class*="label" i], [class*="title" i], [class*="question" i], p, span'))
                      .map(node => (node.textContent || '').trim())
                      .filter(txt => txt && !/^[✱*\\s]+$/.test(txt) && !/^question_[a-f0-9-]{10,}$/i.test(txt) && !/^spl-form-element/i.test(txt));
                    if (texts.length > 0) {
                      qt = texts[0]!;
                      break;
                    }
                    p = p.parentElement;
                  }
                }`;

if (!runner.includes('doc.querySelector(`label[for="${CSS.escape(p.id)}"]`)')) {
  runner = runner.replace(targetAncestorClimb, replacementAncestorClimb);
  if (!runner.includes('doc.querySelector(`label[for="${CSS.escape(p.id)}"]`)')) {
    runner = runner.replace(targetAncestorClimb.replace(/\n/g, '\r\n'), replacementAncestorClimb.replace(/\n/g, '\r\n'));
  }
  console.log('Added enhanced ancestor label climbing to runner.ts');
}

// 2f. Guard effectiveQuestion at line 3279 against question_<UUID> and spl- IDs
const targetEffectiveQ = `        const effectiveQuestion = ((info.questionTitle && !/^[✱*\\s]+$/.test(info.questionTitle) ? info.questionTitle : '') || (info.label && !/^[✱*\\s]+$/.test(info.label) ? info.label : '') || (info.ariaLabel && !/^[✱*\\s]+$/.test(info.ariaLabel) ? info.ariaLabel : '') || info.name || info.id || 'question').trim().slice(0, 500);`;

const replacementEffectiveQ = `        const cleanFallbackId = !info.id || /^question_[a-f0-9-]{10,}$/i.test(info.id) || /^spl-/i.test(info.id) ? '' : info.id;
        const cleanFallbackName = !info.name || /^question_[a-f0-9-]{10,}$/i.test(info.name) || /^spl-/i.test(info.name) ? '' : info.name;
        const cleanQTitle = info.questionTitle && !/^[✱*\\s]+$/.test(info.questionTitle) && !/^question_[a-f0-9-]{10,}$/i.test(info.questionTitle) ? info.questionTitle : '';
        const effectiveQuestion = (cleanQTitle || (info.label && !/^[✱*\\s]+$/.test(info.label) ? info.label : '') || (info.ariaLabel && !/^[✱*\\s]+$/.test(info.ariaLabel) ? info.ariaLabel : '') || cleanFallbackName || cleanFallbackId || 'question').trim().slice(0, 500);`;

if (!runner.includes('cleanFallbackId')) {
  runner = runner.replace(targetEffectiveQ, replacementEffectiveQ);
  if (!runner.includes('cleanFallbackId')) {
    runner = runner.replace(targetEffectiveQ.replace(/\n/g, '\r\n'), replacementEffectiveQ.replace(/\n/g, '\r\n'));
  }
  console.log('Guarded effectiveQuestion in runner.ts');
}

// 2g. spl-radio click handling
const targetRadioClick = `            if (await input.getAttribute('role') === 'radio') {`;
const replacementRadioClick = `            const isSplRadioElem = await input.evaluate(el => el.tagName.toLowerCase() === 'spl-radio').catch(() => false);
            if (await input.getAttribute('role') === 'radio' || isSplRadioElem) {
              await input.evaluate(el => {
                (el as any).click?.();
                (el as any).checked = true;
                el.setAttribute('aria-checked', 'true');
                el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              }).catch(() => {});`;

if (!runner.includes('isSplRadioElem')) {
  runner = runner.replace(targetRadioClick, replacementRadioClick);
  if (!runner.includes('isSplRadioElem')) {
    runner = runner.replace(targetRadioClick.replace(/\n/g, '\r\n'), replacementRadioClick.replace(/\n/g, '\r\n'));
  }
  console.log('Added spl-radio click handling to runner.ts');
}

fs.writeFileSync('src/autoapply/runner.ts', runner, 'utf8');
console.log('runner.ts updated successfully!');

// 3. Update src/autoapply/distiller.ts
let distiller = fs.readFileSync('src/autoapply/distiller.ts', 'utf8');

const targetDistillerExplicitFor = `      if (el.id) {
        const explicitFor = (root as Document).querySelector?.(\`label[for="\${CSS.escape(el.id)}"]\`);
        if (explicitFor?.textContent?.trim()) question = explicitFor.textContent.trim();
      }`;

const replacementDistillerExplicitFor = `      if (el.id) {
        const explicitFor = (root as Document).querySelector?.(\`label[for="\${CSS.escape(el.id)}"]\`);
        if (explicitFor?.textContent?.trim()) question = explicitFor.textContent.trim();
      }
      if (!question || question === 'Field') {
        const container = el.closest('spl-form-element, spl-radio-group, spl-select, spl-autocomplete, [class*="form-element" i]');
        if (container?.id) {
          const explicitFor = (root as Document).querySelector?.(\`label[for="\${CSS.escape(container.id)}"]\`);
          if (explicitFor?.textContent?.trim()) question = explicitFor.textContent.trim();
        }
      }`;

if (!distiller.includes('const container = el.closest(\'spl-form-element')) {
  distiller = distiller.replace(targetDistillerExplicitFor, replacementDistillerExplicitFor);
  if (!distiller.includes('const container = el.closest(\'spl-form-element')) {
    distiller = distiller.replace(targetDistillerExplicitFor.replace(/\n/g, '\r\n'), replacementDistillerExplicitFor.replace(/\n/g, '\r\n'));
  }
  console.log('Added container explicitFor check to distiller.ts');
}

fs.writeFileSync('src/autoapply/distiller.ts', distiller, 'utf8');
console.log('distiller.ts updated successfully!');
