import { cx } from '@/lib/format';

/**
 * How far an account stands from liquidation, as a ball resting on a soft
 * track: liquidation at the left end, safe at the right. The track is washed
 * in three soft zones (rose below the lift line, butter just above it, mint
 * beyond), and the lift line, where the pool steps in, is a small iris notch
 * with the mark's cup under it.
 *
 * The ball takes the colour of the zone it is in, so the reading is the same
 * whether you look at the colour or the place.
 */
/** The three zones, a shade deeper than the tile tints so they read on white. */
const ZONE = {
  rose: 'color-mix(in srgb, var(--color-rose-ink) 26%, var(--color-rose))',
  butter: 'color-mix(in srgb, var(--color-butter-ink) 24%, var(--color-butter))',
  mint: 'color-mix(in srgb, var(--color-mint-ink) 22%, var(--color-mint))',
};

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
  const warm = Math.min(0.98, t * 1.8);
  const atRisk = h != null && h <= t;
  const ring = h == null ? 'ring-paper-500' : atRisk ? 'ring-down' : h < warm ? 'ring-warn' : 'ring-up';
  const live = covered && !refundOnly;
  const sm = size === 'sm';
  // The ball sits inside the track's ends, never half off them.
  const place = h == null ? null : `calc(var(--b) / 2 + (100% - var(--b)) * ${h.toFixed(4)})`;

  return (
    <div className={className}>
      <div
        role="meter"
        aria-label="Distance from liquidation"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={h == null ? undefined : Math.round(h * 100)}
        aria-valuetext={h == null ? 'No cross-margin position' : `${Math.round(h * 100)}% of the way from liquidation to safe`}
        className={cx('relative', sm ? 'h-3.5 [--b:14px]' : 'h-5 [--b:20px]')}
      >
        {/* the track, in three soft zones */}
        <div
          className={cx('absolute inset-x-0 top-1/2 -translate-y-1/2 overflow-hidden rounded-full', sm ? 'h-1.5' : 'h-2.5')}
          style={{
            background: `linear-gradient(to right, ${ZONE.rose} 0 ${t * 100}%, ${ZONE.butter} ${t * 100}% ${warm * 100}%, ${ZONE.mint} ${warm * 100}% 100%)`,
          }}
        />
        {/* the lift line: a notch in the track */}
        <span
          aria-hidden="true"
          className={cx(
            'absolute top-1/2 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full',
            sm ? 'h-3' : 'h-4',
            live ? 'bg-brand' : 'bg-ink-500/60',
          )}
          style={{ left: `${t * 100}%` }}
        />
        {/* the account */}
        {place && (
          <span
            aria-hidden="true"
            className={cx(
              'absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-paper-850 shadow-[0_2px_6px_rgb(56_44_30/0.22)] ring-[3px] transition-[left] duration-500',
              ring,
              sm ? 'h-2.5 w-2.5 !ring-2' : 'h-3.5 w-3.5',
            )}
            style={{ left: place }}
          />
        )}
      </div>
      {!sm && (
        <div className="relative mt-1.5 h-4 text-[11.5px] font-medium">
          <span className="absolute left-0 text-rose-ink">Liquidation</span>
          {/* Starts under the notch, but never on top of the left label. */}
          <span
            className={cx('absolute -translate-x-1/2 whitespace-nowrap', live ? 'text-brand-400' : 'text-ink-500')}
            style={{ left: `max(${(t * 100).toFixed(2)}%, 6.6rem)` }}
          >
            {refundOnly ? 'Refund only' : covered ? 'Lift line' : 'Rescue point'}
          </span>
          <span className="absolute right-0 text-mint-ink">Safe</span>
        </div>
      )}
    </div>
  );
}
