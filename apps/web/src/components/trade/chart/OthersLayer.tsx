'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useStore } from 'zustand';
import { cx, fmtDate, fmtPx, fmtSize, fmtUsdCompact } from '@/lib/format';
import type { ViewStore } from './engine';
import { blipAction, type Blip } from './others';
import type { BlipSpot } from './primitives';

/**
 * What lies over each blip the chart draws: a link to that trader's page,
 * the size of the dot, with a card that says who traded what when it is
 * pointed at or reached with the keyboard. The dots themselves are on the
 * canvas, so they never lag behind the candles; these follow them.
 */

/** A dot is never harder to hit than this, across, in pixels. */
const MIN_TARGET = 14;
/** How far from the chart's side the card stops following its dot and keeps to the edge. */
const CARD_EDGE = 120;

function describe(b: Blip, coin: string, precision: number): string {
  return `${b.name}: ${blipAction(b).toLowerCase()}, ${fmtSize(b.size)} ${coin} at ${fmtPx(b.px, precision)}, ${fmtDate(b.ts)}. Open their page`;
}

function Card({ spot, coin, precision, width }: { spot: BlipSpot; coin: string; precision: number; width: number }) {
  const b = spot.blip;
  // Above the dot, or under it near the top; centred on it, or kept to a side near either edge.
  const below = spot.y < 92;
  const side = spot.x < CARD_EDGE ? 'left' : width > 0 && spot.x > width - CARD_EDGE ? 'right' : 'centre';
  const shiftX = side === 'left' ? '-14px' : side === 'right' ? 'calc(-100% + 14px)' : '-50%';
  const gap = b.d / 2 + 8;
  const shiftY = below ? `${gap}px` : `calc(-100% - ${gap}px)`;
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-10 w-max max-w-[248px] rounded-[14px] border border-paper-700/80 bg-paper-850 px-3 py-2.5 text-[12px] leading-snug shadow-pop"
      style={{ left: spot.x, top: spot.y, transform: `translate(${shiftX}, ${shiftY})` }}
    >
      <div className="flex items-center gap-2">
        <span aria-hidden="true" className={cx('h-2 w-2 shrink-0 rounded-full', b.tone === 'up' ? 'bg-up' : 'bg-down')} />
        <span className="truncate font-semibold text-ink-100">{b.name}</span>
      </div>
      <div className="mt-1 text-ink-300">
        <span className={b.tone === 'up' ? 'text-up' : 'text-down'}>{blipAction(b)}</span>
        {' · '}
        <span className="num">
          {fmtSize(b.size)} {coin}
        </span>{' '}
        at <span className="num">{fmtPx(b.px, precision)}</span>
      </div>
      <div className="num mt-0.5 text-ink-500">
        {fmtDate(b.ts)} · {fmtUsdCompact(b.valueUsd)}
      </div>
    </div>
  );
}

export function OthersLayer({
  view,
  coin,
  precision,
  interactive,
}: {
  view: ViewStore;
  /** The market's short name, for example `BTC`. */
  coin: string;
  precision: number;
  /** False while a drawing tool is in hand: a click then places the drawing, not a visit. */
  interactive: boolean;
}) {
  const spots = useStore(view, (s) => s.blips);
  const [active, setActive] = useState<{ id: number; width: number } | null>(null);
  if (spots.length === 0) return null;
  const lit = active ? spots.find((s) => s.blip.id === active.id) : undefined;

  const show = (id: number, el: HTMLElement) => setActive({ id, width: el.parentElement?.clientWidth ?? 0 });
  const hide = (id: number) => setActive((a) => (a?.id === id ? null : a));

  return (
    <div role="group" aria-label="Other traders' trades" className="pointer-events-none absolute inset-0 z-[15] overflow-hidden">
      {spots.map(({ blip: b, x, y }) => {
        const size = Math.max(MIN_TARGET, b.d + 2);
        return (
          <Link
            key={b.id}
            href={`/u/${encodeURIComponent(b.address)}`}
            aria-label={describe(b, coin, precision)}
            onMouseEnter={(e) => show(b.id, e.currentTarget)}
            onMouseLeave={() => hide(b.id)}
            onFocus={(e) => show(b.id, e.currentTarget)}
            onBlur={() => hide(b.id)}
            tabIndex={interactive ? 0 : -1}
            className={cx(
              'absolute -translate-x-1/2 -translate-y-1/2 rounded-full transition-shadow focus-visible:outline-none',
              interactive ? 'pointer-events-auto' : 'pointer-events-none',
              b.tone === 'up'
                ? 'hover:ring-2 hover:ring-up/35 focus-visible:ring-2 focus-visible:ring-up/60'
                : 'hover:ring-2 hover:ring-down/35 focus-visible:ring-2 focus-visible:ring-down/60',
            )}
            style={{ left: x, top: y, width: size, height: size }}
          />
        );
      })}
      {lit && active && <Card spot={lit} coin={coin} precision={precision} width={active.width} />}
    </div>
  );
}
