import { toMicro } from '@parry/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { isPaused, pauseInfo, poolBalance, poolsTotal, type EventRow, type LedgerRow, type SendRow } from '../src/db';
import { FLOAT_STALE_MS } from '../src/jobs/treasury';
import { HOUR, MINUTE } from '../src/util';
import { PAYOUT, RULES, addHolder, addr, cashMicro, expectConserved, fund, makeWorld, pendingRescue, type World } from './helpers';

const HOLDER = addr(0x6001);
const OWNER = addr(0x6002);

describe('treasury accounting', () => {
  let w: World;
  const ledger = (): LedgerRow[] => w.db.all<LedgerRow>('SELECT * FROM bucket_ledger ORDER BY id');
  const events = (type: string): EventRow[] => w.db.all<EventRow>('SELECT * FROM events WHERE type = ? ORDER BY id', type);

  beforeEach(() => {
    w = makeWorld();
    addHolder(w, HOLDER, 25_000_000);
  });

  it('splits a deposit between the pools without losing a micro', async () => {
    expect(RULES.protectionShare).toBe(0.7);
    const dep = w.exchange.deposit(PAYOUT, 100.000001);
    const res = await w.jobs.treasury.runOnce();
    expect(res).toMatchObject({ deposits: 1, mismatch: false, withdrawableMicro: 100_000_001 });
    expect(poolBalance(w.db, 'protection')).toBe(70_000_000);
    expect(poolBalance(w.db, 'refund')).toBe(30_000_001);
    expect(poolsTotal(w.db)).toBe(100_000_001);
    expect(ledger().map((l) => [l.bucket, l.reason, l.ref, l.delta])).toEqual([
      ['protection', 'deposit', dep.hash, 70_000_000],
      ['refund', 'deposit', dep.hash, 30_000_001],
    ]);
    expect(events('deposit')).toHaveLength(1);
    expect(events('deposit')[0]).toMatchObject({ amount: 100_000_001, ts: dep.time });
    expectConserved(w);
  });

  it('books each ledger entry once, however often it is read', async () => {
    w.exchange.deposit(PAYOUT, 250);
    await w.jobs.treasury.runOnce();
    await w.jobs.treasury.runOnce();
    w.clock.advance(5 * MINUTE);
    await w.jobs.treasury.runOnce();
    // A restart replays from the stored cursor, with overlap.
    const { Treasury } = await import('../src/jobs/treasury');
    await new Treasury(w.ctx, w.jobs.sender).runOnce();
    // Even a replay from the beginning of time.
    w.db.kvSet('treasury_cursor_ms', 0);
    await new Treasury(w.ctx, w.jobs.sender).runOnce();

    expect(ledger()).toHaveLength(2);
    expect(poolsTotal(w.db)).toBe(toMicro(250));
    expect(events('deposit')).toHaveLength(1);

    // The database itself refuses a second booking of the same entry.
    const ref = ledger()[0]?.ref ?? '';
    expect(w.db.run("INSERT OR IGNORE INTO bucket_ledger (ts, bucket, delta, reason, ref) VALUES (1, 'protection', 5, 'deposit', ?)", ref).changes).toBe(0);
    expect(() => w.db.run("INSERT INTO bucket_ledger (ts, bucket, delta, reason, ref) VALUES (1, 'protection', 5, 'deposit', ?)", ref)).toThrow(/UNIQUE/);
    // And the ledger is append-only.
    expect(() => w.db.run('UPDATE bucket_ledger SET delta = 0')).toThrow(/append-only/);
    expect(() => w.db.run('DELETE FROM bucket_ledger')).toThrow(/append-only/);
  });

  it('counts every kind of USDC arriving on the perp balance, and nothing else', async () => {
    const acc = w.exchange.account(PAYOUT);
    w.exchange.deposit(PAYOUT, 100);
    w.exchange.pushLedger(PAYOUT, { type: 'internalTransfer', usdc: '40.0', user: OWNER, destination: PAYOUT, fee: '0.0' });
    w.exchange.pushLedger(PAYOUT, { type: 'send', user: OWNER, destination: PAYOUT, sourceDex: '', destinationDex: '', token: 'USDC', amount: '25.0', usdcValue: '25.0', fee: '0.0', nonce: 9 });
    w.exchange.pushLedger(PAYOUT, { type: 'accountClassTransfer', usdc: '10.0', toPerp: true });
    acc.cash += 75;
    // Not perp USDC: a token landing in spot, and an entry of a kind never seen before.
    w.exchange.pushLedger(PAYOUT, { type: 'send', user: OWNER, destination: PAYOUT, sourceDex: 'spot', destinationDex: 'spot', token: 'HYPE', amount: '3.0', usdcValue: '200.0' });
    w.exchange.pushLedger(PAYOUT, { type: 'somethingNew', usdc: '999.0' });

    const res = await w.jobs.treasury.runOnce();
    expect(res.deposits).toBe(4);
    expect(poolsTotal(w.db)).toBe(toMicro(175));
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(122.5));
    expect(events('deposit').map((e) => e.amount)).toEqual([toMicro(100), toMicro(40), toMicro(25), toMicro(10)]);
    expect(res.mismatch).toBe(false);
  });

  it('recognises its own transfers in the ledger and does not count them twice', async () => {
    await fund(w, 1000);
    const r = pendingRescue(w, HOLDER, 120);
    await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(120) });
    const before = ledger().length;
    const res = await w.jobs.treasury.runOnce();
    expect(res).toMatchObject({ ownerOutflows: 0, mismatch: false });
    expect(ledger()).toHaveLength(before);
    expect(w.db.get<SendRow>('SELECT * FROM sends')?.hl_hash).toMatch(/^0x/);
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(580));
    expectConserved(w);
  });

  it('recognises its own transfer when the ledger reports it as a send with a nonce, and books its fee', async () => {
    await fund(w, 1000);
    w.exchange.hideHistory = true;
    w.signer.faults.push('lost-after');
    const r = pendingRescue(w, HOLDER, 120);
    expect((await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(120) })).status).toBe('unknown');
    const send = w.db.get<SendRow>('SELECT * FROM sends');
    if (!send) throw new Error('no send');

    // Replace the fake's ledger entry with the shape seen on mainnet, fee included.
    w.exchange.hideHistory = false;
    const acc = w.exchange.account(PAYOUT);
    acc.ledger = acc.ledger.filter((x) => x.delta.type !== 'internalTransfer');
    acc.cash -= 1; // the exchange took a 1 USDC fee on top
    w.exchange.pushLedger(PAYOUT, { type: 'send', user: PAYOUT, destination: HOLDER, sourceDex: '', destinationDex: '', token: 'USDC', amount: '120.0', usdcValue: '120.0', fee: '1.0', nativeTokenFee: '0.0', nonce: send.nonce, feeToken: 'USDC' });

    const res = await w.jobs.treasury.runOnce();
    expect(res).toMatchObject({ ownerOutflows: 0, mismatch: false });
    expect(w.db.get<SendRow>('SELECT * FROM sends')).toMatchObject({ status: 'confirmed' });
    expect(ledger().filter((l) => l.reason === 'adjust').map((l) => [l.bucket, l.ref, l.delta])).toEqual([['protection', `fee:${send.id}`, -toMicro(1)]]);
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(579));
    expectConserved(w);

    // A send with somebody else's nonce to the same wallet is not ours: the owner moved that.
    w.clock.advance(HOUR);
    acc.cash -= 30;
    w.exchange.pushLedger(PAYOUT, { type: 'send', user: PAYOUT, destination: HOLDER, sourceDex: '', destinationDex: '', token: 'USDC', amount: '30.0', usdcValue: '30.0', fee: '0.0', nonce: 4414192, feeToken: '' });
    expect((await w.jobs.treasury.runOnce()).ownerOutflows).toBe(1);
    expectConserved(w);
  });

  it('money the owner moves out is taken from both pools in proportion', async () => {
    await fund(w, 1000);
    const out = w.exchange.withdraw(PAYOUT, 99, { fee: 1 });
    const res = await w.jobs.treasury.runOnce();
    expect(res).toMatchObject({ ownerOutflows: 1, mismatch: false });
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(630));
    expect(poolBalance(w.db, 'refund')).toBe(toMicro(270));
    expect(ledger().filter((l) => l.reason === 'adjust').map((l) => [l.bucket, l.ref, l.delta])).toEqual([
      ['protection', `out:${out.hash}`, -toMicro(70)],
      ['refund', `out:${out.hash}`, -toMicro(30)],
    ]);
    // Replaying it changes nothing.
    await w.jobs.treasury.runOnce();
    expect(poolsTotal(w.db)).toBe(toMicro(900));
    expectConserved(w);
    expect(isPaused(w.db)).toBe(false);
  });

  it('pauses when the pools and the wallet disagree', async () => {
    await fund(w, 1000);
    // $50 leaves the wallet with nothing in the ledger to explain it.
    w.exchange.account(PAYOUT).cash -= 50;

    const first = await w.jobs.treasury.runOnce();
    expect(first.mismatch).toBe(true);
    expect(isPaused(w.db)).toBe(false); // one bad reading could be a deposit landing mid-read

    w.clock.advance(20_000);
    const second = await w.jobs.treasury.runOnce();
    expect(second.mismatch).toBe(true);
    expect(isPaused(w.db)).toBe(true);
    expect(pauseInfo(w.db)).toMatchObject({ source: 'pool-mismatch' });
    expect(pauseInfo(w.db).reason).toMatch(/pools hold 1000\.00 but the payout wallet has 950\.00/);
    expect(events('pause')).toHaveLength(1);

    const r = pendingRescue(w, HOLDER, 20);
    expect(await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(20) })).toMatchObject({
      status: 'refused',
      code: 'PAUSED',
    });
    expect(cashMicro(w, HOLDER)).toBe(0);

    // It does not lift itself: money is missing until the owner says otherwise.
    w.exchange.account(PAYOUT).cash += 50;
    w.clock.advance(20_000);
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(isPaused(w.db)).toBe(true);
  });

  it('a wallet holding more than the pools also counts as a mismatch', async () => {
    await fund(w, 1000);
    w.exchange.account(PAYOUT).cash += 0.5;
    await w.jobs.treasury.runOnce();
    await w.jobs.treasury.runOnce();
    expect(isPaused(w.db)).toBe(true);
  });

  it('does not pause on a deposit that lands between reading the ledger and reading the wallet', async () => {
    await fund(w, 1000);
    let once = true;
    w.exchange.onRead = (method, user) => {
      if (once && method === 'clearinghouseState' && user === PAYOUT) {
        once = false;
        w.exchange.deposit(PAYOUT, 75);
      }
    };
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(true);
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(isPaused(w.db)).toBe(false);
    expect(poolsTotal(w.db)).toBe(toMicro(1075));
  });

  it('allows for a transfer that is in flight', async () => {
    await fund(w, 1000);
    w.exchange.hideHistory = true;
    // Not delivered: debited from the pool, still in the wallet.
    w.signer.faults.push('lost-before');
    const a = pendingRescue(w, HOLDER, 100);
    expect((await w.jobs.sender.send({ kind: 'rescue', refId: a, destination: HOLDER, amountMicro: toMicro(100) })).status).toBe('unknown');
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(toMicro(900));

    // Then it is delivered: debited from the pool and gone from the wallet.
    await w.jobs.sender.resolveOpen();
    expect(cashMicro(w, HOLDER)).toBe(toMicro(100));
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(isPaused(w.db)).toBe(false);
  });

  it('reports the float only while its reading is fresh', async () => {
    await fund(w, 1000);
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(toMicro(1000));
    w.clock.advance(FLOAT_STALE_MS + 1);
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(0);
    await w.jobs.treasury.runOnce();
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(toMicro(1000));
  });

  it('a failed ledger read books nothing and leaves the cursor alone', async () => {
    w.exchange.deposit(PAYOUT, 100);
    w.exchange.failNext('ledgerUpdates', new Error('503'));
    await expect(w.jobs.treasury.runOnce()).rejects.toThrow('503');
    expect(poolsTotal(w.db)).toBe(0);
    w.clock.advance(HOUR);
    await w.jobs.treasury.runOnce();
    expect(poolsTotal(w.db)).toBe(toMicro(100));
  });
});
