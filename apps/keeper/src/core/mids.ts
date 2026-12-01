import type { Logger } from '../log';
import type { Clock, Exchange } from '../ports';
import { errMsg } from '../util';

export const MIDS_STALE_MS = 10_000;
const REST_POLL_MS = 3_000;

/**
 * The shared mid-price feed. Mids only ever decide how soon a wallet is
 * polled again; they never decide a transfer. They do act as a health
 * signal though: while the stream is stale the keeper sends nothing.
 *
 * When the stream goes quiet the feed falls back to polling mids over REST
 * so scheduling keeps working, but it still reports itself stale.
 */
export class MidsFeed {
  private latest: Record<string, number> = {};
  private lastStreamAt = 0;
  private lastAnyAt = 0;
  private lastRestAt = 0;
  private restInFlight = false;
  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly exchange: Exchange;
  private readonly clock: Clock;
  private readonly log: Logger;

  constructor(exchange: Exchange, clock: Clock, log: Logger) {
    this.exchange = exchange;
    this.clock = clock;
    this.log = log;
  }

  /** Subscribes to the stream. `watchdog` adds the timer that drives the REST fallback. */
  start(watchdog = true): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.exchange.subscribeMids((mids) => this.accept(mids, true));
    if (watchdog) {
      this.timer = setInterval(() => void this.fallbackTick(), 1_000);
      this.timer.unref?.();
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private accept(mids: Record<string, number>, fromStream: boolean): void {
    const now = this.clock.now();
    this.latest = mids;
    this.lastAnyAt = now;
    if (fromStream) this.lastStreamAt = now;
    for (const l of this.listeners) l();
  }

  /** Polls mids over REST if the stream is stale. Safe to call often. */
  async fallbackTick(): Promise<void> {
    const now = this.clock.now();
    if (!this.isStale(now) || this.restInFlight || now - this.lastRestAt < REST_POLL_MS) return;
    this.restInFlight = true;
    this.lastRestAt = now;
    try {
      this.accept(await this.exchange.mids(), false);
    } catch (e) {
      this.log.warn('mids REST fallback failed', { error: errMsg(e) });
    } finally {
      this.restInFlight = false;
    }
  }

  get(): Record<string, number> {
    return this.latest;
  }

  /** True when the stream has been quiet for too long. Sends are held while this is true. */
  isStale(now = this.clock.now()): boolean {
    return now - this.lastStreamAt > MIDS_STALE_MS;
  }

  /** Age of the newest mids from any source, for scheduling. */
  ageMs(now = this.clock.now()): number {
    return this.lastAnyAt === 0 ? Number.POSITIVE_INFINITY : now - this.lastAnyAt;
  }

  onUpdate(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
