'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { TierId } from '@parry/shared';
import { cx } from '@/lib/format';

/* --------------------------------- Pill ---------------------------------- */

type Tone = 'neutral' | 'lime' | 'warn' | 'down' | 'bronze' | 'silver' | 'gold';

const TONE: Record<Tone, string> = {
  neutral: 'bg-ink-800 text-fog-300 border-ink-600',
  lime: 'bg-lime-900 text-lime border-lime/30',
  warn: 'bg-warn-900 text-warn border-warn/30',
  down: 'bg-down-900 text-down border-down/30',
  bronze: 'bg-bronze/10 text-bronze border-bronze/30',
  silver: 'bg-silver/10 text-silver border-silver/30',
  gold: 'bg-gold/10 text-gold border-gold/30',
};

export function Pill({
  tone = 'neutral',
  children,
  className,
  dot,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  dot?: boolean;
}) {
  return (
    <span
      className={cx(
        'inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium tracking-wide whitespace-nowrap',
        TONE[tone],
        className,
      )}
    >
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

const TIER_LABEL: Record<TierId, string> = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold' };

export function TierPill({ tier, className }: { tier: TierId | null; className?: string }) {
  if (!tier) return <Pill className={className}>No tier</Pill>;
  return (
    <Pill tone={tier} className={className} dot>
      {TIER_LABEL[tier]}
    </Pill>
  );
}

/* -------------------------------- Skeleton ------------------------------- */

export function Skeleton({ className }: { className?: string }) {
  return <span className={cx('block animate-pulse-soft rounded-sm bg-ink-750', className)} />;
}

/* ---------------------------------- Stat --------------------------------- */

export function Stat({
  label,
  value,
  sub,
  loading,
  className,
  valueClassName,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  loading?: boolean;
  className?: string;
  valueClassName?: string;
}) {
  return (
    <div className={cx('min-w-0', className)}>
      <div className="eyebrow">{label}</div>
      <div className={cx('num mt-1.5 truncate text-xl text-fog-100', valueClassName)}>
        {loading ? <Skeleton className="h-6 w-24" /> : value}
      </div>
      {sub != null && <div className="mt-1 text-xs text-fog-500">{sub}</div>}
    </div>
  );
}

/* --------------------------------- Empty --------------------------------- */

export function Empty({
  title,
  children,
  action,
  icon,
  className,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  /** Shown in a quiet tile above the title, where there is room for one. */
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('flex flex-col items-center justify-center px-6 py-10 text-center', className)}>
      {icon && (
        <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-md border border-dashed border-ink-500 bg-ink-800 text-fog-400">
          {icon}
        </div>
      )}
      <div className="text-sm font-medium text-fog-200">{title}</div>
      {children && <div className="mt-1.5 max-w-sm text-[13px] leading-relaxed text-fog-500">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* --------------------------------- Modal --------------------------------- */

export function Modal({
  open,
  onClose,
  title,
  children,
  width = 420,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    // Keep focus on a field that asked for it (autoFocus); otherwise take it.
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;
  // Drawn at the end of <body>, not where it is used. The header blurs what is behind it, and a
  // blurred element becomes the box that `fixed` children are placed in: a dialog opened from a
  // button in the header would be squeezed into the header's 60 pixels instead of covering the page.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={{ maxWidth: width }}
        className="animate-rise w-full rounded-t-xl border border-ink-600 bg-ink-850 shadow-pop outline-none sm:rounded-xl"
      >
        <div className="flex items-center justify-between border-b border-ink-700 px-5 py-4">
          <h2 id={titleId} className="text-[15px] font-semibold text-fog-100">
            {title}
          </h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className="-mr-1.5 flex h-8 w-8 items-center justify-center rounded-sm text-fog-400 hover:bg-ink-750 hover:text-fog-100"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path d="m1 1 12 12M13 1 1 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/* ---------------------------------- Tabs --------------------------------- */

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  className,
  size = 'md',
}: {
  tabs: { id: T; label: ReactNode; count?: number }[];
  value: T;
  onChange: (id: T) => void;
  className?: string;
  size?: 'sm' | 'md';
}) {
  return (
    <div role="tablist" className={cx('flex items-center gap-1', className)}>
      {tabs.map((t) => {
        const active = t.id === value;
        return (
          <button
            key={t.id}
            role="tab"
            aria-selected={active}
            onClick={() => onChange(t.id)}
            className={cx(
              'relative inline-flex items-center gap-1.5 rounded-sm font-medium transition-colors',
              size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-9 px-3 text-[13px]',
              active ? 'bg-ink-750 text-fog-100' : 'text-fog-500 hover:text-fog-200',
            )}
          >
            {t.label}
            {t.count != null && t.count > 0 && (
              <span className="num rounded-full bg-ink-600 px-1.5 text-[10px] leading-4 text-fog-200">
                {t.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/* ----------------------------- Segmented control -------------------------- */

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  className,
}: {
  options: { id: T; label: ReactNode; tone?: 'up' | 'down' }[];
  value: T;
  onChange: (id: T) => void;
  className?: string;
}) {
  return (
    <div className={cx('grid rounded-md bg-ink-900 p-1', className)} style={{ gridTemplateColumns: `repeat(${options.length}, 1fr)` }}>
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button
            key={o.id}
            aria-pressed={active}
            onClick={() => onChange(o.id)}
            className={cx(
              'h-8 rounded-sm text-[13px] font-semibold transition-colors',
              !active && 'text-fog-500 hover:text-fog-200',
              active && !o.tone && 'bg-ink-700 text-fog-100',
              active && o.tone === 'up' && 'bg-up text-lime-ink',
              active && o.tone === 'down' && 'bg-down text-white',
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------- Info hint ------------------------------- */

export function Hint({ children }: { children: ReactNode }) {
  return (
    <span className="group relative inline-flex">
      <span
        tabIndex={0}
        aria-label="More information"
        className="flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-ink-600 text-[10px] text-fog-500 hover:text-fog-200"
      >
        ?
      </span>
      <span
        role="tooltip"
        className="pointer-events-none absolute bottom-full left-1/2 z-40 mb-2 hidden w-60 -translate-x-1/2 rounded-md border border-ink-600 bg-ink-800 p-3 text-left text-xs leading-relaxed font-normal tracking-normal text-fog-300 normal-case shadow-pop group-focus-within:block group-hover:block"
      >
        {children}
      </span>
    </span>
  );
}
