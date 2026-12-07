import type { ChartLine } from './types';

/**
 * Turning the wallet's open orders into price levels for the chart. The rows
 * come from Orderly's order stream, which mixes plain orders with "algo"
 * orders (stops, and take-profit / stop-loss pairs that hang off a parent as
 * child orders). Nothing here trusts a field to be there.
 */

function record(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

function positive(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function idOf(row: Record<string, unknown>): string | null {
  const id = row.algo_order_id ?? row.order_id;
  return typeof id === 'number' || typeof id === 'string' ? String(id) : null;
}

export interface OrderLook {
  buy: string;
  sell: string;
  /** How to write an order's size. */
  size: (quantity: number) => string;
}

/**
 * One level per open order in this market:
 * - a limit order at its price ("Buy 0.5");
 * - a stop at its trigger ("Stop sell 0.5");
 * - each leg of a take-profit / stop-loss at its trigger ("Take profit", "Stop loss").
 */
export function orderLines(rows: unknown, symbol: string, look: OrderLook): ChartLine[] {
  if (!Array.isArray(rows)) return [];
  const out: ChartLine[] = [];
  const seen = new Set<string>();
  const add = (line: ChartLine) => {
    if (seen.has(line.id)) return;
    seen.add(line.id);
    out.push(line);
  };

  for (const item of rows) {
    const row = record(item);
    if (!row || row.symbol !== symbol) continue;
    const id = idOf(row);
    if (id == null) continue;
    const buy = row.side === 'BUY';
    const color = buy ? look.buy : look.sell;

    const limit = positive(row.price);
    const trigger = positive(row.trigger_price);
    const level = limit ?? trigger;
    if (level != null) {
      const quantity = positive(row.quantity);
      const words = `${trigger != null ? 'Stop ' : ''}${buy ? 'buy' : 'sell'}${quantity != null ? ` ${look.size(quantity)}` : ''}`;
      add({ id, price: level, title: words.charAt(0).toUpperCase() + words.slice(1), color });
    }

    const children = Array.isArray(row.child_orders) ? row.child_orders : [];
    for (const item2 of children) {
      const child = record(item2);
      if (!child) continue;
      const at = positive(child.trigger_price);
      const childId = idOf(child);
      if (at == null || childId == null) continue;
      const kind = child.algo_type === 'TAKE_PROFIT' ? 'Take profit' : child.algo_type === 'STOP_LOSS' ? 'Stop loss' : 'Trigger';
      const childBuy = (child.side ?? row.side) === 'BUY';
      add({ id: `${id}:${childId}`, price: at, title: kind, color: childBuy ? look.buy : look.sell });
    }
  }
  return out;
}
