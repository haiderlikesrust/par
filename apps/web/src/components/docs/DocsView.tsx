'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { ArrowUpRight, ChevronDown } from '@/components/ui/icons';
import { cx } from '@/lib/format';
import { DOC_GROUPS, DOC_LINKS } from './nav';
import { RulesCard } from './RulesCard';
import { useRules, type Rules } from './rules';
import { Pool, Queue, Token, Verify } from './sections/Money';
import { Api, FaqSection, Glossary, Risks } from './sections/Reference';
import { CalculatorSection, Coverage, Pacing, Rescues, Statuses, Tiers, Withdrawals } from './sections/Shield';
import { Overview, QuickStart } from './sections/Start';
import { Agent, Fees, Terminal } from './sections/Trading';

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
          <ul className="border-l border-ink-700">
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
                        ? 'border-lime font-medium text-fog-100'
                        : 'border-transparent text-fog-400 hover:border-ink-500 hover:text-fog-100',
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

/** On phones and tablets the table of contents is a picker pinned under the header. */
function SectionPicker({ active }: { active: string }) {
  const label = DOC_LINKS.find((l) => l.id === active)?.label ?? '';
  return (
    <div className="sticky top-15 z-20 border-b border-ink-700 bg-ink-900/90 backdrop-blur-xl lg:hidden">
      <label className="relative mx-auto flex h-12 max-w-[86rem] items-center gap-3 px-5 focus-within:text-lime">
        <span className="eyebrow shrink-0">On this page</span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-fog-100">{label}</span>
        <ChevronDown className="shrink-0 text-fog-400" />
        <select
          aria-label="Jump to a section"
          value={active}
          onChange={(e) => {
            window.location.hash = e.target.value;
          }}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        >
          {DOC_GROUPS.map((group) => (
            <optgroup key={group.title} label={group.title}>
              {group.items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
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
    <p role="status" className="flex max-w-2xl flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-fog-400">
      <span
        aria-hidden="true"
        className={cx('h-1.5 w-1.5 rounded-full', r.status === 'live' ? 'bg-lime' : 'animate-pulse-soft bg-fog-500')}
      />
      {r.status === 'live' ? 'Rules read live from the keeper.' : 'Checking the keeper…'}
      {r.mode === 'demo' && (
        <span className="text-warn">Demo data: pool figures are samples, and no real funds are involved yet.</span>
      )}
      {r.prelaunch && (
        <span className="text-warn">$PARRY has not launched yet: these are the rules it starts with.</span>
      )}
      {r.mode === 'dry-run' && <span className="text-warn">Dry run: the keeper is watching but not sending.</span>}
    </p>
  );
}

function Hero({ r }: { r: Rules }) {
  return (
    <header className="relative overflow-hidden border-b border-ink-700">
      <div className="grid-bg pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_60%_100%_at_15%_0%,black,transparent)]" />
      <div
        className="pointer-events-none absolute -top-48 left-[-8%] h-[420px] w-[620px] rounded-full opacity-50 blur-3xl"
        style={{ background: 'radial-gradient(closest-side, rgb(200 255 46 / 0.14), transparent)' }}
      />
      <div className="relative mx-auto max-w-[86rem] px-5 pt-14 pb-12 lg:pt-20 lg:pb-14">
        <div className="eyebrow flex items-center gap-2 text-fog-400">
          <span className="h-1.5 w-1.5 rounded-full bg-lime" />
          Documentation
        </div>
        <h1 className="display mt-5 text-5xl text-fog-100 sm:text-6xl lg:text-7xl">
          How Parry <span className="text-lime italic">works.</span>
        </h1>
        <p className="mt-6 max-w-2xl text-lg leading-relaxed text-fog-300">
          Who is covered, when a rescue fires, how much is sent, what happens when it is not enough, and where the
          money comes from. The numbers are the rules in force, not a description of them.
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
  { href: '/shield', label: 'Check a wallet’s cover' },
  { href: '/queue', label: 'View the refund queue' },
];

function Rail({ r }: { r: Rules }) {
  return (
    <aside aria-label="Rules and shortcuts" className="sticky top-15 hidden self-start py-12 xl:block">
      <RulesCard r={r} />
      <div className="mt-4 rounded-lg border border-ink-700 bg-ink-850 px-4 py-3.5">
        <div className="eyebrow">Go to</div>
        <ul className="mt-2">
          {SHORTCUTS.map((s) => (
            <li key={s.href}>
              <Link
                href={s.href}
                className="group flex items-center justify-between py-1.5 text-[13px] text-fog-300 transition-colors hover:text-lime"
              >
                {s.label}
                <ArrowUpRight size={13} className="text-fog-500 transition-colors group-hover:text-lime" />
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
          <CalculatorSection r={r} />
          <Tiers r={r} />
          <Coverage r={r} />
          <Pacing r={r} />
          <Withdrawals r={r} />
          <Statuses />
          <Queue r={r} />
          <Pool r={r} />
          <Verify r={r} />
          <Token r={r} />
          <Terminal />
          <Agent />
          <Fees r={r} />
          <Api />
          <Glossary />
          <Risks />
          <FaqSection r={r} />
        </article>
        <Rail r={r} />
      </div>
    </main>
  );
}
