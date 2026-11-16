process.env.AUTOAPPLY_DISABLE_HITL_POPUP = '1';
import { AutoApplyRunner } from '../src/autoapply/runner.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';

async function main() {
  const profile = loadProfile('state/autoapply/portal-review/candidate.json');
  const mailbox = mailboxFromEnvironment();
  const runner = new AutoApplyRunner();

  // Attach console listener to browser before runner initializes page
  await runner.initBrowser(true);
  
  // Hook into page when created
  const page = (runner as any).browserContext?.pages()?.[0];
  if (page) {
    page.on('console', (msg: any) => {
      const txt = msg.text();
      if (txt.includes('DEBUG')) console.log('[BROWSER CONSOLE]', txt);
    });
  }

  try {
    const report = await runner.run({
      url: 'https://jobs.smartrecruiters.com/BoschGroup/744000161220364',
      profile,
      mailbox,
      dryRun: false,
      submit: false,
      mode: 'stealth',
      timeoutMs: 45000,
    }).catch(() => {});

    // Inspect the frames
    for (const f of (runner as any).getPrioritizedFormFrames()) {
      const details = await f.evaluate(() => {
        const inp = document.getElementById('question_1e024997-0f9f-468b-82b4-74fae349c25e');
        const r20 = document.getElementById('spl-form-element_20');
        const r21 = document.getElementById('spl-form-element_21');
        return {
          inp: inp ? { tag: inp.tagName, type: (inp as any).type, outer: inp.outerHTML, parentTag: inp.parentElement?.tagName, parentOuter: inp.parentElement?.outerHTML.slice(0, 300) } : null,
          r20: r20 ? { tag: r20.tagName, outer: r20.outerHTML, text: r20.textContent, shadow: r20.shadowRoot ? r20.shadowRoot.innerHTML.slice(0, 200) : null } : null,
          r21: r21 ? { tag: r21.tagName, outer: r21.outerHTML, text: r21.textContent, shadow: r21.shadowRoot ? r21.shadowRoot.innerHTML.slice(0, 200) : null } : null,
        };
      }).catch(() => null);

      if (details?.inp) {
        console.log('Q5 EXACT DOM DETAILS:\n', JSON.stringify(details, null, 2));
      }
    }
  } finally {
    await runner.close().catch(() => {});
  }
}

main().catch(console.error);
