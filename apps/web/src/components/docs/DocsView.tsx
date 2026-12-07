'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { BRAND } from '@app/shared';
import { buttonClass } from '@/components/ui/Button';
import { ArrowUpRight, ChevronDown } from '@/components/ui/icons';
import { cx } from '@/lib/format';
import { DOC_GROUPS, DOC_LINKS } from './nav';
import { RulesCard } from './RulesCard';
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
      const line = window.innerWidth >= 1024 ? 130 : 160;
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

/* --------------------------------- sidebar -------------------------------- */

function Sidebar({ active }: { active: string }) {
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
      className="sticky top-15 hidden max-h-[calc(100dvh-3.75rem)] self-start overflow-y-auto py-12 pr-2 [scrollbar-width:none] lg:block [&::-webkit-scrollbar]:hidden"
    >
      {DOC_GROUPS.map((group) => (
        <div key={group.title} className="mb-6 last:mb-0">
          <div className="eyebrow mb-2 pl-4">{group.title}</div>
          <ul className="border-l border-deep-700">
            {group.items.map((item) => {
              const on = item.id === active;
              return (
                <li key={item.id}>
                  <a
                    href={`#${item.id}`}
                    data-section={item.id}
                    aria-current={on ? 'location' : undefined}
                    className={cx(
                      '-ml-px block border-l py-1.5 pl-4 text-[13.5px] transition-colors',
                      on
                        ? 'border-signal font-medium text-chalk-100'
                        : 'border-transparent text-chalk-400 hover:border-deep-500 hover:text-chalk-100',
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
    </nav>
  );
}

/**
 * On phones and tablets the table of contents is a bar pinned under the header
 * that opens into the same list the sidebar shows. It is our own menu, not the
 * browser's picker: that one draws its list in colours of its own.
 */
function SectionPicker({ active }: { active: string }) {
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
    <div ref={bar} className="sticky top-15 z-20 border-b border-deep-700 bg-deep-900/90 backdrop-blur-xl lg:hidden">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((o) => !o)}
        className="mx-auto flex h-12 w-full max-w-[86rem] items-center gap-3 px-5 text-left"
      >
        <span className="eyebrow shrink-0">On this page</span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-chalk-100">{label}</span>
        <ChevronDown className={cx('shrink-0 text-chalk-400 transition-transform', open && 'rotate-180')} />
      </button>

      {open && (
        <nav
          ref={list}
          id={listId}
          aria-label="Docs sections"
          className="absolute inset-x-0 top-full max-h-[min(70dvh,34rem)] overflow-y-auto overscroll-contain border-b border-deep-700 bg-deep-900 shadow-pop"
        >
          <div className="mx-auto max-w-[86rem] px-5 py-5">
            {DOC_GROUPS.map((group) => (
              <div key={group.title} className="mb-5 last:mb-0">
                <div className="eyebrow mb-1.5 pl-4">{group.title}</div>
                <ul className="border-l border-deep-700">
                  {group.items.map((item) => {
                    const on = item.id === active;
                    return (
                      <li key={item.id}>
                        <a
                          href={`#${item.id}`}
                          aria-current={on ? 'location' : undefined}
                          onClick={() => setOpen(false)}
                          className={cx(
                            '-ml-px block border-l py-2 pl-4 text-sm transition-colors',
                            on
                              ? 'border-signal font-medium text-chalk-100'
                              : 'border-transparent text-chalk-400 hover:border-deep-500 hover:text-chalk-100',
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
          </div>
        </nav>
      )}
    </div>
  );
}

/* ----------------------------------- hero --------------------------------- */

function RulesStatus({ r }: { r: Rules }) {
  if (r.status === 'offline') {
    return (
      <p role="status" className="max-w-2xl text-[13px] leading-relaxed text-warn">
        The keeper is unreachable, so this page is showing the built-in rule set. The rules in force may differ.
      </p>
    );
  }
  return (
    <p role="status" className="flex max-w-2xl flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-chalk-400">
      <span
        aria-hidden="true"
        className={cx('h-1.5 w-1.5 rounded-full', r.status === 'live' ? 'bg-up' : 'animate-pulse-soft bg-chalk-500')}
      />
      {r.status === 'live' ? 'Rules read live from the keeper.' : 'Checking the keeper…'}
      {r.mode === 'demo' && (
        <span className="text-warn">Demo data: pool figures are samples, and no real funds are involved yet.</span>
      )}
      {r.prelaunch && (
        <span className="text-warn">{BRAND.cashtag} has not launched yet: these are the rules it starts with.</span>
      )}
      {r.mode === 'dry-run' && <span className="text-warn">Dry run: the keeper is watching but not sending.</span>}
    </p>
  );
}

function Hero({ r }: { r: Rules }) {
  return (
    <header className="relative overflow-hidden border-b border-deep-700/70">
      <div
        className="pointer-events-none absolute -top-48 left-[-8%] h-[420px] w-[620px] rounded-full opacity-50 blur-3xl"
        style={{ background: 'radial-gradient(closest-side, rgb(255 90 31 / 0.1), transparent)' }}
      />
      <div className="relative mx-auto max-w-[86rem] px-5 pt-14 pb-12 lg:pt-20 lg:pb-14">
        <div className="eyebrow flex items-center gap-2 text-chalk-400">
          <span className="h-1.5 w-1.5 rounded-full bg-signal" />
          Documentation
        </div>
        <h1 className="display mt-5 text-4xl text-chalk-100 sm:text-5xl lg:text-6xl">
          How {BRAND.name} <span className="text-signal">works.</span>
        </h1>
        <p className="mt-6 max-w-2xl text-lg leading-relaxed text-chalk-300">
          Who is covered, when a rescue is sent and when it is not, what a refund pays, where the money comes from,
          and where the limits are. The rules shown are the ones in force, read from the keeper.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
          <a href="#quick-start" className={buttonClass('primary', 'md')}>
            Quick start
          </a>
          <a href="#calculator" className={buttonClass('secondary', 'md')}>
            Rescue calculator
          </a>
          <a href="#risks" className={buttonClass('ghost', 'md')}>
            Risks and limits
          </a>
        </div>
        <div className="mt-7">
          <RulesStatus r={r} />
        </div>
      </div>
    </header>
  );
}

/* ----------------------------------- rail --------------------------------- */

const SHORTCUTS: { href: string; label: string }[] = [
  { href: '/trade', label: 'Open the terminal' },
  { href: '/rescue', label: 'Check a wallet’s cover' },
  { href: '/queue', label: 'View the refund queue' },
];

function Rail({ r }: { r: Rules }) {
  return (
    <aside aria-label="Rules and shortcuts" className="sticky top-15 hidden self-start py-12 xl:block">
      <RulesCard r={r} />
      <div className="mt-4 rounded-lg border border-deep-700 bg-deep-850 px-4 py-3.5">
        <div className="eyebrow">Go to</div>
        <ul className="mt-2">
          {SHORTCUTS.map((s) => (
            <li key={s.href}>
              <Link
                href={s.href}
                className="group flex items-center justify-between py-1.5 text-[13px] text-chalk-300 transition-colors hover:text-signal"
              >
                {s.label}
                <ArrowUpRight size={13} className="text-chalk-500 transition-colors group-hover:text-signal" />
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}

/* ----------------------------------- page --------------------------------- */

export function DocsView() {
  const r = useRules();
  const active = useActiveSection();

  return (
    <main>
      <Hero r={r} />
      <SectionPicker active={active} />
      <div className="mx-auto w-full max-w-[86rem] px-5 lg:grid lg:grid-cols-[13.5rem_minmax(0,1fr)] lg:gap-12 xl:grid-cols-[13.5rem_minmax(0,1fr)_17rem]">
        <Sidebar active={active} />
        <article className="min-w-0 pt-10 pb-24 lg:pt-12">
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
        <Rail r={r} />
      </div>
    </main>
  );
}
