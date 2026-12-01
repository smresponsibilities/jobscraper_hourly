import type { Frame } from 'patchright';
import type { StepCircuitBreaker } from '../guardrails/circuit-breaker.js';
import { safeOp } from './safe-op.js';

export const WORK_EXPERIENCE_PRESENCE_SELECTOR =
  '[data-automation-id^="workExperience-"], [data-automation-id="Add Work Experience"]';

export interface WorkExperienceTarget {
  company: string;
  title: string;
}

export interface ExistingCardSnapshot {
  index: number;
  automationId: string;
  company: string;
  title: string;
  isBlank: boolean;
}

const CORP_SUFFIX_RE = /\b(inc\.?|llc|ltd\.?|limited|corp\.?|corporation|pvt\.?|private|plc|co\.?)\b/gi;

export function normalizeEntityKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(CORP_SUFFIX_RE, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export async function readExistingWorkCards(frame: Frame): Promise<ExistingCardSnapshot[]> {
  const res = await safeOp(() =>
    frame.evaluate(() => {
      return Array.from(document.querySelectorAll('[data-automation-id^="workExperience-"]')).map((card, index) => {
        const company =
          card.querySelector<HTMLInputElement>('input[name*="company" i], [data-automation-id="formField-company"] input')
            ?.value?.trim() || '';
        const title =
          card.querySelector<HTMLInputElement>('input[name*="jobTitle" i], [data-automation-id="formField-jobTitle"] input')
            ?.value?.trim() || '';
        return {
          index,
          automationId: card.getAttribute('data-automation-id') || `workExperience-${index}`,
          company,
          title,
          isBlank: company === '' && title === '',
        };
      });
    })
  );
  return res.ok && res.value ? res.value : [];
}

/**
 * TKT-303: Pre-add guard + normalized duplicate removal.
 * - Counts existing rows BEFORE clicking "Add Work Experience".
 * - If existing >= targetEntries.length: clicks Add ZERO times.
 */
export async function reconcileWorkExperienceRows(
  frame: Frame,
  targetEntries: WorkExperienceTarget[],
  breaker?: StepCircuitBreaker
): Promise<{ existingCount: number; addedCount: number; removedDuplicates: number }> {
  let cards = await readExistingWorkCards(frame);
  let removedDuplicates = 0;

  const seen = new Set<string>();
  const dupIds: string[] = [];
  for (const card of cards) {
    if (card.isBlank) continue;
    const key = `${normalizeEntityKey(card.company)}::${normalizeEntityKey(card.title)}`;
    if (seen.has(key)) dupIds.push(card.automationId);
    else seen.add(key);
  }

  for (const dupId of dupIds.reverse()) {
    const deleteBtn = frame
      .locator(
        `[data-automation-id="${dupId}"] [data-automation-id="panel-set-delete-button"], [data-automation-id="${dupId}"] button[aria-label*="Delete" i]`
      )
      .first();
    if ((await deleteBtn.count()) > 0) {
      const delRes = await safeOp(() => deleteBtn.click());
      if (delRes.ok) removedDuplicates++;
    }
  }

  if (removedDuplicates > 0) {
    cards = await readExistingWorkCards(frame);
  }

  const needed = Math.max(0, targetEntries.length - cards.length);
  let addedCount = 0;

  for (let i = 0; i < needed; i++) {
    breaker?.assertAdditiveRowAllowed('workExperience', cards.length + addedCount, targetEntries.length);

    const addBtn = frame.locator('[data-automation-id="Add Work Experience"]').first();
    if ((await addBtn.count()) === 0) break;

    const beforeCount = (await readExistingWorkCards(frame)).length;
    const clickRes = await safeOp(() => addBtn.click());
    if (!clickRes.ok) break;

    await safeOp(() =>
      frame.waitForFunction(
        (prev) => document.querySelectorAll('[data-automation-id^="workExperience-"]').length > prev,
        beforeCount,
        { timeout: 3_000 }
      )
    );
    addedCount++;
  }

  return { existingCount: cards.length, addedCount, removedDuplicates };
}
