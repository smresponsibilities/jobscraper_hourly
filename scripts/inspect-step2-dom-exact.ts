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
      const inspect = await page.evaluate(() => {
        const selects = Array.from(document.querySelectorAll('spl-select')).map(el => ({
          tag: el.tagName,
          id: el.id,
          outer: el.outerHTML.slice(0, 300),
          shadow: (el as any).shadowRoot ? (el as any).shadowRoot.innerHTML.slice(0, 300) : null,
          children: Array.from(el.children).map(c => ({ tag: c.tagName, id: c.id, outer: c.outerHTML.slice(0, 150) }))
        }));

        const radios = Array.from(document.querySelectorAll('spl-radio-group, spl-radio')).map(el => ({
          tag: el.tagName,
          id: el.id,
          outer: el.outerHTML.slice(0, 200),
          label: el.getAttribute('label'),
          value: el.getAttribute('value'),
          checked: (el as any).checked,
          ariaChecked: el.getAttribute('aria-checked'),
          parent: el.parentElement?.tagName
        }));

        const inputs = Array.from(document.querySelectorAll('input[id^="question_"]')).map(el => ({
          id: el.id,
          type: (el as HTMLInputElement).type,
          value: (el as HTMLInputElement).value,
          parent: el.parentElement?.tagName + '#' + el.parentElement?.id,
          grandparent: el.parentElement?.parentElement?.tagName + '#' + el.parentElement?.parentElement?.id,
        }));

        return { selects, radios, inputs };
      });

      console.log('--- EXACT STEP 2 DOM ---');
      console.log(JSON.stringify(inspect, null, 2));
    }
  } finally {
    await runner.close().catch(() => {});
  }
}

main().catch(console.error);
