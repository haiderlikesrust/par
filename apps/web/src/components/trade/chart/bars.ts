import type { Bar } from './types';

/**
 * Reading candles from Orderly and keeping one clean list of them. A chart
 * refuses candles that are out of order or repeated, so everything that
 * arrives (a first page, an older page, a live candle, a re-read of the last
 * few) goes through `mergeBars` and comes out sorted, one candle per start time.
 */

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function column(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Sorted by start time, one candle per start time. When a time repeats, the later one in the list wins. */
export function tidy(bars: readonly Bar[]): Bar[] {
  let sorted = true;
  for (let i = 1; i < bars.length; i++) {
    if (bars[i]!.t <= bars[i - 1]!.t) {
      sorted = false;
      break;
    }
  }
  if (sorted) return bars.slice();
  const byTime = new Map<number, Bar>();
  for (const b of bars) byTime.set(b.t, b);
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/**
 * What the history endpoint answers: one array per field, the same length
 * each, and `s: "ok"`. Anything else (`no_data`, an error body, nonsense)
 * reads as no candles. Rows with a missing or broken number are dropped.
 */
export function parseHistory(payload: unknown): Bar[] {
  if (payload == null || typeof payload !== 'object') return [];
  const j = payload as Record<string, unknown>;
  if (j.s !== 'ok') return [];
  const t = column(j.t);
  const o = column(j.o);
  const h = column(j.h);
  const l = column(j.l);
  const c = column(j.c);
  const v = column(j.v);
  const out: Bar[] = [];
  for (let i = 0; i < t.length; i++) {
    const time = num(t[i]);
    const open = num(o[i]);
    const high = num(h[i]);
    const low = num(l[i]);
    const close = num(c[i]);
    if (time == null || time <= 0 || open == null || high == null || low == null || close == null) continue;
    out.push({ t: Math.floor(time), o: open, h: high, l: low, c: close, v: Math.max(0, num(v[i]) ?? 0) });
  }
  return tidy(out);
}

/** One candle from the live stream (times in milliseconds), or null if it cannot be read. */
export function parseLive(message: unknown): Bar | null {
  if (message == null || typeof message !== 'object') return null;
  const m = message as Record<string, unknown>;
  const start = num(m.startTime);
  const o = num(m.open);
  const h = num(m.high);
  const l = num(m.low);
  const c = num(m.close);
  if (start == null || start <= 0 || o == null || h == null || l == null || c == null) return null;
  return { t: Math.floor(start / 1000), o, h, l, c, v: Math.max(0, num(m.volume) ?? 0) };
}

export function sameBar(a: Bar, b: Bar): boolean {
  return a.t === b.t && a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && a.v === b.v;
}

export interface Merge {
  /** The merged list. It is `prev` itself when nothing changed. */
  bars: readonly Bar[];
  /** Index in `bars` of the first candle that is new or different; `bars.length` when nothing changed. */
  firstChanged: number;
  /** How many candles were added in front of the old first one. */
  prepended: number;
}

/**
 * Lay `incoming` over `prev`: a candle with a start time already known
 * replaces the old one, any other is slotted in by time. `prev` must be
 * tidy; `incoming` may be in any order.
 */
export function mergeBars(prev: readonly Bar[], incoming: readonly Bar[]): Merge {
  const add = tidy(incoming);
  if (add.length === 0) return { bars: prev, firstChanged: prev.length, prepended: 0 };
  if (prev.length === 0) return { bars: add, firstChanged: 0, prepended: 0 };

  const first = prev[0]!.t;
  const out: Bar[] = [];
  let firstChanged = -1;
  let prepended = 0;
  let i = 0;
  let j = 0;
  while (i < prev.length || j < add.length) {
    const p = i < prev.length ? prev[i]! : null;
    const a = j < add.length ? add[j]! : null;
    if (a == null || (p != null && p.t < a.t)) {
      out.push(p!);
      i++;
    } else if (p == null || a.t < p.t) {
      if (firstChanged < 0) firstChanged = out.length;
      if (a.t < first) prepended++;
      out.push(a);
      j++;
    } else {
      // Same start time: the incoming candle is the newer reading.
      if (sameBar(p, a)) {
        out.push(p);
      } else {
        if (firstChanged < 0) firstChanged = out.length;
        out.push(a);
      }
      i++;
      j++;
    }
  }
  if (firstChanged < 0) return { bars: prev, firstChanged: prev.length, prepended: 0 };
  return { bars: out, firstChanged, prepended };
}
