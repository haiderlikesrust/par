'use client';

import { useStore } from 'zustand';
import { fmtPct, fmtPx, fmtUsdCompact } from '@/lib/format';
import type { ViewStore } from './engine';
import type { LiqSpot } from './primitives';

/**
 * The words that go with the liquidation map: a small key in the corner that
 * says what the bars are and what they add up to, and a card for the bar
 * under the pointer. The bars themselves are on the canvas. Nothing here
 * takes the pointer, so the chart drags and zooms as it always does.
 */

function Card({ spot, view, coin, precision }: { spot: LiqSpot; view: ViewStore; coin: string; precision: number }) {
  const price = useStore(view, (s) => s.frame.bars[s.frame.bars.length - 1]?.c ?? null);
  const { bucket: b, x, y } = spot;
  const away = price ? (((b.lo + b.hi) / 2 - price) / price) * 100 : null;
  // The side with most of the money names the bar; a bar with both says so.
  const who = b.longUsd > 0 && b.shortUsd > 0 ? 'longs and shorts' : b.longUsd > 0 ? 'longs' : 'shorts';
  const below = y < 96;
  return (
    <div
      className="pointer-events-none absolute z-10 w-max rounded-[14px] border border-paper-700/80 bg-paper-850 px-3 py-2.5 text-[12px] leading-snug whitespace-nowrap shadow-pop"
      style={{ left: x - 10, top: y, transform: `translate(-100%, ${below ? '-12px' : 'calc(-100% + 12px)'})` }}
    >
      <div className="font-semibold text-ink-100">
        {fmtUsdCompact(b.totalUsd)} of {coin} {who}
      </div>
      <div className="mt-1 text-ink-300">
        Liquidated at{' '}
        <span className="num">
          {fmtPx(b.lo, precision)}–{fmtPx(b.hi, precision)}
        </span>
      </div>
      <div className="mt-0.5 text-ink-500">
        {b.count === 1 ? '1 position' : `${b.count} positions`}
        {away != null && (
          <>
            , <span className="num">{fmtPct(Math.abs(away), 1)}</span> {away < 0 ? 'below' : 'above'} the price now
          </>
        )}
      </div>
      {b.rescuable > 0 && <div className="mt-0.5 text-iris-ink">{b.rescuable} can be rescued first</div>}
    </div>
  );
}

export function LiquidationLayer({
  view,
  coin,
  precision,
  longUsd,
  shortUsd,
}: {
  view: ViewStore;
  /** The market's short name, for example `BTC`. */
  coin: string;
  precision: number;
  longUsd: number;
  shortUsd: number;
}) {
  const spot = useStore(view, (s) => s.liq);
  const none = longUsd + shortUsd <= 0;
  return (
    <div className="pointer-events-none absolute inset-0 z-[14] overflow-hidden">
      <p className="absolute bottom-9 left-2 flex max-w-[calc(100%-5rem)] items-center gap-1.5 rounded-full bg-paper-850/85 px-2 py-0.5 text-[11px] text-ink-400">
        <span aria-hidden="true" className="h-2 w-3 shrink-0 rounded-l-full bg-down/35" />
        <span className="truncate">
          {none ? (
            `No other ${coin} positions to map`
          ) : (
            <>
              Liquidations: <span className="num">{fmtUsdCompact(longUsd)}</span> longs,{' '}
              <span className="num">{fmtUsdCompact(shortUsd)}</span> shorts
            </>
          )}
        </span>
      </p>
      {spot && <Card spot={spot} view={view} coin={coin} precision={precision} />}
    </div>
  );
}
