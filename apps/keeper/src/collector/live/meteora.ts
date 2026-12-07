import { CP_AMM_PROGRAM_ID, CollectFeeMode, CpAmm, PositionDelegatePermission, derivePositionNftAccount, getTokenProgram, getUnClaimLpFee, type PoolState, type PositionState } from '@meteora-ag/cp-amm-sdk';
import { ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction, type Commitment, type Connection } from '@solana/web3.js';
import { budgetInstructions, feeCeilingOf } from '../../adapters/live/payments';
import { simulate, type Simulation } from '../../adapters/live/solana';
import type { Logger } from '../../log';
import type { Clock } from '../../ports';
import { HOUR, errMsg } from '../../util';
import { ClaimRefusal, type ClaimResult, type FeeSource, type UnsignedTx } from '../types';
import { MAX_ACCOUNT_RENT, accountsOf, afterOf, ataFor, hintFrom, parseTokenAccountFull, priorityFee, readLanded, solDelta, walletHarm } from './chain';

/**
 * Compute units a claim may use. Measured on mainnet by simulation: 39,575 for
 * the position's holder with one of its two token accounts still to open,
 * 43,038 for a delegate. Opening both accounts adds about 25,000.
 */
const CLAIM_UNITS = 150_000;
/** The base fee the token's pool is meant to have: 3%. Another figure is the owner's to change, and is only reported. */
const EXPECTED_FEE_BPS = 300;
/** The fee as the program stores it is a numerator over this. */
const FEE_DENOMINATOR = 1_000_000_000n;
/** The two rights a position's owner can give a second key over its fees, as bits of the position's `delegatePermission`. */
const MAY_CLAIM = 1 << PositionDelegatePermission.ClaimPositionFee;
const MAY_CLAIM_TO_OWNER = 1 << PositionDelegatePermission.ClaimPositionFeeToOwner;

export interface MeteoraFeesOptions {
  conn: Connection;
  /** The token's mint (`TOKEN_ADDRESS`). */
  mint: string;
  /** The DAMM v2 pool the token trades in (`POOL_ADDRESS`). */
  pool: string;
  /** The liquidity position whose fees are claimed (`POSITION_ADDRESS`). */
  position: string;
  /** The collector wallet. Null when none is set: the fees waiting can still be read, and nothing can be claimed. */
  collector: string | null;
  /** The most the priority fee may be, in micro-lamports per compute unit (the keeper's one cap). */
  priorityFeeCap: number;
  /** SOL the collector wallet must be left with, in lamports. */
  reserveLamports: bigint;
  clock: Clock;
  log: Logger;
}

/** How the collector wallet comes to be allowed to claim. */
export type ClaimRole = 'holder' | 'delegate';

/** What the chain says about the pool, the position and who may claim, at one slot. */
export interface PoolReading {
  slot: number;
  pool: PoolState;
  position: PositionState;
  /** The token account that holds the position's NFT. Whoever owns it owns the position. */
  nftAccount: PublicKey;
  /** The wallet that holds the position. */
  holder: string;
  /** How the collector wallet may claim, or null when it may not. */
  role: ClaimRole | null;
  /** Why the collector wallet may not claim, in one sentence. Null when it may. */
  mayNot: string | null;
  /** The pool's starting base fee in basis points, or null when it could not be read. */
  baseFeeBps: number | null;
  /** Fees waiting for the position, in each token's smallest unit. */
  feeTokenA: bigint;
  feeLamports: bigint;
}

/** What a claim, built and simulated, came to. For the log and the smoke check. */
export interface ClaimReport {
  role: ClaimRole;
  claimableLamports: bigint;
  /** What the simulation added to the collector wallet's SOL. */
  gainedLamports: bigint;
  /** Rent of a token account the claim opens for the wallet, if any. */
  rentLamports: bigint;
  feeCeilingLamports: bigint;
  unitsUsed: number;
  unitLimit: number;
  priorityFee: number;
  bytes: number;
  /** Every account the claim may write to. */
  writable: string[];
  slot: number;
}

/**
 * The token's own pool on Meteora (DAMM v2), as the place the fees come from.
 *
 * The pool takes its 3% fee in SOL, on buys and on sells, and keeps the
 * position's share until the position's holder, or a key the holder has given
 * the right to, claims it. This reads what is waiting, says whether the
 * collector wallet may claim and why not, and builds the claim.
 *
 * A claim is proven before it is handed back for signing, to the standard the
 * payout wallet's builder sets: it is simulated, and returned only if the
 * simulation succeeded, wrote to no account outside a fixed list, and left
 * the collector wallet with more SOL and nothing less of anything else.
 */
export class MeteoraFees implements FeeSource {
  private readonly o: MeteoraFeesOptions;
  private readonly amm: CpAmm;
  private readonly mint: PublicKey;
  private readonly pool: PublicKey;
  private readonly position: PublicKey;
  private readonly collector: PublicKey | null;
  /** Never changes for a position, so it is worked out once. */
  private nftAccount: PublicKey | null = null;
  private lastRole: ClaimRole | null | undefined = undefined;
  private lastFeeWarn = Number.NEGATIVE_INFINITY;
  private lastTokenANote = Number.NEGATIVE_INFINITY;

  constructor(opts: MeteoraFeesOptions) {
    this.o = opts;
    this.amm = new CpAmm(opts.conn);
    this.mint = new PublicKey(opts.mint);
    this.pool = new PublicKey(opts.pool);
    this.position = new PublicKey(opts.position);
    this.collector = opts.collector ? new PublicKey(opts.collector) : null;
  }

  /* -------------------------------- reading -------------------------------- */

  /** An account's bytes as the program's own layout reads them. Null when they are not that kind of account. */
  private decode<T>(name: 'pool' | 'position', data: Buffer): T | null {
    try {
      return this.amm._program.coder.accounts.decode(name, data) as T;
    } catch {
      return null;
    }
  }

  /**
   * Reads the pool, the position and the position's NFT account in one
   * request. A pool or a position that is not what the settings say comes back
   * as one sentence; otherwise the reading, which says who may claim. The fees
   * waiting are a fact about the position whoever may claim them.
   */
  async read(commitment: Commitment = 'finalized'): Promise<{ problem: string } | PoolReading> {
    const { conn } = this.o;
    const me = this.collector?.toBase58() ?? null;
    if (!this.nftAccount) {
      // The NFT's account is derived from the position's own bytes, so the position is read once on its own.
      const info = await conn.getAccountInfo(this.position, commitment);
      if (!info) return { problem: 'POSITION_ADDRESS is not an account on this chain' };
      if (!info.owner.equals(CP_AMM_PROGRAM_ID)) return { problem: 'POSITION_ADDRESS is not a Meteora DAMM v2 position' };
      const position = this.decode<PositionState>('position', info.data);
      if (!position) return { problem: 'POSITION_ADDRESS is not a Meteora DAMM v2 position' };
      this.nftAccount = derivePositionNftAccount(position.nftMint);
    }
    const nftAccount = this.nftAccount;
    const res = await conn.getMultipleAccountsInfoAndContext([this.pool, this.position, nftAccount], commitment);
    const [poolInfo, positionInfo, nftInfo] = res.value;

    if (!poolInfo) return { problem: 'POOL_ADDRESS is not an account on this chain' };
    if (!poolInfo.owner.equals(CP_AMM_PROGRAM_ID)) return { problem: 'POOL_ADDRESS is not a Meteora DAMM v2 pool (another program owns it)' };
    const pool = this.decode<PoolState>('pool', poolInfo.data);
    if (!pool) return { problem: 'POOL_ADDRESS is not a Meteora DAMM v2 pool' };
    if (!pool.tokenAMint.equals(this.mint)) return { problem: `the pool's first token is ${pool.tokenAMint.toBase58()}, not TOKEN_ADDRESS` };
    if (!pool.tokenBMint.equals(NATIVE_MINT)) return { problem: `the pool is not paired with SOL (its second token is ${pool.tokenBMint.toBase58()})` };
    if (pool.collectFeeMode !== CollectFeeMode.OnlyB) return { problem: `the pool does not take its fee in SOL only (its collect fee mode is ${pool.collectFeeMode}, not 1)` };
    if (pool.tokenBFlag !== 0) return { problem: "the pool's SOL side is not plain wrapped SOL" };

    if (!positionInfo || !positionInfo.owner.equals(CP_AMM_PROGRAM_ID)) return { problem: 'POSITION_ADDRESS is not a Meteora DAMM v2 position' };
    const position = this.decode<PositionState>('position', positionInfo.data);
    if (!position) return { problem: 'POSITION_ADDRESS is not a Meteora DAMM v2 position' };
    if (!position.pool.equals(this.pool)) return { problem: `the position belongs to another pool (${position.pool.toBase58()})` };

    const nft = nftInfo && nftInfo.owner.equals(TOKEN_2022_PROGRAM_ID) ? parseTokenAccountFull(nftInfo.data) : null;
    if (!nft || nft.mint !== position.nftMint.toBase58() || nft.amount !== 1n) return { problem: "the position's NFT account could not be read, so nobody can be shown to own the position" };

    const permission = Number(position.delegatePermission ?? 0);
    let role: ClaimRole | null = null;
    let problem: string | null = null;
    if (me === null) problem = 'no collector wallet is set (COLLECTOR_ADDRESS)';
    else if (nft.owner === me) role = 'holder';
    else if (nft.delegate === me && (permission & MAY_CLAIM) !== 0) role = 'delegate';
    else if (nft.delegate === me && (permission & MAY_CLAIM_TO_OWNER) !== 0) {
      problem = `the collector wallet may only claim into the accounts of the position's owner (${nft.owner}): the owner must give it the ClaimPositionFee permission, not ClaimPositionFeeToOwner`;
    } else if (nft.delegate === me) {
      problem = `the collector wallet is named as the position's delegate but was not given the right to claim its fees: the owner (${nft.owner}) must give it the ClaimPositionFee permission`;
    } else {
      problem = `the collector wallet may not claim this position's fees: the position belongs to ${nft.owner}, which has not given the collector wallet the right to claim`;
    }

    const fee = getUnClaimLpFee(pool, position);
    return {
      slot: res.context.slot,
      pool,
      position,
      nftAccount,
      holder: nft.owner,
      role,
      mayNot: role ? null : (problem ?? 'the collector wallet may not claim'),
      baseFeeBps: baseFeeBps(pool),
      feeTokenA: BigInt(fee.feeTokenA.toString()),
      feeLamports: BigInt(fee.feeTokenB.toString()),
    };
  }

  async problem(): Promise<string | null> {
    const r = await this.read('finalized');
    if ('problem' in r || !r.role) {
      this.lastRole = null;
      return 'problem' in r ? r.problem : r.mayNot;
    }
    const { log, clock } = this.o;
    if (r.role !== this.lastRole) {
      log.info(r.role === 'holder' ? 'the collector wallet may claim: it holds the position' : "the collector wallet may claim: the position's owner gave it the right to", {
        position: this.position.toBase58(),
        owner: r.holder,
      });
      this.lastRole = r.role;
    }
    // The owner's setting to change, so it is said and not enforced.
    if (r.baseFeeBps !== EXPECTED_FEE_BPS && clock.now() - this.lastFeeWarn >= HOUR) {
      this.lastFeeWarn = clock.now();
      log.warn("the pool's base fee is not the 3% Mayday is built around", { baseFeeBps: r.baseFeeBps ?? 'unreadable', expected: EXPECTED_FEE_BPS });
    }
    return null;
  }

  async claimableLamports(): Promise<bigint> {
    const r = await this.read('confirmed');
    if ('problem' in r) throw new Error(r.problem);
    this.noteTokenA(r.feeTokenA);
    return r.feeLamports;
  }

  /** The pool takes its fee in SOL only, so this should never be anything. If it is, it is said and left where it is. */
  private noteTokenA(feeTokenA: bigint): void {
    const { log, clock } = this.o;
    if (feeTokenA === 0n || clock.now() - this.lastTokenANote < HOUR) return;
    this.lastTokenANote = clock.now();
    log.warn('the position has fees waiting in the token itself: the collector moves SOL only and leaves them', { smallestUnits: feeTokenA.toString() });
  }

  /* -------------------------------- the claim ------------------------------- */

  async buildClaim(): Promise<UnsignedTx> {
    const { tx, lastValidHeight } = await this.prepare();
    return { tx, lastValidHeight };
  }

  /** Builds and simulates the claim and returns what the simulation showed. Signs nothing. */
  async rehearse(): Promise<ClaimReport> {
    return (await this.prepare()).report;
  }

  private async prepare(): Promise<UnsignedTx & { report: ClaimReport }> {
    const { conn, log } = this.o;
    const collector = this.collector;
    const r = await this.read('confirmed');
    if ('problem' in r) throw new ClaimRefusal(r.problem);
    if (!collector || !r.role) throw new ClaimRefusal(r.mayNot ?? 'the collector wallet may not claim');
    const me = collector.toBase58();
    this.noteTokenA(r.feeTokenA);

    const tokenAProgram = getTokenProgram(r.pool.tokenAFlag);
    const tokenBProgram = getTokenProgram(r.pool.tokenBFlag);
    const myTokenA = ataFor(collector, r.pool.tokenAMint, tokenAProgram);
    const myWsol = ataFor(collector, NATIVE_MINT, tokenBProgram);

    // The claim pays into the claimer's own two token accounts and then closes the wrapped-SOL one into the
    // wallet, which is how wrapped SOL becomes SOL. Whoever claims, holder or delegate, is named as `owner`:
    // it is the signer, and the accounts paid are its own.
    const claim = await this.amm.claimPositionFee2({
      owner: collector,
      receiver: collector,
      feePayer: collector,
      pool: this.pool,
      position: this.position,
      positionNftAccount: r.nftAccount,
      tokenAMint: r.pool.tokenAMint,
      tokenBMint: r.pool.tokenBMint,
      tokenAVault: r.pool.tokenAVault,
      tokenBVault: r.pool.tokenBVault,
      tokenAProgram,
      tokenBProgram,
    });

    const [blockhash, fee] = await Promise.all([conn.getLatestBlockhash('finalized'), priorityFee(conn, this.o.priorityFeeCap)]);
    const message = new TransactionMessage({
      payerKey: collector,
      recentBlockhash: blockhash.blockhash,
      instructions: [...budgetInstructions(CLAIM_UNITS, fee), ...claim.instructions],
    }).compileToV0Message([]);
    const accounts = accountsOf(message, []);
    if (!accounts) throw new ClaimRefusal('the claim names an account that could not be resolved');
    if (message.header.numRequiredSignatures !== 1 || accounts.addresses[0] !== me) throw new ClaimRefusal('the claim asks for a signature other than the collector wallet');

    // The fixed list: nothing else may be written to, and no other program may be called.
    const pinned = new Set([me, myTokenA.toBase58(), myWsol.toBase58(), this.pool.toBase58(), this.position.toBase58(), r.nftAccount.toBase58(), r.pool.tokenAVault.toBase58(), r.pool.tokenBVault.toBase58()]);
    const stray = accounts.writable.find((a) => !pinned.has(a));
    if (stray) throw new ClaimRefusal(`the claim would write to an account that is not part of a claim (${stray})`);
    const programs = new Set([ComputeBudgetProgram.programId.toBase58(), ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), CP_AMM_PROGRAM_ID.toBase58(), tokenAProgram.toBase58(), tokenBProgram.toBase58()]);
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
    if (sim.err) throw new ClaimRefusal(`the simulation failed: ${JSON.stringify(sim.err)}${hintFrom(sim.logs)}`);
    const bal = sim.balances && sim.balances.pre.length === accounts.addresses.length ? sim.balances : null;
    if (!bal) throw new ClaimRefusal('the node did not report balances before and after, so the claim cannot be proven');

    const feeCeiling = feeCeilingOf(CLAIM_UNITS, fee);
    const gained = solDelta(bal, accounts.addresses, me);
    // Opening the wallet's account for the token costs its rent, which stays in that account.
    const rent = solDelta(bal, accounts.addresses, myTokenA.toBase58());
    if (rent < 0n || rent > MAX_ACCOUNT_RENT) throw new ClaimRefusal(`the claim moves ${rent} lamports through the wallet's token account, which is not rent`);
    if (gained + rent + feeCeiling < r.feeLamports) {
      throw new ClaimRefusal(`the simulation paid the collector wallet ${gained} lamports where ${r.feeLamports} were waiting`);
    }
    const after = afterOf(sim, accounts.writable);
    const harm = walletHarm({
      wallet: me,
      what: 'the collector wallet',
      accounts,
      bal,
      after,
      // The token itself may only ever arrive; the wrapped-SOL account is opened, paid into and closed.
      may: new Map<string, { min: bigint; max: bigint } | { closes: true }>([
        [myTokenA.toBase58(), { min: 0n, max: 1n << 64n }],
        [myWsol.toBase58(), { closes: true }],
      ]),
    });
    if (harm) throw new ClaimRefusal(harm);
    const left = after.get(me)?.lamports ?? 0n;
    if (left < this.o.reserveLamports) throw new ClaimRefusal('the claim would leave the collector wallet with less SOL than its reserve');

    const report: ClaimReport = {
      role: r.role,
      claimableLamports: r.feeLamports,
      gainedLamports: gained,
      rentLamports: rent,
      feeCeilingLamports: feeCeiling,
      unitsUsed: sim.unitsConsumed,
      unitLimit: CLAIM_UNITS,
      priorityFee: fee,
      bytes: tx.serialize().length,
      writable: accounts.writable,
      slot: sim.slot,
    };
    log.info('claim built and simulated', { as: r.role, waitingSol: Number(r.feeLamports) / 1e9, gainsSol: Number(gained) / 1e9, units: sim.unitsConsumed, priorityFee: fee });
    return { tx, lastValidHeight: blockhash.lastValidBlockHeight, report };
  }

  /**
   * What a claim paid, from the finalized transaction's own record of the
   * collector wallet's SOL before and after, with the fee it paid added back.
   * Not from the instruction, and not from an estimate made beforehand.
   */
  async claimed(sig: string): Promise<ClaimResult | null> {
    const landed = await readLanded(this.o.conn, sig);
    if (!landed) return null;
    if (landed.payer !== this.collector?.toBase58()) throw new Error(`transaction ${sig} was not paid for by the collector wallet`);
    const paid = landed.payerDelta + landed.feeLamports;
    return { ok: landed.ok, lamports: landed.ok && paid > 0n ? paid : 0n, feeLamports: landed.feeLamports };
  }
}

/**
 * The pool's starting base fee, in basis points. The program keeps the fee
 * schedule in 32 bytes whose first eight are the starting fee as a numerator
 * over a billion: 30,000,000 is 3%.
 */
function baseFeeBps(pool: PoolState): number | null {
  try {
    const data = Buffer.from((pool.poolFees.baseFee as unknown as { baseFeeInfo: { data: number[] } }).baseFeeInfo.data);
    if (data.length < 8) return null;
    return Number((data.readBigUInt64LE(0) * 10_000n * 100n) / FEE_DENOMINATOR) / 100;
  } catch {
    return null;
  }
}
