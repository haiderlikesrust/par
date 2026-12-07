import { describe, expect, it } from 'vitest';
import { CARD_SIZE, CARD_STYLES, cardFileName, fmtCardDate, fmtReturn, type CardData } from '@/components/share/card';

const trade: CardData = {
  market: 'BTC-PERP',
  side: 'long',
  leverage: 25,
  roePct: 128.4,
  pnlUsd: 1284.2,
  entryPx: 46180.5,
  lastPx: 48552.1,
  pxDecimals: 1,
  closed: false,
  at: Date.UTC(2026, 11, 7, 5, 40, 12),
};

describe('fmtReturn', () => {
  it('always says which way the trade went', () => {
    expect(fmtReturn(12.345)).toBe('+12.35%');
    expect(fmtReturn(-62.35)).toBe('-62.35%');
  });

  it('gives up decimals as the number grows, so it stays one glance long', () => {
    expect(fmtReturn(128.4)).toBe('+128.4%');
    expect(fmtReturn(2480.6)).toBe('+2,481%');
    expect(fmtReturn(-999.94)).toBe('-999.9%');
  });

  it('shows nothing as nothing: no sign on a result that rounds to zero', () => {
    expect(fmtReturn(0)).toBe('0.00%');
    expect(fmtReturn(0.004)).toBe('0.00%');
    expect(fmtReturn(-0.004)).toBe('0.00%');
  });

  it('does not print a number it does not have', () => {
    expect(fmtReturn(Number.NaN)).toBe('—');
    expect(fmtReturn(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('fmtCardDate', () => {
  it('is in UTC whatever clock the browser keeps', () => {
    expect(fmtCardDate(trade.at)).toBe('7 Dec 2026, 05:40 UTC');
    // One second before the year turns in UTC: still the old year for everyone.
    expect(fmtCardDate(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe('31 Dec 2026, 23:59 UTC');
  });
});

describe('cardFileName', () => {
  it('names the file after the trade and the UTC day', () => {
    expect(cardFileName(trade)).toBe('mayday-btc-perp-long-20261207.png');
    expect(cardFileName({ ...trade, market: '1000PEPE-PERP', side: 'short' })).toBe('mayday-1000pepe-perp-short-20261207.png');
  });
});

describe('the looks on offer', () => {
  it('each have their own id and either a picture or a drawing, never both', () => {
    expect(new Set(CARD_STYLES.map((s) => s.id)).size).toBe(CARD_STYLES.length);
    for (const s of CARD_STYLES) expect(Boolean(s.image) !== Boolean(s.paint), s.id).toBe(true);
  });

  it('come in the two shapes the dialog offers', () => {
    expect(CARD_SIZE['16:9'].width / CARD_SIZE['16:9'].height).toBeCloseTo(16 / 9, 5);
    expect(CARD_SIZE['4:3'].width / CARD_SIZE['4:3'].height).toBeCloseTo(4 / 3, 5);
  });
});
