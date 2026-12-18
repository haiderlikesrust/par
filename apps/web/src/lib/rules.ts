'use client';

import { useMemo } from 'react';
import { DEFAULT_CONFIG, type KeeperMode, type ProtectionConfig, type TierView } from '@app/shared';
import { NETWORK, type Network } from '@/lib/env';
import { useRulesConfig, useToken } from '@/lib/keeper';

/**
 * The rules every page quotes. They are read from the keeper so the site can
 * never state a number the keeper is not using; until it answers (or if it
 * is down) the built-in rule set stands in, and a page can say which it is.
 */
export interface Rules {
  /** `live`: read from the keeper. Otherwise the built-in rule set is shown. */
  status: 'live' | 'loading' | 'offline';
  mode: KeeperMode | null;
  /** The keeper is set up for real, but the token has no address yet. */
  prelaunch: boolean;
  network: Network;
  payoutAddress: string | null;
  tokenAddress: string | null;
  /** The payout wallet's own hard caps in USD, once the keeper has said what they are. */
  payoutLimits: { maxSendUsd: number; maxDestDailyUsd: number; maxAllDailyUsd: number | null } | null;
  buyUrl: string | null;
  /** The token pool's trading fee, in percent. */
  feePct: number;
  tiers: TierView[];
  /** The full rule set, in the shape the sizing code takes. */
  cfg: ProtectionConfig;
}

const FALLBACK_TIERS: TierView[] = DEFAULT_CONFIG.tiers.map((t) => ({
  id: t.id,
  name: t.name,
  minSupplyPct: t.minSupplyPct,
  minTokens: null,
  minUsd: null,
  rescuesPerPosition: t.rescuesPerPosition,
  weeklyCapUsd: t.weeklyCapUsd > 0 ? t.weeklyCapUsd : null,
  holders: 0,
}));

export function useRules(): Rules {
  const { data: live, isError } = useRulesConfig();
  const { data: token } = useToken();

  return useMemo(() => {
    const d = DEFAULT_CONFIG;
    const tiers = live?.tiers?.length ? live.tiers : FALLBACK_TIERS;
    const cfg: ProtectionConfig = {
      ...d,
      tiers: tiers.map((t) => ({
        id: t.id,
        name: t.name,
        minSupplyPct: t.minSupplyPct,
        rescuesPerPosition: t.rescuesPerPosition,
        weeklyCapUsd: t.weeklyCapUsd ?? 0,
      })),
      bagValueCapPct: live?.bagValueCapPct ?? d.bagValueCapPct,
      minHoldHours: live?.minHoldHours ?? d.minHoldHours,
      rampDays: live?.rampDays ?? d.rampDays,
      budgetWindowDays: live?.budgetWindowDays ?? d.budgetWindowDays,
      triggerBufferPct: live?.triggerBufferPct ?? d.triggerBufferPct,
      triggerRatio: live?.triggerRatio ?? d.triggerRatio,
      targetBufferPct: live?.targetBufferPct ?? d.targetBufferPct,
      targetRatio: live?.targetRatio ?? d.targetRatio,
      minTopUpUsd: live?.minTopUpUsd ?? d.minTopUpUsd,
      coveredCoins: live?.coveredCoins ?? d.coveredCoins,
      minCoveredNotionalShare: live?.minCoveredNotionalShare ?? d.minCoveredNotionalShare,
      seasoningPolls: live?.seasoningPolls ?? d.seasoningPolls,
      seasoningMinutes: live?.seasoningMinutes ?? d.seasoningMinutes,
      outflowLookbackHours: live?.outflowLookbackHours ?? d.outflowLookbackHours,
      postRescueWatchHours: live?.postRescueWatchHours ?? d.postRescueWatchHours,
      suspensionDays: live?.suspensionDays ?? d.suspensionDays,
      protectionShare: live?.protectionShare ?? d.protectionShare,
      dailyPoolSpendCapPct: live?.dailyPoolSpendCapPct ?? d.dailyPoolSpendCapPct,
      maxRescuePoolPct: live?.maxRescuePoolPct ?? d.maxRescuePoolPct,
      minRestoredBufferPct: live?.minRestoredBufferPct ?? d.minRestoredBufferPct,
      minRescueSharePct: live?.minRescueSharePct ?? d.minRescueSharePct,
      minRefundPaymentUsd: live?.minRefundPaymentUsd ?? d.minRefundPaymentUsd,
      pausedExpiryDays: live?.pausedExpiryDays ?? d.pausedExpiryDays,
      refundIsolated: live?.refundIsolated ?? d.refundIsolated,
    };
    return {
      status: live ? 'live' : isError ? 'offline' : 'loading',
      mode: live?.mode ?? null,
      prelaunch: !!live && live.mode !== 'demo' && !live.tokenAddress,
      network: live?.network ?? NETWORK,
      payoutAddress: live?.payoutAddress ?? null,
      tokenAddress: live?.tokenAddress ?? null,
      payoutLimits: live?.limits ?? null,
      buyUrl: token?.configured ? token.buyUrl : null,
      // Before launch the pool has not reported a fee, so the planned one is quoted.
      feePct: token?.feePct || 0.3,
      tiers,
      cfg,
    };
  }, [live, isError, token]);
}

/* ------------------------------- formatting ------------------------------- */

/** 0.6 -> "0.6", 3 -> "3", 16.666 -> "16.67". */
export const trim = (n: number, decimals = 2): string => String(Number(n.toFixed(decimals)));

/** A percentage that is already in percent: 0.6 -> "0.6%". */
export const pct = (n: number, decimals = 2): string => `${trim(n, decimals)}%`;

/** A fraction as a percentage: 0.7 -> "70%". */
export const share = (fraction: number): string => pct(fraction * 100);

export const plural = (n: number, one: string, many = `${one}s`): string => `${trim(n)} ${n === 1 ? one : many}`;

export const usd0 = (n: number): string => `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;

/** A share in words where there is a plain one: 50 -> "half", otherwise "40%". */
export const shareWords = (percent: number): string => (percent === 50 ? 'half' : pct(percent));

/** True when no dollar cap of any kind applies to a wallet. */
export const noDollarCap = (r: Rules): boolean =>
  r.cfg.bagValueCapPct <= 0 && r.tiers.every((t) => t.weeklyCapUsd == null);

/** True when the rule set covers every market, written as "*". */
export const coversEveryMarket = (r: Rules): boolean => r.cfg.coveredCoins.includes('*');
