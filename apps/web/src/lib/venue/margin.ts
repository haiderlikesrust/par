import { needsRescue, type CrossSnapshot, type ProtectionConfig } from '@app/shared';

/**
 * How close a cross account is to the point where the pool would step in.
 *
 *   calm  more room than a rescue would restore
 *   near  less room than that, but not yet at the line
 *   line  at or past the Mayday line: the point a rescue is tried at
 */
export type MarginAlarm = 'calm' | 'near' | 'line';

/**
 * Dollars that would bring the account back to the room the rules aim for:
 * the same target a rescue restores (`targetBufferPct`, and the target margin
 * ratio). Unlike a rescue it is not held under the margin the positions
 * require: the pool's money may not sit where it could be withdrawn, the
 * trader's own money may. Zero with no cross position, or with room to spare.
 */
export function marginShortfall(s: CrossSnapshot | null | undefined, cfg: ProtectionConfig): number {
  if (!s || !(s.notional > 0) || !(s.maintenanceMargin > 0)) return 0;
  const forBuffer = s.maintenanceMargin + (cfg.targetBufferPct / 100) * s.notional;
  const forRatio = s.maintenanceMargin / cfg.targetRatio;
  const short = Math.max(forBuffer, forRatio) - s.accountValue;
  return Number.isFinite(short) && short > 0 ? short : 0;
}

/**
 * Rounds an amount up to a figure a person would type: whole dollars, and
 * above a hundred to two leading digits (372.4 becomes 380). Never down: a
 * suggestion that falls short of its own target would be a wrong one.
 */
export function roundUpTidy(usd: number): number {
  if (!(usd > 0) || !Number.isFinite(usd)) return 0;
  const step = 10 ** Math.max(0, Math.floor(Math.log10(usd)) - 1);
  // The small subtraction keeps 380 from becoming 390 over a float's last digit.
  return Math.ceil(usd / step - 1e-9) * step;
}

/** The deposit to suggest for an account short of room: the shortfall, tidied. Zero when none is needed. */
export function suggestedMargin(s: CrossSnapshot | null | undefined, cfg: ProtectionConfig): number {
  return roundUpTidy(marginShortfall(s, cfg));
}

export function marginAlarm(s: CrossSnapshot | null | undefined, cfg: ProtectionConfig): MarginAlarm {
  if (!s || !(s.notional > 0) || !(s.maintenanceMargin > 0)) return 'calm';
  if (needsRescue(s, cfg)) return 'line';
  return marginShortfall(s, cfg) > 0 ? 'near' : 'calm';
}
