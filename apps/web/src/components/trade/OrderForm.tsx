'use client';

import { useAccountInfo, useLeverageBySymbol, useMarginModeBySymbol, useOrderEntry } from '@orderly.network/hooks';
import { MarginMode, OrderSide, OrderType } from '@orderly.network/types';
import Link from 'next/link';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { BRAND, imrFor, mmrFor, rescueLeverageCap, triggerBufferOf, type WalletResponse } from '@app/shared';
import { Button } from '@/components/ui/Button';
import { ChevronDown } from '@/components/ui/icons';
import { Segmented } from '@/components/ui/primitives';
import { ConnectModal } from '@/components/wallet/ConnectButton';
import { cx, fmtPct, fmtPx, fmtSize, fmtUsd, toneOf } from '@/lib/format';
import { hintKeeper } from '@/lib/keeper';
import { pct, type Rules } from '@/lib/rules';
import type { TradingAccount } from '@/lib/venue/account';
import { explainError, firstValidationError } from '@/lib/venue/errors';
import type { MarketRules } from '@/lib/venue/markets';
import type { LivePosition } from '@/lib/venue/risk';
import { cleanAmount, pnlAt, stopPastLiquidation, triggerProblem } from '@/lib/venue/tpsl';
import { LeverageDialog } from './LeverageDialog';

type Unit = 'coin' | 'usd';

/**
 * Everything the SDK keeps about a take-profit and a stop-loss on the order being written, emptied.
 * A trigger price left on the order is what makes Orderly treat it as a bracket order, so taking the
 * two off has to leave nothing behind.
 */
const NO_TPSL = {
  tp_trigger_price: '',
  tp_pnl: '',
  tp_offset: '',
  tp_offset_percentage: '',
  tp_offset_from_mark: '',
  tp_offset_percentage_from_mark: '',
  tp_ROI: undefined,
  sl_trigger_price: '',
  sl_pnl: '',
  sl_offset: '',
  sl_offset_percentage: '',
  sl_offset_from_mark: '',
  sl_offset_percentage_from_mark: '',
  sl_ROI: undefined,
} as const;

/** Rounds a size down to the market's step, so "Max" never asks for more than there is. */
function floorToStep(value: number, step: number, decimals: number): string {
  if (!(value > 0) || !(step > 0)) return '';
  const steps = Math.floor(value / step + 1e-9);
  return (steps * step).toFixed(decimals);
}

function Field({
  label,
  suffix,
  children,
  aside,
}: {
  label: string;
  suffix: ReactNode;
  children: ReactNode;
  aside?: ReactNode;
}) {
  // Not a <label>: the box also holds a button, and a label would hand its click to the input. The input names itself.
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="eyebrow !text-[9.5px]">{label}</span>
        {aside}
      </div>
      <div className="flex h-10 items-center rounded-sm border border-deep-600 bg-deep-900 pr-1 pl-3 transition-colors focus-within:border-signal">
        {children}
        {suffix}
      </div>
    </div>
  );
}

function Line({ label, children, tone }: { label: ReactNode; children: ReactNode; tone?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <span className="text-chalk-500">{label}</span>
      <span className={cx('num', tone ?? 'text-chalk-200')}>{children}</span>
    </div>
  );
}

const INPUT = 'num min-w-0 flex-1 bg-transparent text-[15px] text-chalk-100 placeholder:text-chalk-500 focus:outline-none';

export function OrderForm({
  symbol,
  rules,
  book,
  account,
  cover,
  positions,
  prefill,
  onDeposit,
}: {
  symbol: string;
  rules: MarketRules;
  /** The pool's rules: where rescues start and where they stop. */
  book: Rules;
  account: TradingAccount;
  /** The account's open positions: an order adds to, or takes from, the one in this market. */
  positions: LivePosition[];
  /** What the keeper says about this wallet's cover, when it has answered. */
  cover: WalletResponse | undefined;
  /** A price picked in the order book. `n` changes on every pick, so the same price can be picked twice. */
  prefill: { price: number; n: number } | null;
  onDeposit: () => void;
}) {
  const ready = account.stage === 'ready';
  const { marginMode } = useMarginModeBySymbol(symbol);
  const mode = marginMode === MarginMode.ISOLATED ? 'isolated' : 'cross';
  const leverage = useLeverageBySymbol(symbol, marginMode);
  const { data: info } = useAccountInfo();

  const entry = useOrderEntry(symbol, {
    initialOrder: { side: OrderSide.BUY, order_type: OrderType.MARKET, margin_mode: marginMode },
  });
  const { formattedOrder: order, setValue, setValues } = entry;
  const side = order.side === OrderSide.SELL ? 'sell' : 'buy';
  const isLimit = order.order_type === OrderType.LIMIT;

  const [unit, setUnit] = useState<Unit>('coin');
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [leverageOpen, setLeverageOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);

  // The take-profit and stop-loss as typed. They belong to one market: on another, the SDK starts a new
  // order, and these start again with it.
  const [exits, setExits] = useState({ symbol, open: false, tp: '', sl: '' });
  if (exits.symbol !== symbol) setExits({ symbol, open: false, tp: '', sl: '' });
  const exitsId = useId();

  // The order carries its margin mode; keep it in step with the account's setting for this market.
  useEffect(() => {
    setValue('margin_mode', marginMode);
  }, [marginMode, setValue]);

  // A price clicked in the book becomes a limit order at that price.
  useEffect(() => {
    if (!prefill) return;
    setValues({ order_type: OrderType.LIMIT, order_price: prefill.price.toFixed(rules.pxDecimals) });
  }, [prefill, setValues, rules.pxDecimals]);

  useEffect(() => {
    if (!sent) return;
    const id = setTimeout(() => setSent(null), 4000);
    return () => clearTimeout(id);
  }, [sent]);

  const mark = entry.markPrice ?? 0;
  const price = isLimit ? Number(order.order_price) || 0 : mark;
  const qty = Number(order.order_quantity) || 0;
  const value = Number(order.total) || qty * price;
  const lev = leverage ?? entry.symbolLeverage;
  const marginNeeded = lev && value > 0 ? value * imrFor(rules, value, lev) : null;
  const feeBps = isLimit ? info?.futures_maker_fee_rate : info?.futures_taker_fee_rate;
  const fee = feeBps != null && value > 0 ? (value * feeBps) / 1e4 : null;

  // What the position in this market would be worth with this order filled. Orderly asks more margin of a
  // very large position, and that lowers the leverage setting a rescue reaches.
  const held = positions.find((p) => p.symbol === symbol && p.margin === mode);
  const heldSigned = held ? Math.sign(held.qty) * held.notional : 0;
  const size = Math.abs(heldSigned + (side === 'buy' ? value : -value));
  const cap = rescueLeverageCap(rules, book.cfg.minRestoredBufferPct / 100, size);
  const holder = cover?.status === 'covered';
  const rescuable = mode === 'cross' && lev != null && lev <= cap;
  // Where the pool steps in for this position, and the most a top-up could put back, as shares of its size.
  const restorable = lev != null ? Math.max(0, imrFor(rules, size, lev) - mmrFor(rules, size)) : 0;
  const lineAt = triggerBufferOf(restorable, book.cfg);
  const lineNear = lineAt < book.cfg.triggerBufferPct / 100;

  const setSize = (raw: string) => {
    setError(null);
    if (unit === 'coin') setValue('order_quantity', cleanAmount(raw, rules.sizeDecimals));
    else setValue('total', cleanAmount(raw, 2));
  };

  const setShare = (share: number) => {
    setError(null);
    setValue('order_quantity', floorToStep(entry.maxQty * share, rules.sizeTick, rules.sizeDecimals));
  };

  const setExit = (leg: 'tp' | 'sl', raw: string) => {
    const v = cleanAmount(raw, rules.pxDecimals);
    setError(null);
    setExits((x) => ({ ...x, [leg]: v }));
    setValue(`${leg}_trigger_price`, v);
  };

  /** Takes both off the order, and off the screen. */
  const dropExits = (open = false) => {
    setExits({ symbol, open, tp: '', sl: '' });
    entry.setValuesRaw(NO_TPSL);
  };

  // An order that only reduces opens nothing for a take-profit or a stop-loss to close.
  const exitsOn = exits.open && !order.reduce_only;
  const tpPx = exitsOn ? Number(exits.tp) || 0 : 0;
  const slPx = exitsOn ? Number(exits.sl) || 0 : 0;
  const tpPnl = tpPx > 0 ? pnlAt(side === 'buy', price, tpPx, qty) : null;
  const slPnl = slPx > 0 ? pnlAt(side === 'buy', price, slPx, qty) : null;
  const stopTooFar = slPx > 0 && stopPastLiquidation(side === 'buy', slPx, entry.estLiqPrice);
  // Said while it is typed, in our words. Orderly's own check still decides when the order is placed.
  const exitHint =
    (tpPx > 0 ? triggerProblem('tp', side === 'buy', price, tpPx) : null) ??
    (slPx > 0 ? triggerProblem('sl', side === 'buy', price, slPx) : null);

  const place = async () => {
    setError(null);
    setSent(null);
    setPlacing(true);
    try {
      try {
        await entry.helper.validate();
      } catch (problems) {
        setError(firstValidationError(problems) ?? 'Check the price and size.');
        return;
      }
      const res = await entry.submit({ resetOnSuccess: false });
      if (res?.success) {
        const withExits = tpPx > 0 || slPx > 0;
        setValues({ order_quantity: '', total: '' });
        if (exits.tp || exits.sl) dropExits(exits.open);
        setSent(
          `${isLimit ? 'Limit order placed' : 'Market order sent'}${withExits ? `, with its ${tpPx > 0 && slPx > 0 ? 'take profit and stop loss' : tpPx > 0 ? 'take profit' : 'stop loss'}` : ''}.`,
        );
        // The keeper watches holders on a timer; a nudge gets a new position seen sooner.
        if (account.address) hintKeeper(account.address);
      } else {
        const message = (res as { message?: string } | undefined)?.message;
        setError(message || 'Orderly did not accept the order.');
      }
    } catch (e) {
      setError(explainError(e, 'The order could not be placed.'));
    } finally {
      setPlacing(false);
    }
  };

  let action: ReactNode;
  if (account.stage === 'no-wallet') {
    action = (
      <Button variant="primary" size="lg" block onClick={() => setConnectOpen(true)}>
        Connect wallet
      </Button>
    );
  } else if (account.stage === 'checking') {
    action = (
      <Button variant="secondary" size="lg" block disabled loading={!account.slow}>
        {account.slow ? 'Orderly is not answering. Reload to retry.' : 'Checking your account'}
      </Button>
    );
  } else if (!ready) {
    action = (
      <>
        <Button variant="primary" size="lg" block loading={account.enabling} onClick={() => void account.enable()}>
          Enable trading
        </Button>
        <p className="mt-2.5 text-xs leading-relaxed text-chalk-500">
          {account.stage === 'no-account' ? 'Two signatures' : 'One signature'} in your wallet. No transaction and no
          fee. {account.stage === 'no-account' ? 'They open your Orderly account and create' : 'It creates'} a trading
          key kept in this browser: it can place and cancel orders, and cannot withdraw.
        </p>
      </>
    );
  } else if (entry.freeCollateral <= 0 && entry.maxQty <= 0 && !order.reduce_only) {
    action = (
      <Button variant="primary" size="lg" block onClick={onDeposit}>
        Deposit USDC to trade
      </Button>
    );
  } else {
    action = (
      <Button
        variant={side === 'buy' ? 'long' : 'short'}
        size="lg"
        block
        loading={placing || entry.isMutating}
        disabled={!(qty > 0)}
        onClick={() => void place()}
      >
        {side === 'buy' ? 'Buy / Long' : 'Sell / Short'} {rules.coin}
      </Button>
    );
  }

  return (
    <section aria-label="Place an order" className="p-3.5">
      <div className="flex items-center justify-between">
        <button
          onClick={() => setLeverageOpen(true)}
          aria-haspopup="dialog"
          aria-label={`Margin mode and leverage: ${mode}${lev ? `, ${lev}×` : ''}. Change`}
          className="group inline-flex h-8 items-center gap-2 rounded-sm border border-deep-600 bg-deep-800 pr-2 pl-2.5 text-[12px] transition-colors hover:border-deep-500"
        >
          <span className="font-medium text-chalk-300 capitalize">{mode}</span>
          <span className="h-3 w-px bg-deep-600" />
          <span className="num text-chalk-100">{lev ? `${lev}×` : `to ${rules.maxLeverage}×`}</span>
          <ChevronDown size={13} className="text-chalk-500 group-hover:text-chalk-200" />
        </button>
        <span className="text-right text-[11px] leading-tight text-chalk-500">
          Available
          <span className="num ml-1.5 text-chalk-200">{ready ? fmtUsd(entry.freeCollateral) : '—'}</span>
        </span>
      </div>

      <Segmented
        className="mt-3"
        value={side}
        onChange={(s) => {
          setError(null);
          setValue('side', s === 'buy' ? OrderSide.BUY : OrderSide.SELL);
        }}
        options={[
          { id: 'buy', label: 'Buy / Long', tone: 'up' },
          { id: 'sell', label: 'Sell / Short', tone: 'down' },
        ]}
      />

      <div className="mt-3 flex items-center gap-1 border-b border-deep-700">
        {(
          [
            { id: OrderType.MARKET, label: 'Market' },
            { id: OrderType.LIMIT, label: 'Limit' },
          ] as const
        ).map((t) => {
          const active = order.order_type === t.id;
          return (
            <button
              key={t.id}
              aria-pressed={active}
              onClick={() => {
                setError(null);
                if (t.id === OrderType.MARKET) setValues({ order_type: t.id, order_price: '' });
                else setValues({ order_type: t.id, order_price: mark ? mark.toFixed(rules.pxDecimals) : '' });
              }}
              className={cx(
                '-mb-px h-8 border-b-2 px-2.5 text-[13px] font-medium transition-colors',
                active ? 'border-signal text-chalk-100' : 'border-transparent text-chalk-500 hover:text-chalk-200',
              )}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <div className="mt-3 space-y-3">
        {isLimit && (
          <Field
            label="Price"
            suffix={
              <button
                type="button"
                onClick={() => mark && setValue('order_price', mark.toFixed(rules.pxDecimals))}
                className="h-8 rounded-xs px-2 text-xs text-chalk-400 hover:bg-deep-750 hover:text-chalk-100"
              >
                Mark
              </button>
            }
          >
            <input
              inputMode="decimal"
              autoComplete="off"
              aria-label="Limit price in USDC"
              placeholder="0"
              value={order.order_price ?? ''}
              onChange={(e) => {
                setError(null);
                setValue('order_price', cleanAmount(e.target.value, rules.pxDecimals));
              }}
              className={INPUT}
            />
          </Field>
        )}

        <Field
          label="Size"
          aside={
            ready && entry.maxQty > 0 ? (
              <span className="num text-[11px] text-chalk-500">
                Max {fmtSize(entry.maxQty, rules.sizeDecimals)} {rules.coin}
              </span>
            ) : undefined
          }
          suffix={
            <button
              type="button"
              onClick={() => setUnit((u) => (u === 'coin' ? 'usd' : 'coin'))}
              title="Switch between coin and dollars"
              className="h-8 rounded-xs px-2 text-xs font-medium text-chalk-300 hover:bg-deep-750 hover:text-chalk-100"
            >
              {unit === 'coin' ? rules.coin : 'USDC'} ⇄
            </button>
          }
        >
          <input
            inputMode="decimal"
            autoComplete="off"
            aria-label={`Size in ${unit === 'coin' ? rules.coin : 'USDC'}`}
            placeholder="0"
            value={(unit === 'coin' ? order.order_quantity : order.total) ?? ''}
            onChange={(e) => setSize(e.target.value)}
            className={INPUT}
          />
        </Field>

        <div className="grid grid-cols-4 gap-1.5">
          {[0.25, 0.5, 0.75, 1].map((s) => (
            <button
              key={s}
              type="button"
              disabled={!ready || !(entry.maxQty > 0)}
              onClick={() => setShare(s)}
              className="num h-7 rounded-xs border border-deep-600 text-[11px] text-chalk-400 transition-colors hover:border-deep-500 hover:text-chalk-100 disabled:opacity-40 disabled:hover:border-deep-600 disabled:hover:text-chalk-400"
            >
              {s === 1 ? 'Max' : `${s * 100}%`}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-chalk-400 select-none">
            <input
              type="checkbox"
              checked={!!order.reduce_only}
              onChange={(e) => {
                // The two cannot go together, so ticking this takes a take-profit and a stop-loss off.
                if (e.target.checked && (exits.open || exits.tp || exits.sl)) dropExits();
                setValue('reduce_only', e.target.checked);
              }}
              className="h-3.5 w-3.5 accent-[var(--color-signal)]"
            />
            Reduce only
          </label>
          <label
            className={cx(
              'flex items-center gap-2 text-xs select-none',
              order.reduce_only ? 'cursor-not-allowed text-chalk-500' : 'cursor-pointer text-chalk-400',
            )}
            title={order.reduce_only ? 'A reduce-only order opens nothing to protect.' : undefined}
          >
            <input
              type="checkbox"
              checked={exitsOn}
              disabled={!!order.reduce_only}
              aria-expanded={exitsOn}
              aria-controls={exitsId}
              onChange={(e) => {
                setError(null);
                if (e.target.checked) setExits((x) => ({ ...x, open: true }));
                else dropExits();
              }}
              className="h-3.5 w-3.5 accent-[var(--color-signal)]"
            />
            Take profit / Stop loss
          </label>
        </div>

        {exitsOn && (
          <div id={exitsId}>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { leg: 'tp', label: 'Take profit', value: exits.tp, pnl: tpPnl },
                  { leg: 'sl', label: 'Stop loss', value: exits.sl, pnl: slPnl },
                ] as const
              ).map((f) => (
                <div key={f.leg}>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="eyebrow !text-[9.5px]">{f.label}</span>
                    {f.pnl != null && (
                      <span className={cx('num truncate text-[11px]', toneOf(f.pnl, 2, 'text-chalk-400'))}>
                        ≈ {fmtUsd(f.pnl, { sign: true })}
                      </span>
                    )}
                  </div>
                  <div className="flex h-10 items-center rounded-sm border border-deep-600 bg-deep-900 px-3 transition-colors focus-within:border-signal">
                    <input
                      inputMode="decimal"
                      autoComplete="off"
                      aria-label={`${f.label} price in USDC`}
                      placeholder="Price"
                      value={f.value}
                      onChange={(e) => setExit(f.leg, e.target.value)}
                      className={INPUT}
                    />
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-chalk-500">
              {exitHint ? (
                <span className="text-warn">{exitHint}</span>
              ) : stopTooFar ? (
                <span className="text-warn">
                  This stop is past the estimated liquidation price: the position would be liquidated first.
                </span>
              ) : (
                <>
                  Either can be left empty. When the mark price reaches one, Orderly closes the whole {rules.coin} position
                  at market. The figures are before fees.
                </>
              )}
            </p>
          </div>
        )}
      </div>

      <div className="mt-4 space-y-2 border-t border-deep-700 pt-3.5">
        <Line label="Order value">{value > 0 ? fmtUsd(value) : '—'}</Line>
        <Line label="Margin needed">{marginNeeded != null ? fmtUsd(marginNeeded) : '—'}</Line>
        <Line label="Est. liquidation price" tone={entry.estLiqPrice ? 'text-down' : undefined}>
          {entry.estLiqPrice ? fmtPx(entry.estLiqPrice, rules.pxDecimals) : '—'}
        </Line>
        <Line label={`Fee${feeBps != null ? ` (${isLimit ? 'maker' : 'taker'} ${pct(feeBps / 100, 3)})` : ''}`}>
          {fee != null ? fmtUsd(fee) : '—'}
        </Line>
        {!isLimit && entry.estSlippage != null && entry.estSlippage > 0 && (
          <Line label="Est. slippage">{fmtPct(entry.estSlippage * 100, 3)}</Line>
        )}
      </div>

      {/* What the pool would do for a position opened like this. */}
      <div
        className={cx(
          'mt-3.5 border-l-2 py-0.5 pl-3 text-xs leading-relaxed',
          !holder ? 'border-deep-500 text-chalk-400' : rescuable ? 'border-up/70 text-chalk-300' : 'border-warn/60 text-chalk-400',
        )}
      >
        {!account.address ? (
          <>
            Holders of {BRAND.cashtag} are covered here: a rescue when a position runs close to liquidation, and a
            refund if it is liquidated anyway.{' '}
            <Link href="/rescue" className="text-chalk-200 underline decoration-deep-500 underline-offset-4 hover:decoration-signal">
              How cover works
            </Link>
          </>
        ) : !cover ? (
          <>Cover follows the {BRAND.cashtag} held in this wallet.</>
        ) : !holder ? (
          <>
            This wallet has no cover right now.{' '}
            <Link href="/rescue" className="text-chalk-200 underline decoration-deep-500 underline-offset-4 hover:decoration-signal">
              See why
            </Link>
          </>
        ) : mode === 'isolated' ? (
          <>Isolated margin: this position would not be rescued. A liquidation joins the refund queue.</>
        ) : rescuable ? (
          <>
            <span className="text-up">Rescue and refund.</span> At {lev}× the pool can add margin{' '}
            {pct(lineAt * 100)} before liquidation
            {lineNear ? `, and put back ${pct(restorable * 100)} of room at most. A fast move gets there first` : ''}. Best effort, never
            a guarantee.
          </>
        ) : (
          <>
            <span className="text-warn">Refund only.</span> Above {cap}× there is no room for a rescue here. A
            liquidation joins the refund queue.
          </>
        )}
      </div>

      <div className="mt-4">{action}</div>

      {(error || account.error) && (
        <p className="mt-2.5 text-[13px] leading-snug text-down" role="alert">
          {error || account.error}
        </p>
      )}
      {sent && !error && (
        <p className="mt-2.5 text-[13px] text-up" role="status">
          {sent}
        </p>
      )}

      <LeverageDialog
        open={leverageOpen}
        onClose={() => setLeverageOpen(false)}
        rules={rules}
        book={book}
        leverage={lev ?? undefined}
        mode={mode}
        size={size}
        canChange={ready}
      />
      <ConnectModal open={connectOpen} onClose={() => setConnectOpen(false)} />
    </section>
  );
}
