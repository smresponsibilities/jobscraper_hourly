process.env.AUTOAPPLY_DISABLE_HITL_POPUP = '1';
import { AutoApplyRunner } from '../src/autoapply/runner.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';

async function main() {
  const profile = loadProfile('state/autoapply/portal-review/candidate.json');
  const mailbox = mailboxFromEnvironment();
  const runner = new AutoApplyRunner();

  try {
    await runner.run({
      url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364',
      profile,
      mailbox,
      dryRun: false,
      submit: false,
      keepOpen: true,
      mode: 'stealth',
      timeoutMs: 90000,
    });

    const page = (runner as any).page;
    if (page) {
      const frame = page.frames().find((f: any) => f.url().includes('screening') || f.url().includes('oneclick-ui')) || page.mainFrame();
      const info = await frame.evaluate(() => {
        const input = document.querySelector('input[id^="question_7e1aca25"]') as HTMLInputElement;
        if (!input) return { found: false };
        const container = input.closest('spl-form-element, oc-question, [class*="form-element" i]');
        const splSelect = container?.querySelector('spl-select') || input.closest('spl-select');
        return {
          found: true,
          inputTag: input.tagName,
          inputId: input.id,
          inputType: input.type,
          inputOuter: input.outerHTML.slice(0, 200),
          containerTag: container?.tagName,
          containerId: container?.id,
          containerOuter: container?.outerHTML.slice(0, 300),
          splSelectTag: splSelect?.tagName,
          splSelectOuter: splSelect?.outerHTML.slice(0, 300),
          splSelectShadow: (splSelect as any)?.shadowRoot?.innerHTML?.slice(0, 300),
          labels: Array.from(document.querySelectorAll('label')).map(l => ({ for: l.getAttribute('for'), txt: l.textContent?.replace(/\s+/g, ' ').trim() })).slice(0, 20)
        };
      });

      console.log('--- Q7 INSPECTION ---');
      console.log(JSON.stringify(info, null, 2));
    }
  } finally {
    await runner.close().catch(() => {});
  }
}

main().catch(console.error);
