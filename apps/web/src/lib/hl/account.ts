'use client';

import { useQuery } from '@tanstack/react-query';
import {
  accountView,
  health,
  marginRatio,
  priceBuffer,
  type AccountView,
  type CrossSnapshot,
  type HlClearinghouseState,
} from '@parry/shared';
import { info, n } from './client';

export type AccountMode = 'standard' | 'unified' | 'unsupported';

export interface AccountRisk {
  mode: AccountMode;
  rawMode: string;
  view: AccountView;
  /** The numbers Hyperliquid liquidates on, adjusted for the account's mode. */
  snapshot: CrossSnapshot;
  ratio: number;
  /** Fraction of notional left before liquidation; null with no cross positions. */
  buffer: number | null;
  /** 1 safe, 0 liquidation. */
  health: number;
  /** USDC free to trade with. */
  available: number;
  equity: number;
  fetchedAt: number;
}

/** Account mode changes rarely; ask once every few minutes. */
function useAccountMode(address: string | undefined) {
  return useQuery({
    queryKey: ['hl', 'mode', address],
    enabled: !!address,
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<{ mode: AccountMode; raw: string }> => {
      const raw = String(await info().userAbstraction({ user: address as `0x${string}` }));
      if (raw === 'unifiedAccount') return { mode: 'unified', raw };
      if (raw === 'portfolioMargin' || raw === 'dexAbstraction') return { mode: 'unsupported', raw };
      return { mode: 'standard', raw };
    },
  });
}

/**
 * A wallet's Hyperliquid perp account and how close it is to liquidation.
 *
 * Unified accounts back their perps with the spot USDC balance, so their
 * perp state alone understates collateral; Hyperliquid's own ratio for them
 * is cross maintenance margin over (spot USDC - isolated margin).
 */
export function useAccountRisk(address: string | undefined) {
  const mode = useAccountMode(address);
  return useQuery({
    queryKey: ['hl', 'account', address, mode.data?.mode],
    enabled: !!address && !!mode.data,
    refetchInterval: 3_000,
    queryFn: async (): Promise<AccountRisk> => {
      const user = address as `0x${string}`;
      const m = mode.data!;
      const [state, spot] = await Promise.all([
        info().clearinghouseState({ user }),
        m.mode === 'unified' ? info().spotClearinghouseState({ user }) : Promise.resolve(null),
      ]);
      const view = accountView(state as unknown as HlClearinghouseState);
      let snapshot = view.cross;
      let available = view.withdrawable;
      let equity = view.totalAccountValue;

      if (m.mode === 'unified' && spot) {
        const usdc = spot.balances.find((b) => b.coin === 'USDC');
        const total = n(usdc?.total);
        const hold = n(usdc?.hold);
        const isolatedUsed = view.isolatedPositions.reduce((s, p) => s + n(p.marginUsed), 0);
        snapshot = { ...view.cross, accountValue: Math.max(0, total - isolatedUsed) };
        available = Math.max(0, total - hold);
        equity = total;
      }

      const buffer = priceBuffer(snapshot);
      return {
        mode: m.mode,
        rawMode: m.raw,
        view,
        snapshot,
        ratio: marginRatio(snapshot),
        buffer: Number.isFinite(buffer) ? buffer : null,
        health: health(snapshot),
        available,
        equity,
        fetchedAt: Date.now(),
      };
    },
  });
}

export interface OpenOrder {
  oid: number;
  coin: string;
  isBuy: boolean;
  px: number;
  sz: number;
  origSz: number;
  reduceOnly: boolean;
  type: string;
  time: number;
}

export function useOpenOrders(address: string | undefined) {
  return useQuery({
    queryKey: ['hl', 'orders', address],
    enabled: !!address,
    refetchInterval: 4_000,
    queryFn: async (): Promise<OpenOrder[]> => {
      const orders = await info().frontendOpenOrders({ user: address as `0x${string}` });
      return orders
        .filter((o) => !o.coin.includes(':') && !o.coin.startsWith('@') && !o.coin.includes('/'))
        .map((o) => ({
          oid: o.oid,
          coin: o.coin,
          isBuy: o.side === 'B',
          px: n(o.limitPx),
          sz: n(o.sz),
          origSz: n(o.origSz),
          reduceOnly: !!o.reduceOnly,
          type: o.orderType,
          time: o.timestamp,
        }));
    },
  });
}

export interface Fill {
  tid: number;
  coin: string;
  dir: string;
  px: number;
  sz: number;
  closedPnl: number;
  fee: number;
  time: number;
  liquidated: boolean;
}

export function useFills(address: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['hl', 'fills', address],
    enabled: !!address && enabled,
    refetchInterval: 15_000,
    queryFn: async (): Promise<Fill[]> => {
      const fills = await info().userFills({ user: address as `0x${string}`, aggregateByTime: true });
      return fills.slice(0, 60).map((f) => ({
        tid: f.tid,
        coin: f.coin,
        dir: f.dir,
        px: n(f.px),
        sz: n(f.sz),
        closedPnl: n(f.closedPnl),
        fee: n(f.fee),
        time: f.time,
        liquidated: f.dir.startsWith('Liquidated'),
      }));
    },
  });
}

export interface AssetSettings {
  leverage: number;
  isCross: boolean;
  /** Largest order the account can place right now, in coins: [buy, sell]. */
  maxTradeSz: [number, number];
  /** USDC available for a new order on each side: [buy, sell]. */
  availableToTrade: [number, number];
}

/** The account's leverage setting and buying power for one market. */
export function useAssetSettings(address: string | undefined, coin: string | undefined) {
  return useQuery({
    queryKey: ['hl', 'asset', address, coin],
    enabled: !!address && !!coin,
    refetchInterval: 5_000,
    queryFn: async (): Promise<AssetSettings> => {
      const d = await info().activeAssetData({ user: address as `0x${string}`, coin: coin! });
      return {
        leverage: d.leverage.value,
        isCross: d.leverage.type === 'cross',
        maxTradeSz: [n(d.maxTradeSzs[0]), n(d.maxTradeSzs[1])],
        availableToTrade: [n(d.availableToTrade[0]), n(d.availableToTrade[1])],
      };
    },
  });
}
