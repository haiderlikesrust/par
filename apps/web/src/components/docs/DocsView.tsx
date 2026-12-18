'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { BRAND } from '@app/shared';
import { ArrowUpRight, ChevronDown, RescueIcon } from '@/components/ui/icons';
import { Pill } from '@/components/ui/primitives';
import { IconBadge, Page, PageHeader, Tile, type Tint } from '@/components/ui/tiles';
import { cx } from '@/lib/format';
import { CalcIcon, WarnIcon } from './icons';
import { DOC_GROUPS, DOC_LINKS } from './nav';
import { TileBadge } from './parts';
import { useRules, type Rules } from './rules';
import { Pool, Queue, Token, Verify } from './sections/Money';
import { Api, FaqSection, Glossary, Risks } from './sections/Reference';
import { CalculatorSection, Coverage, Leverage, Limits, Rescues, Statuses, Tiers, Withdrawals } from './sections/Cover';
import { Overview, QuickStart } from './sections/Start';
import { Account, Fees, Funds, Terminal } from './sections/Trading';

const FIRST = DOC_LINKS[0]!.id;
const LAST = DOC_LINKS[DOC_LINKS.length - 1]!.id;

/** The section the reader is in: the last one whose top has passed under the sticky bars. */
function useActiveSection(): string {
  const [active, setActive] = useState(FIRST);

  useEffect(() => {
    let frame = 0;
    const measure = () => {
      frame = 0;
      // The top bar alone on the widest screens; the top bar and the contents bar under it below that.
      const line = window.innerWidth >= 1280 ? 110 : 150;
      let current = FIRST;
      for (const { id } of DOC_LINKS) {
        const el = document.getElementById(id);
        if (!el) continue;
        if (el.getBoundingClientRect().top > line) break;
        current = id;
      }
      // The last section can be too short for its top ever to reach the line.
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) current = LAST;
      setActive(current);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    schedule();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, []);

  return active;
}

/* ---------------------------- table of contents --------------------------- */

/** The groups and their links, shared by the side contents and the drop-down. */
function ContentsList({ active, onPick, dense }: { active: string; onPick?: () => void; dense?: boolean }) {
  return (
    <>
      {DOC_GROUPS.map((group) => (
        <div key={group.title} className={dense ? 'mb-4 last:mb-0' : 'mb-5 last:mb-0'}>
          <div className="px-3 pb-1 text-[12px] font-medium text-ink-500">{group.title}</div>
          <ul>
            {group.items.map((item) => {
              const on = item.id === active;
              return (
                <li key={item.id}>
                  <a
                    href={`#${item.id}`}
                    data-section={item.id}
                    aria-current={on ? 'location' : undefined}
                    onClick={onPick}
                    className={cx(
                      'block rounded-full px-3 transition-colors',
                      dense ? 'py-1.5 text-[13px]' : 'py-2 text-[14px]',
                      on ? 'bg-iris font-medium text-iris-ink' : 'text-ink-400 hover:bg-paper-750 hover:text-ink-100',
                    )}
                  >
                    {item.label}
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </>
  );
}

const SHORTCUTS: { href: string; label: string }[] = [
  { href: '/trade', label: 'Trade' },
  { href: '/rescue', label: 'Check a wallet’s cover' },
  { href: '/queue', label: 'Refunds' },
];

/** On the widest screens: the contents, pinned beside the reading column. */
function SideContents({ active }: { active: string }) {
  const ref = useRef<HTMLElement>(null);

  // Keep the current link in view when the list is taller than the window.
  useEffect(() => {
    const nav = ref.current;
    const link = nav?.querySelector<HTMLElement>(`[data-section="${active}"]`);
    if (!nav || !link) return;
    const top = link.offsetTop;
    if (top < nav.scrollTop + 48 || top > nav.scrollTop + nav.clientHeight - 72) {
      nav.scrollTo({ top: top - nav.clientHeight / 2 });
    }
  }, [active]);

  return (
    <nav
      ref={ref}
      aria-label="Docs sections"
      className="no-scrollbar sticky top-21 hidden max-h-[calc(100dvh-6.5rem)] self-start overflow-y-auto pb-6 xl:block"
    >
      <div className="px-3 pb-3 text-[13px] font-semibold text-ink-100">On this page</div>
      <ContentsList active={active} dense />
      <div className="mt-6 border-t border-paper-700/70 pt-4">
        <div className="px-3 pb-1 text-[12px] font-medium text-ink-500">Go to</div>
        <ul>
          {SHORTCUTS.map((s) => (
            <li key={s.href}>
              <Link
                href={s.href}
                className="group flex items-center justify-between rounded-full px-3 py-1.5 text-[13px] text-ink-400 transition-colors hover:bg-paper-750 hover:text-ink-100"
              >
                {s.label}
                <ArrowUpRight size={13} className="text-ink-500 transition-colors group-hover:text-ink-100" />
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </nav>
  );
}

/**
 * Below the widest screens the contents are a soft bar pinned under the top
 * bar that opens into the same list. It is our own menu, not the browser's
 * picker: that one draws its list in colours of its own.
 */
function ContentsMenu({ active }: { active: string }) {
  const [open, setOpen] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLElement>(null);
  const listId = useId();
  const label = DOC_LINKS.find((l) => l.id === active)?.label ?? '';

  // Open: a press anywhere else, or Escape, closes it; and the current section is brought into view.
  useEffect(() => {
    if (!open) return;
    const nav = list.current;
    const here = nav?.querySelector<HTMLElement>('[aria-current]');
    if (nav && here) nav.scrollTop = here.offsetTop - nav.clientHeight / 2;

    const onPress = (e: PointerEvent) => {
      if (!bar.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPress);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPress);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div
      ref={bar}
      className="sticky top-15 z-20 -mx-4 mb-4 bg-paper-900/80 px-4 py-2 backdrop-blur-xl sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8 xl:hidden"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((o) => !o)}
        className="flex h-11 w-full items-center gap-3 rounded-full border border-paper-700/80 bg-paper-850 pr-2 pl-4 text-left shadow-surface transition-colors hover:border-paper-600"
      >
        <span className="shrink-0 text-[12.5px] font-medium text-ink-500">Contents</span>
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-ink-100">{label}</span>
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-paper-750 text-ink-400">
          <ChevronDown size={14} className={cx('transition-transform', open && 'rotate-180')} />
        </span>
      </button>

      {open && (
        <nav
          ref={list}
          id={listId}
          aria-label="Docs sections"
          className="absolute inset-x-4 top-full max-h-[min(70dvh,34rem)] overflow-y-auto overscroll-contain rounded-[22px] border border-paper-700/80 bg-paper-850 p-3 shadow-pop sm:inset-x-6 lg:inset-x-8"
        >
          <ContentsList active={active} onPick={() => setOpen(false)} />
        </nav>
      )}
    </div>
  );
}

/* ---------------------------------- opening -------------------------------- */

/** Where the rules on this page come from, in a word, beside the title. */
function RulesPill({ r }: { r: Rules }) {
  return (
    <span role="status">
      {r.status === 'live' ? (
        <Pill tone="ok" dot>
          Rules read live
        </Pill>
      ) : r.status === 'offline' ? (
        <Pill tone="warn" dot>
          Built-in rules
        </Pill>
      ) : (
        <Pill dot className="animate-pulse-soft">
          Checking the keeper…
        </Pill>
      )}
    </span>
  );
}

/** What a reader should know about the figures before trusting them, if anything. */
function notesFor(r: Rules): string[] {
  const notes: string[] = [];
  if (r.status === 'offline') {
    notes.push('The keeper is unreachable, so this page is showing the built-in rule set. The rules in force may differ.');
  }
  if (r.mode === 'demo') notes.push('Demo data: pool figures are samples, and no real funds are involved yet.');
  if (r.prelaunch) notes.push(`${BRAND.cashtag} has not launched yet: these are the rules it starts with.`);
  if (r.mode === 'dry-run') notes.push('Dry run: the keeper is watching but not sending.');
  return notes;
}

function Shortcut({
  to,
  tint,
  icon,
  title,
  sub,
}: {
  to: string;
  tint: Tint;
  icon: ReactNode;
  title: string;
  sub: string;
}) {
  return (
    <Tile as="a" href={`#${to}`} interactive pad="none" className="flex items-center gap-3.5 p-4 sm:col-span-5">
      <IconBadge tint={tint}>{icon}</IconBadge>
      <span className="min-w-0">
        <span className="block text-[14.5px] font-semibold text-ink-100">{title}</span>
        <span className="mt-0.5 block text-[13px] leading-snug text-ink-400">{sub}</span>
      </span>
    </Tile>
  );
}

function Opening({ r }: { r: Rules }) {
  const notes = notesFor(r);
  return (
    <div className="space-y-3">
      {notes.length > 0 && (
        <Tile tint="butter" pad="none" className="flex gap-3.5 px-5 py-4">
          <TileBadge tint="butter">
            <WarnIcon size={15} />
          </TileBadge>
          <ul className="min-w-0 space-y-1 pt-1 text-[13.5px] leading-relaxed text-ink-300">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </Tile>
      )}

      <div className="grid gap-3 sm:grid-cols-12">
        <Tile
          as="a"
          href="#quick-start"
          tint="iris"
          interactive
          pad="none"
          className="flex flex-col p-5 sm:col-span-7 sm:row-span-2 sm:p-6"
        >
          <TileBadge tint="iris" className="h-9 w-9">
            <RescueIcon size={17} />
          </TileBadge>
          <span className="mt-4 block text-[17px] font-semibold tracking-[-0.01em] text-ink-100">
            New here? Start with the quick start
          </span>
          <span className="mt-1.5 block text-[14px] leading-relaxed text-ink-300">
            Connect a wallet, deposit USDC and place an order. Then hold {BRAND.cashtag} in the same wallet to be
            covered.
          </span>
          <span className="mt-auto inline-flex items-center gap-1 pt-5 text-[13.5px] font-semibold text-iris-ink">
            Quick start
            <span aria-hidden="true">→</span>
          </span>
        </Tile>
        <Shortcut
          to="calculator"
          tint="mint"
          icon={<CalcIcon size={16} />}
          title="Rescue calculator"
          sub="Try a position and see what a rescue would send."
        />
        <Shortcut
          to="risks"
          tint="butter"
          icon={<WarnIcon size={16} />}
          title="Risks and limits"
          sub="What the pool cannot do, stated up front."
        />
      </div>
    </div>
  );
}

/* ----------------------------------- page --------------------------------- */

export function DocsView() {
  const r = useRules();
  const active = useActiveSection();

  return (
    <Page>
      <PageHeader title="Docs" description={`How ${BRAND.name} works, in plain words.`} actions={<RulesPill r={r} />} />
      <div className="xl:grid xl:grid-cols-[minmax(0,45rem)_15rem] xl:gap-16">
        <div className="min-w-0 max-w-[45rem]">
          <ContentsMenu active={active} />
          <Opening r={r} />
          <article className="pt-14 pb-8">
            <Overview r={r} />
            <QuickStart r={r} />
            <Rescues r={r} />
            <Leverage r={r} />
            <CalculatorSection r={r} />
            <Tiers r={r} />
            <Coverage r={r} />
            <Limits r={r} />
            <Withdrawals r={r} />
            <Statuses />
            <Queue r={r} />
            <Pool r={r} />
            <Verify r={r} />
            <Token r={r} />
            <Terminal r={r} />
            <Account />
            <Funds r={r} />
            <Fees r={r} />
            <Api r={r} />
            <Glossary r={r} />
            <Risks r={r} />
            <FaqSection r={r} />
          </article>
        </div>
        <SideContents active={active} />
      </div>
    </Page>
  );
}
