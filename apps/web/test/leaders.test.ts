import { describe, expect, it } from 'vitest';
import { placeInLine } from '@/components/me/MeView';
import { BOARD_MAX_DAYS, boardDay, boardRange, toTraderRows } from '@/lib/venue/leaders';

const NOON = Date.UTC(2026, 11, 12, 12, 0, 0);

describe('the ranking window', () => {
  it('names days the way Orderly does, in UTC', () => {
    expect(boardDay(NOON)).toBe('2026-12-12');
    // A minute before midnight UTC is still that day, wherever the reader is.
    expect(boardDay(Date.UTC(2026, 11, 12, 23, 59))).toBe('2026-12-12');
  });

  it('ends today and counts today as a day', () => {
    expect(boardRange(7, NOON)).toEqual({ from: '2026-12-06', to: '2026-12-12' });
    expect(boardRange(1, NOON)).toEqual({ from: '2026-12-12', to: '2026-12-12' });
    expect(boardRange(30, NOON)).toEqual({ from: '2026-11-13', to: '2026-12-12' });
  });

  it('never asks for more days than Orderly answers for', () => {
    const { from, to } = boardRange(365, NOON);
    const span = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    expect(span).toBe(BOARD_MAX_DAYS);
    expect(boardRange(0, NOON)).toEqual({ from: '2026-12-12', to: '2026-12-12' });
  });
});

describe('the ranking rows', () => {
  it('keeps the wallet, its volume and its closed profit', () => {
    expect(
      toTraderRows([
        { address: '6jHP5t74zZ6NrwjKw1hH6or1tHDNv4TchdzpDu3NiGnm', perp_volume: 167991.265822, realized_pnl: -93.2 },
        { address: 'BGywNgNYKUB1i1EH2USnjBChWdSwhZ71fy9Jz2TjqEk2', perp_volume: 12 },
      ]),
    ).toEqual([
      { address: '6jHP5t74zZ6NrwjKw1hH6or1tHDNv4TchdzpDu3NiGnm', volumeUsd: 167991.265822, pnlUsd: -93.2 },
      { address: 'BGywNgNYKUB1i1EH2USnjBChWdSwhZ71fy9Jz2TjqEk2', volumeUsd: 12, pnlUsd: 0 },
    ]);
  });

  it('drops a row with nobody on it, and never lower-cases a Solana address', () => {
    const rows = toTraderRows([{ perp_volume: 5 }, { address: '', perp_volume: 5 }, { address: 'AbCdEf', perp_volume: 1 }]);
    expect(rows).toEqual([{ address: 'AbCdEf', volumeUsd: 1, pnlUsd: 0 }]);
  });
});

describe('a wallet’s place in the refund line', () => {
  const entry = (position: number | null) => ({ position }) as never;

  it('is its best place, when it holds more than one', () => {
    expect(placeInLine({ queue: [entry(7), entry(3), entry(null)] })).toBe(3);
  });

  it('is nothing when no entry of its is waiting', () => {
    expect(placeInLine({ queue: [] })).toBeNull();
    expect(placeInLine({ queue: [entry(null)] })).toBeNull();
  });
});
