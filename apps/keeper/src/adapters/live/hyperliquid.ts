import type { HlClearinghouseState } from '@parry/shared';
import type { Logger } from '../../log';
import type {
  CallOpts,
  Clock,
  Exchange,
  HlAbstraction,
  HlFill,
  HlLedgerUpdate,
  HlSpotState,
  Lane,
} from '../../ports';
import { errMsg } from '../../util';

/* ------------------------------ weight budget ----------------------------- */

type Group = 'state' | 'ledger' | 'misc';

const WINDOW_MS = 60_000;
/** Hyperliquid allows 1200 weight a minute per IP. These leave 200 unused. */
export const DEFAULT_BUDGETS: Record<Group, number> = { state: 700, ledger: 200, misc: 100 };
/** Ordinary polling may use this share of the state budget; the rest is kept for urgent wallets. */
const STATE_SHARE = 0.85;
const PENALTY_MS = 60_000;
/** How long a request may wait for budget. Polls must not hang; background history reads can be patient. */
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
    super('Hyperliquid answered 429');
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

  /** Books weight after the fact (fills cost extra per item returned). */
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

/* --------------------------------- adapter -------------------------------- */

const REQUEST_TIMEOUT_MS = 10_000;
const WS_PING_MS = 30_000;
const WS_BACKOFF_MAX_MS = 30_000;
/**
 * A stream that has delivered no prices for this long is replaced, whatever
 * its socket says. Well above the slowest Hyperliquid has been seen to push
 * them (every twelve seconds); REST keeps prices fresh in the meantime.
 */
export const WS_QUIET_MS = 60_000;
const WS_WATCH_MS = 5_000;

export interface HyperliquidOptions {
  apiUrl: string;
  wsUrl: string;
  clock: Clock;
  log: Logger;
  fetchImpl?: typeof fetch;
  /** The WebSocket to open the stream with. Tests pass a fake. */
  wsImpl?: typeof WebSocket;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseMids(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isObject(raw)) return out;
  for (const [coin, px] of Object.entries(raw)) {
    const n = typeof px === 'number' ? px : Number(px);
    if (Number.isFinite(n) && n > 0) out[coin] = n;
  }
  return out;
}

/**
 * Hyperliquid over plain `fetch` and the built-in `WebSocket`. Read-only:
 * this adapter only ever calls the public `info` endpoint and the public
 * stream. Sending lives in the signer.
 */
export class HyperliquidExchange implements Exchange {
  readonly limiter: WeightLimiter;
  private readonly opts: HyperliquidOptions;
  private readonly subscribers = new Set<(mids: Record<string, number>) => void>();
  private ws: WebSocket | null = null;
  private wsBackoff = 1_000;
  private wsTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  /** When the current socket was opened, or last delivered prices, whichever is later. */
  private lastMidsAt = 0;
  private closed = false;
  private skew: number | null = null;

  constructor(opts: HyperliquidOptions) {
    this.opts = opts;
    this.limiter = new WeightLimiter(opts.clock);
  }

  private async info<T>(body: Record<string, unknown>, lane: Lane, weight: number): Promise<T> {
    await this.limiter.take(lane, weight);
    const doFetch = this.opts.fetchImpl ?? fetch;
    const res = await doFetch(`${this.opts.apiUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 429) {
      this.limiter.penalize();
      this.opts.log.warn('rate limited by Hyperliquid; halving the request budget for a minute');
      throw new RateLimitedError();
    }
    if (!res.ok) throw new Error(`Hyperliquid info ${String(body['type'])}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async clearinghouseState(user: string, opts?: CallOpts): Promise<HlClearinghouseState> {
    const t0 = this.opts.clock.now();
    const state = await this.info<HlClearinghouseState>({ type: 'clearinghouseState', user }, opts?.lane ?? 'state', 2);
    if (!isObject(state) || !isObject(state.marginSummary) || !isObject(state.crossMarginSummary) || !Array.isArray(state.assetPositions)) {
      throw new Error('Hyperliquid clearinghouseState: unexpected shape');
    }
    if (typeof state.time === 'number') {
      const t1 = this.opts.clock.now();
      this.skew = (t0 + t1) / 2 - state.time;
    }
    return state;
  }

  async spotState(user: string, opts?: CallOpts): Promise<HlSpotState> {
    const state = await this.info<HlSpotState>({ type: 'spotClearinghouseState', user }, opts?.lane ?? 'state', 2);
    if (!isObject(state) || !Array.isArray(state.balances)) throw new Error('Hyperliquid spotClearinghouseState: unexpected shape');
    return state;
  }

  async userAbstraction(user: string, opts?: CallOpts): Promise<HlAbstraction> {
    const raw = await this.info<unknown>({ type: 'userAbstraction', user }, opts?.lane ?? 'misc', 20);
    if (typeof raw !== 'string') throw new Error('Hyperliquid userAbstraction: unexpected shape');
    return raw as HlAbstraction;
  }

  async ledgerUpdates(user: string, startTime: number, endTime?: number, opts?: CallOpts): Promise<HlLedgerUpdate[]> {
    const body: Record<string, unknown> = { type: 'userNonFundingLedgerUpdates', user, startTime: Math.max(0, Math.floor(startTime)) };
    if (endTime !== undefined) body['endTime'] = Math.floor(endTime);
    const lane = opts?.lane ?? 'ledger';
    const raw = await this.info<unknown>(body, lane, 20);
    if (!Array.isArray(raw)) throw new Error('Hyperliquid userNonFundingLedgerUpdates: unexpected shape');
    this.limiter.charge(lane, Math.floor(raw.length / 20));
    return (raw as HlLedgerUpdate[]).filter((u) => isObject(u) && isObject(u.delta) && typeof u.delta.type === 'string');
  }

  async fills(user: string, startTime: number, endTime?: number, opts?: CallOpts): Promise<HlFill[]> {
    const body: Record<string, unknown> = { type: 'userFillsByTime', user, startTime: Math.max(0, Math.floor(startTime)) };
    if (endTime !== undefined) body['endTime'] = Math.floor(endTime);
    const lane = opts?.lane ?? 'ledger';
    const raw = await this.info<unknown>(body, lane, 20);
    if (!Array.isArray(raw)) throw new Error('Hyperliquid userFillsByTime: unexpected shape');
    // The endpoint costs extra weight for every 20 items it returns.
    this.limiter.charge(lane, Math.floor(raw.length / 20));
    return (raw as HlFill[]).filter((f) => isObject(f) && typeof f.hash === 'string' && typeof f.coin === 'string');
  }

  async mids(): Promise<Record<string, number>> {
    return parseMids(await this.info<unknown>({ type: 'allMids' }, 'misc', 2));
  }

  /* --------------------------------- stream -------------------------------- */

  subscribeMids(onMids: (mids: Record<string, number>) => void): () => void {
    this.subscribers.add(onMids);
    if (!this.ws && !this.wsTimer && !this.closed) this.connect();
    return () => {
      this.subscribers.delete(onMids);
    };
  }

  private connect(): void {
    if (this.closed) return;
    const { log, wsUrl, clock } = this.opts;
    const Socket = this.opts.wsImpl ?? WebSocket;
    let ws: WebSocket;
    try {
      ws = new Socket(wsUrl);
    } catch (e) {
      log.warn('mids stream: could not open', { error: errMsg(e) });
      this.reconnectLater();
      return;
    }
    this.ws = ws;
    // The quiet clock starts here, so a socket that never opens is caught as well.
    this.lastMidsAt = clock.now();
    if (!this.watchTimer) {
      this.watchTimer = setInterval(() => this.checkStream(), WS_WATCH_MS);
      this.watchTimer.unref?.();
    }
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'allMids' } }));
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === Socket.OPEN) ws.send(JSON.stringify({ method: 'ping' }));
      }, WS_PING_MS);
      this.pingTimer.unref?.();
      log.info('mids stream connected');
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
      if (!isObject(msg) || msg['channel'] !== 'allMids' || !isObject(msg['data'])) return;
      const mids = parseMids(msg['data']['mids']);
      if (Object.keys(mids).length === 0) return;
      // Prices are what prove a stream works, so only they reset the wait before the next attempt.
      this.lastMidsAt = clock.now();
      this.wsBackoff = 1_000;
      for (const cb of this.subscribers) cb(mids);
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
      this.opts.log.warn('mids stream dropped', { why });
      this.reconnectLater();
    }
  }

  /**
   * Replaces a stream that has stopped delivering prices. A socket can die
   * without saying so: no close, no error, and it stays "open" for good. The
   * keeper holds every transfer while prices are stale, so a stream left like
   * that would stop rescues and fee collection until the next restart.
   * Safe to call often.
   */
  checkStream(now = this.opts.clock.now()): void {
    const ws = this.ws;
    if (!ws || this.closed) return;
    const quietMs = now - this.lastMidsAt;
    if (quietMs <= WS_QUIET_MS) return;
    try {
      ws.close();
    } catch {
      // Already closing.
    }
    this.drop(ws, `no prices for ${Math.round(quietMs / 1000)}s`);
  }

  private reconnectLater(): void {
    if (this.closed || this.wsTimer) return;
    const delay = this.wsBackoff;
    this.wsBackoff = Math.min(WS_BACKOFF_MAX_MS, this.wsBackoff * 2);
    this.wsTimer = setTimeout(() => {
      this.wsTimer = null;
      this.connect();
    }, delay);
    this.wsTimer.unref?.();
  }

  /* ---------------------------------- misc --------------------------------- */

  weightPerMin(): number {
    return this.limiter.used();
  }

  hasBudget(lane: Lane, weight: number): boolean {
    return this.limiter.has(lane, weight);
  }

  serverTimeSkewMs(): number | null {
    return this.skew;
  }

  close(): void {
    this.closed = true;
    if (this.wsTimer) clearTimeout(this.wsTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.wsTimer = null;
    this.pingTimer = null;
    this.watchTimer = null;
    try {
      this.ws?.close();
    } catch {
      // Already closed.
    }
    this.ws = null;
    this.subscribers.clear();
    this.limiter.stop();
  }
}
