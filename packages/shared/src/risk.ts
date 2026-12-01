import type { ProtectionConfig } from './config';

/**
 * Risk math for a Hyperliquid cross-margin account.
 *
 * Hyperliquid liquidates a cross account when its account value falls below
 * its maintenance margin. Everything here is derived from those two numbers
 * plus the account's total cross notional.
 */

/** The three numbers that decide a cross account's fate, in USD. */
export interface CrossSnapshot {
  accountValue: number;
  maintenanceMargin: number;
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

/** 1 is untouched, 0 is liquidation. For the health meter. */
export function health(s: CrossSnapshot): number {
  const r = marginRatio(s);
  if (!Number.isFinite(r)) return 0;
  return Math.min(1, Math.max(0, 1 - r));
}

export function needsRescue(s: CrossSnapshot, cfg: ProtectionConfig): boolean {
  if (s.notional <= 0 || s.maintenanceMargin <= 0) return false;
  return priceBuffer(s) <= cfg.triggerBufferPct / 100 || marginRatio(s) >= cfg.triggerRatio;
}

/**
 * USD needed to bring the account back to safety.
 *
 * Restores both the target price buffer and the target ratio, but never
 * lifts account value past twice the maintenance margin: that is initial
 * margin at maximum leverage, and anything above it could be withdrawn or
 * used to open more size.
 */
export function topUpWanted(s: CrossSnapshot, cfg: ProtectionConfig): number {
  if (s.notional <= 0 || s.maintenanceMargin <= 0) return 0;
  const forBuffer = s.maintenanceMargin + (cfg.targetBufferPct / 100) * s.notional;
  const forRatio = s.maintenanceMargin / cfg.targetRatio;
  const ceiling = 2 * s.maintenanceMargin;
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
    const av = s.maintenanceMargin + (cfg.triggerBufferPct / 100) * s.notional;
    ratioAtTrigger = Math.min(ratioAtTrigger, s.maintenanceMargin / av);
  }
  return 1 - ratioAtTrigger;
}

export interface PositionRef {
  coin: string;
  /** Signed size: positive long, negative short. */
  szi: number;
  /** Mid price when the snapshot was taken. */
  refPx: number;
}

/**
 * Re-estimates a snapshot from live mid prices between polls. Mids are not
 * mark prices, so this only decides how soon to poll again; a transfer is
 * always decided on a fresh snapshot from the exchange.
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
    notional: base.notional * scale,
  };
}

/* ---------- Hyperliquid response shapes (only the fields we read) ---------- */

export interface HlMarginSummary {
  accountValue: string;
  totalNtlPos: string;
  totalRawUsd: string;
  totalMarginUsed: string;
}

export interface HlPosition {
  coin: string;
  szi: string;
  entryPx: string | null;
  positionValue: string;
  unrealizedPnl: string;
  returnOnEquity: string;
  liquidationPx: string | null;
  marginUsed: string;
  maxLeverage: number;
  leverage: { type: 'cross' | 'isolated'; value: number; rawUsd?: string };
  cumFunding?: { allTime: string; sinceOpen: string; sinceChange: string };
}

export interface HlClearinghouseState {
  marginSummary: HlMarginSummary;
  crossMarginSummary: HlMarginSummary;
  crossMaintenanceMarginUsed: string;
  withdrawable: string;
  assetPositions: { type: string; position: HlPosition }[];
  time?: number;
}

export interface AccountView {
  cross: CrossSnapshot;
  /** Margin locked in isolated positions, which a top-up cannot reach. */
  isolatedMargin: number;
  totalAccountValue: number;
  withdrawable: number;
  crossPositions: HlPosition[];
  isolatedPositions: HlPosition[];
}

const num = (s: string | null | undefined): number => {
  const n = s == null ? 0 : Number(s);
  return Number.isFinite(n) ? n : 0;
};

export function accountView(state: HlClearinghouseState): AccountView {
  const cross: CrossSnapshot = {
    accountValue: num(state.crossMarginSummary.accountValue),
    maintenanceMargin: num(state.crossMaintenanceMarginUsed),
    notional: num(state.crossMarginSummary.totalNtlPos),
  };
  const positions = state.assetPositions.map((p) => p.position).filter((p) => num(p.szi) !== 0);
  const total = num(state.marginSummary.accountValue);
  return {
    cross,
    isolatedMargin: Math.max(0, total - cross.accountValue),
    totalAccountValue: total,
    withdrawable: num(state.withdrawable),
    crossPositions: positions.filter((p) => p.leverage.type === 'cross'),
    isolatedPositions: positions.filter((p) => p.leverage.type === 'isolated'),
  };
}

/** Share of cross notional sitting in covered coins, 0..1 (1 with no positions). */
export function coveredNotionalShare(view: AccountView, coveredCoins: string[]): number {
  const covered = new Set(coveredCoins);
  let total = 0;
  let inCovered = 0;
  for (const p of view.crossPositions) {
    const v = Math.abs(num(p.positionValue));
    total += v;
    if (covered.has(p.coin)) inCovered += v;
  }
  return total > 0 ? inCovered / total : 1;
}
