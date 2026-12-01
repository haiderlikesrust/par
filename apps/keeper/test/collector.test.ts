import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, parseAbi, parseTransaction, serializeTransaction, toEventSelector, type LocalAccount, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { buildCollector } from '../src/collector';
import { cloidFor, hype, sellLimit } from '../src/collector/collector';
import { ARBSYS as REAL_ARBSYS, ElysiumBridge, HYPE_TO_CORE, MontraFees, ViemWallet } from '../src/collector/live/evm';
import type { Hex, TxReceipt } from '../src/collector/types';
import { ConfigError, loadConfig, testConfig } from '../src/config';
import { silentLogger } from '../src/log';
import { addr, makeWorld } from './helpers';
import {
  DEV,
  FEE_RATE,
  GAS,
  GAS_CEILING,
  HYPE,
  PAYOUT,
  makeChains,
  makeCollector,
  runToEnd,
  stageOf,
  statusOf,
  type Chains,
} from './helpers-collector';

const HOUR = 3_600_000;

const batch = (c: Chains, id = 1) =>
  c.db.get<{ claimed_wei: string; withdraw_wei: string; core_wei: string; usdc_micro: number; sent_micro: number; status: string; stage: string; error: string | null }>(
    'SELECT * FROM collections WHERE id = ?',
    id,
  );

/** What the wallet held before must still be there: the collector moves only what a batch claimed. */
function expectOwnFundsUntouched(c: Chains): void {
  expect(c.elysium.balance).toBeGreaterThanOrEqual(c.own.elysium);
  expect(c.hyperevm.balance).toBeGreaterThanOrEqual(c.own.hyperevm);
  expect(c.core.hypeBal).toBeGreaterThanOrEqual(c.own.hype - 1e-9);
  expect(c.core.usdcBal).toBeGreaterThanOrEqual(c.own.usdc - 1e-9);
  expect(c.core.perpBal).toBeGreaterThanOrEqual(c.own.perp - 1e-9);
}

describe('fee collector: the whole trip', () => {
  it('claims, bridges, sells and sends the proceeds to the payout wallet, and nothing else', async () => {
    const c = makeChains();
    c.claimable = 10n * HYPE + 123_456_789n; // an awkward amount, on purpose
    await runToEnd(c);

    const b = batch(c);
    expect(b?.status).toBe('done');
    expect(BigInt(b?.claimed_wei ?? 0)).toBe(10n * HYPE + 123_456_789n);

    // The withdrawal is what the claim paid, less the claim's gas and the most the withdrawal could cost.
    const withdrew = BigInt(b?.withdraw_wei ?? 0);
    expect(withdrew).toBe(10n * HYPE + 123_456_789n - GAS - GAS_CEILING);
    // What goes on to Hyperliquid is less the release's gas and the transfer's ceiling, to 8 decimals.
    const toCore = BigInt(b?.core_wei ?? 0);
    expect(toCore % 10n ** 10n).toBe(0n);
    expect(toCore).toBeLessThanOrEqual(withdrew - GAS - GAS_CEILING);
    expect(withdrew - GAS - GAS_CEILING - toCore).toBeLessThan(10n ** 10n);

    // One of each transaction, each to its fixed destination.
    expect(c.elysium.mined.map((t) => t.req.to)).toEqual([addr(0x400c), addr(0x64)]);
    expect(c.hyperevm.mined.map((t) => t.req.to)).toEqual([addr(0x0b0c), addr(0x2222)]);
    expect(c.core.perpMoves).toHaveLength(1);
    expect(c.core.sends).toEqual([{ destination: PAYOUT, micro: b?.sent_micro }]);

    // Sold in whole lots, never more than arrived; proceeds are the fills net of fees, to the cent.
    const sold = c.core.fills_.reduce((s, f) => s + f.sz, 0);
    expect(sold).toBeLessThanOrEqual(hype(toCore));
    expect(hype(toCore) - sold).toBeLessThan(0.01 + 1e-9);
    const net = c.core.fills_.reduce((s, f) => s + f.sz * f.px - f.feeUsdc, 0);
    expect(b?.sent_micro).toBe(Math.floor(Math.floor(net * 1e6) / 10_000) * 10_000);
    expect(b?.sent_micro).toBeGreaterThan(sold * 50 * (1 - FEE_RATE) * 1e6 - 10_000);

    expectOwnFundsUntouched(c);
  });

  it('stopping and restarting before every single pass repeats nothing', async () => {
    const c = makeChains();
    c.claimable = 7n * HYPE;
    await runToEnd(c, { restart: true });

    expect(batch(c)?.status).toBe('done');
    expect(c.elysium.mined).toHaveLength(2);
    expect(c.hyperevm.mined).toHaveLength(2);
    expect(c.elysium.prepared).toHaveLength(2);
    expect(c.hyperevm.prepared).toHaveLength(2);
    expect(c.core.perpMoves).toHaveLength(1);
    expect(c.core.sends).toHaveLength(1);
    expectOwnFundsUntouched(c);
  });

  it('sells in chunks no larger than the order limit, and leaves dust under the smallest order', async () => {
    const c = makeChains({ maxOrderUsd: 100 });
    c.claimable = 9n * HYPE;
    await runToEnd(c);

    expect(batch(c)?.status).toBe('done');
    expect(c.core.orders.length).toBeGreaterThan(3);
    for (const o of c.core.orders) expect(Number(o.sz) * 50).toBeLessThanOrEqual(100 + 1e-9);
    // Every order went in at or above the slippage cap under the bid.
    for (const o of c.core.orders) expect(Number(o.limitPx)).toBeGreaterThanOrEqual(50 * 0.99 - 1e-9);
    expectOwnFundsUntouched(c);
  });

  it('starts at most one batch per interval, and none under the minimum', async () => {
    const c = makeChains();
    const collector = makeCollector(c);
    c.claimable = HYPE / 2n;
    await collector.tick();
    expect(stageOf(c)).toBe('none');

    c.claimable = 3n * HYPE;
    await collector.tick();
    expect(stageOf(c)).toBe('claim');
    // More fees arrive straight away: they wait for the next interval.
    for (let i = 0; i < 6; i++) {
      c.clock.advance(31_000);
      await collector.tick();
    }
    c.claimable = 4n * HYPE;
    c.clock.advance(HOUR);
    await collector.tick();
    expect(c.db.all('SELECT id FROM collections')).toHaveLength(1);

    c.clock.advance(24 * HOUR);
    await collector.tick();
    expect(c.db.all('SELECT id FROM collections')).toHaveLength(2);
  });
});

describe('fee collector: when things go wrong', () => {
  it('a broadcast that fails is sent again unchanged, never signed twice', async () => {
    const c = makeChains();
    c.claimable = 5n * HYPE;
    c.elysium.dropBroadcasts = 2;
    const collector = makeCollector(c);
    await collector.tick(); // the batch is created
    await collector.tick(); // signed; the broadcast fails
    expect(c.elysium.prepared).toHaveLength(1);
    expect(c.elysium.mined).toHaveLength(0);
    c.clock.advance(4 * 60_000);
    await collector.tick(); // sent again, fails again
    c.clock.advance(4 * 60_000);
    await collector.tick(); // lands
    c.clock.advance(31_000);
    await collector.tick();
    expect(c.elysium.prepared.filter((p) => p.req.to === addr(0x400c))).toHaveLength(1);
    expect(new Set(c.elysium.broadcasts.slice(0, 3)).size).toBe(1);
    expect(stageOf(c)).not.toBe('claim');
  });

  it('a transaction that never lands is signed afresh at the same nonce, and only one of the two can count', async () => {
    const c = makeChains();
    c.claimable = 5n * HYPE;
    c.elysium.autoMine = false;
    const collector = makeCollector(c);
    await collector.tick();
    await collector.tick();
    expect(c.elysium.prepared).toHaveLength(1);
    c.clock.advance(21 * 60_000);
    await collector.tick(); // given up on
    await collector.tick(); // a fresh one, same nonce
    expect(c.elysium.prepared).toHaveLength(2);
    expect(c.elysium.prepared[1]?.nonce).toBe(c.elysium.prepared[0]?.nonce);
    // The old one lands after all: it is the one that counts, and the claim is taken once.
    c.elysium.mineAll();
    c.clock.advance(31_000);
    await collector.tick();
    expect(c.elysium.mined.filter((t) => t.req.to === addr(0x400c))).toHaveLength(1);
    expect(batch(c)?.claimed_wei).toBe((5n * HYPE).toString());
    expect(stageOf(c)).toBe('withdraw');
  });

  it('a claim that reverts sets the batch aside, starts no other, and resumes when told to', async () => {
    const c = makeChains();
    c.claimable = 5n * HYPE;
    const collector = makeCollector(c, {
      fees: { ...c.fees, claimRequest: () => ({ to: addr(0xbad), data: '0x', valueWei: 0n }) },
    });
    await collector.tick();
    await collector.tick();
    c.clock.advance(31_000);
    await collector.tick();
    expect(statusOf(c)).toBe('stuck');
    expect(batch(c)?.error).toMatch(/claim transaction reverted/);

    c.clock.advance(48 * HOUR);
    c.claimable = 9n * HYPE;
    await collector.tick();
    expect(c.db.all('SELECT id FROM collections')).toHaveLength(1);

    expect(collector.retry(1)).toBe(true);
    expect(collector.retry(1)).toBe(false);
    expect(statusOf(c)).toBe('active');
  });

  it('a sell whose answer is lost is counted from its fill, and is not sold twice', async () => {
    const c = makeChains();
    c.claimable = 6n * HYPE;
    c.core.sellBehaviour = 'lost';
    await runToEnd(c, { limit: 60 });
    const sold = c.core.fills_.reduce((s, f) => s + f.sz, 0);
    expect(batch(c)?.status).toBe('done');
    expect(sold).toBeLessThanOrEqual(hype(BigInt(batch(c)?.core_wei ?? 0)));
    expect(new Set(c.core.fills_.map((f) => f.cloid)).size).toBe(c.core.fills_.length);
    expectOwnFundsUntouched(c);
  });

  it('a sell that times out without reaching the exchange is repeated under the same nonce', async () => {
    const c = makeChains();
    c.claimable = 6n * HYPE;
    c.core.sellBehaviour = 'timeout';
    const collector = makeCollector(c);
    for (let i = 0; i < 400 && stageOf(c) !== 'sell'; i++) {
      await collector.tick();
      const stage = stageOf(c);
      c.clock.advance(stage === 'bridge' && !c.confirmed ? 21 * HOUR : 31_000);
      if (stage === 'bridge') c.confirmed = true;
    }
    c.clock.advance(31_000);
    await collector.tick();
    await collector.tick();
    expect(c.core.orders.length).toBeGreaterThanOrEqual(2);
    expect(new Set(c.core.orders.map((o) => o.nonce)).size).toBe(1);
    expect(c.core.fills_).toHaveLength(0);
    // The exchange comes back: the very same order goes through once.
    c.core.sellBehaviour = 'ok';
    await runToEnd(c, { limit: 40 });
    expect(batch(c)?.status).toBe('done');
    expectOwnFundsUntouched(c);
  });

  it('a spot-to-perp move or a send whose answer is lost is found in the ledger, not repeated', async () => {
    const c = makeChains();
    c.claimable = 6n * HYPE;
    c.core.perpBehaviour = 'lost';
    c.core.sendBehaviour = 'lost';
    await runToEnd(c, { limit: 80 });
    expect(batch(c)?.status).toBe('done');
    expect(c.core.perpMoves).toHaveLength(1);
    expect(c.core.sends).toHaveLength(1);
    expectOwnFundsUntouched(c);
  });

  it('with the answer lost AND the ledger lagging, a repeat is refused by its nonce and nothing moves twice', async () => {
    const c = makeChains();
    c.claimable = 6n * HYPE;
    c.core.sendBehaviour = 'lost';
    c.core.ledgerLag = true;
    const collector = makeCollector(c);
    for (let i = 0; i < 400 && stageOf(c) !== 'send'; i++) {
      // The lag is only wanted at the last step.
      c.core.ledgerLag = false;
      await collector.tick();
      const stage = stageOf(c);
      c.clock.advance(stage === 'bridge' && !c.confirmed ? 21 * HOUR : 31_000);
      if (stage === 'bridge') c.confirmed = true;
    }
    c.core.ledgerLag = true;
    await collector.tick(); // applied, answer lost
    await collector.tick(); // repeated: refused as a used nonce
    expect(c.core.sends).toHaveLength(1);
    c.core.ledgerLag = false;
    c.clock.advance(31_000);
    await collector.tick();
    expect(batch(c)?.status).toBe('done');
    expect(c.core.sends).toHaveLength(1);
  });

  it('an exchange that keeps refusing sets the batch aside instead of trying forever', async () => {
    const c = makeChains();
    c.claimable = 6n * HYPE;
    c.core.perpBehaviour = 'refuse';
    await runToEnd(c, { limit: 80 });
    expect(batch(c)?.status).toBe('stuck');
    expect(batch(c)?.error).toMatch(/refused/);
    expect(c.core.sends).toHaveLength(0);
  });
});

describe('fee collector: guards', () => {
  it('does not sell into a spot book far under the perp price, and sells once it recovers', async () => {
    const c = makeChains();
    c.claimable = 6n * HYPE;
    c.core.book_ = { bid: 40, ask: 50 }; // 20% under a perp price of 50
    await runToEnd(c, { limit: 40 });
    expect(stageOf(c)).toBe('sell');
    expect(c.core.orders).toHaveLength(0);

    c.core.book_ = { bid: 49.8, ask: 50 };
    await runToEnd(c, { limit: 40 });
    expect(batch(c)?.status).toBe('done');
    expect(c.core.orders.length).toBeGreaterThan(0);
  });

  it('does nothing at all while the kill file is present', async () => {
    const c = makeChains();
    c.claimable = 6n * HYPE;
    c.killed = true;
    const collector = makeCollector(c);
    for (let i = 0; i < 5; i++) {
      await collector.tick();
      c.clock.advance(HOUR);
    }
    expect(stageOf(c)).toBe('none');
    expect(c.elysium.prepared).toHaveLength(0);

    // And stops mid-trip: a batch in flight is left exactly where it was.
    c.killed = false;
    await collector.tick();
    await collector.tick();
    const before = { stage: stageOf(c), prepared: c.elysium.prepared.length };
    c.killed = true;
    for (let i = 0; i < 5; i++) {
      c.clock.advance(HOUR);
      await collector.tick();
    }
    expect({ stage: stageOf(c), prepared: c.elysium.prepared.length }).toEqual(before);
  });

  it('a rehearsal reads and reports, and never signs or sends anything', async () => {
    const c = makeChains();
    c.claimable = 50n * HYPE;
    const collector = makeCollector(c, { live: false });
    for (let i = 0; i < 6; i++) {
      await collector.tick();
      c.clock.advance(HOUR);
    }
    expect(collector.blockedReason()).toBeNull();
    expect(c.db.all('SELECT id FROM collections')).toHaveLength(0);
    expect(c.elysium.prepared).toHaveLength(0);
    expect(c.hyperevm.prepared).toHaveLength(0);
    expect(c.core.signed).toHaveLength(0);
    expect(c.claimable).toBe(50n * HYPE);
  });

  it.each([
    ['the pool pays someone else', (c: Chains) => void (c.facts = { recipient: addr(0x999), quoteNative: true }), /not the dev wallet/],
    ['the pool is not paired with HYPE', (c: Chains) => void (c.facts = { recipient: DEV, quoteNative: false }), /not paired with HYPE/],
    ['the pairing is unknown', (c: Chains) => void (c.facts = { recipient: DEV, quoteNative: null }), /not known yet/],
    ['the token has not been read', (c: Chains) => void (c.facts = null), /not been read/],
    ['the Hyperliquid account is unified', (c: Chains) => void (c.core.mode = 'unified'), /plain standard account/],
    ['the hook is not one the registry lists', (c: Chains) => void (c.feeProblem = 'the hook 0xbad is not one the registry lists'), /registry lists/],
  ])('starts nothing when %s', async (_name, arrange, reason) => {
    const c = makeChains();
    c.claimable = 20n * HYPE;
    arrange(c);
    const collector = makeCollector(c);
    await collector.tick();
    await collector.tick();
    expect(collector.blockedReason()).toMatch(reason);
    expect(stageOf(c)).toBe('none');
    expect(c.elysium.prepared).toHaveLength(0);
  });

  it('starts nothing when the dev wallet and the payout wallet are the same', async () => {
    const c = makeChains({ payoutAddress: DEV });
    c.claimable = 20n * HYPE;
    const collector = makeCollector(c);
    await collector.tick();
    expect(collector.blockedReason()).toMatch(/same address/);
    expect(stageOf(c)).toBe('none');
  });

  it('waits out the rollup before looking, and skips the release if someone else already sent it', async () => {
    const c = makeChains();
    c.claimable = 6n * HYPE;
    const collector = makeCollector(c);
    for (let i = 0; i < 20 && stageOf(c) !== 'bridge'; i++) {
      await collector.tick();
      c.clock.advance(31_000);
    }
    expect(stageOf(c)).toBe('bridge');
    const calls = c.bridgeCalls;
    for (let i = 0; i < 10; i++) {
      c.clock.advance(HOUR);
      await collector.tick();
    }
    expect(c.bridgeCalls).toBe(calls); // 10 hours in: not one request spent on it

    c.clock.advance(11 * HOUR);
    await collector.tick();
    expect(stageOf(c)).toBe('bridge'); // looked, not confirmed yet

    // A stranger sends the claim. It pays only the destination, so the HYPE is simply there.
    const w = JSON.parse(c.db.get<{ withdrawal: string }>('SELECT withdrawal FROM collections WHERE id = 1')?.withdrawal ?? '{}') as { position: string; valueWei: string };
    c.spent.add(w.position);
    c.hyperevm.balance += BigInt(w.valueWei);
    c.clock.advance(31 * 60_000);
    await collector.tick();
    expect(stageOf(c)).toBe('to_core');
    await runToEnd(c, { limit: 60 });
    expect(batch(c)?.status).toBe('done');
    expect(c.hyperevm.mined.map((t) => t.req.to)).toEqual([addr(0x2222)]);
    expectOwnFundsUntouched(c);
  });

  it('a claim too small to cover gas and the bridge minimum is set aside, not withdrawn', async () => {
    const c = makeChains({ minClaimWei: 1n });
    c.claimable = GAS + GAS_CEILING + 10n ** 14n; // leaves 0.0001 HYPE, under the 0.001 minimum
    await runToEnd(c, { limit: 20 });
    expect(batch(c)?.status).toBe('stuck');
    expect(batch(c)?.error).toMatch(/does not cover gas/);
    expect(c.elysium.mined.map((t) => t.req.to)).toEqual([addr(0x400c)]);
  });
});

describe('fee collector: small pieces', () => {
  it('rounds a sell limit up, within the exchange rules', () => {
    // 5 significant figures, at most 8 - szDecimals decimals.
    expect(sellLimit(49.50001, 2)).toBe('49.501');
    expect(sellLimit(49.5, 2)).toBe('49.5');
    expect(sellLimit(0.123456789, 2)).toBe('0.12346');
    expect(sellLimit(1234.5601, 2)).toBe('1234.6');
    expect(sellLimit(0.0123456789, 2)).toBe('0.012346');
    expect(Number(sellLimit(68.4321 * 0.99, 2))).toBeGreaterThanOrEqual(68.4321 * 0.99);
    expect(() => sellLimit(0, 2)).toThrow();
  });

  it('names orders by batch and sequence, and reads wei to 8 decimals', () => {
    expect(cloidFor(1, 1)).toBe('0xc011ec70000000000001000000000001');
    expect(cloidFor(255, 16)).toHaveLength(34);
    expect(cloidFor(2, 1)).not.toBe(cloidFor(1, 2));
    expect(hype(10n * HYPE + 123_456_789n)).toBe(10.00000000);
    expect(hype(1_234_567_890_000_000_000n)).toBe(1.23456789);
  });
});

describe('fee collector: settings and the key', () => {
  const base = { KEEPER_MODE: 'dry-run', TOKEN_ADDRESS: addr(0x70), PAYOUT_ADDRESS: PAYOUT, DB_PATH: ':memory:' };

  it('is off unless switched on, and off in demo whatever is set', () => {
    expect(loadConfig(base).collector.enabled).toBe(false);
    expect(loadConfig({ KEEPER_MODE: 'demo', COLLECTOR: 'on' }).collector.enabled).toBe(false);
    const on = loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV });
    expect(on.collector).toMatchObject({ enabled: true, devAddress: DEV, minClaimHype: 1, everyMinutes: 5, maxSlippagePct: 1, maxOrderUsd: 2000 });
    expect(on.collector.hyperevmRpc).toBe('https://rpc.hyperliquid.xyz/evm');
    // A node of your own is used for reading; sending stays on Montra's RPC unless that is changed too.
    const own = loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, ELYSIUM_RPC: 'https://elysium.example/rpc' });
    expect(own.elysiumRpc).toBe('https://elysium.example/rpc');
    expect(own.collector.elysiumSendRpc).toBe('https://rpc.montramarkets.xyz');
    expect(loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, ELYSIUM_SEND_RPC: 'https://elysium.example/send' }).collector.elysiumSendRpc).toBe('https://elysium.example/send');
    expect(loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, COLLECT_EVERY_MINUTES: '60' }).collector.everyMinutes).toBe(60);
    expect(() => loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, COLLECT_EVERY_MINUTES: '0' })).toThrow();
  });

  it('refuses settings that cannot work', () => {
    expect(() => loadConfig({ ...base, COLLECTOR: 'on' })).toThrow(/DEV_ADDRESS/);
    expect(() => loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: PAYOUT })).toThrow(/different wallets/);
    expect(() => loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, NETWORK: 'testnet' })).toThrow(/mainnet/);
    expect(() => loadConfig({ ...base, COLLECTOR: 'on', DEV_ADDRESS: DEV, COLLECT_MAX_SLIPPAGE_PCT: '20' })).toThrow(ConfigError);
    const live = { ...base, KEEPER_MODE: 'live', PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key', COLLECTOR: 'on', DEV_ADDRESS: DEV };
    expect(() => loadConfig(live)).toThrow(/DEV_PRIVATE_KEY/);
    // The API process never needs either key.
    expect(loadConfig({ ...live, PAYOUT_PRIVATE_KEY: '' }, { role: 'api' }).collector.enabled).toBe(true);
  });

  it('takes the key out of the environment even when it is not used, and never builds a signer outside live mode', () => {
    const w = makeWorld();
    const env: NodeJS.ProcessEnv = { DEV_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(buildCollector(w.ctx, env)).toBeNull(); // demo: off
    expect(env['DEV_PRIVATE_KEY']).toBeUndefined();

    // A dry run with the collector on is a rehearsal: built without a key, and a key lying around is dropped unread.
    const cfg = testConfig({
      mode: 'dry-run',
      tokenAddress: addr(0x70),
      payoutAddress: PAYOUT,
      collector: { ...testConfig().collector, enabled: true, devAddress: DEV },
    });
    const env2: NodeJS.ProcessEnv = { DEV_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(buildCollector({ ...w.ctx, cfg, mode: 'dry-run' }, env2)).not.toBeNull();
    expect(env2['DEV_PRIVATE_KEY']).toBeUndefined();

    // Live mode with a key that is not one refuses to start.
    const env3: NodeJS.ProcessEnv = { DEV_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(() => buildCollector({ ...w.ctx, cfg: { ...cfg, mode: 'live' }, mode: 'live' }, env3)).toThrow(/DEV_PRIVATE_KEY must be/);
    expect(env3['DEV_PRIVATE_KEY']).toBeUndefined();
  });

  it('waits for the token: before launch it is not started, but a wrong key is still caught', () => {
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

    // The right key for the dev wallet: nothing to collect from yet, so no collector, and the key is dropped.
    const ok: NodeJS.ProcessEnv = { DEV_PRIVATE_KEY: key };
    const cfgOk = { ...waiting, collector: { ...waiting.collector, devAddress: mine } };
    expect(buildCollector({ ...ctx, cfg: cfgOk }, ok)).toBeNull();
    expect(ok['DEV_PRIVATE_KEY']).toBeUndefined();

    // A key that is not one, or one for another wallet, stops the start now and not on launch day.
    expect(() => buildCollector(ctx, { DEV_PRIVATE_KEY: 'placeholder-not-a-key' })).toThrow(/DEV_PRIVATE_KEY must be/);
    expect(() => buildCollector(ctx, { DEV_PRIVATE_KEY: key })).toThrow(/does not belong to DEV_ADDRESS/);

    // A dry run before launch needs no key and starts nothing.
    expect(buildCollector({ ...ctx, cfg: { ...waiting, mode: 'dry-run' }, mode: 'dry-run' }, {})).toBeNull();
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

  it('withdraws to the dev wallet itself and reads the withdrawal back from the rollup event', () => {
    const req = fees.withdrawRequest(3n * HYPE);
    expect(req.to).toBe(REAL_ARBSYS);
    expect(req.valueWei).toBe(3n * HYPE);
    expect(req.data.slice(10 + 24)).toBe(DEV.slice(2));

    const abi = parseAbi([
      'event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)',
    ]);
    const topics = encodeEventTopics({ abi, eventName: 'L2ToL1Tx', args: { destination: DEV as Hex, hash: 77n, position: 8006n } }) as Hex[];
    const data = encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }],
      [DEV as Hex, 14415463n, 52723493n, 1796116245n, 3n * HYPE, '0x'],
    );
    const w = fees.withdrawalIn({ ok: true, gasCostWei: 1n, logs: [{ address: REAL_ARBSYS.toLowerCase(), topics, data }] });
    expect(w).toEqual({
      position: '8006',
      caller: DEV,
      destination: DEV,
      l2Block: '14415463',
      l1Block: '52723493',
      timestamp: '1796116245',
      valueWei: (3n * HYPE).toString(),
      data: '0x',
    });
  });

  it('refuses to build a bridge claim for anything but the dev wallet paying itself', async () => {
    const none = {} as unknown as PublicClient;
    const bridge = new ElysiumBridge({ elysium: none, hyperevm: none, devAddress: DEV, log: silentLogger });
    const w = { position: '1', caller: DEV, destination: DEV, l2Block: '1', l1Block: '1', timestamp: '1', valueWei: '1', data: '0x' as Hex };
    await expect(bridge.releaseRequest({ ...w, destination: addr(0x999) })).rejects.toThrow(/not the dev wallet/);
    await expect(bridge.releaseRequest({ ...w, caller: addr(0x999) })).rejects.toThrow(/not the dev wallet/);
    await expect(bridge.releaseRequest({ ...w, data: '0x1234' })).rejects.toThrow(/not the dev wallet/);
    expect(bridge.toCoreRequest(5n)).toEqual({ to: HYPE_TO_CORE, data: '0x', valueWei: 5n });
  });

  it('signs for the next nonce with a fee cap of twice the base fee, and names the hash before sending', async () => {
    const client = {
      getBlock: async () => ({ baseFeePerGas: 500_000_000n }),
      estimateGas: async () => 100_000n,
      getTransactionCount: async () => 7,
      estimateMaxPriorityFeePerGas: async () => 0n,
    } as unknown as PublicClient;
    // No key anywhere: the "account" only serializes what it is asked to sign.
    const account = { address: DEV, signTransaction: async (tx: Parameters<typeof serializeTransaction>[0]) => serializeTransaction(tx) } as unknown as LocalAccount;
    const wallet = new ViemWallet({ chain: 'elysium', client, address: DEV, account });
    const req = fees.withdrawRequest(2n * HYPE);
    const prepared = await wallet.prepare(req);
    const tx = parseTransaction(prepared.raw);
    expect(tx).toMatchObject({ chainId: 99901, nonce: 7, to: REAL_ARBSYS, value: 2n * HYPE, maxFeePerGas: 1_000_000_000n, gas: 135_000n });
    // Elysium takes no tip.
    expect(tx.maxPriorityFeePerGas ?? 0n).toBe(0n);
    expect(prepared.nonce).toBe(7);
    expect(prepared.hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await wallet.maxCostWei(req)).toBe(135_000n * 1_000_000_000n);

    // Without an account there is nothing to sign with, and a key for another wallet is refused outright.
    await expect(new ViemWallet({ chain: 'elysium', client, address: DEV, account: null }).prepare(req)).rejects.toThrow(/rehearsal/);
    expect(() => new ViemWallet({ chain: 'elysium', client, address: addr(0x999), account })).toThrow(/does not belong/);
  });
});
