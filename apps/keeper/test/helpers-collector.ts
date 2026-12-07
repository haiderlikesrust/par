import type { VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { FakeClock } from '../src/adapters/fake/clock';
import { floorMicro, usdToLamports } from '../src/collector/amounts';
import { Collector, type CollectorDeps } from '../src/collector/collector';
import {
  ClaimRefusal,
  ForwardRefusal,
  SwapRefusal,
  type ClaimResult,
  type CollectorSettings,
  type CollectorWallet,
  type FeeSource,
  type ForwardResult,
  type Forwarder,
  type SwapOffer,
  type SwapQuote,
  type SwapResult,
  type SwapTerms,
  type Swapper,
  type UnsignedTx,
} from '../src/collector/types';
import { openDb, type Store } from '../src/db';
import type { Logger } from '../src/log';
import type { Settlement, SignedTx, TxOutcome } from '../src/ports';
import { addr } from './helpers';
import { recordingLogger, type LogLine } from './helpers-live';

/**
 * A pretend pool, exchange and chain, joined up the way the real ones are: a
 * claim pays the collector wallet in SOL, a swap takes SOL from it and pays
 * USDC into the payout wallet, and every transaction lands at most once and
 * only until its last valid block height. No key is involved anywhere.
 */

export const COLLECTOR = addr(0xc011);
export const PAYOUT = addr(0xaa);

export const SOL = 1_000_000_000n;
/** What every pretend transaction costs. */
export const TX_FEE = 6_000n;
/** SOL's price at the pretend venue. */
export const PX = 60;
/** What the pretend exchange keeps of a swap, as a fraction. */
export const SWAP_COST = 0.001;
/** What the pretend wallet keeps for fees. */
export const RESERVE = SOL / 10n;
/** What a swap may cost on top of its SOL, as the pretend swapper states it. */
export const OVERHEAD = 20_000n;
/** How many blocks a pretend transaction stays valid for. */
export const VALID_FOR = 150;

/** What a pretend transaction would do when it lands. */
export type Plan = { kind: 'claim' } | { kind: 'swap'; lamports: bigint } | { kind: 'forward'; micro: number };

interface Landed {
  ok: boolean;
  plan: Plan;
  /** SOL the claim paid, before its fee. */
  paidLamports: bigint;
  /** USDC the swap delivered, or the forward moved. */
  micro: number;
}

/** A pretend transaction stands in for a real one: the engine never looks inside, and these tests prove it. */
const pretend = (plan: Plan): VersionedTransaction => ({ plan }) as unknown as VersionedTransaction;
const planOf = (tx: VersionedTransaction): Plan => (tx as unknown as { plan: Plan }).plan;

/** The chain: balances, block height, and every transaction that was ever signed. */
export class FakeChain implements Pick<Settlement, 'broadcast' | 'outcome'> {
  height = 1_000;
  /** The collector wallet's SOL. */
  sol: bigint;
  /** Fees waiting in the pool. */
  poolFees: bigint;
  collectorUsdc = 0;
  payoutUsdc = 0;
  /** Where swaps pay. */
  deliversTo: 'payout' | 'collector' = 'payout';
  /** The exchange's own price for SOL. */
  marketPx = PX;
  /** False holds broadcast transactions back until `land` is called. */
  autoLand = true;
  /** The next this-many broadcasts are refused by the RPCs, and nothing reaches the network. */
  refuseBroadcasts = 0;
  /** Set to make `outcome` fail as an RPC that is down would. */
  outcomeDown = false;
  /** Transactions of these kinds fail on chain when they land: the fee is paid and nothing else moves. */
  readonly failing: Plan['kind'][] = [];
  /** A claim pays this instead of what is waiting (somebody else got there first). */
  claimPays: bigint | null = null;
  readonly signed = new Map<string, { plan: Plan; lastValidHeight: number }>();
  /** Every broadcast the network took, by signature, in order. */
  readonly broadcasts: string[] = [];
  readonly landed = new Map<string, Landed>();

  constructor(sol: bigint, poolFees: bigint) {
    this.sol = sol;
    this.poolFees = poolFees;
  }

  static sigOfRaw(raw: string): string {
    return Buffer.from(raw, 'base64').toString('utf8').replace(/^tx:/, '');
  }

  async broadcast(raw: string): Promise<void> {
    if (this.refuseBroadcasts > 0) {
      this.refuseBroadcasts--;
      throw new Error('503 Service Unavailable');
    }
    const sig = FakeChain.sigOfRaw(raw);
    this.broadcasts.push(sig);
    if (this.autoLand) this.land(sig);
  }

  async outcome(tx: Pick<SignedTx, 'sig' | 'lastValidHeight'>): Promise<TxOutcome> {
    if (this.outcomeDown) throw new Error('fetch failed');
    const done = this.landed.get(tx.sig);
    if (done) return { state: 'landed', ok: done.ok, slot: this.height };
    return this.height > tx.lastValidHeight ? { state: 'expired' } : { state: 'pending' };
  }

  /** Puts a signed transaction into a block, if it still can be. A transaction lands at most once. */
  land(sig: string): boolean {
    const tx = this.signed.get(sig);
    if (!tx || this.landed.has(sig) || this.height > tx.lastValidHeight) return false;
    const { plan } = tx;
    const i = this.failing.indexOf(plan.kind);
    if (i >= 0) {
      this.failing.splice(i, 1);
      this.sol -= TX_FEE;
      this.landed.set(sig, { ok: false, plan, paidLamports: 0n, micro: 0 });
      return true;
    }
    let paid = 0n;
    let micro = 0;
    if (plan.kind === 'claim') {
      paid = this.claimPays ?? this.poolFees;
      this.poolFees -= paid > this.poolFees ? this.poolFees : paid;
      this.sol += paid - TX_FEE;
    } else if (plan.kind === 'swap') {
      micro = worth(plan.lamports, this.marketPx);
      this.sol -= plan.lamports + TX_FEE;
      if (this.deliversTo === 'payout') this.payoutUsdc += micro;
      else this.collectorUsdc += micro;
    } else {
      micro = plan.micro;
      this.collectorUsdc -= micro;
      this.payoutUsdc += micro;
      this.sol -= TX_FEE;
    }
    this.landed.set(sig, { ok: true, plan, paidLamports: paid, micro });
    return true;
  }

  /** Lands everything that was broadcast and has not landed. */
  landAll(): void {
    for (const sig of this.broadcasts) this.land(sig);
  }

  /** How often a transaction was handed to the network. */
  timesSent(sig: string): number {
    return this.broadcasts.filter((s) => s === sig).length;
  }
}

/** What the pretend exchange delivers for an amount of SOL at a price, in micro USDC. */
export const worth = (lamports: bigint, px = PX): number => Math.floor((Number(lamports) / 1e9) * px * (1 - SWAP_COST) * 1e6);

export class FakeWallet implements CollectorWallet {
  readonly address = COLLECTOR;
  /** False is a rehearsal: there is no key, and `sign` throws. */
  hasKey = true;
  readonly signedTxs: SignedTx[] = [];
  private n = 0;

  constructor(private readonly chain: FakeChain) {}

  async solLamports(): Promise<bigint> {
    return this.chain.sol;
  }

  async usdcMicro(): Promise<number> {
    return this.chain.collectorUsdc;
  }

  async sign(unsigned: UnsignedTx): Promise<SignedTx> {
    if (!this.hasKey) throw new Error('this is a rehearsal: there is no key to sign with');
    this.n++;
    const bytes = new Uint8Array(64).fill(0x33);
    new DataView(bytes.buffer).setUint32(60, this.n);
    const sig = bs58.encode(bytes);
    const tx: SignedTx = { sig, raw: Buffer.from(`tx:${sig}`).toString('base64'), lastValidHeight: unsigned.lastValidHeight };
    this.chain.signed.set(sig, { plan: planOf(unsigned.tx), lastValidHeight: unsigned.lastValidHeight });
    this.signedTxs.push(tx);
    return tx;
  }

  /** How many transactions of a kind were ever signed. */
  count(kind: Plan['kind']): number {
    return this.signedTxs.filter((t) => this.chain.signed.get(t.sig)?.plan.kind === kind).length;
  }
}

export class FakeFees implements FeeSource {
  trouble: string | null = null;
  /** Set to make reading the pool fail as an RPC that is down would. */
  down = false;
  /** Set to make the claim one the adapter builds and will not hand over. */
  refusal: string | null = null;
  /** Set to make a finalized claim unreadable for now. */
  unreadable = false;
  built = 0;

  constructor(private readonly chain: FakeChain) {}

  async problem(): Promise<string | null> {
    if (this.down) throw new Error('fetch failed');
    return this.trouble;
  }

  async claimableLamports(): Promise<bigint> {
    if (this.down) throw new Error('fetch failed');
    return this.chain.poolFees;
  }

  async buildClaim(): Promise<UnsignedTx> {
    if (this.down) throw new Error('fetch failed');
    if (this.refusal) throw new ClaimRefusal(this.refusal);
    this.built++;
    return { tx: pretend({ kind: 'claim' }), lastValidHeight: this.chain.height + VALID_FOR };
  }

  async claimed(sig: string): Promise<ClaimResult | null> {
    const done = this.chain.landed.get(sig);
    if (!done || this.unreadable) return null;
    return { ok: done.ok, lamports: done.paidLamports, feeLamports: TX_FEE };
  }
}

export class FakeSwapper implements Swapper {
  trouble: string | null = null;
  /** Set to make the exchange unreachable. */
  down = false;
  /** Set to make every answer one the adapter refuses. */
  refusal: string | null = null;
  /** False makes the adapter hand over whatever the exchange offers, so the engine's own check is what stands. */
  checksFloor = true;
  readonly quotes: { lamports: bigint; terms: SwapTerms }[] = [];
  readonly probes: { lamports: bigint; terms: SwapTerms }[] = [];

  constructor(private readonly chain: FakeChain) {}

  get deliversTo(): 'payout' | 'collector' {
    return this.chain.deliversTo;
  }

  async problem(): Promise<string | null> {
    return this.trouble;
  }

  async overheadLamports(): Promise<bigint> {
    return OVERHEAD;
  }

  private figures(lamports: bigint, terms: SwapTerms, keepReserve: boolean): SwapQuote {
    if (this.down) throw new Error('fetch failed');
    if (this.refusal) throw new SwapRefusal(this.refusal);
    const floor = floorMicro(lamports, terms.solPrice, 1);
    const cap = usdToLamports(2_000, terms.solPrice);
    if (floor === null || cap === null) throw new SwapRefusal("SOL's price at the venue is not known");
    // The node would refuse these at simulation: the wallet cannot pay for the swap, or would be left under its reserve.
    if (this.chain.sol < lamports + OVERHEAD) throw new SwapRefusal('the simulation failed: insufficient lamports');
    if (keepReserve && this.chain.sol - lamports - TX_FEE < RESERVE) throw new SwapRefusal('the swap would leave the collector wallet with less SOL than its reserve');
    const expected = worth(lamports, this.chain.marketPx);
    const minimum = Math.floor(expected * (1 - terms.slippageBps / 10_000));
    if (this.checksFloor && minimum < floor) throw new SwapRefusal(`Jupiter offers too little: its order may deliver as little as ${minimum / 1e6} USDC where at least ${floor / 1e6} is needed`);
    return { lamports, route: 'Pretend', expectedMicro: expected, minimumMicro: minimum, floorMicro: floor, simulatedMicro: expected, feeCeilingLamports: OVERHEAD };
  }

  async quote(lamports: bigint, terms: SwapTerms): Promise<SwapOffer> {
    this.quotes.push({ lamports, terms });
    const q = this.figures(lamports, terms, true);
    return { ...q, tx: pretend({ kind: 'swap', lamports }), lastValidHeight: this.chain.height + VALID_FOR };
  }

  async probe(lamports: bigint, terms: SwapTerms): Promise<SwapQuote> {
    this.probes.push({ lamports, terms });
    return this.figures(lamports, terms, false);
  }

  async delivered(sig: string): Promise<SwapResult | null> {
    const done = this.chain.landed.get(sig);
    if (!done || done.plan.kind !== 'swap') return null;
    return done.ok ? { ok: true, micro: done.micro, spentLamports: done.plan.lamports + TX_FEE } : { ok: false, micro: 0, spentLamports: TX_FEE };
  }
}

export class FakeForwarder implements Forwarder {
  refusal: string | null = null;
  readonly built: number[] = [];

  constructor(private readonly chain: FakeChain) {}

  async build(micro: number): Promise<UnsignedTx> {
    if (this.refusal) throw new ForwardRefusal(this.refusal);
    this.built.push(micro);
    return { tx: pretend({ kind: 'forward', micro }), lastValidHeight: this.chain.height + VALID_FOR };
  }

  async arrived(sig: string): Promise<ForwardResult | null> {
    const done = this.chain.landed.get(sig);
    if (!done) return null;
    return { ok: done.ok, micro: done.ok ? done.micro : 0, feeLamports: TX_FEE };
  }
}

export const SETTINGS: CollectorSettings = {
  collectorAddress: COLLECTOR,
  payoutAddress: PAYOUT,
  minClaimLamports: SOL / 4n,
  everyMs: 5 * 60_000,
  maxSlippagePct: 1,
  maxOrderUsd: 2_000,
  reserveLamports: RESERVE,
};

export interface World {
  db: Store;
  clock: FakeClock;
  chain: FakeChain;
  wallet: FakeWallet;
  fees: FakeFees;
  swapper: FakeSwapper;
  forwarder: FakeForwarder;
  /** SOL's price at the venue, or null while it is not known. */
  px: number | null;
  killed: boolean;
  log: Logger;
  lines: LogLine[];
  /** What the wallet held of its own before any fees were claimed. */
  own: bigint;
}

export interface WorldOptions {
  /** Fees waiting in the pool. */
  claimable?: bigint;
  /** The collector wallet's own SOL. */
  sol?: bigint;
  deliversTo?: 'payout' | 'collector';
}

export function makeWorld(opts: WorldOptions = {}): World {
  const own = opts.sol ?? RESERVE + SOL / 100n;
  const chain = new FakeChain(own, opts.claimable ?? 10n * SOL);
  chain.deliversTo = opts.deliversTo ?? 'payout';
  const { log, lines } = recordingLogger();
  return {
    db: openDb(':memory:', 'live'),
    clock: new FakeClock(),
    chain,
    wallet: new FakeWallet(chain),
    fees: new FakeFees(chain),
    swapper: new FakeSwapper(chain),
    forwarder: new FakeForwarder(chain),
    px: PX,
    killed: false,
    log,
    lines,
    own,
  };
}

/**
 * A collector on a world. Making a second one on the same world is what a
 * restart is: everything it knew in memory is gone, and the database and the
 * chain are as they were.
 */
export function makeCollector(w: World, over: Partial<Omit<CollectorDeps, 'settings'>> & { settings?: Partial<CollectorSettings> } = {}): Collector {
  const { settings, ...rest } = over;
  return new Collector({
    db: w.db,
    clock: w.clock,
    log: w.log,
    isKilled: () => w.killed,
    live: true,
    wallet: w.wallet,
    fees: w.fees,
    swapper: w.swapper,
    forwarder: w.chain.deliversTo === 'collector' ? w.forwarder : null,
    settlement: w.chain,
    solPrice: () => w.px,
    ...rest,
    settings: { ...SETTINGS, ...settings },
  });
}

export const TICK_MS = 30_000;

/** Runs the collector the way the keeper does, a pass every 30 seconds, until nothing is in flight. */
export async function runToEnd(w: World, collector: Collector, maxTicks = 60): Promise<number> {
  for (let i = 1; i <= maxTicks; i++) {
    await collector.tick();
    if (i > 1 && collector.batches('active').length === 0) return i;
    w.clock.advance(TICK_MS);
  }
  return maxTicks;
}

/** One pass, then the half minute to the next. */
export async function pass(w: World, collector: Collector, n = 1): Promise<void> {
  for (let i = 0; i < n; i++) {
    await collector.tick();
    w.clock.advance(TICK_MS);
  }
}

export interface BatchView {
  id: number;
  status: string;
  stage: string;
  error: string | null;
  claimed_lamports: string | null;
  usdc_micro: number | null;
}

export const batchOf = (w: World, id = 1): BatchView | undefined => w.db.get<BatchView>('SELECT * FROM fee_batches WHERE id = ?', id);

export interface SwapView {
  seq: number;
  status: string;
  lamports: string;
  out_micro: number;
  note: string | null;
  sig: string;
}

export const swapsOf = (w: World, id = 1): SwapView[] => w.db.all<SwapView>('SELECT seq, status, lamports, out_micro, note, sig FROM fee_swaps WHERE batch_id = ? ORDER BY seq', id);

export interface TxView {
  step: string;
  sig: string;
  status: string;
  last_valid_height: number;
  spent_lamports: string | null;
}

export const txsOf = (w: World, id = 1): TxView[] => w.db.all<TxView>('SELECT step, sig, status, last_valid_height, spent_lamports FROM fee_txs WHERE batch_id = ? ORDER BY id', id);

/** Warnings and errors the collector wrote, as text. */
export const said = (w: World, level: LogLine['level'] = 'warn'): string[] => w.lines.filter((l) => l.level === level).map((l) => `${l.msg} ${JSON.stringify(l.data ?? {}, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`);
