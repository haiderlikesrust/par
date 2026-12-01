import type { CSSProperties } from 'react';
import { cx } from '@/lib/format';

/**
 * The Parry mark: a strike comes down, meets the line, and is turned away.
 *
 * It is drawn like a letter of the wordmark, not a badge beside it: the same
 * heavy stroke, terminals cut flat like the capitals, a forward lean, and a
 * bar that sits on the baseline. The same motif marks the rescue point on
 * every health meter.
 */
const STRIKE = 'M2.2 5h7.6l5.9 9.6L27 0h8L19.8 19.8h-8.4z';
const LINE = 'M.7 22.8H29V28H.7z';
/** Both shapes lean with the italic wordmark. */
const LEAN = 'translate(3.9 0) skewX(-8)';
const VIEWBOX = '0 0 39.6 28';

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
      <g transform={LEAN}>
        <path d={STRIKE} />
        <path d={LINE} />
      </g>
    </svg>
  );
}

/** The mark on a lime tile, for app icons and other places that need a solid shape. */
export function LogoMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className={className}>
      <rect width="48" height="48" rx="12" fill="var(--color-lime)" />
      <g transform="translate(4.4 10)" fill="var(--color-lime-ink)">
        <g transform={LEAN}>
          <path d={STRIKE} />
          <path d={LINE} />
        </g>
      </g>
    </svg>
  );
}

/**
 * The lockup. `size` is the wordmark's font size; the mark is sized from it
 * so the two always share a baseline and a weight.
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
      className={cx('inline-flex items-baseline leading-none select-none', className)}
      style={{ fontSize: size, gap: '0.36em' }}
    >
      <LogoGlyph className="shrink-0 text-lime" style={{ height: '0.94em', width: 'auto' }} />
      <span
        className={cx('display text-fog-100 italic', compact && 'hidden min-[440px]:inline')}
        style={{ fontSize: '1em', letterSpacing: '-0.025em', lineHeight: 1 }}
      >
        PARRY
      </span>
    </span>
  );
}
