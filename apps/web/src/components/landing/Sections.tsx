'use client';

import Link from 'next/link';
import type { ComponentType, ReactNode, SVGProps } from 'react';
import { BRAND } from '@app/shared';
import { CoinIcon, QueueIcon, RescueIcon, TradeIcon } from '@/components/ui/icons';
import { rescuesText } from '@/lib/cover';
import { cx } from '@/lib/format';
import { pct, plural, share, trim } from '@/lib/rules';
import { listCoins, roomAt, useReachRules } from '@/lib/venue/reach';

const T = BRAND.cashtag;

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
      <div className="eyebrow flex items-center gap-2.5 text-signal">
        <span aria-hidden="true" className="h-px w-6 bg-signal/60" />
        {eyebrow}
      </div>
      <h2 className="display mt-4 text-3xl text-chalk-100 sm:text-[2.5rem]">{title}</h2>
      {children && <p className="mt-5 text-base leading-relaxed text-pretty text-chalk-400">{children}</p>}
    </div>
  );
}

/* ------------------------------ How it works ------------------------------ */

type Icon = ComponentType<SVGProps<SVGSVGElement> & { size?: number }>;

export function HowItWorks() {
  const { cfg } = useReachRules();

  const steps: { n: string; title: string; body: string; icon: Icon; accent?: boolean }[] = [
    {
      n: '01',
      title: `Hold ${T}`,
      body: 'Keep it in the Solana wallet you trade with. Cover follows the balance: no staking, no lock-up, nothing to claim.',
      icon: CoinIcon,
    },
    {
      n: '02',
      title: 'Open your account here',
      body: `Connect the wallet, deposit USDC and trade on Orderly’s order book. Cover applies to the account you open through ${BRAND.name}, on cross margin.`,
      icon: TradeIcon,
    },
    {
      n: '03',
      title: `${BRAND.name} answers`,
      body: `When your account is about ${pct(cfg.triggerBufferPct)} from liquidation and there is room to add margin, the pool deposits USDC into it. That takes about half a minute to count.`,
      icon: RescueIcon,
      accent: true,
    },
    {
      n: '04',
      title: 'Or you are queued',
      body: 'Liquidated anyway, or at a leverage with no room for a rescue? The loss joins the refund queue and is paid to your wallet in USDC, oldest first, as fees arrive.',
      icon: QueueIcon,
    },
  ];

  return (
    <section id="how" className="mx-auto max-w-6xl scroll-mt-20 px-5 py-24">
      <SectionHead eyebrow="How it works" title="Four steps. The pool takes the last two.">
        There is no sign-up and nothing to switch on. If your wallet holds enough {T}, its account here is
        watched.
      </SectionHead>
      <ol className="reveal mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map((s, i) => (
          <li
            key={s.n}
            className={cx(
              'surface lift relative rounded-lg border p-6',
              s.accent ? 'border-signal/40' : 'border-deep-700',
            )}
          >
            {s.accent && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-lg"
                style={{ background: 'radial-gradient(120% 70% at 50% 0%, rgb(255 90 31 / 0.12), transparent 62%)' }}
              />
            )}
            {/* one step leads to the next */}
            {i < steps.length - 1 && (
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                className="absolute top-9 -right-[17px] z-10 hidden text-deep-500 lg:block"
              >
                <path d="m5 3 5 5-5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
            <div className="relative flex items-center justify-between">
              <span
                className={cx(
                  'flex h-11 w-11 items-center justify-center rounded-md border',
                  s.accent ? 'border-signal/40 bg-signal-900 text-signal' : 'border-deep-600 bg-deep-800 text-chalk-200',
                )}
              >
                <s.icon size={20} />
              </span>
              <span className={cx('num text-xs', s.accent ? 'text-signal' : 'text-chalk-500')}>{s.n}</span>
            </div>
            <h3 className="relative mt-6 text-lg font-semibold text-chalk-100">{s.title}</h3>
            <p className="relative mt-2.5 text-sm leading-relaxed text-chalk-400">{s.body}</p>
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
        accent ? 'border-signal/45 bg-signal-900 shadow-signal' : 'surface border-deep-600',
      )}
    >
      <div className={cx('eyebrow', accent && 'text-signal/70')}>{label}</div>
      <div className={cx('mt-2 text-2xl font-semibold tracking-tight', accent ? 'text-signal' : 'text-chalk-100')}>{value}</div>
      <p className={cx('mt-2 text-[13px] leading-relaxed', accent ? 'text-chalk-300' : 'text-chalk-400')}>{note}</p>
    </div>
  );
}

/** Money moving from one box to the next: the dashes travel the way it flows. */
function Arrow({ label }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-1 lg:flex-col lg:px-1 lg:py-0" aria-hidden="true">
      {label && <span className="num text-[11px] whitespace-nowrap text-chalk-500">{label}</span>}
      <svg width="44" height="12" viewBox="0 0 44 12" fill="none" className="rotate-90 text-signal/70 lg:rotate-0">
        <path className="flow-dash" d="M0 6h38" stroke="currentColor" strokeWidth="1.5" />
        <path d="m35 1.5 5 4.5-5 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

/** Meteora keeps a fifth of what its pools charge. */
const METEORA_KEEPS = 0.2;

export function PoolFlow() {
  const { cfg, rules } = useReachRules();
  const reaches = trim(rules.feePct * (1 - METEORA_KEEPS), 1);

  return (
    <section className="relative border-y border-deep-700 bg-deep-950">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-70"
        style={{ background: 'radial-gradient(48% 60% at 50% 62%, rgb(255 90 31 / 0.06), transparent)' }}
      />
      <div className="relative mx-auto max-w-6xl px-5 py-24">
        <SectionHead eyebrow="The pool" title="Funded by trading, not by promises.">
          Every buy and sell of {T} on Meteora pays a {pct(rules.feePct)} fee in SOL. Meteora keeps a
          fifth. The rest is claimed, swapped to USDC and split between rescues and refunds. Nothing is
          minted, and the pool only ever spends what it has received.
        </SectionHead>

        <div className="reveal mt-12 grid items-stretch gap-2 lg:grid-cols-[1fr_auto_1fr_auto_1.15fr]">
          <div className="grid gap-2">
            <FlowNode
              label={`${T} trades`}
              value={`${pct(rules.feePct)} fee`}
              note="Taken in SOL by Meteora on every buy and sell. The token itself has no tax."
            />
            <FlowNode
              label="Trades on the terminal"
              value={`${BRAND.name}’s fee`}
              note="A small fee on top of Orderly’s own. Orderly pays it out daily and it is added to the pool."
            />
          </div>
          <Arrow label={`about ${reaches}%`} />
          <FlowNode
            label={`${BRAND.name} pool`}
            value="USDC"
            note="Claimed, swapped on Solana and held as USDC in one public wallet. Every payment out of it is a transaction anyone can look up."
            accent
          />
          <Arrow />
          <div className="grid gap-2">
            <FlowNode
              label={`${share(cfg.protectionShare)} · rescues`}
              value="Margin top-ups"
              note="Deposited into holders’ trading accounts as they near liquidation."
            />
            <FlowNode
              label={`${share(1 - cfg.protectionShare)} · refunds`}
              value="Refund queue"
              note="Sent to liquidated holders’ wallets, oldest first."
            />
          </div>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------ Straight talk ----------------------------- */

export function StraightTalk() {
  const r = useReachRules();
  const { cfg, rules } = r;
  const markets = r.everyMarket ? 'every market' : listCoins(r.coins);
  const tiers = rules.tiers.map((t) => `${t.name} ${rescuesText(t.rescuesPerPosition).toLowerCase()}`).join(', ');

  const limits: { title: string; body: string }[] = [
    r.hasRefundOnly
      ? {
          title: 'High leverage is refund only',
          body: `A rescue can add margin only up to what the position itself must hold. Above ${r.rescueCap}× on ${listCoins(r.sameAs)} that leaves too little room, so those positions are never topped up. If one is liquidated, the loss joins the refund queue.`,
        }
      : {
          title: 'A rescue needs room',
          body: `A rescue can add margin only up to what the position itself must hold. The higher the leverage, the less it can restore. At ${r.maxLeverage}× on ${listCoins(r.sameAs)} it is sent ${pct(roomAt(r, r.maxLeverage).line * 100)} from liquidation and puts back ${pct(roomAt(r, r.maxLeverage).restored * 100)} at most, so a fast move often gets there first.`,
        },
    {
      title: 'A rescue takes half a minute',
      body: 'The top-up is a deposit from Solana into your Orderly account, and it needs about half a minute to count. A fast move can get there first. That is what the refund queue is for.',
    },
    {
      title: r.everyMarket ? 'Cross margin only' : `Cross margin, ${plural(r.coins.length, 'market')}`,
      body: `Rescues cover cross-margin positions in ${markets}, on the account opened through ${BRAND.name}. An isolated position keeps its own margin: it can be refunded, not rescued.`,
    },
    {
      title: 'Rescues are counted',
      body: `One position is rescued a set number of times: ${tiers}. After that it is left to the refund queue.`,
    },
    {
      title: `One rescue, at most ${pct(cfg.maxRescuePoolPct)} of the pool`,
      body: 'So a single position cannot empty it. One too large for the pool to move is not rescued. It is queued.',
    },
    {
      title: 'Refunds follow fees',
      body: 'The queue is paid from fee income, oldest first, as it arrives. A quiet market pays slowly. There is no promised amount and no promised date.',
    },
    {
      title: 'Lever up after a rescue and cover stops',
      body: `Withdrawing collateral, or raising a rescued position’s leverage, within ${plural(cfg.postRescueWatchHours, 'hour')} of a rescue suspends cover for ${plural(cfg.suspensionDays, 'day')}.`,
    },
    {
      title: 'Orderly is a smaller venue',
      body: 'Its books are thinner than the largest exchanges’, so big orders move the price. All of this also depends on Orderly, and on the link between Solana and Orderly, staying up.',
    },
  ];

  return (
    <section className="mx-auto max-w-6xl px-5 py-24">
      <SectionHead eyebrow="Straight talk" title={`What ${BRAND.name} does not do.`}>
        A pool is only worth trusting if its limits are stated up front. These are ours, and{' '}
        <Link href="/docs" className="text-signal underline decoration-signal/30 underline-offset-4 hover:decoration-signal">
          the docs
        </Link>{' '}
        have every rule in full.
      </SectionHead>
      <ul className="reveal mt-12 grid gap-x-10 gap-y-10 sm:grid-cols-2 lg:grid-cols-4">
        {limits.map((l, i) => (
          <li key={l.title} className="group relative border-t border-deep-600 pt-5">
            {/* the rule's top edge lights up under the pointer */}
            <span
              aria-hidden="true"
              className="absolute -top-px left-0 h-px w-10 bg-signal/70 transition-[width] duration-300 group-hover:w-full"
            />
            <div className="num text-[11px] text-chalk-500">{String(i + 1).padStart(2, '0')}</div>
            <h3 className="mt-2 text-[15px] font-semibold text-chalk-100">{l.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-chalk-400">{l.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
