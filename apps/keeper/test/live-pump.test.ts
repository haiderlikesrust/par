import { PUMP_FEE_PROGRAM_ID, PUMP_PROGRAM_ID, bondingCurvePda, canonicalPumpPoolPda, creatorVaultPda } from '@pump-fun/pump-sdk';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../src/adapters/fake/clock';
import { makeConnection } from '../src/adapters/live/solana';
import { NOT_A_PUMP_COIN, PumpFees, collectCreatorFeeInstruction, creatorFeeRateBps, readPool } from '../src/collector/live/pump';
import { ClaimRefusal } from '../src/collector/types';
import { silentLogger } from '../src/log';
import { addr } from './helpers';
import { fixture, replay, type Asked, type Recorded, type ReplayOptions } from './helpers-live';

/**
 * The pump.fun fee source against what a mainnet node really answered about
 * two real coins, one on its bonding curve and one graduated to its PumpSwap
 * pool, while the adapter read them and built and simulated a claim for each
 * coin's creator (signature checks off: nothing was signed or sent, and each
 * creator is a stranger's public address). Every other state a test needs is
 * that recording with a few bytes changed. No key exists anywhere in this
 * file, and nothing here reaches a network.
 */

interface Report {
  claimableLamports: string;
  gainedLamports: string;
  rentLamports: string;
  feeCeilingLamports: string;
  unitsUsed: number;
  unitLimit: number;
  priorityFee: number;
  bytes: number;
  sweeps: number;
  writable: string[];
  slot: number;
}
interface Coin {
  mint: string;
  creator: string;
  claimable: string;
  rate: number;
  report: Report;
  /** `problem()` and then `claimableLamports()`, on a fresh adapter. */
  preflight: Recorded[];
  /** `rehearse()`, on a fresh adapter. */
  claim: Recorded[];
  /** `creatorFeeRateBps()`. */
  rateCalls: Recorded[];
}
interface AccountValue {
  lamports: number;
  owner: string;
  data: [string, string];
  [k: string]: unknown;
}

const F = fixture<{ curve: Coin; graduated: Coin }>('pump-claim-mainnet.json');
const RPC = 'https://rpc.invalid';

const feesFor = (coin: Coin, calls: Recorded[], over: { collector?: string | null; reserveLamports?: bigint; edit?: ReplayOptions['edit'] } = {}) => {
  const net = replay(calls, over.edit ? { edit: over.edit } : {});
  const conn = makeConnection(RPC, { timeoutMs: 1_000, commitment: 'confirmed', fetch: net.fetch });
  const fees = new PumpFees({
    conn,
    mint: coin.mint,
    collector: over.collector === undefined ? coin.creator : over.collector,
    priorityFeeCap: 200_000,
    reserveLamports: over.reserveLamports ?? 10_000_000n,
    clock: new FakeClock(),
    log: silentLogger,
  });
  return { fees, net };
};

/** Changes the coin's bonding curve as the node hands it back, in the first read of each pass. */
const editCurve = (coin: Coin, change: (data: Buffer, value: AccountValue) => AccountValue | null) => (c: Recorded, asked: Asked): Recorded => {
  const keys = asked.params[0] as string[] | undefined;
  if (c.method === 'getMultipleAccounts' && Array.isArray(keys) && keys[0] === bondingCurvePda(new PublicKey(coin.mint)).toBase58()) {
    const list = (c.result as { value: (AccountValue | null)[] }).value;
    const value = list[0];
    if (value) {
      const data = Buffer.from(value.data[0], 'base64');
      const changed = change(data, value);
      if (changed) changed.data[0] = data.toString('base64');
      list[0] = changed;
    }
  }
  return c;
};

/** Byte offsets in a bonding curve account, after its 8-byte discriminator (pump's IDL). */
const CURVE = { isCashbackCoin: 82, isHolderReward: 124 };

/** What `rehearse()` hands back, with its big numbers as text, as the fixture keeps them. */
const asText = (r: object): Record<string, unknown> => JSON.parse(JSON.stringify(r, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))) as Record<string, unknown>;

describe('pump.fun creator fees: reading what is waiting', () => {
  it('reads what a coin on its bonding curve has waiting, and lets its creator claim it', async () => {
    const { fees } = feesFor(F.curve, F.curve.preflight);
    expect(await fees.problem()).toBeNull();
    expect((await fees.claimableLamports()).toString()).toBe(F.curve.claimable);
    expect(fees.curve).toBe(bondingCurvePda(new PublicKey(F.curve.mint)).toBase58());
  });

  it('reads both vaults of a graduated coin: the curve\'s and the PumpSwap pool\'s', async () => {
    const { fees } = feesFor(F.graduated, F.graduated.preflight);
    expect(await fees.problem()).toBeNull();
    expect((await fees.claimableLamports()).toString()).toBe(F.graduated.claimable);
    expect(fees.pool).toBe(canonicalPumpPoolPda(new PublicKey(F.graduated.mint)).toBase58());
  });

  it("says plainly when the collector wallet is not the coin's creator, or none is set", async () => {
    const someoneElse = addr(0xc011);
    const { fees } = feesFor(F.curve, F.curve.preflight, { collector: someoneElse });
    expect(await fees.problem()).toBe(`the collector wallet is not the coin's creator: pump.fun pays its creator fees to ${F.curve.creator}, the wallet it was launched from`);
    // What is waiting can still be read, for the site.
    expect((await fees.claimableLamports()).toString()).toBe(F.curve.claimable);
    const none = feesFor(F.curve, F.curve.preflight, { collector: null });
    expect(await none.fees.problem()).toMatch(/^no collector wallet is set/);
  });

  it('refuses coins whose creator fees the dev wallet cannot claim, each in one sentence', async () => {
    const problemWith = async (edit: ReplayOptions['edit']): Promise<string | null> => feesFor(F.curve, F.curve.preflight, { edit }).fees.problem();
    // Holder rewards: pump.fun pays the fees to the holders.
    expect(await problemWith(editCurve(F.curve, (d, v) => (d.writeUInt8(1, CURVE.isHolderReward), v)))).toMatch(/holder rewards: its creator fees are paid to its holders/);
    // Cashback: the fees go back to the traders.
    expect(await problemWith(editCurve(F.curve, (d, v) => (d.writeUInt8(1, CURVE.isCashbackCoin), v)))).toMatch(/cashback: its creator fees go back to the traders/);
    // Fee sharing: the creator is an account of pump.fun's fee program.
    const sharing: ReplayOptions['edit'] = (c, asked) => {
      const keys = asked.params[0] as string[] | undefined;
      if (c.method === 'getMultipleAccounts' && Array.isArray(keys) && keys[0] === F.curve.creator) {
        const list = (c.result as { value: (AccountValue | null)[] }).value;
        list[0] = { ...(list[0] ?? { lamports: 1_000_000, data: ['', 'base64'], executable: false, rentEpoch: 0, space: 0 }), owner: PUMP_FEE_PROGRAM_ID.toBase58() };
      }
      return c;
    };
    expect(await problemWith(sharing)).toMatch(/moved to pump\.fun fee sharing/);
    // Not a pump.fun coin at all: no curve, or an account of another program where the curve would be.
    expect(await problemWith(editCurve(F.curve, () => null))).toBe(NOT_A_PUMP_COIN);
    expect(await problemWith(editCurve(F.curve, (_d, v) => ({ ...v, owner: SystemProgram.programId.toBase58() })))).toBe(NOT_A_PUMP_COIN);
    // And a claim is not built for any of them.
    await expect(feesFor(F.curve, F.curve.claim, { edit: editCurve(F.curve, (d, v) => (d.writeUInt8(1, CURVE.isHolderReward), v)) }).fees.buildClaim()).rejects.toThrow(ClaimRefusal);
  });

  it("works out pump.fun's creator fee rate from its fee tables on the chain", async () => {
    // 0.3% on the curve; a graduated coin is charged by its market value.
    for (const coin of [F.curve, F.graduated]) {
      const net = replay(coin.rateCalls);
      const conn = makeConnection(RPC, { timeoutMs: 1_000, commitment: 'confirmed', fetch: net.fetch });
      expect(await creatorFeeRateBps(conn, coin.mint)).toBe(coin.rate);
    }
    expect(F.curve.rate).toBe(30);
    expect(F.graduated.rate).toBe(75);
  });
});

describe('pump.fun creator fees: the claim', () => {
  it('builds and simulates the claim for a coin on its curve: a sweep, the claim, nothing else', async () => {
    const { fees, net } = feesFor(F.curve, F.curve.claim);
    const report = await fees.rehearse();
    expect(asText(report)).toEqual(F.curve.report);
    expect(report.sweeps).toBe(1);
    // The wallet gained at least what was waiting, less the network fee.
    expect(report.gainedLamports + report.feeCeilingLamports).toBeGreaterThanOrEqual(report.claimableLamports);
    // It writes to the creator wallet, its vault and the curve, and to nothing outside the fixed list.
    const creator = new PublicKey(F.curve.creator);
    expect(report.writable[0]).toBe(F.curve.creator);
    expect(report.writable).toContain(creatorVaultPda(creator).toBase58());
    expect(report.writable).toContain(bondingCurvePda(new PublicKey(F.curve.mint)).toBase58());
    // Simulated once, with signature checks off; nothing was sent.
    expect(net.count('simulateTransaction')).toBe(1);
    expect(net.count('sendTransaction')).toBe(0);
  });

  it("builds and simulates the claim for a graduated coin: the pool's sweep and both vaults", async () => {
    const { fees, net } = feesFor(F.graduated, F.graduated.claim);
    const report = await fees.rehearse();
    expect(asText(report)).toEqual(F.graduated.report);
    expect(report.gainedLamports + report.feeCeilingLamports).toBeGreaterThanOrEqual(report.claimableLamports);
    expect(report.writable).toContain(canonicalPumpPoolPda(new PublicKey(F.graduated.mint)).toBase58());
    expect(net.count('sendTransaction')).toBe(0);
    // The transaction handed back for signing needs the creator's signature alone.
    const built = await feesFor(F.graduated, F.graduated.claim).fees.buildClaim();
    expect(built.tx.message.header.numRequiredSignatures).toBe(1);
    expect(built.tx.message.staticAccountKeys[0]?.toBase58()).toBe(F.graduated.creator);
  });

  it('hands back no claim that the simulation does not prove', async () => {
    const sim = (change: (value: Record<string, unknown>) => void): ReplayOptions['edit'] => (c) => {
      if (c.method === 'simulateTransaction') change((c.result as { value: Record<string, unknown> }).value);
      return c;
    };
    const refusal = async (opts: Parameters<typeof feesFor>[2]): Promise<string> => {
      const e = await feesFor(F.curve, F.curve.claim, opts).fees.buildClaim().then(
        () => null,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(ClaimRefusal);
      return String((e as Error).message);
    };
    // The wallet would get less than what is waiting.
    expect(
      await refusal({
        edit: sim((v) => {
          const post = v['postBalances'] as number[];
          post[0] = (v['preBalances'] as number[])[0] ?? 0;
        }),
      }),
    ).toMatch(/^the simulation paid the collector wallet -?\d+ lamports where \d+ were waiting$/);
    // The node failed it, or did not say what changed.
    expect(await refusal({ edit: sim((v) => (v['err'] = { InstructionError: [2, { Custom: 6001 }] })) })).toMatch(/^the simulation failed: /);
    expect(await refusal({ edit: sim((v) => (delete v['preBalances'], delete v['postBalances'])) })).toMatch(/cannot be proven/);
    // A dev wallet with no SOL for the network fee: said in plain words.
    expect(await refusal({ edit: sim((v) => (v['err'] = 'InvalidAccountForFee')) })).toBe('the collector wallet has no SOL to pay the network fee for the claim: send it a little SOL');
    // The wallet's reserve is kept.
    expect(await refusal({ reserveLamports: 1_000_000_000_000n })).toBe('the claim would leave the collector wallet with less SOL than its reserve');
    // Nothing waiting: nothing to build.
    const empty = editCurve(F.curve, (d, v) => (d.writeBigUInt64LE(0n, 125), v));
    const vaultEmpty: ReplayOptions['edit'] = (c, asked) => {
      const keys = asked.params[0] as string[] | undefined;
      if (c.method === 'getMultipleAccounts' && Array.isArray(keys) && keys[0] === F.curve.creator) {
        const list = (c.result as { value: (AccountValue | null)[] }).value;
        list[1] = null;
        list[2] = null;
      }
      return empty(c, asked);
    };
    expect(await refusal({ edit: vaultEmpty })).toBe('no creator fees are waiting');
  });
});

describe('pump.fun creator fees: the parts', () => {
  it('collect_creator_fee names the creator, its vault, the system program and the event authority, and needs no signer', () => {
    const creator = new PublicKey(F.curve.creator);
    const ix = collectCreatorFeeInstruction(creator);
    expect(ix.programId.equals(PUMP_PROGRAM_ID)).toBe(true);
    expect([...ix.data]).toEqual([20, 22, 86, 123, 198, 28, 219, 132]);
    expect(ix.keys.map((k) => [k.pubkey.toBase58(), k.isWritable, k.isSigner])).toEqual([
      [F.curve.creator, true, false],
      [creatorVaultPda(creator).toBase58(), true, false],
      [SystemProgram.programId.toBase58(), false, false],
      [PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], PUMP_PROGRAM_ID)[0].toBase58(), false, false],
      [PUMP_PROGRAM_ID.toBase58(), false, false],
    ]);
  });

  it('reads a PumpSwap pool at fixed places, and nothing that is not one', () => {
    const poolKey = canonicalPumpPoolPda(new PublicKey(F.graduated.mint));
    const first = F.graduated.preflight.find((c) => c.method === 'getMultipleAccounts');
    const value = (first?.result as { value: (AccountValue | null)[] }).value[2];
    expect(value?.owner).toBe('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
    const info = { lamports: value!.lamports, owner: new PublicKey(value!.owner), data: Buffer.from(value!.data[0], 'base64'), executable: false, rentEpoch: 0 };
    const pool = readPool(poolKey, info);
    expect(pool).not.toBeNull();
    expect(pool?.address).toBe(poolKey.toBase58());
    // A pool its graduation made pays its creator fees to the curve's creator.
    expect(pool?.coinCreator).toBe(F.graduated.creator);
    expect(typeof pool?.bucket).toBe('bigint');
    // No account, another program's, or the wrong first eight bytes: not a pool.
    expect(readPool(poolKey, null)).toBeNull();
    expect(readPool(poolKey, { ...info, owner: SystemProgram.programId })).toBeNull();
    const wrong = Buffer.from(info.data);
    wrong[0] = (wrong[0] ?? 0) ^ 0xff;
    expect(readPool(poolKey, { ...info, data: wrong })).toBeNull();
    expect(readPool(poolKey, { ...info, data: info.data.subarray(0, 200) })).toBeNull();
  });
});
