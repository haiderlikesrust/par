'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { TierId } from '@app/shared';
import { cx } from '@/lib/format';

/* --------------------------------- Pill ---------------------------------- */

/**
 * `brand` is Liftd speaking (the brand, the line where the pool lifts a position).
 * `ok` is a good state: covered, paid, healthy. They are not interchangeable.
 */
type Tone = 'neutral' | 'brand' | 'ok' | 'warn' | 'down' | 'bronze' | 'silver' | 'gold';

const TONE: Record<Tone, string> = {
  neutral: 'bg-paper-750 text-ink-300',
  brand: 'bg-brand-900 text-brand-400',
  ok: 'bg-up-900 text-up',
  warn: 'bg-warn-900 text-warn',
  down: 'bg-down-900 text-down',
  bronze: 'bg-bronze/10 text-bronze',
  silver: 'bg-silver/10 text-silver',
  gold: 'bg-gold/10 text-gold',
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
        // A soft chip: a tint of its own colour, no outline, ordinary words.
        'inline-flex h-[22px] items-center gap-1.5 rounded-full px-2.5 text-[11.5px] leading-none font-medium whitespace-nowrap',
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
  return <span className={cx('block animate-pulse-soft rounded-sm bg-paper-750 dark:bg-ink-100/[0.06]', className)} />;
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
      <div className={cx('num mt-1.5 truncate text-xl text-ink-100', valueClassName)}>
        {loading ? <Skeleton className="h-6 w-24" /> : value}
      </div>
      {sub != null && <div className="mt-1 text-xs text-ink-500">{sub}</div>}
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
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-paper-750 text-ink-400">
          {icon}
        </div>
      )}
      <div className="text-sm font-medium text-ink-200">{title}</div>
      {children && <div className="mt-1.5 max-w-sm text-[13px] leading-relaxed text-ink-500">{children}</div>}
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
  // The latest way to close, without re-running the effect below each time a parent re-renders:
  // that effect moves focus, and must do so once per opening, not once per price tick.
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  // What had the keyboard when the dialog was asked for. Noted as `open` flips, before anything inside
  // the dialog can take focus for itself: by the time an effect runs, a field with autoFocus already has.
  const [wasOpen, setWasOpen] = useState(open);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open && typeof document !== 'undefined') {
      setOpener(document.activeElement instanceof HTMLElement ? document.activeElement : null);
    }
  }

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        close.current();
        return;
      }
      // Tab stays inside the dialog: the page behind it is covered and should not take the keyboard.
      if (e.key !== 'Tab' || !ref.current) return;
      const stops = ref.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;
      const at = document.activeElement;
      if (e.shiftKey && (at === first || at === ref.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && at === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    // Keep focus on a field that asked for it (autoFocus); otherwise take it.
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
      // Hand the keyboard back to whatever opened the dialog, if it is still there.
      if (opener?.isConnected) opener.focus();
    };
  }, [open, opener]);

  if (!open || typeof document === 'undefined') return null;
  // Drawn at the end of <body>, not where it is used. The header blurs what is behind it, and a
  // blurred element becomes the box that `fixed` children are placed in: a dialog opened from a
  // button in the header would be squeezed into the header's 60 pixels instead of covering the page.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-scrim p-0 backdrop-blur-[3px] sm:items-center sm:p-4"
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
        className="animate-rise w-full rounded-t-[28px] border border-paper-700/80 bg-paper-850 shadow-pop outline-none sm:rounded-[28px]"
      >
        <div className="flex items-center justify-between px-6 pt-6 pb-1 sm:px-7">
          <h2 id={titleId} className="text-[17px] font-semibold tracking-[-0.015em] text-ink-100">
            {title}
          </h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className="-mr-2 flex h-9 w-9 items-center justify-center rounded-full bg-paper-750 text-ink-400 transition-colors hover:bg-paper-700 hover:text-ink-100"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path d="m1 1 12 12M13 1 1 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        {/* Scrolls inside itself on a short screen, so the last button is never out of reach. */}
        <div className="max-h-[calc(100dvh-7rem)] overflow-y-auto px-6 pt-4 pb-7 sm:px-7">{children}</div>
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
              'relative inline-flex items-center gap-1.5 rounded-full font-medium transition-colors',
              size === 'sm' ? 'h-7 px-3 text-xs' : 'h-8.5 px-3.5 text-[13px]',
              active ? 'bg-paper-750 text-ink-100' : 'text-ink-500 hover:text-ink-200',
            )}
          >
            {t.label}
            {t.count != null && t.count > 0 && (
              <span className="num rounded-full bg-paper-700 px-1.5 text-[10px] leading-4 text-ink-300">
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
    <div className={cx('grid rounded-full bg-paper-750 p-1', className)} style={{ gridTemplateColumns: `repeat(${options.length}, 1fr)` }}>
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button
            key={o.id}
            aria-pressed={active}
            onClick={() => onChange(o.id)}
            className={cx(
              'h-8 rounded-full text-[13px] font-semibold transition-colors',
              !active && 'text-ink-500 hover:text-ink-200',
              active && !o.tone && 'bg-raised text-ink-100 shadow-soft',
              active && o.tone === 'up' && 'bg-up text-up-ink',
              active && o.tone === 'down' && 'bg-down text-down-ink',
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
        className="flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-paper-600 text-[10px] text-ink-500 hover:text-ink-200"
      >
        ?
      </span>
      <span
        role="tooltip"
        className="pointer-events-none absolute bottom-full left-1/2 z-40 mb-2 hidden w-60 -translate-x-1/2 rounded-md border border-paper-700 bg-paper-850 p-3.5 text-left text-xs leading-relaxed font-normal tracking-normal text-ink-300 normal-case shadow-pop group-focus-within:block group-hover:block"
      >
        {children}
      </span>
    </span>
  );
}
