import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from '@/lib/format';

type Variant = 'primary' | 'secondary' | 'ghost' | 'long' | 'short' | 'danger';
type Size = 'sm' | 'md' | 'lg';

const VARIANT: Record<Variant, string> = {
  // Soft fills and round ends. A button answers the pointer by changing tone, not by glowing or moving.
  primary:
    'bg-brand text-brand-ink font-semibold shadow-[0_1px_2px_rgb(64_64_182/0.25)] hover:bg-brand-400 active:bg-brand-600 disabled:bg-paper-750 disabled:text-ink-500 disabled:shadow-none',
  secondary:
    'bg-paper-850 text-ink-100 font-medium border border-paper-700 shadow-soft hover:bg-paper-800 hover:border-paper-600 disabled:text-ink-500 disabled:hover:bg-paper-850 disabled:hover:border-paper-700',
  ghost: 'text-ink-300 font-medium hover:text-ink-100 hover:bg-paper-750 disabled:text-ink-500',
  long: 'bg-up text-up-ink font-semibold hover:brightness-110 disabled:bg-paper-750 disabled:text-ink-500',
  short: 'bg-down text-down-ink font-semibold hover:brightness-110 disabled:bg-paper-750 disabled:text-ink-500',
  danger: 'bg-down-900 text-down font-medium hover:bg-down/15 disabled:bg-paper-750 disabled:text-ink-500',
};

const SIZE: Record<Size, string> = {
  sm: 'h-9 px-4 text-[13px] rounded-full gap-2',
  md: 'h-10 px-5 text-sm rounded-full gap-2',
  lg: 'h-12 px-7 text-[15px] rounded-full gap-2.5',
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
