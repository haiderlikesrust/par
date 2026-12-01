import Link from 'next/link';
import type { ReactNode } from 'react';

export function SectionHead({
  eyebrow,
  title,
  children,
}: {
  eyebrow: string;
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="max-w-2xl">
      <div className="eyebrow text-lime">{eyebrow}</div>
      <h2 className="display mt-3 text-4xl text-fog-100 sm:text-5xl">{title}</h2>
      {children && <p className="mt-5 text-base leading-relaxed text-fog-400">{children}</p>}
    </div>
  );
}

/* ------------------------------ How it works ------------------------------ */

const STEPS: { n: string; title: string; body: string }[] = [
  {
    n: '01',
    title: 'Hold $PARRY',
    body: 'Keep it in the wallet you trade with. Cover starts the moment the tokens arrive: no staking, no lock-up, no waiting period.',
  },
  {
    n: '02',
    title: 'Trade as usual',
    body: 'Long or short here or on Hyperliquid itself. Parry reads your public position. It never holds your funds or your keys.',
  },
  {
    n: '03',
    title: 'Parry steps in',
    body: 'When a cross-margin position is about 0.6% from liquidation, the pool sends USDC to your account to restore a buffer.',
  },
  {
    n: '04',
    title: 'Or you are queued',
    body: 'Liquidated anyway? Your loss joins the refund queue and is paid first in, first out as fees arrive.',
  },
];

export function HowItWorks() {
  return (
    <section id="how" className="mx-auto max-w-6xl scroll-mt-20 px-5 py-24">
      <SectionHead eyebrow="How it works" title="Four steps. One of them is doing nothing.">
        There is no sign-up and nothing to switch on. If your wallet holds enough $PARRY, its
        Hyperliquid account is watched.
      </SectionHead>
      <ol className="mt-12 grid gap-px overflow-hidden rounded-lg border border-ink-700 bg-ink-700 sm:grid-cols-2 lg:grid-cols-4">
        {STEPS.map((s) => (
          <li key={s.n} className="bg-ink-850 p-6">
            <div className="num text-sm text-lime">{s.n}</div>
            <h3 className="mt-6 text-lg font-semibold text-fog-100">{s.title}</h3>
            <p className="mt-2.5 text-sm leading-relaxed text-fog-400">{s.body}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

/* -------------------------------- Pool flow ------------------------------- */

function FlowNode({
  label,
  value,
  note,
  accent,
}: {
  label: string;
  value: string;
  note: string;
  accent?: boolean;
}) {
  return (
    <div
      className={`rounded-lg border p-5 ${
        accent ? 'border-lime/40 bg-lime-900' : 'border-ink-600 bg-ink-850'
      }`}
    >
      <div className="eyebrow">{label}</div>
      <div className={`num mt-2 text-2xl ${accent ? 'text-lime' : 'text-fog-100'}`}>{value}</div>
      <p className="mt-2 text-[13px] leading-relaxed text-fog-400">{note}</p>
    </div>
  );
}

function Arrow({ label }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-1 text-fog-500 lg:flex-col lg:px-1 lg:py-0" aria-hidden="true">
      {label && <span className="num text-[11px] whitespace-nowrap">{label}</span>}
      <svg width="28" height="12" viewBox="0 0 28 12" fill="none" className="rotate-90 lg:rotate-0">
        <path d="M0 6h25m-5-5 5 5-5 5" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    </div>
  );
}

export function PoolFlow() {
  return (
    <section className="border-y border-ink-700 bg-ink-950">
      <div className="mx-auto max-w-6xl px-5 py-24">
        <SectionHead eyebrow="The pool" title="Funded by trading, not by promises.">
          Every buy and sell of $PARRY on Montra pays the pool&apos;s 3% fee in HYPE. Montra keeps
          0.4%; the creator share funds the pool. Nothing is minted, and the pool only ever spends
          what it has actually received.
        </SectionHead>

        <div className="mt-12 grid items-stretch gap-2 lg:grid-cols-[1fr_auto_1fr_auto_1.15fr]">
          <FlowNode
            label="$PARRY trades"
            value="3% fee"
            note="Charged by the Uniswap v4 pool on every buy and sell. The token itself has no tax."
          />
          <Arrow label="up to 2.6%" />
          <FlowNode
            label="Parry pool"
            value="USDC"
            note="Creator fees are claimed, converted and held as USDC on Hyperliquid, in a public wallet."
            accent
          />
          <Arrow />
          <div className="grid gap-2">
            <FlowNode
              label="70% · live protection"
              value="Margin top-ups"
              note="Sent straight to holders' accounts as they near liquidation."
            />
            <FlowNode
              label="30% · refund queue"
              value="Refunds"
              note="Paid to liquidated holders, oldest first."
            />
          </div>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------ Straight talk ----------------------------- */

const LIMITS: { title: string; body: string }[] = [
  {
    title: 'Rescues are best-effort',
    body: 'On a 40× market, 0.6% can vanish in a second. Sometimes the top-up loses the race. That is what the refund queue is for.',
  },
  {
    title: 'Cross margin, liquid markets',
    body: 'Rescues cover cross-margin positions in markets such as BTC, ETH, SOL and HYPE. Hyperliquid lets nobody add margin to someone else’s isolated position, so those can only be queued.',
  },
  {
    title: 'Rescues are counted',
    body: 'Each tier has a number of rescues per position, and Gold has no limit. Once a position has used them it is left to the refund queue.',
  },
  {
    title: 'The pool is paced',
    body: 'So it cannot be drained in one go, a single rescue takes only a small share of the pool and there is a daily ceiling. A position too large for the pool to move is queued, not rescued.',
  },
  {
    title: 'Refunds follow fees',
    body: 'The queue is paid from fee inflow. A quiet week pays slowly. There is no promised amount and no promised date.',
  },
  {
    title: 'Pulling collateral counts',
    body: 'Money you withdraw yourself is subtracted from a top-up, and withdrawing right after a rescue suspends cover for 30 days.',
  },
];

export function StraightTalk() {
  return (
    <section className="mx-auto max-w-6xl px-5 py-24">
      <SectionHead eyebrow="Straight talk" title="What Parry does not do.">
        A protection pool is only worth trusting if its limits are stated up front. These are
        ours, and{' '}
        <Link href="/docs" className="text-lime underline decoration-lime/30 underline-offset-4 hover:decoration-lime">
          the docs
        </Link>{' '}
        have every rule in full.
      </SectionHead>
      <ul className="mt-12 grid gap-x-10 gap-y-9 sm:grid-cols-2 lg:grid-cols-3">
        {LIMITS.map((l) => (
          <li key={l.title} className="border-t border-ink-600 pt-5">
            <h3 className="text-[15px] font-semibold text-fog-100">{l.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-fog-400">{l.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
