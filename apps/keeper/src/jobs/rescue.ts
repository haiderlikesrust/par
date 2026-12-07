import {
  coinOf,
  coveredCrossShare,
  dailyRemainingMicro,
  fromMicro,
  marginRatio,
  needsRescue,
  priceBuffer,
  restorableBuffer,
  sizeRescue,
  toMicro,
  topUpWanted,
  type CapReason,
  type CrossSnapshot,
  type ProtectionConfig,
  type ReasonCode,
} from '@app/shared';
import { largestCross, type AccountSnapshot } from '../core/account';
import type { Ctx } from '../core/context';
import { rescuesUsedSince, type WalletCoverage } from '../core/coverage';
import { isPaused, poolBalance, poolSpentSince, rescueBusy, rescueHold, type PositionRow, type WalletRow } from '../db';
import type { VenuePosition } from '../ports';
import { DAY, HOUR, MINUTE, errMsg, startOfUtcDay } from '../util';
import type { Sender } from './sender';
import type { Treasury } from './treasury';

/** A decision is only acted on while the read behind it is younger than this, counted from our own request. */
export const SNAPSHOT_MAX_AGE_MS = 2_000;
/**
 * The venue serves an account from a cache for a few seconds, and says when
 * it produced the answer. One it produced this long before we even asked is
 * a picture of the past: nothing is sent on it, and the account is read again
 * once the cache has run out.
 */
export const ANSWER_MAX_AGE_MS = 3_000;
/** The same skip for the same wallet is written at most this often. */
const SKIP_ROW_EVERY_MS = 10 * MINUTE;
/** How long a wallet's list of withdrawals is reused. */
const WITHDRAWALS_CACHE_MS = 30_000;
/** Dry-run sends nothing, so the account never recovers: do not log the same rescue at every read. */
const DRY_RUN_COOLDOWN_MS = 30 * MINUTE;
const WATCH_RECHECK_MS = 10 * MINUTE;
/** How long the list of wallets inside a post-rescue watch window is reused. */
const WATCH_LIST_MS = 15_000;

export type RescueAction = 'none' | 'skip' | 'sent' | 'would-send' | 'pending' | 'failed';

export interface RescueOutcome {
  action: RescueAction;
  /** Why nothing was sent, or `OK`. Also what the wallet page shows. */
  reason: ReasonCode;
  /** True when the account was at or past the trigger and a rescue could have reached it. */
  atRisk: boolean;
  rescueId?: number;
  wantedUsd?: number;
  grantedUsd?: number;
  capReason?: CapReason;
}

/** What is known of an account's shape: enough to say what stands between it and a rescue. */
export interface AccountShape {
  address: string;
  /** False when the venue has no account for the wallet; null when that is not known. */
  exists: boolean | null;
  crossPositions: VenuePosition[];
  isolatedPositions: VenuePosition[];
  /** The cross account's margins. Its account value is not used here. Null when a market's rules are not known. */
  cross: CrossSnapshot | null;
}

export const coversAll = (rules: ProtectionConfig): boolean => rules.coveredCoins.includes('*');

/** Whether a market is covered, by its coin: `PERP_BTC_USDC` is covered when `BTC` is. */
export const isCoveredCoin = (rules: ProtectionConfig, coin: string): boolean => coversAll(rules) || rules.coveredCoins.includes(coin);

export const isCoveredSymbol = (rules: ProtectionConfig, symbol: string): boolean => isCoveredCoin(rules, coinOf(symbol));

/** A position counts once it has been seen often enough, for long enough, without growing. */
export function isSeasoned(row: PositionRow | undefined, rules: ProtectionConfig, now: number): boolean {
  if (!row) return false;
  return row.seen_count >= rules.seasoningPolls && now - row.last_increase_ts >= rules.seasoningMinutes * MINUTE;
}

/**
 * True when the account's own margin rules leave a top-up too little room to
 * be worth sending: the account is "refund only". This is a standing fact of
 * its leverage settings, not an emergency.
 */
export function hasNoRoom(cross: CrossSnapshot, rules: ProtectionConfig): boolean {
  return rules.minRestoredBufferPct > 0 && cross.notional > 0 && restorableBuffer(cross) < rules.minRestoredBufferPct / 100;
}

/** True when an isolated position's mark sits within the trigger buffer of its liquidation price. */
function isolatedAtRisk(positions: VenuePosition[], rules: ProtectionConfig): boolean {
  for (const p of positions) {
    if (p.qty === 0 || p.liqPx === null || p.liqPx <= 0 || !(p.markPx > 0)) continue;
    if (Math.abs(p.markPx - p.liqPx) / p.markPx <= rules.triggerBufferPct / 100) return true;
  }
  return false;
}

type SuspensionCause = { why: 'withdrawal'; usd: number } | { why: 'leverage'; symbol: string; from: number; to: number };

/**
 * Decides, on one fresh read of an account, whether a wallet gets a top-up
 * and how much. Every check that can say no runs before any money is sized,
 * and every "no" for an account that was at the trigger and could have been
 * rescued is written to `rescues` so the holder can see why.
 */
export class RescueEngine {
  private readonly withdrawalsCache = new Map<string, { at: number; since: number; rows: { time: number; micro: number }[] }>();
  private readonly watchChecked = new Map<string, number>();
  private watchList: { at: number; addresses: Set<string> } = { at: Number.NEGATIVE_INFINITY, addresses: new Set() };
  private readonly ctx: Ctx;
  private readonly sender: Sender;
  private readonly treasury: Treasury;

  constructor(ctx: Ctx, sender: Sender, treasury: Treasury) {
    this.ctx = ctx;
    this.sender = sender;
    this.treasury = treasury;
  }

  /** USDC the venue paid out to the wallet since `since`: its withdrawals, read from the chain. */
  private async withdrawalsSince(address: string, since: number): Promise<{ time: number; micro: number }[]> {
    const now = this.ctx.clock.now();
    const hit = this.withdrawalsCache.get(address);
    if (hit && now - hit.at < WITHDRAWALS_CACHE_MS && hit.since <= since) return hit.rows;
    const rows = await this.ctx.settlement.venueWithdrawals(address, since);
    this.withdrawalsCache.set(address, { at: now, since, rows });
    if (this.withdrawalsCache.size > 2_000) {
      for (const [k, v] of this.withdrawalsCache) if (now - v.at > WITHDRAWALS_CACHE_MS) this.withdrawalsCache.delete(k);
    }
    return rows;
  }

  /** When this wallet was first rescued inside the post-rescue watch window, if at all. */
  private firstRescueInWatch(address: string, now: number): number | null {
    const row = this.ctx.db.get<{ ts: number | null }>(
      `SELECT MIN(COALESCE(ts_confirmed, ts_created)) AS ts FROM sends
       WHERE kind = 'rescue' AND destination = ? AND status IN ('confirmed', 'dry') AND ts_created > ?`,
      address,
      now - this.ctx.rules.postRescueWatchHours * HOUR,
    );
    return row?.ts ?? null;
  }

  private suspend(address: string, now: number, cause: SuspensionCause): void {
    const { db, rules, log } = this.ctx;
    const until = now + rules.suspensionDays * DAY;
    db.run('INSERT OR IGNORE INTO wallets (address) VALUES (?)', address);
    db.run("UPDATE wallets SET suspended_until = ?, reason_code = 'SUSPENDED' WHERE address = ?", until, address);
    if (cause.why === 'withdrawal') {
      log.warn('cover suspended: collateral withdrawn after a rescue', { address, outflowUsd: cause.usd, until });
    } else {
      log.warn('cover suspended: leverage setting raised after a rescue', { address, symbol: cause.symbol, from: cause.from, to: cause.to, until });
    }
  }

  private recordSkip(snap: AccountSnapshot, cov: WalletCoverage, reason: ReasonCode, sizing?: { wantedUsd: number }): number | null {
    const { db, clock } = this.ctx;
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
    });
  }

  private insertRow(
    snap: AccountSnapshot,
    cov: WalletCoverage,
    row: { status: 'pending' | 'skipped'; skipReason: ReasonCode | null; wantedUsd: number; grantedUsd: number; capReason: CapReason },
  ): number {
    const { db, clock, rules } = this.ctx;
    const shown =
      largestCross(snap.crossPositions, (p) => isCoveredSymbol(rules, p.symbol)) ?? largestCross(snap.crossPositions) ?? snap.isolatedPositions[0];
    const cross = snap.cross ?? { accountValue: 0, maintenanceMargin: 0, initialMargin: 0, notional: 0 };
    const finite = (n: number, fallback: number): number => (Number.isFinite(n) ? n : fallback);
    // What the leverage settings were when the top-up was decided: raising one afterwards frees it.
    const leverage = row.status === 'pending' ? JSON.stringify(Object.fromEntries(snap.crossPositions.map((p) => [p.symbol, p.leverage]))) : null;
    return db.run(
      `INSERT INTO rescues (address, ts, tier, coin, av, mm, ntl, ratio, buffer, wanted, granted, cap_reason, status, skip_reason, leverage)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      snap.address,
      clock.now(),
      cov.coverage.tier?.id ?? null,
      shown ? coinOf(shown.symbol) : null,
      toMicro(cross.accountValue),
      toMicro(cross.maintenanceMargin),
      toMicro(cross.notional),
      finite(marginRatio(cross), 99),
      finite(priceBuffer(cross), 0),
      toMicro(row.wantedUsd),
      toMicro(row.grantedUsd),
      row.capReason,
      row.status,
      row.skipReason,
      leverage,
    ).lastId;
  }

  private positionRow(address: string, symbol: string): PositionRow | undefined {
    return this.ctx.db.get<PositionRow>('SELECT * FROM positions WHERE address = ? AND symbol = ?', address, symbol);
  }

  /**
   * What stands between this wallet and a rescue while its account is not at
   * the trigger. It is what the wallet page shows, and it needs only the
   * shape of the account, so a scan can answer it as well as a read can.
   */
  standingReason(
    shape: AccountShape,
    cov: WalletCoverage,
    wallet: Pick<WalletRow, 'suspended_until'> | undefined,
    now: number,
    /** The protection pool, when the caller already has it (the scan asks for every wallet in turn). */
    poolUsd?: number,
  ): ReasonCode {
    const { db, rules } = this.ctx;
    if (wallet?.suspended_until && wallet.suspended_until > now) return 'SUSPENDED';
    if (!cov.coverage.tier) return cov.coverage.reason === 'OK' ? 'NOT_HOLDER' : cov.coverage.reason;
    if (shape.exists === false) return 'NO_ACCOUNT';
    if (shape.crossPositions.length === 0) {
      // A top-up lands in the cross account and cannot reach isolated margin.
      if (shape.isolatedPositions.length > 0) return 'ISOLATED_ONLY';
    } else {
      if (!shape.cross) return 'STALE_DATA';
      if (hasNoRoom(shape.cross, rules)) return 'NO_ROOM';
      if (coveredCrossShare(shape.crossPositions, rules.coveredCoins) < rules.minCoveredNotionalShare) return 'UNCOVERED_MARKETS';
      const largest = largestCross(shape.crossPositions);
      if (largest) {
        const row = this.positionRow(shape.address, largest.symbol);
        if (!isSeasoned(row, rules, now)) return 'UNSEASONED';
        const allowed = cov.coverage.rescuesPerPosition;
        if (allowed !== null && row && rescuesUsedSince(db, shape.address, row.first_seen_ts) >= allowed) return 'RESCUE_LIMIT';
      }
    }
    if (cov.remainingUsd < rules.minTopUpUsd) return 'NO_BUDGET';
    if ((poolUsd ?? fromMicro(poolBalance(db, 'protection'))) < rules.minTopUpUsd) return 'POOL_EMPTY';
    return 'OK';
  }

  async evaluate(snap: AccountSnapshot, cov: WalletCoverage, wallet: WalletRow | undefined): Promise<RescueOutcome> {
    const { db, clock, rules, marks, signer, log } = this.ctx;
    const address = snap.address;
    const standing = (): RescueOutcome => ({ action: 'none', reason: this.standingReason(snap, cov, wallet, clock.now()), atRisk: false });

    // No trading account under our broker: there is nowhere to send a top-up.
    if (!snap.exists) return standing();

    if (snap.crossPositions.length === 0) {
      if (snap.isolatedPositions.length > 0 && cov.coverage.tier && isolatedAtRisk(snap.isolatedPositions, rules)) {
        const id = this.recordSkip(snap, cov, 'ISOLATED_ONLY');
        return { action: 'skip', reason: 'ISOLATED_ONLY', atRisk: true, rescueId: id ?? undefined };
      }
      return standing();
    }

    // A market whose rules are not known cannot be sized, and a guess would size real money.
    const cross = snap.cross;
    if (!cross) return standing();

    // Refund only: the leverage settings leave a top-up no room worth restoring. That is so for as
    // long as the position is open, so it is a standing state and nothing is written for it. If
    // the holder lowers the setting, the next read finds room and cover by rescue starts by itself.
    if (hasNoRoom(cross, rules)) return standing();

    if (!needsRescue(cross, rules)) return standing();

    /* ---- the account is at the trigger: from here every exit is recorded ---- */
    const ratio = marginRatio(cross);
    const skip = (reason: ReasonCode, sizing?: { wantedUsd: number }): RescueOutcome => {
      const id = this.recordSkip(snap, cov, reason, sizing);
      log.info('rescue skipped', { address, reason, ratio: Number.isFinite(ratio) ? Number(ratio.toFixed(4)) : null });
      return { action: 'skip', reason, atRisk: true, rescueId: id ?? undefined, wantedUsd: sizing?.wantedUsd };
    };

    let now = clock.now();
    if (this.ctx.isKilled()) return skip('PAUSED');
    if (isPaused(db)) return skip('PAUSED');
    // A rescue that landed and was never credited at the venue has put rescues on hold (see the sender).
    if (rescueHold(db).held) return skip('PAUSED');
    if (marks.isStale(now)) return skip('STALE_DATA');
    if (now - snap.fetchedAt >= SNAPSHOT_MAX_AGE_MS) return skip('STALE_DATA');
    if (snap.fetchedAt - snap.venueTime > ANSWER_MAX_AGE_MS) return skip('STALE_DATA');
    if (wallet?.suspended_until && wallet.suspended_until > now) return skip('SUSPENDED');
    if (!cov.coverage.tier) return skip(cov.coverage.reason === 'OK' ? 'NOT_HOLDER' : cov.coverage.reason);
    if (coveredCrossShare(snap.crossPositions, rules.coveredCoins) < rules.minCoveredNotionalShare) return skip('UNCOVERED_MARKETS');

    const largest = largestCross(snap.crossPositions);
    const posRow = largest ? this.positionRow(address, largest.symbol) : undefined;
    // The sighting record is the scan's. A position this read shows larger than, or on the other
    // side of, what the scan last saw has grown since, and a position is only as old as its newest size.
    const grown = !!largest && !!posRow && (Math.sign(largest.qty) !== Math.sign(posRow.qty) || Math.abs(largest.qty) > Math.abs(posRow.qty) * (1 + 1e-9));
    if (grown || !isSeasoned(posRow, rules, now)) return skip('UNSEASONED');

    // One transfer at a time per wallet, and never on a picture of the
    // account that predates our own last transfer to it. A top-up takes about
    // half a minute to show at the venue, and until it does the account still
    // reads as being at the trigger. That is the top-up on its way, not a
    // rescue refused: nothing is sent, and nothing is written, whether or not
    // that top-up was the last one the position is allowed.
    if (rescueBusy(db, address)) return { action: 'none', reason: 'OK', atRisk: true };
    const lastSend = db.get<{ ts: number | null }>(
      `SELECT MAX(COALESCE(credited_at, ts_confirmed, ts_created)) AS ts FROM sends
       WHERE kind = 'rescue' AND destination = ? AND status IN ('confirmed', 'dry', 'rejected')`,
      address,
    )?.ts;
    if (lastSend != null && Math.min(snap.fetchedAt, snap.venueTime) <= lastSend) return { action: 'none', reason: 'OK', atRisk: true };

    // Tiers differ by how many times one position is rescued. Once that is
    // spent the position is left to the refund queue.
    const rescuesAllowed = cov.coverage.rescuesPerPosition;
    const rescuesUsed = posRow ? rescuesUsedSince(db, address, posRow.first_seen_ts) : 0;
    if (rescuesAllowed !== null && rescuesUsed >= rescuesAllowed) {
      return skip('RESCUE_LIMIT', { wantedUsd: topUpWanted(cross, rules) });
    }

    if (lastSend != null && signer.dryRun && now - lastSend < DRY_RUN_COOLDOWN_MS) return { action: 'none', reason: 'OK', atRisk: true };

    // Collateral the wallet took out itself is not the pool's to replace, and
    // taking it out after a rescue ends cover for a while.
    const lookbackFrom = now - rules.outflowLookbackHours * HOUR;
    const watchFrom = this.firstRescueInWatch(address, now);
    let withdrawals: { time: number; micro: number }[];
    try {
      withdrawals = await this.withdrawalsSince(address, Math.min(lookbackFrom, watchFrom ?? lookbackFrom));
    } catch (e) {
      log.warn("could not read the wallet's withdrawals from the venue", { address, error: errMsg(e) });
      return skip('STALE_DATA');
    }
    const sumSince = (since: number): number => withdrawals.reduce((s, x) => (x.time >= since ? s + x.micro : s), 0);
    if (watchFrom !== null) {
      const after = sumSince(watchFrom + 1);
      if (after > 0) {
        this.suspend(address, clock.now(), { why: 'withdrawal', usd: fromMicro(after) });
        return skip('SUSPENDED');
      }
    }
    const recentOutflowUsd = fromMicro(sumSince(lookbackFrom));

    now = clock.now();
    const protection = poolBalance(db, 'protection');
    const spentToday = poolSpentSince(db, 'protection', startOfUtcDay(now));
    const decision = sizeRescue(
      {
        snapshot: cross,
        remainingBudgetUsd: cov.remainingUsd,
        poolAvailableUsd: fromMicro(protection),
        dailyRemainingUsd: fromMicro(dailyRemainingMicro(protection, spentToday, rules.dailyPoolSpendCapPct)),
        floatAvailableUsd: fromMicro(this.treasury.floatAvailableMicro(now)),
        // Kept apart from the float: a wallet that has had its most for a day is told so, not that the pool is empty.
        limitRemainingUsd: fromMicro(this.sender.limitsRemainingMicro(address, now)),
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
    // A wallet that has just been topped up is watched from now, not from the next refresh of the list.
    this.watchList.at = Number.NEGATIVE_INFINITY;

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

  /** Wallets with a rescue inside the watch window. Reused for a few seconds: the scan asks for every wallet it sees. */
  private inWatch(address: string, now: number): boolean {
    if (now - this.watchList.at >= WATCH_LIST_MS) {
      const rows = this.ctx.db.all<{ address: string }>(
        "SELECT DISTINCT address FROM rescues WHERE status IN ('sent', 'would-send') AND leverage IS NOT NULL AND ts > ?",
        now - this.ctx.rules.postRescueWatchHours * HOUR,
      );
      this.watchList = { at: now, addresses: new Set(rows.map((r) => r.address)) };
    }
    return this.watchList.addresses.has(address);
  }

  /**
   * Called with every scan, for every wallet in it. Inside the watch window
   * of a rescue, a cross position whose leverage setting is higher than it
   * was when the top-up was decided has had its required margin lowered, and
   * that frees the top-up to be withdrawn or traded with: it is taking the
   * money out by another door, and suspends cover the same way a withdrawal
   * does. Returns true when it suspended the wallet.
   */
  leverageRaised(address: string, positions: VenuePosition[], now = this.ctx.clock.now()): boolean {
    const { db, rules } = this.ctx;
    if (!this.inWatch(address, now)) return false;
    const wallet = db.get<{ suspended_until: number | null }>('SELECT suspended_until FROM wallets WHERE address = ?', address);
    if (wallet?.suspended_until && wallet.suspended_until > now) return false;
    const rows = db.all<{ leverage: string | null }>(
      "SELECT leverage FROM rescues WHERE address = ? AND status IN ('sent', 'would-send') AND leverage IS NOT NULL AND ts > ?",
      address,
      now - rules.postRescueWatchHours * HOUR,
    );
    // The lowest setting on record per market: a raise over any rescue's setting frees that rescue's money.
    const onRecord = new Map<string, number>();
    for (const r of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(r.leverage ?? '{}');
      } catch {
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null) continue;
      for (const [symbol, value] of Object.entries(parsed)) {
        if (typeof value !== 'number' || !(value > 0)) continue;
        const known = onRecord.get(symbol);
        if (known === undefined || value < known) onRecord.set(symbol, value);
      }
    }
    for (const p of positions) {
      if (p.margin !== 'cross' || p.qty === 0) continue;
      const was = onRecord.get(p.symbol);
      if (was !== undefined && p.leverage > was * (1 + 1e-9)) {
        this.suspend(address, now, { why: 'leverage', symbol: p.symbol, from: was, to: p.leverage });
        return true;
      }
    }
    return false;
  }

  /**
   * Looks at wallets rescued inside the watch window and suspends any that
   * have withdrawn from the venue since. Each wallet's withdrawals are read
   * from the chain at most every ten minutes. (A raised leverage setting is
   * caught by the scan, see `leverageRaised`.)
   */
  async postRescueWatch(): Promise<number> {
    const { db, clock, rules, settlement, log } = this.ctx;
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
      if (now - (this.watchChecked.get(r.address) ?? Number.NEGATIVE_INFINITY) < WATCH_RECHECK_MS) continue;
      this.watchChecked.set(r.address, now);
      try {
        const out = (await settlement.venueWithdrawals(r.address, r.since + 1)).reduce((s, x) => (x.time > r.since ? s + x.micro : s), 0);
        if (out > 0) {
          this.suspend(r.address, clock.now(), { why: 'withdrawal', usd: fromMicro(out) });
          suspended++;
        }
      } catch (e) {
        log.warn("post-rescue watch could not read a wallet's withdrawals", { address: r.address, error: errMsg(e) });
      }
    }
    return suspended;
  }
}
