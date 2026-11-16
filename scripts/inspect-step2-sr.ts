process.env.AUTOAPPLY_DISABLE_HITL_POPUP = '1';
import { AutoApplyRunner } from '../src/autoapply/runner.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';

async function main() {
  const profile = loadProfile('state/autoapply/portal-review/candidate.json');
  const mailbox = mailboxFromEnvironment();
  const runner = new AutoApplyRunner();

  await runner.initBrowser(true);
  try {
    // Run copilot mode (fast) up to step 2
    await runner.run({
      url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364',
      profile,
      mailbox,
      dryRun: false,
      submit: false,
      mode: 'copilot',
      timeoutMs: 60000,
      maxSteps: 2,
    });

    // Now inspect all spl-form-element in the page
    const page = (runner as any).page;
    if (page) {
      const summary = await page.evaluate(() => {
        const elements = Array.from(document.querySelectorAll('spl-form-element, [id^="question_"], spl-radio-group, spl-radio'));
        return elements.map(el => {
          const shadow = (el as any).shadowRoot;
          return {
            tag: el.tagName,
            id: el.id,
            className: el.className,
            labelAttr: el.getAttribute('label'),
            ariaLabel: el.getAttribute('aria-label'),
            dataQuestion: el.getAttribute('data-autoapply-question'),
            textSnippet: (el.textContent || '').replace(/\s+/g, ' ').slice(0, 100),
            shadowSnippet: shadow ? (shadow.textContent || '').replace(/\s+/g, ' ').slice(0, 100) : null,
            childrenTags: Array.from(el.children).map(c => `${c.tagName}#${c.id}`),
          };
        });
      });
      console.log('STEP 2 ELEMENTS:\n', JSON.stringify(summary, null, 2));
    }
  } finally {
    await runner.close().catch(() => {});
  }
}

main().catch(console.error);
