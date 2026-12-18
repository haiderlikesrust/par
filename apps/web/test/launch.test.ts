import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { formatUnits, openingPriceSol, parseUnits } from '../src/lib/launch/amounts';
import { FEE_BPS, GRADUATION_CAP_USD, START_CAP_USD, SUPPLY_RAW, curveAddressOf, curveSettings, firstBuyTokens, graduatedPoolAddressOf, graduationLamports } from '../src/lib/launch/curve';

describe('amounts typed by a person', () => {
  it('reads them exactly, to the smallest unit', () => {
    expect(parseUnits('1,000,000,000', 6)).toBe(1_000_000_000_000_000n);
    expect(parseUnits('0.5', 9)).toBe(500_000_000n);
    expect(parseUnits('.25', 2)).toBe(25n);
    expect(parseUnits('12.', 2)).toBe(1200n);
    expect(parseUnits('0', 6)).toBe(0n);
    // 0.1 + 0.2 is not 0.3 in floating point; here it is.
    expect(parseUnits('0.3', 9)).toBe(parseUnits('0.1', 9)! + parseUnits('0.2', 9)!);
  });

  it('refuses what is not a plain amount, or is finer than the unit', () => {
    for (const bad of ['', ' ', 'abc', '-1', '1e9', '1.2.3', '0x10', '1.0000001']) expect(parseUnits(bad, 6)).toBeNull();
    expect(parseUnits('1.5', 0)).toBeNull();
  });

  it('writes them back the way they were meant', () => {
    expect(formatUnits(1_000_000_000_000_000n, 6)).toBe('1,000,000,000');
    expect(formatUnits(500_000_000n, 9)).toBe('0.5');
    expect(formatUnits(1_234_567_890n, 9)).toBe('1.23456789');
    expect(formatUnits(7n, 0)).toBe('7');
    expect(formatUnits(0n, 6)).toBe('0');
  });

  it('prices a pool by what goes in on each side', () => {
    // A billion tokens against 50 SOL: 0.00000005 SOL each.
    expect(openingPriceSol(1_000_000_000n * 1_000_000n, 6, 50n * 1_000_000_000n)).toBeCloseTo(5e-8, 15);
    expect(openingPriceSol(0n, 6, 1n)).toBeNull();
    expect(openingPriceSol(1n, 6, 0n)).toBeNull();
  });
});

const big = (v: { toString(): string }): bigint => BigInt(v.toString());
/** The market cap a square-root price stands for, in SOL. */
const capSol = (sqrt: bigint): number => (Number(sqrt) / 2 ** 64) ** 2 * (Number(SUPPLY_RAW) / 1e9);

describe('the curve settings', () => {
  const SOL = 150;
  const p = curveSettings(SOL);

  it('start at $1,890 and graduate at $23,000, whatever SOL costs', () => {
    expect([START_CAP_USD, GRADUATION_CAP_USD]).toEqual([1_890, 23_000]);
    for (const price of [60, 150, 420]) {
      const s = curveSettings(price);
      expect(capSol(big(s.sqrtStartPrice)) * price).toBeCloseTo(START_CAP_USD, 0);
      expect(capSol(big(s.curve[0]!.sqrtPrice)) * price).toBeCloseTo(GRADUATION_CAP_USD, 0);
    }
  });

  it('are one stretch of curve that completes after the same dollars of buys at any SOL price', () => {
    expect(p.curve).toHaveLength(1);
    // 34.161724532 SOL at $150. A mainnet simulation at SOL $56.233 wrote the same threshold the toolkit works out here.
    expect(graduationLamports(SOL)).toBe(34_161_724_532n);
    for (const price of [60, 150, 420]) expect((Number(graduationLamports(price)) / 1e9) * price).toBeCloseTo(5124.26, 0);
  });

  it('take a flat 3% in SOL from the first second, with nothing for a separate creator', () => {
    expect(p.collectFeeMode).toBe(0);
    expect(big(p.poolFees.baseFee.cliffFeeNumerator)).toBe(30_000_000n);
    expect(p.poolFees.baseFee.firstFactor).toBe(0);
    expect(big(p.poolFees.baseFee.secondFactor)).toBe(0n);
    expect(big(p.poolFees.baseFee.thirdFactor)).toBe(0n);
    expect(p.poolFees.dynamicFee).toBeNull();
    expect(p.creatorTradingFeePercentage).toBe(0);
    expect(big(p.poolCreationFee)).toBe(0n);
    expect(p.enableFirstSwapWithMinFee).toBe(false);
  });

  it('graduate to a 3% pool in SOL with all the liquidity locked to the fee wallet', () => {
    expect(p.migrationOption).toBe(1);
    expect(p.migratedPoolFee).toMatchObject({ collectFeeMode: 0, dynamicFee: 0, poolFeeBps: FEE_BPS });
    expect(p.partnerPermanentLockedLiquidityPercentage).toBe(100);
    expect(p.partnerLiquidityPercentage + p.creatorLiquidityPercentage + p.creatorPermanentLockedLiquidityPercentage).toBe(0);
  });

  it('make a fixed supply of one billion that nobody can change', () => {
    expect(p.tokenType).toBe(0);
    expect(p.tokenDecimal).toBe(6);
    expect(p.tokenUpdateAuthority).toBe(1);
    expect(big(p.tokenSupply!.preMigrationTokenSupply)).toBe(SUPPLY_RAW);
    expect(big(p.tokenSupply!.postMigrationTokenSupply)).toBe(SUPPLY_RAW);
  });

  it('refuse a price that is not one', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => curveSettings(bad)).toThrow(/SOL price/);
  });
});

describe('what a first buy gets', () => {
  const p = curveSettings(150);
  const s = { sqrtStart: big(p.sqrtStartPrice), liquidity: big(p.curve[0]!.liquidity) };

  it('is nothing for nothing', () => {
    expect(firstBuyTokens(s, 0n)).toBe(0n);
    expect(firstBuyTokens({ sqrtStart: 0n, liquidity: 0n }, 1_000_000_000n)).toBe(0n);
  });

  it('is the starting price, less the 3% fee, for a small buy', () => {
    // 0.001 SOL at a 12.6 SOL market cap for a billion tokens.
    const got = Number(firstBuyTokens(s, 1_000_000n)) / 1e6;
    const atStartPrice = (0.001 * 0.97) / (START_CAP_USD / 150 / 1e9);
    expect(got / atStartPrice).toBeGreaterThan(0.999);
    expect(got / atStartPrice).toBeLessThanOrEqual(1);
  });

  it('grows with the buy, at a worse price each time', () => {
    const one = firstBuyTokens(s, 1_000_000_000n);
    const two = firstBuyTokens(s, 2_000_000_000n);
    expect(two).toBeGreaterThan(one);
    expect(two).toBeLessThan(2n * one);
  });

  it('is about 78% of the supply for a buy that completes the curve', () => {
    // From $1,890 to $23,000 on one stretch of curve: (1 - sqrt(r)) / (1 - r) of the supply, where r is 1890/23000.
    const whole = (graduationLamports(150) * 10_000n) / BigInt(10_000 - FEE_BPS);
    const share = Number(firstBuyTokens(s, whole)) / Number(SUPPLY_RAW);
    const r = START_CAP_USD / GRADUATION_CAP_USD;
    expect(share).toBeCloseTo((1 - Math.sqrt(r)) / (1 - r), 3);
    expect(share).toBeCloseTo(0.777, 3);
  });
});

describe('addresses known before they exist', () => {
  it('are one per token and settings account', () => {
    const mint = Keypair.generate().publicKey;
    const config = Keypair.generate().publicKey;
    expect(curveAddressOf(mint, config).toBase58()).toBe(curveAddressOf(mint, config).toBase58());
    expect(curveAddressOf(mint, config).toBase58()).not.toBe(curveAddressOf(Keypair.generate().publicKey, config).toBase58());
    expect(curveAddressOf(mint, config).toBase58()).not.toBe(curveAddressOf(mint, Keypair.generate().publicKey).toBase58());
    expect(graduatedPoolAddressOf(mint).toBase58()).toBe(graduatedPoolAddressOf(mint).toBase58());
    expect(graduatedPoolAddressOf(mint).toBase58()).not.toBe(curveAddressOf(mint, config).toBase58());
  });
});
