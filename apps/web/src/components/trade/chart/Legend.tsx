'use client';

import type { CSSProperties, ReactNode } from 'react';
import { useStore } from 'zustand';
import { cx, fmtCompact, fmtPct, fmtPx, fmtSize, toneOf } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useTheme } from '@/lib/theme';
import type { Frame, ViewStore } from './engine';
import { ChevronIcon, CloseIcon, EyeIcon, EyeOffIcon, SettingsIcon } from './icons';
import { IndicatorFields } from './IndicatorMenu';
import { Popover } from './Menu';
import { chipOf, paletteOf } from './palette';
import { hasSettings, indicatorName, prefsOf, toggleOf, useChartPrefs, type IndicatorId } from './prefs';
import { barEnd, isDaily, type IntervalSpec } from './types';

/**
 * The words over the top-left of the chart: the market, the candle under the
 * pointer (or the newest one), and one row per indicator with its colour, its
 * settings and its value there.
 *
 * It reads the chart's numbers from a small store of its own, so moving the
 * pointer re-renders these few lines and nothing else.
 */

interface Reading {
  text: string;
  /** A small letter in front, for rows with several numbers. */
  label?: string;
  /** A colour square in front, where a row draws more than one line. */
  chip?: string;
}

const DASH = '—';

function px(v: number | null | undefined, precision: number): string {
  return v == null ? DASH : fmtPx(v, precision);
}

/** A candle's volume: short for a large amount, with enough decimals that a small one does not read as nothing. */
function volumeText(v: number | null | undefined): string {
  if (v == null) return DASH;
  return Math.abs(v) >= 10_000 ? fmtCompact(v) : fmtSize(v, 4);
}

/** What each indicator reads at one candle. */
function readings(
  id: IndicatorId,
  frame: Frame,
  index: number,
  precision: number,
  daily: boolean,
  signalChip: string,
): Reading[] {
  if (index < 0) return [{ text: DASH }];
  switch (id) {
    case 'ma0':
      return [{ text: px(frame.ma[0]?.[index], precision) }];
    case 'ma1':
      return [{ text: px(frame.ma[1]?.[index], precision) }];
    case 'ma2':
      return [{ text: px(frame.ma[2]?.[index], precision) }];
    case 'bb':
      return [
        { label: 'U', text: px(frame.bb?.upper[index], precision) },
        { label: 'M', text: px(frame.bb?.mid[index], precision) },
        { label: 'L', text: px(frame.bb?.lower[index], precision) },
      ];
    case 'vwap':
      return [{ text: daily ? 'needs candles shorter than a day' : px(frame.vwap?.[index], precision) }];
    case 'volume':
      return [{ text: volumeText(frame.bars[index]?.v) }];
    case 'rsi': {
      const v = frame.rsi?.[index];
      return [{ text: v == null ? DASH : v.toFixed(2) }];
    }
    default: {
      const digits = Math.max(2, precision);
      const show = (v: number | null | undefined) => (v == null ? DASH : v.toFixed(digits));
      return [
        { text: show(frame.macd?.macd[index]) },
        { chip: signalChip, text: show(frame.macd?.signal[index]) },
        { label: 'H', text: show(frame.macd?.hist[index]) },
      ];
    }
  }
}

const ICON_BUTTON =
  'flex h-[18px] w-[18px] items-center justify-center rounded-full text-ink-400 transition-colors hover:bg-paper-750 hover:text-ink-100 pointer-coarse:h-7 pointer-coarse:w-7';

function Row({
  id,
  name,
  chip,
  hidden,
  values,
  style,
}: {
  id: IndicatorId;
  name: string;
  /** The colour it is drawn in. */
  chip: string;
  hidden: boolean;
  values: Reading[];
  style?: CSSProperties;
}) {
  const set = useChartPrefs((s) => s.setIndicator);
  return (
    <div
      // Focusable, so a tap (which cannot hover) also brings up the row's controls.
      tabIndex={0}
      data-indicator={id}
      style={style}
      className="group pointer-events-auto flex min-h-[20px] w-fit max-w-full flex-wrap items-center gap-x-1.5 rounded-[8px] bg-paper-850/85 px-1.5 text-[11px] leading-[20px] outline-none focus-visible:bg-paper-750"
    >
      <span aria-hidden className={cx('h-2 w-2 shrink-0 rounded-full', hidden && 'opacity-40')} style={{ background: chip }} />
      <span className={cx('shrink-0', hidden ? 'text-ink-500' : 'text-ink-300')}>{name}</span>
      {!hidden &&
        values.map((v, i) => (
          <span key={i} className="num flex items-center gap-1 text-ink-100">
            {v.chip && <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ background: v.chip }} />}
            {v.label && <span className="text-ink-500">{v.label}</span>}
            {v.text}
          </span>
        ))}
      {hidden && <span className="text-ink-500">hidden</span>}
      <span className="hidden items-center gap-px group-focus-within:flex group-hover:flex has-[[aria-expanded=true]]:flex">
        <button
          type="button"
          title={hidden ? `Show ${name}` : `Hide ${name}`}
          aria-label={hidden ? `Show ${name}` : `Hide ${name}`}
          onClick={() => set(id, { hidden: !hidden })}
          className={ICON_BUTTON}
        >
          {hidden ? <EyeOffIcon size={13} /> : <EyeIcon size={13} />}
        </button>
        {hasSettings(id) && (
          <Popover title={`${name} settings`} kind="dialog" width={248} className={ICON_BUTTON} label={<SettingsIcon size={13} />}>
            <div className="flex flex-wrap items-center gap-2 p-2">
              <IndicatorFields id={id} />
            </div>
          </Popover>
        )}
        <button
          type="button"
          title={`Remove ${name}`}
          aria-label={`Remove ${name}`}
          onClick={() => set(id, { on: false })}
          className={ICON_BUTTON}
        >
          <CloseIcon size={13} />
        </button>
      </span>
    </div>
  );
}

function two(n: number): string {
  return String(n).padStart(2, '0');
}

/** Time left until the newest candle closes. It ticks once a second, on its own. */
function Countdown({ start, spec }: { start: number; spec: IntervalSpec }) {
  const now = useNow(1000);
  if (now == null) return null;
  const left = Math.max(0, Math.floor(barEnd(start, spec) - now / 1000));
  const d = Math.floor(left / 86_400);
  const h = Math.floor((left % 86_400) / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  const text = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
  return (
    <span className="num text-ink-500" title="Time until this candle closes">
      {text}
    </span>
  );
}

function Price({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span>
      <span className="text-ink-500">{label}</span> {children}
    </span>
  );
}

const ON_PRICE: readonly IndicatorId[] = ['ma0', 'ma1', 'ma2', 'bb', 'vwap', 'volume'];

export function Legend({
  view,
  coin,
  spec,
  precision,
}: {
  view: ViewStore;
  /** The market's short name, for example `BTC`. */
  coin: string;
  spec: IntervalSpec;
  precision: number;
}) {
  const frame = useStore(view, (s) => s.frame);
  const hover = useStore(view, (s) => s.hover);
  const panes = useStore(view, (s) => s.panes);
  const store = useChartPrefs();
  const prefs = prefsOf(store);
  const palette = paletteOf(useTheme());

  const count = frame.shown.length;
  const index = hover != null && hover < count ? hover : count - 1;
  const bar = index >= 0 ? frame.shown[index] : undefined;
  const before = index > 0 ? frame.shown[index - 1] : undefined;
  const newest = count > 0 ? frame.bars[count - 1] : undefined;
  // Against the close before it, as a ticker would; the first candle has only its own open.
  const from = before?.c ?? bar?.o;
  const change = bar && from ? ((bar.c - from) / from) * 100 : null;
  const daily = isDaily(spec);

  const row = (id: IndicatorId, style?: CSSProperties) => (
    <Row
      key={id}
      id={id}
      name={indicatorName(prefs, id)}
      chip={chipOf(palette, id)}
      hidden={toggleOf(prefs, id).hidden}
      values={readings(id, frame, index, precision, daily, palette.macdSignal)}
      style={style}
    />
  );
  const onPrice = ON_PRICE.filter((id) => toggleOf(prefs, id).on);

  return (
    <div className="@container pointer-events-none absolute inset-0 z-10 overflow-hidden">
      <div className="absolute top-1 right-16 left-1 flex flex-col items-start gap-0.5">
        <div
          data-legend="price"
          data-time={bar?.t}
          data-index={index}
          className="pointer-events-auto flex w-fit max-w-full flex-wrap items-center gap-x-2 rounded-[8px] bg-paper-850/85 px-1.5 text-[11.5px] leading-[20px]"
        >
          <span className="font-semibold text-ink-100">{coin}</span>
          <span className="num text-ink-400">{spec.id}</span>
          {prefs.type === 'heikin' && <span className="text-ink-500">Heikin-Ashi</span>}
          {/* On a narrow chart the four prices take a line of their own, under the name and the change. */}
          <span className="num flex flex-wrap gap-x-2 text-ink-200 @max-xl:order-last @max-xl:basis-full">
            <Price label="O">{px(bar?.o, precision)}</Price>
            <Price label="H">{px(bar?.h, precision)}</Price>
            <Price label="L">{px(bar?.l, precision)}</Price>
            <Price label="C">{px(bar?.c, precision)}</Price>
          </span>
          <span className={cx('num', toneOf(change, 2, 'text-ink-400'))}>{fmtPct(change, 2, true)}</span>
          {newest && <Countdown start={newest.t} spec={spec} />}
          {onPrice.length > 0 && (
            <button
              type="button"
              title={prefs.legend ? 'Hide the indicator rows' : 'Show the indicator rows'}
              aria-label={prefs.legend ? 'Hide the indicator rows' : 'Show the indicator rows'}
              aria-expanded={prefs.legend}
              onClick={() => store.setLegend(!prefs.legend)}
              className={ICON_BUTTON}
            >
              <ChevronIcon size={12} className={cx('transition-transform', prefs.legend && 'rotate-180')} />
            </button>
          )}
        </div>
        {prefs.legend && onPrice.map((id) => row(id))}
      </div>
      {/* Each pane's row is written at the top of that pane. */}
      {prefs.rsi.on && panes.rsi != null && row('rsi', { position: 'absolute', left: 8, top: panes.rsi + 4 })}
      {prefs.macd.on && panes.macd != null && row('macd', { position: 'absolute', left: 8, top: panes.macd + 4 })}
    </div>
  );
}
