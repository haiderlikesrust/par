'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { DEFAULT_CONFIG, priceDecimals, triggerHealth } from '@parry/shared';
import { ShieldCard } from '@/components/shield/ShieldCard';
import { buttonClass } from '@/components/ui/Button';
import { Empty } from '@/components/ui/primitives';
import { DEFAULT_COIN } from '@/lib/env';
import { shortAddr } from '@/lib/format';
import { useAccountRisk, useAssetSettings } from '@/lib/hl/account';
import { n } from '@/lib/hl/client';
import { findMarket, useLiveCtx, useMarkets, useMids, useOrderBook, useTrades } from '@/lib/hl/markets';
import { useTradingSession } from '@/lib/hl/useAgent';
import { useShieldConfig, useWalletShield } from '@/lib/keeper';
import { Chart, type ChartLine } from './Chart';
import { MarketBar } from './MarketBar';
import { BookAndTrades } from './OrderBook';
import { OrderForm } from './OrderForm';
import { PositionsPanel } from './PositionsPanel';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function Terminal({ coin }: { coin: string }) {
  const search = useSearchParams();
  const pathname = usePathname();
  const watchParam = search.get('address');
  const watched = watchParam && ADDRESS.test(watchParam) ? (watchParam.toLowerCase() as `0x${string}`) : undefined;

  const session = useTradingSession();
  const address = watched ?? session.address;
  const readOnly = !!watched;

  const markets = useMarkets();
  const market = findMarket(markets.data, coin);
  const live = useLiveCtx(market?.coin);
  const book = useOrderBook(market?.coin);
  const trades = useTrades(market?.coin);
  const mids = useMids(!!address);
  const risk = useAccountRisk(address);
  const settings = useAssetSettings(address, market?.coin);
  const shield = useWalletShield(address);
  const config = useShieldConfig();

  const [prefill, setPrefill] = useState<{ px: number; at: number; coin: string } | null>(null);
  const triggerBufferPct = config.data?.triggerBufferPct ?? DEFAULT_CONFIG.triggerBufferPct;
  const trigger = triggerHealth(
    { ...DEFAULT_CONFIG, triggerBufferPct, triggerRatio: config.data?.triggerRatio ?? DEFAULT_CONFIG.triggerRatio },
    risk.data?.snapshot,
  );
  const shielded = shield.data?.status === 'shielded' && risk.data?.mode !== 'unsupported';

  const position = useMemo(() => {
    if (!risk.data || !market) return undefined;
    return [...risk.data.view.crossPositions, ...risk.data.view.isolatedPositions].find((p) => p.coin === market.coin);
  }, [risk.data, market]);

  const mark = live?.markPx ?? market?.markPx ?? 0;
  const precision = market ? priceDecimals(mark, market.szDecimals) : 2;

  const lines = useMemo<ChartLine[]>(() => {
    if (!position) return [];
    const out: ChartLine[] = [];
    const long = n(position.szi) > 0;
    const entry = n(position.entryPx);
    if (entry > 0) out.push({ id: 'entry', price: entry, title: 'Entry', color: '#98a1a9', dashed: true });
    const liq = position.liquidationPx == null ? 0 : n(position.liquidationPx);
    if (liq > 0) {
      out.push({ id: 'liq', price: liq, title: 'Liquidation', color: '#ff5470', dashed: true });
      if (position.leverage.type === 'cross') {
        out.push({
          id: 'parry',
          price: liq * (1 + (long ? 1 : -1) * (triggerBufferPct / 100)),
          title: shielded ? 'Parry line' : 'Rescue point',
          color: shielded ? '#c8ff2e' : '#7c858d',
        });
      }
    }
    return out;
  }, [position, triggerBufferPct, shielded]);

  if (markets.data && !market) {
    return (
      <Empty
        className="flex-1"
        title={`No market called “${coin}”`}
        action={
          <Link href={`/trade/${DEFAULT_COIN}`} className={buttonClass('primary', 'md')}>
            Go to {DEFAULT_COIN}
          </Link>
        }
      >
        It may have been delisted, or the link is mistyped.
      </Empty>
    );
  }

  if (markets.isError && !markets.data) {
    return (
      <Empty className="flex-1" title="Hyperliquid is not answering">
        Market data could not be loaded. Check your connection; this page retries on its own.
      </Empty>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col lg:h-[calc(100dvh-3.75rem)] lg:flex-none">
      {readOnly && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-warn/30 bg-warn-900 px-3 py-2 text-xs text-warn">
          <span>
            Watching <span className="num">{shortAddr(watched)}</span> — read-only. Figures are live from Hyperliquid.
          </span>
          <Link href={pathname} className="underline">
            Stop watching
          </Link>
        </div>
      )}

      <MarketBar market={market} live={live} markets={markets.data} />

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_264px_320px] lg:grid-rows-[minmax(0,1fr)_268px]">
        <section
          aria-label="Price chart"
          className="order-1 h-[420px] border-b border-ink-700 lg:order-none lg:col-start-1 lg:row-start-1 lg:h-auto lg:border-r"
        >
          {market ? <Chart coin={market.coin} precision={precision} lines={lines} /> : <div className="h-full animate-pulse-soft bg-ink-850" />}
        </section>

        <section
          aria-label="Order book and trades"
          className="order-3 h-[520px] border-b border-ink-700 lg:order-none lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:h-auto lg:border-r lg:border-b-0"
        >
          <BookAndTrades
            book={book}
            trades={trades}
            coin={market?.coin ?? ''}
            precision={precision}
            szDecimals={market?.szDecimals ?? 2}
            onPick={(px) => market && setPrefill({ px, at: Date.now(), coin: market.coin })}
          />
        </section>

        <aside
          aria-label="Order entry"
          className="order-2 border-b border-ink-700 bg-ink-850 lg:order-none lg:col-start-3 lg:row-span-2 lg:row-start-1 lg:overflow-y-auto lg:border-b-0"
        >
          <OrderForm
            // A new market starts with a clean form.
            key={market?.coin ?? 'loading'}
            market={market}
            book={book}
            risk={risk.data}
            settings={settings.data}
            position={position}
            session={session}
            readOnly={readOnly}
            prefillPx={prefill && prefill.coin === market?.coin ? prefill : null}
            shielded={!!shielded}
            triggerBufferPct={triggerBufferPct}
          />
          <ShieldCard
            address={address}
            risk={risk.data}
            riskLoading={!!address && risk.isLoading}
            shield={shield.data}
            shieldError={shield.isError}
            trigger={trigger}
          />
        </aside>

        <section
          aria-label="Positions and orders"
          className="order-4 h-[340px] lg:order-none lg:col-start-1 lg:row-start-2 lg:h-auto lg:border-r lg:border-ink-700"
        >
          <PositionsPanel
            address={address}
            risk={risk.data}
            markets={markets.data}
            mids={mids}
            session={session}
            readOnly={readOnly}
            shielded={!!shielded}
            triggerBufferPct={triggerBufferPct}
          />
        </section>
      </div>
    </div>
  );
}

export function TerminalSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col lg:h-[calc(100dvh-3.75rem)] lg:flex-none" aria-busy="true">
      <div className="h-14 shrink-0 border-b border-ink-700 bg-ink-850" />
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_264px_320px]">
        <div className="h-[420px] animate-pulse-soft border-r border-ink-700 bg-ink-850/60 lg:h-auto" />
        <div className="hidden border-r border-ink-700 lg:block" />
        <div className="hidden bg-ink-850 lg:block" />
      </div>
    </div>
  );
}
