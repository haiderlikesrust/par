'use client';

import { ExchangeClient } from '@nktkas/hyperliquid';
import { formatPrice, formatSize, marketPrice } from '@parry/shared';
import { privateKeyToAccount } from 'viem/accounts';
import { BUILDER } from '../env';
import type { StoredAgent } from './agent';
import { httpTransport } from './client';
import type { Market } from './markets';

/** Orders are signed locally by the approved agent key: no wallet pop-ups. */
function agentExchange(agent: StoredAgent): ExchangeClient {
  return new ExchangeClient({
    transport: httpTransport(),
    wallet: privateKeyToAccount(agent.privateKey),
  });
}

export interface OrderRequest {
  market: Market;
  isBuy: boolean;
  /** Size in coins. */
  size: number;
  kind: 'market' | 'limit';
  /** Limit price; required for limit orders. */
  limitPx?: number;
  /** Reference price for a market order (best bid/ask or mid). */
  refPx?: number;
  /** Fraction, e.g. 0.02. */
  slippage?: number;
  reduceOnly?: boolean;
  /** Send the exact size string (used to close a position in full). */
  exactSize?: string;
  /** Attach the builder code; only when the user approved it. */
  withBuilder?: boolean;
}

export type OrderOutcome =
  | { status: 'filled'; size: number; avgPx: number; oid: number }
  | { status: 'resting'; oid: number }
  | { status: 'error'; message: string };

export async function placeOrder(agent: StoredAgent, req: OrderRequest): Promise<OrderOutcome> {
  const { market } = req;
  const s = req.exactSize ?? formatSize(req.size, market.szDecimals);
  if (Number(s) <= 0) return { status: 'error', message: 'Size is too small for this market.' };

  let p: string;
  let tif: 'Gtc' | 'Ioc';
  if (req.kind === 'market') {
    const ref = req.refPx ?? market.midPx;
    p = marketPrice(ref, req.isBuy, req.slippage ?? 0.02, market.szDecimals);
    tif = 'Ioc';
  } else {
    if (!req.limitPx || !(req.limitPx > 0)) return { status: 'error', message: 'Enter a limit price.' };
    p = formatPrice(req.limitPx, market.szDecimals);
    tif = 'Gtc';
  }

  const res = await agentExchange(agent).order({
    orders: [{ a: market.index, b: req.isBuy, p, s, r: !!req.reduceOnly, t: { limit: { tif } } }],
    grouping: 'na',
    ...(BUILDER && req.withBuilder ? { builder: { b: BUILDER.address, f: BUILDER.fee } } : {}),
  });

  // A successful HTTP response can still carry a per-order error.
  const st = res.response.data.statuses[0] as unknown;
  if (st && typeof st === 'object') {
    if ('filled' in st) {
      const f = (st as { filled: { totalSz: string; avgPx: string; oid: number } }).filled;
      return { status: 'filled', size: Number(f.totalSz), avgPx: Number(f.avgPx), oid: f.oid };
    }
    if ('resting' in st) return { status: 'resting', oid: (st as { resting: { oid: number } }).resting.oid };
    if ('error' in st) return { status: 'error', message: String((st as { error: string }).error) };
  }
  return { status: 'error', message: 'The exchange returned an unexpected response.' };
}

export async function cancelOrder(agent: StoredAgent, assetIndex: number, oid: number): Promise<void> {
  await agentExchange(agent).cancel({ cancels: [{ a: assetIndex, o: oid }] });
}

export async function setLeverage(
  agent: StoredAgent,
  assetIndex: number,
  leverage: number,
  isCross: boolean,
): Promise<void> {
  await agentExchange(agent).updateLeverage({ asset: assetIndex, isCross, leverage });
}
