'use client';

import { useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown } from '@/components/ui/icons';
import { cx } from '@/lib/format';

/**
 * The docs' building blocks. Prose is set a little larger and looser than
 * the app's panels: this page is read, not scanned.
 */

/** Clears the sticky header, and on phones the section picker under it. */
const ANCHOR_OFFSET = 'scroll-mt-32 lg:scroll-mt-20';

/* -------------------------------- structure ------------------------------- */

export function DocSection({
  id,
  kicker,
  title,
  lead,
  children,
}: {
  id: string;
  kicker: string;
  title: string;
  lead?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      className={cx(ANCHOR_OFFSET, 'border-t border-deep-700 py-14 first:border-t-0 first:pt-0')}
    >
      <div className="eyebrow text-signal">{kicker}</div>
      <h2 id={`${id}-title`} className="group display mt-3 text-[1.625rem] text-chalk-100 sm:text-[2rem]">
        {title}
        <a
          href={`#${id}`}
          aria-label={`Link to “${title}”`}
          className="num ml-3 align-middle text-lg font-normal tracking-normal text-chalk-500 opacity-0 transition-opacity group-hover:opacity-100 hover:text-signal focus-visible:opacity-100"
        >
          #
        </a>
      </h2>
      {lead && <p className="mt-5 max-w-2xl text-[17px] leading-relaxed text-chalk-200">{lead}</p>}
      <div className="mt-8 space-y-5">{children}</div>
    </section>
  );
}

export function H3({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h3 id={id} className={cx(ANCHOR_OFFSET, 'pt-5 text-lg font-semibold tracking-tight text-chalk-100')}>
      {children}
    </h3>
  );
}

export function P({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cx('max-w-2xl text-[15px] leading-[1.75] text-chalk-300', className)}>{children}</p>;
}

/** A footnote under a table or figure. */
export function Small({ children }: { children: ReactNode }) {
  return <p className="max-w-2xl text-[13px] leading-relaxed text-chalk-500">{children}</p>;
}

/** Emphasis inside prose. */
export function B({ children }: { children: ReactNode }) {
  return <strong className="font-semibold text-chalk-100">{children}</strong>;
}

/** A figure inside prose: mono, so numbers read as numbers. */
export function N({ children }: { children: ReactNode }) {
  return <span className="num text-chalk-100">{children}</span>;
}

export function InlineCode({ children }: { children: ReactNode }) {
  return (
    <code className="num rounded-xs border border-deep-700 bg-deep-850 px-1.5 py-0.5 text-[0.86em] text-chalk-200">
      {children}
    </code>
  );
}

const LINK = 'text-signal underline decoration-signal/30 underline-offset-4 transition-colors hover:decoration-signal';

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

/* --------------------------------- callout -------------------------------- */

type CalloutTone = 'key' | 'warn' | 'note';

const CALLOUT: Record<CalloutTone, { box: string; title: string }> = {
  key: { box: 'border-signal/30 bg-signal-900/50', title: 'text-signal' },
  warn: { box: 'border-warn/30 bg-warn-900/50', title: 'text-warn' },
  note: { box: 'border-deep-600 bg-deep-850', title: 'text-chalk-100' },
};

function CalloutIcon({ tone }: { tone: CalloutTone }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      {tone === 'warn' ? (
        <>
          <path d="M8 2.2 1.8 13h12.4L8 2.2Z" />
          <path d="M8 6.6v3M8 11.4h.01" />
        </>
      ) : tone === 'key' ? (
        <>
          <path d="M2 11.5h12" />
          <path d="m3.5 3 3.4 5.4L11.8 2" />
        </>
      ) : (
        <>
          <circle cx="8" cy="8" r="6.2" />
          <path d="M8 7.2v3.6M8 5.1h.01" />
        </>
      )}
    </svg>
  );
}

export function Callout({ tone = 'note', title, children }: { tone?: CalloutTone; title: string; children: ReactNode }) {
  const c = CALLOUT[tone];
  return (
    <aside className={cx('max-w-2xl rounded-lg border p-5', c.box)}>
      <div className={cx('flex items-center gap-2 text-sm font-semibold', c.title)}>
        <CalloutIcon tone={tone} />
        {title}
      </div>
      <div className="mt-2 text-sm leading-relaxed text-chalk-300">{children}</div>
    </aside>
  );
}

/* ---------------------------------- lists --------------------------------- */

type Mark = 'dot' | 'yes' | 'no';

function ListMark({ mark }: { mark: Mark }) {
  if (mark === 'dot') {
    return <span className="mt-[0.7em] h-px w-3 shrink-0 bg-signal" aria-hidden="true" />;
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cx('mt-[0.3em] shrink-0', mark === 'yes' ? 'text-up' : 'text-chalk-500')} stroke="currentColor">
      {mark === 'yes' ? <path d="M3 8.5 6.5 12 13 4.5" /> : <path d="m4 4 8 8M12 4l-8 8" />}
    </svg>
  );
}

export function Bullets({ items, mark = 'dot' }: { items: ReactNode[]; mark?: Mark }) {
  return (
    <ul className="max-w-2xl space-y-2.5">
      {items.map((item, i) => (
        <li key={i} className="flex gap-3 text-[15px] leading-[1.7] text-chalk-300">
          <ListMark mark={mark} />
          <span className="min-w-0">{item}</span>
        </li>
      ))}
    </ul>
  );
}

export function Steps({ items }: { items: { title: ReactNode; body: ReactNode }[] }) {
  return (
    <ol className="max-w-2xl">
      {items.map((s, i) => (
        <li
          key={i}
          className="relative flex gap-4 pb-7 before:absolute before:top-9 before:bottom-1 before:left-[13.5px] before:w-px before:bg-deep-700 last:pb-0 last:before:hidden"
        >
          <span className="num flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-signal/40 bg-signal-900 text-xs text-signal">
            {i + 1}
          </span>
          <div className="min-w-0 pt-0.5">
            <div className="text-[15px] font-semibold text-chalk-100">{s.title}</div>
            <div className="mt-1.5 text-sm leading-relaxed text-chalk-400">{s.body}</div>
          </div>
        </li>
      ))}
    </ol>
  );
}

/* ---------------------------------- facts --------------------------------- */

export interface Fact {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  accent?: boolean;
}

/** A grid of headline figures. */
export function Facts({ items, cols = 3 }: { items: Fact[]; cols?: 2 | 3 }) {
  return (
    <dl
      className={cx(
        'grid gap-px overflow-hidden rounded-lg border border-deep-700 bg-deep-700 sm:grid-cols-2',
        cols === 3 && 'xl:grid-cols-3',
      )}
    >
      {items.map((f) => (
        <div key={f.label} className="bg-deep-850 p-5">
          <dt className="eyebrow">{f.label}</dt>
          <dd className={cx('num mt-2.5 text-xl', f.accent ? 'text-signal' : 'text-chalk-100')}>{f.value}</dd>
          {f.note && <dd className="mt-1.5 text-[13px] leading-relaxed text-chalk-400">{f.note}</dd>}
        </div>
      ))}
    </dl>
  );
}

/** Term and meaning, side by side on wide screens. */
export function Terms({ items }: { items: { term: ReactNode; body: ReactNode }[] }) {
  return (
    <dl className="divide-y divide-deep-700/70 border-y border-deep-700/70">
      {items.map((t, i) => (
        <div key={i} className="grid gap-1 py-4 sm:grid-cols-[11rem_1fr] sm:gap-6">
          <dt className="text-[15px] font-medium text-chalk-100">{t.term}</dt>
          <dd className="text-sm leading-relaxed text-chalk-400">{t.body}</dd>
        </div>
      ))}
    </dl>
  );
}

/* ---------------------------------- table --------------------------------- */

export function DocTable({
  caption,
  head,
  rows,
  minWidth = '34rem',
}: {
  /** Read by screen readers; the visible heading above already names the table. */
  caption: string;
  head: ReactNode[];
  rows: ReactNode[][];
  minWidth?: string;
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-deep-700">
      <table className="w-full border-collapse text-left text-sm" style={{ minWidth }}>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-deep-700 bg-deep-850">
            {head.map((h, i) => (
              <th key={i} scope="col" className="eyebrow px-4 py-3 font-normal whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-deep-700/70">
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) =>
                j === 0 ? (
                  <th key={j} scope="row" className="px-4 py-3.5 align-top font-medium whitespace-nowrap text-chalk-100">
                    {cell}
                  </th>
                ) : (
                  <td key={j} className="px-4 py-3.5 align-top leading-relaxed text-chalk-300">
                    {cell}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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
        'rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors',
        copied ? 'text-up' : 'text-chalk-500 hover:bg-deep-800 hover:text-chalk-200',
      )}
    >
      <span aria-live="polite">{copied ? 'Copied' : label}</span>
    </button>
  );
}

export function Code({ label, children }: { label: string; children: string }) {
  return (
    <div className="max-w-2xl overflow-hidden rounded-lg border border-deep-700 bg-deep-950">
      <div className="flex items-center justify-between border-b border-deep-700 py-1.5 pr-2 pl-4">
        <span className="eyebrow">{label}</span>
        <CopyButton text={children} />
      </div>
      <pre className="overflow-x-auto p-4 text-[12.5px] leading-relaxed text-chalk-200">
        <code className="font-mono">{children}</code>
      </pre>
    </div>
  );
}

/** Named quantities and how each is worked out. */
export function Formula({ rows }: { rows: { name: string; equals: string }[] }) {
  return (
    <dl className="max-w-2xl overflow-x-auto rounded-lg border border-deep-700 bg-deep-950 px-5 py-4">
      {rows.map((r) => (
        <div key={r.name} className="num flex gap-3 py-1 text-[13px] leading-6 whitespace-nowrap">
          <dt className="w-28 shrink-0 text-signal">{r.name}</dt>
          <dd className="text-chalk-200">
            <span className="mr-3 text-chalk-500">=</span>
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
    <div className="max-w-2xl border-t border-deep-700">
      {items.map((item) => (
        <details key={item.q} className="group border-b border-deep-700">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 text-[15px] font-medium text-chalk-100 transition-colors hover:text-signal [&::-webkit-details-marker]:hidden">
            {item.q}
            <ChevronDown className="shrink-0 text-chalk-500 transition-transform group-open:rotate-180" />
          </summary>
          <div className="pr-8 pb-5 text-sm leading-relaxed text-chalk-400">{item.a}</div>
        </details>
      ))}
    </div>
  );
}
