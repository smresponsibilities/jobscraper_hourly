import fs from 'node:fs';

// --- 1. PATCH src/autoapply/runner.ts ---
let runner = fs.readFileSync('src/autoapply/runner.ts', 'utf8');

// 1a. Add srQuestion lookup before return {
const needleRowKeys = `const rowKeys = workdayRow ? [...new Set(Array.from(root.querySelectorAll('[id],[data-automation-id]')).flatMap(node => [node.id, node.getAttribute('data-automation-id') || ''].map(id => new RegExp('^' + workdayRow[1] + '-(\\\\d+)(?:--|$)').exec(id)?.[1]).filter(Boolean)))] : [];`;

const replacementSrLookup = `${needleRowKeys}
          let srQuestion: any = null;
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

if (!runner.includes('let srQuestion: any = null;')) {
  runner = runner.replace(needleRowKeys, replacementSrLookup);
  console.log('Added srQuestion lookup to runner.ts');
}

// 1b. Update combobox in return {
const needleCombobox = `combobox: el.getAttribute('role') === 'combobox' || el.getAttribute('data-uxi-widget-type') === 'selectinput' || (el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'listbox'),`;
const replacementCombobox = `combobox: el.getAttribute('role') === 'combobox' || el.getAttribute('data-uxi-widget-type') === 'selectinput' || (el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'listbox') || el.tagName.toLowerCase() === 'spl-select' || !!el.closest('spl-select') || (!!srQuestion && srQuestion.type === 'select'),`;

if (!runner.includes('srQuestion.type === \'select\'')) {
  runner = runner.replace(needleCombobox, replacementCombobox);
  console.log('Updated combobox detection to include spl-select and srQuestion in runner.ts');
}

// 1c. Update questionTitle in return {
const needleQTitleStart = `questionTitle: (() => {`;
const replacementQTitleStart = `questionTitle: (() => {
              if (srQuestion?.label) {
                return srQuestion.label.trim();
              }`;

if (!runner.includes('if (srQuestion?.label) {')) {
  runner = runner.replace(needleQTitleStart, replacementQTitleStart);
  console.log('Added srQuestion.label fast-path to questionTitle in runner.ts');
}

// 1d. Clean questionTitle ending to never return '*'
const needleQTitleEnd = `return qt;
            })(),`;
const replacementQTitleEnd = `if (!qt || /^[✱*\\s]+$/.test(qt)) qt = '';
              return qt;
            })(),`;

if (!runner.includes('if (!qt || /^[✱*\\s]+$/.test(qt)) qt = \'\';')) {
  runner = runner.replace(needleQTitleEnd, replacementQTitleEnd);
  console.log('Guaranteed clean non-asterisk questionTitle in runner.ts');
}

// 1e. Update required in return {
const needleRequired = `(el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'listbox' && /\\bRequired\\b/i.test(el.getAttribute('aria-label') || ''))`;
const replacementRequired = `(el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'listbox' && /\\bRequired\\b/i.test(el.getAttribute('aria-label') || '')) || !!el.closest('spl-radio-group[required], spl-form-element[required], [aria-required="true"]') || !!srQuestion?.required`;

if (!runner.includes('|| !!srQuestion?.required')) {
  runner = runner.replace(needleRequired, replacementRequired);
  console.log('Updated required detection in runner.ts');
}

// 1f. Harvested options fallback for SmartRecruiters questions
const needleHarvest = `const binaryOptions = harvested?.options.filter(option => !/^(?:select|choose|please select|--)/i.test(option.trim()));`;
const replacementHarvest = `let effectiveHarvested = harvested;
        if ((!effectiveHarvested || !effectiveHarvested.options || effectiveHarvested.options.length === 0) && /^question_([a-f0-9-]{10,})/i.test(info.id)) {
          const qUuid = RegExp.$1.toLowerCase();
          const srOpts = await input.evaluate((el, uuid) => {
            const win = el.ownerDocument.defaultView || (window as any);
            const oc = win?.__OC_CONTEXT__ || (window as any)?.__OC_CONTEXT__;
            const q = oc?.screeningConfiguration?.questions?.find((x: any) => x.id?.toLowerCase() === uuid);
            const values = q?.fields?.[0]?.values || q?.questionsFields?.[0]?.questionsFieldValues || [];
            return values.map((v: any) => v.label).filter(Boolean);
          }, qUuid).catch(() => []);
          if (srOpts && srOpts.length > 0) {
            effectiveHarvested = { options: srOpts };
          }
        }
        const binaryOptions = effectiveHarvested?.options.filter(option => !/^(?:select|choose|please select|--)/i.test(option.trim()));`;

if (!runner.includes('let effectiveHarvested = harvested;')) {
  runner = runner.replace(needleHarvest, replacementHarvest);
  runner = runner.replace(/harvested\?\.options/g, 'effectiveHarvested?.options');
  console.log('Added SmartRecruiters __OC_CONTEXT__ option harvesting in runner.ts');
}

fs.writeFileSync('src/autoapply/runner.ts', runner, 'utf8');
console.log('runner.ts saved successfully');

// --- 2. PATCH src/autoapply/answers.ts ---
let answers = fs.readFileSync('src/autoapply/answers.ts', 'utf8');

const needleAnswers = `  if (/\\bconsent\\s+to\\s+receiving\\s+(?:sms|text|whatsapp)\\s+messages\\b/i.test(q) && profile.recruitmentPrivacyConsent === true) {
    return result(true, 'explicit_profile', ['recruitmentPrivacyConsent'], 'sms_whatsapp_consent');
  }`;

const replacementAnswers = `  if (/\\bconsent\\s+to\\s+receiving\\s+(?:sms|text|whatsapp)\\s+messages\\b/i.test(q) && profile.recruitmentPrivacyConsent === true) {
    return result(true, 'explicit_profile', ['recruitmentPrivacyConsent'], 'sms_whatsapp_consent');
  }
  if (category === 'former_employee' || /\\b(?:associated with|worked (?:for|at)|employed by)\\b.*\\b(?:earlier|before|previously)\\b/i.test(q)) {
    const company = context.company?.toLowerCase() || '';
    const prior = !!(company && (profile.experience || []).some(e => e.company?.toLowerCase().includes(company)));
    if (context.options?.length) {
      const choice = context.options.find(o => prior ? /^yes\\b/i.test(o.trim()) : /^no\\b/i.test(o.trim()));
      if (choice) return result(choice, 'explicit_profile', ['experience']);
    }
    return result(prior ? 'Yes' : 'No', 'explicit_profile', ['experience']);
  }
  if (/\\b(?:other|competing)\\s+offers?\\b.*\\b(?:in\\s+hand|holding|active)\\b/i.test(q)) {
    if (context.options?.length) {
      const noOpt = context.options.find(o => /^no\\b/i.test(o.trim()));
      if (noOpt) return result(noOpt, 'explicit_profile', []);
    }
    return result('No', 'explicit_profile', []);
  }
  if (/\\b(?:connected with|relatives?|friends?|know any)\\b.*\\b(?:associates?|employees?|working)\\b/i.test(q)) {
    if (context.options?.length) {
      const noOpt = context.options.find(o => /^no\\b/i.test(o.trim()));
      if (noOpt) return result(noOpt, 'explicit_profile', []);
    }
    return result('No', 'explicit_profile', []);
  }
  if (/\\b(?:automated\\s+solutions?|talenthub|applicant\\s+tracking\\s+system|ai\\s+usage)\\b.*\\b(?:consent|agree|usage)\\b/i.test(q)) {
    if (context.options?.length) {
      const yesOpt = context.options.find(o => /^yes\\b/i.test(o.trim()));
      if (yesOpt) return result(yesOpt, 'explicit_profile', ['recruitmentPrivacyConsent']);
    }
    return result('Yes', 'explicit_profile', ['recruitmentPrivacyConsent']);
  }
  if (/\\b(?:preferred|desired|target)\\s+location\\b/i.test(q)) {
    const city = profile.personal.city;
    if (context.options?.length) {
      const match = context.options.find(o => normalizeQuestion(o).includes('bangalore') || normalizeQuestion(o).includes('bengaluru'));
      if (match) return result(match, 'explicit_profile', ['personal.city']);
    }
    return result(city, 'explicit_profile', ['personal.city']);
  }
  if (/\\b(?:what\\s+is\\s+your\\s+)?qualification\\b/i.test(q)) {
    const degree = profile.education[0]?.degree || '';
    if (context.options?.length) {
      const match = context.options.find(o => /b\\.?e|b\\.?tech|bachelor/i.test(o));
      if (match) return result(match, 'explicit_profile', ['education.0.degree']);
    }
    return result(degree, 'explicit_profile', ['education.0.degree']);
  }
  if (/\\b(?:what\\s+is\\s+your\\s+)?work\\s+experience\\b/i.test(q) && context.options?.length) {
    const years = profile.professional.totalYearsExperience;
    const match = context.options.find(o => {
      const parts = o.match(/(\\d+)\\s*[-to]+\\s*(\\d+)/);
      if (parts) {
        const min = parseInt(parts[1], 10);
        const max = parseInt(parts[2], 10);
        return years >= min && years <= max;
      }
      return false;
    });
    if (match) return result(match, 'explicit_profile', ['professional.totalYearsExperience']);
  }`;

if (!answers.includes('category === \'former_employee\' || /\\b(?:associated with')) {
  answers = answers.replace(needleAnswers, replacementAnswers);
  fs.writeFileSync('src/autoapply/answers.ts', answers, 'utf8');
  console.log('answers.ts saved successfully');
}
