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
      const f = page.frames().find((frame: any) => frame.url().includes('screening') || frame.url().includes('oneclick-ui')) || page.mainFrame();
      
      const res = await f.evaluate(async () => {
        const inp = document.getElementById('question_7e1aca25-0031-4d49-91cb-957d2c506294') as HTMLInputElement;
        if (!inp) return { error: 'input not found' };
        
        const container = inp.closest('spl-form-element, spl-select, oc-question') || inp.parentElement;
        const splSelect = container?.querySelector('spl-select') || inp.closest('spl-select');
        
        // Try clicking splSelect or inp
        if (splSelect) {
          (splSelect as any).click?.();
        } else {
          inp.click();
        }
        
        await new Promise(r => setTimeout(r, 500));
        
        // Check what popups or options are in DOM
        const optionsInDoc = Array.from(document.querySelectorAll('spl-option, spl-select-option, [role="option"], li, .option')).map(el => ({
          tag: el.tagName,
          text: el.textContent?.trim(),
          role: el.getAttribute('role'),
          id: el.id
        }));

        return {
          splSelectTag: splSelect?.tagName,
          splSelectClass: splSelect?.className,
          optionsCount: optionsInDoc.length,
          optionsSample: optionsInDoc.slice(0, 10)
        };
      });
      console.log('CLICK TEST RESULT:', res);
    }
  } finally {
    await runner.close().catch(() => {});
  }
}

main().catch(console.error);
