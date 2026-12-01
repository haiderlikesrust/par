import { accountView, dailyRemainingMicro, fromMicro, topUpWanted } from '@parry/shared';
import type { Ctx } from '../core/context';
import { rescuesUsedNow, walletCoverage, type WalletCoverage } from '../core/coverage';
import { modeSupported, storedMode } from '../core/snapshot';
import { poolBalance, poolSpentSince, type WalletRow } from '../db';
import type { Monitor } from '../jobs/monitor';
import type { RefundPayer } from '../jobs/refunds';
import { isCoveredCoin } from '../jobs/rescue';
import type { Treasury } from '../jobs/treasury';
import { errMsg, startOfUtcDay } from '../util';
import { DEMO_MIDS, brinkEquity, type DemoFakes } from './world';

const MIDS_EVERY_MS = 2_000;
const STEP_MIN_MS = 20_000;
const STEP_MAX_MS = 45_000;

export interface TickerJobs {
  monitor: Monitor;
  treasury: Treasury;
  refunds: RefundPayer;
}

/**
 * Keeps the demo gently alive. It only ever changes the fake outside world
 * (a deposit arrives, a trade goes against a holder, a position is
 * liquidated); everything that follows is the real keeper reacting through
 * its normal code paths.
 */
export class DemoTicker {
  private midsTimer: ReturnType<typeof setInterval> | null = null;
  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly drift: Record<string, number> = {};
  private stopped = false;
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
    this.midsTimer = setInterval(() => this.walkMids(), MIDS_EVERY_MS);
    this.midsTimer.unref?.();
    this.scheduleStep();
  }

  stop(): void {
    this.stopped = true;
    if (this.midsTimer) clearInterval(this.midsTimer);
    if (this.stepTimer) clearTimeout(this.stepTimer);
    this.midsTimer = null;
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

  /** Prices wander a fraction of a percent around their reference and are pulled back to it. */
  walkMids(): void {
    const next: Record<string, number> = {};
    for (const [coin, base] of Object.entries(DEMO_MIDS)) {
      const x = (this.drift[coin] ?? 0) * 0.97 + (this.rng() + this.rng() + this.rng() - 1.5) * 0.0007;
      this.drift[coin] = x;
      next[coin] = base * (1 + x);
    }
    this.fakes.exchange.setMids(next);
    // Creator fees keep accruing on the launchpad until someone claims them.
    this.fakes.chain.claimable = (this.fakes.chain.claimable ?? 0n) + BigInt(Math.round(this.u(0.0002, 0.003) * 1e6)) * 10n ** 12n;
  }

  /** One plausible event. Returns what happened, for the log. */
  async step(): Promise<string> {
    const roll = this.rng();
    if (roll < 0.36) return (await this.rescue()) ?? (await this.deposit());
    if (roll < 0.5) return (await this.refund()) ?? (await this.deposit());
    if (roll < 0.57) return (await this.liquidation()) ?? (await this.deposit());
    return this.deposit();
  }

  /** Claimed creator fees arrive in the payout wallet. */
  async deposit(): Promise<string> {
    const { cfg } = this.ctx;
    if (!cfg.payoutAddress) return 'nothing';
    const usd = Math.round(this.u(4, 38) * (this.rng() < 0.15 ? 3 : 1) * 100) / 100;
    this.fakes.exchange.deposit(cfg.payoutAddress, usd);
    this.fakes.chain.claimable = BigInt(Math.round(this.u(0.01, 0.2) * 1e6)) * 10n ** 12n;
    await this.jobs.treasury.runOnce();
    await this.jobs.refunds.runOnce();
    return `deposit ${usd}`;
  }

  private candidates(): WalletRow[] {
    const { db, cfg, clock } = this.ctx;
    const now = clock.now();
    return db
      .all<WalletRow>("SELECT * FROM wallets WHERE class != 'C0' AND cross_positions > 0")
      .filter((w) => !(w.suspended_until && w.suspended_until > now) && modeSupported(storedMode(w.account_mode), cfg.unifiedAccounts));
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

  /** A trade goes against a holder: its account is pushed to the brink and the keeper is left to notice. */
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
    for (const w of this.shuffled(this.candidates()).slice(0, 10)) {
      const cov = walletCoverage({ db, cfg }, w.address, now);
      if (!cov.coverage.tier || cov.remainingUsd < rules.minTopUpUsd * 2 || this.atLimit(cov)) continue;
      const view = accountView(await this.fakes.exchange.clearinghouseState(w.address));
      // Unified accounts are read through spot, but the fake's margin engine is the same underneath.
      const mm = view.cross.maintenanceMargin;
      const ntl = view.cross.notional;
      if (mm <= 0 || ntl <= 0) continue;
      const equity = brinkEquity(mm, ntl, rules, this.rng());
      const wanted = topUpWanted({ accountValue: equity, maintenanceMargin: mm, notional: ntl }, rules);
      if (wanted < rules.minTopUpUsd || wanted > Math.min(cov.remainingUsd, room)) continue;
      this.fakes.exchange.setCrossEquity(w.address, equity);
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

  /** A holder is liquidated. The keeper finds it in the fills on its next poll. */
  async liquidation(): Promise<string | null> {
    const { db, cfg, rules, clock } = this.ctx;
    const now = clock.now();
    const waiting = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM refund_queue WHERE status IN ('open', 'paused')")?.n ?? 0;
    if (waiting > 24) return null;
    // A position that has used up its rescues is the one that gets liquidated; failing that, any limited tier.
    const pool = this.shuffled(this.candidates())
      .map((w) => ({ w, cov: walletCoverage({ db, cfg }, w.address, now) }))
      .filter((x) => x.cov.coverage.tier !== null && x.cov.coverage.rescuesPerPosition !== null);
    const ordered = [...pool.filter((x) => this.atLimit(x.cov)), ...pool.filter((x) => !this.atLimit(x.cov))];
    for (const { w } of ordered.slice(0, 10)) {
      const acc = this.fakes.exchange.account(w.address);
      const pos = acc.positions
        .filter((p) => p.type === 'cross' && isCoveredCoin(rules, p.coin))
        .sort((a, b) => Math.abs(b.szi) * this.fakes.exchange.mid(b.coin) - Math.abs(a.szi) * this.fakes.exchange.mid(a.coin))[0];
      if (!pos) continue;
      const px = this.fakes.exchange.mid(pos.coin);
      // A liquidated position has lost roughly the margin that was behind it.
      const lossUsd = Math.abs(pos.szi) * px * this.u(0.04, 0.1);
      // Put the entry where this exit realises that loss.
      pos.entryPx = px + (Math.sign(pos.szi) * lossUsd) / Math.abs(pos.szi);
      const backstop = this.rng() < 0.3;
      this.fakes.exchange.liquidate(w.address, pos.coin, {
        method: backstop ? 'backstop' : 'market',
        markPx: px,
        px: backstop ? px : px * (1 - Math.sign(pos.szi) * this.u(0, 0.0015)),
      });
      this.jobs.monitor.hint(w.address);
      return `liquidation ${w.address} ${pos.coin} loss ${lossUsd.toFixed(2)}`;
    }
    return null;
  }
}
