import { cx } from '@/lib/format';

/**
 * Margin health from liquidation (left) to safe (right), with the Parry
 * line: the point where the pool steps in. It is the brand mark as a UI
 * control, and the one thing a holder should be able to read at a glance.
 */
export function HealthMeter({
  health,
  trigger,
  shielded,
  size = 'md',
  className,
}: {
  /** 0 liquidation … 1 safe. Null when there is no cross position. */
  health: number | null;
  /** Where the rescue fires, on the same scale. */
  trigger: number;
  /** Whether Parry would act for this wallet. */
  shielded: boolean;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const h = health == null ? null : Math.min(1, Math.max(0, health));
  const t = Math.min(0.95, Math.max(0.03, trigger));
  const atRisk = h != null && h <= t;
  const tone = h == null ? 'bg-ink-600' : atRisk ? 'bg-down' : h < t * 1.8 ? 'bg-warn' : 'bg-up';
  const pct = h == null ? 0 : Math.max(1.5, h * 100);

  return (
    <div className={className}>
      <div
        role="meter"
        aria-label="Margin health"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={h == null ? undefined : Math.round(h * 100)}
        aria-valuetext={
          h == null
            ? 'No cross-margin position'
            : `${Math.round(h * 100)}% of the way from liquidation to safe`
        }
        className={cx('relative rounded-full bg-ink-700', size === 'sm' ? 'h-1.5' : 'h-2.5')}
      >
        <div
          className={cx('absolute inset-y-0 left-0 rounded-full transition-[width,background-color] duration-500', tone)}
          style={{ width: `${pct}%` }}
        />
        {/* the Parry line */}
        <span
          className={cx(
            'absolute w-0.5 rounded-full',
            size === 'sm' ? '-top-1 -bottom-1' : '-top-1.5 -bottom-1.5',
            shielded ? 'bg-lime shadow-[0_0_8px_rgb(200_255_46/0.7)]' : 'bg-fog-500',
          )}
          style={{ left: `${t * 100}%` }}
        />
      </div>
      {size === 'md' && (
        <div className="relative mt-2 h-4 text-[10px] tracking-wider uppercase">
          <span className="absolute left-0 text-down">Liq.</span>
          {/* Starts at the tick, but never on top of the "Liq." label. */}
          <span
            className={cx('absolute whitespace-nowrap', shielded ? 'text-lime' : 'text-fog-500')}
            style={{ left: `max(${(t * 100).toFixed(2)}%, 2.4rem)` }}
          >
            {shielded ? 'Parry steps in' : 'Rescue point'}
          </span>
          <span className="absolute right-0 text-fog-500">Safe</span>
        </div>
      )}
    </div>
  );
}
