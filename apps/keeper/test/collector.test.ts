import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';
import { JupiterApi } from '../src/adapters/live/jupiter-api';
import { makeConnection } from '../src/adapters/live/solana';
import { buildCollector, buildFeeSource } from '../src/collector';
import { exchangeSlippageBps, floorMicro, lamportsOf, sol, usdToLamports } from '../src/collector/amounts';
import { MIN_SWAP_USD, type Collector } from '../src/collector/collector';
import type { CollectorWallet } from '../src/collector/types';
import { testConfig } from '../src/config';
import type { Ctx } from '../src/core/context';
import { silentLogger } from '../src/log';
import type { Settlement } from '../src/ports';
import { PAYOUT as SOLANA_PAYOUT, addr, makeWorld as makeKeeperWorld } from './helpers';
import {
  COLLECTOR,
  OVERHEAD,
  PX,
  RESERVE,
  SOL,
  TICK_MS,
  TX_FEE,
  VALID_FOR,
  batchOf,
  makeCollector,
  makeWorld,
  pass,
  runToEnd,
  said,
  swapsOf,
  txsOf,
  worth,
  type World,
} from './helpers-collector';
import { deadRpc } from './helpers-live';

const MINUTE = 60_000;
/** The most one swap may carry at the pretend venue's price: 2,000 dollars of SOL. */
const CAP = usdToLamports(2_000, PX) ?? 0n;
/** The least worth swapping. */
const LEAST = usdToLamports(MIN_SWAP_USD, PX) ?? 0n;

/** What the wallet held before must still be there: the collector moves only what a batch claimed, and never its reserve. */
function expectOwnFundsUntouched(w: World): void {
  expect(w.chain.sol).toBeGreaterThanOrEqual(w.own);
  expect(w.chain.sol).toBeGreaterThanOrEqual(RESERVE);
}

/** Runs passes until the batch reaches a stage (or stops being active). */
async function untilStage(w: World, collector: Collector, stage: string, id = 1): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await collector.tick();
    const b = batchOf(w, id);
    if (b && (b.stage === stage || b.status !== 'active')) return;
    w.clock.advance(TICK_MS);
  }
  throw new Error(`batch ${id} never reached ${stage}`);
}

const swappedLamports = (w: World, id = 1): bigint =>
  swapsOf(w, id)
    .filter((s) => s.status === 'filled')
    .reduce((sum, s) => sum + BigInt(s.lamports), 0n);

describe('fee collector: the whole trip', () => {
  it('claims the fees, swaps the SOL, and counts the USDC that reached the payout wallet', async () => {
    const w = makeWorld({ claimable: 10n * SOL });
    const collector = makeCollector(w);
    await runToEnd(w, collector);

    const swapped = 10n * SOL - TX_FEE - OVERHEAD;
    expect(batchOf(w)).toMatchObject({ status: 'done', stage: 'done', error: null, claimed_lamports: (10n * SOL).toString(), usdc_micro: worth(swapped) });
    // The batch's figure is what the chain shows in the payout wallet, to the micro.
    expect(w.chain.payoutUsdc).toBe(worth(swapped));
    expect(w.chain.collectorUsdc).toBe(0);
    expect(w.chain.poolFees).toBe(0n);
    expect(swapsOf(w)).toMatchObject([{ seq: 1, status: 'filled', lamports: swapped.toString(), out_micro: worth(swapped) }]);
    // One claim and one swap were signed, each sent once, and there was nothing to forward.
    expect(w.wallet.count('claim')).toBe(1);
    expect(w.wallet.count('swap')).toBe(1);
    expect(w.wallet.count('forward')).toBe(0);
    expect(w.chain.broadcasts).toHaveLength(2);
    expect(txsOf(w)).toMatchObject([
      { step: 'claim', status: 'landed', spent_lamports: TX_FEE.toString() },
      { step: 'swap:1', status: 'landed', spent_lamports: (swapped + TX_FEE).toString() },
    ]);
    // Every signed transaction was on file, with its last valid height, before it went anywhere.
    for (const t of txsOf(w)) expect(t.last_valid_height).toBe(1_000 + VALID_FOR);
    // The wallet keeps what it had, and a little dust the batch could not swap.
    expectOwnFundsUntouched(w);
    expect(w.chain.sol - w.own).toBe(OVERHEAD - TX_FEE);
  });

  it('stopping and restarting before every single pass repeats nothing', async () => {
    const w = makeWorld({ claimable: 10n * SOL });
    for (let i = 0; i < 30; i++) {
      // A collector made afresh on the same database and chain: all it knew in memory is gone.
      const collector = makeCollector(w);
      await collector.tick();
      w.clock.advance(TICK_MS);
      if (batchOf(w)?.status === 'done') break;
    }
    expect(batchOf(w)).toMatchObject({ status: 'done', usdc_micro: w.chain.payoutUsdc });
    expect(w.wallet.signedTxs).toHaveLength(2);
    expect(w.chain.broadcasts).toHaveLength(2);
    expect(w.chain.landed.size).toBe(2);
    expectOwnFundsUntouched(w);
  });

  it('sends a large claim as several swaps, none above the limit', async () => {
    const w = makeWorld({ claimable: 80n * SOL });
    const collector = makeCollector(w);
    await runToEnd(w, collector);

    const swaps = swapsOf(w);
    expect(swaps.map((s) => s.status)).toEqual(['filled', 'filled', 'filled']);
    for (const s of swaps) expect(BigInt(s.lamports)).toBeLessThanOrEqual(CAP);
    expect(BigInt(swaps[0]?.lamports ?? '0')).toBe(CAP);
    expect(BigInt(swaps[1]?.lamports ?? '0')).toBe(CAP);
    // One swap at a time: each was asked for only after the one before was finalized and read.
    expect(w.swapper.quotes.map((q) => q.lamports)).toEqual(swaps.map((s) => BigInt(s.lamports)));
    // Everything the claim paid went out, less the fees and a remainder too small to swap.
    const fees = TX_FEE * 4n;
    const left = 80n * SOL - fees - swappedLamports(w);
    expect(left).toBeGreaterThanOrEqual(0n);
    expect(left - OVERHEAD).toBeLessThan(LEAST);
    expect(batchOf(w)).toMatchObject({ status: 'done', usdc_micro: swaps.reduce((s, x) => s + x.out_micro, 0) });
    expect(w.chain.payoutUsdc).toBe(batchOf(w)?.usdc_micro);
    expectOwnFundsUntouched(w);
  });

  it('starts at most one batch per interval, none under the minimum, and one at a time', async () => {
    const w = makeWorld({ claimable: SOL / 5n });
    const collector = makeCollector(w);
    // 0.2 SOL is under the 0.25 minimum: it stays in the pool, and the exchange is not even asked.
    await pass(w, collector, 5);
    expect(batchOf(w)).toBeUndefined();
    expect(w.swapper.probes).toHaveLength(0);

    w.chain.poolFees = SOL;
    await runToEnd(w, collector);
    expect(batchOf(w, 1)).toMatchObject({ status: 'done' });
    // More fees arrive at once. Nothing starts until five minutes after the last batch did.
    w.chain.poolFees = 2n * SOL;
    const started = w.db.get<{ ts_created: number }>('SELECT ts_created FROM fee_batches WHERE id = 1')?.ts_created ?? 0;
    while (w.clock.now() - started < 5 * MINUTE - TICK_MS) await pass(w, collector);
    expect(batchOf(w, 2)).toBeUndefined();
    await pass(w, collector, 2);
    expect(batchOf(w, 2)).toMatchObject({ status: 'active', stage: 'claim' });
    // While it is in flight no other is started, however long it takes and however much is waiting.
    w.chain.autoLand = false;
    w.chain.poolFees = 50n * SOL;
    w.clock.advance(20 * MINUTE);
    await pass(w, collector, 3);
    expect(batchOf(w, 3)).toBeUndefined();
  });

  it('a claim that pays nothing ends the batch as empty', async () => {
    const w = makeWorld({ claimable: 3n * SOL });
    // Somebody else claimed in the same moment: ours lands and pays zero.
    w.chain.claimPays = 0n;
    const collector = makeCollector(w);
    for (let i = 0; i < 10 && batchOf(w)?.status !== 'empty'; i++) await pass(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'empty', stage: 'done', claimed_lamports: '0', usdc_micro: null });
    expect(w.wallet.count('swap')).toBe(0);
    expect(w.swapper.quotes).toHaveLength(0);
    expect(w.chain.payoutUsdc).toBe(0);
    // An empty batch does not make the next one wait out the interval: fees still waiting are gone for at once.
    w.chain.claimPays = null;
    await runToEnd(w, collector);
    expect(batchOf(w, 2)).toMatchObject({ status: 'done', claimed_lamports: (3n * SOL).toString() });
    expect(batchOf(w, 3)).toBeUndefined();
  });

  it('fees worth less than a swap are left in the pool, and a claim that paid that little is left in the wallet', async () => {
    // 0.01 SOL is sixty cents: under the dollar a swap must be worth, whatever the minimum is set to.
    const small = makeWorld({ claimable: SOL / 100n });
    const waiting = makeCollector(small, { settings: { minClaimLamports: SOL / 1000n } });
    await pass(small, waiting, 4);
    expect(batchOf(small)).toBeUndefined();
    expect(waiting.blockedReason()).toMatch(/the fees waiting are worth less than a swap/);
    expect(small.swapper.probes).toHaveLength(0);

    // A claim that paid less than was waiting, and too little to swap: the batch ends with the SOL where it is.
    const w = makeWorld({ claimable: SOL });
    w.chain.claimPays = SOL / 100n;
    const collector = makeCollector(w);
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done', claimed_lamports: (SOL / 100n).toString(), usdc_micro: 0 });
    expect(w.wallet.count('swap')).toBe(0);
    expect(said(w).some((l) => l.includes('too small to be worth a swap'))).toBe(true);
    expectOwnFundsUntouched(w);
  });
});

describe('fee collector: exactly once', () => {
  it('a process that dies after signing and before filing has sent nothing, and the step is made once', async () => {
    const w = makeWorld();
    const dying: CollectorWallet = {
      address: w.wallet.address,
      solLamports: () => w.wallet.solLamports(),
      usdcMicro: () => w.wallet.usdcMicro(),
      sign: async (tx) => {
        await w.wallet.sign(tx);
        throw new Error('the process died');
      },
    };
    const first = makeCollector(w, { wallet: dying });
    await pass(w, first, 3);
    // The signature existed for a moment and was never on file: so it was never sent, and cannot land.
    const lost = w.wallet.signedTxs[0]?.sig ?? '';
    expect(txsOf(w)).toHaveLength(0);
    expect(w.chain.timesSent(lost)).toBe(0);

    const second = makeCollector(w);
    await runToEnd(w, second);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
    expect(w.chain.landed.has(lost)).toBe(false);
    expect([...w.chain.landed.values()].filter((t) => t.plan.kind === 'claim')).toHaveLength(1);
    expect(w.chain.poolFees).toBe(0n);
  });

  it('a process that dies after filing and before sending sends the same bytes after the restart, and signs nothing again', async () => {
    const w = makeWorld();
    // The RPCs take nothing: the claim is signed and on file, and has not gone anywhere.
    w.chain.refuseBroadcasts = 1;
    await pass(w, makeCollector(w), 2);
    expect(txsOf(w)).toMatchObject([{ step: 'claim', status: 'signed' }]);
    expect(w.chain.broadcasts).toHaveLength(0);

    const again = makeCollector(w);
    await runToEnd(w, again);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
    expect(w.wallet.count('claim')).toBe(1);
    expect(w.chain.timesSent(w.wallet.signedTxs[0]?.sig ?? '')).toBe(1);
  });

  it('a process that dies after sending and before recording it reads what happened, and repeats nothing', async () => {
    for (const lands of [true, false]) {
      const w = makeWorld();
      w.chain.autoLand = lands;
      const dies: Pick<Settlement, 'broadcast' | 'outcome'> = {
        broadcast: async (raw) => {
          await w.chain.broadcast(raw);
          throw new Error('the process died');
        },
        outcome: (tx) => w.chain.outcome(tx),
      };
      await pass(w, makeCollector(w, { settlement: dies }), 2);
      // On file as never sent, though the network has it.
      expect(txsOf(w)).toMatchObject([{ step: 'claim', status: 'signed' }]);
      expect(w.chain.broadcasts).toHaveLength(1);

      const again = makeCollector(w);
      await pass(w, again);
      if (!lands) {
        // Still possible: the very same bytes go out again, and nothing new is signed.
        expect(w.wallet.count('claim')).toBe(1);
        expect(w.chain.timesSent(w.wallet.signedTxs[0]?.sig ?? '')).toBe(2);
        w.chain.autoLand = true;
        w.chain.landAll();
      }
      await runToEnd(w, again);
      expect(batchOf(w)).toMatchObject({ status: 'done' });
      expect(w.wallet.count('claim')).toBe(1);
      expect(w.wallet.count('swap')).toBe(1);
      expect([...w.chain.landed.values()].filter((t) => t.plan.kind === 'claim')).toHaveLength(1);
    }
  });

  it('a broadcast the RPCs refuse is offered again on the next pass, unchanged, and never signed twice', async () => {
    const w = makeWorld();
    const collector = makeCollector(w);
    w.chain.refuseBroadcasts = 3;
    await pass(w, collector, 4);
    expect(w.wallet.count('claim')).toBe(1);
    expect(w.chain.broadcasts).toHaveLength(0);
    expect(txsOf(w)).toMatchObject([{ step: 'claim', status: 'signed' }]);
    expect(said(w).filter((l) => l.includes('did not take a collector transaction'))).toHaveLength(1);
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
    expect(w.wallet.count('claim')).toBe(1);
  });

  it('a transaction that stays pending is waited for, the same bytes sent again, and no second one is signed', async () => {
    const w = makeWorld();
    w.chain.autoLand = false;
    const collector = makeCollector(w);
    // Twenty minutes of passes with the block height standing still.
    await pass(w, collector, 40);
    const sig = w.wallet.signedTxs[0]?.sig ?? '';
    expect(w.wallet.signedTxs).toHaveLength(1);
    expect(batchOf(w)).toMatchObject({ status: 'active', stage: 'claim' });
    expect(txsOf(w)).toMatchObject([{ step: 'claim', sig, status: 'sent' }]);
    // Sent again every pass or so, always the one signature.
    expect(w.chain.timesSent(sig)).toBeGreaterThan(30);
    expect(new Set(w.chain.broadcasts).size).toBe(1);

    w.chain.autoLand = true;
    w.chain.landAll();
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
    expect(w.wallet.count('claim')).toBe(1);
  });

  it('only a transaction that has expired is replaced, and once', async () => {
    const w = makeWorld();
    w.chain.autoLand = false;
    const collector = makeCollector(w);
    await pass(w, collector, 4);
    const first = w.wallet.signedTxs[0]?.sig ?? '';
    // One block before its last valid height it may still land: nothing new is signed.
    w.chain.height = 1_000 + VALID_FOR;
    await pass(w, collector, 3);
    expect(w.wallet.count('claim')).toBe(1);
    // Past it, and never seen: it can no longer land, so another claim is made. Exactly one.
    w.chain.height += 1;
    await pass(w, collector, 3);
    expect(w.wallet.count('claim')).toBe(2);
    expect(txsOf(w)).toMatchObject([
      { step: 'claim', sig: first, status: 'expired' },
      { step: 'claim', status: 'sent', last_valid_height: w.chain.height + VALID_FOR },
    ]);
    // The first really is dead: the chain will not take it, so the two cannot both land.
    expect(w.chain.land(first)).toBe(false);
    w.chain.autoLand = true;
    w.chain.landAll();
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done', claimed_lamports: (10n * SOL).toString() });
    expect(w.wallet.count('claim')).toBe(2);
    expect([...w.chain.landed.values()].filter((t) => t.plan.kind === 'claim')).toHaveLength(1);
  });

  it('a swap whose order expired unsent is closed as void and asked for again, and is not counted as a failure', async () => {
    const w = makeWorld();
    const collector = makeCollector(w);
    await untilStage(w, collector, 'swap');
    w.chain.autoLand = false;
    await pass(w, collector, 2);
    expect(swapsOf(w)).toMatchObject([{ seq: 1, status: 'open' }]);
    w.chain.height += VALID_FOR + 1;
    await pass(w, collector);
    expect(swapsOf(w)).toMatchObject([{ seq: 1, status: 'void', out_micro: 0 }]);
    expect(swapsOf(w)[0]?.note).toMatch(/expired before it landed/);
    w.chain.autoLand = true;
    await runToEnd(w, collector);
    expect(swapsOf(w).map((s) => s.status)).toEqual(['void', 'filled']);
    expect(batchOf(w)).toMatchObject({ status: 'done', usdc_micro: w.chain.payoutUsdc });
    expect(w.wallet.count('swap')).toBe(2);
    // The swap that expired cost nothing, so the second carried the same SOL.
    expect(swapsOf(w)[1]?.lamports).toBe(swapsOf(w)[0]?.lamports);
    expectOwnFundsUntouched(w);
  });

  it('an RPC that cannot say what became of a transaction is waited out, and nothing is repeated', async () => {
    const w = makeWorld();
    const collector = makeCollector(w);
    await pass(w, collector, 2);
    w.chain.outcomeDown = true;
    await pass(w, collector, 10);
    expect(batchOf(w)).toMatchObject({ status: 'active', stage: 'claim' });
    expect(w.wallet.signedTxs).toHaveLength(1);
    expect(said(w).some((l) => l.includes('collection step will be retried'))).toBe(true);
    w.chain.outcomeDown = false;
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
    expect(w.wallet.count('claim')).toBe(1);
  });

  it('a finalized claim that cannot be read yet is read again, and not made again', async () => {
    const w = makeWorld();
    const collector = makeCollector(w);
    w.fees.unreadable = true;
    await pass(w, collector, 6);
    expect(batchOf(w)).toMatchObject({ status: 'active', stage: 'claim', claimed_lamports: null });
    expect(txsOf(w)).toMatchObject([{ step: 'claim', status: 'landed' }]);
    w.fees.unreadable = false;
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
    expect(w.wallet.count('claim')).toBe(1);
  });
});

describe('fee collector: when a transaction fails on chain', () => {
  it('a claim that fails sets the batch aside, starts no other, and is made again only when told to', async () => {
    const w = makeWorld();
    w.chain.failing.push('claim');
    const collector = makeCollector(w);
    await pass(w, collector, 6);
    expect(batchOf(w)).toMatchObject({ status: 'stuck', stage: 'claim' });
    expect(batchOf(w)?.error).toMatch(/claim: the claim transaction failed on chain/);
    expect(said(w, 'error').some((l) => l.includes('needs a person to look'))).toBe(true);
    // Nothing else starts while a batch is set aside, and a restart leaves it alone.
    w.clock.advance(30 * MINUTE);
    const restarted = makeCollector(w);
    await pass(w, restarted, 6);
    expect(batchOf(w, 2)).toBeUndefined();
    expect(w.wallet.count('claim')).toBe(1);
    expect(w.chain.poolFees).toBe(10n * SOL);

    // The owner has looked. Retrying makes the claim again; what failed stays on file and on the batch's bill.
    expect(restarted.retry(1)).toBe(true);
    expect(restarted.retry(1)).toBe(false);
    await runToEnd(w, restarted);
    expect(batchOf(w)).toMatchObject({ status: 'done', error: null });
    expect(w.wallet.count('claim')).toBe(2);
    expect(txsOf(w).map((t) => `${t.step} ${t.status}`)).toEqual(['claim:retired failed', 'claim landed', 'swap:1 landed']);
    // The failed claim's fee came out of the wallet, so the batch swaps that much less.
    expect(swappedLamports(w)).toBe(10n * SOL - 2n * TX_FEE - OVERHEAD);
    expectOwnFundsUntouched(w);
  });

  it('a swap that fails on chain moved nothing and is asked for again; three in a row set the batch aside', async () => {
    const w = makeWorld();
    w.chain.failing.push('swap', 'swap', 'swap');
    const collector = makeCollector(w);
    await pass(w, collector, 20);
    expect(batchOf(w)).toMatchObject({ status: 'stuck', stage: 'swap' });
    expect(batchOf(w)?.error).toMatch(/swap: 3 swaps in a row failed on chain/);
    expect(swapsOf(w).map((s) => s.status)).toEqual(['void', 'void', 'void']);
    for (const s of swapsOf(w)) expect(s.note).toMatch(/^failed on chain: the SOL is still in the collector wallet/);
    expect(w.wallet.count('swap')).toBe(3);
    // Nothing reached the payout wallet, and the SOL is still in the collector wallet: only fees were spent.
    expect(w.chain.payoutUsdc).toBe(0);
    expect(w.chain.sol).toBe(w.own + 10n * SOL - 4n * TX_FEE);

    // Retried by its owner, the failures are no longer held against it.
    expect(collector.retry(1)).toBe(true);
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done', usdc_micro: w.chain.payoutUsdc });
    expect(swapsOf(w).map((s) => s.status)).toEqual(['void', 'void', 'void', 'filled']);
    expect(swapsOf(w)[0]?.note).toMatch(/^before a retry: failed on chain/);
    // The claim's fee and the three failed swaps' fees came out of what the claim paid.
    expect(swappedLamports(w)).toBe(10n * SOL - 4n * TX_FEE - OVERHEAD);
    expectOwnFundsUntouched(w);
  });

  it('failures that are not one after another do not set the batch aside', async () => {
    const w = makeWorld({ claimable: 80n * SOL });
    w.chain.failing.push('swap', 'swap');
    const collector = makeCollector(w);
    for (let i = 0; i < 30 && swapsOf(w).filter((s) => s.status === 'filled').length === 0; i++) await pass(w, collector);
    // Two failed, one delivered. Two more failures now are a new run of two, not four.
    w.chain.failing.push('swap', 'swap');
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done', usdc_micro: w.chain.payoutUsdc });
    expect(swapsOf(w).filter((s) => s.status === 'void')).toHaveLength(4);
    expect(swapsOf(w).filter((s) => s.status === 'filled')).toHaveLength(3);
  });

  it('a batch set aside can be closed by hand, and a finished one cannot', async () => {
    const w = makeWorld({ claimable: 80n * SOL });
    const collector = makeCollector(w);
    for (let i = 0; i < 30 && swapsOf(w).filter((s) => s.status === 'filled').length === 0; i++) await pass(w, collector);
    w.chain.failing.push('swap', 'swap', 'swap');
    await pass(w, collector, 20);
    expect(batchOf(w)).toMatchObject({ status: 'stuck' });
    const delivered = w.chain.payoutUsdc;
    expect(delivered).toBe(worth(CAP));

    expect(collector.close(1)).toBe(true);
    // Closed with what really reached the payout wallet, and with why. Nothing is moved by closing.
    expect(batchOf(w)).toMatchObject({ status: 'done', stage: 'done', usdc_micro: delivered });
    expect(batchOf(w)?.error).toMatch(/closed by hand; it had stopped at swap: 3 swaps in a row/);
    expect(collector.close(1)).toBe(false);
    expect(collector.retry(1)).toBe(false);
    const solBefore = w.chain.sol;
    // The next batch may start, and swaps only what its own claim pays: the SOL the closed batch left is not touched.
    w.chain.poolFees = SOL;
    w.clock.advance(10 * MINUTE);
    await runToEnd(w, collector);
    expect(batchOf(w, 2)).toMatchObject({ status: 'done' });
    expect(swappedLamports(w, 2)).toBe(SOL - TX_FEE - OVERHEAD);
    expect(w.chain.sol).toBeGreaterThanOrEqual(solBefore);
  });
});

describe('fee collector: what a batch may spend', () => {
  it("never swaps more than its own claim paid, whatever else is in the wallet", async () => {
    // The wallet holds 50 SOL of its own. The claim pays 2.
    const w = makeWorld({ claimable: 2n * SOL, sol: 50n * SOL });
    const collector = makeCollector(w);
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
    expect(swappedLamports(w)).toBe(2n * SOL - TX_FEE - OVERHEAD);
    expect(w.chain.sol).toBeGreaterThanOrEqual(50n * SOL);
    expectOwnFundsUntouched(w);
  });

  it('is sized by what the claim really paid, not by what was waiting when it was made', async () => {
    const w = makeWorld({ claimable: 5n * SOL, sol: 50n * SOL });
    // Part of the fees went elsewhere between the read and the claim.
    w.chain.claimPays = SOL;
    const collector = makeCollector(w);
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done', claimed_lamports: SOL.toString() });
    expect(swappedLamports(w)).toBe(SOL - TX_FEE - OVERHEAD);
    expect(w.chain.sol).toBeGreaterThanOrEqual(50n * SOL);
  });

  it('never touches the reserve: a wallet that holds exactly its reserve ends with at least that', async () => {
    const w = makeWorld({ claimable: 10n * SOL, sol: RESERVE });
    const collector = makeCollector(w);
    let lowest = w.chain.sol;
    for (let i = 0; i < 20 && batchOf(w)?.status !== 'done'; i++) {
      await pass(w, collector);
      if (w.chain.sol < lowest) lowest = w.chain.sol;
    }
    expect(batchOf(w)).toMatchObject({ status: 'done' });
    expect(lowest).toBeGreaterThanOrEqual(RESERVE);
  });

  it('SOL that left the wallet for another reason is not made up from the reserve: the batch is set aside', async () => {
    const w = makeWorld({ claimable: 10n * SOL });
    const collector = makeCollector(w);
    await untilStage(w, collector, 'swap');
    // Something else spent most of what the claim paid.
    w.chain.sol -= 9n * SOL + SOL / 2n;
    await pass(w, collector, 12);
    expect(batchOf(w)).toMatchObject({ status: 'stuck', stage: 'swap' });
    expect(batchOf(w)?.error).toMatch(/not enough to swap what this batch has left without touching its reserve/);
    // It swapped what the wallet could spare and stopped there.
    expect(swapsOf(w).filter((s) => s.status === 'filled')).toHaveLength(1);
    expect(w.chain.sol).toBeGreaterThanOrEqual(RESERVE);
  });

  it('a wallet under its reserve starts nothing, and says so', async () => {
    const w = makeWorld({ sol: RESERVE - 1n });
    const collector = makeCollector(w);
    await pass(w, collector, 5);
    expect(batchOf(w)).toBeUndefined();
    expect(w.wallet.signedTxs).toHaveLength(0);
    expect(collector.blockedReason()).toMatch(/the collector wallet holds 0\.099999999 SOL, less than the 0\.1 it keeps for fees: send it SOL/);
    // Said once, not on every pass.
    expect(said(w).filter((l) => l.includes('no new collection will start'))).toHaveLength(1);
  });
});

describe('fee collector: forwarding, with a swapper that pays the collector wallet', () => {
  it('sends on exactly what the swaps delivered, in one transfer', async () => {
    const w = makeWorld({ claimable: 80n * SOL, deliversTo: 'collector' });
    const collector = makeCollector(w);
    await untilStage(w, collector, 'forward');
    const delivered = swapsOf(w).reduce((s, x) => s + x.out_micro, 0);
    expect(w.chain.collectorUsdc).toBe(delivered);
    expect(w.chain.payoutUsdc).toBe(0);
    await runToEnd(w, collector);
    expect(w.forwarder.built).toEqual([delivered]);
    expect(w.chain.collectorUsdc).toBe(0);
    expect(w.chain.payoutUsdc).toBe(delivered);
    expect(batchOf(w)).toMatchObject({ status: 'done', usdc_micro: delivered });
    expect(w.wallet.count('forward')).toBe(1);
    expect(txsOf(w).at(-1)).toMatchObject({ step: 'forward', status: 'landed', spent_lamports: TX_FEE.toString() });
  });

  it('a transfer that is built and refused is waited on; one that fails on chain sets the batch aside until retried', async () => {
    const w = makeWorld({ claimable: 5n * SOL, deliversTo: 'collector' });
    const collector = makeCollector(w);
    w.forwarder.refusal = 'the simulation moved another amount';
    await untilStage(w, collector, 'forward');
    await pass(w, collector, 4);
    expect(batchOf(w)).toMatchObject({ status: 'active', stage: 'forward' });
    expect(w.wallet.count('forward')).toBe(0);
    expect(said(w).some((l) => l.includes('the transfer to the payout wallet was built and not signed'))).toBe(true);

    w.forwarder.refusal = null;
    w.chain.failing.push('forward');
    await pass(w, collector, 4);
    expect(batchOf(w)).toMatchObject({ status: 'stuck', stage: 'forward' });
    expect(batchOf(w)?.error).toMatch(/the USDC is still in the collector wallet/);
    const delivered = swapsOf(w).reduce((s, x) => s + x.out_micro, 0);
    expect(w.chain.collectorUsdc).toBe(delivered);

    expect(collector.retry(1)).toBe(true);
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done', usdc_micro: delivered });
    expect(w.chain.payoutUsdc).toBe(delivered);
    expect(w.wallet.count('forward')).toBe(2);
  });

  it('refuses to be built without a forwarder', () => {
    const w = makeWorld({ deliversTo: 'collector' });
    expect(() => makeCollector(w, { forwarder: null })).toThrow(/needs a forwarder/);
  });
});

describe('fee collector: guards', () => {
  it('claims nothing while the exchange will not give an order the collector signs: fees are not pulled into a wallet with no way on', async () => {
    const w = makeWorld();
    w.swapper.refusal = 'the swap is not one the collector signs: an instruction of a program that has no place in a swap';
    const collector = makeCollector(w);
    await pass(w, collector, 4);
    expect(batchOf(w)).toBeUndefined();
    expect(w.chain.poolFees).toBe(10n * SOL);
    expect(w.wallet.signedTxs).toHaveLength(0);
    expect(collector.blockedReason()).toMatch(/the exchange's order is not one the collector signs/);
    // Asked once, then again only after a pause; said once.
    expect(w.swapper.probes).toHaveLength(1);
    expect(said(w).filter((l) => l.includes('fees are waiting and are being left in the pool'))).toHaveLength(1);
    w.clock.advance(5 * MINUTE);
    await pass(w, collector);
    expect(w.swapper.probes).toHaveLength(2);

    w.swapper.refusal = null;
    w.clock.advance(5 * MINUTE);
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
  });

  it('tries the way on with no more SOL than the wallet holds before the claim, and never signs what it tried', async () => {
    const w = makeWorld({ claimable: 80n * SOL });
    const collector = makeCollector(w);
    await pass(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'active', stage: 'claim' });
    // The first real swap will be 33 SOL. The wallet holds 0.11 today, so that is what the question is asked with.
    expect(w.swapper.probes).toEqual([{ lamports: w.own - OVERHEAD, terms: { slippageBps: exchangeSlippageBps(1), solPrice: PX } }]);
    expect(w.swapper.quotes).toHaveLength(0);
    expect(w.wallet.signedTxs).toHaveLength(0);
    // A richer wallet is asked about one swap, not the whole of a large claim.
    const rich = makeWorld({ claimable: 80n * SOL, sol: 100n * SOL });
    await pass(rich, makeCollector(rich));
    expect(rich.swapper.probes.map((p) => p.lamports)).toEqual([CAP]);
  });

  it('claims nothing while the exchange offers too little: the price is checked while the fees are still in the pool', async () => {
    const w = makeWorld();
    // The exchange prices SOL 2% under the venue. One percent is allowed.
    w.chain.marketPx = PX * 0.98;
    const collector = makeCollector(w);
    await pass(w, collector, 3);
    expect(batchOf(w)).toBeUndefined();
    expect(collector.blockedReason()).toMatch(/offers too little/);
    w.chain.marketPx = PX;
    w.clock.advance(5 * MINUTE);
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
  });

  it('holds a swap against the venue price itself, whatever the swapper let through', async () => {
    const w = makeWorld();
    const collector = makeCollector(w);
    await untilStage(w, collector, 'swap');
    // The price moves after the claim, and the adapter (wrongly) hands the order over anyway.
    w.chain.marketPx = PX * 0.98;
    w.swapper.checksFloor = false;
    await pass(w, collector, 4);
    expect(w.wallet.count('swap')).toBe(0);
    expect(swapsOf(w)).toHaveLength(0);
    expect(said(w).some((l) => l.includes('the exchange offers too little for the SOL'))).toBe(true);
    w.chain.marketPx = PX;
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
  });

  it('with no price from the venue nothing is claimed and the exchange is not asked; mid-batch, nothing is swapped', async () => {
    const w = makeWorld();
    w.px = null;
    const collector = makeCollector(w);
    await pass(w, collector, 4);
    expect(batchOf(w)).toBeUndefined();
    expect(w.swapper.probes).toHaveLength(0);
    expect(collector.blockedReason()).toMatch(/SOL's price at the venue is not known/);

    w.px = PX;
    await untilStage(w, collector, 'swap');
    w.px = null;
    await pass(w, collector, 4);
    expect(w.swapper.quotes).toHaveLength(0);
    expect(w.wallet.count('swap')).toBe(0);
    w.px = PX;
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
  });

  it('an exchange that cannot be reached, or an order refused mid-batch, is waited out', async () => {
    const w = makeWorld();
    const collector = makeCollector(w);
    await untilStage(w, collector, 'swap');
    w.swapper.down = true;
    await pass(w, collector, 3);
    w.swapper.down = false;
    w.swapper.refusal = 'the simulation failed: {"InstructionError":[6,{"Custom":6001}]}';
    await pass(w, collector, 3);
    expect(batchOf(w)).toMatchObject({ status: 'active', stage: 'swap' });
    expect(w.wallet.count('swap')).toBe(0);
    expect(said(w).some((l) => l.includes('the exchange did not give an order it will sign'))).toBe(true);
    w.swapper.refusal = null;
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
  });

  it('a claim that is built and refused is not signed, and is tried again', async () => {
    const w = makeWorld();
    w.fees.refusal = 'the simulation added less SOL to the collector wallet than is waiting';
    const collector = makeCollector(w);
    await pass(w, collector, 5);
    expect(batchOf(w)).toMatchObject({ status: 'active', stage: 'claim' });
    expect(w.wallet.signedTxs).toHaveLength(0);
    expect(said(w).some((l) => l.includes('the claim was built and not signed'))).toBe(true);
    w.fees.refusal = null;
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
  });

  it('starts nothing while the pool, the position or the wallets are not as they must be', async () => {
    const sentences = [
      "the collector wallet may not claim this position's fees: the position belongs to somebody else",
      'the payout wallet has no USDC account yet',
    ];
    for (const [i, sentence] of sentences.entries()) {
      const w = makeWorld();
      if (i === 0) w.fees.trouble = sentence;
      else w.swapper.trouble = sentence;
      const collector = makeCollector(w);
      await pass(w, collector, 4);
      expect(batchOf(w)).toBeUndefined();
      expect(collector.blockedReason()).toBe(sentence);
      expect(w.swapper.probes).toHaveLength(0);
      // Put right, it is noticed at the next check, ten minutes on.
      w.fees.trouble = null;
      w.swapper.trouble = null;
      w.clock.advance(10 * MINUTE);
      await runToEnd(w, collector);
      expect(batchOf(w)).toMatchObject({ status: 'done' });
    }
    // One wallet in both roles would undo the reason there are two.
    const same = makeWorld();
    const collector = makeCollector(same, { settings: { payoutAddress: COLLECTOR } });
    await pass(same, collector, 3);
    expect(collector.blockedReason()).toMatch(/the collector wallet and the payout wallet are the same address/);
    expect(batchOf(same)).toBeUndefined();
    // A pool that cannot be read is not a pool that is fine.
    const dark = makeWorld();
    dark.fees.down = true;
    const blind = makeCollector(dark);
    await pass(dark, blind, 3);
    expect(blind.blockedReason()).toMatch(/could not be checked/);
    expect(batchOf(dark)).toBeUndefined();
  });

  it('does nothing at all while the kill file is present', async () => {
    const w = makeWorld();
    w.killed = true;
    const collector = makeCollector(w);
    await pass(w, collector, 5);
    expect(batchOf(w)).toBeUndefined();
    expect(w.swapper.probes).toHaveLength(0);

    // Put there mid-batch: nothing is signed, and what was already signed is not sent again either.
    w.killed = false;
    w.chain.autoLand = false;
    await pass(w, collector, 2);
    const sig = w.wallet.signedTxs[0]?.sig ?? '';
    expect(w.chain.timesSent(sig)).toBe(1);
    w.killed = true;
    await pass(w, collector, 10);
    expect(w.chain.timesSent(sig)).toBe(1);
    expect(w.wallet.signedTxs).toHaveLength(1);
    w.chain.autoLand = true;
    w.chain.landAll();
    await pass(w, collector, 5);
    expect(batchOf(w)).toMatchObject({ status: 'active', stage: 'claim' });
    expect(w.wallet.count('swap')).toBe(0);

    w.killed = false;
    await runToEnd(w, collector);
    expect(batchOf(w)).toMatchObject({ status: 'done' });
    expect(w.wallet.signedTxs).toHaveLength(2);
  });

  it('a rehearsal reads, asks, checks and reports, and never signs or sends anything', async () => {
    const w = makeWorld({ claimable: 10n * SOL });
    // No key at all: a wallet that throws if it is ever asked to sign.
    w.wallet.hasKey = false;
    let asked = 0;
    const noKey: CollectorWallet = {
      address: w.wallet.address,
      solLamports: () => w.wallet.solLamports(),
      usdcMicro: () => w.wallet.usdcMicro(),
      sign: (tx) => {
        asked++;
        return w.wallet.sign(tx);
      },
    };
    const collector = makeCollector(w, { live: false, wallet: noKey });
    await pass(w, collector, 10);
    expect(asked).toBe(0);
    expect(w.wallet.signedTxs).toHaveLength(0);
    expect(w.chain.broadcasts).toHaveLength(0);
    expect(w.db.all('SELECT * FROM fee_batches')).toHaveLength(0);
    expect(w.db.all('SELECT * FROM fee_txs')).toHaveLength(0);
    expect(w.chain.poolFees).toBe(10n * SOL);
    expect(w.swapper.quotes).toHaveLength(0);

    const reports = w.lines.filter((l) => l.msg === 'collector rehearsal: nothing is signed or sent');
    // Once an hour, not on every pass.
    expect(reports).toHaveLength(1);
    const probe = w.own - OVERHEAD;
    expect(reports[0]?.data).toMatchObject({
      feesWaitingSol: 10,
      worthUsd: 600,
      firstSwapSol: sol(probe),
      swapWouldDeliverUsd: Number((worth(probe) / 1e6).toFixed(2)),
      route: 'Pretend',
      minimumSol: 0.25,
      claim: 'simulates clean',
      wouldClaimNow: true,
      blockedBy: 'nothing',
      collectorWalletSol: sol(w.own),
    });
    // And it says what would stop a live run.
    const blocked = makeWorld();
    blocked.fees.trouble = "the collector wallet may not claim this position's fees: the position belongs to somebody else";
    await pass(blocked, makeCollector(blocked, { live: false }), 2);
    const report = blocked.lines.find((l) => l.msg === 'collector rehearsal: nothing is signed or sent');
    expect(report?.data).toMatchObject({ feesWaitingSol: 10, claim: 'not tried', wouldClaimNow: false, blockedBy: blocked.fees.trouble });
    expect(blocked.wallet.signedTxs).toHaveLength(0);
  });
});

describe('fee collector: its arithmetic', () => {
  it('the floor is the venue price less the allowed slippage, rounded up, in whole micro', () => {
    // 1 SOL at 60 dollars, 1% allowed: 59.40 exactly.
    expect(floorMicro(SOL, 60, 1)).toBe(59_400_000);
    // Rounded AGAINST the collector: a fraction of a micro goes up.
    expect(floorMicro(1n, 60, 1)).toBe(1);
    expect(floorMicro(123_456_789n, 61.655, 1)).toBe(Math.ceil(0.123456789 * 61.655 * 0.99 * 1e6));
    // 3.443658 SOL at 61.655 is 212.31873399 dollars; less 1% is 210.1955466501: up to the next micro.
    expect(floorMicro(3_443_658_000n, 61.655, 1)).toBe(210_195_547);
    // 1.25% is exact, not a float's idea of it.
    expect(floorMicro(SOL, 100, 1.25)).toBe(98_750_000);
    expect(floorMicro(SOL, 60, 0)).toBe(60_000_000);
    // No price, no floor, no swap.
    for (const px of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(floorMicro(SOL, px, 1)).toBeNull();
    expect(floorMicro(0n, 60, 1)).toBeNull();
    expect(floorMicro(SOL, 60, 100)).toBeNull();
    expect(floorMicro(SOL, 60, -1)).toBeNull();
  });

  it('the size limit is dollars at the venue price, rounded down, in whole lamports', () => {
    expect(usdToLamports(2_000, 60)).toBe(33_333_333_333n);
    expect(usdToLamports(60, 60)).toBe(SOL);
    expect(usdToLamports(1, 61.655)).toBe(16_219_284n);
    expect(usdToLamports(0, 60)).toBe(0n);
    for (const px of [0, -5, Number.NaN]) expect(usdToLamports(100, px)).toBeNull();
    expect(usdToLamports(-1, 60)).toBeNull();
    // Settings written in SOL become lamports once, and lamports become SOL only for people to read.
    expect(lamportsOf(0.25)).toBe(250_000_000n);
    expect(lamportsOf(0.1)).toBe(100_000_000n);
    expect(sol(1_500_000_000n)).toBe(1.5);
  });

  it('the exchange is told to allow half of what the collector allows, and never less than a tenth of a percent', () => {
    expect(exchangeSlippageBps(1)).toBe(50);
    expect(exchangeSlippageBps(2)).toBe(100);
    expect(exchangeSlippageBps(0.05)).toBe(10);
    expect(exchangeSlippageBps(5)).toBe(250);
  });
});

describe('fee collector: settings and the key', () => {
  const POOL = addr(0x9001);
  const POSITION = addr(0x9002);
  const TOKEN = addr(0x70);
  /** Pieces the runtime hands over. Nothing here reaches a network: the collector is only put together. */
  const parts = (ctx: Ctx) => {
    const conn = makeConnection('https://solana.invalid', { timeoutMs: 1_000, fetch: deadRpc });
    const jupiter = new JupiterApi({ clock: ctx.clock, log: silentLogger, fetch: async () => Promise.reject(new Error('the network is not to be used here')) });
    return { conn, jupiter, fees: buildFeeSource(ctx, conn), settlement: ctx.settlement };
  };
  const ctxFor = (mode: 'demo' | 'dry-run' | 'live', over: { tokenAddress?: string | null; collectorAddress?: string | null; enabled?: boolean } = {}): Ctx => {
    const w = makeKeeperWorld();
    const base = testConfig();
    const cfg = testConfig({
      mode,
      network: 'mainnet',
      tokenAddress: over.tokenAddress === undefined ? TOKEN : over.tokenAddress,
      poolAddress: POOL,
      positionAddress: POSITION,
      payoutAddress: SOLANA_PAYOUT,
      collector: { ...base.collector, enabled: over.enabled ?? true, collectorAddress: over.collectorAddress === undefined ? COLLECTOR : over.collectorAddress },
    });
    return { ...w.ctx, cfg, mode };
  };

  it('is built only when switched on, outside the demo, with a token, its pool and its position', () => {
    const on = ctxFor('dry-run');
    expect(buildFeeSource(on, parts(on).conn)).not.toBeNull();
    expect(buildCollector(on, {}, parts(on))).not.toBeNull();
    const off = ctxFor('dry-run', { enabled: false });
    // The fees waiting are read for the site whether or not anything collects them.
    expect(buildFeeSource(off, parts(off).conn)).not.toBeNull();
    expect(buildCollector(off, {}, parts(off))).toBeNull();
    const demo = ctxFor('demo');
    expect(buildFeeSource(demo, parts(demo).conn)).toBeNull();
    expect(buildCollector(demo, {}, parts(demo))).toBeNull();
    const prelaunch = ctxFor('dry-run', { tokenAddress: null });
    expect(buildFeeSource(prelaunch, parts(prelaunch).conn)).toBeNull();
    expect(buildCollector(prelaunch, {}, parts(prelaunch))).toBeNull();
    const noPool = ctxFor('dry-run');
    expect(buildFeeSource({ ...noPool, cfg: { ...noPool.cfg, poolAddress: null } }, parts(noPool).conn)).toBeNull();
  });

  it('takes the key out of the environment even when it is not used, and never builds a signer outside live mode', () => {
    for (const ctx of [ctxFor('demo'), ctxFor('dry-run'), ctxFor('dry-run', { enabled: false }), ctxFor('live', { enabled: false }), ctxFor('dry-run', { tokenAddress: null })]) {
      const env: NodeJS.ProcessEnv = { COLLECTOR_PRIVATE_KEY: 'placeholder-not-a-key', OTHER: 'stays' };
      expect(() => buildCollector(ctx, env, parts(ctx))).not.toThrow();
      expect(env).toEqual({ OTHER: 'stays' });
    }
  });

  it('in live mode a key that is not one, or is another wallet\'s, stops the start, before launch too', () => {
    // A throwaway key made for this test, in memory only. It has never held anything.
    const pair = Keypair.generate();
    const key = bs58.encode(pair.secretKey);
    const mine = pair.publicKey.toBase58();

    const live = ctxFor('live', { collectorAddress: mine });
    const env: NodeJS.ProcessEnv = { COLLECTOR_PRIVATE_KEY: key };
    expect(buildCollector(live, env, parts(live))).not.toBeNull();
    expect(env['COLLECTOR_PRIVATE_KEY']).toBeUndefined();

    const notAKey: NodeJS.ProcessEnv = { COLLECTOR_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(() => buildCollector(live, notAKey, parts(live))).toThrow(/COLLECTOR_PRIVATE_KEY must be a base58 Solana secret key/);
    expect(notAKey['COLLECTOR_PRIVATE_KEY']).toBeUndefined();
    expect(() => buildCollector(live, {}, parts(live))).toThrow(/COLLECTOR_PRIVATE_KEY must be/);
    // The right kind of key for the wrong wallet. Nothing about the key is repeated in the error.
    const other = ctxFor('live');
    let message = '';
    try {
      buildCollector(other, { COLLECTOR_PRIVATE_KEY: key }, parts(other));
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toBe('COLLECTOR_PRIVATE_KEY does not belong to COLLECTOR_ADDRESS');
    expect(message).not.toContain(key.slice(0, 8));

    // Before the token is launched there is nothing to collect from: no collector, and the key is still checked and dropped.
    const waiting = ctxFor('live', { tokenAddress: null, collectorAddress: mine });
    const early: NodeJS.ProcessEnv = { COLLECTOR_PRIVATE_KEY: key };
    expect(buildCollector(waiting, early, parts(waiting))).toBeNull();
    expect(early['COLLECTOR_PRIVATE_KEY']).toBeUndefined();
    const wrongEarly = ctxFor('live', { tokenAddress: null });
    expect(() => buildCollector(wrongEarly, { COLLECTOR_PRIVATE_KEY: key }, parts(wrongEarly))).toThrow(/does not belong to COLLECTOR_ADDRESS/);
  });

  it('a rehearsal built by the runtime has a wallet that cannot sign', async () => {
    const ctx = ctxFor('dry-run');
    const collector = buildCollector(ctx, {}, parts(ctx));
    expect(collector).not.toBeNull();
    // Its first pass finds that nothing can be read (the network here is dead) and starts nothing.
    await collector?.tick();
    expect(collector?.blockedReason()).toMatch(/could not be checked/);
    expect(ctx.db.all('SELECT * FROM fee_batches')).toHaveLength(0);
  });
});
