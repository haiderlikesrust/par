'use client';

import { useMemo } from 'react';
import { BRAND, type PositionView } from '@app/shared';
import { Pill, TierPill } from '@/components/ui/primitives';
import { REACH_LABEL, REACH_TONE } from '@/lib/cover';
import { cx, fmtPct, fmtPx, fmtUsdCompact, shortAddr } from '@/lib/format';
import { pct } from '@/lib/rules';
import { at, BEZEL, C, REACH_FILL, round, SCOPE_TEXT, SIZE, ScopeArm, ScopeAxes, ScopeCore, ScopeFace, ScopeKey, seenDelay } from './scope';

/**
 * The live board: every open position on the terminal as a blip, placed by
 * how far its price is from its liquidation price.
 *
 * Distance from the centre is distance from liquidation, on a scale that
 * stretches the first few percent, because that is where things happen. Longs
 * sit on the right half and shorts on the left, so a falling market shows as
 * the right half drifting inwards. A blip keeps its bearing for as long as the
 * position is open: only its distance moves.
 *
 * It is a picture for the eye. The same figures are in the table under it,
 * which is what a keyboard or a screen reader uses.
 */

/** Blips stop short of the tick marks round the bezel. */
const RIM = BEZEL - 20;
/** Percent from liquidation at which a blip reaches the rim. Anything further sits on it. */
const FAR = 50;
/** How hard the scale stretches the first few percent. */
const STRETCH = 0.6;
/** Scale rings, in percent from liquidation. */
const RINGS = [3, 6, 12, 25];

/**
 * How far from the centre a position this many percent from liquidation is drawn.
 *
 * Rounded, and not for looks: a logarithm can differ in its last digit between the server and the
 * browser, and the page would then be drawn twice with two slightly different rings.
 */
export function radiusOf(distancePct: number): number {
  const d = Math.min(FAR, Math.max(0, distancePct));
  return round((RIM * Math.log(1 + d / STRETCH)) / Math.log(1 + FAR / STRETCH));
}

/** One position, named the same way by the dial, the short list and the table. */
export const positionKey = (p: Pick<PositionView, 'address' | 'coin' | 'margin' | 'side'>): string =>
  `${p.address}:${p.coin}:${p.margin}:${p.side}`;

/** A number from 0 up to 1 out of a string, the same every time. */
function spread(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0) / 0x1_0000_0000;
}

/** Longs between 12° and 168°, shorts between 192° and 348°: the vertical axis stays clear for the scale. */
const bearingOf = (p: PositionView): number => (p.side === 'long' ? 12 : 192) + spread(positionKey(p)) * 156;

interface Blip {
  key: string;
  p: PositionView;
  deg: number;
  x: number;
  y: number;
  r: number;
  own: boolean;
  /** At or inside the Mayday line, and within reach of a rescue: the pool is answering this one. */
  called: boolean;
}

const dist = (d: number): string => fmtPct(d, d < 10 ? 2 : 1);

export function LiveScope({
  items,
  mine,
  line,
  active,
  onActive,
  loading,
}: {
  items: PositionView[];
  /** The connected wallet, so its own positions are marked. */
  mine: string | undefined;
  /** The Mayday line, in percent from liquidation. */
  line: number;
  /** The position under the pointer, here or in the lists beside the dial. */
  active: string | null;
  onActive: (key: string | null) => void;
  loading?: boolean;
}) {
  const { blips, offDial, longs, shorts } = useMemo(() => {
    const placed = items.filter((p) => p.distancePct != null);
    const largest = Math.max(1, ...placed.map((p) => p.valueUsd));
    const list: Blip[] = placed
      .map((p) => {
        const deg = bearingOf(p);
        const [x, y] = at(deg, radiusOf(p.distancePct ?? FAR));
        return {
          key: positionKey(p),
          p,
          deg,
          x,
          y,
          r: round(3.5 + 5.5 * Math.sqrt(Math.max(0, p.valueUsd) / largest)),
          own: !!mine && p.address === mine,
          called: p.reach === 'rescue' && (p.distancePct ?? FAR) <= line,
        };
      })
      // Largest first, so a small position is drawn on top of a large one and can still be pointed at.
      .sort((a, b) => b.r - a.r);
    return {
      blips: list,
      offDial: items.length - placed.length,
      longs: placed.filter((p) => p.side === 'long').length,
      shorts: placed.filter((p) => p.side === 'short').length,
    };
  }, [items, mine, line]);

  const tip = active ? blips.find((b) => b.key === active) : undefined;
  const closest = blips.reduce<Blip | undefined>(
    (best, b) => (!best || (b.p.distancePct ?? FAR) < (best.p.distancePct ?? FAR) ? b : best),
    undefined,
  );
  const lineR = radiusOf(line);

  const label = loading
    ? 'The radar is loading.'
    : blips.length === 0
      ? 'A radar whose centre is liquidation. Nothing is open right now.'
      : `A radar whose centre is liquidation, with ${blips.length} open ${blips.length === 1 ? 'position' : 'positions'}: ${longs} long on the right, ${shorts} short on the left.${
          closest ? ` The closest is ${closest.p.coin} ${closest.p.side}, ${dist(closest.p.distancePct ?? 0)} from liquidation.` : ''
        } The table below lists every one.`;

  return (
    <figure className="min-w-0">
      <div className="flex items-center justify-between gap-4 border-b border-deep-700 px-4 py-2.5">
        <span className="eyebrow flex items-center gap-2 text-chalk-300">
          <span aria-hidden="true" className="h-1.5 w-1.5 animate-blink bg-signal" />
          Live
        </span>
        <span className="eyebrow">Centre = liquidation</span>
      </div>

      <div className="relative">
        <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="block w-full" role="img" aria-label={label} onClick={() => onActive(null)}>
          <ScopeFace id="live" />

          {/* the scale: rings of equal distance from liquidation */}
          <g fill="none" stroke="var(--color-chalk-400)" strokeOpacity="0.2">
            {RINGS.map((d) => (
              <circle key={d} cx={C} cy={C} r={radiusOf(d)} />
            ))}
            <circle cx={C} cy={C} r={RIM} strokeDasharray="1 5" />
          </g>
          <ScopeAxes />

          <ScopeCore id="live" glow={Math.max(30, lineR - 8)} />

          {/* the Mayday line */}
          <circle cx={C} cy={C} r={lineR} fill="none" stroke="var(--color-signal)" strokeWidth="1.6" />

          <g className="scope-text" fontSize="11" {...SCOPE_TEXT}>
            <text x={C + 7} y={C - lineR - 6} fill="var(--color-signal)">
              {pct(line)}
            </text>
            <g fill="var(--color-chalk-500)">
              {RINGS.map((d) => (
                <text key={d} x={C + 7} y={C - radiusOf(d) - 6}>
                  {d}%
                </text>
              ))}
              <text x={C + 7} y={C - RIM - 6}>
                {FAR}%+
              </text>
              {/* which half is which */}
              <text x="14" y={SIZE - 14} letterSpacing="1.2">
                ◂ SHORTS · {shorts}
              </text>
              <text x={SIZE - 14} y={SIZE - 14} textAnchor="end" letterSpacing="1.2">
                LONGS · {longs} ▸
              </text>
            </g>
          </g>

          <ScopeArm />

          {!loading && blips.length === 0 && (
            <text className="scope-text" x={C} y={C + 104} textAnchor="middle" fill="var(--color-chalk-400)" fontSize="11" letterSpacing="1.6" {...SCOPE_TEXT}>
              NOTHING OPEN
            </text>
          )}

          {blips.map((b) => {
            const on = b.key === active;
            return (
              <g
                key={b.key}
                // Moved, not redrawn, so a position slides along its bearing as its distance changes.
                style={{ transform: `translate(${b.x}px, ${b.y}px)`, transition: 'transform 0.9s cubic-bezier(0.2, 0.7, 0.2, 1)' }}
              >
                {/* A ring leaving the blip, in the pool's colour: a rescue is due here. */}
                {b.called && (
                  <circle
                    className="animate-ping-ring [transform-box:fill-box] origin-center"
                    r={b.r + 7}
                    fill="none"
                    stroke="var(--color-signal)"
                    strokeWidth="1.5"
                  />
                )}
                {/* Bright as the arm crosses its bearing, a little dimmer until it comes round again. */}
                <g className={on ? undefined : 'scope-live'} style={{ animationDelay: seenDelay(b.deg) }}>
                  <circle r={b.r} fill={REACH_FILL[b.p.reach]} stroke="var(--color-deep-900)" strokeWidth="1.5" />
                </g>
                {(on || b.own) && (
                  <circle r={b.r + 4.5} fill="none" stroke="var(--color-chalk-100)" strokeWidth={on ? 1.8 : 1.2} strokeOpacity={on ? 1 : 0.8} />
                )}
                {/* the hit target is larger than the mark */}
                <circle
                  r={Math.max(13, b.r + 5)}
                  fill="transparent"
                  className="cursor-pointer"
                  onMouseEnter={() => onActive(b.key)}
                  onMouseLeave={() => onActive(null)}
                  onClick={(e) => {
                    e.stopPropagation();
                    onActive(on ? null : b.key);
                  }}
                />
              </g>
            );
          })}
        </svg>

        {tip && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute z-10 w-56 -translate-x-1/2 rounded-md border border-deep-600 bg-deep-800/95 p-3 text-xs shadow-pop backdrop-blur-sm"
            style={{
              left: `${Math.min(74, Math.max(26, (tip.x / SIZE) * 100))}%`,
              ...(tip.y < C
                ? { top: `calc(${(tip.y / SIZE) * 100}% + 18px)` }
                : { bottom: `calc(${100 - (tip.y / SIZE) * 100}% + 18px)` }),
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-semibold text-chalk-100">
                {tip.p.coin}{' '}
                <span className={cx('font-medium', tip.p.side === 'long' ? 'text-up' : 'text-down')}>
                  {tip.p.side === 'long' ? 'Long' : 'Short'}
                  {tip.p.leverage != null && ` ${tip.p.leverage}×`}
                </span>
              </span>
              {tip.own && <span className="rounded-xs bg-chalk-100 px-1.5 py-0.5 text-[10px] font-semibold text-deep-900">You</span>}
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <span className="num text-chalk-400">{shortAddr(tip.p.address, 4, 4)}</span>
              <TierPill tier={tip.p.tier} />
            </div>
            <dl className="mt-2.5 space-y-1.5 border-t border-deep-600 pt-2.5">
              {[
                ['To liquidation', tip.p.distancePct != null ? dist(tip.p.distancePct) : '—'],
                ['Value', fmtUsdCompact(tip.p.valueUsd)],
                ['Liq. price', tip.p.liqPx != null ? fmtPx(tip.p.liqPx) : '—'],
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3">
                  <dt className="text-chalk-500">{k}</dt>
                  <dd className="num text-chalk-100">{v}</dd>
                </div>
              ))}
            </dl>
            <div className="mt-2.5">
              <Pill tone={REACH_TONE[tip.p.reach]} dot>
                {REACH_LABEL[tip.p.reach]}
              </Pill>
            </div>
          </div>
        )}
      </div>

      <figcaption className="border-t border-deep-700 px-4 py-3">
        <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-chalk-400">
          <ScopeKey color="var(--color-signal)" ring>
            {BRAND.name} line · {pct(line)} out
          </ScopeKey>
          <ScopeKey color={REACH_FILL.rescue}>{REACH_LABEL.rescue}</ScopeKey>
          <ScopeKey color={REACH_FILL.refund}>{REACH_LABEL.refund}</ScopeKey>
          <ScopeKey color={REACH_FILL.none}>{REACH_LABEL.none}</ScopeKey>
        </div>
        <p className="mt-3 text-[12px] leading-relaxed text-chalk-500">
          A bigger dot is a bigger position.
          {offDial > 0 &&
            ` ${offDial} ${offDial === 1 ? 'position has' : 'positions have'} no liquidation price and ${offDial === 1 ? 'is' : 'are'} only in the table.`}
        </p>
      </figcaption>
    </figure>
  );
}
