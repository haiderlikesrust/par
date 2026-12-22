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

/** A coin stamped with the mark: the ball above the curve. */
export function CoinIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="8" cy="8" r="6.2" />
      <circle cx="8" cy="6.3" r="1.3" fill="currentColor" stroke="none" />
      <path d="M5.4 8.4a2.6 2.6 0 0 0 5.2 0" />
    </Base>
  );
}

/** A radar scope: two rings, the arm, and one thing it has found. */
export function RadarIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="8" cy="8" r="6.2" />
      <circle cx="8" cy="8" r="2.9" />
      <path d="M8 8 12.4 3.6" />
      <circle cx="4.9" cy="10.6" r="0.9" fill="currentColor" stroke="none" />
    </Base>
  );
}

/** A ball held up above a curve: the lift. */
export function RescueIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="8" cy="5.2" r="2.4" />
      <path d="M2.9 8.6a5.1 5.1 0 0 0 10.2 0" />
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

/** The X mark, for the link to the project's account. Filled, unlike the line icons. */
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

/** An arrow leaving a tray: send this somewhere. */
export function ShareIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M8 10V2.4M5.3 5 8 2.3 10.7 5" />
      <path d="M3 8.6v3.3a1.6 1.6 0 0 0 1.6 1.6h6.8a1.6 1.6 0 0 0 1.6-1.6V8.6" />
    </Base>
  );
}

/** A ledger page with a tick: figures that have been checked. */
export function ProofIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M3.5 2h9v12l-2.25-1.4L8 14l-2.25-1.4L3.5 14Z" />
      <path d="m5.9 7.4 1.6 1.6 2.8-3.2" />
    </Base>
  );
}

/** A winners' stand: three steps, the middle one highest. */
export function LeadersIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M1.75 13.5V9.5h4V5h4.5v3h4v5.5Z" />
      <path d="M5.75 9.5v4M10.25 8v5.5" />
    </Base>
  );
}

/** A person: your own page. */
export function MeIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="8" cy="5.4" r="2.6" />
      <path d="M2.8 13.8c.6-2.6 2.6-4 5.2-4s4.6 1.4 5.2 4" />
    </Base>
  );
}

/** Three dots: the rest of the pages. */
export function MoreIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="3" cy="8" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="13" cy="8" r="1.15" fill="currentColor" stroke="none" />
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

/** A magnifying glass: look someone up. */
export function SearchIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.2 10.2 3.3 3.3" />
    </Base>
  );
}

/** A magnifying glass over a list: the explorer. */
export function ExplorerIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M2 3.5h6M2 7h3M2 10.5h3" />
      <circle cx="9.75" cy="8.75" r="3" />
      <path d="m12 11 2.25 2.25" />
    </Base>
  );
}

/** A pencil: change something. */
export function EditIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M10.75 2.75 13.25 5.25 5.5 13H3v-2.5Z" />
      <path d="m9.25 4.25 2.5 2.5" />
    </Base>
  );
}

/** Two sheets: copy. */
export function CopyIcon(p: IconProps) {
  return (
    <Base {...p}>
      <rect x="5.25" y="5.25" width="8" height="8" rx="1.5" />
      <path d="M10.75 5.25v-1a1.5 1.5 0 0 0-1.5-1.5h-5a1.5 1.5 0 0 0-1.5 1.5v5a1.5 1.5 0 0 0 1.5 1.5h1" />
    </Base>
  );
}

/** Dark mode. */
export function MoonIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M13.5 9.4A5.75 5.75 0 0 1 6.6 2.5a5.75 5.75 0 1 0 6.9 6.9z" />
    </Base>
  );
}

/** Light mode. */
export function SunIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.5v1.25M8 13.25v1.25M1.5 8h1.25M13.25 8h1.25M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9" />
    </Base>
  );
}
