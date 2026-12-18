import type { ReactNode, SVGProps } from 'react';

/*
 * A few small line icons the safety-net pages need and the shared set does not
 * have. Drawn on the same 16-unit grid and stroke as `ui/icons`.
 */

type Props = SVGProps<SVGSVGElement> & { size?: number };

function Glyph({ size = 16, children, ...rest }: Props & { children: ReactNode }) {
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

/** An arrow turning back: money returned. */
export function RefundIcon(p: Props) {
  return (
    <Glyph {...p}>
      <path d="M5.5 3 2.5 6l3 3" />
      <path d="M2.5 6h7a4 4 0 0 1 0 8H7" />
    </Glyph>
  );
}

/** An arrow dropping into a tray: money arriving. */
export function InflowIcon(p: Props) {
  return (
    <Glyph {...p}>
      <path d="M8 1.75v7.5M5 6.5l3 3 3-3" />
      <path d="M2.25 10.5v1.75a1.5 1.5 0 0 0 1.5 1.5h8.5a1.5 1.5 0 0 0 1.5-1.5V10.5" />
    </Glyph>
  );
}

/** A pulse: things happening. */
export function PulseIcon(p: Props) {
  return (
    <Glyph {...p}>
      <path d="M1.5 8h3l1.6-4 3 8 1.6-4h3.8" />
    </Glyph>
  );
}

/** A tick: done, paid. */
export function TickIcon(p: Props) {
  return (
    <Glyph {...p}>
      <path d="m3.5 8.4 2.9 2.9 6.1-6.6" />
    </Glyph>
  );
}

/** A clock face: waiting, pace. */
export function ClockIcon(p: Props) {
  return (
    <Glyph {...p}>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.75V8l2.25 1.5" />
    </Glyph>
  );
}

/** A small rule book: the rules in force. */
export function RulesIcon(p: Props) {
  return (
    <Glyph {...p}>
      <rect x="3" y="1.75" width="10" height="12.5" rx="2" />
      <path d="M5.75 5.25h4.5M5.75 8h4.5M5.75 10.75h2.5" />
    </Glyph>
  );
}
