import type { CSSProperties } from 'react';
import { BRAND } from '@app/shared';
import { cx } from '@/lib/format';

/**
 * The Liftd mark: a ball held up above a soft curve.
 *
 * The ball is a position; the curve is the pool under it. They never touch:
 * the position is lifted, not caught. Drawn on a 32-unit square so it sits
 * well in a tile, a tab icon and beside the wordmark alike.
 */
export const MARK = {
  viewBox: '0 0 32 32',
  ball: { cx: 16, cy: 10.5, r: 5.25 },
  /** A half circle opening upward, drawn as a thick round-capped stroke. */
  cup: 'M6.25 15.5a9.75 9.75 0 0 0 19.5 0',
  stroke: 4.5,
} as const;

function Shapes({ ink = 'currentColor' }: { ink?: string }) {
  return (
    <>
      <circle cx={MARK.ball.cx} cy={MARK.ball.cy} r={MARK.ball.r} fill={ink} />
      <path d={MARK.cup} fill="none" stroke={ink} strokeWidth={MARK.stroke} strokeLinecap="round" />
    </>
  );
}

/** The mark alone, in the current text color, on nothing. */
export function LogoGlyph({
  className,
  style,
  title,
}: {
  className?: string;
  style?: CSSProperties;
  title?: string;
}) {
  return (
    <svg
      viewBox={MARK.viewBox}
      className={className}
      style={style}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <Shapes />
    </svg>
  );
}

/** The mark on a soft iris tile, for app icons and other places that need a solid shape. */
export function LogoMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className={className}>
      <rect width="48" height="48" rx="14" fill="var(--color-brand)" />
      <g transform="translate(9 9.5) scale(0.9375)">
        <Shapes ink="var(--color-brand-ink)" />
      </g>
    </svg>
  );
}

/**
 * The lockup: the mark on its own, in iris, on nothing, and the name in lower
 * case beside it. `size` sets the scale; the mark is a little taller than the
 * name's letters, and the two share a middle, so they stand on the same line.
 */
export function Logo({
  size = 22,
  className,
  compact,
}: {
  size?: number;
  className?: string;
  /** Drop the wordmark on very narrow screens, where the nav needs the room. */
  compact?: boolean;
}) {
  return (
    <span
      className={cx('inline-flex items-center leading-none select-none', className)}
      style={{ fontSize: size, gap: '0.3em' }}
    >
      <LogoGlyph className="shrink-0 text-brand" style={{ height: '1.45em', width: '1.45em', marginRight: '-0.08em' }} />
      <span
        className={cx('display text-ink-100', compact && 'hidden min-[440px]:inline')}
        style={{ fontSize: '1.08em', fontWeight: 700, letterSpacing: '-0.045em', lineHeight: 1 }}
      >
        {BRAND.name.toLowerCase()}
      </span>
    </span>
  );
}
