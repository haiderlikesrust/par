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

/** One reading in the strip: a small white chip with its name and its figure on one line. */
function Chip({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div
      className={cx(
        'inline-flex h-9 shrink-0 items-center gap-2 rounded-full border border-paper-700/70 bg-paper-850 px-3.5 text-[12.5px] whitespace-nowrap',
        className,
      )}
    >
      <span className="text-ink-500">{label}</span>
      <span className="num font-medium text-ink-100">{children}</span>
    </div>
  );
}

const tone = (n: number): string => (n > 0 ? 'text-up' : n < 0 ? 'text-down' : 'text-ink-200');

/** The change as a soft chip in its own colour. */
const changeChip = (n: number | null): string =>
  n == null ? 'bg-paper-750 text-ink-500' : n > 0 ? 'bg-up-900 text-up' : n < 0 ? 'bg-down-900 text-down' : 'bg-paper-750 text-ink-300';

/** The strip above the chart: which market, its price, and its vital signs as a row of chips. */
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
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
      <div className="flex shrink-0 items-center gap-3">
        <button
          onClick={() => setPicking(true)}
          aria-haspopup="dialog"
          aria-label={`${rules.coin} perpetual, up to ${rules.maxLeverage}×. Change market`}
          className="group flex h-11 shrink-0 items-center gap-2.5 rounded-full border border-paper-700/70 bg-paper-850 pr-3 pl-1.5 text-left shadow-soft transition-colors hover:border-paper-600 hover:bg-paper-800"
        >
          <CoinLogo coin={rules.coin} size={30} />
          <span className="flex flex-col">
            <span className="text-[15px] leading-none font-semibold tracking-[-0.01em] text-ink-100">{rules.coin}</span>
            <span className="mt-1 text-[11.5px] leading-none text-ink-500">Perpetual</span>
          </span>
          <ChevronDown size={15} className="ml-0.5 text-ink-500 transition-colors group-hover:text-ink-200" />
        </button>

        <div className="flex min-w-0 items-center gap-2">
          <span className="num text-[22px] leading-none font-semibold tracking-[-0.02em] text-ink-100">
            {last != null ? fmtPx(last, dp) : <Skeleton className="h-6 w-28" />}
          </span>
          <span
            className={cx(
              'num inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[12px] font-medium',
              changeChip(change),
            )}
          >
            {change != null ? fmtPct(change * 100, 2, true) : '—'}
            <span className="font-normal opacity-75">24h</span>
          </span>
        </div>
      </div>

      {/* The readings scroll sideways on a narrow screen rather than wrapping. On a desktop the minor ones wait for a wider window. */}
      <div className="no-scrollbar -mx-3 flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto px-3 sm:mx-0 sm:px-0">
        <Chip label="Mark">{mark ? fmtPx(mark, dp) : '—'}</Chip>
        <Chip label="Index" className="lg:hidden xl:inline-flex">{ticker?.index_price ? fmtPx(ticker.index_price, dp) : '—'}</Chip>
        <Chip label={`Funding / ${rules.fundingHours}h`}>
          <span className={funding == null ? '' : funding > 0 ? 'text-up' : funding < 0 ? 'text-down' : ''}>
            {funding != null ? fmtPct(funding * 100, 4, true) : '—'}
          </span>
          {now != null && nextFunding != null && nextFunding > now && (
            <span className="ml-1.5 font-normal text-ink-500">{fmtDuration(nextFunding - now)}</span>
          )}
        </Chip>
        <Chip label="24h volume">{fmtUsdCompact(ticker?.['24h_amount'])}</Chip>
        <Chip label="Open interest" className="lg:hidden xl:inline-flex">{fmtUsdCompact(oiUsd)}</Chip>
        <Chip label="24h range" className="lg:hidden 2xl:inline-flex">
          {ticker?.['24h_low'] != null && ticker?.['24h_high'] != null ? (
            <>
              {fmtPx(ticker['24h_low'], dp)} <span className="font-normal text-ink-500">–</span> {fmtPx(ticker['24h_high'], dp)}
            </>
          ) : (
            '—'
          )}
        </Chip>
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
        className="num h-11 w-full rounded-full bg-paper-750 px-4 text-sm text-ink-100 transition-[background-color,box-shadow] placeholder:text-ink-500 focus:bg-paper-850 focus:ring-2 focus:ring-brand/30 focus:outline-none"
      />

      <div className="mt-4 grid grid-cols-[minmax(0,1.3fr)_1fr_0.8fr_0.9fr] gap-2 px-3 text-[12px] font-medium text-ink-500">
        <span>Market</span>
        <span className="text-right">Price</span>
        <span className="text-right">24h</span>
        <span className="text-right">Volume</span>
      </div>

      <div className="-mx-1 mt-1.5 max-h-[52vh] overflow-y-auto px-1">
        {loading && (
          <div className="space-y-1.5 py-1">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-11 w-full rounded-[14px]" />
            ))}
          </div>
        )}
        {!loading && shown.length === 0 && (
          <p className="px-2 py-8 text-center text-[13px] text-ink-500">No market matches “{query.trim()}”.</p>
        )}
        {shown.map((m) => (
          <button
            key={m.symbol}
            onClick={() => go(m)}
            className={cx(
              'grid h-12 w-full grid-cols-[minmax(0,1.3fr)_1fr_0.8fr_0.9fr] items-center gap-2 rounded-[14px] px-3 text-left transition-colors hover:bg-paper-750',
              m.symbol === current && 'bg-paper-750',
            )}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <CoinLogo coin={m.coin} size={24} />
              <span className="truncate text-[13.5px] font-medium text-ink-100">{m.coin}</span>
              {m.maxLeverage > 0 && <span className="num text-[11px] text-ink-500">{m.maxLeverage}×</span>}
            </span>
            <span className="num text-right text-[13px] text-ink-100">{fmtPx(m.markPx, m.pxDecimals)}</span>
            <span className={cx('num text-right text-[13px]', tone(m.change))}>{fmtPct(m.change * 100, 2, true)}</span>
            <span className="num text-right text-[13px] text-ink-400">{fmtUsdCompact(m.volumeUsd)}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}
