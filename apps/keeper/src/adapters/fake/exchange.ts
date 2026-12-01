import { microToAmount, fromMicro, type HlClearinghouseState, type HlPosition } from '@parry/shared';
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
import { norm } from '../../util';

export interface FakePosition {
  coin: string;
  /** Signed size: positive long, negative short. */
  szi: number;
  entryPx: number;
  type: 'cross' | 'isolated';
  leverage: number;
  maxLeverage: number;
  /** Margin allocated to an isolated position. */
  isolatedMargin?: number;
}

export interface FakeAccount {
  address: string;
  mode: HlAbstraction;
  /** Cross collateral before unrealised PnL, in USD. */
  cash: number;
  positions: FakePosition[];
  ledger: HlLedgerUpdate[];
  fills: HlFill[];
  rawState: HlClearinghouseState | null;
  rawSpot: HlSpotState | null;
}

export interface FakeCall {
  ts: number;
  method: string;
  user: string | null;
  weight: number;
  lane: Lane;
}

export interface SendAttempt {
  from: string;
  to: string;
  amountMicro: number;
  nonce: number;
  accepted: boolean;
  error: string | null;
}

const fx = (n: number, d = 6): string => {
  const s = n.toFixed(d);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '.0') : s;
};

/**
 * In-memory Hyperliquid with a small margin engine: accounts hold cash and
 * positions, and their state is derived from the current mids. Scriptable
 * for tests and for the demo world. Mark price equals mid here.
 */
export class FakeExchange implements Exchange {
  readonly accounts = new Map<string, FakeAccount>();
  readonly calls: FakeCall[] = [];
  readonly sendAttempts: SendAttempt[] = [];
  readonly usedNonces = new Map<string, Set<number>>();
  /** When true, ledger and fills reads return nothing: the history API is lagging. */
  hideHistory = false;
  /** Runs inside every account read, e.g. to advance a fake clock and simulate latency. */
  onRead: ((method: string, user: string) => void) | null = null;
  /** Error to throw from the next N reads of a method. */
  private readonly failures = new Map<string, { error: Error; times: number }>();
  private readonly midsNow: Record<string, number> = {};
  private readonly subscribers = new Set<(mids: Record<string, number>) => void>();
  private skewMs: number | null = 0;
  private hashCounter = 0;
  private hashEpoch = '';
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  /* ------------------------------- scripting ------------------------------ */

  setMids(mids: Record<string, number>, publish = true): void {
    Object.assign(this.midsNow, mids);
    if (publish) this.publishMids();
  }

  publishMids(): void {
    const snapshot = { ...this.midsNow };
    for (const cb of this.subscribers) cb(snapshot);
  }

  mid(coin: string): number {
    const px = this.midsNow[coin];
    if (px === undefined) throw new Error(`fake exchange has no mid for ${coin}`);
    return px;
  }

  account(address: string): FakeAccount {
    const a = norm(address);
    let acc = this.accounts.get(a);
    if (!acc) {
      acc = { address: a, mode: 'default', cash: 0, positions: [], ledger: [], fills: [], rawState: null, rawSpot: null };
      this.accounts.set(a, acc);
    }
    return acc;
  }

  setAccount(
    address: string,
    init: { mode?: HlAbstraction; cash?: number; positions?: FakePosition[] },
  ): FakeAccount {
    const acc = this.account(address);
    if (init.mode !== undefined) acc.mode = init.mode;
    if (init.cash !== undefined) acc.cash = init.cash;
    if (init.positions !== undefined) acc.positions = init.positions.map((p) => ({ ...p }));
    return acc;
  }

  /** Pins an account's raw answers, bypassing the margin engine. */
  setRawState(address: string, state: HlClearinghouseState | null, spot: HlSpotState | null = null): void {
    const acc = this.account(address);
    acc.rawState = state;
    acc.rawSpot = spot;
  }

  setSkew(ms: number | null): void {
    this.skewMs = ms;
  }

  failNext(method: string, error: Error, times = 1): void {
    this.failures.set(method, { error, times });
  }

  /**
   * Makes this instance's hashes differ from any other run's. The demo keeps
   * its database across restarts while this exchange starts from nothing, so
   * without it a new entry could repeat a hash the keeper has already booked
   * and be ignored as a duplicate.
   */
  uniqueHashes(seed: number): void {
    this.hashEpoch = Math.floor(seed).toString(16).padStart(12, '0').slice(-12);
  }

  nextHash(): string {
    this.hashCounter++;
    const counter = this.hashCounter.toString(16).padStart(8, '0');
    return this.hashEpoch
      ? `0x${counter}${this.hashEpoch}${'fa4e'.repeat(11)}`
      : `0x${counter}${'fa4e'.repeat(14)}`;
  }

  pushLedger(address: string, delta: HlLedgerUpdate['delta'], opts: { time?: number; hash?: string } = {}): HlLedgerUpdate {
    const update: HlLedgerUpdate = {
      time: opts.time ?? this.clock.now(),
      hash: opts.hash ?? this.nextHash(),
      delta,
    };
    this.account(address).ledger.push(update);
    return update;
  }

  pushFill(address: string, fill: HlFill): void {
    this.account(address).fills.push(fill);
  }

  /** A liquidation fill together with the ledger entry Hyperliquid writes for the episode (same hash, same time). */
  pushLiquidationFill(address: string, fill: HlFill): void {
    const acc = this.account(address);
    acc.fills.push(fill);
    if (acc.ledger.some((u) => u.delta.type === 'liquidation' && u.hash === fill.hash && u.time === fill.time)) return;
    acc.ledger.push({
      time: fill.time,
      hash: fill.hash,
      delta: {
        type: 'liquidation',
        liquidatedNtlPos: fx(Math.abs(Number(fill.sz)) * Number(fill.px)),
        accountValue: '0.0',
        leverageType: fill.dir.includes('Isolated') ? 'Isolated' : 'Cross',
        liquidatedPositions: [{ coin: fill.coin, szi: fill.startPosition ?? '0.0' }],
      },
    });
  }

  /** Cross equity of an account right now: cash plus unrealised PnL on cross positions. */
  crossEquity(address: string): number {
    const acc = this.account(address);
    let pnl = 0;
    for (const p of acc.positions) {
      if (p.type === 'cross') pnl += p.szi * (this.mid(p.coin) - p.entryPx);
    }
    return acc.cash + pnl;
  }

  /** Moves cash so the account's cross equity equals `equity`. No ledger entry: this is trading PnL. */
  setCrossEquity(address: string, equity: number): void {
    const acc = this.account(address);
    acc.cash += equity - this.crossEquity(address);
  }

  /** USDC arriving from outside Hyperliquid (a bridge deposit). */
  deposit(address: string, usd: number, opts: { time?: number; hash?: string } = {}): HlLedgerUpdate {
    const acc = this.account(address);
    acc.cash += usd;
    return this.pushLedger(address, { type: 'deposit', usdc: fx(usd) }, opts);
  }

  /** USDC leaving Hyperliquid. The bridge fee, if any, comes off the balance on top of the amount. */
  withdraw(address: string, usd: number, opts: { time?: number; fee?: number } = {}): HlLedgerUpdate {
    const acc = this.account(address);
    const fee = opts.fee ?? 0;
    acc.cash -= usd + fee;
    return this.pushLedger(address, { type: 'withdraw', usdc: fx(usd), nonce: this.clock.now(), fee: fx(fee) }, { time: opts.time });
  }

  /**
   * A `usdSend`. Refuses a nonce that was already accepted for the sender,
   * which is what makes re-submitting an identical payload safe.
   */
  applyUsdSend(from: string, to: string, amountMicro: number, nonce: number): { ok: true } | { ok: false; error: string } {
    const src = this.account(from);
    const dst = norm(to);
    const used = this.usedNonces.get(src.address) ?? new Set<number>();
    this.usedNonces.set(src.address, used);
    const attempt: SendAttempt = { from: src.address, to: dst, amountMicro, nonce, accepted: false, error: null };
    this.sendAttempts.push(attempt);
    if (used.has(nonce)) {
      attempt.error = 'Nonce already used';
      return { ok: false, error: attempt.error };
    }
    const usd = fromMicro(amountMicro);
    if (src.cash + 1e-9 < usd) {
      attempt.error = 'Insufficient balance for withdrawal';
      return { ok: false, error: attempt.error };
    }
    used.add(nonce);
    attempt.accepted = true;
    src.cash -= usd;
    this.account(dst).cash += usd;
    const hash = this.nextHash();
    const time = this.clock.now();
    const delta = { type: 'internalTransfer', usdc: microToAmount(amountMicro), user: src.address, destination: dst, fee: '0.0' };
    src.ledger.push({ time, hash, delta: { ...delta } });
    this.account(dst).ledger.push({ time, hash, delta: { ...delta } });
    return { ok: true };
  }

  /** How many times each nonce was accepted. Exactly-once means every value is 1. */
  acceptedCounts(): Map<number, number> {
    const out = new Map<number, number>();
    for (const a of this.sendAttempts) if (a.accepted) out.set(a.nonce, (out.get(a.nonce) ?? 0) + 1);
    return out;
  }

  /**
   * Liquidates one position: writes the user's liquidation fill and ledger
   * entry, removes the position and realises the loss.
   */
  liquidate(
    address: string,
    coin: string,
    opts: { method?: 'market' | 'backstop'; px?: number; markPx?: number; time?: number; hash?: string } = {},
  ): { hash: string; closedPnl: number } {
    const acc = this.account(address);
    const idx = acc.positions.findIndex((p) => p.coin === coin);
    const pos = acc.positions[idx];
    if (!pos) throw new Error(`no ${coin} position on ${address}`);
    const markPx = opts.markPx ?? this.mid(coin);
    const px = opts.px ?? markPx;
    const method = opts.method ?? 'market';
    const hash = opts.hash ?? this.nextHash();
    const time = opts.time ?? this.clock.now();
    const long = pos.szi > 0;
    const closedPnl = pos.szi * (px - pos.entryPx);
    const dirType = pos.type === 'cross' ? 'Cross' : 'Isolated';
    acc.fills.push({
      coin,
      px: fx(px, 8),
      sz: fx(Math.abs(pos.szi), 8),
      side: long ? 'A' : 'B',
      time,
      startPosition: fx(pos.szi, 8),
      dir: `Liquidated ${dirType} ${long ? 'Long' : 'Short'}`,
      closedPnl: fx(closedPnl),
      hash,
      crossed: true,
      fee: '0.0',
      tid: this.hashCounter * 1000 + acc.fills.length,
      feeToken: 'USDC',
      liquidation: { liquidatedUser: acc.address, markPx: fx(markPx, 8), method },
    });
    acc.ledger.push({
      time,
      hash,
      delta: {
        type: 'liquidation',
        liquidatedNtlPos: fx(Math.abs(pos.szi) * markPx),
        accountValue: fx(Math.max(0, this.crossEquity(address))),
        leverageType: dirType,
        liquidatedPositions: [{ coin, szi: fx(pos.szi, 8) }],
      },
    });
    acc.positions.splice(idx, 1);
    if (pos.type === 'cross') {
      acc.cash += closedPnl;
      // The backstop takes whatever margin was left; a market liquidation leaves the remainder.
      if (method === 'backstop') acc.cash = 0;
      acc.cash = Math.max(0, acc.cash);
    }
    return { hash, closedPnl };
  }

  /* -------------------------------- engine -------------------------------- */

  private buildState(acc: FakeAccount): HlClearinghouseState {
    const time = this.clock.now() - (this.skewMs ?? 0);
    let crossPnl = 0;
    let crossNtl = 0;
    let crossMm = 0;
    let crossHeld = 0;
    let isoValue = 0;
    let isoNtl = 0;
    const assetPositions: { type: string; position: HlPosition }[] = [];
    for (const p of acc.positions) {
      const px = this.mid(p.coin);
      const ntl = Math.abs(p.szi) * px;
      const pnl = p.szi * (px - p.entryPx);
      const mmRate = 1 / (2 * p.maxLeverage);
      let marginUsed: number;
      let liquidationPx: number | null = null;
      if (p.type === 'cross') {
        crossPnl += pnl;
        crossNtl += ntl;
        crossMm += ntl * mmRate;
        marginUsed = ntl / p.leverage;
        crossHeld += marginUsed;
      } else {
        const margin = (p.isolatedMargin ?? ntl / p.leverage) + pnl;
        marginUsed = Math.max(0, margin);
        isoValue += marginUsed;
        isoNtl += ntl;
        const side = p.szi > 0 ? 1 : -1;
        const perUnit = (marginUsed - ntl * mmRate) / Math.abs(p.szi);
        liquidationPx = Math.max(0, px - (side * perUnit) / (1 - mmRate * side));
      }
      assetPositions.push({
        type: 'oneWay',
        position: {
          coin: p.coin,
          szi: fx(p.szi, 8),
          entryPx: fx(p.entryPx, 8),
          positionValue: fx(ntl),
          unrealizedPnl: fx(pnl),
          returnOnEquity: fx(marginUsed > 0 ? pnl / marginUsed : 0),
          liquidationPx: liquidationPx === null ? null : fx(liquidationPx, 8),
          marginUsed: fx(marginUsed),
          maxLeverage: p.maxLeverage,
          leverage: { type: p.type, value: p.leverage },
        },
      });
    }
    const unified = acc.mode === 'unifiedAccount' || acc.mode === 'portfolioMargin';
    const equity = acc.cash + crossPnl;
    // A unified account keeps its collateral in spot: the perp side only shows held margin.
    const crossAv = unified ? crossHeld : equity;
    const withdrawable = unified ? 0 : Math.max(0, equity - crossHeld);
    const summary = (av: number, ntl: number, used: number) => ({
      accountValue: fx(av),
      totalNtlPos: fx(ntl),
      totalRawUsd: fx(av),
      totalMarginUsed: fx(used),
    });
    return {
      marginSummary: summary(crossAv + isoValue, crossNtl + isoNtl, crossHeld + isoValue),
      crossMarginSummary: summary(crossAv, crossNtl, crossHeld),
      crossMaintenanceMarginUsed: fx(crossMm),
      withdrawable: fx(withdrawable),
      assetPositions,
      time,
    };
  }

  private buildSpot(acc: FakeAccount): HlSpotState {
    const unified = acc.mode === 'unifiedAccount' || acc.mode === 'portfolioMargin';
    if (!unified) return { balances: [] };
    let total = acc.cash;
    let hold = 0;
    for (const p of acc.positions) {
      const px = this.mid(p.coin);
      const ntl = Math.abs(p.szi) * px;
      const pnl = p.szi * (px - p.entryPx);
      if (p.type === 'cross') {
        total += pnl;
        hold += ntl / p.leverage;
      } else {
        const margin = Math.max(0, (p.isolatedMargin ?? ntl / p.leverage) + pnl);
        total += margin;
        hold += margin;
      }
    }
    return { balances: [{ coin: 'USDC', token: 0, total: fx(total), hold: fx(hold), entryNtl: '0.0' }] };
  }

  private record(method: string, user: string | null, weight: number, opts?: CallOpts): void {
    this.calls.push({ ts: this.clock.now(), method, user, weight, lane: opts?.lane ?? 'misc' });
    if (this.calls.length > 20_000) this.calls.splice(0, 10_000);
    const f = this.failures.get(method);
    if (f) {
      f.times--;
      if (f.times <= 0) this.failures.delete(method);
      throw f.error;
    }
    if (user !== null) this.onRead?.(method, user);
  }

  /* --------------------------------- port --------------------------------- */

  async clearinghouseState(user: string, opts?: CallOpts): Promise<HlClearinghouseState> {
    this.record('clearinghouseState', norm(user), 2, opts);
    const acc = this.account(user);
    return acc.rawState ? { ...acc.rawState } : this.buildState(acc);
  }

  async spotState(user: string, opts?: CallOpts): Promise<HlSpotState> {
    this.record('spotState', norm(user), 2, opts);
    const acc = this.account(user);
    return acc.rawSpot ? { balances: acc.rawSpot.balances.map((b) => ({ ...b })) } : this.buildSpot(acc);
  }

  async userAbstraction(user: string, opts?: CallOpts): Promise<HlAbstraction> {
    this.record('userAbstraction', norm(user), 20, opts);
    return this.account(user).mode;
  }

  async ledgerUpdates(user: string, startTime: number, endTime?: number, opts?: CallOpts): Promise<HlLedgerUpdate[]> {
    this.record('ledgerUpdates', norm(user), 20, opts);
    if (this.hideHistory) return [];
    return this.account(user)
      .ledger.filter((u) => u.time >= startTime && (endTime === undefined || u.time <= endTime))
      .sort((a, b) => a.time - b.time)
      .map((u) => ({ ...u, delta: { ...u.delta } }));
  }

  async fills(user: string, startTime: number, endTime?: number, opts?: CallOpts): Promise<HlFill[]> {
    this.record('fills', norm(user), 20, opts);
    if (this.hideHistory) return [];
    return this.account(user)
      .fills.filter((f) => f.time >= startTime && (endTime === undefined || f.time <= endTime))
      .sort((a, b) => a.time - b.time)
      .map((f) => ({ ...f }));
  }

  async mids(): Promise<Record<string, number>> {
    this.record('allMids', null, 2);
    return { ...this.midsNow };
  }

  subscribeMids(onMids: (mids: Record<string, number>) => void): () => void {
    this.subscribers.add(onMids);
    return () => this.subscribers.delete(onMids);
  }

  weightPerMin(): number {
    const since = this.clock.now() - 60_000;
    let w = 0;
    for (let i = this.calls.length - 1; i >= 0; i--) {
      const c = this.calls[i];
      if (!c || c.ts < since) break;
      w += c.weight;
    }
    return w;
  }

  hasBudget(): boolean {
    return true;
  }

  serverTimeSkewMs(): number | null {
    return this.skewMs;
  }

  close(): void {
    this.subscribers.clear();
  }
}
