import type { SVGProps } from 'react';

/** The few line icons only the docs use, drawn like the app's own set (16 grid, 1.5 stroke). */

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

/** A triangle with a mark: worth knowing before you rely on it. */
export function WarnIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M7.13 2.6a1 1 0 0 1 1.74 0l5.4 9.4a1 1 0 0 1-.87 1.5H2.6a1 1 0 0 1-.87-1.5Z" />
      <path d="M8 6.4v2.8M8 11.3h.01" />
    </Base>
  );
}

/** A round i: a note. */
export function InfoIcon(p: IconProps) {
  return (
    <Base {...p}>
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 7.3v3.6M8 5.1h.01" />
    </Base>
  );
}

export function CheckIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M3.5 8.4 6.6 11.5 12.5 4.8" />
    </Base>
  );
}

export function CrossIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
    </Base>
  );
}

/** A small keypad: work it out. */
export function CalcIcon(p: IconProps) {
  return (
    <Base {...p}>
      <rect x="3" y="1.75" width="10" height="12.5" rx="2" />
      <path d="M5.5 4.75h5" />
      <circle cx="5.75" cy="8.25" r="0.55" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8.25" r="0.55" fill="currentColor" stroke="none" />
      <circle cx="10.25" cy="8.25" r="0.55" fill="currentColor" stroke="none" />
      <circle cx="5.75" cy="11" r="0.55" fill="currentColor" stroke="none" />
      <circle cx="8" cy="11" r="0.55" fill="currentColor" stroke="none" />
      <circle cx="10.25" cy="11" r="0.55" fill="currentColor" stroke="none" />
    </Base>
  );
}
