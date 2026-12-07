import { ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type MessageV0,
} from '@solana/web3.js';
import type { JupiterApi } from '../../adapters/live/jupiter-api';
import { budgetInstructions, feeCeilingOf } from '../../adapters/live/payments';
import { tokenDelta } from '../../adapters/live/settlement';
import { TOKEN_ACCOUNT_BYTES, microOf, parseTokenAccount, simulate, type Simulation } from '../../adapters/live/solana';
import type { Logger } from '../../log';
import { errMsg } from '../../util';
import { floorMicro, usdToLamports } from '../amounts';
import { SwapRefusal, type SwapOffer, type SwapQuote, type SwapResult, type SwapTerms, type Swapper } from '../types';
import { MAX_ACCOUNT_RENT, accountsOf, afterOf, ataFor, hintFrom, priorityFee, readLanded, solDelta, tokenAt, walletHarm, type TxAccounts } from './chain';

/**
 * Jupiter's aggregator program, the only program outside Solana's own that a
 * swap may call at the top level. From Jupiter's documentation, and seen as
 * the swap instruction's program in every real order asked for (see
 * docs/INTEGRATION.md).
 */
export const JUPITER_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
/** The most compute units a transaction can ask for. The first simulation runs with this to find out what the swap needs. */
const MAX_UNITS = 1_400_000;
/** The limit set is what the simulation used, and this much over. */
const UNITS_MARGIN = 1.25;
const UNITS_EXTRA = 20_000;
/**
 * Jupiter is asked for a route through few accounts. For SOL into USDC that
 * means the pools that trade the pair directly, which on real orders cost
 * under a basis point against its widest route. A route through a third token
 * can need a token account opened for it in the collector wallet, and such an
 * order is refused (check 3): about three in ten of the widest routes did.
 */
const MAX_ROUTE_ACCOUNTS = 30;
/** A route through more lookup tables than this is not one the collector takes. */
const MAX_TABLES = 6;

export interface JupiterSwapperOptions {
  conn: Connection;
  api: JupiterApi;
  /** The collector wallet: the taker, the fee payer and the only signer. */
  collector: string;
  /** The payout wallet. The swap pays into its USDC account and never into anything else. */
  payout: string;
  usdcMint: string;
  /** The most a swap may fall short of SOL's price at the venue, in percent. */
  maxSlippagePct: number;
  /** The most one swap may be worth at that price, in dollars. */
  maxOrderUsd: number;
  /** The most the priority fee may be, in micro-lamports per compute unit (the keeper's one cap). */
  priorityFeeCap: number;
  /** SOL the collector wallet must be left with, in lamports. */
  reserveLamports: bigint;
  log: Logger;
}

/** The accounts a swap is allowed to treat as the collector wallet's own, and where its USDC must go. */
export interface SwapParties {
  collector: string;
  /** The collector wallet's wrapped-SOL account: opened, filled, spent and closed inside the one transaction. */
  wsol: string;
  /** The collector wallet's own USDC account. Jupiter opens it; nothing may stay in it. */
  usdc: string;
  usdcMint: string;
  /** The SOL the swap is for, in lamports. */
  lamports: bigint;
}

const SYSTEM = SystemProgram.programId.toBase58();
const TOKEN = TOKEN_PROGRAM_ID.toBase58();
const ATA = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();
const BUDGET = ComputeBudgetProgram.programId.toBase58();
const WSOL = NATIVE_MINT.toBase58();

/**
 * Checks 1 to 3: what a swap transaction is allowed to be, read off its own
 * bytes before anything is simulated. Returns why not, in words, or null.
 *
 * 1. The collector wallet pays the fee and is the only signature asked for.
 * 2. Every top-level instruction belongs to one of five programs: Compute
 *    Budget, System, SPL Token, Associated Token Account, and Jupiter's
 *    aggregator, which must appear exactly once.
 * 3. The System, Token and Associated Token instructions may only do what
 *    wrapping SOL for a swap needs, to the collector wallet's own accounts:
 *    open its wrapped-SOL and USDC accounts, move exactly the SOL being
 *    swapped into the first, sync it, and close it back into the wallet.
 *    Everything else those programs can do (`Approve`, `SetAuthority`,
 *    `Assign`, a transfer anywhere else, a close into another wallet) is
 *    refused by not being on that short list.
 *
 * What Jupiter's own program does inside its one instruction cannot be read
 * from here. That is what the simulation checks are for.
 */
export function checkSwapMessage(message: MessageV0, accounts: TxAccounts, p: SwapParties): string | null {
  const keys = accounts.addresses;
  if (keys[0] !== p.collector) return 'the fee payer is not the collector wallet';
  if (message.header.numRequiredSignatures !== 1) return `the transaction asks for ${message.header.numRequiredSignatures} signatures: only the collector wallet's is expected`;
  let swaps = 0;
  let wrapped = 0;
  for (const ix of message.compiledInstructions) {
    // A program is always one of the transaction's own keys, never one from a lookup table.
    const program = ix.programIdIndex < message.staticAccountKeys.length ? keys[ix.programIdIndex] : undefined;
    const at = (i: number): string | undefined => {
      const index = ix.accountKeyIndexes[i];
      return index === undefined ? undefined : keys[index];
    };
    const data = Buffer.from(ix.data);
    if (program === BUDGET) {
      const kind = data[0];
      if (kind !== 2 && kind !== 3) return 'a Compute Budget instruction other than the unit limit and the unit price';
    } else if (program === SYSTEM) {
      const kind = data.length >= 4 ? data.readUInt32LE(0) : -1;
      if (kind !== 2 || data.length !== 12) return kind === 1 ? 'a System instruction would hand an account to another program (Assign)' : 'a System instruction other than a plain transfer';
      if (at(0) !== p.collector || at(1) !== p.wsol) return "a transfer of SOL to an account that is not the collector wallet's own wrapped-SOL account";
      if (data.readBigUInt64LE(4) !== p.lamports) return 'a transfer of SOL that is not the amount being swapped';
      if (++wrapped > 1) return 'more than one transfer of SOL';
    } else if (program === TOKEN) {
      const kind = data[0];
      if (kind === 17 && data.length === 1) {
        if (at(0) !== p.wsol) return 'a token instruction on an account that is not the wrapped-SOL account';
      } else if (kind === 9 && data.length === 1) {
        if (at(0) !== p.wsol) return 'a CloseAccount of an account other than the wrapped-SOL account';
        if (at(1) !== p.collector || at(2) !== p.collector) return 'a CloseAccount that does not pay back into the collector wallet';
      } else {
        const names: Record<number, string> = { 3: 'Transfer', 4: 'Approve', 6: 'SetAuthority', 12: 'TransferChecked', 13: 'ApproveChecked' };
        return `a token instruction a swap has no need of (${names[kind ?? -1] ?? `number ${kind ?? 'none'}`})`;
      }
    } else if (program === ATA) {
      // Create (no data, or 0) and CreateIdempotent (1). Anything else moves tokens.
      if (data.length > 1 || (data.length === 1 && data[0] !== 0 && data[0] !== 1)) return 'an Associated Token instruction other than opening an account';
      const account = at(1);
      const owner = at(2);
      const mint = at(3);
      if (at(0) !== p.collector || owner !== p.collector || at(4) !== SYSTEM || at(5) !== TOKEN) return 'a token account opened for somebody other than the collector wallet';
      const ok = (account === p.wsol && mint === WSOL) || (account === p.usdc && mint === p.usdcMint);
      if (!ok) return 'a token account opened that a swap of SOL for USDC has no need of';
    } else if (program === JUPITER_PROGRAM) {
      swaps++;
    } else {
      return `a top-level instruction of a program that is not allowed (${program ?? 'unresolved'})`;
    }
  }
  if (swaps !== 1) return swaps === 0 ? "no instruction of Jupiter's program" : "more than one instruction of Jupiter's program";
  return null;
}

interface RawInstruction {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One instruction as Jupiter writes it. Throws a refusal for anything that is not one. */
function instruction(v: unknown): TransactionInstruction {
  if (!isObj(v) || typeof v['programId'] !== 'string' || typeof v['data'] !== 'string' || !Array.isArray(v['accounts'])) throw new SwapRefusal("Jupiter's answer holds an instruction that cannot be read");
  const raw = v as unknown as RawInstruction;
  try {
    return new TransactionInstruction({
      programId: new PublicKey(raw.programId),
      keys: raw.accounts.map((a) => {
        if (!isObj(a) || typeof a['pubkey'] !== 'string' || typeof a['isSigner'] !== 'boolean' || typeof a['isWritable'] !== 'boolean') throw new Error('account');
        return { pubkey: new PublicKey(a['pubkey']), isSigner: a['isSigner'], isWritable: a['isWritable'] };
      }),
      data: Buffer.from(raw.data, 'base64'),
    });
  } catch {
    throw new SwapRefusal("Jupiter's answer holds an instruction that cannot be read");
  }
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A whole amount written as digits, as a safe integer. Null for anything else. */
function amountOf(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\d{1,16}$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

/** What a checked order came to, for the smoke check and the figures in the docs. */
export interface SwapReport {
  route: string;
  lamports: bigint;
  expectedMicro: number;
  minimumMicro: number;
  floorMicro: number;
  simulatedMicro: number;
  /** What the simulation took from the collector wallet's SOL. */
  spentLamports: bigint;
  feeCeilingLamports: bigint;
  unitsUsed: number;
  unitLimit: number;
  priorityFee: number;
  /** The programs of the top-level instructions, in order. */
  programs: string[];
  tables: number;
  bytes: number;
}

/**
 * SOL into USDC through Jupiter, with the USDC paid straight into the payout
 * wallet's USDC account.
 *
 * Jupiter is asked for the swap as separate instructions (`/swap/v2/build`,
 * its Metis router) and the transaction is put together here: our own recent
 * blockhash, our own compute limit and priority fee, and nothing in it that
 * Jupiter did not need. That transaction has one signer, the collector wallet,
 * so it is sent through the keeper's own RPCs like every other and followed by
 * its signature; Jupiter's `/execute` is not used.
 *
 * This is the one transaction in the keeper that somebody else wrote most of.
 * `quote` hands it back only after every check has passed: the three on its
 * bytes (`checkSwapMessage`), and the simulation, which must succeed, take no
 * more SOL than the swap and its fees, deliver at least the floor into the
 * payout wallet's USDC account, and leave everything else the collector
 * wallet owns exactly as it was.
 */
export class JupiterSwapper implements Swapper {
  readonly deliversTo = 'payout' as const;
  private readonly o: JupiterSwapperOptions;
  private readonly collector: PublicKey;
  private readonly usdcMint: PublicKey;
  private readonly wsol: PublicKey;
  private readonly usdc: PublicKey;
  private readonly destination: PublicKey;
  private rent: bigint | null = null;
  private hasUsdcAccount = false;
  private last: SwapReport | null = null;

  constructor(opts: JupiterSwapperOptions) {
    this.o = opts;
    this.collector = new PublicKey(opts.collector);
    this.usdcMint = new PublicKey(opts.usdcMint);
    this.wsol = ataFor(this.collector, NATIVE_MINT);
    this.usdc = ataFor(this.collector, this.usdcMint);
    this.destination = ataFor(new PublicKey(opts.payout), this.usdcMint);
  }

  /** The account every swap pays into: the payout wallet's associated USDC account. */
  get destinationAccount(): string {
    return this.destination.toBase58();
  }

  /** The figures of the last order that passed, for the smoke check. */
  get lastReport(): SwapReport | null {
    return this.last;
  }

  /**
   * The payout wallet's USDC account must already be there. The collector
   * never opens one for it: an account it opened would be one it chose, and
   * the only thing it is trusted to choose is nothing.
   */
  async problem(): Promise<string | null> {
    if (this.o.collector === this.o.payout) return 'the collector wallet and the payout wallet are the same address';
    const info = await this.o.conn.getAccountInfo(this.destination, 'finalized');
    const t = info && info.owner.equals(TOKEN_PROGRAM_ID) ? parseTokenAccount(info.data) : null;
    if (!t) return `the payout wallet has no USDC account yet (${this.destination.toBase58()}): send it any amount of USDC once, and the collector will pay into that account`;
    if (t.mint !== this.o.usdcMint || t.owner !== this.o.payout) return "the payout wallet's USDC account is not its own";
    return null;
  }

  async overheadLamports(): Promise<bigint> {
    const fees = feeCeilingOf(MAX_UNITS, Math.max(0, Math.floor(this.o.priorityFeeCap)));
    if (!this.hasUsdcAccount) {
      const info = await this.o.conn.getAccountInfo(this.usdc, 'confirmed');
      this.hasUsdcAccount = info !== null && info.owner.equals(TOKEN_PROGRAM_ID);
    }
    if (this.hasUsdcAccount) return fees;
    // Jupiter's instructions open the collector wallet's own USDC account the first time. Its rent is paid once.
    if (this.rent === null) this.rent = BigInt(await this.o.conn.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_BYTES, 'finalized'));
    return fees + this.rent;
  }

  quote(lamports: bigint, terms: SwapTerms): Promise<SwapOffer> {
    return this.order(lamports, terms, true);
  }

  async probe(lamports: bigint, terms: SwapTerms): Promise<SwapQuote> {
    const { lamports: size, route, expectedMicro, minimumMicro, floorMicro, simulatedMicro, feeCeilingLamports } = await this.order(lamports, terms, false);
    return { lamports: size, route, expectedMicro, minimumMicro, floorMicro, simulatedMicro, feeCeilingLamports };
  }

  /**
   * Asks Jupiter for the swap, puts the transaction together, and proves it.
   * `keepReserve` is false only for a probe, whose transaction is never
   * signed: the wallet has not been paid the fees yet, so the order is tried
   * with the SOL it holds today.
   */
  private async order(lamports: bigint, terms: SwapTerms, keepReserve: boolean): Promise<SwapOffer> {
    const { conn, api, log } = this.o;
    const me = this.collector.toBase58();
    const dest = this.destination.toBase58();

    // Checks 5 and 6 first: they need nothing from Jupiter. No price, no swap.
    if (lamports <= 0n) throw new SwapRefusal('nothing to swap');
    const floor = floorMicro(lamports, terms.solPrice, this.o.maxSlippagePct);
    const cap = usdToLamports(this.o.maxOrderUsd, terms.solPrice);
    if (floor === null || cap === null) throw new SwapRefusal("SOL's price at the venue is not known, so the swap cannot be held to it");
    if (lamports > cap) throw new SwapRefusal(`the swap is larger than one swap may be (${lamports} lamports, over ${this.o.maxOrderUsd} dollars at the venue's price)`);
    if (!Number.isInteger(terms.slippageBps) || terms.slippageBps < 1 || terms.slippageBps > 10_000) throw new SwapRefusal('bad slippage');

    const answer = await api.get('/swap/v2/build', {
      inputMint: WSOL,
      outputMint: this.o.usdcMint,
      amount: lamports.toString(),
      taker: me,
      slippageBps: String(terms.slippageBps),
      destinationTokenAccount: dest,
      maxAccounts: String(MAX_ROUTE_ACCOUNTS),
    });
    const b = answer.body;
    if (answer.status >= 500) throw new Error(`Jupiter /swap/v2/build: HTTP ${answer.status}`);
    if (answer.status !== 200 || !isObj(b)) {
      const said = isObj(b) ? String(b['error'] ?? b['message'] ?? b['errorMessage'] ?? '') : String(b);
      throw new SwapRefusal(`Jupiter would not build the swap (HTTP ${answer.status}${said ? `: ${said.slice(0, 200)}` : ''})`);
    }
    const expected = amountOf(b['outAmount']);
    const minimum = amountOf(b['otherAmountThreshold']);
    if (b['inputMint'] !== WSOL || b['outputMint'] !== this.o.usdcMint || b['inAmount'] !== lamports.toString() || expected === null || minimum === null) {
      throw new SwapRefusal("Jupiter's answer is not for the swap that was asked for");
    }
    if (b['swapMode'] !== undefined && b['swapMode'] !== 'ExactIn') throw new SwapRefusal("Jupiter's answer is not a swap of an exact amount in");
    // What its order may deliver at worst, when it runs, must already be enough.
    if (minimum < floor) {
      throw new SwapRefusal(`Jupiter offers too little: its order may deliver as little as ${minimum / 1e6} USDC where at least ${floor / 1e6} is needed`);
    }
    if (list(b['otherInstructions']).length > 0) throw new SwapRefusal("Jupiter's answer carries instructions a swap has no need of");
    if (!isObj(b['swapInstruction'])) throw new SwapRefusal("Jupiter's answer has no swap instruction");
    // Jupiter's own compute-budget and tip instructions are left out: the limit and the fee are set here, and nobody is tipped.
    const body = [...list(b['setupInstructions']).map(instruction), instruction(b['swapInstruction']), ...(b['cleanupInstruction'] ? [instruction(b['cleanupInstruction'])] : [])];
    const route = list(b['routePlan'])
      .map((s) => (isObj(s) && isObj(s['swapInfo']) ? String(s['swapInfo']['label'] ?? '?') : '?'))
      .join(' > ')
      .slice(0, 120);

    // The lookup tables are named by Jupiter and READ from the chain: what an index stands for is the chain's word, not Jupiter's.
    const tableKeys = isObj(b['addressesByLookupTableAddress']) ? Object.keys(b['addressesByLookupTableAddress']) : [];
    if (tableKeys.length > MAX_TABLES) throw new SwapRefusal('the route goes through too many lookup tables');
    let tableAddresses: PublicKey[];
    try {
      tableAddresses = tableKeys.map((k) => new PublicKey(k));
    } catch {
      throw new SwapRefusal("Jupiter's answer names a lookup table that is not an address");
    }
    const [blockhash, fee, tableInfos] = await Promise.all([
      conn.getLatestBlockhash('finalized'),
      priorityFee(conn, this.o.priorityFeeCap),
      tableAddresses.length > 0 ? conn.getMultipleAccountsInfoAndContext(tableAddresses, 'confirmed') : Promise.resolve(null),
    ]);
    const tables: AddressLookupTableAccount[] = [];
    tableAddresses.forEach((key, i) => {
      const info = tableInfos?.value[i];
      if (!info || !info.owner.equals(AddressLookupTableProgram.programId)) throw new SwapRefusal(`a lookup table of the route is not on the chain (${key.toBase58()})`);
      tables.push(new AddressLookupTableAccount({ key, state: AddressLookupTableAccount.deserialize(info.data) }));
    });

    const compile = (unitLimit: number): MessageV0 => {
      try {
        return new TransactionMessage({ payerKey: this.collector, recentBlockhash: blockhash.blockhash, instructions: [...budgetInstructions(unitLimit, fee), ...body] }).compileToV0Message(tables);
      } catch (e) {
        throw new SwapRefusal(`the swap could not be put together: ${errMsg(e).slice(0, 160)}`);
      }
    };
    const parties: SwapParties = { collector: me, wsol: this.wsol.toBase58(), usdc: this.usdc.toBase58(), usdcMint: this.o.usdcMint, lamports };
    const prove = (message: MessageV0): TxAccounts => {
      const accounts = accountsOf(message, tables);
      if (!accounts) throw new SwapRefusal('the swap names an account that could not be resolved');
      const why = checkSwapMessage(message, accounts, parties);
      if (why) throw new SwapRefusal(`the swap is not one the collector signs: ${why}`);
      return accounts;
    };
    const run = async (message: MessageV0, writable?: string[]): Promise<Simulation> => {
      let sim: Simulation;
      try {
        sim = await simulate(conn, new VersionedTransaction(message), { sigVerify: false, replaceRecentBlockhash: false, ...(writable ? { accounts: writable } : {}) });
      } catch (e) {
        // The node could not be asked: nothing is known about the order, so this is not a refusal of it.
        throw new Error(`the swap could not be simulated: ${errMsg(e)}`);
      }
      if (sim.err) throw new SwapRefusal(`the simulation failed: ${JSON.stringify(sim.err)}${hintFrom(sim.logs)}`);
      return sim;
    };

    // Once with every unit a transaction may have, to learn what the swap needs. Then as it will be signed.
    const first = compile(MAX_UNITS);
    prove(first);
    const measured = await run(first);
    const unitLimit = Math.min(MAX_UNITS, Math.ceil(measured.unitsConsumed * UNITS_MARGIN) + UNITS_EXTRA);
    const message = compile(unitLimit);
    const accounts = prove(message);
    const sim = await run(message, accounts.writable);

    // Check 4: what the transaction did, by the node's own before and after.
    const bal = sim.balances && sim.balances.pre.length === accounts.addresses.length ? sim.balances : null;
    if (!bal) throw new SwapRefusal('the node did not report balances before and after, so the swap cannot be proven');
    const after = afterOf(sim, accounts.writable);
    const txFee = feeCeilingOf(unitLimit, fee);
    // Opening the collector wallet's own USDC account, the first time, costs its rent.
    const rent = solDelta(bal, accounts.addresses, this.usdc.toBase58());
    if (rent < 0n || rent > MAX_ACCOUNT_RENT) throw new SwapRefusal(`the swap moves ${rent} lamports through the collector wallet's USDC account, which is not rent`);
    const feeCeiling = txFee + rent;
    const spent = -solDelta(bal, accounts.addresses, me);
    if (spent > lamports + feeCeiling) throw new SwapRefusal(`the simulation took ${spent} lamports from the collector wallet, more than the ${lamports} being swapped and ${feeCeiling} of fees`);
    const left = after.get(me)?.lamports ?? 0n;
    if (keepReserve && left < this.o.reserveLamports) throw new SwapRefusal('the swap would leave the collector wallet with less SOL than its reserve');

    const was = tokenAt(bal.preToken, accounts.addresses, dest);
    const is = tokenAt(bal.postToken, accounts.addresses, dest);
    if (!was || !is || was.mint !== this.o.usdcMint || is.mint !== this.o.usdcMint || was.owner !== this.o.payout || is.owner !== this.o.payout) {
      throw new SwapRefusal("the simulation did not pay into the payout wallet's USDC account");
    }
    const got = is.amount - was.amount;
    if (got < BigInt(floor)) throw new SwapRefusal(`the simulation delivered ${Number(got) / 1e6} USDC where at least ${floor / 1e6} is needed`);

    const harm = walletHarm({
      wallet: me,
      what: 'the collector wallet',
      accounts,
      bal,
      after,
      // The wrapped-SOL account lives and dies inside the swap. The wallet's own USDC account may be opened, and nothing may stay in it.
      may: new Map<string, { min: bigint; max: bigint } | { closes: true }>([
        [this.wsol.toBase58(), { closes: true }],
        [this.usdc.toBase58(), { min: 0n, max: 0n }],
      ]),
    });
    if (harm) throw new SwapRefusal(harm);
    if (rent === 0n) this.hasUsdcAccount = true;

    const tx = new VersionedTransaction(message);
    const simulated = microOf(got);
    const programs = message.compiledInstructions.map((ix) => accounts.addresses[ix.programIdIndex] ?? '?');
    this.last = {
      route,
      lamports,
      expectedMicro: expected,
      minimumMicro: minimum,
      floorMicro: floor,
      simulatedMicro: simulated,
      spentLamports: spent,
      feeCeilingLamports: feeCeiling,
      unitsUsed: sim.unitsConsumed,
      unitLimit,
      priorityFee: fee,
      programs,
      tables: tables.length,
      bytes: tx.serialize().length,
    };
    log.debug('swap order checked and simulated', { route, sol: Number(lamports) / 1e9, expectUsd: expected / 1e6, simulatedUsd: simulated / 1e6, floorUsd: floor / 1e6, units: sim.unitsConsumed });
    return {
      tx,
      lastValidHeight: blockhash.lastValidBlockHeight,
      lamports,
      route,
      expectedMicro: expected,
      minimumMicro: minimum,
      floorMicro: floor,
      simulatedMicro: simulated,
      feeCeilingLamports: feeCeiling,
    };
  }

  /**
   * What a swap delivered: the payout wallet's USDC account's own change in
   * the finalized transaction. Never the figure Jupiter quoted or reports.
   */
  async delivered(sig: string): Promise<SwapResult | null> {
    const landed = await readLanded(this.o.conn, sig);
    if (!landed) return null;
    if (landed.payer !== this.o.collector) throw new Error(`transaction ${sig} was not paid for by the collector wallet`);
    const got = landed.ok ? tokenDelta(landed.tx, this.destination.toBase58(), this.o.usdcMint) : 0n;
    return { ok: landed.ok, micro: got > 0n ? microOf(got) : 0, spentLamports: -landed.payerDelta };
  }
}
