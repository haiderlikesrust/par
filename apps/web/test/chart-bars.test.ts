import { describe, expect, it } from 'vitest';
import { mergeBars, parseHistory, parseLive, tidy } from '../src/components/trade/chart/bars';
import type { Bar } from '../src/components/trade/chart/types';

function bar(t: number, c = t, v = 1): Bar {
  return { t, o: c, h: c + 1, l: c - 1, c, v };
}

describe('parseHistory', () => {
  it('reads one array per field into candles', () => {
    const out = parseHistory({ s: 'ok', t: [60, 120], o: [1, 2], h: [3, 4], l: [0.5, 1.5], c: [2, 3], v: [10, 20] });
    expect(out).toEqual([
      { t: 60, o: 1, h: 3, l: 0.5, c: 2, v: 10 },
      { t: 120, o: 2, h: 4, l: 1.5, c: 3, v: 20 },
    ]);
  });

  it('reads "nothing there" and nonsense as no candles', () => {
    expect(parseHistory({ s: 'no_data', t: [], o: [], h: [], l: [], c: [], v: [] })).toEqual([]);
    expect(parseHistory({ s: 'error', errmsg: 'bad symbol' })).toEqual([]);
    expect(parseHistory(null)).toEqual([]);
    expect(parseHistory('ok')).toEqual([]);
    expect(parseHistory({ s: 'ok' })).toEqual([]);
  });

  it('sorts, keeps one candle per start time, and drops rows with a broken number', () => {
    const out = parseHistory({
      s: 'ok',
      t: [180, 60, 120, 120, 240],
      o: [3, 1, 2, 2.5, 4],
      h: [3, 1, 2, 2.5, null],
      l: [3, 1, 2, 2.5, 4],
      c: [3, 1, 2, 2.5, 4],
      v: [1, 1, 1, 1, 1],
    });
    // 240 has no high, so it goes. Of the two candles at 120 the later one in the answer wins.
    expect(out.map((b) => [b.t, b.c])).toEqual([
      [60, 1],
      [120, 2.5],
      [180, 3],
    ]);
  });

  it('accepts numbers sent as text and treats a missing volume as zero', () => {
    const out = parseHistory({ s: 'ok', t: [60], o: ['1.5'], h: ['2'], l: ['1'], c: ['1.75'] });
    expect(out).toEqual([{ t: 60, o: 1.5, h: 2, l: 1, c: 1.75, v: 0 }]);
  });
});

describe('parseLive', () => {
  it('reads a stream candle, turning milliseconds into seconds', () => {
    const out = parseLive({ open: 10, close: 11, high: 12, low: 9, volume: 5, amount: 55, startTime: 1_700_000_040_000 });
    expect(out).toEqual({ t: 1_700_000_040, o: 10, h: 12, l: 9, c: 11, v: 5 });
  });

  it('refuses a message without a start time or with a broken price', () => {
    expect(parseLive({ open: 10, close: 11, high: 12, low: 9, volume: 5 })).toBeNull();
    expect(parseLive({ open: 'x', close: 11, high: 12, low: 9, volume: 5, startTime: 1000 })).toBeNull();
    expect(parseLive(undefined)).toBeNull();
  });
});

describe('tidy', () => {
  it('returns a sorted list with one candle per start time', () => {
    expect(tidy([bar(3), bar(1), bar(2, 20), bar(2, 21)]).map((b) => [b.t, b.c])).toEqual([
      [1, 1],
      [2, 21],
      [3, 3],
    ]);
  });
});

describe('mergeBars', () => {
  const prev = [bar(10), bar(20), bar(30)];

  it('takes the incoming list whole when there was nothing before', () => {
    const m = mergeBars([], [bar(20), bar(10)]);
    expect(m.bars.map((b) => b.t)).toEqual([10, 20]);
    expect(m.firstChanged).toBe(0);
    expect(m.prepended).toBe(0);
  });

  it('hands back the same list when nothing is new', () => {
    const same = mergeBars(prev, [bar(30)]);
    expect(same.bars).toBe(prev);
    expect(same.firstChanged).toBe(3);
    expect(same.prepended).toBe(0);
    expect(mergeBars(prev, []).bars).toBe(prev);
  });

  it('replaces the last candle when the live one has moved', () => {
    const m = mergeBars(prev, [bar(30, 31)]);
    expect(m.bars.map((b) => [b.t, b.c])).toEqual([
      [10, 10],
      [20, 20],
      [30, 31],
    ]);
    expect(m.firstChanged).toBe(2);
    expect(m.prepended).toBe(0);
    // The untouched candles are the same objects as before.
    expect(m.bars[0]).toBe(prev[0]);
  });

  it('adds a new candle at the end', () => {
    const m = mergeBars(prev, [bar(40)]);
    expect(m.bars.map((b) => b.t)).toEqual([10, 20, 30, 40]);
    expect(m.firstChanged).toBe(3);
    expect(m.prepended).toBe(0);
  });

  it('closes the last candle and opens the next in one go', () => {
    const m = mergeBars(prev, [bar(30, 33), bar(40)]);
    expect(m.bars.map((b) => [b.t, b.c])).toEqual([
      [10, 10],
      [20, 20],
      [30, 33],
      [40, 40],
    ]);
    expect(m.firstChanged).toBe(2);
  });

  it('puts an older page in front and counts it', () => {
    const m = mergeBars(prev, [bar(-10), bar(0)]);
    expect(m.bars.map((b) => b.t)).toEqual([-10, 0, 10, 20, 30]);
    expect(m.firstChanged).toBe(0);
    expect(m.prepended).toBe(2);
  });

  it('does not repeat a candle that an older page shares with what is already there', () => {
    const m = mergeBars(prev, [bar(0), bar(10)]);
    expect(m.bars.map((b) => b.t)).toEqual([0, 10, 20, 30]);
    expect(m.prepended).toBe(1);
    expect(m.firstChanged).toBe(0);
  });

  it('fills a gap in the middle and corrects a candle there', () => {
    const m = mergeBars(prev, [bar(25), bar(20, 22)]);
    expect(m.bars.map((b) => [b.t, b.c])).toEqual([
      [10, 10],
      [20, 22],
      [25, 25],
      [30, 30],
    ]);
    expect(m.firstChanged).toBe(1);
    expect(m.prepended).toBe(0);
  });
});
