import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from '@/lib/format';

type Variant = 'primary' | 'secondary' | 'ghost' | 'long' | 'short' | 'danger';
type Size = 'sm' | 'md' | 'lg';

const VARIANT: Record<Variant, string> = {
  // A lit top edge at rest; on hover the button glows, on press it sinks a pixel.
  primary:
    'bg-lime text-lime-ink font-semibold shadow-[inset_0_1px_0_rgb(255_255_255/0.45)] hover:bg-lime-400 hover:shadow-[inset_0_1px_0_rgb(255_255_255/0.45),0_0_0_1px_rgb(200_255_46/0.35),0_10px_32px_-8px_rgb(200_255_46/0.5)] active:translate-y-px active:bg-lime-600 disabled:bg-ink-700 disabled:text-fog-500 disabled:shadow-none disabled:translate-y-0',
  secondary:
    'bg-ink-800 text-fog-100 border border-ink-600 shadow-[inset_0_1px_0_rgb(255_255_255/0.05)] hover:bg-ink-750 hover:border-ink-500 active:translate-y-px disabled:text-fog-500 disabled:hover:bg-ink-800 disabled:translate-y-0',
  ghost: 'text-fog-300 hover:text-fog-100 hover:bg-ink-800 disabled:text-fog-500',
  long: 'bg-up text-lime-ink font-semibold hover:brightness-110 disabled:bg-ink-700 disabled:text-fog-500',
  short: 'bg-down text-white font-semibold hover:brightness-110 disabled:bg-ink-700 disabled:text-fog-500',
  danger:
    'bg-down-900 text-down border border-down/30 hover:bg-down/20 disabled:text-fog-500 disabled:border-ink-700',
};

const SIZE: Record<Size, string> = {
  sm: 'h-9 px-3.5 text-[13px] rounded-md gap-2',
  md: 'h-10 px-4 text-sm rounded-md gap-2',
  lg: 'h-12 px-6 text-[15px] rounded-md gap-2.5',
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
    'inline-flex items-center justify-center whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform] duration-150 select-none',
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
