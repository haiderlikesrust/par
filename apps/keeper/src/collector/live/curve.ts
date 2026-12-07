import { CollectFeeMode, DAMM_V2_MIGRATION_FEE_ADDRESS, DYNAMIC_BONDING_CURVE_PROGRAM_ID, DynamicBondingCurveClient, deriveDammV2PoolAddress, type PoolConfig, type VirtualPool } from '@meteora-ag/dynamic-bonding-curve-sdk';
import { CpAmm } from '@meteora-ag/cp-amm-sdk';
import { ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type Commitment, type Connection } from '@solana/web3.js';
import BN from 'bn.js';
import { budgetInstructions, feeCeilingOf } from '../../adapters/live/payments';
import { simulate, type Simulation } from '../../adapters/live/solana';
import type { Logger } from '../../log';
import type { Clock } from '../../ports';
import { HOUR, errMsg } from '../../util';
import { ClaimRefusal, type ClaimResult, type FeeSource, type UnsignedTx } from '../types';
import { MAX_ACCOUNT_RENT, accountsOf, afterOf, ataFor, hintFrom, priorityFee, readLanded, solDelta, walletHarm } from './chain';
import type { MeteoraFees } from './meteora';

/**
 * Compute units a claim from the curve may use. Measured on mainnet by
 * simulation: 16,901, on a live curve and on a graduated one alike. The room
 * above that is for a claim that also has to open the wallet's token account.
 */
const CLAIM_UNITS = 60_000;
/** Where each account sits in the curve program's `claim_trading_fee` instruction. */
const IX = { config: 1, pool: 2, tokenA: 3, tokenB: 4, baseVault: 5, quoteVault: 6, feeClaimer: 9 } as const;

/** What reading a curve says when no account is at its address (yet). */
export const CURVE_NOT_FOUND = 'CURVE_ADDRESS is not an account on this chain';

type CurveState = VirtualPool['poolState'];
const big = (v: { toString(): string }): bigint => BigInt(v.toString());

export interface CurveFeesOptions {
  conn: Connection;
  /** The token's mint (`TOKEN_ADDRESS`). */
  mint: string;
  /** The token's bonding curve (`CURVE_ADDRESS`). */
  curve: string;
  /** The collector wallet. Null when none is set: the fees waiting can still be read, and nothing can be claimed. */
  collector: string | null;
  priorityFeeCap: number;
  /** SOL the collector wallet must be left with, in lamports. */
  reserveLamports: bigint;
  clock: Clock;
  log: Logger;
}

/** What the chain says about the curve and who may claim its fees, at one slot. */
export interface CurveReading {
  slot: number;
  state: CurveState;
  config: PoolConfig;
  /** The wallet the curve's settings name as the one that claims its fees. */
  claimer: string;
  /** Why the collector wallet may not claim, in one sentence. Null when it may. */
  mayNot: string | null;
  /** True once the token has moved to its DAMM v2 pool. */
  graduated: boolean;
  /** Fees waiting on the curve for the claimer: in the token itself (never, with these settings) and in SOL. */
  feeToken: bigint;
  feeLamports: bigint;
}

export interface CurveClaimReport {
  claimableLamports: bigint;
  gainedLamports: bigint;
  rentLamports: bigint;
  feeCeilingLamports: bigint;
  unitsUsed: number;
  unitLimit: number;
  priorityFee: number;
  bytes: number;
  writable: string[];
  slot: number;
}

/**
 * The token's bonding curve on Meteora (the Dynamic Bonding Curve program), as
 * the place the fees come from until the token graduates.
 *
 * The curve takes its fee in SOL on every buy and sell and keeps the share of
 * the wallet its settings name (the "fee claimer") until that wallet claims.
 * This reads what is waiting, says whether the collector wallet is that wallet,
 * and builds the claim.
 *
 * A claim is proven before it is handed back for signing, to the standard the
 * pool's claim is held to: it is simulated, and returned only if the simulation
 * succeeded, wrote to no account outside a fixed list, called no program
 * outside a fixed list, and left the collector wallet with more SOL and nothing
 * less of anything else.
 */
export class CurveFees implements FeeSource {
  private readonly o: CurveFeesOptions;
  private readonly client: DynamicBondingCurveClient;
  private readonly mint: PublicKey;
  private readonly curve: PublicKey;
  private readonly collector: PublicKey | null;
  /** A curve's settings never change, so they are read once. */
  private config: { address: string; state: PoolConfig } | null = null;
  private saidOk = false;
  private lastTokenNote = Number.NEGATIVE_INFINITY;

  constructor(opts: CurveFeesOptions) {
    this.o = opts;
    this.client = new DynamicBondingCurveClient(opts.conn, 'confirmed');
    this.mint = new PublicKey(opts.mint);
    this.curve = new PublicKey(opts.curve);
    this.collector = opts.collector ? new PublicKey(opts.collector) : null;
  }

  private decode<T>(name: 'virtualPool' | 'poolConfig', data: Buffer): T | null {
    try {
      return this.client.program.coder.accounts.decode(name, data) as T;
    } catch {
      return null;
    }
  }

  /** Reads the curve, and its settings the first time. A curve that is not what the settings say comes back as one sentence. */
  async read(commitment: Commitment = 'finalized'): Promise<{ problem: string } | CurveReading> {
    const { conn } = this.o;
    const res = await conn.getMultipleAccountsInfoAndContext([this.curve], commitment);
    const info = res.value[0];
    if (!info) return { problem: CURVE_NOT_FOUND };
    if (!info.owner.equals(DYNAMIC_BONDING_CURVE_PROGRAM_ID)) return { problem: 'CURVE_ADDRESS is not a Meteora bonding curve (another program owns it)' };
    const state = this.decode<VirtualPool>('virtualPool', info.data)?.poolState ?? null;
    if (!state) return { problem: 'CURVE_ADDRESS is not a Meteora bonding curve' };
    if (!state.baseMint.equals(this.mint)) return { problem: `the curve is for another token (${state.baseMint.toBase58()}), not TOKEN_ADDRESS` };

    const configAddress = state.config.toBase58();
    if (!this.config || this.config.address !== configAddress) {
      const cinfo = await conn.getAccountInfo(state.config, commitment);
      const config = cinfo && cinfo.owner.equals(DYNAMIC_BONDING_CURVE_PROGRAM_ID) ? this.decode<PoolConfig>('poolConfig', cinfo.data) : null;
      if (!config) return { problem: "the curve's settings account could not be read" };
      this.config = { address: configAddress, state: config };
    }
    const config = this.config.state;
    if (!config.quoteMint.equals(NATIVE_MINT)) return { problem: `the curve is not paired with SOL (its other token is ${config.quoteMint.toBase58()})` };
    if (config.quoteTokenFlag !== 0) return { problem: "the curve's SOL side is not plain wrapped SOL" };
    if (config.tokenType !== 0) return { problem: 'the token is not a plain SPL token: Token-2022 tokens are not supported' };
    if (config.collectFeeMode !== CollectFeeMode.QuoteToken) return { problem: `the curve does not take its fee in SOL only (its collect fee mode is ${config.collectFeeMode}, not 0)` };

    const claimer = config.feeClaimer.toBase58();
    const me = this.collector?.toBase58() ?? null;
    let mayNot: string | null = null;
    if (me === null) mayNot = 'no collector wallet is set (COLLECTOR_ADDRESS)';
    else if (me !== claimer) mayNot = `the collector wallet may not claim the curve's fees: its settings name ${claimer} as the wallet that claims them`;
    return {
      slot: res.context.slot,
      state,
      config,
      claimer,
      mayNot,
      graduated: Number(state.isMigrated) === 1,
      feeToken: big(state.partnerBaseFee),
      feeLamports: big(state.partnerQuoteFee),
    };
  }

  async problem(): Promise<string | null> {
    const r = await this.read('finalized');
    if ('problem' in r || r.mayNot) {
      this.saidOk = false;
      return 'problem' in r ? r.problem : r.mayNot;
    }
    if (!this.saidOk) {
      this.o.log.info("the collector wallet may claim: the curve's settings name it as the fee claimer", { curve: this.curve.toBase58() });
      this.saidOk = true;
    }
    return null;
  }

  async claimableLamports(): Promise<bigint> {
    const r = await this.read('confirmed');
    if ('problem' in r) throw new Error(r.problem);
    this.noteToken(r.feeToken);
    return r.feeLamports;
  }

  /** The curve takes its fee in SOL only, so this should never be anything. If it is, it is said and left where it is. */
  private noteToken(feeToken: bigint): void {
    const { log, clock } = this.o;
    if (feeToken === 0n || clock.now() - this.lastTokenNote < HOUR) return;
    this.lastTokenNote = clock.now();
    log.warn('the curve has fees waiting in the token itself: the collector moves SOL only and leaves them', { smallestUnits: feeToken.toString() });
  }

  async buildClaim(): Promise<UnsignedTx> {
    const { tx, lastValidHeight } = await this.prepare();
    return { tx, lastValidHeight };
  }

  /** Builds and simulates the claim and returns what the simulation showed. Signs nothing. */
  async rehearse(): Promise<CurveClaimReport> {
    return (await this.prepare()).report;
  }

  private async prepare(): Promise<UnsignedTx & { report: CurveClaimReport }> {
    const { conn, log } = this.o;
    const collector = this.collector;
    const r = await this.read('confirmed');
    if ('problem' in r) throw new ClaimRefusal(r.problem);
    if (!collector || r.mayNot) throw new ClaimRefusal(r.mayNot ?? 'the collector wallet may not claim');
    if (r.feeLamports <= 0n) throw new ClaimRefusal('no fees are waiting on the curve');
    const me = collector.toBase58();
    this.noteToken(r.feeToken);

    // SOL only, and exactly what was read: the token side is asked for nothing.
    let built;
    try {
      built = await this.client.partner.claimPartnerTradingFee({
        feeClaimer: collector,
        payer: collector,
        receiver: collector,
        pool: this.curve,
        maxBaseAmount: new BN(0),
        maxQuoteAmount: new BN(r.feeLamports.toString()),
      });
    } catch (e) {
      throw new ClaimRefusal(`the claim could not be built: ${errMsg(e)}`);
    }
    const instructions = built.instructions.filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId));

    // The claim itself must be the one instruction to the curve program, and must name what was read.
    const claims = instructions.filter((ix) => ix.programId.equals(DYNAMIC_BONDING_CURVE_PROGRAM_ID));
    const claim = claims[0];
    if (claims.length !== 1 || !claim) throw new ClaimRefusal('the claim is not one instruction to the curve program');
    const at = (i: number): string | null => claim.keys[i]?.pubkey.toBase58() ?? null;
    const myToken = ataFor(collector, this.mint, TOKEN_PROGRAM_ID);
    // Wrapped SOL is paid into an account opened for this one transaction and closed into the wallet at its end.
    const temp = claim.keys[IX.tokenB]?.pubkey ?? null;
    if (
      !temp ||
      at(IX.config) !== r.state.config.toBase58() ||
      at(IX.pool) !== this.curve.toBase58() ||
      at(IX.tokenA) !== myToken.toBase58() ||
      at(IX.baseVault) !== r.state.baseVault.toBase58() ||
      at(IX.quoteVault) !== r.state.quoteVault.toBase58() ||
      at(IX.feeClaimer) !== me
    ) {
      throw new ClaimRefusal('the claim names accounts other than the curve, its vaults and the collector wallet');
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

    // The fixed list: nothing else may be written to, and no other program may be called.
    const pinned = new Set([me, myToken.toBase58(), temp.toBase58(), this.curve.toBase58(), r.state.baseVault.toBase58(), r.state.quoteVault.toBase58()]);
    const stray = accounts.writable.find((a) => !pinned.has(a));
    if (stray) throw new ClaimRefusal(`the claim would write to an account that is not part of a claim (${stray})`);
    const programs = new Set([ComputeBudgetProgram.programId, SystemProgram.programId, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, DYNAMIC_BONDING_CURVE_PROGRAM_ID].map((p) => p.toBase58()));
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
    const rent = solDelta(bal, accounts.addresses, myToken.toBase58());
    if (rent < 0n || rent > MAX_ACCOUNT_RENT) throw new ClaimRefusal(`the claim moves ${rent} lamports through the wallet's token account, which is not rent`);
    if (gained + rent + feeCeiling < r.feeLamports) {
      throw new ClaimRefusal(`the simulation paid the collector wallet ${gained} lamports where ${r.feeLamports} were waiting`);
    }
    const after = afterOf(sim, accounts.writable);
    // The account the wrapped SOL passed through must be gone again, with everything it held in the wallet.
    const leftover = after.get(temp.toBase58());
    if (leftover && leftover.lamports > 0n) throw new ClaimRefusal('the claim leaves SOL behind in the account it was paid through');
    const harm = walletHarm({
      wallet: me,
      what: 'the collector wallet',
      accounts,
      bal,
      after,
      // The token itself may only ever arrive; the wrapped-SOL account is opened, paid into and closed.
      may: new Map<string, { min: bigint; max: bigint } | { closes: true }>([
        [myToken.toBase58(), { min: 0n, max: 1n << 64n }],
        [temp.toBase58(), { closes: true }],
      ]),
    });
    if (harm) throw new ClaimRefusal(harm);
    const left = after.get(me)?.lamports ?? 0n;
    if (left < this.o.reserveLamports) throw new ClaimRefusal('the claim would leave the collector wallet with less SOL than its reserve');

    const report: CurveClaimReport = {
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
    log.info('claim from the curve built and simulated', { waitingSol: Number(r.feeLamports) / 1e9, gainsSol: Number(gained) / 1e9, units: sim.unitsConsumed, priorityFee: fee });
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

export interface LaunchedFeesOptions {
  conn: Connection;
  mint: string;
  collector: string | null;
  curve: CurveFees;
  /** Makes the reader of the graduated pool, once the pool and the position in it are known. */
  poolFees: (pool: string, position: string) => MeteoraFees;
  /** `POOL_ADDRESS` and `POSITION_ADDRESS` when they are set. Otherwise both are found on the chain. */
  pool: string | null;
  position: string | null;
  /** Fees below this are not worth a claim (`COLLECT_MIN_SOL`). */
  minClaimLamports: bigint;
  clock: Clock;
  log: Logger;
}

/**
 * The fees of a token launched on a curve, wherever they are at the moment.
 *
 * Until the token graduates they wait on the curve. At graduation trading moves
 * to a DAMM v2 pool whose liquidity is locked in a position the curve's fee
 * claimer holds, and from then on they wait in that position. This asks the
 * curve which it is, finds the pool and the position by itself, and hands every
 * question to the one that holds the fees. Whatever the curve still held when
 * it stopped is claimed from it first, when it is worth a claim.
 */
export class LaunchedFees implements FeeSource {
  private readonly o: LaunchedFeesOptions;
  private pool: MeteoraFees | null = null;
  private saidGraduated = false;
  private lastLeftoverNote = Number.NEGATIVE_INFINITY;

  constructor(opts: LaunchedFeesOptions) {
    this.o = opts;
  }

  /** Where the token's pool is after graduation: a fixed address worked out from the token and the kind of settings it launched from. */
  static graduatedPool(mint: PublicKey, config: PoolConfig): PublicKey | null {
    const damm = DAMM_V2_MIGRATION_FEE_ADDRESS[config.migrationFeeOption];
    return damm ? deriveDammV2PoolAddress(damm, mint, NATIVE_MINT) : null;
  }

  /** The reader of the graduated pool, found once. A sentence when it cannot be found. */
  private async graduated(r: CurveReading): Promise<MeteoraFees | string> {
    if (this.pool) return this.pool;
    const { conn, log } = this.o;
    const mint = new PublicKey(this.o.mint);
    const pool = this.o.pool ? new PublicKey(this.o.pool) : LaunchedFees.graduatedPool(mint, r.config);
    if (!pool) return "the token has graduated and its pool's address could not be worked out: set POOL_ADDRESS and POSITION_ADDRESS";
    let position = this.o.position;
    if (!position) {
      if (!this.o.collector) return 'no collector wallet is set (COLLECTOR_ADDRESS)';
      // Every position the wallet holds in the pool; the one with the liquidity is the one whose fees matter.
      const mine = await new CpAmm(conn).getUserPositionByPool(pool, new PublicKey(this.o.collector));
      const size = (p: (typeof mine)[number]): bigint => big(p.positionState.unlockedLiquidity) + big(p.positionState.vestedLiquidity) + big(p.positionState.permanentLockedLiquidity);
      const best = [...mine].sort((a, b) => (size(b) > size(a) ? 1 : size(b) < size(a) ? -1 : 0))[0];
      if (!best) return `the token has graduated to pool ${pool.toBase58()} and the collector wallet holds no position in it`;
      position = best.position.toBase58();
    }
    this.pool = this.o.poolFees(pool.toBase58(), position);
    if (!this.saidGraduated) {
      log.info('the token has graduated: fees are now claimed from its pool', { pool: pool.toBase58(), position });
      this.saidGraduated = true;
    }
    return this.pool;
  }

  /** The one that holds the fees right now. */
  private async pick(commitment: Commitment): Promise<{ problem: string } | { source: FeeSource; reading: CurveReading }> {
    const { curve, clock, log, minClaimLamports } = this.o;
    const r = await curve.read(commitment);
    if ('problem' in r) return r;
    if (!r.graduated) return { source: curve, reading: r };
    // Graduated. What the curve still holds is taken first, when it is worth a claim.
    if (r.feeLamports >= minClaimLamports && r.feeLamports > 0n && !r.mayNot) return { source: curve, reading: r };
    if (r.feeLamports > 0n && clock.now() - this.lastLeftoverNote >= HOUR) {
      this.lastLeftoverNote = clock.now();
      log.info('a little SOL is still waiting on the old curve, below COLLECT_MIN_SOL: lower COLLECT_MIN_SOL once to sweep it', { sol: Number(r.feeLamports) / 1e9 });
    }
    const pool = await this.graduated(r);
    return typeof pool === 'string' ? { problem: pool } : { source: pool, reading: r };
  }

  async problem(): Promise<string | null> {
    const p = await this.pick('finalized');
    return 'problem' in p ? p.problem : p.source.problem();
  }

  async claimableLamports(): Promise<bigint> {
    const p = await this.pick('confirmed');
    if ('problem' in p) throw new Error(p.problem);
    return p.source.claimableLamports();
  }

  async buildClaim(): Promise<UnsignedTx> {
    const p = await this.pick('confirmed');
    if ('problem' in p) throw new ClaimRefusal(p.problem);
    return p.source.buildClaim();
  }

  /** Both read a claim back the same way: from the collector wallet's own SOL in the finalized transaction. */
  claimed(sig: string): Promise<ClaimResult | null> {
    return this.o.curve.claimed(sig);
  }
}
