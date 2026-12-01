import type { ReasonCode, ShieldStatus } from '@parry/shared';

/** Plain-language explanations for every state a wallet's cover can be in. */
export const REASON_TEXT: Record<ReasonCode, string> = {
  OK: 'Your cross-margin positions are being watched.',
  NOT_HOLDER: 'This wallet holds less $PARRY than the Bronze tier needs.',
  HOLD_TOO_SHORT: 'You hold enough $PARRY. Cover starts once the minimum holding time has passed.',
  RESCUE_LIMIT:
    'This position has had every rescue its tier allows. If it is liquidated, the loss joins the refund queue.',
  NO_BUDGET: 'This wallet’s dollar budget for the current window is used up.',
  POOL_EMPTY: 'The protection pool is empty for now. It refills as fees arrive.',
  DAILY_CAP: 'A limit on what can be sent in one day has been reached.',
  SELF_INFLICTED: 'Collateral was withdrawn recently, and withdrawn amounts are not replaced.',
  TOO_SMALL: 'The top-up needed is below the minimum transfer size.',
  FUTILE:
    'This position needs more than the pool can send right now, and a rescue that does too little of the job is not sent. It is left to the refund queue.',
  UNCOVERED_MARKETS: 'Most of this account’s exposure is in markets rescues do not cover.',
  UNSEASONED: 'A position must be open for a few minutes before it can be rescued.',
  SUSPENDED: 'Cover is suspended because collateral was withdrawn right after a rescue.',
  UNSUPPORTED_ACCOUNT_MODE: 'Portfolio-margin accounts are not covered yet. Standard and unified accounts are.',
  ISOLATED_ONLY: 'Isolated positions cannot be topped up by anyone but you. Switch to cross to be shielded.',
  STALE_DATA: 'Waiting for fresh data from Hyperliquid.',
  NOT_LAUNCHED:
    '$PARRY has not launched yet, so no wallet holds a tier. Cover starts once the token is live and this wallet holds enough of it.',
  ALREADY_TOPPED_UP: 'The top-ups Parry sent this wallet in the days before already cover this loss, so nothing more is owed.',
  PAUSED: 'The Shield is paused. Transfers resume once it is switched back on.',
};

export const STATUS_LABEL: Record<ShieldStatus, string> = {
  shielded: 'Shielded',
  'warming-up': 'Warming up',
  'not-holder': 'Not shielded',
  suspended: 'Suspended',
  unsupported: 'Not covered',
  unknown: 'Unknown',
};

export const STATUS_TONE: Record<ShieldStatus, 'lime' | 'warn' | 'neutral' | 'down'> = {
  shielded: 'lime',
  'warming-up': 'warn',
  'not-holder': 'neutral',
  suspended: 'down',
  unsupported: 'neutral',
  unknown: 'neutral',
};

/** The pill for a wallet's cover. Before the token exists it says so, not "Unknown". */
export function statusPill(w: { status: ShieldStatus; reason: ReasonCode }): {
  label: string;
  tone: 'lime' | 'warn' | 'neutral' | 'down';
} {
  if (w.reason === 'NOT_LAUNCHED') return { label: 'Not live yet', tone: 'warn' };
  return { label: STATUS_LABEL[w.status], tone: STATUS_TONE[w.status] };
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

/** How many rescues a position has left, in words. */
export function allowanceText(perPosition: number | null | undefined, used: number | undefined): string {
  if (perPosition == null) return 'Unlimited';
  const left = Math.max(0, perPosition - (used ?? 0));
  return `${left} of ${perPosition} left`;
}
