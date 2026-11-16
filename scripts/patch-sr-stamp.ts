import fs from 'node:fs';

let runner = fs.readFileSync('src/autoapply/runner.ts', 'utf8');

const target = `    await this.repeatedSections(frame, options.profile, !!options.dryRun);
    await frame.evaluate(() => {`;

const stampCode = `    await this.repeatedSections(frame, options.profile, !!options.dryRun);
    // Ticket GEN-SR-SCREENING: SmartRecruiters oneclick-ui embedded screening question stamp
    await frame.evaluate(() => {
      try {
        const scripts = Array.from(document.querySelectorAll('script'));
        for (const s of scripts) {
          const text = s.textContent || '';
          const idx = text.indexOf('__OC_CONTEXT__');
          if (idx === -1) continue;
          const start = text.indexOf('{', idx);
          if (start === -1) continue;
          let depth = 0;
          let end = -1;
          for (let i = start; i < text.length; i++) {
            if (text[i] === '{') depth++;
            else if (text[i] === '}') {
              depth--;
              if (depth === 0) { end = i; break; }
            }
          }
          if (end !== -1) {
            const ctx = JSON.parse(text.slice(start, end + 1));
            const questions = ctx?.screeningConfiguration?.questions || [];
            for (const q of questions) {
              if (!q.id) continue;
              const input = document.getElementById(\`question_\${q.id}\`) || document.querySelector(\`[id*="\${q.id}"]\`);
              if (input) {
                input.setAttribute('data-autoapply-question', q.label || '');
                if (q.type === 'select') input.setAttribute('data-autoapply-widget-kind', 'select');
                if (q.required) input.setAttribute('data-autoapply-required', 'true');
                const vals = q.fields?.[0]?.values || q.questionsFields?.[0]?.questionsFieldValues;
                if (vals && vals.length > 0) {
                  input.setAttribute('data-autoapply-options', JSON.stringify(vals.map((v: any) => v.label).filter(Boolean)));
                }
              }
            }
            break;
          }
        }
      } catch {}
    }).catch(() => {});
    await frame.evaluate(() => {`;

if (!runner.includes('// Ticket GEN-SR-SCREENING: SmartRecruiters oneclick-ui embedded screening question stamp')) {
  runner = runner.replace(target, stampCode);
  if (!runner.includes('// Ticket GEN-SR-SCREENING: SmartRecruiters oneclick-ui embedded screening question stamp')) {
    runner = runner.replace(target.replace(/\n/g, '\r\n'), stampCode.replace(/\n/g, '\r\n'));
  }
  console.log('Added SmartRecruiters question stamper to runner.ts');
}

// Also in harvestControlOptions reading data-autoapply-options
const targetHarvest = `let effectiveHarvested = harvested;`;
const replacementHarvest = `let effectiveHarvested = harvested;
        const optAttr = await input.getAttribute('data-autoapply-options').catch(() => null);
        if (optAttr) {
          try {
            const parsedOpts = JSON.parse(optAttr);
            if (Array.isArray(parsedOpts) && parsedOpts.length > 0) {
              effectiveHarvested = { options: parsedOpts };
            }
          } catch {}
        }`;

if (!runner.includes('const optAttr = await input.getAttribute(\'data-autoapply-options\')')) {
  runner = runner.replace(targetHarvest, replacementHarvest);
  if (!runner.includes('const optAttr = await input.getAttribute(\'data-autoapply-options\')')) {
    runner = runner.replace(targetHarvest.replace(/\n/g, '\r\n'), replacementHarvest.replace(/\n/g, '\r\n'));
  }
  console.log('Added data-autoapply-options reader to runner.ts');
}

fs.writeFileSync('src/autoapply/runner.ts', runner, 'utf8');
console.log('runner.ts updated successfully!');
