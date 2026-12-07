import type { Bar, Series } from './types';

/**
 * The chart's indicator maths. Each function takes the candles (or their
 * closes) and returns a list of the same length, with null where there is not
 * yet enough data. The definitions are the textbook ones:
 *
 * - SMA: the plain mean of the last `length` closes.
 * - EMA: starts as the SMA of the first `length` closes, then each step moves
 *   2 / (length + 1) of the way towards the new close.
 * - Bollinger Bands: the SMA, plus and minus `mult` standard deviations of the
 *   same window (the population deviation: divide by `length`).
 * - VWAP: the volume-weighted mean of the typical price (high + low + close) / 3,
 *   started again at each midnight UTC.
 * - RSI: Wilder's. The first average gain and loss are plain means of the
 *   first `length` changes; after that each is smoothed by 1 / length. With no
 *   losses at all it reads 100; a market that has not moved at all reads 50.
 * - MACD: fast EMA minus slow EMA, a signal line that is an EMA of that, and
 *   their difference as the histogram.
 * - Heikin-Ashi: averaged candles. Close is the mean of the four prices, open
 *   is the middle of the previous averaged candle's body.
 */

function blank(n: number): Series {
  return new Array<number | null>(n).fill(null);
}

function whole(length: number): number {
  return Math.max(1, Math.floor(length));
}

export function sma(values: readonly number[], length: number): Series {
  const n = whole(length);
  const out = blank(values.length);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= n) sum -= values[i - n]!;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

export function ema(values: readonly number[], length: number): Series {
  const n = whole(length);
  const out = blank(values.length);
  if (values.length < n) return out;
  const k = 2 / (n + 1);
  let seed = 0;
  for (let i = 0; i < n; i++) seed += values[i]!;
  let prev = seed / n;
  out[n - 1] = prev;
  for (let i = n; i < values.length; i++) {
    prev = (values[i]! - prev) * k + prev;
    out[i] = prev;
  }
  return out;
}

export interface Bands {
  mid: Series;
  upper: Series;
  lower: Series;
}

export function bollinger(values: readonly number[], length: number, mult: number): Bands {
  const n = whole(length);
  const mid = blank(values.length);
  const upper = blank(values.length);
  const lower = blank(values.length);
  for (let i = n - 1; i < values.length; i++) {
    let sum = 0;
    for (let j = i - n + 1; j <= i; j++) sum += values[j]!;
    const mean = sum / n;
    let squares = 0;
    for (let j = i - n + 1; j <= i; j++) {
      const d = values[j]! - mean;
      squares += d * d;
    }
    const spread = Math.sqrt(squares / n) * mult;
    mid[i] = mean;
    upper[i] = mean + spread;
    lower[i] = mean - spread;
  }
  return { mid, upper, lower };
}

const DAY = 86_400;

export function vwap(bars: readonly Bar[]): Series {
  const out = blank(bars.length);
  let day = Number.NaN;
  let priceVolume = 0;
  let volume = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    const d = Math.floor(b.t / DAY);
    if (d !== day) {
      day = d;
      priceVolume = 0;
      volume = 0;
    }
    priceVolume += ((b.h + b.l + b.c) / 3) * b.v;
    volume += b.v;
    // Until something has traded today there is no average to show.
    out[i] = volume > 0 ? priceVolume / volume : null;
  }
  return out;
}

export function rsi(values: readonly number[], length: number): Series {
  const n = whole(length);
  const out = blank(values.length);
  if (values.length <= n) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const change = values[i]! - values[i - 1]!;
    if (change > 0) gain += change;
    else loss -= change;
  }
  gain /= n;
  loss /= n;
  const strength = (g: number, l: number) => (l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l));
  out[n] = strength(gain, loss);
  for (let i = n + 1; i < values.length; i++) {
    const change = values[i]! - values[i - 1]!;
    gain = (gain * (n - 1) + (change > 0 ? change : 0)) / n;
    loss = (loss * (n - 1) + (change < 0 ? -change : 0)) / n;
    out[i] = strength(gain, loss);
  }
  return out;
}

export interface Macd {
  macd: Series;
  signal: Series;
  hist: Series;
}

export function macd(values: readonly number[], fast = 12, slow = 26, signal = 9): Macd {
  const quick = ema(values, fast);
  const steady = ema(values, slow);
  const line = blank(values.length);
  const start = Math.max(whole(fast), whole(slow)) - 1;
  const known: number[] = [];
  for (let i = start; i < values.length; i++) {
    const q = quick[i];
    const s = steady[i];
    if (q == null || s == null) continue;
    line[i] = q - s;
    known.push(q - s);
  }
  // The signal line is an EMA of the MACD line, counted from where that line begins.
  const smoothed = ema(known, signal);
  const sig = blank(values.length);
  const hist = blank(values.length);
  for (let i = 0; i < smoothed.length; i++) {
    const s = smoothed[i];
    const m = line[start + i];
    if (s == null || m == null) continue;
    sig[start + i] = s;
    hist[start + i] = m - s;
  }
  return { macd: line, signal: sig, hist };
}

export function heikinAshi(bars: readonly Bar[]): Bar[] {
  const out: Bar[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    const prev = out[i - 1];
    const c = (b.o + b.h + b.l + b.c) / 4;
    const o = prev ? (prev.o + prev.c) / 2 : (b.o + b.c) / 2;
    out.push({ t: b.t, o, h: Math.max(b.h, o, c), l: Math.min(b.l, o, c), c, v: b.v });
  }
  return out;
}
