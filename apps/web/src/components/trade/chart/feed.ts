import { mergeBars, parseHistory, parseLive } from './bars';
import { barEnd, type Bar, type IntervalSpec } from './types';

/**
 * Candles for one market at one size: a first page of history, older pages on
 * request, and the live candle as it moves.
 *
 * What was found by asking Orderly (December 2026):
 * - The history endpoint answers at most about 4000 candles at a time, takes a
 *   `countback`, and says `no_data` when there is nothing in the window.
 * - It keeps only the newest few thousand candles of each size, so scrolling
 *   back does come to an end. The end is found by asking, not assumed.
 * - The live stream has a topic for every size the toolbar offers. A topic
 *   that does not exist is accepted and then never speaks, so silence is the
 *   only sign of trouble.
 *
 * So the feed never trusts the stream blindly: if nothing has arrived for a
 * while and the tab is on screen, it re-reads the last few candles from
 * history every few seconds until the stream speaks again.
 *
 * Only one history request is ever in flight for a feed.
 */

export interface HistoryQuery {
  symbol: string;
  resolution: string;
  /** Window to read, in seconds. */
  from: number;
  to: number;
  /** How many candles to send, counted back from `to`. */
  countback: number;
  signal: AbortSignal;
}

/** The outside world, passed in so the feed can be tested without a network or a clock. */
export interface FeedDeps {
  /** Ask the history endpoint. Resolves with the JSON body; rejects when the request fails. */
  history(query: HistoryQuery): Promise<unknown>;
  /** Listen to a live topic. Returns a function that stops listening. */
  subscribe(topic: string, onMessage: (message: unknown) => void): () => void;
  /** The time now, in milliseconds. */
  now(): number;
  /** Whether the tab is on screen. */
  visible(): boolean;
  /** Call back whenever the tab is shown or hidden. Returns a function that stops. */
  onVisibility(callback: () => void): () => void;
}

export type FeedStatus = 'loading' | 'ready' | 'empty' | 'error';

/**
 * What a change did to the list of candles:
 * - `reset`: a whole new list.
 * - `prepend`: older candles were added in front; nothing else moved.
 * - `tail`: only the last candle changed, or new ones were added after it.
 * - `full`: something else (a gap was filled, an old candle was corrected).
 * - `status`: the candles are the same; only the flags changed.
 */
export type FeedChange = 'reset' | 'prepend' | 'tail' | 'full' | 'status';

export interface FeedSnapshot {
  status: FeedStatus;
  bars: readonly Bar[];
  /** Index of the first candle that is new or different. Meaningful for `tail` and `full`. */
  firstChanged: number;
  /** How many candles were added in front. Meaningful for `prepend`. */
  prepended: number;
  loadingOlder: boolean;
  /** True once the endpoint has said there is nothing older. */
  exhausted: boolean;
  /** Where the live candle is coming from. */
  source: 'stream' | 'poll';
}

/** Candles in the first page. */
export const FIRST_PAGE = 600;
/** Candles in each older page. */
export const OLDER_PAGE = 1000;
/** How long the stream may stay silent before history is asked instead. */
export const SILENCE_MS = 25_000;
/** How often the feed checks on the stream, and so how often it polls while the stream is silent. */
export const WATCH_MS = 5_000;
/** Candles re-read on each poll. */
export const POLL_BARS = 3;
/** How long to leave the endpoint alone after an older page fails. */
export const RETRY_MS = 10_000;
/** Scrolling back stops here, whatever the endpoint would still give. */
export const MAX_BARS = 20_000;

export class CandleFeed {
  private bars: readonly Bar[] = [];
  private status: FeedStatus = 'loading';
  private loadingOlder = false;
  private exhausted = false;
  private source: 'stream' | 'poll' = 'stream';

  private stopped = false;
  private busy = false;
  private wantOlder = false;
  private listening = false;
  private heardAt = 0;
  private retryOlderAt = 0;
  /** Start time of the last candle before a hole that still has to be filled, if there is one. */
  private holeAfter: number | null = null;
  private readonly abort = new AbortController();
  private unsubscribe: (() => void) | null = null;
  private stopVisibility: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly symbol: string,
    private readonly spec: IntervalSpec,
    private readonly deps: FeedDeps,
    private readonly emit: (snapshot: FeedSnapshot, change: FeedChange) => void,
  ) {}

  start(): void {
    void this.first();
  }

  /** Try the first page again after it failed. */
  retry(): void {
    if (this.stopped || this.status !== 'error' || this.busy) return;
    this.status = 'loading';
    this.publish('status');
    void this.first();
  }

  /** Ask for the page before the oldest candle held. Does nothing while another request is out. */
  loadOlder(): void {
    if (this.stopped || this.exhausted || this.status !== 'ready' || this.bars.length === 0) return;
    if (this.deps.now() < this.retryOlderAt) return;
    if (this.busy) {
      // Behind a re-read of the newest candles: go next. Behind another older page: once is enough.
      if (!this.loadingOlder) this.wantOlder = true;
      return;
    }
    void this.older();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
    this.unsubscribe?.();
    this.stopVisibility?.();
    if (this.timer != null) clearInterval(this.timer);
    this.unsubscribe = null;
    this.stopVisibility = null;
    this.timer = null;
  }

  private publish(change: FeedChange, firstChanged = this.bars.length, prepended = 0): void {
    if (this.stopped) return;
    this.emit(
      {
        status: this.status,
        bars: this.bars,
        firstChanged,
        prepended,
        loadingOlder: this.loadingOlder,
        exhausted: this.exhausted,
        source: this.source,
      },
      change,
    );
  }

  private ask(to: number, countback: number): Promise<unknown> {
    return this.deps.history({
      symbol: this.symbol,
      resolution: this.spec.resolution,
      // A thousand monthly candles reach back before 1970: the window starts no earlier than that.
      from: Math.max(0, to - this.spec.seconds * countback),
      to,
      countback,
      signal: this.abort.signal,
    });
  }

  private nowSeconds(): number {
    return Math.floor(this.deps.now() / 1000);
  }

  private async first(): Promise<void> {
    this.busy = true;
    try {
      const bars = parseHistory(await this.ask(this.nowSeconds(), FIRST_PAGE));
      if (this.stopped) return;
      this.bars = bars;
      this.status = bars.length > 0 ? 'ready' : 'empty';
      this.exhausted = false;
      this.holeAfter = null;
      this.publish('reset', 0);
      this.listen();
    } catch {
      if (this.stopped) return;
      this.status = 'error';
      this.publish('status');
    } finally {
      this.done();
    }
  }

  private async older(): Promise<void> {
    const oldest = this.bars[0];
    if (!oldest) return;
    this.busy = true;
    this.loadingOlder = true;
    this.publish('status');
    try {
      const page = parseHistory(await this.ask(oldest.t - 1, OLDER_PAGE));
      if (this.stopped) return;
      const merged = mergeBars(
        this.bars,
        page.filter((b) => b.t < oldest.t),
      );
      this.loadingOlder = false;
      if (merged.prepended === 0) {
        // Nothing older came back: this is as far as the endpoint goes.
        this.exhausted = true;
        this.publish('status');
      } else {
        this.bars = merged.bars;
        if (this.bars.length >= MAX_BARS) this.exhausted = true;
        this.publish('prepend', 0, merged.prepended);
      }
    } catch {
      if (this.stopped) return;
      this.loadingOlder = false;
      this.retryOlderAt = this.deps.now() + RETRY_MS;
      this.publish('status');
    } finally {
      this.done();
    }
  }

  /** Re-read the newest candles: enough to cover whatever is missing since the last one held. */
  private async tail(): Promise<void> {
    if (this.busy) return;
    const now = this.nowSeconds();
    const since = this.holeAfter ?? this.bars[this.bars.length - 1]?.t;
    const missing = since != null ? Math.ceil((now - since) / this.spec.seconds) + 1 : POLL_BARS;
    if (missing > OLDER_PAGE) {
      // Too far behind to patch (the tab slept for a long time): start over.
      void this.first();
      return;
    }
    this.busy = true;
    try {
      const fresh = parseHistory(await this.ask(now, Math.max(POLL_BARS, missing)));
      if (this.stopped) return;
      this.holeAfter = null;
      this.take(fresh);
    } catch {
      // The next check tries again.
    } finally {
      this.done();
    }
  }

  private done(): void {
    this.busy = false;
    if (this.wantOlder && !this.stopped) {
      this.wantOlder = false;
      this.loadOlder();
    }
  }

  /** Lay newer candles over the list and say what changed. */
  private take(incoming: readonly Bar[]): void {
    const oldLast = this.bars[this.bars.length - 1];
    const merged = mergeBars(this.bars, incoming);
    if (merged.bars === this.bars) return;
    this.bars = merged.bars;
    if (this.status === 'empty') this.status = 'ready';
    const first = merged.bars[merged.firstChanged];
    if (!oldLast) this.publish('reset', 0);
    // A tail change touches nothing before the candle that used to be last.
    else if (first && first.t >= oldLast.t) this.publish('tail', merged.firstChanged);
    else this.publish('full', merged.firstChanged);
  }

  private listen(): void {
    if (this.listening || this.stopped) return;
    this.listening = true;
    this.heardAt = this.deps.now();
    this.unsubscribe = this.deps.subscribe(`${this.symbol}@kline_${this.spec.stream}`, (m) => this.onLive(m));
    this.timer = setInterval(() => this.watch(false), WATCH_MS);
    this.stopVisibility = this.deps.onVisibility(() => this.watch(true));
  }

  private onLive(message: unknown): void {
    if (this.stopped) return;
    const bar = parseLive(message);
    if (!bar) return;
    this.heardAt = this.deps.now();
    if (this.source !== 'stream') {
      this.source = 'stream';
      this.publish('status');
    }
    const last = this.bars[this.bars.length - 1];
    const previous = this.bars[this.bars.length - 2];
    // After a reconnect the stream can repeat an old candle. Anything before the last two is ignored.
    if (last && bar.t < (previous?.t ?? last.t)) return;
    const gap = last != null && bar.t > barEnd(last.t, this.spec);
    this.take([bar]);
    // Candles were missed in between (the tab slept, or the socket dropped): fetch them.
    if (gap) {
      this.holeAfter = Math.min(this.holeAfter ?? last.t, last.t);
      void this.tail();
    }
  }

  /** Called on a timer and when the tab is shown: decide whether history has to stand in for the stream. */
  private watch(shown: boolean): void {
    if (this.stopped || !this.deps.visible()) return;
    if (this.status !== 'ready' && this.status !== 'empty') return;
    const silent = this.deps.now() - this.heardAt > SILENCE_MS;
    if (silent) {
      if (this.source !== 'poll') {
        this.source = 'poll';
        this.publish('status');
      }
      void this.tail();
      return;
    }
    // A hole that could not be filled when it was found (another request was out): try now.
    if (this.holeAfter != null) {
      void this.tail();
      return;
    }
    // Back on screen with the stream alive: only fill in if the last candle should have closed by now.
    const last = this.bars[this.bars.length - 1];
    if (shown && last && this.nowSeconds() >= barEnd(last.t, this.spec)) void this.tail();
  }
}
