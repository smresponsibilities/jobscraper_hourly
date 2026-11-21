/** FIFO admission between provider attempts, with a live RAM capacity limit. */
export class FairLaneSlots {
  private waiting: string[] = [];
  private active = new Set<string>();

  constructor(private readonly capacity: () => number) {}

  tryAcquire(lane: string): boolean {
    if (this.active.has(lane)) return true;
    if (!this.waiting.includes(lane)) this.waiting.push(lane);
    if (this.waiting[0] !== lane || this.active.size >= this.capacity()) return false;
    this.waiting.shift();
    this.active.add(lane);
    return true;
  }

  shouldCloseBeforeRelease(lane: string): boolean {
    return this.active.has(lane) && (this.waiting.length > 0 || this.active.size > this.capacity());
  }

  release(lane: string): void {
    this.active.delete(lane);
    this.waiting = this.waiting.filter(key => key !== lane);
  }
}
