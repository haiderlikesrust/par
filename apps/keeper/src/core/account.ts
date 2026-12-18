import {
  crossSnapshot,
  marginRatio,
  mmrFor,
  positionNotional,
  priceBuffer,
  triggerBuffer,
  type CrossSnapshot,
  type MarketSpec,
  type ProtectionConfig,
} from '@app/shared';
import type { VenueAccount, VenuePosition } from '../ports';

/** A market's margin rules by its name, or undefined when they are not known. */
export type SpecOf = (symbol: string) => MarketSpec | undefined;

/**
 * One wallet's account at the venue as one read returned it. This, and only
 * this, is what a transfer is decided on.
 */
export interface AccountSnapshot {
  address: string;
  accountId: string;
  /** False when the venue has no account for the wallet. */
  exists: boolean;
  crossPositions: VenuePosition[];
  isolatedPositions: VenuePosition[];
  /**
   * The cross account as the risk maths wants it, worked out by us from the
   * positions and the market rules. Null when the rules of one of its markets
   * are not known: nothing may be sized from such an account.
   */
  cross: CrossSnapshot | null;
  /** When the request was sent, by our clock. Freshness is measured from here. */
  fetchedAt: number;
  /** When the answer arrived, by our clock. */
  receivedAt: number;
  /** When the venue says it produced the answer. It serves answers from a cache, so this can be seconds earlier. */
  venueTime: number;
}

export function buildSnapshot(account: VenueAccount, specOf: SpecOf, fetchedAt: number, receivedAt: number): AccountSnapshot {
  const open = account.positions.filter((p) => p.qty !== 0);
  return {
    address: account.owner,
    accountId: account.accountId,
    exists: account.exists,
    crossPositions: open.filter((p) => p.margin === 'cross'),
    isolatedPositions: open.filter((p) => p.margin !== 'cross'),
    cross: crossSnapshot(account.marginValue, open, specOf),
    fetchedAt,
    receivedAt,
    venueTime: account.time,
  };
}

/** The largest cross position by notional, optionally among covered coins only. */
export function largestCross<P extends VenuePosition>(positions: P[], accept?: (p: P) => boolean): P | undefined {
  let best: P | undefined;
  let bestNotional = -1;
  for (const p of positions) {
    if (p.margin !== 'cross' || p.qty === 0 || (accept && !accept(p))) continue;
    const n = positionNotional(p);
    if (n > bestNotional || (n === bestNotional && best !== undefined && p.symbol < best.symbol)) {
      best = p;
      bestNotional = n;
    }
  }
  return best;
}

/**
 * How close an account is to the rescue trigger: 1 is at the trigger, 3 is
 * three times as far. The nearer of the two triggers (price buffer, margin
 * ratio) decides.
 */
export function riskMultiple(s: CrossSnapshot, rules: ProtectionConfig): number {
  if (s.notional <= 0 || s.maintenanceMargin <= 0) return Number.POSITIVE_INFINITY;
  const byBuffer = priceBuffer(s) / triggerBuffer(s, rules);
  const ratio = marginRatio(s);
  const byRatio = Number.isFinite(ratio) ? (1 - ratio) / (1 - rules.triggerRatio) : 0;
  return Math.min(byBuffer, byRatio);
}

/* ------------------------------ estimates ------------------------------ */

/**
 * What an estimate starts from: the collateral of a cross account at one
 * moment, and its cross positions with the marks of that moment. Moving the
 * marks moves the collateral by the positions' gains and losses, and that is
 * all an estimate is. It decides how soon the account is read; it never
 * decides a transfer.
 */
export interface Basis {
  accountValue: number;
  /** Cross positions only, each with the mark price the collateral figure belongs to. */
  positions: VenuePosition[];
  at: number;
}

/**
 * The free margin of a cross account (collateral above maintenance margin)
 * that the venue's own liquidation price of one of its positions implies.
 *
 * The venue's formula is `liq = mark + free / (|Q| x MMR - Q)`, so
 * `free = (liq - mark) x (|Q| x MMR - Q)`. A price of zero is the formula
 * clipped (a long that its own market could not liquidate at any price), and
 * says nothing exact: null, like no price at all.
 */
export function impliedFreeMargin(p: VenuePosition, mmr: number): number | null {
  if (p.liqPx === null || !(p.liqPx > 0) || p.qty === 0) return null;
  const denom = Math.abs(p.qty) * mmr - p.qty;
  if (denom === 0) return null;
  return (p.liqPx - p.markPx) * denom;
}

/**
 * A cross account estimated from the scan alone: our own margins from the
 * positions and the market rules, and the collateral that the venue's
 * liquidation prices imply. Where several positions give a figure the lowest
 * is taken, so the estimate errs towards reading the account too early.
 *
 * Null when it cannot be done: a market's rules are not known, or no position
 * carries a usable liquidation price. Such an account has to be read.
 */
export function estimateFromScan(positions: VenuePosition[], specOf: SpecOf): CrossSnapshot | null {
  const shape = crossSnapshot(0, positions, specOf);
  if (!shape || shape.notional <= 0) return null;
  let free: number | null = null;
  for (const p of positions) {
    if (p.margin !== 'cross' || p.qty === 0) continue;
    const spec = specOf(p.symbol);
    if (!spec) return null;
    const implied = impliedFreeMargin(p, mmrFor(spec, positionNotional(p)));
    if (implied !== null && (free === null || implied < free)) free = implied;
  }
  if (free === null) return null;
  return { ...shape, accountValue: shape.maintenanceMargin + free };
}

/** A basis moved to other mark prices. Null when a market's rules are not known. */
export function atMarks(basis: Basis, marks: Record<string, number | undefined>, specOf: SpecOf): CrossSnapshot | null {
  let pnl = 0;
  const moved = basis.positions.map((p) => {
    const mark = marks[p.symbol];
    if (mark === undefined || !Number.isFinite(mark) || mark <= 0) return p;
    pnl += p.qty * (mark - p.markPx);
    return { ...p, markPx: mark };
  });
  return crossSnapshot(basis.accountValue + pnl, moved, specOf);
}

/** True when two sets of cross positions are the same positions: same markets, sizes and leverage settings. */
export function samePositions(a: VenuePosition[], b: VenuePosition[]): boolean {
  if (a.length !== b.length) return false;
  const bySymbol = new Map(b.map((p) => [p.symbol, p]));
  for (const p of a) {
    const q = bySymbol.get(p.symbol);
    if (!q || q.leverage !== p.leverage || Math.abs(q.qty - p.qty) > Math.abs(p.qty) * 1e-9) return false;
  }
  return true;
}
