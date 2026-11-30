import type { BoardState, Company } from './types.js';
import { BOARDS_PER_RUN } from './config.js';
import { boardKey } from './board-url.js';

export interface Selection {
  polling: Company[];
  hot: number;
  cold: number;
  pinned: number;
  skipped: number;
  hotKeys: Set<string>;
  coldKeys: Set<string>;
  pinnedKeys: Set<string>;
}

/** Hard budget, optional explicit pinned keys, 72h activity decay and a 40%
 * cold quota after pinned capacity, LRU per lane. Backoff overrides pinning. */
export function selectBoards(
  companies: readonly Company[],
  boardState: BoardState = {},
  limit: number = BOARDS_PER_RUN,
  now: number = Date.now(),
  pinned: ReadonlySet<string> = new Set(),
): Selection {
  const budget = Math.max(0, Math.floor(limit));
  const cutoff = now - 72 * 3600_000;
  const state = (c: Company) => boardState[boardKey(c)];
  const isHot = (c: Company) => Date.parse(state(c)?.lastNewPostingAt ?? c.lastIndiaAt ?? '') >= cutoff;
  const time = (c: Company) => state(c)?.lastAttemptAt ?? state(c)?.lastPolledAt ?? '';
  const order = (a: Company, b: Company) => time(a).localeCompare(time(b)) || boardKey(a).localeCompare(boardKey(b));
  const eligible=companies.filter(c=>!(Date.parse(state(c)?.backoffUntil ?? '')>now));
  const pins=eligible.filter(c=>pinned.has(boardKey(c))).sort(order).slice(0,budget);
  const rest=eligible.filter(c=>!pinned.has(boardKey(c)));
  const hot=rest.filter(isHot).sort(order);
  const cold=rest.filter(c=>!isHot(c)).sort(order);
  const remaining=budget-pins.length;
  let hotCount=Math.min(hot.length,Math.floor(remaining*0.6));
  const coldCount=Math.min(cold.length,remaining-hotCount);
  hotCount=Math.min(hot.length,remaining-coldCount);
  const hotPicked=hot.slice(0,hotCount), coldPicked=cold.slice(0,coldCount);
  const polling=[...pins,...hotPicked,...coldPicked];
  return {polling,hot:hotCount,cold:coldCount,pinned:pins.length,skipped:companies.length-polling.length,
    hotKeys:new Set(hotPicked.map(boardKey)),coldKeys:new Set(coldPicked.map(boardKey)),pinnedKeys:new Set(pins.map(boardKey))};
}
