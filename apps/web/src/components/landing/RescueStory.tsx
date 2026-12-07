'use client';

import Link from 'next/link';
import type { CSSProperties } from 'react';
import { BRAND } from '@app/shared';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { ArrowUpRight } from '@/components/ui/icons';
import { Pill, TierPill } from '@/components/ui/primitives';
import { fmtUsd } from '@/lib/format';
import { pct } from '@/lib/rules';
import { roomAt, useReachRules } from '@/lib/venue/reach';

/**
 * The product in one picture: what happens to a holder's position.
 *
 * The first card is a position the pool can reach. It drifts to the Mayday
 * line, is sent margin and stands further from liquidation again. The second
 * is one opened at the highest leverage, where there is no room to add margin:
 * it can only be refunded.
 *
 * Every figure is worked out from the rules in force, so the picture cannot
 * promise more than the keeper does. It is an example, and says so.
 */

/** The size of the example position, in dollars. */
const NOTIONAL = 22_900;
/** The leverage of the example, where the rules allow a full rescue at it. */
const LEVERAGE = 20;

const frac = (f: number): string => pct(f * 100);

export function RescueStory() {
  const r = useReachRules();
  const { cfg } = r;
  const leverage = Math.min(LEVERAGE, r.rescueCap);
  const room = roomAt(r, leverage);

  const line = cfg.triggerBufferPct / 100;
  const opened = room.toLiquidation;
  // Where the position stands after the top-up. Never below the line, even under an odd rule set.
  const now = Math.max(line, room.restored);
  const topUp = (now - line) * NOTIONAL;
  const coin = r.coin;
  const silver = cfg.tiers.find((t) => t.id === 'silver');
  const allowed = silver?.rescuesPerPosition;

  // The bar runs from liquidation, at its left end, to a little past where the position opened.
  const axis = Math.max(opened, now) * 1.1;
  const x = (v: number): string => `${Math.min(100, (v / axis) * 100)}%`;
  const places = { '--story-open': x(opened), '--story-line': x(line), '--story-now': x(now) } as CSSProperties;

  const steps = [
    { tone: 'bg-signal', title: `Reached the ${BRAND.name} line`, note: `at ${frac(line)}` },
    { tone: 'bg-up', title: `Pool deposited ${fmtUsd(topUp, { decimals: 0 })} USDC`, note: 'into this account' },
    { tone: 'bg-up', title: 'Margin counted', note: 'about half a minute later' },
  ];

  return (
    <figure
      aria-label={`An example. A ${leverage}× long on ${coin} reaches the ${BRAND.name} line, ${frac(line)} from liquidation. The pool deposits ${fmtUsd(topUp, { decimals: 0 })} of margin and the position stands ${frac(now)} from liquidation again. A second position, opened at ${r.maxLeverage}×, has no room for a rescue: it is liquidated and its loss is queued for a refund.`}
    >
      {/* the position the pool can reach */}
      <div className="plate isolate overflow-hidden shadow-pop" aria-hidden="true">
        {/* a faint wash of signal light falling from the top corner */}
        <span
          className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-44 opacity-[0.09]"
          style={{ background: 'radial-gradient(70% 100% at 88% 0%, var(--color-signal), transparent)' }}
        />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 pt-5 sm:px-6 sm:pt-6">
          <CoinLogo coin={coin} size={30} />
          <span className="text-[15px] font-semibold text-chalk-100">{coin}-PERP</span>
          <Pill tone="ok">Long · {leverage}×</Pill>
          <span className="ml-auto flex items-center gap-2 text-xs text-chalk-500">
            <TierPill tier="silver" />
            {allowed != null && <span className="hidden min-[400px]:inline">Rescue 1 of {allowed}</span>}
          </span>
        </div>

        <div className="px-5 pt-6 sm:px-6">
          <div className="eyebrow">Room before liquidation</div>
          <div className="mt-2 flex flex-wrap items-end gap-x-3 gap-y-2">
            <span className="display text-[3.25rem] leading-[0.9] text-chalk-100">{frac(now)}</span>
            <Pill tone="ok" className="story-step-2 mb-1">
              +{fmtUsd(topUp, { decimals: 0 })} margin added
            </Pill>
          </div>
          <p className="mt-2 text-xs text-chalk-500">
            It was {frac(line)} when the pool stepped in.
          </p>
        </div>

        {/* the bar: liquidation at the left end, the position's room to its right */}
        <div className="px-5 pt-12 pb-9 sm:px-6" style={places}>
          <div className="relative h-2.5">
            <div className="absolute inset-0 rounded-full bg-deep-700" />
            <div className="absolute inset-y-0 left-0 w-3 rounded-l-full bg-down/70" />
            {/* what the pool put back */}
            <div
              className="story-fill absolute inset-y-0 rounded-r-full bg-up/75"
              style={{ left: x(line), width: `calc(${x(now)} - ${x(line)})` }}
            />
            {/* where the position opened */}
            <div className="absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-deep-500" style={{ left: x(opened) }} />
            {/* the line where the pool steps in */}
            <div className="absolute -top-6 -bottom-1.5 w-0.5 -translate-x-1/2 bg-signal" style={{ left: x(line) }} />
            <div className="absolute -top-[2.4rem] whitespace-nowrap" style={{ left: `calc(${x(line)} - 1px)` }}>
              <span className="block rounded-full bg-signal px-2 py-0.5 text-[10.5px] font-semibold text-signal-ink">
                {BRAND.name} line
              </span>
            </div>
            <span className="story-ping absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-signal" style={{ left: x(line) }} />
            {/* the position itself */}
            <span
              className="story-knob absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-[3px] border-deep-850 bg-chalk-100 shadow-[0_2px_10px_rgb(0_0_0/0.5)]"
              style={{ left: x(now) }}
            />
            <span className="absolute top-full left-0 mt-3 text-[11px] text-chalk-500">Liquidation</span>
            <span className="absolute top-full mt-3 -translate-x-full text-right text-[11px] whitespace-nowrap text-chalk-500" style={{ left: x(opened) }}>
              Opened at {frac(opened)}
            </span>
          </div>
        </div>

        <ol className="border-t border-deep-700 px-5 py-4 sm:px-6">
          {steps.map((s, i) => (
            <li key={s.title} className={`story-step-${i + 1} relative flex items-baseline gap-3 py-1.5`}>
              {i < steps.length - 1 && <span className="absolute top-[1.15rem] bottom-[-0.55rem] left-[3.5px] w-px bg-deep-600" />}
              <span className={`relative h-2 w-2 shrink-0 translate-y-[-1px] rounded-full ${s.tone}`} />
              <span className="text-[13px] text-chalk-200">{s.title}</span>
              <span className="ml-auto text-right text-xs text-chalk-500">{s.note}</span>
            </li>
          ))}
        </ol>
      </div>

      {/* the position it cannot reach */}
      <div className="panel mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-4 sm:px-6" aria-hidden="true">
        <CoinLogo coin="SOL" size={24} />
        <span className="text-sm font-semibold text-chalk-100">SOL-PERP</span>
        <Pill tone="down">Short · {r.maxLeverage}×</Pill>
        <Pill tone="warn" dot className="ml-auto">
          Refund queued
        </Pill>
        <p className="w-full text-xs leading-relaxed text-chalk-500">
          No room to add margin at {r.maxLeverage}×. It was liquidated, so the loss is queued and paid in USDC as
          fees arrive.
        </p>
      </div>

      <figcaption className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-1 text-[12px] text-chalk-500">
        An example, not live accounts.
        <Link
          href="/radar"
          className="inline-flex items-center gap-1 text-chalk-300 underline decoration-deep-500 underline-offset-4 hover:text-chalk-100 hover:decoration-signal"
        >
          See the live board
          <ArrowUpRight size={12} />
        </Link>
      </figcaption>
    </figure>
  );
}
