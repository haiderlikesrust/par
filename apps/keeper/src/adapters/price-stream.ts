import type { Logger } from '../log';
import type { Clock } from '../ports';
import { errMsg } from '../util';

const WS_PING_MS = 30_000;
const WS_BACKOFF_MAX_MS = 30_000;
/**
 * A stream that has delivered no prices for this long is replaced, whatever
 * its socket says. Well above any pause a working stream makes; REST keeps
 * prices fresh in the meantime (see MarksFeed).
 */
export const WS_QUIET_MS = 60_000;
const WS_WATCH_MS = 5_000;

export interface PriceStreamOptions {
  url: string;
  clock: Clock;
  log: Logger;
  /** Sent as soon as the socket opens: the subscription to the price topic. */
  subscribe: unknown;
  /** Sent every half minute to keep the socket open, where the venue wants that. */
  ping?: unknown;
  /** Picks the prices out of one message. Null, or nothing in it, for a message that carries none. */
  parse(message: unknown): Record<string, number> | null;
  /** The WebSocket to open the stream with. Tests pass a fake. */
  wsImpl?: typeof WebSocket;
}

/**
 * A price stream over a WebSocket that looks after itself: it reconnects
 * when the socket closes or fails, waiting longer after each attempt that
 * delivered nothing, and it replaces a socket that has gone quiet without
 * closing. It knows nothing about any one venue: the subscription message and
 * the reading of a message are handed in, so a venue's adapter only has to
 * say what to ask for and how to read the answer.
 */
export class PriceStream {
  private readonly opts: PriceStreamOptions;
  private readonly subscribers = new Set<(prices: Record<string, number>) => void>();
  private ws: WebSocket | null = null;
  private backoff = 1_000;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  /** When the current socket was opened, or last delivered prices, whichever is later. */
  private lastPricesAt = 0;
  private closed = false;

  constructor(opts: PriceStreamOptions) {
    this.opts = opts;
  }

  /** Streams prices to `on`; returns an unsubscribe function. The socket is opened with the first subscriber. */
  subscribe(on: (prices: Record<string, number>) => void): () => void {
    this.subscribers.add(on);
    if (!this.ws && !this.retryTimer && !this.closed) this.connect();
    return () => {
      this.subscribers.delete(on);
    };
  }

  private connect(): void {
    if (this.closed) return;
    const { log, url, clock } = this.opts;
    const Socket = this.opts.wsImpl ?? WebSocket;
    let ws: WebSocket;
    try {
      ws = new Socket(url);
    } catch (e) {
      log.warn('price stream: could not open', { error: errMsg(e) });
      this.reconnectLater();
      return;
    }
    this.ws = ws;
    // The quiet clock starts here, so a socket that never opens is caught as well.
    this.lastPricesAt = clock.now();
    if (!this.watchTimer) {
      this.watchTimer = setInterval(() => this.checkStream(), WS_WATCH_MS);
      this.watchTimer.unref?.();
    }
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify(this.opts.subscribe));
      if (this.pingTimer) clearInterval(this.pingTimer);
      const ping = this.opts.ping;
      if (ping !== undefined) {
        this.pingTimer = setInterval(() => {
          if (ws.readyState === Socket.OPEN) ws.send(JSON.stringify(ping));
        }, WS_PING_MS);
        this.pingTimer.unref?.();
      }
      log.info('price stream connected');
    });
    ws.addEventListener('message', (ev: MessageEvent) => {
      // A socket that was given up on may still have a message or two on the way.
      if (this.ws !== ws || typeof ev.data !== 'string') return;
      let msg: unknown;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      const prices = this.opts.parse(msg);
      if (!prices || Object.keys(prices).length === 0) return;
      // Prices are what prove a stream works, so only they reset the wait before the next attempt.
      this.lastPricesAt = clock.now();
      this.backoff = 1_000;
      for (const cb of this.subscribers) cb(prices);
    });
    ws.addEventListener('close', () => this.drop(ws, 'closed'));
    ws.addEventListener('error', () => {
      try {
        ws.close();
      } catch {
        // Already closing.
      }
      this.drop(ws, 'error');
    });
  }

  /** Lets go of a socket that has closed, failed or gone quiet, and schedules the next one. */
  private drop(ws: WebSocket, why: string): void {
    if (this.ws !== ws) return;
    this.ws = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (!this.closed) {
      this.opts.log.warn('price stream dropped', { why });
      this.reconnectLater();
    }
  }

  /**
   * Replaces a stream that has stopped delivering prices. A socket can die
   * without saying so: no close, no error, and it stays "open" for good. The
   * keeper holds every transfer while prices are stale, so a stream left like
   * that would stop rescues until the next restart. Safe to call often.
   */
  checkStream(now = this.opts.clock.now()): void {
    const ws = this.ws;
    if (!ws || this.closed) return;
    const quietMs = now - this.lastPricesAt;
    if (quietMs <= WS_QUIET_MS) return;
    try {
      ws.close();
    } catch {
      // Already closing.
    }
    this.drop(ws, `no prices for ${Math.round(quietMs / 1000)}s`);
  }

  private reconnectLater(): void {
    if (this.closed || this.retryTimer) return;
    const delay = this.backoff;
    this.backoff = Math.min(WS_BACKOFF_MAX_MS, this.backoff * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
    this.retryTimer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.retryTimer = null;
    this.pingTimer = null;
    this.watchTimer = null;
    try {
      this.ws?.close();
    } catch {
      // Already closed.
    }
    this.ws = null;
    this.subscribers.clear();
  }
}
