import type { Envelope } from './types';

/**
 * Alerts: a message when a watched wallet's position runs close to liquidation,
 * when a rescue is sent, when it is liquidated, and when a refund is paid.
 *
 * Two things send them, and both go by the rule in this file so they cannot
 * disagree: the Telegram bot in the API process, and the site itself while it
 * is open in a tab.
 */

/** What the site needs to offer alerts. `telegram` is null until a bot is set up, and always in the demo. */
export interface AlertsResponse extends Envelope {
  telegram: { bot: string } | null;
}

/** A position is "close" under this distance from its liquidation price, in percent of the mark. */
export const ALERT_THRESHOLD_PCT = 5;
export const ALERT_THRESHOLD_MIN_PCT = 1;
export const ALERT_THRESHOLD_MAX_PCT = 50;
/**
 * A position that was flagged is flagged again only after it has recovered this many points past
 * the threshold. Without the gap, a price sitting on the line would send a message on every tick.
 */
export const ALERT_REARM_PCT = 2;

/** One open position as an alert sees it. `distancePct` is null when the exchange gave no liquidation price. */
export interface DangerLook {
  /** Names the position within its wallet: the market, and the margin mode where one market can hold two. */
  key: string;
  distancePct: number | null;
}

/**
 * One look at a wallet's positions: which are flagged afterwards, and which
 * of them crossed the line just now (`fire`: one message each).
 *
 *   under the threshold, not flagged     flagged, and fired once
 *   flagged, back past threshold + gap   no longer flagged: it can fire again
 *   flagged, the position is gone        no longer flagged
 *   no liquidation price                 left as it was: nothing to measure
 */
export function dangerStep(
  flagged: readonly string[],
  looks: readonly DangerLook[],
  thresholdPct: number,
): { flagged: string[]; fire: DangerLook[] } {
  const was = new Set(flagged);
  const next: string[] = [];
  const fire: DangerLook[] = [];
  for (const look of looks) {
    if (next.includes(look.key)) continue;
    const d = look.distancePct;
    if (d === null || !Number.isFinite(d)) {
      if (was.has(look.key)) next.push(look.key);
    } else if (was.has(look.key)) {
      if (d < thresholdPct + ALERT_REARM_PCT) next.push(look.key);
    } else if (d < thresholdPct) {
      next.push(look.key);
      fire.push(look);
    }
  }
  return { flagged: next, fire };
}

/** A threshold someone typed, kept inside the bounds. Anything that is not a number is the default. */
export function clampThreshold(pct: unknown): number {
  const n = typeof pct === 'number' ? pct : Number.NaN;
  if (!Number.isFinite(n)) return ALERT_THRESHOLD_PCT;
  return Math.min(ALERT_THRESHOLD_MAX_PCT, Math.max(ALERT_THRESHOLD_MIN_PCT, n));
}

/**
 * The link that opens the bot with a wallet already named. A Solana address is
 * base58, which fits the letters Telegram allows after `start=`.
 */
export const telegramLink = (bot: string, address: string): string =>
  `https://t.me/${encodeURIComponent(bot)}?start=${encodeURIComponent(address)}`;
