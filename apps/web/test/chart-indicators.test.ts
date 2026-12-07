import { describe, expect, it } from 'vitest';
import { bollinger, ema, heikinAshi, macd, rsi, sma, vwap } from '../src/components/trade/chart/indicators';
import type { Bar } from '../src/components/trade/chart/types';

/**
 * Every expected number here was worked out by hand (the working is in the
 * comments), not produced by the code under test.
 */

const DAY = 86_400;

function bar(t: number, o: number, h: number, l: number, c: number, v = 0): Bar {
  return { t, o, h, l, c, v };
}

describe('sma', () => {
  it('is the mean of the last `length` values, and empty before that', () => {
    // (1+2+3)/3 = 2, (2+3+4)/3 = 3, (3+4+5)/3 = 4
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
  });

  it('is the value itself at length 1, and all empty when there are too few values', () => {
    expect(sma([7, 9], 1)).toEqual([7, 9]);
    expect(sma([7, 9], 3)).toEqual([null, null]);
  });
});

describe('ema', () => {
  it('starts as the mean of the first `length` values, then moves 2/(length+1) of the way each step', () => {
    // seed (2+4+6)/3 = 4; k = 2/4 = 0.5; (8-4)*0.5+4 = 6; (10-6)*0.5+6 = 8
    expect(ema([2, 4, 6, 8, 10], 3)).toEqual([null, null, 4, 6, 8]);
  });

  it('works on fractions', () => {
    // length 2: k = 2/3. seed (1+3)/2 = 2; (2-2)*2/3+2 = 2; (6-2)*2/3+2 = 14/3;
    // (5-14/3)*2/3+14/3 = 44/9; (9-44/9)*2/3+44/9 = 206/27
    const out = ema([1, 3, 2, 6, 5, 9], 2);
    expect(out[0]).toBeNull();
    expect(out[1]).toBeCloseTo(2, 12);
    expect(out[2]).toBeCloseTo(2, 12);
    expect(out[3]).toBeCloseTo(14 / 3, 12);
    expect(out[4]).toBeCloseTo(44 / 9, 12);
    expect(out[5]).toBeCloseTo(206 / 27, 12);
  });

  it('is empty when there are fewer values than the length', () => {
    expect(ema([1, 2], 3)).toEqual([null, null]);
  });
});

describe('bollinger', () => {
  it('puts the bands `mult` population standard deviations from the mean', () => {
    const out = bollinger([2, 4, 4, 6, 8], 4, 2);
    expect(out.mid.slice(0, 3)).toEqual([null, null, null]);
    // window 2,4,4,6: mean 4; squares 4+0+0+4 = 8; variance 8/4 = 2; deviation sqrt(2) = 1.41421356
    expect(out.mid[3]).toBeCloseTo(4, 12);
    expect(out.upper[3]).toBeCloseTo(6.82842712, 7);
    expect(out.lower[3]).toBeCloseTo(1.17157288, 7);
    // window 4,4,6,8: mean 5.5; squares 2.25+2.25+0.25+6.25 = 11; variance 2.75; deviation 1.6583124
    expect(out.mid[4]).toBeCloseTo(5.5, 12);
    expect(out.upper[4]).toBeCloseTo(8.8166248, 6);
    expect(out.lower[4]).toBeCloseTo(2.1833752, 6);
  });

  it('collapses onto the mean when the window is flat', () => {
    const out = bollinger([5, 5, 5], 3, 2);
    expect(out.upper[2]).toBe(5);
    expect(out.lower[2]).toBe(5);
  });
});

describe('vwap', () => {
  it('weights the typical price by volume and starts again each UTC day', () => {
    const bars = [
      // Day 1. Typical prices 10 and 12.
      bar(DAY * 100, 10, 11, 9, 10, 2), // (11+9+10)/3 = 10 -> 10*2 / 2 = 10
      bar(DAY * 100 + 3600, 12, 13, 11, 12, 6), // (13+11+12)/3 = 12 -> (20+72)/8 = 11.5
      // Day 2. Typical prices 20 and 30.
      bar(DAY * 101, 20, 21, 19, 20, 1), // 20*1 / 1 = 20
      bar(DAY * 101 + 3600, 30, 31, 29, 30, 0), // nothing traded: still 20
    ];
    const out = vwap(bars);
    expect(out[0]).toBeCloseTo(10, 12);
    expect(out[1]).toBeCloseTo(11.5, 12);
    expect(out[2]).toBeCloseTo(20, 12);
    expect(out[3]).toBeCloseTo(20, 12);
  });

  it('shows nothing until something has traded that day', () => {
    const out = vwap([bar(DAY * 7, 5, 6, 4, 5, 0), bar(DAY * 7 + 60, 5, 6, 4, 5, 3)]);
    expect(out[0]).toBeNull();
    expect(out[1]).toBeCloseTo(5, 12);
  });
});

describe('rsi', () => {
  it("follows Wilder's smoothing", () => {
    // closes 10, 11, 10, 12, 13, 12 -> changes +1, -1, +2, +1, -1; length 3
    // first averages: gain (1+0+2)/3 = 1, loss (0+1+0)/3 = 1/3 -> RS 3 -> 100 - 100/4 = 75
    // next (+1): gain (1*2+1)/3 = 1, loss (1/3*2+0)/3 = 2/9 -> RS 4.5 -> 100 - 100/5.5 = 81.8181...
    // next (-1): gain (1*2+0)/3 = 2/3, loss (2/9*2+1)/3 = 13/27 -> RS 18/13 -> 100 - 1300/31 = 1800/31
    const out = rsi([10, 11, 10, 12, 13, 12], 3);
    expect(out.slice(0, 3)).toEqual([null, null, null]);
    expect(out[3]).toBeCloseTo(75, 10);
    expect(out[4]).toBeCloseTo(900 / 11, 10);
    expect(out[5]).toBeCloseTo(1800 / 31, 10);
  });

  it('reads 100 with no losses, 0 with no gains, and 50 when nothing moved', () => {
    expect(rsi([1, 2, 3, 4], 3)[3]).toBe(100);
    expect(rsi([4, 3, 2, 1], 3)[3]).toBe(0);
    expect(rsi([2, 2, 2, 2], 3)[3]).toBe(50);
  });

  it('needs one more value than its length', () => {
    expect(rsi([1, 2, 3], 3)).toEqual([null, null, null]);
  });
});

describe('macd', () => {
  it('is fast EMA minus slow EMA, with an EMA of that as the signal', () => {
    // closes 1, 3, 2, 6, 5, 9 with fast 2, slow 3, signal 2
    // EMA2: -, 2, 2, 14/3, 44/9, 206/27        (k = 2/3)
    // EMA3: -, -, 2, 4, 4.5, 6.75              (k = 1/2)
    // MACD: 0, 2/3, 44/9 - 9/2 = 7/18, 206/27 - 27/4 = 95/108
    // signal (k = 2/3): seed (0 + 2/3)/2 = 1/3; (7/18 - 1/3)*2/3 + 1/3 = 10/27;
    //                   (95/108 - 10/27)*2/3 + 10/27 = 115/162
    // histogram: 2/3 - 1/3 = 1/3; 7/18 - 10/27 = 1/54; 95/108 - 115/162 = 55/324
    const out = macd([1, 3, 2, 6, 5, 9], 2, 3, 2);
    expect(out.macd.slice(0, 2)).toEqual([null, null]);
    expect(out.macd[2]).toBeCloseTo(0, 12);
    expect(out.macd[3]).toBeCloseTo(2 / 3, 12);
    expect(out.macd[4]).toBeCloseTo(7 / 18, 12);
    expect(out.macd[5]).toBeCloseTo(95 / 108, 12);
    expect(out.signal.slice(0, 3)).toEqual([null, null, null]);
    expect(out.signal[3]).toBeCloseTo(1 / 3, 12);
    expect(out.signal[4]).toBeCloseTo(10 / 27, 12);
    expect(out.signal[5]).toBeCloseTo(115 / 162, 12);
    expect(out.hist.slice(0, 3)).toEqual([null, null, null]);
    expect(out.hist[3]).toBeCloseTo(1 / 3, 12);
    expect(out.hist[4]).toBeCloseTo(1 / 54, 12);
    expect(out.hist[5]).toBeCloseTo(55 / 324, 12);
  });

  it('is empty while there are fewer values than the slow length', () => {
    const out = macd([1, 2, 3], 12, 26, 9);
    expect(out.macd).toEqual([null, null, null]);
    expect(out.signal).toEqual([null, null, null]);
    expect(out.hist).toEqual([null, null, null]);
  });
});

describe('heikinAshi', () => {
  it('averages each candle with the one before', () => {
    const out = heikinAshi([bar(60, 10, 12, 9, 11, 5), bar(120, 11, 13, 10, 12, 7)]);
    // first: close (10+12+9+11)/4 = 10.5, open (10+11)/2 = 10.5, high 12, low 9
    expect(out[0]).toEqual({ t: 60, o: 10.5, h: 12, l: 9, c: 10.5, v: 5 });
    // second: close (11+13+10+12)/4 = 11.5, open (10.5+10.5)/2 = 10.5, high 13, low 10
    expect(out[1]).toEqual({ t: 120, o: 10.5, h: 13, l: 10, c: 11.5, v: 7 });
  });

  it('stretches the high and low to cover the averaged body', () => {
    // previous averaged candle: open 20, close 20 -> next open 20; real candle 10/11/9/10 -> close 10
    // so the averaged high must reach the open (20), above the real high (11)
    const out = heikinAshi([bar(60, 20, 20, 20, 20), bar(120, 10, 11, 9, 10)]);
    expect(out[1]).toEqual({ t: 120, o: 20, h: 20, l: 9, c: 10, v: 0 });
  });
});
