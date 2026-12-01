import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'patchright';

const args = process.argv.slice(2);
const urlIdx = args.indexOf('--url');
const targetUrl = urlIdx >= 0 ? args[urlIdx + 1] : args[0];
const forceBrowser = args.includes('--browser');
const maxPages = Math.min(6, Math.max(1, Number(args[args.indexOf('--max-pages') + 1]) || 4));

if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
  console.error('Usage: npx tsx scripts/scout-form-fields.ts --url <jobUrl> [--browser] [--max-pages 4]');
  process.exit(1);
}

async function tryPublicApiSchema(jobUrl: string) {
  const u = new URL(jobUrl);
  const host = u.hostname.toLowerCase();
  if (host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') {
    const m = u.pathname.match(/\/jobs\/(\d+)/i) || u.search.match(/gh_jid=(\d+)/i);
    const seg = u.pathname.split('/').filter(Boolean)[0] || '';
    const slug = seg.toLowerCase() === 'embed' ? u.searchParams.get('for') : seg;
    if (slug && m?.[1]) {
      const res = await fetch(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${m[1]}?questions=true`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const data: any = await res.json();
        return {
          mode: 'greenhouse_public_api',
          title: data.title,
          questions: (data.questions || []).map((q: any) => ({
            label: q.label, required: Boolean(q.required),
            fields: (q.fields || []).map((f: any) => ({ name: f.name, type: f.type, values: (f.values || []).map((v: any) => v.label).slice(0, 20) })),
          })),
        };
      }
    }
  }
  if (host === 'jobs.ashbyhq.com') {
    const slug = u.pathname.split('/').filter(Boolean)[0];
    if (slug) {
      const res = await fetch(`https://api.ashbyhq.com/posting-api/job-board/${slug}/application-form`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) return { mode: 'ashby_public_api', data: await res.json() };
    }
  }
  return null;
}

async function runBrowserScout(jobUrl: string) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext(); // Ephemeral isolated context — zero real cookies/sessions
  const page = await context.newPage();
  // Hard invariant guard: block any POST/PUT/PATCH final application submission while scouting
  await page.route('**/*', route => {
    const req = route.request();
    if (['POST', 'PUT', 'PATCH'].includes(req.method()) && /apply|submit|application|candidate/i.test(req.url())) {
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });

  const pages: Array<{ pageIndex: number; url: string; fields: any[] }> = [];
  try {
    await page.goto(jobUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForTimeout(2500);
    for (let p = 1; p <= maxPages; p++) {
      const fields = await page.evaluate(() => {
        const out: any[] = [];
        const walk = (root: Document | ShadowRoot) => {
          root.querySelectorAll('input:not([type="hidden"]), select, textarea, [role="combobox"], [role="radiogroup"]').forEach((node) => {
            const el = node as HTMLInputElement;
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) return;
            const box = el.closest('.ashby-application-form-field-entry, .application-question, li.question, .question, .field, fieldset, [data-automation-id^="formField-"]');
            const label = (box?.querySelector('.ashby-application-form-question-title, legend, .application-label, .question-title, label')?.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || el.id || '').replace(/\s+/g, ' ').trim().slice(0, 140);
            const options = el.tagName === 'SELECT' ? Array.from((el as unknown as HTMLSelectElement).options).map(o => o.text.trim()).filter(Boolean).slice(0, 20) : [];
            out.push({ tag: el.tagName.toLowerCase(), type: el.type || el.getAttribute('role') || '', name: el.name || '', label, required: el.required || el.getAttribute('aria-required') === 'true', options });
          });
          root.querySelectorAll('*').forEach(n => { if (n.shadowRoot) walk(n.shadowRoot); });
        };
        walk(document);
        return out;
      });
      pages.push({ pageIndex: p, url: page.url(), fields });
      // Only click explicit non-final Next/Continue buttons (NEVER Submit/Apply final)
      const nextBtn = page.locator('button:not([type="submit"]), [role="button"]').filter({ hasText: /^\s*(next|continue|save and continue)\s*$/i }).filter({ visible: true }).first();
      if (!(await nextBtn.isVisible().catch(() => false))) break;
      const beforeUrl = page.url();
      await nextBtn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(1500);
      if (page.url() === beforeUrl && fields.length > 0) break;
    }
  } finally {
    await browser.close();
  }
  return { mode: 'ephemeral_browser_scout_no_submit', pages };
}

(async () => {
  const result = (!forceBrowser && await tryPublicApiSchema(targetUrl)) || await runBrowserScout(targetUrl);
  fs.mkdirSync(path.resolve('out/scout-reports'), { recursive: true });
  const slug = targetUrl.replace(/[^a-z0-9]+/gi, '_').slice(0, 60);
  const outPath = path.resolve('out/scout-reports', `${slug}.json`);
  fs.writeFileSync(outPath, JSON.stringify({ url: targetUrl, scoutedAt: new Date().toISOString(), ...result }, null, 2), 'utf8');
  console.log(`[SCOUT] Wrote ${outPath} (mode=${(result as any).mode})`);
  if ((result as any).questions) {
    console.log(`  Questions: ${(result as any).questions.length}`);
    for (const q of (result as any).questions.slice(0, 20)) console.log(`  - [${q.required ? 'REQ' : 'opt'}] ${q.label}`);
  } else if ((result as any).pages) {
    for (const pg of (result as any).pages) console.log(`  Page ${pg.pageIndex}: ${pg.fields.length} visible fields (${pg.url})`);
  }
})();
