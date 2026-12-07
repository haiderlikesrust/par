import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { browserStorage } from './prefs';
import type { Bar } from './types';

/**
 * Things drawn on the chart by hand: a level, a trend line, a box, a
 * measurement. Each is pinned to times and prices, not to pixels, so it stays
 * on the same candles when the chart is scrolled, zoomed or switched to
 * another candle size. They are kept per market in the browser.
 */

export type DrawingKind = 'hline' | 'trend' | 'rect' | 'measure';
export type Tool = 'cursor' | DrawingKind;

export const TOOLS: readonly { id: Tool; label: string }[] = [
  { id: 'cursor', label: 'Cursor' },
  { id: 'hline', label: 'Horizontal line' },
  { id: 'trend', label: 'Trend line' },
  { id: 'rect', label: 'Rectangle' },
  { id: 'measure', label: 'Measure' },
];

export function toolLabel(kind: Tool): string {
  return TOOLS.find((t) => t.id === kind)?.label ?? '';
}

/** A point on the chart: a time in seconds and a price. */
export interface Anchor {
  t: number;
  p: number;
}

export interface Drawing {
  id: string;
  kind: DrawingKind;
  a: Anchor;
  /** The second point. A horizontal line has only one; there `b` repeats `a`. */
  b: Anchor;
}

/** How many clicks it takes to place one. */
export function clicksFor(kind: DrawingKind): 1 | 2 {
  return kind === 'hline' ? 1 : 2;
}

// ---------------------------------------------------------------------------
// Time on the candle axis
// ---------------------------------------------------------------------------

/**
 * Where a time sits on the candle axis, counted in candles from the first one
 * held: a whole number on a candle's start, a fraction in between, and beyond
 * either end by stepping one candle length at a time.
 */
export function indexOfTime(bars: readonly Bar[], t: number, seconds: number): number {
  const n = bars.length;
  if (n === 0) return 0;
  const first = bars[0]!;
  const last = bars[n - 1]!;
  if (t <= first.t) return (t - first.t) / seconds;
  if (t >= last.t) return n - 1 + (t - last.t) / seconds;
  // The last candle that starts at or before t.
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bars[mid]!.t <= t) lo = mid;
    else hi = mid - 1;
  }
  const here = bars[lo]!;
  const next = bars[lo + 1]!;
  return lo + (t - here.t) / (next.t - here.t);
}

/** The start time of the candle at a whole position on the axis, including positions beyond either end. */
export function timeOfIndex(bars: readonly Bar[], index: number, seconds: number): number | null {
  const n = bars.length;
  if (n === 0) return null;
  const i = Math.round(index);
  if (i < 0) return bars[0]!.t + i * seconds;
  if (i >= n) return bars[n - 1]!.t + (i - (n - 1)) * seconds;
  return bars[i]!.t;
}

// ---------------------------------------------------------------------------
// Geometry on screen
// ---------------------------------------------------------------------------

export interface Pt {
  x: number;
  y: number;
}

export function distanceToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const along = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + along * dx), p.y - (a.y + along * dy));
}

/** What part of a drawing a point is on: one of its two ends, or the rest of it. */
export type Grip = 'a' | 'b' | 'body';

/**
 * Whether the point `p` is on a drawing whose two points are at `a` and `b`
 * on screen, within `reach` pixels.
 */
export function gripAt(kind: DrawingKind, a: Pt, b: Pt, p: Pt, reach = 6): Grip | null {
  if (kind === 'hline') return Math.abs(p.y - a.y) <= reach ? 'body' : null;
  if (Math.hypot(p.x - a.x, p.y - a.y) <= reach + 2) return 'a';
  if (Math.hypot(p.x - b.x, p.y - b.y) <= reach + 2) return 'b';
  if (kind === 'trend') return distanceToSegment(p, a, b) <= reach ? 'body' : null;
  // A box: anywhere inside it, or on its edge.
  const left = Math.min(a.x, b.x) - reach;
  const right = Math.max(a.x, b.x) + reach;
  const top = Math.min(a.y, b.y) - reach;
  const bottom = Math.max(a.y, b.y) + reach;
  return p.x >= left && p.x <= right && p.y >= top && p.y <= bottom ? 'body' : null;
}

export interface Measurement {
  /** Price at the second point minus price at the first. */
  change: number;
  /** The same as a percentage of the first price; null when that price is zero. */
  percent: number | null;
  /** Candles from the first point to the second; negative when measured backwards. */
  bars: number;
  /** Time from the first point to the second, in milliseconds; negative when measured backwards. */
  ms: number;
}

export function measure(a: Anchor, b: Anchor, bars: readonly Bar[], seconds: number): Measurement {
  const change = b.p - a.p;
  return {
    change,
    percent: a.p !== 0 ? (change / a.p) * 100 : null,
    bars: Math.round(indexOfTime(bars, b.t, seconds) - indexOfTime(bars, a.t, seconds)),
    ms: (b.t - a.t) * 1000,
  };
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** No market needs more than this, and a runaway list must not fill the browser's storage. */
export const MAX_DRAWINGS = 200;

const KINDS: readonly DrawingKind[] = ['hline', 'trend', 'rect', 'measure'];

function anchor(v: unknown): Anchor | null {
  if (v == null || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.t !== 'number' || typeof r.p !== 'number' || !Number.isFinite(r.t) || !Number.isFinite(r.p)) return null;
  return { t: r.t, p: r.p };
}

function drawing(v: unknown): Drawing | null {
  if (v == null || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const a = anchor(r.a);
  const b = anchor(r.b) ?? a;
  if (typeof r.id !== 'string' || r.id === '' || !a || !b) return null;
  if (typeof r.kind !== 'string' || !(KINDS as readonly string[]).includes(r.kind)) return null;
  return { id: r.id, kind: r.kind as DrawingKind, a, b };
}

/** Whatever was stored, turned into drawings that are safe to draw. Broken entries are dropped. */
export function sanitizeDrawings(raw: unknown): Record<string, Drawing[]> {
  const out: Record<string, Drawing[]> = {};
  if (raw == null || typeof raw !== 'object') return out;
  for (const [symbol, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const seen = new Set<string>();
    const good: Drawing[] = [];
    for (const item of list) {
      const d = drawing(item);
      if (!d || seen.has(d.id)) continue;
      seen.add(d.id);
      good.push(d);
    }
    if (good.length > 0) out[symbol] = good.slice(-MAX_DRAWINGS);
  }
  return out;
}

export function newDrawingId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

interface DrawingsStore {
  /** Drawings by Orderly's market name. */
  bySymbol: Record<string, Drawing[]>;
  add: (symbol: string, drawing: Drawing) => void;
  /** Replace one drawing with a moved or resized copy. */
  replace: (symbol: string, drawing: Drawing) => void;
  remove: (symbol: string, id: string) => void;
  clear: (symbol: string) => void;
}

export const DRAWINGS_KEY = 'mayday.chart.drawings.v1';

/** A stable empty list, so a market with no drawings does not look changed on every read. */
export const NO_DRAWINGS: readonly Drawing[] = [];

export const useDrawings = create<DrawingsStore>()(
  persist(
    (set) => ({
      bySymbol: {},
      add: (symbol, d) =>
        set((s) => ({ bySymbol: { ...s.bySymbol, [symbol]: [...(s.bySymbol[symbol] ?? []), d].slice(-MAX_DRAWINGS) } })),
      replace: (symbol, d) =>
        set((s) => ({
          bySymbol: { ...s.bySymbol, [symbol]: (s.bySymbol[symbol] ?? []).map((x) => (x.id === d.id ? d : x)) },
        })),
      remove: (symbol, id) =>
        set((s) => ({ bySymbol: { ...s.bySymbol, [symbol]: (s.bySymbol[symbol] ?? []).filter((x) => x.id !== id) } })),
      clear: (symbol) =>
        set((s) => {
          const next = { ...s.bySymbol };
          delete next[symbol];
          return { bySymbol: next };
        }),
    }),
    {
      name: DRAWINGS_KEY,
      version: 1,
      storage: createJSONStorage(() => browserStorage),
      partialize: (s) => ({ bySymbol: s.bySymbol }),
      migrate: (stored) => ({ bySymbol: sanitizeDrawings((stored as { bySymbol?: unknown } | null)?.bySymbol) }),
      merge: (stored, current) => ({
        ...current,
        bySymbol: sanitizeDrawings((stored as { bySymbol?: unknown } | null | undefined)?.bySymbol),
      }),
    },
  ),
);
