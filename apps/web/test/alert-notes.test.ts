import type { PositionView, QueueEntryView, RescueView, WalletResponse } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { asSeen, notesFor, sameSeen, type Seen } from '../src/lib/alertNotes';

const WALLET = '9LFRitq8mayday1111111111111111111111111GAVu';

const position = (distancePct: number | null, over: Partial<PositionView> = {}): PositionView => ({
  address: WALLET,
  tier: 'silver',
  coin: 'SOL',
  side: 'long',
  size: 10,
  valueUsd: 1000,
  entryPx: 100,
  markPx: 100,
  liqPx: distancePct === null ? null : 100 - distancePct,
  distancePct,
  leverage: 20,
  margin: 'cross',
  reach: 'rescue',
  openedAt: 0,
  checkedAt: 0,
  ...over,
});

const rescue = (id: number, over: Partial<RescueView> = {}): RescueView => ({
  id,
  ts: 0,
  address: WALLET,
  tier: 'silver',
  amountUsd: 120,
  coin: 'SOL',
  ratioBefore: 0.9,
  bufferBeforePct: 1,
  status: 'sent',
  txHash: 'sig',
  arrivedAt: null,
  ...over,
});

const entry = (id: number, paidUsd: number, over: Partial<QueueEntryView> = {}): QueueEntryView => ({
  id,
  position: 3,
  address: WALLET,
  tier: 'silver',
  coin: 'BTC',
  lossUsd: 300,
  owedUsd: 240,
  paidUsd,
  status: 'open',
  ts: 0,
  ...over,
});

const wallet = (over: Partial<WalletResponse> = {}): WalletResponse =>
  ({
    mode: 'live',
    asOf: 0,
    address: WALLET,
    status: 'covered',
    reason: 'OK',
    positions: [],
    rescues: [],
    queue: [],
    ...over,
  }) as WalletResponse;

describe('what the browser notifies about', () => {
  it('announces nothing that had already happened when the alerts were switched on', () => {
    const first = notesFor(wallet({ rescues: [rescue(1)], queue: [entry(7, 40)] }), null, 5);
    expect(first.notes).toEqual([]);
    expect(first.seen).toEqual({ v: 1, flagged: [], rescues: [1], paid: { '7': 40 } });
    // The same answer again is no news either, and nothing needs writing.
    const again = notesFor(wallet({ rescues: [rescue(1)], queue: [entry(7, 40)] }), first.seen, 5);
    expect(again.notes).toEqual([]);
    expect(sameSeen(first.seen, again.seen)).toBe(true);
  });

  it('warns about a close position once, and again only after it has recovered', () => {
    let seen: Seen | null = null;
    const look = (d: number) => {
      const out = notesFor(wallet({ positions: [position(d)] }), seen, 5);
      seen = out.seen;
      return out.notes;
    };
    expect(look(10)).toEqual([]);
    const fired = look(3);
    expect(fired).toHaveLength(1);
    expect(fired[0]?.title).toBe('Mayday: SOL long is 3.0% from liquidation');
    expect(fired[0]?.body).toContain('never a guarantee');
    expect(look(2)).toEqual([]);
    expect(look(6)).toEqual([]); // over the line, inside the gap
    expect(look(4)).toEqual([]);
    expect(look(8)).toEqual([]); // recovered
    expect(look(4)).toHaveLength(1);
  });

  it('warns at once about a position that is already close on the first look', () => {
    expect(notesFor(wallet({ positions: [position(2)] }), null, 5).notes).toHaveLength(1);
  });

  it('announces a new rescue once it has gone out, and a rehearsal as a rehearsal', () => {
    const seen = notesFor(wallet({ rescues: [rescue(1)] }), null, 5).seen;
    const pending = notesFor(wallet({ rescues: [rescue(2, { status: 'pending' }), rescue(1)] }), seen, 5);
    expect(pending.notes).toEqual([]);
    const sent = notesFor(wallet({ rescues: [rescue(2), rescue(1)] }), pending.seen, 5);
    expect(sent.notes.map((n) => n.title)).toEqual(['Mayday: Rescue sent: $120.00']);
    expect(notesFor(wallet({ rescues: [rescue(2), rescue(1)] }), sent.seen, 5).notes).toEqual([]);

    const dry = notesFor(wallet({ mode: 'dry-run', rescues: [rescue(3, { status: 'would-send' }), rescue(1)] }), seen, 5);
    expect(dry.notes[0]?.title).toContain('Rehearsal');
    expect(dry.notes[0]?.body).toContain('No money moved');
  });

  it('announces a liquidation that joined the queue, then each refund paid on it', () => {
    const seen = notesFor(wallet(), null, 5).seen;
    const queued = notesFor(wallet({ queue: [entry(7, 0)] }), seen, 5);
    expect(queued.notes[0]?.title).toBe('Mayday: Liquidated: BTC');
    expect(queued.notes[0]?.body).toContain('$240.00 owed, place 3 in line');

    const part = notesFor(wallet({ queue: [entry(7, 100)] }), queued.seen, 5);
    expect(part.notes.map((n) => n.title)).toEqual(['Mayday: Refund paid: $100.00']);
    expect(part.notes[0]?.body).toContain('keeps its place in line');

    const full = notesFor(wallet({ queue: [entry(7, 240, { status: 'paid', position: null })] }), part.seen, 5);
    expect(full.notes[0]?.title).toBe('Mayday: Refund paid: $140.00');
    expect(full.notes[0]?.body).toContain('paid in full');
    expect(notesFor(wallet({ queue: [entry(7, 240, { status: 'paid', position: null })] }), full.seen, 5).notes).toEqual([]);
  });

  it('says nothing in the demo, whose wallets are made up', () => {
    const seen = notesFor(wallet({ mode: 'demo' }), null, 5).seen;
    const out = notesFor(wallet({ mode: 'demo', positions: [position(1)], rescues: [rescue(9)], queue: [entry(1, 0)] }), seen, 5);
    expect(out.notes).toEqual([]);
  });

  it('leaves the flags alone when the API sends no positions yet', () => {
    const seen: Seen = { v: 1, flagged: ['SOL:cross'], rescues: [], paid: {} };
    const old = wallet();
    delete (old as Partial<WalletResponse>).positions;
    expect(notesFor(old, seen, 5).seen.flagged).toEqual(['SOL:cross']);
  });

  it('never names the exchange', () => {
    const seen = notesFor(wallet(), null, 5).seen;
    const out = notesFor(wallet({ positions: [position(1)], rescues: [rescue(5)], queue: [entry(2, 0)] }), seen, 5);
    expect(out.notes).toHaveLength(3);
    for (const n of out.notes) expect(`${n.title} ${n.body}`).not.toMatch(/orderly/i);
  });

  it('takes anything of the wrong shape read back from storage as never seen', () => {
    expect(asSeen(null)).toBeNull();
    expect(asSeen({ v: 2, flagged: [], rescues: [], paid: {} })).toBeNull();
    expect(asSeen({ v: 1, flagged: ['a', 3], rescues: [1, 'x'], paid: { a: 1, b: 'no' } })).toEqual({ v: 1, flagged: ['a'], rescues: [1], paid: { a: 1 } });
  });
});
