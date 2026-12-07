import type { MarketSpec } from '@app/shared';
import { fromMicro, mmrFor } from '@app/shared';
import { orderlyAccountId } from '../../core/accountid';
import type { CallOpts, Clock, Lane, Venue, VenueAccount, VenueLiquidation, VenuePosition } from '../../ports';
import { isAddress } from '../../util';
import { VENUE_WEIGHT, WeightLimiter } from '../weight-limiter';

/** A position as a test writes it. The mark price is the venue's, read when the position is. */
export interface FakeVenuePosition {
  symbol: string;
  /** Signed size in the coin: positive long, negative short. */
  qty: number;
  entryPx: number;
  leverage?: number;
  margin?: 'cross' | 'isolated';
  openedAt?: number | null;
}

interface Account {
  owner: string;
  accountId: string;
  balanceMicro: number;
  positions: FakeVenuePosition[];
}

/**
 * Margin rules of the pretend markets. The three majors carry the venue's
 * real figures (100x, liquidated at 0.6%, a 0.6% liquidation fee); HYPE
 * stands for a thinner market with higher rates.
 */
export const FAKE_MARKETS: MarketSpec[] = [
  { symbol: 'PERP_BTC_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 0.000000091, liquidationFee: 0.006 },
  { symbol: 'PERP_ETH_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 0.0000001724, liquidationFee: 0.006 },
  { symbol: 'PERP_SOL_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 0.0000010667, liquidationFee: 0.006 },
  { symbol: 'PERP_HYPE_USDC', baseImr: 0.05, baseMmr: 0.025, imrFactor: 0.000002, liquidationFee: 0.012 },
];

type ReadMethod = 'markets' | 'positions' | 'account' | 'liquidations' | 'marks' | 'depositCredited';

const WEIGHT_OF: Record<ReadMethod, number> = {
  markets: VENUE_WEIGHT.markets,
  positions: VENUE_WEIGHT.scan,
  account: VENUE_WEIGHT.account,
  liquidations: VENUE_WEIGHT.liquidations,
  marks: VENUE_WEIGHT.marks,
  // Read from the venue's own chain, not from its rate-limited API.
  depositCredited: 0,
};

const creditKey = (accountId: string, nonce: string): string => `${accountId}:${nonce}`;

/**
 * An in-memory Orderly, as far as the keeper sees it: markets with their
 * margin rules, accounts with a USDC balance and positions, mark prices a
 * test can set and publish, liquidations, and deposits that reach an account
 * only after a delay the test controls (the real venue credits a deposit
 * about half a minute after it lands on Solana). It keeps the real venue's
 * request budget too, so a test can see what the keeper spends.
 */
export class FakeVenue implements Venue {
  /** How long a deposit takes to show in the account, ms. */
  creditDelayMs = 0;
  /** While true no deposit is credited, however old. `releaseCredits` lets them through. */
  holdCredits = false;
  /** Every read, in order. */
  readonly reads: { method: ReadMethod; owner: string | null; lane: Lane }[] = [];
  /** Deposits that named an account the venue does not have. On the real venue such money needs support to recover. */
  readonly orphans: { accountId: string; micro: number }[] = [];
  /** Called when a deposit is credited. */
  onCredit: ((owner: string, micro: number) => void) | null = null;
  /** When true, a wallet that is asked about gets an account on the spot. Off, a wallet has one only after `open`. */
  autoOpen = false;
  /** When false the venue gives no liquidation price with a position, as the real one sometimes does not. */
  givesLiqPx = true;
  /** How old an account answer already is when it is given, ms. The real venue serves answers from a cache of a few seconds. */
  answerAgeMs = 0;
  /** The venue's request budget. A test may swap in a tighter one. */
  limiter: WeightLimiter;
  /** Called at the start of every read, so a test can make something happen while one is on its way (time passing, say). */
  onRead: ((method: ReadMethod, owner: string | null) => void) | null = null;
  /**
   * Goes into the key of every liquidation this venue records. The demo sets
   * one per run: its database outlives the process, and a key must never
   * repeat an earlier run's, or the liquidation would be taken for one already recorded.
   */
  liquidationKeySalt = '';

  private readonly clock: Clock;
  private readonly brokerId: string;
  private specs: MarketSpec[] = FAKE_MARKETS.map((m) => ({ ...m }));
  private readonly accounts = new Map<string, Account>();
  private readonly byAccountId = new Map<string, string>();
  private readonly marksBySymbol = new Map<string, number>();
  private readonly listeners = new Set<(marks: Record<string, number>) => void>();
  private readonly pending: { accountId: string; micro: number; nonce: string | null; dueAt: number }[] = [];
  private readonly credited = new Set<string>();
  private readonly liqs: VenueLiquidation[] = [];
  private failures: { method: ReadMethod; error: Error }[] = [];
  private liqCounter = 0;

  constructor(clock: Clock, brokerId = 'demo') {
    this.clock = clock;
    this.brokerId = brokerId;
    this.limiter = new WeightLimiter(clock);
  }

  /* ------------------------------ test controls ----------------------------- */

  setMarkets(specs: MarketSpec[]): void {
    this.specs = specs.map((m) => ({ ...m }));
  }

  /** Creates the wallet's account (or replaces what it holds). */
  open(owner: string, state: { balance?: number; positions?: FakeVenuePosition[] } = {}): void {
    const accountId = this.accountId(owner);
    const before = this.accounts.get(owner);
    this.accounts.set(owner, {
      owner,
      accountId,
      balanceMicro: state.balance !== undefined ? Math.round(state.balance * 1e6) : (before?.balanceMicro ?? 0),
      positions: (state.positions ?? before?.positions ?? []).map((p) => ({ ...p })),
    });
    this.byAccountId.set(accountId, owner);
  }

  has(owner: string): boolean {
    return this.accounts.has(owner);
  }

  /** Every wallet with an account. */
  owners(): string[] {
    return [...this.accounts.keys()];
  }

  /** The account's USDC balance right now, in micro, after crediting whatever is due. */
  balanceMicro(owner: string): number {
    this.settle();
    return this.accounts.get(owner)?.balanceMicro ?? 0;
  }

  /** Changes an account's balance by hand: a withdrawal, a settled loss. */
  adjustBalance(owner: string, deltaMicro: number): void {
    const a = this.accounts.get(owner);
    if (!a) throw new Error(`no account for ${owner}`);
    a.balanceMicro += deltaMicro;
  }

  setPositions(owner: string, positions: FakeVenuePosition[]): void {
    const a = this.accounts.get(owner);
    if (!a) throw new Error(`no account for ${owner}`);
    a.positions = positions.map((p) => ({ ...p }));
  }

  /** The account's positions as a test wrote them (a copy). */
  positionsOfOwner(owner: string): FakeVenuePosition[] {
    return (this.accounts.get(owner)?.positions ?? []).map((p) => ({ ...p }));
  }

  /** Changes the leverage setting of one of the account's positions. */
  setLeverage(owner: string, symbol: string, leverage: number): void {
    const p = this.accounts.get(owner)?.positions.find((x) => x.symbol === symbol);
    if (!p) throw new Error(`no ${symbol} position for ${owner}`);
    p.leverage = leverage;
  }

  /**
   * A deposit that has landed on Solana and is on its way to the account.
   * `nonce` is the vault's number for it, which is how the keeper later asks
   * whether this very deposit was credited.
   */
  deposit(accountId: string, micro: number, nonce: string | null = null): void {
    this.pending.push({ accountId, micro, nonce, dueAt: this.clock.now() + this.creditDelayMs });
    this.settle();
  }

  /** Deposits on their way that have not been credited yet. */
  pendingDeposits(): { accountId: string; micro: number; nonce: string | null; dueAt: number }[] {
    return this.pending.map((p) => ({ ...p }));
  }

  /** Credits every deposit on its way now, whatever its delay. */
  releaseCredits(): void {
    this.holdCredits = false;
    for (const p of this.pending) p.dueAt = Math.min(p.dueAt, this.clock.now());
    this.settle();
  }

  /** Sets mark prices; with `publish` the stream's listeners hear of it. */
  setMarks(marks: Record<string, number>, publish = true): void {
    for (const [symbol, px] of Object.entries(marks)) this.marksBySymbol.set(symbol, px);
    if (publish) this.publishMarks();
  }

  publishMarks(): void {
    const all = Object.fromEntries(this.marksBySymbol);
    for (const on of this.listeners) on({ ...all });
  }

  mark(symbol: string): number {
    return this.marksBySymbol.get(symbol) ?? 0;
  }

  /**
   * Records a liquidation without touching any account: what the venue's
   * history would say. `side` is the side of the position that was taken; left
   * out, it is that of the wallet's position in the market now (long if it has none).
   */
  pushLiquidation(l: { owner: string; symbol: string; qty: number; markPx: number; side?: 'long' | 'short'; time?: number; key?: string }): string {
    const key = l.key ?? `liq-${this.liquidationKeySalt}${++this.liqCounter}`;
    const held = this.accounts.get(l.owner)?.positions.find((p) => p.symbol === l.symbol);
    this.liqs.push({
      key,
      accountId: this.accountId(l.owner),
      owner: l.owner,
      symbol: l.symbol,
      side: l.side ?? (held && held.qty < 0 ? 'short' : 'long'),
      qty: Math.abs(l.qty),
      notional: Math.abs(l.qty) * l.markPx,
      markPx: l.markPx,
      time: l.time ?? this.clock.now(),
    });
    return key;
  }

  /**
   * Liquidates part or all of one of the wallet's positions at the mark, the
   * way the venue does: the size is taken away, the loss on it and the
   * liquidation fee come out of the balance, and the liquidation is recorded.
   * Returns the key of the record.
   */
  liquidate(owner: string, symbol: string, opts: { fraction?: number; markPx?: number; time?: number } = {}): string {
    const a = this.accounts.get(owner);
    const p = a?.positions.find((x) => x.symbol === symbol);
    if (!a || !p || p.qty === 0) throw new Error(`no ${symbol} position for ${owner}`);
    const markPx = opts.markPx ?? this.marksBySymbol.get(symbol) ?? p.entryPx;
    const fraction = Math.min(1, Math.max(0, opts.fraction ?? 1));
    const taken = p.qty * fraction;
    const notional = Math.abs(taken) * markPx;
    const fee = notional * (this.specs.find((m) => m.symbol === symbol)?.liquidationFee ?? 0);
    const key = this.pushLiquidation({ owner, symbol, qty: taken, markPx, side: p.qty > 0 ? 'long' : 'short', ...(opts.time !== undefined ? { time: opts.time } : {}) });
    a.balanceMicro += Math.round((taken * (markPx - p.entryPx) - fee) * 1e6);
    p.qty -= taken;
    if (fraction >= 1) p.qty = 0;
    a.positions = a.positions.filter((x) => x.qty !== 0);
    return key;
  }

  /** Makes the next call of a read fail once. */
  failNext(method: ReadMethod, error: Error = new Error('venue unavailable')): void {
    this.failures.push({ method, error });
  }

  /* ---------------------------------- port ---------------------------------- */

  accountId(owner: string): string {
    return orderlyAccountId(owner, this.brokerId);
  }

  async markets(): Promise<MarketSpec[]> {
    this.read('markets', null);
    return this.specs.map((m) => ({ ...m }));
  }

  async positions(opts?: CallOpts): Promise<VenuePosition[]> {
    this.read('positions', null, opts);
    return [...this.accounts.values()].flatMap((a) => this.positionsOf(a));
  }

  async account(owner: string, opts?: CallOpts): Promise<VenueAccount> {
    this.read('account', owner, opts);
    const time = this.clock.now() - this.answerAgeMs;
    if (this.autoOpen && !this.accounts.has(owner) && isAddress(owner)) this.open(owner);
    const a = this.accounts.get(owner);
    if (!a) return { accountId: this.accountId(owner), owner, exists: false, marginValue: 0, marginRatio: null, balance: 0, positions: [], time };
    const positions = this.positionsOf(a);
    const balance = fromMicro(a.balanceMicro);
    const { marginValue, notional } = this.crossTotals(a);
    return { accountId: a.accountId, owner, exists: true, marginValue, marginRatio: notional > 0 ? marginValue / notional : null, balance, positions, time };
  }

  async liquidations(symbol: string, sinceMs: number, opts?: CallOpts): Promise<VenueLiquidation[]> {
    this.read('liquidations', null, opts);
    return this.liqs.filter((l) => l.symbol === symbol && l.time >= sinceMs).map((l) => ({ ...l }));
  }

  async depositCredited(accountId: string, nonce: string): Promise<boolean> {
    this.read('depositCredited', this.byAccountId.get(accountId) ?? null);
    return this.credited.has(creditKey(accountId, nonce));
  }

  async marks(): Promise<Record<string, number>> {
    this.read('marks', null);
    return Object.fromEntries(this.marksBySymbol);
  }

  subscribeMarks(on: (marks: Record<string, number>) => void): () => void {
    this.listeners.add(on);
    return () => {
      this.listeners.delete(on);
    };
  }

  weightPerMin(): number {
    return this.limiter.used();
  }

  hasBudget(lane: Lane, weight: number): boolean {
    return this.limiter.has(lane, weight);
  }

  close(): void {
    this.listeners.clear();
    this.limiter.stop();
  }

  /* -------------------------------- internals ------------------------------- */

  private read(method: ReadMethod, owner: string | null, opts?: CallOpts): void {
    const lane = opts?.lane ?? 'misc';
    this.onRead?.(method, owner);
    this.reads.push({ method, owner, lane });
    // The fake never makes a caller wait: it only keeps the count, so a test can see what was spent.
    this.limiter.charge(lane, WEIGHT_OF[method]);
    const i = this.failures.findIndex((f) => f.method === method);
    if (i >= 0) {
      const [hit] = this.failures.splice(i, 1);
      if (hit) throw hit.error;
    }
    this.settle();
  }

  /** Credits every deposit whose time has come. */
  private settle(): void {
    if (this.holdCredits) return;
    const now = this.clock.now();
    for (let i = 0; i < this.pending.length; ) {
      const p = this.pending[i];
      if (!p || p.dueAt > now) {
        i++;
        continue;
      }
      this.pending.splice(i, 1);
      const owner = this.byAccountId.get(p.accountId);
      const a = owner !== undefined ? this.accounts.get(owner) : undefined;
      if (!a) {
        this.orphans.push({ accountId: p.accountId, micro: p.micro });
        continue;
      }
      a.balanceMicro += p.micro;
      if (p.nonce !== null) this.credited.add(creditKey(p.accountId, p.nonce));
      this.onCredit?.(a.owner, p.micro);
    }
  }

  private markOf(p: FakeVenuePosition): number {
    return this.marksBySymbol.get(p.symbol) ?? p.entryPx;
  }

  /** The cross account's collateral for margin (balance plus unrealised PnL) and its notional. */
  private crossTotals(a: Account): { marginValue: number; notional: number; maintenance: number } {
    let notional = 0;
    let unrealised = 0;
    let maintenance = 0;
    for (const p of a.positions) {
      if (p.qty === 0 || (p.margin ?? 'cross') !== 'cross') continue;
      const mark = this.markOf(p);
      const n = Math.abs(p.qty) * mark;
      notional += n;
      unrealised += p.qty * (mark - p.entryPx);
      maintenance += n * this.mmrOf(p.symbol, n);
    }
    return { marginValue: fromMicro(a.balanceMicro) + unrealised, notional, maintenance };
  }

  private mmrOf(symbol: string, notional: number): number {
    const spec = this.specs.find((m) => m.symbol === symbol);
    return spec ? mmrFor(spec, notional) : 0;
  }

  /**
   * The venue's own estimate of a position's liquidation price, by its
   * published formula: the mark at which the cross account's collateral would
   * equal its maintenance margin if only this market moved. Never below zero.
   */
  private liqPxOf(a: Account, p: FakeVenuePosition): number | null {
    if (!this.givesLiqPx) return null;
    const mark = this.markOf(p);
    const n = Math.abs(p.qty) * mark;
    const mmr = this.mmrOf(p.symbol, n);
    if ((p.margin ?? 'cross') === 'isolated') {
      // An isolated position has only its own margin behind it: the notional at entry over its leverage.
      const own = (Math.abs(p.qty) * p.entryPx) / (p.leverage ?? 10);
      const denom = Math.abs(p.qty) * mmr - p.qty;
      return denom === 0 ? null : Math.max(0, p.entryPx + (own - Math.abs(p.qty) * p.entryPx * mmr) / denom);
    }
    const { marginValue, maintenance } = this.crossTotals(a);
    const denom = Math.abs(p.qty) * mmr - p.qty;
    return denom === 0 ? null : Math.max(0, mark + (marginValue - maintenance) / denom);
  }

  private positionsOf(a: Account): VenuePosition[] {
    return a.positions
      .filter((p) => p.qty !== 0)
      .map((p) => ({
        accountId: a.accountId,
        owner: a.owner,
        symbol: p.symbol,
        qty: p.qty,
        markPx: this.markOf(p),
        entryPx: p.entryPx,
        leverage: p.leverage ?? 10,
        margin: p.margin ?? 'cross',
        liqPx: this.liqPxOf(a, p),
        openedAt: p.openedAt ?? null,
      }));
  }
}
