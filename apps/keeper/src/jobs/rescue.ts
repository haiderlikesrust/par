import {
  coveredNotionalShare,
  dailyRemainingMicro,
  fromMicro,
  needsRescue,
  sizeRescue,
  toMicro,
  topUpWanted,
  type AccountView,
  type CapReason,
  type ProtectionConfig,
  type ReasonCode,
} from '@parry/shared';
import type { Ctx } from '../core/context';
import { rescuesUsedSince, type WalletCoverage } from '../core/coverage';
import { sumSelfOutflowUsd } from '../core/ledger';
import { largestCross, storedMode, type AccountMode, type WalletSnapshot } from '../core/snapshot';
import { hasOpenSend, isPaused, poolBalance, poolSpentSince, type PositionRow, type WalletRow } from '../db';
import type { HlLedgerUpdate } from '../ports';
import { DAY, HOUR, MINUTE, errMsg, num, startOfUtcDay } from '../util';
import type { Sender } from './sender';
import type { Treasury } from './treasury';

/** A decision is only acted on while the snapshot behind it is younger than this. */
export const SNAPSHOT_MAX_AGE_MS = 2_000;
/** The same skip for the same wallet is written at most this often. */
const SKIP_ROW_EVERY_MS = 10 * MINUTE;
/** How long a wallet's ledger read is reused. */
const LEDGER_CACHE_MS = 30_000;
/** Dry-run sends nothing, so the account never recovers: do not log the same rescue every poll. */
const DRY_RUN_COOLDOWN_MS = 30 * MINUTE;
const WATCH_RECHECK_MS = 10 * MINUTE;

export type RescueAction = 'none' | 'skip' | 'sent' | 'would-send' | 'pending' | 'failed';

export interface RescueOutcome {
  action: RescueAction;
  /** Why nothing was sent, or `OK`. Also what the wallet page shows. */
  reason: ReasonCode;
  /** True when the account was at or past the trigger. */
  atRisk: boolean;
  rescueId?: number;
  wantedUsd?: number;
  grantedUsd?: number;
  capReason?: CapReason;
}

export const coversAll = (rules: ProtectionConfig): boolean => rules.coveredCoins.includes('*');

export const isCoveredCoin = (rules: ProtectionConfig, coin: string): boolean =>
  coversAll(rules) || rules.coveredCoins.includes(coin);

export function coveredShare(view: AccountView, rules: ProtectionConfig): number {
  return coversAll(rules) ? 1 : coveredNotionalShare(view, rules.coveredCoins);
}

/** A position counts once it has been seen often enough, for long enough, without growing. */
export function isSeasoned(row: PositionRow | undefined, rules: ProtectionConfig, now: number): boolean {
  if (!row) return false;
  return row.seen_count >= rules.seasoningPolls && now - row.last_increase_ts >= rules.seasoningMinutes * MINUTE;
}

/** True when an isolated position's mark sits within the trigger buffer of its liquidation price. */
function isolatedAtRisk(view: AccountView, rules: ProtectionConfig): boolean {
  for (const p of view.isolatedPositions) {
    const szi = num(p.szi);
    const liq = p.liquidationPx === null ? 0 : num(p.liquidationPx);
    if (szi === 0 || liq <= 0) continue;
    const mark = Math.abs(num(p.positionValue)) / Math.abs(szi);
    if (mark > 0 && Math.abs(mark - liq) / mark <= rules.triggerBufferPct / 100) return true;
  }
  return false;
}

/**
 * Decides, on one fresh snapshot, whether a wallet gets a top-up and how
 * much. Every check that can say no runs before any money is sized, and
 * every "no" for an account that was at risk is written to `rescues` so the
 * holder can see why.
 */
export class RescueEngine {
  private readonly ledgerCache = new Map<string, { at: number; since: number; updates: HlLedgerUpdate[] }>();
  private readonly watchChecked = new Map<string, number>();
  private readonly ctx: Ctx;
  private readonly sender: Sender;
  private readonly treasury: Treasury;

  constructor(ctx: Ctx, sender: Sender, treasury: Treasury) {
    this.ctx = ctx;
    this.sender = sender;
    this.treasury = treasury;
  }

  private async ledgerSince(address: string, since: number): Promise<HlLedgerUpdate[]> {
    const now = this.ctx.clock.now();
    const hit = this.ledgerCache.get(address);
    if (hit && now - hit.at < LEDGER_CACHE_MS && hit.since <= since) return hit.updates;
    const updates = await this.ctx.exchange.ledgerUpdates(address, since, undefined, { lane: 'critical' });
    this.ledgerCache.set(address, { at: now, since, updates });
    if (this.ledgerCache.size > 2_000) {
      for (const [k, v] of this.ledgerCache) if (now - v.at > LEDGER_CACHE_MS) this.ledgerCache.delete(k);
    }
    return updates;
  }

  /** When this wallet was last rescued inside the post-rescue watch window, if at all. */
  private lastRescueInWatch(address: string, now: number): number | null {
    const row = this.ctx.db.get<{ ts: number | null }>(
      `SELECT MIN(COALESCE(ts_confirmed, ts_created)) AS ts FROM sends
       WHERE kind = 'rescue' AND destination = ? AND status IN ('confirmed', 'dry') AND ts_created > ?`,
      address,
      now - this.ctx.rules.postRescueWatchHours * HOUR,
    );
    return row?.ts ?? null;
  }

  private suspend(address: string, now: number, outflowUsd: number): void {
    const { db, rules, log } = this.ctx;
    const until = now + rules.suspensionDays * DAY;
    db.run("UPDATE wallets SET suspended_until = ?, reason_code = 'SUSPENDED' WHERE address = ?", until, address);
    log.warn('coverage suspended: collateral withdrawn after a rescue', { address, outflowUsd, until });
  }

  private recordSkip(snap: WalletSnapshot, cov: WalletCoverage, reason: ReasonCode, sizing?: { wantedUsd: number }): number | null {
    const { db, clock, rules } = this.ctx;
    const now = clock.now();
    const last = db.get<{ ts: number; skip_reason: string | null }>(
      "SELECT ts, skip_reason FROM rescues WHERE address = ? AND status = 'skipped' ORDER BY id DESC LIMIT 1",
      snap.address,
    );
    if (last && last.skip_reason === reason && now - last.ts < SKIP_ROW_EVERY_MS) return null;
    return this.insertRow(snap, cov, {
      status: 'skipped',
      skipReason: reason,
      wantedUsd: sizing?.wantedUsd ?? 0,
      grantedUsd: 0,
      capReason: 'none',
      rules,
    });
  }

  private insertRow(
    snap: WalletSnapshot,
    cov: WalletCoverage,
    row: {
      status: 'pending' | 'skipped';
      skipReason: ReasonCode | null;
      wantedUsd: number;
      grantedUsd: number;
      capReason: CapReason;
      rules: ProtectionConfig;
    },
  ): number {
    const { db, clock } = this.ctx;
    const coin =
      largestCross(snap.view, (c) => isCoveredCoin(row.rules, c))?.coin ??
      largestCross(snap.view)?.coin ??
      snap.view.isolatedPositions[0]?.coin ??
      null;
    const finite = (n: number, fallback: number): number => (Number.isFinite(n) ? n : fallback);
    return db.run(
      `INSERT INTO rescues (address, ts, tier, coin, av, mm, ntl, ratio, buffer, wanted, granted, cap_reason, status, skip_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      snap.address,
      clock.now(),
      cov.coverage.tier?.id ?? null,
      coin,
      toMicro(snap.cross.accountValue),
      toMicro(snap.cross.maintenanceMargin),
      toMicro(snap.cross.notional),
      finite(snap.ratio, 99),
      finite(snap.buffer, 0),
      toMicro(row.wantedUsd),
      toMicro(row.grantedUsd),
      row.capReason,
      row.status,
      row.skipReason,
    ).lastId;
  }

  /** What stands between this wallet and a payout while it is healthy. For the wallet page. */
  private standingReason(snap: WalletSnapshot, cov: WalletCoverage, wallet: WalletRow | undefined, now: number): ReasonCode {
    const { db, rules } = this.ctx;
    if (wallet?.suspended_until && wallet.suspended_until > now) return 'SUSPENDED';
    if (!cov.coverage.tier) return cov.coverage.reason;
    if (coveredShare(snap.view, rules) < rules.minCoveredNotionalShare) return 'UNCOVERED_MARKETS';
    const largest = largestCross(snap.view);
    if (largest) {
      const row = db.get<PositionRow>('SELECT * FROM positions WHERE address = ? AND coin = ?', snap.address, largest.coin);
      if (!isSeasoned(row, rules, now)) return 'UNSEASONED';
      const allowed = cov.coverage.rescuesPerPosition;
      if (allowed !== null && row && rescuesUsedSince(db, snap.address, row.first_seen_ts) >= allowed) return 'RESCUE_LIMIT';
    }
    if (cov.remainingUsd < rules.minTopUpUsd) return 'NO_BUDGET';
    if (fromMicro(poolBalance(db, 'protection')) < rules.minTopUpUsd) return 'POOL_EMPTY';
    return 'OK';
  }

  async evaluate(snap: WalletSnapshot, cov: WalletCoverage, wallet: WalletRow | undefined): Promise<RescueOutcome> {
    const { db, clock, rules, mids, signer, log } = this.ctx;
    const address = snap.address;
    const view = snap.view;

    if (!snap.supported) return { action: 'none', reason: 'UNSUPPORTED_ACCOUNT_MODE', atRisk: false };

    if (view.crossPositions.length === 0) {
      if (view.isolatedPositions.length === 0) {
        return { action: 'none', reason: this.standingReason(snap, cov, wallet, clock.now()), atRisk: false };
      }
      // A top-up lands in the cross account and cannot reach isolated margin.
      if (isolatedAtRisk(view, rules) && cov.coverage.tier) {
        const id = this.recordSkip(snap, cov, 'ISOLATED_ONLY');
        return { action: 'skip', reason: 'ISOLATED_ONLY', atRisk: true, rescueId: id ?? undefined };
      }
      return { action: 'none', reason: 'ISOLATED_ONLY', atRisk: false };
    }

    if (!needsRescue(snap.cross, rules)) {
      return { action: 'none', reason: this.standingReason(snap, cov, wallet, clock.now()), atRisk: false };
    }

    /* ---- the account is at the trigger: from here every exit is recorded ---- */
    const skip = (reason: ReasonCode, sizing?: { wantedUsd: number }): RescueOutcome => {
      const id = this.recordSkip(snap, cov, reason, sizing);
      log.info('rescue skipped', { address, reason, ratio: Number(snap.ratio.toFixed(4)) });
      return { action: 'skip', reason, atRisk: true, rescueId: id ?? undefined, wantedUsd: sizing?.wantedUsd };
    };

    let now = clock.now();
    if (this.ctx.isKilled()) return skip('PAUSED');
    if (isPaused(db)) return skip('PAUSED');
    if (mids.isStale(now)) return skip('STALE_DATA');
    if (now - snap.fetchedAt >= SNAPSHOT_MAX_AGE_MS) return skip('STALE_DATA');
    if (wallet?.suspended_until && wallet.suspended_until > now) return skip('SUSPENDED');
    if (!cov.coverage.tier) return skip(cov.coverage.reason === 'OK' ? 'NOT_HOLDER' : cov.coverage.reason);
    if (coveredShare(view, rules) < rules.minCoveredNotionalShare) return skip('UNCOVERED_MARKETS');

    const largest = largestCross(view);
    const posRow = largest
      ? db.get<PositionRow>('SELECT * FROM positions WHERE address = ? AND coin = ?', address, largest.coin)
      : undefined;
    if (!isSeasoned(posRow, rules, now)) return skip('UNSEASONED');

    // Tiers differ by how many times one position is rescued. Once that is
    // spent the position is left to the refund queue.
    const rescuesAllowed = cov.coverage.rescuesPerPosition;
    const rescuesUsed = posRow ? rescuesUsedSince(db, address, posRow.first_seen_ts) : 0;
    if (rescuesAllowed !== null && rescuesUsed >= rescuesAllowed) {
      return skip('RESCUE_LIMIT', { wantedUsd: topUpWanted(snap.cross, rules) });
    }

    // One transfer at a time per wallet, and never on a picture of the
    // account that predates our own last transfer to it.
    if (hasOpenSend(db, address)) return { action: 'none', reason: 'OK', atRisk: true };
    const lastSend = db.get<{ ts: number | null }>(
      `SELECT MAX(COALESCE(ts_confirmed, ts_created)) AS ts FROM sends
       WHERE kind = 'rescue' AND destination = ? AND status IN ('confirmed', 'dry', 'rejected')`,
      address,
    )?.ts;
    if (lastSend != null) {
      if (snap.fetchedAt <= lastSend) return { action: 'none', reason: 'OK', atRisk: true };
      if (signer.dryRun && now - lastSend < DRY_RUN_COOLDOWN_MS) return { action: 'none', reason: 'OK', atRisk: true };
    }

    // Collateral the wallet took out itself is not the pool's to replace, and
    // taking it out after a rescue ends coverage for a while.
    const mode: AccountMode = snap.mode;
    const lookbackFrom = now - rules.outflowLookbackHours * HOUR;
    const watchFrom = this.lastRescueInWatch(address, now);
    let updates: HlLedgerUpdate[];
    try {
      updates = await this.ledgerSince(address, Math.min(lookbackFrom, watchFrom ?? lookbackFrom));
    } catch (e) {
      log.warn('could not read the wallet ledger', { address, error: errMsg(e) });
      return skip('STALE_DATA');
    }
    if (watchFrom !== null) {
      const after = sumSelfOutflowUsd(updates, address, mode, watchFrom + 1);
      if (after > 0) {
        this.suspend(address, clock.now(), after);
        return skip('SUSPENDED');
      }
    }
    const recentOutflowUsd = sumSelfOutflowUsd(updates, address, mode, lookbackFrom);

    now = clock.now();
    const protection = poolBalance(db, 'protection');
    const spentToday = poolSpentSince(db, 'protection', startOfUtcDay(now));
    const float = Math.min(this.treasury.floatAvailableMicro(now), this.sender.limitsRemainingMicro(address, now));
    const decision = sizeRescue(
      {
        snapshot: snap.cross,
        remainingBudgetUsd: cov.remainingUsd,
        poolAvailableUsd: fromMicro(protection),
        dailyRemainingUsd: fromMicro(dailyRemainingMicro(protection, spentToday, rules.dailyPoolSpendCapPct)),
        floatAvailableUsd: fromMicro(float),
        recentOutflowUsd,
        rescuesUsed,
        rescuesAllowed,
      },
      rules,
    );
    if (decision.skip === 'OK') return { action: 'none', reason: 'OK', atRisk: false };
    if (decision.skip) return skip(decision.skip, { wantedUsd: decision.wantedUsd });

    if (clock.now() - snap.fetchedAt >= SNAPSHOT_MAX_AGE_MS) return skip('STALE_DATA', { wantedUsd: decision.wantedUsd });

    const rescueId = this.insertRow(snap, cov, {
      status: 'pending',
      skipReason: null,
      wantedUsd: decision.wantedUsd,
      grantedUsd: decision.grantedUsd,
      capReason: decision.capReason,
      rules,
    });
    const base = {
      atRisk: true,
      rescueId,
      wantedUsd: decision.wantedUsd,
      grantedUsd: decision.grantedUsd,
      capReason: decision.capReason,
    };
    const result = await this.sender.send({
      kind: 'rescue',
      refId: rescueId,
      destination: address,
      amountMicro: toMicro(decision.grantedUsd),
      deadline: snap.fetchedAt + SNAPSHOT_MAX_AGE_MS,
    });

    switch (result.status) {
      case 'confirmed':
        log.info('rescue sent', { address, usd: decision.grantedUsd, cap: decision.capReason });
        return { ...base, action: 'sent', reason: 'OK' };
      case 'dry':
        return { ...base, action: 'would-send', reason: 'OK' };
      case 'unknown':
        return { ...base, action: 'pending', reason: 'OK' };
      case 'rejected':
        return { ...base, action: 'failed', reason: 'OK' };
      case 'refused': {
        const reason: ReasonCode =
          result.code === 'LIMIT' ? 'DAILY_CAP' : result.code === 'BUSY' || result.code === 'INVALID' ? 'STALE_DATA' : result.code;
        db.run("UPDATE rescues SET status = 'skipped', skip_reason = ? WHERE id = ?", reason, rescueId);
        return { ...base, action: 'skip', reason, grantedUsd: 0 };
      }
    }
  }

  /**
   * Looks at wallets rescued inside the watch window and suspends any that
   * have pulled collateral out since. Each wallet is read at most every ten
   * minutes, in the low-priority lane.
   */
  async postRescueWatch(): Promise<number> {
    const { db, clock, rules, exchange, log } = this.ctx;
    const now = clock.now();
    const rows = db.all<{ address: string; since: number }>(
      `SELECT destination AS address, MIN(COALESCE(ts_confirmed, ts_created)) AS since FROM sends
       WHERE kind = 'rescue' AND status IN ('confirmed', 'dry') AND ts_created > ?
       GROUP BY destination`,
      now - rules.postRescueWatchHours * HOUR,
    );
    let suspended = 0;
    for (const r of rows) {
      const wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', r.address);
      if (wallet?.suspended_until && wallet.suspended_until > now) continue;
      if (now - (this.watchChecked.get(r.address) ?? 0) < WATCH_RECHECK_MS) continue;
      this.watchChecked.set(r.address, now);
      try {
        const updates = await exchange.ledgerUpdates(r.address, r.since, undefined, { lane: 'ledger' });
        const out = sumSelfOutflowUsd(updates, r.address, storedMode(wallet?.account_mode), r.since + 1);
        if (out > 0) {
          this.suspend(r.address, clock.now(), out);
          suspended++;
        }
      } catch (e) {
        log.warn('post-rescue watch could not read a ledger', { address: r.address, error: errMsg(e) });
      }
    }
    return suspended;
  }
}
