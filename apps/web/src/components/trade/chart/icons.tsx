import type { SVGProps } from 'react';

/**
 * Icons for the chart's toolbar and legend, drawn the way the app's other
 * icons are: a 16 by 16 grid, one stroke weight, round ends, the text colour.
 */

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Base({ size = 16, children, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
}

/* ------------------------------ Chart types ------------------------------ */

/** Two solid candles. */
export function CandlesIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M4.5 1.5v2.5M4.5 10v3M11.5 3v2.5M11.5 11.5v3" />
      <rect x="2.75" y="4" width="3.5" height="6" rx="0.75" fill="currentColor" />
      <rect x="9.75" y="5.5" width="3.5" height="6" rx="0.75" fill="currentColor" />
    </Base>
  );
}

/** Two candles in outline. */
export function HollowIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M4.5 1.5v2.5M4.5 10v3M11.5 3v2.5M11.5 11.5v3" />
      <rect x="2.75" y="4" width="3.5" height="6" rx="0.75" />
      <rect x="9.75" y="5.5" width="3.5" height="6" rx="0.75" />
    </Base>
  );
}

/** Three candles stepping up evenly: the smoothed kind. */
export function HeikinIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M3 8v1M3 13.5v1M8 5v1M8 10.5v1M13 1.75v1M13 7.5v1.25" />
      <rect x="1.75" y="9" width="2.5" height="4.5" rx="0.6" fill="currentColor" />
      <rect x="6.75" y="6" width="2.5" height="4.5" rx="0.6" fill="currentColor" />
      <rect x="11.75" y="2.75" width="2.5" height="4.75" rx="0.6" fill="currentColor" />
    </Base>
  );
}

/** Two price bars, each with its open tick on the left and its close on the right. */
export function BarsIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M4.5 2.5v11M2.25 10.5H4.5M4.5 4.5h2.25M11.5 3v10.5M9.25 5.5h2.25M11.5 11h2.25" />
    </Base>
  );
}

export function LineIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M1.75 11.5l3.5-4 3 2.5 6-6.5" />
    </Base>
  );
}

/** A line with the space under it shaded. */
export function AreaIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M1.75 11.5l3.5-4 3 2.5 6-6.5v10.25H1.75z" fill="currentColor" stroke="none" opacity="0.28" />
      <path d="M1.75 11.5l3.5-4 3 2.5 6-6.5" />
    </Base>
  );
}

/** A line crossing a dotted level. */
export function BaselineIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M1.5 8h13" strokeDasharray="0.5 2.5" />
      <path d="M1.75 11.5c1.75 0 2.25-7 4.25-7s2.75 7 4.75 7 1.75-4.5 3.5-4.5" />
    </Base>
  );
}

/* -------------------------------- Toolbar -------------------------------- */

/** Two lines crossing, as a fast and a slow average do. */
export function IndicatorsIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M1.75 11.25c2.75 0 3.5-6.5 6.25-6.5s3 4.25 6.25 4.25" />
      <path d="M1.75 6c2.5 0 4 5.25 6.5 5.25s3.5-6 6-6" opacity="0.5" />
    </Base>
  );
}

export function CursorIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M4 2.25v10.5l2.75-2.6 1.6 3.6 1.5-.68-1.6-3.57H12z" />
    </Base>
  );
}

export function HLineIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M1.5 8h4.25M10.25 8h4.25" />
      <rect x="6" y="6" width="4" height="4" rx="0.75" />
    </Base>
  );
}

export function TrendIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M4.3 11.7l7.4-7.4" />
      <circle cx="3.25" cy="12.75" r="1.5" />
      <circle cx="12.75" cy="3.25" r="1.5" />
    </Base>
  );
}

export function RectIcon(p: IconProps) {
  return (
    <Base {...p}>
      <rect x="2.25" y="4" width="11.5" height="8" rx="1" />
    </Base>
  );
}

/** A ruler. */
export function MeasureIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M1.75 11l9.25-9.25 3.25 3.25L5 14.25z" />
      <path d="M5 8l1.5 1.5M7.25 5.75l1.5 1.5M9.5 3.5L11 5" />
    </Base>
  );
}

export function TrashIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4.25 4.25l.55 8.3c.04.53.48.95 1.02.95h4.36c.54 0 .98-.42 1.02-.95l.55-8.3M6.75 7v3.75M9.25 7v3.75" />
    </Base>
  );
}

export function CameraIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M2 5.75a1 1 0 0 1 1-1h1.75l.9-1.5h4.7l.9 1.5H13a1 1 0 0 1 1 1v5.75a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />
      <circle cx="8" cy="8.5" r="2.15" />
    </Base>
  );
}

/** Arrows to the corners: fill the window. */
export function ExpandIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M9.75 2.5h3.75v3.75M6.25 13.5H2.5V9.75M13.5 2.5L9.5 6.5M2.5 13.5l4-4" />
    </Base>
  );
}

/** Arrows to the middle: back to its place. */
export function CollapseIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M13.25 6.5H9.5V2.75M2.75 9.5H6.5v3.75M9.5 6.5l4-4M6.5 9.5l-4 4" />
    </Base>
  );
}

/** A turn back to the start: reset the view. */
export function ResetIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M13 8a5 5 0 1 1-1.55-3.62" />
      <path d="M13.25 2.25v3h-3" />
    </Base>
  );
}

export function MoreIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="3.25" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="12.75" cy="8" r="1.1" fill="currentColor" stroke="none" />
    </Base>
  );
}

export function ChevronIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M4 6l4 4 4-4" />
    </Base>
  );
}

export function CheckIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M3.25 8.5l3 3 6.5-7.25" />
    </Base>
  );
}

/* --------------------------------- Legend -------------------------------- */

export function EyeIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="1.9" />
    </Base>
  );
}

export function EyeOffIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M2.5 2.5l11 11" />
      <path d="M6.3 3.75c.54-.16 1.1-.25 1.7-.25 4.1 0 6.5 4.5 6.5 4.5s-.65 1.22-1.85 2.37M10.75 11.85c-.83.4-1.75.65-2.75.65-4.1 0-6.5-4.5-6.5-4.5s.9-1.68 2.55-2.95" />
      <path d="M6.65 6.65a1.9 1.9 0 0 0 2.7 2.7" />
    </Base>
  );
}

/** Two sliders: settings. */
export function SettingsIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M2 4.75h5.5M11 4.75h3M2 11.25h3M8.5 11.25H14" />
      <circle cx="9.25" cy="4.75" r="1.6" />
      <circle cx="6.75" cy="11.25" r="1.6" />
    </Base>
  );
}

export function CloseIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </Base>
  );
}

/** Three blips of different sizes: other traders' trades. */
export function BlipsIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="4.5" cy="10.5" r="2.25" />
      <circle cx="11" cy="5" r="2.75" />
      <circle cx="12" cy="12.25" r="1.25" fill="currentColor" stroke="none" />
    </Base>
  );
}

/** Bars growing in from a price axis on the right: the liquidation map. */
export function LiqMapIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M13.5 2.5v11" />
      <path d="M10.75 4.25h-3M10.75 7H3.5M10.75 9.75H6M10.75 12.5H8.75" />
    </Base>
  );
}

/** A ball lifted out of a cup: a rescue. */
export function LiftIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="8" cy="4.75" r="2.25" />
      <path d="M2.75 8.5a5.25 5.25 0 0 0 10.5 0" />
    </Base>
  );
}
