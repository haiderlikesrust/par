import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import {
  CHART_TYPES,
  DEFAULT_INTERVAL,
  INTERVALS,
  SCALE_MODES,
  type ChartType,
  type IntervalId,
  type ScaleMode,
  type TimeZoneMode,
} from './types';

/**
 * How the visitor likes the chart: candle size, chart type, price scale, time
 * zone, which indicators are on with what settings, and what is shown of
 * other traders. Kept in the browser, so it is the same for every market and
 * comes back after a reload.
 *
 * Whatever is read back from storage is checked field by field: a value that
 * is missing, of the wrong kind or out of bounds falls back to its default,
 * so an old or hand-edited entry can never break the chart.
 */

export type MaKind = 'sma' | 'ema';

export interface MaPref {
  on: boolean;
  /** On, but not drawn: its row stays in the legend. */
  hidden: boolean;
  kind: MaKind;
  length: number;
}

export interface Toggle {
  on: boolean;
  hidden: boolean;
}

export interface ChartPrefs {
  interval: IntervalId;
  type: ChartType;
  scale: ScaleMode;
  tz: TimeZoneMode;
  ma: [MaPref, MaPref, MaPref];
  bb: Toggle & { length: number; mult: number };
  vwap: Toggle;
  volume: Toggle;
  rsi: Toggle & { length: number };
  macd: Toggle;
  /** Whether the legend lists the indicators or only the price line. */
  legend: boolean;
  /** Whether other Liftd traders' trades are marked on the chart as small blips. Off unless asked for. */
  others: boolean;
  /** Whether other Liftd traders' liquidation prices are drawn as a map along the price axis. Off unless asked for. */
  liquidations: boolean;
  /** Whether a rescue that has just gone out pops up on the trading screen. */
  lifts: boolean;
}

export interface Bound {
  min: number;
  max: number;
  step: number;
}

/** Bounds for every number the visitor can type. */
export const LIMITS = {
  maLength: { min: 2, max: 500, step: 1 },
  bbLength: { min: 2, max: 200, step: 1 },
  bbMult: { min: 0.5, max: 5, step: 0.1 },
  rsiLength: { min: 2, max: 100, step: 1 },
} as const satisfies Record<string, Bound>;

/** MACD is the standard 12, 26, 9 and is not adjustable. */
export const MACD_SETTINGS = { fast: 12, slow: 26, signal: 9 } as const;

export const DEFAULT_PREFS: ChartPrefs = {
  interval: DEFAULT_INTERVAL,
  type: 'candles',
  scale: 'auto',
  tz: 'local',
  ma: [
    { on: false, hidden: false, kind: 'ema', length: 20 },
    { on: false, hidden: false, kind: 'ema', length: 50 },
    { on: false, hidden: false, kind: 'sma', length: 200 },
  ],
  bb: { on: false, hidden: false, length: 20, mult: 2 },
  vwap: { on: false, hidden: false },
  volume: { on: true, hidden: false },
  rsi: { on: false, hidden: false, length: 14 },
  macd: { on: false, hidden: false },
  legend: true,
  others: false,
  liquidations: false,
  lifts: true,
};

/** A number brought inside its bounds and onto its step; the fallback when it is not a number at all. */
export function clampTo(value: unknown, bound: Bound, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  const stepped = Math.round(n / bound.step) * bound.step;
  const clamped = Math.min(bound.max, Math.max(bound.min, stepped));
  // Steps like 0.1 leave binary dust (2.3000000000000003); trim it.
  return Number(clamped.toFixed(6));
}

function record(v: unknown): Record<string, unknown> {
  return v != null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

function flag(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function toggle(v: unknown, fallback: Toggle): Toggle {
  const r = record(v);
  return { on: flag(r.on, fallback.on), hidden: flag(r.hidden, fallback.hidden) };
}

function ma(v: unknown, fallback: MaPref): MaPref {
  const r = record(v);
  return {
    ...toggle(v, fallback),
    kind: oneOf(r.kind, ['sma', 'ema'], fallback.kind),
    length: clampTo(r.length, LIMITS.maLength, fallback.length),
  };
}

/** Whatever was stored, turned into preferences that are safe to use. */
export function sanitizePrefs(raw: unknown): ChartPrefs {
  const r = record(raw);
  const d = DEFAULT_PREFS;
  const slots = Array.isArray(r.ma) ? r.ma : [];
  const bb = record(r.bb);
  const rsi = record(r.rsi);
  return {
    interval: oneOf(
      r.interval,
      INTERVALS.map((i) => i.id),
      d.interval,
    ),
    type: oneOf(
      r.type,
      CHART_TYPES.map((t) => t.id),
      d.type,
    ),
    scale: oneOf(
      r.scale,
      SCALE_MODES.map((m) => m.id),
      d.scale,
    ),
    tz: oneOf(r.tz, ['local', 'utc'], d.tz),
    ma: [ma(slots[0], d.ma[0]), ma(slots[1], d.ma[1]), ma(slots[2], d.ma[2])],
    bb: {
      ...toggle(r.bb, d.bb),
      length: clampTo(bb.length, LIMITS.bbLength, d.bb.length),
      mult: clampTo(bb.mult, LIMITS.bbMult, d.bb.mult),
    },
    vwap: toggle(r.vwap, d.vwap),
    volume: toggle(r.volume, d.volume),
    rsi: { ...toggle(r.rsi, d.rsi), length: clampTo(rsi.length, LIMITS.rsiLength, d.rsi.length) },
    macd: toggle(r.macd, d.macd),
    legend: flag(r.legend, d.legend),
    // Saved before these existed: no such field, so each starts at its default.
    others: flag(r.others, d.others),
    liquidations: flag(r.liquidations, d.liquidations),
    lifts: flag(r.lifts, d.lifts),
  };
}

/** The indicators that can be switched on. The three averages are slots of one kind. */
export type IndicatorId = 'ma0' | 'ma1' | 'ma2' | 'bb' | 'vwap' | 'volume' | 'rsi' | 'macd';

export const INDICATOR_IDS: readonly IndicatorId[] = ['ma0', 'ma1', 'ma2', 'bb', 'vwap', 'volume', 'rsi', 'macd'];

const MA_SLOT: Partial<Record<IndicatorId, 0 | 1 | 2>> = { ma0: 0, ma1: 1, ma2: 2 };

/** Which moving average slot an id names, or null for the other indicators. */
export function maSlot(id: IndicatorId): 0 | 1 | 2 | null {
  return MA_SLOT[id] ?? null;
}

/** The on / hidden pair of any indicator. */
export function toggleOf(prefs: ChartPrefs, id: IndicatorId): Toggle {
  const slot = MA_SLOT[id];
  if (slot != null) return prefs.ma[slot];
  return prefs[id as 'bb' | 'vwap' | 'volume' | 'rsi' | 'macd'];
}

/** An indicator's settings in words, as the legend writes them: "EMA 20", "BB 20, 2", "RSI 14". */
export function indicatorName(prefs: ChartPrefs, id: IndicatorId): string {
  const slot = MA_SLOT[id];
  if (slot != null) return `${prefs.ma[slot].kind.toUpperCase()} ${prefs.ma[slot].length}`;
  switch (id) {
    case 'bb':
      return `BB ${prefs.bb.length}, ${prefs.bb.mult}`;
    case 'vwap':
      return 'VWAP';
    case 'volume':
      return 'Volume';
    case 'rsi':
      return `RSI ${prefs.rsi.length}`;
    default:
      return `MACD ${MACD_SETTINGS.fast}, ${MACD_SETTINGS.slow}, ${MACD_SETTINGS.signal}`;
  }
}

/** Whether an indicator has anything to adjust. */
export function hasSettings(id: IndicatorId): boolean {
  return MA_SLOT[id] != null || id === 'bb' || id === 'rsi';
}

/** Preferences with one indicator's fields changed. */
export function patchIndicator(prefs: ChartPrefs, id: IndicatorId, patch: Record<string, unknown>): ChartPrefs {
  const slot = MA_SLOT[id];
  if (slot != null) {
    const slots = prefs.ma.map((m, i) => (i === slot ? { ...m, ...patch } : m));
    return sanitizePrefs({ ...prefs, ma: slots });
  }
  return sanitizePrefs({ ...prefs, [id]: { ...toggleOf(prefs, id), ...patch } });
}

interface Actions {
  setInterval: (interval: IntervalId) => void;
  setType: (type: ChartType) => void;
  setScale: (scale: ScaleMode) => void;
  setTz: (tz: TimeZoneMode) => void;
  setLegend: (open: boolean) => void;
  setOthers: (on: boolean) => void;
  setLiquidations: (on: boolean) => void;
  setLifts: (on: boolean) => void;
  /** Change some fields of one indicator: `{ on }`, `{ hidden }`, `{ length }`, `{ kind }`, `{ mult }`. */
  setIndicator: (id: IndicatorId, patch: Record<string, unknown>) => void;
}

export type PrefsStore = ChartPrefs & Actions;

/** Only the preferences, without the functions that change them. */
export function prefsOf(s: ChartPrefs): ChartPrefs {
  return {
    interval: s.interval,
    type: s.type,
    scale: s.scale,
    tz: s.tz,
    ma: s.ma,
    bb: s.bb,
    vwap: s.vwap,
    volume: s.volume,
    rsi: s.rsi,
    macd: s.macd,
    legend: s.legend,
    others: s.others,
    liquidations: s.liquidations,
    lifts: s.lifts,
  };
}

/**
 * The browser's storage, or nothing. On the server there is no window, and a
 * private window may refuse storage: in both cases the chart simply runs on
 * its defaults and forgets changes.
 */
export const browserStorage: StateStorage = {
  getItem: (name) => {
    try {
      return typeof window === 'undefined' ? null : window.localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    try {
      if (typeof window !== 'undefined') window.localStorage.setItem(name, value);
    } catch {
      // Storage is full or refused. Nothing to do.
    }
  },
  removeItem: (name) => {
    try {
      if (typeof window !== 'undefined') window.localStorage.removeItem(name);
    } catch {
      // As above.
    }
  },
};

export const PREFS_KEY = 'mayday.chart.v1';

export const useChartPrefs = create<PrefsStore>()(
  persist(
    (set) => ({
      ...DEFAULT_PREFS,
      setInterval: (interval) => set((s) => sanitizePrefs({ ...prefsOf(s), interval })),
      setType: (type) => set((s) => sanitizePrefs({ ...prefsOf(s), type })),
      setScale: (scale) => set((s) => sanitizePrefs({ ...prefsOf(s), scale })),
      setTz: (tz) => set((s) => sanitizePrefs({ ...prefsOf(s), tz })),
      setLegend: (legend) => set((s) => sanitizePrefs({ ...prefsOf(s), legend })),
      setOthers: (others) => set((s) => sanitizePrefs({ ...prefsOf(s), others })),
      setLiquidations: (liquidations) => set((s) => sanitizePrefs({ ...prefsOf(s), liquidations })),
      setLifts: (lifts) => set((s) => sanitizePrefs({ ...prefsOf(s), lifts })),
      setIndicator: (id, patch) => set((s) => patchIndicator(prefsOf(s), id, patch)),
    }),
    {
      name: PREFS_KEY,
      version: 1,
      storage: createJSONStorage(() => browserStorage),
      partialize: (s) => prefsOf(s),
      migrate: (stored) => sanitizePrefs(stored),
      merge: (stored, current) => ({ ...current, ...sanitizePrefs(stored) }),
    },
  ),
);
