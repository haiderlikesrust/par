import Link from 'next/link';
import type { ComponentType, ReactNode, SVGProps } from 'react';
import { CoinIcon, QueueIcon, ShieldIcon, TradeIcon } from '@/components/ui/icons';
import { cx } from '@/lib/format';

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
    <div className="reveal max-w-2xl">
      <div className="eyebrow flex items-center gap-2.5 text-lime">
        <span aria-hidden="true" className="h-px w-6 bg-lime/60" />
        {eyebrow}
      </div>
      <h2 className="display mt-4 text-4xl text-fog-100 sm:text-5xl">{title}</h2>
      {children && <p className="mt-5 text-base leading-relaxed text-pretty text-fog-400">{children}</p>}
    </div>
  );
}

/* ------------------------------ How it works ------------------------------ */

type Icon = ComponentType<SVGProps<SVGSVGElement> & { size?: number }>;

const STEPS: { n: string; title: string; body: string; icon: Icon; accent?: boolean }[] = [
  {
    n: '01',
    title: 'Hold $PARRY',
    body: 'Keep it in the wallet you trade with. Cover starts the moment the tokens arrive: no staking, no lock-up, no waiting period.',
    icon: CoinIcon,
  },
  {
    n: '02',
    title: 'Trade as usual',
    body: 'Long or short here or on Hyperliquid itself. Parry reads your public position. It never holds your funds or your keys.',
    icon: TradeIcon,
  },
  {
    n: '03',
    title: 'Parry steps in',
    body: 'When a cross-margin position is about 0.6% from liquidation, the pool sends USDC to your account to restore a buffer.',
    icon: ShieldIcon,
    accent: true,
  },
  {
    n: '04',
    title: 'Or you are queued',
    body: 'Liquidated anyway? Your loss joins the refund queue and is paid first in, first out as fees arrive.',
    icon: QueueIcon,
  },
];

export function HowItWorks() {
  return (
    <section id="how" className="mx-auto max-w-6xl scroll-mt-20 px-5 py-24">
      <SectionHead eyebrow="How it works" title="Four steps. One of them is doing nothing.">
        There is no sign-up and nothing to switch on. If your wallet holds enough $PARRY, its
        Hyperliquid account is watched.
      </SectionHead>
      <ol className="reveal mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {STEPS.map((s, i) => (
          <li
            key={s.n}
            className={cx(
              'surface lift relative rounded-lg border p-6',
              s.accent ? 'border-lime/40' : 'border-ink-700',
            )}
          >
            {s.accent && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-lg"
                style={{ background: 'radial-gradient(120% 70% at 50% 0%, rgb(200 255 46 / 0.12), transparent 62%)' }}
              />
            )}
            {/* one step leads to the next */}
            {i < STEPS.length - 1 && (
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                className="absolute top-9 -right-[17px] z-10 hidden text-ink-500 lg:block"
              >
                <path d="m5 3 5 5-5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
            <div className="relative flex items-center justify-between">
              <span
                className={cx(
                  'flex h-11 w-11 items-center justify-center rounded-md border',
                  s.accent ? 'border-lime/40 bg-lime-900 text-lime' : 'border-ink-600 bg-ink-800 text-fog-200',
                )}
              >
                <s.icon size={20} />
              </span>
              <span className={cx('num text-xs', s.accent ? 'text-lime' : 'text-fog-500')}>{s.n}</span>
            </div>
            <h3 className="relative mt-6 text-lg font-semibold text-fog-100">{s.title}</h3>
            <p className="relative mt-2.5 text-sm leading-relaxed text-fog-400">{s.body}</p>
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
      className={cx(
        'relative rounded-lg border p-5',
        accent ? 'border-lime/45 bg-lime-900 shadow-lime' : 'surface border-ink-600',
      )}
    >
      <div className={cx('eyebrow', accent && 'text-lime/70')}>{label}</div>
      <div className={cx('num mt-2 text-2xl', accent ? 'text-lime' : 'text-fog-100')}>{value}</div>
      <p className={cx('mt-2 text-[13px] leading-relaxed', accent ? 'text-fog-300' : 'text-fog-400')}>{note}</p>
    </div>
  );
}

/** Money moving from one box to the next: the dashes travel the way it flows. */
function Arrow({ label }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-1 lg:flex-col lg:px-1 lg:py-0" aria-hidden="true">
      {label && <span className="num text-[11px] whitespace-nowrap text-fog-500">{label}</span>}
      <svg width="44" height="12" viewBox="0 0 44 12" fill="none" className="rotate-90 text-lime/70 lg:rotate-0">
        <path className="flow-dash" d="M0 6h38" stroke="currentColor" strokeWidth="1.5" />
        <path d="m35 1.5 5 4.5-5 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

export function PoolFlow() {
  return (
    <section className="relative border-y border-ink-700 bg-ink-950">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-70"
        style={{ background: 'radial-gradient(48% 60% at 50% 62%, rgb(200 255 46 / 0.06), transparent)' }}
      />
      <div className="relative mx-auto max-w-6xl px-5 py-24">
        <SectionHead eyebrow="The pool" title="Funded by trading, not by promises.">
          Every buy and sell of $PARRY on Montra pays the pool&apos;s 3% fee in HYPE. Montra keeps
          0.4%; the creator share funds the pool. Nothing is minted, and the pool only ever spends
          what it has actually received.
        </SectionHead>

        <div className="reveal mt-12 grid items-stretch gap-2 lg:grid-cols-[1fr_auto_1fr_auto_1.15fr]">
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
      <ul className="reveal mt-12 grid gap-x-10 gap-y-10 sm:grid-cols-2 lg:grid-cols-3">
        {LIMITS.map((l, i) => (
          <li key={l.title} className="group relative border-t border-ink-600 pt-5">
            {/* the rule's top edge lights up under the pointer */}
            <span
              aria-hidden="true"
              className="absolute -top-px left-0 h-px w-10 bg-lime/70 transition-[width] duration-300 group-hover:w-full"
            />
            <div className="num text-[11px] text-fog-500">{String(i + 1).padStart(2, '0')}</div>
            <h3 className="mt-2 text-[15px] font-semibold text-fog-100">{l.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-fog-400">{l.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
