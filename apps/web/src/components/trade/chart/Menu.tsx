'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { cx } from '@/lib/format';
import { CheckIcon } from './icons';
import { clampTo, type Bound } from './prefs';

/**
 * The chart's menus. The panel is the app's usual dropdown (a raised, rounded
 * surface with a hairline), but it is drawn at the top of the page and pinned
 * to its button by position. That way it is never clipped by the toolbar,
 * which scrolls sideways on a narrow screen, and it is always kept inside the
 * window.
 */

interface Place {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

const EDGE = 8;

/** Lets anything inside a panel close it: a menu item does so once it has been chosen. */
const CloseContext = createContext<() => void>(() => undefined);

export function Popover({
  label,
  title,
  className,
  align = 'start',
  width = 224,
  kind = 'menu',
  children,
}: {
  /** What the button shows. */
  label: ReactNode;
  /** What the button does, for the tooltip and for screen readers. */
  title: string;
  className?: string;
  /** Which edge of the button the panel lines up with. */
  align?: 'start' | 'end';
  /** The panel's width in pixels, less on a screen too narrow for it. */
  width?: number;
  /** A menu is a list of choices. A dialog holds a small form. */
  kind?: 'menu' | 'dialog';
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<Place | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  const place = useCallback(() => {
    const b = button.current;
    if (!b) return;
    const r = b.getBoundingClientRect();
    // A button that is not laid out (its row is tucked away) has no place to report: stay put.
    if (r.width === 0 && r.height === 0) return;
    const w = Math.min(width, window.innerWidth - EDGE * 2);
    const wanted = align === 'end' ? r.right - w : r.left;
    const left = Math.round(Math.max(EDGE, Math.min(window.innerWidth - w - EDGE, wanted)));
    const top = Math.round(r.bottom + 6);
    const maxHeight = Math.max(140, window.innerHeight - top - EDGE);
    setAt((prev) =>
      prev && prev.left === left && prev.top === top && prev.width === w && prev.maxHeight === maxHeight
        ? prev
        : { left, top, width: w, maxHeight },
    );
  }, [align, width]);

  const close = useCallback(() => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (panel.current?.contains(target) || button.current?.contains(target))) return;
      setOpen(false);
    };
    // Heard before the chart's own Escape handling, and kept from it: Escape closes the menu and nothing else.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      close();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, place, close]);

  // Keyboard users land on the first choice of a menu. A form takes the focus itself, so that on a phone
  // opening it does not raise the keyboard before a field is chosen.
  useEffect(() => {
    if (!open) return;
    const root = panel.current;
    const first = kind === 'menu' ? root?.querySelector<HTMLElement>('button:not(:disabled)') : null;
    (first ?? root)?.focus({ preventScroll: true });
  }, [open, kind]);

  const onPanelKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const root = e.currentTarget;
    if (e.key === 'Tab') {
      // The panel sits at the end of the page, so tabbing past either end goes back to the button.
      const stops = [...root.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')];
      const here = document.activeElement;
      if ((!e.shiftKey && here === stops[stops.length - 1]) || (e.shiftKey && (here === stops[0] || here === root))) close();
      return;
    }
    if (kind !== 'menu') return;
    const items = [...root.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')];
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (e.key === 'ArrowDown') next = (index + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else return;
    e.preventDefault();
    items[next]?.focus();
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        title={title}
        aria-label={title}
        aria-haspopup={kind}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          if (open) {
            setOpen(false);
            return;
          }
          place();
          setOpen(true);
        }}
        className={className}
      >
        {label}
      </button>
      {open &&
        at &&
        createPortal(
          <div
            ref={panel}
            id={id}
            role={kind}
            aria-label={title}
            tabIndex={-1}
            onKeyDown={onPanelKey}
            style={{ left: at.left, top: at.top, width: at.width, maxHeight: at.maxHeight }}
            className="animate-rise fixed z-[48] overflow-y-auto rounded-[18px] border border-paper-700/80 bg-paper-850 p-1.5 shadow-pop outline-none"
          >
            <CloseContext value={close}>{children}</CloseContext>
          </div>,
          document.body,
        )}
    </>
  );
}

export function MenuItem({
  icon,
  children,
  hint,
  checked,
  toggle,
  disabled,
  onSelect,
}: {
  icon?: ReactNode;
  children: ReactNode;
  /** A short note on the right, such as a count. */
  hint?: ReactNode;
  /** Set for one of several choices: true marks the chosen one. Leave out for a plain action. */
  checked?: boolean;
  /** True when `checked` is a thing on its own switched on or off, not one of several choices. */
  toggle?: boolean;
  disabled?: boolean;
  /** What choosing it does. The menu closes afterwards, unless this is a switch: there may be another to flip. */
  onSelect: () => void;
}) {
  const close = useContext(CloseContext);
  return (
    <button
      type="button"
      role={checked == null ? 'menuitem' : toggle ? 'menuitemcheckbox' : 'menuitemradio'}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => {
        onSelect();
        if (!toggle) close();
      }}
      className={cx(
        'flex h-9 w-full items-center gap-2.5 rounded-[12px] px-3 text-left text-[13px] transition-colors',
        'hover:bg-paper-750 focus-visible:bg-paper-750 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent',
        checked ? 'text-ink-100' : 'text-ink-200',
      )}
    >
      {icon != null && <span className={cx('flex shrink-0', checked ? 'text-ink-100' : 'text-ink-400')}>{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint != null && <span className="shrink-0 text-[11px] text-ink-500">{hint}</span>}
      {checked && <CheckIcon size={14} className="shrink-0 text-ink-100" />}
    </button>
  );
}

export function MenuDivider() {
  return <div role="separator" className="mx-3 my-1.5 h-px rounded-full bg-paper-700/60" />;
}

export function MenuHeading({ children }: { children: ReactNode }) {
  return <div className="px-3 pt-2 pb-1 text-[11.5px] font-medium text-ink-500">{children}</div>;
}

/**
 * A number the visitor can type, kept inside its bounds. A valid number
 * takes effect as it is typed; anything else is put right when the field is
 * left.
 */
export function NumberField({
  label,
  value,
  bound,
  onCommit,
}: {
  label: string;
  value: number;
  bound: Bound;
  onCommit: (value: number) => void;
}) {
  return (
    <label className="flex items-center gap-1.5 text-[11px] text-ink-500">
      <span>{label}</span>
      <input
        type="number"
        inputMode="decimal"
        defaultValue={value}
        min={bound.min}
        max={bound.max}
        step={bound.step}
        onChange={(e) => {
          const raw = e.target.value;
          const n = Number(raw);
          if (raw.trim() === '' || !Number.isFinite(n) || n < bound.min || n > bound.max) return;
          const clean = clampTo(n, bound, value);
          if (clean !== value) onCommit(clean);
        }}
        onBlur={(e) => {
          const clean = clampTo(e.target.value, bound, value);
          e.target.value = String(clean);
          if (clean !== value) onCommit(clean);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        className="num h-7 w-[3.5rem] rounded-full bg-paper-750 px-2.5 text-right text-[12px] text-ink-100 transition-[background-color,box-shadow] focus:bg-paper-850 focus:ring-2 focus:ring-brand/30 focus:outline-none"
      />
    </label>
  );
}

/** Two or three choices side by side, small enough for a menu row. */
export function Choice<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex rounded-full bg-paper-750 p-0.5">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={o.id === value}
          onClick={() => onChange(o.id)}
          className={cx(
            'h-6 rounded-full px-2 text-[11px] font-medium transition-colors',
            o.id === value ? 'bg-raised text-ink-100 shadow-soft' : 'text-ink-500 hover:text-ink-200',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
