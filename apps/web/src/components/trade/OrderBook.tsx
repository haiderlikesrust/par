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
      className="group relative grid h-[23px] w-full shrink-0 grid-cols-3 items-center rounded-[8px] px-2.5 text-right text-[12px] transition-colors hover:bg-paper-750"
    >
      {/* The depth behind the row: a soft rounded wash that grows from the right. */}
      <span
        aria-hidden="true"
        className={cx('absolute inset-y-[2px] right-0 rounded-[6px]', side === 'ask' ? 'bg-down/10' : 'bg-up/10')}
        style={{ width: `${width}%` }}
      />
      <span className={cx('num relative text-left', side === 'ask' ? 'text-down' : 'text-up')}>
        {fmtPx(price, rules.pxDecimals)}
      </span>
      <span className="num relative text-ink-200">{fmtSize(size, rules.sizeDecimals)}</span>
      <span className="num relative text-ink-500">{fmtSize(total, Math.min(rules.sizeDecimals, 3))}</span>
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
      <div className="flex h-7 shrink-0 items-center justify-between px-4">
        <div className="grid flex-1 grid-cols-3 text-[11.5px] font-medium text-ink-500">
          <span>Price</span>
          <span className="text-right">Size</span>
          <span className="text-right">Total</span>
        </div>
      </div>

      {/* Asks hang from the spread upwards: when there is no room, the far ones are cut, not the near ones. */}
      <div className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden px-1.5">
        {asks.map((l) => (
          <Row key={l[0]} level={l} side="ask" max={max} rules={rules} onPick={onPick} />
        ))}
      </div>

      {/* The spread: a soft pill between the two sides. */}
      <div className="mx-2 my-1 flex h-9 shrink-0 items-center justify-between gap-2 rounded-[12px] bg-paper-750 px-3 whitespace-nowrap">
        <span className="num shrink-0 text-[14px] font-semibold text-ink-100">
          {state.markPrice ? fmtPx(state.markPrice, rules.pxDecimals) : mid != null ? fmtPx(mid, rules.pxDecimals) : '—'}
          <span className="ml-1.5 text-[11px] font-normal text-ink-500">Mark</span>
        </span>
        <span className="num min-w-0 truncate text-[11px] text-ink-500">
          {spread != null && mid ? (
            <>
              {fmtPx(spread, rules.pxDecimals)} <span className="text-ink-500 lg:max-xl:hidden">({fmtPct((spread / mid) * 100, 3)})</span>
            </>
          ) : (
            '—'
          )}
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden px-1.5">
        {bids.map((l) => (
          <Row key={l[0]} level={l} side="bid" max={max} rules={rules} onPick={onPick} />
        ))}
        {!controls.isLoading && asks.length === 0 && bids.length === 0 && (
          <p className="px-3 py-6 text-center text-[12.5px] text-ink-500">No orders resting in this market.</p>
        )}
      </div>

      {controls.allDepths && controls.allDepths.length > 1 && (
        <div className="flex h-10 shrink-0 items-center justify-between px-4">
          <span className="text-[11.5px] font-medium text-ink-500">Group</span>
          <div className="flex items-center gap-0.5 rounded-full bg-paper-750 p-0.5">
            {controls.allDepths.map((d) => (
              <button
                key={d}
                onClick={() => controls.onDepthChange?.(d)}
                aria-pressed={d === controls.depth}
                className={cx(
                  'num h-6 min-w-6 rounded-full px-1.5 text-[11px] font-medium transition-colors',
                  d === controls.depth ? 'bg-paper-850 text-ink-100 shadow-soft' : 'text-ink-500 hover:text-ink-200',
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
      <div className="grid h-7 shrink-0 grid-cols-3 items-center px-4 text-[11.5px] font-medium text-ink-500">
        <span>Price</span>
        <span className="text-right">Size</span>
        <span className="text-right">Time</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5">
        {rows.slice(0, 60).map((t, i) => {
          const price = t.price ?? t.executed_price ?? 0;
          const size = t.size ?? t.executed_quantity ?? 0;
          return (
            <div key={`${t.ts}-${i}`} className="grid h-[23px] grid-cols-3 items-center px-2.5 text-right text-[12px]">
              <span className={cx('num text-left', t.side === 'BUY' ? 'text-up' : 'text-down')}>
                {fmtPx(price, rules.pxDecimals)}
              </span>
              <span className="num text-ink-200">{fmtSize(size, rules.sizeDecimals)}</span>
              <span className="num text-ink-500">{fmtClock(t.ts)}</span>
            </div>
          );
        })}
        {!isLoading && rows.length === 0 && (
          <p className="px-3 py-6 text-center text-[12.5px] text-ink-500">No trades yet.</p>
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
        <div className="flex shrink-0 items-center px-3 pt-3 pb-1.5">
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
      <h2 className="shrink-0 px-4 pt-3.5 pb-1 text-[14px] font-semibold text-ink-100">Order book</h2>
      <div className="min-h-0 flex-[3]">
        <Book symbol={symbol} rules={rules} onPick={onPickPrice} />
      </div>
      <h2 className="shrink-0 px-4 pt-3 pb-1 text-[14px] font-semibold text-ink-100">Trades</h2>
      <div className="min-h-0 flex-[2] pb-2">
        <Trades symbol={symbol} rules={rules} />
      </div>
    </div>
  );
}
