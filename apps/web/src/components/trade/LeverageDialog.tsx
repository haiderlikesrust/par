'use client';

import { useMarginModeBySymbol, useSymbolLeverage } from '@orderly.network/hooks';
import { MarginMode } from '@orderly.network/types';
import { useState } from 'react';
import { imrFor, mmrFor, rescueLeverageCap, triggerBufferOf } from '@app/shared';
import { Button } from '@/components/ui/Button';
import { Modal, Segmented } from '@/components/ui/primitives';
import { cx } from '@/lib/format';
import { pct, plural, type Rules } from '@/lib/rules';
import { explainError } from '@/lib/venue/errors';
import type { MarketRules } from '@/lib/venue/markets';

type Mode = 'cross' | 'isolated';

/**
 * Where on the leverage scale the pool can still send a rescue, drawn under
 * the slider so the choice and its consequence are read together.
 */
function ReachBar({
  cap,
  max,
  value,
}: {
  /** The highest setting a rescue reaches. Null: no setting is rescued (isolated margin). */
  cap: number | null;
  max: number;
  value: number;
}) {
  const none = cap == null;
  const all = !none && cap >= max;
  const span = Math.max(1, max - 1);
  const capAt = none ? 0 : Math.min(100, Math.max(0, ((cap - 1) / span) * 100));
  const at = Math.min(100, Math.max(0, ((value - 1) / span) * 100));
  return (
    <div className="mt-3 rounded-[16px] bg-paper-750/70 px-3.5 pt-3.5 pb-3">
      {/* Green is the stretch a rescue reaches, amber the stretch that is refund only: the same colours as everywhere else. */}
      <div className="relative h-3 [--b:10px]">
        <div className="absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 overflow-hidden rounded-full bg-paper-700">
          <div className="absolute inset-y-0 left-0 bg-up/60" style={{ width: `${all ? 100 : capAt}%` }} />
          {!all && <div className="absolute inset-y-0 right-0 bg-warn/30" style={{ left: `${capAt}%` }} />}
        </div>
        {/* The setting, as a small dot on the track: kept inside its ends. */}
        <span
          aria-hidden="true"
          className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink-100 ring-2 ring-paper-850 transition-[left] duration-200"
          style={{ left: `calc(var(--b) / 2 + (100% - var(--b)) * ${(at / 100).toFixed(4)})` }}
        />
      </div>
      <div className="mt-2 flex justify-between gap-3 text-[11.5px] font-medium">
        {none ? (
          <span className="text-warn">Refund only · at any leverage</span>
        ) : (
          <>
            <span className="text-up">Rescue and refund{all ? '' : ` · to ${cap}×`}</span>
            {!all && <span className="text-warn">Refund only · above {cap}×</span>}
          </>
        )}
      </div>
    </div>
  );
}

export function LeverageDialog({
  open,
  onClose,
  rules,
  book,
  leverage,
  mode,
  size,
  canChange,
}: {
  open: boolean;
  onClose: () => void;
  rules: MarketRules;
  /** The pool's rules, for where rescues stop. */
  book: Rules;
  /** The current setting, if the account has one yet. */
  leverage: number | undefined;
  mode: Mode;
  /**
   * The position the setting would apply to, in dollars: what is open in this
   * market plus the order being written. Orderly asks more margin of a very
   * large position, which lowers the setting a rescue reaches.
   */
  size: number;
  /** False until trading is enabled: the setting lives on the account. */
  canChange: boolean;
}) {
  return (
    <Modal open={open} onClose={onClose} title={`${rules.coin} leverage and margin`} width={440}>
      {/* Mounted with the dialog, so every opening starts from the current setting. */}
      {open && (
        <Body rules={rules} book={book} leverage={leverage} mode={mode} size={size} canChange={canChange} onClose={onClose} />
      )}
    </Modal>
  );
}

function Body({
  rules,
  book,
  leverage,
  mode,
  size,
  canChange,
  onClose,
}: {
  rules: MarketRules;
  book: Rules;
  leverage: number | undefined;
  mode: Mode;
  size: number;
  canChange: boolean;
  onClose: () => void;
}) {
  const { update: updateLeverage, maxLeverage: accountMax } = useSymbolLeverage(rules.symbol);
  const { update: updateMode } = useMarginModeBySymbol(rules.symbol);
  const max = Math.max(1, Math.min(rules.maxLeverage, accountMax > 1 ? accountMax : rules.maxLeverage));
  const [lev, setLev] = useState(() => Math.min(max, Math.max(1, Math.round(leverage ?? Math.min(10, max)))));
  const [nextMode, setNextMode] = useState<Mode>(mode);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cfg = book.cfg;
  const cap = rescueLeverageCap(rules, cfg.minRestoredBufferPct / 100, size);
  const isolated = nextMode === 'isolated';
  const refundOnly = isolated || lev > cap;
  // Where the pool steps in at this setting, and the most a top-up could put back, as shares of the position.
  const restorable = Math.max(0, imrFor(rules, size, lev) - mmrFor(rules, size));
  const lineAt = triggerBufferOf(restorable, cfg);
  const lineNear = lineAt < cfg.triggerBufferPct / 100;
  const changed = lev !== leverage || nextMode !== mode;
  const picks = [...new Set([1, 5, 10, 20, cap, 50, max])].filter((v) => v >= 1 && v <= max).sort((a, b) => a - b);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const marginMode = nextMode === 'isolated' ? MarginMode.ISOLATED : MarginMode.CROSS;
      if (nextMode !== mode) await updateMode(marginMode);
      if (lev !== leverage || nextMode !== mode) {
        await updateLeverage({ leverage: lev, symbol: rules.symbol, margin_mode: marginMode });
      }
      onClose();
    } catch (e) {
      setError(explainError(e, 'Orderly did not accept that setting.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <div className="mb-2 px-1 text-[12px] font-medium text-ink-500">Margin</div>
      <Segmented
        value={nextMode}
        onChange={setNextMode}
        options={[
          { id: 'cross', label: 'Cross' },
          { id: 'isolated', label: 'Isolated' },
        ]}
      />
      <p className="mt-2 px-1 text-[12.5px] leading-relaxed text-ink-500">
        {isolated
          ? 'An isolated position keeps its own margin. A top-up to the account cannot reach it, so it is never rescued; a liquidation still joins the refund queue.'
          : 'Cross positions share the account’s margin. This is the mode the pool can rescue.'}
      </p>

      <div className="mt-6 flex items-center justify-between px-1">
        <div className="text-[12px] font-medium text-ink-500">Leverage</div>
        <div className="flex items-center gap-1.5">
          <input
            inputMode="numeric"
            aria-label="Leverage"
            value={lev}
            onChange={(e) => {
              const v = Math.round(Number(e.target.value.replace(/[^\d]/g, '')));
              setLev(Number.isFinite(v) ? Math.min(max, Math.max(1, v)) : 1);
            }}
            className="num h-10 w-[4.5rem] rounded-[12px] bg-paper-750 px-3 text-right text-lg font-semibold text-ink-100 transition-[background-color,box-shadow] focus:bg-paper-850 focus:ring-2 focus:ring-brand/30 focus:outline-none"
          />
          <span className="num text-lg font-medium text-ink-400">×</span>
        </div>
      </div>

      <input
        type="range"
        min={1}
        max={max}
        step={1}
        value={lev}
        onChange={(e) => setLev(Number(e.target.value))}
        aria-label="Leverage"
        className="lev-range mt-3 w-full"
      />
      <ReachBar cap={isolated ? null : cap} max={max} value={lev} />

      <div className="mt-3 flex flex-wrap gap-1.5">
        {picks.map((v) => (
          <button
            key={v}
            onClick={() => setLev(v)}
            aria-pressed={v === lev}
            className={cx(
              'num h-8 min-w-11 rounded-full px-3 text-[12.5px] font-medium transition-colors',
              v === lev ? 'bg-iris text-iris-ink' : 'bg-paper-750 text-ink-400 hover:bg-paper-700 hover:text-ink-100',
            )}
          >
            {v}×
          </button>
        ))}
      </div>

      <div
        className={cx(
          'mt-4 rounded-[16px] px-3.5 py-3 text-[12.5px] leading-relaxed text-ink-300',
          refundOnly ? 'bg-butter' : 'bg-iris',
        )}
      >
        {isolated ? (
          <>Isolated at {lev}×: refund only.</>
        ) : refundOnly ? (
          <>
            At {lev}× this market is liquidated when price moves about {pct(100 / lev - mmrFor(rules, size) * 100, 1)} against
            you. That is too little room for a top-up to matter, so the pool does not send one above {cap}×. A
            liquidation still joins the refund queue.
          </>
        ) : (
          <>
            At {lev}× the pool can add margin when the account is {pct(lineAt * 100)} from liquidation
            {lineNear ? `, and can put back ${pct(restorable * 100)} of room at most. A fast move gets there first` : ''}. It
            refunds the loss if the position is liquidated anyway. Best effort: it depends on what the pool holds at that
            moment.
          </>
        )}
      </div>

      <p className="mt-3 px-1 text-[12px] leading-relaxed text-ink-500">
        Raising leverage or withdrawing within {plural(cfg.postRescueWatchHours, 'hour')} of a rescue suspends cover for{' '}
        {plural(cfg.suspensionDays, 'day')}.
      </p>

      {error && (
        <p className="mt-3 text-[13px] text-down" role="alert">
          {error}
        </p>
      )}

      <div className="mt-5 flex gap-2">
        <Button variant="secondary" block onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" block loading={saving} disabled={!canChange || !changed} onClick={save}>
          {canChange ? 'Confirm' : 'Enable trading first'}
        </Button>
      </div>
    </div>
  );
}
