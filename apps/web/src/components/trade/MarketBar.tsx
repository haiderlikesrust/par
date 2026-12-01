'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { Modal } from '@/components/ui/primitives';
import { cx, fmtPct, fmtPx, fmtUsdCompact } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import type { LiveCtx, Market } from '@/lib/hl/markets';

function Cell({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cx('shrink-0', className)}>
      <div className="text-[10px] tracking-wider text-fog-500 uppercase">{label}</div>
      <div className="num mt-0.5 text-[13px] text-fog-100">{children}</div>
    </div>
  );
}

export function MarketBar({
  market,
  live,
  markets,
}: {
  market: Market | undefined;
  live: LiveCtx | null;
  markets: Market[] | undefined;
}) {
  const [open, setOpen] = useState(false);
  const now = useNow(1000);

  const mark = live?.markPx ?? market?.markPx;
  const prev = live?.prevDayPx ?? market?.prevDayPx;
  const change = mark != null && prev ? ((mark - prev) / prev) * 100 : null;
  const funding = live?.funding ?? market?.funding;
  const toNextHour = now == null ? null : 3_600_000 - (now % 3_600_000);
  const mm = toNextHour == null ? '--' : String(Math.floor(toNextHour / 60_000)).padStart(2, '0');
  const ss = toNextHour == null ? '--' : String(Math.floor((toNextHour % 60_000) / 1000)).padStart(2, '0');

  return (
    <div className="flex h-14 shrink-0 items-center gap-5 overflow-x-auto border-b border-ink-700 bg-ink-850 px-3 sm:gap-7">
      <button
        onClick={() => setOpen(true)}
        className="flex shrink-0 items-center gap-2.5 rounded-sm py-1.5 pr-2 pl-1 hover:bg-ink-750"
        aria-haspopup="dialog"
      >
        <CoinLogo coin={market?.coin} />
        <span className="text-[15px] font-semibold text-fog-100">{market?.coin ?? '—'}-PERP</span>
        {market && (
          <span className="num rounded-xs bg-ink-700 px-1.5 py-0.5 text-[10px] text-fog-300">
            {market.maxLeverage}×
          </span>
        )}
        <svg width="10" height="6" viewBox="0 0 10 6" className="text-fog-500" aria-hidden="true">
          <path d="m1 1 4 4 4-4" stroke="currentColor" strokeWidth="1.5" fill="none" />
        </svg>
      </button>

      <div className="shrink-0">
        <div className={cx('num text-xl leading-none', change == null ? 'text-fog-100' : change >= 0 ? 'text-up' : 'text-down')}>
          {fmtPx(mark)}
        </div>
      </div>

      <Cell label="24h change">
        <span className={change == null ? '' : change >= 0 ? 'text-up' : 'text-down'}>{fmtPct(change, 2, true)}</span>
      </Cell>
      <Cell label="Oracle">{fmtPx(live?.oraclePx ?? market?.oraclePx)}</Cell>
      <Cell label="24h volume">{fmtUsdCompact(live?.volume24hUsd ?? market?.volume24hUsd)}</Cell>
      <Cell label="Open interest">{fmtUsdCompact(live?.openInterestUsd ?? market?.openInterestUsd)}</Cell>
      <Cell label="Funding / countdown">
        <span className={funding == null ? '' : funding >= 0 ? 'text-up' : 'text-down'}>
          {funding == null ? '—' : `${(funding * 100).toFixed(4)}%`}
        </span>
        <span className="ml-2 text-fog-500">
          {mm}:{ss}
        </span>
      </Cell>

      <MarketPicker open={open} onClose={() => setOpen(false)} markets={markets} current={market?.coin} />
    </div>
  );
}

function MarketPicker({
  open,
  onClose,
  markets,
  current,
}: {
  open: boolean;
  onClose: () => void;
  markets: Market[] | undefined;
  current: string | undefined;
}) {
  return (
    <Modal open={open} onClose={onClose} title="Markets" width={520}>
      {/* Mounted only while open, so the search starts empty each time. */}
      {open && <MarketList onClose={onClose} markets={markets} current={current} />}
    </Modal>
  );
}

function MarketList({
  onClose,
  markets,
  current,
}: {
  onClose: () => void;
  markets: Market[] | undefined;
  current: string | undefined;
}) {
  const router = useRouter();
  const [q, setQ] = useState('');

  const list = useMemo(() => {
    const k = q.trim().toLowerCase();
    return (markets ?? [])
      .filter((m) => !k || m.coin.toLowerCase().includes(k))
      .sort((a, b) => b.volume24hUsd - a.volume24hUsd)
      .slice(0, 80);
  }, [markets, q]);

  const go = (coin: string) => {
    onClose();
    router.push(`/trade/${encodeURIComponent(coin)}`);
  };

  return (
    <>
      <input
        autoFocus
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && list[0]) go(list[0].coin);
        }}
        placeholder="Search markets"
        aria-label="Search markets"
        className="h-10 w-full rounded-md border border-ink-600 bg-ink-900 px-3 text-sm text-fog-100 outline-none placeholder:text-fog-500 focus:border-lime/60"
      />
      <div className="eyebrow mt-4 grid grid-cols-[1fr_auto_5rem_5rem] gap-3 px-2 text-[10px]">
        <span>Market</span>
        <span className="text-right">Price</span>
        <span className="text-right">24h</span>
        <span className="text-right">Volume</span>
      </div>
      <div className="-mx-1 mt-1 max-h-[46vh] overflow-y-auto">
        {!markets && <p className="p-4 text-center text-sm text-fog-500">Loading markets…</p>}
        {markets && list.length === 0 && <p className="p-4 text-center text-sm text-fog-500">No market matches “{q}”.</p>}
        {list.map((m) => (
          <button
            key={m.coin}
            onClick={() => go(m.coin)}
            className={cx(
              'grid h-11 w-full grid-cols-[1fr_auto_5rem_5rem] items-center gap-3 rounded-sm px-3 text-left hover:bg-ink-750',
              m.coin === current && 'bg-ink-800',
            )}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <CoinLogo coin={m.coin} size={22} />
              <span className="truncate text-sm font-medium text-fog-100">{m.coin}</span>
              <span className="num text-[10px] text-fog-500">{m.maxLeverage}×</span>
            </span>
            <span className="num text-right text-[13px] text-fog-200">{fmtPx(m.markPx)}</span>
            <span className={cx('num text-right text-[13px]', m.change24hPct >= 0 ? 'text-up' : 'text-down')}>
              {fmtPct(m.change24hPct, 2, true)}
            </span>
            <span className="num text-right text-[13px] text-fog-400">{fmtUsdCompact(m.volume24hUsd)}</span>
          </button>
        ))}
      </div>
    </>
  );
}
