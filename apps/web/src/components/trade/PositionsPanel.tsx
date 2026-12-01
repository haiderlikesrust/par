'use client';

import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import type { HlPosition } from '@parry/shared';
import { Empty, Tabs } from '@/components/ui/primitives';
import { cx, fmtDate, fmtPct, fmtPx, fmtSize, fmtUsd } from '@/lib/format';
import { useFills, useOpenOrders, type AccountRisk, type OpenOrder } from '@/lib/hl/account';
import { explainError } from '@/lib/hl/agent';
import { n } from '@/lib/hl/client';
import { findMarket, type Market } from '@/lib/hl/markets';
import { cancelOrder, placeOrder } from '@/lib/hl/trade';
import type { TradingSession } from '@/lib/hl/useAgent';

type Tab = 'positions' | 'orders' | 'fills';

const th = 'eyebrow px-3 py-2 text-[10px] font-normal whitespace-nowrap';
const td = 'num px-3 py-2 text-[12px] whitespace-nowrap';

export function PositionsPanel({
  address,
  risk,
  markets,
  mids,
  session,
  readOnly,
  shielded,
  triggerBufferPct,
}: {
  address: string | undefined;
  risk: AccountRisk | undefined;
  markets: Market[] | undefined;
  mids: Record<string, number>;
  session: TradingSession;
  readOnly: boolean;
  shielded: boolean;
  triggerBufferPct: number;
}) {
  const [tab, setTab] = useState<Tab>('positions');
  const orders = useOpenOrders(address);
  const fills = useFills(address, tab === 'fills');
  const positions = risk ? [...risk.view.crossPositions, ...risk.view.isolatedPositions] : [];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center border-b border-ink-700 px-2">
        <Tabs
          size="sm"
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'positions', label: 'Positions', count: positions.length },
            { id: 'orders', label: 'Open orders', count: orders.data?.length },
            { id: 'fills', label: 'Fills' },
          ]}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {!address ? (
          <Empty title="No account in view">Connect a wallet to see its positions, orders and fills.</Empty>
        ) : tab === 'positions' ? (
          <Positions
            positions={positions}
            markets={markets}
            mids={mids}
            session={session}
            readOnly={readOnly}
            shielded={shielded}
            triggerBufferPct={triggerBufferPct}
            loading={!risk}
          />
        ) : tab === 'orders' ? (
          <Orders orders={orders.data} markets={markets} session={session} readOnly={readOnly} loading={orders.isLoading} />
        ) : (
          <Fills fills={fills.data} loading={fills.isLoading} />
        )}
      </div>
    </div>
  );
}

function Positions({
  positions,
  markets,
  mids,
  session,
  readOnly,
  shielded,
  triggerBufferPct,
  loading,
}: {
  positions: HlPosition[];
  markets: Market[] | undefined;
  mids: Record<string, number>;
  session: TradingSession;
  readOnly: boolean;
  shielded: boolean;
  triggerBufferPct: number;
  loading: boolean;
}) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (loading) return <Empty title="Loading positions…" />;
  if (positions.length === 0) {
    return <Empty title="No open positions">Positions opened here or on Hyperliquid show up in a few seconds.</Empty>;
  }

  const close = async (p: HlPosition) => {
    const market = findMarket(markets, p.coin);
    if (!market) return;
    setBusy(p.coin);
    setError(null);
    try {
      const agent = session.agent ?? (await session.enable());
      if (!agent) return;
      const szi = n(p.szi);
      const out = await placeOrder(agent, {
        market,
        isBuy: szi < 0,
        size: Math.abs(szi),
        exactSize: p.szi.replace('-', ''),
        kind: 'market',
        refPx: mids[p.coin] || market.midPx,
        slippage: 0.03,
        reduceOnly: true,
        withBuilder: session.builderApproved,
      });
      if (out.status === 'error') setError(explainError(new Error(out.message)));
      void qc.invalidateQueries({ queryKey: ['hl'] });
    } catch (e) {
      setError(explainError(e));
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  };

  return (
    <>
      <table className="w-full min-w-[860px] border-collapse text-left">
        <thead className="sticky top-0 z-10 bg-ink-850">
          <tr>
            <th className={th}>Market</th>
            <th className={cx(th, 'text-right')}>Size</th>
            <th className={cx(th, 'text-right')}>Value</th>
            <th className={cx(th, 'text-right')}>Entry</th>
            <th className={cx(th, 'text-right')}>Mark</th>
            <th
              className={cx(th, 'cursor-help text-right')}
              title="Hyperliquid’s own figure. On cross margin your whole account balance backs the position, so this can be far from the entry price even at high leverage. The more free balance you hold, the further away it is."
            >
              Liq. price
            </th>
            <th className={cx(th, 'text-right')}>Parry line</th>
            <th className={cx(th, 'text-right')}>PnL (ROE)</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody>
          {positions.map((p) => {
            const szi = n(p.szi);
            const long = szi > 0;
            const pnl = n(p.unrealizedPnl);
            const liq = p.liquidationPx == null ? null : n(p.liquidationPx);
            const cross = p.leverage.type === 'cross';
            const parry = liq && cross ? liq * (1 + (long ? 1 : -1) * (triggerBufferPct / 100)) : null;
            const mark = mids[p.coin] || (szi !== 0 ? Math.abs(n(p.positionValue) / szi) : 0);
            return (
              <tr key={p.coin} className="border-t border-ink-700/70 hover:bg-ink-800/60">
                <td className={cx(td, 'font-sans')}>
                  <Link href={`/trade/${encodeURIComponent(p.coin)}`} className="font-medium text-fog-100 hover:text-lime">
                    {p.coin}
                  </Link>
                  <span className={cx('ml-2 text-[11px]', long ? 'text-up' : 'text-down')}>
                    {long ? 'Long' : 'Short'} {p.leverage.value}×
                  </span>
                  {!cross && (
                    <span className="ml-2 rounded-xs bg-warn-900 px-1.5 py-0.5 text-[10px] text-warn">Isolated</span>
                  )}
                </td>
                <td className={cx(td, 'text-right', long ? 'text-up' : 'text-down')}>{fmtSize(Math.abs(szi), 5)}</td>
                <td className={cx(td, 'text-right text-fog-200')}>{fmtUsd(n(p.positionValue))}</td>
                <td className={cx(td, 'text-right text-fog-200')}>{fmtPx(p.entryPx)}</td>
                <td className={cx(td, 'text-right text-fog-200')}>{fmtPx(mark)}</td>
                <td className={cx(td, 'text-right text-down')}>{liq ? fmtPx(liq) : '—'}</td>
                <td className={cx(td, 'text-right')}>
                  {!cross ? (
                    <span className="font-sans text-[11px] text-warn">Not shielded</span>
                  ) : parry ? (
                    <span className={shielded ? 'text-lime' : 'text-fog-500'}>≈ {fmtPx(parry)}</span>
                  ) : (
                    '—'
                  )}
                </td>
                <td className={cx(td, 'text-right', pnl >= 0 ? 'text-up' : 'text-down')}>
                  {fmtUsd(pnl, { sign: true })}{' '}
                  <span className="opacity-70">({fmtPct(n(p.returnOnEquity) * 100, 1, true)})</span>
                </td>
                <td className={cx(td, 'text-right font-sans')}>
                  {!readOnly &&
                    (confirm === p.coin ? (
                      <button
                        onClick={() => void close(p)}
                        disabled={busy === p.coin}
                        className="h-6 rounded-xs bg-down px-2 text-[11px] font-semibold text-white disabled:opacity-60"
                      >
                        {busy === p.coin ? 'Closing…' : 'Confirm close'}
                      </button>
                    ) : (
                      <button
                        onClick={() => setConfirm(p.coin)}
                        className="h-6 rounded-xs border border-ink-600 px-2 text-[11px] text-fog-200 hover:border-ink-500"
                      >
                        Close
                      </button>
                    ))}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {error && <p className="px-3 py-2 text-xs text-down" role="alert">{error}</p>}
    </>
  );
}

function Orders({
  orders,
  markets,
  session,
  readOnly,
  loading,
}: {
  orders: OpenOrder[] | undefined;
  markets: Market[] | undefined;
  session: TradingSession;
  readOnly: boolean;
  loading: boolean;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (loading) return <Empty title="Loading orders…" />;
  if (!orders || orders.length === 0) return <Empty title="No open orders" />;

  const cancel = async (o: OpenOrder) => {
    const market = findMarket(markets, o.coin);
    if (!market) return;
    setBusy(o.oid);
    setError(null);
    try {
      const agent = session.agent ?? (await session.enable());
      if (!agent) return;
      await cancelOrder(agent, market.index, o.oid);
      void qc.invalidateQueries({ queryKey: ['hl', 'orders'] });
    } catch (e) {
      setError(explainError(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <table className="w-full min-w-[640px] border-collapse text-left">
        <thead className="sticky top-0 z-10 bg-ink-850">
          <tr>
            <th className={th}>Market</th>
            <th className={th}>Type</th>
            <th className={cx(th, 'text-right')}>Price</th>
            <th className={cx(th, 'text-right')}>Size</th>
            <th className={cx(th, 'text-right')}>Filled</th>
            <th className={cx(th, 'text-right')}>Placed</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => (
            <tr key={o.oid} className="border-t border-ink-700/70 hover:bg-ink-800/60">
              <td className={cx(td, 'font-sans')}>
                <span className="font-medium text-fog-100">{o.coin}</span>
                <span className={cx('ml-2 text-[11px]', o.isBuy ? 'text-up' : 'text-down')}>{o.isBuy ? 'Buy' : 'Sell'}</span>
              </td>
              <td className={cx(td, 'font-sans text-fog-300')}>
                {o.type}
                {o.reduceOnly && <span className="ml-1.5 text-[10px] text-fog-500">reduce</span>}
              </td>
              <td className={cx(td, 'text-right text-fog-200')}>{fmtPx(o.px)}</td>
              <td className={cx(td, 'text-right text-fog-200')}>{fmtSize(o.origSz, 5)}</td>
              <td className={cx(td, 'text-right text-fog-400')}>{fmtSize(o.origSz - o.sz, 5)}</td>
              <td className={cx(td, 'text-right text-fog-500')}>{fmtDate(o.time)}</td>
              <td className={cx(td, 'text-right font-sans')}>
                {!readOnly && (
                  <button
                    onClick={() => void cancel(o)}
                    disabled={busy === o.oid}
                    className="h-6 rounded-xs border border-ink-600 px-2 text-[11px] text-fog-200 hover:border-ink-500 disabled:opacity-60"
                  >
                    {busy === o.oid ? 'Cancelling…' : 'Cancel'}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {error && <p className="px-3 py-2 text-xs text-down" role="alert">{error}</p>}
    </>
  );
}

function Fills({ fills, loading }: { fills: ReturnType<typeof useFills>['data']; loading: boolean }) {
  if (loading) return <Empty title="Loading fills…" />;
  if (!fills || fills.length === 0) return <Empty title="No fills yet" />;
  return (
    <table className="w-full min-w-[640px] border-collapse text-left">
      <thead className="sticky top-0 z-10 bg-ink-850">
        <tr>
          <th className={th}>Time</th>
          <th className={th}>Market</th>
          <th className={th}>Direction</th>
          <th className={cx(th, 'text-right')}>Price</th>
          <th className={cx(th, 'text-right')}>Size</th>
          <th className={cx(th, 'text-right')}>Closed PnL</th>
          <th className={cx(th, 'text-right')}>Fee</th>
        </tr>
      </thead>
      <tbody>
        {fills.map((f) => (
          <tr key={f.tid} className={cx('border-t border-ink-700/70', f.liquidated && 'bg-down-900/50')}>
            <td className={cx(td, 'text-fog-500')}>{fmtDate(f.time)}</td>
            <td className={cx(td, 'font-sans font-medium text-fog-100')}>{f.coin}</td>
            <td className={cx(td, 'font-sans', f.liquidated ? 'text-down' : 'text-fog-300')}>
              {f.dir}
              {f.liquidated && (
                <Link href="/queue" className="ml-2 text-[11px] text-lime hover:underline">
                  Refund queue →
                </Link>
              )}
            </td>
            <td className={cx(td, 'text-right text-fog-200')}>{fmtPx(f.px)}</td>
            <td className={cx(td, 'text-right text-fog-200')}>{fmtSize(f.sz, 5)}</td>
            <td className={cx(td, 'text-right', f.closedPnl > 0 ? 'text-up' : f.closedPnl < 0 ? 'text-down' : 'text-fog-500')}>
              {f.closedPnl === 0 ? '—' : fmtUsd(f.closedPnl, { sign: true })}
            </td>
            <td className={cx(td, 'text-right text-fog-500')}>{fmtUsd(f.fee, { decimals: 4 })}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
