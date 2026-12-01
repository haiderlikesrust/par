import { C, display } from '../theme';

/**
 * The Parry mark, same geometry as apps/web/src/components/brand/Logo.tsx:
 * a strike comes down, meets the line, and is turned away.
 */
export const STRIKE = 'M2.2 5h7.6l5.9 9.6L27 0h8L19.8 19.8h-8.4z';
export const LINE = 'M1.9 22.8h28.3L29 28H.7z';
export const MARK_W = 36;
export const MARK_H = 28;
/** Bottom vertex of the strike, in mark units (centre of its flat tip). */
export const STRIKE_TIP = { x: 15.6, y: 19.8 };
/** The bar of the mark, in mark units. */
export const BAR = { x0: 0.7, x1: 30.2, y0: 22.8, y1: 28, cy: 25.4 };

export const Mark: React.FC<{
  height: number;
  color?: string;
  style?: React.CSSProperties;
  /** SVG transform attributes, in mark units. */
  strikeTransform?: string;
  lineTransform?: string;
  strikeOpacity?: number;
}> = ({ height, color = C.lime, style, strikeTransform, lineTransform, strikeOpacity = 1 }) => (
  <svg
    viewBox={`0 0 ${MARK_W} ${MARK_H}`}
    width={(height * MARK_W) / MARK_H}
    height={height}
    fill={color}
    style={{ display: 'block', overflow: 'visible', ...style }}
  >
    <path d={STRIKE} transform={strikeTransform} opacity={strikeOpacity} />
    <path d={LINE} transform={lineTransform} />
  </svg>
);

/** Wordmark type: the display cut with the lockup's slightly looser tracking. */
export const wordmarkStyle = (size: number): React.CSSProperties =>
  display(size, { letterSpacing: '-0.025em', lineHeight: 1, color: C.text });

/**
 * Lockup rules (used by the logo bug and the end card): the mark in lime,
 * then PARRY, sharing a baseline. The mark's height is 0.94 of the wordmark's
 * font size and the gap between them is 0.36em.
 */
export const LOCKUP = { markRatio: 0.94, gapEm: 0.36 } as const;

/** Scale about a point, as an SVG transform string. */
export const scaleAbout = (ox: number, oy: number, sx: number, sy: number = sx): string =>
  `translate(${ox} ${oy}) scale(${sx} ${sy}) translate(${-ox} ${-oy})`;
