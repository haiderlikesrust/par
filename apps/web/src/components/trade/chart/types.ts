/**
 * Shapes shared by the chart's parts. Nothing here touches the browser or the
 * exchange, so the maths and the data handling can be tested on their own.
 */

/** One candle. */
export interface Bar {
  /** Start of the candle, in seconds (UTC). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** A price level the terminal asks the chart to mark: entry, liquidation, the Mayday line. */
export interface ChartLine {
  id: string;
  price: number;
  title: string;
  color: string;
  dashed?: boolean;
}

/**
 * Whether two lists mark the same levels in the same order. The terminal
 * builds its list afresh every time a price moves, so "is this a different
 * list" is the wrong question; this is the right one.
 */
export function sameLines(a: readonly ChartLine[], b: readonly ChartLine[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.price !== y.price || x.title !== y.title || x.color !== y.color || !!x.dashed !== !!y.dashed) return false;
  }
  return true;
}

export type IntervalId = '1m' | '5m' | '15m' | '30m' | '1h' | '4h' | '12h' | '1D' | '1W' | '1M';

export interface IntervalSpec {
  /** What the toolbar shows, and what is saved. */
  id: IntervalId;
  /** Orderly's name for this size on its history endpoint. */
  resolution: string;
  /** Orderly's name for this size on its live stream: `SYMBOL@kline_{stream}`. */
  stream: string;
  /** Length of one candle in seconds. A month is counted as 30 days where a round number is needed. */
  seconds: number;
  /** For menus and captions. */
  words: string;
}

/**
 * Candle sizes. The history endpoint and the live stream each have their own
 * name for a size; both sets were found by asking Orderly and seeing which
 * names answer with data.
 */
export const INTERVALS: readonly IntervalSpec[] = [
  { id: '1m', resolution: '1', stream: '1m', seconds: 60, words: '1 minute' },
  { id: '5m', resolution: '5', stream: '5m', seconds: 300, words: '5 minutes' },
  { id: '15m', resolution: '15', stream: '15m', seconds: 900, words: '15 minutes' },
  { id: '30m', resolution: '30', stream: '30m', seconds: 1_800, words: '30 minutes' },
  { id: '1h', resolution: '60', stream: '1h', seconds: 3_600, words: '1 hour' },
  { id: '4h', resolution: '4h', stream: '4h', seconds: 14_400, words: '4 hours' },
  { id: '12h', resolution: '12h', stream: '12h', seconds: 43_200, words: '12 hours' },
  { id: '1D', resolution: '1D', stream: '1d', seconds: 86_400, words: '1 day' },
  { id: '1W', resolution: '1W', stream: '1w', seconds: 604_800, words: '1 week' },
  { id: '1M', resolution: '1M', stream: '1M', seconds: 2_592_000, words: '1 month' },
];

export const DEFAULT_INTERVAL: IntervalId = '15m';

export function intervalOf(id: IntervalId): IntervalSpec {
  return INTERVALS.find((i) => i.id === id) ?? INTERVALS[2]!;
}

/** True for candles of a day or longer: they start at midnight UTC and are labelled by date. */
export function isDaily(spec: IntervalSpec): boolean {
  return spec.seconds >= 86_400;
}

/** When the candle that starts at `t` closes, in seconds. Months are as long as the calendar says. */
export function barEnd(t: number, spec: IntervalSpec): number {
  if (spec.id !== '1M') return t + spec.seconds;
  const d = new Date(t * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000;
}

export type ChartType = 'candles' | 'hollow' | 'heikin' | 'bars' | 'line' | 'area' | 'baseline';

export const CHART_TYPES: readonly { id: ChartType; label: string }[] = [
  { id: 'candles', label: 'Candles' },
  { id: 'hollow', label: 'Hollow candles' },
  { id: 'heikin', label: 'Heikin-Ashi' },
  { id: 'bars', label: 'Bars' },
  { id: 'line', label: 'Line' },
  { id: 'area', label: 'Area' },
  { id: 'baseline', label: 'Baseline' },
];

export type ScaleMode = 'auto' | 'log' | 'percent';

export const SCALE_MODES: readonly { id: ScaleMode; label: string; short: string }[] = [
  { id: 'auto', label: 'Auto', short: 'Auto' },
  { id: 'log', label: 'Log', short: 'Log' },
  { id: 'percent', label: 'Percent', short: '%' },
];

export type TimeZoneMode = 'local' | 'utc';

/** A list of numbers lined up with the candles; null where there is not enough data yet. */
export type Series = (number | null)[];
