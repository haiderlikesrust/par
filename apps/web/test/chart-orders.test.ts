import { describe, expect, it } from 'vitest';
import { orderLines } from '../src/components/trade/chart/orders';
import { sameLines, type ChartLine } from '../src/components/trade/chart/types';

const look = { buy: 'green', sell: 'red', size: (q: number) => String(q) };
const BTC = 'PERP_BTC_USDC';

describe('orderLines', () => {
  it('draws a limit order at its price, named by side and size', () => {
    const rows = [
      { symbol: BTC, side: 'BUY', order_id: 11, price: 60000, quantity: 0.5, type: 'LIMIT' },
      { symbol: BTC, side: 'SELL', order_id: 12, price: 70000, quantity: 0.25, type: 'LIMIT' },
    ];
    expect(orderLines(rows, BTC, look)).toEqual([
      { id: '11', price: 60000, title: 'Buy 0.5', color: 'green' },
      { id: '12', price: 70000, title: 'Sell 0.25', color: 'red' },
    ]);
  });

  it('draws a stop at its trigger when it has no price of its own', () => {
    const rows = [{ symbol: BTC, side: 'SELL', algo_order_id: 7, price: null, trigger_price: 58000, quantity: 1 }];
    expect(orderLines(rows, BTC, look)).toEqual([{ id: '7', price: 58000, title: 'Stop sell 1', color: 'red' }]);
  });

  it('draws each leg of a take-profit / stop-loss at its own trigger', () => {
    const rows = [
      {
        symbol: BTC,
        side: 'SELL',
        algo_order_id: 30,
        algo_type: 'POSITIONAL_TP_SL',
        quantity: 0,
        child_orders: [
          { algo_order_id: 31, algo_type: 'TAKE_PROFIT', side: 'SELL', trigger_price: 72000 },
          { algo_order_id: 32, algo_type: 'STOP_LOSS', side: 'SELL', trigger_price: 59000 },
          { algo_order_id: 33, algo_type: 'STOP_LOSS', side: 'SELL' },
        ],
      },
    ];
    expect(orderLines(rows, BTC, look)).toEqual([
      { id: '30:31', price: 72000, title: 'Take profit', color: 'red' },
      { id: '30:32', price: 59000, title: 'Stop loss', color: 'red' },
    ]);
  });

  it('leaves out other markets, orders with no level, and rows it cannot read', () => {
    const rows = [
      { symbol: 'PERP_ETH_USDC', side: 'BUY', order_id: 1, price: 3000, quantity: 1 },
      { symbol: BTC, side: 'BUY', order_id: 2, price: null, quantity: 1, type: 'MARKET' },
      { symbol: BTC, side: 'BUY', price: 61000, quantity: 1 },
      null,
      'order',
    ];
    expect(orderLines(rows, BTC, look)).toEqual([]);
    expect(orderLines(null, BTC, look)).toEqual([]);
    expect(orderLines(undefined, BTC, look)).toEqual([]);
  });

  it('does not repeat an order that the stream sends twice', () => {
    const row = { symbol: BTC, side: 'BUY', order_id: 5, price: 60000, quantity: 2 };
    expect(orderLines([row, { ...row }], BTC, look)).toHaveLength(1);
  });
});

describe('sameLines', () => {
  const entry: ChartLine = { id: 'entry', price: 60000, title: 'Entry', color: '#929db0' };
  const mayday: ChartLine = { id: 'mayday', price: 58000, title: 'Mayday line', color: '#ff5a1f', dashed: true };

  it('calls a fresh copy of the same levels the same', () => {
    expect(sameLines([entry, mayday], [{ ...entry }, { ...mayday }])).toBe(true);
    expect(sameLines([], [])).toBe(true);
  });

  it('notices a level that moved, was renamed, recoloured or became dashed', () => {
    expect(sameLines([entry], [{ ...entry, price: 60000.5 }])).toBe(false);
    expect(sameLines([entry], [{ ...entry, title: 'Entry (isolated)' }])).toBe(false);
    expect(sameLines([entry], [{ ...entry, color: '#ffffff' }])).toBe(false);
    expect(sameLines([entry], [{ ...entry, dashed: true }])).toBe(false);
    expect(sameLines([entry], [{ ...entry, id: 'entry:isolated' }])).toBe(false);
  });

  it('notices one more, one fewer, or a different order', () => {
    expect(sameLines([entry], [entry, mayday])).toBe(false);
    expect(sameLines([entry, mayday], [entry])).toBe(false);
    expect(sameLines([entry, mayday], [mayday, entry])).toBe(false);
  });

  it('reads a missing dash flag as not dashed', () => {
    expect(sameLines([entry], [{ ...entry, dashed: false }])).toBe(true);
  });
});
