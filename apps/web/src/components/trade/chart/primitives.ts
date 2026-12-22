import type {
  AutoscaleInfo,
  IChartApiBase,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  ISeriesPrimitiveAxisView,
  Logical,
  PrimitiveHoveredItem,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts';
import { gripAt, indexOfTime, measure, type Drawing, type Measurement, type Pt } from './drawings';
import { bucketLiquidations, niceStep, type LiqBucket, type LiqLevel } from './liquidations';
import type { PlacedBlip } from './others';
import type { Bar, Series } from './types';

/**
 * The things the chart draws itself on top of the price series, as
 * lightweight-charts "primitives": the indicator lines that share the price
 * axis (moving averages, Bollinger Bands, VWAP), the visitor's drawings,
 * other traders' trades as blips, and the map of their liquidation prices.
 *
 * All hang on the price series and place every point through that series'
 * own price-to-pixel conversion, so they stay on the candles in every price
 * scale mode (auto, log, percent) and for every chart type.
 */

/** The canvas wrapper lightweight-charts hands to a renderer. */
type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];

abstract class Attached implements ISeriesPrimitive<Time> {
  protected chart: IChartApiBase<Time> | null = null;
  protected series: ISeriesApi<SeriesType, Time> | null = null;
  private request: (() => void) | null = null;

  attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this.chart = param.chart;
    this.series = param.series;
    this.request = param.requestUpdate;
  }

  detached(): void {
    this.chart = null;
    this.series = null;
    this.request = null;
  }

  protected redraw(): void {
    this.request?.();
  }

  /**
   * The candle axis as a straight line: the pixel of candle 0 and the pixels
   * from one candle to the next. Any position, whole or fractional, on screen
   * or off, is then `x0 + position * step`.
   */
  protected axis(): { x0: number; step: number } | null {
    const scale = this.chart?.timeScale();
    if (!scale) return null;
    const x0 = scale.logicalToCoordinate(0 as Logical);
    const x1 = scale.logicalToCoordinate(1 as Logical);
    if (x0 == null || x1 == null) return null;
    return { x0, step: x1 - x0 };
  }
}

// ---------------------------------------------------------------------------
// Indicator lines on the price axis
// ---------------------------------------------------------------------------

export interface OverlayLine {
  values: Series;
  color: string;
  width: number;
  dash?: readonly number[];
  /** Candles at which the line starts afresh, not joined to the one before (VWAP at the start of a day). */
  breaks?: ReadonlySet<number>;
}

export interface OverlayBand {
  upper: Series;
  lower: Series;
  fill: string;
}

export class Overlay extends Attached {
  private lines: readonly OverlayLine[] = [];
  private band: OverlayBand | null = null;
  private readonly views: readonly IPrimitivePaneView[] = [
    // The band's fill goes under the grid and the candles; the lines go over them.
    { zOrder: () => 'bottom', renderer: () => ({ draw: (target) => this.drawBand(target) }) },
    { zOrder: () => 'normal', renderer: () => ({ draw: (target) => this.drawLines(target) }) },
  ];

  set(lines: readonly OverlayLine[], band: OverlayBand | null): void {
    this.lines = lines;
    this.band = band;
    this.redraw();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  /** The lines count when the price axis fits itself to what is on screen. */
  autoscaleInfo(start: Logical, end: Logical): AutoscaleInfo | null {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    const from = Math.max(0, Math.floor(start));
    for (const line of this.lines) {
      const to = Math.min(line.values.length - 1, Math.ceil(end));
      for (let i = from; i <= to; i++) {
        const v = line.values[i];
        if (v == null) continue;
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    return min <= max ? { priceRange: { minValue: min, maxValue: max } } : null;
  }

  /** The stretch of candles on screen, one extra on each side so lines run off the edges. */
  private span(length: number): { from: number; to: number } | null {
    const range = this.chart?.timeScale().getVisibleLogicalRange();
    if (!range) return null;
    const from = Math.max(0, Math.floor(range.from) - 1);
    const to = Math.min(length - 1, Math.ceil(range.to) + 1);
    return from <= to ? { from, to } : null;
  }

  private drawLines(target: Target): void {
    const series = this.series;
    const axis = this.axis();
    if (!series || !axis || this.lines.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.save();
      ctx.lineJoin = 'round';
      for (const line of this.lines) {
        const span = this.span(line.values.length);
        if (!span) continue;
        ctx.beginPath();
        let down = false;
        for (let i = span.from; i <= span.to; i++) {
          const v = line.values[i];
          const y = v == null ? null : series.priceToCoordinate(v);
          if (y == null) {
            down = false;
            continue;
          }
          const x = axis.x0 + i * axis.step;
          if (down && !line.breaks?.has(i)) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
          down = true;
        }
        ctx.lineWidth = line.width;
        ctx.strokeStyle = line.color;
        ctx.lineCap = line.dash ? 'round' : 'butt';
        ctx.setLineDash(line.dash ? [...line.dash] : []);
        ctx.stroke();
      }
      ctx.restore();
    });
  }

  private drawBand(target: Target): void {
    const series = this.series;
    const axis = this.axis();
    const band = this.band;
    if (!series || !axis || !band) return;
    const span = this.span(band.upper.length);
    if (!span) return;
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.save();
      ctx.fillStyle = band.fill;
      // One filled shape per unbroken run: along the top, then back along the bottom.
      let run: { x: number; top: number; bottom: number }[] = [];
      const flush = () => {
        if (run.length > 1) {
          ctx.beginPath();
          ctx.moveTo(run[0]!.x, run[0]!.top);
          for (let k = 1; k < run.length; k++) ctx.lineTo(run[k]!.x, run[k]!.top);
          for (let k = run.length - 1; k >= 0; k--) ctx.lineTo(run[k]!.x, run[k]!.bottom);
          ctx.closePath();
          ctx.fill();
        }
        run = [];
      };
      for (let i = span.from; i <= span.to; i++) {
        const u = band.upper[i];
        const l = band.lower[i];
        const top = u == null ? null : series.priceToCoordinate(u);
        const bottom = l == null ? null : series.priceToCoordinate(l);
        if (top == null || bottom == null) flush();
        else run.push({ x: axis.x0 + i * axis.step, top, bottom });
      }
      flush();
      ctx.restore();
    });
  }
}

// ---------------------------------------------------------------------------
// Drawings
// ---------------------------------------------------------------------------

export const DRAWING_ID_PREFIX = 'drawing:';

export interface SketchState {
  drawings: readonly Drawing[];
  selected: string | null;
  /** The drawing being placed: its first point is set, its second follows the pointer. */
  draft: Drawing | null;
  bars: readonly Bar[];
  /** Length of one candle, for placing points beyond the candles held. */
  seconds: number;
  /** While a drawing tool is in hand, existing drawings do not answer the pointer. */
  placing: boolean;
  /** A price as the axis would write it. */
  price: (p: number) => string;
  /** The lines of a measurement's label. */
  describe: (m: Measurement) => string[];
  line: string;
  lineSelected: string;
  fill: string;
  labelBack: string;
  labelEdge: string;
  labelText: string;
  font: string;
}

interface Placed {
  drawing: Drawing;
  a: Pt;
  b: Pt;
}

export class Sketch extends Attached {
  private state: SketchState | null = null;
  private readonly views: readonly IPrimitivePaneView[] = [
    { zOrder: () => 'top', renderer: () => ({ draw: (target) => this.draw(target) }) },
  ];

  set(state: SketchState): void {
    this.state = state;
    this.redraw();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  /** Each horizontal line gets its price written on the axis. */
  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    const s = this.state;
    const series = this.series;
    if (!s || !series) return [];
    const all = s.draft ? [...s.drawings, s.draft] : s.drawings;
    const out: ISeriesPrimitiveAxisView[] = [];
    for (const d of all) {
      if (d.kind !== 'hline') continue;
      const y = series.priceToCoordinate(d.a.p);
      if (y == null) continue;
      const lit = d.id === s.selected;
      out.push({
        coordinate: () => y,
        text: () => s.price(d.a.p),
        textColor: () => s.labelBack,
        backColor: () => (lit ? s.lineSelected : s.line),
      });
    }
    return out;
  }

  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    const s = this.state;
    if (!s || s.placing) return null;
    // The one drawn last is on top, so it answers first.
    for (let i = s.drawings.length - 1; i >= 0; i--) {
      const placed = this.place(s.drawings[i]!);
      if (!placed) continue;
      if (gripAt(placed.drawing.kind, placed.a, placed.b, { x, y }) != null) {
        return { externalId: `${DRAWING_ID_PREFIX}${placed.drawing.id}`, zOrder: 'top', cursorStyle: 'pointer' };
      }
    }
    return null;
  }

  /** Where a drawing's two points are on screen right now. */
  place(drawing: Drawing): Placed | null {
    const s = this.state;
    const series = this.series;
    const axis = this.axis();
    if (!s || !series || !axis) return null;
    const ya = series.priceToCoordinate(drawing.a.p);
    const yb = series.priceToCoordinate(drawing.b.p);
    if (ya == null || yb == null) return null;
    return {
      drawing,
      a: { x: axis.x0 + indexOfTime(s.bars, drawing.a.t, s.seconds) * axis.step, y: ya },
      b: { x: axis.x0 + indexOfTime(s.bars, drawing.b.t, s.seconds) * axis.step, y: yb },
    };
  }

  private draw(target: Target): void {
    const s = this.state;
    if (!s || (s.drawings.length === 0 && !s.draft)) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      for (const d of s.drawings) this.drawOne(ctx, mediaSize.width, mediaSize.height, s, d, d.id === s.selected, false);
      if (s.draft) this.drawOne(ctx, mediaSize.width, mediaSize.height, s, s.draft, false, true);
      ctx.restore();
    });
  }

  private drawOne(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    s: SketchState,
    drawing: Drawing,
    lit: boolean,
    draft: boolean,
  ): void {
    const placed = this.place(drawing);
    if (!placed) return;
    const { a, b } = placed;
    const color = lit ? s.lineSelected : s.line;
    ctx.strokeStyle = color;
    ctx.fillStyle = s.fill;
    ctx.setLineDash(draft ? [4, 3] : []);
    // Whole-pixel lines are drawn through the middle of a pixel so they stay one pixel wide.
    const crisp = (v: number) => Math.round(v) + 0.5;

    if (drawing.kind === 'hline') {
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, crisp(a.y));
      ctx.lineTo(width, crisp(a.y));
      ctx.stroke();
      if (lit) this.handle(ctx, s, { x: Math.round(width / 2), y: a.y });
      return;
    }

    if (drawing.kind === 'trend') {
      ctx.lineWidth = 1.5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    } else {
      const left = crisp(Math.min(a.x, b.x));
      const top = crisp(Math.min(a.y, b.y));
      const w = Math.round(Math.abs(b.x - a.x));
      const h = Math.round(Math.abs(b.y - a.y));
      ctx.lineWidth = 1;
      ctx.fillRect(left, top, w, h);
      ctx.strokeRect(left, top, w, h);
      if (drawing.kind === 'measure') {
        this.label(ctx, width, height, s, s.describe(measure(drawing.a, drawing.b, s.bars, s.seconds)), a, b);
      }
    }
    if (lit) {
      this.handle(ctx, s, a);
      this.handle(ctx, s, b);
    }
  }

  private handle(ctx: CanvasRenderingContext2D, s: SketchState, at: Pt): void {
    ctx.save();
    ctx.setLineDash([]);
    ctx.fillStyle = s.labelBack;
    ctx.strokeStyle = s.lineSelected;
    ctx.lineWidth = 1;
    const x = Math.round(at.x) - 3.5;
    const y = Math.round(at.y) - 3.5;
    ctx.fillRect(x, y, 7, 7);
    ctx.strokeRect(x, y, 7, 7);
    ctx.restore();
  }

  /** A small plate with the measurement, past the end of the box it describes and kept on screen. */
  private label(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    s: SketchState,
    lines: string[],
    a: Pt,
    b: Pt,
  ): void {
    if (lines.length === 0) return;
    ctx.save();
    ctx.setLineDash([]);
    ctx.font = `11px ${s.font}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    const padX = 8;
    const lineH = 15;
    const w = Math.ceil(Math.max(...lines.map((l) => ctx.measureText(l).width))) + padX * 2;
    const h = lines.length * lineH + 8;
    const mid = (a.x + b.x) / 2;
    const below = b.y >= a.y;
    let x = Math.round(mid - w / 2);
    let y = Math.round(below ? Math.max(a.y, b.y) + 8 : Math.min(a.y, b.y) - 8 - h);
    x = Math.max(4, Math.min(width - w - 4, x));
    y = Math.max(4, Math.min(height - h - 4, y));
    ctx.fillStyle = s.labelBack;
    ctx.strokeStyle = s.labelEdge;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x + 0.5, y + 0.5, w, h, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = s.labelText;
    lines.forEach((text, i) => ctx.fillText(text, x + w / 2, y + 4 + lineH * i + lineH / 2));
    ctx.restore();
  }
}

// ---------------------------------------------------------------------------
// Other traders' trades
// ---------------------------------------------------------------------------

/** A blip where it is drawn: the middle of its dot, in pixels from the chart's top left corner. */
export interface BlipSpot {
  blip: PlacedBlip;
  x: number;
  y: number;
}

export interface BlipsState {
  blips: readonly PlacedBlip[];
  up: string;
  down: string;
  /** The thin ring round each dot, so dots stand apart from the candles and from each other. */
  edge: string;
}

function sameSpots(a: readonly BlipSpot[], b: readonly BlipSpot[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.blip.id !== y.blip.id || x.x !== y.x || x.y !== y.y || x.blip.d !== y.blip.d) return false;
  }
  return true;
}

/**
 * Other traders' trades, as dots at their candle and price. They are drawn on
 * the canvas, so they move with the candles in every frame; and where each
 * one landed is handed back (`onSpots`), only when that changes, so the page
 * can lay something to hover, focus and click over each dot.
 */
export class Blips extends Attached {
  private state: BlipsState | null = null;
  private last: readonly BlipSpot[] = [];
  private readonly views: readonly IPrimitivePaneView[] = [
    { zOrder: () => 'top', renderer: () => ({ draw: (target) => this.draw(target) }) },
  ];

  constructor(private readonly onSpots: (spots: readonly BlipSpot[]) => void) {
    super();
  }

  set(state: BlipsState | null): void {
    this.state = state && state.blips.length > 0 ? state : null;
    if (!this.state) this.publish([]);
    this.redraw();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  private publish(spots: readonly BlipSpot[]): void {
    if (sameSpots(spots, this.last)) return;
    this.last = spots;
    this.onSpots(spots);
  }

  private draw(target: Target): void {
    const s = this.state;
    const series = this.series;
    const axis = this.axis();
    if (!s || !series || !axis) {
      this.publish([]);
      return;
    }
    // The pane's canvas starts where the left price axis ends; that axis is hidden, but it is asked anyway.
    const left = this.chart?.priceScale('left').width() ?? 0;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const spots: BlipSpot[] = [];
      ctx.save();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = s.edge;
      // The list is newest first: drawn from the far end, the newest lands on top.
      for (let i = s.blips.length - 1; i >= 0; i--) {
        const b = s.blips[i]!;
        const r = b.d / 2;
        const x = axis.x0 + b.index * axis.step;
        const y = series.priceToCoordinate(b.px);
        if (y == null || x < -r || x > mediaSize.width + r || y < -r || y > mediaSize.height + r) continue;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.globalAlpha = 0.8;
        ctx.fillStyle = b.tone === 'up' ? s.up : s.down;
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.stroke();
        spots.push({ blip: b, x: Math.round(x + left), y: Math.round(y) });
      }
      ctx.restore();
      this.publish(spots);
    });
  }
}

// ---------------------------------------------------------------------------
// The liquidation map
// ---------------------------------------------------------------------------

export interface LiqMapState {
  levels: readonly LiqLevel[];
  color: string;
}

/** The bar under the pointer: what it adds up to, and where its left end is, in pixels from the chart's top left corner. */
export interface LiqSpot {
  bucket: LiqBucket;
  x: number;
  y: number;
}

/** About how tall one bar is, in pixels. Prices are grouped so that bars come out near this at any zoom. */
const LIQ_ROW = 11;
/** The longest bar: this share of the chart's width, and never more than this many pixels. */
const LIQ_REACH = 0.26;
const LIQ_MAX = 170;
/** A bar is never shorter than this, so a small group is still there to see. */
const LIQ_MIN = 6;
/** A group at least this large, next to the largest one on screen, also washes its price right across the chart. */
const LIQ_LOUD = 0.6;

interface LiqBar {
  bucket: LiqBucket;
  top: number;
  height: number;
  length: number;
  share: number;
}

/**
 * Where other traders would be liquidated: bars growing in from the price
 * axis, longer where more dollars sit. They lie under the candles and never
 * count when the price axis fits itself, so switching the map on does not
 * move the chart.
 */
export class LiquidationMap extends Attached {
  private state: LiqMapState | null = null;
  private bars: readonly LiqBar[] = [];
  private width = 0;
  private readonly views: readonly IPrimitivePaneView[] = [
    { zOrder: () => 'bottom', renderer: () => ({ draw: (target) => this.draw(target) }) },
  ];

  set(state: LiqMapState | null): void {
    this.state = state && state.levels.length > 0 ? state : null;
    if (!this.state) this.bars = [];
    this.redraw();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  /** The bar at a place on the price pane. Anywhere on its row counts, as far in as the longest bar reaches. */
  at(x: number, y: number): LiqSpot | null {
    if (this.bars.length === 0 || x > this.width || x < this.width - this.reach(this.width)) return null;
    const bar = this.bars.find((b) => y >= b.top && y < b.top + b.height);
    if (!bar) return null;
    const left = this.chart?.priceScale('left').width() ?? 0;
    return { bucket: bar.bucket, x: Math.round(left + this.width - bar.length), y: Math.round(bar.top + bar.height / 2) };
  }

  private reach(width: number): number {
    return Math.min(LIQ_MAX, width * LIQ_REACH);
  }

  /** The bars that are on screen, grouped as finely as the zoom allows. */
  private layout(width: number, height: number): LiqBar[] {
    const s = this.state;
    const series = this.series;
    if (!s || !series || height <= 0) return [];
    const top = series.coordinateToPrice(0);
    const bottom = series.coordinateToPrice(height);
    if (top == null || bottom == null) return [];
    const step = niceStep((Math.abs(top - bottom) * LIQ_ROW) / height);
    const found: Omit<LiqBar, 'length' | 'share'>[] = [];
    let max = 0;
    for (const bucket of bucketLiquidations(s.levels, step)) {
      const y1 = series.priceToCoordinate(bucket.hi);
      const y2 = series.priceToCoordinate(bucket.lo);
      if (y1 == null || y2 == null || y2 < 0 || y1 > height) continue;
      found.push({ bucket, top: y1, height: Math.max(2, y2 - y1) });
      if (bucket.totalUsd > max) max = bucket.totalUsd;
    }
    const reach = this.reach(width);
    return found.map((b) => {
      const share = max > 0 ? b.bucket.totalUsd / max : 0;
      return { ...b, share, length: Math.max(LIQ_MIN, share * reach) };
    });
  }

  private draw(target: Target): void {
    const s = this.state;
    if (!s) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const { width, height } = mediaSize;
      this.width = width;
      this.bars = this.layout(width, height);
      ctx.save();
      ctx.fillStyle = s.color;
      for (const b of this.bars) {
        if (b.share >= LIQ_LOUD) {
          ctx.globalAlpha = 0.05;
          ctx.fillRect(0, b.top, width - b.length, b.height);
        }
        ctx.globalAlpha = 0.16 + 0.2 * b.share;
        ctx.beginPath();
        // A hair of space between rows; rounded where the bar ends, square where it meets the axis.
        const h = Math.max(1.5, b.height - 1.5);
        const r = Math.min(4, h / 2);
        ctx.roundRect(width - b.length, b.top + (b.height - h) / 2, b.length, h, [r, 0, 0, r]);
        ctx.fill();
      }
      ctx.restore();
    });
  }
}
