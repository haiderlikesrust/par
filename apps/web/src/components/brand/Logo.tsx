import type { CSSProperties } from 'react';
import { BRAND } from '@app/shared';
import { cx } from '@/lib/format';

/**
 * The Mayday mark: a square above a ball.
 *
 * It is one of the oldest distress signals at sea: a square flag with a ball
 * hung below it means "I need help", in any language, with no radio. Stood on
 * end it also reads as an exclamation mark. The same two shapes mark the point
 * on a health meter where the pool steps in.
 */
const SQUARE = { x: 0, y: 0, size: 17 };
const BALL = { cx: 8.5, cy: 26.5, r: 5.5 };
const VIEWBOX = '0 0 17 32';

function Shapes() {
  return (
    <>
      <rect x={SQUARE.x} y={SQUARE.y} width={SQUARE.size} height={SQUARE.size} />
      <circle cx={BALL.cx} cy={BALL.cy} r={BALL.r} />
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
      viewBox={VIEWBOX}
      fill="currentColor"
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

/** The mark on a signal tile, for app icons and other places that need a solid shape. */
export function LogoMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className={className}>
      <rect width="48" height="48" rx="6" fill="var(--color-signal)" />
      <g transform="translate(15.5 8)" fill="var(--color-signal-ink)">
        <Shapes />
      </g>
    </svg>
  );
}

/**
 * The lockup. `size` sets the scale; the mark is as tall as the wordmark's
 * capital, and the two share a middle, so they always stand on the same line.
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
      style={{ fontSize: size, gap: '0.34em' }}
    >
      <LogoGlyph className="shrink-0 text-signal" style={{ height: '0.8em', width: 'auto' }} />
      <span
        className={cx('display text-chalk-100', compact && 'hidden min-[440px]:inline')}
        // In this face the middle of a line is the middle of a capital, which is what the mark is centred on.
        style={{ fontSize: '1.14em', fontWeight: 700, letterSpacing: '-0.02em', lineHeight: 1 }}
      >
        {BRAND.name}
      </span>
    </span>
  );
}
