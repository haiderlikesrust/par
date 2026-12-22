import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFS,
  LIMITS,
  clampTo,
  patchIndicator,
  prefsOf,
  sanitizePrefs,
  toggleOf,
  useChartPrefs,
} from '../src/components/trade/chart/prefs';

describe('clampTo', () => {
  it('keeps a number that is in bounds and on its step', () => {
    expect(clampTo(20, LIMITS.maLength, 9)).toBe(20);
    expect(clampTo(2.5, LIMITS.bbMult, 2)).toBe(2.5);
  });

  it('pulls a number back inside its bounds', () => {
    expect(clampTo(1, LIMITS.maLength, 9)).toBe(2);
    expect(clampTo(9999, LIMITS.maLength, 9)).toBe(500);
    expect(clampTo(0.1, LIMITS.bbMult, 2)).toBe(0.5);
    expect(clampTo(7, LIMITS.bbMult, 2)).toBe(5);
    expect(clampTo(-14, LIMITS.rsiLength, 14)).toBe(2);
  });

  it('rounds onto the step without leaving binary dust', () => {
    expect(clampTo(20.6, LIMITS.maLength, 9)).toBe(21);
    expect(clampTo(2.34, LIMITS.bbMult, 2)).toBe(2.3);
    expect(clampTo(2.3, LIMITS.bbMult, 2)).toBe(2.3);
  });

  it('reads numbers typed as text, and falls back on anything that is not a number', () => {
    expect(clampTo('50', LIMITS.maLength, 9)).toBe(50);
    expect(clampTo('', LIMITS.maLength, 9)).toBe(9);
    expect(clampTo('abc', LIMITS.maLength, 9)).toBe(9);
    expect(clampTo(Number.NaN, LIMITS.maLength, 9)).toBe(9);
    expect(clampTo(Number.POSITIVE_INFINITY, LIMITS.maLength, 9)).toBe(9);
    expect(clampTo(null, LIMITS.maLength, 9)).toBe(9);
  });
});

describe('sanitizePrefs', () => {
  it('gives the defaults when nothing usable was stored', () => {
    expect(sanitizePrefs(undefined)).toEqual(DEFAULT_PREFS);
    expect(sanitizePrefs(null)).toEqual(DEFAULT_PREFS);
    expect(sanitizePrefs('15m')).toEqual(DEFAULT_PREFS);
    expect(sanitizePrefs([])).toEqual(DEFAULT_PREFS);
  });

  it('keeps every valid choice', () => {
    const stored = {
      interval: '1W',
      type: 'heikin',
      scale: 'log',
      tz: 'utc',
      ma: [
        { on: true, hidden: true, kind: 'sma', length: 9 },
        { on: true, hidden: false, kind: 'ema', length: 21 },
        { on: false, hidden: false, kind: 'ema', length: 100 },
      ],
      bb: { on: true, hidden: false, length: 30, mult: 2.5 },
      vwap: { on: true, hidden: true },
      volume: { on: false, hidden: false },
      rsi: { on: true, hidden: false, length: 7 },
      macd: { on: true, hidden: true },
      legend: false,
      others: true,
      liquidations: true,
      lifts: false,
    };
    expect(sanitizePrefs(stored)).toEqual(stored);
  });

  it('loads preferences saved before other traders\' trades could be shown, with them off', () => {
    const before = { interval: '1h', type: 'line', legend: false, volume: { on: false, hidden: false } };
    const out = sanitizePrefs(before);
    expect(out.others).toBe(false);
    expect(out.interval).toBe('1h');
    expect(out.type).toBe('line');
    expect(out.legend).toBe(false);
    expect(sanitizePrefs({ ...before, others: 'yes' }).others).toBe(false);
    expect(sanitizePrefs({ ...before, others: true }).others).toBe(true);
    // Likewise from before the liquidation map and the rescue pop-ups.
    expect(out.liquidations).toBe(false);
    expect(out.lifts).toBe(true);
    expect(sanitizePrefs({ ...before, liquidations: 1, lifts: false })).toMatchObject({ liquidations: false, lifts: false });
  });

  it('replaces each broken field with its default and leaves the rest alone', () => {
    const out = sanitizePrefs({
      interval: '2h',
      type: 'renko',
      scale: 'percent',
      tz: 'mars',
      ma: [{ on: 'yes', kind: 'wma', length: 100000 }, null],
      bb: { on: true, length: 'x', mult: 99 },
      volume: 'off',
      rsi: { on: true, length: 1.4 },
      legend: 0,
      others: 1,
    });
    expect(out.interval).toBe(DEFAULT_PREFS.interval);
    expect(out.type).toBe(DEFAULT_PREFS.type);
    expect(out.scale).toBe('percent');
    expect(out.tz).toBe('local');
    // Slot 1: the flag and the kind fall back, the length is pulled down to its limit.
    expect(out.ma[0]).toEqual({ on: false, hidden: false, kind: 'ema', length: 500 });
    expect(out.ma[1]).toEqual(DEFAULT_PREFS.ma[1]);
    expect(out.ma[2]).toEqual(DEFAULT_PREFS.ma[2]);
    expect(out.bb).toEqual({ on: true, hidden: false, length: 20, mult: 5 });
    expect(out.volume).toEqual(DEFAULT_PREFS.volume);
    expect(out.rsi).toEqual({ on: true, hidden: false, length: 2 });
    expect(out.macd).toEqual(DEFAULT_PREFS.macd);
    expect(out.legend).toBe(true);
    expect(out.others).toBe(false);
  });
});

describe('patchIndicator', () => {
  it('changes one moving average slot and nothing else', () => {
    const out = patchIndicator(DEFAULT_PREFS, 'ma1', { on: true, kind: 'sma', length: 34 });
    expect(out.ma[1]).toEqual({ on: true, hidden: false, kind: 'sma', length: 34 });
    expect(out.ma[0]).toEqual(DEFAULT_PREFS.ma[0]);
    expect(out.ma[2]).toEqual(DEFAULT_PREFS.ma[2]);
    expect({ ...out, ma: DEFAULT_PREFS.ma }).toEqual(DEFAULT_PREFS);
  });

  it('keeps numbers inside their bounds whatever is passed', () => {
    expect(patchIndicator(DEFAULT_PREFS, 'bb', { mult: 0 }).bb.mult).toBe(0.5);
    expect(patchIndicator(DEFAULT_PREFS, 'rsi', { length: 1000 }).rsi.length).toBe(100);
    expect(patchIndicator(DEFAULT_PREFS, 'ma0', { length: 'ten' }).ma[0].length).toBe(DEFAULT_PREFS.ma[0].length);
  });

  it('reads the on / hidden pair of any indicator', () => {
    const p = patchIndicator(patchIndicator(DEFAULT_PREFS, 'macd', { on: true }), 'ma2', { hidden: true });
    expect(toggleOf(p, 'macd')).toEqual({ on: true, hidden: false });
    expect(toggleOf(p, 'ma2')).toMatchObject({ on: false, hidden: true });
    expect(toggleOf(p, 'volume')).toEqual({ on: true, hidden: false });
  });
});

describe('the store', () => {
  it('starts on the defaults where there is no browser storage, and applies changes through the same checks', () => {
    expect(prefsOf(useChartPrefs.getState())).toEqual(DEFAULT_PREFS);

    useChartPrefs.getState().setInterval('4h');
    useChartPrefs.getState().setType('area');
    useChartPrefs.getState().setScale('log');
    useChartPrefs.getState().setTz('utc');
    useChartPrefs.getState().setIndicator('ma0', { on: true, length: 9999 });
    useChartPrefs.getState().setIndicator('rsi', { on: true });
    useChartPrefs.getState().setOthers(true);

    const s = useChartPrefs.getState();
    expect(s.interval).toBe('4h');
    expect(s.type).toBe('area');
    expect(s.scale).toBe('log');
    expect(s.tz).toBe('utc');
    expect(s.ma[0]).toEqual({ on: true, hidden: false, kind: 'ema', length: 500 });
    expect(s.rsi.on).toBe(true);
    expect(s.others).toBe(true);
    // The functions that change the store are still there after a change.
    expect(typeof s.setIndicator).toBe('function');
  });
});
