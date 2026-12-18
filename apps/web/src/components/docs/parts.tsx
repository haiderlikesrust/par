'use client';

import { useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, RescueIcon } from '@/components/ui/icons';
import { TINT_BG, TINT_INK, Tile, type Tint } from '@/components/ui/tiles';
import { cx } from '@/lib/format';
import { CheckIcon, CrossIcon, InfoIcon, WarnIcon } from './icons';

/**
 * The docs' building blocks. Prose sits on the paper in one easy column, set a
 * little larger and looser than the app's tiles: this page is read, not
 * scanned. Anything that is not prose (a note, a table, a list of figures) is
 * a soft tile in that column.
 */

/** Clears the top bar, and below the widest screens the contents bar under it. */
const ANCHOR_OFFSET = 'scroll-mt-36 xl:scroll-mt-24';

/* -------------------------------- structure ------------------------------- */

export function DocSection({
  id,
  title,
  lead,
  children,
}: {
  id: string;
  title: string;
  lead?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className={cx(ANCHOR_OFFSET, 'pt-16 first:pt-0')}>
      <h2
        id={`${id}-title`}
        className="group text-[22px] leading-snug font-semibold tracking-[-0.02em] text-balance text-ink-100 sm:text-[24px]"
      >
        {title}
        <a
          href={`#${id}`}
          aria-label={`Link to “${title}”`}
          className="ml-2 align-middle text-[15px] font-medium text-ink-500 opacity-0 transition-opacity group-hover:opacity-100 hover:text-brand-400 focus-visible:opacity-100"
        >
          #
        </a>
      </h2>
      {lead && <p className="mt-3 text-[16px] leading-relaxed text-pretty text-ink-300">{lead}</p>}
      <div className="mt-6 space-y-5">{children}</div>
    </section>
  );
}

export function H3({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h3 id={id} className={cx(ANCHOR_OFFSET, 'pt-4 text-[16.5px] font-semibold tracking-[-0.01em] text-ink-100')}>
      {children}
    </h3>
  );
}

export function P({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cx('text-[15px] leading-[1.75] text-pretty text-ink-300', className)}>{children}</p>;
}

/** A footnote under a table or figure. */
export function Small({ children }: { children: ReactNode }) {
  return <p className="text-[12.5px] leading-relaxed text-ink-500">{children}</p>;
}

/** Emphasis inside prose. */
export function B({ children }: { children: ReactNode }) {
  return <strong className="font-semibold text-ink-100">{children}</strong>;
}

/** A figure inside prose, with figures of even width. */
export function N({ children }: { children: ReactNode }) {
  return <span className="num font-medium text-ink-100">{children}</span>;
}

export function InlineCode({ children }: { children: ReactNode }) {
  return (
    <code className="mono rounded-[6px] bg-paper-750 px-1.5 py-0.5 text-[0.84em] text-ink-200">{children}</code>
  );
}

const LINK =
  'text-brand-400 underline decoration-brand/30 underline-offset-[3px] transition-colors hover:decoration-brand';

/** A link to another section of this page. */
export function Jump({ to, children }: { to: string; children: ReactNode }) {
  return (
    <a href={`#${to}`} className={LINK}>
      {children}
    </a>
  );
}

export function Ext({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={cx(LINK, 'inline-flex items-baseline gap-0.5')}>
      {children}
      <ArrowUpRight size={12} className="translate-y-px self-center" />
    </a>
  );
}

export const docLinkClass = LINK;

/** A small white disc holding an icon, for a tile that already carries a tint. */
export function TileBadge({ tint, children, className }: { tint: Tint; children: ReactNode; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-paper-850 shadow-soft',
        TINT_INK[tint],
        className,
      )}
    >
      {children}
    </span>
  );
}

/* --------------------------------- callout -------------------------------- */

/** `warn`: worth knowing before relying on it. `rule`: how Liftd works. `good`: good news. `note`: an aside. */
type CalloutTone = 'warn' | 'rule' | 'good' | 'note';

const CALLOUT_TINT: Record<CalloutTone, Tint> = { warn: 'butter', rule: 'iris', good: 'mint', note: 'sand' };

function CalloutIcon({ tone }: { tone: CalloutTone }) {
  if (tone === 'warn') return <WarnIcon size={15} />;
  if (tone === 'rule') return <RescueIcon size={15} />;
  if (tone === 'good') return <CheckIcon size={15} />;
  return <InfoIcon size={15} />;
}

export function Callout({ tone = 'note', title, children }: { tone?: CalloutTone; title: string; children: ReactNode }) {
  const tint = CALLOUT_TINT[tone];
  return (
    <Tile as="aside" tint={tint} pad="none" className="flex gap-3.5 p-5">
      <TileBadge tint={tint}>
        <CalloutIcon tone={tone} />
      </TileBadge>
      <div className="min-w-0 pt-1">
        <div className={cx('text-[14.5px] font-semibold', tone === 'note' ? 'text-ink-100' : TINT_INK[tint])}>
          {title}
        </div>
        <div className="mt-1.5 text-[14px] leading-relaxed text-ink-300">{children}</div>
      </div>
    </Tile>
  );
}

/* ---------------------------------- lists --------------------------------- */

type Mark = 'dot' | 'yes' | 'no';

function ListMark({ mark, onTint }: { mark: Mark; onTint: boolean }) {
  if (mark === 'dot') {
    return <span className="mt-[0.72em] h-1.5 w-1.5 shrink-0 rounded-full bg-ink-500/45" aria-hidden="true" />;
  }
  const yes = mark === 'yes';
  return (
    <span
      aria-hidden="true"
      className={cx(
        'mt-[0.2em] flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
        onTint ? 'bg-paper-850 shadow-soft' : yes ? 'bg-mint' : 'bg-paper-750',
        yes ? 'text-mint-ink' : 'text-ink-500',
      )}
    >
      {yes ? <CheckIcon size={12} strokeWidth={2} /> : <CrossIcon size={12} strokeWidth={2} />}
    </span>
  );
}

export function Bullets({
  items,
  mark = 'dot',
  size = 'md',
  onTint = false,
  className,
}: {
  items: ReactNode[];
  mark?: Mark;
  /** `sm` inside a small tile. */
  size?: 'md' | 'sm';
  /** Set on a tinted tile, where a tinted mark would vanish. */
  onTint?: boolean;
  className?: string;
}) {
  return (
    <ul className={cx(size === 'sm' ? 'space-y-2' : 'space-y-2.5', className)}>
      {items.map((item, i) => (
        <li
          key={i}
          className={cx(
            'flex gap-3',
            size === 'sm' ? 'text-[13.5px] leading-relaxed text-ink-300' : 'text-[15px] leading-[1.7] text-ink-300',
          )}
        >
          <ListMark mark={mark} onTint={onTint} />
          <span className="min-w-0">{item}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Things to do in order, on a soft track: a small disc for each step and a
 * line joining them. The list is still an ordered list for a screen reader.
 */
export function Steps({
  items,
  title,
  icon,
  tint = 'iris',
}: {
  items: { title: ReactNode; body: ReactNode }[];
  /** A name for the list, shown at the top of its tile. */
  title?: string;
  icon?: ReactNode;
  tint?: Tint;
}) {
  return (
    <Tile pad="none" className="p-5 sm:p-6">
      {title && (
        <div className="mb-5 flex items-center gap-2.5">
          {icon && (
            <span
              aria-hidden="true"
              className={cx('flex h-8 w-8 items-center justify-center rounded-full', TINT_BG[tint], TINT_INK[tint])}
            >
              {icon}
            </span>
          )}
          <h3 className="text-[15.5px] font-semibold text-ink-100">{title}</h3>
        </div>
      )}
      <ol>
        {items.map((s, i) => (
          <li key={i} className="relative flex gap-4 pb-6 last:pb-0">
            {i < items.length - 1 && (
              <span aria-hidden="true" className="absolute top-7 bottom-1 left-[11px] w-0.5 rounded-full bg-paper-700" />
            )}
            <span
              aria-hidden="true"
              className={cx('mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full', TINT_BG[tint], TINT_INK[tint])}
            >
              <span className="h-2 w-2 rounded-full bg-current opacity-80" />
            </span>
            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-ink-100">{s.title}</div>
              <div className="mt-1 text-[14px] leading-relaxed text-ink-400">{s.body}</div>
            </div>
          </li>
        ))}
      </ol>
    </Tile>
  );
}

/* ---------------------------------- facts --------------------------------- */

export interface Fact {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  /** The one figure the group is about: washed in iris, across the whole row. */
  accent?: boolean;
}

/** Headline figures, each in a small tile of its own. */
export function Facts({ items, cols = 2 }: { items: Fact[]; cols?: 2 | 3 }) {
  return (
    <dl className={cx('grid gap-3', cols === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2')}>
      {items.map((f) => (
        <div
          key={f.label}
          className={cx(
            'min-w-0 rounded-[20px] p-4 sm:p-5',
            f.accent ? 'bg-iris sm:col-span-full' : 'border border-paper-700/80 bg-paper-850 shadow-surface',
          )}
        >
          <dt className={cx('text-[12.5px] font-medium', f.accent ? 'text-iris-ink' : 'text-ink-500')}>{f.label}</dt>
          <dd className="num mt-1.5 text-[20px] leading-tight font-semibold tracking-[-0.02em] text-ink-100">{f.value}</dd>
          {f.note && <dd className="mt-1.5 text-[13px] leading-relaxed text-ink-400">{f.note}</dd>}
        </div>
      ))}
    </dl>
  );
}

/** Term and meaning, side by side on wider screens, in one soft tile. */
export function Terms({ items }: { items: { term: ReactNode; body: ReactNode }[] }) {
  return (
    <Tile as="dl" pad="none" className="divide-y divide-paper-700/60 px-1.5">
      {items.map((t, i) => (
        <div key={i} className="grid gap-1 px-3.5 py-3.5 sm:grid-cols-[10.5rem_1fr] sm:gap-5">
          <dt className="text-[14.5px] font-medium text-ink-100">{t.term}</dt>
          <dd className="text-[14px] leading-relaxed text-ink-400">{t.body}</dd>
        </div>
      ))}
    </Tile>
  );
}

/* ---------------------------------- table --------------------------------- */

/**
 * A soft table: quiet column names, no rules but a faint one between rows.
 * On a phone each row becomes a small card instead, so nothing has to be
 * scrolled sideways: the first cell names the card, and the other cells sit
 * under their column's name (`list`), or two to a line where they are short
 * figures (`pairs`).
 */
export function DocTable({
  caption,
  head,
  rows,
  minWidth = '34rem',
  phone = 'list',
}: {
  /** Read by screen readers; the visible heading above already names the table. */
  caption: string;
  head: ReactNode[];
  rows: ReactNode[][];
  minWidth?: string;
  phone?: 'list' | 'pairs';
}) {
  const named = head.length > 2;
  return (
    <>
      <ul aria-label={caption} className="space-y-2 sm:hidden">
        {rows.map((row, i) => (
          <li key={i} className="rounded-[20px] border border-paper-700/80 bg-paper-850 p-4 shadow-surface">
            <div className="text-[14.5px] font-semibold text-ink-100">{row[0]}</div>
            {named ? (
              <dl className={cx('mt-2.5', phone === 'pairs' ? 'grid grid-cols-2 gap-x-4 gap-y-2' : 'space-y-2.5')}>
                {row.slice(1).map((cell, j) => (
                  <div key={j} className="min-w-0">
                    <dt className="text-[12px] font-medium text-ink-500">{head[j + 1]}</dt>
                    <dd className="mt-0.5 text-[14px] leading-relaxed text-ink-200">{cell}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <div className="mt-1 text-[14px] leading-relaxed text-ink-300">{row[1]}</div>
            )}
          </li>
        ))}
      </ul>

      <Tile pad="none" className="hidden overflow-hidden sm:block">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[14px]" style={{ minWidth }}>
            <caption className="sr-only">{caption}</caption>
            <thead>
              <tr>
                {head.map((h, i) => (
                  <th key={i} scope="col" className="px-5 pt-4 pb-3 align-bottom text-[12px] leading-snug font-medium text-ink-500">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-paper-700/60 border-t border-paper-700/60">
              {rows.map((row, i) => (
                <tr key={i} className="transition-colors hover:bg-paper-800">
                  {row.map((cell, j) =>
                    j === 0 ? (
                      <th key={j} scope="row" className="px-5 py-3.5 align-top font-medium whitespace-nowrap text-ink-100">
                        {cell}
                      </th>
                    ) : (
                      <td key={j} className="px-5 py-3.5 align-top leading-relaxed text-ink-300">
                        {cell}
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Tile>
    </>
  );
}

/* ----------------------------------- code --------------------------------- */

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          })
          .catch(() => undefined);
      }}
      className={cx(
        'shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors',
        copied ? 'text-mint-ink' : 'text-ink-500 hover:bg-ink-100/[0.06] hover:text-ink-200',
      )}
    >
      <span aria-live="polite">{copied ? 'Copied' : label}</span>
    </button>
  );
}

export function Code({ label, children }: { label: string; children: string }) {
  return (
    <div className="overflow-hidden rounded-[18px] bg-paper-750">
      <div className="flex items-center justify-between py-2 pr-2 pl-4">
        <span className="text-[12px] font-medium text-ink-500">{label}</span>
        <CopyButton text={children} />
      </div>
      <pre className="overflow-x-auto px-4 pb-4 text-[12.5px] leading-relaxed text-ink-200">
        <code className="mono">{children}</code>
      </pre>
    </div>
  );
}

/** Named quantities and how each is worked out. */
export function Formula({ rows }: { rows: { name: string; equals: string }[] }) {
  return (
    <dl className="overflow-x-auto rounded-[18px] bg-paper-750 px-5 py-4">
      {rows.map((r) => (
        <div key={r.name} className="num flex gap-3 py-1 text-[13.5px] leading-6 whitespace-nowrap">
          <dt className="w-28 shrink-0 font-medium text-iris-ink">{r.name}</dt>
          <dd className="text-ink-200">
            <span className="mr-3 text-ink-500">=</span>
            {r.equals}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/* ----------------------------------- FAQ ---------------------------------- */

export function Faq({ items }: { items: { q: string; a: ReactNode }[] }) {
  return (
    <Tile pad="none" className="space-y-0.5 p-2">
      {items.map((item) => (
        <details key={item.q} className="group rounded-[16px] transition-colors open:bg-paper-800">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-[16px] px-4 py-3.5 text-[15px] font-medium text-ink-100 transition-colors hover:bg-paper-750 [&::-webkit-details-marker]:hidden">
            {item.q}
            <span
              aria-hidden="true"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-paper-750 text-ink-400 transition-colors group-open:bg-iris group-open:text-iris-ink"
            >
              <ChevronDown size={14} className="transition-transform group-open:rotate-180" />
            </span>
          </summary>
          <div className="px-4 pr-12 pb-4 text-[14px] leading-relaxed text-ink-400">{item.a}</div>
        </details>
      ))}
    </Tile>
  );
}
