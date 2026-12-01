import type { Logger } from '../log';
import type { Clock, Exchange } from '../ports';
import { errMsg } from '../util';

export const MIDS_STALE_MS = 10_000;
/** Once the stream has said nothing for this long, the same prices are asked for over REST. */
export const STREAM_SLOW_MS = 3_000;
const REST_POLL_MS = 3_000;

/**
 * The shared mid-price feed. Mids only ever decide how soon a wallet is
 * polled again; they never decide a transfer. They do act as a health
 * signal though: while no fresh prices are arriving the keeper sends nothing.
 *
 * Prices come from the stream, and Hyperliquid does not promise how often it
 * pushes them: it has been seen sending them only every twelve seconds. So
 * whenever the stream has been quiet for a few seconds the feed asks for the
 * same prices over REST. Either source keeps the feed fresh. It is stale only
 * when neither has delivered for MIDS_STALE_MS, which is when Hyperliquid
 * cannot be heard from at all.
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

  /** Polls mids over REST while the stream is slow or silent. Safe to call often. */
  async fallbackTick(): Promise<void> {
    const now = this.clock.now();
    if (now - this.lastStreamAt <= STREAM_SLOW_MS || this.restInFlight || now - this.lastRestAt < REST_POLL_MS) return;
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

  /** True when no prices have arrived, from the stream or from REST, for too long. Sends are held while this is true. */
  isStale(now = this.clock.now()): boolean {
    return now - this.lastAnyAt > MIDS_STALE_MS;
  }

  /** True when the stream itself has gone quiet, whatever REST is delivering. For the status line. */
  streamQuiet(now = this.clock.now()): boolean {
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
