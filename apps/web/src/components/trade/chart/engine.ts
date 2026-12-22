import {
  AreaSeries,
  BarSeries,
  BaselineSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  PriceScaleMode,
  TickMarkType,
  createChartEx,
  defaultHorzScaleBehavior,
  type DeepPartial,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LineWidth,
  type MouseEventParams,
  type Mutable,
  type SeriesType,
  type Time,
  type TimeChartOptions,
  type TimeScalePoint,
  type UTCTimestamp,
} from 'lightweight-charts';
import { createStore, type StoreApi } from 'zustand/vanilla';
import { clicksFor, newDrawingId, timeOfIndex, type Drawing, type Measurement, type Tool } from './drawings';
import type { FeedChange } from './feed';
import { bollinger, ema, heikinAshi, macd, rsi, sma, vwap, type Bands, type Macd } from './indicators';
import type { ChartPalette } from './palette';
import { atChartPrice, type LiqLevel } from './liquidations';
import { placeBlips, type Blip } from './others';
import { MACD_SETTINGS, type ChartPrefs } from './prefs';
import {
  Blips,
  DRAWING_ID_PREFIX,
  LiquidationMap,
  Overlay,
  Sketch,
  type BlipSpot,
  type LiqSpot,
  type OverlayBand,
  type OverlayLine,
} from './primitives';
import {
  isDaily,
  sameLines,
  type Bar,
  type ChartLine,
  type ChartType,
  type IntervalSpec,
  type ScaleMode,
  type Series,
  type TimeZoneMode,
} from './types';

/**
 * The chart itself, with no React in it: one lightweight-charts instance and
 * everything drawn on it. The component above hands it two things, the
 * candles (`setBars`) and the settings (`update`), and it works out the rest:
 * which series and panes must exist, what the indicators come to, where the
 * lines and drawings go.
 *
 * What the legend needs (the numbers behind the picture, and which candle the
 * pointer is on) is published to a small store of its own, so moving the
 * pointer re-renders the legend and nothing else.
 */

// ---------------------------------------------------------------------------
// What the legend reads
// ---------------------------------------------------------------------------

/** The numbers behind the picture, lined up candle by candle. */
export interface Frame {
  bars: readonly Bar[];
  /** The candles as drawn: averaged ones for Heikin-Ashi, otherwise the same list as `bars`. */
  shown: readonly Bar[];
  /** One list per moving average slot; null for a slot that is off. */
  ma: readonly (Series | null)[];
  bb: Bands | null;
  vwap: Series | null;
  rsi: Series | null;
  macd: Macd | null;
}

export const EMPTY_FRAME: Frame = { bars: [], shown: [], ma: [null, null, null], bb: null, vwap: null, rsi: null, macd: null };

export interface ChartView {
  frame: Frame;
  /** The candle under the pointer, or null when the pointer is elsewhere. */
  hover: number | null;
  /** How far down the plot each indicator pane starts, in pixels; null when it is not there. */
  panes: { rsi: number | null; macd: number | null };
  /** Other traders' trades where they are drawn on screen, for the page to lay links over. */
  blips: readonly BlipSpot[];
  /** The bar of the liquidation map under the pointer, if it is on one. */
  liq: LiqSpot | null;
}

export type ViewStore = StoreApi<ChartView>;

export function createView(): ViewStore {
  return createStore<ChartView>(() => ({ frame: EMPTY_FRAME, hover: null, panes: { rsi: null, macd: null }, blips: [], liq: null }));
}

// ---------------------------------------------------------------------------
// Inputs and events
// ---------------------------------------------------------------------------

export type IndicatorPrefs = Pick<ChartPrefs, 'ma' | 'bb' | 'vwap' | 'volume' | 'rsi' | 'macd'>;

export interface EngineInputs {
  spec: IntervalSpec;
  type: ChartType;
  scale: ScaleMode;
  tz: TimeZoneMode;
  /** Decimals on the price axis. */
  precision: number;
  indicators: IndicatorPrefs;
  /** Levels from the terminal: entry, liquidation, the lift line. */
  lines: readonly ChartLine[];
  /** The wallet's open orders in this market, drawn dotted. */
  orders: readonly ChartLine[];
  drawings: readonly Drawing[];
  selected: string | null;
  tool: Tool;
  /** Other traders' trades in this market, to mark as blips. Empty while they are switched off. */
  others: readonly Blip[];
  /** Other traders' liquidation prices in this market. Empty while the map is switched off. */
  liquidations: readonly LiqLevel[];
  /** True for the demo keeper's made-up positions, which are priced apart from the candles on screen. */
  sample: boolean;
}

export interface EngineEvents {
  /** The visitor has scrolled close to the oldest candle held. */
  needOlder: () => void;
  /** A drawing was finished. */
  placed: (drawing: Drawing) => void;
  /** A drawing was clicked, or (null) empty chart was. */
  picked: (id: string | null) => void;
}

/**
 * Words for a measurement's label, given the decimals prices are shown with.
 * The component supplies them, so the chart's wording lives in one place.
 */
export type Describe = (m: Measurement, precision: number) => string[];

// ---------------------------------------------------------------------------
// Time: the axis keeps real (UTC) times and only labels them in local time
// ---------------------------------------------------------------------------

/**
 * lightweight-charts decides which axis labels matter most (a new day, a new
 * month, a round hour) by reading each candle's time as UTC. In local-time
 * mode that would put the "new day" mark at midnight UTC, not at the
 * visitor's midnight. This behaviour hands the library the same candles with
 * their clock shifted to local time for that one decision, and copies its
 * verdict back. The candles themselves keep their real times, so nothing else
 * (history paging, the live stream, drawings) ever sees a shifted time.
 */
class ZonedTime extends defaultHorzScaleBehavior() {
  zone: TimeZoneMode = 'utc';

  override fillWeightsForPoints(points: readonly Mutable<TimeScalePoint>[], startIndex: number): void {
    if (this.zone === 'utc' || points.length === 0) {
      super.fillWeightsForPoints(points, startIndex);
      return;
    }
    const begin = Math.max(0, startIndex - 1);
    const shifted = new Array<Mutable<TimeScalePoint>>(points.length);
    for (let i = begin; i < points.length; i++) {
      const point = points[i]!;
      const utc = Number(this.key(point.time));
      const local = utc - new Date(utc * 1000).getTimezoneOffset() * 60;
      shifted[i] = {
        time: this.convertHorzItemToInternal(local as UTCTimestamp),
        timeWeight: point.timeWeight,
        originalTime: point.originalTime,
      };
    }
    super.fillWeightsForPoints(shifted, startIndex);
    for (let i = startIndex; i < points.length; i++) points[i]!.timeWeight = shifted[i]!.timeWeight;
  }
}

/** Writes times for the axis and the crosshair, in the visitor's zone or in UTC. */
class Clock {
  zone: TimeZoneMode = 'utc';
  /** Daily and longer candles are labelled by date alone. */
  daily = false;
  private readonly made = new Map<string, Intl.DateTimeFormat>();

  private format(key: string, options: Intl.DateTimeFormatOptions, seconds: number): string {
    const id = `${this.zone}:${key}`;
    let f = this.made.get(id);
    if (!f) {
      f = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: this.zone === 'utc' ? 'UTC' : undefined });
      this.made.set(id, f);
    }
    return f.format(seconds * 1000);
  }

  readonly tick = (time: Time, type: TickMarkType): string | null => {
    if (typeof time !== 'number') return null;
    switch (type) {
      case TickMarkType.Year:
        return this.format('y', { year: 'numeric' }, time);
      case TickMarkType.Month:
        return this.format('m', { month: 'short' }, time);
      case TickMarkType.DayOfMonth:
        return this.format('d', { day: 'numeric' }, time);
      case TickMarkType.TimeWithSeconds:
        return this.format('s', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }, time);
      default:
        return this.format('t', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, time);
    }
  };

  readonly label = (time: Time): string => {
    if (typeof time !== 'number') return String(time);
    // The year in full: "6 Dec 26" could be read as the 26th.
    const date = this.format('date', { day: 'numeric', month: 'short', year: 'numeric' }, time);
    if (this.daily) return date;
    return `${date}  ${this.format('t', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, time)}`;
  };
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

/** Lines drawn by the library take whole widths in its types; it draws 1.5 px perfectly well. */
const THIN = 1.5 as LineWidth;
/** The price pane is this many times as tall as an indicator pane. */
const MAIN_STRETCH = 3.4;
/** Ask for older candles when this few are left to the left of the view. */
const NEAR_EDGE = 40;
/** A press that moves no further than this many pixels before it is let go is a click. */
const CLICK_SLOP = 4;

/** A place on a pane, in pixels from its top-left corner. */
interface Spot {
  x: number;
  y: number;
}

type MainSeries = ISeriesApi<SeriesType, Time>;
type Point = { time: UTCTimestamp; open: number; high: number; low: number; close: number } | { time: UTCTimestamp; value: number };
type Value = { time: UTCTimestamp; value: number; color?: string } | { time: UTCTimestamp };

function at(t: number): UTCTimestamp {
  return t as UTCTimestamp;
}

export class ChartEngine {
  private readonly chart: IChartApi;
  private readonly time = new ZonedTime();
  private readonly clock = new Clock();
  private readonly overlay = new Overlay();
  private readonly sketch = new Sketch();
  private readonly blips = new Blips((spots) => {
    if (!this.destroyed) this.view.setState({ blips: spots });
  });
  private readonly liqMap = new LiquidationMap();
  private readonly colors: { up: string; down: string; rule: string; guide: string; text: string; font: string };

  private main: MainSeries;
  private mainType: ChartType = 'candles';
  private readonly volume: ISeriesApi<'Histogram', Time>;
  private rsiSeries: ISeriesApi<'Line', Time> | null = null;
  private macdSeries: { line: ISeriesApi<'Line', Time>; signal: ISeriesApi<'Line', Time>; hist: ISeriesApi<'Histogram', Time> } | null =
    null;
  private readonly priceLines = new Map<string, IPriceLine>();
  /** The real last price, marked on a Heikin-Ashi chart. */
  private lastLine: IPriceLine | null = null;

  private inputs: EngineInputs | null = null;
  private bars: readonly Bar[] = [];
  private frame: Frame = EMPTY_FRAME;
  private indicatorKey = '';
  private paneKey = '';
  private draft: Drawing | null = null;
  /** Where in the window the draft's first point was clicked. */
  private draftAt: Spot | null = null;
  /** Where a press began, to tell a click from a drag. */
  private press: { id: number; x: number; y: number } | null = null;
  private baseline: number | null = null;
  private destroyed = false;
  private frameRequest = 0;
  private readonly watcher: ResizeObserver;

  constructor(
    private readonly container: HTMLElement,
    private readonly view: ViewStore,
    private readonly events: EngineEvents,
    private readonly describe: Describe,
    /** The colours of the page's theme. A chart keeps the one it was made with; a new theme gets a new chart. */
    private readonly palette: ChartPalette,
  ) {
    const css = getComputedStyle(container);
    this.colors = {
      up: palette.up,
      down: palette.down,
      rule: palette.rule,
      guide: palette.guide,
      text: palette.text,
      font: `${css.getPropertyValue('--font-geist-mono').trim() || 'ui-monospace'}, ui-monospace, monospace`,
    };
    const { rule, guide, text, font } = this.colors;

    const options: DeepPartial<TimeChartOptions> = {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: text,
        fontFamily: font,
        fontSize: 11,
        attributionLogo: false,
        panes: { enableResize: true, separatorColor: rule, separatorHoverColor: palette.separatorHover },
      },
      grid: {
        vertLines: { color: palette.grid },
        horzLines: { color: palette.grid },
      },
      rightPriceScale: { borderColor: rule, scaleMargins: { top: 0.08, bottom: 0.22 } },
      timeScale: {
        borderColor: rule,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
        tickMarkFormatter: this.clock.tick,
      },
      localization: { timeFormatter: this.clock.label },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: guide, labelBackgroundColor: rule },
        horzLine: { color: guide, labelBackgroundColor: rule },
      },
    };
    // The same object `createChart` builds, with our own reading of time in place of the stock one.
    this.chart = createChartEx<Time, ZonedTime>(container, this.time, options) as IChartApi;

    this.volume = this.chart.addSeries(
      HistogramSeries,
      { priceFormat: { type: 'volume' }, priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false },
      0,
    );
    this.chart.priceScale('vol', 0).applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    this.main = this.createMain('candles');
    this.main.attachPrimitive(this.liqMap);
    this.main.attachPrimitive(this.overlay);
    this.main.attachPrimitive(this.sketch);
    this.main.attachPrimitive(this.blips);

    this.chart.subscribeCrosshairMove(this.onMove);
    container.addEventListener('pointerdown', this.onDown);
    container.addEventListener('pointerup', this.onUp);
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(this.onRange);
    this.watcher = new ResizeObserver(() => this.measurePanes());
    this.watcher.observe(container);
  }

  // -- in ------------------------------------------------------------------

  /** Take new settings and change only what they change. */
  update(next: EngineInputs): void {
    if (this.destroyed) return;
    const prev = this.inputs;
    this.inputs = next;
    // Reading the times afresh: needed when the zone they are labelled in changes.
    let hard = false;

    const daily = isDaily(next.spec);
    const zone: TimeZoneMode = daily ? 'utc' : next.tz;
    if (zone !== this.time.zone || daily !== this.clock.daily || !prev) {
      const changedZone = zone !== this.time.zone;
      this.time.zone = zone;
      this.clock.zone = zone;
      this.clock.daily = daily;
      // Applying options throws away the labels the axis has already written.
      this.chart.applyOptions({ timeScale: { timeVisible: !daily } });
      // Which labels stand out is decided as candles are loaded, so they are loaded again.
      if (changedZone) hard = true;
    }
    const specChanged = !prev || prev.spec !== next.spec;

    if (!prev || prev.precision !== next.precision) {
      this.main.applyOptions({ priceFormat: this.priceFormat() });
      this.macdSeries?.line.applyOptions({ priceFormat: this.priceFormat() });
      this.macdSeries?.signal.applyOptions({ priceFormat: this.priceFormat() });
      this.macdSeries?.hist.applyOptions({ priceFormat: this.priceFormat() });
    }

    const typeChanged = next.type !== this.mainType;

    if (!prev || prev.scale !== next.scale) {
      const mode =
        next.scale === 'log'
          ? PriceScaleMode.Logarithmic
          : next.scale === 'percent'
            ? PriceScaleMode.Percentage
            : PriceScaleMode.Normal;
      this.chart.priceScale('right', 0).applyOptions({ mode });
    }

    const key = JSON.stringify(next.indicators);
    const indicatorsChanged = key !== this.indicatorKey;
    this.indicatorKey = key;

    if (specChanged || typeChanged || indicatorsChanged) this.compute();
    if (typeChanged) this.swapMain(next.type);
    if (indicatorsChanged) {
      this.syncPanes();
      const showVolume = next.indicators.volume.on && !next.indicators.volume.hidden;
      this.volume.applyOptions({ visible: showVolume });
      this.chart.priceScale('right', 0).applyOptions({ scaleMargins: { top: 0.08, bottom: showVolume ? 0.22 : 0.08 } });
    }
    if (hard || typeChanged) this.pushAll(hard);
    else if (indicatorsChanged) this.pushPanes();

    // The terminal builds its list of levels afresh whenever a price moves. Only a list that says
    // something new is acted on, so a quiet chart is not redrawn on every tick.
    if (!prev || typeChanged || !sameLines(prev.lines, next.lines) || !sameLines(prev.orders, next.orders)) this.syncLines();

    if (prev && prev.tool !== next.tool) this.draft = null;
    if (
      !prev ||
      specChanged ||
      prev.drawings !== next.drawings ||
      prev.selected !== next.selected ||
      prev.tool !== next.tool ||
      prev.precision !== next.precision
    ) {
      this.syncSketch();
    }
    if (!prev || specChanged || prev.others !== next.others) this.syncBlips();
    if (!prev || prev.liquidations !== next.liquidations || prev.sample !== next.sample) this.syncLiquidations();
  }

  /** Take the candles from the feed. */
  setBars(bars: readonly Bar[], change: FeedChange, firstChanged: number): void {
    if (this.destroyed || change === 'status') return;
    const before = this.bars.length;
    this.bars = bars;
    if (!this.inputs) return;
    this.compute();
    if (change === 'tail' && before > 0 && this.pushTail(Math.max(0, Math.min(firstChanged, before - 1)))) {
      this.syncSketch();
      this.syncBlips();
      if (this.inputs.sample) this.syncLiquidations();
      return;
    }
    this.pushAll(false);
    if (change === 'reset') {
      this.draft = null;
      if (this.view.getState().hover != null) this.view.setState({ hover: null });
      this.chart.timeScale().scrollToRealTime();
    }
    this.syncSketch();
    this.syncBlips();
    if (this.inputs.sample) this.syncLiquidations();
  }

  // -- actions ---------------------------------------------------------------

  /** Back to the newest candles at the default zoom, with the price axis fitting itself again. */
  resetView(): void {
    if (this.destroyed) return;
    const panes = this.chart.panes().length;
    for (let i = 0; i < panes; i++) this.chart.priceScale('right', i).setAutoScale(true);
    this.chart.timeScale().resetTimeScale();
    this.chart.timeScale().scrollToRealTime();
  }

  /** The chart as a picture, drawings included and the crosshair left out. */
  screenshot(): HTMLCanvasElement | null {
    if (this.destroyed) return null;
    return this.chart.takeScreenshot(true, false);
  }

  /** Drop a half-placed drawing. Says whether there was one. */
  cancelDraft(): boolean {
    if (!this.draft) return false;
    this.draft = null;
    this.syncSketch();
    return true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    cancelAnimationFrame(this.frameRequest);
    this.watcher.disconnect();
    this.chart.unsubscribeCrosshairMove(this.onMove);
    this.container.removeEventListener('pointerdown', this.onDown);
    this.container.removeEventListener('pointerup', this.onUp);
    this.chart.timeScale().unsubscribeVisibleLogicalRangeChange(this.onRange);
    this.priceLines.clear();
    this.chart.remove();
  }

  // -- series ----------------------------------------------------------------

  private priceFormat(): { type: 'price'; precision: number; minMove: number } {
    const precision = Math.max(0, Math.min(12, Math.floor(this.inputs?.precision ?? 2)));
    return { type: 'price', precision, minMove: 1 / 10 ** precision };
  }

  private createMain(type: ChartType): MainSeries {
    const { up, down } = this.colors;
    const priceFormat = this.priceFormat();
    switch (type) {
      case 'bars':
        return this.chart.addSeries(BarSeries, { upColor: up, downColor: down, thinBars: false, priceFormat }, 0);
      case 'line':
        return this.chart.addSeries(LineSeries, { color: this.palette.price, lineWidth: THIN, priceFormat }, 0);
      case 'area':
        return this.chart.addSeries(
          AreaSeries,
          // The same tint top and bottom: a flat wash, not a gradient.
          { lineColor: this.palette.price, lineWidth: THIN, topColor: this.palette.priceFill, bottomColor: this.palette.priceFill, priceFormat },
          0,
        );
      case 'baseline':
        return this.chart.addSeries(
          BaselineSeries,
          {
            baseValue: { type: 'price', price: this.baseline ?? 0 },
            lineWidth: THIN,
            topLineColor: up,
            bottomLineColor: down,
            topFillColor1: `${up}1a`,
            topFillColor2: `${up}1a`,
            bottomFillColor1: `${down}1a`,
            bottomFillColor2: `${down}1a`,
            priceFormat,
          },
          0,
        );
      case 'hollow':
        return this.chart.addSeries(
          CandlestickSeries,
          {
            // A rising candle is an outline: its body is painted in the page's own colour.
            upColor: this.palette.page,
            downColor: down,
            borderVisible: true,
            borderUpColor: up,
            borderDownColor: down,
            wickUpColor: up,
            wickDownColor: down,
            priceFormat,
          },
          0,
        );
      default:
        return this.chart.addSeries(
          CandlestickSeries,
          {
            upColor: up,
            downColor: down,
            wickUpColor: up,
            wickDownColor: down,
            borderVisible: false,
            priceFormat,
            // Averaged candles end on an average, not on the price: `syncLast` marks the real one instead.
            lastValueVisible: type !== 'heikin',
            priceLineVisible: type !== 'heikin',
          },
          0,
        );
    }
  }

  /**
   * A Heikin-Ashi candle closes on an average of its open, high, low and
   * close, which is not what the market last traded at. On that chart the
   * label on the price axis is therefore drawn here, at the real last price.
   */
  private syncLast(): void {
    const last = this.mainType === 'heikin' ? this.bars[this.bars.length - 1] : undefined;
    if (!last) {
      if (this.lastLine) this.main.removePriceLine(this.lastLine);
      this.lastLine = null;
      return;
    }
    const options = {
      price: last.c,
      color: last.c >= last.o ? this.colors.up : this.colors.down,
      lineWidth: 1 as const,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: '',
    };
    if (this.lastLine) this.lastLine.applyOptions(options);
    else this.lastLine = this.main.createPriceLine(options);
  }

  /**
   * Change the chart type. The new series goes in before the old one comes
   * out, so the price pane never stands empty (an empty pane is removed).
   */
  private swapMain(type: ChartType): void {
    const old = this.main;
    this.baseline = this.firstVisibleClose();
    const next = this.createMain(type);
    old.detachPrimitive(this.liqMap);
    old.detachPrimitive(this.overlay);
    old.detachPrimitive(this.sketch);
    old.detachPrimitive(this.blips);
    // Price lines belong to the series they were made on; they are made again by the caller.
    this.priceLines.clear();
    this.lastLine = null;
    this.chart.removeSeries(old);
    this.main = next;
    this.mainType = type;
    next.attachPrimitive(this.liqMap);
    next.attachPrimitive(this.overlay);
    next.attachPrimitive(this.sketch);
    next.attachPrimitive(this.blips);
    // Volume stays behind the price.
    this.volume.setSeriesOrder(0);
  }

  private isOhlc(): boolean {
    return this.mainType === 'candles' || this.mainType === 'hollow' || this.mainType === 'heikin' || this.mainType === 'bars';
  }

  private mainPoint(i: number): Point {
    const b = this.frame.shown[i]!;
    if (this.isOhlc()) return { time: at(b.t), open: b.o, high: b.h, low: b.l, close: b.c };
    return { time: at(b.t), value: b.c };
  }

  private volumePoint(i: number): Value {
    const b = this.bars[i]!;
    // A tint of the candle's colour: hex with an alpha byte.
    return { time: at(b.t), value: b.v, color: `${b.c >= b.o ? this.colors.up : this.colors.down}47` };
  }

  private valuePoint(series: Series | null | undefined, i: number): Value {
    const v = series?.[i];
    const time = at(this.bars[i]!.t);
    return v == null ? { time } : { time, value: v };
  }

  private histPoint(i: number): Value {
    const v = this.frame.macd?.hist[i];
    const time = at(this.bars[i]!.t);
    if (v == null) return { time };
    return { time, value: v, color: `${v >= 0 ? this.colors.up : this.colors.down}59` };
  }

  private each<T>(make: (i: number) => T): T[] {
    const out = new Array<T>(this.bars.length);
    for (let i = 0; i < out.length; i++) out[i] = make(i);
    return out;
  }

  /** Hand every series its whole list. `hard` empties them first, which makes the axis read the times afresh. */
  private pushAll(hard: boolean): void {
    const scale = this.chart.timeScale();
    const range = hard ? scale.getVisibleLogicalRange() : null;
    if (hard) {
      this.main.setData([]);
      this.volume.setData([]);
      this.rsiSeries?.setData([]);
      this.macdSeries?.line.setData([]);
      this.macdSeries?.signal.setData([]);
      this.macdSeries?.hist.setData([]);
    }
    this.main.setData(this.each((i) => this.mainPoint(i)));
    this.volume.setData(this.each((i) => this.volumePoint(i)));
    this.pushPanes();
    if (range && this.bars.length > 0) scale.setVisibleLogicalRange(range);
    this.updateBaseline();
    this.syncLast();
  }

  private pushPanes(): void {
    this.rsiSeries?.setData(this.each((i) => this.valuePoint(this.frame.rsi, i)));
    if (this.macdSeries) {
      this.macdSeries.line.setData(this.each((i) => this.valuePoint(this.frame.macd?.macd, i)));
      this.macdSeries.signal.setData(this.each((i) => this.valuePoint(this.frame.macd?.signal, i)));
      this.macdSeries.hist.setData(this.each((i) => this.histPoint(i)));
    }
  }

  /** Move the last candle, or add the ones after it, without redrawing the rest. False if the library refuses. */
  private pushTail(from: number): boolean {
    try {
      for (let i = from; i < this.bars.length; i++) {
        this.main.update(this.mainPoint(i));
        this.volume.update(this.volumePoint(i));
        this.rsiSeries?.update(this.valuePoint(this.frame.rsi, i));
        if (this.macdSeries) {
          this.macdSeries.line.update(this.valuePoint(this.frame.macd?.macd, i));
          this.macdSeries.signal.update(this.valuePoint(this.frame.macd?.signal, i));
          this.macdSeries.hist.update(this.histPoint(i));
        }
      }
      this.syncLast();
      return true;
    } catch {
      return false;
    }
  }

  // -- indicators ------------------------------------------------------------

  private compute(): void {
    const inputs = this.inputs;
    if (!inputs) return;
    const ind = inputs.indicators;
    const bars = this.bars;
    const closes = bars.map((b) => b.c);
    const frame: Frame = {
      bars,
      shown: inputs.type === 'heikin' ? heikinAshi(bars) : bars,
      ma: ind.ma.map((m) => (m.on ? (m.kind === 'sma' ? sma : ema)(closes, m.length) : null)),
      bb: ind.bb.on ? bollinger(closes, ind.bb.length, ind.bb.mult) : null,
      // A daily candle is a whole session: there is nothing within the day to average.
      vwap: ind.vwap.on && !isDaily(inputs.spec) ? vwap(bars) : null,
      rsi: ind.rsi.on ? rsi(closes, ind.rsi.length) : null,
      macd: ind.macd.on ? macd(closes, MACD_SETTINGS.fast, MACD_SETTINGS.slow, MACD_SETTINGS.signal) : null,
    };
    this.frame = frame;
    this.view.setState({ frame });

    const lines: OverlayLine[] = [];
    let band: OverlayBand | null = null;
    if (frame.bb && !ind.bb.hidden) {
      band = { upper: frame.bb.upper, lower: frame.bb.lower, fill: this.palette.bbFill };
      lines.push({ values: frame.bb.upper, color: this.palette.bb, width: 1 });
      lines.push({ values: frame.bb.mid, color: this.palette.bb, width: 1 });
      lines.push({ values: frame.bb.lower, color: this.palette.bb, width: 1 });
    }
    if (frame.vwap && !ind.vwap.hidden) {
      // Each UTC day's average starts from nothing, so its line is not joined to the day before's.
      const breaks = new Set<number>();
      for (let i = 1; i < bars.length; i++) {
        if (Math.floor(bars[i]!.t / 86_400) !== Math.floor(bars[i - 1]!.t / 86_400)) breaks.add(i);
      }
      lines.push({ values: frame.vwap, color: this.palette.vwap, width: 1.5, dash: [0.5, 3.5], breaks });
    }
    frame.ma.forEach((values, slot) => {
      if (values && !ind.ma[slot]!.hidden) lines.push({ values, color: this.palette.ma[slot]!, width: 1.5 });
    });
    this.overlay.set(lines, band);
  }

  /** Make the RSI and MACD panes match what is switched on: RSI above MACD, each a fraction of the price pane. */
  private syncPanes(): void {
    const ind = this.inputs?.indicators;
    if (!ind) return;
    const want = `${ind.rsi.on ? 'r' : ''}${ind.macd.on ? 'm' : ''}`;
    if (want !== this.paneKey) {
      this.paneKey = want;
      // Taking a pane's last series out removes the pane, so both are rebuilt in order.
      if (this.rsiSeries) this.chart.removeSeries(this.rsiSeries);
      if (this.macdSeries) {
        this.chart.removeSeries(this.macdSeries.line);
        this.chart.removeSeries(this.macdSeries.signal);
        this.chart.removeSeries(this.macdSeries.hist);
      }
      this.rsiSeries = null;
      this.macdSeries = null;
      let pane = 1;
      if (ind.rsi.on) {
        const series = this.chart.addSeries(
          LineSeries,
          {
            color: this.palette.rsi,
            lineWidth: THIN,
            priceLineVisible: false,
            crosshairMarkerVisible: false,
            priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
            // RSI lives between 0 and 100 whatever is on screen.
            autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }),
          },
          pane,
        );
        for (const level of [70, 30]) {
          series.createPriceLine({
            price: level,
            color: this.colors.rule,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: false,
            title: '',
          });
        }
        this.rsiSeries = series;
        pane++;
      }
      if (ind.macd.on) {
        const shared = { priceLineVisible: false, crosshairMarkerVisible: false, priceFormat: this.priceFormat() };
        const hist = this.chart.addSeries(
          HistogramSeries,
          { priceLineVisible: false, lastValueVisible: false, priceFormat: this.priceFormat() },
          pane,
        );
        const line = this.chart.addSeries(LineSeries, { ...shared, color: this.palette.macd, lineWidth: THIN }, pane);
        const signal = this.chart.addSeries(LineSeries, { ...shared, color: this.palette.macdSignal, lineWidth: THIN }, pane);
        this.macdSeries = { line, signal, hist };
      }
      const panes = this.chart.panes();
      panes.forEach((p, i) => {
        p.setStretchFactor(i === 0 ? MAIN_STRETCH : 1);
        // A new pane starts with the price pane's axis settings. Log and percent are for prices only:
        // RSI is already a percentage, and MACD goes below zero, where a log axis cannot follow.
        if (i > 0) {
          this.chart.priceScale('right', i).applyOptions({ mode: PriceScaleMode.Normal, scaleMargins: { top: 0.14, bottom: 0.1 } });
        }
      });
      this.watchPanes();
    }
    this.rsiSeries?.applyOptions({ visible: !ind.rsi.hidden });
    this.macdSeries?.line.applyOptions({ visible: !ind.macd.hidden });
    this.macdSeries?.signal.applyOptions({ visible: !ind.macd.hidden });
    this.macdSeries?.hist.applyOptions({ visible: !ind.macd.hidden });
  }

  /**
   * The legend writes each pane's row at the top of that pane, so it needs to
   * know where the panes start. Pane elements appear a frame after the series
   * that create them, and move when a divider is dragged: both are watched.
   */
  private watchPanes(tries = 0): void {
    cancelAnimationFrame(this.frameRequest);
    this.frameRequest = requestAnimationFrame(() => {
      if (this.destroyed) return;
      const elements = this.chart.panes().map((p) => p.getHTMLElement());
      if (elements.some((el) => el == null) && tries < 20) {
        this.watchPanes(tries + 1);
        return;
      }
      this.watcher.disconnect();
      this.watcher.observe(this.container);
      for (const el of elements) if (el) this.watcher.observe(el);
      this.measurePanes();
    });
  }

  private measurePanes(): void {
    if (this.destroyed) return;
    const panes = this.chart.panes();
    const host = this.container.getBoundingClientRect();
    const top = (index: number): number | null => {
      const el = panes[index]?.getHTMLElement();
      return el ? Math.round(el.getBoundingClientRect().top - host.top) : null;
    };
    const rsiTop = this.rsiSeries ? top(1) : null;
    const macdTop = this.macdSeries ? top(this.rsiSeries ? 2 : 1) : null;
    const now = this.view.getState().panes;
    if (now.rsi !== rsiTop || now.macd !== macdTop) this.view.setState({ panes: { rsi: rsiTop, macd: macdTop } });
  }

  // -- lines -----------------------------------------------------------------

  private syncLines(): void {
    const inputs = this.inputs;
    if (!inputs) return;
    const wanted = new Map<string, { price: number; color: string; title: string; lineStyle: LineStyle }>();
    for (const l of inputs.lines) {
      wanted.set(l.id, { price: l.price, color: l.color, title: l.title, lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Solid });
    }
    for (const o of inputs.orders) {
      wanted.set(`order:${o.id}`, { price: o.price, color: o.color, title: o.title, lineStyle: LineStyle.Dotted });
    }
    for (const [id, line] of this.priceLines) {
      if (!wanted.has(id)) {
        this.main.removePriceLine(line);
        this.priceLines.delete(id);
      }
    }
    for (const [id, w] of wanted) {
      const options = { ...w, lineWidth: 1 as const, axisLabelVisible: true };
      const existing = this.priceLines.get(id);
      if (existing) existing.applyOptions(options);
      else this.priceLines.set(id, this.main.createPriceLine(options));
    }
  }

  // -- baseline --------------------------------------------------------------

  private firstVisibleClose(): number | null {
    const n = this.bars.length;
    if (n === 0) return null;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const first = range ? Math.max(0, Math.min(n - 1, Math.ceil(range.from))) : 0;
    return this.bars[first]!.c;
  }

  /** A baseline chart measures from the first candle on screen: above it is up, below it is down. */
  private updateBaseline(): void {
    if (this.mainType !== 'baseline') return;
    const base = this.firstVisibleClose();
    if (base == null || base === this.baseline) return;
    this.baseline = base;
    (this.main as ISeriesApi<'Baseline', Time>).applyOptions({ baseValue: { type: 'price', price: base } });
  }

  // -- drawings --------------------------------------------------------------

  private syncSketch(): void {
    const inputs = this.inputs;
    if (!inputs) return;
    const precision = this.priceFormat().precision;
    this.sketch.set({
      drawings: inputs.drawings,
      selected: inputs.selected,
      draft: this.draft,
      bars: this.bars,
      seconds: inputs.spec.seconds,
      placing: inputs.tool !== 'cursor',
      price: (p) => p.toLocaleString('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision }),
      describe: (m) => this.describe(m, precision),
      line: this.palette.drawing,
      lineSelected: this.palette.drawingSelected,
      fill: this.palette.drawingFill,
      labelBack: this.palette.plate,
      labelEdge: this.palette.plateEdge,
      labelText: this.palette.plateText,
      font: this.colors.font,
    });
  }

  // -- other traders' trades -------------------------------------------------

  /** Each blip on the candle that holds it. A new candle or a new list places them again. */
  private syncBlips(): void {
    const inputs = this.inputs;
    if (!inputs) return;
    const placed = inputs.others.length > 0 ? placeBlips(inputs.others, this.bars, inputs.spec) : [];
    this.blips.set(placed.length > 0 ? { blips: placed, up: this.colors.up, down: this.colors.down, edge: this.palette.page } : null);
  }

  /** The liquidation map. Real prices go in as they are; made-up ones are moved to the price on screen. */
  private syncLiquidations(): void {
    const inputs = this.inputs;
    if (!inputs) return;
    const last = this.bars[this.bars.length - 1]?.c ?? 0;
    const levels = inputs.sample ? atChartPrice(inputs.liquidations, last) : inputs.liquidations;
    this.liqMap.set(levels.length > 0 ? { levels, color: this.colors.down } : null);
    if (levels.length === 0) this.showLiq(null);
  }

  private showLiq(next: LiqSpot | null): void {
    const now = this.view.getState().liq;
    if (now === next || (now && next && now.x === next.x && now.y === next.y && now.bucket.totalUsd === next.bucket.totalUsd)) return;
    this.view.setState({ liq: next });
  }

  /** The time and price at a place on the price pane, the time snapped to the candle there. */
  private anchorAt(point: Spot): { t: number; p: number } | null {
    const inputs = this.inputs;
    if (!inputs) return null;
    const logical = this.chart.timeScale().coordinateToLogical(point.x);
    const p = this.main.coordinateToPrice(point.y);
    if (logical == null || p == null || !Number.isFinite(p)) return null;
    const t = timeOfIndex(this.bars, logical, inputs.spec.seconds);
    return t == null ? null : { t, p };
  }

  /** A place in the window as a place on the price pane. Null outside it (the axes, the indicator panes). */
  private plotPoint(clientX: number, clientY: number): Spot | null {
    const row = this.chart.panes()[0]?.getHTMLElement();
    if (!row) return null;
    const box = row.getBoundingClientRect();
    const x = clientX - box.left - this.chart.priceScale('left', 0).width();
    const y = clientY - box.top;
    if (x < 0 || y < 0 || x > this.chart.timeScale().width() || y > box.height) return null;
    return { x, y };
  }

  // -- events from the chart -------------------------------------------------

  private readonly onMove = (param: MouseEventParams<Time>): void => {
    if (this.destroyed) return;
    const n = this.bars.length;
    const index = param.point && param.logical != null ? Math.round(param.logical) : null;
    const hover = index != null && index >= 0 && index < n ? index : null;
    if (this.view.getState().hover !== hover) this.view.setState({ hover });
    const onPrice = param.point != null && (param.paneIndex == null || param.paneIndex === 0);
    this.showLiq(onPrice && this.inputs?.tool === 'cursor' ? this.liqMap.at(param.point!.x, param.point!.y) : null);
    // A half-placed drawing follows the pointer while it is over the price pane.
    if (this.draft && param.point && (param.paneIndex == null || param.paneIndex === 0)) {
      const anchor = this.anchorAt(param.point);
      if (anchor && (anchor.t !== this.draft.b.t || anchor.p !== this.draft.b.p)) {
        this.draft = { ...this.draft, b: anchor };
        this.syncSketch();
      }
    }
  };

  /*
   * Clicks are read from the page's own pointer events, not from the
   * library's click event: that one treats two clicks within half a second
   * as an attempt at a double click and drops the second when it lands
   * somewhere else, which is exactly what placing a line quickly looks like.
   */
  private readonly onDown = (e: PointerEvent): void => {
    this.press = e.isPrimary && e.button === 0 ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
  };

  private readonly onUp = (e: PointerEvent): void => {
    const press = this.press;
    this.press = null;
    if (this.destroyed || !press || press.id !== e.pointerId) return;
    // A press that travelled was a drag of the chart, not a click.
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > CLICK_SLOP) return;
    this.click(e.clientX, e.clientY);
  };

  private click(clientX: number, clientY: number): void {
    const inputs = this.inputs;
    if (!inputs) return;
    const point = this.plotPoint(clientX, clientY);
    if (inputs.tool === 'cursor') {
      const hit = point ? this.sketch.hitTest(point.x, point.y) : null;
      const id = hit ? hit.externalId.slice(DRAWING_ID_PREFIX.length) : null;
      if (id !== inputs.selected) this.events.picked(id);
      return;
    }
    const anchor = point ? this.anchorAt(point) : null;
    if (!anchor) return;
    if (this.draft) {
      // A second click on the very spot of the first (a double click) would make a drawing of no size.
      if (this.draftAt && Math.hypot(clientX - this.draftAt.x, clientY - this.draftAt.y) <= CLICK_SLOP) return;
      const done: Drawing = { ...this.draft, id: newDrawingId(), b: anchor };
      this.draft = null;
      this.draftAt = null;
      this.events.placed(done);
    } else if (clicksFor(inputs.tool) === 1) {
      this.events.placed({ id: newDrawingId(), kind: inputs.tool, a: anchor, b: anchor });
    } else {
      this.draft = { id: 'draft', kind: inputs.tool, a: anchor, b: anchor };
      this.draftAt = { x: clientX, y: clientY };
      this.syncSketch();
    }
  }

  private readonly onRange = (range: { from: number; to: number } | null): void => {
    if (this.destroyed || !range) return;
    this.updateBaseline();
    if (this.bars.length > 0 && range.from < NEAR_EDGE) this.events.needOlder();
  };
}
