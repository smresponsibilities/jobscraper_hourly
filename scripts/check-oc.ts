import { AutoApplyRunner } from '../src/autoapply/runner.js';
import { loadProfile } from '../src/autoapply/profile.js';

async function main() {
  const runner = new AutoApplyRunner();
  try {
    await runner.run({
      url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364',
      profile: loadProfile('state/autoapply/portal-review/candidate.json'),
      dryRun: false,
      submit: false,
      keepOpen: true,
      timeoutMs: 90000,
    });
    const page = (runner as any).page;
    if (page) {
      for (const [i, f] of page.frames().entries()) {
        const res = await f.evaluate(() => {
          const w = window as any;
          return {
            hasWinOC: !!w.__OC_CONTEXT__,
            hasParentOC: !!w.parent?.__OC_CONTEXT__,
            hasTopOC: !!w.top?.__OC_CONTEXT__,
            keys: w.__OC_CONTEXT__ ? Object.keys(w.__OC_CONTEXT__) : [],
            qCount: w.__OC_CONTEXT__?.screeningConfiguration?.questions?.length,
          };
        }).catch((e: any) => ({ err: e.message }));
        console.log(`Frame ${i} [${f.url().slice(0, 70)}]:`, res);
      }
    }
  } finally {
    await runner.close().catch(() => {});
  }
}

main().catch(console.error);
