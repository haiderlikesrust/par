'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import {
  MIN_ORDER_NOTIONAL_USD,
  estimateLiquidationPrice,
  formatSize,
  priceDecimals,
  type HlPosition,
} from '@parry/shared';
import { Button } from '@/components/ui/Button';
import { Hint, Modal, Segmented } from '@/components/ui/primitives';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { HL_APP_URL } from '@/lib/env';
import { cx, fmtPx, fmtUsd } from '@/lib/format';
import type { AccountRisk, AssetSettings } from '@/lib/hl/account';
import { explainError } from '@/lib/hl/agent';
import type { Book, Market } from '@/lib/hl/markets';
import { placeOrder, setLeverage } from '@/lib/hl/trade';
import type { TradingSession } from '@/lib/hl/useAgent';
import { hintKeeper } from '@/lib/keeper';

const SLIPPAGE = 0.02;

function Field({
  label,
  value,
  onChange,
  suffix,
  placeholder,
  disabled,
  action,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  suffix: React.ReactNode;
  placeholder?: string;
  disabled?: boolean;
  action?: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-center justify-between text-[11px] text-fog-500">
        {label}
        {action}
      </span>
      <span className="flex h-10 items-center rounded-md border border-ink-600 bg-ink-900 pr-1 pl-3 focus-within:border-lime/60">
        <input
          inputMode="decimal"
          autoComplete="off"
          value={value}
          disabled={disabled}
          placeholder={placeholder ?? '0.00'}
          onChange={(e) => {
            const v = e.target.value.replace(',', '.');
            if (v === '' || /^\d*\.?\d*$/.test(v)) onChange(v);
          }}
          className="num w-full min-w-0 bg-transparent text-sm text-fog-100 outline-none placeholder:text-fog-500 disabled:text-fog-500"
        />
        <span className="shrink-0 pl-2 text-xs text-fog-400">{suffix}</span>
      </span>
    </label>
  );
}

function Line({ label, children, hint }: { label: string; children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <span className="flex items-center gap-1.5 text-fog-500">
        {label}
        {hint}
      </span>
      <span className="num text-fog-200">{children}</span>
    </div>
  );
}

export function OrderForm({
  market,
  book,
  risk,
  settings,
  position,
  session,
  readOnly,
  prefillPx,
  shielded,
  triggerBufferPct,
}: {
  market: Market | undefined;
  book: Book | null;
  risk: AccountRisk | undefined;
  settings: AssetSettings | undefined;
  position: HlPosition | undefined;
  session: TradingSession;
  /** Watching someone else's account. */
  readOnly: boolean;
  /** A price clicked in the book. */
  prefillPx: { px: number; at: number } | null;
  shielded: boolean;
  triggerBufferPct: number;
}) {
  const qc = useQueryClient();
  const [side, setSide] = useState<'long' | 'short'>('long');
  const [kind, setKind] = useState<'market' | 'limit'>('market');
  const [unit, setUnit] = useState<'coin' | 'usd'>('usd');
  const [sizeInput, setSizeInput] = useState('');
  const [priceInput, setPriceInput] = useState('');
  const [reduceOnly, setReduceOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [levOpen, setLevOpen] = useState(false);

  const coin = market?.coin ?? '';
  const isBuy = side === 'long';

  // Clicking a book level switches to a limit order at that price. Handled
  // while rendering (not in an effect) so the form never shows a stale price.
  const [seenPrefill, setSeenPrefill] = useState(0);
  if (prefillPx && market && prefillPx.at !== seenPrefill) {
    setSeenPrefill(prefillPx.at);
    setKind('limit');
    setPriceInput(String(Number(prefillPx.px.toFixed(priceDecimals(prefillPx.px, market.szDecimals)))));
  }

  const leverage = settings?.leverage ?? position?.leverage.value ?? Math.min(10, market?.maxLeverage ?? 10);
  const isCross = market?.onlyIsolated ? false : (settings?.isCross ?? position?.leverage.type !== 'isolated');

  const bestBid = book?.bids[0]?.px;
  const bestAsk = book?.asks[0]?.px;
  const refPx = (isBuy ? bestAsk : bestBid) ?? market?.midPx ?? 0;
  const px = kind === 'limit' ? Number(priceInput) || 0 : refPx;

  const sizeCoin = useMemo(() => {
    const v = Number(sizeInput) || 0;
    if (!px) return 0;
    return unit === 'coin' ? v : v / px;
  }, [sizeInput, unit, px]);

  const notional = sizeCoin * px;
  const marginNeeded = leverage > 0 ? notional / leverage : 0;
  const available = settings?.availableToTrade[isBuy ? 0 : 1] ?? risk?.available ?? 0;
  const maxCoin = settings?.maxTradeSz[isBuy ? 0 : 1] ?? (px ? (available * leverage) / px : 0);

  const liq = useMemo(() => {
    if (!market || !(sizeCoin > 0) || !(px > 0)) return null;
    const maintenance = notional / (2 * market.maxLeverage);
    const marginAvailable = isCross
      ? (risk?.snapshot.accountValue ?? 0) - (risk?.snapshot.maintenanceMargin ?? 0) - maintenance
      : marginNeeded - maintenance;
    if (marginAvailable <= 0) return null;
    return estimateLiquidationPrice({
      entryPrice: px,
      size: sizeCoin,
      side: isBuy ? 1 : -1,
      marginAvailable,
      maxLeverage: market.maxLeverage,
    });
  }, [market, sizeCoin, px, notional, isCross, risk, marginNeeded, isBuy]);

  const parryPx = liq && isCross ? liq * (1 + (isBuy ? 1 : -1) * (triggerBufferPct / 100)) : null;

  const problem = !market
    ? 'Loading market…'
    : !(sizeCoin > 0)
      ? null
      : kind === 'limit' && !(px > 0)
        ? 'Enter a limit price.'
        : notional < MIN_ORDER_NOTIONAL_USD
          ? `Orders must be worth at least $${MIN_ORDER_NOTIONAL_USD}.`
          : !reduceOnly && marginNeeded > available + 1e-6
            ? 'Not enough free margin for this size.'
            : null;

  const setPct = (pct: number) => {
    if (!market || !px || !(maxCoin > 0)) return;
    const coins = maxCoin * pct * 0.995;
    setSizeInput(unit === 'coin' ? formatSize(coins, market.szDecimals) : (coins * px).toFixed(2));
  };

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['hl', 'account'] });
    void qc.invalidateQueries({ queryKey: ['hl', 'orders'] });
    void qc.invalidateQueries({ queryKey: ['hl', 'fills'] });
    void qc.invalidateQueries({ queryKey: ['hl', 'asset'] });
  };

  const submit = async () => {
    if (!market || !session.address) return;
    setNote(null);
    setBusy(true);
    try {
      const agent = session.agent ?? (await session.enable());
      if (!agent) return;
      const out = await placeOrder(agent, {
        market,
        isBuy,
        size: sizeCoin,
        kind,
        limitPx: kind === 'limit' ? px : undefined,
        refPx,
        slippage: SLIPPAGE,
        reduceOnly,
        withBuilder: session.builderApproved,
      });
      if (out.status === 'filled') {
        setNote({ tone: 'ok', text: `Filled ${out.size} ${market.coin} at ${fmtPx(out.avgPx)}.` });
        setSizeInput('');
      } else if (out.status === 'resting') {
        setNote({ tone: 'ok', text: 'Order placed and resting on the book.' });
        setSizeInput('');
      } else {
        setNote({ tone: 'err', text: explainError(new Error(out.message)) });
      }
      hintKeeper(session.address);
      refresh();
    } catch (e) {
      setNote({ tone: 'err', text: explainError(e) });
    } finally {
      setBusy(false);
    }
  };

  const canSubmit = !!market && sizeCoin > 0 && !problem && !busy;

  return (
    <div className="flex flex-col gap-3.5 p-3.5">
      <button
        onClick={() => setLevOpen(true)}
        disabled={readOnly || !market}
        className="flex h-9 items-center justify-between rounded-md border border-ink-600 bg-ink-800 px-3 text-[13px] hover:border-ink-500 disabled:opacity-60"
      >
        <span className="flex items-center gap-2 text-fog-200">
          {isCross ? 'Cross' : 'Isolated'}
          {!isCross && <span className="rounded-xs bg-warn-900 px-1.5 py-0.5 text-[10px] text-warn">Not shielded</span>}
        </span>
        <span className="num text-fog-100">{leverage}×</span>
      </button>

      <Segmented
        value={side}
        onChange={setSide}
        options={[
          { id: 'long', label: 'Long', tone: 'up' },
          { id: 'short', label: 'Short', tone: 'down' },
        ]}
      />

      <div className="flex items-center gap-4 text-[13px]">
        {(['market', 'limit'] as const).map((k) => (
          <button
            key={k}
            onClick={() => setKind(k)}
            aria-pressed={kind === k}
            className={cx(
              'border-b-2 pb-1 font-medium capitalize transition-colors',
              kind === k ? 'border-lime text-fog-100' : 'border-transparent text-fog-500 hover:text-fog-200',
            )}
          >
            {k}
          </button>
        ))}
        <span className="num ml-auto text-xs text-fog-500">
          Avail. <span className="text-fog-200">{fmtUsd(available)}</span>
        </span>
      </div>

      {kind === 'limit' && (
        <Field
          label="Price"
          value={priceInput}
          onChange={setPriceInput}
          suffix="USD"
          placeholder={refPx ? String(refPx) : '0.00'}
          action={
            <button type="button" onClick={() => market && setPriceInput(String(market.midPx))} className="text-lime hover:underline">
              Mid
            </button>
          }
        />
      )}

      <Field
        label="Size"
        value={sizeInput}
        onChange={setSizeInput}
        suffix={
          <button
            type="button"
            onClick={() => {
              setUnit((u) => (u === 'coin' ? 'usd' : 'coin'));
              setSizeInput('');
            }}
            className="flex h-8 items-center gap-1 rounded-sm px-2 text-fog-200 hover:bg-ink-750"
            aria-label="Switch size unit"
          >
            {unit === 'coin' ? coin : 'USD'}
            <svg width="8" height="10" viewBox="0 0 8 10" aria-hidden="true">
              <path d="M4 0 8 4H0zM4 10 0 6h8z" fill="currentColor" opacity="0.6" />
            </svg>
          </button>
        }
      />

      <div className="grid grid-cols-4 gap-1.5">
        {[0.25, 0.5, 0.75, 1].map((p) => (
          <button
            key={p}
            onClick={() => setPct(p)}
            disabled={!(maxCoin > 0)}
            className="num h-7 rounded-sm border border-ink-700 text-[11px] text-fog-400 hover:border-ink-500 hover:text-fog-100 disabled:opacity-40"
          >
            {p * 100}%
          </button>
        ))}
      </div>

      <label className="flex cursor-pointer items-center gap-2 text-xs text-fog-400 select-none">
        <input
          type="checkbox"
          checked={reduceOnly}
          onChange={(e) => setReduceOnly(e.target.checked)}
          className="h-3.5 w-3.5 accent-[var(--color-lime)]"
        />
        Reduce only
      </label>

      <div className="space-y-2 rounded-md border border-ink-700 bg-ink-900 p-3">
        <Line label="Order value">{notional > 0 ? fmtUsd(notional) : '—'}</Line>
        <Line label="Margin required">{notional > 0 ? fmtUsd(marginNeeded) : '—'}</Line>
        <Line label="Est. liquidation">{liq ? `≈ ${fmtPx(liq)}` : '—'}</Line>
        <Line
          label="Parry line"
          hint={
            <Hint>
              Roughly where the pool would add margin, about {triggerBufferPct}% before liquidation. Cross-margin only
              and best-effort; your tier sets how many times a position is rescued.
            </Hint>
          }
        >
          {!isCross ? (
            <span className="text-warn">Isolated: none</span>
          ) : parryPx ? (
            <span className={shielded ? 'text-lime' : 'text-fog-400'}>≈ {fmtPx(parryPx)}</span>
          ) : (
            '—'
          )}
        </Line>
        {kind === 'market' && <Line label="Max slippage">{(SLIPPAGE * 100).toFixed(0)}%</Line>}
      </div>

      {readOnly ? (
        <Button variant="secondary" size="lg" block disabled>
          Read-only view
        </Button>
      ) : !session.address ? (
        <div className="[&>button]:h-12 [&>button]:w-full [&>button]:text-[15px]">
          <ConnectButton size="lg" />
        </div>
      ) : !session.agent ? (
        <Button variant="primary" size="lg" block loading={session.enabling || session.checking} onClick={() => void session.enable()}>
          Enable trading
        </Button>
      ) : (
        <Button variant={isBuy ? 'long' : 'short'} size="lg" block loading={busy} disabled={!canSubmit} onClick={() => void submit()}>
          {isBuy ? 'Long' : 'Short'} {coin}
        </Button>
      )}

      <div aria-live="polite" className="min-h-4 text-xs leading-relaxed">
        {problem && sizeCoin > 0 && <p className="text-warn">{problem}</p>}
        {!problem && note && <p className={note.tone === 'ok' ? 'text-up' : 'text-down'}>{note.text}</p>}
        {session.error && !note && <p className="text-down">{session.error}</p>}
        {session.address && !session.agent && !session.error && !readOnly && (
          <p className="text-fog-500">
            One signature approves a trading key kept in this browser. It can place and cancel orders; it cannot
            withdraw.
          </p>
        )}
      </div>

      {!readOnly && session.address && risk && risk.equity < 1 && (
        <a
          href={HL_APP_URL}
          target="_blank"
          rel="noreferrer"
          className="rounded-md border border-ink-600 bg-ink-800 p-3 text-xs leading-relaxed text-fog-300 hover:border-ink-500"
        >
          No USDC on Hyperliquid yet. <span className="text-lime">Deposit on Hyperliquid ↗</span> and it will show up
          here.
        </a>
      )}

      {/* Mounted on open, so it always starts from the account's current setting. */}
      {market && levOpen && (
        <LeverageModal
          onClose={() => setLevOpen(false)}
          market={market}
          leverage={leverage}
          isCross={isCross}
          hasPosition={!!position}
          session={session}
          onDone={refresh}
        />
      )}
    </div>
  );
}

function LeverageModal({
  onClose,
  market,
  leverage,
  isCross,
  hasPosition,
  session,
  onDone,
}: {
  onClose: () => void;
  market: Market;
  leverage: number;
  isCross: boolean;
  hasPosition: boolean;
  session: TradingSession;
  onDone: () => void;
}) {
  const [lev, setLev] = useState(leverage);
  const [cross, setCross] = useState(isCross);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const agent = session.agent ?? (await session.enable());
      if (!agent) {
        setErr(session.error ?? 'Trading is not enabled.');
        return;
      }
      await setLeverage(agent, market.index, lev, cross);
      onDone();
      onClose();
    } catch (e) {
      setErr(explainError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={`${market.coin} leverage and margin`}>
      <Segmented
        value={cross ? 'cross' : 'isolated'}
        onChange={(v) => setCross(v === 'cross')}
        options={[
          { id: 'cross', label: 'Cross' },
          { id: 'isolated', label: 'Isolated' },
        ]}
      />
      <p className={cx('mt-3 rounded-md border p-3 text-xs leading-relaxed', cross ? 'border-lime/30 bg-lime-900 text-fog-200' : 'border-warn/30 bg-warn-900 text-fog-200')}>
        {cross
          ? 'Cross margin shares your whole balance across positions. This is the mode Parry can top up.'
          : 'Isolated margin walls off each position. Hyperliquid lets no one but you add margin to it, so Parry cannot rescue an isolated position.'}
      </p>
      {market.onlyIsolated && cross && (
        <p className="mt-2 text-xs text-warn">This market only allows isolated margin.</p>
      )}
      {hasPosition && cross !== isCross && (
        <p className="mt-2 text-xs text-warn">Hyperliquid may refuse a margin-mode change while a position is open.</p>
      )}

      <div className="mt-6 flex items-baseline justify-between">
        <span className="text-[13px] text-fog-400">Leverage</span>
        <span className="num text-2xl text-fog-100">{lev}×</span>
      </div>
      <input
        type="range"
        min={1}
        max={market.maxLeverage}
        step={1}
        value={lev}
        onChange={(e) => setLev(Number(e.target.value))}
        aria-label="Leverage"
        className="mt-3 w-full accent-[var(--color-lime)]"
      />
      <div className="num mt-1 flex justify-between text-[11px] text-fog-500">
        <span>1×</span>
        <span>{market.maxLeverage}×</span>
      </div>
      <p className="mt-4 text-xs leading-relaxed text-fog-500">
        Higher leverage leaves less room before liquidation. At {lev}×, a move of about{' '}
        {Math.max(0, 100 / lev - 100 / (2 * market.maxLeverage)).toFixed(2)}% against a fresh position is enough.
      </p>

      {err && <p className="mt-3 text-xs text-down" role="alert">{err}</p>}
      <div className="mt-6 flex gap-2">
        <Button variant="ghost" block onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" block loading={busy} onClick={() => void save()} disabled={market.onlyIsolated && cross}>
          Confirm
        </Button>
      </div>
    </Modal>
  );
}
