import { describe, expect, it } from 'vitest';
import { parseTransaction, serializeTransaction, toEventSelector, type LocalAccount, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { buildCollector } from '../src/collector';
import { MIN_TRANSFER_USD, RELAY_GAS_RESERVE, floorMicro, hype, relaySlippageBps, usdToWei, type Collector } from '../src/collector/collector';
import { MontraFees, SendVia, ViemWallet } from '../src/collector/live/evm';
import { HyperliquidPayoutLedger, RelayApi, checkQuote, readStatus } from '../src/collector/live/relay';
import { RelayRefusal, WouldRevert, type Hex, type TxReceipt } from '../src/collector/types';
import { ConfigError, ELYSIUM_GENERAL_RPC, RELAY_API_URL, RELAY_ROUTER_ELYSIUM, loadConfig, testConfig } from '../src/config';
import type { Exchange, HlLedgerUpdate } from '../src/ports';
import { addr, makeWorld } from './helpers';
import {
  DEV,
  FEE_PER_GAS,
  GAS,
  HYPE,
  PAYOUT,
  PX,
  RELAY_FEE,
  ROUTER,
  TICK_MS,
  batchOf,
  makeChains,
  makeCollector,
  runToEnd,
  transfersOf,
  type Chains,
} from './helpers-collector';

const MINUTE = 60_000;
/** Gas set aside for one transfer at the pretend chain's fee cap. */
const RESERVE = RELAY_GAS_RESERVE * FEE_PER_GAS;
/** What the pretend Relay delivers for an amount of HYPE, in micro USDC. */
const worth = (wei: bigint): number => Math.floor(hype(wei) * PX * (1 - RELAY_FEE) * 1e6);

/** What the wallet held before must still be there: the collector moves only what a batch claimed. */
function expectOwnFundsUntouched(c: Chains): void {
  expect(c.wallet.balance).toBeGreaterThanOrEqual(c.own);
}

/** Runs passes until the batch reaches a stage (or stops being active). */
async function untilStage(c: Chains, collector: Collector, stage: string, id = 1): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await collector.tick();
    const b = batchOf(c, id);
    if (b && (b.stage === stage || b.status !== 'active')) return;
    c.clock.advance(TICK_MS);
  }
  throw new Error(`batch ${id} never reached ${stage}`);
}

describe('fee collector: the whole trip', () => {
  it('claims the fees, hands them to Relay and counts the USDC once the payout wallet shows it', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    await runToEnd(c, collector);

    const sent = 10n * HYPE - GAS - RESERVE;
    expect(batchOf(c)).toMatchObject({ status: 'done', stage: 'done', error: null, claimed_wei: (10n * HYPE).toString(), usdc_micro: worth(sent) });
    expect(transfersOf(c)).toEqual([expect.objectContaining({ seq: 1, status: 'filled', amount_wei: sent.toString(), out_micro: worth(sent) })]);
    // Two transactions in all: the claim, then one deposit to Relay's router carrying exactly that amount.
    expect(c.wallet.mined.map((m) => [m.req.to, m.req.valueWei, m.ok])).toEqual([
      [addr(0x400c), 0n, true],
      [ROUTER, sent, true],
    ]);
    expect(c.payout.total()).toBe(worth(sent));
    // Relay was told to allow half the collector's own limit, and its minimum cleared the floor.
    expect(c.relay.quotes).toEqual([{ amountWei: sent, slippageBps: relaySlippageBps(1) }]);
    expect(c.relay.orders[0]?.minimumMicro).toBeGreaterThanOrEqual(floorMicro(sent, PX, 1));
    expectOwnFundsUntouched(c);
    expect(collector.blockedReason()).toBeNull();
  });

  it('stopping and restarting before every single pass repeats nothing', async () => {
    const c = makeChains();
    for (let i = 0; i < 40; i++) {
      // A brand-new collector each pass: it knows only what is in the database.
      await makeCollector(c).tick();
      if (i > 1 && batchOf(c)?.status === 'done') break;
      c.clock.advance(TICK_MS);
    }
    expect(batchOf(c)?.status).toBe('done');
    expect(c.wallet.mined).toHaveLength(2);
    expect(c.relay.orders).toHaveLength(1);
    expect(c.payout.arrivals).toHaveLength(1);
    expect(batchOf(c)?.usdc_micro).toBe(c.payout.total());
    expectOwnFundsUntouched(c);
  });

  it('sends a large batch as several transfers, none above the limit', async () => {
    const c = makeChains();
    const collector = makeCollector(c, { settings: { maxOrderUsd: 200 } });
    await runToEnd(c, collector);

    const cap = usdToWei(200, PX);
    const t = transfersOf(c);
    expect(t.map((x) => x.status)).toEqual(['filled', 'filled', 'filled']);
    expect(t.map((x) => BigInt(x.amount_wei) <= cap)).toEqual([true, true, true]);
    expect(BigInt(t[0]!.amount_wei)).toBe(cap);
    expect(BigInt(t[1]!.amount_wei)).toBe(cap);
    // Every transfer was followed to the end before the next began.
    expect(c.relay.orders.map((o) => o.state.state)).toEqual(['delivered', 'delivered', 'delivered']);
    const moved = t.reduce((s, x) => s + BigInt(x.amount_wei), 0n);
    expect(moved).toBeLessThanOrEqual(10n * HYPE - 4n * GAS);
    expect(batchOf(c)).toMatchObject({ status: 'done', usdc_micro: c.payout.total() });
    expect(c.payout.total()).toBe(t.reduce((s, x) => s + x.out_micro, 0));
    expectOwnFundsUntouched(c);
  });

  it('starts at most one batch per interval, none under the minimum, and one at a time', async () => {
    const c = makeChains({ claimable: HYPE / 2n });
    const collector = makeCollector(c);
    for (let i = 0; i < 5; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    // Half a HYPE is under the 1 HYPE minimum: nothing is claimed.
    expect(batchOf(c)).toBeUndefined();
    expect(c.wallet.prepared).toHaveLength(0);

    c.fees.claimable = 3n * HYPE;
    await runToEnd(c, collector);
    expect(batchOf(c, 1)?.status).toBe('done');

    // More fees arrive at once, but the interval since the last batch has not passed.
    c.fees.claimable = 5n * HYPE;
    await collector.tick();
    expect(batchOf(c, 2)).toBeUndefined();
    c.clock.advance(5 * MINUTE);
    await collector.tick();
    expect(batchOf(c, 2)).toMatchObject({ status: 'active', stage: 'claim' });
    // While that one is in flight no other is started, whatever the clock says.
    c.fees.claimable = 9n * HYPE;
    c.wallet.autoMine = false;
    c.clock.advance(10 * MINUTE);
    await collector.tick();
    expect(batchOf(c, 3)).toBeUndefined();
  });
});

describe('fee collector: when a transaction goes wrong', () => {
  it('a broadcast the RPC refuses is offered again on the next pass, unchanged, and never signed twice', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    await collector.tick();
    c.wallet.dropBroadcasts = 2;
    await collector.tick();
    expect(c.wallet.prepared).toHaveLength(1);
    expect(c.wallet.broadcasts).toHaveLength(1);
    expect(c.wallet.mined).toHaveLength(0);
    // It never reached the chain, so there is nothing to wait for: the next pass offers the very same bytes.
    c.clock.advance(TICK_MS);
    await collector.tick();
    expect(c.wallet.broadcasts).toHaveLength(2);
    expect(c.wallet.mined).toHaveLength(0);
    c.clock.advance(TICK_MS);
    await collector.tick();
    expect(c.wallet.broadcasts).toHaveLength(3);
    expect(new Set(c.wallet.broadcasts).size).toBe(1);
    expect(c.wallet.prepared).toHaveLength(1);
    await runToEnd(c, collector);
    expect(batchOf(c)?.status).toBe('done');
    expect(c.wallet.mined).toHaveLength(2);
  });

  it('a transaction the RPC took but no block has yet is sent again only every few minutes', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.wallet.autoMine = false;
    await collector.tick();
    await collector.tick();
    expect(c.wallet.broadcasts).toHaveLength(1);
    c.clock.advance(TICK_MS);
    await collector.tick();
    expect(c.wallet.broadcasts).toHaveLength(1);
    c.clock.advance(3 * MINUTE);
    await collector.tick();
    expect(c.wallet.broadcasts).toHaveLength(2);
    expect(new Set(c.wallet.broadcasts).size).toBe(1);
    expect(c.wallet.prepared).toHaveLength(1);
  });

  it('a transaction that never lands is signed afresh at the same nonce, and only one of the two can count', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.wallet.autoMine = false;
    await collector.tick();
    await collector.tick();
    expect(c.wallet.prepared).toHaveLength(1);
    c.clock.advance(21 * MINUTE);
    await collector.tick(); // gives up on the first
    await collector.tick(); // signs a second
    expect(c.wallet.prepared).toHaveLength(2);
    expect(c.wallet.prepared[1]?.nonce).toBe(c.wallet.prepared[0]?.nonce);
    c.wallet.autoMine = true;
    c.wallet.mineAll();
    await runToEnd(c, collector);
    // Both were in the mempool; the chain took one. The claim happened once.
    expect(c.wallet.mined.filter((m) => m.req.to === addr(0x400c))).toHaveLength(1);
    expect(batchOf(c)).toMatchObject({ status: 'done', claimed_wei: (10n * HYPE).toString() });
    expectOwnFundsUntouched(c);
  });

  it('a claim that reverts sets the batch aside, starts no other, and is made again only when told to', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.fees.claimReverts = true;
    await runToEnd(c, collector);
    expect(batchOf(c)).toMatchObject({ status: 'stuck', stage: 'claim' });
    expect(batchOf(c)?.error).toMatch(/claim transaction reverted/);

    c.clock.advance(HOUR);
    await collector.tick();
    await collector.tick();
    // A problem nobody has looked at stops new batches: they do not pile up.
    expect(batchOf(c, 2)).toBeUndefined();
    // And the claim is not quietly made again.
    expect(c.wallet.prepared).toHaveLength(1);

    // Told to go on while the cause is still there: one more claim, which reverts too, and it waits again.
    expect(collector.retry(1)).toBe(true);
    expect(collector.retry(1)).toBe(false);
    await runToEnd(c, collector);
    expect(batchOf(c)).toMatchObject({ status: 'stuck', stage: 'claim' });
    expect(c.wallet.prepared).toHaveLength(2);

    // With the cause gone, a retry makes the claim afresh and the batch runs to the end.
    c.fees.claimReverts = false;
    expect(collector.retry(1)).toBe(true);
    await runToEnd(c, collector);
    expect(batchOf(c)).toMatchObject({ status: 'done', error: null, claimed_wei: (10n * HYPE).toString(), usdc_micro: c.payout.total() });
    expect(c.wallet.mined.filter((m) => m.req.to === addr(0x400c)).map((m) => m.ok)).toEqual([false, false, true]);
    // The gas of all three claims came out of the batch, not out of the wallet's own HYPE.
    expect(BigInt(transfersOf(c)[0]!.amount_wei)).toBe(10n * HYPE - 3n * GAS - RESERVE);
    expectOwnFundsUntouched(c);
  });

  it('a claim that reverted is left alone across restarts: only a retry makes it again', async () => {
    const c = makeChains();
    c.fees.claimReverts = true;
    await runToEnd(c, makeCollector(c));
    expect(batchOf(c)).toMatchObject({ status: 'stuck', stage: 'claim' });
    c.fees.claimReverts = false;
    for (let i = 0; i < 4; i++) {
      await makeCollector(c).tick();
      c.clock.advance(HOUR);
    }
    expect(c.wallet.prepared).toHaveLength(1);
    expect(batchOf(c)).toMatchObject({ status: 'stuck', stage: 'claim' });

    const collector = makeCollector(c);
    expect(collector.retry(1)).toBe(true);
    await runToEnd(c, collector);
    expect(batchOf(c)).toMatchObject({ status: 'done', usdc_micro: c.payout.total() });
  });

  it('a receipt recorded just before a stop is acted on after it, and the step is not repeated', async () => {
    const c = makeChains();
    await makeCollector(c).tick(); // starts the batch
    await makeCollector(c).tick(); // signs and sends the claim, which is mined
    expect(c.wallet.mined).toHaveLength(1);
    // The process recorded the receipt and died before moving the batch on.
    c.db.run("UPDATE fee_txs SET status = 'mined', gas_wei = ? WHERE step = 'claim'", GAS.toString());
    expect(batchOf(c)).toMatchObject({ status: 'active', stage: 'claim' });

    await makeCollector(c).tick();
    expect(batchOf(c)).toMatchObject({ stage: 'relay', claimed_wei: (10n * HYPE).toString() });
    // No second claim was signed.
    expect(c.wallet.prepared.filter((p) => p.req.to === addr(0x400c))).toHaveLength(1);

    // The same holds for the deposit to Relay.
    const collector = makeCollector(c);
    await collector.tick(); // quotes and sends the deposit, which is mined
    c.db.run("UPDATE fee_txs SET status = 'mined', gas_wei = ? WHERE step = 'relay:1'", GAS.toString());
    await runToEnd(c, makeCollector(c));
    expect(c.wallet.mined.filter((m) => m.req.to === ROUTER)).toHaveLength(1);
    expect(batchOf(c)?.status).toBe('done');
    expect(c.payout.arrivals).toHaveLength(1);
    expectOwnFundsUntouched(c);
  });

  it('a deposit that reverts on chain moves nothing, and a fresh order is funded instead', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.depositReverts = 1;
    await runToEnd(c, collector);

    const t = transfersOf(c);
    expect(t.map((x) => x.status)).toEqual(['void', 'filled']);
    expect(t[0]?.note).toMatch(/reverted on chain/);
    // The gas the failed attempt burned came out of the batch, not out of the wallet's own HYPE.
    expect(BigInt(t[1]!.amount_wei)).toBe(10n * HYPE - 2n * GAS - RESERVE);
    expect(c.relay.orders.map((o) => o.state.state)).toEqual(['waiting', 'delivered']);
    expect(batchOf(c)).toMatchObject({ status: 'done', usdc_micro: c.payout.total() });
    expectOwnFundsUntouched(c);
  });

  it('a deposit that keeps reverting sets the batch aside with the HYPE still in the wallet', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.depositReverts = 99;
    await runToEnd(c, collector);
    expect(batchOf(c)).toMatchObject({ status: 'stuck', stage: 'relay' });
    expect(batchOf(c)?.error).toMatch(/reverted 3 times/);
    expect(transfersOf(c).map((x) => x.status)).toEqual(['void', 'void', 'void']);
    expect(c.payout.arrivals).toHaveLength(0);
    // Only gas is gone: everything claimed is still there.
    expect(c.wallet.balance).toBe(c.own + 10n * HYPE - 4n * GAS);

    // Told to go on, it gets three fresh tries: it is not set aside again at once for the old ones.
    c.depositReverts = 1;
    expect(collector.retry(1)).toBe(true);
    await runToEnd(c, collector);
    const t = transfersOf(c);
    expect(t.map((x) => x.status)).toEqual(['void', 'void', 'void', 'void', 'filled']);
    expect(t.slice(0, 3).every((x) => /^before a retry: reverted on chain/.test(x.note ?? ''))).toBe(true);
    expect(t[3]?.note).toMatch(/^reverted on chain/);
    // What all four failed deposits burned in gas still came out of the batch.
    expect(BigInt(t[4]!.amount_wei)).toBe(10n * HYPE - 5n * GAS - RESERVE);
    expect(batchOf(c)).toMatchObject({ status: 'done', usdc_micro: c.payout.total() });
    expectOwnFundsUntouched(c);
  });

  it('a deposit that would revert is never signed, and a fresh order is asked for', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    await untilStage(c, collector, 'relay');
    c.wallet.wouldRevert = 'execution reverted: too little received';
    await collector.tick();
    expect(transfersOf(c)).toEqual([expect.objectContaining({ seq: 1, status: 'void' })]);
    expect(transfersOf(c)[0]?.note).toMatch(/not signed: it would have reverted/);
    expect(c.wallet.prepared.filter((p) => p.req.to === ROUTER)).toHaveLength(0);

    c.wallet.wouldRevert = null;
    await runToEnd(c, collector);
    expect(transfersOf(c).map((x) => x.status)).toEqual(['void', 'filled']);
    expect(batchOf(c)?.status).toBe('done');
    expectOwnFundsUntouched(c);
  });

  it('an order that could not be signed in time is dropped for a fresh one, at a fresh price', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    await untilStage(c, collector, 'relay');
    c.wallet.simulationError = 'the node is not answering';
    await collector.tick();
    expect(transfersOf(c)).toEqual([expect.objectContaining({ seq: 1, status: 'quoted' })]);
    c.clock.advance(2 * MINUTE);
    await collector.tick();
    expect(transfersOf(c)[0]).toMatchObject({ status: 'void' });
    expect(transfersOf(c)[0]?.note).toMatch(/not signed in time/);

    c.wallet.simulationError = null;
    await runToEnd(c, collector);
    expect(transfersOf(c).map((x) => x.status)).toEqual(['void', 'filled']);
    expect(c.wallet.mined.filter((m) => m.req.to === ROUTER)).toHaveLength(1);
    expect(batchOf(c)?.status).toBe('done');
  });
});

describe('fee collector: when Relay does not deliver', () => {
  it('a refund sets the batch aside and says where the money is', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.relay.next = ['refund'];
    await runToEnd(c, collector);
    expect(batchOf(c)).toMatchObject({ status: 'stuck', stage: 'relay' });
    expect(batchOf(c)?.error).toMatch(/sent the deposit back to the dev wallet on Elysium/);
    expect(transfersOf(c)).toEqual([expect.objectContaining({ status: 'refunded', out_micro: 0 })]);
    expect(c.payout.arrivals).toHaveLength(0);

    // Nothing new starts while it waits for a person.
    c.fees.claimable = 5n * HYPE;
    c.clock.advance(HOUR);
    await collector.tick();
    expect(batchOf(c, 2)).toBeUndefined();

    // Told to go on, it does not send that HYPE a second time: it is no longer the batch's to send.
    c.fees.claimable = 0n;
    expect(collector.retry(1)).toBe(true);
    await runToEnd(c, collector);
    expect(batchOf(c)).toMatchObject({ status: 'done', usdc_micro: 0 });
    expect(c.wallet.mined.filter((m) => m.req.to === ROUTER)).toHaveLength(1);

    // With that cleared, collecting goes on as usual.
    c.fees.claimable = 5n * HYPE;
    c.clock.advance(HOUR);
    await runToEnd(c, collector);
    expect(batchOf(c, 2)).toMatchObject({ status: 'done', usdc_micro: c.payout.total() });
  });

  it('a failure Relay will not refund sets the batch aside', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.relay.next = ['fail'];
    await runToEnd(c, collector);
    expect(batchOf(c)).toMatchObject({ status: 'stuck', stage: 'relay' });
    expect(batchOf(c)?.error).toMatch(/will not refund it by itself: the refund address is blocked/);
    expect(transfersOf(c)[0]).toMatchObject({ status: 'sent' });

    // Trying again cannot help here: Relay's answer is final, so the batch is set aside again.
    expect(collector.retry(1)).toBe(true);
    await collector.tick();
    expect(batchOf(c)).toMatchObject({ status: 'stuck', stage: 'relay' });
    c.fees.claimable = 5n * HYPE;
    c.clock.advance(HOUR);
    await collector.tick();
    expect(batchOf(c, 2)).toBeUndefined();

    // A person who has dealt with it closes the batch. That moves nothing and keeps the record of what happened.
    const balance = c.wallet.balance;
    expect(collector.close(1)).toBe(true);
    expect(collector.close(1)).toBe(false);
    expect(batchOf(c)).toMatchObject({ status: 'done', stage: 'done', usdc_micro: 0 });
    expect(batchOf(c)?.error).toMatch(/closed by hand; it had stopped at relay: Relay failed/);
    expect(transfersOf(c)[0]).toMatchObject({ status: 'sent', out_micro: 0 });
    expect(transfersOf(c)[0]?.note).toMatch(/closed by hand: this deposit was no longer followed/);
    expect(c.wallet.balance).toBe(balance);
    expect(c.wallet.mined.filter((m) => m.req.to === ROUTER)).toHaveLength(1);

    // And collecting goes on with the next batch.
    await runToEnd(c, collector);
    expect(batchOf(c, 2)).toMatchObject({ status: 'done', usdc_micro: c.payout.total() });
    expect(c.payout.arrivals).toHaveLength(1);
  });

  it('a batch still waiting can be closed by hand too, and a finished one cannot', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    await untilStage(c, collector, 'relay');
    // An order is on file but could not be signed: the claimed HYPE waits in the dev wallet.
    c.wallet.simulationError = 'the node is not answering';
    await collector.tick();
    expect(transfersOf(c)).toEqual([expect.objectContaining({ seq: 1, status: 'quoted' })]);
    expect(batchOf(c)).toMatchObject({ status: 'active', stage: 'relay' });

    expect(collector.close(1)).toBe(true);
    expect(batchOf(c)).toMatchObject({ status: 'done', stage: 'done', usdc_micro: 0 });
    expect(batchOf(c)?.error).toMatch(/closed by hand at the relay stage/);
    expect(transfersOf(c)[0]).toMatchObject({ status: 'void' });
    expect(transfersOf(c)[0]?.note).toMatch(/closed by hand before this was funded/);
    // The HYPE is where it was, for the owner to move.
    const left = c.own + 10n * HYPE - GAS;
    expect(c.wallet.balance).toBe(left);
    expect(collector.close(1)).toBe(false);
    expect(collector.close(99)).toBe(false);
    expect(collector.retry(1)).toBe(false);

    // The next batch moves only what it claimed itself: the closed batch's HYPE is not swept up with it.
    c.wallet.simulationError = null;
    c.fees.claimable = 3n * HYPE;
    c.clock.advance(HOUR);
    await runToEnd(c, collector);
    expect(batchOf(c, 2)).toMatchObject({ status: 'done', usdc_micro: c.payout.total() });
    expect(c.wallet.mined.filter((m) => m.req.to === ROUTER).map((m) => m.req.valueWei)).toEqual([3n * HYPE - GAS - RESERVE]);
    expect(c.wallet.balance).toBeGreaterThanOrEqual(left);
    expect(collector.close(2)).toBe(false);
  });

  it('a deposit Relay never picks up is waited on, then set aside, and finishes if it turns up', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.relay.next = ['ignore'];
    for (let i = 0; i < 30; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    // A quarter of an hour in, it is still simply waiting.
    expect(batchOf(c)).toMatchObject({ status: 'active', stage: 'relay' });
    expect(transfersOf(c)[0]).toMatchObject({ status: 'sent' });
    c.clock.advance(20 * MINUTE);
    await collector.tick();
    expect(batchOf(c)).toMatchObject({ status: 'stuck' });
    expect(batchOf(c)?.error).toMatch(/Relay has not picked it up/);

    // It was only slow. The deposit is found and the batch completes without sending anything again.
    const order = c.relay.orders[0]!;
    c.payout.arrivals.push({ hash: '0xlate', micro: order.expectedMicro, time: c.clock.now() });
    order.state = { state: 'delivered', hashes: ['0xLATE'] };
    collector.retry(1);
    await runToEnd(c, collector);
    expect(batchOf(c)).toMatchObject({ status: 'done', usdc_micro: order.expectedMicro });
    expect(c.wallet.mined.filter((m) => m.req.to === ROUTER)).toHaveLength(1);
  });

  it('Relay saying "delivered" is not enough: the payout wallet has to show it', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.relay.ledgerLag = true;
    for (let i = 0; i < 12; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    expect(c.relay.orders[0]?.state.state).toBe('delivered');
    expect(transfersOf(c)[0]).toMatchObject({ status: 'sent', out_micro: 0 });
    expect(batchOf(c)).toMatchObject({ status: 'active', stage: 'relay' });

    c.relay.settleLate();
    await runToEnd(c, collector);
    expect(transfersOf(c)[0]).toMatchObject({ status: 'filled', out_micro: c.payout.total() });
    expect(batchOf(c)?.status).toBe('done');
  });

  it('and if the payout wallet never shows it, the batch is set aside', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.relay.ledgerLag = true;
    await untilStage(c, collector, 'relay');
    for (let i = 0; i < 6; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    c.clock.advance(31 * MINUTE);
    await collector.tick();
    expect(batchOf(c)).toMatchObject({ status: 'stuck' });
    expect(batchOf(c)?.error).toMatch(/payout wallet's ledger does not show it/);
  });

  it('an arrival Relay names differently is matched by its size, once', async () => {
    const c = makeChains();
    const collector = makeCollector(c, { settings: { maxOrderUsd: 200 } });
    c.relay.misnameHash = true;
    await runToEnd(c, collector);
    const t = transfersOf(c);
    expect(t.map((x) => x.status)).toEqual(['filled', 'filled', 'filled']);
    // Each transfer took its own arrival: no arrival was counted for two transfers.
    expect(batchOf(c)?.usdc_micro).toBe(c.payout.total());
    expect(new Set(c.db.all<{ out_hash: string }>('SELECT out_hash FROM fee_transfers').map((r) => r.out_hash)).size).toBe(3);
  });

  it('a short delivery is counted for what it was', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.relay.deliverShare = 0.9;
    await runToEnd(c, collector);
    const order = c.relay.orders[0]!;
    expect(transfersOf(c)[0]).toMatchObject({ status: 'filled', out_micro: Math.floor(order.expectedMicro * 0.9) });
    expect(batchOf(c)?.usdc_micro).toBe(c.payout.total());
  });

  it('Relay or Hyperliquid being unreachable is waited out, and nothing is repeated', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    await untilStage(c, collector, 'relay');
    c.relay.down = true;
    for (let i = 0; i < 4; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    expect(transfersOf(c)).toEqual([]);
    c.relay.down = false;
    await collector.tick(); // quotes and funds
    await collector.tick(); // sees the receipt
    c.relay.down = true;
    c.payout.down = true;
    for (let i = 0; i < 4; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    expect(batchOf(c)).toMatchObject({ status: 'active', stage: 'relay' });
    c.relay.down = false;
    await collector.tick();
    expect(transfersOf(c)[0]).toMatchObject({ status: 'sent' });
    c.payout.down = false;
    await runToEnd(c, collector);
    expect(batchOf(c)?.status).toBe('done');
    expect(c.wallet.mined.filter((m) => m.req.to === ROUTER)).toHaveLength(1);
  });
});

describe('fee collector: guards', () => {
  it('does not take an order that pays too little for the HYPE, and takes one once the price is fair', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    await untilStage(c, collector, 'relay');
    c.relay.fee = 0.03; // Relay would now keep 3%; the collector allows 1%
    for (let i = 0; i < 4; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    expect(transfersOf(c)).toEqual([]);
    expect(c.wallet.mined.filter((m) => m.req.to === ROUTER)).toHaveLength(0);
    expect(batchOf(c)).toMatchObject({ status: 'active', stage: 'relay' });

    c.relay.fee = 0.002;
    await runToEnd(c, collector);
    expect(batchOf(c)?.status).toBe('done');
  });

  it('signs nothing for an answer the Relay client refused', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    await untilStage(c, collector, 'relay');
    c.relay.refuse = "the transaction goes to 0xbad, not Relay's router";
    for (let i = 0; i < 4; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    expect(transfersOf(c)).toEqual([]);
    expect(c.wallet.prepared.filter((p) => p.req.to !== addr(0x400c))).toHaveLength(0);
    expect(c.wallet.balance).toBe(c.own + 10n * HYPE - GAS);
  });

  it('claims nothing while Relay will not quote: fees are not pulled into a wallet with no way out', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.relay.refuse = 'quote: Relay answered 401 UNAUTHORIZED_QUOTE: Unauthorized: Check API Key or API session';
    for (let i = 0; i < 4; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    expect(collector.blockedReason()).toMatch(/Relay will not quote the route.*401 UNAUTHORIZED_QUOTE/);
    expect(batchOf(c)).toBeUndefined();
    expect(c.wallet.prepared).toHaveLength(0);
    expect(c.fees.claimable).toBe(10n * HYPE);

    c.relay.refuse = null;
    c.clock.advance(10 * MINUTE);
    await runToEnd(c, collector);
    expect(collector.blockedReason()).toBeNull();
    expect(batchOf(c)?.status).toBe('done');
  });

  it('claims nothing while Relay offers too little: the price is checked while the fees are still in the pool', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.relay.fee = 0.03; // Relay would keep 3%; the collector allows 1%
    for (let i = 0; i < 4; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    expect(collector.blockedReason()).toMatch(/Relay offers too little for the HYPE/);
    expect(batchOf(c)).toBeUndefined();
    expect(c.wallet.prepared).toHaveLength(0);
    expect(c.fees.claimable).toBe(10n * HYPE);
    // Asked once, not on every pass: each ask leaves an order with Relay. And never for an order to fund.
    expect(c.relay.probes).toEqual([{ amountWei: 10n * HYPE, slippageBps: relaySlippageBps(1) }]);
    expect(c.relay.quotes).toEqual([]);

    c.relay.fee = RELAY_FEE;
    c.clock.advance(5 * MINUTE);
    await runToEnd(c, collector);
    expect(collector.blockedReason()).toBeNull();
    expect(batchOf(c)?.status).toBe('done');
  });

  it('asks about one transfer, not the whole of a large claim, before claiming it', async () => {
    const c = makeChains();
    const collector = makeCollector(c, { settings: { maxOrderUsd: 200 } });
    await collector.tick();
    expect(c.relay.probes).toEqual([{ amountWei: usdToWei(200, PX), slippageBps: relaySlippageBps(1) }]);
    expect(batchOf(c)).toMatchObject({ status: 'active', stage: 'claim' });
    // While nothing is waiting to be claimed, Relay is not asked at all.
    await runToEnd(c, collector);
    c.clock.advance(HOUR);
    await collector.tick();
    expect(c.relay.probes).toHaveLength(1);
  });

  it('waits for a price from Hyperliquid before claiming, and before asking Relay for anything', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.px = null;
    for (let i = 0; i < 3; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    // With nothing to hold Relay's offer against, the fees stay in the pool and Relay is not asked.
    expect(batchOf(c)).toBeUndefined();
    expect(collector.blockedReason()).toMatch(/price on Hyperliquid is not known/);
    expect(c.relay.probes).toEqual([]);

    c.px = PX;
    await untilStage(c, collector, 'relay');
    // The price goes missing with the HYPE already claimed: no order is asked for until it is back.
    c.px = null;
    for (let i = 0; i < 3; i++) {
      await collector.tick();
      c.clock.advance(TICK_MS);
    }
    expect(c.relay.quotes).toEqual([]);
    c.px = PX;
    await runToEnd(c, collector);
    expect(batchOf(c)?.status).toBe('done');
  });

  it('a claim too small to be worth a transfer is left in the wallet', async () => {
    const c = makeChains({ claimable: HYPE / 20n });
    const collector = makeCollector(c, { settings: { minClaimWei: HYPE / 100n } });
    await runToEnd(c, collector);
    // 0.05 HYPE is $2.50, under the smallest transfer.
    expect(hype(HYPE / 20n) * PX).toBeLessThan(MIN_TRANSFER_USD);
    expect(batchOf(c)).toMatchObject({ status: 'done', usdc_micro: 0 });
    expect(c.relay.quotes).toEqual([]);
    expect(c.wallet.balance).toBe(c.own + HYPE / 20n - GAS);
  });

  it('does nothing at all while the kill file is present', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.killed = true;
    for (let i = 0; i < 5; i++) {
      await collector.tick();
      c.clock.advance(MINUTE);
    }
    expect(batchOf(c)).toBeUndefined();
    expect(c.wallet.prepared).toHaveLength(0);

    // Lifted part-way through a batch, it carries on from where it was.
    c.killed = false;
    await untilStage(c, collector, 'relay');
    c.killed = true;
    for (let i = 0; i < 5; i++) {
      await collector.tick();
      c.clock.advance(MINUTE);
    }
    expect(c.relay.quotes).toEqual([]);
    c.killed = false;
    await runToEnd(c, collector);
    expect(batchOf(c)?.status).toBe('done');
  });

  it('a rehearsal reads and reports, and never signs or sends anything', async () => {
    const c = makeChains();
    const lines: { msg: string; fields: Record<string, unknown> }[] = [];
    const log = { ...makeWorld().ctx.log, info: (msg: string, fields: Record<string, unknown> = {}) => void lines.push({ msg, fields }) };
    const collector = makeCollector(c, { live: false, log: log as never });
    for (let i = 0; i < 5; i++) {
      await collector.tick();
      c.clock.advance(MINUTE);
    }
    expect(batchOf(c)).toBeUndefined();
    expect(c.wallet.prepared).toHaveLength(0);
    expect(c.wallet.broadcasts).toHaveLength(0);
    // It asked Relay what a live run asks before claiming, once, and never for an order to fund.
    expect(c.relay.probes).toEqual([{ amountWei: 10n * HYPE, slippageBps: relaySlippageBps(1) }]);
    expect(c.relay.quotes).toEqual([]);
    const reports = (): Record<string, unknown>[] => lines.filter((l) => l.msg.startsWith('collector rehearsal')).map((l) => l.fields);
    expect(reports()[0]).toMatchObject({
      claimableHype: 10,
      worthUsd: 500,
      firstTransferHype: 10,
      relayWouldDeliverUsd: Number((worth(10n * HYPE) / 1e6).toFixed(2)),
      relayCostPct: 0.2,
      wouldClaimNow: true,
      blockedBy: 'nothing',
    });

    // What would stop a live run is what the rehearsal reports: here, a key Relay does not accept.
    c.relay.refuse = 'quote: Relay answered 401 UNAUTHORIZED_QUOTE: Unauthorized: Check API Key or API session';
    c.clock.advance(HOUR);
    await collector.tick();
    expect(reports()[1]).toMatchObject({ wouldClaimNow: false, relayWouldDeliverUsd: 'no quote' });
    expect(String(reports()[1]?.['blockedBy'])).toMatch(/Relay will not quote the route.*401 UNAUTHORIZED_QUOTE/);
    expect(c.wallet.prepared).toHaveLength(0);
  });

  it('starts nothing when the pool does not pay the dev wallet, or the two wallets are one', async () => {
    const c = makeChains();
    const same = makeCollector(c, { settings: { payoutAddress: DEV } });
    await same.tick();
    expect(same.blockedReason()).toMatch(/same address/);

    c.facts = { recipient: addr(0x999), quoteNative: true };
    const other = makeCollector(c);
    await other.tick();
    expect(other.blockedReason()).toMatch(/not the dev wallet/);

    c.facts = { recipient: DEV, quoteNative: false };
    const notHype = makeCollector(c);
    await notHype.tick();
    expect(notHype.blockedReason()).toMatch(/not paired with HYPE/);

    c.facts = { recipient: DEV, quoteNative: true };
    c.fees.trouble = "the hook is not one Montra's registry lists";
    const planted = makeCollector(c);
    await planted.tick();
    expect(planted.blockedReason()).toMatch(/registry/);
    expect(batchOf(c)).toBeUndefined();
    expect(c.wallet.prepared).toHaveLength(0);
  });
});

/* ------------------------- what Relay's answer must say ------------------------- */

const ORDER_ID = `0x${'ab'.repeat(32)}`;
const REQUEST_ID = `0x${'cd'.repeat(32)}`;
const HL_USDC = '0x00000000000000000000000000000000';
const AMOUNT = 2n * HYPE;
const want = { amountWei: AMOUNT, payout: PAYOUT, router: RELAY_ROUTER_ELYSIUM };

/** An answer shaped like Relay's real one for Elysium HYPE to Hyperliquid USDC. Amounts out are in 8 decimals. */
function answer(): Record<string, any> {
  return {
    requestId: REQUEST_ID,
    steps: [
      {
        id: 'deposit',
        kind: 'transaction',
        status: 'incomplete',
        data: { from: DEV, to: RELAY_ROUTER_ELYSIUM, data: `0xcd6e13f7${'00'.repeat(40)}${ORDER_ID.slice(2)}${'11'.repeat(20)}`, value: AMOUNT.toString(), chainId: 99901 },
        check: { endpoint: `/intents/status/v3?requestId=${REQUEST_ID}`, method: 'GET' },
      },
    ],
    details: {
      recipient: PAYOUT.toUpperCase().replace('0X', '0x'),
      currencyIn: { currency: { chainId: 99901, address: '0x0000000000000000000000000000000000000000', symbol: 'HYPE', decimals: 18 }, amount: AMOUNT.toString() },
      currencyOut: { currency: { chainId: 1337, address: HL_USDC, symbol: 'USDC', decimals: 8 }, amount: '13986753500', minimumAmount: '13916819700' },
    },
    protocol: {
      v2: {
        orderId: ORDER_ID,
        orderData: {
          output: { chainId: 'hyperliquid', payments: [{ recipient: PAYOUT, currency: HL_USDC, minimumAmount: '13916819700', expectedAmount: '13986753500' }] },
        },
      },
    },
  };
}

describe("fee collector: what Relay's answer must say before anything is signed", () => {
  it('accepts a sound order and reads its amounts as USDC', () => {
    const q = checkQuote(answer(), want);
    expect(q).toEqual({
      requestId: REQUEST_ID,
      tx: { to: RELAY_ROUTER_ELYSIUM, data: answer().steps[0].data.data, valueWei: AMOUNT },
      expectedMicro: 139_867_535,
      minimumMicro: 139_168_197,
    });
    // The older endpoint put the transaction in a list of one on the step: the same order.
    const old = answer();
    const { data, ...step } = old.steps[0];
    old.steps[0] = { ...step, requestId: REQUEST_ID, items: [{ status: 'incomplete', data }] };
    delete old.requestId;
    expect(checkQuote(old, want)).toEqual(q);
  });

  const refused: [string, (a: Record<string, any>) => void, RegExp][] = [
    ['goes to another contract', (a) => (a.steps[0].data.to = addr(0xbad)), /not Relay's router/],
    ['carries a different amount', (a) => (a.steps[0].data.value = (AMOUNT + 1n).toString()), /does not carry the amount/],
    ['is on another chain', (a) => (a.steps[0].data.chainId = 999), /not on Elysium/],
    ['has no call data', (a) => (a.steps[0].data.data = '0x'), /no call data/],
    ['asks for a second step', (a) => a.steps.push({ ...a.steps[0], id: 'approve' }), /expected one step, got 2/],
    ['asks for a signature, not a transaction', (a) => (a.steps[0].kind = 'signature'), /not a deposit transaction/],
    ['has no request id', (a) => delete a.requestId, /no request id/],
    ['delivers to someone else', (a) => (a.details.recipient = addr(0xbad)), /recipient is not the payout wallet/],
    ['delivers on another chain', (a) => (a.details.currencyOut.currency.chainId = 999), /not USDC in a Hyperliquid perp balance/],
    ['delivers another token', (a) => (a.details.currencyOut.currency.address = '0x6d1e7cde53ba9467b783cb7c530ce054'), /not USDC in a Hyperliquid perp balance/],
    ['takes another amount in', (a) => (a.details.currencyIn.amount = '1'), /not the amount asked for/],
    ['takes another token in', (a) => (a.details.currencyIn.currency.address = addr(0x1)), /not HYPE on Elysium/],
    ['carries no order', (a) => delete a.protocol, /no order to check/],
    ['funds an order it does not name', (a) => (a.protocol.v2.orderId = `0x${'ef'.repeat(32)}`), /does not name the order/],
    ['funds an order that pays someone else', (a) => (a.protocol.v2.orderData.output.payments[0].recipient = addr(0xbad)), /does not pay the payout wallet/],
    ['funds an order that pays two parties', (a) => a.protocol.v2.orderData.output.payments.push({ recipient: addr(0xbad), currency: HL_USDC, minimumAmount: '1' }), /pays 2 parties/],
    ['funds an order that pays another token', (a) => (a.protocol.v2.orderData.output.payments[0].currency = addr(0x2)), /does not pay USDC/],
    ['funds an order that delivers elsewhere', (a) => (a.protocol.v2.orderData.output.chainId = 'base'), /does not deliver on Hyperliquid/],
    ['promises less in the order than in the summary', (a) => (a.protocol.v2.orderData.output.payments[0].minimumAmount = '13916819701'), /disagrees with itself/],
    ['has a minimum above what it expects', (a) => ((a.details.currencyOut.minimumAmount = null), (a.protocol.v2.orderData.output.payments[0].minimumAmount = '99999999999999')), /minimum is above/],
    ['writes an amount that is not a number', (a) => (a.details.currencyOut.amount = '1e9'), /not a whole amount/],
  ];
  for (const [name, spoil, why] of refused) {
    it(`refuses an order that ${name}`, () => {
      const a = answer();
      spoil(a);
      expect(() => checkQuote(a, want)).toThrow(RelayRefusal);
      expect(() => checkQuote(a, want)).toThrow(why);
    });
  }

  it('refuses anything that is not an answer at all', () => {
    for (const junk of [null, 'ok', [], {}, { steps: [] }]) expect(() => checkQuote(junk, want)).toThrow(RelayRefusal);
  });

  it('reads a status as delivered only when the delivery is named', () => {
    expect(readStatus({ status: 'success', txHashes: ['0xAA'] })).toEqual({ state: 'delivered', hashes: ['0xAA'] });
    expect(readStatus({ status: 'success', txHashes: [] })).toEqual({ state: 'pending' });
    expect(readStatus({ status: 'success' })).toEqual({ state: 'pending' });
    expect(readStatus({ status: 'refund', details: 'slippage' })).toEqual({ state: 'refunded', reason: 'slippage' });
    // A failure is usually retried or refunded by Relay; it is final only when Relay says no refund follows.
    expect(readStatus({ status: 'failure' })).toEqual({ state: 'pending' });
    expect(readStatus({ status: 'failure', refundFailReason: 'blocked' })).toEqual({ state: 'failed', reason: 'blocked' });
    expect(readStatus({ status: 'waiting' })).toEqual({ state: 'waiting' });
    for (const s of ['pending', 'submitted', 'depositing', 'something-new']) expect(readStatus({ status: s })).toEqual({ state: 'pending' });
    expect(readStatus(null)).toEqual({ state: 'pending' });
  });
});

describe("fee collector: talking to Relay's API", () => {
  type Call = { url: string; init: RequestInit | undefined };
  const api = (respond: (call: Call) => Response | Promise<Response>, apiKey = 'test-key-not-real') => {
    const calls: Call[] = [];
    const fetchFake = (async (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init };
      calls.push(call);
      return respond(call);
    }) as typeof fetch;
    return { calls, relay: new RelayApi({ baseUrl: 'https://relay.test/', apiKey, devAddress: DEV, payoutAddress: PAYOUT, router: RELAY_ROUTER_ELYSIUM, fetch: fetchFake }) };
  };
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('asks for HYPE on Elysium to USDC in the payout wallet, refundable to the dev wallet, with its key', async () => {
    const { calls, relay } = api(() => json(answer()));
    const q = await relay.quote(AMOUNT, 50);
    expect(q.requestId).toBe(REQUEST_ID);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://relay.test/quote/v3');
    expect(calls[0]?.init?.method).toBe('POST');
    expect((calls[0]?.init?.headers as Record<string, string>)['x-api-key']).toBe('test-key-not-real');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      user: DEV,
      recipient: PAYOUT,
      refundTo: DEV,
      originChainId: 99901,
      originCurrency: '0x0000000000000000000000000000000000000000',
      destinationChainId: 1337,
      destinationCurrency: HL_USDC,
      amount: AMOUNT.toString(),
      tradeType: 'EXACT_INPUT',
      slippageTolerance: '50',
    });
  });

  it('checks the route with the very request a transfer uses, held to the same rules', async () => {
    const { calls, relay } = api(() => json(answer()));
    const quoted = await relay.quote(AMOUNT, 50);
    const probed = await relay.probe(AMOUNT, 50);
    expect(probed).toEqual(quoted);
    // Same address, same key, same body: not a lighter question that Relay might answer differently.
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe(calls[0]?.url);
    expect(calls[1]?.init?.headers).toEqual(calls[0]?.init?.headers);
    expect(calls[1]?.init?.body).toBe(calls[0]?.init?.body);
    expect(JSON.parse(String(calls[1]?.init?.body)).indicativeQuote).toBeUndefined();

    // An answer a transfer would refuse fails the check too, as does a key Relay turns away.
    const wrong = answer();
    wrong.details.recipient = addr(0xbad);
    await expect(api(() => json(wrong)).relay.probe(AMOUNT, 50)).rejects.toThrow(RelayRefusal);
    const noOrder = api(() => json({ details: answer().details }));
    await expect(noOrder.relay.probe(AMOUNT, 50)).rejects.toThrow(RelayRefusal);
    const refusedKey = api(() => json({ message: 'Unauthorized: Check API Key or API session', errorCode: 'UNAUTHORIZED_QUOTE' }, 401));
    await expect(refusedKey.relay.probe(AMOUNT, 50)).rejects.toThrow(/401 UNAUTHORIZED_QUOTE/);
  });

  it('tells an answer it must not act on from one it should simply ask again', async () => {
    const refusedKey = api(() => json({ message: 'Unauthorized: Check API Key or API session', errorCode: 'UNAUTHORIZED_QUOTE' }, 401));
    await expect(refusedKey.relay.quote(AMOUNT, 50)).rejects.toThrow(RelayRefusal);
    await expect(refusedKey.relay.quote(AMOUNT, 50)).rejects.toThrow(/401 UNAUTHORIZED_QUOTE/);
    const tooMuch = api(() => json({ message: 'Quote amount exceeds the maximum for this pair', errorCode: 'AMOUNT_TOO_HIGH' }, 400));
    await expect(tooMuch.relay.quote(AMOUNT, 50)).rejects.toThrow(RelayRefusal);

    for (const status of [429, 500, 503]) {
      const busy = api(() => json({ message: 'slow down' }, status));
      const err = await busy.relay.quote(AMOUNT, 50).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(RelayRefusal);
    }
    const offline = api(() => {
      throw new Error('getaddrinfo ENOTFOUND');
    });
    const err = await offline.relay.quote(AMOUNT, 50).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(RelayRefusal);
    expect(String(err)).toMatch(/could not be reached/);
  });

  it('reads the status of an order, and never takes an unreadable one for an outcome', async () => {
    const { calls, relay } = api(() => json({ status: 'success', txHashes: ['0xfeed'] }));
    expect(await relay.status(REQUEST_ID)).toEqual({ state: 'delivered', hashes: ['0xfeed'] });
    expect(calls[0]?.url).toBe(`https://relay.test/intents/status/v3?requestId=${REQUEST_ID}`);
    await expect(api(() => json({ message: 'nope' }, 500)).relay.status(REQUEST_ID)).rejects.toThrow(/Relay answered 500/);
  });
});

describe('fee collector: the payout wallet as its own ledger shows it', () => {
  it('counts USDC that came in to the perp balance, and nothing else', async () => {
    const t = 1_800_000_000_000;
    const updates: HlLedgerUpdate[] = [
      // Relay's delivery: a USDC send from its solver into the payout wallet's perp balance.
      { time: t + 1, hash: '0xAAA1', delta: { type: 'send', user: addr(0x501), destination: PAYOUT, token: 'USDC', amount: '116.293228', sourceDex: '', destinationDex: '' } },
      // A plain transfer in.
      { time: t + 2, hash: '0xaaa2', delta: { type: 'internalTransfer', user: addr(0x502), destination: PAYOUT, usdc: '10.5', fee: '0' } },
      // Money going out, another token coming in, and a send to a spot balance: none of them is an arrival.
      { time: t + 3, hash: '0xaaa3', delta: { type: 'send', user: PAYOUT, destination: addr(0x503), token: 'USDC', amount: '5', sourceDex: '', destinationDex: '' } },
      { time: t + 4, hash: '0xaaa4', delta: { type: 'send', user: addr(0x504), destination: PAYOUT, token: 'HYPE', amount: '3', sourceDex: 'spot', destinationDex: 'spot' } },
      { time: t + 5, hash: '0xaaa5', delta: { type: 'send', user: addr(0x505), destination: PAYOUT, token: 'USDC', amount: '7', sourceDex: 'spot', destinationDex: 'spot' } },
    ];
    const asked: [string, number][] = [];
    const exchange = {
      ledgerUpdates: async (user: string, start: number) => {
        asked.push([user, start]);
        return updates;
      },
    } as unknown as Exchange;
    const ledger = new HyperliquidPayoutLedger(exchange, PAYOUT.toUpperCase().replace('0X', '0x'));
    expect(await ledger.inbound(t)).toEqual([
      { hash: '0xaaa1', micro: 116_293_228, time: t + 1 },
      { hash: '0xaaa2', micro: 10_500_000, time: t + 2 },
    ]);
    expect(asked).toEqual([[PAYOUT, t]]);
  });
});

describe('fee collector: settings and the keys', () => {
  const base = { KEEPER_MODE: 'dry-run', TOKEN_ADDRESS: addr(0x70), PAYOUT_ADDRESS: PAYOUT, DB_PATH: ':memory:' };
  /** A network that must never be reached. */
  const noNetwork = (async () => {
    throw new Error('the network is not to be used here');
  }) as unknown as typeof fetch;

  it('is off unless switched on, and off in demo whatever is set', () => {
    expect(loadConfig(base).collector.enabled).toBe(false);
    expect(loadConfig({ KEEPER_MODE: 'demo', COLLECTOR: 'on' }).collector.enabled).toBe(false);
    const on = loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV });
    expect(on.collector).toMatchObject({ enabled: true, devAddress: DEV, minClaimHype: 1, everyMinutes: 5, maxSlippagePct: 2, maxOrderUsd: 2000 });
    // Relay, its router on Elysium and the RPC the deposit leaves through all have defaults.
    expect(on.collector).toMatchObject({ relayApi: RELAY_API_URL, relayRouter: RELAY_ROUTER_ELYSIUM, relaySendRpc: ELYSIUM_GENERAL_RPC });
    expect(RELAY_ROUTER_ELYSIUM).toBe('0x0729e2a4716d9f7dd17858d5d504426d228697f7');
    const own = loadConfig({
      ...base,
      COLLECTOR: 'on',
      DEV_ADDRESS: DEV,
      ELYSIUM_RPC: 'https://elysium.example/rpc',
      RELAY_SEND_RPC: 'https://elysium.example/send',
      RELAY_ROUTER: addr(0x7e1a),
      RELAY_API: 'https://relay.example',
    });
    // A node of your own is used for reading; the claim still goes through Montra's RPC unless that is changed too.
    expect(own.elysiumRpc).toBe('https://elysium.example/rpc');
    expect(own.collector.elysiumSendRpc).toBe('https://rpc.montramarkets.xyz');
    expect(own.collector).toMatchObject({ relaySendRpc: 'https://elysium.example/send', relayRouter: addr(0x7e1a), relayApi: 'https://relay.example' });
    expect(loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, COLLECT_EVERY_MINUTES: '60' }).collector.everyMinutes).toBe(60);
    expect(() => loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, COLLECT_EVERY_MINUTES: '0' })).toThrow();
    // A setting from before, when fees crossed HyperEVM, is still accepted and simply unused.
    expect(loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, HYPEREVM_RPC: 'https://rpc.hyperliquid.xyz/evm' }).collector.enabled).toBe(true);
    // The two things an owner can tell it about a batch they have looked at: try again, or end it. Neither by default.
    expect(on.collector).toMatchObject({ retryBatch: null, closeBatch: null });
    expect(loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, COLLECTOR_RETRY: '3', COLLECTOR_CLOSE: '4' }).collector).toMatchObject({ retryBatch: 3, closeBatch: 4 });
    expect(() => loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, COLLECTOR_CLOSE: 'all' })).toThrow();
  });

  it('refuses settings that cannot work', () => {
    expect(() => loadConfig({ ...base, COLLECTOR: 'on' })).toThrow(/DEV_ADDRESS/);
    expect(() => loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: PAYOUT })).toThrow(/different wallets/);
    expect(() => loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, NETWORK: 'testnet' })).toThrow(/mainnet/);
    expect(() => loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, COLLECT_MAX_SLIPPAGE_PCT: '20' })).toThrow(ConfigError);
    const live = { ...base, KEEPER_MODE: 'live', PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key', COLLECTOR: 'on', DEV_ADDRESS: DEV };
    expect(() => loadConfig(live)).toThrow(/DEV_PRIVATE_KEY/);
    expect(() => loadConfig({ ...live, DEV_PRIVATE_KEY: 'placeholder-not-a-key' })).toThrow(/RELAY_API_KEY/);
    expect(loadConfig({ ...live, DEV_PRIVATE_KEY: 'placeholder-not-a-key', RELAY_API_KEY: 'placeholder-not-a-key' }).collector.enabled).toBe(true);
    // The API process never needs any of the keys. Nor does a rehearsal.
    expect(loadConfig({ ...live, PAYOUT_PRIVATE_KEY: '' }, { role: 'api' }).collector.enabled).toBe(true);
    expect(loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV }).collector.enabled).toBe(true);
    // No key is ever copied into the settings.
    const text = JSON.stringify(loadConfig({ ...live, DEV_PRIVATE_KEY: 'placeholder-dev-key', RELAY_API_KEY: 'placeholder-relay-key' }));
    expect(text).not.toContain('placeholder-dev-key');
    expect(text).not.toContain('placeholder-relay-key');
  });

  it('takes both keys out of the environment even when they are not used, and never builds a signer outside live mode', () => {
    const w = makeWorld();
    const env: NodeJS.ProcessEnv = { DEV_PRIVATE_KEY: 'placeholder-not-a-key', RELAY_API_KEY: 'placeholder-not-a-key' };
    expect(buildCollector(w.ctx, env, { fetch: noNetwork })).toBeNull(); // demo: off
    expect(env['DEV_PRIVATE_KEY']).toBeUndefined();
    expect(env['RELAY_API_KEY']).toBeUndefined();

    // A dry run with the collector on is a rehearsal: built without a key, and keys lying around are dropped.
    const cfg = testConfig({
      mode: 'dry-run',
      tokenAddress: addr(0x70),
      payoutAddress: PAYOUT,
      collector: { ...testConfig().collector, enabled: true, devAddress: DEV },
    });
    const env2: NodeJS.ProcessEnv = { DEV_PRIVATE_KEY: 'placeholder-not-a-key', RELAY_API_KEY: 'placeholder-not-a-key' };
    expect(buildCollector({ ...w.ctx, cfg, mode: 'dry-run' }, env2, { fetch: noNetwork })).not.toBeNull();
    expect(env2['DEV_PRIVATE_KEY']).toBeUndefined();
    expect(env2['RELAY_API_KEY']).toBeUndefined();

    // Live mode with a key that is not one refuses to start.
    const env3: NodeJS.ProcessEnv = { DEV_PRIVATE_KEY: 'placeholder-not-a-key', RELAY_API_KEY: 'placeholder-not-a-key' };
    expect(() => buildCollector({ ...w.ctx, cfg: { ...cfg, mode: 'live' }, mode: 'live' }, env3, { fetch: noNetwork })).toThrow(/DEV_PRIVATE_KEY must be/);
    expect(env3['DEV_PRIVATE_KEY']).toBeUndefined();
  });

  it('waits for the token: before launch it is not started, but wrong keys are still caught and Relay is checked', async () => {
    const w = makeWorld();
    const waiting = testConfig({
      mode: 'live',
      tokenAddress: null,
      payoutAddress: PAYOUT,
      collector: { ...testConfig().collector, enabled: true, devAddress: DEV },
    });
    const ctx = { ...w.ctx, cfg: waiting, mode: 'live' as const };
    // A throwaway key made for this test. It has never held anything.
    const key = generatePrivateKey();
    const mine = privateKeyToAccount(key).address.toLowerCase();
    const cfgOk = { ...waiting, collector: { ...waiting.collector, devAddress: mine } };

    // The right key for the dev wallet: nothing to collect from yet, so no collector, and the keys are dropped.
    // Relay is asked once for a real order (which is never funded), so its key and its answer are checked now.
    const asked: string[] = [];
    const relayAnswers = (async (url: string | URL | Request) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ message: 'Unauthorized', errorCode: 'UNAUTHORIZED_QUOTE' }), { status: 401 });
    }) as typeof fetch;
    const ok: NodeJS.ProcessEnv = { DEV_PRIVATE_KEY: key, RELAY_API_KEY: 'placeholder-not-a-key' };
    expect(buildCollector({ ...ctx, cfg: cfgOk }, ok, { fetch: relayAnswers })).toBeNull();
    expect(ok['DEV_PRIVATE_KEY']).toBeUndefined();
    expect(ok['RELAY_API_KEY']).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(asked).toEqual([`${RELAY_API_URL}/quote/v3`]);

    // A key that is not one, or one for another wallet, or no Relay key, stops the start now and not on launch day.
    expect(() => buildCollector(ctx, { DEV_PRIVATE_KEY: 'placeholder-not-a-key', RELAY_API_KEY: 'x' }, { fetch: noNetwork })).toThrow(/DEV_PRIVATE_KEY must be/);
    expect(() => buildCollector(ctx, { DEV_PRIVATE_KEY: key, RELAY_API_KEY: 'x' }, { fetch: noNetwork })).toThrow(/does not belong to DEV_ADDRESS/);
    expect(() => buildCollector({ ...ctx, cfg: cfgOk }, { DEV_PRIVATE_KEY: key }, { fetch: noNetwork })).toThrow(/RELAY_API_KEY is missing/);

    // A dry run before launch needs no key and starts nothing.
    expect(buildCollector({ ...ctx, cfg: { ...waiting, mode: 'dry-run' }, mode: 'dry-run' }, {}, { fetch: noNetwork })).toBeNull();
  });
});

describe('fee collector: reading and building real transactions', () => {
  const HOOK_ADDR = '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec';
  const POOL = `0x${'ab'.repeat(32)}` as Hex;
  const fees = new MontraFees({ pool: () => ({ hook: HOOK_ADDR, poolId: POOL }), devAddress: DEV, claimable: async () => 0n });

  it('checks the hook against the registry before it is ever called', async () => {
    const registry = (hooks: string[]) => ({ readContract: async () => hooks }) as unknown as PublicClient;
    const pool = () => ({ hook: HOOK_ADDR, poolId: POOL });
    const listed = new MontraFees({ pool, devAddress: DEV, claimable: async () => 0n, elysium: registry([HOOK_ADDR.toUpperCase().replace('0X', '0x')]) });
    expect(await listed.problem()).toBeNull();
    const planted = new MontraFees({ pool, devAddress: DEV, claimable: async () => 0n, elysium: registry([addr(0x123)]) });
    expect(await planted.problem()).toMatch(/not one Montra's registry lists/);
    expect(await new MontraFees({ pool: () => null, devAddress: DEV, claimable: async () => 0n }).problem()).toMatch(/not known yet/);
  });

  it('builds the claim for the dev wallet and reads what it paid from its own event', () => {
    const req = fees.claimRequest();
    expect(req.to).toBe(HOOK_ADDR);
    expect(req.valueWei).toBe(0n);
    // claim(bytes32,address): the pool, then the dev wallet as the only payee.
    expect(req.data.slice(10, 74)).toBe(POOL.slice(2));
    expect(req.data.slice(74 + 24)).toBe(DEV.slice(2));

    const topic = toEventSelector('CreatorFeesClaimed(bytes32,address,uint256)');
    const pad = (a: string): Hex => `0x${a.slice(2).padStart(64, '0')}`;
    const log = (to: string, amount: bigint, address = HOOK_ADDR) => ({ address, topics: [topic, POOL, pad(to)] as Hex[], data: `0x${amount.toString(16).padStart(64, '0')}` as Hex });
    const receipt = (logs: TxReceipt['logs']): TxReceipt => ({ ok: true, gasCostWei: 1n, logs });
    expect(fees.claimedWei(receipt([log(DEV, 42n * HYPE)]))).toBe(42n * HYPE);
    // Paid to someone else, or said by another contract: not ours.
    expect(fees.claimedWei(receipt([log(addr(0x999), 42n * HYPE)]))).toBeNull();
    expect(fees.claimedWei(receipt([log(DEV, 42n * HYPE, addr(0x777))]))).toBeNull();
    expect(fees.claimedWei(receipt([]))).toBeNull();
  });

  // No key anywhere: the "account" only serializes what it is asked to sign.
  const account = { address: DEV, signTransaction: async (tx: Parameters<typeof serializeTransaction>[0]) => serializeTransaction(tx) } as unknown as LocalAccount;
  const client = (over: Record<string, unknown> = {}) =>
    ({
      getBlock: async () => ({ baseFeePerGas: 500_000_000n }),
      estimateGas: async () => 100_000n,
      getTransactionCount: async () => 7,
      ...over,
    }) as unknown as PublicClient;

  it('signs for the next nonce with a fee cap of twice the base fee, and names the hash before sending', async () => {
    const wallet = new ViemWallet({ client: client(), address: DEV, account });
    const req = { to: RELAY_ROUTER_ELYSIUM, data: '0xcd6e13f7' as Hex, valueWei: 2n * HYPE };
    const prepared = await wallet.prepare(req);
    const tx = parseTransaction(prepared.raw);
    expect(tx).toMatchObject({ chainId: 99901, nonce: 7, to: RELAY_ROUTER_ELYSIUM, data: '0xcd6e13f7', value: 2n * HYPE, maxFeePerGas: 1_000_000_000n, gas: 135_000n });
    // Elysium takes no tip.
    expect(tx.maxPriorityFeePerGas ?? 0n).toBe(0n);
    expect(prepared.nonce).toBe(7);
    expect(prepared.hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await wallet.maxFeePerGasWei()).toBe(1_000_000_000n);

    // Without an account there is nothing to sign with, and a key for another wallet is refused outright.
    await expect(new ViemWallet({ client: client(), address: DEV, account: null }).prepare(req)).rejects.toThrow(/rehearsal/);
    expect(() => new ViemWallet({ client: client(), address: addr(0x999), account })).toThrow(/does not belong/);
  });

  it('tells a transaction that would revert from a node that did not answer', async () => {
    const req = { to: RELAY_ROUTER_ELYSIUM, data: '0xcd6e13f7' as Hex, valueWei: HYPE };
    const reverting = new ViemWallet({
      client: client({
        estimateGas: async () => {
          throw new Error('Execution reverted with reason: TooLittleReceived.\n\nRaw Call Arguments: ...');
        },
      }),
      address: DEV,
      account,
    });
    const err = await reverting.prepare(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WouldRevert);
    expect(String(err)).toMatch(/TooLittleReceived/);

    const offline = new ViemWallet({
      client: client({
        estimateGas: async () => {
          throw new Error('fetch failed: ECONNRESET');
        },
      }),
      address: DEV,
      account,
    });
    const other = await offline.prepare(req).catch((e: unknown) => e);
    expect(other).toBeInstanceOf(Error);
    expect(other).not.toBeInstanceOf(WouldRevert);
  });

  it('sends the deposit through the general RPC while reading and signing stay where they were', async () => {
    const sentMain: string[] = [];
    const sentGeneral: string[] = [];
    const main = new ViemWallet({ client: client({ sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: string }) => void sentMain.push(serializedTransaction) }), address: DEV, account });
    const general = { sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: string }) => void sentGeneral.push(serializedTransaction) } as unknown as PublicClient;
    const via = new SendVia(main, general);
    const prepared = await via.prepare({ to: RELAY_ROUTER_ELYSIUM, data: '0xcd6e13f7' as Hex, valueWei: HYPE });
    expect(await via.nextNonce()).toBe(7);
    expect(await via.maxFeePerGasWei()).toBe(1_000_000_000n);
    await via.broadcast(prepared.raw);
    expect(sentGeneral).toEqual([prepared.raw]);
    expect(sentMain).toEqual([]);
  });
});

const HOUR = 60 * MINUTE;
