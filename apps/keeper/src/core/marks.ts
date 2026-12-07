import type { Logger } from '../log';
import type { Clock, Venue } from '../ports';
import { errMsg } from '../util';

export const MARKS_STALE_MS = 10_000;
/** Once the stream has said nothing for this long, the same prices are asked for over REST. */
export const STREAM_SLOW_MS = 3_000;
const REST_POLL_MS = 3_000;

/**
 * The venue's mark prices, by market. Marks only ever decide how soon an
 * account is read again; they never decide a transfer. They do act as a
 * health signal though: while no fresh prices are arriving the keeper sends
 * nothing.
 *
 * Prices come from the stream, about once a second. A stream can go quiet
 * without closing, so whenever it has said nothing for a few seconds the feed
 * asks for the same prices over REST. Either source keeps the feed fresh. It
 * is stale only when neither has delivered for MARKS_STALE_MS, which is when
 * the venue cannot be heard from at all.
 */
export class MarksFeed {
  private latest: Record<string, number> = {};
  private lastStreamAt = 0;
  private lastAnyAt = 0;
  private lastRestAt = 0;
  private restInFlight = false;
  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly venue: Venue;
  private readonly clock: Clock;
  private readonly log: Logger;

  constructor(venue: Venue, clock: Clock, log: Logger) {
    this.venue = venue;
    this.clock = clock;
    this.log = log;
  }

  /** Subscribes to the stream. `watchdog` adds the timer that drives the REST fallback. */
  start(watchdog = true): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.venue.subscribeMarks((marks) => this.accept(marks, true));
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

  private accept(marks: Record<string, number>, fromStream: boolean): void {
    // An answer with no prices in it proves nothing and must not wipe the ones in hand.
    if (Object.keys(marks).length === 0) return;
    const now = this.clock.now();
    this.latest = { ...this.latest, ...marks };
    this.lastAnyAt = now;
    if (fromStream) this.lastStreamAt = now;
    for (const l of this.listeners) l();
  }

  /** Asks for the marks over REST while the stream is slow or silent. Safe to call often. */
  async fallbackTick(): Promise<void> {
    const now = this.clock.now();
    if (now - this.lastStreamAt <= STREAM_SLOW_MS || this.restInFlight || now - this.lastRestAt < REST_POLL_MS) return;
    this.restInFlight = true;
    this.lastRestAt = now;
    try {
      this.accept(await this.venue.marks(), false);
    } catch (e) {
      this.log.warn('marks REST fallback failed', { error: errMsg(e) });
    } finally {
      this.restInFlight = false;
    }
  }

  get(): Record<string, number> {
    return this.latest;
  }

  /** True when no prices have arrived, from the stream or from REST, for too long. Sends are held while this is true. */
  isStale(now = this.clock.now()): boolean {
    return now - this.lastAnyAt > MARKS_STALE_MS;
  }

  /** True when the stream itself has gone quiet, whatever REST is delivering. For the status line. */
  streamQuiet(now = this.clock.now()): boolean {
    return now - this.lastStreamAt > MARKS_STALE_MS;
  }

  /** Age of the newest marks from any source, for scheduling. */
  ageMs(now = this.clock.now()): number {
    return this.lastAnyAt === 0 ? Number.POSITIVE_INFINITY : now - this.lastAnyAt;
  }

  onUpdate(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
