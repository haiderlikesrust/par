import {
  BRAND,
  triggerHealth,
  type CoverStatus,
  type ProtectionConfig,
  type Reach,
  type ReasonCode,
  type RescueView,
  type TierView,
} from '@app/shared';
import { fmtDuration } from './format';

const T = BRAND.cashtag;

/** Plain-language explanations for every state a wallet's cover can be in. */
export const REASON_TEXT: Record<ReasonCode, string> = {
  OK: 'Cross-margin positions on this account are being watched.',
  NOT_HOLDER: `This wallet holds less ${T} than the lowest tier needs.`,
  HOLD_TOO_SHORT: `This wallet holds enough ${T}. Cover starts once the minimum holding time has passed.`,
  RESCUE_LIMIT:
    'This position has had every rescue its tier allows. If it is liquidated, the loss joins the refund queue.',
  NO_BUDGET: 'This wallet’s dollar budget for the current window is used up.',
  POOL_EMPTY: 'The protection pool is empty for now. It refills as fees arrive.',
  DAILY_CAP: 'A limit on what can be sent in one day has been reached.',
  SELF_INFLICTED: 'Collateral was withdrawn recently, and withdrawn amounts are not replaced.',
  TOO_SMALL: 'The top-up needed is below the minimum transfer size.',
  FUTILE:
    'This position needs more than the pool can send right now, and a rescue that does too little of the job is not sent. It is left to the refund queue.',
  NO_ROOM:
    'This account’s leverage is too high to rescue: a top-up could not buy enough room to matter. If it is liquidated, the loss joins the refund queue.',
  UNCOVERED_MARKETS: 'Most of this account’s exposure is in markets rescues do not cover.',
  UNSEASONED: 'This position was just opened or made larger. It can be rescued once the keeper has seen it again.',
  SUSPENDED: 'Cover is suspended because collateral was withdrawn, or leverage was raised, right after a rescue.',
  NO_ACCOUNT: `This wallet has no trading account on ${BRAND.name} yet. Cover applies to the account opened here.`,
  ISOLATED_ONLY:
    'An isolated position keeps its own margin, which a top-up to the account does not reach. It is not rescued; if it is liquidated, the loss joins the refund queue.',
  STALE_DATA: 'Waiting for fresh data from Orderly.',
  NOT_LAUNCHED: `${T} has not launched yet, so no wallet holds a tier. Cover starts once the token is live and this wallet holds enough of it.`,
  ALREADY_TOPPED_UP: `The top-ups ${BRAND.name} sent this wallet in the days before already cover this loss, so nothing more is owed.`,
  PAUSED: 'Payouts are paused. They resume once the pool is switched back on.',
};

export const STATUS_LABEL: Record<CoverStatus, string> = {
  covered: 'Covered',
  'warming-up': 'Warming up',
  'not-holder': 'Not covered',
  suspended: 'Suspended',
  unknown: 'Unknown',
};

type StatusTone = 'ok' | 'warn' | 'neutral' | 'down';

export const STATUS_TONE: Record<CoverStatus, StatusTone> = {
  covered: 'ok',
  'warming-up': 'warn',
  'not-holder': 'neutral',
  suspended: 'down',
  unknown: 'neutral',
};

/** What the pool can do for a position, in two words. */
export const REACH_LABEL: Record<Reach, string> = {
  rescue: 'Rescue + refund',
  refund: 'Refund only',
  none: 'No cover',
};

/** And in a sentence. */
export const REACH_TEXT: Record<Reach, string> = {
  rescue: 'The pool tops this up before liquidation, and refunds the loss if it is liquidated anyway.',
  refund: 'No top-up can reach this one. If it is liquidated, the loss joins the refund queue.',
  none: 'The pool does nothing for this position.',
};

export const REACH_TONE: Record<Reach, StatusTone> = { rescue: 'ok', refund: 'warn', none: 'neutral' };

/** The label for a wallet's cover. Before the token exists it says so, not "Unknown". */
export function statusPill(w: { status: CoverStatus; reason: ReasonCode }): { label: string; tone: StatusTone | 'warn' } {
  if (w.reason === 'NOT_LAUNCHED') return { label: 'Not live yet', tone: 'warn' };
  return { label: STATUS_LABEL[w.status], tone: STATUS_TONE[w.status] };
}

/**
 * Where the lift line sits on the health meter (0 is liquidation, 1 is safe)
 * for an account as the keeper last read it.
 *
 * The keeper reports the account's margin ratio and its room before
 * liquidation. Per dollar of position those two give back the account value
 * and the maintenance margin behind them, which is all the shared sum needs.
 */
export function lineOnMeter(
  cfg: ProtectionConfig,
  account: { ratio: number; bufferPct: number | null; restorablePct?: number | null } | null | undefined,
): number {
  const room = account?.bufferPct == null ? null : account.bufferPct / 100;
  if (!account || room == null || !(room > 0) || !(account.ratio > 0) || !(account.ratio < 1)) return triggerHealth(cfg);
  const accountValue = room / (1 - account.ratio);
  const maintenanceMargin = account.ratio * accountValue;
  // What a top-up could restore places the line: it moves in where the leverage leaves little. Not known: the rule's own figure.
  const restorable = Math.max(0, (account.restorablePct ?? 0) / 100);
  return triggerHealth(cfg, { accountValue, maintenanceMargin, initialMargin: maintenanceMargin + restorable, notional: 1 });
}

/** A top-up is "on its way" for this long at most. After that, an arrival nobody recorded is simply not known. */
const IN_FLIGHT_MS = 10 * 60_000;

/**
 * How long a rescue took to count in the holder's account, or that it is still
 * travelling. Null when there is nothing to say: a rehearsal, or an old one
 * whose arrival was never recorded.
 */
export function arrival(r: RescueView, now: number): { text: string; pending: boolean } | null {
  const arrivedAt = r.arrivedAt ?? null;
  if (arrivedAt != null) return { text: fmtDuration(Math.max(0, arrivedAt - r.ts)), pending: false };
  if (r.status === 'would-send') return null;
  if (r.status === 'pending' || now - r.ts < IN_FLIGHT_MS) return { text: 'on its way', pending: true };
  return null;
}

/** True when a pool may pay out all it holds in a day: a daily cap of 100% is no cap. */
export const noDailyCap = (dailyPoolSpendCapPct: number): boolean => dailyPoolSpendCapPct >= 100;

/** "Immediately", or the waiting period and ramp in words. */
export function coverStartText(minHoldHours: number, rampDays: number): string {
  if (minHoldHours <= 0 && rampDays <= 0) return 'Immediately';
  const start = minHoldHours > 0 ? `After ${minHoldHours}h` : 'Immediately';
  return rampDays > 0 ? `${start}, full in ${rampDays}d` : start;
}

/** "2", "5", or "Unlimited" for a tier's rescues per position. */
export function rescuesText(perPosition: number | null | undefined): string {
  return perPosition == null ? 'Unlimited' : String(perPosition);
}

/** The next tier up from a bag, and what it takes to get there. */
export interface TierStep {
  tier: TierView;
  /** The tier the bag meets now, if any. */
  from: TierView | null;
  needTokens: number;
  moreTokens: number;
  /** What the missing tokens cost at the keeper's price. Null when it has none. */
  moreUsd: number | null;
  /** How much of the next tier's minimum the bag already is, 0..1. */
  progress: number;
}

/** Null at the top tier, and while the token has no supply to measure a tier by (before launch). */
export function nextTier(tiers: readonly TierView[], tokens: number): TierStep | null {
  let from: TierView | null = null;
  for (const tier of tiers) {
    if (tier.minTokens == null || !(tier.minTokens > 0)) return null;
    if (tokens >= tier.minTokens) {
      from = tier;
      continue;
    }
    const moreTokens = tier.minTokens - tokens;
    return {
      tier,
      from,
      needTokens: tier.minTokens,
      moreTokens,
      moreUsd: tier.minUsd != null ? (tier.minUsd / tier.minTokens) * moreTokens : null,
      progress: Math.max(0, Math.min(1, tokens / tier.minTokens)),
    };
  }
  return null;
}

/** What the next tier adds: "3 more rescues per position". */
export function tierGain(step: Pick<TierStep, 'tier' | 'from'>): string {
  const to = step.tier.rescuesPerPosition;
  if (to == null) return 'unlimited rescues per position';
  const more = to - (step.from?.rescuesPerPosition ?? 0);
  return `${more} ${step.from ? 'more ' : ''}${more === 1 ? 'rescue' : 'rescues'} per position`;
}

/** How many rescues a position has left, in words. */
export function allowanceText(perPosition: number | null | undefined, used: number | undefined): string {
  if (perPosition == null) return 'Unlimited';
  const left = Math.max(0, perPosition - (used ?? 0));
  return `${left} of ${perPosition} left`;
}
