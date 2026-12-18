import type { ProtectionConfig } from './config';

/**
 * Risk maths for a cross-margin account.
 *
 * The exchange liquidates a cross account when its account value falls below
 * its maintenance margin. Everything here is derived from those two numbers,
 * the account's total cross notional, and the initial margin its positions
 * require. How an exchange arrives at the two margins is its own affair: see
 * `venue.ts`.
 */

/** The four numbers that decide a cross account's fate, in USD. */
export interface CrossSnapshot {
  accountValue: number;
  maintenanceMargin: number;
  /**
   * The margin the open positions require to be held. Account value above it
   * can be withdrawn or used to open more size, so a top-up never lifts the
   * account past it.
   */
  initialMargin: number;
  notional: number;
}

/** Maintenance margin over account value. Liquidation is at 1. */
export function marginRatio(s: CrossSnapshot): number {
  if (s.maintenanceMargin <= 0) return 0;
  if (s.accountValue <= 0) return Number.POSITIVE_INFINITY;
  return s.maintenanceMargin / s.accountValue;
}

/**
 * How far price can move against the account before liquidation, as a
 * fraction of notional (0.006 means 0.6%). Infinite with no positions.
 */
export function priceBuffer(s: CrossSnapshot): number {
  if (s.notional <= 0) return Number.POSITIVE_INFINITY;
  return (s.accountValue - s.maintenanceMargin) / s.notional;
}

/**
 * The most room a top-up can restore, as a fraction of notional: the gap
 * between the margin the positions require and the margin at which they are
 * liquidated. It shrinks as leverage rises (at 100× on a market liquidated at
 * 0.6% it is 0.4%), and above it the money would simply be withdrawable.
 * Zero with no positions.
 */
export function restorableBuffer(s: CrossSnapshot): number {
  if (s.notional <= 0) return 0;
  return Math.max(0, (s.initialMargin - s.maintenanceMargin) / s.notional);
}

/** 1 is untouched, 0 is liquidation. For the health meter. */
export function health(s: CrossSnapshot): number {
  const r = marginRatio(s);
  if (!Number.isFinite(r)) return 0;
  return Math.min(1, Math.max(0, 1 - r));
}

/**
 * At high leverage a top-up can restore less room than the trigger itself
 * (0.4% at 100× on a market liquidated at 0.6%). There the rescue waits until
 * this share of that room is left, so that it puts back at least as much room
 * again as the account had when it fired. Sooner, and a position would draw
 * top-up after top-up of a few dollars each.
 */
export const TRIGGER_ROOM_SHARE = 0.5;

/**
 * The room at which a rescue fires, as a fraction of notional, for an
 * account a top-up can restore `restorable` of room to. It is the rule's own
 * figure wherever a top-up can restore twice that or more. Where it cannot,
 * and the rules still send a rescue (`minRestoredBufferPct` is 0), it is half
 * of what can be restored.
 */
export function triggerBufferOf(restorable: number, cfg: ProtectionConfig): number {
  const base = cfg.triggerBufferPct / 100;
  // With a least room in force, every account that is rescued at all can restore more than twice the trigger.
  if (cfg.minRestoredBufferPct > 0 || !(restorable > 0)) return base;
  return Math.min(base, restorable * TRIGGER_ROOM_SHARE);
}

/** The room at which a rescue fires for this account, as a fraction of notional. */
export function triggerBuffer(s: CrossSnapshot, cfg: ProtectionConfig): number {
  return triggerBufferOf(restorableBuffer(s), cfg);
}

export function needsRescue(s: CrossSnapshot, cfg: ProtectionConfig): boolean {
  if (s.notional <= 0 || s.maintenanceMargin <= 0) return false;
  return priceBuffer(s) <= triggerBuffer(s, cfg) || marginRatio(s) >= cfg.triggerRatio;
}

/**
 * USD needed to bring the account back to safety.
 *
 * Restores both the target price buffer and the target ratio, but never
 * lifts account value past the initial margin the positions require:
 * anything above that could be withdrawn or used to open more size.
 */
export function topUpWanted(s: CrossSnapshot, cfg: ProtectionConfig): number {
  if (s.notional <= 0 || s.maintenanceMargin <= 0) return 0;
  const forBuffer = s.maintenanceMargin + (cfg.targetBufferPct / 100) * s.notional;
  const forRatio = s.maintenanceMargin / cfg.targetRatio;
  const ceiling = s.initialMargin;
  const targetValue = Math.min(Math.max(forBuffer, forRatio), ceiling);
  return Math.max(0, targetValue - s.accountValue);
}

export function afterTopUp(s: CrossSnapshot, usd: number): CrossSnapshot {
  return { ...s, accountValue: s.accountValue + usd };
}

/**
 * Where the rescue trigger sits on the health scale (0..1), so the UI can
 * mark it on the meter. The ratio trigger is exact; the buffer trigger
 * depends on the account, so it is passed in when known.
 */
export function triggerHealth(cfg: ProtectionConfig, s?: CrossSnapshot): number {
  let ratioAtTrigger = cfg.triggerRatio;
  if (s && s.notional > 0 && s.maintenanceMargin > 0) {
    // Account value at which the buffer trigger fires.
    const av = s.maintenanceMargin + triggerBuffer(s, cfg) * s.notional;
    ratioAtTrigger = Math.min(ratioAtTrigger, s.maintenanceMargin / av);
  }
  return 1 - ratioAtTrigger;
}

export interface PositionRef {
  coin: string;
  /** Signed size: positive long, negative short. */
  szi: number;
  /** Price when the snapshot was taken. */
  refPx: number;
}

/**
 * Re-estimates a snapshot from live prices between polls. This only decides
 * how soon to poll again; a transfer is always decided on a fresh snapshot
 * from the exchange.
 */
export function estimateSnapshot(
  base: CrossSnapshot,
  positions: PositionRef[],
  mids: Record<string, number | undefined>,
): CrossSnapshot {
  let pnl = 0;
  let ntl0 = 0;
  let ntl1 = 0;
  for (const p of positions) {
    const mid = mids[p.coin];
    const px = mid !== undefined && Number.isFinite(mid) && mid > 0 ? mid : p.refPx;
    pnl += p.szi * (px - p.refPx);
    ntl0 += Math.abs(p.szi) * p.refPx;
    ntl1 += Math.abs(p.szi) * px;
  }
  const scale = ntl0 > 0 ? ntl1 / ntl0 : 1;
  return {
    accountValue: base.accountValue + pnl,
    maintenanceMargin: base.maintenanceMargin * scale,
    initialMargin: base.initialMargin * scale,
    notional: base.notional * scale,
  };
}
