process.env.AUTOAPPLY_DISABLE_HITL_POPUP = '1';
import { chromium } from 'playwright';

async function main() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  
  // Go to Bosch
  await page.goto('https://jobs.smartrecruiters.com/BoschGroup/744000161220364');
  await page.waitForTimeout(2000);

  // Click apply
  const apply = page.locator('a#st-apply, [data-test="apply-button"]').first();
  if (await apply.isVisible()) {
    await apply.click();
    await page.waitForTimeout(3000);
  }

  // Look for any text on page mentioning "notice period", "CTC", "experience", "qualification"
  // Or find all form questions on page
  const questions = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('*'));
    const matched = [];
    for (const el of items) {
      if (el.id && el.id.startsWith('question_')) {
        let p = el.parentElement;
        let text = '';
        while (p && p.tagName !== 'BODY') {
          const t = (p.textContent || '').trim().replace(/\s+/g, ' ');
          if (t.length > 5 && t.length < 300 && !t.startsWith(text)) {
            text = t;
          }
          p = p.parentElement;
        }
        matched.push({
          id: el.id,
          tagName: el.tagName,
          type: (el as HTMLInputElement).type,
          className: el.className,
          outerHTML: el.outerHTML,
          enclosingText: text,
        });
      }
    }
    return matched;
  });

  console.log(`Matched ${questions.length} question elements:\n`, JSON.stringify(questions, null, 2));

  await browser.close();
}

main().catch(console.error);
