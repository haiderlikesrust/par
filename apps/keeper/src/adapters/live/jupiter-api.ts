import type { Logger } from '../../log';
import type { Clock } from '../../ports';
import { errMsg } from '../../util';
import { systemFetch, type FetchLike } from './transport';

/** Jupiter allows half a request a second without a key and one a second with a free one. A little slower than both. */
const GAP_NO_KEY_MS = 2_100;
const GAP_WITH_KEY_MS = 1_100;
const TIMEOUT_MS = 15_000;
/** After a 429 with no usable hint: wait this long, and twice as long each time it happens again, up to the cap. */
const BACKOFF_FIRST_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60_000;

/** Jupiter said "too many requests", or is still being left alone after it did. Nothing is wrong; ask again later. */
export class JupiterBusy extends Error {
  /** When the next request may be made, ms. */
  readonly until: number;
  constructor(until: number, now: number) {
    super(`Jupiter asked for fewer requests; the next one is in ${Math.max(1, Math.ceil((until - now) / 1000))} s`);
    this.name = 'JupiterBusy';
    this.until = until;
  }
}

export interface JupiterApiOptions {
  /** `https://api.jup.ag` unless a test says otherwise. */
  baseUrl?: string;
  /** A rate-limit key (`x-api-key`). It moves no money, and is still never written to a log or an error. */
  apiKey?: string | null;
  fetch?: FetchLike;
  clock: Clock;
  log: Logger;
  /** How the gap between two requests is waited out. Tests pass one that does not really wait. */
  sleep?: (ms: number) => Promise<void>;
}

export interface JupiterAnswer {
  status: number;
  /** The parsed JSON body, or the text when it is not JSON. */
  body: unknown;
}

/**
 * Every request the keeper makes to Jupiter goes through one of these, so the
 * swapper and the token feed share one budget: one request at a time, never
 * closer together than the limit allows, and nothing at all for a while after
 * Jupiter says 429. A 429 is never an error that stops a job: it is a
 * `JupiterBusy`, and whoever asked tries again on their next pass.
 */
export class JupiterApi {
  private readonly base: string;
  private readonly key: string | null;
  private readonly fetchImpl: FetchLike;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly gapMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private lastAt = Number.NEGATIVE_INFINITY;
  private busyUntil = Number.NEGATIVE_INFINITY;
  private backoffMs = BACKOFF_FIRST_MS;

  constructor(opts: JupiterApiOptions) {
    this.base = (opts.baseUrl ?? 'https://api.jup.ag').replace(/\/$/, '');
    this.key = opts.apiKey && opts.apiKey.trim() ? opts.apiKey.trim() : null;
    this.fetchImpl = opts.fetch ?? systemFetch;
    this.clock = opts.clock;
    this.log = opts.log;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.gapMs = this.key ? GAP_WITH_KEY_MS : GAP_NO_KEY_MS;
  }

  /** True when requests carry a key. The key itself is never handed out. */
  get hasKey(): boolean {
    return this.key !== null;
  }

  /**
   * One GET. Returns whatever Jupiter answered, with its status, for the
   * caller to judge; throws `JupiterBusy` on a 429 and while backing off from
   * one, and an ordinary error when Jupiter could not be reached.
   */
  get(path: string, query: Record<string, string>): Promise<JupiterAnswer> {
    const run = (): Promise<JupiterAnswer> => this.one(path, query);
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async one(path: string, query: Record<string, string>): Promise<JupiterAnswer> {
    let now = this.clock.now();
    if (now < this.busyUntil) throw new JupiterBusy(this.busyUntil, now);
    const wait = this.lastAt + this.gapMs - now;
    if (wait > 0) {
      await this.sleep(wait);
      now = this.clock.now();
    }
    this.lastAt = now;
    const url = `${this.base}${path}?${new URLSearchParams(query).toString()}`;
    let status: number;
    let text: string;
    let reset: string | null;
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json', ...(this.key ? { 'x-api-key': this.key } : {}) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      reset = res.headers.get('x-ratelimit-reset');
      text = await res.text();
    } catch (e) {
      // The path only: the query can carry addresses, and nothing here ever carries the key.
      throw new Error(`Jupiter ${path}: ${errMsg(e)}`);
    }
    if (status === 429) {
      const at = this.clock.now();
      // Jupiter says when its window resets, in seconds since 1970. Believed when it is a sane time ahead.
      const hinted = reset !== null && /^\d+$/.test(reset) ? Number(reset) * 1000 : Number.NaN;
      const until = Number.isFinite(hinted) && hinted > at && hinted - at <= BACKOFF_MAX_MS ? Math.max(hinted, at + this.backoffMs) : at + this.backoffMs;
      this.busyUntil = until;
      this.backoffMs = Math.min(BACKOFF_MAX_MS, this.backoffMs * 2);
      this.log.warn('Jupiter answered 429: leaving it alone for a while', { path, seconds: Math.ceil((until - at) / 1000) });
      throw new JupiterBusy(until, at);
    }
    this.backoffMs = BACKOFF_FIRST_MS;
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = text.slice(0, 300);
    }
    return { status, body };
  }
}
