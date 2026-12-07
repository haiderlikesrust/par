import type { MarketSpec } from '@app/shared';
import type { Logger } from '../log';
import type { Clock, Venue } from '../ports';
import { MINUTE, errMsg } from '../util';

/** Margin rules change rarely: they are read again this often. */
export const MARKETS_REFRESH_MS = 10 * MINUTE;
/** After a failed read, or when a market turns up that is not in the list, the next try waits this long. */
const RETRY_MS = 30_000;

/**
 * The venue's markets and their margin rules, kept in memory.
 *
 * Every margin figure the keeper sizes money from is worked out with these
 * rules. A market that is not in the list has no rules, and an account with a
 * position in it is never sized: the caller gets `undefined` and treats the
 * account as unreadable for now.
 */
export class Markets {
  private specs = new Map<string, MarketSpec>();
  private loadedAt = 0;
  private triedAt = Number.NEGATIVE_INFINITY;
  private inFlight: Promise<void> | null = null;
  private readonly venue: Venue;
  private readonly clock: Clock;
  private readonly log: Logger;

  constructor(venue: Venue, clock: Clock, log: Logger) {
    this.venue = venue;
    this.clock = clock;
    this.log = log;
  }

  readonly specOf = (symbol: string): MarketSpec | undefined => this.specs.get(symbol);

  all(): MarketSpec[] {
    return [...this.specs.values()];
  }

  /** True once the rules have been read at least once. */
  known(): boolean {
    return this.loadedAt > 0;
  }

  /** Takes the rules as given, without asking the venue. For tests and the demo, whose markets are known beforehand. */
  prime(list: MarketSpec[]): void {
    this.specs = new Map(list.map((m) => [m.symbol, m]));
    this.loadedAt = this.clock.now();
  }

  /** Reads the rules from the venue. Throws when it cannot: used once at start, where that must stop the keeper. */
  load(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.triedAt = this.clock.now();
    this.inFlight = this.venue
      .markets()
      .then((list) => {
        // An empty list is no list: the rules in hand are better than none.
        if (list.length === 0) throw new Error('the venue listed no markets');
        this.specs = new Map(list.map((m) => [m.symbol, m]));
        this.loadedAt = this.clock.now();
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /**
   * Reads the rules again when they are due, or sooner when `missing` names a
   * market the list does not have. Keeps the rules in hand when the venue
   * cannot be read, and never throws.
   */
  async refresh(missing = false): Promise<void> {
    const now = this.clock.now();
    const due = now - this.loadedAt >= MARKETS_REFRESH_MS || missing;
    if (!due || now - this.triedAt < RETRY_MS) return;
    try {
      await this.load();
    } catch (e) {
      this.log.warn('could not read the market rules', { error: errMsg(e) });
    }
  }
}
