// scripts/pregenerate-resumes.ts
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'patchright';
import { generateDualAtsResume, type ResumeArchetype } from '../src/resume/deterministic-builder.js';

async function main() {
  const archetypes: ResumeArchetype[] = [
    'BACKEND', 'BACKEND_DISTRIBUTED', 'FULLSTACK', 'FULLSTACK_REACT',
    'DATA', 'DATA_ENGINEERING', 'AI_ML_SYSTEMS', 'DEVOPS', 'SYSTEMS_LOWLEVEL', 'GENERAL_SWE',
  ];
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  try {
    for (const arch of archetypes) {
      const res = await generateDualAtsResume(arch, 'state/autoapply/resumes', browser);
      if (arch === 'BACKEND') {
        fs.copyFileSync(res.pdfPath, path.resolve('state/autoapply/resumes/Shivam_Mahajan_Resume.pdf'));
      }
      console.log(`[PREGEN] ${arch}: docx=${path.basename(res.docxPath)} pdf=${path.basename(res.pdfPath)} clean=${res.verifiedClean} maxFreq=${res.maxTermFrequency}`);
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(err => {
  console.error('Failed to pregenerate resumes:', err);
  process.exit(1);
});
