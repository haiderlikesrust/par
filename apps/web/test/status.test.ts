import type { HealthResponse } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { keeperStatus } from '@/lib/status';

const NOW = Date.UTC(2026, 11, 12, 9, 0, 0);

const health = (over: Partial<HealthResponse> = {}): HealthResponse => ({
  mode: 'live',
  asOf: NOW,
  ok: true,
  keeperHeartbeat: NOW - 2_000,
  indexerSlot: 1,
  lastScanAt: NOW - 12_000,
  weightPerMin: 40,
  paused: false,
  pauseReason: null,
  rescuesHeld: false,
  ...over,
});

describe('keeperStatus', () => {
  it('says running, and when it last looked', () => {
    const s = keeperStatus(health(), false, false, NOW);
    expect(s.tone).toBe('ok');
    expect(s.text).toBe('The keeper is running and payouts are on. It last read every open position 12s ago.');
    expect(keeperStatus(health({ lastScanAt: null }), false, false, NOW).text).toBe('The keeper is running and payouts are on.');
  });

  it('says paused, and why, in the keeper’s own words', () => {
    const s = keeperStatus(health({ paused: true, pauseReason: 'the payout wallet has too little SOL to pay fees.' }), false, false, NOW);
    expect(s).toMatchObject({ tone: 'down', label: 'Payouts paused' });
    expect(s.text).toBe('Payouts are paused: the payout wallet has too little SOL to pay fees. Nothing is being sent until that is put right.');
    // An older API that gives no reason still gets a whole sentence.
    const old = { ...health({ paused: true }), pauseReason: undefined } as unknown as HealthResponse;
    expect(keeperStatus(old, false, false, NOW).text).toBe('Payouts are paused. Nothing is being sent until that is put right.');
  });

  it('puts the most serious thing first', () => {
    // No answer at all beats anything it said before.
    expect(keeperStatus(health({ paused: true }), true, true, NOW).label).toBe('Not answering');
    // A keeper that stopped reporting is not "paused": nobody is there to be paused.
    const stopped = keeperStatus(health({ ok: false, paused: true, keeperHeartbeat: NOW - 10 * 60_000 }), false, false, NOW);
    expect(stopped).toMatchObject({ tone: 'down', label: 'Keeper stopped' });
    expect(stopped.text).toContain('10m ago');
    expect(keeperStatus(health({ ok: false, keeperHeartbeat: null }), false, false, NOW).text).toMatch(/has not started yet/);
    // Paused beats a hold on rescues.
    expect(keeperStatus(health({ paused: true, rescuesHeld: true }), false, false, NOW).label).toBe('Payouts paused');
    expect(keeperStatus(health({ rescuesHeld: true }), false, false, NOW).label).toBe('Rescues on hold');
    // Before the launch there is nothing to pause: an unfunded payout wallet is not news yet.
    const before = keeperStatus(health({ paused: true, pauseReason: 'the payout wallet has 0 SOL for fees', rescuesHeld: true }), false, true, NOW);
    expect(before).toMatchObject({ tone: 'warn', label: 'Pre-launch' });
    expect(before.text).not.toMatch(/paused/i);
    // A keeper that is not there is still said first, launch or no launch.
    expect(keeperStatus(health({ ok: false }), false, true, NOW).label).toBe('Keeper stopped');
  });

  it('never passes sample or rehearsal figures off as real money', () => {
    expect(keeperStatus(health({ mode: 'demo' }), false, false, NOW)).toMatchObject({ tone: 'warn', label: 'Demo data' });
    const dry = keeperStatus(health({ mode: 'dry-run' }), false, false, NOW);
    expect(dry.tone).toBe('warn');
    expect(dry.text).toMatch(/No money is being moved/);
  });

  it('says so before the token is out, and when its data is old', () => {
    expect(keeperStatus(health(), false, true, NOW).text).toMatch(/has not launched yet, so nothing is covered/);
    const old = keeperStatus(health({ lastScanAt: NOW - 20 * 60_000 }), false, false, NOW);
    expect(old.tone).toBe('warn');
    expect(old.text).toContain('20m ago');
  });

  it('is only checking until there is an answer', () => {
    expect(keeperStatus(undefined, false, false, NOW)).toMatchObject({ tone: 'neutral', label: 'Checking' });
  });

  it('promises nothing', () => {
    const all = [
      keeperStatus(health(), false, false, NOW),
      keeperStatus(health({ paused: true, pauseReason: 'x' }), false, false, NOW),
      keeperStatus(health({ rescuesHeld: true }), false, false, NOW),
      keeperStatus(health(), false, true, NOW),
    ];
    for (const s of all) expect(s.text).not.toMatch(/guarante|always|will be paid/i);
  });
});
