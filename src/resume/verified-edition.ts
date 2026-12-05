import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { selectBestArchetypeByJdHardMatch } from './deterministic-builder.js';

export const resumeEdition = path.resolve('state/autoapply/resumes/metric-edition');

export function verifyResumePair(pdfPath: string, folder = resumeEdition): boolean {
  if (path.dirname(path.resolve(pdfPath)) !== folder || path.extname(pdfPath) !== '.pdf') return false;
  try {
    const hashes = JSON.parse(readFileSync(path.join(folder, 'verified.json'), 'utf8'));
    return [pdfPath, pdfPath.replace(/\.pdf$/, '.docx')].every(file =>
      createHash('sha256').update(readFileSync(file)).digest('hex') === hashes[path.basename(file)]
    );
  } catch { return false; }
}

export function selectVerifiedResume(title: string, description: string, folder = resumeEdition): string {
  const match = selectBestArchetypeByJdHardMatch(title, description);
  const android = /\bandroid\b/i.test(title) || (!title.trim() && /jetpack compose/i.test(description));
  const role = android ? 'ANDROID' : match.matchScore ? match.archetype : 'MASTER';
  for (const name of new Set([role, 'MASTER'])) {
    const pdf = path.join(folder, name + '.pdf');
    if (verifyResumePair(pdf, folder)) return pdf;
  }
  throw new Error('No verified role résumé or master available; review before submission');
}
