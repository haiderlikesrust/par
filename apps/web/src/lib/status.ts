import { BRAND, type HealthResponse } from '@app/shared';
import { timeAgo } from './format';

export type StatusTone = 'ok' | 'warn' | 'down' | 'neutral';

export interface KeeperStatus {
  tone: StatusTone;
  /** Two or three words, for a chip. */
  label: string;
  /** The whole of it, in a sentence. */
  text: string;
}

/** A scan older than this is said to be old: the keeper reads every position a few times a minute. */
const SCAN_OLD_MS = 5 * 60_000;

/**
 * What the keeper is doing right now, in plain words. One answer at a time,
 * the most serious first: it is better to say "paused" than "running, and
 * also paused".
 *
 * `health` is the keeper's own answer; `unreachable` is true when there was
 * none. Nothing here is a promise about what happens next.
 */
export function keeperStatus(
  health: HealthResponse | undefined,
  unreachable: boolean,
  prelaunch: boolean,
  now: number,
): KeeperStatus {
  if (unreachable) {
    return {
      tone: 'down',
      label: 'Not answering',
      text: 'The pool service is not answering, so this site cannot say whether payouts are going out. It keeps trying.',
    };
  }
  if (!health) return { tone: 'neutral', label: 'Checking', text: 'Checking the keeper…' };

  if (health.mode === 'demo') {
    return { tone: 'warn', label: 'Demo data', text: 'Demo data: sample figures for preview. No real funds are involved.' };
  }
  if (!health.ok) {
    return {
      tone: 'down',
      label: 'Keeper stopped',
      text:
        health.keeperHeartbeat == null
          ? 'The keeper has not started yet. Nothing is being watched or sent.'
          : `The keeper has stopped reporting: its last sign of life was ${timeAgo(health.keeperHeartbeat, now)}. Nothing is sent until it is back.`,
    };
  }
  if (health.mode === 'dry-run') {
    return {
      tone: 'warn',
      label: 'Rehearsal',
      text: 'Rehearsal: the keeper is watching real accounts and recording what it would send. No money is being moved.',
    };
  }
  // Before the token is out nothing is covered, so there is nothing a pause could hold back:
  // "not launched" is the truer answer, and a red "paused" would only alarm.
  if (prelaunch) {
    return {
      tone: 'warn',
      label: 'Pre-launch',
      text: `The keeper is running. ${BRAND.cashtag} has not launched yet, so nothing is covered and nothing is paid.`,
    };
  }
  if (health.paused) {
    // An API from before this field existed says only that it is paused.
    const why = health.pauseReason?.trim().replace(/[.!]+$/, '');
    return {
      tone: 'down',
      label: 'Payouts paused',
      text: `Payouts are paused${why ? `: ${why}` : ''}. Nothing is being sent until that is put right.`,
    };
  }
  if (health.rescuesHeld) {
    return { tone: 'warn', label: 'Rescues on hold', text: 'Rescues are on hold. Refunds are still being paid as fees arrive.' };
  }
  const scan = health.lastScanAt;
  if (scan != null && now - scan > SCAN_OLD_MS) {
    return {
      tone: 'warn',
      label: 'Running, data is old',
      text: `The keeper is running, but it last read the open positions ${timeAgo(scan, now)}. Rescues wait for fresh data.`,
    };
  }
  return {
    tone: 'ok',
    label: 'Running',
    text:
      scan == null
        ? 'The keeper is running and payouts are on.'
        : `The keeper is running and payouts are on. It last read every open position ${timeAgo(scan, now)}.`,
  };
}
