'use client';

import { useState } from 'react';
import { Tabs } from '@/components/ui/primitives';
import { cx, fmtClock, fmtPx, fmtSize } from '@/lib/format';
import type { Book, BookLevel, Trade } from '@/lib/hl/markets';

function Row({
  level,
  max,
  side,
  precision,
  szDecimals,
  onPick,
}: {
  level: BookLevel;
  max: number;
  side: 'bid' | 'ask';
  precision: number;
  szDecimals: number;
  onPick: (px: number) => void;
}) {
  return (
    <button
      onClick={() => onPick(level.px)}
      className="num relative grid h-[22px] w-full grid-cols-3 items-center px-3 text-right text-[12px] hover:bg-ink-750"
    >
      <span
        aria-hidden="true"
        className={cx('absolute inset-y-0 right-0', side === 'bid' ? 'bg-up/10' : 'bg-down/10')}
        style={{ width: `${Math.min(100, (level.total / max) * 100)}%` }}
      />
      <span className={cx('relative text-left', side === 'bid' ? 'text-up' : 'text-down')}>
        {fmtPx(level.px, precision)}
      </span>
      <span className="relative text-fog-200">{fmtSize(level.sz, szDecimals)}</span>
      <span className="relative text-fog-500">{fmtSize(level.total, szDecimals)}</span>
    </button>
  );
}

function BookView({
  book,
  precision,
  szDecimals,
  coin,
  onPick,
}: {
  book: Book | null;
  precision: number;
  szDecimals: number;
  coin: string;
  onPick: (px: number) => void;
}) {
  if (!book) {
    return (
      <div className="flex flex-1 flex-col gap-1.5 p-3" aria-busy="true">
        {Array.from({ length: 16 }, (_, i) => (
          <span key={i} className="h-3.5 animate-pulse-soft rounded-xs bg-ink-750" />
        ))}
      </div>
    );
  }
  const asks = book.asks.slice().reverse();
  const max = Math.max(book.bids.at(-1)?.total ?? 0, book.asks.at(-1)?.total ?? 0, 1e-12);
  const bestBid = book.bids[0]?.px;
  const bestAsk = book.asks[0]?.px;
  const spread = bestBid != null && bestAsk != null ? bestAsk - bestBid : null;
  const spreadPct = spread != null && bestAsk ? (spread / bestAsk) * 100 : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="eyebrow grid grid-cols-3 px-3 py-2 text-right text-[10px]">
        <span className="text-left">Price</span>
        <span>Size ({coin})</span>
        <span>Total</span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden">
        {asks.map((l) => (
          <Row key={`a${l.px}`} level={l} max={max} side="ask" precision={precision} szDecimals={szDecimals} onPick={onPick} />
        ))}
      </div>
      <div className="num flex h-8 shrink-0 items-center justify-between border-y border-ink-700 bg-ink-900 px-3 text-[11px] text-fog-400">
        <span>Spread</span>
        <span>{spread == null ? '—' : fmtPx(spread, precision)}</span>
        <span>{spreadPct == null ? '—' : `${spreadPct.toFixed(3)}%`}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {book.bids.map((l) => (
          <Row key={`b${l.px}`} level={l} max={max} side="bid" precision={precision} szDecimals={szDecimals} onPick={onPick} />
        ))}
      </div>
    </div>
  );
}

function TradesView({ trades, precision, szDecimals }: { trades: Trade[]; precision: number; szDecimals: number }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="eyebrow grid grid-cols-3 px-3 py-2 text-right text-[10px]">
        <span className="text-left">Price</span>
        <span>Size</span>
        <span>Time</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {trades.length === 0 && <p className="px-3 py-6 text-center text-xs text-fog-500">Waiting for trades…</p>}
        {trades.map((t) => (
          <div key={t.tid} className="num grid h-[22px] grid-cols-3 items-center px-3 text-right text-[12px]">
            <span className={cx('text-left', t.isBuy ? 'text-up' : 'text-down')}>{fmtPx(t.px, precision)}</span>
            <span className="text-fog-200">{fmtSize(t.sz, szDecimals)}</span>
            <span className="text-fog-500">{fmtClock(t.time)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function BookAndTrades({
  book,
  trades,
  coin,
  precision,
  szDecimals,
  onPick,
}: {
  book: Book | null;
  trades: Trade[];
  coin: string;
  precision: number;
  szDecimals: number;
  onPick: (px: number) => void;
}) {
  const [tab, setTab] = useState<'book' | 'trades'>('book');
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center border-b border-ink-700 px-2">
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
      {tab === 'book' ? (
        <BookView book={book} precision={precision} szDecimals={szDecimals} coin={coin} onPick={onPick} />
      ) : (
        <TradesView trades={trades} precision={precision} szDecimals={szDecimals} />
      )}
    </div>
  );
}
