import type { BlockKind } from './fetchers/block.js';
export function blockedForBackoff(kind?: BlockKind, error?: string): boolean {
  return kind === 'rate_limited' || kind === 'waf_block' || kind === 'challenge' || /\b(?:429|403)\b/.test(error ?? '');
}
export function backoffMs(streak: number) {
  return Math.min(24*3600_000, 30*60_000*2**Math.min(10, Math.max(0,streak-1)));
}
/** Per-run lane breaker. At least 20 actual observations; 7/20 blocked opens. */
export class AtsCircuit {
  private history=new Map<string,boolean[]>();
  private opened=new Set<string>();
  isOpen(ats:string){return this.opened.has(ats);}
  openLanes(){return [...this.opened].sort();}
  record(ats:string,blocked:boolean){
    const history=this.history.get(ats)??[];
    history.push(blocked);
    if(history.length>20)history.shift();
    this.history.set(ats,history);
    if(history.length===20&&history.filter(Boolean).length>6)this.opened.add(ats);
  }
}
