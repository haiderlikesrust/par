'use client';

import { useOrderStream, usePositionClose } from '@orderly.network/hooks';
import { OrderStatus, OrderType, type API } from '@orderly.network/types';
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { coinOf } from '@app/shared';
import type { CardData } from '@/components/share/card';
import { PnlCardDialog } from '@/components/share/PnlCardDialog';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { ShareIcon, TradeIcon } from '@/components/ui/icons';
import { Empty, Hint, Tabs } from '@/components/ui/primitives';
import { cx, fmtDate, fmtPct, fmtPx, fmtSize, fmtUsd, toneOf } from '@/lib/format';
import { pct, type Rules } from '@/lib/rules';
import type { AccountStage } from '@/lib/venue/account';
import { explainError } from '@/lib/venue/errors';
import type { MarginAlarm } from '@/lib/venue/margin';
import { useRulesOf } from '@/lib/venue/markets';
import type { AccountRisk, LivePosition } from '@/lib/venue/risk';
import { TpSlDialog } from './TpSlDialog';

type Tab = 'positions' | 'orders' | 'history';

/**
 * The lists are soft tables: quiet headings, no rules, and a row that is
 * washed with a rounded fill under the pointer. The table keeps its separate
 * borders (at no spacing) so the first and last cell of a row can round.
 */
const TABLE = 'w-full border-separate border-spacing-0';
const HEAD = 'sticky top-0 z-10 bg-paper-850';
const TH = 'px-3 pt-1 pb-2 text-left text-[12px] font-medium whitespace-nowrap text-ink-500';
const TR = 'group';
const TD =
  'num px-3 py-2.5 whitespace-nowrap text-[12.5px] text-ink-200 transition-colors group-hover:bg-paper-750/60 first:rounded-l-[14px] last:rounded-r-[14px]';

/** A position is long or short. An order is a buy or a sell: a sell may only be closing a long. */
function SideTag({ up, kind = 'position' }: { up: boolean; kind?: 'position' | 'order' }) {
  return (
    <span
      className={cx(
        'inline-flex h-5 items-center rounded-full px-2 text-[11px] font-medium',
        up ? 'bg-up-900 text-up' : 'bg-down-900 text-down',
      )}
    >
      {kind === 'order' ? (up ? 'Buy' : 'Sell') : up ? 'Long' : 'Short'}
    </span>
  );
}

/** Closes the whole position at market. Two clicks, so a slip of the hand does not close a trade. */
function CloseButton({ p }: { p: LivePosition }) {
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { submit, isMutating } = usePositionClose({
    position: p.raw,
    order: { type: OrderType.MARKET, quantity: String(Math.abs(p.qty)), price: '' },
  });

  useEffect(() => {
    if (!armed) return;
    const id = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(id);
  }, [armed]);

  const go = async () => {
    if (!armed) {
      setError(null);
      setArmed(true);
      return;
    }
    try {
      await submit();
    } catch (e) {
      setError(explainError(e, 'Could not close.'));
    } finally {
      setArmed(false);
    }
  };

  return (
    <span className="inline-flex items-center gap-2">
      {error && (
        <span className="max-w-40 truncate text-[11px] text-down" title={error}>
          {error}
        </span>
      )}
      <button
        onClick={() => void go()}
        disabled={isMutating}
        className={cx(
          ROW_BUTTON,
          'disabled:opacity-50',
          armed ? 'bg-down text-down-ink' : 'bg-paper-750 text-ink-300 hover:bg-down-900 hover:text-down',
        )}
      >
        {isMutating ? 'Closing…' : armed ? 'Confirm' : 'Close'}
      </button>
    </span>
  );
}

/** The figures a result card shows, as they stand at this instant: the card does not move after it is made. */
function cardOf(p: LivePosition): CardData {
  return {
    market: `${p.coin}-PERP`,
    side: p.qty > 0 ? 'long' : 'short',
    leverage: p.leverage || null,
    roePct: p.roi * 100,
    pnlUsd: p.unrealizedPnl,
    entryPx: p.entryPx,
    lastPx: p.markPx,
    pxDecimals: p.rules?.pxDecimals,
    closed: false,
    at: Date.now(),
  };
}

const keyOf = (p: LivePosition): string => `${p.symbol}:${p.margin}`;

/** The small buttons at the end of a position's row: soft pills. */
const ROW_BUTTON = 'inline-flex h-7 items-center rounded-full px-3 text-[12px] font-medium whitespace-nowrap transition-colors';
const ROW_BUTTON_IDLE = 'bg-paper-750 text-ink-300 hover:bg-paper-700 hover:text-ink-100';

function Positions({
  risk,
  book,
  covered,
  alarm,
  onAddMargin,
}: {
  risk: AccountRisk;
  book: Rules;
  covered: boolean;
  alarm: MarginAlarm;
  onAddMargin: () => void;
}) {
  const [card, setCard] = useState<CardData | null>(null);
  // Kept by name, not as a copy: the dialog shows the position as it is now, and closes if it is gone.
  const [tpslKey, setTpslKey] = useState<string | null>(null);
  const tpslOf = tpslKey ? (risk.positions.find((p) => keyOf(p) === tpslKey) ?? null) : null;

  return (
    <>
      <table className={TABLE}>
        <thead className={HEAD}>
          <tr>
            <th className={TH}>Market</th>
            <th className={cx(TH, 'text-right')}>Size</th>
            <th className={cx(TH, 'text-right')}>Value</th>
            <th className={cx(TH, 'text-right')}>Entry</th>
            <th className={cx(TH, 'text-right')}>Mark</th>
            <th className={cx(TH, 'text-right')}>Liq. price</th>
            <th className={cx(TH, 'text-right')}>
              <span className="inline-flex items-center gap-1.5">
                Lift line
                <Hint>
                  The price at which the account is {pct(book.cfg.triggerBufferPct)} from liquidation, or closer at a
                  very high leverage setting. For a covered wallet, that is where the pool tries to add margin. Where no
                  rescue can reach, a position is refund only.
                </Hint>
              </span>
            </th>
            <th className={cx(TH, 'text-right')}>
              <span className="inline-flex items-center gap-1.5">
                TP / SL
                <Hint>
                  A take-profit and a stop-loss for the whole position. They rest at Orderly and close the position at
                  market when the mark price reaches them, with this page open or not.
                </Hint>
              </span>
            </th>
            <th className={cx(TH, 'text-right')}>PnL</th>
            <th className={TH} />
          </tr>
        </thead>
        <tbody>
          {risk.positions.map((p) => {
            const long = p.qty > 0;
            const dp = p.rules?.pxDecimals;
            const refundOnly = p.margin === 'isolated' || risk.canRescue === false;
            const tp = p.raw.full_tp_sl?.tp_trigger_price;
            const sl = p.raw.full_tp_sl?.sl_trigger_price;
            return (
              <tr key={keyOf(p)} className={TR}>
                <td className={cx(TD, 'font-sans')}>
                  <Link href={`/trade/${encodeURIComponent(p.coin)}`} className="flex items-center gap-2 hover:text-ink-100">
                    <CoinLogo coin={p.coin} size={18} />
                    <span className="font-medium text-ink-100">{p.coin}</span>
                    <SideTag up={long} />
                    <span className="num text-[11px] text-ink-500">
                      {p.leverage}× {p.margin === 'isolated' ? 'iso' : 'cross'}
                    </span>
                  </Link>
                </td>
                <td className={cx(TD, 'text-right')}>{fmtSize(Math.abs(p.qty), p.rules?.sizeDecimals ?? 4)}</td>
                <td className={cx(TD, 'text-right')}>{fmtUsd(p.notional)}</td>
                <td className={cx(TD, 'text-right')}>{fmtPx(p.entryPx, dp)}</td>
                <td className={cx(TD, 'text-right')}>{fmtPx(p.markPx, dp)}</td>
                <td className={cx(TD, 'text-right text-down')}>{fmtPx(p.liqPx, dp)}</td>
                <td className={cx(TD, 'text-right', refundOnly ? 'text-ink-500' : covered ? 'text-brand-400' : 'text-ink-300')}>
                  {refundOnly ? 'Refund only' : fmtPx(p.linePx, dp)}
                </td>
                <td className={cx(TD, 'text-right')}>
                  <button
                    type="button"
                    onClick={() => setTpslKey(keyOf(p))}
                    aria-haspopup="dialog"
                    aria-label={`Take profit and stop loss for ${p.coin}: ${tp ? `take profit ${fmtPx(tp, dp)}` : 'no take profit'}, ${sl ? `stop loss ${fmtPx(sl, dp)}` : 'no stop loss'}. Change`}
                    title="Set or change the take profit and stop loss"
                    className={cx(ROW_BUTTON, ROW_BUTTON_IDLE, tp || sl ? 'num' : 'font-sans')}
                  >
                    {tp || sl ? (
                      <>
                        <span className={tp ? 'text-up' : 'text-ink-500'}>{tp ? fmtPx(tp, dp) : '—'}</span>
                        <span className="mx-1 text-ink-500">/</span>
                        <span className={sl ? 'text-down' : 'text-ink-500'}>{sl ? fmtPx(sl, dp) : '—'}</span>
                      </>
                    ) : (
                      'Set'
                    )}
                  </button>
                </td>
                <td className={cx(TD, 'text-right', toneOf(p.unrealizedPnl))}>
                  {fmtUsd(p.unrealizedPnl, { sign: true })}
                  <span className="ml-1.5 text-[11px] opacity-80">{fmtPct(p.roi * 100, 1, true)}</span>
                </td>
                <td className={cx(TD, 'text-right')}>
                  <span className="inline-flex items-center gap-2">
                    {/* Cross only: a deposit stands behind every cross position, and reaches no isolated one. */}
                    {p.margin === 'cross' && (
                      <button
                        type="button"
                        onClick={onAddMargin}
                        aria-haspopup="dialog"
                        title={
                          alarm === 'calm'
                            ? 'Deposit USDC to put more margin behind your cross positions'
                            : alarm === 'line'
                              ? 'The account is at the line where the pool steps in, or closer to liquidation. Deposit USDC to add margin yourself'
                              : `The account has less than ${pct(book.cfg.targetBufferPct)} of room before liquidation. Deposit USDC to add margin`
                        }
                        className={cx(
                          ROW_BUTTON,
                          'font-sans',
                          alarm === 'line'
                            ? 'bg-warn font-semibold text-warn-ink hover:brightness-110'
                            : alarm === 'near'
                              ? 'bg-warn-900 text-warn hover:bg-butter'
                              : ROW_BUTTON_IDLE,
                        )}
                      >
                        Add margin
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setCard(cardOf(p))}
                      aria-label={`Share this ${p.coin} trade as a picture`}
                      title="Share as a picture"
                      className="flex h-7 w-7 items-center justify-center rounded-full bg-paper-750 text-ink-300 transition-colors hover:bg-paper-700 hover:text-ink-100"
                    >
                      <ShareIcon size={13} />
                    </button>
                    <CloseButton p={p} />
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <PnlCardDialog data={card} onClose={() => setCard(null)} />
      <TpSlDialog position={tpslOf} onClose={() => setTpslKey(null)} />
    </>
  );
}

type OrderRow = API.Order & { algo_order_id?: number };

function OpenOrders({
  rows,
  loading,
  cancelOrder,
  cancelAlgoOrder,
}: {
  rows: OrderRow[];
  loading: boolean;
  cancelOrder: (orderId: number, symbol?: string) => Promise<unknown>;
  cancelAlgoOrder: (orderId: number, symbol?: string) => Promise<unknown>;
}) {
  const rulesOf = useRulesOf();
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (rows.length === 0) {
    return <Empty title={loading ? 'Loading orders…' : 'No open orders'} className="!py-6" />;
  }

  const cancel = async (o: OrderRow) => {
    const id = o.algo_order_id ?? o.order_id;
    setBusy(id);
    setError(null);
    try {
      if (o.algo_order_id != null) await cancelAlgoOrder(o.algo_order_id, o.symbol);
      else await cancelOrder(o.order_id, o.symbol);
    } catch (e) {
      setError(explainError(e, 'Could not cancel that order.'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {error && (
        <p className="px-3 pt-1 pb-2 text-[12.5px] text-down" role="alert">
          {error}
        </p>
      )}
      <table className={TABLE}>
        <thead className={HEAD}>
          <tr>
            <th className={TH}>Market</th>
            <th className={TH}>Type</th>
            <th className={cx(TH, 'text-right')}>Price</th>
            <th className={cx(TH, 'text-right')}>Size</th>
            <th className={cx(TH, 'text-right')}>Filled</th>
            <th className={TH}>Placed</th>
            <th className={TH} />
          </tr>
        </thead>
        <tbody>
          {rows.map((o) => {
            const id = o.algo_order_id ?? o.order_id;
            const r = rulesOf(o.symbol);
            const coin = coinOf(o.symbol);
            return (
              <tr key={id} className={TR}>
                <td className={cx(TD, 'font-sans')}>
                  <span className="flex items-center gap-2">
                    <CoinLogo coin={coin} size={18} />
                    <span className="font-medium text-ink-100">{coin}</span>
                    <SideTag up={o.side === 'BUY'} kind="order" />
                  </span>
                </td>
                <td className={cx(TD, 'font-sans text-ink-400')}>
                  {String(o.type).replace(/_/g, ' ').toLowerCase()}
                  {o.reduce_only ? ' · reduce only' : ''}
                </td>
                <td className={cx(TD, 'text-right')}>
                  {o.price != null ? fmtPx(o.price, r?.pxDecimals) : o.trigger_price ? `@ ${fmtPx(o.trigger_price, r?.pxDecimals)}` : 'Market'}
                </td>
                <td className={cx(TD, 'text-right')}>{fmtSize(o.quantity, r?.sizeDecimals ?? 4)}</td>
                <td className={cx(TD, 'text-right text-ink-400')}>
                  {fmtSize(o.total_executed_quantity ?? 0, r?.sizeDecimals ?? 4)}
                </td>
                <td className={cx(TD, 'text-ink-400')}>{fmtDate(o.created_time)}</td>
                <td className={cx(TD, 'text-right')}>
                  <button
                    onClick={() => void cancel(o)}
                    disabled={busy === id}
                    className={cx(ROW_BUTTON, ROW_BUTTON_IDLE, 'disabled:opacity-50')}
                  >
                    {busy === id ? 'Cancelling…' : 'Cancel'}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function History() {
  const rulesOf = useRulesOf();
  const [orders, { isLoading }] = useOrderStream({ status: OrderStatus.FILLED, size: 40 });
  const rows = (orders ?? []) as API.Order[];

  if (rows.length === 0) {
    return <Empty title={isLoading ? 'Loading history…' : 'No filled orders yet'} className="!py-6" />;
  }

  return (
    <table className={TABLE}>
      <thead className={HEAD}>
        <tr>
          <th className={TH}>Time</th>
          <th className={TH}>Market</th>
          <th className={cx(TH, 'text-right')}>Price</th>
          <th className={cx(TH, 'text-right')}>Size</th>
          <th className={cx(TH, 'text-right')}>Fee</th>
          <th className={cx(TH, 'text-right')}>Realised PnL</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((o) => {
          const r = rulesOf(o.symbol);
          const coin = coinOf(o.symbol);
          const pnl = o.realized_pnl ?? 0;
          return (
            <tr key={o.order_id} className={TR}>
              <td className={cx(TD, 'text-ink-400')}>{fmtDate(o.updated_time || o.created_time)}</td>
              <td className={cx(TD, 'font-sans')}>
                <span className="flex items-center gap-2">
                  <CoinLogo coin={coin} size={18} />
                  <span className="font-medium text-ink-100">{coin}</span>
                  <SideTag up={o.side === 'BUY'} kind="order" />
                </span>
              </td>
              <td className={cx(TD, 'text-right')}>{fmtPx(o.average_executed_price, r?.pxDecimals)}</td>
              <td className={cx(TD, 'text-right')}>{fmtSize(o.total_executed_quantity, r?.sizeDecimals ?? 4)}</td>
              <td className={cx(TD, 'text-right text-ink-400')}>{fmtUsd(o.total_fee, { decimals: 4 })}</td>
              <td className={cx(TD, 'text-right', toneOf(pnl, 2, 'text-ink-400'))}>
                {pnl ? fmtUsd(pnl, { sign: true }) : '—'}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Positions, resting orders and fills, under the chart. */
export function PositionsPanel({
  stage,
  risk,
  book,
  covered,
  alarm,
  onAddMargin,
}: {
  stage: AccountStage;
  risk: AccountRisk;
  book: Rules;
  /** Whether the keeper says this wallet is covered now. */
  covered: boolean;
  /** How close the cross account is to the point where the pool would act: it colours "Add margin". */
  alarm: MarginAlarm;
  /** Opens the deposit, with the amount that restores the account's room typed in when it is short. */
  onAddMargin: () => void;
}) {
  const [tab, setTab] = useState<Tab>('positions');
  const ready = stage === 'ready';
  // Read here, not in the tab, so the tab can show how many orders are resting before it is opened.
  const [openOrders, orderActions] = useOrderStream({ status: OrderStatus.INCOMPLETE });
  const orderRows = ready ? ((openOrders ?? []) as OrderRow[]) : [];

  let body: ReactNode;
  if (!ready) {
    body = (
      <Empty
        icon={<TradeIcon size={20} />}
        title={stage === 'no-wallet' ? 'Connect a wallet to see your positions' : 'Enable trading to see your positions'}
        className="!py-5"
      >
        Positions, open orders and fills for this wallet appear here.
      </Empty>
    );
  } else if (tab === 'positions') {
    body =
      risk.positions.length === 0 ? (
        <Empty icon={<TradeIcon size={20} />} title={risk.loading ? 'Loading positions…' : 'No open positions'} className="!py-5" />
      ) : (
        <Positions risk={risk} book={book} covered={covered} alarm={alarm} onAddMargin={onAddMargin} />
      );
  } else if (tab === 'orders') {
    body = (
      <OpenOrders
        rows={orderRows}
        loading={orderActions.isLoading}
        cancelOrder={orderActions.cancelOrder}
        cancelAlgoOrder={orderActions.cancelAlgoOrder}
      />
    );
  } else {
    body = <History />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-3 px-3 pt-3 pb-2">
        <Tabs
          value={tab}
          onChange={setTab}
          className="no-scrollbar min-w-0 overflow-x-auto whitespace-nowrap"
          tabs={[
            { id: 'positions', label: 'Positions', count: ready ? risk.positions.length : 0 },
            { id: 'orders', label: 'Open orders', count: orderRows.length },
            { id: 'history', label: 'History' },
          ]}
        />
        {ready && risk.positions.length > 0 && (
          <span className="num inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-paper-750 px-3 text-[12.5px] whitespace-nowrap text-ink-500">
            {/* The word is dropped where the tabs need the room; the number speaks for itself. */}
            <span className="max-sm:hidden">Unrealised</span>
            <span className={cx('font-semibold', toneOf(risk.unrealizedPnl, 2, 'text-ink-200'))}>
              {fmtUsd(risk.unrealizedPnl, { sign: true })}
            </span>
          </span>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">{body}</div>
    </div>
  );
}
