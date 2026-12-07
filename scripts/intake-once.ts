// One-shot intake poll (mirrors the drain's Phase A wiring): fetch the hourly
// catalogue, preflight, and import new requisitions into the shared queue.
// Read-mostly: only new requisitions are inserted (idempotent on re-run).
import { CatalogueIntake, HOURLY_CATALOGUE_URL } from '../src/autoapply/intake.js';
import { AutoaplyQueueManager } from '../src/autoapply/autoaply.js';
import { loadProfile } from '../src/autoapply/profile.js';
import path from 'node:path';

const stateDir = path.resolve('state/autoapply/portal-review');
const loadedProfile = loadProfile(path.resolve('state/autoapply/portal-review/candidate.json')) as any;
const profile = {
  ...loadedProfile,
  personal: loadedProfile.personal || {},
  professional: loadedProfile.professional || {},
};
import { createHash } from 'node:crypto';
const candidateId = createHash('sha256').update(String(loadedProfile.personal?.email || '').trim().toLowerCase()).digest('hex').slice(0, 20);
const queue = new AutoaplyQueueManager({
  statePath: path.resolve('state/autoapply/portal-review/queue.sqlite'),
  candidateId,
  infiniteMode: true,
});
const intake = new CatalogueIntake({
  source: HOURLY_CATALOGUE_URL,
  stateDir,
  queue,
  profile: () => profile,
});
const result = await intake.poll();
console.log('intake poll:', JSON.stringify(result));
const jobs = queue.list();
const ai = jobs.filter(j => /(?:^|\b)(?:ai|genai|generative)\b|machine learning|llm|ai engineer|ai\/ml/i.test(`${j.title} ${j.description?.slice(0, 400) || ''}`));
console.log('queue total:', jobs.length, '| ai-flavored rows:', ai.length);
for (const j of ai.slice(0, 12)) console.log('-', j.status, '|', (j.company || '').slice(0, 30), '|', (j.title || '').slice(0, 60), '|', j.jobUrl.slice(0, 60));
queue.close();
