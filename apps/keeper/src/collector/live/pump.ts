import { NATIVE_MINT, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction, type AccountInfo, type Commitment, type Connection } from '@solana/web3.js';
import { OnlinePumpSdk, PUMP_AMM_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, PUMP_PROGRAM_ID, PUMP_SDK, bondingCurvePda, canonicalPumpPoolPda, computeFeesBps, creatorVaultPda, getEventAuthorityPda, isLegacyQuoteMint, type BondingCurve } from '@pump-fun/pump-sdk';
import { OnlinePumpAmmSdk, PUMP_AMM_SDK, coinCreatorVaultAtaPda, coinCreatorVaultAuthorityPda, computeFeesBps as poolFeesBps } from '@pump-fun/pump-sdk/swap';
import BN from 'bn.js';
import { budgetInstructions, feeCeilingOf } from '../../adapters/live/payments';
import { parseMint, simulate, type Simulation } from '../../adapters/live/solana';
import type { Logger } from '../../log';
import type { Clock } from '../../ports';
import { HOUR, errMsg } from '../../util';
import { ClaimRefusal, type ClaimResult, type FeeSource, type UnsignedTx } from '../types';
import { accountsOf, afterOf, ataFor, hintFrom, parseTokenAccountFull, priorityFee, readLanded, solDelta, walletHarm } from './chain';

/**
 * Compute units a claim may use: two sweeps, the claim from the curve's vault,
 * and the claim from the pool's vault with the wrapped-SOL account it opens and
 * closes. The pump.fun SDK budgets 200,000 for the same; a claim that needs
 * more fails in its simulation and is not signed.
 */
const CLAIM_UNITS = 200_000;

/** `collect_creator_fee` in the pump program's IDL: no arguments, five accounts. */
const COLLECT_CREATOR_FEE = Buffer.from([20, 22, 86, 123, 198, 28, 219, 132]);
/** The first eight bytes of every PumpSwap pool account. */
const POOL_DISCRIMINATOR = Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]);

/** What reading the coin says when there is no pump.fun bonding curve for it (yet). */
export const NOT_A_PUMP_COIN = 'TOKEN_ADDRESS is not a pump.fun coin: there is no pump.fun bonding curve for it on this chain';

const big = (v: { toString(): string }): bigint => BigInt(v.toString());

export interface PumpFeesOptions {
  conn: Connection;
  /** The coin's mint (`TOKEN_ADDRESS`). */
  mint: string;
  /** The collector wallet: the coin's creator, the dev wallet it was launched from. Null when none is set: what is waiting can still be read. */
  collector: string | null;
  priorityFeeCap: number;
  /** SOL the collector wallet must be left with, in lamports. */
  reserveLamports: bigint;
  clock: Clock;
  log: Logger;
}

/** The coin's PumpSwap pool, once it has graduated: the fields the claim needs, read at fixed places (the layout only ever grew at its end). */
export interface PoolFields {
  address: string;
  /** Who made the pool: pump.fun's pool authority for the coin, for a pool its graduation made. */
  creator: string;
  baseVault: string;
  quoteVault: string;
  isMayhemMode: boolean;
  /** The pool's own creator fee rate, zero when it has none. */
  creatorFeeBps: bigint;
  /** The wallet the pool pays its creator fees to. Usually the curve's creator. */
  coinCreator: string;
  /** Creator fees the pool's trades left in the pool itself, in lamports, until a sweep moves them to the creator's vault. */
  bucket: bigint;
}

/** What the chain says about the coin and who is paid its creator fees, at one slot. */
export interface PumpReading {
  slot: number;
  curve: BondingCurve;
  /** The wallet pump.fun pays the coin's creator fees to. */
  creator: string;
  /** Why the collector wallet may not claim, in one sentence. Null when it may. */
  mayNot: string | null;
  /** True once the coin has graduated to its PumpSwap pool. */
  graduated: boolean;
  pool: PoolFields | null;
  /** SOL in the creator's vault on the curve program, above what the vault keeps for rent. */
  vaultLamports: bigint;
  /** What the vault holds in all, and the least it keeps. */
  vaultBalance: bigint;
  vaultRentFloor: bigint;
  /** Creator fees still on the curve: moved to the vault by a sweep. */
  curveBucket: bigint;
  /** Wrapped SOL in the creator's vault on PumpSwap. Null when that vault has no account yet. */
  ammVaultLamports: bigint | null;
  /** Creator fees still in the pool, when the pool pays them to this creator: moved to the PumpSwap vault by a sweep. */
  poolBucket: bigint;
  /** Everything above: what one claim pays the creator. */
  feeLamports: bigint;
}

export interface PumpClaimReport {
  claimableLamports: bigint;
  gainedLamports: bigint;
  rentLamports: bigint;
  feeCeilingLamports: bigint;
  unitsUsed: number;
  unitLimit: number;
  priorityFee: number;
  bytes: number;
  sweeps: number;
  writable: string[];
  slot: number;
}

/** The pool's fields, or null when the bytes are not a PumpSwap pool. */
export function readPool(address: PublicKey, info: AccountInfo<Buffer> | null): PoolFields | null {
  if (!info || !info.owner.equals(PUMP_AMM_PROGRAM_ID) || info.data.length < 243 || !info.data.subarray(0, 8).equals(POOL_DISCRIMINATOR)) return null;
  const d = info.data;
  const key = (at: number): string => new PublicKey(d.subarray(at, at + 32)).toBase58();
  return {
    address: address.toBase58(),
    creator: key(11),
    baseVault: key(139),
    quoteVault: key(171),
    isMayhemMode: d.length >= 244 && d[243] !== 0,
    creatorFeeBps: d.length >= 269 ? d.readBigUInt64LE(261) : 0n,
    coinCreator: key(211),
    bucket: d.length >= 287 ? d.readBigUInt64LE(279) : 0n,
  };
}

/** The supply pump.fun prices a coin's market value on, unless the coin is in mayhem mode: a billion tokens of six decimals. */
const BILLION_TOKENS = new BN('1000000000000000');

/**
 * The share of every trade pump.fun pays the coin's creator right now, in
 * basis points: what funds the pools. pump.fun sets it by the coin's market
 * value, from its fee table on the chain, one table for the curve and one for
 * the pool after graduation, so it changes as the coin grows.
 */
export async function creatorFeeRateBps(conn: Connection, mintAddress: string): Promise<number> {
  const mint = new PublicKey(mintAddress);
  const poolKey = canonicalPumpPoolPda(mint);
  const [curveInfo, mintInfo, poolInfo] = await conn.getMultipleAccountsInfo([bondingCurvePda(mint), mint, poolKey], 'confirmed');
  if (!curveInfo || !curveInfo.owner.equals(PUMP_PROGRAM_ID)) throw new Error(NOT_A_PUMP_COIN);
  const minted = parseMint(mintInfo?.data);
  if (!minted) throw new Error('TOKEN_ADDRESS is not a token mint');
  const supply = new BN(minted.supply.toString());
  const curve = PUMP_SDK.decodeBondingCurve(curveInfo);
  const pool = readPool(poolKey, poolInfo ?? null);
  if (curve.complete && pool) {
    const amm = new OnlinePumpAmmSdk(conn);
    const [globalConfig, feeConfig, vaults] = await Promise.all([
      amm.fetchGlobalConfigAccount(),
      amm.fetchFeeConfigAccount(),
      conn.getMultipleAccountsInfo([new PublicKey(pool.baseVault), new PublicKey(pool.quoteVault)], 'confirmed'),
    ]);
    const base = parseTokenAccountFull(vaults[0]?.data);
    const quote = parseTokenAccountFull(vaults[1]?.data);
    if (!base || !quote) throw new Error("the coin's pool reserves could not be read");
    const fees = poolFeesBps({
      globalConfig,
      feeConfig,
      creator: new PublicKey(pool.creator),
      baseMintSupply: supply,
      baseMint: mint,
      baseReserve: new BN(base.amount.toString()),
      quoteReserve: new BN(quote.amount.toString()),
      quoteMint: NATIVE_MINT,
      isMayhemMode: pool.isMayhemMode,
      creatorFeeBps: new BN(pool.creatorFeeBps.toString()),
    });
    return fees.creatorFeeBps.toNumber();
  }
  const online = new OnlinePumpSdk(conn);
  const [global, feeConfig] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig()]);
  const fees = computeFeesBps({
    global,
    feeConfig,
    mintSupply: curve.isMayhemMode ? supply : BILLION_TOKENS,
    virtualQuoteReserves: curve.virtualQuoteReserves,
    virtualTokenReserves: curve.virtualTokenReserves,
    quoteMint: curve.quoteMint,
    creatorFeeBps: curve.creatorFeeBps,
  });
  return fees.creatorFeeBps.toNumber();
}

/** The claim from the creator's vault on the curve program. The program pays everything above the vault's rent to the creator; the creator need not sign it. */
export function collectCreatorFeeInstruction(creator: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: PUMP_PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: false, isWritable: true },
      { pubkey: creatorVaultPda(creator), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: getEventAuthorityPda(PUMP_PROGRAM_ID), isSigner: false, isWritable: false },
      { pubkey: PUMP_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: COLLECT_CREATOR_FEE,
  });
}

/**
 * The creator fees of a coin launched on pump.fun, as the place the pools'
 * income comes from.
 *
 * pump.fun pays a share of every trade's fee to the coin's creator: the wallet
 * the coin was launched from. On the bonding curve it collects in a vault of
 * the creator's on the pump program; once the coin graduates, in a second
 * vault on PumpSwap, as wrapped SOL. Newer trades leave it on the curve or in
 * the pool first, as a "bucket", until a sweep moves it into the vault. One
 * claim does all of it: it sweeps what is in the buckets, empties both vaults
 * into the creator wallet, and unwraps the wrapped SOL.
 *
 * Each vault belongs to the creator, not to the coin: a claim also takes what
 * the wallet's other pump.fun coins earned. So the coin is best launched from
 * a wallet that launches nothing else.
 *
 * A claim is proven before it is handed back for signing: it is simulated, and
 * returned only if the simulation succeeded, wrote to no account outside a
 * fixed list worked out here, called no program outside a fixed list, needed
 * no signature but the collector wallet's, and left that wallet with more SOL
 * and nothing less of anything else.
 */
export class PumpFees implements FeeSource {
  private readonly o: PumpFeesOptions;
  private readonly mint: PublicKey;
  private readonly curveAddress: PublicKey;
  private readonly poolAddress: PublicKey;
  private readonly collector: PublicKey | null;
  private readonly rent = new Map<number, bigint>();
  private saidOk = false;
  private lastPoolNote = Number.NEGATIVE_INFINITY;

  constructor(opts: PumpFeesOptions) {
    this.o = opts;
    this.mint = new PublicKey(opts.mint);
    this.curveAddress = bondingCurvePda(this.mint);
    this.poolAddress = canonicalPumpPoolPda(this.mint);
    this.collector = opts.collector ? new PublicKey(opts.collector) : null;
  }

  /** The coin's bonding curve on pump.fun. */
  get curve(): string {
    return this.curveAddress.toBase58();
  }

  /** Where the coin trades once it has graduated: its canonical PumpSwap pool. */
  get pool(): string {
    return this.poolAddress.toBase58();
  }

  private async rentFloor(bytes: number): Promise<bigint> {
    const known = this.rent.get(bytes);
    if (known !== undefined) return known;
    const lamports = BigInt(await this.o.conn.getMinimumBalanceForRentExemption(bytes));
    this.rent.set(bytes, lamports);
    return lamports;
  }

  /** Reads the coin and both vaults at one slot. A coin whose creator fees the keeper cannot claim comes back as one sentence. */
  async read(commitment: Commitment = 'finalized'): Promise<{ problem: string } | PumpReading> {
    const { conn } = this.o;
    const first = await conn.getMultipleAccountsInfoAndContext([this.curveAddress, this.mint, this.poolAddress], commitment);
    const [curveInfo, mintInfo, poolInfo] = first.value;
    if (!curveInfo || !curveInfo.owner.equals(PUMP_PROGRAM_ID)) return { problem: NOT_A_PUMP_COIN };
    if (!mintInfo || !(mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID) || mintInfo.owner.equals(TOKEN_PROGRAM_ID))) return { problem: 'TOKEN_ADDRESS is not a token mint' };
    let curve: BondingCurve;
    try {
      curve = PUMP_SDK.decodeBondingCurve(curveInfo);
    } catch {
      return { problem: "the coin's pump.fun bonding curve could not be read" };
    }
    if (!isLegacyQuoteMint(curve.quoteMint)) return { problem: `the coin is not paired with SOL (it trades against ${curve.quoteMint.toBase58()}), and the keeper claims SOL only` };
    if (curve.isHolderReward) return { problem: 'the coin was made with pump.fun holder rewards: its creator fees are paid to its holders, not to a wallet, so there is nothing to claim' };
    if (curve.isCashbackCoin) return { problem: 'the coin was made with pump.fun cashback: its creator fees go back to the traders, not to a wallet, so there is nothing to claim' };

    const creator = curve.creator;
    const pool = readPool(this.poolAddress, poolInfo ?? null);
    const graduated = curve.complete || pool !== null;
    const vaultKey = creatorVaultPda(creator);
    const ammVaultKey = coinCreatorVaultAtaPda(coinCreatorVaultAuthorityPda(creator), NATIVE_MINT, TOKEN_PROGRAM_ID);
    const second = await conn.getMultipleAccountsInfoAndContext([creator, vaultKey, ammVaultKey], { commitment, minContextSlot: first.context.slot });
    const [creatorInfo, vaultInfo, ammVaultInfo] = second.value;
    // A creator owned by pump.fun's fee program is a fee-sharing setup: its fees are paid out to the shareholders by pump.fun's own instructions.
    if (creatorInfo?.owner.equals(PUMP_FEE_PROGRAM_ID)) {
      return { problem: "the coin's creator fees were moved to pump.fun fee sharing: they are paid out to the shareholders there, and the dev wallet cannot claim them" };
    }

    const vaultBalance = BigInt(vaultInfo?.lamports ?? 0);
    const vaultRentFloor = await this.rentFloor(vaultInfo?.data.length ?? 0);
    const vaultLamports = vaultBalance > vaultRentFloor ? vaultBalance - vaultRentFloor : 0n;
    const ammVault = ammVaultInfo && ammVaultInfo.owner.equals(TOKEN_PROGRAM_ID) ? parseTokenAccountFull(ammVaultInfo.data) : null;
    const ammVaultLamports = ammVault && ammVault.mint === NATIVE_MINT.toBase58() ? ammVault.amount : null;
    const curveBucket = big(curve.creatorFee);
    // The pool's bucket is paid to the pool's own coin creator. When that is someone else, it is not ours to sweep.
    const poolOurs = pool !== null && pool.coinCreator === creator.toBase58();
    const poolBucket = poolOurs ? pool.bucket : 0n;
    if (pool && !poolOurs && pool.bucket > 0n) this.notePool(pool);

    const me = this.collector?.toBase58() ?? null;
    let mayNot: string | null = null;
    if (me === null) mayNot = 'no collector wallet is set (COLLECTOR_PRIVATE_KEY, or COLLECTOR_ADDRESS for a dry run)';
    else if (me !== creator.toBase58()) mayNot = `the collector wallet is not the coin's creator: pump.fun pays its creator fees to ${creator.toBase58()}, the wallet it was launched from`;
    return {
      slot: second.context.slot,
      curve,
      creator: creator.toBase58(),
      mayNot,
      graduated,
      pool,
      vaultLamports,
      vaultBalance,
      vaultRentFloor,
      curveBucket,
      ammVaultLamports,
      poolBucket,
      feeLamports: vaultLamports + curveBucket + (ammVaultLamports ?? 0n) + poolBucket,
    };
  }

  /** The pool paying its creator fees to another wallet is said once an hour; the curve's fees are still claimed. */
  private notePool(pool: PoolFields): void {
    const { clock, log } = this.o;
    if (clock.now() - this.lastPoolNote < HOUR) return;
    this.lastPoolNote = clock.now();
    log.warn("the coin's PumpSwap pool pays its creator fees to another wallet: those are left alone", { pool: pool.address, coinCreator: pool.coinCreator });
  }

  async problem(): Promise<string | null> {
    const r = await this.read('finalized');
    if ('problem' in r || r.mayNot) {
      this.saidOk = false;
      return 'problem' in r ? r.problem : r.mayNot;
    }
    if (!this.saidOk) {
      this.o.log.info("the collector wallet may claim: it is the coin's creator on pump.fun", { curve: this.curve, graduated: r.graduated });
      this.saidOk = true;
    }
    return null;
  }

  async claimableLamports(): Promise<bigint> {
    const r = await this.read('confirmed');
    if ('problem' in r) throw new Error(r.problem);
    return r.feeLamports;
  }

  async buildClaim(): Promise<UnsignedTx> {
    const { tx, lastValidHeight } = await this.prepare();
    return { tx, lastValidHeight };
  }

  /** Builds and simulates the claim and returns what the simulation showed. Signs nothing. */
  async rehearse(): Promise<PumpClaimReport> {
    return (await this.prepare()).report;
  }

  private async prepare(): Promise<UnsignedTx & { report: PumpClaimReport }> {
    const { conn, log } = this.o;
    const collector = this.collector;
    const r = await this.read('confirmed');
    if ('problem' in r) throw new ClaimRefusal(r.problem);
    if (!collector || r.mayNot) throw new ClaimRefusal(r.mayNot ?? 'the collector wallet may not claim');
    if (r.feeLamports <= 0n) throw new ClaimRefusal('no creator fees are waiting');
    const me = collector.toBase58();

    const ammAuthority = coinCreatorVaultAuthorityPda(collector);
    const ammVault = coinCreatorVaultAtaPda(ammAuthority, NATIVE_MINT, TOKEN_PROGRAM_ID);
    const myWsol = ataFor(collector, NATIVE_MINT, TOKEN_PROGRAM_ID);
    const vault = creatorVaultPda(collector);

    let instructions: TransactionInstruction[];
    let sweeps = 0;
    try {
      const swept: TransactionInstruction[] = [];
      if (r.curveBucket > 0n) {
        swept.push(await PUMP_SDK.sweepCreatorFeeInstruction({ payer: collector, mint: this.mint, creator: collector, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID }));
      }
      if (r.poolBucket > 0n) {
        swept.push(await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: collector, mint: this.mint, coinCreator: collector, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID }));
      }
      sweeps = swept.length;
      // The pool's vault is claimed only when it holds something, or a sweep fills it: opening it empty would cost its rent for nothing.
      const ammLeg =
        r.ammVaultLamports !== null || r.poolBucket > 0n
          ? await PUMP_AMM_SDK.collectCoinCreatorFee(
              {
                coinCreator: collector,
                quoteMint: NATIVE_MINT,
                quoteTokenProgram: TOKEN_PROGRAM_ID,
                coinCreatorVaultAuthority: ammAuthority,
                coinCreatorVaultAta: ammVault,
                coinCreatorTokenAccount: myWsol,
                coinCreatorVaultAtaAccountInfo: await conn.getAccountInfo(ammVault, 'confirmed'),
                coinCreatorTokenAccountInfo: await conn.getAccountInfo(myWsol, 'confirmed'),
              },
              collector,
            )
          : [];
      instructions = [...swept, collectCreatorFeeInstruction(collector), ...ammLeg].filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId));
    } catch (e) {
      throw new ClaimRefusal(`the claim could not be built: ${errMsg(e)}`);
    }

    const [blockhash, fee] = await Promise.all([conn.getLatestBlockhash('finalized'), priorityFee(conn, this.o.priorityFeeCap)]);
    const message = new TransactionMessage({
      payerKey: collector,
      recentBlockhash: blockhash.blockhash,
      instructions: [...budgetInstructions(CLAIM_UNITS, fee), ...instructions],
    }).compileToV0Message([]);
    const accounts = accountsOf(message, []);
    if (!accounts) throw new ClaimRefusal('the claim names an account that could not be resolved');
    if (message.header.numRequiredSignatures !== 1 || accounts.addresses[0] !== me) throw new ClaimRefusal('the claim asks for a signature other than the collector wallet');

    // The fixed list, worked out here and not taken from the SDK: nothing else may be written to, and no other program may be called.
    const pool = r.pool;
    const pinned = new Set([
      me,
      myWsol.toBase58(),
      vault.toBase58(),
      ataFor(vault, NATIVE_MINT, TOKEN_PROGRAM_ID).toBase58(),
      this.curveAddress.toBase58(),
      ataFor(this.curveAddress, NATIVE_MINT, TOKEN_PROGRAM_ID).toBase58(),
      ammVault.toBase58(),
      ...(pool ? [pool.address, pool.quoteVault, ataFor(this.poolAddress, NATIVE_MINT, TOKEN_PROGRAM_ID).toBase58()] : []),
    ]);
    const stray = accounts.writable.find((a) => !pinned.has(a));
    if (stray) throw new ClaimRefusal(`the claim would write to an account that is not part of a claim (${stray})`);
    const programs = new Set([ComputeBudgetProgram.programId, SystemProgram.programId, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, PUMP_PROGRAM_ID, PUMP_AMM_PROGRAM_ID].map((p) => p.toBase58()));
    for (const ix of message.compiledInstructions) {
      const program = accounts.addresses[ix.programIdIndex];
      if (!program || !programs.has(program)) throw new ClaimRefusal(`the claim calls a program that is not part of a claim (${program ?? 'unknown'})`);
    }

    const tx = new VersionedTransaction(message);
    let sim: Simulation;
    try {
      sim = await simulate(conn, tx, { sigVerify: false, replaceRecentBlockhash: false, minContextSlot: r.slot, accounts: accounts.writable });
    } catch (e) {
      throw new ClaimRefusal(`the simulation could not be run: ${errMsg(e)}`);
    }
    if (sim.err === 'InvalidAccountForFee' || sim.err === 'AccountNotFound' || sim.err === 'InsufficientFundsForFee') {
      throw new ClaimRefusal('the collector wallet has no SOL to pay the network fee for the claim: send it a little SOL');
    }
    if (sim.err) throw new ClaimRefusal(`the simulation failed: ${JSON.stringify(sim.err)}${hintFrom(sim.logs)}`);
    const bal = sim.balances && sim.balances.pre.length === accounts.addresses.length ? sim.balances : null;
    if (!bal) throw new ClaimRefusal('the node did not report balances before and after, so the claim cannot be proven');

    const feeCeiling = feeCeilingOf(CLAIM_UNITS, fee);
    const gained = solDelta(bal, accounts.addresses, me);
    // What the claim may keep back from the wallet: a sweep tops an empty vault up to its rent, and the pool's sweep may open the PumpSwap vault.
    let rent = 0n;
    if (r.curveBucket > 0n && r.vaultBalance < r.vaultRentFloor) rent += r.vaultRentFloor - r.vaultBalance;
    if (r.poolBucket > 0n && r.ammVaultLamports === null) rent += await this.rentFloor(165);
    if (gained + rent + feeCeiling < r.feeLamports) {
      throw new ClaimRefusal(`the simulation paid the collector wallet ${gained} lamports where ${r.feeLamports} were waiting`);
    }
    const after = afterOf(sim, accounts.writable);
    // The wrapped-SOL account the pool's vault is paid through must be gone again, with everything it held in the wallet.
    const leftover = after.get(myWsol.toBase58());
    if (leftover && leftover.lamports > 0n) throw new ClaimRefusal('the claim leaves SOL behind in the account it was paid through');
    const harm = walletHarm({
      wallet: me,
      what: 'the collector wallet',
      accounts,
      bal,
      after,
      may: new Map<string, { min: bigint; max: bigint } | { closes: true }>([[myWsol.toBase58(), { closes: true }]]),
    });
    if (harm) throw new ClaimRefusal(harm);
    const left = after.get(me)?.lamports ?? 0n;
    if (left < this.o.reserveLamports) throw new ClaimRefusal('the claim would leave the collector wallet with less SOL than its reserve');

    const report: PumpClaimReport = {
      claimableLamports: r.feeLamports,
      gainedLamports: gained,
      rentLamports: rent,
      feeCeilingLamports: feeCeiling,
      unitsUsed: sim.unitsConsumed,
      unitLimit: CLAIM_UNITS,
      priorityFee: fee,
      bytes: tx.serialize().length,
      sweeps,
      writable: accounts.writable,
      slot: sim.slot,
    };
    log.info('claim of the creator fees built and simulated', { waitingSol: Number(r.feeLamports) / 1e9, gainsSol: Number(gained) / 1e9, sweeps, units: sim.unitsConsumed, priorityFee: fee });
    return { tx, lastValidHeight: blockhash.lastValidBlockHeight, report };
  }

  /** What a claim paid, from the finalized transaction's own record of the collector wallet's SOL, with the fee it paid added back. */
  async claimed(sig: string): Promise<ClaimResult | null> {
    const landed = await readLanded(this.o.conn, sig);
    if (!landed) return null;
    if (landed.payer !== this.collector?.toBase58()) throw new Error(`transaction ${sig} was not paid for by the collector wallet`);
    const paid = landed.payerDelta + landed.feeLamports;
    return { ok: landed.ok, lamports: landed.ok && paid > 0n ? paid : 0n, feeLamports: landed.feeLamports };
  }
}
