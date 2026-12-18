'use client';

import { useId, useState } from 'react';
import { BRAND } from '@app/shared';
import { QueueIcon, RescueIcon, TradeIcon } from '@/components/ui/icons';
import { Pill } from '@/components/ui/primitives';
import { IconBadge, Tile } from '@/components/ui/tiles';
import { REACH_LABEL, REACH_TONE } from '@/lib/cover';
import { cx } from '@/lib/format';
import { pct } from '@/lib/rules';
import { listCoins, roomAt, useReachRules } from '@/lib/venue/reach';
import { Band, BandHead } from './parts';

/** A fraction as a percentage with as many decimals as it needs: 0.036 → "3.6%". */
const frac = (f: number): string => pct(f * 100);

const LINE = 'lift line';

/** What happens when a trade goes wrong, from top to bottom, on a soft track. */
function WhatHappens() {
  const { cfg } = useReachRules();
  const events = [
    {
      icon: <TradeIcon size={17} />,
      tint: 'sand' as const,
      title: 'The price moves against you',
      body: 'Your account gets close to liquidation.',
    },
    {
      icon: <RescueIcon size={17} />,
      tint: 'iris' as const,
      title: 'The pool adds margin',
      body: `About ${pct(cfg.triggerBufferPct)} before liquidation, the pool sends USDC into your account. It counts in about half a minute.`,
    },
    {
      icon: <QueueIcon size={17} />,
      tint: 'peach' as const,
      title: 'Or you are paid back later',
      body: 'If a fast move gets there first, or your leverage leaves no room, the loss joins the refund line and is paid in USDC as fees come in.',
    },
  ];

  return (
    <Tile pad="lg" className="reveal flex flex-col lg:col-span-5">
      <h3 className="text-[17px] font-semibold text-ink-100">When a trade goes wrong</h3>
      <ol className="relative mt-6 flex-1 space-y-6">
        {/* the track the three moments sit on */}
        <span aria-hidden="true" className="absolute top-4 bottom-4 left-[17.5px] w-[3px] rounded-full bg-paper-750" />
        {events.map((e) => (
          <li key={e.title} className="relative flex gap-4">
            <IconBadge tint={e.tint} className="relative ring-4 ring-paper-850">
              {e.icon}
            </IconBadge>
            <div className="pt-1.5">
              <div className="text-[15px] font-semibold text-ink-100">{e.title}</div>
              <p className="mt-1 text-[14px] leading-relaxed text-ink-400">{e.body}</p>
            </div>
          </li>
        ))}
      </ol>
      <p className="mt-8 rounded-[16px] bg-paper-750 px-4 py-3.5 text-[13.5px] leading-relaxed text-ink-300">
        All you do is hold {BRAND.cashtag} in the wallet you trade with. No staking, no claiming, nothing to switch on.
      </p>
    </Tile>
  );
}

/**
 * Leverage decides whether a position can be rescued or only refunded, and
 * this lets a visitor see why before they open one.
 *
 * The track is account value as a share of position size. A position is
 * liquidated when that share falls to the maintenance rate, the pool steps in
 * a little above it, and a top-up may lift it no higher than the margin the
 * position has to hold in the first place. At high leverage those three
 * points sit almost on top of each other.
 */
function LeverageCheck() {
  const r = useReachRules();
  const { cfg } = r;
  const sliderId = useId();
  const [picked, setPicked] = useState(20);
  const leverage = Math.min(picked, r.maxLeverage);
  const room = roomAt(r, leverage);

  // The line moves in at a setting that leaves a top-up little to restore.
  const trigger = room.line;
  const lineNear = trigger < cfg.triggerBufferPct / 100;
  const target = cfg.targetBufferPct / 100;
  const line = r.mmr + trigger;
  const full = r.mmr + target;
  // The interesting part of the scale is its first few percent; lower leverage runs off the right edge.
  const axisMax = Math.max(0.06, full * 1.55);
  const x = (v: number): string => `${Math.min(100, (v / axisMax) * 100)}%`;
  const offScale = room.margin > axisMax;
  const restoredTo = room.reach === 'rescue' ? Math.min(room.margin, full) : null;

  const presets = [...new Set([5, 10, 20, r.fullCap, r.rescueCap, 50, r.maxLeverage])]
    .filter((l) => l >= 1 && l <= r.maxLeverage)
    .sort((a, b) => a - b);

  const verdict =
    room.reach === 'rescue'
      ? room.restored < target
        ? lineNear
          ? `At ${leverage}× the ${LINE} sits ${frac(trigger)} from liquidation. A rescue sent there restores ${frac(room.restored)} of room: all there is at this leverage, and a fast move gets there first. If the position is liquidated anyway, the loss is queued for a refund.`
          : `A rescue is sent at the ${LINE} and restores ${frac(room.restored)} of room: all there is at this leverage. If the position is liquidated anyway, the loss is queued for a refund.`
        : `A rescue is sent at the ${LINE} and restores ${frac(room.restored)} of room. If the position is liquidated anyway, the loss is queued for a refund.`
      : room.opensPastLine
        ? `At ${leverage}× the position opens ${frac(room.toLiquidation)} from liquidation, already inside the ${LINE}. There is nowhere to add margin, so no rescue is sent. If it is liquidated, the loss is queued for a refund.`
        : `At ${leverage}× a top-up could restore only ${frac(room.restorable)}, less than the ${pct(cfg.minRestoredBufferPct)} a rescue must be able to restore. None is sent. If the position is liquidated, the loss is queued for a refund.`;

  const figures = [
    { label: 'Margin you post', value: frac(room.margin), sub: 'of position size' },
    { label: 'Move to liquidation', value: frac(room.toLiquidation), sub: 'against you, roughly' },
    {
      label: 'A rescue restores',
      value: room.reach === 'rescue' ? frac(room.restored) : 'None',
      sub: room.reach === 'rescue' ? 'of room, each time' : 'no top-up is sent',
    },
  ];

  return (
    <Tile pad="lg" id="leverage" className="reveal scroll-mt-24 lg:col-span-7">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-[17px] font-semibold text-ink-100">Will my leverage get a rescue?</h3>
          <p className="mt-1 text-[13.5px] text-ink-500">Pick a setting for a new {r.coin} position.</p>
        </div>
        <Pill tone={REACH_TONE[room.reach]} dot>
          {REACH_LABEL[room.reach]}
        </Pill>
      </div>

      {/* the control */}
      <div className="mt-6 flex items-center gap-5 rounded-[20px] bg-paper-750 px-5 py-4">
        <label htmlFor={sliderId} className="num w-[4.5rem] shrink-0 text-[34px] leading-none font-semibold tracking-[-0.04em] text-ink-100">
          {leverage}
          <span className="text-brand">×</span>
          <span className="sr-only"> leverage on {r.coin}</span>
        </label>
        <input
          id={sliderId}
          type="range"
          min={1}
          max={r.maxLeverage}
          step={1}
          value={leverage}
          onChange={(e) => setPicked(Number(e.target.value))}
          aria-valuetext={`${leverage}×, ${REACH_LABEL[room.reach]}`}
          className="lev-range min-w-0 flex-1"
        />
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {presets.map((l) => (
          <button
            key={l}
            type="button"
            onClick={() => setPicked(l)}
            aria-pressed={l === leverage}
            className={cx(
              'num h-8 min-w-11 rounded-full px-3 text-[12.5px] font-medium transition-colors',
              l === leverage ? 'bg-ink-100 text-paper-850' : 'bg-paper-750 text-ink-300 hover:bg-paper-700 hover:text-ink-100',
            )}
          >
            {l}×
          </button>
        ))}
      </div>

      {/* what it means: account value as a share of position size */}
      <div className="mt-7" aria-live="polite">
        <div className="relative h-14" role="img" aria-label={verdict}>
          <div className="absolute inset-x-0 top-6 h-3 overflow-hidden rounded-full bg-paper-750">
            {/* liquidated at or below the maintenance rate */}
            <div className="absolute inset-y-0 left-0 bg-rose" style={{ width: x(r.mmr) }} />
            {/* what a rescue buys back */}
            {restoredTo != null && restoredTo > line && (
              <div
                className="absolute inset-y-0 bg-mint transition-[left,width] duration-200"
                style={{ left: x(line), width: `calc(${x(restoredTo)} - ${x(line)})` }}
              />
            )}
          </div>
          {/* the lift line: a notch, its name above it */}
          <span className="absolute top-[18px] h-[22px] w-[3px] -translate-x-1/2 rounded-full bg-brand transition-[left] duration-200" style={{ left: x(line) }} />
          <span
            className="absolute top-0 -translate-x-1/2 rounded-full bg-iris px-2 py-0.5 text-[10.5px] font-semibold whitespace-nowrap text-iris-ink transition-[left] duration-200"
            style={{ left: `clamp(2.2rem, ${x(line)}, calc(100% - 2.2rem))` }}
          >
            {LINE}
          </span>
          {/* where the position opens: the ball */}
          <span
            className="absolute top-[30px] h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-paper-850 shadow-[0_2px_6px_rgb(56_44_30/0.25)] ring-[3px] ring-ink-100 transition-[left] duration-200"
            style={{ left: `clamp(10px, ${x(room.margin)}, calc(100% - 10px))` }}
          />
        </div>
        <ul className="mt-1 flex flex-wrap gap-x-5 gap-y-1.5 text-[12px] text-ink-500" aria-hidden="true">
          <li className="inline-flex items-center gap-2">
            <span className="h-2.5 w-4 rounded-full bg-rose" />
            Liquidated
          </li>
          <li className="inline-flex items-center gap-2">
            <span className="h-2.5 w-4 rounded-full bg-mint" />
            What a rescue restores
          </li>
          <li className="inline-flex items-center gap-2">
            <span className="h-3 w-3 rounded-full bg-paper-850 ring-2 ring-ink-100" />
            Where you open{offScale && ' (further right)'}
          </li>
        </ul>
      </div>

      <dl className="mt-6 grid gap-2 sm:grid-cols-3">
        {figures.map((s) => (
          <div key={s.label} className="flex items-baseline justify-between gap-4 rounded-[16px] bg-paper-750 px-4 py-3 sm:block">
            <dt className="text-[12.5px] text-ink-500">{s.label}</dt>
            <dd className="num text-[20px] font-semibold tracking-[-0.02em] text-ink-100 sm:mt-1">{s.value}</dd>
            <dd className="hidden text-[11.5px] text-ink-500 sm:block">{s.sub}</dd>
          </div>
        ))}
      </dl>

      <p className="mt-5 text-[14px] leading-relaxed text-ink-300">{verdict}</p>
      <p className="mt-3 text-[12px] leading-relaxed text-ink-500">
        {r.hasRefundOnly
          ? `On ${listCoins(r.sameAs)}: rescue and refund up to ${r.rescueCap}×, refund only from ${r.rescueCap + 1}× to ${r.maxLeverage}×. `
          : `On ${listCoins(r.sameAs)}: rescue and refund at every leverage setting. `}
        For a single new position on cross margin with nothing else in the account. Liquidation is at {frac(r.mmr)} of
        position size on {r.coin}; the pool steps in {pct(cfg.triggerBufferPct)} before that
        {r.roomRule ? '' : ', or closer where the leverage leaves a top-up little to restore'}. More collateral puts you
        further from liquidation; it does not change the verdict.
        {!r.live && ' Margin rates shown are Orderly’s published ones; the live list has not loaded.'}
      </p>
    </Tile>
  );
}

export function SafetyNet() {
  return (
    <Band id="how">
      <BandHead title="How the safety net works">
        A pool funded by trading fees watches every covered account. It steps in before a liquidation when it can, and
        pays you back after one when it can&rsquo;t.
      </BandHead>
      <div className="grid gap-4 lg:grid-cols-12">
        <WhatHappens />
        <LeverageCheck />
      </div>
    </Band>
  );
}
