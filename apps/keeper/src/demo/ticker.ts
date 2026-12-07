import { coveredCrossShare, dailyRemainingMicro, fromMicro, toMicro, topUpWanted, type CrossSnapshot, type OpenPosition } from '@app/shared';
import type { FakeVenuePosition } from '../adapters/fake/venue';
import type { Ctx } from '../core/context';
import { largestCrossPosition, rescuesUsedNow, walletCoverage, type WalletCoverage } from '../core/coverage';
import { poolBalance, poolSpentSince, rescueBusy, type PositionRow, type WalletRow } from '../db';
import type { Housekeeping, UnclaimedFees } from '../jobs/housekeeping';
import type { Monitor } from '../jobs/monitor';
import type { RefundPayer } from '../jobs/refunds';
import { hasNoRoom, isCoveredSymbol, isSeasoned } from '../jobs/rescue';
import type { Treasury } from '../jobs/treasury';
import { errMsg, startOfUtcDay } from '../util';
import {
  DEMO_MARKS,
  REFUND_ONLY_BUFFER,
  ROOMY_BUFFER,
  balanceFor,
  brinkEquity,
  loadProfiles,
  profileCross,
  profileLargest,
  type DemoFakes,
  type DemoProfile,
} from './world';

const MARKS_EVERY_MS = 2_000;
const STEP_MIN_MS = 20_000;
const STEP_MAX_MS = 45_000;
/**
 * How strongly a price is pulled back to its reference at every step. This
 * close to 1 it wanders for a quarter of an hour or so before it returns,
 * which is how a quiet market looks.
 */
const PULL = 0.998;
/** The whole market's mood, per step. Every market takes a share of it, so they move together. */
const MARKET_STEP = 0.00016;
/**
 * How each market moves: how much of the market's mood it takes, and its own
 * noise per step. SOL moves more than ETH, and ETH more than BTC. Sized so
 * that a step is what these markets do in two seconds on an ordinary day.
 */
const WALK: Record<string, { beta: number; own: number }> = {
  PERP_BTC_USDC: { beta: 1, own: 0.00018 },
  PERP_ETH_USDC: { beta: 1.25, own: 0.00024 },
  PERP_SOL_USDC: { beta: 1.6, own: 0.00036 },
  PERP_XRP_USDC: { beta: 1.3, own: 0.0004 },
  PERP_DOGE_USDC: { beta: 1.8, own: 0.0005 },
};
/** A trader who was liquidated stays out this long before opening again. */
const REOPEN_AFTER_MS = 90_000;
/** No liquidation is staged while this many refunds are waiting: the line should be seen to move, not only to grow. */
const MAX_WAITING = 24;
/** How often the venue takes a position in two bites instead of one. */
const PARTIAL_CHANCE = 0.35;

export interface TickerJobs {
  monitor: Monitor;
  treasury: Treasury;
  refunds: RefundPayer;
  housekeeping: Housekeeping;
}

const isCross = (p: FakeVenuePosition): boolean => (p.margin ?? 'cross') === 'cross' && p.qty !== 0;

/**
 * Keeps the demo gently alive. It only ever changes the fake outside world
 * (prices move, fees arrive, a holder's collateral runs down, a liquidated
 * trader opens again); everything that follows is the real keeper reacting
 * through its normal code paths.
 */
export class DemoTicker {
  private marksTimer: ReturnType<typeof setInterval> | null = null;
  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  private market = 0;
  private readonly drift: Record<string, number> = {};
  private stopped = false;
  private staged = 0;
  private unclaimedSol: number | null = null;
  private traders: Map<string, DemoProfile> | null = null;
  /** Accounts the venue has taken a first bite of and will finish with on its next turn. */
  private readonly bitten = new Set<string>();
  /** When each account was last emptied by a liquidation. */
  private readonly flatSince = new Map<string, number>();
  private readonly ctx: Ctx;
  private readonly fakes: DemoFakes;
  private readonly jobs: TickerJobs;
  private readonly rng: () => number;

  constructor(ctx: Ctx, fakes: DemoFakes, jobs: TickerJobs, rng: () => number = Math.random) {
    this.ctx = ctx;
    this.fakes = fakes;
    this.jobs = jobs;
    this.rng = rng;
  }

  private u(lo: number, hi: number): number {
    return lo + (hi - lo) * this.rng();
  }

  start(): void {
    this.stopped = false;
    this.marksTimer = setInterval(() => {
      try {
        this.walkMarks();
      } catch (e) {
        this.ctx.log.warn('demo prices failed', { error: errMsg(e) });
      }
    }, MARKS_EVERY_MS);
    this.marksTimer.unref?.();
    this.scheduleStep();
  }

  stop(): void {
    this.stopped = true;
    if (this.marksTimer) clearInterval(this.marksTimer);
    if (this.stepTimer) clearTimeout(this.stepTimer);
    this.marksTimer = null;
    this.stepTimer = null;
  }

  private scheduleStep(): void {
    if (this.stopped) return;
    this.stepTimer = setTimeout(
      () => {
        void this.step()
          .then((what) => this.ctx.log.debug('demo tick', { what }))
          .catch((e: unknown) => this.ctx.log.warn('demo tick failed', { error: errMsg(e) }))
          .finally(() => this.scheduleStep());
      },
      this.u(STEP_MIN_MS, STEP_MAX_MS),
    );
    this.stepTimer.unref?.();
  }

  /** The venue's mark prices right now. */
  private marksNow(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [symbol, base] of Object.entries(DEMO_MARKS)) out[symbol] = this.fakes.venue.mark(symbol) || base;
    return out;
  }

  /** One trader's account at the pretend venue, read straight from it: the keeper's request budget is not touched. */
  private account(owner: string, marks = this.marksNow()): { positions: FakeVenuePosition[]; cross: CrossSnapshot; open: OpenPosition[] } {
    const positions = this.fakes.venue.positionsOfOwner(owner);
    const { cross, open } = profileCross({ balance: fromMicro(this.fakes.venue.balanceMicro(owner)), positions }, marks);
    return { positions, cross, open };
  }

  private profiles(): Map<string, DemoProfile> {
    this.traders ??= new Map(loadProfiles(this.ctx).map((p) => [p.address, p]));
    return this.traders;
  }

  /**
   * Prices move the way BTC, ETH and SOL do on a quiet day: each a little at a
   * time, together more often than not, and back towards where they started.
   * Then the venue's own rule is applied to the accounts the move has hurt.
   */
  walkMarks(): void {
    const noise = (): number => this.rng() + this.rng() + this.rng() - 1.5;
    this.market = this.market * PULL + noise() * MARKET_STEP;
    const next: Record<string, number> = {};
    for (const [symbol, base] of Object.entries(DEMO_MARKS)) {
      const how = WALK[symbol] ?? { beta: 1, own: 0.0003 };
      const own = (this.drift[symbol] ?? 0) * PULL + noise() * how.own;
      this.drift[symbol] = own;
      next[symbol] = base * (1 + how.beta * this.market + own);
    }
    this.fakes.venue.setMarks(next);
    // Trading fees keep collecting in the token's pool until someone claims them.
    this.unclaimedSol = (this.unclaimedSol ?? this.ctx.db.kvJson<UnclaimedFees>('unclaimed_fees')?.sol ?? 0) + this.u(0.0005, 0.006);
    this.jobs.housekeeping.recordUnclaimedFees(Number(this.unclaimedSol.toFixed(4)));
    this.enforceMaintenance();
  }

  /**
   * The pretend venue has no engine of its own, so its one hard rule is
   * applied here: a cross account whose value has fallen under the margin its
   * positions must keep is liquidated at the mark. Sometimes in two bites, the
   * largest position first, as the real venue does. Returns the wallets it
   * happened to on this turn.
   */
  enforceMaintenance(): string[] {
    const { db, clock } = this.ctx;
    const { venue } = this.fakes;
    const marks = this.marksNow();
    const hit: string[] = [];
    for (const owner of venue.owners()) {
      const { positions, cross } = this.account(owner, marks);
      if (!(cross.notional > 0) || cross.accountValue >= cross.maintenanceMargin) {
        this.bitten.delete(owner);
        continue;
      }
      const open = positions.filter(isCross);
      // The keeper works a liquidation's loss out from its own last look at the position. One
      // it has not seen yet is left for the next turn, by when a scan has recorded it.
      const seen = open.every((p) => {
        const row = db.get<PositionRow>('SELECT * FROM positions WHERE address = ? AND symbol = ?', owner, p.symbol);
        return row !== undefined && Math.sign(row.qty) === Math.sign(p.qty);
      });
      if (!seen) continue;
      const largest = profileLargest(positions, marks);
      if (largest && !this.bitten.has(owner) && this.rng() < PARTIAL_CHANCE) {
        venue.liquidate(owner, largest.symbol, { fraction: this.u(0.4, 0.7) });
        this.bitten.add(owner);
      } else {
        for (const p of open) venue.liquidate(owner, p.symbol);
        this.bitten.delete(owner);
        // What the account could not cover is the venue's insurance fund's loss, not a debt of the trader's.
        const left = venue.balanceMicro(owner);
        if (left < 0) venue.adjustBalance(owner, -left);
        this.flatSince.set(owner, clock.now());
      }
      hit.push(owner);
    }
    return hit;
  }

  /** One plausible event. Returns what happened, for the log. */
  async step(): Promise<string> {
    const roll = this.rng();
    if (roll < 0.32) return (await this.rescue()) ?? (await this.deposit());
    if (roll < 0.44) return (await this.refund()) ?? (await this.deposit());
    if (roll < 0.52) return (await this.liquidation()) ?? (await this.deposit());
    if (roll < 0.62) return this.reopen() ?? (await this.deposit());
    return this.deposit();
  }

  /** Collected trading fees arrive in the payout wallet. */
  async deposit(): Promise<string> {
    const { cfg } = this.ctx;
    if (!cfg.payoutAddress) return 'nothing';
    const usd = Math.round(this.u(4, 38) * (this.rng() < 0.15 ? 3 : 1) * 100) / 100;
    this.fakes.settlement.credit(cfg.payoutAddress, toMicro(usd));
    // What was waiting in the token's pool is what has just arrived: it starts filling again.
    this.unclaimedSol = this.u(0.01, 0.2);
    this.jobs.housekeeping.recordUnclaimedFees(Number(this.unclaimedSol.toFixed(4)));
    await this.jobs.treasury.runOnce();
    await this.jobs.refunds.runOnce();
    return `deposit ${usd}`;
  }

  /** Wallets cover applies to that have a cross position open, as the keeper last saw them. */
  private candidates(): WalletRow[] {
    const now = this.ctx.clock.now();
    return this.ctx.db
      .all<WalletRow>('SELECT * FROM wallets WHERE watched = 1 AND cross_positions > 0')
      .filter((w) => !(w.suspended_until && w.suspended_until > now));
  }

  /** True when the wallet's current position has had every rescue its tier allows. */
  private atLimit(cov: WalletCoverage): boolean {
    const allowed = cov.coverage.rescuesPerPosition;
    return allowed !== null && rescuesUsedNow(this.ctx.db, cov.address) >= allowed;
  }

  private shuffled<T>(xs: T[]): T[] {
    const out = [...xs];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  }

  /**
   * A trade goes against a holder: the collateral in its account runs down to
   * the brink, and the keeper is left to notice. The top-up it sends then
   * takes about half a minute to show in the account.
   */
  async rescue(): Promise<string | null> {
    const { db, cfg, rules, clock } = this.ctx;
    const now = clock.now();
    const pool = poolBalance(db, 'protection');
    // What one rescue can be right now: the pool, its daily and per-rescue pacing, and the signer limit.
    const room = Math.min(
      fromMicro(pool),
      fromMicro(dailyRemainingMicro(pool, poolSpentSince(db, 'protection', startOfUtcDay(now)), rules.dailyPoolSpendCapPct)),
      (fromMicro(pool) * rules.maxRescuePoolPct) / 100,
      fromMicro(cfg.limits.maxSendMicro),
    );
    let order = this.shuffled(this.candidates());
    if (this.staged === 0) {
      // The first of a run is a plain 20x account when there is one: the product's everyday case.
      const at20x = (w: WalletRow): boolean => largestCrossPosition(db, w.address)?.leverage === 20;
      order = [...order.filter(at20x), ...order.filter((w) => !at20x(w))];
    }
    for (const w of order.slice(0, 12)) {
      const cov = walletCoverage({ db, cfg }, w.address, now);
      if (!cov.coverage.tier || cov.remainingUsd < rules.minTopUpUsd * 2 || this.atLimit(cov)) continue;
      // One transfer at a time per wallet: a rescue on its way has to arrive first.
      if (rescueBusy(db, w.address)) continue;
      const { cross, open } = this.account(w.address);
      // Refund-only accounts and accounts mostly in markets the pool does not cover get no rescue.
      if (!(cross.maintenanceMargin > 0) || !(cross.notional > 0) || hasNoRoom(cross, rules)) continue;
      if (coveredCrossShare(open, rules.coveredCoins) < rules.minCoveredNotionalShare) continue;
      if (!isSeasoned(largestCrossPosition(db, w.address), rules, now)) continue;
      const equity = brinkEquity(cross.maintenanceMargin, cross.notional, rules, this.rng());
      // Collateral only ever falls here. An account already at the brink is the keeper's to deal with.
      if (equity >= cross.accountValue) continue;
      const wanted = topUpWanted({ ...cross, accountValue: equity }, rules);
      if (wanted < rules.minTopUpUsd || wanted > Math.min(cov.remainingUsd, room)) continue;
      this.fakes.venue.adjustBalance(w.address, -toMicro(cross.accountValue - equity));
      this.staged++;
      this.jobs.monitor.hint(w.address);
      return `rescue scenario ${w.address} wants ${wanted.toFixed(2)}`;
    }
    return null;
  }

  /** Lets the refund payer take a turn at the head of the queue. */
  async refund(): Promise<string | null> {
    await this.jobs.treasury.runOnce();
    const res = await this.jobs.refunds.runOnce();
    return res.paid > 0 ? `refund ${fromMicro(res.paidMicro)}` : null;
  }

  /**
   * A holder's collateral gives out and the venue liquidates the account. The
   * keeper finds out from its next scan, when the position is smaller or gone.
   */
  async liquidation(): Promise<string | null> {
    const { db, cfg, rules, clock } = this.ctx;
    const { venue } = this.fakes;
    const now = clock.now();
    const waiting = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM refund_queue WHERE status IN ('open', 'paused')")?.n ?? 0;
    if (waiting > MAX_WAITING) return null;
    const marks = this.marksNow();
    const pool = this.shuffled(this.candidates())
      .map((w) => ({ w, cov: walletCoverage({ db, cfg }, w.address, now), ...this.account(w.address, marks) }))
      .filter((x) => x.cov.coverage.tier !== null && x.cross.notional > 0 && !rescueBusy(db, x.w.address))
      .filter((x) => profileLargest(x.positions, marks, (p) => isCoveredSymbol(rules, p.symbol)) !== undefined);
    // The pool rescues what it can, so the accounts that end up liquidated are the ones it could
    // not help: refund only at their leverage, or out of rescues for this position. Failing
    // those, any tier with a limit on rescues.
    const beyondHelp = pool.filter((x) => hasNoRoom(x.cross, rules) || this.atLimit(x.cov));
    const limited = pool.filter((x) => !beyondHelp.includes(x) && x.cov.coverage.rescuesPerPosition !== null);
    const x = beyondHelp[0] ?? limited[0];
    if (!x) return null;
    // Under the margin its positions must keep, by a little: the venue's rule does the rest.
    const target = x.cross.maintenanceMargin * this.u(0.9, 0.99);
    if (target < x.cross.accountValue) venue.adjustBalance(x.w.address, -toMicro(x.cross.accountValue - target));
    const done = this.enforceMaintenance().includes(x.w.address);
    return `liquidation ${x.w.address}${done ? '' : ' (once the keeper has seen the position)'}`;
  }

  /** A trader who was liquidated opens the usual positions again, at today's prices, and pays in the margin for them. */
  reopen(): string | null {
    const { rules, clock } = this.ctx;
    const { venue } = this.fakes;
    const now = clock.now();
    const marks = this.marksNow();
    for (const profile of this.shuffled([...this.profiles().values()])) {
      if (profile.usual.length === 0 || !venue.has(profile.address)) continue;
      const held = venue.positionsOfOwner(profile.address);
      if (held.some(isCross)) continue;
      if (now - (this.flatSince.get(profile.address) ?? 0) < REOPEN_AFTER_MS) continue;
      const scale = this.u(0.6, 1.1);
      // The same markets at the same leverage settings: raising one after a rescue would end the holder's cover.
      const fresh: FakeVenuePosition[] = profile.usual.map((p) => ({
        ...p,
        qty: Number((p.qty * scale).toPrecision(5)),
        entryPx: marks[p.symbol] ?? p.entryPx,
        margin: 'cross',
        openedAt: now,
      }));
      const positions = [...held, ...fresh];
      venue.setPositions(profile.address, positions);
      const { cross } = profileCross({ balance: 0, positions }, marks);
      const buffer = hasNoRoom(cross, rules) ? this.u(...REFUND_ONLY_BUFFER) : this.u(...ROOMY_BUFFER);
      const missing = toMicro(balanceFor(positions, buffer, marks)) - venue.balanceMicro(profile.address);
      if (missing > 0) venue.adjustBalance(profile.address, missing);
      this.flatSince.delete(profile.address);
      return `reopen ${profile.address}`;
    }
    return null;
  }
}
