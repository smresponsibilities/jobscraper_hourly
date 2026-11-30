import type { BoardState, Company } from './types.js';
import { BOARDS_PER_RUN } from './config.js';
import { boardKey } from './board-url.js';

export interface Selection {
  polling: Company[];
  hot: number;
  cold: number;
  skipped: number;
}

/** A hard budget, 72h activity decay and a guaranteed cold quota, with LRU
 * inside each lane. Unused capacity is loaned to the other lane. */
export function selectBoards(
  companies: readonly Company[],
  boardState: BoardState = {},
  limit: number = BOARDS_PER_RUN,
  now: number = Date.now(),
): Selection {
  const budget = Math.max(0, Math.floor(limit));
  const cutoff = now - 72 * 3600_000;
  const isHot = (c: Company) => !!c.lastIndiaAt && Date.parse(c.lastIndiaAt) >= cutoff;
  const order = (a: Company, b: Company) =>
    (boardState[boardKey(a)]?.lastPolledAt ?? '').localeCompare(boardState[boardKey(b)]?.lastPolledAt ?? '') ||
    boardKey(a).localeCompare(boardKey(b));
  const hot = companies.filter(isHot).sort(order);
  const cold = companies.filter(c => !isHot(c)).sort(order);
  let hotCount = Math.min(hot.length, Math.floor(budget * 0.6));
  const coldCount = Math.min(cold.length, budget - hotCount);
  hotCount = Math.min(hot.length, budget - coldCount);
  const polling = [...hot.slice(0, hotCount), ...cold.slice(0, coldCount)];
  return { polling, hot: hotCount, cold: coldCount, skipped: companies.length - polling.length };
}
