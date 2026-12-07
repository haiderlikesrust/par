'use client';

import { useMarketTradeStream, useOrderbookStream } from '@orderly.network/hooks';
import { useState } from 'react';
import { Tabs } from '@/components/ui/primitives';
import { cx, fmtClock, fmtPct, fmtPx, fmtSize } from '@/lib/format';
import type { MarketRules } from '@/lib/venue/markets';

/** One price level as the SDK hands it over: price, size, running size, running value. */
type Level = number[];

const ROWS = 16;

interface BookState {
  asks?: Level[];
  bids?: Level[];
  markPrice?: number;
}

interface BookControls {
  depth?: number;
  allDepths?: number[];
  onDepthChange?: (depth: number) => void;
  isLoading?: boolean;
}

const real = (rows: Level[] | undefined): Level[] =>
  (rows ?? []).filter((r) => Number.isFinite(r[0]) && Number.isFinite(r[1]) && (r[1] ?? 0) > 0);

function Row({
  level,
  side,
  max,
  rules,
  onPick,
}: {
  level: Level;
  side: 'ask' | 'bid';
  /** The deepest running size on screen, for the bar behind the row. */
  max: number;
  rules: MarketRules;
  onPick: (price: number) => void;
}) {
  const [price = 0, size = 0, total = 0] = level;
  const width = max > 0 ? Math.min(100, (total / max) * 100) : 0;
  return (
    <button
      onClick={() => onPick(price)}
      title={`Use ${fmtPx(price, rules.pxDecimals)} as the limit price`}
      className="group relative grid h-[22px] w-full shrink-0 grid-cols-3 items-center px-3 text-right text-[11.5px] hover:bg-deep-750"
    >
      <span
        aria-hidden="true"
        className={cx('absolute inset-y-0 right-0', side === 'ask' ? 'bg-down/12' : 'bg-up/12')}
        style={{ width: `${width}%` }}
      />
      <span className={cx('num relative text-left', side === 'ask' ? 'text-down' : 'text-up')}>
        {fmtPx(price, rules.pxDecimals)}
      </span>
      <span className="num relative text-chalk-200">{fmtSize(size, rules.sizeDecimals)}</span>
      <span className="num relative text-chalk-500">{fmtSize(total, Math.min(rules.sizeDecimals, 3))}</span>
    </button>
  );
}

function Book({ symbol, rules, onPick }: { symbol: string; rules: MarketRules; onPick: (price: number) => void }) {
  // The SDK types the pair as a list of either; it is always the book first, its controls second.
  const [state, controls] = useOrderbookStream(symbol, undefined, { level: ROWS, padding: false }) as unknown as [
    BookState,
    BookControls,
  ];
  // Asks arrive highest first, so the best one is last and sits next to the spread. Bids arrive best first.
  const asks = real(state.asks);
  const bids = real(state.bids);
  const bestAsk = asks[asks.length - 1]?.[0];
  const bestBid = bids[0]?.[0];
  const max = Math.max(asks[0]?.[2] ?? 0, bids[bids.length - 1]?.[2] ?? 0);
  const spread = bestAsk != null && bestBid != null ? bestAsk - bestBid : null;
  const mid = bestAsk != null && bestBid != null ? (bestAsk + bestBid) / 2 : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center justify-between px-3">
        <div className="grid flex-1 grid-cols-3 text-[11px] text-chalk-500">
          <span>Price</span>
          <span className="text-right">Size</span>
          <span className="text-right">Total</span>
        </div>
      </div>

      {/* Asks hang from the spread upwards: when there is no room, the far ones are cut, not the near ones. */}
      <div className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden">
        {asks.map((l) => (
          <Row key={l[0]} level={l} side="ask" max={max} rules={rules} onPick={onPick} />
        ))}
      </div>

      <div className="flex h-9 shrink-0 items-center justify-between border-y border-deep-700 bg-deep-900 px-3">
        <span className="num text-[14px] text-chalk-100">
          {state.markPrice ? fmtPx(state.markPrice, rules.pxDecimals) : mid != null ? fmtPx(mid, rules.pxDecimals) : '—'}
          <span className="ml-1.5 text-[11px] text-chalk-500">Mark</span>
        </span>
        <span className="num text-[11px] text-chalk-500">
          {spread != null && mid ? (
            <>
              {fmtPx(spread, rules.pxDecimals)} <span className="text-chalk-500">({fmtPct((spread / mid) * 100, 3)})</span>
            </>
          ) : (
            '—'
          )}
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {bids.map((l) => (
          <Row key={l[0]} level={l} side="bid" max={max} rules={rules} onPick={onPick} />
        ))}
        {!controls.isLoading && asks.length === 0 && bids.length === 0 && (
          <p className="px-3 py-6 text-center text-xs text-chalk-500">No orders resting in this market.</p>
        )}
      </div>

      {controls.allDepths && controls.allDepths.length > 1 && (
        <div className="flex h-8 shrink-0 items-center justify-between border-t border-deep-700 px-3">
          <span className="text-[11px] text-chalk-500">Group</span>
          <div className="flex items-center gap-0.5">
            {controls.allDepths.map((d) => (
              <button
                key={d}
                onClick={() => controls.onDepthChange?.(d)}
                aria-pressed={d === controls.depth}
                className={cx(
                  'num h-5 rounded-xs px-1.5 text-[10.5px] transition-colors',
                  d === controls.depth ? 'bg-deep-700 text-chalk-100' : 'text-chalk-500 hover:text-chalk-200',
                )}
              >
                {d}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

interface TradeRow {
  price?: number;
  size?: number;
  executed_price?: number;
  executed_quantity?: number;
  side: string;
  ts: number;
}

function Trades({ symbol, rules }: { symbol: string; rules: MarketRules }) {
  const { data, isLoading } = useMarketTradeStream(symbol);
  const rows = (data ?? []) as unknown as TradeRow[];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="grid h-8 shrink-0 grid-cols-3 items-center px-3 text-[11px] text-chalk-500">
        <span>Price</span>
        <span className="text-right">Size</span>
        <span className="text-right">Time</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {rows.slice(0, 60).map((t, i) => {
          const price = t.price ?? t.executed_price ?? 0;
          const size = t.size ?? t.executed_quantity ?? 0;
          return (
            <div key={`${t.ts}-${i}`} className="grid h-[22px] grid-cols-3 items-center px-3 text-right text-[11.5px]">
              <span className={cx('num text-left', t.side === 'BUY' ? 'text-up' : 'text-down')}>
                {fmtPx(price, rules.pxDecimals)}
              </span>
              <span className="num text-chalk-200">{fmtSize(size, rules.sizeDecimals)}</span>
              <span className="num text-chalk-500">{fmtClock(t.ts)}</span>
            </div>
          );
        })}
        {!isLoading && rows.length === 0 && (
          <p className="px-3 py-6 text-center text-xs text-chalk-500">No trades yet.</p>
        )}
      </div>
    </div>
  );
}

/**
 * The order book and the tape. On a wide screen they are stacked; where
 * there is only room for one, tabs choose between them.
 */
export function BookAndTrades({
  symbol,
  rules,
  onPickPrice,
  layout = 'stacked',
}: {
  symbol: string;
  rules: MarketRules;
  onPickPrice: (price: number) => void;
  layout?: 'stacked' | 'tabs';
}) {
  const [tab, setTab] = useState<'book' | 'trades'>('book');

  if (layout === 'tabs') {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-10 shrink-0 items-center border-b border-deep-700 px-2">
          <Tabs
            size="sm"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'book', label: 'Order book' },
              { id: 'trades', label: 'Trades' },
            ]}
          />
        </div>
        <div className="min-h-0 flex-1">
          {tab === 'book' ? <Book symbol={symbol} rules={rules} onPick={onPickPrice} /> : <Trades symbol={symbol} rules={rules} />}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center border-b border-deep-700 px-3">
        <span className="eyebrow">Order book</span>
      </div>
      <div className="min-h-0 flex-[3]">
        <Book symbol={symbol} rules={rules} onPick={onPickPrice} />
      </div>
      <div className="flex h-9 shrink-0 items-center border-y border-deep-700 px-3">
        <span className="eyebrow">Trades</span>
      </div>
      <div className="min-h-0 flex-[2]">
        <Trades symbol={symbol} rules={rules} />
      </div>
    </div>
  );
}
