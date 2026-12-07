import type { Clock, Lane } from '../ports';

/**
 * The venue's request budget, and how the keeper shares it out.
 *
 * Orderly charges every public query a weight and allows 1200 a minute per
 * IP address. These are the weights the keeper assumes for the three calls it
 * makes all the time. The scan and one account are documented; a market's
 * rules and the REST mark prices are not, and are counted as 1.
 */
export const VENUE_WEIGHT = {
  /** Every open position of our broker's users, in one call. */
  scan: 20,
  /** One account. */
  account: 5,
  /** The liquidations of one market. */
  liquidations: 2,
  /** Not documented by the venue; assumed. */
  markets: 1,
  marks: 1,
} as const;

type Group = 'state' | 'ledger' | 'misc';

const WINDOW_MS = 60_000;
/** Of the 1200 a minute the venue allows, these leave 100 unused. */
export const DEFAULT_BUDGETS: Record<Group, number> = { state: 950, ledger: 100, misc: 50 };
/**
 * Ordinary account reads may use this share of the state budget. The rest is
 * kept for the `critical` lane: the scan, which costs 240 a minute whatever
 * else happens, and the accounts near the trigger.
 */
const STATE_SHARE = 0.6;
const PENALTY_MS = 60_000;
/** How long a request may wait for budget. Reads of accounts must not hang; history can be patient. */
const MAX_WAIT_MS: Record<Group, number> = { state: 30_000, ledger: 180_000, misc: 60_000 };

const groupOf = (lane: Lane): Group => (lane === 'critical' || lane === 'state' ? 'state' : lane);

export class RateBudgetError extends Error {
  constructor(lane: Lane) {
    super(`no ${lane} weight budget within ${MAX_WAIT_MS[groupOf(lane)] / 1000}s`);
    this.name = 'RateBudgetError';
  }
}

export class RateLimitedError extends Error {
  constructor() {
    super('the venue answered 429');
    this.name = 'RateLimitedError';
  }
}

interface Waiter {
  lane: Lane;
  weight: number;
  since: number;
  resolve: () => void;
  reject: (e: Error) => void;
}

/**
 * Sliding-window weight accounting with priority lanes. `critical` and
 * `state` draw on the same budget, critical first. After a 429 every budget
 * is halved for a minute.
 */
export class WeightLimiter {
  private readonly spent: { ts: number; weight: number; group: Group }[] = [];
  private readonly waiters: Waiter[] = [];
  private penaltyUntil = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly clock: Clock;
  private readonly budgets: Record<Group, number>;

  constructor(clock: Clock, budgets: Record<Group, number> = DEFAULT_BUDGETS) {
    this.clock = clock;
    this.budgets = budgets;
  }

  private prune(now: number): void {
    const cutoff = now - WINDOW_MS;
    let drop = 0;
    while (drop < this.spent.length && (this.spent[drop]?.ts ?? Infinity) <= cutoff) drop++;
    if (drop > 0) this.spent.splice(0, drop);
  }

  private usedIn(group: Group): number {
    let w = 0;
    for (const s of this.spent) if (s.group === group) w += s.weight;
    return w;
  }

  private capacity(lane: Lane, now: number): number {
    const base = this.budgets[groupOf(lane)] * (now < this.penaltyUntil ? 0.5 : 1);
    return lane === 'state' ? base * STATE_SHARE : base;
  }

  /** Total weight spent in the last minute. */
  used(): number {
    this.prune(this.clock.now());
    let w = 0;
    for (const s of this.spent) w += s.weight;
    return w;
  }

  has(lane: Lane, weight: number): boolean {
    const now = this.clock.now();
    this.prune(now);
    return this.usedIn(groupOf(lane)) + weight <= this.capacity(lane, now);
  }

  /** Books weight that was spent without waiting for it. */
  charge(lane: Lane, weight: number): void {
    if (weight > 0) this.spent.push({ ts: this.clock.now(), weight, group: groupOf(lane) });
  }

  penalize(): void {
    this.penaltyUntil = this.clock.now() + PENALTY_MS;
  }

  penalized(): boolean {
    return this.clock.now() < this.penaltyUntil;
  }

  /** Resolves once the lane can take `weight`; rejects if that takes too long. */
  take(lane: Lane, weight: number): Promise<void> {
    // A critical request never queues behind ordinary ones if there is room for it.
    if ((lane === 'critical' || this.waiters.length === 0) && this.has(lane, weight)) {
      this.charge(lane, weight);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { lane, weight, since: this.clock.now(), resolve, reject };
      // Critical requests go ahead of everything that is not critical.
      if (lane === 'critical') {
        const firstOther = this.waiters.findIndex((w) => w.lane !== 'critical');
        if (firstOther === -1) this.waiters.push(waiter);
        else this.waiters.splice(firstOther, 0, waiter);
      } else {
        this.waiters.push(waiter);
      }
      this.schedule();
    });
  }

  private drain(): void {
    const now = this.clock.now();
    this.prune(now);
    for (let i = 0; i < this.waiters.length; ) {
      const w = this.waiters[i];
      if (!w) break;
      if (this.usedIn(groupOf(w.lane)) + w.weight <= this.capacity(w.lane, now)) {
        this.waiters.splice(i, 1);
        this.charge(w.lane, w.weight);
        w.resolve();
      } else if (now - w.since > MAX_WAIT_MS[groupOf(w.lane)]) {
        this.waiters.splice(i, 1);
        w.reject(new RateBudgetError(w.lane));
      } else {
        i++;
      }
    }
    if (this.waiters.length > 0) this.schedule();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.drain();
    }, 250);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const w of this.waiters.splice(0)) w.reject(new Error('limiter stopped'));
  }
}
