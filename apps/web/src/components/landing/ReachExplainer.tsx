'use client';

import { useId, useState } from 'react';
import { BRAND } from '@app/shared';
import { Pill } from '@/components/ui/primitives';
import { REACH_LABEL, REACH_TONE } from '@/lib/cover';
import { cx } from '@/lib/format';
import { pct } from '@/lib/rules';
import { listCoins, roomAt, useReachRules } from '@/lib/venue/reach';
import { SectionHead } from './Sections';

/** A fraction as a percentage with as many decimals as it needs: 0.036 → "3.6%". */
const frac = (f: number): string => pct(f * 100);

const LINE = `${BRAND.name} line`;

/**
 * Leverage decides whether a position can be rescued or only refunded, and
 * this lets a visitor see why before they open one.
 *
 * The bar is account value as a share of position size. A position is
 * liquidated when that share falls to the maintenance rate, the pool steps in
 * a little above it, and a top-up may lift it no higher than the margin the
 * position has to hold in the first place. At high leverage those three
 * points sit almost on top of each other.
 */
export function ReachExplainer() {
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

  return (
    <section id="leverage" className="relative scroll-mt-20 border-t border-deep-700">
      <div className="mx-auto max-w-6xl px-5 py-24">
        <SectionHead eyebrow="Rescue or refund" title="Leverage decides which one you get.">
          A rescue adds margin to your account. It can add only up to what your position has to hold in the
          first place, so the higher the leverage, the less room there is to add any.
        </SectionHead>

        <div className="reveal plate mt-12 grid lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.6fr)]">
          {/* the control */}
          <div className="border-b border-deep-700 p-6 sm:p-8 lg:border-r lg:border-b-0">
            <label htmlFor={sliderId} className="eyebrow">
              Leverage on {r.coin}
            </label>
            <div className="display mt-3 text-[4.75rem] leading-[0.82] text-chalk-100" aria-hidden="true">
              {leverage}
              <span className="text-signal">×</span>
            </div>
            <input
              id={sliderId}
              type="range"
              min={1}
              max={r.maxLeverage}
              step={1}
              value={leverage}
              onChange={(e) => setPicked(Number(e.target.value))}
              aria-valuetext={`${leverage}×, ${REACH_LABEL[room.reach]}`}
              className="lev-range mt-7 w-full"
            />
            <div className="mt-4 flex flex-wrap gap-1.5">
              {presets.map((l) => (
                <button
                  key={l}
                  type="button"
                  onClick={() => setPicked(l)}
                  aria-pressed={l === leverage}
                  className={cx(
                    'num h-8 min-w-11 rounded-sm border px-2 text-xs transition-colors',
                    l === leverage
                      ? 'border-signal/60 bg-signal-900 text-signal-400'
                      : 'border-deep-600 bg-deep-800 text-chalk-300 hover:border-deep-500 hover:text-chalk-100',
                  )}
                >
                  {l}×
                </button>
              ))}
            </div>
            <p className="mt-7 text-[13px] leading-relaxed text-chalk-500">
              {r.hasRefundOnly ? (
                <>
                  On {listCoins(r.sameAs)}: rescue and refund up to{' '}
                  <span className="num text-chalk-200">{r.rescueCap}×</span>, refund only from{' '}
                  <span className="num text-chalk-200">{r.rescueCap + 1}×</span> to{' '}
                  <span className="num text-chalk-200">{r.maxLeverage}×</span>.
                </>
              ) : (
                <>On {listCoins(r.sameAs)}: rescue and refund at every setting, up to {r.maxLeverage}×.</>
              )}
              {!r.live && ' Margin rates shown are Orderly’s published ones; the live list has not loaded.'}
            </p>
          </div>

          {/* what it means */}
          <div className="p-6 sm:p-8" aria-live="polite">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="eyebrow">Your account value, as a share of position size</span>
              <Pill tone={REACH_TONE[room.reach]} dot>
                {REACH_LABEL[room.reach]}
              </Pill>
            </div>

            {/* The key sits apart from the bar: labels pinned to it would run into each other on a phone. */}
            <ul className="mt-4 flex flex-wrap gap-x-5 gap-y-1.5 text-xs text-chalk-400" aria-hidden="true">
              <li className="inline-flex items-center gap-2">
                <span className="h-2.5 w-4 rounded-full bg-down/60" />
                Liquidated
              </li>
              <li className="inline-flex items-center gap-2">
                <span className="h-2.5 w-4 rounded-xs bg-up/75" />
                What a rescue restores
              </li>
              <li className="inline-flex items-center gap-2">
                <span className="h-3.5 w-[3px] bg-chalk-100" />
                Where you open
              </li>
            </ul>

            <div className="relative mt-16 mb-12 h-3" role="img" aria-label={verdict}>
              <div className="absolute inset-0 rounded-xs bg-deep-700" />
              {/* liquidated at or below the maintenance rate */}
              <div className="absolute inset-y-0 left-0 rounded-l-xs bg-down/60" style={{ width: x(r.mmr) }} />
              {/* what a rescue buys back */}
              {restoredTo != null && restoredTo > line && (
                <div
                  className="absolute inset-y-0 bg-up/75 transition-[width] duration-200"
                  style={{ left: x(line), width: `calc(${x(restoredTo)} - ${x(line)})` }}
                />
              )}
              {/* the line where the pool steps in */}
              {/* Drawn as a flag on a pole, one row above the other label, so the two never meet on a narrow screen. */}
              <div className="absolute -top-9 -bottom-2 w-0.5 -translate-x-1/2 bg-signal" style={{ left: x(line) }} />
              <div className="absolute -top-[3.4rem] whitespace-nowrap" style={{ left: `calc(${x(line)} - 1px)` }}>
                <span className="block rounded-full bg-signal px-2 py-0.5 text-[10.5px] font-semibold text-signal-ink">
                  {LINE}
                </span>
              </div>
              {/* where the position opens */}
              <div
                className="absolute -top-3 -bottom-3 w-[3px] -translate-x-1/2 bg-chalk-100 transition-[left] duration-200"
                style={{ left: x(room.margin) }}
              />
              <div
                className={cx(
                  'absolute top-full mt-4 whitespace-nowrap transition-[left] duration-200',
                  offScale || room.margin > axisMax * 0.78 ? '-translate-x-full text-right' : room.margin < axisMax * 0.2 ? 'text-left' : '-translate-x-1/2 text-center',
                )}
                style={{ left: x(room.margin) }}
              >
                <span className="block text-[11px] font-medium text-chalk-200">
                  {leverage}× · {frac(room.margin)}
                  {offScale && ' →'}
                </span>
              </div>
            </div>

            {/* Three rows on a phone, three columns beside each other from a tablet up. */}
            <dl className="grid gap-px overflow-hidden rounded-sm border border-deep-700 bg-deep-700 sm:grid-cols-3">
              {[
                { label: 'Margin you post', value: frac(room.margin), sub: 'of position size' },
                { label: 'Move to liquidation', value: frac(room.toLiquidation), sub: 'against you, roughly' },
                {
                  label: 'A rescue restores',
                  value: room.reach === 'rescue' ? frac(room.restored) : 'None',
                  sub: room.reach === 'rescue' ? 'of room, each time' : 'no top-up is sent',
                },
              ].map((s) => (
                <div key={s.label} className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 bg-deep-850 px-4 py-3.5 sm:block sm:px-5 sm:py-4">
                  <dt className="eyebrow">{s.label}</dt>
                  <dd className="num row-span-2 text-xl text-chalk-100 sm:mt-2 sm:text-2xl">{s.value}</dd>
                  <dd className="mt-1 text-[11px] text-chalk-500">{s.sub}</dd>
                </div>
              ))}
            </dl>

            <p className="mt-5 text-sm leading-relaxed text-chalk-300">{verdict}</p>
            <p className="mt-3 text-xs leading-relaxed text-chalk-500">
              For a single new position on cross margin with nothing else in the account. Liquidation is at{' '}
              {frac(r.mmr)} of position size on {r.coin}; the pool steps in {pct(cfg.triggerBufferPct)} before
              that{r.roomRule ? '' : ', or closer where the leverage leaves a top-up little to restore'}. More collateral in the account puts you further from liquidation. It does not change the
              verdict: that follows the leverage setting.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
