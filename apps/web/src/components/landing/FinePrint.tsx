'use client';

import Link from 'next/link';
import { BRAND } from '@app/shared';
import { ChevronDown } from '@/components/ui/icons';
import { rescuesText } from '@/lib/cover';
import { pct, plural } from '@/lib/rules';
import { listCoins, roomAt, useReachRules } from '@/lib/venue/reach';
import { Band, BandHead } from './parts';

/**
 * What the pool does not do, as plain questions that open on a tap. A pool
 * is only worth trusting if its limits are easy to find, so every one is
 * here, in two columns on a wide screen.
 */
export function FinePrint() {
  const r = useReachRules();
  const { cfg, rules } = r;
  const markets = r.everyMarket ? 'every market' : listCoins(r.coins);
  const tiers = rules.tiers.map((t) => `${t.name} ${rescuesText(t.rescuesPerPosition).toLowerCase()}`).join(', ');

  const items: { q: string; a: string }[] = [
    r.hasRefundOnly
      ? {
          q: 'Is every leverage setting rescued?',
          a: `No. A rescue can add margin only up to what the position itself must hold. Above ${r.rescueCap}× on ${listCoins(r.sameAs)} that leaves too little room, so those positions are never topped up. If one is liquidated, the loss joins the refund line.`,
        }
      : {
          q: 'Does high leverage get the same rescue?',
          a: `A rescue can add margin only up to what the position itself must hold, so the higher the leverage, the less it can restore. At ${r.maxLeverage}× on ${listCoins(r.sameAs)} it is sent ${pct(roomAt(r, r.maxLeverage).line * 100)} from liquidation and puts back ${pct(roomAt(r, r.maxLeverage).restored * 100)} at most, so a fast move often gets there first.`,
        },
    {
      q: 'How fast is a rescue?',
      a: 'The top-up is a deposit from Solana into your Orderly account, and it needs about half a minute to count. A fast move can get there first. That is what the refund line is for.',
    },
    {
      q: 'Which positions are covered?',
      a: `Cross-margin positions in ${markets}, on the account opened through ${BRAND.name}. An isolated position keeps its own margin: it can be refunded, not rescued.`,
    },
    {
      q: 'How many times can one position be rescued?',
      a: `A set number of times: ${tiers}. After that it is left to the refund line.`,
    },
    {
      q: 'Can one big position empty the pool?',
      a: `No. One rescue takes at most ${pct(cfg.maxRescuePoolPct)} of the pool. A position too large for the pool to move is not rescued; it is queued.`,
    },
    {
      q: 'When are refunds paid?',
      a: 'From fee income, oldest first, as it arrives. A quiet market pays slowly. There is no promised amount and no promised date.',
    },
    {
      q: 'What stops someone gaming a rescue?',
      a: `Withdrawing collateral, or raising a rescued position’s leverage, within ${plural(cfg.postRescueWatchHours, 'hour')} of a rescue suspends cover for ${plural(cfg.suspensionDays, 'day')}.`,
    },
    {
      q: 'What else could go wrong?',
      a: 'Orderly’s books are thinner than the largest exchanges’, so big orders move the price. All of this also depends on Orderly, and on the link between Solana and Orderly, staying up.',
    },
  ];

  const half = Math.ceil(items.length / 2);
  const columns = [items.slice(0, half), items.slice(half)];

  return (
    <Band>
      <BandHead
        title="The fine print, up front"
        action={
          <Link href="/docs" className="text-[13.5px] font-medium text-brand-400 underline decoration-brand/30 underline-offset-4 hover:decoration-brand">
            Every rule, in the docs
          </Link>
        }
      >
        Rescues are best-effort and refunds are paid as fees arrive. Neither is guaranteed. Here is where the limits are.
      </BandHead>
      <div className="reveal grid gap-3 lg:grid-cols-2">
        {columns.map((col, i) => (
          <div key={i} className="space-y-3">
            {col.map((it) => (
              <details key={it.q} className="group rounded-[20px] border border-paper-700/80 bg-paper-850 shadow-soft open:shadow-surface">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 px-5 py-4 text-[15px] font-medium text-ink-100 [&::-webkit-details-marker]:hidden">
                  {it.q}
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-paper-750 text-ink-400 transition-transform group-open:rotate-180">
                    <ChevronDown size={14} />
                  </span>
                </summary>
                <p className="px-5 pb-5 text-[14px] leading-relaxed text-ink-400">{it.a}</p>
              </details>
            ))}
          </div>
        ))}
      </div>
    </Band>
  );
}
