import { DEFAULT_CONFIG } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { STAND_IN_SPEC, opensInsideFrom, reachFigures, roomFor } from '../src/lib/venue/reach';

/** Bitcoin's margin rates: 1% required at 100x, liquidated at 0.6%. */
const none = (): undefined => undefined;

describe('what the pages say about leverage, under the rules as shipped', () => {
  const cfg = DEFAULT_CONFIG;
  const f = reachFigures(cfg, none);

  it('a rescue reaches every setting: nothing is refund only for its leverage', () => {
    expect(f.spec.baseImr).toBe(STAND_IN_SPEC.baseImr);
    expect(f).toMatchObject({ maxLeverage: 100, rescueCap: 100, roomRule: false, hasRefundOnly: false });
    for (const lev of [5, 20, 33, 34, 50, 100]) expect(roomFor(f, cfg, lev).reach).toBe('rescue');
  });

  it('the line is 1.2% from liquidation up to 33x and moves in above it: 0.2% at 100x, where a top-up restores 0.4%', () => {
    for (const lev of [5, 20, 33]) expect(roomFor(f, cfg, lev).line).toBeCloseTo(0.012, 12);
    const at50 = roomFor(f, cfg, 50);
    expect(at50.restorable).toBeCloseTo(0.014, 12);
    expect(at50.line).toBeCloseTo(0.007, 12);
    const at100 = roomFor(f, cfg, 100);
    expect(at100).toMatchObject({ reach: 'rescue', opensPastLine: false });
    expect(at100.restorable).toBeCloseTo(0.004, 12);
    expect(at100.restored).toBeCloseTo(0.004, 12);
    expect(at100.line).toBeCloseTo(0.002, 12);
    // So no setting opens inside the line.
    expect(opensInsideFrom(f, cfg)).toBeNull();
  });

  it('with a least room of 2.4% the old picture holds: refund only above 33x, and 100x opens inside the line', () => {
    const strict = { ...cfg, minRestoredBufferPct: 2.4 };
    const g = reachFigures(strict, none);
    expect(g).toMatchObject({ rescueCap: 33, roomRule: true, hasRefundOnly: true });
    expect(roomFor(g, strict, 33).reach).toBe('rescue');
    expect(roomFor(g, strict, 100)).toMatchObject({ reach: 'refund', restored: 0, opensPastLine: true });
    expect(roomFor(g, strict, 100).line).toBeCloseTo(0.012, 12);
    expect(opensInsideFrom(g, strict)).toBe(56);
  });
});
