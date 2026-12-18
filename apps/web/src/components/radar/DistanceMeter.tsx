import type { PositionView } from '@app/shared';
import { HealthMeter } from '@/components/rescue/HealthMeter';
import { LINE_AT, placeOf } from './distance';

/** One position's distance from liquidation as a small health meter, on the same scale as the live strip. */
export function DistanceMeter({
  p,
  line,
  className,
}: {
  p: Pick<PositionView, 'distancePct' | 'reach'>;
  /** The lift line, in percent from liquidation. */
  line: number;
  className?: string;
}) {
  return (
    <HealthMeter
      size="sm"
      health={p.distancePct == null ? null : placeOf(p.distancePct, line)}
      trigger={LINE_AT}
      covered={p.reach === 'rescue'}
      refundOnly={p.reach === 'refund'}
      className={className}
    />
  );
}
