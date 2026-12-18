'use client';

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { PositionView } from '@app/shared';
import { Pill, TierPill } from '@/components/ui/primitives';
import { REACH_LABEL, REACH_TONE } from '@/lib/cover';
import { cx, fmtPx, fmtUsdCompact, shortAddr } from '@/lib/format';
import { pct } from '@/lib/rules';
import { FAR_PCT, fmtDistance, nearOf, placeOf, positionKey, sideText, zoneOf, type Zone } from './distance';

/**
 * Every open position as a soft bubble on one wide strip: liquidation at the
 * left end, safe at the right, and the lift line as an iris notch between.
 * A bubble's place across is its distance from liquidation, its size is the
 * position's size, and its colour is the zone it is in. Longs float above the
 * middle, shorts below it.
 *
 * Each bubble is a button: pointing at one, or moving to it with the arrow
 * keys, shows what it is. The list under the strip holds the same figures.
 */

const BUBBLE: Record<Zone, string> = {
  danger: 'bg-rose-ink/30 border-rose-ink/50',
  close: 'bg-butter-ink/30 border-butter-ink/45',
  clear: 'bg-mint-ink/25 border-mint-ink/40',
};

/** Distances marked under the strip. */
const TICKS = [5, 10, 25];

interface Bubble {
  key: string;
  p: PositionView;
  x: number;
  y: number;
  r: number;
  zone: Zone;
  own: boolean;
  /** At or inside the lift line, and within reach of a rescue: the pool is answering this one. */
  called: boolean;
}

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

/**
 * Lays the bubbles out: across by distance, and up or down from a place of
 * their own to the nearest spot where they do not cover another one. The
 * largest are placed first, so a small bubble finds the gaps between them.
 */
function layout(items: PositionView[], width: number, height: number, mine: string | undefined, line: number): Bubble[] {
  const placed = items.filter((p) => p.distancePct != null);
  if (placed.length === 0 || width <= 0) return [];
  const scale = Math.min(1, Math.max(0.55, width / 900));
  const largest = Math.max(1, ...placed.map((p) => p.valueUsd));
  const maxR = 17 * scale;
  const edge = maxR + 6;
  const mid = height / 2;

  const out: Bubble[] = [];
  const sized = placed
    .map((p) => ({ p, r: Math.round((4.5 + 12.5 * Math.sqrt(Math.max(0, p.valueUsd) / largest)) * scale * 10) / 10 }))
    .sort((a, b) => b.r - a.r);

  for (const { p, r } of sized) {
    const key = positionKey(p);
    const d = p.distancePct ?? FAR_PCT;
    const x = Math.round(edge + placeOf(d, line) * (width - 2 * edge));
    // Longs in the upper half, shorts in the lower.
    const lo = p.side === 'long' ? 6 + r : mid + 4 + r;
    const hi = p.side === 'long' ? mid - 4 - r : height - 6 - r;
    const want = lo + spread(key) * Math.max(0, hi - lo);

    let best = want;
    let bestOverlap = Number.POSITIVE_INFINITY;
    for (let step = 0; step < 160; step += 1) {
      // want, want+2, want-2, want+4, …
      const off = Math.ceil(step / 2) * 2 * (step % 2 === 0 ? 1 : -1);
      const y = want + off;
      if (y < lo || y > hi) continue;
      let overlap = 0;
      for (const b of out) {
        const gap = Math.hypot(b.x - x, b.y - y) - (b.r + r + 1.5);
        if (gap < 0) overlap -= gap;
      }
      if (overlap < bestOverlap) {
        bestOverlap = overlap;
        best = y;
        if (overlap === 0) break;
      }
    }

    const zone = zoneOf(d, line) ?? 'clear';
    out.push({
      key,
      p,
      x,
      y: Math.round(best),
      r,
      zone,
      own: !!mine && p.address === mine,
      called: p.reach === 'rescue' && d <= line,
    });
  }
  return out;
}

export function DistanceStrip({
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
  /** The lift line, in percent from liquidation. */
  line: number;
  /** The position under the pointer or the keyboard, here or in the list. */
  active: string | null;
  onActive: (key: string | null) => void;
  loading?: boolean;
}) {
  const field = useRef<HTMLDivElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const [width, setWidth] = useState(0);
  // The bubble the Tab key lands on: the last one visited, else the closest.
  const [stop, setStop] = useState<string | null>(null);

  useEffect(() => {
    const el = field.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.round(entry.contentRect.width));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const height = width > 0 && width < 560 ? 210 : 260;
  const bubbles = useMemo(() => layout(items, width, height, mine, line), [items, width, height, mine, line]);
  // In order along the strip, for the arrow keys.
  const order = useMemo(
    () => [...bubbles].sort((a, b) => (a.p.distancePct ?? FAR_PCT) - (b.p.distancePct ?? FAR_PCT) || b.p.valueUsd - a.p.valueUsd),
    [bubbles],
  );
  // In the page in one fixed order, so a refresh never moves a focused bubble out of the page and back:
  // the browser would take the keyboard off it. Which is drawn over which is set by z-index instead.
  const drawn = useMemo(() => [...bubbles].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)), [bubbles]);
  const offStrip = items.length - items.filter((p) => p.distancePct != null).length;
  const tabStop = order.some((b) => b.key === stop) ? stop : (order[0]?.key ?? null);

  const edge = 17 * Math.min(1, Math.max(0.55, width / 900)) + 6;
  const near = nearOf(line);
  const xOf = (d: number): number => edge + placeOf(d, line) * (width - 2 * edge);
  const lineX = xOf(line);
  const nearX = xOf(near);

  const tip = active ? bubbles.find((b) => b.key === active) : undefined;
  const closest = order[0];

  const move = (e: KeyboardEvent<HTMLButtonElement>, key: string): void => {
    const at = order.findIndex((b) => b.key === key);
    let next = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = Math.min(order.length - 1, at + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = Math.max(0, at - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = order.length - 1;
    else if (e.key === 'Escape') {
      onActive(null);
      return;
    } else return;
    e.preventDefault();
    const to = order[next];
    if (to) buttons.current.get(to.key)?.focus();
  };

  const label = loading
    ? 'Open positions are loading.'
    : bubbles.length === 0
      ? 'No open position has a liquidation price right now.'
      : `${bubbles.length} open ${bubbles.length === 1 ? 'position' : 'positions'} by distance to liquidation.${
          closest ? ` The closest is ${closest.p.coin} ${closest.p.side}, ${fmtDistance(closest.p.distancePct)} away.` : ''
        } Use the arrow keys to move between them.`;

  return (
    <figure className="relative isolate min-w-0">
      <div
        ref={field}
        role="group"
        aria-label={label}
        aria-busy={loading || undefined}
        onClick={() => onActive(null)}
        className="relative"
        style={{ height }}
      >
        {/* The washes are clipped to the strip's corners; the bubbles' card is not. */}
        <div aria-hidden="true" className="absolute inset-0 overflow-hidden rounded-[18px] bg-paper-750">
          {width > 0 && (
            <>
              {/* the three zones */}
              <div className="absolute inset-y-0 left-0 bg-rose" style={{ width: lineX }} />
              <div className="absolute inset-y-0 bg-butter/80" style={{ left: lineX, width: Math.max(0, nearX - lineX) }} />
              <div className="absolute inset-y-0 right-0 bg-mint/70" style={{ left: nearX }} />
              {/* longs above, shorts below */}
              <div className="absolute inset-x-3 top-1/2 border-t border-dashed border-ink-500/20" />
              <span className="absolute top-2.5 left-3.5 text-[11px] font-medium text-rose-ink/80">Longs</span>
              <span className="absolute bottom-2.5 left-3.5 text-[11px] font-medium text-rose-ink/80">Shorts</span>
              {/* the lift line: a notch through the strip */}
              <div className="absolute inset-y-2 w-[3px] -translate-x-1/2 rounded-full bg-brand/60" style={{ left: lineX }} />
            </>
          )}
          {loading && <div className="absolute inset-0 animate-pulse-soft bg-paper-700/50" />}
        </div>
        {!loading && width > 0 && bubbles.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center text-[13px] text-ink-500">Nothing open right now</div>
        )}

        {drawn.map((b) => {
          const on = b.key === active;
          // A small bubble is drawn over a large one, so it can still be pointed at.
          const z = on ? 40 : b.own ? 25 : Math.max(1, Math.round(20 - b.r));
          return (
            <button
              key={b.key}
              ref={(el) => {
                if (el) buttons.current.set(b.key, el);
                else buttons.current.delete(b.key);
              }}
              type="button"
              tabIndex={b.key === tabStop ? 0 : -1}
              aria-label={`${b.p.coin} ${sideText(b.p)}, wallet ${shortAddr(b.p.address, 4, 4)}${b.own ? ' (you)' : ''}, ${fmtDistance(b.p.distancePct)} from liquidation, ${fmtUsdCompact(b.p.valueUsd)}, ${REACH_LABEL[b.p.reach]}`}
              onMouseEnter={() => onActive(b.key)}
              onMouseLeave={() => onActive(null)}
              onFocus={() => {
                setStop(b.key);
                onActive(b.key);
              }}
              onBlur={() => onActive(null)}
              onKeyDown={(e) => move(e, b.key)}
              onClick={(e) => {
                e.stopPropagation();
                onActive(b.key);
              }}
              className={cx(
                'absolute rounded-full border-[1.5px] outline-offset-2 transition-[left,top,transform] duration-700 ease-out focus-visible:outline-2 focus-visible:outline-brand',
                BUBBLE[b.zone],
                on ? 'scale-110 outline-2 outline-ink-100' : b.own && 'outline-[1.5px] outline-ink-300',
              )}
              style={{ left: b.x - b.r, top: b.y - b.r, width: b.r * 2, height: b.r * 2, zIndex: z }}
            >
              {b.called && (
                <span aria-hidden="true" className="pointer-events-none absolute inset-0 animate-ping-ring rounded-full border-2 border-brand" />
              )}
            </button>
          );
        })}

        {tip && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute z-50 w-56 -translate-x-1/2 rounded-[16px] border border-paper-700 bg-paper-850 p-3.5 text-[12.5px] shadow-pop"
            style={{
              left: Math.min(width - 120, Math.max(120, tip.x)),
              // Above the bubble where there is room for the card, below it where there is not.
              ...(tip.y - tip.r > 170 ? { bottom: height - tip.y + tip.r + 10 } : { top: tip.y + tip.r + 10 }),
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13.5px] font-semibold text-ink-100">
                {tip.p.coin}{' '}
                <span className={cx('font-medium', tip.p.side === 'long' ? 'text-up' : 'text-down')}>{sideText(tip.p)}</span>
              </span>
              {tip.own && <Pill tone="brand">You</Pill>}
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <span className="num text-ink-400">{shortAddr(tip.p.address, 4, 4)}</span>
              {tip.p.tier && <TierPill tier={tip.p.tier} />}
            </div>
            <div className="mt-3 flex items-end justify-between gap-3">
              <div>
                <div className="text-[11.5px] text-ink-500">From liquidation</div>
                <div className={cx('num text-[20px] leading-tight font-semibold tracking-tight', tip.zone === 'danger' ? 'text-down' : tip.zone === 'close' ? 'text-warn' : 'text-ink-100')}>
                  {fmtDistance(tip.p.distancePct)}
                </div>
              </div>
              <div className="text-right">
                <div className="num text-ink-100">{fmtUsdCompact(tip.p.valueUsd)}</div>
                <div className="num text-[11.5px] text-ink-500">liq. {tip.p.liqPx != null ? fmtPx(tip.p.liqPx) : '—'}</div>
              </div>
            </div>
            <div className="mt-3">
              <Pill tone={REACH_TONE[tip.p.reach]} dot>
                {REACH_LABEL[tip.p.reach]}
              </Pill>
            </div>
          </div>
        )}
      </div>

      {/* the scale */}
      <div aria-hidden="true" className="relative mt-2 h-5 text-[11.5px] font-medium">
        {width > 0 && (
          <>
            <span className="absolute left-1 text-rose-ink">Liquidation</span>
            {/* Starts under the notch, but never on top of the left label. */}
            <span className="absolute -translate-x-1/2 whitespace-nowrap text-brand-400" style={{ left: Math.max(lineX, 112) }}>
              Lift line · {pct(line)}
            </span>
            {/* A phone has room for the ends and the line only. */}
            {TICKS.map((d) => (
              <span key={d} className="num absolute hidden -translate-x-1/2 text-ink-500 sm:block" style={{ left: xOf(d) }}>
                {d}%
              </span>
            ))}
            <span className="absolute right-1 text-mint-ink">
              <span className="hidden sm:inline">{FAR_PCT}%+ · </span>Safe
            </span>
          </>
        )}
      </div>

      <figcaption className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px] text-ink-500">
        <Key className="bg-rose-ink/30 border-rose-ink/50">Inside the lift line</Key>
        <Key className="bg-butter-ink/30 border-butter-ink/45">{`Within ${pct(near)}`}</Key>
        <Key className="bg-mint-ink/25 border-mint-ink/40">Further away</Key>
        <span>A bigger bubble is a bigger position.</span>
        {offStrip > 0 && (
          <span>
            {offStrip} {offStrip === 1 ? 'position has' : 'positions have'} no liquidation price and {offStrip === 1 ? 'is' : 'are'} only in the list.
          </span>
        )}
      </figcaption>
    </figure>
  );
}

function Key({ className, children }: { className: string; children: string }) {
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      <span aria-hidden="true" className={cx('h-3 w-3 shrink-0 rounded-full border-[1.5px]', className)} />
      {children}
    </span>
  );
}
