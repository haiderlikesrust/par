import {
  accountView,
  marginRatio,
  priceBuffer,
  type AccountView,
  type CrossSnapshot,
  type HlClearinghouseState,
  type HlPosition,
  type PositionRef,
} from '@parry/shared';
import type { HlAbstraction, HlSpotState } from '../ports';
import { num } from '../util';

/** `unknown` is an answer we do not recognise; it is treated as unsupported. */
export type AccountMode = 'standard' | 'unified' | 'portfolioMargin' | 'dexAbstraction' | 'unknown';

const MODES: readonly AccountMode[] = ['standard', 'unified', 'portfolioMargin', 'dexAbstraction', 'unknown'];

/** `disabled` and `default` are both the classic separate perp account. */
export function parseMode(raw: HlAbstraction | string): AccountMode {
  switch (raw) {
    case 'disabled':
    case 'default':
      return 'standard';
    case 'unifiedAccount':
      return 'unified';
    case 'portfolioMargin':
      return 'portfolioMargin';
    case 'dexAbstraction':
      return 'dexAbstraction';
    default:
      return 'unknown';
  }
}

/** The mode as stored in `wallets.account_mode`, null if it was never read. */
export function storedMode(value: string | null | undefined): AccountMode | null {
  return value && (MODES as readonly string[]).includes(value) ? (value as AccountMode) : null;
}

export function modeSupported(mode: AccountMode | null, unifiedPolicy: 'cover' | 'exclude'): boolean {
  if (mode === 'standard') return true;
  if (mode === 'unified') return unifiedPolicy === 'cover';
  return false;
}

export interface WalletSnapshot {
  address: string;
  mode: AccountMode;
  /** False for modes whose risk we cannot read reliably. */
  supported: boolean;
  view: AccountView;
  /** The three numbers every decision is made on. */
  cross: CrossSnapshot;
  ratio: number;
  buffer: number;
  /** Spot USDC total, read only for unified accounts. */
  spotUsdc: number | null;
  /** When the read was started. Freshness is measured from here. */
  fetchedAt: number;
  receivedAt: number;
  /** Exchange time carried by the state, if any. */
  serverTime: number | null;
}

export function spotUsdcTotal(spot: HlSpotState | null | undefined): number {
  if (!spot) return 0;
  const usdc = spot.balances.find((b) => b.coin === 'USDC');
  return usdc ? num(usdc.total) : 0;
}

/**
 * Turns raw exchange answers into a snapshot.
 *
 * Standard accounts are read straight off the perp clearinghouse state.
 *
 * Unified accounts keep their collateral in spot, so the perp account value
 * only shows held margin and says nothing about risk. Hyperliquid's own
 * "unified account ratio" is cross maintenance margin over (spot USDC total
 * less isolated margin), and that is what is built here. Default dex only.
 */
export function buildSnapshot(args: {
  address: string;
  mode: AccountMode;
  state: HlClearinghouseState;
  spot?: HlSpotState | null;
  unifiedPolicy: 'cover' | 'exclude';
  fetchedAt: number;
  receivedAt: number;
}): WalletSnapshot {
  const view = accountView(args.state);
  let cross = view.cross;
  let spotUsdc: number | null = null;
  let isolatedMargin = view.isolatedMargin;

  if (args.mode === 'unified') {
    spotUsdc = spotUsdcTotal(args.spot);
    isolatedMargin = view.isolatedPositions.reduce((sum, p) => sum + num(p.marginUsed), 0);
    cross = {
      accountValue: spotUsdc - isolatedMargin,
      maintenanceMargin: num(args.state.crossMaintenanceMarginUsed),
      notional: num(args.state.crossMarginSummary.totalNtlPos),
    };
  }

  return {
    address: args.address,
    mode: args.mode,
    supported: modeSupported(args.mode, args.unifiedPolicy),
    view: { ...view, cross, isolatedMargin },
    cross,
    ratio: marginRatio(cross),
    buffer: priceBuffer(cross),
    spotUsdc,
    fetchedAt: args.fetchedAt,
    receivedAt: args.receivedAt,
    serverTime: typeof args.state.time === 'number' ? args.state.time : null,
  };
}

/** Largest cross position by notional, optionally among covered coins only. */
export function largestCross(view: AccountView, covered?: (coin: string) => boolean): HlPosition | null {
  let best: HlPosition | null = null;
  let bestValue = -1;
  for (const p of view.crossPositions) {
    if (covered && !covered(p.coin)) continue;
    const v = Math.abs(num(p.positionValue));
    if (v > bestValue) {
      best = p;
      bestValue = v;
    }
  }
  return best;
}

/**
 * Reference prices for re-estimating a snapshot from mids between polls.
 * Uses the mid at snapshot time when there is one, else the mark implied by
 * the position's value.
 */
export function positionRefs(view: AccountView, mids: Record<string, number | undefined>): PositionRef[] {
  const refs: PositionRef[] = [];
  for (const p of view.crossPositions) {
    const szi = num(p.szi);
    if (szi === 0) continue;
    const implied = Math.abs(num(p.positionValue)) / Math.abs(szi);
    const mid = mids[p.coin];
    const refPx = mid !== undefined && Number.isFinite(mid) && mid > 0 ? mid : implied;
    if (refPx > 0) refs.push({ coin: p.coin, szi, refPx });
  }
  return refs;
}

/** JSON never carries Infinity, so a ratio or buffer with no positions is stored as null. */
export const finiteOrNull = (n: number): number | null => (Number.isFinite(n) ? n : null);
