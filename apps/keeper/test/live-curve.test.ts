import { DAMM_V2_MIGRATION_FEE_ADDRESS, deriveDammV2PoolAddress, type PoolConfig } from '@meteora-ag/dynamic-bonding-curve-sdk';
import { NATIVE_MINT } from '@solana/spl-token';
import { Keypair, type Connection, type VersionedTransaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../src/adapters/fake/clock';
import { LaunchedFees, type CurveFees, type CurveReading } from '../src/collector/live/curve';
import type { MeteoraFees } from '../src/collector/live/meteora';
import { ClaimRefusal, type FeeSource, type UnsignedTx } from '../src/collector/types';
import { HOUR } from '../src/util';
import { recordingLogger } from './helpers-live';

/**
 * Where a launched token's fees are asked for: its curve until it graduates,
 * its pool afterwards. The two readers themselves are proven against the
 * chain; here they are stand-ins, and what is tested is which one is asked.
 */

const MINT = Keypair.generate().publicKey.toBase58();
const ME = Keypair.generate().publicKey.toBase58();
const POOL = Keypair.generate().publicKey.toBase58();
const POSITION = Keypair.generate().publicKey.toBase58();
const MIN = 250_000_000n;

/** A fee source that says who it is in everything it answers. */
function source(name: string, lamports: bigint, problem: string | null = null): FeeSource & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    problem: async () => (asked.push('problem'), problem),
    claimableLamports: async () => (asked.push('claimable'), lamports),
    buildClaim: async (): Promise<UnsignedTx> => (asked.push('build'), { tx: name as unknown as VersionedTransaction, lastValidHeight: 1 }),
    claimed: async () => (asked.push('claimed'), { ok: true, lamports, feeLamports: 5_000n }),
  };
}

function setup(reading: Partial<CurveReading> | { problem: string }, opts: { curveFee?: bigint; poolFee?: bigint; curveProblem?: string } = {}) {
  const clock = new FakeClock(1_800_000_000_000);
  const { log, lines } = recordingLogger();
  const curveSource = source('curve', opts.curveFee ?? 0n, opts.curveProblem ?? null);
  const poolSource = source('pool', opts.poolFee ?? 0n);
  const made: [string, string][] = [];
  const state = { reading };
  const curve = {
    ...curveSource,
    read: async () => ('problem' in state.reading ? state.reading : ({ slot: 1, mayNot: null, graduated: false, feeToken: 0n, feeLamports: opts.curveFee ?? 0n, claimer: ME, ...state.reading } as CurveReading)),
  } as unknown as CurveFees;
  const fees = new LaunchedFees({
    conn: null as unknown as Connection,
    mint: MINT,
    collector: ME,
    curve,
    poolFees: (pool, position) => (made.push([pool, position]), poolSource as unknown as MeteoraFees),
    pool: POOL,
    position: POSITION,
    minClaimLamports: MIN,
    clock,
    log,
  });
  return { fees, curveSource, poolSource, made, lines, clock, state };
}

const built = async (fees: LaunchedFees): Promise<string> => (await fees.buildClaim()).tx as unknown as string;

describe('the fees of a token launched on a curve', () => {
  it('are asked of the curve until it graduates', async () => {
    const t = setup({ graduated: false }, { curveFee: 3_000_000_000n, poolFee: 9n });
    expect(await t.fees.problem()).toBeNull();
    expect(await t.fees.claimableLamports()).toBe(3_000_000_000n);
    expect(await built(t.fees)).toBe('curve');
    expect(t.poolSource.asked).toEqual([]);
    expect(t.made).toEqual([]);
  });

  it('are asked of the pool once it has graduated, and the pool is looked up once', async () => {
    const t = setup({ graduated: true }, { curveFee: 0n, poolFee: 700_000_000n });
    expect(await t.fees.problem()).toBeNull();
    expect(await t.fees.claimableLamports()).toBe(700_000_000n);
    expect(await built(t.fees)).toBe('pool');
    expect(t.made).toEqual([[POOL, POSITION]]);
    expect(t.curveSource.asked).toEqual([]);
    expect(t.lines.filter((l) => l.msg.includes('graduated'))).toHaveLength(1);
  });

  it('switch by themselves when the token graduates while the keeper runs', async () => {
    const t = setup({ graduated: false }, { curveFee: 0n, poolFee: 400_000_000n });
    expect(await built(t.fees)).toBe('curve');
    t.state.reading = { graduated: true, feeLamports: 0n };
    expect(await built(t.fees)).toBe('pool');
    expect(await t.fees.claimableLamports()).toBe(400_000_000n);
  });

  it('take what the curve still held at graduation first, when it is worth a claim', async () => {
    const t = setup({ graduated: true }, { curveFee: MIN, poolFee: 5_000_000_000n });
    expect(await t.fees.claimableLamports()).toBe(MIN);
    expect(await built(t.fees)).toBe('curve');
    expect(t.poolSource.asked).toEqual([]);
  });

  it('leave a remainder below the minimum on the curve, say so once an hour, and go to the pool', async () => {
    const t = setup({ graduated: true }, { curveFee: MIN - 1n, poolFee: 5_000_000_000n });
    expect(await t.fees.claimableLamports()).toBe(5_000_000_000n);
    expect(await built(t.fees)).toBe('pool');
    const notes = (): number => t.lines.filter((l) => l.msg.includes('still waiting on the old curve')).length;
    expect(notes()).toBe(1);
    t.clock.advance(HOUR);
    await t.fees.problem();
    expect(notes()).toBe(2);
  });

  it('do not claim from a graduated curve whose fees are somebody else’s, and go to the pool', async () => {
    const t = setup({ graduated: true, mayNot: 'the collector wallet may not claim the curve’s fees' }, { curveFee: 10n * MIN, poolFee: 1n });
    expect(await built(t.fees)).toBe('pool');
  });

  it('pass on what stops the curve from being read, in every answer', async () => {
    const t = setup({ problem: 'CURVE_ADDRESS is not a Meteora bonding curve' });
    expect(await t.fees.problem()).toBe('CURVE_ADDRESS is not a Meteora bonding curve');
    await expect(t.fees.claimableLamports()).rejects.toThrow('CURVE_ADDRESS is not a Meteora bonding curve');
    await expect(t.fees.buildClaim()).rejects.toBeInstanceOf(ClaimRefusal);
    expect(t.curveSource.asked).toEqual([]);
    expect(t.poolSource.asked).toEqual([]);
  });

  it('pass on the problem of the one that holds the fees', async () => {
    const t = setup({ graduated: false }, { curveProblem: 'the collector wallet may not claim' });
    expect(await t.fees.problem()).toBe('the collector wallet may not claim');
  });

  it('read a claim back the same way wherever it was made', async () => {
    const t = setup({ graduated: true }, { curveFee: 123n, poolFee: 0n });
    expect(await t.fees.claimed('sig')).toEqual({ ok: true, lamports: 123n, feeLamports: 5_000n });
  });

  it('know where the graduated pool is from the token and the kind of settings it launched from', () => {
    const mint = Keypair.generate().publicKey;
    const config = { migrationFeeOption: 6 } as unknown as PoolConfig;
    expect(LaunchedFees.graduatedPool(mint, config)?.toBase58()).toBe(deriveDammV2PoolAddress(DAMM_V2_MIGRATION_FEE_ADDRESS[6]!, mint, NATIVE_MINT).toBase58());
    expect(LaunchedFees.graduatedPool(mint, { migrationFeeOption: 99 } as unknown as PoolConfig)).toBeNull();
  });
});
