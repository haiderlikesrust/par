'use client';

import Link from 'next/link';
import { useCallback, useMemo, useState } from 'react';
import { CoverCard } from '@/components/rescue/CoverCard';
import { buttonClass } from '@/components/ui/Button';
import { Empty, Skeleton } from '@/components/ui/primitives';
import { Tile } from '@/components/ui/tiles';
import { OrderlyProviders } from '@/components/venue/OrderlyProviders';
import { DEFAULT_COIN } from '@/lib/env';
import { cx, fmtUsd } from '@/lib/format';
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
 * The trading screen, as soft tiles resting on the page.
 *
 * On a wide screen it is exactly one window tall under the top bar: a slim
 * strip of market chips across the top, the chart and the book under it,
 * positions under those, and down the right the order form, then the balance
 * and its cover. The side columns are narrower where the window is, so the
 * chart keeps the room.
 *
 * On a narrow screen the same pieces stack in the order a trader reaches for
 * them: the market, the chart, the order form, positions, the book, and the
 * balance and cover last. The right-hand column steps aside there
 * (`display: contents`), so its pieces can take their own places in the stack.
 */
const FRAME = cx(
  'flex flex-col gap-3 px-3 pt-2 pb-4 sm:px-4',
  'lg:grid lg:h-[calc(100dvh-3.75rem)] lg:min-h-[640px] lg:pt-1 lg:pb-4',
  'lg:grid-cols-[minmax(0,1fr)_212px_284px] xl:grid-cols-[minmax(0,1fr)_244px_316px] 2xl:grid-cols-[minmax(0,1fr)_276px_348px]',
  'lg:grid-rows-[auto_minmax(0,1fr)_15.5rem] 2xl:grid-rows-[auto_minmax(0,1fr)_17.5rem]',
);

/** Where each piece sits: its place in the phone's stack, and its cell on a wide screen. */
const AREA = {
  strip: 'order-1 shrink-0 lg:order-none lg:col-span-3 lg:col-start-1 lg:row-start-1',
  chart:
    'order-2 h-[54vh] max-h-[560px] min-h-[320px] shrink-0 lg:order-none lg:col-start-1 lg:row-start-2 lg:h-auto lg:max-h-none lg:min-h-0',
  side: 'contents lg:col-start-3 lg:row-span-2 lg:row-start-2 lg:flex lg:min-h-0 lg:flex-col lg:gap-3 lg:overflow-y-auto',
  form: 'order-3 shrink-0 lg:order-none',
  positions: 'order-4 min-h-[250px] shrink-0 lg:order-none lg:col-span-2 lg:col-start-1 lg:row-start-3 lg:min-h-0',
  book: 'order-5 h-[460px] shrink-0 lg:order-none lg:col-start-2 lg:row-start-2 lg:h-auto lg:min-h-0',
  account: 'order-6 grid shrink-0 gap-3 sm:grid-cols-2 lg:order-none lg:grid-cols-1',
} as const;

/** The same tiles with nothing in them, shown until the page is live and the market is known. */
export function TerminalSkeleton() {
  return (
    <div className={FRAME} aria-busy="true" aria-label="Loading the trading screen">
      <div className={cx(AREA.strip, 'flex items-center gap-2 overflow-hidden')}>
        <Skeleton className="h-11 w-36 shrink-0 rounded-full" />
        <Skeleton className="h-7 w-28 shrink-0" />
        <Skeleton className="h-9 w-28 shrink-0 rounded-full" />
        <Skeleton className="hidden h-9 w-28 shrink-0 rounded-full sm:block" />
        <Skeleton className="hidden h-9 w-32 shrink-0 rounded-full sm:block" />
        <Skeleton className="hidden h-9 w-40 shrink-0 rounded-full xl:block" />
      </div>

      <Tile pad="none" className={cx(AREA.chart, 'flex flex-col gap-3 p-3')}>
        <div className="flex items-center gap-2">
          <Skeleton className="h-8 w-52 rounded-full" />
          <Skeleton className="h-8 w-20 rounded-full" />
        </div>
        <Skeleton className="w-full flex-1 rounded-[16px]" />
      </Tile>

      <div className={AREA.side}>
        <Tile pad="sm" className={cx(AREA.form, 'space-y-3')}>
          <div className="flex items-center justify-between">
            <Skeleton className="h-8 w-28 rounded-full" />
            <Skeleton className="h-4 w-20" />
          </div>
          <Skeleton className="h-12 w-full rounded-full" />
          <Skeleton className="h-10 w-full rounded-full" />
          <Skeleton className="h-12 w-full rounded-[14px]" />
          <Skeleton className="h-8 w-full rounded-full" />
          <Skeleton className="h-20 w-full rounded-[16px]" />
          <Skeleton className="h-12 w-full rounded-full" />
        </Tile>
        <div className={AREA.account}>
          <Tile pad="sm" className="space-y-3">
            <Skeleton className="h-7 w-36 rounded-full" />
            <Skeleton className="h-7 w-28" />
            <Skeleton className="h-9 w-full rounded-full" />
          </Tile>
        </div>
      </div>

      <Tile pad="sm" className={cx(AREA.positions, 'space-y-3')}>
        <Skeleton className="h-8 w-64 rounded-full" />
        <Skeleton className="h-10 w-full rounded-[14px]" />
        <Skeleton className="h-10 w-full rounded-[14px]" />
      </Tile>

      <Tile pad="sm" className={cx(AREA.book, 'flex flex-col gap-2')}>
        <Skeleton className="h-7 w-32 rounded-full" />
        <Skeleton className="w-full flex-1 rounded-[14px]" />
        <Skeleton className="h-9 w-full rounded-[12px]" />
        <Skeleton className="w-full flex-1 rounded-[14px]" />
      </Tile>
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
const LINE = { entry: '#7f796e', liquidation: '#cf3b54', lift: '#5b5bd6', quiet: '#a39d92' };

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

  // The book and the tape are stacked where their column is tall enough for both, and share one tile where it is not.
  const tall = useMediaQuery('(min-width: 1024px) and (min-height: 940px)');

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
          title: covered ? 'Lift line' : 'Rescue point',
          color: covered ? LINE.lift : LINE.quiet,
          dashed: true,
        });
      }
    }
    return out;
  }, [ready, risk.positions, risk.canRescue, symbol, covered]);

  return (
    <div className={FRAME}>
      <div className={AREA.strip}>
        <MarketBar symbol={symbol} rules={rules} />
      </div>

      {/* The biggest tile on the screen. */}
      <Tile pad="none" className={cx(AREA.chart, 'overflow-hidden')}>
        <Chart symbol={symbol} precision={rules.pxDecimals} lines={lines} />
      </Tile>

      <aside className={AREA.side}>
        <OrderForm
          className={AREA.form}
          symbol={symbol}
          rules={rules}
          book={book}
          account={account}
          cover={cover}
          positions={ready ? risk.positions : NO_POSITIONS}
          prefill={prefill}
          onDeposit={() => openFunds('deposit')}
        />
        <div className={AREA.account}>
          <AccountCard account={account} risk={risk} onFunds={openFunds} />
          <CoverCard
            address={account.address}
            risk={ready ? risk : undefined}
            cover={cover}
            coverError={coverQuery.isError}
            book={book}
          />
        </div>
      </aside>

      {/* Before the book on a phone: your own position matters more than the book. */}
      <Tile pad="none" className={cx(AREA.positions, 'overflow-hidden')}>
        <PositionsPanel stage={account.stage} risk={risk} book={book} covered={covered} alarm={alarm} onAddMargin={addMargin} />
      </Tile>

      <Tile as="aside" pad="none" className={cx(AREA.book, 'overflow-hidden')}>
        <BookAndTrades symbol={symbol} rules={rules} onPickPrice={pickPrice} layout={tall ? 'stacked' : 'tabs'} />
      </Tile>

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
