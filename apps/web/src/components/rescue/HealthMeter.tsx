import { cx } from '@/lib/format';

/**
 * Margin health from liquidation (left) to safe (right), with the Mayday
 * line: the point where the pool steps in. It is the one thing a holder
 * should be able to read at a glance.
 *
 * Green, amber and red say how the account is doing. Orange is Mayday: it
 * marks the line only when the pool would really act there.
 */
export function HealthMeter({
  health,
  trigger,
  covered,
  refundOnly = false,
  size = 'md',
  className,
}: {
  /** 0 liquidation … 1 safe. Null when there is no cross position. */
  health: number | null;
  /** Where the rescue fires, on the same scale. */
  trigger: number;
  /** Whether the pool would act for this wallet. */
  covered: boolean;
  /** The account's leverage leaves a rescue no room: the line is where one would have been. */
  refundOnly?: boolean;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const h = health == null ? null : Math.min(1, Math.max(0, health));
  const t = Math.min(0.95, Math.max(0.03, trigger));
  const atRisk = h != null && h <= t;
  const tone = h == null ? 'bg-deep-600' : atRisk ? 'bg-down' : h < t * 1.8 ? 'bg-warn' : 'bg-up';
  const pct = h == null ? 0 : Math.max(1.5, h * 100);
  const live = covered && !refundOnly;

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
        className={cx('relative rounded-xs bg-deep-700', size === 'sm' ? 'h-1.5' : 'h-2.5')}
      >
        <div
          className={cx('absolute inset-y-0 left-0 rounded-xs transition-[width,background-color] duration-500', tone)}
          style={{ width: `${pct}%` }}
        />
        {/* the Mayday line */}
        <span
          className={cx(
            'absolute w-0.5',
            size === 'sm' ? '-top-1 -bottom-1' : '-top-1.5 -bottom-1.5',
            live ? 'bg-signal' : 'bg-chalk-500',
          )}
          style={{ left: `${t * 100}%` }}
        />
      </div>
      {size === 'md' && (
        <div className="relative mt-2 h-4 text-[11px] font-medium">
          <span className="absolute left-0 text-down">Liq.</span>
          {/* Starts at the tick, but never on top of the "Liq." label. */}
          <span
            className={cx('absolute whitespace-nowrap', live ? 'text-signal-400' : 'text-chalk-500')}
            style={{ left: `max(${(t * 100).toFixed(2)}%, 2.6rem)` }}
          >
            {refundOnly ? 'Refund only' : covered ? 'Mayday line' : 'Rescue point'}
          </span>
          <span className="absolute right-0 text-chalk-500">Safe</span>
        </div>
      )}
    </div>
  );
}
