'use client';

import { useTPSLOrder } from '@orderly.network/hooks';
import { PositionType } from '@orderly.network/types';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/primitives';
import { cx, fmtPx, fmtSize, fmtUsd, pxDecimals, toneOf } from '@/lib/format';
import { explainError, firstValidationError } from '@/lib/venue/errors';
import type { LivePosition } from '@/lib/venue/risk';
import { cleanAmount, pnlAt, stopPastLiquidation, triggerProblem } from '@/lib/venue/tpsl';

function Line({ label, children, tone }: { label: string; children: ReactNode; tone?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[12.5px]">
      <span className="text-ink-500">{label}</span>
      <span className={cx('num', tone ?? 'text-ink-200')}>{children}</span>
    </div>
  );
}

function PriceField({
  label,
  value,
  onChange,
  onClear,
  estimate,
  autoFocus,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  onClear: () => void;
  /** What reaching this price would make or lose, when it can be worked out. */
  estimate: number | null;
  autoFocus?: boolean;
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between px-1">
        <span className="text-[12px] font-medium text-ink-500">{label}</span>
        <span className={cx('num text-[11.5px]', estimate == null ? 'text-ink-500' : toneOf(estimate, 2, 'text-ink-400'))}>
          {estimate == null ? 'Not set' : `≈ ${fmtUsd(estimate, { sign: true })}`}
        </span>
      </div>
      <div className="flex h-12 items-center rounded-[14px] bg-paper-750 pr-1.5 pl-3.5 transition-[background-color,box-shadow] focus-within:bg-paper-850 focus-within:ring-2 focus-within:ring-brand/30">
        <input
          inputMode="decimal"
          autoComplete="off"
          autoFocus={autoFocus}
          aria-label={`${label} price in USDC`}
          placeholder="No price"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="num min-w-0 flex-1 bg-transparent text-[16px] font-medium text-ink-100 placeholder:font-normal placeholder:text-ink-500 focus:outline-none"
        />
        {value && (
          <button
            type="button"
            onClick={onClear}
            className="h-9 rounded-full px-3 text-[12px] font-medium text-ink-400 transition-colors hover:bg-paper-850 hover:text-ink-100 hover:shadow-soft"
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

const priceText = (n: number | undefined): string => (n != null && n > 0 ? String(n) : '');

/**
 * A take-profit and a stop-loss for a whole open position. Both are orders
 * that rest at Orderly: when the mark price reaches one, Orderly closes the
 * position at market. Nothing here runs in this browser after it is saved,
 * so they hold with the tab closed.
 */
export function TpSlDialog({ position, onClose }: { position: LivePosition | null; onClose: () => void }) {
  return (
    <Modal open={!!position} onClose={onClose} title={position ? `${position.coin} take profit and stop loss` : 'Take profit and stop loss'} width={440}>
      {/* Mounted with the dialog, so every opening starts from the orders that are resting now. */}
      {position && <Body key={`${position.symbol}:${position.margin}`} p={position} onClose={onClose} />}
    </Modal>
  );
}

function Body({ p, onClose }: { p: LivePosition; onClose: () => void }) {
  const long = p.qty > 0;
  const size = Math.abs(p.qty);
  const dp = p.rules?.pxDecimals ?? pxDecimals(p.markPx);
  const resting = p.raw.full_tp_sl;
  const existing = resting?.algo_order;

  const [, tpsl] = useTPSLOrder(p.raw, { defaultOrder: existing, positionType: PositionType.FULL });
  // What is typed is kept here as typed: the SDK rounds as it goes, which would fight a half-written number.
  const [tp, setTp] = useState(() => priceText(resting?.tp_trigger_price));
  const [sl, setSl] = useState(() => priceText(resting?.sl_trigger_price));
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const type = (leg: 'tp' | 'sl', raw: string) => {
    const v = cleanAmount(raw, dp);
    setError(null);
    if (leg === 'tp') setTp(v);
    else setSl(v);
    tpsl.setValue(`${leg}_trigger_price`, v);
  };

  const tpPx = Number(tp) || 0;
  const slPx = Number(sl) || 0;
  const entry = p.entryPx ?? 0;
  const had = !!(resting?.tp_trigger_price || resting?.sl_trigger_price);
  const changed = tp !== priceText(resting?.tp_trigger_price) || sl !== priceText(resting?.sl_trigger_price);

  // Said as the number is typed, in our words. Orderly's own check still runs when it is saved.
  const hint =
    (tpPx > 0 ? triggerProblem('tp', long, p.markPx, tpPx) : null) ?? (slPx > 0 ? triggerProblem('sl', long, p.markPx, slPx) : null);
  const pastLiq = slPx > 0 && stopPastLiquidation(long, slPx, p.liqPx);

  const save = async () => {
    setError(null);
    setBusy('save');
    try {
      // Both fields empty is "take them off", which is one cancel, not an order with nothing in it.
      if (!tp && !sl) {
        if (existing) await tpsl.deleteOrder(existing.algo_order_id, p.symbol);
        onClose();
        return;
      }
      try {
        await tpsl.validate();
      } catch (problems) {
        setError(firstValidationError(problems) ?? 'Check the two prices.');
        return;
      }
      await tpsl.submit();
      onClose();
    } catch (e) {
      setError(explainError(e, 'Orderly did not take the change.'));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!existing) return;
    setError(null);
    setBusy('remove');
    try {
      await tpsl.deleteOrder(existing.algo_order_id, p.symbol);
      onClose();
    } catch (e) {
      setError(explainError(e, 'Could not remove them.'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <p className="text-[13px] leading-relaxed text-ink-400">
        For the whole position: {long ? 'long' : 'short'} {fmtSize(size, p.rules?.sizeDecimals ?? 4)} {p.coin}. When the mark
        price reaches one, Orderly closes the position at market.
      </p>

      <div className="mt-4 space-y-2 rounded-[16px] bg-paper-750/70 px-3.5 py-3">
        <Line label="Entry price">{fmtPx(p.entryPx, dp)}</Line>
        <Line label="Mark price">{fmtPx(p.markPx, dp)}</Line>
        <Line label="Liquidation price" tone="text-down">
          {fmtPx(p.liqPx, dp)}
        </Line>
      </div>

      <div className="mt-5 space-y-3">
        <PriceField
          label="Take profit"
          value={tp}
          onChange={(v) => type('tp', v)}
          onClear={() => type('tp', '')}
          estimate={tpPx > 0 ? pnlAt(long, entry, tpPx, size) : null}
          autoFocus
        />
        <PriceField
          label="Stop loss"
          value={sl}
          onChange={(v) => type('sl', v)}
          onClear={() => type('sl', '')}
          estimate={slPx > 0 ? pnlAt(long, entry, slPx, size) : null}
        />
      </div>

      {pastLiq && (
        <p className="mt-3 rounded-[16px] bg-butter px-3.5 py-3 text-[12.5px] leading-relaxed text-ink-200">
          This stop is past the liquidation price, so the position would be liquidated before the stop is reached.
        </p>
      )}

      <p className="mt-3 px-1 text-[12px] leading-relaxed text-ink-500">
        The figures are before fees and funding. A market close fills at what the book offers, so a fast move can fill
        worse than the price set here.
      </p>

      {(error || hint) && (
        <p className={cx('mt-3 text-[13px] leading-snug', error ? 'text-down' : 'text-warn')} role={error ? 'alert' : 'status'}>
          {error ?? hint}
        </p>
      )}

      <div className="mt-5 flex gap-2">
        {had && (
          <Button variant="secondary" size="lg" loading={busy === 'remove'} disabled={busy !== null} onClick={() => void remove()}>
            Remove both
          </Button>
        )}
        <Button
          className="flex-1"
          variant="primary"
          size="lg"
          loading={busy === 'save' || tpsl.isCreateMutating || tpsl.isUpdateMutating}
          disabled={busy !== null || !changed || (!had && !tp && !sl)}
          onClick={() => void save()}
        >
          {had ? 'Save changes' : 'Set'}
        </Button>
      </div>
    </div>
  );
}
