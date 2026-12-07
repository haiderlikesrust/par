import {
  ActivationType,
  BaseFeeMode,
  CollectFeeMode,
  DAMM_V2_MIGRATION_FEE_ADDRESS,
  DammV2DynamicFeeMode,
  DynamicBondingCurveClient,
  MigratedCollectFeeMode,
  MigrationFeeOption,
  MigrationOption,
  TokenAuthorityOption,
  TokenDecimal,
  TokenType,
  buildCurveWithMarketCap,
  deriveDammV2PoolAddress,
  deriveDbcPoolAddress,
} from '@meteora-ag/dynamic-bonding-curve-sdk';
import { NATIVE_MINT } from '@solana/spl-token';
import { ComputeBudgetProgram, type Connection, type Keypair, type PublicKey, type TransactionInstruction } from '@solana/web3.js';
import BN from 'bn.js';

/*
 * How the token is launched: on a Meteora bonding curve (the "Dynamic Bonding
 * Curve" program), paired with SOL.
 *
 *  - The whole supply starts inside the curve. Nobody is given any: the first
 *    tokens anyone holds are tokens somebody bought.
 *  - Every buy and sell pays a flat 3% fee, taken in SOL, from the first
 *    second. There is no higher fee at the start. The launcher's own first
 *    buy is made in the launch transaction, so it is ahead of everyone.
 *  - When enough has been bought the curve is complete and the token moves
 *    ("graduates") to an ordinary Meteora pool (DAMM v2) with the same 3% in
 *    SOL. All of its liquidity is locked for good, and the fees of that locked
 *    position belong to the wallet named here as the fee claimer.
 *
 * The two market caps are in dollars and the curve is priced in SOL, so the
 * settings are made at one SOL price and keep it.
 *
 * This file pulls in Meteora's toolkit, which is large. Only the launch page
 * loads it, and only for the collector wallet.
 */

/** One billion tokens, six decimals: the usual shape on Solana. */
export const SUPPLY = 1_000_000_000;
export const DECIMALS = 6;
export const SUPPLY_RAW = BigInt(SUPPLY) * 10n ** BigInt(DECIMALS);
/** The fee on every buy and sell, on the curve and after it: 3%. */
export const FEE_BPS = 300;
/** The market cap the token starts at, and the one at which it graduates, in dollars. */
export const START_CAP_USD = 2_500;
export const GRADUATION_CAP_USD = 25_000;

const LAMPORTS_PER_SOL = 1_000_000_000;
const big = (v: { toString(): string }): bigint => BigInt(v.toString());

/** The settings of the curve, priced at one SOL price. */
export function curveSettings(solUsd: number): ReturnType<typeof buildCurveWithMarketCap> {
  if (!Number.isFinite(solUsd) || solUsd <= 0) throw new Error('The SOL price is not a number.');
  return buildCurveWithMarketCap({
    token: {
      tokenType: TokenType.SPLToken,
      tokenBaseDecimal: TokenDecimal.SIX,
      tokenQuoteDecimal: 9,
      // Nobody can mint more, and the name, symbol and link can never be changed.
      tokenAuthorityOption: TokenAuthorityOption.Immutable,
      totalTokenSupply: SUPPLY,
      leftover: 0,
    },
    fee: {
      baseFeeParams: {
        // Flat: the same fee from the first second. The toolkit wants zero periods and zero duration for that.
        baseFeeMode: BaseFeeMode.FeeSchedulerLinear,
        feeSchedulerParam: { startingFeeBps: FEE_BPS, endingFeeBps: FEE_BPS, numberOfPeriod: 0, totalDuration: 0 },
      },
      dynamicFeeEnabled: false,
      collectFeeMode: CollectFeeMode.QuoteToken,
      // All of the fee goes to the fee claimer (the collector wallet), none to a separate creator.
      creatorTradingFeePercentage: 0,
      // A launchpad charges this to whoever launches a coin on it. There is one coin here, and it is ours.
      poolCreationFee: 0,
      // Only means something with a fee that starts high. This one does not.
      enableFirstSwapWithMinFee: false,
    },
    migration: {
      migrationOption: MigrationOption.MET_DAMM_V2,
      migrationFeeOption: MigrationFeeOption.Customizable,
      migrationFee: { feePercentage: 0, creatorFeePercentage: 0 },
      migratedPoolFee: { collectFeeMode: MigratedCollectFeeMode.QuoteToken, dynamicFee: DammV2DynamicFeeMode.Disabled, poolFeeBps: FEE_BPS, compoundingFeeBps: 0 },
    },
    liquidityDistribution: {
      partnerPermanentLockedLiquidityPercentage: 100,
      partnerLiquidityPercentage: 0,
      creatorPermanentLockedLiquidityPercentage: 0,
      creatorLiquidityPercentage: 0,
    },
    lockedVesting: { totalLockedVestingAmount: 0, numberOfVestingPeriod: 0, cliffUnlockAmount: 0, totalVestingDuration: 0, cliffDurationFromMigrationTime: 0 },
    activationType: ActivationType.Timestamp,
    initialMarketCap: START_CAP_USD / solUsd,
    migrationMarketCap: GRADUATION_CAP_USD / solUsd,
  });
}

/** SOL that has to be bought, after fees, for the curve to complete at this SOL price. */
export function graduationLamports(solUsd: number): bigint {
  return big(curveSettings(solUsd).migrationQuoteThreshold);
}

/** Meteora's builders set their own compute budget; the page sets one from a simulation, and a transaction may carry only one. */
const withoutBudget = (list: TransactionInstruction[]): TransactionInstruction[] => list.filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId));

/**
 * Step one: the settings account ("config"). `config` is a brand-new address
 * whose key signs once. The wallet pays its rent and is named as the fee
 * claimer: the one that may claim the curve's fees and, after graduation,
 * holds the locked position.
 */
export async function createSettingsInstructions(conn: Connection, o: { wallet: PublicKey; config: PublicKey; solUsd: number }): Promise<TransactionInstruction[]> {
  const client = new DynamicBondingCurveClient(conn, 'confirmed');
  const tx = await client.partner.createConfig2({
    ...curveSettings(o.solUsd),
    config: o.config,
    feeClaimer: o.wallet,
    leftoverReceiver: o.wallet,
    quoteMint: NATIVE_MINT,
    payer: o.wallet,
    transferFeeParameters: null,
  });
  return withoutBudget(tx.instructions);
}

/** Where the token's curve will be: one address per token and settings account, known before it exists. */
export function curveAddressOf(mint: PublicKey, config: PublicKey): PublicKey {
  return deriveDbcPoolAddress(NATIVE_MINT, mint, config);
}

/** Where the token's pool will be once it has graduated. */
export function graduatedPoolAddressOf(mint: PublicKey): PublicKey {
  const damm = DAMM_V2_MIGRATION_FEE_ADDRESS[MigrationFeeOption.Customizable];
  if (!damm) throw new Error("Meteora's toolkit does not name the pool settings a graduated token uses.");
  return deriveDammV2PoolAddress(damm, mint, NATIVE_MINT);
}

export interface Launch {
  wallet: PublicKey;
  config: PublicKey;
  /** The token's address: brand new, and its key signs once. */
  mint: PublicKey;
  name: string;
  symbol: string;
  uri: string;
  /** SOL the launcher buys with in the same transaction, in lamports. Zero for none. */
  firstBuyLamports: bigint;
}

/** Step two: the token and its curve, with the launcher's own first buy when there is one. */
export async function launchInstructions(conn: Connection, o: Launch): Promise<TransactionInstruction[]> {
  const client = new DynamicBondingCurveClient(conn, 'confirmed');
  const tx = await client.creator.createPoolWithFirstBuy({
    createPoolParam: { name: o.name, symbol: o.symbol, uri: o.uri, payer: o.wallet, poolCreator: o.wallet, config: o.config, baseMint: o.mint },
    firstBuyParam:
      o.firstBuyLamports > 0n
        ? // No minimum: the buy is in the transaction that creates the curve, so nobody can trade ahead of it.
          { buyer: o.wallet, receiver: o.wallet, buyAmount: new BN(o.firstBuyLamports.toString()), minimumAmountOut: new BN(0), referralTokenAccount: null }
        : undefined,
  });
  return withoutBudget(tx.instructions);
}

/** What the settings account on the chain says, held against what this page creates. */
export interface Settings {
  /** Why these are not the settings the token should launch from, in one sentence. Null when they are. */
  problem: string | null;
  feeClaimer: string;
  /** The market cap the curve starts at and the one it completes at, in SOL. */
  startCapSol: number;
  graduationCapSol: number;
  /** SOL the curve must hold to complete, in lamports. */
  thresholdLamports: bigint;
  /** The curve's first price and depth, for working out what a first buy gets. */
  sqrtStart: bigint;
  liquidity: bigint;
}

/** The market cap a square-root price stands for, in SOL: the price of one smallest unit, times the supply. */
const capSol = (sqrtPrice: bigint): number => {
  const root = Number(sqrtPrice) / 2 ** 64;
  return (root * root * Number(SUPPLY_RAW)) / LAMPORTS_PER_SOL;
};

/** Reads the settings account. Null when there is none at that address. */
export async function readSettings(conn: Connection, config: PublicKey, wallet: PublicKey): Promise<Settings | null> {
  const client = new DynamicBondingCurveClient(conn, 'confirmed');
  let c: Awaited<ReturnType<typeof client.state.getPoolConfig>>;
  try {
    c = await client.state.getPoolConfig(config);
  } catch (e) {
    // The toolkit throws for an address with no account or the wrong kind of account; anything else is the RPC.
    if (/not found|does not exist|Invalid account discriminator|could not find/i.test(String((e as Error)?.message ?? e))) return null;
    throw e;
  }
  if (!c) return null;
  let problem: string | null = null;
  if (!c.quoteMint.equals(NATIVE_MINT)) problem = 'These settings are not paired with SOL.';
  else if (!c.feeClaimer.equals(wallet)) problem = `These settings pay their fees to another wallet (${c.feeClaimer.toBase58()}).`;
  else if (c.collectFeeMode !== CollectFeeMode.QuoteToken) problem = 'These settings do not take the fee in SOL only.';
  // Fees are parts of a billion on the chain: 300 bps is 30,000,000. A first factor above zero is a fee that changes over time.
  else if (big(c.poolFees.baseFee.cliffFeeNumerator) !== BigInt(FEE_BPS) * 100_000n || c.poolFees.baseFee.firstFactor !== 0 || c.poolFees.dynamicFee.initialized !== 0) {
    problem = 'The curve of these settings does not charge a flat 3%.';
  }
  else if (c.creatorTradingFeePercentage !== 0) problem = 'These settings give part of the fee to a separate creator.';
  else if (c.migrationOption !== MigrationOption.MET_DAMM_V2) problem = 'These settings do not graduate to a Meteora DAMM v2 pool.';
  else if (c.migratedPoolFeeBps !== FEE_BPS || c.migratedCollectFeeMode !== MigratedCollectFeeMode.QuoteToken || c.migratedDynamicFee !== DammV2DynamicFeeMode.Disabled) {
    problem = 'The pool these settings graduate to would not charge a flat 3% in SOL.';
  } else if (c.partnerPermanentLockedLiquidityPercentage !== 100) problem = 'These settings do not lock all of the liquidity to the fee wallet at graduation.';
  else if (c.tokenType !== TokenType.SPLToken || c.tokenDecimal !== DECIMALS) problem = 'These settings do not make a plain token with six decimals.';
  else if (c.tokenUpdateAuthority !== TokenAuthorityOption.Immutable) problem = 'These settings leave somebody able to change the token.';
  else if (big(c.postMigrationTokenSupply) !== SUPPLY_RAW) problem = 'These settings do not make a supply of one billion.';
  const first = c.curve[0];
  return {
    problem,
    feeClaimer: c.feeClaimer.toBase58(),
    startCapSol: capSol(big(c.sqrtStartPrice)),
    graduationCapSol: capSol(big(c.migrationSqrtPrice)),
    thresholdLamports: big(c.migrationQuoteThreshold),
    sqrtStart: big(c.sqrtStartPrice),
    liquidity: first ? big(first.liquidity) : 0n,
  };
}

/**
 * About how many tokens (smallest units) a first buy of `lamports` gets from a
 * fresh curve, after the 3% fee. The curve is one stretch of constant-product
 * liquidity L: SOL in moves the square-root price up by in / L, and the tokens
 * out are L times the change in its inverse. The program rounds in its own
 * favour, so the real figure can be a few units lower.
 */
export function firstBuyTokens(s: { sqrtStart: bigint; liquidity: bigint }, lamports: bigint): bigint {
  if (lamports <= 0n || s.liquidity <= 0n || s.sqrtStart <= 0n) return 0n;
  const net = (lamports * BigInt(10_000 - FEE_BPS)) / 10_000n;
  const next = s.sqrtStart + (net << 128n) / s.liquidity;
  return (s.liquidity * (next - s.sqrtStart)) / (s.sqrtStart * next);
}

/** The curve as the chain has it. */
export interface Curve {
  mint: string;
  config: string;
  creator: string;
  /** SOL the curve holds from buys, in lamports. It is complete, and stops trading, once this reaches the settings' threshold. */
  reserveLamports: bigint;
  /** True once it has moved to its DAMM v2 pool. */
  graduated: boolean;
  /** Fees waiting on the curve for the fee claimer, in lamports. */
  feeLamports: bigint;
}

/** Reads the curve. Null when there is none at that address. */
export async function readCurve(conn: Connection, pool: PublicKey): Promise<Curve | null> {
  const client = new DynamicBondingCurveClient(conn, 'confirmed');
  let v: Awaited<ReturnType<typeof client.state.getPool>>;
  try {
    v = await client.state.getPool(pool);
  } catch (e) {
    if (/not found|does not exist|Invalid account discriminator|could not find/i.test(String((e as Error)?.message ?? e))) return null;
    throw e;
  }
  if (!v) return null;
  const s = v.poolState;
  return {
    mint: s.baseMint.toBase58(),
    config: s.config.toBase58(),
    creator: s.creator.toBase58(),
    reserveLamports: big(s.quoteReserve),
    graduated: Number(s.isMigrated) === 1,
    feeLamports: big(s.partnerQuoteFee),
  };
}

/**
 * Moves a completed curve to its DAMM v2 pool. Meteora's own keepers normally
 * do this within a minute or two; this is for when they have not. Anybody may
 * send it and it cannot change where anything goes: the settings decide that.
 * The two keys are the new positions' NFT mints, and each signs once.
 */
export async function graduateInstructions(conn: Connection, wallet: PublicKey, pool: PublicKey): Promise<{ instructions: TransactionInstruction[]; signers: Keypair[] }> {
  const client = new DynamicBondingCurveClient(conn, 'confirmed');
  const res = await client.migration.migrateToDammV2({ payer: wallet, pool });
  return { instructions: withoutBudget(res.transaction.instructions), signers: [res.firstPositionNftKeypair, res.secondPositionNftKeypair] };
}
