import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from '@/lib/format';

type Variant = 'primary' | 'secondary' | 'ghost' | 'long' | 'short' | 'danger';
type Size = 'sm' | 'md' | 'lg';

const VARIANT: Record<Variant, string> = {
  // Flat fills. A button answers the pointer by changing tone, not by glowing or moving.
  primary:
    'bg-signal text-signal-ink font-semibold hover:bg-signal-400 active:bg-signal-600 disabled:bg-deep-700 disabled:text-chalk-500',
  secondary:
    'bg-deep-800 text-chalk-100 border border-deep-700 hover:bg-deep-750 hover:border-deep-600 disabled:text-chalk-500 disabled:hover:bg-deep-800 disabled:hover:border-deep-700',
  ghost: 'text-chalk-300 hover:text-chalk-100 hover:bg-deep-800 disabled:text-chalk-500',
  long: 'bg-up text-up-ink font-semibold hover:brightness-110 disabled:bg-deep-700 disabled:text-chalk-500',
  short: 'bg-down text-white font-semibold hover:brightness-110 disabled:bg-deep-700 disabled:text-chalk-500',
  danger: 'bg-down/12 text-down hover:bg-down/20 disabled:bg-deep-800 disabled:text-chalk-500',
};

const SIZE: Record<Size, string> = {
  sm: 'h-9 px-4 text-[13px] rounded-md gap-2',
  md: 'h-10 px-4.5 text-sm rounded-md gap-2',
  lg: 'h-12 px-6 text-[15px] rounded-lg gap-2.5',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  block?: boolean;
  loading?: boolean;
  children: ReactNode;
}

export function buttonClass(variant: Variant = 'secondary', size: Size = 'md', block = false): string {
  return cx(
    'inline-flex items-center justify-center whitespace-nowrap transition-[color,background-color,border-color,filter] duration-200 select-none',
    VARIANT[variant],
    SIZE[size],
    block && 'w-full',
  );
}

export function Button({
  variant = 'secondary',
  size = 'md',
  block,
  loading,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(buttonClass(variant, size, block), className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading && <Spinner />}
      {children}
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg
      className={cx('h-4 w-4 animate-spin', className)}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
