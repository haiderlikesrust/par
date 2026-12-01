import type { Clock } from '../../ports';

/** A clock tests move by hand. */
export class FakeClock implements Clock {
  private t: number;

  constructor(start = 1_800_000_000_000) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  advance(ms: number): number {
    this.t += ms;
    return this.t;
  }

  set(ts: number): void {
    this.t = ts;
  }
}
