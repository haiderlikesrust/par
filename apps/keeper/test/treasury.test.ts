import { toMicro } from '@app/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { DryRunSigner } from '../src/adapters/dryrun-signer';
import { FAKE_FEE_LAMPORTS } from '../src/adapters/fake/settlement';
import { isPaused, pauseInfo, poolBalance, poolsTotal, type EventRow, type LedgerRow, type SendRow } from '../src/db';
import { FLOAT_STALE_MS, TREASURY_KV, Treasury } from '../src/jobs/treasury';
import { silentLogger } from '../src/log';
import { HOUR, MINUTE } from '../src/util';
import {
  FEE_LAMPORTS,
  PAYOUT,
  RULES,
  addHolder,
  addr,
  expectConserved,
  fund,
  makeWorld,
  pendingRescue,
  queueEntry,
  venueMicro,
  walletMicro,
  type World,
} from './helpers';

const HOLDER = addr(0x6001);
const OWNER = addr(0x6002);
const OTHER = addr(0x6003);

describe('treasury accounting', () => {
  let w: World;
  const ledger = (): LedgerRow[] => w.db.all<LedgerRow>('SELECT * FROM bucket_ledger ORDER BY id');
  const events = (type: string): EventRow[] => w.db.all<EventRow>('SELECT * FROM events WHERE type = ? ORDER BY id', type);
  const rescue = async (dest: string, usd: number) => {
    const r = pendingRescue(w, dest, usd);
    return w.jobs.sender.send({ kind: 'rescue', refId: r, destination: dest, amountMicro: toMicro(usd) });
  };

  beforeEach(() => {
    w = makeWorld();
    addHolder(w, HOLDER, 25_000_000);
    addHolder(w, OTHER, 25_000_000);
  });

  it('splits a deposit between the pools without losing a micro', async () => {
    expect(RULES.protectionShare).toBe(0.7);
    const arrived = w.clock.now();
    const sig = w.settlement.credit(PAYOUT, 100_000_001);
    w.clock.advance(5_000);
    const res = await w.jobs.treasury.runOnce();
    expect(res).toEqual({ deposits: 1, ownerOutflows: 0, mismatch: false, balanceMicro: 100_000_001, feeLow: false });
    expect(poolBalance(w.db, 'protection')).toBe(70_000_000);
    expect(poolBalance(w.db, 'refund')).toBe(30_000_001);
    expect(poolsTotal(w.db)).toBe(100_000_001);
    // A deposit is booked under the signature of the transaction that brought it.
    expect(ledger().map((l) => [l.bucket, l.reason, l.ref, l.delta])).toEqual([
      ['protection', 'deposit', sig, 70_000_000],
      ['refund', 'deposit', sig, 30_000_001],
    ]);
    expect(events('deposit')).toHaveLength(1);
    // And at the time it arrived, not the time it was read.
    expect(events('deposit')[0]).toMatchObject({ amount: 100_000_001, ts: arrived });
    expect(w.db.kvGet(TREASURY_KV.cursorSig)).toBe(sig);
    expectConserved(w);
  });

  it('books each move of the wallet once, however often it is read', async () => {
    w.settlement.credit(PAYOUT, toMicro(250));
    await w.jobs.treasury.runOnce();
    await w.jobs.treasury.runOnce();
    w.clock.advance(5 * MINUTE);
    await w.jobs.treasury.runOnce();
    // A restart carries on from the stored cursor.
    await new Treasury(w.ctx, w.jobs.sender).runOnce();
    // Even a replay of the whole history: the cursor lost, or one the chain does not know.
    w.db.kvDel(TREASURY_KV.cursorSig);
    expect((await new Treasury(w.ctx, w.jobs.sender).runOnce()).deposits).toBe(0);
    w.db.kvSet(TREASURY_KV.cursorSig, 'a-signature-the-chain-has-never-seen');
    expect((await new Treasury(w.ctx, w.jobs.sender).runOnce()).deposits).toBe(0);

    expect(ledger()).toHaveLength(2);
    expect(poolsTotal(w.db)).toBe(toMicro(250));
    expect(events('deposit')).toHaveLength(1);

    // The database itself refuses a second booking of the same move.
    const ref = ledger()[0]?.ref ?? '';
    expect(w.db.run("INSERT OR IGNORE INTO bucket_ledger (ts, bucket, delta, reason, ref) VALUES (1, 'protection', 5, 'deposit', ?)", ref).changes).toBe(0);
    expect(() => w.db.run("INSERT INTO bucket_ledger (ts, bucket, delta, reason, ref) VALUES (1, 'protection', 5, 'deposit', ?)", ref)).toThrow(/UNIQUE/);
    // And the ledger is append-only.
    expect(() => w.db.run('UPDATE bucket_ledger SET delta = 0')).toThrow(/append-only/);
    expect(() => w.db.run('DELETE FROM bucket_ledger')).toThrow(/append-only/);
  });

  it('counts every arrival of USDC under its own signature, and nothing that moved none', async () => {
    const a = w.settlement.credit(PAYOUT, toMicro(100));
    // Two arrivals of the same amount in the same millisecond are two deposits: only the signature tells them apart.
    const b = w.settlement.credit(PAYOUT, toMicro(40));
    const c = w.settlement.credit(PAYOUT, toMicro(40));
    // Money the venue pays out to the wallet is money in like any other.
    const d = w.settlement.pushVenueWithdrawal(PAYOUT, toMicro(10));
    // Not a deposit: a transaction that touched the wallet's USDC and moved none of it...
    const nil = w.settlement.touch(PAYOUT);
    // ...and USDC arriving in somebody else's wallet.
    w.settlement.credit(OWNER, toMicro(999));

    const res = await w.jobs.treasury.runOnce();
    expect(res.deposits).toBe(4);
    expect(poolsTotal(w.db)).toBe(toMicro(190));
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(133));
    expect(events('deposit').map((e) => e.amount)).toEqual([toMicro(100), toMicro(40), toMicro(40), toMicro(10)]);
    expect(ledger().filter((l) => l.bucket === 'protection').map((l) => l.ref)).toEqual([a, b, c, d]);
    expect(res.mismatch).toBe(false);
    // The move that changed nothing was read all the same: the cursor is past it.
    expect(w.db.kvGet(TREASURY_KV.cursorSig)).toBe(nil);
    expect((await w.jobs.treasury.runOnce()).deposits).toBe(0);
    expectConserved(w);
  });

  it('recognises its own transfers in the wallet history and does not count them twice', async () => {
    await fund(w, 1000);
    expect((await rescue(HOLDER, 120)).status).toBe('confirmed');
    const q = queueEntry(w, HOLDER, 30);
    expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(30) })).status).toBe('confirmed');
    const before = ledger().length;
    const res = await w.jobs.treasury.runOnce();
    expect(res).toMatchObject({ deposits: 0, ownerOutflows: 0, mismatch: false, balanceMicro: toMicro(850) });
    expect(ledger()).toHaveLength(before);
    // What left the wallet is exactly what the sends table has a signature for.
    const signed = w.db.all<SendRow>('SELECT * FROM sends ORDER BY id').map((s) => s.sig);
    const left = (await w.settlement.usdcMoves(PAYOUT, null)).filter((m) => m.deltaMicro < 0).map((m) => m.sig);
    expect(signed).toHaveLength(2);
    expect(left).toEqual(signed);
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(580));
    expect(poolBalance(w.db, 'refund')).toBe(toMicro(270));
    expectConserved(w);
  });

  it('recognises its own transfer by its signature alone, and its fee never comes out of the pools', async () => {
    await fund(w, 1000);
    // The transfer lands and the sender never hears of it: the call fails, and so does its look at the chain.
    w.settlement.faults.push('throw-landed');
    w.settlement.failNext('outcome');
    expect((await rescue(HOLDER, 120)).status).toBe('unknown');
    const send = w.db.get<SendRow>('SELECT * FROM sends');
    if (!send) throw new Error('no send');
    expect(send.status).toBe('unknown');

    // The treasury meets the signature in the wallet's history, and that settles it.
    const res = await w.jobs.treasury.runOnce();
    expect(res).toMatchObject({ ownerOutflows: 0, mismatch: false });
    expect(w.db.get<SendRow>('SELECT * FROM sends')).toMatchObject({ status: 'confirmed', sig: send.sig });
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(580));
    // The fee was paid in SOL: no pool is charged for it, and the wallet's SOL is what went down.
    expect(ledger().filter((l) => l.reason === 'adjust')).toEqual([]);
    expect(w.db.kvGet(TREASURY_KV.feeLamports)).toBe((FEE_LAMPORTS - FAKE_FEE_LAMPORTS.margin).toString());
    expectConserved(w);

    // The very same amount leaving with a signature that is not ours: the owner moved that.
    w.clock.advance(HOUR);
    const foreign = w.settlement.debit(PAYOUT, toMicro(120));
    expect((await w.jobs.treasury.runOnce()).ownerOutflows).toBe(1);
    expect(ledger().filter((l) => l.reason === 'adjust').map((l) => l.ref)).toEqual([`out:${foreign}`, `out:${foreign}`]);
    expect(w.db.all('SELECT * FROM sends')).toHaveLength(1);
    expectConserved(w);
  });

  it('money the owner moves out is taken from both pools in proportion', async () => {
    await fund(w, 1000);
    const out = w.settlement.debit(PAYOUT, toMicro(100));
    const res = await w.jobs.treasury.runOnce();
    expect(res).toMatchObject({ ownerOutflows: 1, mismatch: false });
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(630));
    expect(poolBalance(w.db, 'refund')).toBe(toMicro(270));
    expect(ledger().filter((l) => l.reason === 'adjust').map((l) => [l.bucket, l.ref, l.delta])).toEqual([
      ['protection', `out:${out}`, -toMicro(70)],
      ['refund', `out:${out}`, -toMicro(30)],
    ]);
    // Replaying it changes nothing, even from the start of the wallet's history.
    await w.jobs.treasury.runOnce();
    w.db.kvDel(TREASURY_KV.cursorSig);
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ deposits: 0, ownerOutflows: 0, mismatch: false });
    expect(poolsTotal(w.db)).toBe(toMicro(900));
    expectConserved(w);
    expect(isPaused(w.db)).toBe(false);
  });

  it('pauses when the pools and the wallet disagree', async () => {
    await fund(w, 1000);
    // $50 leaves the wallet with nothing in its history to explain it.
    w.settlement.changeWithoutTrace(PAYOUT, -toMicro(50));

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

    expect(await rescue(HOLDER, 20)).toMatchObject({ status: 'refused', code: 'PAUSED' });
    expect(venueMicro(w, HOLDER)).toBe(0);
    expect(walletMicro(w, PAYOUT)).toBe(toMicro(950));

    // It does not lift itself: money is missing until the owner says otherwise.
    w.settlement.changeWithoutTrace(PAYOUT, toMicro(50));
    w.clock.advance(20_000);
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(isPaused(w.db)).toBe(true);
    expect(events('resume')).toHaveLength(0);
  });

  it('the wallet must match the pools to the micro: one too many or one too few is a mismatch', async () => {
    for (const delta of [1, -1]) {
      const world = makeWorld();
      await fund(world, 1000);
      expect((await world.jobs.treasury.runOnce()).mismatch).toBe(false);
      world.settlement.changeWithoutTrace(PAYOUT, delta);
      expect((await world.jobs.treasury.runOnce()).mismatch, `${delta}`).toBe(true);
      expect(isPaused(world.db)).toBe(false);
      expect((await world.jobs.treasury.runOnce()).mismatch, `${delta}`).toBe(true);
      expect(pauseInfo(world.db), `${delta}`).toMatchObject({ paused: true, source: 'pool-mismatch' });
    }
  });

  it('does not pause on a deposit that lands between reading the history and reading the wallet', async () => {
    await fund(w, 1000);
    let once = true;
    w.settlement.onRead = (method, owner) => {
      if (once && method === 'usdcBalance' && owner === PAYOUT) {
        once = false;
        w.settlement.credit(PAYOUT, toMicro(75));
      }
    };
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(true);
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(isPaused(w.db)).toBe(false);
    expect(poolsTotal(w.db)).toBe(toMicro(1075));
  });

  it('allows for a transfer that is in flight', async () => {
    await fund(w, 1000);
    // Broadcast and gone nowhere: debited from the pool, still in the wallet.
    w.settlement.faults.push('lost');
    expect((await rescue(HOLDER, 100)).status).toBe('unknown');
    expect(walletMicro(w, PAYOUT)).toBe(toMicro(1000));
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(toMicro(900));

    // Then it lands: debited from the pool and gone from the wallet.
    await w.jobs.sender.resolveOpen();
    expect(venueMicro(w, HOLDER)).toBe(toMicro(100));
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(isPaused(w.db)).toBe(false);

    // The other end of what the books allow: it has left the wallet, and nobody has been told yet.
    // It lands after the history was read and before the wallet is.
    w.settlement.faults.push('late');
    expect((await rescue(OTHER, 40)).status).toBe('unknown');
    let once = true;
    w.settlement.onRead = (method) => {
      if (once && method === 'usdcBalance') {
        once = false;
        w.settlement.mine();
      }
    };
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ mismatch: false, balanceMicro: toMicro(860) });
    expect(w.db.get<SendRow>('SELECT * FROM sends WHERE destination = ?', OTHER)?.status).toBe('unknown');
    // The next read of the history has its signature, and the transfer is settled from there.
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ mismatch: false, ownerOutflows: 0 });
    expect(w.db.get<SendRow>('SELECT * FROM sends WHERE destination = ?', OTHER)?.status).toBe('confirmed');
    expect(isPaused(w.db)).toBe(false);
    expectConserved(w);
  });

  it('reports the float only while its reading is fresh', async () => {
    await fund(w, 1000);
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(toMicro(1000));
    w.clock.advance(FLOAT_STALE_MS + 1);
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(0);
    await w.jobs.treasury.runOnce();
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(toMicro(1000));
  });

  it('a failed read books nothing twice and leaves the cursor where the books are', async () => {
    const first = w.settlement.credit(PAYOUT, toMicro(40));
    await w.jobs.treasury.runOnce();

    // The history cannot be read: nothing is booked and the cursor stays.
    w.settlement.credit(PAYOUT, toMicro(100));
    w.settlement.failNext('usdcMoves', new Error('503'));
    await expect(w.jobs.treasury.runOnce()).rejects.toThrow('503');
    expect(poolsTotal(w.db)).toBe(toMicro(40));
    expect(w.db.kvGet(TREASURY_KV.cursorSig)).toBe(first);
    w.clock.advance(HOUR);
    await w.jobs.treasury.runOnce();
    expect(poolsTotal(w.db)).toBe(toMicro(140));

    // The history is read and the wallet cannot be: what was booked stays booked, once.
    const third = w.settlement.credit(PAYOUT, toMicro(10));
    w.settlement.failNext('usdcBalance', new Error('504'));
    await expect(w.jobs.treasury.runOnce()).rejects.toThrow('504');
    expect(poolsTotal(w.db)).toBe(toMicro(150));
    expect(w.db.kvGet(TREASURY_KV.cursorSig)).toBe(third);
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ deposits: 0, mismatch: false, balanceMicro: toMicro(150) });
    expect(events('deposit')).toHaveLength(3);
    expectConserved(w);
  });

  it('a balance read at an older slot than the last move is not compared with the pools', async () => {
    await fund(w, 1000);
    const checkedAt = w.db.kvNum(TREASURY_KV.checkedAt);
    const before = w.settlement.slot;
    w.clock.advance(10_000);
    w.settlement.credit(PAYOUT, toMicro(75));
    // The node that answers for the balance has not seen the deposit: it still says 1000, as of an earlier slot.
    for (let i = 0; i < 3; i++) {
      w.settlement.answerStaleBalance(PAYOUT, toMicro(1000), before);
      expect(await w.jobs.treasury.runOnce()).toMatchObject({ deposits: i === 0 ? 1 : 0, mismatch: false, balanceMicro: null });
      w.clock.advance(10_000);
    }
    // Compared with the pools, that figure would have been $75 short three times over.
    expect(poolsTotal(w.db)).toBe(toMicro(1075));
    expect(isPaused(w.db)).toBe(false);
    // It did not replace the last good reading either, so the float goes stale and nothing is sized on it.
    expect(w.db.kvNum(TREASURY_KV.checkedAt)).toBe(checkedAt);
    expect(w.db.kvNum(TREASURY_KV.balance)).toBe(toMicro(1000));
    w.clock.advance(FLOAT_STALE_MS);
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(0);

    // A node that has caught up is believed again.
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ mismatch: false, balanceMicro: toMicro(1075) });
    expect(w.jobs.treasury.floatAvailableMicro()).toBe(toMicro(1075));
    // A reading taken at the very slot of the last move is new enough to be compared. The figure
    // handed back here is wrong on purpose: the mismatch is what shows the comparison ran.
    w.settlement.credit(PAYOUT, toMicro(5));
    w.settlement.answerStaleBalance(PAYOUT, toMicro(1075), w.settlement.slot);
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ deposits: 1, mismatch: true, balanceMicro: toMicro(1075) });
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ mismatch: false, balanceMicro: toMicro(1080) });
    expect(isPaused(w.db)).toBe(false);
  });

  it('pauses when the wallet is short of SOL for fees, and lifts by itself once it is topped up', async () => {
    await fund(w, 1000);
    expect(w.cfg.feeReserveSol).toBe(0.1);
    // Enough for the reserve and one rescue.
    w.settlement.setFeeBalance(PAYOUT, 100_000_000n + FAKE_FEE_LAMPORTS.margin);
    expect((await rescue(HOLDER, 20)).status).toBe('confirmed');
    // Exactly the reserve is still enough.
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ feeLow: false, mismatch: false });
    expect(isPaused(w.db)).toBe(false);

    // The next rescue eats into the reserve.
    expect((await rescue(OTHER, 20)).status).toBe('confirmed');
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ feeLow: true, mismatch: false });
    expect(pauseInfo(w.db)).toMatchObject({ paused: true, source: 'fee-reserve' });
    expect(pauseInfo(w.db).reason).toBe('the payout wallet has 0.082 SOL for fees, under the reserve of 0.1 SOL');
    expect(events('pause')).toHaveLength(1);
    w.clock.advance(MINUTE);
    expect(await rescue(HOLDER, 20)).toMatchObject({ status: 'refused', code: 'PAUSED' });
    // Still short: still paused, and not announced a second time.
    await w.jobs.treasury.runOnce();
    expect(events('pause')).toHaveLength(1);
    // The USDC was never in question.
    expectConserved(w);

    w.settlement.setFeeBalance(PAYOUT, 1_000_000_000n);
    expect(await w.jobs.treasury.runOnce()).toMatchObject({ feeLow: false });
    expect(isPaused(w.db)).toBe(false);
    expect(events('resume')).toHaveLength(1);
    expect((await rescue(HOLDER, 20)).status).toBe('confirmed');
  });

  it('topping up SOL does not lift a pause that is about missing money', async () => {
    await fund(w, 1000);
    w.settlement.setFeeBalance(PAYOUT, 0n);
    await w.jobs.treasury.runOnce();
    expect(pauseInfo(w.db).source).toBe('fee-reserve');
    // While that pause stands, money goes missing as well.
    w.settlement.changeWithoutTrace(PAYOUT, -toMicro(50));
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(true);
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(true);
    expect(pauseInfo(w.db).source).toBe('fee-reserve');

    // The SOL arrives. The run that lifts the fee pause leaves sending paused for the missing money.
    w.settlement.setFeeBalance(PAYOUT, FEE_LAMPORTS);
    await w.jobs.treasury.runOnce();
    expect(pauseInfo(w.db)).toMatchObject({ paused: true, source: 'pool-mismatch' });
    expect(events('resume')).toHaveLength(1);
    expect(events('pause')).toHaveLength(2);
    expect(await rescue(HOLDER, 20)).toMatchObject({ status: 'refused', code: 'PAUSED' });
  });

  it('a rehearsal pays no fees: a wallet with no SOL is reported and does not pause it', async () => {
    const dry = makeWorld({ cfg: { mode: 'dry-run' }, signer: () => new DryRunSigner(silentLogger, PAYOUT) });
    dry.settlement.credit(PAYOUT, toMicro(1000));
    dry.settlement.setFeeBalance(PAYOUT, 0n);
    expect(await dry.jobs.treasury.runOnce()).toMatchObject({ deposits: 1, feeLow: true, mismatch: false });
    expect(await dry.jobs.treasury.runOnce()).toMatchObject({ feeLow: true, mismatch: false });
    expect(isPaused(dry.db)).toBe(false);
    expect(dry.db.kvGet(TREASURY_KV.feeLamports)).toBe('0');
  });
});
