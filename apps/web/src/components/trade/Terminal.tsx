'use client';

import Link from 'next/link';
import { useCallback, useMemo, useState } from 'react';
import { CoverCard } from '@/components/rescue/CoverCard';
import { buttonClass } from '@/components/ui/Button';
import { Empty, Skeleton } from '@/components/ui/primitives';
import { OrderlyProviders } from '@/components/venue/OrderlyProviders';
import { DEFAULT_COIN } from '@/lib/env';
import { fmtUsd } from '@/lib/format';
import { useMediaQuery, useMounted } from '@/lib/hooks';
import { useWalletCover } from '@/lib/keeper';
import { pct, useRules } from '@/lib/rules';
import { useTradingAccount } from '@/lib/venue/account';
import { useBalanceRefresh } from '@/lib/venue/balance';
import { marginAlarm, suggestedMargin } from '@/lib/venue/margin';
import { symbolOf, useMarketRules, type MarketRules } from '@/lib/venue/markets';
import { useAccountRisk, type LivePosition } from '@/lib/venue/risk';
import { AccountCard } from './AccountCard';
import { Chart, type ChartLine } from './Chart';
import { FundsDialog, type DepositSuggestion, type FundsTab } from './FundsDialog';
import { MarketBar } from './MarketBar';
import { BookAndTrades } from './OrderBook';
import { OrderForm } from './OrderForm';
import { PositionsPanel } from './PositionsPanel';

/**
 * The trading screen. On a wide screen it fills the window under the header:
 * the order form on the left, the chart with positions under it in the
 * middle, the book on the right. On a narrow one the same pieces stack.
 */
const FRAME =
  'lg:grid lg:h-[calc(100dvh-3.75rem)] lg:min-h-[660px] lg:grid-cols-[320px_minmax(0,1fr)_264px] lg:grid-rows-[3.5rem_minmax(0,1fr)_268px]';

/** The same boxes with nothing in them, shown until the page is live and the market is known. */
export function TerminalSkeleton() {
  return (
    <div className={FRAME} aria-busy="true" aria-label="Loading the trading screen">
      <div className="flex h-14 items-center gap-4 border-b border-deep-700 bg-deep-900 px-4 lg:col-span-3">
        <Skeleton className="h-7 w-28" />
        <Skeleton className="h-7 w-24" />
        <Skeleton className="hidden h-7 w-64 sm:block" />
      </div>
      <div className="space-y-3 border-deep-700 p-3.5 lg:col-start-1 lg:row-span-2 lg:row-start-2 lg:border-r">
        <Skeleton className="h-8 w-32" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
      <div className="h-[46vh] min-h-[300px] p-4 lg:col-start-2 lg:row-start-2 lg:h-auto lg:min-h-0">
        <Skeleton className="h-full w-full" />
      </div>
      <div className="hidden border-l border-deep-700 p-3.5 lg:col-start-3 lg:row-span-2 lg:row-start-2 lg:block">
        <Skeleton className="h-full w-full" />
      </div>
      <div className="hidden border-t border-deep-700 p-3.5 lg:col-start-2 lg:row-start-3 lg:block">
        <Skeleton className="h-full w-full" />
      </div>
    </div>
  );
}

export function Terminal({ coin }: { coin: string }) {
  // Everything below talks to Orderly from the browser. Until the page is live there is nothing to ask with.
  const mounted = useMounted();
  if (!mounted) return <TerminalSkeleton />;
  return (
    <OrderlyProviders>
      <Market coin={coin} />
    </OrderlyProviders>
  );
}

function Market({ coin }: { coin: string }) {
  const symbol = symbolOf(coin);
  const { rules, loading } = useMarketRules(symbol);
  if (loading) return <TerminalSkeleton />;
  if (!rules) {
    return (
      <Empty
        className="min-h-[60vh]"
        title={`There is no ${coin.toUpperCase()} market here`}
        action={
          <Link href={`/trade/${DEFAULT_COIN}`} className={buttonClass('primary', 'md')}>
            Go to {DEFAULT_COIN}
          </Link>
        }
      >
        Orderly does not list it, or it is not open to this site. Pick another from the market list.
      </Empty>
    );
  }
  return <Desk symbol={symbol} rules={rules} />;
}

/** Colours for the chart's price lines. A canvas cannot read the stylesheet's names, so they are spelt out. */
const LINE = { entry: '#929db0', liquidation: '#ff4d6d', mayday: '#ff5a1f', quiet: '#7c89a0' };

const NO_POSITIONS: LivePosition[] = [];

function Desk({ symbol, rules }: { symbol: string; rules: MarketRules }) {
  const book = useRules();
  const account = useTradingAccount();
  const coverQuery = useWalletCover(account.address);
  const risk = useAccountRisk(book.cfg);
  useBalanceRefresh();
  const cover = account.address ? coverQuery.data : undefined;
  const covered = cover?.status === 'covered';
  const ready = account.stage === 'ready';

  const [prefill, setPrefill] = useState<{ price: number; n: number } | null>(null);
  const pickPrice = useCallback((price: number) => setPrefill((p) => ({ price, n: (p?.n ?? 0) + 1 })), []);
  const [funds, setFunds] = useState<{ open: boolean; tab: FundsTab; suggestion?: DepositSuggestion }>({
    open: false,
    tab: 'deposit',
  });
  const openFunds = useCallback((tab: FundsTab) => setFunds({ open: true, tab }), []);

  // How close the cross account is to the point where the pool would act, and what would bring it back.
  const alarm = ready ? marginAlarm(risk.snapshot, book.cfg) : 'calm';
  const short = ready ? suggestedMargin(risk.snapshot, book.cfg) : 0;
  /**
   * "Add margin" is a deposit: on cross margin every dollar in the account stands behind every cross
   * position. Where the account is short of room the amount that restores it is typed in, as it stands
   * at this click; it is the trader's own money and their own signature either way.
   */
  const addMargin = useCallback(() => {
    setFunds({
      open: true,
      tab: 'deposit',
      suggestion:
        short > 0
          ? {
              amount: String(short),
              why: `About ${fmtUsd(short, { decimals: 0 })} would bring the account back to ${pct(book.cfg.targetBufferPct)} of room before liquidation at current prices. Any amount helps, and less room is left if price keeps moving.`,
            }
          : undefined,
    });
  }, [short, book.cfg.targetBufferPct]);

  // The book and the tape are stacked where there is a column for them, and share one box where there is not.
  const wide = useMediaQuery('(min-width: 1024px)');

  const lines = useMemo<ChartLine[]>(() => {
    if (!ready) return [];
    const out: ChartLine[] = [];
    for (const p of risk.positions) {
      if (p.symbol !== symbol) continue;
      const tag = p.margin === 'isolated' ? ' (isolated)' : '';
      if (p.entryPx) out.push({ id: `entry:${p.margin}`, price: p.entryPx, title: `Entry${tag}`, color: LINE.entry });
      if (p.liqPx) {
        out.push({ id: `liq:${p.margin}`, price: p.liqPx, title: `Liquidation${tag}`, color: LINE.liquidation });
      }
      // The line is drawn where the pool would act. Where it would not, it is left off rather than drawn as a promise.
      if (p.linePx && p.margin === 'cross' && risk.canRescue !== false) {
        out.push({
          id: 'mayday',
          price: p.linePx,
          title: covered ? 'Mayday line' : 'Rescue point',
          color: covered ? LINE.mayday : LINE.quiet,
          dashed: true,
        });
      }
    }
    return out;
  }, [ready, risk.positions, risk.canRescue, symbol, covered]);

  return (
    <div className={FRAME}>
      <div className="lg:col-span-3 lg:row-start-1">
        <MarketBar symbol={symbol} rules={rules} />
      </div>

      <div className="h-[46vh] min-h-[300px] lg:col-start-2 lg:row-start-2 lg:h-auto lg:min-h-0">
        <Chart symbol={symbol} precision={rules.pxDecimals} lines={lines} />
      </div>

      <aside className="divide-y divide-deep-700 border-deep-700 max-lg:border-t lg:col-start-1 lg:row-span-2 lg:row-start-2 lg:overflow-y-auto lg:border-r">
        <OrderForm
          symbol={symbol}
          rules={rules}
          book={book}
          account={account}
          cover={cover}
          positions={ready ? risk.positions : NO_POSITIONS}
          prefill={prefill}
          onDeposit={() => openFunds('deposit')}
        />
        <AccountCard account={account} risk={risk} onFunds={openFunds} />
        <CoverCard
          address={account.address}
          risk={ready ? risk : undefined}
          cover={cover}
          coverError={coverQuery.isError}
          book={book}
        />
      </aside>

      {/* Before the book on purpose: on a phone the pieces stack in this order, and your own position matters more than the book. */}
      <div className="min-h-[260px] border-t border-deep-700 lg:col-start-2 lg:row-start-3 lg:min-h-0">
        <PositionsPanel stage={account.stage} risk={risk} book={book} covered={covered} alarm={alarm} onAddMargin={addMargin} />
      </div>

      <aside className="h-[460px] border-deep-700 max-lg:border-t lg:col-start-3 lg:row-span-2 lg:row-start-2 lg:h-auto lg:min-h-0 lg:border-l">
        <BookAndTrades symbol={symbol} rules={rules} onPickPrice={pickPrice} layout={wide ? 'stacked' : 'tabs'} />
      </aside>

      <FundsDialog
        open={funds.open}
        tab={funds.tab}
        onTab={(tab) => setFunds((f) => ({ ...f, open: true, tab }))}
        onClose={() => setFunds((f) => ({ ...f, open: false }))}
        address={account.address}
        book={book}
        suggestion={funds.suggestion}
      />
    </div>
  );
}
