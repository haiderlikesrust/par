'use client';

import { useMarkPrice, useTickerStream } from '@orderly.network/hooks';
import { useRouter } from 'next/navigation';
import { useMemo, useState, type ReactNode } from 'react';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { ChevronDown } from '@/components/ui/icons';
import { Modal, Skeleton } from '@/components/ui/primitives';
import { cx, fmtDuration, fmtPct, fmtPx, fmtUsdCompact } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useMarketList, type Market, type MarketRules } from '@/lib/venue/markets';

function Cell({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cx('flex h-full shrink-0 flex-col justify-center border-l border-deep-700 px-4', className)}>
      <div className="eyebrow !text-[9.5px]">{label}</div>
      <div className="num mt-1 text-[13px] leading-none text-chalk-100">{children}</div>
    </div>
  );
}

const tone = (n: number): string => (n > 0 ? 'text-up' : n < 0 ? 'text-down' : 'text-chalk-200');

/** The strip above the chart: which market, and its vital signs. */
export function MarketBar({ symbol, rules }: { symbol: string; rules: MarketRules }) {
  const ticker = useTickerStream(symbol);
  const { data: liveMark } = useMarkPrice(symbol);
  const list = useMarketList();
  // The live mark takes a few seconds to start; the market list's last reading fills the gap.
  const mark = liveMark || list.markets.find((m) => m.symbol === symbol)?.markPx || 0;
  const now = useNow(1000);
  const [picking, setPicking] = useState(false);

  const last = ticker?.['24h_close'];
  const open = ticker?.['24h_open'];
  const change = last != null && open != null && open > 0 ? (last - open) / open : null;
  const funding = ticker?.est_funding_rate;
  const nextFunding = ticker?.next_funding_time;
  const oi = Number(ticker?.open_interest);
  const oiUsd = Number.isFinite(oi) && oi > 0 && mark ? oi * mark : null;
  const dp = rules.pxDecimals;

  return (
    <div className="flex h-14 items-stretch border-b border-deep-700 bg-deep-900">
      <button
        onClick={() => setPicking(true)}
        aria-haspopup="dialog"
        aria-label={`${rules.coin} perpetual, up to ${rules.maxLeverage}×. Change market`}
        className="group flex shrink-0 items-center gap-2.5 pr-3.5 pl-4 text-left transition-colors hover:bg-deep-850"
      >
        <CoinLogo coin={rules.coin} size={26} />
        <span className="flex flex-col">
          <span className="flex items-center gap-1.5">
            <span className="display text-[16px] leading-none text-chalk-100">{rules.coin}</span>
            <span className="num rounded-xs border border-signal/35 bg-signal-900 px-1 text-[10px] leading-4 text-signal-400">
              {rules.maxLeverage}×
            </span>
          </span>
          <span className="mt-1 text-[11px] text-chalk-500">Perpetual</span>
        </span>
        <ChevronDown size={15} className="text-chalk-500 transition-colors group-hover:text-chalk-200" />
      </button>

      <div className="flex h-full shrink-0 flex-col justify-center border-l border-deep-700 px-4">
        <div className={cx('num text-[19px] leading-none', change == null ? 'text-chalk-100' : tone(change))}>
          {last != null ? fmtPx(last, dp) : <Skeleton className="h-5 w-24" />}
        </div>
        <div className={cx('num mt-1 text-[11px] leading-none', change == null ? 'text-chalk-500' : tone(change))}>
          {change != null ? fmtPct(change * 100, 2, true) : '—'}
          <span className="ml-1.5 text-chalk-500">24h</span>
        </div>
      </div>

      {/* The rest scrolls sideways on a narrow screen rather than wrapping. */}
      <div className="no-scrollbar flex min-w-0 flex-1 items-stretch overflow-x-auto">
        <Cell label="Mark">{mark ? fmtPx(mark, dp) : '—'}</Cell>
        <Cell label="Index">{ticker?.index_price ? fmtPx(ticker.index_price, dp) : '—'}</Cell>
        <Cell label="24h volume">{fmtUsdCompact(ticker?.['24h_amount'])}</Cell>
        <Cell label="Open interest">{fmtUsdCompact(oiUsd)}</Cell>
        <Cell label={`Funding / ${rules.fundingHours}h`}>
          <span className={funding == null ? '' : funding > 0 ? 'text-up' : funding < 0 ? 'text-down' : ''}>
            {funding != null ? fmtPct(funding * 100, 4, true) : '—'}
          </span>
          {now != null && nextFunding != null && nextFunding > now && (
            <span className="ml-2 text-chalk-500">{fmtDuration(nextFunding - now)}</span>
          )}
        </Cell>
        <Cell label="24h range" className="hidden xl:flex">
          {ticker?.['24h_low'] != null && ticker?.['24h_high'] != null ? (
            <>
              {fmtPx(ticker['24h_low'], dp)} <span className="text-chalk-500">–</span> {fmtPx(ticker['24h_high'], dp)}
            </>
          ) : (
            '—'
          )}
        </Cell>
      </div>

      <MarketPicker open={picking} onClose={() => setPicking(false)} current={symbol} markets={list.markets} loading={list.loading} />
    </div>
  );
}

function MarketPicker({
  open,
  onClose,
  current,
  markets,
  loading,
}: {
  open: boolean;
  onClose: () => void;
  current: string;
  markets: Market[];
  loading: boolean;
}) {
  const router = useRouter();
  const [query, setQuery] = useState('');

  const shown = useMemo(() => {
    const q = query.trim().toUpperCase();
    return q ? markets.filter((m) => m.coin.includes(q)) : markets;
  }, [markets, query]);

  const go = (m: Market) => {
    onClose();
    setQuery('');
    router.push(`/trade/${encodeURIComponent(m.coin)}`);
  };

  return (
    <Modal open={open} onClose={onClose} title="Markets" width={520}>
      <input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && shown[0]) go(shown[0]);
        }}
        placeholder="Search a market"
        aria-label="Search a market"
        className="num h-10 w-full rounded-sm border border-deep-600 bg-deep-900 px-3 text-sm text-chalk-100 placeholder:text-chalk-500 focus:border-signal focus:outline-none"
      />

      <div className="mt-3 grid grid-cols-[minmax(0,1.3fr)_1fr_0.8fr_0.9fr] gap-2 px-2 text-[11px] text-chalk-500">
        <span>Market</span>
        <span className="text-right">Price</span>
        <span className="text-right">24h</span>
        <span className="text-right">Volume</span>
      </div>

      <div className="mt-1.5 max-h-[52vh] overflow-y-auto">
        {loading && (
          <div className="space-y-1.5 p-2">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        )}
        {!loading && shown.length === 0 && (
          <p className="px-2 py-8 text-center text-[13px] text-chalk-500">No market matches “{query.trim()}”.</p>
        )}
        {shown.map((m) => (
          <button
            key={m.symbol}
            onClick={() => go(m)}
            className={cx(
              'grid h-11 w-full grid-cols-[minmax(0,1.3fr)_1fr_0.8fr_0.9fr] items-center gap-2 rounded-xs px-2 text-left transition-colors hover:bg-deep-750',
              m.symbol === current && 'bg-deep-800',
            )}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <CoinLogo coin={m.coin} size={22} />
              <span className="truncate text-[13px] font-medium text-chalk-100">{m.coin}</span>
              {m.maxLeverage > 0 && <span className="num text-[10.5px] text-chalk-500">{m.maxLeverage}×</span>}
            </span>
            <span className="num text-right text-[13px] text-chalk-100">{fmtPx(m.markPx, m.pxDecimals)}</span>
            <span className={cx('num text-right text-[13px]', tone(m.change))}>{fmtPct(m.change * 100, 2, true)}</span>
            <span className="num text-right text-[13px] text-chalk-400">{fmtUsdCompact(m.volumeUsd)}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}
