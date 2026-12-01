import type { SVGProps } from 'react';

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

/** Two candles. */
export function TradeIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M4.5 1.5v2.5M4.5 10v3M11.5 3v2.5M11.5 11.5v3" />
      <rect x="2.75" y="4" width="3.5" height="6" rx="0.75" />
      <rect x="9.75" y="5.5" width="3.5" height="6" rx="0.75" />
    </Base>
  );
}

export function ShieldIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M8 1.6 2.6 3.7v3.9c0 3.2 2.2 5.6 5.4 6.8 3.2-1.2 5.4-3.6 5.4-6.8V3.7L8 1.6Z" />
      <path d="m5.7 7.9 1.7 1.7 3-3.4" />
    </Base>
  );
}

/** Bars above and below a line: longs and shorts, side by side. */
export function PositionsIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M1.75 8h12.5" />
      <rect x="3" y="3.5" width="2.5" height="4.5" rx="0.6" />
      <rect x="6.75" y="8" width="2.5" height="4.5" rx="0.6" />
      <rect x="10.5" y="1.75" width="2.5" height="6.25" rx="0.6" />
    </Base>
  );
}

/** A line of people waiting: the first is marked. */
export function QueueIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M6.5 4h7M6.5 8h7M6.5 12h7" />
      <circle cx="3" cy="4" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="3" cy="8" r="1.1" />
      <circle cx="3" cy="12" r="1.1" />
    </Base>
  );
}

export function CoinIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="8" cy="8" r="6.2" />
      <path d="m5.6 6.4 1.9 3.1 3.1-4M5.4 11h5.2" />
    </Base>
  );
}

/** An open book. */
export function DocsIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M8 4.2C6.6 3.2 4.6 2.8 2.2 3v9.2c2.4-.2 4.4.2 5.8 1.2 1.4-1 3.4-1.4 5.8-1.2V3c-2.4-.2-4.4.2-5.8 1.2Z" />
      <path d="M8 4.2v9.2" />
    </Base>
  );
}

/** The X mark, for the link to Parry's account. Filled, unlike the line icons. */
export function XIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...rest}>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

export function WalletIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M2.2 4.6A1.6 1.6 0 0 1 3.8 3h7.6v2.2" />
      <rect x="2.2" y="5.2" width="11.6" height="8" rx="1.6" />
      <path d="M11 9.2h.01" strokeWidth="2" />
    </Base>
  );
}

export function ChevronDown(p: IconProps) {
  return (
    <Base {...p}>
      <path d="m4 6 4 4 4-4" />
    </Base>
  );
}

export function ArrowUpRight(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M5 11 11 5M6 5h5v5" />
    </Base>
  );
}
