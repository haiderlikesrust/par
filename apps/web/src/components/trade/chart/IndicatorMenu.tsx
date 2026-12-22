'use client';

import type { ReactNode } from 'react';
import { Choice, MenuHeading, NumberField } from './Menu';
import { useTheme } from '@/lib/theme';
import { chipOf, paletteOf } from './palette';
import { LIMITS, MACD_SETTINGS, hasSettings, maSlot, toggleOf, useChartPrefs, type IndicatorId, type MaKind } from './prefs';

/**
 * Switching indicators on and off and setting their numbers. The same fields
 * appear in the toolbar's Indicators menu and behind the settings button on
 * each legend row.
 */

const KINDS: readonly { id: MaKind; label: string }[] = [
  { id: 'sma', label: 'SMA' },
  { id: 'ema', label: 'EMA' },
];

/** The adjustable numbers of one indicator. Nothing for those with none. */
export function IndicatorFields({ id }: { id: IndicatorId }) {
  const ma = useChartPrefs((s) => s.ma);
  const bb = useChartPrefs((s) => s.bb);
  const rsi = useChartPrefs((s) => s.rsi);
  const set = useChartPrefs((s) => s.setIndicator);
  const slot = maSlot(id);

  if (slot != null) {
    const m = ma[slot];
    return (
      <>
        <Choice options={KINDS} value={m.kind} onChange={(kind) => set(id, { kind })} label="Kind of average" />
        <NumberField label="Length" value={m.length} bound={LIMITS.maLength} onCommit={(length) => set(id, { length })} />
      </>
    );
  }
  if (id === 'bb') {
    return (
      <>
        <NumberField label="Length" value={bb.length} bound={LIMITS.bbLength} onCommit={(length) => set(id, { length })} />
        <NumberField label="Multiplier" value={bb.mult} bound={LIMITS.bbMult} onCommit={(mult) => set(id, { mult })} />
      </>
    );
  }
  if (id === 'rsi') {
    return <NumberField label="Length" value={rsi.length} bound={LIMITS.rsiLength} onCommit={(length) => set(id, { length })} />;
  }
  return null;
}

function Row({ id, name, note }: { id: IndicatorId; name: string; note?: ReactNode }) {
  const on = useChartPrefs((s) => toggleOf(s, id).on);
  const set = useChartPrefs((s) => s.setIndicator);
  const palette = paletteOf(useTheme());
  return (
    <div className="flex min-h-10 flex-wrap items-center justify-end gap-x-2 gap-y-1 rounded-[12px] px-2.5 py-1.5 transition-colors hover:bg-paper-800">
      {/* The name is never cut short: where the row is too narrow for both, the fields drop to a line of their own. */}
      <label className="flex flex-1 cursor-pointer items-center gap-2 text-[13px] text-ink-200 select-none">
        <input
          type="checkbox"
          checked={on}
          // Switching one on from here always shows it, even if it was hidden from the legend earlier.
          onChange={(e) => set(id, { on: e.target.checked, hidden: false })}
          // A plain tick: iris is kept for the lift line and never stands beside an indicator.
          className="h-3.5 w-3.5 shrink-0 accent-ink-200"
        />
        <span aria-hidden className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: chipOf(palette, id) }} />
        <span>
          <span className="block whitespace-nowrap">{name}</span>
          {note != null && <span className="block text-[11px] leading-tight text-ink-500">{note}</span>}
        </span>
      </label>
      {hasSettings(id) && (
        <div className="flex shrink-0 items-center gap-2">
          <IndicatorFields id={id} />
        </div>
      )}
    </div>
  );
}

/** The Indicators menu. `intraday` is false for candles of a day or longer, where VWAP has nothing to show. */
export function IndicatorsPanel({ intraday }: { intraday: boolean }) {
  return (
    <div>
      <MenuHeading>On the price</MenuHeading>
      <Row id="ma0" name="Moving average 1" />
      <Row id="ma1" name="Moving average 2" />
      <Row id="ma2" name="Moving average 3" />
      <Row id="bb" name="Bollinger Bands" />
      <Row
        id="vwap"
        name="VWAP"
        note={intraday ? 'Starts again each day (UTC)' : 'Only for candles shorter than a day'}
      />
      <Row id="volume" name="Volume" />
      <MenuHeading>In their own pane</MenuHeading>
      <Row id="rsi" name="RSI" />
      <Row id="macd" name="MACD" note={`${MACD_SETTINGS.fast}, ${MACD_SETTINGS.slow}, ${MACD_SETTINGS.signal}`} />
    </div>
  );
}
