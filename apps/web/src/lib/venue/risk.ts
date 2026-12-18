'use client';

import { useCollateral, usePositionStream } from '@orderly.network/hooks';
import { MarginMode, type API } from '@orderly.network/types';
import { useMemo } from 'react';
import {
  coinOf,
  crossSnapshot,
  health,
  mmrFor,
  priceAtBuffer,
  priceBuffer,
  restorableBuffer,
  triggerBuffer,
  type CrossSnapshot,
  type OpenPosition,
  type ProtectionConfig,
} from '@app/shared';
import { useRulesOf, type MarketRules } from './markets';

/** An open position with everything a table row or a chart line needs. */
export interface LivePosition extends OpenPosition {
  coin: string;
  notional: number;
  unrealizedPnl: number;
  /** Return on the margin behind it, as a fraction. */
  roi: number;
  /** Orderly's own estimate of where it is liquidated. */
  liqPx: number | null;
  /**
   * The price at which the pool would step in, by the same sums the keeper
   * does. Null for an isolated position, which a top-up cannot reach.
   */
  linePx: number | null;
  rules: MarketRules | undefined;
  /** The row as Orderly's SDK gave it, for closing the position. */
  raw: API.PositionTPSLExt;
}

/** The account's margin picture, in the numbers the pool's rules are written in. */
export interface AccountRisk {
  positions: LivePosition[];
  crossCount: number;
  isolatedCount: number;
  /** Null with no cross position, or while a market's rules are unknown. */
  snapshot: CrossSnapshot | null;
  /** 1 is untouched, 0 is liquidation. */
  health: number | null;
  /** Room before liquidation, as a fraction of notional. */
  buffer: number | null;
  /** The most room a top-up could restore, as a fraction of notional. */
  restorable: number | null;
  /** True when the account's own margin rules leave a rescue enough room to matter. */
  canRescue: boolean | null;
  /** Everything the account is worth right now. */
  equity: number | null;
  /** What counts towards margin. */
  collateral: number;
  /** Free to open more size or to withdraw. */
  free: number;
  unrealizedPnl: number;
  unsettledPnl: number;
  loading: boolean;
}

/**
 * Live margin risk for the connected account.
 *
 * The liquidation price shown is Orderly's. The rescue point and the "can it
 * be rescued" answer are worked out here with the keeper's own formulas, so
 * the screen and the keeper cannot disagree about where the line is.
 */
export function useAccountRisk(cfg: ProtectionConfig): AccountRisk {
  const [{ rows }, , { loading }] = usePositionStream();
  const { totalCollateral, freeCollateral, totalValue, unsettledPnL } = useCollateral({ dp: 6 });
  const rulesOf = useRulesOf();

  return useMemo(() => {
    const open: OpenPosition[] = [];
    const live: Omit<LivePosition, 'linePx'>[] = [];
    let unrealizedPnl = 0;
    for (const r of rows ?? []) {
      if (!r.position_qty) continue;
      const base: OpenPosition = {
        symbol: r.symbol,
        qty: r.position_qty,
        markPx: r.mark_price,
        entryPx: r.average_open_price || null,
        leverage: r.leverage,
        margin: r.margin_mode === MarginMode.ISOLATED ? 'isolated' : 'cross',
      };
      open.push(base);
      unrealizedPnl += r.unrealized_pnl || 0;
      live.push({
        ...base,
        coin: coinOf(r.symbol),
        notional: Math.abs(r.position_qty) * r.mark_price,
        unrealizedPnl: r.unrealized_pnl || 0,
        roi: r.unrealized_pnl_ROI || 0,
        liqPx: r.est_liq_price && r.est_liq_price > 0 ? r.est_liq_price : null,
        rules: rulesOf(r.symbol),
        raw: r,
      });
    }

    const crossCount = open.filter((p) => p.margin === 'cross').length;
    const snapshot = crossCount > 0 ? crossSnapshot(totalCollateral, open, rulesOf) : null;
    // The room at which the pool steps in: closer to liquidation where the leverage leaves a top-up little to restore.
    const trigger = snapshot ? triggerBuffer(snapshot, cfg) : cfg.triggerBufferPct / 100;

    const positions: LivePosition[] = live.map((p) => {
      let linePx: number | null = null;
      if (snapshot && p.margin === 'cross' && p.rules) {
        const at = priceAtBuffer(snapshot, p, mmrFor(p.rules, p.notional), trigger);
        // A line on the wrong side of the mark means the account is already past it.
        if (at != null && at > 0) linePx = at;
      }
      return { ...p, linePx };
    });

    const restorable = snapshot ? restorableBuffer(snapshot) : null;
    const floor = cfg.minRestoredBufferPct / 100;

    return {
      positions,
      crossCount,
      isolatedCount: open.length - crossCount,
      snapshot,
      health: snapshot ? health(snapshot) : null,
      buffer: snapshot && Number.isFinite(priceBuffer(snapshot)) ? priceBuffer(snapshot) : null,
      restorable,
      canRescue: restorable == null ? null : floor <= 0 || restorable >= floor,
      equity: totalValue,
      collateral: totalCollateral,
      free: freeCollateral,
      unrealizedPnl,
      unsettledPnl: unsettledPnL,
      loading,
    };
  }, [rows, totalCollateral, freeCollateral, totalValue, unsettledPnL, rulesOf, cfg, loading]);
}

/**
 * Whether a new position at this leverage setting could be rescued, before
 * it is opened: the same room test, on the position alone.
 */
export function roomAtLeverage(rules: MarketRules, leverage: number, notional: number): number {
  const s = crossSnapshot(
    0,
    [{ symbol: rules.symbol, qty: notional > 0 ? notional : 1, markPx: 1, entryPx: null, leverage, margin: 'cross' }],
    () => rules,
  );
  return s ? restorableBuffer(s) : 0;
}
