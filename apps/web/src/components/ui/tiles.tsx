import type { ComponentPropsWithoutRef, ElementType, ReactNode } from 'react';
import { cx } from '@/lib/format';

/*
 * The building blocks every Liftd page is made of: a page with a plain title,
 * and soft bento tiles under it. A tile is white on the paper, or washed in
 * one pastel to group a kind of thing; it never carries a border and a tint
 * at once.
 */

/* ---------------------------------- Page --------------------------------- */

const WIDTH = {
  /** Most pages. */
  default: 'max-w-[1180px]',
  /** A page that reads like an article. */
  narrow: 'max-w-[880px]',
  /** Tables and dense lists that want the room. */
  wide: 'max-w-[1400px]',
} as const;

/** The content column of an app page, with the page's own padding. */
export function Page({
  children,
  width = 'default',
  className,
}: {
  children: ReactNode;
  width?: keyof typeof WIDTH;
  className?: string;
}) {
  return (
    <div className={cx('mx-auto w-full px-4 pt-5 pb-14 sm:px-6 sm:pt-7 lg:px-8', WIDTH[width], className)}>
      {children}
    </div>
  );
}

/** A page's title: a short plain name, one line on what the page is for, and the page's own actions on the right. */
export function PageHeader({
  title,
  description,
  actions,
  icon,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** A small tinted badge before the title, usually an `IconBadge`. */
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cx('flex flex-wrap items-end justify-between gap-x-6 gap-y-4 pb-6 sm:pb-8', className)}>
      <div className="flex min-w-0 items-start gap-4">
        {icon && <div className="mt-0.5 hidden shrink-0 sm:block">{icon}</div>}
        <div className="min-w-0">
          <h1 className="text-[26px] leading-tight font-semibold tracking-[-0.025em] text-ink-100 sm:text-[30px]">
            {title}
          </h1>
          {description && (
            <p className="mt-1.5 max-w-2xl text-[14.5px] leading-relaxed text-pretty text-ink-400">{description}</p>
          )}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/* ---------------------------------- Tile --------------------------------- */

export type Tint = 'white' | 'iris' | 'peach' | 'mint' | 'sky' | 'butter' | 'rose' | 'sand';

const TINT: Record<Tint, string> = {
  white: 'bg-paper-850 border border-paper-700/80 shadow-surface',
  iris: 'bg-iris',
  peach: 'bg-peach',
  mint: 'bg-mint',
  sky: 'bg-sky',
  butter: 'bg-butter',
  rose: 'bg-rose',
  sand: 'bg-paper-750',
};

/** The ink that goes with each tint: for an icon or a label set on it. */
export const TINT_INK: Record<Tint, string> = {
  white: 'text-ink-300',
  iris: 'text-iris-ink',
  peach: 'text-peach-ink',
  mint: 'text-mint-ink',
  sky: 'text-sky-ink',
  butter: 'text-butter-ink',
  rose: 'text-rose-ink',
  sand: 'text-ink-300',
};

/** The tint as a fill only, for a badge or a chip. */
export const TINT_BG: Record<Tint, string> = {
  white: 'bg-paper-750',
  iris: 'bg-iris',
  peach: 'bg-peach',
  mint: 'bg-mint',
  sky: 'bg-sky',
  butter: 'bg-butter',
  rose: 'bg-rose',
  sand: 'bg-paper-750',
};

type TileProps<E extends ElementType> = {
  as?: E;
  tint?: Tint;
  /** `none` for a tile whose content runs to its edges, such as a table. */
  pad?: 'none' | 'sm' | 'md' | 'lg';
  /** Rises a little under the pointer: for a tile that is a link. */
  interactive?: boolean;
  className?: string;
  children?: ReactNode;
} & Omit<ComponentPropsWithoutRef<E>, 'as' | 'className' | 'children'>;

const PAD = { none: '', sm: 'p-4', md: 'p-5 sm:p-6', lg: 'p-6 sm:p-8' } as const;

/** A soft rounded tile: white with a hairline, or washed in one pastel. */
export function Tile<E extends ElementType = 'div'>({
  as,
  tint = 'white',
  pad = 'md',
  interactive,
  className,
  children,
  ...rest
}: TileProps<E>) {
  const As: ElementType = as ?? 'div';
  return (
    <As className={cx('relative min-w-0 rounded-tile', TINT[tint], PAD[pad], interactive && 'lift', className)} {...rest}>
      {children}
    </As>
  );
}

/** A round tinted badge holding an icon. */
export function IconBadge({
  tint = 'iris',
  size = 'md',
  children,
  className,
}: {
  tint?: Tint;
  size?: 'sm' | 'md' | 'lg';
  children: ReactNode;
  className?: string;
}) {
  const box = size === 'sm' ? 'h-7 w-7' : size === 'lg' ? 'h-12 w-12' : 'h-9 w-9';
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-full',
        box,
        TINT_BG[tint],
        TINT_INK[tint],
        className,
      )}
    >
      {children}
    </span>
  );
}

/** The top line of a tile: what it is, and an optional link or control on the right. */
export function TileHead({
  title,
  icon,
  action,
  sub,
  className,
}: {
  title: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  sub?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('flex items-start justify-between gap-3', className)}>
      <div className="flex min-w-0 items-center gap-2.5">
        {icon}
        <div className="min-w-0">
          <h2 className="truncate text-[14.5px] font-semibold text-ink-100">{title}</h2>
          {sub && <p className="mt-0.5 text-[12.5px] leading-snug text-ink-500">{sub}</p>}
        </div>
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}

/** One big figure with its label: the number a tile is about. */
export function Figure({
  label,
  value,
  sub,
  size = 'md',
  className,
  valueClassName,
}: {
  label?: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  valueClassName?: string;
}) {
  const text = size === 'lg' ? 'text-[40px] sm:text-[46px]' : size === 'sm' ? 'text-[22px]' : 'text-[30px]';
  return (
    <div className={cx('min-w-0', className)}>
      {label && <div className="text-[12.5px] font-medium text-ink-500">{label}</div>}
      <div className={cx('num mt-1 truncate leading-none font-semibold tracking-[-0.03em] text-ink-100', text, valueClassName)}>
        {value}
      </div>
      {sub && <div className="mt-2 text-[12.5px] leading-snug text-ink-500">{sub}</div>}
    </div>
  );
}

/** A soft list row: rounded, no rules between rows, a fill under the pointer when it is a link. */
export function Row<E extends ElementType = 'div'>({
  as,
  className,
  children,
  interactive,
  ...rest
}: {
  as?: E;
  className?: string;
  children?: ReactNode;
  interactive?: boolean;
} & Omit<ComponentPropsWithoutRef<E>, 'as' | 'className' | 'children'>) {
  const As: ElementType = as ?? 'div';
  return (
    <As
      className={cx(
        'flex min-w-0 items-center gap-3 rounded-[16px] px-3 py-2.5',
        interactive && 'transition-colors hover:bg-paper-750',
        className,
      )}
      {...rest}
    >
      {children}
    </As>
  );
}

/** A heading between groups of tiles on a long page. */
export function SectionTitle({
  title,
  sub,
  action,
  className,
}: {
  title: ReactNode;
  sub?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('flex flex-wrap items-end justify-between gap-3 pt-10 pb-4', className)}>
      <div>
        <h2 className="text-[18px] font-semibold tracking-[-0.015em] text-ink-100">{title}</h2>
        {sub && <p className="mt-1 max-w-2xl text-[13.5px] leading-relaxed text-ink-500">{sub}</p>}
      </div>
      {action}
    </div>
  );
}

/** A thin rounded bar that fills from the left: progress, a share, a distance. */
export function Meter({
  value,
  tone = 'brand',
  className,
  label,
}: {
  /** 0 to 1. */
  value: number;
  tone?: 'brand' | 'up' | 'down' | 'warn' | 'ink';
  className?: string;
  label?: string;
}) {
  const fill = { brand: 'bg-brand', up: 'bg-up', down: 'bg-down', warn: 'bg-warn', ink: 'bg-ink-300' }[tone];
  const v = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  return (
    <div
      role={label ? 'meter' : undefined}
      aria-label={label}
      aria-valuemin={label ? 0 : undefined}
      aria-valuemax={label ? 100 : undefined}
      aria-valuenow={label ? Math.round(v * 100) : undefined}
      className={cx('h-2 overflow-hidden rounded-full bg-paper-700/70', className)}
    >
      <div className={cx('h-full rounded-full transition-[width] duration-500', fill)} style={{ width: `${v * 100}%` }} />
    </div>
  );
}
