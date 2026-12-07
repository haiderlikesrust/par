import type { ProtectionConfig, TierDef } from './config';
import { afterTopUp, needsRescue, restorableBuffer, topUpWanted, type CrossSnapshot } from './risk';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Why a wallet is not being paid. Shown to users, so keep them stable. */
export type ReasonCode =
  | 'OK'
  | 'NOT_HOLDER'
  | 'HOLD_TOO_SHORT'
  | 'RESCUE_LIMIT'
  | 'NO_BUDGET'
  | 'POOL_EMPTY'
  | 'DAILY_CAP'
  | 'SELF_INFLICTED'
  | 'TOO_SMALL'
  | 'FUTILE'
  | 'NO_ROOM'
  | 'UNCOVERED_MARKETS'
  | 'UNSEASONED'
  | 'SUSPENDED'
  | 'NO_ACCOUNT'
  | 'ISOLATED_ONLY'
  | 'STALE_DATA'
  | 'NOT_LAUNCHED'
  | 'ALREADY_TOPPED_UP'
  | 'PAUSED';

/* ------------------------------ tier and age ------------------------------ */

export interface BalanceCheckpoint {
  /** Block time, ms. */
  ts: number;
  /** Balance after this transfer, in the token's smallest unit. */
  balance: bigint;
}

/** Tokens needed for a tier, given circulating supply (smallest units). */
export function tierThreshold(tier: TierDef, supply: bigint): bigint {
  // minSupplyPct has at most 6 decimals of precision here.
  const ppm = BigInt(Math.round(tier.minSupplyPct * 1e6));
  return (supply * ppm) / 100_000_000n;
}

/**
 * Start of the current unbroken run with balance at or above `threshold`,
 * or null if the wallet is below it now. Checkpoints must be sorted by time.
 * Any dip below the threshold resets the clock.
 */
export function heldSince(checkpoints: BalanceCheckpoint[], threshold: bigint): number | null {
  let since: number | null = null;
  for (const c of checkpoints) {
    if (c.balance >= threshold) {
      if (since === null) since = c.ts;
    } else {
      since = null;
    }
  }
  return since;
}

/**
 * A tier's dollar budget for one window, before any ramp. Infinity when
 * neither a tier cap nor a bag-value cap is set, which is the default: the
 * pool is then the only budget.
 */
export function tierBudgetUsd(tier: TierDef, bagUsd: number, cfg: ProtectionConfig): number {
  let cap = Number.POSITIVE_INFINITY;
  if (tier.weeklyCapUsd > 0) cap = tier.weeklyCapUsd;
  if (cfg.bagValueCapPct > 0) cap = Math.min(cap, (cfg.bagValueCapPct / 100) * bagUsd);
  return cap;
}

export interface CoverageInput {
  checkpoints: BalanceCheckpoint[];
  /** Circulating supply, smallest units. */
  supply: bigint;
  /** USD value of the wallet's current bag (use an averaged token price). */
  bagUsd: number;
  now: number;
}

export interface Coverage {
  /** Tier the wallet's current balance meets, coverage active or not. */
  balanceTier: TierDef | null;
  /** Tier whose cover applies now (null while warming up or below Bronze). */
  tier: TierDef | null;
  /** When the applying tier's hold began. */
  heldSince: number | null;
  /** When coverage starts, if the wallet is still inside a minimum hold. */
  startsAt: number | null;
  /** 0..1 progress of the budget ramp (1 when no ramp is set). */
  ramp: number;
  /** Dollar budget for the current window. Infinity when no cap is set. */
  budgetUsd: number;
  /** True when no dollar cap applies. */
  unlimited: boolean;
  /** How many times one position may be rescued. null means no limit. */
  rescuesPerPosition: number | null;
  reason: ReasonCode;
}

/** Orders two allowances, treating null as "no limit". */
const moreRescues = (a: number | null, b: number | null): boolean =>
  a === null ? b !== null : b !== null && a > b;

/**
 * A wallet's coverage right now. Each tier it qualifies for is evaluated
 * with its own holding age and the most generous result wins, so moving up
 * a tier never lowers cover already earned at the tier below.
 */
export function coverageFor(input: CoverageInput, cfg: ProtectionConfig): Coverage {
  const none: Coverage = {
    balanceTier: null,
    tier: null,
    heldSince: null,
    startsAt: null,
    ramp: 0,
    budgetUsd: 0,
    unlimited: false,
    rescuesPerPosition: 0,
    reason: 'NOT_HOLDER',
  };
  let best: Coverage = none;
  let earliestStart: number | null = null;
  let balanceTier: TierDef | null = null;

  for (const tier of cfg.tiers) {
    const since = heldSince(input.checkpoints, tierThreshold(tier, input.supply));
    if (since === null) continue;
    balanceTier = tier;

    const heldMs = Math.max(0, input.now - since);
    const startsAt = since + cfg.minHoldHours * HOUR;
    if (heldMs < cfg.minHoldHours * HOUR) {
      if (earliestStart === null || startsAt < earliestStart) earliestStart = startsAt;
      continue;
    }
    const ramp = cfg.rampDays > 0 ? Math.min(1, heldMs / (cfg.rampDays * DAY)) : 1;
    const cap = tierBudgetUsd(tier, input.bagUsd, cfg);
    // A ramp scales a cap; with no cap there is nothing to scale.
    const unlimited = !Number.isFinite(cap);
    const budgetUsd = unlimited ? cap : Math.max(0, cap * ramp);

    const better =
      best.tier === null ||
      budgetUsd > best.budgetUsd ||
      (budgetUsd === best.budgetUsd && !moreRescues(best.rescuesPerPosition, tier.rescuesPerPosition));
    if (better) {
      best = {
        balanceTier: tier,
        tier,
        heldSince: since,
        startsAt: null,
        ramp,
        budgetUsd,
        unlimited,
        rescuesPerPosition: tier.rescuesPerPosition,
        reason: 'OK',
      };
    }
  }

  if (best.tier) return { ...best, balanceTier };
  if (balanceTier) {
    return { ...none, balanceTier, startsAt: earliestStart, reason: 'HOLD_TOO_SHORT' };
  }
  return none;
}

/** What is left of a dollar budget. Infinity stays Infinity. */
export function remainingBudgetUsd(budgetUsd: number, usedInWindowUsd: number): number {
  return Math.max(0, budgetUsd - usedInWindowUsd);
}

/* ------------------------------ rescue sizing ----------------------------- */

export interface RescueInput {
  snapshot: CrossSnapshot;
  /** What is left of the wallet's dollar budget; Infinity when there is no cap. */
  remainingBudgetUsd: number;
  /** Protection pool balance. */
  poolAvailableUsd: number;
  /** What the pool may still spend today. */
  dailyRemainingUsd: number;
  /** Real USDC the payout wallet can send right now. */
  floatAvailableUsd: number;
  /**
   * What the payer's own safety limits still allow this wallet: the most in
   * one payment, and the most to one wallet in a day. Left out, there is none.
   */
  limitRemainingUsd?: number;
  /** Collateral the wallet moved off its cross account inside the lookback. */
  recentOutflowUsd: number;
  /** Rescues this position has already had. */
  rescuesUsed?: number;
  /** Rescues its tier allows per position. null or undefined means no limit. */
  rescuesAllowed?: number | null;
}

/**
 * Which limit trimmed a rescue: the wallet's dollar budget, the pool's
 * balance, its daily allowance, the per-rescue pacing cap, the float, or the
 * payer's own safety limit.
 */
export type CapReason = 'none' | 'budget' | 'pool' | 'daily' | 'pace' | 'float' | 'limit';

export interface RescueDecision {
  /** What a full rescue would take. */
  wantedUsd: number;
  /** What will be sent (0 when skipped). */
  grantedUsd: number;
  capReason: CapReason;
  skip: ReasonCode | null;
}

const floorCents = (usd: number): number => Math.floor(usd * 100 + 1e-9) / 100;

/**
 * Decides how much to send to an at-risk account. Pure: every limit is an
 * input, so the same call can be tested, simulated and audited.
 *
 * The policy is "generously or not at all". A rescue aims for the full
 * target; pacing limits may trim it, but one trimmed below a set share of
 * the full amount (half, by default), or so far that the account would still
 * sit at the trigger, is not sent: that money would buy a few seconds and
 * then be gone.
 */
export function sizeRescue(input: RescueInput, cfg: ProtectionConfig): RescueDecision {
  const wantedUsd = topUpWanted(input.snapshot, cfg);
  const skip = (reason: ReasonCode): RescueDecision => ({
    wantedUsd,
    grantedUsd: 0,
    capReason: 'none',
    skip: reason,
  });

  if (!needsRescue(input.snapshot, cfg)) return skip('OK');

  // At high leverage the margin the positions require sits barely above the
  // margin they are liquidated at. A top-up may not go past the first, so it
  // could only buy a sliver of room and would be needed again at once. Such
  // an account is not rescued at all; its loss goes to the refund queue.
  if (cfg.minRestoredBufferPct > 0 && restorableBuffer(input.snapshot) < cfg.minRestoredBufferPct / 100) {
    return skip('NO_ROOM');
  }
  if (wantedUsd <= 0) return skip('OK');

  // The tier's allowance for this position is spent: it is left to the queue.
  if (input.rescuesAllowed != null && (input.rescuesUsed ?? 0) >= input.rescuesAllowed) {
    return skip('RESCUE_LIMIT');
  }

  // Money the wallet took out itself is not the pool's to replace.
  const afterOutflow = wantedUsd - Math.max(0, input.recentOutflowUsd);
  if (afterOutflow <= 0) return skip('SELF_INFLICTED');

  // Pacing: no single rescue takes more than a set share of the pool.
  const paceUsd = (Math.max(0, input.poolAvailableUsd) * cfg.maxRescuePoolPct) / 100;

  const limits: [CapReason, number][] = [
    ['budget', input.remainingBudgetUsd],
    ['pool', input.poolAvailableUsd],
    ['daily', input.dailyRemainingUsd],
    ['pace', paceUsd],
    ['float', input.floatAvailableUsd],
    ['limit', input.limitRemainingUsd ?? Number.POSITIVE_INFINITY],
  ];
  let granted = afterOutflow;
  let capReason: CapReason = 'none';
  for (const [reason, limit] of limits) {
    const l = Math.max(0, limit);
    if (l < granted) {
      granted = l;
      capReason = reason;
    }
  }
  granted = floorCents(granted);

  if (granted < cfg.minTopUpUsd) {
    if (capReason === 'budget') return skip('NO_BUDGET');
    if (capReason === 'pool' || capReason === 'pace' || capReason === 'float') return skip('POOL_EMPTY');
    // The payer's limit leaves this little only when the wallet has had its most for a day:
    // the pool is not empty, and the wallet is not told that it is.
    if (capReason === 'daily' || capReason === 'limit') return skip('DAILY_CAP');
    return skip('TOO_SMALL');
  }

  // Too little is worse than nothing. A top-up that a limit has cut to less
  // than a set share of what it should be is not sent, and neither is one
  // that would leave the account still at the trigger. This is what keeps a
  // position far larger than the pool from drawing rescue after rescue that
  // each buy it a few seconds.
  if (capReason !== 'none') {
    const leastWorthSending = floorCents((afterOutflow * cfg.minRescueSharePct) / 100);
    if (granted < leastWorthSending || needsRescue(afterTopUp(input.snapshot, granted), cfg)) {
      return skip('FUTILE');
    }
  }

  return { wantedUsd, grantedUsd: granted, capReason, skip: null };
}

/* --------------------------------- refunds -------------------------------- */

/**
 * What a liquidation is owed: the loss, capped by what is left of the
 * wallet's dollar budget if one is set (with no cap, the whole loss).
 */
export function refundOwedUsd(lossUsd: number, remainingBudget: number): number {
  return floorCents(Math.max(0, Math.min(lossUsd, remainingBudget)));
}
