import { describe, expect, it } from 'vitest';
import {
  CARD_SIZE,
  CARD_STYLES,
  cardFileName,
  cardLabel,
  faceOf,
  fmtCardDate,
  fmtReturn,
  moodOf,
  type RefundCard,
  type RescueCard,
  type TradeCard,
} from '@/components/share/card';

const trade: TradeCard = {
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

const rescue: RescueCard = { kind: 'rescue', market: 'BTC-PERP', amountUsd: 412.5, roomLeftPct: 1.4217, tier: 'Gold', at: trade.at };
const refund: RefundCard = { kind: 'refund', market: 'SOL-PERP', paidUsd: 1240, owedUsd: 2000, lossUsd: 2180.4, at: trade.at };
const all = { showAmount: true, showPrices: true };

describe('what a card says', () => {
  it('a trade: the return, with the dollars under it only when asked', () => {
    const face = faceOf(trade, all);
    expect(face).toMatchObject({ title: 'BTC-PERP', chip: 'Long · 25×', hero: '+128.4%', amount: '+$1,284.20', note: 'unrealised PnL', mood: 1 });
    expect(face.cells).toEqual([
      ['Entry price', '46,180.5'],
      ['Mark price', '48,552.1'],
    ]);
    // With the dollars off, nothing on the card gives the size away.
    const shy = faceOf(trade, { showAmount: false, showPrices: false });
    expect(shy).toMatchObject({ amount: null, note: 'Return on margin, unrealised', cells: [] });
    expect(JSON.stringify(shy)).not.toContain('1,284');
    expect(faceOf({ ...trade, roePct: -62.35, closed: true }, all)).toMatchObject({ hero: '-62.35%', note: 'realised PnL', mood: -1 });
  });

  it('a rescue: what the pool sent, and how close it was', () => {
    const face = faceOf(rescue, all);
    expect(face).toMatchObject({ title: 'BTC-PERP', chip: 'Rescue', hero: '+$412.50', amount: null, mood: 1 });
    expect(face.cells).toEqual([
      ['Room that was left', '1.42%'],
      ['Tier', 'Gold'],
    ]);
    expect(faceOf({ ...rescue, market: null, tier: null }, all)).toMatchObject({ title: 'Account', cells: [['Room that was left', '1.42%']] });
    // It promises nothing: the words say what happened, not what will.
    expect(face.note).not.toMatch(/guarante|saved|always/i);
  });

  it('a refund: what has been paid, and never more than that', () => {
    const part = faceOf(refund, all);
    expect(part).toMatchObject({ title: 'SOL-PERP', chip: 'Refund', hero: '+$1,240.00', note: 'Refunded so far, of $2,000.00 owed' });
    expect(part.cells).toEqual([
      ['Liquidation loss', '$2,180.40'],
      ['Refund', '62% paid'],
    ]);
    const full = faceOf({ ...refund, paidUsd: 2000 }, all);
    expect(full.note).toBe('Refunded in full after a liquidation');
    expect(full.cells[1]).toEqual(['Refund', 'Paid in full']);
    // A cent short of the whole is not the whole.
    expect(faceOf({ ...refund, paidUsd: 1999.99 }, all).cells[1]).toEqual(['Refund', '99% paid']);
    expect(faceOf(refund, { showAmount: true, showPrices: false }).cells).toEqual([]);
  });

  it('leans the way the trade went, and a rescue or a refund is good news', () => {
    expect(moodOf(trade)).toBe(1);
    expect(moodOf({ ...trade, roePct: -3 })).toBe(-1);
    expect(moodOf({ ...trade, roePct: 0.001 })).toBe(0);
    expect(moodOf(rescue)).toBe(1);
    expect(moodOf(refund)).toBe(1);
  });

  it('can be said in a sentence', () => {
    expect(cardLabel(trade)).toBe('Result card: BTC-PERP long, +128.4%');
    expect(cardLabel(rescue)).toBe('Rescue card: $412.50 added to BTC-PERP');
    expect(cardLabel(refund)).toBe('Refund card: $1,240.00 refunded');
  });

  it('names a rescue or a refund file after what it is', () => {
    expect(cardFileName(rescue)).toBe('mayday-rescue-btc-perp-20261207.png');
    expect(cardFileName({ ...refund, market: null })).toBe('mayday-refund-20261207.png');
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
